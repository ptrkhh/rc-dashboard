# Server tabs in the app, and a ⋯ menu in the dashboard's header

## Why

Switching servers in the app takes three taps and two page loads: Servers,
All servers, Open. With more than one server, switching should take one tap,
like a browser tab. The tabs go where the header's buttons are today, so the
buttons fold into a ⋯ menu.

## Goals

- Tabs in the app's window, one per server, when there are two or more, on
  the right of the dashboard's header.
- One tap switches. The server's dashboard loads again; the user accepted
  that for now.
- Tabs never show in a browser.
- The dashboard's header buttons fold into a ⋯ menu everywhere: in the app
  and in a browser (the user's choice).

Not in scope: keeping servers open in the background (instant switching);
reopening the chat that was open on that server; adding, renaming or removing
servers from the tabs (the Servers list keeps that).

## Approaches

- **Tabs drawn by the app, the menu by the dashboard (chosen).** The tabs grow
  out of the "‹ Servers" strip the app already puts on a computer's pages, so
  they work with every computer whatever version its agent runs, and a
  computer's page gets no new permission. The ⋯ menu is the dashboard's own
  header, so it ships with the agent like any dashboard change.
- Both drawn by the dashboard. Looks the most native, but a computer shows
  tabs only once its agent is updated, and its page would need a new
  permission to read the server list.
- Both drawn by the app, which would move the dashboard's buttons into a menu
  itself. Works on old agents, but the app would be rearranging the page's
  own controls from outside and would break whenever the dashboard changes.
- Real tabs, every server kept open. Instant, but desktop only, on a Tauri
  feature still marked unstable; the user took one tap and a reload for now.

## Design

```
Desktop "Desktop", in the app (its own account entry is left out):
 RC Dashboard     ┏━━━━━━━━━━━━━┳────────┬─────────┐  ● Connected  ⋯
                  ┃ This device ┃ Laptop │ Work PC │
                  ┗━━━━━━━━━━━━━┻────────┴─────────┘
Phone, in the app:
 RC Dashboard                                   ●  ⋯
 ┌─────────┬━━━━━━━━┬─────────┬─────────────┐
 │ Desktop │ Laptop │ Work PC │ Home server │   <- scrolls sideways when it runs out
 └─────────┴━━━━━━━━┴─────────┴─────────────┘
In a browser: the same header without the tabs.
```

A throwaway mock of exactly this was shown to the user and agreed.

### The tabs (the app: `crates/tauri-app/src/strip.js`)

`strip.js` becomes the tab bar. The app runs it after every page load in the
main window, now also on the app's own page, which it skips today (both the
`http`/`https` check in `on_page_load` and the same-origin skip go: on Linux
and macOS that page is `tauri://`). It also stops skipping dashboards, so the
`cdash-dashboard` meta's comment in `index.html` changes with it. When there
are two or more servers it shows the tabs: "This device" when it is in the
list, then the account's computers in the list's order. With one server a
dashboard gets nothing, as today. The tab on screen is marked
(`aria-current`): the computer whose address the page is on, or This device on
the app's own page.

*One tab per machine (the user's choice):* a desktop that runs its own agent
and is also linked to the account is both This device and one of the
account's computers. The tabs show it once, as "This device", which opens it
directly rather than through the relay. To know which computer that is, the
app asks its own agent for its link (`/api/remote`, whose `address` the
Servers list already compares, `servers.js` near "(this device)") once in the
background at start, next to the list refresh, and keeps the answer; until it
has one, nothing is dropped. So a desktop linked only to itself has one
server and shows no tabs.

*Where:* inside the dashboard's header (`header.topbar`), just before its
buttons (`.topbar-actions`), so the logo stays left and the tabs, the
connection dot and ⋯ sit right. On a phone-width screen the tabs take their
own row under the logo and ⋯, done from the script's own shadow style
(`:host` order and full width in a media query). When the header is squeezed
the tabs scroll sideways rather than wrap. Chat and terminal cover the whole
screen, so the tabs show on the session list, not inside an open chat.

*Pages without that header* (not a dashboard, or a dashboard that changes its
header) get the bar at the top of the page instead, with the "‹ Servers" link
it shows today. A computer on an older agent has the header but no ⋯ menu
yet: its tabs sit beside the full row of buttons, crowded but working, until
that agent updates.

*Look:* the dashboard's segmented control (`.picker-tabs`), a little shorter
so it lines up with the header's buttons, drawn from the page's colour
variables (`--surface`, `--border`, `--text-muted`, …). Those reach into the
script's closed shadow root, so it follows light and dark mode, and falls
back to fixed colours on a page without them.

**The list.** The app writes the names and ids into the script, as it already
writes the bundled page's URL (`__BUNDLED__`), from its last copy of the
account's list and its stored choice for This device (always in the list where
the app runs the agent itself; never the health check `local_enabled` can make,
since `on_page_load` cannot wait). It also writes which tab is on screen: it
matches the loaded page's origin against each computer's address, so the
addresses stay out of the page. A renamed or new computer shows from the next
page load.

*My call:* today that copy is refreshed only when the Servers list opens,
which the tabs exist to avoid. So the app also refreshes it once when it
starts, in the background, with the existing `account_refresh` (which grants
new computers too). A computer added or renamed elsewhere gets its tab from
the first switch after the app starts; a removed one that is still in the old
copy fails with the existing "Opening…" error and Retry / All servers.

**A tap.** Each tab is a link to the app's own page: `#open=<id>` for a
computer, `#local` for This device. The app's page handles it in `boot()`,
and on `hashchange` when it is already showing. `boot()` reads it before it
reopens the last computer, and both clear it with `replaceState` as `boot()`
does `#servers`: a hash left behind would make the same tab tapped again later
fire no `hashchange` and do nothing. An id no longer in the list shows the
list. `#open` runs the existing
`opening(c)`, with its "Opening…" view and Retry / All servers when the
computer does not answer. `#local` does what Open on This device does
(`local_choose`, close the list), but only while This device is in the list;
otherwise it shows the list. Any computer's page can send the app to `#local`,
and `local_choose` would otherwise put back a This device the person removed.
No new Tauri command, and no new permission for a computer's page.

### The ⋯ menu (the dashboard: `public/`)

In every mode (app, browser, a computer's page), the header's buttons move
into a menu behind a ⋯ button at the right end: Servers, Update the agent,
Remote Control, Stream codec, Remote access, Notifications, Theme. Each row
shows the button's icon and a short name; a button that is hidden today
(Servers in a browser, Update when there is none) stays hidden in the menu.
The buttons keep their ids and click handlers, so `app.js`, `servers.js` and
`remote.js` keep working on them unchanged.

*The connection status stays outside the menu* (the user's choice): the dot
always shows, and "Connected" (or whatever the label says) shows beside it
when the header has room, otherwise only the dot, with the label as its
tooltip.

*Behaviour:* the Model and Effort menus' look (`.cb-menu`), not their code:
`buildDropdown` is a value picker that draws its own listbox rows and closes
on a pick, so it cannot hold the existing buttons. ⋯ is a button with
`aria-expanded`, directly followed by a `.cb-menu` container holding the
buttons (aligned to its right edge, without the rows' dot). Because the
existing "one open at a time" code closes any open `.cb-menu` and resets its
previous sibling, opening Model or Effort closes ⋯ too. A few lines of its own
open and close it on ⋯, on a click outside, and on Escape, which returns focus
to ⋯. The rows stay plain buttons, reached with Tab.

## Constraints

- Every computer's page can see the names and ids of the person's other
  computers, because the script runs inside that page. They are all the
  person's own computers, and opening one still needs the account. With an id,
  a page can also send the app to another of them, as a tap on its tab would;
  the sign-in code goes to that computer's origin, so the page learns nothing.
  Accepted.
- The app now leans on three things in the dashboard's page: `header.topbar`,
  `.topbar-actions` and the names of its colour variables. Renaming any of
  them moves the bar to the top or makes it use fixed colours. It never breaks
  the page.

## Left to the builder

- *My call:* the host name the strip shows today goes when tabs show; the
  marked tab says where you are.
- *My call:* while an update is waiting, ⋯ carries a small dot, so a new
  release is not missed now that the button is inside the menu. Not "while
  the Update button shows": on the app's own page it always shows, as a
  reinstall-on-demand button (`app.js` near `#agent-update`); the dot follows
  the running build differing from the one the app carries.
- *My call:* after a switch row (Theme, Notifications, Remote Control, Stream
  codec) the menu stays open, so the new state shows; a row that opens a
  dialog (Servers, Remote access, Update) closes it.
- How the header decides it has room for "Connected": a width breakpoint is
  enough.
- Tests: a Rust unit test for the list and the marked tab going into the
  script, which replaces `the_strip_gets_the_bundled_url_and_skips_the_dashboard`
  (it asserts the dashboard skip that goes); a `test/servers.test.mjs` case for
  `#open=` and `#local`, including the same tab tapped twice; the Rust test
  also covers this machine's computer being left out. The menu is markup, the
  dropdown's look and a few lines of open/close, checked by eye in light, dark
  and phone width.
