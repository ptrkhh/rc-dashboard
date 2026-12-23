// The landing page's live demo: its sample data and rules, without any drawing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = f => readFileSync(new URL(f, import.meta.url), 'utf8');
await import('../crates/relay/page/demo-state.js');
const { cdashDemo } = globalThis;
const create = (o = {}) => cdashDemo.create({ wait: () => Promise.resolve(), changed() {}, named() {}, finished() {}, ...o });

test('answering the waiting question gives the koala its real name', async () => {
  const named = []; const d = create({ named: a => named.push(a) });
  const s = d.running.find(s => s.ask);
  assert.equal(s.title, 'mobile-app · koala'); assert.equal(s.agent, 'OpenCode');
  await d.answer(s, 'SQLite');
  assert.equal(s.ask, null); assert.equal(s.title, 'mobile-app · Save posts offline'); assert.deepEqual(named, ['koala']);
  assert.deepEqual(s.log.slice(-2), [['me', 'SQLite'], ['say', 'Got it: SQLite. This is a demo, so the work stops here.']]);
});
test('an animal stays until the third message, and a name given by hand always stays', async () => {
  const d = create(); const s = d.launch('/home/dev/projects/docs-site', 'Codex', 'gpt-6.1-sol', 'high');
  assert.equal(s.title, 'docs-site · penguin');
  await d.send(s, 'one'); await d.send(s, 'two'); assert.equal(s.title, 'docs-site · penguin');
  await d.send(s, 'three'); assert.equal(s.title, 'docs-site · Just trying out the demo');
  const p = d.running.find(s => s.title === 'storefront · panda'); d.rename(p, 'Mine');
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
  const d = create(); const t = dir => d.launch(dir, 'Claude', 'Opus', 'medium')?.title.split(' · ')[0];
  assert.equal(t(''), undefined); assert.equal(t('   '), undefined); assert.equal(t('/'), '/'); assert.equal(t('/home/dev/blog/'), 'blog');
});
test('ending a session makes it resumable, and resuming brings it back', () => {
  const d = create(); const s = d.running[0]; const [r, o] = [d.running.length, d.old.length];
  d.end(s); assert.deepEqual([d.running.length, d.old.length], [r - 1, o + 1]);
  d.resume(d.old.at(-1)); assert.deepEqual([d.running.length, d.old.length, d.running[0].title], [r, o, s.title]);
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
  assert.deepEqual([s.done, s.mark, s.working, done], [5, ' ●4', false, ['storefront · panda']]);
  assert.ok(!s.log.some(([k]) => k === 'busy'));
  await d.finish(s); assert.equal(done.length, 1);
});
test('an ended session gets no late reply', async () => {
  let go; const named = []; const d = create({ wait: () => new Promise(r => { go = r; }), named: a => named.push(a) });
  const s = d.running.find(s => s.ask); const answered = d.answer(s, 'SQLite'); d.end(s); go(); await answered;
  assert.equal(s.working, false);
  assert.deepEqual(named, []); assert.equal(d.old.at(-1).title, 'mobile-app · koala'); assert.equal(s.log.at(-1)[0], 'me');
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
  const d = create(); const hits = q => [...d.find(d.running, q), ...d.find(d.old, q)].map(s => s.project);
  assert.deepEqual(hits('postgres'), ['infra']); assert.equal(hits('').length, 7); assert.deepEqual(hits('zzz'), []);
  assert.deepEqual(hits('  PostGres '), ['infra']);
});
test('every animal is one the app really uses', () => {
  const real = [...read('../crates/agent/src/collect/names.rs').match(/ANIMALS[^=]*= \[([^\]]*)\]/)[1].matchAll(/"(\w+)"/g)].map(m => m[1]);
  assert.equal(real.length, 32);
  for (const f of ['../crates/relay/page/demo-state.js', '../scripts/screenshots.mjs'])
    for (const [, a] of read(f).matchAll(/ · ([a-z]+)'/g)) assert.ok(real.includes(a), `${f}: ${a}`);
  for (const a of cdashDemo.ANIMALS) assert.ok(real.includes(a), a);
});
test('efforts per agent', () => {
  const names = a => cdashDemo.effortsFor(a).map(e => e[1]);
  for (const a of ['Claude', 'Codex']) assert.deepEqual(names(a), ['Low', 'Medium', 'High', 'xHigh', 'Max']);
  assert.deepEqual(names('OpenCode'), ['Default', 'high']); assert.deepEqual(names('Terminal'), []);
  assert.deepEqual([['Claude', 'xhigh'], ['OpenCode', 'high'], ['OpenCode', ''], ['Terminal', '']].map(a => cdashDemo.effortLabel(...a) || null), ['xHigh', 'Variant: high', null, null]);
});

// The demo is drawn with the dashboard's stylesheet (/dash.css is public/style.css), so a change there can break it.
test('every class the demo draws with has a rule', () => {
  const js = read('../crates/relay/page/demo.js');
  const css = (read('../public/style.css') + read('../crates/relay/page/demo.css')).replace(/\/\*[\s\S]*?\*\//g, '');
  const used = new Set();
  const add = names => names.split(/[.\s]+/).filter(Boolean).forEach(n => used.add(n));
  // 'tag.a.b' and '.a' literals, as h() and its helpers take them; a `${…}` part is read by the next two.
  for (const [, , s] of js.matchAll(/(['`])([a-z0-9]*(?:\.[a-zA-Z][\w-]*)+)(?=\1|\.?\$\{)/g)) add(s.slice(s.indexOf('.')));
  for (const [, a, b] of js.matchAll(/\.\$\{[^}?]*\? '([\w-]+)' : '([\w-]+)'\}/g)) add(`${a} ${b}`);
  for (const [, s] of js.matchAll(/classList\.(?:add|toggle)\('([\w -]+)'/g)) add(s);
  for (const [, rest] of js.matchAll(/className = ([^;\n]*)/g)) for (const [, s] of rest.matchAll(/'([\w-]+)'/g)) add(s);
  for (const n of ['chat', 'chat-user', 'on', 'off', 'working', 'idle', 'primary', 'stop', 'bad', 'as-phone']) assert.ok(used.has(n), `the scan misses .${n}`);
  // Markers with no look of their own: a sent message looks like .chat-user, a typed line like any other in .tty,
  // and public/app.js writes .idle and .pinned with no rule too (only .working and the section differ).
  const known = ['chat-sent', 'u', 'idle', 'pinned'];
  const missing = [...used].filter(n => !known.includes(n) && !new RegExp(`\\.${n}(?![\\w-])`).test(css));
  assert.deepEqual(missing, [], `no rule for .${missing.join(', .')} in public/style.css or demo.css: the landing page's demo is drawn with the dashboard's stylesheet. Fix it there, then run scripts/check-landing.mjs`);
});
