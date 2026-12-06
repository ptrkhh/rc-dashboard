# Remote Access Part 1 (Relay behind Cloudflare and Accounts) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A person signs in to "My computers" with Google or GitHub, links a
computer with a pairing code, and opens that computer's dashboard from any
browser at `https://<address>/`, through a relay behind Cloudflare.

**Architecture:** A Supabase project is the account service (tables plus
security-definer SQL functions called over PostgREST). Cloudflare ends TLS
for `<relay-domain>` and `*.<relay-domain>` and sends every request down a
Cloudflare Tunnel to the relay stack's own `cloudflared`, which passes it in
plain HTTP to a new `crates/relay` binary on port 8080. The relay routes
each request by its own `Host`: a computer's address goes down a new yamux
stream on that computer's tunnel (a WebSocket the agent dialled to
`wss://<relay-domain>/tunnel/1`); any other name under the domain gets a 502
"not connected" page; everything else gets the relay's own routes (the
static "My computers" page, the tunnel endpoint, a health check). A new
`account` module in `crates/agent` links the computer, holds the tunnel, and
serves the normal dashboard router a second time, in plain HTTP on each
stream, behind an account-session guard. A small shared crate,
`crates/tunnel`, holds what both ends of the tunnel must agree on.

**Tech Stack:** Rust (axum 0.8.9, tokio, hyper 1 with hyper-util and
http-body-util, tokio-tungstenite 0.29 (already in the agent for the Codex
proxy), tokio-yamux 0.3, ring 0.17 for the tunnel key, reqwest 0.13),
Postgres SQL for Supabase, PGlite 0.6.1 for SQL tests under `node --test`,
plain browser JS (classic scripts, `globalThis` exports, as in `public/`),
vendored `@supabase/supabase-js` UMD build, Docker Compose and `cloudflared`
for the relay stack.

**Spec:** `docs/superpowers/specs/2026-12-05-remote-access-design.md`, section
"Part 1 — The relay and accounts" plus Anti-goals, Trust and Constraints.

## Global Constraints

Copied from the spec; numbers marked *plan* are this plan's choice where the
spec left it to the builder.

- **Off until configured.** Relay domain, account-service URL and public key
  have no default. Compile-time `option_env!("CDASH_RELAY_DOMAIN")`,
  `option_env!("CDASH_ACCOUNT_URL")`, `option_env!("CDASH_ACCOUNT_KEY")`;
  the same names at run time override them. Any missing: no tunnel, and the
  dialog and `cdash-agent link` say exactly
  `Remote access is not available in this build.` Run-time only:
  `CDASH_RELAY_URL`, the tunnel endpoint to dial, default
  `wss://<relay-domain>/tunnel/1`. `ws://` is accepted too, for tests and for
  the shortcut `ws://relay:8080/tunnel/1` (an agent on the relay's own
  Docker network).
- **Relay:** plain HTTP on `LISTEN` (default `0.0.0.0:8080`), no TLS, no
  published port, reached only through its own `cloudflared`. Every request
  is routed on its own by its own `Host`, lower-cased, with any port and one
  final dot removed (`cloudflared` reuses one origin connection for many
  names):
  - `<label>.<relay-domain>` with a valid label and a live tunnel: proxied
    down a new yamux stream, `Host` unchanged, both bodies streamed,
    hop-by-hop headers dropped except `Connection: upgrade` and `Upgrade` on
    an upgrade request, which becomes a byte pipe;
  - any other name ending in `.<relay-domain>`: `502`, "This computer isn't
    connected" with a link to `https://<relay-domain>/`, the same bytes
    whether or not the address exists, no `Access-Control-Allow-Origin`;
  - anything else (the domain itself, `relay:8080`, no `Host`): the relay's
    own routes, `/` and the page files, `/open`, `/config.json`,
    `/tunnel/1`, `/healthz`.

  Opening within **10 s**, each text message at most **16 KiB** (16384
  bytes); newest tunnel for an address wins; re-check live tunnels every
  **600 s**; caps streams per computer at **256** *(plan)*; keeps nothing on
  disk; holds only the public key; logs address, method, status and byte
  count, never headers or bodies.
- **Tunnel protocol** (types and constants in `crates/tunnel`):
  - `GET /tunnel/1` with a WebSocket upgrade; the agent sends
    `User-Agent: cdash-agent/<version>` (Cloudflare's bot checks).
  - relay → text `{"nonce":"<base64url of 32 random bytes>"}`;
    agent → text `{"key":"<identity>","sig":"<base64url>"}`, a fixed-length
    signature over the bytes `cdash-tunnel/1\n<relay-domain>\n<nonce>`;
    relay → text `{"address":"<label>.<relay-domain>"}`.
  - After that, binary messages only, carrying yamux. The relay is the yamux
    client and opens every stream; the agent is the server.
  - Close codes: **4000** bad opening, **4001** replaced by a newer tunnel,
    **4002** key unknown to the account service (at opening or re-check),
    **4003** account service unreachable and the key not remembered.
  - Keep-alive on both ends every **20 s** *(plan)*: Cloudflare drops a
    WebSocket idle for 100 s.
- **Addresses:** `<label>.<relay-domain>`, label = 10 characters from
  `abcdefghijklmnopqrstuvwxyz0123456789`, unique, made by the account service.
  The `computers.address` column holds the label; the domain is configuration.
- **Names:** label, starts as hostname, not unique. Stored trimmed, at most
  **64** characters *(plan)*, control characters refused.
- **Host secret:** 32 random bytes, base64url without padding; the service
  stores lowercase hex SHA-256 of the base64url text.
- **Tunnel key:** ECDSA P-256 with `ring`, as `Vapid` in `chat/push.rs`:
  `EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &SystemRandom::new())`,
  stored as base64url-no-pad PKCS#8, reloaded with `EcdsaKeyPair::from_pkcs8`.
  Identity = base64url-no-pad of `public_key().as_ref()` (the 65-byte
  uncompressed point). The relay verifies with
  `UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, point)`. No certificate,
  no SPKI, no x509 parsing. The relay never sees a host secret.
- **Pairing code:** 12 characters from `ABCDEFGHJKMNPQRSTUVWXYZ23456789`, shown
  as `XXXX-XXXX-XXXX`; input normalised (uppercase, `-` and spaces removed);
  valid **10 minutes**; one use; stored as SHA-256.
- **Sign-in code:** 32 random bytes base64url; valid **60 s**; one use; one
  computer; redeemable only with that computer's host secret; stored as SHA-256.
- **Account session:** in memory, **30 days** (`2592000` s); cookie
  `__Host-cdash_sid=<sid>; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000; Secure`.
  Local password sessions keep `SESSION_TTL` (12 h) unchanged.
- **Agent timings:** check-in every **300 s**; dead tunnel noticed within
  about **60 s** (a WebSocket ping every **20 s**, given up after three
  silent intervals *(plan)*); redial backoff 1 s doubling, capped at
  **60 s**; state-file poll every **2 s** *(plan)*.
- **Account caps:** **20** computers, **5** unused pairing codes. Ended
  sign-ins kept **30 days**.
- **Agent files in `claude_dir`:** `cdash-remote.json` (written only with
  `write_atomic_private`, mode 0600), `cdash-remote.lock` (lock file; the
  state file is never locked).
- **Headers:** `X-Frame-Options: DENY` on every answer of both agent routers
  and of the relay's own answers; `Referrer-Policy: no-referrer` on
  `/auth/account`; `Access-Control-Allow-Origin: https://<relay-domain>` on
  `/api/health` of the relay-facing router and on no other answer of either
  agent router or of the relay. The page reads it with `mode: 'cors'` and
  `credentials: 'omit'`, so the relay's 502 (no such header) reads as a
  failure.
- **Opening:** no session → navigations get `302` to
  `https://<relay-domain>/open?host=<computer id>&next=<path and query>`;
  `/api/*` gets `401`. `next` is resolved with `reqwest::Url` against
  `https://<address>/`, kept only if the origin is unchanged; else `/`.
- **Relay-facing router:** one guard (account session), no `/login`, every
  non-GET/HEAD request needs `Origin` exactly `https://<address>`, and a
  WebSocket upgrade that carries an `Origin` needs exactly that too (the
  handlers' own `origin_allowed` would also pass the Tauri origins and
  `CDASH_PUBLIC_URL`); takes nothing from `Host`, `X-Forwarded-*` or `Cf-*`;
  no `guard_mw`, no `ConnectInfo`, never loopback.
- **Same-origin JSON** on the dialog's POSTs: `Json` extractor (415 on simple
  content types) plus `origin_allowed` (403 on a foreign `Origin`).
- **rustls provider:** aws-lc-rs only (already in the agent's tree via
  reqwest). The agent's `wss://` dial uses tokio-tungstenite's
  `rustls-tls-native-roots` feature, which must not switch on rustls's
  `ring` feature: with both providers compiled in, rustls panics when it
  picks a default. `ring` itself stays a direct dependency for keys.
- **Account-service calls:** `POST <url>/rest/v1/rpc/<function>`, JSON body of
  named arguments, header `apikey: <public key>` (exact header set confirmed in
  Task 0). Every function returns `jsonb`; a refusal is `{"error":"<reason>"}`
  with HTTP 200. Only an HTTP 200 with a parsable body is a *definite answer*;
  anything else is *unreachable* and changes nothing.
- **Hashes:** every stored secret or code is lowercase hex SHA-256 of its text
  as sent (a pairing code after normalising).
- **Server times:** `redeem_signin_code` returns `issued_at` and `check_in`
  returns `sessions_valid_from` as whole unix seconds from the database clock;
  the agent compares those two values only, never its own clock.
- **Function names** (SQL, schema `public`): `new_pairing_code()`,
  `pairing_code_owner(code)`, `link_computer(code, secret_hash, tunnel_key, hostname)`,
  `check_in(secret, signins)`, `redeem_signin_code(secret, code)`,
  `unlink_computer(secret)`, `address_for_key(tunnel_key)`,
  `issue_signin_code(computer)`, `sign_out()`, `sign_out_everywhere()`.
  Agent and relay functions are granted to `anon, authenticated`; owner
  functions to `authenticated` only. Every table has RLS on.
- **Sign-in on the page:** supabase-js with `flowType: 'pkce'`, providers
  `google` and `github`, return address exactly `https://<relay-domain>/`.
  "Sign out" = `sign_out()` then `auth.signOut({ scope: 'local' })`; "Sign out
  everywhere" = `sign_out_everywhere()` then `auth.signOut({ scope: 'global' })`.
  The account sign-in lives in `localStorage`, never a cookie.
- `clippy.toml` disallows `std::process::Command` and `tokio::process::Command`,
  tests included (`--all-targets`), so tests run the agent and relay
  in-process, never as child processes.
- **This container:** never stop, kill or restart the running `cdash-agent`,
  and never `pkill -f cdash` (the container restarts and every session dies).
  Anything started for a manual check gets its own port and `CLAUDE_DIR` and
  is stopped by PID. There is no Docker socket here: CI builds the relay
  image and validates the compose file, and the user starts the stack.
- **Cloudflare** (set up by the user at deployment, Task 11; no test talks
  to it): the relay domain is its own zone, so Universal SSL covers
  `<relay-domain>` and `*.<relay-domain>`; the relay's tunnel sends both
  names to `http://relay:8080`; no Cloudflare Access on them; Bot Fight Mode
  off. **Cloudflare caches by file extension** (its "Default cache behavior"
  page, read 2026-12-06): an answer to `/app.js`, `/style.css`, `/icon.png` and
  the like that has no `Cache-Control` is kept at the edge and served to every
  visitor whatever their cookies (200 for 120 min, 302 for 20, 404 for 3);
  `private`, `no-store`, `no-cache`, `max-age=0` or a `Set-Cookie` stop that.
  So no answer from the relay-facing router or the relay leaves without a
  `Cache-Control`.

## Review Focus

Failure modes the spec implies that no task's own tests would otherwise
catch. Each has a named test in the owning task.

1. **Supabase's default privileges.** Supabase grants new tables and
   functions in `public` to `anon` and `authenticated`. A forgotten `revoke`
   exposes pairing codes, sign-in codes or an owner-only function to anyone
   with the public key. The PGlite stub reproduces those default privileges,
   and `nothing_internal_is_reachable_with_the_public_key` walks every table and
   function in `public` (Task 1).
2. **A name is attacker-chosen text.** The hostname arrives from the agent and
   the owner can rename; the page renders it. SQL refuses control characters
   and caps at 64 (`a_name_is_trimmed_capped_and_free_of_control_characters`,
   Task 1); the page sets names with `textContent` only
   (`names_are_rendered_as_text`, Task 10).
3. **`Host` is not the agent's to trust.** On the relay-facing router `Host`
   arrives from the visitor in whatever spelling the relay matched, and
   Cloudflare adds `X-Forwarded-*` and `Cf-*`. Redirects and `next` must be
   built from the configured address, never from those headers
   (`the_host_header_never_steers_a_redirect`, Task 4).
4. **One connection, many computers.** `cloudflared` keeps its connections
   to the relay alive and reuses them across names. A relay that chose the
   computer once per connection would hand a second computer's visitors,
   cookies included, to the first. The relay routes every request by its own
   `Host`, matched without case, port or final dot
   (`two_computers_over_one_keep_alive_connection_each_reach_their_own`,
   `host_is_matched_without_case_port_or_final_dot`, Task 6).
5. **Connections outlive a dropped session.** A terminal WebSocket opened
   before "Sign out" stays open after the session is revoked, which is exactly
   what the 5-minute sign-out promise is about. When a check-in drops any
   session, the agent restarts its tunnel, which ends every stream open
   through the relay (WebSockets, event streams); browsers with valid
   sessions reconnect on their own
   (`dropping_a_session_closes_connections_already_open_through_the_relay`,
   Task 8).
6. **The relay sees everything, so it must repeat nothing.** Headers carry
   session cookies and URLs carry sign-in codes. Its log line is address,
   method, status and bytes only
   (`the_log_line_has_no_path_headers_or_body`, Task 6), and its 502 page
   carries no `Access-Control-Allow-Origin`, or every unlinked address would
   read as online on the page
   (`an_unknown_or_offline_address_gets_the_not_connected_page`, Task 6).
7. **Cloudflare's edge is a shared cache.** The guard's 302 for `/app.js`,
   requested by a stranger, would be served to the owner for 20 minutes and
   break the dashboard; an owner's answer on a cacheable extension would be
   served to strangers. Every answer on the relay-facing router carries a
   `Cache-Control` (`nothing_on_the_relay_router_is_left_cacheable`, Task 4),
   and so does every answer the relay makes itself
   (`the_page_is_served_on_the_relays_own_name`, Task 7).
8. **DNS rebinding reaches the link endpoints.** On a `none` or
   `trusted-proxy` chain, a page on an attacker's name that resolves to
   `127.0.0.1` passes the same-origin check (its `Origin` equals its `Host`)
   and could link the computer to the attacker's account. The `/api/remote/*`
   POSTs refuse such a `Host` there
   (`a_rebound_name_cannot_link_on_an_unguarded_chain`, Task 9).

## File Structure

```
supabase/
  migrations/20261205000000_remote_access.sql   tables, policies, functions
  checks/probe.sql                              Task 0 only, dropped after
test/
  support/supabase-stub.sql      roles, auth schema, default privileges
  support/pglite.mjs             fresh database per test + helpers
  account-sql.test.mjs           allow/deny per function
  remote-dialog.test.mjs         dialog status text
  relay-page.test.mjs            page state, open-flow parsing, names
crates/agent/
  src/account/mod.rs             Account, RemoteStatus, spawn (supervisor)
  src/account/config.rs          AccountConfig, Timing
  src/account/state.rs           LinkState, paths, load/save/delete
  src/account/service.rs         Service: the agent's RPC calls
  src/account/link.rs            whose, link, unlink, cli_link
  src/account/sessions.rs        AccountSessions
  src/account/web.rs             relay_router, /auth/account, safe_next, origin layer
  src/account/tunnel.rs          run: connect, yamux server, serve_streams, redial, close codes
  src/account/checkin.rs         check_in_once
  src/http/serve.rs              Config.account, frame_deny on both routers, spawn
  src/http/routes.rs             /api/remote*, post_logout relay branch
  src/collect/ctx.rs             Ctx.account OnceLock
  src/main.rs                    `link <code>` sub-command
  tests/common/fake_account.rs   in-test account service
  tests/remote_link.rs  remote_router.rs  remote_checkin.rs
  tests/remote_tunnel.rs  remote_dialog.rs  tests/common/tcp_proxy.rs
crates/tunnel/                   cdash-tunnel, shared by agent and relay
  Cargo.toml
  src/lib.rs                     messages, close codes, sign/verify, pump, connect, serve_streams
crates/relay/
  Cargo.toml
  Dockerfile                     build stage + distroless runtime, context = repo root
  src/main.rs                    env → RelayConfig, bind LISTEN
  src/lib.rs                     RelayConfig, Limits, Log, run
  src/route.rs                   host_of, per-request routing, proxy, 502 page, log line
  src/tunnel.rs                  /tunnel/1: upgrade, opening, yamux client, register
  src/tunnels.rs                 Tunnels registry, recheck, key memory
  src/directory.rs               Directory (address_for_key)
  src/page.rs                    page routes, /config.json
  page/index.html  page/app.js  page/state.js  page/style.css
  page/vendor/supabase.js  page/vendor/README.md
  tests/common/mod.rs            FakeDirectory, start_relay, new_key, fake_agent, Visitor
  tests/relay.rs
deploy/relay/compose.yml         relay + its own cloudflared, own network, no ports
deploy/relay/.env.example        RELAY_DOMAIN, ACCOUNT_URL, ACCOUNT_KEY, TUNNEL_TOKEN
public/remote.js  public/index.html  public/app.js (wiring only)
docs/relay.md                    Cloudflare, the relay stack, the Supabase project
Cargo.toml (workspace members)  package.json (+ lock)  .github/workflows/ci.yml
```

---

### Task 0: Check the assumptions on a real Supabase project

The spec's four checks, on the user's project: a function callable with the
public key, the table rules, a Google sign-in returning to a page, and a
function reading the caller's `session_id`. Needs the user: the project's URL
and public key, Google and GitHub sign-in switched on (each with its OAuth
client from Google Cloud or GitHub), `http://localhost:8765/`
in the redirect allow list for the check, and `probe.sql` run in the SQL
editor. Tasks 1–11 go ahead without this task; a failed check changes
Tasks 1–3 before they merge.

**Files:**
- Create (throwaway, deleted in Step 4): `supabase/checks/probe.sql`,
  `scripts/supabase-probe.mjs`
- Modify: the spec (a results note under Constraints)

**Interfaces:**
- Consumes: `crates/relay/page/vendor/supabase.js` (Task 7 Step 1; do that
  step first if it is not done).
- Produces: the header set for RPC calls; whether a user's token carries
  `session_id` and a numeric `iat` that `auth.jwt()` sees; Supabase's default
  privileges on new tables and functions.

- [ ] **Step 1: Write `probe.sql`:** table `probe_rows(owner uuid)` with RLS on
  and a select policy `owner = auth.uid()`; `public.probe() returns jsonb`,
  security invoker (so `current_user` is the caller's role), returning
  `current_user`, `auth.uid()`, `auth.jwt()->>'session_id'`,
  `auth.jwt()->>'iat'`, `has_table_privilege('anon', 'public.probe_rows', 'select')`
  and `has_function_privilege('anon', 'public.probe_default()', 'execute')`,
  where `probe_default()` is a second function on which only `revoke execute
  … from public` has run (true means new functions are also granted to `anon`
  directly). `probe()` itself: `revoke execute … from public`, then grant to
  `anon, authenticated`.
- [ ] **Step 2: Write `scripts/supabase-probe.mjs <url> <key>`** (Node 22, no
  dependencies) printing PASS/FAIL for:
  (a) `POST /rest/v1/rpc/probe` with only `apikey` → 200, role `anon`;
  (b) the same plus `Authorization: Bearer <key>` → record the status;
  (c) `GET /rest/v1/probe_rows` with only `apikey` → `[]`;
  (d) it serves `http://localhost:8765/`: a page with the vendored library
  (`flowType: 'pkce'`) and "Sign in with Google"; after the return the page
  calls `probe` and posts the result back to the script: the return URL
  carried `?code=`, role `authenticated`, `uid` = the token's `sub`,
  `session_id` non-empty and equal to the token's, `iat` numeric;
  (e) the two default-privilege answers.
- [ ] **Step 3: Run it;** the user opens `http://localhost:8765/` in a browser
  that reaches this machine and signs in with Google. This container's
  Chromium cannot start until its sandbox is switched off in the Playwright
  MCP settings (ask the user first); the dashboard's browser view can then
  show that tab to the user. Expected: (a), (c), (d) PASS. Any FAIL: stop and
  report. If (e) differs from the PGlite stub's default privileges, make the
  stub match and rerun `node --test test/account-sql.test.mjs`.
- [ ] **Step 4: Clean up and record.** The user removes `localhost:8765` from
  the allow list and runs `drop function public.probe(), public.probe_default();
  drop table public.probe_rows;`. Add "Checked on a real Supabase project,
  <date>" under the spec's Constraints with the results and the header set.
  Delete `scripts/supabase-probe.mjs` and `supabase/checks/`.
- [ ] **Step 5: Commit** the spec note.

---

### Task 1: Account service SQL — computers, pairing, link, check-in, unlink, lookup

**Files:**
- Create: `supabase/migrations/20261205000000_remote_access.sql`,
  `test/support/supabase-stub.sql`, `test/support/pglite.mjs`,
  `test/account-sql.test.mjs`
- Modify: `package.json` (devDependency `"@electric-sql/pglite": "0.6.1"`),
  add `package-lock.json`, `.github/workflows/ci.yml` (`- run: npm ci`
  before `npm test`)

**Interfaces:**
- Produces tables `accounts(id uuid pk references auth.users on delete cascade, sessions_valid_from timestamptz not null default 'epoch')`,
  `computers(id uuid pk, owner uuid not null references auth.users on delete cascade, name text, address text unique, secret_hash text unique, tunnel_key text unique, created_at, last_seen)`,
  `pairing_codes(hash text pk, account uuid not null references auth.users on delete cascade, expires_at)`.
  A deleted account takes its computers with it, so they read "not linked"
  at their next check-in instead of staying linked to nobody.
- Produces functions (all `returns jsonb`, `security definer`,
  `set search_path = public, extensions, pg_temp`, pgcrypto called as
  `extensions.digest` / `extensions.gen_random_bytes`):
  - `new_pairing_code()` → `{"code":"ABCD-EFGH-JKMN"}` | `{"error":"cap_codes"|"cap_computers"}`
  - `pairing_code_owner(code text)` → `{"email":…}` | `{"error":"bad_code"}`
  - `link_computer(code text, secret_hash text, tunnel_key text, hostname text)` → `{"id":…,"address":"<label>"}` | `{"error":"bad_code"|"cap_computers"|"bad_name"|"key_taken"}`
  - `check_in(secret text, signins text[])` → `{"linked":true,"name":…,"sessions_valid_from":<unix>,"ended":[…]}` | `{"linked":false}`
  - `unlink_computer(secret text)` → `{"ok":true}` | `{"linked":false}`
  - `address_for_key(tunnel_key text)` → `{"address":"<label>"}` | `{"address":null}`
- Table access for `authenticated`: `select (id, name, address, created_at, last_seen)`
  and `update (name)` and `delete` on own `computers` rows; nothing else on
  any table for anyone.

- [ ] **Step 1: Write the stub and helper.** `supabase-stub.sql`: roles
  `anon`, `authenticated` (nologin); schemas `auth`, `extensions`;
  `create extension pgcrypto with schema extensions`; `auth.users(id uuid pk, email text)`;
  `auth.jwt()` reading `request.jwt.claims`, `auth.uid()` from its `sub`
  (as in Supabase); and Supabase's default privileges:
  `alter default privileges in schema public grant all on tables, functions, sequences to anon, authenticated;`
  plus `grant usage on schema public to anon, authenticated`.
  `pglite.mjs` exports `freshDb()` (stub + migration, one PGlite per test,
  each made with `new PGlite({ extensions: { pgcrypto } })` from
  `@electric-sql/pglite/contrib/pgcrypto`, or `create extension` fails),
  `user(db, email)` → uuid, `me(uid, session_id = 's1', iat = <now>)` → claims,
  `as(db, who, sql, params)` with `who` = `'anon'` or claims (sets
  `request.jwt.claims`, `set role`, runs, `reset role`), and
  `rpc(db, who, fn, args)` = `as` on `select public.<fn>(<named args>)`,
  returning the jsonb result.
- [ ] **Step 2: Write failing tests** in `test/account-sql.test.mjs`:

```js
test('a signed-in user gets a pairing code; anon does not', async () => {
  const db = await freshDb(); const u = await user(db, 'a@x.test');
  const r = await rpc(db, me(u), 'new_pairing_code');
  assert.match(r.code, /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
  await assert.rejects(rpc(db, 'anon', 'new_pairing_code'), /permission denied/);
});
test('whose code: the owner email for a live code, bad_code otherwise', async () => {
  // live code (any case, with/without dashes) -> {email:'a@x.test'};
  // expired (expires_at moved back 11 min) -> {error:'bad_code'}; random -> bad_code
});
test('link uses the code once and returns a 10-character address', async () => {
  const r = await rpc(db, 'anon', 'link_computer', { code, secret_hash: H1, tunnel_key: K1, hostname: 'cdash-asus' });
  assert.match(r.address, /^[a-z0-9]{10}$/);
  assert.deepEqual(await rpc(db, 'anon', 'link_computer', { code, secret_hash: H2, tunnel_key: K2, hostname: 'x' }), { error: 'bad_code' });
});
test('caps: 5 unused codes, 20 computers', async () => {
  // 6th unused code -> cap_codes; an expired code does not count;
  // 20 computers -> cap_computers on both functions, link_computer even with a
  // spare code made before the 20th; deleting a computer frees its place
});
test('check in: linked answer, ended sign-ins, last_seen stamped; unknown secret -> linked false', async () => {});
test('unlink deletes only the caller computer', async () => {});
test('address_for_key maps a key to its label and nothing else', async () => {});
test('an owner reads, renames and deletes own computers only and never sees secret_hash', async () => {
  await assert.rejects(as(db, me(u), 'select secret_hash from computers'), /permission denied/);
  // other owner's row invisible; update of address refused; update of name allowed
});
test('a_name_is_trimmed_capped_and_free_of_control_characters', async () => {
  // hostname ' a\nb ' -> bad_name; 'x'.repeat(65) -> stored as 64 chars; owner rename to '\u0007' refused
});
test('nothing_internal_is_reachable_with_the_public_key', async () => {
  // every table in public: anon select/insert/update/delete -> permission denied;
  //   authenticated likewise, except its column grants on computers
  // every function in public: has_function_privilege('anon', oid, 'execute') is
  //   true exactly for pairing_code_owner, link_computer, check_in,
  //   unlink_computer, address_for_key; for 'authenticated', those plus new_pairing_code
});
```

- [ ] **Step 3: Run** `npm ci && node --test test/account-sql.test.mjs`.
  Expected: FAIL (migration file missing).
- [ ] **Step 4: Write the migration** to the interfaces above. Rules the tests
  do not fully pin down: every function that checks a cap first takes
  `select … from accounts where id = <account> for update` (row created on
  demand) so two links for one account run one after the other;
  `revoke all on all tables in schema
  public from anon, authenticated` then the column grants above; every
  function gets `revoke execute … from public, anon, authenticated` then its
  one grant; secrets and codes are compared by hash only.
- [ ] **Step 5: Run** `npm test`. Expected: all pass, including the 27
  existing files.
- [ ] **Step 6: Commit** `feat(account): account service tables and link functions`.

---

### Task 2: Account service SQL — sign-in codes and sign-out

**Files:**
- Modify: `supabase/migrations/20261205000000_remote_access.sql`,
  `test/account-sql.test.mjs`

**Interfaces:**
- Produces tables `signin_codes(hash text pk, computer uuid not null references computers on delete cascade, account uuid, session_id text, issued_at, expires_at)`,
  `ended_signins(account uuid, session_id text, ended_at, primary key(account, session_id))`.
- Produces `issue_signin_code(computer uuid)` → `{"code":…,"address":"<label>"}` | `{"error":"not_yours"|"signed_out"}`;
  `redeem_signin_code(secret text, code text)` → `{"signin":"<session_id>","issued_at":<unix>}` | `{"error":"bad_code"|"signed_out"}`;
  `sign_out()` → `{"ok":true}`; `sign_out_everywhere()` → `{"ok":true}`.

- [ ] **Step 1: Write failing tests:**

```js
test('an owner gets a sign-in code for own computer only', async () => {
  assert.deepEqual(await rpc(db, me(other), 'issue_signin_code', { computer: id }), { error: 'not_yours' });
});
test('redeem works once, only with that computer secret, within 60 s', async () => {
  const { code } = await rpc(db, me(u, 's1'), 'issue_signin_code', { computer: id });
  assert.deepEqual(await rpc(db, 'anon', 'redeem_signin_code', { secret: S_OTHER, code }), { error: 'bad_code' });
  const ok = await rpc(db, 'anon', 'redeem_signin_code', { secret: S1, code });
  assert.equal(ok.signin, 's1'); assert.equal(typeof ok.issued_at, 'number');
  assert.deepEqual(await rpc(db, 'anon', 'redeem_signin_code', { secret: S1, code }), { error: 'bad_code' });
  // a code whose expires_at is moved 61 s back -> bad_code
});
test('a signed-out sign-in can neither issue nor redeem', async () => {
  // issue as s1, then sign_out() as s1 -> redeem -> {error:'signed_out'}; issue as s1 -> signed_out
  // check_in(secret, ['s1','s2']) -> ended == ['s1']
});
test('sign out everywhere refuses older tokens and older codes', async () => {
  // code issued, then sign_out_everywhere() -> redeem -> signed_out;
  // a token with iat before sessions_valid_from -> issue -> signed_out;
  // check_in returns sessions_valid_from >= the call time
});
test('ended sign-ins older than 30 days are pruned', async () => {});
```

  Extend `nothing_internal_is_reachable_with_the_public_key`: the two new
  tables; `redeem_signin_code` joins the anon list; `issue_signin_code`,
  `sign_out` and `sign_out_everywhere` join the authenticated-only list.
- [ ] **Step 2: Run** `node --test test/account-sql.test.mjs`. Expected: the
  new tests FAIL.
- [ ] **Step 3: Implement.** `issue_signin_code` reads `auth.jwt()->>'session_id'`
  and `auth.jwt()->>'iat'`; refuses with `signed_out` if either is missing,
  that session is in `ended_signins` or
  `iat < extract(epoch from sessions_valid_from)`. `redeem_signin_code`
  finds the computer by the secret's hash and deletes the row matching both
  that computer and the code's hash, whatever the outcome (one use), then
  checks expiry, the ended list and `issued_at >= sessions_valid_from`. An
  unknown secret, or a code for another computer, is `bad_code` and deletes
  nothing: the test above needs the code to survive a wrong secret. `sign_out` inserts the
  caller's `session_id` into `ended_signins` and prunes rows older than 30
  days. `sign_out_everywhere` sets `sessions_valid_from = now()`.
- [ ] **Step 4: Run** `npm test`. Expected: all pass.
- [ ] **Step 5: Commit** `feat(account): one-time sign-in codes and sign-out`.

---

### Task 3: Agent — configuration, state, service client, linking, `cdash-agent link`

**Files:**
- Create: `crates/agent/src/account/{mod.rs,config.rs,state.rs,service.rs,link.rs}`,
  `crates/agent/tests/common/fake_account.rs`, `crates/agent/tests/remote_link.rs`
- Modify: `crates/agent/src/lib.rs` (`pub mod account;`),
  `crates/agent/src/http/serve.rs` (`Config.account`, `from_env`),
  `crates/agent/src/main.rs` (`Some("link")`, usage string),
  every `Config { … }` literal: `crates/agent/tests/{auth,password,opencode}_integration.rs`,
  tests in `serve.rs`, `crates/tauri-app/src/lib.rs` `server_config()`
  (`account: AccountConfig::from_env()`),
  `crates/agent/Cargo.toml` (feature `system` on the existing `rustix`;
  `ring` is already a dependency)

**Interfaces:**

```rust
// config.rs
#[derive(Clone)]
pub struct AccountConfig {
    pub relay_domain: String,
    pub relay_url: String, // CDASH_RELAY_URL, default wss://<relay_domain>/tunnel/1
    pub service_url: String,
    pub service_key: String,
    pub timing: Timing,
}
#[derive(Clone)]
pub struct Timing { pub poll: Duration, pub check_in: Duration, pub redial_max: Duration, pub keepalive: Duration }
impl Default for Timing  // 2 s, 300 s, 60 s, 20 s
impl AccountConfig { pub fn from_env() -> Option<AccountConfig> }
pub const UNAVAILABLE: &str = "Remote access is not available in this build.";

// state.rs
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct LinkState { pub computer_id: String, pub address: String, pub owner_email: String,
                       pub host_secret: String, pub tunnel_key_pkcs8: String } // base64url-no-pad
pub fn state_path(claude_dir: &Path) -> PathBuf  // cdash-remote.json
pub fn lock_path(claude_dir: &Path) -> PathBuf   // cdash-remote.lock
pub fn load(claude_dir: &Path) -> std::io::Result<Option<LinkState>>
pub async fn save(claude_dir: &Path, s: &LinkState) -> std::io::Result<()>
pub async fn delete(claude_dir: &Path) -> std::io::Result<()>

// service.rs
pub struct Service { /* reqwest::Client, url, key */ }
#[derive(Debug)] pub enum ServiceError { Unreachable(String), Refused(String) }
pub struct Linked { pub computer_id: String, pub label: String }
pub struct CheckIn { pub linked: bool, pub name: Option<String>, pub sessions_valid_from: i64, pub ended: Vec<String> }
pub struct Redeemed { pub signin: String, pub issued_at: i64 }
impl Service {
    pub fn new(cfg: &AccountConfig) -> Service;
    pub async fn whose_code(&self, code: &str) -> Result<String, ServiceError>;
    pub async fn link(&self, code: &str, secret_hash: &str, tunnel_key: &str, hostname: &str) -> Result<Linked, ServiceError>;
    pub async fn check_in(&self, secret: &str, signins: &[String]) -> Result<CheckIn, ServiceError>;
    pub async fn redeem(&self, secret: &str, code: &str) -> Result<Redeemed, ServiceError>;
    pub async fn unlink(&self, secret: &str) -> Result<(), ServiceError>;
}

// mod.rs (grows in Tasks 4, 5, 8)
pub struct Account { pub cfg: AccountConfig, pub claude_dir: PathBuf, pub service: Service, /* … */ }
impl Account { pub fn new(cfg: AccountConfig, claude_dir: PathBuf) -> Arc<Account> }

// link.rs
#[derive(Debug)] pub enum LinkError { AlreadyLinked, BadCode, Cap(String), Unreachable(String), Io(std::io::Error) }
pub async fn whose(a: &Account, code: &str) -> Result<String, LinkError>;
pub async fn link(a: &Account, code: &str, hostname: &str) -> Result<LinkState, LinkError>;
pub async fn unlink(a: &Account) -> Result<(), LinkError>;
pub async fn cli_link(cfg: Option<AccountConfig>, claude_dir: PathBuf, code: &str,
                      answer: &mut dyn std::io::BufRead, out: &mut dyn std::io::Write) -> i32;
```

`fake_account.rs` produces `pub async fn start() -> FakeAccount` (an axum
server on `127.0.0.1:0` answering the RPC paths from in-memory state) with
`config(&self, relay_domain) -> AccountConfig`, `pairing_code(&self, email) -> String`,
`issue_signin_code(&self, computer_id, signin) -> String`, `remove(&self, computer_id)`,
`end_signin(&self, id)`, `set_valid_from(&self, unix)`, `set_down(&self, bool)`
(answers 503), `last_link(&self) -> Option<LinkCall>`. It mirrors the SQL
contract, not its code.

- [ ] **Step 1: Write failing tests** in `tests/remote_link.rs`:

```rust
#[tokio::test]
async fn link_saves_private_state_and_sends_only_the_secret_hash() {
    let fake = fake_account::start().await;
    let code = fake.pairing_code("owner@example.test");
    let dir = tempdir("link-ok");
    let a = Account::new(fake.config("relay.test"), dir.clone());
    assert_eq!(link::whose(&a, &code).await.unwrap(), "owner@example.test");
    let st = link::link(&a, &code, "cdash-asus").await.unwrap();
    assert_eq!(st.address.len(), "0123456789.relay.test".len());
    assert!(st.address.ends_with(".relay.test"));
    let mode = std::fs::metadata(state::state_path(&dir)).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600);
    let sent = fake.last_link().unwrap();
    assert_eq!(sent.secret_hash, sha256_hex(st.host_secret.as_bytes()));
    assert!(!format!("{sent:?}").contains(&st.host_secret));
    assert_eq!(sent.hostname, "cdash-asus");
}
#[tokio::test] async fn a_wrong_or_used_code_is_refused_and_writes_nothing() {}
#[tokio::test] async fn a_cap_refusal_names_the_cap() {}
#[tokio::test] async fn a_linked_computer_must_unlink_before_linking_again() {
    // second link -> Err(LinkError::AlreadyLinked) and the fake saw no second call
}
#[tokio::test] async fn unlink_tells_the_service_and_deletes_state() {}
#[tokio::test] async fn cli_link_shows_the_email_and_links_only_on_yes() {
    // answer "n\n" -> exit 1, no state; answer "y\n" -> exit 0, state saved,
    // output contains "owner@example.test" and the address;
    // a bad code -> exit 1, output contains "get a new code"
}
#[tokio::test] async fn without_configuration_cli_link_says_unavailable() {
    // cli_link(None, …) -> exit 2, output == UNAVAILABLE + "\n"
}
```

- [ ] **Step 2: Run** `cargo test -p cdash-agent --test remote_link`.
  Expected: FAIL to compile (module missing).
- [ ] **Step 3: Implement** to the interfaces. `link` refuses before any
  network call when `state::load` finds a state; makes the host secret with
  `getrandom::fill`, the tunnel key with
  `EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &SystemRandom::new())`
  (as `Vapid::generate` does), sends `sha256_hex(host_secret)`,
  `base64url(pair.public_key().as_ref())`, the hostname
  (`rustix::system::uname().nodename()`; the agent has no hostname source
  yet), saves `address = format!("{label}.{relay_domain}")`. `Service` maps
  HTTP 200 + `{"error":…}` to `Refused`, everything else to `Unreachable`.
- [ ] **Step 4: Wire `main.rs`:** `Some("link") =>` read the code from
  `std::env::args().nth(2)` (missing → usage, exit 2), `claude_dir` as
  `Config::from_env` does, `std::process::exit(cli_link(...).await)`. Usage
  string becomes `usage: cdash-agent [set-password | link <code>]`.
- [ ] **Step 5: Run** `cargo test -p cdash-agent` and
  `cargo clippy --all-targets --locked -- -D warnings -D clippy::disallowed_types`.
  Expected: pass, including existing tests with the new `account: None` field.
- [ ] **Step 6: Commit** `feat(agent): link a computer to an account`.

---

### Task 4: Agent — account sessions and the relay-facing router

**Files:**
- Create: `crates/agent/src/account/{sessions.rs,web.rs}`, `crates/agent/tests/remote_router.rs`
- Modify: `crates/agent/src/http/serve.rs` (`frame_deny` layer on `router()`),
  `crates/agent/src/http/routes.rs` (`post_logout` relay branch),
  `crates/agent/src/account/mod.rs` (`Account.sessions`)

**Interfaces:**

```rust
// sessions.rs
pub const ACCOUNT_SESSION_TTL: Duration = Duration::from_secs(30 * 24 * 60 * 60);
#[derive(Default)] pub struct AccountSessions { /* Mutex<HashMap<sid, Grant { expires: Instant, signin: String, issued_at: i64 }>> */ }
impl AccountSessions {
    pub fn mint(&self, signin: &str, issued_at: i64) -> String;   // same sid format as Sessions
    pub fn is_valid(&self, sid: &str) -> bool;
    pub fn revoke(&self, sid: &str);
    pub fn signins(&self) -> Vec<String>;                        // distinct
    pub fn drop_ended(&self, ended: &[String], valid_from: i64) -> usize;
    pub fn clear(&self);
}

// web.rs
#[derive(Clone)] pub struct RelayVisit { pub sessions: Arc<AccountSessions>, pub home: String } // home = https://<relay-domain>/
pub fn relay_router(ctx: Arc<Ctx>, account: Arc<Account>, state: &LinkState) -> axum::Router;
pub fn safe_next(address: &str, next: Option<&str>) -> String;     // absolute https URL
async fn get_auth_account(/* Query{code,next}, Extension */) -> Response;

// serve.rs
pub async fn frame_deny(req: axum::extract::Request, next: axum::middleware::Next) -> Response;
```

`relay_router` = `/api/health` (plus
`Access-Control-Allow-Origin: https://<relay-domain>`, on this route of this
router only) and `GET /auth/account` unguarded, then `guarded_router()` plus
the `embedded_asset` fallback behind an account-guard middleware, then an
Origin middleware (every non-GET/HEAD request, and any WebSocket upgrade
that carries an `Origin`, needs exactly `https://<address>`),
`Extension(RelayVisit)`, `frame_deny` and a `no_store` layer over everything
(`Cache-Control: no-store` on any answer whose `Cache-Control` is missing or
has none of `private`, `no-store`, `no-cache`, so a later route's bare
`max-age` cannot reach Cloudflare's cache; the assets' `no-cache` and chat
media's `private` pass through unchanged). `post_logout` takes
`Option<Extension<RelayVisit>>`: when present it revokes the account session
from the `__Host-cdash_sid` cookie, clears it, and answers `{"ok":true,"home":…}`.

- [ ] **Step 1: Write failing tests.** Serve `relay_router` on a plain
  `127.0.0.1:0` listener with `axum::serve` (the tunnel comes in Task 8);
  reqwest with redirects off; `ADDR = "abcdefghij.relay.test"`.

```rust
#[tokio::test] async fn page_load_without_session_redirects_to_the_relay_open_page() {
    let r = get(&h, "/sessions?x=1", None).await;
    assert_eq!(r.status(), 302);
    assert_eq!(loc(&r), format!("https://relay.test/open?host={ID}&next=%2Fsessions%3Fx%3D1"));
    assert_eq!(get(&h, "/api/sessions", None).await.status(), 401);
    // no login page on this router: /login is one more page that needs a session
    assert_eq!(loc(&get(&h, "/login", None).await), format!("https://relay.test/open?host={ID}&next=%2Flogin"));
}
#[tokio::test] async fn auth_account_redeems_once_sets_a_host_cookie_and_redirects_to_next() {
    let code = h.fake.issue_signin_code(ID, "s1");
    let r = get(&h, &format!("/auth/account?code={code}&next=%2Fx"), None).await;
    assert_eq!(r.status(), 302);
    assert_eq!(loc(&r), format!("https://{ADDR}/x"));
    assert_eq!(r.headers()["referrer-policy"], "no-referrer");
    let c = r.headers()["set-cookie"].to_str().unwrap();
    assert!(c.starts_with("__Host-cdash_sid=") && c.contains("Secure") && c.contains("Max-Age=2592000"));
    assert_eq!(get(&h, "/api/sessions", Some(cookie(c))).await.status(), 200);
    let again = get(&h, &format!("/auth/account?code={code}&next=%2Fx"), None).await;
    assert_eq!(again.status(), 200);
    assert!(again.headers().get("location").is_none());
    assert!(again.text().await.unwrap().contains("Try again"));
}
#[test] fn next_that_leaves_the_computer_becomes_root() {
    for n in ["//evil.test/", "/\t/evil.test", "/\n/evil.test", "/\\evil.test",
              "https://evil.test/", "javascript:alert(1)", ""] {
        assert_eq!(safe_next(ADDR, Some(n)), format!("https://{ADDR}/"), "{n:?}");
    }
    assert_eq!(safe_next(ADDR, Some("/a?b=1")), format!("https://{ADDR}/a?b=1"));
    assert_eq!(safe_next(ADDR, None), format!("https://{ADDR}/"));
}
#[tokio::test] async fn every_answer_carries_x_frame_options_deny_on_both_routers() {
    // relay router: "/", "/api/health", "/auth/account?code=x", "/nope", "/api/sessions"
    // local router (serve() with GuardKind::Password): "/login", "/api/health", "/", "/api/sessions"
    // each: headers["x-frame-options"] == "DENY"
}
#[tokio::test] async fn post_needs_the_computers_own_origin_on_the_relay_router() {
    // with a session, POST /api/logout {} : Origin https://evil.test -> 403,
    // no Origin -> 403, Origin https://<ADDR> -> 200 with body.home == "https://relay.test/"
    // and the cookie then gets 401 on /api/sessions.
    // local router (GuardKind::None): POST /api/logout {} without Origin -> 200
}
#[tokio::test] async fn a_websocket_from_another_origin_is_refused_on_the_relay_router() {
    // with a session, GET /api/term with the WebSocket upgrade headers and Host: <ADDR>:
    // Origin https://evil.test -> 403; Origin http://tauri.localhost -> 403
    // (origin_allowed alone would pass it); Origin https://<ADDR> -> not 403
}
#[tokio::test] async fn health_is_readable_by_the_relay_domain_on_the_relay_router_only() {
    // relay router /api/health -> 200 {"ok":true},
    //   access-control-allow-origin == "https://relay.test";
    // relay router "/", "/api/sessions", "/auth/account?code=x" -> no such header;
    // local router /api/health -> no such header
}
#[tokio::test] async fn nothing_on_the_relay_router_is_left_cacheable() {
    // Cloudflare would keep these at the edge and serve them to everyone (Review Focus 7).
    // without a session: "/app.js" (302), "/api/sessions" (401), "/auth/account?code=x" (200 page);
    // with a session: "/app.js", "/api/sessions", "/nope";
    // each: headers["cache-control"] is one of "no-store", "no-cache", or starts with "private";
    // the layer around a handler that answers "max-age=60" -> "no-store"
}
#[tokio::test] async fn the_host_header_never_steers_a_redirect() {
    // GET / with Host: evil.test and X-Forwarded-Host: evil.test
    //   -> Location starts "https://relay.test/open?host="
    // /auth/account with a valid code and the same headers -> Location == https://<ADDR>/
}
```

- [ ] **Step 2: Run** `cargo test -p cdash-agent --test remote_router`. Expected: FAIL to compile.
- [ ] **Step 3: Implement.** `get_auth_account` redeems through
  `account.service.redeem(host_secret, code)`; a definite refusal or an
  unreachable service both give a 200 HTML page with the error and a
  "Try again" link to `https://<relay-domain>/open?host=<id>&next=<next>`,
  never a redirect. Add `frame_deny` to `router()` in `serve.rs` as the
  outermost layer of the merged router.
- [ ] **Step 4: Check** `grep -rn ConnectInfo crates/agent/src` lists only
  `auth/layer.rs` and `chat/hook.rs`; the relay router uses neither.
- [ ] **Step 5: Run** `cargo test -p cdash-agent` (the `UNAUTH_PATHS` test
  `the_unauthenticated_surface_is_exactly_the_three_exceptions` must still pass).
- [ ] **Step 6: Commit** `feat(agent): account sessions and the relay-facing router`.

---

### Task 5: Agent — check-in, state-file watch, one agent per state directory

**Files:**
- Create: `crates/agent/src/account/checkin.rs`, `crates/agent/tests/remote_checkin.rs`
- Modify: `crates/agent/src/account/mod.rs` (`RemoteStatus`, supervisor `spawn`),
  `crates/agent/src/collect/ctx.rs` (`pub account: std::sync::OnceLock<Arc<Account>>`),
  `crates/agent/src/http/serve.rs` (`serve()` creates the `Account` when
  `cfg.account` is `Some`, sets `ctx.account`, calls `spawn`)

**Interfaces:**

```rust
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum RemoteStatus { NotLinked, OtherAgent, Connecting, Online, ReplacedElsewhere,
                        Error { reason: String } }
// Account gains: pub status: tokio::sync::watch::Sender<RemoteStatus>, pub use_here: tokio::sync::Notify
pub fn spawn(account: Arc<Account>, ctx: Arc<Ctx>, stop: tokio::sync::watch::Receiver<bool>);
// checkin.rs
pub enum CheckOutcome { Kept { dropped: usize }, Removed }
pub async fn check_in_once(a: &Account, st: &LinkState) -> Result<CheckOutcome, ServiceError>;
```

Supervisor loop, every `timing.poll`: try a non-blocking exclusive
`rustix::fs::flock` on `cdash-remote.lock` if not held (not held →
`OtherAgent`); load the state (none → `NotLinked`, stop any tunnel); linked
and lock held → ensure the tunnel task runs (Task 8; until then status stays
`Connecting`); every `timing.check_in` run `check_in_once`. `Removed` → stop
the tunnel, `sessions.clear()`, `state::delete`, `NotLinked`. `dropped > 0` →
restart the tunnel (Task 8). A corrupt state file → `Error { reason }`, no
panic, nothing deleted. `drop_ended` drops a session whose sign-in is in
`ended` or whose `issued_at <= valid_from`: both are whole seconds, so `<`
would keep a session opened in the same second before "Sign out everywhere";
`<=` costs at most one silent re-open.

- [ ] **Step 1: Write failing tests:**

```rust
#[tokio::test] async fn check_in_drops_sessions_from_ended_signins_and_before_valid_from() {
    let a_sid = a.sessions.mint("a", 100);
    let b_sid = a.sessions.mint("b", 200);
    let c_sid = a.sessions.mint("c", 300);
    let d_sid = a.sessions.mint("d", 250);   // same second as "sign out everywhere"
    fake.end_signin("a"); fake.set_valid_from(250);
    let out = check_in_once(&a, &st).await.unwrap();
    assert!(matches!(out, CheckOutcome::Kept { dropped: 3 }));
    assert!(!a.sessions.is_valid(&a_sid) && !a.sessions.is_valid(&b_sid) && !a.sessions.is_valid(&d_sid));
    assert!(a.sessions.is_valid(&c_sid));
}
#[tokio::test] async fn a_network_error_at_check_in_changes_nothing() {
    // fake.set_down(true): Err(Unreachable); sessions intact; state file still there
}
#[tokio::test] async fn a_removed_computer_deletes_state_and_ends_sessions() {}
#[tokio::test] async fn a_link_from_the_cli_while_the_agent_runs_is_picked_up() {
    // spawn with poll = 50 ms and no state -> NotLinked; link::link(...) from a second
    // Account on the same dir -> status leaves NotLinked within 2 s
}
#[tokio::test] async fn only_one_agent_per_state_directory_runs_the_tunnel() {
    // two Accounts on one dir, both spawned: exactly one is OtherAgent;
    // stop the other's supervisor -> the first leaves OtherAgent within 2 s
}
#[tokio::test] async fn a_corrupt_state_file_is_reported_not_deleted() {}
```

- [ ] **Step 2: Run** `cargo test -p cdash-agent --test remote_checkin`. Expected: FAIL.
- [ ] **Step 3: Implement** to the interfaces. The lock file handle lives as
  long as the supervisor; dropping it on stop frees the lock.
- [ ] **Step 4: Run** `cargo test -p cdash-agent`. Expected: pass.
- [ ] **Step 5: Commit** `feat(agent): check in with the account service`.

---

### Task 6: Relay — WebSocket tunnels and per-request `Host` routing

**Files:**
- Create: `crates/tunnel/{Cargo.toml,src/lib.rs}`,
  `crates/relay/{Cargo.toml,src/lib.rs,src/route.rs,src/tunnel.rs,src/tunnels.rs,src/directory.rs}`,
  `crates/relay/tests/{common/mod.rs,relay.rs}`
- Modify: root `Cargo.toml` (`members += "crates/tunnel", "crates/relay"`)

**Interfaces:**

```rust
// cdash-tunnel: crates/tunnel/src/lib.rs (both ends of the tunnel)
pub const PATH: &str = "/tunnel/1";
pub const MAX_TEXT: usize = 16384;
pub const BAD_OPENING: u16 = 4000;
pub const REPLACED: u16 = 4001;
pub const UNKNOWN_KEY: u16 = 4002;
pub const SERVICE_DOWN: u16 = 4003;
#[derive(Serialize, Deserialize)] pub struct Nonce { pub nonce: String }
#[derive(Serialize, Deserialize)] pub struct Proof { pub key: String, pub sig: String }
#[derive(Serialize, Deserialize)] pub struct Assigned { pub address: String }
pub fn signed_bytes(domain: &str, nonce: &str) -> Vec<u8>;   // b"cdash-tunnel/1\n{domain}\n{nonce}"
pub fn sign(pkcs8_b64: &str, domain: &str, nonce: &str) -> Result<Proof, String>;
pub fn verify(p: &Proof, domain: &str, nonce: &str) -> bool;
pub fn ws_config() -> WebSocketConfig;                        // max message and frame 64 KiB
/// Carries `io`'s bytes as binary messages of at most 16 KiB, both ways. Pings every
/// `keepalive` and gives up after 3 × `keepalive` with nothing received. On `close`,
/// sends Close(code) and returns. Returns the peer's close code, if it sent one.
pub async fn pump<S: AsyncRead + AsyncWrite + Unpin>(ws: WebSocketStream<S>, io: DuplexStream,
    keepalive: Duration, close: oneshot::Receiver<u16>) -> Option<u16>;
#[derive(Debug)] pub enum DialError { Closed(Option<u16>), Other(String) }
/// The agent's side of the opening: dial `url` with `User-Agent`, sign the nonce,
/// read the address. A close during the opening is `Closed(code)`.
pub async fn connect(url: &str, domain: &str, pkcs8_b64: &str, user_agent: &str)
    -> Result<(WebSocketStream<MaybeTlsStream<TcpStream>>, String), DialError>;
/// Drives a yamux server session and serves each stream the relay opens as one
/// HTTP/1.1 connection, upgrades included, with `router`. Returns when the session ends.
pub async fn serve_streams(session: tokio_yamux::Session<DuplexStream>, router: axum::Router);

// cdash-relay: lib.rs
pub type Log = Arc<dyn Fn(&str) + Send + Sync>;
#[derive(Clone)] pub struct RelayConfig { pub domain: String, pub account_url: String,
    pub account_key: String, pub limits: Limits, pub log: Log }
#[derive(Clone)] pub struct Limits { pub opening_timeout: Duration,
    pub streams_per_computer: usize, pub recheck: Duration, pub keepalive: Duration }
impl Default for Limits  // 10 s, 256, 600 s, 20 s
pub async fn run(cfg: RelayConfig, listener: tokio::net::TcpListener) -> std::io::Result<()>;
// route.rs
#[derive(Debug, PartialEq)] pub enum Route { Own, Computer(String), NotConnected }
pub fn host_of(req: &axum::extract::Request) -> Option<String>; // Host, else the URI authority
pub fn route(domain: &str, host: Option<&str>) -> Route;
// tunnels.rs
#[derive(Default)] pub struct Tunnels { /* Mutex<HashMap<label, Live { gen, key, control, close }>> */ }
impl Tunnels {
    pub fn insert(&self, label: &str, key: &str, control: tokio_yamux::Control,
                  close: oneshot::Sender<u16>) -> u64;  // a tunnel already there gets REPLACED
    pub fn get(&self, label: &str) -> Option<tokio_yamux::Control>;
    pub fn remove(&self, label: &str, gen: u64);        // only while `gen` is the live one
}
// directory.rs
pub struct Directory { /* reqwest::Client with a 10 s timeout, url, key */ }
#[derive(Debug)] pub struct Unreachable;
impl Directory {
    pub fn new(account_url: &str, account_key: &str) -> Directory;
    pub async fn address_for(&self, tunnel_key: &str) -> Result<Option<String>, Unreachable>;
}
```

`host_of` takes the `Host` header, else the URI authority (HTTP/2 has no
`Host`), parses it as `http::uri::Authority`, keeps `.host()`, lower-cases it
and strips one final dot. `route`: no host or one not ending in
`.<domain>` → `Own`; the domain itself → `Own`; `<label>.<domain>` with a
label of exactly 10 characters from `[a-z0-9]` → `Computer(label)`; any other
name under the domain → `NotConnected`.

`run` serves, with `axum::serve`, a `Router` of the relay's own routes
(`GET /healthz` → `ok`, `GET /tunnel/1`; the page comes in Task 7) with an
`X-Frame-Options: DENY` layer, and over everything, added after the routes and
the fallback, `from_fn_with_state(relay, by_host)`. `by_host`: `Own` →
`next.run(req)`; `Computer(label)` with a live tunnel → proxy; anything else →
the 502 page: `text/html`, "This computer isn't connected" and a link to
`https://<domain>/`, the same bytes for every address, `X-Frame-Options: DENY`,
no `Access-Control-Allow-Origin`.

Proxy (`route.rs`): `control.open_stream()` →
`hyper::client::conn::http1::handshake(TokioIo::new(stream))`; spawn
`conn.with_upgrades()`. Drop the hop-by-hop headers (`Connection`,
`Keep-Alive`, `Proxy-Connection`, `Proxy-Authenticate`,
`Proxy-Authorization`, `TE`, `Trailer`, `Transfer-Encoding`, `Upgrade` and any
header `Connection` names) both ways, except `Connection: upgrade` and
`Upgrade` on an upgrade request and on its 101. `Host` stays; no
`X-Forwarded-For` is added. An upgrade takes `hyper::upgrade::on(&mut req)`
before sending and `hyper::upgrade::on(&mut resp)` on the 101, then spawns
`tokio::io::copy_bidirectional` between them. Any failure → the 502 page. One
log line per request through `cfg.log`: `<label> <METHOD> <status> <bytes>`,
bytes = `Content-Length` or `-`
(`shortcut: streamed bodies log "-"; count them with a body wrapper if totals matter`);
an upgrade logs once, when its pipe ends, with the two `copy_bidirectional` totals.

Tunnel endpoint (`tunnel.rs`), a plain handler on the own routes: GET,
`Upgrade: websocket`, `Connection` containing `upgrade`,
`Sec-WebSocket-Version: 13` and a `Sec-WebSocket-Key`, else 400. Answer 101
with `tungstenite::handshake::derive_accept_key`; spawn
`hyper::upgrade::on(req)` →
`WebSocketStream::from_raw_socket(TokioIo::new(up), Role::Server, Some(ws_config()))`.
Opening: send `Nonce` (32 random bytes from `ring::rand`); read one text
message within `limits.opening_timeout`, at most `MAX_TEXT` bytes, parsed as
`Proof` and passing `verify`, else close `BAD_OPENING`. Then
`address_for(key)` (outside that timeout): `Ok(Some(label))` → send
`Assigned { address: "<label>.<domain>" }`; `Ok(None)` → close
`UNKNOWN_KEY`; `Err` → close `SERVICE_DOWN` (Task 7 adds the key memory).
Then `tokio::io::duplex(64 << 10)`,
`Session::new_client(one end, Config { enable_keepalive: false, ..Default::default() })`
(tokio-yamux's ping timeout is a fixed 30 s, so the keep-alive lives in
`pump`), `insert`, a task polling the session that drops any stream the agent
opens, and `pump(ws, other end, limits.keepalive, close)`. When `pump`
returns: abort the session task, `remove(label, gen)`.

`Directory::address_for`: `POST {account_url}/rest/v1/rpc/address_for_key`,
the headers Task 0 confirmed, body `{"tunnel_key":…}`. HTTP 200 with
`{"address":"<label>"}` or `{"address":null}` is an answer; anything else is
`Unreachable`.

- [ ] **Step 1: Write the test helpers** in `tests/common/mod.rs`:
  - `FakeDirectory`: axum on `127.0.0.1:0` answering
    `POST /rest/v1/rpc/address_for_key` from a map (401 without the right
    `apikey`); `set(key, label)`, `remove(key)`, `set_down(bool)` (503).
  - `start_relay(limits) -> TestRelay { addr, dir, log: Arc<Mutex<Vec<String>>> }`:
    domain `relay.test`, `run` on `127.0.0.1:0` in a spawned task.
  - `new_key() -> (pkcs8_b64, identity)` with ring, as in `chat/push.rs`.
  - `fake_agent(&relay, &pkcs8, n) -> FakeAgent { ended: JoinHandle<Option<u16>>, close: oneshot::Sender<u16> }`,
    built from the real `connect`, `serve_streams` and `pump`. Its router:
    `POST /echo` answers `<Host it saw>|<body>`; `GET /ws` echoes WebSocket
    text; anything else answers `host-<n>`.
  - `Visitor::open(&relay)`: one `hyper::client::conn::http1` connection over
    one `TcpStream`; `get(host, path)` and `post(host, path, body)` send exactly
    the `Host` given (none for `None`) and return `(StatusCode, HeaderMap, String)`.
- [ ] **Step 2: Write failing tests** (`tests/relay.rs`, plus a unit test in
  `route.rs` and one in `crates/tunnel`):

```rust
#[test] fn routing_table() {
    // route("relay.test", h): None, "relay.test", "relay", "abcdefghij.relay.test.evil" -> Own;
    // "abcdefghij.relay.test" -> Computer("abcdefghij");
    // "abc.relay.test", "abcdefghi_.relay.test", "a.abcdefghij.relay.test" -> NotConnected.
    // host_of: Host "ABCDEFGHIJ.Relay.Test.:443" -> "abcdefghij.relay.test";
    // Host "[::1]:8080" -> "[::1]"; no Host and URI "http://X.Relay.Test./" -> "x.relay.test"
}
#[test] fn a_signature_holds_only_for_its_key_domain_and_nonce() {
    // sign(k, "relay.test", n) verifies; another domain, nonce or key does not;
    // a key that is not a P-256 point -> false, no panic
}
#[tokio::test] async fn a_request_reaches_the_computer_its_host_names_with_host_and_body_intact() {
    // agent 1 on abcdefghij: GET / -> 200 "host-1";
    // POST /echo with a 100 000-byte body -> "abcdefghij.relay.test|" + that body, whole
}
#[tokio::test] async fn two_computers_over_one_keep_alive_connection_each_reach_their_own() {
    // agents on abcdefghij and klmnopqrst; one Visitor: A -> "host-1", B -> "host-2", A -> "host-1"
}
#[tokio::test] async fn host_is_matched_without_case_port_or_final_dot() {
    // Host "ABCDEFGHIJ.Relay.Test." and "abcdefghij.relay.test:443" -> "host-1"
}
#[tokio::test] async fn an_unknown_or_offline_address_gets_the_not_connected_page() {
    // zzzzzzzzzz.relay.test (no tunnel), abc.relay.test, a.b.relay.test: each 502 with the
    // same body, containing "This computer isn't connected" and "https://relay.test/";
    // x-frame-options DENY; no access-control-allow-origin
}
#[tokio::test] async fn the_relays_own_names_get_its_own_routes() {
    // Host "relay.test", "RELAY.TEST.", "relay:8080" and none: GET /healthz -> 200 "ok",
    // x-frame-options DENY
}
#[tokio::test] async fn a_websocket_works_end_to_end_through_the_relay() {
    // tokio_tungstenite::client_async("ws://abcdefghij.relay.test/ws") over a TcpStream to
    // the relay: "hi" -> "hi"; after closing, the log's line for it has two byte totals
}
#[tokio::test] async fn the_log_line_has_no_path_headers_or_body() {
    // POST /echo?code=SECRET1, Cookie: sid=SECRET2, body SECRET3 -> exactly one line,
    // starting "abcdefghij POST 200 ", containing none of "SECRET", "echo", "sid"
}
#[tokio::test] async fn a_bad_signature_or_an_unknown_key_is_refused() {
    // a raw client that signs over "other.test" -> close 4000;
    // connect() with a key the directory lacks -> Err(DialError::Closed(Some(4002)))
}
#[tokio::test] async fn slow_and_oversized_openings_are_cut_off() {
    // opening_timeout = 200 ms: read the nonce, send nothing -> close 4000 within 1 s;
    // a 16385-byte text message -> close 4000
}
#[tokio::test] async fn an_unreachable_service_refuses_a_key_it_never_saw() {
    // dir.set_down(true): connect() -> Err(DialError::Closed(Some(4003)))
}
#[tokio::test] async fn the_newest_tunnel_wins_and_the_old_one_is_told_why() {
    // two fake agents with one key: the first's `ended` -> Some(4001); a visit -> "host-2"
}
```

- [ ] **Step 3: Run** `cargo test -p cdash-tunnel -p cdash-relay`. Expected: FAIL to compile.
- [ ] **Step 4: Implement** to the interfaces. Dependencies:
  - `crates/tunnel`: `tokio` (`net`, `io-util`, `time`, `sync`, `rt`,
    `macros`), `tokio-tungstenite = "0.29"` (its default `connect` and
    `handshake`, no TLS), `futures-util`, `serde`, `serde_json`,
    `base64 = "0.22"`, `ring = "0.17.14"`, `tokio-yamux = "0.3.21"`,
    `axum = "0.8.9"`, `hyper = { version = "1", features = ["server", "http1"] }`,
    `hyper-util = { version = "0.1", features = ["tokio", "service"] }`.
  - `crates/relay`: `cdash-tunnel = { path = "../tunnel" }`, `axum`, `tokio`,
    `tokio-tungstenite`, `tokio-yamux`, `hyper` (`client`, `http1`),
    `hyper-util` (`tokio`), `http-body-util`, `reqwest` as the agent's
    (`default-features = false, features = ["rustls", "json"]`), `serde`,
    `serde_json`, `base64`, `ring`, `futures-util`.
- [ ] **Step 5: Run** `cargo test -p cdash-tunnel -p cdash-relay` and clippy as
  in Task 3. Expected: pass.
- [ ] **Step 6: Commit** `feat(relay): route each request by its Host into computer tunnels`.

---

### Task 7: Relay — re-check, outage memory, stream cap, page, binary

**Files:**
- Create: `crates/relay/src/{page.rs,main.rs}`, `crates/relay/page/{index.html,app.js,state.js,style.css}`
  (placeholders until Task 10), `crates/relay/page/vendor/{supabase.js,README.md}`
- Modify: `crates/relay/src/{lib.rs,tunnel.rs,tunnels.rs,route.rs}`, `crates/relay/tests/relay.rs`

**Interfaces:**

```rust
// tunnels.rs
impl Tunnels {
    pub fn insert(&self, label: &str, key: &str, control: tokio_yamux::Control,
                  close: oneshot::Sender<u16>, streams: usize) -> u64;
    pub fn get(&self, label: &str) -> Option<(tokio_yamux::Control, Arc<Semaphore>)>;
    pub fn remember(&self, key: &str, label: &str);
    pub fn remembered(&self, key: &str) -> Option<String>;
    pub fn forget(&self, key: &str);   // also closes that key's live tunnel with UNKNOWN_KEY
    pub async fn recheck(&self, dir: &Directory);
}
// page.rs
pub fn page_router(account_url: &str, account_key: &str) -> axum::Router;
// GET / and /open -> index.html; /app.js /state.js /style.css /vendor/supabase.js;
// GET /config.json -> {"url":…,"key":…}; files embedded with include_bytes!
```

Every answer the relay makes itself (page files, `/config.json`, health,
the 502 and 503 pages, the relay's own 404) carries `Cache-Control: no-store`
(Review Focus 7): Cloudflare would otherwise keep an old `app.js` for two
hours after a relay update. Answers proxied from a computer pass through
unchanged.

Opening, with the memory: `Ok(Some(label))` → `remember` and accept;
`Ok(None)` → `forget`, close `UNKNOWN_KEY`; `Err` → accept on
`remembered(key)`, else close `SERVICE_DOWN`. `run` spawns the re-check every
`limits.recheck`, one tunnel at a time
(`shortcut: one lookup at a time; batch them if one relay holds thousands of computers`):
the same label → keep; another label or `Ok(None)` → `forget`; `Err` → keep.
Stream cap: the proxy takes `try_acquire_owned` on the computer's semaphore
before opening a stream; none left → 503 "Too many connections to this
computer." with `X-Frame-Options: DENY`. The permit moves into the connection
task, and for an upgrade into the pipe task, so it frees when the request or
the WebSocket ends. `main.rs` reads `RELAY_DOMAIN`, `ACCOUNT_URL`,
`ACCOUNT_KEY` (any missing → `<NAME> is not set` on stderr, exit 2) and
`LISTEN` (default `0.0.0.0:8080`), prints `cdash-relay <version> on http://<addr>`,
and logs each line to stdout.

- [ ] **Step 1: Vendor the browser library.** In a new empty scratch
  directory, `npm pack @supabase/supabase-js@2` (latest 2.x); copy its
  `dist/umd/supabase.js` to `crates/relay/page/vendor/supabase.js`; record the
  version, tarball URL and `sha256sum` in `vendor/README.md`.
- [ ] **Step 2: Write failing tests:**

```rust
#[tokio::test] async fn a_removed_computer_is_dropped_at_the_recheck() {
    // recheck = 100 ms; dir.remove(key) -> the agent's `ended` is Some(4002) within 1 s;
    // a visit gets the 502 page; connect() again -> Closed(Some(4002))
}
#[tokio::test] async fn an_unreachable_account_service_drops_nothing_and_lets_a_known_key_back() {
    // recheck = 100 ms; dir.set_down(true): after 300 ms a visit still answers "host-1";
    // the agent closes its own tunnel and dials again -> accepted, a visit answers "host-1";
    // a key never seen -> Closed(Some(4003))
}
#[tokio::test] async fn a_key_the_service_says_is_gone_is_forgotten() {
    // dir.remove(key); wait for the recheck; dir.set_down(true); connect() -> Closed(Some(4003))
}
#[tokio::test] async fn streams_per_computer_are_capped() {
    // streams_per_computer = 2: two WebSockets open through the relay; a request -> 503
    // "Too many connections to this computer."; close one -> within 1 s a request works
}
#[tokio::test] async fn the_page_is_served_on_the_relays_own_name() {
    // Host relay.test: / and /open?host=x -> 200 text/html with x-frame-options DENY;
    // /vendor/supabase.js -> 200; /config.json -> {"url": ACCOUNT_URL, "key": ACCOUNT_KEY};
    // each of those, and /nope -> 404, carries cache-control "no-store";
    // Host abcdefghij.relay.test: /config.json -> "host-1", not the relay's
}
```

- [ ] **Step 3: Run** `cargo test -p cdash-relay`. Expected: the new tests FAIL.
- [ ] **Step 4: Implement** to the interfaces.
- [ ] **Step 5: Run** `cargo test -p cdash-relay` and clippy. Then
  `cargo run -p cdash-relay` with no environment prints
  `RELAY_DOMAIN is not set` and exits 2; with the three set and
  `LISTEN=127.0.0.1:0` it prints its address,
  `curl -s -H 'Host: relay.test' http://<addr>/healthz` prints `ok`; stop it
  by PID.
- [ ] **Step 6: Commit** `feat(relay): re-check tunnels, cap streams, serve the page`.

---

### Task 8: Agent — the tunnel

**Files:**
- Create: `crates/agent/src/account/tunnel.rs`, `crates/agent/tests/remote_tunnel.rs`,
  `crates/agent/tests/common/tcp_proxy.rs`
- Modify: `crates/agent/src/account/mod.rs` (supervisor starts and stops the
  tunnel; `Account.check_now`), `crates/agent/tests/common/fake_account.rs`
  (`rpc/address_for_key` from the same state, so one fake serves the agent and
  the in-test relay), `crates/agent/Cargo.toml`
  (`cdash-tunnel = { path = "../tunnel" }`, `tokio-yamux = "0.3.21"`,
  `features = ["rustls-tls-native-roots"]` on the existing
  `tokio-tungstenite` line; dev: `cdash-relay = { path = "../relay" }`)

**Interfaces:**

```rust
// tunnel.rs
pub enum TunnelEnd { Replaced, Stopped }
pub async fn run(a: Arc<Account>, st: LinkState, router: axum::Router,
                 stop: tokio::sync::watch::Receiver<bool>) -> TunnelEnd;
// mod.rs: Account gains pub check_now: tokio::sync::Notify
// tests/common/tcp_proxy.rs
pub struct TcpProxy { pub addr: SocketAddr, /* … */ }
impl TcpProxy {
    pub async fn start(target: SocketAddr) -> TcpProxy;
    pub fn pause(&self, on: bool);                // stop or resume forwarding; sockets stay open
    pub fn retarget(&self, target: SocketAddr);   // cut every connection; new ones go to `target`
}
```

`run` loops: `cdash_tunnel::connect(&cfg.relay_url, &cfg.relay_domain,
&st.tunnel_key_pkcs8, concat!("cdash-agent/", env!("CARGO_PKG_VERSION")))`.
An address other than `st.address` → `Error { reason: "The relay gave this
computer a different address." }`. Success → `Online`, backoff reset,
`tokio::io::duplex(64 << 10)`,
`Session::new_server(one end, Config { enable_keepalive: false, max_stream_count: 256, ..Default::default() })`,
`serve_streams(session, router.clone())` on a task, and
`pump(ws, other end, timing.keepalive, close)`. When it ends, or the dial
fails: `REPLACED` → return `Replaced`; `UNKNOWN_KEY` →
`a.check_now.notify_one()`; status `Connecting`, or `Error { reason }` when
the dial failed (`SERVICE_DOWN` → "The account service can't be reached.",
`UNKNOWN_KEY` → "The account service doesn't know this computer.", other →
"The relay can't be reached: <error>"); back off 1 s doubling to
`timing.redial_max`. `stop` → close 1000, return `Stopped`. Supervisor:
linked and lock held → spawn `run` with `relay_router(…)`; `Replaced` →
`ReplacedElsewhere`, no new `run` until `use_here.notified()`;
`check_now.notified()` → check in at once; a check-in with `dropped > 0` →
stop the tunnel and start it again; `Removed` → stop it.

- [ ] **Step 1: Write `TcpProxy` and failing tests** (relay from `cdash-relay`
  in-process on `127.0.0.1:0`, domain `relay.test`, `account_url` = the fake
  account service; the agent linked through the fake with
  `relay_url = ws://<relay or proxy>/tunnel/1`; visitors use reqwest with
  `.resolve(&st.address, relay_addr)` and redirects off):

```rust
#[tokio::test] async fn a_visitor_opens_the_dashboard_through_the_relay() {
    // status becomes Online; GET http://<address>:<port>/api/health -> 200 {"ok":true}
    // with access-control-allow-origin https://relay.test;
    // GET / -> 302 to https://relay.test/open?host=<id>&next=%2F
}
#[tokio::test] async fn a_replaced_agent_stops_redialing_until_use_here() {
    // copy the state to a second dir, start a second agent: the first becomes
    // ReplacedElsewhere and is still so after 3 × redial_max; use_here.notify_one()
    // -> the first is Online again and the second ReplacedElsewhere
}
#[tokio::test] async fn the_tunnel_comes_back_after_the_relay_restarts() {
    // redial_max = 500 ms, the agent dials through a TcpProxy to relay A; mint a session
    // through /auth/account; start relay B, proxy.retarget(B) -> Online within 3 s, and
    // the cookie gets 200 on /api/sessions through B
}
#[tokio::test] async fn a_silent_relay_is_noticed_and_redialed() {
    // keepalive = 200 ms, through a TcpProxy: proxy.pause(true) -> status leaves Online
    // within 2 s; proxy.pause(false) -> Online again within 3 s
}
#[tokio::test] async fn a_removed_computer_is_noticed_before_the_next_check_in() {
    // check_in = 1 h, relay recheck = 100 ms: fake.remove(id) -> NotLinked within 2 s and
    // the state file is gone (the relay's 4002 made the agent check in at once)
}
#[tokio::test] async fn dropping_a_session_closes_connections_already_open_through_the_relay() {
    // check_in = 200 ms; with a session cookie, GET /api/notify (server-sent events, held
    // open) -> 200; fake.end_signin(s) -> that body ends within 2 s; the same cookie
    // then gets 401
}
```

- [ ] **Step 2: Run** `cargo test -p cdash-agent --test remote_tunnel`. Expected: FAIL.
- [ ] **Step 3: Implement** to the interfaces.
- [ ] **Step 4: Run** `cargo test --all --locked` and clippy; then
  `cargo tree -p cdash-agent -e features -i rustls | grep -c 'feature "ring"'`
  prints `0`, and so does the same command with `-p cdash-tauri`: the Linux
  and macOS apps run this agent in-process, and a second provider there makes
  the tunnel's implicit `ClientConfig::builder()` panic.
- [ ] **Step 5: Commit** `feat(agent): serve the dashboard through the relay tunnel`.

---

### Task 9: Dashboard — the "Remote access" dialog and "Sign out"

**Files:**
- Create: `public/remote.js`, `crates/agent/tests/remote_dialog.rs`, `test/remote-dialog.test.mjs`
- Modify: `crates/agent/src/http/serve.rs` (five routes in `guarded_routes!`,
  an `embedded_asset` arm for `remote.js`), `crates/agent/src/http/routes.rs`,
  `public/index.html` (`<dialog id="remote" class="dialog" aria-label="Remote access">`,
  a header button, a `#relay-signout` button hidden by default,
  `<script src="remote.js">`), `public/app.js` (wiring, `api()`'s 401 reload
  and the socket-close check for the terminal and browser sockets),
  `public/chat/view.js` (the same check: the chat socket opens and retries
  in its own `connect()`), `public/transport/backoff.js` (`reloadFor`),
  `test/backoff.test.mjs`

**Interfaces:**
- `GET /api/remote` → `{"available":bool,"status":RemoteStatus,"address"?,"owner_email"?,"name"?,"via_relay":bool,"home"?}`
- `POST /api/remote/code {"code"}` → `{"email"}` | 4xx `{"error"}`
- `POST /api/remote/link {"code"}` → `{"ok":true,"address"}` | 4xx `{"error"}`
- `POST /api/remote/unlink {}` → `{"ok":true}`
- `POST /api/remote/use-here {}` → `{"ok":true}`
- `globalThis.cdashRemote = { describe(status) -> string, open() }`

Errors name the cap (spec's error table). Unlink when `via_relay` asks first: "This cuts your own connection.
Only someone with another way in can link this computer again."

**DNS rebinding (Review Focus 8).** The guards combine with AND
(`auth/layer.rs`), so a chain with a `password`, `bearer` or `cf-access` guard
already stops a rebound page: it has no cookie, token or signed assertion.
On any other chain (`none`, `trusted-proxy`) the four `/api/remote/*` POSTs
on the local router also need `Host` to be an IP literal, `localhost`, a
name ending in `.localhost`, or the `CDASH_PUBLIC_URL` authority; otherwise
403 `{"error":"Open the dashboard at http://127.0.0.1:<port>, or run cdash-agent link <code>."}`.
The relay-facing router does not need it: it has its own session and
`Origin` checks.

**A session that ends while the page is open.** An agent restart ends every
account session, so an open tab gets 401 and today halts its polling for
good (`transport/backoff.js`). On the fetch path (never Tauri's `invoke`), a
401 from `api()` reloads the page once, so the top-level load runs the
open flow again; if the last such reload was under 60 s ago
(`sessionStorage`), it shows "The server still refuses after signing in" with
a "Sign in again" button that reloads. A terminal, browser or chat socket
that closes without ever having opened calls `api('/api/hostinfo')` once
before its usual retry, because polling pauses while those are open. The
decision is a pure `cdashBackoff.reloadFor(status, lastReloadAt, now)` →
`'reload' | 'refused' | null` beside `outcomeFor`.

- [ ] **Step 1: Write failing tests:**

```rust
#[tokio::test] async fn remote_posts_take_only_same_origin_json() {
    // POST /api/remote/code: text/plain -> 415; Origin http://evil.test -> 403;
    // no Origin (Tauri) -> 200; own origin -> 200
}
#[tokio::test] async fn get_remote_says_unavailable_without_configuration() {
    // serve() with account: None -> {"available":false}
}
#[tokio::test] async fn code_then_link_through_the_dialog() {
    // /api/remote/code -> {"email":"owner@example.test"}; /api/remote/link -> ok;
    // GET /api/remote -> status.state != "not_linked", address ends ".relay.test"
}
#[tokio::test] async fn through_the_relay_get_remote_says_via_relay_with_home() {}
#[tokio::test] async fn a_rebound_name_cannot_link_on_an_unguarded_chain() {
    // GuardKind::None: POST /api/remote/link with Host evil.test:<port> and
    //   Origin http://evil.test:<port> -> 403 naming 127.0.0.1 and cdash-agent link;
    //   the same with Host 127.0.0.1:<port> / localhost:<port> and a matching Origin -> not 403
    // GuardKind::Bearer with the token: Host evil.test:<port> -> not 403
}
```

```js
test('every status reads as a sentence', () => {
  assert.equal(cdashRemote.describe({ state: 'other_agent' }),
    'Remote access is handled by another agent on this machine.');
  assert.match(cdashRemote.describe({ state: 'replaced_elsewhere' }), /another copy of this computer/);
  assert.equal(cdashRemote.describe({ state: 'connecting' }), 'Connecting to the relay…');
  assert.equal(cdashRemote.describe({ state: 'error', reason: "The account service can't be reached." }),
    "The account service can't be reached.");
  assert.equal(cdashRemote.describe(null), 'Remote access is not available in this build.');
});
// test/backoff.test.mjs
test('a 401 reloads once, then gives up for 60 s', () => {
  assert.equal(cdashBackoff.reloadFor(401, null, 1e6), 'reload');
  assert.equal(cdashBackoff.reloadFor(401, 1e6 - 59_000, 1e6), 'refused');
  assert.equal(cdashBackoff.reloadFor(401, 1e6 - 61_000, 1e6), 'reload');
  assert.equal(cdashBackoff.reloadFor(500, null, 1e6), null);
  assert.equal(cdashBackoff.reloadFor(403, null, 1e6), null);  // a refusal, not a lost session
});
```

- [ ] **Step 2: Run** both test files. Expected: FAIL.
- [ ] **Step 3: Implement.** Dialog: not linked → code field, "Check code" shows
  "Link this computer to <email>?" with Link / Cancel; linked → address, owner
  email, status sentence, Unlink; replaced → "Use this computer". The
  `#relay-signout` button shows only when `via_relay`; it POSTs `/api/logout`
  `{}` and then `location = home`.
- [ ] **Step 4: Run** `npm test` and `cargo test -p cdash-agent`. Then look at
  the dialog in a browser on an agent started for this (own `PORT` and
  `CLAUDE_DIR`, `CDASH_RELAY_DOMAIN=relay.test`,
  `CDASH_ACCOUNT_URL=http://127.0.0.1:9`, any key): open it, enter a code,
  read the "can't be reached" message, close it; stop that agent by PID.
- [ ] **Step 5: Commit** `feat(dashboard): remote access dialog`.

---

### Task 10: The "My computers" page

**Files:**
- Create/replace: `crates/relay/page/{index.html,app.js,state.js,style.css}`, `test/relay-page.test.mjs`
- Modify: `crates/relay/src/page.rs` (file list)

**Interfaces:**
- `globalThis.cdashPage = { stateLabel(c, reachable, nowMs), pendingOpen(search), renderName(el, name) }`
  in `state.js` (no DOM or network use, so `node --test` can load it).
- `app.js` uses `supabase.createClient(url, key, { auth: { flowType: 'pkce', storage: localStorage } })`
  with `url`/`key` from `/config.json`; RPCs from the function list; table
  access `from('computers').select('id,name,address,last_seen')`, `.update({ name })`, `.delete()`.

Behaviour: signed out → "Sign in with Google" / "Sign in with GitHub"
(`signInWithOAuth({ provider, options: { redirectTo: 'https://' + location.host + '/' } })`).
Signed in → list (name, state, Open, Rename, Remove with confirm), "Add a
computer" (shows the code and `cdash-agent link <code>`, refreshes the list
every 5 s while open), "Sign out" (says "within 5 minutes"), "Sign out
everywhere". State per computer:
`fetch('https://' + address + '.' + location.host + '/api/health', { mode: 'cors', credentials: 'omit' })`
with `res.ok` → Online; anything else (the relay's 502 has no
`Access-Control-Allow-Origin`, so it reads as a failure) → `stateLabel`. Open = `issue_signin_code` →
`location = 'https://' + address + '.' + location.host + '/auth/account?code=…&next=' + next`.
`/open?host=&next=`: valid pending open stored in `sessionStorage` before any
sign-in (return address stays exactly `/`), resumed after; not the owner →
"This computer isn't in your account."; service unreachable → "The account
service can't be reached."

- [ ] **Step 1: Write failing tests:**

```js
test('state: online when reachable, connecting within 10 minutes, else offline', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  assert.equal(cdashPage.stateLabel({ last_seen: '2026-12-05T11:55:00Z' }, true, now), 'Online');
  assert.equal(cdashPage.stateLabel({ last_seen: '2026-12-05T11:55:00Z' }, false, now), 'Connecting');
  assert.match(cdashPage.stateLabel({ last_seen: '2026-12-05T11:49:00Z' }, false, now), /^Offline/);
});
test('pending open takes a uuid host and a path, nothing else', () => {
  const H = '7d0c5f0e-8f0a-4c1e-9b7a-2f4d6c8e1a3b';
  assert.deepEqual(cdashPage.pendingOpen(`?host=${H}&next=%2Fx`), { host: H, next: '/x' });
  assert.equal(cdashPage.pendingOpen('?host=evil.test&next=/'), null);
  assert.equal(cdashPage.pendingOpen(`?host=${H}&next=https://evil.test/`).next, '/');
  assert.equal(cdashPage.pendingOpen(`?host=${H}&next=//evil.test`).next, '/');
});
test('names_are_rendered_as_text', () => {
  const el = {}; cdashPage.renderName(el, '<img src=x onerror=alert(1)>');
  assert.equal(el.textContent, '<img src=x onerror=alert(1)>'); assert.equal(el.innerHTML, undefined);
});
```

- [ ] **Step 2: Run** `node --test test/relay-page.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** the page. No inline scripts; no third-party
  origins other than the account service.
- [ ] **Step 4: Run** `npm test` and `cargo test -p cdash-relay`. Expected: pass.
- [ ] **Step 5: Commit** `feat(relay): the My computers page`.

---

### Task 11: The relay stack, CI, deployment notes, manual evidence

**Files:**
- Create: `crates/relay/Dockerfile`, `deploy/relay/compose.yml`,
  `deploy/relay/.env.example`, `docs/relay.md`
- Modify: `.github/workflows/ci.yml` (docker job: validate the relay's
  Compose file, build and boot its image; publish job: push it)

**Interfaces:**

`crates/relay/Dockerfile`, built with the repository root as context (the
workspace needs every member's manifest, so `COPY . .` as in the root
`Dockerfile`; the root `.dockerignore` applies):

```dockerfile
# syntax=docker/dockerfile:1
FROM rust:1.94.1-bookworm AS build
ENV CARGO_NET_RETRY=10 CARGO_HTTP_TIMEOUT=120
WORKDIR /src
COPY . .
RUN --mount=type=cache,target=${CARGO_HOME}/registry \
    --mount=type=cache,target=${CARGO_HOME}/git \
    --mount=type=cache,target=/src/target,sharing=locked \
    cargo build --release --locked -p cdash-relay \
    && mkdir -p /out && cp target/release/cdash-relay /out/cdash-relay

# glibc as built; the CA certificates reqwest needs for the account service ship in it.
FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=build /out/cdash-relay /usr/local/bin/cdash-relay
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/cdash-relay"]
```

`deploy/relay/compose.yml`:

```yaml
name: cdash-relay
services:
  relay:
    image: ghcr.io/ptrkhh/rc-dashboard-relay:latest
    build:
      context: ../..
      dockerfile: crates/relay/Dockerfile
    restart: unless-stopped
    environment:
      RELAY_DOMAIN: ${RELAY_DOMAIN:?set RELAY_DOMAIN in .env}
      ACCOUNT_URL: ${ACCOUNT_URL:?set ACCOUNT_URL in .env}
      ACCOUNT_KEY: ${ACCOUNT_KEY:?set ACCOUNT_KEY in .env}
    networks: [relay]

  cloudflared:
    image: cloudflare/cloudflared:2026.10.7
    restart: unless-stopped
    command: tunnel --no-autoupdate run --token ${TUNNEL_TOKEN:?set TUNNEL_TOKEN in .env}
    depends_on: [relay]
    networks: [relay]

networks:
  relay:
```

No published port. `.env.example` lists the four variables, each with a
one-line comment (the relay's own zone; the Supabase project URL and public
key; the relay tunnel's token).

- [ ] **Step 1: Write the Dockerfile, `compose.yml` and `.env.example`.**
  There is no Docker here; CI's docker job is their check (Step 2).
- [ ] **Step 2: Extend CI.** In the docker job, after "Validate Compose":

```yaml
      - name: Validate the relay Compose file
        env:
          RELAY_DOMAIN: relay.example
          ACCOUNT_URL: https://example.supabase.co
          ACCOUNT_KEY: smoke-key
          TUNNEL_TOKEN: smoke-token
        run: docker compose -f deploy/relay/compose.yml config --quiet
      - name: Build and boot the relay image
        run: |
          docker build -f crates/relay/Dockerfile -t rc-dashboard-relay:ci .
          set +e; out=$(docker run --rm rc-dashboard-relay:ci 2>&1); code=$?; set -e
          test "$code" = 2
          grep -q 'RELAY_DOMAIN is not set' <<<"$out"
          docker run -d --name relay-smoke -p 127.0.0.1:18080:8080 \
            -e RELAY_DOMAIN=relay.example -e ACCOUNT_URL=https://example.supabase.co \
            -e ACCOUNT_KEY=smoke-key rc-dashboard-relay:ci
          for i in $(seq 20); do
            curl -fsS -H 'Host: relay.example' http://127.0.0.1:18080/healthz && break
            sleep 0.5
          done | grep -qx ok || { docker logs relay-smoke; exit 1; }
          docker rm -f relay-smoke
```

  In the publish job: `RELAY_IMAGE: ghcr.io/${{ github.repository }}-relay`
  beside `IMAGE`; build it with
  `docker build -f crates/relay/Dockerfile -t "$RELAY_IMAGE:$VERSION" -t "$RELAY_IMAGE:latest" .`
  and push both tags after the agent's.
- [ ] **Step 3: Write `docs/relay.md`** (it names no machine; "the operator's
  own machine"):
  - **Cloudflare.** The relay domain as a zone of its own, so Universal SSL
    covers `<relay-domain>` and `*.<relay-domain>`. Always Use HTTPS on;
    WebSockets on; Bot Fight Mode off (it would challenge the agents'
    tunnel); no Access application on either name.
  - **Tunnel.** A new tunnel for the relay alone, its token in `.env`;
    public hostnames `<relay-domain>` and `*.<relay-domain>`, both to
    `http://relay:8080`. If the dashboard refuses the wildcard: add the DNS
    record by hand (`*` CNAME `<tunnel-id>.cfargotunnel.com`, proxied) and
    run a locally managed tunnel with the same two ingress rules.
  - **Supabase.** Google and GitHub providers with their OAuth clients, both
    returning to `https://<project>.supabase.co/auth/v1/callback`; open
    sign-up; site URL and redirect allow list exactly `https://<relay-domain>/`;
    apply `supabase/migrations/20261205000000_remote_access.sql`.
  - **The stack.** `cd deploy/relay && cp .env.example .env`, fill it in,
    `docker compose up -d` (add `--build` from a checkout); logs with
    `docker compose logs -f relay`. After the first release, make the
    `rc-dashboard-relay` package public on GitHub, or pulls need a login.
  - **Agents.** Built with `CDASH_RELAY_DOMAIN`, `CDASH_ACCOUNT_URL` and
    `CDASH_ACCOUNT_KEY` compiled in, or given them at run time. A Docker agent
    keeps `claude_dir` on a volume: the state file holds the host secret and
    the tunnel key. An agent on the relay's machine may join the
    `cdash-relay_relay` network (external in its own Compose file) and set
    `CDASH_RELAY_URL=ws://relay:8080/tunnel/1`.
  - **Bandwidth.** Every visit, the remote browser's video included, crosses
    the operator's connection in and out.
  - **Checks at deployment:** `https://<relay-domain>/healthz` says `ok`; a
    random name under the domain shows the relay's "This computer isn't
    connected" page, not Cloudflare's; a linked computer left alone stays
    Online for an hour.
- [ ] **Step 4: Run** `npm test`, `cargo test --all --locked` and clippy.
  Commit `chore(relay): container stack, CI image, deployment notes`.
- [ ] **Step 5: Manual run** (needs the domain, the Supabase project from
  Task 0, and the user: they set up Cloudflare and start the stack on their
  own machine). The three deployment checks above; then, recorded as evidence
  in the PR: sign in with Google and with GitHub; link from the dialog and
  from `cdash-agent link`; open from a phone browser; terminal, chat, remote
  browser and images through the relay; restart the agent and open again;
  remove; sign out (session gone within 5 minutes); sign out everywhere.

---

## Out of scope

The spec's Part 2 (the apps), Part 3 (direct servers) and everything under
its "Later", including sessions that survive an agent restart and the
DNS-rebinding `Host` check on the rest of the local dashboard (Task 9 covers
only the `/api/remote/*` POSTs).
