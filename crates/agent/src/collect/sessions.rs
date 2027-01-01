use super::ctx::{Ctx, Meta};
use super::external::{claude_tail, external_sessions, Session};
use super::fsio::read_lossy;
use super::lookup::{conversation_file, custom_title, session_file_for, title_beside, transcript_for};
use super::past::{past_sessions, Found, Want};
use super::search::folder;
use super::state::{judge_bridge, judge_claude, Facts, Status};
use crate::chat::hub::Now;
use crate::chat::turn::{of_transcript, Turn};
use crate::host::disk::{disk_usage, DiskUsage};

use crate::parse::git::parse_git_status;
use crate::parse::history::{group_history, HistoryGroup};
use crate::parse::paths::project_dir_name;
use crate::parse::search::Query;
use crate::parse::tmux::{parse_tmux_panes, PANE_FORMAT};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

/// First page of the resumable list, and how far each "Show more" grows it
/// (mirrors the `resumable.length >= 20` break, `lib/collect.js:269`).
pub const RESUMABLE_MAX: usize = 20;

/// How far "Show more" can grow the list. Each entry can occupy a slot in the
/// 200-entry transcript cache; a list past that wipes it and reparses every poll.
pub const RESUMABLE_CEILING: usize = 100;

/// How long a refresh waits for the list of open hubs.
// shortcut: while a hub takes longer than 500 ms to open, a refresh sees no hub and misses open cards; let `hub_for` ask tmux before it takes the lock if that shows.
const HUBS_WAIT: Duration = Duration::from_millis(500);

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Resumable {
    #[serde(rename = "displayName", skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    pub sid: String,
    pub dir: Option<String>,
    pub ts: f64,
    pub branch: Option<String>,
    pub prompts: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
    /// What the model picker selects for this session; `model` is the display chip.
    #[serde(rename = "modelId", skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip)]
    pub source_file: Option<PathBuf>,
    /// Set while searching: the session matched the query.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub matched: bool,
    /// The line of the session that matched.
    #[serde(rename = "matchLine", skip_serializing_if = "Option::is_none")]
    pub match_line: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Stats {
    #[serde(rename = "cpuPct")]
    pub cpu_pct: Option<u32>,
    #[serde(rename = "ramUsedKb")]
    pub ram_used_kb: u64,
    #[serde(rename = "ramTotalKb")]
    pub ram_total_kb: u64,
    pub disks: Vec<DiskUsage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub battery: Option<crate::host::battery::Battery>,
    /// Absent for API-key users and until the first refresh lands; the strip
    /// simply shows no Claude tiles rather than empty ones.
    #[serde(rename = "claudeUsage", skip_serializing_if = "Option::is_none")]
    pub claude_usage: Option<Vec<crate::collect::usage::UsageLimit>>,
    #[serde(rename = "codexUsage", skip_serializing_if = "Option::is_none")]
    pub codex_usage: Option<Vec<crate::collect::usage::UsageLimit>>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SessionsResponse {
    /// The text searched for, when the request carried one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    pub running: Vec<Session>,
    pub pinned: Vec<Resumable>,
    pub resumable: Vec<Resumable>,
    /// Every folder with a session, the last used first; the same with and without a query.
    pub projects: Vec<super::projects::Project>,
    pub stats: Stats,
    /// The dashboard-wide switch (`collect::settings`), so every device shows it.
    #[serde(rename = "remoteControl")]
    pub remote_control: bool,
    /// Why the switch is off and cannot be turned on; see `collect::settings::blocked`.
    #[serde(rename = "remoteControlBlocked", skip_serializing_if = "Option::is_none")]
    pub remote_control_blocked: Option<&'static str>,
    /// The other dashboard-wide switch, see `collect::settings::auto_allow_deletes`.
    #[serde(rename = "autoAllowDeletes")]
    pub auto_allow_deletes: bool,
}

pub(crate) fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

/// The past Claude sessions of `history.jsonl`, newest first. `cwd` is the folder that has the conversation: a session
/// can move to another folder, but its conversation stays where it began. The other folder may be a removed worktree.
// shortcut: a session that moved before its first prompt stays unlisted, as no line names its first folder; look for the id in every folder if that shows.
pub(crate) async fn claude_history(ctx: &Ctx) -> Vec<HistoryGroup> {
    let hist = read_lossy(&ctx.claude_dir.join("history.jsonl")).await.unwrap_or_default();
    let mut groups = group_history(&hist);
    for g in groups.iter_mut().filter(|g| g.folders.len() > 1) {
        for folder in g.folders.iter().rev() {
            if tokio::fs::try_exists(transcript_in(ctx, folder, &g.sid)).await.unwrap_or(false) {
                g.cwd = Some(folder.clone());
                break;
            }
        }
    }
    groups
}

fn transcript_in(ctx: &Ctx, folder: &str, sid: &str) -> PathBuf {
    ctx.claude_dir.join("projects").join(project_dir_name(folder)).join(format!("{sid}.jsonl"))
}

/// The conversation file of a past Claude session.
pub(crate) fn transcript_file(ctx: &Ctx, g: &HistoryGroup) -> PathBuf {
    transcript_in(ctx, g.cwd.as_deref().unwrap_or(""), &g.sid)
}

/// A manual rename, else the animal name.
pub(crate) async fn claude_name(ctx: &Ctx, g: &HistoryGroup) -> String {
    custom_title(&ctx.claude_dir, g.cwd.as_deref().unwrap_or(""), &g.sid)
        .await
        .unwrap_or_else(|| super::names::session_name("Claude", g.cwd.as_deref().unwrap_or("?"), &g.sid))
}

/// With `query`, `resumable` holds the matches among all past sessions, and every card says whether it matched.
pub async fn collect_sessions(ctx: &Arc<Ctx>, limit: usize, query: Option<&Query>) -> SessionsResponse {
    let panes_out = ctx
        .runner
        .run("tmux", &["list-panes", "-a", "-F", PANE_FORMAT], "tmux list-panes")
        .await;
    let panes = parse_tmux_panes(&panes_out);
    let now = now_ms();

    // One sample serves every session in this response; the 200 ms rule lives
    // inside `Sampler` and must not be re-implemented here.
    let rows = {
        let mut s = ctx.host.sampler.lock().unwrap_or_else(|e| e.into_inner());
        s.sample()
    };

    // An open hub knows best what goes on in its session. One that is just being opened holds the lock
    // while it asks tmux, up to its 5 s timeout: then the sessions' own files must do.
    let hubs: HashMap<String, Now> = tokio::time::timeout(HUBS_WAIT, ctx.chats.lock())
        .await
        .map(|chats| chats.iter().filter_map(|(name, hub)| Some((name.clone(), hub.now()?))).collect())
        .unwrap_or_default();

    // Each card carries its last chat activity (ms) so the list reads like a
    // messenger inbox: newest conversation first.
    let mut running: Vec<(f64, Session)> = Vec::new();
    for p in &panes {
        let launched = p.created as f64 * 1000.0;
        if p.terminal {
            // A bare shell has no transcript, model, or Remote Control link;
            // guessing a Claude transcript from its cwd would mislabel it.
            let cpu = ctx.host.sampler.lock().unwrap_or_else(|e| e.into_inner()).tree_usage(p.pid);
            let git = Arc::clone(&ctx.git).status_for(Arc::clone(&ctx.runner), &p.path, now as u64);
            running.push((launched, Session {
                display_name: None, name: p.name.clone(), dir: p.path.clone(), pid: p.pid,
                uptime_sec: ((now / 1000.0 - p.created as f64).round() as i64).max(0),
                model: Some("Terminal".into()), effort: None, variant: None,
                provider: Some("terminal".into()), native_terminal: None, browser: false,
                rc_link: None, rc_unavailable: true,
                git: git.as_deref().map(parse_git_status), working: false, last_message: None, sid: None,
                cpu: cpu.cpu, rss_kb: cpu.rss_kb, cpu_sample_age_ms: cpu.cpu_sample_age_ms, external: false, chat: false, matched: false, pinned: false, schedule: None,
                status: Status { since: launched, ..Default::default() },
            }));
            continue;
        }
        if let Some(s) = super::opencode::snapshot(ctx, &p.name, p.pid).await {
            let renamed = match s.sid.as_deref() { Some(sid) => super::opencode::owned_name(ctx, sid).await, None => None };
            let active = match s.sid.as_deref() { Some(sid) => super::opencode::last_activity(ctx, sid).await, None => None };
            let active = active.unwrap_or(s.ts).max(launched);
            let cpu = ctx.host.sampler.lock().unwrap_or_else(|e| e.into_inner()).tree_usage(p.pid);
            let git = Arc::clone(&ctx.git).status_for(Arc::clone(&ctx.runner), &p.path, now as u64);
            // The snapshot the thread list keeps of the conversation: what its title is made from.
            let source = s.sid.as_deref().map(|sid| super::opencode::root(ctx).join(format!("{sid}.jsonl")));
            let display_name = match renamed.or(s.display_name).or_else(|| s.sid.as_deref().map(|sid| super::names::session_name("OpenCode", &s.dir, sid))) {
                Some(name) => Some(super::summaries::SummaryCache::titled(ctx, name, source.as_deref()).await),
                None => None,
            };
            let status = judge_bridge(hubs.get(&p.name).cloned(), s.working, s.tasks, s.ts, s.last_message.as_deref(), ctx.opened_at(&p.name), launched);
            running.push((active, Session {
                display_name,
                name: p.name.clone(), dir: s.dir, pid: p.pid,
                uptime_sec: ((now / 1000.0 - p.created as f64).round() as i64).max(0),
                model: s.model_label.or(s.model).or_else(|| Some("OpenCode".into())), effort: None, variant: s.variant,
                provider: Some("opencode".into()), native_terminal: Some(s.native_terminal), browser: false,
                rc_link: super::opencode::link(ctx, &p.name).await, rc_unavailable: s.rc_unavailable,
                git: git.as_deref().map(parse_git_status), working: s.working || s.tasks > 0, last_message: s.last_message, sid: s.sid,
                cpu: cpu.cpu, rss_kb: cpu.rss_kb, cpu_sample_age_ms: cpu.cpu_sample_age_ms, external: false, chat: s.chat_sock.is_some(), matched: false, pinned: false, schedule: None,
                status,
            }));
            continue;
        }
        if let Some(s) = super::codex::snapshot(ctx, &p.name, p.pid).await {
            let renamed = match s.sid.as_deref() { Some(sid) => super::codex::sid_name(ctx, sid).await, None => None };
            let active = match s.sid.as_deref() { Some(sid) => super::codex::last_activity(ctx, sid).await, None => None };
            let active = active.unwrap_or(s.ts).max(launched);
            let cpu = ctx.host.sampler.lock().unwrap_or_else(|e| e.into_inner()).tree_usage(p.pid);
            let git = Arc::clone(&ctx.git).status_for(Arc::clone(&ctx.runner), &p.path, now as u64);
            let source = match s.sid.as_deref() { Some(sid) => super::codex::rollout(ctx, sid).await, None => None };
            let display_name = match renamed.or(s.display_name).or_else(|| s.sid.as_deref().map(|sid| super::names::session_name("Codex", &s.dir, sid))) {
                Some(name) => Some(super::summaries::SummaryCache::titled(ctx, name, source.as_deref()).await),
                None => None,
            };
            let status = judge_bridge(hubs.get(&p.name).cloned(), s.working, s.tasks, s.ts, s.last_message.as_deref(), ctx.opened_at(&p.name), launched);
            running.push((active, Session {
                display_name,
                name: p.name.clone(), dir: s.dir, pid: p.pid,
                uptime_sec: ((now / 1000.0 - p.created as f64).round() as i64).max(0),
                model: s.model_label.or(s.model).or_else(|| Some("Codex".into())), effort: s.effort, variant: None,
                provider: Some("codex".into()),
                native_terminal: Some(s.native_terminal), browser: false,
                rc_link: super::codex::link(ctx, &p.name).await,
                rc_unavailable: s.rc_unavailable,
                git: git.as_deref().map(parse_git_status), working: s.working || s.tasks > 0,
                last_message: s.last_message, sid: s.sid,
                cpu: cpu.cpu, rss_kb: cpu.rss_kb, cpu_sample_age_ms: cpu.cpu_sample_age_ms,
                external: false, chat: s.native_terminal && s.chat_sock.is_some(), matched: false, pinned: false, schedule: None,
                status,
            }));
            continue;
        }
        let meta = ctx.meta_get(&p.name).unwrap_or_default();
        let sess = session_file_for(&ctx.claude_dir, p.pid).await;

        let rc_link = meta.rc_link.clone().or_else(|| {
            sess.as_ref()
                .and_then(|s| s.bridge_session_id.clone())
                .map(|id| format!("https://claude.ai/code/{id}"))
        });
        // D9: memoize a link discovered from the session file, so a later poll
        // does not have to rediscover it.
        if rc_link.is_some() && meta.rc_link.is_none() {
            ctx.meta_set(&p.name, Meta { rc_link: rc_link.clone(), ..meta.clone() });
        }

        // The pane's own session id, also while it has no transcript; only guess from mtime when the
        // session file has no id yet — several panes can share one cwd.
        let own = sess.as_ref().and_then(|s| s.session_id.clone());
        let cwd = sess.as_ref().and_then(|s| s.cwd.as_deref()).unwrap_or(&p.path);
        let tr = match &own {
            Some(sid) => conversation_file(ctx, sid, &[cwd, &p.path]).await,
            None => transcript_for(&ctx.claude_dir, &p.path, p.created).await,
        };
        let guessed = own.is_none();
        let sid = own.or_else(|| tr.as_ref()?.0.file_stem().map(|s| s.to_string_lossy().into_owned()));

        let status = sess.as_ref().and_then(|s| s.status.as_deref());
        let written = tr.as_ref().map(|(file, mtime)| (file.as_path(), *mtime));
        let working = super::external::claude_working(status, written, &rows, p.pid, now).await;
        let hub = hubs.get(&p.name).cloned();
        let busy = hub.as_ref().map_or_else(|| sess.as_ref().map_or(working, |s| s.busy(working)), |h| h.busy);
        let (mut last_message, mut last_ts, mut turn) = (None, None, Turn::default());
        if let Some((file, _)) = &tr {
            if let Some((txt, parsed)) = claude_tail(file, busy).await {
                last_message = parsed.last_assistant_text;
                last_ts = parsed.last_ts_ms;
                // A guess may be another session's.
                if hub.is_none() && !guessed {
                    turn = of_transcript(&txt);
                }
            }
        }
        let ask = hub.is_none().then_some("Waiting for you in Terminal.");
        let (blocked, turn) = hub.map_or((None, turn), |h| (h.blocked, h.turn));
        let facts = Facts { busy, working, blocked, turn, opened: ctx.opened_at(&p.name), start: launched };
        let status = judge_claude(facts, sess.as_ref(), ask, now);

        let cpu_state = {
            let mut s = ctx.host.sampler.lock().unwrap_or_else(|e| e.into_inner());
            s.tree_usage(p.pid)
        };
        let git_out =
            Arc::clone(&ctx.git).status_for(Arc::clone(&ctx.runner), &p.path, now as u64);

        let display_name = match &sid {
            Some(sid) => {
                let title = match &tr {
                    Some((file, _)) => title_beside(file).await,
                    None => custom_title(&ctx.claude_dir, cwd, sid).await,
                };
                let name = title.unwrap_or_else(|| super::names::session_name("Claude", cwd, sid));
                Some(super::summaries::SummaryCache::titled(ctx, name, tr.as_ref().map(|(file, _)| file.as_path())).await)
            }
            None => None,
        };

        let uptime_sec = ((now / 1000.0 - p.created as f64).round() as i64).max(0);
        // No link by the end of the launch's link-poll window: Remote Control
        // is not coming, so say so instead of "Waiting for link" forever.
        let rc_window = (super::spawn::RC_POLL_INTERVAL * super::spawn::RC_POLL_ATTEMPTS).as_secs() as i64;
        // The records' own clock outranks the filesystem's: a background tool
        // can (and here does) re-stamp an idle transcript's mtime, but it
        // cannot edit the conversation. mtime is only the fallback when the
        // tail yielded no timestamp.
        let active = last_ts
            .or_else(|| tr.as_ref().map(|(_, mtime)| *mtime))
            .unwrap_or(launched)
            .max(launched);
        running.push((active, Session {
            display_name,
            name: p.name.clone(),
            dir: p.path.clone(),
            pid: p.pid,
            uptime_sec,
            model: meta.model.clone(),
            effort: meta.effort.clone(),
            variant: None,
            provider: None,
            native_terminal: None,
            browser: false,
            rc_unavailable: rc_link.is_none() && uptime_sec > rc_window,
            rc_link,
            git: git_out.as_deref().map(parse_git_status),
            working,
            last_message,
            sid,
            cpu: cpu_state.cpu,
            rss_kb: cpu_state.rss_kb,
            cpu_sample_age_ms: cpu_state.cpu_sample_age_ms,
            external: false,
            chat: true,
            matched: false,
            pinned: false,
            schedule: None,
            status,
        }));
    }
    // Stable: equal times keep tmux's name order instead of flickering.
    running.sort_by(|a, b| b.0.total_cmp(&a.0));
    let mut running: Vec<Session> = running.into_iter().map(|(_, s)| s).collect();

    // Match /api/browser: the first pane per session supplies the directory.
    let mut seen = HashSet::new();
    let browser_panes: Vec<_> = panes.iter().filter(|p| seen.insert(p.name.as_str())).collect();
    let dirs: Vec<_> = browser_panes.iter().map(|p| p.path.as_str()).collect();
    let flags = super::browser::browser_flags(&ctx.claude_dir, &dirs).await;
    let live: HashSet<_> = browser_panes.into_iter().zip(flags).filter(|(_, on)| *on).map(|(p, _)| p.name.as_str()).collect();
    // Before the sessions of other terminals are added: they can have any name.
    let runs = ctx.schedules.runs.lock().unwrap_or_else(|e| e.into_inner()).clone();
    for row in &mut running {
        row.browser = live.contains(row.name.as_str());
        row.schedule = runs.get(&row.name).cloned();
    }

    // Switched off, no link is coming: nothing may report "waiting for a link".
    let remote_control = super::settings::remote_control(ctx).await;
    let remote_control_blocked = super::settings::blocked(ctx).await;
    if !remote_control {
        for row in &mut running {
            row.rc_unavailable |= row.rc_link.is_none();
        }
    }

    let pane_pids: HashSet<i32> = panes.iter().map(|p| p.pid).collect();
    running.extend(external_sessions(ctx, &rows, &pane_pids, now).await);
    if let Some(q) = query {
        for row in &mut running {
            let branch = row.git.as_ref().map_or("", |git| git.branch.as_str());
            row.matched = q.matches([row.display_name.as_deref().unwrap_or(""), folder(Some(&row.dir)), branch]);
        }
    }

    let running_sids: HashSet<_> = running.iter().filter_map(|r| r.sid.clone()).collect();
    ctx.elsewhere.lock().unwrap_or_else(|e| e.into_inner()).retain(|sid, _| running_sids.contains(sid));
    *ctx.running_sids.lock().unwrap_or_else(|e| e.into_inner()) = Some((std::time::Instant::now(), running_sids));
    let Found { pinned, resumable, refs, pins } = past_sessions(ctx, &Want { limit, query, dir: None, before: None, page: false }).await;
    for row in &mut running {
        row.pinned = row.sid.as_ref().is_some_and(|sid| pins.contains(sid));
    }
    let projects = super::projects::projects(ctx, refs, &running);

    let machine = {
        let mut s = ctx.host.sampler.lock().unwrap_or_else(|e| e.into_inner());
        s.machine_stats()
    };
    let mut disks: Vec<DiskUsage> = Vec::new();
    // Android's / is the full, read-only system image; user data lives on /data.
    if let Some(d) = disk_usage(if cfg!(target_os = "android") { "/data" } else { "/" }) {
        disks.push(d);
    }
    if let Some(extra) = ctx.disk_extra.as_deref() {
        if let Some(d) = disk_usage(extra) {
            disks.push(d);
        }
    }

    SessionsResponse {
        query: query.map(|q| q.text().to_string()),
        running,
        pinned,
        resumable,
        projects,
        remote_control,
        remote_control_blocked,
        auto_allow_deletes: super::settings::auto_allow_deletes(&ctx.claude_dir).await,
        stats: Stats {
            cpu_pct: machine.cpu_pct,
            ram_used_kb: machine.ram_used_kb,
            ram_total_kb: machine.ram_total_kb,
            disks,
            battery: crate::host::battery::battery_status(&ctx.runner).await,
            claude_usage: ctx.usage.get(&ctx.claude_dir, &ctx.host.log),
            codex_usage: ctx.codex_usage.get_codex(ctx),
        },
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::chat::tmux_io::tests::eventually;
    use crate::host::log::LogBuffer;
    use std::path::Path;

    pub(crate) fn tempdir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cdash-sess-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sessions")).unwrap();
        dir
    }

    fn ctx_for(claude_dir: PathBuf) -> Arc<Ctx> {
        let log = Arc::new(LogBuffer::new());
        // Summary jobs must never reach real provider subscriptions from unit tests.
        let bin = crate::chat::tmux_io::tests::install_stub(&claude_dir, "node", "#!/bin/sh\necho '{\"error\":\"test\"}'\n");
        let path = format!("{bin}:{}", std::env::var("PATH").unwrap_or_default());
        let host = crate::host::init::Host {
            runner: crate::host::cmd::Runner::new(path.clone(), Arc::clone(&log)),
            log,
            path,
            sampler: std::sync::Mutex::new(crate::host::sample::Sampler::new()),
        };
        let ctx = Arc::new(Ctx::new(host, claude_dir, None));
        // Hermetic: say "Codex has no threads" instead of reading this machine's ~/.codex.
        *ctx.codex_threads.try_lock().unwrap() = Some((std::time::Instant::now(), vec![]));
        ctx
    }

    /// Write a history entry plus a transcript with `turns` assistant messages.
    pub(crate) fn seed(dir: &Path, sid: &str, cwd: &str, ts: i64, turns: usize) -> String {
        let proj = dir.join("projects").join(crate::parse::paths::project_dir_name(cwd));
        std::fs::create_dir_all(&proj).unwrap();
        let body: String = (0..turns)
            .map(|i| format!("{{\"type\":\"assistant\",\"message\":{{\"content\":[{{\"type\":\"text\",\"text\":\"t{i}\"}}]}}}}\n"))
            .collect();
        std::fs::write(proj.join(format!("{sid}.jsonl")), body).unwrap();
        format!("{{\"sessionId\":\"{sid}\",\"project\":\"{cwd}\",\"timestamp\":{ts},\"display\":\"do the thing\"}}\n")
    }

    #[tokio::test]
    async fn pins_survive_restart_and_bypass_the_history_page_limit() {
        let d = tempdir("pins-old");
        let mut hist = String::new();
        for (sid, ts) in [("aaa", 500), ("bbb", 400), ("ccc", 300), ("ddd", 200), ("eee", 100)] {
            hist.push_str(&seed(&d, sid, "/p", ts, 3));
        }
        std::fs::write(d.join("history.jsonl"), hist).unwrap();
        std::fs::write(d.join("cdash-pins.json"), r#"["eee"]"#).unwrap();
        for _ in 0..2 {
            let r = serde_json::to_value(collect_sessions(&ctx_for(d.clone()), 1, None).await).unwrap();
            assert_eq!(r["pinned"][0]["sid"], "eee");
            assert_eq!(r["pinned"].as_array().unwrap().len(), 1);
            assert_eq!(r["resumable"][0]["sid"], "aaa");
            assert_eq!(r["resumable"].as_array().unwrap().len(), 1);
        }
        std::fs::write(d.join("cdash-pins.json"), r#"["aaa","bbb","ccc","eee"]"#).unwrap();
        let r = serde_json::to_value(collect_sessions(&ctx_for(d), 1, None).await).unwrap();
        assert_eq!(r["pinned"].as_array().unwrap().len(), 4);
        assert_eq!(r["resumable"][0]["sid"], "ddd", "pins must not exhaust the ordinary scan budget");
    }

    #[tokio::test]
    async fn codex_pins_do_not_consume_resumable_slots() {
        let d = tempdir("pins-codex");
        std::fs::write(d.join("history.jsonl"), seed(&d, "aaa", "/p", 300, 3)).unwrap();
        std::fs::write(d.join("cdash-pins.json"), r#"["codex-pinned"]"#).unwrap();
        let ctx = ctx_for(d);
        *ctx.codex_threads.lock().await = Some((std::time::Instant::now(),
            serde_json::from_value(serde_json::json!([
                {"sid":"codex-pinned", "dir":"/work", "title":"old", "ts":100,
                 "model":null, "effort":null}
            ])).unwrap()));
        let r = serde_json::to_value(collect_sessions(&ctx, 1, None).await).unwrap();
        assert_eq!(r["pinned"][0]["sid"], "codex-pinned");
        assert_eq!(r["resumable"][0]["sid"], "aaa");
        ctx.purged.lock().unwrap().insert("codex-pinned".into());
        let r = serde_json::to_value(collect_sessions(&ctx, 1, None).await).unwrap();
        assert_eq!(r["pinned"], serde_json::json!([]));
    }

    #[tokio::test]
    async fn a_running_pin_returns_to_pinned_when_it_stops() {
        let d = tempdir("pins-running");
        std::fs::write(d.join("history.jsonl"), seed(&d, "aaa", "/proj", 300, 3)).unwrap();
        std::fs::write(d.join("cdash-pins.json"), r#"["aaa"]"#).unwrap();
        std::fs::write(d.join("sessions/4242.json"), r#"{"sessionId":"aaa","cwd":"/proj"}"#).unwrap();
        let path = fake_tmux(&d, "cdash-test-1200-abc|4242|1785050000||/proj");
        let ctx = ctx_with_path(d.clone(), path);
        *ctx.codex_threads.lock().await = Some((std::time::Instant::now(), vec![]));
        let r = serde_json::to_value(collect_sessions(&ctx, 1, None).await).unwrap();
        assert_eq!(r["running"][0]["sid"], "aaa");
        assert_eq!(r["pinned"], serde_json::json!([]));
        assert_eq!(r["resumable"], serde_json::json!([]));
        fake_tmux(&d, "");
        let r = serde_json::to_value(collect_sessions(&ctx, 1, None).await).unwrap();
        assert_eq!(r["running"], serde_json::json!([]));
        assert_eq!(r["pinned"][0]["sid"], "aaa");
        assert_eq!(r["resumable"], serde_json::json!([]));
    }

    #[tokio::test]
    async fn a_running_session_can_be_pinned_and_stays_so_when_it_ends() {
        use crate::collect::{past::page, pins::set_pin};
        const SID: &str = "2f8a1c94-3b7e-4d51-9a02-6c5f8e1b7d34";
        let d = tempdir("pin-running");
        std::fs::write(d.join("history.jsonl"), seed(&d, SID, "/proj", 300, 1)).unwrap();
        std::fs::write(d.join("sessions/4242.json"), format!(r#"{{"sessionId":"{SID}","cwd":"/proj"}}"#)).unwrap();
        let ctx = quiet(d.clone(), "cdash-a|4242|1785050000||/proj");
        let list = || async { serde_json::to_value(collect_sessions(&ctx, RESUMABLE_MAX, None).await).unwrap() };
        let none = serde_json::json!([]);
        assert!(list().await["running"][0].get("pinned").is_none());
        set_pin(&ctx, SID, true).await.unwrap();
        let r = list().await;
        assert_eq!((&r["running"][0]["pinned"], &r["pinned"]), (&serde_json::json!(true), &none));

        fake_tmux(&d, "");
        let r = list().await;
        assert_eq!((&r["running"], &r["pinned"][0]["sid"], &r["projects"][0]["dir"]), (&none, &SID.into(), &"/proj".into()));
        for dir in [None, Some("/proj")] {
            let p = page(&ctx, dir, None).await;
            assert_eq!((p.pinned.len(), p.sessions.len()), (1, 0), "{dir:?}, with one reply");
        }

        set_pin(&ctx, SID, false).await.unwrap();
        let mut changes = ctx.changes.subscribe();
        let r = list().await;
        assert_eq!((&r["pinned"], &r["resumable"]), (&none, &none));
        let p = page(&ctx, None, None).await;
        assert!(p.pinned.is_empty() && p.sessions.is_empty());
        tokio::time::timeout(Duration::from_secs(30), changes.changed()).await.expect("its folder is checked").unwrap();
        assert_eq!(list().await["projects"], none);
    }

    #[tokio::test]
    async fn codex_and_opencode_rows_say_they_are_pinned_and_a_terminal_has_no_such_field() {
        let d = tempdir("pin-tools");
        std::fs::write(d.join("history.jsonl"), "").unwrap();
        for (tool, name, pid, sid) in [("codex", "cdash-c", 4242, "codex-1"), ("opencode", "cdash-o", 4343, "ses_1")] {
            let root = d.join(format!("cdash-{tool}"));
            std::fs::create_dir_all(&root).unwrap();
            std::fs::write(root.join(format!("{name}.json")), serde_json::json!({"sid": sid, "dir": "/proj", "pid": pid}).to_string()).unwrap();
        }
        let ctx = quiet(d.clone(), "cdash-c|4242|1785050000||/proj\ncdash-o|4343|1785050000||/proj\ncdash-t|4444|1785050000|terminal|/proj");
        for (pins, want) in [("[]", [None, None, None]), (r#"["codex-1","ses_1"]"#, [Some(true), Some(true), None])] {
            std::fs::write(d.join("cdash-pins.json"), pins).unwrap();
            let r = serde_json::to_value(collect_sessions(&ctx, RESUMABLE_MAX, None).await).unwrap();
            let pinned = |name: &str| r["running"].as_array().unwrap().iter().find(|s| s["name"] == name).unwrap().get("pinned").and_then(|p| p.as_bool());
            assert_eq!(["cdash-c", "cdash-o", "cdash-t"].map(pinned), want);
        }
    }

    #[tokio::test]
    async fn a_run_names_its_schedule_in_every_tool_and_no_other_row_has_the_field() {
        let d = tempdir("run-rows");
        std::fs::write(d.join("history.jsonl"), "").unwrap();
        for (tool, name, pid, sid) in [("codex", "cdash-c", 4242, "codex-1"), ("opencode", "cdash-o", 4343, "ses_1")] {
            let root = d.join(format!("cdash-{tool}"));
            std::fs::create_dir_all(&root).unwrap();
            std::fs::write(root.join(format!("{name}.json")), serde_json::json!({"sid": sid, "dir": "/proj", "pid": pid}).to_string()).unwrap();
        }
        let ctx = quiet(d.clone(), "cdash-a|4141|1785050000||/proj\ncdash-c|4242|1785050000||/proj\ncdash-o|4343|1785050000||/proj\ncdash-t|4444|1785050000|terminal|/proj");
        // One in another terminal, which its user gave the name of a run.
        let bin = crate::chat::tmux_io::tests::install_stub(&d.join("elsewhere"), "claude", "#!/bin/sh\nread _\n");
        let claude = ctx.runner.spawn_piped(&format!("{bin}/claude"), &[], &d).unwrap();
        let outside = serde_json::json!({"sessionId": "s-1", "cwd": "/proj", "entrypoint": "cli", "name": "cdash-a"});
        std::fs::write(d.join(format!("sessions/{}.json", claude.id().unwrap())), outside.to_string()).unwrap();
        let keys = || async {
            let r = serde_json::to_value(collect_sessions(&ctx, RESUMABLE_MAX, None).await).unwrap();
            let mut keys: Vec<_> = r["running"].as_array().unwrap().iter()
                .map(|s| (s["name"].as_str().unwrap().to_string(), s.get("external").is_some(), s.get("schedule").cloned()))
                .collect();
            keys.sort_by_key(|(name, external, _)| (*external, name.clone()));
            keys
        };
        let row = |name: &str, external, id: Option<&str>| (name.to_string(), external, id.map(serde_json::Value::from));
        let plain = [row("cdash-a", false, None), row("cdash-c", false, None), row("cdash-o", false, None), row("cdash-t", false, None), row("cdash-a", true, None)];
        assert_eq!(keys().await, plain);
        let runs = [("cdash-a", "0a1b2c3d"), ("cdash-c", "0a1b2c3d"), ("cdash-o", "ffffffff")];
        *ctx.schedules.runs.lock().unwrap() = runs.map(|(name, id)| (name.into(), id.into())).into();
        let [_, _, _, terminal, outside] = plain;
        assert_eq!(keys().await, [
            row("cdash-a", false, Some("0a1b2c3d")), row("cdash-c", false, Some("0a1b2c3d")), row("cdash-o", false, Some("ffffffff")), terminal, outside,
        ]);
    }

    #[tokio::test]
    async fn sessions_without_a_summary_beyond_the_page_are_handed_to_the_fill_in() {
        let d = tempdir("fill-in");
        let (new, short, old) = (seed(&d, "new", "/p/a", 300, 3), seed(&d, "short", "/p/b", 250, 2), seed(&d, "old", "/p/c", 200, 3));
        std::fs::write(d.join("history.jsonl"), format!("{new}{short}{old}")).unwrap();
        fake_tmux(&d, "");
        let bin = crate::chat::tmux_io::tests::install_stub(&d, "node", &format!("#!/bin/sh\necho \"$3\" >> '{}/log'\nexit 1\n", d.display()));
        let ctx = ctx_with_path(d.clone(), format!("{bin}:/usr/bin:/bin"));
        *ctx.codex_threads.lock().await = Some((std::time::Instant::now(), vec![]));

        // A page of one: only `new` is on screen, yet `old` must still get its summary.
        collect_sessions(&ctx, 1, None).await;

        let logged = || -> Vec<String> {
            std::fs::read_to_string(d.join("log"))
                .unwrap_or_default()
                .lines()
                .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap())
                .filter(|payload| payload["kind"] == "summary")
                .map(|payload| Path::new(payload["source"].as_str().unwrap()).file_name().unwrap().to_string_lossy().into_owned())
                .collect()
        };
        for _ in 0..200 {
            if logged().contains(&"old.jsonl".to_string()) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        // The on-screen job first; `short` is skipped by the worker's turn check before `old` runs.
        assert_eq!(logged(), vec!["new.jsonl", "old.jsonl"]);
    }

    #[tokio::test]
    async fn a_resumable_session_needs_three_assistant_turns() {
        // E7: one or two turns is an abandoned start, not work worth resuming.
        let d = tempdir("turns");
        let a = seed(&d, "aaa", "/p/deep", 300, 3);
        let b = seed(&d, "bbb", "/p/shallow", 200, 2);
        std::fs::write(d.join("history.jsonl"), format!("{a}{b}")).unwrap();

        let r = collect_sessions(&ctx_for(d), RESUMABLE_MAX, None).await;
        let sids: Vec<&str> = r.resumable.iter().map(|x| x.sid.as_str()).collect();
        assert_eq!(sids, vec!["aaa"]);
    }

    #[tokio::test]
    async fn a_claude_resumable_reports_the_model_its_last_turn_used() {
        let d = tempdir("model");
        let a = seed(&d, "aaa", "/p/m", 300, 3);
        let f = d.join("projects").join(crate::parse::paths::project_dir_name("/p/m")).join("aaa.jsonl");
        let body = std::fs::read_to_string(&f).unwrap().replace(
            "\"message\":{",
            "\"message\":{\"model\":\"claude-opus-5-5\",").replace("{\"type\":\"assistant\",", "{\"type\":\"assistant\",\"effort\":\"xhigh\",",
        );
        std::fs::write(&f, body).unwrap();
        std::fs::write(d.join("history.jsonl"), a).unwrap();

        let r = collect_sessions(&ctx_for(d), RESUMABLE_MAX, None).await;
        assert_eq!(r.resumable[0].model.as_deref(), Some("opus"));
        assert_eq!(r.resumable[0].effort.as_deref(), Some("xhigh"));
        assert_eq!(r.resumable[0].model_id.as_deref(), Some("opus"));
        let j = serde_json::to_string(&r.resumable[0]).unwrap();
        assert!(j.contains("\"modelId\":\"opus\""), "{j}");
    }

    #[tokio::test]
    async fn a_custom_title_from_the_claude_app_wins_over_the_generated_name() {
        let d = tempdir("custom-title");
        let a = seed(&d, "aaa", "/p/deep", 300, 3);
        std::fs::write(d.join("history.jsonl"), a).unwrap();
        let titled = d.join("projects").join(project_dir_name("/p/deep")).join("aaa");
        std::fs::create_dir_all(&titled).unwrap();
        std::fs::write(
            titled.join("custom-title.json"),
            r#"{"customTitle":"[Claude] deep · renamed"}"#,
        )
        .unwrap();

        let r = collect_sessions(&ctx_for(d), RESUMABLE_MAX, None).await;
        assert_eq!(
            r.resumable[0].display_name.as_deref(),
            Some("[Claude] deep · renamed")
        );
    }

    #[tokio::test]
    async fn a_session_with_no_transcript_is_not_resumable() {
        // E8: history remembers sessions whose transcript is gone.
        let d = tempdir("notranscript");
        std::fs::write(
            d.join("history.jsonl"),
            "{\"sessionId\":\"ghost\",\"project\":\"/p\",\"timestamp\":1,\"display\":\"x\"}\n",
        )
        .unwrap();
        let r = collect_sessions(&ctx_for(d), RESUMABLE_MAX, None).await;
        assert!(r.resumable.is_empty());
    }

    #[tokio::test]
    async fn a_purged_session_is_hidden() {
        // E6: purge is the user saying "stop showing me this".
        let d = tempdir("purged");
        let a = seed(&d, "ccc", "/p", 300, 3);
        std::fs::write(d.join("history.jsonl"), a).unwrap();
        let ctx = ctx_for(d);
        ctx.purged.lock().unwrap().insert("ccc".to_string());
        assert!(collect_sessions(&ctx, RESUMABLE_MAX, None).await.resumable.is_empty());
    }

    #[tokio::test]
    async fn the_resumable_list_is_capped_and_grows_with_the_limit() {
        // B5: the UI gets one page; "Show more" asks for a bigger limit.
        let d = tempdir("cap");
        let mut hist = String::new();
        for i in 0..(RESUMABLE_MAX * 2 + 5) {
            let sid = format!("{i:08}-0000-4000-8000-000000000000");
            hist.push_str(&seed(&d, &sid, &format!("/p{i}"), 1000 - i as i64, 3));
        }
        std::fs::write(d.join("history.jsonl"), hist).unwrap();
        let ctx = ctx_for(d);
        let page = collect_sessions(&ctx, RESUMABLE_MAX, None).await.resumable;
        assert_eq!(page.len(), RESUMABLE_MAX);
        let more = collect_sessions(&ctx, RESUMABLE_MAX * 2, None).await.resumable;
        assert_eq!(more.len(), RESUMABLE_MAX * 2);
        assert_eq!(more[..RESUMABLE_MAX], page[..], "a bigger limit extends the list, never reorders it");
    }

    #[tokio::test]
    async fn codex_without_summary_uses_rollout_prompts_and_tolerates_missing_files() {
        let d = tempdir("codex-prompts");
        let file = d.join("rollout.jsonl");
        std::fs::write(&file, r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Fix the dashboard"}]}}"#).unwrap();
        let ctx = ctx_for(d.clone());
        *ctx.codex_threads.lock().await = Some((std::time::Instant::now(),
            serde_json::from_value(serde_json::json!([
                {"sid":"codex-readable", "dir":"/work", "title":"unused", "ts":300,
                 "model":null, "effort":null, "rollout_path":file},
                {"sid":"codex-missing", "dir":"/work", "title":"unused", "ts":200,
                 "model":null, "effort":null, "rollout_path":d.join("missing.jsonl")}
            ])).unwrap()));
        let r = collect_sessions(&ctx, RESUMABLE_MAX, None).await;
        assert_eq!(r.resumable.len(), 2);
        assert_eq!(r.resumable[0].prompts, vec!["Fix the dashboard"]);
        assert!(r.resumable[1].prompts.is_empty());
        assert!(r.resumable[0].summary.is_none());
    }

    #[tokio::test]
    async fn claude_without_summary_keeps_its_recent_prompt_fallback() {
        let d = tempdir("prompt-fallback");
        let a = seed(&d, "ddd", "/p", 300, 3);
        std::fs::write(d.join("history.jsonl"), a).unwrap();
        let r = collect_sessions(&ctx_for(d), RESUMABLE_MAX, None).await;
        assert_eq!(r.resumable[0].prompts, vec!["do the thing"]);
        assert!(serde_json::to_value(&r.resumable[0]).unwrap().get("title").is_none());
    }

    #[tokio::test]
    async fn the_response_serializes_with_nodes_field_names() {
        let d = tempdir("shape");
        std::fs::write(d.join("history.jsonl"), "").unwrap();
        let mut r = collect_sessions(&ctx_for(d), RESUMABLE_MAX, None).await;
        r.stats.battery = None;
        let j = serde_json::to_string(&r).unwrap();
        assert!(j.contains("\"running\":"));
        assert!(j.contains("\"resumable\":"));
        assert!(j.contains("\"cpuPct\":"));
        assert!(j.contains("\"ramUsedKb\":"));
        assert!(j.contains("\"ramTotalKb\":"));
        assert!(j.contains("\"disks\":"));
        assert!(!j.contains("\"battery\":"));
        r.stats.battery = Some(crate::host::battery::Battery { pct: 75, plugged: false });
        let value = serde_json::to_value(&r).unwrap();
        assert_eq!(value["stats"]["battery"], serde_json::json!({ "pct": 75, "plugged": false }));
    }

    #[tokio::test]
    async fn the_root_disk_is_always_reported() {
        let d = tempdir("disks");
        std::fs::write(d.join("history.jsonl"), "").unwrap();
        let r = collect_sessions(&ctx_for(d), RESUMABLE_MAX, None).await;
        assert_eq!(r.stats.disks[0].mount, if cfg!(target_os = "android") { "/data" } else { "/" });
        assert!(r.stats.disks[0].total_kb > 0);
    }

    /// Put a stub `tmux` on a private PATH so the pane branch of
    /// `collect_sessions` can be exercised without a real server. Without this
    /// the whole pane loop — the majority of the function — has no test at all.
    pub(crate) fn fake_tmux(dir: &Path, pane_line: &str) -> String {
        let script = format!(
            "#!/bin/sh\ncase \"$1\" in\n  list-panes) echo '{pane_line}' ;;\n  *) echo '' ;;\nesac\n"
        );
        crate::chat::tmux_io::tests::install_stub(dir, "claude", "#!/bin/sh\necho 1.0.0\n");
        crate::chat::tmux_io::tests::install_stub(dir, "tmux", &script)
    }

    pub(crate) fn ctx_with_path(claude_dir: PathBuf, path: String) -> Arc<Ctx> {
        let log = Arc::new(LogBuffer::new());
        let host = crate::host::init::Host {
            runner: crate::host::cmd::Runner::new(path.clone(), Arc::clone(&log)),
            log,
            path,
            sampler: std::sync::Mutex::new(crate::host::sample::Sampler::new()),
        };
        Arc::new(Ctx::new(host, claude_dir, None))
    }

    /// An agent on `dir` with one tmux `pane` (or none: "") that sees no Codex or OpenCode session of this machine.
    pub(crate) fn quiet(dir: PathBuf, pane: &str) -> Arc<Ctx> {
        let path = fake_tmux(&dir, pane);
        let ctx = ctx_with_path(dir, path);
        *ctx.codex_threads.try_lock().unwrap() = Some((std::time::Instant::now(), vec![]));
        *ctx.opencode_threads.try_lock().unwrap() = Some((std::time::Instant::now(), vec![]));
        ctx
    }

    #[tokio::test]
    async fn a_terminal_pane_is_a_terminal_card_with_no_link_or_transcript() {
        let d = tempdir("terminal");
        std::fs::write(d.join("history.jsonl"), "").unwrap();
        let path = fake_tmux(&d, "cdash-test-1200-abc|4242|1785050000|terminal|/proj");
        let ctx = ctx_with_path(d, path);
        let r = collect_sessions(&ctx, RESUMABLE_MAX, None).await;
        assert_eq!(r.running.len(), 1);
        let t = &r.running[0];
        assert_eq!((t.provider.as_deref(), t.model.as_deref()), (Some("terminal"), Some("Terminal")));
        assert!(t.rc_link.is_none() && t.rc_unavailable && t.sid.is_none());
        assert!(!t.chat);
        assert_eq!((t.status.state, t.status.since), (None, 1_785_050_000_000.0));
    }

    pub(crate) const TURN: &str = concat!(
        r#"{"type":"user","uuid":"u1","timestamp":"2026-12-20T10:00:00Z","promptSource":"typed","message":{"role":"user","content":"go"}}"#, "\n",
        r#"{"type":"assistant","uuid":"k1","timestamp":"2026-12-20T10:01:00Z","message":{"id":"m1","role":"assistant","content":[{"type":"text","text":"SAID"}]}}"#, "\n",
        r#"{"type":"system","subtype":"turn_duration","uuid":"s1","timestamp":"2026-12-20T10:02:00Z","durationMs":5}"#, "\n");
    const ENDED: f64 = 1_797_760_920_000.0; // 2026-12-20T10:02:00Z

    /// The one Claude card of an agent that just started, with no hub open. `extra` goes into its session file.
    async fn card(dir: &Path, extra: &str, said: &str) -> serde_json::Value {
        std::fs::write(dir.join("history.jsonl"), "").unwrap();
        std::fs::write(dir.join("sessions/4242.json"), format!(r#"{{"sessionId":"s-9","cwd":"/proj"{extra}}}"#)).unwrap();
        std::fs::create_dir_all(dir.join("projects/-proj")).unwrap();
        std::fs::write(dir.join("projects/-proj/s-9.jsonl"), TURN.replace("SAID", said)).unwrap();
        let path = fake_tmux(dir, "cdash-a|4242|1785050000||/proj");
        serde_json::to_value(collect_sessions(&ctx_with_path(dir.to_path_buf(), path), RESUMABLE_MAX, None).await).unwrap()["running"][0].clone()
    }

    #[tokio::test]
    async fn a_session_that_finished_with_nobody_watching_is_finished_until_it_is_opened() {
        let d = tempdir("state-finished");
        assert_eq!(card(&d, r#","status":"idle""#, "All green.").await["state"], "seen", "the first run marks nothing finished");
        std::fs::write(d.join("cdash-opened.json"), r#"{"since":0,"opened":{}}"#).unwrap();
        for _ in 0..2 {
            let c = card(&d, r#","status":"shell""#, "All green.").await; // `card` starts a new agent each time
            assert_eq!((c["state"].as_str(), c["since"].as_f64(), c["background"].as_bool()), (Some("finished"), Some(ENDED), Some(true)));
            assert!(c.get("need").is_none());
        }
        crate::collect::opened::Opened::load(&d, 0.0).mark("cdash-a", ENDED + 1.0).unwrap();
        assert_eq!(card(&d, r#","status":"idle""#, "All green.").await["state"], "seen");
    }

    #[tokio::test]
    async fn a_question_survives_a_restart_and_being_opened() {
        let d = tempdir("state-reply");
        let c = card(&d, r#","status":"idle""#, "Done. Merge it?").await;
        assert_eq!((c["state"].as_str(), c["need"].as_str(), c["needText"].as_str(), c["since"].as_f64()),
            (Some("needs"), Some("reply"), Some("Merge it?"), Some(ENDED)));
    }

    #[tokio::test]
    async fn a_failed_turn_survives_a_restart() {
        let d = tempdir("state-failed");
        card(&d, r#","status":"idle""#, "x").await; // writes the files
        let failed = TURN.replace("SAID", "API Error: overloaded").replace(r#""uuid":"k1""#, r#""uuid":"k1","isApiErrorMessage":true"#);
        // Claude mostly writes no end after an API error.
        std::fs::write(d.join("projects/-proj/s-9.jsonl"), failed.lines().take(2).map(|l| format!("{l}\n")).collect::<String>()).unwrap();
        let path = fake_tmux(&d, "cdash-a|4242|1785050000||/proj");
        let c = serde_json::to_value(collect_sessions(&ctx_with_path(d, path), RESUMABLE_MAX, None).await).unwrap()["running"][0].clone();
        assert_eq!((c["state"].as_str(), c["need"].as_str(), c["needText"].as_str()), (Some("needs"), Some("error"), Some("API Error: overloaded")));
    }

    #[tokio::test]
    async fn a_question_survives_the_records_claude_writes_when_it_compacts_an_idle_session() {
        let d = tempdir("state-compacted");
        card(&d, r#","status":"idle""#, "Merge it?").await; // writes the files
        let record = serde_json::json!({"type":"attachment","timestamp":"2026-12-20T10:57:00Z","attachment":{"content":"x".repeat(200 * 1024)}});
        std::fs::write(d.join("projects/-proj/s-9.jsonl"), format!("{}{record}\n", TURN.replace("SAID", "Merge it?"))).unwrap();
        let path = fake_tmux(&d, "cdash-a|4242|1785050000||/proj");
        let c = serde_json::to_value(collect_sessions(&ctx_with_path(d, path), RESUMABLE_MAX, None).await).unwrap()["running"][0].clone();
        assert_eq!((c["state"].as_str(), c["need"].as_str(), c["since"].as_f64()), (Some("needs"), Some("reply"), Some(ENDED)));
        assert_eq!(c["lastMessage"], "Merge it?");
    }

    #[tokio::test]
    async fn working_and_waiting_take_their_time_from_claudes_own_file() {
        let d = tempdir("state-times");
        let c = card(&d, r#","status":"busy","promptedAt":1797761000000"#, "x").await;
        assert_eq!((c["state"].as_str(), c["since"].as_f64()), (Some("working"), Some(1_797_761_000_000.0)));
        let waiting = r#","status":"waiting","waitingFor":"permission prompt","statusUpdatedAt":1797761000000"#;
        let c = card(&d, waiting, "x").await;
        assert_eq!((c["need"].as_str(), c["needText"].as_str(), c["since"].as_f64()),
            (Some("terminal"), Some("Waiting for you in Terminal."), Some(1_797_761_000_000.0)));
        let just_now = format!(r#","status":"waiting","waitingFor":"permission prompt","statusUpdatedAt":{}"#, now_ms());
        assert_eq!(card(&d, &just_now, "x").await["state"], "working", "not in the first 5 s");
        let menu = r#","status":"waiting","waitingFor":"dialog open","statusUpdatedAt":1797761000000"#;
        assert_eq!(card(&d, menu, "x").await["state"], "seen");
    }

    #[tokio::test]
    async fn an_open_hub_supplies_the_card() {
        let d = tempdir("state-hub");
        card(&d, r#","status":"waiting","waitingFor":"input needed","statusUpdatedAt":1797761000000"#, "x").await; // writes the files
        let tmux = "#!/bin/sh\ncase \"$1\" in\nlist-panes) echo 'cdash-a|4242|1785050000||/proj';;\ndisplay-message) echo '4242|';;\nesac\nexit 0\n";
        let path = crate::chat::tmux_io::tests::install_stub(&d, "tmux", tmux);
        let ctx = ctx_with_path(d, path);
        let hub = crate::chat::hub_for(&ctx, "cdash-a").await.unwrap();
        eventually("the hub read the history", || hub.now().is_some()).await;
        let plan = crate::chat::asks::tests::plan_request("p1", "# P");
        let _answer = hub.claude.as_ref().unwrap().lock().unwrap().cards.add(&plan, std::time::Instant::now()).unwrap();
        eventually("the card is out", || hub.now().unwrap().blocked.is_some()).await;
        let c = serde_json::to_value(collect_sessions(&ctx, RESUMABLE_MAX, None).await).unwrap()["running"][0].clone();
        assert_eq!((c["state"].as_str(), c["need"].as_str(), c["needText"].as_str(), c["since"].as_f64()),
            (Some("needs"), Some("plan"), Some("The plan is ready for you to approve."), Some(1_797_761_000_000.0)));
    }

    #[tokio::test]
    async fn a_hub_that_takes_long_to_open_does_not_hold_up_the_list() {
        let d = tempdir("state-opening");
        std::fs::write(d.join("history.jsonl"), "").unwrap();
        let path = fake_tmux(&d, "cdash-a|4242|1785050000||/proj");
        let ctx = ctx_with_path(d, path);
        let _opening = ctx.chats.lock().await;
        let r = tokio::time::timeout(Duration::from_secs(20), collect_sessions(&ctx, RESUMABLE_MAX, None)).await;
        assert_eq!(r.expect("the list waits for the hub").running.len(), 1);
    }

    #[tokio::test]
    async fn a_new_session_does_not_take_over_its_neighbours_question() {
        let d = tempdir("state-neighbour");
        card(&d, r#","status":"idle""#, "Merge it?").await; // the neighbour, s-9, in the same folder
        std::fs::write(d.join("sessions/4242.json"), r#"{"sessionId":"new","cwd":"/proj","status":"idle"}"#).unwrap();
        let path = fake_tmux(&d, "cdash-b|4242|1785050000||/proj");
        let r = serde_json::to_value(collect_sessions(&ctx_with_path(d, path), RESUMABLE_MAX, None).await).unwrap();
        assert_eq!(r["running"][0]["state"], "seen");
    }

    #[tokio::test]
    async fn a_question_in_a_conversation_that_is_only_a_guess_needs_nobody() {
        let d = tempdir("state-guess");
        card(&d, r#","status":"idle""#, "Merge it?").await;
        std::fs::write(d.join("sessions/4242.json"), r#"{"cwd":"/proj","status":"idle"}"#).unwrap(); // it reports no id
        let path = fake_tmux(&d, "cdash-b|4242|1785050000||/proj");
        let r = serde_json::to_value(collect_sessions(&ctx_with_path(d, path), RESUMABLE_MAX, None).await).unwrap()["running"][0].clone();
        assert_eq!((&r["sid"], &r["state"]), (&"s-9".into(), &"seen".into()));
    }

    #[tokio::test]
    async fn a_new_session_shows_no_message_and_no_work_of_its_neighbour() {
        let d = tempdir("row-neighbour");
        card(&d, "", "Merge it?").await; // the neighbour, s-9, which wrote just now
        std::fs::write(d.join("sessions/4242.json"), r#"{"sessionId":"new","cwd":"/proj"}"#).unwrap(); // an older Claude: no status
        let path = fake_tmux(&d, "cdash-b|4242|1785050000||/proj");
        let r = serde_json::to_value(collect_sessions(&ctx_with_path(d, path), RESUMABLE_MAX, None).await).unwrap()["running"][0].clone();
        assert_eq!((&r["sid"], &r["lastMessage"], &r["working"]), (&"new".into(), &serde_json::Value::Null, &false.into()));
        assert_eq!((r["state"].as_str(), r["since"].as_f64()), (Some("seen"), Some(1_785_050_000_000.0)));
    }

    #[tokio::test]
    async fn a_session_that_moved_to_another_folder_keeps_its_own_last_message() {
        let d = tempdir("row-moved");
        card(&d, "", "Mine.").await; // s-9 in /proj
        std::fs::write(d.join("sessions/4242.json"), r#"{"sessionId":"s-9","cwd":"/moved"}"#).unwrap();
        let newer = d.join("projects/-proj/newer.jsonl");
        std::fs::write(&newer, TURN.replace("SAID", "Not mine.")).unwrap();
        crate::collect::cache::tests::filetime_set(&newer, std::time::SystemTime::now() + Duration::from_secs(60));
        let path = fake_tmux(&d, "cdash-a|4242|1785050000||/proj");
        let r = serde_json::to_value(collect_sessions(&ctx_with_path(d, path), RESUMABLE_MAX, None).await).unwrap()["running"][0].clone();
        assert_eq!((&r["sid"], &r["lastMessage"]), (&"s-9".into(), &"Mine.".into()));
    }

    /// Session s-9 now works in /moved, and so does its pane; what it said is still under /proj.
    fn moved(d: &Path, tmux: &str) -> Arc<Ctx> {
        std::fs::write(d.join("sessions/4242.json"), r#"{"sessionId":"s-9","cwd":"/moved","status":"idle"}"#).unwrap();
        ctx_with_path(d.to_path_buf(), crate::chat::tmux_io::tests::install_stub(d, "tmux", tmux))
    }
    const MOVED: &str = "#!/bin/sh\ncase \"$1\" in\nlist-panes) echo 'cdash-a|4242|1785050000||/moved';;\ndisplay-message) echo '4242|';;\nesac\nexit 0\n";

    #[tokio::test]
    async fn a_session_that_moved_still_needs_its_user_with_and_without_a_hub() {
        let d = tempdir("row-moved-asks");
        card(&d, "", "Done. Merge it?").await;
        std::fs::create_dir_all(d.join("projects/-proj/s-9")).unwrap();
        std::fs::write(d.join("projects/-proj/s-9/custom-title.json"), r#"{"customTitle":"Release"}"#).unwrap();
        let ctx = moved(&d, MOVED);
        let row = || async {
            let r = serde_json::to_value(collect_sessions(&ctx, RESUMABLE_MAX, None).await).unwrap()["running"][0].clone();
            ["state", "need", "needText", "lastMessage", "displayName"].map(|k| r[k].as_str().unwrap_or("none").to_owned())
        };
        let want = ["needs", "reply", "Merge it?", "Done. Merge it?", "Release"];
        assert_eq!(row().await, want);
        let hub = crate::chat::hub_for(&ctx, "cdash-a").await.unwrap();
        eventually("the hub read the history", || hub.now().is_some()).await;
        assert_eq!(row().await, want, "with a hub");
    }

    #[tokio::test]
    async fn a_conversation_nobody_has_yet_is_not_looked_for_with_every_list() {
        use std::time::Instant;
        let d = tempdir("row-no-file");
        card(&d, "", "Mine.").await;
        let projects = d.join("projects");
        std::fs::rename(projects.join("-proj"), d.join("aside")).unwrap();
        let ctx = moved(&d, MOVED);
        let said = || async { collect_sessions(&ctx, RESUMABLE_MAX, None).await.running.remove(0).last_message };
        let looked = |at: Instant| ctx.elsewhere.lock().unwrap().get_mut("s-9").unwrap().0 = at;
        assert_eq!(said().await, None);
        looked(Instant::now() + Duration::from_secs(3600)); // so no slow machine makes it due
        std::fs::rename(d.join("aside"), projects.join("-before")).unwrap();
        assert_eq!(said().await, None, "looked for already");
        std::fs::rename(projects.join("-before"), projects.join("-moved")).unwrap();
        assert_eq!(said().await.as_deref(), Some("Mine."), "where it is expected it is found at once");
        std::fs::rename(projects.join("-moved"), projects.join("-before")).unwrap();
        looked(Instant::now().checked_sub(Duration::from_secs(60)).unwrap());
        assert_eq!(said().await.as_deref(), Some("Mine."), "looked for again");
        fake_tmux(&d, "");
        collect_sessions(&ctx, RESUMABLE_MAX, None).await;
        assert!(ctx.elsewhere.lock().unwrap().is_empty(), "nothing is kept of a session that ended");
    }

    #[tokio::test]
    async fn a_new_session_neither_shows_nor_changes_its_neighbours_pin() {
        use crate::collect::{past::page, pins::{read_pins, set_pin}};
        const PAST: &str = "2f8a1c94-3b7e-4d51-9a02-6c5f8e1b7d34";
        const NEW: &str = "0123abcd-0123-4567-89ab-0123456789ab";
        let d = tempdir("pin-neighbour");
        std::fs::write(d.join("history.jsonl"), seed(&d, PAST, "/proj", 300, 3)).unwrap();
        std::fs::write(d.join("sessions/4242.json"), format!(r#"{{"sessionId":"{NEW}","cwd":"/proj"}}"#)).unwrap();
        let ctx = quiet(d, "cdash-b|4242|1785050000||/proj");
        set_pin(&ctx, PAST, true).await.unwrap();
        let r = serde_json::to_value(collect_sessions(&ctx, RESUMABLE_MAX, None).await).unwrap();
        assert!(r["running"][0].get("pinned").is_none());
        assert_eq!(r["pinned"][0]["sid"], PAST);
        for dir in [None, Some("/proj")] {
            assert_eq!(page(&ctx, dir, None).await.pinned.iter().map(|s| s.sid.as_str()).collect::<Vec<_>>(), [PAST], "{dir:?}");
        }
        set_pin(&ctx, r["running"][0]["sid"].as_str().unwrap(), false).await.unwrap();
        assert!(read_pins(&ctx).await.unwrap().contains(PAST));
    }

    #[tokio::test]
    async fn codex_and_opencode_without_a_hub_work_finish_and_ask() {
        for tool in ["codex", "opencode"] {
            let d = tempdir(&format!("state-{tool}"));
            std::fs::write(d.join("history.jsonl"), "").unwrap();
            std::fs::write(d.join("cdash-opened.json"), r#"{"since":0,"opened":{}}"#).unwrap();
            let root = d.join(format!("cdash-{tool}"));
            std::fs::create_dir_all(&root).unwrap();
            let path = fake_tmux(&d, "cdash-a|4242|1785050000||/proj");
            let ctx = ctx_with_path(d, path);
            for (working, tasks, said, want) in [
                (true, 0, "x", ("working", ENDED, false)),
                (false, 1, "Done.", ("finished", ENDED, true)),
                (false, 0, "Merge it?", ("needs", ENDED, false)),
            ] {
                let s = serde_json::json!({"sid":"ses_1","dir":"/proj","pid":4242,"native_terminal":true,"working":working,"tasks":tasks,"ts":ENDED,"last_message":said,"model":"m"});
                for ext in ["json", "native"] { std::fs::write(root.join(format!("cdash-a.{ext}")), s.to_string()).unwrap(); }
                let c = serde_json::to_value(collect_sessions(&ctx, RESUMABLE_MAX, None).await).unwrap()["running"][0].clone();
                assert_eq!((c["state"].as_str().unwrap(), c["since"].as_f64().unwrap(), c["background"] == true), want, "{tool}");
            }
        }
    }

    #[tokio::test]
    async fn running_cards_are_ordered_by_latest_chat_activity() {
        let d = tempdir("activity-order");
        std::fs::write(d.join("history.jsonl"), "").unwrap();
        std::fs::write(d.join("sessions/4242.json"), r#"{"sessionId":"s-9","cwd":"/proj"}"#).unwrap();
        let projects = d.join("projects").join(project_dir_name("/proj"));
        std::fs::create_dir_all(&projects).unwrap();
        std::fs::write(projects.join("s-9.jsonl"), "").unwrap(); // just touched: the newest chat
        // tmux lists by name (a, b, c); the oldest launch talked last.
        let path = fake_tmux(&d, "cdash-a-1200-abc|4242|1785050000||/proj\n\
                                 cdash-b-1200-abc|4343|1785050100|terminal|/proj\n\
                                 cdash-c-1200-abc|4444|1785050200|terminal|/proj");
        let r = collect_sessions(&ctx_with_path(d, path), RESUMABLE_MAX, None).await;
        let names: Vec<_> = r.running.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, ["cdash-a-1200-abc", "cdash-c-1200-abc", "cdash-b-1200-abc"]);
    }

    #[tokio::test]
    async fn a_claude_pane_with_no_link_after_the_poll_window_reports_remote_control_unavailable() {
        let d = tempdir("rc-unavailable");
        std::fs::write(d.join("history.jsonl"), "").unwrap();
        std::fs::write(d.join("sessions/4242.json"), r#"{"sessionId":"s-9","cwd":"/proj"}"#).unwrap();
        let old = fake_tmux(&d, "cdash-test-1200-abc|4242|1785050000||/proj");      // created long ago
        let r = collect_sessions(&ctx_with_path(d.clone(), old), RESUMABLE_MAX, None).await;
        assert!(r.running[0].rc_unavailable && r.running[0].rc_link.is_none() && r.running[0].chat);
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs();
        let young = fake_tmux(&d, &format!("cdash-test-1200-abc|4242|{now}||/proj"));
        let r = collect_sessions(&ctx_with_path(d, young), RESUMABLE_MAX, None).await;
        assert!(!r.running[0].rc_unavailable, "still inside the window: keep waiting");
    }

    #[tokio::test]
    async fn with_remote_control_off_no_session_is_reported_as_waiting_for_a_link() {
        let d = tempdir("rc-off");
        std::fs::write(d.join("history.jsonl"), "").unwrap();
        std::fs::write(d.join("sessions/4242.json"), r#"{"sessionId":"s-9","cwd":"/proj"}"#).unwrap();
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs();
        let ctx = ctx_with_path(d.clone(), fake_tmux(&d, &format!("cdash-test-1200-abc|4242|{now}||/proj")));
        let r = collect_sessions(&ctx, RESUMABLE_MAX, None).await;
        assert!(r.remote_control && !r.running[0].rc_unavailable, "on by default: a new session waits");
        crate::collect::settings::set_remote_control(&d, false).await.unwrap();
        let r = collect_sessions(&ctx, RESUMABLE_MAX, None).await;
        assert!(!r.remote_control && r.running[0].rc_unavailable && r.running[0].chat);
    }

    #[tokio::test]
    async fn remote_control_is_off_with_the_reason_while_claude_code_cannot_be_used() {
        for (tag, claude, blocked) in [
            ("rc-missing", None, Some("missing")),
            ("rc-signed-out", Some(r#"{"loggedIn":false}"#), Some("signed-out")),
            ("rc-signed-in", Some(r#"{"loggedIn":true}"#), None),
            ("rc-unclear", Some("error: unknown command"), None),
        ] {
            let d = tempdir(tag);
            let path = fake_tmux(&d, "");
            match claude {
                None => std::fs::remove_file(d.join("bin/claude")).unwrap_or_default(),
                // Signed out, the real one prints its answer and exits 1.
                Some(says) => drop(crate::chat::tmux_io::tests::install_stub(&d, "claude",
                    &format!("#!/bin/sh\n[ \"$*\" = 'auth status' ] && echo '{says}'\nexit 1\n"))),
            }
            let r = collect_sessions(&ctx_with_path(d, path), RESUMABLE_MAX, None).await;
            let v = serde_json::to_value(&r).unwrap();
            assert_eq!(v["remoteControl"], blocked.is_none(), "{tag}");
            assert_eq!(v["remoteControlBlocked"].as_str(), blocked, "{tag}");
        }
    }

    #[tokio::test]
    async fn a_pane_becomes_a_running_session_carrying_its_rc_link() {
        let d = tempdir("pane");
        std::fs::write(d.join("history.jsonl"), "").unwrap();
        std::fs::write(
            d.join("sessions/4242.json"),
            r#"{"sessionId":"s-9","cwd":"/proj","bridgeSessionId":"session_pane"}"#,
        )
        .unwrap();
        let path = fake_tmux(&d, "cdash-test-1200-abc|4242|1785050000||/proj");
        let ctx = ctx_with_path(d, path);

        let r = collect_sessions(&ctx, RESUMABLE_MAX, None).await;
        assert_eq!(r.running.len(), 1);
        assert_eq!(r.running[0].name, "cdash-test-1200-abc");
        assert_eq!(r.running[0].dir, "/proj");
        assert_eq!(r.running[0].pid, 4242);
        assert_eq!(r.running[0].display_name.as_deref(), Some("[Claude] proj · goat"));
        assert_eq!(
            r.running[0].rc_link.as_deref(),
            Some("https://claude.ai/code/session_pane")
        );
        assert!(r.running[0].chat);
    }

    #[tokio::test]
    async fn opencode_cards_show_running_status_and_only_nonrunning_history() {
        let d = tempdir("opencode-cards");
        let root = d.join("cdash-opencode");
        std::fs::create_dir_all(&root).unwrap();
        let state = serde_json::json!({"sid":"ses_live", "dir":"/proj", "pid":4242, "native_terminal":true, "working":true, "model":"fixture/model", "variant":"deep"});
        std::fs::write(root.join("cdash-test-1200-abc.json"), state.to_string()).unwrap();
        std::fs::write(root.join("cdash-test-1200-abc.native"), state.to_string()).unwrap();
        std::fs::write(root.join("cdash-test-1200-abc.link"), "https://claude.ai/code/session_test").unwrap();
        let path = fake_tmux(&d, "cdash-test-1200-abc|4242|1785050000||/proj");
        let ctx = ctx_with_path(d, path);
        *ctx.opencode_threads.lock().await = Some((std::time::Instant::now(), serde_json::from_value(serde_json::json!([
            {"sid":"ses_live","dir":"/proj","ts":1000,"display_name":"Live","model":"fixture/model","model_label":"Fixture","variant":"deep","prompts":[],"source_file":null},
            {"sid":"ses_saved","dir":"/proj","ts":900,"display_name":"Saved","model":"fixture/model","model_label":"Fixture","variant":"deep","prompts":["Resume work"],"source_file":null}
        ])).unwrap()));
        let response = collect_sessions(&ctx, RESUMABLE_MAX, None).await;
        assert_eq!(response.running[0].provider.as_deref(), Some("opencode"));
        assert!(response.running[0].working);
        assert_eq!(response.running[0].variant.as_deref(), Some("deep"));
        assert_eq!(response.running[0].rc_link.as_deref(), Some("https://claude.ai/code/session_test"));
        assert!(serde_json::to_value(&response.running[0]).unwrap().get("chat").is_none(), "no socket, no chat");
        let mut with_chat = state.clone();
        with_chat["chat_sock"] = "/tmp/x/chat.sock".into();
        std::fs::write(root.join("cdash-test-1200-abc.native"), with_chat.to_string()).unwrap();
        let chatty = collect_sessions(&ctx, RESUMABLE_MAX, None).await;
        assert_eq!(serde_json::to_value(&chatty.running[0]).unwrap()["chat"], true);
        assert_eq!(response.resumable.len(), 1);
        assert_eq!(response.resumable[0].sid, "ses_saved");
        assert_eq!(response.resumable[0].variant.as_deref(), Some("deep"));
        assert_eq!(response.resumable[0].prompts, ["Resume work"]);
    }

    #[tokio::test]
    async fn a_renamed_sidecar_beats_the_running_snapshot_name() {
        const SID: &str = "0123abcd-0123-4567-89ab-0123456789ab";
        for (tool, sid, sidecar, contents) in [
            ("cdash-codex", SID, format!("{SID}.name"), "Renamed".to_string()),
            ("cdash-opencode", "ses_live", "ses_live.owned.json".into(), r#"{"sid":"ses_live","dir":"/proj","display_name":"Renamed"}"#.into()),
        ] {
            let d = tempdir(&format!("renamed-{tool}"));
            let root = d.join(tool);
            std::fs::create_dir_all(&root).unwrap();
            let state = serde_json::json!({"sid":sid, "dir":"/proj", "pid":4242, "native_terminal":true, "display_name":"Old"});
            std::fs::write(root.join("cdash-test-1200-abc.json"), state.to_string()).unwrap();
            std::fs::write(root.join("cdash-test-1200-abc.native"), state.to_string()).unwrap();
            std::fs::write(root.join(&sidecar), contents).unwrap();
            let path = fake_tmux(&d, "cdash-test-1200-abc|4242|1785050000||/proj");
            let ctx = ctx_with_path(d, path);
            *ctx.opencode_threads.lock().await = Some((std::time::Instant::now(), Vec::new()));
            *ctx.codex_threads.lock().await = Some((std::time::Instant::now(), Vec::new()));
            let r = collect_sessions(&ctx, RESUMABLE_MAX, None).await;
            assert_eq!(r.running[0].display_name.as_deref(), Some("Renamed"), "{tool}");
        }
    }

    #[tokio::test]
    async fn a_pane_uses_the_custom_title_of_its_session() {
        let d = tempdir("pane-title");
        std::fs::write(d.join("history.jsonl"), "").unwrap();
        std::fs::write(
            d.join("sessions/4242.json"),
            r#"{"sessionId":"s-9","cwd":"/proj","bridgeSessionId":"session_pane"}"#,
        )
        .unwrap();
        let titled = d.join("projects").join(project_dir_name("/proj")).join("s-9");
        std::fs::create_dir_all(&titled).unwrap();
        std::fs::write(
            titled.join("custom-title.json"),
            r#"{"customTitle":"[Claude] proj · renamed"}"#,
        )
        .unwrap();
        let path = fake_tmux(&d, "cdash-test-1200-abc|4242|1785050000||/proj");
        let ctx = ctx_with_path(d, path);

        let r = collect_sessions(&ctx, RESUMABLE_MAX, None).await;
        assert_eq!(
            r.running[0].display_name.as_deref(),
            Some("[Claude] proj · renamed")
        );
    }

    #[tokio::test]
    async fn a_generated_title_takes_the_place_of_the_animal_on_every_card() {
        use super::super::summaries::save_title;
        const SID: &str = "0123abcd-0123-4567-89ab-0123456789ab";
        const TITLE: &str = "Fix model menu flicker";

        // Resumable Claude cards: the title names the unrenamed one only.
        let d = tempdir("title-resumable");
        let hist = seed(&d, "aaa", "/p/deep", 300, 3) + &seed(&d, "bbb", "/p/deep", 200, 3);
        std::fs::write(d.join("history.jsonl"), hist).unwrap();
        let project = d.join("projects").join(project_dir_name("/p/deep"));
        std::fs::create_dir_all(project.join("aaa")).unwrap();
        std::fs::write(project.join("aaa/custom-title.json"), r#"{"customTitle":"Renamed by hand"}"#).unwrap();
        let ctx = ctx_for(d);
        save_title(&ctx, &project.join("aaa.jsonl"), TITLE);
        save_title(&ctx, &project.join("bbb.jsonl"), TITLE);
        let r = collect_sessions(&ctx, RESUMABLE_MAX, None).await;
        assert_eq!(r.resumable[0].display_name.as_deref(), Some("Renamed by hand"));
        assert_eq!(r.resumable[1].display_name.as_deref(), Some("[Claude] deep · Fix model menu flicker"));

        // A running Claude pane.
        let d = tempdir("title-pane");
        std::fs::write(d.join("history.jsonl"), "").unwrap();
        std::fs::write(d.join("sessions/4242.json"), r#"{"sessionId":"s-9","cwd":"/proj"}"#).unwrap();
        let transcript = d.join("projects").join(project_dir_name("/proj")).join("s-9.jsonl");
        std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
        std::fs::write(&transcript, "").unwrap();
        let path = fake_tmux(&d, "cdash-test-1200-abc|4242|1785050000||/proj");
        let ctx = ctx_with_path(d, path);
        save_title(&ctx, &transcript, TITLE);
        let r = collect_sessions(&ctx, RESUMABLE_MAX, None).await;
        assert_eq!(r.running[0].display_name.as_deref(), Some("[Claude] proj · Fix model menu flicker"));

        // Running Codex and OpenCode panes, whose rename store the bridge seeds with the animal.
        for (tool, label, sid, sidecar, contents) in [
            ("cdash-codex", "Codex", SID, format!("{SID}.name"), "[Codex] proj · turtle".to_string()),
            ("cdash-opencode", "OpenCode", "ses_live", "ses_live.owned.json".into(), r#"{"sid":"ses_live","dir":"/proj","display_name":"[OpenCode] proj · turtle"}"#.into()),
        ] {
            let d = tempdir(&format!("title-{tool}"));
            let root = d.join(tool);
            std::fs::create_dir_all(&root).unwrap();
            let state = serde_json::json!({"sid":sid, "dir":"/proj", "pid":4242, "native_terminal":true, "display_name":format!("[{label}] proj · turtle")});
            std::fs::write(root.join("cdash-test-1200-abc.json"), state.to_string()).unwrap();
            std::fs::write(root.join("cdash-test-1200-abc.native"), state.to_string()).unwrap();
            std::fs::write(root.join(&sidecar), contents).unwrap();
            let conversation = root.join(format!("{sid}.jsonl"));
            std::fs::write(&conversation, "").unwrap();
            let path = fake_tmux(&d, "cdash-test-1200-abc|4242|1785050000||/proj");
            let ctx = ctx_with_path(d, path);
            *ctx.opencode_threads.lock().await = Some((std::time::Instant::now(), Vec::new()));
            let threads = serde_json::json!([{"sid":SID, "dir":"/proj", "ts":1.0, "rollout_path":conversation}]);
            *ctx.codex_threads.lock().await = Some((std::time::Instant::now(), serde_json::from_value(threads).unwrap()));
            save_title(&ctx, &conversation, TITLE);
            let r = collect_sessions(&ctx, RESUMABLE_MAX, None).await;
            assert_eq!(r.running[0].display_name, Some(format!("[{label}] proj · Fix model menu flicker")), "{tool}");
        }
    }

    #[tokio::test]
    async fn native_remote_failure_reaches_the_session_card() {
        let d = tempdir("native-remote-status");
        let root = d.join("cdash-codex");
        std::fs::create_dir_all(&root).unwrap();
        let mut state = serde_json::json!({
            "native_terminal": true, "pid": 4242, "sid": "native-thread", "dir": "/proj",
        });
        std::fs::write(root.join("cdash-test-1200-abc.json"), state.to_string()).unwrap();
        let path = fake_tmux(&d, "cdash-test-1200-abc|4242|1785050000||/proj");
        let ctx = ctx_with_path(d.clone(), path);
        for unavailable in [false, true] {
            state["rc_unavailable"] = unavailable.into();
            std::fs::write(root.join("cdash-test-1200-abc.native"), state.to_string()).unwrap();
            let response = collect_sessions(&ctx, RESUMABLE_MAX, None).await;
            let card = serde_json::to_value(&response.running[0]).unwrap();
            assert_eq!(card.get("rcUnavailable"), unavailable.then_some(&serde_json::Value::Bool(true)));
            assert!(card.get("rc_unavailable").is_none());
            assert!(card.get("chat").is_none(), "no socket, no chat");
        }
        state["chat_sock"] = "/tmp/x/chat.sock".into();
        std::fs::write(root.join("cdash-test-1200-abc.native"), state.to_string()).unwrap();
        let card = serde_json::to_value(&collect_sessions(&ctx, RESUMABLE_MAX, None).await.running[0]).unwrap();
        assert_eq!(card["chat"], true);
        let _ = std::fs::remove_dir_all(d);
    }

    #[tokio::test]
    async fn a_link_discovered_from_the_session_file_is_memoized_into_meta() {
        // D9: rediscovering it on every 4s poll is wasted work, and the meta
        // entry is what survives the session file being rewritten.
        let d = tempdir("memo");
        std::fs::write(d.join("history.jsonl"), "").unwrap();
        std::fs::write(
            d.join("sessions/777.json"),
            r#"{"sessionId":"s-7","cwd":"/proj","bridgeSessionId":"session_memo"}"#,
        )
        .unwrap();
        let path = fake_tmux(&d, "cdash-memo-1200-xyz|777|1785050000||/proj");
        let ctx = ctx_with_path(d, path);

        assert!(ctx.meta_get("cdash-memo-1200-xyz").is_none());
        collect_sessions(&ctx, RESUMABLE_MAX, None).await;
        assert_eq!(
            ctx.meta_get("cdash-memo-1200-xyz").unwrap().rc_link.as_deref(),
            Some("https://claude.ai/code/session_memo"),
            "the discovered link must be remembered"
        );
    }

    #[tokio::test]
    async fn the_browser_flag_follows_the_pane_path_not_the_provider_dir() {
        let port = super::super::browser::tests::serve_version(
            serde_json::json!({"webSocketDebuggerUrl": "ws://localhost:1/devtools/browser/fake"}),
        )
        .await;
        let d = tempdir("browser-flag");
        std::fs::write(d.join(super::super::browser::MAP_FILE), format!(r#"{{"/proj":{port}}}"#)).unwrap();
        let root = d.join("cdash-opencode");
        std::fs::create_dir_all(&root).unwrap();
        let state = serde_json::json!({"sid":"ses_live", "dir":"/saved", "pid":4242, "native_terminal":true});
        std::fs::write(root.join("cdash-test-1200-abc.json"), state.to_string()).unwrap();
        std::fs::write(root.join("cdash-test-1200-abc.native"), state.to_string()).unwrap();
        let path = fake_tmux(&d, "cdash-test-1200-abc|4242|1785050000||/proj\ncdash-test-1200-def|4243|1785050001||/other\ncdash-test-1200-def|4244|1785050002|terminal|/proj");
        let ctx = ctx_with_path(d, path);
        *ctx.opencode_threads.lock().await = Some((std::time::Instant::now(), serde_json::from_value(serde_json::json!([])).unwrap()));

        let r = collect_sessions(&ctx, RESUMABLE_MAX, None).await;
        let card = |pid| r.running.iter().find(|s| s.pid == pid).unwrap();
        assert_eq!(card(4242).dir, "/saved", "the card shows the provider's saved dir");
        assert!(card(4242).browser, "the flag follows the pane path /proj");
        assert!(!card(4243).browser, "an unmapped pane has no flag");
        assert!(!card(4244).browser, "the route resolves a split session to its first pane");
    }

    #[test]
    fn a_pane_session_omits_the_external_key_entirely() {
        // Node set `external` only on external sessions; a pane entry has no
        // such key at all, and the gate compares keys.
        let s = Session {
            display_name: None,
            name: "x".into(), dir: "/x".into(), pid: 1, uptime_sec: 0,
            model: None, effort: None, variant: None, provider: None, native_terminal: None, browser: false, rc_link: None, rc_unavailable: false, git: None, working: false,
            last_message: None, sid: None, cpu: None, rss_kb: 0,
            cpu_sample_age_ms: 0, external: false, chat: false, matched: false, pinned: false, schedule: None, status: Default::default(),
        };
        let j = serde_json::to_string(&s).unwrap();
        assert!(!j.contains("external"));
        assert!(!j.contains("browser"), "an unflagged row omits the key");
    }

    /// A history line: what `said` typed into session `sid`.
    fn typed(sid: &str, cwd: &str, ts: i64, said: &str) -> String {
        format!("{}\n", serde_json::json!({"sessionId": sid, "project": cwd, "timestamp": ts, "display": said}))
    }

    /// A session with a transcript on disk, and the history line that says `said`.
    fn said(dir: &Path, sid: &str, cwd: &str, ts: i64, said: &str) -> String {
        seed(dir, sid, cwd, ts, 3);
        typed(sid, cwd, ts, said)
    }

    async fn found(ctx: &Arc<Ctx>, q: Option<&str>) -> serde_json::Value {
        let q = q.and_then(Query::parse);
        serde_json::to_value(collect_sessions(ctx, 20, q.as_ref()).await).unwrap()
    }

    /// A running session `run`, pinned `p1` and `p2`, and an ordinary `r1`.
    async fn busy(tag: &str) -> Arc<Ctx> {
        let d = tempdir(tag);
        let hist = said(&d, "run", "/work/alpha", 500, "alpha run")
            + &said(&d, "p1", "/p", 400, "alpha plan")
            + &said(&d, "p2", "/p", 300, "beta plan")
            + &said(&d, "r1", "/r", 200, "gamma notes");
        std::fs::write(d.join("history.jsonl"), hist).unwrap();
        std::fs::write(d.join("cdash-pins.json"), r#"["p1","p2"]"#).unwrap();
        std::fs::write(d.join("sessions/4242.json"), r#"{"sessionId":"run","cwd":"/work/alpha"}"#).unwrap();
        quiet(d, "cdash-test-1200-abc|4242|1785050000||/work/alpha")
    }

    #[tokio::test]
    async fn a_search_finds_a_session_older_than_the_newest_100() {
        let d = tempdir("search-old");
        let mut hist = String::new();
        for i in 0..130 {
            hist.push_str(&seed(&d, &format!("s{i:03}"), &format!("/w{i}"), 1000 + i, 3));
        }
        // ts 1000 keeps s000 the oldest session, so a match is found well past the newest 100.
        hist.push_str(&typed("s000", "/w0", 1000, "make the codec fall back to H.264"));
        std::fs::write(d.join("history.jsonl"), hist).unwrap();
        let r = found(&ctx_for(d), Some("CODEC")).await;
        assert_eq!(r["query"], "CODEC");
        assert_eq!(r["resumable"].as_array().unwrap().len(), 1);
        assert_eq!(r["resumable"][0]["sid"], "s000");
        assert_eq!(r["resumable"][0]["matched"], true);
        assert_eq!(r["resumable"][0]["matchLine"], "make the codec fall back to H.264");
    }

    #[tokio::test]
    async fn a_search_finds_what_lies_behind_many_short_sessions() {
        let d = tempdir("search-short");
        let mut hist = String::new();
        for i in 0..70 { hist.push_str(&seed(&d, &format!("short{i}"), "/p", 1000 + i, 1)); }
        for i in 0..30 { hist.push_str(&seed(&d, &format!("long{i}"), "/p", i, 3)); }
        std::fs::write(d.join("history.jsonl"), hist).unwrap();
        assert_eq!(found(&ctx_for(d), Some("thing")).await["resumable"].as_array().unwrap().len(), 20, "a full page: there is more");
    }

    #[tokio::test]
    async fn a_search_matches_pasted_text() {
        let d = tempdir("search-paste");
        std::fs::create_dir_all(d.join("paste-cache")).unwrap();
        std::fs::write(d.join("paste-cache/0123456789abcdef.txt"), "the codec notes").unwrap();
        seed(&d, "s1", "/p", 300, 3);
        let line = serde_json::json!({
            "sessionId": "s1", "project": "/p", "timestamp": 300, "display": "see [Pasted text #1 +1 lines]",
            "pastedContents": {"1": {"id": 1, "type": "text", "contentHash": "0123456789abcdef"}},
        });
        std::fs::write(d.join("history.jsonl"), format!("{line}\n")).unwrap();
        let r = found(&ctx_for(d), Some("codec notes")).await;
        assert_eq!(r["resumable"].as_array().unwrap().len(), 1);
        assert_eq!(r["resumable"][0]["sid"], "s1");
        assert_eq!(r["resumable"][0]["matchLine"], "the codec notes");
    }

    #[tokio::test]
    async fn a_paste_placeholder_is_not_searched_and_never_the_matched_line() {
        let d = tempdir("search-placeholder");
        std::fs::create_dir_all(d.join("paste-cache")).unwrap();
        std::fs::write(d.join("paste-cache/0123456789abcdef.txt"), "TB of logs").unwrap();
        std::fs::write(d.join("paste-cache/fedcba9876543210.txt"), "a 2 TB disk").unwrap();
        let mut hist = String::new();
        // Its only "2" is in the placeholder; the paste has the "TB".
        for (sid, cwd, ts, hash) in [("s1", "/alpha", 300, "0123456789abcdef"), ("s2", "/beta", 200, "fedcba9876543210")] {
            seed(&d, sid, cwd, ts, 3);
            hist.push_str(&serde_json::json!({
                "sessionId": sid, "project": cwd, "timestamp": ts, "display": "see [Pasted text #1 +22 lines]",
                "pastedContents": {"1": {"id": 1, "type": "text", "contentHash": hash}},
            }).to_string());
            hist.push('\n');
        }
        std::fs::write(d.join("history.jsonl"), hist).unwrap();
        let r = found(&ctx_for(d), Some("2 TB")).await;
        let hits = r["resumable"].as_array().unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!((hits[0]["sid"].as_str(), hits[0]["matchLine"].as_str()), (Some("s2"), Some("a 2 TB disk")));
    }

    #[tokio::test]
    async fn codex_and_opencode_sessions_match_on_typed_text_and_saved_summary() {
        const C: [&str; 3] = [
            "0123abcd-0123-4567-89ab-0123456789c1",
            "0123abcd-0123-4567-89ab-0123456789c2",
            "0123abcd-0123-4567-89ab-0123456789c3",
        ];
        let d = tempdir("search-others");
        std::fs::write(d.join("history.jsonl"), "").unwrap();
        let codex = |said: &str| format!(
            r#"{{"type":"event_msg","payload":{{"type":"item_completed","item":{{"type":"UserMessage","content":"{said}"}}}}}}"#
        );
        let files: Vec<PathBuf> = ["c1", "c2", "c3", "oc"].iter().map(|n| d.join(format!("{n}.jsonl"))).collect();
        std::fs::write(&files[0], codex("codec in codex")).unwrap();
        std::fs::write(&files[1], codex("nothing relevant")).unwrap();
        std::fs::write(&files[2], codex("nothing relevant either")).unwrap();
        std::fs::write(&files[3], r#"{"type":"user","message":{"content":"codec in opencode"}}"#).unwrap();
        let ctx = ctx_for(d);
        super::super::summaries::save_summary(&ctx, &files[1], "This session makes the streaming codec fall back to H.264 when the browser lacks AV1 support.");
        let codex_rows = (0..3).map(|i| serde_json::json!({"sid": C[i], "dir": "/work", "ts": 300 - i, "rollout_path": files[i]}));
        *ctx.codex_threads.lock().await = Some((std::time::Instant::now(), serde_json::from_value(codex_rows.collect()).unwrap()));
        *ctx.opencode_threads.lock().await = Some((std::time::Instant::now(), serde_json::from_value(serde_json::json!([
            {"sid": "ses_oc", "dir": "/work", "ts": 100, "display_name": "Fixture", "model": null, "model_label": null, "variant": null, "prompts": [], "source_file": files[3]},
        ])).unwrap()));

        let r = found(&ctx, Some("codec")).await;
        let sids: Vec<&str> = r["resumable"].as_array().unwrap().iter().map(|s| s["sid"].as_str().unwrap()).collect();
        assert_eq!(sids, [C[0], C[1], "ses_oc"]);
        assert_eq!(r["resumable"][0]["matchLine"], "codec in codex");
        assert_eq!(r["resumable"][2]["matchLine"], "codec in opencode");
        assert!(r["resumable"][1]["summary"].as_str().unwrap().contains("codec"), "a saved summary is shown, not queued");
    }

    fn resumable_sids(r: &serde_json::Value) -> Vec<&str> {
        r["resumable"].as_array().unwrap().iter().map(|s| s["sid"].as_str().unwrap()).collect()
    }

    #[tokio::test]
    async fn a_search_matches_the_project_folder_as_the_card_shows_it() {
        const CODEX: &str = "0123abcd-0123-4567-89ab-0123456789c1";
        let d = tempdir("search-folder");
        std::fs::write(d.join("history.jsonl"), said(&d, "s1", "/home/node/alpha", 300, "do the thing")).unwrap();
        let rollout = d.join("rollout.jsonl");
        std::fs::write(&rollout, r#"{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","content":"nothing relevant"}}}"#).unwrap();
        let ctx = ctx_for(d);
        let row = serde_json::json!([{"sid": CODEX, "dir": "/home/node/alpha", "ts": 200, "rollout_path": rollout}]);
        *ctx.codex_threads.lock().await = Some((std::time::Instant::now(), serde_json::from_value(row).unwrap()));
        assert_eq!(resumable_sids(&found(&ctx, Some("alpha")).await), ["s1", CODEX]);
        assert!(resumable_sids(&found(&ctx, Some("node")).await).is_empty(), "a parent folder is not on the card");
    }

    #[tokio::test]
    async fn a_claude_session_is_found_by_its_name_its_branch_or_its_saved_summary_alone() {
        let d = tempdir("search-fields");
        let mut hist = String::new();
        for (sid, cwd, ts) in [("s1", "/gamma", 300), ("s2", "/delta", 200), ("s3", "/omega", 100)] {
            hist.push_str(&said(&d, sid, cwd, ts, "do the thing"));
        }
        std::fs::write(d.join("history.jsonl"), hist).unwrap();
        let file = |cwd: &str, sid: &str| d.join("projects").join(project_dir_name(cwd)).join(format!("{sid}.jsonl"));
        let titled = d.join("projects").join(project_dir_name("/gamma")).join("s1");
        std::fs::create_dir_all(&titled).unwrap();
        std::fs::write(titled.join("custom-title.json"), r#"{"customTitle":"zebrafish"}"#).unwrap();
        let on_branch = file("/delta", "s2");
        let body = std::fs::read_to_string(&on_branch).unwrap();
        std::fs::write(&on_branch, format!("{{\"type\":\"user\",\"gitBranch\":\"feat/quokka\",\"message\":{{\"content\":\"hi\"}}}}\n{body}")).unwrap();
        let ctx = ctx_for(d.clone());
        super::super::summaries::save_summary(&ctx, &file("/omega", "s3"), "This session looks into a narwhal that keeps turning up in the traces of the nightly job and works out why it does.");

        for (word, sid) in [("zebrafish", "s1"), ("quokka", "s2"), ("narwhal", "s3")] {
            assert_eq!(resumable_sids(&found(&ctx, Some(word)).await), [sid], "{word}");
        }
    }

    #[tokio::test]
    async fn running_and_pinned_stay_complete_with_matches_marked() {
        let ctx = busy("search-busy").await;
        let r = found(&ctx, Some("alpha")).await;
        assert_eq!(r["running"][0]["matched"], true);
        let pinned = r["pinned"].as_array().unwrap();
        assert_eq!(pinned.iter().map(|s| s["sid"].as_str().unwrap()).collect::<Vec<_>>(), ["p1", "p2"]);
        assert_eq!((pinned[0]["matched"].as_bool(), pinned[0]["matchLine"].as_str()), (Some(true), Some("alpha plan")));
        assert!(pinned[1].get("matched").is_none() && pinned[1].get("matchLine").is_none());
        assert_eq!(r["resumable"], serde_json::json!([]), "a running session is never a result");

        let r = found(&ctx, Some("zzz")).await;
        assert_eq!(r["running"].as_array().unwrap().len(), 1);
        assert!(r["running"][0].get("matched").is_none());
        assert_eq!(r["pinned"].as_array().unwrap().len(), 2);
        assert!(r["pinned"].as_array().unwrap().iter().all(|s| s.get("matched").is_none()));
        assert_eq!(r["resumable"], serde_json::json!([]));
    }

    #[tokio::test]
    async fn without_a_query_the_response_has_no_search_fields() {
        let ctx = busy("search-none").await;
        let r = collect_sessions(&ctx, 20, None).await;
        assert_eq!((r.running.len(), r.pinned.len(), r.resumable.len()), (1, 2, 1));
        let s = serde_json::to_string(&r).unwrap();
        assert!(!s.contains("\"query\"") && !s.contains("\"matched\"") && !s.contains("\"matchLine\""));
    }

    #[tokio::test]
    async fn a_purged_session_is_not_a_search_result() {
        let d = tempdir("search-purged");
        std::fs::write(d.join("history.jsonl"), said(&d, "s1", "/p", 300, "the thing")).unwrap();
        let ctx = ctx_for(d);
        assert_eq!(found(&ctx, Some("thing")).await["resumable"][0]["sid"], "s1");
        ctx.purged.lock().unwrap().insert("s1".into());
        assert_eq!(found(&ctx, Some("thing")).await["resumable"], serde_json::json!([]));
    }

    #[tokio::test]
    async fn a_deleted_conversation_is_gone_from_the_list_and_from_a_search() {
        let d = tempdir("search-deleted");
        let sid = "2f8a1c94-3b7e-4d51-9a02-6c5f8e1b7d34";
        std::fs::write(d.join("history.jsonl"), said(&d, sid, "/p", 300, "the thing")).unwrap();
        let ctx = ctx_for(d);
        let listed = found(&ctx, Some("thing")).await;
        assert_eq!(listed["resumable"][0]["sid"], sid);
        crate::collect::spawn::delete_session(&ctx, sid).await.unwrap();
        // The history line is still there; with no transcript it is a ghost, not a card.
        assert_eq!(found(&ctx, Some("thing")).await["resumable"], serde_json::json!([]));
        assert_eq!(found(&ctx, None).await["resumable"], serde_json::json!([]));
    }
}
