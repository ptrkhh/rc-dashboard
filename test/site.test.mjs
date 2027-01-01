import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Just enough DOM for the view: elements by id, iframes, and a history that a frame adds steps to.
let active = null;
class El {
  constructor(tag) { Object.assign(this, { tagName: tag.toUpperCase(), children: [], attrs: {}, hidden: false, textContent: '' }); }
  set innerHTML(_) { throw new Error('names go in as text'); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute(k) { delete this.attrs[k]; }
  append(c) { c.parent = this; this.children.push(c); }
  remove() { this.parent.children = this.parent.children.filter(c => c !== this); }
  focus() { active = this; }
}
class Frame extends El {
  constructor() {
    super('iframe');
    this.replaced = [];
    this.contentDocument = null;  // a site is another origin
    this.style = {};
    this.contentWindow = { location: { replace: url => this.replaced.push(url) } };
  }
}
const ids = Object.fromEntries(['site', 'site-title', 'site-status', 'site-back', 'site-reload', 'site-out', 'site-close', 'site-frames', 'term', 'browser']
  .map(id => [id, Object.assign(new El('div'), { hidden: ['site', 'term', 'browser'].includes(id) })]));

const listeners = {};
let entries, at, keys = 0;
const entry = (state, key = `k${keys++}`) => ({ state, key });
const go = to => {
  const was = entries[at]; at = to;
  if (entries[at].key !== was.key) listeners.popstate();  // a step of a frame alone says nothing to the page
};
const history = {
  get state() { return entries[at].state; },
  pushState(state) { entries.splice(++at, Infinity, entry(state)); },
  replaceState(state) { entries[at].state = state; },
  go(by) { go(at + by); },
  back() { go(at - 1); },
};
// The dashboard's own entries, without a frame's steps.
const own = () => entries.filter((e, i) => !i || e.key !== entries[i - 1].key);
const navigation = {
  entries: () => own().map(({ key }) => ({ key })),
  get currentEntry() { return { key: entries[at].key, index: own().findIndex(e => e.key === entries[at].key) }; },
  traverseTo(key) {
    go(entries.slice(0, at).findLastIndex(e => e.key === key));
    return { committed: Promise.resolve(), finished: Promise.resolve() };
  },
};
const frameStep = () => { const { state, key } = entries[at]; entries.splice(++at, Infinity, entry(state, key)); };
const prune = () => { entries.splice(0, at); at = 0; };  // Chromium keeps 50 steps, a site's pages among them
let paints = [];
const paint = () => paints.splice(0).forEach(f => f());

let calls, tabs, blocked, ping, replies, hung = () => false;
// A request that is never answered: only its signal ends it.
const never = signal => new Promise((_, fail) => signal?.addEventListener?.('abort', () => fail(new Error('aborted'))));
const flush = () => new Promise(setImmediate);
const later = () => { let give, fail; const promise = new Promise((a, b) => { give = a; fail = b; }); return { promise, give, fail }; };
Object.assign(globalThis, {
  history, navigation,
  document: { get activeElement() { return active; }, getElementById: id => ids[id], createElement: tag => tag === 'iframe' ? new Frame() : new El(tag) },
  addEventListener: (type, fn) => { listeners[type] = fn; },
  dispatchEvent: e => listeners[e.type]?.(e), PopStateEvent: class { constructor(type) { this.type = type; } },
  requestAnimationFrame: f => paints.push(f), matchMedia: () => ({ matches: false }),
  AbortSignal: { timeout: ms => `after ${ms} ms` },
  fetch: async (url, opts) => {
    calls.push(['fetch', url, opts]);
    if (hung(url)) return never(opts.signal);
    if (url.endsWith('/.cdash/ping')) {
      const ok = typeof ping === 'function' ? ping(url) : ping;
      if (ok instanceof Error) throw ok;
      return { json: async () => ({ ok: await ok }) };
    }
    return {};
  },
  open: (...args) => {
    calls.push(['window.open', ...args]);
    if (blocked) return null;
    const tab = { opener: 'the dashboard', location: '', closed: false, close() { this.closed = true; } };
    tabs.push(tab);
    return tab;
  },
});

await import('../public/home/home.js');  // for its step back, which × uses
await import('../public/site/site.js');
const sites = globalThis.cdashSites;

const address = port => ({ url: `https://pc-${port}.relay.test/`, enter: `https://pc-${port}.relay.test/.cdash/enter?code=c`, direct: null });
let platform = async () => 'linux', transition = update => update();
function start(mode = 'web') {
  sites.start({
    api: async (path, body, signal) => {
      calls.push(['api', path, body]);
      if (hung(path)) return never(signal);
      const reply = await (replies.length ? replies.shift() : body ? address(body.port) : { scope: 'project', sites: [] });
      if (reply instanceof Error) throw reply;
      return reply;
    },
    toast: (...args) => calls.push(['toast', ...args]),
    popup: { open: (anchor, items) => calls.push(['popup', anchor, items]) },
    askPort: typed => calls.push(['askPort', typed]),
    openExternal: url => calls.push(['external', url]),
    pageMode: mode, platform, transition: update => transition(update),
  });
}
const of = kind => calls.filter(c => c[0] === kind);
const toasts = () => of('toast').map(c => c[1]);
const frames = () => ids['site-frames'].children;
const step = () => ({ ...history.state });

// Every test ends on the entry before the view, and forgets its frames.
test.beforeEach(async () => {
  if (entries) {
    if (sites.isOpen()) { sites.leave(); }
    for (const { port } of sites.loaded()) await close(port);
  }
  entries = [entry({ chat: 'cdash-a' })]; at = 0;
  calls = []; tabs = []; blocked = false; ping = true; replies = []; active = null; paints = [];
  ids.term.hidden = ids.browser.hidden = true;
  start();
  calls = [];
});

async function shownMenu(answer, anchor = new El('button')) {
  if (answer) replies.push(answer);
  await sites.menu('cdash-a', anchor);
  return of('popup').at(-1)?.[2];
}
// Close, as the menu does it, up to the empty page having loaded.
async function close(port) {
  const rows = await shownMenu({ scope: 'project', sites: [] });
  rows.find(r => r.also && r.label.endsWith(`  ${port}`)).also.run();
  const frame = frames().find(f => f.replaced.at(-1) === 'about:blank');
  frame.contentDocument = {};
  frame.onload();
}

test('a page may open sites on this machine, through the relay, or as an app’s own page', () => {
  for (const hostname of ['localhost', '127.0.0.1', '[::1]']) assert.ok(sites.here({ pageMode: 'web', hostname }), hostname);
  assert.ok(sites.here({ pageMode: 'bundled', hostname: 'tauri.localhost' }));
  assert.ok(sites.here({ pageMode: 'web', hostname: 'pc.relay.test', viaRelay: true }));
  for (const hostname of ['192.168.1.4', 'my-box.tail.ts.net', 'dash.example', '8888.localhost']) assert.ok(!sites.here({ pageMode: 'web', hostname }), hostname);
  assert.ok(!sites.here({ pageMode: 'remote', hostname: '10.0.0.2', viaRelay: false }));
});

test('the menu: a row for each site with its port, then Other port…', async () => {
  const anchor = new El('button');
  const rows = await shownMenu({ scope: 'project', sites: [{ port: 5173, name: '<img onerror=1>' }, { port: 8888, name: 'JupyterLab' }] }, anchor);
  assert.equal(of('api')[0][1], '/api/sites?name=cdash-a');
  assert.equal(of('popup')[0][1], anchor);
  assert.deepEqual(rows.map(r => r.label ?? r.note), ['<img onerror=1>  5173', 'JupyterLab  8888', 'Other port…']);
  assert.ok(rows.every(r => !r.also));
  rows[0].run();
  await flush();
  assert.equal(ids['site-title'].textContent, '<img onerror=1> · 5173', 'a name from a site is text');
  assert.equal(frames()[0].title, '<img onerror=1>');
});

test('the menu: what is still loaded comes first with Close, also when it no longer runs', async () => {
  await sites.open(8888, 'JupyterLab');
  sites.leave();
  const rows = await shownMenu({ scope: 'project', sites: [{ port: 5173, name: 'Shop' }] });
  assert.deepEqual(rows.map(r => r.label), ['JupyterLab  8888', 'Shop  5173', 'Other port…']);
  assert.equal(rows[0].also.label, 'Close');
  assert.ok(!rows[1].also);
  const again = await shownMenu({ scope: 'project', sites: [{ port: 8888, name: 'JupyterLab' }] });
  assert.deepEqual(again.map(r => r.label), ['JupyterLab  8888', 'Other port…'], 'once, not twice');
});

test('the menu: a port that another project’s site has now says that one’s name, and so do its title and Close', async () => {
  await sites.open(5173, 'Shop');
  sites.leave();
  const [frame] = frames();
  const rows = await shownMenu({ scope: 'project', sites: [{ port: 5173, name: 'Blog' }] });
  assert.deepEqual(rows.map(r => [r.label, r.also?.label]), [['Blog  5173', 'Close'], ['Other port…', undefined]]);
  assert.deepEqual(sites.loaded(), [{ port: 5173, name: 'Shop' }], 'the page is still the other one');
  rows[0].run();
  await flush();
  assert.deepEqual([ids['site-title'].textContent, frame.title, sites.loaded()], ['Blog · 5173', 'Blog', [{ port: 5173, name: 'Blog' }]]);
  assert.deepEqual([frames(), frame.replaced], [[frame], []], 'it may hold unsaved work, so only ⟳ loads the new one');
  sites.leave();
  assert.equal((await shownMenu())[0].label, 'Blog  5173', 'also where the list does not have it');
});

test('the menu says so with no sites, and on a device that lists every site', async () => {
  const note = 'No sites running in this project';
  assert.deepEqual((await shownMenu({ scope: 'project', sites: [] })).map(r => r.label ?? r.note), [note, 'Other port…']);
  assert.deepEqual((await shownMenu({ scope: 'device', sites: [{ port: 3000, name: 'A' }] })).map(r => r.label ?? r.note), ['Sites on this device', 'A  3000', 'Other port…']);
  assert.deepEqual((await shownMenu({ scope: 'device', sites: [] })).map(r => r.label ?? r.note), ['No sites running on this device', 'Other port…'], 'one note, not two');
});

test('the menu waits for a step back that is under way, which would close it', async () => {
  const home = globalThis.cdashHome, real = home.settled;
  try {
    for (const wanted of [true, false]) {
      const way = later(), anchor = new El('button');
      let still = true;
      home.settled = () => way.promise;
      calls = [];
      const asked = sites.menu('cdash-a', anchor, () => still);
      await flush();
      assert.deepEqual([of('popup').length, anchor.getAttribute('aria-busy')], [0, 'true']);
      still = wanted;
      way.give();
      await asked;
      assert.equal(of('popup').length, wanted ? 1 : 0, 'asked again where the user is by then');
    }
  } finally { home.settled = real; }
});

test('the button is busy while the menu is asked for, and a second tap does nothing', async () => {
  const answer = later(), anchor = new El('button');
  replies.push(answer.promise);
  const first = sites.menu('cdash-a', anchor);
  assert.equal(anchor.getAttribute('aria-busy'), 'true');
  await sites.menu('cdash-a', anchor);
  assert.equal(of('api').length, 1);
  answer.give({ scope: 'project', sites: [] });
  await first;
  assert.equal(anchor.getAttribute('aria-busy'), null);
  assert.equal(of('popup').length, 1);
  replies.push(new Error('no such session'));
  await sites.menu('cdash-a', anchor);
  assert.deepEqual([toasts(), anchor.getAttribute('aria-busy'), of('popup').length], [['no such session'], null, 1]);
  await sites.menu('cdash-a', anchor, () => false);
  assert.equal(of('popup').length, 1, 'not over what has been opened meanwhile');
});

test('an app from before sites, which does not say its platform, opens a site in the system browser', async () => {
  platform = async () => 'unknown';
  try {
    start('remote');
    await flush();
    calls = [];
    await sites.open(8888, 'JupyterLab');
    assert.deepEqual(of('api'), [['api', '/api/sites/open', { port: 8888 }]]);
    assert.deepEqual(of('external'), [['external', address(8888).enter]]);
    assert.deepEqual([sites.isOpen(), ids.site.hidden, at, frames().length, of('fetch').length], [false, true, 0, 0, 0]);
  } finally { platform = async () => 'linux'; }
});

test('every app frames a site, on its own page and on a computer’s', async () => {
  try {
    for (const os of ['windows', 'android', 'macos', 'linux']) for (const mode of ['bundled', 'remote']) {
      platform = async () => os;
      start(mode);
      await flush();
      calls = [];
      await sites.open(8888, 'JupyterLab');
      assert.deepEqual([sites.isOpen(), frames().map(f => f.src), of('external')], [true, [address(8888).url], []], `${os} ${mode}`);
      sites.leave();
      await close(8888);
    }
  } finally { platform = async () => 'linux'; }
});

test('the own page of the macOS and Linux apps asks for a site at a port of its own', async () => {
  globalThis.location = { protocol: 'tauri:' };
  try {
    start('bundled');
    await flush();
    calls = [];
    await sites.open(8888, 'JupyterLab');
    await ids['site-out'].onclick();
    assert.deepEqual(of('api').map(c => c[2]), [{ port: 8888, own_port: true }, { port: 8888, own_port: true }]);
  } finally { delete globalThis.location; }
});

test('a site that an app cannot frame opens in the system browser, as an app opens no tab', async () => {
  start('bundled');
  await flush();
  calls = [];
  ping = false;
  replies.push({ url: 'http://8888.localhost:7433/', enter: 'http://8888.localhost:7433/.cdash/enter?code=c', direct: 'http://localhost:8888/' });
  await sites.open(8888, 'JupyterLab');
  assert.deepEqual([sites.isOpen(), frames().length, of('window.open'), of('external')], [false, 0, [], [['external', 'http://localhost:8888/']]]);
});

test('the view and its step are there before anything is awaited, then sign-in, ping and the frame in that order', async () => {
  const button = new El('button');
  active = button;
  const opening = sites.open(8888, 'JupyterLab');
  assert.deepEqual([ids.site.hidden, ids['site-status'].textContent, ids['site-title'].textContent, sites.isOpen()], [false, 'Opening…', 'JupyterLab · 8888', true]);
  assert.deepEqual(step(), { chat: 'cdash-a', site: 8888 });
  assert.equal(active, ids['site-close'], 'focus goes into the view');
  assert.equal(frames().length, 0);
  await opening;
  assert.deepEqual(calls.map(c => [c[0], c[1]]), [['api', '/api/sites/open'], ['fetch', address(8888).enter], ['fetch', 'https://pc-8888.relay.test/.cdash/ping']]);
  assert.deepEqual(of('fetch')[0][2], { mode: 'no-cors', credentials: 'include', signal: undefined });
  assert.deepEqual(of('fetch')[1][2], { credentials: 'include', signal: undefined }, 'through the relay it may wait for a place');
  const [frame] = frames();
  assert.equal(frame.src, address(8888).url);
  assert.equal(frame.attrs.sandbox, 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads');
  assert.equal(frame.attrs.allow, 'clipboard-write; fullscreen');
  assert.equal(frame.title, 'JupyterLab');
  frame.onload();
  assert.equal(ids['site-status'].textContent, '');
  sites.leave();
  assert.equal(active, button, 'and back to what opened it');
});

test('on this machine the ping has 3 seconds', async () => {
  replies.push({ url: 'http://8888.localhost:7433/', enter: 'http://8888.localhost:7433/.cdash/enter?code=c', direct: 'http://localhost:8888/' });
  await sites.open(8888, 'JupyterLab');
  assert.equal(of('fetch')[1][2].signal, 'after 3000 ms');
});

test('a loaded site shows its frame at once, and a failure behind it changes nothing', async () => {
  await sites.open(8888, 'JupyterLab');
  await sites.open(5173, 'Shop');
  const [jupyter, shop] = frames();
  assert.deepEqual([jupyter.hidden, shop.hidden], [true, false], 'the view shows one');
  sites.leave();
  for (const failure of [new Error('down'), { url: null, enter: null, direct: 'http://localhost:8888/' }, false]) {
    calls = [];
    if (failure === false) ping = false; else replies.push(failure);
    const opening = sites.open(8888, 'JupyterLab');
    assert.deepEqual([ids['site-status'].textContent, jupyter.hidden, shop.hidden], ['', false, true]);
    await opening;
    assert.deepEqual([sites.isOpen(), toasts(), of('window.open'), frames().length], [true, [], [], 2]);
    sites.leave();
  }
});

test('an answer that comes after the view was closed is dropped', async () => {
  for (const answer of [address(8888), new Error('down')]) {
    const open = later();
    replies.push(open.promise);
    const opening = sites.open(8888, 'JupyterLab');
    sites.leave();
    open.give(answer);
    await opening;
    assert.deepEqual([sites.isOpen(), frames().length, toasts(), of('window.open'), at], [false, 0, [], [], 0]);
  }
});

test('a site that cannot be framed here opens in its own tab, and one with no other way says so', async () => {
  const direct = 'http://localhost:8888/', local = { url: 'http://8888.localhost:7433/', enter: 'http://8888.localhost:7433/.cdash/enter?code=c', direct };
  for (const [reply, answer] of [[local, false], [local, new TypeError('no such name')], [{ url: null, enter: null, direct }, true]]) {
    calls = []; tabs = [];
    replies.push(reply); ping = answer;
    await sites.open(8888, 'JupyterLab');
    assert.deepEqual([sites.isOpen(), at, frames().length], [false, 0, 0]);
    assert.deepEqual(of('window.open'), [['window.open', direct, '_blank']]);
    assert.deepEqual([tabs[0].opener, toasts()], [null, []]);
  }
  blocked = true; calls = [];
  replies.push(local); ping = false;
  await sites.open(8888, 'JupyterLab');
  const [[, , action]] = of('toast');
  assert.equal(action.label, 'Open');
  blocked = false; action.run();
  assert.deepEqual(of('window.open').at(-1), ['window.open', direct, '_blank', 'noopener']);
  calls = [];
  await sites.open(8888, 'JupyterLab');
  assert.deepEqual([toasts(), of('window.open'), sites.isOpen(), at], [['The site could not be opened.'], [], false, 0]);
  calls = [];
  replies.push(new Error("That port can't be opened here."));
  await sites.open(8888, 'JupyterLab');
  assert.deepEqual([toasts(), sites.isOpen()], [["That port can't be opened here."], false]);
});

test('a site opened again before the last picture of the view was taken stays', async () => {
  await sites.open(8888, 'JupyterLab');
  let last;
  transition = update => { last = update; };
  try {
    sites.leave();
    await sites.open(8888, 'JupyterLab');
    last();
    assert.deepEqual([sites.isOpen(), ids.site.hidden], [true, false]);
  } finally { transition = update => update(); }
});

test('two opens of one port at once give one frame and one step', async () => {
  await Promise.all([sites.open(8888, 'JupyterLab'), sites.open(8888, 'JupyterLab')]);
  assert.deepEqual([frames().length, at, entries.length], [1, 1, 2]);
});

test('popstate without a site hides the view and leaves the frames', async () => {
  await sites.open(8888, 'JupyterLab');
  history.back();
  assert.deepEqual([sites.isOpen(), ids.site.hidden, frames().length], [false, true, 1]);
  assert.deepEqual(sites.loaded(), [{ port: 8888, name: 'JupyterLab' }]);
});

test('× where the entry before the view is gone still closes it', async () => {
  await sites.open(8888, 'JupyterLab');
  frameStep();
  prune();
  sites.leave();
  await flush();
  assert.deepEqual([sites.isOpen(), ids.site.hidden, step().site, step().menu], [false, true, undefined, undefined]);
});

test('a site closed before its first page has come is dropped, and opens afresh', async () => {
  await sites.open(8888, 'JupyterLab');
  const [first] = frames();
  first.contentDocument = {};  // still the empty page: its own would load on the step under the view
  history.back();
  assert.deepEqual([frames().length, sites.loaded()], [0, []]);
  await sites.open(8888, 'JupyterLab');
  assert.ok(frames().length === 1 && frames()[0] !== first);
  assert.equal(ids['site-status'].textContent, 'Opening…');
});

test('a loaded site that is shown again changes its size for a moment, so that its page lays out anew', async () => {
  await sites.open(8888, 'JupyterLab');
  const [jupyter] = frames();
  paint(); paint();
  assert.ok(!jupyter.style.height, 'a first showing needs none');
  sites.leave();
  await sites.open(5173, 'Shop');
  sites.leave();
  const shop = frames()[1];
  for (const [port, frame, other] of [[8888, jupyter, shop], [5173, shop, jupyter]]) {
    await sites.open(port, '');
    assert.equal(frame.style.height, 'calc(100% - 1px)');
    assert.ok(!other.style.height);
    paint();
    assert.equal(frame.style.height, 'calc(100% - 1px)', 'one painting may pass before the page is told');
    paint();
    assert.equal(frame.style.height, '');
    sites.leave();
  }
});

test('× after two pages inside the site ends on the entry before the view', async () => {
  history.pushState({ chat: 'cdash-a', menu: true });
  await sites.open(8888, 'JupyterLab');
  frameStep(); frameStep();
  ids['site-back'].onclick();
  assert.equal(sites.isOpen(), true, '← is a step back in the site');
  frameStep();
  ids['site-close'].onclick();
  assert.deepEqual([sites.isOpen(), at, step()], [false, 1, { chat: 'cdash-a', menu: true }]);
});

test('without the Navigation API × is one step back', async () => {
  globalThis.navigation = undefined;
  try {
    await sites.open(8888, 'JupyterLab');
    sites.leave();
    assert.deepEqual([sites.isOpen(), at], [false, 0]);
  } finally { globalThis.navigation = navigation; }
});

test('⟳ signs in again and loads the first page in the same frame', async () => {
  await sites.open(8888, 'JupyterLab');
  const [frame] = frames();
  calls = [];
  await ids['site-reload'].onclick();
  assert.deepEqual(calls.map(c => c[1]), ['/api/sites/open', address(8888).enter, 'https://pc-8888.relay.test/.cdash/ping']);
  assert.deepEqual([frames(), frame.replaced], [[frame], [address(8888).url]]);
  ping = false;
  await ids['site-reload'].onclick();
  replies.push(new Error('The agent did not answer.'));
  await ids['site-reload'].onclick();
  assert.deepEqual([toasts(), frame.replaced.length, sites.isOpen()], [['The site could not be opened.', 'The agent did not answer.'], 1, true]);
});

test('⟳ and then ×: the answer that comes later changes nothing', async () => {
  for (const answer of [address(8888), new Error('down')]) {
    await sites.open(8888, 'JupyterLab');
    const way = later();
    replies.push(way.promise);
    const reloading = ids['site-reload'].onclick();
    sites.leave();
    way.give(answer);
    await reloading;
    assert.deepEqual([frames()[0].replaced, toasts()], [[], []]);
  }
});

test('⟳ while it still says Opening… starts over', async () => {
  const first = later();
  replies.push(first.promise);
  const opening = sites.open(8888, 'JupyterLab');
  await ids['site-reload'].onclick();
  first.give(address(8888));
  await opening;
  assert.deepEqual([frames().length, at, frames()[0].replaced], [1, 1, []]);
});

test('↗ opens an empty tab at once and then sends it to the sign-in', async () => {
  await sites.open(8888, 'JupyterLab');
  calls = []; tabs = [];
  const out = ids['site-out'].onclick();
  assert.deepEqual([of('window.open'), tabs[0].opener], [[['window.open', '', '_blank']], null], 'before the request');
  await out;
  assert.equal(tabs[0].location, address(8888).enter);
  replies.push(new Error('down'));
  await ids['site-out'].onclick();
  assert.deepEqual([tabs[1].closed, toasts()], [true, ['down']]);
  blocked = true; calls = [];
  await ids['site-out'].onclick();
  assert.equal(of('toast')[0][2].label, 'Open');
});

test('↗ in an app goes to the system browser', async () => {
  await sites.open(8888, 'JupyterLab');
  start('remote');
  calls = [];
  await ids['site-out'].onclick();
  assert.deepEqual([of('window.open'), of('external')], [[], [['external', address(8888).enter]]]);
});

test('Close empties the page first, so the site can ask, and only then removes the frame', async () => {
  await sites.open(8888, 'JupyterLab');
  sites.leave();
  const [frame] = frames();
  const rows = await shownMenu();
  rows[0].also.run();
  assert.deepEqual([frame.replaced, frames().length, sites.loaded().length], [['about:blank'], 1, 1]);
  frame.onload();  // the user stayed, and the site loads another page of its own later
  assert.deepEqual([frames().length, sites.loaded().length], [1, 1]);
  frame.contentDocument = {};  // the empty page is the dashboard's own
  frame.onload();
  assert.deepEqual([frames(), sites.loaded()], [[], []]);
});

test('Other port: only a port, and then it opens as any row does', async () => {
  const button = new El('button');
  (await shownMenu()).at(-1).run();
  const [[, typed]] = of('askPort');
  let shut = 0;
  const done = () => { shut++; active = button; };
  for (const text of ['', 'abc', '0', '65536', '80.5', '-1', '1e3', '123456']) {
    calls = [];
    typed(text, done);
    assert.deepEqual([toasts(), shut, sites.isOpen()], [['A port is a number from 1 to 65535'], 0, false], text);
  }
  typed(' 8888 ', done);
  assert.deepEqual([shut, ids['site-title'].textContent], [1, 'Port 8888 · 8888']);
  await flush();
  assert.equal(frames().length, 1);
  sites.leave();
  assert.equal(active, button, 'the dialog had given the focus back before the view remembered it');
});

test('no site opens over the Terminal or the browser', async () => {
  for (const over of ['term', 'browser']) {
    ids[over].hidden = false;
    await sites.open(8888, 'JupyterLab');
    assert.deepEqual([sites.isOpen(), at, of('api').length], [false, 0, 0], over);
    ids[over].hidden = true;
  }
});

const pings = port => `https://pc-${port}.relay.test/.cdash/ping`;
async function twoSites() {
  await sites.open(8888, 'JupyterLab');
  await sites.open(5173, 'Shop');
  sites.leave();
  calls = [];
  return frames().map(f => [f, f.src, f.hidden]);
}
const untouched = was => {
  assert.deepEqual(frames().map(f => [f, f.src, f.hidden]), was);
  assert.deepEqual(frames().map(f => f.replaced), [[], []]);
  assert.deepEqual([toasts(), sites.isOpen(), of('window.open')], [[], false, []]);
};

test('renew: a new code for every loaded site that no longer answers, all at once, and no frame is touched', async () => {
  const was = await twoSites(), first = later();
  replies.push(first.promise);
  ping = false;
  const renewing = sites.renew();
  await flush();
  assert.deepEqual(of('api').map(c => c.slice(1)), [['/api/sites/open', { port: 8888 }], ['/api/sites/open', { port: 5173 }]], 'the second does not wait for the first');
  first.fail(new Error('That port can’t be opened here.'));
  await renewing;
  assert.deepEqual(of('fetch').map(c => c[1]).filter(url => url.includes('enter')), [address(5173).enter], 'the one that failed stops no other');
  untouched(was);
  calls = [];
  await sites.renew();
  assert.deepEqual(of('fetch').map(c => c[1]).filter(url => url.includes('enter')), [address(8888).enter, address(5173).enter]);
  assert.deepEqual(of('fetch')[0].slice(1), [pings(8888), { credentials: 'include', signal: 'after 30000 ms' }], 'asked first whether it still answers, through the relay too not for ever');
  assert.deepEqual(of('fetch').map(c => c[2].signal), of('fetch').map(() => 'after 30000 ms'), 'and so has all the rest of it');
  untouched(was);
});

test('renew: a site that still answers is left alone, so the agent does not probe it', async () => {
  const was = await twoSites();
  await sites.renew();
  assert.deepEqual([of('api'), of('fetch').map(c => c[1])], [[], [pings(8888), pings(5173)]]);
  calls = [];
  ping = url => url !== pings(5173);
  await sites.renew();
  assert.deepEqual(of('api'), [['api', '/api/sites/open', { port: 5173 }]]);
  untouched(was);
});

test('renew: a second call while one runs starts no other, and one after it does', async () => {
  await twoSites();
  const first = later();
  replies.push(first.promise);
  ping = false;
  const running = [sites.renew(), sites.renew()];
  await flush();
  assert.equal(of('api').length, 2);
  first.give(address(8888));
  await Promise.all(running);
  calls = [];
  await sites.renew();
  assert.equal(of('api').length, 2);
});

test('renew: a site closed while it was being pinged gets no new code', async () => {
  await twoSites();
  const answer = later();
  ping = url => url === pings(8888) ? answer.promise : true;
  const renewing = sites.renew();
  await close(8888);
  calls = [];
  answer.give(false);
  await renewing;
  assert.deepEqual(of('api'), []);
});

test('renew: all it does for one site ends within 30 s, wherever that hangs, so later renewals are not blocked', async () => {
  await twoSites();
  const was = globalThis.AbortSignal, first = pings(8888);
  try {
    for (const [where, hangs] of [
      ['the first ping', (n => url => url === first && !n++)(0)],
      ['open', path => path === '/api/sites/open'],
      ['enter', url => url === address(8888).enter],
      ['the ping in signIn', (n => url => url === first && n++ > 0)(0)],
    ]) {
      const limits = [];
      globalThis.AbortSignal = { timeout: ms => { const c = new AbortController(); limits.push([ms, c]); return c.signal; } };
      hung = hangs; ping = url => url !== first;
      let done = false;
      sites.renew().then(() => { done = true; });
      await flush();
      assert.equal(done, false, where);
      for (const [ms, c] of limits) if (ms === 30000) c.abort();
      await flush();
      assert.equal(done, true, where);
    }
  } finally { globalThis.AbortSignal = was; hung = () => false; }
});

test('renew: on this machine its ping has 3 seconds too', async () => {
  replies.push({ url: 'http://8888.localhost:7433/', enter: 'http://8888.localhost:7433/.cdash/enter?code=c', direct: 'http://localhost:8888/' });
  await sites.open(8888, 'JupyterLab');
  calls = [];
  await sites.renew();
  assert.deepEqual(of('fetch'), [['fetch', 'http://8888.localhost:7433/.cdash/ping', { credentials: 'include', signal: 'after 3000 ms' }]]);
});

test("the agent's line before a site's worker hands a code in once", async () => {
  const rust = readFileSync(new URL('../crates/agent/src/sites/forward.rs', import.meta.url), 'utf8');
  const line = rust.match(/WORKER_GUARD: &str =\s*"([^]*?)";/)[1].replace(/\\\n\s*/g, '');
  const ask = async (path, { preloaded, ok = true, blocked } = {}) => {
    const sent = [], res = { ok };
    let listener, answer, stopped = false;
    new Function('addEventListener', 'fetch', 'Response', line)((_, f) => { listener = f; }, async (...a) => { if (blocked) throw new TypeError('Failed to fetch'); sent.push(a); return res; }, { redirect: to => `on to ${to}` });
    listener({
      request: { url: `https://site.test${path}` },
      preloadResponse: Promise.resolve(preloaded),
      stopImmediatePropagation() { stopped = true; },
      respondWith(a) { answer = a; },
    });
    answer = await answer;
    return { stopped, answer: answer === res ? 'as it came' : answer, sent };
  };
  const enter = '/.cdash/enter?code=c', url = `https://site.test${enter}`;
  // Left to the browser, Chromium and WebKit send a preloaded page load a second time, and the code is used up.
  assert.deepEqual(await ask(enter, { preloaded: 'preloaded' }), { stopped: true, answer: 'preloaded', sent: [] });
  // By its address alone: Firefox does not send a page load on as one, and the agent's 204 to it leaves an empty tab.
  assert.deepEqual(await ask(enter), { stopped: true, answer: 'on to /', sent: [[url]] });
  assert.deepEqual(await ask(enter, { ok: false }), { stopped: true, answer: 'as it came', sent: [[url]] }, 'a refusal is shown');
  // The worker's own CSP may forbid it to connect. The browser then sends the code itself, and no worker answers that.
  assert.deepEqual(await ask(enter, { blocked: true }), { stopped: true, answer: `on to ${url}&`, sent: [] });
  assert.deepEqual(await ask(`${enter}&`), { stopped: true, answer: undefined, sent: [] });
  assert.deepEqual(await ask('/lab?next=/.cdash/enter', { preloaded: 'preloaded' }), { stopped: false, answer: undefined, sent: [] }, "the site's own");
});
