use super::cache::TranscriptCache;
use super::git::GitCache;
use super::opened::Opened;
use super::sessions::now_ms;
use super::usage::UsageCache;
use crate::host::cmd::Runner;
use crate::host::init::Host;
use crate::sites::sessions::SiteSessions;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const PURGED_FILE: &str = "cdash-purged.json";

/// What the dashboard knows about a session it launched itself. Mirrors the
/// values Node stored in `ctx.meta` (`lib/collect.js:137,149,234`).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Meta {
    pub model: Option<String>,
    pub effort: Option<String>,
    pub rc_link: Option<String>,
}

/// When a conversation was last resumed, and in which tmux session.
pub type Resumed = Option<(Instant, String)>;

/// How long a process may outlive the tmux session it was ended with.
const ENDING_FOR: Duration = Duration::from_secs(30);

/// The shared context every collect entry point takes. Mirrors the `ctx`
/// object built in `server.js:20-26`, plus the two caches and the `Runner`,
/// which in Node were module-level globals.
pub struct Ctx {
    pub host: Host,
    pub runner: Arc<Runner>,
    pub claude_dir: PathBuf,
    /// A second mount to report alongside `/`, e.g. `/mnt/d` (`server.js:22`).
    pub disk_extra: Option<String>,
    pub places_file: PathBuf,
    pub meta: Mutex<HashMap<String, Meta>>,
    pub purged: Mutex<HashSet<String>>,
    /// The sids of the last `/api/sessions`' running sessions, and when that was; `None` before the first
    /// and after `forget_running`.
    pub running_sids: Mutex<Option<(std::time::Instant, HashSet<String>)>>,
    /// Which folders have a past session that counts; see `projects`.
    pub folders: super::projects::Folders,
    /// When each session was last opened; see `opened_at`.
    pub opened: Opened,
    pub pin_lock: tokio::sync::Mutex<()>,
    /// By session id: where a running Claude session's conversation is when not under its folder, and when that was looked
    /// for; see `lookup::conversation_file`.
    pub elsewhere: Mutex<HashMap<String, (Instant, Option<PathBuf>)>>,
    /// Per conversation; see `spawn::lock_conversation`.
    pub resumed: Mutex<HashMap<String, Arc<tokio::sync::Mutex<Resumed>>>>,
    pub transcripts: TranscriptCache,
    pub search: super::search::SearchCache,
    pub summaries: super::summaries::SummaryCache,
    pub git: Arc<GitCache>,
    /// Claude subscription limits, refreshed off the poll path.
    pub usage: Arc<UsageCache>,
    pub codex_usage: Arc<UsageCache>,
    /// Model catalogs with the instant they go stale; a failed probe keeps the last one.
    pub codex_models: tokio::sync::Mutex<Option<(std::time::Instant, Vec<super::codex::ModelChoice>)>>,
    /// Whether Claude Code last said it is signed out, and when; see `settings::blocked`.
    pub claude_signed_out: tokio::sync::Mutex<Option<(std::time::Instant, bool)>>,
    pub opencode_models: tokio::sync::Mutex<HashMap<String, (std::time::Instant, Vec<super::opencode::ModelChoice>)>>,
    pub opencode_threads: tokio::sync::Mutex<Option<(std::time::Instant, Vec<super::opencode::Thread>)>>,
    /// Codex's thread list as of the last read; see `codex::history`.
    pub codex_threads: tokio::sync::Mutex<Option<(std::time::Instant, Vec<super::codex::Thread>)>>,
    /// Set once at boot when `CDASH_AUTH` includes `password`. A `OnceLock`
    /// because `Ctx` is shared behind an `Arc` by the time the policy exists.
    pub password: std::sync::OnceLock<crate::auth::login::PasswordState>,
    /// This computer's account, set once at boot when the build has an account
    /// service; absent, remote access is off.
    pub account: std::sync::OnceLock<Arc<crate::account::Account>>,
    /// One hub per pane that can chat, started by the first `/api/chat` for it, or for all of them by
    /// a live page or the notifier; see `notify::ensure_hubs`.
    pub chats: tokio::sync::Mutex<HashMap<String, crate::chat::hub::Hub>>,
    /// One hub per opened subagent, by session name and the subagent's id; see `sub::hub_for`.
    pub subchats: tokio::sync::Mutex<HashMap<(String, String), crate::chat::hub::Hub>>,
    /// Sockets per session whose device is looking at it; see `FocusGuard`.
    pub focus: Mutex<HashMap<String, usize>>,
    /// Finished, failed and needs-an-answer notes from every hub.
    pub notes: tokio::sync::broadcast::Sender<crate::chat::notify::Note>,
    /// The scheduled runs this agent starts and follows.
    pub schedules: crate::schedule::runner::Shared,
    /// Counts up whenever the session list would show something new.
    pub changes: tokio::sync::watch::Sender<u64>,
    /// Pids of headless `claude` processes the agent started itself.
    // external.rs already skips `sdk-cli` sessions; this survives a change of that entrypoint.
    pub own_pids: Mutex<HashSet<i32>>,
    /// Processes of the sessions ended last, and when; see `is_ending`.
    ending_pids: Mutex<HashMap<i32, Instant>>,
    /// The port Claude's permission hook posts to, while that listener runs.
    pub hook_port: Option<u16>,
    /// The dashboard's own port, while `serve` runs it.
    pub port: Option<u16>,
    /// Who is let into which local site.
    pub sites: SiteSessions,
    /// Whether tmux has `new-session -e` (3.2+), once `tmux -V` answered; see `spawn::launch_hook_port`.
    pub tmux_env: tokio::sync::OnceCell<bool>,
}

impl Ctx {
    pub fn new(host: Host, claude_dir: PathBuf, disk_extra: Option<String>) -> Self {
        // `Host` owns a `Runner` too, but not behind an `Arc`, and the git
        // cache's background task needs one. Same resolved PATH, same log
        // buffer; only the log-once set is per-runner.
        let runner = Arc::new(Runner::new(host.path.clone(), Arc::clone(&host.log)));
        // A missing or unreadable file is an empty list: nothing was purged yet.
        let purged = std::fs::read_to_string(claude_dir.join(PURGED_FILE))
            .ok()
            .and_then(|json| serde_json::from_str(&json).ok())
            .unwrap_or_default();
        Self {
            places_file: claude_dir.join("cdash-places.json"),
            opened: Opened::load(&claude_dir, now_ms()),
            host,
            runner,
            claude_dir,
            disk_extra,
            meta: Mutex::new(HashMap::new()),
            purged: Mutex::new(purged),
            running_sids: Mutex::new(None),
            folders: super::projects::Folders::default(),
            pin_lock: tokio::sync::Mutex::new(()),
            elsewhere: Mutex::new(HashMap::new()),
            resumed: Mutex::new(HashMap::new()),
            transcripts: TranscriptCache::new(),
            search: super::search::SearchCache::default(),
            summaries: super::summaries::SummaryCache::default(),
            git: Arc::new(GitCache::new()),
            usage: Arc::new(UsageCache::new()),
            codex_usage: Arc::new(UsageCache::new()),
            codex_models: tokio::sync::Mutex::new(None),
            claude_signed_out: tokio::sync::Mutex::new(None),
            opencode_models: tokio::sync::Mutex::new(HashMap::new()),
            opencode_threads: tokio::sync::Mutex::new(None),
            codex_threads: tokio::sync::Mutex::new(None),
            password: std::sync::OnceLock::new(),
            account: std::sync::OnceLock::new(),
            chats: tokio::sync::Mutex::new(HashMap::new()),
            subchats: tokio::sync::Mutex::new(HashMap::new()),
            focus: Mutex::new(HashMap::new()),
            notes: tokio::sync::broadcast::channel(64).0,
            schedules: crate::schedule::runner::Shared::default(),
            changes: tokio::sync::watch::channel(0).0,
            own_pids: Mutex::new(HashSet::new()),
            ending_pids: Mutex::new(HashMap::new()),
            hook_port: None,
            port: None,
            sites: SiteSessions::default(),
            tmux_env: tokio::sync::OnceCell::new(),
        }
    }

    pub fn meta_get(&self, name: &str) -> Option<Meta> {
        self.meta.lock().unwrap_or_else(|e| e.into_inner()).get(name).cloned()
    }

    /// Read-modify-write under a single lock. `meta_get` + `meta_set` is not a
    /// guard on a multi-threaded runtime: a `POST /api/kill` landing in the gap
    /// is re-inserted by the write.
    pub fn meta_update(&self, name: &str, f: impl FnOnce(&mut Meta)) -> bool {
        let mut g = self.meta.lock().unwrap_or_else(|e| e.into_inner());
        match g.get_mut(name) {
            Some(m) => {
                f(m);
                true
            }
            None => false,
        }
    }

    pub fn meta_set(&self, name: &str, m: Meta) {
        self.meta.lock().unwrap_or_else(|e| e.into_inner()).insert(name.to_string(), m);
    }

    pub fn meta_has(&self, name: &str) -> bool {
        self.meta.lock().unwrap_or_else(|e| e.into_inner()).contains_key(name)
    }

    pub fn meta_delete(&self, name: &str) {
        self.meta.lock().unwrap_or_else(|e| e.into_inner()).remove(name);
    }

    /// Hide a session from the resumable list, or show it again, and keep that
    /// across agent restarts (`cdash-purged.json`, beside `cdash-pins.json`).
    /// The in-memory change stands even when the save fails; the caller says so.
    // shortcut: a blocking write under the lock; the file holds a few UUIDs, so move it to a task only if it ever grows
    pub fn set_purged(&self, sid: &str, purged: bool) -> std::io::Result<()> {
        let mut set = self.purged.lock().unwrap_or_else(|e| e.into_inner());
        let changed = if purged { set.insert(sid.to_owned()) } else { set.remove(sid) };
        if !changed {
            return Ok(()); // every resume asks to un-purge; most sessions were never purged
        }
        let mut sids: Vec<_> = set.iter().collect();
        sids.sort();
        let file = self.claude_dir.join(PURGED_FILE);
        let tmp = self.claude_dir.join(format!("{PURGED_FILE}.tmp"));
        std::fs::write(&tmp, serde_json::to_string(&sids)?)?;
        std::fs::rename(&tmp, file)?;
        self.changed();
        Ok(())
    }

    /// A resume brings the session back. Failing to save that must not fail the resume.
    pub fn unpurge(&self, sid: &str) {
        if let Err(e) = self.set_purged(sid, false) {
            self.host.log.push(format!("Could not save that {sid} is listed again: {e}"));
        }
    }

    /// A session was started or ended: whoever asks what runs looks again.
    pub fn forget_running(&self) {
        *self.running_sids.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    /// These processes' tmux session was just ended.
    pub fn ending(&self, pids: impl Iterator<Item = i32>) {
        let mut ending = self.ending_pids.lock().unwrap_or_else(|e| e.into_inner());
        ending.retain(|_, at| at.elapsed() < ENDING_FOR);
        ending.extend(pids.map(|pid| (pid, Instant::now())));
    }

    /// It still runs only because it has not noticed yet: no session in another terminal.
    pub fn is_ending(&self, pid: i32) -> bool {
        self.ending_pids.lock().unwrap_or_else(|e| e.into_inner()).get(&pid).is_some_and(|at| at.elapsed() < ENDING_FOR)
    }

    /// Tells whoever follows `changes` that the session list has something new.
    pub fn changed(&self) {
        self.changes.send_modify(|n| *n += 1);
    }

    /// Is any connected device looking at this session right now?
    pub fn focused(&self, name: &str) -> bool {
        self.focus.lock().unwrap_or_else(|e| e.into_inner()).contains_key(name)
    }

    /// Marks `name` opened now, tells the pages, and logs a failed save.
    pub fn open_session(&self, name: &str) {
        self.open_session_at(name, now_ms());
    }

    fn open_session_at(&self, name: &str, at: f64) {
        if let Err(e) = self.opened.mark(name, at) {
            self.host.log.push(format!("Could not save that {name} was opened: {e}"));
        }
        self.changed();
    }

    /// `f64::INFINITY` while someone looks at it.
    pub fn opened_at(&self, name: &str) -> f64 {
        if self.focused(name) { f64::INFINITY } else { self.opened.at(name) }
    }
}

/// One socket's vote in `Ctx::focus`. Counts at most once however often it is
/// set, and a dropped guard (closed or vanished socket) counts as off.
pub struct FocusGuard<'a> {
    ctx: &'a Ctx,
    name: &'a str,
    on: bool,
}

impl<'a> FocusGuard<'a> {
    pub fn new(ctx: &'a Ctx, name: &'a str) -> Self {
        Self { ctx, name, on: false }
    }

    pub fn set(&mut self, on: bool) {
        self.turn(on, now_ms());
    }

    /// Its socket is given up: nobody looked through it after `heard` (epoch ms), though another device may have.
    pub fn lost(&mut self, heard: f64) {
        self.turn(false, heard.max(self.ctx.opened.at(self.name)));
    }

    fn turn(&mut self, on: bool, opened: f64) {
        if on == self.on {
            return;
        }
        self.on = on;
        let mut m = self.ctx.focus.lock().unwrap_or_else(|e| e.into_inner());
        if on {
            *m.entry(self.name.to_string()).or_insert(0) += 1;
        } else if let Some(n) = m.get_mut(self.name) {
            *n -= 1;
            if *n == 0 {
                m.remove(self.name);
            }
        }
        drop(m);
        self.ctx.open_session_at(self.name, opened);
    }
}

impl Drop for FocusGuard<'_> {
    fn drop(&mut self) {
        self.set(false);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::tmux_io::tests::tempfile_path;

    #[test]
    fn focus_counts_each_connection_once_and_a_dropped_one_counts_as_off() {
        let ctx = crate::chat::claude::tests::ctx_with_path(tempfile_path("focus"), String::new());
        let (mut a, mut b) = (FocusGuard::new(&ctx, "cdash-a"), FocusGuard::new(&ctx, "cdash-a"));
        a.set(true);
        a.set(true);
        b.set(true);
        assert_eq!(ctx.focus.lock().unwrap().get("cdash-a"), Some(&2));
        a.set(false);
        assert!(ctx.focused("cdash-a"), "the other device still looks");
        drop(b);
        assert!(!ctx.focused("cdash-a") && !ctx.focus.lock().unwrap().contains_key("cdash-a"));
    }

    #[test]
    fn looking_at_a_session_opens_it_and_so_does_looking_away() {
        let dir = tempfile_path("focus-opened");
        std::fs::create_dir_all(&dir).unwrap();
        let ctx = crate::chat::claude::tests::ctx_with_path(dir, String::new());
        let first = ctx.opened_at("cdash-a");
        let changes = ctx.changes.subscribe();
        let mut look = FocusGuard::new(&ctx, "cdash-a");
        look.set(true);
        assert_eq!(ctx.opened_at("cdash-a"), f64::INFINITY);
        std::thread::sleep(std::time::Duration::from_millis(5));
        drop(look);
        assert!(ctx.opened_at("cdash-a") > first && ctx.opened_at("cdash-a").is_finite());
        assert!(changes.has_changed().unwrap());
    }

    #[test]
    fn a_socket_that_went_silent_counts_as_looking_until_it_was_last_heard() {
        let dir = tempfile_path("focus-lost");
        std::fs::create_dir_all(&dir).unwrap();
        let ctx = crate::chat::claude::tests::ctx_with_path(dir, String::new());
        let pause = || std::thread::sleep(std::time::Duration::from_millis(5));
        let look = || {
            let mut look = FocusGuard::new(&ctx, "cdash-a");
            look.set(true);
            pause();
            let heard = now_ms();
            pause();
            (look, heard)
        };
        let (mut phone, heard) = look();
        phone.lost(heard);
        drop(phone);
        assert_eq!(ctx.opened_at("cdash-a"), heard, "a turn that ended since then was not seen");

        let (mut phone, heard) = look();
        ctx.open_session("cdash-a"); // on another device, since
        phone.lost(heard);
        let opened = ctx.opened_at("cdash-a");
        assert!(opened > heard && opened.is_finite(), "seen on the other device");

        FocusGuard::new(&ctx, "cdash-a").lost(now_ms());
        assert_eq!(ctx.opened_at("cdash-a"), opened, "a socket that was not looking opens nothing");
    }
}
