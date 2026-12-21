// The search box: what render() shows while the agent answers a ?q= request.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
// Only function declarations may sit in this range, so it runs without the page.
const code = src.slice(src.indexOf('function resumableCard('), src.indexOf("document.body.addEventListener('click'"));
const nodes = {};
let names = [], pollCount = 0;
const context = {
  $: selector => selector.startsWith('.pick-dd') ? null
    : nodes[selector] ||= { textContent: '', innerHTML: '', hidden: false, querySelectorAll: () => [] },
  document: { activeElement: null, querySelectorAll: () => [] },
  esc: s => (s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])),
  runningCard: r => { names.push(r.name); return ''; },
  poll: () => { pollCount++; },
  statTile: () => '', fmtTs: () => '', fmtKb: String, fmtReset: String, effortLabel: String, gitBadge: () => '',
  armedDelete: null, armedPurge: null, pickHtml: () => '', copyIdBtn: () => '', ICONS: new Proxy({}, { get: () => '' }),
  markChatCards() {}, retitleOverlays() {}, paintRemoteControl() {}, remoteControl: true,
  query: '', searching: false, resLimit: 20, lastRes: [], lastPinned: [], lastRunning: [],
};
runInNewContext(code, context);

const runningCalls = () => names, polls = () => pollCount;
const render = d => context.render({ running: [], pinned: [], resumable: [],
  stats: { cpuPct: 1, ramUsedKb: 1, ramTotalKb: 2, disks: [] }, ...d });
const res = (sid, dir = '/p') => ({ sid, dir, ts: 1, prompts: [] });
const pin = (sid, matched) => ({ ...res(sid), matched });
const twenty = () => Array.from({ length: 20 }, (_, i) => res(`r${i}`));

beforeEach(() => { names = []; pollCount = 0; context.query = ''; context.resLimit = 20; });

test('the matched line is escaped', () => {
  const html = context.resumableCard({ sid: 'a', dir: '/p', ts: 1, prompts: [], matchLine: '<img src=x onerror=alert(1)>' });
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /<div class="match-line">↳ "&lt;img/);
});

test('a search shows only matching running and pinned cards', () => {
  context.query = 'alpha';
  render({ query: 'alpha', running: [{ name: 'a', matched: true }, { name: 'b' }], pinned: [pin('p1', true), pin('p2')], resumable: [] });
  assert.deepEqual(runningCalls(), ['a']);
  assert.equal(String(nodes['#nrun'].textContent), '1');
  assert.match(nodes['#pinned'].innerHTML, /p1/); assert.doesNotMatch(nodes['#pinned'].innerHTML, /p2/);
  assert.match(nodes['#resumable'].innerHTML, /No matches/);
  assert.equal(nodes['#res-scope'].hidden, false);
  assert.equal(context.lastPinned.length, 2);
});

test('the count says + when Show more is offered, and only while searching', () => {
  context.query = 'x'; render({ query: 'x', resumable: twenty() });
  assert.equal(String(nodes['#nres'].textContent), '20+');
  context.query = ''; render({ resumable: twenty() });
  assert.equal(String(nodes['#nres'].textContent), '20');
  assert.equal(nodes['#res-scope'].hidden, true);
});

test('an old agent shows the update notice', () => {
  context.query = 'codec'; render({ resumable: [res('r1')] });
  assert.equal(nodes['#search-note'].hidden, false);
  assert.match(nodes['#search-note'].textContent, /can't search yet/);
  assert.match(nodes['#resumable'].innerHTML, /r1/);
  render({ query: 'codec', resumable: [] });
  assert.equal(nodes['#search-note'].hidden, true);
});

test('folder suggestions ignore search results', () => {
  context.query = ''; render({ resumable: [res('r1', '/a')] });
  context.query = 'x'; render({ query: 'x', resumable: [res('r2', '/b')] });
  assert.match(nodes['#dirs'].innerHTML, /\/a/); assert.doesNotMatch(nodes['#dirs'].innerHTML, /\/b/);
});

test('a new query starts from the first page and polls once', () => {
  context.resLimit = 60;
  context.setQuery('  codec ');
  assert.equal(context.query, 'codec'); assert.equal(context.resLimit, 20); assert.equal(polls(), 1);
  context.setQuery('codec');
  assert.equal(polls(), 1);
});

test('the box waits for a pause in typing, the clear button does not, and it hides while the box is empty', () => {
  const field = () => { const on = {}; return { on, value: '', hidden: true, addEventListener: (type, fn) => { on[type] = fn; }, focus() { this.focused = true; } }; };
  const els = { '#search': field(), '#search-clear': field() }, timers = [], queries = [];
  runInNewContext(src.slice(src.indexOf('const searchBox ='), src.indexOf('/* ---------- Terminal:')), {
    $: selector => els[selector], ICONS: { x: 'x' }, setQuery: value => queries.push(value),
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: id => { if (id) timers[id - 1] = null; },
  });
  const [box, clear] = [els['#search'], els['#search-clear']];
  box.value = 'co'; box.on.input();
  box.value = 'codec'; box.on.input();
  assert.equal(clear.hidden, false);
  assert.deepEqual(timers.map(t => t?.ms), [undefined, 300], 'the first keystroke\'s timer was replaced');
  timers[1].fn();
  assert.deepEqual(queries, ['codec']);
  box.value = 'x'; box.on.input();
  clear.on.click();
  assert.equal(box.value, ''); assert.equal(clear.hidden, true); assert.equal(box.focused, true);
  assert.deepEqual(queries, ['codec', ''], 'the pending keystroke never fires after Clear');
  assert.equal(timers.at(-1), null);
});
