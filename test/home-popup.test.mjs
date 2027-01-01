import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Just enough DOM for the menu: a tree, attributes, focus, and a box for what has to be placed.
let active = null, watch = null;
class El {
  constructor(tag) { Object.assign(this, { tagName: tag.toUpperCase(), children: [], attrs: {}, hidden: false, rect: { left: 0, top: 0, right: 0, bottom: 0 }, offsetWidth: 0, offsetHeight: 0, isConnected: true, textContent: '' }); }
  set innerHTML(_) { throw new Error('labels go in as text'); }
  style = { setProperty(k, v) { this[k] = v; } };
  classes = new Set();
  classList = { add: c => this.classes.add(c), remove: c => this.classes.delete(c), contains: c => this.classes.has(c) };
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  append(...c) { this.children.push(...c); for (const x of c) x.parent = this; }
  replaceChildren(...c) { this.children = []; this.append(...c); }
  remove() { const { children } = this.parent; children.splice(children.indexOf(this), 1); if (active === this) active = null; }
  insertBefore(c, at) { this.children.splice(at ? this.children.indexOf(at) : this.children.length, 0, c); c.parent = this; }
  get lastChild() { return this.children.at(-1); }
  querySelectorAll() { return this.children.flatMap(c => c.attrs.role === 'menuitem' ? [c] : c.querySelectorAll()); }
  getBoundingClientRect() { return this.rect; }
  getClientRects() { return this.isConnected && !this.hidden ? [this.rect] : []; }
  focus() { if (active !== this) { const old = active; active = this; old?.onblur?.(); } }
  click() { this.onclick?.(); ids.popup.onclick?.(); }
}
const ids = { popup: new El('div'), 'popup-veil': new El('div'), say: new El('div') };
ids.popup.hidden = ids['popup-veil'].hidden = true;
const listeners = {};
let now = 0, timers = [], tidied = 0;
// The steps of the page: Back takes one away and says so.
const steps = [{ tab: null }];
const goBack = () => { steps.pop(); listeners.popstate(); };
Object.assign(globalThis, {
  innerHeight: 800,
  history: { get state() { return steps.at(-1); }, pushState(s) { steps.push(s); } },
  cdashHome: { tidy() { tidied++; if (menu.hidden && Object.keys(steps.at(-1)).at(-1) === 'menu') goBack(); } },
  document: {
    get activeElement() { return active; }, body: new El('body'), documentElement: { clientWidth: 400 },
    getElementById: id => ids[id], createElement: tag => new El(tag),
    addEventListener: (type, fn) => { listeners[type] = fn; },
  },
  addEventListener: (type, fn) => { listeners[type] = fn; },
  MutationObserver: class { constructor(fn) { this.fn = fn; } observe(_, o) { watch = this; this.options = o; } disconnect() { if (watch === this) watch = null; } },
  setTimeout: (fn, ms = 0) => { const t = { fn, at: now + ms }; timers.push(t); return t; },
  clearTimeout: t => { timers = timers.filter(x => x !== t); },
});
performance.now = () => now;
const advance = ms => { now += ms; for (const t of timers.filter(t => t.at <= now)) { timers = timers.filter(x => x !== t); t.fn(); } };

await import('../public/home/popup.js');
const { open, close, sure, update } = globalThis.cdashPopup;
const menu = ids.popup, veil = ids['popup-veil'];
const anchor = (rect = { left: 300, top: 100, right: 344, bottom: 144 }) => Object.assign(new El('button'), { rect });
const rows = () => menu.querySelectorAll();
const press = (key, over = {}) => {
  const e = { repeat: false, key, stopped: false, prevented: false, preventDefault() { e.prevented = true; }, stopPropagation() { e.stopped = true; }, ...over };
  listeners.keydown(e);
  return e;
};
test.beforeEach(() => { close(); advance(0); active = null; timers = []; });

test('it has a step in the history: Back closes the menu, and what closes it otherwise takes the step along', () => {
  const a = anchor();
  let opened = 0;
  open(a, [{ label: 'x' }]);
  assert.deepEqual(steps, [{ tab: null }, { tab: null, menu: true }]);
  goBack();
  assert.deepEqual([menu.hidden, active === a, steps.length], [true, true, 1]);
  advance(0);
  assert.equal(steps.length, 1, 'and no other step goes');
  open(a, [{ label: 'x' }]); open(anchor(), [{ label: 'y' }]); advance(0);
  assert.deepEqual([menu.hidden, steps.length], [false, 2], 'the next menu takes the step over');
  press('Escape'); advance(0);
  assert.equal(steps.length, 1);
  open(a, [{ label: 'Rename', run: () => { opened++; steps.push({ ...steps.at(-1), rename: true }); } }]);
  const before = tidied;
  rows()[0].click();
  assert.deepEqual([opened, tidied], [1, before], 'the row does its thing at once, and only then the history is looked at');
  advance(0);
  assert.deepEqual([tidied, steps.length], [before + 1, 3]);
  steps.length = 1;
});

test('a confirm item arms, waits 400 ms for the second tap, and runs once', () => {
  let runs = 0;
  const a = anchor();
  open(a, [{ label: 'End session', confirm: 'End it?', danger: true, run: () => { runs++; assert.equal(menu.hidden, true, 'closed before it runs'); } }]);
  const [end] = rows();
  end.click();
  assert.equal(end.textContent, 'End it?');
  assert.ok(end.classes.has('armed'));
  assert.equal(menu.hidden, false);
  advance(399); end.click();
  assert.equal(runs, 0, 'a double tap does nothing');
  advance(1); end.click();
  assert.equal(runs, 1);
  assert.equal(active, a);
});

test('an armed item is itself again after 3 s, and after the focus leaves it', () => {
  let runs = 0;
  open(anchor(), [{ label: 'Stop', confirm: 'Sure?', run: () => runs++ }, { label: 'Other' }]);
  const [stop] = rows();
  stop.click(); advance(2999);
  assert.equal(stop.textContent, 'Sure?');
  advance(1);
  assert.equal(stop.textContent, 'Stop');
  assert.ok(!stop.classes.has('armed'));
  stop.click(); press('ArrowDown');
  assert.equal(stop.textContent, 'Stop');
  advance(500); stop.click();
  assert.equal(runs, 0, 'it has to be armed again first');
});

test('arrows, Home and End move over the items but not the note or the line', () => {
  open(anchor(), [{ note: 'storefront' }, { label: 'One' }, '-', { label: 'Two', off: true, run: () => assert.fail('off') }, { label: 'Three' }]);
  const at = () => active.textContent;
  assert.equal(at(), 'One');
  assert.deepEqual(['ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowUp', 'Home', 'End'].map(k => (press(k), at())), ['Two', 'Three', 'One', 'Three', 'One', 'Three']);
  const two = rows()[1];
  assert.equal(two.attrs['aria-disabled'], 'true');
  two.click();
  assert.equal(menu.hidden, false);
});

test('Escape, the veil, Tab and a second tap on the anchor close it, and focus goes back', () => {
  const a = anchor();
  for (const shut of [() => assert.ok(press('Escape').stopped, 'Escape goes no further'), () => veil.onclick(), () => assert.ok(!press('Tab').prevented), () => open(a, [{ label: 'x' }])]) {
    open(a, [{ label: 'x' }]);
    assert.equal(menu.hidden, false);
    assert.equal(veil.hidden, false, 'the veil takes the touch outside');
    assert.equal(a.attrs['aria-expanded'], 'true');
    assert.equal(a.attrs['aria-haspopup'], 'menu');
    shut();
    assert.equal(menu.hidden, true);
    assert.equal(veil.hidden, true);
    assert.equal(a.attrs['aria-expanded'], 'false');
    assert.equal(active, a);
  }
  assert.ok(!press('ArrowDown').prevented, 'keys are left alone while closed');
});

test('one menu at a time, and it goes with its anchor or a resize', () => {
  const a = anchor(), b = anchor();
  open(a, [{ label: 'a' }]); open(b, [{ label: 'b' }]);
  assert.equal(a.attrs['aria-expanded'], 'false');
  assert.deepEqual(rows().map(r => r.textContent), ['b']);
  watch.fn();
  assert.equal(menu.hidden, false, 'other changes of the page leave it open');
  b.isConnected = false; watch.fn();
  assert.equal(menu.hidden, true);
  assert.equal(watch, null);
});

test('it goes with an anchor that gets hidden, as the chat’s does', () => {
  const a = anchor();
  open(a, [{ label: 'a' }]);
  assert.deepEqual(watch.options.attributeFilter, ['hidden']);
  a.hidden = true; watch.fn();
  assert.equal(menu.hidden, true);
  open(a, [{ label: 'a' }]);
  assert.equal(menu.hidden, true, 'nor does it open for one');
});

test('a resize places it again, a phone’s keyboard folds as it opens', () => {
  const a = anchor();
  open(a, [{ label: 'a' }]);
  a.rect = { left: 0, top: 500, right: 344, bottom: 544 };
  listeners.resize();
  assert.equal(menu.hidden, false);
  assert.equal(menu.style['--y'], '548px');
  a.hidden = true; listeners.resize();
  assert.equal(menu.hidden, true, 'unless the anchor went with the new size');
});

test('it goes when a scroll moves the anchor, and only then', () => {
  const a = anchor();
  const moveTo = top => { a.rect = { ...a.rect, top, bottom: top + 44 }; };
  const scroll = holds => listeners.scroll({ target: { contains: n => holds && n === a } });
  open(a, [{ label: 'a' }]);
  scroll(true);
  assert.equal(menu.hidden, false, 'a fixed bar stays where it is while the page behind scrolls');
  moveTo(100.6); scroll(true);
  assert.equal(menu.hidden, false, 'less than a pixel is rounding');
  moveTo(300); listeners.resize(); scroll(true);
  assert.equal(menu.hidden, false, 'a taller window moved it, and the menu went along');
  moveTo(260); scroll(false);
  assert.equal(menu.hidden, false, 'something else scrolled');
  scroll(true);
  assert.equal(menu.hidden, true);
});

test('a held key does its thing once: no reopening, and Escape goes no further', () => {
  const a = anchor();
  for (const key of ['Enter', 'Escape']) {
    open(a, [{ label: 'x' }]);
    press(key);
    close();
    const again = press(key, { repeat: true });
    assert.ok(again.prevented && again.stopped, key);
    assert.ok(!press(key).prevented, 'a new press is its own');
    assert.ok(!press(key, { repeat: true }).prevented, 'and so are its repeats');
  }
});

// A press as a browser reports it, on something in `layer`. Returns which of its events the page got.
const all = ['pointerdown', 'mousedown', 'click'];
let clock = 0;
// `id` is the pointer's: a mousedown never has one, and Safari's click has none either.
function tap(layer, { x = 30, y = 40, detail = 1, id = 1, safari = false, types = all, during = () => {}, target = { closest: () => layer } } = {}) {
  const got = [];
  for (const type of types) {
    let through = true, prevented = false;
    listeners[type]({ type, detail: type === 'pointerdown' ? 0 : detail, pointerId: type === 'mousedown' || type === 'click' && safari ? undefined : id, clientX: x, clientY: y, timeStamp: clock, target, preventDefault() { prevented = true; }, stopImmediatePropagation() { through = false; } });
    assert.equal(prevented, !through, 'what is stopped does nothing by itself either: no link, no focus');
    if (through) got.push(type);
    if (type === 'pointerdown') during();
  }
  return got;
}
test('the second tap of two reaches nothing where the first one has closed what lay on top', () => {
  const layer = () => { const el = new El('div'); el.on = true; el.matches = () => el.on; return el; };
  const after = (ms, how, shut = l => { l.hidden = true; }) => { clock += 10000; const l = layer(); assert.deepEqual(tap(l), all, 'the first one counts'); shut(l); clock += ms; return tap(null, how); };
  assert.deepEqual(after(80), []);
  assert.deepEqual(after(599), []);
  assert.deepEqual(after(450, { x: 58, y: 78 }), [], 'a finger does not come down twice on the same spot');
  assert.deepEqual(after(450, {}, l => { l.isConnected = false; }), []);
  assert.deepEqual(after(450, {}, l => { l.on = false; }), [], 'the panel is there and not open');
  assert.deepEqual(after(600), all, 'later it is meant');
  assert.deepEqual(after(80, { x: 79 }), all, 'and elsewhere at once');
  assert.deepEqual(after(80, {}, () => {}), all, 'or when all is still there');
  assert.ok(after(80, { detail: 0 }).includes('click'), 'a click by a key or by a script always counts');
});
test('a Terminal, a browser view and a site lie on top too', () => {
  for (const id of ['#term', '#browser', '#site']) {
    clock += 10000;
    const layer = new El('div');
    layer.matches = sel => !layer.hidden && /:is\((.*)\):not\(\[hidden\]\)/.exec(sel)[1].split(', ').includes(id);
    const target = { closest: sel => layer.matches(sel) ? layer : null };
    assert.deepEqual(tap(layer, { target }), all, id);
    layer.hidden = true;
    clock += 80;
    assert.deepEqual(tap(null), [], id);
  }
});
test('a held second press, a third tap, and one that comes while the first is still closing', () => {
  const l = new El('div');
  l.matches = () => true;
  clock += 10000; tap(l); l.hidden = true;
  clock += 500;
  assert.deepEqual(tap(null, { during: () => { clock += 300; } }), [], 'it is the press that counts, not the release');
  l.hidden = false;
  clock += 10000; tap(l); l.hidden = true;
  clock += 250; assert.deepEqual(tap(null), []);
  clock += 250; assert.deepEqual(tap(null), [], 'the third');
  clock += 250; assert.deepEqual(tap(null), all, 'the time runs from the first');
  l.hidden = false;
  clock += 10000; tap(l); clock += 80;
  assert.deepEqual(tap(null, { during: () => { l.hidden = true; } }), ['pointerdown'], 'gone between press and click');
  clock += 10000; tap(null); clock += 80;
  assert.deepEqual(tap(null), all, 'on the page itself two taps are two');
});
test('a second press stops its own click there, and no other', () => {
  const l = new El('div'), down = ['pointerdown'], up = ['mousedown', 'click'], far = { x: 300, y: 400 };
  l.matches = () => true;
  const closing = how => { l.hidden = false; clock += 10000; tap(l, how); l.hidden = true; clock += 80; };
  for (const safari of [false, true]) {
    closing({ id: 5, safari });
    assert.deepEqual(tap(null, { id: 6, types: down }), [], 'a finger stays down on the spot');
    assert.deepEqual(tap(null, { id: 1, safari, ...far }), all, 'the mouse clicks far away');
    assert.deepEqual(tap(null, { id: 6, safari, types: up }), [], 'the finger goes up');
    closing({ id: 7, safari });
    tap(null, { id: 8, types: down });
    assert.deepEqual(tap(null, { id: 8, safari, types: ['click'], ...far }), ['click'], 'a click elsewhere is no second one');
    closing({ id: 9, safari });
    tap(null, { id: 10, types: down });
    listeners.pointercancel({ type: 'pointercancel', pointerId: 10 });
    clock += 5000;
    assert.deepEqual(tap(null, { id: 0, safari, types: ['click'] }), ['click'], 'a swipe from the spot ends without a click: the next one, by a screen reader, counts');
  }
});
test('the second tap of two reaches nothing in a menu that has taken the place of the one it was meant for', () => {
  const a = anchor();
  menu.matches = () => true;
  clock += 10000;
  open(a, [{ label: '2 running', run: () => open(a, [{ label: 'Alpha loop' }]) }]);
  assert.deepEqual(tap(menu), all);
  rows()[0].click();
  assert.deepEqual([menu.hidden, rows()[0].textContent], [false, 'Alpha loop']);
  clock += 80;
  assert.deepEqual(tap(menu), []);
  clock += 600;
  assert.deepEqual(tap(menu), all, 'later it is meant');
});
test('a press on the veil keeps the focus, a middle click on a link runs', () => {
  let runs = 0, kept = false;
  open(anchor(), [{ label: 'l', href: 'https://example.test/s', run: () => runs++ }]);
  veil.onmousedown({ preventDefault: () => { kept = true; } });
  assert.ok(kept);
  const [link] = rows();
  link.onauxclick({ button: 2 });
  assert.equal(runs, 0);
  link.onauxclick({ button: 1 });
  assert.equal(runs, 1);
  assert.equal(menu.hidden, true);
});

test('the second step is said aloud, and unsaid', () => {
  const b = new El('button');
  sure(b, { label: 'End session', confirm: 'End it?', run() {} });
  b.click();
  assert.equal(ids.say.textContent, 'End it?');
  advance(3000);
  assert.equal(ids.say.textContent, '');
});

test('sure again on an armed button disarms it, and the old 3 s cannot turn one tap into two', () => {
  let runs = 0;
  const b = new El('button');
  const step = confirm => sure(b, { label: 'End session', confirm, run: () => runs++ });
  step('End it?');
  b.click(); advance(2000);
  step('End it, and what still runs?');
  assert.equal(b.textContent, 'End session');
  assert.ok(!b.classes.has('armed'));
  b.click(); advance(1500);
  assert.equal(b.textContent, 'End it, and what still runs?', 'the old timer is gone');
  assert.ok(b.classes.has('armed'));
  assert.equal(runs, 0);
});

// What a row says: a spinner, the title and the time, or only words.
const said = el => el.children.length ? el.children.slice(1).map(c => c.textContent).join(' ') : el.textContent;
test('a row with a time shows that it runs, as text', () => {
  open(anchor(), [{ label: '<b>Alpha</b>', time: '5s' }, { note: 'npm test', time: '' }, { note: 'plain' }]);
  assert.deepEqual(menu.children.map(el => [el.tagName, ...el.children.map(c => c.className)]), [['BUTTON', 'chat-spinner', 'popup-title', 'popup-time'], ['P', 'chat-spinner', 'popup-title', 'popup-time'], ['P']]);
  assert.deepEqual(menu.children.map(said), ['<b>Alpha</b> 5s', 'npm test ', 'plain']);
});
test('an open menu takes new rows without losing the focused one', () => {
  const ran = [], agent = (id, time, label = 'Alpha') => ({ id, label, time, run: () => ran.push(id) }), shell = time => ({ id: 'b1', note: 'npm test', time });
  open(anchor(), [agent('a1', '9s'), agent('a2', '3s'), shell('1s')]);
  press('ArrowDown');
  const second = active, now = () => menu.children.map(said);
  update([agent('a1', '10s'), agent('a2', '4s'), shell('2s')]);
  assert.deepEqual([now(), active === second], [['Alpha 10s', 'Alpha 4s', 'npm test 2s'], true]);
  update([agent('a2', '5s'), shell('3s'), agent('a3', '0s', 'Gamma')]);
  assert.deepEqual(now(), ['Alpha 5s', 'npm test 3s', 'Gamma 0s']);
  assert.ok(active === second && rows()[0] === second, 'the same button, so a press that has begun counts too');
  update([agent('a0', '1m 00s', 'First'), agent('a2', '6s'), agent('a3', '1s', 'Gamma')]);
  assert.deepEqual([now(), active === second], [['First 1m 00s', 'Alpha 6s', 'Gamma 1s'], true]);
  update([agent('a0', '1m 01s', 'First'), agent('a3', '2s', 'Gamma')]);
  assert.equal(said(active), 'Gamma 2s', 'the focused one has ended: the next one has the focus');
  update([{ note: 'Nothing is running.' }]);
  assert.deepEqual([now(), active === menu, menu.hidden], [['Nothing is running.'], true, false]);
  update([agent('a4', '0s')]);
  rows()[0].click();
  assert.deepEqual([ran, menu.hidden], [['a4'], true]);
  update([agent('a5', '0s')]);
  assert.deepEqual([now(), menu.hidden], [['Alpha 0s'], true], 'a closed one stays closed');
});
test('who opened a menu is told once when it closes, whatever closed it', () => {
  const a = anchor(), b = anchor(), closed = [], show = (at, name) => open(at, [{ label: 'x' }], () => closed.push(name));
  assert.equal(show(a, 'a'), true);
  show(b, 'b');
  assert.deepEqual(closed, ['a'], 'another menu');
  press('Escape');
  assert.deepEqual(closed, ['a', 'b']);
  b.hidden = true;
  assert.ok(!show(b, 'never opened'));
  open(a, [{ label: 'x' }]); close();
  assert.deepEqual(closed, ['a', 'b']);
});

test('labels are text, links are links, and run goes with the link', () => {
  let runs = 0;
  open(anchor(), [{ label: '<img src=x>', href: 'https://example.test/s', run: () => runs++ }, { note: '<b>n</b>' }]);
  const [link] = rows();
  assert.equal(link.tagName, 'A');
  assert.deepEqual([link.textContent, link.href, link.target, link.rel], ['<img src=x>', 'https://example.test/s', '_blank', 'noopener']);
  assert.equal(menu.children[1].textContent, '<b>n</b>');
  link.click();
  assert.equal(runs, 1);
  assert.equal(menu.hidden, true);
});

test('a row with `also` has a second item at its end, and each runs its own action', () => {
  const ran = [];
  const items = [{ label: 'JupyterLab  8888', run: () => ran.push('open'), also: { label: 'Close', run: () => ran.push('close') } }, { label: 'Other port…' }];
  const a = anchor();
  open(a, items);
  const [site, shut] = rows();
  assert.deepEqual(rows().map(r => [r.textContent, r.attrs.role]), [['JupyterLab  8888', 'menuitem'], ['Close', 'menuitem'], ['Other port…', 'menuitem']]);
  assert.deepEqual([menu.children[0].children, menu.children[0].attrs.role], [[site, shut], 'none'], 'one row, and the menu still owns both');
  assert.equal(shut.attrs['aria-label'], 'Close JupyterLab  8888', 'read out, it says which');
  press('ArrowDown');
  assert.equal(active, shut, 'the arrow keys reach it');
  shut.click();
  assert.deepEqual([ran, menu.hidden], [['close'], true]);
  open(a, items);
  rows()[0].click();
  assert.deepEqual(ran, ['close', 'open']);
});

test('the menu stays inside the window for an anchor at any edge', () => {
  menu.offsetWidth = 240; menu.offsetHeight = 200;
  const place = rect => { close(); open(anchor(rect), [{ label: 'x' }]); return [parseFloat(menu.style.left), parseFloat(menu.style['--y'])]; };
  assert.deepEqual(place({ left: 300, top: 100, right: 344, bottom: 144 }), [104, 148], 'below, right edges aligned');
  assert.deepEqual(place({ left: 0, top: 0, right: 44, bottom: 44 }), [8, 48]);
  assert.deepEqual(place({ left: 356, top: 756, right: 400, bottom: 800 }), [152, 552], 'above when there is no room below');
  assert.deepEqual(place({ left: 0, top: 756, right: 44, bottom: 800 }), [8, 552]);
  menu.offsetHeight = 784;
  assert.equal(place({ left: 300, top: 400, right: 344, bottom: 444 })[1], 8, 'taller than the room on either side');
  menu.offsetWidth = menu.offsetHeight = 0;
});

test('sure: the same two steps for a button of its own, and Escape takes the first back', () => {
  let runs = 0;
  const b = new El('button');
  sure(b, { label: 'End session', confirm: 'End it?', run: () => runs++ });
  assert.equal(b.textContent, 'End session');
  const key = (k, over) => { const e = { key: k, prevented: false, stopped: false, preventDefault() { e.prevented = true; }, stopPropagation() { e.stopped = true; }, ...over }; b.onkeydown(e); return e; };
  assert.ok(!key('Escape').stopped, 'unarmed, Escape is someone else’s');
  b.click();
  assert.ok(key('Escape').stopped);
  assert.equal(b.textContent, 'End session');
  b.click(); advance(400);
  assert.ok(key('Enter', { repeat: true }).prevented, 'a held Enter is not a second tap');
  b.click();
  assert.equal(runs, 1);
});

test('the page has the menu and its veil before the script, and the script before the app', () => {
  const page = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const at = s => page.indexOf(s);
  assert.ok(at('id="popup-veil"') > 0 && at('id="popup" role="menu"') > at('id="popup-veil"'));
  assert.ok(at('id="popup" role="menu"') < at('home/popup.js') && at('home/popup.js') < at('app.js"'));
});
