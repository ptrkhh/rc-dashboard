#!/usr/bin/env node
/* Checks the main screen in Chromium, at six widths and on five kinds of days, side by side.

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

/* ---------- Five kinds of days ---------- */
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
const EARLIER = {
  pinned: [past('storefront', 'Release checklist', 9 * DAY), past('infra', 'Restore a backup', 30 * DAY)],
  resumable: Array.from({ length: 20 }, (_, i) => past(['storefront', 'docs-site', 'api-gateway', 'infra', 'mobile-app'][i % 5], `${TOPICS[i % 8]} ${i + 1}`, 200 + i * 700, i % 4 === 3 ? { summary: null, prompts: ['please look at this again', 'and run the tests'] } : {})),
};
const stats = { cpuPct: 18, ramUsedKb: 21e6, ramTotalKb: 64e6, disks: [{ mount: '/', freeKb: 612e6, totalKb: 1e9 }], claudeUsage: [{ short: 'Session', long: 'Current session', pct: 34 }], codexUsage: [] };
const day = (running, more) => ({ running, ...EARLIER, projects: [...projects([...new Set(running.map(s => s.dir.slice(6)))].map(name => [name, 1])), ...QUIET], remoteControl: true, stats, ...more });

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
  old: { ...day(usual.map(({ state, since, need, needText, background, pinned, ...s }) => s)), projects: undefined, pinned: undefined, remoteControl: undefined },
};

/* ---------- The page, answered from here ---------- */
const limit = setTimeout(() => { console.log('FAIL took over a minute'); process.exit(1); }, 58_000);
const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });

async function answer(route, page) {
  const req = route.request(), url = new URL(req.url()), json = (body, status = 200) => route.fulfill({ status, json: body });
  if (req.method() === 'POST') { page.posts.push([url.pathname, req.postDataJSON()]); return json({ ok: true }); }
  if (url.pathname === '/api/sessions') {
    page.asked.push(url.searchParams.get('q') || '');
    return json(page.data);
  }
  if (url.pathname === '/api/past') return json({ pinned: [], sessions: [], more: false });
  if (url.pathname === '/api/models') return json([]);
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
  if (pathname === '/api/live') { page.live.push(send); send({ t: 'changed' }); }
  if (pathname !== '/api/chat') return;
  send({ t: 'hello', epoch: 'made-up', tool: 'claude', first: 1 });
  LOG.forEach((ev, i) => send({ t: 'ev', seq: i + 1, ev }));
  send({ t: 'menu', models: [{ value: 'claude-opus', label: 'Opus' }], efforts: ['high'] });
  send({ t: 'state', held: [], asks: [], hooks: true, working: true, settings: { model: 'claude-opus', effort: 'high' } });
}

/* A page of its own context. `page.data` is what the agent answers; `says()` has it say that something changed. */
async function open(width, { height = width < 720 ? 844 : 900, theme = 'light', data = DAYS.usual } = {}) {
  const phone = width < 700;
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme, locale: 'en-GB', serviceWorkers: 'block', isMobile: phone, hasTouch: phone, deviceScaleFactor: process.env.SHOTS ? 2 : 1 });
  const page = await context.newPage();
  Object.assign(page, { data, posts: [], asked: [], live: [], errors: [] });
  page.setDefaultTimeout(8_000);
  await context.route('**/*', r => new URL(r.request().url()).origin === ORIGIN ? answer(r, page) : r.fulfill({ contentType: 'text/html', body: 'elsewhere' }));
  await context.routeWebSocket(() => true, ws => socket(ws, page));
  page.on('pageerror', e => page.errors.push(e.message));
  page.on('console', m => m.type() === 'error' && page.errors.push(`${m.text()} ${m.location().url}`));
  page.says = () => page.live.at(-1)({ t: 'changed' });
  page.show = async name => { await page.goto('about:blank'); page.data = DAYS[name]; await page.goto(`${ORIGIN}/`); await page.locator('#home > *').first().waitFor(); await page.evaluate(() => document.fonts.ready.then(() => true)); };
  await page.goto(`${ORIGIN}/`);
  await page.locator('#home > *').first().waitFor();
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
    if (name === 'none') { await page.locator('#home .h-quiet').first().click(); await look('quiet project'); continue; }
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
    await until(() => at(page), 'api-gateway · Missing binaries', `the chat, with nothing of ${over} over it`);
    await page.evaluate(() => history.back());
    await until(() => at(page), 'no chat', `${over}: one Back closes it`);
    assert.equal(await page.evaluate(() => history.state.chat), null);
    assert.deepEqual(page.errors.filter(e => !e.includes('404')), []);
  };
  await Promise.all([['#chat-term', '#term'], ['#home [data-web]', '#browser'], ['#chat-chip', '#chat-settings']].map(async ([opener, over]) => {
    const page = await start(opener, over);
    await tapped(page);
    await opened(page, over);
  }).concat((async () => {
    const page = await start('#chat-chip', '#chat-settings');
    await page.locator('#chat-set-plan').check();
    await tapped(page);
    await page.evaluate(() => history.back());
    await until(() => at(page), 'storefront · Checkout v2 #chat-settings #chat-discard', 'Back asks first');
    await page.locator('#chat-discard-keep').click();
    assert.equal(await page.locator('#chat-set-plan').isChecked(), true, 'the edit is still there');
    await page.locator('#chat-settings-close').click();
    await page.locator('#chat-discard-go').click();
    await opened(page, 'the settings');
  })(), (async () => {
    const page = await open(390), field = page.locator('.chat-aside-q');
    await row(page, 'storefront-checkout-v2').click();
    await page.locator('#chat-input').fill('/btw ');
    await page.locator('#chat-go').click();
    await field.fill('Why two?');
    await tapped(page);
    assert.deepEqual([await at(page), await field.inputValue()], ['storefront · Checkout v2', 'Why two?'], 'a typed question stays');
    await page.locator('#chat-sheet-close').click();
    await opened(page, 'the side sheet');
  })()));
}

async function reload() {
  const page = await open(390), step = () => page.evaluate(() => `${navigation.currentEntry.index} ${JSON.stringify(history.state)}`), first = await step();
  const again = async () => { await page.reload(); await page.locator('#home > *').first().waitFor(); await until(step, first, 'the first step'); };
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
  assert.deepEqual([await x('#home .h-row'), await x('#new-fab'), await x('.chat-bar')], [[47, 351 - 14], [351 - 16 - 52, 351 - 16], [351, 844 - 47]]);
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
  assert.ok(await phone.locator('#tabs button').first().evaluate(e => e.getBoundingClientRect().top - e.parentElement.getBoundingClientRect().top) >= 4, 'room for the focus ring');
  await row(phone, 'storefront-checkout-v2').click();
  const { width, height } = await phone.locator('#chat-close').boundingBox();
  assert.ok(width >= 44 && height >= 44, `the × is ${width} × ${height}`);

  const page = await open(1280, { height: 480 });
  const color = s => page.locator(s).first().evaluate(e => getComputedStyle(e).color), text = await color('body');
  for (const [on, muted] of [['.h-row.seen', '.h-time'], ['.h-quiet', '.h-title']]) {
    await page.locator(`#home ${on}`).first().hover();
    assert.equal(await color(`#home ${on} ${muted}`), text, `${muted} on a hovered ${on}`);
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

/* A session that ends takes its chat with it, and the arcs go on turning in step through a repaint. */
async function changes() {
  const page = await open(1280);
  await row(page, 'storefront-checkout-v2').click();
  await page.locator('#chat').waitFor();
  const times = () => page.evaluate(() => [...document.querySelectorAll('#home .h-mark.working svg')].map(e => e.getAnimations()[0]?.currentTime ?? null));
  assert.equal(new Set(await times()).size, 1, 'the arcs are in step');
  page.data = { ...DAYS.usual, running: usual.filter(s => s.name !== 'storefront-checkout-v2') };
  page.says();
  await shut(page, 'it ended');
  assert.equal(await page.locator('#toast').innerText(), 'This session has ended.');
  const now = await times();
  assert.ok(now.length === 2 && now[0] === now[1] && now[0] > 0, `still in step: ${now}`);
}

async function tools() {
  const page = await open(390);
  await page.locator('#find-open').click();
  await until(() => page.evaluate(() => document.activeElement.id), 'search', 'the field has the focus');
  assert.equal(await page.locator('#tabs').isVisible(), false, 'in place of the tabs');
  await page.keyboard.type('draft');
  await until(() => page.asked.at(-1), 'draft', 'the query goes to the agent');
  await page.goBack();
  await until(() => page.locator('#tabs').isVisible(), true, 'Back closes the field');
  await until(() => page.asked.at(-1), '', 'and ends the search');

  await page.locator('#new-fab').click();
  await page.locator('#dir').fill('/proj/storefront');
  await page.locator('#launch').click();
  await until(() => page.locator('#new').evaluate(d => d.open), false, 'Launch closes the dialog');
  assert.deepEqual(page.posts.map(([path, body]) => [path, body.dir]), [['/api/launch', '/proj/storefront']]);

  await page.locator('#more').click();
  await page.locator('#more-menu').getByText('Logs').click();
  await until(() => page.locator('#logs').innerText(), 'the first line\nthe second line', 'the logs');
  await page.locator('#logs-close').click();

  await page.locator('#servers').evaluate(d => d.show()); // as when a server's tab failed to open
  for (const s of ['#home', '#tabs', '#new-fab']) assert.equal(await page.locator(s).isVisible(), false, `${s} under the servers`);
  assert.deepEqual(page.errors, []);
}

const checks = [
  ...[320, 390, 719, 720, 1024, 1440].flatMap(width => ['light', 'dark'].map(theme => [`nothing sticks out at ${width} px, ${theme}`, () => fits(width, theme)])),
  ['a long project name is cut, not wrapped', longName],
  ['Back from a chat returns to the tab and the place, on a phone', () => backToPlace(390)],
  ['Back from a chat returns to the tab and the place, beside it', () => backToPlace(1280)],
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
  ['a session that ends closes its chat; the arcs turn in step', changes],
  ['search, new session, logs, servers', tools],
];
const passed = await Promise.all(checks.map(async ([name, check]) => {
  try { await check(); console.log(`ok   ${name}`); return true; }
  catch (e) { console.log(`FAIL ${name}: ${e.message.replace(/\s+/g, ' ').slice(0, 600)}`); return false; }
}));
clearTimeout(limit);
await browser.close();
process.exit(passed.every(Boolean) ? 0 : 1);
