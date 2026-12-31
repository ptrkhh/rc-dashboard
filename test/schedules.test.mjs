// The Schedules dialog: the list, a schedule over it, and what its buttons ask of the agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = f => readFileSync(new URL(f, import.meta.url), 'utf8');
const html = read('../public/index.html'), app = read('../public/app.js');

// Just enough DOM: a tree, text, focus and buttons to press. What the script asks for by its id is there, in the dialog it belongs to.
// The focus goes only where index.html lets it: `can` says whether an element of its takes it.
const can = id => /^<(button|input)|tabindex=/.test(html.match(new RegExp(`<[^>]*\\bid="${id.slice(1)}"[^>]*>`))?.[0]);
let active = null, nodes = {}, now = 0, timers = [];
class El {
  constructor(tag) { Object.assign(this, { tag, children: [], attrs: {}, on: {}, style: {}, hidden: false, off: false, open: false, checked: false, offsetWidth: 90, own: '' }); }
  set innerHTML(_) { throw new Error('what the agent says goes in as text'); }
  get textContent() { return this.own + this.children.map(c => (typeof c === 'string' ? c : c.textContent)).join(''); }
  set textContent(text) { this.own = String(text); this.children = []; }
  classList = { add() {}, remove() {} };
  get disabled() { return this.off; }
  set disabled(off) { this.off = off; if (off && active === this) active = document.body; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  addEventListener(type, f) { this.on[type] = f; }
  append(...all) { for (const c of all) { if (c instanceof El) c.parent = this; this.children.push(c); } }
  replaceChildren(...all) { for (const c of this.children) if (c instanceof El) c.parent = null; this.children = []; this.append(...all); if (active && !active.isConnected) active = document.body; }
  contains(e) { return e === this || Boolean(e?.parent && this.contains(e.parent)); }
  get root() { return this.parent ? this.parent.root : this; }
  get isConnected() { return this.root === document.body || Object.values(nodes).includes(this.root); }
  get focusable() { return ['button', 'input'].includes(this.tag) || (this.tag.startsWith('#') && can(this.tag)); }
  focus() { if (this.focusable && this.isConnected && !this.disabled && !this.hidden && this.root.open) { const old = active; active = this; if (old !== this) old?.onblur?.(); } }
  showModal() { this.open = true; this.back = active; document.querySelector(`${this.tag}-close`).focus(); }
  close() { if (!this.open) return; this.open = false; active = document.body; this.back?.focus(); this.on.close?.(); }
  // As from a key or a script. A finger's or a mouse's has a `detail`, and what it is in hears of it first.
  click(detail = 0) {
    if (this.disabled || this.hidden) return undefined;
    this.focus();
    let go = true, stopped = false;
    const e = { detail, timeStamp: now, target: this, preventDefault() { go = false; }, stopImmediatePropagation() { stopped = true; } };
    this.root.on.click?.(e);
    if (stopped) return undefined;
    this.checked = !this.checked;
    const done = this.onclick?.(e);
    if (!go) this.checked = !this.checked;
    return go && this.attrs.role === 'switch' ? this.onchange() : done;
  }
  closest(id) { return this.tag === id ? this : this.parent?.closest(id) ?? null; }
  get all() { return this.children.filter(c => c instanceof El).flatMap(c => [c, ...c.all]); }
}
Object.assign(globalThis, {
  document: {
    body: new El('body'), get activeElement() { return active; }, addEventListener() {},
    createElement: tag => new El(tag), querySelector: s => nodes[s] ||= Object.assign(new El(s), { parent: nodes[/^#(schedules-|schedule-new)/.test(s) ? '#schedules' : /^#schedule-/.test(s) ? '#schedule' : ''] }), getElementById: id => new El(id),
  },
  addEventListener() {},
  setTimeout: (f, ms = 0) => { const t = { f, at: now + ms }; timers.push(t); return t; },
  clearTimeout: t => { timers = timers.filter(x => x !== t); },
});
performance.now = () => now;
// A request with a limit fails as api() does when that is over.
globalThis.AbortSignal = { timeout: ms => ({ over: new Promise(done => { setTimeout(() => done(new Error('The agent did not answer.')), ms); }) }) };
const never = new Promise(() => {});
const settled = () => new Promise(setImmediate);
const pass = async ms => { now += ms; for (const t of timers.filter(t => t.at <= now)) { timers = timers.filter(x => x !== t); t.f(); } await settled(); };

await import('../public/home/popup.js');
await import('../public/schedules.js');
const S = globalThis.cdashSchedules;

const RUNS = [
  { open: true, text: 'Running since 09:50' },
  { open: true, session: 'cdash-morning-2', sid: 'sid-2', text: 'Asked you, today at 07:00' },
  { open: false, text: 'Skipped, Wed 30 Dec at 07:00: computer or agent was off until 10:41' },
  { open: false, session: 'cdash-morning-0', text: 'Failed, Tue 29 Dec at 07:00: its message could not be sent' },
  { open: false, session: 'cdash-morning-1', sid: 'sid-1', text: 'Finished, Mon 28 Dec at 07:00' },
];
const schedule = (id, name, more) => ({
  id, name, on: true, dir: '/proj/morning', model: 'sonnet', instructions: `Do ${name}.`, when: 'Mon–Fri at 07:00, Jakarta time', late: 'Starts up to 3 hours late',
  next: 'Next run in 9 hours 23 minutes: tomorrow', last: 'Last run: finished, today at 07:00', going: false, runs: RUNS, ...more,
});
const answer = more => ({ schedules: [schedule('0a1b2c3d', 'Morning summary'), schedule('9a1b2c3d', 'Client data', { on: false, runs: [], last: 'No runs yet' })], broken: [], otherAgent: false, noLock: false, ...more });

/* The page. `routes` is what the agent answers: a value, an Error, or a promise of one. */
function page(list = answer()) {
  nodes = {}; timers = []; active = document.body;
  const routes = { '/api/schedules': list }, calls = [], done = [];
  Object.assign(S, {
    api: async (path, body, signal) => { calls.push(body === undefined ? path : [path.slice('/api/schedules/'.length), body]); const r = await Promise.race([routes[path], signal?.over ?? never]); if (r instanceof Error) throw r; return structuredClone(r); },
    show: key => { done.push(['show', key]); nodes[`#${key}`].showModal(); },
    ...Object.fromEntries(['onNew', 'openChat', 'resume', 'toast'].map(name => [name, (...args) => { done.push([name, ...args]); }])),
  });
  for (const id of ['#schedules', '#schedule']) nodes[id] = new El(id);
  const $ = s => document.querySelector(s), box = $('#schedules-list');
  const rows = () => box.children.map(row => row.all.filter(e => !e.all.length && e.textContent && !e.hidden).map(e => e.textContent));
  const button = (text, inside = box) => inside.all.find(e => e.tag === 'button' && e.textContent.startsWith(text));
  const list_ = $('#schedules'), one = $('#schedule');
  return {
    $, routes, calls, done, rows, button, list: list_, one,
    switchOf: name => box.all.find(e => e.attrs.role === 'switch' && e.attrs['aria-label'] === name),
    open: async id => { const opened = S.open(id); await settled(); await opened; },
    into: name => { button(name).click(); },
    runs: () => $('#schedule-runs').children.map(li => [li.all.some(e => e.tag === 'button'), li.textContent]),
    errors: () => [$('#schedules-error').textContent, $('#schedule-error').textContent],
    // What was shown, opened or said since the last time.
    since: () => done.splice(0),
    asked: () => calls.splice(0),
  };
}

test('the page has the dialogs, the row in the menu and the script, and nothing becomes markup', () => {
  assert.ok(!/innerHTML|insertAdjacentHTML|document\.write|eval\(/.test(read('../public/schedules.js')));
  assert.match(html, /<dialog id="schedules" class="dialog" aria-labelledby="schedules-title">/);
  assert.match(html, /<dialog id="schedule" class="dialog" aria-labelledby="schedule-name">/);
  assert.match(html, /<button id="schedules-open"[^>]*><\/button>Schedules<\/label>\s*<label class="more-row"><button id="logs-open"/, 'the row above Logs');
  assert.match(html, /<button id="schedule-new"[^>]*>New schedule<\/button>/);
  for (const [id, label] of [['run', 'Run now'], ['change', 'Change in chat'], ['delete', 'Delete']]) assert.match(html, new RegExp(`<button id="schedule-${id}"[^>]*>${label}</button>`));
  const at = s => html.indexOf(`<script src="${s}"></script>`);
  assert.ok(at('home/popup.js') < at('schedules.js') && at('schedules.js') < at('app.js') && at('schedules.js') > 0);
  assert.match(app, /#schedules-open'\)\.onclick = \(\) => cdashSchedules\.open\(\)/);
  assert.match(app, /'#schedules-open'[^\]]*\]\) \$\(sel\)\.addEventListener\('click', \(\) => \{ closeMore\(\); more\.focus\(\); \}\)/, 'the focus comes back to ⋯');
});

test('the list says what each schedule is, sorted by name, with a switch that has its name', async () => {
  const p = page();
  const opened = S.open();
  assert.deepEqual([p.since(), p.$('#schedules-list').textContent], [[['show', 'schedules']], 'Loading…'], 'the dialog is there at once');
  await settled(); await opened;
  assert.deepEqual(p.rows(), [
    ['Client data', 'Mon–Fri at 07:00, Jakarta time', 'Next run in 9 hours 23 minutes: tomorrow', 'No runs yet'],
    ['Morning summary', 'Mon–Fri at 07:00, Jakarta time', 'Next run in 9 hours 23 minutes: tomorrow', 'Last run: finished, today at 07:00'],
  ]);
  assert.deepEqual([p.switchOf('Client data').checked, p.switchOf('Morning summary').checked], [false, true]);
});

test('an empty list, one of another agent and one that cannot be read say so', async () => {
  const p = page(answer({ schedules: [] }));
  await p.open();
  assert.equal(p.$('#schedules-list').textContent, 'No schedules yet.');
  p.routes['/api/schedules'] = answer({ schedules: [], broken: ['ffffffff'], otherAgent: true });
  await pass(30000);
  assert.deepEqual(p.$('#schedules-list').children.map(e => e.textContent), ['Another agent on this computer runs these.', 'One schedule cannot be read: ffffffff It cannot be repaired here. Delete it and set it up again.Delete']);
});

test('a schedule that cannot be read is deleted with two taps', async () => {
  const p = page(answer({ schedules: [], broken: ['ffffffff'] }));
  p.routes['/api/schedules/delete'] = { ok: true };
  await p.open();
  p.asked();
  p.button('Delete').click(); await pass(399); p.button('Delete it?').click();
  assert.deepEqual(p.asked(), [], 'the second of two quick taps does nothing');
  p.routes['/api/schedules'] = answer({ schedules: [] });
  await pass(1); p.button('Delete it?').click(); await settled();
  assert.deepEqual([p.asked(), p.$('#schedules-list').textContent], [[['delete', { id: 'ffffffff' }], '/api/schedules'], 'No schedules yet.']);
  assert.equal(document.activeElement, p.$('#schedules-list'), 'the focus stays in the dialog');
});

test('a row opens its schedule, and its open runs their chats', async () => {
  const p = page();
  await p.open();
  p.since(); p.into('Morning summary');
  assert.deepEqual(p.since(), [['show', 'schedule']]);
  assert.deepEqual(['name', 'text', 'when', 'next', 'late'].map(id => p.$(`#schedule-${id}`).textContent), ['Morning summary', 'Do Morning summary.', 'Mon–Fri at 07:00, Jakarta time', 'Next run in 9 hours 23 minutes: tomorrow', 'Starts up to 3 hours late']);
  // Being launched, skipped and never sent: nothing to open.
  assert.deepEqual(p.runs(), [[false, RUNS[0].text], [true, RUNS[1].text], [false, RUNS[2].text], [false, RUNS[3].text], [true, RUNS[4].text]]);
  assert.deepEqual([p.$('#schedule-run').hidden, p.$('#schedule-run').disabled, p.$('#schedule-other').hidden], [false, false, true]);
  p.button('Asked you', p.$('#schedule-runs')).click();
  p.button('Finished', p.$('#schedule-runs')).click();
  assert.deepEqual(p.since(), [['openChat', 'cdash-morning-2'], ['resume', { sid: 'sid-1', displayName: 'Morning summary', dir: '/proj/morning' }]]);
  p.one.close(); p.into('Client data');
  assert.deepEqual(p.runs(), [[false, 'No runs yet']]);
});

test('while a run goes, or where another agent runs them, there is no Run now', async () => {
  const p = page(answer({ schedules: [schedule('0a1b2c3d', 'Morning summary', { going: true })] }));
  await p.open('0a1b2c3d');
  assert.deepEqual([p.$('#schedule-run').hidden, p.$('#schedule-run').disabled], [false, true]);
  p.routes['/api/schedules'] = answer({ otherAgent: true });
  await pass(30000);
  assert.deepEqual([p.$('#schedule-run').hidden, p.$('#schedule-other').hidden], [true, false]);
});

test('an agent that cannot use its lock does not blame another one', async () => {
  const p = page(answer({ schedules: [], noLock: true }));
  await p.open();
  const why = 'The agent cannot use a file it needs, so no schedule starts. See Logs.';
  assert.deepEqual(p.$('#schedules-list').children.map(e => e.textContent), [why, 'No schedules yet.']);
  p.routes['/api/schedules'] = answer({ noLock: true });
  await pass(30000);
  p.into('Morning summary');
  assert.deepEqual([p.$('#schedule-run').hidden, p.$('#schedule-other').hidden, p.$('#schedule-other').textContent], [true, false, why]);
  p.routes['/api/schedules'] = answer({ otherAgent: true });
  await pass(30000);
  assert.deepEqual([p.$('#schedule-run').hidden, p.$('#schedule-other').hidden, p.$('#schedule-other').textContent], [true, false, 'Another agent on this computer runs these.']);
});

test('Run now opens the chat of the run', async () => {
  const p = page();
  p.routes['/api/schedules/run'] = { name: 'cdash-new' };
  await p.open('0a1b2c3d');
  p.since(); p.asked();
  p.$('#schedule-run').click();
  assert.equal(p.$('#schedule-run').disabled, true, 'one at a time');
  await settled();
  assert.deepEqual([p.asked()[0], p.since()], [['run', { id: '0a1b2c3d' }], [['openChat', 'cdash-new', { dir: '/proj/morning', title: 'Morning summary' }]]]);
});

test('a Run now that failed says why, and the list is asked again: the run can have started all the same', async () => {
  const p = page();
  p.routes['/api/schedules/run'] = new Error('The agent did not answer.');
  await p.open('0a1b2c3d');
  p.asked(); p.since();
  p.routes['/api/schedules'] = answer({ schedules: [schedule('0a1b2c3d', 'Morning summary', { going: true, runs: [{ open: true, session: 'cdash-new', text: 'Running since 10:02' }] })] });
  p.$('#schedule-run').click();
  await settled();
  assert.deepEqual([p.asked(), p.since(), p.errors()[1]], [[['run', { id: '0a1b2c3d' }], '/api/schedules'], [], 'The agent did not answer.']);
  assert.deepEqual([p.runs(), p.$('#schedule-run').disabled], [[[true, 'Running since 10:02']], true]);
  await pass(30000);
  assert.equal(p.errors()[1], 'The agent did not answer.', 'an answer of the list does not take it back');
});

test('what comes for a schedule that was closed meanwhile opens nothing, and a refusal is still said', async () => {
  const p = page();
  for (const [end, said] of [[{ name: 'cdash-new' }, []], [new Error('The previous run is still going.'), [['toast', 'The previous run is still going.']]]]) {
    let give; p.routes['/api/schedules/run'] = new Promise(done => { give = done; });
    await p.open('0a1b2c3d');
    p.$('#schedule-run').click(); await settled();
    p.one.close(); p.into('Client data'); p.since();
    give(end); await settled();
    assert.deepEqual([p.since(), p.errors()[1], p.$('#schedule-run').disabled], [said, '', false]);
  }
});

test('Change in chat starts the setup of this schedule and opens its chat', async () => {
  const p = page();
  p.routes['/api/schedules/setup'] = { name: 'cdash-change' };
  await p.open('0a1b2c3d');
  p.since(); p.asked();
  p.$('#schedule-change').click(); await settled();
  assert.deepEqual(p.asked()[0], ['setup', { id: '0a1b2c3d', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }]);
  assert.deepEqual(p.since(), [['toast', 'The setup starts in a moment…', null, 10000], ['openChat', 'cdash-change', { dir: '/proj/morning' }]], 'in this order: a chat that has to wait says so instead');
});

test('Delete asks for a second tap, not within 400 ms, and leads back to the list', async () => {
  const p = page(), b = p.$('#schedule-delete');
  p.routes['/api/schedules/delete'] = { ok: true };
  await p.open('0a1b2c3d');
  p.asked(); p.since();
  assert.equal(b.textContent, 'Delete');
  b.click(); b.click();
  assert.deepEqual([b.textContent, p.asked()], ['Delete it?', []]);
  p.one.close(); p.into('Client data');
  assert.equal(b.textContent, 'Delete', 'the first tap was for the other one');
  p.one.close(); p.into('Morning summary');
  assert.equal(document.activeElement, p.$('#schedule-close'));
  b.click(); await pass(400);
  p.routes['/api/schedules'] = answer({ schedules: [schedule('9a1b2c3d', 'Client data')] });
  b.click(); await settled();
  assert.deepEqual([p.asked(), p.one.open, p.list.open, p.rows().length], [[['delete', { id: '0a1b2c3d' }], '/api/schedules'], false, true, 1]);
  assert.deepEqual(p.since().filter(([what]) => what === 'toast'), []);
  assert.equal(document.activeElement, p.$('#schedules-list'), 'its row is gone, the focus is not');
});

test('a refused Delete keeps the schedule and says why', async () => {
  const p = page(), b = p.$('#schedule-delete');
  p.routes['/api/schedules/delete'] = new Error('Could not read or change this schedule: disk full');
  await p.open('0a1b2c3d');
  b.click(); await pass(400); b.click(); await settled();
  assert.deepEqual([p.one.open, p.errors()[1], b.disabled], [true, 'Could not read or change this schedule: disk full', false]);
});

test('the switch turns at once, one tap at a time, and turns back when that failed', async () => {
  const p = page(), at = () => p.switchOf('Morning summary');
  let give; p.routes['/api/schedules/switch'] = new Promise(done => { give = done; });
  await p.open();
  p.asked(); await pass(10000);
  at().click();
  await pass(20000);
  assert.equal(at().checked, false, 'an answer from before it does not turn it back');
  at().click();
  assert.deepEqual([at().checked, p.asked()], [false, [['switch', { id: '0a1b2c3d', on: false }], '/api/schedules']]);
  give(new Error('The agent did not answer.')); await settled();
  assert.deepEqual([at().checked, p.errors()[0], p.rows().length], [true, 'The agent did not answer.', 2]);
  p.routes['/api/schedules/switch'] = { ok: true };
  p.routes['/api/schedules'] = answer({ schedules: [schedule('0a1b2c3d', 'Morning summary', { on: false, next: 'Switched off, so there is no next run.' })] });
  at().click(); await settled();
  assert.deepEqual([at().checked, p.errors()[0], p.rows()[0][2]], [false, '', 'Switched off, so there is no next run.']);
});

test('the second tap of two on a row does nothing in the schedule it opens, and a key counts at once', async () => {
  const p = page(), run = () => p.button('Finished', p.$('#schedule-runs')), resumed = ['resume', { sid: 'sid-1', displayName: 'Morning summary', dir: '/proj/morning' }];
  await p.open();
  for (const detail of [2, 1]) {  // iOS may count the second one as a first
    p.button('Morning summary').click(1); p.asked(); p.since();
    await pass(150);
    for (const b of [run(), p.$('#schedule-change'), p.$('#schedule-run'), p.$('#schedule-delete')]) b.click(detail);
    let closed = 0; p.one.onclick = p.$('#schedule-close').onclick = () => { closed++; };
    p.one.click(detail); p.$('#schedule-close').click(detail);
    assert.equal(closed, 2, 'beside it and on the × there was no row');
    await pass(449); run().click(detail);
    assert.deepEqual([p.asked(), p.since(), p.$('#schedule-delete').textContent], [[], [], 'Delete']);
    run().click();
    assert.deepEqual(p.since(), [resumed], 'Enter');
    await pass(1); run().click(1);
    assert.deepEqual(p.since(), [resumed], 'a tap that is meant');
    p.one.close();
  }
});

test('a switch that failed says so where it is seen: in the list, or over what covers it', async () => {
  for (const [away, inList] of [[() => {}, true], [p => p.list.close(), false], [p => p.into('Client data'), false], [p => { p.$('#new').open = true; }, false]]) {
    const p = page();
    let give; p.routes['/api/schedules/switch'] = new Promise(done => { give = done; });
    await p.open();
    p.switchOf('Morning summary').click(); away(p); p.since();
    give(new Error('No space left on device')); await settled();
    assert.deepEqual([p.errors()[0], p.since(), p.switchOf('Morning summary').checked], inList ? ['No space left on device', [], true] : ['', [['toast', 'No space left on device']], true]);
  }
});

test('a switch that gets no answer fails after 30 s, and shows what the agent says again', async () => {
  const p = page();
  p.routes['/api/schedules/switch'] = never;
  await p.open();
  p.switchOf('Morning summary').click();
  await pass(29999);
  assert.deepEqual([p.switchOf('Morning summary').checked, p.errors()[0]], [false, '']);
  await pass(1);
  assert.deepEqual([p.switchOf('Morning summary').checked, p.errors()[0]], [true, 'The agent did not answer.']);
  p.routes['/api/schedules'] = answer({ schedules: [schedule('0a1b2c3d', 'Morning summary', { on: false })] });
  await pass(30000);
  assert.equal(p.switchOf('Morning summary').checked, false, 'it had arrived after all');
});

test('a list that gets no answer says so after 30 s and is asked for again', async () => {
  const p = page(never);
  S.open();
  await pass(29999);
  assert.deepEqual([p.$('#schedules-list').textContent, p.errors()[0]], ['Loading…', '']);
  await pass(1);
  assert.deepEqual([p.$('#schedules-list').textContent, p.errors()[0]], ['', 'The agent did not answer.']);
  p.routes['/api/schedules'] = answer();
  await pass(30000);
  assert.deepEqual([p.rows().length, p.errors()[0]], [2, '']);
  p.routes['/api/schedules'] = never; p.asked();
  await pass(30000); await pass(30000); await pass(30000);
  assert.deepEqual([p.asked().length, p.rows().length, p.errors()[0]], [2, 2, 'The agent did not answer.']);
});

// `api()` gives {} for a body it cannot read to its end, and the app gives null.
test('a list that stops half-way is no answer: it says so, the rows still open, and it is asked for again', async () => {
  for (const half of [{}, null]) {
    const p = page();
    await p.open();
    p.routes['/api/schedules'] = half; p.asked();
    await pass(30000);
    assert.deepEqual([p.errors()[0], p.rows().length], ['The agent did not answer.', 2]);
    p.into('Client data');
    assert.deepEqual([p.one.open, p.$('#schedule-name').textContent, p.$('#schedule-new').disabled], [true, 'Client data', false]);
    p.routes['/api/schedules'] = answer();
    await pass(30000);
    assert.deepEqual([p.asked().length, p.errors()], [2, ['', '']]);
    // The first one.
    const q = page(half);
    await q.open();
    assert.deepEqual([q.$('#schedules-list').textContent, q.errors()[0]], ['', 'The agent did not answer.'], 'no Loading… that never ends');
    q.routes['/api/schedules'] = answer();
    await pass(30000);
    assert.deepEqual([q.rows().length, q.errors()[0]], [2, '']);
  }
});

test('a button whose answer stops half-way opens no chat and claims nothing', async () => {
  for (const [path, id] of [['run', '#schedule-run'], ['setup', '#schedule-change'], ['delete', '#schedule-delete']]) {
    const p = page();
    p.routes[`/api/schedules/${path}`] = {};
    await p.open('0a1b2c3d');
    p.since(); p.asked();
    p.$(id).click(); if (path === 'delete') { await pass(400); p.$(id).click(); }
    await settled();
    assert.deepEqual([p.since(), p.errors()[1], p.one.open, p.asked().at(-1)], [[], 'The agent did not answer.', true, '/api/schedules'], path);
  }
});

test('while one button works the others wait, also when no answer comes', async () => {
  const p = page(), off = () => ['run', 'change', 'delete'].map(id => p.$(`#schedule-${id}`).disabled);
  p.routes['/api/schedules/setup'] = never;
  await p.open('0a1b2c3d');
  p.$('#schedule-change').click();
  assert.deepEqual(off(), [true, true, true]);
  p.one.close(); p.into('Client data');
  assert.deepEqual(off(), [false, false, false], 'of another schedule they are free');
  p.$('#schedule-change').click();
  p.one.close(); p.into('Morning summary');
  p.$('#schedule-change').click(); await pass(179999);
  assert.deepEqual(off(), [true, true, true], 'a launch may take the agent nearly two minutes');
  await pass(1);
  assert.deepEqual([off(), p.errors()[1], document.activeElement], [[false, false, false], 'The agent did not answer.', p.$('#schedule-change')]);
});

test('the open dialog asks again every 30 s, and a closed one does not', async () => {
  const p = page();
  await p.open();
  p.asked();
  await pass(29999);
  assert.deepEqual(p.asked(), []);
  await pass(1); await pass(30000);
  assert.equal(p.asked().length, 2);
  p.list.close();
  await pass(90000);
  assert.deepEqual([p.asked(), timers.length], [[], 0]);
});

test('a failed request says why and keeps the list, and the next answer takes that back', async () => {
  const p = page();
  await p.open('0a1b2c3d');
  p.routes['/api/schedules'] = new Error('The agent did not answer.');
  await pass(30000);
  assert.deepEqual([p.errors(), p.rows().length, p.$('#schedule-name').textContent], [['The agent did not answer.', 'The agent did not answer.'], 2, 'Morning summary']);
  p.routes['/api/schedules'] = answer();
  await pass(30000);
  assert.deepEqual(p.errors(), ['', '']);
  const q = page(Object.assign(new Error('Not Found'), { status: 404 }));
  await q.open();
  assert.deepEqual([q.errors()[0], q.$('#schedules-list').textContent, q.$('#schedule-new').disabled], ['This agent can’t run schedules yet. Update it to use them.', '', true], 'and not that there are none');
  q.routes['/api/schedules'] = answer();
  await pass(30000);
  assert.deepEqual([q.errors()[0], q.$('#schedule-new').disabled], ['', false], 'updated');
});

test('an update leaves the rows as they are, so no tap and no focus is lost', async () => {
  const p = page();
  await p.open('0a1b2c3d');
  const run = p.button('Finished', p.$('#schedule-runs')), row = p.button('Client data');
  run.focus();
  p.routes['/api/schedules'] = answer({ schedules: [schedule('9a1b2c3d', 'Client data', { next: 'Next run in 9 hours 22 minutes: tomorrow' }), schedule('0a1b2c3d', 'Morning summary', { runs: [{ open: false, text: 'Skipped, today at 07:00: too late' }, ...RUNS] })] });
  await pass(30000);
  assert.deepEqual([p.runs().length, document.activeElement === run, p.button('Client data') === row, p.rows()[0][2]], [6, true, true, 'Next run in 9 hours 22 minutes: tomorrow']);
  p.routes['/api/schedules'] = answer({ schedules: [schedule('9a1b2c3d', 'Client data'), schedule('0a1b2c3d', 'Morning summary', { runs: [{ ...RUNS[4], text: 'Finished, today at 07:00' }] })] });
  await pass(30000);
  assert.equal(document.activeElement, p.$('#schedule-runs'), 'a run that says something else is another one, and the focus stays in the dialog');
  p.one.close(); row.focus();
  p.routes['/api/schedules'] = answer({ schedules: [schedule('9a1b2c3d', 'Zebra')] });
  await pass(30000);
  assert.deepEqual([p.rows().length, document.activeElement === row, row.textContent.startsWith('Zebra')], [1, true, true]);
});

test('a schedule that is deleted elsewhere closes, says so, and the list goes on', async () => {
  const p = page();
  await p.open();
  p.into('Morning summary'); p.since();
  p.routes['/api/schedules'] = answer({ schedules: [schedule('9a1b2c3d', 'Client data')] });
  await pass(30000);
  assert.deepEqual([p.since(), p.one.open, p.list.open, p.rows().length], [[['toast', 'This schedule no longer exists.']], false, true, 1]);
  assert.equal(document.activeElement, p.$('#schedules-list'));
});

test('a notification opens its schedule over the list, over an open one too, or says that it is gone', async () => {
  const p = page(answer({ broken: ['ffffffff'] }));
  await p.open('0a1b2c3d');
  assert.deepEqual([p.since(), p.$('#schedule-name').textContent], [[['show', 'schedules'], ['show', 'schedule']], 'Morning summary']);
  await p.open('9a1b2c3d');
  assert.deepEqual([p.since(), p.$('#schedule-name').textContent], [[], 'Client data']);
  await p.open('eeeeeeee');
  assert.deepEqual([p.since(), p.one.open], [[['toast', 'This schedule no longer exists.']], false]);
  await p.open('ffffffff');
  assert.deepEqual([p.since(), p.one.open, p.list.open], [[['toast', 'This schedule cannot be read.']], false, true]);
  // Closed before the answer came.
  p.list.close();
  const opened = S.open('0a1b2c3d');
  p.list.close(); await settled(); await opened;
  assert.deepEqual([p.since(), p.one.open], [[['show', 'schedules']], false]);
});

test('New schedule leads to the form', async () => {
  const p = page();
  await p.open();
  p.since();
  p.$('#schedule-new').click();
  assert.deepEqual(p.since(), [['onNew']]);
});
