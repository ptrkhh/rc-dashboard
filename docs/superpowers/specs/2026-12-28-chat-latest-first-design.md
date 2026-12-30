# A chat opens on its latest messages

**Why:** the latest message matters most. Opening a chat sent the last 200 events oldest first, and the page painted
them as they came, so over the relay old messages went by before the latest one showed. The page also asked for 200 older
events at once, because the still empty list counted as too short to scroll.

## Design

- The agent gives a fresh client the last 30 events (`BACKLOG`), then `state`. Also after a rewind, which reloads the chat.
- When the session changes its conversation (`/resume`, `/clear`), an open chat empties at once and loads the same way as
  soon as the agent has read the new one. A chat that is opened meanwhile waits for that too.
- The page asks for older events only once it has everything up to the `head` that `hello` named.
- It asks for 50 at a time, from two screens before the top. The row being read stays where it is, also when a reply
  lands below it in the same frame.
- No new frames. An older page pages 200 at a time from the 30 it gets; an older agent still sends 200.

## Approaches

1. **A small first batch, then the paging that exists** (chosen): a few lines, and it works with older apps and agents.
2. The same 200 events, newest first: a page in use today drops an event below its `head`, and a tool's result would come
   before its call, so rows would jump.
3. Compression: less to send, but the oldest still comes first.

## Not changed

- A reconnect still sends all that was missed, in order: it continues a chat that is already on the screen.
- Events that left the agent's memory (more than 2000 back) are read from the transcript again for each page, and the chat
  waits for it: 1.2 s at 493 MB, for 50 events as for 200. So such a page still holds 200, whatever the page asks for.
