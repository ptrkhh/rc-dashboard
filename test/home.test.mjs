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
   drops the focus of what was there and scrolls to the top, as a browser may. */
function fakeDocument() {
  const doc = { activeElement: null };
  class Element {
    constructor(tag, attrs = {}) {
      Object.assign(this, { tag, attrs, children: [], parentElement: null, on: {}, scrollTop: 0, scrollLeft: 0, value: '', writes: 0, seen: 0 });
      this.dataset = new Proxy({}, { get: (_, k) => attrs[`data-${k}`] });
      const classes = new Set((attrs.class || '').split(' '));
      this.classList = { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c) };
    }
    get hidden() { return 'hidden' in this.attrs; }
    set hidden(on) { if (on) this.attrs.hidden = ''; else delete this.attrs.hidden; }
    get text() { return this.children.map(c => c.text ?? c).join(''); }
    get innerHTML() { return this.html; }
    set innerHTML(html) {
      this.writes++; this.html = html; this.children = []; this.scrollTop = this.scrollLeft = 0;
      if (this.contains(doc.activeElement)) doc.activeElement = doc.body;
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
    matches(selector) { return selector.split(',').some(one => { const [, tag, rest] = /^\s*([a-z]*)(.*)$/.exec(one); return (!tag || tag === this.tag) && [...rest.matchAll(/\[([a-z-]+)(?:="([^"]*)")?\]/g)].every(([, k, v]) => k in this.attrs && (v === undefined || this.attrs[k] === v)); }); }
    closest(selector) { for (let e = this; e?.tag; e = e.parentElement) if (e.matches(selector)) return e; return null; }
    querySelectorAll(selector) { return this.children.flatMap(c => c.tag ? [...(c.matches(selector) ? [c] : []), ...c.querySelectorAll(selector)] : []); }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    addEventListener(type, f) { (this.on[type] ||= []).push(f); }
    dispatch(type, more) { const event = { type, target: this, preventDefault() {}, ...more }; for (let e = this; e; e = e.parentElement) for (const f of e.on[type] || []) f(event); }
    click() { this.dispatch('click'); }
    focus() { doc.activeElement = this; }
    scrollIntoView() { this.seen++; }
    getAnimations() { return this.turning ?? []; }
  }
  const nodes = {};
  doc.body = new Element('body');
  doc.querySelector = selector => nodes[selector] ||= new Element('div');
  return { doc, $: doc.querySelector, nodes };
}

function open({ entries = [null], unsaved = () => false } = {}) {
  const { doc, $ } = fakeDocument(), listeners = [], intervals = [], calls = [];
  let now = NOW;
  let at = entries.length - 1;
  const history = {
    get state() { return entries[at]; },
    pushState(s) { entries.splice(++at, Infinity, s); },
    replaceState(s) { entries[at] = s; },
    go(by) { queueMicrotask(() => { at += by; assert.ok(at >= 0 && at < entries.length, 'the page is not left'); for (const f of listeners) f({}); }); },
    back() { this.go(-1); },
  };
  const context = {
    document: doc, history, queueMicrotask,
    addEventListener: (type, f) => { assert.equal(type, 'popstate'); listeners.push(f); },
    setInterval: (f, ms) => intervals.push([f, ms]),
    Date: class extends Date { static now() { return now; } },
  };
  for (const file of ['home/sessions.js', 'home/html.js', 'home/home.js']) runInNewContext(read(file), context);
  const home = context.cdashHome, list = $('#home');
  // Named, so a call shows as what it does. Closing a chat is over at once, as it is without a slide.
  const deps = Object.fromEntries(['toast', 'openChat', 'openTerm', 'openBrowser', 'poll', 'endSearch'].map(name => [name, (...args) => { calls.push([name, ...args]); }]));
  deps.unsaved = unsaved;
  let slide = f => f();
  home.start({ ...deps, api: async (path, body) => { calls.push(['api', path, { ...body }]); }, closeChat: () => { calls.push(['closeChat']); slide(() => home.chatClosed()); } });
  return {
    home, $, doc, list, calls, history, intervals,
    slides: f => { slide = f; },
    pass: ms => { now += ms; },
    depth: () => at, entries,
    back: async () => { history.back(); await new Promise(setImmediate); },
    settled: () => new Promise(setImmediate),
    find: attr => list.querySelector(`[${attr}]`),
    tap: attr => list.querySelector(`[${attr}]`).click(),
    tab: name => (name ? $('#tabs').querySelector(`[data-project="/proj/${name}"]`) : $('#tabs').querySelector('[data-all]')).click(),
    where: () => ({ ...home.where() }), // of this realm, so deepEqual accepts it
  };
}
const ALL = { tab: null, chat: null }, at = (project, chat = null) => ({ tab: project && `/proj/${project}`, chat });
const usual = () => listOf([run('checkout'), run('guest'), run('limits', 'api-gateway')]);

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
  const writes = () => [p.list.writes, p.$('#tabs').writes], before = writes();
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
  assert.match(p.list.innerHTML, /\/proj\/api-gateway/);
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
  assert.deepEqual(p.calls, [['openChat', 'checkout'], ['openChat', 'limits'], ['closeChat']]);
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
  assert.deepEqual([p.where(), p.calls], [at('storefront', 'checkout'), [['openChat', 'checkout']]]);
});

test('a chat opened from a notification waits for the Terminal, browser, settings or picture on top to go', async () => {
  for (const kind of ['term', 'browser', 'settings', 'viewer']) {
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
  for (const old of [[project], [project, chat], [project, chat, { ...chat, term: 'gone' }], [{ ...all, browser: 'checkout' }], [chat, { ...chat, term: 'gone' }, { ...chat, term: 'gone', browser: 'gone' }], [{ chat: 'checkout' }]]) {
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

test('opening a chat brings its row into view, and closing returns to the place from before', async () => {
  const p = open();
  p.home.update(usual());
  p.list.scrollTop = 300;
  p.tap('data-chat="limits"');
  assert.equal(p.find('aria-current="true"').seen, 1);
  p.list.scrollTop = 40;
  await p.back();
  assert.equal(p.list.scrollTop, 300);

  p.tap('data-chat="limits"');
  p.tab('storefront'); p.list.scrollTop = 25;
  p.$('#chat-close').click();
  await p.settled();
  assert.equal(p.list.scrollTop, 25, 'the tab changed: this is another list');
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
  const answer = listOf([run('checkout'), run('limits', 'api-gateway', { matched: true })], { query: 'limit', pinned: [{ sid: 'p', dir: '/proj/infra', ts: min(99), prompts: [] }] });
  p.home.update(answer);
  assert.ok(p.find('data-chat="limits"') && !p.find('data-chat="checkout"') && !p.find('data-past="p"'));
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
  p.home.update(listOf([run('limits', 'api-gateway', { matched: true })], { query: 'limit' }));
  p.tap('data-project="/proj/api-gateway"');
  assert.deepEqual([p.where(), p.depth(), p.$('#find').hidden, p.calls.at(-1)], [at('api-gateway'), 1, true, ['endSearch']]);
});
test('a search without a match says so, and so does an agent that cannot search', () => {
  const p = open();
  p.home.update(usual());
  p.$('#find-open').click();
  p.home.update(listOf([run('checkout')], { query: 'nothing' }));
  assert.equal(p.list.text, 'No matches');
  p.home.update({ ...usual(), unsearched: true });
  assert.match(p.list.text, /^This agent can't search yet\. Update it to search\./);
  assert.ok(p.find('data-chat="checkout"'));
});
