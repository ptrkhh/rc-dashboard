# Projects redesign, step 2: the main screen

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the dashboard's one long page with one main screen for every size: what needs you, your projects and their tabs. A chat opens over it on the phone and beside it from 720 px.

**Architecture:** The page stays plain classic scripts without a build step. The new screen lives in `public/home/`: rules without a page (`sessions.js`), markup as strings (`html.js`), state and painting (`home.js`), and three small parts (`live.js`, `popup.js`, `panel.js`). `app.js` keeps models, Terminal, Browser, chat opening, the poll loop and the dialogs, and hands the new files what they need, as it does for `servers.js` and `remote.js` today. The agent already sends everything (step 1); four small things are fixed there first.

**Tech Stack:** Vanilla JS and CSS, `node --test`, Rust (axum, tokio), Playwright for the real-browser check.

**Spec:** `docs/superpowers/specs/2026-12-22-projects-redesign-design.md`. It is the authority; where this plan and the spec differ, the spec wins.

**Approved mockup:** `/home/node/projects/git/rc-dashboard/.superpowers/brainstorm/1223086-1798038758/content/final.html` (local only). Take sizes, spacing and icons from its CSS. Never commit it or its project names.

## Global Constraints

- No UI framework, no build step, no new dependency.
- **One screen, not two.** The same elements, functions and history for every size. Only CSS knows the width. The main screen fills the window; from **720 px** an open chat stands beside it, and the main screen is then `clamp(304px, 29vw, 380px)` wide.
- "Orange means the user, and nothing else is orange."
- Colours exactly as in the spec's table under "The look". Red is `#a81f3d` light, `#f58a9c` dark.
- Inter only, weights 400, 560, 600, 650. Text sizes as in the spec.
- Corners 11 px on rows and buttons, 16 px on the message field and cards. Rows have no borders or shadows.
- Touch targets at least 44 px.
- Text meets WCAG AA (4.5:1). `--text-faint` is for marks, separators and placeholders only.
- Reduced motion: the arc stands still, tabs jump, the panel does not slide.
- Everything from the agent goes through `esc()` or `textContent`. `localStorage` only through `store`.
- `header.topbar > .topbar-actions` stays, for older apps.
- Today's touch behaviour stays: press layers, haptics, slides, hover only without `html.touch`.
- Every field and route an older page uses stays in the agent. The new page works with an older agent.
- Files in `public/` must be listed in `crates/agent/src/http/serve.rs` (fixed asset list) and loaded in `index.html` before `app.js`.
- The repository is public: no real project names, numbers, addresses or emails. Sample names: `/proj`, storefront, api-gateway, mobile-app, docs-site, infra.
- Never touch the running `cdash-agent`; every tmux command in a manual test names its socket with `-S`. Implementers start no agent and no tmux server: runs against a dev agent are the controller's.
- Checks for each task: `npm test`, and for Rust `cargo test --locked --all` and `cargo clippy --all-targets --locked -p cdash-agent -- -D warnings -D clippy::disallowed_types`.
- `npm test` sometimes leaves tests out and still succeeds. Run each test file you changed on its own as well, and compare the number of tests.
- Tests of removed markup go. Tests of behaviour that moved are moved with it, not deleted; name each one in the report.

## Review Focus

1. A list update lands between touching a row and letting go: the tap opens the row that was touched (Task 8).
2. A session ends or is renamed while its chat or menu is open, or a past one while it is unfolded: no error, the page says so and closes it (Tasks 7, 10, 13).
3. Folder names that collide, `/`, no folder at all, and names with markup in them (Tasks 3, 6).
4. The device's clock is behind the agent's: times read "now", never "-3m" (Task 3).
5. A double tap on Resume, or Resume on two devices: one session, not two on one conversation (Task 1).

## Files

| File | Job |
|---|---|
| `public/home/sessions.js` | new, `cdashSessions`: states, titles, names, times, order, pointers. No page access |
| `public/home/html.js` | new, `cdashHtml`: every piece of the main screen as an escaped string |
| `public/home/home.js` | new, `cdashHome`: where the user is, painting, taps, history |
| `public/home/live.js` | new, `cdashLive`: the live connection and batching |
| `public/home/popup.js` | new, `cdashPopup`: the ⋯ menus of chat, Terminal and past sessions |
| `public/home/panel.js` | new, `cdashPanel`: servers, usage and hardware under the title |
| `public/home/home.css` | new: the main screen |
| `public/index.html`, `app.js`, `style.css` | old launcher, stats, cards, search and their styles go |
| `public/chat/view.js`, `cards.js` | status line, End session, question on the wash |
| `crates/tauri-app/src/strip.js` | hands the server list to a page with a panel |
| `crates/relay/page/dash.css` | new: today's `style.css`, for the landing page's demo |
| `scripts/check-dashboard.mjs` | new: the real-browser check with sample data |
| `test/home-*.test.mjs` | new: one file per new script |

---

### Task 1: Agent leftovers

**Files:**
- Modify: `crates/agent/src/collect/spawn.rs` (`resume_session`), `collect/ctx.rs`, `collect/cache.rs`, `parse/transcript.rs`, `chat/claude.rs` (the `ALIVE_EVERY` block), `collect/past.rs`, `collect/pins.rs`, `collect/external.rs` (`Session`), `collect/sessions.rs`, `collect/summaries.rs`, `http/routes.rs` (`get_past`)

**Interfaces:**
- Produces: `POST /api/resume` for a session that already runs answers `{"name": <the running one>}` and starts nothing. For one running outside the dashboard: 400, "This session is open in another terminal."
- Produces: `GET /api/past` without `dir` answers for all folders, in the same shape; `dir=` (empty) stays "without a folder".
- Produces: a running row has `pinned: true` when its `sid` is pinned, and no such field otherwise.
- Produces: `parse::transcript::parse_transcript_lines(impl BufRead) -> Transcript`; `parse_transcript(&str)` calls it.

- [ ] **Step 1: Failing tests**

In `collect/spawn.rs`:

```rust
#[tokio::test]
async fn resuming_a_running_session_starts_no_second_copy() {
    // history has "aaa" in /proj, sessions/4242.json says it runs in pane cdash-a
    assert_eq!(resume_session(&ctx, "aaa", None, None, None).await.unwrap(), "cdash-a");
    assert!(!tmux_log(&dir).contains("new-session"));
}
#[tokio::test]
async fn two_resumes_at_once_start_one_session() {
    let (a, b) = tokio::join!(resume_session(&ctx, SID, None, None, None), resume_session(&ctx, SID, None, None, None));
    assert_eq!(a.unwrap(), b.unwrap());
    assert_eq!(tmux_log(&dir).matches("new-session").count(), 1);
}
#[tokio::test]
async fn a_session_open_in_another_terminal_is_not_resumed() { /* an external Claude session with this sid: Refused::BadRequest with the text above */ }
```

In `parse/transcript.rs`: `a_line_that_is_no_text_is_skipped_and_the_rest_counts`: bytes `reply\n\xff\xfe\nreply\nreply\n` give `assistant_count == 3`. In `collect/cache.rs`: the same file through `TranscriptCache::get` is `Some`. In `chat/claude.rs`: `a_session_whose_process_lives_is_not_asked_about_every_two_seconds`: with the test's own pid as the pane's, the tmux stub's log has no `has-session` after 5 s of paused time; the existing dead-pane test keeps passing.

In `collect/past.rs`: `all_past_sessions_come_in_pages_to_the_oldest`: 45 sessions over three folders with 200 ghosts (history without a conversation) between them come in pages of 20, 20 and 5, pins of every folder first and only on the first page, each session once, `more` false only on the last; `a_summary_a_list_asked_for_is_reported_when_it_is_saved` (in `collect/summaries.rs`): `ctx.changes` goes up once for a job queued by `attach`, and not for one from `fill_in`, of which hundreds can run in a row; and `a_page_leaves_the_summaries_queue_alone`: asking for a page does not replace what `fill_in` was given by the last list. In `http/routes.rs`, `past_needs_a_folder_and_a_number` becomes `past_takes_a_folder_or_none_and_a_number`.

Pins, in `collect/sessions.rs`: `a_running_session_can_be_pinned_and_stays_so_when_it_ends`: `set_pin` on a running Claude session with one reply gives its row `pinned: true` and leaves `pinned` (the past ones) empty; once it no longer runs it is in `pinned` of `/api/sessions` and of `/api/past`, and its folder is in `projects`; unpinned it is in none of them. The same `pinned: true` for a Codex and an OpenCode row; a plain terminal has no such field. In `collect/pins.rs`: `a_pin_is_reported_to_every_device`: `ctx.changes` goes up after a saved pin, not after a refused one.

- [ ] **Step 2:** `cargo test --locked -p cdash-agent --lib` fails on the new tests and only on them.
- [ ] **Step 3: One resume at a time.** Add `resumed: tokio::sync::Mutex<HashMap<String, (Instant, String)>>` to `Ctx`, held for all of `resume_session`. In order: an entry younger than 30 s whose tmux session still exists answers its name; then `collect_sessions(ctx, 0, None)` and a running row with this `sid` answers its name (or the 400 when `external`); then today's code, which stores the new name. This covers Claude, Codex and OpenCode.
- [ ] **Step 4: Line by line.** `parse_transcript_lines` reads with `read_until(b'\n')` and `serde_json::from_slice`; `TranscriptCache::get` calls it on a `BufReader` in `spawn_blocking`, like `enough_replies`.
- [ ] **Step 5: Ask the process first.** In the `ALIVE_EVERY` block: while `rustix::process::test_kill_process(pid)` succeeds, run `has-session` only every 30 s; else as today.
- [ ] **Step 6: Pages over all folders.** `page(ctx, dir: Option<&str>, before)`. `Want` gains `page: bool`, set by `page` only: it takes the place of `dir.is_none()` in the two checks in `past_sessions`, so a page is scanned to its end (no budget of three per entry) and does not call `fill_in`. In `collect/summaries.rs` a finished job that came from `state.queue` calls `ctx.changed()`.
- [ ] **Step 7: Pins on running sessions.** `Session` gains `pinned: bool` (skipped when false), set in `collect_sessions` for all providers in one place, from the same `read_pins`. `past_sessions` lets a pinned conversation through with any number of replies (`REPLIES_MIN`), and gives its `PastRef` `transcript: None`, which `projects.rs` lists without counting replies. `set_pin` calls `ctx.changed()` after saving.
- [ ] **Step 8:** Full Rust tests and clippy pass. (The controller measures tmux calls per minute with 15 stub sessions in Task 14.)
- [ ] **Step 9:** Commit `fix(agent): resuming a running session opens it, big transcripts are read line by line, and running sessions can be pinned`.

---

### Task 2: The colours, and a demo that keeps its own

**Files:**
- Create: `crates/relay/page/dash.css` (a copy of `public/style.css` as it is before this task)
- Modify: `public/style.css` (tokens and the rules named below), `crates/relay/src/page.rs:65`, `crates/relay/tests/relay.rs:567`, `scripts/check-landing.mjs` (`PUBLIC`), `test/relay-demo.test.mjs:103`, `test/relay-page.test.mjs:18`
- Test: `test/look.test.mjs`

**Interfaces:**
- Produces tokens: `--you --you-fill --you-on --wash --you-ink --work --mine`, and classes `.btn-you` (orange button) and `.btn-primary` (text-coloured).

The landing page's demo draws itself with the dashboard's stylesheet and copies of its cards, which this step removes. It keeps today's look until step 3 redraws it.

- [ ] **Step 1: Failing test** `test/look.test.mjs`: reads the two token blocks of `style.css`, computes WCAG contrast, and asserts at least 4.5 in both themes for `text/bg`, `text/surface-2`, `text-muted/bg`, `text-muted/surface-2`, `text-muted/surface`, `you/bg`, `you/surface-2`, `work/bg`, `work/surface-2`, `you-ink/wash`, `you-on/you-fill`, `danger/bg`, `danger/surface`, `bg/text`. It also asserts the spec's hex values, and that no value of `--accent*` is an orange (`#d97757`, `#ba5a38`, `#ae5030`, `#e08a6c`, `#a84c2d`).
- [ ] **Step 2:** It fails.
- [ ] **Step 3: Values.** `--bg --surface --surface-2 --border --text --text-muted --text-faint` take the spec's page, raised, list, line, text, muted and faint. `--danger` takes the new red. The brand names stay as aliases, so chat and the dialogs follow without edits: `--accent`, `--accent-solid`, `--accent-text`: `var(--text)`; `--accent-contrast`: `var(--bg)`; `--accent-weak`: `var(--mine)`; `--accent-ring`: `color-mix(in srgb, var(--text) 22%, transparent)`; `--accent-solid-hover`: `color-mix(in srgb, var(--text) 86%, var(--bg))`. `--r-md: 11px`, `--r-lg: 16px`. Delete `--font-serif`.
- [ ] **Step 4: Rules that need more than a value.** `.chat-spinner` turns in `--work`; `.chat-text a` is underlined in `--text`; `.chat-card-actions button:first-child` and `.chat-cards .chat-card-opt[aria-pressed="true"]` use the orange pair; `--chat-measure: 720px`.
- [ ] **Step 5: The demo.** Copy the file, point the five places above at it.
- [ ] **Step 6:** `npm test`, `cargo test --locked -p cdash-relay`, and `node scripts/check-landing.mjs` pass; the demo's screenshots are unchanged.
- [ ] **Step 7:** Commit `feat(ui): orange means you, and nothing else is orange`.

---

### Task 3: The rules, without a page

**Files:**
- Create: `public/home/sessions.js`, `test/home-sessions.test.mjs`
- Modify: `public/index.html` (script tag), `crates/agent/src/http/serve.rs`

**Interfaces:**
- Produces `globalThis.cdashSessions = { build, title, names, ago, when, branch, needLine, order, edges, mergeEarlier, earlierOf }`:
  - `build(data, now) -> { old, rc, rows, needs, live, quiet }`. `rc`: `data.remoteControl`. `old`: the agent sends no `projects`. `needs`: rows, newest first. `live`: `[{ dir, name, at, rows, web }]`, newest first, `web` the name of a session with `browser: true` or `null`, rows with those that need the user first, then pinned, then newest. `quiet`: `[{ dir, name, at }]`.
  - A row is the agent's session plus `title`, `state` (`needs|working|finished|seen|terminal`), `since` and `opens` (`chat|term|claude`).
  - `title(session) -> string`; `names(dirs) -> Map(dir -> name)`
  - `ago(ms, now) -> 'now' | '4m' | '3h' | '2d'`; `when(ts, now) -> '4m' | 'Yesterday' | 'Wed' | '14 Dec'` (`ts` in seconds or ms)
  - `branch(git) -> string`; `needLine(text) -> string`
  - `order(prev, projects, { held, frozen }) -> [dir]`
  - `edges(dots, view) -> { left, right }`, each `null` or `{ count, dir }`, with `dots: [{ dir, count, left, right }]` and `view: { left, right }`
  - `mergeEarlier(old, page, runningSids) -> { pinned, sessions, more }`; `earlierOf(data, dir) -> { pinned, sessions, more: false }` for an older agent, with `dir: null` for all folders

- [ ] **Step 1: Failing tests**

```js
const S = globalThis.cdashSessions, NOW = Date.parse('2026-12-24T12:00:00Z'), min = n => NOW - n * 60000;

test('titles lose what the project already says', () => {
  const t = (displayName, more) => S.title({ displayName, dir: '/w/storefront', ...more });
  assert.equal(t('[Claude] storefront · Checkout v2'), 'Checkout v2');
  assert.equal(t('[Codex] api · storefront'), 'api · storefront');
  assert.equal(t('My own name'), 'My own name');
  assert.equal(t(undefined, { provider: 'terminal' }), 'Terminal');
  assert.equal(t(undefined), 'New session');
});
test('projects that share a name show their parent', () => {
  const n = S.names(['/a/work/api', '/a/old/api', '/a/docs-site', '/', '']);
  assert.deepEqual([...n.values()], ['work/api', 'old/api', 'docs-site', '/', 'Other']);
  assert.deepEqual([...S.names(['/x/work/api', '/y/work/api']).values()], ['/x/work/api', '/y/work/api'], 'the parent does not tell them apart: whole paths');
});
test('times', () => {
  assert.deepEqual([min(0), min(-3), min(4), min(180), min(2 * 1440), min(9 * 1440)].map(t => S.ago(t, NOW)), ['now', 'now', '4m', '3h', '2d', '9d']);
  assert.equal(S.when(min(4) / 1000, NOW), '4m', 'seconds, as older histories have them');
});
test('newest on the left, the open one keeps its place, and nothing moves under the pointer', () => {
  const P = (...d) => d.map(dir => ({ dir }));
  assert.deepEqual(S.order(['a', 'b', 'c'], P('c', 'a', 'b'), {}), ['c', 'a', 'b']);
  assert.deepEqual(S.order(['a', 'b', 'c'], P('c', 'a', 'b'), { held: 'b' }), ['c', 'b', 'a']);
  assert.deepEqual(S.order(['a', 'b', 'c'], P('d', 'c', 'a'), { frozen: true }), ['a', 'c', 'd']);
});
test('the pointers count waiting sessions out of sight and name the nearest', () => {
  const dots = [{ dir: 'a', count: 1, left: -80, right: -70 }, { dir: 'b', count: 2, left: -20, right: -10 }, { dir: 'c', count: 1, left: 100, right: 110 }, { dir: 'd', count: 3, left: 400, right: 410 }];
  assert.deepEqual(S.edges(dots, { left: 0, right: 300 }), { left: { count: 3, dir: 'b' }, right: { count: 3, dir: 'd' } });
});
test('an older agent has no states to need you with', () => { /* working: true -> working, else seen; needs is []; since = now - uptimeSec */ });
test('a long text is cut to its last question', () => { /* over 90 characters with 'Should I add it to the third as well?' at the end gives that sentence; without a question, unchanged */ });
test('branches', () => { /* {branch:'main'} -> ''; {branch:'main',dirty:2} -> 'main, 2 changed'; {branch:'fix/x',ahead:1,behind:2} -> 'fix/x, 1 ahead, 2 behind' */ });
test('a refreshed first page keeps the pages after it and drops what runs now', () => { /* old s1..s40, page s0..s19 more:true, running s3 -> s0..s40 without s3, each once */ });
```

Also: two sessions of one project with `browser: true` give one `web`; a pinned row comes after those that need the user and before newer ones, and changes neither `needs` nor the order of projects; `build` puts a project's place at its newest `since`; a plain terminal's at its start; a project in both lists appears once, under `live`; `opens` is `claude` for `external` and for `provider: 'codex'` without `nativeTerminal`, `chat` with `chat: true`, else `term`.

- [ ] **Step 2:** `node --test test/home-sessions.test.mjs` fails: no such file.
- [ ] **Step 3:** Write it, in the IIFE shape of `chat/store.js`. `held` keeps the index it had in `prev`.
- [ ] **Step 4:** It passes, `npm test` too, and the agent serves the file (`cargo test --locked -p cdash-agent --lib serve`).
- [ ] **Step 5:** Commit `feat(ui): the rules of the new main screen`.

---

### Task 4: The live connection

**Files:**
- Create: `public/home/live.js`, `test/home-live.test.mjs`
- Modify: `public/app.js` (poll loop), `public/index.html`, `serve.rs`, `test/polling.test.mjs`

**Interfaces:**
- Produces `cdashLive.batch(run, { wait: 150, gap: 1000, now, setTimeout }) -> soon()`: many calls, one `run`; the next `run` starts at least `gap` after the last one started, and never while one is under way (`run` returns a promise).
- Produces `cdashLive.start({ url, dial, onChange, visible }) -> { sync(), stop() }`: dials when `visible()`, closes when not, dials again after 1, 2, 5, 10 s, and calls `onChange` for `{"t":"changed"}` and once when an open socket is lost.
- `app.js`: `refresh()`, a `tick` that does not raise `gen`. `poll()` stays for what the user does.

- [ ] **Step 1: Failing tests** with fake timers: 30 calls within 1.5 s give at most 3 runs and the last call is followed by a run; a call during a run gives exactly one more; hiding the page closes the socket and showing it dials at once; no dial before `sync()` has been told that the agent sends `projects`; a lost socket asks once. In `polling.test.mjs`: a refresh during a slow request does not drop that request's answer; the full-screen chat no longer pauses the poll (the number beside its arrow needs it), Terminal and Browser still do.
- [ ] **Step 2:** They fail.
- [ ] **Step 3:** Write `live.js`; in `app.js` start it after the first answer that has `projects`, with `wsUrl('/api/live')` and `dial`. Remove `chatFull` from `tick`.
- [ ] **Step 4:** Tests pass. (The controller measures the time from a change to the page's request in Task 14.)
- [ ] **Step 5:** Commit `feat(ui): the page hears of changes at once`.

---

### Task 5: The small menu

**Files:**
- Create: `public/home/popup.js`, `test/home-popup.test.mjs`
- Modify: `public/index.html` (`<div id="popup" role="menu" hidden>`), `serve.rs`

**Interfaces:**
- Produces `cdashPopup.open(anchor, items)` and `cdashPopup.close()`. An item is `{ label, run, href, danger, confirm, note, off }` or `'-'`. `confirm` is the text of the second step. `href` makes a link with `target="_blank" rel="noopener"`. `note` is a line of text, `off` a disabled one.
- Produces `cdashPopup.sure(button, { label, confirm, run })`: the same two steps for a button outside a menu.

- [ ] **Step 1: Failing tests:** the first tap on a `confirm` item changes its text, turns it red and keeps the menu open; a second one within 400 ms does nothing, after that it runs once; after 3 s it is back to normal. Arrow keys, Home and End move, Escape and an outside tap close, focus goes back to the anchor. Labels are set with `textContent`. The menu stays inside the window for an anchor at any edge.
- [ ] **Step 2–4:** Fail, write, pass. `position: fixed`, above chat (40) and Terminal (50).
- [ ] **Step 5:** Commit `feat(ui): a small menu that asks before it ends things`.

---

### Task 6: The pieces of the screen

**Files:**
- Create: `public/home/html.js`, `test/home-html.test.mjs`
- Modify: `public/index.html`, `serve.rs`, `public/app.js` (`esc` comes from here)

**Interfaces:**
- Consumes: Task 3's model.
- Produces `cdashHtml = { esc, mark, all, tabs, project, ICON }` (Task 11 adds `results`). `chat` is the open chat, `opened` a Set with the sids of unfolded past sessions, `tab` is a dir or `null` for All:
  - `all(model, { chat, opened, order, moreNeeds, allQuiet, earlier, pick, now })`; `earlier` is `{ pinned, sessions, more }` or `null`, `pick(session)` gives the markup of its Model and Effort (or Variant) menus (`app.js`'s `pickHtml`)
  - `tabs(model, { tab, order })`
  - `project(model, dir, { chat, opened, earlier, pick, now })`
  - A row with `state: 'starting'` (Task 9 puts it into the model) is drawn like any other, on All and in its project: its title, "Starting…" as the second line, the arc as mark, the faint Claude icon. A tap on it does nothing.
- What a tap means is in one attribute: `data-chat`, `data-term`, `data-claude`, `data-web` (session name), `data-past` (sid, folds and unfolds), `data-project` (dir, `""` is Other), `data-all`, `data-new`, `data-more="needs|quiet|past"`, `data-edge`. Every button also has a `data-key` that is unique in its container.
- A row or card and its shortcut are neighbours in a `.h-item`, never one inside the other: `<button data-chat=…>` and `<a data-claude=… href target="_blank" rel="noopener" aria-label="Open <title> in Claude" title="Open in Claude">`.

- [ ] **Step 1: Failing tests** (assertions on the string)
  - Each state has its mark with a label: "Needs you", "Working", "Finished", "Seen", "Terminal".
  - A session that needs the user is in "Needs you" once and nowhere else on All; its tab has the dot.
  - Needs card: project and time, then the text; the open one has `aria-current` (drawn as the orange ring). The session's title has its own line for `terminal`, `plan` and `error`, and when the project has two waiting.
  - Five waiting: the short form. Seven: six and "1 more"; with `moreNeeds` all seven and "Show fewer". None: "Nothing needs you." only when there is data.
  - All: every project with a session that does not wait, each with those sessions; one whose sessions all wait is not repeated. The open session's row has `aria-current`.
  - Open in Claude: on every row and card with `rcLink`; faint and without a link ("Waiting for link…") while neither `rcLink` nor `rcUnavailable` is set; none for terminals, with `rcUnavailable`, or with Remote Control off.
  - Pinned: a small pin with the label "Pinned" before the time, on rows and cards.
  - Browser: a globe beside the project's name, "Browser" beside its path, once per project and only with `web`.
  - Quiet: three, then "All projects". Below them Earlier, as in a project's tab, each row with its project's name as the second line.
  - A past session: `<button data-past aria-expanded>` with the title, the time, on All the project, and the summary, cut to four lines by CSS until it is unfolded; named by its title and described by its summary (`aria-labelledby`, `aria-describedby`). Without a summary "↳ " and the prompts joined by " · ", or "No conversation preview available", in two lines. In search results the matched line stands there instead. Unfolded, a neighbour follows with the tool, branch, Model and Effort (or Variant), Resume and ⋯; a folded one has none of that in its markup.
  - Tabs: All first, with the number of waiting sessions; `role="tab"`, `aria-selected`, one `tabindex="0"`; a quiet project has a tab only while it is open.
  - Project page: path; rows with second lines, "still running in background" and the branch; "Earlier" with pins first and "Show more" when there is more; no "Earlier" heading when there is none.
  - `<img src=x onerror=alert(1)>` as title, folder, branch, message and need text stays text everywhere.
- [ ] **Step 2–4:** Fail, write, pass. The marks' and icons' paths are in the mockup's `I`.
- [ ] **Step 5:** Commit `feat(ui): rows, cards and tabs of the new main screen`.

---

### Task 7: The new screen replaces the old one

**Files:**
- Create: `public/home/home.js`, `public/home/home.css`, `scripts/check-dashboard.mjs`, `test/home.test.mjs`
- Modify: `public/index.html`, `public/app.js`, `public/style.css`, `serve.rs`, `test/frontend-guards.test.mjs`, `test/servers.test.mjs`

**Interfaces:**
- Consumes: Tasks 3 to 6.
- Produces `cdashHome = { start(deps), update(data?), go(where), where(), chatClosed() }`. `where` is `{ tab, chat }`: `tab` a dir or `null` for All, `chat` a session name. `go` changes only the parts it is given, so another tab leaves the chat open, and a chat leaves the tab as it is.
- `deps` from `app.js`: `{ api, toast, openChat, closeChat, openTerm, openBrowser, poll }`. Later tasks add to it.
- Produces for later tasks: `#home` (All, a project or search results), `#tabs`, `#find`, `#new-fab`.

**The elements, for every size:**

```html
<div class="app">
  <header class="topbar">
    #title (logo, name)
    <div class="tabs-wrap"><div id="tabs" role="tablist" aria-label="Projects"></div><div id="edges"></div></div>
    <div id="find" hidden>…#search…</div>
    .topbar-actions (#health, #find-open, #more, #more-menu)
  </header>
  <dialog id="servers">…</dialog>
  <main id="home"></main>
  <button id="new-fab" …></button>
</div>
```

```css
.app { height: 100dvh; display: grid; grid-template: auto minmax(0, 1fr) / minmax(0, 1fr); }
.topbar { display: flex; flex-wrap: wrap; }
.tabs-wrap, #find { order: 1; flex: 1 0 100%; min-width: 0; }   /* the phone: a line of their own */
@media (min-width: 720px) {
  :root { --left: clamp(304px, 29vw, 380px); }
  .app.open { grid-template-columns: var(--left) minmax(0, 1fr); }  /* a chat is open */
  .app.open .h-claude { display: none; }
  .topbar { grid-column: 1 / -1; flex-wrap: nowrap; }
  .tabs-wrap, #find { order: 0; flex: 1 1 0; }
  .chat { left: var(--left); top: 58px; height: auto; }          /* 58 px: the title line */
}
```

```css
.h-cols { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(340px, 100%), 1fr)); gap: 0 26px; align-items: start; }
.h-cols.fit { grid-template-columns: repeat(auto-fit, minmax(min(340px, 100%), 1fr)); }  /* a project's tab: running, Earlier */
```

- [ ] **Step 1: The browser check.** `scripts/check-dashboard.mjs`, built like `check-landing.mjs` (same `PLAYWRIGHT` and `CHROME` settings, everything answered from files, done within a minute, pages side by side). It answers `/api/sessions`, `/api/past` and the live socket from sample data: a usual day, 14 running, none running, ten questions left for days, an older agent. First checks: at 320, 390, 719, 720, 1024 and 1440 px in both themes nothing scrolls sideways and nothing sticks out; a long project name is cut, not wrapped; no errors in the console; a session row opens its chat and Back returns to the same tab and scroll position; at 1280 px All has three columns, one column beside a chat, and three again after the ×; the Claude icon is a 44 px target that opens the link and no chat. They fail.
- [ ] **Step 2: Failing tests** in `test/home.test.mjs` with a small fake document: painting the same data twice sets no `innerHTML`; a changed paint keeps focus by `data-key` and the scroll position; a project opened from All pushes one history entry and project to project replaces it, so Back returns to All; a chat pushes one, another chat beside it replaces that, and Back or `#chat-close` closes it; `.app` has `open` exactly while a chat is open; opening scrolls its row into view, closing returns to the scroll position from before unless the tab changed; another tab leaves the chat open; a chat whose session was in an earlier list and is gone from this one closes with the toast "This session has ended.", and one that was never listed yet stays open; a session started elsewhere opens its claude.ai link, and without one shows today's toast about `/remote-control`; a tap on `data-claude` posts `/api/opened` and opens no chat; `data-web` calls `openBrowser` with the project's name as title.
- [ ] **Step 3: Page.** The markup above; `#launcher` moves unchanged into `<dialog id="new">` (Task 9 finishes it); `#logs` moves into `<dialog id="logs-dialog">`, opened by a new last row "Logs" in the ⋯ menu.
- [ ] **Step 4: `home.js`.** One `where`, one `paint()`. After each paint every working mark's animation gets `startTime = 0`, so they turn in step and a repaint does not restart them. The page starts on All with nothing open. While a link is still being made, the poll keeps today's 2 s (`waitingForLink`). A repaint every 30 s keeps the times right.
- [ ] **Step 5: `app.js`.** `render(d)` keeps `lastRunning`, `lastStats`, `paintRemoteControl`, `retitleOverlays` and calls `cdashHome.update(d)`. Remove `gitBadge`, `runningCard`, `resumableCard`, `renderResumable`, `markChatCards`, the card actions in the body click delegation, `--topbar-h` and `chatFull`. What a later task takes over stays, with its tests, even if nothing calls it meanwhile: `pickState`, `resumePayload`, `pickHtml` and the `.pick-dd` code (Task 10), the stats tiles as a function of their own (Task 12), the session settings and rename dialogs (Tasks 10 and 13). Until Task 10, Earlier shows `earlierOf(data, tab)` and its rows do nothing yet. `wide`, which chat still asks for, is 720 px. A tapped notification goes through `cdashHome.go({ chat })`.
- [ ] **Step 6: Styles.** `home.css` from the mockup's values, class names with the prefix `h-`. Remove the old sections from `style.css` (command bar, stats, search, sections, cards) after a search that nothing else uses them. While `#servers` is open in the flow, everything under the header is hidden, as today.
- [ ] **Step 7:** Move the tests of behaviour that moved. A test whose behaviour comes back in a later task (unfolded summaries, pin, hide, delete, Resume leaving the list) is taken out and named in the report under "owed to Task N". `npm test` and the browser check pass. Look at the screenshots of all six widths next to the mockup and fix what differs.
- [ ] **Step 8:** Commit `feat(ui): the main screen is your projects`.

---

### Task 8: Tabs that stay put

**Files:**
- Modify: `public/home/home.js`, `home.css`, `test/home.test.mjs`, `scripts/check-dashboard.mjs`

**Interfaces:**
- Consumes: `cdashSessions.order`, `cdashSessions.edges`.
- Produces: `paint()` asks `moving()` first: true while a finger is down on the tabs or `#home`, or a mouse moved over them within the last 5 s. Painting and order wait together.

- [ ] **Step 1: Failing tests:** with the pointer over the tabs or `#home` the order waits, and it catches up when the pointer leaves; while `moving()` nothing in them is repainted, and the update lands afterwards; the open project keeps its place, also after its question is answered, and moves when another one is opened; a tap that starts before an update opens the row it started on.
- [ ] **Step 2: Browser checks:** with 14 projects at 390 px, waiting ones off both ends show pointers whose numbers add up with the visible dots to the number on All; tapping one scrolls to the nearest dot and opens nothing; All scrolls away with the others; the open tab is centred, clear of the pointers; Left, Right, Home and End move between tabs; with reduced motion nothing animates.
- [ ] **Step 3:** Write it. A tab that changed place slides from its old `getBoundingClientRect().left` in 260 ms, `cubic-bezier(.2,.8,.2,1)`.
- [ ] **Step 4:** Tests and browser check pass. Commit `feat(ui): tabs keep still under your finger and point at what waits`.

---

### Task 9: New session

**Files:**
- Modify: `public/index.html`, `public/app.js` (launcher submit, folder list), `home.js`, `home.css`, `scripts/check-dashboard.mjs`, `test/home.test.mjs`

**Interfaces:**
- Produces: `cdashHome.started({ name, dir, title, stay })`, and `openNew(dir)` in `deps`.
- A started session is a row of the model: until the agent reports it, `home.js` puts `{ name, dir, displayName: title, state: 'starting', since }` into `data.running` before `build`, in place of the bare row of that name if there is one. `sessions.js` ranks `starting` with those that need the user, so as the newest it stands on top.

- [ ] **Step 1: Failing tests:** `started` opens the project's tab (not with `stay`, which Resume uses in Task 10) and shows "Starting…" on top of the project's page until the running list has that name with a `displayName` or `sid`, at most 30 s; when the agent reports the session under another folder (a symlink was typed), the tab moves to that project; launching does not open the chat; a refused launch keeps the dialog open with what was typed.
- [ ] **Step 2: Browser check:** the plus opens the dialog with the open project's folder, and empty from All; focus stays inside and returns to the plus; the folder picker opens above it and fills the field; at 320 px it fits.
- [ ] **Step 3:** Write it. The folder field stays typeable, with the picker button. Its suggestions are the `projects` list. Launch is off while the field is empty.
- [ ] **Step 4:** Pass. Commit `feat(ui): New session is a dialog`.

---

### Task 10: Earlier, with past sessions that unfold

**Files:**
- Modify: `home.js`, `html.js` (`past(session, { opened, now })`), `home.css`, `app.js`, their tests, `scripts/check-dashboard.mjs`

**Interfaces:**
- Consumes: `GET /api/past?dir=&before=` → `{ pinned, sessions, more }`; `cdashPopup`.
- `deps` gains `pickHtml`, `resumePayload`, `openRename({ sid, tool, dir, name })`, `copy`. The menus keep today's `.pick-dd` code in `app.js`; where it called `renderResumable()` it calls `cdashHome.update()` without data, which paints again.
- `/api/sessions` is asked with `resumable=0` once an answer had `projects`, else with 20 as today.

- [ ] **Step 1: Failing tests:** opening a project's tab, or All (without `dir`), asks for its first page once; "Show more" asks with the last session's raw `ts`, by a tap or when it comes within 600 px of the visible part (one `IntersectionObserver` on `#home`), never twice for one page; it goes when `more` is false; after a failed request it stays and only a tap asks again; All and each project keep their own pages; the first page is asked again when the running sessions of that tab change and after pin, rename, hide, delete and resume; an older agent (no `projects`) gets `earlierOf` and no request; an answer for a project the user has left is dropped; an unfolded session that now runs leaves the list without an error, and one the agent refuses as "unknown session" says so and leaves it too.
  Unfolding: a tap unfolds and another folds, with no history entry and no change to an open chat; several can be unfolded; they stay so, with the focus, through a repaint, another page and a change of tab (one set of sids in `home.js`). While a Model, Effort or Variant menu is open or has the focus, `#home` is not repainted by an update, which lands afterwards (the rule `render` had for `renderResumable`). A loaded page with a row that has no summary is asked again on an update, at most every 30 s; a page without such a row is not.
  Moved from `frontend-guards.test.mjs`: the summary tests ("resumable summary uses …", "polling preserves expanded summaries …", "pinned summaries retain …", "summary expansion follows …"), the payloads of Resume for Claude, Codex and OpenCode, saved variants, and the prompts shown when there is no summary.
- [ ] **Step 2: Browser check:** scrolling All to its end lists all 65 past sessions of the sample once each, newest first, at 390 and 1280 px; an update during it moves nothing on screen; a summary of 700 characters shows four lines, all of it after a tap, and four again after another, with the scroll position unchanged unless the row did not fit, and never under the plus button. Unfolded it has tool, branch, Model and Effort (or Variant), Resume and ⋯ with Pin or Unpin, Rename, Copy session ID, Hide ("Sure?") and Delete forever ("Delete forever?"). Resume leaves the list where it is: the row goes, the session stands in its project as "Starting…", and a toast says "<title> is running" with Open, which opens its chat. After Hide or Delete forever the focus is on the next row. An open Model menu survives a refresh.
- [ ] **Step 3:** Write it. After a tap on a row `scrollIntoView({ block: 'nearest' })`, with a `scroll-margin` for the plus button. A pinned one is hidden or deleted first and unpinned after that: refused, it keeps its pin and its place.
- [ ] **Step 4:** Remove what is left of the hold-to-delete code (`data-forever`) and its tests; holding the title to copy stays.
- [ ] **Step 5:** Pass. Commit `feat(ui): past sessions live in their project`.

---

### Task 11: Search

**Files:**
- Modify: `home.js`, `html.js` (`results(groups, { more, now })`), `sessions.js` (`found(data) -> [{ dir, name, rows, past }]`), `app.js` (`setQuery`), `test/search.test.mjs`, `scripts/check-dashboard.mjs`

While a query is on, the page asks with `q` and `resumable=20`, and "Show more" raises it as today.

- [ ] **Step 1: Failing tests:** results are grouped by project, the project of the best match first, running ones before past ones; pinned ones that do not match stay out; the matched line is shown and escaped; "No matches"; an agent that cannot search says "This agent can't search yet. Update it to search."; a new query starts from the first page. The debounce, clear button and stale-answer tests move over unchanged.
- [ ] **Step 2: Browser check:** the magnifier opens a field in place of the tabs with focus in it, and Back or the clear button closes it; results replace what `#home` shows, and an open chat stays; a result opens like its row, and Back returns to the results.
- [ ] **Step 3–4:** Write, pass. Commit `feat(ui): search results by project`.

---

### Task 12: The panel under the title

**Files:**
- Create: `public/home/panel.js`, `test/home-panel.test.mjs`
- Modify: `index.html`, `home.css`, `app.js`, `serve.rs`, `public/servers.js` (sign-out), `crates/tauri-app/src/strip.js`, `test/servers.test.mjs`, `scripts/check-dashboard.mjs`

**Interfaces:**
- Produces `window.cdashPanel = { servers({ bundled, tabs, current } | null), stats(stats), open(), close(), settle }`. The app's data has exactly the shape `strip_data` builds today, so `servers.rs` does not change.
- `settle({ open, share, speed }) -> boolean`: `share` 0 to 1 of the way, `speed` in px per event, down positive.
- `strip.js`: with `window.cdashPanel` it calls `cdashPanel.servers(cdash)` and draws nothing; otherwise as today.

- [ ] **Step 1: Failing tests**

```js
const settle = globalThis.cdashPanel.settle;
assert.equal(settle({ open: false, share: .26, speed: 0 }), true);
assert.equal(settle({ open: false, share: .24, speed: 0 }), false);
assert.equal(settle({ open: false, share: .05, speed: 4 }), true, 'a flick');
assert.equal(settle({ open: true, share: .74, speed: 0 }), false);
assert.equal(settle({ open: true, share: .95, speed: -4 }), false);
```

  Contents: every value is how much is used, for a battery how much is left; a bar is red from 90 %, a battery's only at 10 % or less while unplugged; what the agent does not send is left out, a whole heading too; "Resets in 2h 10m" within a day, "Resets Friday" within a week, else the date; the Codex rows lose their "Codex " prefix. The battery, CPU and row tests in `frontend-guards.test.mjs` move here.
  Name: the current server's with two or more, else "RC Dashboard"; "Servers" while the Servers dialog stands in for the dashboard. Server names go in with `textContent`; each is a link to `bundled + '#local'` or `'#open=' + encodeURIComponent(id)`; sign-out empties the list.
  `strip.js` in the fake document: with a panel no element is added and the data arrives once; without one, the tabs as today.
- [ ] **Step 2: Browser checks:** at 390 px a pull follows the finger, a short pull shows the servers, letting go early rolls back, a flick opens, pushing up closes, and the page is not reloaded; tapping the name works at every width and with Enter; Back, Escape and a tap outside close it and focus returns to the name; at 320 × 480 the panel scrolls; on desktop it drops down below the name. With the old strip drawn into the header (an older app), nothing overlaps.
- [ ] **Step 3:** Write it, from the mockup's `sizes`, `setShade` and drag code. `touch-action: none` on the title line on the phone, `overscroll-behavior: none` on the page. Opening pushes a history entry.
- [ ] **Step 4:** `npm test`, `cargo test --locked -p cdash-tauri` (if it cannot build here, say so; CI does), browser check pass. Commit `feat(ui): pull the title down for servers and usage`.

---

### Task 13: Chat and Terminal in the new frame

**Files:**
- Modify: `public/chat/view.js`, `chat/cards.js`, `index.html`, `style.css`, `app.js`, `home.js`, `test/frontend-guards.test.mjs`, `test/chat-cards.test.mjs`, `scripts/check-dashboard.mjs`

**Interfaces:**
- Produces `cdashChat.row(row, { project, others })`: the session's row from the last list, given on opening and after every update.
- Produces `cdashChat.statusText(feed, row, now) -> { text, kind }`, `kind` one of `''|'work'|'you'`.

- [ ] **Step 1: Failing tests** for `statusText`, the first that fits:

| When | Text |
|---|---|
| ended | Ended |
| a card is open | Needs your answer |
| waits without a card | Waiting in Terminal |
| working | Working, 12m ("Working" in the first minute) |
| `need: 'reply'` | Asked you, 9m ago |
| `need: 'error'` | Stopped with an error, 9m ago |
| finished or seen, with a reply in the log | Finished 2h ago, plus ", still running in background" |
| else | nothing |

  Also: "End session" stands below the last reply only when the row is Finished or Seen and the feed is not busy; its second step is "End it?", with background work "End it, and what still runs?"; ending closes the chat with "Ended. You can resume it from Earlier."; a refused end says why and stays; an open ⋯ menu closes when its session ends elsewhere.
  The question: the last paragraph of the last reply that holds `needText` (both without Markdown marks and extra spaces) gets the class `chat-asks`; if none does, the last one with a question mark; it goes when the user sends.
- [ ] **Step 2: Browser checks:** the bar has project, status, model and effort on its second line. Phone: back arrow with the number of other waiting sessions, Browser (while the project has one; `openBrowser` with this session), Terminal, ⋯; "Changes" is in ⋯. From 720 px: `#chat-close` is an × at the right end instead of the arrow, "Changes", "Browser" and "Terminal" have their labels, but not in a chat up to 720 px wide (container query); an icon alone has its name as `aria-label` and `title`. ⋯: how long it runs, Open in Claude (which also posts `/api/opened`; "Waiting for link…" and "Claude link unavailable" as disabled lines, nothing while Remote Control is off), Pin or Unpin (only with a `sid`; the row and its place change at once), Rename, Copy session ID, End session. A pinned session that is ended stands with a pin at the top of Earlier, and resumed from there it still has it. Holding the title still copies the ID. A session without a chat has the same ⋯ in the Terminal's bar. While a card is open the message field is gone, and the card takes at most 60 % of the height and scrolls. Waiting without a card shows an orange card with Open Terminal. At 320 px the bar fits.
- [ ] **Step 3:** Write it. The Terminal's ⋯ and End session use `cdashPopup`. A picked option of a card, single or multiple choice, has the mockup's orange ring (`inset 0 0 0 2px var(--you-fill)`) instead of an orange fill, so only the button that answers is solid. Stop is a quiet button (text on `--surface`), Send the solid one. Pin and Rename stand in ⋯ only for a session with a `sid`; a refusal from the agent is shown as a toast.
- [ ] **Step 4:** Pass. Commit `feat(ui): chat says where the session stands and can end it`.

---

### Task 14: When things go wrong, and the whole thing once more

**Files:**
- Modify: `home.js`, `app.js`, `home.css`, their tests, `scripts/check-dashboard.mjs`, the spec (only where the result differs), memory of open points for step 3 in the report

- [ ] **Step 1: Failing tests:** before the first answer the top line says "Connecting…", then "Disconnected" if it fails; after a list has been shown it says "Updated 3m ago" and the working marks stand still; when the agent answers again both go. A script error still reaches the top line through `#health-label`. Each new "Needs you" is announced once in a polite live region ("storefront needs you: …"), nothing on the first list, nothing again after a repaint or a reconnect.
- [ ] **Step 2: Browser checks:** an older agent's answer renders with Working and Seen, no "Needs you", and Earlier from its list; keyboard only: from the title through the tabs into a chat, answer, back; focus survives 20 updates; ten questions left for days fold to six; the app's bundled mode with an unreachable agent still shows the setup dialog.
- [ ] **Step 3:** Write it, then remove what nothing uses any more: styles, icons and helpers in `app.js` and `style.css` (search each name in `public/`, `test/`, `scripts/`).
- [ ] **Step 4: All of it.** (From "Then against" on it is the controller's.) `npm test`, the full Rust tests, clippy, `check-landing.mjs` and `check-dashboard.mjs`, run side by side. Then against a real dev agent with stub tools: launch, a question, an answer, finish, end, resume, two devices at once. Time from a card to its row in "Needs you": at most 2 s, five times. tmux calls per minute with 15 sessions, before and after Task 1.
- [ ] **Step 5:** Commit `feat(ui): the main screen says when it is out of date`.

---

## After the last task

A review of the whole branch, then a pull request on top of #117, then a test build of the EXE and APK for the user (a version-stamped throwaway branch, as in step 1).

**Left for step 3:** the remaining dialogs, Terminal and Browser in the new look; the landing page's demo and pictures; `scripts/screenshots.mjs` and the README's screenshots.
