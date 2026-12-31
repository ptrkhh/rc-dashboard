import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
await import('../public/home/sessions.js');
await import('../public/home/html.js');
// Noon on this machine's clock, so no test depends on its time zone.
const H = globalThis.cdashHtml, NOW = new Date(2026, 11, 24, 12).getTime(), min = n => NOW - n * 60000;
const run = (name, more) => ({ name, displayName: `[Claude] storefront · ${name}`, dir: '/w/storefront', chat: true, state: 'seen', since: min(60), rcLink: `https://claude.ai/code/${name}`, ...more });
const ask = (name, minutes, more) => run(name, { state: 'needs', need: 'reply', needText: `Merge ${name}?`, since: min(minutes), ...more });
const past = (sid, minutes, more) => ({ sid, displayName: `[Claude] storefront · ${sid}`, dir: '/w/storefront', ts: min(minutes), prompts: [], summary: `About ${sid}.`, ...more });
const build = (running, more) => globalThis.cdashSessions.build({ running, pinned: [], resumable: [], projects: [], remoteControl: true, ...more }, NOW);
const view = more => ({ chat: null, opened: new Set(), order: [], moreNeeds: false, allQuiet: false, earlier: null, pick: s => `<div class="pick">${H.esc(s.sid)} menus</div>`, now: NOW, ...more });
// The parts in the order in which home.js puts them on the page.
const older = (model, v, named) => H.past(model, v, named).join('') + (v.earlier?.more ? H.more('past', 'Show more') : '');
const all = (model, more) => H.all(model, view(more)) + older(model, view(more), true);
const page = (model, more, dir = '/w/storefront') => (model ? H.top(model, dir) : '') + H.project(model, dir, view(more)) + older(model, view(more), false);
const tabs = (model, tab = null, order = []) => H.tabs(model, { tab, order });
const results = (data, more) => {
  const all = { pinned: [], resumable: [], projects: [], remoteControl: true, running: [], ...data };
  return H.results(globalThis.cdashSessions.found(all, NOW), view({ model: globalThis.cdashSessions.build(all, NOW), more: false, ...more }));
};

const count = (html, part) => html.split(part).length - 1;
// The button or link with this attribute, and what it says: a mark or an icon by its label, in square brackets.
const el = (html, attr) => html.match(new RegExp(`<(button|a)\\b[^>]* ${attr.replace(/[/\\.?*+()[\]]/g, '\\$&')}[ >].*?</\\1>`, 's'))?.[0];
const says = html => html?.replace(/<(\w+)[^>]*role="img" aria-label="([^"]*)"[^>]*>.*?<\/\1>/gs, '[$2]').replace(/<[^>]*>/g, ' ').replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
const keys = html => [...html.matchAll(/ data-key="([^"]*)"/g)].map(m => m[1]);
const order = (html, ...parts) => { const at = parts.map(p => html.indexOf(p)); assert.ok(at.every((n, i) => n >= 0 && (!i || n > at[i - 1])), `${parts} at ${at}`); };

test('each state has a mark with its name', () => {
  for (const [state, name] of [['working', 'Working'], ['finished', 'Finished'], ['seen', 'Seen'], ['paused', 'Seen']])  // the last one of a newer agent
    assert.equal(says(el(all(build([run('a', { state })])), 'data-chat="a"')), `[${name}] a 1h`);
  assert.equal(says(el(all(build([run('t', { provider: 'terminal', displayName: 'Terminal', chat: false })])), 'data-term="t"')), '[Terminal] Terminal 1h');
});
test('a run of a schedule has a clock, as a row and as a card, and another session has none', () => {
  const m = build([run('a', { schedule: '0a1b2c3d' }), run('p', { schedule: '0a1b2c3d', pinned: true }), ask('q', 4, { schedule: '0a1b2c3d' }), run('b')]), html = all(m);
  assert.deepEqual(['a', 'p', 'b'].map(name => says(el(html, `data-chat="${name}"`))), ['[Seen] a [Scheduled] 1h', '[Seen] p [Pinned] [Scheduled] 1h', '[Seen] b 1h']);
  assert.equal(says(el(html, 'data-chat="q"')), '[Needs you] storefront [Scheduled] 4m Merge q?');
});
test('who needs the user stands on All once, and its tab has a dot', () => {
  const m = build([ask('a', 4), run('b', { state: 'working' }), run('c', { dir: '/w/api-gateway' })]), html = all(m);
  assert.equal(count(html, 'data-chat="a"'), 1);
  order(html, 'Needs you', 'data-chat="a"', 'data-project="/w/storefront"', 'data-chat="b"');
  assert.equal(says(el(tabs(m), 'data-project="/w/storefront"')), 'storefront [Needs you]');
  assert.equal(says(el(tabs(m), 'data-project="/w/api-gateway"')), 'api-gateway');
});
test('a card says the project, the time and what is asked', () => {
  const m = build([ask('a', 4), ask('p', 5, { dir: '/w/infra', need: 'plan', needText: 'The plan is ready for you to approve.' })]), html = all(m, { chat: 'a' });
  assert.equal(says(el(html, 'data-chat="a"')), '[Needs you] storefront 4m Merge a?');
  assert.equal(says(el(html, 'data-chat="p"')), '[Needs you] infra 5m storefront · p The plan is ready for you to approve.');
  assert.match(el(html, 'data-chat="a"'), / aria-current="true"/);
  assert.doesNotMatch(el(html, 'data-chat="p"'), /aria-current/);
});
test('a card names the session when the text does not tell which one it is', () => {
  const card = (need, ...others) => says(el(all(build([ask('a', 4, { need, needText: 'Text.' }), ...others])), 'data-chat="a"'));
  for (const need of ['terminal', 'plan', 'error']) assert.equal(card(need), '[Needs you] storefront 4m a Text.');
  for (const need of ['question', 'reply']) {
    assert.equal(card(need, run('b'), ask('c', 5, { dir: '/w/infra' })), '[Needs you] storefront 4m Text.');
    assert.equal(card(need, ask('b', 5)), '[Needs you] storefront 4m a Text.', 'two wait in this project');
  }
});
test('a long text on a card is cut to its question, and a missing one leaves nothing', () => {
  const long = 'I moved the draft store into its own file and changed two of the three callers, with a test for each of them. ';
  assert.equal(says(el(all(build([ask('a', 4, { needText: long + 'Should I do the third?' })])), 'data-chat="a"')), '[Needs you] storefront 4m Should I do the third?');
  assert.equal(says(el(all(build([ask('a', 4, { needText: undefined })])), 'data-chat="a"')), '[Needs you] storefront 4m');
});
test('many cards are short, and from seven on the oldest fold away', () => {
  const waiting = n => build(Array.from({ length: n }, (_, i) => ask('s' + (i + 1), i + 1, { dir: '/w/p' + (i + 1), displayName: 'Title ' + (i + 1), need: i ? 'reply' : 'error' })));
  const cards = html => count(html, '[Needs you]'), more = html => says(el(html, 'data-more="needs"'));
  assert.equal(says(el(all(waiting(4)), 'data-chat="s1"')), '[Needs you] p1 1m Title 1 Merge s1?');
  const five = all(waiting(5));
  assert.equal(says(el(five, 'data-chat="s1"')), '[Needs you] p1 1m Title 1', 'the title or the question, not both');
  assert.equal(says(el(five, 'data-chat="s2"')), '[Needs you] p2 2m Merge s2?');
  assert.deepEqual([all(waiting(4)), five].map(html => html.includes('class="h-cols short"')), [false, true]);
  assert.deepEqual([cards(says(all(waiting(6)))), more(all(waiting(6)))], [6, undefined]);
  const seven = all(waiting(7));
  assert.deepEqual([cards(says(seven)), more(seven), seven.includes('data-chat="s7"')], [6, '1 more', false]);
  const open = all(waiting(7), { moreNeeds: true });
  assert.deepEqual([cards(says(open)), more(open)], [7, 'Show fewer']);
  assert.deepEqual([seven, open].map(html => / aria-expanded="([a-z]+)"/.exec(el(html, 'data-more="needs"'))[1]), ['false', 'true']);
});
test('"Nothing needs you." waits for the first answer', () => {
  assert.match(says(all(build([run('a')]))), /^Nothing needs you\./);
  assert.deepEqual([all(null), page(null), tabs(null)], ['', '', '']);
});
test('All has every project with a session that does not wait', () => {
  const m = build([run('a', { state: 'finished', since: min(1) }), run('b'), ask('w', 2, { dir: '/w/infra' }), run('c', { dir: '/w/api-gateway', since: min(9) })]);
  const html = all(m, { chat: 'b', order: ['/w/api-gateway', '/w/infra', '/w/storefront'] });
  order(html, 'data-project="/w/api-gateway"', 'data-chat="c"', 'data-project="/w/storefront"', 'data-chat="a"', 'data-chat="b"');
  assert.ok(!html.includes('data-project="/w/infra"'), 'all of its sessions wait');
  assert.match(el(html, 'data-chat="b"'), / aria-current="true"/);
  assert.equal(count(html, 'aria-current'), 1);
  order(all(m, { order: ['/w/storefront'] }), 'data-project="/w/storefront"', 'data-project="/w/api-gateway"');
});
test('Open in Claude stands beside the row, faint while the link is made', () => {
  const html = all(build([run('a'), ask('n', 1), run('w', { rcLink: undefined })]));
  for (const name of ['a', 'n']) {
    const link = el(html, `data-claude="${name}"`);
    assert.match(link, new RegExp(`^<a [^>]*href="https://claude.ai/code/${name}" target="_blank" rel="noopener" aria-label="Open ${name} in Claude" title="Open in Claude"`));
    assert.match(html, new RegExp(`data-chat="${name}"[^>]*>(?:(?!</button>).)*</button><a [^>]*data-claude="${name}"`), 'neighbours');
  }
  assert.equal(count(html, '<a '), 2);
  assert.match(html, /<span class="h-claude wait" role="img" aria-label="Waiting for link…" title="Waiting for link…"/);
});
test('no Claude icon where no link will come', () => {
  const none = (row, more) => { const html = all(build([run('a', { rcLink: undefined, ...row })], more)); assert.ok(!html.includes('in Claude') && !html.includes('Waiting for link'), JSON.stringify([row, more])); };
  none({ rcUnavailable: true });
  none({ provider: 'terminal' });
  none({ external: true });
  none({}, { remoteControl: false });
  none({ rcLink: 'https://claude.ai/code/a' }, { remoteControl: false });
});
test('a session started elsewhere opens its claude.ai link', () => {
  const html = all(build([run('e', { external: true, chat: false })]));
  assert.equal(says(html.match(/<button[^>]* data-claude="e".*?<\/button>/s)[0]), '[Seen] e 1h');
  assert.equal(count(html, '<a '), 1);
});
test('with Remote Control off a session that only claude.ai can open keeps its link, unseen', () => {
  for (const row of [{ external: true, chat: false }, { provider: 'codex', nativeTerminal: false }]) {
    const link = el(all(build([run('e', row)], { remoteControl: false })), 'href="https://claude.ai/code/e"');
    assert.match(link, /^<a hidden data-claude="e"/);
    assert.ok(!link.includes('h-claude'), 'no icon, and no room for one');
  }
});
test('no session at all: how to start one', () => {
  const nothing = { pinned: [], resumable: [], projects: [] };
  for (const more of [nothing, { ...nothing, projects: undefined }])
    assert.equal(says(all(build([], more))), 'No sessions yet. Press +, choose a folder and launch one.');
});
test('a session that runs, waits or is over can be held for its ID; one without an ID cannot', () => {
  const m = build([run('a', { sid: 'id-a' }), ask('n', 4, { sid: 'id-n' }), run('t', { sid: null })]), earlier = { pinned: [past('p', 90)], sessions: [past('s', 95)], more: true };
  for (const html of [all(m, { earlier }), page(m, { earlier })]) {
    assert.deepEqual(['data-chat="a"', 'data-chat="n"', 'data-past="p"', 'data-past="s"'].map(which => / data-copy="([^"]*)"/.exec(el(html, which))[1]), ['id-a', 'id-n', 'p', 's']);
    assert.equal(count(html, 'data-copy='), 4);
    assert.ok(!el(html, 'data-more="past"')?.includes('aria-expanded'), 'Show more folds nothing');
  }
});
test('a pin stands before the time, on rows and cards', () => {
  const m = build([run('a', { pinned: true }), ask('n', 4, { pinned: true }), run('u', { pinned: true, since: 0 })]);
  for (const html of [all(m), page(m)]) {
    assert.match(says(el(html, 'data-chat="a"')), / a \[Pinned\] 1h/);
    assert.match(says(el(html, 'data-chat="n"')), /\[Pinned\] 4m/);
    assert.match(says(el(html, 'data-chat="u"')), / u \[Pinned\]$/, 'nobody knows since when');
  }
  assert.ok(!all(build([run('a')])).includes('Pinned'));
});
test('a time nobody knows leaves no empty element', () => {
  assert.doesNotMatch(el(all(build([run('a', { since: 0 })])), 'data-chat="a"'), /<span[^>]*><\/span>\s*<\/button>|h-time/);
});
test('the browser stands beside its project, once', () => {
  const m = build([run('a', { browser: true }), run('b', { browser: true }), run('c', { dir: '/w/infra' })]);
  const html = all(m);
  assert.equal(count(html, 'data-web='), 1);
  assert.match(el(html, 'data-web="a"'), / aria-label="Browser of storefront"/);
  assert.equal(says(el(page(m), 'data-web="a"')), 'Browser');
  assert.ok(!page(m, {}, '/w/infra').includes('data-web'));
});
test('three quiet projects, then all of them', () => {
  const quiet = n => ({ projects: Array.from({ length: n }, (_, i) => ({ dir: '/w/q' + (i + 1), ts: min(1440 * (i + 1)) })) });
  const m = build([run('a')], quiet(5)), html = all(m), names = h => [...h.matchAll(/data-project="\/w\/(q\d)"/g)].map(x => x[1]);
  assert.deepEqual([names(html), says(el(html, 'data-more="quiet"'))], [['q1', 'q2', 'q3'], 'All projects']);
  assert.equal(says(el(html, 'data-project="/w/q1"')), 'q1 Yesterday');
  const open = all(m, { allQuiet: true });
  assert.deepEqual([names(open), says(el(open, 'data-more="quiet"'))], [['q1', 'q2', 'q3', 'q4', 'q5'], 'Show fewer']);
  assert.ok(!all(build([], quiet(3))).includes('data-more'), 'these are all');
});
test('on All each past session has its project, pinned ones first', () => {
  const m = build([run('a')], { projects: [{ dir: '/w/infra', ts: min(3000) }] });
  const html = all(m, { earlier: { pinned: [past('p', 9000)], sessions: [past('s', 90, { dir: '/w/infra' }), past('o', 95, { dir: null }), past('x', 99, { dir: '/w/gone' })], more: true } });
  order(html, 'data-project="/w/infra"', 'data-past="p"', 'data-past="s"', 'data-past="o"', 'data-more="past"');
  assert.equal(says(el(html, 'data-past="p"')), 'p [Pinned] Fri storefront About p.');
  assert.equal(says(el(html, 'data-past="s"')), 'storefront · s 1h infra About s.');
  assert.match(says(el(html, 'data-past="o"')), / Other About o\.$/);
  assert.match(says(el(html, 'data-past="x"')), / gone About x\.$/, 'a project the agent does not list');
  assert.equal(says(el(html, 'data-more="past"')), 'Show more');
});
test('a past session goes by its title and is described by the rest', () => {
  const earlier = { pinned: [], sessions: [past('s1', 90)], more: false }, m = build([]);
  for (const [html, rest] of [[page(m, { earlier }), ['1h', 'About s1.']], [all(m, { earlier }), ['1h', 'storefront', 'About s1.']]]) {
    const button = el(html, 'data-past="s1"'), text = id => says(button.match(new RegExp(`<span[^>]* id="${id}".*?</span>`, 's'))[0]);
    assert.match(button, / aria-expanded="false"/);
    assert.equal(text(button.match(/aria-labelledby="([^"]*)"/)[1]), 's1');
    assert.deepEqual(button.match(/aria-describedby="([^"]*)"/)[1].split(' ').map(text), rest);
    assert.equal(says(button), ['s1', ...rest].join(' '), 'on its own page the project is not repeated');
  }
});
test('without a summary the prompts stand there, and a match before both', () => {
  const said = more => says(el(page(build([]), { earlier: { pinned: [], sessions: [past('s', 90, more)], more: false } }), 'data-past="s"')).slice('s 1h '.length);
  assert.equal(said({ summary: undefined, prompts: ['why is it slow', 'try again'] }), '↳ why is it slow · try again');
  assert.equal(said({ summary: undefined }), '↳ No conversation preview available');
  assert.equal(said({ matchLine: 'the slow build' }), '↳ "the slow build"');
  const brief = more => page(build([]), { earlier: { pinned: [], sessions: [past('s', 90, more)], more: false } }).includes('class="h-about brief"');
  assert.deepEqual([{}, { summary: undefined }, { matchLine: 'x' }].map(brief), [false, true, true], 'two lines, not four');
});
test('an unfolded match has its line, and the summary or the prompts below it', () => {
  for (const [more, rest] of [[{}, 'About s.'], [{ summary: null, prompts: ['try again'] }, '↳ try again']]) {
    const button = el(page(build([]), { opened: new Set(['s']), earlier: { pinned: [], sessions: [past('s', 90, { matchLine: 'the slow build', ...more })], more: false } }), 'data-past="s"');
    assert.equal(says(button), `s 1h ↳ "the slow build" ${rest}`);
    const ids = button.match(/aria-describedby="([^"]*)"/)[1].split(' ');
    assert.deepEqual(ids.map(id => button.split(` id="${id}"`).length - 1), ids.map(() => 1), 'each part once');
    assert.equal(ids.length, 3);
  }
});
test('an unfolded match without a summary or prompts is its line alone', () => {
  const button = el(page(build([]), { opened: new Set(['s']), earlier: { pinned: [], sessions: [past('s', 90, { matchLine: 'the slow build', summary: null })], more: false } }), 'data-past="s"');
  assert.equal(says(button), 's 1h ↳ "the slow build"');
  assert.equal(button.match(/aria-describedby="([^"]*)"/)[1], 'h-time-s h-about-s');
});
test('an unfolded past session has its tool, branch, menus, Resume and ⋯ beside it', () => {
  const sessions = [past('s1', 90, { branch: 'fix/x', modelId: 'opus' }), past('s2', 91, { modelId: 'codex:gpt-6.1' }), past('ses_3', 92)];
  const html = page(build([]), { opened: new Set(['s1', 's2', 'ses_3']), earlier: { pinned: [], sessions, more: false } });
  const beside = sid => says(html.split(`data-past="${sid}"`)[1].split('</button>').slice(1).join('</button>').split(' data-past=')[0].replace(/<div[^>]*><button[^>]*$/, ''));
  assert.match(el(html, 'data-past="s1"'), / aria-expanded="true"/);
  assert.equal(beside('s1'), 'Claude, fix/x s1 menus Resume');
  assert.equal(beside('s2'), 'Codex s2 menus Resume');
  assert.equal(beside('ses_3'), 'OpenCode ses_3 menus Resume');
  assert.equal(says(el(html, 'data-resume="s1"')), 'Resume');
  assert.match(el(html, 'data-menu="past"'), /(?=.* data-sid="s1")(?=.* aria-haspopup="menu")(?=.* aria-expanded="false")(?=.* aria-label="More")/);
  const folded = page(build([]), { earlier: { pinned: [], sessions, more: false } });
  assert.doesNotMatch(folded, /Resume|menus|data-menu|fix\/x/);
});
test('results: each project under its heading, running ones as on its tab, then past ones, and Show more last', () => {
  const hit = { matched: true }, infra = { dir: '/w/infra' };
  const data = {
    running: [ask('n', 4, hit), run('a', { git: { branch: 'fix/x' }, lastMessage: 'Reading the code.', browser: true, ...hit }), run('b')],
    pinned: [past('p', 9000, hit)], resumable: [past('s', 90, { matchLine: 'the slow build', ...hit }), past('i', 95, { ...infra, ...hit })],
  };
  const m = build(data.running), [first, second, last, ...none] = results(data, { more: true, chat: 'a' });
  assert.deepEqual(none, []);
  order(first, 'data-project="/w/storefront"', 'data-chat="n"', 'data-chat="a"', 'data-past="p"', 'data-past="s"');
  assert.match(all(m), new RegExp(first.match(/<div class="h-head">.*?<\/div>/s)[0].replace(/[/\\.?*+()[\]]/g, '\\$&')), 'the heading is that of All');
  assert.match(first, /data-web="a"/);
  for (const name of ['n', 'a']) assert.equal(el(first, `data-chat="${name}"`), el(page(m, { chat: 'a' }), `data-chat="${name}"`), 'as on its tab');
  assert.ok(!first.includes('data-chat="b"'));
  assert.equal(says(el(first, 'data-past="p"')), 'p [Pinned] Fri About p.', 'the heading says which project');
  assert.equal(says(el(first, 'data-past="s"')), 's 1h ↳ "the slow build"');
  assert.equal(says(second), 'infra storefront · i 1h About i.');
  assert.equal(says(last), 'Show more');
  assert.equal(results(data).length, 2);
  assert.deepEqual(results({ running: [run('b')] }), []);
});
test('tabs: All with the number that wait, then the projects in their order', () => {
  const m = build([ask('a', 1), ask('b', 2), run('c', { dir: '/w/infra' })], { projects: [{ dir: '/w/docs-site', ts: min(9000) }] });
  const at = (html, attr) => { const t = el(html, attr); return [/role="tab"/.test(t), /aria-selected="true"/.test(t), / tabindex="0"/.test(t)]; };
  const html = tabs(m, null, ['/w/infra', '/w/storefront']);
  assert.equal(says(html), 'All [2 need you] infra storefront [Needs you]');
  assert.match(el(html, 'data-all'), /2<\/span>/, 'the number is on screen too');
  assert.deepEqual([at(html, 'data-all'), at(html, 'data-project="/w/infra"')], [[true, true, true], [true, false, false]]);
  assert.equal(says(tabs(build([ask('a', 1)]))), 'All [1 needs you] storefront [Needs you]');
  assert.equal(says(tabs(build([run('a')]))), 'All storefront');
  const quiet = tabs(m, '/w/docs-site', ['/w/infra', '/w/storefront']);
  assert.match(says(quiet), /docs-site$/);
  assert.deepEqual([at(quiet, 'data-all'), at(quiet, 'data-project="/w/docs-site"')], [[true, false, false], [true, true, true]]);
  order(tabs(m, '/w/docs-site', ['/w/docs-site', '/w/infra', '/w/storefront']), 'docs-site"', 'infra"', 'storefront"');
  for (const tab of [null, '/w/infra', '/w/docs-site', '/w/gone', '']) assert.equal(count(tabs(m, tab), ' tabindex="0"'), 1, `${tab}`);
  assert.match(says(tabs(m, '/w/gone')), /gone$/, 'open, but its last session is gone');
  assert.match(says(tabs(m, '/old/infra')), / infra .*old\/infra$/, 'not the same name twice');
});
test('sessions without a folder have a tab and a page: Other', () => {
  const m = build([run('a', { dir: '', displayName: '[Claude] ? · Loose end' }), run('b')]);
  assert.equal(says(el(tabs(m, ''), 'data-project=""')), 'Other');
  assert.match(el(tabs(m, ''), 'data-project=""'), /aria-selected="true"/);
  assert.equal(says(page(m, {}, '')), '[Seen] Loose end 1h');
});
test("a project's page: its path, its rows in full, then the past ones", () => {
  const m = build([
    run('a', { state: 'working', lastMessage: 'Reading the code.', git: { branch: 'fix/x', dirty: 2 }, background: true, since: min(5) }),
    run('b', { lastMessage: 'All done.', git: { branch: 'main' }, background: true }), run('c', { lastMessage: 'Later.', git: { branch: 'main' }, since: min(70) }),
    ask('n', 90), run('t', { provider: 'terminal', displayName: 'Terminal', chat: false, since: min(99) }), run('z', { dir: '/w/infra' }),
  ]);
  const html = page(m, { chat: 'n', earlier: { pinned: [past('p', 9000)], sessions: [past('s', 90)], more: true } });
  assert.match(says(html), /^\/w\/storefront \[Needs you\]/);
  assert.match(el(html, 'data-chat="a"'), /^<button [^>]*class="h-row working"/);
  assert.equal(says(el(html, 'data-chat="n"')), '[Needs you] n 1h Merge n?');
  assert.match(el(html, 'data-chat="n"'), / aria-current="true"/);
  assert.equal(says(el(html, 'data-chat="a"')), '[Working] a 5m Reading the code. fix/x, 2 changed, still running in background');
  assert.equal(says(el(html, 'data-chat="b"')), '[Seen] b 1h All done. Still running in background');
  assert.equal(says(el(html, 'data-chat="c"')), '[Seen] c 1h Later.');
  assert.equal(says(el(html, 'data-term="t"')), '[Terminal] Terminal 1h');
  order(html, 'data-chat="n"', 'data-chat="a"', 'data-past="p"', 'data-past="s"', 'data-more="past"');
  assert.ok(!html.includes('data-chat="z"'));
  assert.equal(says(el(all(m), 'data-chat="a"')), '[Working] a 5m Reading the code. Still running in background', 'on All without the branch');
});
test('past sessions alone are a page too', () => {
  const none = earlier => all(build([]), { earlier }).includes('No sessions yet');
  assert.deepEqual([null, { pinned: [], sessions: [], more: false }, { pinned: [], sessions: [past('s', 9)], more: false }, { pinned: [], sessions: [], more: true }].map(none), [true, true, false, false]);
});
test('a session that starts is a row like any other, but a tap does nothing', () => {
  const m = build([{ name: 'new', dir: '/w/storefront', displayName: 'Checkout', state: 'starting', since: NOW }]);
  for (const html of [all(m), page(m)]) {
    const button = el(html, 'aria-disabled="true"');
    assert.equal(says(button), '[Starting] Checkout now Starting…');
    assert.doesNotMatch(button, / data-(chat|term|claude)=/);
    assert.match(html, /aria-label="Waiting for link…"/);
  }
});
test('keys and ids are unique, and a session has the same key everywhere', () => {
  const m = build([run('a', { browser: true }), ask('n', 1), run('d', { dir: '/w/infra' }), ...['o1', 'o2'].map(sid => run('storefront', { sid, external: true, chat: false })), ...Array.from({ length: 6 }, (_, i) => ask('m' + i, i, { dir: '/w/infra' }))], { projects: Array.from({ length: 4 }, (_, i) => ({ dir: '/w/q' + i, ts: min(9000) })) });
  const more = { opened: new Set(['s', 'p']), earlier: { pinned: [past('p', 1)], sessions: [past('s', 2), past('a', 3)], more: true } };
  const matched = [run('a', { browser: true }), ask('n', 1), run('d', { dir: '/w/infra' })].map(r => ({ ...r, matched: true }));
  const parts = [all(m, more), page(m, more), tabs(m), results({ running: matched, resumable: [past('s', 2), past('i', 3, { dir: '/w/infra' })] }, { ...more, more: true }).join('')];
  for (const html of parts) {
    const ids = [...html.matchAll(/ id="([^"]*)"/g)].map(x => x[1]);
    assert.deepEqual([new Set(keys(html)).size, new Set(ids).size], [keys(html).length, ids.length]);
    for (const [tag] of html.matchAll(/<(?:button|a) [^>]*>/g)) assert.match(tag, / data-key="/);
  }
  const key = (html, attr) => keys(el(html, attr))[0];
  for (const attr of ['data-chat="a"', 'data-chat="n"', 'data-past="s"', 'data-web="a"']) assert.equal(key(parts[0], attr), key(parts[1], attr));
});
test('nothing from the agent becomes markup', () => {
  const evil = '<img src=x onerror=alert(1)>"\'&', dir = `/w/${evil}`, name = `n${evil}`;
  const row = more => run(name, { displayName: evil, dir, lastMessage: evil, git: { branch: evil }, rcLink: `https://claude.ai/${evil}`, browser: true, ...more });
  const old = past(`s${evil}`, 9, { displayName: evil, dir, branch: evil, summary: evil }), said = [{ summary: null, prompts: [evil] }, { matchLine: evil }];
  const earlier = { pinned: [old], sessions: said.map((s, i) => ({ ...old, ...s, sid: old.sid + i })), more: true };
  const opened = new Set([old.sid]);
  for (const running of [[row()], [row({ state: 'needs', need: 'plan', needText: evil })], [row({ state: evil })], []]) {
    const m = build(running, { projects: [{ dir, ts: min(9) }] });
    const hits = { running: running.map(r => ({ ...r, matched: true })), resumable: [...earlier.sessions, old], projects: [{ dir, ts: min(9) }] };
    for (const html of [all(m, { chat: name, opened, earlier }), page(m, { chat: name, opened, earlier }, dir), tabs(m, dir), results(hits, { opened, more: true }).join('')]) {
      assert.doesNotMatch(html, /<img/);
      assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;&quot;/);
      assert.doesNotMatch(html.replace(/<[a-z][a-z0-9]*(?: [a-z-]+(?:="[^"<>]*")?)*\/?>|<\/[a-z0-9]+>/gi, ''), /[<>]/, 'every tag is whole');
    }
  }
});
test('an older agent leaves no gaps', () => {
  const m = build([{ name: 'a', dir: '/w/storefront', uptimeSec: 60, working: true }, { name: 'b', dir: null, uptimeSec: 0, working: false }], { projects: undefined, remoteControl: undefined, resumable: [{ sid: 's', dir: '/w/infra', ts: min(9) / 1000, prompts: [] }] });
  const earlier = globalThis.cdashSessions.earlierOf({ resumable: [{ sid: 's', dir: '/w/infra', ts: min(9) / 1000, prompts: [] }] }, null);
  for (const html of [all(m, { earlier, opened: new Set(['s']) }), page(m, { earlier, opened: new Set(['s']) }), page(m, {}, '/w/infra'), tabs(m)]) assert.doesNotMatch(html, /undefined|null|NaN|\[object/);
  assert.equal(says(el(all(m), 'data-term="a"')), '[Working] New session 1m');
  assert.ok(!all(m).includes('Nothing needs you'), 'it does not say who waits');
  assert.match(says(all(m, { earlier })), / 9m infra ↳ No conversation preview available$/);
});
test('the page loads the markup between the rules and app.js, which takes esc from it', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8'), at = f => html.indexOf(`<script src="${f}"></script>`);
  assert.ok(at('home/sessions.js') > 0 && at('home/sessions.js') < at('home/html.js') && at('home/html.js') < at('app.js'));
  assert.match(readFileSync(new URL('../public/app.js', import.meta.url), 'utf8'), /^const \{ esc \} = cdashHtml;$/m);
  assert.equal(H.esc('<a href="x">&'), '&lt;a href=&quot;x&quot;&gt;&amp;');
  assert.equal(H.esc(undefined), '');
});
