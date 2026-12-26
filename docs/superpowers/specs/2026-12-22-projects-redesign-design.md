# Projects first: redesigning the main screen

**Decided by the user** (conversation of 2026-12-22 to 24):

- One main screen for every size: "Needs you" on top, then running sessions
  under their project. It fills the window until a chat is open. On the phone
  the chat opens over it; on desktop and tablet beside it, and can be closed
  again. (24 December; before that desktop had a list of its own on the left
  and the open project on the right.)
- Every session has a shortcut to "Open in Claude", for people who use the
  dashboard only as the front page of Claude Remote Control.
- The streamed browser belongs to the folder, so its button is on the project,
  and in the chat's bar.
- All past sessions, whatever their project, can be scrolled through in one
  list. Each shows its summary below its title. It has no page of its own: it
  opens where it stands.
- The tabs are the projects, on the phone and on desktop, where they run along
  the top of the whole window. "All" scrolls with the others.
- New things move to the left and what is left alone drifts to the right, plus
  a pointer at the edge for waiting ones off-screen. This replaces parking
  projects, which they had asked for earlier and then dropped. Reordering is
  fine for projects, and for sessions within one project.
- The Charcoal look.
- Rebuilding the main screen in place, in three steps.
- A session is finished when its reply ends, even if something still runs in
  the background.
- Pulling down the title line shows the other servers, Claude and Codex usage,
  and CPU, RAM, disk and battery. Everything else stays in the ⋯ menu.
- A question stays orange until the user replies. A session that is truly
  finished gets read once and then ended.

Everything else is a proposal. Most of it the user saw in mockups or messages
and did not object to. Points marked **(my call)** were never put to them, or
only mentioned in passing. A separate design review of the mockup shaped many
of the details below.

## Why

The user works on several projects at a time and was "confused by so many
items on screen". Today's page is one stream sorted by last activity:

- **"Waiting" hides what matters.** A session blocked on a question, one that
  just finished and one idle for days all get the same badge
  (`collect/external.rs`, `claude_working`: `idle` and `waiting` are folded
  into "not working").
- **Projects are only part of a title.** Sessions of different projects are
  mixed.
- **Everything is on one page.** Five running sessions and the first 20 past
  ones come to about 150 buttons and menus. On a phone the first session
  starts below the launcher and the stats.
- **It is up to a minute old** (`transport/backoff.js`, 60 s).

## Goals

- One look tells what needs the user, what is working, and which project each
  belongs to.
- Few things on screen: a session is one row with one shortcut, "Open in
  Claude". Its other actions live inside it.
- A project the user is deliberately leaving (personal ones in working hours,
  and the reverse) gets out of the way by itself, with nothing to set.
- "Needs you" is right within seconds, not a minute.
- It looks excellent, in light and dark, on phone, tablet and desktop.

## Non-goals

- No parking, snoozing or muting, and no work/personal groups or schedule. The
  order does the job.
- No answering from the list. A row opens the chat, where the card is.
- No answering of Claude permission prompts in chat. They are answered in
  Terminal today and stay there.
- No merging of projects across servers, and no grouping of git worktrees:
  one folder is one project.
- No UI framework and no build step.
- No switch back to the old screen.

## Anti-goals

- Something the user is ignoring in front of something that just happened.
- Sessions of different projects mixed in one list. The only exceptions are
  "Needs you" and, at the foot of All, Earlier: both span projects on purpose,
  and each row names its project.
- A tab or row that slides away under the finger.
- Orange used for anything that is not waiting for the user.
- A feature of today's page that is silently gone (see "Where everything
  goes").

## Approaches

**What the main screen is built around**

- Projects as blocks on one page. Clearest split, but what needs the user is
  spread down the page.
- What each session wants from the user. Fastest answer to "what needs me",
  but projects are only a label again.
- A project list with one project open. Chosen first for desktop and tablet,
  then dropped by the user: a second screen with rules of its own.
- **What needs the user, then running sessions under their project, and a tab
  for each project. Chosen, for every size.** It combines the others.

**Leaving things for later**

- A Work / Personal switch. One tap flips everything, but every project must
  be sorted once.
- Projects as tabs, each of which can be parked. Chosen first, then dropped by
  the user: one more thing to manage.
- **Projects as tabs, ordered by what happened last. Chosen, the user's
  idea.** Known cost: an ignored question still counts in the numbers and
  still sends its one notification.

**The look**

- **Charcoal: today's palette, tidied. Chosen.**
- Crab: the app icon's navy and orange, pixel corners, animated crabs.
- A colour per project.

**How it is built**

- **Rebuild the main screen inside the existing page, in three steps.
  Chosen.** One version to look after.
- A new page beside the old one, with a switch. Every fix to chat,
  notifications and server tabs would have to work in both.
- A UI framework. Ruled out: a rewrite of working code with no visible gain.

## What a session can be

| State | When | Mark | Text on its second line |
|---|---|---|---|
| **Needs you** | blocked on a question, a plan or a permission prompt; or its last turn failed, or its last reply asks something | solid orange disc, row on an orange wash | see below |
| **Working** | a turn is running | green turning arc | its last message |
| **Finished** | not the above, and its last turn ended after the user last opened it | check mark, bold title | its last message |
| **Seen** | everything else that runs | small dim dot | its last message |
| **Terminal** | a plain terminal session; it reports no state | terminal icon | none |

"Seen" is the plain resting state: once the user has opened a finished
session it stops standing out but stays listed until it is killed.

**Needs you or Finished?** Needs you: it cannot go on, or it asked something.
Finished: the turn ended and it asked nothing.

Tools mostly ask in plain text, not with a card. Without a rule for these,
most questions would sit under Finished. So a reply counts as asking when one
of its last three paragraphs has a sentence ending in a question mark, outside
code, quotes and links **(my call; proposed to the user)**. In a sample nearly
all replies it caught were real questions. No model is called for this.

**Orange goes away only when the user acts**: answers the card, sends a
message (from anywhere, which starts a new turn), or ends the session. Opening
it is not enough. The user decided this for questions; the same rule for
failed turns is **(my call)**.

**Ending a session** therefore has to be easy. Below the last reply of a
Finished or Seen session the chat shows a quiet "End session" button. A second
tap confirms: "End it?" in red on a raised button, ignoring taps in the first
400 ms so a double tap does not end it. If something still runs in the
background it says "End it, and what still runs?", because that stops too.
While a question is open the button is only in the ⋯ menu: right under a
question it reads as an answer. The session moves to Earlier and
can be resumed. The ⋯ menu has the same entry; "Kill" is renamed to "End
session" everywhere **(my call)**.

**Work left in the background.** A session whose turn is over counts as
Finished (or Seen) even while something it started still runs: a dev server, a
long test run, a background subagent. Its row then adds "still running in
background". The user chose this over today's badge, which stays "Working"
until everything stops, so a session with a dev server never looks done. If
the session picks its work up again by itself, it goes back to Working.

**Text of "Needs you"** **(my call on the wording)**

- A question: the question itself. With several, the first one.
- A plan: "The plan is ready for you to approve."
- A reply that asks something: that sentence, the last one if there are
  several.
- Waiting with no card in chat (a Claude permission prompt): "Waiting for you
  in Terminal." For a session started outside the dashboard: "Waiting for you
  where you started it."
- A failed turn: the error. For Claude that is the session's last message.
  Codex's chat feed drops the error text (`codex-remote.mjs`,
  `turn/completed`) and OpenCode's bridge has one fixed line, so both must
  pass it on.

**The card names the session** when the text alone does not say which one it
is: for Terminal, plan and error, and when the project has two or more
sessions waiting. The session title then has its own line above the text.

**Many waiting.** From five on, cards are two lines: project, then the session
title or a one-line question. From seven on, the newest six show with "2 more"
below, so the oldest fold away. A text over 90 characters is cut to its last
question. With none waiting the section says "Nothing needs you" in grey, once
data has arrived, so it does not look like loading.

**What counts as blocked** **(my call)**

- An open card (question or plan) counts at once and outranks Working. This
  includes Codex's "Implement this plan?", which appears after the turn ends,
  and the questions Codex asks while it keeps working.
- Waiting without a card counts by the rule notifications use today
  (`chat/hub.rs`, `tick`): after `ASK_AFTER` (5 s), and not `dialog open`,
  which is a menu the user opened themselves.
- **Notifications follow.** Today "needs an answer" is sent only while the
  tool reports `waiting`, so those two Codex cards never send it, and the plan
  sends "finished" instead. Any card open for 5 s now sends "needs an answer",
  and a turn that ends with a plan card does not also send "finished". A reply
  that asks something sends "needs an answer" instead of "finished".

**Sessions started outside the dashboard** have no chat hub, so they send no
notifications and nobody sees their turns end. They show Needs you when
Claude's own session file says `waiting` (not `dialog open`), else Working or
Seen, never Finished, and their replies are not checked for questions: the user
works on them in another terminal, which the dashboard cannot see. They are as
fresh as the 60 s refresh **(my call)**.

**Opened** means: its chat was on screen in the active window (today's focus
signal, `Ctx::focused`), its Terminal was opened, or "Open in Claude" was
tapped in the dashboard. Launching or resuming a session opens it too
**(my call)**. It counts for all devices. A session that finishes while the
user is looking at its chat goes straight to Seen.

## Phone (below 720 px)

```
 🦀 Desktop ⌄                       ⌕  ⋯     pull down for servers and usage
 [All 3]  storefront •  api-gateway    2 ›    project tabs, pointer
 ─────────────────────────────────────────
 Needs you
 ┌───────────────────────────────────────┐
 │ ● storefront                       4m │   orange wash
 │   Where should offline drafts live?   │
 └───────────────────────────────────────┘
 storefront ›
   ◌ Checkout v2                     12m
 api-gateway ›
   ◌ Rate limiting                   26m
   ✓ Missing binaries                 2h
 ─────────────────────────────────────────
 docs-site                            7d     quiet projects
 infra                                8d
 All projects
                                  [ + ]

```

**All** is the first tab and the start screen:

1. **Needs you**, newest first, across projects. Title is the project, second
   line the text above (up to three lines). Hidden when empty.
2. **Projects with something running**, each with its sessions that do not
   need the user: mark, title and time, and the last message below, as in the
   project's tab but without the branch. The project name opens its tab. A
   project whose only sessions need the user is not repeated here; it has its
   tab.
3. **Quiet projects**: the three used last, then "All projects", which
   expands the list in place. What expands a list or fetches more of it is an
   outlined button with an arrow, so that it does not pass for another row.
4. **Earlier**: the past sessions of all projects, newest first with pinned
   ones on top. The second line is the project. This part stands below everything
   else, so it is in nobody's way **(my call on the place)**.

**Open in Claude.** At the right end of every row and card whose session has a
claude.ai link stands a small arrow icon. A tap opens the link and leaves the
dashboard as it is. While the link is still being made the icon is faint and
does nothing ("Waiting for link…"). With Remote Control off there are none
**(my call: an icon with a tooltip, because a label cuts the titles)**.

**The browser.** A project whose folder has a streamed browser shows a globe
beside its name, and "Browser" beside its path in its tab. As today that needs
a running session in the folder, and several folders can share one browser.

**Project tabs**

- One tab per project that has something running. A quiet
  project gets a tab only while it is open **(my call)**.
- **Order: what happened last is on the left**, whatever the state. A project's
  place is the newest `since` among its sessions: a message sent, a question
  asked, a reply ended, a session started. Opening a session and output while
  it works move nothing. A plain terminal counts from its start **(my call)**.
- Waiting projects get no head start **(my call)**. An earlier version put them
  first; an ignored question would then always sit before the project being
  worked in. A new question is the newest thing anyway, so it lands on the
  left by itself.
- **Nothing slides away under the finger.** The tab the user is in keeps its
  place on screen until they leave it, also after answering, as far as the tabs
  can scroll; where all of them fit it keeps its number in the row. While a finger is
  on the tabs or the list, or a mouse moved over them in the last 5 s, nothing
  in them changes; what came in meanwhile lands right after. A mouse left lying
  there for longer holds nothing up. Tabs slide to their new place in 260 ms,
  or jump with reduced motion **(my call)**.
- An orange dot marks a project that needs the user.
- **All** shows how many sessions need the user. It scrolls with the others.
- **Pointer:** when a waiting project's dot is off-screen, an orange pointer at
  that edge shows how many waiting sessions are hidden there. Tapping it
  scrolls to the nearest one without opening it. Both edges can have one.
- **Numbers match:** All and the pointers both count sessions, not projects.
- The open tab is scrolled to the middle, so a pointer does not cover its name.
- A tap on the open tab scrolls its list to the top; a swipe or a hold does not
  **(my call)**.

**A project's tab**: its folder path; its running sessions,
those that need the user first, then pinned ones, then newest; then **Earlier**, its past
sessions, newest first with pinned ones on top. Running sessions here
have their branch too.

**Pins.** A running session can be pinned like a past one. The pin belongs to the
conversation: when the session ends it stands among the pinned ones in Earlier,
also if it is a short one, and when it is resumed it is still pinned. A
small pin stands before the time. Among its project's running sessions a pinned
one comes after those that need the user and before the rest; tabs, projects and
"Needs you" keep their order **(my call)**. A plain terminal has no conversation
and cannot be pinned.

**A past session** in Earlier, on All and in a project's tab: title and time, on
All its project, then its summary. Four lines of it show, which is its first
sentence even on a phone: what the session was about **(my call; today's cards
show two)**. Without a summary the prompts stand there, as today, in up to two
lines. A summary written while the list is on screen appears by itself.

**It has no page of its own.** A tap opens it where it stands and another
closes it; the list stays where it is and only scrolls as far as needed to show
all of it. It opens and closes in 300 ms, or at once with reduced motion. Open, it is raised and has the whole title and summary, the tool and
branch, Model and Effort (or Variant), **Resume** and a ⋯ menu. Several can be
open at once, and they stay open through refreshes and other tabs. An open chat
stays beside the list.

**Earlier goes on while the user scrolls**, on All and in a project's tab: the
next 20 are fetched before the end is reached, down to the oldest session. A
"Show more" button at the end does the same for keyboards, and again after a
failed attempt.

**New session** is a round-cornered 52 px button with a plus, on every tab.
Held for half a second it goes straight on to the favorite folders; a pick there
leads back to the dialog, for the model and Launch. The folder picker has one
height for all three of its tabs, and their mark and list slide when changing.

Chat, Terminal and Browser stay full-screen and slide in as today.

**Back** from a chat returns to the tab and scroll position it
was opened from, so several questions can be answered in a row from All. While
other sessions wait, their number stands beside the arrow.

## Desktop and tablet (720 px and up)

```
 ┌─ 🦀 Desktop ⌄   [All 3]  mobile-app •  storefront  docs-api ──── ⌕  ⋯ ─┐
 ├────────────────────────────┬───────────────────────────────────────────┤
 │ Needs you                  │ Checkout v2          Changes ⌂ >_  ⋯  ×   │
 │ ● mobile-app            4m │ storefront · Working, 12m · Opus · High   │
 │   Where should offline…    │                                           │
 │ storefront ›               │   (the chat, 720 px column)               │
 │   ◌ Checkout v2        12m │                                           │
 │   ✓ Missing binaries    2h │                                           │
 │ docs-api ›                 │                                           │
 │   ◌ Search page        26m │                                           │
 │ ────────────────────────── │                                           │
 │ docs-site               7d │                                           │
 │ All projects         [ + ] │  [ Message…                      ] [Send] │
 └────────────────────────────┴───────────────────────────────────────────┘
```

- **It is the phone's main screen**: the same elements, sizes and rules, not a
  second version of them. The tabs choose what it shows: All, or one project
  with its Earlier. New session sits in its lower right corner, and search
  opens in place of the tabs.
- **With nothing open it fills the window.** "Needs you", the projects, the
  quiet ones and Earlier each run in columns of at least 340 px, left to right in
  their usual order. A project's tab has its running sessions and Earlier side
  by side **(my call on the columns)**.
- **Opening a chat** puts it on the right and the main screen
  on the left in one column: 29% of the window, at least 304 px, because a
  narrower one cuts project names, and at most 380 px **(my call)**. Nothing
  opens there by itself.
- **An × at the right end of the chat's bar closes it**, as does Back. The main
  screen fills the window again, at the place it was scrolled to.
- Another tab changes only the main screen: the chat stays open.
- Changes, Browser and Terminal have their names beside the icons. On the
  phone, and in a chat up to 720 px wide, they are icons only, so the title
  keeps its room **(my call on the width)**.
- Where the chat's second line is too narrow, the project gives way before the
  status **(my call)**.
- Beside an open chat the rows have no Claude icon: titles need the room, and
  the chat's ⋯ menu has the same entry **(my call)**.
- **The title line and the tabs share one line across the whole window**; on
  the phone the tabs have the line below **(my call)**.
- The row of the open session is raised; a "Needs you" card has an orange ring.
- Terminal and Browser stay full-screen overlays **(my call)**.
- Today two panes start at 900 px; this lowers it to 720 px so a tablet held
  upright gets them **(my call)**.

## Tapping a session

| Session | Opens |
|---|---|
| has a chat | its chat; a waiting one at its card |
| plain terminal | its Terminal |
| started outside the dashboard | its claude.ai page; without a link, today's hint about `/remote-control` as a toast |
| past | nothing: it unfolds in the list |

After Launch the project's tab shows the session at the top as "Starting…" until
it reports. After Resume the list stays where it is: the session leaves Earlier,
stands in its project as "Starting…", and a toast says it is running, with
**Open** for its chat. Neither opens the chat by itself **(my call)**.

A session started outside the dashboard has no ⋯ while it runs: that is in the
bar of a chat or a Terminal, and it has neither here **(my call)**.

A second tap within 600 ms near the first does nothing when the first one
closed or changed what was under the finger **(my call)**.

## Where everything goes

Nothing on today's page is dropped.

| Today | New place |
|---|---|
| Launcher (folder, model, effort, Launch) | **New session** dialog, folder filled with the open project; empty on All |
| Chat, Terminal, Browser buttons | tap the row; Terminal is in the chat's bar. Browser is on the project, and in the chat's bar too; it shows only while the folder has one |
| Open in Claude | the arrow icon on the row, and the chat's ⋯ menu |
| Rename, Kill | chat's ⋯ menu; for sessions without a chat, a ⋯ in the Terminal's bar. Kill is called "End session", is also below the last reply, and keeps its "Sure?" |
| Hold the title to copy the session ID | stays, on the chat's title and on every session in the list; also "Copy session ID" in ⋯ |
| Branch, changes, tool, model, effort, uptime | tool, model and effort in the chat's sub-line; branch and its counts on the project page's rows, left out for the default branch with no changes; uptime in ⋯ **(my call)** |
| Pinned section | pinned ones first under Earlier, on All and in their project |
| Pin (running, new) | the chat's ⋯ menu, or the Terminal's for sessions without a chat |
| Pin, Rename, hide, delete forever (past) | the past session's ⋯ menu, each with today's confirmation |
| Resumable section | Earlier, on All for every project and in each project's tab |
| Search box | a magnifier in the title line; the field opens in place of the tabs. Covers everything; results are grouped by project |
| Server tabs (app) | the panel under the title |
| CPU, RAM, disk, battery | the panel under the title |
| Logs | main ⋯ menu |
| Claude and Codex usage | the panel under the title |
| Connected dot | shown only when not connected: "Connecting…", "Disconnected" or the script error, in the top line **(my call)** |
| The ⋯ menu's other entries | unchanged |

## The panel under the title

The title line shows only where the user is: the logo, the current server's
name and a small arrow. In a browser, or with one server, the name is "RC
Dashboard". Only projects look like tabs.

```
 🦀 Desktop ⌃                       ⌕  ⋯
 Servers
   Desktop                            ✓
   Laptop
 Claude
   5 hours  34% ▬▬▬──   Week  52% ▬▬▬▬──
   Resets in 2h 10m     Resets Friday
 Codex  (the same)
 Desktop
   CPU  18%             RAM     33%, 21 of 64 GB
   Disk 58%, 412 GB free   Battery 84%, plugged in
                  ▂▂▂
```

- **Phone:** pull the title line down. The panel unrolls from under it and
  follows the finger, servers first, so a short pull already shows them. It
  opens when let go past a quarter of the way or with a flick, else it rolls
  back. Pushing it up, tapping outside, Back or Escape closes it.
- **A tap on the name opens it too**, on every device **(my call)**. A swipe
  alone cannot be discovered, used with a keyboard, or done with a mouse. On
  desktop and tablet the same panel drops down below the name.
- It is on the main screen only. In a chat the top line is the chat's own.
- Tapping a server goes to it.
- Usage and hardware are those of the server on screen. A value the agent does
  not report is left out, as today. Bars are grey and turn red at 90%, for a
  battery only when it is draining.
- Every bar and its number mean the same thing: how much is used (for a
  battery, how much is left).
- If it does not fit, the panel scrolls.
- The pull must not trigger the browser's own pull-to-refresh.

Today the app draws its server tabs itself, in a closed box before
`header.topbar > .topbar-actions` (`crates/tauri-app/src/strip.js`), and tells
the page nothing. It has to hand the list (id, name, which one is current) to
a page that has the panel, and keep drawing tabs in one that has not. The new
header keeps those two elements, so an older app still finds its place and
draws its tabs there. That must not break the header, but it need not look
right.

## The look

"Charcoal": the palette the page has today, with one rule on top. **Orange
means the user, and nothing else is orange.**

| | Light | Dark |
|---|---|---|
| page | `#f2f0e9` | `#1a1917` |
| title line and main screen on desktop | `#e9e6db` | `#141312` |
| raised (selected row, field) | `#ffffff` | `#262522` |
| line | `#ddd8c9` | `#33312d` |
| text / muted / faint | `#1f1e1d` / `#66645b` / `#85827a` | `#f4f2ec` / `#aaa79d` / `#7f7c74` |
| needs you: mark and button / text on it | `#bd5029` / `#ffffff` | `#e27d58` / `#1a1310` |
| needs you: wash / text on it / label | `#f4d5c5` / `#863617` / `#ad4823` | `#382319` / `#f6bfa8` / `#ee8a66` |
| working | `#4f6a36` | `#9dba78` |
| own message | `#e6e2d5` | `#2f2d2a` |

These replace the values of the existing tokens in `style.css`; new names only
where no token fits.

What the rule changes:

- Main buttons (New session, Launch, Send, Resume) are text-coloured with page-
  coloured labels, not clay. An orange button exists only on a card that waits
  for the user (Submit, Approve, Open Terminal).
- Focus rings, selection, links and the chat's spinner stop being clay: text
  colour for rings and links (links underlined), the working green for the
  spinner **(my call)**.
- Red stays for errors and destructive actions, shifted away from the orange
  so the two cannot be confused **(my call)**.
- The logo keeps its colours.

Other rules:

- Inter throughout. The serif wordmark goes **(my call)**. Four weights only:
  400, 560, 600, 650. Project names 17 px and 650; session titles 15 px,
  Finished ones 560; second lines 14 px; times 13 px in tabular figures.
- Rows have no borders or shadows. Separation comes from space, weight and the
  one wash. The gap above a project's name is clearly larger than between its
  sessions: 28 px. A single line sits above quiet projects and below the tabs.
- Corners: 11 px on rows and buttons, 16 px on the message field and cards.
- Touch targets at least 44 px, menus and fields included.
- Marks, titles and times line up across cards and rows. The chat's text column
  is 720 px.
- The working mark is a green arc on a faint full ring, one turn in 2.4 s, all
  in step.
- A question asked in plain text sits on the orange wash in the chat, so it is
  found at once. While a card blocks the session, the message box, which is
  switched off then today too, is hidden. A card takes at most 60% of the
  height and scrolls inside.
- States differ by shape as well as colour, each mark has a text label for
  screen readers, and with "reduce motion" the arc stands still.
- Text meets WCAG AA (4.5:1) in both themes. Measured for the pairs above:
  text, muted, the orange label, the working green, and text on the wash and
  on the orange button. "Faint" does not reach it, so it is for marks,
  separators and placeholders only; times, dates and paths use "muted".

Today's touch behaviour stays: press layers, haptics, slides, the hover
gating under `html.touch`.

## The agent

**State per session.** `GET /api/sessions` gains, for each running session:

- `state`: `needs`, `working`, `finished`, `seen`; absent for a plain
  terminal.
- `need`: `question`, `plan`, `terminal`, `error` or `reply` (its last reply
  asks something), with `needText`; only
  with `needs`.
- `background`: the turn is over but today's `working` is still true, so
  something it started still runs.
- `since`, in ms. The time shown on a row is the time since then **(my call;
  today's cards show uptime)**: when it began waiting, when the turn started,
  or when the turn ended. Finished and Seen both use the end of the turn, so
  opening a session does not move its project; with no turn yet it is the
  session's start. The start of a turn is its prompt's time in the transcript
  or chat feed. When a long Claude turn has pushed its prompt out of the part
  that is read, it is `promptedAt` in Claude's session file; a message sent
  mid-turn moves neither.

`working` keeps its meaning for pages that do not know `state`. It cannot be
used for the new states: it is also true for background work
(`collect/external.rs`, `claude_working`; `collect/sessions.rs` for Codex and
OpenCode). The chat hub already tells the two apart (`chat/claude.rs` counts
only `busy`), and sends "finished" when the turn ends.

Claude's session file carries `status`, `waitingFor`, `statusUpdatedAt` (since
when it waits) and `promptedAt`, Codex's and
OpenCode's bridges report `waiting` in their chat feed, and the chat hub holds
the open cards (`asks`). A failed turn is the hub's
`error_during_execution`, which for Claude comes from `isApiErrorMessage` in
the transcript. Claude rarely writes an end after such a record, so the
record itself ends the turn. The "failed" notification is sent when nothing
follows it for 5 s and Claude has stopped, because it sometimes goes on by
itself.

About 55 minutes after a reply Claude compacts an idle conversation and writes
up to 250 KB of records without a message. When the last 128 KB hold no reply,
the agent reads 512 KB, so the question or the last message is not lost.

**Finished must not depend on someone watching.** A session that finished
overnight with no page open and no push subscription must still show as
finished in the morning. So it is derived: last turn ended after last
opened. "Last activity" is too loose for this: Claude writes records to a
transcript minutes after a reply, without a new prompt. Last-opened times are
kept in `$CLAUDE_DIR`, written like `cdash-pins.json`. Sessions
with no entry count as opened when the file was first made, so an update does
not mark everything finished.

A reply that asks something must survive the same way: it is read from the
session's last message, so it stays orange after an agent restart. So does a
failed Claude turn, which is in the transcript. A failed Codex or OpenCode turn
may be known only while a hub is open; with none it shows as Finished
**(my call)**.

**Projects.** `/api/sessions` also returns every folder with past or running
sessions and when it was last used, from the histories it already reads. It
must not open conversation files for this during a refresh. A folder whose
sessions were all hidden or deleted is not returned.

A past session counts only when it is pinned or has three or more replies (`collect/sessions.rs`),
which only its conversation file tells, so some folders would open empty.
Folders are checked in the background, again when their history changes or
after a day (Claude deletes conversations after 30 idle days and leaves the
history alone), and left out if nothing counts. Until checked they are listed.
A folder that no longer exists on disk stays listed: its summaries are still
worth reading **(my call)**.

A plain terminal belongs to the project it was started in, not to the folder
it has since moved to with `cd`, which is what the agent reads today
**(my call)**. This shows on today's page too: its card keeps that folder, with
the branch and Browser button of it.

One folder is one project, so a session is started in the real folder, also
when a symlink or a trailing slash was typed. Sessions started before that
keep the path they have.

**Past sessions.** The page can ask for the past sessions of one folder, or of
all, pinned first, in pages. The same rules as today decide what counts
as a past session.

**Changes arrive at once.** While a page is on screen it holds a live
connection. The agent sends a short "something changed" when any session's
state or the set of sessions changes, and the page fetches
`/api/sessions`. The page batches bursts. The 60 s refresh and its back-off
stay as the safety net, and are the only source for sessions started outside
the dashboard.

It is a WebSocket, like chat, Terminal and Browser: the page's `wsUrl()`
already reaches the agent that way from a browser, through the relay and from
the page bundled in the app, whose `api()` cannot stream. It runs the same
origin check and sign-in guard. Open cards and failed turns exist only in chat
hubs, which today are opened only while a push subscription or a notification
stream exists (`chat/notify.rs`, `spawn`); a live connection must open them
too. A hub, once open, lives until its session ends.

Target: a question shows within 2 s of its card existing, a permission prompt
within 2 s of the 5 s rule.

**Connection lost.** The page keeps the last list, stops the working marks and
shows "Updated 3m ago", so old states do not look live; in the first minute it
says "Disconnected", as "Updated just now" reads as good news **(my call)**. The
times on the rows stand still too, and in a chat without its connection the
spinner, the caret and the time beside its status **(my call)**. An answer that takes longer than a
second counts as lost once the list is older than 90 s **(my call)**. A chat
checks its connection when the network comes or goes and after more than a
minute in the background: it opens a second one, and the first stays in use
until the second has answered.

**Names.** A project is called by the last part of its folder. If two listed
folders share it, both show their parent too: `work/api`, `old/api`. A session
with no folder is listed under "Other" **(my call)**.

## Old and new together

- **New page, older agent:** no `state`, so running sessions show as Working
  or as Seen; no "Needs you", no live connection. Earlier is filled
  from the usual list, filtered by folder. Nothing errors.
- **Older page, new agent:** every field and route it uses stays.

## Three steps

Each is its own pull request, works alone and leaves nothing half-done.

1. **Agent.** State, last opened, projects, past sessions of one
   project, the live connection. The page looks the same. The
   only changes the user meets are that Codex's plan and mid-work questions, and
   replies that ask something, notify as "needs an answer", and that a plain
   terminal's card keeps the folder it was started in.
2. **Main screen.** One screen for every size, the chat beside or over it, the
   New session dialog, past sessions that open in the list, search, the panel under the
   title (with its part in the app), the new colours.
3. **Everything else.** Terminal, Browser, folder picker, session settings,
   servers and remote-access dialogs get the same look; README screenshots are
   made again with `scripts/screenshots.mjs`.

Between 2 and 3 the remaining screens already use the new tokens, so they
differ in detail, not in colour.

## Checks

- Agent: each state for each tool; finished with a background shell still
  running; finished across an agent restart and with nobody watching; first run
  marks nothing finished; the folder list opens no conversation file.
- Questions in replies: at the end, before a closing remark, in a list, in
  code, in quotes, in a link; in Indonesian as well as English.
- The panel: pull, flick, let go early, tap, keyboard; in the app, in an older
  app, in a browser.
- Page: newest on the left, "keeps its place", and no move while the pointer is
  on the tabs or the list; the pointer counts what is hidden on each
  side; a session appears once; an older agent's answer renders.
- Keyboard and screen reader: focus survives a refresh, arrow keys move in the
  tabs, focus stays inside the dialog and returns after it, and each new
  "Needs you" is announced once.
- In a real browser, light and dark, 320 to 1440 px: no sideways scroll, long
  project names, 14 running sessions, none running, ten questions left alone
  for days.
- `test/frontend-guards.test.mjs`, `search.test.mjs`, `polling.test.mjs` and
  others pin today's markup. Tests of removed markup go; tests of behaviour
  that moved are moved with it, not deleted.

## Left to the builder

- File layout. `app.js` is 2200 lines; the new main screen belongs in its own
  file.
- The names of routes and files.
- Whether the page repaints whole lists or patches them, as long as focus,
  scroll and open menus survive a refresh.
- Exact spacing, within the look above.
