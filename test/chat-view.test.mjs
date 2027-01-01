// What the chat's bar and its last reply say, from the feed and the session's row in the list.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

for (const file of ['home/sessions.js', 'chat/store.js', 'chat/view.js']) await import(`../public/${file}`);
const { statusText, asking, isGuide } = globalThis.cdashChat, S = globalThis.cdashChatStore;

const NOW = Date.UTC(2026, 11, 24, 12), min = n => NOW - n * 60000;
const reply = { t: 'ev', seq: 1, ev: { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Done.' }] } } };
const feed = (state, events = [reply]) => [{ t: 'hello', epoch: 'agent--1', first: 1, tool: 'claude' }, ...events, { t: 'state', hooks: true, ...state }].reduce((s, f) => S.apply(s, f), S.initial());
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
test('what the agent itself wrote into the chat is no reply that finished', () => {
  const own = { t: 'ev', seq: 2, ev: { ...reply.ev, own: true } }, done = { state: 'finished', since: min(130) };
  assert.equal(says({}, done, [own]), '', 'above "The setup did not start."');
  assert.equal(says({}, done, [reply, own]), 'Finished 2h ago');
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
   As much of a page as it needs: an element that is asked for by its ID or class is there. With `opts` for the chat, as
   app.js gives them; `kept` is what the browser remembers. */
function fakePage(t, { agents = true, openAgent, narrow = false, kept = {}, ...opts } = {}) {
  const nodes = {}, frames = [], menus = {}, keys = [], sent = [], toasts = [];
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
    contains(k) { for (; k; k = k.parent) if (k === this) return true; return false; }
    scrollIntoView() { this.seen = (this.seen ?? 0) + 1; }
    // As a browser: with what was added first, and `more` for the event.
    fire(type, more) { const e = { target: this, preventDefault() { e.prevented = true; }, stopPropagation() {}, stopImmediatePropagation() { e.over = true; }, ...more }; for (const f of this.on[type] || []) if (!e.over) f(e); return e; }
    requestSubmit() { this.fire('submit'); }
    close() { this.open = false; }
  }
  const $ = selector => nodes[selector] ||= new El('div');
  $('#popup').hidden = $('#popup-veil').hidden = $('#chat').hidden = $('#chat-running').hidden = true;
  if (narrow) $('#chat-running').css = 'none';  // the bar has no room for it
  $('#chat-running').setAttribute('aria-haspopup', 'menu');
  const documentElement = new El('html'), steps = [{}];
  const globals = {
    document: { querySelector: $, getElementById: id => $('#' + id), createElement: tag => new El(tag), addEventListener(type, f) { if (type === 'keydown') keys.push(f); }, get activeElement() { return active; }, body: new El('body'), documentElement, hidden: false, hasFocus: () => true },
    addEventListener() {}, innerHeight: 800, requestAnimationFrame: f => frames.push(f), cancelAnimationFrame() {},
    ResizeObserver: class { observe() {} }, MutationObserver: class { constructor(f) { menus.look = f; } observe() {} disconnect() {} },
    history: { get state() { return steps.at(-1); }, pushState(s) { steps.push(s); } },
    WebSocket: class { static OPEN = 1; readyState = 1; constructor(url) { socket = this; this.url = url; } send(d) { sent.push(JSON.parse(d)); } close() { this.readyState = 3; } },
    matchMedia: () => ({ matches: true }), getSelection: () => ({ isCollapsed: true, toString: () => '' }),
    cdashHome: { ...globalThis.cdashHome, tidy() {} },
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
      if (!loaded) for (const file of ['chat/md.js', 'chat/cards.js', 'chat/sheets.js', 'chat/menu.js', 'chat/find.js', 'chat/attach.js', 'home/popup.js', 'chat/view.js']) await import(`../public/${file}${again}`);
      loaded = true;
      globalThis.cdashChat.open({
        name: 'cdash-a', wsUrl: async path => `ws://agent${path}`, api: async () => ({}), toast: text => toasts.push(text), ...opts,
        store: { get: k => kept[k], set: (k, v) => { kept[k] = v; }, remove: k => delete kept[k] }, showSheet: () => { $('#chat-sheet').open = true; },
        menu: (button, more) => globalThis.cdashPopup.open(button, [{ note: 'Running for 12m' }, ...more, { label: 'End session' }]), ...(openAgent && { openAgent }),
      });
      menus.look?.();  // before the next frame is drawn, as in a browser
      await new Promise(setImmediate);
      this.says({ t: 'hello', epoch: 'agent--1', first: 1, head: 0, tool: 'claude' }, ...frames);
    },
    get socket() { return socket; }, sent, toasts, opts,
    // The messages that went out, and what the page says about its own: the text, the line below it and its buttons.
    messages: () => sent.filter(f => f.t === 'send'),
    mine: () => $('#chat-log').kids.filter(k => k.classList.contains('chat-user')).map(k => { const [, meta] = k.kids; return [k.kids[0].textContent, ...(meta ? [meta.kids[0], ...meta.kids.slice(1).map(b => b.textContent)] : [])]; }),
    press: (label, i = 0) => $('#chat-log').querySelectorAll('*').filter(k => k.tag === 'button' && k.textContent === label)[i].click(),
    type: text => { $('#chat-input').value = text; $('#chat-input').fire('input'); },
    write(text) { this.type(text); $('#chat-form').requestSubmit(); draw(); },
    key: (key, more) => { const e = { key, prevented: false, preventDefault() { e.prevented = true; }, stopPropagation() {}, ...more }; for (const f of keys) f(e); return e; },
    // The connection goes, and the page dials again.
    async lose() { socket.readyState = 3; socket.onclose({ code: 1006 }); draw(); t.mock.timers.tick(1000); await new Promise(setImmediate); },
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

/* ---------- A subagent's chat ---------- */
const subState = ({ mail = [], ...sub } = {}, more) => ({ t: 'state', working: sub.running ?? true, sub: { title: 'Review auth code', running: true, to: 'agent', asking: false, mail, ...sub }, ...more });
const wrote = (seq, src, text, more) => ({ t: 'ev', seq, ev: { type: 'user', uuid: 'u' + seq, src, ts: ago(60 - seq), message: { role: 'user', content: text }, ...more } });
const letter = (cid, text, status, error) => ({ cid, text, status, ...(error && { error }) });
// A page with the chat of a1 open, told what `frames` say, and what the last list has of its session.
async function subPage(t, opts = {}, ...frames) {
  const went = [], p = Object.assign(fakePage(t, { agent: 'a1', openMain: () => went.push('main'), openAgent: id => went.push(id), ...opts }), { went });
  await p.open(...frames);
  globalThis.cdashChat.row({ name: 'cdash-a', sid: 's1', title: 'Fix login', state: 'needs', need: 'reply', needText: 'Go on?', browser: true }, { project: 'storefront', others: 2 });
  p.draw();
  return p;
}
const visible = (p, ...ids) => ids.filter(id => p.$(id).getClientRects().length);
const WAIT = 'Waiting for the agent to read it', PASS = 'Asking the main session to pass it on…';

test('the socket asks for the subagent', async t => {
  const p = await subPage(t, {}, subState());
  assert.equal(p.socket.url, 'ws://agent/api/chat?name=cdash-a&agent=a1');
  await p.lose();
  assert.equal(p.socket.url, 'ws://agent/api/chat?name=cdash-a&agent=a1&after=0&epoch=agent--1');
});
test('its bar has ←, the title and "in Fix login · Working", and none of Search, Changes, Sites, Browser, Terminal, ⋯', async t => {
  const p = await subPage(t), bar = () => ['#chat-title', '#chat-project', '#chat-state'].map(id => p.$(id).textContent);
  assert.deepEqual([bar(), p.$('#chat').classList.contains('sub')], [['Agent', 'in Fix login', ''], true], 'before the agent has said anything');
  p.says(subState());
  assert.deepEqual([bar(), p.$('#chat-state').className], [['Review auth code', 'in Fix login', 'Working'], 'chat-state work'], 'nothing of what the session itself waits for');
  p.says(subState({ running: false }));
  assert.equal(p.$('#chat-state').textContent, 'Finished');
  assert.deepEqual(visible(p, '#chat-browser', '#chat-more', '#chat-chip', '#chat-others'), []);
  assert.equal(p.$('.chat-heading').dataset.copy, undefined, 'and no session ID under it');
  assert.equal(p.key('f', { ctrlKey: true }).prevented, false, 'the browser’s own search is left alone');
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8'), [, hidden] = /\.chat\.sub :is\(([^)]*)\) \{ display: none; \}/.exec(css);
  assert.deepEqual(hidden.split(', '), ['#chat-search', '#chat-changes', '#chat-sites', '#chat-term', '#chat-attach', '.chat-x'], 'the rest goes by a class');
  await p.open({ t: 'state' });
  assert.equal(p.$('#chat').classList.contains('sub'), true, 'each chat says what it is');
});
test('a session’s chat after one of a subagent has everything again', async t => {
  const p = await subPage(t, {}, subState());
  p.opts.agent = null;
  await p.open({ t: 'state', settings: { model: 'claude-opus-5-5' } });
  globalThis.cdashChat.row({ title: 'Fix login', sid: 's1', browser: true }, { project: 'storefront', others: 2 }); p.draw();
  assert.deepEqual([p.$('#chat').classList.contains('sub'), p.$('#chat-title').textContent, p.$('#chat-project').textContent, p.$('#chat-attach').disabled], [false, 'Fix login', 'storefront', false]);
  assert.deepEqual(visible(p, '#chat-browser', '#chat-more', '#chat-chip', '#chat-others', '#chat-sub'), ['#chat-browser', '#chat-more', '#chat-chip', '#chat-others']);
});
test('task and messages from others are boxes: "Task from the main session", "From the main session", "From another agent"', async t => {
  const p = await subPage(t, {}, wrote(1, 'task', 'Review **it**.'), wrote(2, 'main', 'Faster.'), wrote(3, 'agent', 'Mine is done.'), subState());
  const boxes = p.$('#chat-log').kids.filter(k => k.classList.contains('chat-box'));
  assert.deepEqual(boxes.map(b => b.kids.map(k => k.textContent)), [['Task from the main session', '<p>Review <strong>it</strong>.</p>'], ['From the main session', '<p>Faster.</p>'], ['From another agent', '<p>Mine is done.</p>']]);
  Object.assign(p.opts, { nested: true });
  await p.open(wrote(1, 'task', 'Check it.'), subState());
  assert.equal(p.$('#chat-log').kids[0].kids[0].textContent, 'Task from another agent', 'a subagent of a subagent');
  p.$('#chat-log').kids[0].click(); p.draw();
  assert.match(p.$('#chat-log').kids[0].textContent, /Copy$/, 'one can be copied');
});
test('a typed and a passed-on message are bubbles', async t => {
  const p = await subPage(t, {}, wrote(1, 'steer', 'Look at /api too.'), wrote(2, 'passed', 'And at /login.'), subState());
  assert.deepEqual(p.mine(), [['Look at /api too.'], ['And at /login.']]);
});
test('the field says "Message this agent…", without paperclip, command menu and Stop; "/clear" goes out as text', async t => {
  const p = await subPage(t, {}, subState()), input = p.$('#chat-input'), go = p.$('#chat-go');
  assert.deepEqual([input.placeholder, input.disabled, go.textContent, go.disabled, p.$('#chat-attach').disabled], ['Message this agent…', false, 'Send', false, true]);
  p.type('/cl'); p.draw();
  assert.equal(p.$('#chat-menu').hidden, true);
  input.fire('keydown', { key: 'Enter' });
  p.write('/clear'); p.write('/btw why?'); p.write('  ');
  assert.deepEqual(p.messages().map(f => [f.text, f.files]), [['/cl', []], ['/clear', []], ['/btw why?', []]]);
  assert.deepEqual([[...new Set(p.sent.map(f => f.t))], Boolean(p.$('#chat-sheet').open)], [['focus', 'send'], false], 'no Stop, no command, no side question');
});
test('a file that is pasted or dropped does nothing', async t => {
  const p = await subPage(t, {}, subState()), file = { name: 'a.png', size: 3, type: 'image/png', slice: () => ({ arrayBuffer: async () => new ArrayBuffer(3) }) };
  p.$('#chat-input').fire('paste', { clipboardData: { files: [file] } });
  assert.equal(p.$('#chat').fire('drop', { dataTransfer: { types: ['Files'], files: [file] } }).prevented, true, 'nor does the browser open it');
  await new Promise(setImmediate); p.draw();
  assert.deepEqual([p.sent.map(f => f.t), p.$('#chat-atts').kids.length], [['focus'], 0]);
});
test('its draft is its own', async t => {
  const kept = { 'cdash-draft:cdash-a': 'for the session' }, p = await subPage(t, { kept }, subState());
  assert.equal(p.$('#chat-input').value, '');
  p.type('half a word');
  assert.deepEqual(kept, { 'cdash-draft:cdash-a': 'for the session', 'cdash-draft:cdash-a/a1': 'half a word' });
  await p.open(subState());
  assert.equal(p.$('#chat-input').value, 'half a word');
  p.write('half a word more');
  assert.deepEqual(kept, { 'cdash-draft:cdash-a': 'for the session' });
});
test('the line above the field', async t => {
  const p = await subPage(t, {}, subState()), WAITS = 'The main session is waiting for this agent. You can write to it once it has finished.', ASKS = 'The main session needs your answer first.';
  globalThis.cdashChat.row({ name: 'cdash-a', title: 'Fix login', state: 'working' });
  p.type('typed before');
  for (const [what, sub, line, off, button, more] of [
    ['running', {}, null, false],
    ['running, by way of the main session', { to: 'main' }, null, false],
    ['finished', { running: false, to: 'main' }, 'This agent has finished. The main session will pass your message on.', false],
    ['finished, and takes it directly', { running: false }, null, false],
    ['the session waits for it', { to: 'no' }, WAITS, true],
    ['the session asks the user', { asking: true }, ASKS, true, true],
    ['both', { to: 'no', asking: true }, ASKS, true, true],
    ['the session has ended', { running: false, to: 'no' }, null, true, false, { ended: true }],
    ['the record cannot be read', { to: 'agent' }, null, true, false, { unreadable: true }],
  ]) {
    p.says(subState(sub, more));
    assert.deepEqual([p.$('#chat-sub').hidden ? null : p.$('#chat-sub-text').textContent, p.$('#chat-input').disabled, p.$('#chat-go').disabled, visible(p, '#chat-sub-main').length > 0], [line, off, off, !!button], what);
    assert.equal(p.$('#chat-input').value, 'typed before', `${what}: the text stays`);
  }
  p.says(subState({ asking: true }));
  p.$('#chat-form').requestSubmit();
  assert.deepEqual([p.messages(), p.went], [[], []]);
  p.$('#chat-sub-main').click();
  assert.deepEqual(p.went, ['main']);
});
test('a question or an error in the main session’s last reply is said above the field, which stays open', async t => {
  const p = await subPage(t, {}, subState()), FINISHED = 'This agent has finished. The main session will pass your message on.';
  const says = (need, sub, more) => { globalThis.cdashChat.row({ name: 'cdash-a', title: 'Fix login', state: 'needs', need }); p.says(subState(sub, more)); return [p.$('#chat-sub').hidden ? null : p.$('#chat-sub-text').textContent, p.$('#chat-input').disabled, visible(p, '#chat-sub-main').length > 0]; };
  assert.deepEqual(says('reply'), ['The main session asked you something.', false, true]);
  assert.deepEqual(says('error'), ['The main session stopped with an error.', false, true]);
  assert.deepEqual(says('reply', { running: false, to: 'main' }), ['The main session asked you something. ' + FINISHED, false, true]);
  assert.deepEqual(says('plan', { asking: true }), ['The main session needs your answer first.', true, true]);
  assert.deepEqual(says(undefined), [null, false, false]);
  assert.deepEqual(says('reply', {}, { ended: true }), [null, true, false]);
  assert.equal(p.$('#chat-title').textContent, 'Review auth code', 'the subagent’s title stays');
});
test('an ended one does not say that the session has ended: after /clear that goes on', async t => {
  const p = await subPage(t, {}, subState({ running: false, to: 'no' }, { ended: true }));
  const says = () => [p.$('#chat-banner').textContent, p.$('#chat-state').textContent, p.$('#chat-input').placeholder];
  assert.deepEqual(says(), ['This agent’s chat has ended.', 'Ended', 'Chat ended']);
  Object.assign(p.opts, { agent: null });
  await p.open({ t: 'state', ended: true });
  assert.deepEqual(says(), ['This session has ended.', 'Ended', 'Session ended']);
});
test('statuses', async t => {
  const p = await subPage(t, {}, subState()), last = () => p.mine().at(-1);
  p.write('directly');
  const [{ cid }] = p.messages(), one = (status, error) => ({ mail: [letter(cid, 'directly', status, error)] });
  assert.deepEqual(last(), ['directly', 'Sending…']);
  p.says({ t: 'ack', cid, status: 'sent' });
  assert.deepEqual(last(), ['directly', WAIT]);
  p.says(subState(one('sent')));
  assert.deepEqual(last(), ['directly', WAIT]);
  const unsure = 'No answer from OpenCode. It is not known whether this arrived.';
  p.says(subState(one('sent', unsure)));
  assert.deepEqual(last(), ['directly', unsure, 'Dismiss'], 'it may have arrived: no Send again');
  p.says(subState(one('refused', 'The agent stopped before reading it')));
  assert.deepEqual(last(), ['directly', 'The agent stopped before reading it', 'Edit', 'Send again', 'Dismiss']);
  p.says(wrote(1, 'steer', 'directly', { cid }), subState());
  assert.deepEqual(p.mine(), [['directly']], 'read after all, and then nothing more');

  p.says(subState({ to: 'main' }));
  p.write('by way of main');
  const second = p.messages()[1].cid;
  assert.deepEqual(last(), ['by way of main', PASS]);
  p.says({ t: 'ack', cid: second, status: 'sent' });
  assert.deepEqual(last(), ['by way of main', PASS]);
  p.says(subState({ to: 'main', mail: [letter(second, 'by way of main', 'passing')] }));
  assert.deepEqual(last(), ['by way of main', PASS]);
  p.says(subState({ to: 'main', mail: [letter(second, 'by way of main', 'passed')] }));
  assert.deepEqual(last(), ['by way of main', 'Passed on by the main session', 'Dismiss'], 'it stays when the main session has put it in other words');
  p.press('Dismiss'); p.draw();
  assert.deepEqual([p.mine(), p.sent.at(-1)], [[['directly']], { t: 'forget', cid: second }]);

  p.write('refused at once');
  p.says({ t: 'ack', cid: p.messages()[2].cid, status: 'refused', error: 'answer in Terminal first' });
  assert.deepEqual(last(), ['refused at once', 'Answer in Terminal first', 'Edit', 'Send again', 'Dismiss'], 'the same as one refused later');
});
test('no Send again and no "Not confirmed" while it waits, however long', async t => {
  const p = await subPage(t, {}, subState());
  p.write('one'); p.write('two'); p.write('three');
  const [one, two, three] = p.messages().map(f => f.cid), mail = [letter(one, 'one', 'sent'), letter(two, 'two', 'passing'), letter(three, 'three', 'passed')], waits = [['one', WAIT], ['two', PASS], ['three', 'Passed on by the main session', 'Dismiss']];
  p.says(...[one, two, three].map(cid => ({ t: 'ack', cid, status: 'sent' })), subState({ mail }));
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(3600000); p.draw();
    assert.deepEqual(p.mine(), waits);
    await p.lose();
    p.says({ t: 'hello', epoch: 'agent--1', first: 1, head: 0, tool: 'claude' }, subState({ mail }));
    t.mock.timers.tick(20000); p.draw();
    assert.deepEqual(p.mine(), waits, 'also over a new connection');
  }
  assert.equal(p.messages().length, 3, 'and nothing goes out by itself');
});
test('a message that may have arrived can be dismissed on every device', async t => {
  const unsure = subState({ mail: [letter('c1', 'one', 'sent', 'no answer'), letter('c2', 'two', 'sent')] }), p = await subPage(t, {}, unsure);
  assert.deepEqual(p.mine(), [['one', 'No answer', 'Dismiss'], ['two', WAIT]]);
  p.press('Dismiss'); p.draw();
  assert.deepEqual([p.mine(), p.sent.at(-1)], [[['two', WAIT]], { t: 'forget', cid: 'c1' }]);
  p.says({ ...unsure, usage: { cost: 1 } });  // it was on its way when Dismiss was tapped
  assert.deepEqual(p.mine(), [['two', WAIT]]);
});
test('one that the agent never answered is not confirmed after a new connection, and only the user’s own words send it again', async t => {
  const p = await subPage(t, {}, subState());
  p.write('lost');
  await p.lose();
  p.says({ t: 'hello', epoch: 'agent--1', first: 1, head: 0, tool: 'claude' }, subState());
  assert.deepEqual(p.mine(), [['lost', 'Sending…']]);
  t.mock.timers.tick(10000); p.draw();
  assert.deepEqual(p.mine(), [['lost', 'Not confirmed', 'Edit', 'Dismiss']], 'it may still arrive: no Send again');
  p.says(subState({ mail: [letter(p.messages()[0].cid, 'lost', 'sent')] }));
  assert.deepEqual(p.mine(), [['lost', WAIT]]);
});
test('back online a waiting message is there once, with the status in `mail`', async t => {
  const p = await subPage(t, {}, subState()), again = { t: 'hello', epoch: 'agent--1', first: 1, head: 0, tool: 'claude' };
  p.write('look');
  const [{ cid }] = p.messages(), mail = [letter(cid, 'look', 'passing')];
  await p.lose();  // before the answer came
  p.says(again, subState({ mail }));
  assert.deepEqual(p.mine(), [['look', PASS]]);
  await p.open(subState({ mail }));
  assert.deepEqual(p.mine(), [['look', PASS]], 'left and opened again');
  await p.lose();
  p.says({ ...again, head: 1 }, wrote(1, 'passed', 'look', { cid }), subState());
  assert.deepEqual(p.mine(), [['look']], 'read meanwhile');
  await p.open(subState({ mail: [letter('c9', 'failed while nobody looked', 'refused', 'The main session did not pass it on')] }));
  assert.deepEqual(p.mine(), [['failed while nobody looked', 'The main session did not pass it on', 'Edit', 'Send again', 'Dismiss']]);
});
test('a phone that slept offers no Send again for what was dealt with, or may have arrived, meanwhile', async t => {
  const p = await subPage(t, {}, subState({ mail: [letter('c1', 'refused', 'refused', 'no'), letter('c2', 'waits', 'sent')] })), anew = { t: 'hello', epoch: 'agent--1hub2', first: 40, head: 40, tool: 'claude' };
  p.write('no answer');
  await p.lose();
  p.says(anew, { ...reply, seq: 40 }, subState());
  t.mock.timers.tick(10000); p.draw();
  assert.deepEqual(p.mine(), [['no answer', 'Not confirmed', 'Edit', 'Dismiss']]);
});
test('Edit, Send again and Dismiss take a refused message off every device', async t => {
  const refused = subState({ mail: [letter('c1', 'one', 'refused', 'no'), letter('c2', 'two', 'refused', 'no'), letter('c3', 'three', 'refused', 'no')] }), p = await subPage(t, {}, refused);
  p.press('Edit'); p.draw();
  assert.deepEqual([p.$('#chat-input').value, p.sent.at(-1), p.mine().length], ['one', { t: 'forget', cid: 'c1' }, 2]);
  p.press('Send again'); p.draw();
  const [{ cid, text }] = p.messages();
  assert.deepEqual([text, cid === 'c2', p.sent.slice(-2).map(f => f.t), p.sent.at(-1).cid], ['two', false, ['send', 'forget'], 'c2']);
  p.says(refused);  // it was on its way when they were tapped
  assert.deepEqual(p.mine(), [['three', 'No', 'Edit', 'Send again', 'Dismiss'], ['two', 'Sending…']]);
  p.press('Dismiss'); p.draw();
  assert.deepEqual([p.sent.at(-1), p.mine().length], [{ t: 'forget', cid: 'c3' }, 1]);
  p.says(subState({ mail: [letter('c4', 'four', 'refused', 'no')] }));
  assert.equal(p.mine().length, 2);
  p.says(subState());
  assert.deepEqual(p.mine().map(([text]) => text), ['two'], 'dealt with on another device');
});
test('offline a refused message keeps its buttons; once the session has ended its text can still be had', async t => {
  const refused = subState({ mail: [letter('c1', 'one', 'refused', 'session ended')] }, { ended: true }), p = await subPage(t, {}, subState({ mail: refused.sub.mail }));
  p.socket.readyState = 3; p.socket.onclose({ code: 1006 }); p.draw();
  for (const label of ['Edit', 'Send again', 'Dismiss']) { p.press(label); p.draw(); }
  assert.deepEqual([p.mine().length, p.$('#chat-input').value, p.toasts], [1, '', ['Offline', 'Offline', 'Offline']]);
  t.mock.timers.tick(1000); await new Promise(setImmediate);
  p.says({ t: 'hello', epoch: 'agent--1', first: 1, head: 0, tool: 'claude' }, refused);
  assert.deepEqual(p.mine(), [['one', 'Session ended', 'Edit', 'Dismiss']], 'nothing can be sent any more');
  p.socket.onclose({ code: 4000 }); p.draw();
  p.press('Edit'); p.draw();
  assert.deepEqual([p.mine(), p.$('#chat-input').value], [[], 'one']);
});
test('an agent that knows nothing of subagents answers with the main chat: the page goes there, with no field for a moment', async t => {
  const p = await subPage(t, { kept: { 'cdash-draft:cdash-a/a1': 'for the subagent' } }), foot = p.$('#chat-foot'), hidden = [foot.hidden];
  p.says(wrote(1, 'typed', 'hi')); hidden.push(foot.hidden);
  p.write('x');
  p.says({ t: 'state', working: true }); hidden.push(foot.hidden);
  p.write('x');
  assert.deepEqual([hidden, p.went, p.messages()], [[true, true, true], ['main'], []]);
});
test('after a new connection nothing goes out before it has said whose chat it is', async t => {
  const p = await subPage(t, {}, subState());
  await p.lose();
  p.says({ t: 'hello', epoch: 'e2', first: 1, head: 0, tool: 'claude' });
  p.write('to the subagent');
  assert.deepEqual([p.messages(), p.toasts, p.$('#chat-input').value], [[], ['Offline'], 'to the subagent']);
  p.says({ t: 'state', working: true });
  assert.deepEqual([p.went, p.messages()], [['main'], []], 'the agent was replaced by an older one');
  p.says(subState());
  p.$('#chat-form').requestSubmit();
  assert.deepEqual(p.messages().map(f => f.text), ['to the subagent']);
});
test('a refused socket is dialled again, as in a session’s chat', async t => {
  const p = await subPage(t), first = p.socket;
  await p.lose();
  assert.deepEqual([p.$('#chat-banner').textContent, p.$('#chat-foot').hidden, p.socket === first], ['Reconnecting…', true, false]);
});
test('a subagent that cannot be opened gives way to the main chat; without a network it stays', async t => {
  let answer = async () => ({});
  const p = await subPage(t, { api: () => answer() }, subState()), hello = { t: 'hello', epoch: 'agent--1', first: 1, head: 0, tool: 'claude' };
  const refuse = async times => { while (times--) { p.socket.onclose({ code: 1006 }); await new Promise(setImmediate); t.mock.timers.tick(10000); await new Promise(setImmediate); p.draw(); } };
  const nothing = why => assert.deepEqual([p.went, p.toasts, p.$('#chat-banner').textContent], [[], [], 'Reconnecting…'], why);
  answer = async () => { throw new Error('no answer'); };
  await refuse(5);
  nothing('nobody is there');
  const late = [];
  answer = () => new Promise(done => late.push(done));
  await refuse(5);
  for (const done of late) done({});
  await new Promise(setImmediate); p.draw();
  nothing('the network is back, and all it held up comes at once');
  answer = async () => ({});
  await refuse(2);
  p.says(hello, subState());
  await refuse(2);
  nothing('opened in between');
  await refuse(1);
  assert.deepEqual([p.went, p.toasts], [['main'], ['This agent could not be opened.']]);

  Object.assign(p.opts, { agent: null });
  await p.open({ t: 'state' });
  await refuse(5);
  assert.deepEqual([p.went.length, p.toasts.length], [1, 1], 'the main chat dials on');
});
for (const [what, wrote] of [['a draft', p => p.type('half a thought')], ['a message without an answer', p => p.write('not confirmed')]]) test(`${what} for a subagent that cannot be opened stays on the screen`, async t => {
  const p = await subPage(t, { api: async () => ({}) }, subState());
  wrote(p);
  for (let times = 4; times--;) { p.socket.onclose({ code: 1006 }); await new Promise(setImmediate); t.mock.timers.tick(10000); await new Promise(setImmediate); }
  assert.deepEqual([p.went, p.toasts], [[], ['This agent could not be opened.']]);
});
test('an older page that was asked for before a rewind is dropped, and asked for anew', async t => {
  const says = (seq, text) => ({ seq, ev: { type: 'assistant', message: { id: 'm' + seq, content: [{ type: 'text', text }] } } }), ev = (...e) => ({ t: 'ev', ...says(...e) });
  const p = fakePage(t), log = p.$('#chat-log'), shown = () => log.kids.filter(k => k.classList.contains('chat-text')).map(k => k.textContent.replace(/<[^>]*>|\n/g, ''));
  log.clientHeight = 100;
  await p.open({ t: 'hello', epoch: 'e1', first: 40, head: 40, tool: 'claude', reset: true }, ev(40, 'cut'), { t: 'state' });
  p.says({ t: 'hello', epoch: 'e2', first: 30, head: 30, tool: 'claude', reset: true }, ev(30, 'latest'), { t: 'state' });
  p.says({ t: 'page', events: [says(39, 'cut too')], more: true });
  assert.deepEqual([shown(), p.sent.filter(f => f.t === 'page').map(f => f.before)], [['latest'], [40, 30]]);
  p.says({ t: 'page', events: [says(29, 'older')], more: false });
  assert.deepEqual(shown(), ['older', 'latest']);
});
test('a finished subagent’s last call without a result does not spin on the page', async t => {
  const p = await subPage(t, {}, { t: 'ev', seq: 1, ev: { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 9' } }] } } }, subState());
  assert.deepEqual(p.lines().map(l => [l.kids[0].className, l.textContent]), [['chat-spinner', 'Running sleep 9']]);
  p.says(subState({ running: false }));
  assert.deepEqual(p.lines().map(l => [l.kids[0].className, l.textContent]), [['chat-tool-dot', 'Ran sleep 9']]);
});
test('no row can be rewound, and there is no End session under the last reply', async t => {
  const p = await subPage(t, {}, wrote(1, 'passed', 'hi'), { ...reply, seq: 2 }, subState({ running: false }));
  p.$('#chat-log').kids[0].click(); p.draw();
  assert.match(p.$('#chat-log').kids[0].textContent, /Copy$/);
  assert.deepEqual([p.$('#chat-log').lastChild.className, p.$('#chat-log').lastChild.hidden], ['chat-end', true]);
});
test('a subagent’s own subagents open from its lines and from the number in its bar', async t => {
  const p = await subPage(t, {}, called(1, 't1', 'Nested', 5), told(2, 'started', 'b2', 5, { call: 't1', title: 'Nested' }), subState({}, { tasks: [{ id: 'b2', kind: 'agent', title: 'Nested', started: ago(5) }] }));
  p.lines()[0].click();
  p.$('#chat-running').click();
  assert.equal(p.$('#chat-running').textContent, '1 running');
  p.choose('Nested');
  assert.deepEqual(p.went, ['b2', 'b2']);
});
test('the second tap of two presses nothing in the chat that took the place of the other', async t => {
  let now = 5000;
  t.mock.method(performance, 'now', () => now);
  const tap = p => p.$('#chat').fire('click', { detail: 1, target: p.$('#chat-close') }).prevented === true;
  const p = fakePage(t, { left: 'a1' });
  p.$('#chat').append(p.$('#chat-close'));
  await p.open({ t: 'state' });
  now += 300;
  assert.equal(tap(p), true, '← in a subagent’s chat: only one step');
  now += 400;
  assert.equal(tap(p), false);
  Object.assign(p.opts, { left: null, agent: 'a1' });
  await p.open(subState());
  assert.equal(tap(p), true, 'on the line: not into another of the subagent’s own');
  Object.assign(p.opts, { agent: null });
  await p.open({ t: 'state' });
  assert.equal(tap(p), false, 'from the list: home/home.js sees to that');
});
test('a held Enter presses one button: not ← in the chat that a line has opened', async t => {
  const p = await subPage(t, {}, called(1, 't1', 'Nested', 5), subState()), line = p.lines()[0], held = (target, repeat = true) => p.$('#chat').fire('keydown', { key: 'Enter', repeat, target }).prevented === true;
  assert.deepEqual([held(line), held(line, false), held(p.$('#chat-input'))], [true, false, false], 'a field goes on');
  const [bar, older] = [p.$('#chat-find'), Object.assign(p.$('#chat-find-up'), { tag: 'button' })];
  bar.append(older);
  assert.equal(held(older), false, 'through the matches it goes on, one after the other');
});
test('back in the chat it was opened from, its line is in sight and has the focus', async t => {
  const beta = p => p.lines()[1], back = (p, ...frames) => p.open(...TWO, { t: 'state', working: true, tasks: RUNS, ...frames[0] });
  const p = fakePage(t, { openAgent() {}, left: 'a2' }), close = p.$('#chat-close');
  close.focus();
  await back(p);
  assert.ok(p.focused() === beta(p) && beta(p).seen === 1);
  close.focus();
  p.says({ t: 'state', working: true, tasks: [] });
  assert.deepEqual([p.focused() === close, beta(p).seen], [true, 1], 'once');
  p.$('#chat-input').focus();
  await back(p);
  assert.deepEqual([p.focused() === p.$('#chat-input'), beta(p).seen], [true, undefined], 'not when the user has gone on');
  close.focus();
  await back(p, { asks: [{ id: 'q1', kind: 'question', questions: [] }] });
  assert.deepEqual([p.focused() === beta(p), beta(p).seen], [false, undefined], 'nor when the session needs an answer: that stands at the end');
  close.focus();
  p.opts.left = 'gone';
  await back(p);
  assert.equal(p.focused(), close, 'a line that is not loaded');
});

/* ---------- To a subagent and back ---------- */
// From the open chat to the one of `agent`, or back with `left`, as home.js does it.
const goTo = async (p, agent, left, ...frames) => { Object.assign(p.opts, { agent, left }); await p.open(...frames); };
const replied = (seq, text) => ({ t: 'ev', seq, ev: { type: 'assistant', uuid: 'r' + seq, message: { id: 'r' + seq, content: [{ type: 'text', text }] } } });

test('what is typed into a card outlives a look at a subagent', async t => {
  const ask = { t: 'state', waiting: true, asks: [{ id: 'q1', kind: 'question', questions: [{ id: 'a', question: 'Which key?', options: [], other: true }] }] };
  const p = fakePage(t), field = () => p.$('#chat-cards').querySelectorAll('*').find(k => k.tag === 'input');
  await p.open(ask);
  field().value = 'the old one';
  field().oninput();
  await goTo(p, 'a1', null, subState({ asking: true }));
  await goTo(p, null, 'a1', ask);
  assert.equal(field().value, 'the old one');
});
test('back from a subagent the main chat catches up from where it was, with my messages', async t => {
  const p = fakePage(t, { openAgent() {} });
  await p.open(...TWO, { t: 'state' });
  const head = Math.max(...TWO.map(f => f.seq ?? 0));
  p.write('refused before');
  p.says({ t: 'ack', cid: p.messages()[0].cid, status: 'refused', error: 'Clear the Terminal input first' });
  p.write('on its way');
  await goTo(p, 'a2', null, subState());
  assert.deepEqual(p.mine(), [], 'they are not the subagent’s');
  Object.assign(p.opts, { agent: null, left: 'a2' });
  await p.open({ t: 'state' });
  assert.equal(p.socket.url, `ws://agent/api/chat?name=cdash-a&after=${head}&epoch=agent--1`);
  assert.deepEqual(p.mine().map(m => m[0]), ['refused before', 'on its way']);
  assert.match(p.mine()[0][1], /Clear the Terminal input first/);
  // It had arrived, and much was said since: no Send again.
  p.says({ t: 'ev', seq: head + 1, ev: { type: 'user', uuid: 'u9', cid: p.messages()[1].cid, message: { role: 'user', content: 'on its way' } } });
  t.mock.timers.tick(60000);
  p.draw();
  assert.deepEqual(p.mine().filter(m => m[0] === 'on its way'), [['on its way']]);
});
test('back from a subagent its line is in sight at once, and the late answer does not pull the user there again', async t => {
  const p = fakePage(t, { openAgent() {} });
  await p.open(...TWO, { t: 'state' });
  await goTo(p, 'a2', null, subState());
  Object.assign(p.opts, { agent: null, left: 'a2' });
  p.$('#chat-close').focus();
  const opened = p.open();
  p.draw();
  const beta = p.lines()[1];
  assert.deepEqual([p.focused() === beta, beta.seen], [true, 1], 'before the agent has answered');
  await opened;
  p.says({ t: 'state' });
  assert.equal(beta.seen, 1);
});
test('half a reply that was streamed before is not joined to its end', async t => {
  const p = fakePage(t);
  await p.open({ t: 'state', working: true }, { t: 'delta', id: 'r1', text: 'Delete the old table ' });
  await goTo(p, 'a1', null, subState());
  await goTo(p, null, 'a1', { t: 'state', working: true }, { t: 'delta', id: 'r1', text: 'after the backup.' });
  assert.doesNotMatch(p.$('#chat-log').textContent, /Delete/);
});
test('files that wait in the main chat are still there after a look at a subagent', async t => {
  const p = fakePage(t);
  await p.open({ t: 'state', held: [{ id: 'h1', cid: 'x', text: 'See the file', files: [{ id: 'f1', name: 'shot.txt', kind: 'file' }] }] });
  p.$('#chat-held').querySelectorAll('*').find(k => k.dataset.op === 'edit').click();  // back in the field, with its file
  p.says({ t: 'state' });
  await goTo(p, 'a1', null, subState());
  await goTo(p, null, 'a1', { t: 'state' });
  p.$('#chat-form').requestSubmit();
  assert.deepEqual(p.messages().map(m => [m.text, m.files]), [['See the file', ['f1']]]);
});
test('a file that was still on its way stays with the message, and is not taken for sent', async t => {
  const p = fakePage(t), file = { name: 'notes.pdf', size: 3, type: 'application/pdf', slice: () => ({ arrayBuffer: async () => new ArrayBuffer(3) }) };
  await p.open({ t: 'state' });
  p.$('#chat-input').fire('paste', { clipboardData: { files: [file] } });
  await goTo(p, 'a1', null, subState());
  assert.equal(p.$('#chat-atts').kids.length, 0, 'it is not the subagent’s');
  await goTo(p, null, 'a1', { t: 'state' });
  p.draw();
  assert.match(p.$('#chat-atts').textContent, /notes\.pdf/);
  p.write('What does it say?');
  assert.deepEqual(p.messages(), [], 'nothing goes out without it');
});
test('back from a subagent, a question that came meanwhile comes before the line, and one from before does not', async t => {
  const p = fakePage(t, { openAgent() {} }), asks = since => globalThis.cdashChat.row({ name: 'cdash-a', title: 'Fix login', state: 'needs', need: 'reply', since });
  const seen = async (before, press) => {
    await goTo(p, null, null, ...TWO, { t: 'state' });
    if (before) asks(before);
    await goTo(p, 'a2', null, subState());
    if (press) p.$('#chat-sub-main').click();
    Object.assign(p.opts, { agent: null, left: 'a2' });
    p.$('#chat-close').focus();
    const opened = p.open();
    asks(2);
    p.draw(); await opened;
    const line = p.lines()[1];
    globalThis.cdashChat.close();
    return !!line.seen;
  };
  p.opts.openMain = () => {};
  assert.deepEqual([await seen(null), await seen(1), await seen(2), await seen(2, true)], [false, false, true, false], 'the button always leads to the question');
});
test('another session, or the same one opened from the list, starts anew', async t => {
  const p = fakePage(t);
  await p.open(replied(1, 'hello'), { t: 'state' });
  await goTo(p, 'a1', null, subState());
  globalThis.cdashChat.close();
  await goTo(p, null, 'a1', { t: 'state' });
  assert.equal(p.socket.url, 'ws://agent/api/chat?name=cdash-a');
});

test('the setup guide of a schedule is known by its first words, and nothing else is', () => {
  const guide = readFileSync(new URL('../crates/agent/src/schedule/guide.md', import.meta.url), 'utf8');
  assert.equal(isGuide(guide), true, 'view.js and guide.md begin alike');
  for (const text of [undefined, '', 'Read this: ' + guide, 'This is a run of the schedule "Client data", due at 03:00. '.repeat(200)]) assert.equal(isGuide(text), false);
});
