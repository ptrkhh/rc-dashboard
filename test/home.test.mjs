// The main screen's state: what is open, how that gets into the history, and when it is painted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const read = file => readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8');
const NOW = new Date(2026, 11, 24, 12).getTime(), min = n => NOW - n * 60000;
const run = (name, project = 'storefront', more) => ({ name, sid: `sid-${name}`, displayName: `[Claude] ${project} · ${name}`, dir: `/proj/${project}`, chat: true, state: 'working', since: min(9), rcLink: `https://claude.ai/code/${name}`, ...more });
const listOf = (running, more) => ({ running, pinned: [], resumable: [], projects: [{ dir: '/proj/docs-site', ts: min(9999) }], ...more });

/* As much of a document as the page needs. Setting innerHTML makes real elements of the markup,
   drops the focus of what was there and scrolls to the top, as a browser may. Buttons stand beside each
   other, as wide as their text; everything else shows 300 px. */
function fakeDocument() {
  const doc = { activeElement: null, hidden: false, writes: 0, seen: [] }, nodes = {};
  class Element {
    constructor(tag, attrs = {}) {
      Object.assign(this, { tag, attrs, children: [], parentElement: null, on: {}, scrollTop: 0, scrollLeft: 0, value: '', writes: 0, seen: 0, slid: [], scrolled: [] });
      this.dataset = new Proxy({}, { get: (_, k) => attrs[`data-${k}`], ownKeys: () => Object.keys(attrs).filter(k => k.startsWith('data-')).map(k => k.slice(5)), getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }), deleteProperty: (_, k) => delete attrs[`data-${k}`] });
      const classes = new Set((attrs.class || '').split(' '));
      this.classList = { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c) };
    }
    get hidden() { return 'hidden' in this.attrs; }
    set hidden(on) {
      if (on) this.attrs.hidden = ''; else delete this.attrs.hidden;
      if (this === nodes['#popup'] || this.classList.contains('cb-menu')) queueMicrotask(() => { for (const f of doc.seen) f(); });
    }
    get text() { return this.hidden ? '' : this.children.map(c => c.text ?? c).join(''); }
    get innerHTML() { return this.html; }
    remove() {
      if (this.contains(doc.activeElement)) doc.activeElement = doc.body;
      this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1);
      this.parentElement = null;
      doc.writes++;
    }
    insertBefore(e, at) {
      if (e.parentElement) e.remove();
      this.children.splice(at ? this.children.indexOf(at) : this.children.length, 0, e);
      e.parentElement = this;
      doc.writes++;
    }
    append(e) { this.insertBefore(e, null); }
    insertAdjacentHTML(where, html) {
      const made = new Element('div'), into = where === 'beforebegin' ? this.parentElement : this;
      made.innerHTML = html;
      for (const e of [...made.children]) { made.children.shift(); e.parentElement = null; into.insertBefore(e, into === this ? null : this); }
    }
    set innerHTML(html) {
      if (this.contains(doc.activeElement)) doc.activeElement = doc.body;
      for (const c of this.children) if (c.tag) c.parentElement = null;
      doc.writes++; this.writes++; this.html = html; this.children = []; this.scrollTop = this.scrollLeft = 0;
      let at = this;
      for (const [, close, tag, attrs, alone, text] of html.matchAll(/<(\/?)([a-z][a-z0-9]*)((?: [a-z-]+(?:="[^"]*")?)*)(\/?)>|([^<]+)/gi)) {
        if (text) at.children.push(text);
        else if (close) at = at.parentElement;
        else {
          const e = new Element(tag, Object.fromEntries([...attrs.matchAll(/ ([a-z-]+)(?:="([^"]*)")?/gi)].map(([, k, v = '']) => [k, v])));
          e.parentElement = at; at.children.push(e);
          if (!alone) at = e;
        }
      }
    }
    contains(e) { for (; e; e = e.parentElement) if (e === this) return true; return false; }
    matches(selector) { return selector.split(',').some(one => { const [, tag, rest] = /^\s*([a-z]*)(.*)$/.exec(one); return (!tag || tag === this.tag) && (!rest.includes(':focus-visible') || doc.activeElement === this) && [...rest.matchAll(/\.([a-z-]+)/g)].every(([, c]) => this.classList.contains(c)) && [...rest.matchAll(/\[([a-z-]+)(?:="([^"]*)")?\]/g)].every(([, k, v]) => k in this.attrs && (v === undefined || this.attrs[k] === v)); }); }
    closest(selector) { for (let e = this; e?.tag; e = e.parentElement) if (e.matches(selector)) return e; return null; }
    querySelectorAll(selector) { return this.children.flatMap(c => c.tag ? [...(c.matches(selector) ? [c] : []), ...c.querySelectorAll(selector)] : []); }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    addEventListener(type, f) { if (!this.on[type]?.includes(f)) (this.on[type] ||= []).push(f); }
    dispatch(type, more) { const event = { type, target: this, preventDefault() {}, ...more }; for (let e = this; e; e = e.parentElement) for (const f of e.on[type] || []) f(event); doc.window(event); }
    click() { this.dispatch('click'); }
    focus() { if (this.isConnected) doc.activeElement = this; }
    scrollIntoView() { this.seen++; }
    getAnimations() { return this.turning ?? []; }
    get isConnected() { let e = this; while (e.parentElement) e = e.parentElement; return Object.values(nodes).includes(e); }
    get scrollLeft() { return this.x; }
    set scrollLeft(x) { this.x = Math.max(0, x); }
    get offsetWidth() { return this.tag === 'button' ? 40 + 10 * this.text.trim().length : 300; }
    get offsetHeight() { return 20 * (1 + this.querySelectorAll('span,button').length); }
    get clientWidth() { return 300; }
    get offsetLeft() { const all = this.parentElement?.children.filter(c => c.tag) ?? []; return all.slice(0, Math.max(0, all.indexOf(this))).reduce((sum, e) => sum + e.offsetWidth, 0); }
    getBoundingClientRect() { let left = this.offsetLeft; for (let e = this.parentElement; e; e = e.parentElement) left -= e.scrollLeft; return { left, right: left + this.offsetWidth, height: this.offsetHeight, ...doc.placed?.(this) }; }
    scrollTo({ left = this.scrollLeft, top = this.scrollTop, behavior }) { Object.assign(this, { scrollLeft: left, scrollTop: top }); this.scrolled.push([this.scrollLeft, behavior]); }
    // Over at once, or with `doc.gliding` when that is called.
    animate(frames, timing) { this.slid.push([frames[0].transform, timing.duration, timing.easing]); this.glides = frames; return { set onfinish(f) { if (doc.gliding) doc.gliding.push(f); else f(); } }; }
  }
  doc.body = new Element('body');
  doc.querySelector = selector => nodes[selector] ||= new Element('div');
  doc.querySelector('#popup').hidden = true;
  doc.querySelector('#tabs').parentElement = doc.querySelector('#edges').parentElement = doc.querySelector('.tabs-wrap');
  return { doc, $: doc.querySelector, nodes };
}

// `popstate` is what app.js listens with, for New session, Logs and the Terminal: a browser runs it in the order it came,
// after what home.js adds when it loads and before what start() adds.
// What a test puts on top is open (`onTop`) until it says that it has closed. After a reload nothing is.
// With `nav` the browser has the Navigation API; 'refused', and it rejects every traversal.
// The agent has the past sessions of `past`, and a request goes to `replies` first: a value, an Error, or a promise of either.
function open({ entries = [null], unsaved = () => false, onTop = new Set(), over = key => onTop.has(key), stale = () => false, popstate, calm = false, past = [], pins = [], told, brief, nav } = {}) {
  const { doc, $ } = fakeDocument(), listeners = {}, intervals = [], calls = [], timers = new Map(), asked = [], replies = {}, limits = {}, agent = { past, pins };
  let end = null, menu = null, near = () => {};
  let now = NOW;
  let at = entries.length - 1;
  const fire = (type, e = {}) => { for (const f of listeners[type] || []) f(e); };
  const history = {
    get state() { return entries[at]; },
    pushState(s) { entries.splice(++at, Infinity, s); onTop.add(Object.keys(s).at(-1)); },
    replaceState(s) { entries[at] = s; },
    go(by) { queueMicrotask(() => { const was = entries[at]; at += by; assert.ok(at >= 0 && at < entries.length, 'the page is not left'); if (entries[at] !== was) fire('popstate'); }); },
    back() { this.go(-1); },
  };
  // A frame's page is a step under the same state object: `go` counts it, the Navigation API does not.
  const own = () => entries.filter((s, i) => !i || s !== entries[i - 1]);
  const navigation = {
    entries: () => own().map((_, key) => ({ key })),
    get currentEntry() { return { index: own().indexOf(entries[at]) }; },
    traverseTo(key) {
      if (nav === 'refused') return { committed: Promise.reject(new Error('refused')), finished: Promise.reject(new Error('refused')) };
      const to = entries.lastIndexOf(own()[key]);
      queueMicrotask(() => { at = to; fire('popstate'); });
      return { committed: Promise.resolve(), finished: Promise.resolve() };
    },
  };
  doc.window = e => fire(e.type, e);
  const context = {
    document: doc, history, queueMicrotask, ...(nav && { navigation }), PopStateEvent: class { constructor(type) { this.type = type; } }, dispatchEvent: e => fire(e.type, e), getComputedStyle: e => ({ marginBottom: '6px', backgroundColor: e.classList.contains('open') ? 'raised' : 'none' }),
    addEventListener: (type, f) => { (listeners[type] ||= []).push(f); },
    performance: { now: () => now - NOW }, matchMedia: () => ({ matches: calm }), requestAnimationFrame() {}, ResizeObserver: class { observe() {} },
    IntersectionObserver: class {
      constructor(f, { root, rootMargin }) { assert.deepEqual([root, rootMargin], [$('#home'), '0px 0px 600px']); near = () => end?.isConnected && f([{ isIntersecting: true }]); }
      observe(e) { end = e; }
      disconnect() { end = null; }
    },
    MutationObserver: class { constructor(f) { doc.seen.push(f); } observe() {} },
    // As popup.js: the menu closes, its button has the focus again, and then the item does what it says.
    cdashPopup: { open: (button, items) => { button.focus(); $('#popup').hidden = false; menu = { button, items }; } },
    setTimeout: (f, ms) => { const id = Symbol(); timers.set(id, [now + ms, f]); return id; }, clearTimeout: id => timers.delete(id),
    setInterval: (f, ms) => intervals.push([f, ms]), AbortSignal: { timeout: ms => ms },
    Date: class extends Date { static now() { return now; } },
  };
  for (const file of ['home/sessions.js', 'home/html.js', 'home/home.js']) runInNewContext(read(file), context);
  const home = context.cdashHome, list = $('#home');
  // Named, so a call shows as what it does. Closing a chat is over at once, as it is without a slide.
  const deps = Object.fromEntries(['toast', 'openNew', 'openChat', 'openTerm', 'openBrowser', 'poll', 'endSearch', 'openRename', 'copy'].map(name => [name, (...args) => { calls.push([name, ...args]); }]));
  // `told` is when the bars of the chat and the Terminal are painted, `brief` which session has too few replies for Earlier, as its chat knows while it is open.
  Object.assign(deps, { unsaved, over, stale, told: () => { told?.(); }, tooShort: name => name === brief && home.where().chat === name });
  if (popstate) context.addEventListener('popstate', popstate);
  let slide = f => f();
  Object.assign(deps, {
    // As app.js: the search is asked for again with room for `most`, and what went wrong comes back.
    findMore: async most => { calls.push(['findMore', most]); const reply = await replies.findMore?.shift(); if (reply instanceof Error) return reply; if (reply) home.update(reply); },
    resumePayload: s => ({ sid: s.sid, model: s.modelId }),
    pickHtml: s => `<div class="pick-dd"><button class="cb-trigger">${s.modelId}</button><ul class="cb-menu" hidden></ul></div>`,
  });
  // As the agent: twenty a page by the raw `ts`, the pins with the first one, and none that runs.
  const pageOf = path => {
    const q = new URL(path, 'http://agent').searchParams, before = Number(q.get('before') ?? Infinity), pinned = x => agent.pins.includes(x.sid);
    const own = agent.past.filter(x => !q.has('dir') || (x.dir || '') === q.get('dir')), rest = own.filter(x => !pinned(x) && x.ts < before).sort((a, b) => b.ts - a.ts);
    return { pinned: before === Infinity ? own.filter(pinned).sort((a, b) => b.ts - a.ts) : [], sessions: rest.slice(0, 20), more: rest.length > 20 };
  };
  const api = async (path, body, limit) => {
    limits[path] = limit;
    const isPage = path.startsWith('/api/past'), next = replies[isPage ? '/api/past' : path];
    if (isPage) asked.push(path.slice('/api/past'.length)); else calls.push(['api', path, { ...body }]);
    const reply = await (next?.length ? next.shift() : isPage ? pageOf(path) : undefined);
    if (reply instanceof Error) throw reply;
    return reply;
  };
  home.start({ ...deps, api, closeChat: () => { calls.push(['closeChat']); slide(() => home.chatClosed()); } });
  return {
    home, $, doc, list, calls, history, onTop, intervals, agent, asked, limits,
    // What the field of the search says, letter by letter or at once.
    type: text => { $('#search').value = text; $('#search').dispatch('input'); },
    said: () => list.querySelector('[role="status"]').text,
    // What a screen reader is told, and that only once.
    heard: () => { for (const [id, [, f]] of [...timers]) if (timers.get(id)[0] === now + 100) { timers.delete(id); f(); } const { textContent = '' } = $('#say'); $('#say').textContent = ''; return textContent; },
    // The results: each project with its sessions.
    groups: () => list.querySelector('.h-hits').children.filter(e => e.tag === 'section').map(e => [e.querySelector('.h-project').text, ...e.querySelectorAll('.h-item').map(i => i.children[0].dataset.key.split(':')[1])]),
    // The next answers to a request. Without a value it is held back, and answered by what this gives.
    reply: (path, ...answers) => { (replies[path] ||= []).push(...answers); },
    held: path => { let give; (replies[path] ||= []).push(new Promise(done => { give = done; })); return async answer => { give(answer); await new Promise(setImmediate); }; },
    // The end of the list comes near.
    near: async () => { near(); await new Promise(setImmediate); },
    watched: () => Boolean(end?.isConnected),
    past: () => list.querySelectorAll('[data-past]').map(e => e.dataset.past),
    row: sid => list.querySelector(`[data-past="${sid}"]`),
    menu: sid => { list.querySelector(`[data-sid="${sid}"]`).click(); return menu.items; },
    // The ⋯ in the bar of a chat or a Terminal.
    running: (name, more) => { home.menu($('#chat-more'), name, more); return menu.items; },
    choose: async label => { $('#popup').hidden = true; menu.button.focus(); menu.items.find(i => i.label === label).run(); await new Promise(setImmediate); },
    slides: f => { slide = f; },
    // Time goes by, and the timers that are due run.
    pass: ms => {
      for (const end = now + ms; ;) {
        const [id, [due, f]] = [...timers].sort(([, a], [, b]) => a[0] - b[0])[0] ?? [null, [Infinity]];
        if (due > end) { now = end; return; }
        timers.delete(id); now = Math.max(now, due); f();
      }
    },
    timers, fire,
    // A click of a finger or a mouse, now.
    press: attr => list.querySelector(`[${attr}]`).dispatch('click', { detail: 1, timeStamp: now - NOW }),
    depth: () => at, entries,
    frameStep: () => { const s = entries[at]; entries.splice(++at, Infinity, s); },
    prune: () => { entries.splice(0, at); at = 0; },  // Chromium keeps 50 steps, a site's pages among them
    back: async () => { history.back(); await new Promise(setImmediate); },
    settled: () => new Promise(setImmediate),
    find: attr => list.querySelector(`[${attr}]`),
    tap: attr => list.querySelector(`[${attr}]`).click(),
    tab: name => (name ? $('#tabs').querySelector(`[data-project="/proj/${name}"]`) : $('#tabs').querySelector('[data-all]')).click(),
    where: () => ({ ...home.where() }), // of this realm, so deepEqual accepts it
  };
}
const ALL = { tab: null, chat: null, agent: null }, at = (project, chat = null, agent = null) => ({ tab: project && `/proj/${project}`, chat, agent });
const usual = () => listOf([run('checkout'), run('guest'), run('limits', 'api-gateway')]);
// The answer to a search for `asked`, as app.js hands it on.
const found = (asked, running, more) => listOf(running, { query: asked, asked, limit: 20, ...more });

test('the page is empty before the first answer, and starts on All with nothing open', () => {
  const p = open();
  assert.deepEqual([p.list.innerHTML ?? '', p.$('#tabs').innerHTML ?? '', p.where()], ['', '', ALL]);
  p.home.update(usual());
  assert.ok(p.find('data-chat="checkout"') && p.find('data-project="/proj/docs-site"'));
  assert.equal(p.$('#tabs').querySelector('[data-all]').attrs['aria-selected'], 'true');
});
test('the same data painted twice changes nothing on the page', () => {
  const p = open();
  p.home.update(usual());
  const writes = () => p.doc.writes, before = writes();
  p.home.update(usual()); p.home.update();
  assert.deepEqual(writes(), before);
});
test('a changed paint keeps the focus and the place', () => {
  const p = open();
  p.home.update(usual());
  p.find('data-chat="limits"').focus(); p.list.scrollTop = 120;
  const was = p.doc.activeElement;
  p.home.update(listOf([run('new'), ...usual().running]));
  assert.notEqual(p.doc.activeElement, was);
  assert.deepEqual([p.doc.activeElement.dataset.key, p.list.scrollTop], ['session:limits', 120]);
});
test('times go on without an answer, every 30 s', () => {
  const p = open();
  p.home.update(usual());
  const [[tick, ms]] = p.intervals;
  assert.equal(ms, 30000);
  p.pass(60000); tick();
  assert.match(p.find('data-chat="checkout"').text, /10m$/);
});
test('the working marks are set to turn in step after a paint', () => {
  const p = open(), [a, b, other] = p.list.turning = [{ animationName: 'h-turn', startTime: 5 }, { animationName: 'h-turn', startTime: 9 }, { startTime: 7 }];
  p.home.update(usual());
  assert.deepEqual([a.startTime, b.startTime, other.startTime], [0, 0, 7]);
});

test('Back returns from a project to All, whatever other project was opened since', async () => {
  const p = open();
  p.home.update(usual());
  p.tap('data-project="/proj/storefront"');
  assert.deepEqual([p.where(), p.depth()], [at('storefront'), 1]);
  p.tab('api-gateway');
  assert.deepEqual([p.where(), p.depth()], [at('api-gateway'), 1]);
  assert.match(p.list.text, /\/proj\/api-gateway/);
  await p.back();
  assert.deepEqual([p.where(), p.depth()], [ALL, 0]);
});
test('All, tapped in a project, takes the step back instead of adding one', async () => {
  const p = open();
  p.home.update(usual());
  p.tab('storefront'); p.tab(null);
  assert.deepEqual(p.where(), ALL, 'at once');
  await p.settled();
  assert.deepEqual([p.where(), p.depth()], [ALL, 0]);
});
test('a tap while the history is still on its way back is not lost', async () => {
  const p = open();
  p.home.update(usual());
  p.tab('storefront'); p.tab(null); p.tab('api-gateway');
  await p.settled();
  assert.deepEqual([p.where(), p.depth()], [at('api-gateway'), 1]);
  await p.back();
  assert.deepEqual(p.where(), ALL);
});
test('a chat is one step, another beside it takes its place, and Back closes it', async () => {
  const p = open(), app = p.$('.app').classList;
  p.home.update(usual());
  assert.equal(app.contains('open'), false);
  p.tap('data-chat="checkout"');
  assert.deepEqual([p.where(), p.depth(), app.contains('open')], [at(null, 'checkout'), 1, true]);
  p.tap('data-chat="limits"');
  assert.deepEqual([p.where(), p.depth(), app.contains('open')], [at(null, 'limits'), 1, true]);
  assert.equal(p.find('aria-current="true"').dataset.chat, 'limits');
  await p.back();
  assert.deepEqual([p.where(), p.depth(), app.contains('open')], [ALL, 0, false]);
  assert.equal(p.find('aria-current="true"'), null);
  assert.deepEqual(p.calls, [['openChat', 'checkout', null, null], ['openChat', 'limits', null, null], ['closeChat']]);
});
test('the window stays divided until the chat has slid out', async () => {
  const p = open();
  let end;
  p.home.update(usual());
  p.slides(f => { end = f; });
  p.tap('data-chat="checkout"');
  await p.back();
  assert.equal(p.$('.app').classList.contains('open'), true);
  end();
  assert.equal(p.$('.app').classList.contains('open'), false);
});
test('the × closes the chat and leaves no dead step, also after another tab', async () => {
  for (const [steps, end, under] of [
    [['chat'], ALL, null],
    [['storefront', 'chat'], at('storefront'), ALL],
    [['chat', 'storefront'], at('storefront'), ALL],
    [['chat', 'storefront', 'api-gateway'], at('api-gateway'), ALL],
    [['storefront', 'chat', 'api-gateway'], at('api-gateway'), ALL],
    [['storefront', 'chat', null], ALL, null],
    [['chat', 'storefront', null], ALL, null],
  ]) {
    const p = open(), what = steps.join(', ');
    p.home.update(usual());
    for (const step of steps) {
      if (step === 'chat') p.tap('data-chat="checkout"'); else p.tab(step);
      await p.settled();
    }
    assert.equal(p.where().chat, 'checkout', `${what}: another tab leaves the chat open`);
    p.$('#chat-close').click();
    await p.settled();
    assert.deepEqual([p.where(), p.depth()], [end, under ? 1 : 0], what);
    if (!under) continue;
    await p.back();
    assert.deepEqual(p.where(), under, `${what}, then Back`);
  }
});
test('Back undoes a tab that was changed beside a chat before it closes the chat', async () => {
  const p = open();
  p.home.update(usual());
  p.tap('data-chat="checkout"'); p.tab('api-gateway');
  await p.back();
  assert.deepEqual(p.where(), at(null, 'checkout'));
  await p.back();
  assert.deepEqual(p.where(), ALL);
});
test('Terminal, settings and pictures lie on top: their own steps change nothing here', async () => {
  const p = open();
  p.home.update(usual());
  p.tab('storefront'); p.tap('data-chat="checkout"');
  p.history.pushState({ ...p.history.state, term: 'checkout' }, '');
  await p.back();
  assert.deepEqual([p.where(), p.calls], [at('storefront', 'checkout'), [['openChat', 'checkout', null, null]]]);
});

test('a chat opened from a notification waits for the Terminal, browser, settings or picture on top to go', async () => {
  for (const kind of ['term', 'browser', 'settings', 'viewer', 'new', 'logs']) {
    const p = open();
    p.home.update(usual());
    if (kind !== 'browser') p.tap('data-chat="checkout"');
    p.history.pushState({ ...p.history.state, [kind]: true }, '');
    p.home.go({ chat: 'limits' });
    p.home.go({ chat: 'guest' });
    await p.settled();
    assert.deepEqual([p.where(), p.depth(), { ...p.history.state }], [at(null, 'guest'), 1, { ...at(null, 'guest'), find: false }], kind);
    await p.back();
    assert.deepEqual([p.where(), p.depth()], [ALL, 0], `${kind}: one Back closes it`);
  }
});
test('a step back counts the dashboard’s own entries, not the pages a site added', async () => {
  const p = open({ nav: true });
  p.history.go = () => assert.fail('it would only turn the site’s own page');
  p.home.update(usual());
  p.tap('data-chat="checkout"');
  p.history.pushState({ ...p.history.state, site: 8888 }, '');
  p.frameStep(); p.frameStep();
  p.home.go({ chat: 'limits' });  // a notification
  await p.settled();
  assert.deepEqual([p.where(), p.history.state.site], [at(null, 'limits'), undefined]);
  p.frameStep();  // the closed site adds a page
  p.$('#chat-close').click();
  await p.settled();
  assert.deepEqual([p.where(), p.history.state.chat], [ALL, null]);
  p.tap('data-chat="guest"');
  await p.settled();
  assert.deepEqual([p.where(), p.history.state.chat], [at(null, 'guest'), 'guest']);
});
test('where the step back is gone or refused, what lies on top closes and nothing stays on its way', async () => {
  for (const nav of [true, 'refused']) {
    const p = open({ nav });
    p.home.update(usual());
    p.tap('data-chat="checkout"');
    p.history.pushState({ ...p.history.state, site: 8888 }, '');
    if (nav === true) p.prune();
    p.home.back();  // the site's ×
    await p.settled();
    assert.deepEqual({ ...p.history.state }, { ...at(null, 'checkout'), find: false }, `${nav}`);
    p.$('#chat-close').click();
    await p.settled();
    assert.deepEqual([p.where(), p.history.state.chat], [ALL, null], `${nav}: the chat’s ×`);
    p.home.go({ chat: 'limits' });
    await p.settled();
    assert.deepEqual([p.where(), p.history.state.chat], [at(null, 'limits'), 'limits'], `${nav}: and another opens`);
  }
});
test('what waits for a step of ours is told once it has been taken', async () => {
  const p = open({ nav: true });
  p.home.update(usual());
  p.history.pushState({ ...p.history.state, menu: true }, '');
  p.onTop.delete('menu');
  p.home.tidy();  // the menu has closed: its step back is on the way
  let seen = 'not told';
  p.home.settled().then(() => { seen = p.history.state.menu; });
  await p.settled();
  assert.equal(seen, undefined);
});
test('settings with unsaved edits stay, and the chat opens once they are closed', async () => {
  let edited = false;
  const p = open({ unsaved: () => edited }), settings = () => p.history.pushState({ ...p.history.state, settings: true }, '');
  p.home.update(usual());
  p.tap('data-chat="checkout"');
  settings();
  edited = true;
  p.home.go({ chat: 'limits' });
  await p.settled();
  assert.deepEqual([p.where(), p.depth()], [at(null, 'checkout'), 2]);
  await p.back();
  assert.equal(p.where().chat, 'checkout', 'Back asks first');
  settings(); // the question comes, over the same settings
  edited = false;
  await p.back(); await p.settled();
  assert.deepEqual([p.where(), p.depth()], [at(null, 'limits'), 1]);
});
test('a question typed in the side sheet, which has no entry, holds a chat back and a chat that ended', async () => {
  let typed = false;
  const p = open({ unsaved: () => typed });
  p.home.update(usual());
  p.tap('data-chat="checkout"');
  typed = true;
  p.home.go({ chat: 'limits' });
  p.home.update(listOf([run('limits', { dir: '/proj/api-gateway' })]));
  p.home.update(listOf([run('limits', { dir: '/proj/api-gateway' })]));
  assert.deepEqual([p.where(), p.calls.filter(c => c[0] === 'toast')], [at(null, 'checkout'), []]);
  typed = false;
  p.home.go({}); // what app.js calls when the sheet closes
  await p.settled();
  assert.deepEqual([p.where(), p.depth()], [at(null, 'limits'), 1]);
});
test('Back over an edited form opens the chat that waited, also with the picker on top', async () => {
  for (const more of [[], ['picker']]) {
    let typed = true;
    const p = open({ unsaved: () => typed, popstate: () => { if (!p.history.state?.new) typed = false; } });
    p.home.update(usual());
    for (const key of ['new', ...more]) p.history.pushState({ ...p.history.state, [key]: true }, '');
    p.home.go({ chat: 'limits' });
    for (const _ of more) await p.back();
    assert.deepEqual(p.where(), ALL);
    await p.back(); await p.settled();
    assert.deepEqual([p.where(), p.depth()], [at(null, 'limits'), 1]);
  }
});
test('Back over an edited form ends the chat whose session ended meanwhile', async () => {
  let typed = true;
  const p = open({ unsaved: () => typed, popstate: () => { if (!p.history.state?.new) typed = false; } });
  p.home.update(usual());
  p.tap('data-chat="checkout"');
  p.history.pushState({ ...p.history.state, new: true }, '');
  p.home.update(listOf([]));
  await p.back(); await p.settled();
  assert.deepEqual([p.where(), p.depth(), p.calls.at(-1)], [ALL, 0, ['toast', 'This session has ended.']]);
});
test('Forward onto the step of something that was closed leaves it at once', async () => {
  for (const keys of [['new'], ['new', 'picker'], ['logs'], ['term'], ['browser'], ['settings'], ['viewer']]) for (const from of [1, 0]) {
    const p = open({ over: () => false });
    p.home.update(usual());
    p.tab('storefront');
    for (const key of keys) p.history.pushState({ ...p.history.state, [key]: true }, '');
    p.history.go(-keys.length); await p.settled();
    if (!from) await p.back();
    p.history.go(p.entries.length - 1 - from); await p.settled();
    assert.deepEqual([p.where(), p.depth(), { ...p.history.state }], [at('storefront'), 1, { ...at('storefront'), find: false }], `${keys} from ${from}`);
    await p.back();
    assert.deepEqual([p.where(), p.depth()], [ALL, 0], `${keys}: one Back`);
  }
});
test('what closed on top takes its own step along, and not that of a Terminal under it', async () => {
  const p = open();
  p.home.update(usual());
  p.tap('data-chat="checkout"');
  for (const [kind, name] of [['term', 'checkout'], ['menu', true]]) p.history.pushState({ ...p.history.state, [kind]: name }, '');
  p.home.tidy(); await p.settled();
  assert.deepEqual([p.depth(), Object.keys(p.history.state).at(-1)], [3, 'menu'], 'open, it keeps its step');
  p.onTop.delete('menu');
  p.home.tidy(); p.home.tidy(); await p.settled();
  assert.deepEqual([p.depth(), Object.keys(p.history.state).at(-1)], [2, 'term'], 'once, however often it is told');
  // One whose step was left under another: Back takes both.
  for (const kind of ['menu', 'rename']) p.history.pushState({ ...p.history.state, [kind]: true }, '');
  p.onTop.delete('menu'); p.onTop.delete('rename');
  await p.back(); await p.settled();
  assert.deepEqual([p.depth(), p.where()], [2, at(null, 'checkout')]);
  p.onTop.delete('term');
  await p.back();
  assert.deepEqual([p.depth(), p.where()], [1, at(null, 'checkout')]);
});
test('what is opened as a menu closes comes once, and one step goes', async () => {
  const p = open();
  p.home.update(usual());
  p.tab('storefront');
  p.history.pushState({ ...p.history.state, menu: true }, '');
  p.onTop.delete('menu');
  p.tap('data-chat="checkout"');  // the tap beside the menu lands on a row
  p.home.tidy();
  await p.settled();
  assert.deepEqual([p.where(), p.depth(), p.calls], [at('storefront', 'checkout'), 2, [['openChat', 'checkout', null, null]]]);
});
test('a session that ends under a menu closes its chat when the menu has gone', async () => {
  const p = open();
  p.home.update(usual());
  p.tap('data-chat="checkout"');
  p.history.pushState({ ...p.history.state, menu: true }, '');
  p.home.update(listOf([]));
  assert.equal(p.where().chat, 'checkout');
  p.onTop.delete('menu');
  p.home.tidy();
  await p.settled();
  assert.deepEqual([p.where(), p.depth(), p.calls.at(-1)], [ALL, 0, ['toast', 'This session has ended.']]);
});
test('a chat waits for everything on top to go, not only the last one', async () => {
  const p = open();
  p.home.update(usual());
  p.tap('data-chat="checkout"');
  for (const kind of ['term', 'browser']) p.history.pushState({ ...p.history.state, [kind]: 'checkout' }, '');
  p.home.go({ chat: 'limits' });
  await p.settled();
  assert.deepEqual([p.where(), p.depth()], [at(null, 'limits'), 1]);
});
test('a reload starts on All with no old steps under it, whatever was open', async () => {
  const all = { ...ALL, find: false }, project = { ...at('storefront'), find: false }, chat = { ...at('storefront', 'gone'), find: false };
  for (const old of [[project], [project, chat], [project, chat, { ...chat, term: 'gone' }], [{ ...all, browser: 'checkout' }], [{ ...all, new: true }, { ...all, new: true, picker: true }], [chat, { ...chat, term: 'gone' }, { ...chat, term: 'gone', browser: 'gone' }], [{ chat: 'checkout' }]]) {
    const p = open({ entries: [all, ...old] });
    p.home.update(usual());
    await p.settled();
    assert.deepEqual([p.where(), p.depth(), p.calls], [ALL, 0, []], JSON.stringify(old));
    p.tap('data-chat="limits"');
    assert.equal(p.depth(), 1);
    await p.back();
    assert.deepEqual([p.where(), p.depth()], [ALL, 0]);
  }
  const p = open({ entries: [all, project, chat, { ...chat, term: 'gone' }] });
  p.home.update(usual());
  p.home.go({ chat: 'limits' });
  await p.settled();
  assert.deepEqual([p.where(), p.depth()], [at(null, 'limits'), 1], 'a notification that comes before the way back is done');
});

/* ---------- Subagents ----------
   The IDs of those that are open stand in `agent`, the outermost first. */
const opens = p => p.calls.filter(([what]) => what === 'openChat').map(([, ...args]) => args);
test('a subagent is one step on top of its chat, a nested one another; Back and ← undo one at a time', async () => {
  for (const undo of ['Back', '←']) {
    const p = open(), back = async () => { if (undo === 'Back') return p.back(); p.$('#chat-close').click(); await p.settled(); };
    p.home.update(usual());
    p.tab('storefront'); p.tap('data-chat="checkout"');
    p.home.go({ agent: 'a1' });
    assert.deepEqual([p.where(), p.depth()], [at('storefront', 'checkout', 'a1'), 3]);
    p.home.go({ agent: 'a1/b2' });
    assert.deepEqual([p.where(), p.depth()], [at('storefront', 'checkout', 'a1/b2'), 4]);
    for (const [where, depth] of [[at('storefront', 'checkout', 'a1'), 3], [at('storefront', 'checkout'), 2], [at('storefront'), 1]]) {
      await back();
      assert.deepEqual([p.where(), p.depth(), p.history.state.agent], [where, depth, where.agent], undo);
    }
    assert.deepEqual(opens(p), [['checkout', null, null], ['checkout', 'a1', null], ['checkout', 'b2', null], ['checkout', 'a1', 'b2'], ['checkout', null, 'a1']], `${undo}: each shows once, and says which one was left`);
    assert.deepEqual(p.calls.at(-1), ['closeChat']);
  }
});
test('the main chat can be opened from any depth, and knows which of its own subagents was left', async () => {
  const p = open();
  p.home.update(usual());
  p.tap('data-chat="checkout"'); p.home.go({ agent: 'a1' }); p.home.go({ agent: 'a1/b2' });
  p.home.go({ agent: null });
  await p.settled();
  assert.deepEqual([p.where(), p.depth(), opens(p).at(-1)], [at(null, 'checkout'), 1, ['checkout', null, 'a1']]);
});
test('closing the chat or opening another takes the subagents’ steps along', async () => {
  const ways = {
    'another chat': [p => p.tap('data-chat="limits"'), at(null, 'limits'), 1],
    'a notification of this session, whose question stands in its own chat': [p => p.home.go({ chat: 'checkout' }), at(null, 'checkout'), 1],
    'the end of the session': [p => p.home.update(listOf([run('limits', 'api-gateway')])), ALL, 0],
    'another chat, tapped as a menu closes that had opened a subagent': [p => {
      p.history.pushState({ ...p.history.state, menu: true }, '');
      p.home.go({ agent: 'a1/b2/c3' });
      p.home.go({ chat: 'limits' });
    }, at(null, 'limits'), 1],
  };
  for (const [what, [way, end, depth]] of Object.entries(ways)) {
    const p = open();
    p.home.update(usual());
    p.tap('data-chat="checkout"'); p.home.go({ agent: 'a1' }); p.home.go({ agent: 'a1/b2' });
    way(p);
    await p.settled();
    assert.deepEqual([p.where(), p.depth(), { ...p.history.state }], [end, depth, { ...end, find: false }], what);
    if (!depth) continue;
    assert.deepEqual(opens(p).at(-1), [end.chat, null, end.chat === 'checkout' ? 'a1' : null], what);
    await p.back();
    assert.deepEqual([p.where(), p.depth()], [ALL, 0], `${what}, then Back`);
  }
});
test('a tab changed beside a subagent stays, and leaves no dead step', async () => {
  const p = open();
  p.home.update(usual());
  p.tap('data-chat="checkout"'); p.home.go({ agent: 'a1' }); p.tab('api-gateway');
  p.$('#chat-close').click();
  await p.settled();
  assert.deepEqual([p.where(), p.depth()], [at('api-gateway', 'checkout'), 2]);
  await p.back();
  assert.deepEqual([p.where(), p.depth()], [at(null, 'checkout'), 1]);
});
test('a reload with a subagent open shows it again, and Back leads to its chat', async () => {
  const step = (...a) => ({ ...at(...a), find: false }), all = { ...ALL, find: false }, chat = step(null, 'checkout'), sub = step(null, 'checkout', 'a1'), nested = step(null, 'checkout', 'a1/b2');
  for (const dead of [[], [{ ...nested, menu: true }], [{ ...nested, settings: true }, { ...nested, settings: true, viewer: true }]]) {
    const p = open({ entries: [all, chat, sub, nested, ...dead] });
    await p.settled();
    assert.deepEqual([p.where(), p.depth(), p.calls, p.$('.app').classList.contains('open')], [at(null, 'checkout', 'a1/b2'), 3, [['openChat', 'checkout', 'b2', null]], true], 'before there is a list');
    p.home.update(usual());
    for (const where of [at(null, 'checkout', 'a1'), at(null, 'checkout'), ALL]) { await p.back(); assert.deepEqual(p.where(), where); }
    assert.equal(p.depth(), 0);
  }
  const p = open({ entries: [all, step('storefront', 'gone'), step('storefront', 'gone', 'a1')] });
  p.home.update(usual());
  await p.settled();
  assert.deepEqual([p.where(), p.calls.at(-1)], [at('storefront'), ['toast', 'This session has ended.']], 'it ended meanwhile');
});
test('a second tap on the same line while it opens adds no step', async () => {
  for (const menu of [false, true]) {
    const p = open();
    p.home.update(usual());
    p.tap('data-chat="checkout"');
    if (menu) p.history.pushState({ ...p.history.state, menu: true }, '');  // "2 running": the list gives way first
    p.home.go({ agent: 'a1' }); p.home.go({ agent: 'a1' });
    await p.settled();
    p.home.go({ agent: 'a1' });
    assert.deepEqual([p.where(), p.depth(), opens(p).length], [at(null, 'checkout', 'a1'), 2, 2]);
    await p.back();
    assert.deepEqual([p.where(), p.depth()], [at(null, 'checkout'), 1]);
  }
});
test('the focus goes to ← when the line it was on went with its chat, and stays where it is otherwise', async () => {
  const p = open();
  p.home.update(usual());
  p.tap('data-chat="checkout"');
  p.doc.activeElement = p.doc.body;
  p.home.go({ agent: 'a1' });
  assert.equal(p.doc.activeElement, p.$('#chat-close'));
  const field = p.$('#chat-input');
  field.parentElement = p.$('#chat');
  field.focus();
  await p.back();
  assert.equal(p.doc.activeElement, p.$('#chat-close'), 'the field is another chat’s now');
  p.find('data-chat="limits"').focus();
  p.home.go({ agent: 'a1' });
  assert.equal(p.doc.activeElement.dataset.key, 'session:limits');
});
test('that the session needs the user is read out while one of its subagents is open', async () => {
  const p = open(), needs = run('checkout', 'storefront', { state: 'needs', need: 'question', needText: 'Which one?' });
  p.home.update(usual());
  p.tap('data-chat="checkout"');
  p.home.update(listOf([needs]));
  assert.equal(p.heard(), '', 'its chat says it');
  p.home.update(usual());
  p.home.go({ agent: 'a1' });
  p.home.update(listOf([needs]));
  assert.equal(p.heard(), 'storefront needs you: Which one?');
});

test('focus that went with what closed goes to the row of the chat, or to the open tab', async () => {
  const p = open(), focus = () => p.doc.activeElement?.dataset.key;
  p.home.update(usual());
  p.tap('data-chat="checkout"');
  p.$('#chat-close').focus();
  p.$('#chat-close').parentElement = p.$('#chat');
  p.$('#chat-close').click();
  await p.settled();
  assert.equal(focus(), 'session:checkout');
  p.list.querySelector('[data-project="/proj/api-gateway"]').focus();
  p.tap('data-project="/proj/api-gateway"');
  assert.deepEqual([focus(), p.$('#tabs').contains(p.doc.activeElement)], ['project:/proj/api-gateway', true]);
  p.tap('data-chat="limits"');
  p.tab('storefront');
  p.doc.activeElement = p.doc.body;
  p.$('#chat-close').click();
  await p.settled();
  assert.deepEqual([focus(), p.$('#tabs').contains(p.doc.activeElement)], ['project:/proj/storefront', true], 'its row is not on this tab');
  p.tap('data-chat="checkout"');
  p.find('data-chat="guest"').focus();
  await p.back();
  assert.equal(focus(), 'session:guest', 'focus that is somewhere stays');
  p.tab(null);
  await p.settled();
  p.tap('data-chat="checkout"');
  p.tab('storefront');
  const field = p.$('#chat-input');
  field.parentElement = p.$('#chat');
  field.focus();
  await p.back();
  assert.deepEqual([p.where(), p.doc.activeElement === field], [at(null, 'checkout'), true], 'also in the chat beside a tab that changes');
});

test('a session that ended in its own chat hands the focus on: the next row, or the one before it, or the tab', async () => {
  const p = open(), focus = () => p.doc.activeElement?.dataset.key;
  p.home.update(usual());
  p.tab('storefront');
  p.$('#chat-close').parentElement = p.$('#chat');
  for (const [name, next] of [['guest', 'session:checkout'], ['checkout', 'project:/proj/storefront']]) {
    p.tap(`data-chat="${name}"`);
    p.$('#chat-close').focus();
    await p.home.end(name);
    await p.settled();
    assert.deepEqual([p.where(), focus()], [at('storefront'), next], name);
  }
  // By itself, with news in between.
  p.tab(null);
  p.home.update(usual());
  p.pass(6000);
  await p.settled();
  p.tap('data-chat="checkout"');
  p.$('#chat-close').focus();
  p.home.update(listOf([run('newer'), ...usual().running]));
  p.home.update(listOf([run('newer'), ...usual().running.slice(1)]));
  p.pass(6000);
  await p.settled();
  assert.deepEqual([p.where(), focus()], [ALL, 'session:guest']);
});
test('the focus is back on what opened a Terminal, or on its row that was painted anew, or on the next one', () => {
  const p = open(), focus = () => p.doc.activeElement?.dataset.key, shell = run('shell', 'infra', { provider: 'terminal', chat: false });
  p.home.update(listOf([shell, ...usual().running]));
  const opener = p.find('data-term="shell"');
  opener.focus();
  const closed = (how = () => {}) => {
    p.history.pushState({ ...p.history.state, term: 'shell' }, '');
    p.doc.activeElement = p.doc.body;
    how();
    p.home.termClosed(opener);
    return focus();
  };
  assert.equal(closed(), 'session:shell');
  assert.equal(closed(() => p.home.update(listOf([{ ...shell, displayName: 'Renamed' }, ...usual().running]))), 'session:shell');
  assert.equal(opener.isConnected, false, 'painted anew');
  assert.equal(closed(() => p.home.update(usual())), 'session:checkout');
});
test('a chat that lies over the list takes the focus, and what is behind it cannot be reached; beside it nothing changes', async () => {
  const p = open(), behind = () => ['.topbar', '#home', '#new-fab'].map(s => Boolean(p.$(s).inert)).join(), beside = on => Object.defineProperty(p.$('#chat'), 'offsetLeft', { configurable: true, value: on ? 300 : 0 });
  p.$('.app').contains = e => p.list.contains(e);
  p.home.update(usual());
  beside(true);
  p.find('data-chat="checkout"').focus();
  p.tap('data-chat="checkout"');
  assert.deepEqual([behind(), p.doc.activeElement.dataset.key], ['false,false,false', 'session:checkout']);
  beside(false);
  p.fire('resize');
  assert.deepEqual([behind(), p.doc.activeElement === p.$('#chat-close')], ['true,true,true', true]);
  p.$('#chat-input').focus();
  p.fire('resize');
  assert.equal(p.doc.activeElement, p.$('#chat-input'), 'a keyboard that folds takes no focus');
  beside(true);
  p.fire('resize');
  assert.equal(behind(), 'false,false,false');
  beside(false);
  p.fire('resize');
  p.doc.activeElement = p.doc.body;
  await p.back();
  assert.deepEqual([behind(), p.doc.activeElement.dataset.key], ['false,false,false', 'session:checkout']);
});

test('opening a chat brings its row into view, and closing returns to the place from before', async () => {
  const p = open();
  p.home.update(usual());
  // Each row is 100 px high, and the list shows 400.
  p.doc.placed = e => { const i = p.list.querySelectorAll('[data-key]').indexOf(e), top = i * 100 - p.list.scrollTop; return e === p.list ? { top: 0, bottom: 400 } : { top, bottom: top + 100 }; };
  p.list.scrollTop = 300;
  p.list.querySelector('[data-chat="limits"]').scrollIntoView = function () { this.seen++; p.list.scrollTop = 40; };
  p.tap('data-chat="limits"');
  assert.equal(p.find('aria-current="true"').seen, 1);
  await p.back();
  assert.equal(p.list.scrollTop, 300);
  p.tap('data-chat="limits"');
  p.list.scrollTop = 170;
  await p.back();
  assert.equal(p.list.scrollTop, 170, 'scrolled beside the chat');

  p.tap('data-chat="limits"');
  p.tab('storefront'); p.list.scrollTop = 25;
  p.$('#chat-close').click();
  await p.settled();
  assert.equal(p.list.scrollTop, 25, 'the tab changed: this is another list');
});
test('a tap on the open tab scrolls its list to the top, a hold does not', () => {
  for (const calm of [false, true]) {
    const p = open({ calm }), tab = name => name ? p.$('#tabs').querySelector(`[data-project="/proj/${name}"]`) : p.$('#tabs').querySelector('[data-all]');
    const press = (name, ms) => { tab(name).dispatch('pointerdown', { timeStamp: 1000 }); tab(name).dispatch('click', { detail: 1, timeStamp: 1000 + ms }); return p.list.scrollTop; };
    p.home.update(usual());
    p.list.scrollTop = 300;
    assert.equal(press(null, 700), 300, 'held');
    assert.equal(press(null, 100), 0);
    assert.deepEqual([p.list.scrolled, p.where(), p.depth()], [[[0, calm ? 'instant' : 'smooth']], ALL, 0]);
    p.list.scrollTop = 300;
    press('storefront', 100);
    assert.equal(press(null, 700), 300, 'another tab opens where it was, however long the finger stays');
    tab().click();
    assert.equal(p.list.scrollTop, 0, 'Enter has no press');
  }
});
test('each tab keeps its place', async () => {
  const p = open();
  p.home.update(usual());
  p.list.scrollTop = 300;
  p.tab('storefront');
  assert.equal(p.list.scrollTop, 0);
  p.list.scrollTop = 70;
  await p.back();
  assert.equal(p.list.scrollTop, 300);
  p.tab('storefront');
  assert.equal(p.list.scrollTop, 70);
});

test('a chat whose session ended closes and says so; one that was never listed stays', async () => {
  const p = open();
  p.home.update(usual());
  p.home.go({ chat: 'brand-new' });
  p.home.update(usual());
  assert.equal(p.where().chat, 'brand-new');
  p.home.update(listOf([run('brand-new'), ...usual().running]));
  p.home.update(usual());
  await p.settled();
  assert.deepEqual([p.where(), p.depth(), p.calls.slice(1)], [ALL, 0, [['closeChat'], ['toast', 'This session has ended.']]]);
});
test('a session that ends under its Terminal or settings takes the chat with it once they are closed', async () => {
  const p = open();
  p.home.update(usual());
  p.tap('data-chat="checkout"');
  p.history.pushState({ ...p.history.state, settings: true }, '');
  p.home.update(listOf([]));
  assert.equal(p.where().chat, 'checkout');
  await p.back(); await p.settled();
  assert.deepEqual([p.where(), p.depth(), p.calls.at(-1)], [ALL, 0, ['toast', 'This session has ended.']]);
});

test('a session started elsewhere opens its own claude.ai link, or says what is missing', () => {
  const p = open(), outside = more => run('claude', 'infra', { external: true, chat: false, ...more });
  p.home.update(listOf([outside({ sid: 'a', rcLink: null }), outside({ sid: 'b', rcLink: 'https://claude.ai/code/b' })]));
  const rows = p.list.querySelectorAll('button[data-claude]'), followed = [];
  p.list.querySelector('a[data-claude]').addEventListener('click', e => followed.push(e.target.attrs.href));
  rows[0].click();
  assert.deepEqual([followed, p.calls], [[], [['toast', 'No Claude link. Run /remote-control in the original terminal.']]]);
  rows[1].click();
  assert.deepEqual([followed, p.calls.slice(1)], [['https://claude.ai/code/b'], [['api', '/api/opened', { name: 'claude' }]]]);
  assert.deepEqual(p.where(), ALL);
});
test('the Claude icon tells the agent and opens no chat', () => {
  const p = open();
  p.home.update(usual());
  p.tap('data-key="claude:checkout"');
  assert.deepEqual([p.calls, p.where()], [[['api', '/api/opened', { name: 'checkout' }]], ALL]);
});
test('a terminal opens as one, and the globe opens the browser under the name of its project', () => {
  const p = open();
  p.home.update(listOf([run('shell', 'infra', { provider: 'terminal', chat: false, displayName: 'Terminal' }), run('checkout', 'storefront', { browser: true })]));
  p.tap('data-term="shell"'); p.tap('data-web="checkout"');
  assert.deepEqual(p.calls, [['openTerm', 'shell', 'Terminal'], ['openBrowser', 'checkout', 'storefront']]);
  assert.deepEqual(p.where(), ALL);
});
test('the long lists unfold in place and fold again', () => {
  const p = open(), quiet = ['a', 'b', 'c', 'd', 'e'].map((d, i) => ({ dir: `/proj/${d}`, ts: min(9999 + i) }));
  p.home.update(listOf(Array.from({ length: 8 }, (_, i) => run(`q${i}`, 'storefront', { state: 'needs', need: 'reply', needText: 'Go on?' })), { projects: quiet }));
  const counts = () => [p.list.querySelectorAll('[data-chat]').length, p.list.querySelectorAll('[data-project]').length];
  assert.deepEqual(counts(), [6, 3]);
  p.tap('data-more="needs"'); p.tap('data-more="quiet"');
  assert.deepEqual(counts(), [8, 5]);
  p.tap('data-more="needs"');
  assert.deepEqual(counts(), [6, 5]);
});

test('the search field takes the place of the tabs, and Back or its button ends the search', async () => {
  const p = open(), shown = () => [p.$('.tabs-wrap').hidden, p.$('#find').hidden];
  p.home.update(usual());
  p.tab('storefront');
  p.$('#find-open').click();
  assert.deepEqual([shown(), p.doc.activeElement, p.depth()], [[true, false], p.$('#search'), 2]);
  p.pass(200);
  p.type('limit');
  p.home.update(found('limit', [run('checkout'), run('limits', 'api-gateway', { matched: true })], { pinned: [{ sid: 'p', dir: '/proj/infra', ts: min(99), prompts: [] }], resumable: [{ sid: 'i', dir: '/proj/infra', ts: min(99), prompts: [], matched: true }] }));
  assert.ok(p.find('data-chat="limits"') && !p.find('data-chat="checkout"') && !p.find('data-past="p"'));
  assert.ok(p.find('data-past="i"') && !p.list.querySelector('.h-path'), 'of every project, whatever tab was open');
  assert.doesNotMatch(p.list.text, /Nothing needs you/);
  p.tap('data-chat="limits"');
  await p.back();
  assert.ok(p.find('data-chat="limits"') && !p.find('data-chat="checkout"'), 'Back from a result returns to the results');
  p.$('#search-clear').click();
  await p.settled();
  assert.deepEqual([shown(), p.where(), p.depth(), p.calls.at(-1)], [[false, true], at('storefront'), 1, ['endSearch']]);
  assert.ok(p.find('data-chat="checkout"'), 'the project is back at once, before the next answer');
  p.$('#find-open').click();
  await p.back();
  assert.deepEqual([shown(), p.where()], [[false, true], at('storefront')]);
});
test('a project opened from the results ends the search', async () => {
  const p = open();
  p.home.update(usual());
  p.$('#find-open').click();
  p.type('limit');
  p.home.update(found('limit', [run('limits', 'api-gateway', { matched: true })]));
  p.tap('data-project="/proj/api-gateway"');
  assert.deepEqual([p.where(), p.depth(), p.$('#find').hidden, p.calls.at(-1)], [at('api-gateway'), 1, true, ['endSearch']]);
});
test('a search without a match says so, and so does an agent that cannot search', () => {
  const p = open();
  p.home.update(usual());
  p.$('#find-open').click();
  p.type('nothing');
  p.home.update(found('nothing', [run('checkout')]));
  assert.equal(p.list.text, 'No matches', 'once');
  p.home.update({ ...usual(), asked: 'nothing' });
  assert.match(p.list.text, /^This agent can’t search yet\. Update it to search\./);
  assert.ok(p.find('data-chat="checkout"'));
});

/* ---------- New session ---------- */
const bare = (name, project, more) => run(name, project, { displayName: null, sid: null, rcLink: null, ...more });  // as the agent lists it first
const keysOf = p => p.list.querySelectorAll('button').map(b => b.dataset.key).filter(key => key?.startsWith('session:')).map(key => key.slice(8));
const startingOf = p => p.list.querySelectorAll('.h-item').filter(e => /Starting…/.test(e.text)).map(e => e.text.replace(/\s+/g, ' ').trim());
const NEW = 'New session now Starting…', busyDay = () => listOf([run('q', 'storefront', { state: 'needs', need: 'reply', needText: 'Go on?', since: min(1) }), run('pin', 'storefront', { pinned: true }), run('limits', 'api-gateway')]);

test('the plus asks for a folder: that of the open project, none on All', () => {
  const p = open();
  p.home.update(usual());
  p.$('#new-fab').click(); p.tab('storefront'); p.$('#new-fab').click();
  assert.deepEqual([p.calls, p.doc.activeElement], [[['openNew', null], ['openNew', '/proj/storefront']], p.$('#new-fab')], 'and has the focus, for the dialog to give it back');
  p.$('#new-fab').dispatch('click', { detail: 2 });
  assert.equal(p.calls.length, 2, 'the second tap of two on Launch, which lies over it');
});
test('a started session opens its project and stands on top of it, "Starting…", until the agent reports it', async () => {
  for (const more of [{}, { displayName: null }, { sid: null }]) {
    const p = open();
    p.home.update(busyDay());
    p.home.started({ name: 'new', dir: '/proj/storefront' });
    assert.deepEqual([p.where(), p.depth(), keysOf(p), startingOf(p)], [at('storefront'), 1, ['new', 'q', 'pin'], [NEW]]);
    p.find('data-key="session:new"').click();
    p.home.update({ ...busyDay(), running: [...busyDay().running, bare('new')] });
    assert.deepEqual([keysOf(p), startingOf(p), p.find('data-chat="new"')], [['new', 'q', 'pin'], [NEW], null], 'in place of the bare row');
    p.pass(5000);
    p.home.update({ ...busyDay(), running: [run('new', 'storefront', { since: min(0), ...more }), ...busyDay().running] });
    assert.deepEqual([startingOf(p), p.find('data-chat="new"') !== null, p.calls], [[], true, []], 'it opens nothing by itself');
    p.home.update(busyDay());
    assert.deepEqual(keysOf(p), ['q', 'pin'], 'and when it ends it is gone');
    await p.back();
    assert.deepEqual([p.where(), p.depth()], [ALL, 0]);
  }
});
test('after 30 s without a report it is what the agent says, or gone', () => {
  for (const [listed, after] of [[[bare('new')], ['q', 'pin', 'new']], [[], ['q', 'pin']]]) {
    const p = open();
    p.home.update(busyDay());
    p.home.started({ name: 'new', dir: '/proj/storefront' });
    p.home.update({ ...busyDay(), running: [...busyDay().running, ...listed] });
    p.pass(29900);
    assert.deepEqual([startingOf(p).length, p.timers.size], [1, 1], 'one timer, for the end');
    p.pass(100);
    assert.deepEqual([startingOf(p), keysOf(p), p.timers.size], [[], after, 0]);
  }
});
test('the end of the 30 s waits for the mouse like any update', () => {
  const p = open();
  p.home.update(busyDay());
  p.home.started({ name: 'new', dir: '/proj/storefront' });
  p.pass(29000);
  mouse(p.list, 'pointermove');
  p.pass(4900);
  p.home.update();
  assert.equal(startingOf(p).length, 1);
  p.pass(100);
  assert.equal(startingOf(p).length, 0);
});
test('a project that never ran here has a name and a place while its session starts', () => {
  const p = open();
  p.home.update(busyDay());
  p.home.started({ name: 'new', dir: '/proj/press-kit' });
  assert.deepEqual([tabsOf(p), p.$('#tabs').querySelector('[aria-selected="true"]').text, startingOf(p)], [['press-kit', 'storefront', 'api-gateway'], 'press-kit', [NEW]]);
  p.home.update(busyDay());
  p.tab(null);
  assert.ok(headsOf(p).includes('press-kit'), 'also on All');
  p.pass(30000);
  assert.deepEqual([tabsOf(p), headsOf(p).includes('press-kit')], [['storefront', 'api-gateway'], false]);
});
test('Resume stays where it is, and the session has its title', () => {
  const p = open();
  p.home.update(busyDay());
  p.home.started({ name: 'new', dir: '/proj/infra', title: '[Claude] infra · Restore a backup', stay: true });
  assert.deepEqual([p.where(), startingOf(p), headsOf(p)[0]], [ALL, ['Restore a backup now Starting…'], 'infra']);
});
test('it shows at once, whatever waits or is newer, and before the first answer there is only its tab', () => {
  const p = open();
  p.home.update(busyDay());
  mouse(p.list, 'pointermove');
  p.home.update(listOf([run('q', 'storefront', { state: 'needs', needText: 'Go on?', since: NOW + 99000 })]));
  p.home.started({ name: 'new', dir: '/proj/storefront' });
  assert.equal(keysOf(p)[0], 'new', 'under the mouse, and with a clock behind the agent\'s');
  const early = open();
  early.home.started({ name: 'new', dir: '/proj/storefront' });
  assert.deepEqual(early.where(), at('storefront'));
  early.home.update(busyDay());
  assert.equal(keysOf(early)[0], 'new');
});
test('the tab moves to the folder the agent reports, when a link was typed', async () => {
  const link = p => { p.home.started({ name: 'new', dir: '/link' }); p.pass(200); }, real = () => listOf([run('new', 'mobile-app'), ...usual().running]);  // the tab has glided to the middle
  const p = open();
  p.home.update(usual());
  link(p);
  assert.deepEqual(p.where(), { ...ALL, tab: '/link' });
  p.home.update(real());
  assert.deepEqual([p.where(), p.depth(), keysOf(p), tabsOf(p).length], [at('mobile-app'), 1, ['new'], 3]);
  await p.back();
  assert.deepEqual(p.where(), ALL);

  const other = open();
  other.home.update(usual());
  link(other); other.tab('storefront'); other.pass(200);
  other.home.update(real());
  assert.deepEqual(other.where(), at('storefront'), 'the user has gone elsewhere');
  other.home.started({ name: 'again', dir: '/proj/storefront', stay: true });
  other.home.update(listOf([run('again', 'infra'), ...real().running]));
  assert.deepEqual(other.where(), at('storefront'), 'nothing was opened for it');

  const under = open();
  under.home.update(usual());
  link(under);
  under.history.pushState({ ...under.history.state, term: 'x' }, '');
  under.home.update(real());
  await under.settled();
  assert.deepEqual([under.where().tab, under.depth()], ['/link', 2], 'it takes no Terminal away');
  await under.back();
  assert.deepEqual([under.where(), under.depth()], [at('mobile-app'), 1]);

  const menu = open();
  menu.home.update(usual());
  link(menu);
  menu.history.pushState({ ...menu.history.state, menu: true }, '');
  menu.home.update(real());
  assert.equal(menu.where().tab, '/link', 'nor what a menu stands on');
  menu.onTop.delete('menu'); menu.home.tidy(); menu.home.tidy();
  await menu.settled();
  assert.deepEqual([menu.where(), menu.depth()], [at('mobile-app'), 1], 'closed by itself, and only one step back');
});
test('a report that comes before the dialog has gone, or before the answer to Launch', async () => {
  const real = () => listOf([run('new', 'mobile-app'), ...usual().running]), dialog = p => p.history.pushState({ ...p.history.state, new: true }, '');
  const p = open();
  p.home.update(usual());
  dialog(p);
  p.home.started({ name: 'new', dir: '/link' });
  p.home.update(real());
  await p.settled();
  assert.deepEqual([p.where(), p.depth(), startingOf(p)], [at('mobile-app'), 1, []]);

  const late = open();
  late.home.update(real());
  late.home.started({ name: 'new', dir: '/link' });
  assert.deepEqual([late.where(), startingOf(late), late.timers.size], [at('mobile-app'), [], 0]);
});
test('a chat that was held back opens with the project of a launch, one step each', async () => {
  let typed = true;
  const p = open({ unsaved: () => typed });
  p.home.update(usual());
  p.history.pushState({ ...p.history.state, new: true }, '');
  p.home.go({ chat: 'limits' });
  typed = false;
  p.home.started({ name: 'new', dir: '/proj/storefront' });
  await p.settled();
  assert.deepEqual([p.where(), p.depth()], [at('storefront', 'limits'), 2]);
  await p.back();
  assert.deepEqual([p.where(), p.depth()], [at('storefront'), 1]);
});
test('a plain terminal is ready as soon as it is listed', () => {
  const p = open();
  p.home.update(usual());
  p.home.started({ name: 'sh', dir: '/proj/infra' });
  p.pass(200);
  p.home.update(listOf([bare('sh', 'infra', { provider: 'terminal', chat: false, state: undefined }), ...usual().running]));
  assert.ok(p.find('data-term="sh"') && !startingOf(p).length);
});
test('an agent that does not say the name gets its project opened', () => {
  const p = open();
  p.home.update(usual());
  p.home.started({ dir: '/proj/infra' });
  assert.deepEqual([p.where(), startingOf(p), p.timers.size], [at('infra'), [], 0]);
});
test('a session started from a search ends it, and is no result of one', () => {
  const p = open(), results = () => found('limit', [run('limits', 'api-gateway', { matched: true }), run('checkout')]);
  p.home.update(usual());
  p.$('#find-open').click();
  p.type('limit');
  p.home.update(results());
  p.home.started({ name: 'old', dir: '/proj/infra', stay: true });
  p.home.update(results());
  assert.deepEqual(keysOf(p), ['limits']);
  p.home.started({ name: 'new', dir: '/proj/storefront' });
  assert.deepEqual([p.where(), p.$('#find').hidden, startingOf(p)], [at('storefront'), true, [NEW]]);
});

// The dialog itself is app.js: its section, on stand-ins for the elements, the history and the agent.
function launcher() {
  let now = 0;
  const nodes = {}, listeners = [], entries = [{ tab: null }], calls = [], asked = [];
  const $ = selector => nodes[selector] ||= {
    on: {}, value: '', textContent: '', disabled: false, open: false,
    addEventListener(type, f) { (this.on[type] ||= []).push(f); },
    fire(type, e = {}) { for (const f of this.on[type] || []) f({ target: this, detail: 1, preventDefault() {}, ...e }); },
    showModal() { this.open = true; }, close() { if (this.open) { this.open = false; this.fire('close'); } },
    focus() {}, toggleAttribute() {},
  };
  const history = { get state() { return entries.at(-1); }, pushState(s) { entries.push(s); }, back() { entries.pop(); for (const f of listeners) f(); } };
  const source = read('app.js');
  const context = {
    $, history, performance: { now: () => now }, gen: 1, ICONS: {}, root: { classList: { contains: () => false } }, document: { activeElement: null, body: null },
    addEventListener: (_, f) => listeners.push(f), clearTimeout() {}, setTimeout() {}, closeOtherMenus() {},
    modelDD: { value: 'opus' }, effortDD: { value: 'high' }, refreshModels: (_, dir) => { calls.push(['models', dir ?? $('#dir').value]); },
    api: (path, body) => new Promise((yes, no) => { asked.push({ path, body: { ...body }, yes, no: text => no(new Error(text)) }); }),
    toast: text => calls.push(['toast', text]), poll: () => calls.push(['poll']), cdashRemote: {}, cdashSchedules: { setUp: (name, s) => calls.push(['setUp', name, { ...s }]) }, Intl, NO_ANSWER: 'The agent did not answer.',
    // As home.js: the step of what has closed goes.
    cdashHome: { started: s => calls.push(['started', { ...s }]), tidy() { const id = { new: '#new', picker: '#picker', logs: '#logs-dialog' }[Object.keys(history.state).at(-1)]; if (id && !$(id).open) history.back(); } },
  };
  runInNewContext(`${source.slice(source.indexOf('/* ---------- Dialogs that'), source.indexOf('/* ---------- Rename dialog'))}\nthis.openNew = openNew; this.typed = typed;`, context);
  const dir = $('#dir');
  return {
    $, asked, calls, entries, back: () => history.back(), open: dir => { context.openNew(dir); now += 1000; }, openNew: context.openNew, typed: () => Boolean(context.typed()),
    pass: ms => { now += ms; },
    // A tap on Launch, or the click that Enter makes in the field: that one has the detail 0.
    press: (detail, late = 0) => { let on = !$('#launch').disabled; $('#launch').fire('click', { detail, timeStamp: now - late, preventDefault() { on = false; } }); if (on) $('#launcher').fire('submit'); },
    // Enter, as a browser takes it: the key first, and its click only where nobody stopped the key.
    enter: (on, repeat) => { let go = true; $(on).fire('keydown', { key: 'Enter', repeat, preventDefault() { go = false; } }); return go; },
    type: text => { dir.value = text; dir.fire('input'); }, launch: () => $('#launcher').fire('submit'), settled: () => new Promise(setImmediate),
    says: () => [$('#new').open, dir.value, $('#launch').textContent, $('#launch').disabled, $('#launch-error').textContent],
  };
}
test('New session opens with the folder it is given, and forgets what was typed and not launched', () => {
  const p = launcher();
  p.open('/proj/storefront');
  assert.deepEqual([p.says(), p.typed()], [[true, '/proj/storefront', 'Launch', false, ''], false]);
  p.type('  ');
  assert.equal(p.$('#launch').disabled, true, 'no folder, no launch');
  p.type('/proj/x');
  assert.deepEqual([p.$('#launch').disabled, p.typed()], [false, true]);
  p.$('#new-cancel').onclick();
  assert.deepEqual([p.$('#new').open, p.typed(), p.entries.length], [false, false, 1], 'its step in the history went with it');
  assert.equal(p.$('#dir').value, '', 'nothing asks for its models any more');
  p.open(null);
  assert.deepEqual([p.says(), p.entries.length], [[true, '', 'Launch', true, ''], 2]);
  p.back();
  assert.equal(p.$('#new').open, false, 'Back closes it');
});
test('a tap beside a dialog closes it, unless it is the second of the two that opened it or a selection that ends out there', () => {
  const p = launcher(), dlg = p.$('#new'), click = (detail, from = dlg) => { dlg.fire('pointerdown', { target: from }); dlg.fire('click', { detail }); return dlg.open; };
  p.open('/proj/storefront');
  assert.equal(click(2), true);
  assert.equal(click(1, p.$('#dir')), true);
  assert.equal(click(1), false);
});
test('the second tap of two starts nothing and opens nothing; Enter counts at once', async () => {
  const p = launcher();
  p.openNew('/proj/storefront');
  p.press(1);
  p.pass(600);
  p.press(1, 400);
  assert.deepEqual([p.says(), p.asked], [[true, '/proj/storefront', 'Launch', false, ''], []], 'the second tap on the plus lands on Launch, also when the page is slow to say so');
  p.press(2);
  assert.deepEqual(p.asked, [], 'or when it comes late, and counts as the second');
  p.press(0, 600);
  assert.equal(p.asked.length, 1);
  p.pass(9000);
  p.asked[0].yes({ name: 'new' });
  await p.settled();
  p.back();
  p.pass(400);
  p.openNew('/proj/storefront');
  assert.equal(p.$('#new').open, false, 'the second tap on Launch lands on the plus');
  p.pass(200);
  p.open('/proj/storefront');
  assert.equal(p.$('#new').open, true);
  p.press(1);
  p.$('#new-cancel').onclick();
  p.asked[1].yes({ name: 'newer' });
  await p.settled();
  p.openNew('/proj/infra');
  assert.deepEqual(p.says(), [true, '/proj/infra', 'Launch', false, ''], 'it was closed before, by the user');
});
test('a held Enter is one Enter, in the dialog, on the plus and in the Schedules dialogs', () => {
  const p = launcher();
  for (const on of ['#new', '#new-fab', '#schedules', '#schedule']) assert.deepEqual([p.enter(on, false), p.enter(on, true)], [true, false], on);
});
test('a refused launch keeps the dialog open with what was typed, says why, and can be tried again', async () => {
  const p = launcher();
  p.open('/proj/storefront');
  p.type('/proj/nowhere/');
  p.launch();
  assert.deepEqual([p.says(), { ...p.asked[0], yes: 0, no: 0 }], [[true, '/proj/nowhere/', 'Launching…', true, ''], { path: '/api/launch', body: { dir: '/proj/nowhere', model: 'opus', effort: 'high' }, yes: 0, no: 0 }]);
  p.type('/proj/nowhere');
  assert.equal(p.$('#launch').disabled, true, 'one at a time');
  p.asked[0].no('not a directory: /proj/nowhere');
  await p.settled();
  assert.deepEqual([p.says(), p.typed(), p.calls.filter(c => c[0] !== 'models')], [[true, '/proj/nowhere', 'Launch', false, 'not a directory: /proj/nowhere'], true, [['poll']]]);
  p.launch();
  assert.equal(p.$('#launch-error').textContent, '');
  p.asked[1].yes({ name: 'new' });
  await p.settled();
  assert.equal(p.$('#launch').disabled, true, 'the second click of two launches no second one');
  assert.deepEqual([p.typed(), p.calls.slice(-2)], [false, [['started', { name: 'new', dir: '/proj/nowhere', stay: false }], ['poll']]], 'nothing typed holds the page back any more');
});
test('New schedule is the same form with its own words, and opens the chat that sets it up', async () => {
  const p = launcher(), words = () => [p.$('#new-title').textContent, p.$('#launch').textContent];
  p.openNew('/proj/storefront', { schedule: true }); p.pass(1000);
  assert.deepEqual(words(), ['New schedule', 'Set up']);
  p.launch();
  assert.deepEqual([words()[1], p.asked[0].path, p.asked[0].body], ['Setting up…', '/api/schedules/setup', { dir: '/proj/storefront', model: 'opus', effort: 'high', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }]);
  p.asked[0].yes({ name: 'cdash-setup' });
  await p.settled();
  assert.deepEqual([p.calls.filter(([what]) => what === 'started' || what === 'setUp'), p.typed()], [[['setUp', 'cdash-setup', { dir: '/proj/storefront' }]], false]);
  p.$('#new').close(); p.pass(1000);
  p.open('/proj/storefront');
  assert.deepEqual(words(), ['New session', 'Launch']);
  p.launch();
  assert.equal(p.asked[1].path, '/api/launch');
  assert.equal('timeZone' in p.asked[1].body, false);
  // Closed before the answer came, it opens nothing: the session stands in the list.
  p.$('#new').close();
  p.openNew('/proj/infra', { schedule: true }); p.pass(1000); p.launch(); p.$('#new').close();
  p.asked[2].yes({ name: 'cdash-later' });
  await p.settled();
  assert.deepEqual(p.calls.at(-2), ['started', { name: 'cdash-later', dir: '/proj/infra', stay: true }]);
});
test('an answer that stops half-way sets nothing up as far as the form knows, and it says so', async () => {
  for (const answer of [{}, null]) {  // the app gives null
    const p = launcher();
    p.openNew('/proj/storefront', { schedule: true }); p.pass(1000); p.launch();
    p.asked[0].yes(answer);
    await p.settled();
    assert.deepEqual([p.says(), p.calls.filter(([what]) => what === 'started' || what === 'setUp')], [[true, '/proj/storefront', 'Set up', false, 'The agent did not answer.'], []]);
  }
});
test('a launch whose answer stops half-way has started all the same, and is not offered again', async () => {
  for (const answer of [{}, null]) {
    const p = launcher();
    p.open('/proj/storefront'); p.launch();
    p.asked[0].yes(answer);
    await p.settled();
    assert.deepEqual([p.says()[4], p.calls.filter(([what]) => what === 'started')], ['', [['started', { name: undefined, dir: '/proj/storefront', stay: false }]]]);
  }
});
test('a launch whose dialog was closed meanwhile opens nothing, and says so when it is refused', async () => {
  const p = launcher();
  for (const answer of ['yes', 'no']) {
    p.open('/proj/storefront');
    p.launch();
    p.$('#new').close();
    p.open('/proj/infra');  // for another one
    assert.deepEqual(p.says(), [true, '/proj/infra', 'Launch', false, '']);
    p.asked.at(-1)[answer](answer === 'yes' ? { name: 'new' } : 'no tmux');
    await p.settled();
    assert.deepEqual(p.says(), [true, '/proj/infra', 'Launch', false, '']);
    p.$('#new').close();
  }
  assert.deepEqual(p.calls.filter(c => c[0] === 'started' || c[0] === 'toast'), [['started', { name: 'new', dir: '/proj/storefront', stay: true }], ['toast', 'no tmux']]);
});

/* ---------- Under a finger or the mouse ---------- */
const PROJECTS = ['storefront', 'api-gateway', 'mobile-app', 'infra'];
// One session in each project, the first one used last; `more` is what is special about one.
const used = (names, more = {}) => listOf(names.map((name, i) => run(`s-${name}`, name, { since: min(i + 1), ...more[name] })));
const tabsOf = p => p.$('#tabs').querySelectorAll('[data-project]').map(b => b.dataset.project.slice(6));
const headsOf = p => p.list.querySelectorAll('[data-project]').map(b => b.dataset.project.slice(6)).filter(name => name !== 'docs-site');
let spot = 0;  // the mouse is somewhere else each time
const mouse = (e, type, more) => e.dispatch(type, { pointerType: 'mouse', button: 0, buttons: 0, screenX: ++spot, screenY: 0, ...more });
const rowsOf = p => p.list.querySelectorAll('[data-chat]').map(b => b.dataset.chat);
const finger = (e, type) => e.dispatch(type, { targetTouches: type === 'touchstart' ? [{}] : [] });
const NEWS = used(['infra', 'mobile-app', 'storefront', 'api-gateway']), NEWS_ORDER = ['infra', 'mobile-app', 'storefront', 'api-gateway'];

test('the tabs and the list wait 5 s for a mouse that moved there, and no longer for one that lies there', () => {
  for (const part of ['.tabs-wrap', '#home']) for (const how of ['pointermove', 'wheel']) {
    const p = open(), writes = () => p.doc.writes;
    p.home.update(used(PROJECTS));
    const before = writes();
    for (let i = 0; i < 2; i++) {
      mouse(p.$(part), how);
      p.home.update(used(['new', ...NEWS_ORDER]));
      p.pass(4900);
      assert.deepEqual(writes(), before, `${part}, ${how}: nothing changes`);
    }
    p.pass(100);
    assert.deepEqual([tabsOf(p), headsOf(p), p.timers.size], [['new', ...NEWS_ORDER], ['new', ...NEWS_ORDER], 0], `${part}, ${how}: rows and order together`);
    p.home.update(used(PROJECTS));
    assert.deepEqual(tabsOf(p), PROJECTS, 'it still lies there');
  }
});
test('a mouse that leaves lets the update in, unless it went from the list to the tabs', () => {
  const p = open(), list = p.list, strip = p.$('.tabs-wrap');
  p.home.update(used(PROJECTS));
  mouse(list, 'pointermove');
  p.home.update(NEWS);
  mouse(list, 'pointerleave');
  p.pass(200);
  mouse(strip, 'pointermove');
  p.pass(4900);
  assert.deepEqual(tabsOf(p), PROJECTS, 'the tab it goes to stays');
  mouse(strip, 'pointerleave');
  p.pass(300);
  assert.deepEqual(tabsOf(p), NEWS_ORDER);
});
test('a move that goes nowhere, as Safari sends after the page changed, holds nothing', () => {
  const p = open();
  p.home.update(used(PROJECTS));
  mouse(p.list, 'pointermove', { screenX: 7, screenY: 7 });
  p.home.update(NEWS);
  for (let i = 0; i < 5; i++) { p.pass(1000); mouse(p.list, 'pointermove', { screenX: 7, screenY: 7 }); }
  assert.deepEqual(tabsOf(p), NEWS_ORDER);
});
test('the answer to a search does not wait for the mouse, but for a finger', () => {
  const p = open(), answer = (query, name) => found(query, [run(name, 'storefront', { matched: true })]);
  p.home.update(usual());
  p.$('#find-open').click();
  p.type('gu');
  mouse(p.list, 'pointermove');
  p.home.update(answer('gu', 'guest'));
  assert.deepEqual(rowsOf(p), ['guest'], 'at once: a mouse that moves on would hold it for ever');
  mouse(p.list, 'pointermove');
  p.home.update(answer('gu', 'other'));
  p.pass(4900);
  assert.deepEqual(rowsOf(p), ['guest'], 'the same search again is news like any other');
  p.type('ch');
  finger(p.list, 'touchstart');
  p.home.update(answer('ch', 'checkout'));
  p.pass(9000);
  assert.deepEqual(rowsOf(p), ['guest']);
  finger(p.list, 'touchend');
  p.pass(300);
  assert.deepEqual(rowsOf(p), ['guest'], 'the click may still come');
  p.pass(100);
  assert.deepEqual(rowsOf(p), ['checkout']);
});
test('a list older than 90 s does not wait for the mouse: the user comes back to the page with a hand on it', () => {
  const p = open();
  p.home.update(used(PROJECTS));
  p.pass(90000);
  mouse(p.list, 'pointermove');
  p.home.update(NEWS);
  assert.deepEqual(tabsOf(p), PROJECTS, 'not older yet');
  p.pass(1);
  p.home.update(NEWS);
  assert.deepEqual(tabsOf(p), NEWS_ORDER);
  mouse(p.list, 'pointermove');
  p.home.update(used(PROJECTS));
  assert.deepEqual(tabsOf(p), NEWS_ORDER, 'and this one is new');
});
test('the first list does not wait for a mouse that moves over the empty page', () => {
  const p = open();
  mouse(p.list, 'pointermove');
  p.home.update(listOf([run('guest', 'storefront')]));
  assert.deepEqual(rowsOf(p), ['guest']);
});
test('the second click of two does nothing, two clicks beside each other are two', () => {
  const p = open(), click = (attr, detail) => p.list.querySelector(`[${attr}]`).dispatch('click', { detail });
  p.home.update(usual());
  click('data-project="/proj/storefront"', 1); click('data-chat="checkout"', 2);
  assert.deepEqual(p.where(), at('storefront'), 'the page had turned under it');
  p.$('#tabs').querySelector('[data-all]').dispatch('click', { detail: 1 }); p.$('#tabs').querySelector('[data-project="/proj/api-gateway"]').dispatch('click', { detail: 1 });
  assert.deepEqual(p.where(), at('api-gateway'));
  click('data-chat="limits"', 0);
  assert.deepEqual(p.where(), at('api-gateway', 'limits'), 'a key');
});
test('a click paints what it does, and leaves the update that waits for later', () => {
  const p = open();
  p.home.update(usual());
  mouse(p.list, 'pointermove');
  p.home.update(listOf([run('new'), run('limits', 'api-gateway'), run('guest')]));
  const before = rowsOf(p);
  p.tap('data-chat="checkout"');
  assert.deepEqual([p.find('aria-current="true"').dataset.chat, rowsOf(p)], ['checkout', before], 'the second click of two finds the same row');
  p.pass(5000);
  assert.deepEqual([rowsOf(p).toSorted(), p.where()], [['guest', 'limits', 'new'], ALL]);
});
test('a finger is no mouse: the order catches up when it is up and the scrolling is over', () => {
  const p = open(), row = () => p.find('data-chat="s-storefront"');
  p.home.update(used(PROJECTS));
  row().dispatch('pointermove', { pointerType: 'touch', screenX: 1, screenY: 1 });
  finger(row(), 'touchstart');
  p.home.update(NEWS);
  for (let i = 0; i < 9; i++) { p.pass(100); p.list.dispatch('scroll'); }
  finger(row(), 'touchend');
  for (let i = 0; i < 9; i++) { p.pass(100); p.list.dispatch('scroll'); }
  assert.deepEqual(tabsOf(p), PROJECTS, 'it glides on');
  p.pass(1000);
  assert.deepEqual([tabsOf(p), headsOf(p), p.timers.size], [NEWS_ORDER, NEWS_ORDER, 0]);
});
test('a tab tapped while an update waits is painted at once, and the others move after it', () => {
  const p = open(), tab = p.$('#tabs'), infra = () => tab.querySelector('[data-project="/proj/infra"]');
  p.home.update(used(PROJECTS));
  finger(infra(), 'touchstart');
  p.home.update(used(['mobile-app', 'storefront', 'api-gateway', 'infra']));
  finger(infra(), 'touchend'); infra().click();
  assert.deepEqual([infra().attrs['aria-selected'], tabsOf(p)], ['true', PROJECTS]);
  p.pass(1000);
  assert.deepEqual(tabsOf(p), ['mobile-app', 'storefront', 'api-gateway', 'infra']);
});
test('nothing is painted under a finger, a button, Space, a moving mouse or a scroll; the update lands by itself after it', () => {
  for (const [what, begin, end, ms] of [
    ['a finger on the list', p => finger(p.find('data-chat="s-infra"'), 'touchstart'), p => finger(p.find('data-chat="s-infra"'), 'touchend')],
    ['a finger on the tabs', p => finger(p.$('#tabs').querySelector('[data-all]'), 'touchstart'), p => finger(p.$('#tabs').querySelector('[data-all]'), 'touchcancel')],
    ['a finger on a pointer', p => finger(p.$('#edges'), 'touchstart'), p => finger(p.$('#edges'), 'touchend')],
    ['a button', p => mouse(p.list, 'pointerdown', { buttons: 1 }), p => mouse(p.doc.body, 'pointerup')],
    ['the middle button', p => { mouse(p.list, 'pointerdown', { button: 1, buttons: 4 }); mouse(p.doc.body, 'pointermove', { buttons: 4 }); }, p => mouse(p.doc.body, 'pointerup', { button: 1 })],
    ['Space', p => p.find('data-chat="s-infra"').dispatch('keydown', { key: ' ' }), p => p.doc.body.dispatch('keyup', { key: ' ' })],
    ['a mouse', p => mouse(p.list, 'pointermove'), () => {}, 4900],
    ['Space with a modifier pressed since, which gives it another name', p => p.find('data-chat="s-infra"').dispatch('keydown', { key: ' ' }), p => p.doc.body.dispatch('keyup', { key: '\u00a0' })],
    ['the list scrolls', p => p.list.dispatch('scroll'), () => {}, 150],
    ['the tabs scroll', p => p.$('.tabs-wrap').dispatch('scroll'), () => {}, 150],
  ]) {
    const p = open(), writes = () => p.doc.writes;
    p.home.update(used(PROJECTS));
    const before = writes();
    begin(p);
    p.home.update(NEWS); p.home.update(NEWS);
    p.intervals[0][0]();
    p.pass(ms ?? 5000);
    assert.deepEqual(writes(), before, `${what}: nothing yet`);
    assert.ok(p.timers.size <= 1, `${what}: ${p.timers.size} timers`);
    end(p);
    p.pass(1000);
    assert.match(p.find('data-chat="s-infra"').text, /1m$/, `${what}: then the update`);
    assert.equal(p.timers.size, 0, `${what}: and no timer after it`);
  }
});
test('a tap or click that began before an update opens the row it began on', () => {
  for (const [down, up] of [[e => finger(e, 'touchstart'), e => finger(e, 'touchend')], [e => mouse(e, 'pointerdown', { buttons: 1 }), e => mouse(e, 'pointerup')]]) {
    const p = open();
    p.home.update(used(PROJECTS));
    const row = p.list.querySelectorAll('[data-chat]')[0];
    down(row);
    p.home.update(NEWS);
    p.pass(3000);
    up(row);
    p.pass(50); // the click may come a little later
    assert.ok(row.isConnected);
    row.click();
    assert.deepEqual(p.calls, [['openChat', 's-storefront', null, null]]);
  }
});
test('a session or project that is gone in the waiting update still answers the tap', () => {
  const p = open();
  p.home.update(listOf([run('shell', 'infra', { provider: 'terminal', chat: false, displayName: 'Terminal' }), run('checkout', 'storefront', { browser: true })]));
  mouse(p.list, 'pointermove');
  p.home.update(listOf([]));
  p.tap('data-term="shell"'); p.tap('data-web="checkout"');
  assert.deepEqual(p.calls, [['openTerm', 'shell', 'Terminal'], ['openBrowser', 'checkout', 'storefront']]);
});
test('a chat whose session ended closes once nothing moves, also one tapped after it ended', async () => {
  const p = open();
  p.home.update(usual());
  const row = p.find('data-chat="checkout"');
  finger(row, 'touchstart');
  p.home.update(listOf([run('guest')]));
  finger(row, 'touchend'); row.click();
  assert.deepEqual([p.where(), p.calls], [at(null, 'checkout'), [['openChat', 'checkout', null, null]]]);
  p.pass(1000);
  await p.settled();
  assert.deepEqual([p.where(), p.depth(), p.calls.slice(1)], [ALL, 0, [['closeChat'], ['toast', 'This session has ended.']]]);
});
test('a session started again under its old name is not taken for ended before the next answer', () => {
  const p = open();
  p.home.update(usual());
  p.home.update(listOf([run('guest')]));
  p.home.go({ chat: 'checkout' });
  mouse(p.list, 'pointermove'); mouse(p.list, 'pointerleave');
  p.pass(300);
  p.intervals[0][0]();
  assert.equal(p.where().chat, 'checkout');
});
test('nothing stays down for ever', () => {
  for (const [what, end] of [
    ['a finger the browser takes over', (p, row) => { finger(row, 'touchstart'); finger(row, 'touchcancel'); }],
    ['a finger on what has gone since', (p, row) => { finger(row, 'touchstart'); p.tab('storefront'); p.tab(null); }],
    ['a page that was hidden', (p, row) => { finger(row, 'touchstart'); mouse(p.list, 'pointermove'); mouse(row, 'pointerdown', { buttons: 1 }); p.doc.hidden = true; p.fire('visibilitychange'); }],
    ['a window that lost the focus', (p, row) => { finger(row, 'touchstart'); mouse(row, 'pointerdown', { buttons: 1 }); p.fire('blur'); }],
    ['a button let go where nobody saw it', (p, row) => { mouse(row, 'pointerdown', { buttons: 1 }); mouse(p.doc.body, 'pointermove'); }],
    ['a key whose release went elsewhere', (p, row) => { row.dispatch('keydown', { key: ' ' }); p.fire('blur'); }],
    ['a dragged link', (p, row) => { mouse(row, 'pointerdown', { buttons: 1 }); mouse(row, 'pointercancel'); }],
    ['the right button, whose menu swallows the rest', (p, row) => mouse(row, 'pointerdown', { button: 2, buttons: 2 })],
  ]) {
    const p = open();
    p.home.update(used(PROJECTS));
    end(p, p.find('data-chat="s-storefront"'));
    p.home.update(NEWS);
    p.pass(1000);
    assert.deepEqual(tabsOf(p), NEWS_ORDER, what);
  }
});
test('what the user does is painted at once, with the order as it was', () => {
  const p = open(), quiet = ['a', 'b', 'c', 'd', 'e'].map((d, i) => ({ dir: `/proj/${d}`, ts: min(9999 + i) }));
  p.home.update({ ...used(PROJECTS), projects: quiet });
  mouse(p.list, 'pointermove');
  p.home.update({ ...NEWS, projects: quiet });
  p.tap('data-more="quiet"');
  assert.equal(p.find('data-more="quiet"').text, 'Show fewer');
  p.tab('infra');
  assert.deepEqual([p.$('#tabs').querySelector('[aria-selected="true"]').dataset.project, tabsOf(p)], ['/proj/infra', PROJECTS]);
  assert.match(p.list.text, /^ \/proj\/infra/);
});
test('the open project keeps its place, also answered or ended, until another one is opened', () => {
  const p = open(), waits = { state: 'needs', need: 'reply', needText: 'Go on?' };
  p.home.update(used(PROJECTS, { 'mobile-app': waits }));
  p.tab('mobile-app');
  p.pass(200); // it glides to the middle
  p.home.update(used(['infra', 'storefront', 'api-gateway', 'mobile-app'], { 'mobile-app': waits }));
  assert.deepEqual(tabsOf(p), ['infra', 'storefront', 'mobile-app', 'api-gateway'], 'third, as before');
  p.home.update(used(['mobile-app', 'infra', 'storefront', 'api-gateway']));
  assert.deepEqual(tabsOf(p), ['infra', 'storefront', 'mobile-app', 'api-gateway'], 'answered');
  p.home.update(used(['infra', 'storefront', 'api-gateway']));
  assert.deepEqual(tabsOf(p), ['infra', 'storefront', 'mobile-app', 'api-gateway'], 'its last session ended');
  p.home.update(used(['mobile-app', 'infra', 'storefront', 'api-gateway']));
  p.tab('storefront');
  assert.deepEqual(tabsOf(p), ['mobile-app', 'storefront', 'infra', 'api-gateway'], 'left: it moves, and the other one, second, stays');
});
test('a project that is left under the mouse moves to its place later', () => {
  const p = open();
  p.home.update(used(PROJECTS));
  p.tab('mobile-app');
  p.pass(200);
  p.home.update(used(['mobile-app', 'infra', 'storefront', 'api-gateway']));
  const before = tabsOf(p), infra = p.$('#tabs').querySelector('[data-project="/proj/infra"]');
  mouse(infra, 'pointermove'); mouse(infra, 'pointerdown', { buttons: 1 }); mouse(infra, 'pointerup'); infra.click();
  assert.deepEqual([before, tabsOf(p)], [['infra', 'storefront', 'mobile-app', 'api-gateway'], before]);
  p.pass(5000);
  assert.deepEqual(tabsOf(p), ['infra', 'mobile-app', 'storefront', 'api-gateway']);
});
test('a search leaves the places of the tabs alone', () => {
  const p = open();
  p.home.update(used(PROJECTS));
  p.$('#find-open').click();
  p.type('inf');
  p.home.update({ ...used(['infra', 'storefront'], { infra: { matched: true } }), query: 'inf', asked: 'inf' });
  assert.deepEqual(headsOf(p), ['infra']);
  mouse(p.list, 'pointermove');
  p.$('#search-clear').click();
  assert.deepEqual(tabsOf(p), PROJECTS);
});

/* ---------- The tabs ---------- */
const slid = p => Object.fromEntries(p.$('#tabs').querySelectorAll('[data-project]').filter(b => b.slid.length).map(b => [b.dataset.project.slice(6), b.slid]));
test('a tab that changed place slides there from its old one', () => {
  const p = open(), to = x => [[`translateX(${x}px)`, 260, 'cubic-bezier(.2,.8,.2,1)']];
  p.home.update(used(PROJECTS));
  assert.deepEqual(slid(p), {}, 'not on the first paint');
  p.home.update(used(['mobile-app', 'new', 'storefront', 'api-gateway', 'infra']));
  assert.deepEqual(slid(p), { 'mobile-app': to(290), storefront: to(-210), 'api-gateway': to(-210), infra: to(-70) }, 'a new one is just there');
  p.tab('infra');
  p.pass(200);
  p.home.update(used(['new', 'mobile-app', 'storefront', 'api-gateway', 'infra']));
  assert.deepEqual(Object.keys(slid(p)), ['new', 'mobile-app']);
  p.home.update(used(['infra', 'new', 'mobile-app', 'storefront', 'api-gateway']));
  p.tab('storefront');
  assert.deepEqual([tabsOf(p)[0], slid(p)], ['infra', {}], 'not when the user changes the tab');
  const q = open({ calm: true });
  q.home.update(used(PROJECTS)); q.home.update(NEWS);
  assert.deepEqual([tabsOf(q), slid(q)], [NEWS_ORDER, {}], 'not with reduced motion');
});
test('the open tab goes to the middle when it is opened, and not again', async () => {
  for (const [calm, how] of [[false, 'smooth'], [true, 'instant']]) {
    const p = open({ calm }), strip = p.$('.tabs-wrap'), tabs = p.$('#tabs');
    p.home.update(used(PROJECTS));
    assert.deepEqual(strip.scrolled, [], 'All stands where it is');
    p.tab('mobile-app');
    const { writes } = tabs;
    p.home.update(NEWS);
    assert.equal(tabs.writes > writes, calm, 'a repaint would stop it on its way');
    p.pass(200);
    assert.deepEqual(strip.scrolled, [[280, how]]);  // 70 + 140 + 150 px stand before its 140, in a strip of 300
    strip.scrollLeft = 0;
    p.tab('mobile-app');
    p.home.update(used(PROJECTS));
    assert.deepEqual([strip.scrolled.length, strip.scrollLeft], [1, 0]);
    await p.back();
    p.tap('data-project="/proj/api-gateway"');
    assert.deepEqual(strip.scrolled.slice(1), [[0, how], [135, how]]);
  }
  const p = open();
  p.home.go({ tab: '/proj/infra' });
  p.home.update(used(PROJECTS));
  assert.deepEqual(p.$('.tabs-wrap').scrolled, [[395, 'instant']], 'opened before the first answer');
  p.$('#find-open').click();
  p.type('api');
  p.home.update({ ...used(['api-gateway'], { 'api-gateway': { matched: true } }), query: 'api', asked: 'api' });
  p.tap('data-project="/proj/api-gateway"');
  assert.equal(p.$('.tabs-wrap').scrolled.length, 2, 'opened from a search');
  p.$('#find-open').click();
  p.home.go({ tab: '/proj/storefront' });
  assert.equal(p.$('.tabs-wrap').scrolled.length, 2, 'behind the search');
  p.$('#search-clear').click();
  assert.equal(p.$('.tabs-wrap').scrolled.length, 3, 'when the search closes');
});
test('the open tab, or the one the keyboard is on, stays where it is while others change', () => {
  const p = open(), x = name => p.$('#tabs').querySelector(`[data-project="/proj/${name}"]`).getBoundingClientRect().left, strip = p.$('.tabs-wrap');
  const wait = p => p.pass(200);
  p.home.update(used(PROJECTS));
  p.tab('mobile-app'); wait(p);
  const was = x('mobile-app');
  for (const names of [NEWS_ORDER, ['api-gateway', 'infra', 'mobile-app', 'storefront'], ['new', 'x', 'infra', 'mobile-app'], PROJECTS]) {
    p.home.update(used(names)); wait(p);
    assert.equal(x('mobile-app'), was, names.join());
  }
  p.tap('data-chat="s-mobile-app"');
  strip.scrollLeft = 0;
  p.home.update(NEWS);
  assert.equal(strip.scrollLeft, 0, 'the user scrolled away from it');
  p.$('#tabs').querySelector('[data-project="/proj/api-gateway"]').focus();
  strip.scrollLeft = 300;
  const at = x('api-gateway');
  p.home.update(used(['api-gateway', 'new', 'storefront', 'infra', 'mobile-app']));
  assert.ok(tabsOf(p)[0] === 'api-gateway' && x('api-gateway') === Math.min(at, 70), 'as far as the strip goes');
});
test('Left, Right, Home and End move the focus round the tabs and open nothing', () => {
  const p = open(), focus = () => p.doc.activeElement.dataset.key, strip = p.$('#tabs');
  let kept = 0;
  const press = (key, more) => p.doc.activeElement.dispatch('keydown', { key, preventDefault() { kept++; }, ...more });
  p.home.update(used(PROJECTS));
  strip.querySelector('[data-all]').focus();
  const went = ['ArrowRight', 'ArrowRight', 'ArrowLeft', 'End', 'ArrowRight', 'ArrowLeft', 'Home'].map(key => { press(key); return focus(); });
  assert.deepEqual(went, ['storefront', 'api-gateway', 'storefront', 'infra', null, 'infra', null].map(name => name ? `project:/proj/${name}` : 'all'));
  assert.equal(kept, 7);
  for (const [key, more] of [['ArrowRight', { altKey: true }], ['ArrowLeft', { metaKey: true }], ['Enter'], ['Tab'], ['a']]) press(key, more);
  assert.deepEqual([focus(), kept, p.where()], ['all', 7, ALL], 'Alt and Left is Back');
  press('ArrowRight');
  p.home.update(NEWS);
  assert.deepEqual([focus(), strip.querySelectorAll('[tabindex="0"]').map(b => b.dataset.key)], ['project:/proj/storefront', ['all']], 'through a repaint');
});

/* ---------- Earlier ---------- */
const past = (sid, minutes, project = 'storefront', more) => ({ sid, displayName: `[Claude] ${project} · Title ${sid}`, dir: project && `/proj/${project}`, ts: min(minutes), modelId: 'opus', prompts: ['try it'], summary: `About ${sid}.`, ...more });
const pasts = (n, project, name = 's') => Array.from({ length: n }, (_, i) => past(name + i, 100 + i, project));
const sidsOf = (n, name = 's') => Array.from({ length: n }, (_, i) => name + i);
const ts = i => min(100 + i);
async function earlier(options) {
  const p = open(options);
  p.home.update(usual());
  await p.settled();
  return p;
}
const isOpen = (p, sid) => p.row(sid).attrs['aria-expanded'] === 'true';
const more = p => p.find('data-more="past"');
const posts = p => p.calls.filter(([what]) => what === 'api').map(([, path, body]) => [path, body]);
const toasts = p => p.calls.filter(([what]) => what === 'toast').map(([, text]) => text);

test('All and each project ask for their first page once, and keep their own', async () => {
  const p = await earlier({ past: [...pasts(3), ...pasts(2, 'api-gateway', 'g'), past('loose', 500, '')] });
  assert.deepEqual([p.asked, p.past()], [[''], ['s0', 'g0', 's1', 'g1', 's2', 'loose']], 'All, without a folder');
  p.tab('storefront');
  assert.deepEqual(p.past(), [], 'nothing of another list');
  await p.settled();
  assert.deepEqual([p.asked, p.past()], [['', '?dir=%2Fproj%2Fstorefront'], sidsOf(3)]);
  p.tab('api-gateway'); await p.settled(); p.tab('storefront'); p.tab(null);
  assert.equal(p.past().length, 6, 'at once');
  p.home.update(usual()); p.home.update();
  await p.settled();
  assert.deepEqual(p.asked, ['', '?dir=%2Fproj%2Fstorefront', '?dir=%2Fproj%2Fapi-gateway']);
});
test('sessions without a folder are asked for with an empty one', async () => {
  const p = open({ past: [past('loose', 9, ''), ...pasts(2)] });
  p.home.update(listOf([run('checkout', '', { dir: null })]));
  p.$('#tabs').querySelector('[data-project=""]').click();
  await p.settled();
  assert.deepEqual([p.asked.at(-1), p.past()], ['?dir=', ['loose']]);
});
test('Earlier has a heading, and is not there without past sessions', async () => {
  const none = await earlier(), some = await earlier({ past: pasts(1) }), hidden = p => p.list.querySelector('.h-earlier').hidden;
  assert.deepEqual([hidden(none), hidden(some), some.list.querySelector('.h-label').text], [true, false, 'Earlier']);
  assert.deepEqual([more(none), more(some)], [null, null]);
});
test('the next page follows the last one by its raw time, near the end or by a tap, and never twice', async () => {
  const p = await earlier({ past: pasts(45) });
  assert.deepEqual([p.past(), p.watched()], [sidsOf(20), true]);
  const give = p.held('/api/past');
  p.near(); p.near(); more(p).click(); p.home.update(usual());
  await p.settled();
  assert.deepEqual(p.asked, ['', `?before=${ts(19)}`], 'one request for one page');
  await give({ pinned: [], sessions: pasts(45).slice(20, 40), more: true });
  assert.deepEqual(p.past(), sidsOf(40));
  more(p).click(); await p.settled();
  assert.deepEqual([p.asked.at(-1), p.past(), more(p), p.watched()], [`?before=${ts(39)}`, sidsOf(45), null, false], 'the last page');
});
test('a page that was asked for comes while the mouse rests on the list, and keeps the rows that stand there', async () => {
  const p = await earlier({ past: pasts(30) }), first = p.row('s0');
  p.list.dispatch('wheel');
  await p.near();
  assert.equal(p.past().length, 30);
  assert.equal(p.row('s0'), first, 'the same element');
});
test('after a failed request Show more stays, and only a tap asks again', async () => {
  const p = await earlier({ past: pasts(30) });
  p.reply('/api/past', new Error('Out of reach'));
  await p.near();
  assert.deepEqual([p.past().length, Boolean(more(p)), p.watched(), toasts(p)], [20, true, false, []]);
  await p.near(); p.home.update(usual()); p.tab('storefront'); p.tab(null); await p.settled();
  assert.equal(p.asked.filter(q => q.includes('before')).length, 1);
  p.reply('/api/past', new Error('Still out of reach'));
  more(p).click(); await p.settled();
  assert.deepEqual([toasts(p), p.past().length], [['Still out of reach'], 20]);
  more(p).click(); await p.settled();
  assert.equal(p.past().length, 30);
});
test('after a failed request nothing asks again while a menu keeps the list from being painted', async () => {
  const p = await earlier({ past: pasts(30) });
  p.row('s0').click(); p.menu('s0');
  p.reply('/api/past', new Error('Out of reach'));
  await p.near(); await p.near();
  assert.equal(p.asked.filter(q => q.includes('before')).length, 1);
});
test('a first page that fails can be asked for with a tap', async () => {
  const p = open({ past: pasts(30) });
  p.reply('/api/past', new Error('Out of reach'));
  p.home.update(usual()); await p.settled();
  assert.deepEqual([p.past(), more(p).text, p.watched()], [[], 'Show more', false]);
  p.home.update(usual()); await p.settled();
  assert.equal(p.asked.length, 1);
  more(p).click(); await p.settled();
  assert.deepEqual([p.asked, p.past()], [['', ''], sidsOf(20)], 'the first page, and only that');
});
test('a first page that failed is asked for again by the updates, at most every ten seconds', async () => {
  const p = open({ past: pasts(3) }), update = async () => { p.home.update(usual()); await p.settled(); };
  p.reply('/api/past', new Error('Out of reach'), new Error('Still out of reach'));
  await update();
  p.pass(9000); await update();
  assert.equal(p.asked.length, 1);
  p.pass(1000); await update();
  assert.deepEqual([p.asked.length, p.past()], [2, []]);
  p.pass(9000); await update();
  assert.equal(p.asked.length, 2, 'counted from the last one');
  p.pass(1000); await update(); await update();
  assert.deepEqual([p.asked.length, p.past(), toasts(p)], [3, ['s0', 's1', 's2'], []]);
});
test('Show more by keyboard goes on with the first new session', async () => {
  const p = await earlier({ past: pasts(30) });
  more(p).focus(); more(p).click(); await p.settled();
  assert.equal(p.doc.activeElement.dataset.past, 's20');
});
test('an answer for a tab the user has left is never painted into another', async () => {
  const p = open({ past: [...pasts(3), ...pasts(2, 'api-gateway', 'g')] });
  const give = p.held('/api/past');
  p.home.update(usual());
  p.tab('api-gateway'); await p.settled();
  assert.deepEqual(p.past(), ['g0', 'g1']);
  await give({ pinned: [], sessions: pasts(3), more: false });
  assert.deepEqual(p.past(), ['g0', 'g1']);
  p.tab(null);
  assert.deepEqual([p.past(), p.asked.length], [sidsOf(3), 2], 'it was still the newest one of its own tab');
});
test('the first page is asked for again when what runs in the tab changes, and later pages stay', async () => {
  const p = await earlier({ past: pasts(45) });
  await p.near();
  p.tab('storefront'); await p.settled(); p.tab(null);
  p.agent.past = [past('sid-limits', 1, 'api-gateway'), ...p.agent.past];
  p.pass(300);  // the tabs have come to rest
  p.home.update(listOf([run('checkout'), run('guest')])); await p.settled();
  assert.deepEqual([p.asked.slice(3), p.past()], [[''], ['sid-limits', ...sidsOf(40)]], 'the ended one stands first');
  p.tab('storefront'); await p.settled();
  assert.equal(p.asked.length, 4, 'nothing changed there');
});
test('a session that ended long after its last use finds its place further down', async () => {
  const p = await earlier({ past: pasts(65) });
  await p.near(); await p.near();
  p.agent.past = [past('sid-limits', 128.5, 'api-gateway'), ...p.agent.past];
  p.home.update(listOf([run('checkout'), run('guest')])); await p.settled();
  assert.deepEqual(p.past(), [...sidsOf(29), 'sid-limits', ...sidsOf(60).slice(29)]);
  assert.deepEqual(p.asked.slice(3), ['', `?before=${ts(19)}`], 'and no page more than it takes');
});
test('no request while the page is hidden, or for a tab nobody looks at', async () => {
  const p = await earlier({ past: pasts(30) });
  p.tab('storefront'); await p.settled();
  p.doc.hidden = true;
  p.home.update(listOf([run('checkout')])); await p.near(); await p.settled();
  assert.equal(p.asked.length, 2);
  p.doc.hidden = false;
  p.home.update(listOf([run('checkout')])); await p.settled();
  assert.deepEqual(p.asked.slice(2), ['?dir=%2Fproj%2Fstorefront']);
});
test('hidden, the page asks for no further page, and for what was left out when it is back', async () => {
  const named = s => ({ ...s, displayName: `New ${s.sid}` }), page = (list, i) => ({ pinned: [], sessions: list.slice(i, i + 20), more: i < 40 });
  for (const [how, was, first] of [['a new name', pasts(60), 0], ['summaries that are missing', pasts(60).map(s => ['s25', 's45'].includes(s.sid) ? { ...s, summary: null } : s), 20]]) {
    const p = await earlier({ past: was }), give = async () => { await p.near(); await p.near(); return p.held('/api/past'); }, answer = await give();
    if (first) { p.pass(31000); p.home.update(usual()); } else p.home.changed('s45');
    p.doc.hidden = true;
    await answer(page(was, first));
    assert.equal(p.asked.length, 4, how);
    p.agent.past = pasts(60).map(named);
    p.doc.hidden = false; p.home.update(usual()); await p.settled();
    assert.match(p.row('s45').text, /New s45/, how);
  }
});
test('Show more on a tab the user has left loads nothing for the next one', async () => {
  const p = await earlier({ past: pasts(60) }), give = p.held('/api/past');
  more(p).click(); p.home.changed(); p.tab('storefront');
  await give({ pinned: [], sessions: pasts(60).slice(20, 40), more: true });
  assert.deepEqual([p.asked.slice(2), p.past().length], [['?dir=%2Fproj%2Fstorefront'], 20]);
  p.tab(null); await p.settled();
  assert.equal(p.asked.at(-1), '', 'All asks when it is open again');
});
test('an older agent fills Earlier from its lists, without a request', async () => {
  const p = open(), old = { projects: undefined, pinned: [past('p', 9000)], resumable: [...pasts(2), ...pasts(1, 'api-gateway', 'g')] };
  p.home.update(listOf(usual().running, old)); await p.settled();
  assert.deepEqual([p.past(), more(p)], [['p', 's0', 's1', 'g0'], null]);
  p.tab('storefront'); await p.settled();
  assert.deepEqual([p.past(), p.asked], [['p', 's0', 's1'], []]);
});
test('found sessions unfold and resume from the answer of the search, without a request', async () => {
  const p = await earlier({ past: pasts(3) });
  p.$('#find-open').click();
  assert.equal(p.past().length, 3, 'until something is typed');
  p.type('x');
  p.home.update(found('x', usual().running, { resumable: [past('hit', 900, 'docs-site', { matchLine: 'x here' })], pinned: [past('p', 99)] })); await p.settled();
  assert.deepEqual(p.past(), ['hit']);
  p.row('hit').click();
  assert.equal(isOpen(p, 'hit'), true);
  p.reply('/api/resume', { name: 'again' });
  p.tap('data-resume="hit"');
  assert.deepEqual(p.past(), []);
  await p.settled();
  assert.deepEqual([p.asked, posts(p), toasts(p)], [[''], [['/api/resume', { sid: 'hit', model: 'opus' }]], ['Starting Title hit…', 'Title hit is running']]);
});

test('a tap unfolds a past session and another folds it, without a step or a change to the open chat', async () => {
  const p = await earlier({ past: pasts(3) });
  p.tap('data-chat="checkout"');
  const was = [p.depth(), p.where(), p.calls.length];
  p.row('s0').click(); p.row('s2').click();
  assert.deepEqual(sidsOf(3).map(s => isOpen(p, s)), [true, false, true], 'several at once');
  assert.match(p.list.text, /Claude.*Resume/s);
  assert.equal(p.row('s2').closest('.h-item').seen, 1, 'all of it is in sight');
  p.row('s0').click();
  assert.deepEqual(sidsOf(3).map(s => isOpen(p, s)), [false, false, true]);
  assert.deepEqual([p.depth(), p.where(), p.calls.length], was);
});
test('a past session glides to its new size; folding, the old one fades out over it and is no row any more', async () => {
  const p = await earlier({ past: pasts(3) }), item = () => p.row('s1').closest('.h-item'), size = f => [f.height, f.backgroundColor];
  p.doc.gliding = [];
  const folded = item().offsetHeight;
  p.row('s1').focus(); p.row('s1').click();
  const open = item(), tall = open.offsetHeight;
  assert.ok(tall > folded);
  assert.deepEqual([[...open.glides].map(size), p.doc.gliding.length], [[[`${folded}px`, 'none'], [`${tall}px`, 'raised']], 0]);
  p.row('s1').click();
  assert.deepEqual([[...item().glides].map(size), item().contains(open), open.inert], [[[`${tall}px`, 'raised'], [`${folded}px`, 'none']], true, true]);
  assert.deepEqual([p.past(), p.list.querySelectorAll('[data-resume]').length, isOpen(p, 's1'), p.doc.activeElement.dataset.key], [sidsOf(3), 0, false, 'past:s1'], 'it counts once');
  p.doc.gliding.forEach(f => f());
  assert.equal(item().contains(open), false, 'and then it is gone');
});
test('with reduced motion a past session unfolds at once', async () => {
  const p = await earlier({ past: pasts(3), calm: true });
  p.row('s1').click(); p.row('s1').click(); p.row('s1').click();
  const item = p.row('s1').closest('.h-item');
  assert.deepEqual([isOpen(p, 's1'), item.glides, item.seen], [true, undefined, 1]);
});
test('unfolded sessions stay so, with the focus, through a repaint, another page and other tabs', async () => {
  const p = await earlier({ past: pasts(30), pins: ['s4'] });
  for (const sid of ['s4', 's1']) p.row(sid).click();
  p.row('s1').focus();
  p.agent.past = p.agent.past.map(s => ({ ...s, summary: `New: ${s.summary}` }));
  p.home.update(listOf([run('checkout')])); await p.settled();
  assert.match(p.row('s1').text, /New: About s1/);
  await p.near();
  assert.deepEqual([p.past().length, isOpen(p, 's4'), isOpen(p, 's1'), p.doc.activeElement.dataset.key], [30, true, true, 'past:s1']);
  p.tab('storefront'); await p.settled();
  assert.deepEqual([isOpen(p, 's4'), isOpen(p, 's1')], [true, true]);
  p.tab(null);
  assert.deepEqual([isOpen(p, 's4'), isOpen(p, 's1')], [true, true]);
});
test('a change among the running sessions leaves the rows of Earlier alone', async () => {
  const p = await earlier({ past: pasts(20) }), rows = p.past().map(p.row);
  p.home.update(listOf([run('checkout', 'storefront', { state: 'finished' }), run('guest'), run('limits', 'api-gateway')]));
  assert.ok(p.past().map(p.row).every((e, i) => e === rows[i]));
});
test('an unfolded session that runs now leaves the list, and stands folded when it is back', async () => {
  const p = await earlier({ past: pasts(3) });
  p.row('s1').click();
  p.home.update(listOf([...usual().running, run('s1', 'storefront', { sid: 's1' })]));
  assert.deepEqual([p.past(), toasts(p)], [['s0', 's2'], []]);
  await p.settled();
  p.home.update(usual()); await p.settled();
  assert.deepEqual([p.past(), isOpen(p, 's1')], [sidsOf(3), false]);
});
test('a tap on a session that runs by now, while the update still waits, is no error', async () => {
  const p = await earlier({ past: pasts(3) });
  p.list.dispatch('wheel');
  p.home.update(listOf([...usual().running, run('s1', 'storefront', { sid: 's1' })]));
  assert.equal(p.past().length, 3, 'it waits for the mouse');
  p.row('s1').click();
  assert.deepEqual(p.past(), ['s0', 's2']);
});
test('while a menu is open or a picker has the focus an update waits, and lands when that ends', async () => {
  const p = await earlier({ past: pasts(3) });
  p.row('s1').click();
  const trigger = () => p.list.querySelector('.cb-trigger'), list = () => p.list.querySelector('.cb-menu'), shown = name => Boolean(p.find(`data-chat="${name}"`));
  const ways = {
    'the ⋯ menu': [() => p.menu('s1'), () => { p.$('#popup').hidden = true; }],
    'an open Model menu': [() => { list().hidden = false; }, () => { list().hidden = true; }],
    'a picker with the focus': [() => trigger().focus(), () => { p.doc.activeElement = p.doc.body; trigger().dispatch('focusout'); }],
  };
  for (const [what, [begin, end]] of Object.entries(ways)) {
    const name = `new-${what.length}`;
    begin();
    p.home.update(listOf([run(name), ...usual().running])); p.pass(20000); await p.settled();
    assert.equal(shown(name), false, `${what}: it waits`);
    end(); await p.settled(); p.pass(0);
    assert.equal(shown(name), true, `${what}: it lands`);
  }
});
test('a page that comes while a menu is open waits too', async () => {
  const p = await earlier({ past: pasts(30) });
  p.row('s1').click(); p.menu('s1');
  await p.near();
  assert.equal(p.past().length, 20);
  p.$('#popup').hidden = true; await p.settled();
  assert.equal(p.past().length, 30);
});
test('a page with a row without its summary is asked for again with an update, at most every 30 s', async () => {
  const p = await earlier({ past: pasts(50).map(s => s.sid === 's25' ? { ...s, summary: null } : s) });
  await p.near(); await p.near();
  assert.equal(p.asked.length, 3);
  p.home.update(usual()); await p.settled();
  assert.equal(p.asked.length, 3, 'not at once');
  p.agent.past = pasts(50);
  p.pass(31000); p.home.update(usual()); await p.settled();
  assert.deepEqual([p.asked.slice(3), p.past().length], [[`?before=${ts(19)}`], 50], 'only that page');
  assert.match(p.row('s25').text, /About s25/);
  p.pass(31000); p.home.update(usual()); await p.settled();
  assert.equal(p.asked.length, 4, 'nothing is missing any more');
});

test('Resume: the row leaves at once, the session starts in its project, and the toast opens its chat', async () => {
  const p = await earlier({ past: pasts(3) }), give = p.held('/api/resume');
  p.row('s1').click(); p.find('data-resume="s1"').focus();
  p.tap('data-resume="s1"');
  assert.deepEqual([p.past(), p.doc.activeElement.dataset.past], [['s0', 's2'], 's2'], 'the next row has the focus');
  assert.deepEqual(p.calls.filter(([what]) => what === 'toast'), [['toast', 'Starting Title s1…', null, 180000]], 'and it says so until the agent answers, or the page gives up');
  await give({ name: 'again' });
  assert.deepEqual(posts(p), [['/api/resume', { sid: 's1', model: 'opus' }]]);
  assert.match(p.list.text, /Title s1.*Starting…/s);
  assert.deepEqual([p.where(), p.depth(), p.past()], [ALL, 0, ['s0', 's2']], 'the list stays');
  const [, text, action] = p.calls.findLast(([what]) => what === 'toast');
  assert.deepEqual([text, action.label], ['Title s1 is running', 'Open']);
  action.run();
  assert.deepEqual([p.where(), p.calls.at(-1)], [at(null, 'again'), ['openChat', 'again', null, null]]);
  assert.equal(p.doc.activeElement, p.$('#chat-input'), 'the toast has gone, and the chat has the focus');
});
test('a closed run of a schedule is resumed as from Earlier, with the model it had, also when no list has it', async () => {
  const p = await earlier({ past: pasts(3) }), give = p.held('/api/resume');
  p.home.resume({ sid: 'run-1', displayName: 'Morning summary', dir: '/proj/infra' });
  assert.deepEqual([posts(p), toasts(p), p.past().length], [[['/api/resume', { sid: 'run-1' }]], ['Starting Morning summary…'], 3]);
  await give({ name: 'again' });
  assert.deepEqual([toasts(p).at(-1), startingOf(p).length], ['Morning summary is running', 1]);
  p.calls.findLast(([what]) => what === 'toast')[2].run();
  assert.equal(p.where().chat, 'again');
});
test('for a second after a row has left, a finger or the mouse resumes nothing, and the keyboard does', async () => {
  const p = await earlier({ past: pasts(6) }), begun = () => posts(p).filter(([path]) => path === '/api/resume').map(([, { sid }]) => sid);
  for (const sid of sidsOf(6)) p.row(sid).click();
  p.press('data-resume="s0"');
  p.pass(650); p.press('data-resume="s1"');
  assert.deepEqual([begun(), p.past()[0]], [['s0'], 's1'], 'the second tap of two is not for the neighbour');
  p.pass(350); p.press('data-resume="s1"');
  assert.deepEqual(begun(), ['s0', 's1']);
  p.pass(1000); p.menu('s2'); await p.choose('Hide');
  p.press('data-resume="s3"');
  assert.deepEqual(begun(), ['s0', 's1']);
  p.tap('data-resume="s3"');
  assert.deepEqual(begun(), ['s0', 's1', 's3']);
});
test('a refused session that is back under the finger is not resumed by a tap meant for its neighbour', async () => {
  const p = await earlier({ past: pasts(4) }), give = p.held('/api/resume'), begun = () => posts(p).map(([, { sid }]) => sid);
  for (const sid of sidsOf(4)) p.row(sid).click();
  p.press('data-resume="s0"');
  p.pass(5000);
  await give(new Error('The disk is full'));
  assert.equal(p.past()[0], 's0', 'back where the neighbour was');
  p.pass(650); p.press('data-resume="s0"');
  assert.deepEqual(begun(), ['s0']);
  p.tap('data-resume="s1"');
  assert.deepEqual(begun(), ['s0', 's1'], 'a key means what has the focus');
  p.pass(1000); p.press('data-resume="s0"');
  assert.deepEqual(begun(), ['s0', 's1', 's0']);
});
test('a Resume the agent never answers ends after 3 minutes: the row is back, or the session runs', async () => {
  for (const runs of [false, true]) {
    const p = await earlier({ past: pasts(3) });
    p.held('/api/resume');
    p.row('s1').click(); p.tap('data-resume="s1"');
    if (runs) p.home.update(listOf([...usual().running, run('again', 'storefront', { sid: 's1' })]));
    p.pass(179000); await p.settled();
    assert.deepEqual([p.past(), toasts(p).length], [['s0', 's2'], 1]);
    p.pass(1000); await p.settled();
    assert.deepEqual([p.past(), toasts(p).at(-1)], [runs ? ['s0', 's2'] : sidsOf(3), 'The agent did not answer.']);
    assert.equal(p.list.querySelectorAll('[data-chat="again"]').length, runs ? 1 : 0);
  }
});
test('a held Enter is one Enter in the list too', () => {
  const p = open(), stopped = more => { let was = false; p.list.dispatch('keydown', { preventDefault() { was = true; }, ...more }); return was; };
  assert.deepEqual([{ key: 'Enter' }, { key: 'Enter', repeat: true }, { key: 'ArrowDown', repeat: true }].map(stopped), [false, true, false]);
});
test('Open on the toast of a session without a chat opens its Terminal', async () => {
  const p = await earlier({ past: pasts(1) });
  p.reply('/api/resume', { name: 'again' });
  p.row('s0').click(); p.tap('data-resume="s0"'); await p.settled();
  p.home.update(listOf([run('again', 'storefront', { sid: 's0', chat: false }), ...usual().running]));
  p.calls.findLast(([what]) => what === 'toast')[2].run();
  assert.deepEqual(p.calls.at(-1), ['openTerm', 'again', 'again']);
});
test('a refused Resume brings the row back as it was, and says why', async () => {
  const p = await earlier({ past: pasts(3) });
  p.reply('/api/resume', new Error('This session is open in another terminal.'));
  p.row('s1').click(); p.tap('data-resume="s1"');
  assert.deepEqual(p.past(), ['s0', 's2']);
  await p.settled();
  assert.deepEqual([p.past(), isOpen(p, 's1'), toasts(p)], [sidsOf(3), true, ['Starting Title s1…', 'This session is open in another terminal.']]);
});
test('a session the agent does not know any more leaves the list, and the page says so', async () => {
  for (const refusal of ['unknown session: s1', 'Unknown OpenCode session: s1']) {
    const p = await earlier({ past: pasts(3) });
    p.agent.past = pasts(3).filter(s => s.sid !== 's1');
    p.reply('/api/resume', new Error(refusal));
    p.row('s1').click(); p.tap('data-resume="s1"'); await p.settled();
    assert.deepEqual([p.past(), toasts(p).at(-1)], [['s0', 's2'], 'This session no longer exists.']);
  }
});
test('a session the agent called unknown is back when the next answer has it, also on a later page', async () => {
  const p = await earlier({ past: pasts(60) });
  await p.near();
  for (const sid of ['s1', 's25']) {
    p.row(sid).click(); p.menu(sid);
    p.reply('/api/delete', new Error('No conversation has that ID'));
    const give = p.held('/api/past');
    await p.choose('Delete forever');
    assert.deepEqual([p.row(sid), p.past().length], [null, 39], 'until then it is not there');
    await give({ pinned: [], sessions: pasts(60).slice(0, 20), more: true });
    assert.deepEqual(p.past(), sidsOf(40), sid);
  }
});
test('nor does a search or an older agent keep a session away that the next answer has', async () => {
  const hits = found('a', [], { resumable: pasts(3) }), older = { ...usual(), projects: undefined, resumable: pasts(3) };
  for (const data of [hits, older]) {
    const p = open(), again = () => p.home.update(structuredClone(data));
    if (data === hits) { p.home.update(usual()); p.$('#find-open').click(); p.type('a'); }
    again(); await p.settled();
    p.row('s1').click(); p.menu('s1');
    p.reply('/api/delete', new Error('No conversation has that ID'));
    await p.choose('Delete forever');
    assert.deepEqual(p.past(), ['s0', 's2']);
    again();
    assert.deepEqual(p.past(), sidsOf(3));
  }
});
test('a resumed session that never came to run is back after 30 s', async () => {
  const p = await earlier({ past: pasts(2) });
  p.reply('/api/resume', { name: 'again' });
  p.row('s0').click(); p.tap('data-resume="s0"'); await p.settled();
  assert.deepEqual(p.past(), ['s1']);
  p.row('s1').click(); p.pass(30000);
  assert.deepEqual(p.past(), ['s0', 's1']);
  p.press('data-resume="s0"');
  assert.equal(posts(p).length, 1, 'nor is it resumed by a tap meant for the other one');
});
test('the ⋯ of a past session: its items, in their order', async () => {
  const p = await earlier({ past: pasts(2), pins: ['s1'] });
  p.row('s0').click(); p.row('s1').click();
  assert.deepEqual(Array.from(p.menu('s0'), i => i.label || i), ['Pin', 'Rename', 'Copy session ID', '-', 'Hide', 'Delete forever']);
  assert.deepEqual(Array.from(p.menu('s1'), i => [i.label, i.confirm, i.danger]).filter(([label]) => label), [['Unpin', undefined, undefined], ['Rename', undefined, undefined], ['Copy session ID', undefined, undefined], ['Hide', 'Sure?', undefined], ['Delete forever', 'Delete forever?', true]]);
  await p.choose('Copy session ID');
  assert.deepEqual(p.calls.at(-1), ['copy', 's1']);
});
test('Pin and Unpin move a session at once, unfolded and with the focus as before', async () => {
  const p = await earlier({ past: pasts(45) });
  await p.near();
  p.row('s30').click(); p.menu('s30');
  p.list.dispatch('wheel');
  p.agent.pins = ['s30']; await p.choose('Pin');
  assert.deepEqual([p.past()[0], p.past().length, isOpen(p, 's30'), p.doc.activeElement.dataset.key], ['s30', 40, true, 'menu:s30']);
  p.menu('s30');
  p.agent.pins = []; await p.choose('Unpin');
  assert.deepEqual([p.past(), isOpen(p, 's30'), p.doc.activeElement.dataset.key], [sidsOf(40), true, 'menu:s30'], 'back where its time puts it');
  assert.deepEqual(posts(p), [['/api/pin', { sid: 's30', pinned: true }], ['/api/pin', { sid: 's30', pinned: false }]]);
});
test('Unpin of a session older than what is loaded says so, and the next row has the focus', async () => {
  const p = await earlier({ past: pasts(45), pins: ['s30'] });
  p.row('s30').click(); p.menu('s30');
  p.agent.pins = []; await p.choose('Unpin');
  assert.deepEqual([p.past(), p.doc.activeElement.dataset.past, toasts(p)], [sidsOf(20), 's0', ['Title s30 is unpinned']]);
});
test('Pin says nothing when the user is on another tab by then', async () => {
  const p = await earlier({ past: pasts(3) }), give = p.held('/api/pin');
  p.row('s2').click(); p.menu('s2'); await p.choose('Pin');
  p.tab('api-gateway'); await give();
  assert.deepEqual(toasts(p), []);
});
test('when the menu of a session closes that runs by now, the next row has the focus', async () => {
  const p = await earlier({ past: pasts(3) });
  p.row('s1').click(); p.menu('s1');
  p.home.update(listOf([...usual().running, run('s1', 'storefront', { sid: 's1' })]));
  p.$('#popup').hidden = true; await p.settled();
  assert.deepEqual([p.past(), p.doc.activeElement.dataset.past], [['s0', 's2'], 's2']);
});
test('a pin that is refused changes nothing, and one takes no focus from what has it by then', async () => {
  const p = await earlier({ past: pasts(3) }), give = p.held('/api/pin');
  p.row('s2').click(); p.menu('s2');
  const chosen = p.choose('Pin');
  p.row('s0').focus();
  p.agent.pins = ['s2']; await give(); await chosen;
  assert.deepEqual([p.past(), p.doc.activeElement.dataset.past], [['s2', 's0', 's1'], 's0']);
  p.reply('/api/pin', new Error('Could not save pinned conversations')); p.menu('s2'); await p.choose('Unpin');
  assert.deepEqual([p.past(), toasts(p)], [['s2', 's0', 's1'], ['Could not save pinned conversations']]);
});
test('an answer from before a pin is not painted over it', async () => {
  const p = await earlier({ past: pasts(3) }), give = p.held('/api/past');
  p.home.update(listOf([run('checkout')]));
  p.row('s2').click(); p.menu('s2');
  p.agent.pins = ['s2']; await p.choose('Pin');
  await give({ pinned: [], sessions: pasts(3), more: false });
  assert.deepEqual([p.past(), p.asked], [['s2', 's0', 's1'], ['', '', '']], 'it is asked for again');
});
test('Hide and Delete forever: the row goes, the next one has the focus, and every list lets go of it', async () => {
  for (const [label, path] of [['Hide', '/api/purge'], ['Delete forever', '/api/delete']]) {
    const p = await earlier({ past: pasts(3) });
    p.tab('storefront'); await p.settled(); p.tab(null);
    p.row('s1').click(); p.menu('s1');
    p.agent.past = pasts(3).filter(s => s.sid !== 's1');
    await p.choose(label);
    assert.deepEqual([p.past(), p.doc.activeElement.dataset.past, posts(p)], [['s0', 's2'], 's2', [[path, { sid: 's1' }]]]);
    assert.equal(p.calls.at(-1)[0], 'poll');
    p.tab('storefront');
    assert.deepEqual(p.past(), ['s0', 's2']);
    p.tab(null); p.row('s2').click(); p.menu('s2'); await p.choose(label);
    assert.equal(p.doc.activeElement.dataset.past, 's0', 'or the one before it');
  }
});
test('a pinned session keeps its pin and its place when Hide or Delete fails, and is unpinned after one that worked', async () => {
  for (const [label, path] of [['Hide', '/api/purge'], ['Delete forever', '/api/delete']]) {
    const p = await earlier({ past: pasts(45), pins: ['s30'] }), all = ['s30', ...sidsOf(20)];
    for (const why of ['The disk is full', 'Failed to fetch']) {
      p.reply(path, new Error(why)); p.reply('/api/past', ...why === 'Failed to fetch' ? [new Error(why)] : []);
      if (!isOpen(p, 's30')) p.row('s30').click();
      p.menu('s30'); await p.choose(label);
      assert.deepEqual([p.past(), toasts(p).at(-1), isOpen(p, 's30')], [all, why, true], label);
      p.home.update(usual()); await p.settled();
      assert.deepEqual(p.past(), all, 'nor does the next answer change it');
    }
    assert.deepEqual(posts(p), [[path, { sid: 's30' }], [path, { sid: 's30' }]]);
    p.agent.past = p.agent.past.filter(s => s.sid !== 's30');
    p.reply('/api/pin', new Error('Could not save pinned conversations'));
    p.menu('s30'); await p.choose(label);
    assert.deepEqual([p.past(), posts(p).slice(2), toasts(p).length], [sidsOf(20), [[path, { sid: 's30' }], ['/api/pin', { sid: 's30', pinned: false }]], 2], 'the pin of a session that is gone is nobody\'s error');
  }
});
test('a session whose deletion was refused, or went through unheard, is where the agent has it', async () => {
  const p = await earlier({ past: pasts(60) });
  await p.near();
  p.row('s25').click(); p.menu('s25');
  p.agent.past = pasts(60).filter(s => s.sid !== 's25');
  p.reply('/api/delete', new Error('Failed to fetch'));
  await p.choose('Delete forever');
  assert.equal(p.row('s25'), null, 'the connection was lost after the agent had done it');
});
test('Rename goes to the name store of the session\'s own tool, and the new name is asked for', async () => {
  const tools = { a: ['opus', 'claude'], b: ['codex:gpt', 'codex'], c: ['opencode:a/b', 'opencode'], ses_d: [null, 'opencode'] };
  const p = await earlier({ past: Object.entries(tools).map(([sid, [modelId]], i) => past(sid, 9 + i, 'storefront', { modelId })) });
  for (const [sid, [, tool]] of Object.entries(tools)) {
    p.row(sid).click(); p.menu(sid); await p.choose('Rename');
    assert.deepEqual({ ...p.calls.at(-1)[1] }, { sid, tool, dir: '/proj/storefront', name: `Title ${sid}` }, 'the name that its row has');
  }
  p.agent.past = p.agent.past.map(s => ({ ...s, displayName: 'A new name' }));
  p.home.changed('a'); await p.settled();
  assert.match(p.row('a').text, /A new name/);
  assert.equal(isOpen(p, 'a'), true);
});
test('a new name shows on a later page too, also when that page was just being asked for', async () => {
  const p = await earlier({ past: pasts(60) });
  await p.near(); await p.near();
  p.agent.past = p.agent.past.map(s => s.sid === 's25' ? { ...s, displayName: 'A new name' } : s);
  p.home.changed('s25'); await p.settled();
  assert.match(p.row('s25').text, /A new name/);
  assert.deepEqual(p.asked.slice(3), ['', `?before=${ts(19)}`], 'no further than its page');
  // The answer of the later page is from before the second change.
  p.reply('/api/past', { pinned: [], sessions: pasts(60).slice(0, 20), more: true });
  const give = p.held('/api/past');
  p.home.changed('s26'); await p.settled();
  p.agent.past = p.agent.past.map(s => s.sid === 's26' ? { ...s, displayName: 'A newer name' } : s);
  p.home.changed('s26');
  await give({ pinned: [], sessions: pasts(60).slice(20, 40), more: true });
  assert.match(p.row('s26').text, /A newer name/);
  assert.deepEqual([p.past(), p.asked.length], [sidsOf(60), 9]);
});

/* ---------- Search ---------- */
const hits = (...sessions) => ({ resumable: sessions.map(s => ({ ...s, matched: true })) });
async function searched(text, answer, options) {
  const p = await earlier(options);
  p.$('#find-open').click();
  p.type(text);
  p.home.update(answer);
  return p;
}
const shown = p => Boolean(p.find('data-chat="guest"'));  // of the usual list, and never a result here

test('one line says "Searching…" from the first letter until the answer is there, then how many match', async () => {
  const p = await earlier({ past: pasts(3) });
  p.$('#find-open').click();
  assert.deepEqual([p.said(), p.past().length, shown(p)], ['', 3, true], 'nothing typed yet');
  p.type('c');
  assert.deepEqual([p.said(), p.past().length, shown(p)], ['Searching…', 3, true], 'over the usual list');
  p.home.update(usual());
  assert.equal(p.said(), 'Searching…', 'an answer from before says nothing about it');
  p.home.update(found('c', [run('checkout', 'storefront', { matched: true }), run('guest')], hits(past('s1', 101), past('g', 102, 'infra'))));
  assert.deepEqual([p.said(), p.groups(), shown(p), more(p)], ['3 matches', [['storefront', 'checkout', 's1'], ['infra', 'g']], false, null]);
  p.type('co');
  assert.deepEqual([p.said(), p.groups().length], ['Searching…', 2], 'the last results stay under it');
  p.home.update(found('c', [], hits(past('s1', 101))));
  assert.deepEqual([p.said(), p.groups()], ['Searching…', [['storefront', 's1']]], 'the pause in typing is not over: still not the answer');
  p.home.update(found('co', [], hits(past('s2', 101))));
  assert.deepEqual([p.said(), p.groups()], ['1 match', [['storefront', 's2']]]);
  p.type(' co ');
  assert.equal(p.said(), '1 match', 'the same words');
  p.type('cox');
  p.home.update(found('cox', usual().running));
  assert.equal(p.list.text, 'No matches', 'once');
  p.type('');
  assert.deepEqual([p.said(), p.groups(), p.past().length, shown(p)], ['', [], 3, true], 'emptied, the usual list is back at once');
  p.type('cox');
  assert.equal(p.said(), 'No matches', 'nothing else was asked for meanwhile');
  p.$('#search').value = '';
  p.$('#search-clear').click(); await p.settled();
  assert.deepEqual([p.said(), p.past().length, shown(p)], ['', 3, true]);
});
test('the line is written once per change, so that a screen reader says it once', async () => {
  const answer = () => found('c', [], hits(past('s1', 101))), p = await searched('c', answer()), line = p.list.querySelector('[role="status"]'), writes = line.writes;
  p.home.update(answer()); p.home.update(); p.pass(60000); p.home.update(answer());
  assert.equal(line.writes, writes);
  p.type('co'); p.type('cod'); p.type('code');
  assert.deepEqual([line.writes, p.said()], [writes + 1, 'Searching…']);
  assert.equal(p.list.querySelector('[role="status"]'), line, 'a new element would say nothing');
});
test('the count says + when Show more is offered, and at the ceiling of the agent there is none', async () => {
  const p = await searched('t', found('t', [], hits(...pasts(20)))), at = (n, limit, running = []) => { p.home.update(found('t', running, { ...hits(...pasts(n)), limit })); return [p.said(), Boolean(more(p))]; };
  assert.deepEqual([p.said(), more(p).text], ['20+ matches', 'Show more']);
  assert.deepEqual(at(19, 20), ['19 matches', false]);
  assert.deepEqual(at(20, 20, [run('a', 'infra', { matched: true })]), ['21+ matches', true]);
  assert.deepEqual(at(40, 40), ['40+ matches', true]);
  assert.deepEqual(at(37, 40), ['37 matches', false]);
  assert.deepEqual(at(99, 100), ['99 matches', false]);
  assert.deepEqual(at(100, 100), ['The first 100 matches. Type more to find fewer.', false]);
  p.type('ti');
  p.home.update(found('ti', [], hits(...pasts(20)))); p.type('tit');
  assert.deepEqual([p.said(), more(p)], ['Searching…', null], 'more of what? The next answer is another one');
});
test('Show more asks for 20 more on a tap alone, keeps the place, and the first new row has the focus', async () => {
  const all = Array.from({ length: 70 }, (_, i) => past(`s${i}`, 100 + i, i % 2 ? 'infra' : 'storefront')), asks = p => p.calls.filter(([what]) => what === 'findMore').map(([, most]) => most);
  const p = await searched('t', found('t', [], hits(...all.slice(0, 20))), { past: pasts(50) });
  await p.near();
  assert.deepEqual([asks(p), p.asked.length, p.watched()], [[], 1, false], 'not by coming near');
  p.list.scrollTop = 700;
  p.reply('findMore', { ...found('t', [], hits(...all.slice(0, 40))), limit: 40 });
  p.list.dispatch('wheel');
  more(p).focus(); more(p).click(); await p.settled();
  assert.deepEqual([asks(p), p.said(), p.past().length, p.list.scrollTop], [[40], '40+ matches', 40, 700], 'and it does not wait for the mouse');
  assert.equal(p.doc.activeElement.dataset.past, 's20', 'in the first project, though the button stands below the last one');
  p.reply('findMore', new Error('Failed to fetch'));
  more(p).focus(); more(p).click(); await p.settled();
  assert.deepEqual([asks(p), toasts(p), p.past().length, p.said()], [[40, 60], ['Failed to fetch'], 40, '40+ matches']);
  assert.equal(p.doc.activeElement, more(p), 'the button stays');
  more(p).click(); await p.settled();
  assert.equal(p.doc.activeElement, more(p), 'asked for already, by a tap before');
  p.reply('findMore', { ...found('t', [], hits(...all.slice(0, 40))), limit: 60 });
  more(p).click(); await p.settled();
  assert.deepEqual([p.said(), p.doc.activeElement.dataset.past], ['40 matches', 's39'], 'there were no more: the button has gone, and the last row has the focus');
});
test('after Show more the focus is not above what is on screen, as long as a new row stands there or below', async () => {
  const all = Array.from({ length: 40 }, (_, i) => past(`s${i}`, 100 + i, i % 2 ? 'infra' : 'storefront'));
  // All of storefront comes first: its new rows are above those of infra.
  for (const [top, focused] of [[0, 's20'], [25, 's21'], [35.5, 's31'], [900, 's20']]) {
    const p = await searched('t', found('t', [], hits(...all.slice(0, 20)))), rect = p.list.getBoundingClientRect.bind(p.list);
    p.list.getBoundingClientRect = () => ({ ...rect(), top: 0, bottom: 8 });
    p.doc.placed = e => { const i = p.past().indexOf(e.dataset.past); return { top: i - top, bottom: i - top + 1 }; };
    p.reply('findMore', { ...found('t', [], hits(...all)), limit: 40 });
    more(p).focus(); more(p).click(); await p.settled();
    assert.equal(p.doc.activeElement.dataset.past, focused, `scrolled to ${top}`);
  }
});
test('more of a search the user has left moves nothing', async () => {
  const p = await searched('t', found('t', [], hits(...pasts(20)))), give = p.held('findMore');
  more(p).click();
  p.type('ti'); p.$('#search').focus();
  await give({ ...found('t', [], hits(...pasts(40))), limit: 40 });
  assert.deepEqual([p.said(), p.doc.activeElement], ['Searching…', p.$('#search')]);
});
test('a new search starts at the top, and an update of the same one moves nothing', async () => {
  const p = await searched('a', found('a', [], hits(...pasts(9))), { past: pasts(3) }), top = () => p.list.scrollTop;
  p.row('s1').click();
  p.list.scrollTop = 500;
  p.home.update(found('a', [run('new', 'infra', { matched: true })], hits(...pasts(9))));
  assert.deepEqual([top(), isOpen(p, 's1')], [500, true]);
  p.type('a ');
  assert.equal(top(), 500, 'only a space');
  p.type('ab');
  assert.equal(top(), 0, 'where the line is');
  p.list.scrollTop = 300;
  p.home.update(found('ab', [], hits(...pasts(4))));
  assert.deepEqual([top(), isOpen(p, 's1')], [0, true]);
  p.list.scrollTop = 200;
  p.$('#search-clear').click(); await p.settled();
  p.$('#search').value = '';
  p.$('#find-open').click();
  assert.deepEqual([top(), p.said()], [0, ''], 'nor is the next one opened where the last one ended');
});
test('an update waits while the menu of a found session is open', async () => {
  const p = await searched('a', found('a', [], hits(...pasts(3))));
  p.row('s1').click(); p.menu('s1');
  p.home.update(found('a', [], hits(...pasts(4))));
  assert.deepEqual([p.said(), p.past().length], ['3 matches', 3]);
  p.$('#popup').hidden = true; await p.settled();
  assert.deepEqual([p.said(), p.past().length, isOpen(p, 's1')], ['4 matches', 4, true]);
  p.home.update(found('a', [], hits(...pasts(20))));
  const give = p.held('findMore');
  more(p).click(); p.menu('s1');
  await give({ ...found('a', [], hits(...pasts(40))), limit: 40 });
  assert.equal(p.past().length, 20, 'what Show more brings waits too');
  p.$('#popup').hidden = true; await p.settled();
  assert.equal(p.past().length, 40);
});
test('what is done to a found session shows at once, in the count and the groups too, and the search is asked again', async () => {
  const p = await searched('a', found('a', [], { ...hits(past('s1', 101), past('i', 102, 'infra'), past('s2', 103)), pinned: [past('q', 9)] })), polls = () => p.calls.filter(([what]) => what === 'poll').length;
  for (const sid of ['s1', 'i', 's2']) p.row(sid).click();
  p.menu('s2'); await p.choose('Pin');
  assert.deepEqual([p.groups(), p.row('s2').text.includes('Yesterday'), polls()], [[['storefront', 's2', 's1'], ['infra', 'i']], false, 1], 'first in its project');
  p.menu('s2'); await p.choose('Unpin');
  assert.deepEqual([p.groups(), toasts(p), polls()], [[['storefront', 's1', 's2'], ['infra', 'i']], [], 2]);
  p.menu('i'); await p.choose('Hide');
  assert.deepEqual([p.groups(), p.said(), p.doc.activeElement.dataset.past, polls()], [[['storefront', 's1', 's2']], '2 matches', 's2', 3], 'a project without a match goes');
  p.menu('s1'); await p.choose('Rename');
  assert.deepEqual([p.calls.at(-1)[0], p.calls.at(-1)[1].sid], ['openRename', 's1']);
  p.home.changed('s1');
  assert.equal(polls(), 4);
  p.menu('s1'); await p.choose('Delete forever');
  assert.deepEqual([p.groups(), p.said()], [[['storefront', 's2']], '1 match']);
  p.reply('/api/resume', { name: 'again' });
  p.pass(1000); p.press('data-resume="s2"'); await p.settled();
  assert.deepEqual([p.said(), p.doc.activeElement, polls()], ['No matches', p.$('#search-clear'), 6], 'no row is left for the focus, and the tabs are out of sight');
  p.home.update(found('a', [run('again', 'storefront', { sid: 's2', matched: true }), run('checkout')]));
  assert.deepEqual([p.groups(), p.said()], [[['storefront', 'again']], '1 match']);
  p.tap('data-chat="again"');
  assert.deepEqual(p.where(), at(null, 'again'));
  assert.deepEqual(p.asked, [''], 'no pages of Earlier meanwhile');
});
test('a found session is pinned at once, also in the answer that still waits for the mouse; unpinned it can belong further down', async () => {
  const old = past('old', 9000), answer = () => found('a', [], { ...hits(...pasts(20)), pinned: [{ ...old, matched: true }] }), p = await searched('a', answer()), first = () => p.past().slice(0, 2);
  p.row('s5').click(); p.row('old').click();
  p.list.dispatch('wheel');
  p.home.update(answer());
  p.menu('s5'); await p.choose('Pin');
  assert.deepEqual(first(), ['s5', 'old']);
  p.pass(6000);
  assert.deepEqual(first(), ['s5', 'old'], 'the update has landed');
  p.menu('old'); await p.choose('Unpin');
  assert.deepEqual([first(), p.row('old'), toasts(p)], [['s5', 's0'], null, ['Title old is unpinned']]);
});
test('found projects have the names of the tabs, and their browser', async () => {
  const running = more => [run('a', 'x', { dir: '/proj/work/api', browser: true, ...more })], projects = ['/proj/work/api', '/proj/old/api'].map(dir => ({ dir, ts: min(9) }));
  const p = await searched('a', { ...found('a', running({ matched: true })), projects });
  assert.deepEqual(p.groups(), [['work/api', 'a']]);
  p.tap('data-web="a"');
  assert.deepEqual(p.calls.at(-1), ['openBrowser', 'a', 'work/api']);
  // An older agent lists no projects: its tabs have their names from its usual lists.
  const older = { projects: undefined, pinned: undefined, resumable: [past('s', 9, 'old/api')] }, q = open();
  q.home.update(listOf(running(), older));
  q.$('#find-open').click(); q.type('a');
  q.home.update(found('a', running({ matched: true, since: undefined, uptimeSec: 540 }), { ...older, resumable: [] }));
  assert.deepEqual([q.groups(), q.said()], [[['work/api', 'a']], '1 match']);
  q.pass(60000); q.home.update();
  assert.match(q.list.text, / 10m/, 'and only says how long a session ran');
});
test('an agent that cannot search says so once, and its usual list stays usable', async () => {
  const older = more => listOf(usual().running, { projects: undefined, resumable: pasts(3), ...more }), p = open(), sentence = 'This agent can’t search yet. Update it to search.';
  p.home.update(older());
  p.tab('storefront'); p.pass(200);
  p.$('#find-open').click(); p.type('c');
  mouse(p.list, 'pointermove');
  p.home.update(older({ asked: 'c' }));
  assert.deepEqual([p.said(), p.past().length, shown(p)], [sentence, 3, true]);
  assert.equal(p.list.text.split('yet').length, 2, 'once');
  p.row('s1').click(); p.reply('/api/resume', { name: 'again' }); p.tap('data-resume="s1"'); await p.settled();
  assert.deepEqual([p.past(), p.said()], [['s0', 's2'], sentence]);
  p.type('');
  assert.deepEqual([p.said(), shown(p)], ['', true]);
});
test('what is typed before the first list is there says "Searching…" too', async () => {
  const p = open({ past: pasts(3) });
  p.$('#find-open').click();
  assert.deepEqual([p.said(), p.list.text], ['', ''], 'nothing typed yet, and nothing stands there');
  const line = p.list.querySelector('[role="status"]');
  p.type('c');
  assert.deepEqual([p.said(), p.list.text], ['Searching…', 'Searching…']);
  p.type('');
  assert.equal(p.said(), '');
  p.type('c');
  p.home.update(found('c', [run('checkout', 'storefront', { matched: true })]));
  assert.deepEqual([p.said(), p.list.querySelector('[role="status"]')], ['1 match', line], 'one line all the time');
});
test('a search that is faster than the first list works, and leaves a list behind', async () => {
  const p = open({ past: pasts(3) });
  p.$('#find-open').click(); p.type('c');
  p.home.update(found('c', [run('checkout', 'storefront', { matched: true }), run('guest')]));
  assert.deepEqual([p.said(), p.groups()], ['1 match', [['storefront', 'checkout']]]);
  p.tap('data-chat="checkout"');
  assert.deepEqual(p.where(), at(null, 'checkout'));
  await p.back();
  p.type('');
  assert.deepEqual([p.said(), shown(p)], ['', true]);
});

/* ---------- Sessions that run: the ⋯ of the chat and the Terminal ---------- */
const labels = items => Array.from(items, i => i.note ?? i.label ?? i);
const cardOf = (p, name) => p.find(`data-chat="${name}"`), titleOf = (p, name) => cardOf(p, name)?.querySelector('.h-title').text;
test('the ⋯ of a running session has what the session has, in this order', () => {
  const p = open(), of = (more, extra) => { p.home.update(listOf([run('checkout', 'storefront', more)], extra)); return labels(p.running('checkout')); };
  const all = ['Open in Claude', 'Pin', 'Rename', 'Copy session ID', '-', 'End session'];
  assert.deepEqual(of({ uptimeSec: 7800 }), ['Running for 2h 10m', ...all]);
  assert.deepEqual(of({ pinned: true }), all.with(1, 'Unpin'));
  assert.deepEqual(of({ rcLink: null }), all.with(0, 'Waiting for link…'));
  assert.deepEqual(of({ rcLink: null, rcUnavailable: true }), all.with(0, 'Claude link unavailable'));
  assert.deepEqual(of({}, { remoteControl: false }), all.slice(1), 'while Remote Control is off nobody needs the link');
  assert.deepEqual(of({ sid: null }), ['Open in Claude', '-', 'End session'], 'nothing to pin, rename or copy yet');
  assert.deepEqual(of({ sid: null, provider: 'terminal', chat: false, uptimeSec: 90 }), ['Running for 1m', '-', 'End session']);
  assert.deepEqual(labels(p.running('checkout', [{ label: '2 running' }, { label: 'Changes' }])), ['Running for 1m', '2 running', 'Changes', '-', 'End session'], 'what the bar has no room for');
});
test('Open in Claude is a link that the agent hears of, and a line without a link cannot be chosen', async () => {
  const p = open();
  p.home.update(listOf([run('checkout'), run('guest', 'storefront', { rcLink: null })]));
  assert.equal(p.running('checkout')[0].href, 'https://claude.ai/code/checkout');
  await p.choose('Open in Claude');
  assert.deepEqual(posts(p), [['/api/opened', { name: 'checkout' }]]);
  assert.deepEqual({ ...p.running('guest')[0] }, { label: 'Waiting for link…', off: true });
});
test('Copy session ID and Rename of a running session: its own ID, and the name store of its tool', async () => {
  const p = open();
  p.home.update(listOf([run('checkout'), run('guest', 'storefront', { provider: 'codex' })]));
  for (const [name, tool] of [['checkout', 'claude'], ['guest', 'codex']]) {
    p.running(name); await p.choose('Copy session ID');
    assert.deepEqual(p.calls.at(-1), ['copy', `sid-${name}`]);
    p.running(name); await p.choose('Rename');
    assert.deepEqual({ ...p.calls.at(-1)[1] }, { sid: `sid-${name}`, tool, dir: '/proj/storefront', name }, 'the name that its row has');
  }
  p.home.update(listOf([bare('checkout', 'storefront', { sid: 'sid-checkout' })]));
  p.running('checkout'); await p.choose('Rename');
  assert.equal(p.calls.at(-1)[1].name, '', 'none yet');
});
test('a new name is on the row and in the bar at once', () => {
  let p, bar;
  p = open({ told: () => { bar = p?.home.about('checkout')?.row.title; } });
  p.home.update(usual());
  p.list.dispatch('wheel');
  p.home.changed('sid-checkout', 'Pay later');
  assert.deepEqual([titleOf(p, 'checkout').trim(), bar], ['Pay later', 'Pay later']);
});
test('after Rename the focus is back on its ⋯, also when the row was painted anew meanwhile', async () => {
  const p = await earlier({ past: pasts(3) });
  p.row('s1').click(); p.menu('s1'); await p.choose('Rename');
  const was = p.doc.activeElement;
  p.agent.past = p.agent.past.map(s => ({ ...s, summary: 'Another summary.' }));
  p.doc.activeElement = p.$('#rename-name');
  p.home.changed(); await p.settled();
  assert.equal(was.isConnected, false);
  p.doc.activeElement = p.doc.body;  // a browser gives the focus to nothing when its element has gone
  p.$('#rename').dispatch('close');
  assert.equal(p.doc.activeElement.dataset.key, 'menu:s1');
  p.$('#chat-more').focus(); p.$('#rename').dispatch('close');
  assert.equal(p.doc.activeElement, p.$('#chat-more'), 'what has the focus keeps it');
});

test('Pin of a running session: its pin and its place change at once, and go back when it is refused', async () => {
  const p = open(), rows = () => p.list.querySelector('.h-now').querySelectorAll('[data-chat]').map(e => e.dataset.chat + (e.querySelector('.h-pin') ? ' pinned' : ''));
  p.home.update(listOf([run('checkout'), run('guest', 'storefront', { since: min(20) })]));
  p.list.dispatch('wheel');
  p.running('guest');
  const give = p.held('/api/pin'), chosen = p.choose('Pin');
  assert.deepEqual(rows(), ['guest pinned', 'checkout']);
  assert.deepEqual(posts(p), [['/api/pin', { sid: 'sid-guest', pinned: true }]]);
  p.pass(6000); p.home.update(listOf([run('checkout'), run('guest', 'storefront', { since: min(20) })]));
  assert.deepEqual(rows(), ['guest pinned', 'checkout'], 'nor does an answer from before it change that');
  await give(new Error('Could not save pinned conversations')); await chosen;
  assert.deepEqual([rows(), toasts(p)], [['checkout', 'guest'], ['Could not save pinned conversations']]);
  p.running('guest'); await p.choose('Pin');
  assert.deepEqual([rows(), p.calls.at(-1)], [['guest pinned', 'checkout'], ['poll']]);
  assert.equal(p.running('guest').some(i => i.label === 'Unpin'), true);
});
test('Pin, then Unpin before the first answer: it stays unpinned, and neither waits for ever', async () => {
  const p = open(), pinned = () => p.home.about('guest').row.pinned ?? false, list = pinned => listOf([run('checkout'), run('guest', 'storefront', { pinned })]);
  p.home.update(list(false));
  const first = p.held('/api/pin'), second = p.held('/api/pin');
  p.running('guest'); await p.choose('Pin');
  p.running('guest'); await p.choose('Unpin');
  assert.equal(pinned(), false);
  await first({}); p.home.update(list(true));
  assert.equal(pinned(), false, 'the second one is still on its way');
  await second({}); p.home.update(list(false));
  assert.deepEqual([pinned(), p.limits['/api/pin']], [false, 30000]);
  const third = p.held('/api/pin'), fourth = p.held('/api/pin');
  p.running('guest'); await p.choose('Pin');
  p.running('guest'); await p.choose('Unpin');
  await third(new Error('The agent did not answer.'));
  assert.deepEqual([pinned(), toasts(p).at(-1)], [false, 'The agent did not answer.']);
  await fourth(new Error('Could not save pinned conversations'));
  assert.equal(p.calls.at(-1)[0], 'poll', 'what holds after a refusal the agent has to say');
});
test('a pinned session that is resumed has its pin while it starts', async () => {
  const p = await earlier({ past: pasts(2), pins: ['s1'] });
  p.reply('/api/resume', { name: 'again' });
  p.row('s1').click(); p.tap('data-resume="s1"'); await p.settled();
  assert.ok(p.find('aria-disabled="true"').querySelector('.h-pin'));
});

const EARLIER = 'Ended. You can resume it from Earlier.';
const endIt = async (p, name) => { const item = p.running(name).at(-1); assert.deepEqual([item.label, item.danger], ['End session', true]); await p.choose('End session'); };
test('the second step of End session says when more than the session ends', () => {
  const p = open();
  p.home.update(listOf([run('checkout'), run('guest', 'storefront', { background: true })]));
  assert.deepEqual(['checkout', 'guest'].map(name => p.running(name).at(-1).confirm), ['End it?', 'End it, and what still runs?']);
});
test('End session: the chat closes, the row is gone at once, and Earlier is asked for', async () => {
  const p = await earlier({ past: pasts(1) });
  p.tap('data-chat="checkout"');
  p.list.dispatch('wheel');
  const asked = p.asked.length;
  p.agent.past = [past('sid-checkout', 0), ...pasts(1)];
  await endIt(p, 'checkout');
  assert.deepEqual(posts(p), [['/api/kill', { name: 'checkout' }]]);
  assert.deepEqual([p.where(), cardOf(p, 'checkout'), toasts(p).at(-1)], [ALL, null, EARLIER]);
  assert.ok(p.calls.some(([what]) => what === 'poll') && p.asked.length > asked);
  p.home.update(listOf(usual().running.slice(1))); await p.settled();
  p.pass(6000);
  assert.deepEqual([p.past(), toasts(p).at(-1)], [['sid-checkout', 's0'], EARLIER], 'the list has nothing to add');
});
test('End session tapped twice is one request, and an update that is faster than the answer says nothing', async () => {
  const p = open();
  p.home.update(usual());
  p.tap('data-chat="checkout"');
  const give = p.held('/api/kill');
  await endIt(p, 'checkout'); p.home.end('checkout');
  p.home.update(listOf(usual().running.slice(1))); await p.settled();
  assert.deepEqual([posts(p).length, p.where()], [1, at(null, 'checkout')]);
  await give();
  assert.deepEqual([p.where(), toasts(p)], [ALL, ['Ending…', EARLIER]]);
});
test('a session that is gone already has ended, whatever the agent answers', async () => {
  const p = open();
  p.home.update(usual());
  p.tap('data-chat="checkout"');
  p.reply('/api/kill', new Error('tmux kill-session: exit 1')); p.reply('/api/sessions?resumable=0', listOf(usual().running.slice(1)));
  await endIt(p, 'checkout');
  assert.deepEqual([p.where(), cardOf(p, 'checkout'), toasts(p).at(-1)], [ALL, null, EARLIER]);
});
test('a refused end says why, and the chat and the row stay', async () => {
  const p = open();
  p.home.update(usual());
  p.tap('data-chat="checkout"');
  // Without a text of its own: the relay has no agent behind it, and HTTP/2 no words for that.
  for (const [error, why] of [['tmux kill-session: exit 1', 'exit 1'], ['', 'the agent did not answer.'], ['The agent did not answer.', 'the agent did not answer.']]) {
    for (const rest of [usual(), new Error('Failed to fetch'), new Error(''), {}]) {
      p.reply('/api/kill', new Error(error)); p.reply('/api/sessions?resumable=0', rest);
      await endIt(p, 'checkout');
      assert.deepEqual([p.where(), Boolean(cardOf(p, 'checkout')), toasts(p).at(-1)], [at(null, 'checkout'), true, `Could not end it: ${why}`]);
    }
  }
  await endIt(p, 'checkout');
  assert.deepEqual([p.where(), toasts(p).at(-1)], [ALL, EARLIER], 'it can be tried again');
});
test('it speaks of Earlier only when the session can be resumed from there', async () => {
  const said = async (more, options) => { const p = open(options); p.home.update(listOf([run('checkout', 'storefront', more)])); if (options) p.home.go({ chat: 'checkout' }); await endIt(p, 'checkout'); return toasts(p).at(-1); };
  assert.equal(await said({ provider: 'terminal', sid: null, chat: false }), 'Ended.');
  assert.equal(await said({ sid: null }), 'Ended.');
  assert.equal(await said({}, { brief: 'checkout' }), 'Ended.', 'too short to be listed');
  assert.equal(await said({ pinned: true }, { brief: 'checkout' }), EARLIER, 'a pin lists it all the same');
});
test('ending from the Terminal closes the Terminal and leaves the chat of another session open', async () => {
  let term = null;
  const p = open({ popstate: () => { term = null; } });
  p.home.update(usual());
  p.tap('data-chat="limits"');
  term = 'checkout'; p.history.pushState({ ...p.history.state, term }, '');
  await endIt(p, 'checkout');
  assert.deepEqual([term, p.where(), p.depth(), toasts(p).at(-1)], [null, at(null, 'limits'), 1, EARLIER]);
});
test('ending a session leaves the chat alone that was opened meanwhile', async () => {
  const p = open();
  p.home.update(usual());
  p.tap('data-chat="checkout"');
  const give = p.held('/api/kill');
  await endIt(p, 'checkout');
  p.tap('data-chat="limits"');
  await give();
  assert.deepEqual([p.where(), cardOf(p, 'checkout')], [at(null, 'limits'), null]);
});
test('what the bars say of a session: its row, the name of its project, and how many others wait', () => {
  let times = 0;
  const p = open({ told: () => { times++; } });
  assert.equal(p.home.about('checkout'), null, 'before the first answer');
  p.home.update(listOf([run('checkout', 'storefront', { state: 'needs' }), run('guest', 'storefront', { state: 'needs' }), run('limits', 'api-gateway'), run('old', 'infra', { state: undefined, working: false })]));
  const { row, project, others } = p.home.about('checkout');
  assert.deepEqual([row.title, row.opens, project, others], ['checkout', 'chat', 'storefront', 1]);
  assert.equal(p.home.about('limits').others, 2);
  assert.equal(p.home.about('old').row.state, undefined, 'an older agent does not say it');
  assert.equal(p.home.about('gone'), null);
  p.list.dispatch('wheel');
  const before = times;
  p.home.update(usual());
  assert.ok(times > before, 'the bars do not wait for the mouse as the list does');
});

/* ---------- Out of date, focus, and what is read out ---------- */
test('while the agent is gone the list stands as it was at its last answer, and goes on with the next one', () => {
  let gone = false;
  const p = open({ stale: () => gone }), age = () => p.find('data-chat="checkout"').querySelector('.h-time').text.trim(), [land] = p.intervals.find(([, ms]) => ms === 30000);
  p.home.update(usual());
  p.pass(120000); land();
  assert.equal(age(), '11m', 'counts on');
  gone = true;
  p.pass(600000); land();
  assert.equal(age(), '9m', 'as of the last answer');
  p.home.update();
  assert.equal(age(), '9m', 'also after a tap');
  gone = false;
  p.home.update(usual());
  assert.equal(age(), '21m');
});
test('when the row with the focus goes, the next one has it, or the one before, or the open tab', async () => {
  const p = await earlier({ past: pasts(2) }), focus = () => p.doc.activeElement?.dataset?.key, list = (...names) => p.home.update(listOf(usual().running.filter(s => names.includes(s.name))));
  p.home.update(usual());
  p.find('data-chat="checkout"').focus();
  list('guest', 'limits'); await p.settled();
  assert.equal(focus(), 'session:guest');
  p.list.querySelector('[data-claude="guest"]').focus();
  list('limits'); await p.settled();
  assert.equal(focus(), 'session:limits', 'also from the icon beside it');
  list(); await p.settled();
  assert.ok(focus().startsWith('project:'), `a quiet project is a row too: ${focus()}`);
});
test('when only the icon with the focus goes, its own row has it', () => {
  const p = open();
  p.home.update(usual());
  p.list.querySelector('[data-claude="guest"]').focus();
  p.home.update(listOf(usual().running.map(s => s.name === 'guest' ? { ...s, rcLink: null, rcUnavailable: true } : s)));
  assert.equal(p.doc.activeElement?.dataset?.key, 'session:guest');
});
test('when the last row with the focus goes, the one before it has it, or the open tab', () => {
  const p = open(), focus = () => p.doc.activeElement?.dataset?.key, list = (...names) => p.home.update(listOf(usual().running.filter(s => names.includes(s.name))));
  p.home.update(usual());
  p.tab('storefront');
  p.pass(1000);
  p.find('data-chat="guest"').focus();
  list('checkout', 'limits');
  assert.equal(focus(), 'session:checkout');
  list('limits');
  assert.deepEqual([focus(), p.$('#tabs').contains(p.doc.activeElement)], ['project:/proj/storefront', true]);
});
test('when the tab with the focus goes, the next one has it, or the one before', () => {
  const p = open(), focus = () => p.doc.activeElement?.dataset?.key, tab = name => p.$('#tabs').querySelector(`[data-project="/proj/${name}"]`);
  const list = (...names) => p.home.update(listOf(names.map(name => run(name, name))));
  list('storefront', 'api-gateway', 'mobile-app');
  tab('api-gateway').focus();
  list('storefront', 'mobile-app');
  assert.equal(focus(), 'project:/proj/mobile-app');
  p.pass(1000);  // it glides to the middle
  list('storefront');
  assert.equal(focus(), 'project:/proj/storefront');
  p.pass(1000);
  list();
  assert.equal(focus(), 'all');
  // Another one comes at the same time, before it.
  p.pass(1000);
  list('storefront', 'api-gateway', 'mobile-app', 'infra');
  tab('api-gateway').focus();
  p.pass(1000);
  list('docs-site', 'storefront', 'mobile-app', 'infra');
  assert.equal(focus(), 'project:/proj/mobile-app');
});
test('each new question is read out once: not the first ones, and not again', async () => {
  const p = open(), ask = (name, project, needText, more) => run(name, project, { state: 'needs', need: 'question', needText, since: min(3), ...more });
  const limits = ask('limits', 'api-gateway', 'Which key?'), tag = ask('checkout', 'storefront', 'Should I tag it?'), plan = ask('guest', 'storefront', 'The plan is ready.');
  p.home.update(listOf([limits, run('checkout'), run('guest')]));
  assert.equal(p.heard(), '', 'the first list');
  p.home.update(listOf([limits, tag, run('guest')]));
  assert.equal(p.heard(), 'storefront needs you: Should I tag it?');
  p.home.update(listOf([limits, tag, run('guest')])); p.home.update(); p.tab('storefront');
  assert.equal(p.heard(), '', 'a repaint, another tab');
  p.home.update(listOf([limits, { ...tag, since: tag.since + 900 }, run('guest')]));
  assert.equal(p.heard(), '', 'the same question, which its own file dates a little later');
  p.home.update(listOf([run('limits', 'api-gateway'), run('checkout'), run('guest')]));
  assert.equal(p.heard(), '', 'answered');
  p.home.update(listOf([limits, tag, plan]));
  assert.equal(p.heard(), 'api-gateway needs you: Which key?; storefront needs you: Should I tag it?; storefront needs you: The plan is ready.', 'asked anew, and several at once');
  p.home.update(listOf([limits, { ...tag, needText: 'And push it?' }, { ...plan, since: NOW }]));
  assert.equal(p.heard(), 'storefront needs you: The plan is ready.; storefront needs you: And push it?', 'answered and asked anew between two lists');
  // The one whose chat is on screen says it there.
  p.home.update(listOf([run('limits', 'api-gateway'), run('checkout'), run('guest')]));
  p.tab(null); p.tap('data-chat="checkout"');
  p.home.update(listOf([run('limits', 'api-gateway'), tag, run('guest')]));
  assert.equal(p.heard(), '');
  p.$('#chat-close').click(); await p.settled();
  p.home.update(listOf([run('limits', 'api-gateway'), tag, run('guest')]));
  assert.equal(p.heard(), '', 'nor later');
});
