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
const PUBLIC = { '/dash.css': 'style.css', '/icon.svg': 'icon.svg', '/icon-light.svg': 'icon-light.svg', '/vendor/InterVariable.woff2': 'vendor/InterVariable.woff2' };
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

/* A page of its own context, at the landing page. `errors` and `offsite` fill as it runs. */
async function open(options = {}, { edit, before, waitUntil = 'load' } = {}) {
  const context = await browser.newContext({ viewport: DESK, ...options });
  if (!LIVE) await context.route(`${ORIGIN}/**`, r => answer(r, edit));
  await before?.(context);
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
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
const noSideways = async (page, what) => {
  assert.deepEqual(await page.evaluate(sticking), [], `${what}: sideways`);
  const inner = page.frames()[1];
  // the demo's views are fixed panels, which add nothing to its scrollWidth: look at the boxes there too
  if (inner && await page.locator('#demo').isVisible()) assert.deepEqual([...await inner.evaluate(sticking), ...await inner.evaluate(overflowing)], [], `${what}: the demo sideways`);
};

/* The demo's boxes that scroll or clip hide what sticks out of them: they must have nothing sideways. */
const overflowing = () => [...document.querySelectorAll('.chat-log, .chat-cards, .tty, .browser-stage')]
  .filter(e => e.scrollWidth > e.clientWidth + 1).map(e => `.${e.className} ${e.scrollWidth} of ${e.clientWidth}`);

/* html scrolls smoothly, which a click inside the frame does not wait for: bring the demo in first. */
const toDemo = page => page.evaluate(() => document.querySelector('.dev').scrollIntoView({ block: 'nearest', behavior: 'instant' }));

/* Every feature of the demo, by pointer. */
async function clickThrough(viewport) {
  const { page, f, errors, offsite } = await open({ viewport });
  const text = s => () => f.locator(s).innerText();
  const has = (s, re) => until(text(s), re, s);
  const focused = () => page.evaluate(() => { const a = document.getElementById('df').contentDocument.activeElement; return a.getAttribute('aria-label') || a.id; });
  const button = name => f.locator(`[aria-label="${name}"]`);
  let step = 'first view';
  try {
    await f.locator('.chat-card-opt').first().waitFor();
    await has('#chat', /Where should offline drafts be stored\?/);
    assert.equal(await page.evaluate(() => document.activeElement.tagName), 'BODY', 'the page keeps the focus');
    assert.ok(await f.locator('.chat-card-actions button').evaluate(b => { const r = b.getBoundingClientRect(); return r.bottom <= b.closest('.chat-cards').getBoundingClientRect().bottom + 1 && r.bottom <= innerHeight; }), 'Submit in view with no scrolling inside the demo');
    await noSideways(page, 'first view');

    step = 'answer';
    await toDemo(page);
    await f.locator('.chat-card-opt').first().click();
    await f.locator('.chat-card-actions button').click();
    await has('#chat', /Got it: SQLite/);
    await has('.chat-title', /^mobile-app · Save posts offline$/);
    await until(() => page.locator('#pet').innerText(), 'Bye, koala. That session has a real name now.');
    await until(() => page.locator('#say').innerText(), 'Live demo with sample data. Close the chat to see every session.');
    await f.locator('#chat-close').click();
    await has('#running', /Save posts offline/);

    step = 'effort and model';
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

    step = 'folder and launch';
    await button('Browse folders').click();
    await f.locator('.pk-main', { hasText: 'docs-site' }).click();
    await f.locator('text=Use this folder').click();
    assert.equal(await f.locator('#dir').inputValue(), '/home/dev/projects/docs-site');
    await f.locator('.cb-launch').click();
    await has('#chat', /Codex is ready in docs-site/);
    await has('.chat-chip', /gpt-6\.1-sol · xhigh/);
    await f.locator('#chat-close').click();
    await until(focused, 'Chat: docs-site · penguin');
    await has('#nrunning', /^4$/);

    step = 'task list, changes, settings';
    await button('Chat: storefront · panda').click();
    await f.locator('.chat-todo-sum').click();
    await has('.chat-todo-list', /postcode rules/);
    await noSideways(page, 'a chat');
    await f.locator('#chat-changes').click();
    await has('dialog', /US_ZIP/);
    await f.locator('dialog [aria-label=Close]').click();
    await f.locator('.chat-chip').click();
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

    step = 'terminal';
    await f.locator('#chat-term').click();
    await has('#term', /Stopped/);
    await noSideways(page, 'the terminal');
    const tty = f.locator('.tty input');
    await tty.fill('/model');
    for (const key of ['Enter', 'ArrowDown', 'Enter']) await tty.press(key);
    await has('#term', /Model set to Haiku/);
    await f.locator('#term-close').click();
    await has('#running', /Haiku/);

    step = 'browser';
    await button('Browser: storefront · Checkout postcode validation').click();
    await f.locator('#dp').fill('BS1 4DJ');
    await has('#browser', /Looks good/);
    await f.locator('text=Continue to payment').click();
    await has('#browser', /It works/);
    await f.locator('[role=tab]').nth(1).click();
    await has('#browser', /#1042/);
    await noSideways(page, 'the browser');
    await f.locator('#browser-close').click();

    step = 'search';
    await f.locator('#search').fill('postgres');
    await has('#nrunning', /^0$/);
    await has('#nresumable', /^1$/);
    await f.locator('#search').fill('');

    step = 'pin, resume, rename, hide, end';
    await button('Pin infra · Staging to Postgres 17').click();
    await has('#npinned', /^2$/);
    await button('Resume infra · Staging to Postgres 17').click();
    await has('#chat', /rehearse the rollback/);
    await f.locator('#chat-close').click();
    await button('Rename infra · Staging to Postgres 17').click();
    await f.locator('.rename-input').fill('Postgres move');
    await f.locator('.rename-input').press('Enter');
    await has('#running', /Postgres move/);
    await button('Hide docs-site · Easier start guide').click();
    assert.equal(await button('Resume docs-site · Easier start guide').count(), 0);
    await button('End Postgres move').click();
    await has('#running', /Sure\?/);
    await button('End Postgres move').click();
    await has('#resumable', /Postgres move/);

    step = 'Remote Control, dark theme';
    await f.locator('#more').click();
    await f.locator('#rc').click();
    assert.equal(await f.locator('#running [aria-label^="Open in Claude"]').count(), 0);
    await f.locator('#rc').click();
    await f.locator('#th').click();
    assert.equal(await f.locator('html').getAttribute('data-theme'), 'dark');
    await f.locator('#th').click();
    await f.locator('#search').click();
    assert.equal(await f.locator('.more-menu').isVisible(), false);

    step = 'nothing amiss';
    await noSideways(page, 'after the clicks');
    assert.deepEqual(errors, []);
    assert.deepEqual(offsite, []);
  } catch (e) { e.message = `${step}: ${e.message}`; throw e; }
}

async function keyboard() {
  const { page, f, errors } = await open({ reducedMotion: 'reduce' });
  await f.locator('.chat-card-opt').first().waitFor();
  // What has the focus: its name, and where it is (the view it is in, 'list', or the landing page).
  const focus = () => page.evaluate(() => {
    let a = document.activeElement, place = 'page';
    if (a.id === 'df') { a = a.contentDocument.activeElement; place = a.closest('#chat, #term, #browser')?.id ?? (a.closest('.app') ? 'list' : 'frame'); }
    return { name: (a.getAttribute('aria-label') || a.textContent || a.id).trim().slice(0, 40), place };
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
  assert.equal((await focus()).place, 'chat', 'Tab from the page lands in the open chat');
  await confined('chat');
  await tabTo('Close chat', 'Shift+Tab');
  await page.keyboard.press('Enter');
  await until(at, 'Chat: mobile-app · koala');
  await tabTo('Chat: storefront · panda', 'Shift+Tab');
  await page.keyboard.press('Enter');
  await until(at, 'Close chat');
  const asked = Date.now();
  await until(() => f.locator('#chat').innerText(), /All 21/, 'reduced motion');
  assert.ok(Date.now() - asked < 3000, 'reduced motion: no waiting');
  await page.keyboard.press('Enter');
  await until(at, 'Chat: storefront · panda');
  for (const [view, button, close] of [['term', 'Terminal: storefront · panda', 'Close terminal'], ['browser', 'Browser: storefront · panda', 'Close browser']]) {
    await tabTo(button);
    await page.keyboard.press('Enter');
    await until(at, close);
    await confined(view);
    await tabTo(close, 'Shift+Tab');
    await page.keyboard.press('Enter');
    await until(at, button);
  }
  // In the demo's terminal Tab completes "/model"; any other Tab, and every Shift+Tab, leaves the field.
  await tabTo('Terminal: storefront · panda', 'Shift+Tab');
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
  await f.locator('.chat-card-opt').first().waitFor();
  const focused = () => page.evaluate(() => { const a = document.getElementById('df').contentDocument.activeElement; return a.getAttribute('aria-label') || a.id || a.tagName; });
  const button = name => f.locator(`[aria-label="${name}"]`);
  const press = async (control, key = 'Enter') => { await control.focus(); await page.keyboard.press(key); };
  const list = () => f.locator('#chat-close').click();
  const chat = async name => { await list(); await button(`Chat: ${name}`).click(); };
  const send = async text => { await f.locator('#chat-input').fill(text); await f.locator('#chat-input').press('Enter'); };
  const replied = () => until(() => f.locator('#chat-log').innerText(), /nobody is working on that/, 'the reply');
  const waiting = async (where = '#chat-log') => assert.doesNotMatch(await f.locator(where).innerText(), /nobody is working on that/, 'the reply came before the action: the check tests nothing');
  const renameTo = async (from, to) => { await press(button(`Rename ${from}`)); await f.locator('.rename-input').fill(to); await f.locator('.rename-input').press('Enter'); };
  return { page, f, errors, focused, button, press, list, chat, send, replied, waiting, renameTo };
}
const redraw = run => async () => { const d = await demoPage(); await run(d); assert.deepEqual(d.errors, []); };
const PANDA = 'storefront · panda';
const redraws = [
  ['focus stays through a rename', redraw(async d => {
    await d.list();
    await d.renameTo('docs-site · Easier start guide', 'Docs');
    await until(d.focused, 'Rename Docs');
  })],
  ['focus stays through a pin', redraw(async d => {
    await d.list();
    await d.press(d.button('Pin infra · Staging to Postgres 17'));
    await until(d.focused, 'Unpin infra · Staging to Postgres 17');
  })],
  ['focus stays on a session a reply renames', redraw(async d => {
    await d.f.locator('.chat-card-opt').first().click();
    await d.f.locator('.chat-card-actions button').click();
    await d.list();
    assert.equal(await d.focused(), 'Chat: mobile-app · koala');
    await until(() => d.f.locator('#running').innerText(), /Save posts offline/);
    assert.equal(await d.focused(), 'Chat: mobile-app · Save posts offline');
  })],
  ['focus stays on the task list through a reply', redraw(async d => {
    await d.chat(PANDA);
    await d.send('hello');
    await d.f.locator('.chat-todo-sum').focus();
    await d.replied();
    assert.equal(await d.focused(), 'chat-todo-sum');
  })],
  ...[['Changes', '#chat-changes'], ['Session settings', '.chat-chip']].map(([title, opener]) => [`closing ${title} after a reply goes back to its button`, redraw(async d => {
    await d.chat(PANDA);
    await d.send('hello');
    await d.press(d.f.locator(opener));
    await d.waiting();
    await d.replied();
    await d.page.keyboard.press('Escape');
    await until(() => d.f.locator('dialog').count(), 0);
    await until(() => d.f.locator(opener).evaluate(e => e === document.activeElement), true, 'the focus is not back on the button');
  })]),
  ['an open dropdown stays open through a reply', redraw(async d => {
    await d.chat(PANDA);
    await d.send('hello');
    await d.list();
    const effort = d.f.locator('.resumable', { hasText: 'Easier start guide' }).locator('.cb-trigger').nth(1);
    await d.press(effort);
    await d.waiting('#running');
    await until(() => d.f.locator('#running').innerText(), /nobody is working on that/);
    assert.equal(await effort.getAttribute('aria-expanded'), 'true');
    assert.ok(await effort.evaluate(e => e === document.activeElement), 'the focus left the dropdown');
  })],
  ['a title with quotes can be opened, closed and ended', redraw(async d => {
    await d.list();
    await d.renameTo('api-gateway · fox', 'say "hi"');
    await d.press(d.f.getByRole('button', { name: 'Chat: say "hi"' }));
    await d.page.keyboard.press('Enter'); // Close chat has the focus
    await until(d.focused, 'Chat: say "hi"');
    await d.press(d.f.getByRole('button', { name: 'End say "hi"' }));
    await until(d.focused, 'End say "hi"');
    await d.page.keyboard.press('Enter');
    await until(() => d.f.locator('#resumable').innerText(), /say "hi"/);
  })],
  ['"Other answer" survives Session settings', redraw(async d => {
    await d.f.locator('.chat-card-other').fill('Both');
    await d.f.locator('.chat-chip').click();
    await d.f.locator('text=Apply').click();
    assert.equal(await d.f.locator('.chat-card-other').inputValue(), 'Both');
    assert.ok(await d.f.locator('.chat-card-actions button').isEnabled());
  })],
  ['"Other answer" survives a reply', redraw(async d => {
    await d.f.locator('#chat-term').click();
    await d.f.locator('.tty input').fill('hello');
    await d.f.locator('.tty input').press('Enter');
    await d.f.locator('#term-close').click();
    await d.button('Chat: mobile-app · koala').click();
    await d.f.locator('.chat-card-other').pressSequentially('Both');
    await d.replied();
    assert.equal(await d.f.locator('.chat-card-other').inputValue(), 'Both');
    assert.ok(await d.f.locator('.chat-card-other').evaluate(e => e === document.activeElement), 'the focus left the field');
  })],
  ['a reply leaves the caret where it was', redraw(async d => {
    await d.chat(PANDA);
    await d.send('hello');
    const input = d.f.locator('#chat-input');
    await input.fill('half typed');
    await input.evaluate(e => e.setSelectionRange(4, 4));
    await d.waiting();
    await d.replied();
    assert.deepEqual(await input.evaluate(e => [e.value, e.selectionStart, e === document.activeElement]), ['half typed', 4, true]);
  })],
  ['a reply leaves a scrolled-up terminal where it was', redraw(async d => {
    await d.chat(PANDA);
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
    await d.chat(PANDA);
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

/* Remote Control off puts a card's buttons in one row, which the dashboard's stylesheet shrinks to fit. */
async function oneRow() {
  await Promise.all([{ width: 320, height: 700 }, PHONE, DESK].map(async viewport => {
    const { page, f, errors } = await open({ viewport });
    await f.locator('.chat-card-opt').first().waitFor();
    await toDemo(page);
    for (const control of ['#chat-close', '#more', '#rc', '#search']) await f.locator(control).click();
    await noSideways(page, `${viewport.width} px, Remote Control off`);
    const ends = await f.locator('#running .session').evaluateAll(cards => cards.map(card => {
      const c = card.getBoundingClientRect(), e = card.querySelector('[data-kill]').getBoundingClientRect();
      return e.left >= c.left && e.right <= c.right;
    }));
    assert.deepEqual(ends, [true, true, true], `${viewport.width} px: End inside its card`);
    assert.deepEqual(errors, []);
  }));
}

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
  broken('throws while drawing', s => s.replace('demo.running.find(', 'null.find(')),
]);

async function swipe() {
  const { page, f } = await open({ viewport: PHONE, isMobile: true, hasTouch: true });
  await f.locator('.chat-card-opt').first().waitFor();
  await page.evaluate(() => document.querySelector('.dev').scrollIntoView({ behavior: 'instant' }));
  const from = await page.evaluate(() => scrollY);
  const box = await f.locator('#chat-log').boundingBox();
  const x = box.x + box.width / 2, y = box.y + box.height - 10;
  assert.equal(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.id, [x, y]), 'df');
  const touch = await page.context().newCDPSession(page);
  const send = (type, at) => touch.send('Input.dispatchTouchEvent', { type, touchPoints: at == null ? [] : [{ x, y: at }] });
  await send('touchStart', y);
  for (let i = 1; i <= 8; i++) { await send('touchMove', y - i * 40); await page.waitForTimeout(16); }
  await send('touchEnd');
  await until(() => page.evaluate(from => scrollY > from + 100, from), true, 'the swipe over the chat did not move the page');
}

/* Widths the click-through does not use, and a phone turned on its side with the chat open. */
async function narrow() {
  for (const viewport of [{ width: 320, height: 700 }, PHONE]) {
    const { page, f, errors } = await open({ viewport, isMobile: true, hasTouch: true });
    await f.locator('.chat-card-opt').first().waitFor();
    await noSideways(page, `${viewport.width} px`);
    if (viewport === PHONE) {
      await page.setViewportSize({ width: 844, height: 390 });
      await f.locator('.chat-card-opt').first().waitFor();
      await noSideways(page, 'turned on its side');
    } else {
      await toDemo(page);
      await f.locator('#chat-close').click();
      await noSideways(page, '320 px, the list');
    }
    assert.deepEqual(errors, []);
  }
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
    await f.locator('.chat-card-opt').first().waitFor();
    await page.locator('.faq details').evaluateAll(all => all.forEach(d => { d.open = true; }));
    await page.locator('.start details').evaluate(d => { d.open = true; });
    const inner = page.frames()[1], where = `${viewport.width} px, ${colorScheme}`;
    assert.deepEqual(await page.evaluate(faint), [], `the page, ${where}`);
    assert.deepEqual(await inner.evaluate(faint), [], `the demo's first view, ${where}`);
    await toDemo(page);
    await f.locator('#chat-close').click();
    await f.locator('[aria-label="Chat: storefront · panda"]').click();
    await f.locator('#chat-changes').click();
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
  await f.locator('.chat-card-opt').first().waitFor(); // the demo was drawn while out of sight
  const log = f.locator('#chat-log');
  assert.ok(await log.evaluate(e => e.scrollHeight > e.clientHeight), 'the chat has something to scroll');
  await until(() => log.evaluate(e => e.scrollHeight - e.clientHeight - e.scrollTop < 8), true, 'the first chat does not show the end of its log');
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
  ['End stays on the card with Remote Control off', oneRow],
  ['demo.js broken three ways', allBroken, 'answers'],
  ['one swipe over the chat moves the page', swipe],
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
