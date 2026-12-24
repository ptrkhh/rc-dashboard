import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
await import('../public/home/live.js');
const { batch, start } = globalThis.cdashLive;
const settle = () => new Promise(setImmediate);
const CHANGED = '{"t":"changed"}';

function clock() {
  let at = 0, id = 0;
  const timers = new Map();
  return {
    now: () => at,
    setTimeout: (fn, ms) => { timers.set(++id, { fn, at: at + ms }); return id; },
    clearTimeout: key => { timers.delete(key); },
    async advance(ms) {
      const end = at + ms;
      for (;;) {
        const [key, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0] || [];
        if (!timer || timer.at > end) break;
        at = timer.at; timers.delete(key); timer.fn(); await settle();
      }
      at = end;
    },
  };
}

// A page with sockets the test opens, feeds and drops by hand.
function page(over = {}) {
  const c = clock(), p = { ...c, visible: true, sockets: [], dialled: [], changes: 0 };
  const live = start({
    url: async () => 'ws://dash.test/api/live',
    dial: to => {
      const s = { to, closed: false, close() { s.closed = true; queueMicrotask(() => s.onclose({})); }, lose: () => s.onclose({}), say: data => s.onmessage({ data }) };
      p.sockets.push(s); p.dialled.push(c.now());
      return s;
    },
    onChange: () => { p.changes++; },
    visible: () => p.visible,
    ...c, ...over,
  });
  p.last = () => p.sockets.at(-1);
  p.sync = async () => { live.sync(); await settle(); };
  p.stop = async () => { live.stop(); await settle(); };
  return p;
}

test('a burst is few requests, and the last change is followed by one', async () => {
  const c = clock(), runs = [];
  const soon = batch(async () => { runs.push(c.now()); }, c);
  for (let i = 0; i < 30; i++) { soon(); if (i < 29) await c.advance(50); }
  const last = c.now();
  await c.advance(10000);
  assert.deepEqual(runs, [150, 1150, 2150]);
  assert.ok(runs.at(-1) > last);
  soon();
  await c.advance(150);
  assert.equal(runs.length, 4, 'after a quiet time a change waits only for its burst');
});

test('changes during a slow request give exactly one more, after it', async () => {
  const c = clock(), done = [];
  const soon = batch(() => new Promise(resolve => done.push(resolve)), c);
  soon();
  await c.advance(150);
  soon(); soon(); soon();
  await c.advance(5000);
  assert.equal(done.length, 1, 'never two at a time');
  done[0]();
  await settle();
  await c.advance(150);
  assert.equal(done.length, 2);
  done[1]();
  await settle();
  await c.advance(60000);
  assert.equal(done.length, 2);
});

test('it dials when told to, once, and passes on what the agent says', async () => {
  const p = page();
  await settle();
  await p.advance(60000);
  assert.equal(p.sockets.length, 0, 'not before the agent is known to have it');
  await p.sync();
  await p.sync();
  assert.deepEqual(p.sockets.map(s => s.to), ['ws://dash.test/api/live']);
  p.last().onopen();
  await p.sync();
  assert.equal(p.sockets.length, 1);
  p.last().say(CHANGED);
  p.last().say(CHANGED);
  p.last().say('{"t":"later"}');
  assert.equal(p.changes, 2);
});

test('hiding the page closes the socket, showing it dials at once', async () => {
  const p = page();
  await p.sync();
  p.last().onopen();
  p.visible = false;
  await p.sync();
  assert.ok(p.last().closed);
  await p.advance(60000);
  assert.deepEqual([p.sockets.length, p.changes], [1, 0], 'its own close is no loss');
  p.visible = true;
  await p.sync();
  assert.equal(p.sockets.length, 2);
  p.last().onopen();
  p.last().say(CHANGED);
  assert.equal(p.changes, 0, 'the page has just asked by itself');
  p.last().say(CHANGED);
  assert.equal(p.changes, 1);
});

test('a socket that opens late, or on a second try, catches up', async () => {
  const p = page();
  p.visible = false;
  await p.sync();
  p.visible = true;
  await p.sync();
  await p.advance(2000);
  p.last().onopen();
  p.last().say(CHANGED);
  assert.equal(p.changes, 1, 'late');
  p.visible = false;
  await p.sync();
  p.visible = true;
  await p.sync();
  p.last().lose();
  await p.advance(1000);
  p.last().onopen();
  p.last().say(CHANGED);
  assert.equal(p.changes, 2, 'second try');
});

test('hiding the page stops a dial that is due, under way or still looking for its address', async () => {
  const p = page();
  await p.sync();
  p.last().lose();
  p.visible = false;
  await p.sync();
  await p.advance(60000);
  assert.equal(p.sockets.length, 1, 'due');
  p.visible = true;
  await p.sync();
  await p.stop();
  assert.ok(p.last().closed, 'under way');
  await p.advance(60000);
  assert.equal(p.sockets.length, 2);
  let found;
  const slow = page({ url: () => new Promise(resolve => { found = resolve; }) });
  await slow.sync();
  slow.visible = false;
  await slow.sync();
  found('ws://dash.test/api/live');
  await settle();
  assert.equal(slow.sockets.length, 0, 'looking for its address');
});

test('a lost socket asks once, and the next one says what was missed', async () => {
  const p = page();
  await p.sync();
  p.last().onopen();
  p.last().lose();
  assert.equal(p.changes, 1);
  await p.advance(999);
  assert.equal(p.sockets.length, 1);
  await p.advance(1);
  assert.equal(p.sockets.length, 2);
  p.last().onopen();
  p.last().say(CHANGED);
  assert.equal(p.changes, 2);
});

test('an agent that refuses is asked ever less often, and an open socket starts the ladder over', async () => {
  const p = page();
  await p.sync();
  for (const ms of [1000, 2000, 5000, 10000, 10000]) {
    p.last().lose();
    await p.advance(ms);
  }
  assert.deepEqual(p.dialled, [0, 1000, 3000, 8000, 18000, 28000]);
  assert.equal(p.changes, 0, 'a socket that never opened is not a lost one');
  p.last().onopen();
  p.last().lose();
  await p.advance(1000);
  assert.equal(p.dialled.at(-1), 29000);
});

test('no address, or one the browser refuses, is a failed dial', async () => {
  for (const broken of ['url', 'dial']) {
    const tries = [];
    const p = page({ [broken]: () => { tries.push(p.now()); throw Error('server not running'); } });
    await p.sync();
    await p.advance(18000);
    assert.deepEqual(tries, [0, 1000, 3000, 8000, 18000], broken);
    assert.equal(p.changes, 0);
  }
});

test('the page loads it before app.js', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8'), at = f => html.indexOf(`<script src="${f}"></script>`);
  assert.ok(at('home/live.js') > 0 && at('home/live.js') < at('app.js'));
});
