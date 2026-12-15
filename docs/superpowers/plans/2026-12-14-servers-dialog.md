# One Servers Dialog Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The apps get one header button, Servers, whose dialog holds the server list, this device's link to the account (with "Add this computer"), rename and remove as Running's icons; pairing codes shrink to 8 characters.

**Architecture:** The app's own page (`bundled`) shows `public/servers.js`'s dialog, which now also reads this device's agent (`/api/remote` through the page's `api()`) and links it. A computer's page in the app (`remote`) opens `public/remote.js`'s dialog from the Servers button, titled Servers, with "All servers" first and Sign out. The browser (`web`) keeps the Remote access button and dialog, with Sign out moved into it. Codes change in one new SQL migration.

**Tech Stack:** Classic browser scripts (no build), `node --test` with a fake DOM, Postgres SQL tested on PGlite.

**Spec:** `docs/superpowers/specs/2026-12-14-servers-dialog-design.md` (a change to `docs/superpowers/specs/2026-12-05-remote-access-design.md`).

## Global Constraints

- No new dependencies. `public/*.js` stay classic scripts; load order stays `remote.js`, `servers.js`, `app.js`.
- `servers.js` and `remote.js` never build markup: no `innerHTML`, `insertAdjacentHTML`, `document.write`, `eval(` (tests grep for them). What the agent or account says goes in with `textContent`.
- Pairing codes: 8 characters from `ABCDEFGHJKMNPQRSTUVWXYZ23456789`, two groups of 4 joined by `-` (`K7QM-4XPA`). No limit on wrong guesses.
- The browser's dialog stays "Remote access". The apps show one header button, Servers.
- Removing a computer opens today's warning ("Remove "<name>" from your account? …"), never Running's quick "Sure?".
- Repo files carry no real names, hostnames, emails or IPs: tests use `example.test` addresses.
- Run one test file with `node --test test/<file>.test.mjs`; everything with `npm test`.

## Review Focus

- **This device's agent does not answer when the list opens** (a phone whose Termux agent is stopped): the list still shows, with the reason under This device. Task 4 test.
- **The account refuses a code on "Add this computer"** (5 unused codes, 20 computers): the reason shows, Link works again, and a retry after a failed link reuses the code instead of making another. Task 4 test.
- **A computer's page whose `/api/remote` fails**: "All servers" is still offered, so nobody is stuck on that page. Task 2 test.
- **Signed out, agent unlinked**: no "Add this computer", only the code field. Task 4 test.
- **Agent linked, but the account no longer lists the computer** (removed elsewhere): no "(this device)" row, nothing breaks, Unlink is offered. Task 4 test.

---

### Task 1: Eight-character pairing codes

**Files:**
- Create: `supabase/migrations/20261214000000_short_pairing_codes.sql`
- Modify: `test/support/pglite.mjs:21` (load every migration)
- Modify: `test/account-sql.test.mjs:10` (`CODE`)
- Modify: `docs/relay.md:51`
- Modify: `docs/superpowers/specs/2026-12-05-remote-access-design.md:440`

**Interfaces:**
- Consumes: `public.new_pairing_code()` as defined in `supabase/migrations/20261205000000_remote_access.sql:152-172`.
- Produces: `rpc/new_pairing_code` returns `{ code: 'XXXX-XXXX' }`. Nothing else changes: `_pairing_hash` already strips dashes and spaces and ignores case.

- [ ] **Step 1: Make the test expect two groups**

In `test/account-sql.test.mjs` line 10:

```js
const CODE = /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/;
```

- [ ] **Step 2: Run it and watch it fail**

Run: `node --test test/account-sql.test.mjs`
Expected: FAIL in "a signed-in user gets a pairing code; anon does not" (the code still has three groups).

- [ ] **Step 3: Load every migration in the test database**

In `test/support/pglite.mjs` `freshDb()`, replace the one `20261205000000_remote_access.sql` line with: every `*.sql` file in `supabase/migrations`, sorted by name, each passed to `db.exec`.

- [ ] **Step 4: Write the migration**

`supabase/migrations/20261214000000_short_pairing_codes.sql`: a one-line comment (8 characters from 31 letters and digits are too many to guess with at most 5 live codes per account, so no guess limit is needed), then `create or replace function public.new_pairing_code()`, identical to `20261205000000_remote_access.sql:152-170` except `_random_string(..., 8)` and `substr(raw, 1, 4) || '-' || substr(raw, 5, 4)`, then the same `revoke` and `grant` lines as 171-172.

- [ ] **Step 5: Run the SQL tests**

Run: `node --test test/account-sql.test.mjs`
Expected: PASS, every test.

- [ ] **Step 6: Point the docs at the new length**

- `docs/relay.md:51` becomes: `- Apply every file in \`supabase/migrations\`, in name order.`
- Spec line 440 starts: `- **Pairing code:** 8 letters and digits in two groups (\`K7QM-4XPA\`; 12 in three groups until 2026-12-14), made by the` (rest of the bullet unchanged).

- [ ] **Step 7: Check nothing else counts a code's characters**

Run: `grep -rniE 'code.{0,20}(len\(\)|\.length)' crates/agent/src crates/relay public`
Expected: no line that checks a pairing code's length. If one does, stop and report it.

- [ ] **Step 8: Commit**

```bash
git add supabase/migrations/20261214000000_short_pairing_codes.sql test/support/pglite.mjs test/account-sql.test.mjs docs/relay.md docs/superpowers/specs/2026-12-05-remote-access-design.md
git commit -m "feat(account): pairing codes of 8 characters"
```

### Task 2: One Servers button on a computer's page, Sign out in the dialog

**Files:**
- Modify: `public/remote.js` (`open`, `render`, `linked`)
- Modify: `public/servers.js` (`start`, remote branch)
- Modify: `public/index.html:50` (delete `#relay-signout`), `:110` (`id="remote-title"` on the `h2`)
- Modify: `public/app.js:1457-1470`
- Test: `test/remote-dialog.test.mjs`, `test/servers.test.mjs`

**Interfaces:**
- Produces: `cdashRemote.open(opts?: { back?: () => void }): Promise<void>`. With `back`, every view of the dialog starts with an "All servers" button (class `btn`) that calls `back`, focus lands on it, and `#remote-title` plus the dialog's `aria-label` read "Servers". Without it, "Remote access" as today, no "All servers".
- Produces: the linked view has a "Sign out" button (class `btn`, before Unlink) when `st.via_relay`; it calls the existing `signOut()`.
- `start('remote')`: the Servers button calls `cdashRemote.open({ back: () => call('servers_open').catch(() => {}) })`.

- [ ] **Step 1: Write the failing tests**

In `test/remote-dialog.test.mjs`: `page()` gains a `'#remote-title'` node (an `el('h2')`) and returns `title: () => nodes['#remote-title'].textContent`. Replace the two `relay-signout` assertions in "the page has the dialog, the header buttons…" with:

```js
assert.ok(!html.includes('relay-signout'), 'Sign out lives in the dialog');
assert.match(html, /<h2 id="remote-title" class="dialog-title">Remote access<\/h2>/);
assert.match(app, /\$\('#remote-toggle'\)\.hidden = pageMode !== 'web'/);
```

New tests:

```js
test('in the app, a computer\'s page opens the dialog as Servers, with a way back focused first', async () => {
  const via = linked({ state: 'online' }, { via_relay: true, home: 'https://relay.test/' });
  let p = page({ '/api/remote': via });
  let back = 0;
  await R.open({ back: () => back++ });
  assert.equal(p.title(), 'Servers');
  assert.equal(p.dialog.attrs['aria-label'], 'Servers');
  assert.equal(p.focused(), p.button('All servers'));
  assert.ok(p.button('Sign out') && p.button('Unlink'));
  p.button('All servers').onclick();
  assert.equal(back, 1);

  p = page({ '/api/remote': new Error('The agent did not answer.') });
  await R.open({ back: () => back++ });
  assert.match(p.text(), /The agent did not answer\./);
  assert.ok(p.button('All servers'), 'never stuck on a computer\'s page');

  p = page({ '/api/remote': via });
  await R.open();
  assert.equal(p.title(), 'Remote access');
  assert.ok(!p.button('All servers'));
});

test('Sign out is in the dialog only through the relay', async () => {
  let p = page({ '/api/remote': linked({ state: 'online' }, { via_relay: true, home: 'https://relay.test/' }), '/api/logout': { home: 'https://relay.test/' } });
  await R.open();
  await p.button('Sign out').onclick();
  assert.deepEqual(p.calls.at(-1), ['/api/logout', {}]);
  assert.equal(globalThis.location, 'https://relay.test/');

  p = page({ '/api/remote': linked({ state: 'online' }) });
  await R.open();
  assert.ok(!p.button('Sign out'));
});
```

(Copy how "signing out ends the account session and goes to the relay" sets up and restores `globalThis.location`.)

In `test/servers.test.mjs`: add `await import('../public/remote.js');` before the `servers.js` import. In "the switcher…", replace the remote part with:

```js
p = page({ servers_open: null });
const opened = [], real = globalThis.cdashRemote.open;
globalThis.cdashRemote.open = o => opened.push(o);
S.start('remote');
assert.equal(p.nodes['#server-switch'].hidden, false);
assert.equal(p.calls.length, 0, 'a computer\'s page asks the app for nothing on load');
await p.nodes['#server-switch'].onclick();
assert.equal(opened.length, 1, 'the Servers button opens this computer\'s dialog');
await opened[0].back();
assert.deepEqual(p.calls, [['servers_open']]);
globalThis.cdashRemote.open = real;
```

- [ ] **Step 2: Run them and watch them fail**

Run: `node --test test/remote-dialog.test.mjs test/servers.test.mjs`
Expected: FAIL in the three changed or new tests, on the title, "All servers", "Sign out" and `opened.length`.

- [ ] **Step 3: Implement**

- `remote.js`: a module-level `back`, set by `open(opts)`; `render()` puts the "All servers" button first when `back` is set (its `onclick` is `back`, no `run()` wrapper); `open()` sets `#remote-title`'s text and the dialog's `aria-label`; `linked()` adds Sign out when `st.via_relay`.
- `servers.js` `start()`: the remote branch as in Interfaces.
- `index.html`: delete the `#relay-signout` button; the dialog title becomes `<h2 id="remote-title" class="dialog-title">Remote access</h2>`.
- `app.js`: delete the three `#relay-signout` lines (1468-1470); add `$('#remote-toggle').hidden = pageMode !== 'web';` beside the other `#remote-toggle` lines; delete `ICONS.logout` (line 60) if nothing else uses it (`grep -n "ICONS.logout" public/app.js`).

- [ ] **Step 4: Run the tests**

Run: `npm test`
Expected: PASS, all files.

- [ ] **Step 5: Commit**

```bash
git add public/remote.js public/servers.js public/index.html public/app.js test/remote-dialog.test.mjs test/servers.test.mjs
git commit -m "feat(servers): one Servers button on a computer's page, Sign out in the dialog"
```

### Task 3: Rename and remove as Running's icons

**Files:**
- Modify: `public/servers.js` (`list`, rows under My computers)
- Modify: `public/app.js:1466`
- Test: `test/servers.test.mjs`

**Interfaces:**
- Produces: `cdashServers.icon: (name: 'pencil' | 'x') => Element`, set by `app.js` from its `ICONS` (a `<template>` whose `innerHTML` is `ICONS[name]`, returning its first element; markup is built in `app.js`, never in `servers.js`).
- Each computer row: `<div class="server-row"><span class="server-name">NAME ✎</span><div class="server-group">[Open] ✕</div></div>`. ✎ is a `button.action.ghost` with `aria-label` `Rename NAME`, `title` "Rename", child `icon('pencil')`, opening `rename(c)`. ✕ is a `button.action.danger` with `aria-label` `Remove NAME`, `title` "Remove", child `icon('x')`, opening `remove(c)`. The text buttons Rename and Remove go.

- [ ] **Step 1: Write the failing tests**

`page()` in `test/servers.test.mjs` sets `S.icon = n => el('svg-' + n)` and returns two more helpers: `labelled: l => all().find(e => e.attrs['aria-label'] === l)` and `where: f => all().filter(f)`. Add to "the page has the marker…":

```js
assert.match(app, /Object\.assign\(cdashServers, \{[^\n]*\bicon: /);
```

In "rename, remove and add a computer", replace `p.button('Rename')` with `p.labelled('Rename Workstation')` and the first `p.button('Remove')` (the row's) with `p.labelled('Remove Desk')`; the warning's own "Remove" button stays a text button. Before the rename, add:

```js
const pen = p.labelled('Rename Workstation'), x = p.labelled('Remove Workstation');
assert.equal(pen.className, 'action ghost');
assert.equal(pen.children[0].tag, 'svg-pencil');
assert.ok(p.where(e => e.className === 'server-name')[0].children.includes(pen), 'the pencil sits beside the name');
assert.equal(x.className, 'action danger');
assert.equal(x.children[0].tag, 'svg-x');
const row = p.where(e => e.className === 'server-row').find(r => r.textContent.includes('Workstation'));
assert.equal(row.children.at(-1).children.at(-1), x, 'the X ends the row');
assert.ok(!p.button('Rename') && !p.button('Sure?'));
```

- [ ] **Step 2: Run it and watch it fail**

Run: `node --test test/servers.test.mjs`
Expected: FAIL: `labelled('Rename Workstation')` is undefined.

- [ ] **Step 3: Implement**

`servers.js`: an icon-button helper beside `button()` (same `run(b, msg, fn)` wiring, class `'action ' + cls`, `aria-label`, `title`, the icon as its child); the computer rows as in Interfaces. `app.js:1466`: add `icon` to the `Object.assign(cdashServers, …)`. The `.action` classes are global (`public/style.css:150-184`), so no CSS is expected.

- [ ] **Step 4: Run the tests**

Run: `npm test`
Expected: PASS, all files.

- [ ] **Step 5: Commit**

```bash
git add public/servers.js public/app.js test/servers.test.mjs
git commit -m "feat(servers): rename and remove a computer with Running's icons"
```

### Task 4: This device's link, and "Add this computer"

**Files:**
- Modify: `public/servers.js` (`show`, `list`, `add`, new link views)
- Modify: `public/app.js:1466`
- Test: `test/servers.test.mjs`

**Interfaces:**
- Consumes: `cdashRemote.describe(status)` from `remote.js` (loaded first); `cdashServers.icon` (Task 3).
- Produces: `cdashServers.api: (path: string, body?: object) => Promise<any>`, set by `app.js` to the page's `api` (POST when `body` is given).
- Agent routes, as `remote.js` uses them: `GET /api/remote` → `{ available, via_relay, address?, owner_email?, status: { state, reason? } }` (`address` is the full host, e.g. `abcdefghij.relay.test`); `POST /api/remote/code {code}` → `{ email }`; `POST /api/remote/link {code}`; `POST /api/remote/unlink {}`; `POST /api/remote/use-here {}`.

What the list shows under "This device", only when `st.local`, after the Open/Remove row. `show()` reads `/api/remote` after `servers_state` (and only then; with no local agent there is nothing to ask), and both list renders in `show()` use that answer:

| The answer | Shown |
|---|---|
| `api` rejected | `lede(e.message)` |
| `!available` | `lede(describe(null))` |
| `address` set | `lede(\`${address}, linked to ${owner_email}\`)`, `lede(describe(status))`, then a group: "Use this computer" (primary, only when `status.state === 'replaced_elsewhere'`) → `/api/remote/use-here`; "Unlink" (danger) → `/api/remote/unlink`; each then shows the list again |
| `status.state === 'other_agent'` | `lede(describe(status))` only |
| otherwise | `lede(describe(status))`; signed in (`st.email`): a group with "Add this computer", then `lede('Or enter a pairing code:')`; signed out: `lede('Enter a pairing code from your account to link this computer to it.')`; then a `form` with an `input` (`aria-label` "Pairing code", class `cb-dir rename-input`, `autocomplete` off, `spellcheck` false) and a submit button "Check code" |

- **Add this computer** → a view: `lede(\`Link this computer to ${st.email}?\`)`, message, buttons "Cancel" (→ list) and "Link" (primary). Link gets a code from `account_pairing_code` the first time only (a retry in the same view reuses it), sends it to `/api/remote/link`, then shows the list.
- **Check code** → `/api/remote/code` with the trimmed input; then the same view with the returned email, whose Link sends the typed code.
- While `status.state === 'connecting'`, the list reads again after 2 s, as long as the dialog is open; `render()` clears the timer, as `remote.js` does.
- Under "My computers", the computer whose `address` equals the linked `address` up to its first dot is named `NAME (this device)`; its ✎ and ✕ stay.
- `add()`'s second line becomes: `Or type this code into that computer's dashboard (Servers in the app, Remote access in a browser):`

- [ ] **Step 1: Write the failing tests**

`page()` sets `S.api = async (path, body) => …` like `S.invoke`: it pushes `[path]` or `[path, body]` into `calls`, throws a route that is an `Error`, calls a function route with `body`, and answers `/api/remote` with `{ available: false }` when the test gives no route. Add to "the page has the marker…":

```js
assert.match(app, /Object\.assign\(cdashServers, \{[^\n]*\bapi\b/);
```

In "rename, remove and add a computer", after the `cdash-agent link ABCD-1234` assertion:

```js
assert.match(p.text(), /Servers in the app, Remote access in a browser/);
```

New tests (`notLinked = { available: true, via_relay: false, status: { state: 'not_linked' } }`, `linkedHere = s => ({ available: true, via_relay: false, address: 'abcdefghij.relay.test', owner_email: 'me@example.test', status: { state: s } })`):

```js
test('this device: Add this computer links it to the app\'s account with a fresh code', async () => {
  let code = null;
  const p = page({
    servers_state: () => state({ local: true, email: 'me@example.test', computers: code ? [pc] : [] }),
    account_refresh: [], account_pairing_code: 'K7QM-4XPA',
    '/api/remote': () => (code ? linkedHere('online') : notLinked),
    '/api/remote/link': b => { code = b.code; return { ok: true }; },
  });
  await S.open(); await settle();
  assert.match(p.text(), /This computer is not linked to an account\./);
  assert.match(p.text(), /Or enter a pairing code:/);
  await p.button('Add this computer').onclick();
  assert.match(p.text(), /Link this computer to me@example\.test\?/);
  assert.equal(p.focused(), p.button('Cancel'), 'a second Enter does not link');
  await p.button('Link').onclick(); await settle();
  assert.equal(code, 'K7QM-4XPA');
  assert.match(p.text(), /abcdefghij\.relay\.test, linked to me@example\.test/);
  assert.match(p.text(), /Workstation \(this device\)/);
  assert.ok(p.button('Unlink') && p.labelled('Rename Workstation'));
});

test('Add this computer: a refusal says why, and a retry after a failed link reuses the code', async () => {
  let made = 0, links = [];
  const p = page({
    servers_state: state({ local: true, email: 'me@example.test' }), account_refresh: [],
    account_pairing_code: () => { if (++made === 1) throw 'You already have 5 unused pairing codes.'; return 'K7QM-4XPA'; },
    '/api/remote': notLinked,
    '/api/remote/link': b => { links.push(b.code); if (links.length === 1) throw new Error('The relay did not answer.'); return { ok: true }; },
  });
  await S.open(); await settle();
  await p.button('Add this computer').onclick();
  await p.button('Link').onclick();
  assert.match(p.text(), /You already have 5 unused pairing codes\./);
  assert.equal(p.button('Link').disabled, false);
  await p.button('Link').onclick();
  assert.match(p.text(), /The relay did not answer\./);
  await p.button('Link').onclick();
  assert.equal(made, 2);
  assert.deepEqual(links, ['K7QM-4XPA', 'K7QM-4XPA']);
});

test('this device, signed out: no Add this computer; a typed code is checked, then linked', async () => {
  const p = page({
    servers_state: state({ local: true }),
    '/api/remote': notLinked, '/api/remote/code': { email: 'other@example.test' }, '/api/remote/link': { ok: true },
  });
  await S.open();
  assert.ok(!p.button('Add this computer'));
  assert.match(p.text(), /Enter a pairing code from your account to link this computer to it\./);
  assert.equal(p.find('input').attrs['aria-label'], 'Pairing code');
  p.find('input').value = ' k7qm-4xpa ';
  await p.find('form').onsubmit({ preventDefault() {} });
  assert.deepEqual(p.calls.at(-1), ['/api/remote/code', { code: 'k7qm-4xpa' }]);
  assert.match(p.text(), /Link this computer to other@example\.test\?/);
  await p.button('Link').onclick();
  assert.ok(p.calls.some(c => c[0] === '/api/remote/link' && c[1].code === 'k7qm-4xpa'));
});

test('this device, linked: Use this computer when replaced, Unlink, and a computer the account no longer lists', async () => {
  const p = page({
    servers_state: state({ local: true, email: 'me@example.test', computers: [] }), account_refresh: [],
    '/api/remote': linkedHere('replaced_elsewhere'), '/api/remote/use-here': { ok: true }, '/api/remote/unlink': { ok: true },
  });
  await S.open(); await settle();
  assert.match(p.text(), /another copy of this computer/);
  assert.ok(!/\(this device\)/.test(p.text()));
  await p.button('Use this computer').onclick();
  assert.ok(p.calls.some(c => c[0] === '/api/remote/use-here'));
  await settle();
  await p.button('Unlink').onclick();
  assert.ok(p.calls.some(c => c[0] === '/api/remote/unlink'));
});

test('this device: an agent that does not answer, is handled elsewhere, or has no remote access still leaves the list', async () => {
  let p = page({ servers_state: state({ local: true, email: 'me@example.test', computers: [pc] }), account_refresh: [], '/api/remote': new Error('The agent is not running.') });
  await S.open(); await settle();
  assert.match(p.text(), /The agent is not running\./);
  assert.ok(p.button('Open') && /Workstation/.test(p.text()));

  p = page({ servers_state: state({ local: true, email: 'me@example.test' }), account_refresh: [], '/api/remote': { available: true, via_relay: false, status: { state: 'other_agent' } } });
  await S.open(); await settle();
  assert.match(p.text(), /handled by another agent/);
  assert.ok(!p.button('Check code') && !p.button('Add this computer'));

  p = page({ servers_state: state({ local: true }) });
  await S.open();
  assert.match(p.text(), /Remote access is not available in this build\./);

  p = page({ servers_state: state() });
  await S.open();
  assert.ok(!p.calls.some(c => c[0] === '/api/remote'), 'no local agent, nothing to ask');
});

test('while this device says Connecting, the list looks again until it changes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const answers = [linkedHere('connecting'), linkedHere('online')];
  const p = page({ servers_state: state({ local: true }), '/api/remote': () => answers.shift() ?? linkedHere('online') });
  const asks = () => p.calls.filter(c => c[0] === '/api/remote').length;
  await S.open();
  assert.equal(asks(), 1);
  t.mock.timers.tick(2000); await new Promise(setImmediate);
  assert.equal(asks(), 2);
  assert.match(p.text(), /Online/);
  t.mock.timers.tick(2000); await new Promise(setImmediate);
  assert.equal(asks(), 2, 'stops once it changed');
});
```

- [ ] **Step 2: Run them and watch them fail**

Run: `node --test test/servers.test.mjs`
Expected: FAIL in the six new tests (no "Add this computer", no link text) and on the new copy in `add()`.

- [ ] **Step 3: Implement**

`servers.js` as in the table and bullets above; `describe` is `g.cdashRemote.describe`. `app.js:1466`: add `api` to the `Object.assign(cdashServers, …)`. Focus on the list stays as it is (Open, or "Use this device").

- [ ] **Step 4: Run the tests**

Run: `npm test`
Expected: PASS, all files.

- [ ] **Step 5: Commit**

```bash
git add public/servers.js public/app.js test/servers.test.mjs
git commit -m "feat(servers): this device's link in the list, and Add this computer"
```

---

## After the tasks (the controller, not an implementer)

- Apply `20261214000000_short_pairing_codes.sql` to the live account service, after asking the user (or they paste it into the SQL editor). Older apps keep working: codes pass through untouched.
- PR #92's device check gains three rows: "Add this computer links the device and lists it as (this device)", "✎ beside the name renames, ✕ at the end of the row warns, then removes", "A typed 8-character code links a computer (Termux agent included)".
- Push `feat/remote-access-apps`, then dispatch a native-desktop build for the user's device check.
