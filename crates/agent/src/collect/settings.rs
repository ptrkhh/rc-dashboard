use super::fsio::{read_if, write_atomic};
use super::validate::Refused;
use crate::host::probe::has_binary;
use std::path::Path;

const FILE: &str = "cdash-settings.json";
/// `write_atomic` shares one temporary name, so two writers must not overlap.
static WRITE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Whether sessions register with claude.ai. On unless the file says off, so a
/// missing or unreadable file keeps the behaviour from before the switch.
pub async fn remote_control(claude_dir: &Path) -> bool {
    let json = read_if(&claude_dir.join(FILE)).await;
    let v = json.and_then(|j| serde_json::from_str::<serde_json::Value>(&j).ok());
    v.and_then(|v| v["remoteControl"].as_bool()) != Some(false)
}

/// Whether a Codex or OpenCode bridge starts its claude.ai runner. The runner is `claude`
/// itself, so without it installed the session runs on its own.
pub async fn bridge_remote_control(ctx: &super::ctx::Ctx) -> bool {
    has_binary(&ctx.host.path, "claude") && remote_control(&ctx.claude_dir).await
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
        assert!(remote_control(&d).await, "no file: on");
        set_remote_control(&d, false).await.unwrap();
        assert!(!remote_control(&d).await);
        set_remote_control(&d, true).await.unwrap();
        assert!(remote_control(&d).await);
        std::fs::write(d.join(FILE), "{not json").unwrap();
        assert!(remote_control(&d).await, "unreadable file: on");
    }
}
