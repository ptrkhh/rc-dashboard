# Search past sessions from the dashboard — design

## Intent and the why

The user keeps 100+ past sessions across Claude Code, Codex and OpenCode and
regularly needs to get back to one they barely remember. Today that is close
to impossible: the Resumable list shows the newest 20, "Show more…" adds 20
per press (`public/app.js:19`), and the agent stops at 100
(`RESUMABLE_CEILING`, `crates/agent/src/collect/sessions.rs:24`, which keeps
the list inside the 200-entry transcript cache). The dev machine has 142
past Claude sessions, 14 Codex and 54 OpenCode ones. Anything older than the
newest 100 cannot be reached from the dashboard, and finding one of the rest
means scrolling and scanning cards.

Search fixes that: type a few words you remember, see the matching sessions
from **all** of history, resume one.

Running sessions (5–30 the user just worked with) are manageable by eye.
Filtering them is a nice-to-have that comes almost free with the same box,
so it is included.

## Goals

- **One search box** above the Running, Pinned and Resumable lists.
- While it has text:
  - **Resumable** is replaced by the matches from all past sessions, not
    only the loaded page, newest first, paged as today (20, "Show more…"
    adds 20, ceiling 100).
  - **Pinned** and **Running** show only their matching cards.
  - Each Resumable and Pinned match shows **the line that matched**, so a
    hit in the 30th message you typed is visible on the card.
- Clearing the box brings back today's view.
- **What a past session is matched on:** its name (as the card shows it), project
  folder, git branch, saved summary, and **every** message the user sent in
  it, pasted text included. Running sessions are matched on what their card
  shows: name, project and branch.
- **How words match:** every word typed must appear somewhere in those
  fields, in any order, ignoring case, as a substring. No typo tolerance.
- **All three tools:** Claude Code, Codex and OpenCode sessions. OpenCode
  records no branch, so its sessions match on the other fields.
- **Summary fill-in:** the agent makes a summary for every past session that
  lacks one, so search can match on it. It is built into the agent and runs
  on every machine, continuously, not as a one-off. It uses the existing
  summary queue and models unchanged (Luna first, Haiku as backup).

Sketch, agreed with the user:

```
[ 🔍 codec                                     ✕ ]

Running · 1
  rc-dashboard · codec picker               working
Pinned · no matches
Resumable · 3 matches in all history
  rc-dashboard · H.264 fallback              Dec 3
  Claude · Opus · ⎇ feat/h264
  ↳ "…make the codec fall back to H.264 when…"   ← the line that matched
  [Resume] [Pin] …
```

## Non-goals

- No search inside the assistants' replies or tool output (full-transcript
  search). It could be added on top later if typed text plus summaries miss
  too often.
- No typo tolerance, fuzzy ranking or semantic search.
- No search in the chat overlay or anywhere outside the dashboard lists
  **(my call)**.
- No new quota rules for the fill-in. The user rejected a Luna-only,
  pause-above-50% rule as overcomplicated: it runs on the existing
  Luna-then-Haiku path.
- No filling in generated **titles** for past sessions. Only summaries are
  filled in; titles keep today's rule (made for cards shown without a
  search) **(my call)**.
- No refreshing of outdated summaries beyond today's rule (cards shown
  without a search) **(my call)**.
- The query is not remembered across reloads **(my call)**.
- No change to Claude Code's `cleanupPeriodDays`: it is the user's setting
  **(my call)**.
- No highlighting of the typed words in the matched line: not asked for,
  and the line is already trimmed around them **(my call)**.

## Anti-goals

- A search that quietly looks only at the loaded 20–100 sessions, and so
  misses the old ones it exists to find.
- A refresh that gets slower as history grows, because matching re-reads
  conversation files.
- The fill-in making the agent re-read every conversation file after each
  restart (1.4 GB of Claude conversations on the dev machine).
- The fill-in repeating model calls for sessions that fail, or pushing the
  summaries of new on-screen sessions behind a long backlog.
- Search breaking the parts of the page that read the Running and Pinned
  lists (see Constraints).

## Constraints

### Where the searchable text lives

Sizes in brackets are from the dev machine.

| | Claude Code | Codex | OpenCode |
|---|---|---|---|
| **Which past sessions** | every session in `~/.claude/history.jsonl` | only the ones the dashboard launched: rows of the `threads` table in Codex's `~/.codex/state_<n>.sqlite` with `originator = 'claude_dashboard'`, no cap (`codex-remote.mjs:1115-1119`) [14] | only the ones the dashboard launched: `~/.claude/cdash-opencode/ses_*.owned.json`. The bridge fetches every one of them (up to 1000 files, taken in directory order before sorting, `opencode-remote.mjs:293`) on each list refresh but returns at most 100: the agent asks for 100 (`opencode.rs:263-264`) and the bridge caps it there (`opencode-remote.mjs:290-317`, `:772`). Resume looks sessions up in that same capped list (`opencode.rs:436-440`), so one past the newest 100 cannot be resumed today [54] |
| **Typed messages** | `history.jsonl` (below) | only in the conversation file (`rollout_path`), as `event_msg` / `item_completed` items whose item type is `UserMessage`. The file's `user` messages also carry AGENTS.md and the environment (`summary.mjs:72-73`). Codex's own `~/.codex/history.jsonl` misses most of them (10 entries in all) [26 MB, largest file 3.4 MB] | only in the bridge's text copy `cdash-opencode/<sid>.jsonl`, rows of type `user`, rebuilt from OpenCode on each list refresh but written only when it changed (`opencode-remote.mjs:304-311`). The bridge hands back only the first 3 [586 KB] |
| **Branch** | the first non-empty, non-`HEAD` `gitBranch` in the conversation file (`parse/transcript.rs:42-48`). It sits on the first message lines (line 6, 16 KB in, in a large file) | the `git_branch` column of the same `threads` table, not selected today, so Codex cards show no branch [9 of 14 record one]. Older Codex databases may lack the column, and today any query error drops every Codex row (`codex-remote.mjs:1105-1106`) | none |
| **Name, project, summary** | as the card shows them today. Name: a rename, else the generated title, else the generated name (`summaries.rs:97-115`); Claude renames are one small `custom-title.json` per session, read uncached on every refresh (`lookup.rs:49-57`). Summary: `~/.claude/cdash-summaries/<sha256 of the conversation path>.json` (`summaries.rs:49`), valid only if version 1 and 80–2000 bytes (`summaries.rs:61-70`) | same | same |

- **Claude typed messages come from `history.jsonl`**, which is already read
  on every refresh (`sessions.rs:306`). On the dev machine it holds 608 of
  the 610 plain messages found in conversation files, including ones sent
  from the dashboard. The cleanup docs do not mention it (below); here
  it starts on 2026-11-18, like the oldest conversation file, so trimming is
  not yet observable. A session missing from it is missing from the
  dashboard today as well. Two gaps:
  - `group_history` keeps only the last 3 usable prompts per session
    (`crates/agent/src/parse/history.rs:89-90`). Search needs all of them.
  - **Pastes** appear in `display` only as a placeholder such as
    `[Pasted text #1 +13 lines]`. The text sits in
    `pastedContents.<n>.content`, or, when the entry has only a
    `contentHash`, in `~/.claude/paste-cache/<contentHash>.txt` (28 files,
    116 KB here). One message in five is a paste (152 of 770), and this user
    often answers by pasting the question and writing below it, so matching
    reads paste text too **(my call)**. Paste-cache files are named by their
    content, so each needs reading only once.
- **Claude Code keeps conversation files under `~/.claude/projects/` for
  `cleanupPeriodDays`**, 30 days by default
  ([data usage](https://code.claude.com/docs/en/data-usage)). The dev
  machine has had it at the largest accepted value, 9007199254740991, since
  2026-12-14; at that value Claude Code skips the cleanup. That page does
  not mention `history.jsonl`, so whether it is trimmed is not stated. A
  deleted session already drops out of the dashboard
  (the transcript check, `sessions.rs:333`) and cannot be resumed, so for
  Claude "all history" means what Claude Code keeps: about 30 days by
  default, which still exceeds the 100-session ceiling here (about 150 past
  Claude sessions in 30 days). If their `history.jsonl` entries outlive
  them, they still match and the transcript check drops them, as it drops
  ghosts today.

### Cost and behaviour

- **Matching must not re-read conversation files on every refresh.** The
  Claude ones total 1.4 GB here, and opening many in one refresh also wipes
  the 200-entry transcript cache and reparses on every poll (`sessions.rs:22-23`).
  Text that only a conversation file holds (the Claude branch, Codex and
  OpenCode typed messages) is read once and reused until the file changes.
  Only matches, up to the page limit, get today's full treatment (transcript
  parse for model, effort, branch and the 3-assistant-turn rule,
  `sessions.rs:333-334`).
- **Summaries are made lazily today:** only for sessions passed to
  `SummaryCache::attach` (the pinned list and the returned Resumable page,
  `sessions.rs:374-375`). On the dev machine 109 of 142 past Claude sessions
  have one.
- **`SummaryCache::lookup` re-checks everything it sees once per agent run.**
  A new in-memory entry starts as `failed: true` (`summaries.rs:141`), so the
  first lookup after a restart queues a job even when a current summary is
  saved. That job costs no model call (`summary.mjs:270` returns early when
  the saved revision matches), but it starts node and reads the whole
  conversation file. Today that touches the ~20 sessions on screen; the
  fill-in must not extend it to all of history.
- **Failed summaries retry every 5 minutes** while the session keeps being
  looked up (`summaries.rs:227`). Applied to all of history, sessions that
  fail every time would cost a model call each every 5 minutes.
- **One queue, first in first out, one job at a time**, capped at 100 queued
  jobs (`summaries.rs:135`). New on-screen sessions share it with the
  fill-in.
- Summaries need `node` on PATH (`summaries.rs:154`). Without it there is no
  fill-in; search still matches the other fields.
- The fill-in sends each past conversation to the summary model once, as
  on-screen summaries already do.
- Running and purged sessions stay out of Resumable results, as today
  (`sessions.rs:323-326`).
- **The page uses the Running and Pinned lists for more than drawing
  cards.** It uses them for the chat header's title and Claude link
  (`public/app.js:1396`, `:1415`), for opening a chat (`:1514`), for
  waiting on the Remote Control link (`:1774`), for picking which name store
  a rename writes (`:1589`), and for unpinning before a purge (`:620`). The
  launcher's folder suggestions are built from Pinned plus Resumable
  (`:589`). So the response must keep Running and Pinned complete during a
  search.
- **The page refreshes every 60 s**, backing off to 4 minutes, and skips
  refreshes while hidden or while Terminal, the browser view or a full-screen
  chat is open (`public/transport/backoff.js:5`, `public/app.js:1754-1796`).
  `poll()` refreshes at once (`public/app.js:1800`).
- The query arrives over HTTP: bound its length and treat it only as text to
  match. The page must escape the matched line before showing it.

## Approaches

1. **Search through the request the page already makes (chosen).** While the
   box has text, the page adds it to its regular `/api/sessions` request and
   sends one as soon as typing pauses. The agent matches all past sessions on
   text it holds in memory or reads from small files, opens only the matches,
   and returns each with the line that matched. The fill-in rides on the
   same refresh. Chosen because it reuses the request, the cards, "Show
   more…" and the summary queue, so there is little new code, and results
   stay live (a session that stops, or gains a summary, appears on the next
   refresh). Cost: each search is a round trip to the agent; over the relay
   on a phone, results appear a moment after typing stops.
2. **Download a search list to the page and filter there.** Instant typing,
   but the download grows with history, and result cards would lack model and
   branch unless the agent read every conversation file (1.4 GB on the dev
   machine), so it needs a second, thinner kind of card. More code for speed
   noticed only on slow connections. Rejected.
3. **A separate search request whose results replace the Resumable list.**
   The regular refresh would keep overwriting the results, and it is a second
   way of building the same cards. Rejected.

## Decided

The user decided: approach 1; the search box and how it changes the three
lists, as in Goals and the sketch; the fields matched and the every-word
rule; all three tools; a fill-in built into the agent that runs on every
machine through the existing queue and the Luna-then-Haiku rules, with no
extra quota rules. Items marked **(my call)** are mine, open to correction.

### Agent

- `GET /api/sessions` takes an optional `q`. Trimmed; empty means no search.
  Split on whitespace and compared case-insensitively as substrings; every
  word must match.
- With `q`, `collect_sessions`:
  - checks **every** past session of all three tools against the fields in
    Goals, **before** the page limit and the scan budget apply, so the limit
    counts matches only. For OpenCode the 100 cap comes off in all three
    places: the agent's request and the bridge's clamp (above), and
    `history()`'s own `.take(limit.min(100))` (`opencode.rs:296`; its one
    caller passes `RESUMABLE_CEILING`, `sessions.rs:367`). Then a match past
    the newest 100 can be resumed too; the bridge already fetches every
    owned session anyway;
  - then runs today's per-session checks (transcript exists, 3+ assistant
    turns for Claude only, `sessions.rs:334`, not running, not purged) on
    matches only, newest first, up to the limit;
  - returns Running and Pinned **complete**, marking each entry that matches
    (Pinned on the same fields as past sessions; Running on name, project
    and branch). The page hides the unmarked ones, so the other readers of
    those lists keep working **(my call)**;
  - adds the line that matched to each Pinned and Resumable match;
  - shows match cards with the summary and title already saved, and queues
    **no** summary or title jobs for them; Pinned keeps today's rule **(my
    call)**. Otherwise every result page would queue up to 100 jobs that
    sit in the first-in-first-out queue ahead of new cards' summaries, and
    would re-read each result's conversation file once per run. The fill-in
    still covers missing summaries.
- Text only a conversation file holds is read once per file version and kept
  in memory **(my call)**: the Claude branch from the start of the file (a branch first recorded further in, after `HEAD` or none, shows on the card but is not matched);
  Codex typed messages from the `UserMessage` items, as `summary.mjs` reads
  them; OpenCode typed messages from the bridge's copy. Each agent restart
  reads them once more (about 27 MB here, plus the start of each Claude file).
- Codex cards get their branch from the `git_branch` column, as Claude cards
  do **(my call: one more column, and a branch match becomes visible)**. A
  database without that column still lists its Codex sessions, just without
  branches.
- Without `q`, the response is unchanged, except that a pinned OpenCode
  session older than the newest 100 now shows in Pinned (today it drops
  out, `sessions.rs:367`, `:372`).

### Fill-in

- It covers every past session search can return, of all three tools. A
  session is missing a summary when no valid saved summary exists for its
  conversation file; an outdated one still counts as present.
- Claude sessions under 3 assistant turns are skipped: the list hides them,
  so search never returns them. On the dev machine that is all 31 Claude
  sessions without a summary; the work left is about 6 Codex and 5 OpenCode
  sessions (OpenCode and Codex have no turn rule). The turn check uses the
  list's transcript parser (as at `sessions.rs:333`), runs only on sessions
  without a summary, and keeps its answer per file version with the other
  conversation-only text, not in the 200-entry transcript cache: that cache
  empties itself when full (`cache.rs:61-63`), so a machine with 200 or so
  short sessions would reparse on every refresh. Skipped sessions stay
  without one, so each run checks them again; they are short files.
- Rules **(my call: pacing only; models and rules stay as they are)**:
  - **One attempt per session per agent run.** Without this, a session that
    always fails would cost a model call every 5 minutes. On-screen cards
    keep today's 5-minute retry.
  - **On-screen sessions first.** A fill-in job starts only when no other
    job is waiting, so a new card's summary waits at most for the job in
    progress.
  - **It keeps going between refreshes.** Each refresh hands the summary
    queue the current list of sessions missing a summary, and the worker
    takes the next one whenever it has nothing else to do. Adding one job
    per refresh instead would manage at most one a minute and stop whenever
    the page is hidden. As a result, a machine with N missing summaries makes
    N model calls one after another; the total is the same either way.
- Jobs go through the existing worker and `summary.mjs` unchanged (Luna,
  then Haiku).
- Sessions that already have a saved summary are never queued by the
  fill-in, so a restart does not re-read their conversation files.

### Page

- A search input (`type="search"`, labelled "Search sessions") above the
  three lists, with a clear button, styled with the existing design system.
- After a short pause in typing, it calls `poll()` with `q`, and keeps
  sending `q` on every regular refresh while the box has text. A new query
  starts again from the first page of 20. A response for an older query must
  never replace the results of a newer one: `poll()` already drops
  superseded responses (`gen`, `public/app.js:1746`, `:1765`), provided `q`
  is read when the request is built.
- Section counts show the number of matches shown, with a "+" when "Show
  more…" is offered **(my call)**; an empty section says "No matches".
  Resumable's head says the matches come from all history.
- Resumable and Pinned cards show the matched line as escaped text.
- The launcher's folder suggestions keep the list from the last refresh
  without a search, so they don't shrink to the matches **(my call)**.
- Clearing the box polls without `q` and restores today's view.

## Left to the builder

- Where the matcher lives, and how per-session search text is cached
  between refreshes, as long as an unchanged conversation file is not read
  again. Saving it to disk across restarts is optional.
- How to read a saved summary or title, for matching and for match cards,
  without queueing a job (today's `lookup` queues one as a side effect).
- How the matched line is chosen and trimmed when several fields match.
- A scan budget for matches that fail the per-session checks, like today's
  `limit × 3` candidates, so a query matching many short sessions doesn't
  parse hundreds of files.
- How the page tells an agent that ignores `q` (an older build) from an empty
  result, and what it shows then.
- Debounce length, the length cap on `q`, and the exact styling.
- Tests: the matcher; a match beyond the first 100 sessions; Codex and
  OpenCode matches on typed text; a paste match; matching that does not read
  an unchanged conversation file twice; Running and Pinned marks; the
  fill-in queueing only sessions without a summary, skipping Claude ones
  under 3 assistant turns, once per run, after on-screen jobs.
