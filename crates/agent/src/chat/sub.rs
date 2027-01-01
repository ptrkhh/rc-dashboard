//! A session's subagents: what Claude keeps on file about each, their chats, and the words that ask the main session to
//! pass a message on.

use super::claude::{self, Tail, TICK};
use super::hub::{same, Agents, Attachment, Engine, EngineMsg, Hub, Mail, NotSent, Sent};
use super::native::{self, NativeEngine, ACK_WAIT};
use super::tap::Tap;
use crate::collect::ctx::Ctx;
use crate::collect::validate::{assert_opencode_sid, assert_valid_sid, Refused};
use crate::parse::transcript::timestamp_ms;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::time::Instant;

/// What Claude writes about a subagent beside its record.
#[derive(Debug, PartialEq)]
pub struct Meta {
    pub id: String,
    pub description: String,
    /// The `Agent` call that started it.
    pub call: Option<String>,
    /// The subagent that started it; none for the main session.
    pub parent: Option<String>,
    pub fork: bool,
}

/// Where Claude keeps the subagents of the session with this transcript.
pub fn folder(transcript: &Path) -> PathBuf {
    transcript.with_extension("").join("subagents")
}

/// Every `agent-<id>.meta.json` in `dir`, a session's `subagents` folder.
pub async fn metas(dir: &Path) -> Vec<Meta> {
    let mut out = Vec::new();
    let Ok(mut files) = tokio::fs::read_dir(dir).await else { return out };
    while let Ok(Some(f)) = files.next_entry().await {
        let name = f.file_name();
        let Some(id) = name.to_str().and_then(|n| n.strip_prefix("agent-")?.strip_suffix(".meta.json")) else { continue };
        // One that Claude is still writing does not parse yet.
        let Some(v) = tokio::fs::read(f.path()).await.ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else { continue };
        let text = |key: &str| v[key].as_str().map(String::from);
        out.push(Meta {
            id: id.to_string(),
            description: text("description").unwrap_or_default(),
            call: text("toolUseId"),
            parent: text("parentAgentId"),
            fork: v["isFork"] == true,
        });
    }
    out
}

/// Whether something started at `ts` is this Claude's, which runs since `since` (epoch ms): the record never says that
/// what a killed one had started is over.
fn is_ours(ts: &Value, since: f64) -> bool {
    timestamp_ms(ts).is_none_or(|at| at >= since)
}

/// The subagents that `Agent` calls without a result wait for, of those made since `since` (epoch ms), and with `stopped`
/// those whose calls ended without naming them. `linked` keeps whom each call started, as far as the metadata was read.
pub(super) async fn waits(tap: &Tap, since: f64, dir: &Path, linked: &mut HashMap<String, String>) -> Vec<Value> {
    let mut open = tap.open_agents();
    open.retain(|(.., at)| is_ours(&json!(at), since));
    // The record names the subagent only with its result.
    // shortcut: reads all metadata files each tick until the call has its own (a few ms for 136); remember the ones seen if sessions get thousands.
    let stopped = tap.stopped_agents();
    if open.iter().map(|(call, ..)| call).chain(stopped).any(|call| !linked.contains_key(call)) {
        *linked = metas(dir).await.into_iter().filter_map(|m| Some((m.call?, m.id))).collect();
        // A call that failed started nobody, and never will.
        for call in stopped {
            linked.entry(call.clone()).or_default();
        }
    }
    let over = stopped.iter().filter_map(|call| Some(json!({"id":linked.get(call).filter(|id| !id.is_empty())?,"call":call,"stopped":true})));
    let waits = open.into_iter().filter_map(|(call, title, started)| Some(json!({"id":linked.get(&call)?,"call":call,"title":title,"started":started})));
    waits.chain(over).collect()
}

/// The row of a running subagent on Claude's screen as far as the record tells: its place among those that this Claude,
/// which runs since `since` (epoch ms), started. The main session has row 0.
pub(super) fn row(running: &[Value], since: f64, id: &str) -> Option<usize> {
    Some(running.iter().filter(|t| is_ours(&t["started"], since)).position(|t| t["id"] == id)? + 1)
}

/// Whether a running subagent may be typed to directly. `None`: never, it is nested, or another one of the session,
/// finished ones included, has the same description. `Some(cut_ok)`: yes, with `cut_ok` as `screen::type_to` takes it.
pub fn direct(metas: &[Meta], id: &str) -> Option<bool> {
    // How short the border cuts a name is not known; this many characters are taken to be left of it.
    let start = |name: &str| name.chars().take(10).collect::<String>();
    let name = metas.iter().find(|m| m.id == id && m.parent.is_none())?.description.trim();
    let others = || metas.iter().filter(|m| m.id != id).map(|m| m.description.trim());
    others().all(|other| other != name).then(|| others().all(|other| start(other) != start(name)))
}

/// How long a subagent that nobody looks at is still followed.
const UNWATCHED: Duration = Duration::from_secs(60);
/// How often it is looked up whether a running subagent still has a name of its own.
const NAMES_EVERY: Duration = Duration::from_secs(1);
/// Subagents start subagents no deeper than this. The limit also ends a circle of parents.
const DEEPEST: usize = 5;

/// The running hub of a session's subagent, started on first use. Claude's files are found by what is in the session's own
/// folder, so an id that is not of this session leads nowhere.
pub async fn hub_for(ctx: &Arc<Ctx>, name: &str, id: &str) -> Result<Hub, Refused> {
    let no_agent = || Refused::BadRequest(NO_AGENT.into());
    let main = super::hub_for(ctx, name).await?;
    // Its record says who runs and which messages are the user's; one without a conversation never has any.
    match tokio::time::timeout(ACK_WAIT, main.ready()).await {
        Ok(true) => {}
        Ok(false) => return Err(no_agent()),
        Err(_) => return Err(Refused::BadRequest(STILL_READING.into())),
    }
    let Some(live) = main.claude.clone() else {
        return feed_hub(ctx, name, id, main).await;
    };
    let transcript = claude::lock(&live).transcript.clone().ok_or_else(no_agent)?;
    let metas = metas(&folder(&transcript)).await;
    let find = |id: &str| metas.iter().find(|m| m.id == id);
    // From this one up to the one the main session started.
    let mut line = vec![find(id).ok_or_else(no_agent)?];
    while let Some(parent) = line.last().and_then(|m| find(m.parent.as_deref()?)).filter(|_| line.len() <= DEEPEST) {
        line.push(parent);
    }
    let mut subs = ctx.subchats.lock().await;
    subs.retain(|_, h| !h.is_closed());
    let mut hub = main.clone();
    for meta in line.into_iter().rev() {
        let key = (name.to_string(), meta.id.clone());
        hub = match subs.get(&key) {
            Some(open) => open.clone(),
            None => {
                let source = Source { transcript: transcript.clone(), fork: meta.fork };
                let (tx, rx) = mpsc::channel(256);
                let engine = SubEngine { ctx: Arc::clone(ctx), name: name.to_string(), main: main.clone(), over: hub, id: meta.id.clone(), source, events: tx.downgrade() };
                let opened = engine.open(meta.description.clone(), tx, rx);
                subs.insert(key, opened.clone());
                opened
            }
        };
    }
    Ok(hub)
}

/// `hub_for` where a supervisor reads the conversations: it has a feed for each subagent, and knows whose they are.
async fn feed_hub(ctx: &Arc<Ctx>, name: &str, id: &str, main: Hub) -> Result<Hub, Refused> {
    let no_agent = || Refused::BadRequest(NO_AGENT.into());
    let Some((tool, sock)) = main.native.clone().filter(|_| main.agents().can) else {
        return Err(Refused::BadRequest("restart this session to open its subagents".into()));
    };
    // The id of a Codex subagent is that of its thread, and one of OpenCode has a session of its own.
    if (if tool == "codex" { assert_valid_sid(id) } else { assert_opencode_sid(id) }).is_err() {
        return Err(no_agent());
    }
    let key = (name.to_string(), id.to_string());
    let open = |subs: &mut HashMap<(String, String), Hub>| {
        subs.retain(|_, h| !h.is_closed());
        subs.get(&key).cloned()
    };
    if let Some(hub) = open(&mut *ctx.subchats.lock().await) {
        return Ok(hub);
    }
    let (log, label) = (Arc::clone(&ctx.host.log), format!("{name}/{id}"));
    let (feed, mut events) = native::start(sock, Arc::clone(&log), label.clone(), Some(id.to_string()));
    let first = match tokio::time::timeout(ACK_WAIT, events.recv()).await {
        Ok(None | Some(EngineMsg::Ended)) => return Err(no_agent()),
        Ok(Some(first)) => first,
        Err(_) => return Err(Refused::BadRequest(STILL_READING.into())),
    };
    let mut subs = ctx.subchats.lock().await;
    // Somebody else can have opened it meanwhile.
    if let Some(hub) = open(&mut subs) {
        return Ok(hub);
    }
    let (tx, rx) = mpsc::channel(256);
    let engine = FeedEngine { main: main.clone(), id: id.to_string(), feed, events: tx.downgrade() };
    let mut hub = Hub::spawn(tool, engine, rx, log, label);
    hub.sub = true;
    tokio::spawn(follow_feed(Arc::clone(ctx), key.clone(), main, first, events, hub.handles(), tx));
    subs.insert(key, hub.clone());
    Ok(hub)
}

/// The side of a subagent whose supervisor has a feed for it: read there, and written to through the session.
struct FeedEngine {
    main: Hub,
    id: String,
    feed: NativeEngine,
    /// As `SubEngine`'s.
    events: mpsc::WeakSender<EngineMsg>,
}

impl Engine for FeedEngine {
    async fn send(&self, text: &str, _steer: bool, cid: &str, _files: &[Attachment]) -> Result<Sent, NotSent> {
        send(&self.main, &self.id, text, cid, &self.events).await
    }

    async fn stop(&self) -> Result<(), String> {
        Err("not supported".into())
    }

    async fn history(&self, from: u64, to: u64) -> Result<Vec<Value>, String> {
        self.feed.history(from, to).await
    }
}

/// Hands on what the subagent `key` says in `feed`, `first` before all, until that ends or nobody has looked for a while.
/// Whether it runs, and whom the session waits for, is the session's to say.
async fn follow_feed(ctx: Arc<Ctx>, key: (String, String), main: Hub, first: EngineMsg, mut feed: mpsc::Receiver<EngineMsg>, handles: impl Fn() -> usize, tx: mpsc::Sender<EngineMsg>) {
    let (mut next, mut title, mut last) = (Some(first), Value::Null, None);
    let to = if matches!(main.native, Some(("opencode", _))) { "agent" } else { "main" };
    let mut held = Instant::now();
    loop {
        if let Some(EngineMsg::Sub(sub)) = &mut next {
            title = sub["title"].take();
        }
        let agents = main.agents();
        let running = agents.running.iter().any(|a| a["id"] == key.1.as_str());
        let now = json!({"title":title,"running":running,"to":to,"asking":agents.asking});
        if last.as_ref() != Some(&now) {
            last = Some(now.clone());
            for m in [EngineMsg::Agents(true), EngineMsg::Sub(now)] {
                if tx.send(m).await.is_err() {
                    return;
                }
            }
        }
        match next {
            Some(EngineMsg::Ended) => return,
            Some(m @ (EngineMsg::Ev(_) | EngineMsg::Delta { .. } | EngineMsg::Tasks(_) | EngineMsg::Waits(_) | EngineMsg::Reset | EngineMsg::Ready | EngineMsg::Unreadable)) => {
                if tx.send(m).await.is_err() {
                    return;
                }
            }
            // Its questions are cards in the session's chat.
            _ => {}
        }
        if main.is_closed() || unwatched(&ctx, &key, &handles, &mut held).await {
            return;
        }
        next = tokio::select! {
            m = feed.recv() => Some(m.unwrap_or(EngineMsg::Ended)),
            _ = tokio::time::sleep(TICK) => None,
        };
    }
}

/// Whether nobody has looked at a subagent for a while: then its hub is out of the list, and ends. The list has one handle.
/// Any other is a socket's, a hub's that needs this one's record, or its own while a message is under way or a refused
/// one was not seen.
async fn unwatched(ctx: &Ctx, key: &(String, String), handles: &impl Fn() -> usize, held: &mut Instant) -> bool {
    if handles() > 1 {
        *held = Instant::now();
    } else if held.elapsed() >= UNWATCHED {
        let mut subs = ctx.subchats.lock().await;
        // Under the lock nobody gets one that is about to close.
        if handles() <= 1 {
            subs.remove(key);
            return true;
        }
    }
    false
}

/// Gives a message to the subagent `id` through its session's hub. Once the session has it, nothing here sends it a second
/// time. What becomes of one that has to be passed on comes in `events`.
async fn send(main: &Hub, id: &str, text: &str, cid: &str, events: &mpsc::WeakSender<EngineMsg>) -> Result<Sent, NotSent> {
    match main.to_agent(id, text).await? {
        Mail::Typed => Ok(Sent::Unconfirmed),
        Mail::Unsure => Ok(Sent::Unsure),
        Mail::Passing(outcome) => {
            let (events, cid) = (events.clone(), cid.to_string());
            tokio::spawn(async move {
                let result = outcome.await.unwrap_or_else(|_| Err("session ended".into()));
                if let Some(events) = events.upgrade() {
                    let _ = events.send(EngineMsg::Mail { cid, result }).await;
                }
            });
            Ok(Sent::Passing)
        }
    }
}

/// Where a subagent's record is: in the folder beside the main session's.
#[derive(Clone)]
struct Source {
    transcript: PathBuf,
    fork: bool,
}

/// A Claude subagent's side of its hub.
#[derive(Clone)]
struct SubEngine {
    ctx: Arc<Ctx>,
    /// The session's name.
    name: String,
    /// The session's hub.
    main: Hub,
    /// The hub of whoever started this subagent: the session's, or another subagent's.
    over: Hub,
    id: String,
    source: Source,
    /// Its own hub's channel. Weak: the hub ends when `follow` lets go of it.
    events: mpsc::WeakSender<EngineMsg>,
}

impl Engine for SubEngine {
    async fn send(&self, text: &str, _steer: bool, cid: &str, _files: &[Attachment]) -> Result<Sent, NotSent> {
        send(&self.main, &self.id, text, cid, &self.events).await
    }

    /// Esc would stop whoever is on Claude's screen.
    async fn stop(&self) -> Result<(), String> {
        Err("not supported".into())
    }

    async fn history(&self, from: u64, to: u64) -> Result<Vec<Value>, String> {
        let page = claude::page(self.record(), Tap::sub(self.source.fork), from, to).await?;
        Ok(page.into_iter().map(|ev| self.shown(ev)).collect())
    }
}

impl SubEngine {
    fn open(self, title: String, tx: mpsc::Sender<EngineMsg>, rx: mpsc::Receiver<EngineMsg>) -> Hub {
        let log = Arc::clone(&self.ctx.host.log);
        // Not the session's name alone: a hub that ends removes the uploads kept under its name.
        let mut hub = Hub::spawn("claude", self.clone(), rx, log, format!("{}/{}", self.name, self.id));
        hub.sub = true;
        tokio::spawn(self.follow(title, hub.handles(), tx));
        hub
    }

    fn record(&self) -> PathBuf {
        folder(&self.source.transcript).join(format!("agent-{}.jsonl", self.id))
    }

    /// An event as the page gets it. What the main session passed on unchanged is the user's.
    fn shown(&self, mut ev: Value) -> Value {
        let passed = |shown: &str| self.main.agents().passed.get(&self.id).is_some_and(|texts| texts.iter().any(|t| same(t, shown)));
        if ev["src"] == "main" && ev["message"]["content"].as_str().is_some_and(passed) {
            ev["src"] = json!("passed");
        }
        claude::stash_images(ev, &self.name, &self.ctx.host.log)
    }

    /// Reads the record as `claude::run` does the main one, until the session has ended or has another conversation, or
    /// nobody has looked for a while.
    async fn follow(self, title: String, handles: impl Fn() -> usize, tx: mpsc::Sender<EngineMsg>) {
        let Some(live) = self.main.claude.clone() else { return };
        // The record of the one over it says whether this one runs.
        if !self.over.ready().await {
            return;
        }
        let key = (self.name.clone(), self.id.clone());
        let dir = folder(&self.source.transcript);
        let (mut tail, mut tap) = (Tail::new(self.record()), Tap::sub(self.source.fork));
        let (mut linked, mut last) = (HashMap::new(), None);
        // When it read its last message, in epoch ms.
        let mut read = None;
        let (mut own_name, mut names_at) = (false, None::<Instant>);
        let (mut ready, mut behind, mut blind) = (false, false, false);
        let mut held = Instant::now();
        loop {
            if !std::mem::take(&mut behind) {
                tokio::time::sleep(TICK).await;
            }
            if self.main.is_closed() || claude::lock(&live).transcript.as_ref() != Some(&self.source.transcript) {
                return;
            }
            if unwatched(&self.ctx, &key, &handles, &mut held).await {
                return;
            }
            let lines = match tail.poll().await {
                Ok(lines) => lines,
                Err(e) => {
                    self.ctx.host.log.push(format!("chat read failed {}/{}: {e}", self.name, self.id));
                    continue;
                }
            };
            behind = !tail.at_end();
            for line in lines {
                for ev in tap.feed(&line) {
                    if ev["src"].is_string() {
                        read = timestamp_ms(&ev["ts"]);
                    }
                    if tx.send(EngineMsg::Ev(self.shown(ev))).await.is_err() {
                        return;
                    }
                }
            }
            if behind {
                continue;
            }
            let main = self.main.agents();
            // One that the main session started again is in its list and its record, whoever started it first.
            let known = [&main, &self.over.agents()];
            let has = |list: &[Value]| list.iter().any(|a| a["id"] == self.id.as_str());
            let ended = known.iter().filter_map(|a| timestamp_ms(&json!(a.ended.get(&self.id)?))).reduce(f64::max);
            // Whatever is older than its last end, or than this Claude, is over.
            let started = claude::lock(&live).started.unwrap_or(0.0);
            let since = started.max(ended.unwrap_or(0.0));
            let listed = |a: &Agents| row(&a.running, started, &self.id).is_some();
            let running = known.iter().any(|a| listed(a) || has(&a.waits)) || (ended.is_some() && read > Some(since));
            // Once it is over, its record says nothing more of what it had started. A shell of one that failed can run on for minutes; it is not shown.
            let (since, tasks) = if running { (since, tap.tasks()) } else { (f64::INFINITY, Vec::new()) };
            let waits = waits(&tap, since, &dir, &mut linked).await;
            if running && names_at.is_none_or(|at| at.elapsed() >= NAMES_EVERY) {
                own_name = direct(&metas(&dir).await, &self.id).is_some();
                names_at = Some(Instant::now());
            }
            // As `to_agent` in `claude.rs` decides.
            let to = if has(&main.waits) {
                "no"
            } else if listed(&main) && own_name {
                "agent"
            } else {
                "main"
            };
            let now = (waits, tasks, json!({"title":title,"running":running,"to":to,"asking":main.asking}));
            if last.as_ref() != Some(&now) {
                last = Some(now.clone());
                let (waits, tasks, sub) = now;
                for m in [EngineMsg::Agents(true), EngineMsg::Waits(waits), EngineMsg::Tasks(tasks), EngineMsg::Sub(sub)] {
                    if tx.send(m).await.is_err() {
                        return;
                    }
                }
            }
            if tap.blind() && !std::mem::replace(&mut blind, true) && tx.send(EngineMsg::Unreadable).await.is_err() {
                return;
            }
            if !std::mem::replace(&mut ready, true) && tx.send(EngineMsg::Ready).await.is_err() {
                return;
            }
        }
    }
}

const STILL_READING: &str = "the session is still being read; try again in a moment";
pub(super) const NO_AGENT: &str = "no such agent in this session";
pub(super) const NOT_PASSED: &str = "The main session did not pass it on";
pub(super) const UNREAD: &str = "The agent stopped before reading it";
pub(super) const MAYBE_READ: &str = "The session ended. The agent may still have read this.";
pub(super) const UNSURE: &str = "No answer from OpenCode. It is not known whether this arrived.";
pub(super) const WAITED_FOR: &str = "The main session is waiting for this agent. You can write to it once it has finished.";

// Tested with each tool: with fewer words Codex's subagent got the message and did nothing.
const FOR: &str = "The user has a message for your subagent `";
const CLAUDE: &str = "`. Pass it on with SendMessage, word for word, and do nothing else:";
const CODEX: &str = "`). Pass it on word for word so that it acts on it now: use followup_task if it has finished, send_message if it is still running. Do nothing else for it:";

/// Asks the main session to pass `text` on. `path` is what Codex's model calls the subagent; the id behind it is for
/// `passed_on`.
pub fn pass_on(id: &str, path: Option<&str>, text: &str) -> String {
    match path {
        None => format!("{FOR}{id}{CLAUDE}\n\n{text}"),
        Some(path) => format!("{FOR}{path}` (`{id}{CODEX}\n\n{text}"),
    }
}

/// The subagent's id and the message in a prompt that `pass_on` made.
pub fn passed_on(prompt: &str) -> Option<(String, String)> {
    let (to, text) = prompt.strip_prefix(FOR)?.split_once("\n\n")?;
    let id = to.strip_suffix(CLAUDE).or_else(|| Some(to.strip_suffix(CODEX)?.rsplit_once("` (`")?.1))?;
    Some((id.to_string(), text.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::claude::tests::{append, fixture_with, hub_head, page, replies};
    use crate::chat::claude::LiveRef;
    use crate::chat::hub::{ClientFrame, ToAgent, WINDOW};
    use crate::chat::media;
    use crate::chat::rewind::DRAFT;
    use crate::chat::tmux_io::tests::tempfile_path;
    use std::sync::Mutex;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    #[test]
    fn a_message_to_pass_on_reads_as_agreed_and_is_found_again() {
        let claude = "The user has a message for your subagent `a1`. Pass it on with SendMessage, word for word, and do nothing else:\n\none\n\ntwo";
        let codex = "The user has a message for your subagent `/root/scout` (`a1`). Pass it on word for word so that it acts on it now: use followup_task if it has finished, send_message if it is still running. Do nothing else for it:\n\none\n\ntwo";
        assert_eq!(pass_on("a1", None, "one\n\ntwo"), claude);
        assert_eq!(pass_on("a1", Some("/root/scout"), "one\n\ntwo"), codex);
        for prompt in [claude, codex] {
            assert_eq!(passed_on(prompt), Some(("a1".into(), "one\n\ntwo".into())));
        }
        assert_eq!(passed_on("The user has a message for you"), None);
        assert_eq!(passed_on("The user has a message for your subagent `a1`. Tell it this:\n\none"), None, "somebody's own words");
    }

    #[tokio::test]
    async fn the_metadata_of_a_sessions_subagents_is_read() {
        let dir = tempfile_path("metas");
        assert_eq!(metas(&dir).await, [], "no subagent yet, no folder");
        std::fs::create_dir_all(&dir).unwrap();
        for (file, text) in [
            ("agent-a1.meta.json", r#"{"agentType":"general-purpose","description":"Alpha loop","toolUseId":"toolu_a","spawnDepth":1,"finished":true}"#),
            ("agent-a2.meta.json", r#"{"agentType":"fork","description":"Nested","toolUseId":"toolu_n","spawnDepth":2,"parentAgentId":"a1","isFork":true}"#),
            ("agent-a3.meta.json", r#"{"descr"#), // still being written
            ("agent-a1.jsonl", "{}"),
        ] {
            std::fs::write(dir.join(file), text).unwrap();
        }
        let mut got = metas(&dir).await;
        got.sort_by(|a, b| a.id.cmp(&b.id));
        assert_eq!(got, [
            Meta { id: "a1".into(), description: "Alpha loop".into(), call: Some("toolu_a".into()), parent: None, fork: false },
            Meta { id: "a2".into(), description: "Nested".into(), call: Some("toolu_n".into()), parent: Some("a1".into()), fork: true },
        ]);
    }

    #[test]
    fn only_an_agent_with_a_name_of_its_own_is_typed_to() {
        let meta = |id: &str, name: &str, parent: Option<&str>| Meta { id: id.into(), description: name.into(), call: None, parent: parent.map(String::from), fork: false };
        let all = [
            meta("a1", "Alpha loop", None),
            meta("a2", "Beta", None),
            meta("a3", " Beta ", None),
            meta("a4", "Review the login page", None),
            meta("a5", "Review the API", None),
            meta("a6", "Nested one", Some("a1")),
            meta("a7", "Gamma", Some("a1")),
            meta("a8", "Gamma", None),
        ];
        let got = ["a1", "a2", "a3", "a4", "a5", "a6", "a8", "gone"].map(|id| direct(&all, id));
        assert_eq!(got, [Some(true), None, None, Some(false), Some(false), None, None, None]);
    }

    const T: [&str; 7] = ["2026-12-30T10:00:00.000Z", "2026-12-30T10:01:00.000Z", "2026-12-30T10:02:00.000Z", "2026-12-30T10:03:00.000Z", "2026-12-30T10:04:00.000Z", "2026-12-30T10:05:00.000Z", "2026-12-30T10:06:00.000Z"];
    const RECORD: &str = include_str!("testdata/agents/subagent.jsonl");

    /// The main session's engine. Nothing done in a subagent's chat may reach it but a message: it would press keys.
    struct Main(Arc<Mutex<Vec<String>>>);
    impl Engine for Main {
        /// Typed, unless its first word is `pass` or `refuse`.
        async fn to_agent(&self, id: &str, text: &str) -> Result<ToAgent, String> {
            self.0.lock().unwrap().push(format!("{id}: {text}"));
            match text.split(' ').next() {
                Some("pass") => Ok(ToAgent::PassOn(pass_on(id, None, text))),
                Some("refuse") => Err(DRAFT.into()),
                _ => Ok(ToAgent::Typed),
            }
        }
        async fn send(&self, text: &str, _steer: bool, _cid: &str, _files: &[Attachment]) -> Result<Sent, NotSent> {
            self.0.lock().unwrap().push(text.into());
            Ok(Sent::Unconfirmed)
        }
        async fn stop(&self) -> Result<(), String> {
            self.0.lock().unwrap().push("stop".into());
            Ok(())
        }
    }

    /// A Claude session whose hub knows what a test tells it.
    struct Rig {
        ctx: Arc<Ctx>,
        name: String,
        claude_dir: PathBuf,
        main: Hub,
        tx: mpsc::Sender<EngineMsg>,
        reached: Arc<Mutex<Vec<String>>>,
    }
    async fn rig(tag: &str) -> Rig {
        let (ctx, claude_dir) = fixture_with(&format!("sub-{tag}"), "");
        let (name, reached) = (format!("cdash-sub-{tag}"), Arc::default());
        let (tx, rx) = mpsc::channel(64);
        let mut main = Hub::spawn("claude", Main(Arc::clone(&reached)), rx, Arc::clone(&ctx.host.log), name.clone());
        main.claude = Some(LiveRef::default());
        ctx.chats.lock().await.insert(name.clone(), main.clone());
        let r = Rig { ctx, name, claude_dir, main, tx, reached };
        r.talks("sid-1");
        r.tell([EngineMsg::Ready]).await;
        r
    }
    impl Rig {
        fn transcript(&self, sid: &str) -> PathBuf {
            self.claude_dir.join(format!("projects/-proj/{sid}.jsonl"))
        }
        /// The conversation in the session's pane.
        fn talks(&self, sid: &str) {
            self.main.claude.as_ref().unwrap().lock().unwrap().transcript = Some(self.transcript(sid));
        }
        /// The session's hub has heard all of it once this returns.
        async fn tell(&self, msgs: impl IntoIterator<Item = EngineMsg>) {
            for m in msgs {
                self.tx.send(m).await.unwrap();
            }
            while self.tx.capacity() < self.tx.max_capacity() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            self.main.folder().await;
        }
        /// A subagent of `sid-1` as Claude keeps it; its record.
        fn agent(&self, id: &str, meta: Value, lines: &str) -> PathBuf {
            let dir = folder(&self.transcript("sid-1"));
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join(format!("agent-{id}.meta.json")), meta.to_string()).unwrap();
            let record = dir.join(format!("agent-{id}.jsonl"));
            std::fs::write(&record, lines).unwrap();
            record
        }
        async fn open(&self, id: &str) -> Hub {
            hub_for(&self.ctx, &self.name, id).await.unwrap()
        }
        async fn refusal(&self, id: &str) -> String {
            refusal(&self.ctx, &self.name, id).await
        }
        async fn opened(&self) -> usize {
            self.ctx.subchats.lock().await.len()
        }
    }
    fn alpha() -> Value {
        json!({"agentType":"general-purpose","description":"Alpha loop","toolUseId":"toolu_a","spawnDepth":1})
    }
    fn line(v: Value) -> String {
        format!("{v}\n")
    }
    /// The first line of every record.
    fn task() -> String {
        line(json!({"type":"user","uuid":"t","isSidechain":true,"timestamp":T[0],"message":{"role":"user","content":"Count to ten."}}))
    }
    /// A message the subagent read.
    fn message(uuid: &str, kind: &str, ts: &str, prompt: impl Into<Value>) -> String {
        line(json!({"type":"attachment","uuid":uuid,"isSidechain":true,"timestamp":ts,"attachment":{"type":"queued_command","prompt":prompt.into(),"origin":{"kind":kind}}}))
    }
    fn listed(ids: &[&str]) -> EngineMsg {
        EngineMsg::Tasks(ids.iter().map(|id| json!({"id":id,"kind":"agent","title":"x","started":null})).collect())
    }
    fn ended(id: &str, ts: &str) -> EngineMsg {
        EngineMsg::Ev(json!({"type":"cdash","subtype":"agent","state":"ended","agent":id,"ts":ts}))
    }
    async fn refusal(ctx: &Arc<Ctx>, name: &str, id: &str) -> String {
        match hub_for(ctx, name, id).await {
            Err(Refused::BadRequest(m)) => m,
            Err(e) => panic!("{e:?}"),
            Ok(_) => panic!("{id} was opened"),
        }
    }
    async fn frames(hub: &Hub) -> Vec<Value> {
        hub.subscribe(None, None).await.unwrap().backlog.iter().map(|f| serde_json::from_str(f).unwrap()).collect()
    }
    async fn state(hub: &Hub) -> Value {
        frames(hub).await.pop().unwrap()
    }
    async fn until(what: &str, hub: &Hub, is: impl Fn(&Value) -> bool) -> Value {
        for _ in 0..400 {
            let s = state(hub).await;
            if is(&s) {
                return s;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("never happened: {what}; {}", state(hub).await["sub"]);
    }
    async fn runs(hub: &Hub, runs: bool) -> Value {
        until(if runs { "it runs" } else { "it has finished" }, hub, |s| s["sub"]["running"] == runs && s["working"] == runs).await["sub"].take()
    }
    async fn reply(hub: &Hub, f: ClientFrame) -> Value {
        hub.command(f).await.map_or(Value::Null, |f| serde_json::from_str(&f).unwrap())
    }

    #[tokio::test(start_paused = true)]
    async fn a_subagent_of_another_session_is_refused() {
        let r = rig("other").await;
        let mine = r.agent("a1", alpha(), &task());
        let theirs = folder(&r.transcript("sid-2"));
        std::fs::create_dir_all(&theirs).unwrap();
        for f in ["agent-b1.jsonl", "agent-b1.meta.json"] {
            std::fs::write(theirs.join(f), alpha().to_string()).unwrap();
        }
        std::fs::write(mine.with_file_name("agent-a2.jsonl"), task()).unwrap();
        for id in ["b1", "a2", "../../sid-2/subagents/agent-b1", ""] {
            assert_eq!(r.refusal(id).await, "no such agent in this session", "{id:?}: its files are elsewhere or it has no metadata");
        }
        assert_eq!(r.opened().await, 0);
        r.open("a1").await;
        // The same id in a conversation that has none.
        r.talks("sid-3");
        assert_eq!(r.refusal("a1").await, "no such agent in this session");
    }

    const KID: &str = "01a2c7bb-2db0-7c20-a054-9707f1c41059";
    /// A session whose supervisor the test plays, on a real socket.
    struct Bridge {
        ctx: Arc<Ctx>,
        name: String,
        main: Hub,
        /// What a new client is told, by the `agent` in its first line; the session's own under "". Others are hung up on.
        feeds: Arc<Mutex<HashMap<String, Vec<Value>>>>,
        /// All lines from clients, with whose feed they went to.
        heard: Arc<Mutex<Vec<(String, Value)>>>,
        clients: tokio::sync::watch::Sender<Vec<(String, mpsc::UnboundedSender<Value>)>>,
        /// The answer to a request; with null the connection is gone before there is one.
        answer: Arc<Mutex<Value>>,
    }
    async fn bridge(tool: &'static str, tag: &str, feeds: Value) -> Bridge {
        let (ctx, _) = fixture_with(&format!("bridge-{tag}"), "");
        let (name, dir) = (format!("cdash-bridge-{tag}"), tempfile_path(&format!("bridge-{tag}")));
        std::fs::create_dir_all(&dir).unwrap();
        let sock = dir.join("chat.sock");
        let listener = tokio::net::UnixListener::bind(&sock).unwrap();
        let feeds: Arc<Mutex<HashMap<String, Vec<Value>>>> = Arc::new(Mutex::new(serde_json::from_value(feeds).unwrap()));
        let heard: Arc<Mutex<Vec<(String, Value)>>> = Arc::default();
        let clients = tokio::sync::watch::Sender::new(Vec::new());
        let answer = Arc::new(Mutex::new(json!({"ok":true,"data":{"path":"/root/sleeps"}})));
        let (f, h, c, a) = (Arc::clone(&feeds), Arc::clone(&heard), clients.clone(), Arc::clone(&answer));
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let (feeds, heard, clients, answer) = (Arc::clone(&f), Arc::clone(&h), c.clone(), Arc::clone(&a));
                tokio::spawn(async move {
                    let (r, mut w) = stream.into_split();
                    let mut lines = BufReader::new(r).lines();
                    let first: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
                    let whose = first["agent"].as_str().unwrap_or_default().to_string();
                    heard.lock().unwrap().push((whose.clone(), first));
                    let Some(told) = feeds.lock().unwrap().get(&whose).cloned() else { return };
                    let (tx, mut rx) = mpsc::unbounded_channel();
                    told.into_iter().for_each(|v| tx.send(v).unwrap());
                    clients.send_modify(|c| c.push((whose.clone(), tx)));
                    loop {
                        tokio::select! {
                            v = rx.recv() => {
                                let Some(v) = v else { break };
                                w.write_all(format!("{v}\n").as_bytes()).await.unwrap();
                            }
                            line = lines.next_line() => {
                                let Ok(Some(line)) = line else { break };
                                let v: Value = serde_json::from_str(&line).unwrap();
                                let mut answer = if v["t"] == "req" { answer.lock().unwrap().clone() } else { json!({"t":"ack","cid":v["cid"],"ok":true}) };
                                let rid = v["rid"].clone();
                                heard.lock().unwrap().push((whose.clone(), v));
                                if answer.is_null() { break; }
                                if !rid.is_null() { (answer["t"], answer["rid"]) = (json!("res"), rid); }
                                w.write_all(format!("{answer}\n").as_bytes()).await.unwrap();
                            }
                        }
                    }
                    drop(rx);
                    clients.send_modify(|c| c.retain(|(_, tx)| !tx.is_closed()));
                });
            }
        });
        let (engine, rx) = super::super::native::start(sock.clone(), Arc::clone(&ctx.host.log), name.clone(), None);
        let mut main = Hub::spawn(tool, engine, rx, Arc::clone(&ctx.host.log), name.clone());
        main.native = Some((tool, sock));
        ctx.chats.lock().await.insert(name.clone(), main.clone());
        Bridge { ctx, name, main, feeds, heard, clients, answer }
    }
    impl Bridge {
        /// Tells all who read this feed.
        fn says(&self, whose: &str, lines: impl IntoIterator<Item = Value>) {
            for v in lines {
                self.clients.borrow().iter().filter(|(w, _)| w == whose).for_each(|(_, tx)| tx.send(v.clone()).unwrap());
            }
        }
        /// The clients that read this feed are `n`.
        async fn readers(&self, whose: &str, n: usize) {
            self.clients.subscribe().wait_for(|c| c.iter().filter(|(w, _)| w == whose).count() == n).await.unwrap();
        }
        /// What was asked and sent so far.
        fn heard(&self) -> Vec<(String, Value)> {
            self.heard.lock().unwrap().iter().filter(|(_, v)| v["t"].is_string()).cloned().collect()
        }
        async fn open(&self, id: &str) -> Hub {
            hub_for(&self.ctx, &self.name, id).await.unwrap()
        }
        async fn refusal(&self, id: &str) -> String {
            refusal(&self.ctx, &self.name, id).await
        }
    }
    fn prompt(uuid: &str, src: Option<&str>, text: &str) -> Value {
        json!({"type":"user","uuid":uuid,"src":src,"message":{"role":"user","content":[{"type":"text","text":text}]}})
    }
    fn ev(seq: usize, ev: Value) -> Value {
        json!({"t":"ev","seq":seq,"ev":ev})
    }
    fn kid_ev(state: &str) -> Value {
        json!({"type":"cdash","subtype":"agent","state":state,"agent":KID,"ts":T[1]})
    }
    fn kid_runs(runs: bool) -> Value {
        json!({"t":"tasks","tasks":if runs { vec![json!({"id":KID,"kind":"agent","title":"sleep sequence","started":T[0]})] } else { vec![] }})
    }
    /// The session's own feed while it works and its subagent runs, and that of the subagent.
    fn feeds() -> Value {
        let ready = json!({"t":"ready"});
        json!({
            "": [{"t":"hello","epoch":"e1","head":0,"agents":true}, {"t":"state","working":true,"waiting":false}, kid_runs(true), ready],
            KID: [{"t":"hello","epoch":"k1","head":1,"agent":KID,"title":"sleep sequence"}, ev(1, json!({"type":"assistant","uuid":"a","message":{"content":[{"type":"text","text":"One."}]}})), {"t":"state","working":false,"waiting":false}, {"t":"tasks","tasks":[]}, ready],
        })
    }

    #[tokio::test]
    async fn a_bridge_without_agents_leaves_them_closed() {
        let b = bridge("codex", "old", json!({"": [{"t":"hello","epoch":"e1","head":0}, {"t":"ready"}]})).await;
        assert!(b.main.ready().await);
        assert_eq!(state(&b.main).await["agents"], false);
        assert_eq!(b.refusal(KID).await, "restart this session to open its subagents");
        assert_eq!(b.heard.lock().unwrap().len(), 1, "it would take whoever asks for a client of the session's own");
    }
    #[tokio::test]
    async fn a_feed_that_is_not_the_agents_is_dropped() {
        let mut f = feeds();
        f[KID] = json!([{"t":"hello","epoch":"e1","head":1}, ev(1, prompt("u", None, "for the session")), {"t":"ready"}]);
        let b = bridge("codex", "stranger", f).await;
        let hub = b.open(KID).await;
        let got = frames(&hub).await;
        assert_eq!(got.iter().map(|f| f["t"].as_str().unwrap()).collect::<Vec<_>>(), ["hello", "state"]);
        assert_eq!(got[1]["unreadable"], true);
        assert_eq!(send(&hub, "c1", "hi").await["error"], "cannot read this session; use Terminal");
        assert_eq!(b.heard(), []);
        b.readers(KID, 0).await;
    }
    #[tokio::test]
    async fn codex_messages_go_through_the_main_session() {
        let b = bridge("codex", "messages", feeds()).await;
        let hub = b.open(KID).await;
        let sub = |running: bool, asking: bool| json!({"title":"sleep sequence","running":running,"to":"main","asking":asking,"mail":[]});
        assert_eq!(state(&hub).await["sub"], sub(true, false), "never typed to directly, also while it runs");
        assert_eq!(reply(&hub, ClientFrame::Stop).await["error"], "not supported");
        // Claude's chat leaves the mark of a picture out, Codex's shows what was typed.
        let texts = ["why is [Image #1] so dark?", "two", "three"];
        let asks = |text: &str| pass_on(KID, Some("/root/sleeps"), text);
        assert_eq!(send(&hub, "c1", texts[0]).await["status"], "sent");
        assert_eq!(mail(&state(&hub).await), [["c1", "passing"]]);
        b.says("", [ev(1, prompt("u1", Some("steer"), &asks(texts[0]))), ev(2, kid_ev("told"))]);
        until("it was passed on", &hub, |s| mail(s) == [["c1", "passed"]]).await;
        b.says(KID, [ev(2, prompt("u1", Some("passed"), texts[0]))]);
        until("its feed shows it", &hub, |s| mail(s).is_empty()).await;
        let shown = frames(&hub).await[2]["ev"].take();
        assert_eq!((&shown["cid"], &shown["src"]), (&json!("c1"), &json!("passed")));
        // The turn ends without it.
        send(&hub, "c2", texts[1]).await;
        b.says("", [ev(3, prompt("u2", Some("steer"), &asks(texts[1]))), ev(4, json!({"type":"result","subtype":"success"})), json!({"t":"state","working":false,"waiting":false}), kid_runs(false)]);
        let s = until("the turn has ended", &hub, |s| mail(s) == [["c2", "refused"]] && s["working"] == false).await;
        assert_eq!((&s["sub"]["mail"][0]["error"], &s["sub"]["running"]), (&json!(NOT_PASSED), &json!(false)));
        hub.command(ClientFrame::Forget { cid: "c2".into() }).await;
        // Finished, and the session is idle.
        send(&hub, "c3", texts[2]).await;
        b.says("", [json!({"t":"state","working":true,"waiting":true}), ev(5, prompt("u3", None, &asks(texts[2]))), ev(6, kid_ev("told"))]);
        b.says(KID, [ev(3, prompt("u3", Some("passed"), texts[2]))]);
        until("told, and the session asks", &hub, |s| s["sub"] == sub(false, true)).await;
        assert_eq!(send(&hub, "c4", "four").await["error"], "answer in Terminal first");

        let heard = b.heard();
        assert!(heard.iter().all(|(whose, _)| whose.is_empty()), "nothing goes over its own feed: {heard:?}");
        let got: Vec<Value> = heard.into_iter().map(|(_, v)| if v["t"] == "req" { json!([v["op"], v["id"], v["text"]]) } else { json!([v["t"], v["steer"], v["text"]]) }).collect();
        let want = |text: &str, steer: bool| [json!(["agent_send", KID, text]), json!(["send", steer, asks(text)])];
        assert_eq!(got, [want(texts[0], true), want(texts[1], true), want(texts[2], false)].concat());
    }
    #[tokio::test]
    async fn a_codex_session_that_gives_no_answer_passes_nothing_on() {
        let b = bridge("codex", "no-answer", feeds()).await;
        let hub = b.open(KID).await;
        *b.answer.lock().unwrap() = Value::Null;
        assert_eq!(send(&hub, "c1", "hi").await["error"], "no answer from the session", "it was asked for a name and nothing else");
        assert_eq!(mail(&state(&hub).await), [["c1", "refused"]]);
    }
    #[tokio::test]
    async fn opencode_messages_go_to_the_subagent_itself() {
        const OC: &str = "ses_0b1kid";
        let oc = |v: Value| serde_json::from_str::<Value>(&v.to_string().replace(KID, OC)).unwrap();
        let b = bridge("opencode", "itself", oc(feeds())).await;
        for id in [KID, "a1", "", "ses_", "ses_a/../../x", "ses_a?b"] {
            assert_eq!(b.refusal(id).await, NO_AGENT);
        }
        assert!(b.heard.lock().unwrap().iter().all(|(whose, _)| whose.is_empty()), "no session's id has that form");
        let hub = b.open(OC).await;
        let sub = |running: bool| json!({"title":"sleep sequence","running":running,"to":"agent","asking":false,"mail":[]});
        assert_eq!(state(&hub).await["sub"], sub(true));
        let answers = |v: Value| *b.answer.lock().unwrap() = v;
        answers(json!({"ok":true,"data":{"typed":true}}));
        assert_eq!(send(&hub, "c1", "one").await["status"], "sent");
        assert_eq!(mail(&state(&hub).await), [["c1", "sent"]]);
        b.says(OC, [ev(2, prompt("u1", Some("steer"), "one"))]);
        until("its feed shows it", &hub, |s| mail(s).is_empty()).await;
        assert_eq!(frames(&hub).await[2]["ev"]["cid"], "c1");

        // The session waits for it, and it for another one: OpenCode takes a message all the same.
        let wait = |id: &str| json!([{"id":id,"call":"call_1","title":"sleep sequence","started":T[0]}]);
        b.says("", [json!({"t":"waits","waits":wait(OC)})]);
        until("its line has its id", &b.main, |s| s["waits"] == wait(OC)).await;
        b.says(OC, [json!({"t":"waits","waits":wait("ses_0b1nested")})]);
        assert_eq!(until("so has that of its own", &hub, |s| s["waits"] == wait("ses_0b1nested")).await["sub"], sub(true));

        b.says("", [json!({"t":"state","working":false,"waiting":false}), oc(kid_runs(false))]);
        until("finished, it can still be written to", &hub, |s| s["sub"] == sub(false)).await;
        send(&hub, "c2", "two").await;
        tokio::time::pause();
        tokio::time::sleep(Duration::from_secs(60)).await;
        tokio::time::resume();
        assert_eq!(state(&hub).await["sub"]["mail"], json!([{"cid":"c2","text":"two","status":"sent"}]), "OpenCode has it, and keeps it until it is read");

        answers(json!({"ok":false,"error":"OpenCode API returned HTTP 404"}));
        assert_eq!(send(&hub, "c3", "three").await["status"], "refused");
        assert_eq!(state(&hub).await["sub"]["mail"][1], json!({"cid":"c3","text":"three","status":"refused","error":"OpenCode API returned HTTP 404"}));
        // It may have arrived: nobody is asked to send it again, and its feed tells.
        for (i, lost) in [json!({"ok":true,"data":{"unsure":true}}), json!({"ok":false,"error":"timed out"}), Value::Null].into_iter().enumerate() {
            let (cid, text) = (format!("u{i}"), format!("lost {i}"));
            answers(lost);
            assert_eq!(send(&hub, &cid, &text).await["status"], "sent");
            assert_eq!(state(&hub).await["sub"]["mail"][2], json!({"cid":cid,"text":text,"status":"sent","error":UNSURE}));
            b.says(OC, [ev(3 + i, prompt(&cid, Some("steer"), &text))]);
            until("it had arrived", &hub, |s| mail(s) == [["c2", "sent"], ["c3", "refused"]]).await;
        }
        b.readers("", 1).await; // connected again
        // Typed again after no answer, only the second one arrived. A refused one can only be meant if there is no other.
        let unsure = || answers(json!({"ok":true,"data":{"unsure":true}}));
        unsure();
        send(&hub, "x1", "again").await;
        answers(json!({"ok":true,"data":{"typed":true}}));
        send(&hub, "x2", "again").await;
        b.says(OC, [ev(6, prompt("x2", Some("steer"), "again"))]);
        until("it is the second", &hub, |s| mail(s) == [["c2", "sent"], ["c3", "refused"], ["x1", "sent"]]).await;
        answers(json!({"ok":false,"error":"no"}));
        send(&hub, "x3", "again").await;
        b.says(OC, [ev(7, prompt("x1", Some("steer"), "again"))]);
        until("then the first", &hub, |s| mail(s) == [["c2", "sent"], ["c3", "refused"], ["x3", "refused"]]).await;

        unsure();
        send(&hub, "y1", "never came").await;
        send(&hub, "y2", "nor did this").await;
        for cid in ["c2", "c3", "x3", "y1"] {
            assert!(hub.command(ClientFrame::Forget { cid: cid.into() }).await.is_none());
        }
        assert_eq!(mail(&state(&hub).await), [["c2", "sent"], ["y2", "sent"]], "OpenCode has the one that is left");
        b.says(OC, [ev(8, prompt("u2", Some("steer"), "two"))]);
        until("read", &hub, |s| mail(s) == [["y2", "sent"]]).await;
        answers(json!({"ok":true,"data":{"typed":true}}));
        send(&hub, "z1", "too late").await;
        b.says(OC, [ev(9, json!({"type":"cdash","subtype":"unread","text":"too late"}))]);
        let st = until("taken out of its inbox", &hub, |s| mail(s) == [["y2", "sent"], ["z1", "refused"]]).await;
        assert_eq!(st["sub"]["mail"][1]["error"], UNREAD);
        assert!(hub.command(ClientFrame::Forget { cid: "z1".into() }).await.is_none());
        // As a refused one, it waits a day to be seen, and not for as long as the session lives.
        drop(hub);
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(23 * 3600)).await;
        tokio::time::sleep(Duration::from_secs(120)).await;
        assert_eq!(b.ctx.subchats.lock().await.len(), 1);
        tokio::time::advance(Duration::from_secs(3600)).await;
        tokio::time::sleep(Duration::from_secs(62)).await;
        assert_eq!(b.ctx.subchats.lock().await.len(), 0);

        let asked: Vec<(String, Value)> = b.heard().into_iter().map(|(whose, v)| (whose, json!([v["op"], v["id"], v["text"]]))).collect();
        assert_eq!(asked, ["one", "two", "three", "lost 0", "lost 1", "lost 2", "again", "again", "again", "never came", "nor did this", "too late"].map(|text| (String::new(), json!(["agent_send", OC, text]))), "each once, and nothing to the session itself");
    }
    #[tokio::test]
    async fn a_codex_subagents_chat_follows_its_feed_while_somebody_looks() {
        let b = bridge("codex", "follows", feeds()).await;
        for id in ["a1", "", "../../../../../../../../../etc/passwd", "zzzzzzzz-2db0-7c20-a054-9707f1c41059"] {
            assert_eq!(b.refusal(id).await, NO_AGENT);
        }
        assert!(b.heard.lock().unwrap().iter().all(|(whose, _)| whose.is_empty()), "no thread's id has that form");
        assert_eq!(b.refusal(&KID.replace("01a2", "02b3")).await, NO_AGENT, "the supervisor does not know it");
        let (hub, same) = tokio::join!(b.open(KID), b.open(KID));
        let mut live = hub.subscribe(None, None).await.unwrap().live;
        let got = frames(&hub).await;
        assert_eq!((&got[0]["tool"], &got[1]["ev"]["message"]["content"][0]["text"], &got[2]["agents"]), (&json!("codex"), &json!("One."), &json!(true)));
        assert_eq!(got[0]["epoch"], frames(&same).await[0]["epoch"], "one hub for all who look");
        b.readers(KID, 1).await;
        b.says(KID, [json!({"t":"delta","id":"m","text":"Tw"}), json!({"t":"asks","asks":[{"id":"q"}]}), json!({"t":"tasks","tasks":[{"id":"n","kind":"agent","title":"count"}]})]);
        let s = until("its own subagent runs", &hub, |s| s["tasks"][0]["id"] == "n").await;
        assert_eq!((&s["asks"], &s["working"]), (&json!([]), &json!(true)), "questions belong to the session");
        assert_eq!(serde_json::from_str::<Value>(&live.recv().await.unwrap()).unwrap()["t"], "delta");
        let found = reply(&hub, ClientFrame::Find { id: "f".into(), text: "one".into(), before: 2 }).await;
        assert_eq!(found["seqs"], json!([1]));

        // Nobody looks: after a minute the supervisor need not keep its feed either.
        tokio::time::pause();
        drop((hub, same));
        tokio::time::sleep(Duration::from_secs(55)).await;
        assert_eq!(b.ctx.subchats.lock().await.len(), 1);
        tokio::time::sleep(Duration::from_secs(10)).await;
        assert_eq!(b.ctx.subchats.lock().await.len(), 0);
        tokio::time::resume();
        b.readers(KID, 0).await;
        // The next supervisor does not know it.
        let hub = b.open(KID).await;
        let mut live = hub.subscribe(None, None).await.unwrap().live;
        b.feeds.lock().unwrap().remove(KID);
        b.clients.send_modify(Vec::clear);
        tokio::time::timeout(Duration::from_secs(30), async { while live.recv().await.is_ok() {} }).await.unwrap();
        assert!(hub.is_closed());
        assert_eq!(b.refusal(KID).await, NO_AGENT);
        assert_eq!(b.ctx.subchats.lock().await.len(), 0, "a closed one is not kept");
    }
    #[tokio::test(start_paused = true)]
    async fn a_session_that_is_still_being_read_says_so() {
        let r = rig("reading").await;
        r.agent("a1", alpha(), &task());
        r.tell([EngineMsg::Reset]).await;
        assert_eq!(r.refusal("a1").await, "the session is still being read; try again in a moment", "so nobody knows yet who runs");
        r.tell([EngineMsg::Ready]).await;
        r.open("a1").await;
    }
    #[tokio::test(start_paused = true)]
    async fn a_subagents_chat_shows_its_record_and_goes_on() {
        let r = rig("shows").await;
        let record = r.agent("a1", alpha(), RECORD);
        let hub = r.open("a1").await;
        let mut sub = hub.subscribe(None, None).await.unwrap();
        let got: Vec<Value> = sub.backlog.iter().map(|f| serde_json::from_str(f).unwrap()).collect();
        assert_eq!((&got[0]["t"], &got[0]["tool"]), (&json!("hello"), &json!("claude")));
        assert_eq!((&got[1]["seq"], &got[1]["ev"]["src"]), (&json!(1), &json!("task")), "its task first");
        assert_eq!(got[1]["ev"]["message"]["content"], "Review the auth code and list the problems.");
        let st = got.last().unwrap();
        assert_eq!(st["sub"], json!({"title":"Alpha loop","running":false,"to":"main","asking":false,"mail":[]}));
        assert_eq!((&st["agents"], &st["waiting"], &st["ended"]), (&json!(true), &json!(false), &json!(false)));
        append(&record, &message("m9", "human", T[1], "Go on."));
        let ev = loop {
            let f: Value = serde_json::from_str(&sub.live.recv().await.unwrap()).unwrap();
            if f["t"] == "ev" { break f; }
        };
        assert_eq!((ev["seq"].as_u64(), &ev["ev"]["src"], &ev["ev"]["message"]["content"]), (Some(got.len() as u64 - 1), &json!("steer"), &json!("Go on.")));
        assert_eq!(frames(&r.open("a1").await).await[0]["epoch"], got[0]["epoch"], "one hub for all who look");
    }
    #[tokio::test(start_paused = true)]
    async fn older_pages_and_pictures_come_from_its_record() {
        use base64::Engine as _;
        let png = [media::tests::PNG, b"subagent"].concat();
        let data = base64::engine::general_purpose::STANDARD.encode(&png);
        let picture = message("p", "human", T[1], json!([{"type":"text","text":"Look here."}, {"type":"image","source":{"type":"base64","media_type":"image/png","data":data}}]));
        let fork = include_str!("testdata/agents/fork.jsonl");
        for (tag, is_fork, first, asked) in [("older", false, task(), "Count to ten."), ("older-fork", true, fork.to_string(), "Check the login page.")] {
            let r = rig(tag).await;
            let mut meta = alpha();
            meta["isFork"] = json!(is_fork);
            let record = r.agent("a1", meta, &(first + &picture + &message("w", "coordinator", T[1], "Hurry.")));
            r.tell([EngineMsg::Ev(json!({"type":"user","uuid":"u","message":{"content":pass_on("a1", None, "Hurry.")}}))]).await;
            let hub = r.open("a1").await;
            let live: Vec<Value> = frames(&hub).await.into_iter().filter(|f| f["t"] == "ev").map(|f| json!({"seq":f["seq"],"ev":f["ev"]})).collect();
            assert_eq!(live[0]["ev"]["message"]["content"], asked);
            let shown = &live[live.len() - 2..];
            assert_eq!((&shown[0]["ev"]["files"][0]["mime"], shown[0]["ev"]["files"][0]["ref"].as_str().map(str::len)), (&json!("image/png"), Some(64)), "{tag}: no bytes on the wire");
            assert_eq!(shown[1]["ev"]["src"], "passed");
            append(&record, &replies("w", WINDOW));
            for _ in 0..200 {
                if hub_head(&hub).await == live.len() + WINDOW { break; }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            assert_eq!(page(&hub, live.len() as u64 + 1, live.len()).await["events"], json!(live), "{tag}: read again, numbered as before");
            let found = reply(&hub, ClientFrame::Find { id: "f".into(), text: "look HERE".into(), before: 100 }).await;
            assert_eq!((&found["seqs"], &found["ok"]), (&json!([live.len() - 1]), &json!(true)), "{tag}");
        }
    }
    #[tokio::test(start_paused = true)]
    async fn it_runs_while_the_list_or_the_waiting_session_has_it() {
        let r = rig("runs").await;
        r.agent("a1", alpha(), &task());
        for id in ["b1", "b2"] {
            r.agent(id, json!({"description":"Beta"}), &task());
        }
        let hub = r.open("a1").await;
        assert_eq!(runs(&hub, false).await["to"], "main");
        r.tell([listed(&["a1", "b1"])]).await;
        assert_eq!(runs(&hub, true).await["to"], "agent");
        let same = r.open("b1").await;
        assert_eq!(state(&same).await["sub"], json!({"title":"Beta","running":true,"to":"main","asking":false,"mail":[]}), "known with the first frame; another one has its name");
        r.tell([listed(&["b1"]), EngineMsg::Waits(vec![json!({"id":"a1","call":"toolu_a","title":"Alpha loop","started":T[0]})])]).await;
        let sub = until("the session waits for it", &hub, |s| s["sub"]["to"] == "no").await;
        assert_eq!((&sub["sub"]["running"], &sub["waiting"]), (&json!(true), &json!(false)));
        r.tell([EngineMsg::Waits(vec![])]).await;
        assert_eq!(runs(&hub, false).await["to"], "main");
        r.tell([listed(&["a1"]), EngineMsg::Status { working: false, waiting: true, waiting_for: Some("input needed".into()) }]).await;
        let st = until("the session asks", &hub, |s| s["sub"]["asking"] == true).await;
        assert_eq!((&st["sub"]["to"], &st["waiting"]), (&json!("agent"), &json!(false)));
        // One more is started under its name.
        r.agent("a2", alpha(), &task());
        until("its name is no longer its own", &hub, |s| s["sub"]["to"] == "main").await;
    }
    #[tokio::test(start_paused = true)]
    async fn a_message_read_after_its_end_makes_it_run_again() {
        let r = rig("again").await;
        let record = r.agent("a1", alpha(), &(task() + &message("m1", "coordinator", T[1], "one")));
        r.tell([ended("a1", T[2])]).await;
        let hub = r.open("a1").await;
        assert_eq!(state(&hub).await["sub"]["running"], false, "read before its end");
        append(&record, &message("m2", "human", T[3], "two"));
        assert_eq!(runs(&hub, true).await["to"], "main", "no list names it, so its place on Claude's screen is not known");
        r.tell([ended("a1", T[4])]).await;
        assert_eq!(runs(&hub, false).await["to"], "main");
        append(&record, &message("m3", "human", T[5], "three"));
        runs(&hub, true).await;
        // This Claude was started later: the one that read it was killed.
        r.main.claude.as_ref().unwrap().lock().unwrap().started = timestamp_ms(&json!(T[6]));
        runs(&hub, false).await;
    }
    #[tokio::test(start_paused = true)]
    async fn after_a_resume_the_killed_claudes_agents_do_not_run() {
        let r = rig("resumed").await;
        r.agent("a1", alpha(), &starts_a2(true));
        r.agent("a2", nested(), &task());
        let since = |ts: &str| EngineMsg::Tasks(vec![json!({"id":"a1","kind":"agent","title":"x","started":ts})]);
        r.tell([since(T[1])]).await;
        let (parent, hub) = (r.open("a1").await, r.open("a2").await);
        assert_eq!((runs(&parent, true).await["to"].take(), runs(&hub, true).await["to"].take()), (json!("agent"), json!("main")));
        // Its record never says that they ended.
        r.main.claude.as_ref().unwrap().lock().unwrap().started = timestamp_ms(&json!(T[2]));
        assert_eq!(runs(&parent, false).await["to"], "main");
        runs(&hub, false).await;
        assert_eq!(state(&r.main).await["tasks"][0]["id"], "a1", "the main chat's own list stays as it is");
        r.tell([since(T[3])]).await;
        assert_eq!(runs(&parent, true).await["to"], "agent", "started again since");
    }
    /// `a1` started `a2`: with `launched` it works in the background, else `a1` waits for it.
    fn starts_a2(launched: bool) -> String {
        let call = line(json!({"type":"assistant","uuid":"c","isSidechain":true,"timestamp":T[1],"message":{"id":"m","content":[{"type":"tool_use","id":"toolu_n","name":"Agent","input":{"description":"Nested one"}}]}}));
        let result = line(json!({"type":"user","uuid":"r","isSidechain":true,"timestamp":T[1],"toolUseResult":{"isAsync":true,"agentId":"a2"},"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_n","content":"ok"}]}}));
        task() + &call + if launched { &result } else { "" }
    }
    fn nested() -> Value {
        json!({"description":"Nested one","toolUseId":"toolu_n","spawnDepth":2,"parentAgentId":"a1"})
    }
    #[tokio::test(start_paused = true)]
    async fn a_nested_agent_is_running_by_its_parents_record() {
        let r = rig("nested").await;
        let parents = r.agent("a1", alpha(), &starts_a2(true));
        let record = r.agent("a2", nested(), &task());
        r.tell([listed(&["a1"])]).await;
        let (hub, parent) = tokio::join!(r.open("a2"), r.open("a1"));
        assert_eq!(state(&hub).await["sub"], json!({"title":"Nested one","running":true,"to":"main","asking":false,"mail":[]}));
        let st = state(&parent).await;
        assert_eq!((&st["tasks"][0]["id"], &st["agents"], &st["sub"]["to"]), (&json!("a2"), &json!(true), &json!("agent")), "it opens from there");
        append(&parents, &message("n", "task-notification", T[2], "<task-notification>\n<task-id>a2</task-id>\n<status>completed</status>\n<summary>Agent \"Nested one\" finished</summary>\n</task-notification>"));
        runs(&hub, false).await;
        // A message reaches it through the main session, whose record then names its next end.
        append(&record, &message("m", "coordinator", T[3], "Go on."));
        assert_eq!(runs(&hub, true).await["to"], "main");
        r.tell([ended("a2", T[4])]).await;
        runs(&hub, false).await;
        r.tell([listed(&["a1", "a2"])]).await;
        runs(&hub, true).await;

        drop(parent);
        tokio::time::sleep(Duration::from_secs(600)).await;
        assert_eq!(r.opened().await, 2, "nobody looks at the one above it, but its record is needed");
        assert_eq!(state(&hub).await["ended"], false);
        drop(hub);
        tokio::time::sleep(Duration::from_secs(130)).await;
        assert_eq!(r.opened().await, 0);
    }
    #[tokio::test(start_paused = true)]
    async fn what_a_subagent_waited_for_ends_with_it() {
        let r = rig("waits").await;
        let parents = r.agent("a1", alpha(), &starts_a2(false));
        r.agent("a2", nested(), &task());
        r.tell([listed(&["a1"])]).await;
        let (parent, hub) = (r.open("a1").await, r.open("a2").await);
        assert_eq!(state(&parent).await["waits"], json!([{"id":"a2","call":"toolu_n","title":"Nested one","started":T[1]}]));
        assert_eq!(state(&hub).await["sub"]["running"], true);
        r.tell([listed(&[]), ended("a1", T[2])]).await;
        runs(&hub, false).await;
        append(&parents, &message("m", "human", T[3], "Go on."));
        runs(&parent, true).await;
        assert_eq!(state(&parent).await["waits"], json!([]), "that call was left open when it was stopped");
        append(&parents, &format!("{}\n", json!({"type":"user","uuid":"r","timestamp":T[3],"toolUseResult":"User rejected tool use","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_n","is_error":true,"content":"no"}]}})));
        until("its line still opens it", &parent, |s| s["waits"] == json!([{"id":"a2","call":"toolu_n","stopped":true}])).await;
        assert_eq!(state(&hub).await["sub"]["running"], false);
    }
    #[tokio::test(start_paused = true)]
    async fn a_stopped_subagent_has_nothing_running() {
        let r = rig("stopped").await;
        r.agent("a1", alpha(), &starts_a2(true));
        r.agent("a2", nested(), &task());
        r.tell([listed(&["a1"])]).await;
        let (parent, hub) = (r.open("a1").await, r.open("a2").await);
        assert_eq!(state(&parent).await["tasks"][0]["id"], "a2");
        r.tell([listed(&[]), ended("a1", T[2])]).await;
        runs(&parent, false).await;
        assert_eq!(state(&parent).await["tasks"], json!([]), "its record never says that they ended");
        runs(&hub, false).await;
    }
    #[tokio::test(start_paused = true)]
    async fn parents_in_a_circle_do_not_trap_it() {
        let r = rig("circle").await;
        for (id, parent) in [("a1", "a2"), ("a2", "a1"), ("a3", "gone")] {
            r.agent(id, json!({"description":id,"parentAgentId":parent}), &task());
        }
        for id in ["a1", "a2", "a3"] {
            assert_eq!(state(&r.open(id).await).await["sub"]["title"], id);
        }
    }
    #[tokio::test(start_paused = true)]
    async fn a_passed_on_message_is_the_users() {
        let r = rig("passed").await;
        let record = r.agent("a1", alpha(), &(task() + &message("m1", "coordinator", T[1], "Look at the\n\nlogin page.")));
        let asks = |id: &str, text: &str| EngineMsg::Ev(json!({"type":"user","uuid":"u","message":{"role":"user","content":pass_on(id, None, text)}}));
        r.tell([asks("a1", "Look at the\n\nlogin page."), asks("a2", "For another one."), asks("a1", "Check the cookies.")]).await;
        let hub = r.open("a1").await;
        append(&record, &(message("m2", "coordinator", T[2], "Please check the cookies.") + &message("m3", "coordinator", T[3], "For another one.") + &message("m4", "peer", T[4], "Check the cookies.") + &message("m5", "coordinator", T[5], "Check the cookies.")));
        for _ in 0..200 {
            if hub_head(&hub).await == 6 { break; }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let srcs: Vec<String> = frames(&hub).await.iter().filter_map(|f| Some(f["ev"]["src"].as_str()?.to_string())).collect();
        assert_eq!(srcs, ["task", "passed", "main", "main", "agent", "passed"]);
    }
    #[tokio::test(start_paused = true)]
    async fn a_record_in_another_format_says_so() {
        let r = rig("format").await;
        r.agent("a1", alpha(), &line(json!({"type":"assistant","isSidechain":true,"message":{"content":"new"}})).repeat(5));
        assert_eq!(state(&r.open("a1").await).await["unreadable"], true);
    }
    #[tokio::test(start_paused = true)]
    async fn stop_and_settings_do_nothing_here() {
        let r = rig("keys").await;
        r.agent("a1", alpha(), &task());
        let hub = r.open("a1").await;
        for running in [true, false] {
            r.tell([listed(if running { &["a1"] } else { &[] })]).await;
            runs(&hub, running).await;
            if running {
                assert_eq!(reply(&hub, ClientFrame::Stop).await, json!({"t":"stop","error":"not supported"}));
            }
            for (what, value) in [("model", json!("haiku")), ("plan", json!(true))] {
                assert_eq!(reply(&hub, ClientFrame::Set { what: what.into(), value }).await["ok"], false);
            }
            assert_eq!(reply(&hub, ClientFrame::Rewind { uuid: "t".into(), files: false }).await["ok"], false);
            assert_eq!(reply(&hub, ClientFrame::RewindUndo).await["ok"], false);
            assert_eq!(reply(&hub, ClientFrame::Answer { id: "x".into(), choice: Some("yes".into()), text: None, answers: None }).await["ok"], false);
            assert!(hub.aside("q".into(), "why?".into()).await.is_err());
        }
        tokio::time::sleep(Duration::from_secs(20)).await;
        assert_eq!(*r.reached.lock().unwrap(), [""; 0]);
        assert!(!r.claude_dir.join("tmux-args").exists(), "tmux was never asked for anything");
    }
    #[tokio::test(start_paused = true)]
    async fn unwatched_for_a_minute_it_closes_and_is_read_again_later() {
        let r = rig("minute").await;
        let record = r.agent("a1", alpha(), &task());
        let of_main = r.main.handles();
        let before = of_main();
        let hub = r.open("a1").await;
        let (sub, mine) = (hub.subscribe(None, None).await.unwrap(), hub.handles());
        tokio::time::sleep(Duration::from_secs(600)).await;
        assert_eq!((r.opened().await, hub.is_closed()), (1, false), "a socket holds it");
        drop((hub, sub));
        tokio::time::sleep(Duration::from_secs(50)).await;
        assert_eq!(r.opened().await, 1);
        // Asked for again just before the minute is up, by a socket that is not through yet.
        let hub = r.open("a1").await;
        tokio::time::sleep(Duration::from_secs(50)).await;
        assert_eq!(frames(&hub).await[0]["head"], 1);
        drop(hub);
        // Asked for in the moment the minute is up.
        let subs = r.ctx.subchats.lock().await;
        tokio::time::sleep(Duration::from_secs(62)).await;
        let hub = subs.values().next().unwrap().clone();
        drop(subs);
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_eq!((r.opened().await, hub.is_closed()), (1, false));
        drop(hub);
        tokio::time::sleep(Duration::from_secs(62)).await;
        assert_eq!((r.opened().await, mine(), of_main()), (0, 0, before), "closed, and it lets go of the session's hub");
        append(&record, &message("m1", "human", T[1], "one"));
        assert_eq!(frames(&r.open("a1").await).await[0]["head"], 2);
    }
    #[tokio::test(start_paused = true)]
    async fn clear_in_the_main_session_ends_it() {
        let r = rig("clear").await;
        r.agent("a1", alpha(), &task());
        r.tell([listed(&["a1"])]).await;
        let upload = media::uploads_dir(&r.name).unwrap().join("0123456789abcdef/a.txt");
        std::fs::create_dir_all(upload.parent().unwrap()).unwrap();
        std::fs::write(&upload, "x").unwrap();
        let ends = |hub: Hub| tokio::time::timeout(Duration::from_secs(30), async move {
            let mut live = hub.subscribe(None, None).await.unwrap().live;
            let last = loop {
                let f: Value = serde_json::from_str(&live.recv().await.unwrap()).unwrap();
                if f["ended"] == true { break f; }
            };
            while !hub.is_closed() { tokio::time::sleep(Duration::from_millis(5)).await; }
            assert_eq!((&last["working"], &last["sub"]["running"], &last["sub"]["to"]), (&json!(false), &json!(false), &json!("no")), "nothing runs in it and nothing can be sent");
        });
        let hub = r.open("a1").await;
        assert_eq!(runs(&hub, true).await["to"], "agent");
        let (_, end) = tokio::join!(async { tokio::time::sleep(Duration::from_secs(1)).await; r.talks("sid-2") }, ends(hub));
        end.expect("another conversation ends it");
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(upload.exists(), "the session's files are the session's");
        r.talks("sid-1"); // `/resume` back to it
        let hub = r.open("a1").await;
        assert_eq!(state(&hub).await["ended"], false);

        let Rig { main, tx, .. } = r;
        let (_, end) = tokio::join!(async { tokio::time::sleep(Duration::from_secs(1)).await; drop(tx) }, ends(hub));
        end.expect("the session's end ends it");
        assert!(main.is_closed(), "an open subagent keeps no session");
        let _ = std::fs::remove_dir_all(media::uploads_dir("cdash-sub-clear").unwrap());
    }
    async fn send(hub: &Hub, cid: &str, text: &str) -> Value {
        hub.ready().await; // as a socket does
        reply(hub, ClientFrame::Send { cid: cid.into(), text: text.into(), files: vec![] }).await
    }
    fn sent(cid: &str) -> Value {
        json!({"t":"ack","cid":cid,"status":"sent"})
    }
    /// The main session's record: it read the request to pass `text` on to `a1`, and has sent `a1` something.
    fn read_and_told(text: &str) -> [EngineMsg; 2] {
        [EngineMsg::Ev(json!({"type":"user","uuid":"u","message":{"role":"user","content":pass_on("a1", None, text)}})),
         EngineMsg::Ev(json!({"type":"cdash","subtype":"agent","state":"told","agent":"a1","ts":T[2]}))]
    }
    /// The ids of the messages in `sub.mail`, each with its status.
    fn mail(state: &Value) -> Vec<[&str; 2]> {
        state["sub"]["mail"].as_array().unwrap().iter().map(|m| [m["cid"].as_str().unwrap(), m["status"].as_str().unwrap()]).collect()
    }
    /// Who showed as whose: the ids that events of the chat carry.
    async fn shown(hub: &Hub) -> Vec<Value> {
        frames(hub).await.iter().filter(|f| f["ev"]["cid"].is_string()).map(|f| f["ev"]["cid"].clone()).collect()
    }
    #[tokio::test(start_paused = true)]
    async fn two_messages_in_a_row_arrive_in_order_each_with_its_status() {
        let r = rig("two").await;
        let record = r.agent("a1", alpha(), &task());
        r.tell([listed(&["a1"])]).await;
        let hub = r.open("a1").await;
        assert_eq!((send(&hub, "c1", "one").await, send(&hub, "c2", "pass two").await), (sent("c1"), sent("c2")), "never held for the end of its turn");
        assert_eq!(*r.reached.lock().unwrap(), ["a1: one".to_string(), "a1: pass two".into(), pass_on("a1", None, "pass two")]);
        assert_eq!(state(&hub).await["sub"]["mail"], json!([{"cid":"c1","text":"one","status":"sent"}, {"cid":"c2","text":"pass two","status":"passing"}]));
        r.tell(read_and_told("pass two")).await;
        until("passed on", &hub, |s| mail(s) == [["c1", "sent"], ["c2", "passed"]]).await;
        append(&record, &message("m1", "human", T[1], "one"));
        until("the first was read", &hub, |s| mail(s) == [["c2", "passed"]]).await;
        append(&record, &message("m2", "coordinator", T[2], "pass two"));
        until("and the second", &hub, |s| mail(s).is_empty()).await;
        // Two equal ones are two. What others say is neither.
        for cid in ["c3", "c4"] {
            send(&hub, cid, "same").await;
        }
        append(&record, &(message("m3", "coordinator", T[3], "same") + &message("m4", "human", T[3], "same")));
        until("one was read", &hub, |s| mail(s) == [["c4", "sent"]]).await;
        assert_eq!(shown(&hub).await, ["c1", "c2", "c3"], "a page finds its own message");
    }
    /// A message, and how Claude 2.1.354 has it in every record.
    const TAB: [&str; 2] = ["pass this:\n\treturn nil\n  two  blanks \nend", "pass this:\n    return nil\n  two  blanks \nend"];
    #[tokio::test(start_paused = true)]
    async fn a_typed_message_with_a_tab_is_found_again() {
        let r = rig("tab-typed").await;
        let record = r.agent("a1", alpha(), &task());
        r.tell([listed(&["a1"])]).await;
        let hub = r.open("a1").await;
        let [sent, recorded] = TAB.map(|text| text.trim_start_matches("pass "));
        send(&hub, "c1", sent).await;
        append(&record, &message("m1", "human", T[1], recorded));
        until("it was read", &hub, |s| mail(s).is_empty()).await;
        assert_eq!(shown(&hub).await, ["c1"]);
    }
    #[tokio::test(start_paused = true)]
    async fn a_message_with_a_tab_that_was_passed_on_is_found_again() {
        let r = rig("tab-passed").await;
        let record = r.agent("a1", alpha(), &task());
        let hub = r.open("a1").await;
        send(&hub, "c1", TAB[0]).await;
        r.tell(read_and_told(TAB[1])).await;
        r.tell([EngineMsg::Ev(json!({"type":"result","subtype":"success"}))]).await;
        until("the main session has passed it on", &hub, |s| mail(s) == [["c1", "passed"]]).await;
        // Its model left out a blank that nobody sees.
        append(&record, &message("m1", "coordinator", T[2], TAB[1].replace("blanks \n", "blanks\n")));
        until("and it was read", &hub, |s| mail(s).is_empty()).await;
        assert_eq!(shown(&hub).await, ["c1"]);
    }
    #[tokio::test(start_paused = true)]
    async fn a_message_refused_at_once_is_kept_for_who_left_the_chat() {
        let r = rig("refused").await;
        let record = r.agent("a1", alpha(), &task());
        let hub = r.open("a1").await;
        assert_eq!(send(&hub, "c1", "refuse this").await, json!({"t":"ack","cid":"c1","status":"refused","error":DRAFT}));
        r.tell([EngineMsg::Status { working: true, waiting: true, waiting_for: Some("input needed".into()) }]).await;
        assert_eq!(send(&hub, "c2", "hi").await["error"], "answer in Terminal first");
        let kept = json!([{"cid":"c1","text":"refuse this","status":"refused","error":DRAFT}, {"cid":"c2","text":"hi","status":"refused","error":"answer in Terminal first"}]);
        assert_eq!(state(&hub).await["sub"]["mail"], kept);
        assert_eq!(*r.reached.lock().unwrap(), ["a1: refuse this"]);
        for text in [" \n", &"x".repeat(40_000)] {
            assert_eq!(send(&hub, "c3", text).await["status"], "refused");
        }
        assert_eq!(state(&hub).await["sub"]["mail"], kept, "nothing anybody could send again");
        drop(hub);
        tokio::time::sleep(Duration::from_secs(3600)).await;
        let hub = r.open("a1").await;
        assert_eq!(state(&hub).await["sub"]["mail"], kept, "still the same hub");
        r.tell([EngineMsg::Status { working: true, waiting: false, waiting_for: None }]).await;
        send(&hub, "c4", "refuse this").await;
        assert_eq!(mail(&state(&hub).await), [["c2", "refused"], ["c4", "refused"]], "sent again, it takes its own place");
        hub.command(ClientFrame::Forget { cid: "c4".into() }).await;
        // It had arrived all the same, whichever way it went.
        send(&hub, "c5", "refuse that").await;
        r.tell(read_and_told("refuse that")).await;
        append(&record, &(message("m1", "human", T[1], "hi") + &message("m2", "coordinator", T[2], "refuse that")));
        until("both were read", &hub, |s| mail(s).is_empty()).await;
        drop(hub);
        tokio::time::sleep(Duration::from_secs(62)).await;
        assert_eq!(r.opened().await, 0, "nothing keeps it open any more");
    }
    #[tokio::test(start_paused = true)]
    async fn the_state_that_lists_a_message_comes_before_its_answer() {
        let r = rig("listed").await;
        r.agent("a1", alpha(), &task());
        let hub = r.open("a1").await;
        let mut live = hub.subscribe(None, None).await.unwrap().live;
        for (cid, text) in [("c1", "one"), ("c2", "pass two"), ("c3", "refuse three")] {
            send(&hub, cid, text).await;
            let mut last = Value::Null;
            while let Ok(f) = live.try_recv() {
                last = serde_json::from_str(&f).unwrap();
            }
            assert_eq!(mail(&last).last().unwrap()[0], cid);
        }
    }
    #[tokio::test(start_paused = true)]
    async fn a_typed_message_waits_without_a_limit_and_goes_when_read() {
        let r = rig("waiting").await;
        let record = r.agent("a1", alpha(), &task());
        r.tell([listed(&["a1"]), EngineMsg::Status { working: true, waiting: false, waiting_for: None }]).await;
        let hub = r.open("a1").await;
        let epoch = frames(&hub).await[0]["epoch"].clone();
        for (cid, text) in [("c1", "one\n\ntwo"), ("c2", "pass this")] {
            send(&hub, cid, text).await;
        }
        r.tell([EngineMsg::Ev(json!({"type":"user","uuid":"u","message":{"role":"user","content":pass_on("a1", None, "pass this")}}))]).await;
        // Nobody looks at it meanwhile.
        drop(hub);
        tokio::time::sleep(Duration::from_secs(600)).await;
        let hub = r.open("a1").await;
        assert_eq!(frames(&hub).await[0]["epoch"], epoch, "still the same hub");
        assert_eq!(mail(&state(&hub).await), [["c1", "sent"], ["c2", "passing"]]);
        drop(hub);
        append(&record, &message("m1", "human", T[1], "<pasted_content id=\"1\">\none\n\ntwo\n</pasted_content id=\"1\">\n"));
        tokio::time::sleep(Duration::from_secs(300)).await;
        assert_eq!(r.opened().await, 1, "the other one is still under way");
        r.tell(read_and_told("pass this")).await;
        tokio::time::sleep(Duration::from_secs(1)).await;
        let hub = r.open("a1").await;
        assert_eq!((frames(&hub).await[0]["epoch"].clone(), mail(&state(&hub).await)), (epoch, vec![["c2", "passed"]]));
        assert_eq!(shown(&hub).await, ["c1"]);
        drop(hub);
        tokio::time::sleep(Duration::from_secs(62)).await;
        assert_eq!(r.opened().await, 0, "nothing keeps it open any more");
    }
    #[tokio::test(start_paused = true)]
    async fn an_agent_that_stops_unread_gives_it_back() {
        let r = rig("unread").await;
        let record = r.agent("a1", alpha(), &task());
        r.tell([listed(&["a1"])]).await;
        let hub = r.open("a1").await;
        send(&hub, "c1", "one").await;
        tokio::time::sleep(Duration::from_secs(60)).await;
        r.tell([listed(&[]), ended("a1", T[1])]).await;
        runs(&hub, false).await;
        tokio::time::sleep(Duration::from_secs(8)).await;
        assert_eq!(mail(&state(&hub).await), [["c1", "sent"]], "it can still read what came in during its last reply");
        append(&record, &message("m1", "human", T[2], "one"));
        runs(&hub, true).await;
        assert_eq!(state(&hub).await["sub"]["mail"], json!([]), "read in time: no error");

        send(&hub, "c2", "two").await;
        r.tell([ended("a1", T[3])]).await;
        runs(&hub, false).await;
        // What it still writes says that it goes on.
        tokio::time::sleep(Duration::from_secs(8)).await;
        append(&record, &replies("m1", 1));
        tokio::time::sleep(Duration::from_secs(8)).await;
        assert_eq!(mail(&state(&hub).await), [["c2", "sent"]]);
        tokio::time::sleep(Duration::from_secs(3)).await;
        assert_eq!(state(&hub).await["sub"]["mail"], json!([{"cid":"c2","text":"two","status":"refused","error":"The agent stopped before reading it"}]));
        assert_eq!(r.reached.lock().unwrap().len(), 2, "nobody passes it on: it could arrive twice");
        append(&record, &message("m2", "human", T[4], "two"));
        until("read after all", &hub, |s| mail(s).is_empty()).await;
    }
    #[tokio::test(start_paused = true)]
    async fn a_message_nobody_passed_on_says_so() {
        let r = rig("not-passed").await;
        r.agent("a1", alpha(), &task());
        let hub = r.open("a1").await;
        send(&hub, "c1", "pass one").await;
        let [read, _] = read_and_told("pass one");
        r.tell([read, EngineMsg::Ev(json!({"type":"result","subtype":"success"}))]).await;
        let st = until("refused", &hub, |s| mail(s) == [["c1", "refused"]]).await;
        assert_eq!(st["sub"]["mail"][0]["error"], "The main session did not pass it on");
    }
    #[tokio::test(start_paused = true)]
    async fn sent_again_it_is_the_new_one_that_arrives() {
        // Passed on.
        let r = rig("again-passed").await;
        let record = r.agent("a1", alpha(), &task());
        let hub = r.open("a1").await;
        send(&hub, "c1", "pass one").await;
        let [read, _] = read_and_told("pass one");
        r.tell([read, EngineMsg::Ev(json!({"type":"result","subtype":"success"}))]).await;
        until("refused", &hub, |s| mail(s) == [["c1", "refused"]]).await;
        send(&hub, "c2", "pass one").await;
        assert_eq!(mail(&state(&hub).await), [["c2", "passing"]], "it takes the place of the refused one");
        r.tell(read_and_told("pass one")).await;
        append(&record, &message("m1", "coordinator", T[2], "pass one"));
        until("it arrived", &hub, |s| mail(s).is_empty()).await;
        assert_eq!(shown(&hub).await, ["c2"]);

        // Typed.
        let r = rig("again-typed").await;
        let record = r.agent("a1", alpha(), &task());
        r.tell([listed(&["a1"])]).await;
        let hub = r.open("a1").await;
        send(&hub, "c1", "go on").await;
        r.tell([listed(&[]), ended("a1", T[1])]).await;
        until("unread", &hub, |s| mail(s) == [["c1", "refused"]]).await;
        r.tell([listed(&["a1"])]).await;
        runs(&hub, true).await;
        send(&hub, "c2", "go on").await;
        append(&record, &message("m1", "human", T[3], "go on"));
        until("read", &hub, |s| mail(s).is_empty()).await;
        r.tell([listed(&[]), ended("a1", T[4])]).await;
        runs(&hub, false).await;
        tokio::time::sleep(Duration::from_secs(15)).await;
        assert_eq!((mail(&state(&hub).await).len(), shown(&hub).await), (0, vec![json!("c2")]), "read, so never called unread");
    }
    #[tokio::test(start_paused = true)]
    async fn an_event_settles_one_still_under_way_before_a_refused_one() {
        let r = rig("both").await;
        let record = r.agent("a1", alpha(), &task());
        let hub = r.open("a1").await;
        send(&hub, "c1", "go on").await;
        tokio::time::sleep(Duration::from_secs(6)).await;
        send(&hub, "c2", "go on").await;
        until("the older one is given up", &hub, |s| mail(s) == [["c1", "refused"], ["c2", "sent"]]).await;
        append(&record, &message("m1", "human", T[1], "go on"));
        until("one was read", &hub, |s| mail(s) == [["c1", "refused"]]).await;
        append(&record, &message("m2", "human", T[2], "go on"));
        until("the other one too, after all", &hub, |s| mail(s).is_empty()).await;
        assert_eq!(shown(&hub).await, ["c2", "c1"]);
    }
    #[tokio::test(start_paused = true)]
    async fn a_refused_message_waits_a_day_to_be_seen() {
        let r = rig("kept").await;
        r.agent("a1", alpha(), &task());
        let hub = r.open("a1").await;
        let epoch = frames(&hub).await[0]["epoch"].clone();
        send(&hub, "c1", "one").await;
        until("unread", &hub, |s| mail(s) == [["c1", "refused"]]).await;
        drop(hub);
        tokio::time::sleep(Duration::from_secs(3600)).await;
        let hub = r.open("a1").await;
        assert_eq!((frames(&hub).await[0]["epoch"].clone(), mail(&state(&hub).await)), (epoch, vec![["c1", "refused"]]), "still the same hub");
        // Another one, sent 23 hours after the first and refused two hours later: the day starts then.
        drop(hub);
        tokio::time::advance(Duration::from_secs(22 * 3600)).await;
        let hub = r.open("a1").await;
        r.tell([listed(&["a1"])]).await;
        runs(&hub, true).await;
        send(&hub, "c2", "two").await;
        tokio::time::advance(Duration::from_secs(2 * 3600)).await;
        r.tell([listed(&[]), ended("a1", T[1])]).await;
        until("unread", &hub, |s| mail(s) == [["c1", "refused"], ["c2", "refused"]]).await;
        drop(hub);
        tokio::time::advance(Duration::from_secs(23 * 3600)).await;
        tokio::time::sleep(Duration::from_secs(120)).await;
        assert_eq!(r.opened().await, 1);
        tokio::time::advance(Duration::from_secs(3600)).await;
        tokio::time::sleep(Duration::from_secs(62)).await;
        assert_eq!(r.opened().await, 0, "and then it closes");
    }
    #[tokio::test(start_paused = true)]
    async fn a_page_takes_a_settled_message_away() {
        let r = rig("forget").await;
        r.agent("a1", alpha(), &task());
        r.tell([EngineMsg::Status { working: true, waiting: false, waiting_for: None }]).await;
        let hub = r.open("a1").await;
        send(&hub, "c1", "one").await;
        send(&hub, "c2", "pass it").await;
        until("unread", &hub, |s| mail(s) == [["c1", "refused"], ["c2", "passing"]]).await;
        let forget = async |cid: &str| assert!(hub.command(ClientFrame::Forget { cid: cid.into() }).await.is_none());
        forget("c2").await;
        forget("c9").await;
        assert_eq!(mail(&state(&hub).await), [["c1", "refused"], ["c2", "passing"]], "one is under way, the other unknown");
        r.tell(read_and_told("pass it")).await;
        until("passed on", &hub, |s| mail(s)[1] == ["c2", "passed"]).await;
        forget("c2").await;
        assert_eq!(mail(&state(&hub).await), [["c1", "refused"]]);
        forget("c1").await;
        assert_eq!(state(&hub).await["sub"]["mail"], json!([]));
        drop(hub);
        tokio::time::sleep(Duration::from_secs(62)).await;
        assert_eq!(r.opened().await, 0, "nothing keeps it open any more");
    }
    #[tokio::test(start_paused = true)]
    async fn mail_is_in_the_state_a_new_socket_gets() {
        let r = rig("mail").await;
        r.agent("a1", alpha(), &task());
        r.tell([listed(&["a1"])]).await;
        let hub = r.open("a1").await;
        // The first is under way for good, the next ten are passed on, and then more come.
        send(&hub, "c0", "one").await;
        for i in 1..=10 {
            send(&hub, &format!("c{i}"), "pass it").await;
            r.tell(read_and_told("pass it")).await;
        }
        for i in 11..=25 {
            send(&hub, &format!("c{i}"), "one").await;
        }
        let st = until("the oldest settled ones went", &hub, |s| mail(s).len() == 20).await;
        let cids: Vec<&str> = mail(&st).iter().map(|m| m[0]).collect();
        assert_eq!(cids[..6], ["c0", "c7", "c8", "c9", "c10", "c11"]);
        for i in 26..=30 {
            send(&hub, &format!("c{i}"), "one").await;
        }
        assert_eq!(mail(&state(&hub).await).len(), 21, "none that is under way is forgotten");
    }
    #[tokio::test(start_paused = true)]
    async fn when_the_session_ends_a_typed_message_may_still_be_read() {
        let r = rig("end").await;
        r.agent("a1", alpha(), &task());
        r.tell([listed(&["a1"])]).await;
        let hub = r.open("a1").await;
        send(&hub, "c1", "one").await;
        send(&hub, "c2", "pass two").await;
        // After `/clear` Claude lets its subagents run on.
        let mut live = hub.subscribe(None, None).await.unwrap().live;
        r.tell([EngineMsg::Ended]).await;
        drop(r);
        let last = tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                let f: Value = serde_json::from_str(&live.recv().await.unwrap()).unwrap();
                if f["ended"] == true { break f; }
            }
        });
        assert_eq!(last.await.unwrap()["sub"]["mail"], json!([
            {"cid":"c1","text":"one","status":"refused","error":"The session ended. The agent may still have read this."},
            {"cid":"c2","text":"pass two","status":"refused","error":"session ended"},
        ]));
    }
    #[tokio::test(start_paused = true)]
    async fn a_subagents_hub_is_not_a_session() {
        let r = rig("alone").await;
        let record = r.agent("a1", alpha(), &task());
        let (mut notes, changes) = (r.ctx.notes.subscribe(), r.ctx.changes.subscribe());
        r.tell([listed(&["a1"])]).await;
        let hub = r.open("a1").await;
        runs(&hub, true).await;
        append(&record, &line(json!({"type":"assistant","uuid":"e","isSidechain":true,"timestamp":T[1],"isApiErrorMessage":true,"message":{"id":"m","content":[{"type":"text","text":"API Error"}]}})));
        r.tell([listed(&[]), ended("a1", T[2])]).await;
        runs(&hub, false).await;
        tokio::time::sleep(Duration::from_secs(20)).await;
        assert!(notes.try_recv().is_err(), "nobody is told");
        assert!(!changes.has_changed().unwrap(), "the list of sessions stays as it is");
        assert_eq!(r.ctx.chats.lock().await.len(), 1);
    }
}
