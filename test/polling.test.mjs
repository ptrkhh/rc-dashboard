import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInContext, runInNewContext } from 'node:vm';

await import('../public/transport/backoff.js');
await import('../public/home/live.js');
await import('../public/home/sessions.js');
const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const polling = source.slice(source.indexOf('let bk = cdashBackoff.initial();'), source.indexOf('/* ---------- Agent setup'));
const search = source.slice(source.indexOf('function setQuery('), source.indexOf('function render(d) {'));
const openChat = source.slice(source.indexOf('function openChat('), source.indexOf('/* Remote access: the dialog lives'));
const closeTerm = source.slice(source.indexOf('function closeTerm()'), source.indexOf("$('#term-close').innerHTML"));

function dashboard(session = {}, overrides = {}) {
  let now = 0, id = 0, calls = 0, chat = false, error;
  const timers = new Map(), every = new Map(), rendered = [], nodes = {}, listeners = {}, sockets = [], body = new Set(), began = Date.UTC(2026, 11, 24);
  let off = 0; // how far the device's clock was set
  const running = [{ name: 'cdash-new', external: false, ...session }];
  const context = {
    cdashBackoff: globalThis.cdashBackoff, cdashSessions: globalThis.cdashSessions, term: null, browserView: null, chatOpenName: null, paged: false, query: '', findLimit: 20, pageMode: 'web', renewDue: null,
    document: { hidden: false, body: { classList: { toggle: (c, on) => { body[on ? 'add' : 'delete'](c); } } }, addEventListener: (t, f) => { listeners[t] = f; } },
    addEventListener: (t, f) => { listeners[t] = f; },
    AbortSignal,
    $: selector => nodes[selector] ||= {},
    api: async () => {
      calls++;
      if (error) throw error;
      return { running: running.map(s => ({ ...s })) };
    },
    render: data => rendered.push(data),
    markConnected() {}, refreshModels() {}, checkAgent() {}, flushOpen() {}, leave: update => update(),
    clearTimeout: key => timers.delete(key),
    setTimeout: (fn, ms = 0) => { timers.set(++id, { fn, at: now + ms }); return id; },
    setInterval: (fn, ms) => { every.set(++id, { fn, ms, at: now + ms }); },
    Date: { now: () => began + now + off },
    cdashChat: { isOpen: () => chat, open: () => { chat = true; }, close: () => { chat = false; } },
    cdashHome: { chatClosed() {}, termClosed() {}, where: () => ({}) }, showSheet() {}, paintBars() {}, navigator: {}, store: {}, toast() {}, remoteControl: false,
    wsUrl: async q => `ws://dash.test${q}`,
    dial: url => { const s = { url, close() { s.closed = true; } }; sockets.push(s); return s; },
    ...overrides,
  };
  const clock = { now: () => now, setTimeout: context.setTimeout, clearTimeout: context.clearTimeout };
  const { batch, start } = globalThis.cdashLive;
  context.cdashLive = { batch: run => batch(run, clock), start: o => start({ ...o, ...clock }) };
  runInNewContext(`${overrides.before ?? ''}\n${search}\n${polling}\n${openChat}\n${closeTerm}`, context);
  return {
    context, running, rendered, listeners, nodes, sockets, timers, calls: () => calls,
    label: () => nodes['#health-label'].textContent,
    // What the list and its marks go by: whether the times stand still, and whether the page says so.
    stands: () => [runInContext('stale()', context), body.has('gone')],
    set: ms => { off += ms; },
    fail: () => { error = Error('offline'); },
    recover: () => { error = null; },
    poll: async () => { context.poll(); await new Promise(setImmediate); },
    advance: async ms => {
      const end = now + ms;
      for (;;) {
        const [key, timer] = [...timers, ...every].sort((a, b) => a[1].at - b[1].at)[0] ?? [null, { at: Infinity }];
        if (timer.at > end) break;
        now = timer.at; if (!timers.delete(key)) timer.at += timer.ms; timer.fn(); await new Promise(setImmediate);
      }
      now = end;
    },
  };
}

test('a ready link appears without opening Terminal, then polling returns to 60 seconds', async () => {
  const d = dashboard();
  await d.poll();
  d.running[0].rcLink = 'https://claude.ai/code/session_ready';
  await d.advance(2000);
  assert.equal(d.rendered.at(-1).running[0].rcLink, 'https://claude.ai/code/session_ready');
  assert.equal(d.calls(), 2);
  await d.advance(59999);
  assert.equal(d.calls(), 2);
  await d.advance(1);
  assert.equal(d.calls(), 3);
});

test('closing Terminal immediately refreshes a link that is already ready', async () => {
  const d = dashboard();
  await d.poll();
  d.running[0].rcLink = 'https://claude.ai/code/session_ready';
  d.context.term = { ro: { disconnect() {} }, xterm: { dispose() {} } };
  d.context.closeTerm();
  await new Promise(setImmediate);
  assert.equal(d.rendered.at(-1).running[0].rcLink, 'https://claude.ai/code/session_ready');
  assert.equal(d.calls(), 2);
});

test('external sessions and unavailable links retain the normal polling interval', async () => {
  for (const session of [{ external: true }, { nativeTerminal: true, rcUnavailable: true }]) {
    const d = dashboard(session);
    await d.poll();
    await d.advance(59999);
    assert.equal(d.calls(), 1);
    await d.advance(1);
    assert.equal(d.calls(), 2);
  }
});

test('a pending link retains failure backoff and pauses polling under Terminal', async () => {
  const d = dashboard();
  await d.poll();
  d.context.term = {};
  await d.advance(2000);
  assert.equal(d.calls(), 1);
  d.context.term = null;
  d.context.browserView = {};
  await d.advance(2000);
  assert.equal(d.calls(), 1, 'polling pauses under the Browser overlay too');
  d.context.browserView = null;
  d.fail();
  await d.poll();
  await d.advance(1999);
  assert.equal(d.calls(), 2);
  await d.advance(1);
  assert.equal(d.calls(), 3);
});

test('a lost connection comes back by itself, and at once when the network does', async () => {
  const d = dashboard({ external: true });
  d.fail();
  await d.poll();
  assert.equal(d.label(), 'Disconnected');
  d.recover();
  await d.advance(2000);
  assert.equal(d.label(), 'Connected', 'with no event and no reload');

  d.fail();
  await d.advance(60000 + 2000 + 5000 + 10000 + 30000); // a long outage: the slowest rung
  assert.equal(d.label(), 'Updated 1m ago');
  d.recover();
  d.listeners.online();
  await new Promise(setImmediate);
  assert.equal(d.label(), 'Connected', 'the online event does not wait for the timer');
});

test('the title line says how old the list is while the agent is gone, and only then', async () => {
  const d = dashboard({ external: true }), dot = () => d.nodes['#health'].className;
  await d.poll();
  assert.equal(dot(), 'dot ok');
  d.fail();
  d.listeners.offline();
  await new Promise(setImmediate);
  assert.deepEqual([d.label(), d.nodes['.health'].title, dot()], ['Disconnected', 'Disconnected', 'dot bad'], 'the browser says that it is offline, and the page asks at once');
  // From here no request is answered at all, so nothing but the clock can change it.
  d.context.api = () => new Promise(() => {});
  await d.advance(50000);
  assert.equal(d.label(), 'Disconnected', 'beside a red dot "just now" would read as good news');
  await d.advance(20000);
  assert.equal(d.label(), 'Updated 1m ago');
  await d.advance(2 * 60000 + 10000);
  assert.deepEqual([d.label(), d.nodes['.health'].title], ['Updated 3m ago', 'Updated 3m ago']);
  d.set(-3600000);
  await d.advance(20000);
  assert.equal(d.label(), 'Disconnected', 'a clock that was set back');
  // A script error is told in its place (index.html), and the clock does not write over it.
  d.nodes['#health'].className = 'dot bad'; d.nodes['#health-label'].textContent = 'Error: x';
  await d.advance(60000);
  assert.deepEqual([d.label(), dot(), d.stands()], ['Error: x', 'dot bad', [true, true]], 'nor does the error make the list look live');
});

test('after a long pause the times stand still until there is an answer, and the title line says so when it is late', async () => {
  const pauses = {
    'in the background': d => { d.context.document.hidden = true; return () => { d.context.document.hidden = false; d.listeners.visibilitychange(); }; },
    'under a Terminal': d => { d.context.term = { ro: { disconnect() {} }, xterm: { dispose() {} } }; return () => d.context.closeTerm(); },
  };
  for (const [what, pause] of Object.entries(pauses)) for (const late of [100, 5000]) {
    const d = dashboard({ external: true }), { api } = d.context;
    await d.poll();
    await d.advance(20000);
    assert.deepEqual(d.stands(), [false, false]);
    const back = pause(d);
    await d.advance(3 * 3600000);
    d.context.api = () => new Promise(done => d.context.setTimeout(() => done(api()), late));
    back();
    const seen = [];
    for (let ms = 0; ms < 6000; ms += 50) { await d.advance(50); seen.push([d.label(), ...d.stands()].join()); }
    const steps = seen.filter((s, i) => s !== seen[i - 1]);
    assert.deepEqual(steps, ['Connected,true,false', ...(late > 1000 ? ['Updated 3h ago,true,true'] : []), 'Connected,false,false'], `${what}, answered after ${late} ms`);
    if (late > 1000) assert.equal(seen.findIndex(s => s.startsWith('Updated')), 19, 'after a second');
  }
});

test('a late answer to an ordinary poll says nothing before the list is old', async () => {
  const d = dashboard({ external: true });
  await d.poll();
  await d.advance(59000);
  d.context.api = () => new Promise(() => {});
  await d.advance(30000);
  assert.deepEqual([d.label(), d.stands()], ['Connected', [false, false]]);
  await d.advance(2000);
  assert.deepEqual([d.label(), d.stands()], ['Updated 1m ago', [true, true]]);
});

test('before the first list a late answer changes nothing', async () => {
  const d = dashboard({ external: true });
  d.context.api = () => new Promise(() => {});
  await d.poll();
  await d.advance(20000);
  assert.deepEqual([d.nodes['#health-label'], d.stands()[1]], [undefined, false], 'still Connecting…');
});

test('a browser that goes offline beside its own agent changes nothing', async () => {
  const d = dashboard({ external: true });
  await d.poll();
  d.listeners.offline();
  await new Promise(setImmediate);
  assert.deepEqual([d.label(), d.calls()], ['Connected', 2]);
});

test('an answer that cannot be shown is no update', async () => {
  const d = dashboard({ external: true });
  await d.poll();
  await d.advance(59000);
  d.context.render = () => { throw Error('a field is missing'); };
  await d.poll();
  await d.advance(10000);
  assert.equal(d.label(), 'Updated 1m ago');
});

test('a poll that is never answered is given up, so the next one can run', async () => {
  // A connection that died in a sleep can leave a fetch pending for minutes.
  let signal;
  const d = dashboard({}, { api: (url, body, s) => { signal = s; return new Promise(() => {}); } });
  d.context.poll();
  assert.ok(signal instanceof AbortSignal);
  // A browser without AbortSignal.timeout still polls.
  let calls = 0;
  const old = dashboard({}, { AbortSignal: class {}, api: async () => { calls++; return { running: [] }; } });
  await old.poll();
  assert.equal(calls, 1);
});

test('polling goes on under a chat, full-screen too', async () => {
  const d = dashboard({ external: true });
  await d.poll();
  d.context.openChat('cdash-new');
  await d.advance(60000);
  assert.equal(d.calls(), 2, 'the number beside its arrow needs it');
});

// The bundled page of an app, with its real setup dialog and update check.
const setup = source.slice(source.indexOf('async function showSetup('), source.indexOf("if (pageMode === 'bundled') hostPlatform()"));
function app(overrides) {
  const asked = { handoff: 0, build: 0 }, more = new Set();
  const d = dashboard({ external: true }, {
    pageMode: 'bundled', SHELL: { android: 'Termux' }, host: 'android', hostPlatform: async () => 'android',
    setupDismissed: false, showSetupScript() {}, ICONS: {}, cdashServers: { dashboardShown: async () => true },
    invoke: async cmd => { if (cmd === 'agent_build') { asked.build++; return 'new-build'; } if (cmd === 'agent_handoff') { asked.handoff++; await d.preparing; return { kind: 'curl', port: 1 }; } },
    ...overrides,
  });
  d.context.document.querySelectorAll = () => [];
  const dialog = d.nodes['#setup'] = { open: false, dataset: {}, showModal() { this.open = true; } };
  d.nodes['#more'] = { classList: { add: c => more.add(c), contains: c => more.has(c), toggle: (c, on) => (on ? more.add(c) : more.delete(c)) } };
  runInContext(setup, d.context);
  return Object.assign(d, { asked, dialog, dot: () => more.has('has-update'), settle: () => new Promise(setImmediate) });
}

test('no setup dialog opens over a chat, also one opened while it was being prepared', async () => {
  const d = app();
  d.context.checkAgent = () => {};
  await d.poll();
  d.context.openChat('cdash-new');
  d.fail();
  await d.advance(60000 + 2000 + 5000);
  assert.deepEqual([d.label(), d.dialog.open, d.asked.handoff], ['Updated 1m ago', false, 0], 'the chat says so itself');
  let ready;
  d.preparing = new Promise(done => { ready = done; });
  d.context.closeChat();
  await d.settle();
  assert.equal(d.asked.handoff, 1);
  d.context.openChat('cdash-new');
  ready();
  await d.settle();
  assert.equal(d.dialog.open, false);
  d.context.closeChat();
  await d.settle();
  assert.deepEqual([d.dialog.open, d.dialog.dataset.mode], [true, 'down']);
});

test('"Update the agent" waits for the chat to close, its dot and the user\'s own press do not', async () => {
  const d = app({ api: async path => path === '/api/hostinfo' ? { build: 'old-build' } : { running: [] } });
  d.context.openChat('cdash-new'); // a notification started the app
  await d.poll();
  await d.advance(120000);
  assert.deepEqual([d.dot(), d.dialog.open, d.asked.build], [true, false, 1], 'checked once, not at every poll');
  await d.nodes['#agent-update'].onclick();
  await d.settle();
  assert.equal(d.dialog.open, true, 'asked for');
  d.dialog.open = false;
  d.context.closeChat();
  await d.settle();
  assert.deepEqual([d.dialog.open, d.dialog.dataset.mode], [true, 'update']);
  d.dialog.open = false;
  await d.advance(120000);
  assert.equal(d.dialog.open, false, 'once per launch');
});

test('an agent that only restarts brings up no dialog, one that stays away does', async () => {
  let up = false, shown = 0;
  const d = dashboard({}, {
    pageMode: 'bundled', SHELL: { android: 'Termux' }, hostPlatform: async () => 'android',
    cdashServers: { dashboardShown: async () => true }, showSetup: () => { shown++; },
    api: async () => { if (!up) throw Error('offline'); return { running: [], projects: [] }; },
  });
  await d.poll();
  assert.equal(shown, 1, 'no answer yet: at the first failure');
  up = true;
  await d.advance(2000);
  for (const [away, dialogs] of [[1000, 1], [3000, 2]]) {
    d.sockets.at(-1).onopen();
    up = false;
    d.sockets.at(-1).onclose({});
    await d.advance(away);
    assert.equal(d.label(), 'Disconnected');
    up = true;
    await d.advance(20000);
    assert.deepEqual([d.label(), shown], ['Connected', dialogs]);
  }
});

test('a refusal, which is not tried again, brings up the dialog at once, or when the chat closes', async () => {
  for (const chat of [false, true]) {
    let up = true;
    const d = app({ api: async () => { if (!up) throw refused; return { running: [], projects: [] }; } });
    d.context.checkAgent = () => {};
    await d.poll();
    if (chat) d.context.openChat('cdash-new');
    up = false;
    await d.context.refresh();
    await d.settle();
    assert.deepEqual([d.dialog.open, d.timers.size], [!chat, 0], 'halted: no second failure would come');
    if (chat) d.context.closeChat();
    await d.settle();
    assert.equal(d.dialog.open, true);
  }
});

test('when the network returns the socket is dialled anew, even one that still looks open', async () => {
  let calls = 0;
  const d = dashboard({}, { api: async () => { calls++; return { running: [], projects: [] }; } });
  await d.poll();
  d.sockets[0].onopen();
  d.listeners.online();
  await new Promise(setImmediate);
  assert.deepEqual([d.sockets.length, d.sockets[0].closed, calls], [2, true, 2]);
  d.context.document.hidden = true;
  d.listeners.visibilitychange();
  d.listeners.online();
  await new Promise(setImmediate);
  assert.equal(d.sockets.length, 2, 'not for a hidden page');
});

test('a stale search response is dropped', async () => {
  const urls = [], replies = [];
  const d = dashboard({}, { api: url => { urls.push(url); return new Promise(done => replies.push(done)); } });
  d.context.query = 'codec'; d.context.poll();
  d.context.query = 'codec fallback'; d.context.poll();
  assert.deepEqual(urls, ['/api/sessions?resumable=20&q=codec', '/api/sessions?resumable=20&q=codec%20fallback']);
  replies[1]({ running: [], query: 'codec fallback' }); await new Promise(setImmediate);
  replies[0]({ running: [], query: 'codec' }); await new Promise(setImmediate);
  assert.deepEqual(d.rendered.map(r => r.query), ['codec fallback']);
  d.context.query = ''; d.context.poll();
  assert.equal(urls.at(-1), '/api/sessions?resumable=20');
});

test('an agent with pages of past sessions is not asked for them in the list, but in a search', async () => {
  const urls = [], projects = [];
  const d = dashboard({}, { api: async url => { urls.push(url.slice('/api/sessions'.length)); return url.includes('q=') ? { running: [], query: 'x' } : { running: [], projects }; } });
  await d.poll(); await d.poll();
  d.context.query = 'x'; await d.poll();
  d.context.query = ''; await d.poll();
  assert.deepEqual(urls, ['?resumable=20', '?resumable=0', '?resumable=20&q=x', '?resumable=0']);
});

// Requests the test answers by hand.
function slow() {
  const asked = [];
  const d = dashboard({}, { api: () => new Promise((answer, fail) => asked.push({ answer: n => answer({ running: [], n }), fail })) });
  return Object.assign(d, { asked, shown: () => d.rendered.map(r => r.n), settle: () => new Promise(setImmediate) });
}

// A search with "Show more" tapped: `ended` are the errors, or undefined, of the taps that are over.
async function furtherOn() {
  const d = slow(), limits = [], ended = [], ask = d.context.api;
  d.context.api = url => { limits.push(url.split('?')[1]); return ask(url); };
  Object.assign(d.context, { paged: true, query: 'x' });
  const more = most => { d.context.findMore(most).then(err => ended.push(err?.message)); return d.settle(); };
  await more(40);
  return Object.assign(d, { limits, ended, more });
}
test('Show more of a search asks for a longer list once, and one that failed is as long as before', async () => {
  const d = await furtherOn();
  await d.more(40);
  assert.deepEqual([d.limits, d.ended], [['resumable=40&q=x'], [undefined]], 'it is on its way: the second tap asks nothing');
  d.asked[0].answer('forty'); await d.settle();
  assert.deepEqual([d.shown(), d.ended, d.context.findLimit], [['forty'], [undefined, undefined], 40]);
  await d.more(60);
  d.asked[1].fail(Error('offline')); await d.settle();
  assert.deepEqual([d.ended.at(-1), d.context.findLimit, d.limits.length], ['offline', 40, 2], 'nothing asks for it by itself');
  await d.more(60);
  assert.equal(d.limits.at(-1), 'resumable=60&q=x', 'a tap does');
});
test('another poll that takes the place of Show more answers for it', async () => {
  for (const fails of [true, false]) {
    const d = await furtherOn();
    d.listeners.online(); await d.settle();
    assert.deepEqual([d.limits, d.ended], [Array(2).fill('resumable=40&q=x'), []]);
    if (fails) d.asked[1].fail(Error('offline')); else d.asked[1].answer('forty');
    await d.settle();
    assert.deepEqual([d.ended, d.context.findLimit], fails ? [['offline'], 20] : [[undefined], 40], 'without the wait for the first one');
    d.asked[0].fail(Error('too late')); await d.settle();
    await d.more(fails ? 40 : 60);
    assert.deepEqual([d.ended.length, d.limits.at(-1)], [1, `resumable=${fails ? 40 : 60}&q=x`], 'the next tap asks again');
  }
});
test('a new search ends the wait of Show more, and starts with twenty', async () => {
  const d = await furtherOn();
  d.context.setQuery('other'); await d.settle();
  assert.deepEqual([d.ended, d.limits.at(-1)], [[undefined], 'resumable=20&q=other']);
  d.asked[1].answer('twenty'); await d.settle();
  await d.more(40);
  assert.equal(d.limits.at(-1), 'resumable=40&q=other');
});

const refused = Object.assign(Error('forbidden'), { status: 403 });

test('a refresh keeps the answer under way, then asks again, and leaves one timer', async () => {
  const d = slow();
  d.context.poll();
  let done = false;
  d.context.refresh().then(() => { done = true; });
  await d.settle();
  assert.equal(d.asked.length, 1);
  d.asked[0].answer('slow');
  await d.settle();
  assert.deepEqual(d.shown(), ['slow']);
  assert.deepEqual([d.asked.length, done], [2, false], 'the slow answer may be older than the change');
  d.asked[1].answer('fresh');
  await d.settle();
  assert.deepEqual([d.shown(), done, d.timers.size], [['slow', 'fresh'], true, 1]);
  await d.advance(59000);
  d.context.refresh();
  await d.settle();
  await d.advance(5000);
  assert.equal(d.asked.length, 3, 'the old timer does not ask beside it');
  d.asked[2].answer('changed');
  await d.settle();
  await d.advance(59999);
  assert.equal(d.asked.length, 3, 'the 60 seconds start anew');
  await d.advance(1);
  assert.equal(d.asked.length, 4);
});

test('a refresh never ends a halt', async () => {
  const d = slow();
  d.context.poll();
  d.context.refresh();
  d.asked[0].fail(refused);
  await d.settle();
  assert.equal(d.asked.length, 1, 'halted while it waited');
  await d.context.refresh();
  assert.deepEqual([d.asked.length, d.timers.size], [1, 0]);
  d.context.poll();
  assert.equal(d.asked.length, 2, 'the user does');
});

test('a user action overtakes a refresh, whose request nobody waits for', async () => {
  const d = slow();
  let done = 0;
  const refresh = () => { d.context.refresh().then(() => { done++; }); return d.settle(); };
  await refresh();
  d.context.poll();
  await d.settle();
  assert.equal(done, 1, 'a request that died with the network would hold up the next change');
  d.asked[1].answer('after the action');
  await d.settle();
  d.asked[0].answer('before it');
  await d.settle();
  assert.deepEqual([d.shown(), d.timers.size], [['after the action'], 1]);
  // The same while it still waits for its turn.
  d.context.poll();
  await refresh();
  d.context.poll();
  await d.settle();
  assert.deepEqual([done, d.asked.length], [2, 4]);
});

test('a change under Terminal is not lost', async () => {
  const d = dashboard({ external: true });
  await d.poll();
  d.context.term = { ro: { disconnect() {} }, xterm: { dispose() {} } };
  await d.context.refresh();
  assert.equal(d.calls(), 1);
  d.context.closeTerm();
  await new Promise(setImmediate);
  assert.deepEqual([d.calls(), d.timers.size], [2, 1]);
});

test('an agent that sends projects is listened to, an older one is not', async () => {
  const old = dashboard({ external: true });
  await old.poll();
  old.listeners.visibilitychange();
  await old.advance(60000);
  assert.equal(old.sockets.length, 0);

  let calls = 0;
  const d = dashboard({}, { api: async () => { calls++; return { running: [], projects: [] }; } });
  const page = hidden => { d.context.document.hidden = hidden; d.listeners.visibilitychange(); return new Promise(setImmediate); };
  const say = () => d.sockets.at(-1).onmessage({ data: '{"t":"changed"}' });
  await d.poll();
  assert.deepEqual(d.sockets.map(s => s.url), ['ws://dash.test/api/live']);
  await d.advance(5000);
  d.sockets[0].onopen();
  say();
  await d.advance(150);
  assert.equal(calls, 2);
  await page(true);
  assert.ok(d.sockets[0].closed);
  await d.advance(120000);
  assert.equal(calls, 2, 'a hidden page asks nothing');
  await page(false);
  assert.equal(d.sockets.length, 2);
  assert.equal(calls, 3);
});

test('a change right after the page is shown is asked for after it', async () => {
  const asked = [];
  const d = dashboard({}, { api: () => new Promise(answer => asked.push(() => { answer({ running: [], projects: [] }); return new Promise(setImmediate); })) });
  d.context.document.hidden = true;
  d.context.poll(); // the first request goes out even from a hidden page
  await asked[0]();
  d.context.document.hidden = false;
  d.listeners.visibilitychange();
  await new Promise(setImmediate);
  d.sockets[0].onopen();
  d.sockets[0].onmessage({ data: '{"t":"changed"}' }); // the agent's greeting
  await d.advance(1000);
  assert.equal(asked.length, 2, 'the page\'s own request is still under way');
  await asked[1]();
  assert.equal(asked.length, 3, 'its answer may be older than the change');
});

// A dashboard with a site loaded and the page's own api(), which is what renews the sites; `h.in` says whether the agent takes the cookie.
async function withSite() {
  const h = { in: true, asked: 0, renews: 0, said: [] };
  const d = dashboard({}, {
    before: source.slice(source.indexOf('/* Through the relay, a 401'), source.indexOf('let listed =')),
    fetch: async () => { h.asked++; const was = h.in; return { ok: was, status: was ? 200 : 401, json: async () => (was ? { running: [], projects: [] } : { error: 'unauthorized' }) }; },
    cdashSites: { loaded: () => [{ port: 8888, name: 'JupyterLab' }], renew: () => h.renews++ },
    toast: msg => h.said.push(msg),
  });
  d.nodes['#toast'] = { textContent: '', classList: { contains: () => false, remove() {} } };  // its 10 seconds are always over
  h.changed = async socket => { socket.onmessage({ data: '{"t":"changed"}' }); await d.advance(2000); };
  await d.poll();
  await d.advance(1000);
  d.sockets[0].onopen();
  return { d, h };
}

test('signed out with a site loaded, a change the live socket reports ends the halt: renewed once, and polling goes on', async () => {
  const { d, h } = await withSite();
  h.in = false;  // the agent restarted
  d.sockets[0].onclose();
  await d.advance(5000);
  assert.deepEqual([h.said.length, h.renews], [1, 0]);
  h.in = true;  // signed in elsewhere: the next dial opens, and no other answer comes by itself
  const socket = d.sockets.at(-1);
  socket.onopen();
  await h.changed(socket);
  assert.equal(h.renews, 1);
  const asked = h.asked;
  await d.advance(60000);
  assert.deepEqual([h.asked - asked, h.renews], [1, 1]);
});

test('a live socket that outlived the sign-out asks again and again, and says nothing new', async () => {
  const { d, h } = await withSite();
  h.in = false;  // signed out without a restart: the socket stays
  await d.poll();
  await d.advance(1000);
  for (let i = 0; i < 3; i++) await h.changed(d.sockets[0]);
  assert.equal(h.said.length, 1);
  h.in = true;
  await h.changed(d.sockets[0]);
  assert.equal(h.renews, 1);
});
