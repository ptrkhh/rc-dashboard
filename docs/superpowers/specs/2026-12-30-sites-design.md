# Sites: open what runs on `localhost`, from anywhere — design

Date: 2026-12-30
Status: the approach was approved by the user in conversation on 2026-12-30;
this document awaits review. Nothing is built.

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
in the apps.

| Question | Result |
|---|---|
| Does `<label>-<port>.<relay-domain>` reach the relay today? | Yes: valid certificate, and the relay's own "isn't connected" page. `<port>.<label>.<relay-domain>` fails the TLS handshake |
| JupyterLab in a frame, headers untouched | Refused: it sends `frame-ancestors 'self'` |
| JupyterLab in a frame, with the header changes below | Loads in about 1 s locally, runs a cell, saves to disk. 89 requests, 2 WebSockets, at most 6 requests at once |
| Vite in a frame | Loads, and an edited file shows without a reload |
| Where Vite listens | On `::1` only. A forwarder that tries just `127.0.0.1` gets "connection refused" |
| The site's page reads a dashboard API with the visitor's cookies | Blocked by the browser (no CORS header) |
| The site's page navigates the whole window away | Blocked by the frame's `sandbox` |
| Another address of the same domain frames a site | Blocked by `frame-ancestors` |
| Sign-in cookie set inside the frame | Kept: all addresses under the relay's domain are one site to a browser |
| JupyterLab at 390 px wide | Works, but its file panel covers most of the screen until it is closed |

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
  room. Over that, the existing "Too many connections" page.
- The log line stays as it is: label, method, status, size. No port.

### Agent: telling a site's request from the dashboard's

`account/web.rs` reads nothing from `Host` today, because it is the visitor's
text. It now picks between two routers, and grants nothing:

- `Host` is exactly `<own label>-<port>.<relay-domain>`: the site router below.
- Anything else: the dashboard router, unchanged.

This applies to the relay-facing side only. The local listener never serves a
site.

### Agent: opening a site

`POST /api/sites/open {port}` is a guarded route like every other. It answers
with a URL to load.

- Through the relay: `https://<label>-<port>.<relay-domain>/.cdash/enter?code=…`.
  The code works once, for that port, for 60 seconds, and is kept in memory.
- `/.cdash/enter` swaps the code for the cookie `__Host-cdash_site`
  (`HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`), then redirects to `/`. It
  sends `Referrer-Policy: no-referrer`. The cookie opens that port only.
- A site session belongs to the account session that opened it, and is valid
  only while that one is. Signing out, "sign out everywhere" and removing the
  computer end it.
- Opening starts from the dashboard's own page, by a POST that passes the
  existing `Origin` check. A link on some other website therefore cannot open a
  port that was not already opened.
- **A site's address without a valid cookie** answers 401 with a short page:
  "Open this from the dashboard", and a link to it.

**Ports that are refused**, in the list and when typed: the agent's own
dashboard and hook ports, every port in `cdash-browsers.json`, and any port that
answers as a browser's debugging port (`browser_ws_url` succeeds). A debugging
port hands over every login in that browser.

### Agent: passing requests on

For a request with a valid site cookie:

1. **Who may ask.** Refuse with 403 unless the request is a page load
   (`Sec-Fetch-Mode: navigate`) or comes from the site itself: when
   `Sec-Fetch-Site` is present it must be `same-origin` or `none`. Separately,
   anything but GET and HEAD, and any WebSocket upgrade that carries an
   `Origin`, must have the site's own `Origin`, the rule `origin_check` already
   applies to the dashboard. `SameSite` alone does not keep out a page on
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
     `frame-ancestors https://<label>.<relay-domain>`. Only this computer's
     dashboard can frame the site. The rest of the site's own policy stays.
   - A `Location` on `localhost`, `127.0.0.1` or `[::1]` at this port loses its
     host.
   - `Set-Cookie` loses its `Domain`, and `Clear-Site-Data` is removed: either
     could reach the cookies of the other addresses.
   - The existing `no_store` layer applies, so Cloudflare keeps nothing.
5. **Bodies are streamed** both ways, never collected. A WebSocket is a byte
   pipe after its 101, so subprotocols pass through untouched.
6. **Nothing answering** is a 503 page: "Nothing is running on port 8888. Start
   it, then reload." Not 502 or 504, which Cloudflare replaces with its own page.

Nothing about a site's traffic is logged except refusals, by category, without
paths or header text.

### Agent: the list

`GET /api/sites?name=<session>` answers `[{port, name, framed}]`. It runs when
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
- `framed` says whether the site allows being framed as it is. It matters only
  on `localhost`; see below.
- **macOS and Android** answer an empty list in this version, and typing a port
  works. shortcut: Linux only; add macOS through `lsof` when someone needs it.

### Dashboard

- **A Sites button in the chat's bar**, between Browser and Terminal. Under
  720 px it moves into the ⋯ menu, as Changes does.
- It is shown when the page was opened through the relay, or on `localhost`, a
  loopback address, or the Linux and macOS apps' own local page. Hidden
  elsewhere.
- Tapping opens the dashboard's usual menu: one row per site with its name and
  port, then **Other port…**, which asks for a number. With no sites, a line
  says "No sites running in this project" above it.

```
 my-shop · Working        [Changes] [Browser] [Sites] [Terminal]
                                              ┌──────────────────┐
                                              │ My shop     5173 │
                                              │ JupyterLab  8888 │
                                              │ Other port…      │
                                              └──────────────────┘
```

- **The view** covers the window like Browser and reuses its frame and bar:

```
┌────────────────────────────────────────────┐
│ JupyterLab · 8888             [⟳] [↗] [×]  │
├────────────────────────────────────────────┤
│              the real page                 │
└────────────────────────────────────────────┘
```

  - ⟳ opens the site again with a fresh code, so it also cures an ended
    sign-in.
  - ↗ opens the site in its own tab, with a fresh code. In the apps it goes to
    the system browser, which has none of the app's cookies.
  - × and the back button hide the view. **The page stays loaded** until the
    dashboard itself is left, one per site opened, so closing loses nothing
    and opening it again continues where it was.
- The frame has
  `sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads"`
  and may use the clipboard and full screen. It has no permission to move the
  whole window.

**On the computer itself** (`localhost`), `POST /api/sites/open` answers
`http://localhost:<port>/` and the browser loads the site directly. The agent is
not in between, so a site whose `framed` is false, Jupyter among them, opens in
its own tab instead.

### Known limits

- Pages that hardcode `http://localhost:<port>`, and a front end that calls a
  back end on a second port, break away from the computer. A development
  server's own proxy setting is the usual cure.
- `localhost` is where the agent runs. With the Docker image that is the
  container.
- A dashboard opened on `localhost` for an agent in Docker cannot reach the
  container's sites unless their ports are published.
- Logins that return to a registered `localhost` address will not come back to
  the site's relay address.
- Traffic passes Cloudflare and the relay operator, like the dashboard's.
- If the relay's domain itself is ever put on the Public Suffix List, each
  address becomes a site of its own and browsers would treat the frame's cookie
  as third-party. Today only its parent, `dpdns.org`, is listed.

## Order of work

1. **Relay:** the address form and the 128-stream share. Deployed first. An
   agent of today that receives such a request treats it as its dashboard
   without a session and sends the visitor to sign in, so nothing opens.
2. **Agent and dashboard,** in one release. Against an old relay, the frame
   shows the relay's "isn't connected" page.

## Testing

- **Relay:** the routing table with the new form, and what is close to it: port
  0, 65536, a leading zero, no digits, a second dash, upper case. 128 site
  streams held open while the dashboard still answers.
- **Agent, through the relay-facing router with a real small HTTP server:**
  no cookie, another port's cookie, a used code, an expired code, a code for
  another port, an ended account session; each refused port; a foreign or
  missing `Origin` on POST and on an upgrade; `Sec-Fetch-Site: same-site`
  without a navigation; a server on `::1` only; every header rule above, both
  ways; a large body streamed in both directions; a WebSocket with a
  subprotocol; nothing listening.
- **The list:** a server started in the project, one outside it, one that is
  not HTTP, and a debugging port.
- **Dashboard** (`test/*.test.mjs`): the menu's rows, a site name containing
  HTML, when the button shows, closing and opening again keeps the same frame.
- **By hand, before release:** Jupyter and a Vite site over the real relay, on
  an Android phone in the browser and in the app, and in a desktop app. In the
  apps, check that the frame's navigation is not caught by `on_navigation`
  (`tauri-app/src/servers.rs`), that the frame gets no app functions, and
  whether uploads and downloads work. An idle Jupyter and Vite page left for
  5 minutes: Cloudflare closes a connection that is silent for 100 seconds.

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
- A closed site keeps running in the page, at the cost of some memory.
- Browser debugging ports and the agent's own ports cannot be opened.
- The list works on Linux first; elsewhere a port is typed.
- Half of a computer's connections are the most that sites may use.

## Left to the builder

The names of modules and types, the icon, how a program's name is read, how the
HTTP client to the local site is built, and the exact wording of the pages.
