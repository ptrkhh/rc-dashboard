# Search inside a chat

**Why:** a chat opens on its last 30 events and loads older ones while scrolling, so the browser's own Ctrl+F misses
most of a conversation. On a touchscreen there is no Ctrl+F at all.

## Design (approved 2026-12-30)

- **Open and close:** a Search button in the chat's top bar, beside Changes, Browser and Terminal, or Ctrl+F (Cmd+F on a
  Mac), opens a bar under it: the text field, the count, ↑, ↓ and ✕. Esc and ✕ close it. Ctrl+F in the field opens the
  browser's own find. While the Terminal, the Browser or a dialog lies over the chat, Ctrl+F is theirs.
- **Move:** it starts at the newest match. Enter and ↑ go to older ones, Shift+Enter and ↓ to newer ones. The words are
  highlighted, in the match on the screen more strongly.
- **Phone:** Search stays in the bar, as an icon. In a chat of 340 px or less it is in the ⋯ menu, as Changes is: the title
  keeps its 80 px.
- **Searched:** the user's messages and the agent's replies, in Claude, Codex and OpenCode, without regard to case. Not
  commands, tool output or Thinking: they would bury the real matches.
- **Agent:** it returns the positions of the matches the page has not loaded; the page loads older messages back to the
  one that is gone to.
- **An older agent** cannot search: the bar then covers the loaded messages and says so. It says the same when the older
  messages cannot be read.

Decided while writing this down:

- A match is a message, so "3 of 17" counts messages. All hits in it are highlighted, and the first is scrolled to.
- The text is one phrase, as in a browser's find. `*` and backticks are ignored and any white space counts as one space,
  on both sides, so what reads as "relay timeout" is found when the source says `**relay** timeout`.
- The page searches what it has loaded by itself. So a short chat needs no agent, and new messages join the count.
- Moving stops at the oldest and at the newest match. It starts at the newest, so going round would load the whole chat on
  one Shift+Enter.
- A reconnect leaves the reader at their match. When the agent sends the chat anew (a rewind, another conversation, or more
  than 2000 events missed), the search starts at the newest again.

## Approaches

1. **The agent searches, the page loads back to the match** (chosen): a small answer over the relay. Needs a newer agent.
2. The page loads the whole chat and searches there: no agent change, but slow over the relay and on long chats.
3. The browser's own find: it sees only what is loaded, and touchscreens do not have it.

## Limits

- Going to a very old match loads all that came after it, 200 events at a time. Back to the start of the eight largest
  transcripts here (2200 to 6000 events) the agent took 1 to 11 s, for 2 to 9 MB.
- More than 2000 events back, a search reads the transcript again and the chat waits for it, as for an older page (1.2 s at
  493 MB). A search of those eight took 0.3 to 1 s. The page asks only after a pause in typing.
- Text that is not shown, such as a link's address, can match. The message is then outlined, with nothing highlighted.
- The chat in the landing page's demo gets no search.
