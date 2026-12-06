//! Remote access: this computer's account. `config` says whether the build has
//! one, `state` is what linking leaves on disk, `service` talks to the account
//! service, `link` joins and leaves an account, `sessions` and `web` serve the
//! dashboard to visitors who arrive through the relay.

pub mod config;
pub mod link;
pub mod service;
pub mod sessions;
pub mod state;
pub mod web;

use config::AccountConfig;
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::Arc;

pub struct Account {
    pub cfg: AccountConfig,
    pub claude_dir: PathBuf,
    pub service: service::Service,
    /// Visitors who opened this computer through the relay.
    pub sessions: Arc<sessions::AccountSessions>,
}

impl Account {
    pub fn new(cfg: AccountConfig, claude_dir: PathBuf) -> Arc<Account> {
        let service = service::Service::new(&cfg);
        Arc::new(Account {
            cfg,
            claude_dir,
            service,
            sessions: Arc::default(),
        })
    }
}

/// Lowercase hex SHA-256: how the account service keeps every secret it is given.
pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
