use super::ctx::Ctx;
use super::fsio::{read_if, write_atomic};
use super::validate::Refused;
use crate::host::probe::has_binary;
use std::path::Path;
use std::time::{Duration, Instant};

const FILE: &str = "cdash-settings.json";
/// `write_atomic` shares one temporary name, so two writers must not overlap.
static WRITE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Whether sessions register with claude.ai: the user's switch, and off while Claude Code
/// cannot be used, since `claude` does the registering.
pub async fn remote_control(ctx: &Ctx) -> bool {
    switched_on(&ctx.claude_dir).await && blocked(ctx).await.is_none()
}

/// Why Remote Control cannot work on this host: `missing` (no `claude`) or `signed-out`.
/// Only an explicit "not logged in" counts; an answer that cannot be read blocks nothing.
pub async fn blocked(ctx: &Ctx) -> Option<&'static str> {
    if !has_binary(&ctx.host.path, "claude") {
        return Some("missing");
    }
    let mut cache = ctx.claude_signed_out.lock().await;
    // Polled every few seconds. Signed out is asked again sooner, so signing in shows quickly.
    if let Some((when, out)) = *cache {
        if when.elapsed() < Duration::from_secs(if out { 10 } else { 60 }) {
            return out.then_some("signed-out");
        }
    }
    let answer = ctx.runner
        .run_capped("claude", &["auth", "status"], "Claude sign-in status", Duration::from_secs(5), 64 * 1024)
        .await.ok()
        .and_then(|c| serde_json::from_str::<serde_json::Value>(&c.out).ok());
    let out = answer.is_some_and(|v| v["loggedIn"] == false);
    *cache = Some((Instant::now(), out));
    out.then_some("signed-out")
}

/// On unless the file says off, so a missing or unreadable file keeps the behaviour from
/// before the switch.
async fn switched_on(claude_dir: &Path) -> bool {
    let json = read_if(&claude_dir.join(FILE)).await;
    let v = json.and_then(|j| serde_json::from_str::<serde_json::Value>(&j).ok());
    v.and_then(|v| v["remoteControl"].as_bool()) != Some(false)
}

pub async fn set_remote_control(claude_dir: &Path, on: bool) -> Result<(), Refused> {
    let _guard = WRITE.lock().await;
    let json = serde_json::json!({ "remoteControl": on }).to_string();
    write_atomic(&claude_dir.join(FILE), &json, ".tmp")
        .await
        .map_err(|e| Refused::Failed(format!("Could not save the Remote Control setting: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn the_switch_is_on_until_the_file_says_off_and_survives_a_round_trip() {
        let d = std::env::temp_dir().join(format!("cdash-settings-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        assert!(switched_on(&d).await, "no file: on");
        set_remote_control(&d, false).await.unwrap();
        assert!(!switched_on(&d).await);
        set_remote_control(&d, true).await.unwrap();
        assert!(switched_on(&d).await);
        std::fs::write(d.join(FILE), "{not json").unwrap();
        assert!(switched_on(&d).await, "unreadable file: on");
    }
}
