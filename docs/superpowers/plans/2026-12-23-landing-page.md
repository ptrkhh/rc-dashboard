# Landing Page Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `https://<relay-domain>/` shows strangers a landing page with a live demo, and still takes people who are signed in, or opening a computer, straight where they were going.

**Architecture:** One document, `index.html`, holds the landing page and the "My computers" view. A tiny script in the head, `boot.js`, picks one before the first paint by setting `data-view` on `<html>`; `app.js` corrects it once the account service has answered. The demo is an `<iframe>` filled by script: `demo-state.js` holds what happens (testable in Node), `demo.js` draws it with the dashboard's own stylesheet. The relay embeds every file, as today.

**Tech Stack:** Rust (axum) in `crates/relay`, plain classic scripts and CSS, `node --test`, Playwright only for the scripts run by hand. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-22-landing-page-design.md`. The exact copy, layout and demo behaviour are in `docs/superpowers/specs/2026-12-22-landing-page-mockup.html` ("the mockup"), its `-frame.css`, `-desktop.webp` and `-history.webp`. Port it; do not ship it.

## Global Constraints

- Copy comes from the mockup word for word. The demo's "This is a demo" replies included.
- Never on the landing page: "only" your account can open a computer; a relay-trust section or link; "RC Dashboard installs Claude Code on your phone"; "every past session" or "all your sessions"; Codex or OpenCode sessions opening in the Claude app; the agent's browser on Android.
- Sign-in returns to exactly `https://<host>/`. `/open?host=…&next=…`, sign-in and sign-out work as they do now.
- No inline script, style or handler in the HTML. No `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write` or `eval`. What a visitor types goes in as text.
- Scripts, styles, fonts and pictures load only from the page's own name. `index.html` may name `github.com/ptrkhh/rc-dashboard` and its `raw.githubusercontent.com` files, and link to `#` anchors, nothing else outside. Scripts and stylesheets name no origin; only the font rule in `landing.css` and the dashboard's own stylesheet use `url()`.
- No analytics, no trackers, no request from the demo.
- `X-Frame-Options: DENY` and `no-store` on everything the relay answers itself, except pictures and the font: `public, max-age=86400`.
- First load without pictures under 800 KB before compression. Text contrast at least 4.5:1. The landing page is light only; "My computers" and Privacy keep light and dark.
- The operator's machine is "the operator's own machine" in every file. Commits end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.
- Do not push, tag, release or deploy. Those are the user's calls.

## Review Focus

1. **A browser that blocks storage** (strict privacy settings): `localStorage` throws. The landing page must still show. Test in Task 2.
2. **Sign-in pressed twice, or before the settings have loaded:** one sign-in starts, once they have. Test in Task 2.
3. **Signing out while scrolled down:** the landing page opens at the top, where the "You are signed out" message is. Test in Task 2.
4. **Odd folders typed into the demo's launcher** (empty, `/`, trailing slash): no "undefined" session. Test in Task 5.
5. **A phone in dark mode, a 320 px screen, a rotation while the demo is in use:** still light, no sideways scroll, the open chat stays. Checked in Task 6's browser script.

## Files

| File | Job |
|---|---|
| `crates/relay/page/index.html` | The one document: landing page, "My computers", script tags |
| `crates/relay/page/boot.js` (new) | Which view to paint first |
| `crates/relay/page/app.js` | Accounts and computers; which view is right; messages in either |
| `crates/relay/page/landing.css` (new), `style.css` | One stylesheet per view, each scoped to it |
| `crates/relay/page/landing.js` (new) | Download button and Copy link |
| `crates/relay/page/demo-state.js`, `demo.js`, `demo.css` (new) | The demo: what happens, how it is drawn, extra styles |
| `crates/relay/page/img/*.webp` (new) | Four pictures. Here because the relay's Docker build leaves out `docs/` |
| `crates/relay/src/page.rs`, `lib.rs` | Serving and caching |
| `scripts/screenshots.mjs` | Makes the README's pictures and the page's |
| `scripts/check-landing.mjs` (new) | The checks that need a real browser |
| `docs/android.md` (new) | The guide behind "Set it up on Android" |

---

### Task 1: Pictures

**Files:**
- Modify: `scripts/screenshots.mjs`, `public/index.html:9,40`, `public/manifest.json:34`
- Create: `crates/relay/page/img/{desktop,history,terminal,browser}.webp`, `docs/screenshots/share.png`
- Regenerate: `docs/screenshots/*.png`

**Interfaces:**
- Produces: `desktop.webp` 2560×1600 (list on the left scrolled to the running sessions, storefront chat open); `history.webp` (one row of three old sessions with a 14 px margin, taken at 2x from a 1280 px wide page: 2416 px wide); `terminal.webp` (phone frame) and `browser.webp` (window frame), both cut to the frame's edge, no shadow.

- [ ] **Step 1: Bring the branch up to date.** `git fetch && git merge origin/master`. It is two merged pull requests behind (#110, #111).
- [ ] **Step 2: Change the app's tagline** to `One remote for Claude Code, Codex and OpenCode` in the header (`brand-sub`) and, with a full stop, in the description of `public/index.html` and `public/manifest.json`. `grep -rn "Remote Control Dashboard" public crates` then finds nothing.
- [ ] **Step 3: Fix the script's sample data.** Running sessions: `storefront · panda` (Claude), `mobile-app · koala` (make it OpenCode: `provider: 'opencode', nativeTerminal: true`, model `opencode/big-pickle`, no effort), `api-gateway · fox` (Codex). Old ones have real titles: `Ship release 2.4`, `Easier start guide`, `Staging to Postgres 17`, `One login check`, `Camera crash on Android 15`, `Faster home page`, `Keep failed exports`, in the order they are listed. The animals the script had are mostly not in the app's list (`crates/agent/src/collect/names.rs`).
- [ ] **Step 4: Add the page's pictures.** Give `compose` a `flat` option (no stage padding, no `box-shadow`) and write WebP at quality 0.82 through a canvas in the `sheet` page (`toDataURL('image/webp', .82)`), so no image tool is needed. `share.png` is the desktop picture cut to 1200×630 from its top left.
- [ ] **Step 5: Run it:** `PLAYWRIGHT=<playwright-core>/index.mjs CHROME=/usr/lib/chromium/chromium node scripts/screenshots.mjs`. Expected: one `wrote …` line per picture, `ls -l crates/relay/page/img` under 500 KB in all.
- [ ] **Step 6: Look at every picture.** All three agents and the new tagline show in `desktop.webp`, no title is cut off in `history.webp`, no shadow at any edge. The container lacks Georgia and Cascadia Code; if the README's pictures look worse than the ones they replace, keep the old frames' fonts by running the script on a computer that has them, and say so in the report.
- [ ] **Step 7:** `npm test`, then commit: `feat: new tagline, and pictures for the landing page`.

### Task 2: One page, three states

**Files:**
- Create: `crates/relay/page/boot.js`, `crates/relay/page/landing.css`
- Modify: `crates/relay/page/index.html`, `crates/relay/page/app.js`, `crates/relay/page/style.css`
- Test: `test/relay-page.test.mjs`

**Interfaces:**
- Produces: `globalThis.cdashBoot.viewFor({ path, search, keys, pending }): 'landing' | 'app'`, where `keys` are `localStorage`'s keys and `pending` is `sessionStorage['cdash-open']`; `<html data-view>`; elements `#landing`, `#app-view` (holding `#app`), `#landing-alert` (`role=alert`), `#landing-status` (`role=status`), four buttons with `data-signin="google"` or `"github"`; `#demo` and `#download`, `#copy` for later tasks, `#demo` and `#copy` shipped `hidden`.

- [ ] **Step 1: Write the failing tests for the first paint.**

```js
await import('../crates/relay/page/boot.js');
test('the first paint: the landing page for strangers, never for someone signed in or on the way', () => {
  const at = o => globalThis.cdashBoot.viewFor({ path: '/', search: '', keys: [], pending: null, ...o });
  assert.equal(at({}), 'landing');
  assert.equal(at({ keys: ['sb-abc-auth-token'] }), 'app');
  assert.equal(at({ keys: ['sb-abc-auth-token-code-verifier', 'x'] }), 'landing', 'a sign-in that was given up');
  assert.equal(at({ search: '?code=abc' }), 'app', 'back from Google or GitHub');
  assert.equal(at({ search: '?error=access_denied' }), 'landing');
  assert.equal(at({ path: '/open', search: `?host=${H}` }), 'app');
  assert.equal(at({ pending: `host=${H}&next=%2F` }), 'app');
});
```

- [ ] **Step 2: Extend the `visit` harness.** Its `document` also answers `#landing-alert`, `#landing-status` (made with `el`), `querySelectorAll('[data-signin]')` (four `el('button')` with `dataset.signin`), `title`, and a `documentElement.dataset` whose `view` setter logs `['view', v]`, starting from `viewFor`. Add the global `scrollTo` (logged) and two options: `config` (what `/config.json` answers, or an Error) and `localStorageKeys` (there before the page loads). `w` gains `signIn(provider)` (that provider's first landing button), `signInButtons`, `landingAlert`, `landingStatus` and `title()`. The harness waits for the page to settle on either view.
- [ ] **Step 3: Write the failing tests for the states.** Existing signed-out tests move to `w.signIn('google')`; the tests for an open that waits keep the short view and its two buttons.

```js
test('signed out: the landing page stays, and all four buttons sign in', async () => {
  await visit({ session: null }, async w => {
    assert.deepEqual(w.did('view'), [], 'never switched');
    for (const b of w.signInButtons) await b.click();
    assert.deepEqual(w.did('oauth').map(c => c[1].provider).sort(), ['github', 'github', 'google', 'google']);
    assert.ok(w.did('oauth').every(c => c[1].options.redirectTo === 'https://relay.test/'));
  });
});
test('signed in: My computers from the start, with its own title', async () => {
  await visit({ localStorageKeys: ['sb-acct-auth-token'] }, async w => {
    await w.until(() => w.row('Laptop'), 'the list');
    assert.ok(!w.did('view').some(c => c[1] === 'landing'));
    assert.equal(w.title(), 'My computers');
  });
});
test('signing out shows the landing page from the top, with the news announced there', async () => {
  await visit({ localStorageKeys: ['sb-acct-auth-token'], rpc: { sign_out: ok({ ok: true }) } }, async w => {
    await w.until(() => w.row('Laptop'), 'the list');
    await w.button('Sign out').click();
    assert.equal(w.did('view').at(-1)[1], 'landing');
    assert.match(w.landingStatus.textContent, /^You are signed out\./);
    assert.deepEqual(w.did('scrollTo').at(-1), ['scrollTo', 0, 0]);
    assert.match(w.title(), /^RC Dashboard: one remote/);
  });
});
test('settings that will not load: the landing page stays quiet until someone signs in', async () => {
  await visit({ session: null, config: () => new TypeError('Failed to fetch') }, async w => {
    assert.equal(w.landingAlert.textContent, '');
    await w.signIn('google').click();
    assert.equal(w.landingAlert.textContent, "This page couldn't load its settings. Reload to try again.");
  });
});
test('a double press, or one before the settings have loaded, starts one sign-in', async () => {
  let load; const config = () => new Promise(r => { load = () => r({ url: 'https://acct.example.test', key: 'public-key' }); });
  await visit({ session: null, config }, async w => {
    const b = w.signIn('google'); const first = b.click(); b.click(); load(); await first;
    assert.equal(w.did('oauth').length, 1);
  });
});
test('a browser that blocks storage still gets the landing page', () => {
  const blocked = { get localStorage() { throw new Error('denied'); }, get sessionStorage() { throw new Error('denied'); } };
  const doc = { documentElement: { dataset: { view: 'landing' } } };
  assert.doesNotThrow(() => globalThis.cdashBoot.apply(doc, { pathname: '/', search: '' }, blocked));
  assert.equal(doc.documentElement.dataset.view, 'landing');
});
```

- [ ] **Step 4: Update the house-rule tests.** `boot.js` is the one script in the head, after both stylesheets; the body ends with `/vendor/supabase.js`, `/state.js`, `/app.js`, in that order (Tasks 4 and 6 add to the list). `href` may also be `#…` or start with `https://github.com/ptrkhh/rc-dashboard`; `content` may start with `https://raw.githubusercontent.com/ptrkhh/rc-dashboard/`. `landing.css` has exactly one `url(`, `/vendor/InterVariable.woff2`. Every `src` under `/img/` exists in `page/img`.
- [ ] **Step 5: Run** `node --test test/relay-page.test.mjs`. Expected: the new tests fail, `cdashBoot` undefined first.
- [ ] **Step 6: Write `boot.js`:** `viewFor` as above and `apply(document, location, window)`, which reads storage in a `try` and sets `data-view`. It calls `apply` itself when there is a `document`.
- [ ] **Step 7: Port the page.** `index.html` gets `data-view="landing"` on `<html>` (right without JavaScript), then `#landing` with the mockup's body, `#landing-alert` and `#landing-status` right under its header, and `#app-view` around today's `<main id="app">` and its footer. Real links: `/privacy`, `/icon.svg`, `/img/…` with `width`, `height` and `loading="lazy"`; "Set it up on Android" goes to `https://github.com/ptrkhh/rc-dashboard/blob/master/docs/android.md`. The `<noscript>` line stays, under the header. Head: title `RC Dashboard: one remote for Claude Code, Codex and OpenCode`, icon `/icon.svg`, and this description, also as `og:description`: `Start, resume and talk to Claude Code, Codex and OpenCode sessions on your own computer, from your phone or any browser. Free and open source.` `og:image` is `https://raw.githubusercontent.com/ptrkhh/rc-dashboard/master/docs/screenshots/share.png`; `twitter:card` is `summary_large_image`.
- [ ] **Step 8: Scope the styles.** `landing.css` is the mockup's `<style>` inside `html[data-view="landing"] { … }` (CSS nesting; `:root` and `html` become `&`), with `color-scheme: light` and `#app-view` hidden. `style.css` goes inside `html:not([data-view="landing"]) { … }` the same way and hides `#landing`. `privacy.html` has no `data-view`, so nothing changes there. The mockup's crops for the framed pictures (`.web`, `.tel`) go: the new files have no margin to cut.
- [ ] **Step 9: Change `app.js`.** `setView(v)` sets `data-view` and the title. `say` and `tell` write to the regions of the view on screen and clear the others. `signedOut()` shows the short view if an open waits, else the landing page from the top. The four landing buttons share one `signIn(provider)` with the short view; it waits for the settings and ignores a second press while one is under way. When the settings fail, only the `app` view says so at once.
- [ ] **Step 10: Run** `node --test test/relay-page.test.mjs`. Expected: all pass. Commit: `feat(relay): a landing page for visitors who are not signed in`.

### Task 3: The relay serves and caches it

**Files:**
- Modify: `crates/relay/src/page.rs`, `crates/relay/src/lib.rs:72-78`
- Test: `crates/relay/tests/relay.rs`

**Interfaces:**
- Consumes: Task 1's pictures, Task 2's files.
- Produces: `fn asset(kind: &'static str, bytes: &'static [u8]) -> MethodRouter` in `page.rs`, beside `file`, adding `Cache-Control: public, max-age=86400`.

- [ ] **Step 1: Write the failing test** `pictures_and_the_font_may_be_kept_for_a_day_and_nothing_else`: `/img/desktop.webp`, `/img/history.webp`, `/img/terminal.webp`, `/img/browser.webp` (`image/webp`), `/icon.svg`, `/icon-light.svg` (`image/svg+xml`) and `/vendor/InterVariable.woff2` (`font/woff2`) answer 200 with that type, their own file's length, `cache-control: public, max-age=86400` exactly once and `x-frame-options: DENY`. `POST /img/desktop.webp` is 405 with `no-store`. Under `HOST_A` the same paths are the computer's. Add `/boot.js` and `/landing.css` to `the_page_is_served_on_the_relays_own_name`.
- [ ] **Step 2: Run** `cargo test -p cdash-relay --locked`. Expected: FAIL, 404.
- [ ] **Step 3: Implement.** The `no_store` layer only fills in a missing header (`entry(CACHE_CONTROL).or_insert(…)`). Icons and font come from `../../../public/`, not a copy. Correct the comments on `file` and `no_store`, which say every answer is `no-store`.
- [ ] **Step 4: Run** the same command and `cargo clippy -p cdash-relay --all-targets --locked -- -D warnings`. Expected: pass, clean.
- [ ] **Step 5: Check the build's context.** No `include_bytes!` or `include_str!` in `crates/relay/src` may point into a folder `.dockerignore` leaves out (`docs`, `test`, `scripts`, `deploy`). There is no Docker in the development container; CI builds and boots the image.
- [ ] **Step 6: Commit:** `feat(relay): serve the landing page's files, pictures cached for a day`.

### Task 4: Download button and Copy link

**Files:**
- Create: `crates/relay/page/landing.js`
- Modify: `crates/relay/page/index.html`, `crates/relay/src/page.rs`
- Test: `test/relay-page.test.mjs`, `crates/relay/tests/relay.rs`

**Interfaces:**
- Produces: `globalThis.cdashLanding.downloadFor({ ua, touchPoints }): { label: string, file: string | null }`.

- [ ] **Step 1: Write the failing test** `the download button names the visitor's system` with real user-agent strings:

| Visitor | `label` | `file` |
|---|---|---|
| Windows | `Download for Windows` | `cdash-tauri-windows-x64.exe` |
| Mac, 0 touch points | `Download for Mac with Apple silicon` | `cdash-tauri-macos-arm64.dmg` |
| Linux | `Download for Linux` | `cdash-tauri-linux-x64.AppImage` |
| Android | `Download for Android` | `cdash-dashboard-android-arm64.apk` |
| iPhone; Mac with 5 touch points (an iPad); ChromeOS; empty | `See all downloads` | `null` |

  Second test, `every file on the page is one the release makes`: each `releases/latest/download/<file>` in `index.html` and `landing.js` appears in `.github/workflows/native-desktop.yml`, once its `${{ matrix.arch }}` is read as both `x64` and `arm64`.
- [ ] **Step 2: Run,** expected FAIL. **Step 3: Implement.** `#download` ships as a link to `…/releases/latest` reading "See all downloads", so it works without the script. "Other systems" stays the mockup's `<details>`. `#copy` is unhidden by the script, copies `location.origin + '/'`, then reads "Copied"; if the browser refuses, it reads as the address itself. `landing.js` builds addresses from `#download`'s own `href`, so it names no origin. Serve it, and add it to the script list after `/app.js`.
- [ ] **Step 4: Run** `node --test test/relay-page.test.mjs` and `cargo test -p cdash-relay --locked`. Expected: pass. **Step 5: Commit:** `feat(relay): a download button for the visitor's system`.

### Task 5: What happens in the demo

**Files:**
- Create: `crates/relay/page/demo-state.js`
- Test: `test/relay-demo.test.mjs`

**Interfaces:**
- Produces: `globalThis.cdashDemo.create({ wait, changed, named, finished })`: `wait(ms)` returns a promise, `changed(session)` asks for a redraw, `named(animal)` fires when a real name replaces one, `finished(session)` when background work ends. It returns `{ running, old, launch(dir, agent, model, effort), resume(s), end(s), rename(s, title), answer(s, text), send(s, text), stop(s), finish(s), find(list, query) }`. `launch` returns the session or `null`. Also `cdashDemo.MODELS`, `ANIMALS` and `effortsFor(agent)`.
- A session: `{ title, name, project, agent, model, effort, branch, mark, age, working, since, web, peek, todo, done, diff, ask, log, pinned, summary, next, when }`; `log` is a list of `[kind, text]`, kind `me`, `say`, `did`, `busy` or `out`.

- [ ] **Step 1: Write the failing tests.** `create(o)` in the tests calls `cdashDemo.create` with `wait` resolving at once and empty callbacks, unless `o` says otherwise.

```js
test('answering the waiting question gives the koala its real name', async () => {
  const named = []; const d = create({ named: a => named.push(a) });
  const s = d.running.find(s => s.ask);
  assert.equal(s.title, 'mobile-app · koala'); assert.equal(s.agent, 'OpenCode');
  await d.answer(s, 'SQLite');
  assert.equal(s.ask, null); assert.equal(s.title, 'mobile-app · Save posts offline'); assert.deepEqual(named, ['koala']);
  assert.deepEqual(s.log.slice(-2), [['me', 'SQLite'], ['say', 'Got it: SQLite. This is a demo, so the work stops here.']]);
});
test('an animal stays until the third message, and a name given by hand always stays', async () => {
  const d = create(); const s = d.launch('/home/dev/projects/docs-site', 'Codex', 'gpt-6.1-sol', 'high');
  assert.equal(s.title, 'docs-site · penguin');
  await d.send(s, 'one'); await d.send(s, 'two'); assert.equal(s.title, 'docs-site · penguin');
  await d.send(s, 'three'); assert.equal(s.title, 'docs-site · Just trying out the demo');
  const p = d.running.find(s => s.title === 'storefront · panda'); d.rename(p, 'Mine');
  await d.send(p, 'x'); await d.send(p, 'y'); assert.equal(p.title, 'Mine');
});
test('what is typed stays text', async () => {
  const d = create(); const s = d.running[0]; await d.send(s, '<img src=x onerror=alert(1)>');
  assert.ok(s.log.some(([k, t]) => k === 'me' && t === '<img src=x onerror=alert(1)>'));
});
test('a stopped reply never arrives', async () => {
  let go; const d = create({ wait: () => new Promise(r => { go = r; }) }); const s = d.launch('/x', 'Claude', 'Opus', 'medium');
  const sent = d.send(s, 'hello'); d.stop(s); go(); await sent;
  assert.deepEqual(s.log.at(-1), ['did', 'Stopped']); assert.equal(s.working, false);
});
test('odd folders', () => {
  const d = create(); const t = dir => d.launch(dir, 'Claude', 'Opus', 'medium')?.title.split(' · ')[0];
  assert.equal(t(''), undefined); assert.equal(t('   '), undefined); assert.equal(t('/'), '/'); assert.equal(t('/home/dev/blog/'), 'blog');
});
test('ending a session makes it resumable, and resuming brings it back', () => {
  const d = create(); const s = d.running[0]; const [r, o] = [d.running.length, d.old.length];
  d.end(s); assert.deepEqual([d.running.length, d.old.length], [r - 1, o + 1]);
  d.resume(d.old.at(-1)); assert.deepEqual([d.running.length, d.old.length, d.running[0].title], [r, o, s.title]);
});
test('search looks at names, agents, models, branches, summaries and messages', () => {
  const d = create(); const hits = q => [...d.find(d.running, q), ...d.find(d.old, q)].map(s => s.project);
  assert.deepEqual(hits('postgres'), ['infra']); assert.equal(hits('').length, 7); assert.deepEqual(hits('zzz'), []);
});
test('every animal is one the app really uses', () => {
  const real = [...read('../crates/agent/src/collect/names.rs').match(/ANIMALS[^=]*= \[([^\]]*)\]/)[1].matchAll(/"(\w+)"/g)].map(m => m[1]);
  assert.equal(real.length, 32);
  for (const f of ['../crates/relay/page/demo-state.js', '../scripts/screenshots.mjs'])
    for (const [, a] of read(f).matchAll(/ · ([a-z]+)'/g)) assert.ok(real.includes(a), `${f}: ${a}`);
  for (const a of cdashDemo.ANIMALS) assert.ok(real.includes(a), a);
});
test('efforts per agent', () => {
  const names = a => cdashDemo.effortsFor(a).map(e => e[1]);
  for (const a of ['Claude', 'Codex']) assert.deepEqual(names(a), ['Low', 'Medium', 'High', 'xHigh', 'Max']);
  assert.deepEqual(names('OpenCode'), ['Default', 'high']); assert.deepEqual(names('Terminal'), []);
});
```

- [ ] **Step 2: Run** `node --test test/relay-demo.test.mjs`, expected FAIL. **Step 3: Implement** by moving the mockup's sample data and `reply`, `finish`, `send`, `stop`, `launch`, `resume`, `end` and the naming rule, with the full field names above. No `document` in this file.
- [ ] **Step 4: Run,** expected PASS. **Step 5: Commit:** `feat(relay): the landing page demo's sample data and rules`.

### Task 6: The demo on the page

**Files:**
- Create: `crates/relay/page/demo.js`, `crates/relay/page/demo.css`, `scripts/check-landing.mjs`
- Modify: `crates/relay/page/index.html`, `crates/relay/src/page.rs`, `test/relay-page.test.mjs`, `crates/relay/tests/relay.rs`

**Interfaces:**
- Consumes: `cdashDemo` (Task 5); `#demo`, `#df`, `#pet`, `#say` in the page.
- Produces: `/demo-state.js`, `/demo.js`, `/demo.css` and `/dash.css` (`public/style.css` itself; its font address resolves to `/vendor/InterVariable.woff2`).

- [ ] **Step 1: Write the failing tests.** House rules cover the three new files; the script list ends `/landing.js`, `/demo-state.js`, `/demo.js`; the relay serves the four paths with `no-store`, `/dash.css` equal to `public/style.css`.
- [ ] **Step 2: Write `scripts/check-landing.mjs`.** Like `screenshots.mjs`, it answers every request from the files, so nothing runs; with an address as argument it checks that site. `PLAYWRIGHT` and `CHROME` as there. It runs these in parallel, prints one line each, exits 1 on any failure and finishes within a minute:
  - 1280×900, 1280×680 and 390×844: opens on the koala's question; focus still on the page; Submit in view. Answer; the chat title, `#pet` ("Bye, koala. …") and `#say` change; close the chat. Then effort, model, folder, launch, task list, Changes, session settings, a draft that survives a redraw, `<b>hi</b>` as text, Stop, terminal with `/model`, browser postcode, search, pin, rename, hide, end, resume, Remote Control, dark theme.
  - No page error, no request off the page's own name, no sideways scroll, also at 320 px and after turning a 390×844 phone on its side with the chat open.
  - Keyboard only and reduced motion. JavaScript off: the page reads, no demo, no Copy link.
  - `demo.js` cut short, throwing at once, and throwing while drawing: `#demo` stays hidden.
  - Touch: one swipe over the open chat moves the page.
  - Every comparison row shows all three products at 390 px. Contrast at least 4.5:1 for all page text, with the device set to dark too.
  - "Other systems" opens by mouse and keyboard. With an address given, every outside link answers 200.
- [ ] **Step 3: Run both,** expected FAIL. **Step 4: Port** the rest of the mockup's script to `demo.js` and its `-frame.css` to `demo.css`. Keep: shown only once drawn; first view set without taking the focus; the list behind an open view locked; the swipe rules.
- [ ] **Step 5: Run** `npm test`, `cargo test -p cdash-relay --locked` and `node scripts/check-landing.mjs`. Expected: all pass. The scripts that checked the mockup are a head start if they still exist: `/tmp/claude-1009/s/945283036987/scratchpad/v8/{demo-check-v9,a11y9,swipe,broken,links}.mjs`.
- [ ] **Step 6: Compare** page and mockup side by side at 1280 and 390 px, top to bottom. **Step 7: Commit:** `feat(relay): a live demo on the landing page`.

### Task 7: Privacy and the relay's guide

**Files:**
- Modify: `crates/relay/page/privacy.html`, `docs/relay.md:1-5,110-117`, `README.md` (Release builds: the new script)
- Test: `crates/relay/tests/relay.rs`

- [ ] **Step 1: Write the failing assertion** in the privacy test: the body contains `whoever controls either could also open the computers you use through this relay`.
- [ ] **Step 2: Implement.** Cloudflare's item becomes: "**Cloudflare** carries all traffic to this address and decrypts it on the way. Cloudflare and the operator could see what passes through, your computers' pages included, and whoever controls either could also open the computers you use through this relay." The first sentence covers "the pages at this address and the relay that connects you to your computers". "Last changed" is the day of this commit.
- [ ] **Step 3: `docs/relay.md`:** `/` is the landing page, and "My computers" once signed in. Add to its checks: `/` shows the landing page with a working demo in a private window; signing in with Google and with GitHub ends on My computers.
- [ ] **Step 4: Run** `cargo test -p cdash-relay --locked`; commit: `docs: say who could open a computer, and what the relay's front page is`.

### Task 8: The Android guide

**Files:**
- Create: `docs/android.md`
- Modify: `README.md` (one link from "Platform notes", Android)

**Needs from the user:** which Claude Code, Codex and OpenCode builds run on their device. Without an answer, use the ones the spec lists as new enough.

- [ ] **Step 1: Write it,** in this order, each part with its commands: a spare phone first, and why (agents act without asking permission); Termux from F-Droid, not the Play Store; `pkg install git nodejs python tmux`; one build per agent, each named as community-made, with its version floor (Codex 0.162.1, OpenCode 2.1.4 within version 2, command named `opencode`) and why `guysoft/opencode-termux` does not work; the app's setup command, with the app kept on screen; linking the phone; Shizuku and `rish`; root; `signal 9`, with `rish -c 'settings put global settings_enable_monitor_phantom_procs false'` and `rish -c 'device_config put activity_manager max_phantom_processes 2147483647'`.
- [ ] **Step 2: Mark what is untried.** The first line reads "Not yet followed from start to finish on a real device." It goes only when the launch list's device test has passed.
- [ ] **Step 3: Check** every link answers 200 and every version against its project's page. Commit: `docs: run the agents on an Android phone`.

### Task 9: The whole thing

- [ ] **Step 1:** in parallel, `npm test`; `cargo test --all --locked`; `cargo clippy --all-targets --locked -- -D warnings -D clippy::disallowed_types`; `node scripts/check-landing.mjs`. Expected: all pass.
- [ ] **Step 2: Run the real relay** on 127.0.0.1 with the smoke values from `.github/workflows/ci.yml:57-70`, on a free port, and open it in a browser: landing page, demo, Privacy, `/open?host=<uuid>` (the short view). Stop only that process.
- [ ] **Step 3: Weigh the first load** without `/img/`: under 800 KB.
- [ ] **Step 4:** Go through the spec section by section against the running page. Report anything that differs.

## Before it goes live (with the user, not part of the build)

1. On a real Android device, follow `docs/android.md`, launch all three agents and try the four example prompts. Remove from the page what does not work.
   Watch three things the reviews could only read: OpenCode's start through `bun` (the agent waits
   5 s for `--version` and 10 s for `serve`), whether a Claude session started by hand in Termux
   is listed (its process may be named `current`), and the steps for Shizuku. Start from a clean
   Termux with all three agents ticked in the setup window (#115), which nobody has done yet.
   Then drop the guide's first line.
2. A notification from a finished session on a real phone and on a Windows computer.
3. A release containing #110 and #111, made as a draft until its files are attached, so "whichever agents you already use" is true and no download link breaks. First check that the workflow can attach to a draft.
   Best before or together with the merge: merging publishes `docs/android.md`, and v0.14.0
   refuses Codex without Claude Code.
4. The comparison checked again against both products' docs, and its date.
5. The user agrees to the deployment. It rebuilds the relay on the operator's own machine and drops open connections for a moment.
6. On the live page: `node scripts/check-landing.mjs https://<relay-domain>/`, a real sign-in with Google and with GitHub, `/open` from a computer's address, Safari on an iPhone, Firefox.
