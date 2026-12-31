// What the chat's bar and its last reply say, from the feed and the session's row in the list.
import test from 'node:test';
import assert from 'node:assert/strict';

for (const file of ['home/sessions.js', 'chat/store.js', 'chat/view.js']) await import(`../public/${file}`);
const { statusText, asking } = globalThis.cdashChat, S = globalThis.cdashChatStore;

const NOW = Date.UTC(2026, 11, 24, 12), min = n => NOW - n * 60000;
const reply = { t: 'ev', seq: 1, ev: { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Done.' }] } } };
const feed = (state, events = [reply]) => [{ t: 'hello', epoch: 'e', first: 1, tool: 'claude' }, ...events, { t: 'state', hooks: true, ...state }].reduce((s, f) => S.apply(s, f), S.initial());
const says = (state, row, events) => { const { text, kind } = statusText(feed(state, events), row, NOW); return kind ? `${kind}: ${text}` : text; };

test('the status is the first that fits', () => {
  const card = { asks: [{ id: 'a', kind: 'question', questions: [] }] }, asked = { state: 'needs', need: 'reply', since: min(9) }, done = { state: 'finished', since: min(130) };
  assert.equal(says({ ended: true, ...card }, asked), 'Ended');
  assert.equal(says({ working: true, waiting: true, ...card }, { state: 'working', since: min(12) }), 'you: Needs your answer', 'Codex works on while it asks');
  assert.equal(says({ waiting: true }, { state: 'needs', need: 'terminal', since: min(1) }), 'you: Waiting in Terminal');
  assert.equal(says({ working: true }, { state: 'working', since: min(12.5) }), 'work: Working, 12m');
  assert.equal(says({}, asked), 'you: Asked you, 9m ago');
  assert.equal(says({}, { ...asked, need: 'error' }), 'you: Stopped with an error, 9m ago');
  assert.equal(says({}, done), 'Finished 2h ago');
  assert.equal(says({}, { ...done, state: 'seen', background: true }), 'Finished 2h ago, still running in background');
  assert.equal(says({}, done, []), '', 'nothing was said yet');
  assert.equal(says({}, { state: 'starting', since: NOW }), '');
});
test('the status in the first minute, and where nobody knows since when', () => {
  assert.equal(says({ working: true }, { state: 'working', since: min(0.5) }), 'work: Working');
  assert.equal(says({ working: true }, { state: 'finished', since: min(50) }), 'work: Working', 'the list is a moment behind: 50m is how long it was done');
  assert.equal(says({}, { state: 'finished', since: min(0.5) }), 'Finished just now');
  assert.equal(says({}, { state: 'needs', need: 'reply', since: NOW }), 'you: Asked you just now');
  assert.equal(says({}, { state: 'finished', since: 0 }), 'Finished');
  assert.equal(says({}, { state: 'needs', need: 'error' }), 'you: Stopped with an error');
});
test('an older agent sends no state: the chat says that it works, or nothing', () => {
  assert.equal(says({ working: true }, { uptimeSec: 7200 }), 'work: Working');
  assert.equal(says({}, { uptimeSec: 7200 }), '');
  assert.equal(says({}, null), '', 'nor before the list has the session');
});

test('the question is the last paragraph that holds it, whatever marks and spaces it has', () => {
  const find = (texts, needText) => asking(texts.map(textContent => ({ textContent })), needText)?.textContent ?? null;
  assert.equal(find(['Shall I go on?', 'I did.', 'So: shall  I go on? It takes a while.', 'Bye.'], 'Shall I go on?'), 'Shall I go on?', 'as it is written');
  assert.equal(find(['Shall I drop the_old_table now, or later?', 'Bye.'], 'Shall I drop `the_old_table` **now**,  or later?'), 'Shall I drop the_old_table now, or later?');
  assert.equal(find(['Merge it?', 'Text.', 'Merge it? Yes or no.'], 'Merge it?'), 'Merge it? Yes or no.', 'the last one');
  assert.equal(find([`Is ${'x'.repeat(700)} right?`, 'Bye.'], `Is ${'x'.repeat(597)}`), `Is ${'x'.repeat(700)} right?`, 'the agent cuts a long one');
  assert.equal(find(['One?', 'Two? Yes.', 'Three.'], 'Not in there?'), 'Two? Yes.', 'else the last one with a question mark');
  assert.equal(find(['One?', 'Two.'], ''), 'One?');
  assert.equal(find(['One.', 'Two.'], 'Not in there?'), null);
});

/* ---------- The open chat ----------
   As much of a page as it needs: an element that is asked for by its ID or class is there. */
function fakePage(t, { agents = true, openAgent, narrow = false } = {}) {
  const nodes = {}, frames = [], menus = {};
  let active = null, socket = null, loaded = false;
  class El {
    constructor(tag) { Object.assign(this, { tag, kids: [], attrs: {}, dataset: {}, on: {}, parent: null, hidden: false, className: '', value: '', scrollTop: 0, scrollHeight: 0, clientHeight: 0, offsetWidth: 0, offsetHeight: 0, style: { setProperty() {} } }); }
    get textContent() { return this.kids.map(k => k.textContent ?? k).join(''); }
    set textContent(text) { this.replaceChildren(...(text === '' ? [] : [String(text)])); }
    set innerHTML(html) { this.textContent = html; }
    get classList() {
      const all = () => new Set(this.className.split(' ').filter(Boolean)), set = (c, on) => { const s = all(); if (on) s.add(c); else s.delete(c); this.className = [...s].join(' '); };
      return { add: c => set(c, true), remove: c => set(c, false), toggle: set, contains: c => all().has(c) };
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k] ?? null; }
    insertBefore(k, at) { k.remove?.(); this.kids.splice(at ? this.kids.indexOf(at) : this.kids.length, 0, k); if (k.tag) k.parent = this; }
    append(...ks) { for (const k of ks) this.insertBefore(k, null); }
    replaceChildren(...ks) { for (const k of [...this.kids]) if (k.tag) k.parent = null; this.kids = []; this.append(...ks); }
    replaceWith(k) { this.parent.insertBefore(k, this); this.remove(); }
    remove() { if (!this.parent) return; this.parent.kids.splice(this.parent.kids.indexOf(this), 1); this.parent = null; if (active === this) active = null; }
    get children() { return this.kids; }
    get firstChild() { return this.kids[0] ?? null; }
    get lastChild() { return this.kids.at(-1) ?? null; }
    get nextSibling() { return this.parent.kids[this.parent.kids.indexOf(this) + 1] ?? null; }
    get isConnected() { return this.parent ? this.parent.isConnected : Object.values(nodes).includes(this); }
    getClientRects() { for (let e = this; e; e = e.parent) if (e.hidden || e.css === 'none') return []; return this.isConnected ? [{}] : []; }
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0 }; }
    matches(selector) { return selector.split(',').some(one => { const data = /^\[data-([a-z-]+)\]$/.exec(one.trim()); return data ? data[1].replace(/-(.)/g, (_, c) => c.toUpperCase()) in this.dataset : one.trim() === this.tag; }); }
    closest(selector) { for (let e = this; e; e = e.parent) if (e.matches(selector)) return e; return null; }
    querySelectorAll(selector) { const all = this.kids.flatMap(k => k.tag ? [k, ...k.querySelectorAll('*')] : []); return selector === '*' ? all : selector === '[role=menuitem]' ? all.filter(k => k.attrs.role === 'menuitem') : selector[0] === '.' ? all.filter(k => k.classList.contains(selector.slice(1))) : []; }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    addEventListener(type, f) { (this.on[type] ||= []).push(f); }
    click() { this.onclick?.(); for (let e = this; e; e = e.parent) for (const f of e.on.click || []) f({ target: this, detail: 0, preventDefault() {}, stopPropagation() {} }); }
    focus() { active = this; }
    close() { this.open = false; }
  }
  const $ = selector => nodes[selector] ||= new El('div');
  $('#popup').hidden = $('#popup-veil').hidden = $('#chat').hidden = $('#chat-running').hidden = true;
  if (narrow) $('#chat-running').css = 'none';  // the bar has no room for it
  $('#chat-running').setAttribute('aria-haspopup', 'menu');
  const documentElement = new El('html'), steps = [{}];
  const globals = {
    document: { querySelector: $, getElementById: id => $('#' + id), createElement: tag => new El(tag), addEventListener() {}, get activeElement() { return active; }, body: new El('body'), documentElement, hidden: false, hasFocus: () => true },
    addEventListener() {}, innerHeight: 800, requestAnimationFrame: f => frames.push(f), cancelAnimationFrame() {},
    ResizeObserver: class { observe() {} }, MutationObserver: class { constructor(f) { menus.look = f; } observe() {} disconnect() {} },
    history: { get state() { return steps.at(-1); }, pushState(s) { steps.push(s); } },
    WebSocket: class { static OPEN = 1; readyState = 1; constructor(url) { socket = this; this.url = url; } send() {} close() {} },
    cdashHome: { ...globalThis.cdashHome, tidy() {} },
    cdashMenu: { wire() {}, reset() {}, render() {}, lost() {} }, cdashFind: { wire() {}, open() {}, close() {}, onFrame() {}, render: () => false, wants: () => false },
    cdashAttach: { wire() {}, renderChips() {}, Uploads: class { items = []; ready() { return []; } pending() { return false; } clear() {} } },
  };
  const were = Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  t.after(() => { globalThis.cdashChat.close(); for (const [name, was] of were) if (was) Object.defineProperty(globalThis, name, was); else delete globalThis[name]; });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: NOW });
  const draw = () => { for (const f of frames.splice(0)) f(); };
  return {
    $, draw,
    // Loaded anew for each page: the menu looks for its elements as it loads, and the view adds its listeners once.
    async open(...frames) {
      const again = `?${Math.random()}`;
      if (!loaded) for (const file of ['chat/cards.js', 'chat/sheets.js', 'home/popup.js', 'chat/view.js']) await import(`../public/${file}${again}`);
      loaded = true;
      globalThis.cdashChat.open({
        name: 'cdash-a', wsUrl: async path => `ws://agent${path}`, store: { get() {}, set() {}, remove() {} }, api: async () => ({}), showSheet: () => { $('#chat-sheet').open = true; },
        menu: (button, more) => globalThis.cdashPopup.open(button, [{ note: 'Running for 12m' }, ...more, { label: 'End session' }]), ...(openAgent && { openAgent }),
      });
      menus.look?.();  // before the next frame is drawn, as in a browser
      await new Promise(setImmediate);
      this.says({ t: 'hello', epoch: 'e', first: 1, head: 0, tool: 'claude' }, ...frames);
    },
    says: (...frames) => { for (const f of frames) socket.onmessage({ data: JSON.stringify(f.t === 'state' ? { agents, waits: [], tasks: [], held: [], ...f } : f) }); draw(); },
    // The lines of the log, each with its parts.
    lines: () => $('#chat-log').kids.filter(k => k.classList.contains('chat-tool')),
    menu: () => $('#popup').hidden ? null : $('#popup').kids.map(k => k.textContent),
    choose: label => $('#popup').kids.find(k => k.textContent.startsWith(label)).click(),
    focused: () => active,
  };
}
const ago = s => new Date(NOW - s * 1000).toISOString();
const called = (seq, id, description, s) => ({ t: 'ev', seq, ev: { type: 'assistant', ts: ago(s), message: { id: 'm' + seq, content: [{ type: 'tool_use', id, name: 'Agent', input: { description, prompt: 'Count.' } }] } } });
const told = (seq, state, agent, s, more) => ({ t: 'ev', seq, ev: { type: 'cdash', subtype: 'agent', state, agent, ts: ago(s), ...more } });
const RUNS = [{ id: 'a1', kind: 'agent', title: 'Alpha loop', started: ago(185) }, { id: 'b1', kind: 'shell', title: 'sleep 60', started: ago(5) }];
const TWO = [called(1, 't1', 'Alpha loop', 185), told(2, 'started', 'a1', 185, { call: 't1', title: 'Alpha loop' }), called(3, 't2', 'Beta check', 90), told(4, 'started', 'a2', 90, { call: 't2', title: 'Beta check' }), told(5, 'ended', 'a2', 18)];
const texts = line => line.kids.map(k => k.textContent);

test('a time ticks in its line, which stays the same element', async t => {
  const p = fakePage(t);
  await p.open(...TWO, { t: 'state', working: true, tasks: RUNS });
  const [alpha, beta] = p.lines();
  assert.deepEqual([texts(alpha), texts(beta)], [['', 'Agent: Alpha loop', '3m 05s'], ['', 'Agent: Beta check', '1m 12s']]);
  assert.deepEqual([alpha, beta].map(l => l.kids[0].className), ['chat-spinner', 'chat-tool-dot']);
  assert.equal(alpha.kids[2].attrs['aria-live'], 'off', 'a screen reader does not say it again every second');
  t.mock.timers.tick(2000);
  assert.deepEqual([texts(alpha)[2], texts(beta)[2]], ['3m 07s', '1m 12s']);
  p.draw();
  assert.ok(p.lines()[0] === alpha && p.lines()[1] === beta);
  p.says(told(6, 'ended', 'a1', -2), { t: 'state', working: true });
  assert.deepEqual(texts(p.lines()[0]), ['', 'Agent: Alpha loop', '3m 07s'], 'and stands still at its end');
  t.mock.timers.tick(5000);
  assert.equal(texts(p.lines()[0])[2], '3m 07s');
});
test('a line opens its subagent, or the details of the call while that cannot be opened', async t => {
  const opened = [], p = fakePage(t, { openAgent: id => opened.push(id) });
  await p.open(...TWO, called(6, 't3', 'Gamma', 3), { t: 'state', working: true, tasks: RUNS });
  const [alpha, beta, gamma] = p.lines(), sheet = p.$('#chat-sheet');
  alpha.kids[1].click(); beta.click();
  assert.deepEqual([opened, Boolean(sheet.open)], [['a1', 'a2'], false], 'running or finished');
  gamma.click();
  assert.deepEqual([opened.length, sheet.open, p.$('#chat-sheet-title').textContent], [2, true, 'Agent: Gamma'], 'nobody knows its ID yet');
  sheet.close();
  p.says({ t: 'state', working: true, tasks: RUNS, waits: [{ id: 'a3', call: 't3', title: 'Gamma', started: ago(3) }] });
  p.lines()[2].click();
  assert.deepEqual([opened.at(-1), sheet.open], ['a3', false]);
});
test('without a way to open them the lines show the details of their calls', async t => {
  const p = fakePage(t);
  await p.open(...TWO, { t: 'state', working: true, tasks: RUNS });
  p.lines()[0].click();
  assert.deepEqual([p.$('#chat-sheet').open, p.$('#chat-sheet-title').textContent], [true, 'Agent: Alpha loop']);
  assert.match(p.$('#chat-sheet-body').textContent, /Count\./);
});
test('the number opens the list, and from the ⋯ menu the list takes that menu’s place', async t => {
  for (const narrow of [false, true]) await t.test(narrow ? 'from the menu' : 'from the bar', async t => {
    const opened = [], p = fakePage(t, { narrow, openAgent: id => opened.push(id) }), anchor = p.$(narrow ? '#chat-more' : '#chat-running');
    await p.open(...TWO, { t: 'state', working: true, tasks: RUNS });
    globalThis.cdashChat.row({ title: 'A' }); p.draw();
    anchor.click();
    if (narrow) {
      assert.ok(p.menu().includes('2 running'), p.menu().join());
      t.mock.timers.tick(1000);
      assert.ok(p.menu().includes('End session'), 'the ⋯ menu keeps its own rows');
      p.choose('2 running');
    } else t.mock.timers.tick(1000);
    assert.equal(anchor.attrs['aria-expanded'], 'true');
    assert.deepEqual(p.menu(), ['Alpha loop3m 06s', 'sleep 606s']);
    const row = p.focused(), called = () => p.$('#popup').attrs['aria-label'];
    assert.equal(called(), '2 running');
    t.mock.timers.tick(1000);
    assert.deepEqual([p.menu(), p.focused() === row], [['Alpha loop3m 07s', 'sleep 607s'], true]);
    p.says({ t: 'state', working: true, tasks: [] });
    assert.deepEqual([p.menu(), called()], [['Nothing is running.'], '0 running']);
    p.says({ t: 'state', working: true, tasks: RUNS });
    assert.equal(called(), '2 running');
    p.choose('Alpha loop');
    assert.deepEqual([p.menu(), opened], [null, ['a1']]);
    if (narrow) { anchor.click(); t.mock.timers.tick(1000); assert.ok(p.menu().includes('End session'), 'opened again it is the ⋯ menu'); }
  });
});
test('the list goes with its chat', async t => {
  const p = fakePage(t);
  await p.open({ t: 'state', working: true, tasks: RUNS });
  p.$('#chat-running').click();
  assert.equal(p.menu().length, 2);
  await p.open({ t: 'state', working: true, tasks: RUNS });
  assert.deepEqual([p.menu(), p.$('#chat-running').hidden], [null, false], 'also when the next one has the same');
});
test('the number that goes with the last one that ran leaves the focus in the bar', async t => {
  const p = fakePage(t), run = p.$('#chat-running');
  await p.open({ t: 'state', working: true, tasks: RUNS });
  run.click();
  p.says({ t: 'state', working: true, tasks: [] });
  globalThis.cdashPopup.close();
  assert.equal(p.focused(), run);
  t.mock.timers.tick(1000);
  assert.deepEqual([run.hidden, p.focused() === p.$('#chat-close')], [true, true]);
  p.$('#chat-input').focus();
  p.says({ t: 'state', working: true, tasks: RUNS }); p.says({ t: 'state', working: true, tasks: [] });
  assert.equal(p.focused(), p.$('#chat-input'), 'focus that is elsewhere stays');
});
test('backticks in a subagent’s title are no code', async t => {
  const p = fakePage(t), title = p.$('#chat-sheet-title');
  await p.open(called(1, 't1', 'Fix `npm test`', 5), { t: 'state', working: true });
  p.lines()[0].click();
  assert.deepEqual(title.kids, ['Agent: Fix `npm test`']);
});
