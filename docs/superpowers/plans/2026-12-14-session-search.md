# Session Search Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A search box above the session lists finds past Claude Code, Codex and OpenCode sessions across all history by name, project, branch, summary and everything typed, and the agent fills in missing summaries on every machine.

**Architecture:** `GET /api/sessions` takes an optional `q`. The agent matches every past session before the page limit applies, on text it already holds (`history.jsonl`, paste-cache) or caches per file version (`collect/search.rs`). It returns matches newest first, each with the line that matched, and Running and Pinned complete with their matches marked. Each refresh also hands the summary worker every past session. Whenever the worker's queue of on-screen jobs is empty, it summarizes the sessions without a saved summary, newest first and once per agent run, through the unchanged `summary.mjs`. The page sends `q` on every refresh and hides the cards that are not marked.

**Tech Stack:** Rust (axum, tokio, serde), vanilla JS, Node bridges (`node:sqlite`), `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-14-session-search-design.md`

## File Structure

- `crates/agent/src/parse/search.rs` (new): the query and the matcher, with no I/O.
- `crates/agent/src/collect/search.rs` (new): `SearchCache` (conversation-only text per file version, and pastes) and the per-session match checks.
- `crates/agent/src/collect/summaries.rs`: summary and title reads that never queue a job, and the fill-in.
- `crates/agent/src/collect/sessions.rs`: the search in `collect_sessions`, and the fill-in's candidate list.
- `parse/history.rs`, `parse/transcript.rs`, `collect/codex.rs` and `codex-remote.mjs`, `collect/opencode.rs` and `opencode-remote.mjs`, `collect/ctx.rs`, `cache.rs`, `external.rs`, `http/routes.rs`: the fields, limits and plumbing the search needs.
- `public/index.html`, `app.js`, `style.css`: the search box and the filtered lists.

## Global Constraints

- Matching: "every word typed must appear somewhere in those fields, in any order, ignoring case, as a substring. No typo tolerance." A word never spans two fields.
- Fields: "its name (as the card shows it), project folder, git branch, saved summary, and **every** message the user sent in it, pasted text included. Running sessions are matched on what their card shows: name, project and branch."
- Lists while searching:
  - "**Resumable** is replaced by the matches from all past sessions, not only the loaded page, newest first, paged as today (20, "Show more…" adds 20, ceiling 100)";
  - "**Pinned** and **Running** show only their matching cards";
  - "Clearing the box brings back today's view."
- "**Matching must not re-read conversation files on every refresh.**"
- "the response must keep Running and Pinned complete during a search."
- "The query arrives over HTTP: bound its length and treat it only as text to match. The page must escape the matched line before showing it." `q` is trimmed and cut to 200 chars. It is never rejected.
- "Without `q`, the response is unchanged, except that a pinned OpenCode session older than the newest 100 now shows in Pinned". So every new response field is left out of the JSON when it is `false` or `None`.
- Fill-in:
  - "Jobs go through the existing worker and `summary.mjs` unchanged (Luna, then Haiku)";
  - "**One attempt per session per agent run.**";
  - "A fill-in job starts only when no other job is waiting";
  - no quota rules.
- Never stop, kill or restart the running `cdash-agent`, and never `pkill -f cdash`. Manual runs use a scratch `CLAUDE_DIR` and ports 23374/23375.
- Run Rust tests with `cargo test -p cdash-agent <filter> 2>&1 | tail -5` and JS tests with `npm test test/<file>`.
- Commits use Conventional Commits. Each commit message ends with the line `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **A newer query while an older search is still in flight:** the older response never replaces the newer results. Test: Task 9 `a stale search response is dropped`.
2. **Markup or pattern characters** (`<b>`, `.*`, `"`, `%`) in typed text or in the query: they match literally, and the matched line reaches the page as text. Tests: Task 1 `pattern_and_markup_characters_match_literally`, Task 9 `the matched line is escaped`.
3. **Non-ASCII text and very long lines** (pasted logs): case is ignored beyond ASCII, and the matched line is cut around the hit without splitting a character. Tests: Task 1 `case_is_ignored_beyond_ascii` and `the_match_line_is_the_line_with_most_words_cut_around_the_hit`.
4. **A machine without `node`** (a Claude-only install): the fill-in never starts, and search still matches the other fields. Test: Task 6 `without_node_the_fill_in_never_starts`.
5. **A whole error message pasted into the box:** it is cut to 200 chars, never rejected. Tests: Task 1 `a_blank_query_is_none_and_a_long_one_is_cut_to_200_chars`, Task 7 `a_query_over_the_bound_is_cut_not_rejected`.

---

### Task 1: The matcher

**Files:**
- Create: `crates/agent/src/parse/search.rs` (code and its tests module)
- Modify: `crates/agent/src/parse/mod.rs` (`pub mod search;`)

**Interfaces:**
- Consumes: nothing.
- Produces, in `crate::parse::search`:
  - `pub const QUERY_MAX_CHARS: usize = 200;` and `pub const LINE_MAX_CHARS: usize = 160;`
  - `#[derive(Debug, Clone, PartialEq)] pub struct Query`, with these methods:
    - `pub fn parse(raw: &str) -> Option<Query>`: trim, cut to 200 chars, trim again. Returns `None` when no word is left. Words are split on whitespace and lowercased.
    - `pub fn text(&self) -> &str`: the trimmed, cut query as typed.
    - `pub fn matches<'a>(&self, fields: impl IntoIterator<Item = &'a str>) -> bool`
    - `pub fn match_line<'a>(&self, texts: impl IntoIterator<Item = &'a str>) -> Option<String>`

- [ ] **Step 1: Write the failing tests** in the tests module of `parse/search.rs`:

```rust
#[test]
fn a_blank_query_is_none_and_a_long_one_is_cut_to_200_chars() {
    assert_eq!(Query::parse(" \t\n"), None);
    assert_eq!(Query::parse("  Fix LOGIN ").unwrap().text(), "Fix LOGIN");
    assert_eq!(Query::parse(&"é".repeat(5000)).unwrap().text().chars().count(), QUERY_MAX_CHARS);
}

#[test]
fn every_word_must_appear_in_one_field_in_any_order() {
    let q = Query::parse("Fix LOGIN").unwrap();
    assert!(q.matches(["please fix the login page"]));
    assert!(q.matches(["Login", "fixes"]));
    assert!(q.matches(["prefixed loginform"]));
    assert!(!q.matches(["fix the logout page"]));
    assert!(!Query::parse("ab").unwrap().matches(["a", "b"]));
}

#[test]
fn pattern_and_markup_characters_match_literally() {
    let q = Query::parse(r#"<b> .* "x" %"#).unwrap();
    assert!(q.matches([r#"say <b>hi</b> to .* and "x" at 5%"#]));
    assert!(!q.matches(["say bold hi to anything and x at 5"]));
}

#[test]
fn case_is_ignored_beyond_ascii() {
    assert!(Query::parse("ÉCOLE").unwrap().matches(["l'école"]));
}

#[test]
fn the_match_line_is_the_line_with_most_words_cut_around_the_hit() {
    let q = Query::parse("deploy relay").unwrap();
    assert_eq!(q.match_line(["deploy first\nthen the relay deploy notes", "relay only"]).as_deref(), Some("then the relay deploy notes"));
    assert_eq!(q.match_line(["no hit here"]), None);
    // 'İ' lowercases to two chars: a hit found in lowercased text must map back to the original.
    let long = format!("{}deploy{}", "İ".repeat(3000), "x".repeat(3000));
    let line = q.match_line([long.as_str()]).unwrap();
    assert!(line.starts_with('…') && line.ends_with('…') && line.contains("deploy"), "{line}");
    assert!(line.chars().count() <= LINE_MAX_CHARS + 2);
}
```

- [ ] **Step 2: Run them to verify they fail**

Run: `cargo test -p cdash-agent parse::search 2>&1 | tail -5`
Expected: FAIL to compile, because `Query` is not found.

- [ ] **Step 3: Implement `Query` in `parse/search.rs`**

`matches`: lowercase each field once. Every word must be a substring of at least one field.

`match_line` is the one rule the tests leave open:
- Split every text on `'\n'` and trim each line.
- Score each line by how many distinct query words it contains. Take the highest score (at least 1); on a tie, take the earliest line.
- A line of at most 160 chars is returned whole.
- A longer line is cut to a 160-char window that starts 60 chars before the earliest hit, shifted left if it would run past the end. Put `…` on each side that was cut.
- Find hits in the lowercased line, then map them back through a table from lowercased char index to original char index. Never index the original line with offsets from the lowercased one.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cargo test -p cdash-agent parse::search 2>&1 | tail -5`
Expected: PASS, 5 tests.

- [ ] **Step 5: Commit**

```bash
git add crates/agent/src/parse/search.rs crates/agent/src/parse/mod.rs
git commit -m "feat(search): match a query against session text" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: Every message typed in a Claude session, from history.jsonl

**Files:**
- Modify: `crates/agent/src/parse/history.rs` (`HistoryGroup` at :23, `group_history` at :39, the literal at :90, tests)

**Interfaces:**
- Consumes: nothing.
- Produces two new `HistoryGroup` fields, filled by `group_history`:
  - `pub typed: Vec<String>`: the `display` of every entry that is not blank after trimming, oldest first. Each is followed by the `content` of its inline text pastes. There is no usable-prompt filter, because slash commands and one-word replies are messages too.
  - `pub paste_hashes: Vec<String>`: the `contentHash` of each text paste that has no `content`.
  - Pastes are the `pastedContents.<n>` objects. Only those with `"type":"text"` count.

- [ ] **Step 1: Write the failing test** in history.rs's tests:

```rust
#[test]
fn typed_keeps_every_message_and_its_pastes() {
    let line = |ts: u64, display: &str, pastes: serde_json::Value| serde_json::json!({
        "sessionId": "s", "project": "/p", "timestamp": ts, "display": display, "pastedContents": pastes,
    }).to_string();
    let hist = [
        line(1, "first", serde_json::json!({})),
        line(2, "/review [Pasted text #1 +3 lines] and below it", serde_json::json!({
            "1": {"id": 1, "type": "text", "content": "inline paste"},
            "2": {"id": 2, "type": "text", "contentHash": "0123456789abcdef"},
            "3": {"id": 3, "type": "image", "content": "iVBORw0KGgo"},
        })),
        line(3, "   ", serde_json::json!({})),
        line(4, "yes", serde_json::json!({})),
    ].join("\n");
    let g = &group_history(&hist)[0];
    assert_eq!(g.typed, ["first", "/review [Pasted text #1 +3 lines] and below it", "inline paste", "yes"]);
    assert_eq!(g.paste_hashes, ["0123456789abcdef"]);
}
```

- [ ] **Step 2: Run it to verify it fails**

Run: `cargo test -p cdash-agent parse::history 2>&1 | tail -5`
Expected: FAIL to compile, because `HistoryGroup` has no field `typed`.

- [ ] **Step 3: Add the two fields** and fill them in `group_history`'s existing pass over the lines. `prompts` keeps today's rule.

- [ ] **Step 4: Run to verify it passes**

Run: `cargo test -p cdash-agent parse::history 2>&1 | tail -5`
Expected: PASS, the old tests included.

- [ ] **Step 5: Commit** with the message `feat(search): keep every typed message and paste from history`.

---

### Task 3: Conversation-only text, read once per file version

**Files:**
- Modify: `crates/agent/src/parse/transcript.rs` (new fn and test)
- Create: `crates/agent/src/collect/search.rs`
- Modify: `crates/agent/src/collect/mod.rs` (`pub mod search;`)
- Modify: `crates/agent/src/collect/ctx.rs` (new field after `transcripts` at :32, and wherever `Ctx::new` builds the struct)
- Modify: `crates/agent/src/collect/cache.rs`: the tests module becomes `pub(crate) mod tests` and `filetime_set` (:90) becomes `pub(crate)`, as in `tmux_io`'s tests.

**Interfaces:**
- Consumes: `read_if`, `mtime_ms` (cache.rs:13), `parse_transcript`.
- Produces `crate::parse::transcript::typed_messages(jsonl: &str) -> Vec<String>`. It returns the rows that `conversation()` in `summary.mjs` passes to `typed()` (summary.mjs:69-91):
  - Codex `event_msg` rows whose `payload.type` is `item_completed` and whose `payload.item.type` is `UserMessage`. The text comes from `payload.item.content`.
  - `"type":"user"` rows that are neither `isMeta` nor `isCompactSummary` and whose `origin.kind` is absent or `human`. The text comes from `message.content`.
  - Content is either a string, or a list of parts (`said`, summary.mjs:62-63). For a list, join the `text` of its `text`, `input_text` and `output_text` parts with `"\n"`.
  - Each text is trimmed, and blank ones are dropped.
  - Unlike `typed()`, it applies no `notAPrompt` filter.
  - It never reads `response_item` rows, because they carry AGENTS.md.
- Produces `#[derive(Default)] pub struct SearchCache` in `collect/search.rs`, and `Ctx` gains `pub search: super::search::SearchCache`.
  - Its methods are async and keep each value per file version, stamped with `(mtime_ms, len)`. None of them holds a std `Mutex` across an `await`.
  - `branch(&self, file: &Path) -> Option<String>`: `parse_transcript(..).branch` over at most the first 64 KiB of the file, decoded as lossy UTF-8. When the read stops at the limit, drop what follows the last `'\n'`, so no cut line reaches the parser.
  - `typed(&self, file: &Path) -> Arc<[String]>`: `typed_messages` of the whole file, or empty when it cannot be read.
  - `paste(&self, claude_dir: &Path, hash: &str) -> Option<String>`: `None` unless `hash` is 1–64 chars of `[0-9a-f]`. It reads `<claude_dir>/paste-cache/<hash>.txt` once; file names are content hashes, so the answer never changes.
  - Add the comment `// shortcut: entries are never evicted; bounded by the sessions on disk. Add eviction if memory shows up.`

- [ ] **Step 1: Write the failing tests**

In transcript.rs:

```rust
#[test]
fn typed_messages_reads_codex_and_opencode_user_text() {
    let lines = [
        r#"{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","content":[{"type":"input_text","text":"codex ask"},{"type":"image","url":"x"}]}}}"#,
        r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"AGENTS.md says"}]}}"#,
        r#"{"type":"user","message":{"content":"opencode ask"}}"#,
        r#"{"type":"user","isMeta":true,"message":{"content":"meta row"}}"#,
        r#"{"type":"user","origin":{"kind":"hook"},"message":{"content":"hook row"}}"#,
        r#"{"type":"user","isCompactSummary":true,"message":{"content":"compacted summary"}}"#,
        r#"{"type":"user","message":{"content":"   "}}"#,
        r#"{"type":"assistant","message":{"content":"reply"}}"#,
        r#"{"type":"user","message":{"content":[{"type":"text","text":"/review this"}]}}"#,
        "not json",
    ].join("\n");
    assert_eq!(typed_messages(&lines), ["codex ask", "opencode ask", "/review this"]);
}
```

In collect/search.rs, `ask(t)` builds the Codex `UserMessage` row above with text `t`:

```rust
#[tokio::test]
async fn an_unchanged_file_is_not_read_again() {
    // codex.jsonl = ask("one"); claude.jsonl = {"type":"user","gitBranch":"feat/a","message":{"content":"hi"}}
    assert_eq!(&*cache.typed(&codex).await, ["one"]);
    assert_eq!(cache.branch(&claude).await.as_deref(), Some("feat/a"));
    // Rewrite both at the same length (ask("two"), "feat/b") and put the old mtimes back with filetime_set:
    assert_eq!(&*cache.typed(&codex).await, ["one"]);
    assert_eq!(cache.branch(&claude).await.as_deref(), Some("feat/a"));
    // Append ask("three") to codex.jsonl and a "feat/c" line to claude.jsonl:
    assert_eq!(&*cache.typed(&codex).await, ["two", "three"]);
    assert_eq!(cache.branch(&claude).await.as_deref(), Some("feat/b"));
}

#[tokio::test]
async fn a_paste_is_read_from_paste_cache_only_for_a_plain_hex_hash() {
    // <dir>/paste-cache/0123456789abcdef.txt = "the codec notes"; <dir>/paste-cache/ABCDEF.txt and <dir>/secret.txt exist
    assert_eq!(cache.paste(&dir, "0123456789abcdef").await.as_deref(), Some("the codec notes"));
    let long = "a".repeat(65);
    for bad in ["../secret", "..%2Fsecret", "0123/4567", "ABCDEF", "", long.as_str()] {
        assert_eq!(cache.paste(&dir, bad).await, None, "{bad}");
    }
}
```

- [ ] **Step 2: Run them to verify they fail**

Run: `cargo test -p cdash-agent typed_messages 2>&1 | tail -5`, then `cargo test -p cdash-agent collect::search 2>&1 | tail -5`.
Expected: FAIL to compile, because `typed_messages` and `collect::search` are not found.

- [ ] **Step 3: Implement `typed_messages` and `SearchCache`**, and add the `Ctx` field (initialized with `Default`).

- [ ] **Step 4: Run to verify they pass** with the same commands. Expected: PASS.

- [ ] **Step 5: Commit** with the message `feat(search): read conversation-only text once per file version`.

---

### Task 4: Codex branch

**Files:**
- Modify: `crates/agent/src/collect/codex-remote.mjs` (`--threads`, :1101-1121)
- Modify: `crates/agent/src/collect/codex.rs` (`Thread` at :166, `history` at :440-473)
- Test: `test/codex-remote.test.mjs` (near `make()`, :398-406), and the codex.rs tests

**Interfaces:**
- Consumes: nothing.
- Produces: Codex's `Resumable.branch`, set from the `threads.git_branch` column.
  - The bridge's rows gain `branch`, a string or `null`.
  - `codex::Thread` gains `#[serde(default)] branch: Option<String>`.

- [ ] **Step 1: Write the failing tests**
  - JS test `threads carry the git branch when the database records one`:
    - Build one database through `make()` whose `threads` table has a `git_branch` column, with rows `'feat/x'` and `''`. `--threads` returns `branch` `'feat/x'` and `null`.
    - A second database without the column still returns its rows, with `branch` `null`.
  - Rust test `a_past_codex_session_carries_its_branch`:
    - Call `codex_ctx("branch")`, then write `threads.json` with two rows shaped like `row()` (:485): one with `"branch":"feat/x"` and one without a branch. Give the second row a second sid in the same form as `SID`.
    - `history(&ctx)` gives `Some("feat/x")` for the first row and `None` for the second.

- [ ] **Step 2: Run to verify they fail**

Run: `npm test test/codex-remote.test.mjs` and `cargo test -p cdash-agent carries_its_branch 2>&1 | tail -5`.
Expected: the JS assertion fails on `branch` (it is `undefined`), and the Rust test gets `None` for both rows.

- [ ] **Step 3: Implement**
  - The bridge reads `pragma table_info(threads)` once per query. It selects `nullif(git_branch, '') as branch` when the column exists, and `null as branch` otherwise.
  - `history` maps `branch: t.branch`.

- [ ] **Step 4: Run to verify they pass** with the same commands. Expected: PASS.

- [ ] **Step 5: Commit** with the message `feat(codex): carry the git branch into past sessions`.

---

### Task 5: Every past OpenCode session, not only the newest 100

**Files:**
- Modify: `crates/agent/src/collect/opencode-remote.mjs:772` (the clamp)
- Modify: `crates/agent/src/collect/opencode.rs:263-264` (`--limit`) and `:292-315` (`history`)
- Modify: `crates/agent/src/collect/sessions.rs:367` (the caller)
- Test: `test/opencode-native.test.mjs`, and the opencode.rs tests

**Interfaces:**
- Consumes: nothing.
- Produces: `pub async fn history(ctx: &Ctx) -> Vec<Resumable>` in opencode.rs, with no `limit` and no `.take`. The agent asks the bridge for 1000 sessions, and the bridge clamps at 1000.

- [ ] **Step 1: Write the failing tests**
  - JS test `threads lists every owned session, not only the newest 100`:
    - Move the fake `opencode` of the `--threads` test (:49-78) into a helper both tests use.
    - Serve 101 owned sessions with it and run with `--limit 1000`. 101 rows come back.
  - Rust test `history_lists_every_past_session`:
    - Call `fixture("cap", true)`, then overwrite `threads.json` with 101 rows shaped like the fixture's, using `ses_` sids that pass `assert_opencode_sid`.
    - `history(&ctx).await.len() == 101`, and the `calls` file shows `--limit 1000`.

- [ ] **Step 2: Run to verify they fail**

Run: `npm test test/opencode-native.test.mjs` and `cargo test -p cdash-agent history_lists_every_past_session 2>&1 | tail -5`.
Expected: the JS test gets 100 rows. The Rust test fails to compile, because `history` takes 2 arguments.

- [ ] **Step 3: Implement** the three changes, and update the caller (`grep -rn 'opencode::history' crates/agent/src`).

- [ ] **Step 4: Run to verify they pass** with the same commands. Expected: PASS.

- [ ] **Step 5: Commit** with the message `feat(opencode): list every past session, not only the newest 100`.

---

### Task 6: Saved summaries without jobs, and the fill-in

**Files:**
- Modify: `crates/agent/src/collect/summaries.rs` (State, `lookup`, `attach`, `titled`, the worker at :172-212, the test helpers at :235, tests)

**Interfaces:**
- Consumes: `parse_transcript(..).assistant_count` and `read_if`.
- Produces the following on `SummaryCache`, each taking `ctx: &Arc<Ctx>` as `attach` (:78) and `titled` (:101) do:
  - `lookup` gains `queue: bool`. With `false`, it returns what it returns today, but skips the branch that marks the entry busy and pushes a `Job` (:150-160). So it never starts the worker.
  - `pub async fn attach_saved(ctx: &Arc<Ctx>, sessions: &mut [Resumable])`: `attach` with `queue` set to `false`.
  - `pub async fn saved_name(ctx: &Arc<Ctx>, name: String, source: Option<&Path>) -> String`: `titled` with `queue` set to `false`.
  - `pub async fn saved_summary(ctx: &Arc<Ctx>, source: &Path) -> Option<String>`: the saved summary, outdated or not. Returns `None` when there is none, or when `source` cannot be stat'd.
  - `pub fn fill_in(ctx: &Arc<Ctx>, candidates: Vec<Candidate>)`, a sync function:
    - It replaces the fill list with the candidates not yet tried, in the order given.
    - If the list is non-empty, `node` is on PATH (the same `has_binary` check as :154) and the worker is not running, it sets `running` and spawns the worker, as `lookup` does.
- Also produces, at module level:
  - `#[derive(Debug, Clone, PartialEq)] pub struct Candidate { pub source: PathBuf, pub claude: bool }`;
  - `#[cfg(test)] pub(crate) fn save_summary`, with `save_title`'s parameters (:235) but writing the `summary` field. `saved()` accepts only 80–2000 bytes, so the test summaries are a sentence of 80+ bytes.
- State gains `fill: VecDeque<Candidate>` and `tried: HashSet<PathBuf>`.
- The worker loop:
  - The next job comes from `queue`, as today. When it pops a `Kind::Summary` job, it adds that job's source to `tried`.
  - Only when `queue` is empty does it pop from `fill`. A candidate already in `tried` is skipped; otherwise it is added to `tried`.
  - It then skips the candidate if any of these hold:
    - its summary entry is busy;
    - `saved_summary` is `Some`;
    - `source` cannot be stat'd;
    - it is Claude and `read_if` + `parse_transcript` give fewer than 3 `assistant_count`. This direct read keeps the 200-entry transcript cache out of the fill-in. Because `tried` already limits the turn check to once per session per run, the check needs no cache of its own.
  - Otherwise it marks the entry busy with the stat's `observed`, inserting the entry as `lookup` does. Then it runs `Job { source, cache: cache_file(ctx, &source, Kind::Summary), kind: Kind::Summary }` through today's code.
  - It clears `running` only when `queue` and `fill` are both empty. It never holds the lock across an `await`.

- [ ] **Step 1: Write the failing tests.** Helpers for the tests module:
  - a ctx built like the existing ones, with a `node` stub that appends `"$3"` (the payload JSON) to `<dir>/log`;
  - `logged(dir, kind) -> Vec<String>`: the file names of the payload `source`s whose `kind` matches;
  - `idle(ctx)`: polls until `running` is false, failing after 10 s;
  - Claude transcripts with N assistant lines, shaped like the ones `seed` writes in the sessions.rs tests.

```rust
#[tokio::test]
async fn reads_for_search_never_queue_a_job() {
    // a.jsonl: save_summary(SUMMARY) + save_title("Codec fallback"); b.jsonl: nothing saved
    assert_eq!(SummaryCache::saved_summary(&ctx, &a).await.as_deref(), Some(SUMMARY));
    assert_eq!(SummaryCache::saved_summary(&ctx, &b).await, None);
    let name = crate::collect::names::session_name("Claude", "/p", "sid-a");
    assert_eq!(SummaryCache::saved_name(&ctx, name, Some(&a)).await, "[Claude] p · Codec fallback");
    // attach_saved on Resumables for a and b (shaped like the literal at :281)
    assert_eq!(rs[0].summary.as_deref(), Some(SUMMARY));
    assert_eq!(rs[1].summary, None);
    let state = ctx.summaries.0.lock().unwrap();
    assert!(state.queue.is_empty() && !state.running);
}

#[tokio::test]
async fn the_fill_in_summarizes_only_sessions_without_one_skipping_short_claude_ones_once_per_run() {
    // a: saved summary; b: none (claude: false); c: Claude, 2 assistant turns; d: Claude, 3
    SummaryCache::fill_in(&ctx, vec![a, b, c, d]);
    idle(&ctx).await;
    assert_eq!(logged(&dir, "summary"), ["b.jsonl", "d.jsonl"]);
    SummaryCache::fill_in(&ctx, /* the same four */);
    idle(&ctx).await;
    assert_eq!(logged(&dir, "summary"), ["b.jsonl", "d.jsonl"]);
}

#[tokio::test]
async fn on_screen_jobs_run_before_fill_in_jobs() {
    // the node stub also waits until <dir>/go exists before it exits
    SummaryCache::fill_in(&ctx, vec![f1, f2]); // claude: false
    // wait until logged(&dir, "summary") == ["f1.jsonl"], then SummaryCache::attach on a Resumable for s.jsonl
    // create <dir>/go
    idle(&ctx).await;
    assert_eq!(logged(&dir, "summary"), ["f1.jsonl", "s.jsonl", "f2.jsonl"]);
}

#[tokio::test]
async fn without_node_the_fill_in_never_starts() {
    // ctx whose PATH is only <dir>/bin, with no node in it
    SummaryCache::fill_in(&ctx, vec![b]);
    assert!(!ctx.summaries.0.lock().unwrap().running);
}
```

- [ ] **Step 2: Run to verify they fail**

Run: `cargo test -p cdash-agent summaries 2>&1 | tail -5`
Expected: FAIL to compile, because `saved_summary`, `fill_in` and `Candidate` are not found.

- [ ] **Step 3: Implement** the Interfaces above, and update `lookup`'s callers.

- [ ] **Step 4: Run to verify they pass**

Run: `cargo test -p cdash-agent summaries 2>&1 | tail -5`
Expected: PASS, the old tests included.

- [ ] **Step 5: Commit** with the message `feat(summaries): fill in missing summaries when the queue is idle`.

---

### Task 7: Search in `collect_sessions` and `GET /api/sessions?q=`

**Files:**
- Modify: `crates/agent/src/collect/sessions.rs`: `Resumable` (:26), `SessionsResponse`, the `collect_sessions` loop (:311-386), the `Resumable {` literal at :347, the `Session {` literals at :112, :135, :158, :255 and :998, and the tests
- Modify: `crates/agent/src/collect/search.rs` (`Hit`, `claude_hit`, `other_hit`)
- Modify: `crates/agent/src/collect/external.rs` (`Session` at :17, the literal at :175)
- Modify the `Resumable` literals at `opencode.rs:297`, `codex.rs:456` and `summaries.rs:281` (new fields; the compiler lists any literal missed here)
- Modify: `crates/agent/src/http/routes.rs` (`get_sessions` at :41-55, and a test near :909)

**Interfaces:**
- Consumes:
  - `Query` (Task 1);
  - `HistoryGroup.typed` and `paste_hashes` (Task 2);
  - `ctx.search.branch`, `typed` and `paste` (Task 3);
  - `SummaryCache::saved_name`, `saved_summary` and `attach_saved` (Task 6).
- Produces `collect_sessions(ctx: &Arc<Ctx>, limit: usize, query: Option<&Query>)`, with `query` as a new last parameter. routes.rs:54 parses the `q` parameter with `SearchQuery::parse`. `SearchQuery` is the matcher's `Query`, imported under that name because axum's `Query` extractor is already in scope there.
- Produces new JSON fields, each left out when `false` or `None`:
  - `SessionsResponse.query: Option<String>`, serialized as `query`: the value of `q.text()`;
  - `Resumable.matched: bool` (`matched`) and `Resumable.match_line: Option<String>` (`matchLine`);
  - `Session.matched: bool` (`matched`).
- Produces, in sessions.rs (today's loop uses both):
  - `pub(crate) fn transcript_file(ctx: &Ctx, g: &HistoryGroup) -> PathBuf`: the path built at :327-331;
  - `pub(crate) async fn claude_name(ctx: &Ctx, g: &HistoryGroup) -> String`: the `custom_title`-else-`session_name` expression at :339-345.
- Produces, in collect/search.rs:
  - `pub struct Hit { pub line: Option<String> }`.
  - `pub async fn claude_hit(ctx: &Arc<Ctx>, q: &Query, g: &HistoryGroup) -> Option<Hit>`. Its fields are `saved_name(ctx, claude_name(ctx, g).await, Some(&transcript_file(ctx, g)))`, `g.cwd`, `ctx.search.branch(&transcript_file)` and `saved_summary(ctx, &transcript_file)`. Its typed texts are `g.typed` plus the paste text of each entry in `g.paste_hashes`.
  - `pub async fn other_hit(ctx: &Arc<Ctx>, q: &Query, s: &Resumable) -> Option<Hit>`. Its fields are `saved_name(ctx, display_name, s.source_file.as_deref())` (no name field when `display_name` is `None`), `dir`, `branch` and `saved_summary(ctx, source_file)`. Its typed texts are `ctx.search.typed(source_file)` plus `s.prompts`. Without an absolute `source_file`, it matches on name, `dir`, `branch` and `s.prompts` only.
  - Both return `Some` when `q.matches` over all the fields and texts. `line` is `q.match_line` over the typed texts, then the summary.
- The loop order is the decision the code must keep. Without `q`, today's order is unchanged:

```
for g in groups:
    pinned = pins.contains(sid)
    hit = None
    if let Some(q) = query:
        if running or purged: continue
        hit = claude_hit(ctx, q, &g)
        if hit.is_none() && !pinned: continue      // non-matches never touch the budget
    … today's body from the budget check on, unchanged …
    push Resumable { matched: hit.is_some(), match_line: hit.and_then(|h| h.line), .. }
```

- After the loop, with `q`:
  - Codex and OpenCode rows that pass today's running/purged filter stay only if they are pinned or `other_hit` is `Some`. They are marked the same way.
  - Pinned goes through `attach`. Resumable goes through `attach_saved` with `q`, and through `attach` without it.
  - Each Running session gets `matched = q.matches([display_name or "", dir, git branch or ""])`.

- [ ] **Step 1: Write the failing tests**

Build the ctx as `a_running_pin_returns_to_pinned_when_it_stops` (:502) does, with `codex_threads` and `opencode_threads` seeded. Seed them empty unless the test needs rows; build rows with `serde_json::from_value` from JSON shaped like the bridge's, using Codex sids in the UUID form the codex.rs tests use. `typed(sid, cwd, ts, display)` builds a history line. `to_value(..)` is `serde_json::to_value(collect_sessions(..).await).unwrap()`.

```rust
#[tokio::test]
async fn a_search_finds_a_session_older_than_the_newest_100() {
    // 130 sessions s000..s129 via seed(.., 1000 + i, 3), plus typed("s000", <s000's cwd>, 1000, "make the codec fall back to H.264"):
    // ts 1000 keeps s000 the oldest session, so the test proves a match beyond the newest 100
    let r = to_value(collect_sessions(&ctx, 20, Some(&Query::parse("CODEC").unwrap())));
    assert_eq!(r["query"], "CODEC");
    assert_eq!(r["resumable"].as_array().unwrap().len(), 1);
    assert_eq!(r["resumable"][0]["sid"], "s000");
    assert_eq!(r["resumable"][0]["matched"], true);
    assert_eq!(r["resumable"][0]["matchLine"], "make the codec fall back to H.264");
}

#[tokio::test]
async fn a_search_matches_pasted_text() {
    // s1's history line has pastedContents {"1":{"id":1,"type":"text","contentHash":"0123456789abcdef"}};
    // paste-cache/0123456789abcdef.txt = "the codec notes"
    // q "codec notes": resumable[0].sid == "s1", matchLine == "the codec notes"
}

#[tokio::test]
async fn codex_and_opencode_sessions_match_on_typed_text_and_saved_summary() {
    // Codex c1: rollout_path → a file holding a UserMessage "codec in codex"
    // Codex c2: rollout_path → a file without it, plus save_summary(that file, an 80+ byte sentence mentioning the codec)
    // OpenCode ses_oc: source_file → {"type":"user","message":{"content":"codec in opencode"}}
    // q "codec": the resumable sids are exactly {c1, c2, ses_oc}; c1's matchLine "codec in codex", ses_oc's "codec in opencode"
}

#[tokio::test]
async fn running_and_pinned_stay_complete_with_matches_marked() {
    // running: sid "run" in /work/alpha (fake_tmux + sessions/4242.json), also in history with typed "alpha run"
    // pinned: p1 typed "alpha plan", p2 typed "beta plan", both in cwd /p
    // q "alpha": running[0].matched == true; pinned has p1 and p2, only p1 with matched == true and matchLine "alpha plan";
    //   resumable == [] (a running session is never a result)
    // q "zzz": running[0] and both pinned are still returned, none has a "matched" key; resumable == []
}

#[tokio::test]
async fn without_a_query_the_response_has_no_search_fields() {
    // a running, a pinned and a resumable session, as in the test above
    let s = serde_json::to_string(&collect_sessions(&ctx, 20, None).await).unwrap();
    assert!(!s.contains("\"query\"") && !s.contains("\"matched\"") && !s.contains("\"matchLine\""));
}

#[tokio::test]
async fn a_purged_session_is_not_a_search_result() {
    // s1 typed "the thing"; ctx.purged gets "s1"; q "thing": resumable == []
}
```

In routes.rs, add `a_query_over_the_bound_is_cut_not_rejected`, modeled on the HTTP test near :909. `GET /api/sessions?q=` followed by 300 × `a` returns 200, and the body's `query` is 200 × `a`. `GET /api/sessions?q=%20%20` returns a body without a `query` key.

- [ ] **Step 2: Run to verify they fail**

Run: `cargo test -p cdash-agent collect::sessions 2>&1 | tail -5`
Expected: FAIL to compile, because `collect_sessions` takes 2 arguments.

- [ ] **Step 3: Implement** the Interfaces and the loop order above, and update every literal and caller.

- [ ] **Step 4: Run to verify they pass**

Run: `cargo test -p cdash-agent 2>&1 | tail -5`
Expected: PASS for the whole crate.

- [ ] **Step 5: Commit** with the message `feat(search): search past sessions from GET /api/sessions?q=`.

---

### Task 8: Hand every past session to the fill-in

**Files:**
- Modify: `crates/agent/src/collect/sessions.rs` (`collect_sessions`, tests)

**Interfaces:**
- Consumes: `Candidate` and `SummaryCache::fill_in` (Task 6), `transcript_file` (Task 7).
- Produces: on every refresh, with or without `q`, a candidate list built before the search filter and the page limit apply:
  - every history group that is not running or purged becomes `Candidate { source: transcript_file(ctx, &g), claude: true }`;
  - every Codex and OpenCode row that is not running or purged and has an absolute `source_file` becomes a candidate with `claude: false`;
  - the list is sorted newest first by `ts`, then passed to `SummaryCache::fill_in` **after** the `attach` calls, so on-screen jobs are queued first.

- [ ] **Step 1: Write the failing test**

```rust
#[tokio::test]
async fn sessions_without_a_summary_beyond_the_page_are_handed_to_the_fill_in() {
    // ctx as in a_running_pin_returns_to_pinned_when_it_stops, plus install_stub(&d, "node", ..) appending "$3" to <d>/log and exiting 1
    // seed new (ts 300, 3 turns), short (250, 2 turns), old (200, 3 turns)
    collect_sessions(&ctx, 1, None).await;
    // within 10 s the log names old.jsonl; it never names short.jsonl
}
```

- [ ] **Step 2: Run to verify it fails**

Run: `cargo test -p cdash-agent handed_to_the_fill_in 2>&1 | tail -5`
Expected: FAIL, timed out waiting for `old.jsonl`.

- [ ] **Step 3: Implement** in `collect_sessions`. Bind `group_history(&hist)` to a variable so that the candidate list and the loop share it.

- [ ] **Step 4: Run to verify it passes**

Run: `cargo test -p cdash-agent 2>&1 | tail -5`
Expected: PASS.

- [ ] **Step 5: Commit** with the message `feat(summaries): hand every past session without a summary to the fill-in`.

---

### Task 9: The search box

**Files:**
- Modify: `public/index.html` (above the sections, :66-78)
- Modify: `public/app.js`: `resLimit` (:19), `resumableCard` (:495-519), `renderResumable` (:520), `render` (:538-591), and the `tick` URL (:1764)
- Modify: `public/style.css`
- Test: `test/polling.test.mjs`, and a new `test/search.test.mjs`

**Interfaces:**
- Consumes: the response fields `query`, `matched` and `matchLine` (Task 7).
- Produces, in index.html, at the top of `main.content`:
  - `<input type="search" id="search" aria-label="Search sessions" placeholder="Search sessions">`;
  - a clear button `#search-clear` with `aria-label="Clear search"`, hidden while the box is empty;
  - `<p id="search-note" hidden>`.

  Also produces, in the Resumable head after `#nres`: `<span id="res-scope" class="count" hidden>in all history</span>`.
- Produces, in app.js:
  - `let query = '';` next to `resLimit`.
  - `function setQuery(value)`, placed next to `renderResumable`: it trims `value`, and if that differs from `query`, sets `query`, sets `resLimit = 20` and calls `poll()`. The box calls it 300 ms after the last keystroke. The clear button empties the box and calls it at once.
  - The box's and the clear button's listeners go after the `document.body.addEventListener('click'` block, with the other top-level listeners. The range from `function resumableCard(` up to that block holds only function declarations today, and search.test.mjs slices it, so it must stay that way.
  - `tick` builds `/api/sessions?resumable=${resLimit}`, plus `&q=${encodeURIComponent(query)}` when `query` is set. It reads `query` when it builds the request.
- Produces, in `render(d)` while `d.query` is set:
  - Running and Pinned show only `matched` entries. This applies in `render`, in `renderResumable`, and in the stale-card pass (:575-580). `lastRunning`, `lastPinned` and `lastRes` stay the complete lists.
  - `#nrun` and `#npin` count the cards shown. `#nres` gets a `+` when "Show more…" is offered (`d.resumable.length >= resLimit`).
  - An empty section says `No matches`, and `#res-scope` is shown.
  - `#dirs` is rebuilt only from responses without `query`.
- Produces the old-agent notice: when `query` is set but `d.query` is not (an older agent ignores `q`), `#search-note` is shown with `This agent can't search yet. Update it to search.`, and the lists render as usual.
- Produces, in `resumableCard`: when `s.matchLine` is set, `<div class="match-line">↳ "${esc(s.matchLine)}"</div>` replaces the summary/prompts block.
- Produces, in style.css: a `.search` row and `.match-line`, using the existing variables. `.match-line` is muted like `.prompts` but wraps with `overflow-wrap: anywhere`.

- [ ] **Step 1: Write the failing tests**

In polling.test.mjs, change the harness to `dashboard(session = {}, overrides = {})`: the context gains `query: ''`, and `...overrides` goes last, so that an override replaces the default `api`.

```js
test('a stale search response is dropped', async () => {
  const urls = [], replies = [];
  const d = dashboard({}, { api: url => { urls.push(url); return new Promise(done => replies.push(done)); } });
  d.context.query = 'codec'; d.context.poll();
  d.context.query = 'codec fallback'; d.context.poll();
  assert.deepEqual(urls, ['/api/sessions?resumable=20&q=codec', '/api/sessions?resumable=20&q=codec%20fallback']);
  replies[1]({ running: [], query: 'codec fallback' }); await new Promise(setImmediate);
  replies[0]({ running: [], query: 'codec' }); await new Promise(setImmediate);
  assert.deepEqual(d.rendered.map(r => r.query), ['codec fallback']);
  d.context.query = ''; d.context.poll();
  assert.equal(urls.at(-1), '/api/sessions?resumable=20');
});
```

In test/search.test.mjs, build this harness:
- Slice app.js from `function resumableCard(` up to `document.body.addEventListener('click'`, and run it in a context like the `statsRenderer` one in frontend-guards (:11-27).
- `$(selector)` returns `null` for `.pick-dd…` selectors, so that `renderResumable` runs. For any other selector it returns a fake node from a `nodes` map, made on first use, with `textContent`, `innerHTML`, `hidden` and `querySelectorAll() → []`.
- `esc` is a real escaper. `runningCard` is a stub that records the names it is called with, read through `runningCalls()`, and `poll` a stub that counts its calls, read through `polls()`. Stub `statTile`, `fmtTs`, `effortLabel`, `gitBadge`, `pickHtml`, `copyIdBtn`, `ICONS`, and anything else the slice references.
- `render(d)` fills in defaults for `running`, `pinned`, `resumable` and `stats`.
- `res(sid, dir = '/p')` and `pin(sid, matched)` build `{ sid, dir, ts: 1, prompts: [], matched }`. `twenty()` returns 20 `res` objects.

```js
test('the matched line is escaped', () => {
  const html = context.resumableCard({ sid: 'a', dir: '/p', ts: 1, prompts: [], matchLine: '<img src=x onerror=alert(1)>' });
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /↳/);
});

test('a search shows only matching running and pinned cards', () => {
  context.query = 'alpha';
  render({ query: 'alpha', running: [{ name: 'a', matched: true }, { name: 'b' }], pinned: [pin('p1', true), pin('p2')], resumable: [] });
  assert.deepEqual(runningCalls(), ['a']);
  assert.equal(String(nodes['#nrun'].textContent), '1');
  assert.match(nodes['#pinned'].innerHTML, /p1/); assert.doesNotMatch(nodes['#pinned'].innerHTML, /p2/);
  assert.match(nodes['#resumable'].innerHTML, /No matches/);
  assert.equal(nodes['#res-scope'].hidden, false);
  assert.equal(context.lastPinned.length, 2);
});

test('the count says + when Show more is offered, and only while searching', () => {
  context.query = 'x'; render({ query: 'x', resumable: twenty() });
  assert.equal(String(nodes['#nres'].textContent), '20+');
  context.query = ''; render({ resumable: twenty() });
  assert.equal(String(nodes['#nres'].textContent), '20');
  assert.equal(nodes['#res-scope'].hidden, true);
});

test('an old agent shows the update notice', () => {
  context.query = 'codec'; render({ resumable: [res('r1')] });
  assert.equal(nodes['#search-note'].hidden, false);
  assert.match(nodes['#search-note'].textContent, /can't search yet/);
  assert.match(nodes['#resumable'].innerHTML, /r1/);
  render({ query: 'codec', resumable: [] });
  assert.equal(nodes['#search-note'].hidden, true);
});

test('folder suggestions ignore search results', () => {
  context.query = ''; render({ resumable: [res('r1', '/a')] });
  context.query = 'x'; render({ query: 'x', resumable: [res('r2', '/b')] });
  assert.match(nodes['#dirs'].innerHTML, /\/a/); assert.doesNotMatch(nodes['#dirs'].innerHTML, /\/b/);
});

test('a new query starts from the first page and polls once', () => {
  context.resLimit = 60;
  context.setQuery('  codec ');
  assert.equal(context.query, 'codec'); assert.equal(context.resLimit, 20); assert.equal(polls(), 1);
  context.setQuery('codec');
  assert.equal(polls(), 1);
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `npm test test/polling.test.mjs` and `npm test test/search.test.mjs`.
Expected: FAIL. The URLs carry no `q`, `setQuery` is not defined, and the search assertions fail.

- [ ] **Step 3: Implement** the Interfaces above.

- [ ] **Step 4: Run to verify they pass**

Run: `npm test`
Expected: PASS for every JS test.

- [ ] **Step 5: Commit** with the message `feat(dashboard): search sessions from a box above the lists`.

---

### Final check (controller)

- [ ] Run `cargo test -p cdash-agent 2>&1 | tail -5` and `npm test 2>&1 | tail -5`. Expected: all pass.
- [ ] Build a scratch copy:
  - `S=$(mktemp -d)`;
  - copy `~/.claude/{history.jsonl,paste-cache,cdash-opencode,cdash-pins.json}` into it;
  - `ln -s ~/.claude/projects "$S/projects"`.

  Summary keys hash the conversation path, so in the scratch copy every session looks unsummarized and the fill-in would summarize all of them. Two stand-ins in `$S/bin` stop it from making model calls:
  - `$S/bin/node`: when `$2` is `--summary`, it appends `"$3"` to `$S/fill.log` and exits 1. Otherwise it runs the real `node` by its absolute path.
  - `$S/bin/fakeshell`: the agent builds its `PATH` from `$SHELL -l -c 'echo $PATH'` first (`compose_path` in `crates/agent/src/host/path.rs`), which would put the real `node` ahead of the wrapper. This script answers exactly that probe with its own `PATH` and runs bash for anything else:

    ```sh
    #!/bin/sh
    if [ "$1" = "-l" ] && [ "$2" = "-c" ] && [ "$3" = 'echo $PATH' ]; then echo "$PATH"; exit 0; fi
    exec /bin/bash "$@"
    ```
- [ ] Run `cargo build -p cdash-agent`, then `env | grep ^CDASH_`. Add a `-u NAME` to the command below for every variable listed that the command doesn't set itself. Start the agent in the background and note its PID:

  `env -u CDASH_HOOK_TOKEN -u CDASH_CF_AUD -u CDASH_CF_TEAM_DOMAIN SHELL="$S/bin/fakeshell" PATH="$S/bin:$PATH" PORT=23374 CDASH_HOOK_PORT=23375 CDASH_BIND=127.0.0.1 CLAUDE_DIR="$S" CDASH_AUTH=none target/debug/cdash-agent`

  Keep `CDASH_BIND=127.0.0.1`. With auth off, an agent on `0.0.0.0` hands a terminal to anyone who can reach the port, and a container may set `CDASH_BIND=0.0.0.0` for its own agent.
- [ ] Before going on, check both of these. If either fails, stop the agent by its PID:
  - `ss -ltnp | grep -E ':2337[45]'` lists `127.0.0.1` only;
  - within 15 s, `$S/fill.log` starts filling, and `ls "$S"/cdash-summaries/*.json` finds nothing. Each file there would be a real model answer.
- [ ] Check the API:
  - `curl -s 'localhost:23374/api/sessions?resumable=20&q=codec' | jq '{query, n: (.resumable | length), lines: [.resumable[].matchLine]}'` shows matches older than the newest 100, each with its line.
  - Without `q`, `jq 'has("query")'` gives `false`.
  - `$S/fill.log` names sessions beyond the page, and no short Claude ones.
- [ ] Check the page in the browser at `localhost:23374`. Don't purge or rename anything: `projects` is the real folder.
  - Type a word: Running and Pinned filter, Resumable says "in all history", and the cards show the matched line.
  - Type quickly: older results never flash up.
  - Clear the box: today's view comes back.
- [ ] Stop the agent by its PID (never `pkill`), then `rm -rf "$S"`.
