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
pub mod tunnel;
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
use std::time::{Duration, Instant};
use tokio::sync::{watch, Notify};
use tokio::task::JoinHandle;
use tunnel::TunnelEnd;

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
    /// Wakes the supervisor to check in at once, not at the next interval.
    pub check_now: Notify,
    /// Held across all of a link or an unlink from the dashboard, so two at once
    /// cannot both find the computer unlinked. A `cdash-agent link` in another
    /// process does not take it.
    pub link_lock: tokio::sync::Mutex<()>,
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
            check_now: Notify::new(),
            link_lock: tokio::sync::Mutex::new(()),
        })
    }

    /// Sets the status, and wakes the watchers only when it changed.
    pub fn set_status(&self, status: RemoteStatus) {
        self.status.send_if_modified(|now| {
            let changed = *now != status;
            if changed {
                *now = status;
            }
            changed
        });
    }
}

/// Lowercase hex SHA-256: how the account service keeps every secret it is given.
pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Runs until `stop` flips (or its sender is gone), then ends the tunnel and drops
/// the lock. Every `timing.poll` it looks at the state file, so a link made by
/// `cdash-agent link` or the dialog, or a file that went bad, is noticed
/// within one poll; every `timing.check_in` it asks the service, and sooner
/// when `check_now` says to.
pub fn spawn(account: Arc<Account>, ctx: Arc<Ctx>, mut stop: watch::Receiver<bool>) {
    tokio::spawn(async move {
        let mut sup = Supervisor {
            account,
            ctx,
            server_stop: stop.clone(),
            lock: None,
            last_check_in: None,
            check_requested: false,
            removed: false,
            tunnel: None,
            replaced: false,
        };
        while !*stop.borrow_and_update() {
            tokio::select! {
                r = stop.changed() => if r.is_err() { break },
                // A check-in waiting on a dead service must not hold up a stop.
                () = sup.round() => {}
            }
        }
        // Not in the select: a round that was cut off may have left the tunnel half stopped.
        sup.stop_tunnel().await;
    });
}

/// The longest the supervisor waits for a tunnel that was told to stop, before it
/// aborts it: the tunnel's own close waits up to 2 s for the relay's answer.
const JOIN: Duration = Duration::from_secs(5);

/// A running `tunnel::run`.
struct Tunnel {
    /// What it dials with: another link is another tunnel.
    st: LinkState,
    stop: watch::Sender<bool>,
    handle: JoinHandle<TunnelEnd>,
}

struct Supervisor {
    account: Arc<Account>,
    ctx: Arc<Ctx>,
    /// The server's stop: what the event streams served through the tunnel end on.
    server_stop: watch::Receiver<bool>,
    /// Held from the first poll that got it until the supervisor ends: the
    /// holder is the one agent in this state directory that runs the tunnel.
    lock: Option<File>,
    last_check_in: Option<Instant>,
    /// `check_now` rang: check in on this tick, whatever `timing.check_in` says.
    check_requested: bool,
    /// The service said this computer is gone and the state file would not go.
    removed: bool,
    /// At most one, and only while this agent holds the lock.
    tunnel: Option<Tunnel>,
    /// A newer tunnel took this one's place: no dialing until "use here".
    replaced: bool,
}

impl Supervisor {
    fn error(&self, reason: String) {
        self.account.set_status(RemoteStatus::Error { reason });
    }

    /// One look at the state file and the service, then a wait for the next poll,
    /// cut short by "use here" or a request to check in.
    async fn round(&mut self) {
        self.tick().await;
        let account = Arc::clone(&self.account);
        tokio::select! {
            () = tokio::time::sleep(account.cfg.timing.poll) => {}
            () = account.check_now.notified() => self.check_requested = true,
            () = account.use_here.notified() => self.replaced = false,
        }
    }

    async fn tick(&mut self) {
        if self.lock.is_none() {
            match try_lock(&self.account.claude_dir) {
                Ok(Some(f)) => self.lock = Some(f),
                Ok(None) => return self.account.set_status(RemoteStatus::OtherAgent),
                Err(e) => return self.error(format!("cannot take cdash-remote.lock: {e}")),
            }
        }
        if self.removed {
            return self.forget().await;
        }
        let st = match state::load(&self.account.claude_dir) {
            Ok(Some(st)) => st,
            Ok(None) => {
                self.stop_tunnel().await;
                // Whatever was linked before is not what a later link will be.
                self.account.sessions.clear();
                self.last_check_in = None;
                self.replaced = false;
                return self.account.set_status(RemoteStatus::NotLinked);
            }
            // Never deleted: the secret may still be in it.
            Err(e) => {
                self.stop_tunnel().await;
                self.replaced = false;
                return self.error(e.to_string());
            }
        };
        self.ensure_tunnel(&st).await;
        let every = self.account.cfg.timing.check_in;
        if !self.check_requested && self.last_check_in.is_some_and(|at| at.elapsed() < every) {
            return;
        }
        self.check_requested = false;
        self.last_check_in = Some(Instant::now());
        match check_in_once(&self.account, &st).await {
            Ok(CheckOutcome::Kept { dropped: 0 }) => {}
            // Connections opened with a session that is gone must not outlive it.
            Ok(CheckOutcome::Kept { .. }) => self.restart_tunnel(&st).await,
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
        self.stop_tunnel().await;
        self.account.sessions.clear();
        self.replaced = false;
        match state::delete(&self.account.claude_dir).await {
            Ok(()) => {
                self.removed = false;
                self.last_check_in = None;
                self.account.set_status(RemoteStatus::NotLinked);
            }
            Err(e) => {
                self.removed = true;
                self.error(format!("cannot remove cdash-remote.json: {e}"));
            }
        }
    }

    /// Makes sure the tunnel for `st` runs, unless a newer one took its place and
    /// the owner has not asked to use this computer here again.
    async fn ensure_tunnel(&mut self, st: &LinkState) {
        if self.tunnel.as_ref().is_some_and(|t| t.st != *st) {
            self.stop_tunnel().await;
            self.replaced = false;
        }
        if self.tunnel.as_ref().is_some_and(|t| t.handle.is_finished()) {
            if let Some(t) = self.tunnel.take() {
                match t.handle.await {
                    Ok(end) => self.replaced = matches!(end, TunnelEnd::Replaced),
                    Err(e) => self
                        .ctx
                        .host
                        .log
                        .push(format!("remote access: the tunnel task failed: {e}")),
                }
            }
        }
        if self.tunnel.is_none() && !self.replaced {
            self.account.set_status(RemoteStatus::Connecting);
            let (stop, stop_rx) = watch::channel(false);
            let app = tunnel::router(
                Arc::clone(&self.ctx),
                Arc::clone(&self.account),
                st,
                self.server_stop.clone(),
            );
            let handle = tokio::spawn(tunnel::run(
                Arc::clone(&self.account),
                st.clone(),
                app,
                stop_rx,
            ));
            self.tunnel = Some(Tunnel {
                st: st.clone(),
                stop,
                handle,
            });
        }
    }

    /// Ends the tunnel and waits for it, so that no two run for one computer and
    /// the lock is never freed under one. Cancel-safe: the tunnel stays in `self`
    /// until it has been joined, so a later call finishes the job.
    async fn stop_tunnel(&mut self) {
        let Some(t) = &mut self.tunnel else { return };
        let _ = t.stop.send(true);
        if tokio::time::timeout(JOIN, &mut t.handle).await.is_err() {
            t.handle.abort();
            let _ = (&mut t.handle).await;
        }
        self.tunnel = None;
    }

    async fn restart_tunnel(&mut self, st: &LinkState) {
        self.stop_tunnel().await;
        self.ensure_tunnel(st).await;
    }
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
