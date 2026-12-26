// The relay's "My computers" page: its pure logic, the files' shape, and app.js run against a
// fake account service, a fake DOM and a fake network (there is no real Supabase project here).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const read = f => readFileSync(new URL(f, import.meta.url), 'utf8');
const html = read('../crates/relay/page/index.html');
const css = read('../crates/relay/page/style.css');
const landingCss = read('../crates/relay/page/landing.css');
const bootSrc = read('../crates/relay/page/boot.js');
const stateSrc = read('../crates/relay/page/state.js');
const app = read('../crates/relay/page/app.js');
const landingSrc = read('../crates/relay/page/landing.js');
const demoStateSrc = read('../crates/relay/page/demo-state.js');
const demoSrc = read('../crates/relay/page/demo.js');
const demoCss = read('../crates/relay/page/demo.css');
const dashCss = read('../public/style.css'); // the demo's /dash.css
const workflow = read('../.github/workflows/native-desktop.yml');

await import('../crates/relay/page/boot.js');
await import('../crates/relay/page/landing.js');
await import('../crates/relay/page/state.js');
const P = globalThis.cdashPage;
const H = '7d0c5f0e-8f0a-4c1e-9b7a-2f4d6c8e1a3b';
const LANDING_TITLE = 'RC Dashboard: one remote for Claude Code, Codex and OpenCode';

// ---------------------------------------------------------------- pure logic

test('state: online when reachable, connecting within 10 minutes, else offline', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  assert.equal(P.stateLabel({ last_seen: '2026-12-05T11:55:00Z' }, true, now), 'Online');
  assert.equal(P.stateLabel({ last_seen: '2026-12-05T11:55:00Z' }, false, now), 'Connecting');
  assert.match(P.stateLabel({ last_seen: '2026-12-05T11:49:00Z' }, false, now), /^Offline/);
});

test('an offline computer says when it was last seen', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  const at = ago => P.stateLabel({ last_seen: new Date(now - ago).toISOString() }, false, now);
  assert.equal(at(11 * 60e3), 'Offline, last seen 11 minutes ago');
  assert.equal(at(60 * 60e3), 'Offline, last seen 1 hour ago');
  assert.equal(at(5 * 3600e3), 'Offline, last seen 5 hours ago');
  assert.equal(at(24 * 3600e3), 'Offline, last seen 1 day ago');
  assert.equal(at(3 * 86400e3), 'Offline, last seen 3 days ago');
  assert.equal(P.stateLabel({ last_seen: null }, true, now), 'Online', 'a computer that answers is online');
});

test('a computer never seen reads Connecting for 10 minutes after it linked, then Offline', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  const linked = ago => P.stateLabel({ last_seen: null, created_at: new Date(now - ago).toISOString() }, false, now);
  assert.equal(linked(0), 'Connecting');
  assert.equal(linked(10 * 60e3), 'Connecting');
  assert.equal(linked(10 * 60e3 + 1000), 'Offline, not seen yet');
  assert.equal(linked(3 * 86400e3), 'Offline, not seen yet');
  assert.equal(P.stateLabel({ last_seen: null }, false, now), 'Offline, not seen yet', 'no link time at all');
});

test('pending open takes a uuid host and a path, nothing else', () => {
  assert.deepEqual(P.pendingOpen(`?host=${H}&next=%2Fx`), { host: H, next: '/x' });
  assert.equal(P.pendingOpen('?host=evil.test&next=/'), null);
  assert.equal(P.pendingOpen(`?host=${H}&next=https://evil.test/`).next, '/');
  assert.equal(P.pendingOpen(`?host=${H}&next=//evil.test`).next, '/');
});

test('pending open: host must be a uuid, next defaults to /', () => {
  assert.equal(P.pendingOpen(''), null);
  assert.equal(P.pendingOpen('?next=/x'), null);
  assert.equal(P.pendingOpen(`?host=${H}x`), null);
  assert.equal(P.pendingOpen(`?host=${H}%0a`), null);
  assert.equal(P.pendingOpen(`?host=../${H}`), null);
  assert.deepEqual(P.pendingOpen(`?host=${H}`), { host: H, next: '/' });
  assert.equal(P.pendingOpen(`host=${H.toUpperCase()}`).host, H, 'the list holds lower-case ids');
});

test('pending open: next stays a path on the same computer', () => {
  const next = n => P.pendingOpen(`?host=${H}&next=${encodeURIComponent(n)}`).next;
  assert.equal(next('/'), '/');
  assert.equal(next('/terminal?id=3&x=a%20b'), '/terminal?id=3&x=a%20b');
  // Browsers drop tabs and newlines and read a backslash as a slash.
  for (const bad of ['//evil.test', '/\\evil.test', '/\t/evil.test', '/\n/evil.test', '/\r/evil.test',
    '/\u0000/x', '/a\u007f', '/a\u0085b', '/x\\y', '\\\\evil.test', 'evil.test', 'https://evil.test/',
    'javascript:alert(1)', '', ' /x'])
    assert.equal(next(bad), '/', JSON.stringify(bad));
  assert.equal(P.pendingOpen(`?host=${H}&next=%E0%A4%A`).next, '/', 'undecodable text is not a path');
});

test('the way into a computer is built from its address and encoded', () => {
  const u = new URL(P.openUrl('abcdefghij', 'c0de_-Z&x=1#', '/x?y=1&z=2#', 'relay.test'));
  assert.equal(u.origin, 'https://abcdefghij.relay.test');
  assert.equal(u.pathname, '/auth/account');
  assert.equal(u.searchParams.get('code'), 'c0de_-Z&x=1#');
  assert.equal(u.searchParams.get('next'), '/x?y=1&z=2#');
  assert.deepEqual([...u.searchParams.keys()], ['code', 'next'], 'nothing else rides along');
  assert.equal(new URL(P.openUrl('abcdefghij', 'c', '//evil.test', 'relay.test')).searchParams.get('next'), '/');
  assert.equal(new URL(P.openUrl('abcdefghij', 'c', '/x', 'relay.test:8443')).host, 'abcdefghij.relay.test:8443');
  // An address is ten characters of a-z and 0-9, or it is not an address.
  for (const bad of ['', 'evil.test', 'abcdefghij.evil.test', 'abcdefghij/', 'ABCDEFGHIJ', 'abcdefghi', 'abcdefghijk', 'a@evil.test#xxxxx', undefined]) {
    assert.equal(P.openUrl(bad, 'c', '/', 'relay.test'), null, String(bad));
    assert.equal(P.healthUrl(bad, 'relay.test'), null, String(bad));
    assert.equal(P.computerUrl(bad, 'relay.test'), null, String(bad));
  }
  // A tap on a computer in the list goes to its front door, nothing more.
  assert.equal(P.computerUrl('abcdefghij', 'relay.test'), 'https://abcdefghij.relay.test/');
  assert.equal(P.computerUrl('abcdefghij', 'relay.test:8443'), 'https://abcdefghij.relay.test:8443/');
  assert.equal(P.computerUrl('abcdefghij\n', 'relay.test'), null);
  assert.equal(P.healthUrl('abcdefghij', 'relay.test'), 'https://abcdefghij.relay.test/api/health');
});

test('names_are_rendered_as_text', () => {
  const el = {}; P.renderName(el, '<img src=x onerror=alert(1)>');
  assert.equal(el.textContent, '<img src=x onerror=alert(1)>'); assert.equal(el.innerHTML, undefined);
});

test('what the account service says becomes a sentence, never the raw error', () => {
  const said = r => P.explain(r);
  assert.equal(said({ data: { code: 'ABCD-EFGH-JKMN' }, error: null, status: 200 }), null);
  assert.equal(said({ data: { ok: true }, error: null, status: 200 }), null);
  assert.equal(said({ data: null, error: null, status: 204 }), null);
  assert.deepEqual(said({ data: { error: 'not_yours' } }), { text: "This computer isn't in your account." });
  assert.deepEqual(said({ data: { error: 'signed_out' } }), { signedOut: true });
  assert.deepEqual(said({ data: { error: 'cap_computers' } }), { text: 'This account already has 20 computers. Remove one to add another.' });
  assert.deepEqual(said({ data: { error: 'cap_codes' } }), { text: 'This account already has 5 unused codes. Use one, or wait up to 10 minutes for one to run out.' });
  const down = { text: "The account service can't be reached.", down: true };
  assert.deepEqual(said({ data: null, error: { message: 'TypeError: Failed to fetch' }, status: 0 }), down);
  assert.deepEqual(said({ data: null, error: { message: 'bad gateway', code: '' }, status: 502 }), down);
  assert.deepEqual(said({ data: null, error: { name: 'AuthRetryableFetchError', status: 0 } }), down);
  assert.deepEqual(said({ data: null, error: new TypeError('Failed to fetch') }), down, 'a thrown network error');
  assert.deepEqual(said({ data: null, error: { message: 'JWT expired', code: 'PGRST301' }, status: 401 }), { signedOut: true });
  assert.match(said({ data: null, error: { message: 'bad_name', code: '23514' }, status: 400 }).text, /name can't be used/);
  for (const r of [
    { data: null, error: { message: 'permission denied for table computers', code: '42501' }, status: 403 },
    { data: { error: 'some_new_reason' } },
    { data: null, error: { message: 'weird', status: 400 } },
  ]) {
    const t = said(r).text;
    assert.equal(t, 'Something went wrong. Try again in a moment.');
  }
});

// ---------------------------------------------------------------- first paint

test('the first paint: the landing page for strangers, never for someone signed in or on the way', () => {
  const at = o => globalThis.cdashBoot.viewFor({ path: '/', search: '', keys: [], pending: null, ...o });
  assert.equal(at({}), 'landing');
  assert.equal(at({ keys: ['sb-abc-auth-token'] }), 'app');
  assert.equal(at({ keys: ['sb-abc-auth-token.0', 'x'] }), 'app', 'a session stored in parts');
  assert.equal(at({ keys: ['sb-abc-auth-token-code-verifier', 'x'] }), 'landing', 'a sign-in that was given up');
  assert.equal(at({ search: '?code=abc' }), 'app', 'back from Google or GitHub');
  assert.equal(at({ search: '?error=access_denied' }), 'landing');
  assert.equal(at({ path: '/open', search: `?host=${H}` }), 'app');
  assert.equal(at({ pending: `host=${H}&next=%2F` }), 'app');
});

test('a browser that blocks storage still gets the landing page', () => {
  const blocked = { get localStorage() { throw new Error('denied'); }, get sessionStorage() { throw new Error('denied'); } };
  const doc = { documentElement: { dataset: { view: 'landing' } } };
  assert.doesNotThrow(() => globalThis.cdashBoot.apply(doc, { pathname: '/', search: '' }, blocked));
  assert.equal(doc.documentElement.dataset.view, 'landing');
});

// ------------------------------------------------------------ the files' shape

test('names, addresses and emails never become markup', () => {
  // demo.js is not here: relay-demo.test.mjs holds it to the HTML the dashboard's own code escapes.
  for (const [name, src] of [['app.js', app], ['state.js', stateSrc], ['landing.js', landingSrc], ['demo-state.js', demoStateSrc]])
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/.test(src), name);
});

test('app.js asks only for columns the owner may read, and writes nothing back', () => {
  assert.ok(!/\.select\(\s*\)/.test(app), 'a bare .select() asks for secret_hash, which the owner may not read');
  assert.ok(!/\.(update|delete)\([^;]*?\.select\(/.test(app), 'a .select() after update or delete asks for every column');
  const lists = [...app.matchAll(/\.select\(([^)]*)\)/g)].map(m => m[1].trim());
  assert.ok(lists.length >= 1);
  assert.ok(lists.every(l => l === "'id,name,address,created_at,last_seen'"), lists.join(' | '));
  assert.ok(/\.update\(\{ name \}\)\.eq\('id', /.test(app), 'rename sends the name and nothing else');
  assert.ok(/\.delete\(\)\.eq\('id', /.test(app));
});

test('the page loads its scripts from its own name, in order, with nothing inline', () => {
  const at = s => html.indexOf(`<script src="${s}"></script>`);
  assert.ok(at('/boot.js') !== -1 && at('/boot.js') < html.indexOf('</head>'), 'boot.js is the one script in the head');
  assert.ok(html.indexOf('href="/style.css"') < at('/boot.js') && html.indexOf('href="/landing.css"') < at('/boot.js'), 'after both stylesheets');
  assert.ok(at('/vendor/supabase.js') !== -1 && at('/vendor/supabase.js') < at('/state.js') && at('/state.js') < at('/app.js'));
  assert.ok(at('/app.js') < at('/landing.js') && at('/landing.js') < at('/home-sessions.js') && at('/home-sessions.js') < at('/home-html.js') && at('/home-html.js') < at('/demo-state.js') && at('/demo-state.js') < at('/demo.js'));
  assert.equal([...html.matchAll(/<script\b/g)].length, 9);
  assert.ok(![...html.matchAll(/<script\b[^>]*>/g)].some(m => !/\ssrc="\/[^/]/.test(m[0])), 'every script has a src');
  assert.ok(!/<script[^>]*>\s*\S/.test(html.replace(/<script[^>]*><\/script>/g, '')), 'no inline script text');
  assert.ok(!/\son[a-z]+\s*=/i.test(html), 'no inline event handler');
  assert.ok(!/\sstyle\s*=|<style/i.test(html), 'no inline style');
  for (const m of html.matchAll(/\s(?:src|href)="([^"]*)"/g))
    assert.ok(/^\/(?!\/)/.test(m[1]) || m[1].startsWith('#') || m[1].startsWith('https://github.com/ptrkhh/rc-dashboard'), m[1]);
  for (const m of html.matchAll(/\scontent="([^"]*)"/g))
    assert.ok(!/(?:https?:)?\/\//.test(m[1]) || m[1].startsWith('https://raw.githubusercontent.com/ptrkhh/rc-dashboard/'), m[1]);
  assert.ok(html.includes('id="app"'));
});

test('no origin is named except its own: every host is built from location.host', () => {
  const own = /https:\/\/(?:raw\.githubusercontent\.com|github\.com)\/ptrkhh\/rc-dashboard/g;
  for (const [name, src] of [['index.html', html], ['app.js', app], ['state.js', stateSrc], ['boot.js', bootSrc], ['landing.js', landingSrc], ['style.css', css], ['landing.css', landingCss], ['demo-state.js', demoStateSrc], ['demo.js', demoSrc.replace(/'http:\/\/(?:www\.w3\.org\/2000\/svg|localhost:5173)'/g, "''")], ['demo.css', demoCss], ['dash.css', dashCss]])
    assert.ok(!/(?:https?:)?\/\/[A-Za-z0-9]/.test(src.replace(own, '').replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm, '$1')), `${name} names an origin`);
  assert.ok(!/@import|url\(/i.test(css));
  assert.equal([...landingCss.matchAll(/url\(/g)].length, 1, 'the landing page has one font, and nothing else from elsewhere');
  assert.match(landingCss, /url\(\/vendor\/InterVariable\.woff2\)/);
  assert.ok(!/\bXMLHttpRequest|WebSocket|sendBeacon|importScripts/.test(app));
});

test('the demo loads its three stylesheets and two icons, and calls nothing', () => {
  for (const [name, src] of [['demo-state.js', demoStateSrc], ['demo.js', demoSrc]])
    assert.ok(!/\bfetch\(|\bXMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts|\bimport\(/.test(src), name);
  // Every address of a file in the script: what it loads. The font comes with /dash.css, below.
  assert.deepEqual([...demoSrc.matchAll(/["'`](\/[\w./-]*\.\w+)["'`]/g)].map(m => m[1]), ['/icon-light.svg', '/icon.svg', '/dash.css', '/home.css', '/demo.css']);
  assert.ok(!/@import|url\(/i.test(demoCss));
  assert.deepEqual([...dashCss.matchAll(/url\([^)]*\)/g)].map(m => m[0]), ['url("vendor/InterVariable.woff2")']);
});

test('every picture the page names is a file in page/img', () => {
  const found = [...html.matchAll(/\ssrc="(\/img\/[^"]*)"/g)].map(m => m[1]);
  assert.ok(found.length >= 4, found.join(' '));
  for (const src of found) assert.ok(existsSync(new URL(`../crates/relay/page${src}`, import.meta.url)), src);
});

test('the landing page\'s two message regions come before the page itself, never hidden', () => {
  const before = html.indexOf('<div id="landing">');
  assert.ok(before !== -1);
  assert.ok(html.indexOf('id="landing-alert"') < before, 'the alert is one of the first two children of body');
  assert.ok(html.indexOf('id="landing-status"') < before, 'the status too, so neither is display:none when text goes in');
  assert.ok(html.includes('<span hidden>Feature</span>'), 'the table\'s hidden heading is still hidden');
});

test('the sign-in buttons are off until app.js runs, and look no different meanwhile', () => {
  const buttons = [...html.matchAll(/<button\b[^>]*\sdata-signin=[^>]*>/g)].map(m => m[0]);
  assert.equal(buttons.length, 4);
  for (const b of buttons) assert.match(b, /\sdisabled[\s>]/, b);
  assert.ok(!/\.btn:disabled\s*\{[^}]*opacity/.test(landingCss), 'disabled alone must not fade a button: that flashes at load');
  assert.match(landingCss, /\.btn\[aria-busy="true"\]\s*\{[^}]*opacity/);
});

test('text shows before the font has arrived', () => {
  const faces = [landingCss, css, dashCss].flatMap(c => c.match(/@font-face\s*\{[^}]*\}/g) ?? []);
  assert.ok(faces.length >= 2);
  for (const f of faces) assert.match(f, /font-display:\s*swap/, f);
});

// ------------------------------------------------------------ the download button

test('the download button names the visitor\'s system', () => {
  const see = ['See all downloads', null];
  for (const [who, ua, touchPoints, [label, file]] of [
    ['Windows', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', 0,
      ['Download for Windows', 'cdash-tauri-windows-x64.exe']],
    ['Mac', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15', 0,
      ['Download for Mac with Apple silicon', 'cdash-tauri-macos-arm64.dmg']],
    ['Linux', 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0', 0,
      ['Download for Linux', 'cdash-tauri-linux-x64.AppImage']],
    ['Android', 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36', 5,
      ['Download for Android', 'cdash-dashboard-android-arm64.apk']],
    ['iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1', 5, see],
    ['iPad', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15', 5, see],
    ['ChromeOS', 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', 0, see],
    ['empty', '', 0, see],
  ])
    assert.deepEqual(globalThis.cdashLanding.downloadFor({ ua, touchPoints }), { label, file }, who);
});

test('every file on the page is one the release makes', () => {
  const made = ['x64', 'arm64'].map(a => workflow.replaceAll('${{ matrix.arch }}', a)).join('\n');
  const linked = [...html.matchAll(/releases\/latest\/download\/([\w.-]+)/g)].map(m => m[1]);
  const built = [...landingSrc.matchAll(/cdash-[\w-]+\.(?:exe|dmg|AppImage|apk)/g)].map(m => m[0]);
  assert.ok(linked.length >= 6 && built.length === 4, `${linked} | ${built}`);
  for (const file of [...linked, ...built]) assert.ok(made.includes(file), file);
});

/* Runs landing.js once against the two elements it touches. */
function landing({ ua = '', writeText }) {
  const releases = 'https://github.com/ptrkhh/rc-dashboard/releases/latest';
  const download = el('a'); download.href = releases; download.textContent = 'See all downloads';
  const copy = el('button'); copy.hidden = true; copy.textContent = 'Copy link';
  const document = { querySelector: s => ({ '#download': download, '#copy': copy })[s] };
  new Function('document', 'location', 'navigator', landingSrc)(
    document, { origin: 'https://relay.test' }, { userAgent: ua, maxTouchPoints: 0, clipboard: writeText && { writeText } });
  return { releases, download, copy };
}

test('the button leads to the visitor\'s file, or stays the list of all of them', () => {
  const w = landing({ ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });
  assert.equal(w.download.textContent, 'Download for Windows');
  assert.equal(w.download.href, `${w.releases}/download/cdash-tauri-windows-x64.exe`);
  const other = landing({});
  assert.equal(other.download.textContent, 'See all downloads');
  assert.equal(other.download.href, other.releases);
});

test('Copy link appears with the script and copies the page\'s own address', async () => {
  const copied = [];
  const w = landing({ writeText: async t => void copied.push(t) });
  assert.equal(w.copy.hidden, false);
  await w.copy.click();
  assert.deepEqual(copied, ['https://relay.test/']);
  assert.equal(w.copy.textContent, 'Copied');
});

test('a browser that refuses to copy gets the address to read', async () => {
  for (const writeText of [async () => { throw new Error('denied'); }, undefined]) {
    const w = landing({ writeText });
    await w.copy.click();
    assert.equal(w.copy.textContent, 'https://relay.test/');
  }
});

// ------------------------------------------------ app.js against fakes (no network)

const COLUMNS = 'id,name,address,created_at,last_seen';
const A = () => ({ id: H, name: 'Laptop', address: 'abcdefghij', last_seen: new Date(Date.now() - 60e3).toISOString() });
const B = () => ({ id: '11111111-2222-4333-8444-555555555555', name: '<img src=x onerror=alert(1)>',
  address: 'klmnopqrst', last_seen: new Date(Date.now() - 3 * 3600e3).toISOString() });
const ok = data => ({ data, error: null, status: 200 });
const gone = { data: null, error: { message: 'TypeError: Failed to fetch', details: '', hint: '', code: '' }, status: 0 };
const user = { email: 'owner@example.test' };
const tick = () => new Promise(r => setImmediate(r));
async function until(pred, what) {
  for (let i = 0; i < 400; i++) { if (pred()) return; await tick(); }
  assert.fail(`never happened: ${what}`);
}

function el(tag) {
  const e = {
    tag, children: [], attrs: {}, hidden: false, disabled: false, listeners: [],
    append(...cs) { e.children.push(...cs); },
    setAttribute(k, v) { e.attrs[k] = String(v); },
    addEventListener(type, fn) { if (type === 'click') e.listeners.push(fn); },
    click() { return e.disabled ? undefined : Promise.all(e.listeners.map(fn => fn({ preventDefault() {} }))); },
  };
  let own = '';
  Object.defineProperty(e, 'textContent', {
    get: () => own + e.children.map(c => (typeof c === 'string' ? c : c.textContent)).join(''),
    set: v => { own = String(v); e.children = []; },
  });
  return e;
}
const storage = () => {
  const m = new Map();
  return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => void m.set(k, String(v)), removeItem: k => void m.delete(k), size: () => m.size };
};

let runs = 0;
/* Runs app.js once against a page `at` (path and search), `session` (null: signed out), and the
   account service's answers `rpc` by function name, `computers`, `health` per address, `service`
   (the status its own address answers with, or an Error), `config` (what /config.json answers:
   the JSON object, a promise of it, or an Error to throw) and `localStorageKeys` (there before
   the page loads). The page is counted as settled as soon as the landing view stands, even while
   the settings have not answered; otherwise it must have drawn. */
async function visit(opts, body) {
  const { at = ['/', ''], session = { user }, rpc = {}, computers = [A()], health = () => true, service = () => 200,
    sessionStorage: ss = storage(), confirm = () => true, prompt = () => null, config, localStorageKeys = [],
    writes = {}, selectResult = () => ok(computers.map(c => ({ ...c }))) } = opts;
  const root = el('main');
  const landingAlert = el('p'); landingAlert.setAttribute('role', 'alert');
  const landingStatus = el('p'); landingStatus.setAttribute('role', 'status');
  const signInButtons = ['google', 'github', 'google', 'github'].map(p => {
    const b = el('button'); b.dataset = { signin: p }; b.disabled = true; return b; // as index.html ships them
  });
  const calls = [];
  const timers = [];
  const unexpected = [];
  const log = (...a) => void calls.push(a);
  const builder = (result) => {
    const b = { eq(col, val) { log('eq', col, val); return b; }, then: (a, r) => Promise.resolve(result()).then(a, r) };
    return b;
  };
  const db = {
    auth: {
      getSession: async () => ({ data: { session }, error: null }),
      signInWithOAuth: async a => { log('oauth', a); return writes.oauth ?? { data: {}, error: null }; },
      signOut: async a => { log('signOut', a); return writes.signOut ?? { error: null }; },
    },
    rpc: async (fn, args) => {
      log('rpc', fn, ...(args === undefined ? [] : [args]));
      const r = rpc[fn];
      if (!r) { unexpected.push(fn); return gone; }
      return typeof r === 'function' ? r(args) : r;
    },
    from(table) {
      assert.equal(table, 'computers');
      return {
        select(cols) {
          log('select', cols);
          return builder(() => (cols === COLUMNS ? selectResult() : { data: null, error: { message: 'permission denied for table computers', code: '42501' }, status: 403 }));
        },
        // No .select() on these: asking for the row back asks for secret_hash and is refused.
        update(v) { log('update', v); return builder(() => writes.update ?? { data: null, error: null, status: 204 }); },
        delete() { log('delete'); return builder(() => writes.delete ?? { data: null, error: null, status: 204 }); },
      };
    },
  };
  const lastCreate = [];
  let view = cdashBoot.viewFor({ path: at[0], search: at[1], keys: localStorageKeys, pending: ss.getItem('cdash-open') });
  const documentElement = { dataset: {} };
  Object.defineProperty(documentElement.dataset, 'view', { get: () => view, set: v => { log('view', v); view = v; } });
  let title = LANDING_TITLE;
  const ls = storage();
  for (const k of localStorageKeys) { ls.setItem(k, 'session'); ls[k] = 'session'; } // Object.keys lists them, as in a browser
  const globals = {
    document: {
      querySelector: s => (s === '#app' ? root : s === '#landing-alert' ? landingAlert : s === '#landing-status' ? landingStatus : null),
      querySelectorAll: s => (s === '[data-signin]' ? signInButtons : []),
      createElement: el,
      documentElement,
      get title() { return title; },
      set title(v) { title = v; },
    },
    location: {
      host: 'relay.test', pathname: at[0], search: at[1],
      assign: u => log('navigate', 'assign', u), replace: u => log('navigate', 'replace', u),
    },
    localStorage: ls, sessionStorage: ss,
    history: { replaceState: (state, unused, url) => log('replaceState', url) },
    supabase: { createClient: (url, key, o) => { lastCreate.push([url, key, o]); return db; } },
    fetch: async (url, o) => {
      if (url === '/config.json') {
        const r = config ? config() : { url: 'https://acct.example.test', key: 'public-key' };
        if (r instanceof Error) throw r;
        return { ok: true, json: async () => r };
      }
      if (url.endsWith('/auth/v1/settings')) {
        log('probe', url, o);
        const status = await service(url, o);
        if (status instanceof Error) throw status;
        return { ok: status < 400, status };
      }
      log('fetch', url, o);
      const r = await health(url, o);
      if (r instanceof Error) throw r;
      return { ok: r, status: r ? 200 : 502 };
    },
    confirm: msg => { log('confirm', msg); return confirm(msg); },
    prompt: (msg, v) => { log('prompt', msg, v); return prompt(msg, v); },
    setInterval: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length; },
    clearInterval: id => { if (timers[id - 1]) timers[id - 1].cleared = true; },
    scrollTo: (x, y) => log('scrollTo', x, y),
  };
  const saved = {};
  for (const k of Object.keys(globals)) saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
  const realTimeout = AbortSignal.timeout;
  const timeouts = [];
  AbortSignal.timeout = ms => { timeouts.push(ms); return new AbortController().signal; };
  for (const [k, value] of Object.entries(globals)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  try {
    await import(`../crates/relay/page/app.js?run=${++runs}`);
    const all = (n = root) => [n, ...n.children.filter(c => typeof c !== 'string').flatMap(all)];
    const w = {
      root, calls, timers, timeouts, lastCreate, db, sessionStorage: ss, localStorage: ls,
      text: () => root.textContent + landingAlert.textContent + landingStatus.textContent,
      all, find: (tag, text) => all().filter(e => e.tag === tag && (text === undefined || e.textContent === text)),
      button: (text, within = root) => all(within).find(e => e.tag === 'button' && e.textContent === text),
      row: name => all().find(e => e.tag === 'li' && e.textContent.includes(name)),
      did: kind => calls.filter(c => c[0] === kind),
      navigations: () => calls.filter(c => c[0] === 'navigate'),
      signIn: provider => signInButtons.find(b => b.dataset.signin === provider),
      signInButtons, landingAlert, landingStatus, title: () => title,
      landed: () => until(() => view === 'landing', 'the landing page'),
      until, tick,
    };
    await tick(); // the page starts before it is counted as settled
    await until(() => view === 'landing' || (root.textContent !== '' && !root.textContent.includes('Loading…')), 'the page settles');
    await body(w);
    assert.deepEqual(unexpected, [], 'rpc calls nobody planned for');
  } finally {
    for (let i = 0; i < 10; i++) await tick(); // let the page finish before its globals go
    AbortSignal.timeout = realTimeout;
    for (const k of Object.keys(globals)) {
      if (saved[k]) Object.defineProperty(globalThis, k, saved[k]); else delete globalThis[k];
    }
  }
}

test('signed out: the landing page stays, and all four buttons sign in', async () => {
  await visit({ session: null }, async w => {
    assert.deepEqual(w.lastCreate[0][0], 'https://acct.example.test');
    assert.equal(w.lastCreate[0][1], 'public-key');
    assert.equal(w.lastCreate[0][2].auth.flowType, 'pkce');
    assert.equal(w.lastCreate[0][2].auth.storage, w.localStorage);
    assert.deepEqual(w.did('view'), [], 'never switched');
    for (const b of w.signInButtons) await b.click();
    assert.deepEqual(w.did('oauth').map(c => c[1].provider).sort(), ['github', 'github', 'google', 'google']);
    assert.ok(w.did('oauth').every(c => c[1].options.redirectTo === 'https://relay.test/'));
    assert.ok(!w.text().includes('owner@example.test'));
    assert.equal(w.root.textContent, 'My computers', 'the app keeps only its own heading: nothing of the signed-out account stays');
    assert.equal(w.did('select').length, 0, 'nothing is asked of the account while signed out');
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

test('settings that failed once are asked for again on the next press', async () => {
  let asked = 0; // the page's own start and the first press fail
  const config = () => (++asked < 3 ? new TypeError('Failed to fetch') : { url: 'https://acct.example.test', key: 'public-key' });
  await visit({ session: null, config }, async w => {
    await w.signIn('google').click();
    assert.match(w.landingAlert.textContent, /couldn't load its settings/);
    await w.signIn('google').click();
    assert.equal(w.landingAlert.textContent, '');
    assert.equal(w.did('oauth').length, 1);
  });
});

test('a visitor who scrolls while the settings load stays where they are', async () => {
  let load; const config = () => new Promise(r => { load = () => r({ url: 'https://acct.example.test', key: 'public-key' }); });
  await visit({ session: null, config }, async w => {
    assert.deepEqual(w.did('scrollTo'), [], 'nothing scrolled while the settings are still out');
    load();
    await w.tick();
    assert.deepEqual(w.did('view'), [], 'the page was the landing page from the start: nothing switched');
    assert.deepEqual(w.did('scrollTo'), [], 'no jump to its top');
  });
});

test('coming back from a sign-in says whether it finished', async () => {
  for (const search of ['?code=x', '?error=access_denied']) {
    await visit({ session: null, at: ['/', search] }, async w => {
      assert.equal(w.landingAlert.textContent, "That sign-in didn't finish. Try again.");
      assert.equal(w.landingStatus.textContent, '');
      assert.deepEqual(w.did('replaceState'), [['replaceState', '/']], 'said once: a reload must not say it again');
    });
  }
  // A stored session that has ended, found out at the start: the news goes to the status.
  await visit({ session: null, localStorageKeys: ['sb-acct-auth-token'] }, async w => {
    assert.equal(w.landingStatus.textContent, 'You were signed out. Sign in again to carry on.');
    assert.equal(w.landingAlert.textContent, '');
  });
  // /open without a session shows the short view's own words and no message.
  await visit({ session: null, at: ['/open', `?host=${H}`] }, async w => {
    assert.equal(w.landingAlert.textContent, '');
    assert.equal(w.landingStatus.textContent, '');
    assert.match(w.root.textContent, /Sign in to open your computer\./);
  });
  // A link to /open that names no computer tells a stranger nothing; a stored session that has ended still hears it.
  await visit({ session: null, at: ['/open', '?host=bad'] }, async w => {
    assert.equal(w.landingAlert.textContent + w.landingStatus.textContent, '');
  });
  await visit({ session: null, at: ['/open', '?host=bad'], localStorageKeys: ['sb-acct-auth-token.0'] }, async w => {
    assert.equal(w.landingStatus.textContent, 'You were signed out. Sign in again to carry on.');
  });
  // A stranger's first visit still says nothing.
  await visit({ session: null }, async w => {
    assert.equal(w.landingAlert.textContent, '');
    assert.equal(w.landingStatus.textContent, '');
  });
});

test('a signed-in visitor whose settings fail keeps the app\'s title from the first moment', async () => {
  await visit({ localStorageKeys: ['sb-acct-auth-token'], config: () => new TypeError('Failed to fetch') }, async w => {
    assert.equal(w.title(), 'My computers');
    assert.equal(w.landingAlert.textContent, '');
    assert.match(w.root.textContent, /couldn't load its settings/);
  });
});

test('a double press, or one before the settings have loaded, starts one sign-in', async () => {
  let load; const config = () => new Promise(r => { load = () => r({ url: 'https://acct.example.test', key: 'public-key' }); });
  await visit({ session: null, config }, async w => {
    const b = w.signIn('google'); const first = b.click(); b.click();
    assert.equal(b.disabled, true, 'the pressed button gives a sign while the sign-in is under way');
    assert.equal(w.signIn('github').disabled, true, 'all four do');
    assert.ok(w.signInButtons.every(b => b.attrs['aria-busy'] === 'true'), 'and look it');
    load(); await first;
    assert.ok(w.signInButtons.every(b => b.attrs['aria-busy'] === 'false'));
    assert.equal(w.did('oauth').length, 1);
    assert.equal(b.disabled, false, 'and they are up again when it ends');
  });
});

const alertText = w => w.all().filter(e => e.attrs.role === 'alert').map(e => e.textContent).join('');

test('signed out: a service that is down is said so, and the sign-in does not start', async () => {
  for (const service of [() => new TypeError('Failed to fetch'), () => 500, () => 503]) {
    await visit({ session: null, service }, async w => {
      await w.signIn('github').click();
      assert.deepEqual(w.did('probe').map(c => [c[1], c[2].headers]), [['https://acct.example.test/auth/v1/settings', { apikey: 'public-key' }]]);
      assert.deepEqual(w.timeouts, [5000, 5000], 'the settings request and the check each run out after 5 s');
      assert.equal(w.landingAlert.textContent, "The account service can't be reached.");
      assert.ok(!w.text().includes('TypeError'));
      assert.equal(w.did('oauth').length, 0, 'the browser is not sent anywhere');
      assert.equal(w.navigations().length, 0);
      assert.equal(w.signIn('github').disabled, false, 'can try again');
      await w.signIn('github').click();
      assert.equal(w.did('probe').length, 2, 'the second press asks the service again');
    });
  }
});

test('signed out: any answer from the service means it is up, and the sign-in starts', async () => {
  for (const status of [200, 401, 404]) {
    await visit({ session: null, service: () => status }, async w => {
      await w.signIn('google').click();
      // The library sends the browser on itself; nothing is asked of it but the provider and the return address.
      assert.deepEqual(w.did('oauth').map(c => c[1]), [{ provider: 'google', options: { redirectTo: 'https://relay.test/' } }]);
      assert.equal(w.landingAlert.textContent, '');
    });
  }
  // A sign-in the library itself refuses is said in plain words too.
  await visit({ session: null, writes: { oauth: { data: null, error: { message: 'nope', status: 400 } } } }, async w => {
    await w.signIn('google').click();
    assert.match(w.landingAlert.textContent, /Something went wrong/);
  });
});

test('a valid open is stored before sign-in and the return address stays /', async () => {
  const ss = storage();
  await visit({ session: null, at: ['/open', `?host=${H}&next=%2Fterminal`], sessionStorage: ss }, async w => {
    assert.match(w.text(), /Sign in to open your computer\./);
    assert.deepEqual(P.pendingOpen(ss.getItem('cdash-open')), { host: H, next: '/terminal' });
    await w.button('Sign in with Google').click();
    assert.equal(w.did('oauth')[0][1].options.redirectTo, 'https://relay.test/');
    assert.equal(w.navigations().length, 0);
  });
  // The browser comes back on `/` with a sign-in: the open resumes, once.
  const rpc = { issue_signin_code: ok({ code: 'one-time_code', address: 'abcdefghij' }) };
  await visit({ at: ['/', '?code=pkce'], sessionStorage: ss, rpc }, async w => {
    await w.until(() => w.navigations().length === 1, 'the open resumes');
    const [, how, url] = w.navigations()[0];
    assert.equal(how, 'replace', 'the page that only forwards leaves no history entry');
    const u = new URL(url);
    assert.equal(u.origin, 'https://abcdefghij.relay.test');
    assert.equal(u.pathname, '/auth/account');
    assert.deepEqual([u.searchParams.get('code'), u.searchParams.get('next')], ['one-time_code', '/terminal']);
    assert.deepEqual(w.did('rpc'), [['rpc', 'issue_signin_code', { computer: H }]]);
    assert.equal(ss.getItem('cdash-open'), null, 'used up');
  });
  // A reload does not open it again.
  await visit({ at: ['/', ''], sessionStorage: ss, rpc }, async w => {
    await w.until(() => w.did('select').length > 0, 'the list loads');
    await w.tick();
    assert.equal(w.navigations().length, 0);
    assert.equal(w.did('rpc').length, 0);
  });
});

test('an invalid open is not stored and a mangled stored one is ignored', async () => {
  const ss = storage();
  await visit({ session: null, at: ['/open', '?host=evil.test&next=/'], sessionStorage: ss }, async w => {
    assert.equal(ss.size(), 0);
    assert.ok(!/to open your computer/.test(w.text()));
  });
  ss.setItem('cdash-open', 'host=evil.test&next=https%3A%2F%2Fevil.test%2F');
  await visit({ sessionStorage: ss, rpc: {} }, async w => {
    await w.until(() => w.did('select').length > 0, 'the list loads');
    await w.tick();
    assert.equal(w.navigations().length, 0);
  });
});

test('signed in on /open: asks for a code and goes to the address the service names', async () => {
  const rpc = { issue_signin_code: ok({ code: 'c', address: 'abcdefghij' }) };
  await visit({ at: ['/open', `?host=${H}&next=%2F..%2F%2Fx`], rpc }, async w => {
    await w.until(() => w.navigations().length === 1, 'goes');
    assert.equal(new URL(w.navigations()[0][2]).searchParams.get('next'), '/..//x');
  });
  // Only the account service names the address; a hostile one is not followed.
  await visit({ at: ['/open', `?host=${H}&next=/`], rpc: { issue_signin_code: ok({ code: 'c', address: 'evil.test/#' }) } }, async w => {
    await w.until(() => /went wrong/.test(w.text()), 'a plain error');
    assert.equal(w.navigations().length, 0);
  });
});

test("the owner's computers only: not_yours says so and goes nowhere", async () => {
  const rpc = { issue_signin_code: ok({ error: 'not_yours' }) };
  await visit({ at: ['/open', `?host=${H}`], rpc }, async w => {
    await w.until(() => w.text().includes("This computer isn't in your account."), 'the sentence');
    assert.equal(w.navigations().length, 0);
    assert.ok(w.row('Laptop'), 'the list is still there');
  });
});

test('the account service being down reads as one sentence, never the raw error', async () => {
  for (const r of [gone, { data: null, error: { message: 'upstream connect error', code: '' }, status: 503 }]) {
    await visit({ at: ['/open', `?host=${H}`], rpc: { issue_signin_code: r } }, async w => {
      await w.until(() => w.text().includes("The account service can't be reached."), 'the sentence');
      assert.ok(!/TypeError|Failed to fetch|upstream|\{/.test(w.text()), w.text());
      assert.equal(w.navigations().length, 0);
    });
  }
  await visit({ selectResult: () => gone }, async w => {
    await w.until(() => w.text().includes("The account service can't be reached."), 'the list failed');
    assert.ok(!/Failed to fetch/.test(w.text()));
  });
});

test('a sign-in that has ended goes back to the signed-out view and clears the stale one', async () => {
  await visit({ at: ['/open', `?host=${H}`], rpc: { issue_signin_code: ok({ error: 'signed_out' }) } }, async w => {
    await w.landed();
    assert.deepEqual(w.did('signOut'), [['signOut', { scope: 'local' }]]);
    assert.equal(w.navigations().length, 0);
    assert.match(w.text(), /You were signed out\./);
    assert.equal(w.all().filter(e => e.attrs.role === 'status')[0].textContent, '', 'no "Opening your computer…" left in the app behind the landing page');
  });
  await visit({ selectResult: () => ({ data: null, error: { message: 'JWT expired', code: 'PGRST301' }, status: 401 }) }, async w => {
    await w.landed();
  });
});

test('the list: names as text, state from asking each computer, in parallel, without cookies', async () => {
  const pending = new Map();
  const health = url => new Promise(resolve => pending.set(url, resolve));
  await visit({ computers: [A(), B()], health }, async w => {
    await w.until(() => w.row('Laptop'), 'the list');
    assert.deepEqual(w.did('select'), [['select', COLUMNS]]);
    assert.equal(w.find('img').length, 0);
    assert.ok(w.row('<img src=x onerror=alert(1)>'), 'the hostile name is only text');
    assert.ok(w.text().indexOf('<img') < w.text().indexOf('Laptop'), 'sorted by name, whatever order the service answers in');
    assert.ok(w.text().includes('owner@example.test'));
    // Both probes are out before either answers.
    await w.until(() => pending.size === 2, 'both computers are asked at once');
    assert.deepEqual(w.did('fetch').map(c => c[1]).sort(), ['https://abcdefghij.relay.test/api/health', 'https://klmnopqrst.relay.test/api/health']);
    for (const [, , o] of w.did('fetch')) {
      assert.equal(o.mode, 'cors'); assert.equal(o.credentials, 'omit'); assert.ok(o.signal);
    }
    assert.deepEqual(w.timeouts, [5000, 5000, 5000], 'the settings request and each address is given up on after 5 s');
    assert.match(w.row('Laptop').textContent, /Checking/);
    pending.get('https://abcdefghij.relay.test/api/health')(true);
    pending.get('https://klmnopqrst.relay.test/api/health')(false);
    await w.until(() => /Online/.test(w.row('Laptop').textContent), 'online');
    await w.until(() => /Offline, last seen 3 hours ago/.test(w.row('<img').textContent), 'offline');
    for (const label of ['Open', 'Rename', 'Remove']) assert.ok(w.button(label, w.row('Laptop')), label);
  });
});

test('state: a failed probe is connecting when it checked in lately; a refused one never is online', async () => {
  const health = url => (url.includes('abcdefghij') ? new TypeError('Failed to fetch') : false);
  await visit({ computers: [A(), B()], health }, async w => {
    await w.until(() => /Connecting/.test(w.row('Laptop')?.textContent ?? ''), 'connecting');
    await w.until(() => /Offline/.test(w.row('<img')?.textContent ?? ''), 'offline');
  });
});

test("Open on a row goes to the computer's own address and asks for no code", async () => {
  await visit({ computers: [A(), B()] }, async w => {
    await w.until(() => w.row('<img'), 'the list');
    await w.button('Open', w.row('<img')).click();
    assert.deepEqual(w.navigations(), [['navigate', 'assign', 'https://klmnopqrst.relay.test/']], 'assign: Back returns to the list');
    assert.equal(w.did('rpc').length, 0, 'the computer signs the person in, or sends them to /open');
  });
});

test('Open on a row whose address is not an address goes nowhere', async () => {
  for (const address of ['evil.test/#', 'abcdefghij.evil.test', 'ABCDEFGHIJ', 'abc', '', null]) {
    await visit({ computers: [{ ...A(), address }] }, async w => {
      await w.until(() => w.row('Laptop'), 'the list');
      await w.button('Open', w.row('Laptop')).click();
      assert.equal(w.navigations().length, 0, String(address));
      assert.match(alertText(w), /Something went wrong/);
    });
  }
});

test('rename sends the name alone; remove asks first', async () => {
  let answers = 'Desk';
  await visit({ prompt: () => answers, confirm: () => false }, async w => {
    await w.until(() => w.row('Laptop'), 'the list');
    await w.button('Rename', w.row('Laptop')).click();
    assert.deepEqual(w.did('prompt'), [['prompt', 'Name for this computer', 'Laptop']]);
    assert.deepEqual(w.calls.filter(c => ['update', 'eq'].includes(c[0])), [['update', { name: 'Desk' }], ['eq', 'id', H]]);
    await w.until(() => w.did('select').length === 2, 'the list is read again');
    answers = null; // cancelled
    await w.button('Rename', w.row('Laptop')).click();
    assert.equal(w.did('update').length, 1);
    await w.button('Remove', w.row('Laptop')).click();
    assert.match(w.did('confirm')[0][1], /Remove "Laptop" from your account\?/);
    assert.match(w.did('confirm')[0][1], /Sessions already open on it keep working for up to 5 minutes\./);
    assert.equal(w.did('delete').length, 0, 'declined');
  });
  await visit({ confirm: () => true }, async w => {
    await w.until(() => w.row('Laptop'), 'the list');
    await w.button('Remove', w.row('Laptop')).click();
    assert.deepEqual(w.calls.filter(c => ['delete', 'eq'].includes(c[0])), [['delete'], ['eq', 'id', H]]);
    await w.until(() => w.did('select').length === 2, 'the list is read again');
  });
});

test('a refused rename or remove says why in plain words', async () => {
  const refused = { data: null, error: { message: 'bad_name', code: '23514' }, status: 400 };
  await visit({ prompt: () => 'Desk', writes: { update: refused } }, async w => {
    await w.until(() => w.row('Laptop'), 'the list');
    await w.button('Rename', w.row('Laptop')).click();
    assert.match(w.text(), /That name can't be used\./);
    assert.ok(!w.text().includes('23514'));
  });
  await visit({ writes: { delete: gone } }, async w => {
    await w.until(() => w.row('Laptop'), 'the list');
    await w.button('Remove', w.row('Laptop')).click();
    assert.match(w.text(), /The account service can't be reached\./);
  });
});

test('Add a computer: the code, the command, and a list refresh every 5 s only while open', async () => {
  const rpc = { new_pairing_code: ok({ code: 'ABCD-EFGH-JKMN' }) };
  await visit({ rpc }, async w => {
    await w.until(() => w.row('Laptop'), 'the list');
    assert.equal(w.timers.length, 0, 'no refresh while the view is closed');
    await w.button('Add a computer').click();
    assert.ok(w.text().includes('ABCD-EFGH-JKMN'));
    assert.ok(w.find('code', 'cdash-agent link ABCD-EFGH-JKMN').length === 1);
    assert.match(w.text(), /expires in 10 minutes/);
    assert.equal(w.timers.length, 1);
    assert.equal(w.timers[0].ms, 5000);
    const before = w.did('select').length;
    await w.timers[0].fn();
    assert.equal(w.did('select').length, before + 1, 'a tick reads the list again');
    await w.button('Close').click();
    assert.equal(w.timers[0].cleared, true, 'closing stops it');
    assert.ok(!w.text().includes('ABCD-EFGH-JKMN'));
    // Opened again: the same code (it still works) and a fresh timer; no second code is spent.
    await w.button('Add a computer').click();
    assert.equal(w.timers.length, 2);
    assert.equal(w.did('rpc').filter(c => c[1] === 'new_pairing_code').length, 1);
    assert.ok(w.find('code', 'cdash-agent link ABCD-EFGH-JKMN').length === 1);
    assert.equal(w.timers[1].cleared, false);
  });
});

// What the pairing tests share: codes numbered in the order they are made, and a list the service
// answers from `rows`, which a test changes to make a computer "link".
function pairingHarness() {
  const made = { n: 0 };
  const rows = [A()];
  return {
    made, rows,
    opts: {
      rpc: { new_pairing_code: () => ok({ code: `CODE-000${++made.n}-XXXX` }) },
      selectResult: () => ok(rows.map(c => ({ ...c }))),
    },
  };
}
const openAdd = async w => { await w.button('Add a computer').click(); return w.text(); };
const closeAdd = w => w.button('Close').click();

test('a pairing code is shown again while it is good, and replaced once it has run out', async () => {
  const { made, opts } = pairingHarness();
  const real = Date.now;
  let later = 0;
  Date.now = () => real() + later;
  try {
    await visit(opts, async w => {
      await w.until(() => w.row('Laptop'), 'the list');
      assert.match(await openAdd(w), /CODE-0001-XXXX/);
      await closeAdd(w);
      later = 9 * 60e3;
      assert.match(await openAdd(w), /CODE-0001-XXXX/, 'nine minutes on, it still works');
      await closeAdd(w);
      assert.equal(made.n, 1);
      later = 11 * 60e3;
      assert.match(await openAdd(w), /CODE-0002-XXXX/, 'eleven minutes on, it has run out');
      assert.equal(made.n, 2);
    });
  } finally { Date.now = real; }
});

test('open, close, reopen with nothing new in the list: the same code, no second one made', async () => {
  const { made, opts } = pairingHarness();
  await visit(opts, async w => {
    await w.until(() => w.row('Laptop'), 'the list');
    assert.match(await openAdd(w), /CODE-0001-XXXX/);
    await closeAdd(w);
    const text = await openAdd(w);
    assert.match(text, /CODE-0001-XXXX/);
    assert.equal(made.n, 1);
    assert.ok(w.find('code', 'cdash-agent link CODE-0001-XXXX').length === 1);
  });
});

test('a computer linked while the panel was shut: reopening makes a new code and never shows the old one', async () => {
  const { made, rows, opts } = pairingHarness();
  await visit(opts, async w => {
    await w.until(() => w.row('Laptop'), 'the list');
    assert.match(await openAdd(w), /CODE-0001-XXXX/);
    await closeAdd(w);
    assert.equal(w.timers[0].cleared, true, 'nothing reads the list while the panel is shut');
    rows.push(B()); // `cdash-agent link CODE-0001-XXXX` ran, and used the code up
    const text = await openAdd(w);
    assert.equal(made.n, 2);
    assert.ok(!text.includes('CODE-0001-XXXX'), 'a used code is not shown');
    assert.match(text, /CODE-0002-XXXX/);
    assert.ok(w.row('<img'), 'the list shows the new computer');
    // That code is shown again from now on, since nothing new has linked since it was made.
    await closeAdd(w);
    assert.match(await openAdd(w), /CODE-0002-XXXX/);
    assert.equal(made.n, 2);
  });
});

test('a computer linking while the panel is open: the old code stops being shown', async () => {
  const { made, rows, opts } = pairingHarness();
  await visit(opts, async w => {
    await w.until(() => w.row('Laptop'), 'the list');
    assert.match(await openAdd(w), /CODE-0001-XXXX/);
    rows.push(B());
    await w.timers[0].fn(); // the 5 s tick
    assert.ok(!w.text().includes('CODE-0001-XXXX'), 'the used code is gone from the panel');
    assert.equal(w.timers[0].cleared, true);
    assert.ok(w.button('Add a computer'), 'the panel is shut');
    assert.match(w.text(), /A new computer appeared in your list\./);
    assert.ok(w.row('<img'));
    assert.equal(made.n, 1, 'no code is made without being asked for');
    assert.match(await openAdd(w), /CODE-0002-XXXX/);
  });
});

test('a computer that was in the list when the code was made never makes it look used', async () => {
  const { made, rows, opts } = pairingHarness();
  rows.push(B());
  await visit(opts, async w => {
    await w.until(() => w.row('Laptop'), 'the list');
    assert.match(await openAdd(w), /CODE-0001-XXXX/);
    rows.pop(); // a computer was removed
    rows[0].name = 'Desk'; // another was renamed
    await w.timers[0].fn();
    assert.match(w.text(), /CODE-0001-XXXX/, 'the panel still shows it');
    assert.equal(w.timers[0].cleared, false);
    // ...and a read that has it back again is not a computer that has just linked.
    rows.push(B());
    await w.timers[0].fn();
    assert.match(w.text(), /CODE-0001-XXXX/);
    assert.equal(w.timers[0].cleared, false);
    await closeAdd(w);
    assert.match(await openAdd(w), /CODE-0001-XXXX/);
    assert.equal(made.n, 1);
  });
});

test('"Add a computer" clicked before the first list has loaded does not lose the code when it does', async () => {
  const { made, rows, opts } = pairingHarness();
  let first = null;
  let reads = 0;
  const selectResult = () => {
    if (reads++ > 0) return opts.selectResult();
    return new Promise(resolve => { first = () => resolve(opts.selectResult()); }); // the page's own first read, held back
  };
  await visit({ ...opts, selectResult }, async w => {
    await w.until(() => w.button('Add a computer') && first, 'the first read is out');
    assert.equal(w.row('Laptop'), undefined, 'the list has not loaded');
    assert.match(await openAdd(w), /CODE-0001-XXXX/);
    first(); // the first read comes back now
    await w.until(() => w.row('Laptop'), 'the list');
    for (let i = 0; i < 5; i++) await w.tick();
    assert.match(w.text(), /CODE-0001-XXXX/, 'still shown');
    assert.equal(w.timers[0].cleared, false, 'the panel stays open');
    await closeAdd(w);
    assert.match(await openAdd(w), /CODE-0001-XXXX/);
    assert.equal(made.n, 1);
    assert.deepEqual(rows.map(c => c.id), [H]);
  });
});

test('"Add a computer" does not open when the list cannot be read, and says why', async () => {
  const { made, opts } = pairingHarness();
  await visit({ ...opts, selectResult: () => gone }, async w => {
    await w.until(() => /can't be reached/.test(w.text()), 'the list failed');
    await w.button('Add a computer').click();
    assert.equal(made.n, 0);
    assert.equal(w.timers.length, 0);
    assert.match(alertText(w), /The account service can't be reached\./);
  });
});

test('messages go to two regions made once: errors to the alert, plain news to the status', async () => {
  await visit({ rpc: { new_pairing_code: ok({ error: 'cap_codes' }), sign_out: ok({ ok: true }) } }, async w => {
    await w.until(() => w.row('Laptop'), 'the list');
    const regions = role => w.all().filter(e => e.attrs.role === role);
    assert.equal(regions('alert').length, 1);
    assert.equal(regions('status').length, 1);
    const [alertEl] = regions('alert');
    const [statusEl] = regions('status');
    assert.ok(w.root.children.includes(alertEl) && w.root.children.includes(statusEl), 'outside what is drawn again');
    await w.button('Add a computer').click();
    assert.match(alertEl.textContent, /already has 5 unused codes/);
    assert.equal(statusEl.textContent, '');
    await w.button('Sign out').click();
    assert.equal(regions('alert')[0], alertEl, 'the same element after the view changed');
    assert.equal(regions('status')[0], statusEl);
    assert.match(w.landingStatus.textContent, /^You are signed out\./, 'the news goes to the view on screen');
    assert.equal(alertEl.textContent, '');
    assert.equal(statusEl.textContent, '', 'the view behind it is cleared');
  });
});

test('a refresh does not redraw an unchanged list, so a button under the pointer survives', async () => {
  await visit({ rpc: { new_pairing_code: ok({ code: 'ABCD-EFGH-JKMN' }) } }, async w => {
    await w.until(() => w.row('Laptop'), 'the list');
    await w.button('Add a computer').click();
    const row = w.row('Laptop');
    await w.timers[0].fn();
    assert.equal(w.row('Laptop'), row, 'same row element');
  });
});

test('signing out while "Add a computer" is open stops its timer', async () => {
  const rpc = { new_pairing_code: ok({ code: 'ABCD-EFGH-JKMN' }), sign_out: ok({ ok: true }) };
  await visit({ rpc }, async w => {
    await w.until(() => w.row('Laptop'), 'the list');
    await w.button('Add a computer').click();
    await w.button('Sign out').click();
    assert.equal(w.timers[0].cleared, true);
    await w.landed();
    assert.ok(!w.text().includes('ABCD-EFGH-JKMN') && !w.text().includes('Laptop'));
  });
});

test('the cap on codes and on computers is named', async () => {
  for (const [error, want] of [['cap_computers', /already has 20 computers/], ['cap_codes', /already has 5 unused codes/]]) {
    await visit({ rpc: { new_pairing_code: ok({ error }) } }, async w => {
      await w.until(() => w.row('Laptop'), 'the list');
      await w.button('Add a computer').click();
      assert.match(w.text(), want);
      assert.equal(w.timers.length, 0, 'no code shown, no refresh');
    });
  }
});

test('Sign out: tells the computers first, then this browser; says "up to 5 minutes"', async () => {
  const rpc = { sign_out: ok({ ok: true }) };
  await visit({ rpc }, async w => {
    await w.until(() => w.row('Laptop'), 'the list');
    assert.match(w.text(), /up to 5 minutes/);
    await w.button('Sign out').click();
    assert.deepEqual(w.calls.filter(c => c[0] === 'rpc' || c[0] === 'signOut'), [['rpc', 'sign_out'], ['signOut', { scope: 'local' }]]);
    await w.landed();
    assert.match(w.text(), /up to 5 minutes/, 'still said after signing out');
    assert.ok(!/within/.test(w.text()));
  });
});

test('Sign out everywhere: the same, globally', async () => {
  await visit({ rpc: { sign_out_everywhere: ok({ ok: true }) } }, async w => {
    await w.until(() => w.row('Laptop'), 'the list');
    await w.button('Sign out everywhere').click();
    assert.deepEqual(w.calls.filter(c => c[0] === 'rpc' || c[0] === 'signOut'), [['rpc', 'sign_out_everywhere'], ['signOut', { scope: 'global' }]]);
    await w.landed();
  });
});

test('if the computers cannot be told, this browser stays signed in and says why', async () => {
  for (const [name, button] of [['sign_out', 'Sign out'], ['sign_out_everywhere', 'Sign out everywhere']]) {
    await visit({ rpc: { [name]: gone } }, async w => {
      await w.until(() => w.row('Laptop'), 'the list');
      await w.button(button).click();
      assert.match(w.text(), /The account service can't be reached\./);
      assert.equal(w.did('signOut').length, 0);
      assert.ok(w.row('Laptop') && !w.button('Sign in with Google'));
      assert.equal(w.button(button).disabled, false, 'can try again');
    });
  }
  await visit({ rpc: { sign_out: ok({ ok: true }) }, writes: { signOut: { error: { message: 'x', status: 0 } } } }, async w => {
    await w.until(() => w.row('Laptop'), 'the list');
    await w.button('Sign out').click();
    assert.match(w.text(), /The account service can't be reached\./);
  });
});
