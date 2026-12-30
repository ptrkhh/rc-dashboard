import test from 'node:test';
import assert from 'node:assert/strict';
await import('../public/chat/store.js');
await import('../public/chat/find.js');
const S = globalThis.cdashChatStore, F = globalThis.cdashFind;
const prompt = (text, extra = {}) => ({ type: 'user', message: { role: 'user', content: text }, ...extra });
const says = (...content) => ({ type: 'assistant', message: { id: 'm', role: 'assistant', content } });
const text = t => ({ type: 'text', text: t });
const hello = (o = {}) => ({ t: 'hello', epoch: 'e1', tool: 'claude', first: 1, head: 0, reset: true, find: true, ...o });
// A chat whose loaded events are `events`, the first of them at position `first`.
function chat(first, events, o = {}) {
  const s = S.apply(S.initial(), hello({ first, ...o }));
  events.forEach((ev, i) => S.apply(s, { t: 'ev', seq: first + i, ev }));
  return s;
}
const search = q => F.type(F.initial(), q);
const answer = (f, seqs, ok = true) => F.found(f, { t: 'found', id: String(f.id), seqs, ok });
const X = prompt('x'), HIT = prompt('relay timeout');

test('text is folded as the agent folds it', () => {
  assert.equal(F.fold('**Relay**\n  `TimeOut`'), 'relay timeout');
});
test('hits run across nodes and point at the original text', () => {
  assert.deepEqual(F.ranges(['the ', 'Relay', '\ntimeout, relay  timeout'], 'relay timeout'), [[1, 0, 2, 8], [2, 10, 2, 24]]);
  assert.deepEqual(F.ranges(['abc'], ''), []);
  assert.deepEqual(F.ranges(['İİ relay'], 'relay'), [[0, 3, 0, 8]], 'a letter that grows in lower case moves nothing');
});
test('prompts and replies are searched, and nothing else', () => {
  const s = chat(1, [
    prompt('Relay timeout', { uuid: 'u1' }),
    says({ type: 'thinking', thinking: 'relay timeout' }),
    says({ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'relay timeout' } }),
    prompt([{ type: 'tool_result', tool_use_id: 't1', content: 'relay timeout' }]),
    says(text('the **relay**\ntimeout')),
    prompt('relay timeout', { uuid: 'u2' }),
    { type: 'cdash', subtype: 'retract', uuid: 'u2' },
  ]);
  assert.deepEqual(F.hits(search(' relay  TIMEOUT '), s), [1, 5]);
  assert.deepEqual(F.hits(search(' ` '), s), [], 'nothing to look for');
});
test('the agent answers for what is not loaded, the page for the rest', () => {
  const f = search('relay timeout');
  answer(f, [3, 9]);
  assert.deepEqual(F.hits(f, chat(5, [X, X, X, X, X])), [3]);
  assert.deepEqual(F.hits(f, chat(5, [X, X, X, X, HIT])), [3, 9]);
});
test('it starts at the newest match and stays on its message', () => {
  const s = chat(5, [HIT, X, HIT]), f = search('relay timeout');
  F.hits(f, s);
  assert.equal(f.at, 7);
  S.apply(s, { t: 'ev', seq: 8, ev: HIT });
  answer(f, [3]);
  assert.deepEqual([F.hits(f, s), f.at], [[3, 5, 7, 8], 7]);
});
test('a match that has gone gives way to the nearest older one, or else a newer one', () => {
  const s = chat(1, [HIT, prompt('relay timeout', { uuid: 'u2' }), HIT]), f = search('relay timeout');
  F.hits(f, s);
  F.step(f, s, -1);
  assert.equal(f.at, 2);
  S.apply(s, { t: 'ev', seq: 4, ev: { type: 'cdash', subtype: 'retract', uuid: 'u2' } });
  assert.deepEqual([F.hits(f, s), f.at], [[1, 3], 1]);
  f.at = 0;
  F.hits(f, s);
  assert.equal(f.at, 1);
});
test('moving stops at both ends', () => {
  const s = chat(5, [HIT, X, HIT]), f = search('relay timeout');
  answer(f, [3]);
  F.hits(f, s);
  F.step(f, s, 1);
  assert.deepEqual([f.at, F.wants(f, s)], [7, false], 'round to the oldest would load the whole chat');
  for (const at of [5, 3, 3]) { F.step(f, s, -1); assert.equal(f.at, at); }
  assert.equal(F.wants(f, s), true);
  const none = search('nowhere');
  F.step(none, s, -1);
  assert.equal(none.at, null);
});
test('a chat that is sent anew has no newest match until its latest messages are in', () => {
  const s = chat(5, [HIT]), f = search('relay timeout'), frame = hello({ epoch: 'e2', first: 71, head: 73 });
  S.apply(s, frame);
  F.again(f, frame);
  answer(f, [3]);
  S.apply(s, { t: 'ev', seq: 71, ev: HIT });
  assert.deepEqual([F.hits(f, s), f.at, F.wants(f, s), F.status(f, s)], [[], null, false, 'Searching…'], 'the answer can come first');
  S.apply(s, { t: 'ev', seq: 72, ev: X });
  S.apply(s, { t: 'ev', seq: 73, ev: HIT });
  assert.deepEqual([F.hits(f, s), f.at, F.status(f, s)], [[3, 71, 73], 73, '3 of 3']);
  S.apply(s, hello({ epoch: 'e2', first: 74, head: 75, reset: false }));
  assert.deepEqual([F.hits(f, s), f.at], [[3, 71, 73], 73], 'a reconnect that has missed some keeps the place meanwhile');
});
test('the answer to an earlier query changes nothing', () => {
  const s = chat(5, [X]), f = search('relay'), late = F.request(f, s);
  F.type(f, 'relay timeout');
  F.found(f, { t: 'found', id: late.id, seqs: [1, 2], ok: false });
  assert.deepEqual([f.older, f.answered, f.short], [[], false, false]);
});
test('an answer that comes after the bar was closed and opened again is not taken for the new search', () => {
  const s = chat(5, [X]), late = F.request(search('relay'), s), f = search('crash');
  F.found(f, { t: 'found', id: late.id, seqs: [1], ok: true });
  assert.deepEqual([f.older, f.answered], [[], false]);
});
test('a reconnect asks again and keeps the place; a chat that is sent anew starts over', () => {
  for (const [frame, at, older] of [
    [hello({ reset: false }), 5, [3]],
    [hello({ epoch: 'e2' }), null, []],
    [hello(), null, []],  // more than 2000 events missed: the same epoch
    [{ t: 'reset', epoch: 'e2' }, null, []],
  ]) {
    const s = chat(5, [HIT, X, HIT]), f = search('relay timeout');
    answer(f, [3]);
    F.hits(f, s);
    F.step(f, s, -1);
    const before = F.request(f, s);
    F.again(f, frame);
    assert.deepEqual([f.q, f.at, f.older, f.answered], ['relay timeout', at, older, false], JSON.stringify(frame));
    F.found(f, { t: 'found', id: before.id, seqs: [1], ok: true });
    assert.deepEqual(f.older, older, 'the answer to the request before it');
  }
});
test('the agent is asked only for what the page lacks', () => {
  const f = search(' Relay timeout');
  assert.deepEqual(F.request(f, chat(5, [X])), { t: 'find', id: String(f.id), text: 'relay timeout', before: 5 });
  assert.equal(F.request(search('*'), chat(5, [X])), null);
  assert.equal(F.request(f, chat(1, [X])), null, 'all of it is loaded');
  assert.equal(F.request(f, chat(5, [X], { find: undefined })), null, 'an older agent');
});
test('the bar says where it is', () => {
  const s = chat(5, [HIT, X, HIT]), f = search('relay timeout');
  assert.equal(F.status(F.initial(), s), '');
  assert.equal(F.status(f, s), '2 of 2');
  answer(f, [3]);
  assert.equal(F.status(f, s), '3 of 3');
  F.step(f, s, -1);
  F.step(f, s, -1);
  assert.equal(F.status(f, s), 'Loading…');
  const none = search('nowhere');
  assert.equal(F.status(none, s), 'Searching…');
  answer(none, []);
  assert.equal(F.status(none, s), 'No matches');
  assert.equal(F.status(search('nowhere'), chat(1, [X])), 'No matches', 'nothing to wait for');
});
test('the bar says when older messages were not searched', () => {
  const old = chat(5, [HIT, X, HIT], { find: undefined });
  assert.equal(F.status(search('relay timeout'), old), '2 of 2, older messages not searched');
  assert.equal(F.status(search('nowhere'), old), 'No matches, older messages not searched');
  const s = chat(5, [HIT]), f = search('relay timeout');
  answer(f, [], false);
  assert.equal(F.status(f, s), '1 of 1, older messages not searched');
  assert.equal(F.status(search('x'), chat(1, [X], { find: undefined })), '1 of 1', 'there are none');
});
test('a page that cannot be read ends the wait for it', () => {
  const s = chat(5, [HIT]), f = search('relay timeout');
  answer(f, [3]);
  F.hits(f, s);
  F.step(f, s, -1);
  assert.equal(F.wants(f, s), true);
  S.apply(s, { t: 'page', events: [], more: false });
  assert.equal(F.wants(f, s), false);
  assert.deepEqual(F.hits(f, s), [5]);
  assert.equal(F.status(f, s), '1 of 1, older messages not searched');
});
test('Ctrl+F leaves the key to the browser while the Terminal, the browser or a site covers the chat', () => {
  const shown = new Set(), els = {};
  let keydown, open = 0, prevented = 0;
  const el = s => els[s] ??= { get hidden() { return !shown.has(s); }, set hidden(v) {}, addEventListener() {}, focus() {}, select() {} };
  globalThis.document = { querySelector: s => (s === 'dialog[open]' ? null : el(s)), addEventListener: (_, f) => { keydown = f; }, activeElement: null };
  try {
    F.wire({ chat: () => ({}), schedule: () => { open++; } });
    const press = () => keydown({ ctrlKey: true, key: 'f', preventDefault: () => { prevented++; } });
    for (const over of ['#term', '#browser', '#site']) {
      shown.add(over);
      press();
      assert.deepEqual([open, prevented], [0, 0], over);
      shown.delete(over);
    }
    press();
    assert.deepEqual([open, prevented], [1, 1]);
  } finally { delete globalThis.document; }
});
