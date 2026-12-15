# Remote Access Part 2 (The Apps) Implementation Plan

> Steps use checkbox (`- [ ]`) syntax for tracking. One commit per task; the
> draft PR's CI builds every platform on each push.

**Goal:** In the Windows, Android, Linux and macOS apps, a person signs in to
their account, sees "My computers" in a server list, and opens one: the app
window shows that computer's own dashboard, signed in without a second
password, with notifications from it while it is the one being viewed.

**Architecture:** The app's Rust side holds the account session (Supabase
Auth with PKCE; the system browser signs in and returns to a short-lived
listener on `127.0.0.1`) and the list of computers, in a new store file.
Opening a computer probes it, grants its exact origin six harmless app
commands with a runtime capability, and navigates the main window to it. A
small inline plugin watches the window's navigations: the computer's redirect
to `https://<relay-domain>/open` is cancelled and replaced by a sign-in code
the app asks for itself. The same plugin draws a "‹ Servers" strip on pages
that are not a dashboard. The bundled page gains a server list and splits
`isTauri` into "bundled" and "remote in the app". The notification watchers
(desktop and Android) follow the server being viewed and send its cookies.

**Tech stack:** Rust (Tauri 2.12.5, tauri-plugin-store, tauri-plugin-opener,
reqwest 0.13 with rustls and `webpki-root-certs`, sha2, getrandom), Kotlin for
the Android watcher, plain browser JS (classic scripts, `globalThis` exports,
as in `public/remote.js`), `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-05-remote-access-design.md`, section
"Part 2 — The apps", plus "From the Tauri 2.12.5 source", "Left to the builder"
and "Later".

## Global constraints

From the spec unless marked *plan* (this plan's choice where the spec left it
to the builder).

- **Off until configured.** The app reads `CDASH_RELAY_DOMAIN`,
  `CDASH_ACCOUNT_URL` and `CDASH_ACCOUNT_KEY` exactly as the agent does
  (`option_env!`, overridden by the environment, empty = unset). While any is
  missing, the list says sign-in is not available in this build. Release
  builds already compile them in (PR #91).
- **Local-only data path.** `api_request` and `agent_base` never resolve to a
  remote. The saved-profile `active` key stops affecting them (no page uses
  the profile commands today; Part 3 reworks them).
- **Remote pages get six commands, nothing else:** `notify_get`,
  `notify_set`, `notify_clear`, `notify_take_open`, `open_external`,
  `servers_open`, granted per exact computer origin at startup and whenever
  the list changes. Never `api_request`, `agent_base`, `agent_handoff`,
  `agent_build`, `host_platform`, `profile_*`, `system_bars` or any account
  command. Every origin is checked with Tauri's own parser
  (`tauri::utils::acl::RemoteUrlPattern::from_str`) before it is granted; a
  bad one is skipped and logged, never passed to `add_capability` (which
  panics on it).
- **The relay's page is never shown in the app.** Any navigation of the main
  window to `https://<relay-domain>/…` is cancelled; `/open` becomes a
  sign-in, anything else goes back to the bundled page.
- **TLS:** the app's clients trust the bundled public roots
  (`webpki-root-certs` through `ClientBuilder::tls_certs_only`), not the OS
  store. *(Spec "my call"; it also avoids `rustls-platform-verifier`'s
  Android setup.)*
- **Sign-in returns through `http://127.0.0.1:<random port>/callback`** on
  every platform. *Plan:* one code path; a registered link would need
  per-platform registration (the Linux AppImage has none). PKCE makes a
  caught code useless. Android users switch back to the app by hand after the
  browser says "Signed in"; a deep link is a later polish.
- **Refresh tokens rotate.** Every use of the session goes through one
  `fresh()` that refreshes under a mutex, so two calls never spend the same
  refresh token. A refused refresh means signed out.
- **Reopen the last server in the bundled page** *(plan)*: on load (no
  `#servers`), the page asks Rust for the current server and opens it, so
  "Can't reach" and Retry have one home.
- **`servers_open` navigates to `<bundled URL>#servers`** *(plan)*; the page
  opens the list when it sees that hash.
- **"This device" on Android and Windows** appears once chosen and can be
  removed. *Plan, for existing installs:* the first start of this version,
  with no `local` key in the store, sets it to whether the local agent
  answers `/api/health` within 1 s, so people already using a local agent
  are not sent to the first-run screen. Linux and macOS always show it and
  cannot remove it.
- **Notification switch in Rust**, one per app. `notify_get` returns
  `null` until set; the page then migrates `localStorage['cdash-notify']`
  once.
- **Session-ended rule for watchers:** a 3xx, 401 or 403 from `/api/notify`
  starts an episode with one "Open <name> to reconnect" notification; a 200
  ends it; 5xx and transport errors keep today's silent backoff.
- **No new UI framework, no `innerHTML`** in new page code (the
  remote-dialog test enforces this pattern for `remote.js`; extend it to
  `servers.js`).

## Plan choices left open by the spec, decided here

| Question | Choice |
|---|---|
| How sign-in comes back | Loopback listener, all platforms (above) |
| Where "reopen last" runs | The bundled page |
| How `servers_open` tells the page | `#servers` |
| Where the window hooks live | An inline plugin (`tauri::plugin::Builder::new("servers")`) with `on_navigation` and `on_page_load`, so the window stays declared in `tauri.conf.json` |
| How the strip gets the bundled URL | Rust reads the main window's `url()` in `setup`, keeps it in a `OnceLock`, and `eval`s the strip script with it on each non-bundled page load |
| Computer state in the list | Name only in Part 2; "Can't reach" shows on open. Online dots are later |
| Wording | "This device", "My computers" (sign in with Google / GitHub), servers in Part 3 |

## File structure

| File | What |
|---|---|
| `crates/tauri-app/Cargo.toml` | reqwest `rustls`; `webpki-root-certs`; `getrandom`; dev: `axum` for a fake account service |
| `crates/tauri-app/build.rs` | `tauri_build::try_build` with an `AppManifest` listing every app command |
| `crates/tauri-app/capabilities/main.json` | local window `main`: every app command's `allow-*` |
| `crates/tauri-app/src/http.rs` (new) | the one TLS client builder (certs-only roots, no redirects, timeouts) |
| `crates/tauri-app/src/account.rs` (new) | config, PKCE, loopback sign-in, token refresh, PostgREST calls |
| `crates/tauri-app/src/servers.rs` (new) | store (`servers.json`), current server, probe and open, capabilities, navigation hook, strip, commands |
| `crates/tauri-app/src/strip.js` (new) | the injected "‹ Servers" strip |
| `crates/tauri-app/src/lib.rs` | register the plugin and commands; `base_url` local-only; `notify_get` |
| `crates/tauri-app/src/notify.rs` | follow the current server; cookies; session-ended episode |
| `crates/tauri-plugin-cdash-watch/…/WatchService.kt`, `Notes.kt`, `WatchPlugin.kt`, `src/lib.rs` | cookies, no redirects, episode, reconnect tap, `flushCookies` |
| `public/index.html` | `<meta name="cdash-dashboard">`, switcher button, `<dialog id="servers">`, `servers.js` |
| `public/servers.js` (new) | page mode, the server list, first run, reopen last |
| `public/app.js` | use the page mode; native notifications through `notify_get`/`notify_set` |
| `test/servers.test.mjs` (new) | page modes; the list empty and filled; first run; switcher |
| `docs/relay.md`, `README.md` | the app redirect URL in Supabase; using the apps with an account |

---

### Task 0: Check the assumptions before building on them

The spec asks for the TLS check "before anything else in Part 2".

- [ ] **TLS builds everywhere.** In `crates/tauri-app/Cargo.toml` set
  `reqwest = { version = "0.13.4", default-features = false, features = ["json", "rustls"] }`
  and add `webpki-root-certs`. Add `src/http.rs`:
  ```rust
  /// Every HTTP client the app makes: public roots bundled in the binary, no
  /// redirects (a redirect must never carry a cookie or token to another host).
  pub fn client(timeout: Duration) -> reqwest::Client {
      let roots = webpki_root_certs::TLS_SERVER_ROOT_CERTS.iter()
          .filter_map(|c| reqwest::Certificate::from_der(c).ok());
      reqwest::Client::builder()
          .tls_certs_only(roots)
          .redirect(reqwest::redirect::Policy::none())
          .connect_timeout(Duration::from_secs(5))
          .timeout(timeout)
          .build()
          .expect("a client from bundled roots always builds")
  }
  ```
  Use it for `ReqwestState` (keep its current timeouts) so the code is
  exercised. Unit test: `client(…)` reaches nothing but builds, and a
  `Certificate::from_der` count equals the root list's length.
  Push to the draft PR. **Pass:** CI `windows-clients` (x64 and ARM64
  through `cargo xwin`) and `android-test-apk` go green.
  **Fallback** if `aws-lc-sys` will not cross-build: features
  `["json", "rustls-no-provider"]`, `rustls = { default-features = false, features = ["ring", "std", "tls12"] }`,
  and `rustls::crypto::ring::default_provider().install_default()` once at
  the top of `run()`. Record which one held in the spec's
  "Left to the builder".
- [ ] **The ACL mechanism.** `build.rs`: `tauri_build::try_build(Attributes::new().app_manifest(AppManifest::new().commands(&COMMANDS)))`
  with every command name from `generate_handler!`, and
  `capabilities/main.json` granting them all to window `main`, local only.
  Test with `tauri::test` (already a dev feature): build a mock app with the
  real handler, call `servers::grant(app, "https://abcdefghij.relay.test")`,
  then send `InvokeRequest`s whose `url` is
  1. the app's own URL → `host_platform` succeeds;
  2. `https://abcdefghij.relay.test/` and `…/some/path` → `notify_get`
     succeeds, `api_request` and `host_platform` are refused;
  3. `https://zzzzzzzzzz.relay.test/` → `notify_get` refused.
  Confirm the generated permission names (`allow-notify-get` or
  `allow-notify_get`) and the URL-pattern form that matches every path, and
  write both into `servers.rs` as constants. This test stays as the
  capability regression test.
- [ ] **The account service accepts the app's return address.** In the
  Supabase project's Auth URL configuration add
  `http://127.0.0.1:*/callback`. Check with a real sign-in: start a listener
  on a random port, open
  `<account-url>/auth/v1/authorize?provider=github&redirect_to=http://127.0.0.1:<port>/callback&code_challenge=<c>&code_challenge_method=s256`
  in a browser, and see the listener receive `?code=`. Then exchange it at
  `/auth/v1/token?grant_type=pkce`. If the port wildcard is refused (the
  browser lands on the Site URL instead), use a fixed list of five ports and
  try each in turn; write down which.
- [ ] Commit: `chore(app): bundled TLS roots and an app ACL manifest`.

### Task 1: Store, configuration and the local-only data path

- [ ] `servers.rs`: the store `servers.json` (tauri-plugin-store) with keys
  `local` (bool), `current` (`"local"` or a computer id), `notify` (bool),
  `account` (`{access_token, refresh_token, expires_at, email}`),
  `computers` (`[{id, name, address}]`). Small typed getters and setters; no
  other module touches the keys.
- [ ] `account.rs`: `Config::from_env()` with the agent's resolve rules (copy
  `crates/agent/src/account/config.rs`'s `resolve` shape: the
  environment wins, empty is unset, all three or nothing). Test the same
  cases the agent's tests cover.
- [ ] `lib.rs`: `base_url` drops the `active` profile branch: in-process
  address, else `local_agent_base()`. Test: with a profile marked active,
  `api_request`'s base is still local.
- [ ] `local` first-start rule (Global constraints) in `setup`, Android and
  Windows only. Commands `local_choose`, `local_remove`.
- [ ] Commit: `feat(app): a store for servers and a local-only data path`.

### Task 2: Signing in to the account from the app

- [ ] PKCE: verifier = 32 bytes from `getrandom`, base64url without padding;
  challenge = base64url(sha256(verifier)). Test with RFC 7636 appendix B
  (`dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk` →
  `E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM`).
- [ ] `account_sign_in(provider)`: provider is `google` or `github`, else
  refused. Bind `127.0.0.1:0`; open the authorize URL with the opener; accept
  connections until one asks `GET /callback?…` (anything else gets 404),
  answer it with a short "Signed in. You can close this tab and return to RC
  Dashboard." page (no script), then exchange the code. `?error=` ends the
  attempt with the provider's description. Five-minute timeout. A second
  `account_sign_in` cancels the first. Test the request-line parsing: code,
  error, other paths, a missing query, an over-long line.
- [ ] `fresh()`: returns a valid access token, refreshing at
  `/auth/v1/token?grant_type=refresh_token` when under 60 s remain, under a
  `tokio::sync::Mutex`. 400/401 from refresh → clear `account` and return
  `SignedOut`. Test against a fake service (axum, dev-dependency): two
  concurrent calls with an expiring token make exactly one refresh; a refused
  refresh signs out.
- [ ] `account_sign_out`: `rpc/sign_out`, then `/auth/v1/logout`, then clear
  `account` and `computers` whatever the answers (signing out must always
  work offline).
- [ ] Errors read as sentences, as on the page: unreachable service, signed
  out, refused.
- [ ] Commit: `feat(app): sign in to the account through the system browser`.

### Task 3: The account's computers and their capabilities

- [ ] Calls with `apikey` and `Authorization: Bearer`:
  `GET /rest/v1/computers?select=id,name,address`, `PATCH`/`DELETE`
  `…?id=eq.<id>`, `POST /rest/v1/rpc/new_pairing_code`,
  `POST /rest/v1/rpc/issue_signin_code {computer}` (same names and shapes as
  `crates/relay/page/app.js`). Commands `account_refresh` (list, cache, grant),
  `account_pairing_code`, `account_rename`, `account_remove`.
- [ ] `origin_of(address)`: `https://<address>.<relay-domain>` only when
  `address` matches the page's label rule (`crates/relay/page/state.js`
  `LABEL`). `grant(app, origin)`: skip if already granted; parse with
  `RemoteUrlPattern`; on error log and skip; else `add_capability` with the
  six permissions for window `main`. Run over the cached list at startup and
  after every refresh. Tests: label rule, a bad origin refused and not
  granted, a granted origin not granted twice.
- [ ] Commit: `feat(app): the account's computers, with a capability each`.

### Task 4: Opening a computer in the app window

- [ ] `computer_open(id)`: look up the cached computer; probe
  `GET <origin>/api/health` (5 s, no redirects): 200 → reachable, anything
  else → `Err("Can't reach <name>")`. Reachable: grant, set `current`,
  restart the watcher, navigate `main` to `<origin>/`. Test the probe
  classification with the fake service (200, 503, 302, timeout).
- [ ] Inline plugin `servers` registered in `run()`:
  - `on_navigation(webview, url)`: for window `main`, if
    `url.host_str() == Some(relay_domain)`: cancel; if the path is `/open`,
    spawn: read `host` (computer id) and `next` (kept only if it starts with
    `/` and not `//`, as the page's `safeNext`), `issue_signin_code`, check
    the returned address with the label rule, navigate to
    `https://<address>.<relay-domain>/auth/account?code=…&next=…`.
    `SignedOut` → navigate to `<bundled>#signin`; any other failure →
    `<bundled>#servers` with a one-shot notice. Any other relay path →
    `<bundled>#servers`. Everything else is allowed.
  - `on_page_load(webview, payload)`, finished, window `main`, origin not the
    bundled one: `eval` the strip script; on Android also call the watch
    plugin's `flushCookies`.
  Test the pure parts: recognising `/open` (host match exact, not a suffix),
  extracting `host` and `next`, `next` sanitising, the target URL.
- [ ] `strip.js`: on `DOMContentLoaded` (or now, if past it), unless
  `meta[name="cdash-dashboard"]` exists or the strip is already there, add a
  fixed top strip in a closed shadow root: a link "‹ Servers" to
  `<bundled>#servers` and `location.host` as text. Built with
  `createElement`, no `innerHTML`. Rust substitutes the bundled URL as a JSON
  string. Test that the substituted script contains the URL JSON-escaped and
  the marker check.
- [ ] `servers_open`: navigate `main` to `<bundled>#servers`.
  `servers_state`: `{available, local, inproc, current, signed_in, email, computers, notice}`.
- [ ] Commit: `feat(app): open an account's computer in the app window`.

### Task 5: The bundled page — page modes, server list, first run

- [ ] `public/servers.js` exports `cdashServers.pageMode({isTauri, protocol, hostname})`:
  `web` when not Tauri; `bundled` when the protocol is `tauri:` or the host is
  `tauri.localhost`; otherwise `remote`. Test the three, including
  `http://tauri.localhost`, `https://tauri.localhost`, `tauri://localhost`,
  a computer's https origin and `http://localhost:23274`.
- [ ] `public/app.js`: replace the `isTauri` checks (`app.js` lines 318, 705,
  1427, 1529, 1538, 1785, 1963, 2001, 2008 at the time of writing) by mode:
  `api_request`/`agent_base` and the setup dialog and the update button only
  in `bundled`; the service worker and web push only in `web`; native
  notifications and `open_external` in `bundled` and `remote`;
  `system_bars` only in `bundled`.
- [ ] Notifications: in `bundled` and `remote`, read the switch with
  `notify_get`; when it is `null` and `localStorage['cdash-notify']` says on,
  call `notify_set(true)` once.
- [ ] `index.html`: `<meta name="cdash-dashboard">`; a header switcher button
  `#server-switch` (hidden in `web`) showing the current server's name;
  `<dialog id="servers" class="dialog" aria-label="Servers">`; `servers.js`
  before `app.js`.
- [ ] The list (bundled only), built like `remote.js` (`render(said, buttons)`,
  focus moves into each new view): **This device** (when `local` or
  `inproc`; "Remove" only when not `inproc`); **My computers** (signed out:
  "Sign in with Google", "Sign in with GitHub", or the not-available
  sentence; signed in: each computer with Open, Rename, Remove; "Add a
  computer" shows the pairing code and the command, as the page does; the
  account's email and "Sign out"). Open calls `computer_open`; failure shows
  "Can't reach <name>" with Retry. The switcher opens the list in `bundled`
  and calls `servers_open` in `remote`.
- [ ] First run: in `bundled`, when neither `local` nor `inproc` nor signed
  in, open the list on load; "Use this device" there runs today's setup
  dialog and `local_choose`.
- [ ] Reopen last: in `bundled` on load, unless the hash is `#servers` or
  `#signin`, if `current` is a computer call `computer_open` and show
  "Opening <name>…"; on failure show the list with "Can't reach". `#signin`
  opens the list with "Sign in again to open your computers."
- [ ] Tests in `test/servers.test.mjs` with the DOM stub from
  `test/remote-dialog.test.mjs`: page modes; the list with each section empty
  and filled; signed out vs signed in vs not available; first run opens the
  list; Open failure shows Retry; the switcher per mode; no `innerHTML` in
  `servers.js`.
- [ ] Commit: `feat(app): a server list, first-run choices and page modes`.

### Task 6: Notifications from the server being viewed

- [ ] `notify_get` in `lib.rs`; `notify_set` also stores the switch.
- [ ] Desktop (`notify.rs`): the watcher's target is the current server
  (local as today, or a computer's origin and name). For a computer, before
  each attempt read `main`'s `cookies_for_url(origin)` (from the async task,
  never the main thread, because Windows deadlocks) and send them as one
  `Cookie` header. Classify the status (`Ok`, `Ended`, `Retry`); `Ended`
  posts "Open <name> to reconnect" once per episode, with an extra naming the
  computer; tapping it runs `computer_open`. Tests: cookie header building
  (several cookies, none, a value with `=`), classification of 200, 302,
  401, 403, 503, a transport error.
- [ ] Android: `start`/`retarget` carry `{base, name, id, remote}`.
  `WatchService.kt`: for a remote, `CookieManager.getInstance().getCookie(base)`
  before each attempt; `instanceFollowRedirects = false`; the same
  classification as a pure function in `Notes.kt`; the reconnect notification
  once per episode; its tap reaches `WatchPlugin.onNewIntent`, which tells
  Rust to run `computer_open`. New plugin command `flushCookies` calls
  `CookieManager.getInstance().flush()`.
- [ ] Commit: `feat(app): notifications follow the computer being viewed`.

### Task 7: Docs, a device check, the PR

- [ ] `docs/relay.md`: the Supabase redirect URL for the apps (from Task 0).
  `README.md`: signing in from the apps and opening a computer; that
  notifications come from the server being viewed only.
- [ ] Spec: record Task 0's findings under "Left to the builder" (TLS
  provider, permission names, redirect form) and the per-platform checks
  below.
- [ ] Device check by the user with the draft PR's CI artifacts (Windows EXE,
  Android APK) and a Linux run here, filling this table in the PR:

  | Case | Linux | Windows | Android |
  |---|---|---|---|
  | First run with each choice | | | |
  | Sign in, open a computer, restart the app, still signed in, reopens it | | | |
  | A remote page gets the six commands, not `api_request` | | | |
  | The computer's redirect to `/open` is caught (no relay page shown) | | | |
  | "‹ Servers" from an error page returns to the list | | | |
  | Agent restarted while open: reconnect notification, tap signs in again | | | |
  | Computer offline: "Can't reach", Retry | | | |
  | Background notification from a computer | | | |
  | The watcher reads cookies with no WebView open (Android) | | — | |
  | Local agent unchanged | | | |

  Fallbacks if a check fails, from the spec: `/open` not seen by
  `on_navigation` → the strip script notices it is on `<relay-domain>/open`
  and navigates to `<bundled>#open=<id>`; a remote page cannot navigate to
  the app's URL → the Android back button and a desktop menu item "Servers".
- [ ] Commit, push, mark the PR ready when the table is filled.

## As built: where the code differs from the tasks

- Tasks 1–6 are done; 7 is not.
- Sign-in: a refusal from Google or GitHub ends the sign-in with "Sign-in did
  not finish. Try again." and never shows the provider's own words. Anything
  on the device can reach the loopback listener, and the page never shows
  raw errors.
- `signed_in` is not a field: `email` is set exactly when signed in.
- `local_choose` also makes this device the current server.
- The "granted once" test checks the app's own set of granted origins, not
  Tauri's capability list, which has no getter.
- There is no `flushCookies` command. The plugin flushes the cookie store
  in its own `onStop`, when the app leaves the screen: the store is only read
  from disk after Android restarts the process, which comes after a stop.
- The switcher is an icon button labelled "Servers", not the current
  server's name. A computer's page cannot learn the account's name for it
  without being given the account's list.
- The page reads the switch with `notify_get` and falls back to its own
  `localStorage` only while the app has none, so the first `notify_set` moves
  it over. As before, the page turns notifications on at each load when the
  switch is on.
- "Open <name> to reconnect" comes only after that computer has answered 200
  since the watcher started. Opening a computer starts the watcher before the
  sign-in on the way finishes, so its first answer is often a redirect; a
  session that ends while the Android process is dead goes untold until the
  computer answers 200 again.
- Tapping "Open <name> to reconnect" loads the app's own page, which opens
  the computer being viewed again (as at launch) and shows Retry if it does
  not answer. There is no Rust `computer_open` call from Kotlin and no
  computer id in the notification.
- The desktop watcher asks which server is being viewed before each attempt,
  so a computer removed from the account stops being read; choosing "This
  device" also points the watcher at it.
- The list stays open (no close button, Escape does nothing) while there is
  no dashboard on this device behind it.

## Out of scope

Direct servers and choice 3 (Part 3); online dots in the app's list; a deep
link back from sign-in; sessions that survive an agent restart; alerts from
every server at once.
