# Sites: open what runs on `localhost`, from anywhere — design

Date: 2026-12-30
Status: approved by the user on 2026-12-30 and built in the branch `feat/sites`.
Still to be checked by hand: the list "By hand, before release" under
[Testing](#testing).
Plan: `docs/superpowers/plans/2026-12-30-sites.md`

Builds on `2026-12-05-remote-access-design.md` (the relay, accounts and
sign-in). Code references are to `origin/master` at `a998af1`.

## Intent and the why

The user asked for a Notebook button beside Changes, Terminal and Browser, for
Jupyter. Then they saw the more general idea themselves: a computer already has
an address on the relay, so any website running on that computer's `localhost`
could be opened through it. Jupyter becomes one such site, as the real page
instead of a viewer we would have to write. The other use they named is website
development: looking at the site an agent is building.

**Sites** is a button in a chat that lists the websites running from that
chat's project and opens one inside the dashboard, on a phone or a laptop.

## Goals

- Open JupyterLab running on the computer, from a phone or another computer,
  and run and save a notebook in it.
- Open a development server the same way, with its live reload working.
- No setup per site: sites started from the project's folder are listed. Any
  other one opens by typing its port.
- It opens the way Browser and Terminal do: over the whole window, with a top
  bar and an ×, and the back button closes it.
- Only the signed-in owner of the computer can reach a site.

## Non-goals (this version)

- Public or shared links to a site.
- Dashboards reached some other way than the relay or `localhost`: an own
  domain, Tailscale, a LAN address. Each site needs an address of its own, and
  those entrances have no wildcard name. The button is hidden there.
- A panel beside the chat. ↗ puts the site in its own window, which covers
  working side by side on a laptop.
- A Notebook button or a notebook viewer.
- Replacing Browser. A login the *agent* needs has to happen in the agent's
  browser, so that stays a stream of it.
- Rewriting `http://localhost:3000` written inside a site's own pages. Such a
  site partly breaks (see [Known limits](#known-limits)).
- Local sites that only speak HTTPS, and anything that is not HTTP.
- Remembering typed ports.

## Anti-goals

- A site, or code inside a notebook's output, gains any power over the
  dashboard. The dashboard can type into terminals.
- Another computer's page on the same relay reaches a site.
- A site becomes readable by a stranger, through Cloudflare's cache included.
- A page that loads many files stops the dashboard itself from answering.
- Closing the view loses unsaved work in a notebook.

## What was tested first (2026-12-30, throwaway)

A small stand-in for the relay and the agent, told apart by `Host`, on
`dash.rc.localhost` and `dash-<port>.rc.localhost`, in headless Chromium with
JupyterLab 4.7.0 and Vite 8.4.6. Never over the real relay, on a real phone, or
in the apps. The rows from "Requests at once" on were added the same day, in a
review of the plan.

| Question | Result |
|---|---|
| Does `<label>-<port>.<relay-domain>` reach the relay today? | Yes: valid certificate, and the relay's own "isn't connected" page. `<port>.<label>.<relay-domain>` fails the TLS handshake |
| JupyterLab in a frame, headers untouched | Refused: it sends `frame-ancestors 'self'` |
| JupyterLab in a frame, with the header changes below | Loads in about 1 s locally, runs a cell, saves to disk. 89 requests, 2 WebSockets, at most 6 requests at once (the browser's own limit over HTTP/1.1, not the site's) |
| Vite in a frame | Loads, and an edited file shows without a reload |
| Where Vite listens | On `::1` only. A forwarder that tries just `127.0.0.1` gets "connection refused" |
| The site's page reads a dashboard API with the visitor's cookies | Blocked by the browser (no CORS header) |
| The site's page navigates the whole window away | Blocked by the frame's `sandbox` |
| Another address of the same domain frames a site | Blocked by `frame-ancestors` |
| Sign-in cookie set inside the frame | Kept: all addresses under the relay's domain are one site to a browser |
| A site changes its own address while open, then Back | Back steps through the site's own pages first, then closes the view. The page is never reloaded (Chromium 159, WebKit 27.2) |
| × after the same | `navigation.traverseTo(<entry before the view>)` closes it in one step. The site keeps its state and its place, also when opened again (Chromium, WebKit; for whole page loads see the last rows). Firefox: the test tool could not drive it |
| `8888.localhost` framed by a dashboard on `localhost`, both through one port | Chromium: works, and keeps a `SameSite=None; Secure; Partitioned` cookie; a `Lax` one is not sent. WebKit: the frame loads, but keeps no cookie over plain HTTP |
| Signing in by a background request, then framing; and doing it again while the site is loaded | Works in Chromium and WebKit with ordinary domain names. Unsaved edits stay (Chromium) |
| Trying every local port from 1024 up | 0.7 s in the development container, 21 answered |
| JupyterLab at 390 px wide | Works, but its file panel covers most of the screen until it is closed |
| Requests at once through Cloudflare | Its edge allows 256 per connection, read from the real relay's address. A page that imports 300 files had 256 under way at once (Chromium). With 128 places and the rest refused, 94 were refused and the page never ran. With the rest waiting, it ran |
| How long a file waits for a place | Simulated, 300 files of 30 KB, 256 asked at once, 128 places. At 5 Mbit/s none waits over 10 s; at 3 Mbit/s 99 do. With 60 s none is refused, also at 5 Mbit/s with files of 60 KB |
| JupyterLab's own sign-in, framed on `localhost` | Its cookies as they come: 403, "XSRF cookie does not match". Made `SameSite=None; Secure; Partitioned`: works in Chromium, in the frame and in its own tab. WebKit keeps them in neither form |
| × on a site that loads whole pages | Chromium: the page and the typed text stay. WebKit: the same, unless the site was already loaded when the chat was opened. Then it goes back to the page it was on at that time, and typed text is lost |
| Loading a framed site anew | A new frame element never asks about unsaved work. `location.replace` in the same frame does (Chromium, WebKit) |
| Clipboard | Once the dashboard may read it, every framed site reads it without a question. Without `clipboard-read`, Ctrl+V still pastes (Chromium) |
| The dashboard's service worker | Keeps the answer of `/.cdash/ping` and gives it again when the site's address cannot be reached (Chromium) |
| A popup of the site moves the dashboard's window; a page load through a site's own service worker | Blocked by the browser; still arrives as `navigate` (both Chromium and WebKit; Firefox sends `same-origin`) |
| The built feature in Firefox 159 and WebKit 27.2, through the agent's real relay-facing router, on a stand-in for the relay's domain (2026-12-31) | Opening, a WebSocket, × after a page load in the site and opening it again, ↗, and signing in again with unsaved text: all work. On `localhost` Firefox frames the site and WebKit opens it in its own tab. Service workers were off in WebKit: the test tool's build hangs on the dashboard's own, on `master` too |

Also read from the kernel's tables in the development container, without any
extra tool: 20 of 21 listening ports could be matched to a program and its
folder. Most were not websites, and several were private (browser debugging
ports, a chat program's API).

## Approaches

### How a site is addressed

1. **An address per port, `<label>-<port>.<relay-domain>` (chosen).** The
   existing certificate and wildcard name cover it. A site sits at the top of
   its address, as it expects, and the browser keeps it apart from the
   dashboard. Costs a small relay change.
2. A path on the dashboard's address, `/site/8888/…`. No relay change, but
   sites that use absolute paths break, and their code would run as the
   signed-in dashboard. Rejected for the second reason alone.
3. Streaming it, as Browser does. Exists today, and is a video: no phone
   layout, no normal typing, far more data. Stays for the agent's own browser.
4. A notebook viewer in the dashboard. Covers Jupyter only, and running cells
   means managing kernels ourselves.

### How it opens

1. **Over the whole window, inside the dashboard (chosen by the user),** as
   Browser and Terminal do, with ↗ to open it in its own tab.
2. A new tab only. Less to build, but unlike the other buttons, and in the
   phone app it leaves the app for the system browser.
3. A panel beside the chat. Left out for now.

## Design

### Addresses

`<label>-<port>.<relay-domain>`: the computer's 10-character label, a dash, and
the port in decimal without leading zeros, 1 to 65535. Labels never contain a
dash, so the two forms cannot be confused.

### Relay (`crates/relay`)

- `route()` also accepts the form above and yields the same computer. Anything
  else under the domain stays "not connected". `Host` is passed on unchanged,
  as today.
- **Sites get at most 128 of a computer's 256 streams**, so the dashboard keeps
  room. Over that, a request waits up to 60 seconds for a place, and then gets the
  existing "Too many connections" page. Refused at once, a development site with
  many files would not run: one missing file stops them all.
- **The relay's own pages, when answering for a site's address,** carry
  `Content-Security-Policy: frame-ancestors https://<label>.<relay-domain>`
  instead of `X-Frame-Options: DENY`. Otherwise "isn't connected" and "Too many
  connections" could not be read inside the dashboard.
- The log line stays as it is: label, method, status, size. No port.

### Agent: telling a site's request from the dashboard's

`account/web.rs` reads nothing from `Host` today, because it is the visitor's
text. It now picks between two routers, and grants nothing:

- `Host` is exactly `<own label>-<port>.<relay-domain>`: the site router below.
- Anything else: the dashboard router, unchanged.

The dashboard's local port does the same for `Host` `<port>.localhost`, with
whatever port follows it (Docker may publish another one), so a site opened on the computer itself
goes through the same code, Jupyter included, and through Docker's one published
port. Names under `.localhost` always mean the same machine. There:

- If the dashboard asks for no sign-in, neither does the site: whoever reaches
  one reaches the other. Every other rule below still applies. The site cookie is
  set all the same: it tells whether this browser keeps cookies there.
- The site cookie, and every cookie the site sets in an answer, is
  `SameSite=None; Secure; Partitioned`, because browsers treat `8888.localhost`
  and `localhost` as two sites. Without it Jupyter's own sign-in fails in the
  frame. "Who may ask" below still keeps other pages out.
- The framing policy and the `Origin` rule name the local addresses instead. The
  framing policy also names `http://tauri.localhost`, the own page of the Windows
  and Android apps.

**The macOS and Linux apps get a site at a port of its own,**
`http://localhost:<free port>/`. Their own page is `tauri://localhost`, and WebKit
keeps no cookie for `8888.localhost` in a frame of it that the site's script can
read, which Jupyter needs. Only their page asks for it (`own_port` in
`POST /api/sites/open`), and only a dashboard that asks for no sign-in gives one.
The port listens on `127.0.0.1`, opens with the first request for that site, and
closes with the agent. It takes no other `Host` than its own, so another website
cannot reach it by a name that points here. `SameSite`, `Secure` and `Partitioned`
are taken off the site's cookies, because WebKit drops those over plain HTTP.

### Agent: opening a site

`POST /api/sites/open {port}` is a guarded route like every other. It answers
with a URL to load.

- Through the relay: `https://<label>-<port>.<relay-domain>/.cdash/enter?code=…`.
  The code works once, for that port, for 60 seconds, and is kept in memory.
- `/.cdash/enter` swaps the code for the cookie `__Host-cdash_site`
  (`HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`), then redirects to `/`, or
  answers 204 when the request is not a page load. The dashboard uses the second
  form before it frames a site, so no code gets into the history, and asks
  `/.cdash/ping` whether the cookie was kept. It sends
  `Referrer-Policy: no-referrer`. The cookie opens that port only. The code is
  the proof here, so the rules under "Who may ask" do not apply to this path.
- A site session belongs to the account session that opened it, and is valid
  only while that one is. Signing out, "sign out everywhere" and removing the
  computer end it.
- **Ending it also cuts what is still open.** Checking the cookie per request is
  not enough: a Jupyter tab opened with ↗ would keep running code after signing
  out. Every site WebSocket and streamed answer checks its session again every
  10 seconds and closes when it has ended.
- Opening starts from the dashboard's own page, by a POST that passes the
  existing `Origin` check. A link on some other website therefore cannot open a
  port that was not already opened. Where the dashboard asks for no sign-in it
  can, just as it can already link to `http://localhost:<port>/` itself.
- **A site's address without a valid cookie** answers 401 with a short page:
  "Open this from the dashboard", and a link to it that opens in a new tab,
  because the dashboard cannot be framed. It is the same for every port, so a
  stranger does not learn which ones are refused.
  What is no page load gets the same page as a 503: JupyterLab takes any other
  status for a dead kernel, and every restart of the agent ends these sessions.

**Ports that are refused**, in the list and when typed: the agent's own
dashboard and hook ports, every port in `cdash-browsers.json`, and any port that
answers as a browser's debugging port. A debugging port hands over every login
in that browser. The first two are checked on every request that needs no
sign-in or has a valid one. The debugging-port
check runs on opening and again on every page load, within the 300 ms of
`PROBE_DEADLINE`, because a browser may start on a port that was opened earlier.
It asks the same address the request will go to: today's `browser_ws_url` asks
`127.0.0.1` only, and must learn `[::1]`.

### Agent: passing requests on

For a request with a valid site cookie:

1. **Who may ask.** Refuse with 403 unless the request is a page load
   (`Sec-Fetch-Mode: navigate`) or comes from the site itself: when
   `Sec-Fetch-Site` is present it must be `same-origin` or `none`. Separately,
   anything but GET and HEAD, and any WebSocket upgrade that carries an
   `Origin`, must have the site's own `Origin`, the rule `origin_check` already
   applies to the dashboard. Except for upgrades, `Sec-Fetch-Site: same-origin`
   counts as well: a site that sends `Referrer-Policy: no-referrer` posts its
   own forms with `Origin: null`. `SameSite` alone does not keep out a page on
   another computer's address.
2. **Where to.** `127.0.0.1:<port>`, and `[::1]:<port>` if that is refused.
   Never another host, whatever the request says.
3. **Request headers.** `Host` becomes `localhost:<port>`, and the site's own
   address in `Origin` and `Referer` becomes `http://localhost:<port>`: servers
   such as Jupyter and Vite check these. The `__Host-cdash_*` cookies and the
   `Cf-*` and `X-Forwarded-*` headers are removed.
4. **Answer headers.**
   - `X-Frame-Options` is removed, `frame-ancestors` is taken out of every
     `Content-Security-Policy`, and one policy is added:
     `frame-ancestors 'self' https://<label>.<relay-domain>`. Only this
     computer's dashboard can frame the site, and the site its own pages. The
     rest of the site's own policy stays.
   - A `Location` on `localhost`, `127.0.0.1` or `[::1]` at this port loses its
     host.
   - `Set-Cookie` loses its `Domain`, and `Clear-Site-Data` is removed: either
     could reach the cookies of the other addresses.
   - `CDN-Cache-Control`, `Cloudflare-CDN-Cache-Control` and `Surrogate-Control`
     are removed: Cloudflare obeys them before `Cache-Control`. An answer with
     `no-cache` and neither `private` nor `no-store` also gets `private`, because
     Cloudflare keeps a copy of a plain `no-cache` one. The existing `no_store`
     layer does the rest, so Cloudflare keeps nothing.
5. **Bodies are streamed** both ways, never collected. A WebSocket is a byte
   pipe after its 101, so subprotocols pass through untouched. One body gets a line
   in front: a service worker's script (`Service-Worker: script`). An offline-ready
   site's worker answers every page load from its own store, `/.cdash/enter` too, so
   the code never arrived and the site stayed at 503. The line runs first, hands the
   code in itself and goes on to `/`. Where the site uses navigation preload, the
   browser has sent that page load already: the line takes its answer, because a
   second one would find the code used. Where the worker's own Content-Security-Policy
   forbids it to connect, the line sends the browser to the same link with a `&` at
   its end and leaves that one alone.
6. **Nothing answering** is a 503 page: "No website answers on port 8888. Start
   it, then reload." Not 502 or 504, which Cloudflare replaces with its own page.

Nothing about a site's traffic is logged except refusals, by category, without
paths or header text.

### Agent: the list

`GET /api/sites?name=<session>` answers `{scope, sites: [{port, name}]}`, with
`scope` `project` or `device` (Android). It runs when
the button is tapped, not on the dashboard's regular polling.

- The folder is the session's, found the way `get_browser` finds it.
- **Linux** (WSL and Docker included): the listening sockets in
  `/proc/net/tcp` and `tcp6`, matched to processes through `/proc/<pid>/fd`,
  kept when the process's folder is the session's folder or inside it.
- Each port left is asked for `/` once, all at the same time, within a second.
  It is a site if it answers with HTML, a redirect, 401 or 403. Refused ports
  are dropped before asking.
- `name` is the page's title, else the program's name. It comes from the site,
  so the dashboard shows it as text only.
- **macOS:** the same match through `lsof`, which comes with the system. The
  repository's macOS build machine can run its test.
- **Android** hides from an app which program owns a port. There the agent tries
  every local port from 1024 up and lists every site it finds, not only this
  project's; the menu says "Sites on this device". Typing a port works too.

### Dashboard

- **A Sites button in the chat's bar**, between Browser and Terminal. Under
  720 px it moves into the ⋯ menu, as Changes does.
- It is shown when the page was opened through the relay, on `localhost` or a
  loopback address, or as the apps' own local page. Hidden elsewhere.
- Tapping opens the dashboard's usual menu: one row per site with its name and
  port, then **Other port…**, which asks for a number. With no sites, a line
  says "No sites running in this project" above it.
- **A site that is still loaded** comes first in that menu, also when it no
  longer runs, with **Close** at the end of its row. Close first sends the frame
  to an empty page, so a site that asks about unsaved work can still ask, and
  then removes it. It closes the page only: Jupyter itself keeps running.

```
 my-shop · Working        [Changes] [Browser] [Sites] [Terminal]
                                 ┌──────────────────────────┐
                                 │ JupyterLab  8888   Close │
                                 │ My shop     5173         │
                                 │ Other port…              │
                                 └──────────────────────────┘
```

- **The view** covers the window like Browser and reuses its frame and bar. It
  shows at once, with "Opening…" until the site is there:

```
┌────────────────────────────────────────────┐
│ JupyterLab · 8888         [←] [⟳] [↗] [×]  │
├────────────────────────────────────────────┤
│              the real page                 │
└────────────────────────────────────────────┘
```

  - ← goes back a page in the site, as in Browser's bar.
  - ⟳ opens the site again from its first page, with a fresh code, so it also
    cures an ended sign-in. The dashboard cannot see which page a site is on. It
    loads in the same frame, so a site that asks about unsaved work can ask.
  - ↗ opens the site in its own tab, with a fresh code. In the apps it goes to
    the system browser, which has none of the app's cookies.
  - **× hides the view at once.** A site's own page changes land in the
    window's history, so × cannot be `history.back()` as it is for Browser. It
    goes to the entry before the view with `navigation.traverseTo`. Where a
    browser lacks that, × falls back to `history.back()`. Every other place that
    steps back out of what lies on top (`home/home.js`) must leave the same way.
  - **Back steps through the site's own pages first,** then hides the view, as
    in any browser.
  - **The page stays loaded** until the dashboard itself is left, one per site
    opened, so closing loses nothing and opening it again continues where it
    was. Safari has an exception (see [Known limits](#known-limits)).
- **When the sign-in ends while a site is loaded,** which every restart of the
  agent causes, the dashboard must not reload by itself as `sessionLost` does
  today: that would throw away unsaved edits. It says "You're signed out.
  Reloading loses unsaved work in <site>." with **Sign in again**. In a browser
  that opens the dashboard in a new tab, which signs in for both. Once this
  page's requests succeed again, it gets a new code for each loaded site and
  fetches `/.cdash/enter` in the background, so the site carries on without a
  reload. In the apps, **Sign in again** reloads, after that warning.
- The frame has
  `sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads"`
  and may write to the clipboard and go full screen. It has no permission to move
  the whole window, nor to read the clipboard from a script: the browser would ask
  in the dashboard's name, and one yes would count for every site. Pasting by hand
  works without it.
- The dashboard's service worker leaves `/.cdash/` alone, as it does `/api/`.

**On the computer itself** (`localhost`), `POST /api/sites/open` answers an
address under `http://<port>.localhost:<dashboard port>/`, and the site opens
inside the dashboard as it does everywhere else. Where that cannot work, it
opens `http://localhost:<port>/` in a new tab: a browser that does not know names
under `.localhost` (older Safari), or one that keeps no cookie there (Safari). The
page finds out by one small request before it frames anything. That request has
3 seconds here. Through the relay it has no limit of its own, because it may wait
for a place like any other.

**In the apps:**

- Both kinds of page frame sites like the web does: the app's own local page, and a
  computer opened through the account. The own page may call every app function. On
  Windows and Android, Tauri goes by the origin that asks, so a framed site is
  refused them all. On macOS and Linux a frame never gets Tauri's invoke key,
  without which nothing is answered.
- The own page also sends `frame-ancestors 'none'`: otherwise a site could load it
  inside itself and have the user press its buttons unseen. WebKit does not obey
  that for `tauri://` (seen in WebKitGTK 2.54), but the page has no invoke key
  there either, so its buttons do nothing.
- The Linux app accepts third-party cookies. To WebKitGTK a site in a frame of
  `tauri://localhost` is another party, and it would drop every cookie that comes
  in an answer.
- A site that cannot be framed opens in the system browser. An app has no tabs.
- An app from before sites does not say its platform to a computer's page, and
  sites open in the system browser there.
- A site's links that open a new tab do nothing in the apps. ↗ opens the site in
  the browser, where they work.
- On macOS and Linux the app also sees where a frame goes. A site that loads the
  relay's own address in its frame moves the whole window to the server list, or to
  one of the user's computers. Tauri does not say which frame asks.

Checked on Windows on 2027-01-01, on the app's own page (WebView2, a release build
against an agent in WSL): JupyterLab signs in, runs a cell and keeps its page after
×. A hostile site held Tauri's invoke key, which Windows gives to every frame, and
was still refused all it asked for: through `invoke`, a request of its own with a
forged `Origin`, and raw messages. It could not move the window, nor load the app's
page inside itself. Still to do: a computer opened through the account, once the
relay knows the sites' addresses.

Checked on Android on 2027-01-01, in the app built from this branch (WebView 159) on
its own page: a site opens over the window, keeps its cookies and its page after ×,
and has its WebSocket. A hostile site held the invoke key. What it asked for, through
`invoke` and as a raw message with a forged `Origin`, did not run, and the same call
from the app's page did. It could not move the window, open a tab, nor load the app's
page inside itself.

Checked for Linux on 2027-01-01 in WebKitGTK 2.54 in a window set up as the app's is,
not in the app: the site keeps its cookies at a port of its own once third-party
cookies are accepted, and none that comes in an answer before. Not checked on macOS:
if WebKit drops the cookies there, `/.cdash/ping` says so and the site opens in the
system browser.

### Known limits

- Pages that hardcode `http://localhost:<port>`, and a front end that calls a
  back end on a second port, break away from the computer. A development
  server's own proxy setting is the usual cure.
- `localhost` is where the agent runs. With the Docker image that is the
  container.
- In Safari, × can take a site that loads whole pages back to the page it was on
  when the chat was opened, and lose what was typed since. It happens when the
  site was already loaded at that time. A site that only changes its own
  address, as JupyterLab does once signed in, keeps its page and the typed
  text.
- A site can load a page or change its address by itself while its view is closed,
  as a development server does after a change. Opened again, × then takes it back
  there, and what was typed on a page loaded since is lost. A site that only
  changes its own address, as JupyterLab does once signed in, keeps the typed text
  but goes back to the earlier address (Chromium 159).
- The browser keeps 50 steps. After more than that inside a site, × still closes
  the view, but Back then turns the closed site's pages, unseen. The chat's own ×
  works.
- After × and opening the same site again, Back and ← no longer turn the site's own
  pages (seen in Chromium 159). Each page visited since then takes one press that
  changes nothing; then the view closes. The page and the typed text stay. The
  browser records a new step without the frame that was already there, and × must
  step back in the history, or the chat's own Back would lead into the site.
- On `localhost`, a cookie that a site sets from a script is not kept inside the
  dashboard. ↗ opens the site where it is.
- On `localhost`, Chromium sends no cookie from a shared worker inside the
  dashboard. Vite waits for its server with one, so after a lost connection its
  page does not reload itself: ⟳ does, and ↗ is not affected. Through the relay,
  where both addresses are one site to the browser, it should work (tried with a
  stand-in server only).
- A site's script can set cookies for the relay's whole domain. The dashboard
  reads past them, but many large ones could make a browser's requests too big,
  for every computer on that relay, until its cookies are cleared.
- A page that a site puts into a sandboxed frame of its own, as JupyterLab does
  for HTML files, may miss its pictures, because the browser calls those requests
  cross-site.
- A service worker that is a module and adds its listener in a file it imports runs
  before the line that keeps it away from `/.cdash/enter`. If it also answers every page
  load, ↗ and the apps cannot sign in to that site again until its data is cleared.
  The same goes for a worker whose script the site sends compressed even when asked
  not to: nothing can go in front of that.
- Logins that return to a registered `localhost` address will not come back to
  the site's relay address.
- Traffic passes Cloudflare and the relay operator, like the dashboard's.
- If the relay's domain itself is ever put on the Public Suffix List, each
  address becomes a site of its own and browsers would treat the frame's cookie
  as third-party. Today only its parent, `dpdns.org`, is listed.

## Order of work

1. **Relay:** the address form, the 128-stream share and its framable pages.
   Deployed before the next step is released. An agent of today that receives
   such a request treats it as its dashboard without a session and sends the
   visitor to sign in, so nothing opens. A new agent behind an old relay says
   that the site could not be opened.
2. **Agent and dashboard,** in one release.
3. **The apps.** The check for each platform: is the frame's navigation caught by
   `on_navigation` (`tauri-app/src/servers.rs`), and can the framed page call an
   app function?

## Testing

- **Relay:** the routing table with the new form, and what is close to it: port
  0, 65536, a leading zero, no digits, a second dash, upper case. All of the
  sites' places held while the dashboard still answers, and a request that waits
  for one and gets it.
- **Agent, through the relay-facing router with a real small HTTP server:**
  no cookie, another port's cookie, a used code, an expired code, a code for
  another port, an ended account session; each refused port; a foreign or
  missing `Origin` on POST and on an upgrade; `Sec-Fetch-Site: same-site`
  without a navigation; a server on `::1` only; every header rule above, both
  ways; a site framing its own page; a form post with `Origin: null`; a large
  body streamed in both directions; a WebSocket with a subprotocol; signing out
  with a WebSocket open; the same through `<port>.localhost` on the local port,
  with and without a sign-in, a site's own cookies included; a debugging port on `::1`, and one that starts on a port
  opened earlier; nothing listening.
- **The list:** a server started in the project, one outside it, one that is
  not HTTP, and a debugging port.
- **Dashboard** (`test/*.test.mjs`): the menu's rows, a site name containing
  HTML, when the button shows, closing and opening again keeps the same frame,
  Close removes it unless the user stays,
  and a 401 with a site loaded does not reload.
- **By hand, before release:** Jupyter and a Vite site over the real relay, on
  an Android phone in the browser and in the app, and in a desktop app, uploads
  and downloads included. Back and × in Firefox, and a site
  on `localhost` there. A development site with more than
  300 files. An unsaved notebook across an
  agent restart. An idle Jupyter and Vite page left for 5 minutes: Cloudflare
  closes a connection that is silent for 100 seconds.

## Decided by the user

- Any `localhost` site, not a Notebook tab. Jupyter first, and website
  development.
- Browser stays for logins the agent needs.
- It opens over the whole window like Browser and Terminal, with ↗ for its own
  tab. No side-by-side panel for now.

## Calls made here, for the user to check

- Private to the account, no public links (said in conversation, not objected
  to).
- Sites goes into the ⋯ menu on a phone.
- × keeps the site loaded; **Close** in the Sites menu ends it for real.
- Back goes through the site's own pages before it closes the view; × closes it
  at once.
- After an agent restart the dashboard asks before reloading if a site is open.
- On an app's own local page, sites open in the system browser. Changed by the
  user on 2027-01-01: over the window, as on the web.
- Signing out cuts open sites within 10 seconds.
- Browser debugging ports and the agent's own ports cannot be opened.
- On Android the list shows every site on the device, not only the project's.
- Half of a computer's connections are the most that sites may use. More wait.
- A site cannot read the clipboard from a script. Pasting by hand works.
- In Safari, × can lose typed text in a site that loads whole pages (see
  [Known limits](#known-limits)).

## Left to the builder

The names of modules and types, the icon, how a program's name is read, how the
HTTP client to the local site is built, and the exact wording of the pages.
