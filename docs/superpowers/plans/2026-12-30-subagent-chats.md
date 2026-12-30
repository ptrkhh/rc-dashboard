# Subagent Chats Implementation Plan (PR 1)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** From a session's chat you open one of its subagents, follow it live and send it a message, on every screen size.

**Architecture:** A subagent gets a hub of its own, kept apart from the sessions' hubs and fed from the subagent's own record. Its messages go through the main session's hub, which already does one thing at a time, so nothing else presses keys meanwhile. That hub types to the subagent directly where the design allows it, and otherwise sends the main session a prompt to pass the message on. The page reuses the chat screen: a subagent takes the main chat's place and is one more step in the history.

**Tech Stack:** Rust (tokio, axum), Node for the Codex and OpenCode bridges, plain JS in `public/`, `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-30-subagent-chats-design.md`. The sidebar ("second step") is PR 2 and not in this plan.

## Global Constraints

- Start only when #128, #129 and #131 are merged: rebase this branch on master first, then check the names below against the code. This plan was written against master with those three and #132 merged in.
- Never: a message to the wrong agent; Esc or `x` while a subagent is on Claude's screen; typing into someone's unsent text.
- Every key press on Claude's pane happens inside the main hub's actor, and only after `screen::home` succeeded.
- A subagent is addressed by session name and its own ID. The ID is 1 to 64 of `A-Z a-z 0-9 _ -`, and is checked for form and for belonging to that session before it reaches a path or a request.
- A subagent's record is read only while someone watches it or a message to it is still under way.
- Texts on screen are the design's, word for word. Titles, tasks and messages are set with `textContent`, or through `cdashMd` as in the main chat.
- `public/home/*.js` also draws the landing page's demo: it must work with a list that knows nothing of subagents.
- No new crates or packages. `std::process::Command` and `tokio::process::Command` are not allowed; use `ctx.runner`.
- All of these pass before every commit: `npm test`, `cargo test --all --locked`, `cargo clippy --all-targets --locked -- -D warnings -D clippy::disallowed_types`. Use this worktree's own `target/`.
- Never stop, kill or restart `cdash-agent`. A dev agent binds `127.0.0.1` on a free `PORT`, with the `CF_*` and hook variables unset.

## Review Focus

- More than five subagents: Claude's list shows five and scrolls (`↓ 2 more`). The message still reaches the right one (Task 1).
- A session renamed with `/rename` has a name on the box's border on the main screen too. It is not taken for a subagent, also when both have the same name (Task 1).
- Two messages to the same subagent right after each other: both arrive, in order, each with its own status (Task 5).
- The phone sleeps while a message waits to be read or passed on: back online its status is right, and it is there once (Task 7).
- A Codex or OpenCode session started before this update has the old bridge. Its lines stay plain, and nothing meant for a subagent lands in the main session (Task 8).

## Between agent and page

Tasks 3 to 9 share these names.

- **Address:** `GET /api/chat?name=<session>&agent=<id>&after=&epoch=`. An older agent ignores `agent`, so the page opens a subagent only after a state frame with `agents: true`.
- **State frame, new fields:**
  - `agents: bool`: subagents of this session can be opened.
  - `waits: [{id, call, title, started}]`: those the main session waits for now. They are not in `tasks`.
  - `sub: null` in a main chat. In a subagent's: `{title, running, to: "agent" | "main" | "no", asking, mail: [{cid, text, status, error?}]}`. `to` is the way a message takes now, `asking` says that the main session waits for the user. `mail` status is `sent` (typed in, not read yet), `passing`, `passed` or `refused`; an entry goes once an event shows its text.
- **Event** `{"type":"cdash","subtype":"agent","state":"started"|"ended"|"told","agent":<id>,"call"?:<tool call id>,"title"?:…}`, with `ts` and `uuid` as usual. It comes from the record alone, so a second read gives the same events. `told` means that the main session has sent this subagent a message.
- **User events in a subagent's chat,** by `src`: `task`, `main` and `agent` are boxes; `steer` (typed directly) and `passed` are bubbles.
- **Frame** `{"t":"stop","error":<text>}`: Stop could not be done.

## Files

| File | Responsibility |
|---|---|
| `crates/agent/src/chat/screen.rs` (new) | Claude's list of agents: reading it, going back to main, typing to one |
| `crates/agent/src/chat/sub.rs` (new) | A subagent's hub: finding its record, whether it runs, its messages |
| `crates/agent/src/chat/tap.rs` | Agent events in a main record; a subagent's record |
| `crates/agent/src/chat/hub.rs` | `Hub::agents`, `Hub::to_agent`, the new state fields |
| `crates/agent/src/chat/claude.rs`, `picker.rs`, `rewind.rs` | Home before every key; direct or passed on |
| `crates/agent/src/chat/native.rs`, `collect/chat-feed.mjs`, `codex-remote.mjs`, `opencode-remote.mjs` | A second feed per subagent over the same socket |
| `crates/agent/src/chat/testdata/agents/` | Recorded screens and records, committed with this plan |
| `public/chat/store.js`, `sheets.js`, `view.js`, `public/home/popup.js` | Lines, dropdown, the subagent's chat |
| `public/home/home.js`, `public/app.js` | One step in the history per open subagent |

The screens in `testdata/agents/` are from Claude Code 2.1.354: `main` (seven subagents, cursor in the box), `list-on-main`, `list-scrolled`, `open` (Golf, the seventh), `queued`, `back-in-list` (also `.ansi`), `home`, `narrow` and `narrow-open` (45 columns), `stopped`, `nested`. A blank line separates the mode line from the list. In the `.jsonl` files the wrapping is Claude's and the messages are made up.

---

### Task 1: Claude's screen, and home before every key

**Files:**
- Create: `crates/agent/src/chat/screen.rs`; modify `chat/mod.rs`
- Modify: `chat/rewind.rs` (`Tui`), `chat/claude.rs` (`send`, `stop`, `set`, `clear_input`, `rewind`, `rewind_undo`, `TmuxTui`), `chat/picker.rs` (`footer_mode`, `clear_leftover`), `chat/hub.rs` (`ClientFrame::Stop`), `public/chat/view.js` (toast for the `stop` frame)

**Interfaces:**
- Consumes: `trait Tui`, `tmux_io::{paste_raw, key, clear_input}`.
- Produces, in `chat::screen`:
  - `struct List { cursor: Option<usize>, shown: Option<usize>, rows: usize, above: usize, below: usize }`, `fn list(screen: &str) -> Option<List>`. `rows` are the visible ones with `main`; positions count from the top of the whole list, `main` is 0, and `above` comes from `↑ N more`.
  - `fn border(screen: &str) -> Option<String>`: the name on the input box's upper border.
  - `enum Fit { No, Cut, Full }`, `fn fits(border: &str, title: &str) -> Fit`
  - `fn at_home(screen: &str) -> bool`
  - `async fn home(tui: &impl Tui) -> Result<(), String>`
  - `async fn type_to(tui: &impl Tui, guess: usize, title: &str, cut_ok: bool, text: &str) -> Result<bool, String>`: `Ok(false)` when nothing was sent and the main session should pass it on.
  - `const NOT_HOME: &str = "Claude's screen shows a subagent. Go back to the main session in Terminal first"`
- `Tui` gains `fn paste(&self, text: &str) -> impl Future<Output = Result<(), String>> + Send`, without Enter; the default refuses.

- [ ] **Step 1: Write the failing tests for reading** (screens through `include_str!`)

```rust
#[test]
fn the_list_is_read_by_place_also_scrolled_and_narrow() {
    let at = |s| { let l = list(s).unwrap(); (l.cursor, l.shown, l.rows, l.above, l.below) };
    assert_eq!(at(MAIN), (None, Some(0), 6, 0, 2));
    assert_eq!(at(LIST_ON_MAIN), (Some(0), Some(0), 6, 0, 2));
    assert_eq!(at(LIST_SCROLLED), (Some(7), Some(0), 6, 2, 0));
    assert_eq!(at(OPEN), (Some(7), Some(7), 6, 2, 0));
    assert_eq!(at(QUEUED), (None, Some(7), 6, 2, 0));
    assert_eq!(at(NARROW_OPEN), (Some(2), Some(2), 3, 0, 0));
    assert_eq!(list("❯ hi\n  ● main\nsome reply"), None, "text of the conversation is no list");
}
#[test]
fn the_border_names_who_gets_the_text() {
    assert_eq!(border(OPEN).as_deref(), Some("Golf"));
    assert_eq!(border(MAIN).as_deref(), Some("my-session"));
    assert_eq!(border(NESTED), None);
    let cut = border(NARROW_OPEN).unwrap();
    assert_eq!(cut, "Beta loop with quite a long descriptive n…");
    assert!(matches!(fits(&cut, "Beta loop with quite a long descriptive name"), Fit::Cut));
    assert!(matches!(fits("Golf", "Golf 2"), Fit::No));
}
#[test]
fn home_is_main_on_screen_with_the_cursor_in_the_box() {
    for s in [MAIN, HOME, NARROW, NESTED, STOPPED] { assert!(at_home(s)); }
    for s in [LIST_ON_MAIN, LIST_SCROLLED, BACK_IN_LIST, OPEN, QUEUED, NARROW_OPEN] { assert!(!at_home(s)); }
    assert!(!at_home("── Golf ─\n❯ Message @general-purpose…\n─────"), "a subagent on screen without its list");
}
```

In `picker.rs`: `footer_mode(MAIN)`, `footer_mode(NARROW)` and `footer_mode(QUEUED)` are `Some("bypassPermissions")`, `footer_mode(LIST_ON_MAIN)` is `None`, and the present test about a transcript line that quotes a footer still passes.

- [ ] **Step 2: Run** `cargo test -p cdash-agent --locked chat::screen`. Expected: does not compile, `list` is missing.
- [ ] **Step 3: Implement `list`, `border`, `fits`, `at_home`.** Only lines below the input box's lower border count as the list. `footer_mode` drops the list's lines and blank ones, then looks at the last three as today.
- [ ] **Step 4: Write the failing tests for moving.** `struct FakeClaude` implements `Tui` over a model of the screen: titles, cursor, shown, box text, five visible rows. It behaves as the design's "The screen" says, records every key, and **panics on `Escape` or `x` while a subagent is shown or the cursor is in the list**.

```rust
async fn home_comes_back_from_everywhere()   // from each of: in the box; in the list on main, on row 3; Golf open, cursor on its row and in the box; ends at_home, and Enter was pressed only on main
async fn home_gives_up_when_the_screen_does_not_follow()  // keys do nothing: Err(NOT_HOME) within 3 s, at most 30 keys
async fn type_to_reaches_the_seventh_of_seven()  // Ok(true), Golf got "hello", at_home afterwards
async fn type_to_tries_the_next_row_when_a_finished_one_left_the_list()  // guess is off by one: Ok(true), the right one got it
async fn type_to_leaves_when_nobody_fits()  // Ok(false), nothing pasted, at_home
async fn type_to_takes_a_cut_name_only_when_told_it_is_the_only_one()  // cut_ok false: Ok(false); true: Ok(true)
async fn type_to_takes_the_text_out_when_the_border_changes_before_enter()  // Ok(false), box empty, no Enter after the paste, at_home
async fn type_to_finds_unsent_text_in_the_box()  // Err(rewind::DRAFT), nothing pasted, at_home
async fn a_session_named_like_a_subagent_is_not_that_subagent()  // both "Golf", the row is gone: Ok(false), main got nothing
```

- [ ] **Step 5: Implement `home` and `type_to`.** One key, then read until the screen shows its effect, at most 1 s (`rewind::watch`). `home` moves `❯` to row 0, presses Enter only there and only if `shown != Some(0)`, then Up. `type_to` opens the row at `guess`, then the ones after it, then those before it, eight at most; it checks `shown != Some(0)` and the border before the paste, and again 400 ms after it; then Enter, then `home`. After Enter it answers `Ok(true)` even when `home` fails: the text is sent, and the next key goes home first anyway.
- [ ] **Step 6: Write the failing tests for the callers,** with the tmux stub in `claude.rs` extended by a `screen` file it prints on `capture-pane`:

```rust
async fn stop_with_a_subagent_on_screen_goes_home_first()   // the keys end in Up, Escape
async fn stop_that_cannot_get_home_presses_no_escape_and_says_so()  // Err(NOT_HOME), no Escape
async fn send_set_and_rewind_go_home_first()  // for each: the first keys lead home; when home fails: Err(NOT_HOME), and no paste
```

and in `hub.rs`: `a_failed_stop_is_told_to_the_page`: the reply to `ClientFrame::Stop` is `{"t":"stop","error":NOT_HOME}`, and `stopped_at` stays unset, so the next message is not refused with "stopping".
- [ ] **Step 7: Call `home` first** in `ClaudeEngine::{send, stop, set, clear_input, rewind, rewind_undo}` and `clear_leftover`. At home it costs one screen read and no key. Answers go through the hook and press nothing.
- [ ] **Step 8: Run** the three checks. Expected: PASS.
- [ ] **Step 9: Commit** `fix(chat): Stop and messages reach the main session when a subagent is on Claude's screen`

### Task 2: A subagent's record

**Files:**
- Modify: `crates/agent/src/chat/tap.rs`

**Interfaces:**
- Produces: `Tap::sub(fork: bool) -> Tap`. Its `feed` reads sidechain records; everything else in `Tap` works as for a main record, so nested agents, their tasks and usage come along. A `Tap::default()` still skips sidechain records.
- Produces: `src` values `task`, `main`, `agent`, `steer`, as in "Between agent and page".

- [ ] **Step 1: Write the failing tests**

```rust
#[test]
fn a_subagents_record_shows_who_said_what() {
    assert_eq!(prompts(Tap::sub(false), SUBAGENT), [
        ("task", "Review the auth code and list the problems."),
        ("steer", "line one\nline two of it\nline three"),
        ("steer", "A long one,\nin two lines."),
        ("main", "Look at the login page first."),
        ("agent", "The API is ready."),
        ("steer", "What about logout?"),
        ("main", "Also check the cookies."),
        ("agent", "The API is ready."),
    ]);
}
```

`prompts` feeds each line and returns `(src, content)` of the `user` events with text. Two more: `a_forks_task_is_what_follows_your_directive` (`fork.jsonl` gives exactly `("task", "Check the login page.")`, and no event shows the main session's `Agent` call), and `a_main_record_still_skips_sidechain_records` (no events from `subagent.jsonl` with `Tap::default()`).
- [ ] **Step 2: Run** `cargo test -p cdash-agent --locked chat::tap`. Expected: FAIL, `sub` is missing.
- [ ] **Step 3: Implement.** The kind comes from `origin.kind` (the attachment's or the record's), never from the text. The wrapping to take off is in the design's table: the first line, and for `human` and `peer` everything from the closing paragraph on; then `clean`. `task-notification` gives no event but still ends tasks. The first `user` record is the task whatever it holds; with `fork`, everything before the record with "Your directive:" is skipped. A message without the expected wrapping is shown whole.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(chat): read a subagent's own record`

### Task 3: The main chat knows its subagents

**Files:**
- Modify: `crates/agent/src/chat/tap.rs`, `chat/hub.rs`, `chat/claude.rs` (`run`)
- Create: `crates/agent/src/chat/sub.rs` with the metadata reader

**Interfaces:**
- Produces: the `agent` event; the `agents` and `waits` fields.
- Produces, `tap.rs`: `Tap::open_agents(&self) -> Vec<(String, String, Option<String>)>`: call ID, description and start of `Agent` calls without a result. A turn's end empties it.
- Produces, `sub.rs`: `struct Meta { id: String, description: String, call: Option<String>, parent: Option<String>, fork: bool }`, `async fn metas(dir: &Path) -> Vec<Meta>` over `<transcript without .jsonl>/subagents/agent-*.meta.json`; `fn pass_on(id: &str, nick: Option<&str>, text: &str) -> String` and its reverse `fn passed_on(prompt: &str) -> Option<(String, String)>` (ID, message).
- Produces, `hub.rs`: `EngineMsg::Waits(Vec<Value>)`, `EngineMsg::Agents(bool)`, `Hub::agents(&self) -> Arc<Agents>`:

```rust
pub struct Agents {
    pub can: bool,                              // subagents can be opened
    pub over: bool,                             // the session has ended
    pub asking: bool,                           // as Actor::waits()
    pub running: Vec<Value>,                    // `tasks` of kind agent
    pub waits: Vec<Value>,
    pub ended: HashMap<String, String>,         // id to the time of its last end
    pub passed: HashMap<String, Vec<String>>,   // id to the messages the main session was asked to pass on
}
```

- [ ] **Step 1: Write the failing tests** in `tap.rs`:

```rust
fn a_background_agent_starts_with_its_result_and_ends_with_its_notification()
// started {agent:"a79523a098cb38a00", call:"toolu_a", title:"Alpha loop"}, then ended {agent} with the notification's ts; killed ends it too
fn an_agent_the_session_waited_for_starts_and_ends_with_its_result()
// the result has agentId and no isAsync: a started event with the call's ts, an ended one with the result's; tasks() stays empty
fn a_resumed_agent_is_listed_under_its_description()
// replaces the title assertions of `a_resumed_agent_runs_again…`: title "Alpha loop", not the message's summary
fn a_message_from_the_main_session_is_told()   // SendMessage with a result that is no error: {state:"told", agent:<to>}
fn open_agents_lists_calls_without_a_result_until_the_turn_ends()
fn feeding_the_same_record_twice_gives_the_same_events()
```

in `sub.rs`: `passed_on(&pass_on("a1", None, "one\n\ntwo"))` is `Some(("a1", "one\n\ntwo"))`, the same with `Some("Scout")`; both prompts equal the design's wording plus a blank line and the message; and `passed_on("The user has a message for you")` is `None`. In `hub.rs`: `the_state_names_agents_and_waits`, `agents_collects_ends_and_passed_messages`, `a_reset_forgets_them`. In `claude.rs`: `an_agent_the_session_waits_for_is_linked_by_its_metadata` (an open call and an `agent-<id>.meta.json` with that `toolUseId` give `waits: [{id, call, title, started}]`; the result empties it).
- [ ] **Step 2: Run** `cargo test -p cdash-agent --locked chat::`. Expected: FAIL.
- [ ] **Step 3: Implement.** The loop in `claude.rs` looks into the folder only while an open call has no ID yet. Titles come from the `Agent` call's `description`, kept by agent ID for later starts. `turn.rs`, `notify.rs` and the session list must not change what they say: run their tests, and add to `turn.rs` that an `agent` event neither opens nor closes a turn.
- [ ] **Step 4: Run** the three checks. Expected: PASS.
- [ ] **Step 5: Commit** `feat(chat): the chat says which line belongs to which subagent`

### Task 4: Open a Claude subagent and follow it

**Files:**
- Modify: `crates/agent/src/chat/sub.rs`, `chat/hub.rs`, `collect/ctx.rs`, `collect/validate.rs`, `http/routes.rs` (`get_chat`)

**Interfaces:**
- Consumes: `Tap::sub`, `sub::metas`, `Hub::agents`, `claude::Tail`.
- Produces: `validate::assert_agent_id(&str) -> Result<(), BadRequest>`; `sub::hub_for(ctx: &Arc<Ctx>, name: &str, id: &str) -> Result<Hub, Refused>`; `Ctx::subchats: tokio::sync::Mutex<HashMap<(String, String), Hub>>`; `EngineMsg::Sub(Value)` for the `sub` field.
- Produces: the hub's `working` is `sub.running`; `waiting` is always false. Its socket counts as looking at the session, as the main chat's does.
- Produces: `struct SubEngine { main: Hub, over: Hub, id: String, source: Source }`. `main` is the session's hub, `over` the hub of whoever started this subagent. For a nested one that is another subagent's hub, at most five levels up.

- [ ] **Step 1: Write the failing tests**

```rust
fn an_agent_id_is_plain()  // ok: "a79523a098cb38a00", a UUID, "ses_1"; refused: "", 65 characters, "../x", "a/b", "a.b", "é"
async fn a_subagent_of_another_session_is_refused()   // its file exists under another sid: BadRequest("no such agent in this session")
async fn a_subagents_chat_shows_its_record_and_goes_on()  // task first, an appended record arrives as an event
async fn older_pages_and_pictures_come_from_its_record()  // `history` numbers match the live events; pictures go through `stash_images`
async fn it_runs_while_the_list_or_the_waiting_session_has_it()  // sub.running and sub.to: running → "agent"; waits → "no"; neither → "main"; same description twice → "main"; nested → "main"
async fn a_message_read_after_its_end_makes_it_run_again()  // until the next end, or the session's
async fn a_nested_agent_is_running_by_its_parents_record()
async fn a_passed_on_message_is_the_users()   // `main` event with a text from Agents::passed: src "passed"; a reworded one stays "main"
async fn stop_and_settings_do_nothing_here()  // Stop, set, rewind, upload: refused, and no key pressed
async fn unwatched_for_a_minute_it_closes_and_is_read_again_later()
async fn clear_in_the_main_session_ends_it()  // the session's conversation changed: ended
async fn a_subagents_hub_is_not_a_session()   // ctx.chats has one entry; no notification is sent
```

- [ ] **Step 2: Run** `cargo test -p cdash-agent --locked chat::sub validate`. Expected: FAIL.
- [ ] **Step 3: Implement.** `get_chat` checks the ID after the name, before any hub is opened. The record's path is built from the main hub's own transcript path and the checked ID, and must have a metadata file. The hub is spawned without a `Sink`. The loop polls as `claude::run` does, stops after 60 s without a watcher or an open message, and takes `running` from `over.agents()` and from a message read later than `ended[id]`. In a subagent's hub `Actor::send` never holds a message for the turn's end.
- [ ] **Step 4: Run** the three checks. Expected: PASS.
- [ ] **Step 5: Commit** `feat(chat): a Claude subagent's conversation, live`

### Task 5: Send to a Claude subagent

**Files:**
- Modify: `crates/agent/src/chat/hub.rs`, `chat/claude.rs`, `chat/sub.rs`

**Interfaces:**
- Consumes: `screen::type_to`, `sub::pass_on`, `Agents`.
- Produces: `Engine::to_agent(&self, id: &str, text: &str) -> Result<ToAgent, String>` (default: not supported) with `enum ToAgent { Typed, PassOn(String) }`; `Hub::to_agent(&self, id: &str, text: &str) -> Result<Mail, String>` with `enum Mail { Typed, Passing(oneshot::Receiver<Result<(), String>>) }`; `Sent::Passing`; `EngineMsg::Mail { cid: String, result: Result<(), String> }`; `sub.mail`.
- Texts: `NOT_PASSED = "The main session did not pass it on"`, `UNREAD = "The agent stopped before reading it"`, `WAITED_FOR = "The main session is waiting for this agent. You can write to it once it has finished."`

- [ ] **Step 1: Write the failing tests** for the choice, in `claude.rs` with `FakeClaude`'s screens behind the tmux stub:

```rust
async fn a_running_agent_with_its_own_name_is_typed_to()   // Typed
async fn these_go_through_the_main_session()
// each PassOn(pass_on(id, None, text)): it has finished; a finished one has the same description; it is nested; its row is not found; text "/clear"; text "!ls"
async fn an_agent_the_session_waits_for_takes_nothing()    // Err(WAITED_FOR)
async fn unsent_text_in_the_box_refuses_before_any_key()   // Err(rewind::DRAFT)
```

and for the way through, in `hub.rs` and `sub.rs`:

```rust
async fn an_open_question_refuses_as_in_the_main_chat()    // "answer the card first"; nothing typed
async fn passing_on_goes_out_at_once_also_while_busy()     // delivered with steer = working, never held
async fn told_after_the_prompt_was_read_means_passed()     // also when reworded
async fn told_before_the_prompt_was_read_means_nothing()   // an earlier SendMessage to the same agent
async fn the_turn_ends_without_a_word_to_it()              // Err(NOT_PASSED); a turn that ended before the prompt was read does not count
async fn stop_or_the_sessions_end_fails_what_is_under_way()
async fn two_messages_in_a_row_arrive_in_order_each_with_its_status()
async fn a_typed_message_waits_without_a_limit_and_goes_when_read()  // 10 min paused time: still "sent"; then the event: mail is empty
async fn an_agent_that_stops_unread_gives_it_back()        // not running and no event for 10 s: refused, UNREAD; read within that time: no error
async fn mail_is_in_the_state_a_new_socket_gets()
```

- [ ] **Step 2: Run** `cargo test -p cdash-agent --locked chat::`. Expected: FAIL.
- [ ] **Step 3: Implement.** `ClaudeEngine::to_agent` goes home, reads the box, then checks the design's "When to go directly" list with `sub::metas` for all descriptions. `guess` is the subagent's place among `Agents::running`, plus one. `Actor` handles `Cmd::ToAgent` with `refusal()` first, then the engine, and sends a `PassOn` prompt through its own `deliver`. Open requests are `Vec<Passing { agent, prompt, seen, reply }>`: `seen` is set by the user event with that prompt, `told` settles all seen ones for that agent, `result` fails the seen ones that are left. `SubEngine::send` never falls back to passing on after `Ok(true)`: that would deliver twice.
- [ ] **Step 4: Run** the three checks. Expected: PASS.
- [ ] **Step 5: Commit** `feat(chat): send a message to a Claude subagent`

### Task 6: Lines and the dropdown

**Files:**
- Modify: `public/chat/store.js`, `public/chat/view.js`, `public/chat/sheets.js`, `public/home/popup.js`, `public/style.css`
- Test: `test/chat-store.test.mjs`, `test/chat-sheets.test.mjs`, `test/chat-view.test.mjs`, `test/home-popup.test.mjs`

**Interfaces:**
- Consumes: `agents`, `waits`, `tasks`, the `agent` event.
- Produces: rows `{kind: 'agent', key, label: 'Agent: <title>', agent, running, started, ended}`; `cdashSheets.runningItems(state, now, open: id => void) -> items`; `cdashPopup.update(items)`, which repaints an open menu and keeps the focused row; menu items and `{note}` rows take `time: string`. `opts.openAgent(id)` is called for a click.

- [ ] **Step 1: Write the failing tests**

```js
test('every subagent has a line of its own, with its title, time and state')
// two Agent calls in a row, one background (tasks has it) and one waited for (waits has it): two rows, 'Agent: Alpha loop', running, started
test('a finished one keeps its line and how long it ran')             // started and ended from its events; running false
test('one that was started again runs again on the same line')
test('one whose end is not in the record is finished and has no time')
test('without `agents` the lines stay as they were')                   // 'Agent ×2', kind 'tools'
test('an event for a call further up than what is loaded changes nothing and throws nothing')
test('the dropdown lists agents to open and commands as plain rows, each with its time')
test('an empty list says "Nothing is running."')
test('an open menu takes new rows without losing the focused one')
test('the number opens the list, and from the ⋯ menu the list takes that menu’s place')
```

- [ ] **Step 2: Run** `node --test test/chat-store.test.mjs test/chat-sheets.test.mjs test/chat-view.test.mjs test/home-popup.test.mjs`. Expected: the new ones FAIL.
- [ ] **Step 3: Implement.** The Running dialog (`openRunning`, `renderRunning`) goes; its test is replaced by the dropdown's. With `agents` not true the rows are plain. A line without a known ID yet opens the call's details as today. Times tick with the chat's one-second clock through `elapsed`, without redrawing the row.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(chat): a line for every subagent, and a dropdown of what runs`

### Task 7: The subagent's chat on the page

**Files:**
- Modify: `public/home/home.js` (`here`, `steps`, `settle`, `arrived`, `show`, `#chat-close`), `public/app.js` (`openChat`, `paintBars`), `public/chat/view.js`, `public/chat/store.js`, `public/index.html` (`#chat-sub`, a line with a button above the field), `public/style.css`
- Test: `test/home.test.mjs`, `test/chat-view.test.mjs`, `test/chat-store.test.mjs`, `test/frontend-guards.test.mjs`

**Interfaces:**
- Consumes: `sub`, `mail`, the `src` values, `opts.openAgent`.
- Produces: `here.agent: string | null`, the open subagents' IDs joined by `/`, outermost first, each one step in the history. `go({agent})`; `go({chat})` to another chat clears it. `deps.openChat(name, agentId | null, leftId | null)`: `leftId` is the subagent just left, whose line gets the focus and is scrolled into view if it is loaded.

- [ ] **Step 1: Write the failing tests for the history**

```js
test('a subagent is one step on top of its chat, a nested one another; Back and ← undo one at a time')
test('closing the chat or opening another takes the subagents’ steps along')
test('a reload with a subagent open shows it again, and Back leads to its chat')
test('a second tap on the same line while it opens adds no step')
```

- [ ] **Step 2: Write the failing tests for the chat**

```js
test('the socket asks for the subagent')          // '/api/chat?name=cdash-a&agent=a1'
test('its bar has ←, the title and "in Fix login · Working", and none of Search, Changes, Browser, Terminal, ⋯')
test('task and messages from others are boxes: "Task from the main session", "From the main session", "From another agent"')
test('a typed and a passed-on message are bubbles')
test('the field says "Message this agent…", without paperclip, command menu and Stop; "/clear" goes out as text')
test('its draft is its own')                      // 'cdash-draft:cdash-a/a1'; the main chat's stays
test('the line above the field')
// !running, to "main": 'This agent has finished. The main session will pass your message on.'; to "agent" and finished (OpenCode): none
// to "no": 'The main session is waiting for this agent. You can write to it once it has finished.', field off; asking: 'The main session needs your answer first.' with 'Open the main chat', field off, its text stays
test('statuses')
// 'Sending…' (to "agent") / 'Asking the main session to pass it on…' (to "main"); sent: 'Waiting for the agent to read it'; passed: 'Passed on by the main session'; refused: the error, Edit, Send again
test('no Send again and no "Not confirmed" while it waits, however long')
test('back online a waiting message is there once, with the status in `mail`')   // also after leaving the chat and coming back
test('a finished subagent’s last call without a result does not spin')
test('no row can be rewound, and there is no End session under the last reply')
```

- [ ] **Step 3: Run** `node --test test/home.test.mjs test/chat-view.test.mjs test/chat-store.test.mjs test/frontend-guards.test.mjs`. Expected: the new ones FAIL.
- [ ] **Step 4: Implement.** The same `open(opts)` with `opts.agent`; what a subagent's chat lacks is hidden by one class on `#chat`. `mail` entries match `mine` by `cid`; one that waits and is unknown to the page is added from its `text`.
- [ ] **Step 5: Run** `npm test`. Expected: PASS.
- [ ] **Step 6: Look at it** against the mockup's `phone.png` in a dev agent, at 390 and 1440 px wide, light and dark, and open the landing page's demo once.
- [ ] **Step 7: Commit** `feat(ui): open a subagent from its line and write to it`

### Task 8: Codex

**Files:**
- Modify: `crates/agent/src/collect/chat-feed.mjs`, `collect/codex-remote.mjs`, `chat/native.rs`, `chat/sub.rs`
- Test: `test/chat-feed.test.mjs`, `test/codex-native.test.mjs`, `native.rs`, `sub.rs`

**Interfaces:**
- Consumes: `EngineMsg::Agents`, `ToAgent::PassOn`, `sub::pass_on`.
- Produces: `new ChatFeed({…, agent})` with `agent: async id => ChatFeed | null`. A client whose first line is `{"after":…,"epoch":…,"agent":"<id>"}` is handed to that feed, or closed. Both `hello` lines tell what they are: the main one has `agents: true`, a subagent's has `agent: "<id>"`.
- Produces: `native::start(sock, log, name, agent: Option<String>)`; the op `agent_send {id, text}`, answered by `{typed: true}` or `{name: "<nickname>"}`.

- [ ] **Step 1: Write the failing tests** on the JS side:

```js
test('a first line with an agent gets that agent’s feed, and none gets the main one')
test('an agent nobody knows closes the socket and says nothing of the main conversation')
test('a Codex subagent’s feed has its earlier and its live turns; the main one has its line')
// line: tool_use {name: 'Agent', id: <item.id>, input: {description: 'sleep sequence'}} from agentPath '/root/sleep_sequence', then an agent event; without a path the nickname
test('completed and interrupted end it, interacted is told')
test('a thread of another session is refused')                         // parentThreadId is neither the session nor one of its subagents
test('a passed-on message shows in the subagent’s feed once `interacted` came')   // src 'passed'; also after closing and opening the feed; gone when the turn ends without it
test('replaying history gives the same events as living through it')
```

and in Rust: `a_bridge_without_agents_leaves_them_closed` (no `agents` in its `hello`: state has `agents: false`, and `sub::hub_for` answers "restart this session to open its subagents"); `a_feed_that_is_not_the_agents_is_dropped` (the `hello` lacks `agent: <id>`: unreadable, no event reaches the page, nothing can be sent); `codex_messages_go_through_the_main_session` (`PassOn(pass_on(id, Some("Scout"), text))`, delivered with `turn/steer` while a turn runs; `sub.to` is always `"main"`).
- [ ] **Step 2: Run** `node --test test/chat-feed.test.mjs test/codex-native.test.mjs` and `cargo test -p cdash-agent --locked chat::native chat::sub`. Expected: the new ones FAIL.
- [ ] **Step 3: Implement.** The handler that turns a thread's events into feed calls takes the feed and the thread as arguments; the main thread's state and turn ID stay out of it (the present test "a subagent thread never reaches the conversation…" must pass unchanged). History comes from `replayHistory` with the subagent's thread. Whether it runs comes from the main feed's tasks. The feed is made for the first client and dropped with the last one. Times are the items' `startedAtMs` and `completedAtMs`, else the turn's.
- [ ] **Step 4: Run** the three checks. Expected: PASS.
- [ ] **Step 5: Commit** `feat(chat): Codex subagents open and take messages`

### Task 9: OpenCode

**Files:**
- Modify: `crates/agent/src/collect/opencode-remote.mjs`, `chat/sub.rs`
- Test: `test/opencode-native.test.mjs`

**Interfaces:**
- Consumes: the `agent` option of `ChatFeed`, `agent_send`, `submitPrompt`, `historyMessages`.

- [ ] **Step 1: Find out, with a reachable model, before writing code:** start a session, let it start a subagent, and `POST /api/session/<child>/prompt` with `delivery: "steer"` while that one works. Note in the PR whether it was read during the run, and when `metadata.sessionID` of the `subagent` part is set (at the start or only at its end). If no model is reachable, stop here and ask: Tasks 1 to 8 stand without this one.
- [ ] **Step 2: Write the failing tests**

```js
test('an OpenCode subagent has its line, linked by metadata.sessionID')      // part name 'subagent', input.description is the title; shown as 'Agent'
test('its feed has the child’s messages, its first one as the task')
test('a message goes to the child session, running or finished')             // POST to the child's /prompt with delivery 'steer'; answer {typed: true}; `sub.to` is always "agent"
test('a session with another parentID is refused')
```

If step 1 says that a working subagent does not take messages, the third test becomes: `sub.to` is `"no"` while it runs, with the line "This agent takes messages once it has finished."
- [ ] **Step 3: Run** `node --test test/opencode-native.test.mjs`. Expected: the new ones FAIL.
- [ ] **Step 4: Implement.** While `metadata.sessionID` is missing, the line is linked by the child session with the same title that started last; the dropdown has the ID in any case.
- [ ] **Step 5: Run** the three checks. Expected: PASS.
- [ ] **Step 6: Commit** `feat(chat): OpenCode subagents open and take messages`

### Task 10: By hand

A dev agent on its own port and state folder, with its own tmux sessions; cheap models. Everything found gets a test in its task's file first.

- [ ] **Step 1: Each tool:** open a running and a finished subagent, scroll up, send to both, leave with ← and with Back.
- [ ] **Step 2: Claude Code:** with a busy main session; two subagents of the same name; seven at once, to the last one; a nested one; unsent text in the Terminal; a 45-column pane; a subagent left open in the Terminal, then Stop, a message, a plan switch and a rewind in the main chat; right after a direct message, Stop and a message to the main session.
- [ ] **Step 3: An older Codex session,** started with the agent from master and kept over the update: its lines are plain, the dropdown works, nothing breaks.
- [ ] **Step 4: The user's phone:** open from the line and from ⋯, write, let it sleep while a message waits, Back.
- [ ] **Step 5: README and `docs/screenshots`:** one sentence where the chat is described; no new picture unless the present ones show the Running dialog.
- [ ] **Step 6: Commit** what is left as `docs: subagent chats`, and list in the PR what was tested by hand and what was not.

## Decided while planning

- The design says that the name on the border must be gone after going back. In a session renamed with `/rename` the main screen has a name there too, so the `●` in front of `main` decides instead.
- A message to a subagent of a subagent goes through the main session. Tested on 2026-12-30 with Claude Code 2.1.354: it arrived after 4.2 s. Claude's list has no row for it, so it can never be typed directly.
- A Codex subagent's history can be read after the app server was restarted (tested on 0.179.0), and while it runs.
- `mail` is part of the state and not a new kind of ack, so a page that was offline is right again with its first frame.
- With an agent too old for this, the number opens the dropdown too, with plain rows. The dialog is not kept for it.
- One that finishes while it is on Claude's screen and starts again for your message is shown as working in its own chat, but is missing from "N running" until Claude's record names it again.
