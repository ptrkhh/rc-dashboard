// The panel under the title: what it says, how it opens and closes, and its step in the history.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const read = file => readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8');
const header = /<header class="topbar">[^]*?<\/header>/.exec(read('index.html'))[0];
const FULL = 400;  // how high the panel is when all of it shows
const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR, NOW = new Date(2026, 11, 24, 12).getTime();  // a Thursday

/* The header of index.html as a document, with as much of an element as the panel needs. */
function open({ calm = false, state = { tab: null, chat: null, find: false } } = {}) {
  let active = null, slides = [], now = NOW;
  class El {
    constructor(tag, attrs = {}) {
      Object.assign(this, { tag, attrs, kids: [], parent: null, on: {}, style: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, inert: false });
      const classes = new Set((attrs.class || '').split(' '));
      this.classList = { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c), toggle: (c, on) => { classes[on ? 'add' : 'delete'](c); } };
    }
    get children() { return this.kids.filter(k => k.tag); }
    get firstElementChild() { return this.children[0]; }
    get lastElementChild() { return this.children.at(-1); }
    get textContent() { return this.kids.map(k => k.textContent ?? k).join(''); }
    set textContent(text) { this.kids = [String(text)]; }
    get text() { return this.hidden ? '' : this.kids.map(k => k.text ?? k).join(''); }
    get hidden() { return 'hidden' in this.attrs; }
    set hidden(on) { if (on) this.attrs.hidden = ''; else delete this.attrs.hidden; }
    get open() { return 'open' in this.attrs; }
    set href(v) { this.attrs.href = v; }
    set title(v) { this.attrs.title = v; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k] ?? null; }
    hasAttribute(k) { return k in this.attrs; }
    removeAttribute(k) { delete this.attrs[k]; }
    insertAdjacentHTML(_, html) {
      let at = this;
      for (const [, close, tag, attrs, alone, text] of html.matchAll(/<(\/?)([a-z][a-z0-9]*)((?: [a-zA-Z-]+(?:="[^"]*")?)*)(\/?)>|([^<]+)/g)) {
        if (text) at.kids.push(text.replace(/\s+/g, ' '));
        else if (close) at = at.parent;
        else {
          const e = new El(tag, Object.fromEntries([...attrs.matchAll(/ ([a-zA-Z-]+)(?:="([^"]*)")?/g)].map(([, k, v = '']) => [k, v])));
          e.parent = at; at.kids.push(e);
          if (!alone && !['img', 'input'].includes(tag)) at = e;
        }
      }
    }
    remove() { this.parent.kids.splice(this.parent.kids.indexOf(this), 1); this.parent = null; }
    get isConnected() { return doc.contains(this); }
    contains(e) { for (; e; e = e.parent) if (e === this) return true; return false; }
    matches(s) {
      if (s === '[open]:not(:modal)') return this.open && !this.modal;
      return s.split(',').some(one => [...one.trim().matchAll(/([#.]?)([a-z-]+)|\[([a-z-]+)\]/g)].every(([, how, what, attr]) => attr ? attr in this.attrs : how === '#' ? this.attrs.id === what : how ? this.classList.contains(what) : this.tag === what));
    }
    closest(s) { for (let e = this; e; e = e.parent) if (e.matches(s)) return e; return null; }
    querySelectorAll(s) { return this.children.flatMap(c => [...(c.matches(s) ? [c] : []), ...c.querySelectorAll(s)]); }
    addEventListener(type, f) { (this.on[type] ||= []).push(f); }
    // Runs the listeners of the element and then of all it is in; there is no capture phase.
    fire(type, more = {}) {
      const path = []; for (let e = this; e; e = e.parent) path.push(e);
      const e = { type, target: this, detail: 1, cancelable: true, timeStamp: now - NOW, prevented: false, stopped: false, composedPath: () => path, preventDefault() { assert.ok(e.cancelable, 'the browser logs an error for each that it does not let go'); e.prevented = true; }, stopPropagation() { e.stopped = true; }, ...more };
      for (const at of path) for (const f of at.on[type] || []) if (!e.stopped) f(e);
      return e;
    }
    focus() { active = this; doc.fire('focusin', { target: this }); }
    getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; }
    // All of it, where nothing holds it at another height.
    get offsetHeight() { return this.style.height ? parseFloat(this.style.height) : $('#panel').classList.contains('on') || $('#panel').classList.contains('drag') ? FULL : 0; }
    getAnimations() { return []; }
    animate(frames, { duration }) { slides.push([...frames.map(f => parseFloat(f.height)), duration]); }
  }
  const doc = new El('html');
  doc.insertAdjacentHTML('', `<body><div class="app">${header.replaceAll(/<!--[^]*?-->/g, '')}<dialog id="servers"></dialog><main id="home"></main><section id="chat"><button id="chat-close"></button></section></div></body>`);
  const $ = s => doc.querySelectorAll(s)[0] ?? null, body = $('body');
  let over = null;  // what lies on the name
  Object.assign(doc, { querySelector: $, body, elementFromPoint: () => over ?? $('#server') });
  Object.defineProperty(doc, 'activeElement', { get: () => active && doc.contains(active) ? active : body });
  const entries = [state], went = [], shields = [], win = {}, seen = [], timers = [];
  const history = { get state() { return entries.at(-1); }, pushState(s) { entries.push(s); } };
  const back = () => { entries.pop(); for (const f of win.popstate) f(); };
  const context = {
    document: doc, history, matchMedia: () => ({ matches: calm }), setTimeout: f => timers.push(f),
    addEventListener: (type, f) => (win[type] ||= []).push(f), MutationObserver: class { constructor(f) { seen.push(f); } observe() {} },
    Date: class extends Date { static now() { return now; } },
    // As home.js: goes back to where nothing lies on top, once.
    cdashHome: { go: to => { went.push({ ...to }); } }, cdashPopup: { shield: e => shields.push(e.type) },
  };
  for (const file of ['home/sessions.js', 'home/html.js', 'home/panel.js']) runInNewContext(read(file), context);
  const panel = $('#panel'), meters = () => $('#panel-usage').querySelectorAll('.p-meter');
  let finger;
  const touch = (type, on, y, more) => on.fire(type, { touches: type === 'touchend' ? [] : [{ clientY: y }], ...more });
  return {
    P: context.cdashPanel, $, doc, panel, back, entries, went, win, meters, shields,
    turn: covered => { over = covered ? $('#chat') : null; for (const f of win.resize) f(); },
    isOpen: () => { assert.equal($('#server').getAttribute('aria-expanded'), String(panel.classList.contains('on'))); assert.equal($('.p-fold').inert, !panel.classList.contains('on')); assert.equal(panel.inert, false, 'the veil still takes taps'); return panel.classList.contains('on'); },
    name: () => $('#title').text.trim(), focused: () => doc.activeElement,
    slides: () => slides.splice(0), pass: ms => { now += ms; }, timers: () => { for (const f of timers.splice(0)) f(); },
    dialog: (open, modal) => { const d = $('#servers'); if (open) d.attrs.open = ''; else delete d.attrs.open; d.modal = modal; for (const f of seen) f(); },
    links: () => $('#panel-servers').querySelectorAll('a').map(a => [a.textContent.trim(), a.attrs.href, a.attrs['aria-current']]),
    // Each group: its heading, and of each value its name, its number, what is said below, how long the bar is, and whether it is red.
    said: () => $('#panel-usage').children.map(s => [s.firstElementChild.textContent, ...s.querySelectorAll('.p-meter').map(m => { const [name, value, bar, note] = m.children; return [name.textContent, value.textContent, note.textContent, bar.firstElementChild.style.width, m.classList.contains('bad')]; })]),
    // A finger goes down on `on` at 20 px, over all `ys`, 16 ms each, and up again. What it leaves of a click is `prevented`.
    pull: (on, ...ys) => { touch('touchstart', on, 20); for (const y of ys) { now += 16; touch('touchmove', on, 20 + y); } now += 16; return touch('touchend', on).prevented; },
    touch, height: () => $('.p-fold').offsetHeight,
  };
}
const stats = more => ({ cpuPct: 18, ramUsedKb: 21 * 1048576, ramTotalKb: 64 * 1048576, disks: [{ mount: '/', freeKb: 412 * 1048576, totalKb: 1000 * 1048576 }], ...more });
const APP = { bundled: 'tauri://localhost/', tabs: [{ id: 'local', name: 'Desktop' }, { id: 'a/b c', name: 'Laptop' }], current: 'local' };
const limit = (short, pct, ms, long = short) => ({ short, long, pct, resetsAt: ms === undefined ? null : new Date(NOW + ms).toISOString() });

test('let go past a quarter of the way or with a flick it opens or closes, else it goes back', () => {
  const { settle } = open().P;
  assert.equal(settle({ open: false, share: .26, speed: 0 }), true);
  assert.equal(settle({ open: false, share: .24, speed: 0 }), false);
  assert.equal(settle({ open: false, share: .05, speed: 4 }), true, 'a flick');
  assert.equal(settle({ open: true, share: .74, speed: 0 }), false);
  assert.equal(settle({ open: true, share: .76, speed: 0 }), true);
  assert.equal(settle({ open: true, share: .95, speed: -4 }), false);
  assert.equal(settle({ open: false, share: .9, speed: -4 }), false, 'thrown back up');
});

/* ---------- What it says ---------- */
test('every number is how much is used, for a battery how much is left', () => {
  const p = open();
  p.P.stats(stats({ battery: { pct: 84, plugged: true }, claudeUsage: [limit('Session', 34, 130 * MIN)], codexUsage: [limit('Codex Session', 8), limit('Codex Week', 21)] }));
  assert.deepEqual(p.said(), [
    ['Claude', ['Session', '34%', 'Resets in 2h 10m', '34%', false]],
    ['Codex', ['Session', '8%', '', '8%', false], ['Week', '21%', '', '21%', false]],
    ['This computer', ['CPU', '18%', '', '18%', false], ['RAM', '33%', '21 of 64 GB', '33%', false], ['Disk', '59%', '412 GB free', '59%', false], ['Battery', '84%', 'Plugged in', '84%', false]],
  ]);
  p.P.stats(stats({ disks: ['/', '/data'].map(mount => ({ mount, freeKb: 1, totalKb: 4 })) }));
  assert.deepEqual(p.said()[0].slice(3).map(r => r.slice(0, 2)), [['Disk /', '75%'], ['Disk /data', '75%']], 'more than one says which');
});
test('a bar is red from 90 %, a battery\'s only at 10 % or less while unplugged', () => {
  const p = open(), red = more => { p.P.stats(stats({ cpuPct: null, disks: [], ramUsedKb: 0, ...more })); return p.said().flatMap(([, ...rows]) => rows).filter(r => r[4]).map(r => r[0]); };
  assert.deepEqual(red({ cpuPct: 89, claudeUsage: [limit('Session', 89)] }), []);
  assert.deepEqual(red({ cpuPct: 90, ramUsedKb: 60 * 1048576, disks: [{ mount: '/', freeKb: 1, totalKb: 10 }], claudeUsage: [limit('Session', 90)], codexUsage: [limit('Codex Week', 100)] }), ['Session', 'Week', 'CPU', 'RAM', 'Disk']);
  for (const [pct, plugged, is] of [[100, false, []], [90, false, []], [11, false, []], [10, false, ['Battery']], [0, false, ['Battery']], [5, true, []]]) assert.deepEqual(red({ battery: { pct, plugged } }), is, `${pct} ${plugged}`);
});
test('what the agent does not send is left out, a whole heading too', () => {
  const p = open(), names = st => { p.P.stats(st); return p.said().map(([head, ...rows]) => [head, ...rows.map(r => r[0])].join(' ')); };
  assert.deepEqual(names(stats({ claudeUsage: [], codexUsage: [limit('Codex Week', 1)] })), ['Codex Week', 'This computer CPU RAM Disk'], 'no Claude');
  assert.deepEqual(names(stats({ cpuPct: 0 })), ['This computer CPU RAM Disk'], '0 is a value');
  assert.deepEqual(names(stats({ cpuPct: null, ramTotalKb: 0, disks: [{ mount: '/', freeKb: 0, totalKb: 0 }] })), []);
  for (const battery of [undefined, null, {}, { pct: 50 }, { pct: null, plugged: true }, { pct: -1, plugged: false }, { pct: 101, plugged: true }]) assert.deepEqual(names({ battery }), [], 'only with both readings');
  p.P.stats({ battery: { pct: 50, plugged: false } });
  assert.deepEqual(p.said(), [['This computer', ['Battery', '50%', 'Unplugged', '50%', false]]]);
  assert.deepEqual([names({}), names(undefined)], [[], []]);
});
test('a reset is so far away, or on a day of this week, or on a date', () => {
  const p = open(), reset = ms => { p.P.stats({ claudeUsage: [limit('Session', 1, ms)] }); return p.said()[0][1][2]; };
  assert.deepEqual([1, 59 * MIN, HOUR, 130 * MIN, DAY - MIN].map(reset), ['Resets in 1m', 'Resets in 59m', 'Resets in 1h', 'Resets in 2h 10m', 'Resets in 23h 59m']);
  const day = (ms, how) => `Resets ${new Date(NOW + ms).toLocaleDateString([], how)}`;
  assert.deepEqual([DAY, 7 * DAY - MIN].map(reset), [day(DAY, { weekday: 'long' }), day(7 * DAY - MIN, { weekday: 'long' })]);
  assert.equal(reset(8 * DAY), day(8 * DAY, { month: 'short', day: 'numeric' }));
  assert.deepEqual([undefined, 0, -HOUR].map(reset), ['', '', ''], 'not known, or over');
});
test('100 % is only what has nothing left', () => {
  const p = open(), pcts = (ramUsedKb, freeKb) => { p.P.stats({ ramUsedKb, ramTotalKb: 1000, disks: [{ mount: '/', freeKb, totalKb: 1000 }] }); return p.said()[0].slice(1).map(r => [r[1], r[3]]); };
  assert.deepEqual(pcts(999, 1), [['99%', '99%'], ['99%', '99%']]);
  assert.deepEqual(pcts(1000, 0), [['100%', '100%'], ['100%', '100%']]);
});
test('sizes read in the largest sensible unit', () => {
  const p = open(), GB = 1048576, free = g => { p.P.stats({ disks: [{ mount: '/', freeKb: g * GB, totalKb: 9999 * GB }] }); return p.said()[0][1][2]; }, n = x => x.toLocaleString();
  assert.deepEqual([0.4, 13.4, 32, 612, 3400].map(free), ['410 MB free', `${n(13.4)} GB free`, '32 GB free', '612 GB free', `${n(3.3)} TB free`]);
  p.P.stats({ ramUsedKb: 0.5 * GB, ramTotalKb: 2 * GB });
  assert.equal(p.said()[0][1][2], '512 MB of 2 GB');
});

test('the name is that of the server on screen when there are two or more, and says what it opens', () => {
  const p = open(), label = () => p.$('#server').getAttribute('aria-label');
  assert.deepEqual([p.name(), p.$('#server').hidden], ['RC Dashboard', true], 'nothing to open: plain text');
  p.P.servers(APP);
  assert.deepEqual([p.name(), p.$('#server').hidden, label()], ['Desktop', false, 'Desktop, servers and usage'], 'before the first answer');
  assert.deepEqual(p.said(), []);
  p.P.stats(stats());
  assert.equal(p.said()[0][0], 'Desktop', 'the hardware is that server\'s');
  for (const none of [null, { ...APP, tabs: [], current: 'local' }]) {
    p.P.servers(none);
    assert.deepEqual([p.name(), label(), p.links(), p.said()[0][0]], ['RC Dashboard', 'RC Dashboard, usage', [], 'This computer']);
    assert.equal(p.$('#panel-servers').hidden, true, 'nor its heading');
  }
  p.P.stats({});
  assert.deepEqual([p.name(), p.$('#server').hidden], ['RC Dashboard', true]);
});
test('while the Servers dialog stands in for the dashboard the name is "Servers", and no server is the current one', () => {
  const p = open(), now = () => [p.name(), p.links().map(l => l[2])];
  p.P.servers(APP);
  assert.deepEqual(now(), ['Desktop', ['page', undefined]]);
  p.dialog(true, true);
  assert.deepEqual(now(), ['Desktop', ['page', undefined]], 'over the dashboard it changes nothing');
  p.dialog(true, false);
  assert.deepEqual(now(), ['Servers', [undefined, undefined]]);
  p.dialog(false);
  assert.deepEqual(now(), ['Desktop', ['page', undefined]]);
  p.P.servers({ ...APP, current: null });
  assert.equal(p.name(), 'Servers', 'no dashboard on this device');
});
test('each server is a link of the app\'s page, and its name is text', () => {
  const p = open(), name = '<img src=x onerror=alert(1)>';
  p.P.servers({ ...APP, tabs: [...APP.tabs, { id: 'x', name }] });
  assert.deepEqual(p.links(), [['Desktop', 'tauri://localhost/#local', 'page'], ['Laptop', 'tauri://localhost/#open=a%2Fb%20c', undefined], [name, 'tauri://localhost/#open=x', undefined]]);
  assert.equal(p.$('#panel-servers').querySelectorAll('img').length, 0);
});
test('an update changes what is there and leaves the elements, the focus and the place', () => {
  const p = open();
  p.P.servers(APP); p.P.stats(stats({ claudeUsage: [limit('Session', 34)] })); p.P.open();
  const link = p.$('#panel-servers').querySelectorAll('a')[1], was = p.meters();
  link.focus(); p.$('.p-in').scrollTop = 70;
  p.P.stats(stats({ claudeUsage: [limit('Session', 35), limit('Week', 5)] })); p.P.servers(structuredClone(APP));
  assert.deepEqual([p.said()[0], p.meters()[0] === was[0], p.focused() === link, p.$('.p-in').scrollTop, p.isOpen()], [['Claude', ['Session', '35%', '', '35%', false], ['Week', '5%', '', '5%', false]], true, true, 70, true]);
  assert.deepEqual([p.entries.length, p.slides().length], [2, 1], 'nothing slides anew');
});

/* ---------- Open and closed ---------- */
const filled = options => { const p = open(options); p.P.servers(APP); p.P.stats(stats()); return p; };
test('the name opens it with one step in the history, and closes it with the same step', () => {
  const p = filled();
  assert.equal(p.isOpen(), false);
  p.$('#server').fire('click');
  assert.deepEqual([p.isOpen(), p.entries.length, { ...p.entries.at(-1) }, p.slides()], [true, 2, { tab: null, chat: null, find: false, panel: true }, [[0, FULL, 260]]]);
  p.$('#server').fire('click', { detail: 2 });
  assert.equal(p.isOpen(), true, 'the second click of two');
  p.$('#server').fire('click');
  assert.deepEqual([p.isOpen(), p.went, p.slides()], [false, [{}], [[FULL, 0, 260]]]);
  p.back();
  assert.deepEqual([p.isOpen(), p.went.length, p.entries.length], [false, 1, 1]);
});
test('Back, Escape, the veil and the current server close it, and the name has the focus again', () => {
  const link = p => p.$('#panel-servers').querySelectorAll('a')[0];
  for (const [how, goes, close] of [
    ['Back', 0, p => p.back()],
    ['Escape', 1, p => { const e = p.doc.fire('keydown', { key: 'Escape' }); assert.ok(e.prevented && e.stopped, 'nothing under it hears of it'); }],
    ['the veil', 1, p => p.$('#panel-veil').fire('click')],
    ['the handle', 1, p => p.$('.p-grab').fire('click')],
    ['the current server', 1, p => assert.equal(link(p).fire('click').prevented, true)],
  ]) {
    const p = filled();
    p.P.open(); link(p).focus();
    close(p);
    assert.deepEqual([p.isOpen(), p.went.length, p.focused() === p.$('#server')], [false, goes, true], how);
  }
  const p = filled();
  assert.equal(p.doc.fire('keydown', { key: 'Escape' }).prevented, false, 'closed, Escape is not its business');
});
test('a tap that closes it keeps the place from the second one; a key and Back need not', () => {
  const link = (p, i) => p.$('#panel-servers').querySelectorAll('a')[i];
  for (const [on, times] of [[p => p.$('#panel-veil'), 1], [p => p.$('.p-grab'), 1], [p => link(p, 0), 1], [p => link(p, 1), 1], [p => p.meters()[0], 0], [p => p.$('#more'), 0]]) {
    const p = filled();
    p.P.open(); on(p).fire('click');
    assert.equal(p.shields.length, times);
  }
  const p = filled();
  p.P.open(); p.doc.fire('keydown', { key: 'Escape' }); p.back(); p.P.open(); p.back();
  assert.equal(p.shields.length, 0);
});
test('another server is followed as a link, and the panel is closed when the page comes back to it', () => {
  const p = filled();
  p.P.open();
  assert.equal(p.$('#panel-servers').querySelectorAll('a')[1].fire('click').prevented, false);
  assert.deepEqual([p.isOpen(), p.went], [false, []], 'going back would stop the way there');
  p.P.open();
  assert.deepEqual([p.isOpen(), p.entries.length], [true, 2], 'on the step it still has');
});
test('it closes when something else gets the focus or a click, and leaves both to it', () => {
  const p = filled(), other = p.$('#more');
  p.P.open(); other.focus(); p.timers();
  assert.deepEqual([p.isOpen(), p.focused() === other], [false, true]);
  p.back(); p.P.open();
  p.$('#find-open').fire('click');
  assert.equal(p.isOpen(), false);
  p.back(); p.P.open();
  p.$('#panel-servers').querySelectorAll('a')[1].focus(); p.timers();
  assert.equal(p.isOpen(), true, 'not inside it');
  p.entries.push({ ...p.entries.at(-1), term: 'x' });
  p.$('#home').fire('click');
  assert.deepEqual([p.isOpen(), p.went.length], [false, 2], 'what has opened on top keeps its step');
});
test('with reduced motion it is there at once, and still follows a finger', () => {
  const p = filled({ calm: true }), title = p.$('#title');
  p.P.open(); p.P.close();
  assert.deepEqual([p.isOpen(), p.slides()], [false, []]);
  p.back();
  p.touch('touchstart', title, 20); p.touch('touchmove', title, 26); p.touch('touchmove', title, 146);
  assert.equal(p.height(), 120);
  p.touch('touchend', title);
  assert.deepEqual([p.isOpen(), p.slides()], [true, []]);
});
test('when nothing is left to show it closes', () => {
  const p = filled();
  p.P.open(); p.P.servers(null);
  assert.equal(p.isOpen(), true);
  p.P.stats({});
  assert.equal(p.isOpen(), false);
});

test('on a turned phone it closes when the chat lies over the title line, and the chat has the focus', () => {
  const p = filled();
  p.P.open(); p.turn(false);
  assert.equal(p.isOpen(), true);
  p.turn(true);
  assert.deepEqual([p.isOpen(), p.went, p.focused() === p.$('#chat-close')], [false, [{}], true]);
  p.turn(true);
  assert.equal(p.went.length, 1);
});

/* ---------- Under a finger ---------- */
test('from the title line it follows the finger, and opens past a quarter of the way', () => {
  const p = filled(), title = p.$('#title');
  p.touch('touchstart', title, 20);
  p.touch('touchmove', title, 25);
  assert.equal(p.height(), 0, 'not a drag yet');
  p.touch('touchmove', title, 26);
  for (const [y, h] of [[60, 34], [96, 70], [40, 14], [900, FULL], [126, 100]]) { assert.equal(p.touch('touchmove', title, y).prevented, true); assert.equal(p.height(), h); }
  assert.equal(p.entries.length, 1, 'no step before it is open');
  p.pass(200);  // the finger rests
  p.touch('touchend', title);
  assert.deepEqual([p.isOpen(), p.entries.length, p.slides()], [false, 1, [[100, 0, 260]]], 'a quarter is not past it, and it leaves no step');
  assert.equal(p.pull(title, 6, 60, 110), true, 'no click comes after it');
  assert.deepEqual([p.isOpen(), p.entries.length], [true, 2]);
});
test('a flick opens it, and a finger that rested has no speed', () => {
  const p = filled(), title = p.$('#title');
  p.touch('touchstart', title, 0); p.touch('touchmove', title, 10); p.touch('touchmove', title, 30); p.pass(150); p.touch('touchend', title);
  assert.equal(p.isOpen(), false);
  p.pull(title, 10, 30);
  assert.equal(p.isOpen(), true);
});
test('a pull takes the focus, so that nobody types behind the panel', () => {
  const p = filled();
  p.$('#search').focus();
  p.pull(p.$('#title'), 6, 60, 110);
  assert.deepEqual([p.isOpen(), p.focused() === p.$('#server')], [true, true]);
});
test('a finger whose end was lost is over when the next one comes', () => {
  const p = filled(), title = p.$('#title');
  p.touch('touchstart', title, 20); p.touch('touchmove', title, 26); p.touch('touchmove', title, 90);
  p.touch('touchstart', p.$('.p-grab'), 300); p.touch('touchend', p.$('.p-grab'));
  assert.deepEqual([p.isOpen(), p.height(), p.panel.classList.contains('drag')], [false, 0, false]);
});
test('moves that the browser no longer lets go are followed all the same', () => {
  const p = filled(), title = p.$('#title');
  p.touch('touchstart', title, 20);
  for (const y of [26, 90, 200]) p.touch('touchmove', title, y, { cancelable: false });
  assert.equal(p.height(), 174);
  p.touch('touchend', title, 0, { cancelable: false });
  assert.equal(p.isOpen(), true);
});
test('at its end a push up is taken from the browser at the first move, but not on a link', () => {
  const p = filled(), meter = p.meters()[0], first = (on, by) => { p.touch('touchstart', on, 300); const { prevented } = p.touch('touchmove', on, 300 + by); p.touch('touchend', on); return prevented; };
  p.P.open();
  assert.deepEqual([first(meter, -2), first(meter, 2), first(p.$('#panel-servers').querySelectorAll('a')[1], -2)], [true, false, false]);
  Object.assign(p.$('.p-in'), { scrollHeight: 500, clientHeight: 300 });
  assert.equal(first(meter, -2), false, 'there is more to scroll');
});
test('the fade above the handle is there only while something is below', () => {
  const p = filled(), fold = p.$('.p-fold'), inner = p.$('.p-in'), title = p.$('#title'), more = () => fold.classList.contains('more');
  p.P.open();
  assert.deepEqual([more(), fold.classList.contains('whole')], [false, true]);
  Object.assign(inner, { scrollHeight: 500, clientHeight: 300 }); p.P.stats(stats());
  assert.deepEqual([more(), fold.classList.contains('whole')], [true, false], 'an update made it longer');
  inner.scrollTop = 200; inner.fire('scroll');
  assert.equal(more(), false);
  p.touch('touchstart', title, 300); p.touch('touchmove', title, 290); p.touch('touchmove', title, 250);
  assert.equal(more(), true, 'pushed up, its end is behind the handle');
  p.pass(200); p.touch('touchend', title);
  assert.deepEqual([p.isOpen(), more()], [true, false]);
});
test('on a button of the title line it is a tap until the finger has moved 6 px down', () => {
  const p = filled(), button = p.$('#find-open');
  assert.equal(p.pull(button, 3, 5), false, 'the click comes');
  assert.equal(p.pull(button, -40), false, 'nor is up a pull');
  assert.equal(p.isOpen(), false);
  assert.equal(p.pull(button, 8, 200), true);
  assert.equal(p.isOpen(), true);
});
test('pushing up closes it, from anywhere in it, but where there is more to scroll it scrolls', () => {
  const p = filled(), inner = p.$('.p-in'), meter = p.meters()[0];
  p.P.open();
  Object.assign(inner, { scrollHeight: 500, clientHeight: 300, scrollTop: 100 });
  p.touch('touchstart', meter, 300);
  assert.equal(p.touch('touchmove', meter, 290).prevented, false, 'the browser scrolls');
  p.touch('touchmove', meter, 100); p.touch('touchend', meter);
  assert.equal(p.isOpen(), true);
  inner.scrollTop = 200;
  assert.equal(p.pull(meter, 10, 60), false, 'down is for the browser too');
  p.pull(meter, -10, -120);
  assert.equal(p.isOpen(), false, 'at its end');
  p.back(); p.P.open(); inner.scrollTop = 0;
  p.pull(p.$('.p-grab'), -10, -120);
  assert.equal(p.isOpen(), false, 'the handle never scrolls');
  p.back(); p.P.open();
  p.pull(p.$('#title'), -10, -50);
  assert.equal(p.isOpen(), false, 'nor does the title line; a flick up');
});
test('a second finger, a turned phone or a cancelled touch leaves it open or closed', () => {
  for (const [how, end] of [
    ['a second finger on it', (p, on) => p.touch('touchstart', on, 0, { touches: [{ clientY: 0 }, { clientY: 9 }] })],
    ['a second finger elsewhere', (p, on) => p.touch('touchmove', on, 0, { touches: [{ clientY: 0 }, { clientY: 9 }] })],
    ['a turned phone', p => { for (const f of p.win.resize) f(); }],
    ['cancelled', (p, on) => p.touch('touchcancel', on, 0, { touches: [] })],
  ]) for (const [y, is] of [[90, false], [130, true]]) {
    const p = filled(), title = p.$('#title');
    p.touch('touchstart', title, 20); p.touch('touchmove', title, 26); p.touch('touchmove', title, 26 + y);
    end(p, title);
    assert.deepEqual([p.isOpen(), p.height(), p.panel.classList.contains('drag'), p.entries.length], [is, is ? FULL : 0, false, is ? 2 : 1], `${how} at ${y}`);
    p.touch('touchmove', title, 300); p.touch('touchend', title);
    assert.deepEqual([p.isOpen(), p.height()], [is, is ? FULL : 0], `${how}: the finger that is left moves nothing`);
  }
});
test('a value that goes while a finger is on it does not leave the panel half open', () => {
  const p = filled(), last = p.meters().at(-1);
  p.P.open();
  p.touch('touchstart', last, 300); p.touch('touchmove', last, 290); p.touch('touchmove', last, 280);
  assert.equal(p.height(), FULL - 10);
  p.P.stats(stats({ disks: [] }));
  assert.deepEqual([p.isOpen(), p.height()], [true, FULL]);
});
test('with nothing to show, and under an open ⋯ menu, there is no pull', () => {
  const p = open();
  assert.equal(p.pull(p.$('#title'), 10, 300), false);
  assert.equal(p.isOpen(), false);
  p.P.stats(stats());
  p.$('#more-menu').hidden = false;
  p.pull(p.$('#title'), 10, 300); p.pull(p.$('#logs-open'), 10, 300);
  assert.equal(p.isOpen(), false);
});
