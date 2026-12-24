import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

await import('../public/transport/backoff.js');
const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const polling = source.slice(source.indexOf('let bk = cdashBackoff.initial();'), source.indexOf('/* ---------- Agent setup'));
const closeTerm = source.slice(source.indexOf('function closeTerm()'), source.indexOf("$('#term-close').innerHTML"));

function dashboard(session = {}, overrides = {}) {
  let now = 0, id = 0, calls = 0, error;
  const timers = new Map(), rendered = [], nodes = {}, listeners = {};
  const running = [{ name: 'cdash-new', external: false, ...session }];
  const context = {
    cdashBackoff: globalThis.cdashBackoff, term: null, chatFull: false, browserView: null, resLimit: 20, query: '', pageMode: 'web',
    document: { hidden: false, addEventListener: (t, f) => { listeners[t] = f; } },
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
    setTimeout: (fn, ms) => { timers.set(++id, { fn, at: now + ms }); return id; },
    ...overrides,
  };
  runInNewContext(`${polling}\n${closeTerm}`, context);
  return {
    context, running, rendered, listeners, nodes, calls: () => calls,
    fail: () => { error = Error('offline'); },
    recover: () => { error = null; },
    poll: async () => { context.poll(); await new Promise(setImmediate); },
    advance: async ms => {
      const end = now + ms;
      while (timers.size) {
        const [key, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (timer.at > end) break;
        now = timer.at; timers.delete(key); await timer.fn();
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
  const label = () => d.nodes['#health-label'].textContent;
  d.fail();
  await d.poll();
  assert.equal(label(), 'Disconnected');
  d.recover();
  await d.advance(2000);
  assert.equal(label(), 'Connected', 'with no event and no reload');

  d.fail();
  await d.advance(60000 + 2000 + 5000 + 10000 + 30000); // a long outage: the slowest rung
  assert.equal(label(), 'Disconnected');
  d.recover();
  d.listeners.online();
  await new Promise(setImmediate);
  assert.equal(label(), 'Connected', 'the online event does not wait for the timer');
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

test('polling pauses under a full-screen chat and continues beside a split one', async () => {
  const run = dashboard();
  run.context.chatFull = true;
  await run.poll();
  assert.equal(run.calls(), 0, 'full-screen chat pauses polling like the terminal');
  const split = dashboard();
  await split.poll();
  assert.equal(split.calls(), 1);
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
