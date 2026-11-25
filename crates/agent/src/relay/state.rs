//! `claude_dir/cdash-relay.json`: whether the relay is on, the registered name,
//! this host's tunnel secret and the relay-only password hash.

use crate::collect::fsio::write_atomic_private;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::io;
use std::path::{Path, PathBuf};

/// Placeholder until the relay domain is chosen: `.invalid` never resolves, so
/// the default fails closed as `relay unreachable`.
pub const DEFAULT_RELAY_URL: &str = "wss://relay.example.invalid/v1/connect";
const FILE: &str = "cdash-relay.json";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RelayFile {
    #[serde(default)]
    pub on: bool,
    #[serde(default)]
    pub name: Option<String>,
    /// Generated once and never changed: the relay binds the name to it.
    pub secret: String,
    #[serde(default)]
    pub password_hash: Option<String>,
}

fn path(claude_dir: &Path) -> PathBuf {
    claude_dir.join(FILE)
}

/// `None` when absent. Unparseable is an error, never a reset: a new secret
/// would orphan the registered name.
pub async fn load(claude_dir: &Path) -> io::Result<Option<RelayFile>> {
    match tokio::fs::read_to_string(path(claude_dir)).await {
        Ok(s) => serde_json::from_str(&s)
            .map(Some)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("{FILE}: {e}"))),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

pub async fn save(claude_dir: &Path, f: &RelayFile) -> io::Result<()> {
    let json = serde_json::to_string_pretty(f).expect("RelayFile always serializes");
    write_atomic_private(&path(claude_dir), &json).await
}

/// The saved state, or a fresh one whose secret is on disk before this returns.
/// Not atomic against itself: callers serialise (the relay controller's lock).
pub async fn ensure(claude_dir: &Path) -> io::Result<RelayFile> {
    if let Some(f) = load(claude_dir).await? {
        return Ok(f);
    }
    let mut raw = [0u8; 32];
    getrandom::fill(&mut raw).expect("the OS CSPRNG must be available");
    let f = RelayFile {
        on: false,
        name: None,
        secret: base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw),
        password_hash: None,
    };
    save(claude_dir, &f).await?;
    Ok(f)
}

/// Read once, by `Config::from_env`; everything else takes `Ctx.relay_url`.
pub fn relay_url_from_env() -> String {
    std::env::var("CDASH_RELAY_URL")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_RELAY_URL.to_string())
}

/// `wss://relay.<domain>[:port]/...` → `https://<name>.<domain>[:port]`; any
/// other relay URL has no public address to show.
pub fn public_url(relay_url: &str, name: &str) -> Option<String> {
    let authority = relay_url.strip_prefix("wss://")?.split(['/', '?', '#']).next()?;
    let domain = authority.strip_prefix("relay.").filter(|d| !d.is_empty() && !d.starts_with(':'))?;
    Some(format!("https://{name}.{domain}"))
}

/// The host's name reduced to the relay's name rules, for the UI to prefill.
pub fn suggest_name() -> String {
    let mut buf = [0u8; 256];
    // SAFETY: `buf` is writable for `buf.len()` bytes.
    let ok = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } == 0;
    let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    name_from(if ok { std::str::from_utf8(&buf[..end]).unwrap_or("") } else { "" })
}

fn name_from(host: &str) -> String {
    let mut s = String::new();
    for b in host.bytes().map(|b| b.to_ascii_lowercase()) {
        if b.is_ascii_lowercase() || b.is_ascii_digit() {
            s.push(b as char);
        } else if !s.ends_with('-') {
            s.push('-');
        }
    }
    // Cut before trimming, so the cut cannot leave a trailing hyphen.
    let s = s.get(..32).unwrap_or(&s).trim_matches('-');
    if cdash_relay_proto::valid_name(s) { s.to_string() } else { "my-host".to_string() }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cdash_relay_proto::valid_name;

    fn tempdir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cdash-relay-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn ensure_writes_a_private_secret_once_and_keeps_it() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir("ensure");
        let first = ensure(&dir).await.unwrap();
        let file = dir.join("cdash-relay.json");
        assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
        let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(&first.secret).unwrap();
        assert_eq!(raw.len(), 32);
        assert_eq!(load(&dir).await.unwrap(), Some(first.clone()), "on disk before ensure returns");
        assert_eq!(ensure(&dir).await.unwrap().secret, first.secret, "never regenerated");
    }

    #[tokio::test]
    async fn an_absent_file_loads_as_none() {
        assert_eq!(load(&tempdir("absent")).await.unwrap(), None);
    }

    #[tokio::test]
    async fn a_corrupt_file_is_an_error_and_is_left_alone() {
        // A silent reset would mint a new secret and orphan the registered name.
        let dir = tempdir("corrupt");
        let file = dir.join("cdash-relay.json");
        std::fs::write(&file, b"{not json").unwrap();
        assert!(load(&dir).await.is_err());
        assert!(ensure(&dir).await.is_err());
        assert_eq!(std::fs::read(&file).unwrap(), b"{not json");
    }

    #[test]
    fn public_url_maps_the_relay_host_to_the_name() {
        let u = |r: &str| public_url(r, "pat");
        assert_eq!(u("wss://relay.x.dev/v1/connect").as_deref(), Some("https://pat.x.dev"));
        assert_eq!(u("wss://relay.x.dev:8443/v1/connect").as_deref(), Some("https://pat.x.dev:8443"));
        assert_eq!(u("ws://127.0.0.1:9/v1/connect"), None);
        assert_eq!(u("wss://x.dev/v1/connect"), None);
        assert_eq!(u("wss://relay./v1/connect"), None);
    }

    #[test]
    fn suggested_names_always_pass_the_name_rules() {
        assert!(valid_name(&suggest_name()), "{}", suggest_name());
        let long = format!("{}-b", "a".repeat(31)); // cut at 32 lands on the hyphen
        for (host, want) in [
            ("Pat's MacBook Pro.local", "pat-s-macbook-pro-local"),
            ("--build--01--", "build-01"),
            (long.as_str(), "a".repeat(31).as_str()),
            ("relay", "my-host"),
            ("ab", "my-host"),
            ("", "my-host"),
            ("Ünïcode", "n-code"),
        ] {
            let got = name_from(host);
            assert_eq!(got, want, "{host:?}");
            assert!(valid_name(&got), "{host:?} -> {got:?}");
        }
    }
}
