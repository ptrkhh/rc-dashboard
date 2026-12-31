# Open and message a session's subagents

Draft of 2026-12-30, waiting for approval. The look was approved on the same day, on a clickable mockup:
[wide window with the dropdown](2026-12-30-subagent-chats-mockup/wide.png),
[the list in the sidebar](2026-12-30-subagent-chats-mockup/list.png), [phone](2026-12-30-subagent-chats-mockup/phone.png).
The names in it are made up. The mockup itself is `subagent-sidebar-v4.html` under `.superpowers/brainstorm/` in the main
checkout (git-ignored).

**Why:** Claude Code, Codex and OpenCode split work over subagents. Each one is almost a session of its own, with a task,
tool calls and replies, but the dashboard only says "3 running". To see what one does, or to tell it something, you need
the Terminal, and on a phone that is hard work.

**Done when:** from a phone, you open a running subagent, follow it live, scroll through what it did, tell it something and
see it react, without opening the Terminal.

## Design

### Where subagents appear

Only inside the chat. The main screen stays as it is: one session here had 136 subagents in a month.

- **The line in the chat.** Every subagent has its own line where it was started: `Agent: Review auth code`, how long it
  has run or ran, and a spinner while it works. Clicking it opens the subagent. Today these lines say only "Agent", or
  "Agent ×3" for three in a row; they are no longer grouped.
- **"2 running" opens a dropdown,** the same kind of menu as ⋯, in place of today's Running dialog. It lists the running
  subagents, each with its time. Background commands are listed too, as plain rows, and count in the number as today. On
  a phone the number is in the ⋯ menu, as today, and shows the list in the same spot.
- **Finished subagents** are opened from their line in the chat. They are not in the dropdown.
- **Subagents the main session waits for** also open from their line. As today, they are not in the list or the number:
  here those are short web lookups. The main session cannot pass anything on until they are done, so while they run they
  can be read but not written to, and the line above the field says so. One that you stopped still opens from its line.

### A subagent's chat

The same chat screen, with the same messages, tool lines, live updates and older messages on scrolling up.

- **Top bar:** ←, its title, and "in *session's title* · Working" (or Finished). No Changes, Browser, Terminal or ⋯.
- **First comes its task,** in a box headed "Task from the main session". Codex does not hand this out; there the box is
  left out. What the main session or another agent tells it later stands in the same kind of box, headed "From the main
  session" or "From another agent". What you wrote is a bubble, as in the main chat, also when it was passed on.
- **The message field** says "Message this agent…". It has no paperclip and no command menu. Its draft is kept per
  subagent.
- **While the main session waits for your answer** to a question or a permission, nothing can be typed. The line above the
  field says so, with a button to the main chat, and the message stays in the field. A question in its text, or an error it
  stopped with, shows there too, but you can go on typing.
- **← goes back to the chat it was opened from,** which for a subagent of a subagent is another subagent. The phone's own
  Back does the same. That chat is as you left it: at the line you opened, or at the end when the main session has
  asked something since, with a half-written answer on a card, refused messages and unsent files.
- **When it has finished,** a line above the field says "This agent has finished. The main session will pass your message
  on." (Not for OpenCode, which takes it directly.)
- **When the main session has gone on to another conversation,** as after `/clear`, the chat says "This agent's chat has
  ended." If it cannot be opened again, the page says "This agent could not be opened." and goes to the main chat,
  unless something you wrote to it is still there.

### How a message gets there

| | Running | Finished |
| :- | :- | :- |
| **Claude Code** | directly; through the main session where that is not safe | through the main session |
| **Codex** | through the main session | through the main session |
| **OpenCode** | directly | directly |

- **Directly, Claude Code:** the agent opens the subagent on Claude's screen, types, and goes back to the main screen. It
  takes a little over a second, also while the main session is busy.
- **Through the main session:** the main session gets a normal message that asks it to pass yours on word for word. This
  shows in the main chat. It goes out at once, as "Send now" does: a busy main session passes it on after the command it is
  running, not after its whole turn.
- **What you see at your message:**
  - Directly: "Sending…", then "Waiting for the agent to read it" once it is typed in, then nothing more. An agent reads
    its messages between two steps, which here usually took about 3 s and at most 2.5 minutes. So there is no time limit
    while it runs, and no Send again that would deliver it twice.
  - Passed on: "Asking the main session to pass it on…", then "Passed on by the main session".
  - Not delivered: it says why and offers Edit and Send again, as a refused message in the main chat does. That is also what
    happens when the agent is stopped before reading it. It is not passed on by itself then: it could arrive twice. A
    message that comes in during its last reply is still read: the agent goes on with it.
  - The dashboard's agent keeps this in memory only. When it restarts, a page that is open keeps the refused messages and
    says "Not confirmed" at the others until they show up in the chat.
- **The main session is not told of direct messages.** It may notice them in the subagent's report. Telling it each time
  would cost quota.

### The sidebar (second step)

- **On a wide screen a subagent opens beside the main chat,** when the chat's area is at least 880 px wide (a window of
  about 1240 px). The sidebar takes about a third of the window, and at least 360 px. Both chats are live, each with its
  own field and draft. The open subagent's line is highlighted in the main chat.
- **One at a time.** Clicking another line, or one in the dropdown, swaps it in.
- **← in the sidebar goes to "Running agents",** the list from the dropdown, without the background commands. It stays
  live, and says "No agents are running." when the last one is done. **×** closes the sidebar, from the list or from a
  subagent.
- **The main chat's top bar** keeps the running count and Terminal while the sidebar is open. The other buttons go into ⋯
  and come back when it closes.
- **A narrower window:** the subagent takes the main chat's place, and ← goes back to the main chat, as on a phone. A
  window that is made narrower with a subagent open shows the subagent; with the list open, the main chat.
- Closing the main chat, or opening another session, closes the sidebar.

## Two steps, two PRs

1. Everything above except the sidebar: at every size, a subagent takes the main chat's place.
2. The sidebar. It branches off master once step 1 is merged.

Step 1 starts when #128, #129 and #131 are merged: they change the same files (`chat/claude.rs`, `chat/hub.rs`,
`chat/view.js`, `chat/store.js`).

## Not part of this

- Subagents on the main screen, and a coordinator or project feature of our own.
- Starting or stopping a single subagent, or changing its model.
- Attachments and commands to a subagent, and search inside its chat.
- Notifications about subagents. A subagent's questions stay where they are today.
- Subagents of a session that is not running. After Resume they open from their lines.

## What must never happen

- **A message reaches the wrong agent.** This includes one for the main session that is typed while a subagent is on
  Claude's screen, also when someone opened that subagent by hand in the Terminal.
- **A subagent is stopped by accident.** On its screen, Esc stops it. It is never pressed there.
- **A message is typed into someone's unsent text.** The draft moves along to the subagent's field and would join the
  message.

## Constraints for the build

### Shared

- A subagent is addressed by its session's name and its own ID. The ID comes from the browser: check its form, and that it
  belongs to that session, before it gets near a file path or a request.
- Reuse the hub, the chat screen and the menu (`home/popup.js`). No second way to draw a conversation.
- A subagent is read only while someone looks at it, a message to it is under way, or a refused one was not seen, for a
  day at most: the refused message would go with its chat. Its transcript has a median of 1.6 MB here, and the largest has 79 MB.
- With an agent too old for this, the lines and the running list behave as today.
- `public/home/*.js` also draws the landing page's demo.

### Claude Code (seen on 2.1.354)

**Files.** `<session>/subagents/agent-<id>.jsonl`, with `agent-<id>.meta.json` beside it: `toolUseId` (the call that
started it, so the line can be linked at once), `description`, `model`, `spawnDepth`, and `finished: true` at the end.

- **Whether it runs** is not in its own files. One that was stopped, or whose Claude was closed, never gets `finished`, and
  there is no end-of-turn record, which the reader closes a turn with. It runs while the running list has it or, when the
  main session waits for it, while its call has no result. Otherwise it counts as finished. For a subagent of a subagent,
  the same records are in the file of the one that started it (`parentAgentId`).
- One that a message started again is in the running list under that message's summary today (`SendMessage` in
  `chat/tap.rs`). Show its `description`.
- Every message has `isSidechain: true`, which the reader skips today.
- The first `user` record is the task. For a fork (`isFork`, 4 of 706 here) the task is what follows "Your directive:" in
  it, and the reply before it is the main session's: leave that out.
- A message is an `attachment` of type `queued_command`, the usual form while it runs, or a `user` record with
  `isMeta: true`, mostly after its last reply. The attachment has no `commandMode`, which the main chat's reader asks for.
  `origin.kind` says from whom it is, and each has its own wrapping:

  | `origin.kind` | Attachment | `user` record |
  | :- | :- | :- |
  | `human`: typed directly | bare | "The user sent a new message while you were working:", the message, a paragraph from "This is how Claude Code surfaces messages" on |
  | `coordinator`: the main session | bare | "The coordinator sent a message while you were working:", the message, "Address this before completing your current task." |
  | `peer`: another agent | in `<agent-message from="…">` | "Another Claude session sent a message while you were working:", the same tag, a paragraph of rules |

  Show only the message. A long one is also in `<pasted_content>` tags, which `clean` in `chat/tap.rs` takes off. Only the
  text without all this matches what was sent, and that match is what ends "Waiting for the agent to read it".
- A message that was passed on for you is a `coordinator` one too. It is yours when the main chat has the passing-on prompt
  for this subagent with the same text. One that the main session reworded stands as "From the main session".
- A fourth kind, `task-notification` (524 records here), has the same two forms. These are automatic notes, such as a
  background command that completed. Hide them, and any kind that is not in this list.
- A typed message is in the file only once the agent has read it. Until then only the screen shows it, as `1 queued` in the
  agent's row.

**The screen.** Under the input box is a list: `main`, then the subagents in the order they were started. `❯` is the
cursor and `●` the one on screen:

```
──────────────────────────────────────────────────────────── Beta counter ─
❯ Message @general-purpose…
───────────────────────────────────────────────────────────────────────────
  ◯ main
  ◯ general-purpose  Running sleep 12 (3 of 12)      39s · ↓ 23.2k tokens
❯ ● general-purpose  Beta counter                    26s · ↓ 23.0k tokens
```

- Down moves from the input box to `main` in the list. Enter opens the row under the cursor, and the cursor stays on it.
- **Going back:** move `❯` to `main`, press Enter, then Up, which puts the cursor back in the input box. Read the screen
  after each key, and press Enter only on `main`: right after opening a subagent the cursor is on its row, and Down and
  Enter would open the next one.
- **Without that Up** the cursor stays in the list (`❯ ● main`). Esc then only leaves the list, so Stop does nothing, and
  `input_text` in `chat/tmux_io.rs`, which takes the last `❯` line, reads `● main` as unsent text, so the main chat refuses
  every message.
- **A small pane, or a long text in the box, hides the list.** The box and all below it get half the pane and are cut from
  the end: first the list, then the box's lower border, then its text. Going by the list alone, a subagent on screen then
  looks like the main session. The upper border tells: any name on it that is not the session's own is a subagent's. That is
  its description, `@` and its name for a forked skill, or "History 1/1" while an earlier prompt is in the box. If a
  subagent may be on screen, press nothing. A session that runs as an agent has that one's name there: `--agent` is in the
  session's file, the `agent` setting is not, so in a small pane it counts as a subagent until it gets a name. With room
  for a list and none there, it is the main session.
- **A row does not say which subagent it is.** Its text changes while the subagent works, and in a narrow pane (45 columns;
  a phone's Terminal leaves the pane that size) it has none. Go by its place in the list, and if the border shows another
  one, try the next row.
- The name on the input box's border stays its description; a narrow pane cuts a long one with `…`. Read it before typing,
  and again after going back, when it must be gone.
- `x` on a row stops that subagent.
- The list pushes the line with the permission mode up. `footer_mode` in `chat/picker.rs` looks only at the last three
  lines, so with two or more subagents plan mode cannot be switched today. Look above the list.

**When to go directly.** All of these, and otherwise through the main session:

- It runs, and no other subagent of the session has the same description, finished ones included: their rows can stay for a
  while.
- Its row is found and the border shows its description, before the text is pasted and again before Enter. A name that is
  cut counts only when no other subagent's starts the same way. If the border shows something else before Enter, take the
  text out, and do not press Enter. One that finishes while it is on the screen stays there, takes the message and starts
  again.
- The message does not start with `/` or `!`. On a subagent's screen, Claude runs commands on the main session.

Where the main chat refuses a message, so does this, because passing it on types into the same box: while a dialog or
question is open, and with unsent text in Claude's input box ("Clear the Terminal input first").

**Everything that presses keys** goes one after the other: main messages, messages to subagents, Stop, rewind, settings and
answers. If a subagent is on Claude's screen or the cursor is in the list, whoever left it so, each of them first goes back
to the main screen and its input box. If that fails, it does nothing and says so. **Stop needs this most:** today it presses
Esc without looking, which with a subagent on the screen stops that subagent, and with the cursor in the list stops nothing.

**Passing on.** This wording worked, also for a finished subagent:

> The user has a message for your subagent `<id>`. Pass it on with SendMessage, word for word, and do nothing else:

### Codex (seen on 0.179.0)

- Each subagent is a thread whose `parentThreadId` is the session. Its events already arrive on the session's connection
  and are dropped there. `thread/read` with `includeTurns` returns what it did before.
- Direct input is refused, running or finished: "direct app-server input is not allowed for multi-agent v2 sub-agents".
- In the main thread, `subAgentActivity` items carry `agentThreadId` and a `kind`: `started`, `interacted` (a message was
  passed on), `interrupted` or `completed`.
- Neither its task nor a message that was passed on is in its own thread. Show the message from what the dashboard sent.
- Passing on works while the main turn runs (`turn/steer`). For a finished subagent the wording has to ask for it to act.
  With only "pass it on" it got the message and did nothing.
- The request has to name the subagent's path. Codex's model knows its subagents by that alone (`/root/sleeps`), never by
  thread ID or nickname: asked for one of two by those, it guessed, and the message reached the wrong one. The ID stands
  behind the path for our own reading. This was right five times out of five, with three subagents, running and finished:

> The user has a message for your subagent `<path>` (`<id>`). Pass it on word for word so that it acts on it now: use
> followup_task if it has finished, send_message if it is still running. Do nothing else for it:

- Without a path, as an older Codex may have it, a message is refused unless the session has only this one subagent. If
  the main session writes to another subagent all the same, the message says so.
- A subagent is called what its path ends with ("sleep sequence"). Subagents of subagents count in the main session's
  "N running" too: the session does work, and the list is the way to open them.

### OpenCode (seen on 2.2.6 and 2.6.6)

- Each subagent is a session whose `parentID` is the main one. The same `/prompt` call as for the main session takes a
  message for it.
- Tested on 2026-12-31 with a scripted model: a subagent takes a message while it works, while the main session waits for
  it, in the background and after it has finished. The same message ID sent again is not delivered a second time.
- 2.6.6 always runs a subagent in the background. In 2.2.6 the main session waits for it unless `background` is set, and
  the stored tool call names the child session only at the end. Until then the event `session.tool.progress` names it. If
  that was missed, the line is linked by title, and only when exactly one child fits.
- What a stopped subagent has not read stays in its inbox and goes out with the next message. So it is taken back when the
  subagent is stopped, and only the event `session.inbox.cancelled` says that it was not read: `DELETE` answers 204 also for
  a message that was.

## Approaches

**Showing a subagent**

1. **Its own chat, on the existing chat screen** (chosen): live updates, tool lines and older messages come with it.
2. A simple text view in a dialog: less work, but everything is drawn a second time, and there is no place to reply.

**Sending to Claude Code**

1. Always through the main session: one way for everything and nothing that breaks with a new version, but it waits for a
   busy main session and costs a turn each time.
2. **Directly while it runs, else through the main session** (chosen): fast, and when a new version changes the screen,
   messages still arrive.
3. Reading only: the smallest, but replying is half the point.

**On a wide screen**

1. The subagent takes the chat's place: this is step 1, and stays for narrow windows.
2. **A sidebar** (chosen, step 2): both stay in view.

## Left to the builder

- How the page holds two chats at once. `chat/view.js` keeps one, and finds its elements by ID.
- How a line gets its subagent's ID and time from each tool, and what the page and the agent call things between them.
- When a message counts as not passed on: at the latest when the main session's turn ends and it has sent this subagent
  nothing since the request. If it has sent something, the message counts as passed on, also when it was reworded: Send
  again would deliver it twice. Whether the text is the same only decides how it is shown.
- Messages to subagents of subagents (4 of 676 here): through the main session. Tested on 2026-12-30 with Claude Code
  2.1.354 and on 2026-12-31 with Codex 0.179.0.

## Limits

- Claude's screen shows the subagent for about a second while a message is typed. Someone in the Terminal sees that, and
  what they type in that second can end up in the message. The main chat has the same gap today.
- For Codex, messages you sent to a subagent are not in its own thread. Its chat takes them from the main session's, so one
  that was taken out there by a rewind is missing after the session restarts.
- The main session could reword a message, although it is asked not to. The dashboard cannot prevent that.

## Checks

- Recorded screens for finding, opening and leaving a subagent, and for each case that goes through the main session; also
  45 columns wide, and with the cursor in the list.
- Recorded files for each kind of message above, one with several pasted lines, and a stopped subagent.
- By hand, for each tool: open a running and a finished subagent and send to both; for Claude Code also with a busy main
  session, two subagents of the same name, unsent text in the Terminal, and a subagent left open in the Terminal, there
  also with Stop. Right after a direct message: Stop, and a message to the main session.
- On a real phone before step 1 is merged.
