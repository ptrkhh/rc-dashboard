#!/usr/bin/env node
/* Checks the landing page and its live demo in Chromium, desktop and phone side by side.

     PLAYWRIGHT=... CHROME=... node scripts/check-landing.mjs [address]

   Without an address every request is answered here from the files, so nothing runs. With one,
   that site is checked instead: nothing is answered here, the checks that need that are skipped,
   and every outside link must answer 200. PLAYWRIGHT and CHROME as in screenshots.mjs. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium } = await import(process.env.PLAYWRIGHT || 'playwright');
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const LIVE = process.argv[2];
// Nothing listens here and nobody resolves the account service: every request is answered below.
const ORIGIN = LIVE ? new URL(LIVE).origin : 'http://127.0.0.1:23999';
const ACCOUNTS = 'https://accounts.invalid';
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.woff2': 'font/woff2' };
const PUBLIC = { '/dash.css': 'style.css', '/home.css': 'home/home.css', '/home-sessions.js': 'home/sessions.js', '/home-html.js': 'home/html.js', '/icon.svg': 'icon.svg', '/icon-light.svg': 'icon-light.svg', '/vendor/InterVariable.woff2': 'vendor/InterVariable.woff2' };
const DESK = { width: 1280, height: 900 }, SHORT = { width: 1280, height: 680 }, PHONE = { width: 390, height: 844 };

const limit = setTimeout(() => { console.log('FAIL took over a minute'); process.exit(1); }, 58_000);
const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });

async function answer(route, edit) {
  const { pathname } = new URL(route.request().url());
  // The relay's own headers: nothing it answers may be framed, and only pictures and the font are kept.
  const headers = { 'x-frame-options': 'DENY', ...(/\.(webp|svg|woff2)$/.test(pathname) ? {} : { 'cache-control': 'no-store' }) };
  if (pathname === '/config.json') return route.fulfill({ headers, json: { url: ACCOUNTS, key: 'made-up' } });
  const path = pathname === '/' ? '/index.html' : pathname;
  const file = PUBLIC[path] ? join(ROOT, 'public', PUBLIC[path]) : join(ROOT, 'crates/relay/page', path);
  let body;
  try { body = await readFile(file); } catch { return route.fulfill({ headers, status: 404, body: '' }); }
  if (edit?.[path]) body = edit[path](body.toString());
  return route.fulfill({ headers, contentType: TYPES[extname(path)], body });
}

/* The demo takes two quick clicks at one place for a double tap. A person means it so, a script does not: wait there.
   Only the height counts, because the views slide in from the side. */
let unhurried = page => {
  const Locator = Object.getPrototypeOf(page.locator('body')), { click } = Locator, last = new WeakMap();
  Locator.click = async function (options) {
    if (String(this).includes('contentFrame')) await toDemo(this.page()); // typing at its foot may have scrolled its head away
    const box = await this.boundingBox(), y = box.y + box.height / 2, was = last.get(this.page());
    if (was && Math.abs(y - was.y) < 100) await new Promise(r => setTimeout(r, was.time + 450 - Date.now()));
    await click.call(this, options);
    last.set(this.page(), { y, time: Date.now() });
  };
  unhurried = () => {}; // once for all pages
};

/* A page of its own context, at the landing page. `errors` and `offsite` fill as it runs. */
async function open(options = {}, { edit, before, waitUntil = 'load' } = {}) {
  const context = await browser.newContext({ viewport: DESK, ...options });
  if (!LIVE) await context.route(`${ORIGIN}/**`, r => answer(r, edit));
  await before?.(context);
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  unhurried(page);
  const errors = [], offsite = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => m.type() === 'error' && errors.push(`${m.text()} ${m.location().url}`));
  page.on('request', r => { const u = new URL(r.url()); if (u.protocol !== 'data:' && u.origin !== ORIGIN) offsite.push(r.url()); });
  await page.goto(`${ORIGIN}/`, { waitUntil });
  return { page, errors, offsite, f: page.frameLocator('#df') };
}

/* Waits until `get` gives a value matching `want`, then asserts it, so a miss shows what was there. */
async function until(get, want, what = '') {
  const fits = v => want instanceof RegExp ? want.test(v) : v === want;
  for (const end = Date.now() + 12_000; Date.now() < end;) {
    if (fits(await get())) return;
    await new Promise(r => setTimeout(r, 60));
  }
  const v = await get();
  want instanceof RegExp ? assert.match(String(v), want, what) : assert.equal(v, want, what);
}

/* Nothing may stick out of the window. html and body clip sideways, so scrollWidth alone would
   never tell: look for boxes past the edge that no box of the page's own clips. */
const sticking = () => {
  const out = [], width = document.documentElement.clientWidth;
  for (const e of document.querySelectorAll('body *')) {
    const r = e.getBoundingClientRect();
    if (!r.width || !e.checkVisibility() || (r.right <= width + 1 && r.left >= -1)) continue;
    let a = e.parentElement;
    while (a && a !== document.body && getComputedStyle(a).overflowX === 'visible') a = a.parentElement;
    if (!a || a === document.body) out.push(`${e.tagName}.${e.getAttribute('class')} ${Math.round(r.left)}..${Math.round(r.right)} of ${width}`);
  }
  if (document.documentElement.scrollWidth > width) out.push(`scrollWidth ${document.documentElement.scrollWidth} of ${width}`);
  return out.slice(0, 5);
};
/* Nothing slides or fades in the demo any more; what turns for ever does not count. */
const settled = page => until(() => page.frames()[1].evaluate(() => document.getAnimations().filter(a => a.effect.getTiming().iterations !== Infinity).length), 0, 'something still moves');
const noSideways = async (page, what) => {
  assert.deepEqual(await page.evaluate(sticking), [], `${what}: sideways`);
  assert.equal(await page.locator('.dev').evaluate(e => e.scrollTop), 0, `${what}: the screen moved inside the phone`);
  const inner = page.frames()[1];
  if (inner) await settled(page);
  // the demo's views are fixed panels, which add nothing to its scrollWidth: look at the boxes there too
  if (inner && await page.locator('#demo').isVisible()) assert.deepEqual([...await inner.evaluate(sticking), ...await inner.evaluate(overflowing)], [], `${what}: the demo sideways`);
};

/* The demo's boxes that scroll or clip hide what sticks out of them: they must have nothing sideways. */
const overflowing = () => [...document.querySelectorAll('#home, .p-fold.whole, .chat-log, .chat-cards, .tty, .browser-stage')]
  .filter(e => e.scrollWidth > e.clientWidth + 1).map(e => `.${e.className} ${e.scrollWidth} of ${e.clientWidth}`);

/* html scrolls smoothly, which a click inside the frame does not wait for: bring the demo in first. */
const toDemo = page => page.evaluate(() => document.querySelector('.dev').scrollIntoView({ block: 'nearest', behavior: 'instant' }));

/* A session of the list by its title, and what is on its row: the row itself, its past box, a button in that box. */
const title = name => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
const item = (f, name) => f.locator('.h-item', { has: f.locator('.h-title', { hasText: title(name) }) });
const chatOf = (f, name) => item(f, name).locator('[data-chat]');
const unfold = (f, name) => item(f, name).locator('[data-past]').click();
/* What the small menu says, and a tap on one of its rows. */
const pickIn = (f, label) => f.locator('#popup button', { hasText: title(label) }).click();
const answerIt = async f => { await f.locator('.h-card').click(); await f.locator('.chat-card-opt').first().click(); await f.locator('.chat-card-actions button').click(); };

/* Every feature of the demo, by pointer. */
async function clickThrough(viewport) {
  const { page, f, errors, offsite } = await open({ viewport });
  const text = s => () => f.locator(s).innerText();
  const has = (s, re) => until(text(s), re, s);
  const focused = () => page.evaluate(() => { const a = document.getElementById('df').contentDocument.activeElement; return a.getAttribute('aria-label') || a.dataset.key || a.id; });
  const button = name => f.locator(`[aria-label="${name}"]`);
  const tabs = () => f.locator('#tabs button').allInnerTexts();
  const tab = name => f.locator('#tabs button', { hasText: name }).click();
  let step = 'first view';
  try {
    await f.locator('.h-card').waitFor();
    await has('.h-card', /mobile-app[\s\S]*Where should offline drafts be stored\?/);
    assert.equal(await page.evaluate(() => document.activeElement.tagName), 'BODY', 'the page keeps the focus');
    assert.deepEqual((await tabs()).map(t => t.split('\n')[0].trim()), ['All', 'storefront', 'mobile-app', 'api-gateway']);
    assert.deepEqual(await f.locator('.h-now h2').allInnerTexts().then(all => all.map(t => t.trim())), ['Needs you', 'storefront', 'api-gateway']);
    await noSideways(page, 'first view');

    step = 'answer';
      await f.locator('.h-card').click();
    await has('#chat-state', /^Needs your answer$/);
    await settled(page);
    assert.ok(await f.locator('.chat-card-actions button').evaluate(b => { const r = b.getBoundingClientRect(); return r.bottom <= b.closest('.chat-cards').getBoundingClientRect().bottom + 1 && r.bottom <= innerHeight; }), 'Submit in view with no scrolling inside the demo');
    assert.equal(await f.locator('#chat-form').count(), 0, 'the question is where the message field was');
    await noSideways(page, 'the question');
    await f.locator('.chat-card-opt').first().click();
    await f.locator('.chat-card-actions button').click();
    await has('#chat', /Got it: SQLite/);
    await has('.chat-title', /^Save posts offline$/);
    await has('#chat-state', /^Finished just now$/);
    await until(() => page.locator('#pet').innerText(), 'Bye, koala. That session has a real name now.');
    await until(() => page.locator('#say').innerText(), 'Live demo with sample data. Tap anything to try it.');
    await f.locator('#chat-close').click();
    await has('.h-now', /Nothing needs you[\s\S]*Save posts offline/);
    assert.equal(await f.locator('.h-card').count(), 0);

    step = 'usage and hardware';
    await f.locator('#server').click();
    await settled(page);
    await has('#panel', /Claude[\s\S]*Resets in 2h 20m[\s\S]*Codex[\s\S]*13\.4 of 32 GB/);
    await noSideways(page, 'the panel');
    await f.locator('.p-grab').click();
    await until(() => f.locator('.p-fold').isVisible(), false);

    step = 'new session: model, effort, folder';
    await tab('storefront');
    await f.locator('#new-fab').click();
    assert.equal(await f.locator('#dir').inputValue(), '/home/dev/projects/storefront', 'the project of the tab');
    await f.locator('#effort .cb-trigger').click();
    assert.equal((await text('#effort .cb-menu')()).replace(/\s+/g, ' '), 'Low Medium High xHigh Max');
    await f.locator('#effort li', { hasText: 'xHigh' }).click();
    await f.locator('#model .cb-trigger').click();
    await f.locator('#model li', { hasText: 'Terminal' }).click();
    assert.equal(await f.locator('#effort').count(), 0);
    const model = f.locator('#model .cb-trigger');
    for (const key of ['Enter', 'ArrowUp', 'ArrowUp', 'ArrowUp', 'Enter']) await model.press(key);
    await has('#model .cb-current', /GPT-6\.1-Sol/);
    await f.locator('#effort .cb-trigger').click();
    await f.locator('#effort li', { hasText: 'xHigh' }).click();
    await button('Browse folders').click();
    const tall = () => f.locator('#picker').evaluate(e => e.offsetHeight), high = await tall();
    await f.locator('.picker-tabs button', { hasText: 'Favorites' }).click();
    await has('.picker-list', /^mobile-app\s[\s\S]*storefront/);
    assert.equal(await tall(), high, 'the picker keeps its height');
    await f.locator('.picker-tabs button', { hasText: 'Browse' }).click();
    await f.locator('.pk-main', { hasText: 'docs-site' }).click();
    await f.locator('text=Use this folder').click();
    assert.equal(await f.locator('#dir').inputValue(), '/home/dev/projects/docs-site');
    await noSideways(page, 'New session');
    await f.locator('#launch').click();
    await has('#tabs [aria-selected=true]', /^docs-site$/);
    await has('.h-now', /penguin[\s\S]*Starting/);
    await until(() => chatOf(f, 'penguin').count(), 1);
    await chatOf(f, 'penguin').click();
    await has('#chat', /Codex is ready in docs-site/);
    await has('.chat-chip', /gpt-6\.1-sol · xhigh/);
    await f.locator('#chat-close').click();
    await until(focused, `session:${await item(f, 'penguin').locator('[data-key]').first().evaluate(e => e.dataset.key.split(':')[1])}`);

    step = 'task list, changes, settings';
    await f.locator('#tabs [data-all]').click();
    await chatOf(f, 'panda').click();
    await f.locator('.chat-todo-sum').click();
    await has('.chat-todo-list', /postcode rules/);
    await noSideways(page, 'a chat');
    await f.locator('#chat-more').click();
    await pickIn(f, 'Changes');
    await has('dialog', /US_ZIP/);
    await f.locator('dialog [aria-label=Close]').click();
    await f.locator('.chat-sub').click();
    await has('dialog', /61k of 200k tokens/);
    await f.locator('dialog .cb-trigger').nth(1).click();
    await f.locator('dialog li', { hasText: 'Max' }).click();
    await f.locator('text=Apply').click();
    await has('.chat-chip', /opus · max/i);

    step = 'a draft survives a redraw';
    assert.doesNotMatch(await text('#chat')(), /All 21/, 'the reply came before the typing began: nothing is redrawn under it');
    await f.locator('#chat-input').fill('half typed');
    await has('#chat', /All 21 checkout tests pass/);
    assert.equal(await f.locator('#chat-input').inputValue(), 'half typed');

    step = 'what is typed stays text';
    await f.locator('#chat-input').fill('<b>hi</b>');
    await f.locator('#chat-input').press('Enter');
    await has('#chat', /<b>hi<\/b>[\s\S]*straight to Claude Code/);

    step = 'stop';
    await f.locator('#chat-input').fill('again');
    await f.locator('#chat-go').click();
    await has('#chat-go', /^Stop$/);
    await f.locator('#chat-go').click();
    await has('#chat', /Stopped/);

    step = 'terminal, from the chat and back to it';
    await f.locator('#chat-term').click();
    await has('#term', /Stopped/);
    await noSideways(page, 'the terminal');
    const tty = f.locator('.tty input');
    await tty.fill('/model');
    for (const key of ['Enter', 'ArrowDown', 'Enter']) await tty.press(key);
    await has('#term', /Model set to Haiku/);
    await f.locator('#term-close').click();
    await has('.chat-chip', /haiku/i);
    await until(focused, 'Terminal');

    step = 'browser, from the chat and from the project';
    await f.locator('#chat-browser').click();
    await has('#browser .term-title', /^Browser · storefront$/);
    await f.locator('#dp').fill('BS1 4DJ');
    await has('#browser', /Looks good/);
    await f.locator('text=Continue to payment').click();
    await has('#browser', /It works/);
    await f.locator('#browser [role=tab]').nth(1).click();
    await has('#browser', /#1042/);
    await noSideways(page, 'the browser');
    await f.locator('#browser-close').click();
    await until(focused, 'Browser');
    await f.locator('#chat-close').click();
    await tab('storefront');
    await f.locator('.h-top [data-web]').click();
    await has('#browser .term-title', /^Browser · storefront$/);
    await f.locator('#browser-close').click();

    step = 'search';
    await f.locator('#find-open').click();
    await f.locator('#search').fill('postgres');
    await has('.h-said', /^1 match$/);
    await f.locator('#search').fill('feat/checkout');
    await has('.h-now', /^storefront[\s\S]*Checkout postcode validation/);
    await f.locator('#search').fill('zzz');
    await has('.h-said', /^No matches$/);
    await f.locator('#search-clear').click();
    await f.locator('#tabs [data-all]').click();

    step = 'an old session: unfold, pin, rename, resume, hide';
    const POSTGRES = 'Staging to Postgres 17', old = () => f.locator('.h-past .h-title').allInnerTexts();
    assert.deepEqual((await old()).slice(0, 2), ['Ship release 2.4', 'Easier start guide']);
    await unfold(f, 'Keep failed exports');
    await settled(page);
    assert.ok(await item(f, 'Keep failed exports').evaluate(e => e.getBoundingClientRect().bottom <= innerHeight + 1), 'the last session unfolded is not in view');
    await unfold(f, 'Keep failed exports');
    await settled(page);
    await unfold(f, POSTGRES);
    await until(() => item(f, POSTGRES).locator('[data-resume]').isVisible(), true);
    await noSideways(page, 'an unfolded session');
    await item(f, POSTGRES).locator('.pick .cb-trigger').nth(1).click();
    await item(f, POSTGRES).locator('.pick li', { hasText: 'high' }).last().click();
    await item(f, POSTGRES).locator('[data-menu]').click();
    await pickIn(f, 'Pin');
    await until(async () => (await old()).indexOf(POSTGRES) < 2, true, 'it is not among the pinned ones');
    await item(f, POSTGRES).locator('[data-menu]').click();
    await pickIn(f, 'Rename');
    await f.locator('.rename-input').fill('Postgres move');
    await f.locator('.rename-input').press('Enter');
    await item(f, 'Postgres move').locator('[data-resume]').click();
    await has('#toast', /Postgres move is running/);
    await f.locator('#toast button').click();
    await has('#chat', /rehearse the rollback/);
    await has('.chat-chip', /high/);
    await f.locator('#chat-close').click();
    await unfold(f, 'Easier start guide');
    await item(f, 'Easier start guide').locator('[data-menu]').click();
    await pickIn(f, 'Hide');
    await pickIn(f, 'Sure?');
    await until(() => item(f, 'Easier start guide').count(), 0);

    step = 'end, in two steps';
    await chatOf(f, 'Postgres move').click();
    await f.locator('.chat-end').click();
    await has('.chat-end', /^End it\?$/);
    await f.locator('.chat-end').click();
    await until(() => f.locator('#chat').count(), 0);
    await until(async () => (await old()).indexOf('Postgres move') < 2, true, 'a pinned session that ends is among the pinned ones');

    step = 'a plain terminal';
    await f.locator('#new-fab').click();
    await f.locator('#model .cb-trigger').click();
    await f.locator('#model li', { hasText: 'Terminal' }).click();
    await f.locator('#launch').click();
    await until(() => f.locator('.h-now [data-term]').count(), 1);
    await f.locator('.h-now [data-term]').click();
    await f.locator('.tty input').fill('ls');
    await f.locator('.tty input').press('Enter');
    await has('#term', /nothing ran/);
    await f.locator('#term-more').click();
    await pickIn(f, 'End session');
    await pickIn(f, 'End it?');
    await until(() => f.locator('.h-now [data-term]').count(), 0);

    step = 'Remote Control, dark theme';
    await f.locator('#tabs [data-all]').click();
    assert.ok(await f.locator('.h-now [data-claude]').count() > 0);
    await f.locator('#more').click();
    await f.locator('#rc').click();
    assert.equal(await f.locator('.h-now [data-claude]').count(), 0);
    await noSideways(page, 'Remote Control off');
    await f.locator('#rc').click();
    await f.locator('#th').click();
    assert.equal(await f.locator('html').getAttribute('data-theme'), 'dark');
    await f.locator('#th').click();
    await f.locator('#title').click({ position: { x: 5, y: 5 } });
    assert.equal(await f.locator('.more-menu').isVisible(), false);

    step = 'nothing amiss';
    await noSideways(page, 'after the clicks');
    assert.deepEqual(errors, []);
    assert.deepEqual(offsite, []);
  } catch (e) { e.message = `${step}: ${e.message}`; throw e; }
}

async function keyboard() {
  const { page, f, errors } = await open({ reducedMotion: 'reduce' });
  await f.locator('.h-card').waitFor();
  // What has the focus: its name, and where it is (the view it is in, 'list', or the landing page).
  const focus = () => page.evaluate(() => {
    let a = document.activeElement, place = 'page';
    if (a.id === 'df') { a = a.contentDocument.activeElement; place = a.closest('#chat, #term, #browser, dialog')?.id ?? (a.closest('.app') ? 'list' : 'frame'); }
    return { name: (a.getAttribute('aria-label') || a.querySelector('.h-title')?.textContent || a.textContent || a.id).trim().slice(0, 40), place };
  });
  const at = async () => (await focus()).name;
  const tabTo = async (name, key = 'Tab') => {
    for (let i = 0; i < 80; i++) { await page.keyboard.press(key); if (await at() === name) return; }
    assert.fail(`${key} never reaches ${name}`);
  };
  /* Tab both ways until it leaves the demo: the list behind the open view never gets the focus. */
  const confined = async view => {
    for (const [out, back] of [['Shift+Tab', 'Tab'], ['Tab', 'Shift+Tab']]) {
      let now = await focus();
      for (let i = 0; i < 80 && now.place !== 'page'; i++) {
        assert.notEqual(now.place, 'list', `${view} open, ${out}: the list has the focus, on ${now.name}`);
        await page.keyboard.press(out);
        now = await focus();
      }
      assert.equal(now.place, 'page', `${view} open: ${out} never leaves the demo`);
      await page.keyboard.press(back);
      assert.equal((await focus()).place, view, `${back} from the page lands in the open view`);
    }
  };
  await page.focus('.hero a[href="#why"]');
  await page.keyboard.press('Tab');
  assert.equal((await focus()).place, 'list', 'Tab from the page lands in the demo');
  const enter = async (name, then) => { await tabTo(name); await page.keyboard.press('Enter'); await until(at, then); };
  // The tabs are one stop, and the arrows go along them.
  await tabTo('All 1');
  await page.keyboard.press('ArrowRight');
  await until(at, 'storefront');
  await page.keyboard.press('Enter');
  await until(() => f.locator('#tabs [aria-selected=true]').innerText(), 'storefront');
  assert.equal(await at(), 'storefront');
  await page.keyboard.press('Home');
  await page.keyboard.press('Enter');
  // The question, and back to its row.
  await enter('mobile-app', 'Back');
  await confined('chat');
  await tabTo('Back', 'Shift+Tab');
  await page.keyboard.press('Enter');
  await until(at, 'mobile-app');
  await enter('panda', 'Back, 1 other needs you');
  const asked = Date.now();
  await until(() => f.locator('#chat').innerText(), /All 21/, 'reduced motion');
  assert.ok(Date.now() - asked < 3000, 'reduced motion: no waiting');
  // The small menu: the arrows walk it, Escape gives the focus back.
  await tabTo('More');
  await page.keyboard.press('Enter');
  await until(at, 'Changes');
  await page.keyboard.press('ArrowUp');
  await until(at, 'End session');
  await page.keyboard.press('Escape');
  await until(at, 'More');
  assert.equal(await f.locator('#popup').isVisible(), false);
  // The terminal and the browser lie on the chat, and go back to it.
  for (const [view, button, close] of [['browser', 'Browser', 'Close browser'], ['term', 'Terminal', 'Close terminal']]) {
    await tabTo(button, 'Shift+Tab');
    await page.keyboard.press('Enter');
    await until(at, close);
    await confined(view);
    await tabTo(close, 'Shift+Tab');
    await page.keyboard.press('Enter');
    await until(at, button);
    await tabTo('More');
  }
  await tabTo('Back, 1 other needs you', 'Shift+Tab');
  await page.keyboard.press('Enter');
  await until(at, 'panda');
  // An old session unfolds and folds under the focus.
  await tabTo('Easier start guide');
  for (const open of ['true', 'false', 'true']) { await page.keyboard.press('Enter'); await until(() => f.locator('.h-past [data-past]').nth(1).getAttribute('aria-expanded'), open); assert.equal(await at(), 'Easier start guide'); }
  // In the demo's terminal Tab completes "/model"; any other Tab, and every Shift+Tab, leaves the field.
  await tabTo('panda', 'Shift+Tab');
  await page.keyboard.press('Enter');
  await tabTo('Terminal');
  await page.keyboard.press('Enter');
  await until(at, 'Close terminal');
  const tty = f.locator('.tty input');
  for (const [typed, key, then, stays] of [['/mo', 'Tab', '/model', true], ['/mo', 'Shift+Tab', '/mo', false], ['/model', 'Tab', '/model', false], ['/x', 'Tab', '/x', false], ['/x', 'Shift+Tab', '/x', false]]) {
    await tty.fill(typed);
    await page.keyboard.press(key);
    assert.deepEqual([await tty.inputValue(), await at() === 'Terminal input'], [then, stays], `${key} on "${typed}": the text, and whether the field keeps the focus`);
  }
  assert.deepEqual(errors, []);
}

/* A redraw, by a click or by a reply that arrives, leaves focus, typed text and place where they were. */
async function demoPage() {
  const { page, f, errors } = await open();
  await f.locator('.h-card').waitFor();
  const button = name => f.locator(`[aria-label="${name}"]`);
  const press = async (control, key = 'Enter') => { await control.focus(); await page.keyboard.press(key); };
  const has = locator => until(() => locator.evaluate(e => e === document.activeElement), true, 'the focus is elsewhere');
  const chat = name => chatOf(f, name).click();
  const send = async text => { await f.locator('#chat-input').fill(text); await f.locator('#chat-input').press('Enter'); };
  const replied = (where = '#chat-log') => until(() => f.locator(where).innerText(), /nobody is working on that/, 'the reply');
  const waiting = async (where = '#chat-log') => assert.doesNotMatch(await f.locator(where).innerText(), /nobody is working on that/, 'the reply came before the action: the check tests nothing');
  const menu = async (name, label) => { await press(item(f, name).locator('[data-menu]')); await pickIn(f, label); };
  const renameTo = async (from, to) => { await menu(from, 'Rename'); await f.locator('.rename-input').fill(to); await f.locator('.rename-input').press('Enter'); };
  return { page, f, errors, button, press, has, chat, send, replied, waiting, menu, renameTo };
}
const redraw = run => async () => { const d = await demoPage(); await run(d); assert.deepEqual(d.errors, []); };
const redraws = [
  ['focus stays through a rename and a pin', redraw(async d => {
    await unfold(d.f, 'Easier start guide');
    await d.renameTo('Easier start guide', 'Docs');
    await d.has(item(d.f, 'Docs').locator('[data-menu]'));
    await d.menu('Docs', 'Pin');
    await d.has(item(d.f, 'Docs').locator('[data-menu]'));
  })],
  ['focus stays on a session a reply renames', redraw(async d => {
    await answerIt(d.f);
    await d.f.locator('#chat-close').click();
    await d.has(chatOf(d.f, 'koala'));
    await d.has(chatOf(d.f, 'Save posts offline'));
  })],
  ['focus stays on the task list through a reply', redraw(async d => {
    await d.chat('panda');
    await d.send('hello');
    await d.f.locator('.chat-todo-sum').focus();
    await d.replied();
    await d.has(d.f.locator('.chat-todo-sum'));
  })],
  ...[['Changes', '#chat-more', d => pickIn(d.f, 'Changes')], ['Session settings', '.chat-chip', () => {}]].map(([title, opener, then]) => [`closing ${title} after a reply goes back to its button`, redraw(async d => {
    await d.chat('panda');
    await d.send('hello');
    await d.press(d.f.locator(opener));
    await then(d);
    await d.waiting();
    await d.replied();
    await d.page.keyboard.press('Escape');
    await until(() => d.f.locator('dialog').count(), 0);
    await d.has(d.f.locator(opener));
  })]),
  ['an open dropdown stays open through a reply', redraw(async d => {
    await unfold(d.f, 'Easier start guide');
    await d.chat('panda');
    await d.send('hello');
    await d.f.locator('#chat-close').click();
    const effort = item(d.f, 'Easier start guide').locator('.pick .cb-trigger').nth(1);
    await d.press(effort);
    await d.waiting('.h-now');
    await d.replied('.h-now');
    assert.equal(await effort.getAttribute('aria-expanded'), 'true');
    await d.has(effort);
  })],
  ['a title with quotes can be opened, closed and ended', redraw(async d => {
    await d.chat('fox');
    await d.f.locator('#chat-more').click();
    await pickIn(d.f, 'Rename');
    await d.f.locator('.rename-input').fill('say "hi"');
    await d.f.locator('.rename-input').press('Enter');
    await until(() => d.f.locator('.chat-title').innerText(), 'say "hi"');
    await d.press(d.f.locator('#chat-close'));
    await d.has(chatOf(d.f, 'say "hi"'));
    await d.page.keyboard.press('Enter');
    await d.press(d.f.locator('#chat-more'));
    await pickIn(d.f, 'End session');
    await pickIn(d.f, 'End it?');
    await until(() => d.f.locator('.h-past').innerText(), /say "hi"/);
    await d.has(d.f.locator('#tabs [aria-selected=true]'));
  })],
  ['a chat gives the list back where it was', redraw(async d => {
    const list = d.f.locator('#home');
    await list.evaluate(e => { e.scrollTop = 150; });
    await chatOf(d.f, 'fox').click();
    await d.f.locator('#chat-close').click();
    assert.equal(await list.evaluate(e => e.scrollTop), 150);
  })],
  ['the second of two quick taps does nothing', redraw(async d => {
    await d.f.locator('.h-card').click();
    await d.f.locator('.chat-card-opt').first().click();
    await d.f.locator('.chat-card-actions button').dblclick(); // Stop comes where Submit was
    await until(() => d.f.locator('#chat').innerText(), /Got it: SQLite/);
    await settled(d.page);
    await d.f.locator('.chat-end').dblclick();
    await d.page.waitForTimeout(300);
    assert.equal(await d.f.locator('.chat-end').innerText(), 'End it?');
  })],
  ['Open in the toast works over another view', redraw(async d => {
    await unfold(d.f, 'Easier start guide');
    await item(d.f, 'Easier start guide').locator('[data-resume]').click();
    await d.f.locator('.h-now [data-web]').click();
    await d.f.locator('#toast button').click();
    await until(() => d.f.locator('.chat-title').innerText(), 'Easier start guide');
    await until(() => d.f.locator('.browser').count(), 0);
    await d.f.locator('#chat-close').click();
    await until(() => d.f.locator('.chat').count(), 0);
    assert.equal(await d.f.locator('.app').evaluate(e => e.inert), false, 'the list is out of reach');
  })],
  ['"All projects" unfolds and folds', redraw(async d => {
    await d.chat('fox');
    await d.f.locator('.chat-title').waitFor();
    await d.f.locator('#chat-more').click();
    await pickIn(d.f, 'End session');
    await pickIn(d.f, 'End it?');
    await until(() => d.f.locator('.h-quiet').count(), 3);
    const more = d.f.locator('[data-more=quiet]');
    for (const n of [4, 3]) { await d.press(more); await until(() => d.f.locator('.h-quiet').count(), n); await d.has(more); }
  })],
  ['a menu gives the focus back after a reply', redraw(async d => {
    await d.chat('panda');
    await d.send('hello');
    await d.press(d.f.locator('#chat-more'));
    await d.waiting();
    await d.replied();
    await d.page.keyboard.press('Escape');
    await d.has(d.f.locator('#chat-more'));
  })],
  ['"Other answer" survives Session settings', redraw(async d => {
    await d.f.locator('.h-card').click();
    await d.f.locator('.chat-card-other').fill('Both');
    await d.f.locator('.chat-sub').click();
    await d.f.locator('text=Apply').click();
    assert.equal(await d.f.locator('.chat-card-other').inputValue(), 'Both');
    assert.ok(await d.f.locator('.chat-card-actions button').isEnabled());
  })],
  ['"Other answer" survives a reply', redraw(async d => {
    await d.f.locator('.h-card').click();
    await d.f.locator('#chat-term').click();
    await d.f.locator('.tty input').fill('hello');
    await d.f.locator('.tty input').press('Enter');
    await d.f.locator('#term-close').click();
    await d.f.locator('.chat-card-other').pressSequentially('Both');
    await d.replied();
    assert.equal(await d.f.locator('.chat-card-other').inputValue(), 'Both');
    await d.has(d.f.locator('.chat-card-other'));
  })],
  ['a reply leaves the caret where it was', redraw(async d => {
    await d.chat('panda');
    await d.send('hello');
    const input = d.f.locator('#chat-input');
    await input.fill('half typed');
    await input.evaluate(e => e.setSelectionRange(4, 4));
    await d.waiting();
    await d.replied();
    assert.deepEqual(await input.evaluate(e => [e.value, e.selectionStart, e === document.activeElement]), ['half typed', 4, true]);
  })],
  ['a reply leaves a scrolled-up terminal where it was', redraw(async d => {
    await d.chat('panda');
    await d.f.locator('#chat-term').click();
    const tty = d.f.locator('.tty');
    await d.f.locator('.tty input').fill('hello '.repeat(200)); // long enough to scroll
    await d.f.locator('.tty input').press('Enter');
    assert.ok(await tty.evaluate(e => e.scrollHeight - e.clientHeight > 100), 'the terminal has something to scroll');
    await tty.evaluate(e => { e.scrollTop = 0; });
    await d.waiting('.tty');
    await until(() => tty.innerText(), /nobody is working on that/);
    assert.equal(await tty.evaluate(e => e.scrollTop), 0);
  })],
  ['a key in a scrolled-up terminal shows the prompt', redraw(async d => {
    await d.chat('panda');
    await d.f.locator('#chat-term').click();
    const tty = d.f.locator('.tty');
    await d.f.locator('.tty input').fill('hello '.repeat(200));
    await d.f.locator('.tty input').press('Enter');
    await until(() => tty.innerText(), /nobody is working on that/);
    const below = () => tty.evaluate(e => e.scrollHeight - e.clientHeight - e.scrollTop);
    const top = () => tty.evaluate(e => { e.scrollTop = 0; });
    await top();
    await d.button('PgDn').click();
    assert.ok(await below() > 8, 'PgDn pages, it does not jump to the end');
    for (const key of ['Up', 'Left', 'Esc', 'Enter']) {
      await top();
      await d.button(key).click();
      assert.ok(await below() < 8, `${key}: the prompt is out of sight`);
    }
  })],
];

async function noScript() {
  const { page } = await open({ javaScriptEnabled: false });
  assert.match(await page.locator('#landing').innerText(), /One remote for[\s\S]*Fair questions/);
  assert.equal(await page.locator('#demo').isVisible(), false);
  assert.equal(await page.locator('#copy').isVisible(), false);
}

/* A demo.js that fails leaves no empty box, and the other scripts still run. */
async function broken(how, change) {
  let applied = false;
  const edit = { '/demo.js': src => { const out = change(src); applied = out !== src; return out; } };
  let thrown;
  const failed = new Promise(r => { thrown = r; });
  const { page } = await open({ viewport: PHONE }, { edit, before: c => c.on('weberror', thrown) });
  await failed; // the drawing one throws when the frame loads, after the page has
  assert.ok(applied, `${how}: demo.js was not changed`);
  assert.equal(await page.locator('#demo').isVisible(), false, `${how}: the demo box shows`);
  assert.equal(await page.locator('#copy').isVisible(), true, `${how}: landing.js did not run`);
}
const allBroken = () => Promise.all([
  broken('cut short', s => s.slice(0, s.length >> 1)),
  broken('throws at once', s => `null.x = 1;\n${s}`),
  broken('throws while drawing', s => s.replace('S.build(', 'null.build(')),
]);

async function swipe() {
  await Promise.all([['the list', '#home'], ['the title', '#title'], ['the chat', '#chat-log']].map(async ([what, where]) => {
    const { page, f } = await open({ viewport: PHONE, isMobile: true, hasTouch: true });
    await f.locator('.h-card').waitFor();
    if (where === '#chat-log') { await f.locator('.h-card').click(); await settled(page); }
    else await f.locator('#home').evaluate(e => { e.scrollTop = e.scrollHeight; }); // at its end: the swipe has nothing left there
    await page.evaluate(() => document.querySelector('.dev').scrollIntoView({ behavior: 'instant' }));
    const from = await page.evaluate(() => scrollY);
    const box = await f.locator(where).boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height - (where === '#home' ? 200 : 10);
    assert.equal(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.id, [x, y]), 'df');
    const touch = await page.context().newCDPSession(page);
    const send = (type, at) => touch.send('Input.dispatchTouchEvent', { type, touchPoints: at == null ? [] : [{ x, y: at }] });
    await send('touchStart', y);
    for (let i = 1; i <= 8; i++) { await send('touchMove', y - i * 40); await page.waitForTimeout(16); }
    await send('touchEnd');
    await until(() => page.evaluate(from => scrollY > from + 100, from), true, `the swipe over ${what} did not move the page`);
  }));
}

/* Widths the click-through does not use, and a phone turned on its side with the chat open. */
async function narrow() {
  await Promise.all([{ width: 320, height: 700 }, PHONE].map(async viewport => {
    const { page, f, errors } = await open({ viewport, isMobile: true, hasTouch: true });
    await f.locator('.h-card').waitFor();
    await noSideways(page, `${viewport.width} px`);
    await f.locator('.h-card').click();
    await f.locator('.chat-card-opt').first().waitFor();
    await noSideways(page, `${viewport.width} px, the question`);
    await page.setViewportSize({ width: viewport.height, height: viewport.width });
    await f.locator('.chat-card-opt').first().waitFor();
    await noSideways(page, 'turned on its side');
    assert.deepEqual(errors, []);
  }));
}

async function comparison() {
  const { page } = await open({ viewport: PHONE });
  const rows = await page.locator('.why tbody tr').evaluateAll(rows => rows.map(tr => [...tr.querySelectorAll('td')]
    .filter(td => td.checkVisibility() && td.getBoundingClientRect().height > 0 && (b => b.content === `"${td.dataset.by}"` && b.display !== 'none')(getComputedStyle(td, '::before'))).map(td => td.dataset.by).join()));
  assert.ok(rows.length >= 7);
  for (const row of rows) assert.equal(row, 'RC Dashboard,Claude Remote Control,Codex on mobile');
}

/* Text against what is painted behind it, in whichever document this runs. */
const faint = () => {
  const paint = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const rgba = c => { paint.clearRect(0, 0, 1, 1); paint.fillStyle = c; paint.fillRect(0, 0, 1, 1); const d = paint.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
  const over = ([r, g, b, a], under) => [r, g, b].map((v, i) => v * a + under[i] * (1 - a));
  const light = c => { const [r, g, b] = c.map(v => (v /= 255) <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4); return .2126 * r + .7152 * g + .0722 * b; };
  const out = [];
  for (const e of document.querySelectorAll('body *')) {
    if (!e.checkVisibility() || e.closest(':disabled') || ![...e.childNodes].some(n => n.nodeType === 3 && n.data.trim())) continue;
    const under = [];
    for (let a = e; a; a = a.parentElement) under.unshift(rgba(getComputedStyle(a).backgroundColor));
    const bg = under.reduce((base, c) => over(c, base), [255, 255, 255]);
    const [a, b] = [light(over(rgba(getComputedStyle(e).color), bg)), light(bg)];
    const ratio = (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
    if (ratio < 4.5) out.push(`${ratio.toFixed(2)} ${e.textContent.trim().slice(0, 40)}`);
  }
  return out;
};
async function contrast() {
  await Promise.all([DESK, PHONE].flatMap(viewport => ['light', 'dark'].map(async colorScheme => {
    const { page, f } = await open({ viewport, colorScheme });
    await f.locator('.h-card').waitFor();
    await page.locator('.faq details').evaluateAll(all => all.forEach(d => { d.open = true; }));
    await page.locator('.start details').evaluate(d => { d.open = true; });
    const inner = page.frames()[1], where = `${viewport.width} px, ${colorScheme}`;
    assert.deepEqual(await page.evaluate(faint), [], `the page, ${where}`);
    assert.deepEqual(await inner.evaluate(faint), [], `the demo's first view, ${where}`);
    await unfold(f, 'Easier start guide');
    await settled(page);
    assert.deepEqual(await inner.evaluate(faint), [], `an unfolded session, ${where}`);
    await f.locator('.h-card').click();
    await settled(page);
    assert.deepEqual(await inner.evaluate(faint), [], `the question, ${where}`);
    await f.locator('#chat-close').click();
    await chatOf(f, 'panda').click();
    await f.locator('#chat-more').click();
    await pickIn(f, 'Changes');
    await f.locator('dialog .diff-hunk').first().waitFor();
    assert.deepEqual(await inner.evaluate(faint), [], `Changes, ${where}`);
  })));
}

async function pictures() {
  for (const viewport of [DESK, PHONE]) {
    const { page } = await open({ viewport });
    const found = await page.locator('img[src^="/img/"]').evaluateAll(all => Promise.all(all.map(async i => {
      i.loading = 'eager';
      await i.decode();
      const r = i.getBoundingClientRect();
      return { src: i.getAttribute('src'), off: getComputedStyle(i).objectFit === 'cover' ? 0 : Math.abs(r.width / r.height / (i.naturalWidth / i.naturalHeight) - 1) };
    })));
    assert.equal(found.length, 4);
    for (const { src, off } of found) assert.ok(off <= .01, `${src} at ${viewport.width} px is out of proportion by ${(off * 100).toFixed(1)} %`);
  }
}

async function otherSystems() {
  const { page } = await open();
  const list = page.locator('.start details ul'), summary = page.locator('.start summary');
  assert.equal(await list.isVisible(), false);
  await summary.click();
  assert.equal(await list.isVisible(), true);
  await summary.click();
  assert.equal(await list.isVisible(), false);
  await summary.focus();
  await page.keyboard.press('Enter');
  assert.equal(await list.isVisible(), true);
}

/* The account service is slow: whoever scrolled meanwhile stays there. */
async function slowSettings() {
  let release;
  const held = new Promise(r => { release = r; });
  const { page } = await open({ viewport: PHONE }, {
    before: c => c.route(`${ORIGIN}/config.json`, async r => { await held; await answer(r); }),
  });
  await page.evaluate(() => scrollTo({ top: 1500, behavior: 'instant' }));
  const done = page.waitForResponse(`${ORIGIN}/config.json`);
  release();
  await done;
  await page.waitForTimeout(500); // what would move the page runs after the answer: nothing to wait for
  assert.equal(await page.evaluate(() => Math.round(scrollY)), 1500);
}

/* The account service, made up: down for a sign-in, or serving a signed-in person. */
const accounts = serve => c => c.route(`${ACCOUNTS}/**`, serve);
const seen = async (page, id, re) => {
  await until(() => page.locator(id).innerText(), re);
  assert.ok(await page.locator(id).evaluate(e => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === e; }), `${id} is not in the window`);
};
async function failedSignIn() {
  for (const viewport of [PHONE, DESK]) {
    const { page } = await open({ viewport }, { before: accounts(r => r.abort()) });
    await page.locator('#start [data-signin="google"]').click();
    await seen(page, '#landing-alert', /account service can.t be reached/);
  }
}
async function signOut() {
  const session = { access_token: 'made.up.token', refresh_token: 'made-up', token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: '7d0c5f0e-8f0a-4c1e-9b7a-2f4d6c8e1a3b', email: 'sam@example.com' } };
  const { page, f } = await open({ viewport: { width: 390, height: 420 } }, {
    before: async c => {
      await c.addInitScript(s => { if (window === top) localStorage.setItem('sb-accounts-auth-token', s); }, JSON.stringify(session));
      await accounts(r => r.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: r.request().url().includes('/computers') ? [] : null }))(c);
    },
  });
  const button = page.getByRole('button', { name: 'Sign out', exact: true });
  await button.waitFor();
  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  assert.ok(await page.evaluate(() => scrollY > 0), 'scrolled down before signing out');
  await button.click();
  await seen(page, '#landing-status', /^You are signed out\./);
  assert.equal(await page.evaluate(() => scrollY), 0);
  // The news stays where it is said: stuck to the window, it would cover the heading a link jumps to.
  await page.getByRole('link', { name: 'Set it up', exact: true }).click();
  await until(() => page.locator('#start').evaluate(e => Math.abs(e.getBoundingClientRect().top) < 2), true, 'the page did not get to the setup steps');
  assert.equal(await page.locator('#start h2').evaluate(h => { const r = h.getBoundingClientRect(); return document.elementFromPoint(r.left + 5, r.top + 2) === h; }), true, 'the heading is covered');
  await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
  await f.locator('.h-card').click(); // the demo was drawn while out of sight
  const log = f.locator('#chat-log');
  await f.locator('.chat-card-opt').first().waitFor();
  assert.ok(await log.evaluate(e => e.scrollHeight > e.clientHeight), 'the chat has something to scroll');
  await until(() => log.evaluate(e => e.scrollHeight - e.clientHeight - e.scrollTop < 8), true, 'the chat does not show the end of its log');
}

async function outsideLinks() {
  const { page } = await open();
  const links = [...new Set(await page.locator('#landing a[href^="http"]').evaluateAll(all => all.map(a => a.href)))].filter(h => new URL(h).origin !== ORIGIN);
  assert.ok(links.length >= 8);
  const dead = await Promise.all(links.map(async h => {
    const status = await fetch(h, { signal: AbortSignal.timeout(20_000) }).then(r => r.status, e => e.message);
    return status === 200 ? null : `${status} ${h}`;
  }));
  assert.deepEqual(dead.filter(Boolean), []);
}

const checks = [
  ['demo at 1280×900', () => clickThrough(DESK)],
  ['demo at 1280×680', () => clickThrough(SHORT)],
  ['demo at 390×844', () => clickThrough(PHONE)],
  ['keyboard only, reduced motion', keyboard],
  ['JavaScript off', noScript],
  ...redraws,
  ['demo.js broken three ways', allBroken, 'answers'],
  ['one swipe over the list, the title or the chat moves the page', swipe],
  ['no sideways scroll at 320 px, 390 px and on its side', narrow],
  ['comparison rows at 390 px', comparison],
  ['contrast at least 4.5:1', contrast],
  ['pictures keep their proportions', pictures],
  ['"Other systems" by mouse and keyboard', otherSystems],
  ['slow settings leave the page where it is', slowSettings, 'answers'],
  ['a failed sign-in is said in the window', failedSignIn, 'answers'],
  ['a sign-out ends at the top and says so', signOut, 'answers'],
  ...(LIVE ? [['outside links answer 200', outsideLinks]] : []),
];
const passed = await Promise.all(checks.map(async ([name, run, needs]) => {
  if (LIVE && needs) return console.log(`skip ${name}: needs the answers given here`) ?? true;
  try { await run(); console.log(`ok   ${name}`); return true; }
  catch (e) { console.log(`FAIL ${name}: ${e.message.replace(/\s+/g, ' ').slice(0, 600)}`); return false; }
}));
clearTimeout(limit);
await browser.close();
process.exit(passed.every(Boolean) ? 0 : 1);
