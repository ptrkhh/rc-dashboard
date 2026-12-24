// The search box: what render() does with the answer to a ?q= request, and when one is asked.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
// Only function declarations may sit in these ranges, so they run without the page.
const cut = (from, to) => src.slice(src.indexOf(from), src.indexOf(to));
const nodes = {};
let pollCount = 0, painted = [], failure;
const context = {
  $: selector => nodes[selector] ||= { innerHTML: '' },
  esc: s => s,
  poll: async () => { pollCount++; return failure; },
  cdashHome: { update: d => painted.push(d) },
  retitleOverlays() {}, paintRemoteControl() {},
  query: '', findLimit: 20,
};
runInNewContext(`${cut('function setQuery(', '// Not on the page for now')}\n${cut('function render(d) {', '// Dropdowns of past sessions')}`, context);

const polls = () => pollCount;
const render = d => context.render({ running: [], pinned: [], resumable: [], ...d });
const res = (sid, dir = '/p') => ({ sid, dir, ts: 1, prompts: [] });

beforeEach(() => { painted = []; pollCount = 0; failure = undefined; context.query = ''; context.findLimit = 20; });

test('an answer without the query is marked: an old agent sends its usual lists', () => {
  render({});
  context.query = 'codec';
  render({});
  render({ query: 'codec' });
  assert.deepEqual(painted.map(d => Boolean(d.asked && !d.query)), [false, true, false]);
});

test('an answer to a search says what was asked for, and how many', () => {
  const said = () => { const { asked, limit } = painted.at(-1); return [asked, limit]; };
  render({});
  assert.deepEqual(said(), [undefined, undefined]);
  context.query = 'codec'; context.findLimit = 40;
  render({ query: 'cod' });
  assert.deepEqual(said(), ['codec', 40], 'also when the agent cut it');
});

test('folder suggestions ignore search results', () => {
  context.query = ''; render({ resumable: [res('r1', '/a')] });
  context.query = 'x'; render({ query: 'x', resumable: [res('r2', '/b')] });
  assert.match(nodes['#dirs'].innerHTML, /\/a/); assert.doesNotMatch(nodes['#dirs'].innerHTML, /\/b/);
});

test('the projects are the folder suggestions, last used first; an older agent has none, so its lists are', () => {
  const values = () => [...nodes['#dirs'].innerHTML.matchAll(/value="([^"]*)"/g)].map(m => m[1]);
  render({ projects: [{ dir: '/p/new', ts: 9 }, { dir: '', ts: 8 }, { dir: '/p/old', ts: 7 }], resumable: [res('r1', '/a')] });
  assert.deepEqual(values(), ['/p/new', '/p/old']);
  render({ pinned: [res('p1', '/b')], resumable: [res('r1', '/a'), res('r2', '/b')] });
  assert.deepEqual(values(), ['/b', '/a']);
});

test('a new query starts from the first page and polls once', () => {
  context.findLimit = 60;
  context.setQuery('  codec ');
  assert.equal(context.query, 'codec'); assert.equal(context.findLimit, 20); assert.equal(polls(), 1);
  context.setQuery('codec');
  assert.equal(polls(), 1);
});

test('the box waits for a pause in typing, the end of a search does not', () => {
  const on = {}, timers = [], queries = [];
  const box = { value: '', addEventListener: (type, fn) => { on[type] = fn; } };
  const page = {
    $: selector => selector === '#search' ? box : {}, ICONS: {}, setQuery: value => queries.push(value),
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: id => { if (id) timers[id - 1] = null; },
  };
  runInNewContext(`${cut('const searchBox =', '/* ---------- Terminal:')}; this.endSearch = endSearch;`, page);
  box.value = 'co'; on.input();
  box.value = 'codec'; on.input();
  assert.deepEqual(timers.map(t => t?.ms), [undefined, 300], 'the first keystroke\'s timer was replaced');
  timers[1].fn();
  assert.deepEqual(queries, ['codec']);
  box.value = 'x'; on.input();
  page.endSearch();
  assert.equal(box.value, '');
  assert.deepEqual(queries, ['codec', ''], 'the pending keystroke never fires after the end');
  assert.equal(timers.at(-1), null);
});

test('Show more asks for a longer list once, and one that failed is as long as before', async () => {
  context.query = 'codec';
  assert.equal(await context.findMore(40), undefined);
  assert.deepEqual([context.findLimit, polls()], [40, 1]);
  await context.findMore(40);
  assert.equal(polls(), 1, 'it is on its way');
  failure = new Error('offline');
  assert.equal(await context.findMore(60), failure);
  assert.deepEqual([context.findLimit, polls()], [40, 2], 'nothing asks for it by itself');
  const late = context.findMore(60);
  context.setQuery('other');
  await late;
  assert.deepEqual([context.query, context.findLimit], ['other', 20]);
});
