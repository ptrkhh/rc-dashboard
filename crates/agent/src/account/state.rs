//! What linking leaves in `claude_dir`. The state file is replaced whole with
//! `write_atomic_private` and never locked; `cdash-remote.lock` is for whoever
//! must be the only one running a tunnel.

use crate::collect::fsio::write_atomic_private;
use serde::{Deserialize, Serialize};
use std::io;
use std::path::{Path, PathBuf};

/// The two secrets are base64url without padding.
#[derive(Serialize, Deserialize, Clone, PartialEq)]
pub struct LinkState {
    pub computer_id: String,
    /// `<label>.<relay domain>`
    pub address: String,
    pub owner_email: String,
    /// Proves this is the computer; the service keeps only its hash.
    pub host_secret: String,
    /// The tunnel key, PKCS#8.
    pub tunnel_key_pkcs8: String,
}

// By hand: the derive would print both secrets into any log line that shows a LinkState.
impl std::fmt::Debug for LinkState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LinkState")
            .field("computer_id", &self.computer_id)
            .field("address", &self.address)
            .field("owner_email", &self.owner_email)
            .finish_non_exhaustive()
    }
}

pub fn state_path(claude_dir: &Path) -> PathBuf {
    claude_dir.join("cdash-remote.json")
}

pub fn lock_path(claude_dir: &Path) -> PathBuf {
    claude_dir.join("cdash-remote.lock")
}

/// `None` when this computer is not linked. A file that cannot be read or
/// parsed is an error, not `None`: linking over it would lose the secret.
pub fn load(claude_dir: &Path) -> io::Result<Option<LinkState>> {
    match std::fs::read_to_string(state_path(claude_dir)) {
        Ok(text) => serde_json::from_str(&text).map(Some).map_err(|_| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "cdash-remote.json is not a link state",
            )
        }),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

pub async fn save(claude_dir: &Path, s: &LinkState) -> io::Result<()> {
    let text = serde_json::to_string(s).map_err(io::Error::other)?;
    write_atomic_private(&state_path(claude_dir), &text).await
}

/// Not being there already is fine.
pub async fn delete(claude_dir: &Path) -> io::Result<()> {
    match tokio::fs::remove_file(state_path(claude_dir)).await {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tempdir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cdash-state-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn sample() -> LinkState {
        LinkState {
            computer_id: "id".into(),
            address: "a.relay.test".into(),
            owner_email: "o@example.test".into(),
            host_secret: "HOST-SECRET".into(),
            tunnel_key_pkcs8: "TUNNEL-KEY".into(),
        }
    }

    #[tokio::test]
    async fn save_load_delete_round_trip_and_a_damaged_file_is_an_error() {
        let dir = tempdir("round");
        assert!(load(&dir).unwrap().is_none());
        save(&dir, &sample()).await.unwrap();
        assert_eq!(load(&dir).unwrap().unwrap().host_secret, "HOST-SECRET");
        delete(&dir).await.unwrap();
        delete(&dir).await.unwrap();
        assert!(load(&dir).unwrap().is_none());
        std::fs::write(state_path(&dir), "{not json").unwrap();
        assert_eq!(load(&dir).unwrap_err().kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn debug_leaves_out_both_secrets() {
        let shown = format!("{:?}", sample());
        assert!(shown.contains("a.relay.test"));
        assert!(!shown.contains("HOST-SECRET") && !shown.contains("TUNNEL-KEY"));
    }
}
