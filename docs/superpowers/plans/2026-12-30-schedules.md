# Schedules Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A session can be scheduled, once or repeating, set up in a chat, and run with nobody there, for Claude Code, Codex and OpenCode.

**Architecture:** A new module `crates/agent/src/schedule/` in the agent. Pure functions decide what is due, skipped, ended and closed; one loop per computer acts on them with what exists: `launch_session`, the chat hub, `kill_session` and the notes channel. Setup is a normal session that gets a guide as its first message and saves through a new `schedule` subcommand. The page gets one dialog, built like Remote access.

**Tech Stack:** Rust (agent, tokio, axum), `jiff` for time zones, plain JS page, Kotlin plugin and Tauri app for notification texts.

**Spec:** `docs/superpowers/specs/2026-12-30-schedules-design.md`. Read it first; exact wording and rules are there.

## Global Constraints

- One new dependency, agent only: `jiff = { version = "0.2.35", features = ["tzdb-bundle-always"] }`.
- Files under `<claude_dir>/cdash-schedules/<id>/` are written with `fsio::write_atomic_private`.
- `schedule.json` is written by `save` and the switch only; `state.json` only by the agent that holds `cdash-schedules.lock`.
- Look every 5 s. Late off allows 2 min. Late default: on, 30 min. Ready within 90 s. 50 runs kept. Instructions at most 24 KB (24 × 1024 bytes).
- Times in code and JSON are epoch milliseconds, `i64`.
- Page code builds elements with `createElement`; no `innerHTML` with anything the agent says.
- Before each commit: `cargo test -p cdash-agent --locked`, `cargo clippy --all-targets --locked -- -D warnings -D clippy::disallowed_types` for Rust, `npm test` for the page.
- One `target/` per worktree and `CARGO_INCREMENTAL=0`. Never stop or restart `cdash-agent`, and never `pkill -f cdash`. A dev agent binds 127.0.0.1 on its own ports with `CDASH_HOOK_TOKEN`, `CDASH_CF_AUD` and `CDASH_CF_TEAM_DOMAIN` unset, and is stopped by its own PID only.

## Review Focus

- The folder was moved or deleted since setup: the run fails, the reason names the folder, a notification goes out, the schedule stays on (task 6).
- One unreadable `schedule.json`: the other schedules still run, and the dialog names the broken one (tasks 2 and 9).
- Two schedules due in the same minute in one folder: both start, each in its own session (task 6).
- A schedule deleted while its run goes: the run goes on, and its folder does not come back (task 6).
- Instructions with backticks, `$(…)`, quotes, blank lines and emoji: saved and sent unchanged (task 8).

## Files

| File | Holds |
|---|---|
| `schedule/mod.rs` | types, check, load, save, switch, delete |
| `schedule/clock.rs` | due times and every sentence about time |
| `schedule/rules.rs` | pure decisions: start, skip, ended, regular, closable |
| `schedule/start.rs` | `first_message` |
| `schedule/runner.rs` | the lock, the loop, start, follow, close |
| `schedule/text.rs`, `schedule/guide.md` | the opening, the setup guide, the command line |
| `schedule/cli.rs` | `schedule save` and `show` |
| `http/schedules.rs` | the routes |
| `public/schedules.js` | the dialog |

---

### Task 1: The first message reaches a brand-new session

The proof the rest depends on. **If a tool fails step 5, stop and tell the user.**

**Files:** Create `schedule/mod.rs` (module line only), `schedule/start.rs`, `crates/agent/tests/first_message_live.rs`. Modify `lib.rs`, `chat/picker.rs`.

**Interfaces:** Produces `pub async fn first_message(ctx: &Arc<Ctx>, name: &str, text: &str) -> Result<i64, String>` (when it was sent); `pub(crate) async fn is_idle(ctx: &Ctx, pid: i32) -> bool` in `picker.rs`.

- [ ] **Step 1: Failing tests** in `start.rs`, on the stub tmux and `fixture_with` of `chat/claude.rs`:
  - `a_message_waits_until_claude_is_idle`: status `busy` for 1 s, then `idle`; the stub's `paste-buffer` is called only after that, once.
  - `a_session_that_never_gets_ready_is_an_error`, with paused time: `Err("The session did not get ready within 90 seconds.")`.
  - `a_message_without_a_turn_is_an_error`: `Err("No turn began after the message was sent.")` after 60 s.
  - `a_refused_message_says_why`: the error contains the hub's own reason.
- [ ] **Step 2:** `cargo test -p cdash-agent schedule::start` fails to compile.
- [ ] **Step 3: Implement.** Retry `hub_for` until it answers, `hub.subscribe(None, None)` (returns once the chat is ready), for Claude also wait for `is_idle`, then `hub.command(ClientFrame::Send { .. })`. An ack other than `sent` or `done` is a refusal. A turn began when `hub.now()` is busy or its `turn.started` is not before the send.
- [ ] **Step 4:** The tests pass.
- [ ] **Step 5: Live, by hand.** `first_message_live.rs` has one `#[ignore]` test per tool. It builds a `Ctx` on the real Claude folder without `serve`, launches in a new empty folder with the cheapest model (`haiku` for Claude; the tool's own default for the others), sends "Reply with the single word pong.", waits for `turn.ended`, and ends only the session it started. Run each five times: `cargo test -p cdash-agent --test first_message_live -- --ignored --test-threads=1`. Expected: 15 passes.
- [ ] **Step 6: Live, Claude's refusal.** Start `claude --dangerously-skip-permissions --settings` by hand with the JSON of task 5 and `"permissions":{"ask":["Bash(touch:*)"]}`. A `touch` is refused and the turn ends, in the main session and in a subagent. `AskUserQuestion` still shows its question.
- [ ] **Step 7: Live, questions.** In each tool, a question and an MCP form show "Needs you" in the dashboard. Write what was seen in steps 5 to 7 in `CLAUDE_FINDINGS.md`.
- [ ] **Step 8:** Commit `feat(schedule): send the first message to a new session`.

### Task 2: What a schedule is, and its files

**Files:** `schedule/mod.rs`, `Cargo.toml`.

**Interfaces:** Produces

```rust
pub struct Schedule { pub id: String, pub name: String, pub dir: String, pub model: String, pub effort: Option<String>,
    pub variant: Option<String>, pub instructions: String, pub when: When, pub time_zone: String, pub late: Late, pub on: bool,
    /// Due times up to here do not count: when it was saved or switched on.
    pub since: i64 }
pub enum When { Once { once: String }, Weekly { days: Vec<Day>, times: Vec<String> } } // untagged; "2027-01-04T03:00", "03:00"
pub enum Day { Mon, Tue, Wed, Thu, Fri, Sat, Sun }                                      // "mon"
pub struct Late { pub run: bool, pub minutes: u32 }                                     // default true, 30
pub enum Outcome { Finished, Asked, Failed, Skipped, Stopped }                          // Stopped: the user ended it
pub struct Run { pub id: String, pub due: Option<i64>, pub started: i64, pub sent: Option<i64>, pub prompted: Option<i64>,
    pub session: Option<String>, pub sid: Option<String>, pub outcome: Option<Outcome>, pub reason: Option<String>,
    pub ended: Option<i64>, pub blocked: bool, pub open: bool }                         // due None: Run now
pub struct State { pub handled: i64, pub runs: Vec<Run> }                               // newest last
pub struct Draft { /* a checked Schedule without since; id None for a new one */ }

pub fn check(json: &str, now: i64) -> Result<Draft, Vec<String>>;
pub async fn save(claude_dir: &Path, d: Draft, now: i64) -> io::Result<Schedule>;
pub async fn load(claude_dir: &Path, id: &str) -> io::Result<Option<Schedule>>;
pub async fn load_all(claude_dir: &Path) -> (Vec<Schedule>, Vec<String>);              // the ids that cannot be read
pub async fn switch(claude_dir: &Path, id: &str, on: bool, now: i64) -> io::Result<()>;
pub async fn delete(claude_dir: &Path, id: &str) -> io::Result<()>;
pub async fn load_state(claude_dir: &Path, id: &str) -> State;
pub async fn save_state(claude_dir: &Path, id: &str, s: &State) -> io::Result<()>;     // no-op when the folder is gone
```

JSON keys are camelCase (`timeZone`). `id` is 8 lowercase hex characters, checked before it becomes a path.

- [ ] **Step 1: Failing tests.** A helper `job()` returns valid JSON for "Client data", every day 03:00, `Asia/Jakarta`.
  - `each_bad_field_is_named`: one change at a time, and the only message starts with the field: `name:` (empty, 121 characters, a line break), `dir:` (relative, missing, a file), `model:` (`gpt-4`, `terminal`), `effort:` (`ludicrous`), `instructions:` (empty, 24 577 bytes), `when:` (no days, no times, `25:00`, `3:00`, a date in the past, `{"monthly":1}`), `timeZone:` (`WIB`, `Mars/Base`), `late:` (0 and 1441 minutes), `id:` (`../x`, one that does not exist).
  - `two_bad_fields_give_two_messages`.
  - `save_keeps_the_switch_of_an_existing_schedule`: off stays off; a new one is on, whatever the input says.
  - `saving_and_switching_on_move_since_and_switching_off_does_not`.
  - `one_broken_file_does_not_hide_the_others`: `load_all` returns the good one and the broken id.
  - `files_are_private` (0600, folder 0700) and `a_deleted_schedule_does_not_come_back` (`save_state` after `delete` leaves no folder).
- [ ] **Step 2:** They fail to compile. **Step 3:** Implement; `model` and `effort` through `validate.rs`, with the prefixes `launch_session` knows. **Step 4:** They pass.
- [ ] **Step 5:** Commit `feat(schedule): the schedule file and its checks`.

### Task 3: Due times and the sentences about them

**Files:** `schedule/clock.rs`.

**Interfaces:** Consumes `Schedule`, `Run`. Produces

```rust
pub fn latest_due(s: &Schedule, after: i64, now: i64) -> Option<i64>; // in (after, now]
pub fn next_due(s: &Schedule, now: i64) -> Option<i64>;               // ignores the switch
pub fn same_day(s: &Schedule, a: i64, b: i64) -> bool;                // in the schedule's zone
pub fn next_text(s: &Schedule, handled: i64, now: i64, full: bool) -> String;
pub fn when_text(s: &Schedule) -> String;
pub fn last_text(s: &Schedule, last: Option<&Run>, now: i64) -> String;
```

- [ ] **Step 1: Failing tests** with these values:

| Test | Given | Expected |
|---|---|---|
| `the_latest_of_several_missed_counts` | daily 03:00 Jakarta, last handled 3 days ago | the newest one only |
| `weekdays_skip_the_weekend` | Mon–Fri 07:00, now Sat 2027-01-02 12:00 | next is Mon 2027-01-04 07:00 |
| `a_time_that_does_not_exist_shifts` | Sun 02:30 `Europe/Berlin`, 2027-03-28 | 2027-03-28T01:30Z |
| `a_time_that_comes_twice_runs_once` | Sun 02:30 `Europe/Berlin`, 2027-10-31 | 2027-10-31T00:30Z, and no other that day |
| `the_zone_is_the_schedules_not_the_computers` | 03:00 Jakarta | 20:00Z the day before |

  `next_text`, now 2026-12-30T14:37Z, `full`: `Next run in 5 hours 23 minutes: tomorrow at 03:00, Jakarta time.` Not `full`: `Next run in 5 hours 23 minutes: tomorrow`. Also: `in 23 minutes`, `in 2 hours`, `in 1 hour 1 minute`, `in 3 days 5 hours`, `in 1 day`, `in less than a minute`; a day further off is `Mon 4 Jan`; `America/New_York` is `New York time`; `UTC` stays `UTC`; off: `Switched off, so there is no next run.`; a one-time one that was handled: `Done, no more runs.`

  `when_text`: `Every day at 03:00, Jakarta time`; `Mon–Fri at 07:00, Jakarta time`; `Mon, Wed at 07:00, 12:00, Jakarta time`; `Every day, 24 times from 00:00 to 23:00, Jakarta time` (more than four times); `Once on Mon 4 Jan at 03:00, Jakarta time`.

  `last_text`: `No runs yet`; `Last run: running since 03:00`; `Last run: finished, today at 07:00`; `Last run: needs you, today at 07:00`; `Last run: failed, today at 03:00: <reason>`; `Last run: skipped, <reason>`; `Last run: ended by you, today at 03:00`.
- [ ] **Step 2:** They fail. **Step 3:** Implement with jiff's `Compatible` disambiguation; looking 8 days back and ahead covers every weekly schedule. **Step 4:** They pass.
- [ ] **Step 5:** Commit `feat(schedule): due times and how they read`.

### Task 4: The rules

**Files:** `schedule/rules.rs`; modify `chat/turn.rs`.

**Interfaces:** `Turn` gains `pub prompted: Option<f64>`, the time of the user's newest message, also one sent mid-turn. Produces

```rust
pub enum Step { Wait, Start { due: i64 }, Skip { due: i64, reason: String, notify: bool } }
pub fn decide(s: &Schedule, st: &State, now: i64) -> Step;
pub fn going(st: &State) -> bool;                  // a run without outcome that is not blocked on the user
pub enum Progress { Going, Blocked, Ended(Outcome, Option<String>), Regular }
pub fn progress(run: &Run, now: &hub::Now) -> Progress;
pub fn closable(runs: &[Run]) -> Vec<String>;      // ids; the caller still checks focus and background
```

- [ ] **Step 1: Failing tests.**
  - `decide`, 03:00 and limit 30: 03:20 starts; 03:30 starts; 03:31 skips with `computer or agent was off until 03:31`. Late off: 03:02 starts, 03:03 skips. Handled, switched off, or due before `since`: `Wait`. Off for three days: one `Start` or one `Skip`.
  - `a_going_run_skips_the_next`: reason `the previous run was still going`. An hourly schedule stuck from 01:00 to 04:00 the next day notifies twice, once a day. A daily one notifies each day.
  - `a_blocked_run_does_not_hold_up_the_next`.
  - `progress`: busy is `Going`; `blocked` set is `Blocked`; ended after `sent` gives `Finished`, `Asked` with a question, `Failed` with the error; an end from before `sent` is still `Going`.
  - `a_message_makes_it_regular_only_after_its_turn`: `prompted` newer than the run's while busy is `Going`; with an outcome it is `Regular`. A run that was blocked and then ended is `Regular`. A tool's own turn, with `prompted` unchanged, is not.
  - `closable`: Finished then Finished closes the first; Asked never; Failed then Finished closes the failed one; Finished then Failed closes nothing; a run that is still the newest is never closed; `open: false` is ignored.
  - In `turn.rs`: `prompted` moves on a prompt and on a `steer`, not on `/model`, and not on an assistant event.
- [ ] **Step 2:** They fail. **Step 3:** Implement. **Step 4:** They pass, with the existing `turn.rs` tests updated for the new field.
- [ ] **Step 5:** Commit `feat(schedule): when a run starts, ends and closes`.

### Task 5: Starting a session as a run

**Files:** `collect/spawn.rs`, `collect/codex.rs`, `collect/opencode.rs`.

**Interfaces:** Produces `pub async fn launch_run(ctx: &Arc<Ctx>, dir: &str, model: &str, effort: &str, variant: Option<&str>, run: &str) -> Result<String, Refused>`. `launch_session` keeps its signature. `hook_settings` gains a last parameter `refuse: bool`.

- [ ] **Step 1: Failing tests.**
  - `a_run_is_marked_in_the_same_tmux_call`, for all three tools: the `new-session` line ends in `; set-option -t <name> @cdash_schedule <run>`. A plain `launch_session` has none.
  - `a_claude_run_refuses_what_would_ask`: `hook_settings(None, true, true)` parses, and its `PermissionRequest` entry has the matcher `^(?!(AskUserQuestion|ExitPlanMode)$).*` and a `command` hook. Run that command with `sh -c`: its output parses to `hookSpecificOutput` with `hookEventName` `PermissionRequest` and `decision` `{"behavior":"deny","message":"Refused: this is a scheduled run and nobody can answer. Go on without it and say so at the end."}`.
  - With a hook port, both entries are there. With `refuse` false the output is byte for byte today's.
- [ ] **Step 2:** They fail. **Step 3:** Implement: one private launch path with `run: Option<&str>`, passed to `codex::launch`, `opencode::launch` and `spawn_claude`. If task 1 step 6 showed another matcher or output shape, that one is right: use it here and in the test. **Step 4:** They pass.
- [ ] **Step 5:** Commit `feat(schedule): launch a session as a run`.

### Task 6: The loop

**Files:** `schedule/runner.rs`; modify `collect/ctx.rs`, `collect/fsio.rs`, `account/mod.rs`, `http/serve.rs`, `http/routes.rs` (`post_kill`), `host/keepalive.rs`, `main.rs`.

**Interfaces:** Consumes everything above and `text::opening` (task 8; until then a private stand-in that returns the instructions). Produces

```rust
pub fn spawn(ctx: Arc<Ctx>, stop: watch::Receiver<bool>);
pub(crate) async fn tick(ctx: &Arc<Ctx>, now: i64);
pub async fn run_now(ctx: &Arc<Ctx>, id: &str) -> Result<String, Refused>; // the session's name, once launched
pub async fn ended_by_user(ctx: &Ctx, session: &str);
pub async fn run_ahead(claude_dir: &Path, now: i64) -> bool;               // for the WSL keep-alive
pub struct Shared { pub owner: AtomicBool, pub runs: Mutex<HashMap<String, String>>, .. } // Ctx::schedules; session -> schedule id
```

`fsio::try_lock(path: &Path) -> io::Result<Option<File>>` moves out of `account/mod.rs`, which then uses it. `keepalive::spawn` takes the `Arc<Ctx>`.

A tick, in this order: take `cdash-schedules.lock` or stop; list the marks with `tmux list-sessions -F '#{session_name}|#{@cdash_schedule}'` when a run is open; follow each open run through `hub_for`, which keeps its chat open also when no device wants notifications; close; decide. A start runs in its own task, so 90 s of waiting hold up nothing else. `handled` is saved before the launch, `session` right after it, `sent` once the message went. A run is not marked as opened (`ctx.open_session`), so its row reads Finished until the user looks.

- [ ] **Step 1: Failing tests** on a stub tmux, calling `tick` with chosen times:
  - `a_run_is_followed_with_nobody_watching`: no subscription and no live page; the outcome is still recorded.
  - `a_due_run_starts_once`: two ticks, one `new-session`; `handled` is on disk before the stub sees it.
  - `two_agents_start_it_once`: two `Ctx` on one folder; the second has `owner` false.
  - `two_schedules_in_one_folder_both_start`, under different names.
  - `a_missing_folder_fails_the_run`: the reason contains the path, an `error` note goes out, `on` stays true.
  - `a_crash_before_the_message_is_a_failure`: a run without `sent` at the first tick is `Failed` with `The agent stopped before the job reached the session.`, one note.
  - `after_a_restart`: a run that goes on stays going; one that ended meanwhile gets its outcome and exactly one note; one that failed meanwhile, one `error`; one whose session is gone is `Failed` with `The session was gone before the job was done.`
  - `a_run_ended_by_the_user_is_no_failure`: `Stopped`, no note.
  - `closing`: the earlier run is ended with `kill-session`; not while it is focused or has background work, and then on a later tick once that is over.
  - `a_message_makes_it_a_regular_session`: `set-option -u -t <name> @cdash_schedule`, `open` false, gone from `Shared::runs`, never closed later.
  - `a_deleted_schedule_leaves_its_run_alone`: no kill, no folder.
  - `run_now_is_refused_while_one_goes` (`The previous run is still going.`) and without the lock (`Another agent on this computer runs the schedules.`).
  - `the_session_gets_the_schedules_name`: `rename` is called once its conversation id is known.
  - `run_ahead`: true for a weekly one that is on; false for one that is off and for a one-time one that is done.
- [ ] **Step 2:** They fail. **Step 3:** Implement. **Step 4:** They pass, and so do the account and keep-alive tests.
- [ ] **Step 5:** Commit `feat(schedule): run what is due`.

### Task 7: Notifications

**Files:** `chat/notify.rs`, `schedule/runner.rs`, `public/sw.js`, `crates/tauri-app/src/notify.rs`, `Notes.kt`, `NotesTest.kt`, `test/sw.test.mjs`.

**Interfaces:** `NoteKind::Missed` is `"missed"`, shown as `Scheduled run skipped`. A note without a session has `s` = `schedule-<id>` and `p` = the schedule's name.

- [ ] **Step 1: Failing tests.** Payload of a skipped run: `{"s":"schedule-0a1b2c3d","p":"Client data","k":"missed","t":7}`. `text_for("missed")`, `textFor("missed")` and the service worker's body give `Scheduled run skipped`; `channelFor("missed")` is `replies`.
- [ ] **Step 2:** They fail. **Step 3:** Implement. **Step 4:** They pass, with the plugin's JVM tests.
- [ ] **Step 5:** Commit `feat(schedule): say when a run was skipped`.

### Task 8: The command, the guide and the opening

**Files:** `schedule/cli.rs`, `schedule/text.rs`, `schedule/guide.md`, `crates/agent/tests/schedule_cli.rs`; modify `main.rs`, `crates/tauri-app/src/lib.rs`, `http/serve.rs`.

**Interfaces:** Produces

```rust
pub fn run_if_requested() -> bool;                                 // cli.rs; beside codex_proxy::run_if_requested in both executables
pub fn remember_executable();                                      // text.rs; called once when serve starts
pub fn command() -> String;                                        // CLAUDE_DIR='…' '/path' schedule
pub fn guide(time_zone: &str, existing: Option<&str>) -> String;   // existing: a schedule's id
pub fn opening(s: &Schedule, run: &Run) -> String;                 // the opening and the instructions
```

- [ ] **Step 1: Failing tests.**
  - `schedule_cli.rs`, with the built executable and a scratch `CLAUDE_DIR`: `save` prints the id and the full next-run line and exits 0; a bad one prints each message on its own line and exits 2; `show` prints JSON that `save` takes again; an unknown id exits 2; instructions with backticks, `$(id)`, both quotes, blank lines and emoji come back unchanged.
  - `command`: a path with a space and a quote is quoted for `sh`; `$APPIMAGE` wins; no `CLAUDE_DIR=` when the agent has none.
  - `opening` contains the name, `due at 03:00, 20 minutes late`, the spec's block about questions word for word, the sentence about text from outside, and ends with the instructions unchanged. **Run now** says `started by hand` in place of the due time.
  - `guide` contains the command, the time zone and, for an existing one, `schedule show <id>`. `guide` alone and `opening` with 24 KB both fit `chat::MAX_TEXT`.
- [ ] **Step 2:** They fail. **Step 3:** Implement. `guide.md` carries the spec's nine setup steps in order, the JSON that `save` takes with one weekly and one one-time example, `save` through a quoted heredoc, and the sentence that limits in the instructions are not a sandbox. **Step 4:** They pass.
- [ ] **Step 5:** Commit `feat(schedule): set a schedule up from a chat`.

### Task 9: The routes

**Files:** `http/schedules.rs`; modify `http/serve.rs`, `collect/external.rs`, `collect/sessions.rs`.

**Interfaces:** Produces

- `GET /api/schedules`: `{schedules: [{id, name, on, dir, model, instructions, when, late, next, last, going, runs: [{text, session?, sid?, open}]}], broken: [id], otherAgent: bool}`. `when`, `next`, `last`, `text` are finished sentences; `late` is `Starts up to 30 minutes late` or `Never starts late`.
- `POST /api/schedules/switch {id, on}`, `/run {id}` → `{name}`, `/delete {id}` → `{ok: true}`.
- `POST /api/schedules/setup {dir, model, effort?, variant?, timeZone, id?}` → `{name}`. With `id`, folder and model come from the schedule. It answers after the launch and sends the guide in the background; a failure becomes an `error` note.
- `/api/sessions`: a run's row has `schedule: "<id>"`; other rows leave the key out.

- [ ] **Step 1: Failing tests:** the list for one good and one broken schedule; switch, delete and an unknown id (400); `run` while one goes (400 with the reason); setup with a bad time zone (400) launches nothing; the row's key is there for a run and absent otherwise; the routes answer 401 without the guard's credentials, as `/api/launch`.
- [ ] **Step 2:** They fail. **Step 3:** Implement. **Step 4:** They pass.
- [ ] **Step 5:** Commit `feat(schedule): routes for the dashboard`.

### Task 10: The dialog

**Files:** `public/schedules.js`, `public/index.html`, `public/app.js`, `public/style.css`, `public/home/html.js`, `public/home/sessions.js`, `http/serve.rs` (asset list), `test/schedules.test.mjs`, `scripts/check-dashboard.mjs`.

**Interfaces:** Produces `globalThis.cdashSchedules = { api, show, onNew, openChat, resume, toast, open(id?) }`, filled in by `app.js` as `cdashRemote` is. `openNew(dir, { schedule: true })` shows the form titled `New schedule`, with the button `Set up` / `Setting up…`, and posts to `/api/schedules/setup` with `Intl.DateTimeFormat().resolvedOptions().timeZone`.

- [ ] **Step 1: Failing tests** in `schedules.test.mjs`, with the small DOM of `remote-dialog.test.mjs`:
  - The list shows name, `when`, `next`, `last` and a switch (`role="switch"`, labelled with the name) for each; none: `No schedules yet.`; a broken one: `One schedule cannot be read: <id>`.
  - A row opens its schedule: instructions, `when`, `late`, runs, **Run now**, **Change in chat**, **Delete**. Delete needs a second tap (`Delete it?`) and ignores taps in the first 400 ms.
  - `otherAgent`: `Another agent on this computer runs these.` and no **Run now**. `going`: **Run now** is disabled.
  - An open run opens its chat; a closed one is resumed like a row in Earlier.
  - The open dialog asks again every 30 s and stops when closed. A failed request shows its message and keeps the list.
  - `schedules.js` has no `innerHTML`; the menu has the row **Schedules** above **Logs**; the script loads before `app.js`.
  - `noteOpen('schedule-0a1b2c3d')` opens that schedule. `noteOpen` with a session that is gone but is a run in `/api/schedules` opens its schedule; any other says `This session has ended.`
  - A row with `schedule` has the clock, with the label `Scheduled`.
- [ ] **Step 2:** `npm test` fails. **Step 3:** Implement. **Step 4:** `npm test` passes.
- [ ] **Step 5:** Add a day with two runs and the open dialog to `check-dashboard.mjs`; it passes at all six widths, light and dark. Look at the pictures.
- [ ] **Step 6:** Commit `feat(schedule): the Schedules dialog`.

### Task 11: For real

**Files:** `README.md`; `guide.md` and `text.rs` as the setups show.

- [ ] **Step 1:** Build a dev agent and set up three schedules through the page, one per job in the spec and each with another tool: a morning summary of this repo; replies, with a file of made-up replies in place of the real accounts; client data, with a made-up script and one malformed file. Nothing is posted anywhere. Read each chat against the nine steps and fix the guide.
- [ ] **Step 2:** Let each run by itself with no page open. Check: it starts at its time, ends, shows and notifies as the spec says; the second run closes the first; a held reply is not asked about twice.
- [ ] **Step 3:** Stop the dev agent over a due time: back within the limit it runs, after it the skip is notified. Write in a finished run: it loses the clock and stays open.
- [ ] **Step 4:** Reboot-like case: end a run's tmux session mid-turn: `failed`, one notification.
- [ ] **Step 5:** README: a short "Schedules" section (set up, late rule, the computer has to be on, full access) and a line in the feature table. Screenshots only if the user asks.
- [ ] **Step 6:** Run every check in Global Constraints and `cargo test --all --locked`. Commit `docs: schedules`.
