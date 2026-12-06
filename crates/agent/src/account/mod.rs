//! Remote access: this computer's account. `config` says whether the build has
//! one, `state` is what linking leaves on disk, `service` talks to the account
//! service, `link` joins and leaves an account, `sessions` and `web` serve the
//! dashboard to visitors who arrive through the relay, `checkin` asks the service
//! whether they may stay, and `spawn` below is the supervisor that ties it together.

pub mod checkin;
pub mod config;
pub mod link;
pub mod service;
pub mod sessions;
pub mod state;
pub mod web;

use crate::collect::ctx::Ctx;
use checkin::{check_in_once, CheckOutcome};
use config::AccountConfig;
use serde::Serialize;
use service::ServiceError;
use sha2::{Digest, Sha256};
use state::LinkState;
use std::fs::File;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::{watch, Notify};

/// Where remote access stands on this computer, for the dashboard to show.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum RemoteStatus {
    NotLinked,
    /// Another agent on this state directory holds the lock and runs the tunnel.
    OtherAgent,
    Connecting,
    Online,
    /// A newer tunnel for this address took the place of this one.
    ReplacedElsewhere,
    Error {
        reason: String,
    },
}

pub struct Account {
    pub cfg: AccountConfig,
    pub claude_dir: PathBuf,
    pub service: service::Service,
    /// Visitors who opened this computer through the relay.
    pub sessions: Arc<sessions::AccountSessions>,
    pub status: watch::Sender<RemoteStatus>,
    /// "Use here" after `ReplacedElsewhere`: the tunnel dials again.
    pub use_here: Notify,
}

impl Account {
    pub fn new(cfg: AccountConfig, claude_dir: PathBuf) -> Arc<Account> {
        let service = service::Service::new(&cfg);
        Arc::new(Account {
            cfg,
            claude_dir,
            service,
            sessions: Arc::default(),
            status: watch::channel(RemoteStatus::NotLinked).0,
            use_here: Notify::new(),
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

/// Runs until `stop` flips (or its sender is gone), then drops the lock.
/// Every `timing.poll` it looks at the state file, so a link made by
/// `cdash-agent link` or the dialog, or a file that went bad, is noticed
/// within one poll; every `timing.check_in` it asks the service.
pub fn spawn(account: Arc<Account>, ctx: Arc<Ctx>, mut stop: watch::Receiver<bool>) {
    tokio::spawn(async move {
        let poll = account.cfg.timing.poll;
        let mut sup = Supervisor {
            account,
            ctx,
            lock: None,
            last_check_in: None,
            removed: false,
        };
        while !*stop.borrow_and_update() {
            tokio::select! {
                r = stop.changed() => if r.is_err() { break },
                // A check-in waiting on a dead service must not hold up a stop.
                _ = async { sup.tick().await; tokio::time::sleep(poll).await } => {}
            }
        }
        sup.stop_tunnel();
    });
}

struct Supervisor {
    account: Arc<Account>,
    ctx: Arc<Ctx>,
    /// Held from the first poll that got it until the supervisor ends: the
    /// holder is the one agent in this state directory that runs the tunnel.
    lock: Option<File>,
    last_check_in: Option<Instant>,
    /// The service said this computer is gone and the state file would not go.
    removed: bool,
}

impl Supervisor {
    fn set(&self, status: RemoteStatus) {
        self.account.status.send_if_modified(|now| {
            let changed = *now != status;
            if changed {
                *now = status;
            }
            changed
        });
    }

    fn error(&self, reason: String) {
        self.set(RemoteStatus::Error { reason });
    }

    async fn tick(&mut self) {
        if self.lock.is_none() {
            match try_lock(&self.account.claude_dir) {
                Ok(Some(f)) => self.lock = Some(f),
                Ok(None) => return self.set(RemoteStatus::OtherAgent),
                Err(e) => return self.error(format!("cannot take cdash-remote.lock: {e}")),
            }
        }
        if self.removed {
            return self.forget().await;
        }
        let st = match state::load(&self.account.claude_dir) {
            Ok(Some(st)) => st,
            Ok(None) => {
                self.stop_tunnel();
                // Whatever was linked before is not what a later link will be.
                self.account.sessions.clear();
                self.last_check_in = None;
                return self.set(RemoteStatus::NotLinked);
            }
            // Never deleted: the secret may still be in it.
            Err(e) => {
                self.stop_tunnel();
                return self.error(e.to_string());
            }
        };
        self.ensure_tunnel(&st);
        let every = self.account.cfg.timing.check_in;
        if self.last_check_in.is_some_and(|at| at.elapsed() < every) {
            return;
        }
        self.last_check_in = Some(Instant::now());
        match check_in_once(&self.account, &st).await {
            Ok(CheckOutcome::Kept { dropped: 0 }) => {}
            // Connections opened with a session that is gone must not outlive it.
            Ok(CheckOutcome::Kept { .. }) => self.restart_tunnel(&st),
            Ok(CheckOutcome::Removed) => self.forget().await,
            // Not an answer: nothing changes, and the next check-in tries again.
            Err(ServiceError::Unreachable(why) | ServiceError::Refused(why)) => self
                .ctx
                .host
                .log
                .push(format!("remote access: check-in failed: {why}")),
        }
    }

    /// The owner removed this computer: nothing of the link stays here. A state
    /// file that will not go is tried again at the next poll, not left to look linked.
    async fn forget(&mut self) {
        self.stop_tunnel();
        self.account.sessions.clear();
        match state::delete(&self.account.claude_dir).await {
            Ok(()) => {
                self.removed = false;
                self.last_check_in = None;
                self.set(RemoteStatus::NotLinked);
            }
            Err(e) => {
                self.removed = true;
                self.error(format!("cannot remove cdash-remote.json: {e}"));
            }
        }
    }

    // Task 8 turns these three into the tunnel task's start, stop and restart,
    // and `ctx` is what it serves. Until then a linked computer reads `Connecting`.
    fn ensure_tunnel(&mut self, _st: &LinkState) {
        self.set(RemoteStatus::Connecting);
    }

    fn stop_tunnel(&mut self) {}

    fn restart_tunnel(&mut self, _st: &LinkState) {}
}

/// `Ok(None)`: another open file description holds the lock, in this process or
/// another (`flock` locks belong to the open file, so two agents in one test
/// process exclude each other too). Closing the file frees it.
fn try_lock(claude_dir: &Path) -> io::Result<Option<File>> {
    use std::os::unix::fs::OpenOptionsExt;
    let f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(state::lock_path(claude_dir))?;
    match rustix::fs::flock(&f, rustix::fs::FlockOperation::NonBlockingLockExclusive) {
        Ok(()) => Ok(Some(f)),
        Err(rustix::io::Errno::WOULDBLOCK) => Ok(None),
        Err(e) => Err(e.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_status_reads_as_a_tagged_object() {
        let shown = |s: RemoteStatus| serde_json::to_string(&s).unwrap();
        assert_eq!(shown(RemoteStatus::NotLinked), r#"{"state":"not_linked"}"#);
        assert_eq!(
            shown(RemoteStatus::OtherAgent),
            r#"{"state":"other_agent"}"#
        );
        assert_eq!(
            shown(RemoteStatus::ReplacedElsewhere),
            r#"{"state":"replaced_elsewhere"}"#
        );
        assert_eq!(
            shown(RemoteStatus::Error { reason: "x".into() }),
            r#"{"state":"error","reason":"x"}"#
        );
    }
}
