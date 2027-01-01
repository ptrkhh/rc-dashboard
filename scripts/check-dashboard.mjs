#!/usr/bin/env node
/* Checks the main screen in Chromium, at six widths and on six kinds of days, side by side.

     PLAYWRIGHT=... CHROME=... [SHOTS=folder] node scripts/check-dashboard.mjs

   Every request and WebSocket is answered here from the files and made-up data, so no agent
   or session is touched. PLAYWRIGHT and CHROME as in screenshots.mjs. With SHOTS the widths
   leave pictures there. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium } = await import(process.env.PLAYWRIGHT || 'playwright');
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ORIGIN = 'http://127.0.0.1:23998'; // nothing listens here
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2' };

/* ---------- Six kinds of days ---------- */
const NOW = Date.now(), HOUR = 60, DAY = 24 * HOUR, min = n => NOW - n * 60_000;
const LONG = 'a-project-with-a-name-that-is-longer-than-any-column-of-this-page-can-show-in-one-line';
const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-');
const run = (project, title, state, minutes, more) => ({
  name: slug(`${project}-${title}`), sid: slug(`sid-${project}-${title}`), displayName: `[Claude] ${project} · ${title}`, dir: `/proj/${project}`, provider: 'claude',
  chat: true, state, since: min(minutes), uptimeSec: minutes * 60, working: state === 'working', external: false, nativeTerminal: true,
  rcLink: `https://claude.ai/code/${slug(title)}`, rcUnavailable: false, model: 'opus', effort: 'high', lastMessage: `${title}: the last test is green and the change is on its branch.`, ...more,
});
const ask = (project, title, minutes, needText, more) => run(project, title, 'needs', minutes, { need: 'question', needText, ...more });
const past = (project, title, minutes, more) => ({
  sid: slug(`past-${project}-${title}`), displayName: `[Claude] ${project} · ${title}`, dir: `/proj/${project}`, ts: min(minutes), modelId: 'opus', model: 'opus', effort: 'high', branch: 'main', prompts: [],
  summary: `${title} is done: every caller moved to the new version, with a test for each. The old one is gone, the notes say how to update, and the branch was merged after a second look at the failing case.`, ...more,
});
const projects = list => list.map(([name, minutes]) => ({ dir: `/proj/${name}`, ts: min(minutes) }));
const QUIET = projects([['docs-site', 7 * DAY], ['infra', 8 * DAY], ['design-tokens', 12 * DAY], ['newsletter', 20 * DAY], ['staff-tools', 33 * DAY],
  ['old-website', 40 * DAY], ['playground', 90 * DAY]]);
const TOPICS = ['Search page', 'Dark mode', 'Image upload', 'Login by link', 'Weekly report', 'Slow start', 'Price rounding', 'Empty states'];
const PINS = [past('storefront', 'Release checklist', 9 * DAY), past('infra', 'Restore a backup', 30 * DAY)];
// 700 characters, and the tools and models a past session can have.
const STORY = 'The goal was to let people pay without an account, and to keep what they typed when the payment fails. Three ways were compared, and the smallest one was built: the form keeps its fields, the server says which of them it refused, and nothing is charged twice. The old page is gone. ';
const PAST = [...PINS, ...Array.from({ length: 63 }, (_, i) => past(['storefront', 'docs-site', 'api-gateway', 'infra', 'mobile-app'][i % 5], `${TOPICS[i % 8]} ${i + 1}`, 200 + i * 700, {
  1: { summary: STORY.repeat(3).slice(0, 700), ...(i === 1 && { displayName: '[Claude] docs-site · Search page that finds a word in every page, also in the drafts nobody has published yet' }) },
  2: { modelId: 'codex:gpt-6.1-sol', model: 'gpt-6.1-sol', effort: 'low', branch: 'fix/a-branch-with-a-name-that-is-longer-than-its-line' },
  3: { summary: null, prompts: ['please look at this again', 'and run the tests'] }, 4: { modelId: 'opencode:a-provider/a-model', model: 'a-model', effort: null, variant: 'fast' },
}[i % 8]))];
const EARLIER = { pinned: PINS, resumable: PAST.slice(2, 22) };
const stats = { cpuPct: 18, ramUsedKb: 21e6, ramTotalKb: 64e6, disks: [{ mount: '/', freeKb: 612e6, totalKb: 1e9 }], claudeUsage: [{ short: 'Session', long: 'Current session', pct: 34 }], codexUsage: [] };
const day = (running, more) => ({ running, ...EARLIER, projects: [...projects([...new Set(running.map(s => s.dir.slice(6)))].map(name => [name, 1])), ...QUIET], remoteControl: true, autoAllowDeletes: false, stats, ...more });

const usual = [
  ask('mobile-app', 'Offline drafts', 4, 'Where should drafts be stored while the phone is offline?'),
  ask('storefront', 'Release notes', 26, 'Tests pass and the notes are ready. Should I tag the release now, or wait until the payment change is in and tag both together?', { need: 'reply' }),
  ask('api-gateway', 'Token refresh', 3 * HOUR, 'The plan is ready for you to approve.', { need: 'plan' }),
  run('storefront', 'Checkout v2', 'working', 12, { git: { branch: 'feat/checkout', dirty: 3, ahead: 1 }, browser: true }),
  run('storefront', 'Guest login', 'finished', 2 * HOUR, { git: { branch: 'main' }, pinned: true }),
  run('storefront', 'Just started', 'seen', 0, { displayName: null, rcLink: null, lastMessage: null }), // its link is still being made
  run('api-gateway', 'Rate limiting per customer and per key, with a header that says how much is left', 'working', 26, { git: { branch: 'feat/rate-limiting-per-customer-and-per-key', dirty: 12, ahead: 4, behind: 2 } }),
  run('api-gateway', 'Missing binaries', 'finished', 5 * HOUR),
  run('api-gateway', 'Slow queries', 'seen', DAY, { background: true }),
  run(LONG, 'Rename it', 'working', 48),
  run('infra', 'Terminal', 'seen', 3 * DAY, { displayName: 'Terminal', provider: 'terminal', state: undefined, chat: false, rcLink: null, sid: null }),
  run('design-tokens', 'Started elsewhere', 'finished', 6 * HOUR, { external: true, chat: false }),
  run('design-tokens', 'Without a link', 'seen', 7 * HOUR, { external: true, chat: false, rcLink: null }),
];
const NAMES = ['storefront', 'api-gateway', 'mobile-app', 'docs-site', 'infra', 'design-tokens', 'playground'];
const DAYS = {
  usual: day(usual),
  busy: day([
    ...NAMES.slice(0, 6).map((name, i) => ask(name, TOPICS[i], 3 + i * 17, i === 2 ? 'Terminal needs you: it asks for a password.' : `${TOPICS[i]}: should I keep the old behaviour behind a flag, or remove it?`, { need: i === 2 ? 'terminal' : 'question' })),
    ...NAMES.flatMap((name, i) => [run(name, `Second look at ${TOPICS[i].toLowerCase()}`, i % 2 ? 'finished' : 'working', 8 + i * 31)]),
    run('storefront', 'A third one', 'seen', 9 * HOUR),
  ]),
  none: day([]),
  waiting: day([...Array.from({ length: 10 }, (_, i) => ask(NAMES[i % 7], `Question ${i + 1}`, (i + 2) * DAY, 'Should I go on with the second part?', { need: 'reply' })), run('storefront', 'Checkout v2', 'working', 5)]),
  runs: day([...usual, run('storefront', 'Morning summary', 'finished', 40, { name: 'cdash-morning', schedule: '0a1b2c3d' }), ask('infra', 'Client data', 9, 'One file has two rows for the same client. Which one counts?', { name: 'cdash-client', need: 'reply', schedule: '1a1b2c3d' })]),
  old: { ...day(usual.map(({ state, since, need, needText, background, pinned, ...s }) => s)), projects: undefined, pinned: undefined, remoteControl: undefined, autoAllowDeletes: undefined },
};

// As the agent says them. One has a name without a space, instructions as long as they may be, and a run of every kind.
const ended = (date, more) => ({ open: false, session: `cdash-run-${slug(date)}`, sid: `sid-run-${slug(date)}`, text: `Finished, ${date} at 07:00`, ...more });
const schedule = (id, name, more) => ({
  id, name, on: true, dir: '/proj/storefront', model: 'opus', instructions: 'Read the new mail and the calendar, and tell me what I should do today.\n\nKeep it to ten lines. Do not answer any mail.', when: 'Mon–Fri at 07:00, Jakarta time',
  late: 'Starts up to 3 hours late', next: 'Next run in 9 hours 23 minutes: tomorrow', last: 'Last run: finished, today at 07:00', going: false, runs: [ended('Tue 29 Dec'), ended('Mon 28 Dec')], ...more,
});
const SCHEDULES = { otherAgent: false, broken: ['ffffffff'], schedules: [
  schedule('0a1b2c3d', 'Morning summary', { runs: [
    { open: true, session: 'cdash-morning', sid: 'sid-morning', text: 'Finished, today at 07:00' }, { open: false, text: 'Skipped, Wed 30 Dec at 07:00: computer or agent was off until 10:41' },
    { open: false, session: 'cdash-run-unsent', text: 'Failed, Tue 29 Dec at 07:00: the first message could not be sent' }, ...Array.from({ length: 20 }, (_, i) => ended(`${28 - i} Dec`))] }),
  schedule('1a1b2c3d', 'Client data', { when: 'Every day at 03:00, Jakarta time', next: 'Next run in 5 hours 23 minutes: tomorrow', last: 'Last run: skipped, computer or agent was off until 03:41', going: true, runs: [{ open: true, text: 'Running since 09:50' }] }),
  schedule('2a1b2c3d', 'x'.repeat(120), { on: false, instructions: 'word '.repeat(4900) + 'y'.repeat(300), next: 'Switched off, so there is no next run.', last: 'No runs yet', runs: [] }),
] };

const MODELS = [
  { value: 'sonnet', label: 'Claude Sonnet 5.5' }, { value: 'opus', label: 'Claude Opus 5.5' }, { value: 'codex:gpt-6.1-sol', model: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', efforts: ['low', 'high'] },
  ...['a-provider/a-model', 'another-provider-with-a-long-name/and-a-model-whose-name-no-phone-can-show-in-one-line'].map(name => ({ value: `opencode:${name}`, label: `OpenCode ${name}`, variants: ['fast', 'as-careful-as-it-gets-and-slow'] })),
];

// 14 projects, the first one used last. These wait, one of them twice, and at both ends of the tabs.
const MANY = [...NAMES, 'newsletter', 'staff-tools', 'old-website', 'press-kit', 'handbook', 'status-page', 'a-name-too-long-for-its-tab'];
const WAIT = { 'storefront': 1, 'api-gateway': 2, 'infra': 1, 'newsletter': 1, 'handbook': 3, 'a-name-too-long-for-its-tab': 1 };
const many = (names = MANY, waits = WAIT) => day(names.flatMap((name, i) => [
  ...Array.from({ length: waits[name] || 0 }, (_, n) => ask(name, `Question ${n + 1}`, i * 9 + n + 1, 'Should I go on with the second part?', { need: 'reply' })),
  run(name, 'Checkout', 'working', i * 9 + 5),
]));

/* ---------- The page, answered from here ---------- */
const limit = setTimeout(() => { console.log('FAIL took over a minute'); process.exit(1); }, 58_000);
// One browser is too slow for all pages at once.
const browsers = await Promise.all([1, 2, 3, 4].map(() => chromium.launch({ executablePath: process.env.CHROME || undefined })));

// As the agent: all that runs or is pinned, marked where it matches, and of the rest only what matches, up to `limit`.
function searched(page, query, limit) {
  const words = query.toLowerCase().split(/\s+/), has = text => words.some(w => text?.toLowerCase().includes(w)), all = (...texts) => words.every(w => texts.some(text => text?.toLowerCase().includes(w)));
  const { running } = page.data, found = page.past.filter(s => !running.some(r => r.sid === s.sid)).sort((a, b) => b.ts - a.ts).map(s => {
    const line = [...s.prompts, ...(s.summary || '').split(/(?<=\.) /)].find(has);
    return { ...s, ...(all(s.displayName, s.branch, s.summary, ...s.prompts) && { matched: true, matchLine: line }) };
  });
  const pinned = s => page.pins.includes(s.sid);
  return { ...page.data, query, running: running.map(r => ({ ...r, matched: all(r.displayName, r.dir.slice(6), r.git?.branch) })), pinned: found.filter(pinned), resumable: found.filter(s => s.matched && !pinned(s)).slice(0, Math.min(limit, 100)) };
}

async function answer(route, page) {
  const req = route.request(), url = new URL(req.url()), json = (body, status = 200) => route.fulfill({ status, json: body });
  if (req.method() === 'POST') {
    const body = req.postDataJSON();
    page.posts.push([url.pathname, body]);
    const begins = ['/api/launch', '/api/resume'].includes(url.pathname);
    if (begins) await new Promise(r => setTimeout(r, page.slow));
    if (page.refusal && url.pathname !== '/api/pin') return json({ error: page.refusal }, 400);
    if (url.pathname === '/api/pin') {
      page.pins = [...page.pins.filter(sid => sid !== body.sid), ...(body.pinned ? [body.sid] : [])];
      page.data = { ...page.data, running: page.data.running.map(s => s.sid === body.sid ? { ...s, pinned: body.pinned } : s) };
    }
    if (url.pathname === '/api/rename') page.data = { ...page.data, running: page.data.running.map(s => s.sid === body.sid ? { ...s, displayName: body.name } : s) };
    if (url.pathname === '/api/kill') {
      const { running } = page.data, ended = running.find(s => s.name === body.name);
      if (!ended) return json({ error: 'tmux kill-session: unknown session' }, 400);
      page.data = { ...page.data, running: running.filter(s => s !== ended) };
      if (ended.sid) page.past = [{ ...PAST[0], sid: ended.sid, displayName: ended.displayName, dir: ended.dir, ts: NOW }, ...page.past];
      if (ended.pinned) page.pins = [...page.pins, ended.sid];
    }
    if (url.pathname === '/api/schedules/switch') page.schedules = { ...page.schedules, schedules: page.schedules.schedules.map(s => s.id === body.id ? { ...s, on: body.on } : s) };
    if (url.pathname === '/api/schedules/delete') page.schedules = { ...page.schedules, schedules: page.schedules.schedules.filter(s => s.id !== body.id), broken: page.schedules.broken.filter(id => id !== body.id) };
    if (['/api/schedules/run', '/api/schedules/setup'].includes(url.pathname)) return json({ name: 'new-session' });
    if (['/api/purge', '/api/delete'].includes(url.pathname)) page.past = page.past.filter(s => s.sid !== body.sid);
    return json(begins ? { name: 'new-session' } : { ok: true });
  }
  if (url.pathname === '/api/sessions') {
    const query = url.searchParams.get('q') || '', limit = Number(url.searchParams.get('resumable'));
    page.asked.push(query);
    if (query) page.limits.push(limit);
    await page.gate;
    if (page.offline) return route.abort();
    return json(query && page.data.projects ? searched(page, query, limit) : page.data);  // the old one does not search
  }
  if (url.pathname === '/api/past') {
    const dir = url.searchParams.get('dir'), before = Number(url.searchParams.get('before') ?? Infinity), pinned = s => page.pins.includes(s.sid);
    page.pages.push(url.search);
    const own = page.past.filter(s => (dir === null || s.dir === dir) && !page.data.running.some(r => r.sid === s.sid)).sort((a, b) => b.ts - a.ts), rest = own.filter(s => !pinned(s) && s.ts < before);
    return json({ pinned: before === Infinity ? own.filter(pinned) : [], sessions: rest.slice(0, 20), more: rest.length > 20 });
  }
  if (url.pathname === '/api/schedules') return json(page.schedules);
  if (url.pathname === '/api/remote') return json({ available: true, via_relay: false, address: null, status: { state: 'not_linked' } });
  if (url.pathname === '/api/models') return json(await page.models[url.searchParams.get('dir')] || MODELS);
  if (url.pathname === '/api/places') return json({ recents: ['/proj/infra'], favorites: ['/proj/mobile-app'] });
  if (url.pathname === '/api/browse') return json({ path: url.searchParams.get('path') || '/proj', entries: NAMES.map(name => ({ name, path: `/proj/${name}` })), truncated: false });
  if (url.pathname === '/api/chat/diff') return json(await page.diff || DIFF);
  if (url.pathname === '/api/logs') return json({ lines: ['the first line', 'the second line'] });
  if (url.pathname.startsWith('/api/')) return json({ error: 'not made up here' }, 404);
  const path = url.pathname === '/' ? '/index.html' : url.pathname;
  let body;
  try { body = await readFile(join(ROOT, 'public', path)); } catch { return route.fulfill({ status: 404, body: '' }); }
  return route.fulfill({ contentType: TYPES[extname(path)], body });
}

const LOG = [
  { type: 'user', uuid: 'u1', ts: min(14), message: { content: 'What is left before this can ship?' } },
  { type: 'assistant', ts: min(13), message: { id: 'm1', content: [{ type: 'text', text: 'Two things: the postcode check, and a test for expired cards. I will start with the postcode check.' }] } },
];
function socket(ws, page) {
  const { pathname } = new URL(ws.url()), send = frame => ws.send(JSON.stringify(frame));
  if (pathname === '/api/chat') page.dials++;
  if (page.offline) return ws.close();
  page.sockets.push(ws);
  if (pathname === '/api/live') { page.live.push(send); send({ t: 'changed' }); }
  const name = new URL(ws.url()).searchParams.get('name');
  if (pathname === '/api/term') page.terms[name] = ws;
  if (pathname !== '/api/chat') return;
  page.chats[name] = send;
  page.lines.add(ws);
  ws.onClose(() => { page.lines.delete(ws); ws.close(); });
  ws.onMessage(d => { if (typeof d === 'string') { page.sent.push(JSON.parse(d)); page.by.set(page.sent.at(-1), ws); } else page.by.set('data', ws); });  // the rest is an upload
  const greet = () => {
    if (!page.lines.has(ws)) return;
    send({ t: 'hello', epoch: 'made-up', tool: 'claude', first: 1 });
    LOG.forEach((ev, i) => send({ t: 'ev', seq: i + 1, ev }));
    send({ t: 'menu', models: [{ value: 'claude-opus', label: 'Opus' }], efforts: ['high'] });
    if (page.states[name] !== null) send(state({ ...stands(page.data.running.find(r => r.name === name)), ...page.states[name] }));
  };
  if (page.hello) page.hello.then(greet); else greet();
}
// What a session's chat waits for, by its row.
const CARD = { id: 'q1', kind: 'question', tool: 'claude', questions: [{ id: 'a', header: 'Drafts', question: 'Where should drafts be stored while the phone is offline?', multi: false, other: true, options: [{ label: 'In a database', description: 'Fast to search. Needs a one-time import.' }, { label: 'As files', description: 'Nothing to move. Slower as they pile up.' }] }] };
const PLAN = { id: 'p1', kind: 'plan', tool: 'claude', plan: '## Refresh tokens\n\n1. Keep the old key for a week\n2. Tell every customer\n\nNothing changes for who has a new key already.' };
const stands = r => ({ working: ['working', undefined].includes(r?.state), ...(r?.need === 'question' && { waiting: true, asks: [CARD] }), ...(r?.need === 'plan' && { waiting: true, asks: [PLAN] }), ...(r?.need === 'terminal' && { waiting: true, waiting_for: 'permission prompt' }) });
const state = more => ({ t: 'state', held: [], asks: [], hooks: true, working: true, settings: { model: 'claude-opus', effort: 'high' }, ...more });

/* A page of its own context. `page.data` is what the agent answers; `says()` has it say that something changed.
   `states` is how a session's chat begins (null: it says nothing yet), `chats` sends it a frame, `sent` is what the chats have sent, and `terms` are the sockets of the Terminals.
   `dials` counts the chats' sockets, `lines` are those that are open, `by` says which one a frame came by, and `hello` is what a new one waits for. */
async function open(width, { height = width < 720 ? 844 : 900, theme = 'light', data = DAYS.usual, calm = false } = {}) {
  const phone = width < 700;
  browsers.push(browsers.shift());
  const context = await browsers[0].newContext({ viewport: { width, height }, colorScheme: theme, reducedMotion: calm ? 'reduce' : 'no-preference', locale: 'en-GB', serviceWorkers: 'block', isMobile: phone, hasTouch: phone, deviceScaleFactor: process.env.SHOTS ? 2 : 1 });
  const page = await context.newPage();
  Object.assign(page, { data, schedules: SCHEDULES, posts: [], asked: [], live: [], errors: [], slow: 0, models: {}, past: data === DAYS.none ? [] : PAST, pins: PINS.map(s => s.sid), pages: [], limits: [], states: {}, chats: {}, sent: [], terms: {}, sockets: [], dials: 0, lines: new Set(), by: new Map() });
  page.setDefaultTimeout(8_000);
  await context.route('**/*', r => new URL(r.request().url()).origin === ORIGIN ? answer(r, page) : r.fulfill({ contentType: 'text/html', body: 'elsewhere' }));
  await context.routeWebSocket(() => true, ws => socket(ws, page));
  page.on('pageerror', e => page.errors.push(e.message));
  page.on('console', m => m.type() === 'error' && page.errors.push(`${m.text()} ${m.location().url}`));
  page.says = () => page.live.at(-1)({ t: 'changed' });
  // The agent or the network dies, and is there again.
  page.lose = () => { page.offline = true; page.lines.clear(); for (const ws of page.sockets.splice(0)) ws.close(); };
  page.back = () => { page.offline = false; return page.evaluate(() => dispatchEvent(new Event('online'))); };
  page.show = async name => { await page.goto('about:blank'); page.data = DAYS[name]; await page.goto(`${ORIGIN}/`); await page.locator('#home :is(.h-item, .h-quiet)').first().waitFor(); await page.evaluate(() => document.fonts.ready.then(() => true)); };
  await page.goto(`${ORIGIN}/`);
  await page.locator('#home :is(.h-item, .h-quiet)').first().waitFor();
  return page;
}

/* Waits until `get` gives `want`, then asserts it, so a miss shows what was there. */
async function until(get, want, what) {
  for (const end = Date.now() + 8_000; Date.now() < end;) {
    if (await get() === want) return;
    await new Promise(r => setTimeout(r, 40));
  }
  assert.equal(await get(), want, what);
}

/* Boxes that stick out sideways of the window or of the box they scroll in, and pages that scroll. */
const sticking = () => {
  const out = [], doc = document.documentElement;
  for (const root of [document.body, ...document.querySelectorAll('#home, .topbar')]) {
    const { left, right } = root.getBoundingClientRect();
    for (const e of root.querySelectorAll('*')) {
      const r = e.getBoundingClientRect();
      if (!r.width || !e.checkVisibility() || (r.right <= right + 1 && r.left >= left - 1)) continue;
      let a = e.parentElement;
      while (a !== root && getComputedStyle(a).overflowX === 'visible') a = a.parentElement;
      if (a === root) out.push(`${e.tagName}.${e.getAttribute('class')} ${Math.round(r.left)}..${Math.round(r.right)} in ${left}..${right}`);
    }
  }
  for (const [what, e] of [['the page', doc], ['#home', document.querySelector('#home')]]) if (e.scrollWidth > e.clientWidth) out.push(`${what} is ${e.scrollWidth} wide in ${e.clientWidth}`);
  if (doc.scrollHeight > doc.clientHeight) out.push(`the page scrolls: ${doc.scrollHeight} in ${doc.clientHeight}`);
  return out.slice(0, 5);
};
const tab = (page, name) => page.locator('#tabs button', { hasText: name });
const row = (page, name) => page.locator(`#home [data-chat="${name}"]`);
const place = page => page.locator('#home').evaluate(e => Math.round(e.scrollTop));
const chosen = page => page.locator('#tabs [aria-selected="true"]').innerText();
// An answer of the agent, without the wait for it.
const news = (page, data) => { page.data = data; return page.evaluate(d => window.cdashHome.update(d), data); };
const names = page => page.locator('#tabs [data-project]').evaluateAll(all => all.map(b => b.dataset.project.slice(6)));
/* What the tabs say of who waits: the number on All, the sessions of the dots in sight, and the pointers. */
const waiting = page => page.evaluate(waits => {
  const seen = dot => { const r = dot.getBoundingClientRect(), x = (r.left + r.right) / 2; return x > 0 && x < innerWidth && dot.closest('button').contains(document.elementFromPoint(x, (r.top + r.bottom) / 2)); };
  const all = [...document.querySelectorAll('#tabs .h-dot')], name = dot => dot.closest('button').dataset.project.slice(6), dots = all.filter(seen).map(name);
  const { left, width } = document.querySelector('.tabs-wrap').getBoundingClientRect(), onLeft = dot => dot.getBoundingClientRect().left < left + width / 2, unseen = all.filter(dot => !seen(dot));
  const nearest = { left: unseen.filter(onLeft).map(name).at(-1), right: unseen.filter(dot => !onLeft(dot)).map(name)[0] };
  const pointer = side => { const b = document.querySelector(`[data-edge="${side}"]`); return b?.checkVisibility() ? Number(b.innerText) : 0; };
  return { all: Number(document.querySelector('#tabs .h-count').innerText), dots, seen: dots.reduce((n, name) => n + waits[name], 0), left: pointer('left'), right: pointer('right'), nearest };
}, WAIT);
// Resolves with the place of the tabs when they have stood still for some frames: few after a jump, more where a smooth scroll may start.
const rested = (page, frames = 8) => page.evaluate(frames => new Promise(done => {
  const tabs = document.querySelector('.tabs-wrap');
  let at, same = 0;
  requestAnimationFrame(function look() { same = tabs.scrollLeft === at ? same + 1 : 0; at = tabs.scrollLeft; if (same >= frames) done(at); else requestAnimationFrame(look); });
}), frames);
const shut = (page, what) => until(() => page.locator('#chat').isVisible(), false, `${what}: the chat is closed`);

/* ---------- Checks ---------- */
async function fits(width, theme) {
  const page = await open(width, { theme });
  for (const name of Object.keys(DAYS)) {
    await page.show(name);
    const look = async what => {
      assert.deepEqual(await page.evaluate(sticking), [], `${name}, ${what}`);
      if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${width}-${theme}-${name}-${what.replaceAll(' ', '-')}.png`), animations: 'disabled' });
    };
    await look('all');
    await page.locator('#home').evaluate(e => { e.scrollTop = e.scrollHeight; });
    await look('all at its end');
    if (name === 'usual') {
      for (const i of [0, 3, 4, 6]) await page.locator('#home [data-past]').nth(i).click();
      await look('unfolded');
      await page.locator('#home .pick-dd .cb-trigger').first().click();
      await look('a list of models');
      await page.keyboard.press('Escape');
      await find(page, 'zebra', 'No matches');
      await look('nothing found');
      await find(page, 'e', '35+ matches');
      await page.locator('#home').evaluate(e => { e.scrollTop = 0; });
      for (const i of [0, 3]) await page.locator('#home [data-past]').nth(i).click();
      await look('found');
      await page.locator('#search-clear').click();
    }
    if (name === 'none') { await page.locator('#home .h-quiet').first().click(); await look('quiet project'); continue; }
    if (name === 'runs') {
      await page.emulateMedia({ reducedMotion: 'reduce' }); // sheets that slide over a blurred page, in twelve pages at once, take this script over its minute
      await fromMore('#schedules-open')(page);
      await page.locator('#schedules-list .pk-main').first().waitFor();
      await still2(page);
      await look('the schedules');
      for (const [title, what] of [['Morning summary', 'a schedule'], ['xxx', 'the longest schedule']]) {
        await page.locator('#schedules-list .pk-main', { hasText: title }).click();
        await still2(page);
        await look(what);
        await page.locator('#schedule-close').click();
      }
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      continue;
    }
    await tab(page, 'api-gateway').click();
    await look('project');
    await page.locator('#home [data-chat]').first().click();
    await page.locator('#chat-log [data-row]').first().waitFor();
    await look('chat');
  }
  assert.deepEqual(page.errors, []);
  const tall = () => page.locator('.topbar').evaluate(e => e.offsetHeight), was = await tall();
  await page.evaluate(() => {
    document.querySelector('#health').className = 'dot bad';
    document.querySelector('#health-label').textContent = 'Error: a script failed with a message that is far too long';
  });
  assert.equal(await tall(), was, 'an error takes no line of its own');
  assert.deepEqual(await page.evaluate(sticking), [], 'with an error');
}

async function longName() {
  await Promise.all([320, 1280].map(async width => {
    const page = await open(width);
    for (const at of width === 320 ? ['#tabs', '#home .h-project'] : ['#tabs']) {
      const name = page.locator(`${at} button`, { hasText: 'a-project-with' }).locator('span').first();
      const { cut, lines } = await name.evaluate(e => ({ cut: e.scrollWidth > e.clientWidth, lines: Math.round(e.offsetHeight / parseFloat(getComputedStyle(e).lineHeight)) }));
      assert.deepEqual({ cut, lines }, { cut: true, lines: 1 }, `${at} at ${width}`);
    }
  }));
}

async function backToPlace(width) {
  const page = await open(width, { height: 400 });
  for (const [name, session] of [['All', 'api-gateway-missing-binaries'], ['storefront', 'storefront-guest-login']]) {
    await tab(page, name).click();
    await row(page, session).evaluate(e => e.scrollIntoView({ block: 'center' })); // or the click would scroll
    const was = await place(page);
    assert.ok(was > 0, `${name} has something to scroll: ${was}`);
    await row(page, session).click();
    await page.locator('#chat').waitFor();
    await page.goBack();
    await shut(page, name);
    assert.match(await chosen(page), new RegExp(`^${name}`));
    await until(() => place(page), was, `${name}: the place in the list`);
  }
}

/* A tap on the open tab scrolls its list to the top. A hold does not, nor a swipe that starts on it. */
async function tapToTop() {
  const page = await open(390, { height: 500 }), home = page.locator('#home'), cdp = await page.context().newCDPSession(page);
  const { x, y, height } = await page.locator('#tabs [aria-selected="true"]').boundingBox(), at = [x + 20, y + height / 2];
  const finger = (type, ...points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y]) => ({ x, y })) });
  await home.evaluate(e => { e.scrollTop = 200; });
  await finger('touchStart', at);
  await page.waitForTimeout(700);  // a hold is as long as this
  await finger('touchEnd');
  await finger('touchStart', at);
  for (const by of [10, 20, 30, 40]) await finger('touchMove', [at[0] - by, at[1]]);
  await finger('touchEnd');
  await page.waitForTimeout(400);  // it would have moved by now
  assert.equal(await place(page), 200, 'held, and swiped');
  await page.touchscreen.tap(...at);
  await until(() => place(page), 0, 'tapped');
  assert.match(await chosen(page), /^All/);
}

/* Closing a chat leaves the first row in sight where it is: where it was when the chat was opened, though questions came meanwhile,
   or where the user has scrolled to beside the chat. */
async function placeKept(width) {
  const page = await open(width, { height: 500 }), close = async () => { await page.locator('#chat-close').click(); await shut(page, 'closed'); };
  const same = async ([key, was], what) => { const is = await page.locator(`#home [data-key="${key}"]`).evaluate(e => Math.round(e.getBoundingClientRect().top)); assert.ok(Math.abs(is - was) <= 1, `${what}: ${key} was at ${was} and is at ${is}`); };
  const asked = n => news(page, { ...DAYS.usual, running: [...Array.from({ length: n }, (_, i) => ask('docs-site', `Asked meanwhile ${i}`, 1, 'Should I go on with the second part?', { need: 'reply' })), ...DAYS.usual.running] });
  await row(page, GUEST).evaluate(e => e.scrollIntoView({ block: 'center' }));
  const was = await firstSeen(page);
  await row(page, GUEST).click();
  await page.locator('#chat').waitFor();
  await page.mouse.move(width - 10, 300);  // off the list, or it waits
  await asked(2);
  await until(() => page.locator('#home [data-chat^="docs-site-asked-meanwhile"]').count(), 2, 'the questions');
  await close();
  await same(was, 'with questions that came meanwhile');
  if (width < 720) return;
  await row(page, GUEST).click();
  await page.locator('#chat').waitFor();
  await page.locator('#home .h-earlier').evaluate(e => e.scrollIntoView({ block: 'start' }));
  const seen = await firstSeen(page);
  await close();
  await same(seen, 'scrolled beside the chat');
}

async function columns() {
  const page = await open(1280), count = () => page.locator('#home .h-cols').first().evaluate(e => getComputedStyle(e).gridTemplateColumns.split(' ').length);
  assert.equal(await count(), 3);
  await row(page, 'storefront-checkout-v2').click();
  await page.locator('#chat').waitFor();
  assert.equal(await count(), 1, 'beside a chat');
  const [home, chat] = await Promise.all(['#home', '#chat'].map(s => page.locator(s).boundingBox()));
  assert.deepEqual([home.width, chat.x, chat.y, chat.x + chat.width, chat.y + chat.height].map(Math.round), [371, 371, 58, 1280, 900], '29% of the window, and under the title line');
  await page.locator('#chat-close').click();
  await shut(page, '×');
  assert.equal(await count(), 3, 'after the ×');
}

async function claudeIcon() {
  await Promise.all([390, 1280].map(async width => {
    const page = await open(width), icon = page.locator('#home a[data-claude="storefront-checkout-v2"]');
    const { width: w, height: h } = await icon.boundingBox();
    assert.ok(w >= 44 && h >= 44, `${w} × ${h}`);
    const [other] = await Promise.all([page.context().waitForEvent('page'), icon.click()]);
    assert.equal(other.url(), 'https://claude.ai/code/checkout-v2');
    await until(() => JSON.stringify(page.posts), JSON.stringify([['/api/opened', { name: 'storefront-checkout-v2' }]]), 'the agent hears of it');
    assert.equal(await page.locator('#chat').isVisible(), false);
  }));
}

/* Back undoes the last step that made an entry; the × leaves none behind. */
async function steps(width) {
  const page = await open(width), at = async () => `${await chosen(page)}${await page.locator('#chat').isVisible() ? ' + chat' : ''}`.replace(/\s+/g, ' ');
  const back = async (want, what) => { await page.goBack(); await until(at, want, what); };
  await tab(page, 'storefront').click();
  await tab(page, 'api-gateway').click();
  await back('All 3', 'project to project is one step');
  await tab(page, 'storefront').click();
  await row(page, 'storefront-checkout-v2').click();
  await back('storefront', 'the chat is a step');
  await back('All 3', 'and the project under it');
  if (width < 720) return;
  await row(page, 'storefront-checkout-v2').click();
  await row(page, 'storefront-guest-login').click();
  await back('All 3', 'chat to chat is one step');
  await row(page, 'storefront-checkout-v2').click();
  await tab(page, 'storefront').click();
  assert.equal(await at(), 'storefront + chat', 'another tab leaves the chat open');
  await page.locator('#chat-close').click();
  await until(at, 'storefront', 'the × closes the chat and leaves the tab');
  await back('All 3', 'with no dead step after it');
}

async function notification() {
  const page = await open(390);
  await page.goto(`${ORIGIN}/?chat=storefront-guest-login&title=storefront`);
  await page.locator('#chat').waitFor();
  assert.equal(new URL(page.url()).search, '', 'a reload does not open it again');
  await page.locator('#chat-close').click();
  await shut(page, '×');
  assert.equal(await chosen(page), 'All\n3');
}

/* What lies over the page goes first, and takes nothing with it that the user typed there. */
async function covered() {
  const missing = 'api-gateway-missing-binaries', at = page => page.evaluate(() => {
    const over = ['#term', '#browser', '#chat-settings', '#chat-discard'].filter(s => { const e = document.querySelector(s); return e.open ?? !e.hidden; });
    return [document.querySelector('#chat').hidden ? 'no chat' : document.querySelector('#chat-title').textContent, ...over].join(' ');
  });
  const start = async (opener, over) => {
    const page = await open(390);
    if (opener !== '#home [data-web]') await row(page, 'storefront-checkout-v2').click();
    await page.locator(opener).first().click();
    await until(async () => (await at(page)).endsWith(over), true, `${over} is open`);
    return page;
  };
  const tapped = page => page.evaluate(name => window.cdashOpenChat(name), missing);
  const opened = async (page, over) => {
    await until(() => at(page), 'Missing binaries', `the chat, with nothing of ${over} over it`);
    await page.evaluate(() => history.back());
    await until(() => at(page), 'no chat', `${over}: one Back closes it`);
    assert.equal(await page.evaluate(() => history.state.chat), null);
    assert.deepEqual(page.errors.filter(e => !/404|'dimensions'/.test(e)), []);  // xterm looks for its size once more after a Terminal closed as soon as it was open
  };
  await Promise.all([['#chat-term', '#term'], ['#home [data-web]', '#browser'], ['.chat-sub', '#chat-settings']].map(async ([opener, over]) => {
    const page = await start(opener, over);
    await tapped(page);
    await opened(page, over);
  }).concat((async () => {
    const page = await start('.chat-sub', '#chat-settings');
    await page.locator('#chat-set-plan').check();
    await tapped(page);
    await page.evaluate(() => history.back());
    await until(() => at(page), 'Checkout v2 #chat-settings #chat-discard', 'Back asks first');
    await page.locator('#chat-discard-keep').click();
    assert.equal(await page.locator('#chat-set-plan').isChecked(), true, 'the edit is still there');
    await page.locator('#chat-settings-close').click();
    await page.locator('#chat-discard-go').click();
    await opened(page, 'the settings');
  })(), (async () => {
    const page = await open(390), field = page.locator('.chat-aside-q');
    page.states['storefront-checkout-v2'] = { working: false };  // a Stop that has just come takes no tap for 600 ms
    await row(page, 'storefront-checkout-v2').click();
    await page.locator('#chat-input').fill('/btw ');
    await page.locator('#chat-go').click();
    await field.fill('Why two?');
    await tapped(page);
    assert.deepEqual([await at(page), await field.inputValue()], ['Checkout v2', 'Why two?'], 'a typed question stays');
    await page.locator('#chat-sheet-close').click();
    await opened(page, 'the side sheet');
  })(), ...[['Rename', '#chat-more', '#popup [role=menuitem]:has-text("Rename")', '#rename-name', '#rename-cancel'], ['Remote access', '#more', '#remote-toggle', '#remote-body input', '#remote-close']].map(async ([what, menu, item, field, close]) => {
    const page = await open(390);
    if (what === 'Rename') await row(page, 'storefront-checkout-v2').click();
    await page.locator(menu).click();
    await page.locator(item).click();
    await page.locator(field).fill('Half typed');
    await tapped(page);
    await page.waitForTimeout(100);
    assert.equal(await page.locator(field).inputValue(), 'Half typed', `${what} stays`);
    await page.locator(close).click();
    await opened(page, what);
  })));
}

async function reload() {
  const page = await open(390), step = () => page.evaluate(() => `${navigation.currentEntry.index} ${JSON.stringify(history.state)}`), first = await step();
  const again = async () => { await page.reload(); await page.locator('#home :is(.h-item, .h-quiet)').first().waitFor(); await until(step, first, 'the first step'); };
  await tab(page, 'storefront').click();
  await row(page, 'storefront-checkout-v2').click();
  await page.locator('#chat-term').click();
  await page.locator('#term').waitFor();
  await again();
  assert.deepEqual([await chosen(page), await page.locator('#chat').isVisible(), await page.locator('#term').isVisible()], ['All\n3', false, false]);
  await tab(page, 'api-gateway').click();
  await again();
  await row(page, 'storefront-checkout-v2').click();
  await page.goBack();
  await shut(page, 'Back');
  assert.equal(await step(), first);
}

/* A phone held sideways: only what touches an edge keeps clear of its cutout. */
async function sideways() {
  const page = await open(844, { height: 390 });
  await (await page.context().newCDPSession(page)).send('Emulation.setSafeAreaInsetsOverride', { insets: { left: 47, right: 47, bottom: 21 } });
  const x = s => page.locator(s).first().evaluate(e => { const r = e.getBoundingClientRect(); return [r.left, r.right].map(Math.round); });
  assert.deepEqual(await x('#home .h-cols'), [47, 844 - 47], 'the list alone touches both');
  await row(page, 'storefront-checkout-v2').click();
  await page.locator('#chat').waitFor();
  assert.deepEqual([await x('#home .h-row'), await x('#new-fab'), await x('.chat-bar')], [[47, 351 - 14], [351 - 16 - 52, 351 - 16], [351, 844]]);
}

/* Without the icon the row is the way to claude.ai. */
async function remoteOff() {
  await Promise.all([390, 1280].map(async width => {
    const page = await open(width, { data: { ...DAYS.usual, remoteControl: false } }), outside = page.locator('#home button[data-claude="design-tokens-started-elsewhere"]');
    assert.equal(await page.locator('#home a:visible').count(), 0, 'no icon');
    assert.equal(await outside.evaluate(e => getComputedStyle(e).paddingRight), '12px', 'and no room for one');
    const [other] = await Promise.all([page.context().waitForEvent('page'), outside.click()]);
    assert.equal(other.url(), 'https://claude.ai/code/started-elsewhere');
  }));
}

/* Focus, and what a finger or an eye needs. */
async function details() {
  const phone = await open(390), key = page => page.evaluate(() => document.activeElement.dataset.key);
  await phone.locator('#find-open').click();
  assert.equal(await phone.locator('#search').evaluate(e => getComputedStyle(e).fontSize), '16px', 'iOS zooms into a smaller field');
  await phone.locator('#search-clear').click();
  const above = await phone.locator('#tabs button').first().evaluate(e => e.getBoundingClientRect().top - e.closest('.tabs-wrap').getBoundingClientRect().top);
  assert.ok(above >= 4, `the focus ring is cut off: ${above} px above the tab`);
  await row(phone, 'storefront-checkout-v2').click();
  const { width, height } = await phone.locator('#chat-close').boundingBox();
  assert.ok(width >= 44 && height >= 44, `the × is ${width} × ${height}`);

  const page = await open(1280, { height: 480 });
  const color = s => page.locator(s).first().evaluate(e => getComputedStyle(e).color), text = await color('body');
  for (const [on, muted] of [['.h-row.seen', '.h-time'], ['.h-quiet', '.h-title']]) {
    await page.locator(`#home ${on}`).first().hover();
    assert.equal(await color(`#home ${on} ${muted}`), text, `${muted} on a hovered ${on}`);
  }
  for (const theme of ['light', 'dark']) {
    const busy = await open(1280, { theme, data: DAYS.waiting }), more = busy.locator('#home [data-more="needs"]');
    await more.hover();
    const contrast = await more.evaluate(e => {
      const rgb = c => c.match(/[\d.]+/g).map(Number), on = getComputedStyle(e), under = rgb(getComputedStyle(document.querySelector('.app')).backgroundColor), [r, g, b, a = 1] = rgb(on.backgroundColor);
      const light = c => { const [x, y, z] = c.map(v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * x + 0.7152 * y + 0.0722 * z + 0.05; };
      const two = [light(rgb(on.color).slice(0, 3)), light([r, g, b].map((v, i) => v * a + under[i] * (1 - a)))];
      return Math.max(...two) / Math.min(...two);
    });
    assert.ok(contrast >= 4.5, `"4 more" under the mouse, ${theme}: ${contrast.toFixed(2)}`);
  }
  await page.locator('#home').evaluate(e => { e.scrollTop = 0; });
  await page.evaluate(() => window.cdashOpenChat('api-gateway-missing-binaries'));
  await page.locator('#chat').waitFor();
  const [shown, plus] = await Promise.all(['#home [aria-current]', '#new-fab'].map(s => page.locator(s).boundingBox()));
  assert.ok(shown.y + shown.height <= plus.y, `the row ends at ${shown.y + shown.height}, the plus starts at ${plus.y}`);
  await page.locator('#chat-close').click();
  await until(() => key(page), 'session:api-gateway-missing-binaries', 'the × gives the focus to the row');
  await page.locator('#home [data-project="/proj/api-gateway"]').press('Enter');
  await until(() => page.evaluate(() => document.activeElement.matches('#tabs [aria-selected="true"]')), true, 'a project gives it to its tab');
}

/* 14 projects do not fit: who waits out of sight is counted at the edge, and a tap there goes to the nearest. */
async function pointers(width) {
  const page = await open(width, { data: many() }), strip = page.locator('.tabs-wrap'), pointer = side => page.locator(`[data-edge="${side}"]`);
  const adds = async what => { const w = await waiting(page); assert.equal(w.left + w.seen + w.right, w.all, `${what}: ${JSON.stringify(w)}`); return w; };
  await until(async () => (await adds('at the start')).right > 0, true, 'some wait on the right');
  assert.equal((await waiting(page)).left, 0);
  const end = await strip.evaluate(e => e.scrollWidth - e.clientWidth);
  assert.ok(end > 0, 'they do not fit');
  for (let x = 0; x <= end; x += 61) {
    await strip.evaluate((e, left) => e.scrollTo({ left, behavior: 'instant' }), x);
    await rested(page, 2);
    await adds(`scrolled by ${x}`);
  }
  await strip.evaluate(e => e.scrollTo({ left: e.scrollWidth, behavior: 'instant' }));
  await rested(page);
  assert.equal((await adds('at the end')).right, 0, 'the last one is in sight');
  assert.ok((await page.locator('#tabs [data-all]').boundingBox()).x < 0, 'All has gone with the others');

  await strip.evaluate(e => e.scrollTo({ left: 300, behavior: 'instant' }));
  await rested(page);
  for (const side of ['right', 'left']) {
    for (let count; (count = (await waiting(page))[side]);) {
      const { width: w, height: h } = await pointer(side).boundingBox(), pill = await pointer(side).locator('span').boundingBox();
      assert.ok(w >= 44 && h >= 44 && Math.round(pill.height) === 28, `${side}: ${w} × ${h}, the pill ${pill.height}`);
      assert.equal(await pointer(side).getAttribute('aria-label'), `${count} more waiting on the ${side}`);
      const nearest = (await waiting(page)).nearest[side];
      await pointer(side).click();
      await rested(page);
      const now = await adds(`after a tap on the ${side}`);
      assert.ok(now.dots.includes(nearest) && now[side] < count, `${side}: ${nearest} is in sight: ${JSON.stringify(now)}`);
    }
  }
  assert.deepEqual([await chosen(page), await page.locator('#chat').isVisible(), page.errors], ['All\n9', false, []], 'and nothing was opened');
  const before = JSON.stringify(await waiting(page));
  await page.setViewportSize({ width: width + 260, height: 844 });
  await rested(page, 2);
  assert.notEqual(JSON.stringify(await adds('in a wider window')), before);
}

/* The open tab stands in the middle, or as near to it as the ends allow, with no pointer over it. */
async function middle(width) {
  const page = await open(width, { data: many() }), selected = page.locator('#tabs [aria-selected="true"]');
  const centred = async what => {
    await rested(page);
    const { off, atEnd, clear } = await selected.evaluate(b => {
      const tabs = b.closest('.tabs-wrap'), t = tabs.getBoundingClientRect(), r = b.getBoundingClientRect(), name = b.querySelector('span').getBoundingClientRect();
      const hits = [name.left + 1, name.right - 1].map(x => b.contains(document.elementFromPoint(x, (r.top + r.bottom) / 2)));
      return { off: Math.abs((r.left + r.right - t.left - t.right) / 2), atEnd: tabs.scrollLeft <= 0 || tabs.scrollLeft >= tabs.scrollWidth - tabs.clientWidth - 1, clear: hits.every(Boolean) };
    });
    assert.ok((off <= 1 || atEnd) && clear, `${what}: ${off} px beside the middle, ${clear ? 'clear' : 'covered'}`);
  };
  await page.locator('#tabs [data-project="/proj/docs-site"]').evaluate(b => b.click());
  await page.evaluate(() => new Promise(requestAnimationFrame).then(() => window.cdashHome.update()));
  await centred('from the tabs, and painted again on its way');
  await page.goBack();
  await centred('All');
  for (const name of ['old-website', 'a-name-too-long-for-its-tab', 'api-gateway']) {
    await page.locator(`#home .h-project [data-project="/proj/${name}"]`).click();
    await centred(`from the heading of ${name}`);
    await page.goBack();
  }
  await page.locator('#home .h-project [data-project="/proj/old-website"]').click();
  await rested(page);
  await page.locator('.tabs-wrap').evaluate(e => e.scrollTo({ left: 0, behavior: 'instant' }));
  await page.mouse.move(5, 5);
  await news(page, many(MANY.toReversed()));
  await until(async () => (await names(page))[0], MANY.at(-1), 'the new order');
  assert.equal(await page.locator('.tabs-wrap').evaluate(e => e.scrollLeft), 0, 'a repaint leaves it where the user put it');
}

async function arrows() {
  const page = await open(390, { data: many() }), focused = () => page.evaluate(() => (document.activeElement.dataset.project ?? 'All').replace('/proj/', ''));
  await page.locator('#tabs [data-all]').focus();
  for (const [key, want] of [['ArrowRight', MANY[0]], ['ArrowRight', MANY[1]], ['ArrowLeft', MANY[0]], ['End', MANY.at(-1)], ['Home', 'All'], ['End', MANY.at(-1)], ['ArrowLeft', MANY.at(-2)]]) {
    await page.keyboard.press(key);
    assert.equal(await focused(), want, key);
    await rested(page);
    assert.ok(await page.evaluate(() => { const b = document.activeElement, r = b.querySelector('span')?.getBoundingClientRect() ?? b.getBoundingClientRect(); return [r.left + 1, r.right - 1].every(x => b.contains(document.elementFromPoint(x, r.top + 5))); }), `${key}: ${want} is in sight`);
  }
  assert.equal(await chosen(page), 'All\n9', 'nothing is opened yet');
  await page.keyboard.press('Enter');
  await until(() => chosen(page), MANY.at(-2), 'Enter opens it');
  assert.equal(await focused(), MANY.at(-2));

  await page.goBack();
  await page.locator('#tabs [data-all]').focus();
  for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowRight');
  await rested(page);
  await news(page, many(MANY.toReversed()));
  await until(async () => (await names(page))[0], MANY.at(-1), 'the update');
  const slid = what => until(() => page.evaluate(() => document.querySelector('#tabs').getAnimations({ subtree: true }).length), 0, what);
  await slid('the others slide past it');
  assert.deepEqual(await page.evaluate(() => { const b = document.activeElement, r = b.querySelector('span').getBoundingClientRect(); return [b.dataset.project, ...[r.left + 1, r.right - 1].map(x => b.contains(document.elementFromPoint(x, r.top + 5)))]; }), [`/proj/${MANY[4]}`, true, true], 'the tab with the ring stays in sight');

  for (const stays of [true, false]) {
    await news(page, many());
    await until(() => page.locator('[data-edge="right"]').isVisible(), true, 'some wait');
    await slid('the tabs are in their places');
    await rested(page);
    const { right } = (await waiting(page)).nearest;
    await page.locator('[data-edge="right"]').focus();
    await news(page, many(MANY.filter(name => stays || name !== right), {}));
    await until(() => page.locator('[data-edge="right"]').isVisible(), false, 'nobody waits');
    assert.equal(await focused(), stays ? right : 'All', 'a pointer that goes gives the focus to the tab it pointed at, or to the open one');
  }

  const row = page.locator('#home .h-row').nth(3), session = await row.getAttribute('data-chat');
  await row.focus();
  await page.keyboard.down('Space');
  await news(page, many(MANY.toReversed()));
  await page.keyboard.up('Space');
  await page.locator('#chat').waitFor();
  assert.equal(await page.evaluate(() => window.cdashHome.where().chat), session, 'Space opens the row it was pressed on');
}

/* Tabs slide to a new place in 260 ms. With reduced motion everything is there at once. */
async function motion() {
  const page = await open(1280, { data: many() }), calm = await open(1280, { data: many(), calm: true });
  const moved = [...MANY.slice(3), ...MANY.slice(0, 3)];
  const sliding = p => p.evaluate(() => document.querySelector('#tabs').getAnimations({ subtree: true }).map(a => a.effect.getTiming()).map(t => `${t.duration} ${t.easing}`));
  for (const p of [page, calm]) assert.deepEqual(await sliding(p), [], 'not on the first paint');
  const x = p => p.locator('#tabs [data-project="/proj/infra"]').evaluate(b => b.getBoundingClientRect().left);
  const was = await x(page);
  const slid = await page.evaluate(d => { window.cdashHome.update(d); const all = document.querySelector('#tabs').getAnimations({ subtree: true }); return { from: document.querySelector('#tabs [data-project="/proj/infra"]').getBoundingClientRect().left, how: all.map(a => `${a.effect.getTiming().duration} ${a.effect.getTiming().easing}`) }; }, many(moved));
  assert.deepEqual([Math.round(slid.from), slid.how.length, slid.how[0]], [Math.round(was), MANY.length, '260 cubic-bezier(0.2, 0.8, 0.2, 1)'], 'each starts where it was');
  await until(() => sliding(page).then(a => a.length), 0, 'and it is over');
  await until(async () => { const w = await waiting(page); return w.left + w.seen + w.right === w.all; }, true, 'the pointers know it');
  await news(calm, many(moved));
  assert.deepEqual([await sliding(calm), await names(calm)], [[], moved], 'reduced motion');
  await calm.locator('[data-edge="right"]').click();
  const at = await calm.locator('.tabs-wrap').evaluate(e => e.scrollLeft);
  assert.ok(at > 0 && await rested(calm) === at, 'and no smooth scroll');
}

/* A real finger: updates land in its scroll and in its tap, and wait. */
async function finger() {
  const page = await open(390, { data: many() }), cdp = await page.context().newCDPSession(page), moved = [...MANY.slice(5), ...MANY.slice(0, 5)];
  const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
  const left = () => page.locator('.tabs-wrap').evaluate(e => Math.round(e.scrollLeft)), y = await page.locator('.tabs-wrap').boundingBox().then(b => b.y + 24);
  await touch('touchStart', 220, y);
  for (let x = 210; x > 60; x -= 10) {
    await touch('touchMove', x, y);
    if (x === 150) await news(page, many(moved));
  }
  const held = await left();
  assert.ok(held > 100, `the tabs follow the finger: ${held}`);
  assert.deepEqual(await names(page), MANY, 'and nothing changes under it');
  await touch('touchEnd');
  await until(async () => (await names(page)).join(), moved.join(), 'the order catches up by itself');
  assert.ok(await left() >= held, 'the tabs stay where the finger left them');

  const edge = await page.locator('[data-edge="right"]').boundingBox(), from = await left(), sessions = page.locator('#home .h-row');
  await touch('touchStart', edge.x + 36, y);
  for (let x = edge.x + 26; x > 150; x -= 10) await touch('touchMove', x, y);
  await touch('touchEnd');
  assert.ok(await rested(page) > from + 100, `a swipe that starts on a pointer scrolls too: from ${from} to ${await left()}`);
  assert.equal(await chosen(page), 'All\n9', 'and is no tap');

  const row = sessions.first(), box = await row.boundingBox(), session = await row.getAttribute('data-chat');
  await touch('touchStart', box.x + 60, box.y + 20);
  await news(page, many());
  assert.equal(await row.getAttribute('data-chat'), session, 'nothing is painted under the finger');
  await touch('touchEnd');
  await page.locator('#chat').waitFor();
  assert.equal(await page.evaluate(() => window.cdashHome.where().chat), session, 'the row that was touched');
  await until(async () => (await names(page)).join(), MANY.join(), 'the update follows');

  const ring = () => page.evaluate(() => [document.activeElement.dataset.key, getComputedStyle(document.activeElement).outlineStyle]);
  await page.locator('#chat-input').tap();
  await page.keyboard.type('a key pressed makes later focus visible');
  await page.goBack();
  await shut(page, 'Back');
  assert.deepEqual(await ring(), [`session:${session}`, 'none'], 'the focus is back, without a ring');
  await news(page, many(moved));
  assert.equal((await ring())[1], 'none', 'also after a repaint');
  await page.keyboard.press('Shift');
  assert.equal((await ring())[1], 'solid', 'a keyboard brings the ring back');
  await page.locator('#find-open').tap();
  await page.keyboard.type('draft');
  await page.goBack();
  await until(async () => (await ring()).join(), ',none', 'nor on the button of the search');
}

/* The mouse: nothing changes until it has moved nowhere on the page for 5 s, or has left. */
async function resting() {
  await Promise.all(['.tabs-wrap', '#home'].map(async part => {
    const page = await open(1280, { data: many() }), moved = MANY.toReversed(), { x, y } = await page.locator(part).boundingBox(), number = () => page.locator('#tabs .h-count').innerText();
    await page.mouse.move(x + 200, y + 20);
    const start = Date.now();
    await news(page, many(moved, { ...WAIT, playground: 1 }));
    assert.deepEqual([await number(), await names(page)], ['9', MANY], `${part}: nothing yet`);
    await until(number, '10', `${part}: then the update`);
    const took = Date.now() - start;
    assert.ok(took > 4500, `${part}: after ${took} ms`);
    assert.deepEqual(await names(page), moved, `${part}: and the order with it`);
    await page.mouse.move(x + 210, y + 20);
    await news(page, many());
    assert.deepEqual(await names(page), moved, `${part}: it moves again`);
    await page.mouse.move(5, 3);
    await until(async () => (await names(page)).join(), MANY.join(), `${part}: it has left`);
    assert.ok(Date.now() - start - took < 4500, `${part}: at once`);
    assert.deepEqual(page.errors, []);
  }));
}

/* What a resting mouse points at is what its click opens, whatever came in meanwhile. */
async function pointedAt() {
  const checkout = 'storefront-checkout-v2', change = (name, more) => usual.map(s => s.name === name ? { ...s, ...more } : s), question = [ask('infra', 'New question', 0, 'Go on?'), ...usual];
  await Promise.all([
    ['another session of the project finishes', null, checkout, change('storefront-guest-login', { pinned: false, since: NOW, state: 'finished' })],
    ['a new question', null, checkout, question],
    ['a question answered elsewhere', null, checkout, change('mobile-app-offline-drafts', { state: 'working', need: undefined, since: NOW })],
    ['a new question, on a card', null, 'mobile-app-offline-drafts', question],
    ['another session finishes, in a project', 'api-gateway', 'api-gateway-missing-binaries', change('api-gateway-slow-queries', { state: 'finished', since: NOW })],
    ['a new question, with two clicks beside a chat', 'chat', checkout, question],
  ].map(async ([what, first, session, running]) => {
    const page = await open(1280);
    if (first === 'chat') await row(page, 'storefront-guest-login').click();
    else if (first) await tab(page, first).click();
    const { x, y } = await row(page, session).boundingBox();
    await page.mouse.move(x + 60, y + 15);
    await page.waitForTimeout(1300);  // resting is what this is about
    await news(page, day(running));
    for (let i = 0; i < (first === 'chat' ? 2 : 1); i++) {
      await page.mouse.down(); await page.mouse.up();
      assert.equal(await page.evaluate(() => window.cdashHome.where().chat), session, `${what}, click ${i + 1}`);
    }
  }));
}

// Both halves at once: waiting in between makes two quick taps slow ones on a busy machine.
const touch = (cdp, x, y) => Promise.all(['touchStart', 'touchEnd'].map(type => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchStart' ? [{ x, y }] : [] })));

/* The first click of two turns the page. The second must not open what is there now. */
async function twice() {
  const page = await open(1280), phone = await open(390), where = p => p.evaluate(() => { const { tab, chat } = window.cdashHome.where(); return `${tab} ${chat}`; });
  for (const [on, want] of [['[data-chat="api-gateway-missing-binaries"]', 'null api-gateway-missing-binaries'], ['.h-project [data-project="/proj/storefront"]', '/proj/storefront null'], ['.h-quiet', '/proj/docs-site null']]) {
    await page.locator(`#home ${on}`).first().dblclick();
    assert.equal(await where(page), want, `two clicks on ${on}`);
    await page.goBack();
    await until(() => where(page), 'null null', 'Back');
  }
  const cdp = await phone.context().newCDPSession(phone);
  for (const name of ['storefront', 'All']) {
    const { x, y } = await tab(phone, name).boundingBox();
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x + 20, y: y + 20 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    assert.match(await chosen(phone), new RegExp(`^${name}`), 'two quick taps on two tabs are two');
  }
  for (const p of [page, phone]) {
    await tab(p, 'storefront').click();
    const { x, y, width, height } = await p.locator('#new-fab').boundingBox();
    if (p === page) await p.mouse.dblclick(x + width / 2, y + height / 2);
    else for (let i = 0; i < 2; i++) await touch(cdp, x + width / 2, y + height / 2);
    await rested(p);
    assert.deepEqual([await over(p), p.posts], ['new', []], 'two on the plus open the dialog and launch nothing');
  }
  // The plus lies under Launch, and the dialog may be gone when the second tap comes.
  await Promise.all([0, 60, 150].map(slow => twoOnLaunch(slow, 0)));
  async function twoOnLaunch(slow, tries) {
    const p = await open(390), cdp = await p.context().newCDPSession(p);
    p.slow = slow;
    await tab(p, 'storefront').click();
    const { x, y } = await p.locator('#new-fab').boundingBox();
    await press(p);
    await p.evaluate(() => { window.taps = []; addEventListener('touchend', () => window.taps.push(performance.now()), { capture: true }); });  // the page gets no click of the second
    await p.waitForTimeout(600);  // time is what these two are about
    await touch(cdp, x + 20, y + 26);
    await p.waitForTimeout(220);
    await touch(cdp, x + 20, y + 26);
    await until(() => p.locator('#home').getByText('Starting…').count(), 1, 'the session starts');
    await until(() => p.evaluate(() => window.taps.length), 2, 'both taps');
    if (await p.evaluate(() => window.taps[1] - window.taps[0]) > 400) {  // on a busy machine the second comes too late to be one of two
      assert.ok(tries < 6, 'this machine is too busy for two quick taps');
      return twoOnLaunch(slow, tries + 1);
    }
    await rested(p);
    assert.deepEqual([await over(p), p.posts.length], ['', 1], `two on Launch, answered after ${slow} ms, launch one and open nothing`);
  }
}

/* Tabs differ in width: the open one stays where it is while the others change places, unless the user scrolled away. */
async function still(width) {
  const page = await open(width, { data: many() }), left = name => tab(page, name).evaluate(b => b.getBoundingClientRect().left);
  await tab(page, 'newsletter').evaluate(b => b.click());
  await rested(page);
  const was = await left('newsletter');
  let order = MANY;
  for (const used of ['a-name-too-long-for-its-tab', 'infra', 'press-kit', 'handbook', 'storefront', 'status-page']) {
    order = [used, ...order.filter(name => name !== used)];
    await news(page, many(order));
    await until(async () => (await names(page))[0], used, 'the update');
    assert.ok(Math.abs(await left('newsletter') - was) <= 2, `after ${used} it went from ${was} to ${await left('newsletter')}`);
  }
}

/* A session that ends takes its chat with it, and the arcs go on turning in step through a repaint. */
async function changes() {
  const page = await open(1280);
  await row(page, 'storefront-checkout-v2').click();
  await page.locator('#chat').waitFor();
  await page.mouse.move(5, 3);
  const times = () => page.evaluate(() => [...document.querySelectorAll('#home .h-mark.working svg')].map(e => e.getAnimations()[0]?.currentTime ?? null));
  assert.equal(new Set(await times()).size, 1, 'the arcs are in step');
  page.data = { ...DAYS.usual, running: usual.filter(s => s.name !== 'storefront-checkout-v2') };
  page.says();
  await shut(page, 'it ended');
  assert.equal(await page.locator('#toast').innerText(), 'This session has ended.');
  const now = await times();
  assert.ok(now.length === 2 && now[0] === now[1] && now[0] > 0, `still in step: ${now}`);
}

// The open dialogs, or those that the history still has a step of.
const over = page => page.evaluate(() => ['new', 'picker', 'logs'].filter(key => history.state[key] || document.getElementById({ logs: 'logs-dialog' }[key] || key).open).join(' '));
const focus = page => page.evaluate(() => document.activeElement.id);
const press = page => (page.viewportSize().width < 700 ? page.locator('#new-fab').tap() : page.locator('#new-fab').click());

/* New session: all of it in the window, with its lists and whatever the agent answers. */
async function newFits(width, height) {
  const page = await open(width, { height }), path = '/home/someone/projects/customers/a-customer-with-a-long-name/2026/storefront-and-its-many-friends';
  // Boxes that are cut off or covered, and targets too small for a finger.
  const look = (what, targets) => page.evaluate(async ([targets, low]) => (await Promise.all(document.getAnimations().map(a => a.finished.catch(() => {}))), [...document.querySelectorAll(targets)].flatMap(e => {
    if (low) e.scrollIntoView({ block: 'nearest' });
    const r = e.getBoundingClientRect(), at = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
    const bad = r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight || !(e.contains(at)) || (e.matches('#new :is(button, input, .cb-trigger, li)') && (r.width < 44 || r.height < 44));
    return bad ? [`${e.tagName}#${e.id}.${e.className} ${[r.left, r.top, r.right, r.bottom].map(Math.round)} under ${at?.tagName}`] : [];
  })), [targets, height < 430]).then(bad => assert.deepEqual(bad, [], `${what} at ${width} × ${height}`));
  const all = '#new :is(h2, label, .cb-lead, .cb-dir, .cb-browse, .cb-trigger, .btn)';
  await page.evaluate(dir => window.cdashHome.go({ tab: dir }), path);
  await press(page);
  await look('the dialog', all);
  await page.locator('#model .cb-trigger').click();
  for (const li of await page.locator('#model li').all()) {
    await li.scrollIntoViewIfNeeded();
    const [box, list] = await Promise.all([li, page.locator('#model .cb-menu')].map(l => l.boundingBox()));
    assert.ok(box.x >= 0 && box.x + box.width <= width && box.height >= 44 && (height < 430 || (list.y >= 0 && list.y + list.height <= height)), `a model at ${width} × ${height}: ${JSON.stringify([box, list])}`);
    assert.equal(await li.evaluate(e => e.scrollWidth <= e.clientWidth), true, 'a long name wraps');
  }
  await page.locator('#model li', { hasText: 'another-provider' }).click();
  await until(() => page.locator('#effort .cb-lead').innerText(), 'Variant', 'OpenCode has variants');
  await page.locator('#effort .cb-trigger').click();
  await look('the variants', '#effort li:first-child');
  await page.keyboard.press('Escape');
  page.refusal = `not a directory: ${path}`;
  await page.locator('#launch').click();
  await until(() => page.locator('#launch-error').innerText(), page.refusal, 'the refusal');
  await look('the dialog with a message', `${all}, #launch-error`);
  await page.locator('#model .cb-trigger').click();
  await look('a list over the message', height < 430 ? '#model li:first-child' : '#model .cb-menu');
  await page.keyboard.press('Escape');
  await page.locator('#browse').click();
  await page.locator('#picker-list .pk-row').first().waitFor();
  await look('the picker', '#picker :is(h2, #picker-select)');
}

async function newSession(width) {
  const page = await open(width), dir = page.locator('#dir'), launch = page.locator('#launch');
  const hit = l => width < 700 ? l.tap() : l.click();  // no mouse on a phone: taps are counted without its clicks
  const closed = async what => { await until(() => over(page), '', what); await until(() => focus(page), 'new-fab', `${what}: the plus has the focus again`); };
  await press(page);
  assert.deepEqual([await dir.inputValue(), await launch.isDisabled()], ['', true], 'empty from All');
  await until(() => focus(page), width < 700 ? 'new-title' : 'dir', 'no keyboard comes up on a phone');
  await dir.fill('/proj/typed');
  assert.equal(await launch.isDisabled(), false);
  await page.goBack();
  await closed('Back');
  assert.equal(await chosen(page), 'All\n3');

  await hit(tab(page, 'storefront'));
  await press(page);
  assert.deepEqual([await dir.inputValue(), await launch.isDisabled()], ['/proj/storefront', false], 'the open project, and not what was typed before');
  for (let i = 0; i < 9; i++) { await page.keyboard.press('Tab'); assert.equal(await page.evaluate(() => document.activeElement === document.body || !!document.activeElement.closest('#new')), true, 'the focus stays inside'); }
  await hit(page.locator('#effort .cb-trigger'));
  await page.keyboard.press('Escape');
  assert.deepEqual([await over(page), await page.locator('#effort .cb-menu').isVisible()], ['new', false], 'Escape closes the list, not the dialog');
  await page.keyboard.press('Escape');
  await closed('Escape');
  await press(page);
  await hit(page.locator('#new-cancel'));
  await closed('Cancel');
  assert.equal(await dir.inputValue(), '', 'nothing asks for the models of that folder any more');
  await press(page);
  await (width < 700 ? page.touchscreen : page.mouse)[width < 700 ? 'tap' : 'click'](width / 2, 5);
  await closed('a tap outside');

  await press(page);
  await page.locator('#browse').click();
  await page.locator('#picker-list .pk-row').first().waitFor();
  await page.goBack();
  await until(() => over(page), 'new', 'Back closes the picker alone');
  await page.locator('#browse').click();
  await page.locator('#picker-list').getByText('mobile-app').click();
  await until(() => page.locator('#picker-current').innerText(), '/proj/mobile-app', 'the chosen folder');
  await page.locator('#picker-select').click();
  await until(() => over(page), 'new', 'a choice closes the picker');
  assert.deepEqual([await dir.inputValue(), await focus(page)], ['/proj/mobile-app', 'launch']);

  await page.waitForTimeout(650);  // on a phone Launch lies where Select was, and popup.js takes a tap there within 600 ms for the second of two
  page.refusal = 'not a directory: /proj/mobile-app';
  await launch.click();
  await until(() => page.locator('#launch-error').innerText(), page.refusal, 'the refusal');
  assert.deepEqual([await over(page), await dir.inputValue(), await launch.innerText(), await launch.isDisabled(), await focus(page)], ['new', '/proj/mobile-app', 'Launch', false, 'launch']);

  page.refusal = null;
  await launch.click();
  await until(() => over(page), '', 'Launch closes the dialog');
  await until(async () => (await chosen(page)).trim(), 'mobile-app', 'and opens the project');
  const first = page.locator('#home .h-item').first();
  assert.match(await first.innerText(), /New session[^]*Starting…/);
  assert.equal(await page.locator('#chat').isVisible(), false, 'no chat');
  assert.deepEqual(page.posts.map(([path, body]) => [path, body.dir]), Array(2).fill(['/api/launch', '/proj/mobile-app']));
  await page.mouse.move(5, 3);
  page.data = day([run('mobile-app', 'Sorted lists', 'working', 0, { name: 'new-session' }), ...usual]);
  page.says();
  await until(() => page.locator('#home').getByText('Starting…').count(), 0, 'the agent reports it');
  assert.equal(await row(page, 'new-session').count(), 1);
  await page.goBack();
  await until(() => chosen(page), 'All\n3', 'one Back to All');
  assert.deepEqual(page.errors.filter(e => !e.includes('400')), []);
}

/* Held, the plus opens New session with the favorite folders over it. The picker is one height, whatever is in it. */
async function holdsPlus(width) {
  const page = await open(width), box = await page.locator('#new-fab').boundingBox(), size = () => page.locator('#picker .dialog-body').boundingBox();
  await page.evaluate(() => window.cdashHome.go({ tab: '/proj/infra' }));
  if (width < 700) {
    const touch = await page.context().newCDPSession(page), at = { x: box.x + 20, y: box.y + 20 };
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
    await page.locator('#picker[open]').waitFor();
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } else {
    await page.mouse.move(box.x + 20, box.y + 20); await page.mouse.down();
    await page.locator('#picker[open]').waitFor();
    await page.mouse.up();
  }
  await page.locator('#picker-list .pk-row').first().waitFor();
  await still2(page);
  assert.equal(await over(page), 'new picker', 'letting go closes nothing');
  assert.deepEqual([await page.locator('#picker-tabs [aria-selected="true"]').innerText(), await page.locator('#dir').inputValue(), await page.locator('#picker-list .pk-row').count()], ['Favorites', '/proj/infra', 1]);
  const was = await size();
  for (const name of ['Browse', 'Recents', 'Favorites']) {
    const button = page.locator('#picker-tabs button', { hasText: name });
    await button.click();
    await page.locator('#picker-list .pk-row').first().waitFor();
    await still2(page);
    assert.deepEqual(await size(), was, `${name} is as high as the others`);
    const [b, mark] = [await button.boundingBox(), await page.locator('#picker-tabs').evaluate(e => { const r = e.getBoundingClientRect(), w = parseFloat(getComputedStyle(e, '::before').width); return [r.left + 5 + e.style.getPropertyValue('--at') * (w + 4), w]; })];
    assert.ok(Math.abs(b.x - mark[0]) < 1.5 && Math.abs(b.width - mark[1]) < 1.5, `the mark is under ${name}: ${JSON.stringify([b, mark])}`);
  }
  await page.locator('#picker-list [data-pick]').click();
  await until(() => over(page), 'new', 'a pick leads back to New session');
  assert.deepEqual([await page.locator('#dir').inputValue(), await page.locator('#launch').isDisabled(), page.posts], ['/proj/mobile-app', false, []]);
  await page.goBack();
  await until(() => over(page), '', 'and Back out of it');
  assert.deepEqual(page.errors, []);
}

/* A tapped notification waits for a form that was edited, and only for that one, whichever way it goes. */
async function newAndNotification() {
  await Promise.all([
    ['nothing typed'],
    ['Cancel', page => page.locator('#new-cancel').click()],
    ['Back', page => page.goBack()],
    ['Back twice, from the picker', async page => { await page.goBack(); await until(() => over(page), 'new', 'the first Back'); await page.goBack(); }],
  ].map(async ([how, leave]) => {
    const page = await open(390);
    await press(page);
    if (leave) await page.locator('#dir').fill('/proj/typed');
    if (how.includes('picker')) await page.locator('#browse').click();
    const top = await over(page);
    await page.evaluate(() => window.cdashOpenChat('storefront-guest-login'));
    if (leave) {
      await rested(page);
      assert.deepEqual([await over(page), await page.locator('#dir').inputValue(), await page.locator('#chat').isVisible()], [top, '/proj/typed', false], 'what was typed stays');
      await leave(page);
    }
    await until(() => page.locator('#chat').isVisible(), true, `${how}: then the chat`);
    assert.equal(await over(page), '');
    await page.goBack();
    await shut(page, 'one Back');
    assert.equal(await page.evaluate(() => Object.keys(history.state).includes('new')), false);
  }).concat((async () => {
    const page = await open(1280);
    await row(page, 'storefront-guest-login').click();
    await press(page);
    await page.locator('#dir').fill('/proj/typed');
    await news(page, day(usual.filter(s => s.name !== 'storefront-guest-login')));
    assert.equal(await page.locator('#chat').isVisible(), true);
    await page.goBack();
    await shut(page, 'its session ended under the form');
  })()));
}

/* Who types does not wait: Enter launches at once, with the model chosen last, whether or not the folder's own list is there. */
async function fastEnter() {
  const mine = MODELS[3], page = await open(1280), model = () => page.locator('#model .cb-current').innerText(), launched = () => page.posts.at(-1)?.[1];
  await tab(page, 'storefront').click();
  await page.locator('#new-fab').focus();
  const held = async () => { for (let i = 0; i < 12; i++) { await page.keyboard.down('Enter'); await page.waitForTimeout(30); } await page.keyboard.up('Enter'); };  // as a keyboard repeats it
  await held();
  assert.deepEqual([await over(page), page.posts], ['new', []], 'a held Enter on the plus opens the dialog, and launches nothing');
  await page.keyboard.press('Escape');
  await until(() => over(page), '', 'Escape');
  await page.keyboard.press('Enter');
  await held();
  await until(() => page.posts.length, 1, 'Enter right after the dialog opened, held: one');
  assert.equal(launched().dir, '/proj/storefront');
  await until(() => over(page), '', 'it is closed, and stays so');

  await page.waitForTimeout(500);  // the plus is deaf for that long after a launch
  await press(page);
  await page.locator('#model .cb-trigger').click();
  await page.locator('#model li', { hasText: mine.label }).click();
  await page.locator('#effort .cb-trigger').click();
  await page.locator('#effort li', { hasText: 'as-careful' }).click();
  await page.locator('#new-cancel').click();
  await until(() => over(page), '', 'Cancel');

  let arrive;
  page.models = { '/proj/mobile-app': new Promise(r => { arrive = r; }), '/proj/api-gateway': MODELS.slice(0, 3) };
  await tab(page, 'api-gateway').click();
  await press(page);
  await until(model, 'Claude Sonnet 5.5', 'a project without that model');
  await page.locator('#dir').fill('/proj/mobile-app');
  await page.keyboard.press('Enter');
  await until(() => page.posts.length, 2, 'Enter right after a path was pasted');
  assert.deepEqual(launched(), { dir: '/proj/mobile-app', model: mine.value, variant: 'as-careful-as-it-gets-and-slow' });
  await until(() => over(page), '', 'it is closed again');
  await page.waitForTimeout(500);
  await press(page);
  assert.equal(await model(), mine.label, 'shown while the list is on its way');
  arrive(MODELS);
  await rested(page);
  assert.deepEqual([await model(), await page.locator('#effort .cb-current').innerText(), page.errors], [mine.label, 'as-careful-as-it-gets-and-slow', []], 'and when it is there');
}

/* Nothing opens again with Forward, so nothing is to be left there: one Back then goes to All. */
async function forward() {
  await Promise.all([
    ['New session', press, page => page.locator('#new-cancel').click()],
    ['the browser', page => page.locator('#home [data-web]').first().click(), page => page.locator('#browser-close').click()],
    ['a Terminal', page => page.locator('#home [data-term]').first().click(), page => page.locator('#term-close').click()],
  ].map(async ([what, start, close]) => {
    const page = await open(390), step = () => page.evaluate(() => `${navigation.currentEntry.index} ${JSON.stringify(history.state)}`), project = what === 'a Terminal' ? 'infra' : 'storefront';
    await tab(page, project).click();
    const was = await step();
    await start(page);
    await until(async () => (await step()) !== was, true, `${what} is open`);
    await close(page);
    await until(step, was, `${what} is closed`);
    await page.evaluate(() => { window.pops = 0; addEventListener('popstate', () => { window.pops++; }); history.forward(); });
    await until(() => page.evaluate(() => window.pops), 2, `${what}: Forward and back again`);
    assert.equal(await step(), was);
    await page.goBack();
    await until(() => chosen(page), 'All\n3', `${what}: one Back`);
  }));
}

/* Back closes what lies on top and nothing under it; so do its other ways out, and all of them leave the history as it was before. A notification takes it away first, and Forward does not bring it back. */
async function onTop(width) {
  const shell = 'infra-terminal', step = page => page.evaluate(() => `${navigation.currentEntry.index} ${JSON.stringify(history.state)}`);
  const tops = page => page.evaluate(() => ['#more-menu', '#popup', '#term', '#rename', '#remote', '#chat-sheet', '#schedules', '#schedule'].filter(s => { const e = document.querySelector(s); return e && (e.open ?? !e.hidden); }).join(' '));
  const item = (button, name) => async page => { await page.locator(button).click(); await page.locator('#popup [role=menuitem]', { hasText: name }).click(); };
  const more = async page => page.locator('#more').click(), beside = page => page.mouse.click(width - 6, 700), escape = page => page.keyboard.press('Escape');
  const chat = async page => { await tab(page, 'storefront').click(); await inChat(page, CHECKOUT); page.chats[CHECKOUT]({ t: 'ev', seq: 3, ev: { type: 'assistant', ts: min(12), message: { id: 'm3', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }] } } }); await page.locator('[data-tools]').waitFor(); };
  const list = async page => tab(page, 'storefront').click(), all = async () => {}, past = async page => { await list(page); await page.locator('#home [data-past]').first().click(); await page.locator('#home [data-menu]').waitFor(); };
  const terminal = async page => { await page.locator(`#home [data-term="${shell}"]`).first().click(); await until(() => page.locator('#term-more').isVisible(), true, 'its menu'); };
  const x = id => page => page.locator(id).click();
  await Promise.all([
    ['the ⋯ menu on All', all, more, '#more-menu', [escape, more, beside]],
    ['the ⋯ menu in a project', list, more, '#more-menu', [escape, beside]],
    ['the ⋯ of a past session', past, x('#home [data-menu]'), '#popup', [escape, beside]],
    ['the ⋯ of a chat', chat, x('#chat-more'), '#popup', [escape, beside]],
    ['the ⋯ of a Terminal', terminal, x('#term-more'), '#popup #term', [escape, beside]],
    ['Rename in a chat', chat, item('#chat-more', 'Rename'), '#rename', [escape, x('#rename-close'), x('#rename-cancel'), page => page.mouse.click(5, 5)]],
    ['Rename of a past session', past, item('#home [data-menu]', 'Rename'), '#rename', [escape, x('#rename-close')]],
    ['Remote access', list, async page => { await more(page); await x('#remote-toggle')(page); }, '#remote', [escape, x('#remote-close')]],
    ['Schedules', list, fromMore('#schedules-open'), '#schedules', [escape, x('#schedules-close'), page => page.mouse.click(5, 5)]],
    ['a schedule', async page => { await list(page); await fromMore('#schedules-open')(page); }, x('#schedules-list .pk-main >> nth=1'), '#schedules #schedule', [escape, x('#schedule-close'), page => page.mouse.click(5, 5)]],
    ['Changes', chat, async page => await page.locator('#chat-changes').isVisible() ? x('#chat-changes')(page) : item('#chat-more', 'Changes')(page), '#chat-sheet', [escape, x('#chat-sheet-close')]],
    ['what a tool did', chat, x('[data-tools]'), '#chat-sheet', [escape, x('#chat-sheet-close')]],
  ].map(async ([what, start, show, want, ways]) => {
    const page = await open(width);
    if (what === 'the ⋯ of a Terminal') await news(page, { ...DAYS.usual, running: DAYS.usual.running.map(s => s.name === shell ? { ...s, sid: 'sid-shell' } : s) });
    // A menu's timer can come between the end of a dialog and the step back.
    await page.evaluate(() => { for (const d of document.querySelectorAll('dialog')) d.addEventListener('close', () => window.cdashHome.tidy()); });
    await start(page);
    const was = await step(page), under = await tops(page), opened = async () => { await show(page); await until(() => tops(page), want, `${what} is open`); };
    const closed = async how => { await until(async () => `${await tops(page)} ${await step(page)}`, `${under} ${was}`, `${what}, closed by ${how}: ${under || 'nothing'} on top, and the same step`); };
    await opened();
    await page.goBack();
    await closed('Back');
    await page.goForward().catch(() => {});
    await closed('Back, and then Forward');
    for (const [i, way] of ways.entries()) { await opened(); await way(page); await closed(`its way ${i + 1}`); await page.waitForTimeout(500); }  // the second tap of two does nothing
    await opened();
    await page.evaluate(name => window.cdashOpenChat(name), GUEST);
    await until(async () => `${await tops(page)}|${await page.locator('#chat').isVisible() ? await page.locator('#chat-title').innerText() : ''}`, '|Guest login', `a notification over ${what}`);
    await page.goBack();
    await shut(page, `${what}: one Back closes that chat`);
    assert.deepEqual(page.errors.filter(e => !/404|'dimensions'/.test(e)), [], what);
  }));
}

async function tools() {
  const page = await open(390), wide = await open(1280);
  await row(wide, 'storefront-checkout-v2').click();
  for (const close of [p => p.locator('#logs-close').click(), p => p.goBack(), p => p.mouse.click(5, 5)]) {
    await wide.locator('#more').click();
    await wide.locator('#more-menu').getByText('Logs').click();
    await until(() => wide.locator('#logs').innerText(), 'the first line\nthe second line', 'the logs');
    await close(wide);
    await until(() => over(wide), '', 'the logs are closed');
    assert.equal(await wide.locator('#chat').isVisible(), true, 'and not the chat under them');
  }
  await wide.goBack();
  await shut(wide, 'Back, with no dead step before it');
  assert.deepEqual(wide.errors, []);

  await page.locator('#servers').evaluate(d => d.show()); // as when a server's tab failed to open
  for (const s of ['#home', '#tabs', '#new-fab']) assert.equal(await page.locator(s).isVisible(), false, `${s} under the servers`);
  assert.deepEqual(page.errors, []);
}

/* ---------- Dialogs ---------- */
const DIFF = { repo: true, folder: '/proj/storefront', files: [
  { path: 'src/checkout/a-component-with-a-rather-long-name/useCheckoutForm.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1,2 +1,2 @@\n-  postcode: required,\n+  postcode: fullPostcode,\n   city: required,\n' },
  { path: 'card.png', status: 'modified', additions: null, deletions: null },
] };
const fromMore = id => async page => { await page.locator('#more').click(); await page.locator(id).click(); };
const fromChat = name => async page => { await inChat(page, CHECKOUT); await menuOf(page); await page.locator('#popup [role=menuitem]', { hasText: name }).click(); };
const openChanges = async page => { await inChat(page, CHECKOUT); if (await page.locator('#chat-changes').isVisible()) await page.locator('#chat-changes').click(); else { await menuOf(page); await page.locator('#popup [role=menuitem]', { hasText: 'Changes' }).click(); } };
const boxOf = (page, id) => page.locator(`${id} .dialog-body`).evaluate(e => { const { left, top, width, height, bottom } = e.getBoundingClientRect(); return { left, top, width, height, bottom }; });
/* At the bottom of a phone, in the middle of a window, and with room for a finger. */
async function dialogs(width, height) {
  await Promise.all([
    ['#picker', async page => { await page.locator('#new-fab').click(); await page.locator('#browse').click(); await page.locator('.pk-row').first().waitFor(); }],
    ['#logs-dialog', fromMore('#logs-open')],
    ['#remote', fromMore('#remote-toggle')],
    ['#schedules', async page => { await fromMore('#schedules-open')(page); await page.locator('#schedules-list .pk-row').first().waitFor(); }],
    ['#schedule', async page => { await fromMore('#schedules-open')(page); await page.locator('#schedules-list .pk-main', { hasText: 'Morning' }).press('Enter'); }], // a click there could pass for the second of two in the menu
    ['#rename', fromChat('Rename')],
    ['#chat-settings', async page => { await inChat(page, CHECKOUT); await page.locator('.chat-sub').click(); await page.locator('#chat-set-form').waitFor(); }],
    ['#chat-sheet', async page => { await openChanges(page); await page.locator('.chat-diff-file').first().waitFor(); }],
  ].map(async ([id, show]) => {
    const page = await open(width, { height });
    await show(page);
    await page.locator(id).waitFor(); await still2(page);
    const box = await boxOf(page, id);
    if (width < 720) assert.deepEqual([box.left, box.width, Math.round(box.bottom)], [0, width, height], `${id} is a sheet`);
    else assert.ok(Math.abs(box.left * 2 + box.width - width) < 2 && Math.abs(box.top + box.bottom - height) < 2, `${id} is in the middle: ${JSON.stringify(box)}`);
    assert.ok(box.top >= 15, `${id} leaves some of the page in sight: ${box.top}`);
    assert.deepEqual(await page.locator(id).evaluate(d => {
      const { left, right } = d.getBoundingClientRect(), out = [];
      for (const e of d.querySelectorAll('button, summary, textarea, input, label:has(> [type=checkbox])')) {
        const r = e.getBoundingClientRect(), what = `${e.id || e.className || e.tagName} ${Math.round(r.width)} × ${Math.round(r.height)}`;
        if (!e.checkVisibility() || e.type === 'checkbox') continue;
        if (r.width < 44 || r.height < 44) out.push(`small: ${what}`);
        if (r.left < left || r.right > right) out.push(`sticks out: ${what}`);
      }
      return out;
    }), [], id);
    assert.deepEqual(page.errors, []);
  }));
}
/* Nothing moves under the finger while the changes load, unfold and fold. */
async function oneHeight(width) {
  const page = await open(width);
  let arrive; page.diff = new Promise(r => { arrive = r; });
  await openChanges(page);
  await page.locator('#chat-sheet').waitFor(); await still2(page);
  const before = await boxOf(page, '#chat-sheet'), first = page.locator('.chat-diff-file').first(), lines = first.locator('.chat-diff');
  arrive(DIFF);
  await first.waitFor();
  assert.deepEqual(await boxOf(page, '#chat-sheet'), before, 'loaded');
  const folded = await first.evaluate(e => e.offsetHeight);
  await first.locator('summary').click();
  await lines.waitFor(); await still2(page);
  assert.ok(await first.evaluate(e => e.offsetHeight) > folded + 40, 'its lines are in sight');
  assert.deepEqual(await boxOf(page, '#chat-sheet'), before, 'unfolded');
  await first.locator('summary').click(); await still2(page);
  await until(() => first.evaluate(e => e.offsetHeight), folded, 'folded again');
}

/* ---------- Search ---------- */
const said = page => page.locator('#home [role="status"]').innerText();
const heads = page => page.locator('#home .h-project').allInnerTexts().then(all => all.map(s => s.trim()));
async function find(page, text, says) {
  if (!await page.locator('#search').isVisible()) await page.locator('#find-open').click();
  await page.locator('#search').fill(text);
  await until(() => said(page), says, text);
}

/* The field stands in for the tabs, what is found for the list, and both come back. */
async function searches(width) {
  const page = await open(width), wide = width >= 720, field = page.locator('#search'), shown = () => page.locator('#home [data-chat]').count();
  await tab(page, 'storefront').click();
  if (wide) await row(page, 'storefront-checkout-v2').click();
  await page.locator('#home').evaluate(e => { e.scrollTop = 150; });
  const was = await place(page);
  assert.ok(was > 100, `the list has something to scroll: ${was}`);
  await page.locator('#find-open').click();
  await until(() => page.evaluate(() => document.activeElement.id), 'search', 'the field has the focus');
  assert.equal(await page.locator('#tabs').isVisible(), false, 'in place of the tabs');
  let go;
  page.gate = new Promise(done => { go = done; });
  await page.keyboard.type('draft');
  assert.equal(await said(page), 'Searching…', 'at once');
  assert.ok(await shown() > 1, 'over the last list');
  await until(() => page.asked.at(-1), 'draft', 'the query goes to the agent');
  await page.mouse.move(200, 400);
  go();
  await until(() => said(page), '2 matches', 'what was asked for does not wait for the mouse');
  assert.deepEqual([await heads(page), await shown(), page.limits], [['mobile-app', 'docs-site'], 1, [20]]);
  assert.equal(await page.locator('#chat').isVisible(), wide, 'an open chat stays');
  if (wide) { await page.locator('#chat-close').click(); await shut(page, 'the ×'); assert.equal(await said(page), '2 matches', 'and the results without it'); }
  await row(page, 'mobile-app-offline-drafts').click();
  await until(() => page.evaluate(() => window.cdashHome.where().chat), 'mobile-app-offline-drafts', 'a result opens as its row does');
  await page.goBack();
  await shut(page, 'Back');
  assert.deepEqual([await said(page), await field.inputValue()], ['2 matches', 'draft'], 'to the results');
  await page.goBack();
  await until(() => page.locator('#tabs').isVisible(), true, 'Back closes the field');
  await until(() => page.asked.at(-1), '', 'and ends the search');
  assert.deepEqual([await chosen(page), await said(page), await place(page)], ['storefront', '', was], 'to the list, where it was');

  await find(page, 'zebra', 'No matches');
  assert.equal(await page.locator('#home').innerText(), 'No matches');
  await field.fill('');
  assert.deepEqual([await said(page), await row(page, 'storefront-guest-login').count()], ['', 1], 'the usual list is back at once');
  await find(page, 'draft', '2 matches');
  await page.locator('#search-clear').click();
  await until(() => page.locator('#tabs').isVisible(), true, 'the button closes it too');
  await find(page, 'draft', '2 matches');
  await page.locator('#home .h-project button').last().click();
  await until(() => chosen(page), 'docs-site', 'a heading opens the tab');
  assert.equal(await field.isVisible(), false);
  assert.deepEqual(page.errors, []);
}

/* As long as the agent has never answered the page says so, also under a search. */
async function unreached() {
  const page = await open(390), words = () => page.locator('#home').evaluate(e => [getComputedStyle(e, '::before').content, e.innerText].join(' '));
  page.offline = true;
  await page.reload();
  await until(words, '"Can’t reach the agent. Retrying…" ', 'the message');
  await scriptError(page, 'a script failed');
  assert.equal(await words(), '"Can’t reach the agent. Retrying…" ', 'also after a script error');
  await page.locator('#find-open').click();
  await page.locator('#search').fill('ferry');
  await until(words, '"Can’t reach the agent. Retrying…" Searching…', 'and that it looks');
  page.offline = false;
  await page.evaluate(() => dispatchEvent(new Event('online')));
  await until(words, 'none No matches', 'then the answer alone');
  await page.locator('#search-clear').click();
  await until(() => page.locator('#home .h-item').count().then(n => n > 9), true, 'and the list');
}

/* The connection goes. The title line says how old the list is, what turned stands still, and nothing else changes its place. */
const topLine = async page => await page.locator('.health').isVisible() ? page.locator('.health').innerText() : '';
const turning = page => page.evaluate(() => document.getAnimations().map(a => a.animationName).filter(name => ['h-turn', 'chat-spin', 'chat-caret'].includes(name)).sort().join(' '));
const scriptError = (page, message) => page.evaluate(message => { const broken = document.createElement('script'); broken.textContent = `throw Error(${JSON.stringify(message)})`; document.body.append(broken); }, message);
const later = (page, minutes) => page.clock.setFixedTime(Date.now() + minutes * 60_000);  // timers go on
async function outOfDate(width, theme) {
  const page = await open(width, { theme }), look = what => process.env.SHOTS && page.screenshot({ path: join(process.env.SHOTS, `gone-${width}-${theme}-${slug(what)}.png`) });
  const places = () => page.evaluate(() => ['#title > img', '#server', '.topbar', '#tabs', '#tabs [aria-selected="true"]', '#home', '#home .h-item', '#find-open', '#more'].map(s => { const r = document.querySelector(s).getBoundingClientRect(); return `${s} ${r.left} ${r.top} ${r.height}`; }).join());
  const list = () => page.locator('#home').evaluate(e => [e.innerText, ...[...e.querySelectorAll('.h-mark')].map(m => `${m.className} ${getComputedStyle(m).color}`)].join('\n'));
  let answered;
  page.gate = new Promise(done => { answered = done; });
  await page.reload();
  await until(() => topLine(page), 'Connecting…', 'before the first answer');
  await look('connecting');
  page.lose(); answered();
  await until(() => topLine(page), 'Disconnected', 'the first answer fails');
  await look('disconnected');
  await page.back();
  await page.locator('#home .h-item').first().waitFor();
  await page.locator('#home [data-past]').first().waitFor();
  assert.equal(await topLine(page), '');
  const were = await places(), had = await list();
  assert.match(await turning(page), /h-turn/);

  const from = Date.now();
  page.lose();
  await until(() => topLine(page), 'Disconnected', 'the live socket closed');
  assert.ok(Date.now() - from < 5000, `after ${Date.now() - from} ms`);
  assert.equal(await turning(page), '', 'nothing works any more, as far as the page knows');
  await later(page, 3);
  await page.evaluate(() => { dispatchEvent(new Event('offline')); window.cdashHome.update(); });
  await until(() => topLine(page), 'Updated 3m ago', 'its age');
  for (const text of ['Updated 3m ago', 'Updated 59m ago', 'Disconnected']) assert.ok(await page.locator('#health-label').evaluate((e, text) => { const was = e.textContent; e.textContent = text; const whole = e.scrollWidth <= e.clientWidth; e.textContent = was; return whole; }, text), `"${text}" is not cut`);
  assert.equal(await list(), had, 'the rows as they were, with their times and colours');
  assert.equal(await places(), were, 'and in their places');
  assert.deepEqual(await page.evaluate(sticking), []);
  await look('out of date');

  page.gate = new Promise(done => { answered = done; });  // or the next answer would take its place
  await page.back();
  await scriptError(page, 'a field is missing in what the agent sent, and more '.repeat(5));
  await until(async () => (await topLine(page)).slice(0, 7), 'Error: ', 'a script error');
  const { whole, title, cut } = await page.locator('.health').evaluate(e => { const label = e.lastElementChild; return { whole: label.textContent, title: e.title, cut: label.scrollWidth > label.clientWidth }; });
  assert.deepEqual([title, cut, whole.length > 200], [whole, true, true], 'cut, and whole in its title');
  assert.equal(await turning(page), '', 'the agent is as gone as before');
  assert.equal(await places(), were, 'with an error');
  await look('script error');

  answered();
  await until(() => topLine(page), '', 'the agent answers again');
  assert.equal((await page.evaluate(() => document.getAnimations().filter(a => a.animationName === 'h-turn').map(a => a.currentTime))).reduce((all, t) => all.add(t), new Set()).size, 1, 'the arcs turn on, in step');
}

/* The same in a chat: its own line says it, and what it knew last does not go on. */
async function chatGone() {
  const page = await open(1280), stands = () => page.locator('#chat-state').innerText(), banner = page.locator('#chat-banner');
  await inChat(page, CHECKOUT);
  page.chats[CHECKOUT]({ t: 'ev', seq: 3, ev: { type: 'assistant', ts: min(12), message: { id: 'm3', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }] } } });
  page.chats[CHECKOUT]({ t: 'delta', id: 'm4', text: 'The first half of' });
  await page.locator('.chat-text.streaming').waitFor();
  assert.match(await turning(page), /chat-caret.*chat-spin/);
  const was = await stands();
  assert.match(was, /12m/);
  page.lose();
  await until(() => banner.innerText(), 'Reconnecting…', 'its line');
  assert.doesNotMatch(await turning(page), /chat/, 'the spinner and the caret stand still');
  await later(page, 3);
  await page.waitForTimeout(1100);  // the time counts once a second
  assert.equal(await stands(), was);
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, 'gone-chat.png') });
  await page.back();
  await until(() => banner.isVisible(), false, 'connected');
  await until(stands, was.replace('12m', '15m'), 'the time goes on');
  assert.match(await turning(page), /chat-spin/);
}

/* Shown again after three hours: the list does not look live before the agent has answered, and an answer in time says nothing. */
async function shownAgain() {
  const page = await open(390), time = () => row(page, CHECKOUT).locator('.h-time').innerText(), hide = hidden => page.evaluate(hidden => { Object.defineProperty(document, 'hidden', { configurable: true, value: hidden }); document.dispatchEvent(new Event('visibilitychange')); }, hidden);
  await page.evaluate(() => { window.said = []; new MutationObserver(() => window.said.push(document.querySelector('#health-label').textContent)).observe(document.querySelector('#health-label'), { childList: true }); });
  const said = () => page.evaluate(() => [...new Set(window.said.splice(0))].filter(text => text !== 'Connected').join());
  await until(() => page.asked.length > 1, true, 'the live connection has had it ask once more');
  await page.waitForTimeout(100);
  assert.equal(await time(), '12m');
  let answered;
  await hide(true);
  page.gate = new Promise(done => { answered = done; });
  await later(page, 180);
  await hide(false);
  await page.evaluate(() => window.cdashHome.update());
  assert.deepEqual([await time(), await said()], ['12m', ''], 'at first');
  await until(() => topLine(page), 'Updated 3h ago', 'its age');
  assert.deepEqual([await time(), await turning(page)], ['12m', '']);
  answered();
  await until(() => topLine(page), '', 'answered');
  assert.deepEqual([await time(), await turning(page) !== ''], ['3h', true]);
  await hide(true);
  await said();
  await later(page, 360);
  await hide(false);
  await until(time, '6h', 'answered at once');
  await page.waitForTimeout(1200);
  assert.equal(await said(), '', 'and nothing was said of its age');
}

/* The browser goes offline and on again while the chat's socket looks open. Whether it lives, only a new one can tell. */
async function chatRedials() {
  const page = await open(1280), banner = page.locator('#chat-banner'), says = () => banner.isVisible().then(on => on ? banner.innerText() : ''), input = page.locator('#chat-input'), log = page.locator('#chat-log');
  const sent = () => page.sent.filter(f => f.t === 'send').map(f => f.text).join(), offline = on => page.context().setOffline(on);
  page.states[DRAFTS] = { waiting: false, asks: [] };  // its card comes later: it closes the field
  await inChat(page, DRAFTS);
  page.chats[DRAFTS]({ t: 'ev', seq: 3, ev: { type: 'assistant', ts: min(5), message: { id: 'm3', content: [{ type: 'text', text: 'One more line.\n\n'.repeat(60) }] } } });
  // Sent and not heard of yet, one refused, one half typed; one answer picked and one half typed; and scrolled up.
  await input.fill('Is it done?');
  await input.press('Enter');
  await input.fill('Then stop');
  await input.press('Enter');
  await until(sent, 'Is it done?,Then stop', 'both are sent');
  const [first, second] = page.sent.filter(f => f.t === 'send');
  page.chats[DRAFTS]({ t: 'ack', cid: second.cid, status: 'refused', error: 'busy' });
  await input.fill('Half a');
  page.states = {};
  page.chats[DRAFTS](state({ working: false, waiting: true, asks: [CARD] }));
  await page.waitForTimeout(650);  // a new card takes no answer at once
  await page.locator('#chat-cards .chat-card-opt').first().click();
  await page.locator('.chat-card-other').fill('Neither');
  await log.evaluate(e => { e.scrollTop = 300; });
  await page.waitForTimeout(100);
  const stands = () => page.evaluate(() => [document.querySelector('#chat-input').value, ...[...document.querySelectorAll('#chat-cards .chat-card-opt')].map(b => b.getAttribute('aria-pressed') ?? b.className), document.querySelector('.chat-card-other').value, document.activeElement.className, document.querySelector('#chat-log').scrollTop, ...[...document.querySelectorAll('.chat-user')].map(e => e.innerText)].join(' | '));
  const was = await stands();
  assert.match(was, /Half a.*Neither \| chat-card-other \| 300 .*Is it done\?\s+Sending….*Then stop\s+Not sent: busy/s);

  // An agent on this device: the browser is offline, and it answers all the same.
  const dialled = page.dials;
  await offline(true);
  await until(() => page.dials, dialled + 1, 'the chat asks whether that is so');
  await until(says, '', 'and is connected');
  assert.deepEqual([await turning(page).then(all => all.includes('chat')), await page.locator('#chat.away').count(), await stands()], [false, 0, was]);
  await offline(false);
  await until(() => page.dials, dialled + 2, 'online again, it asks anew');
  await until(says, '', 'and is connected');

  // Any other: no new one comes about. The one in use is heard while it lives, and does not make the chat look live.
  const old = page.chats[DRAFTS];
  page.offline = true;
  await offline(true);
  await until(says, 'Offline', 'its line');
  old({ t: 'delta', id: 'm9', text: 'A last wo' });
  await until(() => log.innerText().then(text => text.includes('A last wo')), true, 'its last word');
  assert.equal(await says(), 'Offline');
  page.offline = false;
  await offline(false);
  await until(says, '', 'the network is back, and so is the chat');
  assert.equal(await stands(), was, 'what was typed, picked, not sent and scrolled');
  assert.equal(sent(), 'Is it done?,Then stop', 'nothing is sent twice');
  page.chats[DRAFTS]({ t: 'ev', seq: 4, ev: { type: 'user', uuid: 'u4', ts: min(0), cid: first.cid, message: { content: first.text } } });
  await until(() => page.locator('.chat-user', { hasText: 'Is it done?' }).allInnerTexts().then(all => all.join()), 'Is it done?', 'the one that was on its way is there once');

  // An answer that was lost with its socket can be given again.
  await page.locator('.chat-card').getByText('Submit').click();
  await until(() => page.locator('.chat-card-note').innerText(), 'Sending…', 'answered');
  page.lose();
  await page.back();
  await until(() => page.locator('.chat-card').getByText('Submit').isEnabled(), true, 'the card is open still, with what was picked');
  assert.equal(await page.locator('.chat-card-other').inputValue(), 'Neither');
}

/* The agent answers a message on the socket that sent it, and on no other. `cut`: that one is lost before; or else a new one is dialled beside it, and the answers come while it is in use still. */
async function underWay(cut) {
  const page = await open(1280), input = page.locator('#chat-input'), says = () => page.locator('#chat-banner').innerText(), holds = id => ({ id: `h-${id}`, cid: cid[id], text: id });
  const cid = {}, rows = () => page.locator('#chat-log .chat-user').allInnerTexts().then(all => all.slice(1).map(text => text.replace(/\s+/g, ' ')));
  page.states[GUEST] = { working: false };
  await page.clock.install();
  await inChat(page, GUEST);
  for (const text of ['Refused', 'Done', 'Held', 'Removed', 'Sent', 'Nowhere']) {
    await input.fill(text);
    await input.press('Enter');
    await until(() => page.sent.some(f => f.text === text), true, `${text} is sent`);
    cid[text] = page.sent.find(f => f.text === text).cid;
  }
  if (cut) page.lose();
  else {
    let greets;
    page.hello = new Promise(done => { greets = done; });
    const old = page.chats[GUEST];
    await page.evaluate(() => { for (const type of ['offline', 'online']) dispatchEvent(new Event(type)); });
    await until(() => page.lines.size, 2, 'one beside the one in use');
    for (const [id, status, more] of [['Refused', 'refused', { error: 'busy' }], ['Done', 'done'], ['Held', 'held', { id: 'h-Held' }], ['Removed', 'held', { id: 'h-Removed' }], ['Sent', 'sent']]) old({ t: 'ack', cid: cid[id], status, ...more });
    old(state({ held: [holds('Held'), holds('Removed')] }));
    await until(() => rows().then(String), 'Refused Not sent: busy Edit Dismiss,Sent,Nowhere Sending…', 'the answers count');
    assert.equal(await says(), 'Reconnecting…', 'and do not say that the network is there');
    page.states[GUEST] = { held: [holds('Held')] };
    greets();
  }
  page.states[GUEST] = { held: [holds('Held')] };
  if (cut) await page.back();
  await until(says, '', 'connected');
  const now = page.chats[GUEST];
  now({ t: 'ev', seq: 3, ev: { type: 'user', uuid: 'u3', ts: min(0), cid: cid.Sent, message: { content: 'Sent' } } });
  const unheard = cut ? ['Refused', 'Done', 'Removed', 'Nowhere'] : ['Nowhere'], stand = what => String([...(cut ? [] : ['Refused Not sent: busy Edit Dismiss']), 'Sent', ...unheard.map(text => `${text} ${what}`)].sort());
  const sorted = () => rows().then(all => String(all.sort()));
  await until(sorted, stand('Sending…'), 'at first');
  assert.equal(await page.locator('#chat-held').innerText().then(text => text.replace(/\s+/g, ' ')), 'Held Held Send now Edit Remove', 'the one that is held, once');
  await page.clock.runFor(8500);
  assert.equal(await sorted(), stand('Sending…'), 'for 10 s');
  await page.clock.runFor(2000);
  await until(sorted, stand('Not confirmed Edit Send again Dismiss'), 'and then');
  now(state({ working: false }));
  await until(() => page.locator('#chat-held').innerText(), '', 'removed elsewhere');
  assert.deepEqual([await page.locator('#chat-go').innerText(), await page.locator('.chat-end').isVisible()], ['Send', true], 'the chat rests');
  now({ t: 'ev', seq: 4, ev: { type: 'user', uuid: 'u4', ts: min(0), cid: cid.Nowhere, message: { content: 'Nowhere' } } });
  await until(() => rows().then(all => all.filter(text => /Nowhere/.test(text)).join()), 'Nowhere', 'it did arrive');
  assert.equal(page.sent.filter(f => f.t === 'send').length, 6, 'nothing is sent twice');
  assert.equal(page.lines.size, 1, 'one socket is left');
}

/* Beside an agent on this device nothing is cut short by a network that comes and goes: a side question, an upload, what is being written. */
async function checkedOnly() {
  const page = await open(1280), sheet = page.locator('#chat-sheet'), flap = () => page.evaluate(() => { for (const type of ['offline', 'online']) dispatchEvent(new Event(type)); }), file = name => ({ name, mimeType: 'text/plain', buffer: Buffer.from('a') });
  const of = t => page.sent.filter(f => f.t === t), chips = () => page.locator('.chat-att').evaluateAll(all => all.map(e => e.innerText.replace(/\s+/g, ' ')).join()), ask = async text => {
    await page.locator('#chat-input').fill('/btw ');
    await page.locator('#chat-input').press('Enter');
    await page.locator('.chat-aside-q').fill(text);
    await sheet.getByText('Ask', { exact: true }).click();
    await sheet.getByRole('button', { name: 'Ask anyway' }).click();
    await until(() => of('aside').at(-1)?.text, text, 'asked');
  };
  await inChat(page, CHECKOUT);
  const old = page.chats[CHECKOUT];
  old({ t: 'delta', id: 'm5', text: 'One ' });
  await page.evaluate(() => { const read = Blob.prototype.arrayBuffer; Blob.prototype.arrayBuffer = async function () { await new Promise(done => { window.read = done; }); return read.call(this); }; });
  await page.locator('#chat-file').setInputFiles([file('a.txt'), file('b.txt')]);
  await until(() => of('upload').length, 1, 'the first file is announced');
  await ask('Why two?');
  old({ t: 'aside', id: of('aside')[0].id, text: 'Because one ' });
  const dialled = page.dials;
  let greets;
  page.hello = new Promise(done => { greets = done; });
  await flap();
  await until(() => page.lines.size, 2, 'one beside the one in use');
  old({ t: 'delta', id: 'm5', text: 'two ' });
  await until(() => page.locator('.chat-text.streaming').innerText().then(text => text.trim()), 'One two', 'it is heard');
  greets();
  await until(() => page.locator('#chat-banner').isVisible(), false, 'connected');
  const now = page.chats[CHECKOUT];
  now({ t: 'delta', id: 'm5', text: 'three' });
  old({ t: 'delta', id: 'm5', text: 'three' });  // both have it
  await page.evaluate(() => window.read());
  await until(() => page.by.get('data') === page.by.get(of('upload')[0]), true, 'what is in it goes by the same socket');
  old({ t: 'uploaded', ref: of('upload')[0].ref, id: 'f1', name: 'a.txt', size: 1, kind: 'file' });
  await until(() => of('upload').length, 2, 'the second file');
  assert.ok(page.by.get(of('upload')[0]) !== page.by.get(of('upload')[1]), 'which goes with the new one');
  await page.evaluate(() => window.read());
  now({ t: 'uploaded', ref: of('upload')[1].ref, id: 'f2', name: 'b.txt', size: 1, kind: 'file' });
  old({ t: 'aside', id: of('aside')[0].id, text: 'is not enough.', done: true });
  await until(() => sheet.innerText().then(text => /Because one is not enough\.\s*$/.test(text)), true, 'the whole answer');
  await until(() => page.lines.size, 1, 'and the old one goes');
  assert.deepEqual([await page.locator('.chat-text.streaming').innerText(), /failed|lost/i.test(await chips()), page.dials], ['One two three', false, dialled + 1]);

  // Closed while it is asked elsewhere, the question is cancelled there.
  await page.locator('#chat-sheet-close').click();
  await ask('And three?');
  await flap();
  await until(() => page.dials, dialled + 2, 'asked again');
  await until(() => page.locator('#chat-banner').isVisible(), false, 'connected');
  assert.equal(page.lines.size, 2);
  await page.locator('#chat-sheet-close').click();
  await until(() => page.lines.size, 1, 'the old one goes');
  assert.equal(page.by.get(of('aside_cancel')[0]), page.by.get(of('aside')[1]));

  // A chat that was closed or changed meanwhile leaves none behind.
  await page.evaluate(() => { dispatchEvent(new Event('online')); document.querySelector('#chat-close').click(); });
  await until(() => page.lines.size, 0, 'closed');
  await inChat(page, CHECKOUT);
  await page.evaluate(name => { dispatchEvent(new Event('online')); window.cdashOpenChat(name); dispatchEvent(new Event('online')); }, GUEST);
  await until(() => page.lines.size, 1, 'changed');
  assert.deepEqual(page.errors, []);
}

/* What is owed for too long is given up, and with it the socket. */
async function neverAnswered() {
  const page = await open(1280), says = () => page.locator('#chat-banner').innerText(), flap = () => page.evaluate(() => { for (const type of ['offline', 'online']) dispatchEvent(new Event(type)); }), gone = (line, how) => { page.lines.delete(line); line.close(how); };
  await page.clock.install();
  await inChat(page, DRAFTS);
  await page.clock.runFor(1000);  // a new card takes no answer at once
  await page.locator('#chat-cards .chat-card-opt').first().click();
  await page.locator('.chat-card').getByText('Submit').click();
  await until(() => page.locator('.chat-card-note').innerText(), 'Sending…', 'answered');
  await flap();
  await until(() => page.sent.filter(f => f.t === 'focus').length, 2, 'a new one is in use');
  await until(says, '', 'connected');
  await page.clock.runFor(8000);
  assert.deepEqual([page.lines.size, await page.locator('.chat-card-note').innerText()], [2, 'Sending…'], 'the answer can still come');
  await page.clock.runFor(2500);
  await until(() => page.locator('.chat-card').getByText('Submit').isEnabled(), true, 'it can be given again');
  await until(() => page.lines.size, 1, 'the old one goes');

  page.states[DRAFTS] = { working: false, waiting: false, asks: [] };
  page.chats[DRAFTS](state(page.states[DRAFTS]));
  await page.locator('#chat-input').fill('/btw ');
  await page.locator('#chat-input').press('Enter');
  await page.locator('.chat-aside-q').fill('Why two?');
  await page.locator('#chat-sheet').getByText('Ask', { exact: true }).click();
  await page.locator('#chat-sheet').getByRole('button', { name: 'Ask anyway' }).click();
  await until(() => page.sent.some(f => f.t === 'aside'), true, 'asked');
  await flap();
  await until(() => page.sent.filter(f => f.t === 'focus').length, 3, 'a new one is in use');
  await page.clock.runFor(55_000);
  assert.deepEqual([page.lines.size, /Answering…$/.test(await page.locator('#chat-sheet').innerText())], [2, true], 'one that thinks for long');
  await page.clock.runFor(6000);
  await until(() => page.locator('#chat-sheet').innerText().then(text => /Connection lost\. Ask again\.$/.test(text)), true, 'but not for ever');
  await until(() => page.lines.size, 1, 'the old one goes');
  await page.locator('#chat-sheet-close').click();

  // The one in use dies while the new one is dialled: that one is waited for, and no third is dialled.
  let greets;
  page.hello = new Promise(done => { greets = done; });
  const dialled = page.dials;
  await flap();
  await until(() => page.lines.size, 2, 'one beside the one in use');
  gone([...page.lines][0]);
  await page.clock.runFor(3000);
  assert.deepEqual([await says(), page.dials], ['Reconnecting…', dialled + 1]);
  greets();
  await until(says, '', 'connected');

  // The session ends, and nobody is left to say what became of a message.
  await page.locator('#chat-input').fill('Too late');
  await page.locator('#chat-input').press('Enter');
  await until(() => page.sent.at(-1).text, 'Too late', 'sent');
  gone([...page.lines][0], { code: 4000 });
  await until(says, 'This session has ended.', 'its line');
  assert.match(await page.locator('.chat-user').last().innerText(), /^Too late\s+Not confirmed/);
  await flap();
  await page.clock.runFor(3000);
  assert.deepEqual([page.dials, page.lines.size, page.errors], [dialled + 1, 0, []]);
}

/* While the chat says that it has no connection nothing goes to its old socket, however open that looks: what is typed stays. */
async function saysOffline() {
  const page = await open(1280), banner = page.locator('#chat-banner'), line = () => banner.isVisible().then(on => on ? banner.innerText() : ''), input = page.locator('#chat-input'), frames = () => page.sent.map(f => f.t).filter(t => t !== 'focus').join();
  const refused = async (what, press) => { await page.evaluate(() => { document.querySelector('#toast').textContent = ''; }); await press(); await until(() => says(page), 'Offline', what); assert.equal(frames(), '', what); };
  page.states[GUEST] = { working: false };
  await inChat(page, GUEST);
  const old = page.chats[GUEST];
  await until(() => page.sent.length > 0, true, 'it says who is there');
  page.sent = [];
  page.offline = true;
  await page.context().setOffline(true);
  await until(line, 'Offline', 'its line');
  assert.equal(page.lines.size, 1, 'the old one looks open');
  await input.fill('Typed on the train');
  await refused('a message', () => input.press('Enter'));
  assert.equal(await input.inputValue(), 'Typed on the train');
  assert.equal(await page.locator('#chat-log .chat-user', { hasText: 'Typed on the train' }).count(), 0);
  await page.locator('#chat-close').click();
  await row(page, GUEST).click();
  await until(() => input.inputValue(), 'Typed on the train', 'and closing the chat loses nothing');
  await page.locator('#chat-close').click();

  // The same for Stop, and for a message that the agent holds: it would be there and in the field.
  page.offline = false;
  await page.context().setOffline(false);
  page.states[GUEST] = { working: true, held: [{ id: 'h1', cid: 'elsewhere', text: 'After this' }] };
  await inChat(page, GUEST);
  await until(line, '', 'connected');
  await input.fill('');
  page.sent = [];
  page.offline = true;
  await page.context().setOffline(true);
  await until(line, 'Offline', 'its line');
  await refused('Stop', () => page.locator('#chat-go').press('Enter'));
  await refused('Edit', () => page.locator('#chat-held').getByText('Edit').click());
  assert.deepEqual([await input.inputValue(), await page.locator('#chat-held').innerText().then(text => /After this/.test(text))], ['', true]);

  // An agent on this device answers all the same, and takes messages.
  page.offline = false;
  await until(line, '', 'connected, and the browser is offline still');
  page.states[GUEST] = {};
  page.chats[GUEST](state({ working: false }));
  await until(() => page.locator('#chat-go').innerText(), 'Send', 'the chat rests');
  await input.fill('On this device');
  await input.press('Enter');
  await until(() => page.sent.filter(f => f.t === 'send').map(f => f.text).join(), 'On this device', 'sent');
  assert.ok(page.chats[GUEST] !== old);
}

/* A new socket that opens and never says a word is given up like one that does not open, also beside the one in use. */
async function neverGreets() {
  const page = await open(1280), line = () => page.locator('#chat-banner').innerText(), dies = new Promise(() => {});
  await page.clock.install();
  await inChat(page, CHECKOUT);
  let dialled = page.dials;
  page.hello = dies;
  await page.evaluate(() => { for (const type of ['offline', 'online']) dispatchEvent(new Event(type)); });
  await until(() => page.lines.size, 2, 'one beside the one in use');
  dialled = page.dials;
  await page.clock.runFor(14_000);
  assert.deepEqual([page.dials, await line()], [dialled, 'Reconnecting…'], 'for 15 s');
  page.hello = null;
  await page.clock.runFor(1500);
  await page.clock.runFor(2500);
  await until(() => page.dials, dialled + 1, 'then another is dialled');
  await until(line, '', 'connected');
  await until(() => page.lines.size, 1, 'and only that one is left');
  await page.clock.runFor(20_000);
  assert.deepEqual([page.dials, page.lines.size, await line()], [dialled + 1, 1, ''], 'which stays');
}

/* While no new one comes about, the next try waits longer each time, and the one in use stays. */
async function backsOff() {
  const page = await open(1280), dials = [];
  await inChat(page, CHECKOUT);
  await page.clock.install();
  await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 1000);
  page.offline = true;
  const had = page.dials;
  await page.evaluate(() => dispatchEvent(new Event('offline')));
  await until(() => page.dials, had + 1, 'at once');
  for (let s = 1; s <= 28; s++) {
    const was = page.dials;
    await page.waitForTimeout(30);
    await page.clock.runFor(1000);
    await page.waitForTimeout(30);
    if (page.dials > was) dials.push(s);
  }
  assert.deepEqual([dials, page.lines.size], [[1, 3, 8, 18, 28], 1]);
  page.chats[CHECKOUT]({ t: 'ev', seq: 3, ev: { type: 'user', uuid: 'u3', ts: min(0), message: { content: 'From the desk' } } });
  await page.clock.runFor(100);
  await until(() => page.locator('.chat-user', { hasText: 'From the desk' }).count(), 1, 'it is heard');
}

/* A phone slept for three hours, and the chat's socket died with nobody to say so. */
async function sleptOver() {
  const page = await open(390), says = () => page.locator('#chat-banner').innerText(), stands = () => page.locator('#chat-state').innerText(), hide = hidden => page.evaluate(hidden => { Object.defineProperty(document, 'hidden', { configurable: true, value: hidden }); document.dispatchEvent(new Event('visibilitychange')); }, hidden);
  await inChat(page, CHECKOUT);
  page.chats[CHECKOUT]({ t: 'ev', seq: 3, ev: { type: 'assistant', ts: min(12), message: { id: 'm3', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }] } } });
  await page.locator('.chat-spinner').waitFor();
  const was = await stands(), dialled = page.dials;
  assert.match(was, /12m/);
  assert.match(await turning(page), /chat-spin/);
  await hide(true);
  await hide(false);
  await page.waitForTimeout(300);
  assert.equal(page.dials, dialled, 'not after a moment');
  await hide(true);
  await later(page, 180);
  await page.waitForTimeout(1100);  // the time counts once a second
  let greets;
  page.hello = new Promise(done => { greets = done; });
  await hide(false);
  await until(() => page.dials, dialled + 1, 'the chat asks');
  assert.deepEqual([await stands(), await says()], [was, ''], 'at first');
  await until(says, 'Reconnecting…', 'after a second');
  assert.deepEqual([await stands(), /chat/.test(await turning(page))], [was, false]);
  greets();
  await until(says, '', 'connected');
  await until(stands, was.replace('12m', '3h'), 'the time goes on');
  assert.match(await turning(page), /chat-spin/);
  assert.equal(page.lines.size, 1);
}

/* An agent from before the states: Working and Seen, Earlier from its list, and nothing that it does not know. */
async function olderAgent() {
  const page = await open(1280, { data: { ...DAYS.old, running: DAYS.old.running.map(s => ({ ...s, external: false })) } }), marks = () => page.locator('#home .h-mark').evaluateAll(all => [...new Set(all.map(m => m.ariaLabel))].sort().join());
  assert.equal(await marks(), 'Seen,Terminal,Working');
  assert.deepEqual([await page.locator('#home').innerText().then(text => /needs you/i.test(text)), await page.locator('#tabs :is(.h-count, .h-dot)').count()], [false, 0], 'it does not say who waits, nor that nobody does');
  assert.equal(await page.locator('#home [data-past]').count(), EARLIER.resumable.length, 'Earlier');
  await tab(page, 'storefront').click();
  await until(() => page.locator('#home [data-past]').count(), EARLIER.resumable.filter(s => s.dir === '/proj/storefront').length, 'by folder');
  assert.deepEqual([page.pages, page.live, page.errors], [[], [], []], 'nothing is asked that it does not have');
  await tab(page, 'All').click();
  const none = { ...DAYS.old, running: [], resumable: [] };
  await news(page, none);
  await until(() => page.locator('#home').innerText(), 'No sessions yet. Press +, choose a folder and launch one.', 'no sessions at all');
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, 'older-none.png') });
}

/* With the keyboard alone: from the title through the tabs into a chat, an answer, and back. */
async function byKeyboard(width) {
  const page = await open(width), at = () => page.evaluate(() => { const e = document.activeElement; return e.dataset.key || e.id || e.className || e.tagName; });
  const press = (...keys) => keys.reduce((done, key) => done.then(() => page.keyboard.press(key)), Promise.resolve());
  const tabTo = async (what, key = 'Tab') => { for (let i = 0; i < 20 && await at() !== what; i++) await press(key); assert.equal(await at(), what); };
  await tabTo('server');
  await tabTo('all');
  await press('ArrowRight', 'ArrowRight');
  assert.equal(await at(), 'project:/proj/mobile-app');
  await press('Enter');
  await tabTo(`session:${DRAFTS}`);
  await press('Enter');
  await page.locator('#chat .chat-card-opt').first().waitFor();
  await page.waitForTimeout(650);  // a new card takes no answer at once
  for (let i = 0; i < 30 && !await page.evaluate(() => document.activeElement.matches('.chat-card-opt')); i++) await press('Tab');
  await press('Space');
  for (let i = 0; i < 9 && !await page.evaluate(() => /Submit/.test(document.activeElement.textContent)); i++) await press('Tab');
  await press('Enter');
  await until(() => page.sent.some(f => f.t === 'answer'), true, 'answered');
  await tabTo('chat-close', 'Shift+Tab');
  await press('Enter');
  await shut(page, 'Back');
  await until(at, `session:${DRAFTS}`, 'the focus is on its row again');
  assert.deepEqual(page.errors, []);
}

/* Where the chat lies over the list, nothing behind it can be reached, by Tab or by a screen reader; beside it all can. The focus goes along, in and out. */
async function behindTheChat() {
  const page = await open(390), at = () => page.evaluate(() => { const e = document.activeElement; return e.id || e.dataset.key || e.tagName; }), press = key => page.keyboard.press(key);
  const behind = () => page.evaluate(() => ['.topbar', '#home', '#new-fab'].filter(s => document.querySelector(s).inert).join(' ')), all = '.topbar #home #new-fab';
  const size = async (width, want) => { await page.setViewportSize({ width, height: 844 }); await until(behind, want, `at ${width} px`); };
  await row(page, CHECKOUT).focus();
  await press('Enter');
  await until(at, 'chat-close', 'the focus is in the chat, and brings up no keyboard');
  assert.equal(await behind(), all);
  await page.locator('#chat-log [data-row]').first().waitFor();
  const reached = [];
  for (let i = 0; i < 60; i++) { await press('Tab'); reached.push(await page.evaluate(() => { const e = document.activeElement; return e === document.body || document.querySelector('#chat').contains(e) ? '' : e.id || e.dataset.key; })); }
  assert.deepEqual([...new Set(reached)], [''], 'Tab stays in the chat');
  // What lies on top works on.
  await page.locator('#chat-more').focus();
  await press('Enter');
  await until(() => page.evaluate(() => document.activeElement.role), 'menuitem', 'its ⋯ menu');
  await press('Escape');
  await page.locator('#chat-input').focus();
  await size(720, '');
  assert.equal(await at(), 'chat-input', 'beside the list the focus stays');
  await row(page, GUEST).focus();
  await size(719, all);
  assert.equal(await at(), 'chat-close', 'and not on a row that is covered now');
  await size(1280, '');
  await size(390, all);
  await press('Enter');
  await until(at, `session:${CHECKOUT}`, 'closed, its row has the focus');
  assert.equal(await behind(), '');
  // It closes by itself.
  await press('Enter');
  await until(behind, all, 'open again');
  await news(page, { ...DAYS.usual, running: DAYS.usual.running.filter(s => s.name !== CHECKOUT) });
  await shut(page, 'ended');
  assert.equal(await behind(), '');
  assert.match(await at(), /^session:/);
}

/* Whatever closes the Terminal, the focus is where it came from, or on the next row when that has gone. */
async function terminalFocus() {
  await Promise.all([390, 1280].map(async width => {
    const page = await open(width), at = () => page.evaluate(() => { const e = document.activeElement; return e.id || e.dataset.key || e.tagName; }), shell = page.locator('#home [data-term]').first(), key = await shell.getAttribute('data-key');
    const next = await page.evaluate(key => { const all = [...document.querySelectorAll('#home :is(.h-row, .h-card, .h-quiet)')]; return all[all.findIndex(e => e.dataset.key === key) + 1].dataset.key; }, key);
    const opened = () => until(() => page.locator('#term-more').isVisible(), true, 'the Terminal'), closed = () => until(() => page.locator('#term').isVisible(), false, 'closed');
    for (const [how, close] of [['×', () => page.locator('#term-close').click()], ['Back', () => page.goBack()]]) {
      await shell.focus();
      await page.keyboard.press('Enter');
      await opened();
      await close();
      await closed();
      await until(at, key, `${how}: the row`);
    }
    await page.keyboard.press('Enter');
    await opened();
    await page.locator('#term-more').click();
    await page.locator('#popup [role=menuitem]', { hasText: 'End session' }).press('Enter');
    await page.waitForTimeout(450);
    await page.locator('#popup .armed').press('Enter');
    await closed();
    await until(at, next, 'ended: the next row');
    await inChat(page, CHECKOUT);
    await page.locator('#chat-term').evaluate(b => { b.focus(); b.click(); });
    await until(() => page.locator('#term').isVisible(), true, 'from the chat');
    await page.locator('#term-close').click();
    await closed();
    if (await page.locator('#chat-term').isVisible()) await until(at, 'chat-term', 'its button in the chat');
  }));
}

/* What has the focus keeps it while the lists come, and hands it on when it goes. */
async function focusStays() {
  const page = await open(1280), at = () => page.evaluate(() => document.activeElement.dataset.key ?? document.activeElement.id);
  const others = i => usual.map((r, n) => r.name === CHECKOUT ? { ...r, ...(i % 4 === 3 && { state: 'needs', need: 'reply', needText: `Question ${i}?` }) } : { ...r, lastMessage: `Step ${i}`, state: (n + i) % 3 && r.state ? 'working' : r.state, since: min(((n * 7 + i * 3) % 20) + 1) });
  for (const [what, key] of [[row(page, CHECKOUT), `session:${CHECKOUT}`], [tab(page, 'api-gateway'), 'project:/proj/api-gateway']]) {
    await what.focus();
    for (let i = 0; i < 20; i++) {
      await news(page, day(others(i)));
      assert.equal(await at(), key, `update ${i + 1}`);
    }
  }
  await row(page, CHECKOUT).focus();
  const next = await page.evaluate(() => { const all = [...document.querySelectorAll('#home :is(.h-row, .h-card, .h-quiet)')]; return all[all.indexOf(document.activeElement) + 1].dataset.key; });
  await news(page, day(others(19).filter(r => r.name !== CHECKOUT)));
  assert.equal(await at(), next, 'the row went, and the next one has it');
  assert.deepEqual(page.errors, []);
}

/* Ten questions, left for days. */
async function tenQuestions(width) {
  const page = await open(width, { data: DAYS.waiting }), cards = page.locator('#home .h-card'), more = page.locator('#home [data-more="needs"]');
  assert.deepEqual([await cards.count(), await more.innerText()], [6, '4 more']);
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `ten-${width}.png`) });
  await more.click();
  assert.deepEqual([await cards.count(), await more.innerText()], [10, 'Show fewer']);
  await more.click();
  assert.equal(await cards.count(), 6);
}

/* The app's own page (tauri.localhost), where every request goes through the app: with no agent it says how to get one. */
async function inTheApp() {
  const page = await browsers[0].newPage({ viewport: { width: 390, height: 844 } }), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', r => answer(r, page));
  await page.addInitScript(() => {
    const says = { host_platform: 'android', agent_handoff: { kind: 'curl', source: 'http://127.0.0.1:1/agent', port: 1 }, servers_state: { available: false, local: true, inproc: false, email: null, computers: [], current: null, notice: null } };
    window.__TAURI__ = { core: { invoke: async cmd => { if (cmd in says) return says[cmd]; throw 'connection refused'; } } };
  });
  await page.goto('http://tauri.localhost/');
  await page.locator('#setup').waitFor();
  assert.deepEqual([await page.locator('#setup-title').innerText(), await topLine(page), errors], ['Can’t reach the agent', 'Disconnected', []]);
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, 'app-setup.png') });
}

/* Each project is one block, whatever it holds, with its rows below its name and in columns of 340 px or more. */
async function groups(width) {
  const page = await open(width);
  // One match, fifteen, then one each.
  const one = ['press-kit', 'handbook', 'status-page', 'newsletter'].map((name, i) => past(name, 'Ferry', 500 + i)), many = Array.from({ length: 15 }, (_, i) => past('storefront', `Ferry ${i}`, 501 + i / 100));
  page.past = [...one, ...many];
  await find(page, 'ferry', '19 matches');
  assert.deepEqual(await heads(page), ['press-kit', 'storefront', 'handbook', 'status-page', 'newsletter']);
  const blocks = await page.locator('#home .h-hits > section').evaluateAll(all => all.map(e => {
    const box = e => { const { left, right, top, bottom } = e.getBoundingClientRect(); return { left, right, top, bottom }; };
    return { ...box(e), head: box(e.querySelector('.h-project')), rows: [...e.querySelectorAll('.h-item')].map(box) };
  }));
  for (const [i, a] of blocks.entries()) {
    for (const b of blocks.slice(i + 1)) assert.ok(a.right <= b.left || a.bottom <= b.top + 1, 'no two share a place, and they are read from left to right');
    for (const r of a.rows) assert.ok(r.top >= a.head.bottom - 1 && r.right - r.left >= Math.min(340, width - 28) && r.right <= a.right + 1, 'below its name, wide enough');
    assert.equal(a.rows[0].left, a.head.left, 'the first one right below it');
  }
  const columns = new Set(blocks[1].rows.map(r => r.left)).size, beside = blocks.slice(2).filter(b => b.top === blocks[2].top).length;
  assert.deepEqual([columns, beside], width === 1280 ? [3, 3] : [1, 1], 'the room is used');
  assert.deepEqual([await page.evaluate(sticking), page.errors], [[], []]);
}

/* Show more: on a tap alone, in its place, up to the agent's ceiling. News for the same search moves nothing. */
async function furtherOn(width) {
  const page = await open(width), home = page.locator('#home'), count = () => page.locator('#home [data-past]').count(), button = page.locator('#home [data-more="past"]');
  page.past = Array.from({ length: 130 }, (_, i) => past(NAMES[i % 7], `Ferry ${i}`, 300 + i * 50));
  await find(page, 'ferry', '20+ matches');
  await home.evaluate(e => { e.scrollTop = e.scrollHeight; });
  await page.waitForTimeout(400);  // it would have asked by now
  assert.deepEqual([[...new Set(page.limits)], await count()], [[20], 20], 'not by coming near');  // on a busy machine the same is asked again meanwhile
  const was = await firstSeen(page), had = await page.locator('#home [data-past]').evaluateAll(all => all.map(e => e.dataset.past));
  if (width < 700) await button.tap(); else { await button.focus(); await page.keyboard.press('Enter'); }
  await until(() => said(page), '40+ matches', 'twenty more');
  const is = await firstSeen(page);
  assert.ok(is[0] === was[0] && Math.abs(is[1] - was[1]) <= 1, `nothing on screen has moved: ${was}, then ${is}`);
  const [focused, wanted, above] = await page.evaluate(old => {
    const { top } = document.querySelector('#home').getBoundingClientRect(), fresh = [...document.querySelectorAll('#home [data-past]')].filter(e => !old.includes(e.dataset.past)), i = fresh.findIndex(e => e.getBoundingClientRect().bottom > top);
    return [document.activeElement.dataset.past, fresh[i].dataset.past, i];
  }, had);
  assert.equal(focused, wanted, 'the first new one that is on screen or below it has the focus');
  assert.ok(above > 0, 'others stand above');
  page.offline = true;
  await button.click();
  await until(() => page.locator('#toast').isVisible(), true, 'a failure is a toast');
  assert.deepEqual([await count(), await said(page), await button.count()], [40, '40+ matches', 1], 'and the button stays');
  page.offline = false;
  for (const [n, says] of [[60, '60+ matches'], [80, '80+ matches'], [100, 'The first 100 matches. Type more to find fewer.']]) { await button.click(); await until(() => said(page), says, `${n}`); assert.equal(await count(), n); }
  assert.deepEqual([await button.count(), page.limits.at(-1)], [0, 100]);

  await page.mouse.move(0, 0);
  await home.evaluate(e => { e.scrollTop = 900; });
  await page.waitForTimeout(300);  // the scroll is over
  const before = await firstSeen(page), top = await place(page);
  page.data = day([run('storefront', 'Ferry now', 'working', 0), ...usual]);
  page.says();
  await until(() => row(page, 'storefront-ferry-now').count(), 1, 'one more');
  const after = await firstSeen(page);
  assert.ok(after[0] === before[0] && Math.abs(after[1] - before[1]) <= 1, `nothing on screen has moved: ${before}, then ${after}`);
  assert.ok(await place(page) > top, 'though it stands above');
  let answered;
  page.gate = new Promise(done => { answered = done; });  // or the answer could be there first
  await page.locator('#search').fill('ferry 1');
  await until(() => said(page), 'Searching…', 'a new search');
  assert.equal(await place(page), 0, 'starts at the top');
  answered();
  await until(() => said(page), '20+ matches', 'and with twenty');
  assert.deepEqual([page.limits.at(-1), await place(page)], [20, 0]);
  page.errors = page.errors.filter(e => !e.includes('ERR_FAILED'));
  assert.deepEqual(page.errors, []);
}

/* What can be done to a past session can be done here, and the count follows. */
async function foundWork() {
  const page = await open(1280), at = sid => page.locator(`#home [data-past="${sid}"]`), first = PAST.filter(s => s.displayName.includes('Dark mode')).map(s => s.sid);
  const choose = async (sid, ...names) => { await page.locator(`#home [data-sid="${sid}"][data-menu]`).click(); for (const name of names) { await page.locator('#popup').getByText(name, { exact: true }).click(); await page.waitForTimeout(450); } };
  await find(page, 'dark mode', `${first.length} matches`);
  for (const sid of first.slice(0, 4)) await at(sid).click();
  assert.match(await page.locator('#home .h-item.open').first().innerText(), /Dark mode[^]*The goal was[^]*Resume/);
  assert.ok(!(await page.locator('#home').innerText()).includes('No conversation preview'));
  const last = first.at(-1);
  await at(last).click();
  await choose(last, 'Pin');
  await until(() => at(last).locator('.h-pin').count(), 1, 'pinned at once');
  assert.equal(page.pins.at(-1), last);
  await choose(first[0], 'Hide', 'Sure?');
  await until(() => said(page), `${first.length - 1} matches`, 'one less');
  await choose(first[1], 'Delete forever', 'Delete forever?');
  await until(() => said(page), `${first.length - 2} matches`, 'two less');
  await page.waitForTimeout(1000);  // for a second after a row has gone Resume does nothing
  await page.locator(`#home [data-resume="${first[2]}"]`).click();
  await until(() => said(page), `${first.length - 3} matches`, 'three less');
  await until(() => page.locator('#toast').innerText().then(s => s.split('\n')[0].trim()), 'Dark mode 26 is running', 'the toast');
  assert.deepEqual(page.posts.map(([path]) => path), ['/api/pin', '/api/purge', '/api/delete', '/api/resume']);
  assert.equal(new Set(page.asked.slice(-4)).size, 1, 'the search is asked again');
  await page.locator('#toast button').click();
  await until(() => page.evaluate(() => window.cdashHome.where().chat), 'new-session', 'Open opens its chat');
  assert.deepEqual([await said(page), page.errors], [`${first.length - 3} matches`, []], 'beside the results');

  await page.show('old');
  await find(page, 'dark', 'This agent can’t search yet. Update it to search.');
  await page.locator('#home [data-past]').first().click();
  assert.equal(await page.locator('#home [data-resume]').count(), 1, 'its list stays usable');
}

/* ---------- Earlier ---------- */
const pastRow = (page, i) => page.locator('#home [data-past]').nth(i);
const item = (page, i) => page.locator('#home .h-item', { has: page.locator('[data-past]') }).nth(i);
const lines = row => row.locator('.h-about').evaluate(e => Math.round(e.offsetHeight / parseFloat(getComputedStyle(e).lineHeight)));
// The row at the top of what shows, and where it is.
const firstSeen = page => page.evaluate(() => {
  const { top } = document.querySelector('#home').getBoundingClientRect(), e = [...document.querySelectorAll('#home [data-key]')].find(e => e.getBoundingClientRect().bottom > top);
  return [e.dataset.key, Math.round(e.getBoundingClientRect().top)];
});
const again = running => day([ask('infra', 'New question', 0, 'Go on?'), ask('docs-site', 'Another question', 0, 'Go on?'), ...running]);

/* To the end of All: every past session once, newest first, and nothing moves when something lands above. */
async function wholePast(width) {
  const page = await open(width), home = page.locator('#home'), count = () => page.locator('#home [data-past]').count();
  await until(count, 22, 'the pins and a page');
  await home.evaluate(e => { e.scrollTop = 1500; });
  await page.waitForTimeout(300);  // the scroll is over
  const was = await firstSeen(page), top = await place(page);
  await news(page, again(usual));
  await until(() => page.locator('#home .h-card').count(), 5, 'two questions more');
  const is = await firstSeen(page);
  assert.ok(is[0] === was[0] && Math.abs(is[1] - was[1]) <= 1, `nothing on screen has moved: ${was}, then ${is}`);
  assert.ok(await place(page) > top, 'though something stands above it now');
  for (let end = -1; end !== await count();) {
    end = await count();
    await home.evaluate(e => { e.scrollTop = e.scrollHeight; });
    await until(async () => await count() > end || end === 65, true, `more than ${end}`);
  }
  assert.deepEqual(await page.locator('#home [data-past]').evaluateAll(all => all.map(e => e.dataset.past)), PAST.map(s => s.sid));
  assert.equal(await page.locator('#home [data-more="past"]').count(), 0);
  const nexts = page.pages.filter(q => q.includes('before='));
  assert.deepEqual([nexts.length, new Set(nexts).size], [3, 3], 'each page once');
  await home.evaluate(e => { e.scrollTop = 0; });
  await page.waitForTimeout(300);
  await page.mouse.move(0, 0);
  await news(page, day(usual));
  await until(() => page.locator('#home .h-card').count(), 3, 'the questions have gone');
  assert.equal(await place(page), 0, 'at the very top new things may appear');
  assert.deepEqual(page.errors, []);
}

/* A tap shows all of a past session where it stands, and another folds it. */
async function unfolds(width) {
  const page = await open(width), sid = PAST[3].sid, row = page.locator(`#home [data-past="${sid}"]`), box = page.locator('#home .h-item.open');
  await row.waitFor();
  await row.evaluate(e => { const home = document.querySelector('#home'); home.scrollTop += e.getBoundingClientRect().top - home.getBoundingClientRect().top - 12; });  // on a phone it takes all of the list
  const was = await place(page), tap = () => row.click({ position: { x: 80, y: 20 } });
  assert.equal(await lines(row), 4);
  await tap();
  await still2(page);
  assert.ok(await lines(row) > 4 && await row.locator('.h-about').evaluate(e => e.scrollHeight <= e.clientHeight + 1), 'all of the summary');
  assert.equal(await row.locator('.h-title').evaluate(e => e.scrollWidth <= e.clientWidth), true, 'and of the title');
  assert.equal(await place(page), was, 'the list stays where it is');
  assert.deepEqual((await box.innerText()).split('\n').slice(-6).map(s => s.trim()).filter(Boolean), ['Claude, main', 'Model', 'Opus 5.5', 'Effort', 'High', 'Resume']);
  const small = await box.evaluate(e => [...e.querySelectorAll('button, .cb-trigger')].filter(b => { const r = b.getBoundingClientRect(); return r.width < 44 || r.height < 44; }).map(b => b.className));
  assert.deepEqual(small, [], 'a finger can hit all of it');
  await tap();
  await still2(page);
  assert.deepEqual([await lines(row), await place(page), await page.locator('#home .h-item .h-item').count()], [4, was, 0]);
  // Near the lower edge there is no room: the list goes as far as it must, and nothing of it is under the plus.
  const low = page.locator(`#home [data-past="${PAST[11].sid}"]`);
  await low.evaluate(e => { const home = document.querySelector('#home'), r = e.getBoundingClientRect(); home.scrollTop -= home.getBoundingClientRect().bottom - r.bottom - 90; });
  await low.click({ position: { x: 80, y: 20 } });
  await still2(page);
  const [r, plus, list] = [await box.boundingBox(), await page.locator('#new-fab').boundingBox(), await page.locator('#home').boundingBox()];
  assert.ok(r.y >= list.y && r.y + r.height <= plus.y, `it is at ${r.y}..${r.y + r.height}, the plus at ${plus.y}`);
  assert.deepEqual([await page.evaluate(() => history.state.chat), page.errors], [null, []]);
  await page.evaluate(name => window.cdashOpenChat(name), 'api-gateway-missing-binaries');
  await page.locator('#chat').waitFor();
  assert.deepEqual([await lines(row), await lines(low) > 4], [4, true], 'under or beside a chat too');
}

/* The box grows and shrinks without a jump, the one below it goes along, and what is taken away stands there until it has faded. */
async function glides(width) {
  const page = await open(width), row = page.locator(`#home [data-past="${PAST[3].sid}"]`);
  await row.waitFor();
  await row.evaluate(e => { const home = document.querySelector('#home'); home.scrollTop += e.getBoundingClientRect().top - home.getBoundingClientRect().top - 12; });
  // One click, and then moments of the motion, whatever the speed of this machine: the height of the row, and the gap to what comes next below it.
  const moments = () => page.evaluate(async sid => {
    const item = () => document.querySelector(`[data-past="${sid}"]`).closest('.h-item');
    const look = () => { const e = item(), r = e.getBoundingClientRect(), below = [...document.querySelectorAll('#home .h-past > .h-item')].map(n => n.getBoundingClientRect()).find(n => n.top > r.top + 5 && Math.abs(n.left - r.left) < 5); return [r.height, below.top - r.bottom, e.querySelectorAll('.h-resume').length]; };
    const seen = [look()];
    item().children[0].click();
    const motion = item().getAnimations({ subtree: true });
    for (const a of motion) a.pause();
    for (const ms of [0, 75, 150, 225, 299]) { for (const a of motion) a.currentTime = ms; seen.push(look()); }
    for (const a of motion) a.finish();
    for (let i = 0; i < 100 && document.querySelector('#home .h-item .h-item'); i++) await new Promise(r => setTimeout(r, 20));
    return [...seen, look()];
  }, PAST[3].sid);
  for (const up of [true, false]) {
    const seen = await moments(), sizes = seen.map(([h]) => Math.round(h)), [first, last] = [sizes[0], sizes.at(-1)];
    assert.ok(Math.abs(first - last) > 100 && up === last > first, `${first} to ${last}`);
    assert.deepEqual([sizes[1], Math.abs(sizes[5] - last) <= 1], [first, true], `no jump at either end: ${sizes}`);
    assert.ok(sizes.slice(1, 6).every((h, i, all) => !i || (up ? h > all[i - 1] : h < all[i - 1])), `on and on: ${sizes}`);
    if (width < 700) assert.ok(seen.every(([, gap]) => gap >= 0 && gap <= 12.5), `nothing lies over it: ${seen.map(([, gap]) => Math.round(gap))}`);
    assert.deepEqual(seen.map(s => s[2]), up ? [0, 1, 1, 1, 1, 1, 1] : [1, 1, 1, 1, 1, 1, 0], 'what a fold takes away stands there until its end');
  }
  assert.deepEqual(page.errors, []);
}

/* Resume leaves the list where it is, and says where to find the session. */
async function resumes(width) {
  const page = await open(width), phone = width < 700, title = 'Search page 9', sid = PAST[10].sid, row = page.locator(`#home [data-past="${sid}"]`);
  await row.waitFor();
  await row.evaluate(e => e.scrollIntoView({ block: 'center' }));
  await row.click();
  const button = page.locator('#home [data-resume]');
  // Held, Enter goes on in the next row.
  if (phone) await button.tap(); else { await button.focus(); for (let i = 0; i < 4; i++) await page.keyboard.down('Enter'); await page.keyboard.up('Enter'); }
  assert.equal(await row.count(), 0, 'the row goes at once');
  const toast = page.locator('#toast');
  await until(() => toast.innerText().then(s => s.replace(/\s+/g, ' ')), `${title} is running Open`, 'the toast');
  assert.equal(await page.locator('#home .h-item.open').count(), 0, 'the next one is not unfolded');
  assert.deepEqual(page.posts, [['/api/resume', { sid, model: 'opus', effort: 'high' }]]);
  assert.equal(await page.evaluate(() => document.activeElement.dataset.past), PAST[11].sid, 'the next one has the focus');
  const next = await page.locator(`#home [data-past="${PAST[11].sid}"]`).boundingBox(), list = await page.locator('#home').boundingBox();
  assert.ok(next.y >= list.y && next.y < list.y + list.height, 'and is in sight');
  await until(() => page.locator('#home .h-row.starting').count(), 1, 'it starts in its project');
  assert.match(await page.locator('#home .h-row.starting').innerText(), new RegExp(`${title}[^]*Starting…`));
  const [t, plus] = [await toast.boundingBox(), await page.locator('#new-fab').boundingBox()];
  assert.ok(t.x >= 0 && t.x + t.width <= width && (t.y + t.height <= plus.y || t.x + t.width <= plus.x), 'the toast covers no button');
  if (phone) await toast.locator('button').tap();
  else { await page.keyboard.press('Tab'); assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Open', 'one Tab away'); await page.keyboard.press('Enter'); }
  await until(() => page.evaluate(() => window.cdashHome.where().chat), 'new-session', 'Open opens its chat');
  await until(() => toast.isVisible(), false, 'and the toast goes');
  if (!phone) assert.equal(await page.evaluate(() => document.activeElement.id), 'chat-input', 'the chat has the focus');
  assert.deepEqual(page.errors, []);
}

/* Two unfolded neighbours: when one is resumed the other takes its place, and its Resume that of the first. */
async function neighbours(width) {
  const page = await open(width), phone = width < 700, [a, b] = PAST.slice(7, 9), toast = page.locator('#toast'), resume = s => page.locator(`#home [data-resume="${s.sid}"]`);
  page.slow = 3000;
  for (const s of [b, a]) await page.locator(`#home [data-past="${s.sid}"]`).click();
  await resume(a).evaluate(e => e.scrollIntoView({ block: 'center' }));
  const { x, y, width: w, height: h } = await resume(a).boundingBox(), at = [x + w / 3, y + h / 2], tap = () => phone ? page.touchscreen.tap(...at) : page.mouse.click(...at);
  await page.waitForTimeout(300);  // the scroll is over
  // By the page's own clock, so that on a busy machine the second tap does not come after the second that it is ignored for.
  await page.clock.install();
  await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 1000);
  await tap();
  await page.waitForTimeout(650);  // no double click any more, and that is counted in real time
  await page.clock.runFor(950);
  assert.equal(await page.evaluate(at => document.elementFromPoint(...at).dataset.resume, at), b.sid, 'the same button in the same place');
  await tap();
  await page.waitForTimeout(200);  // a request would have come by now
  assert.deepEqual(page.posts.map(([path, body]) => [path, body.sid]), [['/api/resume', a.sid]], 'the neighbour is not resumed');
  assert.equal(await toast.innerText(), `Starting ${a.displayName.split(' · ')[1]}…`, 'what tells that the first one worked');
  await page.clock.runFor(100);
  await page.clock.resume();
  await until(() => toast.innerText().then(s => s.split('\n')[0].trim()), `${a.displayName.split(' · ')[1]} is running`, 'and then that it runs');
  assert.equal(await resume(b).count(), 1);
  await tap();
  await until(() => page.posts.length, 2, 'later the neighbour is resumed as ever');
  assert.deepEqual(page.errors, []);
}

/* A pinned session from long ago, with everything loaded: refused, it stays; unpinned, it goes where its time puts it. */
async function oldPin() {
  const page = await open(1280), old = PINS[1].sid, home = page.locator('#home'), row = page.locator(`#home [data-past="${old}"]`);
  const sids = () => page.locator('#home [data-past]').evaluateAll(all => all.map(e => e.dataset.past)), all = PAST.map(s => s.sid);
  const choose = async (...names) => { await page.locator('#home [data-menu]').click(); for (const name of names) { await page.locator('#popup').getByText(name, { exact: true }).click(); await page.waitForTimeout(450); } };
  await until(async () => { await home.evaluate(e => { e.scrollTop = e.scrollHeight; }); return (await sids()).length; }, 65, 'all of them');
  await row.click();
  page.refusal = 'The disk is full';
  for (const names of [['Hide', 'Sure?'], ['Delete forever', 'Delete forever?']]) {
    const asked = page.pages.length;
    await choose(...names);
    await until(() => page.locator('#toast').innerText(), page.refusal, 'the refusal');
    await until(() => page.pages.length > asked, true, 'asked for again');
    await until(async () => String(await sids()), String(all), 'pinned and in its place');
  }
  assert.deepEqual([page.posts.map(([path]) => path), page.pins.length], [['/api/purge', '/api/delete'], 2]);
  page.refusal = null;
  await choose('Unpin');
  await until(async () => (await sids()).indexOf(old), 63 - PAST.slice(2).filter(s => s.ts < PINS[1].ts).length + 1, 'where its time puts it');
  assert.equal((await sids()).length, 65);
  page.errors = page.errors.filter(e => !e.includes('400'));
  assert.deepEqual(page.errors, []);
}

/* The ⋯ of a past session, and its pickers, while updates come in. */
async function pastMenus() {
  const page = await open(1280), at = () => page.evaluate(() => document.activeElement.dataset.past), sids = PAST.map(s => s.sid);
  const say = name => page.locator('#popup').getByText(name, { exact: true });
  await until(() => page.locator('#home [data-past]').count(), 22, 'a page');
  for (const [first, sure, path] of [['Hide', 'Sure?', '/api/purge'], ['Delete forever', 'Delete forever?', '/api/delete']]) {
    const i = sids.indexOf(await pastRow(page, 6).getAttribute('data-past'));
    await pastRow(page, 6).click();
    await page.locator('#home [data-menu]').click();
    assert.equal(await page.locator('#popup').innerText(), 'Pin\nRename\nCopy session ID\nHide\nDelete forever');
    await say(first).click();
    await page.waitForTimeout(450);  // the second tap of two is not one of them
    await say(sure).click();
    await until(at, sids[i + 1], `${first}: the next one has the focus`);
    assert.deepEqual(page.posts.at(-1), [path, { sid: sids[i] }]);
    assert.equal(await page.locator(`#home [data-past="${sids[i]}"]`).count(), 0);
    sids.splice(i, 1);
  }
  await pastRow(page, 6).click();
  const list = page.locator('#home .cb-menu').first(), trigger = page.locator('#home .cb-trigger').first();
  await trigger.click();
  await page.mouse.move(640, 5);
  await news(page, again(usual));
  await page.waitForTimeout(600);  // it would have landed by now
  assert.deepEqual([await list.isVisible(), await page.locator('#home .h-card').count()], [true, 3], 'an open list stays, and the update waits');
  await list.getByText('Sonnet 5.5').click();
  await page.mouse.move(640, 5);
  await until(() => page.locator('#home .h-card').count(), 5, 'then it lands');
  assert.deepEqual([await trigger.innerText().then(s => s.split('\n').at(-1)), await list.isVisible()], ['Sonnet 5.5', false]);
  await page.locator('#home [data-menu]').click();
  await say('Pin').click();
  await until(() => pastRow(page, 0).getAttribute('aria-expanded').then(on => on + page.pins.length), 'true3', 'the pinned one stands first, unfolded');
  await page.locator('#home [data-menu]').click();
  await say('Rename').click();
  await page.locator('#rename-name').fill('A better name');
  await page.keyboard.press('Enter');
  await until(() => page.posts.at(-1)[0], '/api/rename', 'the name goes to the agent');
  await until(() => over(page), '', 'the dialog has closed');
  // What leaves the list while it has the focus hands it to the next one.
  await pastRow(page, 0).click();
  await pastRow(page, 2).click();
  const [old, next] = await Promise.all([2, 3].map(i => pastRow(page, i).getAttribute('data-past')));
  assert.equal(old, PINS[1].sid);
  await page.locator('#home [data-menu]').click();
  await say('Unpin').click();
  await until(at, next, 'a session older than what is loaded is unpinned');
  assert.equal(await page.locator('#toast').innerText(), 'Restore a backup is unpinned');
  await pastRow(page, 3).click();
  const [now, then] = await Promise.all([3, 4].map(i => pastRow(page, i).getAttribute('data-past')));
  await page.locator('#home [data-menu]').click();
  await page.mouse.move(640, 5);
  await news(page, day([run('infra', 'Resumed elsewhere', 'working', 0, { sid: now }), ...usual]));
  await page.waitForTimeout(600);  // it would have landed by now
  await page.keyboard.press('Escape');
  await until(at, then, 'a session that runs by now leaves when its menu closes');
  assert.deepEqual(page.errors, []);
}

/* ---------- The panel under the title ---------- */
const STRIP = await readFile(join(ROOT, 'crates/tauri-app/src/strip.js'), 'utf8');
const SERVERS = ['Desktop', 'Laptop', 'A server with a name that is longer than a phone is wide, and then some', 'Build box', 'Old tower', 'Phone'];
// What the app runs after each page load. An `older` one does not know the panel, and draws its tabs into the header.
const app = (page, count, older) => page.evaluate(([code, older]) => {
  const panel = window.cdashPanel;
  if (older) delete window.cdashPanel;
  try { (0, eval)(code); } finally { window.cdashPanel = panel; }
}, [STRIP.replace('__CDASH__', JSON.stringify({ bundled: `${ORIGIN}/`, tabs: SERVERS.slice(0, count).map((name, i) => ({ id: i ? `s${i}` : 'local', name })), current: count ? 'local' : null })), older]);
const FULL = { ...stats, battery: { pct: 84, plugged: true }, disks: [{ mount: '/', freeKb: 612e6, totalKb: 1e9 }, { mount: '/data', freeKb: 1e6, totalKb: 1e9 }], claudeUsage: ['Session', 'Week', 'Opus'].map((short, i) => ({ short, long: short, pct: 34 + 30 * i, resetsAt: new Date(NOW + (i ? i * DAY : 130) * 60_000).toISOString() })), codexUsage: ['Session', 'Week'].map(short => ({ short: `Codex ${short}`, long: short, pct: 8 })) };
const isOpen = page => page.locator('#server').getAttribute('aria-expanded').then(on => on === 'true');
const box = (page, s) => page.locator(s).evaluate(e => { const { left, top, right, bottom } = e.getBoundingClientRect(); return { left, top, right, bottom, high: Math.round(bottom - top) }; });
const still2 = page => page.evaluate(() => Promise.all(document.getAnimations({ subtree: true }).filter(a => a.effect.getComputedTiming().iterations === 1).map(a => a.finished.catch(() => {}))));
// One finger that goes down at the first point and over the others, 16 ms each by its own clock. It stays there, unless it is let `go`.
async function drag(page, points, { go = true } = {}) {
  const cdp = page.cdp ||= await page.context().newCDPSession(page);
  let timestamp = Date.now() / 1000;
  page.touches = (type, ...at) => cdp.send('Input.dispatchTouchEvent', { type, timestamp: timestamp += 0.016, touchPoints: at.map(([x, y], i) => ({ x, y, id: i + 1 })) });
  await page.touches('touchStart', points[0]);
  for (const p of points.slice(1)) await page.touches('touchMove', p);
  if (go) await page.touches('touchEnd');
}
const line = (x, from, to, step) => Array.from({ length: Math.floor(Math.abs(to - from) / step) + 1 }, (_, i) => [x, from + Math.sign(to - from) * step * i]);

/* With real touches on a phone: under the finger, and where it goes when that lets go. */
async function pulls() {
  const page = await open(390, { data: { ...DAYS.usual, stats: FULL } }), lift = () => page.touches('touchEnd'), high = async () => (await box(page, '.p-fold')).high;
  await app(page, 3);
  const TOP = 54, steps = () => page.evaluate(() => history.length), before = await steps();
  await page.evaluate(() => { window.sameLoad = true; });
  // Slowly, on the name itself.
  await drag(page, [...line(80, 28, 48, 4), ...line(80, 60, 180, 20), ...line(80, 182, 188, 2)], { go: false });
  const pulled = await high(), handle = await box(page, '.p-grab');
  assert.ok(pulled >= 138 && pulled <= 154, `a finger 160 px down has pulled out ${pulled}`);  // the browser keeps the first 15 px to itself
  assert.ok(Math.abs(handle.bottom - (TOP + pulled)) <= 1, 'the handle stands at the lower edge');
  assert.ok((await box(page, '#panel-servers a >> nth=0')).bottom <= handle.top, 'a short pull shows the first server');
  assert.equal(await isOpen(page), false);
  const full = await page.locator('.p-fold').evaluate(e => { const was = e.style.height; e.style.height = ''; const all = e.offsetHeight; e.style.height = was; return all; });
  await lift(); await still2(page);
  assert.deepEqual([await isOpen(page), await high(), await steps()], [pulled / full > 0.25, pulled / full > 0.25 ? full : 0, before + (pulled / full > 0.25)], `let go at ${pulled} of ${full}`);
  if (await isOpen(page)) { await page.goBack(); await still2(page); }
  // Let go early, up again in the middle, and a flick.
  await drag(page, [...line(80, 28, 78, 10), ...line(80, 80, 88, 2)]); await still2(page);
  assert.deepEqual([await isOpen(page), await high()], [false, 0], 'let go early it rolls back');
  await drag(page, [...line(200, 28, 588, 80), ...line(200, 588, 68, 40), [200, 66]]); await still2(page);
  assert.deepEqual([await isOpen(page), await high()], [false, 0], 'pushed up again it stays closed');
  const found = page.locator('#find-open'), { x, y } = await found.boundingBox();
  await drag(page, [[x + 22, y + 22], [x + 22, y + 40], [x + 22, y + 70]]); await still2(page);
  assert.deepEqual([await isOpen(page), await high(), await page.locator('#find').isVisible()], [true, full, false], 'a flick opens it, and the button under it is not tapped');
  // Pushing up closes it: from its middle, and by its handle.
  const middle = Math.min(500, TOP + full - 60);
  await page.locator('.p-in').evaluate(e => { e.scrollTop = e.scrollHeight; });
  await drag(page, line(200, middle, middle - 200, 40)); await still2(page);
  assert.deepEqual([await isOpen(page), await high()], [false, 0], 'pushed up');
  await until(() => page.evaluate(() => 'panel' in history.state), false, 'its step has gone');
  await found.tap();
  await until(() => page.locator('#find').isVisible(), true, 'a tap on Search is still one');
  await page.goBack();
  await page.locator('#server').tap(); await still2(page);
  assert.equal(await isOpen(page), true, 'a tap on the name');
  await drag(page, line(195, TOP + full - 17, TOP + full - 17 - full * 0.6, 50)); await still2(page);
  assert.equal(await isOpen(page), false, 'by its handle');
  // With the search open what is typed no longer goes there.
  await found.tap(); await page.locator('#search').waitFor();
  await drag(page, line(80, 28, 268, 40)); await still2(page);
  assert.deepEqual([await isOpen(page), await focus(page)], [true, 'server'], 'a pull takes the focus from the search field');
  await page.goBack(); await until(() => page.evaluate(() => 'panel' in history.state), false, 'closed'); await page.goBack();
  await until(() => page.locator('#find').isVisible(), false, 'the search is closed'); await still2(page);
  // A second finger, and a turned phone.
  for (const [how, stop] of [['a second finger', () => page.touches('touchStart', [80, 88], [200, 400])], ['a turned phone', () => page.setViewportSize({ width: 844, height: 390 })], ['a cancelled touch', () => page.touches('touchCancel')]]) {
    await drag(page, line(80, 28, 88, 12), { go: false });
    await stop(); await still2(page);
    await until(high, 0, `${how} leaves it closed`);
    if (how !== 'a cancelled touch') await lift();
    await page.setViewportSize({ width: 390, height: 844 });
  }
  assert.deepEqual([await page.evaluate(() => window.sameLoad), page.errors], [true, []], 'the page was not loaded again');
}

/* By the name, with a mouse, a finger or a key, and the ways out. */
async function panelOpens(width, height) {
  const page = await open(width, { height, data: { ...DAYS.usual, stats: FULL } }), name = page.locator('#server'), hit = l => (width < 700 ? l.tap() : l.click());
  const tapName = async () => { await page.waitForTimeout(550); await hit(name); };  // the second tap of two does nothing
  const closed = async how => { await until(() => isOpen(page), false, how); await still2(page); assert.equal((await box(page, '.p-fold')).high, 0, how); await until(() => focus(page), 'server', `${how}: the name has the focus`); await until(() => page.evaluate(() => 'panel' in history.state), false, `${how}: no step is left`); };
  assert.match(await page.locator('#title').innerText(), /^\s*RC Dashboard\s*$/);
  await app(page, 6);
  assert.match(await page.locator('#title').innerText(), /^\s*Desktop\s*$/);
  assert.equal(await page.getByRole('button', { name: 'Desktop, servers and usage' }).count(), 1);
  assert.equal(await page.getByRole('link', { name: 'Laptop' }).count(), 0, 'closed, nothing in it is read out');
  const ways = [['Back', () => page.goBack()], ['Escape', () => page.keyboard.press('Escape')], ['a tap outside', () => (width < 700 ? page.touchscreen.tap(width / 2, height - 6) : page.mouse.click(width - 40, height - 40))], ['the current server', () => hit(page.locator('#panel-servers [aria-current]'))], ['the name', tapName]];
  for (const [i, [how, leave]] of ways.entries()) {
    if (i % 2) { await name.focus(); await page.keyboard.press('Enter'); } else await tapName();
    await until(() => isOpen(page), true, 'open');
    await still2(page);
    await leave();
    await closed(how);
    assert.equal(await page.locator('#chat').isVisible(), false, `${how} opens nothing under it`);
    if (how !== 'Back') continue;
    await page.goForward();
    await until(() => page.evaluate(() => 'panel' in history.state), false, 'Forward leaves its step');
    assert.equal(await isOpen(page), false, 'and opens nothing');
  }
  await tapName(); await until(() => isOpen(page), true, 'open again'); await still2(page);
  const { left, top, right, bottom, high } = await box(page, '.p-fold'), title = await box(page, '#server');
  if (width < 720) assert.deepEqual([left, top, right], [0, 54, width], 'as wide as the phone, under the title line');
  else assert.ok(right - left === 344 && top >= title.bottom - 1 && Math.abs(left - title.left) < 60, `a box below the name: ${left}, ${top}, ${right}`);
  assert.ok(bottom <= height - 23, `it ends at ${bottom} of ${height}`);
  for (const a of await page.locator('#panel-servers a').all()) assert.ok((await a.boundingBox()).height >= 44, 'large enough for a finger');
  const wide = await page.locator('#panel').evaluate(e => [...e.querySelectorAll('.p-in, .p-in *')].filter(x => x.scrollWidth > x.clientWidth + 1 && getComputedStyle(x).overflowX !== 'hidden' && x.clientWidth).map(x => x.className || x.tagName));
  assert.deepEqual(wide, [], 'nothing sticks out');
  // It scrolls to its end, and an update leaves it there.
  const inner = page.locator('.p-in'), [all, seen] = await inner.evaluate(e => [e.scrollHeight, e.clientHeight]);
  if (height < 700) assert.ok(all > seen, `all of it cannot fit into ${height} px`);
  // The handle's fade says that there is more below, and only then.
  const fades = () => page.evaluate(() => getComputedStyle(document.querySelector('.p-grab')).boxShadow !== 'none');
  if (width < 720) assert.equal(await fades(), all > seen, 'a fade above the handle');
  await inner.evaluate(e => { e.scrollTop = 40; });
  await page.locator('#panel-servers a').nth(1).focus();
  const at = await inner.evaluate(e => e.scrollTop);
  page.data = { ...page.data, stats: { ...FULL, cpuPct: 97 } };  // also for a poll that comes in between
  await page.evaluate(d => window.cdashPanel.stats(d), page.data.stats);
  await until(async () => (await page.locator('#panel-usage').innerText()).includes('97%'), true, 'the new number');
  assert.deepEqual([await inner.evaluate(e => e.scrollTop), await page.evaluate(() => document.activeElement.textContent.trim()), (await box(page, '.p-fold')).high], [at, 'Laptop', high], 'in place');
  await inner.evaluate(e => { e.scrollTop = e.scrollHeight; });
  if (width < 720) await until(fades, false, 'none at the end');
  assert.ok(await page.locator('.p-meter').last().evaluate(e => { const r = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(r.left + 5, r.bottom - 4)); }), 'the last value can be scrolled into sight');
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `panel-${width}x${height}.png`) });
  // Long labels stay whole, with the number on their first line.
  await page.evaluate(d => window.cdashPanel.stats(d), { ...FULL, disks: [1, 2].map(n => ({ mount: `/mnt/backup-drive-${n}`, freeKb: 3e6, totalKb: 1e9 })), codexUsage: ['Session', 'Week'].map(short => ({ short: `Codex GPT-5.3-Codex-Spark ${short}`, long: short, pct: 95 })) });
  const cut = await page.locator('.p-meter').evaluateAll(all => all.filter(e => { const [name, value] = e.children; return name.scrollWidth > name.clientWidth || Math.abs(name.getBoundingClientRect().top - value.getBoundingClientRect().top) > 1; }).map(e => e.textContent));
  assert.deepEqual(cut, [], 'labels that are cut');
  // What opens from elsewhere closes it, and Back does not open it again.
  await page.evaluate(() => window.cdashOpenChat('storefront-checkout-v2'));
  await page.locator('#chat').waitFor();
  assert.equal(await isOpen(page), false);
  await page.goBack();
  await shut(page, 'Back');
  assert.equal(await isOpen(page), false);
  assert.deepEqual(page.errors, []);
}

/* Tab goes from the name through the panel; behind its end it closes. The ⋯ menu and a pull do not lie on each other. */
async function panelKeys() {
  const page = await open(1280, { data: { ...DAYS.usual, stats: FULL } });
  await app(page, 2);
  await page.locator('#server').focus();
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => !document.querySelector('#panel').contains(document.activeElement)), true, 'closed, Tab passes it');
  await page.locator('#server').press('Enter');
  for (const want of ['Desktop', 'Laptop']) { await page.keyboard.press('Tab'); assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), want); }
  await page.keyboard.press('Tab');
  await until(() => isOpen(page), false, 'behind its end');
  assert.equal(await page.evaluate(() => document.activeElement.closest('#tabs') !== null), true, 'the focus goes on');
  await page.locator('#server').click(); await page.locator('#more').click();
  await until(async () => `${await isOpen(page)} ${await page.locator('#more-menu').isVisible()}`, 'false true', 'the menu takes its place');
  await page.locator('#logs-open').click();
  await page.locator('#logs-dialog').waitFor();
  await page.goBack();
  await until(async () => `${await page.locator('#logs-dialog').isVisible()} ${await isOpen(page)}`, 'false false', 'Back from the logs');
  await page.locator('#home [data-chat="storefront-checkout-v2"]').click();
  await page.locator('#chat').waitFor();
  await page.locator('#server').click(); await still2(page);
  assert.ok(await page.evaluate(() => document.elementFromPoint(900, 500).id === 'panel-veil'), 'the veil lies over the chat too');
  await page.keyboard.press('Escape');
  await until(() => isOpen(page), false, 'Escape');
  assert.equal(await page.locator('#chat').isVisible(), true, 'Escape closes the panel and not the chat');
  // While the Servers dialog stands in for the dashboard no server is on screen, and its own link leads back.
  await page.locator('#chat-close').click(); await shut(page, 'the ×');
  await page.evaluate(() => document.querySelector('#servers').show());
  await until(() => page.locator('#server').innerText(), 'Servers', 'the name');
  await page.locator('#server').click(); await still2(page);
  assert.equal(await page.locator('#panel-servers [aria-current]').count(), 0);
  await page.locator('#panel-servers a').first().click();
  await until(() => page.evaluate(() => location.hash), '#local', 'the link is followed');
  assert.equal(await isOpen(page), false);
}

/* The second tap of two presses nothing that the first one uncovered. `ms` lie between them. The first one is beside what lies over the page, or on a button that `closes`: two checks, as one takes too long. */
async function twoTaps(ms, closes) {
  const wide = await open(1280, { data: { ...DAYS.usual, stats: FULL } }), phone = await open(390, { data: { ...DAYS.usual, stats: { ...stats, claudeUsage: [] } } }), went = [];
  await wide.clock.install(); await phone.clock.install();
  const middle = async l => { const b = await l.boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };
  // By the page's own clock, so that a busy machine does not make them slower. What fades has gone by the second one, unless that comes at once.
  const twice = async (page, [x, y]) => {
    await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 1000);
    for (const clickCount of [1, 2]) {
      if (page === phone) await page.touchscreen.tap(x, y); else { await page.mouse.move(x, y); await page.mouse.down({ clickCount }); await page.mouse.up({ clickCount }); }
      if (clickCount > 1) break;
      if (page === phone || ms > 80) await still2(page);
      // The last picture of a Terminal, browser or chat slides away over the page, and takes the taps until then.
      // Chromium counts a finger's taps by real time: later than 300 ms the second one says 1, as it may on iOS.
      if (page === phone) { await page.waitForTimeout(400); await until(() => page.evaluate(([x, y]) => document.elementFromPoint(x, y) === document.documentElement, [x, y]), false, 'it slides away'); }
      await page.clock.runFor(ms);
    }
    await page.clock.resume();
  };
  // What a tap that went through has done since the last time, and all as it was again. `beside`: whether the wide window still has its chat.
  const quiet = async (what, beside = true) => {
    await Promise.all([wide, phone].map(page => page.waitForTimeout(200)));
    const open = await wide.locator('#chat').isVisible(), dialogs = await wide.locator('dialog[open]').count();
    const did = [wide.sent.some(f => f.t === 'stop') && 'stopped', wide.posts.length + phone.posts.length && 'posted', tabs && 'opened a tab', open !== beside && `${open ? 'opened' : 'closed'} the chat`, await phone.locator('#chat').isVisible() && 'opened a chat', dialogs && 'a dialog is open'].filter(Boolean);
    if (did.length) went.push(`${what}: ${did.join(', ')}`);
    wide.sent = []; wide.posts = []; phone.posts = []; tabs = 0;
    if (!open) { await row(wide, 'storefront-checkout-v2').click(); await wide.locator('#chat').waitFor(); }
  };
  let tabs = 0;
  for (const page of [wide, phone]) page.context().on('page', () => tabs++);
  const link = await middle(wide.locator('#home .h-item a[data-claude]').nth(4));
  await row(wide, 'storefront-checkout-v2').click();
  await wide.locator('#chat-go', { hasText: 'Stop' }).waitFor();
  const stop = await middle(wide.locator('#chat-go')), arrow = await middle(phone.locator('#home .h-item a[data-claude]').nth(4)), shut = await middle(wide.locator('#chat-close'));

  await app(wide, 3); await app(phone, 2);
  const nothing = () => assert.deepEqual(went, [], 'what the second tap did');
  if (!closes) {
    for (const [name, at] of [['Stop', stop], ['the ×', shut]]) { await wide.locator('#server').click(); await still2(wide); await twice(wide, at); await quiet(`the panel over ${name}`); }
    await phone.locator('#server').tap(); await still2(phone);
    assert.equal(await phone.evaluate(([x, y]) => document.elementFromPoint(x, y).id, arrow), 'panel-veil', 'the arrow is beside the panel');
    await twice(phone, arrow); await quiet("the panel over a row's arrow");
    await phone.emulateMedia({ reducedMotion: 'reduce' });
    await phone.locator('#server').tap(); await twice(phone, arrow); await quiet('without motion');
    await phone.emulateMedia({ reducedMotion: 'no-preference' });
    await drag(phone, line(80, 28, 268, 40)); await still2(phone); await twice(phone, arrow); await quiet('after a pull');

    // The ⋯ menus. One of a row that is unfolded, over its own Resume.
    const menu = async page => { const old = item(page, 3); await old.locator('[data-past]').click(); await old.locator('.h-menu').click(); await page.locator('#popup').waitFor(); return old; };
    await menu(wide); await twice(wide, stop); await quiet('the menu over Stop');
    const old = await menu(phone), [x, y] = await middle(old.locator('.h-resume'));
    await twice(phone, [x - 60, y]); await quiet('the menu over Resume');

    // Beside a dialog.
    for (const [what, button] of [['New session', '#new-fab'], ['the logs', '#logs-open']]) {
      if (button === '#logs-open') await wide.locator('#more').click();
      await wide.locator(button).click(); await wide.locator('dialog[open]').waitFor(); await still2(wide);
      await twice(wide, stop); await quiet(`${what} over Stop`);
    }
    await wide.evaluate(() => window.cdashAttach.view('/icon.svg')); await wide.locator('#chat-viewer[open]').waitFor();
    await twice(wide, stop); await quiet('an image over Stop');
    return nothing();
  }

  // The buttons that close: what they are on is moved until they lie over the arrow of a row.
  const uncovers = async (page, button, at, beside) => {
    const on = page.locator('dialog, #chat, #term, #browser').filter({ has: page.locator(button) });
    await page.locator(button).waitFor(); await still2(page);
    const [x, y] = await middle(page.locator(button));
    await on.evaluate((e, by) => { e.style.translate = by; }, `${at[0] - x}px ${at[1] - y}px`);
    await page.locator('#home').evaluate(e => { e.scrollTop = 0; });  // as it was when `at` was taken
    await twice(page, at);
    const under = await page.evaluate(([x, y]) => { const e = document.elementFromPoint(x, y); return e.closest('a[data-claude]') ? '' : e.outerHTML.slice(0, 80); }, at);
    if (under) went.push(`${button} uncovers no arrow but ${under}`);
    await on.evaluate(e => { e.style.translate = ''; });
    await quiet(`${button} over an arrow, ${page === phone ? 'phone' : 'wide'}`, beside);
  };
  await uncovers(wide, '#chat-close', link, false);
  const opens = [
    ['#logs-close', async () => { await phone.locator('#more').tap(); await phone.locator('#logs-open').tap(); }],
    ['#new-cancel', () => phone.locator('#new-fab').tap()],
    ['#rename-cancel', () => phone.evaluate(() => document.querySelector('#rename').showModal())],
    ['#term-close', () => phone.locator('#home [data-term]').first().tap()],
    ['#browser-close', () => phone.locator('#home [data-web]').first().tap()],
    ['#chat-close', () => row(phone, 'storefront-checkout-v2').tap()],
  ];
  for (const [button, open] of opens) { await open(); await uncovers(phone, button, arrow); }

  // The folder picker lies over New session, and beside it is Launch.
  await phone.locator('#new-fab').tap(); await phone.locator('#dir').fill('/proj/storefront'); await still2(phone);
  const launch = await middle(phone.locator('#launch'));
  await phone.locator('#browse').tap(); await phone.locator('#picker[open]').waitFor(); await still2(phone);
  await twice(phone, launch); await quiet('the folder picker over Launch');
  const left = await phone.evaluate(([x, y]) => [document.querySelector('#picker').open, document.querySelector('#new').open, document.querySelector('#dir').value, document.elementFromPoint(x, y).id].join(), launch);
  if (left !== 'false,true,/proj/storefront,launch') went.push(`after the folder picker: ${left}`);
  await phone.locator('#new-cancel').press('Enter');

  // A schedule opens over the list, with a closed run where its row was.
  for (const page of [wide, phone]) {
    page.schedules = { otherAgent: false, broken: [], schedules: Array.from({ length: 9 }, (_, i) => schedule(`${i}b1b2c3d`, `Job ${i}`, { runs: SCHEDULES.schedules[0].runs.slice(3) })) };
    await page.evaluate(() => window.cdashSchedules.open());
    const rows = page.locator('#schedules-list .pk-main');
    await rows.nth(4).press('Enter'); await still2(page);
    const at = await middle(page.locator('#schedule-runs .pk-main').nth(1));
    await page.locator('#schedule-close').press('Enter'); await still2(page);
    if (!await page.evaluate(([x, y]) => document.elementFromPoint(x, y).closest('#schedules-list .pk-main'), at)) went.push('no row of the schedules lies over that run');
    await twice(page, at);
    if (!await page.locator('#schedule').evaluate(d => d.open)) went.push('the schedule did not stay open');
    for (let i = 0; i < 2; i++) await page.keyboard.press('Escape');
    await quiet(`a row of the schedules over a run, ${page === phone ? 'phone' : 'wide'}`);
  }
  nothing();
}

/* Stop stands where Send was as soon as the message goes. */
async function sendTwice() {
  const name = 'storefront-guest-login', idle = { working: false };
  await Promise.all([390, 1280].map(async width => {
    const page = await open(width), go = page.locator('#chat-go'), input = page.locator('#chat-input');
    const did = () => page.sent.map(f => f.t).filter(t => t === 'send' || t === 'stop').join(' ');
    const tap = async () => { const b = await go.boundingBox(), at = [b.x + b.width / 2, b.y + b.height / 2]; await (width < 720 ? page.touchscreen.tap(...at) : page.mouse.click(...at)); };
    page.states[name] = idle;
    await row(page, name).click();
    await page.locator('#chat-log [data-row]').first().waitFor();
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 1000);
    const say = async () => { page.sent = []; page.chats[name](state(idle)); await page.clock.runFor(1000); await input.fill('Go on'); await tap(); await until(did, 'send', 'the message goes'); assert.equal(await go.innerText(), 'Stop'); };
    await say();
    await page.clock.runFor(350);
    await tap();
    await page.clock.runFor(200);
    assert.equal(did(), 'send', 'the second tap of two');
    await page.clock.runFor(100);
    await tap();
    await until(did, 'send stop', 'a tap that is meant');
    for (const [how, stop] of [['Enter', () => input.press('Enter')], ['a script', () => go.evaluate(b => b.click())], ['Enter on it', () => go.press('Enter')]]) {
      if (how === 'Enter' && width < 720) continue;  // a new line there
      await say();
      await stop();
      await until(did, 'send stop', `${how} stops at once`);
    }
    assert.deepEqual(page.errors, []);
  }));
}

/* Only that place waits, and only for a moment: elsewhere the next tap counts at once, also while the panel's veil fades. */
async function elsewhere() {
  const page = await open(390, { data: { ...DAYS.usual, stats: { ...stats, claudeUsage: [] } } }), chat = page.locator('#chat'), logs = page.locator('#logs-dialog');
  const { x, y, height } = await row(page, 'storefront-checkout-v2').boundingBox(), tap = () => page.touchscreen.tap(x + 90, y + height / 2);
  const opens = async what => { await tap(); await until(() => chat.isVisible(), true, what); await page.goBack(); await until(() => chat.isVisible(), false, 'Back'); };
  const showLogs = async () => { await page.locator('#more').tap(); await page.locator('#logs-open').tap(); await logs.waitFor(); await still2(page); };
  await app(page, 2);
  await page.locator('#server').tap(); await still2(page);
  // The fade is held as it is after 60 ms, however slow the machine is.
  await page.evaluate(() => { const veil = document.querySelector('#panel-veil'); veil.addEventListener('transitionrun', () => { window.fade = veil.getAnimations().map(a => { a.pause(); a.currentTime = 60; return a; }); }, { once: true }); });
  await page.touchscreen.tap(60, 830);
  await until(() => page.evaluate(() => window.fade?.length > 0), true, 'the veil fades');
  assert.equal(await isOpen(page), false);
  await opens('a row beside the tap that closed the panel');
  await page.evaluate(() => { for (const a of window.fade) a.play(); });
  await showLogs();
  await page.locator('#logs-close').tap(); await opens('a row, right after the × of the logs');
  await showLogs();
  await logs.evaluate((e, to) => { e.style.translate = `0 ${to - e.getBoundingClientRect().top}px`; }, y + height + 60);
  await tap(); await until(() => logs.isVisible(), false, 'beside the logs');
  await page.waitForTimeout(650);
  await opens('the same place, later');
}

/* The phone is turned with the panel open beside a chat, which then covers all: the panel goes, and its step too. */
async function turned() {
  const page = await open(844, { height: 390, data: { ...DAYS.usual, stats: FULL } });
  await app(page, 3);
  await row(page, 'storefront-checkout-v2').click(); await page.locator('#chat').waitFor();
  await page.locator('#server').click(); await still2(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await until(() => isOpen(page), false, 'under the chat it closes');
  await until(() => page.evaluate(() => 'panel' in history.state), false, 'with its step');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => Boolean(document.activeElement.closest('#chat'))), true, 'the focus is in the chat');
  await page.goBack();
  await shut(page, 'the first Back');
}

/* What stands in the title line never lies on each other. */
async function titleLine(width) {
  const page = await open(width, { data: { ...DAYS.usual, stats: undefined } }), name = page.locator('#server');
  const steps = {
    'nothing to show': async () => assert.equal(await name.isVisible(), false, 'plain text'),
    'usage only': () => page.evaluate(d => window.cdashPanel.stats(d), FULL),
    'a long name': () => page.evaluate(tabs => window.cdashPanel.servers({ bundled: '/', tabs, current: 'x' }), [{ id: 'x', name: SERVERS[2] }, { id: 'y', name: 'Laptop' }]),
    'an error': () => page.evaluate(() => { document.querySelector('#health').className = 'dot bad'; document.querySelector('#health-label').textContent = 'Agent unreachable'; }),
    'an older app': async () => { await page.evaluate(() => { window.cdashPanel.servers(null); document.querySelector('#health').className = 'dot ok'; }); await app(page, 6, true); assert.match(await page.locator('#title').innerText(), /^\s*RC Dashboard\s*$/); },
  };
  for (const [what, step] of Object.entries(steps)) {
    await step();
    const boxes = await page.evaluate(() => [...document.querySelectorAll('#title > img, #title > span, #server, #cdash-strip, .tabs-wrap, .health, #find-open, #more')].map(e => [e.id || e.className || e.tagName, e.getBoundingClientRect()]).filter(([, r]) => r.width && r.height).map(([id, r]) => ({ id, l: r.left, t: r.top, r: r.right, b: r.bottom })));
    for (const [i, a] of boxes.entries()) {
      assert.ok(a.l >= 0 && a.r <= width, `${what}: ${a.id} from ${a.l} to ${a.r}`);
      for (const b of boxes.slice(i + 1)) assert.ok(a.r <= b.l + 1 || b.r <= a.l + 1 || a.b <= b.t + 2 || b.b <= a.t + 2, `${what}: ${a.id} lies on ${b.id}: ${JSON.stringify([a, b])}`);
    }
    if (what === 'usage only') assert.ok(await name.locator('span').evaluate(e => e.scrollWidth <= e.clientWidth), 'its own name is not cut');
    if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `title-${width}-${slug(what)}.png`) });
  }
}

/* ---------- The chat's bar, its cards and the end of a session ---------- */
const CHECKOUT = 'storefront-checkout-v2', DRAFTS = 'mobile-app-offline-drafts', BINARIES = 'api-gateway-missing-binaries', GUEST = 'storefront-guest-login';
const says = page => page.locator('#toast').innerText();
const inChat = async (page, name) => {
  await page.evaluate(name => window.cdashOpenChat(name), name);
  await until(() => page.locator('#chat-title').innerText(), page.data.running.find(r => r.name === name).displayName.split(' · ')[1], 'the title');
  await page.locator('#chat-log [data-row]').first().waitFor();
};
const bar = page => page.locator('.chat-bar button').evaluateAll(all => all.filter(b => b.checkVisibility() && b.id !== 'chat-chip').map(b => {
  const r = b.getBoundingClientRect(), { left, width } = b.closest('#chat').getBoundingClientRect();
  return { id: b.id.slice(5), text: b.innerText.trim(), name: b.getAttribute('aria-label') || b.textContent.trim(), title: b.title, l: r.left, r: r.right, big: r.width >= 44 && r.height >= 44, inside: r.left >= left && r.right <= left + width };
}).sort((a, b) => a.l - b.l));
const menuOf = async (page, button = '#chat-more') => { await page.locator(button).click(); await page.locator('#popup').waitFor(); return page.locator('#popup > *').evaluateAll(all => all.map(e => `${e.textContent}${e.ariaDisabled === 'true' || e.disabled ? ' (off)' : ''}`).filter(Boolean)); };
const popupOpen = page => page.locator('#popup').isVisible();
const TASKS = [{ id: 'a1', kind: 'agent', title: 'Look for every place that still reads the old price and say what each one does with it', started: min(4) }, { id: 'b1', kind: 'shell', title: 'npm run dev', started: min(75) }];

async function chatBar(width, height) {
  const phone = width < 720, page = await open(width, { height });
  page.states[CHECKOUT] = { tasks: TASKS };
  await inChat(page, CHECKOUT); await still2(page);
  const on = await bar(page), labels = !phone && width > 1100, wide = await page.locator('#chat').evaluate(e => e.clientWidth);
  assert.deepEqual(on.map(b => b.id), phone ? ['close', ...(wide > 340 ? ['search'] : []), 'browser', 'term', 'more'] : [...(wide > 560 ? ['running'] : []), 'search', 'changes', 'browser', ...(wide > 460 ? ['sites'] : []), 'term', 'more', 'close']);
  for (const b of on) {
    assert.ok(b.big && b.inside, JSON.stringify(b));
    if (['search', 'changes', 'browser', 'sites', 'term'].includes(b.id)) assert.deepEqual([b.text !== '', b.name, b.title], [labels, b.name || '?', b.name], b.id);
  }
  for (const [i, b] of on.slice(1).entries()) assert.ok(b.l >= on[i].r, `${b.id} lies on ${on[i].id}`);
  assert.equal(await page.getByRole('button', { name: phone ? /^Back 3 others need you$/ : /^Close chat$/ }).evaluate(b => b.id), 'chat-close');
  const title = await page.locator('#chat-title').boundingBox();
  assert.ok(title.width >= 80, `the title has ${title.width} px`);
  assert.match(await page.locator('.chat-sub').evaluate(e => e.innerText.replace(/\s+/g, ' ')), /^storefront.*Working, 12m/);
  assert.equal(await page.locator('#chat-state').evaluate(e => e.scrollWidth <= e.clientWidth), true, 'where it stands is not cut');
  if (labels) await until(async () => (await page.locator('#chat-chip').innerText()).includes('Opus · High'), true, 'model and effort');
  assert.equal(await page.locator('#chat-running').evaluate(e => e.scrollWidth <= e.clientWidth), true);
  assert.deepEqual(await page.evaluate(sticking), []);

  const items = await menuOf(page);
  assert.deepEqual(items, ['Running for 12m', ...(on.some(b => b.id === 'search') ? [] : ['Search']), ...(on.some(b => b.id === 'running') ? [] : ['2 running']), ...(phone ? ['Changes'] : []), ...(on.some(b => b.id === 'sites') ? [] : ['Sites']), 'Open in Claude', 'Pin', 'Rename', 'Copy session ID', 'End session']);
  await page.keyboard.press('ArrowDown');
  assert.notEqual(await page.evaluate(() => document.activeElement.textContent), 'Running for 12m', 'a line that cannot be chosen');
  await page.keyboard.press('Escape');
  // What runs, below its number or in the place of the ⋯ menu.
  if (on.some(b => b.id === 'running')) await page.locator('#chat-running').click();
  else { await menuOf(page); await page.locator('#popup [role=menuitem]', { hasText: '2 running' }).click(); }
  await until(() => page.locator('#popup .popup-title').allInnerTexts().then(all => all.join()), TASKS.map(t => t.title).join(), 'what runs');
  assert.deepEqual(await page.locator('#popup').evaluate(menu => [...menu.children].map(row => {
    const [time, all] = [row.lastChild, menu].map(e => e.getBoundingClientRect());
    return [time.right <= all.right && time.height < 30, row.offsetHeight];
  })), [[true, 44], [true, 44]], 'a long title leaves the time its place');
  await page.keyboard.press('Escape');
  // The second line is where the settings are, as high as a finger, and the bar stays as low as it is.
  const tall = await page.locator('.chat-bar').evaluate(e => e.offsetHeight);
  assert.ok(tall <= (phone ? 54 : 68), `the bar is ${tall} px high`);
  const sub = await page.locator('.chat-sub').boundingBox();
  if (phone) assert.ok(await page.locator('#chat-chip').evaluate(e => parseFloat(getComputedStyle(e, '::after').height)) >= 44);
  await page.waitForTimeout(650);
  await page.mouse.click(sub.x + 20, sub.y + sub.height / 2);
  await page.locator('#chat-settings').waitFor();
  assert.deepEqual(page.errors, []);
}

/* With every button and a long title: the widths between those of chatBar() must hold them too. */
async function chatBarAtEveryWidth(tasks) {
  const running = DAYS.usual.running.map(s => s.name === CHECKOUT ? { ...s, displayName: `[Claude] storefront · ${LONG}` } : s);
  const page = await open(1280, { data: { ...DAYS.usual, running } });
  page.states[CHECKOUT] = { tasks };
  await inChat(page, CHECKOUT); await still2(page);
  const bad = [];
  for (let width = 320; width <= 1600; width += 20) {
    await page.setViewportSize({ width, height: 700 });
    const m = await page.evaluate(() => {
      const box = s => document.querySelector(s).getBoundingClientRect(), bar = document.querySelector('.chat-bar');
      return { chat: box('#chat').width, title: box('#chat-title').width, out: box('#chat-close').left < 0 || box('#chat-close').right > innerWidth, sideways: bar.scrollWidth > bar.clientWidth || document.scrollingElement.scrollWidth > innerWidth };
    });
    if (m.out || m.sideways || (m.chat >= 320 && m.title < 90)) bad.push(`${width}: title ${Math.round(m.title)}${m.out ? ', × outside' : ''}${m.sideways ? ', scrolls sideways' : ''}`);
  }
  assert.deepEqual(bad, []);
  assert.deepEqual(page.errors, []);
}

/* Ctrl+F finds what the page has loaded, and through the agent what it has not. */
async function searchesChat(width) {
  let chat = GUEST;
  const page = await open(width), field = page.locator('#chat-find-q'), say = (...frames) => frames.forEach(f => page.chats[chat](f)), count = () => page.locator('#chat-find-n').innerText();
  const lit = name => page.evaluate(name => [...(CSS.highlights.get(name) ?? [])].map(({ startContainer: a, startOffset: i, endContainer: b, endOffset: j }) => { const r = document.createRange(); r.setStart(a, i); r.setEnd(b, j); return r.toString(); }), name);
  const mine = text => ({ type: 'user', uuid: text, message: { role: 'user', content: text } }), reply = text => ({ type: 'assistant', uuid: text, message: { id: text, role: 'assistant', content: [{ type: 'text', text }] } });
  const hello = more => ({ t: 'hello', epoch: 'search', tool: 'claude', find: true, first: 1, head: 2, reset: false, ...more }), ev = (seq, ev) => ({ t: 'ev', seq, ev }), shut = () => page.locator('#chat-find').isHidden();
  page.states[GUEST] = { working: false };
  await inChat(page, GUEST);
  say(hello({ reset: true }), ev(1, mine('copy the relay timeout')), ev(2, reply('**relay**\ntimeout, to copy:\n\n```\nnpm test\n```')));
  await until(() => page.locator('#chat-log [data-row]').count(), 2, 'its messages');
  await page.keyboard.press('Control+f');
  assert.equal(await field.evaluate(e => e === document.activeElement), true, 'typing goes to the search');
  await page.keyboard.type('Relay timeout');
  await until(async () => JSON.stringify([await lit('chat-find-now'), await lit('chat-find')]), JSON.stringify([['relaytimeout'], ['relay timeout']]), 'over bold and a line break');
  assert.equal(await count(), '2 of 2');
  assert.equal(await page.locator('.chat-found').count(), 0);
  await field.evaluate(e => { for (const key of ['Enter', 'Escape']) e.dispatchEvent(new KeyboardEvent('keydown', { key, keyCode: 229, bubbles: true, cancelable: true })); });
  await page.waitForTimeout(100);
  assert.deepEqual([await count(), await shut()], ['2 of 2', false], "an input method's last key, as Safari sends it");
  await page.keyboard.press('Enter');
  await until(count, '1 of 2', 'the older one');
  await page.keyboard.press('Enter');
  say(hello());
  await page.waitForTimeout(400);
  assert.equal(await count(), '1 of 2', 'it stops there, and a reconnect moves nobody');
  assert.equal(page.sent.some(f => f.t === 'find'), false, 'all of it is loaded');
  await field.fill('copy');
  await until(async () => JSON.stringify([await lit('chat-find-now'), await lit('chat-find')]), JSON.stringify([['copy'], ['copy']]), 'not the button Copy');
  if (width < 720) assert.ok((await field.boundingBox()).width > 150, 'the field keeps its room');
  await page.keyboard.press('Escape');
  assert.deepEqual([await shut(), await page.locator('#chat').isVisible(), await lit('chat-find-now')], [true, true, []]);

  // 300 events that are not loaded: the agent says where, and the page loads back to there.
  say(hello({ epoch: 'long', reset: true, first: 301, head: 301 }), ev(301, reply('The latest **relay** timeout')));
  page.sent = [];
  if (width > 340) await page.locator('#chat-search').click(); else { await menuOf(page); await page.locator('#popup [role=menuitem]', { hasText: 'Search' }).click(); }
  await until(() => field.evaluate(e => e === document.activeElement), true, 'a tap leads to the field');
  await field.fill('relay timeout');
  await until(count, '1 of 1', 'the one that is loaded');
  await until(() => page.sent.some(f => f.t === 'find'), true, 'the agent is asked');
  const { id, ...asked } = page.sent.find(f => f.t === 'find');
  assert.deepEqual(asked, { t: 'find', text: 'relay timeout', before: 301 });
  say({ t: 'found', id, seqs: [40], ok: true });
  await until(count, '2 of 2', 'one more');
  const line = seq => reply(seq === 40 ? 'An old relay timeout' : `Line ${seq}. ${'More of it. '.repeat(20)}`), pages = () => page.sent.filter(f => f.t === 'page').map(f => [f.before, f.limit]);
  await page.evaluate(() => { document.querySelector('#chat-log').style.flex = 'none'; document.querySelector('#chat-log').style.height = '300px'; });
  await until(() => pages().length > 0, true, 'a short list pages by itself');
  const answerPage = () => { const { before } = page.sent.filter(f => f.t === 'page').at(-1), from = Math.max(1, before - page.sent.filter(f => f.t === 'page').at(-1).limit); say({ t: 'page', events: Array.from({ length: before - from }, (_, i) => ({ seq: from + i, ev: line(from + i) })), more: from > 1 }); };
  await page.waitForTimeout(650);  // the menu that was tapped at 320 px lay there
  await page.locator('#chat-find-up').click();
  await until(count, 'Loading…', 'on the way');
  for (let n = 0; n < 6 && await count() === 'Loading…'; n++) { const had = pages().length; answerPage(); await until(async () => pages().length > had || await count() !== 'Loading…', true, 'the next page'); }
  await until(count, '1 of 2', 'there');
  assert.equal(pages().at(-1)[1], 200);
  const seen = () => page.evaluate(() => { const [r] = CSS.highlights.get('chat-find-now'), x = document.createRange(); x.setStart(r.startContainer, r.startOffset); x.setEnd(r.endContainer, r.endOffset); const a = x.getBoundingClientRect(), log = document.querySelector('#chat-log').getBoundingClientRect(); return a.top >= log.top && a.bottom <= log.bottom; });
  assert.equal(await seen(), true, 'in sight');
  await inChat(page, CHECKOUT);
  assert.equal(await shut(), true, 'another chat opens without it');

  // The match is in the last screen, older messages come above it, and then a reply streams below.
  const log = page.locator('#chat-log'), rows = () => page.locator('#chat-log [data-row]').count(), left = () => log.evaluate(e => e.scrollHeight - e.scrollTop - e.clientHeight);
  chat = CHECKOUT;
  await page.keyboard.press('Control+f');
  await field.fill('relay timeout');
  for (const [epoch, back] of [['reads', false], ['returns', true]]) {
    const had = pages().length;
    say(hello({ epoch, reset: true, first: 31, head: 32 }), ev(31, line(31)), ev(32, reply('The latest **relay** timeout')));
    await until(count, '1 of 1', epoch);
    await until(() => pages().length > had, true, 'a short list pages');
    const few = await rows();
    answerPage();
    await until(async () => await rows() > few, true, 'older ones above');
    await page.waitForTimeout(100);
    if (back) for (const by of [-150, 1e6]) { await log.evaluate((e, by) => { e.scrollTop += by; }, by); await page.waitForTimeout(100); }
    for (let seq = 33; seq < 39; seq++) { say(ev(seq, reply(`Word ${seq}. ${'And more. '.repeat(40)}`))); await page.waitForTimeout(50); }
    assert.deepEqual([await seen(), await left() < 80, await page.locator('#chat-jump').isHidden()], back ? [false, true, true] : [true, false, false], back ? 'who scrolls to the end follows again' : 'the match stays in sight');
  }
  assert.deepEqual(page.errors, []);
}

/* The guide that sets up a schedule is the first message of its chat, ten screens long: it comes folded, and only it does. */
async function foldsGuide(width, theme) {
  const page = await open(width, { theme }), text = await readFile(join(ROOT, 'crates/agent/src/schedule/guide.md'), 'utf8'), long = 'A long message of the user. '.repeat(150);
  const say = (...frames) => frames.forEach(f => page.chats[GUEST](f)), ev = (seq, ev) => ({ t: 'ev', seq, ev });
  const mine = text => ({ type: 'user', uuid: text.slice(0, 9), message: { role: 'user', content: text } }), reply = text => ({ type: 'assistant', uuid: text, message: { id: text, role: 'assistant', content: [{ type: 'text', text }] } });
  const hello = more => ({ t: 'hello', epoch: 'setup', tool: 'claude', find: true, first: 1, head: 2, reset: true, ...more });
  const guide = page.locator('#chat-log details'), top = guide.locator('summary'), log = page.locator('#chat-log'), at = async () => Math.round((await top.boundingBox()).y), isOpen = () => guide.evaluate(e => e.open);
  page.states[GUEST] = { working: false };
  await inChat(page, GUEST);
  say(hello(), ev(1, mine(text)), ev(2, reply('What is the job?')));
  await until(() => page.locator('#chat-log [data-row]').count(), 2, 'its messages');
  assert.deepEqual([await isOpen(), await guide.innerText()], [false, 'Setup guide']);
  const { height } = await top.boundingBox();
  assert.ok(height >= 44 && height < 60 && height === (await guide.boundingBox()).height, `one line that a finger hits, and all of it opens: ${height}`);

  // It is read from its top, whatever comes below.
  const was = await at();
  await top.click();
  await until(isOpen, true, 'a tap opens it');
  for (let n = 3; n < 6; n++) { say(ev(n, reply(`Word ${n}. ${'And more. '.repeat(40)}`))); await page.waitForTimeout(60); }
  assert.deepEqual([await isOpen(), await at(), await page.locator('#chat-jump').isHidden(), await page.locator('.chat-actions').count()], [true, was, false, 0], 'the next frames leave it as it is');
  assert.equal(await log.evaluate(e => e.scrollWidth <= e.clientWidth), true, 'nothing is wider than the chat');
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/guide-${width}-${theme}.png` });

  // Its text is a message like any other.
  await page.evaluate(() => { window.copied = []; navigator.clipboard.writeText = async text => { window.copied.push(text); }; });
  await guide.click({ position: { x: 40, y: 200 } });
  await until(() => page.locator('.chat-actions button').allInnerTexts().then(all => all.join()), 'Copy,Rewind to here', 'what can be done with it');
  assert.equal(await isOpen(), true, 'though its row was drawn anew');
  await page.locator('.chat-actions button', { hasText: 'Copy' }).click();
  await until(() => page.evaluate(() => window.copied.join()), text, 'all of it is copied');
  await top.focus();
  await page.keyboard.press('Enter');
  await until(isOpen, false, 'a key closes it');
  assert.equal(await top.evaluate(e => e === document.activeElement), true, 'and stays there');

  // A match inside opens it, once: who closes it is not fought.
  await page.keyboard.press('Control+f');
  await page.keyboard.type('nobody there');
  await until(async () => [await page.locator('#chat-find-n').innerText(), await isOpen()].join(), '1 of 1,true', 'the match opens it');
  const seen = () => page.evaluate(() => { const [r] = CSS.highlights.get('chat-find-now'), x = document.createRange(); x.setStart(r.startContainer, r.startOffset); x.setEnd(r.endContainer, r.endOffset); const a = x.getBoundingClientRect(), log = document.querySelector('#chat-log').getBoundingClientRect(); return a.height > 0 && a.top >= log.top && a.bottom <= log.bottom; });
  assert.equal(await seen(), true, 'in sight');
  await top.click();
  say(ev(6, reply('One more.')));
  await page.waitForTimeout(100);
  assert.equal(await isOpen(), false);
  await page.keyboard.press('Control+f');
  await page.keyboard.press('Escape');

  // Among older messages, which come above what is read. Every other long message stays as it is.
  say(hello({ epoch: 'later', first: 31, head: 32 }), ev(31, mine(long)), ev(32, reply('The latest')));
  await until(() => page.sent.some(f => f.t === 'page'), true, 'older ones are wanted');
  assert.equal(await guide.count(), 0);
  const last = page.locator('#chat-log [data-row]').last(), place = async () => Math.round((await last.boundingBox()).y), before = await place();
  say({ t: 'page', events: Array.from({ length: 30 }, (_, i) => ({ seq: i + 1, ev: i ? reply(`Line ${i}`) : mine(text) })), more: false });
  await until(() => guide.count(), 1, 'the guide is there');
  assert.deepEqual([await isOpen(), Math.abs(await place() - before) <= 1, await page.locator('div.chat-bubble').innerText()], [false, true, long]);  // a scroll position is whole pixels, a height is not
  assert.deepEqual(page.errors, []);
}

/* What the bar says follows the list; what it cannot know it leaves out. */
async function chatStatus() {
  const page = await open(1280), status = () => page.locator('#chat-state').innerText(), change = more => news(page, { ...page.data, running: page.data.running.map(r => r.name === BINARIES ? { ...r, ...more } : r) });
  await inChat(page, BINARIES);
  await until(status, 'Finished 5h ago', 'finished');
  await change({ displayName: '[Claude] api-gateway · Release files', background: true });
  await until(() => page.locator('#chat-title').innerText(), 'Release files', 'a new name');
  await until(status, 'Finished 5h ago, still running in background', 'background work');
  await change({ state: 'needs', need: 'error', since: min(9) });
  await until(status, 'Stopped with an error, 9m ago', 'a failed turn');
  const orange = await page.locator('#chat-state').evaluate(e => getComputedStyle(e).color);
  assert.equal(await page.locator('.chat-end').isVisible(), false, 'no End session under it');
  page.chats[BINARIES](state({ working: true }));
  await until(status, 'Working', 'the feed knows first');
  assert.notEqual(await page.locator('#chat-state').evaluate(e => getComputedStyle(e).color), orange);
  page.chats[BINARIES](state({ working: false, ended: true }));
  await until(status, 'Ended', 'ended');
  assert.equal(await page.locator('#chat-more').isVisible(), false);

  const older = await open(1280, { data: DAYS.old });
  older.states[GUEST] = { working: false };
  await inChat(older, GUEST);
  assert.equal(await older.locator('#chat-state').innerText(), '');
  await until(() => older.locator('.chat-end').innerText(), 'End session', 'an older agent can end one too');
  older.states[CHECKOUT] = null;
  await inChat(older, CHECKOUT);
  await older.waitForTimeout(150);
  assert.equal(await older.locator('.chat-end').isVisible(), false, 'no End session before the feed has said that it rests');
  older.chats[CHECKOUT](state({}));
  await until(() => older.locator('#chat-state').innerText(), 'Working', 'without a time');

  // Only a line of the agent's own stands there: nothing finished, and the session can still be ended.
  const say = (seq, text, more) => page.chats[BINARIES]({ t: 'ev', seq, ev: { type: 'assistant', ts: min(9), message: { id: `o${seq}`, content: [{ type: 'text', text }] }, ...more } });
  page.chats[BINARIES]({ t: 'hello', epoch: 'own', tool: 'claude', first: 1, reset: true });
  say(1, 'The setup did not start.', { own: true });
  page.chats[BINARIES](state({ working: false }));
  await change({ state: 'finished', need: null, since: min(9), background: false });
  await until(() => page.locator('.chat-end').isVisible(), true, 'End session under the line');
  assert.equal(await status(), '');
  const short = () => page.evaluate(name => cdashChat.tooShort(name), BINARIES);
  say(2, 'One.'); say(3, 'Two.');
  await until(status, 'Finished 9m ago', 'a reply');
  assert.equal(await short(), true, 'the line is none of the three');
  say(4, 'Three.');
  await until(short, false, 'three replies');
  assert.deepEqual([...page.errors, ...older.errors], []);
}

/* The question of the last reply, as text: what the agent writes there is no markup. */
async function chatAsks() {
  const page = await open(390), name = 'storefront-release-notes', asked = () => page.locator('.chat-asks').allInnerTexts().then(all => all.join('|'));
  await inChat(page, name);
  const reply = (seq, text) => page.chats[name]({ t: 'ev', seq, ev: { type: 'assistant', ts: min(5), message: { id: `m${seq}`, content: [{ type: 'text', text }] } } });
  reply(3, 'Is it done? Nearly.\n\nTests pass and the **notes** are ready.  Should I `tag` the release now, or wait until the payment change is in and tag both together?\n\nBoth are easy.');
  await until(asked, 'Tests pass and the notes are ready. Should I tag the release now, or wait until the payment change is in and tag both together?', 'the paragraph of the row');
  reply(4, 'Which one is it? <img src=x onerror=alert(1)>\n\nI can wait.');
  await until(asked, 'Which one is it? <img src=x onerror=alert(1)>', 'or the last question');
  assert.equal(await page.locator('#chat-log img').count(), 0);
  assert.equal(await page.locator('#chat-input').getAttribute('placeholder'), 'Reply…');
  await page.locator('#chat-input').fill('Now, please');
  await page.locator('#chat-go').click();
  await until(asked, '', 'answered');
  assert.deepEqual(page.errors, []);
}

/* End session under the last reply: two steps, a refusal, one request, and where it is found again. */
async function endBelow(width) {
  const page = await open(width), end = page.locator('.chat-end'), log = page.locator('#chat-log');
  const kills = () => page.posts.filter(([path]) => path === '/api/kill').length;
  await inChat(page, 'api-gateway-slow-queries');
  await until(() => end.innerText(), 'End session', 'it stands there');
  assert.ok(await end.evaluate(e => e.offsetHeight >= 44 && e.parentElement.id === 'chat-log' && !e.nextElementSibling));
  await page.waitForTimeout(650);
  await end.click();
  assert.equal(await end.innerText(), 'End it, and what still runs?');
  await inChat(page, GUEST);
  await until(() => end.innerText(), 'End session', 'in another chat the first step is gone');
  await page.locator('#chat-input').fill('Not sent yet');
  await page.waitForTimeout(650);
  await end.click();
  assert.equal(await end.innerText(), 'End it?');
  await page.waitForTimeout(650);  // a second tap at once confirms nothing
  page.refusal = 'tmux kill-session: exit 1';
  await end.click();
  await until(() => says(page), 'Could not end it: exit 1', 'why not');
  assert.deepEqual([await page.locator('#chat').isVisible(), await row(page, GUEST).count(), await page.locator('#chat-input').inputValue(), await end.isVisible()], [true, 1, 'Not sent yet', true]);
  page.refusal = '';
  await until(() => end.innerText(), 'End session', 'from the start');
  const before = kills();
  await end.click(); await page.waitForTimeout(650);
  await end.dblclick();
  await shut(page, 'ended');
  await until(() => says(page), 'Ended. You can resume it from Earlier.', 'the way back');
  assert.deepEqual([kills() - before, await row(page, GUEST).count()], [1, 0]);
  const first = page.locator('#home .h-earlier [data-past]').first();
  await until(() => first.innerText().then(t => t.includes('Guest login')), true, 'pinned, it stands first in Earlier');
  assert.equal(await item(page, 0).locator('.h-pin, [aria-label*="inned"]').count() > 0, true, 'with its pin');
  assert.deepEqual(page.errors.filter(e => !/400/.test(e)), []);

  // It comes and goes without moving what is read.
  await inChat(page, BINARIES);
  for (let i = 0; i < 12; i++) page.chats[BINARIES]({ t: 'ev', seq: 3 + i, ev: { type: 'assistant', ts: min(4), message: { id: `n${i}`, content: [{ type: 'text', text: i < 11 ? STORY : 'The last one.' }] } } });
  await log.getByText('The last one.').waitFor();
  await until(() => log.evaluate(e => e.scrollHeight - e.scrollTop - e.clientHeight < 2), true, 'at the end');
  await log.evaluate(e => { e.scrollTop = 300; });
  await page.locator('#chat-jump').waitFor();
  const at = () => log.evaluate(e => Math.round(e.firstElementChild.getBoundingClientRect().top)), was = await at();
  page.chats[BINARIES](state({ working: true }));
  await until(() => end.isVisible(), false, 'it works again');
  assert.equal(await at(), was);
  page.chats[BINARIES](state({ working: false }));
  await until(() => end.evaluate(e => !e.hidden), true, 'and rests');
  assert.equal(await at(), was);

  // Earlier has a conversation of Claude's from its third reply on.
  for (const [name, said] of [[BINARIES, 'Ended. You can resume it from Earlier.'], ['api-gateway-slow-queries', 'Ended.']]) {
    if (name !== BINARIES) await inChat(page, name);
    await end.waitFor(); await until(() => says(page), '', 'the last words are gone');  // on a phone they lie on the button
    await end.click(); await page.waitForTimeout(650); await end.click();
    await until(() => says(page), said, name);
    await shut(page, name);
  }
}

/* A relay without the agent answers with a page and, over HTTP/2, without a word: nothing has ended then. */
async function endFails(what) {
  const page = await open(390), end = page.locator('.chat-end');
  await inChat(page, GUEST);
  await end.waitFor();
  await page.evaluate(what => { const send = window.fetch; window.fetch = (url, how) => String(url).includes(what) ? Promise.resolve(new Response('<h1>Not connected</h1>', { status: 503 })) : send(url, how); }, what);
  await page.waitForTimeout(650);
  await end.click(); await page.waitForTimeout(650); await end.click();
  await until(() => says(page), 'Could not end it: the agent did not answer.', 'why not');
  assert.deepEqual([await page.locator('#chat').isVisible(), await row(page, GUEST).count(), await end.isVisible()], [true, 1, true]);
}

/* What a finger reaches of the small buttons, and that none reaches into the next. Their looks stay. */
async function reaches() {
  const page = await open(390), files = [{ name: 'a.png', size: 1000 }];
  page.states[GUEST] = { held: [{ id: 'h1', text: 'Then the tests' }, { id: 'h2', text: 'And the notes', files }] };
  await inChat(page, GUEST);
  page.chats[GUEST]({ t: 'ev', seq: 3, ev: { type: 'assistant', ts: min(5), message: { id: 'm3', content: [{ type: 'text', text: 'Run this:\n\n```\nnpm test\n```\n\nand this:\n\n```\nnpm start\n```' }] } } });
  await page.locator('.chat-code-copy').nth(1).waitFor();
  await page.locator('#chat-log [data-row]').first().click();
  await page.locator('.chat-actions button').first().waitFor(); await still2(page);
  const reach = async (which, names) => {
    const small = await page.evaluate(which => [...document.querySelectorAll(which)].map(b => {
      b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const { left, right, top, bottom } = b.getBoundingClientRect(), x = (left + right) / 2, y = (top + bottom) / 2, hit = (x, y) => document.elementFromPoint(x, y) === b;
      const far = (dx, dy) => { let n = 0; while (n < 60 && hit(x + dx * (n + 0.5), y + dy * (n + 0.5))) n += 0.5; return n; };
      return { what: b.getAttribute('aria-label') || b.textContent, wide: far(1, 0) + far(-1, 0), high: far(0, 1) + far(0, -1), whole: hit(left + 1, y) && hit(right - 1, y) && hit(x, top + 1) && hit(x, bottom - 1), looks: bottom - top };
    }), which);
    assert.deepEqual(small.map(b => b.what), names);
    for (const b of small) assert.ok(b.wide >= 43 && b.high >= 43 && b.whole && b.looks < 30, JSON.stringify(b));
  };
  await reach('.chat-actions button, .chat-code-copy, .chat-held-item button', ['Copy', 'Rewind to here', 'Copy', 'Copy', 'Send now', 'Edit', 'Remove', 'Send now', 'Edit', 'Remove']);

  // Below messages that were not sent, on attachments, and after a rewind.
  page.chats[GUEST]({ t: 'ev', seq: 4, ev: { type: 'cdash', subtype: 'staged', messages: 2, ts: min(4) } });
  for (const [text, status] of [['Yes', 'unconfirmed'], ['And then?', 'returned']]) {
    await page.locator('#chat-input').fill(text);
    await page.locator('#chat-form').evaluate(form => form.requestSubmit());
    await until(() => page.sent.some(f => f.text === text), true, 'sent');
    page.chats[GUEST]({ t: 'ack', cid: page.sent.find(f => f.text === text).cid, status });
    await page.locator('#chat-log', { hasText: status === 'returned' ? 'Not sent' : 'Not confirmed' }).waitFor();
  }
  const file = (name, mimeType) => ({ name, mimeType, buffer: Buffer.from(name) }), upload = () => page.sent.findLast(f => f.t === 'upload');
  await page.locator('#chat-file').setInputFiles([file('a.txt', 'text/plain'), file('b.txt', 'text/plain')]);
  for (const name of ['a.txt', 'b.txt']) {
    await until(() => upload()?.name, name, 'its turn');
    page.chats[GUEST]({ t: 'uploaded', ref: upload().ref, error: 'No room' });
  }
  await page.locator('.chat-att-retry').nth(1).waitFor(); await still2(page);
  await reach('.chat-meta button, .chat-staged button, .chat-att button', ['Undo', 'Edit', 'Send again', 'Dismiss', 'Edit', 'Dismiss', 'Retry', 'Remove a.txt', 'Retry', 'Remove b.txt']);
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, 'small-buttons.png') });
  assert.deepEqual(await page.evaluate(sticking), []);
  assert.deepEqual(await page.locator('.chat-atts').evaluate(e => e.scrollHeight - e.clientHeight), 0, 'the strip of attachments scrolls sideways only');
}

/* ⋯ of a chat and of a Terminal: the way in, and the end. */
async function runningMenus() {
  const page = await open(1280), item = text => page.locator('#popup').getByText(text, { exact: true });
  await inChat(page, BINARIES);
  await menuOf(page);
  assert.deepEqual(await item('Open in Claude').evaluate(a => [a.tagName, a.href, a.target, a.role]), ['A', 'https://claude.ai/code/missing-binaries', '_blank', 'menuitem']);
  const [other] = await Promise.all([page.context().waitForEvent('page'), item('Open in Claude').click()]);
  await other.close();
  assert.deepEqual(page.posts.at(-1), ['/api/opened', { name: BINARIES }]);

  const order = () => page.locator('#home [data-chat^="api-gateway"]').evaluateAll(all => all.map(e => e.dataset.chat).join());
  const plain = await order();
  await menuOf(page); await item('Pin').click();
  assert.notEqual(await order(), plain, 'its place changes at once');
  await until(() => page.posts.at(-1)?.join(), ['/api/pin', { sid: 'sid-api-gateway-missing-binaries', pinned: true }].join(), 'the agent is told');
  assert.equal((await menuOf(page)).includes('Unpin'), true, 'pinned');
  await page.keyboard.press('Escape');

  // A name the agent refuses stays in its dialog.
  page.refusal = 'This session has no prompt yet.';
  await menuOf(page); await item('Rename').click();
  await page.locator('#rename-name').fill('Files of the release');
  await page.locator('#rename-name').press('Enter');
  await until(() => says(page), page.refusal, 'why not');
  assert.equal(await page.locator('#rename-name').inputValue(), 'Files of the release');
  page.refusal = '';
  await page.locator('#rename-name').press('Enter');
  await until(() => page.locator('#chat-title').innerText(), 'Files of the release', 'the bar has it at once');
  assert.deepEqual([await row(page, BINARIES).innerText().then(t => t.includes('Files of the release')), await page.evaluate(() => document.activeElement.id)], [true, 'chat-more']);

  // The end that comes from elsewhere closes the menu: by the list, by the feed, by the Terminal.
  const without = name => ({ ...page.data, running: page.data.running.filter(r => r.name !== name) });
  await menuOf(page);
  await page.mouse.move(700, 500);
  await news(page, without(BINARIES));
  await until(() => popupOpen(page), false, 'the list says so');
  await shut(page, 'it ended');
  await inChat(page, GUEST);
  await menuOf(page);
  page.chats[GUEST](state({ working: false, ended: true }));
  await until(() => popupOpen(page), false, 'the feed says so');

  // Another chat takes the place of this one, as from a notification: its bar has no menu of the session before.
  await inChat(page, CHECKOUT);
  await menuOf(page);
  await inChat(page, DRAFTS);
  await until(() => popupOpen(page), false, 'closed with its chat');

  // A session without a chat.
  const terminal = 'infra-terminal';
  await page.locator(`#home [data-term="${terminal}"]`).click();
  await page.locator('#term').waitFor();
  assert.deepEqual(await menuOf(page, '#term-more'), ['Running for 3d', 'End session']);
  const paint = () => page.locator('#popup').evaluate(e => { const s = getComputedStyle(e); return [s.backgroundColor, s.color].join(); }), over = await paint();
  page.terms[terminal].close({ code: 4000 });
  await until(() => popupOpen(page), false, 'the Terminal says so');
  await until(() => page.evaluate(() => history.state.menu), undefined, 'its step goes a moment later');
  await page.goBack();
  await until(() => page.locator('#term').isVisible(), false, 'Back');
  await page.locator('#more').click();
  assert.equal(over, await page.locator('#more-menu').evaluate(e => { const s = getComputedStyle(e); return [s.backgroundColor, s.color].join(); }), "the page's theme, also over the dark Terminal");
  await page.keyboard.press('Escape');
  await page.locator(`#home [data-term="${terminal}"]`).click();
  await menuOf(page, '#term-more'); await item('End session').click(); await page.waitForTimeout(650); await item('End it?').click();
  await until(() => page.locator('#term').isVisible(), false, 'the Terminal gives way');
  await until(() => says(page), 'Ended.', 'a plain terminal cannot be resumed');

  // One with a chat has its menu there, also while its Terminal is open.
  await inChat(page, CHECKOUT);
  await page.waitForTimeout(650);  // it stands near "End it?"
  await page.locator('#chat-term').click();
  await page.locator('#term').waitFor();
  assert.equal(await page.locator('#term-more').isVisible(), false);
}

/* A card takes the place of the message field, and both keep what was typed. */
async function cards(width, height) {
  const page = await open(width, { height, data: { ...DAYS.usual, running: usual.map(r => r.name === GUEST ? { ...r, state: 'seen' } : r) } });
  const card = page.locator('#chat-cards'), field = page.locator('#chat-input'), option = card.locator('.chat-card-opt').first(), other = card.locator('.chat-card-other'), submit = card.getByRole('button', { name: 'Submit' });
  const send = more => page.chats[GUEST](state({ working: false, ...more }));
  await inChat(page, GUEST);
  await field.fill('Half a thought');
  send({ waiting: true, asks: [CARD] });
  await card.locator('.chat-card').waitFor();
  assert.equal(await field.isVisible(), false);
  const focus = () => page.evaluate(() => document.activeElement.id);
  if (width > 700) await until(focus, 'chat-cards', 'who typed goes on in the card');
  await page.waitForTimeout(650);
  await page.evaluate(() => { const now = Date.now; Date.now = () => now() - 3600e3; });  // the clock is set back an hour, and the guard against second taps does not wait for it
  const color = () => option.evaluate(e => { const s = getComputedStyle(e); return [s.backgroundColor, s.boxShadow.replace(/^rgb\(.*?\) /, '')]; }), [plain] = await color();
  await option.click(); await page.mouse.move(1, 1);
  await until(async () => (await color()).join(), `${plain},0px 0px 0px 2px inset`, 'a ring, no fill');
  await other.fill('On a memory');
  // Another card comes while this one is typed in, and goes again.
  await other.focus();
  send({ waiting: true, asks: [CARD, PLAN] });
  await until(() => card.locator('.chat-card').count(), 2, 'two cards');
  await page.keyboard.type(' ca');
  send({ waiting: true, asks: [CARD] });
  await until(() => card.locator('.chat-card').count(), 1, 'one again');
  await page.keyboard.type('rd');
  assert.equal(await other.inputValue(), 'On a memory card');
  page.states[GUEST] = { waiting: true, asks: [CARD] };
  await inChat(page, DRAFTS); await inChat(page, GUEST);
  await until(() => other.inputValue(), 'On a memory card', 'typed before another chat');
  assert.equal(await option.getAttribute('aria-pressed'), 'true');

  // Half of a phone's screen is the keyboard: the field and the button stay in reach.
  const reach = l => l.evaluate(e => { const r = e.getBoundingClientRect(), at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return r.top >= 0 && r.bottom <= innerHeight && (at === e || e.contains(at)); });
  const high = () => page.evaluate(() => document.querySelector('#chat-cards').offsetHeight / document.querySelector('#chat').offsetHeight);
  const long = { ...CARD, id: 'q2', questions: [{ ...CARD.questions[0], options: Array.from({ length: 9 }, (_, i) => ({ label: `Way ${i + 1}`, description: STORY.slice(0, 120) })) }] };
  send({ waiting: true, asks: [long] });
  await until(() => card.locator('.chat-card-opt').count(), 9, 'the long one');
  assert.ok(await high() <= 0.6, `the card takes ${await high()}`);
  assert.equal(await card.evaluate(e => e.scrollHeight > e.clientHeight), true, 'and scrolls');
  await other.focus();
  await page.setViewportSize({ width, height: Math.round(height * 0.52) });
  await until(() => reach(other), true, 'the field above the keyboard');
  await until(() => reach(submit), true, 'and the button that answers');
  await page.setViewportSize({ width, height });

  await other.fill('The first'); await page.waitForTimeout(650);
  // The second tap of two on Submit reaches nothing that comes in its place.
  const b = await submit.boundingBox(), tap = () => page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  await tap();
  await until(() => page.sent.some(f => f.t === 'answer'), true, 'answered');
  page.sent = [];
  send({});
  await field.waitFor();
  assert.equal(await field.inputValue(), 'Half a thought');
  if (width > 700) await until(focus, 'chat-input', 'and then in the field');
  await tap();
  await page.waitForTimeout(100);
  assert.deepEqual(page.sent.filter(f => f.t !== 'menu'), [], 'the second tap of two');
  send({ waiting: true, asks: [CARD] });
  await until(() => other.inputValue(), '', 'an answered card is forgotten');

  // Without a card: the way to the Terminal, in orange.
  send({ waiting: true, waiting_for: 'permission prompt' });
  await page.locator('#chat-wait').waitFor();
  assert.deepEqual([await field.isVisible(), await page.locator('#chat-state').innerText()], [false, 'Waiting in Terminal']);
  await page.waitForTimeout(650);
  await page.getByRole('button', { name: 'Open Terminal' }).click();
  await page.locator('#term').waitFor();
  assert.deepEqual(page.errors.filter(e => !/'dimensions'/.test(e)), []);
}

/* Held, a session in the list gives its ID, whether it runs, waits or is over, and nothing opens. */
async function holdsRow() {
  const page = await open(390), touch = await page.context().newCDPSession(page), wait = ms => new Promise(r => setTimeout(r, ms));
  const finger = (type, ...at) => touch.send('Input.dispatchTouchEvent', { type, touchPoints: at });
  await page.evaluate(() => {
    window.tries = [];
    const write = navigator.clipboard.writeText.bind(navigator.clipboard), exec = document.execCommand.bind(document), tried = (ok, text) => { window.tries.push(ok ? text : 'refused'); return ok; };
    navigator.clipboard.writeText = text => write(text).then(() => { tried(true, text); });
    document.execCommand = what => { const text = document.activeElement.value; return tried(exec(what), text); };
  });
  for (const [which, sid] of [['[data-chat="mobile-app-offline-drafts"]', 'sid-mobile-app-offline-drafts'], ['[data-chat="storefront-checkout-v2"]', 'sid-storefront-checkout-v2'], [`[data-past="${PAST[3].sid}"]`, PAST[3].sid]]) {
    const row = page.locator(`#home ${which}`), first = sid.includes('drafts');
    await row.waitFor();
    await row.evaluate(e => e.scrollIntoView({ block: 'center' }));
    const { x, y } = await row.boundingBox();
    // Whatever is asked of the page here passes for a tap of the user, for 5 s. After that Chromium refuses a copy until the finger leaves the glass.
    await wait(first ? 6000 : 250);
    await finger('touchStart', { x: x + 60, y: y + 20 });
    await wait(700);
    await finger('touchEnd');
    await wait(200);
    assert.deepEqual(await page.evaluate(() => window.tries.splice(0)), first ? ['refused', sid] : [sid]);
    assert.deepEqual([await says(page), await page.evaluate(() => window.cdashHome.where().chat), await page.locator('#home .h-item.open').count()], ['Session ID copied', null, 0]);
    await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
  }
  // A finger that stops a moving list, and stays.
  const { x, y, height } = await page.locator('#home').boundingBox();
  await page.locator('#home').evaluate(e => { e.scrollTop -= 60; });
  await wait(40);
  await finger('touchStart', { x: x + 100, y: y + height / 2 });
  await wait(700);
  await finger('touchEnd');
  assert.deepEqual([await page.evaluate(() => window.tries), await says(page)], [[], '']);
}

/* Held, the title gives the session's ID, and the tap at its end opens nothing. */
async function holds() {
  const page = await open(390);
  await inChat(page, BINARIES);
  await page.waitForTimeout(650);
  for (const what of ['#chat-title', '.chat-sub']) {
    const { x, y, height } = await page.locator(what).boundingBox();
    await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
    await page.mouse.move(x + 20, y + height / 2); await page.mouse.down();
    await until(async () => (await says(page)).startsWith('Session ID'), true, 'copied');
    await page.mouse.up();
    assert.equal(await page.locator('#chat-settings').isVisible(), false);
  }
  // A session that no list has yet has no ID, and not that of the chat before it.
  await page.evaluate(() => window.cdashHome.go({ chat: 'not-listed' }));
  await until(() => page.locator('#chat-title').innerText(), 'not-listed', 'its chat');
  assert.equal(await page.locator('.chat-heading').getAttribute('data-copy'), null);
}

const checks = [
  ...[[320, 640], [390, 844], [720, 900], [844, 390], [1010, 700], [1280, 900]].map(([w, h]) => [`the chat's bar at ${w} × ${h} px`, () => chatBar(w, h)]),
  ...[[[], 'no'], [TASKS, '2']].map(([tasks, n]) => [`the chat's bar from 320 to 1600 px, ${n} running`, () => chatBarAtEveryWidth(tasks)]),
  ...[320, 390, 1280].map(width => [`search in a chat at ${width} px`, () => searchesChat(width)]),
  ...[[320, 'light'], [390, 'dark'], [1280, 'light']].map(([width, theme]) => [`the setup guide is folded at ${width} px, ${theme}`, () => foldsGuide(width, theme)]),
  ['the chat says where its session stands', chatStatus],
  ['the question in a reply stands out', chatAsks],
  ...[390, 1280].map(width => [`End session under the last reply at ${width} px`, () => endBelow(width)]),
  ...[['/api/', 'no agent'], ['/api/kill', 'only this one']].map(([what, how]) => [`a failed end is no end: ${how}`, () => endFails(what)]),
  ['the small buttons of a chat for a finger', reaches],
  ['the ⋯ of a chat and of a Terminal', runningMenus],
  ...[[390, 844], [844, 390], [1280, 900]].map(([w, h]) => [`a card in the place of the message field at ${w} px`, () => cards(w, h)]),
  ["holding the chat's title copies the ID", holds],
  ['holding a session in the list copies its ID', holdsRow],
  ...[390, 1280].map(width => [`holding the plus leads to the favorites at ${width} px`, () => holdsPlus(width)]),
  ...[390, 1280].flatMap(width => [
    [`all 65 past sessions, once each, at ${width} px`, () => wholePast(width)],
    [`a past session unfolds where it stands at ${width} px`, () => unfolds(width)],
    [`it glides open and shut at ${width} px`, () => glides(width)],
    [`Resume leaves the list where it is at ${width} px`, () => resumes(width)],
    [`a second tap never resumes the neighbour at ${width} px`, () => neighbours(width)],
  ]),
  ...[390, 1280].flatMap(width => [
    [`the search field, its results and the way back at ${width} px`, () => searches(width)],
    [`results stand by project at ${width} px`, () => groups(width)],
    [`Show more in a search at ${width} px`, () => furtherOn(width)],
  ]),
  ['what is found works as in the lists', foundWork],
  ['an agent that never answered', unreached],
  ...[[320, 'light'], [390, 'dark'], [720, 'light'], [1280, 'dark']].map(([width, theme]) => [`a list that is out of date says so at ${width} px, ${theme}`, () => outOfDate(width, theme)]),
  ['a chat without its connection stands still', chatGone],
  ['a list from three hours ago does not look live when the page is shown again', shownAgain],
  ['a chat is back when the network is, with all that was in it', chatRedials],
  ['messages under way while a new socket is dialled', () => underWay(false)],
  ['messages under way when the socket is lost', () => underWay(true)],
  ['a network that comes and goes beside an agent on this device cuts nothing short', checkedOnly],
  ['a socket goes whose answer does not come, and one that ends takes its messages along', neverAnswered],
  ['a chat that says Offline keeps what is typed', saysOffline],
  ['a socket that opens and never says hello is given up', neverGreets],
  ['a chat that cannot be reached is dialled less and less often', backsOff],
  ['a chat that slept for three hours does not look live before the agent has answered', sleptOver],
  ['an older agent', olderAgent],
  ...[390, 1280].map(width => [`with the keyboard alone at ${width} px`, () => byKeyboard(width)]),
  ['the focus stays through 20 updates, and goes on when its row ends', focusStays],
  ['nothing behind a chat that covers the list can be reached', behindTheChat],
  ['the focus is back where a Terminal was opened', terminalFocus],
  ...[390, 1280].map(width => [`ten questions fold to six at ${width} px`, () => tenQuestions(width)]),
  ['the app without an agent shows how to set one up', inTheApp],
  ['the menus of a past session', pastMenus],
  ['a refused Delete leaves an old pin where it is', oldPin],
  ...[320, 390, 719, 720, 1024, 1440].flatMap(width => ['light', 'dark'].map(theme => [`nothing sticks out at ${width} px, ${theme}`, () => fits(width, theme)])),
  ['a long project name is cut, not wrapped', longName],
  ['Back from a chat returns to the tab and the place, on a phone', () => backToPlace(390)],
  ['Back from a chat returns to the tab and the place, beside it', () => backToPlace(1280)],
  ['a tap on the open tab leads to the top of its list', tapToTop],
  ...[390, 1280].map(width => [`closing a chat leaves the list where it is at ${width} px`, () => placeKept(width)]),
  ['three columns, one beside a chat, and three again', columns],
  ['the Claude icon opens the link and no chat', claudeIcon],
  ['Back and × at 390 px', () => steps(390)],
  ['Back and × at 1280 px', () => steps(1280)],
  ['a tapped notification opens its chat', notification],
  ['a tapped notification under a Terminal, browser or settings', covered],
  ['a reload starts anew, with no old steps', reload],
  ['a notched phone held sideways', sideways],
  ['with Remote Control off a row still opens its claude.ai session', remoteOff],
  ['focus, sizes and contrast', details],
  ...[320, 390, 720].flatMap(width => [
    [`the pointers and the dots add up to All at ${width} px`, () => pointers(width)],
    [`the open tab stands in the middle at ${width} px`, () => middle(width)],
  ]),
  ['arrow keys walk the tabs', arrows],
  ['tabs slide to a new place, or jump', motion],
  ['updates wait for a finger that scrolls or taps', finger],
  ['updates wait 5 s for a mouse, or until it leaves', resting],
  ['a click opens what the resting mouse pointed at', pointedAt],
  ['a double click opens one thing', twice],
  ...[320, 390].map(width => [`the open tab stays where it is at ${width} px`, () => still(width)]),
  ['a session that ends closes its chat; the arcs turn in step', changes],
  ...[[320, 640], [390, 844], [390, 450], [720, 900], [844, 390], [844, 200], [1280, 900]].map(([w, h]) => [`New session fits at ${w} × ${h} px`, () => newFits(w, h)]),
  ['New session: folder, focus, Back, picker, refusal, launch at 390 px', () => newSession(390)],
  ['New session: folder, focus, Back, picker, refusal, launch at 1280 px', () => newSession(1280)],
  ['a tapped notification over New session', newAndNotification],
  ['Enter launches at once, with the model chosen last', fastEnter],
  ['Forward leaves the step of what was closed', forward],
  ...[390, 1280].map(width => [`Back closes only what is on top at ${width} px`, () => onTop(width)]),
  ['logs, servers', tools],
  ...[[320, 640], [390, 844], [844, 390], [1280, 900]].map(([w, h]) => [`every dialog at ${w} × ${h} px`, () => dialogs(w, h)]),
  ...[390, 1280].map(width => [`Changes keeps one height at ${width} px`, () => oneHeight(width)]),
  ['the panel follows a finger on the title line', pulls],
  ...[[320, 480], [390, 844], [720, 900], [844, 390], [1280, 900]].map(([w, h]) => [`the panel opens by its name and closes at ${w} × ${h} px`, () => panelOpens(w, h)]),
  ['the panel with the keyboard, the ⋯ menu and beside a chat', panelKeys],
  ['a phone turned with the panel open beside a chat', turned],
  ...[80, 250, 450].flatMap(ms => ['beside what lies over the page', 'on a button that closes'].map((where, closes) => [`a second tap after ${ms} ms presses nothing below, ${where}`, () => twoTaps(ms, closes)])),
  ['a double tap on Send does not stop the session', sendTwice],
  ['a tap elsewhere counts at once', elsewhere],
  ...[320, 390, 720, 1280].map(width => [`the title line has room for all in it at ${width} px`, () => titleLine(width)]),
];
const passed = await Promise.all(checks.map(async ([name, check]) => {
  try { await check(); console.log(`ok   ${name}`); return true; }
  catch (e) { console.log(`FAIL ${name}: ${e.message.replace(/\s+/g, ' ').slice(0, 600)}`); return false; }
}));
clearTimeout(limit);
await Promise.all(browsers.map(b => b.close()));
process.exit(passed.every(Boolean) ? 0 : 1);
