import test from 'node:test';
import assert from 'node:assert/strict';
await import('../public/chat/md.js');
await import('../public/chat/cards.js');
await import('../public/chat/sheets.js');
const C = globalThis.cdashSheets;

test('diff lines get classes by how they start', () => {
  assert.deepEqual(C.diffLines('diff --git a/x b/x\nindex 1..2\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n c\n\\ No newline at end of file'),
    [['meta', 'diff --git a/x b/x'], ['meta', 'index 1..2'], ['meta', '--- a/x'], ['meta', '+++ b/x'], ['hunk', '@@ -1 +1 @@'], ['del', '-a'], ['add', '+b'], ['ctx', ' c'], ['ctx', '\\ No newline at end of file']]);
});
test('inside a hunk, removed and added lines that look like headers stay lines', () => {
  assert.deepEqual(C.diffLines('--- a/x\n+++ b/x\n@@ -1 +1 @@\n--- old\n+++ new\n'),
    [['meta', '--- a/x'], ['meta', '+++ b/x'], ['hunk', '@@ -1 +1 @@'], ['del', '--- old'], ['add', '+++ new']]);
  assert.deepEqual(C.diffLines(''), []);
  assert.deepEqual(C.diffLines(null), []);
});
test('elapsed time reads as seconds, minutes or hours', () => {
  const at = s => Date.parse('2026-11-13T10:00:00Z') + s * 1000;
  assert.deepEqual([45, 185, 3720].map(s => C.elapsed('2026-11-13T10:00:00Z', at(s))), ['45s', '3m 05s', '1h 02m']);
  assert.equal(C.elapsed(Date.parse('2026-11-13T10:00:00Z'), at(7)), '7s', 'milliseconds work too');
  assert.equal(C.elapsed('2026-11-13T10:00:00Z', at(-5)), '0s', 'a clock behind the start');
});
test('a missing or odd start reads as nothing and never throws', () => {
  for (const s of [undefined, null, '', 'nope', {}, [], NaN, true, '1789000000000'])
    assert.equal(C.elapsed(s, Date.now()), '', String(s));
});
test('a Claude side question over 100,000 context tokens asks first', () => {
  assert.equal(C.asideConfirm({ tool: 'claude', usage: { context: { used: 120000 } } }), 120000);
  for (const s of [{ tool: 'claude', usage: { context: { used: 100000 } } }, { tool: 'codex', usage: { context: { used: 500000 } } }, { tool: 'codex', usage: null }])
    assert.equal(C.asideConfirm(s), 0);
});
test('a Claude side question of unknown size asks first too', () => {
  for (const s of [{ tool: 'claude', usage: null }, { tool: 'claude', usage: { context: null } }, { tool: 'claude' }])
    assert.equal(C.asideConfirm(s), -1);
});
test('/btw becomes a side question', () => {
  assert.deepEqual(['/btw what changed?', '/btw', '/btwx', 'hi /btw x'].map(C.btw), ['what changed?', '', null, null]);
});

// Just enough DOM for the sheet: nodes keep their children, text and markup.
function fakeDom() {
  const node = tag => ({
    tag, kids: [], dataset: {}, className: '', value: '', disabled: false, hidden: false, html: '', own: '',
    set textContent(v) { this.own = String(v); this.kids = []; this.html = ''; },
    get textContent() { return this.own + this.kids.map(k => k.textContent).join(''); },
    set innerHTML(v) { this.html = v; this.kids = []; this.own = ''; },
    get innerHTML() { return this.html; },
    append(...xs) { this.kids.push(...xs.map(x => typeof x === 'string' ? { textContent: x, kids: [] } : x)); },
    setAttribute() {}, focus() {},
    addEventListener(t, f) { this['on' + t] = f; },
    showModal() { this.open = true; },
    close() { if (!this.open) return; this.open = false; this.onclose?.(); },
  });
  const ids = { '#chat-sheet': node('dialog'), '#chat-sheet-title': node('span'), '#chat-sheet-body': node('div'), '#chat-running': node('button'), '#chat-settings': node('dialog'), '#chat-set-usage': node('div') };
  globalThis.document = { querySelector: s => ids[s] ?? null, createElement: node };
  const frames = [];
  globalThis.requestAnimationFrame = fn => frames.push(fn);
  const all = n => [n, ...(n.kids || []).flatMap(all)];
  return {
    frames, flush: () => { for (const fn of frames.splice(0)) fn(); },
    sheet: ids['#chat-sheet'], body: ids['#chat-sheet-body'], running: ids['#chat-running'], settings: ids['#chat-settings'], usage: ids['#chat-set-usage'],
    find: pred => all(ids['#chat-sheet-body']).find(pred),
    button: text => all(ids['#chat-sheet-body']).find(n => n.tag === 'button' && n.textContent === text),
  };
}
const chat = (state, opts = {}) => {
  const sent = [];
  return { sent, c: { state: { tool: 'codex', usage: null, tasks: [], working: false, ...state }, send: f => (sent.push(f), true), opts: { name: 's', showSheet: () => document.querySelector('#chat-sheet').showModal(), ...opts } } };
};

test('a side answer appends its chunks in order, and closing it mid-answer cancels it', () => {
  const dom = fakeDom();
  const { c, sent } = chat({});
  C.openAside(c, 'what changed?');
  assert.equal(sent.length, 1);
  const { id } = sent[0];
  assert.deepEqual(sent[0], { t: 'aside', id, text: 'what changed?' });
  C.onFrame(c, { t: 'aside', id, text: '**a', done: false });
  C.onFrame(c, { t: 'aside', id: 'other', text: 'x', done: false });
  C.onFrame(c, { t: 'state' });
  C.onFrame(c, { t: 'aside', id, text: 'b**', done: false });
  const answer = dom.find(n => n.className.includes('chat-aside-answer'));
  assert.equal(answer.innerHTML, '', 'chunks wait for the next frame');
  assert.equal(dom.frames.length, 1, 'one render per frame, however many chunks');
  dom.flush();
  assert.equal(answer.innerHTML, globalThis.cdashMd.render('**ab**'));
  dom.sheet.close();
  assert.deepEqual(sent[1], { t: 'aside_cancel', id });
});

test('a finished side answer is not cancelled; an error shows as text; Ask another clears the sheet', () => {
  const dom = fakeDom();
  const { c, sent } = chat({});
  C.openAside(c, 'q');
  const { id } = sent[0];
  C.onFrame(c, { t: 'aside', id, text: 'part', done: false });
  C.onFrame(c, { t: 'aside', id, text: '', done: true, error: '<b>side question failed</b>' });
  assert.equal(dom.find(n => n.className.includes('chat-aside-answer')).innerHTML, globalThis.cdashMd.render('part'), 'done renders at once');
  dom.flush();
  assert.ok(dom.body.textContent.includes('<b>side question failed</b>'));
  assert.ok(!dom.find(n => n.className.includes('chat-aside-answer')).innerHTML.includes('<b>side'));
  dom.button('Ask another').onclick();
  assert.equal(dom.find(n => n.tag === 'textarea').value, '');
  assert.ok(!dom.body.textContent.includes('side question failed'));
  dom.sheet.close();
  assert.equal(sent.length, 1, 'nothing to cancel');
});

test('a Claude side question of unknown size waits for Ask anyway', () => {
  const dom = fakeDom();
  const { c, sent } = chat({ tool: 'claude', usage: null });
  C.openAside(c, 'q');
  assert.equal(sent.length, 0);
  assert.match(dom.body.textContent, /not known/);
  dom.button('Ask anyway').onclick();
  assert.equal(sent[0].t, 'aside');
});

test('a big Claude side question names its size before asking', () => {
  const dom = fakeDom();
  const { c, sent } = chat({ tool: 'claude', usage: { context: { used: 120000 } } });
  C.openAside(c, 'q');
  assert.equal(sent.length, 0);
  assert.ok(dom.body.textContent.includes('This question re-reads about ' + (120000).toLocaleString() + ' tokens of the conversation. Ask anyway?'));
});

test('Changes shows the withheld reason, never "no changes"', async () => {
  const dom = fakeDom();
  const why = 'Changes are not shown: this repository has a clean filter.';
  const { c } = chat({}, { api: async () => ({ folder: '/w', repo: true, files: [], truncated: false, withheld: why }) });
  await C.openDiff(c);
  assert.ok(dom.body.textContent.includes(why));
  assert.ok(dom.body.textContent.includes('/w'));
  assert.doesNotMatch(dom.body.textContent, /no changes/i);
});

test('Changes says when the folder is not a repository, or clean', async () => {
  const dom = fakeDom();
  let answer = { folder: '/w', repo: false, files: [], truncated: false };
  const { c } = chat({}, { api: async () => answer });
  await C.openDiff(c);
  assert.match(dom.body.textContent, /Not a git repository\./);
  answer = { folder: '/w', repo: true, files: [], truncated: false };
  await C.openDiff(c);
  assert.match(dom.body.textContent, /No changes\./);
});

test('Changes lists each file with its counts, binary ones as binary', async () => {
  const dom = fakeDom();
  const { c } = chat({}, { api: async () => ({ folder: '/w', repo: true, truncated: true, files: [
    { path: 'a.txt', status: 'modified', additions: 2, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b\n' },
    { path: 'img.png', status: 'modified', additions: null, deletions: null, patch: null }] }) });
  await C.openDiff(c);
  const t = dom.body.textContent;
  assert.ok(t.includes('a.txt') && t.includes('+2') && t.includes('\u22121'), t);
  assert.ok(t.includes('img.png') && t.includes('binary'), t);
  assert.ok(t.includes('Over 2 MB of changes'), t);
});

test('an untracked file without counts is not called binary', async () => {
  const dom = fakeDom();
  const { c } = chat({}, { api: async () => ({ folder: '/w', repo: true, truncated: false, files: [
    { path: 'pipe', status: 'untracked', additions: null, deletions: null, patch: null }] }) });
  await C.openDiff(c);
  const t = dom.body.textContent;
  assert.ok(t.includes('pipe') && t.includes('no lines shown') && !t.includes('binary'), t);
});

test('Changes loads again when a turn ends while it is open', async () => {
  const dom = fakeDom();
  let calls = 0;
  const { c } = chat({ working: true }, { api: async () => ({ folder: '/w', repo: true, truncated: false, files: [{ path: 'v' + ++calls, status: 'modified', additions: 1, deletions: 0, patch: null }] }) });
  await C.openDiff(c);
  C.refresh(c);
  assert.equal(calls, 1, 'still working: no reload');
  c.state.working = false;
  C.refresh(c);
  await new Promise(r => setImmediate(r));
  assert.equal(calls, 2);
  assert.ok(dom.body.textContent.includes('v2'));
  C.refresh(c);
  assert.equal(calls, 2, 'once per turn end');
  dom.sheet.close();
  c.state.working = true; C.refresh(c); c.state.working = false; C.refresh(c);
  assert.equal(calls, 2, 'closed: no reload');
});

test('the running button counts tasks and hides at none', () => {
  const dom = fakeDom();
  const { c } = chat({ tasks: [{ id: '1', kind: 'shell', title: 'a' }, { id: '2', kind: 'agent', title: 'b' }] });
  C.refresh(c);
  assert.deepEqual([dom.running.hidden, dom.running.textContent], [false, '2 running']);
  c.state.tasks = [];
  C.refresh(c);
  assert.equal(dom.running.hidden, true);
});

test('a socket lost mid-answer ends the answer, and closing then sends no cancel', () => {
  const dom = fakeDom();
  const { c, sent } = chat({});
  C.openAside(c, 'q');
  C.onFrame(c, { t: 'aside', id: sent[0].id, text: 'half', done: false });
  C.lost(c);
  assert.ok(dom.body.textContent.includes('Connection lost. Ask again.'));
  dom.sheet.close();
  assert.equal(sent.length, 1);
});


const T0 = Date.parse('2026-12-30T10:00:00Z');
const TASKS = [{ id: 'a1', kind: 'agent', title: 'Alpha loop', started: '2026-12-30T10:00:00Z' }, { id: 'b1', kind: 'shell', title: 'sleep 60', started: '2026-12-30T10:03:00Z' }];
test('the dropdown lists agents to open and commands as plain rows, each with its time', () => {
  const opened = [], items = C.runningItems({ agents: true, tasks: TASKS }, T0 + 185000, id => opened.push(id));
  assert.deepEqual(items.map(({ run, ...rest }) => rest), [{ id: 'a1', label: 'Alpha loop', time: '3m 05s' }, { id: 'b1', note: 'sleep 60', time: '5s' }]);
  items[0].run();
  assert.deepEqual(opened, ['a1']);
  const plain = [{ id: 'a1', note: 'Alpha loop', time: '3m 05s' }, { id: 'b1', note: 'sleep 60', time: '5s' }];
  assert.deepEqual(C.runningItems({ agents: false, tasks: TASKS }, T0 + 185000, () => {}), plain, 'an agent too old for it');
  assert.deepEqual(C.runningItems({ agents: true, tasks: TASKS }, T0 + 185000, undefined), plain, 'nothing here opens them');
  assert.deepEqual(C.runningItems({ agents: true, tasks: [{ id: 'a2', kind: 'agent', title: '', started: null }, { id: 'b2', kind: 'shell' }] }, T0, () => {}).map(i => [i.label ?? i.note, i.time]), [['Agent', ''], ['Shell', '']]);
});
test('an empty list says "Nothing is running."', () => {
  assert.deepEqual(C.runningItems({ agents: true, tasks: [] }, T0, () => {}), [{ note: 'Nothing is running.' }]);
});
test('the open list stays live, and no other menu gets its rows', () => {
  const dom = fakeDom(), { c } = chat({ agents: true, tasks: TASKS }, { openAgent() {} }), updates = [];
  let closed;
  globalThis.cdashPopup = { open: (anchor, items, onclose) => { closed = onclose; return true; }, update: items => updates.push(items.map(i => (i.label ?? i.note) + ' ' + i.time)) };
  c.now = T0 + 185000;
  C.refresh(c);
  C.openRunning(c, dom.running);
  assert.deepEqual(updates, [], 'not open yet');
  c.now += 1000; C.refresh(c);
  assert.deepEqual(updates, [['Alpha loop 3m 06s', 'sleep 60 6s']]);
  c.state.tasks = []; C.refresh(c);
  assert.deepEqual([updates.length, dom.running.hidden, dom.running.textContent], [2, false, '0 running'], 'the number stays while its list is open');
  closed(); C.refresh(c);
  assert.deepEqual([updates.length, dom.running.hidden], [2, true]);
});

test('usage, in the open settings, reads context, session tokens and the tool\'s plan limits', () => {
  const dom = fakeDom();
  const { c } = chat({ tool: 'claude', usage: { model: 'claude-opus-5-5', context: { used: 50000, window: 200000 }, tokens: { input: 1, output: 2, cache_read: 3, cache_write: 4 }, cost: null } },
    { limits: () => ({ claude: [{ short: '5h', pct: 25, resetsAt: null }], codex: [{ short: 'Codex 5h', pct: 9 }] }) });
  dom.settings.showModal();
  C.refresh(c);
  const t = dom.usage.textContent;
  assert.ok(t.includes((50000).toLocaleString() + ' of ' + (200000).toLocaleString() + ' tokens (25%)'), t);
  assert.ok(t.includes('claude-opus-5-5'), t);
  assert.ok(t.includes('5h: 25% used'), t);
  assert.ok(!t.includes('Codex'), t);
  assert.ok(!t.includes('Cost'), t);
});

test('usage shows a dash for a missing count and a raw reset time it cannot read', () => {
  const dom = fakeDom();
  const { c } = chat({ tool: 'codex', usage: { context: { used: 5, window: null }, tokens: { input: 1 }, cost: null } },
    { limits: () => ({ codex: [{ short: 'Codex 5h', pct: 9, resetsAt: 'soon' }] }) });
  dom.settings.showModal();
  C.refresh(c);
  const t = dom.usage.textContent;
  assert.ok(t.includes('\u2014') && !t.includes('NaN'), t);
  assert.ok(t.includes('resets soon'), t);
});
