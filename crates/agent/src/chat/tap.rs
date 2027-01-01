//! Claude Code transcript lines to chat events. Pure: no I/O, never panics.
//!
//! The record shapes are internal to Claude Code (checked on 2.1.322, see
//! `CLAUDE_FINDINGS.md`). Anything not understood produces nothing.

use super::media::{split_attached, MAX_FILES};
use super::CAP;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::hash::{BuildHasher, BuildHasherDefault, DefaultHasher};

/// Only the fields the rules read; serde skips the rest, so a multi-megabyte
/// `api-request-blob` costs a scan, not an allocation.
#[derive(Deserialize)]
struct Rec {
    #[serde(rename = "type", default)]
    kind: String,
    subtype: Option<String>,
    uuid: Option<String>,
    #[serde(rename = "parentUuid")]
    parent: Option<String>,
    /// A compact boundary's `null` parent hides the record it follows; this names it.
    #[serde(rename = "logicalParentUuid")]
    logical_parent: Option<String>,
    /// A compact boundary's details: `preservedSegment.headUuid` names the first message it kept.
    #[serde(rename = "compactMetadata")]
    compact_metadata: Option<Value>,
    #[serde(rename = "isSidechain", default)]
    sidechain: Option<bool>,
    #[serde(rename = "isMeta", default)]
    meta: Option<bool>,
    /// The summary written after compaction: context for the model, not a prompt.
    #[serde(rename = "isCompactSummary", default)]
    compact: Option<bool>,
    #[serde(rename = "isVisibleInTranscriptOnly", default)]
    transcript_only: Option<bool>,
    #[serde(rename = "promptSource")]
    source: Option<String>,
    /// Who sent a message to a subagent; an attachment has its own.
    #[serde(default)]
    origin: Value,
    operation: Option<String>,
    content: Option<Value>,
    attachment: Option<Value>,
    message: Option<Value>,
    #[serde(rename = "durationMs")]
    duration: Option<Value>,
    #[serde(rename = "isApiErrorMessage", default)]
    api_error: Option<bool>,
    timestamp: Option<String>,
    cwd: Option<String>,
    #[serde(rename = "toolUseResult")]
    tool_use_result: Option<Value>,
}

/// A main-chain record: its parent, and the uuid of the last event emitted at
/// or before it, which is where a branch from it cuts the log back to.
struct Node {
    parent: Option<String>,
    anchor: Option<String>,
    /// Where a Claude resumed after a compaction starts: its boundary, or the first message it kept.
    boundary: bool,
}

/// A prompt Claude's rewind selector lists (Claude Code 2.1.325): typed and
/// queued prompts, image prompts, `!` commands, messages absorbed mid-turn and
/// slash commands recorded as a prompt (`/compact`), but not task-notification
/// turns or commands recorded as `system` (`/rename`, `/context`).
#[derive(Clone, Debug, PartialEq)]
pub struct Listed {
    pub uuid: String,
    /// What chat shows; for a `!` command, what the selector shows.
    pub text: String,
    /// As recorded, with paste and image tokens.
    pub raw: String,
    pub pasted: bool,
    pub images: bool,
    /// The first row a Claude resumed after a compaction lists: it lists nothing before it.
    pub after_compact: bool,
}

/// Whose record a `Tap` reads.
#[derive(Clone, Copy, Default, PartialEq)]
enum Whose {
    #[default]
    Main,
    /// A subagent's, before its task.
    New { fork: bool },
    Sub,
}

#[derive(Default)]
pub struct Tap {
    whose: Whose,
    open: bool,
    seen: usize,
    understood: bool,
    /// The last main-chain assistant record was an API error message.
    api_error: bool,
    // ponytail: one map entry per record for the conversation's life (~150 bytes each); forget entries before the last compaction if memory ever shows it.
    nodes: HashMap<String, Node>,
    last_main: Option<String>,
    anchor: Option<String>,
    /// The listed prompts by uuid, on any branch.
    prompts: HashMap<String, Listed>,
    /// Tool calls whose results tell us something, oldest first.
    calls: Vec<Call>,
    /// The `Agent` calls that ended without saying whom they had started, as after a Stop.
    stopped: Vec<String>,
    todo: Vec<Item>,
    tasks: Vec<Value>,
    /// The subagents, for those that are started again or go on unlisted.
    known: Vec<Known>,
    cwd: Option<String>,
    model: Option<String>,
    /// input, output, cache_read, cache_write; the message id last counted.
    tokens: Option<[u64; 4]>,
    counted: Option<String>,
    used: Option<u64>,
}

struct Known {
    id: String,
    title: String,
    /// The hash of its last queued notification.
    note: Option<u64>,
}

struct Item {
    id: Option<String>,
    text: String,
    status: String,
}

struct Call {
    id: String,
    name: String,
    input: Value,
    at: Option<String>,
}

// Transcript content is untrusted: each list a session keeps is bounded.
const MAX_CALLS: usize = 64;
const MAX_TASKS: usize = 50;
const MAX_TODOS: usize = 100;
pub(super) const MAX_AGENTS: usize = 500;
const STATUSES: [&str; 3] = ["pending", "in_progress", "completed"];

// ponytail: one entry per model family, each read from a status-line sample; unknown models show tokens only.
const WINDOWS: &[(&str, u64)] = &[("claude-opus-5-5", 1_000_000), ("claude-sonnet-5-5", 1_000_000), ("claude-fable-5-2", 1_000_000), ("claude-haiku-5-5", 1_000_000)];

pub fn context_window(model: &str) -> Option<u64> {
    WINDOWS.iter().find(|(p, _)| model.strip_prefix(p).is_some_and(|rest| rest.is_empty() || rest.starts_with('-'))).map(|&(_, w)| w)
}

fn clip(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// A task id arrives as a string or a number.
fn id_of(v: &Value) -> Option<String> {
    v.as_str().map(|s| clip(s, 80)).or_else(|| v.as_u64().map(|n| n.to_string()))
}

impl Tap {
    /// For a subagent's own file, from its first line on: the first prompt is the task.
    /// A `fork`'s starts with the main session's reply, which is left out.
    pub fn sub(fork: bool) -> Tap {
        Tap { whose: Whose::New { fork }, ..Tap::default() }
    }

    pub fn usage(&self) -> Value {
        let model = self.model.as_deref();
        let context = self.used.map(|used| json!({"used":used,"window":model.and_then(context_window)}));
        let tokens = self.tokens.map(|[input, output, cache_read, cache_write]| json!({"input":input,"output":output,"cache_read":cache_read,"cache_write":cache_write}));
        json!({"cwd":self.cwd,"model":model,"context":context,"tokens":tokens,"cost":null})
    }

    pub fn tasks(&self) -> Vec<Value> {
        self.tasks.clone()
    }

    fn todo_event(&self) -> Value {
        let items: Vec<Value> = self.todo.iter().map(|i| json!({"text":i.text,"status":i.status})).collect();
        json!({"type":"cdash","subtype":"todo","items":items})
    }

    /// The `Agent` calls without a result, oldest first: their id, description and start.
    pub fn open_agents(&self) -> Vec<(String, String, Option<String>)> {
        let open = self.calls.iter().filter(|c| c.name == "Agent");
        open.map(|c| (c.id.clone(), clip(c.input["description"].as_str().unwrap_or(""), 80), c.at.clone())).collect()
    }

    /// The `Agent` calls that ended without naming a subagent, oldest first.
    pub fn stopped_agents(&self) -> &[String] {
        &self.stopped
    }

    fn stopped(&mut self, call: String) {
        if self.stopped.len() >= MAX_CALLS {
            self.stopped.remove(0);
        }
        self.stopped.push(call);
    }

    /// A subagent that was not listed yet gives its event; `call` is the `Agent` call that started it.
    fn start_task(&mut self, id: String, kind: &str, title: &str, started: Option<&String>, call: Option<&str>) -> Option<Value> {
        if self.tasks.iter().any(|t| t["id"] == id.as_str()) {
            return None;
        }
        if self.tasks.len() >= MAX_TASKS {
            self.tasks.remove(0);
        }
        let ev = (kind == "agent").then(|| started_event(&id, title, call));
        self.tasks.push(json!({"id":id,"kind":kind,"title":clip(title, 80),"started":started}));
        ev
    }

    fn end_task(&mut self, id: &str) -> Option<Value> {
        let at = self.tasks.iter().position(|t| t["id"] == id)?;
        (self.tasks.remove(at)["kind"] == "agent").then(|| agent_event("ended", id))
    }

    /// `<task-notification>` text, wherever it was recorded: a finished task ends. An agent whose own
    /// background work still runs is `completed` too, but may go on, and then notifies again. It may also never
    /// do so (a server it left running), hence `waits`. A Monitor that expires says so in an event, without a status.
    /// So does one that read a message as it ended: no record says that it went on, so it ends unlisted. `first` is
    /// false for a notification that was in an earlier record too. Claude sometimes queues the same one twice within
    /// a second: that is one end.
    fn notified(&mut self, text: &str, first: bool) -> Vec<Value> {
        let mut out = Vec::new();
        for chunk in text.split("<task-notification>").skip(1) {
            let done = between(chunk, "<status>", "</status>").is_some_and(|s| ["completed", "failed", "killed", "stopped"].contains(&s.trim()));
            let waits = between(chunk, "<summary>", "</summary>").is_some_and(|s| s.trim().ends_with("is waiting on its own background work"));
            let expired = between(chunk, "<event>", "</event>").is_some_and(|s| s.trim_start().starts_with("[Monitor expired"));
            let Some(id) = between(chunk, "<task-id>", "</task-id>").map(str::trim) else { continue };
            if done && waits {
                self.tasks.iter_mut().filter(|t| t["id"] == id).for_each(|t| t["waits"] = json!(true));
            } else if done || expired {
                let note = BuildHasherDefault::<DefaultHasher>::default().hash_one(chunk);
                let known = self.known.iter_mut().find(|k| first && k.id == id);
                let unlisted = known.is_some_and(|k| k.note.replace(note) != Some(note));
                out.extend(self.end_task(id).or_else(|| unlisted.then(|| agent_event("ended", id))));
            }
        }
        out
    }

    /// What a record tells us beyond its events: usage, the checklist, running tasks and subagents.
    fn facts(&mut self, r: &Rec) -> Vec<Value> {
        let mut out = Vec::new();
        match r.kind.as_str() {
            "assistant" => self.assistant_facts(r, &mut out),
            "user" => match r.message.as_ref().map(|m| &m["content"]) {
                Some(Value::Array(blocks)) => blocks.iter().filter(|b| b["type"] == "tool_result").for_each(|b| self.result_facts(r, b, &mut out)),
                Some(Value::String(text)) => out = self.notified(text, false),
                _ => {}
            },
            "queue-operation" if r.operation.as_deref() == Some("enqueue") => {
                if let Some(t) = r.content.as_ref().and_then(Value::as_str) {
                    out = self.notified(t, true);
                }
            }
            "attachment" => {
                let a = r.attachment.as_ref().unwrap_or(&Value::Null);
                match a["type"].as_str() {
                    Some("queued_command") => out = self.notified(a["prompt"].as_str().unwrap_or(""), false),
                    Some("task_status") if a["status"] == "running" => {
                        if let Some(id) = id_of(&a["taskId"]) {
                            let kind = if a["taskType"] == "local_bash" { "shell" } else { "agent" };
                            let title = a["description"].as_str().or(a["shell"]["command"].as_str()).unwrap_or("");
                            out.extend(self.start_task(id, kind, title, r.timestamp.as_ref(), None));
                        }
                    }
                    _ => {}
                }
            }
            _ => {}
        }
        out
    }

    fn assistant_facts(&mut self, r: &Rec, out: &mut Vec<Value>) {
        let Some(m) = &r.message else { return };
        if m["model"] != "<synthetic>" && m["usage"].is_object() {
            let n = |k: &str| m["usage"][k].as_u64().unwrap_or(0);
            let (input, output, read, write) = (n("input_tokens"), n("output_tokens"), n("cache_read_input_tokens"), n("cache_creation_input_tokens"));
            // A reply split over records repeats its usage: count it once.
            // Non-adjacent repeats do not occur (0 in 24,064 records checked); adjacent dedupe suffices.
            let id = m["id"].as_str();
            if id.is_none() || id != self.counted.as_deref() {
                self.counted = id.map(String::from);
                let t = self.tokens.get_or_insert([0; 4]);
                for (slot, v) in t.iter_mut().zip([input, output, read, write]) {
                    *slot = slot.saturating_add(v);
                }
            }
            self.used = Some(input.saturating_add(read).saturating_add(write));
            self.model = m["model"].as_str().map(|s| clip(s, 80));
        }
        for b in m["content"].as_array().into_iter().flatten().filter(|b| b["type"] == "tool_use") {
            let (Some(id), Some(name)) = (b["id"].as_str(), b["name"].as_str()) else { continue };
            if name == "TodoWrite" {
                self.todo = b["input"]["todos"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .take(MAX_TODOS)
                    .map(|t| Item {
                        id: None,
                        text: clip(t["content"].as_str().unwrap_or(""), 200),
                        status: t["status"].as_str().filter(|s| STATUSES.contains(s)).unwrap_or("pending").to_string(),
                    })
                    .collect();
                out.push(self.todo_event());
            } else if ["Bash", "Monitor", "Agent", "SendMessage", "TaskCreate", "TaskUpdate", "TaskStop"].contains(&name) {
                self.calls.retain(|c| c.id != id);
                if self.calls.len() >= MAX_CALLS {
                    self.calls.remove(0); // its result never came
                }
                self.calls.push(Call { id: id.to_string(), name: name.to_string(), input: b["input"].clone(), at: r.timestamp.clone() });
            }
        }
    }

    fn result_facts(&mut self, r: &Rec, b: &Value, out: &mut Vec<Value>) {
        let Some(i) = self.calls.iter().position(|c| b["tool_use_id"] == c.id.as_str()) else { return };
        let Call { id: call, name, input, at } = self.calls.remove(i);
        let res = r.tool_use_result.as_ref().unwrap_or(&Value::Null);
        let ok = b["is_error"].as_bool() != Some(true);
        match name.as_str() {
            "Bash" => {
                if let Some(id) = id_of(&res["backgroundTaskId"]) {
                    let title = input["description"].as_str().or(input["command"].as_str()).unwrap_or("");
                    self.start_task(id, "shell", title, r.timestamp.as_ref(), None);
                }
            }
            "Monitor" => {
                if let Some(id) = id_of(&res["taskId"]) {
                    self.start_task(id, "shell", input["description"].as_str().unwrap_or(""), r.timestamp.as_ref(), None);
                }
            }
            "Agent" => {
                let Some(id) = id_of(&res["agentId"]) else { return self.stopped(call) };
                let title = input["description"].as_str().unwrap_or("");
                if self.known.len() >= MAX_AGENTS {
                    self.known.remove(0);
                }
                self.known.push(Known { id: id.clone(), title: clip(title, 80), note: None });
                if res["isAsync"] == true {
                    out.extend(self.start_task(id, "agent", title, r.timestamp.as_ref(), Some(&call)));
                } else {
                    out.extend(waited_for(&id, title, at, Some(&call)));
                }
            }
            // A `msg_id` means that it went to another session.
            "SendMessage" if ok && res["success"] != false && res["msg_id"].is_null() => {
                // `to` may be a name; the result says whose.
                let Some(id) = [&res["pin"]["id"], &res["resumedAgentId"], &input["to"]].into_iter().find_map(id_of) else { return };
                out.push(agent_event("told", &id));
                let known = self.known.iter().find(|k| k.id == id).map(|k| k.title.clone());
                let title = known.unwrap_or_else(|| input["summary"].as_str().or(input["message"].as_str()).unwrap_or("").to_string());
                // It had ended or failed, and runs again.
                if !res["resumedAgentId"].is_null() {
                    self.end_task(&id); // it may be listed as one that waits
                    out.extend(self.start_task(id, "agent", &title, r.timestamp.as_ref(), None));
                } else if res["inlineHandback"].is_object() {
                    out.extend(waited_for(&id, &title, at, None));
                }
            }
            "TaskCreate" if ok => {
                if let (Some(id), true) = (id_of(&res["task"]["id"]), self.todo.len() < MAX_TODOS) {
                    let text = clip(input["subject"].as_str().unwrap_or(""), 200);
                    self.todo.push(Item { id: Some(id), text, status: "pending".into() });
                    out.push(self.todo_event());
                }
            }
            "TaskUpdate" if ok => {
                let Some(id) = id_of(&input["taskId"]) else { return };
                let Some(at) = self.todo.iter().position(|i| i.id.as_deref() == Some(&id)) else { return };
                if input["status"] == "deleted" {
                    self.todo.remove(at);
                } else {
                    let i = &mut self.todo[at];
                    if let Some(s) = input["status"].as_str().filter(|s| STATUSES.contains(s)) {
                        i.status = s.to_string();
                    }
                    if let Some(subject) = input["subject"].as_str() {
                        i.text = clip(subject, 200);
                    }
                }
                out.push(self.todo_event());
            }
            "TaskStop" => {
                if let Some(id) = id_of(&res["task_id"]) {
                    out.extend(self.end_task(&id));
                }
            }
            _ => {}
        }
    }

    /// The current branch's listed prompts, oldest first: the parents from the
    /// last main-chain record, across compactions (the selector of the Claude
    /// that compacted lists the prompts before them), up to an unknown or `null` parent.
    pub fn listed(&self) -> Vec<Listed> {
        let chain = std::iter::successors(self.last_main.as_deref(), |u| self.nodes.get(*u)?.parent.as_deref());
        let mut out: Vec<Listed> = Vec::new();
        // A parent cycle in a damaged transcript ends at the first record seen twice.
        let mut seen = std::collections::HashSet::new();
        for u in chain.take_while(|u| seen.insert(*u)) {
            out.extend(self.prompts.get(u).cloned());
            // Walking back, the row pushed last is the first from here on.
            if let Some(p) = out.last_mut().filter(|_| self.nodes.get(u).is_some_and(|n| n.boundary)) {
                p.after_compact = true;
            }
        }
        out.reverse();
        out
    }

    fn list(&mut self, r: &Rec, text: String, raw: &str, images: bool) {
        if let Some(uuid) = &r.uuid {
            let pasted = raw.contains("<pasted_content");
            self.prompts.insert(uuid.clone(), Listed { uuid: uuid.clone(), text, raw: raw.to_string(), pasted, images, after_compact: false });
        }
    }

    /// True from a prompt until the next `result` event.
    pub fn turn_open(&self) -> bool {
        self.open
    }

    /// Five `user`/`assistant` records read and none produced an event: the
    /// format changed under us, and showing nothing is better than guessing.
    pub fn blind(&self) -> bool {
        self.seen >= 5 && !self.understood
    }

    pub fn feed(&mut self, line: &str) -> Vec<Value> {
        let Ok(r) = serde_json::from_str::<Rec>(line) else { return Vec::new() };
        if r.sidechain == Some(true) && self.whose == Whose::Main {
            return Vec::new();
        }
        let sent = self.sent(&r);
        // On the main chain but never shown: bookkeeping only.
        let hidden = sent.is_none() && [r.meta, r.compact, r.transcript_only].contains(&Some(true));
        if r.cwd.is_some() {
            self.cwd.clone_from(&r.cwd);
        }
        let facts = if hidden || sent.is_some() { Vec::new() } else { self.facts(&r) };
        let mut out = match r.kind.as_str() {
            _ if hidden => Vec::new(),
            _ if sent.is_some() => sent.unwrap_or_default(),
            "queue-operation" => match (r.operation.as_deref(), r.content.as_ref().and_then(parts)) {
                (Some("enqueue"), Some((text, _))) if !injected(&text) => vec![json!({"type":"cdash","subtype":"queued","text":clean(&text).0})],
                _ => Vec::new(),
            },
            "attachment" => self.steer(&r).into_iter().collect(),
            "system" if r.subtype.as_deref() == Some("turn_duration") => {
                let subtype = if std::mem::take(&mut self.api_error) { "error_during_execution" } else { "success" };
                let mut ev = json!({"type":"result","subtype":subtype});
                if let Some(d) = r.duration.filter(Value::is_number) {
                    ev["duration_ms"] = d;
                }
                vec![ev]
            }
            "assistant" => {
                self.api_error = r.api_error == Some(true);
                assistant(&r)
            }
            "user" => match r.message.as_ref().map(|m| &m["content"]) {
                Some(Value::Array(blocks)) if is_tool_record(blocks) => tool_results(&r, blocks),
                Some(c @ Value::Array(_)) => match parts(c) {
                    Some((text, images)) if !(text.is_empty() && images.is_empty()) => self.typed(&r, &text, images),
                    _ => Vec::new(),
                },
                Some(Value::String(text)) => self.typed(&r, text, Vec::new()),
                _ => Vec::new(),
            },
            _ => Vec::new(),
        };
        out.extend(facts);
        if !hidden && (r.kind == "user" || r.kind == "assistant") {
            self.seen += 1;
            self.understood |= !out.is_empty();
        }
        for ev in out.iter_mut().filter(|e| !is_cut(e)) {
            if !ev["uuid"].is_string() {
                if let Some(u) = &r.uuid {
                    ev["uuid"] = json!(u);
                }
            }
            // A subagent the session waited for started before its record.
            if let Some(t) = r.timestamp.as_ref().filter(|_| ev["ts"].is_null()) {
                ev["ts"] = json!(t);
            }
        }
        if let Some(u) = out.iter().rev().filter(|e| !is_cut(e)).find_map(|e| e["uuid"].as_str()) {
            self.anchor = Some(u.to_string());
        }
        if let Some(u) = &r.uuid {
            // 2.1.333 can name a logical parent it never wrote (a tool hook's message); the record written before stands in.
            let logical = r.logical_parent.clone().map(|p| if self.nodes.contains_key(&p) { p } else { self.last_main.clone().unwrap_or(p) });
            let parent = r.parent.clone().or(logical);
            let mut boundary = r.subtype.as_deref() == Some("compact_boundary");
            // A compaction that kept the last messages: a Claude resumed since loads them too.
            let kept = r.compact_metadata.as_ref().and_then(|m| m["preservedSegment"]["headUuid"].as_str());
            if let Some(head) = kept.and_then(|h| self.nodes.get_mut(h)).filter(|_| boundary) {
                head.boundary = true;
                boundary = false;
            }
            self.nodes.insert(u.clone(), Node { parent, anchor: self.anchor.clone(), boundary });
            self.last_main = Some(u.clone());
        }
        for ev in &out {
            match ev["type"].as_str() {
                Some("result") => {
                    self.open = false;
                    let open: Vec<Call> = self.calls.extract_if(.., |c| c.name == "Agent").collect();
                    open.into_iter().for_each(|c| self.stopped(c.id)); // before their results
                }
                Some("user") if ev["message"]["content"].is_string() => self.open = true,
                _ => {}
            }
        }
        out
    }

    /// What a subagent was sent: its task, then messages. Their `origin` says from whom, never the text.
    /// `None`: a record to read as the main session's.
    fn sent(&mut self, r: &Rec) -> Option<Vec<Value>> {
        let (content, origin) = match (r.kind.as_str(), &r.message, &r.attachment) {
            ("user", Some(m), _) => (&m["content"], &r.origin),
            ("attachment", _, Some(a)) if a["type"] == "queued_command" => (&a["prompt"], &a["origin"]),
            _ => (&Value::Null, &Value::Null),
        };
        let (src, text, files) = match self.whose {
            Whose::Main => return None,
            Whose::New { fork } => {
                // A fork's directive stands beside a tool result, which `parts` refuses.
                let (text, files) = parts(content).unwrap_or_else(|| (flatten(content), Vec::new()));
                let task = if fork { text.split_once("Your directive:").map(|(_, task)| task) } else { Some(text.as_str()) };
                let Some(task) = task.filter(|_| r.kind == "user") else { return fork.then(Vec::new) };
                self.whose = Whose::Sub;
                ("task", task.trim().to_string(), files)
            }
            Whose::Sub => {
                let kind = origin["kind"].as_str()?;
                let (raw, mut files) = parts(content)?;
                let src = match kind {
                    "human" => "steer",
                    "coordinator" => "main",
                    "peer" => "agent",
                    "task-notification" => return Some(self.notified(&raw, true)),
                    _ => return None,
                };
                // Attachments are bare; only another agent's message has its tag there too.
                let message = if r.kind == "user" || kind == "peer" { unwrap_message(kind, &raw) } else { &raw };
                let (text, attached) = clean(message);
                files.extend(attached);
                (src, text, files)
            }
        };
        let empty = text.is_empty() && files.is_empty();
        Some(if empty { Vec::new() } else { vec![prompt_event(r.uuid.as_deref(), &text, src, files)] })
    }

    /// Rule 7: a `user` record with string content, or Part 3's image prompt.
    fn typed(&mut self, r: &Rec, raw: &str, mut files: Vec<Value>) -> Vec<Value> {
        let text = &strip_image_tokens(raw);
        let t = text.trim_start();
        if let Some(cmd) = between(t, "<bash-input>", "</bash-input>") {
            self.list(r, format!("! {}", cmd.trim()), raw, false);
            return vec![json!({"type":"cdash","subtype":"shell","uuid":r.uuid,"command":cmd.trim()})];
        }
        if let Some(stdout) = between(t, "<bash-stdout>", "</bash-stdout>") {
            let stderr = between(t, "<bash-stderr>", "</bash-stderr>").unwrap_or("");
            return vec![json!({"type":"cdash","subtype":"shell_output","uuid":r.uuid,"stdout":stdout,"stderr":stderr})];
        }
        // In a subagent's record only `origin` says that somebody wrote it: a fork in its own worktree gets a note from Claude.
        if r.source.as_deref() == Some("system") || injected(t) || self.whose != Whose::Main {
            return Vec::new();
        }
        let slash = between(t, "<command-name>", "</command-name>");
        let prompt = match slash {
            Some(name) => {
                let args = between(t, "<command-args>", "</command-args>").unwrap_or("");
                format!("{} {}", name.trim(), args.trim()).trim().to_string()
            }
            None => unwrap_pastes(text),
        };
        let (prompt, attached) = split_attached(&prompt);
        let images = !files.is_empty();
        files.extend(attached);
        self.api_error = false;
        let src = if r.source.as_deref() == Some("queued") { "queued" } else { "typed" };
        let mut out = Vec::new();
        // A prompt that does not continue from the record before it branches
        // from an older one (a rewind, or a prompt handed back unanswered).
        if let Some(node) = r.parent.as_ref().filter(|p| self.last_main.as_ref() != Some(*p)).and_then(|p| self.nodes.get(p)) {
            out.push(json!({"type":"cdash","subtype":"cut","after":node.anchor}));
        }
        let mut ev = prompt_event(r.uuid.as_deref(), prompt.trim(), src, files);
        if raw != ev["message"]["content"] {
            ev["raw"] = json!(raw);
        }
        self.list(r, prompt.trim().to_string(), raw, images);
        out.push(ev);
        out
    }

    /// Rule 3: a message Claude absorbed mid-turn has no `user` record, only this. One from a subagent or
    /// another session is marked `peer`, for `TurnReader`; chat pages do not read it.
    fn steer(&mut self, r: &Rec) -> Option<Value> {
        let a = r.attachment.as_ref()?;
        if a["type"] != "queued_command" || a["commandMode"] != "prompt" {
            return None;
        }
        let (raw, mut files) = parts(&a["prompt"])?;
        let images = !files.is_empty();
        let (text, attached) = clean(&raw);
        files.extend(attached);
        if text.is_empty() && files.is_empty() {
            return None;
        }
        self.list(r, text.clone(), &raw, images);
        let mut ev = prompt_event(r.uuid.as_deref(), &text, "steer", files);
        if a["origin"]["kind"] == "peer" {
            ev["peer"] = json!(true);
        }
        Some(ev)
    }
}

/// Claude Code records a long bracketed paste, which is how chat sends text, as
/// `<pasted_content id="N">\n…\n</pasted_content id="N">`. Replace each complete
/// block with its contents so the prompt reads, and matches, as what was sent.
/// Anything not understood is left as written.
fn unwrap_pastes(text: &str) -> String {
    const OPEN: &str = "<pasted_content id=\"";
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    let mut changed = false;
    while let Some(start) = rest.find(OPEN) {
        let after = &rest[start + OPEN.len()..];
        let Some(id_end) = after.find("\">") else { break };
        let close = format!("</pasted_content id=\"{}\">", &after[..id_end]);
        let body = &after[id_end + 2..];
        let Some(body_end) = body.find(&close) else { break };
        let inner = &body[..body_end];
        let inner = inner.strip_prefix('\n').unwrap_or(inner);
        out.push_str(&rest[..start]);
        out.push_str(inner.strip_suffix('\n').unwrap_or(inner));
        rest = &body[body_end + close.len()..];
        changed = true;
    }
    out.push_str(rest);
    if changed { out.trim().to_string() } else { out }
}

/// A message to a subagent without the words Claude Code puts around it. Without exactly these it is left as written.
fn unwrap_message<'a>(kind: &str, raw: &'a str) -> &'a str {
    let (first, last) = match kind {
        "human" => ("The user sent a new message while you were working:\n", "\n\nThis is how Claude Code surfaces messages"),
        "coordinator" => ("The coordinator sent a message while you were working:\n", "\n\nAddress this before completing your current task."),
        _ => {
            let tag = raw.strip_prefix("Another Claude session sent a message while you were working:\n").unwrap_or(raw);
            let inner = tag.strip_prefix("<agent-message from=\"").and_then(|t| t.split_once("\">")).and_then(|(_, t)| t.rsplit_once("</agent-message>"));
            return inner.map_or(raw, |(message, _)| message);
        }
    };
    raw.strip_prefix(first).and_then(|t| t.rsplit_once(last)).map_or(raw, |(message, _)| message)
}

pub(crate) fn is_cut(ev: &Value) -> bool {
    ev["type"] == "cdash" && ev["subtype"] == "cut"
}

pub(crate) fn is_agent(ev: &Value) -> bool {
    ev["type"] == "cdash" && ev["subtype"] == "agent"
}

/// What the record says of a subagent: it `started`, `ended` or was `told` something.
fn agent_event(state: &str, id: &str) -> Value {
    json!({"type":"cdash","subtype":"agent","state":state,"agent":id})
}

fn started_event(id: &str, title: &str, call: Option<&str>) -> Value {
    let mut ev = agent_event("started", id);
    ev["title"] = json!(clip(title, 80));
    if let Some(call) = call {
        ev["call"] = json!(call);
    }
    ev
}

/// A subagent the session waited for ran from the call, made `at`, to the result just read. It was never listed as running.
fn waited_for(id: &str, title: &str, at: Option<String>, call: Option<&str>) -> [Value; 2] {
    let mut started = started_event(id, title, call);
    started["ts"] = json!(at);
    [started, agent_event("ended", id)]
}

/// Text tools inject for the model's benefit; never shown as a user message.
fn injected(text: &str) -> bool {
    let t = text.trim_start();
    ["<task-notification>", "<system-reminder>", "<local-command-"].iter().any(|p| t.starts_with(p))
}

fn prompt_event(uuid: Option<&str>, text: &str, src: &str, mut files: Vec<Value>) -> Value {
    files.truncate(MAX_FILES);
    let mut ev = json!({"type":"user","uuid":uuid,"message":{"role":"user","content":text},"src":src});
    if !files.is_empty() {
        ev["files"] = Value::Array(files);
    }
    ev
}

/// A string is its own text; a block list gives its text blocks joined and its
/// base64 image blocks as `{kind:"image",mime,data}`. Anything else is `None`.
fn parts(content: &Value) -> Option<(String, Vec<Value>)> {
    let blocks = match content {
        Value::String(s) => return Some((s.clone(), Vec::new())),
        Value::Array(b) if !b.iter().any(|b| b["type"] == "tool_result") => b,
        _ => return None,
    };
    let text = blocks.iter().filter(|b| b["type"] == "text").filter_map(|b| b["text"].as_str()).collect();
    let images = blocks
        .iter()
        .filter(|b| b["type"] == "image" && b["source"]["type"] == "base64")
        .filter_map(|b| Some(json!({"kind":"image","mime":b["source"]["media_type"].as_str()?,"data":b["source"]["data"].as_str()?})))
        .collect();
    Some((text, images))
}

/// Rule 6 owns a list with a `tool_result` or the interrupt marker.
fn is_tool_record(blocks: &[Value]) -> bool {
    blocks.iter().any(|b| b["type"] == "tool_result" || b["text"].as_str().is_some_and(|t| t.starts_with("[Request interrupted by user")))
}

/// Remove each `[Image #<digits>]` and one space right after it.
fn strip_image_tokens(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find("[Image #") {
        let after = &rest[i + 8..];
        let digits = after.bytes().take_while(u8::is_ascii_digit).count();
        out.push_str(&rest[..i]);
        if digits > 0 && after[digits..].starts_with(']') {
            rest = after[digits + 1..].strip_prefix(' ').unwrap_or(&after[digits + 1..]);
        } else {
            out.push_str("[Image #");
            rest = after;
        }
    }
    out + rest
}

/// Image tokens, pastes and upload lines out; what is left is what was typed.
pub(super) fn clean(text: &str) -> (String, Vec<Value>) {
    let (t, files) = split_attached(&unwrap_pastes(&strip_image_tokens(text)));
    (t.trim().to_string(), files)
}

/// Rule 5: one event per `text`, `tool_use` or readable `thinking` block. An API error's is marked
/// `failed`, for `TurnReader`; chat pages do not read it.
fn assistant(r: &Rec) -> Vec<Value> {
    let Some(m) = &r.message else { return Vec::new() };
    let Some(blocks) = m["content"].as_array() else { return Vec::new() };
    blocks
        .iter()
        .filter_map(|b| {
            let block = match b["type"].as_str()? {
                "text" => json!({"type":"text","text":b["text"].as_str()?}),
                "thinking" => json!({"type":"thinking","thinking":Some(b["thinking"].as_str()?).filter(|t| !t.is_empty())?}),
                "tool_use" => {
                    let input = &b["input"];
                    let input = if input.to_string().len() > CAP { json!({"truncated":true}) } else { input.clone() };
                    json!({"type":"tool_use","id":b["id"],"name":b["name"],"input":input})
                }
                _ => return None,
            };
            let mut ev = json!({"type":"assistant","uuid":r.uuid,"message":{"id":m["id"],"role":"assistant","content":[block]}});
            if r.api_error == Some(true) {
                ev["failed"] = json!(true);
            }
            Some(ev)
        })
        .collect()
}

/// Rule 6: tool results, and the marker Claude writes when a turn is stopped.
fn tool_results(r: &Rec, blocks: &[Value]) -> Vec<Value> {
    blocks
        .iter()
        .filter_map(|b| match b["type"].as_str()? {
            "tool_result" => Some(json!({"type":"user","uuid":r.uuid,"message":{"role":"user","content":[{
                "type":"tool_result",
                "tool_use_id":b["tool_use_id"],
                "content":cap(&flatten(&b["content"])),
                "is_error":b["is_error"].as_bool().unwrap_or(false),
            }]}})),
            "text" if b["text"].as_str()?.starts_with("[Request interrupted by user") => {
                Some(json!({"type":"result","subtype":"interrupted"}))
            }
            _ => None,
        })
        .collect()
}

fn flatten(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts.iter().filter_map(|p| p["text"].as_str()).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    }
}

fn cap(s: &str) -> String {
    match s.char_indices().nth(CAP) {
        Some((i, _)) => s[..i].to_string(),
        None => s.to_string(),
    }
}

fn between<'a>(s: &'a str, open: &str, close: &str) -> Option<&'a str> {
    let start = s.find(open)? + open.len();
    let end = s[start..].find(close)? + start;
    Some(&s[start..end])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_turn_that_ended_on_an_api_error_ends_with_an_error_result() {
        let mut tap = Tap::default();
        let end = r#"{"type":"system","subtype":"turn_duration","durationMs":5,"uuid":"s9"}"#;
        tap.feed(r#"{"type":"user","uuid":"u9","promptSource":"typed","message":{"role":"user","content":"go"}}"#);
        tap.feed(r#"{"type":"assistant","uuid":"k9","isApiErrorMessage":true,"message":{"id":"m9","role":"assistant","content":[{"type":"text","text":"API Error: Rate limit reached"}]}}"#);
        assert_eq!(tap.feed(end)[0]["subtype"], "error_during_execution");
        assert_eq!(tap.feed(end)[0]["subtype"], "success", "reported once");
        tap.feed(r#"{"type":"assistant","uuid":"k9","isApiErrorMessage":true,"message":{"id":"m9","role":"assistant","content":[{"type":"text","text":"API Error"}]}}"#);
        tap.feed(r#"{"type":"assistant","uuid":"k10","message":{"id":"m10","role":"assistant","content":[{"type":"text","text":"ok"}]}}"#);
        assert_eq!(tap.feed(end)[0]["subtype"], "success");
    }

    fn run() -> (Vec<serde_json::Value>, Tap) {
        let mut tap = Tap::default();
        let evs = include_str!("testdata/claude.jsonl").lines().flat_map(|l| tap.feed(l)).collect();
        (evs, tap)
    }
    fn tag(e: &serde_json::Value) -> String {
        let c = &e["message"]["content"];
        match (e["type"].as_str().unwrap(), e["subtype"].as_str()) {
            ("user", _) if c.is_string() => format!("prompt:{}:{}", e["src"].as_str().unwrap(), c.as_str().unwrap()),
            ("user", _) => format!("tool_result:{}", c[0]["tool_use_id"].as_str().unwrap()),
            ("assistant", _) => format!("assistant:{}", c[0]["type"].as_str().unwrap()),
            (t, Some(s)) => format!("{t}:{s}"),
            (t, None) => t.to_string(),
        }
    }
    #[test]
    fn the_fixture_becomes_exactly_these_events_in_this_order() {
        let (evs, tap) = run();
        let tags: Vec<String> = evs.iter().map(tag).collect();
        assert_eq!(tags, [
            "prompt:typed:run the tests", "assistant:tool_use", "tool_result:toolu_1", "assistant:text", "result:success",
            "cdash:shell", "cdash:shell_output",
            "prompt:typed:slow job", "assistant:tool_use", "cdash:queued", "prompt:queued:also update README",
            "tool_result:toolu_2", "result:interrupted", "assistant:text", "result:success",
            "prompt:typed:handed back", "cdash:cut", "prompt:typed:second try",
            "assistant:tool_use", "cdash:queued", "tool_result:toolu_3", "prompt:steer:use -j4",
            "prompt:typed:What color is this image?",
        ]);
        assert!(tap.turn_open(), "the steered message has not been answered yet");
    }
    #[test]
    fn details_chat_depends_on() {
        let (evs, _) = run();
        assert_eq!(evs[2]["message"]["content"][0]["content"], "12 passed", "block lists are flattened to text");
        assert_eq!(evs[4]["duration_ms"], 7773);
        assert_eq!(evs[5]["command"], "echo hi");
        assert_eq!((evs[6]["stdout"].as_str(), evs[6]["stderr"].as_str()), (Some("hi"), Some("")));
        assert_eq!(evs[9]["text"], "also update README");
        assert_eq!(evs[16]["after"], "s3", "a handed-back prompt is cut back to its turn's end");
        assert_eq!((evs[4]["uuid"].as_str(), evs[12]["uuid"].as_str()), (Some("s2"), Some("i1")), "results carry their record's uuid");
        assert_eq!(evs[21]["uuid"], "q1", "an absorbed message takes the attachment's id");
        assert_eq!(evs[1]["message"]["id"], "msg_1");
        assert_eq!(evs.last().unwrap()["files"], json!([{"kind":"image","mime":"image/png","data":"iVBORw0KGgo="}]));
    }
    #[test]
    fn oversized_and_unknown_lines_are_skipped_without_losing_what_follows() {
        let mut tap = Tap::default();
        let blob = format!(r#"{{"type":"api-request-blob","body":"{}"}}"#, "x".repeat(3 * 1024 * 1024));
        assert!(tap.feed(&blob).is_empty());
        assert!(tap.feed(r#"{"type":"brand-new-record","uuid":"z"}"#).is_empty());
        let big = format!(r#"{{"type":"user","uuid":"r","message":{{"role":"user","content":[{{"type":"tool_result","tool_use_id":"t","content":"{}"}}]}}}}"#, "y".repeat(70_000));
        let ev = &tap.feed(&big)[0];
        assert_eq!(ev["message"]["content"][0]["content"].as_str().unwrap().chars().count(), crate::chat::CAP);
    }
    #[test]
    fn a_transcript_whose_shape_changed_is_reported_instead_of_shown_wrong() {
        let mut tap = Tap::default();
        for i in 0..5 { assert!(tap.feed(&format!(r#"{{"type":"assistant","uuid":"k{i}","payload":{{"parts":["new shape"]}}}}"#)).is_empty()); }
        assert!(tap.blind());
        let (_, healthy) = run();
        assert!(!healthy.blind());
    }
    #[test]
    fn a_prompt_recorded_as_pasted_content_reads_as_the_text_that_was_pasted() {
        // Claude Code 2.1.323 wraps a long bracketed paste, which is how chat sends text.
        let mut tap = Tap::default();
        let pasted = r#"{"type":"user","uuid":"p1","parentUuid":"x","promptSource":"typed","message":{"role":"user","content":"\n\n<pasted_content id=\"7722\">\nfirst line\nsecond line\n</pasted_content id=\"7722\">\n"}}"#;
        assert_eq!(tap.feed(pasted)[0]["message"]["content"], "first line\nsecond line");
        let mixed = r#"{"type":"user","uuid":"p2","parentUuid":"y","promptSource":"typed","message":{"role":"user","content":"look at this:\n\n<pasted_content id=\"8\">\nerror: boom\n</pasted_content id=\"8\">\n"}}"#;
        assert_eq!(tap.feed(mixed)[0]["message"]["content"], "look at this:\n\nerror: boom", "typed text around a paste stays");
        let unclosed = r#"{"type":"user","uuid":"p3","parentUuid":"z","promptSource":"typed","message":{"role":"user","content":"<pasted_content id=\"9\">\nhalf"}}"#;
        assert_eq!(tap.feed(unclosed)[0]["message"]["content"], "<pasted_content id=\"9\">\nhalf", "anything not understood is left as written");
    }

    const IMG: &str = r#"{"type":"image","source":{"type":"base64","media_type":"image/png","data":"iVBORw0KGgo="}}"#;
    fn rec(uuid: &str, content: Value) -> String {
        json!({"type":"user","uuid":uuid,"parentUuid":format!("p-{uuid}"),"promptSource":"typed","message":{"role":"user","content":content}}).to_string()
    }
    #[test]
    fn an_image_prompt_becomes_its_text_and_its_image_blocks_in_either_order() {
        let img: Value = serde_json::from_str(IMG).unwrap();
        let mut tap = Tap::default();
        let ev = &tap.feed(&rec("i1", json!([img, {"type":"text","text":"[Image #1] What color?"}])))[0];
        assert_eq!((ev["message"]["content"].as_str(), ev["src"].as_str()), (Some("What color?"), Some("typed")));
        assert_eq!(ev["files"], json!([{"kind":"image","mime":"image/png","data":"iVBORw0KGgo="}]));
        let two = &tap.feed(&rec("i2", json!([{"type":"text","text":"[Image #2] [Image #3] both"}, img, img])))[0];
        assert_eq!((two["message"]["content"].as_str(), two["files"].as_array().map(Vec::len)), (Some("both"), Some(2)));
        assert_eq!(tap.feed(&rec("i3", json!([{"type":"text","text":"[Image #4] "}, img])))[0]["message"]["content"], "", "an image alone is a prompt");
        assert_eq!(tap.feed(&rec("i4", json!([{"type":"text","text":"[Request interrupted by user]"}])))[0]["subtype"], "interrupted");
        assert!(tap.feed(&rec("i5", json!([{"type":"image","source":{"type":"url","url":"https://x"}}]))).is_empty(), "nothing usable, nothing shown");
    }
    #[test]
    fn queued_absorbed_and_typed_prompts_lose_their_upload_lines_and_image_tokens() {
        let pdf = "/home/u/.cache/cdash/uploads/cdash-a/0123456789abcdef/r.pdf";
        let img: Value = serde_json::from_str(IMG).unwrap();
        let mut tap = Tap::default();
        let typed = &tap.feed(&rec("t1", json!(format!("read this\nAttached: {pdf}"))))[0];
        assert_eq!((typed["message"]["content"].as_str(), &typed["files"]), (Some("read this"), &json!([{"kind":"file","name":"r.pdf"}])));
        let queued = &tap.feed(&json!({"type":"queue-operation","operation":"enqueue","content":format!("[Image #5] later\nAttached: {pdf}")}).to_string())[0];
        assert_eq!(queued["text"], "later", "the hub matches queued text against what chat sent");
        let steer = &tap.feed(&json!({"type":"attachment","uuid":"q9","attachment":{"type":"queued_command","commandMode":"prompt",
            "prompt":[{"type":"text","text":format!("[Image #5] later\nAttached: {pdf}")}, img]}}).to_string())[0];
        assert_eq!((steer["src"].as_str(), steer["message"]["content"].as_str()), (Some("steer"), Some("later")));
        assert_eq!(steer["files"].as_array().unwrap().iter().map(|f| f["kind"].as_str().unwrap()).collect::<Vec<_>>(), ["image", "file"]);
    }
    #[test]
    fn an_empty_absorbed_prompt_shows_nothing_and_one_event_holds_at_most_ten_files() {
        let mut tap = Tap::default();
        let empty = |p: Value| json!({"type":"attachment","uuid":"q8","attachment":{"type":"queued_command","commandMode":"prompt","prompt":p}}).to_string();
        assert!(tap.feed(&empty(json!(""))).is_empty());
        assert!(tap.feed(&empty(json!([{"type":"text","text":"[Image #1] "}]))).is_empty(), "a token alone is no prompt");
        let img: Value = serde_json::from_str(IMG).unwrap();
        let many = &tap.feed(&rec("m1", Value::Array(vec![img; 12])))[0];
        assert_eq!(many["files"].as_array().map(Vec::len), Some(crate::chat::media::MAX_FILES));
    }

    fn id8(v: &Value) -> String { v.as_str().unwrap_or("none").chars().take(8).collect() }
    fn short(e: &Value) -> String {
        match (e["type"].as_str().unwrap(), e["subtype"].as_str()) {
            ("cdash", Some("cut")) => format!("cut:{}", id8(&e["after"])),
            ("user", _) if e["src"].is_string() => format!("prompt:{}", id8(&e["uuid"])),
            ("result", _) => format!("result:{}", id8(&e["uuid"])),
            ("assistant", _) => format!("assistant:{}", e["message"]["content"][0]["type"].as_str().unwrap()),
            (t, s) => format!("{t}:{}", s.unwrap_or("-")),
        }
    }
    fn feed_all(text: &str) -> Vec<Value> { let mut tap = Tap::default(); text.lines().flat_map(|l| tap.feed(l)).collect() }
    #[test]
    fn a_prompt_parented_to_an_older_turn_end_cuts_back_to_it() {
        let evs = feed_all(include_str!("testdata/rewind.jsonl"));
        assert_eq!(evs.iter().map(short).collect::<Vec<_>>(), [
            "prompt:96de607e", "assistant:text", "result:37929adb", "prompt:dd5d85d6", "assistant:text", "result:8a67cba9",
            "prompt:ea31531f", "assistant:text", "result:44ede06f", "cut:37929adb", "prompt:6fd3884f", "assistant:text", "result:db5a7c16",
        ]);
        assert_eq!(evs[9]["after"], "37929adb-63f0-4e64-b002-3f3c2f2a84b4");
        assert_eq!(evs[10]["ts"], "2026-11-13T04:34:10.043Z");
        assert_eq!(evs[0]["raw"], "[Image #1] What color is this image? Answer in one word.", "raw keeps the image token");
        assert!(evs[3].get("raw").is_none(), "no raw when it equals the text");
    }
    #[test]
    fn compaction_and_unknown_parents_never_cut() {
        let evs = feed_all(include_str!("testdata/compact.jsonl"));
        assert_eq!(evs.iter().map(short).collect::<Vec<_>>(), ["result:1f2a686a", "prompt:a7e885f8"]);
        let mut tap = Tap::default();
        for l in include_str!("testdata/rewind.jsonl").lines().take(5) { tap.feed(l); }
        let a = tap.feed(r#"{"type":"user","uuid":"o1","parentUuid":"never-seen","promptSource":"typed","message":{"role":"user","content":"x"}}"#);
        let b = tap.feed(r#"{"type":"user","uuid":"o2","parentUuid":null,"promptSource":"typed","message":{"role":"user","content":"y"}}"#);
        assert!(a.iter().chain(&b).all(|e| e["subtype"] != "cut"));
    }
    #[test]
    fn sidechains_stay_off_the_chain_and_hidden_records_stay_on_it() {
        let cuts = |lines: &[&str]| feed_all(&lines.join("\n")).iter().filter(|e| is_cut(e)).map(|e| e["after"].clone()).collect::<Vec<_>>();
        let end = r#"{"type":"system","subtype":"turn_duration","uuid":"s1","parentUuid":null}"#;
        let side = r#"{"type":"assistant","uuid":"x1","parentUuid":"s1","isSidechain":true,"message":{"id":"m","role":"assistant","content":[{"type":"text","text":"sub"}]}}"#;
        let next = r#"{"type":"user","uuid":"u2","parentUuid":"s1","promptSource":"typed","message":{"role":"user","content":"next"}}"#;
        assert!(cuts(&[end, side, next]).is_empty(), "a sidechain record does not move the chain's end");
        let meta = r#"{"type":"user","uuid":"m1","parentUuid":"s1","isMeta":true,"message":{"role":"user","content":"Caveat"}}"#;
        let info = r#"{"type":"system","subtype":"informational","uuid":"i1","parentUuid":"m1"}"#;
        let back = r#"{"type":"user","uuid":"u3","parentUuid":"m1","promptSource":"typed","message":{"role":"user","content":"back"}}"#;
        assert_eq!(cuts(&[end, meta, info, back]), [json!("s1")], "a hidden record is on the chain, so branching from it cuts");
    }

    #[test]
    fn the_branch_lists_its_prompts_oldest_first_and_skips_abandoned_ones() {
        // Claude Code 2.1.325 lists `!` commands (b1) and absorbed messages (q1), not notification turns (n1).
        let mut tap = Tap::default();
        for l in include_str!("testdata/claude.jsonl").lines() { tap.feed(l); }
        let listed = tap.listed();
        assert_eq!(listed.iter().map(|p| p.uuid.as_str()).collect::<Vec<_>>(), ["u1", "b1", "u2", "u5", "q1", "g1"]);
        assert_eq!((listed[1].text.as_str(), listed[1].raw.as_str()), ("! echo hi", "<bash-input> echo hi</bash-input>"), "shown as the selector shows it");
        assert_eq!((listed[5].text.as_str(), listed[5].raw.as_str(), listed[5].images), ("What color is this image?", "[Image #1] What color is this image?", true));
        let slash = r#"{"type":"user","uuid":"c1","parentUuid":"g2","promptSource":"typed","message":{"role":"user","content":"<command-name>/review</command-name><command-args>x</command-args>"}}"#;
        let pasted = r#"{"type":"user","uuid":"p1","parentUuid":"c1","promptSource":"typed","message":{"role":"user","content":"<pasted_content id=\"2\">\nlog\n</pasted_content id=\"2\">"}}"#;
        tap.feed(slash);
        tap.feed(pasted);
        let tail: Vec<_> = tap.listed().into_iter().skip(6).map(|p| (p.uuid, p.text, p.pasted)).collect();
        let row = |u: &str, t: &str, pasted| (u.to_string(), t.to_string(), pasted);
        assert_eq!(tail, [row("c1", "/review x", false), row("p1", "log", true)], "a slash command recorded as a prompt is a row");
    }

    #[test]
    fn the_branch_runs_on_across_a_compaction_and_lists_the_compact_command() {
        // As 2.1.325 writes a Terminal `/compact`; its selector lists p1, `/compact`, h1.
        let lines = [
            r#"{"type":"user","uuid":"p1","parentUuid":"s0","promptSource":"typed","message":{"role":"user","content":"Reply with only: g1"}}"#,
            r#"{"type":"system","subtype":"turn_duration","uuid":"t1","parentUuid":"p1"}"#,
            r#"{"type":"system","subtype":"compact_boundary","uuid":"cb","parentUuid":null,"logicalParentUuid":"t1"}"#,
            r#"{"type":"user","uuid":"cs","parentUuid":"cb","isCompactSummary":true,"isVisibleInTranscriptOnly":true,"message":{"role":"user","content":"This session is being continued"}}"#,
            r#"{"type":"user","uuid":"cv","parentUuid":"cs","isMeta":true,"message":{"role":"user","content":"<local-command-caveat>Caveat</local-command-caveat>"}}"#,
            r#"{"type":"user","uuid":"cc","parentUuid":"cv","message":{"role":"user","content":"<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args></command-args>"}}"#,
            r#"{"type":"user","uuid":"co","parentUuid":"cc","message":{"role":"user","content":"<local-command-stdout>Compacted</local-command-stdout>"}}"#,
            r#"{"type":"user","uuid":"h1","parentUuid":"co","promptSource":"typed","message":{"role":"user","content":"Reply with only: h1"}}"#,
        ];
        let mut tap = Tap::default();
        lines.iter().for_each(|l| drop(tap.feed(l)));
        let listed: Vec<_> = tap.listed().into_iter().map(|p| (p.uuid, p.text, p.after_compact)).collect();
        let row = |u: &str, t: &str, after| (u.to_string(), t.to_string(), after);
        assert_eq!(listed, [row("p1", "Reply with only: g1", false), row("cc", "/compact", true), row("h1", "Reply with only: h1", false)], "a resumed Claude lists from `/compact` on");
    }
    #[test]
    fn the_branch_runs_on_across_a_compaction_whose_logical_parent_was_never_written() {
        // As 2.1.333 writes an auto-compaction that follows a tool hook's message, which the transcript never gets.
        let lines = [
            r#"{"type":"user","uuid":"p1","parentUuid":null,"promptSource":"typed","message":{"role":"user","content":"Reply with only: g1"}}"#,
            r#"{"type":"system","subtype":"turn_duration","uuid":"t1","parentUuid":"p1"}"#,
            r#"{"type":"system","subtype":"compact_boundary","uuid":"cb","parentUuid":null,"logicalParentUuid":"unwritten"}"#,
            r#"{"type":"user","uuid":"cs","parentUuid":"cb","isCompactSummary":true,"isVisibleInTranscriptOnly":true,"message":{"role":"user","content":"This session is being continued"}}"#,
            r#"{"type":"user","uuid":"h1","parentUuid":"cs","promptSource":"typed","message":{"role":"user","content":"Reply with only: h1"}}"#,
        ];
        let mut tap = Tap::default();
        lines.iter().for_each(|l| drop(tap.feed(l)));
        let listed: Vec<_> = tap.listed().into_iter().map(|p| (p.uuid, p.after_compact)).collect();
        assert_eq!(listed, [("p1".to_string(), false), ("h1".to_string(), true)], "the Claude that compacted still lists p1");
    }
    #[test]
    fn a_claude_resumed_after_a_compaction_lists_from_the_first_prompt_it_kept() {
        // As 2.1.333 writes an auto-compaction that keeps the last messages, from t1 on.
        let lines = [
            r#"{"type":"user","uuid":"p1","parentUuid":null,"promptSource":"typed","message":{"role":"user","content":"one"}}"#,
            r#"{"type":"system","subtype":"turn_duration","uuid":"t1","parentUuid":"p1"}"#,
            r#"{"type":"user","uuid":"p2","parentUuid":"t1","promptSource":"typed","message":{"role":"user","content":"two"}}"#,
            r#"{"type":"system","subtype":"turn_duration","uuid":"t2","parentUuid":"p2"}"#,
            r#"{"type":"system","subtype":"compact_boundary","uuid":"cb","parentUuid":null,"logicalParentUuid":"t2","compactMetadata":{"preservedSegment":{"headUuid":"t1","anchorUuid":"cs","tailUuid":"t2"}}}"#,
            r#"{"type":"user","uuid":"cs","parentUuid":"cb","isCompactSummary":true,"isVisibleInTranscriptOnly":true,"message":{"role":"user","content":"This session is being continued"}}"#,
            r#"{"type":"user","uuid":"h1","parentUuid":"cs","promptSource":"typed","message":{"role":"user","content":"three"}}"#,
        ];
        let mut tap = Tap::default();
        lines.iter().for_each(|l| drop(tap.feed(l)));
        let listed: Vec<_> = tap.listed().into_iter().map(|p| (p.uuid, p.after_compact)).collect();
        let row = |u: &str, after| (u.to_string(), after);
        assert_eq!(listed, [row("p1", false), row("p2", true), row("h1", false)]);
    }
    #[test]
    fn a_parent_cycle_lists_each_prompt_once() {
        let mut tap = Tap::default();
        for l in [
            r#"{"type":"system","subtype":"turn_duration","uuid":"o1","parentUuid":null}"#,
            r#"{"type":"system","subtype":"turn_duration","uuid":"o2","parentUuid":"o1"}"#,
            r#"{"type":"system","subtype":"turn_duration","uuid":"o3","parentUuid":"o2"}"#,
            r#"{"type":"system","subtype":"turn_duration","uuid":"o4","parentUuid":"o3"}"#,
            r#"{"type":"user","uuid":"a","parentUuid":"b","promptSource":"typed","message":{"role":"user","content":"one"}}"#,
            r#"{"type":"user","uuid":"b","parentUuid":"a","promptSource":"typed","message":{"role":"user","content":"two"}}"#,
            r#"{"type":"system","subtype":"turn_duration","uuid":"x1","parentUuid":"b"}"#,
            r#"{"type":"system","subtype":"turn_duration","uuid":"x2","parentUuid":"x1"}"#,
            r#"{"type":"system","subtype":"turn_duration","uuid":"x3","parentUuid":"x2"}"#,
        ] {
            drop(tap.feed(l));
        }
        assert_eq!(tap.listed().len(), 2);
    }

    const FACTS: &str = include_str!("testdata/facts.jsonl");
    #[test]
    fn readable_thinking_shows_and_signature_only_thinking_does_not() {
        assert_eq!(feed_all(FACTS)[0]["message"]["content"][0], json!({"type":"thinking","thinking":"Check the tests first."}));
        assert!(!feed_all(include_str!("testdata/rewind.jsonl")).iter().any(|e| e["message"]["content"][0]["type"] == "thinking"));
    }
    #[test]
    fn the_checklist_follows_todowrite_and_the_task_tools() {
        let lists: Vec<Vec<String>> = feed_all(FACTS).iter().filter(|e| e["subtype"] == "todo")
            .map(|e| e["items"].as_array().unwrap().iter().map(|i| format!("{}:{}", i["text"].as_str().unwrap(), i["status"].as_str().unwrap())).collect())
            .collect();
        let three = ["Read:completed", "Fix:in_progress", "Test:pending"];
        assert_eq!(lists, [three.to_vec(), [&three[..], &["Ship it:pending"]].concat(), [&three[..], &["Ship it:completed"]].concat()]);
    }
    #[test]
    fn usage_counts_each_reply_once_and_context_is_the_latest_reply() {
        let mut tap = Tap::default();
        for l in FACTS.lines() { tap.feed(l); }
        let u = tap.usage();
        assert_eq!(u["tokens"], json!({"input":8,"output":30,"cache_read":1900,"cache_write":150}));
        assert_eq!(u["context"], json!({"used":1055,"window":context_window("claude-opus-5-5")}));
        assert_eq!((u["model"].as_str(), u["cwd"].as_str(), &u["cost"]), (Some("claude-opus-5-5"), Some("/proj/.worktrees/a"), &Value::Null));
        assert_eq!(context_window("claude-mystery-9"), None, "unknown models show tokens only");
        assert_eq!(context_window("claude-opus-5-50"), None, "a prefix must end at a dash");
        assert_eq!(context_window("claude-opus-5-5-20261101"), Some(1_000_000));
    }
    #[test]
    fn running_tasks_start_from_results_and_end_from_notifications_stops_and_restatements() {
        let mut tap = Tap::default();
        let mut seen = Vec::new();
        for l in FACTS.lines() { tap.feed(l); seen.push(tap.tasks().iter().map(|t| t["id"].as_str().unwrap().to_string()).collect::<Vec<_>>()); }
        assert_eq!(seen[3], ["bo29v19cm"]);
        assert_eq!(seen[5], ["bo29v19cm", "a6cc68d2a048556bd"]);
        assert_eq!(seen[6], ["a6cc68d2a048556bd"], "the enqueued notification ends the shell");
        assert!(seen[8].is_empty(), "TaskStop ends the agent");
        assert_eq!(seen[9], ["bw2ckxil8"], "restated after compaction");
        assert!(seen[14].is_empty(), "a queued_command notification ends it");
        let mut first = Tap::default();
        for l in FACTS.lines().take(4) { first.feed(l); }
        assert_eq!(first.tasks()[0], json!({"id":"bo29v19cm","kind":"shell","title":"Sleep a minute","started":"2026-11-13T10:00:05.000Z"}));
    }
    #[test]
    fn a_resumed_agent_runs_again_and_one_that_waits_on_its_own_work_still_runs() {
        let mut tap = Tap::default();
        let ended = |status: &str, summary: &str, result: &str| json!({"type":"queue-operation","operation":"enqueue","content":format!(
            "<task-notification>\n<task-id>ac01226bd47b85051</task-id>\n<status>{status}</status>\n<summary>{summary}</summary>\n<result>{result}</result>\n</task-notification>")}).to_string();
        let send = |tap: &mut Tap, input: Value, res: Value| {
            tap.feed(&json!({"type":"assistant","uuid":"s1","message":{"id":"m1","content":[{"type":"tool_use","id":"t1","name":"SendMessage","input":input}]}}).to_string());
            tap.feed(&json!({"type":"user","uuid":"s2","timestamp":"2026-12-28T01:55:28.505Z","toolUseResult":res,"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}).to_string());
        };
        let resumed = json!({"success":true,"message":"Resuming agent ac01226","resumedAgentId":"ac01226bd47b85051"});
        let row = |title: &str| vec![json!({"id":"ac01226bd47b85051","kind":"agent","title":title,"started":"2026-12-28T01:55:28.505Z"})];

        send(&mut tap, json!({"to":"other","message":"hi"}), json!({"success":true,"message":"Message queued for delivery"}));
        assert!(tap.tasks().is_empty(), "a message that resumes nobody starts nothing");
        send(&mut tap, json!({"to":"ac01226bd47b85051","summary":"Resume the clip","message":"Go on."}), resumed.clone());
        assert_eq!(tap.tasks(), row("Resume the clip"), "this record does not say what it was started for");
        tap.feed(&ended("completed", "Agent \"Clip\" is waiting on its own background work", "Interim."));
        let mut waits = row("Resume the clip");
        waits[0]["waits"] = json!(true);
        assert_eq!(tap.tasks(), waits, "its shell still runs, and it may notify again");
        send(&mut tap, json!({"to":"ac01226bd47b85051","message":"Look once more."}), resumed.clone());
        assert_eq!(tap.tasks(), row("Look once more."), "it works again");
        tap.feed(&ended("completed", "Agent \"Clip\" finished", "It is waiting on its own background work"));
        assert!(tap.tasks().is_empty(), "only the summary says that it waits, not what the agent wrote");
        send(&mut tap, json!({"to":"ac01226bd47b85051","message":"Go on."}), resumed);
        assert_eq!(tap.tasks(), row("Go on."), "a message without a summary");
        tap.feed(&ended("failed", "Agent \"Clip\" failed", ""));
        assert!(tap.tasks().is_empty());
    }

    /// An assistant record with one tool call, and the record of its result.
    fn call(id: &str, name: &str, ts: &str, input: Value) -> String {
        json!({"type":"assistant","uuid":format!("c-{id}"),"timestamp":ts,"message":{"id":"m","content":[{"type":"tool_use","id":id,"name":name,"input":input}]}}).to_string()
    }
    fn returned(id: &str, ts: &str, res: Value) -> String {
        json!({"type":"user","uuid":format!("r-{id}"),"timestamp":ts,"toolUseResult":res,"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":id,"content":"ok"}]}}).to_string()
    }
    /// As Claude Code 2.1.354 writes it, first queued and then handed to the main session.
    fn notification(id: &str, ts: &str, status: &str) -> [String; 2] {
        let text = format!("<task-notification>\n<task-id>{id}</task-id>\n<tool-use-id>toolu_a</tool-use-id>\n<status>{status}</status>\n<summary>Agent \"Alpha loop\" finished</summary>\n<result>Counted until {ts}.</result>\n</task-notification>");
        [json!({"type":"queue-operation","operation":"enqueue","timestamp":ts,"content":text}).to_string(),
         json!({"type":"attachment","uuid":"n","timestamp":T[5],"attachment":{"type":"queued_command","commandMode":"task-notification","prompt":text}}).to_string()]
    }
    const ALPHA: &str = "a79523a098cb38a00";
    const T: [&str; 6] = ["2026-12-30T10:00:00.000Z", "2026-12-30T10:00:01.000Z", "2026-12-30T10:00:02.000Z", "2026-12-30T10:00:03.000Z", "2026-12-30T10:00:04.000Z", "2026-12-30T10:00:05.000Z"];
    fn in_background() -> [String; 2] {
        [call("toolu_a", "Agent", T[0], json!({"description":"Alpha loop","prompt":"Count."})), returned("toolu_a", T[1], json!({"isAsync":true,"status":"async_launched","agentId":ALPHA}))]
    }
    fn in_foreground() -> [String; 2] {
        [call("toolu_a", "Agent", T[0], json!({"description":"Alpha loop","prompt":"Count."})), returned("toolu_a", T[1], json!({"status":"completed","agentId":ALPHA,"content":[]}))]
    }
    /// The `agent` events, without what every event of the chat has.
    fn agents(tap: &mut Tap, lines: &[String]) -> Vec<Value> {
        lines.iter().flat_map(|l| tap.feed(l)).filter(|e| e["subtype"] == "agent").map(|mut e| {
            let e = e.as_object_mut().unwrap();
            assert_eq!((e.remove("type"), e.remove("subtype")), (Some(json!("cdash")), Some(json!("agent"))));
            json!(e)
        }).collect()
    }
    #[test]
    fn a_background_agent_starts_with_its_result_and_ends_with_its_notification() {
        for status in ["completed", "killed"] {
            let mut tap = Tap::default();
            let lines = [&in_background()[..], &notification(ALPHA, T[2], status)[..]].concat();
            assert_eq!(agents(&mut tap, &lines), [
                json!({"state":"started","agent":ALPHA,"call":"toolu_a","title":"Alpha loop","ts":T[1],"uuid":"r-toolu_a"}),
                json!({"state":"ended","agent":ALPHA,"ts":T[2]}),
            ], "{status}: it ends once, when the notification is queued");
            assert!(tap.tasks().is_empty());
        }
        let mut tap = Tap::default();
        agents(&mut tap, &in_background());
        let stop = [call("toolu_s", "TaskStop", T[2], json!({"task_id":ALPHA})), returned("toolu_s", T[3], json!({"task_id":ALPHA,"task_type":"local_agent"}))];
        assert_eq!(agents(&mut tap, &stop), [json!({"state":"ended","agent":ALPHA,"ts":T[3],"uuid":"r-toolu_s"})]);
    }
    #[test]
    fn an_agent_that_read_a_message_as_it_ended_ends_again() {
        // No record says that it went on: a second notification comes without a start.
        // Claude sometimes queues the same notification twice within a second.
        let mut twice: Value = serde_json::from_str(&notification(ALPHA, T[2], "completed")[0]).unwrap();
        twice["timestamp"] = json!(T[3]);
        let [queued, read] = notification(ALPHA, T[2], "completed");
        let lines = [&in_background()[..], &[queued, twice.to_string(), read], &notification(ALPHA, T[4], "completed")[..]].concat();
        let ends = |tap: &mut Tap, lines: &[String]| agents(tap, lines).iter().filter(|e| e["state"] == "ended").map(|e| e["ts"].clone()).collect::<Vec<_>>();
        assert_eq!(ends(&mut Tap::default(), &lines), [T[2], T[4]], "each end once, though each notification is there twice");
        assert_eq!(ends(&mut Tap::default(), &notification("b46d9p935", T[2], "completed")), [""; 0], "not one of its agents");
        // In a subagent's own record a notification is there once, as a message.
        let note = |ts: &str| {
            let mut note: Value = serde_json::from_str(&notification(ALPHA, ts, "completed")[1]).unwrap();
            note["attachment"]["origin"] = json!({"kind":"task-notification"});
            note.to_string()
        };
        let mut tap = Tap::sub(false);
        tap.feed(SUBAGENT.lines().next().unwrap());
        assert_eq!(ends(&mut tap, &[&in_background()[..], &[note(T[2]), note(T[4])]].concat()), [T[5], T[5]]);
    }
    #[test]
    fn a_background_command_is_no_agent() {
        let evs = feed_all(FACTS);
        let ids: Vec<&Value> = evs.iter().filter(|e| e["subtype"] == "agent").map(|e| &e["agent"]).collect();
        assert_eq!(ids, ["a6cc68d2a048556bd", "a6cc68d2a048556bd"], "neither shell, nor the one Claude names again");
    }
    #[test]
    fn an_agent_the_session_waited_for_starts_and_ends_with_its_result() {
        let mut tap = Tap::default();
        assert_eq!(agents(&mut tap, &in_foreground()), [
            json!({"state":"started","agent":ALPHA,"call":"toolu_a","title":"Alpha loop","ts":T[0],"uuid":"r-toolu_a"}),
            json!({"state":"ended","agent":ALPHA,"ts":T[1],"uuid":"r-toolu_a"}),
        ], "it ran from the call to the result");
        assert!(tap.tasks().is_empty());
        let refused = [call("toolu_b", "Agent", T[2], json!({"description":"Beta"})), returned("toolu_b", T[3], json!("Error: no such agent type"))];
        assert!(agents(&mut tap, &refused).is_empty(), "nothing ran");
    }
    #[test]
    fn a_resumed_agent_is_listed_under_its_description() {
        let to = json!({"to":ALPHA,"summary":"Go on","message":"Go on."});
        let again = |res: Value| [call("toolu_m", "SendMessage", T[3], to.clone()), returned("toolu_m", T[4], res)];
        for first in [[&in_background()[..], &notification(ALPHA, T[2], "completed")[..]].concat(), in_foreground().to_vec()] {
            let mut tap = Tap::default();
            agents(&mut tap, &first);
            assert_eq!(agents(&mut tap, &again(json!({"success":true,"resumedAgentId":ALPHA}))), [
                json!({"state":"told","agent":ALPHA,"ts":T[4],"uuid":"r-toolu_m"}),
                json!({"state":"started","agent":ALPHA,"title":"Alpha loop","ts":T[4],"uuid":"r-toolu_m"}),
            ]);
            assert_eq!(tap.tasks(), [json!({"id":ALPHA,"kind":"agent","title":"Alpha loop","started":T[4]})]);
        }
        // Sometimes the session waits for it: its report comes with the result, and no notification follows.
        let mut tap = Tap::default();
        agents(&mut tap, &in_foreground());
        assert_eq!(agents(&mut tap, &again(json!({"success":true,"message":"Resumed agent.","inlineHandback":{"content":[]}}))), [
            json!({"state":"told","agent":ALPHA,"ts":T[4],"uuid":"r-toolu_m"}),
            json!({"state":"started","agent":ALPHA,"title":"Alpha loop","ts":T[3],"uuid":"r-toolu_m"}),
            json!({"state":"ended","agent":ALPHA,"ts":T[4],"uuid":"r-toolu_m"}),
        ]);
        assert!(tap.tasks().is_empty());
    }
    #[test]
    fn a_message_from_the_main_session_is_told() {
        let mut tap = Tap::default();
        agents(&mut tap, &in_background());
        let mut send = |to: &str, res: Value| agents(&mut tap, &[call("toolu_m", "SendMessage", T[2], json!({"to":to,"message":"hi"})), returned("toolu_m", T[3], res)]);
        let told = [json!({"state":"told","agent":ALPHA,"ts":T[3],"uuid":"r-toolu_m"})];
        assert_eq!(send(ALPHA, json!({"success":true,"message":"Message queued for delivery"})), told);
        assert_eq!(send("scout", json!({"success":true,"pin":{"id":ALPHA,"name":"scout","ref":"x"}})), told, "Claude says whom a name means");
        assert!(send(ALPHA, json!({"success":false,"message":"No such agent"})).is_empty());
        assert!(send("uds:/tmp/other.sock", json!({"success":true,"msg_id":"1","display":"x"})).is_empty(), "another session is no subagent");
        let failed = returned("toolu_m", T[3], json!("Error")).replace(r#""type":"tool_result""#, r#""type":"tool_result","is_error":true"#);
        assert!(agents(&mut tap, &[call("toolu_m", "SendMessage", T[2], json!({"to":ALPHA})), failed]).is_empty());
    }
    #[test]
    fn open_agents_lists_calls_without_a_result_until_the_turn_ends() {
        let mut tap = Tap::default();
        let open = |tap: &Tap| tap.open_agents().into_iter().map(|(call, title, started)| format!("{call} {title} {}", started.unwrap())).collect::<Vec<_>>();
        tap.feed(&call("toolu_b", "Agent", T[0], json!({"description":"Beta"})));
        tap.feed(&call("toolu_x", "Bash", T[0], json!({"command":"ls","run_in_background":true})));
        tap.feed(&call("toolu_a", "Agent", T[1], json!({"description":"Alpha loop"})));
        assert_eq!(open(&tap), [format!("toolu_b Beta {}", T[0]), format!("toolu_a Alpha loop {}", T[1])], "in the order they were started");
        tap.feed(&in_foreground()[1]);
        assert_eq!(open(&tap), [format!("toolu_b Beta {}", T[0])]);
        tap.feed(r#"{"type":"user","uuid":"i","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user for tool use]"}]}}"#);
        assert!(open(&tap).is_empty(), "stopped before its result");
        tap.feed(&call("toolu_c", "Agent", T[1], json!({"description":"Gamma"})));
        tap.feed(&returned("toolu_c", T[2], json!("User rejected tool use")));
        assert_eq!(tap.stopped_agents(), ["toolu_b", "toolu_c"], "their results never say whom they started");
        tap.feed(&returned("toolu_x", T[2], json!({"backgroundTaskId":"b1"})));
        assert_eq!(tap.tasks().len(), 1, "a command's result still counts");
    }
    #[test]
    fn feeding_the_same_record_twice_gives_the_same_events() {
        let lines = [&in_background()[..], &notification(ALPHA, T[2], "completed")[..], &in_foreground()[..]].concat().join("\n") + "\n" + FACTS;
        let first = feed_all(&lines);
        assert!(first.iter().filter(|e| e["subtype"] == "agent").count() > 4);
        assert_eq!(first, feed_all(&lines));
    }
    #[test]
    fn a_subagent_that_starts_others_shows_them_the_same_way() {
        let side = |l: &String| { let mut v: Value = serde_json::from_str(l).unwrap(); v["isSidechain"] = json!(true); v.to_string() };
        let mut tap = Tap::sub(false);
        tap.feed(SUBAGENT.lines().next().unwrap());
        let mut lines: Vec<String> = in_background().iter().map(side).collect();
        // Its own record has a notification only as a message.
        let mut note: Value = serde_json::from_str(&notification(ALPHA, T[2], "completed")[1]).unwrap();
        note["attachment"]["origin"] = json!({"kind":"task-notification"});
        lines.push(side(&note.to_string()));
        assert_eq!(agents(&mut tap, &lines), [
            json!({"state":"started","agent":ALPHA,"call":"toolu_a","title":"Alpha loop","ts":T[1],"uuid":"r-toolu_a"}),
            json!({"state":"ended","agent":ALPHA,"ts":T[5],"uuid":"n"}),
        ]);
    }
    #[test]
    fn a_monitor_runs_until_its_stream_ends_it_expires_or_is_stopped() {
        let note = |rest: &str| json!({"type":"queue-operation","operation":"enqueue","content":format!(
            "<task-notification>\n<task-id>b7</task-id>\n<summary>Monitor event: \"The file\"</summary>\n{rest}\n</task-notification>")}).to_string();
        let call = |tap: &mut Tap, name: &str, input: Value, res: Value| {
            tap.feed(&json!({"type":"assistant","uuid":"s1","message":{"id":"m1","content":[{"type":"tool_use","id":"t1","name":name,"input":input}]}}).to_string());
            tap.feed(&json!({"type":"user","uuid":"s2","timestamp":"2026-12-28T01:55:28.505Z","toolUseResult":res,"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}).to_string());
        };
        let runs = [json!({"id":"b7","kind":"shell","title":"The file","started":"2026-12-28T01:55:28.505Z"})];
        let mut tap = Tap::default();
        for end in ["<status>completed</status>", "<event>[Monitor expired after 30m with 2 events delivered. Re-arm it if you still need the watch.]</event>"] {
            call(&mut tap, "Monitor", json!({"description":"The file","command":"x"}), json!({"taskId":"b7","timeoutMs":1800000,"persistent":false}));
            tap.feed(&note("<event>half of it is here</event>"));
            assert_eq!(tap.tasks(), runs, "an event ends nothing");
            tap.feed(&note(end));
            assert!(tap.tasks().is_empty(), "{end}");
        }
        call(&mut tap, "Monitor", json!({"description":"The file","command":"x"}), json!({"taskId":"b7","timeoutMs":1800000,"persistent":false}));
        call(&mut tap, "TaskStop", json!({"task_id":"b7"}), json!({"task_id":"b7"}));
        assert!(tap.tasks().is_empty());
    }
    #[test]
    fn what_a_session_keeps_is_bounded_and_odd_records_change_nothing() {
        let mut tap = Tap::default();
        for i in 0..200 {
            let call = json!({"type":"assistant","uuid":format!("a{i}"),"message":{"id":format!("m{i}"),"model":"<synthetic>","content":[{"type":"tool_use","id":format!("t{i}"),"name":"Bash","input":{"command":"x".repeat(500)}}]}});
            let res = json!({"type":"user","uuid":format!("r{i}"),"toolUseResult":{"backgroundTaskId":format!("b{i}")},"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":format!("t{i}"),"content":"ok"}]}});
            tap.feed(&call.to_string());
            tap.feed(&res.to_string());
        }
        assert_eq!(tap.tasks().len(), MAX_TASKS);
        assert_eq!(tap.tasks()[0]["title"].as_str().unwrap().chars().count(), 80);
        assert!(tap.calls.len() <= MAX_CALLS);
        assert_eq!(tap.usage()["tokens"], Value::Null, "synthetic replies count for nothing");
        for i in 0..=MAX_AGENTS {
            agents(&mut tap, &[call("t", "Agent", T[0], json!({"description":"x".repeat(500)})), returned("t", T[1], json!({"agentId":format!("a{i}")}))]);
        }
        assert_eq!((tap.known.len(), tap.known[0].id.as_str(), tap.known[0].title.len()), (MAX_AGENTS, "a1", 80), "the oldest goes first");
        let odd = [r#"{"type":"user","toolUseResult":7,"message":{"content":[{"type":"tool_result","tool_use_id":5}]}}"#, r#"{"type":"attachment","attachment":{"type":"task_status","status":"running","taskId":[]}}"#, r#"{"type":"queue-operation","operation":"enqueue","content":"<task-notification><status>killed"}"#];
        for l in odd { tap.feed(l); }
        assert_eq!(tap.tasks().len(), MAX_TASKS);
    }

    const SUBAGENT: &str = include_str!("testdata/agents/subagent.jsonl");
    /// Who said what: the `user` events with text.
    fn prompts(mut tap: Tap, lines: &str) -> Vec<(String, String)> {
        let evs = lines.lines().flat_map(|l| tap.feed(l)).filter(|e| e["type"] == "user");
        evs.filter_map(|e| Some((e["src"].as_str()?.to_string(), e["message"]["content"].as_str()?.to_string()))).collect()
    }
    fn said(rows: &[(&str, &str)]) -> Vec<(String, String)> {
        rows.iter().map(|(src, text)| (src.to_string(), text.to_string())).collect()
    }
    /// A `user` record of a subagent as Claude writes a message after its last reply.
    fn sent(kind: &str, text: &str) -> String {
        json!({"type":"user","uuid":"m","isSidechain":true,"isMeta":true,"origin":{"kind":kind},"message":{"role":"user","content":text}}).to_string()
    }
    #[test]
    fn a_subagents_record_shows_who_said_what() {
        assert_eq!(prompts(Tap::sub(false), SUBAGENT), said(&[
            ("task", "Review the auth code and list the problems."),
            ("steer", "line one\nline two of it\nline three"),
            ("steer", "A long one,\nin two lines."),
            ("main", "Look at the login page first."),
            ("agent", "The API is ready."),
            ("steer", "What about logout?"),
            ("main", "Also check the cookies."),
            ("agent", "The API is ready."),
        ]));
    }
    #[test]
    fn a_subagents_replies_and_tools_read_as_the_main_sessions() {
        let mut tap = Tap::sub(false);
        let evs: Vec<Value> = SUBAGENT.lines().flat_map(|l| tap.feed(l)).collect();
        let rest: Vec<String> = evs.iter().filter(|e| !e["src"].is_string()).map(tag).collect();
        assert_eq!(rest, ["assistant:tool_use", "tool_result:toolu_1", "assistant:text", "assistant:text"]);
        assert_eq!((evs[0]["uuid"].as_str(), evs[0]["ts"].as_str()), (Some("u1"), Some("2026-12-30T10:00:01.000Z")));
        assert_eq!((evs[5]["uuid"].as_str(), evs[5]["ts"].as_str()), (Some("u6"), Some("2026-12-30T10:00:06.000Z")));
    }
    #[test]
    fn a_forks_task_is_what_follows_your_directive() {
        let fork = include_str!("testdata/agents/fork.jsonl");
        assert_eq!(prompts(Tap::sub(true), fork), said(&[("task", "Check the login page.")]));
        let mut tap = Tap::sub(true);
        let tags: Vec<String> = fork.lines().flat_map(|l| tap.feed(l)).map(|e| tag(&e)).collect();
        assert_eq!(tags, ["prompt:task:Check the login page.", "assistant:text"], "neither the main session's `Agent` call nor its result");
        // A fork in its own worktree gets this next: no `origin`, so nobody said it.
        let note = r#"{"type":"user","uuid":"w","isSidechain":true,"message":{"role":"user","content":"You've inherited the conversation context above"}}"#;
        assert!(tap.feed(note).is_empty());
    }
    #[test]
    fn a_main_record_still_skips_sidechain_records() {
        let mut tap = Tap::default();
        assert!(SUBAGENT.lines().all(|l| tap.feed(l).is_empty()));
    }
    #[test]
    fn the_first_prompt_is_the_task_whatever_it_holds() {
        for text in ["<task-notification> is a tag. Find it.", "<bash-input>ls</bash-input>", "Your directive: compare [Image #1] with this"] {
            let first = json!({"type":"user","uuid":"t","isSidechain":true,"message":{"role":"user","content":text}}).to_string();
            assert_eq!(prompts(Tap::sub(false), &first), said(&[("task", text)]));
        }
    }
    #[test]
    fn a_message_loses_only_the_wrapping_of_its_own_kind() {
        let task = SUBAGENT.lines().next().unwrap();
        let one = |kind: &str, text: &str| prompts(Tap::sub(false), &format!("{task}\n{}", sent(kind, text))).pop().unwrap().1;
        let bare = "The user sent a new message while you were working:\nno closing paragraph";
        assert_eq!(one("human", bare), bare, "shown whole");
        assert_eq!(one("peer", "no tag"), "no tag");
        let end = "Address this before completing your current task.";
        assert_eq!(one("coordinator", &format!("The coordinator sent a message while you were working:\nIt ends with:\n\n{end}\n\nRemove that.\n\n{end}")),
            format!("It ends with:\n\n{end}\n\nRemove that."), "a message may quote the wrapping");
        assert_eq!(one("peer", "Another Claude session sent a message while you were working:\n<agent-message from=\"a1\">\nclose with </agent-message> please\n</agent-message>\n\nRules."),
            "close with </agent-message> please");
        // An attachment is bare, so what looks like the wrapping was typed.
        let quote = "The user sent a new message while you were working:\nWhat is this?\n\nThis is how Claude Code surfaces messages the user sends mid-turn.";
        let typed = json!({"type":"attachment","uuid":"m","isSidechain":true,"attachment":{"type":"queued_command","prompt":quote,"origin":{"kind":"human"}}});
        assert_eq!(prompts(Tap::sub(false), &format!("{task}\n{typed}")).pop(), said(&[("steer", quote)]).pop(), "shown whole");
    }
    #[test]
    fn only_a_notification_ends_a_subagents_background_task() {
        // The recorded notes, as an attachment and as a `user` record, are about this command.
        let notes: Vec<&str> = SUBAGENT.lines().filter(|l| l.contains("<task-id>b46d9p935")).collect();
        assert_eq!(notes.len(), 2);
        for note in notes {
            let mut tap = Tap::sub(false);
            tap.feed(SUBAGENT.lines().next().unwrap());
            tap.feed(r#"{"type":"assistant","uuid":"c","isSidechain":true,"message":{"id":"m","content":[{"type":"tool_use","id":"t","name":"Bash","input":{"command":"npm test"}}]}}"#);
            tap.feed(r#"{"type":"user","uuid":"r","isSidechain":true,"toolUseResult":{"backgroundTaskId":"b46d9p935"},"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t","content":"ok"}]}}"#);
            let quote = "<task-notification>\n<task-id>b46d9p935</task-id>\n<status>completed</status>\n</task-notification>";
            assert_eq!(tap.feed(&sent("coordinator", quote))[0]["src"], "main");
            assert_eq!(tap.tasks().len(), 1, "a message that quotes a note ends nothing");
            assert!(tap.feed(note).is_empty());
            assert!(tap.tasks().is_empty());
        }
    }
}
