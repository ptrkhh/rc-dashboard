//! One actor per chatted session: numbers events, fans them out, and owns the
//! held-message queue and the delivery rules.

pub use super::wire::{ClientFrame, HeldOp};
use super::asks::check_answer;
use super::claude::TURN_END_GRACE;
use super::media::{self, MAX_FILES};
use super::native::ACK_WAIT;
use super::notify::{NoteKind, Sink};
use super::queue::Queue;
use super::sub::{passed_on, MAYBE_READ, NOT_PASSED, UNREAD, UNSURE};
use super::tap::{clean, is_agent, is_cut, MAX_AGENTS};
use super::turn::{Blocked, Need, Turn, TurnReader};
use super::wire::sanitize;
use super::Frame;
use crate::collect::sessions::now_ms;
use crate::host::log::LogBuffer;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock};
use std::time::Duration;
use tokio::sync::{broadcast, mpsc, oneshot, watch};
use tokio::time::Instant;

/// Events a fresh client gets before it has to page: few, so the latest
/// messages show at once over a slow link.
pub const BACKLOG: usize = 30;
pub const PAGE_MAX: usize = 200;
/// Events a hub keeps in memory; older pages are re-read from the source.
pub const WINDOW: usize = 2000;
/// A sent message the session's record never showed is reported after this.
pub const CONFIRM_AFTER: Duration = Duration::from_secs(10);
/// A Stop settles once the record has been quiet this long.
pub const STOP_QUIET: Duration = Duration::from_millis(500);
/// The ceiling on how long after a Stop the hub looks for a prompt Claude
/// handed back. Transcript writes were seen up to 2.2 s late; an interrupt
/// marker that lands inside this window proves the prompt was taken.
pub const STOP_SETTLE: Duration = Duration::from_millis(2500);
/// How long a session waits for an answer before it is worth a notification.
pub const ASK_AFTER: Duration = Duration::from_secs(5);
const TICK: Duration = Duration::from_millis(250);
/// Messages to a subagent that its chat keeps the status of.
const MAIL_MAX: usize = 20;
/// How long a refused one keeps the hub open for someone to see it.
const UNSEEN: Duration = Duration::from_secs(24 * 3600);
const STOPPING: &str = "stopping; send again in a moment";

/// What an engine reports about its session.
#[derive(Debug)]
pub enum EngineMsg {
    Ev(Value),
    Delta { id: String, text: String },
    Status { working: bool, waiting: bool, waiting_for: Option<String> },
    /// The open questions and plans, replacing the last list.
    Asks(Vec<Value>),
    /// The session's model, effort, plan switch and so on, replacing the last.
    Settings(Value),
    /// The session's folder, model, context and token use, replacing the last.
    Usage(Value),
    /// The background shells and subagents running now, replacing the last list.
    Tasks(Vec<Value>),
    /// The subagents the session waits for now, and those of stopped calls, replacing the last list.
    Waits(Vec<Value>),
    /// Whether this session's subagents can be opened.
    Agents(bool),
    /// The `sub` of a subagent's chat without its `mail`, replacing the last. The hub is working while its `running` is
    /// true.
    Sub(Value),
    /// What became of a message that was to be passed on.
    Mail { cid: String, result: Result<(), String> },
    /// History has been replayed; subscribers may be answered.
    Ready,
    /// The conversation in the pane changed; positions restart at 1.
    Reset,
    /// The record's format is not understood; nothing is typed from now on.
    Unreadable,
    Ended,
}

/// How far the tool took a message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sent {
    /// Typed in; only the record will show whether it was taken.
    Unconfirmed,
    /// The tool itself accepted it.
    Confirmed,
    /// The engine handled it itself (a command): no prompt will ever show it.
    Done,
    /// The main session was asked to pass it on; an `EngineMsg::Mail` says whether it did.
    Passing,
    /// For a subagent: no answer came, so it may have arrived.
    Unsure,
}

/// How an engine took a message to a subagent.
#[derive(Debug, PartialEq)]
pub enum ToAgent {
    /// The subagent has it, and reads it between two steps.
    Typed,
    /// This prompt asks the main session to pass it on.
    PassOn(String),
    /// No answer came, so it may have arrived.
    Unsure,
}

/// How a message to a subagent went out.
#[derive(Debug)]
pub enum Mail {
    Typed,
    /// The main session was asked to pass it on; this says whether it did.
    Passing(oneshot::Receiver<Result<(), String>>),
    /// No answer came, so it may have arrived.
    Unsure,
}

/// Why a send failed when nothing can tell whether the text arrived: it left, and no answer came back.
pub const NO_ANSWER: &str = "no answer from the session";

/// A send that failed.
#[derive(Debug, PartialEq)]
pub struct NotSent {
    pub why: String,
    /// The tool may have the text all the same.
    pub unknown: bool,
}

impl From<String> for NotSent {
    fn from(why: String) -> Self {
        NotSent { unknown: why == NO_ANSWER, why }
    }
}

impl From<&str> for NotSent {
    fn from(why: &str) -> Self {
        why.to_string().into()
    }
}

/// What the user chose on an ask card.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Answer {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub choice: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answers: Option<Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Image,
    File,
}

/// A file the browser uploaded, stored under the cache.
#[derive(Debug, Clone, Serialize)]
pub struct Attachment {
    pub path: PathBuf,
    pub kind: Kind,
    pub mime: String,
    pub name: String,
    pub size: u64,
}

/// A piece of a side question's answer; `done` ends it.
#[derive(Debug)]
pub struct AsideChunk {
    pub text: String,
    pub done: bool,
    pub error: Option<String>,
}

/// The input side of a session.
pub trait Engine: Send + Sync + 'static {
    fn send(&self, text: &str, steer: bool, cid: &str, files: &[Attachment]) -> impl Future<Output = Result<Sent, NotSent>> + Send;
    fn stop(&self) -> impl Future<Output = Result<(), String>> + Send;
    /// Gives `text` to the session's subagent `id`, or says how to ask the main session for it.
    fn to_agent(&self, _id: &str, _text: &str) -> impl Future<Output = Result<ToAgent, String>> + Send {
        async { Err("not supported".to_string()) }
    }
    /// Empty an input box a stopped prompt was handed back into.
    fn clear_input(&self, _text: &str) -> impl Future<Output = ()> + Send {
        async {}
    }
    /// The engine's own events numbered `from..=to` since the last `Reset`,
    /// re-read from the source.
    fn history(&self, _from: u64, _to: u64) -> impl Future<Output = Result<Vec<Value>, String>> + Send {
        async { Err("not supported".to_string()) }
    }
    /// The numbers in `1..=to` of the engine's events that say `text`, folded.
    /// Fails when the source holds fewer events than that: its numbers no
    /// longer line up.
    fn find(&self, to: u64, text: &str) -> impl Future<Output = Result<Vec<u64>, String>> + Send {
        async move {
            let all = self.history(1, to).await?;
            if (all.len() as u64) < to {
                return Err(SHORT.to_string());
            }
            Ok((1..).zip(&all).filter(|(_, ev)| says(ev, text)).map(|(n, _)| n).collect())
        }
    }
    fn answer(&self, _id: &str, _a: &Answer) -> impl Future<Output = Result<(), String>> + Send {
        async { Err("not supported".to_string()) }
    }
    fn set(&self, _what: &str, _value: &Value) -> impl Future<Output = Result<(), String>> + Send {
        async { Err("not supported".to_string()) }
    }
    /// Commands, models, efforts and agents for the composer's menus.
    fn menu(&self) -> impl Future<Output = Value> + Send {
        async { json!({}) }
    }
    /// Whether answers arrive through hooks; read once when the hub starts.
    fn hooks(&self) -> bool {
        true
    }
    /// Rewinds the conversation to before the prompt `uuid`, and the code too
    /// when `files`; answers the prompt's text for the composer.
    fn rewind(&self, _uuid: &str, _files: bool) -> impl Future<Output = Result<String, String>> + Send {
        async { Err("not supported".to_string()) }
    }
    fn rewind_undo(&self) -> impl Future<Output = Result<(), String>> + Send {
        async { Err("not supported".to_string()) }
    }
    /// Asks a side question that never enters the conversation.
    fn aside(&self, _id: &str, _text: &str) -> impl Future<Output = Result<mpsc::Receiver<AsideChunk>, String>> + Send {
        async { Err("not supported".to_string()) }
    }
    fn aside_cancel(&self, _id: &str) -> impl Future<Output = ()> + Send {
        async {}
    }
    /// How many clients are attached now; the hub reports each change.
    fn watchers(&self, _n: usize) -> impl Future<Output = ()> + Send {
        async {}
    }
}

pub struct Subscription {
    pub backlog: Vec<Frame>,
    pub live: broadcast::Receiver<Frame>,
}

enum Cmd {
    Subscribe { after: Option<u64>, epoch: Option<String>, reply: oneshot::Sender<Subscription> },
    Client { frame: ClientFrame, reply: oneshot::Sender<Option<Frame>> },
    Upload { id: String, a: Attachment },
    Folder { reply: oneshot::Sender<Option<String>> },
    Aside { id: String, text: String, reply: oneshot::Sender<Result<mpsc::Receiver<AsideChunk>, String>> },
    AsideCancel { id: String },
    ToAgent { id: String, text: String, reply: oneshot::Sender<Result<Mail, String>> },
    Say { text: String },
}

/// What is going on in a session.
#[derive(Clone, Debug, PartialEq)]
pub struct Now {
    /// A turn is running, or waits for something.
    pub busy: bool,
    pub blocked: Option<Blocked>,
    pub turn: Turn,
    /// A shell or subagent runs that may outlive the turn.
    pub background: bool,
    /// One of those is a subagent. The tool goes on by itself when it is done.
    pub subagent: bool,
}

/// What a session's hub knows of its subagents, for their own chats.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Agents {
    /// They can be opened.
    pub can: bool,
    /// The session waits for its user.
    pub asking: bool,
    /// Those in the running list.
    pub running: Vec<Value>,
    /// Those the session waits for.
    pub waits: Vec<Value>,
    /// Those it no longer waits for though their calls never named them: only this says whose line it is.
    pub stopped: Vec<Value>,
    /// Id to the time of its last end.
    pub ended: HashMap<String, String>,
    /// Id to the messages the session was asked to pass on, oldest first.
    pub passed: HashMap<String, Vec<String>>,
}

#[derive(Clone)]
pub struct Hub {
    cmds: mpsc::Sender<Cmd>,
    now: watch::Receiver<Option<Now>>,
    pub(super) agents: watch::Receiver<Arc<Agents>>,
    /// A Claude session's hook cards and settings, for the hook listener, and its record, for its subagents' hubs.
    pub(crate) claude: Option<super::claude::LiveRef>,
    /// The tool and the supervisor's socket of any other session, for its subagents' hubs.
    pub(super) native: Option<(&'static str, PathBuf)>,
    /// A subagent's: it takes no files.
    pub(crate) sub: bool,
}

impl Hub {
    pub fn spawn<E: Engine>(
        tool: &'static str,
        engine: E,
        events: mpsc::Receiver<EngineMsg>,
        log: Arc<LogBuffer>,
        name: String,
    ) -> Hub {
        Self::spawn_with(tool, engine, events, log, name, None)
    }

    pub fn spawn_with<E: Engine>(
        tool: &'static str,
        engine: E,
        events: mpsc::Receiver<EngineMsg>,
        log: Arc<LogBuffer>,
        name: String,
        notes: Option<Sink>,
    ) -> Hub {
        let (cmds, rx) = mpsc::channel(64);
        let hooks = engine.hooks();
        let (out, _) = broadcast::channel(1024);
        let (now_tx, now) = watch::channel(None);
        let (agents_tx, agents) = watch::channel(Arc::default());
        let actor = Actor {
            tool,
            engine,
            log,
            name,
            out,
            epoch: hub_epoch(),
            log_events: VecDeque::new(),
            base: 0,
            extra: Vec::new(),
            pending: Vec::new(),
            queue: Queue::default(),
            uploads: HashMap::new(),
            working: false,
            waiting: false,
            waiting_for: None,
            asks: Vec::new(),
            settings: json!({}),
            usage: Value::Null,
            tasks: Vec::new(),
            todo: None,
            hooks,
            ended: false,
            unreadable: false,
            ready: false,
            turn_ok: false,
            stopped_at: None,
            last_ev: Instant::now(),
            waiters: Vec::new(),
            last_state: String::new(),
            notes,
            live: false,
            heard: false,
            reader: TurnReader::default(),
            idle_since: None,
            spell: None,
            asked: false,
            failed: None,
            now: now_tx,
            agents: agents_tx,
            passed_to: VecDeque::new(),
            watchers: 0,
            sub: Value::Null,
            mail: Vec::new(),
            passing: Vec::new(),
            own: cmds.downgrade(),
            kept_open: None,
        };
        tokio::spawn(actor.run(events, rx));
        Hub { cmds, now, agents, claude: None, native: None, sub: false }
    }

    /// `None` once the hub has stopped.
    pub async fn subscribe(&self, after: Option<u64>, epoch: Option<String>) -> Option<Subscription> {
        let (reply, rx) = oneshot::channel();
        self.cmds.send(Cmd::Subscribe { after, epoch, reply }).await.ok()?;
        rx.await.ok()
    }

    /// The reply for `send`, `page`, `find`, `answer`, `set`, `menu`, `rewind` and
    /// `rewind_undo`, for a `stop` that failed, and for a `held` message that was removed before it left;
    /// `None` for the rest (`ws.rs` routes `aside` through [`Hub::aside`]).
    pub async fn command(&self, frame: ClientFrame) -> Option<Frame> {
        let (reply, rx) = oneshot::channel();
        self.cmds.send(Cmd::Client { frame, reply }).await.ok()?;
        rx.await.ok().flatten()
    }

    /// Registers a finished upload. It goes through the command channel, so a
    /// `send` that follows on the same socket always finds it.
    pub async fn add_upload(&self, id: String, a: Attachment) {
        let _ = self.cmds.send(Cmd::Upload { id, a }).await;
    }

    /// The session's current folder: the latest usage snapshot's `cwd`.
    pub async fn folder(&self) -> Option<String> {
        let (reply, rx) = oneshot::channel();
        self.cmds.send(Cmd::Folder { reply }).await.ok()?;
        rx.await.ok().flatten()
    }

    /// Asks a side question; its answer goes only to the caller.
    pub async fn aside(&self, id: String, text: String) -> Result<mpsc::Receiver<AsideChunk>, String> {
        let (reply, rx) = oneshot::channel();
        self.cmds.send(Cmd::Aside { id, text, reply }).await.map_err(|_| "session ended")?;
        rx.await.unwrap_or_else(|_| Err("session ended".into()))
    }

    pub async fn aside_cancel(&self, id: String) {
        let _ = self.cmds.send(Cmd::AsideCancel { id }).await;
    }

    /// Sends `text` to the session's subagent `id`: only this hub types into the session.
    pub async fn to_agent(&self, id: &str, text: &str) -> Result<Mail, String> {
        let (reply, rx) = oneshot::channel();
        self.cmds.send(Cmd::ToAgent { id: id.into(), text: text.into(), reply }).await.map_err(|_| "session ended")?;
        rx.await.unwrap_or_else(|_| Err("session ended".into()))
    }

    /// Shows `text` as a line of the tool's side. It is no reply: no turn begins or ends with it.
    // shortcut: only this hub knows it, so an agent restart or `/clear` loses it; write it down if that shows.
    pub async fn say(&self, text: String) {
        let _ = self.cmds.send(Cmd::Say { text }).await;
    }

    /// `None` until the history was read (again after a `Reset`), and once the session ended.
    pub fn now(&self) -> Option<Now> {
        self.now.borrow().clone()
    }

    pub fn agents(&self) -> Arc<Agents> {
        self.agents.borrow().clone()
    }

    /// Waits until the history was read; false when the session ended before.
    pub async fn ready(&self) -> bool {
        self.now.clone().wait_for(Option::is_some).await.is_ok()
    }

    /// Counts the clones of this handle without being one.
    pub fn handles(&self) -> impl Fn() -> usize + Send + Sync + 'static {
        let cmds = self.cmds.downgrade();
        move || cmds.strong_count()
    }

    pub fn is_closed(&self) -> bool {
        self.cmds.is_closed()
    }
}

/// One for a hub. Its first `BOOT` characters are the same as long as this agent runs, so a page can tell when a hub's
/// memory of its messages is gone with the agent.
fn hub_epoch() -> String {
    static AGENT: LazyLock<String> = LazyLock::new(|| new_epoch()[..BOOT].to_string());
    format!("{}{}", *AGENT, new_epoch())
}
/// As `restarted` in `store.js` compares.
const BOOT: usize = 8;

pub(crate) fn new_epoch() -> String {
    let mut b = [0u8; 8];
    getrandom::fill(&mut b).expect("the OS CSPRNG must be available");
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn frame(v: Value) -> Frame {
    Frame::from(v.to_string())
}

fn ack(cid: &str, status: &str, error: Option<&str>) -> Value {
    let mut a = json!({"t":"ack","cid":cid,"status":status});
    if let Some(e) = error {
        a["error"] = json!(e);
    }
    a
}

/// The `rewound` reply: the `Ok` object's fields on success, `error` otherwise.
fn rewound(uuid: Value, r: Result<Value, String>) -> Value {
    let mut v = json!({"t":"rewound","uuid":uuid,"ok":r.is_ok()});
    match r {
        Ok(Value::Object(extra)) => v.as_object_mut().unwrap().extend(extra),
        Ok(_) => {}
        Err(e) => v["error"] = json!(e),
    }
    v
}

/// A prompt is a `user` event whose content is not a `tool_result` list.
pub(super) fn prompt_text(ev: &Value) -> Option<String> {
    if ev["type"] != "user" {
        return None;
    }
    match &ev["message"]["content"] {
        Value::String(s) => Some(s.clone()),
        Value::Array(blocks) if !blocks.iter().any(|b| b["type"] == "tool_result") => Some(
            blocks.iter().filter(|b| b["type"] == "text").filter_map(|b| b["text"].as_str()).collect::<Vec<_>>().join(""),
        ),
        _ => None,
    }
}

/// What a search looks in: a prompt, or the text of a reply.
pub(super) fn said(ev: &Value) -> Option<String> {
    if ev["type"] != "assistant" {
        return prompt_text(ev);
    }
    let texts: Vec<&str> = ev["message"]["content"].as_array()?.iter().filter(|b| b["type"] == "text").filter_map(|b| b["text"].as_str()).collect();
    (!texts.is_empty()).then(|| texts.join("\n"))
}

/// Text as a search compares it, so that what reads the same matches: no bold
/// or code marks, one space for any white space, lower case. `fold` in
/// public/chat/find.js is its twin.
pub(super) fn fold(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars().filter(|c| !matches!(c, '*' | '`')) {
        if !c.is_whitespace() {
            out.extend(c.to_lowercase());
        } else if !out.ends_with(' ') {
            out.push(' ');
        }
    }
    out
}

pub(super) fn says(ev: &Value, folded: &str) -> bool {
    said(ev).is_some_and(|t| fold(&t).contains(folded))
}

/// Why a source's numbers cannot be used: a transcript cut or replaced since.
pub(super) const SHORT: &str = "the source came up short";

fn is_todo(ev: &Value) -> bool {
    ev["type"] == "cdash" && ev["subtype"] == "todo"
}

fn is_retract(ev: &Value) -> bool {
    ev["type"] == "cdash" && ev["subtype"] == "retract"
}

/// Where the cut event `cut` leaves `log`, the part of a log still in memory
/// after `base` events left it: the length to keep, or `None` when it removes
/// nothing or its anchor is not there (then nothing is removed, so chat never
/// hides what the tool continues from). A `null` anchor is the log's start,
/// which is not there once `base > 0`. The hub and Claude's `history` replay
/// both place cuts here, so their positions agree.
pub(crate) fn place_cut<'a, I>(log: I, base: usize, cut: &Value) -> Option<usize>
where
    I: IntoIterator<Item = &'a Value>,
    I::IntoIter: DoubleEndedIterator + ExactSizeIterator,
{
    let mut log = log.into_iter();
    let len = log.len();
    let keep = match &cut["after"] {
        Value::Null if base == 0 => 0,
        // A retract's uuid names the prompt it withdraws, not itself.
        Value::String(u) => 1 + log.rposition(|e| e["uuid"] == u.as_str() && !is_retract(e))?,
        _ => return None,
    };
    (keep < len).then_some(keep)
}

/// Whether an event that says `shown` shows the message `sent`. Claude's are read through `clean`, the others' come as
/// they were typed. Claude records a tab as four spaces, so any white space counts as the same. One that never matched
/// would be taken for undelivered. `same` in public/chat/store.js is its twin.
pub(super) fn same(sent: &str, shown: &str) -> bool {
    let equal = |a: &str, b: &str| a.split_whitespace().eq(b.split_whitespace());
    let sent = clean(sent).0;
    equal(&sent, shown) || equal(&sent, &clean(shown).0)
}

/// A message handed to the engine and not yet answered.
struct Pending {
    cid: String,
    text: String,
    at: Instant,
    /// The event that showed it, once one did.
    uuid: Option<String>,
    /// Already in the tool's hands: never times out, never blocks the queue.
    exempt: bool,
}

/// A message to a subagent in its own chat's hub, until an event shows it.
#[derive(Serialize)]
struct Letter {
    cid: String,
    text: String,
    /// `sent`: typed in, not read yet. `passing`, then `passed`: through the main session. Or `refused`.
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    /// When it was sent, or refused.
    #[serde(skip)]
    at: Instant,
    /// The `src` of the event that will show it; empty for one refused at once, which can have gone either way.
    #[serde(skip)]
    src: &'static str,
}

impl Letter {
    /// One without an answer is not: nothing more may ever come of it.
    fn under_way(&self) -> bool {
        ["sent", "passing"].contains(&self.status) && self.error.is_none()
    }
    fn refused(&self) -> bool {
        self.status == "refused"
    }
    fn shown_by(&self, ev: &Value) -> bool {
        if self.src.is_empty() { ["steer", "passed"].iter().any(|src| ev["src"] == *src) } else { ev["src"] == self.src }
    }
    fn refuse(&mut self, error: &str) {
        (self.status, self.error, self.at) = ("refused", Some(error.into()), Instant::now());
    }
}

/// A request to the main session to pass a message on, in its hub.
struct Passing {
    agent: String,
    prompt: String,
    at: Instant,
    /// The main session has read it. What it told the subagent before was something else.
    seen: bool,
    /// The title of another subagent that it told something since, with no other request open.
    other: Option<String>,
    reply: oneshot::Sender<Result<(), String>>,
}

struct Actor<E> {
    tool: &'static str,
    engine: E,
    log: Arc<LogBuffer>,
    name: String,
    out: broadcast::Sender<Frame>,
    epoch: String,
    /// Positions `base + 1..=head`, at most `WINDOW` of them.
    log_events: VecDeque<Value>,
    base: usize,
    /// Events the hub appended itself, by position: the engine never numbered
    /// them, so an engine number is a position less the extras before it.
    extra: Vec<(usize, Value)>,
    pending: Vec<Pending>,
    queue: Queue,
    /// Finished uploads by id, for the sends that name them.
    // ponytail: one entry per upload for the hub's life; prune on send or on the sweep if it grows.
    uploads: HashMap<String, Attachment>,
    working: bool,
    waiting: bool,
    waiting_for: Option<String>,
    asks: Vec<Value>,
    settings: Value,
    usage: Value,
    tasks: Vec<Value>,
    /// The latest `todo` event's position and items: the pinned checklist,
    /// kept here so it outlives the backlog.
    todo: Option<(usize, Value)>,
    hooks: bool,
    ended: bool,
    unreadable: bool,
    /// Clients are answered: the history was read, or the hub said something itself before it was.
    ready: bool,
    /// The last turn ended on its own, so the next held message may go.
    turn_ok: bool,
    stopped_at: Option<Instant>,
    /// When the engine last reported a record event.
    last_ev: Instant,
    waiters: Vec<(Option<u64>, Option<String>, oneshot::Sender<Subscription>)>,
    last_state: String,
    notes: Option<Sink>,
    /// Past the replayed history: only live events reach clients or notify.
    live: bool,
    /// The newest record event came live, not from the replayed history.
    heard: bool,
    reader: TurnReader,
    /// When the tool last stopped running.
    idle_since: Option<Instant>,
    /// A card is open or the tool waits: when its `ASK_AFTER` started, and since when the user is needed in epoch ms.
    spell: Option<(Instant, f64)>,
    /// This spell notified already.
    asked: bool,
    /// When a turn failed that has no end yet: Claude mostly writes none, and sometimes goes on by itself.
    failed: Option<Instant>,
    now: watch::Sender<Option<Now>>,
    agents: watch::Sender<Arc<Agents>>,
    /// Whom each message in `Agents::passed` is for, oldest first.
    passed_to: VecDeque<String>,
    /// Attached clients the engine was last told about.
    watchers: usize,
    /// What a subagent's chat shows of it; `null` in a session's.
    sub: Value,
    /// The messages to this subagent, oldest first.
    mail: Vec<Letter>,
    /// The open requests to pass something on, oldest first.
    passing: Vec<Passing>,
    own: mpsc::WeakSender<Cmd>,
    /// This hub's own handle while a message to the subagent is under way or a refused one was not seen: without one it
    /// closes when nobody looks.
    kept_open: Option<mpsc::Sender<Cmd>>,
}

impl<E: Engine> Actor<E> {
    fn note(&self, kind: NoteKind) {
        if let (true, Some(s)) = (self.live, &self.notes) {
            s.note(&self.name, kind);
        }
    }

    async fn run(mut self, mut events: mpsc::Receiver<EngineMsg>, mut cmds: mpsc::Receiver<Cmd>) {
        let mut tick = tokio::time::interval(TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                msg = events.recv() => match msg {
                    Some(m) => self.engine_msg(m).await,
                    None => {
                        self.end();
                        return;
                    }
                },
                cmd = cmds.recv() => match cmd {
                    Some(Cmd::Subscribe { after, epoch, reply }) => {
                        if self.ready {
                            let sub = self.subscription(after, epoch);
                            self.watch().await;
                            let _ = reply.send(sub);
                        } else {
                            self.waiters.push((after, epoch, reply));
                        }
                    }
                    Some(Cmd::Client { frame, reply }) => {
                        let r = self.client(frame).await;
                        let _ = reply.send(r);
                    }
                    Some(Cmd::Upload { id, a }) => {
                        self.uploads.insert(id, a);
                    }
                    Some(Cmd::Folder { reply }) => {
                        let _ = reply.send(self.usage["cwd"].as_str().map(String::from));
                    }
                    Some(Cmd::Aside { id, text, reply }) => {
                        let _ = reply.send(self.aside(&id, &text).await);
                    }
                    Some(Cmd::AsideCancel { id }) => self.engine.aside_cancel(&id).await,
                    Some(Cmd::ToAgent { id, text, reply }) => {
                        let _ = reply.send(self.send_to_agent(id, &text).await);
                    }
                    Some(Cmd::Say { text }) => {
                        self.append_own(json!({"type":"assistant","own":true,"message":{"role":"assistant","content":[{"type":"text","text":text}]}}));
                        // A tool that never got ready has no history to wait for.
                        self.admit();
                    }
                    // Every handle was dropped; nobody can reach this hub.
                    None => return,
                },
                _ = tick.tick() => {
                    // What came in while the hub was busy counts before the tick gives anything up. No more than that:
                    // a tool that never pauses must not keep the clients waiting.
                    for _ in 0..events.len() {
                        if let Ok(m) = events.try_recv() {
                            self.engine_msg(m).await;
                        }
                    }
                    self.tick().await
                }
            }
            self.release().await;
            self.tidy_mail();
            self.publish_state();
            self.publish_now();
        }
    }

    fn broadcast(&self, v: Value) {
        let _ = self.out.send(frame(v));
    }

    /// Tells the pages what became of a message; one without a `cid` is a request to pass something on, no page's.
    fn tell(&self, cid: &str, status: &str, error: Option<&str>) {
        if !cid.is_empty() {
            self.broadcast(ack(cid, status, error));
        }
    }

    fn state(&self) -> Value {
        let held: Vec<Value> = self
            .queue
            .list()
            .iter()
            .map(|h| {
                let files: Vec<Value> = h
                    .files
                    .iter()
                    .filter_map(|id| self.uploads.get(id).map(|a| json!({"id":id,"name":a.name,"kind":a.kind,"size":a.size,"mime":a.mime})))
                    .collect();
                json!({"id":h.id,"cid":h.cid,"text":h.text,"files":files})
            })
            .collect();
        let agents = self.agents.borrow();
        let waits: Vec<&Value> = agents.waits.iter().chain(&agents.stopped).collect();
        let mut sub = self.sub.clone();
        if sub.is_object() {
            sub["mail"] = json!(self.mail);
        }
        json!({"t":"state","working":self.working,"waiting":self.waiting,"waiting_for":self.waiting_for,"asks":self.asks,"settings":self.settings,"usage":self.usage,"tasks":self.tasks,"agents":agents.can,"waits":waits,"sub":sub,"todo":self.todo.as_ref().map(|(_, v)| v),"hooks":self.hooks,"ended":self.ended,"unreadable":self.unreadable,"held":held})
    }

    fn publish_state(&mut self) {
        let s = self.state().to_string();
        if s != self.last_state {
            let _ = self.out.send(Frame::from(s.as_str()));
            self.last_state = s;
        }
    }

    /// The tool waits for the user; a menu they opened themselves does not count.
    fn waits(&self) -> bool {
        self.waiting && self.waiting_for.as_deref() != Some("dialog open")
    }

    fn running(&self) -> bool {
        self.working || self.waits()
    }

    fn blocked(&self) -> Option<Blocked> {
        let (at, since) = self.spell?;
        let (need, text) = match self.asks.first() {
            Some(a) if a["kind"] == "plan" => (Need::Plan, "The plan is ready for you to approve."),
            Some(a) => (Need::Question, a["questions"][0]["question"].as_str().unwrap_or_default()),
            None if at.elapsed() >= ASK_AFTER => (Need::Terminal, "Waiting for you in Terminal."),
            None => return None,
        };
        Some(Blocked { need, text: text.into(), since })
    }

    /// Publishes what is going on, and tells the session list when that changed.
    fn publish_now(&self) {
        if self.agents.borrow().asking != self.waits() {
            self.know(|a| a.asking = self.waits());
        }
        let now = (self.live && !self.ended).then(|| Now {
            // Claude says idle before the turn's end is in its transcript.
            busy: self.running() || (self.reader.open() && self.idle_since.is_some_and(|t| t.elapsed() < TURN_END_GRACE)),
            blocked: self.blocked(),
            turn: self.reader.turn.clone(),
            background: !self.tasks.is_empty(),
            subagent: self.tasks.iter().any(|t| t["kind"] == "agent" && t["waits"] != true),
        });
        let changed = self.now.send_if_modified(|old| {
            let changed = *old != now;
            *old = now;
            changed
        });
        if let (true, Some(s)) = (changed, &self.notes) {
            // Not when the chat ends: that its run failed stays true.
            if !self.ended && self.reader.open() && self.blocked().is_none() {
                s.ctx.schedules.kept.forget(&self.name);
            }
            s.ctx.changed();
        }
    }

    fn head(&self) -> usize {
        self.base + self.log_events.len()
    }

    fn ev_frame(&self, seq: usize) -> Value {
        json!({"t":"ev","seq":seq,"ev":self.log_events[seq - self.base - 1]})
    }

    /// Built inside the actor, so nothing is missed or repeated between the
    /// backlog and the live stream.
    fn subscription(&self, after: Option<u64>, epoch: Option<String>) -> Subscription {
        Subscription { live: self.out.subscribe(), backlog: self.backlog(after, epoch) }
    }

    /// `hello`, the events a client lacks, then `state`.
    fn backlog(&self, after: Option<u64>, epoch: Option<String>) -> Vec<Frame> {
        let head = self.head();
        // A position older than the window starts over, as a new conversation would.
        let reset = epoch.as_deref() != Some(self.epoch.as_str()) || after.is_some_and(|a| (a as usize) < self.base);
        let first = match (reset, after) {
            (false, Some(a)) => (a as usize).min(head) + 1,
            _ => head.saturating_sub(BACKLOG) + 1,
        };
        let mut backlog = vec![frame(json!({
            "t":"hello","epoch":self.epoch,"tool":self.tool,"first":first,"head":head,"reset":reset,"find":true
        }))];
        backlog.extend((first..=head).map(|seq| frame(self.ev_frame(seq))));
        backlog.push(frame(self.state()));
        backlog
    }

    /// Keeps the first `len` events in memory and reloads every client.
    /// Pending messages and the queue stay.
    fn cut_to(&mut self, len: usize) {
        if len >= self.log_events.len() {
            return;
        }
        self.log_events.truncate(len);
        let head = self.head();
        self.extra.retain(|(p, _)| *p <= head);
        self.reader = TurnReader::default();
        for (i, ev) in self.log_events.iter().enumerate() {
            if !self.extra.iter().any(|(p, _)| *p == self.base + i + 1) {
                self.reader.feed(ev, None);
            }
        }
        if self.todo.as_ref().is_some_and(|(p, _)| *p > head) {
            // ponytail: a checklist older than the window is not found again; keep a list per position if that shows.
            self.todo = self.log_events.iter().rposition(is_todo).map(|i| (self.base + i + 1, self.log_events[i]["items"].clone()));
        }
        if self.live {
            self.reload();
        }
    }

    /// Every attached client loads the conversation as a new one would.
    fn reload(&mut self) {
        self.epoch = hub_epoch();
        if self.out.receiver_count() == 0 {
            return;
        }
        for f in self.backlog(None, None) {
            let _ = self.out.send(f);
        }
    }

    fn append(&mut self, ev: Value) {
        self.log_events.push_back(ev);
        let seq = self.head();
        if self.live {
            self.broadcast(self.ev_frame(seq));
        }
        if self.log_events.len() > WINDOW {
            self.log_events.pop_front();
            self.base += 1;
        }
    }

    /// An event of the hub's own, which the engine never numbered and `reader` never sees.
    fn append_own(&mut self, ev: Value) {
        self.extra.push((self.head() + 1, ev.clone()));
        self.append(ev);
    }

    /// Answers who waits for the history, and until a `Reset` everybody at once.
    fn admit(&mut self) {
        self.ready = true;
        for (after, epoch, reply) in std::mem::take(&mut self.waiters) {
            let _ = reply.send(self.subscription(after, epoch));
        }
    }

    async fn engine_msg(&mut self, m: EngineMsg) {
        match m {
            EngineMsg::Ev(ev) => {
                self.last_ev = Instant::now();
                self.event(ev)
            }
            EngineMsg::Delta { id, text } => self.broadcast(json!({"t":"delta","id":id,"text":text})),
            EngineMsg::Status { working, waiting, waiting_for } => {
                let ran = self.running();
                self.working = working;
                self.waiting = waiting;
                self.waiting_for = waiting_for;
                self.note_idle(ran);
            }
            EngineMsg::Asks(asks) => {
                if asks.iter().any(|a| !self.asks.iter().any(|open| open["id"] == a["id"])) {
                    // A card that was not open yet is a spell of its own, also beside an older one.
                    (self.spell, self.asked) = (None, false);
                } else if let (true, false, Some((at, _))) = (asks.is_empty(), self.asks.is_empty(), &mut self.spell) {
                    // Just answered: the tool's status lags, so its wait is no prompt in Terminal yet.
                    *at = Instant::now();
                }
                self.asks = asks;
            }
            EngineMsg::Settings(v) => self.settings = v,
            EngineMsg::Usage(v) => self.usage = v,
            EngineMsg::Tasks(t) => {
                self.know(|a| a.running = t.iter().filter(|t| t["kind"] == "agent").cloned().collect());
                self.tasks = t;
            }
            EngineMsg::Waits(w) => self.know(|a| (a.stopped, a.waits) = w.into_iter().partition(|w| w["stopped"] == true)),
            EngineMsg::Agents(can) => self.know(|a| a.can = can),
            EngineMsg::Sub(v) => {
                let ran = std::mem::replace(&mut self.working, v["running"] == true);
                self.note_idle(ran);
                self.sub = v;
            }
            EngineMsg::Mail { cid, result } => {
                if let Some(m) = self.mail.iter_mut().find(|m| m.cid == cid) {
                    match result {
                        Ok(()) => m.status = "passed",
                        Err(e) => m.refuse(&e),
                    }
                }
            }
            EngineMsg::Ready => {
                if !std::mem::replace(&mut self.live, true) {
                    self.reload();
                }
                // Codex and OpenCode replay a conversation without its turn ends.
                if self.tool != "claude" && !self.running() {
                    self.reader.feed(&json!({"type":"result","subtype":"success"}), None);
                }
                self.admit();
            }
            EngineMsg::Reset => {
                (self.live, self.ready) = (false, false);
                self.failed = None;
                self.reader = TurnReader::default();
                self.epoch = hub_epoch();
                self.log_events.clear();
                self.base = 0;
                self.extra.clear();
                (self.usage, self.tasks, self.todo) = (Value::Null, Vec::new(), None);
                self.passed_to.clear();
                self.know(|a| *a = Agents { can: a.can, asking: a.asking, ..Agents::default() });
                self.broadcast(json!({"t":"reset","epoch":self.epoch}));
                // As CONFIRM_AFTER would have: what no event showed (and the tool never accepted).
                for p in std::mem::take(&mut self.pending) {
                    if !p.exempt && p.uuid.is_none() {
                        self.tell(&p.cid, "unconfirmed", None);
                    }
                }
                self.settle_passing(|_| true, Err(NOT_PASSED));
            }
            EngineMsg::Unreadable => self.unreadable = true,
            EngineMsg::Ended => self.end(),
        }
        if self.asks.is_empty() && !self.waits() {
            (self.spell, self.asked) = (None, false);
        } else if self.spell.is_none() {
            // Without a live event yet it was open before the agent started: since the history's last event.
            let since = self.reader.last().filter(|_| !self.heard).unwrap_or_else(now_ms);
            self.spell = Some((Instant::now(), since));
        }
    }

    /// Notes when the tool stopped running; `ran`: it did before the change just made.
    fn note_idle(&mut self, ran: bool) {
        if ran && !self.running() {
            self.idle_since = Some(Instant::now());
        }
    }

    /// What was given to the tool up to this moment is not taken up any more: nothing runs, and nothing was recorded for
    /// a while.
    fn given_up(&self) -> Option<Instant> {
        let quiet = self.idle_since.map_or(self.last_ev, |t| t.max(self.last_ev));
        (!self.running() && quiet.elapsed() >= CONFIRM_AFTER).then(|| Instant::now() - CONFIRM_AFTER)
    }

    /// Answers the open requests that `which` picks.
    fn settle_passing(&mut self, which: impl Fn(&Passing) -> bool, result: Result<(), &str>) {
        for p in self.passing.extract_if(.., |p| which(p)) {
            let _ = p.reply.send(match (p.other, result) {
                (Some(title), Err(NOT_PASSED)) => Err(format!("The main session passed it to another agent: {title}")),
                _ => result.map_err(String::from),
            });
        }
    }

    /// Keeps a message to the subagent. Sent again, it takes the place of the one that was refused.
    fn post(&mut self, cid: &str, text: &str, status: &'static str, error: Option<String>, src: &'static str) {
        self.mail.retain(|m| !m.refused() || m.text != text);
        self.mail.push(Letter { cid: cid.into(), text: text.into(), status, error, at: Instant::now(), src });
    }

    /// Forgets the oldest settled messages to the subagent, and keeps this hub open for the others.
    fn tidy_mail(&mut self) {
        while self.mail.len() > MAIL_MAX {
            let Some(settled) = self.mail.iter().position(|m| !m.under_way()) else { break };
            self.mail.remove(settled);
        }
        let keeps = |m: &Letter| m.under_way() || m.error.is_some() && m.at.elapsed() < UNSEEN;
        self.kept_open = if self.mail.iter().any(keeps) { self.own.upgrade() } else { None };
    }

    /// Changes what `Hub::agents` answers.
    fn know(&self, change: impl FnOnce(&mut Agents)) {
        self.agents.send_modify(|a| change(Arc::make_mut(a)));
    }

    /// The main session was asked to pass `text` on to the subagent `id`.
    fn passed(&mut self, id: String, text: String) {
        self.passed_to.push_back(id.clone());
        let oldest = if self.passed_to.len() > MAX_AGENTS { self.passed_to.pop_front() } else { None };
        self.know(|a| {
            a.passed.entry(id).or_default().push(text);
            if let Some(texts) = oldest.as_ref().and_then(|id| a.passed.get_mut(id)) {
                texts.remove(0);
            }
            a.passed.retain(|_, texts| !texts.is_empty());
        });
    }

    fn event(&mut self, mut ev: Value) {
        if is_agent(&ev) {
            if let (Some(id), true) = (ev["agent"].as_str(), ev["state"] == "ended") {
                let at = ev["ts"].as_str().unwrap_or_default().to_string();
                self.know(|a| {
                    a.ended.insert(id.to_string(), at);
                    if a.ended.len() > MAX_AGENTS {
                        let oldest = a.ended.iter().min_by_key(|(_, at)| *at).map(|(id, _)| id.clone());
                        oldest.and_then(|id| a.ended.remove(&id));
                    }
                });
            }
            if ev["state"] == "told" {
                // Only Codex's have a title. Its model can mix its subagents up; Claude's goes by the id in the request.
                // Not settled before the turn ends: the right one can still follow.
                if let ([p], Some(title)) = (&mut self.passing[..], ev["title"].as_str()) {
                    if p.seen && ev["agent"] != p.agent.as_str() {
                        p.other = Some(title.into());
                    }
                }
                // Also when it was reworded: Send again would deliver it twice. Two that were read together both count,
                // even if only one was sent. Which one cannot be told, and a message that is missing does less harm
                // than one that arrives twice.
                self.settle_passing(|p| p.seen && ev["agent"] == p.agent.as_str(), Ok(()));
            }
            // The rest is about turns, and this is part of none.
            return self.append(ev);
        }
        self.reader.feed(&ev, self.live.then(now_ms));
        self.heard = self.live;
        if ["user", "assistant", "result"].iter().any(|t| ev["type"] == *t) {
            self.failed = (self.live && ev["failed"] == true).then(Instant::now);
        }
        if is_cut(&ev) {
            if let Some(len) = place_cut(&self.log_events, self.base, &ev) {
                self.cut_to(len);
            }
            return;
        }
        if is_todo(&ev) {
            self.todo = Some((self.head() + 1, ev["items"].clone()));
        }
        if let Some(text) = prompt_text(&ev) {
            if let Some(p) = self.pending.iter_mut().find(|p| p.uuid.is_none() && same(&p.text, &text)) {
                if !p.cid.is_empty() {
                    ev["cid"] = json!(p.cid);
                }
                p.uuid = Some(ev["uuid"].as_str().unwrap_or_default().to_string());
            }
            if let Some(p) = self.passing.iter_mut().find(|p| !p.seen && same(&p.prompt, &text)) {
                p.seen = true;
            }
            // One without an answer only if no other waits for this event, and a refused one last of all. Then it was read
            // after all, and Send again would deliver it twice.
            let shown = self.mail.iter().enumerate().filter(|(_, m)| m.shown_by(&ev) && same(&m.text, &text));
            if let Some((i, _)) = shown.min_by_key(|(_, m)| (m.refused(), m.error.is_some())) {
                ev["cid"] = json!(self.mail.remove(i).cid);
            }
            self.turn_ok = false;
            if let Some((id, text)) = passed_on(&text) {
                self.passed(id, text);
            }
        } else if ev["type"] == "assistant" || ev["type"] == "user" || ev["type"] == "result" {
            // A finished turn also settles what the tool itself confirmed.
            let done = ev["type"] == "result";
            self.pending.retain(|p| p.uuid.is_none() && !(done && p.exempt));
            if done {
                // One not read yet gets a turn of its own.
                self.settle_passing(|p| p.seen, Err(NOT_PASSED));
                if ev["subtype"] == "interrupted" {
                    self.queue.stop_all();
                } else {
                    self.turn_ok = true;
                }
                match ev["subtype"].as_str() {
                    // A held message about to leave on its own is not the end, and an open card still waits.
                    Some("success") if self.asks.is_empty() && !self.queue.list().first().is_some_and(|h| h.auto) => {
                        self.note(if self.reader.turn.question.is_some() { NoteKind::Ask } else { NoteKind::Done })
                    }
                    Some("error_during_execution") => self.note(NoteKind::Error),
                    _ => {}
                }
            }
        } else if ev["type"] == "cdash" && ev["subtype"] == "unread" {
            let text = ev["text"].as_str().unwrap_or_default();
            if let Some(m) = self.mail.iter_mut().find(|m| m.status == "sent" && same(&m.text, text)) {
                m.refuse(UNREAD);
            }
        } else if ev["type"] == "cdash" && ev["subtype"] == "queued" {
            // In the tool's own queue now: out of our hands, so it must not
            // time out or block the next held message.
            let text = ev["text"].as_str().unwrap_or_default();
            if let Some(p) = self.pending.iter_mut().find(|p| p.uuid.is_none() && !p.exempt && same(&p.text, text)) {
                p.exempt = true;
                if !p.cid.is_empty() {
                    ev["cid"] = json!(p.cid);
                }
            }
        }
        self.append(ev);
    }

    async fn client(&mut self, f: ClientFrame) -> Option<Frame> {
        match f {
            ClientFrame::Send { cid, text, files } => Some(frame(self.send(cid, &text, files).await)),
            ClientFrame::Upload { .. } => None,
            ClientFrame::Stop => {
                if self.working || !self.pending.is_empty() {
                    if let Err(e) = self.engine.stop().await {
                        self.log.push(format!("chat stop failed {}: {e}", self.name));
                        return Some(frame(json!({"t":"stop","error":e})));
                    }
                    self.stopped_at = Some(Instant::now());
                }
                // Only now: after a Stop that failed, held messages still leave by themselves.
                self.queue.stop_all();
                None
            }
            ClientFrame::Held { op: HeldOp::Remove, id } => self.queue.take(&id).map(|h| frame(json!({"t":"removed","id":h.id}))),
            ClientFrame::Held { op: HeldOp::Now, id } => {
                if let Some(e) = self.refusal() {
                    // Kept in the queue: Enter into a dialog would answer it.
                    if let Some(h) = self.queue.list().iter().find(|h| h.id == id) {
                        self.broadcast(ack(&h.cid, "refused", Some(e)));
                    }
                } else if let Some(h) = self.queue.take(&id) {
                    let steer = self.working;
                    let a = self.deliver(&h.cid, &h.text, &h.files, steer).await;
                    self.broadcast(a);
                }
                None
            }
            ClientFrame::Page { before, limit } => Some(frame(self.page(before, limit).await)),
            ClientFrame::Find { id, text, before } => Some(frame(self.find(&id, &text, before).await)),
            // The socket pump consumes focus frames itself.
            ClientFrame::Focus { .. } => None,
            ClientFrame::Answer { id, choice, text, answers } => {
                let a = Answer { choice, text, answers };
                let r = match self.asks.iter().find(|k| k["id"] == id.as_str()) {
                    None => Err("already answered".to_string()),
                    Some(ask) => match check_answer(ask, &a) {
                        Ok(()) => self.engine.answer(&id, &a).await,
                        Err(e) => Err(e.to_string()),
                    },
                };
                self.log.push(format!("chat answer {}", self.name));
                let mut v = json!({"t":"answered","id":id,"ok":r.is_ok()});
                if let Err(e) = r {
                    v["error"] = json!(e);
                }
                Some(frame(v))
            }
            ClientFrame::Set { what, value } => {
                // Claude's picker types `/model x` into the box: same rule as a send.
                // Codex and OpenCode change settings over their API, mid-turn too.
                let r = match self.rewind_refusal().filter(|_| self.tool == "claude") {
                    Some(e) => Err(e.to_string()),
                    None => self.engine.set(&what, &value).await,
                };
                self.log.push(format!("chat set {} {what:?}", self.name));
                let mut v = json!({"t":"set","ok":r.is_ok()});
                if let Err(e) = r {
                    v["error"] = json!(e);
                }
                Some(frame(v))
            }
            ClientFrame::Menu => {
                let m = self.engine.menu().await;
                let list = |k: &str| m.get(k).cloned().unwrap_or_else(|| json!([]));
                Some(frame(json!({"t":"menu","commands":list("commands"),"models":list("models"),"efforts":list("efforts"),"agents":list("agents")})))
            }
            ClientFrame::Rewind { uuid, files } => Some(frame(self.rewind(uuid, files).await)),
            ClientFrame::RewindUndo => {
                let r = match self.rewind_refusal() {
                    Some(e) => Err(e.to_string()),
                    None => self.engine.rewind_undo().await,
                };
                match &r {
                    Ok(()) => self.log.push(format!("chat rewind undo {}", self.name)),
                    Err(e) => self.log.push(format!("chat rewind undo failed {}: {e}", self.name)),
                }
                Some(frame(rewound(Value::Null, r.map(|()| json!({})))))
            }
            ClientFrame::Aside { .. } | ClientFrame::AsideCancel { .. } => None,
            ClientFrame::Forget { cid } => {
                self.mail.retain(|m| m.cid != cid || m.under_way());
                None
            }
        }
    }

    /// Refused for the same reasons as the main chat's own messages, and as "Send now" never held.
    async fn send_to_agent(&mut self, id: String, text: &str) -> Result<Mail, String> {
        // Never while a Stop settles, even with no prompt open: it could stop what is typed now as well.
        if let Some(e) = self.refusal().or(self.stopped_at.map(|_| STOPPING)) {
            return Err(e.into());
        }
        let prompt = match self.engine.to_agent(&id, text).await? {
            ToAgent::PassOn(prompt) => prompt,
            // Codex was only asked what its model calls the subagent.
            ToAgent::Unsure if self.tool == "codex" => return Err(NO_ANSWER.into()),
            taken => {
                self.log.push(format!("chat send {} to {id}", self.name));
                return Ok(if taken == ToAgent::Unsure { Mail::Unsure } else { Mail::Typed });
            }
        };
        let sent = self.deliver("", &prompt, &[], self.working).await;
        if let Some(e) = sent["error"].as_str().filter(|_| sent["unknown"] != true) {
            return Err(e.into());
        }
        let (reply, outcome) = oneshot::channel();
        self.passing.push(Passing { agent: id, prompt, at: Instant::now(), seen: false, other: None, reply });
        Ok(Mail::Passing(outcome))
    }

    /// A side question reaches the engine and nothing else: no log, no queue.
    async fn aside(&self, id: &str, text: &str) -> Result<mpsc::Receiver<AsideChunk>, String> {
        let text = sanitize(text)?;
        if self.ended {
            return Err("session ended".into());
        }
        let r = self.engine.aside(id, &text).await;
        match &r {
            Ok(_) => self.log.push(format!("chat aside {}", self.name)),
            Err(e) => self.log.push(format!("chat aside failed {}: {e}", self.name)),
        }
        r
    }

    /// Why the conversation may not be rewound now: only an idle session that
    /// waits for nothing is, so no key lands in a turn or a dialog. A prompt
    /// just typed counts as a turn: the engine's `working` lags it.
    fn rewind_refusal(&self) -> Option<&'static str> {
        use super::picker::BUSY;
        if self.working {
            Some(BUSY)
        } else if let Some(e) = self.refusal() {
            Some(e)
        } else {
            self.pending.iter().any(|p| !p.exempt).then_some(BUSY)
        }
    }

    /// Runs inside the actor, so no paste, release or other key interleaves.
    async fn rewind(&mut self, uuid: String, files: bool) -> Value {
        if let Some(e) = self.rewind_refusal() {
            return rewound(json!(uuid), Err(e.into()));
        }
        // A prompt older than the window is not found: it is not in memory to cut.
        let Some(i) = self.log_events.iter().rposition(|e| e["uuid"] == uuid.as_str() && prompt_text(e).is_some()) else {
            return rewound(json!(uuid), Err("not in this conversation".into()));
        };
        let target = &self.log_events[i];
        if target["src"] == "steer" {
            return rewound(json!(uuid), Err("this prompt cannot be rewound".into()));
        }
        let attachments = target["files"].as_array().map_or(0, Vec::len);
        // A uuid-less row just before it announced this prompt (a `cdash/queued`) or says that a subagent `ended`.
        // The cut in the record takes both along.
        // ponytail: a queued row further back (the turn it waited on wrote more)
        // stays and shows as "waiting" again. Dropping it from the middle would
        // shift every later position off the engine's numbering that paging and
        // Claude's history replay use; hide it in the store if that shows.
        let len = i - self.log_events.range(..i).rev().take_while(|e| !e["uuid"].is_string()).count();
        match self.engine.rewind(&uuid, files).await {
            Ok(text) => {
                self.cut_to(len);
                self.log.push(format!("chat rewind {}", self.name));
                rewound(json!(uuid), Ok(json!({"text":text,"attachments":attachments})))
            }
            Err(e) => {
                self.log.push(format!("chat rewind failed {}: {e}", self.name));
                rewound(json!(uuid), Err(e))
            }
        }
    }

    fn resolve(&self, ids: &[String]) -> Result<Vec<Attachment>, &'static str> {
        if ids.len() > MAX_FILES {
            return Err("too many attachments");
        }
        ids.iter()
            .map(|id| self.uploads.get(id).filter(|a| a.path.exists()).cloned().ok_or("attachment expired"))
            .collect()
    }

    async fn send(&mut self, cid: String, text: &str, files: Vec<String>) -> Value {
        let text = match sanitize(text) {
            Ok(t) => t,
            // Attachments alone are a message.
            Err("empty message") if !files.is_empty() => String::new(),
            Err(e) => return ack(&cid, "refused", Some(e)),
        };
        if self.sub.is_null() {
            return self.send_or_hold(cid, text, files).await;
        }
        // Never held: a subagent reads its messages between two steps, not after its turn.
        let a = match self.refusal() {
            Some(e) => ack(&cid, "refused", Some(e)),
            None => self.deliver(&cid, &text, &files, false).await,
        };
        if let Some(e) = a["error"].as_str() {
            // The sender can have left the chat by now, and nobody would hear of it.
            self.post(&cid, &text, "refused", Some(e.into()), "");
        }
        // Listed before its ack: a page that loses the connection in between then knows that `mail` decides.
        self.tidy_mail();
        self.publish_state();
        a
    }

    async fn send_or_hold(&mut self, cid: String, text: String, files: Vec<String>) -> Value {
        if let Err(e) = self.resolve(&files) {
            return ack(&cid, "refused", Some(e));
        }
        if self.working && !self.ended && !self.unreadable && !self.waiting && !self.unready() {
            let id = self.queue.hold(cid.clone(), text, files);
            let mut a = ack(&cid, "held", None);
            a["id"] = json!(id);
            return a;
        }
        if let Some(e) = self.refusal() {
            return ack(&cid, "refused", Some(e));
        }
        self.deliver(&cid, &text, &files, false).await
    }

    /// `Say` opened the chat of a tool that never got ready, so its pane may show a login, which a message would answer.
    fn unready(&self) -> bool {
        self.ready && !self.live
    }

    /// Why nothing may be typed into the session right now, if anything.
    fn refusal(&self) -> Option<&'static str> {
        if self.ended {
            Some("session ended")
        } else if self.unreadable {
            Some("cannot read this session; use Terminal")
        } else if self.unready() {
            Some("this session is not ready; use Terminal")
        } else if self.waiting {
            Some(if self.asks.is_empty() { "answer in Terminal first" } else { "answer the card first" })
        } else if self.stopped_at.is_some() && self.pending.iter().any(|p| !p.exempt) {
            // A paste now could join a prompt Claude is handing back.
            Some(STOPPING)
        } else {
            None
        }
    }

    async fn deliver(&mut self, cid: &str, text: &str, ids: &[String], steer: bool) -> Value {
        // Resolved again: an upload may have expired while the message waited.
        let files = match self.resolve(ids) {
            Ok(f) => f,
            Err(e) => return ack(cid, "refused", Some(e)),
        };
        match self.engine.send(text, steer, cid, &files).await {
            Err(e) => {
                let mut a = ack(cid, "refused", Some(&e.why));
                if e.unknown {
                    a["unknown"] = json!(true);
                }
                a
            }
            Ok(Sent::Done) => {
                self.log.push(format!("chat send {}", self.name));
                ack(cid, "done", None)
            }
            // Its record may show it much later: no `Pending`, which would be given up on.
            Ok(taken) if !self.sub.is_null() => {
                let (status, src) = if taken == Sent::Passing { ("passing", "passed") } else { ("sent", "steer") };
                self.post(cid, text, status, (taken == Sent::Unsure).then(|| UNSURE.into()), src);
                ack(cid, "sent", None)
            }
            Ok(confirmed) => {
                self.pending.push(Pending {
                    cid: cid.to_string(),
                    text: text.to_string(),
                    at: Instant::now(),
                    uuid: None,
                    exempt: confirmed == Sent::Confirmed,
                });
                self.log.push(format!("chat send {}", self.name));
                ack(cid, "sent", None)
            }
        }
    }

    async fn release(&mut self) {
        let idle = !self.working && !self.waiting && !self.unreadable && !self.ended;
        if !idle || !self.turn_ok || !self.pending.iter().all(|p| p.exempt) {
            return;
        }
        if let Some(h) = self.queue.next_auto() {
            self.turn_ok = false;
            let a = self.deliver(&h.cid, &h.text, &h.files, false).await;
            self.broadcast(a);
        }
    }

    /// The engine's number for the position `p`, or for the next one of its own.
    fn number(&self, p: usize) -> u64 {
        (p - self.extra.iter().filter(|(q, _)| *q < p).count()) as u64
    }

    /// The position of the engine's event `n`.
    fn position(&self, n: u64) -> usize {
        self.extra.iter().fold(n as usize, |p, (q, _)| p + usize::from(*q <= p))
    }

    /// The positions below `before` of the prompts and replies that say `text`.
    // shortcut: a search past the window reads the whole source again and the chat waits for it, as for an older page; keep the text in memory or move it off the actor if it shows.
    async fn find(&self, id: &str, text: &str, before: u64) -> Value {
        let folded = fold(text);
        let text = folded.trim();
        let (mut seqs, mut ok) = (Vec::new(), true);
        if !text.is_empty() {
            let end = (before as usize).saturating_sub(1).min(self.head());
            let gone = end.min(self.base);
            let to = self.number(gone + 1) - 1;
            if to > 0 {
                let read = tokio::time::timeout(ACK_WAIT, self.engine.find(to, text)).await;
                match read.unwrap_or_else(|_| Err("no answer from the source".into())) {
                    Ok(found) => seqs.extend(found.into_iter().map(|n| self.position(n))),
                    Err(e) => {
                        ok = false;
                        self.log.push(format!("chat search failed {}: {e}", self.name));
                    }
                }
            }
            // The source has none of the hub's own.
            seqs.extend(self.extra.iter().filter(|(p, ev)| *p <= gone && says(ev, text)).map(|(p, _)| *p));
            seqs.sort_unstable();
            let taken_back: Vec<&Value> = self.log_events.iter().filter(|ev| is_retract(ev)).map(|ev| &ev["uuid"]).collect();
            let shown = |ev: &Value| ev["type"] != "user" || !taken_back.contains(&&ev["uuid"]);
            seqs.extend((self.base + 1..=end).zip(&self.log_events).filter(|(_, ev)| says(ev, text) && shown(ev)).map(|(p, _)| p));
        }
        json!({"t":"found","id":id,"seqs":seqs,"ok":ok})
    }

    // ponytail: an older page blocks this hub while the source is re-read, O(transcript) per page for Claude; move it off the actor if it shows.
    async fn page(&self, before: u64, limit: Option<usize>) -> Value {
        let end = (before as usize).saturating_sub(1).min(self.head());
        // Past the window each page reads the whole source again, which takes as long for a few events as for a full page.
        let limit = if end <= self.base { PAGE_MAX } else { limit.unwrap_or(PAGE_MAX).min(PAGE_MAX) };
        let start = end.saturating_sub(limit);
        let own = |p: usize| self.extra.iter().find(|(q, _)| *q == p).map(|(_, v)| v);
        // Positions that left memory and are the engine's: one contiguous run of its numbers.
        let gone: Vec<usize> = (start + 1..=end.min(self.base)).filter(|&p| own(p).is_none()).collect();
        let (mut source, mut ok) = (Vec::new(), true);
        if let (Some(&a), Some(&b)) = (gone.first(), gone.last()) {
            let read = tokio::time::timeout(ACK_WAIT, self.engine.history(self.number(a), self.number(b))).await;
            match read.unwrap_or_else(|_| Err("no answer from the source".into())) {
                Ok(v) if v.len() == gone.len() => source = v,
                // Short: a transcript cut or replaced since; its numbers no longer line up.
                r => {
                    ok = false;
                    let e = r.err().unwrap_or_else(|| SHORT.into());
                    self.log.push(format!("chat page failed {}: {e}", self.name));
                }
            }
        }
        let first = gone.first().map_or(0, |&p| self.number(p));
        let events: Vec<Value> = (start + 1..=end)
            .filter_map(|p| {
                let ev = if p > self.base {
                    Some(&self.log_events[p - self.base - 1])
                } else {
                    own(p).or_else(|| source.get((self.number(p) - first) as usize))
                };
                ev.map(|ev| json!({"seq":p,"ev":ev}))
            })
            .collect();
        // Without the source, asking again would loop on the same empty page.
        json!({"t":"page","events":events,"more":start > 0 && ok})
    }

    /// Tells the engine how many clients are attached, when that changed.
    async fn watch(&mut self) {
        let n = self.out.receiver_count();
        if n != self.watchers {
            self.watchers = n;
            self.engine.watchers(n).await;
        }
    }

    async fn tick(&mut self) {
        self.watch().await;
        let now = Instant::now();
        if self.live && !self.asked && self.spell.is_some_and(|(at, _)| now.duration_since(at) >= ASK_AFTER) {
            self.asked = true;
            self.note(NoteKind::Ask);
        }
        if !self.running() && self.failed.is_some_and(|at| now.duration_since(at) >= ASK_AFTER) {
            self.failed = None;
            self.note(NoteKind::Error);
        }
        let (late, keep): (Vec<Pending>, Vec<Pending>) = std::mem::take(&mut self.pending)
            .into_iter()
            .partition(|p| !p.exempt && p.uuid.is_none() && now.duration_since(p.at) > CONFIRM_AFTER);
        self.pending = keep;
        for p in late {
            self.tell(&p.cid, "unconfirmed", None);
        }
        if let Some(until) = self.given_up() {
            // Its turn ended without a word of that in the record, as after an API error, or it never arrived.
            self.settle_passing(|p| p.at <= until, Err(NOT_PASSED));
            // OpenCode keeps what it took until the subagent reads it; its bridge says `unread` when it has taken one back.
            if self.tool != "opencode" {
                self.mail.iter_mut().filter(|m| m.status == "sent" && m.at <= until).for_each(|m| m.refuse(UNREAD));
            }
        }
        let Some(at) = self.stopped_at else { return };
        let settled = now.duration_since(at) >= STOP_SETTLE || now.duration_since(at.max(self.last_ev)) >= STOP_QUIET;
        if !settled || self.working {
            if now.duration_since(at) > CONFIRM_AFTER {
                self.stopped_at = None;
            }
            return;
        }
        self.stopped_at = None;
        // Stopped before any reply: Claude put the prompt back in its input box. One typed after the Stop is not it.
        let Some(i) = self.pending.iter().rposition(|p| !p.exempt && p.at <= at) else { return };
        let p = self.pending.remove(i);
        if let Some(i) = self.passing.iter().rposition(|q| q.prompt == p.text) {
            let _ = self.passing.remove(i).reply.send(Err(NOT_PASSED.into()));
        }
        self.engine.clear_input(&p.text).await;
        if let Some(uuid) = &p.uuid {
            self.append_own(json!({"type":"cdash","subtype":"retract","uuid":uuid}));
        }
        self.tell(&p.cid, "returned", None);
    }

    fn end(&mut self) {
        if self.ended {
            return;
        }
        self.ended = true;
        self.working = false;
        if self.sub.is_object() {
            (self.sub["running"], self.sub["to"]) = (json!(false), json!("no"));
        }
        self.asks.clear();
        self.tasks.clear();
        self.know(|a| {
            a.running.clear();
            a.waits.clear();
        });
        let held: Vec<String> = self.queue.clear().into_iter().map(|h| h.cid).collect();
        let pending: Vec<String> = self.pending.drain(..).map(|p| p.cid).collect();
        for cid in held.iter().chain(&pending) {
            self.tell(cid, "refused", Some("session ended"));
        }
        self.settle_passing(|_| true, Err("session ended"));
        self.mail.iter_mut().filter(|m| m.under_way()).for_each(|m| m.refuse(if m.status == "sent" { MAYBE_READ } else { "session ended" }));
        self.publish_state();
        self.publish_now();
        if let Some(dir) = media::uploads_dir(&self.name) {
            tokio::spawn(tokio::fs::remove_dir_all(dir));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::notify::Note;
    use crate::chat::screen::NOT_HOME;
    use crate::chat::sub::pass_on;
    use crate::collect::ctx::{Ctx, FocusGuard};
    use serde_json::{json, Value};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    #[derive(Clone)]
    struct FakeEngine {
        calls: Arc<Mutex<Vec<String>>>,
        /// What every send answers.
        sent: Sent,
        slow: Option<Duration>,
        /// The last event number the source still has.
        has: u64,
        /// Rewind and Stop do not work.
        fails: bool,
    }
    impl Engine for FakeEngine {
        async fn send(&self, text: &str, steer: bool, _cid: &str, files: &[Attachment]) -> Result<Sent, NotSent> {
            match self.slow {
                Some(d) => {
                    self.calls.lock().unwrap().push(format!("begin:{text}"));
                    tokio::time::sleep(d).await;
                    self.calls.lock().unwrap().push(format!("end:{text}"));
                }
                None => {
                    let names: Vec<&str> = files.iter().map(|a| a.name.as_str()).collect();
                    let tail = if names.is_empty() { String::new() } else { format!(":{}", names.join(",")) };
                    self.calls.lock().unwrap().push(format!("send:{text}:{steer}{tail}"));
                }
            }
            Ok(self.sent)
        }
        async fn stop(&self) -> Result<(), String> {
            self.calls.lock().unwrap().push("stop".into());
            if self.fails { Err(NOT_HOME.into()) } else { Ok(()) }
        }
        async fn clear_input(&self, text: &str) {
            self.calls.lock().unwrap().push(format!("clear:{text}"));
        }
        async fn answer(&self, id: &str, a: &Answer) -> Result<(), String> {
            self.calls.lock().unwrap().push(format!("answer:{id}:{}", a.choice.as_deref().unwrap_or("-")));
            Ok(())
        }
        async fn set(&self, what: &str, value: &Value) -> Result<(), String> {
            self.calls.lock().unwrap().push(format!("set:{what}:{value}"));
            if what == "nope" { Err("not here".into()) } else { Ok(()) }
        }
        async fn menu(&self) -> Value {
            json!({"commands":[{"name":"compact"}]})
        }
        async fn history(&self, from: u64, to: u64) -> Result<Vec<Value>, String> {
            Ok((from..=to.min(self.has)).map(|k| json!({"type":"user","n":k,"message":{"content":format!("old {k}")}})).collect())
        }
        async fn rewind(&self, uuid: &str, files: bool) -> Result<String, String> {
            self.calls.lock().unwrap().push(format!("rewind:{uuid}:{files}"));
            if self.fails { Err("rewind failed; use Terminal".into()) } else { Ok(format!("text of {uuid}")) }
        }
        async fn rewind_undo(&self) -> Result<(), String> {
            self.calls.lock().unwrap().push("undo".into());
            Ok(())
        }
        /// Types to `direct`, and has everything else passed on.
        async fn to_agent(&self, id: &str, text: &str) -> Result<ToAgent, String> {
            self.calls.lock().unwrap().push(format!("to:{id}:{text}"));
            Ok(if id == "direct" { ToAgent::Typed } else { ToAgent::PassOn(pass_on(id, None, text)) })
        }
        /// Answers `re: <text>`, then `done`.
        async fn aside(&self, id: &str, text: &str) -> Result<mpsc::Receiver<AsideChunk>, String> {
            self.calls.lock().unwrap().push(format!("aside:{id}:{text}"));
            let (tx, rx) = mpsc::channel(2);
            tx.try_send(AsideChunk { text: format!("re: {text}"), done: false, error: None }).unwrap();
            tx.try_send(AsideChunk { text: String::new(), done: true, error: None }).unwrap();
            Ok(rx)
        }
        async fn aside_cancel(&self, id: &str) {
            self.calls.lock().unwrap().push(format!("aside_cancel:{id}"));
        }
    }

    type Calls = Arc<Mutex<Vec<String>>>;

    fn build(
        name: &str,
        slow: Option<Duration>,
        sent: Sent,
        notes: Option<Sink>,
        ready: bool,
        has: u64,
        fails: bool,
    ) -> (Hub, tokio::sync::mpsc::Sender<EngineMsg>, Calls) {
        let calls = Calls::default();
        let (tx, rx) = tokio::sync::mpsc::channel(64);
        let engine = FakeEngine { calls: calls.clone(), sent, slow, has, fails };
        let log = Arc::new(crate::host::log::LogBuffer::new());
        let hub = Hub::spawn_with("claude", engine, rx, log, name.into(), notes);
        if ready {
            tx.try_send(EngineMsg::Ready).unwrap();
        }
        (hub, tx, calls)
    }
    fn rig_with(slow: Option<Duration>) -> (Hub, tokio::sync::mpsc::Sender<EngineMsg>, Calls) {
        build("cdash-a", slow, Sent::Unconfirmed, None, true, u64::MAX, false)
    }
    /// A rig whose engine confirms what it accepts, as Codex and OpenCode do.
    fn rig_accepting() -> (Hub, tokio::sync::mpsc::Sender<EngineMsg>, Calls) {
        build("cdash-a", None, Sent::Confirmed, None, true, u64::MAX, false)
    }
    fn rig_failing() -> (Hub, tokio::sync::mpsc::Sender<EngineMsg>, Calls) {
        build("cdash-a", None, Sent::Unconfirmed, None, true, u64::MAX, true)
    }
    fn rig_sending(sent: Sent) -> (Hub, tokio::sync::mpsc::Sender<EngineMsg>, Calls) {
        build("cdash-a", None, sent, None, true, u64::MAX, false)
    }
    fn rig_noting(ready: bool) -> (Hub, tokio::sync::mpsc::Sender<EngineMsg>, Arc<Ctx>, broadcast::Receiver<Note>) {
        let ctx = crate::chat::claude::tests::ctx_with_path(
            crate::chat::tmux_io::tests::tempfile_path("noting"),
            String::new(),
        );
        let notes = ctx.notes.subscribe();
        let sink = Sink { ctx: Arc::clone(&ctx), project: "proj".into() };
        let (hub, tx, _) = build("cdash-a", None, Sent::Unconfirmed, Some(sink), ready, u64::MAX, false);
        (hub, tx, ctx, notes)
    }
    fn note_kinds(rx: &mut broadcast::Receiver<Note>) -> Vec<&'static str> {
        std::iter::from_fn(|| rx.try_recv().ok()).map(|n| n.kind.as_str()).collect()
    }
    fn says(uuid: &str, text: &str) -> Value {
        json!({"type":"assistant","uuid":uuid,"message":{"id":"m","role":"assistant","content":[{"type":"text","text":text}]}})
    }
    fn question_ask(id: &str, q: &str) -> Value {
        json!({"id":id,"kind":"question","tool":"codex","questions":[{"id":"a","question":q,"options":[]},{"id":"b","question":"Second?","options":[]}]})
    }
    async fn play(hub: &Hub, tx: &mpsc::Sender<EngineMsg>, evs: Vec<Value>) {
        for e in evs { tx.send(EngineMsg::Ev(e)).await.unwrap(); }
        settle(hub, tx).await;
    }
    fn turn_end(subtype: &str) -> EngineMsg {
        EngineMsg::Ev(json!({"type":"result","subtype":subtype}))
    }
    fn engine_status(working: bool, waiting: bool) -> EngineMsg {
        EngineMsg::Status { working, waiting, waiting_for: None }
    }
    /// The fake re-reads history as prompts `old {k}` with `"n":k`, up to number `has`.
    fn rig_history_to(has: u64) -> (Hub, tokio::sync::mpsc::Sender<EngineMsg>, Calls) {
        build("cdash-a", None, Sent::Unconfirmed, None, true, has, false)
    }
    fn rig_history() -> (Hub, tokio::sync::mpsc::Sender<EngineMsg>, Calls) {
        rig_history_to(u64::MAX)
    }
    fn rig_named(name: &str) -> (Hub, tokio::sync::mpsc::Sender<EngineMsg>, Calls) {
        build(name, None, Sent::Unconfirmed, None, true, u64::MAX, false)
    }
    fn rig() -> (Hub, tokio::sync::mpsc::Sender<EngineMsg>, Calls) {
        rig_named("cdash-a")
    }
    fn rig_slow(d: Duration) -> (Hub, tokio::sync::mpsc::Sender<EngineMsg>, Calls) {
        rig_with(Some(d))
    }
    fn frames(sub: &mut Subscription) -> Vec<Value> {
        let mut out = Vec::new();
        while let Ok(f) = sub.live.try_recv() {
            out.push(serde_json::from_str(&f).unwrap());
        }
        out
    }
    fn prompt(uuid: &str, text: &str) -> Value {
        json!({"type":"user","uuid":uuid,"message":{"role":"user","content":text},"src":"typed"})
    }
    fn answer(uuid: &str) -> Value {
        json!({"type":"assistant","uuid":uuid,"message":{"id":"m","role":"assistant","content":[{"type":"text","text":"ok"}]}})
    }
    fn result(uuid: &str) -> Value {
        json!({"type":"result","subtype":"success","uuid":uuid})
    }
    fn cut(after: Option<&str>) -> Value {
        json!({"type":"cdash","subtype":"cut","after":after})
    }
    async fn log6(hub: &Hub, tx: &mpsc::Sender<EngineMsg>) {
        for e in [prompt("u1", "a"), answer("k1"), result("s1"), prompt("u2", "b"), answer("k2"), result("s2")] { tx.send(EngineMsg::Ev(e)).await.unwrap(); }
        settle(hub, tx).await;
    }
    fn last_state(s: &Subscription) -> Value {
        serde_json::from_str(s.backlog.last().unwrap()).unwrap()
    }
    fn send_with(cid: &str, text: &str, ids: &[&str]) -> ClientFrame {
        ClientFrame::Send { cid: cid.into(), text: text.into(), files: ids.iter().map(|s| s.to_string()).collect() }
    }
    fn send(cid: &str, text: &str) -> ClientFrame {
        send_with(cid, text, &[])
    }
    async fn upload(hub: &Hub, id: &str, kind: Kind, name: &str) -> PathBuf {
        // One folder per call: two tests uploading the same id must not share one.
        static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let path = crate::chat::tmux_io::tests::tempfile_path(&format!("hub-up-{id}-{n}")).join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, b"12345678").unwrap();
        let mime = if kind == Kind::Image { "image/png" } else { "text/plain" };
        hub.add_upload(id.into(), Attachment { path: path.clone(), kind, mime: mime.into(), name: name.into(), size: 8 }).await;
        path
    }
    fn reply(reply: Option<Frame>) -> Value {
        serde_json::from_str(&reply.expect("a reply")).unwrap()
    }
    fn plan_ask(id: &str) -> Value {
        json!({"id":id,"kind":"plan","tool":"claude","plan":"# P"})
    }
    /// Waits until the actor has handled everything sent to it so far. The
    /// 20 ms sleep is kept so paused-clock tests advance as they always did;
    /// alone it was only a guess under load. The engine channel drained means
    /// the actor took the last message, and since it handles one message at a
    /// time, a command sent after that is answered only once that one is done.
    async fn settle(hub: &Hub, tx: &mpsc::Sender<EngineMsg>) {
        tokio::time::sleep(Duration::from_millis(20)).await;
        let end = std::time::Instant::now() + Duration::from_secs(30);
        while tx.capacity() < tx.max_capacity() {
            assert!(std::time::Instant::now() < end, "the hub took no engine message for 30 s");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        hub.folder().await;
    }

    #[tokio::test]
    async fn a_reset_reports_what_the_old_conversation_never_showed_as_unconfirmed() {
        let (hub, tx, _) = rig();
        let mut sub = hub.subscribe(None, None).await.unwrap();
        hub.command(send("c1", "never shown")).await;
        hub.command(send("c2", "shown")).await;
        tx.send(EngineMsg::Ev(prompt("u2", "shown"))).await.unwrap();
        tx.send(EngineMsg::Reset).await.unwrap();
        settle(&hub, &tx).await;
        let acks: Vec<(String, String)> = frames(&mut sub).iter().filter(|f| f["t"] == "ack")
            .map(|f| (f["cid"].as_str().unwrap().into(), f["status"].as_str().unwrap().into())).collect();
        assert_eq!(acks, [("c1".to_string(), "unconfirmed".to_string())], "c2 was shown; it leaves with the old conversation");
    }
    #[tokio::test]
    async fn sends_carry_their_uploads_and_unknown_or_vanished_ones_are_refused() {
        let (hub, _tx, calls) = rig();
        upload(&hub, "aaaa", Kind::Image, "shot.png").await;
        std::fs::remove_file(upload(&hub, "bbbb", Kind::File, "gone.txt").await).unwrap();
        assert_eq!(reply(hub.command(send_with("c1", "look", &["aaaa"])).await)["status"], "sent");
        assert_eq!(reply(hub.command(send_with("c2", " ", &["aaaa"])).await)["status"], "sent", "attachments alone are a message");
        for (cid, id) in [("c3", "nope"), ("c4", "bbbb")] {
            let a = reply(hub.command(send_with(cid, "x", &[id])).await);
            assert_eq!((a["status"].as_str(), a["error"].as_str()), (Some("refused"), Some("attachment expired")), "{cid}");
        }
        assert_eq!(reply(hub.command(send_with("c5", " ", &[])).await)["error"], "empty message");
        assert_eq!(reply(hub.command(send_with("c6", "x", &["nope"; 11])).await)["error"], "too many attachments");
        assert_eq!(*calls.lock().unwrap(), ["send:look:false:shot.png", "send::false:shot.png"]);
    }
    #[tokio::test]
    async fn a_held_message_keeps_its_attachments_lists_them_and_sends_them() {
        let (hub, tx, calls) = rig();
        upload(&hub, "aaaa", Kind::Image, "shot.png").await;
        let mut sub = hub.subscribe(None, None).await.unwrap();
        tx.send(engine_status(true, false)).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(reply(hub.command(send_with("c1", "later", &["aaaa"])).await)["status"], "held");
        settle(&hub, &tx).await;
        let state = frames(&mut sub).into_iter().rev().find(|f| f["t"] == "state").unwrap();
        assert_eq!(state["held"][0]["files"], json!([{"id":"aaaa","name":"shot.png","kind":"image","size":8,"mime":"image/png"}]));
        assert_eq!(state["held"][0]["cid"], "c1", "its sender knows it by that, also when the ack was lost");
        hub.command(ClientFrame::Held { op: HeldOp::Now, id: "h1".into() }).await;
        assert_eq!(*calls.lock().unwrap(), ["send:later:true:shot.png"]);
    }
    #[tokio::test]
    async fn an_ended_session_deletes_its_upload_folder() {
        let (_hub, tx, _) = rig_named("cdash-hub-end");
        let dir = media::uploads_dir("cdash-hub-end").unwrap();
        let f = dir.join("0123456789abcdef/a.txt");
        std::fs::create_dir_all(f.parent().unwrap()).unwrap();
        std::fs::write(&f, "x").unwrap();
        tx.send(EngineMsg::Ended).await.unwrap();
        crate::chat::tmux_io::tests::eventually("the session's uploads are gone", || !dir.exists()).await;
    }
    #[tokio::test(start_paused = true)]
    async fn a_message_with_a_pdf_is_confirmed_by_the_prompt_the_tap_reads_back() {
        let (hub, tx, _) = rig_named("cdash-hub-pdf");
        let pdf = media::uploads_dir("cdash-hub-pdf").unwrap().join("0123456789abcdef/r.pdf"); // contains /cdash/uploads/
        std::fs::create_dir_all(pdf.parent().unwrap()).unwrap();
        std::fs::write(&pdf, b"%PDF-1.7").unwrap();
        hub.add_upload("pppp".into(), Attachment { path: pdf.clone(), kind: Kind::File, mime: "application/pdf".into(), name: "r.pdf".into(), size: 8 }).await;
        let mut sub = hub.subscribe(None, None).await.unwrap();
        assert_eq!(reply(hub.command(send_with("c1", "read this", &["pppp"])).await)["status"], "sent");
        let typed = json!({"type":"user","uuid":"u1","parentUuid":"p","promptSource":"typed","message":{"role":"user","content":format!("read this\nAttached: {}", pdf.display())}});
        for ev in crate::chat::tap::Tap::default().feed(&typed.to_string()) { tx.send(EngineMsg::Ev(ev)).await.unwrap(); }
        tokio::time::sleep(CONFIRM_AFTER + Duration::from_secs(1)).await;
        let f = frames(&mut sub);
        let _ = std::fs::remove_dir_all(pdf.parent().unwrap());
        assert!(f.iter().any(|x| x["ev"]["cid"] == "c1" && x["ev"]["files"] == json!([{"kind":"file","name":"r.pdf"}])));
        assert!(!f.iter().any(|x| x["t"] == "ack" && x["status"] == "unconfirmed"), "confirmed, not unconfirmed");
    }
    #[tokio::test]
    async fn a_message_the_tool_confirmed_is_forgotten_at_the_next_turn_end() {
        let (hub, tx, calls) = rig_accepting();
        hub.command(send("c1", "the tool reworded this")).await;
        tx.send(EngineMsg::Ev(json!({"type":"result","subtype":"success"}))).await.unwrap();
        settle(&hub, &tx).await;
        hub.command(ClientFrame::Stop).await;
        assert_eq!(*calls.lock().unwrap(), ["send:the tool reworded this:false"], "idle with nothing pending: Stop interrupts nothing");
    }
    #[tokio::test]
    async fn a_fresh_subscriber_gets_hello_backlog_and_state_then_live_events() {
        let (hub, tx, _) = rig();
        for i in 0..3 { tx.send(EngineMsg::Ev(prompt(&format!("u{i}"), "x"))).await.unwrap(); }
        settle(&hub, &tx).await;
        let mut sub = hub.subscribe(None, None).await.unwrap();
        let b: Vec<Value> = sub.backlog.iter().map(|f| serde_json::from_str(f).unwrap()).collect();
        assert_eq!((b[0]["t"].as_str(), b[0]["reset"].as_bool(), b[0]["first"].as_u64(), b[0]["head"].as_u64()), (Some("hello"), Some(true), Some(1), Some(3)));
        assert_eq!(b[1..4].iter().map(|f| f["seq"].as_u64().unwrap()).collect::<Vec<_>>(), [1, 2, 3]);
        assert_eq!(b[4]["t"], "state");
        tx.send(EngineMsg::Ev(answer("k"))).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(frames(&mut sub)[0]["seq"], 4);
    }
    #[tokio::test]
    async fn a_known_position_resumes_and_a_stale_epoch_gets_a_reset_and_a_fresh_backlog() {
        let (hub, tx, _) = rig();
        for i in 0..5 { tx.send(EngineMsg::Ev(prompt(&format!("u{i}"), "x"))).await.unwrap(); }
        settle(&hub, &tx).await;
        let first = hub.subscribe(None, None).await.unwrap();
        let epoch = serde_json::from_str::<Value>(&first.backlog[0]).unwrap()["epoch"].as_str().unwrap().to_string();
        let resumed = hub.subscribe(Some(3), Some(epoch)).await.unwrap();
        let r: Vec<Value> = resumed.backlog.iter().map(|f| serde_json::from_str(f).unwrap()).collect();
        assert_eq!(r[0]["reset"], false);
        assert_eq!(r.iter().filter_map(|f| f["seq"].as_u64()).collect::<Vec<_>>(), [4, 5]);
        let stale = hub.subscribe(Some(3), Some("an-older-agent".into())).await.unwrap();
        let s: Vec<Value> = stale.backlog.iter().map(|f| serde_json::from_str(f).unwrap()).collect();
        assert_eq!(s[0]["reset"], true);
        assert_eq!(s.iter().filter_map(|f| f["seq"].as_u64()).collect::<Vec<_>>(), [1, 2, 3, 4, 5]);
    }
    #[tokio::test]
    async fn idle_sends_go_out_busy_sends_are_held_and_a_turn_that_ends_on_its_own_releases_one() {
        let (hub, tx, calls) = rig();
        assert_eq!(reply(hub.command(send("c1", "first")).await)["status"], "sent");
        tx.send(engine_status(true, false)).await.unwrap();
        tx.send(EngineMsg::Ev(prompt("u1", "first"))).await.unwrap();
        settle(&hub, &tx).await;
        let held = reply(hub.command(send("c2", "second")).await);
        assert_eq!((held["status"].as_str(), held["id"].as_str()), (Some("held"), Some("h1")));
        hub.command(send("c3", "third")).await;
        tx.send(EngineMsg::Ev(answer("k1"))).await.unwrap();
        tx.send(EngineMsg::Ev(json!({"type":"result","subtype":"success"}))).await.unwrap();
        tx.send(EngineMsg::Status { working: false, waiting: false, waiting_for: None }).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(*calls.lock().unwrap(), ["send:first:false", "send:second:false"], "one per turn");
    }
    #[tokio::test(start_paused = true)]
    async fn stop_keeps_held_messages_and_a_prompt_stopped_before_any_reply_is_handed_back() {
        let (hub, tx, calls) = rig();
        let mut sub = hub.subscribe(None, None).await.unwrap();
        hub.command(send("c1", "first")).await;
        tx.send(EngineMsg::Status { working: true, waiting: false, waiting_for: None }).await.unwrap();
        tx.send(EngineMsg::Ev(prompt("u1", "first"))).await.unwrap();
        settle(&hub, &tx).await;
        hub.command(send("c2", "second")).await;
        hub.command(ClientFrame::Stop).await;
        tx.send(EngineMsg::Status { working: false, waiting: false, waiting_for: None }).await.unwrap();
        tokio::time::sleep(STOP_SETTLE + Duration::from_millis(300)).await;
        assert_eq!(*calls.lock().unwrap(), ["send:first:false", "stop", "clear:first"]);
        let f = frames(&mut sub);
        assert!(f.iter().any(|x| x["ev"]["subtype"] == "retract" && x["ev"]["uuid"] == "u1"));
        assert!(f.iter().any(|x| x["t"] == "ack" && x["cid"] == "c1" && x["status"] == "returned"));
        let state = f.iter().rev().find(|x| x["t"] == "state").unwrap();
        assert_eq!(state["held"][0]["text"], "second", "still listed, not sent");
        assert_eq!(reply(hub.command(send("c4", "typed while idle")).await)["status"], "sent");
        assert!(!calls.lock().unwrap().iter().any(|c| c.starts_with("send:second")));
    }
    #[tokio::test]
    async fn an_interrupt_from_any_door_stops_the_queue_and_send_now_steers() {
        let (hub, tx, calls) = rig();
        tx.send(EngineMsg::Status { working: true, waiting: false, waiting_for: None }).await.unwrap();
        settle(&hub, &tx).await;
        hub.command(send("c1", "held one")).await;
        hub.command(send("c2", "held two")).await;
        hub.command(ClientFrame::Held { op: HeldOp::Now, id: "h2".into() }).await;
        tx.send(EngineMsg::Ev(json!({"type":"result","subtype":"interrupted"}))).await.unwrap();
        tx.send(EngineMsg::Status { working: false, waiting: false, waiting_for: None }).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(*calls.lock().unwrap(), ["send:held two:true"], "steered at once; the other one stays held");
        hub.command(ClientFrame::Held { op: HeldOp::Remove, id: "h1".into() }).await;
        let sub = hub.subscribe(None, None).await.unwrap();
        assert_eq!(serde_json::from_str::<Value>(sub.backlog.last().unwrap()).unwrap()["held"], json!([]));
    }
    #[tokio::test(start_paused = true)]
    async fn two_identical_messages_are_confirmed_separately_in_order_and_silence_is_reported() {
        let (hub, tx, _) = rig();
        let mut sub = hub.subscribe(None, None).await.unwrap();
        hub.command(send("c1", "same")).await;
        hub.command(send("c2", "same")).await;
        tx.send(EngineMsg::Ev(prompt("u1", "same"))).await.unwrap();
        tx.send(EngineMsg::Ev(prompt("u2", "same"))).await.unwrap();
        settle(&hub, &tx).await;
        let cids: Vec<String> = frames(&mut sub).iter().filter(|f| f["ev"]["type"] == "user").map(|f| f["ev"]["cid"].as_str().unwrap().to_string()).collect();
        assert_eq!(cids, ["c1", "c2"]);
        hub.command(send("c3", "never shows up")).await;
        tokio::time::sleep(CONFIRM_AFTER + Duration::from_millis(500)).await;
        assert!(frames(&mut sub).iter().any(|f| f["t"] == "ack" && f["cid"] == "c3" && f["status"] == "unconfirmed"));
    }
    #[tokio::test]
    async fn the_state_frame_says_what_the_session_waits_for() {
        let (hub, tx, _) = rig();
        let mut sub = hub.subscribe(None, None).await.unwrap();
        assert_eq!(serde_json::from_str::<Value>(sub.backlog.last().unwrap()).unwrap()["waiting_for"], Value::Null);
        tx.send(EngineMsg::Status { working: false, waiting: true, waiting_for: Some("dialog open".into()) }).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(frames(&mut sub).last().unwrap()["waiting_for"], "dialog open");
    }
    #[tokio::test]
    async fn waiting_and_ended_sessions_refuse_sends_and_ended_reports_held_messages_as_not_sent() {
        let (hub, tx, calls) = rig();
        let mut sub = hub.subscribe(None, None).await.unwrap();
        tx.send(EngineMsg::Status { working: true, waiting: false, waiting_for: None }).await.unwrap();
        settle(&hub, &tx).await;
        hub.command(send("c1", "held")).await;
        tx.send(EngineMsg::Status { working: false, waiting: true, waiting_for: None }).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(reply(hub.command(send("c2", "x")).await)["status"], "refused");
        assert!(calls.lock().unwrap().is_empty(), "nothing is typed into a dialog");
        tx.send(EngineMsg::Ended).await.unwrap();
        settle(&hub, &tx).await;
        let f = frames(&mut sub);
        assert!(f.iter().any(|x| x["t"] == "ack" && x["cid"] == "c1" && x["status"] == "refused" && x["error"] == "session ended"));
        assert!(f.iter().any(|x| x["t"] == "state" && x["ended"] == true && x["held"] == json!([])));
        assert_eq!(reply(hub.command(send("c3", "x")).await)["status"], "refused");
    }
    #[tokio::test]
    async fn sends_from_two_clients_reach_the_engine_one_at_a_time() {
        let (hub, _tx, calls) = rig_slow(Duration::from_millis(50));   // FakeEngine::send sleeps, and records "begin:"/"end:"
        let (a, b) = (hub.clone(), hub.clone());
        tokio::join!(a.command(send("c1", "one")), b.command(send("c2", "two")));
        let c = calls.lock().unwrap().clone();
        assert!(c == ["begin:one", "end:one", "begin:two", "end:two"] || c == ["begin:two", "end:two", "begin:one", "end:one"]);
    }
    #[tokio::test]
    async fn paging_returns_older_events() {
        let (hub, tx, _) = rig();
        for i in 0..(BACKLOG + 50) { tx.send(EngineMsg::Ev(prompt(&format!("u{i}"), "x"))).await.unwrap(); }
        settle(&hub, &tx).await;
        let sub = hub.subscribe(None, None).await.unwrap();
        let hello: Value = serde_json::from_str(&sub.backlog[0]).unwrap();
        assert_eq!(hello["first"], 51);
        assert_eq!(sub.backlog.len(), 32, "hello, the last 30 events, state: a chat opens on its latest messages");
        let page: Value = serde_json::from_str(&hub.command(ClientFrame::Page { before: 51, limit: Some(30) }).await.unwrap()).unwrap();
        assert_eq!((page["events"].as_array().unwrap().len(), page["events"][0]["seq"].as_u64(), page["more"].as_bool()), (30, Some(21), Some(true)));
    }
    #[tokio::test]
    async fn a_chat_whose_session_changes_conversation_loads_the_latest_messages_once_it_is_read() {
        let (hub, tx, _) = rig();
        let mut sub = hub.subscribe(None, None).await.unwrap();
        tx.send(EngineMsg::Reset).await.unwrap();
        for i in 0..(BACKLOG + 50) { tx.send(EngineMsg::Ev(prompt(&format!("n{i}"), "x"))).await.unwrap(); }
        tx.send(EngineMsg::Ev(cut(Some("n70")))).await.unwrap(); // a rewind in its history
        let opening = tokio::spawn({ let hub = hub.clone(); async move { hub.subscribe(None, None).await.unwrap() } });
        settle(&hub, &tx).await;
        assert_eq!(frames(&mut sub).iter().map(|f| f["t"].clone()).collect::<Vec<_>>(), ["reset"], "nothing old goes by while it is read");
        assert!(!opening.is_finished(), "a chat opened meanwhile waits for it too");
        tx.send(EngineMsg::Ready).await.unwrap();
        settle(&hub, &tx).await;
        let f = frames(&mut sub);
        assert_eq!((f[0]["t"].as_str(), f[0]["reset"].as_bool(), f[0]["first"].as_u64(), f[0]["head"].as_u64()), (Some("hello"), Some(true), Some(42), Some(71)));
        assert_eq!((f.len(), f[31]["t"].as_str()), (32, Some("state")));
        let mut opened = opening.await.unwrap();
        assert_eq!(opened.backlog.len(), 32);
        assert!(frames(&mut opened).is_empty(), "it gets them once");
        tx.send(EngineMsg::Ev(answer("k1"))).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(frames(&mut sub)[0]["seq"], 72);
    }
    #[tokio::test]
    async fn an_unreadable_session_says_so_and_types_nothing() {
        let (hub, tx, calls) = rig();
        tx.send(EngineMsg::Unreadable).await.unwrap();
        settle(&hub, &tx).await;
        let sub = hub.subscribe(None, None).await.unwrap();
        assert_eq!(serde_json::from_str::<Value>(sub.backlog.last().unwrap()).unwrap()["unreadable"], true);
        let ack = reply(hub.command(send("c1", "x")).await);
        assert_eq!((ack["status"].as_str(), ack["error"].as_str()), (Some("refused"), Some("cannot read this session; use Terminal")));
        assert!(calls.lock().unwrap().is_empty());
    }
    #[tokio::test]
    async fn send_now_never_types_into_a_dialog_or_an_unreadable_session() {
        let (hub, tx, calls) = rig();
        let mut sub = hub.subscribe(None, None).await.unwrap();
        tx.send(EngineMsg::Status { working: true, waiting: false, waiting_for: None }).await.unwrap();
        settle(&hub, &tx).await;
        hub.command(send("c1", "held")).await;
        tx.send(EngineMsg::Status { working: false, waiting: true, waiting_for: None }).await.unwrap();
        settle(&hub, &tx).await;
        hub.command(ClientFrame::Held { op: HeldOp::Now, id: "h1".into() }).await;
        tx.send(EngineMsg::Unreadable).await.unwrap();
        settle(&hub, &tx).await;
        hub.command(ClientFrame::Held { op: HeldOp::Now, id: "h1".into() }).await;
        assert!(calls.lock().unwrap().is_empty(), "Enter in a permission dialog would approve it");
        let f = frames(&mut sub);
        assert!(f.iter().any(|x| x["t"] == "ack" && x["cid"] == "c1" && x["status"] == "refused" && x["error"] == "answer in Terminal first"));
        let state = f.iter().rev().find(|x| x["t"] == "state").unwrap();
        assert_eq!(state["held"][0]["id"], "h1", "still held, not lost");
    }
    #[tokio::test]
    async fn a_message_claude_queued_carries_its_client_id() {
        let (hub, tx, _) = rig();
        let mut sub = hub.subscribe(None, None).await.unwrap();
        tx.send(EngineMsg::Status { working: true, waiting: false, waiting_for: None }).await.unwrap();
        settle(&hub, &tx).await;
        hub.command(send("c1", "later")).await;
        hub.command(ClientFrame::Held { op: HeldOp::Now, id: "h1".into() }).await;
        tx.send(EngineMsg::Ev(json!({"type":"cdash","subtype":"queued","text":"later"}))).await.unwrap();
        settle(&hub, &tx).await;
        let f = frames(&mut sub);
        assert!(f.iter().any(|x| x["ev"]["subtype"] == "queued" && x["ev"]["cid"] == "c1"));
    }
    #[tokio::test(start_paused = true)]
    async fn a_message_with_a_tab_is_mine_though_claude_records_spaces() {
        let (hub, tx, _) = rig();
        let mut sub = hub.subscribe(None, None).await.unwrap();
        let (sent, recorded) = ("fix:\n\treturn nil", "fix:\n    return nil");
        hub.command(send("c1", sent)).await;
        tx.send(EngineMsg::Ev(prompt("u1", recorded))).await.unwrap();
        settle(&hub, &tx).await;
        hub.command(send("c2", sent)).await;
        tx.send(EngineMsg::Ev(json!({"type":"cdash","subtype":"queued","text":recorded}))).await.unwrap();
        settle(&hub, &tx).await;
        tokio::time::sleep(CONFIRM_AFTER * 2).await;
        let f = frames(&mut sub);
        let cids: Vec<&Value> = f.iter().filter(|x| x["t"] == "ev").map(|x| &x["ev"]["cid"]).collect();
        assert_eq!(cids, ["c1", "c2"]);
        assert!(!f.iter().any(|x| x["t"] == "ack"), "never called unconfirmed");
    }
    #[tokio::test(start_paused = true)]
    async fn a_failed_stop_is_told_to_the_page() {
        let (hub, tx, calls) = rig_failing();
        hub.command(send("c1", "first")).await;
        tx.send(engine_status(true, false)).await.unwrap();
        tx.send(EngineMsg::Ev(prompt("u1", "first"))).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(reply(hub.command(ClientFrame::Stop).await), json!({"t":"stop","error":NOT_HOME}));
        tx.send(engine_status(false, false)).await.unwrap();
        settle(&hub, &tx).await;
        let next = reply(hub.command(send("c2", "second")).await);
        assert_eq!((next["status"].as_str(), next["error"].as_str()), (Some("sent"), None), "nothing is stopping");
        tokio::time::sleep(STOP_SETTLE + Duration::from_millis(300)).await;
        assert_eq!(*calls.lock().unwrap(), ["send:first:false", "stop", "send:second:false"], "no prompt was handed back");
    }
    #[tokio::test(start_paused = true)]
    async fn a_held_message_still_goes_by_itself_after_a_stop_that_failed() {
        for (rig, last) in [(rig_failing(), "send:second:false"), (rig(), "stop")] {
            let (hub, tx, calls) = rig;
            hub.command(send("c1", "first")).await;
            tx.send(engine_status(true, false)).await.unwrap();
            tx.send(EngineMsg::Ev(prompt("u1", "first"))).await.unwrap();
            settle(&hub, &tx).await;
            assert_eq!(reply(hub.command(send("c2", "second")).await)["status"], "held");
            hub.command(ClientFrame::Stop).await;
            tx.send(EngineMsg::Ev(answer("k1"))).await.unwrap();
            tx.send(turn_end("success")).await.unwrap();
            tx.send(engine_status(false, false)).await.unwrap();
            settle(&hub, &tx).await;
            assert_eq!(calls.lock().unwrap().last().unwrap(), last);
        }
    }
    #[tokio::test(start_paused = true)]
    async fn nothing_is_pasted_while_a_stopped_prompt_may_still_be_handed_back() {
        let (hub, tx, calls) = rig();
        hub.command(send("c1", "first")).await;
        tx.send(EngineMsg::Status { working: true, waiting: false, waiting_for: None }).await.unwrap();
        tx.send(EngineMsg::Ev(prompt("u1", "first"))).await.unwrap();
        settle(&hub, &tx).await;
        hub.command(ClientFrame::Stop).await;
        tx.send(EngineMsg::Status { working: false, waiting: false, waiting_for: None }).await.unwrap();
        settle(&hub, &tx).await;
        let early = reply(hub.command(send("c2", "second")).await);
        assert_eq!((early["status"].as_str(), early["error"].as_str()), (Some("refused"), Some("stopping; send again in a moment")));
        assert!(STOP_SETTLE >= Duration::from_millis(2500), "transcript writes were seen up to 2.2 s late");
        tokio::time::sleep(STOP_SETTLE + Duration::from_millis(300)).await;
        assert_eq!(reply(hub.command(send("c3", "third")).await)["status"], "sent");
        assert_eq!(*calls.lock().unwrap(), ["send:first:false", "stop", "clear:first", "send:third:false"]);
    }

    #[tokio::test(start_paused = true)]
    async fn an_interrupt_marker_inside_the_quiet_window_is_not_a_returned_prompt() {
        let (hub, tx, calls) = rig();
        let mut sub = hub.subscribe(None, None).await.unwrap();
        hub.command(send("c1", "first")).await;
        tx.send(engine_status(true, false)).await.unwrap();
        tx.send(EngineMsg::Ev(prompt("u1", "first"))).await.unwrap();
        settle(&hub, &tx).await;
        hub.command(ClientFrame::Stop).await;
        tx.send(engine_status(false, false)).await.unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        tx.send(EngineMsg::Ev(json!({"type":"result","subtype":"interrupted"}))).await.unwrap();
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert_eq!(*calls.lock().unwrap(), ["send:first:false", "stop"], "the prompt was taken, nothing is cleared");
        assert!(!frames(&mut sub).iter().any(|f| f["status"] == "returned"), "no returned ack");
    }

    #[tokio::test(start_paused = true)]
    async fn a_stop_settles_half_a_second_after_the_record_goes_quiet() {
        let (hub, tx, calls) = rig();
        hub.command(send("c1", "first")).await;
        tx.send(engine_status(true, false)).await.unwrap();
        tx.send(EngineMsg::Ev(prompt("u1", "first"))).await.unwrap();
        settle(&hub, &tx).await;
        hub.command(ClientFrame::Stop).await;
        tx.send(engine_status(false, false)).await.unwrap();
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!(calls.lock().unwrap().len(), 2, "not before 500 ms of quiet");
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!(*calls.lock().unwrap(), ["send:first:false", "stop", "clear:first"]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_record_that_keeps_growing_settles_at_the_ceiling() {
        let (hub, tx, calls) = rig();
        hub.command(send("c1", "first")).await;
        tx.send(engine_status(true, false)).await.unwrap();
        settle(&hub, &tx).await;
        hub.command(ClientFrame::Stop).await;
        tx.send(engine_status(false, false)).await.unwrap();
        for i in 1..=14 {
            tokio::time::sleep(Duration::from_millis(200)).await;
            tx.send(EngineMsg::Ev(json!({"type":"cdash","subtype":"queued","text":"other"}))).await.unwrap();
            if i == 12 { assert_eq!(calls.lock().unwrap().len(), 2, "2.4 s and still growing"); }
        }
        assert_eq!(calls.lock().unwrap().last().map(String::as_str), Some("clear:first"), "settled at the 2.5 s ceiling");
    }

    #[tokio::test]
    async fn history_never_notifies_only_live_turn_ends_do() {
        let (hub, tx, _ctx, mut notes) = rig_noting(false);
        tx.send(turn_end("success")).await.unwrap(); // replayed history
        tx.send(EngineMsg::Ready).await.unwrap();
        for s in ["success", "error_during_execution", "interrupted"] {
            tx.send(turn_end(s)).await.unwrap();
        }
        tx.send(EngineMsg::Reset).await.unwrap();
        tx.send(turn_end("success")).await.unwrap(); // the new conversation's history
        tx.send(EngineMsg::Ready).await.unwrap();
        tx.send(turn_end("success")).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(note_kinds(&mut notes), ["done", "error", "done"], "a Stop or Esc (interrupted) never notifies");
    }

    #[tokio::test]
    async fn finished_waits_for_the_queue_but_an_error_does_not() {
        let (hub, tx, _ctx, mut notes) = rig_noting(true);
        tx.send(engine_status(true, false)).await.unwrap();
        settle(&hub, &tx).await;
        hub.command(send("c1", "next")).await; // held; leaves on its own
        tx.send(turn_end("success")).await.unwrap();
        settle(&hub, &tx).await;
        assert!(note_kinds(&mut notes).is_empty(), "the held message is about to go");
        tx.send(turn_end("error_during_execution")).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(note_kinds(&mut notes), ["error"]);
        hub.command(ClientFrame::Stop).await; // after a Stop nothing leaves on its own
        tx.send(turn_end("success")).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(note_kinds(&mut notes), ["done"]);
    }

    #[tokio::test(start_paused = true)]
    async fn needs_an_answer_after_five_seconds_once_per_spell_and_never_for_a_dialog() {
        let (_hub, tx, _ctx, mut notes) = rig_noting(true);
        let waiting = |w: &str| EngineMsg::Status { working: false, waiting: true, waiting_for: Some(w.into()) };
        tx.send(waiting("permission prompt")).await.unwrap();
        tokio::time::sleep(ASK_AFTER - Duration::from_millis(500)).await;
        assert!(note_kinds(&mut notes).is_empty(), "answered quickly in Terminal: no buzz");
        tokio::time::sleep(Duration::from_secs(6)).await;
        assert_eq!(note_kinds(&mut notes), ["ask"], "once per waiting spell");
        tx.send(engine_status(true, false)).await.unwrap();
        tx.send(waiting("dialog open")).await.unwrap();
        tokio::time::sleep(Duration::from_secs(10)).await;
        assert!(note_kinds(&mut notes).is_empty(), "/exit, rewind and model-switch dialogs never notify");
    }

    #[tokio::test]
    async fn a_session_someone_is_looking_at_does_not_notify() {
        let (hub, tx, ctx, mut notes) = rig_noting(true);
        let mut looking = FocusGuard::new(&ctx, "cdash-a");
        looking.set(true);
        tx.send(turn_end("success")).await.unwrap();
        settle(&hub, &tx).await;
        assert!(note_kinds(&mut notes).is_empty());
        drop(looking);
        tx.send(turn_end("success")).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(note_kinds(&mut notes), ["done"]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_claude_turn_that_failed_without_an_end_notifies_once_when_it_stays_stopped() {
        let failed = || json!({"type":"assistant","uuid":"f","failed":true,"message":{"id":"m","role":"assistant","content":[{"type":"text","text":"API Error"}]}});
        let (hub, tx, _ctx, mut notes) = rig_noting(false);
        play(&hub, &tx, vec![prompt("u0", "go"), failed()]).await; // replayed history
        tx.send(EngineMsg::Ready).await.unwrap();
        tokio::time::sleep(ASK_AFTER * 2).await;
        assert!(note_kinds(&mut notes).is_empty(), "an old failure is no news");
        play(&hub, &tx, vec![prompt("u1", "go"), failed()]).await;
        tokio::time::sleep(ASK_AFTER - Duration::from_secs(1)).await;
        assert!(note_kinds(&mut notes).is_empty(), "it may go on by itself");
        tokio::time::sleep(ASK_AFTER * 2).await;
        assert_eq!(note_kinds(&mut notes), ["error"], "once");
        play(&hub, &tx, vec![prompt("u2", "go"), failed(), says("k", "Going on.")]).await;
        tokio::time::sleep(ASK_AFTER * 2).await;
        assert!(note_kinds(&mut notes).is_empty(), "it went on");
        tx.send(engine_status(true, false)).await.unwrap();
        play(&hub, &tx, vec![failed()]).await;
        tokio::time::sleep(ASK_AFTER * 2).await;
        assert!(note_kinds(&mut notes).is_empty(), "still working");
        tx.send(engine_status(false, false)).await.unwrap();
        tokio::time::sleep(ASK_AFTER).await;
        assert_eq!(note_kinds(&mut notes), ["error"], "it stopped after all");
        play(&hub, &tx, vec![prompt("u3", "go"), failed()]).await;
        tx.send(turn_end("error_during_execution")).await.unwrap();
        tokio::time::sleep(ASK_AFTER * 2).await;
        assert_eq!(note_kinds(&mut notes), ["error"], "an end right after it is the same failure");
    }

    #[tokio::test]
    async fn a_reply_that_asks_something_notifies_as_needs_an_answer() {
        let (hub, tx, _ctx, mut notes) = rig_noting(true);
        play(&hub, &tx, vec![prompt("u1", "go"), says("k1", "Done.\n\nMerge it now?"), result("s1")]).await;
        assert_eq!(note_kinds(&mut notes), ["ask"]);
        assert_eq!(hub.now().unwrap().turn.question.as_deref(), Some("Merge it now?"));
        play(&hub, &tx, vec![prompt("u2", "yes"), says("k2", "Merged."), result("s2")]).await;
        assert_eq!(note_kinds(&mut notes), ["done"]);
        assert_eq!(hub.now().unwrap().turn.question, None);
    }

    #[tokio::test(start_paused = true)]
    async fn an_open_card_blocks_at_once_and_notifies_after_five_seconds_even_while_working() {
        let (hub, tx, _ctx, mut notes) = rig_noting(true);
        tx.send(engine_status(true, false)).await.unwrap();
        play(&hub, &tx, vec![prompt("u1", "go")]).await;
        tx.send(EngineMsg::Asks(vec![question_ask("q1", "Which environment?")])).await.unwrap();
        settle(&hub, &tx).await;
        let b = hub.now().unwrap().blocked.unwrap();
        assert_eq!((b.need, b.text.as_str()), (Need::Question, "Which environment?"), "the first of several");
        assert!(note_kinds(&mut notes).is_empty());
        tokio::time::sleep(ASK_AFTER + Duration::from_secs(1)).await;
        assert_eq!(note_kinds(&mut notes), ["ask"]);
        play(&hub, &tx, vec![says("k1", "Ready."), result("s1")]).await;
        assert!(note_kinds(&mut notes).is_empty(), "it still waits, so it did not finish");
        tx.send(EngineMsg::Asks(vec![plan_ask("p1")])).await.unwrap();
        settle(&hub, &tx).await;
        let b = hub.now().unwrap().blocked.unwrap();
        assert_eq!((b.need, b.text.as_str()), (Need::Plan, "The plan is ready for you to approve."));
        tx.send(EngineMsg::Asks(vec![])).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(hub.now().unwrap().blocked, None);
    }

    #[tokio::test(start_paused = true)]
    async fn waiting_without_a_card_blocks_after_five_seconds_and_a_menu_never_does() {
        let (hub, tx, _ctx, _notes) = rig_noting(true);
        let waiting = |w: &str| EngineMsg::Status { working: false, waiting: true, waiting_for: Some(w.into()) };
        tx.send(waiting("permission prompt")).await.unwrap();
        tokio::time::sleep(ASK_AFTER - Duration::from_millis(500)).await;
        assert_eq!(hub.now().unwrap().blocked, None);
        tokio::time::sleep(Duration::from_secs(1)).await;
        let b = hub.now().unwrap().blocked.unwrap();
        assert_eq!((b.need, b.text.as_str()), (Need::Terminal, "Waiting for you in Terminal."));
        tx.send(engine_status(false, false)).await.unwrap();
        tx.send(waiting("dialog open")).await.unwrap();
        tokio::time::sleep(Duration::from_secs(10)).await;
        assert_eq!(hub.now().unwrap().blocked, None);
    }

    #[tokio::test]
    async fn a_card_that_was_open_before_the_agent_restarted_keeps_its_time() {
        let (hub, tx, _ctx, _notes) = rig_noting(false);
        let mut asked = says("k1", "x");
        asked["ts"] = json!("2026-12-20T10:00:00Z");
        tx.send(EngineMsg::Ev(asked)).await.unwrap();
        tx.send(EngineMsg::Ready).await.unwrap();
        tx.send(EngineMsg::Asks(vec![plan_ask("p1")])).await.unwrap();
        settle(&hub, &tx).await;
        let since = hub.now().unwrap().blocked.unwrap().since;
        assert_eq!(Some(since), crate::parse::transcript::timestamp_ms(&json!("2026-12-20T10:00:00Z")));
    }

    #[tokio::test]
    async fn a_card_that_opens_later_counts_from_now_not_from_the_last_event() {
        let (hub, tx, _ctx, _notes) = rig_noting(true);
        let mut asked = says("k1", "x");
        asked["ts"] = json!("2026-12-20T10:00:00Z");
        let before = now_ms();
        play(&hub, &tx, vec![asked]).await;
        tx.send(EngineMsg::Asks(vec![plan_ask("p1")])).await.unwrap();
        settle(&hub, &tx).await;
        assert!(hub.now().unwrap().blocked.unwrap().since >= before);
    }

    #[tokio::test(start_paused = true)]
    async fn every_new_card_notifies_once() {
        let (_hub, tx, _ctx, mut notes) = rig_noting(true);
        for id in ["p1", "p2"] {
            tx.send(EngineMsg::Asks(vec![plan_ask(id)])).await.unwrap();
            tokio::time::sleep(ASK_AFTER * 2).await;
            assert_eq!(note_kinds(&mut notes), ["ask"], "{id}");
            tx.send(EngineMsg::Asks(vec![])).await.unwrap();
        }
    }

    #[tokio::test(start_paused = true)]
    async fn an_answered_card_is_no_terminal_prompt_until_the_tool_waited_five_more_seconds() {
        let (hub, tx, _ctx, mut notes) = rig_noting(true);
        tx.send(engine_status(false, true)).await.unwrap();
        tx.send(EngineMsg::Asks(vec![plan_ask("p1")])).await.unwrap();
        tokio::time::sleep(ASK_AFTER + Duration::from_secs(1)).await;
        assert_eq!(note_kinds(&mut notes), ["ask"]);
        let since = hub.now().unwrap().blocked.unwrap().since;
        tx.send(EngineMsg::Asks(vec![])).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(hub.now().unwrap().blocked, None, "answered; the tool's status lags");
        tokio::time::sleep(ASK_AFTER + Duration::from_secs(1)).await;
        assert_eq!(hub.now().unwrap().blocked, Some(Blocked { need: Need::Terminal, text: "Waiting for you in Terminal.".into(), since }));
        assert!(note_kinds(&mut notes).is_empty(), "this wait notified already");
    }

    #[tokio::test(start_paused = true)]
    async fn a_card_answered_just_before_five_seconds_sends_no_note() {
        let (_hub, tx, _ctx, mut notes) = rig_noting(true);
        tx.send(engine_status(false, true)).await.unwrap();
        tx.send(EngineMsg::Asks(vec![plan_ask("p1")])).await.unwrap();
        tokio::time::sleep(ASK_AFTER - Duration::from_millis(100)).await;
        tx.send(EngineMsg::Asks(vec![])).await.unwrap();
        tokio::time::sleep(Duration::from_millis(400)).await; // the status lags past the five seconds
        tx.send(engine_status(true, false)).await.unwrap();
        tokio::time::sleep(ASK_AFTER * 2).await;
        assert!(note_kinds(&mut notes).is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_card_that_joins_an_open_one_has_its_own_time_and_note() {
        let (hub, tx, _ctx, mut notes) = rig_noting(false);
        let since = || hub.now().unwrap().blocked.unwrap().since;
        let mut asked = says("k1", "x");
        asked["ts"] = json!("2026-12-20T10:00:00Z");
        tx.send(EngineMsg::Ev(asked)).await.unwrap();
        tx.send(EngineMsg::Ready).await.unwrap();
        tx.send(EngineMsg::Asks(vec![question_ask("q1", "Which?")])).await.unwrap();
        tokio::time::sleep(ASK_AFTER * 2).await;
        assert_eq!(note_kinds(&mut notes), ["ask"]);
        let first = since();
        play(&hub, &tx, vec![says("k2", "Here is the plan.")]).await;
        let both = || EngineMsg::Asks(vec![question_ask("q1", "Which?"), plan_ask("p1")]);
        tx.send(both()).await.unwrap();
        play(&hub, &tx, vec![result("s1")]).await;
        let second = since();
        assert!(second > first);
        assert!(note_kinds(&mut notes).is_empty(), "not before its own five seconds");
        tokio::time::sleep(ASK_AFTER * 2).await;
        assert_eq!(note_kinds(&mut notes), ["ask"]);
        tx.send(both()).await.unwrap();
        tokio::time::sleep(ASK_AFTER * 2).await;
        assert!(note_kinds(&mut notes).is_empty(), "the same cards again");
        assert_eq!(since(), second);
    }

    #[tokio::test]
    async fn the_list_hears_of_a_new_state_and_not_of_output() {
        let (hub, tx, ctx, _notes) = rig_noting(false);
        assert_eq!(hub.now(), None, "history not read yet");
        let mut changes = ctx.changes.subscribe();
        tx.send(EngineMsg::Ready).await.unwrap();
        tx.send(engine_status(true, false)).await.unwrap();
        play(&hub, &tx, vec![prompt("u1", "go")]).await;
        assert!(changes.has_changed().unwrap());
        changes.borrow_and_update();
        play(&hub, &tx, vec![says("k1", "one"), says("k2", "two?")]).await;
        assert!(!changes.has_changed().unwrap());
        play(&hub, &tx, vec![result("s1")]).await;
        assert!(changes.has_changed().unwrap());
        changes.borrow_and_update();
        tx.send(EngineMsg::Ended).await.unwrap();
        settle(&hub, &tx).await;
        assert!(changes.has_changed().unwrap() && hub.now().is_none());
    }

    #[tokio::test]
    async fn the_list_hears_when_the_last_background_task_ends_after_the_turn() {
        let (hub, tx, ctx, _notes) = rig_noting(true);
        let tasks = |ids: &[&str]| EngineMsg::Tasks(ids.iter().map(|id| json!({"id":id,"kind":"shell"})).collect());
        tx.send(tasks(&["b1", "b2"])).await.unwrap();
        play(&hub, &tx, vec![prompt("u1", "go"), says("k1", "Started."), result("s1")]).await;
        let mut changes = ctx.changes.subscribe();
        let running = hub.now();
        tx.send(tasks(&["b2"])).await.unwrap();
        settle(&hub, &tx).await;
        assert!(hub.now() == running && !changes.has_changed().unwrap(), "one still runs");
        tx.send(tasks(&[])).await.unwrap();
        settle(&hub, &tx).await;
        assert!(hub.now() != running && hub.now().is_some_and(|n| !n.busy));
        assert!(changes.has_changed().unwrap());
        changes.borrow_and_update();
        tx.send(tasks(&[])).await.unwrap();
        settle(&hub, &tx).await;
        assert!(!changes.has_changed().unwrap(), "said once");
    }

    #[tokio::test]
    async fn going_back_in_the_chat_brings_back_the_earlier_turn() {
        let (hub, tx, _ctx, _notes) = rig_noting(true);
        play(&hub, &tx, vec![prompt("u1", "a"), says("k1", "Merge it?"), result("s1"), prompt("u2", "b"), says("k2", "ok"), result("s2")]).await;
        assert_eq!(hub.now().unwrap().turn.question, None);
        play(&hub, &tx, vec![cut(Some("s1"))]).await;
        assert_eq!(hub.now().unwrap().turn.question.as_deref(), Some("Merge it?"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_turn_runs_until_its_end_is_read_and_through_the_first_seconds_of_a_wait() {
        let (hub, tx, _ctx, _notes) = rig_noting(true);
        let busy = || hub.now().unwrap().busy;
        tx.send(engine_status(true, false)).await.unwrap();
        play(&hub, &tx, vec![prompt("u1", "go")]).await;
        tx.send(EngineMsg::Status { working: false, waiting: true, waiting_for: Some("permission prompt".into()) }).await.unwrap();
        settle(&hub, &tx).await;
        assert!(busy(), "it does not count as blocked yet");
        tx.send(engine_status(false, false)).await.unwrap();
        settle(&hub, &tx).await;
        assert!(busy(), "Claude says idle before the end is in its transcript");
        play(&hub, &tx, vec![result("s1")]).await;
        assert!(!busy());
        play(&hub, &tx, vec![prompt("u2", "/model opus")]).await;
        assert!(!busy(), "a command that never ends is no work");
        tx.send(engine_status(true, false)).await.unwrap();
        tx.send(engine_status(false, false)).await.unwrap();
        tokio::time::sleep(Duration::from_secs(5)).await;
        assert!(!busy(), "an end that never comes does not keep it working");
        play(&hub, &tx, vec![prompt("u3", "go")]).await;
        tx.send(engine_status(true, false)).await.unwrap();
        tx.send(engine_status(false, false)).await.unwrap();
        settle(&hub, &tx).await;
        assert!(busy(), "its end may still come");
        tokio::time::sleep(Duration::from_secs(5)).await;
        assert!(!busy(), "it never came");
    }

    #[tokio::test]
    async fn a_failed_claude_turn_without_an_end_is_over_and_says_why_but_does_not_notify() {
        let (hub, tx, _ctx, mut notes) = rig_noting(true);
        tx.send(engine_status(true, false)).await.unwrap();
        let mut failed = says("k1", "API Error: overloaded");
        failed["failed"] = json!(true);
        play(&hub, &tx, vec![prompt("u1", "go"), failed]).await;
        tx.send(engine_status(false, false)).await.unwrap();
        settle(&hub, &tx).await;
        let now = hub.now().unwrap();
        assert_eq!((now.busy, now.turn.error.as_deref()), (false, Some("API Error: overloaded")));
        assert!(note_kinds(&mut notes).is_empty());
    }

    #[tokio::test]
    async fn a_subagent_is_told_apart_from_a_shell() {
        let (hub, tx, _) = rig_with(None);
        for (kinds, now) in [(&["shell"][..], (true, false)), (&["shell", "agent"], (true, true)), (&[], (false, false))] {
            tx.send(EngineMsg::Tasks(kinds.iter().map(|k| json!({"id":k,"kind":k})).collect())).await.unwrap();
            settle(&hub, &tx).await;
            assert_eq!(hub.now().map(|n| (n.background, n.subagent)), Some(now), "{kinds:?}");
        }
        tx.send(EngineMsg::Tasks(vec![json!({"id":"a","kind":"agent","waits":true})])).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(hub.now().map(|n| (n.background, n.subagent)), Some((true, false)), "only what it left running runs");
    }

    #[tokio::test]
    async fn a_replayed_codex_conversation_still_asks_and_a_reset_says_nothing_until_it_is_read() {
        let (tx, rx) = mpsc::channel(64);
        let engine = FakeEngine { calls: Calls::default(), sent: Sent::Confirmed, slow: None, has: u64::MAX, fails: false };
        let hub = Hub::spawn_with("codex", engine, rx, Arc::new(LogBuffer::new()), "cdash-a".into(), None);
        tx.send(EngineMsg::Ready).await.unwrap();
        tx.send(EngineMsg::Reset).await.unwrap();
        play(&hub, &tx, vec![prompt("u1", "go"), says("k1", "Merge it?")]).await; // no end: Codex replays none
        assert_eq!(hub.now(), None);
        tx.send(EngineMsg::Ready).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(hub.now().unwrap().turn.question.as_deref(), Some("Merge it?"));
    }

    #[tokio::test]
    async fn a_replayed_turn_that_waits_for_an_answer_has_not_ended() {
        let (tx, rx) = mpsc::channel(64);
        let engine = FakeEngine { calls: Calls::default(), sent: Sent::Confirmed, slow: None, has: u64::MAX, fails: false };
        let hub = Hub::spawn_with("opencode", engine, rx, Arc::new(LogBuffer::new()), "cdash-a".into(), None);
        tx.send(engine_status(false, true)).await.unwrap(); // OpenCode is not `working` while it waits
        let mut asked = says("k1", "Shall I?");
        asked["ts"] = json!("2026-12-20T10:00:00Z");
        play(&hub, &tx, vec![prompt("u1", "go"), asked]).await;
        tx.send(EngineMsg::Ready).await.unwrap();
        settle(&hub, &tx).await;
        let now = hub.now().unwrap();
        assert_eq!((now.busy, now.turn.ended, now.turn.question), (true, None, None));
    }

    #[tokio::test]
    async fn older_pages_come_from_the_source_and_a_position_older_than_the_window_starts_over() {
        let (hub, tx, _) = rig_history();
        for i in 0..2100 { tx.send(EngineMsg::Ev(prompt(&format!("u{i}"), "x"))).await.unwrap(); }
        settle(&hub, &tx).await;
        let page: Value = serde_json::from_str(&hub.command(ClientFrame::Page { before: 101, limit: Some(50) }).await.unwrap()).unwrap();
        assert_eq!((page["events"][0]["seq"].as_u64(), page["events"][0]["ev"]["n"].as_u64()), (Some(1), Some(1)), "re-read from the source, a full page for one read");
        let epoch = serde_json::from_str::<Value>(&hub.subscribe(None, None).await.unwrap().backlog[0]).unwrap()["epoch"].as_str().unwrap().to_string();
        let old = hub.subscribe(Some(10), Some(epoch)).await.unwrap();
        assert_eq!(serde_json::from_str::<Value>(&old.backlog[0]).unwrap()["reset"], true);
    }

    #[tokio::test]
    async fn what_the_agent_says_itself_is_a_line_of_the_chat_and_no_reply() {
        let (hub, tx, _ctx, mut notes) = rig_noting(true);
        let events = |frames: Vec<Value>| -> Vec<(u64, Value)> {
            frames.into_iter().filter(|f| f["t"] == "ev").map(|f| (f["seq"].as_u64().unwrap(), f["ev"].clone())).collect()
        };
        let backlog = |s: Subscription| -> Vec<Value> { s.backlog.iter().map(|f| serde_json::from_str(f).unwrap()).collect() };
        // As the page draws a reply, but marked: nothing has finished.
        let line = json!({"type":"assistant","own":true,"message":{"role":"assistant","content":[{"type":"text","text":"Not started. Try again?"}]}});

        // Before any message.
        settle(&hub, &tx).await;
        let idle = hub.now().unwrap();
        hub.say("Not started. Try again?".into()).await;
        assert_eq!(events(backlog(hub.subscribe(None, None).await.unwrap())), [(1, line.clone())]);
        assert_eq!(hub.now().unwrap(), idle, "no turn began");

        // While the user's own first message is being answered.
        play(&hub, &tx, vec![prompt("u1", "hello")]).await;
        let mut looks = hub.subscribe(None, None).await.unwrap();
        let epoch = serde_json::from_str::<Value>(&looks.backlog[0]).unwrap()["epoch"].as_str().unwrap().to_string();
        let runs = hub.now().unwrap();
        hub.say("Not started. Try again?".into()).await;
        settle(&hub, &tx).await;
        assert_eq!(frames(&mut looks), [json!({"t":"ev","seq":3,"ev":line})], "who looks sees it at once");
        assert_eq!(events(backlog(hub.subscribe(Some(2), Some(epoch)).await.unwrap())), [(3, line.clone())], "who was away for a moment gets it");
        assert_eq!(hub.now().unwrap(), runs, "neither an end nor a reply");
        assert!(note_kinds(&mut notes).is_empty());

        // The turn ends as it would have, without a question; so it does when a rewind has it read again.
        play(&hub, &tx, vec![result("s1")]).await;
        assert_eq!((note_kinds(&mut notes), hub.now().unwrap().turn.question), (vec!["done"], None));
        play(&hub, &tx, vec![prompt("u2", "b"), says("k2", "ok"), result("s2"), cut(Some("s1"))]).await;
        assert_eq!(hub.now().unwrap().turn.question, None);
        assert_eq!(events(backlog(hub.subscribe(None, None).await.unwrap())).len(), 4);
    }
    #[tokio::test]
    async fn what_the_agent_says_itself_does_not_wait_for_a_history_that_is_never_read() {
        let (hub, tx, calls) = build("cdash-a", None, Sent::Unconfirmed, None, false, u64::MAX, false);
        let sent = async |cid: &str| reply(hub.command(send(cid, "hi")).await);
        let looks = tokio::spawn({ let hub = hub.clone(); async move { hub.subscribe(None, None).await.unwrap() } });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!looks.is_finished());
        hub.say("Not started.".into()).await;
        let mut looks = tokio::time::timeout(Duration::from_secs(10), looks).await.expect("still waits").unwrap();
        assert!(looks.backlog[1].contains("Not started."), "{:?}", looks.backlog);
        let no = |cid: &str| json!({"t":"ack","cid":cid,"status":"refused","error":"this session is not ready; use Terminal"});
        assert_eq!(sent("c1").await, no("c1"), "it takes no message yet: Claude may show its login");
        tx.send(engine_status(true, false)).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(sent("c2").await, no("c2"), "nor for later");
        tx.send(engine_status(false, false)).await.unwrap();
        settle(&hub, &tx).await;
        frames(&mut looks);
        assert_eq!(*calls.lock().unwrap(), [""; 0]);
        // Who comes later, as by a tap on the note, is answered too.
        let later = tokio::time::timeout(Duration::from_secs(10), hub.subscribe(None, None)).await.expect("waits for good").unwrap();
        assert!(later.backlog[1].contains("Not started."), "{:?}", later.backlog);
        // It does get ready after all.
        play(&hub, &tx, vec![prompt("u1", "a")]).await;
        assert!(frames(&mut looks).iter().all(|f| f["t"] != "ev"), "nothing old goes by while it is read");
        tx.send(EngineMsg::Ready).await.unwrap();
        play(&hub, &tx, vec![prompt("u2", "b")]).await;
        let f = frames(&mut looks);
        assert_eq!((f[0]["t"].as_str(), f[0]["reset"].as_bool()), (Some("hello"), Some(true)));
        assert!(f[1]["ev"].to_string().contains("Not started."), "{f:?}");
        assert_eq!(f.iter().filter(|f| f["t"] == "ev").map(|f| f["seq"].as_u64().unwrap()).collect::<Vec<_>>(), [1, 2, 3], "each once");
        assert_eq!(sent("c3").await["status"], "sent");
        // Another conversation has a history to wait for again.
        tx.send(EngineMsg::Reset).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(sent("c4").await["status"], "sent", "as after any /clear");
        let opening = tokio::spawn({ let hub = hub.clone(); async move { hub.subscribe(None, None).await.unwrap() } });
        play(&hub, &tx, vec![prompt("n1", "a")]).await;
        assert!(!opening.is_finished());
        tx.send(EngineMsg::Ready).await.unwrap();
        assert_eq!(opening.await.unwrap().backlog.len(), 3, "hello, the event, state: the line went with its conversation");
    }
    #[tokio::test]
    async fn what_the_agent_says_itself_is_found_once_and_at_its_place_after_it_left_memory() {
        let (hub, tx, _) = rig_history();
        play(&hub, &tx, vec![prompt("u1", "x")]).await;
        hub.say("Not started, old friend.".into()).await;
        settle(&hub, &tx).await;
        play(&hub, &tx, vec![prompt("u2", "x")]).await;
        assert_eq!(find(&hub, "not started", 4).await["seqs"], json!([2]), "in memory");
        for i in 0..WINDOW { tx.send(EngineMsg::Ev(prompt(&format!("n{i}"), "x"))).await.unwrap(); } // positions 1 to 3 leave memory
        settle(&hub, &tx).await;
        assert_eq!(find(&hub, "not started", 2004).await["seqs"], json!([2]));
        assert_eq!(find(&hub, "not started", 2).await["seqs"], json!([]), "only below `before`");
        assert_eq!(find(&hub, "old", 4).await["seqs"], json!([1, 2, 3]), "in order, and the source's second event is at 3");
        let page = reply(hub.command(ClientFrame::Page { before: 4, limit: None }).await);
        let shown: Vec<(u64, Option<u64>)> = page["events"].as_array().unwrap().iter().map(|e| (e["seq"].as_u64().unwrap(), e["ev"]["n"].as_u64())).collect();
        assert_eq!(shown, [(1, Some(1)), (2, None), (3, Some(2))]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_retract_the_hub_appended_keeps_its_position_in_an_older_page() {
        let (hub, tx, _) = rig_history();
        hub.command(send("c1", "first")).await;
        tx.send(engine_status(true, false)).await.unwrap();
        tx.send(EngineMsg::Ev(prompt("u1", "first"))).await.unwrap();
        settle(&hub, &tx).await;
        hub.command(ClientFrame::Stop).await;
        tx.send(engine_status(false, false)).await.unwrap();
        tokio::time::sleep(STOP_SETTLE + Duration::from_millis(300)).await; // the retract lands at position 2
        for i in 0..=WINDOW { tx.send(EngineMsg::Ev(answer(&format!("k{i}")))).await.unwrap(); } // positions 1 to 3 leave memory
        settle(&hub, &tx).await;
        let page: Value = serde_json::from_str(&hub.command(ClientFrame::Page { before: 4, limit: Some(3) }).await.unwrap()).unwrap();
        let got: Vec<(u64, Value)> = page["events"].as_array().unwrap().iter()
            .map(|e| (e["seq"].as_u64().unwrap(), if e["ev"]["subtype"] == "retract" { json!("retract") } else { e["ev"]["n"].clone() })).collect();
        assert_eq!(got, [(1, json!(1)), (2, json!("retract")), (3, json!(2))], "the engine's own numbers skip what the hub added");
    }

    #[tokio::test]
    async fn a_page_across_the_window_edge_joins_the_source_and_memory() {
        let (hub, tx, _) = rig_history();
        for i in 0..2100 { tx.send(EngineMsg::Ev(prompt(&format!("u{i}"), "x"))).await.unwrap(); }
        settle(&hub, &tx).await;
        let page: Value = serde_json::from_str(&hub.command(ClientFrame::Page { before: 120, limit: Some(50) }).await.unwrap()).unwrap();
        let ev = page["events"].as_array().unwrap();
        assert_eq!(ev.iter().map(|e| e["seq"].as_u64().unwrap()).collect::<Vec<_>>(), (70..=119).collect::<Vec<_>>());
        assert_eq!((ev[0]["ev"]["n"].as_u64(), ev[30]["ev"]["n"].as_u64(), ev[31]["ev"]["uuid"].as_str()), (Some(70), Some(100), Some("u100")));
        assert_eq!(page["more"], true);
    }

    #[tokio::test]
    async fn a_source_that_comes_up_short_ends_paging() {
        let (hub, tx, _) = rig_history_to(60); // a transcript cut short since it was read
        for i in 0..2100 { tx.send(EngineMsg::Ev(prompt(&format!("u{i}"), "x"))).await.unwrap(); }
        settle(&hub, &tx).await;
        let page: Value = serde_json::from_str(&hub.command(ClientFrame::Page { before: 101, limit: Some(50) }).await.unwrap()).unwrap();
        assert_eq!(page["more"], false, "asking again would loop on the same short page");
    }

    async fn find(hub: &Hub, text: &str, before: u64) -> Value {
        reply(hub.command(ClientFrame::Find { id: "7".into(), text: text.into(), before }).await)
    }
    #[test]
    fn folding_ignores_case_marks_and_line_breaks() {
        assert_eq!(fold("**Relay**\n  `TimeOut`"), "relay timeout");
    }
    #[tokio::test]
    async fn find_sees_prompts_and_replies_and_nothing_else() {
        let (hub, tx, _) = rig();
        let said = |uuid: &str, block: Value| json!({"type":"assistant","uuid":uuid,"message":{"id":uuid,"role":"assistant","content":[block]}});
        for e in [
            prompt("u1", "Relay timeout"),
            said("k1", json!({"type":"tool_use","id":"t1","name":"Bash","input":{"command":"relay timeout"}})),
            json!({"type":"user","uuid":"r1","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"relay timeout"}]}}),
            said("k2", json!({"type":"text","text":"the **relay**\ntimeout"})),
            prompt("u2", "relay timeout"),
        ] { tx.send(EngineMsg::Ev(e)).await.unwrap(); }
        settle(&hub, &tx).await;
        assert_eq!(find(&hub, " relay TIMEOUT ", 5).await, json!({"t":"found","id":"7","seqs":[1,4],"ok":true}));
        assert_eq!(find(&hub, " ` ", 5).await["seqs"], json!([]), "nothing to look for");
        assert_eq!(serde_json::from_str::<Value>(&hub.subscribe(None, None).await.unwrap().backlog[0]).unwrap()["find"], true, "a page asks only an agent that says so");
    }
    #[tokio::test(start_paused = true)]
    async fn find_leaves_out_a_prompt_that_was_taken_back() {
        let (hub, tx, _) = rig();
        hub.command(send("c1", "first")).await;
        tx.send(engine_status(true, false)).await.unwrap();
        tx.send(EngineMsg::Ev(prompt("u1", "first"))).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(find(&hub, "first", 2).await["seqs"], json!([1]));
        hub.command(ClientFrame::Stop).await;
        tx.send(engine_status(false, false)).await.unwrap();
        tokio::time::sleep(STOP_SETTLE + Duration::from_millis(300)).await; // the retract lands at position 2, past `before`
        assert_eq!(find(&hub, "first", 2).await["seqs"], json!([]));
    }
    #[tokio::test]
    async fn find_joins_the_source_and_memory() {
        let (hub, tx, _) = rig_history();
        for i in 0..2100 { tx.send(EngineMsg::Ev(prompt(&format!("u{i}"), "x"))).await.unwrap(); }
        settle(&hub, &tx).await;
        assert_eq!(find(&hub, "old 10", 2101).await["seqs"], json!([10, 100]), "1 to 100 left memory");
        assert_eq!(find(&hub, "old 10", 100).await["seqs"], json!([10]));
        assert_eq!(find(&hub, "x", 103).await["seqs"], json!([101, 102]));
    }
    #[tokio::test(start_paused = true)]
    async fn find_counts_the_hubs_own_events_in_a_position() {
        let (hub, tx, _) = rig_history();
        hub.command(send("c1", "first")).await;
        tx.send(engine_status(true, false)).await.unwrap();
        tx.send(EngineMsg::Ev(prompt("u1", "first"))).await.unwrap();
        settle(&hub, &tx).await;
        hub.command(ClientFrame::Stop).await;
        tx.send(engine_status(false, false)).await.unwrap();
        tokio::time::sleep(STOP_SETTLE + Duration::from_millis(300)).await; // the retract lands at position 2
        for i in 0..=WINDOW { tx.send(EngineMsg::Ev(answer(&format!("k{i}")))).await.unwrap(); } // positions 1 to 3 leave memory
        settle(&hub, &tx).await;
        assert_eq!(find(&hub, "old", 4).await["seqs"], json!([1, 3]), "the source's second event is at 3");
    }
    #[tokio::test]
    async fn find_says_when_the_source_came_up_short() {
        let (hub, tx, _) = rig_history_to(60);
        for i in 0..2100 { tx.send(EngineMsg::Ev(prompt(&format!("u{i}"), "x"))).await.unwrap(); }
        settle(&hub, &tx).await;
        let f = find(&hub, "x", 103).await;
        assert_eq!((&f["seqs"], &f["ok"]), (&json!([101, 102]), &json!(false)));
    }

    #[tokio::test]
    async fn a_cut_truncates_after_its_anchor_and_reloads_every_client() {
        let (hub, tx, _) = rig();
        log6(&hub, &tx).await;
        let mut sub = hub.subscribe(None, None).await.unwrap();
        let old: Value = serde_json::from_str(&sub.backlog[0]).unwrap();
        tx.send(EngineMsg::Ev(cut(Some("s1")))).await.unwrap();
        tx.send(EngineMsg::Ev(prompt("u3", "c"))).await.unwrap();
        settle(&hub, &tx).await;
        let f = frames(&mut sub);
        assert_eq!((f[0]["t"].as_str(), f[0]["reset"].as_bool(), f[0]["head"].as_u64()), (Some("hello"), Some(true), Some(3)));
        assert_ne!(f[0]["epoch"], old["epoch"]);
        assert_eq!(f[1..4].iter().map(|x| x["ev"]["uuid"].as_str().unwrap()).collect::<Vec<_>>(), ["u1", "k1", "s1"]);
        assert_eq!(f[4]["t"], "state");
        assert_eq!((f[5]["seq"].as_u64(), f[5]["ev"]["uuid"].as_str()), (Some(4), Some("u3")), "the cut itself is not stored");
    }
    #[tokio::test]
    async fn a_cut_that_removes_nothing_or_cannot_be_placed_changes_nothing() {
        let (hub, tx, _) = rig();
        log6(&hub, &tx).await;
        let mut sub = hub.subscribe(None, None).await.unwrap();
        for after in [Some("s2"), Some("not-in-this-log")] { tx.send(EngineMsg::Ev(cut(after))).await.unwrap(); }
        settle(&hub, &tx).await;
        assert!(frames(&mut sub).is_empty(), "no new epoch, no reload, nothing hidden");
    }
    #[tokio::test]
    async fn a_cut_keeps_pending_and_held_messages() {
        let (hub, tx, _) = rig();
        log6(&hub, &tx).await;
        hub.command(send("c1", "next")).await;
        tx.send(EngineMsg::Status { working: true, waiting: false, waiting_for: None }).await.unwrap();
        settle(&hub, &tx).await;
        hub.command(send("c2", "later")).await;
        let mut sub = hub.subscribe(None, None).await.unwrap();
        tx.send(EngineMsg::Ev(cut(Some("s1")))).await.unwrap();
        tx.send(EngineMsg::Ev(prompt("u3", "next"))).await.unwrap();
        settle(&hub, &tx).await;
        let f = frames(&mut sub);
        assert_eq!(f.iter().find(|x| x["ev"]["uuid"] == "u3").unwrap()["ev"]["cid"], "c1", "the prompt after a cut still confirms it");
        assert_eq!(f.iter().rev().find(|x| x["t"] == "state").unwrap()["held"][0]["text"], "later");
    }
    #[tokio::test]
    async fn usage_and_tasks_are_state_not_history_and_a_reset_clears_them() {
        let (hub, tx, _) = rig();
        let st = last_state(&hub.subscribe(None, None).await.unwrap());
        assert_eq!((st["usage"].clone(), st["tasks"].clone()), (Value::Null, json!([])), "keys always present");
        tx.send(EngineMsg::Usage(json!({"cwd":"/w","context":{"used":5,"window":null}}))).await.unwrap();
        tx.send(EngineMsg::Tasks(vec![json!({"id":"b1","kind":"shell","title":"sleep 60","started":"2026-11-13T10:00:00Z"})])).await.unwrap();
        settle(&hub, &tx).await;
        let s = hub.subscribe(None, None).await.unwrap();
        assert_eq!((last_state(&s)["usage"]["cwd"].as_str(), last_state(&s)["tasks"][0]["id"].as_str()), (Some("/w"), Some("b1")));
        assert_eq!(serde_json::from_str::<Value>(&s.backlog[0]).unwrap()["head"], 0, "snapshots are not events");
        assert_eq!(hub.folder().await.as_deref(), Some("/w"));
        tx.send(EngineMsg::Reset).await.unwrap();
        tx.send(EngineMsg::Ready).await.unwrap();
        settle(&hub, &tx).await;
        let st = last_state(&hub.subscribe(None, None).await.unwrap());
        assert_eq!((st["usage"].clone(), st["tasks"].clone(), hub.folder().await), (Value::Null, json!([]), None));
        tx.send(EngineMsg::Tasks(vec![json!({"id":"b2","kind":"shell","title":"sleep 60","started":"2026-11-13T10:00:00Z"})])).await.unwrap();
        tx.send(EngineMsg::Ended).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(last_state(&hub.subscribe(None, None).await.unwrap())["tasks"], json!([]), "an ended session runs nothing");
    }
    fn agent_ev(state: &str, id: &str, ts: &str) -> Value {
        json!({"type":"cdash","subtype":"agent","state":state,"agent":id,"ts":ts})
    }
    /// The main session was asked to pass `text` on to the subagent `id`.
    fn passes(uuid: &str, id: &str, text: &str) -> Value {
        prompt(uuid, &pass_on(id, None, text))
    }
    #[tokio::test]
    async fn the_state_names_agents_and_waits() {
        let (hub, tx, _) = rig();
        let state = || async { last_state(&hub.subscribe(None, None).await.unwrap()) };
        let st = state().await;
        assert_eq!((&st["agents"], &st["waits"], st.get("sub")), (&json!(false), &json!([]), Some(&Value::Null)), "keys always present");
        let wait = json!({"id":"a1","call":"toolu_a","title":"Alpha loop","started":"2026-12-30T10:00:00Z"});
        let task = |id: &str, kind: &str| json!({"id":id,"kind":kind,"title":"x","started":null});
        tx.send(EngineMsg::Agents(true)).await.unwrap();
        let stopped = json!({"id":"a0","call":"toolu_0","stopped":true});
        tx.send(EngineMsg::Waits(vec![wait.clone(), stopped.clone()])).await.unwrap();
        tx.send(EngineMsg::Tasks(vec![task("b1", "shell"), task("a2", "agent")])).await.unwrap();
        settle(&hub, &tx).await;
        let st = state().await;
        assert_eq!((&st["agents"], &st["waits"], st["tasks"].as_array().unwrap().len()), (&json!(true), &json!([wait, stopped]), 2));
        let a = hub.agents();
        assert_eq!((a.can, a.asking, &a.running, &a.waits), (true, false, &vec![task("a2", "agent")], &vec![wait]));
        tx.send(EngineMsg::Status { working: false, waiting: true, waiting_for: Some("dialog open".into()) }).await.unwrap();
        settle(&hub, &tx).await;
        assert!(!hub.agents().asking, "a menu the user opened asks nothing");
        tx.send(EngineMsg::Status { working: false, waiting: true, waiting_for: Some("permission prompt".into()) }).await.unwrap();
        settle(&hub, &tx).await;
        assert!(hub.agents().asking);
        tx.send(EngineMsg::Ended).await.unwrap();
        settle(&hub, &tx).await;
        let a = hub.agents();
        assert_eq!((a.running.len(), a.waits.len(), &state().await["waits"]), (0, 0, &json!([stopped])), "an ended session runs nothing");
        let (this, other) = (hub_epoch(), hub_epoch());
        assert!(this[..BOOT] == other[..BOOT] && this != other, "one agent, two hubs");
    }
    #[tokio::test]
    async fn agents_collects_ends_and_passed_messages() {
        let (hub, tx, _) = rig();
        play(&hub, &tx, vec![
            passes("u1", "a1", "one"), agent_ev("told", "a1", "T1"), agent_ev("started", "a1", "T1"), agent_ev("ended", "a1", "T2"),
            passes("u2", "a1", "two\n\nlines"), prompt("u3", "The user has a message for you"), passes("u4", "a2", "three"), agent_ev("ended", "a1", "T3"),
        ]).await;
        let a = hub.agents();
        assert_eq!(a.ended, HashMap::from([("a1".into(), "T3".into())]), "the last end counts");
        assert_eq!(a.passed, HashMap::from([("a1".into(), vec!["one".into(), "two\n\nlines".into()]), ("a2".into(), vec!["three".into()])]));
        let s = hub.subscribe(None, None).await.unwrap();
        assert_eq!(serde_json::from_str::<Value>(&s.backlog[0]).unwrap()["head"], 8, "each is an event of the chat");
        play(&hub, &tx, (0..MAX_AGENTS).map(|i| agent_ev("ended", &format!("b{i}"), &format!("U{i:03}"))).collect()).await;
        play(&hub, &tx, (0..MAX_AGENTS - 1).map(|i| passes(&format!("v{i}"), "b1", "x")).collect()).await;
        let a = hub.agents();
        assert_eq!((a.ended.len(), a.ended.contains_key("a1")), (MAX_AGENTS, false), "the oldest end goes first");
        assert_eq!((a.passed.get("a1"), a.passed["a2"].len(), a.passed["b1"].len()), (None, 1, MAX_AGENTS - 1), "and the oldest messages");
    }
    #[tokio::test]
    async fn a_reset_forgets_them() {
        let (hub, tx, _) = rig();
        tx.send(EngineMsg::Agents(true)).await.unwrap();
        tx.send(EngineMsg::Waits(vec![json!({"id":"a1"})])).await.unwrap();
        tx.send(EngineMsg::Tasks(vec![json!({"id":"a2","kind":"agent"})])).await.unwrap();
        play(&hub, &tx, vec![passes("u1", "a1", "one"), agent_ev("ended", "a1", "T1")]).await;
        assert_ne!(*hub.agents(), Agents { can: true, ..Agents::default() });
        tx.send(EngineMsg::Reset).await.unwrap();
        tx.send(EngineMsg::Ready).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(*hub.agents(), Agents { can: true, ..Agents::default() }, "the new conversation's can be opened too");
        assert_eq!(last_state(&hub.subscribe(None, None).await.unwrap())["waits"], json!([]));
    }
    type Outcome = oneshot::Receiver<Result<(), String>>;
    /// Asks for `text` to be passed on to the subagent `id`.
    async fn passing(hub: &Hub, id: &str, text: &str) -> Outcome {
        match hub.to_agent(id, text).await {
            Ok(Mail::Passing(rx)) => rx,
            r => panic!("not passed on: {r:?}"),
        }
    }
    /// What became of it so far.
    fn outcome(rx: &mut Outcome) -> Option<Result<(), String>> {
        rx.try_recv().ok()
    }
    #[tokio::test]
    async fn an_open_question_refuses_as_in_the_main_chat() {
        let (hub, tx, calls) = rig();
        tx.send(engine_status(false, true)).await.unwrap();
        tx.send(EngineMsg::Asks(vec![plan_ask("p1")])).await.unwrap();
        settle(&hub, &tx).await;
        for id in ["direct", "a1"] {
            assert_eq!(hub.to_agent(id, "hi").await.unwrap_err(), "answer the card first");
        }
        assert!(calls.lock().unwrap().is_empty(), "nothing is typed");
        tx.send(EngineMsg::Ended).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(hub.to_agent("a1", "hi").await.unwrap_err(), "session ended");
    }
    #[tokio::test(start_paused = true)]
    async fn nothing_is_typed_to_a_subagent_while_a_stop_settles() {
        let (hub, tx, calls) = rig();
        hub.command(send("c1", "first")).await;
        tx.send(engine_status(true, false)).await.unwrap();
        settle(&hub, &tx).await;
        hub.command(ClientFrame::Stop).await;
        assert_eq!(hub.to_agent("direct", "hi").await.unwrap_err(), "stopping; send again in a moment");
        assert_eq!(*calls.lock().unwrap(), ["send:first:false", "stop"]);
        // In the middle of a turn no prompt is open, before and after the session went idle.
        for idle in [false, true] {
            let (hub, tx, calls) = rig();
            tx.send(engine_status(true, false)).await.unwrap();
            play(&hub, &tx, vec![prompt("u0", "work"), answer("k0")]).await;
            hub.command(ClientFrame::Stop).await;
            if idle {
                tx.send(engine_status(false, false)).await.unwrap();
                tx.send(turn_end("interrupted")).await.unwrap();
                settle(&hub, &tx).await;
            }
            for id in ["direct", "a1"] {
                assert_eq!(hub.to_agent(id, "hi").await.map(|_| ()), Err("stopping; send again in a moment".into()), "{id}, idle: {idle}");
            }
            assert_eq!(*calls.lock().unwrap(), ["stop"]);
        }
    }
    #[tokio::test(start_paused = true)]
    async fn what_is_typed_after_a_stop_is_not_the_prompt_it_hands_back() {
        let (hub, tx, calls) = rig();
        let mut page = hub.subscribe(None, None).await.unwrap();
        tx.send(engine_status(true, false)).await.unwrap();
        play(&hub, &tx, vec![prompt("u0", "work"), answer("k0")]).await;
        hub.command(ClientFrame::Stop).await;
        tx.send(engine_status(false, false)).await.unwrap();
        tx.send(turn_end("interrupted")).await.unwrap();
        settle(&hub, &tx).await;
        hub.command(send("c1", "next")).await;
        tokio::time::sleep(STOP_SETTLE + Duration::from_secs(1)).await;
        assert!(!frames(&mut page).iter().any(|f| f["status"] == "returned"));
        assert_eq!(*calls.lock().unwrap(), ["stop", "send:next:false"], "and nobody clears the input box");
        assert_eq!(hub.to_agent("a1", "hi").await.map(|_| ()), Ok(()), "the Stop is over");
    }
    #[tokio::test]
    async fn passing_on_goes_out_at_once_also_while_busy() {
        let (hub, tx, calls) = rig();
        let mut page = hub.subscribe(None, None).await.unwrap();
        assert!(matches!(hub.to_agent("direct", "hi").await, Ok(Mail::Typed)));
        passing(&hub, "a1", "one").await;
        tx.send(engine_status(true, false)).await.unwrap();
        settle(&hub, &tx).await;
        passing(&hub, "a1", "two").await;
        let (one, two) = (pass_on("a1", None, "one"), pass_on("a1", None, "two"));
        assert_eq!(*calls.lock().unwrap(), ["to:direct:hi".into(), "to:a1:one".into(), format!("send:{one}:false"), "to:a1:two".into(), format!("send:{two}:true")]);
        // The main chat shows it as any prompt, and no page is told of a message that it does not know.
        play(&hub, &tx, vec![prompt("u1", &one)]).await;
        let f = frames(&mut page);
        assert!(f.iter().filter(|f| f["t"] == "state").all(|f| f["held"] == json!([])), "never held");
        let shown = f.iter().find(|f| f["t"] == "ev").unwrap();
        assert_eq!((&shown["ev"]["message"]["content"], shown["ev"].get("cid")), (&json!(one), None));
    }
    #[tokio::test(start_paused = true)]
    async fn no_page_gets_an_ack_for_what_is_passed_on() {
        for ending in ["never shown", "reset", "stopped", "ended"] {
            let (hub, tx, _) = rig();
            let mut page = hub.subscribe(None, None).await.unwrap();
            let mut rx = passing(&hub, "a1", "one").await;
            match ending {
                "reset" => tx.send(EngineMsg::Reset).await.unwrap(),
                "stopped" => drop(hub.command(ClientFrame::Stop).await),
                "ended" => tx.send(EngineMsg::Ended).await.unwrap(),
                _ => {}
            }
            tokio::time::sleep(CONFIRM_AFTER + Duration::from_secs(1)).await;
            assert!(!frames(&mut page).iter().any(|f| f["t"] == "ack"), "{ending}");
            assert_eq!(outcome(&mut rx), Some(Err(if ending == "ended" { "session ended" } else { NOT_PASSED }.into())), "{ending}");
        }
    }
    #[tokio::test]
    async fn told_after_the_prompt_was_read_means_passed() {
        let (hub, tx, _) = rig();
        let (mut one, mut other) = (passing(&hub, "a1", "one").await, passing(&hub, "a2", "one").await);
        play(&hub, &tx, vec![passes("u1", "a1", "one"), passes("u2", "a2", "one"), agent_ev("told", "a1", "T1")]).await;
        assert_eq!((outcome(&mut one), outcome(&mut other)), (Some(Ok(())), None), "also when it was reworded: nobody compares the text");
        play(&hub, &tx, vec![agent_ev("told", "a2", "T2")]).await;
        assert_eq!(outcome(&mut other), Some(Ok(())));
        // Claude's record shows a pasted path or an image's token in it otherwise than it was typed.
        let mut odd = passing(&hub, "a1", "why is [Image #1] so dark?").await;
        play(&hub, &tx, vec![passes("u3", "a1", "why is so dark?"), agent_ev("told", "a1", "T3")]).await;
        assert_eq!(outcome(&mut odd), Some(Ok(())));
    }
    #[tokio::test]
    async fn told_before_the_prompt_was_read_means_nothing() {
        let (hub, tx, _) = rig();
        let mut rx = passing(&hub, "a1", "one").await;
        play(&hub, &tx, vec![agent_ev("told", "a1", "T1")]).await;
        assert_eq!(outcome(&mut rx), None, "the main session had something to say itself");
        play(&hub, &tx, vec![passes("u1", "a1", "one"), agent_ev("told", "a1", "T2")]).await;
        assert_eq!(outcome(&mut rx), Some(Ok(())));
    }
    #[tokio::test]
    async fn two_equal_messages_are_two_requests() {
        let (hub, tx, _) = rig();
        let (mut first, mut second) = (passing(&hub, "a1", "go on").await, passing(&hub, "a1", "go on").await);
        play(&hub, &tx, vec![passes("u1", "a1", "go on"), agent_ev("told", "a1", "T1")]).await;
        assert_eq!((outcome(&mut first), outcome(&mut second)), (Some(Ok(())), None));
        play(&hub, &tx, vec![passes("u2", "a1", "go on"), result("s1")]).await;
        assert_eq!(outcome(&mut second), Some(Err(NOT_PASSED.into())));
    }
    #[tokio::test]
    async fn the_turn_ends_without_a_word_to_it() {
        let (hub, tx, _) = rig();
        tx.send(engine_status(true, false)).await.unwrap();
        settle(&hub, &tx).await;
        let mut rx = passing(&hub, "a1", "one").await;
        play(&hub, &tx, vec![result("s1")]).await;
        assert_eq!(outcome(&mut rx), None, "a turn that ended before the prompt was read does not count");
        play(&hub, &tx, vec![passes("u1", "a1", "one"), answer("k1"), agent_ev("told", "a2", "T1"), result("s2")]).await;
        assert_eq!(outcome(&mut rx), Some(Err(NOT_PASSED.into())));
    }
    #[tokio::test]
    async fn a_message_that_went_to_another_agent_says_so() {
        // Codex's events have the title.
        let told = |id: &str| {
            let mut ev = agent_ev("told", id, "T1");
            ev["title"] = json!(format!("the {id}"));
            ev
        };
        let (hub, tx, _) = rig();
        let mut rx = passing(&hub, "a1", "one").await;
        play(&hub, &tx, vec![told("a3"), passes("u1", "a1", "one"), told("a2")]).await;
        assert_eq!(outcome(&mut rx), None, "the right one can still follow in this turn; sent again it would arrive twice");
        play(&hub, &tx, vec![result("s1")]).await;
        assert_eq!(outcome(&mut rx), Some(Err("The main session passed it to another agent: the a2".into())));
        let mut rx = passing(&hub, "a1", "two").await;
        play(&hub, &tx, vec![passes("u2", "a1", "two"), told("a2"), told("a1"), result("s2")]).await;
        assert_eq!(outcome(&mut rx), Some(Ok(())));
        // One of two open requests was for that one.
        let (mut one, mut two) = (passing(&hub, "a1", "three").await, passing(&hub, "a2", "four").await);
        play(&hub, &tx, vec![passes("u3", "a1", "three"), passes("u4", "a2", "four"), told("a2"), result("s3")]).await;
        assert_eq!((outcome(&mut one), outcome(&mut two)), (Some(Err(NOT_PASSED.into())), Some(Ok(()))));
    }
    #[tokio::test(start_paused = true)]
    async fn an_idle_session_that_stays_quiet_passes_nothing_on_any_more() {
        // Claude mostly writes no end after an API error, and none for a prompt taken back in Terminal. `false`: the
        // request itself never arrived.
        for read in [true, false] {
            let (hub, tx, _) = rig();
            let mut rx = passing(&hub, "a1", "one").await;
            tx.send(engine_status(true, false)).await.unwrap();
            if read {
                play(&hub, &tx, vec![passes("u1", "a1", "one")]).await;
            }
            tokio::time::sleep(Duration::from_secs(600)).await;
            assert_eq!(outcome(&mut rx), None, "a turn takes as long as it takes");
            tx.send(engine_status(false, true)).await.unwrap();
            tokio::time::sleep(Duration::from_secs(600)).await;
            assert_eq!(outcome(&mut rx), None, "the session waits for its user");
            tx.send(engine_status(false, false)).await.unwrap();
            tokio::time::sleep(CONFIRM_AFTER - Duration::from_secs(1)).await;
            assert_eq!(outcome(&mut rx), None);
            let mut later = passing(&hub, "a1", "two").await;
            tokio::time::sleep(Duration::from_secs(2)).await;
            assert_eq!((outcome(&mut rx), outcome(&mut later)), (Some(Err(NOT_PASSED.into())), None), "{read}: the later one has its own time");
            tokio::time::sleep(CONFIRM_AFTER).await;
            assert_eq!(outcome(&mut later), Some(Err(NOT_PASSED.into())));
        }
    }
    #[tokio::test(start_paused = true)]
    async fn what_happened_while_the_hub_was_busy_counts_first() {
        // Often enough: which of the hub's inputs comes first is up to chance.
        for _ in 0..20 {
            let (hub, tx, _) = rig_slow(CONFIRM_AFTER + Duration::from_secs(1));
            let mut rx = passing(&hub, "a1", "one").await;
            // The session reads it while the hub types the next one.
            let (_next, ()) = tokio::join!(passing(&hub, "a2", "two"), async {
                tokio::time::sleep(Duration::from_secs(1)).await;
                tx.send(engine_status(true, false)).await.unwrap();
                tx.send(EngineMsg::Ev(passes("u1", "a1", "one"))).await.unwrap();
            });
            tokio::time::sleep(TICK * 2).await;
            assert_eq!(outcome(&mut rx), None, "its turn is running");
        }
    }
    #[tokio::test]
    async fn a_main_chat_has_nothing_to_forget() {
        let (hub, tx, calls) = rig();
        tx.send(engine_status(true, false)).await.unwrap();
        settle(&hub, &tx).await;
        hub.command(send("c1", "later")).await;
        assert!(hub.command(ClientFrame::Forget { cid: "c1".into() }).await.is_none());
        let state = last_state(&hub.subscribe(None, None).await.unwrap());
        assert_eq!((&state["held"][0]["text"], &state["sub"]), (&json!("later"), &Value::Null));
        assert!(calls.lock().unwrap().is_empty());
    }
    #[tokio::test(start_paused = true)]
    async fn stop_or_the_sessions_end_fails_what_is_under_way() {
        let (hub, tx, _) = rig();
        // Stopped in the middle of the turn.
        let mut rx = passing(&hub, "a1", "one").await;
        play(&hub, &tx, vec![passes("u1", "a1", "one"), answer("k1"), json!({"type":"result","subtype":"interrupted"})]).await;
        assert_eq!(outcome(&mut rx), Some(Err(NOT_PASSED.into())));
        // Stopped before any reply: the prompt is taken back.
        let (mut kept, mut back) = (passing(&hub, "a1", "two").await, passing(&hub, "a1", "two").await);
        play(&hub, &tx, vec![passes("u2", "a1", "two")]).await;
        hub.command(ClientFrame::Stop).await;
        tokio::time::sleep(STOP_SETTLE + Duration::from_millis(300)).await;
        assert_eq!((outcome(&mut kept), outcome(&mut back)), (None, Some(Err(NOT_PASSED.into()))), "one prompt, one request");
        for (end, error) in [(EngineMsg::Reset, NOT_PASSED), (EngineMsg::Ended, "session ended")] {
            let (hub, tx, _) = rig();
            let (mut read, mut unread) = (passing(&hub, "a1", "one").await, passing(&hub, "a2", "two").await);
            play(&hub, &tx, vec![passes("u1", "a1", "one")]).await;
            tx.send(end).await.unwrap();
            settle(&hub, &tx).await;
            assert_eq!((outcome(&mut read), outcome(&mut unread)), (Some(Err(error.into())), Some(Err(error.into()))));
        }
    }

    #[tokio::test]
    async fn an_agent_that_ends_does_not_move_the_time_since_when_the_user_is_needed() {
        let (hub, tx, _ctx, _notes) = rig_noting(false);
        let mut asked = says("k1", "Shall I?");
        asked["ts"] = json!("2026-12-20T10:00:00Z");
        for m in [EngineMsg::Ev(asked), EngineMsg::Ready, EngineMsg::Ev(agent_ev("ended", "a1", "2026-12-20T11:00:00Z")), EngineMsg::Asks(vec![plan_ask("p1")])] {
            tx.send(m).await.unwrap();
        }
        settle(&hub, &tx).await;
        assert_eq!(hub.now().unwrap().blocked.unwrap().since, 1_797_760_800_000.0, "the history's last event, not the subagent's end");
    }
    #[tokio::test]
    async fn a_root_cut_cuts_everything_in_memory_and_nothing_once_events_left_it() {
        let head = |s: Subscription| serde_json::from_str::<Value>(&s.backlog[0]).unwrap()["head"].clone();
        let (hub, tx, _) = rig();
        log6(&hub, &tx).await;
        tx.send(EngineMsg::Ev(cut(None))).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(head(hub.subscribe(None, None).await.unwrap()), 0, "the whole log goes");
        let (hub, tx, _) = rig();
        for i in 0..=WINDOW { tx.send(EngineMsg::Ev(answer(&format!("k{i}")))).await.unwrap(); } // position 1 leaves memory
        tx.send(EngineMsg::Ev(cut(None))).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(head(hub.subscribe(None, None).await.unwrap()), WINDOW + 1, "the start is not in memory: nothing goes");
    }
    #[tokio::test(start_paused = true)]
    async fn a_cut_at_a_retracted_prompt_keeps_the_prompt_not_the_retract() {
        let (hub, tx, _) = rig();
        hub.command(send("c1", "first")).await;
        tx.send(engine_status(true, false)).await.unwrap();
        tx.send(EngineMsg::Ev(prompt("u1", "first"))).await.unwrap();
        settle(&hub, &tx).await;
        hub.command(ClientFrame::Stop).await;
        tx.send(engine_status(false, false)).await.unwrap();
        tokio::time::sleep(STOP_SETTLE + Duration::from_millis(300)).await; // the retract, also uuid u1, lands at position 2
        tx.send(EngineMsg::Ev(cut(Some("u1")))).await.unwrap();
        settle(&hub, &tx).await;
        let b: Vec<Value> = hub.subscribe(None, None).await.unwrap().backlog.iter().map(|f| serde_json::from_str(f).unwrap()).collect();
        assert_eq!(b[0]["head"], 1, "a retract names the prompt it withdraws; it is not the anchor");
        assert_eq!(b[1]["ev"]["uuid"], "u1");
    }
    #[tokio::test]
    async fn the_checklist_is_the_latest_kept_todo_and_a_reset_clears_it() {
        let (hub, tx, _) = rig();
        let todo = |uuid: &str, text: &str| json!({"type":"cdash","subtype":"todo","uuid":uuid,"items":[{"text":text,"status":"pending"}]});
        let todo_now = || async { last_state(&hub.subscribe(None, None).await.unwrap())["todo"].clone() };
        assert_eq!(todo_now().await, Value::Null);
        log6(&hub, &tx).await;
        for e in [todo("t1", "first"), result("s3"), todo("t2", "second")] { tx.send(EngineMsg::Ev(e)).await.unwrap(); }
        settle(&hub, &tx).await;
        assert_eq!(todo_now().await[0]["text"], "second");
        tx.send(EngineMsg::Ev(cut(Some("s3")))).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(todo_now().await[0]["text"], "first", "the cut list goes, the one before it is back");
        tx.send(EngineMsg::Ev(cut(Some("s1")))).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(todo_now().await, Value::Null);
        tx.send(EngineMsg::Ev(todo("t3", "third"))).await.unwrap();
        tx.send(EngineMsg::Reset).await.unwrap();
        tx.send(EngineMsg::Ready).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(todo_now().await, Value::Null);
    }

    fn rewind(uuid: &str) -> ClientFrame { ClientFrame::Rewind { uuid: uuid.into(), files: true } }
    #[tokio::test]
    async fn rewind_runs_only_while_idle_cuts_at_the_prompt_and_reloads_clients_once() {
        let (hub, tx, calls) = rig();
        log6(&hub, &tx).await;
        tx.send(EngineMsg::Status { working: true, waiting: false, waiting_for: None }).await.unwrap();
        settle(&hub, &tx).await;
        let busy = reply(hub.command(rewind("u2")).await);
        assert_eq!((busy["ok"].as_bool(), busy["error"].as_str()), (Some(false), Some("Stop the turn or wait for it to finish")));
        tx.send(EngineMsg::Status { working: false, waiting: false, waiting_for: None }).await.unwrap();
        settle(&hub, &tx).await;
        let mut sub = hub.subscribe(None, None).await.unwrap();
        assert_eq!(reply(hub.command(rewind("u2")).await), json!({"t":"rewound","uuid":"u2","ok":true,"text":"text of u2","attachments":0}));
        assert_eq!(*calls.lock().unwrap(), ["rewind:u2:true"], "nothing reached the engine while busy");
        let f = frames(&mut sub);
        assert_eq!((f[0]["t"].as_str(), f[0]["head"].as_u64()), (Some("hello"), Some(3)), "cut before the prompt");
        tx.send(EngineMsg::Ev(cut(Some("s1")))).await.unwrap();             // the next prompt makes the tap cut at the same place
        tx.send(EngineMsg::Ev(prompt("u3", "two, edited"))).await.unwrap();
        settle(&hub, &tx).await;
        let g = frames(&mut sub);
        assert!(!g.iter().any(|x| x["t"] == "hello"), "a chat rewind followed by its prompt reloads clients once");
        assert_eq!(g.iter().find(|x| x["t"] == "ev").unwrap()["seq"], 4);
    }
    #[tokio::test]
    async fn a_failed_unknown_or_steered_rewind_leaves_the_conversation_alone() {
        let (hub, tx, calls) = rig_failing();
        log6(&hub, &tx).await;
        let failed = reply(hub.command(rewind("u2")).await);
        assert_eq!((failed["ok"].as_bool(), failed["error"].as_str()), (Some(false), Some("rewind failed; use Terminal")));
        assert_eq!(reply(hub.command(rewind("zz")).await)["error"], "not in this conversation");
        let mut steered = prompt("s9", "steered");
        steered["src"] = json!("steer");
        tx.send(EngineMsg::Ev(steered)).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(reply(hub.command(rewind("s9")).await)["error"], "this prompt cannot be rewound");
        assert_eq!(*calls.lock().unwrap(), ["rewind:u2:true"]);
        assert_eq!(serde_json::from_str::<Value>(&hub.subscribe(None, None).await.unwrap().backlog[0]).unwrap()["head"], 7);
        let (hub, tx, _) = rig();
        let mut p = prompt("u1", "a");
        p["files"] = json!([{"kind":"file","name":"a.pdf"},{"kind":"image","ref":"ab","mime":"image/png"}]);
        tx.send(EngineMsg::Ev(p)).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(reply(hub.command(rewind("u1")).await)["attachments"], 2);
    }
    #[tokio::test]
    async fn a_rewind_also_cuts_the_queued_row_that_announced_its_prompt() {
        let (hub, tx, _) = rig();
        for e in [prompt("u1", "a"), answer("k1"), json!({"type":"cdash","subtype":"queued","text":"b"}), prompt("u2", "b")] { tx.send(EngineMsg::Ev(e)).await.unwrap(); }
        settle(&hub, &tx).await;
        assert_eq!(reply(hub.command(rewind("u2")).await)["ok"], true);
        let mut sub = hub.subscribe(None, None).await.unwrap();
        assert_eq!(serde_json::from_str::<Value>(&sub.backlog[0]).unwrap()["head"], 2);
        tx.send(EngineMsg::Ev(cut(Some("k1")))).await.unwrap(); // the tap's cut when the edited prompt lands
        settle(&hub, &tx).await;
        assert!(!frames(&mut sub).iter().any(|x| x["t"] == "hello"), "the tap's cut removes nothing more");
        assert_eq!(serde_json::from_str::<Value>(&hub.subscribe(None, None).await.unwrap().backlog[0]).unwrap()["head"], 2);
    }
    #[tokio::test]
    async fn a_rewind_right_after_a_send_waits_for_that_prompt() {
        let (hub, tx, calls) = rig();
        log6(&hub, &tx).await;
        assert_eq!(reply(hub.command(send("c1", "next")).await)["status"], "sent");
        let r = reply(hub.command(rewind("u2")).await);
        assert_eq!((r["ok"].as_bool(), r["error"].as_str()), (Some(false), Some("Stop the turn or wait for it to finish")));
        assert_eq!(reply(hub.command(ClientFrame::RewindUndo).await)["ok"], false);
        assert_eq!(*calls.lock().unwrap(), ["send:next:false"], "neither reached the engine");
    }
    #[tokio::test]
    async fn undo_reaches_the_engine_only_while_idle() {
        let (hub, tx, calls) = rig();
        tx.send(EngineMsg::Status { working: true, waiting: false, waiting_for: None }).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(reply(hub.command(ClientFrame::RewindUndo).await)["ok"], false);
        tx.send(EngineMsg::Status { working: false, waiting: false, waiting_for: None }).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(reply(hub.command(ClientFrame::RewindUndo).await), json!({"t":"rewound","uuid":null,"ok":true}));
        assert_eq!(*calls.lock().unwrap(), ["undo"]);
    }

    #[tokio::test]
    async fn a_side_question_never_touches_the_log_or_the_queue() {
        let (hub, tx, calls) = rig();
        log6(&hub, &tx).await;
        tx.send(engine_status(true, false)).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(reply(hub.command(send("c1", "later")).await)["status"], "held");
        let before = last_state(&hub.subscribe(None, None).await.unwrap());
        let mut sub = hub.subscribe(None, None).await.unwrap();
        let mut rx = hub.aside("q1".into(), "  why?\u{1b}  ".into()).await.unwrap();
        let first = rx.recv().await.unwrap();
        assert_eq!((first.text.as_str(), first.done), ("re: why?", false), "sanitised, then passed through");
        assert!(rx.recv().await.unwrap().done);
        assert_eq!(hub.aside("q2".into(), " \n ".into()).await.err().as_deref(), Some("empty message"));
        hub.aside_cancel("q1".into()).await;
        settle(&hub, &tx).await;
        assert!(frames(&mut sub).is_empty(), "no frame reaches the hub's clients");
        let after = hub.subscribe(None, None).await.unwrap();
        assert_eq!(serde_json::from_str::<Value>(&after.backlog[0]).unwrap()["head"], 6);
        assert_eq!((last_state(&after)["held"].clone(), before["held"][0]["text"].as_str()), (before["held"].clone(), Some("later")));
        assert_eq!(*calls.lock().unwrap(), ["aside:q1:why?", "aside_cancel:q1"]);
        tx.send(EngineMsg::Ended).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(hub.aside("q3".into(), "why?".into()).await.err().as_deref(), Some("session ended"));
        assert_eq!(calls.lock().unwrap().len(), 2, "an ended session never reaches the engine");
    }

    #[tokio::test]
    async fn the_engine_hears_how_many_clients_are_attached() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        struct Watched(Arc<AtomicUsize>);
        impl Engine for Watched {
            async fn send(&self, _: &str, _: bool, _: &str, _: &[Attachment]) -> Result<Sent, NotSent> { Ok(Sent::Unconfirmed) }
            async fn stop(&self) -> Result<(), String> { Ok(()) }
            async fn watchers(&self, n: usize) { self.0.store(n, Ordering::Relaxed); }
        }
        let n = Arc::new(AtomicUsize::new(9));
        let (tx, rx) = tokio::sync::mpsc::channel(8);
        tx.send(EngineMsg::Ready).await.unwrap();
        let hub = Hub::spawn("claude", Watched(n.clone()), rx, Arc::new(crate::host::log::LogBuffer::new()), "cdash-a".into());
        let (a, b) = (hub.subscribe(None, None).await.unwrap(), hub.subscribe(None, None).await.unwrap());
        assert_eq!(n.load(Ordering::Relaxed), 2, "told before the subscriber hears back, not at the next tick");
        drop((a, b));
        crate::chat::tmux_io::tests::eventually("none attached", || n.load(Ordering::Relaxed) == 0).await;
    }
    #[tokio::test]
    async fn asks_settings_and_hooks_are_state_and_always_present() {
        let (hub, tx, _) = rig();
        let last = |s: Subscription| serde_json::from_str::<Value>(s.backlog.last().unwrap()).unwrap();
        let st = last(hub.subscribe(None, None).await.unwrap());
        assert_eq!((&st["asks"], &st["settings"], &st["hooks"]), (&json!([]), &json!({}), &json!(true)));
        assert!(st.get("waiting_for").is_some(), "Part 4's key stays");
        tx.send(EngineMsg::Asks(vec![plan_ask("a1")])).await.unwrap();
        tx.send(EngineMsg::Settings(json!({"model":"m","effort":"high","plan":true,"agent":null,"variant":null}))).await.unwrap();
        settle(&hub, &tx).await;
        let st = last(hub.subscribe(None, None).await.unwrap());
        assert_eq!((st["asks"][0]["id"].as_str(), st["settings"]["effort"].as_str()), (Some("a1"), Some("high")));
    }
    #[tokio::test]
    async fn only_a_pending_ask_reaches_the_engine_and_a_bad_answer_does_not() {
        let (hub, tx, calls) = rig();
        let ans = |id: &str, c: &str| ClientFrame::Answer { id: id.into(), choice: Some(c.into()), text: None, answers: None };
        assert_eq!(reply(hub.command(ans("gone", "yes")).await), json!({"t":"answered","id":"gone","ok":false,"error":"already answered"}));
        tx.send(EngineMsg::Asks(vec![plan_ask("a1")])).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(reply(hub.command(ans("a1", "maybe")).await)["error"], "not a valid answer");
        assert_eq!(reply(hub.command(ans("a1", "yes")).await), json!({"t":"answered","id":"a1","ok":true}));
        assert_eq!(*calls.lock().unwrap(), ["answer:a1:yes"]);
    }
    #[tokio::test]
    async fn waiting_refuses_sends_with_the_card_or_the_terminal_message() {
        let (hub, tx, _) = rig();
        tx.send(EngineMsg::Status { working: false, waiting: true, waiting_for: Some("permission prompt".into()) }).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(reply(hub.command(send("c1", "x")).await)["error"], "answer in Terminal first");
        tx.send(EngineMsg::Asks(vec![plan_ask("a1")])).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(reply(hub.command(send("c2", "x")).await)["error"], "answer the card first");
    }
    #[tokio::test]
    async fn set_and_menu_reply_with_what_the_engine_said() {
        let (hub, _tx, calls) = rig();
        assert_eq!(reply(hub.command(ClientFrame::Set { what: "plan".into(), value: json!(true) }).await), json!({"t":"set","ok":true}));
        assert_eq!(reply(hub.command(ClientFrame::Set { what: "nope".into(), value: json!(1) }).await), json!({"t":"set","ok":false,"error":"not here"}));
        assert_eq!(reply(hub.command(ClientFrame::Menu).await), json!({"t":"menu","commands":[{"name":"compact"}],"models":[],"efforts":[],"agents":[]}));
        assert_eq!(*calls.lock().unwrap(), ["set:plan:true", "set:nope:1"]);
    }
    #[tokio::test]
    async fn a_setting_is_refused_while_a_send_could_be_refused() {
        let (hub, tx, calls) = rig();
        tx.send(EngineMsg::Status { working: false, waiting: true, waiting_for: Some("permission prompt".into()) }).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(reply(hub.command(ClientFrame::Set { what: "model".into(), value: json!("opus") }).await), json!({"t":"set","ok":false,"error":"answer in Terminal first"}));
        tx.send(EngineMsg::Status { working: false, waiting: false, waiting_for: None }).await.unwrap();
        settle(&hub, &tx).await;
        hub.command(send("c1", "hello")).await; // pending: Claude may not show it as working yet
        assert_eq!(reply(hub.command(ClientFrame::Set { what: "model".into(), value: json!("opus") }).await)["ok"], false, "/model would join the prompt");
        assert!(!calls.lock().unwrap().iter().any(|c| c.starts_with("set:")), "{:?}", calls.lock().unwrap());
    }
    #[tokio::test]
    async fn codex_and_opencode_settings_change_mid_turn() {
        let calls = Calls::default();
        let (tx, rx) = tokio::sync::mpsc::channel(64);
        let engine = FakeEngine { calls: calls.clone(), sent: Sent::Confirmed, slow: None, has: u64::MAX, fails: false };
        let hub = Hub::spawn_with("codex", engine, rx, Arc::new(crate::host::log::LogBuffer::new()), "cdash-c".into(), None);
        tx.send(EngineMsg::Ready).await.unwrap();
        tx.send(EngineMsg::Status { working: true, waiting: false, waiting_for: None }).await.unwrap();
        settle(&hub, &tx).await;
        assert_eq!(reply(hub.command(ClientFrame::Set { what: "model".into(), value: json!("gpt-mini") }).await), json!({"t":"set","ok":true}), "an API call, no keys typed");
    }
    #[tokio::test]
    async fn a_command_the_engine_ran_itself_is_done_and_leaves_nothing_pending() {
        let (hub, _tx, calls) = rig_sending(Sent::Done);
        assert_eq!(reply(hub.command(send("c1", "/compact")).await)["status"], "done");
        hub.command(ClientFrame::Stop).await;
        assert_eq!(*calls.lock().unwrap(), ["send:/compact:false"], "nothing pending: Stop interrupts nothing");
    }
    #[tokio::test]
    async fn a_confirmed_path_that_starts_with_a_slash_is_sent_and_stays_pending() {
        let (hub, _tx, calls) = rig_sending(Sent::Confirmed);
        assert_eq!(reply(hub.command(send("c1", "/mnt/x")).await)["status"], "sent");
        hub.command(ClientFrame::Stop).await;
        assert_eq!(*calls.lock().unwrap(), ["send:/mnt/x:false", "stop"], "still pending: Stop reaches the engine");
    }
}
