import test from 'node:test';
import assert from 'node:assert/strict';
await import('../public/chat/store.js');
const S = globalThis.cdashChatStore;
const ev = (seq, e) => ({ t: 'ev', seq, ev: e });
const prompt = (uuid, text, extra = {}) => ({ type: 'user', uuid, message: { role: 'user', content: text }, src: 'typed', ...extra });
const say = (uuid, id, text) => ({ type: 'assistant', uuid, message: { id, role: 'assistant', content: [{ type: 'text', text }] } });
const use = (uuid, id, name, input) => ({ type: 'assistant', uuid, message: { id: 'm' + id, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const done = (uuid, id, text, is_error = false) => ({ type: 'user', uuid, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error }] } });
const hello = (o = {}) => ({ t: 'hello', epoch: 'e1', tool: 'claude', first: 1, head: 0, reset: true, ...o });
const WORKING = { t: 'state', working: true, waiting: false, ended: false, held: [] };
const feed = frames => frames.reduce(S.apply, S.initial());

test('events become rows; repeats and gaps are not shown twice', () => {
  const s = feed([hello(), ev(1, prompt('u1', 'hi')), ev(2, say('k1', 'm1', 'hello')), ev(2, say('k1', 'm1', 'hello')), ev(1, prompt('u1', 'hi'))]);
  assert.deepEqual(S.rows(s).map(r => [r.kind, r.text]), [['user', 'hi'], ['text', 'hello']]);
  assert.equal(s.head, 2);
});
test('tool calls pair with results, group by kind, and show a running state', () => {
  const s = feed([hello(), ev(1, use('a', 't1', 'Read', { file_path: '/p/README.md' })), ev(2, done('b', 't1', 'ok')),
    ev(3, use('c', 't2', 'Read', { file_path: '/p/a.js' })), ev(4, done('d', 't2', 'ok')), ev(5, use('e', 't3', 'Bash', { command: 'npm test' }))]);
  const rows = S.rows(s);
  assert.deepEqual(rows.map(r => [r.kind, r.label, r.running]), [['tools', 'Read 2 files', false], ['tools', 'Running `npm test`', true]]);
  assert.equal(rows[0].calls[1].result, 'ok');
  assert.equal(S.toolLabel('Bash', { command: 'npm test' }, true), 'Ran `npm test`');
  assert.equal(S.toolLabel('Edit', { file_path: '/p/README.md' }, true), 'Edited README.md');
  assert.equal(S.toolLabel('mcp__beeper__search', {}, true), 'mcp__beeper__search');
});
test('my message with a tab is found again without its client id, though Claude records spaces', () => {
  let s = feed([hello()]);
  S.addMine(s, 'c1', 'fix:\n\treturn nil');
  s = S.apply(s, ev(1, prompt('u1', 'fix:\n    return nil')));
  assert.deepEqual(S.rows(s).map(r => r.status), ['sent']);
});
test('my message goes sending, sent by its client id, and is not doubled', () => {
  let s = feed([hello()]);
  S.addMine(s, 'c1', 'do it');
  assert.deepEqual(S.rows(s).map(r => [r.text, r.status]), [['do it', 'sending']]);
  s = S.apply(s, { t: 'ack', cid: 'c1', status: 'sent' });
  s = S.apply(s, ev(1, prompt('u1', 'do it', { cid: 'c1' })));
  assert.deepEqual(S.rows(s).map(r => [r.text, r.status]), [['do it', 'sent']]);
});
test('held, returned, refused and unconfirmed messages keep their text', () => {
  let s = feed([hello()]);
  for (const [cid, status] of [['c1', 'held'], ['c2', 'returned'], ['c3', 'unconfirmed']]) { S.addMine(s, cid, cid); s = S.apply(s, { t: 'ack', cid, status, id: 'h1' }); }
  S.addMine(s, 'c4', 'c4'); s = S.apply(s, { t: 'ack', cid: 'c4', status: 'refused', error: 'session ended' });
  const mine = S.rows(s).filter(r => r.kind === 'user');
  assert.deepEqual(mine.map(r => r.status), ['held', 'returned', 'unconfirmed', 'refused']);
  assert.equal(mine[3].error, 'session ended');
});
test('what a new connection does not show is not confirmed, and an event shows it all the same', () => {
  const rows = s => S.rows(s).map(r => [r.text, r.status]), again = hello({ reset: false });
  let s = feed([hello()]);
  for (const text of ['no answer', 'answered late', 'accepted', 'shown']) S.addMine(s, text, text);
  s = S.apply(s, { t: 'ack', cid: 'accepted', status: 'sent' });
  s = S.apply(s, again);
  S.doubt(s);
  s = S.apply(s, { t: 'ack', cid: 'answered late', status: 'sent' });
  s = S.apply(s, ev(1, prompt('u1', 'shown', { cid: 'shown' })));
  S.addMine(s, 'new', 'new');
  S.giveUp(s);
  assert.deepEqual(rows(s), [['shown', 'sent'], ['no answer', 'unconfirmed'], ['answered late', 'sent'], ['accepted', 'unconfirmed'], ['new', 'sending']],
    'that an accepted one never showed can have been said before; of what came after, the agent says it itself');
  s = S.apply(s, ev(2, prompt('u2', 'no answer', { cid: 'no answer' })));
  s = S.apply(s, ev(3, prompt('u3', 'accepted')));  // the agent has given it up too, and names nobody
  assert.deepEqual(rows(s), [['shown', 'sent'], ['no answer', 'sent'], ['accepted', 'sent'], ['answered late', 'sent'], ['new', 'sending']]);
});
test('Codex and OpenCode show an accepted message when they take it up, so a new connection casts no doubt on it', () => {
  for (const [tool, want] of [['codex', 'sent'], ['opencode', 'sent'], ['claude', 'unconfirmed']]) {
    let s = feed([hello({ tool })]);
    for (const text of ['accepted', 'no answer']) S.addMine(s, text, text);
    s = S.apply(s, { t: 'ack', cid: 'accepted', status: 'sent' });
    s = S.apply(s, hello({ tool, reset: false }));
    S.doubt(s);
    S.giveUp(s);
    assert.deepEqual(S.rows(s).map(r => [r.text, r.status]), [['accepted', want], ['no answer', 'unconfirmed']], tool);
  }
});
test('a message that the agent holds is known as held, also when the answer that said so was lost', () => {
  const held = (...held) => ({ ...WORKING, held }), mine = s => s.mine.map(m => [m.cid, m.status, m.heldId]);
  let s = feed([hello(), WORKING]);
  for (const cid of ['c1', 'c2']) S.addMine(s, cid, 'same text');
  s = S.apply(s, held({ id: 'h2', cid: 'c2', text: 'same text' }, { id: 'h9', cid: 'another page', text: 'same text' }));
  assert.deepEqual(mine(s), [['c1', 'sending', undefined], ['c2', 'held', 'h2']]);
  s = S.apply(s, held());
  assert.deepEqual(mine(s), [['c1', 'sending', undefined]], 'and removed');
  // Send now was refused, and it is held still: the reason stays.
  s = S.apply(s, held({ id: 'h1', cid: 'c1', text: 'same text' }));
  s = S.apply(s, { t: 'ack', cid: 'c1', status: 'refused', error: 'answer the card first' });
  s = S.apply(s, held({ id: 'h1', cid: 'c1', text: 'same text' }));
  assert.deepEqual(mine(s), [['c1', 'refused', 'h1']]);
  // An older agent gives no `cid`: the text decides, for one whose answer may be lost, and once for each.
  s = feed([hello(), WORKING]);
  S.addMine(s, 'c1', 'same text');
  s = S.apply(s, held({ id: 'h1', text: 'same text' }));
  assert.deepEqual(mine(s), [['c1', 'sending', undefined]], 'its answer is on its way');
  S.addMine(s, 'c2', 'same text');
  s = S.apply(s, hello({ reset: false }));
  S.doubt(s);
  s = S.apply(s, held({ id: 'h1', text: 'same text' }));
  s = S.apply(s, held({ id: 'h1', text: 'same text' }));
  assert.deepEqual(mine(s), [['c1', 'held', 'h1'], ['c2', 'sending', undefined]]);
});
test('a withdrawn prompt disappears and a queued one shows until Claude takes it', () => {
  let s = feed([hello(), WORKING, ev(1, prompt('u4', 'handed back')), ev(2, { type: 'cdash', subtype: 'retract', uuid: 'u4' }),
    ev(3, { type: 'cdash', subtype: 'queued', text: 'use -j4' })]);
  assert.deepEqual(S.rows(s).map(r => [r.text, r.status]), [['use -j4', 'queued']]);
  s = S.apply(s, ev(4, prompt('q1', 'use -j4', { src: 'steer' })));
  assert.deepEqual(S.rows(s).map(r => [r.text, r.status]), [['use -j4', 'sent']]);
});
test('a reset drops what came before, and my held message the agent forgot is marked not sent', () => {
  let s = feed([hello(), ev(1, prompt('u1', 'old'))]);
  S.addMine(s, 'c1', 'waiting'); s = S.apply(s, { t: 'ack', cid: 'c1', status: 'held', id: 'h1' });
  s = S.apply(s, hello({ epoch: 'e2', head: 0 }));
  s = S.apply(s, { t: 'state', working: false, waiting: false, ended: false, held: [] });
  assert.deepEqual(S.rows(s).map(r => [r.text, r.status]), [['waiting', 'refused']]);
  s = S.apply(feed([hello(), ev(1, prompt('u1', 'old'))]), { t: 'reset', epoch: 'e3' });
  assert.equal(S.rows(s).length, 0);
  assert.equal(s.head, 0);
});
test('streamed text shows until the finished block replaces it; older pages go on top', () => {
  let s = feed([hello({ first: 3, head: 2 }), { t: 'delta', id: 'm9', text: 'Hel' }, { t: 'delta', id: 'm9', text: 'lo' }]);
  assert.deepEqual(S.rows(s).map(r => [r.text, r.streaming]), [['Hello', true]]);
  s = S.apply(s, ev(3, say('k9', 'm9', 'Hello.')));
  assert.deepEqual(S.rows(s).map(r => [r.text, r.streaming]), [['Hello.', false]]);
  s = S.apply(s, { t: 'page', events: [{ seq: 1, ev: prompt('u0', 'first') }, { seq: 2, ev: say('k0', 'm0', 'reply') }], more: false });
  assert.deepEqual(S.rows(s).map(r => r.text), ['first', 'reply', 'Hello.']);
  assert.equal(s.more, false);
});
test('turn ends, shell commands and both prompt content shapes are understood', () => {
  const s = feed([hello(), ev(1, { type: 'user', uuid: 'u', message: { role: 'user', content: [{ type: 'text', text: 'block form' }] } }),
    ev(2, { type: 'cdash', subtype: 'shell', uuid: 'b1', command: 'echo hi' }), ev(3, { type: 'cdash', subtype: 'shell_output', uuid: 'b2', stdout: 'hi', stderr: '' }),
    ev(4, { type: 'result', subtype: 'interrupted' }), ev(5, { type: 'result', subtype: 'success' }), ev(6, { type: 'something-new' })]);
  assert.deepEqual(S.rows(s).map(r => [r.kind, r.text ?? r.command]), [['user', 'block form'], ['shell', 'echo hi'], ['note', 'Stopped']]);
  assert.equal(S.rows(s)[1].stdout, 'hi');
});
test('a message Claude queued shows once, as queued, until Claude takes it', () => {
  let s = feed([hello(), WORKING]);
  S.addMine(s, 'c1', 'later');
  s = S.apply(s, { t: 'ack', cid: 'c1', status: 'sent' });
  s = S.apply(s, ev(1, { type: 'cdash', subtype: 'queued', text: 'later', cid: 'c1' }));
  assert.deepEqual(S.rows(s).map(r => [r.text, r.status]), [['later', 'queued']]);
  s = S.apply(s, ev(2, prompt('q1', 'later', { src: 'steer', cid: 'c1' })));
  assert.deepEqual(S.rows(s).map(r => [r.text, r.status]), [['later', 'sent']]);
});

test('held rows the latest state no longer lists are dropped, or kept as not sent when the session ended', () => {
  let s = feed([hello(), { t: 'state', working: false, waiting: false, ended: false, held: [] }]);
  S.addMine(s, 'c1', 'one'); s = S.apply(s, { t: 'ack', cid: 'c1', status: 'held', id: 'h1' });
  S.addMine(s, 'c2', 'two'); s = S.apply(s, { t: 'ack', cid: 'c2', status: 'held', id: 'h2' });
  s = S.apply(s, { t: 'state', working: true, waiting: false, ended: false, held: [{ id: 'h2', text: 'two' }] });
  assert.deepEqual(s.mine.map(m => m.cid), ['c2'], 'h1 left the queue while this client was away');
  s = S.apply(s, { t: 'state', working: false, waiting: false, ended: true, held: [] });
  assert.deepEqual(S.rows(s).map(r => [r.text, r.status, r.error]), [['two', 'refused', 'session ended']]);
});

test('every row carries a signature that changes when what the view shows changes', () => {
  let s = feed([hello(), ev(1, prompt('u1', 'hi')), ev(2, use('a', 't1', 'Bash', { command: 'ls' })), { t: 'delta', id: 'm9', text: 'Hel' }]);
  S.addMine(s, 'c1', 'mine');
  const sigs = st => S.rows(st).map(r => r.sig);
  const before = sigs(s);
  assert.deepEqual(sigs(s), before, 'stable for the same state');
  assert.ok(before.every(x => typeof x === 'string'));
  s = S.apply(s, { t: 'delta', id: 'm9', text: 'lo' });
  s = S.apply(s, ev(3, done('b', 't1', 'out')));
  s = S.apply(s, { t: 'ack', cid: 'c1', status: 'unconfirmed' });
  const after = sigs(s);                                   // rows: prompt, tools, streaming text, mine
  assert.equal(after[0], before[0], 'an unchanged row keeps its signature');
  for (const i of [1, 2, 3]) assert.notEqual(after[i], before[i], i);
});

test('rows are reused until something they show changes', () => {
  let s = feed([hello(), ev(1, prompt('u1', 'hi')), { t: 'state', working: false, waiting: false, ended: false, held: [] }]);
  const a = S.rows(s);
  assert.equal(S.rows(s), a, 'same array with no change');
  s = S.apply(s, { t: 'state', working: true, waiting: true, ended: false, held: [] });
  assert.equal(S.rows(s), a, 'a working/waiting-only state reuses the rows');
  s = S.apply(s, ev(2, prompt('u2', 'again')));
  const b = S.rows(s);
  assert.notEqual(b, a);
  assert.equal(b.length, 2);
  S.addMine(s, 'c1', 'mine');
  assert.equal(S.rows(s).length, 3, 'a new own message recomputes');
  s = S.apply(s, { t: 'delta', id: 'm9', text: 'x' });
  assert.equal(S.rows(s).length, 4, 'a delta recomputes');
});

test('dropMine removes an own row even after rows() was memoized', () => {
  let s = feed([hello()]);
  S.addMine(s, 'c1', 'mine');
  s = S.apply(s, { t: 'ack', cid: 'c1', status: 'unconfirmed' });
  assert.equal(S.rows(s).length, 1);
  S.dropMine(s, 'c1');
  assert.equal(S.rows(s).length, 0);
});

const st = o => ({ t: 'state', working: false, waiting: false, ended: false, unreadable: false, held: [], ...o });
test('asks, settings and hooks come from state frames; menu, answered and set replies are kept', () => {
  let s = S.initial();
  assert.deepEqual([s.asks, s.settings, s.hooks, s.waiting_for, s.menu, s.setReply], [[], {}, true, null, null, null]);
  s = S.apply(s, st({ waiting: true, waiting_for: 'input needed', asks: [{ id: 'a1', kind: 'plan', tool: 'claude', plan: '# P' }], settings: { model: 'claude-opus-5-5' }, hooks: false }));
  assert.deepEqual([s.asks[0].id, s.settings.model, s.hooks, s.waiting_for], ['a1', 'claude-opus-5-5', false, 'input needed']);
  s = S.apply(s, { t: 'answered', id: 'a1', ok: false, error: 'already answered' });
  assert.deepEqual(s.answered.get('a1'), { ok: false, error: 'already answered' });
  s = S.apply(s, st({ asks: [] }));
  assert.equal(s.answered.size, 0, 'replies about asks that are gone are forgotten');
  s = S.apply(s, { t: 'menu', commands: [{ name: 'compact' }] });
  assert.deepEqual(s.menu, { commands: [{ name: 'compact' }], models: [], efforts: [], agents: [] });
  s = S.apply(s, { t: 'set', ok: false, error: 'Stop the turn or wait for it to finish' });
  assert.deepEqual(s.setReply, { ok: false, error: 'Stop the turn or wait for it to finish' });
});
test('a state frame without the new keys uses defaults', () => {
  const s = S.apply(S.initial(), st({}));
  assert.deepEqual([s.asks, s.settings, s.hooks, s.waiting_for], [[], {}, true, null]);
});
test('an ack with status done drops the own row and refreshes rows()', () => {
  const s = S.initial();
  S.addMine(s, 'c1', '/compact');
  assert.equal(S.rows(s).length, 1);
  S.apply(s, { t: 'ack', cid: 'c1', status: 'done' });
  assert.equal(S.rows(s).length, 0);
});
test('the Terminal banner waits 500 ms for a card, except where no card can come', () => {
  const w = o => ({ waiting: true, asks: [], hooks: true, waiting_for: null, ...o });
  assert.equal(S.needsTerminal(w({}), 100), false);
  assert.equal(S.needsTerminal(w({}), 600), true);
  assert.equal(S.needsTerminal(w({ waiting_for: 'dialog open' }), 0), true);
  assert.equal(S.needsTerminal(w({ hooks: false }), 0), true);
  assert.equal(S.needsTerminal(w({ asks: [{ id: 'a' }] }), 9999), false);
  assert.equal(S.needsTerminal(w({ waiting: false }), 9999), false);
});
test('the header chip reads model, effort, Plan and a non-default agent', () => {
  assert.equal(S.chipText({ tool: 'claude', settings: { model: 'claude-opus-5-5', effort: 'high', plan: true } }), 'Opus · High · Plan');
  assert.equal(S.chipText({ tool: 'codex', settings: { model: 'gpt-5.4', effort: 'low', plan: false } }), 'gpt-5.4 · Low');
  assert.equal(S.chipText({ tool: 'opencode', settings: { model: 'anthropic/claude-sonnet-5', variant: 'max', agent: 'plan' } }), 'claude-sonnet-5 · max · plan');
  assert.equal(S.chipText({ tool: 'opencode', settings: { model: 'a/b', variant: null, agent: 'build' } }), 'b');
  assert.equal(S.chipText({ tool: 'claude', settings: {} }), '');
});

test('prompt rows carry their attachments and drop malformed ones', () => {
  const ref = 'ab'.repeat(32);
  const s = feed([hello(), ev(1, prompt('u1', 'see', { files: [{ kind: 'image', ref, mime: 'image/png' }, { kind: 'image', ref: '../../api/kill' },
    { kind: 'file', name: 'r.pdf', size: 9 }, { kind: 'file' }] }))]);
  assert.deepEqual(S.rows(s)[0].files, [{ kind: 'image', ref, mime: 'image/png' }, { kind: 'file', name: 'r.pdf', size: 9 }]);
});
test('my attachments show until the prompt event replaces them', () => {
  let s = feed([hello()]);
  const files = [{ id: '0123456789abcdef', name: 'a.png', kind: 'image', size: 8, mime: 'image/png' }];
  S.addMine(s, 'c1', '', files);
  assert.deepEqual(S.rows(s).map(r => [r.text, r.status, r.files]), [['', 'sending', files]]);
  s = S.apply(s, ev(1, prompt('u1', '', { cid: 'c1', files: [{ kind: 'image', ref: 'ab'.repeat(32), mime: 'image/png' }] })));
  assert.deepEqual(S.rows(s).map(r => [r.status, r.files[0].ref]), [['sent', 'ab'.repeat(32)]]);
});

test('rows carry time, id and source; days are separated; thinking is its own row', () => {
  const s = feed([hello(), ev(1, prompt('u1', 'hi', { ts: '2026-11-12T12:00:00Z' })),
    ev(2, { type: 'assistant', uuid: 'k1', ts: '2026-11-12T12:00:05Z', message: { id: 'm1', role: 'assistant', content: [{ type: 'thinking', thinking: 'Plan it.' }] } }),
    ev(3, { ...say('k2', 'm1', 'hello'), ts: '2026-11-12T12:00:06Z' }), ev(4, prompt('u2', 'again', { ts: '2026-11-13T12:00:00Z', src: 'steer' }))]);
  assert.deepEqual(S.rows(s).map(r => r.kind), ['user', 'thinking', 'text', 'day', 'user']);
  const [u1, th, , day, u2] = S.rows(s);
  assert.deepEqual([u1.uuid, u1.src, u1.ts, th.text, day.ts, u2.src], ['u1', 'typed', '2026-11-12T12:00:00Z', 'Plan it.', '2026-11-13T12:00:00Z', 'steer']);
});
test('the checklist is the latest todo event; a staged revert is a row', () => {
  const todo = items => ({ type: 'cdash', subtype: 'todo', items });
  const s = feed([hello(), ev(1, todo([{ text: 'a', status: 'pending' }])), ev(2, todo([{ text: 'a', status: 'completed' }, { text: 'b', status: 'in_progress' }])),
    ev(3, { type: 'cdash', subtype: 'staged', messages: 2 })]);
  assert.deepEqual(S.todo(s), { done: 1, total: 2, items: [{ text: 'a', status: 'completed' }, { text: 'b', status: 'in_progress' }] });
  assert.equal(S.todo(feed([hello()])), null);
  assert.deepEqual(S.rows(s).map(r => [r.kind, r.count]), [['staged', 2]], 'todo events are not rows');
});
test('the hub\'s state todo wins and outlives the backlog', () => {
  const items = [{ text: 'a', status: 'completed' }, { text: 'b', status: 'pending' }];
  const st = todo => ({ t: 'state', working: false, waiting: false, ended: false, held: [], todo });
  let s = feed([hello(), st(items)]);
  assert.deepEqual(S.todo(s), { done: 1, total: 2, items }, 'no todo event in the rows');
  s = S.apply(s, ev(1, { type: 'cdash', subtype: 'todo', items: [{ text: 'old', status: 'pending' }] }));
  assert.equal(S.todo(s).items[0].text, 'a', 'state beats an event');
  s = S.apply(s, st(null));
  assert.equal(S.todo(s).items[0].text, 'old', 'no state todo: the latest event');
});
test('a queued row with no later prompt is hidden once the session is idle', () => {
  let s = feed([hello(), WORKING, ev(1, { type: 'cdash', subtype: 'queued', text: 'lost' })]);
  assert.equal(S.rows(s).length, 1);
  s = S.apply(s, { ...WORKING, working: false });
  assert.deepEqual(S.rows(s), []);
});
test('edit diffs and their counts come from each tool\'s own record', () => {
  assert.deepEqual(S.lineDiff('a\nb\nc', 'a\nB\nc'), [{ t: ' ', s: 'a' }, { t: '-', s: 'b' }, { t: '+', s: 'B' }, { t: ' ', s: 'c' }]);
  const n = d => [d.add, d.del];
  assert.deepEqual(n(S.editDiff({ name: 'Edit', input: { file_path: '/p/x.js', old_string: 'a\nb\nc', new_string: 'a\nB\nc' } })), [1, 1]);
  assert.deepEqual(n(S.editDiff({ name: 'MultiEdit', input: { file_path: '/p/x.js', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd\ne' }] } })), [3, 2]);
  assert.deepEqual(n(S.editDiff({ name: 'Write', input: { file_path: '/p/n.txt', content: 'x\ny' } })), [2, 0]);
  const codex = S.editDiff({ name: 'Edit', input: { changes: [{ path: 'a.rs', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-old\n+new\n' }, { path: 'b.rs', kind: { type: 'add' }, diff: 'one\ntwo\n' }] } });
  assert.deepEqual([...n(codex), codex.files.length], [3, 1, 2]);
  assert.deepEqual(codex.files.map(n), [[1, 1], [2, 0]], 'each file carries its own counts');
  assert.deepEqual(n(S.editDiff({ name: 'edit', input: { path: 'a.ts' }, diff: [{ file: 'a.ts', additions: 1, deletions: 1, patch: '--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-x\n+y\n' }] })), [1, 1]);
  assert.equal(S.editDiff({ name: 'Read', input: { file_path: '/p/x' } }), null);
  const rows = S.rows(feed([hello(), ev(1, use('a', 't1', 'Edit', { file_path: '/p/x.js', old_string: 'a\nb', new_string: 'a\nB' })), ev(2, done('b', 't1', 'ok'))]));
  assert.equal(rows[0].label, 'Edited x.js +1 \u22121');
});
test('an OpenCode tool result\'s diff lands on its call', () => {
  const diff = [{ file: 'a.ts', additions: 1, deletions: 0, patch: '+z\n' }];
  const r = { type: 'user', uuid: 'b', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok', diff }] } };
  const rows = S.rows(feed([hello(), ev(1, use('a', 't1', 'edit', { path: 'a.ts' })), ev(2, r)]));
  assert.deepEqual(rows[0].calls[0].diff, diff);
});
test('rewind is offered on idle prompts backed by an event that did not steer; state carries usage and tasks', () => {
  const idle = { working: false, waiting: false, ended: false, unreadable: false };
  assert.equal(S.canRewind(idle, { kind: 'user', uuid: 'u1', src: 'typed' }), true);
  assert.equal(S.canRewind(idle, { kind: 'user', uuid: 'u1' }), true, 'Codex and OpenCode prompts have no src');
  for (const [st, row] of [[{ ...idle, working: true }, { kind: 'user', uuid: 'u1' }], [idle, { kind: 'user', uuid: 'u1', src: 'steer' }],
    [idle, { kind: 'user', cid: 'c1' }], [idle, { kind: 'text', uuid: 'k1' }]]) assert.equal(S.canRewind(st, row), false);
  const s = feed([hello(), { t: 'state', working: false, waiting: false, ended: false, held: [], usage: { cwd: '/w' }, tasks: [{ id: 'b1' }] }]);
  assert.deepEqual([s.usage, s.tasks], [{ cwd: '/w' }, [{ id: 'b1' }]]);
});
test('a turn waiting on a permission keeps its queued row; only an idle session hides it', () => {
  const st = (working, waiting) => ({ t: 'state', working, waiting, ended: false, held: [] });
  let s = feed([hello(), st(false, true), ev(1, { type: 'cdash', subtype: 'queued', text: 'later' })]);
  assert.equal(S.rows(s).length, 1);
  s = S.apply(s, st(false, false));
  assert.equal(S.rows(s).length, 0);
});
test('editDiff is computed once per input', () => {
  const input = { file_path: '/p/x.js', old_string: 'a\nb', new_string: 'a\nB' };
  assert.equal(S.editDiff({ name: 'Edit', input }), S.editDiff({ name: 'Edit', input }));
  const diff = [{ file: 'a', patch: '@@ -1 +1 @@\n-x\n+y\n' }];
  assert.equal(S.editDiff({ name: 'edit', input: {}, diff }), S.editDiff({ name: 'edit', input: {}, diff }));
});
test('patch headers are skipped only before the first hunk; a cut patch keeps its counts', () => {
  const d = S.editDiff({ name: 'edit', input: {}, diff: [{ file: 'a', patch: '--- a\n+++ a\n@@ -1,2 +1 @@\n--- comment\n+x\n' }, { file: 'big', additions: 9, deletions: 4 }] });
  assert.deepEqual([d.add, d.del, d.files.length], [10, 5, 2]);
  assert.deepEqual(d.files.map(f => [f.add, f.del]), [[1, 1], [9, 4]]);
});
test("OpenCode's real patch header (Index:, ====, unprefixed ---/+++) is not shown as lines", () => {
  const patch = 'Index: a.txt\n===================================================================\n--- a.txt\n+++ a.txt\n@@ -1,1 +1,2 @@\n one\n+two\n';
  const d = S.editDiff({ name: 'edit', input: {}, diff: [{ file: 'a.txt', patch }] });
  assert.deepEqual(d.files[0].lines, [{ t: ' ', s: 'one' }, { t: '+', s: 'two' }]);
  const codex = S.editDiff({ name: 'Edit', input: { changes: [{ path: 'a.txt', kind: { type: 'update' }, diff: '@@ -1 +1,2 @@\n one\n+two\n' }] } });
  assert.deepEqual(codex.files[0].lines, [{ t: ' ', s: 'one' }, { t: '+', s: 'two' }], "Codex's bare hunk");
});
test('rewind waits while one of my messages is still sending', () => {
  const idle = { working: false, waiting: false, ended: false, unreadable: false, mine: [{ status: 'sending' }] };
  assert.equal(S.canRewind(idle, { kind: 'user', uuid: 'u1' }), false);
  assert.equal(S.canRewind({ ...idle, mine: [{ status: 'sent' }] }, { kind: 'user', uuid: 'u1' }), true);
});

test('a chat knows when the latest messages it was promised are in', () => {
  const s = feed([hello({ first: 51, head: 52 })]);
  assert.deepEqual([s.more, s.head, s.due], [true, 0, 52]);
  S.apply(s, ev(51, prompt('u1', 'hi')));
  S.apply(s, ev(52, say('k1', 'm1', 'yo')));
  assert.equal(s.head, s.due);
  S.apply(s, { t: 'page', events: [{ seq: 50, ev: prompt('u0', 'before') }], more: true });
  assert.deepEqual(S.rows(s).map(r => r.text), ['before', 'hi', 'yo'], 'older ones go on top');
  S.apply(s, hello({ epoch: 'e2', first: 11, head: 40 }));
  assert.deepEqual([s.head, s.due], [0, 40], 'a rewound chat starts over');
});

/* ---------- Subagents ---------- */
const at = min => `2026-12-30T10:0${min}:00Z`;
const starts = (id, description, ts) => ({ ...use('c' + id, id, 'Agent', { description, prompt: 'Count.' }), ts });
const agent = (state, id, ts, more) => ({ type: 'cdash', subtype: 'agent', state, agent: id, ts, ...more });
const AGENTS = { ...WORKING, agents: true, tasks: [], waits: [] }, REST = { ...AGENTS, working: false };
const task = (id, title, started) => ({ id, kind: 'agent', title, started });
const lines = s => S.rows(s).map(r => [r.kind, r.label, r.agent, r.running, r.started, r.ended]);
// Alpha runs in the background from 10:01 on.
const ALPHA = [hello(), ev(1, starts('t1', 'Alpha loop', at(0))), ev(2, done('r1', 't1', 'launched')), ev(3, agent('started', 'a1', at(1), { call: 't1', title: 'Alpha loop' }))];

test('every subagent has a line of its own, with its title, time and state', () => {
  const s = feed([...ALPHA, ev(4, starts('t2', 'Beta check', at(2))), ev(5, starts('t3', 'Gamma', at(3))),
    { ...AGENTS, tasks: [task('a1', 'Alpha loop', at(1)), { id: 'b1', kind: 'shell', title: 'npm test', started: at(1) }], waits: [{ id: 'a2', call: 't2', title: 'Beta check', started: at(2) }] }]);
  assert.deepEqual(lines(s), [
    ['agent', 'Agent: Alpha loop', 'a1', true, at(1), null],
    ['agent', 'Agent: Beta check', 'a2', true, at(2), null],
    ['agent', 'Agent: Gamma', null, true, at(3), null],
  ], 'in the background, waited for, and one that nobody has named yet');
  assert.deepEqual(S.rows(s)[0].calls.map(c => c.input.prompt), ['Count.'], 'its details are there');
  // OpenCode lists one that is waited for among those that run as well.
  S.apply(s, { ...AGENTS, tasks: [task('a3', 'Gamma', at(5))], waits: [{ id: 'a3', call: 't3', title: 'Gamma', started: at(3) }] });
  assert.deepEqual(lines(s)[2], ['agent', 'Agent: Gamma', 'a3', true, at(3), null], 'since its call');
  // A call ID can come again. The one that waits is the last of them.
  const twice = feed([hello(), ev(1, starts('t1', 'Alpha', at(0))), ev(2, done('r1', 't1', 'failed')), ev(3, starts('t1', 'Beta', at(2))), { ...AGENTS, waits: [{ id: 'a2', call: 't1', title: 'Beta', started: at(2) }] }]);
  assert.deepEqual(lines(twice).map(l => l.slice(1, 4)), [['Agent: Alpha', null, false], ['Agent: Beta', 'a2', true]]);
  assert.equal(lines(feed([hello(), ev(1, starts('t1', undefined, at(0))), AGENTS]))[0][1], 'Agent', 'nobody has named it');
  assert.equal(lines(feed([hello(), ev(1, starts('t1', undefined, at(0))), ev(2, agent('started', 'a1', at(1), { call: 't1', title: 'Scout' })), AGENTS]))[0][1], 'Agent: Scout', 'its own event has');
});
test('a finished one keeps its line and how long it ran', () => {
  const s = feed([...ALPHA, { ...AGENTS, tasks: [task('a1', 'Alpha loop', at(1))] }]);
  assert.equal(S.rows(s)[0].running, true);
  S.apply(s, AGENTS);
  assert.deepEqual(lines(s), [['agent', 'Agent: Alpha loop', 'a1', false, at(1), null]], 'the state alone changes the line');
  S.apply(s, ev(4, agent('ended', 'a1', at(4))));
  assert.deepEqual(lines(s), [['agent', 'Agent: Alpha loop', 'a1', false, at(1), at(4)]]);
  // One that the session waited for: both events come with its result.
  const f = feed([hello(), ev(1, starts('t1', 'Alpha loop', at(0))), ev(2, done('r1', 't1', 'counted')), ev(3, agent('started', 'a1', at(0), { call: 't1', title: 'Alpha loop' })), ev(4, agent('ended', 'a1', at(2))), AGENTS]);
  assert.deepEqual(lines(f), [['agent', 'Agent: Alpha loop', 'a1', false, at(0), at(2)]]);
});
test('one that was started again runs again on the same line', () => {
  const s = feed([...ALPHA, ev(4, agent('ended', 'a1', at(4))), ev(5, agent('told', 'a1', at(6))), ev(6, agent('started', 'a1', at(6), { title: 'Go on, please' })), { ...AGENTS, tasks: [task('a1', 'Alpha loop', at(6))] }]);
  assert.deepEqual(lines(s), [['agent', 'Agent: Alpha loop', 'a1', true, at(6), null]], 'under its own title');
  S.apply(s, ev(7, agent('ended', 'a1', at(8))));
  S.apply(s, AGENTS);
  assert.deepEqual(lines(s), [['agent', 'Agent: Alpha loop', 'a1', false, at(6), at(8)]], 'the time of the last run');
});
test('one whose end is not in the record is finished and has no time', () => {
  assert.deepEqual(lines(feed([...ALPHA, AGENTS])), [['agent', 'Agent: Alpha loop', 'a1', false, at(1), null]]);
  const open = [hello(), ev(1, starts('t1', 'Alpha loop', at(0)))], still = s => S.rows(s)[0].running;
  assert.equal(still(feed([...open, REST])), false, 'its call has no result, and the chat rests');
  assert.equal(still(feed([...open, { ...REST, waiting: true }])), true, 'it asks for a permission');
  const s = feed([...open, AGENTS]);
  assert.equal(still(s), true);
  assert.equal(still(S.apply(s, REST)), false, 'nothing but `working` has changed');
  assert.equal(still(feed([...open, ev(2, { type: 'result', subtype: 'interrupted' }), AGENTS])), false, 'stopped, and another turn runs');
  assert.equal(still(feed([...open, ev(2, agent('started', 'a1', at(1), { call: 't1' })), ev(3, agent('ended', 'a1', at(2))), AGENTS])), false, 'its end says more than a result that is missing');
});
test('without `agents` the lines stay as they were', () => {
  const s = feed([hello(), ev(1, starts('t1', 'Alpha loop', at(0))), ev(2, starts('t2', 'Beta check', at(1))), { ...WORKING, tasks: [task('a1', 'Alpha loop', at(0))] }]);
  assert.deepEqual(S.rows(s).map(r => [r.kind, r.label, r.running]), [['tools', 'Agent ×2', true]]);
  S.apply(s, AGENTS);
  assert.deepEqual(S.rows(s).map(r => r.label), ['Agent: Alpha loop', 'Agent: Beta check'], 'the state can come after the events');
});
test('an event for a call further up than what is loaded changes nothing and throws nothing', () => {
  const s = feed([hello({ first: 11 }), ev(11, prompt('u1', 'hi')), ev(12, agent('ended', 'a1', at(3))), ev(13, agent('started', 'a2', at(4), { call: 't9', title: 'Beta' })), ev(14, agent('started', 'a1', at(5), { title: 'Alpha loop' })),
    { ...AGENTS, tasks: [task('a1', 'Alpha loop', at(5))] }]);
  assert.deepEqual(S.rows(s).map(r => r.kind), ['user']);
  S.apply(s, { t: 'page', events: [{ seq: 1, ev: starts('t1', 'Alpha loop', at(0)) }, { seq: 2, ev: agent('started', 'a1', at(1), { call: 't1', title: 'Alpha loop' }) }], more: false });
  assert.deepEqual(lines(s)[0], ['agent', 'Agent: Alpha loop', 'a1', true, at(5), null], 'and counts once its line is there');
});
test('a line is drawn anew when it shows something else, and only then', () => {
  const s = feed([...ALPHA, { ...AGENTS, tasks: [task('a1', 'Alpha loop', at(1))] }]), rows = S.rows(s), sigs = [rows[0].sig];
  S.apply(s, { ...AGENTS, tasks: [task('a1', 'Alpha loop', at(1))], usage: { cost: 1 } });
  assert.equal(S.rows(s), rows, 'the same list');
  S.apply(s, AGENTS); sigs.push(S.rows(s)[0].sig);
  S.apply(s, ev(4, agent('ended', 'a1', at(4)))); sigs.push(S.rows(s)[0].sig);
  assert.equal(new Set(sigs).size, 3, sigs.join('  '));
  const unnamed = feed([hello(), ev(1, starts('t1', 'Alpha loop', at(0))), AGENTS]), before = S.rows(unnamed)[0].sig;
  S.apply(unnamed, { ...AGENTS, waits: [{ id: 'a1', call: 't1', title: 'Alpha loop', started: at(0) }] });
  const stopped = feed([hello(), ev(1, starts('t1', 'Alpha loop', at(0))), ev(2, done('r1', 't1', 'no')), { ...AGENTS, waits: [{ id: 'a1', call: 't1', stopped: true }] }]);
  assert.deepEqual(S.rows(stopped).filter(r => r.kind === 'agent').map(r => [r.agent, r.running]), [['a1', false]], 'it opens, and does not run');
  assert.notEqual(S.rows(unnamed)[0].sig, before, 'it can be opened now');
});

/* ---------- A subagent's own chat ---------- */
const sub = (more, mail = []) => ({ ...AGENTS, working: more?.running ?? true, sub: { title: 'Alpha loop', running: true, to: 'agent', asking: false, ...more, mail } });
const letter = (cid, text, status, error) => ({ cid, text, status, ...(error && { error }) });
const own = s => S.rows(s).filter(r => r.kind === 'user').map(r => [r.text, r.cid ? r.status : 'shown', ...(r.error ? [r.error] : [])]);

test('what others tell a subagent is a box with its sender, what the user wrote is a bubble', () => {
  const s = feed([hello(), ev(1, prompt('u1', 'Count to 9.', { src: 'task' })), ev(2, prompt('u2', 'Faster.', { src: 'main' })), ev(3, prompt('u3', 'Mine is done.', { src: 'agent' })), ev(4, prompt('u4', 'Say 5 twice.', { src: 'steer' })), ev(5, prompt('u5', 'And 6.', { src: 'passed' })), sub()]);
  assert.deepEqual(S.rows(s).map(r => [r.kind, r.head, r.text]), [
    ['box', 'Task from the main session', 'Count to 9.'], ['box', 'From the main session', 'Faster.'], ['box', 'From another agent', 'Mine is done.'],
    ['user', undefined, 'Say 5 twice.'], ['user', undefined, 'And 6.'],
  ]);
  const inner = [hello(), ev(1, prompt('u1', 'Count to 9.', { src: 'task' })), sub()].reduce(S.apply, Object.assign(S.initial(), { nested: true }));
  assert.equal(S.rows(inner)[0].head, 'Task from another agent', 'a subagent of a subagent');
  const rest = S.apply(s, sub({ running: false }));
  assert.ok(S.rows(rest).every(r => !S.canRewind(rest, r)), 'and none can be rewound');
});
test('a finished subagent’s last call without a result does not spin', () => {
  const s = feed([hello(), ev(1, use('k1', 't1', 'Bash', { command: 'sleep 9' })), sub()]), last = () => { const r = S.rows(s)[0]; return [r.label, r.running]; };
  assert.deepEqual(last(), ['Running `sleep 9`', true]);
  S.apply(s, sub({ running: false }));
  assert.deepEqual(last(), ['Ran `sleep 9`', false]);
});
test('`mail` says what became of a message, until an event shows it', () => {
  const s = feed([hello(), sub()]);
  S.addMine(s, 'c1', 'go on');
  assert.deepEqual(own(s), [['go on', 'sending']]);
  S.apply(s, sub({}, []));
  assert.deepEqual(own(s), [['go on', 'sending']], 'a state from before it got there');
  S.apply(s, { t: 'ack', cid: 'c1', status: 'sent' });
  S.apply(s, sub({}, []));
  assert.deepEqual(own(s), [['go on', 'sent']], 'the same after the answer');
  S.apply(s, sub({}, [letter('c1', 'go on', 'sent')]));
  S.apply(s, ev(1, prompt('u1', 'go on', { src: 'steer', cid: 'c1' })));
  S.apply(s, sub());
  assert.deepEqual(own(s), [['go on', 'shown']]);
});
test('the answer "sent" to one that is passed on does not say that the agent has it', () => {
  const s = feed([hello(), sub({ to: 'main' })]);
  S.addMine(s, 'c1', 'go on');
  S.apply(s, { t: 'ack', cid: 'c1', status: 'sent' });
  assert.deepEqual(own(s), [['go on', 'passing']]);
  S.apply(s, sub({ to: 'main' }, [letter('c1', 'go on', 'passed')]));
  S.apply(s, { t: 'ack', cid: 'c1', status: 'sent' });
  assert.deepEqual(own(s), [['go on', 'passed']], 'an answer that comes late, by the socket before, says less than `mail`');
});
test('messages the page does not know of are added from `mail`, once and in order', () => {
  const s = feed([hello(), sub({}, [letter('c1', 'one', 'sent'), letter('c2', 'two', 'refused', 'The agent stopped before reading it')])]);
  const both = [['one', 'sent'], ['two', 'refused', 'The agent stopped before reading it']];
  assert.deepEqual(own(s), both);
  S.apply(s, hello({ reset: false }));
  S.apply(s, sub({}, [letter('c1', 'one', 'sent'), letter('c2', 'two', 'refused', 'The agent stopped before reading it')]));
  assert.deepEqual(own(s), both);
  const rows = S.rows(s);
  S.apply(s, sub({}, [letter('c1', 'one', 'sent'), letter('c2', 'two', 'refused', 'The agent stopped before reading it')]));
  assert.equal(S.rows(s), rows, 'the same again draws nothing');
});
test('one that was dealt with on another device goes; one refused at once was never in `mail` and stays', () => {
  const s = feed([hello(), sub({}, [letter('c1', 'one', 'refused', 'no')])]);
  S.addMine(s, 'c2', 'two');
  S.apply(s, { t: 'ack', cid: 'c2', status: 'refused', error: 'answer in Terminal first' });
  S.apply(s, sub());
  assert.deepEqual(own(s), [['two', 'refused', 'answer in Terminal first']]);
});
test('one that was dropped here does not come back with a state that was on its way', () => {
  const s = feed([hello(), sub({}, [letter('c1', 'one', 'refused', 'no')])]);
  S.dropMine(s, 'c1');
  S.apply(s, sub({}, [letter('c1', 'one', 'refused', 'no')]));
  assert.deepEqual(own(s), [], 'or a second tap on Send again would send it twice');
  S.apply(s, sub({}, [letter('c1', 'one', 'sent')]));
  assert.deepEqual(own(s), [['one', 'sent']], 'one that was not confirmed and has got there after all: it is not to be written again');
});
test('a new connection casts doubt only on what the agent never answered', () => {
  const s = feed([hello(), sub()]);
  for (const [cid, text] of [['c1', 'one'], ['c2', 'two'], ['c3', 'three']]) S.addMine(s, cid, text);
  S.apply(s, { t: 'ack', cid: 'c1', status: 'sent' });
  S.doubt(s);
  S.apply(s, sub({}, [letter('c2', 'two', 'passing')]));
  S.giveUp(s);
  assert.deepEqual(own(s), [['one', 'sent'], ['two', 'passing'], ['three', 'unconfirmed']]);
  S.apply(s, sub({}, [letter('c2', 'two', 'passing'), letter('c3', 'three', 'sent')]));
  assert.deepEqual(own(s).at(-1), ['three', 'sent'], 'it had got there after all');
});
test('`mail` decides in a new epoch too: what it lists no more was read or dealt with while the page slept', () => {
  const s = feed([hello({ epoch: 'agent--1hub1' }), sub({}, [letter('c1', 'one', 'refused', 'no'), letter('c2', 'two', 'sent'), letter('c3', 'three', 'sent')])]);
  S.apply(s, hello({ epoch: 'agent--1hub2', first: 40, head: 40 }));
  S.apply(s, ev(40, prompt('u40', 'something later', { src: 'steer' })));
  S.apply(s, sub({}, [letter('c3', 'three', 'sent')]));
  assert.deepEqual(own(s), [['something later', 'shown'], ['three', 'sent']]);
});
test('an agent that restarted knows of no message: refused ones stay, and the others are not confirmed until their text shows', () => {
  const s = feed([hello({ epoch: 'agent--1hub1' }), sub({}, [letter('c1', 'one', 'refused', 'no'), letter('c2', 'two', 'passing'), letter('c3', 'three', 'sent')])]);
  S.apply(s, hello({ epoch: 'agent--2hub1' }));
  S.apply(s, ev(1, prompt('u1', 'three', { src: 'steer' })));
  S.apply(s, sub());
  assert.deepEqual(own(s), [['three', 'shown'], ['one', 'refused', 'no'], ['two', 'unconfirmed']]);
  // Sent again on another device before that, it is in the history and is not offered a second time.
  S.apply(s, hello({ epoch: 'agent--3hub1' }));
  S.apply(s, ev(1, prompt('u2', 'one', { src: 'steer' })));
  S.apply(s, sub());
  assert.deepEqual(own(s), [['one', 'shown'], ['two', 'unconfirmed']]);
});
test('one that the agent never answered is not confirmed in a new epoch either, until its text shows', () => {
  const s = feed([hello(), sub()]);
  S.addMine(s, 'c1', 'one');
  S.doubt(s);
  S.apply(s, hello({ epoch: 'e2' }));
  S.apply(s, ev(1, prompt('u1', 'one', { src: 'main' })));
  S.apply(s, sub());
  S.giveUp(s);
  assert.deepEqual(own(s), [['one', 'unconfirmed']], 'the main session said the same');
  S.apply(s, ev(2, prompt('u2', 'one', { src: 'steer' })));
  assert.deepEqual(own(s), [['one', 'shown']]);
});
test('one that is refused at once is there once, whether `mail` or the answer says it first', () => {
  const answer = { t: 'ack', cid: 'c1', status: 'refused', error: 'no' }, state = sub({}, [letter('c1', 'one', 'refused', 'no')]);
  for (const frames of [[answer, state], [state, answer]]) {
    const s = feed([hello(), sub()]);
    S.addMine(s, 'c1', 'one');
    for (const f of frames) S.apply(s, f);
    assert.deepEqual(own(s), [['one', 'refused', 'no']]);
  }
});
test('an older message with the same words does not stand for one that waits', () => {
  const s = feed([hello({ first: 5, head: 0 }), sub({}, [letter('c1', 'go on', 'sent')])]);
  S.apply(s, { t: 'page', events: [{ seq: 2, ev: prompt('u0', 'go on', { src: 'steer' }) }], more: false });
  assert.deepEqual(own(s), [['go on', 'shown'], ['go on', 'sent']]);
});
