// The landing page's live demo: its sample data and rules, and what the dashboard's own code makes of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = f => readFileSync(new URL(f, import.meta.url), 'utf8');
for (const f of ['../public/home/sessions.js', '../public/home/html.js', '../crates/relay/page/demo-state.js']) await import(f);
const { cdashDemo, cdashSessions: S, cdashHtml: H } = globalThis;
const create = (o = {}) => cdashDemo.create({ wait: () => Promise.resolve(), changed() {}, named() {}, finished() {}, ...o });

test('answering the waiting question gives the koala its real name', async () => {
  const named = []; const d = create({ named: a => named.push(a) });
  const s = d.running.find(s => s.ask);
  assert.equal(s.title, 'koala'); assert.equal(s.agent, 'OpenCode');
  await d.answer(s, 'SQLite');
  assert.equal(s.ask, null); assert.equal(s.title, 'Save posts offline'); assert.deepEqual(named, ['koala']);
  assert.deepEqual(s.log.slice(-2), [['me', 'SQLite'], ['say', 'Got it: SQLite. This is a demo, so the work stops here.']]);
});
test('an animal stays until the third message, and a name given by hand always stays', async () => {
  const d = create(); const s = d.launch('/home/dev/projects/docs-site', 'Codex', 'gpt-6.1-sol', 'high');
  assert.equal(s.title, 'penguin');
  await d.send(s, 'one'); await d.send(s, 'two'); assert.equal(s.title, 'penguin');
  await d.send(s, 'three'); assert.equal(s.title, 'Just trying out the demo');
  const p = d.running.find(s => s.title === 'panda'); d.rename(p, 'Mine');
  await d.send(p, 'x'); await d.send(p, 'y'); assert.equal(p.title, 'Mine');
});
test('what is typed stays text', async () => {
  const d = create(); const s = d.running[0]; await d.send(s, '<img src=x onerror=alert(1)>');
  assert.ok(s.log.some(([k, t]) => k === 'me' && t === '<img src=x onerror=alert(1)>'));
});
test('a stopped reply never arrives', async () => {
  let go; const d = create({ wait: () => new Promise(r => { go = r; }) }); const s = d.launch('/x', 'Claude', 'Opus', 'medium');
  const sent = d.send(s, 'hello'); d.stop(s); go(); await sent;
  assert.deepEqual(s.log.at(-1), ['did', 'Stopped']); assert.equal(s.working, false);
});
test('odd folders', () => {
  const d = create(); const t = dir => d.launch(dir, 'Claude', 'Opus', 'medium')?.project;
  assert.equal(t(''), undefined); assert.equal(t('   '), undefined); assert.equal(t('/'), '/'); assert.equal(t('/home/dev/blog/'), 'blog');
});
test('ending a session makes it resumable, and resuming brings it back', () => {
  const d = create(); const s = d.running[0]; const [r, o] = [d.running.length, d.old.length];
  d.end(s); assert.deepEqual([d.running.length, d.old.length], [r - 1, o + 1]);
  const talk = s.log.filter(([k]) => k !== 'busy'); assert.equal(d.old[0].summary, talk.findLast(([k]) => k === 'say')[1]);
  d.resume(d.old[0]); assert.deepEqual([d.running.length, d.old.length, d.running[0].title], [r, o, s.title]);
  assert.deepEqual(d.running[0].log.slice(0, -2), talk, 'the conversation is still there');
});
test('a terminal that ends is not resumable, and nothing typed in it runs', async () => {
  const d = create(); const s = d.launch('/x', 'Terminal', '', ''); const o = d.old.length;
  assert.deepEqual(s.log, []);
  await d.send(s, 'ls');
  assert.deepEqual(s.log, [['me', 'ls'], ['out', 'This is a demo, so nothing ran. On your computer this is a real shell.']]);
  d.end(s); assert.equal(d.old.length, o); assert.ok(!d.running.includes(s));
});
test('hiding an old session takes it off the list', () => {
  const d = create(); const { old } = d; const s = old[1];
  d.hide(s); assert.equal(old.length, 3); assert.ok(!d.old.includes(s));
  d.hide(s); assert.equal(old.length, 3);
});
test('background work finishes once, and not for a session that moved on', async () => {
  const done = []; const d = create({ finished: s => done.push(s.title) }); const [s, koala, fox] = d.running;
  await d.finish(koala); await d.finish(fox); assert.deepEqual(done, []);
  await d.finish(s);
  assert.deepEqual([s.done, s.git.dirty, s.working, done], [5, 4, false, ['panda']]);
  assert.ok(!s.log.some(([k]) => k === 'busy'));
  await d.finish(s); assert.equal(done.length, 1);
});
test('an ended session gets no late reply', async () => {
  let go; const named = []; const d = create({ wait: () => new Promise(r => { go = r; }), named: a => named.push(a) });
  const s = d.running.find(s => s.ask); const answered = d.answer(s, 'SQLite'); d.end(s); go(); await answered;
  assert.equal(s.working, false);
  assert.deepEqual(named, []); assert.equal(d.old[0].title, 'koala'); assert.equal(s.log.at(-1)[0], 'me');
});
test('a second message while a reply is waiting: only the newer reply arrives', async () => {
  const d = create(); const s = d.launch('/x', 'Claude', 'Opus', 'medium');
  assert.deepEqual(await Promise.all([d.send(s, 'one'), d.send(s, 'two')]), [false, true]);
  assert.deepEqual(s.log.map(([k]) => k), ['say', 'me', 'me', 'say']); assert.equal(s.working, false);
});
test('a name given by hand while a reply is waiting stays', async () => {
  const named = []; const d = create({ named: a => named.push(a) }); const s = d.running.find(s => s.ask);
  const answered = d.answer(s, 'SQLite'); d.rename(s, 'Mine'); await answered;
  assert.equal(s.title, 'Mine'); assert.deepEqual(named, []);
});
test('search looks at names, agents, models, branches, summaries and messages', () => {
  const d = create(); const hits = q => S.found(d.list({ query: q }), Date.now()).flatMap(p => [...p.rows, ...p.past].map(() => p.name));
  assert.deepEqual(hits('postgres'), ['infra']); assert.equal(hits('').length, 8); assert.deepEqual(hits('zzz'), []);
  assert.deepEqual(hits('  PostGres '), ['infra']);
});
test('every animal is one the app really uses', () => {
  const real = [...read('../crates/agent/src/collect/names.rs').match(/ANIMALS[^=]*= \[([^\]]*)\]/)[1].matchAll(/"(\w+)"/g)].map(m => m[1]);
  assert.equal(real.length, 32);
  const used = [...read('../crates/relay/page/demo-state.js').matchAll(/title: '([a-z]+)'/g)];
  assert.equal(used.length, 3);
  for (const [, a] of used) assert.ok(real.includes(a), a);
  for (const a of cdashDemo.ANIMALS) assert.ok(real.includes(a), a);
});
test('efforts per agent', () => {
  const names = a => cdashDemo.effortsFor(a).map(e => e[1]);
  for (const a of ['Claude', 'Codex']) assert.deepEqual(names(a), ['Low', 'Medium', 'High', 'xHigh', 'Max']);
  assert.deepEqual(names('OpenCode'), ['Default', 'high']); assert.deepEqual(names('Terminal'), []);
  assert.deepEqual([['Claude', 'xhigh'], ['OpenCode', 'high'], ['OpenCode', ''], ['Terminal', '']].map(a => cdashDemo.effortLabel(...a) || null), ['xHigh', 'Variant: high', null, null]);
});

// The main screen is drawn by the dashboard's own code: a change there must not break the landing page.
const view = (d, more) => { const now = Date.now(), model = S.build(d.list(), now); return [model, { model, opened: new Set(d.old.map(s => s.id)), order: S.order([], model.live, { held: null }), now, earlier: S.earlierOf(d.list(), null), pick: () => '', ...more }]; };
test('the dashboard draws the demo: who needs you, what runs per project, and what is over', async () => {
  const d = create(), [model, v] = view(d);
  assert.deepEqual(model.needs.map(s => s.title), ['koala']);
  assert.deepEqual(model.live.map(p => [p.name, p.rows.map(r => r.state)]), [['storefront', ['working', 'finished']], ['mobile-app', ['needs']], ['api-gateway', ['working']]]);
  assert.deepEqual(model.quiet.map(p => p.name), ['docs-site', 'infra', 'data-pipeline']);
  const all = H.all(model, v), past = H.past(model, v, true).join('');
  for (const t of ['Needs you', 'Where should offline drafts be stored?', 'panda', 'Gift card refunds', 'fox']) assert.ok(all.includes(t), t);
  for (const s of d.old) assert.ok(past.includes(s.title) && past.includes(`data-resume="${s.id}"`), s.title);
  const s = d.launch('/x/blog', 'Codex', 'gpt-6.1-sol', 'high'), state = () => S.build(d.list(), Date.now()).live.find(p => p.name === 'blog').rows[0].state;
  assert.equal(state(), 'starting'); await null; await null; assert.equal(state(), 'seen');
  d.pin(s); d.end(s); assert.equal(S.earlierOf(d.list(), null).pinned.some(p => p.sid === s.id), true, 'a pinned session that ends lands among the pinned ones');
});
test('what a visitor types never becomes markup', async () => {
  const bad = '<img src=x onerror=alert(1)>"\'', d = create(), s = d.launch(`/x/${bad}`, 'Codex', 'gpt-6.1-sol', 'high');
  d.rename(s, bad); await d.send(s, bad); d.rename(d.running.at(-1), bad); d.rename(d.old[0], bad); d.old[0].summary = bad;
  const [model, v] = view(d), found = S.found(d.list({ query: '<img' }), Date.now());
  const html = [H.tabs(model, { tab: s.dir, order: v.order }), H.top(model, s.dir), H.all(model, v), H.project(model, s.dir, v), ...H.past(model, v, true), ...H.results(found, v)].join('');
  assert.ok(html.includes('&lt;img src=x'), 'the typed text is on the screen'); assert.ok(!/<img|"'/.test(html));
  assert.equal(read('../crates/relay/page/demo.js').match(/innerHTML|outerHTML|insertAdjacentHTML/g).length, 2, 'only put() and fill() write HTML, and only what home/html.js made');
  assert.ok(!/document\.write|\beval\(|new Function/.test(read('../crates/relay/page/demo.js')));
});

test('every class the demo draws with has a rule', () => {
  const js = read('../crates/relay/page/demo.js');
  const css = (read('../public/style.css') + read('../public/home/home.css') + read('../crates/relay/page/demo.css')).replace(/\/\*[\s\S]*?\*\//g, '');
  const used = new Set();
  const add = names => names.split(/[.\s]+/).filter(Boolean).forEach(n => used.add(n));
  // 'tag.a.b' and '.a' literals, as h() and its helpers take them; a `${…}` part is read by the next two.
  for (const [, , s] of js.matchAll(/(['`])([a-z0-9]*(?:\.[a-zA-Z][\w-]*)+)(?=\1|\.?\$\{)/g)) add(s.slice(s.indexOf('.')));
  for (const [, a, b] of js.matchAll(/\.\$\{[^}?]*\? '([\w-]+)' : '([\w-]+)'\}/g)) add(`${a} ${b}`);
  for (const [, s] of js.matchAll(/classList\.(?:add|toggle)\('([\w -]+)'/g)) add(s);
  for (const [, rest] of js.matchAll(/className = ([^;\n]*)/g)) for (const [, s] of rest.matchAll(/'([\w-]+)'/g)) add(s);
  for (const n of ['chat', 'chat-user', 'on', 'btn-primary', 'stop', 'bad', 'danger', 'as-phone']) assert.ok(used.has(n), `the scan misses .${n}`);
  // Markers with no look of their own, in the dashboard too: a sent message looks like .chat-user, a typed line like any other in .tty.
  const known = ['chat-sent', 'u', 'h-past'];
  const missing = [...used].filter(n => !known.includes(n) && !new RegExp(`\\.${n}(?![\\w-])`).test(css));
  assert.deepEqual(missing, [], `no rule for .${missing.join(', .')} in public/style.css, public/home/home.css or demo.css, which the landing page's demo is drawn with. Fix demo.js, then run scripts/check-landing.mjs`);
});
