use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::io;
use std::net::IpAddr;
use std::path::Path;
use subtle::ConstantTimeEq;

/// A name not seen for this long, and not connected, goes to the next claimant.
const EXPIRY: u64 = 365 * 86_400;
const HOUR: u64 = 3600;
const NEW_PER_HOUR: usize = 10;

#[derive(Debug, PartialEq, Eq)]
pub enum Claim {
    /// Free, or expired: the caller may register it.
    New,
    /// Already this secret's.
    Known,
    /// Another secret's.
    Taken,
}

#[derive(Serialize, Deserialize)]
struct Entry {
    /// Hex of sha256(secret).
    hash: String,
    last_seen: u64,
}

/// `name → { sha256(secret), last_seen }`, times in Unix seconds.
/// shortcut: single-process JSON state, move to SQLite if the relay ever runs as more than one instance.
#[derive(Default, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Registry {
    names: BTreeMap<String, Entry>,
}

fn hex(h: &[u8; 32]) -> String {
    h.iter().map(|b| format!("{b:02x}")).collect()
}

impl Registry {
    /// A missing file is an empty registry; an unreadable one is an error, so
    /// the relay refuses to boot rather than forget every claim.
    pub fn load(path: &Path) -> io::Result<Registry> {
        match std::fs::read(path) {
            Ok(b) => Ok(serde_json::from_slice(&b)?),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Registry::default()),
            Err(e) => Err(e),
        }
    }

    pub fn save(&self, path: &Path) -> io::Result<()> {
        let mut tmp = path.as_os_str().to_os_string();
        tmp.push(".tmp");
        std::fs::write(&tmp, serde_json::to_vec(self)?)?;
        std::fs::rename(&tmp, path)
    }

    /// Decides only; `register` is what inserts, so a claim refused later
    /// (by the rate limit) leaves nothing behind.
    pub fn claim(&self, name: &str, secret_hash: [u8; 32], now: u64, connected: bool) -> Claim {
        match self.names.get(name) {
            None => Claim::New,
            Some(e) if bool::from(hex(&secret_hash).as_bytes().ct_eq(e.hash.as_bytes())) => Claim::Known,
            Some(e) if !connected && now.saturating_sub(e.last_seen) > EXPIRY => Claim::New,
            Some(_) => Claim::Taken,
        }
    }

    pub fn register(&mut self, name: &str, secret_hash: [u8; 32], now: u64) {
        self.names.insert(name.to_owned(), Entry { hash: hex(&secret_hash), last_seen: now });
    }

    pub fn touch(&mut self, name: &str, now: u64) {
        if let Some(e) = self.names.get_mut(name) {
            e.last_seen = now;
        }
    }
}

/// New names per source IP per rolling hour.
/// shortcut: in-memory, resets on restart; persist it if restarts become a way around it.
#[derive(Default)]
pub struct RegLimit {
    recent: HashMap<IpAddr, Vec<u64>>,
}

impl RegLimit {
    pub fn allow(&mut self, ip: IpAddr, now: u64) -> bool {
        let times = self.recent.entry(ip).or_default();
        times.retain(|&t| now.saturating_sub(t) < HOUR);
        if times.len() >= NEW_PER_HOUR {
            return false;
        }
        times.push(now);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: u64 = 86_400;

    #[test]
    fn claim_register_touch_and_expiry() {
        let h1 = [1u8; 32];
        let h2 = [2u8; 32];
        let mut r = Registry::default();
        assert_eq!(r.claim("pat", h1, 0, false), Claim::New);
        assert_eq!(r.claim("pat", h2, 0, false), Claim::New, "claim alone registers nothing");
        r.register("pat", h1, 0);
        assert_eq!(r.claim("pat", h1, 10, false), Claim::Known);
        assert_eq!(r.claim("pat", h2, 10, false), Claim::Taken);
        r.touch("pat", 100);
        assert_eq!(r.claim("pat", h2, 100 + 364 * DAY, false), Claim::Taken);
        assert_eq!(r.claim("pat", h2, 100 + 366 * DAY, true), Claim::Taken, "connected never expires");
        assert_eq!(r.claim("pat", h2, 100 + 366 * DAY, false), Claim::New, "expired name is handed over");
        r.register("pat", h2, 100 + 366 * DAY);
        assert_eq!(r.claim("pat", h1, 100 + 366 * DAY, false), Claim::Taken, "old owner lost it");
    }

    #[test]
    fn save_load_round_trip_and_garbage_is_an_error() {
        let dir = std::env::temp_dir().join(format!("cdash-relay-registry-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("state.json");
        let _ = std::fs::remove_file(&path);
        assert_eq!(Registry::load(&path).unwrap().claim("pat", [1; 32], 0, false), Claim::New, "missing file is empty");

        let mut r = Registry::default();
        r.register("pat", [1; 32], 5);
        r.save(&path).unwrap();
        let back = Registry::load(&path).unwrap();
        assert_eq!(back.claim("pat", [1; 32], 5, false), Claim::Known);
        assert_eq!(back.claim("pat", [2; 32], 5 + 364 * DAY, false), Claim::Taken, "last_seen survived");

        std::fs::write(&path, "not json").unwrap();
        assert!(Registry::load(&path).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn reg_limit_is_ten_per_ip_per_rolling_hour() {
        let a: IpAddr = [203, 0, 113, 9].into();
        let b: IpAddr = [203, 0, 113, 10].into();
        let mut l = RegLimit::default();
        for i in 0..10 {
            assert!(l.allow(a, i), "{i}");
        }
        assert!(!l.allow(a, 10));
        assert!(l.allow(b, 10), "a second IP is independent");
        assert!(!l.allow(a, 3599));
        assert!(l.allow(a, 3600), "the first one aged out");
    }
}
