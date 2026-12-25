import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
await import('../public/home/sessions.js');
// Noon on this machine's clock, so no test depends on its time zone.
const S = globalThis.cdashSessions, NOW = new Date(2026, 11, 24, 12).getTime(), min = n => NOW - n * 60000;
const run = (name, more) => ({ name, displayName: `[Claude] storefront · ${name}`, dir: '/w/storefront', uptimeSec: 60, working: false, chat: true, state: 'seen', since: min(60), ...more });
const past = (sid, minutes, more) => ({ sid, displayName: sid, dir: '/w/storefront', ts: min(minutes), prompts: [], ...more });
const build = (running, more) => S.build({ running, pinned: [], resumable: [], projects: [], remoteControl: true, ...more }, NOW);
const of = (list, key) => list.map(x => x[key]);

test('titles lose what the project already says', () => {
  const t = (displayName, more) => S.title({ displayName, dir: '/w/storefront', ...more });
  assert.equal(t('[Claude] storefront · Checkout v2'), 'Checkout v2');
  assert.equal(t('[Codex] api · storefront'), 'api · storefront');
  assert.equal(t('My own name'), 'My own name');
  assert.equal(t(undefined, { provider: 'terminal' }), 'Terminal');
  assert.equal(t(undefined), 'New session');
  assert.equal(t(undefined, { external: true, name: 'storefront-5f' }), 'storefront-5f', 'started elsewhere, so not new');
  assert.equal(t('[WIP] Checkout'), '[WIP] Checkout', 'a tag of the user\'s own');
  assert.equal(t('[Claude]'), '[Claude]', 'never empty');
  assert.equal(t('[Claude] storefront · '), 'storefront · ', 'never empty');
  assert.equal(t('[Claude] a · b · fox', { dir: '/w/a · b/' }), 'fox');
  assert.deepEqual([t('[Claude] ? · fox', { dir: null }), t('[Codex]  · fox', { dir: '' }), t('[Claude] / · fox', { dir: '/' })], ['fox', 'fox', 'fox'], 'no folder, and the root');
});
test('the tool of a past session', () => {
  const of = (sid, modelId) => S.tool({ sid, modelId });
  assert.deepEqual([of('ses_1'), of('ses_1', 'opencode:x/y'), of('1', 'opencode:x/y'), of('1', 'codex:gpt-6.1'), of('1', 'codex'), of('1', 'opus'), of('1'), S.tool({})],
    ['opencode', 'opencode', 'opencode', 'codex', 'codex', 'claude', 'claude', 'claude']);
});
test('projects that share a name show their parent', () => {
  const n = S.names(['/a/work/api', '/a/old/api', '/a/docs-site', '/', '']);
  assert.deepEqual([...n.values()], ['work/api', 'old/api', 'docs-site', '/', 'Other']);
  assert.deepEqual([...S.names(['/x/work/api', '/y/work/api']).values()], ['/x/work/api', '/y/work/api'], 'the parent does not tell them apart: whole paths');
  assert.deepEqual([...S.names(['/x/work/api', '/y/work/api', '/a/old/api', '/api']).values()], ['/x/work/api', '/y/work/api', 'old/api', '/api']);
  assert.deepEqual([...S.names(['', '/w/Other', '/w/api', '/w/api', '/w/infra/']).values()], ['Other', 'w/Other', 'api', 'infra'], 'a folder called Other; one folder listed twice');
});
test('times', () => {
  assert.deepEqual([min(0), min(-3), min(4), min(180), min(2 * 1440), min(9 * 1440)].map(t => S.ago(t, NOW)), ['now', 'now', '4m', '3h', '2d', '9d']);
  assert.equal(S.when(min(4) / 1000, NOW), '4m', 'seconds, as older histories have them');
  assert.deepEqual([0, undefined, null].map(t => S.ago(t, NOW)), ['', '', ''], 'unknown');
});
test('how long something has run, in its two largest units', () => {
  assert.deepEqual([0, 40 / 60, 12, 60, 130, 1439, 1440, 4 * 1440 + 190].map(m => S.lasted(m * 60000)), ['1m', '1m', '12m', '1h', '2h 10m', '23h 59m', '1d', '4d 3h']);
});
test('past sessions go by the calendar day', () => {
  const at = (...d) => new Date(...d).getTime(), when = (...d) => S.when(at(...d), NOW);
  assert.deepEqual([when(2026, 11, 24, 0, 1), when(2026, 11, 23, 23, 59), when(2026, 11, 23), when(2026, 11, 22, 23, 59)], ['11h', 'Yesterday', 'Yesterday', 'Tue']);
  assert.deepEqual([when(2026, 11, 18), when(2026, 11, 17, 23, 59), when(2026, 11, 14), when(2025, 11, 31)], ['Fri', '17 Dec', '14 Dec', '31 Dec 2025']);
  assert.equal(S.when(at(2026, 11, 23, 23, 58), at(2026, 11, 24, 0, 5)), 'Yesterday');
  assert.equal(S.when(at(2026, 11, 25, 0, 2), at(2026, 11, 24, 23, 59)), 'now', 'this clock is behind the agent\'s');
  assert.equal(S.when(at(2026, 2, 29, 0, 30), at(2026, 2, 30, 0, 30)), 'Yesterday', 'a day of 23 hours in much of Europe');
});
test('newest on the left, the open one keeps its place, and nothing moves under the pointer', () => {
  const P = (...d) => d.map(dir => ({ dir }));
  assert.deepEqual(S.order(['a', 'b', 'c'], P('c', 'a', 'b'), {}), ['c', 'a', 'b']);
  assert.deepEqual(S.order(['a', 'b', 'c'], P('c', 'a', 'b'), { held: 'b' }), ['c', 'b', 'a']);
  assert.deepEqual(S.order(['a', 'b', 'c'], P('d', 'c', 'a'), { frozen: true }), ['a', 'c', 'd']);
  assert.deepEqual(S.order(['a', '', 'c'], P('c', 'a', ''), { held: '' }), ['c', '', 'a'], 'Other can be the open one');
  assert.deepEqual(S.order(['a', 'b'], P('c', 'a'), { held: 'b' }), ['c', 'a'], 'the open one is gone');
  assert.deepEqual(S.order(['a'], P('c', 'b', 'a'), { held: 'b' }), ['c', 'b', 'a'], 'the open one is new');
  assert.deepEqual(S.order(['a', 'b', 'c'], P('c'), { held: 'c' }), ['c'], 'fewer than before');
  assert.deepEqual(S.order(['a', 'b', 'c'], P('d', 'c', 'b', 'a'), { held: 'b', frozen: true }), ['a', 'b', 'c', 'd'], 'under the pointer all of them wait');
});
test('the pointers count waiting sessions out of sight and name the nearest', () => {
  const dots = [{ dir: 'a', count: 1, left: -80, right: -70 }, { dir: 'b', count: 2, left: -20, right: -10 }, { dir: 'c', count: 1, left: 100, right: 110 }, { dir: 'd', count: 3, left: 400, right: 410 }];
  assert.deepEqual(S.edges(dots, { left: 0, right: 300 }), { left: { count: 3, dir: 'b' }, right: { count: 3, dir: 'd' } });
  assert.deepEqual(S.edges(dots, { left: -100, right: 50 }), { left: null, right: { count: 4, dir: 'c' } });
  assert.deepEqual(S.edges([], { left: 0, right: 300 }), { left: null, right: null });
  const at = (dir, left) => ({ dir, count: 1, left, right: left + 10 });
  assert.deepEqual(S.edges([at('a', -5), at('b', 295)], { left: 0, right: 300 }), { left: null, right: null }, 'partly visible');
  assert.deepEqual(S.edges([at('a', -10), at('b', 0), at('c', 290), at('d', 300)], { left: 0, right: 300 }), { left: { count: 1, dir: 'a' }, right: { count: 1, dir: 'd' } }, 'on the borders');
});
test('an older agent has no states to need you with', () => {
  const older = more => run('x', { state: undefined, since: undefined, uptimeSec: 7200, ...more });
  const data = {
    running: [older({ working: true }), older({ provider: 'terminal', dir: '/w/infra' })],
    pinned: [past('p', 5000, { dir: '/w/docs-site' }), past('q', 100)],
    resumable: [past('r', 3000, { dir: '/w/api-gateway' }), past('s', 4000, { dir: '/w/docs-site' }), past('t', 6000, { dir: null, ts: min(6000) / 1000 })],
  };
  const m = S.build(data, NOW);
  assert.deepEqual([m.old, m.rc, m.needs, of(m.rows, 'state'), of(m.rows, 'since')], [true, true, [], ['working', 'terminal'], [min(120), min(120)]]);
  assert.equal(S.build({ ...data, running: [older()] }, NOW).rows[0].state, 'seen');
  assert.equal(build([older({ since: 0 })]).rows[0].since, min(120), 'no start time in its file');
  assert.deepEqual(m.quiet, [{ dir: '/w/api-gateway', name: 'api-gateway', at: min(3000) }, { dir: '/w/docs-site', name: 'docs-site', at: min(4000) }, { dir: '', name: 'Other', at: min(6000) }]);
  assert.deepEqual(S.build({ running: [], resumable: [] }, NOW).quiet, [], 'before there were pins');
});
test('an older agent fills Earlier from its usual lists', () => {
  const data = { pinned: [past('p', 9), past('q', 8, { dir: '/w/infra' })], resumable: [past('r', 7), past('s', 6, { dir: null })] };
  const sids = dir => { const e = S.earlierOf(data, dir); return [of(e.pinned, 'sid'), of(e.sessions, 'sid'), e.more]; };
  assert.deepEqual(sids(null), [['p', 'q'], ['r', 's'], false]);
  assert.deepEqual(sids('/w/storefront'), [['p'], ['r'], false]);
  assert.deepEqual(sids(''), [[], ['s'], false], 'without a folder');
  assert.deepEqual(S.earlierOf({ resumable: [] }, null), { pinned: [], sessions: [], more: false });
});
test('a session keeps what the agent said and gains its title, state, time and what a tap opens', () => {
  const s = run('Checkout v2', { state: 'needs', need: 'plan', needText: 'Ready?', background: true, rcLink: 'https://claude.ai/code/x' });
  const m = build([s], { remoteControl: false });
  assert.deepEqual(m.rows, [{ ...s, title: 'Checkout v2', opens: 'chat' }]);
  assert.deepEqual([m.old, m.rc], [false, false]);
  const opens = more => build([run('x', { chat: undefined, ...more })]).rows[0].opens;
  assert.deepEqual([opens({ external: true }), opens({ provider: 'codex' }), opens({ provider: 'codex', nativeTerminal: false, chat: true })], ['claude', 'claude', 'claude']);
  assert.deepEqual([opens({ chat: true }), opens({ provider: 'codex', nativeTerminal: true, chat: true })], ['chat', 'chat']);
  assert.deepEqual([opens({ provider: 'terminal' }), opens({ provider: 'codex', nativeTerminal: true }), opens({ provider: 'opencode' })], ['term', 'term', 'term']);
});
test('a project stands where something last happened, whatever is pinned or waits', () => {
  const running = [
    run('a1', { since: min(50) }), run('a2', { since: min(9), browser: true }), run('a3', { since: min(30), pinned: true, browser: true }), run('a4', { since: min(40), state: 'needs' }),
    run('b1', { dir: '/w/api-gateway', since: min(5) }), run('b2', { dir: '/w/api-gateway', since: min(20), state: 'needs' }),
    run('sh', { dir: '/w/infra', provider: 'terminal', state: undefined, since: min(7) }),
  ];
  const projects = [{ dir: '/w/api-gateway', ts: min(5) }, { dir: '/w/docs-site', ts: min(8) }, { dir: '/w/storefront', ts: min(9) }, { dir: '', ts: min(3000) }];
  const m = build(running, { projects });
  assert.deepEqual(m.live.map(p => [p.dir, p.name, p.at, of(p.rows, 'name')]), [
    ['/w/api-gateway', 'api-gateway', min(5), ['b2', 'b1']],
    ['/w/infra', 'infra', min(7), ['sh']],
    ['/w/storefront', 'storefront', min(9), ['a4', 'a3', 'a2', 'a1']],
  ]);
  assert.deepEqual(of(m.needs, 'name'), ['b2', 'a4'], 'newest first');
  assert.deepEqual(m.quiet, [{ dir: '/w/docs-site', name: 'docs-site', at: min(8) }, { dir: '', name: 'Other', at: min(3000) }], 'a running project is not quiet too');
  assert.ok(['a2', 'a3'].includes(m.live[2].web), 'one browser for the two');
  assert.deepEqual([m.live[0].web, m.live[1].web], [null, null]);
  const plain = build(running.map(s => ({ ...s, pinned: false })), { projects });
  assert.deepEqual([of(plain.needs, 'name'), of(plain.live, 'dir')], [of(m.needs, 'name'), of(m.live, 'dir')], 'a pin moves a session only within its project');
});
test('a session that starts stands with those that need the user, newest first, and is not one of them', () => {
  const m = build([run('pin', { pinned: true }), run('q', { since: min(3), state: 'needs' }), run('new', { since: NOW, state: 'starting' }), run('late', { since: NOW + 1, state: 'needs' }), run('a', { since: min(1) })]);
  assert.deepEqual([of(m.live[0].rows, 'name'), of(m.needs, 'name')], [['late', 'new', 'q', 'pin', 'a'], ['late', 'q']]);
});
test('a running and a quiet project that share a name both show their parent', () => {
  const m = build([run('x', { dir: '/w/work/api' })], { projects: [{ dir: '/w/work/api', ts: min(1) }, { dir: '/w/old/api', ts: min(2) }] });
  assert.deepEqual([m.live[0].name, m.quiet[0].name], ['work/api', 'old/api']);
});
test('a session whose time nobody knows stands last, not first', () => {
  const lost = more => run('lost', { external: true, since: 0, uptimeSec: 0, ...more });
  const m = build([lost({ dir: '/w/infra' }), lost(), run('a', { since: min(9000) }), run('b', { dir: '/w/api-gateway', since: min(9999) })]);
  assert.deepEqual(m.rows.map(r => [r.name, r.since]), [['a', min(9000)], ['b', min(9999)], ['lost', 0], ['lost', 0]]);
  assert.deepEqual(m.live.map(p => [p.name, p.at, of(p.rows, 'name')]), [['storefront', min(9000), ['a', 'lost']], ['api-gateway', min(9999), ['b']], ['infra', 0, ['lost']]]);
  assert.equal(build([lost({ since: undefined, uptimeSec: undefined })]).rows[0].since, 0, 'neither field was sent');
});
test('a long text is cut to its last question', () => {
  const long = 'I moved the draft store into its own file and changed two of the three callers. Should I keep v1.2? ', last = 'Should I add it to the third as well?';
  assert.equal(S.needLine(long + last), last);
  assert.equal(S.needLine(`${long}\n\n**${last}**\n- yes, all three of them\n- no`), `**${last}**`);
  assert.equal(S.needLine(long + 'Or go to v1.3?'), 'Or go to v1.3?', 'a version is no end of a sentence');
  const plain = 'The API answered 529 three times in a row, so this turn was given up. "Overloaded?" is all that the log says about it.';
  assert.equal(S.needLine(plain), plain);
  assert.equal(S.needLine('Done. Merge it?'), 'Done. Merge it?', 'short enough');
  const bold = '**Should I merge it now?**', first = 'Is the first name fine? I changed the rest of them as you asked.\n';
  for (const q of [bold, '(Should I merge it now?)', '_Should I merge it now?_']) assert.equal(S.needLine(`${first}${q}\nYes merges it at once, No waits for you.`), q);
  assert.equal(S.needLine('He movido el almacén a su propio archivo y he cambiado dos de los tres. ¿Lo añado también al tercero?'), '¿Lo añado también al tercero?');
  assert.equal(S.needLine('Ist der erste Name gut? Der Dialog sagt jetzt „Weiter?“ statt „Fertig“, wie besprochen. Soll ich ihn auch auf dem Handy ändern?'), 'Soll ich ihn auch auf dem Handy ändern?');
});
test('a question is never cut in half', () => {
  const before = 'I looked at the callers and wrote down what each one needs. ';
  for (const q of [
    'Which cache should I build for the search page, e.g. an LRU map or a plain object with a size limit of 500?',
    'Which cache should I put in front of the search page, e.g. Redis or Memcached, and how large may it get?',
    'Should I keep both files, sessions.js vs. store.js, now that both exist side by side?',
    'Should I move the counters from SQLite to another database, i.e. MySQL vs. Postgres, before the release?',
    'Should I change the dialog text from "This cannot be undone. Continue?" to something friendlier and shorter for phones?',
    'Should I change the dialog text from “This cannot be undone. Continue?” to something friendlier and shorter for phones?',
    'Should I change the dialog text from "This cannot be undone.\nContinue?" to something friendlier and shorter?',
    'Should I replace `echo "Sure? Y"; read a` in the install script with a prompt that also works without a terminal?',
    'Should I keep the note (It is out of date. Is it still read?) at the top of the page, or move it to the end?',
    'Should the search page keep its results in memory between two visits,\nor should it ask the agent again?',
    'Should the search page keep its results in memory (all of them)\nor should it ask the agent again on each visit?',
    'Which of the two should I put in front of the search page, now that it is this slow:\n\nRedis or Memcached?',
    'Should I ask Dr. Smith about the old numbers first, or go on with the ones that are in the sheet today?',
    'Is it fine to follow https://example.com/why? for the names, or do you want to keep the ones we have today?',
  ]) {
    assert.equal(S.needLine(q), q);
    assert.equal(S.needLine(before + q), q);
  }
});
test('a text that may ask something else comes back whole', () => {
  for (const text of [
    'Rename the text "This cannot be undone. Continue? It is final." to something shorter, as the review of the dialog asked for.',
    'See https://example.com/why? for the reasons. The agent stopped because the account has no credit left for this month.',
    'Is the first name fine? I changed the rest as you asked for. Should I merge it? 3 tests still fail on the older version.',
    'The dialog now says "This cannot be undone. Continue?" and the text was cut here, "so the last quote is open. Go on?',
    'Is the first name fine? I changed the rest. It now works on the 5" screen, and the old tablet is off the list. Should I also support it on phones?',
    'Is the first name fine? I changed the rest. The stray ` in the script is gone, and it runs on both machines. Should I also run it on the third?',
    'Is the first name fine? I changed the rest of them as you asked, and the dialog has a new text: "Should we go on with this?"',
    'Is the first name fine? I changed the rest of them as you asked. これで進めてよいですか？ The tests pass on both of the machines.',
    "Rename the text 'This can't be undone. Continue? It is final.' to something shorter, as the review of the dialog asked for.",
    'Which of these should I do first, now that the store has moved to its own file and the tests pass:\n- Rename it\n- Delete the old one?',
    'Which of these should I do first, now that the store has moved to its own file and the tests pass:\n1. Rename it\n2. Delete the old one?',
  ]) assert.equal(S.needLine(text), text);
});
test('a long text is cut in no time', () => {
  const start = performance.now();
  for (const part of ['a', 'word ', 'A. ', 'a? ', '. ', '?', '.*', '(', '(a ', '"', '“', '„', " '", '`', ' ', '\n', 'a \n', 'a\nb']) {
    const text = 'A' + part.repeat(20000 / part.length);
    S.needLine(text);
    S.needLine(text + 'x');
  }
  assert.ok(performance.now() - start < 2000);
});
test('branches', () => {
  assert.deepEqual([{ branch: 'main' }, { branch: 'master', dirty: 0, ahead: 0, behind: 0 }, null, { branch: '' }].map(S.branch), ['', '', '', '']);
  assert.equal(S.branch({ branch: 'main', dirty: 2 }), 'main, 2 changed');
  assert.equal(S.branch({ branch: 'fix/x', ahead: 1, behind: 2 }), 'fix/x, 1 ahead, 2 behind');
  assert.equal(S.branch({ branch: 'fix/x' }), 'fix/x');
});

const span = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => past('s' + (from + i), from + i));
const sids = e => of(e.sessions, 'sid');
test('a refreshed first page keeps the pages after it and drops what runs now', () => {
  const old = { pinned: [], sessions: span(1, 40), more: false }, page = { pinned: [past('p', 99), past('r', 98)], sessions: span(0, 19), more: true };
  const e = S.mergeEarlier(old, page, new Set(['s3', 'r']));
  assert.deepEqual(sids(e), of(span(0, 40), 'sid').filter(s => s !== 's3'));
  assert.deepEqual([of(e.pinned, 'sid'), e.more], [['p'], false], 'whether there is more is what the last page said');
  assert.deepEqual(S.mergeEarlier(null, page, []), { pinned: page.pinned, sessions: page.sessions, more: true }, 'nothing loaded before');
});
test('a session that moved, was pinned, hidden or deleted leaves its old place', () => {
  const old = { pinned: [], sessions: span(1, 40), more: true };
  const moved = [past('s30', 0), ...span(1, 19)], e = S.mergeEarlier(old, { pinned: [past('s25', 25)], sessions: moved, more: true }, []);
  assert.deepEqual(sids(e), ['s30', ...of(span(1, 40), 'sid').filter(s => s !== 's30' && s !== 's25')]);
  const hidden = S.mergeEarlier(old, { pinned: [], sessions: span(1, 21).filter(s => s.sid !== 's5'), more: true }, []);
  assert.deepEqual(sids(hidden), of(span(1, 40), 'sid').filter(s => s !== 's5'));
  assert.equal(hidden.more, true);
});
test('later pages go when the first one is all there is, or no longer reaches them', () => {
  const old = { pinned: [], sessions: span(30, 60), more: true };
  assert.deepEqual(S.mergeEarlier(old, { pinned: [], sessions: span(30, 35), more: false }, []), { pinned: [], sessions: span(30, 35), more: false });
  const away = S.mergeEarlier(old, { pinned: [], sessions: span(1, 20), more: true }, []);
  assert.deepEqual([sids(away), away.more], [of(span(1, 20), 'sid'), true], 'what lies between them was never loaded');
});
test('a page from further down takes the place of what stood there, and the next one is added', () => {
  const old = { pinned: [past('p', 99)], sessions: span(0, 59), more: true };
  const again = S.mergeEarlier(old, { pinned: [], sessions: [...span(20, 24), past('new', 24.5), ...span(26, 38)], more: true }, ['s22'], min(19));
  assert.deepEqual(sids(again), [...of(span(0, 59), 'sid').slice(0, 22), 's23', 's24', 'new', ...of(span(26, 59), 'sid')], 's25 was deleted elsewhere, s22 runs');
  assert.deepEqual([of(again.pinned, 'sid'), again.more], [['p'], true], 'pins come with the first page alone');
  const next = S.mergeEarlier(old, { pinned: [], sessions: span(60, 64), more: false }, ['s3'], min(59));
  assert.deepEqual([sids(next), of(next.pinned, 'sid'), next.more], [of(span(0, 64), 'sid').filter(sid => sid !== 's3'), ['p'], false], 's3 runs by now');
});
test('pinned, a session stands with the pins; unpinned, where its time puts it, or on the page that is still to come', () => {
  const old = { pinned: [past('p', 7.5), past('q', 99)], sessions: span(1, 20), more: true };
  const lists = e => [of(e.pinned, 'sid'), sids(e)], all = of(span(1, 20), 'sid');
  assert.deepEqual(lists(S.pin(old, 's9', true)), [['p', 's9', 'q'], all.filter(s => s !== 's9')]);
  assert.deepEqual(lists(S.pin(old, 'p', false)), [['q'], [...all.slice(0, 7), 'p', ...all.slice(7)]]);
  assert.deepEqual(lists(S.pin(old, 'q', false)), [['p'], all]);
  assert.deepEqual(lists(S.pin({ ...old, more: false }, 'q', false)), [['p'], [...all, 'q']]);
  assert.equal(S.pin(old, 'elsewhere', true), old);
});
// What the agent answers to a search: all that runs and is pinned, and of the rest what matches.
const found = data => S.found({ projects: [], pinned: [], resumable: [], ...data }, NOW);
const hit = { matched: true }, at = (project, more) => ({ dir: `/w/${project}`, ...more });
test('what a search found stands by project: those with a running match in the order of All, then by the newest past match', () => {
  const groups = found({
    running: [run('new', at('infra', { since: min(1) })), run('b', at('storefront', { since: min(5) })), run('a', at('storefront', { since: min(50), ...hit })),
      run('c', at('api', { since: min(9), ...hit })), run('w', at('api', { since: min(99), state: 'needs', ...hit }))],
    pinned: [past('p', 9000, at('storefront', hit)), past('q', 10, at('docs')), past('r', 50, at('old', hit))],
    resumable: [past('s1', 90, at('infra', hit)), past('s2', 100, at('docs', hit)), past('s3', 200, at('storefront', hit)), past('s4', 300, at('infra', hit)), past('s5', 400, { dir: null, ...hit })],
  });
  assert.deepEqual(groups.map(g => [g.name, of(g.rows, 'name'), of(g.past, 'sid')]), [
    ['storefront', ['a'], ['p', 's3']], ['api', ['w', 'c'], []],
    ['old', [], ['r']], ['infra', [], ['s1', 's4']], ['docs', [], ['s2']], ['Other', [], ['s5']],
  ], 'pinned ones first, and none that does not match');
  assert.deepEqual(groups[0].past.map(s => Boolean(s.pinned)), [true, false]);
  assert.deepEqual([groups[1].dir, groups[1].rows[1].opens, groups.at(-1).dir], ['/w/api', 'chat', '']);
  assert.deepEqual(found({ running: [run('a')], pinned: [past('q', 10)] }), []);
});
test('a found project has the name of its tab, and its browser', () => {
  const data = { running: [run('a', { dir: '/w/work/api', browser: true })], resumable: [past('s', 90, { dir: '/w/old/api', ...hit })] };
  const projects = ['/w/work/api', '/w/old/api'].map(dir => ({ dir, ts: min(9) }));
  assert.deepEqual(of(found({ ...data, projects }), 'name'), ['old/api'], 'the other one has no match');
  assert.deepEqual(of(found({ ...data, projects: undefined, pinned: undefined }), 'name'), ['old/api'], 'an older agent lists no projects');
  assert.deepEqual(of(found({ running: [], resumable: ['/w/work/api', '/w/old/api'].map((dir, i) => past(`s${i}`, i, { dir, ...hit })) }), 'name'), ['work/api', 'old/api'], 'nor does it list these two');
  data.running[0].matched = true;
  assert.deepEqual(found({ ...data, projects }).map(g => [g.name, g.web]), [['work/api', 'a'], ['old/api', undefined]]);
});
test('the page loads the rules before app.js', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8'), at = f => html.indexOf(`<script src="${f}"></script>`);
  assert.ok(at('home/sessions.js') > 0 && at('home/sessions.js') < at('app.js'));
});
