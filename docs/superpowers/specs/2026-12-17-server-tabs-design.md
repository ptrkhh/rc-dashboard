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
- If a computer is unreachable, the tabs remain usable so another computer
  is one tap away.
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

### Android as a remote client

A phone can open linked computers without Termux. In a relay-enabled build,
sign in under **My computers** and open a computer. Its agent runs on that
computer. Only choose **Use this device** to run an agent on the phone,
which requires F-Droid Termux.

With no local agent configured, the phone shows only linked computers in
the tab row. One computer needs no row. Two or more get tabs, even when
one is offline. The Servers list still offers **Use this device**. Opening
a remote computer or failing to reach it must never opt the phone into
local setup or bring up the Termux instructions.

**Account controls stay in the Servers list.** In a relay-enabled build,
a signed-out user sees **Sign in with Google** and **Sign in with GitHub**.
There is no separate registration form. Signed-in users see **Add a computer**, their account email and **Sign out**. Signing out clears the
account tabs immediately. **All servers** opens this same list.

### The tabs (the app: `crates/tauri-app/src/strip.js`)

`strip.js` becomes the tab bar. The app runs it after every page load in the
main window, now also on the app's own page, which it skips today (both the
`http`/`https` check in `on_page_load` and the same-origin skip go: on Linux
and macOS that page is `tauri://`). It also stops skipping dashboards, so the
`cdash-dashboard` meta's comment in `index.html` changes with it. When there
are two or more servers it shows the tabs: "This device" when it is in the
list, then the account's computers in the list's order. With one server a
dashboard gets nothing, as today. The tab on screen gets `aria-current`. Match the
computer by its page origin. On the app's own page mark This device only
while its dashboard is visible. A remote-only phone has no selected tab
on that page.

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
addresses stay out of the page. A renamed or new computer shows on the first
page load after the cached list refreshes. Outside sites get no computer
names, ids or selected tab, even if they copy the dashboard header.

*My call:* today that copy is refreshed only when the Servers list opens,
which the tabs exist to avoid. So the app also refreshes it once when it
starts, in the background, with the existing `account_refresh` (which grants
new computers too). The first page may still use the previous list while the
refresh runs. If the refresh fails, keep the cached list unless the account
service has ended the session.

**A tap.** Each tab is a link to the app's own page: `#open=<id>` for a
computer, `#local` for This device. The app's page handles it in `boot()`,
and on `hashchange` when it is already showing. `boot()` reads it before it
reopens the last computer, and both clear it with `replaceState` as `boot()`
does `#servers`: a hash left behind would make the same tab tapped again later
fire no `hashchange` and do nothing. An id no longer in the list shows the
list. `#open` runs `opening(c)`. `#local` does what Open on This device does
(`local_choose`, close the list), but only while This device is in the list;
otherwise it shows the list. Any computer's page can send the app to `#local`,
and `local_choose` would otherwise put back a This device the person removed.
No new Tauri command, and no new permission for a computer's page.

### When a computer cannot be reached

Tapping Laptop loads the app's own page and shows **Opening Laptop…**.
The previous remote dashboard has already unloaded. The app checks
`/api/health` once, with a five-second timeout. A relay reporting an offline
computer can fail immediately. The timeout applies to the check alone.
Only a 200 response lets the app save the selection, switch notifications
and navigate to Laptop. A failed check leaves those settings unchanged.

**Keep the tabs usable after failure** (the user's choice). Show the
error below the header, with no backdrop blocking the tabs. No tab is
selected while the error is showing. The dot turns red and its label reads
**Disconnected**, even if this device's own agent is healthy. For example,
on a phone used only for remote access, after a failed switch from Desktop
to Laptop, the screen looks like this.

```
 RC Dashboard                                   ●  ⋯
 [ Desktop ] [ Laptop ] [ Work PC ] [ Home server ]

                 Can't reach Laptop.
                [ Retry ] [ All servers ]
```

- Tap Work PC or Desktop to open it directly. Returning to Desktop reloads
  it. The app does not keep an earlier dashboard running in the background.
- **Retry** checks Laptop again. **All servers** opens the usual list.
  Both actions work even with just one server and no tabs.
- A listed **This device** opens the local dashboard. A remote-only phone
  stays on the error screen until the user chooses where to go.

My proposal is to keep the existing modal while the check runs, then
reuse the same dialog as an inline panel on failure. This avoids competing
connection attempts and keeps the local dashboard controls out of the way.
Use the same recovery for a tab, the Servers list and reopening the last
computer at launch. A removed id missing from the cache goes straight to
the list. A failure after the health check, such as an expired sign-in,
keeps its existing handling. Tabs show the saved list without polling every
computer for availability. The connection dot is not an online indicator
for the other tabs.

### The ⋯ menu (the dashboard: `public/`)

In every mode (app, browser, a computer's page), the header's buttons move
into a menu behind a ⋯ button at the right end: Servers, Update the agent,
Remote Control, Stream codec, Remote access, Notifications, Theme. Each row
shows the button's icon and a short name; each button keeps its
existing visibility rules. Browsers hide Servers. Only the bundled page on
Windows and Android offers Update the agent.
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
- The strip uses `header.topbar`, `.topbar-actions` and the dashboard's
  colour variables for layout. Only the bundled page needs to track
  whether the Servers dialog is open. Missing header elements trigger the
  top bar fallback. Missing colour variables use fixed colours.

## Left to the builder

- *My call:* the host name the strip shows today goes when tabs show; the
  marked tab says where you are.
- *My call:* while an update is waiting, ⋯ carries a small dot, so a new
  release is easy to spot. Windows and Android also offer reinstalls.
  Show the dot only when the running build differs from the bundled build.
- *My call:* after a switch row (Theme, Notifications, Remote Control, Stream
  codec) the menu stays open, so the new state shows; a row that opens a
  dialog (Servers, Remote access, Update) closes it.
- How the header decides it has room for "Connected": a width breakpoint is
  enough.
- Tests: a Rust unit test for the list and the marked tab going into the
  script, which replaces `the_strip_gets_the_bundled_url_and_skips_the_dashboard`
  (it asserts the dashboard skip that goes); a `test/servers.test.mjs` case for
  `#open=` and `#local`, including repeated taps, retrying and
  switching from a failed open. The Rust test also covers deduplication.
  Check the menu in light and dark themes and at phone width. Verify that
  pointer and keyboard activation both work after a failed switch.
