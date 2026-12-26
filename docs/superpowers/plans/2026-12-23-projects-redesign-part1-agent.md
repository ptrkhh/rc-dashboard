# Projects first, part 1: the agent. Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The agent says for every running session whether it needs the user, is working, finished or was seen, and since when; lists the projects; serves one project's past sessions; and tells an open page at once when any of that changes.

**Architecture:** One reader (`TurnReader`) folds a conversation's events into its last turn: when it started and ended, its error, the question it ends on. Every chat hub runs it live and publishes `Now` (busy, blocked, last turn); without a hub the same reader runs over the tail of Claude's transcript. `judge()` turns those facts plus "last opened" into the state that `/api/sessions` returns. A counter in `Ctx` goes up on every change, and `/api/live` passes that on.

**Tech Stack:** Rust (axum, tokio, serde), Node ESM bridges (`*.mjs`), `cargo test`, `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-22-projects-redesign-design.md` (approved 2026-12-23), mainly "What a session can be" and "The agent". This plan is step 1 of its "Three steps". Steps 2 (main screen) and 3 (the other screens) get their own plans once this one is built, because they build on its answers.

## Global Constraints

- The page looks the same. Nothing under `public/` changes. The only thing the user notices: Codex's plan card, its mid-work questions, and replies that ask something now notify as "needs an answer"; and a plain terminal's card keeps the folder it was started in, with that folder's branch and Browser button, after a `cd`.
- Every field and route an older page uses stays, with its meaning. `working` keeps its meaning.
- No new dependency and no model call.
- `/api/sessions` opens no conversation file for the project list during a refresh.
- Timing: a card shows within 2 s; waiting without a card counts after `ASK_AFTER` (5 s) and never when `waitingFor` is `dialog open`.
- Exact texts: `The plan is ready for you to approve.` · `Waiting for you in Terminal.` · `Waiting for you where you started it.` · `The last turn failed.`
- All times are epoch milliseconds as `f64`, like `Resumable.ts`.
- The repo is public: no real project names, e-mail addresses or usage numbers in code, tests or commits. Use `/proj`, `storefront`, `api-gateway`.
- Never stop, kill or restart `cdash-agent`; never `pkill -f cdash`. Tests that need tmux use a stub on `PATH` (`install_stub`), never the real server.
- The shell you work in runs inside the real tmux: `$TMUX` is set, and it beats `TMUX_TMPDIR`. Every tmux command you type names its socket with `-S`.
- A shortcut with a known limit gets a comment `shortcut: <limit>, <when to upgrade>`.
- Every commit ends with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`. Do not push.

Commands, from the worktree root: `cargo test --locked -p cdash-agent <filter>`, `cargo clippy --all-targets --locked -p cdash-agent -- -D warnings -D clippy::disallowed_types`, `node --test test/<file>.test.mjs`. The first cargo build here is a full one; run it in the background. Before Task 1, merge `origin/master` (no conflicts on 2026-12-24; its #112 keeps the terminal tests' sessions off the real dashboard). Then `cargo test --locked -p cdash-agent` and `npm ci && npm test` must be green, so a later failure is ours.

## Review Focus

1. **The agent restarts while sessions wait.** A question that has waited two days must not turn into "0m" and jump to the left. Pinned in Tasks 4 and 6.
2. **An old conversation is resumed.** Its last turn ended weeks ago: it must be Seen since the resume, not Finished since weeks ago. Pinned in Task 6.
3. **A turn so long that its prompt left the 128 KB tail.** "Working since" must stay put while output scrolls by. Pinned in Tasks 3 and 6.
4. **Codex and OpenCode sessions started before the update** keep the old bridge until they are restarted: no end time and no error text. They must still end, fail and ask. Pinned in Task 3.
5. **A damaged `cdash-opened.json`** must count as a first run: nothing turns Finished, nothing crashes. Pinned in Task 5.
6. **A command that never ends.** Claude records `/model` and `/effort`, which the dashboard's own picker types, as prompts and never writes an end for them. They must not answer an open question, nor lend their time to the next turn. Pinned in Task 3.
7. **The moment a turn ends.** Claude's session file says `idle` 0.1 to 0.2 s before the end is in the transcript. No page may see Seen in between. Pinned in Task 4.
8. **Two sessions in one folder.** A new one has no transcript yet, and the file the agent then guesses is its neighbour's. It must not show the neighbour's question. Pinned in Task 6.

## Files

| File | Responsibility |
|---|---|
| `crates/agent/src/parse/question.rs` (new) | does a reply ask something, and what |
| `crates/agent/src/chat/turn.rs` (new) | `Turn`, `TurnReader`, `Need`, `Blocked` |
| `crates/agent/src/chat/hub.rs` | publishes `Now`; decides which note to send |
| `crates/agent/src/collect/opened.rs` (new) | when each running session was last opened, on disk |
| `crates/agent/src/collect/state.rs` (new) | `State`, `Status`, `Facts`, `judge` |
| `crates/agent/src/collect/past.rs` (new) | past sessions, moved out of `sessions.rs`, plus one project's pages |
| `crates/agent/src/collect/projects.rs` (new) | the project list and its background check |
| `crates/agent/src/collect/live.rs` (new) | the `/api/live` socket |
| `crates/agent/src/collect/{chat-feed,codex-remote,opencode-remote}.mjs` | end time, error text, plan card before the turn's end |

---

### Task 1: Does a reply ask something?

**Files:**
- Create: `crates/agent/src/parse/question.rs`; add `pub mod question;` to `parse/mod.rs`

**Interfaces:**
- Produces: `pub fn question(reply: &str) -> Option<String>`: the last sentence that ends in `?` within the reply's last three paragraphs, as plain text.

- [ ] **Step 1: Write the failing test**

```rust
#[test]
fn finds_the_question_a_reply_ends_on() {
    let asks = |reply: &str, want: &str| assert_eq!(question(reply).as_deref(), Some(want), "{reply}");
    asks("Done.\n\nShould I merge it now?", "Should I merge it now?");
    asks("Should I merge it now?\n\nI left the branch as is.", "Should I merge it now?");
    asks("Sudah selesai. Mau saya merge sekarang?", "Mau saya merge sekarang?");
    asks("**Do you want A or B?**", "Do you want A or B?");
    asks("Is it v1.2 or v1.3?", "Is it v1.2 or v1.3?");
    asks("Is `a?b` right?", "Is `a?b` right?");
    asks("Which one?\n- keep it\n- drop it", "Which one?");
    asks("1. Keep the old name?\n2. Rename it?", "Rename it?");
    asks("Which of these?\n\n```\na\n\nb\n\nc\n```\n\nBoth work.", "Which of these?");
}

#[test]
fn code_quotes_links_and_old_paragraphs_do_not_ask() {
    for reply in [
        "", "All green.",
        "Is it A?\n\nb\n\nc\n\nd",                          // the fourth paragraph from the end
        "Run this:\n\n```\ngrep -c x\nis it ok?\n```",
        "I renamed `isOpen?` today.",
        "The button says \"Are you sure?\" now.",
        "The button says “Are you sure?” now.",
        "> Did it work?\n\nIt did.",
        "See https://example.com/?q=a for more.",
        "See [Why?](https://example.com/why?) for more.",
    ] {
        assert_eq!(question(reply), None, "{reply}");
    }
}
```

- [ ] **Step 2: Run it.** `cargo test --locked -p cdash-agent parse::question` → FAIL, `question` not found.

- [ ] **Step 3: Implement.** The rules the tests do not fully settle:
  - A fenced block (``` or ~~~, to its closing fence or the end) is one paragraph with no text. Paragraphs are separated by blank lines.
  - Lines starting with `>` are dropped. A line break ends a sentence. List markers (`-`, `*`, `+`, `1.`), `#` and `**`/`__` are stripped from the result; inline code stays as written.
  - A `?` counts when it lies outside inline code, `"…"`, `“…”`, `«…»`, `[…](…)` and bare `http(s)://…`, and what follows is the end, whitespace or one of `*_)`.
  - A sentence starts after `.`, `!` or `?` followed by whitespace.

- [ ] **Step 4: Run it.** Expected: 2 passed.

- [ ] **Step 5: Commit** `feat(agent): tell whether a reply asks something`

---

### Task 2: The bridges say when a turn ended and why it failed

**Files:**
- Modify: `crates/agent/src/collect/chat-feed.mjs` (`accept`, the `m.type === 'result'` line)
- Modify: `crates/agent/src/collect/codex-remote.mjs` (`chatMessages`, `turn/completed`; the supervisor's `turn/completed` handling around 868-903)
- Modify: `crates/agent/src/collect/opencode-remote.mjs:190`
- Test: `test/chat-feed.test.mjs:62`, `test/codex-native.test.mjs`, `test/opencode-native.test.mjs:322`

**Interfaces:**
- Produces: on the chat socket a turn's end is `{ type: 'result', subtype, ts: '<ISO time it ended>', error?: '<text>' }`. `error` only with `error_during_execution`. A Codex plan card (`implement:<turn>`) is sent before that turn's `result`.

- [ ] **Step 1: Change and add the failing tests**
  - `chat-feed`: replace the `deepEqual` on `feed.log[0].ev` with: `ts` parses to within 5 s of now, `subtype` is `success`, and there is no `error`. Then accept `{ type: 'result', subtype: 'error_during_execution', ts: '2026-12-20T10:00:00.000Z', errors: ['Rate limit reached', 'x'] }` and expect exactly `{ type: 'result', subtype: 'error_during_execution', ts: '2026-12-20T10:00:00.000Z', error: 'Rate limit reached' }`.
  - `codex-native`, new test `a failed Codex turn carries its error and the time it ended`: inject `turn/started` for `t5`, then `turn/completed` with `{ id: 't5', status: 'failed', startedAt: 1789000000, error: { message: 'usage limit reached' } }`; the `result` has `error: 'usage limit reached'` and a `ts` within 60 s of now, not the turn's start.
  - `codex-native`, in `the plan switch, pickers, …`: the index of the first `asks` line that holds `implement:t5` is lower than that of the `result` event after it.
  - `opencode-native`, `a stop from any door…`: emit the failure with `data: { sessionID: sid, error: { type: 'unknown', message: 'provider is down' } }` and expect that `result` to have `error: 'provider is down'`; the interrupted one has no `error`.

- [ ] **Step 2: Run them.** `node --test test/chat-feed.test.mjs test/codex-native.test.mjs test/opencode-native.test.mjs` → the changed ones FAIL.

- [ ] **Step 3: Implement**
  - `accept`: `{ type: 'result', subtype: m.subtype, ts: m.ts ?? new Date().toISOString() }`, plus `error: m.errors[0]` when the subtype is `error_during_execution` and there is one.
  - `chatMessages`, `turn/completed`: add `ts: new Date().toISOString()` and `errors: p.turn?.error?.message ? [p.turn.error.message] : []`. Without its own `ts`, `stamp()` would give the end the turn's start time.
  - The supervisor: move the `if (p.turn.status === 'completed' && lastPlan?.turnId === p.turn.id) {…putAsk…}` block ahead of the `if (state.sid) { const chat = await chatMessages… }` block, under its own `if (m.method === 'turn/completed')`. The rest of the later block stays.
  - OpenCode: `errors: failed ? [data.error?.message || 'OpenCode execution did not complete'] : []`.

- [ ] **Step 4: Run them, then `npm test`.** Expected: all pass.

- [ ] **Step 5: Commit** `feat(agent): Codex and OpenCode say when a turn ended and why it failed`

---

### Task 3: Read the last turn from a conversation

**Files:**
- Create: `crates/agent/src/chat/turn.rs`; add `pub mod turn;` to `chat/mod.rs`
- Modify: `crates/agent/src/chat/hub.rs` (`prompt_text` → `pub(super)`), `crates/agent/src/parse/transcript.rs` (`timestamp_ms` → `pub(crate)`)

**Interfaces:**
- Consumes: `parse::question::question`; the event shape of Task 2; `chat::tap::Tap::feed(&mut self, line: &str) -> Vec<Value>`.
- Produces:

```rust
/// The last turn of a conversation. Times are epoch ms.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Turn {
    pub started: Option<f64>,
    /// The newest end seen: while a turn runs, the one before it.
    pub ended: Option<f64>,
    pub error: Option<String>,
    pub question: Option<String>,
}

#[derive(Default)]
pub struct TurnReader { pub turn: Turn, /* open, text, last time: private */ }
impl TurnReader {
    /// `now` stands in for an event without a time of its own; pass `None` for replayed history.
    pub fn feed(&mut self, ev: &Value, now: Option<f64>);
    pub fn last(&self) -> Option<f64>;             // the newest event's time
    pub fn open(&self) -> bool;                    // a turn began and its end was not read yet
}
/// The last turn in the tail of a Claude transcript.
pub fn of_transcript(tail: &str) -> Turn;
```

- [ ] **Step 1: Write the failing tests** in `turn.rs`:

```rust
fn at(t: &str) -> f64 { crate::parse::transcript::timestamp_ms(&json!(t)).unwrap() }
fn prompt(t: &str) -> Value { json!({"type":"user","ts":t,"message":{"role":"user","content":"go"}}) }
fn says(t: &str, text: &str) -> Value { json!({"type":"assistant","ts":t,"message":{"content":[{"type":"text","text":text}]}}) }
fn ends(t: &str, subtype: &str) -> Value { json!({"type":"result","subtype":subtype,"ts":t}) }
fn read(evs: &[Value]) -> Turn { let mut r = TurnReader::default(); for e in evs { r.feed(e, None); } r.turn }
const T: [&str; 5] = ["2026-12-20T10:00:00Z", "2026-12-20T10:01:00Z", "2026-12-20T10:02:00Z", "2026-12-20T10:03:00Z", "2026-12-20T10:04:00Z"];

#[test]
fn a_turn_starts_at_its_prompt_and_ends_with_its_question() {
    let t = read(&[prompt(T[0]), says(T[1], "Working on it."), says(T[1], "Done. Merge it?"), ends(T[2], "success")]);
    assert_eq!(t, Turn { started: Some(at(T[0])), ended: Some(at(T[2])), error: None, question: Some("Merge it?".into()) });
}

#[test]
fn a_reply_answers_the_question_and_a_message_sent_mid_turn_does_not_restart_the_turn() {
    let mut mid = prompt(T[3]);
    mid["src"] = json!("steer");
    let t = read(&[prompt(T[0]), says(T[0], "Merge it?"), ends(T[1], "success"), prompt(T[2]), mid, says(T[3], "Merging.")]);
    assert_eq!((t.started, t.ended, t.question), (Some(at(T[2])), Some(at(T[1])), None));
}

#[test]
fn a_command_without_a_reply_neither_answers_the_question_nor_starts_the_next_turns_clock() {
    let mut slash = prompt(T[2]);
    slash["message"]["content"] = json!("/model opus");
    let mut evs = vec![prompt(T[0]), says(T[0], "Merge it?"), ends(T[1], "success"), slash];
    assert_eq!(read(&evs).question.as_deref(), Some("Merge it?"));
    evs.push(prompt(T[3]));
    assert_eq!(read(&evs).started, Some(at(T[3])));
}

#[test]
fn a_failed_turn_says_why_and_a_stopped_one_asks_nothing() {
    let failed = |mut end: Value, error: Option<&str>| { if let Some(e) = error { end["error"] = json!(e); } read(&[prompt(T[0]), says(T[1], "API Error: overloaded"), end]).error };
    assert_eq!(failed(ends(T[2], "error_during_execution"), Some("usage limit")).as_deref(), Some("usage limit"));
    assert_eq!(failed(ends(T[2], "error_during_execution"), None).as_deref(), Some("API Error: overloaded"), "Claude: its last message");
    assert_eq!(read(&[prompt(T[0]), ends(T[1], "error_during_execution")]).error.as_deref(), Some("The last turn failed."));
    let t = read(&[prompt(T[0]), says(T[1], "Merge it?"), ends(T[2], "interrupted"), ends(T[3], "success")]);
    assert_eq!((t.ended, t.error, t.question), (Some(at(T[2])), None, None), "the record's second end changes nothing");
}

#[test]
fn a_turn_the_tool_started_itself_starts_at_its_first_reply_but_a_cut_off_record_does_not_guess() {
    let t = read(&[prompt(T[0]), says(T[0], "x"), ends(T[1], "success"), says(T[3], "The tests passed.")]);
    assert_eq!(t.started, Some(at(T[3])));
    assert_eq!(read(&[says(T[3], "still going")]).started, None, "the prompt is before the tail");
}

#[test]
fn an_older_bridges_end_without_a_time_uses_now_when_live_and_the_last_event_when_replayed() {
    let end = json!({"type":"result","subtype":"success"});
    let mut r = TurnReader::default();
    r.feed(&prompt(T[0]), None);
    r.feed(&says(T[1], "ok"), None);
    r.feed(&end, None);
    assert_eq!(r.turn.ended, Some(at(T[1])));
    r.feed(&prompt(T[2]), None);
    r.feed(&end, Some(5e12));
    assert_eq!(r.turn.ended, Some(5e12));
}

#[test]
fn a_claude_transcript_reads_the_same_way() {
    let t = of_transcript(concat!(
        r#"{"type":"user","uuid":"u1","timestamp":"2026-12-20T10:00:00Z","promptSource":"typed","message":{"role":"user","content":"go"}}"#, "\n",
        r#"{"type":"assistant","uuid":"k1","timestamp":"2026-12-20T10:01:00Z","message":{"id":"m1","role":"assistant","content":[{"type":"text","text":"Merge it?"}]}}"#, "\n",
        r#"{"type":"system","subtype":"turn_duration","uuid":"s1","timestamp":"2026-12-20T10:02:00Z","durationMs":5}"#, "\n",
        r#"{"type":"ai-title","timestamp":"2026-12-20T10:09:00Z"}"#, "\n"));
    assert_eq!((t.ended, t.question.as_deref()), (Some(at(T[2])), Some("Merge it?")), "records written later do not count");
}
```

- [ ] **Step 2: Run them.** `cargo test --locked -p cdash-agent chat::turn` → FAIL.

- [ ] **Step 3: Implement.** A prompt is what `prompt_text` accepts.
  - A prompt opens a turn and sets `started`, also when one is open: some turns never get an end (`/model`, Codex's and OpenCode's replayed history). Only one with `src` = `steer`, sent into an open turn, changes nothing.
  - An assistant event with no turn open opens one, and sets `started` to its time only when an end was seen before.
  - `error` and `question` are cleared by an assistant event and by a turn's end, never by a prompt. While the tool works on a prompt, `busy` outranks them anyway.
  - A `result` with no turn open is ignored. The text kept for the end is the last text block since the turn opened.
  - `shortcut: OpenCode does not mark a message sent mid-turn, so it restarts the clock; mark it in opencode-remote.mjs if that shows`.

- [ ] **Step 4: Run them.** Expected: 7 passed.

- [ ] **Step 5: Commit** `feat(agent): read a conversation's last turn: start, end, error, question`

---

### Task 4: Hubs publish what is going on, and notify by it

**Files:**
- Modify: `crates/agent/src/chat/turn.rs` (`Need`, `Blocked`), `crates/agent/src/chat/hub.rs`, `crates/agent/src/chat/claude.rs` (`TURN_END_GRACE` → `pub(super)`), `crates/agent/src/collect/ctx.rs`, `crates/agent/src/collect/sessions.rs` (`now_ms` → `pub(crate)`)

**Interfaces:**
- Consumes: `TurnReader`, `Turn`, `sessions::now_ms() -> f64`.
- Produces:

```rust
// chat/turn.rs
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Need { Question, Plan, Terminal, Error, Reply }
#[derive(Clone, Debug, PartialEq)]
pub struct Blocked { pub need: Need, pub text: String, pub since: f64 }

// chat/hub.rs
#[derive(Clone, Debug, PartialEq)]
pub struct Now { pub busy: bool, pub blocked: Option<Blocked>, pub turn: Turn }
impl Hub { pub fn now(&self) -> Option<Now>; }     // None until the history was read (again after a `Reset`), and once ended

// collect/ctx.rs
pub changes: tokio::sync::watch::Sender<u64>,      // on Ctx
pub fn changed(&self);                             // on Ctx: adds one
```

- [ ] **Step 1: Write the failing tests** in `hub.rs`, beside `rig_noting`:

```rust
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
}

#[tokio::test]
async fn a_replayed_codex_conversation_still_asks_and_a_reset_says_nothing_until_it_is_read() {
    let (tx, rx) = mpsc::channel(64);
    let engine = FakeEngine { calls: Calls::default(), sent: Sent::Confirmed, slow: None, has: u64::MAX, fail_rewind: false };
    let hub = Hub::spawn_with("codex", engine, rx, Arc::new(LogBuffer::new()), "cdash-a".into(), None);
    tx.send(EngineMsg::Ready).await.unwrap();
    tx.send(EngineMsg::Reset).await.unwrap();
    play(&hub, &tx, vec![prompt("u1", "go"), says("k1", "Merge it?")]).await; // no end: Codex replays none
    assert_eq!(hub.now(), None);
    tx.send(EngineMsg::Ready).await.unwrap();
    settle(&hub, &tx).await;
    assert_eq!(hub.now().unwrap().turn.question.as_deref(), Some("Merge it?"));
}
```

- [ ] **Step 2: Run them.** `cargo test --locked -p cdash-agent chat::hub` → the new ones FAIL to compile.

- [ ] **Step 3: Implement**
  - `Actor` gets `reader: TurnReader` and `now: watch::Sender<Option<Now>>`; `Hub` keeps the receiver. `event()` feeds the reader first, with `self.live.then(now_ms)`. `EngineMsg::Reset` starts a new reader; `cut_to` starts one and feeds it `log_events` with `None`.
  - `EngineMsg::Ready`: Codex and OpenCode replay a conversation without its turn ends, so for them, when `working` is false, feed the reader `{"type":"result","subtype":"success"}` with `None`. The reader ignores it when no turn is open. Never for Claude: its status only comes after `Ready`.
  - `Now.busy` means the turn is running: `working`; or waiting for something other than `dialog open`; or the reader's turn is open and the tool went idle less than `TURN_END_GRACE` ago. A `result` ends that grace at once.
  - "Blocked" is one spell: a card is open, or the tool waits for something other than `dialog open`. Replace `waiting_since` by the spell's `Instant` and its epoch ms. The epoch ms is `reader.last()` when no event came since `Ready`, else now. `asked` resets when a spell ends.
  - `Now.blocked`: with a card, at once, from `asks[0]` (a question's text is `questions[0].question`); without one, `Need::Terminal` once the spell is `ASK_AFTER` old. The Ask note goes out when the spell is `ASK_AFTER` old, card or not.
  - On `result`/`success`, keep the queued-message rule; then: a card open → no note; `turn.question` → `NoteKind::Ask`; else `NoteKind::Done`.
  - After every loop turn publish `Now` with `send_if_modified` (`None` while `live` is false); when it changed and there is a `Sink`, call `ctx.changed()`. `end()` publishes `None` and does the same.

- [ ] **Step 4: Run** `cargo test --locked -p cdash-agent chat::`. Expected: all pass, the existing notification tests unchanged.

- [ ] **Step 5: Commit** `feat(agent): a session with an open card or a question in its reply notifies as needs an answer`

---

### Task 5: Remember when a session was last opened

**Files:**
- Create: `crates/agent/src/collect/opened.rs`; add it to `collect/mod.rs`
- Modify: `crates/agent/src/collect/ctx.rs` (`Ctx`, `FocusGuard::set`), `crates/agent/src/collect/spawn.rs` (`kill_session` calls `changed`), `crates/agent/src/http/routes.rs` (`post_launch`, `post_resume`, new `post_opened`), `crates/agent/src/http/serve.rs` (route list)

**Interfaces:**
- Consumes: `sessions::now_ms`, `Ctx::changed`.
- Produces:

```rust
// collect/opened.rs. File: $CLAUDE_DIR/cdash-opened.json = {"since": <ms>, "opened": {"<tmux name>": <ms>}}
pub struct Opened { … }
impl Opened {
    /// A missing or unreadable file starts over at `now` and is written at once.
    pub fn load(claude_dir: &Path, now: f64) -> Opened;
    /// When `name` was last opened; `since` when it never was.
    pub fn at(&self, name: &str) -> f64;
    pub fn mark(&self, name: &str, now: f64) -> std::io::Result<()>;
}
// Ctx
pub opened: Opened,
/// Marks `name` opened now, tells the pages, and logs a failed save.
pub fn open_session(&self, name: &str);
/// `f64::INFINITY` while someone looks at it.
pub fn opened_at(&self, name: &str) -> f64;
```
- Produces: `POST /api/opened {"name": "cdash-…"}` → `{"ok": true}`, for the page's "Open in Claude".

- [ ] **Step 1: Write the failing tests**

```rust
// opened.rs
#[test]
fn a_first_run_counts_everything_as_opened_and_a_restart_remembers() {
    let d = tempfile_path("opened");
    std::fs::create_dir_all(&d).unwrap();
    let o = Opened::load(&d, 100.0);
    assert_eq!(o.at("cdash-a"), 100.0);
    o.mark("cdash-a", 200.0).unwrap();
    let again = Opened::load(&d, 900.0);
    assert_eq!((again.at("cdash-a"), again.at("cdash-b")), (200.0, 100.0), "the first run's time stays");
}

#[test]
fn a_damaged_file_is_a_first_run() {
    let d = tempfile_path("opened-bad");
    std::fs::create_dir_all(&d).unwrap();
    std::fs::write(d.join("cdash-opened.json"), "{\"since\":").unwrap();
    assert_eq!(Opened::load(&d, 500.0).at("cdash-a"), 500.0);
    assert_eq!(Opened::load(&d, 900.0).at("cdash-a"), 500.0, "and it was written again");
}

// ctx.rs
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
```
  And in `routes.rs`, with the helpers its other POST tests use: `/api/opened` with `{"name":"cdash-a"}` answers 200 and moves `opened_at`; with `{"name":"; rm"}` it answers 400.

- [ ] **Step 2: Run them.** `cargo test --locked -p cdash-agent opened` → FAIL.

- [ ] **Step 3: Implement.** Save like `Ctx::set_purged`: under the lock, to `.tmp`, then rename. `FocusGuard::set` calls `open_session` on every real change, after releasing the focus lock. `post_launch` and `post_resume` call `open_session(&name)` once they have the name; `kill_session` calls `changed`. It removes no line: the chat that ended the session closes after it and marks it once more. `post_opened` checks the name with `assert_kill_name`. Add `shortcut: every session leaves one line for good; prune if the file ever grows`.

- [ ] **Step 4: Run** `cargo test --locked -p cdash-agent` (the auth tests walk the route list). Expected: all pass.

- [ ] **Step 5: Commit** `feat(agent): remember when each session was last opened`

---

### Task 6: `/api/sessions` says what each session is

**Files:**
- Create: `crates/agent/src/collect/state.rs`; add it to `collect/mod.rs`
- Modify: `crates/agent/src/collect/external.rs` (`Session`, `external_sessions`), `crates/agent/src/collect/sessions.rs` (the four `Session {…}` and the test's one), `crates/agent/src/collect/lookup.rs` (`SessionFile`), `crates/agent/src/parse/tmux.rs` (`PANE_FORMAT`)

**Interfaces:**
- Consumes: `Need`, `Blocked`, `Turn`, `turn::of_transcript`, `Hub::now`, `Ctx::opened_at`, `question`.
- Produces:

```rust
// collect/state.rs
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum State { Needs, Working, Finished, Seen }

/// Flattened into `Session` as its new field `status`.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Status {
    #[serde(skip_serializing_if = "Option::is_none")] pub state: Option<State>,   // absent: a plain terminal
    #[serde(skip_serializing_if = "Option::is_none")] pub need: Option<Need>,
    #[serde(rename = "needText", skip_serializing_if = "Option::is_none")] pub need_text: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")] pub background: bool,
    pub since: f64,
}
pub struct Facts { pub busy: bool, pub working: bool, pub blocked: Option<Blocked>, pub turn: Turn, pub opened: f64, pub start: f64 }
pub fn judge(f: Facts) -> Status;
```
  `SessionFile` gains `status_updated_at: Option<f64>` (`statusUpdatedAt`) and `prompted_at: Option<f64>` (`promptedAt`).

- [ ] **Step 1: Write the failing tests.** In `state.rs`:

```rust
fn facts() -> Facts {
    Facts { busy: false, working: false, blocked: None, opened: 500.0, start: 100.0,
            turn: Turn { started: Some(300.0), ended: Some(400.0), error: None, question: None } }
}
fn turn(started: f64, ended: f64) -> Turn { Turn { started: Some(started), ended: Some(ended), error: None, question: None } }

#[test]
fn each_state_and_the_time_it_counts_from() {
    let s = |f: Facts| { let s = judge(f); (s.state.unwrap(), s.since, s.background) };
    assert_eq!(s(facts()), (State::Seen, 400.0, false));
    assert_eq!(s(Facts { turn: turn(300.0, 600.0), ..facts() }), (State::Finished, 600.0, false));
    assert_eq!(s(Facts { turn: turn(300.0, 600.0), working: true, ..facts() }), (State::Finished, 600.0, true), "a dev server still runs");
    assert_eq!(s(Facts { busy: true, working: true, turn: turn(700.0, 400.0), ..facts() }), (State::Working, 700.0, false));
    assert_eq!(s(Facts { turn: Turn::default(), ..facts() }), (State::Seen, 100.0, false), "no turn yet: since it started");
    assert_eq!(s(Facts { start: 900.0, opened: 901.0, ..facts() }), (State::Seen, 900.0, false), "an old conversation, resumed");
}

#[test]
fn a_block_outranks_work_and_an_open_question_or_error_outlasts_opening() {
    let b = Blocked { need: Need::Question, text: "Which?".into(), since: 650.0 };
    let s = judge(Facts { busy: true, working: true, blocked: Some(b), ..facts() });
    assert_eq!((s.state, s.need, s.need_text.as_deref(), s.since), (Some(State::Needs), Some(Need::Question), Some("Which?"), 650.0));
    let asked = Turn { question: Some("Merge it?".into()), ..turn(300.0, 400.0) };
    let s = judge(Facts { turn: asked.clone(), opened: f64::INFINITY, ..facts() });
    assert_eq!((s.state, s.need, s.since), (Some(State::Needs), Some(Need::Reply), 400.0));
    assert_eq!(judge(Facts { turn: asked, busy: true, ..facts() }).state, Some(State::Working));
    let failed = Turn { error: Some("é".repeat(900)), ..turn(300.0, 400.0) };
    let s = judge(Facts { turn: failed, ..facts() });
    assert_eq!((s.need, s.need_text.unwrap().chars().count()), (Some(Need::Error), 600), "long texts are cut");
}
```
  In `sessions.rs`, with `fake_tmux`, `ctx_with_path` and pane `cdash-a|4242|1785050000||/proj`:

```rust
const TURN: &str = concat!(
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
async fn working_and_waiting_take_their_time_from_claudes_own_file() {
    let d = tempdir("state-times");
    let c = card(&d, r#","status":"busy","promptedAt":1797761000000"#, "x").await;
    assert_eq!((c["state"].as_str(), c["since"].as_f64()), (Some("working"), Some(1_797_761_000_000.0)));
    let waiting = r#","status":"waiting","waitingFor":"permission prompt","statusUpdatedAt":1797761000000"#;
    let c = card(&d, waiting, "x").await;
    assert_eq!((c["need"].as_str(), c["needText"].as_str(), c["since"].as_f64()),
        (Some("terminal"), Some("Waiting for you in Terminal."), Some(1_797_761_000_000.0)));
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
async fn a_new_session_does_not_take_over_its_neighbours_question() {
    let d = tempdir("state-neighbour");
    card(&d, r#","status":"idle""#, "Merge it?").await; // the neighbour, s-9, in the same folder
    std::fs::write(d.join("sessions/4242.json"), r#"{"sessionId":"new","cwd":"/proj","status":"idle"}"#).unwrap();
    let path = fake_tmux(&d, "cdash-b|4242|1785050000||/proj");
    let r = serde_json::to_value(collect_sessions(&ctx_with_path(d, path), RESUMABLE_MAX, None).await).unwrap();
    assert_eq!(r["running"][0]["state"], "seen");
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
            (true, 0, "x", ("working", 1_785_050_000_000.0, false)),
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
```
  `a_terminal_pane_is_a_terminal_card…` also asserts `state` is `None` and `since` is `1_785_050_000_000.0`. In `external.rs`, one test: `CLI` with `"status":"waiting"` gives needs / terminal / `Waiting for you where you started it.`; with `"status":"idle"` and `TURN` saying `Merge it?` it gives `seen`. In `tmux.rs`, `format_string_puts_path_last` expects the format to end with `|#{?#{==:#{@cdash_kind},terminal},#{session_path},#{pane_current_path}}`.

- [ ] **Step 2: Run them.** `cargo test --locked -p cdash-agent collect::` → FAIL to compile.

- [ ] **Step 3: Implement `judge`,** in this order: blocked → Needs, `since` from the block; busy → Working, `since` = the newest of `started`, `ended`, `start`; `turn.error` → Needs/Error; `turn.question` → Needs/Reply; `ended > opened` → Finished; else Seen. The last four take the later of `ended` and `start`. `background` = `working && !busy`. `need_text` keeps at most 600 characters.

- [ ] **Step 4: Wire it up**
  - Once per refresh, read every hub's `now()` from `ctx.chats` into a `HashMap<String, Now>`.
  - Claude pane: with a `Now`, use its busy, blocked and turn; without one, `busy` is `status == "busy"` or `waiting` for something other than `dialog open` (no status: `working`), the turn is `of_transcript` of the tail that is already read, but only when that file is the session's own (its stem is the session file's `sessionId`; otherwise it is a guess and the turn is empty), and `waiting` that is not `dialog open` and is at least `ASK_AFTER` old by `statusUpdatedAt` (or has none) is `Need::Terminal`. In both cases, when `turn.started` is missing or not after `turn.ended` while busy (the prompt is not read yet, or left the tail), use `promptedAt`; and while the file says `waiting`, the block's `since` is `statusUpdatedAt`.
  - Codex and OpenCode without a `Now`: busy is `s.working`; the turn is `ended` = `s.ts` if above 0 and not working, `question` from `last_message`.
  - Outside sessions: as Claude without a hub, with their own waiting text, `opened: f64::INFINITY`, and `error` and `question` cleared. `start` is `startedAt`.
  - Plain terminal: `Status { since: launched, ..Default::default() }`.
  - `PANE_FORMAT` as in the test: a plain terminal reports the folder it was started in, not where it moved with `cd`.

- [ ] **Step 5: Run** `cargo test --locked -p cdash-agent` and clippy. Expected: all pass, no warnings.

- [ ] **Step 6: Commit** `feat(agent): say for each session whether it needs you, works, finished or was seen`

---

### Task 7: One project's past sessions

**Files:**
- Create: `crates/agent/src/collect/past.rs`; add it to `collect/mod.rs`
- Modify: `crates/agent/src/collect/sessions.rs` (lines 344-446 move out), `crates/agent/src/collect/ctx.rs`, `crates/agent/src/http/routes.rs`, `crates/agent/src/http/serve.rs`

**Interfaces:**
- Produces:

```rust
pub struct Want<'a> { pub limit: usize, pub query: Option<&'a Query>, pub dir: Option<&'a str>, pub before: Option<f64> }
pub struct Found { pub pinned: Vec<Resumable>, pub resumable: Vec<Resumable> }
/// The past sessions, by today's rules. `ctx.running_sids` are left out.
pub async fn past_sessions(ctx: &Arc<Ctx>, want: &Want<'_>) -> Found;

#[derive(Serialize)]
pub struct Page { pub pinned: Vec<Resumable>, pub sessions: Vec<Resumable>, pub more: bool }
pub async fn page(ctx: &Arc<Ctx>, dir: &str, before: Option<f64>) -> Page;

// Ctx: the sids of the last `/api/sessions`; `None` before the first.
pub running_sids: Mutex<Option<HashSet<String>>>,
```
- Produces: `GET /api/past?dir=<folder>&before=<ms>` → `{"pinned": […], "sessions": […], "more": bool}`, entries as in `resumable`. 20 per page, newest first; the next page passes the last entry's `ts` as `before`; `pinned` is filled only without `before`. An empty `dir` means sessions without a folder; a missing `dir` is 400.

- [ ] **Step 1: Move the code with no change in behaviour** and run `cargo test --locked -p cdash-agent collect::sessions`. Expected: all pass. Commit `refactor(agent): past sessions get their own file`.

- [ ] **Step 2: Write the failing test** in `past.rs` (make `tempdir`, `seed`, `fake_tmux`, `ctx_with_path` in `sessions::tests` `pub(crate)`, and add there `pub(crate) fn quiet(dir: PathBuf, pane: &str) -> Arc<Ctx>`: `ctx_with_path` over `fake_tmux(&dir, pane)` with both thread caches set empty, as `busy` does, so no test sees this machine's sessions):

```rust
#[tokio::test]
async fn a_projects_past_sessions_come_in_pages_with_its_pins_first() {
    let d = tempdir("past");
    let mut hist = String::new();
    for i in 0..45 { hist.push_str(&seed(&d, &format!("a{i:02}"), "/a", 1000 + i, 3)); }
    for i in 0..80 { hist.push_str(&format!("{{\"sessionId\":\"ghost{i}\",\"project\":\"/a\",\"timestamp\":{},\"display\":\"x\"}}\n", 1021 + i % 3)); }
    hist.push_str(&seed(&d, "b00", "/b", 5000, 3));
    hist.push_str(&seed(&d, "short", "/a", 6000, 2));
    std::fs::write(d.join("history.jsonl"), hist).unwrap();
    std::fs::write(d.join("cdash-pins.json"), r#"["a03","b00"]"#).unwrap();
    let ctx = quiet(d, "");
    let sids = |v: &[Resumable]| v.iter().map(|s| s.sid.clone()).collect::<Vec<_>>();
    let one = page(&ctx, "/a", None).await;
    assert_eq!((sids(&one.pinned), one.sessions.len(), one.sessions[0].sid.as_str(), one.more), (vec!["a03".into()], 20, "a44", true));
    let two = page(&ctx, "/a", Some(one.sessions[19].ts)).await;
    assert_eq!((two.pinned.len(), two.sessions[0].sid.as_str(), two.sessions.len(), two.more), (0, "a24", 20, true), "history without a conversation ends no page");
    let three = page(&ctx, "/a", Some(two.sessions[19].ts)).await;
    assert_eq!((sids(&three.sessions), three.more), (vec!["a04".into(), "a02".into(), "a01".into(), "a00".into()], false));
}
```
  And in `routes.rs`: `/api/past` without `dir` answers 400.

- [ ] **Step 3: Run it** → FAIL, `page` not found.

- [ ] **Step 4: Implement.** With `dir`: filter the Claude groups and both tools' lists by folder first; drop the "three candidates per entry" budget (it would end a page early); do not call `fill_in`. `page` asks for 21 and cuts to 20. When `running_sids` is `None` it runs `collect_sessions(ctx, 0, None)` first.

- [ ] **Step 5: Run** `cargo test --locked -p cdash-agent`. Expected: all pass.

- [ ] **Step 6: Commit** `feat(agent): serve one project's past sessions in pages`

---

### Task 8: The project list

**Files:**
- Create: `crates/agent/src/collect/projects.rs`; add it to `collect/mod.rs`
- Modify: `crates/agent/src/collect/past.rs`, `crates/agent/src/collect/sessions.rs` (`SessionsResponse`), `crates/agent/src/collect/ctx.rs`, `crates/agent/src/collect/spawn.rs` (`delete_session`)

**Interfaces:**
- Consumes: `Found`, `Status.since`, `Ctx::changed`, `transcript_file(ctx, &HistoryGroup) -> PathBuf`.
- Produces: `/api/sessions` gains `"projects": [{"dir": "/proj", "ts": <ms last used>}]`, newest first; `dir` is `""` for sessions without a folder.

```rust
/// A past session as the histories list it. `transcript` is set for Claude's, which count only with three replies.
pub struct PastRef { pub dir: String, pub ts: f64, pub transcript: Option<PathBuf> }   // Found gains `refs: Vec<PastRef>`, filled when `dir` is None
#[derive(Clone, Debug, PartialEq, Serialize)] pub struct Project { pub dir: String, pub ts: f64 }
#[derive(Default)] pub struct Folders { … }                                             // on Ctx as `folders`
impl Folders { pub fn forget(&self); }
pub fn projects(ctx: &Arc<Ctx>, past: Vec<PastRef>, running: &[Session]) -> Vec<Project>;
```

- [ ] **Step 1: Write the failing test** in `projects.rs`:

```rust
fn dirs(r: &SessionsResponse) -> Vec<(&str, f64)> { r.projects.iter().map(|p| (p.dir.as_str(), p.ts)).collect() }

#[tokio::test]
async fn folders_are_listed_at_once_and_the_empty_ones_leave_after_the_check() {
    let d = tempdir("folders");
    let hist = seed(&d, "a1", "/a", 100, 3) + &seed(&d, "a2", "/a", 300, 1) + &seed(&d, "b1", "/b", 200, 2)
        + "{\"sessionId\":\"g1\",\"project\":\"/ghost\",\"timestamp\":50,\"display\":\"x\"}\n";
    std::fs::write(d.join("history.jsonl"), hist).unwrap();
    let ctx = quiet(d, "");
    let mut changes = ctx.changes.subscribe();
    let first = collect_sessions(&ctx, 20, None).await;
    assert_eq!(dirs(&first), [("/a", 300.0), ("/b", 200.0), ("/ghost", 50.0)], "no conversation is read for this");
    tokio::time::timeout(Duration::from_secs(30), changes.changed()).await.expect("the check reports back").unwrap();
    assert_eq!(dirs(&collect_sessions(&ctx, 20, None).await), [("/a", 300.0)]);
    ctx.set_purged("a1", true).unwrap();
    changes.borrow_and_update();
    collect_sessions(&ctx, 20, None).await;
    tokio::time::timeout(Duration::from_secs(30), changes.changed()).await.expect("checked again").unwrap();
    assert!(collect_sessions(&ctx, 20, None).await.projects.is_empty(), "nothing left to resume");
}

#[tokio::test]
async fn a_running_session_lists_its_folder_and_codex_ones_need_no_check() {
    let d = tempdir("folders-running");
    std::fs::write(d.join("history.jsonl"), "").unwrap();
    let ctx = quiet(d, "cdash-t|4242|1785050000|terminal|/proj");
    let thread = json!([{"sid": "c1", "dir": "/work", "ts": 100, "model": null, "effort": null}]);
    *ctx.codex_threads.lock().await = Some((Instant::now(), serde_json::from_value(thread).unwrap()));
    for _ in 0..2 {
        assert_eq!(dirs(&collect_sessions(&ctx, 20, None).await), [("/proj", 1_785_050_000_000.0), ("/work", 100.0)]);
    }
}
```

- [ ] **Step 2: Run it.** `cargo test --locked -p cdash-agent collect::projects` → FAIL.

- [ ] **Step 3: Implement.** Group by folder; `ts` is the newest of the past `ts` and the running `since`. A folder with a running session or a past one without `transcript` counts. The others are looked up in `Folders` by `(number of past sessions, newest ts)`; unknown ones are listed and queued for one background task (one at a time), which reads their transcripts newest first with `read_if` + `parse_transcript`, stops at the first with three replies, and never touches `ctx.transcripts`: 200 entries there would be wiped. It calls `ctx.changed()` once, at the end of its pass, when any folder dropped out. `delete_session` calls `ctx.folders.forget()` and `ctx.changed()` for all three tools: it returns early for OpenCode and Codex.

- [ ] **Step 4: Run** `cargo test --locked -p cdash-agent`. Expected: all pass.

- [ ] **Step 5: Commit** `feat(agent): list the projects with their last use`

---

### Task 9: Tell an open page at once

**Files:**
- Create: `crates/agent/src/collect/live.rs`; add it to `collect/mod.rs`
- Modify: `crates/agent/src/http/routes.rs` (`get_live`, and one helper for the origin check that `get_term`, `get_browser`, `get_chat` repeat), `crates/agent/src/http/serve.rs`, `crates/agent/src/chat/notify.rs` (`ensure_hubs`, `spawn`)

**Interfaces:**
- Consumes: `Ctx::changes`, `term::{ping_interval, send_or_drop}`.
- Produces: `GET /api/live`, a WebSocket that sends `{"t":"changed"}` right after connecting and after every change. It reads nothing but pongs. A foreign `Origin` gets 403.
- Produces: `pub async fn ensure_hubs(ctx: &Arc<Ctx>) -> Vec<String>`: the names of all `cdash-` panes.

- [ ] **Step 1: Write the failing tests** in `live.rs`. Make `notifier_fixture` in `notify.rs`'s tests `pub(crate)`. `live(addr, origin)` connects like `connect` in `chat/ws.rs`'s tests, to `/api/live`; `frame(ws, wait)` is the next text frame as JSON, or `None` after `wait`.

```rust
#[tokio::test]
async fn a_live_page_opens_the_hubs_and_hears_of_a_change_within_two_seconds() {
    let (ctx, dir) = notifier_fixture("live"); // one Claude pane, `busy`
    let app = crate::http::serve::router(Arc::clone(&ctx), Arc::clone(&cfg_for(dir.clone()).auth), None, None);
    let addr = serve_router(app).await;
    let mut ws = live(addr, None).await.unwrap();
    let changed = Some(json!({"t": "changed"}));
    assert_eq!(frame(&mut ws, Duration::from_secs(30)).await, changed, "a page that reconnects catches up");
    eventually("its hub is open", || ctx.chats.try_lock().is_ok_and(|c| c.get("cdash-a").is_some_and(|h| h.now().is_some()))).await;
    while frame(&mut ws, Duration::from_millis(500)).await.is_some() {}
    write_session(&dir, r#"{"sessionId":"sid-1","cwd":"/proj","status":"idle"}"#);
    assert_eq!(frame(&mut ws, Duration::from_secs(2)).await, changed);
    let body = reqwest::get(format!("http://{addr}/api/sessions")).await.unwrap().text().await.unwrap();
    assert_eq!(serde_json::from_str::<Value>(&body).unwrap()["running"][0]["state"], "seen");
    drop(ws);
    eventually("the page is gone", || ctx.changes.receiver_count() == 0).await;
}

#[tokio::test]
async fn a_burst_of_changes_is_one_message_and_a_foreign_page_is_refused() {
    let (ctx, dir) = notifier_fixture("live-burst");
    let app = crate::http::serve::router(Arc::clone(&ctx), Arc::clone(&cfg_for(dir).auth), None, None);
    let addr = serve_router(app).await;
    assert!(matches!(live(addr, Some("https://evil.example")).await, Err(tungstenite::Error::Http(r)) if r.status() == 403));
    let mut ws = live(addr, None).await.unwrap();
    while frame(&mut ws, Duration::from_secs(1)).await.is_some() {}
    (0..100).for_each(|_| ctx.changed());
    let mut n = 0;
    while frame(&mut ws, Duration::from_millis(500)).await.is_some() { n += 1; }
    assert!((1..=2).contains(&n), "{n} messages");
}

// notify.rs
#[tokio::test]
async fn a_live_page_keeps_hubs_open_and_hears_of_a_session_that_appears() {
    let (ctx, dir) = notifier_fixture("live-tick");
    let mut changes = ctx.changes.subscribe(); // no push subscription, no notify stream
    let (_stop, stop) = tokio::sync::watch::channel(false);
    spawn(Arc::clone(&ctx), stop);
    eventually("the notifier opened a hub", || ctx.chats.try_lock().is_ok_and(|c| c.contains_key("cdash-a"))).await;
    while tokio::time::timeout(Duration::from_secs(1), changes.changed()).await.is_ok() {}
    let two = "#!/bin/sh\ncase \"$1\" in\nlist-panes) echo 'cdash-a|4242|1785050000||/proj'; echo 'cdash-t|4343|1785050000|terminal|/proj';;\ndisplay-message) echo '4242|';;\nesac\nexit 0\n";
    install_stub(&dir, "tmux", two);
    tokio::time::timeout(Duration::from_secs(12), changes.changed()).await.expect("a new pane is a change").unwrap();
}
```

- [ ] **Step 2: Run them.** `cargo test --locked -p cdash-agent live` → FAIL.

- [ ] **Step 3: Implement.** `serve(ctx, ws)` subscribes, spawns `ensure_hubs` so a page need not wait for the 5 s tick, sends the first frame, then selects over ping, `changed()` and `recv()` as `chat/ws.rs`'s `pump` does. `notify::spawn` also runs `ensure_hubs` while `ctx.changes.receiver_count() > 0`, compares the returned names with the last ones, and calls `ctx.changed()` when they differ. Extend the warning on `spawn` about tests holding a stream for 5 s: it now covers a live socket, from the first moment.

- [ ] **Step 4: Run** `cargo test --locked --all`, clippy and `npm test`. Expected: all pass.

- [ ] **Step 5: Commit** `feat(agent): tell an open page the moment a session changes`

---

### Task 10: Try it in a running agent

**Files:** none, unless something is found.

- [ ] **Step 1: Start a dev agent with its own tmux server and a scratch folder**, so no real session is touched:

```bash
S=<scratch>/live; T="$S/tmux/tmux-$(id -u)/default"   # repeat this line in every shell call; T must stay under 107 characters
mkdir -p "$S/claude/sessions" "$S/claude/projects/-tmp"; (umask 077; mkdir -p "$(dirname "$T")")
cargo build --locked -p cdash-agent
env -u CDASH_HOOK_TOKEN -u CDASH_CF_AUD -u CDASH_CF_TEAM_DOMAIN -u TMUX TMUX_TMPDIR="$S/tmux" CLAUDE_DIR="$S/claude" \
  CDASH_BIND=127.0.0.1 CDASH_AUTH=none PORT=23374 CDASH_HOOK_PORT=23375 target/debug/cdash-agent > "$S/agent.log" 2>&1 & echo $! > "$S/pid"
```
  If 23374 or 23375 is taken by another session, use the next free pair.

  **Every tmux command here is `tmux -S "$T" …`.** Without `-S`, `$TMUX` sends it to the real server, and so does a `TMUX_TMPDIR` that does not exist, which is what a lost `$S` makes of it. A `kill-server` there ends every agent session, this one included.

  A stand-in for `claude` is a shell script run as the pane of `tmux -S "$T" new-session -d -s cdash-demo -c /tmp`: it writes `$CLAUDE_DIR/sessions/$$.json`, then reads lines from a FIFO and writes the status and transcript lines it is told to.

- [ ] **Step 2: Drive it with one Node script** that holds `/api/live` open and, after each `changed`, fetches `/api/sessions`: busy → idle with "Done." → a new prompt → idle with "Merge it?" → `waiting` / `permission prompt`. Write each `idle` 200 ms before that turn's `turn_duration` line, as Claude does. Expected states, in this order and with no `seen` between them: working, finished, working, needs/reply, needs/terminal. Print the time from each write to the matching answer. Expected: under 2 s each, and under 7 s for the permission prompt.

- [ ] **Step 3: Restart that agent** (by the PID in `$S/pid`, checked with `ps -p`, never by name) after a "Done." turn: still `finished`, same `since`.

- [ ] **Step 4: Open today's page on it** in a browser tab of its own, phone and desktop width: it renders as before and the console shows no error. Then stop the agent by PID and that tmux server: `tmux -S "$T" display-message -p '#{socket_path}'` must print `$T`; only then `tmux -S "$T" kill-server`.

- [ ] **Step 5: Correct the spec** where this plan found better facts: Claude's session file has `promptedAt` and `statusUpdatedAt`, so "No part of the agent records when a turn started" no longer holds; and step 1 also changes a plain terminal's folder on today's page. Commit `docs: what the agent step found`.
