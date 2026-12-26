use super::ctx::Ctx;
use super::fsio::write_atomic;
use super::validate::{assert_opencode_sid, assert_valid_sid, Refused};
use std::collections::BTreeSet;

pub async fn read_pins(ctx: &Ctx) -> std::io::Result<BTreeSet<String>> {
    match tokio::fs::read_to_string(ctx.claude_dir.join("cdash-pins.json")).await {
        Ok(json) => serde_json::from_str(&json).map_err(std::io::Error::other),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeSet::new()),
        Err(e) => Err(e),
    }
}

pub async fn set_pin(ctx: &Ctx, sid: &str, pinned: bool) -> Result<(), Refused> {
    if sid.starts_with("ses_") { assert_opencode_sid(sid)?; } else { assert_valid_sid(sid)?; }
    // Serialize read-modify-write so concurrent clients cannot lose another pin.
    let _guard = ctx.pin_lock.lock().await;
    let save = async {
        let mut pins = read_pins(ctx).await?;
        if pinned { pins.insert(sid.to_owned()); } else { pins.remove(sid); }
        let json = serde_json::to_string(&pins).map_err(std::io::Error::other)?;
        write_atomic(&ctx.claude_dir.join("cdash-pins.json"), &json, ".tmp").await
    };
    save.await.map_err(|e| Refused::Failed(format!("Could not save pinned conversations: {e}")))?;
    ctx.changed();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::collect::sessions::tests::{quiet, tempdir};

    #[tokio::test]
    async fn a_pin_is_reported_to_every_device() {
        const SID: &str = "2f8a1c94-3b7e-4d51-9a02-6c5f8e1b7d34";
        let d = tempdir("pin-report");
        let ctx = quiet(d.clone(), "");
        set_pin(&ctx, SID, true).await.unwrap();
        assert_eq!(*ctx.changes.borrow(), 1);
        set_pin(&ctx, SID, false).await.unwrap();
        assert_eq!(*ctx.changes.borrow(), 2);
        assert!(set_pin(&ctx, "../bad", true).await.is_err());
        std::fs::write(d.join("cdash-pins.json"), "broken").unwrap();
        assert!(set_pin(&ctx, SID, true).await.is_err());
        assert_eq!(*ctx.changes.borrow(), 2, "a refused pin is no news");
    }
}
