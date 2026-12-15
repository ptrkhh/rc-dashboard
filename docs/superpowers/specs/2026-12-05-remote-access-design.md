# Remote access: accounts, a relay behind Cloudflare, and servers in the apps — design

Date: 2026-12-05, revised 2026-12-06
Status: approved by the user on 2026-12-05 with a sealed relay. On 2026-12-06
the user chose an open relay behind Cloudflare instead (see
[Approaches](#approaches)); this revision awaits review. Part 1 plan:
`docs/superpowers/plans/2026-12-05-remote-access-part1-relay-accounts.md`

Replaces two earlier documents:

- `2026-11-24-relay-design.md` (branch `feat/relay`, PR #69, built but never
  deployed). Its relay kept the names and checked logins itself. This design
  moves accounts to an account service and sign-in checks to each computer,
  so PR #69 is not merged; see [What happens to PR #69](#what-happens-to-pr-69).
- `2026-11-24-remote-servers-design.md` (an unapproved draft, nothing built).
  Its content is carried into Parts 2 and 3 below.

`<relay-domain>` stands for a domain name that has not been chosen yet.

## Intent

Someone installs the agent on a computer and wants its dashboard on their
phone or another computer. Today that needs a domain, Tailscale, or being on
the same network. The user wants it to work for people who have none of those:
**sign in once, see your computers, tap one.**

People who already run their own entrance, such as Cloudflare Access in front
of a self-hosted Docker server, must still be able to use it, from the apps too.

So an app can reach an agent in three ways, and a fresh install of the app
offers exactly these three:

1. **On this device** — install the agent locally. This exists today (the
   copy-paste Termux / WSL script).
2. **Through your account** — sign in and pick one of your computers. Traffic
   goes through a central relay. New.
3. **Directly, at an address you type (advanced)** — your own server, behind
   whatever login you put in front of it. New.

After the first one works, the user can add more of any kind.

## Goals

- Sign in with an existing identity (Google or GitHub), see a list of your
  computers, tap one, land on its dashboard: the same page as
  `http://localhost:23274/` on that machine. **No second password.**
- It works from any browser, with no app installed.
- A computer needs only outgoing connections. No domain, open port or router
  setup.
- A computer with no screen or browser can be added to an account.
- The relay keeps no secret that opens a computer: no host secret, no
  session, no privileged key to the account service. (It and Cloudflare do
  see the traffic; see [Trust](#trust).)
- A computer's name is a label inside one account. Two people can both have a
  "cdash-asus".
- The apps offer the three choices above on first run, and a server list
  afterwards.
- A direct server works behind any login page that can run inside an app
  window. The user signs in by hand, the way a phone handles a hotel Wi-Fi page.
- Terminal, chat, remote browser and chat images work on a remote dashboard
  exactly as on the local one.

## Non-goals (this version)

- **Running your own relay.** Dropped for now by the user. The relay address
  and the account service address are configuration values, so it is not
  ruled out later.
- Sharing a computer with another account, or teams.
- Protection against whoever operates the account service, the relay or the
  Cloudflare account in front of it. See [Trust](#trust).
- Hiding anything from the relay or Cloudflare: they see the traffic.
- Readable or chosen addresses. Addresses are random.
- Alerts from every server at once. Notifications follow the server being
  viewed (carried over from the remote-servers draft).
- Sign-in by email code. It needs a mail-sending service. *My call:* Google
  and GitHub first: each is a switch in the account service plus an OAuth
  client made once, and neither needs a mail service.
- Direct servers whose login refuses to run inside an app window (Google
  sign-in does, and passkeys often fail there). The app offers "Open in
  browser" for those.
- Direct servers with self-signed or private-authority certificates.
- iOS (no iOS build exists).

## Anti-goals

- **The relay must never hold anything that opens a computer by itself.** No
  host secret, no privileged key to the account service, no store of
  sessions. A copy of its disk or configuration opens nothing.
- **A request must reach only the computer its address names.** The relay
  routes each request by its own `Host`, on a stream of its own, even when
  Cloudflare sends requests for many addresses over one connection. A
  request sent to the wrong computer is refused there, but its cookie has
  then reached that computer's owner.
- **A proof of sign-in must open one computer only.** A computer that has
  been broken into must not be able to use what it receives to enter the
  owner's other computers.
- **Account sign-in never happens inside an app's own window.** It happens in
  the system browser. Google refuses embedded windows, and an embedded window
  hides the real address from the user.
- **An app must never grant app functions to `*.<relay-domain>` as a
  pattern.** Other people's computers live under that domain. Only the exact
  addresses of this account's computers and of saved servers get a grant.
- **A page that is not a saved server or one of the account's computers must
  never reach an app function.** That covers every login page.
- **An app never stores a password for a direct server.** Those logins live
  where a browser keeps them, in the webview's cookie store.
- **A direct server that works in a plain browser must need no change.**
- **Nothing in these flows may require restarting the agent.** Linking and
  unlinking happen while it runs.

## Trust

Stated plainly, because the relay is open:

- **The relay and Cloudflare see everything that passes**: every page, every
  keystroke typed into a terminal, the remote browser's video, and every
  session cookie and sign-in code on its way. Cloudflare ends the encryption
  at its edge; the relay receives plain HTTP.
- **Whoever controls the relay, the Cloudflare account in front of it, or
  Cloudflare itself** can therefore take over, while in control, every
  computer of any owner who uses the relay meanwhile. Opening a computer
  hands over that computer's session cookie. The "My computers" page is
  served by the relay, so a changed page can take the owner's account
  sign-in and open all of their computers. This leaves no record, and
  sessions taken this way outlast the break-in until "Sign out everywhere".
- **The relay on its own holds nothing that opens a computer.** It keeps no
  file, no host secret and no session, and its key to the account service
  is the public one. A stolen copy of its disk or configuration opens
  nothing; only someone in control while it runs can do harm.
- **Whoever administers the account service** can make it vouch for any
  sign-in, and so can enter any linked computer. This is the cost of "no
  second password".
- **Local access** to a computer's dashboard is unchanged.
- The user trusts Cloudflare (decided 2026-12-06). Later, for people who do
  not want to trust the account operator: an optional extra passphrase per
  computer (see [Later](#later)). It would not help against the relay, which
  sees a passphrase as it is typed.

## What exists today

- **The agent** (`crates/agent`) serves the dashboard on port 23274
  (`CDASH_BIND` picks the interface). `CDASH_AUTH` picks a chain of guards
  (`auth/config.rs` `GuardKind`: none, bearer, Cloudflare Access, trusted
  proxy, password).
- **The guard chain is an argument of `router(...)`** (`http/serve.rs:296`),
  not global state. A second router with a different chain can be built
  beside the first.
- **Password sessions** live in memory only and last 12 hours
  (`auth/session.rs`, `SESSION_TTL`; `mint_with_expiry` takes another
  lifetime). The cookie is `__Host-cdash_sid` with `SameSite=Lax`
  (`auth/cookie.rs`). Without a session a page load is redirected to
  `/login` and `/api/*` gets 401 (`auth/layer.rs:87`).
- **`/api/health` answers without a login** (`UNAUTH_PATHS`,
  `http/serve.rs:289`).
- **`POST /api/logout` exists** (`http/serve.rs:62`), but nothing in
  `public/` calls it. The dashboard has no sign-out control.
- **The agent built into the Linux and macOS apps uses the same `~/.claude`**
  as a standalone agent, on a port of its own
  (`crates/tauri-app/src/lib.rs:51`). Both can run on one machine.
- **Only the three WebSocket upgrades check `Origin`** (`origin_allowed`,
  `collect/term.rs:27`, called from `http/routes.rs`). Ordinary requests do
  not.
- **State** lives in `Config.claude_dir` (`CLAUDE_DIR`, default `~/.claude`).
  Private files are written with `write_atomic_private` (mode 0600,
  `collect/fsio.rs:47`), as `cdash-push.json` is.
- **Encryption code already in the build:** `reqwest` 0.13 with `rustls`,
  which brings in `aws-lc-rs`, for both release targets (x86_64 and aarch64
  Linux musl, `scripts/release.sh:34`). `ring` signs push notifications
  with a P-256 key (`Vapid`, `chat/push.rs`).
- **The dashboard already runs behind a Cloudflare Tunnel**, WebSockets
  included: `docker-compose.yml` pairs the agent with a `cloudflared`
  container. `origin_allowed` passes there without `CDASH_PUBLIC_URL`, so
  `cloudflared` must hand the agent the visitor's own `Host`.
- **Sub-commands:** `crates/agent/src/main.rs` knows only `set-password`. A
  comment there says it deliberately writes no file, because the agent also
  serves file-listing and log endpoints.
- **The apps** (`crates/tauri-app`): Android and Windows are thin clients of
  an agent in Termux / WSL; Linux and macOS run the agent in-process. When a
  thin client cannot reach its local agent, `public/index.html` shows the
  "Can't reach the agent" dialog (`<dialog id="setup">`, opened by
  `showSetup` from the poll failure at `public/app.js:1750`) with the install
  script. This is choice 1 and it stays as it is.
- **The app has no plugin for links that open the app, and none for
  single-instance.** Its plugins are store, opener, notification and
  `cdash-watch`.
- **Profiles, half built:** `profile_save`, `profiles_list`, `profile_delete`,
  `profile_activate` over `profiles.json` in `crates/tauri-app/src/lib.rs`.
  No screen uses them.
- **How the bundled page talks to the agent:** API calls go through the
  `api_request` command (Rust `reqwest`); WebSockets and chat images go
  straight from the page, using `agent_base`.
- **Notifications run outside the page:** `crates/tauri-app/src/notify.rs` on
  desktop, `WatchService.kt` on Android. Both follow one server.
- **`public/app.js` branches on `isTauri`** for transport, the setup dialog,
  the update button, notifications, `open_external`, and skipping the service
  worker.
- **PR #69** (not merged): `crates/relay`, `crates/relay-proto`, agent
  `relay/` module, a "Remote access" dialog, `POST/GET /api/relay`.

## Constraints

### Kept from the sealed-relay work

- **`tokio-yamux` 0.3 carries the streams** over one outgoing connection, as
  in PR #69 (relay side `Session::new_client` opens streams, host side
  `Session::new_server` accepts them). The throwaway test of 2026-12-05 ran
  it through a relay.

### Cloudflare (from its documentation as remembered; checked at deployment)

- **Universal SSL covers the zone's own name and one level below it**
  (`<relay-domain>` and `*.<relay-domain>`), at no cost. So `<relay-domain>`
  must be a zone of its own, not a name inside another zone: addresses two
  levels down would need a paid certificate.
- **A tunnel can send a wildcard name** (`*.<relay-domain>`) to one service;
  the wildcard DNS record may have to be added by hand. Fallback: a locally
  managed tunnel whose ingress rules name `*.<relay-domain>`.
- **Cloudflare closes a connection that carries nothing for 100 seconds.**
  The tunnel sends a keep-alive at least every 20 seconds.
- **`cloudflared` reuses its connections to the service across names.** One
  connection from `cloudflared` to the relay can carry a request for one
  computer and then one for another.
- **`cloudflared` passes the visitor's `Host` through** (see "already runs
  behind a Cloudflare Tunnel" above).
- **Cloudflare restarts its edge from time to time**, which drops long-lived
  connections. The tunnel redials.
- **Cloudflare's bot checks may stop a client that does not look like a
  browser.** The agent's tunnel sends a `User-Agent`, and Bot Fight Mode
  stays off in the relay's zone.
- **Cloudflare caches by file extension, for everyone** (its "Default cache
  behavior" page, read 2026-12-06). An answer to a path ending in `.js`,
  `.css`, `.png` and the like that has no `Cache-Control` is kept at the
  edge and served to every visitor whatever their cookies: 200 for two
  hours, 302 for 20 minutes, 404 for 3. `private`, `no-store`, `no-cache`,
  `max-age=0` or a `Set-Cookie` stop it. Left alone, a stranger asking for
  `https://<address>/app.js` would get the sign-in redirect cached, and the
  owner's dashboard would fail to load for 20 minutes, again and again.

### Checked against published rules

- **An address is not a secret.** It shows up in links, browser history and
  logs. It must not carry a name.
- **Google refuses sign-in inside embedded app windows.**
- **Browsers treat every address under `<relay-domain>` as one "site"** until
  the domain is on the Public Suffix List. Four things follow. `SameSite`
  cookies do not protect one computer from a page served by another
  computer, so the agent must check `Origin` itself. A page on one address
  can show another address in a frame, signed in, and steer clicks and
  keystrokes into it, so nothing under the domain may be framed. A page on
  one address can set a cookie for the whole domain, so only cookies with
  the `__Host-` prefix can be trusted, and the "My computers" page must keep
  its sign-in in per-origin storage, never in a cookie. And such a page can
  pile cookies on the domain until that browser's requests to every address
  under it are refused, until the user clears them; accepted until the
  domain is on the list.
- **The self-hosted Docker server's Cloudflare Access login offers only an emailed
  code** (page fetched 2026-12-05). That works inside an app window.

### Checked on a real Supabase project, 2026-12-13

A new free project, with the migration applied and a throwaway probe
(since removed). Signed in with GitHub.

- **Headers:** a function call works with `apikey: <publishable key>`
  alone, as `anon`. Adding `Authorization: Bearer <publishable key>` gives
  the same answer. Signed-in calls send `apikey` plus
  `Authorization: Bearer <access token>`. Keys are the `sb_publishable_`
  kind; Supabase retires the old JWT keys in early 2027.
- **Default privileges:** `anon` can read new tables and run new functions
  in `public`, as the PGlite stub assumes. That is why the migration revokes
  on every object.
- **Tokens:** `auth.jwt()` sees `session_id` and a numeric `iat`, and
  `session_id` equals the `auth.sessions` row id as text.
- **Signed-in-only functions:** an anonymous call gets 401 (`42501`).
- **CORS:** `/auth/v1/settings` answers a preflight from another origin
  carrying `apikey` with `Access-Control-Allow-Origin: *`.
- **`sign_out_everywhere`** reads `auth.sessions`, and a computer's next
  `check_in` lists the ended sign-in.
- The PKCE return carried `?code=`.

### Checked on the first deployment, 2026-12-13

A free Cloudflare zone, a dashboard-managed tunnel, the relay stack and one
agent in a container.

- **Wildcard:** the dashboard took `*.<relay-domain>` as a public hostname, so
  the fallback was not needed.
- **Error pages:** Cloudflare put its own "error code: 502" in place of the
  relay's 502 page. Its documentation says its error pages leave 500, 501,
  503 and 505 alone, so "not connected" is a 503.
- **Added scripts:** on a free zone Cloudflare adds its Web Analytics script
  to every HTML page (on by default since October 2025), and Email
  Obfuscation rewrites pages. `docs/relay.md` turns both off.
- **A zone added through the API** stayed "initializing" until the
  dashboard's own setup steps (plan, then "I updated my nameservers") were
  done.
- **DNS filters:** a home router's filter answered NXDOMAIN for the whole free
  suffix the domain sits under, while public resolvers answered.
- **Opening a computer** worked end to end: the page, the address, `/open`,
  then the computer's own dashboard.
- **Left alone for an hour,** the computer answered every check, one every
  5 minutes. A drop and redial between two checks would not show.
- **Google sign-in** worked with the consent screen in Testing, for a listed
  test user. Opening it to anyone needs a home page and a privacy policy
  link on the consent screen, so the relay serves `/privacy`. With no logo
  and only the basic scopes, publishing needed no verification.

### From the Tauri 2.12.5 source (carried from the remote-servers draft)

- A remote page is refused every app command unless a capability grants it.
  Capabilities can be added at runtime (`Manager::add_capability`,
  `CapabilityBuilder::remote(url)`), but not removed until restart.
- Granting app commands needs an app ACL manifest (`tauri_build`
  `AppManifest`). Once it exists, local pages need a capability for every
  app command too. *The builder confirms this mechanism first.*
- Adding a capability Tauri cannot parse **panics**. Validate each origin
  with Tauri's own parser when it is stored, and skip (and log) bad stored
  ones at startup.
- The app can read a server's cookies, HTTP-only ones included
  (`Webview::cookies_for_url`; on Windows only from an async task or another
  thread, or it deadlocks; on Android
  `CookieManager.getInstance().getCookie(url)`).
- Navigation can be watched (`on_navigation`), and a script can be injected
  into every page (initialization scripts).
- There is no common "page failed to load" signal across the four webviews.
- The app's own `reqwest` has no HTTPS on Windows and Android
  (`default-features = false, features = ["json"]`). Enable `rustls` with the
  bundled public roots. *My call:* public roots, not the OS store.
- The bundled page's own URL is not public API. Read the main window's
  `url()` during setup, before any navigation, and keep it.

## Approaches

### How traffic gets to a computer

**1. Open relay behind Cloudflare — chosen (2026-12-06).** Cloudflare ends
the encryption with its own certificate for `<relay-domain>` and
`*.<relay-domain>` and passes each request through a Cloudflare Tunnel to
the relay, which hands it to the computer its address names. Each computer
still checks sign-ins with the account service itself. For: no certificate
per computer, so none of Let's Encrypt's limits; the relay needs no public
address or open port, so it runs on the operator's own machine; Cloudflare
absorbs attacks. Against: the relay and Cloudflare see everything, and
someone in control of either can open the computers of every owner who
uses the relay meanwhile, with no trace (see [Trust](#trust)); every byte
crosses the operator's home connection in and out.

**2. Sealed relay — chosen on 2026-12-05, then set aside.** Each computer
holds its own certificate; the relay forwards sealed traffic by address and
cannot read it (Home Assistant's remote access and Tailscale Funnel work
this way). A throwaway test proved the certificate route. Set aside on
2026-12-06: the user trusts Cloudflare and wants the relay on their own
machine behind a Cloudflare Tunnel, while a sealed relay needs port 443 on
a public address and shares Let's Encrypt's 50 new certificates a week
among all users. Kept in [Later](#later).

Reuse of PR #69 does not weigh in: nothing is deployed, so this is the time
to get it right.

### Where accounts and the list of computers live

**A. The relay keeps the list in a file.** Rejected: the relay would hold
every account and decide who gets in, and a copy of its disk would open
computers.

**B. A managed account service (Supabase) holds accounts and the list —
chosen.** The relay asks it one question only: "which address does this
tunnel key belong to?" Against: the rules live in SQL as well as Rust.

### How an app shows a remote dashboard

**The app window opens the server's own page — chosen** (by the user, in the
remote-servers draft). The window navigates to the server's address as a
browser would. Everything is then same-origin, so API calls, WebSockets and
images carry the login cookie on their own.

Rejected there: keeping the bundled page and borrowing the login cookie
(WebSockets and images cannot carry a borrowed cookie; it would need a relay
inside the app), and Cloudflare service tokens (Cloudflare only, set up per
device, not a manual sign-in).

## Size and order

One design, three parts. Each part ships on its own and gets its own plan.

1. **The relay and accounts.** Usable from any browser when done.
2. **The apps.** First-run choices 1 and 2, the server list, account sign-in
   in the app, opening an account's computer in the app window.
3. **Direct servers.** Choice 3 and the handling of foreign login pages.

---

## Part 1 — The relay and accounts

### The pieces

| Piece | What it is | What it holds |
|---|---|---|
| Account service | A Supabase project: sign-in, three small tables, a handful of database functions | Accounts, the list of computers, hashes of secrets |
| Cloudflare | A zone for `<relay-domain>` and a tunnel to the relay | Its own certificate for `<relay-domain>` and `*.<relay-domain>` |
| Relay | New `crates/relay`, a container on the operator's machine beside its own `cloudflared`, no published port | Nothing secret, no files |
| "My computers" page | Static page served by the relay at `https://<relay-domain>/` | Nothing; it talks to the account service from the browser |
| Agent | New `account` module in `crates/agent` | Its host secret and tunnel key, who owns it |

DNS: `<relay-domain>` and `*.<relay-domain>` both go to the tunnel, through
Cloudflare's proxy. The relay has a tunnel of its own, separate from any
dashboard's.

### Off until configured

The relay's domain and the account service's address and public key are
configuration with no default. While any of them is missing, the agent
starts no tunnel, the "Remote access" dialog says remote access is not
available in this build, and `cdash-agent link` says the same. So Part 1 can
merge to `master` and be released before a domain exists, and nothing ships
pointing at a placeholder. Release builds get the real values compiled in
once they exist. *My call.*

### Addresses and names

- When a computer is linked it gets a random address,
  `<10 letters and digits>.<relay-domain>`, made by the account service and
  unique.
- Its **name** is a label the owner can edit. It starts as the machine's
  hostname. Names need not be unique, even inside one account.
- All of PR #69's name rules go away: claiming, "name taken", reserved names,
  the one-year expiry.

### Secrets

- **Host secret:** 32 random bytes made by the agent when it is linked. The
  account service stores only its SHA-256. It proves "I am this computer" to
  the account service.
- **Tunnel key:** a P-256 key pair made by the agent when it is linked. The
  account service stores the public half. To open a tunnel the agent signs
  a fresh value chosen by the relay, so a recorded opening cannot be
  replayed. Whoever holds a computer's tunnel receives its visitors, cookies
  included, so the key never leaves the computer. The relay never sees a
  host secret.
- **Pairing code:** 8 letters and digits in two groups (`K7QM-4XPA`; 12 in three groups until 2026-12-14), made by the
  account service for a signed-in user. Valid 10 minutes, one use.
- **Sign-in code:** 32 random bytes, valid 60 seconds, one use, good for one
  computer. Useless to anyone but that computer, because redeeming it needs
  the host secret.

The agent keeps the host secret and the tunnel key in `claude_dir`, written
with `write_atomic_private`. This is a deliberate exception to the "no
secret on this disk" comment in `main.rs`, as `cdash-push.json` already is:
without them every restart would mean linking again. What a leak of this
file gives: someone can pose as that one computer and knock it
offline, and an owner whose browser holds a session on it and opens it
meanwhile hands them that session's cookie, which opens the real machine.
It does not open the account or the owner's other computers. In
Docker `claude_dir` must be on a volume, or every new container is a new
computer.

### Linking a computer to an account

The code travels **from the account to the computer**:

1. On any device, the user opens "My computers", signs in and chooses "Add a
   computer". The page shows a pairing code and the ready-to-paste command
   `cdash-agent link <code>`.
2. The user gives the code to the computer, in one of two ways:
   - **`cdash-agent link <code>`** on the command line, next to
     `set-password`. For computers with no screen.
   - **A "Remote access" dialog in the dashboard**, opened locally or through
     a direct server, with a field for the code.
3. The agent asks the account service whose code it is, shows **that
   account's email**, and asks "Link this computer to that account?".
4. On yes, the agent makes its host secret and tunnel key and sends the
   host secret's hash, the tunnel key's public half and its hostname with
   the code. The account service creates the computer and
   returns its id and address.
5. The agent saves its state and connects to the relay. The page, which has
   been watching the list, shows the new computer as online.

Step 3 is deliberate. Linking hands control of the machine to an account, so
the person at the machine sees which account before it happens. *My call.*

*My call, and a change from what I told the user:* I had proposed the other
direction, where the computer shows a code and the user types it into the
page. That needs a function anyone on the internet can call to create
pending links, with no sign-in to count them against. This way every new
row is made by a signed-in user, the computer side only reads, and the flow
needs two calls instead of a polling loop. It also fits the product's
existing "copy this command" habit.

`cdash-agent link` must work while the agent is running and must not need
the dashboard's own login. It does the whole link itself and writes the
state file; the running agent notices the file and starts the tunnel,
without a restart. No local endpoint is added for it: one that skipped the
login would let any other user on the machine link it to their own account.
A linked computer must be unlinked before it can be linked again.

**Unlinking:** from the dialog, or "Remove" in the list. A removed computer
notices at its next check-in, closes its tunnel, ends its account sessions
and deletes its state. Unlinking from a remote session warns first: it cuts
your own connection, and only someone with another way in can link it again.

The link and unlink endpoints on the agent change who controls the machine.
They accept only same-origin JSON requests, as `POST /api/relay` did in
PR #69. Same-origin is not enough under the default `none` guard: a page on
an attacker's name that resolves to `127.0.0.1` (DNS rebinding) is
same-origin with itself, and could link the computer to the attacker's
account. So when the guard chain has no `password`, `bearer` or `cf-access`
guard, these endpoints also need `Host` to be an IP address, `localhost`, a
`.localhost` name or the `CDASH_PUBLIC_URL` host, and otherwise say to open
the dashboard at `127.0.0.1` or use `cdash-agent link`. *My call:* the rest
of the local dashboard keeps its existing gap (see Later); this closes it
where a visit would turn into lasting remote control.

### Opening a computer

1. The browser goes to `https://<address>/`.
2. No session there: the computer redirects to
   `https://<relay-domain>/open?host=<id>&next=<path>`. (`/api/*` requests get
   401 instead, as the password guard does.)
3. That page, signed in as the owner, asks the account service for a sign-in
   code for that computer. Not signed in: it signs the user in first. Not the
   owner: "This computer isn't in your account."
4. The page sends the browser to
   `https://<address>/auth/account?code=…&next=…`. It takes the address from
   the account service, never from the query string.
5. The computer redeems the code with the account service, using its host
   secret. On success it sets its session cookie and redirects to `next`.

Tapping a computer in the list is the same thing starting at step 1.

- `next` must stay on the same computer. The agent resolves it against its
  own address with a URL parser, keeps the result only if the origin is
  unchanged, and redirects to that result rather than the raw text;
  anything else becomes `/`. A prefix rule is not enough: browsers drop tabs
  and newlines and read `\` as `/`, so `/<tab>/evil.example` passes "starts
  with one `/`" and lands on `evil.example`.
- A failed redeem shows a short error with a "Try again" link. It never
  redirects on its own, so it cannot loop.
- The answer to `/auth/account` carries `Referrer-Policy: no-referrer`, so
  the code is not passed on.
- No extra "state" value guards step 4. A code exists only if the owner
  asked for it, for their own computer, so a forged link to `/auth/account`
  can only fail.
- The session lasts **30 days** (the user's choice in the relay design;
  local password sessions keep their 12 hours). It is kept in memory, as
  password sessions are today, so restarting the agent ends it. Opening the
  computer again costs nothing, because steps 2 to 5 run without the user
  doing anything. *My call.*
- **A tab left open when its session ends** (an agent restart, the 30 days,
  a dropped sign-in) gets 401 from `/api/*`, and today's dashboard stops
  polling for good on a 401. So on the fetch path (not in the apps, which
  use their own bridge) a 401 **reloads the page once**, and the top-level
  load runs steps 2 to 5. If the last reload was under 60 s ago, it does not
  reload; it shows "The server still refuses after signing in" with a "Sign
  in again" button. A terminal, browser or chat socket that closes **without
  ever having opened** makes one `api('/api/hostinfo')` call before its usual
  retry, so this runs while polling is paused. It also helps a local
  `password` session that expires in an open tab.

*My call, and a change from what I told the user:* I had said each computer
would verify a signed token using the account service's published keys. But
that token is the user's whole account sign-in. A computer that received it
could use it for an hour to list the owner's other computers and get into
them. A one-time code opens one computer only, and no account token ever
reaches a computer. The cost: the account service must be reachable when a
session starts. It must be anyway, to sign in.

### What the relay-facing side of the agent looks like

- **One outgoing WebSocket to `wss://<relay-domain>/tunnel/1`**, through
  Cloudflare like any visitor, carrying the streams. The agent signs the
  relay's fresh value with its tunnel key; the relay looks up the address.
- **Every stream the relay opens carries one visitor request**, in plain
  HTTP. The agent serves the normal dashboard router on it, built a second
  time.
- That router has **one guard: the account session**. `CDASH_AUTH` does not
  apply to it and still governs local access. It has no `/login`. Its cookie
  is always `Secure` with the `__Host-` prefix.
- **On that router every request that is not a GET or HEAD must carry an
  `Origin` equal to the computer's own address**, and a WebSocket upgrade
  that carries an `Origin` must match it too. One layer on the router does
  this. The reason is the "one site" constraint above.
- **That router takes nothing from the `Host`, `X-Forwarded-*` or `Cf-*`
  headers.** Redirects and the `Origin` check use the address the account
  service gave the computer. The relay is trusted to route requests, not to
  describe them.
- **`/api/health` on that router may be read by `https://<relay-domain>`**
  (`Access-Control-Allow-Origin`), so the "My computers" page can tell a
  live computer from the relay's "not connected" answer. No other answer
  gets that header.
- **Every answer from the agent carries `X-Frame-Options: DENY`**, on both
  routers. Nothing frames the dashboard, and a frame on a neighbouring
  address would arrive signed in (the "one site" constraint again).
- **Every answer on that router carries a `Cache-Control`**: one that has
  none, or one Cloudflare could cache (no `private`, `no-store` or
  `no-cache`), gets `no-store`. The page files already send `no-cache` and chat
  media `private`. Without it Cloudflare's edge would hand the redirect for
  `/app.js` to the owner, or the owner's files to strangers (the cache
  constraint above).
- A visitor through the relay is never treated as a loopback peer.
- **The dashboard gets a "Sign out" control when reached through the
  relay.** It calls the existing `/api/logout`, which ends this browser's
  session on this computer at once, and returns to "My computers".
- **One agent per state directory runs the tunnel.** A standalone agent and
  the one inside the Linux or macOS app share `~/.claude` and may both be
  running. Whichever holds a lock on a lock file beside the state runs the
  tunnel (not on the state file itself, which every write replaces by
  rename). The other shows "Remote access is handled by another agent on
  this machine" and takes over if the lock frees. Without this the two would
  replace each other's tunnel for ever. *My call.* Two machines sharing one
  state (a copied `~/.claude`) are one computer to the relay and do the
  same; the relay tells a replaced tunnel why it was closed, and the dialog
  says another copy of this computer is running elsewhere. An agent told
  this stops redialing until it restarts or the user chooses "Use this
  computer" in the dialog; otherwise the two copies would cut each other
  off every few seconds. *My call.*
- The agent cannot see a visitor's network address. Limits on this side are
  per computer, not per visitor.
- The tunnel sends a keep-alive at least every 20 seconds, notices a dead
  connection within about a minute, and redials with backoff, capped at 60
  seconds.
- **Check-in:** about every 5 minutes the agent asks the account service
  whether it is still linked, from what time sessions are valid, and which
  of the sign-ins behind its sessions have ended. It drops the sessions
  that no longer stand. A network error changes nothing; only a definite
  answer does.

### The relay

- **Plain HTTP on port 8080 inside its own Docker network**, reached only
  through its own `cloudflared`. No port is published.
- **Every request is routed on its own, by its own `Host`** (lower-cased,
  without a port or a final dot), because `cloudflared` reuses one
  connection for many names:
  - **`<label>.<relay-domain>`, where the label is 10 lower-case letters and
    digits and that computer's tunnel is live:** the relay opens a new
    stream to that computer, sends the request with `Host` unchanged, and
    streams both bodies. A WebSocket upgrade becomes a byte pipe through the
    same stream.
  - **Any other name ending in `.<relay-domain>`:** a 503 page, "This
    computer isn't connected", with a link to "My computers". It reads the
    same whether or not the address exists.
  - **Anything else** (the domain itself, or a request from inside the
    Docker network): the relay's own routes, which are the "My computers"
    page, the tunnel endpoint `/tunnel/1` and a health check.
- **Opening a tunnel:** the relay sends a fresh random value; the agent
  answers with its public key and a signature over that value and the
  relay's domain; the relay checks it, asks the account service for that
  key's address, and tells the agent its address. All within 10 seconds,
  each message at most 16 KB. A second tunnel for the same address replaces
  the first, and the replaced one is told why.
- It re-checks live tunnels every 10 minutes and drops a computer that has
  been removed. If the account service cannot be reached, live tunnels stay.
  It also remembers, in memory only, the address of each tunnel key it has
  looked up; while the account service cannot be reached it lets a
  remembered key back on to that address, so a computer whose connection
  blinks during an outage comes back. The next re-check that gets an answer
  drops it if it was removed meanwhile. A key the service says is gone is
  forgotten at once, so a removed computer cannot return in a later outage.
- It caps streams per computer at 256.
- **Everything it answers itself carries `Cache-Control: no-store`**: the
  page and its files, the "not connected" page, errors. Otherwise
  Cloudflare keeps an old `app.js` for two hours after a relay update.
  Answers from a computer pass through as the computer sent them.
- **It logs the address, method, status and byte count of each request,
  never headers or bodies:** they carry cookies and sign-in codes.
- **It keeps nothing on disk** and holds no privileged key to the account
  service. A break-in there yields no accounts, no host secrets and nothing
  that opens a computer once it ends. While it lasts, though, the intruder
  sees and can change all traffic (see [Trust](#trust)).
- Its only outgoing connections go to the account service, over HTTPS.
- **All traffic passes through it**, the remote browser's video included,
  and so crosses the operator's home connection in and out. Visitors share
  that connection's upload speed.
- **A shortcut for a computer beside the relay:** an agent on the same
  machine can join the relay's Docker network and dial
  `ws://relay:8080/tunnel/1` (`CDASH_RELAY_URL`), skipping the trip out to
  Cloudflare and back. Its visitors still come through Cloudflare.

### The "My computers" page

- Static files served by the relay. It uses the account service's browser
  library, **vendored into the repo**, never loaded from a CDN: this page
  handles sign-ins. *My call.*
- Shows: sign in (Google, GitHub) and sign out; the list with name and
  state; open; rename; remove (with a confirm); "Add a computer"; "Sign out
  everywhere"; a link to `/privacy`, which says what is kept and names the
  operator's `CONTACT` address if it is set.
- It keeps the account sign-in in the browser's per-origin storage, never in
  a cookie (see the "one site" constraint). Its pages carry
  `X-Frame-Options: DENY`, so a neighbouring address cannot frame its
  buttons.
- Sign-in uses the code flow with PKCE; the browser library defaults to the
  older implicit flow, which puts the tokens in the return address. The
  account service accepts only exact return addresses under
  `https://<relay-domain>/`, never a pattern: one such as
  `https://*.<relay-domain>/**` would hand sign-ins to other people's
  computers.
- **State** comes from asking each computer directly: a cross-origin
  request to `https://<address>/api/health`, without cookies, can be read
  only when the agent itself answers, because only the agent adds the header
  that lets the page read it; the relay's "not connected" page does not. So
  there is no "online" flag to keep in step. *My call.* When the request
  fails, the computer shows "Connecting" if it checked in within the last
  10 minutes, otherwise "Offline" with when it was last seen.
- **"Sign out" closes what this sign-in opened.** Every session on a
  computer remembers which account sign-in it came from. Signing out (the
  library's local sign-out; its default signs out everywhere) marks that
  sign-in as ended, and each computer drops its sessions from it at
  the next check-in, so within about 5 minutes. Without this, signing out
  on a borrowed computer would leave a terminal reachable from it for 30
  days. The page says "up to 5 minutes". *My call.*
- **"Sign out everywhere"** signs the account out on all devices and sets a
  time before which every computer discards its sessions at its next
  check-in. It also marks every open sign-in of the account as ended,
  because a refreshed token keeps its sign-in but gets a new issue time.
  This is the answer to a lost phone.
- An account token stays usable for up to an hour after either sign-out, so
  issuing and redeeming a sign-in code both check that its sign-in still
  stands. Otherwise a lost phone could open a computer again within that
  hour and keep a 30-day session.

### The account service

Three tables, none readable or writable directly except where stated:

- **computers:** id, owner, name, address, hash of the host secret, the
  tunnel key's public half (unique, as the address is), created, last seen.
  The owner may read their own rows, change the name, and delete.
- **pairing codes:** hash of the code, account, expiry.
- **sign-in codes:** hash, computer, account, the sign-in that asked for it
  (the `session_id` in the account token), expiry.

Plus, per account: "sessions valid from" and the sign-ins ended in the last
30 days.

Functions, each a single database function with its own access check:

| Called by | Function | Does |
|---|---|---|
| Signed-in user | new pairing code | Returns a code; refuses over the caps below |
| Agent (pairing code) | whose code | Returns the account's email, or nothing |
| Agent (pairing code) | link | Takes the host secret's hash, the tunnel public key and the hostname; refuses over the caps below; uses the code up; creates the computer; returns id and address |
| Agent (host secret) | check in | Takes the sign-ins its sessions came from. Returns linked or not, name, "sessions valid from", and which of those sign-ins have ended; stamps last seen |
| Agent (host secret) | redeem sign-in code | Succeeds once, only for that computer, and not if its sign-in has ended or it was issued before "sessions valid from"; returns the sign-in it came from |
| Agent (host secret) | unlink | Deletes that computer |
| Relay (a tunnel public key it has checked) | address lookup | Returns the address or nothing |
| Signed-in owner | issue sign-in code | Only for a computer they own, and only while the asking sign-in stands: not one that has signed out, nor a token issued before "sessions valid from". Records which sign-in asked |
| Signed-in user | sign out | Marks this sign-in as ended |
| Signed-in user | sign out everywhere | Sets "sessions valid from" to now |

- Agents and the relay call these with the project's public key, which is
  not a secret; anyone on the internet can call them. What agents pass (a
  pairing code, a host secret) is the whole of their authority, so each
  function hashes it and looks it up, and none of them creates a row without
  a valid one. Address lookup needs no secret: it only maps a public key to
  an address, and addresses are public.
- Sign-up is open to anyone. *My call,* since the stated purpose is people
  with no domain. **20 computers and 5 unused pairing codes per account.**
  *My call on the numbers.*
- These access checks are the security boundary of the whole feature. The
  SQL lives in the repo as a migration, and every function gets a test that
  it allows the right caller and refuses the wrong one.
- The service's address and public key come from configuration, so tests can
  point at a fake. See [Off until configured](#off-until-configured).

### Error handling (Part 1)

| Situation | What the user sees |
|---|---|
| Computer offline, in the list | "Offline", with when it was last seen |
| Computer offline, address opened directly | The relay's page: "This computer isn't connected", with a link to "My computers" |
| Linked, tunnel not up yet | "Connecting" in the list; the reason in the dialog |
| Pairing code wrong or expired | The agent says so and to get a new one from the page |
| The code belongs to another account | The agent shows that email; the user refuses |
| The account's cap on computers or unused codes is reached | The page (new code) or the agent (link) names the cap |
| Account service down | Open sessions keep working, across a tunnel reconnect too; after an agent or relay restart the computer cannot be opened until the service is back; signing in says the service is unreachable |
| Relay or its `cloudflared` down | Cloudflare's own error page at every address; agents redial on their own |
| Computer removed from the account | At its next check-in the computer closes its tunnel and ends its sessions; its address then shows "This computer isn't connected" |

### Testing (Part 1)

- **Relay**, in-process, with fake agents that dial its tunnel endpoint: a
  request reaches the computer its `Host` names, with `Host` unchanged and
  the body intact, whatever the case, port or final dot; two computers
  asked in turn over one kept-alive connection each get only their own
  requests; a WebSocket works end to end through it; a bad signature or a
  key the account service does not know is refused; an unknown or offline
  address gets the "not connected" page; slow and oversized openings are
  cut off; the newest tunnel wins and the old one is told why; a removed
  computer is dropped at re-check; an unreachable account service drops
  nothing and lets a known key reconnect.
- **Agent**, against a fake account service (an in-test HTTP server): the
  link flow including refusal and a bad code; redeem ok / refused / reused;
  `next` checks, including a tab, a newline and a backslash after the first
  `/`; every answer carries `X-Frame-Options: DENY` and, on the
  relay-facing router, a `Cache-Control` Cloudflare will not cache; on the
  `none` guard a link request whose `Host` is a foreign name is refused;
  a 401 reloads an open page once and not again within 60 s; a session
  issued in the same second as "sign out everywhere" is dropped; `cdash-agent link`
  while the agent runs is picked up from the state file; page load redirects
  and `/api/*` gets 401; a POST with a
  foreign or missing `Origin` is refused on the relay-facing router and
  still accepted on the local one; `/api/health` lets the relay's domain
  read it on the relay-facing router only; sessions older than "sessions
  valid from" are dropped; a network error at check-in changes nothing; the
  agent links, tunnels and serves a page through an in-test relay.
- **Account service SQL:** allow and deny per function, as above. Issuing
  and redeeming a sign-in code are refused for a signed-out sign-in and for
  a token or code from before "sessions valid from"; link is refused over
  the caps even with spare pairing codes.
- **Manual, at deployment, recorded as evidence:** a random name under the
  domain reaches the relay with its `Host` intact; a computer stays
  connected for an hour with nobody using it.
- **Manual, recorded as evidence:** link a computer from the dialog and from
  `cdash-agent link`; open it from a phone browser; terminal, chat, remote
  browser and images through the relay; restart the agent and open again;
  remove; sign out everywhere.

---

## Part 2 — The apps

### First run and the server list

- **Android and Windows** start with no agent. The first screen offers
  choice 1 (today's install dialog) and choice 2 (sign in). Choice 3 joins in
  Part 3.
- **Linux and macOS** have the agent built in and open on it as today.
- The dashboard header gets a switcher showing the current server's name. It
  opens the **server list**, which lives only in the bundled page and follows
  the existing `<dialog class="dialog">` pattern. Sections: this device; my
  computers (from the account); servers (Part 3). Each has its own "add".
  The first-run screen is this list when it is empty.
- "This device" is no longer a fixed entry. On Android and Windows it
  appears once the user has chosen it, and can be removed. *My call,*
  replacing the draft's "local is first and cannot be deleted".
- The app reopens on the server it last showed.
- From a remote dashboard, the switcher calls a new command, `servers_open`,
  which navigates the window back to the bundled page with the list open.

### The account in the app

- Sign-in opens the **system browser** and comes back into the app, with
  PKCE: the app holds the verifier, so a code caught by another app on the
  way back is useless. The return address is listed exactly in the account
  service, as for the page, except that a listener on the device may vary
  its port. How it comes back is left to the builder
  (see [Left to the builder](#left-to-the-builder)).
- **The account session is held by the app's Rust side**, not by a page. It
  is needed while the window is showing a remote dashboard, when no bundled
  page is loaded. It is saved in the app's own store so the user stays
  signed in. The list of computers is cached there too.
- "Add a computer" (shows a pairing code), rename and remove are available
  in the app's list as on the page.

### Opening one of the account's computers

1. Rust probes `GET https://<address>/api/health` with redirects off and a
   ~5 s timeout. A 200 means reachable. Anything else, the relay's "not
   connected" page included, means not: stay on the bundled page and show
   "Can't reach <name>" with Retry. (A direct server in Part 3 counts any
   HTTP answer as reachable, since a login page may stand in front.)
2. Reachable: remember it as the current server, restart the notification
   watcher, and navigate the main window to `https://<address>/`.
3. If the computer has no session for this webview it redirects to
   `https://<relay-domain>/open?…`. **The app intercepts that navigation**,
   asks the account service for a sign-in code itself, and navigates to
   `https://<address>/auth/account?code=…`. The relay's page is never shown
   in the app.
4. If the app's account session has ended, it returns to the bundled page
   and asks the user to sign in.

The same interception handles a session that ends while the dashboard is
open, so the user never sees a login for their own computers.

**Verify per platform** that `on_navigation` sees a server redirect.
Fallback: the injected script notices it is on `<relay-domain>/open` and
navigates to the bundled page with the computer's id; no app function is
exposed to that page either way.

### Three page modes

`public/app.js` splits today's `isTauri` in two:

| Mode | Detected by | Transport | Native features |
|---|---|---|---|
| Bundled (local agent) | `isTauri` and the page's origin is the app's own | `api_request` / `agent_base`, as today | all, as today |
| Remote in the app | `isTauri` and any other origin | plain `fetch` and same-origin WebSockets, like the web | notifications via the native watcher; `open_external`; `servers_open` |
| Web | not `isTauri` | as today | web push, service worker, as today |

In remote-in-app mode there is no local-agent setup dialog, no update
button, no service worker and no web push.

`api_request` and `agent_base` become local-only. They never resolve to a
remote.

### What a remote page may call

At startup, and whenever the list changes, add a capability for each exact
origin (the account's computers; in Part 3, saved servers) granting only:

`notify_get`, `notify_set`, `notify_clear`, `notify_take_open`,
`open_external`, `servers_open`.

Never `api_request`, `agent_base`, `agent_handoff`, `agent_build`,
`host_platform`, any `profile_*` or account command. A removed entry keeps
its grant until the app restarts; acceptable for this set.

### The way back from a page that is not a dashboard

An injected script draws a slim fixed strip on every page that is not a
dashboard: `‹ Servers` and the page's `location.host`.

- A dashboard marks itself with `<meta name="cdash-dashboard">` in
  `public/index.html`. The script waits for `DOMContentLoaded` and draws the
  strip only when the marker is missing.
- It is drawn in a shadow root, so the page's CSS cannot touch it. It is a
  convenience, not a security indicator: a page can add the marker or draw
  over the strip.
- `‹ Servers` navigates to the bundled page's URL, baked into the script by
  Rust. No app function is involved.

In Part 2 this covers error pages. In Part 3 it is how the user sees which
login page they are typing into. **Verify per platform** that a remote page
may navigate to the app's own URL. Fallback: the Android back button and a
native menu item on desktop.

### Notifications (the server being viewed only)

- **One app-wide switch, held in Rust.** Today it is in `localStorage`,
  which is separate per origin while the watcher is single. The page reads
  it with a new `notify_get` and sets it with `notify_set`.
- **Desktop** (`notify.rs`): the watcher follows the current server. For a
  remote it reads that server's cookies with `cookies_for_url` before each
  attempt and sends them as a `Cookie` header. Only that server's cookies.
- **Android** (`WatchService.kt`): the same with `CookieManager`, and with
  `instanceFollowRedirects = false`, so a redirect cannot carry the cookies
  to another host. Call `CookieManager.flush()` once a remote dashboard has
  loaded. **Verify on device** that the service can read the store when no
  WebView is open.
- **When the session has ended** (a 3xx, 401 or 403 from `/api/notify`):
  post one notification per episode, "Open <name> to reconnect". Tapping it
  opens the app on that computer, which signs in again without the user
  doing anything. A 200 ends the episode. 5xx answers (the relay's "not
  connected" page among them) and transport errors keep today's silent
  backoff.
- This happens after every restart of an agent, because its sessions are in
  memory. *My call* to accept that for now; see [Later](#later).

### Testing (Part 2)

- **Rust unit tests** in the style of `crates/tauri-app/src/lib.rs`: origin
  derivation for capabilities; an origin Tauri's parser rejects is refused
  when stored and skipped at startup; `api_request` / `agent_base` ignore a
  remote current server; recognising the `/open` navigation; cookie-header
  building; classifying a `/api/notify` status.
- **Front-end tests** in the style of `test/frontend-guards.test.mjs`:
  page-mode detection for the three origins; the list with each section
  empty and filled.
- **Manual matrix** on Android APK, Windows EXE and Linux: first run with
  each choice; sign in, open a computer, restart the app and still be signed
  in; agent restarted while the app is open; computer offline; a background
  notification, then the reconnect notification; local agent unchanged.

---

## Part 3 — Direct servers

Carried from the remote-servers draft, less what Part 2 now covers.

- **A server is a name and a base URL**, stored in the existing
  `profiles.json`. Validation keeps `validate_profile`'s rules: http(s), a
  host, no credentials, no query or fragment. The `managed` and `auth`
  fields go, because the app never holds credentials.
- When saving a server whose host matches another saved one on a different
  port, warn that the two will share logins (browsers do not separate
  cookies by port). Saving is still allowed.
- **Opening** is Part 2's probe and navigation. If a login page is in the
  way, it simply appears, with the strip showing its real address. When the
  login finishes it redirects to the dashboard.
- **The strip gains "Open in browser"** for logins that refuse to run in an
  app window. It hands the server's address to the system browser. That
  server then has no in-app notifications. *My call.*
- **When a login ends while the dashboard is open:** Part 1's reload-once
  (see "Opening a computer") takes one more case. `api()` on the fetch path
  sends `redirect: 'manual'`, and an `opaqueredirect` response counts like
  a 401, because Cloudflare Access answers an expired session with a
  redirect. This also mends a plain browser, which today stalls silently
  when a Cloudflare session ends.
- **Background expiry:** the notification reads "Sign in to <name> again".
- **A direct server must run a release that includes Part 2.** An older
  one's page sees `isTauri`, tries `api_request` and is refused: it loads
  but shows no data, and the strip offers the way back. Release notes say to
  update servers first. No version handshake.
- Cloudflare accepts its cookie from any client, so the native watcher
  passes it. A login tied to the browser's fingerprint would fail there
  while the page works. Accepted; the symptom is the expiry notification
  never clearing.

Testing adds: URL validation without `auth`; `api()` treating
`opaqueredirect` as a login, through Part 1's reload-once and 60 s guard; and
manual cases for a Docker server behind Cloudflare Access (first sign-in,
restart, expiry), a `password`-guard server, a LAN `http://` server, an
https server from the Windows and Android builds, an old-version server.

---

## What happens to PR #69

Not merged. Part 1 starts from `master`. Ideas worth taking from it, as
ideas rather than code: the tunnel over one outgoing connection with
`tokio-yamux`; newest tunnel wins; redial rules; the relay address coming in
through `Config` so tests run in parallel; the same-origin JSON rule on the
switch endpoint. The relay now ships as a container image rather than a
binary from `scripts/release.sh`. The user closed the PR on 2026-12-05.

## Decided by the user

- Three ways to connect, offered on first run; more can be added later.
- Account sign-in through Supabase, with Google.
- Sign in once and see all your computers; tapping one opens its dashboard
  with no second password.
- Names are labels inside an account, not unique.
- An open relay behind Cloudflare, on the operator's own machine behind a
  Cloudflare Tunnel (2026-12-06; it replaced the sealed relay chosen on
  2026-12-05). The user trusts Cloudflare. Reuse of PR #69 does not count.
- Running your own relay is dropped for now.
- From the relay design: sessions through the relay last 30 days.
- From the remote-servers draft: sign in by hand in the app window; several
  servers per install; the window opens the server's own page; alerts from
  every server later.
- Agreed proposals: only your account opens your computers; random
  addresses; a pairing code for computers without a screen; one document in
  three parts, in this order.

## Needed from the user

At the start of Part 1:

- A Supabase project (its address and public key) with Google and GitHub
  sign-in switched on. Each needs an OAuth client made once: one in Google
  Cloud and an OAuth App on GitHub, both returning to the project's
  `/auth/v1/callback`. The first step of the plan runs against it. Until it
  exists, the build goes on against a fake and that first step waits.

Before Part 1 can be shown working on the internet, which is its last step:

- The relay's domain, added to Cloudflare as a zone of its own, used for
  nothing else, with Always Use HTTPS on and no Cloudflare Access in front.
- A Cloudflare Tunnel for the relay alone, with the public names
  `<relay-domain>` and `*.<relay-domain>` both sent to
  `http://relay:8080`, and its token in the relay stack's environment. The
  user starts the stack on their machine.

Before release:

- The name of the thing ("relay", "registry", …) and the wording of the
  three choices.
- Whether Cloudflare's terms allow the remote browser's video through the
  relay at scale. Not checked.
- Whether the home connection's upload speed is enough for the visitors
  expected.

## Left to the builder

- Layout and wording of the dialog, the list, the switcher and the strip,
  within the existing dialog and header patterns.
- How the running agent notices a new or deleted state file (watching or
  polling).
- How the app comes back from the system browser after sign-in (a link the
  app registers, or a short-lived listener on the device), per platform.
- The tunnel's message format, within the bounds stated above.
- For the apps on Windows and Android, which `rustls` crypto provider
  builds there (`cargo xwin`, the Android NDK). Check this before anything
  else in Part 2. The agent and the relay need no choice: `aws-lc-rs`
  already builds for their targets.
  *Part 2 found:* the default `aws-lc-rs` builds for the apps too (Windows
  x64 and ARM64 through `cargo xwin`, Android through the NDK); the `ring`
  fallback was not needed.
- The first step of Part 1's plan is a small check of the account service on
  a real project: a database function callable with the public key, the
  table rules, a Google sign-in returning to a page, and a function reading
  the caller's `session_id`. The design leans on all four and none has been
  tried here.
- Where the relay's static page lives in the repo, and how the SQL tests run.
- Where "reopen the last server" runs: Rust setup or the bundled page.
  *Part 2:* the bundled page, on load.
- How `servers_open` tells the bundled page to open the list. *Part 2:* it
  navigates to the bundled page with `#servers`.
- *Part 2 found:* app permissions are named in kebab case
  (`allow-notify-get`), and a capability whose remote URL is a bare origin
  covers every path on it. Supabase accepts `http://127.0.0.1:*/callback` in
  its redirect allow list, so the apps sign in through a listener on a
  random port.
- *Per platform, checked on devices before the apps ship* (the table in the
  Part 2 pull request): `on_navigation` sees the computer's redirect to
  `/open`, a computer's page can navigate to the app's own URL, and the
  Android service reads the cookie store with no WebView open.

## Later

- **Sessions that survive an agent restart**, or a notification watcher that
  signs in again by itself, so restarts stop causing a reconnect
  notification.
- An optional passphrase per computer, for people who do not want to trust
  the account operator.
- **A sealed relay** (the 2026-12-05 design), so neither the relay nor
  Cloudflare can read traffic: each computer gets its own certificate
  through the relay with TLS-ALPN-01 (`rustls-acme` 0.15.4; a throwaway
  test against Pebble did it in about 4 seconds). Needs port 443 on a
  public address, a CAA record, and either a Public Suffix List entry or
  Let's Encrypt's 50 new certificates a week shared by everyone.
- A Public Suffix List entry for `<relay-domain>`, which ends the "one
  site" problems. Check first that Cloudflare still serves the zone and its
  certificate once the domain is a public suffix.
- Sign-in by email code.
- Running your own relay.
- Alerts from every server at once.
- Sharing a computer with another account.
- Linking as a step of the install script.
- The "My computers" page on separate hosting from the relay, so someone in
  control of the relay cannot change it.
- A DNS-rebinding `Host` check on the rest of the local dashboard. It is a
  separate existing gap: under the `none` guard a rebound page already
  reaches the terminal while the user has it open. Part 1 closes it only on
  the link endpoints (see "Linking a computer"), where a visit would become
  lasting remote control.
