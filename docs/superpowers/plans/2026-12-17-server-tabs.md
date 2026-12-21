# Server tabs and the ⋯ menu Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** In the app, one tap switches servers through tabs on the right of the dashboard's header, and the header's buttons fold into a ⋯ menu everywhere.

**Architecture:** The app (`crates/tauri-app`) writes the tab list and the tab on screen into `strip.js` as one JSON object and runs it after every page load in the main window. Each tab is a link to the app's own page (`#open=<id>` or `#local`), which `public/servers.js` acts on. A failed open reuses the Servers dialog below the header in non-modal mode, leaving the tabs interactive. The ⋯ menu is plain markup plus a few lines in `public/app.js`, so it ships with the agent.

**Tech Stack:** Rust (Tauri 2.12.5, wry 0.57.2), plain JS/CSS in `public/`, `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-17-server-tabs-design.md`

## Global Constraints

- Tabs never show in a browser: only the app's `strip.js` draws them.
- No new Tauri command and no new permission for a computer's page (`REMOTE_COMMANDS` unchanged).
- The tab list comes from the cached computers (`account::computers`) and the stored This-device choice (`cfg!(inproc_agent)` or the `local` key). Never `local_enabled`'s health check: `on_page_load` cannot wait.
- Addresses never go into the page. Only names, ids and the id on screen do.
- With fewer than two servers there are no tabs. A remote-only Android client needs no Termux. Only linked computers count when This device is absent. Never start local setup as a fallback for a remote failure.
- A failed health check must leave the tabs interactive. Keep the existing five-second probe and only change the remembered server and notifications after success. The previous remote page unloads on a switch.
- The existing header buttons keep their ids and click handlers: `server-switch`, `agent-update`, `rc-toggle`, `codec-toggle`, `remote-toggle`, `notify-toggle`, `theme-toggle`.
- On remote pages the app leans only on `header.topbar`, `.topbar-actions` and the colour variables (`--surface`, `--surface-2`, `--border`, `--text`, `--text-muted`, `--r-md`, `--r-sm`, `--fs-md`, `--font-ui`, `--shadow-sm`, `--accent`). Each gets a fixed fallback.
- Comments on known limits use `shortcut: <limit>, <when to upgrade>`.
- Source inspection suggests the page-load hook will fire on `tauri://` pages. Neither Tauri (`manager/webview.rs:291`) nor wry (`webkitgtk/mod.rs:489`, `wkwebview/navigation.rs:53`) filters by scheme. Verify in a real window in Task 4.

## Before Task 1 (the controller, not an implementer)

Check `pkg-config --modversion webkit2gtk-4.1` first. This worktree's container has CI's `libwebkit2gtk-4.1-dev` and `libayatana-appindicator3-dev` installed. On a fresh image see `.github/workflows/ci.yml` for the packages. Run `cargo test --locked -p cdash-tauri --lib servers::tests` and `npm ci && npm test` before editing.

## Review Focus

1. **A page that is not the person's**, such as a link from a computer's page to an outside site that loads in the main window: it must get no names or ids, only "‹ Servers". Pinned in Task 1's test (`https://evil.test/`, a look-alike host, `http://`, `about:blank`).
2. **This machine left out while This device is not in the list** (a Windows or Android device whose own agent answers but which the person removed): leaving its account entry out too would lose the machine. Leave it out only while This device is in the list. Pinned in Task 1.
3. **A `#local` from a computer's page after the person removed This device**: it must show the list and not put This device back. Pinned in Task 2.
4. **The same tab tapped twice, minutes apart**: the hash must be cleared, or the second tap does nothing. Pinned in Task 2.
5. **An unreachable computer** leaves the tabs usable, including on a remote-only phone. A missing id instead shows the list. Cover both in Task 2 and check actual tab activation in Task 4.

---

### Task 1: The app writes the tabs into the strip

**Files:**
- Modify: `crates/tauri-app/src/servers.rs`: `strip()` (209-212), `on_page_load` (286-295), new `strip_data` and `own_refresh`, new store key `OWN`, and the test `the_strip_gets_the_bundled_url_and_skips_the_dashboard` (411-422), which goes.
- Modify: `crates/tauri-app/src/strip.js`: the IIFE's parameter only. The bar it draws stays as it is until Task 3.
- Modify: `crates/tauri-app/src/lib.rs`: `.setup` (around 720), one background refresh.

**Interfaces:**
- Produces, for Task 3: `strip.js` is called as `(function (cdash) {…})(__CDASH__)`, where `cdash` is `{ "bundled": "<bundled page URL>", "tabs": [{ "id": "local" | "<computer id>", "name": "This device" | "<computer name>" }], "current": "<id>" | null }`. `tabs` is `[]` when there are fewer than two servers or the page is not a known page.
- Produces: `fn strip_data(page: &Url, home: &Url, local: bool, computers: Vec<Computer>, own: Option<&str>, domain: Option<&str>) -> serde_json::Value`
- Produces: `fn strip(data: &serde_json::Value) -> String`, which replaces `__CDASH__` in `include_str!("strip.js")` with `data.to_string()`.
- Produces: `pub async fn own_refresh<R: Runtime>(app: AppHandle<R>)` and `const OWN: &str = "own"`: this device's relay label (`String`), stored in `servers.json`.

- [ ] **Step 1: Write the failing test** in `servers.rs`'s `mod tests`, replacing `the_strip_gets_the_bundled_url_and_skips_the_dashboard`:

```rust
#[test]
fn the_strip_gets_the_tabs_of_known_pages_and_the_one_on_screen() {
    use crate::account::Computer;
    let home: tauri::Url = "tauri://localhost/".parse().unwrap();
    let pc = |id: &str, name: &str, address: &str| Computer { id: id.into(), name: name.into(), address: address.into() };
    let two = || vec![pc("A", "Laptop", "aaaaaaaaaa"), pc("B", "Work PC", "bbbbbbbbbb")];
    let data = |page: &str, local: bool, list: Vec<Computer>, own: Option<&str>| {
        super::strip_data(&page.parse().unwrap(), &home, local, list, own, Some("relay.test"))
    };
    let names = |v: &serde_json::Value| -> Vec<String> {
        v["tabs"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap().to_string()).collect()
    };

    let v = data("tauri://localhost/#servers", true, two(), None);
    assert_eq!(names(&v), ["This device", "Laptop", "Work PC"]);
    assert_eq!((v["tabs"][0]["id"].as_str(), v["tabs"][1]["id"].as_str()), (Some("local"), Some("A")));
    assert_eq!(v["current"], "local");
    assert_eq!(v["bundled"], "tauri://localhost/");
    assert!(!v.to_string().contains("aaaaaaaaaa"), "addresses stay out of the page");
    assert_eq!(data("https://bbbbbbbbbb.relay.test/chat/x?y=1", true, two(), None)["current"], "B");
    let phone = data("tauri://localhost/", false, two(), None);
    assert_eq!(names(&phone), ["Laptop", "Work PC"]);
    assert!(phone["current"].is_null());

    // This machine's own account entry goes, but only while This device is in the list.
    assert_eq!(names(&data("tauri://localhost/", true, two(), Some("aaaaaaaaaa"))), ["This device", "Work PC"]);
    assert_eq!(names(&data("https://bbbbbbbbbb.relay.test/", false, two(), Some("aaaaaaaaaa"))), ["Laptop", "Work PC"]);

    // One server: no tabs.
    assert!(names(&data("tauri://localhost/", true, vec![pc("A", "Laptop", "aaaaaaaaaa")], Some("aaaaaaaaaa"))).is_empty());
    assert!(names(&data("https://aaaaaaaaaa.relay.test/", false, vec![pc("A", "Laptop", "aaaaaaaaaa")], None)).is_empty());

    // A page that is not the person's gets no names.
    for other in ["https://evil.test/", "https://aaaaaaaaaa.relay.test.evil/", "http://aaaaaaaaaa.relay.test/", "about:blank"] {
        let v = data(other, true, two(), None);
        assert!(names(&v).is_empty() && v["current"].is_null(), "{other}");
    }

    let s = super::strip(&v);
    assert!(!s.contains("__CDASH__") && s.ends_with(&format!("}})({v});\n")), "{s}");
    let same = |a: &str, b: &str| super::same_origin(&a.parse().unwrap(), &b.parse().unwrap());
    assert!(same("tauri://localhost/", "tauri://localhost/#servers"));
    assert!(same("http://tauri.localhost/", "http://tauri.localhost/index.html"));
    assert!(!same("http://tauri.localhost/", "https://tauri.localhost/"));
    assert!(!same("tauri://localhost/", "https://abcdefghij.relay.test/"));
}
```

- [ ] **Step 2: Run it and make sure it fails**

Run: `cd crates/tauri-app && cargo test --lib servers::tests::the_strip`
Expected: a compile error, because `strip_data` does not exist.

- [ ] **Step 3: Implement `strip_data` and the new `strip` in `servers.rs`, and change `strip.js`'s last line to `})(__CDASH__);`, with `const bundled = cdash.bundled;` at the top of the function.**

`strip_data`'s rules, in order:
1. The page is *known* when `same_origin(page, home)`, or when it is same-origin with `origin_of(c.address, domain)` for any cached computer. An unknown page gets `tabs: []` and `current: null`.
2. Tabs: `{id:"local", name:"This device"}` when `local`, then each computer in list order. Leave a computer out when `local && own == Some(c.address)`.
3. Fewer than two tabs means `tabs: []`.
4. `current`: on the app's own page, `"local"` when `local`, else `null`. On a computer's origin, that computer's id if it is among the tabs, else `null`.

Reuse `same_origin` and `origin_of`, and parse the origin string to a `Url` before comparing.

- [ ] **Step 4: Rewire `on_page_load`** so that, for the main window and `PageLoadEvent::Finished` only, it evals `strip(&strip_data(...))`. Drop both the `http`/`https` check and the same-origin skip. The inputs are:
  - `payload.url()` and `bundled(app)`;
  - `local = cfg!(inproc_agent) || get(app, LOCAL).unwrap_or(false)`;
  - `crate::account::computers(app)`;
  - `get::<R, String>(app, OWN)`;
  - `relay_domain(app)`.

  Update the plugin's doc comment: it now puts the strip on every page in the main window.

- [ ] **Step 5: Add `own_refresh`.** GET `{device_base}/api/remote`, using `crate::device_base(&app.state::<crate::ServerState>())` and the `ReqwestState` client with a 2 s timeout. The agent answers `{ "address": "<label>.<relay-domain>", … }` (`crates/agent/src/http/routes.rs:637-646`), and `servers.js` takes the label with `split('.')[0]`.
  - On a JSON answer, `set(app, OWN, …)` with the label, or `None` when there is no `address`.
  - When the agent does not answer, keep the last value.
  - Doc comment: one line on why, which is that the tabs show this machine once, as This device.

- [ ] **Step 6: Start both refreshes at app start.** In `lib.rs` `.setup`, after the `start_locked` line and before `Ok(())`, `tauri::async_runtime::spawn` one task. It runs `let _ = account::account_refresh(h.clone()).await;` and then `servers::own_refresh(h).await;`, where `h = app.handle().clone()`. Add a one-line comment: the tabs need a fresh list without the Servers list being opened first.

- [ ] **Step 7: Run the tests and make sure they pass**

Run: `cd crates/tauri-app && cargo test --lib servers::tests && cargo clippy --lib --tests -- -D warnings`
Expected: all `servers::tests` pass and clippy prints no warnings. If the build fails on webkit2gtk, report it and stop. Do not install packages.

- [ ] **Step 8: Commit**

```bash
git add crates/tauri-app/src/servers.rs crates/tauri-app/src/strip.js crates/tauri-app/src/lib.rs
git commit -m "feat(app): give the strip the server tabs and the one on screen"
```

### Task 2: The app's page follows a tab

**Files:**
- Modify: `public/servers.js` at `opening()`, `open()`, `boot()`, `start()`, the Sign out handler and a new `tab(hash)`.
- Modify: `public/index.html` and `public/style.css` for the position and non-modal state of the existing `#servers` dialog.
- Test: `test/servers.test.mjs`: `page()` (59-104) and the following tests after `on load, the app's own page…` (234).

**Interfaces:**
- Produces, for Task 3: the app's page acts on `#open=<encodeURIComponent(id)>` and `#local`, both when it loads (`boot`) and on `hashchange`. Either way it clears the hash with `history.replaceState`, as `boot()` does for `#servers`.

- [ ] **Step 1: Give `page()` a `hashchange` stub.** Set `globalThis.addEventListener = (type, f) => { if (type === 'hashchange') onHash = f; }`, and add `hashchange: () => onHash?.()` to what it returns.

  Model the native dialog in the stub. `showModal()` sets `open` and `modal` to true. `show()` sets only `open` to true. `close()` clears both. Calling either show method on an already open dialog in the opposite mode must throw. Support `matches(':modal')` using the stub's modal flag.
- [ ] **Step 2: Write the failing tests**

```js
const laptop = { id: 'c2', name: 'Laptop', address: 'bbbbbbbbbb' };

test('a server tab: #open= opens that computer, #local this device, and the same tab works twice', async () => {
  const two = state({ local: true, computers: [pc, laptop], current: 'c2' });
  let p = page({ servers_state: two, computer_open: null }, { hash: '#open=c1' });
  await S.start('bundled');
  assert.deepEqual(p.calls.filter(c => c[0] === 'computer_open'), [['computer_open', { id: 'c1' }]], 'the tapped one, not the one open last time');
  assert.match(p.text(), /Opening Workstation…/);
  assert.equal(globalThis.location.hash, '');

  p = page({ servers_state: two, local_choose: null }, { hash: '#local' });
  await S.start('bundled');
  assert.ok(p.calls.some(c => c[0] === 'local_choose'));
  assert.ok(!p.calls.some(c => c[0] === 'computer_open'));
  assert.ok(!p.dialog.open);
  assert.equal(globalThis.location.hash, '');

  p = page({ servers_state: state({ local: true, computers: [pc] }), computer_open: null });
  await S.start('bundled');
  for (let i = 0; i < 2; i++) {
    globalThis.location.hash = '#open=c1';
    await p.hashchange();
    await settle();
    assert.equal(globalThis.location.hash, '', 'cleared, so the same tab fires again');
  }
  assert.equal(p.calls.filter(c => c[0] === 'computer_open').length, 2);
});

test('a server tab that cannot be followed shows the list', async () => {
  let p = page({ servers_state: state({ local: false, computers: [pc] }) }, { hash: '#local' });
  await S.start('bundled');
  assert.ok(!p.calls.some(c => c[0] === 'local_choose'), 'a removed This device stays removed');
  assert.ok(p.dialog.open);

  for (const hash of ['#open=gone', '#open=%E0']) {
    p = page({ servers_state: state({ local: true, computers: [pc] }) }, { hash });
    await S.start('bundled');
    assert.ok(!p.calls.some(c => c[0] === 'computer_open'), hash);
    assert.ok(p.dialog.open, hash);
  }
});

test('a remote-only phone can switch straight from an unreachable computer to another tab', async () => {
  const p = page({
    servers_state: state({ email: 'me@example.test', computers: [pc, laptop], current: pc.id }),
    computer_open: ({ id }) => id === laptop.id ? Promise.reject("Can't reach Laptop.") : null,
  }, { hash: '#open=c2' });
  await S.start('bundled');
  assert.match(p.text(), /Can't reach Laptop\./);
  assert.ok(p.dialog.open && !p.dialog.modal);
  assert.equal(p.focused(), p.button('Retry'));
  assert.ok(p.button('All servers'));
  assert.equal(await S.dashboardShown(), false);
  assert.ok(p.nodes['#servers-close'].hidden);
  globalThis.location.hash = '#open=c1';
  await p.hashchange();
  assert.equal(globalThis.location.hash, '');
  assert.ok(p.dialog.modal);
  assert.match(p.text(), /Opening Workstation…/);
  assert.deepEqual(p.calls.filter(([cmd]) => cmd === 'computer_open').map(([, a]) => a.id), ['c2', 'c1']);
  assert.ok(!p.calls.some(([cmd]) => cmd === 'local_choose'));
});

test('failed startup offers All servers and a usable local tab', async () => {
  const p = page({
    servers_state: state({ local: true, email: 'me@example.test', computers: [pc], current: pc.id }),
    computer_open: "!Can't reach Workstation.", local_choose: null,
  });
  await S.start('bundled');
  assert.ok(p.dialog.open && !p.dialog.modal);
  await p.button('All servers').onclick();
  assert.ok(p.dialog.modal);
  assert.equal(p.buttons('Open').length, 2);
  await p.buttons('Open').at(-1).onclick();
  assert.ok(p.dialog.open && !p.dialog.modal);
  globalThis.location.hash = '#local';
  await p.hashchange();
  assert.ok(!p.dialog.open && await S.dashboardShown());
  assert.ok(p.calls.some(([cmd]) => cmd === 'local_choose'));
});
```

- [ ] **Step 3: Run them and make sure they fail**

Run: `node --test test/servers.test.mjs`
Expected: the new tests fail. Boot currently reopens the last computer, ignores tab hashes and keeps errors modal. The unchanged tests still pass. Extend the existing Retry test to assert the failed list open is non-modal and Retry restores the modal opening view.

- [ ] **Step 4: Implement `tab(hash)` in `servers.js`:**
  - `#local` runs `useHere()` when `state.local`, else `open()`.
  - `#open=…` finds the computer with `'#open=' + encodeURIComponent(c.id) === hash`. Comparing the encoded form means a malformed `%` cannot throw.
  - When there is no such computer, `open()`.
  - Otherwise, call `opening(c)`. All paths, including Retry and reopening the last computer, use that function for the opening dialog.

  In `boot()`:
  - clear the hash for `#local` and `#open=…` too, not only `#servers` and `#signin`;
  - after `if (!st) return;`, `return tab(hash)` for a tab hash, before the `#signin` and the reopen-last checks.

  In `start('bundled')`, add a `hashchange` listener for tab hashes only. It clears the hash, awaits `ready`, then re-reads `servers_state`, because the app's list may be newer than the one `boot` read. Call `tab(hash)` only with fresh state. If the read fails, show the list with the error. A stale local flag must never re-enable a removed device.
- [ ] **Step 4a: Leave the tabs usable on failure.**

  1. Move the existing `<dialog id="servers">` directly after `header.topbar` inside `.app`. Keep its markup, ids and event handlers. In CSS give `#servers[open]:not(:modal)` static positioning in normal flow. While that selector matches, hide the following dashboard siblings (`#launcher`, `#stats`, `main.content`) with the sibling combinator. Keep the header visible and interactive. Allow long error text to wrap.
  2. In `servers.js`, share the modal transition between `open()` and `opening(c)`. If the dialog is already modal leave it open. Otherwise close any non-modal instance before `showModal()`. Remove the separate `showModal()` from the last-computer branch in `boot()`. Keep the opening view modal while `computer_open` runs.
  3. On rejection, ignore a closed or superseded view using the existing `view` counter and `dlg.open`. Close the modal, call `dlg.show()` and render the error as text with the existing buttons. Focus Retry. Keep `dlg.open` true so `dashboardShown()` remains false and a failed local poll cannot open Termux setup. Do not leave a backdrop or a global focus trap.
  4. Retry calls `opening(c)`. All servers calls `open()` instead of `show()` to restore modal list behavior. The header's Servers action does the same. A valid `#local` still calls `useHere()`, which closes the panel and resumes polling. Keep the close control hidden without a local dashboard. Never fall back to choosing This device.
  5. Keep the existing account controls in the list. After a successful `account_sign_out`, remove the bundled page's `#cdash-strip` if present so names from the old account disappear at once. The next page load rebuilds it. Extend the existing Google sign-in test in `test/servers.test.mjs` near line 142. Stub a strip node and `account_sign_out` setting `signedIn = false`. Click Sign out and assert the strip is removed, the Google and GitHub sign-in buttons return and Workstation disappears.
  6. Leave `computer_open`, `reachable`, `PROBE` and sign-in redirects unchanged. A relay 503, timeout or network failure already returns the named error before the app saves a new selection. An id missing from the cached list uses `open()` directly.

- [ ] **Step 5: Run the tests and make sure they pass**

Run: `node --test test/servers.test.mjs`
Expected: PASS, all tests.

- [ ] **Step 6: Commit**

```bash
git add public/servers.js public/index.html public/style.css test/servers.test.mjs
git commit -m "feat(servers): the app's page opens the server a tab names"
```

### Task 3: The strip draws the tabs

**Files:**
- Modify: `crates/tauri-app/src/strip.js` (the whole script)
- Modify: `public/index.html:27`, the comment on `<meta name="cdash-dashboard">`

**Interfaces:**
- Consumes, from Task 1: `cdash = { bundled, tabs: [{id, name}], current }`, with `tabs` already `[]` when there is nothing to show.
- Consumes, from Task 2: the app's page acts on `#open=<id>` and `#local`.

- [ ] **Step 1: Rewrite `add()` in `strip.js`.** Drop the meta check; keep the `#cdash-strip` guard. Placement:
  1. `header = document.querySelector('header.topbar')` and `actions = header?.querySelector(':scope > .topbar-actions')`.
  2. When `actions` exists and `tabs` is empty, add nothing, as dashboards get today.
  3. When `actions` exists and there are tabs, the host goes in with `actions.before(host)`. It holds the tabs only, with no "‹ Servers" and no host name.
  4. When `actions` is missing, the bar goes at the top as today (`prepend`, same dark `.bar`): "‹ Servers", then the tabs, or `location.host` when there are none.
- [ ] **Step 2: The tabs.** A `<nav class="tabs" aria-label="Servers">` holds one `<a>` per tab.
  - `href` is `cdash.bundled + '#local'` for id `local`, else `cdash.bundled + '#open=' + encodeURIComponent(id)`.
  - `textContent` is the name.
  - The tab whose id equals `cdash.current` gets `aria-current="page"`. Its click does `preventDefault()`, except on This device. On the bundled page, mark This device only when its dashboard is visible. When the local tab exists and `cdash.current === 'local'`, sync its `aria-current` once on insertion and on changes to the bundled `#servers` dialog's `open` attribute using a MutationObserver. Clear the mark while the dialog is open and restore it when closed. Keep its `#local` link active. The opening modal blocks interaction during the check. The non-modal error panel must leave every tab usable.
  - No `innerHTML` anywhere: names come from the account.
- [ ] **Step 3: The look.** This is the look the user approved in the mock: the dashboard's `.picker-tabs` (`public/style.css:550-561`), a little shorter, from the page's variables with fixed fallbacks. Put it in the shadow style:

```css
:host{display:flex;flex:1 1 0;min-width:0;justify-content:flex-end}
/* On a phone the tabs take their own row under the logo and ⋯ (.topbar wraps: style.css:205). */
@media (max-width:560px){:host{order:1;flex-basis:100%;justify-content:flex-start}}
.tabs{display:flex;gap:2px;width:fit-content;max-width:100%;box-sizing:border-box;padding:3px;
  overflow-x:auto;white-space:nowrap;scrollbar-width:none;
  background:var(--surface-2,#ece9df);border:1px solid var(--border,#e7e4d8);border-radius:var(--r-md,10px);
  font:500 var(--fs-md,13px) var(--font-ui,system-ui,sans-serif)}
.tabs::-webkit-scrollbar{display:none}
.tabs a{display:flex;align-items:center;min-height:28px;padding:0 12px;border-radius:var(--r-sm,6px);
  color:var(--text-muted,#6f6d64);text-decoration:none}
.tabs a:hover{color:var(--text,#1f1e1d)}
.tabs a[aria-current]{background:var(--surface,#fff);color:var(--text,#1f1e1d);font-weight:600;box-shadow:var(--shadow-sm,0 1px 2px rgba(0,0,0,.08))}
:host-context([data-theme="dark"]) .tabs a[aria-current]{background:var(--surface-hover,#2a2926)}
.tabs a:focus-visible{outline:2px solid var(--accent,#d97757);outline-offset:-2px}
```

  Apply these host rules only inside the header. The fallback bar keeps its existing full-width placement and `.bar` rules.
- [ ] **Step 4: Change the comment on the meta** in `public/index.html:27` to say why the meta stays: apps from before server tabs add no "‹ Servers" strip to a page that has it, and newer apps look for `header.topbar` instead. Keep the meta itself.
- [ ] **Step 5: Run the Rust test.** `strip()` embeds the script, so this run checks that the placeholder survived the rewrite.

Run: `cd crates/tauri-app && cargo test --lib servers::tests`
Expected: PASS.

- [ ] **Step 6: Check by eye (the controller).** Use the streamed browser (CDP on port 9336) and a dev agent's dashboard. Eval the script with `__CDASH__` replaced by `{"bundled":"tauri://localhost/","tabs":[{"id":"local","name":"This device"},{"id":"A","name":"Laptop"},{"id":"B","name":"Work PC"}],"current":"A"}`. Check, in screenshots:
  - the tabs sit before the buttons, in light and dark;
  - at 390 px wide, they take their own row;
  - with 8 long names at 900 px, they scroll sideways;
  - with `tabs: []` on the dashboard, nothing shows;
  - on a page without the header, the top bar shows "‹ Servers" and the tabs.
- [ ] **Step 7: Commit**

```bash
git add crates/tauri-app/src/strip.js public/index.html
git commit -m "feat(app): server tabs in the dashboard's header"
```

### Task 4: The ⋯ menu in the dashboard's header

**Files:**
- Modify: `public/index.html:43-52` (`.topbar-actions`)
- Modify: `public/style.css`: near `.topbar-actions` (215) and `.health` (217)
- Modify: `public/app.js`:
  - the two "one open at a time" lines (145 and 684), which become one helper;
  - the health tick (1815-1816, 1828-1829);
  - `checkAgent()` (1994);
  - the menu's few lines, next to the dropdowns' document handlers (around 697).

**Interfaces:**
- Consumes: Task 2's non-modal `#servers` error state. On an app with tabs, the strip inserts itself before `.topbar-actions`, so nothing here may move that element out of `header.topbar`.
- Produces: `#more` (the ⋯ button) directly followed by `#more-menu.cb-menu`. The seven buttons keep their ids, attributes and order, each wrapped in a `<label class="more-row">` that carries its row name.

- [ ] **Step 1: Markup.** Inside `.topbar-actions`, in this order:
  - Keep the original `.health` element and its ids. Beside it add an initially CSS-hidden status with `.dot.bad`, a Disconnected label and matching tooltip. While `.app:has(#servers[open]:not(:modal))` matches, show that status in place of `.health`. This lets background polls keep updating the normal status without overwriting the failure. Apply the same phone-width label rule to both.
  - `<button id="more" class="icon-btn" type="button" aria-label="More" aria-expanded="false" aria-controls="more-menu">`. It holds an inline SVG of three circles (`viewBox="0 0 24 24"`, `fill="currentColor"`, circles at x 5, 12 and 19, y 12, r 2, `aria-hidden="true"`), because a text ⋯ rendered as a missing glyph in the mock;
  - `<div id="more-menu" class="cb-menu more-menu" hidden>`, with seven rows: `<label class="more-row"><button id="…" …unchanged…></button>Servers</label>`.

  The row names, in order: Servers, Update the agent, Remote Control, Stream codec, Remote access, Notifications, Theme. A `<label>` forwards a click on its text to its button, so the rows need no click code.
- [ ] **Step 2: CSS.**
  - `.topbar-actions` gets `position: relative`.
  - `.more-menu` overrides the dropdown's `left: 0` with `left: auto; right: 0; min-width: 220px`.
  - `.more-row` is a flex row: gap 8px, `padding: 2px 12px 2px 2px`, `border-radius: var(--r-sm)`, `font-size: var(--fs-md)`, `color: var(--text)`, `cursor: pointer`, `white-space: nowrap`. On hover it gets `background: var(--fill-hover)`.
  - `.more-row:has(> [hidden]) { display: none; }`, so a hidden button hides its row and `app.js`/`servers.js` keep setting `hidden` on the buttons as today.
  - `#more { position: relative; }`, plus a 7 px `var(--accent)` dot at its top right when it has `.has-update`.
  - Inside `@media (max-width: 560px)`, broaden the existing `.dot.ok + #health-label` selector to `#health-label` for all states. It keeps the `.sr-only` rules (`style.css:200-202`): the label leaves the screen but stays for screen readers.
- [ ] **Step 3: app.js.**
  1. Extract `function closeOtherMenus(keep)`, which closes every open `.cb-menu` except `keep` and resets its `previousElementSibling`'s `aria-expanded`. Use it at lines 145 (`keep = menu`) and 684 (`keep = ddMenu(dd)`).
  2. `#more` click toggles `#more-menu`'s `hidden` and `#more`'s `aria-expanded`, and calls `closeOtherMenus(moreMenu)` when it opens.
  3. A document click outside `#more` and `#more-menu` closes it.
  4. Escape while it is open closes it and focuses `#more`.
  5. A click on `#server-switch`, `#agent-update` or `#remote-toggle` closes it, because those open a dialog. The switch rows leave it open, so their new state shows.
  6. Where `#health-label`'s text is set (1816 and 1829), set the same text as `title` on `.health`.
  7. In `checkAgent()`'s `running !== bundled` branch, add `$('#more').classList.add('has-update')`.
- [ ] **Step 4: Run the whole JS suite**

Run: `npm test`
Expected: PASS. `test/frontend-guards.test.mjs` reads `index.html` in several places. If one of its checks breaks on the moved buttons, fix the markup to keep what it guards. Do not loosen the check.

- [ ] **Step 5: Check by eye (the controller).** Use the streamed browser and a dev agent on this branch's `public/`. In light, dark, 1280 px and 390 px:
  - ⋯ opens and closes;
  - hidden rows stay hidden;
  - Theme flips and the menu stays open, while Servers closes it;
  - Model or Effort opening closes ⋯;
  - Escape returns focus to ⋯;
  - "Connected" goes at 390 px and the dot keeps its tooltip.

  Then eval Task 3's strip on the same page and check the tabs, the dot and ⋯ together, against the mock the user agreed.
- [ ] **Step 6: Real-window check (the controller).** With the packages from "Before Task 1" in place, run the app under `xvfb-run` (the binary `cargo build -p cdash-tauri` produces). Use an isolated temporary app data directory and seed its `servers.json` with one test computer, keeping the normal profile untouched; with This device, that makes two servers. Confirm:
  - the strip runs on `tauri://localhost/`: the tabs show;
  - a tab tap reaches `#open=`.

  With a controllable test relay or a stubbed `computer_open` in a browser fixture, fail Laptop with `Can't reach Laptop.` on a three-computer profile. At 390 px and 1280 px check that the message appears below the header, Retry has focus and no local dashboard controls appear. No tab has `aria-current`. The visible dot is red and says Disconnected even after a successful local poll. Click Work PC directly and verify exactly one open for it. Repeat using Tab and Enter. Check Retry, All servers, switching to This device when present, and the single-server startup failure with no tab row. Use real input events here because invoking a handler directly bypasses the browser's modal restrictions.

  If the app cannot run headless here, record the desktop check as outstanding.

- [ ] **Step 6a: Check Android without Termux.** Use a relay-enabled build and a fresh app profile with no local agent. Sign in under **My computers** and open a linked computer. With one computer there is no tab row. With two, both remote names appear and there is no This device tab. Switch between them, take one test computer offline, then tap the other directly from the error screen. Confirm that neither sign-in nor opening an unreachable computer prompts for Termux. Check that All servers still shows Add a computer and Sign out. In a disposable test profile, sign out and check that account tabs disappear and the Google and GitHub sign-in buttons return. Record this separately if no Android device or emulator is available.
- [ ] **Step 7: Commit**

```bash
git add public/index.html public/style.css public/app.js
git commit -m "feat(dashboard): fold the header's buttons into a ⋯ menu"
```
