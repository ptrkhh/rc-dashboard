use super::ctx::Ctx;
use super::fsio::{read_if, write_atomic};
use super::validate::Refused;
use crate::host::probe::has_binary;
use serde_json::{json, Value};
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
        .and_then(|c| serde_json::from_str::<Value>(&c.out).ok());
    let out = answer.is_some_and(|v| v["loggedIn"] == false);
    *cache = Some((Instant::now(), out));
    out.then_some("signed-out")
}

/// On unless the file says off, so a missing or unreadable file keeps the behaviour from
/// before the switch.
async fn switched_on(claude_dir: &Path) -> bool {
    saved(claude_dir).await["remoteControl"] != false
}

pub async fn set_remote_control(claude_dir: &Path, on: bool) -> Result<(), Refused> {
    save(claude_dir, "remoteControl", on).await
}

/// Whether the risky deletes Claude Code asks about run without a question. Off unless the file says on.
pub async fn auto_allow_deletes(claude_dir: &Path) -> bool {
    saved(claude_dir).await["autoAllowDeletes"] == true
}

pub async fn set_auto_allow_deletes(claude_dir: &Path, on: bool) -> Result<(), Refused> {
    save(claude_dir, "autoAllowDeletes", on).await
}

/// The saved settings, always an object: empty when the file is missing or unreadable.
async fn saved(claude_dir: &Path) -> Value {
    let v = read_if(&claude_dir.join(FILE)).await.and_then(|j| serde_json::from_str(&j).ok());
    v.filter(Value::is_object).unwrap_or_else(|| json!({}))
}

/// Changes one setting and keeps the others.
async fn save(claude_dir: &Path, key: &str, on: bool) -> Result<(), Refused> {
    let _guard = WRITE.lock().await;
    let mut all = saved(claude_dir).await;
    all[key] = on.into();
    write_atomic(&claude_dir.join(FILE), &all.to_string(), ".tmp")
        .await
        .map_err(|e| Refused::Failed(format!("Could not save the setting: {e}")))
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

    #[tokio::test]
    async fn risky_deletes_ask_until_switched_on_and_the_two_switches_keep_each_other() {
        let d = std::env::temp_dir().join(format!("cdash-settings-deletes-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        assert!(!auto_allow_deletes(&d).await, "no file: ask");
        std::fs::write(d.join(FILE), "{not json").unwrap();
        assert!(!auto_allow_deletes(&d).await, "unreadable file: ask");
        set_auto_allow_deletes(&d, true).await.unwrap();
        set_remote_control(&d, false).await.unwrap();
        assert!(auto_allow_deletes(&d).await && !switched_on(&d).await);
        set_auto_allow_deletes(&d, false).await.unwrap();
        assert!(!auto_allow_deletes(&d).await && !switched_on(&d).await);
    }
}
