// A WebView with DOM storage disabled throws on *reading* window.localStorage,
// not just on get/set. One unguarded touch at the top of app.js took the whole
// file down and shipped a dead shell stuck on "Connecting…", twice. The rule
// that prevents it: nothing reaches localStorage except the `store` wrapper.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
await import('../public/home/sessions.js');
await import('../public/transport/backoff.js');
const { cdashSessions } = globalThis;

test('app.js is wrapped so a second evaluation cannot throw', () => {
  // The page evaluated app.js twice on Android. Top-level `const`s are
  // instantiated before any statement runs, so the re-run died at parse time
  // with "already been declared" — and that masked whatever broke the first
  // run. Inside a function scope, with a boot claimed once, a re-run is inert.
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const body = src.replace(/^\s*\/\*[\s\S]*?\*\//, '').trimStart();
  assert.ok(body.startsWith('(() => {'), 'app.js opens with an IIFE');
  assert.ok(src.trimEnd().endsWith('})();'), 'and closes it');
  assert.ok(src.includes('window.__cdashBooted'), 'and claims the boot once');
});

test('localStorage is reached only through the guarded store wrapper', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const start = src.indexOf('const store = {');
  assert.ok(start > 0, 'app.js still defines the store wrapper');
  const wrapper = src.slice(start, src.indexOf('};', start));

  // Comments discuss localStorage on purpose; only code counts.
  const code = t => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const outside = code(src.slice(0, start) + src.slice(start + wrapper.length));
  const stray = outside.split('\n').filter(l => l.includes('localStorage'));
  assert.deepEqual(stray, [], 'use store.get/set/remove, not localStorage directly');

  // and the wrapper itself must actually catch
  for (const method of ['get(', 'set(', 'remove(']) {
    const i = wrapper.indexOf(method);
    assert.ok(i > 0, `wrapper has ${method}`);
    assert.ok(wrapper.slice(i, wrapper.indexOf('\n', i)).includes('catch'),
      `${method} swallows the throw`);
  }
});

test('the old send bar stays gone: chat is a view, not a key-injecting bar', () => {
  // It typed one line into the pane and could not operate anything that
  // needs arrow keys (/mcp menus), which is why the terminal replaced it.
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  assert.ok(!app.includes('/api/keys'), 'app.js no longer posts to /api/keys');
  assert.ok(!app.includes('send-input'), 'no send input is rendered');
  assert.ok(!/\.send[\s{.:-]/.test(css), 'no .send styles remain');
  assert.ok(!app.includes('send-keys'), 'the browser never names terminal keys');
});

test('copy reports success and shows the ID when the clipboard APIs fail', async () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = app.slice(app.indexOf('async function copyText('), app.indexOf('function toast('));
  const run = async (write, exec, args = ['sid-123']) => {
    let toastMsg, button;
    const field = { style: {}, select() {}, remove() {} };
    const context = {
      navigator: { clipboard: { writeText: write } },
      document: { createElement: () => field, body: { append() {} }, execCommand: () => exec },
      toast: (msg, action) => { toastMsg = msg; button = action; },
    };
    runInNewContext(`${code}; this.copy = copyText;`, context);
    await context.copy(...args);
    if (button) { exec = true; await button.run(); assert.match(toastMsg, /copied$/, 'a tap on its button is another try'); return 'Copy? ' + toastMsg; }
    return toastMsg;
  };
  assert.equal(await run(async () => {}, false), 'Session ID copied');
  assert.equal(await run(async () => { throw Error('denied'); }, true), 'Session ID copied');
  assert.equal(await run(async () => { throw Error('denied'); }, false), 'Copy? Session ID copied');
  assert.equal(await run(async () => {}, false, ['x', 'Text']), 'Text copied');
  assert.equal(await run(async () => { throw Error('denied'); }, false, ['x', 'Text']), 'Copy? Text copied');
});

test('chat gets the store, copy, api and limits', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const open = app.slice(app.indexOf('function openChat('), app.indexOf('function closeChat('));
  for (const s of ['store,', 'copy:', 'api,', 'limits:']) assert.ok(open.includes(s), s);
});

test('a chat opens its subagents one below the other, and only a session’s own answers its notification', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = app.slice(app.indexOf('function openChat('), app.indexOf('function closeChat('));
  const run = (at, ...args) => {
    const went = [], cleared = [];
    let opts;
    runInNewContext(`${code}; openChat(...args);`, {
      args, chatOpenName: null, wsUrl() {}, toast() {}, showSheet() {}, store: {}, api() {}, paintBars() {}, pageMode: 'app', navigator: {}, invoke: async (...a) => { cleared.push(a[1].name); },
      cdashHome: { where: () => ({ agent: at }), go: to => went.push({ ...to }) }, cdashChat: { open: o => { opts = o; } },
    });
    return { opts, went, cleared };
  };
  const main = run(null, 'a', null, 'a1');
  assert.deepEqual([main.opts.name, main.opts.agent, main.opts.left, main.cleared], ['a', null, 'a1', ['a']]);
  main.opts.openAgent('a1');
  assert.deepEqual(main.went, [{ agent: 'a1' }]);
  const sub = run('a1', 'a', 'a1', null);
  assert.deepEqual([sub.opts.agent, sub.opts.left, sub.opts.nested, sub.cleared], ['a1', null, false, []]);
  assert.equal(run('a1/a2', 'a', 'a2', null).opts.nested, true);
  sub.opts.openAgent('a2'); sub.opts.openAgent('a2'); sub.opts.openMain();
  assert.deepEqual(sub.went, [{ agent: 'a1/a2' }, { agent: 'a1/a2' }, { agent: null }], 'a second tap leads to the same place');
});

test('terminal scripts load before app.js', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const at = s => html.indexOf(`<script src="${s}"></script>`);
  for (const s of ['vendor/xterm.js', 'vendor/addon-fit.js', 'term/keys.js']) {
    assert.ok(at(s) !== -1 && at(s) < at('app.js'), `${s} loads before app.js`);
  }
  assert.ok(html.includes('interactive-widget=resizes-content'), 'the IME shrinks the layout');
});

test('⋯ directly precedes its menu, which holds the header buttons in order', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  // closeOtherMenus resets the previous sibling's aria-expanded: #more must sit directly before #more-menu.
  const moreEnd = html.indexOf('</button>', html.indexOf('<button id="more"')) + '</button>'.length;
  assert.match(html.slice(moreEnd), /^\s*<div id="more-menu" class="cb-menu more-menu" hidden>/, '#more directly precedes #more-menu');
  const menu = html.slice(moreEnd, html.indexOf('</div>', moreEnd));
  assert.deepEqual([...menu.matchAll(/<label class="more-row"><button id="([^"]+)"/g)].map(m => m[1]),
    ['server-switch', 'agent-update', 'rc-toggle', 'deletes-toggle', 'codec-toggle', 'remote-toggle', 'notify-toggle', 'theme-toggle', 'schedules-open', 'logs-open'],
    'the rows keep the header buttons\' ids and order, and Logs is last');
});

test('the ⋯ menu grows to fit its rows instead of scrolling them', () => {
  // .cb-menu caps its dropdowns at 264px with overflow-y: auto; eight rows plus
  // padding and border overflow that, clipping the last behind a scrollbar.
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  const rule = css.match(/\.cb-menu\.more-menu\s*\{([^}]*)\}/);
  assert.ok(rule, 'a .cb-menu.more-menu rule exists');
  assert.match(rule[1], /max-height:\s*none/, 'the menu must not inherit .cb-menu\'s max-height');
});

test('openTerm resets the Ctrl highlight after creating the session state', () => {
  // The key bar is shared DOM: a Ctrl left armed by the previous session would
  // look armed while term.ctrl is false, so the next key goes out unmodified.
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const body = app.slice(app.indexOf('function openTerm'), app.indexOf('function closeTerm'));
  // Directly after the assignment: later setCtrl(false) calls (onData) don't count.
  assert.ok(/\n  term = \{[^\n]*\n  setCtrl\(false\);/.test(body), 'setCtrl(false) follows term = {');
});

function openCodePicker() {
  const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('function pickState('), source.indexOf('// Setting the query starts'));
  const context = {
    MODELS: [{ value: 'sonnet', label: 'Claude Sonnet' }], EFFORTS: ['low', 'medium', 'high'],
    modelChoices: [{ value: 'codex:gpt', label: 'Codex GPT', efforts: ['high'] }],
    modelCatalogs: new Map(), picks: {}, picking: new Map(), latestModels: models => models, esc: value => String(value ?? ''), effortLabel: String, cdashSessions,
    optionsHtml: (items, selected) => items.map(item => `<option value="${item.value}"${item.value === selected ? ' selected' : ''}>${item.label}</option>`).join(''),
  };
  runInNewContext(`${code}; this.state = pickState; this.html = pickHtml; this.payload = typeof resumePayload === 'function' ? resumePayload : undefined;`, context);
  return context;
}

test('OpenCode resume controls preserve saved variants and send only applicable fields', () => {
  const h = openCodePicker();
  const model = { value: 'opencode:fixture/model', label: 'OpenCode Fixture', variants: ['fast', 'deep'] };
  h.modelCatalogs.set('/project', { models: [model] });
  const session = { sid: 'ses_saved', dir: '/project', modelId: model.value, model: model.label, variant: 'deep' };
  assert.equal(h.state(session).isOpenCode, true);
  assert.match(h.html(session), /Variant/);
  assert.doesNotMatch(h.html(session), /Effort/);
  assert.equal(h.picking.get('ses_saved'), session, 'what its dropdowns belong to');
  assert.equal(h.state(session).models[0].label, 'Fixture', 'the row says which tool it is');
  assert.equal(h.payload(session).variant, undefined, 'unchanged resume preserves the native variant');
  h.picks.ses_saved = { variant: 'fast' };
  assert.equal(h.payload(session).variant, 'fast');
  assert.equal('effort' in h.payload(session), false);
  h.picks.ses_saved.variant = '';
  assert.equal(h.payload(session).variant, '', 'the default is an explicit selection');
  const claude = { sid: 'uuid', modelId: 'sonnet', effort: 'high' }, codex = { sid: 'thread', modelId: 'codex:gpt', effort: 'high' };
  assert.deepEqual({ ...h.payload(claude) }, { sid: 'uuid', model: 'sonnet', effort: 'high' });
  assert.deepEqual({ ...h.payload(codex) }, { sid: 'thread', model: 'codex:gpt', effort: 'high' });
  h.modelCatalogs.set('/project', { models: [{ value: 'opencode:fixture/other', label: 'Other', variants: [] }] });
  h.picks.ses_saved = { model: 'opencode:fixture/other' };
  assert.doesNotMatch(h.html(session), /Effort|Variant/);
  assert.equal(h.payload(session).variant, '', 'changing models clears an unsupported old variant');
  h.picks.ses_saved = {};
  assert.equal(h.state(session).model, model.value, 'a missing saved model remains selectable');
  assert.equal(h.payload(session).variant, undefined, 'a missing saved variant remains unchanged');
});

test('project model loads do not let stale responses replace the active project or host', async () => {
  const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('function latestModels('), source.indexOf('function toast('));
  const dir = { value: '/a' }, calls = [], pending = [];
  const context = {
    TERMINAL: { value: 'terminal', label: 'Terminal' }, MODELS: [{ value: 'sonnet', label: 'Claude' }, { value: 'opus', label: 'Claude Opus' }], EFFORTS: ['medium'], effortLabel: String, gen: 1, form: {},
    $: selector => selector === '#dir' ? dir : {},
    buildDropdown: (_el, _label, _items, initial) => ({ value: initial, setItems() {}, setLabel() {} }),
    api: path => { calls.push(path); return new Promise((resolve, reject) => pending.push({ resolve, reject })); },
    toast() {},
  };
  runInNewContext(`${code}; this.refresh = refreshModels; this.catalogs = modelCatalogs; this.values = () => modelChoices.map(model => model.value);`, context);
  const first = context.refresh(1, '/a');
  dir.value = '/b';
  const second = context.refresh(1, '/b');
  assert.equal(calls.length, 2, 'a different project starts its own request');
  assert.match(calls[0], /dir=%2Fa/);
  assert.match(calls[1], /dir=%2Fb/);
  pending[1].resolve([{ value: 'codex:gpt', label: 'Codex', efforts: ['medium'] }, { value: 'opencode:b/model', label: 'B', variants: [] }]);
  await second;
  pending[0].resolve([{ value: 'opencode:a/model', label: 'A', variants: [] }]);
  await first;
  assert.ok(context.values().includes('opencode:b/model'));
  assert.ok(!context.values().includes('opencode:a/model'));
  dir.value = '/c';
  const oldHost = context.refresh(1, '/c');
  assert.equal(context.values().filter(value => value === 'opus').length, 1, 'project changes do not duplicate Claude models');
  assert.ok(context.values().includes('codex:gpt'), 'Codex choices survive a project change');
  context.gen = 2; dir.value = '/d';
  const newHost = context.refresh(2, '/d');
  pending[3].resolve([{ value: 'opencode:new/model', label: 'New', variants: [] }]);
  await newHost;
  pending[2].resolve([{ value: 'opencode:old/model', label: 'Old', variants: [] }]);
  await oldHost;
  assert.ok(context.values().includes('opencode:new/model'));
  assert.ok(!context.values().includes('opencode:old/model'));
  const cardCatalog = context.refresh(2, '/saved-project');
  assert.match(calls.at(-1), /dir=%2Fsaved-project/, 'a card loads its own project catalog');
  pending.at(-1).reject(new Error('discovery failed'));
  await cardCatalog;
  assert.ok(context.values().includes('opencode:new/model'), 'a different project failure does not replace launcher choices');
  assert.equal(context.catalogs.get('/saved-project').models, null);
});


test('changing from effort to an OpenCode model resets the secondary picker', () => {
  const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('function updateEfforts() {'), source.indexOf('let modelsGeneration'));
  const captured = [], control = { hidden: false }, modelDD = { value: 'opencode:fixture/model' };
  const context = { modelChoices: [{ value: modelDD.value, variants: ['high', 'deep'] }], modelDD,
    effortDD: { setLabel: label => captured.push({ label }), setItems: (items, fallback, reset) => captured.push({ items, fallback, reset }) },
    TERMINAL: { value: 'terminal', label: 'Terminal' }, EFFORTS: ['high'], effortLabel: String, effortModel: 'sonnet', lastChoice: { model: {} }, $: () => control };
  runInNewContext(`${code}; updateEfforts();`, context);
  assert.equal(captured[0].label, 'Variant');
  assert.equal(captured[1].reset, true, 'an old effort must not silently become an OpenCode variant');
  assert.equal(captured[1].items[0].value, '');
  assert.equal(control.hidden, false);
  modelDD.value = 'terminal';
  runInNewContext('updateEfforts();', context);
  assert.equal(control.hidden, true, 'a bare terminal takes no effort');
});


// The dropdowns of an unfolded past session, on as much of a page as they need.
function pickers() {
  const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('// Dropdowns of past sessions'), source.indexOf('/* The ⋯ menu: the header'));
  const calls = [], on = {}, node = more => ({ setAttribute() {}, querySelector: () => null, querySelectorAll: () => [], scrollIntoView() { calls.push('in sight'); }, focus() { calls.push('focus'); }, blur() { calls.push('blur'); }, ...more });
  const menu = node({ hidden: true }), trigger = node();
  const dd = { dataset: { sid: 'ses_saved', pick: 'model' }, isConnected: true, querySelector: s => s === '.cb-menu' ? menu : trigger };
  menu.parentElement = dd;
  const context = { picking: new Map([['ses_saved', { sid: 'ses_saved', modelId: 'opencode:fixture/model', dir: '/saved' }]]), picks: {}, gen: 1, CSS: { escape: String },
    refreshModels: async (...args) => calls.push(args), closeOtherMenus() {}, cdashHome: { update: () => calls.push(`painted, ${menu.hidden ? 'closed' : 'open'}`) },
    document: { addEventListener: (type, f) => { on[type] = f; }, querySelectorAll: () => menu.hidden ? [] : [menu], querySelector: () => trigger }, pickState: () => ({ models: [], model: '' }), optionsHtml: () => '' };
  runInNewContext(`${code}; this.open = ddOpen;`, context);
  // A click on something in the dropdown, or elsewhere.
  const click = what => on.click({ target: { closest: s => s === '.pick-dd' ? what && dd : s === what ? { dataset: { value: 'opencode:fixture/model' } } : null } });
  return { context, calls, menu, dd, click };
}
test('opening an OpenCode card loads that card project', async () => {
  const { context, calls, menu, dd } = pickers();
  context.open(dd);
  await Promise.resolve();
  assert.deepEqual(calls[0], [1, '/saved']);
  assert.equal(menu.hidden, false);
});
test('a tap that ends a picker lets go of it, so that updates go on', () => {
  for (const what of ['li[data-value]', '.cb-trigger', null]) {
    const { calls, menu, click } = pickers();
    click('.cb-trigger');
    assert.deepEqual([menu.hidden, calls.includes('blur')], [false, false]);
    click(what);
    assert.deepEqual([menu.hidden, calls.includes('blur'), calls.includes('painted, open')], [true, true, false], `${what}: closed, also where the same one was picked again`);
  }
});
test('a toast goes with its action, and waits for whoever is about to use it', () => {
  const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('let toastTimer;'), source.indexOf('const invoke ='));
  const shown = new Set(), timers = [], ran = [], opened = [];
  let near = false, button;
  const t = { classList: { add: c => shown.add(c), remove: c => shown.delete(c) }, append: (_, b) => { button = b; }, matches: () => near, hidePopover() {}, showPopover: how => opened.push(how?.source) };
  const at = { tag: 'row' }, body = {};
  const context = { $: () => t, document: { createElement: () => ({}), activeElement: at, body }, setTimeout: (f, ms) => timers.push([f, ms]), clearTimeout() {} };
  runInNewContext(`${code}; this.toast = toast;`, context);
  context.toast('It runs', { label: 'Open', run: () => ran.push(shown.size) });
  assert.deepEqual([button.textContent, timers.at(-1)[1], opened], ['Open', 10000, [at]], 'Tab goes from where the user is to the button');
  near = true; timers.at(-1)[0]();
  assert.equal(shown.has('show'), true);
  near = false; timers.at(-1)[0]();
  assert.equal(shown.has('show'), false);
  context.toast('It runs', { label: 'Open', run: () => ran.push(shown.size) });
  button.onclick();
  assert.deepEqual(ran, [0], 'it does not cover what it opened');
  context.document.activeElement = body; context.toast('Copied');
  assert.deepEqual([timers.at(-1)[1], opened.at(-1)], [4000, undefined]);
  context.toast('Starting…', null, 30000);
  assert.equal(timers.at(-1)[1], 30000, 'what waits for an answer stays');
});

test('the ⋯ menu closes only on outside clicks, and Escape returns focus', () => {
  const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf("const more = $('#more')"), source.indexOf('// The search box waits'));
  const els = {};
  const el = id => els[id] ||= {
    hidden: true, attrs: {}, focused: 0,
    setAttribute(k, v) { this.attrs[k] = v; },
    contains(n) { return n === this; },
    focus() { this.focused++; },
    addEventListener(type, fn) { if (type === 'click') this.onClick = fn; },
  };
  const handlers = {}, steps = [{ tab: null }];
  const listen = (type, fn) => (handlers[type] ||= []).push(fn), back = () => { steps.pop(); handlers.popstate.forEach(fn => fn()); };
  const history = { get state() { return steps.at(-1); }, pushState(s) { steps.push(s); } };
  const context = { $: el, document: { addEventListener: listen }, addEventListener: listen, history, closeOtherMenus() {}, setTimeout: fn => fn(), cdashHome: { tidy() { if (steps.at(-1).menu) back(); } } };
  runInNewContext(code, context);
  const more = el('#more'), menu = el('#more-menu');
  const click = e => handlers.click.forEach(fn => fn(e));
  const escape = () => handlers.keydown.forEach(fn => fn({ key: 'Escape' }));

  more.onclick();
  assert.equal(menu.hidden, false, 'clicking ⋯ opens the menu');
  assert.equal(more.attrs['aria-expanded'], 'true');
  more.onclick();
  assert.equal(menu.hidden, true, 'clicking ⋯ again closes it');

  more.onclick();
  // The Theme row's own handler replaces the icon it was clicked, so by the time
  // the document handler runs, e.target is detached: the outside test must use
  // composedPath, which still runs through the row and the menu.
  const detachedSvg = { detached: true };
  click({ target: detachedSvg, composedPath: () => [detachedSvg, el('#theme-toggle'), menu] });
  assert.equal(menu.hidden, false, 'a click on the Theme icon leaves the menu open');

  click({ target: el('#search'), composedPath: () => [el('#search')] });
  assert.equal(menu.hidden, true, 'a click outside closes it');

  more.onclick();
  escape();
  assert.equal(menu.hidden, true, 'Escape closes the open menu');
  assert.equal(more.focused, 1, 'Escape returns focus to ⋯');
  escape();
  assert.equal(more.focused, 1, 'Escape while closed does nothing');
  assert.equal(steps.length, 1, 'each way out took its step along');

  more.onclick();
  assert.equal(steps.at(-1).menu, true);
  back();
  assert.deepEqual([menu.hidden, more.focused, steps.length], [true, 2, 1], 'Back closes it, as Escape does');

  // A row that opens a dialog hides the menu, so focus must already be on ⋯ for showModal() to return to it.
  more.onclick();
  el('#server-switch').onClick();
  assert.equal(menu.hidden, true, 'a dialog row closes the menu');
  assert.equal(more.focused, 3, 'and puts focus on ⋯');
});

test('the ⋯ update dot follows running vs bundled on the dialog\'s close and the Update row', async () => {
  const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('const syncUpdateDot'), source.indexOf('if (pageMode === \'bundled\') hostPlatform()'))
    + source.match(/^\$\('#setup'\)\.addEventListener\('close'.*$/m)[0];
  const els = {};
  const el = id => els[id] ||= { classes: new Set(), dataset: {}, listeners: {}, innerHTML: '',
    classList: { toggle: (c, on) => (on ? els[id].classes.add(c) : els[id].classes.delete(c)) },
    addEventListener(type, fn) { this.listeners[type] = fn; } };
  let builds = { bundled: 'a', running: 'b' };
  const context = { $: el, agentBuilds: async () => builds, ICONS: {}, shortBuild: String, showSetup() {} };
  runInNewContext(code, context);
  const dot = () => el('#more').classes.has('has-update');
  const settle = () => new Promise(r => setTimeout(r, 0));

  el('#setup').listeners.close();
  await settle();
  assert.equal(dot(), true, 'closing the dialog while the builds differ shows the dot');
  builds = { bundled: 'a', running: 'a' };
  el('#setup').listeners.close();
  await settle();
  assert.equal(dot(), false, 'closing it (Done, ✕ or Escape) once they are equal clears it');

  builds = { bundled: 'a', running: 'b' };
  await el('#agent-update').onclick();
  assert.equal(dot(), true, 'the Update row shows it while they differ');
  builds = { bundled: 'a', running: 'a' };
  await el('#agent-update').onclick();
  assert.equal(dot(), false, 'and clears it once they are equal');
});

test('refreshing a project catalog preserves its selected OpenCode model', async () => {
  const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('function latestModels('), source.indexOf('function toast('));
  let now = 1000;
  const pending = [], dropdowns = [], dir = { value: '/project' };
  const context = {
    TERMINAL: { value: 'terminal', label: 'Terminal' }, MODELS: [{ value: 'sonnet', label: 'Claude' }], EFFORTS: ['medium'], effortLabel: String, gen: 1, form: {},
    Date: { now: () => now }, $: selector => selector === '#dir' ? dir : {}, toast() {},
    buildDropdown: (_el, _label, _items, initial) => {
      const dd = { value: initial, setLabel() {}, setItems(items, fallback) { if (!items.some(item => item.value === this.value)) this.value = fallback; } };
      dropdowns.push(dd); return dd;
    },
    api: () => new Promise(resolve => pending.push(resolve)),
  };
  runInNewContext(`${code}; this.refresh = refreshModels;`, context);
  const first = context.refresh(1);
  const catalog = [{ value: 'opencode:fixture/model', variants: [] }];
  pending.shift()(catalog); await first;
  dropdowns[0].value = catalog[0].value;
  now += 61000;
  const second = context.refresh(1);
  assert.equal(dropdowns[0].value, catalog[0].value, 'a refresh must not silently change the model during loading');
  pending.shift()(catalog); await second;
  assert.equal(dropdowns[0].value, catalog[0].value);
});

test('changing between Claude models preserves a compatible effort', () => {
  const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('function updateEfforts() {'), source.indexOf('let modelsGeneration'));
  let reset;
  const context = { modelChoices: [{ value: 'opus', efforts: ['high'] }], modelDD: { value: 'opus' },
    effortDD: { setLabel() {}, setItems(_items, _fallback, value) { reset = value; } },
    TERMINAL: { value: 'terminal', label: 'Terminal' }, EFFORTS: ['high'], effortLabel: String, effortModel: 'sonnet', lastChoice: { model: {} }, $: () => ({}) };
  runInNewContext(`${code}; updateEfforts();`, context);
  assert.equal(reset, false);
});

test('the browser typing field stays focusable and its scripts load before app.js', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  const input = html.match(/<input id="browser-input"[^>]*>/)?.[0] ?? '';
  assert.match(input, /type="password"/);
  assert.match(input, /autocomplete="off"/);
  assert.match(input, /autocapitalize="off"/);
  assert.match(input, /spellcheck="false"/);
  assert.match(input, /aria-label="Remote browser typing"/);
  assert.doesNotMatch(input, /\bhidden\b/, 'a hidden input cannot take focus');
  const rule = css.match(/\.browser-input\s*\{[^}]*\}/)?.[0] ?? '';
  assert.ok(rule, 'the field is concealed by a .browser-input rule');
  assert.doesNotMatch(rule, /display\s*:\s*none|visibility\s*:\s*hidden/);
  assert.ok(html.indexOf('browser/view.js') !== -1 && html.indexOf('browser/view.js') < html.indexOf('"app.js"'));
});

/* A fake DOM, WebSocket, Image and history around the real Terminal and Browser
   sections of app.js, so the two overlays run against each other. */
function overlayHarness({ protocol = 'http:', tauri = false, ...globals } = {}) {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const start = src.indexOf('/* ---------- Terminal: ');
  const end = src.indexOf('/* ---------- Chat: ');
  assert.ok(start !== -1 && end > start, 'the Terminal and Browser sections are found');
  const region = src.slice(start, end);
  const listeners = {};
  const sockets = [], images = [], urls = [], revoked = [], frames = [];
  const doc = { hidden: false, activeElement: null, documentElement: {}, addEventListener: (t, f) => (listeners[`doc:${t}`] ||= []).push(f) };
  function makeEl(tag) {
    const handlers = {};
    let text = '';
    const e = {
      tag, children: [], dataset: {}, style: {}, attrs: {}, hidden: false, disabled: false, value: '', title: '', htmlWrites: 0,
      rect: { left: 0, top: 0, width: 0, height: 0 }, clientWidth: 0, clientHeight: 0, offsetWidth: 0, offsetHeight: 0,
      classList: { toggle() {} },
      addEventListener(t, f) { (handlers[t] ||= []).push(f); },
      dispatch(t, extra = {}) {
        const ev = { type: t, target: e, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra };
        for (const f of handlers[t] || []) f(ev);
        return ev;
      },
      appendChild(c) { e.children.push(c); return c; },
      append(...cs) { e.children.push(...cs); },
      setAttribute(k, v) { e.attrs[k] = String(v); },
      removeAttribute(k) { delete e.attrs[k]; if (k === 'src') e.src = undefined; },
      focus() { doc.activeElement = e; },
      closest: () => null,
      getBoundingClientRect: () => e.rect,
      setPointerCapture() {},
      getContext: () => ({ drawImage(p) { e.drawn = p; } }),
    };
    Object.defineProperty(e, 'textContent', { get: () => text, set: v => { text = String(v); if (text === '') e.children = []; } });
    Object.defineProperty(e, 'innerHTML', { get: () => '', set: () => { e.htmlWrites++; } });
    return e;
  }
  doc.createElement = makeEl;
  const els = {};
  const $ = sel => (els[sel] ||= makeEl('div'));
  class FakeWS {
    static CONNECTING = 0;
    static OPEN = 1;
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(d) { this.sent.push(d); }
    close() { this.readyState = 3; }
    open() { this.readyState = 1; this.onopen?.(); }
    recv(data) { this.onmessage?.({ data }); }
    serverClose(code, reason = '') { this.readyState = 3; this.onclose?.({ code, reason }); }
  }
  class FakeImage {
    constructor() { images.push(this); this.done = new Promise((res, rej) => { this.resolve = res; this.reject = rej; }); }
    decode() { return this.done; }
  }
  class FakeTerminal {
    cols = 80; rows = 24; textarea = { setAttribute() {} }; parser = { registerOscHandler() {} };
    loadAddon() {} open() {} onData() {} onResize() {} focus() {} reset() {} dispose() {} write() {}
    attachCustomKeyEventHandler() {} hasSelection() { return false; }
  }
  const history = {
    entries: [], pushes: 0, replaces: 0,
    get state() { return this.entries.at(-1) ?? null; },
    pushState(s) { this.pushes++; this.entries.push(s); },
    replaceState(s) { this.replaces++; this.entries[this.entries.length - 1] = s; },
    back() { this.entries.pop(); for (const f of listeners.popstate || []) f({}); },
  };
  const context = {
    $, document: doc, history, pageMode: tauri ? 'bundled' : 'web', invoke: async () => 'http://127.0.0.1:23274',
    location: { protocol, host: 'dash.test' }, poll() {}, leave: update => update(), buzz() {},
    ICONS: new Proxy({}, { get: () => '' }),
    WebSocket: FakeWS, Image: FakeImage, Blob: class { constructor(parts, opts) { this.parts = parts; this.type = opts?.type; } },
    URL: { createObjectURL: () => { const u = `blob:${urls.length + 1}`; urls.push(u); return u; }, revokeObjectURL: u => revoked.push(u) },
    Terminal: FakeTerminal, FitAddon: { FitAddon: class { fit() {} } },
    cdashChat: { watchFocus: () => () => {}, focusNow: () => false }, paintBars() {}, cdashHome: { termClosed: e => e?.focus() },
    cdashSites: { isOpen: () => false },
    renewDue: null,
    ResizeObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ getPropertyValue: () => 'monospace' }),
    TextEncoder, setTimeout, clearTimeout,
    requestAnimationFrame: f => frames.push(f),
    addEventListener: (t, f) => (listeners[t] ||= []).push(f),
    store: { get: () => null, set() {}, remove() {} },
    api: async () => ({}),
    ...globals,
  };
  for (const file of ['transport/backoff.js', 'term/keys.js', 'browser/view.js']) runInNewContext(readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8'), context);
  runInNewContext(`${region}\nthis.overlay = { openTerm, closeTerm, openBrowser, closeBrowser, isOpen: () => !!browserView, termOpen: () => !!term };`, context);
  const flush = () => new Promise(r => setImmediate(r));
  const live = () => sockets.filter(s => s.readyState === 0 || s.readyState === 1).length;
  const meta = (w, h, seq) => JSON.stringify({ frame: { deviceWidth: w, deviceHeight: h, seq } });
  const paint = () => { for (const f of frames.splice(0)) f(); }; // one display frame passes
  /* Open the overlay, connect, list one tab and display one frame. A `seq`
     makes it an agent that numbers frames and can hold a button down. */
  async function ready(w = 1000, h = 500, seq) {
    context.overlay.openBrowser('cdash-a', 'JOBS');
    await flush();
    const ws = sockets.at(-1);
    ws.open();
    ws.recv(JSON.stringify({ tabs: [{ id: 'T1', title: 'A', origin: 'https://a.example' }], active: 'T1' }));
    ws.recv(meta(w, h, seq));
    ws.recv(new ArrayBuffer(4));
    images.at(-1).resolve();
    await flush();
    return ws;
  }
  const sent = ws => ws.sent.map(s => JSON.parse(s));
  return { api: context.overlay, $, sockets, images, revoked, history, doc, listeners, flush, live, meta, paint, ready, sent };
}

test('desktop clicks focus remote typing, the wheel scrolls the tab, and keys accept keyboard activation', async () => {
  const h = overlayHarness();
  const ws = await h.ready();
  h.$('#browser-screen').rect = { left: 0, top: 0, width: 500, height: 250 };
  const stage = h.$('#browser-stage');
  const mouse = { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 250, clientY: 125 };
  stage.dispatch('pointerdown', mouse);
  stage.dispatch('pointerup', mouse);
  assert.equal(h.doc.activeElement, h.$('#browser-input'));
  const wheel = stage.dispatch('wheel', { ...mouse, deltaMode: 1, deltaX: 0, deltaY: 3 });
  assert.ok(wheel.defaultPrevented, 'the dashboard must stay still');
  stage.dispatch('wheel', { ...mouse, clientX: 260, deltaMode: 1, deltaX: 0, deltaY: 3 });
  h.paint();
  h.$('#browser-keys').dispatch('click', { detail: 0, target: { closest: () => ({ dataset: { bkey: 'tab' } }) } });
  assert.deepEqual(h.sent(ws), [{ tap: [500, 250] }, { scroll: [520, 250, 0, 192] }, { key: 'Tab' }], 'two wheel steps in one display frame are one scroll');
  assert.equal(h.$('#browser-drag').disabled, true, 'an agent that numbers no frames cannot drag');
});

test('a numbered frame is answered once shown or dropped, and not while the page is hidden', async () => {
  const h = overlayHarness();
  const ws = await h.ready(1000, 500, 1);
  assert.deepEqual(h.sent(ws), [{ ack: 1 }]);

  // A picture that fails to decode is answered too, or the stream would stop.
  ws.recv(h.meta(1000, 500, 2));
  ws.recv(new ArrayBuffer(4));
  h.images.at(-1).reject(new Error('bad'));
  await h.flush();
  assert.deepEqual(h.sent(ws).at(-1), { ack: 2 });

  // So is a frame of the old tab that arrives while a tab switch is pending.
  h.$('#browser-tabs').dispatch('click', { target: { closest: () => ({ dataset: { tab: 'T2' } }) } });
  ws.recv(h.meta(1000, 500, 3));
  ws.recv(new ArrayBuffer(4));
  assert.deepEqual(h.sent(ws).slice(-2), [{ tab: 'T2' }, { ack: 3 }]);
  ws.recv(JSON.stringify({ tabs: [{ id: 'T2', title: 'B', origin: 'https://b.example' }], active: 'T2' }));

  // Hidden: the answer waits, so the agent sends nothing more until someone looks.
  h.doc.hidden = true;
  ws.recv(h.meta(1000, 500, 4));
  ws.recv(new ArrayBuffer(4));
  h.images.at(-1).resolve();
  await h.flush();
  assert.deepEqual(h.sent(ws).at(-1), { ack: 3 });
  h.doc.hidden = false;
  for (const f of h.listeners['doc:visibilitychange'] || []) f();
  for (const f of h.listeners['doc:visibilitychange'] || []) f();
  assert.deepEqual(h.sent(ws).slice(-2), [{ ack: 3 }, { ack: 4 }], 'answered once');
});

test('the top-bar codec choice narrows what the browser view asks for, and is kept on this device', async () => {
  const saved = { 'cdash-codec': 'h264' };
  const store = { get: k => saved[k] ?? null, set: (k, v) => { saved[k] = v; }, remove: k => { delete saved[k]; } };
  const h = overlayHarness({
    store,
    VideoDecoder: class { static async isConfigSupported() { return { supported: true }; } },
  });
  const btn = h.$('#codec-toggle');
  assert.equal(btn.textContent, 'H.264');
  const urls = [];
  for (const want of ['JPEG', 'Auto', 'AV1', 'H.264']) {
    h.api.openBrowser('cdash-a', 'JOBS');
    await h.flush();
    urls.push(h.sockets.at(-1).url.replace(/^.*ack=1/, ''));
    h.api.closeBrowser();
    btn.onclick();
    assert.equal(btn.textContent, want);
  }
  assert.deepEqual(urls, ['&video=h264', '', '&video=av1,h264', '&video=av1']);
  assert.deepEqual(saved, { 'cdash-codec': 'h264' });
  btn.onclick(); // JPEG
  btn.onclick();
  assert.deepEqual([btn.textContent, saved], ['Auto', {}], 'Auto is the default, so nothing is stored');
  await h.ready();
  assert.equal(h.$('#browser-codec').textContent, 'JPEG', 'the bar says what is on screen');
});

test('a video stream draws on the canvas, and a failing decoder falls back to the next codec, then JPEG', async () => {
  const decoders = [];
  const h = overlayHarness({
    VideoDecoder: class {
      static async isConfigSupported() { return { supported: true }; }
      constructor(init) { this.init = init; this.state = 'unconfigured'; this.chunks = []; decoders.push(this); }
      configure(c) { this.config = c; this.state = 'configured'; }
      decode(c) { this.chunks.push(c); }
      close() { this.state = 'closed'; }
    },
    EncodedVideoChunk: class { constructor(o) { Object.assign(this, o); } },
  });
  h.api.openBrowser('cdash-a', 'JOBS');
  await h.flush();
  const ws = h.sockets.at(-1);
  assert.match(ws.url, /\/api\/browser\?name=cdash-a&ack=1&video=av1,h264$/);
  ws.open();
  ws.recv(JSON.stringify({ tabs: [{ id: 'T1', title: 'A', origin: 'https://a.example' }], active: 'T1' }));
  const unit = (seq, key, codec = 'av01.0.04M.08', sock = ws) => {
    sock.recv(JSON.stringify({ frame: { deviceWidth: 1000, deviceHeight: 500, seq, codec, key } }));
    sock.recv(new ArrayBuffer(4));
  };
  unit(1, false);
  assert.equal(decoders.length, 0, 'a stream never starts mid-way');
  assert.deepEqual(h.sent(ws), [{ ack: 1 }]);
  unit(2, true);
  unit(3, false);
  const [dec] = decoders;
  assert.equal(dec.config.codec, 'av01.0.04M.08');
  assert.deepEqual(dec.chunks.map(c => [c.type, c.timestamp]), [['key', 2], ['delta', 3]]);

  const picture = { displayWidth: 1000, displayHeight: 500, close() { this.closed = true; } };
  dec.init.output(picture);
  const canvas = h.$('#browser-video');
  assert.equal(canvas.drawn, picture);
  assert.ok(picture.closed);
  assert.deepEqual([canvas.width, canvas.hidden, h.$('#browser-screen').hidden], [1000, false, true]);
  assert.equal(h.$('#browser-codec').textContent, 'AV1');
  assert.deepEqual(h.sent(ws).at(-1), { ack: 2 });
  canvas.rect = { left: 0, top: 0, width: 500, height: 250 };
  const mouse = { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 250, clientY: 125 };
  h.$('#browser-stage').dispatch('pointerdown', mouse);
  h.$('#browser-stage').dispatch('pointerup', mouse);
  assert.deepEqual(h.sent(ws).at(-1), { release: [500, 250] }, 'input maps through the canvas');

  dec.init.error(new Error('unsupported'));
  await h.flush();
  assert.equal(dec.state, 'closed');
  assert.equal(ws.readyState, 3);
  const ws2 = h.sockets.at(-1);
  assert.match(ws2.url, /ack=1&video=h264$/, 'AV1 failed: H.264 next');
  assert.equal(h.$('#browser-codec').textContent, '', 'no picture, no label');
  ws2.open();
  ws2.recv(JSON.stringify({ tabs: [{ id: 'T1', title: 'A', origin: 'https://a.example' }], active: 'T1' }));
  unit(1, true, 'avc1.42c01f', ws2);
  assert.equal(decoders.at(-1).config.codec, 'avc1.42c01f');
  decoders.at(-1).init.error(new Error('unsupported'));
  await h.flush();
  assert.match(h.sockets.at(-1).url, /ack=1$/, 'JPEG for the rest of this overlay');
  assert.deepEqual([canvas.hidden, h.$('#browser-screen').hidden], [true, false]);
});

test('a mouse holds its button, a finger does with Drag on, and moves merge per display frame', async () => {
  const h = overlayHarness();
  const ws = await h.ready(1000, 500, 1);
  h.$('#browser-screen').rect = { left: 0, top: 0, width: 500, height: 250 };
  const stage = h.$('#browser-stage'), drag = h.$('#browser-drag');
  const at = (pointerType, clientX, clientY) => ({ pointerId: 1, pointerType, button: 0, clientX, clientY });
  const since = n => h.sent(ws).slice(n);
  assert.equal(drag.disabled, false);

  let n = ws.sent.length;
  stage.dispatch('pointerdown', at('mouse', 100, 100));
  stage.dispatch('pointermove', at('mouse', 150, 100));
  stage.dispatch('pointermove', at('mouse', 200, 100));
  stage.dispatch('pointerdown', { ...at('touch', 10, 10), pointerId: 2 });
  h.paint();
  stage.dispatch('pointermove', at('mouse', 600, 100)); // right of the picture: the agent clamps
  stage.dispatch('pointerup', at('mouse', 600, 100));
  h.paint();
  assert.deepEqual(since(n), [{ press: [200, 200] }, { move: [400, 200] }, { release: [1200, 200] }]);
  assert.equal(h.doc.activeElement, h.$('#browser-input'), 'a mouse click still focuses remote typing');

  // A finger scrolls until Drag is on.
  n = ws.sent.length;
  stage.dispatch('pointerdown', at('touch', 100, 100));
  stage.dispatch('pointermove', at('touch', 100, 60));
  stage.dispatch('pointermove', at('touch', 100, 40));
  h.paint();
  stage.dispatch('pointerup', at('touch', 100, 40));
  assert.deepEqual(since(n), [{ scroll: [200, 80, 0, 120] }]);

  n = ws.sent.length;
  h.$('#browser-keys').dispatch('click', { target: { closest: () => ({ dataset: { bkey: 'drag' } }) } });
  assert.equal(drag.attrs['aria-pressed'], 'true');
  stage.dispatch('pointerdown', at('touch', 100, 100));
  stage.dispatch('pointermove', at('touch', 120, 100));
  stage.dispatch('pointercancel', at('touch', 0, 0));
  assert.deepEqual(since(n), [{ press: [200, 200] }, { release: [240, 200] }], 'a cancel lets go at the last point');
});

test('composition_is_forwarded_once_on_commit', async () => {
  const h = overlayHarness();
  const ws = await h.ready();
  const input = h.$('#browser-input');
  assert.equal(input.disabled, false, 'a displayed frame pair enables typing');

  // Compose, commit, and a browser's trailing duplicate commit event.
  input.dispatch('compositionstart');
  input.value = 'に';
  input.dispatch('input', { inputType: 'insertCompositionText', data: 'に', isComposing: true });
  assert.equal(input.value, 'に', 'the composing text is not reset');
  input.dispatch('compositionend', { data: '日本' });
  input.dispatch('input', { inputType: 'insertCompositionText', data: '日本', isComposing: false });
  input.dispatch('input', { inputType: 'insertText', data: '日本' });
  assert.deepEqual(h.sent(ws), [{ text: '日本' }]);
  assert.notEqual(input.value, '日本', 'cleared after forwarding');

  // A canceled composition sends nothing and clears the field.
  input.dispatch('compositionstart');
  input.value = 'x';
  input.dispatch('input', { inputType: 'insertCompositionText', data: 'x', isComposing: true });
  input.dispatch('compositionend', { data: '' });
  assert.deepEqual(h.sent(ws), [{ text: '日本' }]);
  assert.notEqual(input.value, 'x');

  // After the duplicate window, the same text typed again is real input.
  await new Promise(r => setTimeout(r, 5));
  input.dispatch('input', { inputType: 'insertText', data: '日本' });
  assert.deepEqual(h.sent(ws).at(-1), { text: '日本' });

  // Enter is one key, prevented, and its line-break input is not a second one.
  const before = ws.sent.length;
  const enter = input.dispatch('keydown', { key: 'Enter', keyCode: 13, isComposing: false });
  input.dispatch('input', { inputType: 'insertLineBreak', data: null });
  assert.equal(enter.defaultPrevented, true);
  assert.deepEqual(h.sent(ws).slice(before), [{ key: 'Enter' }]);
  input.dispatch('keydown', { key: 'Enter', keyCode: 229, isComposing: true });
  assert.equal(ws.sent.length, before + 1, 'Enter inside a composition is not forwarded');
  await new Promise(r => setTimeout(r, 5));
  input.dispatch('input', { inputType: 'deleteContentBackward', data: null });
  assert.deepEqual(h.sent(ws).at(-1), { key: 'Backspace' });

  // Closing mid-composition clears the field and the composition.
  input.dispatch('compositionstart');
  input.value = 'に';
  h.api.closeBrowser();
  assert.equal(input.value, '');
  assert.equal(h.api.isOpen(), false);
});

test('tab_labels_are_text', async () => {
  const h = overlayHarness();
  h.api.openBrowser('cdash-a', 'JOBS');
  await h.flush();
  const ws = h.sockets.at(-1);
  ws.open();
  const evil = '<img src=x onerror=URL_CANARY>';
  ws.recv(JSON.stringify({ tabs: [
    { id: 'T1', title: evil, origin: 'https://a.example' },
    { id: 'T2', title: 'No origin', origin: null },
    { id: 'T3', title: '', origin: 'http://b.example:8080' },
  ], active: 'T1' }));
  const strip = h.$('#browser-tabs');
  const lines = t => t.children.map(c => c.textContent);
  const [one, two, three] = strip.children;
  assert.equal(strip.children.length, 3);
  assert.deepEqual(lines(one), [evil, 'a.example'], 'page title on top, site below without https://');
  assert.deepEqual(lines(two), ['No origin', 'Browser page']);
  assert.deepEqual(lines(three), ['http://b.example:8080', 'http://b.example:8080'], 'http and ports stay visible; no title shows the site');
  assert.deepEqual(strip.children.map(t => [t.dataset.tab, t.attrs.role, t.attrs['aria-selected']]), [['T1', 'tab', 'true'], ['T2', 'tab', 'false'], ['T3', 'tab', 'false']]);
  for (const t of [one, two, three, ...one.children, ...two.children]) assert.equal(t.htmlWrites, 0, 'labels are assigned as text, never as HTML');

  ws.recv(JSON.stringify({ tabs: [{ id: 'T2', title: 'No origin', origin: null }], active: null }));
  assert.deepEqual(strip.children.map(t => t.attrs['aria-selected']), ['false'], 'nothing is highlighted');
  assert.equal(h.$('#browser-status').textContent, 'Tab closed. Pick a tab.');
  assert.equal(h.$('#browser-input').disabled, true);

  // Tapping a tab asks the agent; input stays off until its frame pair is shown.
  strip.dispatch('click', { target: { closest: () => strip.children[0] } });
  assert.deepEqual(h.sent(ws), [{ tab: 'T2' }]);
});

test('a browser with no tabs yet says so', async () => {
  const h = overlayHarness();
  h.api.openBrowser('cdash-a', 'JOBS');
  await h.flush();
  const ws = h.sockets.at(-1);
  ws.open();
  ws.recv(JSON.stringify({ tabs: [], active: null }));
  assert.equal(h.$('#browser-status').textContent, 'No tabs open yet. Pick one when it appears.');
});

test('frame_pairing_survives_switch_and_reconnect', async () => {
  const h = overlayHarness();
  h.api.openBrowser('cdash-a', 'JOBS');
  await h.flush();
  const ws = h.sockets.at(-1);
  ws.open();
  const list = active => JSON.stringify({ tabs: [{ id: 'T1', title: 'A', origin: 'https://a.example' }, { id: 'T2', title: 'B', origin: 'https://b.example' }], active });
  const input = h.$('#browser-input'), screen = h.$('#browser-screen');
  ws.recv(list('T1'));

  // Frame A is still decoding when the target switches; finishing it must not restore input.
  ws.recv(h.meta(800, 600));
  ws.recv(new ArrayBuffer(4));
  assert.equal(input.disabled, true, 'no pair is displayed yet');
  ws.recv(list('T2'));
  h.images[0].resolve();
  await h.flush();
  assert.equal(input.disabled, true, 'a stale decode never enables input');
  assert.equal(screen.src, undefined);
  assert.ok(h.revoked.includes('blob:1'), 'the stale frame URL is revoked');

  // Frame B has other dimensions; taps use B's metadata and the image rect, not the stage.
  ws.recv(h.meta(1000, 500));
  ws.recv(new ArrayBuffer(4));
  h.images[1].resolve();
  await h.flush();
  assert.equal(input.disabled, false);
  assert.equal(screen.src, 'blob:2');
  screen.rect = { left: 10, top: 20, width: 500, height: 250 };
  h.$('#browser-stage').rect = { left: 0, top: 0, width: 600, height: 900 };
  const stage = h.$('#browser-stage');
  const tap = (x, y) => { stage.dispatch('pointerdown', { pointerId: 1, clientX: x, clientY: y }); stage.dispatch('pointerup', { pointerId: 1, clientX: x, clientY: y }); };
  tap(260, 145);
  assert.deepEqual(h.sent(ws).at(-1), { tap: [500, 250] });
  const taps = () => h.sent(ws).filter(m => m.tap).length;
  tap(5, 145);
  tap(300, 400);
  assert.equal(taps(), 1, 'a tap outside the image (letterbox, stage padding) is dropped');

  // A new frame replaces the old one and revokes its URL.
  ws.recv(h.meta(1000, 500));
  ws.recv(new ArrayBuffer(4));
  h.images[2].resolve();
  await h.flush();
  assert.ok(h.revoked.includes('blob:2'));

  // Reconnect: the old socket's late frames are ignored, input waits for a new pair.
  ws.serverClose(1006);
  assert.equal(input.disabled, true);
  assert.equal(h.$('#browser-reconnect').hidden, false);
  assert.ok(h.revoked.includes('blob:3'), 'closing revokes the displayed frame URL');
  h.$('#browser-reconnect').dispatch('click');
  await h.flush();
  const ws2 = h.sockets.at(-1);
  assert.notEqual(ws2, ws);
  ws2.open();
  ws2.recv(list('T1'));
  ws.recv(h.meta(1000, 500));
  ws.recv(new ArrayBuffer(4));
  assert.equal(h.images.length, 3, 'a late frame on the old socket never starts a decode');
  ws2.recv(h.meta(400, 300));
  ws2.recv(new ArrayBuffer(4));
  assert.equal(input.disabled, true);
  h.images[3].resolve();
  await h.flush();
  assert.equal(input.disabled, false);
  tap(260, 145);
  assert.deepEqual(h.sent(ws2).at(-1), { tap: [200, 150] }, 'taps use the new pair, 400x300 over a 500x250 image');
  h.api.closeBrowser();
  assert.ok(h.revoked.includes('blob:4'));
});

test('browser_and_terminal_lifecycles_do_not_conflict', async () => {
  for (const [label, opts, base] of [
    ['http', {}, 'ws://dash.test'],
    ['https', { protocol: 'https:' }, 'wss://dash.test'],
    ['tauri', { tauri: true }, 'ws://127.0.0.1:23274'],
  ]) {
    const h = overlayHarness(opts);
    const opener = h.$('#opener');
    h.doc.activeElement = opener;

    h.api.openBrowser('cdash-a', 'JOBS');
    await h.flush();
    assert.equal(h.sockets.at(-1).url, `${base}/api/browser?name=cdash-a&ack=1`, label);
    assert.equal(h.live(), 1);
    h.sockets.at(-1).open();
    h.history.back(); // Android Back
    assert.equal(h.api.isOpen(), false, label);
    assert.equal(h.live(), 0);
    assert.equal(h.doc.activeElement, opener, 'focus returns to where the overlay was opened');
    assert.equal(h.$('#browser').hidden, true);

    h.api.openTerm('cdash-a', 'JOBS');
    await h.flush();
    h.doc.activeElement = h.$('#term-screen');
    assert.equal(h.sockets.at(-1).url, `${base}/api/term?name=cdash-a&cols=80&rows=24`, label);
    assert.equal(h.live(), 1);

    // One overlay at a time: the browser does not open over the terminal.
    h.api.openBrowser('cdash-a', 'JOBS');
    await h.flush();
    assert.equal(h.api.isOpen(), false, label);
    assert.equal(h.live(), 1, 'one live socket at a time');
    h.history.back();
    assert.equal(h.api.termOpen(), false);
    assert.equal(h.live(), 0);
    assert.equal(h.doc.activeElement, opener, 'and so does the Terminal');
    h.api.openBrowser('cdash-a', 'JOBS');
    await h.flush();

    // A network drop retries when the page is next visible.
    const ws = h.sockets.at(-1);
    ws.open();
    ws.serverClose(1006);
    assert.equal(h.live(), 0);
    h.doc.hidden = false;
    for (const f of h.listeners['doc:visibilitychange'] || []) f();
    await h.flush();
    assert.equal(h.live(), 1, 'visibility retry reconnects once');
    for (const f of h.listeners['doc:visibilitychange'] || []) f();
    await h.flush();
    assert.equal(h.live(), 1, 'and does not stack a second socket');

    // 4004 offers no reconnect and no retry.
    const ws4 = h.sockets.at(-1);
    ws4.open();
    ws4.serverClose(4004, 'raw server text');
    assert.equal(h.$('#browser-status').textContent, 'Browser view unsupported');
    assert.equal(h.$('#browser-reconnect').hidden, true);
    for (const f of h.listeners['doc:visibilitychange'] || []) f();
    await h.flush();
    assert.equal(h.live(), 0, 'no automatic retry after 4004');

    // Fixed texts, never the server's own words.
    for (const [code, text] of [[4002, 'Browser not running'], [4003, 'Browser closed'], [1011, 'Browser connection failed']]) {
      h.$('#browser-reconnect').dispatch('click');
      await h.flush();
      const s = h.sockets.at(-1);
      s.open();
      s.serverClose(code, 'URL_CANARY');
      assert.equal(h.$('#browser-status').textContent, text);
      assert.equal(h.$('#browser-reconnect').hidden, false);
    }
    h.history.back();
    assert.equal(h.api.isOpen(), false);
    assert.equal(h.live(), 0);
  }
});

test('a dropped terminal or browser dials again by itself, never twice at once', async () => {
  for (const [open, message] of [['openTerm', new ArrayBuffer(1)], ['openBrowser', '{"tabs":[],"active":null}']]) {
    let now = 0, id = 0;
    const timers = new Map();
    const h = overlayHarness({
      setTimeout: (fn, ms = 0) => { timers.set(++id, { fn, at: now + ms }); return id; },
      clearTimeout: key => timers.delete(key),
    });
    const advance = async ms => {
      const end = now + ms;
      for (;;) {
        const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        now = next[1].at; timers.delete(next[0]); next[1].fn();
        await h.flush();
      }
      now = end;
    };
    const fire = async name => { for (const f of h.listeners[name] || []) f(); await h.flush(); };
    const last = () => h.sockets.at(-1);

    h.api[open]('cdash-a', 'JOBS');
    await h.flush();
    last().open();
    last().recv(message);
    last().serverClose(1006);
    await advance(1999);
    assert.equal(h.sockets.length, 1, open);
    await advance(1);
    assert.equal(h.sockets.length, 2, `${open}: no click and no event needed`);
    last().serverClose(1006); // still down: the wait grows
    await advance(4999);
    assert.equal(h.sockets.length, 2);
    await advance(1);
    assert.equal(h.sockets.length, 3);

    // The network's return does not wait for the timer, and leaves no second one behind.
    last().serverClose(1006);
    await fire('online');
    assert.equal(h.sockets.length, 4);
    last().serverClose(1006);
    await advance(29999);
    assert.equal(h.sockets.length, 4);
    await advance(1);
    assert.equal(h.sockets.length, 5);

    // A dial nobody answers is closed, which hands it back to the retry.
    await advance(15000);
    assert.equal(last().readyState, 3, `${open}: an unanswered dial is given up`);
    last().serverClose(1006);

    // Hidden, nothing dials; shown again, it does at once. Data starts the ladder over.
    h.doc.hidden = true;
    await advance(60000);
    assert.equal(h.sockets.length, 5);
    h.doc.hidden = false;
    await fire('doc:visibilitychange');
    assert.equal(h.sockets.length, 6);
    last().open();
    last().recv(message);
    await advance(15000);
    assert.equal(last().readyState, 1, 'an answered dial stays');
    last().serverClose(1006);
    await advance(2000);
    assert.equal(h.sockets.length, 7);

    // The agent's own refusal is not the network's: its words stay up, with the button.
    last().open();
    last().serverClose(1011, 'no such thing');
    await advance(120000);
    assert.equal(h.sockets.length, 7);

    // Closing the overlay ends it.
    h.history.back();
    await advance(120000);
    await fire('online');
    assert.equal(h.sockets.length, 7);
  }
});

test('a terminal or browser socket that never opened asks over fetch whether the session is gone', async () => {
  // Polling pauses while an overlay is open, and a refused upgrade says nothing but 1006.
  const asked = [];
  const h = overlayHarness({ api: async path => { asked.push(path); return {}; } });
  h.api.openTerm('cdash-a', 'JOBS');
  await h.flush();
  h.sockets.at(-1).serverClose(1006);
  assert.deepEqual(asked, ['/api/hostinfo'], 'the terminal, once');
  h.history.back();
  h.api.openBrowser('cdash-a', 'JOBS');
  await h.flush();
  h.sockets.at(-1).serverClose(1006);
  assert.deepEqual(asked, ['/api/hostinfo', '/api/hostinfo'], 'the browser, once');
  h.history.back();
  // One that was open and dropped is the network, not the session: polling answers for that.
  h.api.openTerm('cdash-a', 'JOBS');
  await h.flush();
  h.sockets.at(-1).open();
  h.sockets.at(-1).serverClose(1006);
  h.history.back();
  h.api.openBrowser('cdash-a', 'JOBS');
  await h.flush();
  h.sockets.at(-1).open();
  h.sockets.at(-1).serverClose(1006);
  assert.equal(asked.length, 2);
  // A failing question is not an error of the overlay's.
  const f = overlayHarness({ api: async () => { throw new Error('x'); } });
  f.api.openTerm('cdash-a', 'JOBS');
  await f.flush();
  f.sockets.at(-1).serverClose(1006);
  await f.flush();
});

test('the chat socket asks the same when it closes without having opened', () => {
  const view = readFileSync(new URL('../public/chat/view.js', import.meta.url), 'utf8');
  const close = view.slice(view.indexOf('ws.onclose ='), view.indexOf('function needPage'));
  assert.match(close, /!opened[^;\n]*x\.opts\.api\?\.\('\/api\/hostinfo'\)/);
  assert.ok(close.indexOf('/api/hostinfo') < close.indexOf('retry(x)'), 'before its usual retry');
  assert.match(view.slice(view.indexOf('const ws = new WebSocket(url)'), view.indexOf('ws.onclose =')), /ws\.onopen = \(\) => \{ opened = true; \}/);
});

test('Terminal and Browser do not open over a site', async () => {
  const h = overlayHarness({ cdashSites: { isOpen: () => true } });
  h.api.openTerm('cdash-a', 'JOBS');
  h.api.openBrowser('cdash-a', 'JOBS');
  await h.flush();
  assert.deepEqual([h.api.termOpen(), h.api.isOpen(), h.sockets.length, h.history.pushes], [false, false, 0, 0]);
});

test('× of the Terminal and of the browser view steps past the pages that a loaded site added', async () => {
  for (const [open, close] of [['openTerm', '#term-close'], ['openBrowser', '#browser-close']]) {
    let steps = 0;
    const h = overlayHarness({ cdashHome: { termClosed() {}, back: () => { steps++; } } });
    h.history.back = () => assert.fail('it would only turn the site’s own page');
    h.api[open]('cdash-a', 'JOBS');
    await h.flush();
    h.$(close).dispatch('click');
    assert.equal(steps, 1, close);
  }
});

test('the Sites button starts hidden between Browser and Terminal, and on a phone it is in the ⋯ menu', () => {
  const read = f => readFileSync(new URL(`../public/${f}`, import.meta.url), 'utf8');
  const html = read('index.html'), at = s => html.indexOf(s);
  assert.ok(at('<script src="site/site.js"></script>') > 0 && at('<script src="site/site.js"></script>') < at('<script src="app.js"></script>'));
  assert.ok(at('id="chat-browser"') < at('id="chat-sites"') && at('id="chat-sites"') < at('id="chat-term"'));
  assert.match(html, /<button id="chat-sites"[^>]*\shidden/);
  assert.match(read('style.css'), /@media \(max-width: 719\.98px\) \{ #chat-changes, #chat-sites \{ display: none; \} \}/);
  // Also beside the main screen in a small window, where all buttons would leave two letters of the title. scripts/check-dashboard.mjs measures it.
  assert.match(read('style.css'), /@container chat \(max-width: 460px\) \{ #chat-sites \{ display: none; \} \}/);
  assert.match(read('chat/view.js'), /\['#chat-sites', x => x\.opts\.sites\(\$\('#chat-more'\)\)\]/);
});

test('a site’s frame is white as a browser tab, and a dark page in it paints its own dark', () => {
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  assert.match(css, /\.site-frames \{[^}]*background: #fff;/);
  assert.match(css, /\.site-frames iframe \{[^}]*color-scheme: light;/);
});

test('a closed site is display: none: under `visibility: hidden` its script can still take the focus, and what is typed', () => {
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /(#site|\.site-frames iframe)\[hidden\]/);  // left to `[hidden] { display: none !important; }`
});

test('the Sites button shows where sites can be opened, after asking whether this is the relay', async () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = app.slice(app.indexOf('/* The Sites button'), app.indexOf('/* The view of a site'));
  const run = async (pageMode, hostname, ...answers) => {
    const button = { hidden: true }, asked = [], waits = [];
    const cdashSites = { here: ({ pageMode, hostname, viaRelay }) => pageMode === 'bundled' || hostname === 'localhost' || Boolean(viaRelay) };
    runInNewContext(code, { pageMode, location: { hostname }, cdashSites, $: () => button, setTimeout: (fn, ms) => waits.push([fn, ms]), api: async path => { asked.push(path); const a = answers.shift(); if (a instanceof Error) throw a; return a; } });
    await new Promise(setImmediate);
    for (let i = 0; i < waits.length && i < 5; i++) { assert.equal(waits[i][1], 30000); waits[i][0](); await new Promise(setImmediate); }
    return [button.hidden, asked];
  };
  assert.deepEqual(await run('web', 'localhost', {}), [false, []]);
  assert.deepEqual(await run('web', 'pc.relay.test', { via_relay: true }), [false, ['/api/remote']]);
  assert.deepEqual(await run('web', 'box.lan', { via_relay: false }), [true, ['/api/remote']]);
  const down = () => Object.assign(new Error('This computer isn’t connected'), { status: 503 }), ask = '/api/remote';
  assert.deepEqual(await run('web', 'pc.relay.test', new Error('The agent did not answer.'), down(), { via_relay: true }), [false, [ask, ask, ask]], 'after a start offline, until there is an answer');
  assert.deepEqual(await run('web', 'box.lan', down(), { via_relay: false }), [true, [ask, ask]]);
  assert.deepEqual(await run('web', 'pc.relay.test', Object.assign(new Error('unauthorized'), { status: 401 })), [true, [ask]], 'signed out: api() has said so, once');
});

const line = start => { const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8'), i = app.indexOf(start); assert.ok(i > 0, start); return app.slice(i, app.indexOf('\n', i)); };
test('the Sites menu comes only where it is still wanted', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  let still, popup, dialog;
  const context = {
    chatOpenName: null, term: null, browserView: null, pageMode: 'web', navigator: {}, wsUrl: 0, toast: 0, showSheet: 0, store: 0, api: 0, paintBars() {},
    cdashHome: { where: () => ({}) }, cdashChat: { open: opts => opts.sites('button') }, cdashSites: { menu: (name, button, f) => { still = f; } },
    $: () => popup, document: { querySelector: () => dialog },
  };
  runInNewContext(app.slice(app.indexOf('function openChat('), app.indexOf('function closeChat(')), context);
  const reset = () => { popup = { hidden: true }; dialog = null; Object.assign(context, { term: null, browserView: null }); context.openChat('cdash-a'); };
  for (const [what, change] of [['another chat', () => { context.chatOpenName = 'cdash-b'; }], ['the Terminal', () => { context.term = {}; }], ['the browser view', () => { context.browserView = {}; }],
    ['a menu', () => { popup.hidden = false; }], ['a dialog', () => { dialog = {}; }]]) {
    reset();
    assert.equal(still(), true);
    change();
    assert.equal(still(), false, what);
  }
});

test('a site that is open keeps its step in the history', () => {
  let open = true;
  const context = { term: null, browserView: null, moreMenu: { hidden: true }, dialogs: {}, $: () => ({ hidden: true }), cdashSites: { isOpen: () => open } };
  runInNewContext(`${line('const over =')} this.over = over;`, context);
  assert.equal(context.over('site'), true);
  open = false;
  assert.ok(!context.over('site'));
});

test('a tap beside the port dialog closes it, and one that began inside does not', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8'), els = {};
  const $ = id => els[id] ??= { on: {}, closed: 0, addEventListener(type, f) { this.on[type] = f; }, close() { this.closed++; } };
  runInNewContext(`${app.slice(app.indexOf('function closeBeside('), app.indexOf('/* Dialogs with a step'))}\n${line("for (const id of ['#logs-dialog'")}`, { $ });
  const dlg = els['#site-port'];
  for (const [down, closed] of [[{}, 0], [dlg, 1]]) {
    dlg.on.pointerdown({ target: down });
    dlg.on.click({ target: dlg, detail: 1 });
    assert.equal(dlg.closed, closed);
  }
});

test('only the app’s own page looks for an older agent: a computer’s page may now ask for the platform too', async () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  for (const [pageMode, wants] of [['remote', []], ['web', []], ['bundled', ['host_platform', 'agent_build', '/api/hostinfo']]]) {
    const asked = [];
    const context = { pageMode, host: null, chatOpenName: null, SHELL: { android: 'Termux' }, $: () => ({}), store: { get: () => null },
      invoke: async cmd => { asked.push(cmd); return cmd === 'host_platform' ? 'android' : 'b'; }, api: async path => { asked.push(path); return { build: 'b' }; } };
    runInNewContext(`${app.slice(app.indexOf('async function hostPlatform('), app.indexOf('/// The shell the agent lives in'))}
      ${app.slice(app.indexOf('async function agentBuilds('), app.indexOf('/// Wherever the page learns the builds'))} this.checkAgent = checkAgent;`, context);
    await context.checkAgent();
    assert.deepEqual(asked, wants, pageMode);
  }
});

test('chat scripts load before app.js and the chat markup exists', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const at = s => html.indexOf(s);
  for (const f of ['chat/highlight.js', 'chat/md.js', 'chat/store.js', 'chat/cards.js', 'chat/menu.js', 'chat/sheets.js', 'chat/attach.js', 'chat/find.js', 'chat/view.js']) {
    assert.ok(at(`<script src="${f}"></script>`) > 0 && at(`<script src="${f}"></script>`) < at('<script src="app.js"></script>'), f);
  }
  for (const id of ['chat', 'chat-log', 'chat-cards', 'chat-held', 'chat-form', 'chat-input', 'chat-go', 'chat-banner', 'chat-jump', 'chat-sheet', 'chat-chip', 'chat-menu', 'chat-settings', 'notify-toggle', 'chat-attach', 'chat-file', 'chat-atts', 'chat-viewer', 'chat-viewer-img', 'chat-todo', 'chat-hint', 'chat-changes', 'chat-running', 'chat-discard', 'chat-settings-apply'])
    assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(/id="chat"[^>]*\shidden/.test(html), 'chat starts hidden');
  assert.ok(at('<script src="chat/attach.js"></script>') < at('<script src="chat/view.js"></script>'));
  assert.ok(/id="chat-running"[^>]*\shidden/.test(html), 'the running button starts hidden');
  assert.ok(at('id="chat-menu"') < at('id="chat-atts"') && at('id="chat-atts"') < at('id="chat-form"'), 'menu, then chips, then the form');
});
test('the search of a chat has its button, its bar and its names', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const tag = id => html.match(new RegExp(`<[^>]*\\bid="${id}"[^>]*>`))?.[0] ?? '', at = s => html.indexOf(s);
  assert.match(tag('chat-search'), /^<button [^>]*class="chat-bar-btn"[^>]*aria-label="Search" title="Search"/);
  assert.ok(at('class="chat-bar"') < at('id="chat-search"') && at('id="chat-search"') < at('id="chat-changes"'));
  assert.match(tag('chat-find'), /role="search"[^>]*\shidden/);
  assert.ok(at('id="chat-more"') < at('id="chat-find"') && at('id="chat-find"') < at('id="chat-log"'), 'under the bar, over the messages');
  for (const has of ['aria-label="Search this chat"', 'enterkeyhint="search"', 'maxlength="200"']) assert.ok(tag('chat-find-q').includes(has), has);
  assert.match(tag('chat-find-n'), /role="status"/);
  for (const [id, name] of [['up', 'Older match'], ['down', 'Newer match'], ['x', 'Close search']]) assert.ok(tag(`chat-find-${id}`).includes(`aria-label="${name}"`), name);
  assert.ok(!/innerHTML|insertAdjacentHTML|document\.write|eval\(/.test(readFileSync(new URL('../public/chat/find.js', import.meta.url), 'utf8')));
});
test('attachments never become markup', () => {
  const attach = readFileSync(new URL('../public/chat/attach.js', import.meta.url), 'utf8');
  assert.ok(!/innerHTML|insertAdjacentHTML|document\.write|eval\(/.test(attach));
  assert.match(readFileSync(new URL('../public/index.html', import.meta.url), 'utf8'), /<input id="chat-file" type="file" multiple hidden>/);
});
test('the desktop app lets dropped files reach the page', () => {
  const conf = JSON.parse(readFileSync(new URL('../crates/tauri-app/tauri.conf.json', import.meta.url), 'utf8'));
  assert.equal(conf.app.windows[0].dragDropEnabled, false);
});
test('the chat view never builds markup from conversation text', () => {
  for (const f of ['view.js', 'cards.js', 'sheets.js']) {
    const view = readFileSync(new URL('../public/chat/' + f, import.meta.url), 'utf8');
    const uses = view.match(/\.innerHTML\s*=[^;]*;/g) || [];
    assert.ok(uses.length > 0 && uses.every(u => /cdashMd\.render\(|=\s*''/.test(u)), f + uses.join('\n'));
    assert.ok(!/insertAdjacentHTML|document\.write|eval\(/.test(view));
  }
  // Drafts go through app.js's guarded store, never straight to storage.
  assert.ok(!readFileSync(new URL('../public/chat/view.js', import.meta.url), 'utf8').includes('localStorage'));
});
test('the menu shows tool-supplied names as text only', () => {
  assert.ok(!/innerHTML|insertAdjacentHTML|document\.write|eval\(/.test(readFileSync(new URL('../public/chat/menu.js', import.meta.url), 'utf8')));
});
test('the composer follows the session: send, stop, or off', async () => {
  globalThis.document = undefined;                              // the helper must not touch the DOM
  await import('../public/chat/store.js');
  await import('../public/chat/view.js');
  const mode = globalThis.cdashChat.composerMode;
  const st = o => ({ working: false, waiting: false, ended: false, unreadable: false, ...o });
  assert.equal(mode(st({}), false), 'send');
  assert.equal(mode(st({ working: true }), false), 'stop');
  assert.equal(mode(st({}), true), 'stop', 'a message still sending can be stopped');
  assert.equal(mode(st({ waiting: true, working: true }), false), 'off');
  assert.equal(mode(st({ ended: true }), false), 'off');
  assert.equal(mode(st({ unreadable: true }), false), 'off');
});

test('the Remote Control switch shows the agent\'s setting and asks the agent to flip it', async () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = src.slice(src.indexOf('let remoteControl = true;'), src.indexOf('/* Auto-allow risky deletes'));
  const attrs = {}, posts = [], toasts = [];
  const btn = { setAttribute: (k, v) => { attrs[k] = v; } };
  const context = { $: () => btn, ICONS: { cloud: 'on-icon', cloudOff: 'off-icon' }, toast: t => { toasts.push(t); }, poll: () => {},
    api: async (path, body) => { posts.push([path, body]); } };
  runInNewContext(`${code}; this.paint = paintRemoteControl; this.on = () => remoteControl;`, context);
  context.paint(false);
  assert.deepEqual([btn.hidden, attrs['aria-checked'], btn.innerHTML, context.on()], [false, 'false', 'off-icon', false]);
  assert.match(btn.title, /Remote Control is off/);
  await btn.onclick();
  assert.equal(JSON.stringify(posts), '[["/api/settings",{"remoteControl":true}]]');
  assert.equal(context.on(), false, 'the switch moves when the agent reports it, not on the click');
  for (const [blocked, why] of [['missing', /Claude Code isn’t installed/], ['signed-out', /Claude Code isn’t signed in/]]) {
    context.paint(false, blocked);
    assert.match(btn.title, why);
    assert.equal(attrs['aria-disabled'], 'true');
    await btn.onclick();
    assert.match(toasts.at(-1), why, 'a phone has no tooltip: the tap says why');
  }
  assert.equal(posts.length, 1, 'nothing to switch while Claude Code cannot be used');
  context.paint(true);
  assert.equal(attrs['aria-disabled'], 'false');
  context.paint(undefined);
  assert.deepEqual([btn.hidden, context.on()], [true, true], 'an agent from before the switch: no button, Remote Control as before');
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /<button id="rc-toggle"[^>]*role="switch"[^>]*aria-checked="true"[^>]*aria-label="Remote Control[^"]*"[^>]*hidden>/);
});

test('the risky deletes switch is off until the agent says on, and asks the agent to flip it', async () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const start = src.indexOf('let allowDeletes = false;');
  assert.notEqual(start, -1);
  const attrs = {}, posts = [], toasts = [];
  const btn = { setAttribute: (k, v) => { attrs[k] = v; } };
  const context = { $: () => btn, ICONS: { trash: 'on-icon', trashOff: 'off-icon' }, toast: t => { toasts.push(t); }, poll: () => {},
    api: async (path, body) => { posts.push([path, body]); } };
  runInNewContext(`${src.slice(start, src.indexOf('/* ---------- Notifications'))}; this.paint = paintAllowDeletes;`, context);
  context.paint(false);
  assert.deepEqual([btn.hidden, attrs['aria-checked'], btn.innerHTML], [false, 'false', 'off-icon']);
  await btn.onclick();
  assert.equal(attrs['aria-checked'], 'false', 'the switch moves when the agent reports it, not on the click');
  context.paint(true);
  assert.deepEqual([attrs['aria-checked'], btn.innerHTML], ['true', 'on-icon']);
  await btn.onclick();
  assert.equal(JSON.stringify(posts), '[["/api/settings",{"autoAllowDeletes":true}],["/api/settings",{"autoAllowDeletes":false}]]');
  assert.match(toasts[0], /without asking/);
  context.paint(undefined);
  assert.equal(btn.hidden, true, 'an agent from before the switch');
  assert.match(src, /paintAllowDeletes\(d\.autoAllowDeletes\)/);
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /<button id="deletes-toggle"[^>]*role="switch"[^>]*aria-checked="false"[^>]*hidden><\/button>Auto-allow risky deletes</);
});

test('older history is asked for while the list cannot scroll, and Send again keeps its row offline', async () => {
  globalThis.document = undefined;
  await import('../public/chat/store.js');
  await import('../public/chat/view.js');
  const { needPage, moved, resend, httpBase } = globalThis.cdashChat;
  assert.equal(httpBase('wss://h.example:8443/api/chat?name=a'), 'https://h.example:8443', 'thumbnails come from the agent the socket reached');
  assert.equal(httpBase('ws://127.0.0.1:41234/api/chat?name=a'), 'http://127.0.0.1:41234');
  assert.equal(httpBase('wss://h/prefix/api/chat?name=a&after=3'), 'https://h/prefix', "a profile's path prefix stays");
  const at = (o = {}) => ({ more: true, head: 80, due: 80, ...o });
  assert.equal(needPage(at(), false, 0, 600), true, 'a first screen that does not scroll still pages');
  assert.equal(needPage(at(), false, 1100, 600), true, 'less than two screens from the top');
  assert.equal(needPage(at(), false, 1300, 600), false);
  assert.equal(needPage(at({ head: 0 }), false, 0, 600), false, 'the latest messages come before any older ones');
  assert.equal(needPage(at({ more: false }), false, 0, 600), false, 'nothing older');
  assert.equal(needPage(at(), true, 0, 600), false, 'one page at a time');
  assert.equal(needPage(at(), false, 0, 0), false, 'a hidden list does not load the whole history');
  assert.equal(needPage(at(), false, 9000, 600, true), true, 'a search goes to an older message, wherever the reader is');
  assert.equal(needPage(at(), true, 9000, 600, true), false, 'also then one page at a time');
  assert.equal(needPage(at({ more: false }), false, 9000, 600, true), false);
  assert.equal(moved([['e50', 10], ['e52', 60]], k => ({ e44: 300, e52: 400 })[k]), 340, 'the first row merged into an older one: the next one says how far');
  assert.equal(moved([], () => 5), 0);
  const s = { ...globalThis.cdashChatStore.initial(), mine: [{ cid: 'c1', text: 'hi', status: 'unconfirmed', seq: null }] };
  assert.equal(resend(s, 'c1', () => false), false);
  assert.deepEqual(s.mine.map(m => m.cid), ['c1'], 'offline: the row and its text stay');
  assert.equal(resend(s, 'c1', text => text === 'hi'), true);
  assert.deepEqual(s.mine, []);
  const files = [{ id: '0123456789abcdef', name: 'a.png', kind: 'image', size: 8, mime: 'image/png' }];
  const t = { ...globalThis.cdashChatStore.initial(), mine: [{ cid: 'c2', text: '', status: 'unconfirmed', seq: null, files }] };
  assert.equal(resend(t, 'c2', (text, fs) => text === '' && fs === files), true, 'Send again carries the attachments');
});

test('focus counts only a visible, focused page with input in the last two minutes, and both sockets report it', async () => {
  globalThis.document = undefined;
  await import('../public/chat/store.js');
  await import('../public/chat/view.js');
  const at = o => globalThis.cdashChat.focusActive({ visible: true, focused: true, lastInput: 0, now: 0, ...o });
  assert.equal(at({ now: 119_999 }), true);
  assert.equal(at({ now: 120_000 }), false, 'a desk window left focused stops counting after two idle minutes');
  assert.equal(at({ visible: false }), false);
  assert.equal(at({ focused: false }), false);
  const src = f => readFileSync(new URL(f, import.meta.url), 'utf8');
  for (const f of ['../public/chat/view.js', '../public/app.js']) assert.match(src(f), /t: 'focus', on/, f);
});

test('an untouched page stops reporting focus after two idle minutes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  globalThis.document = { hidden: false, hasFocus: () => true, addEventListener() {} };
  globalThis.addEventListener = () => {};
  t.after(() => { globalThis.document = undefined; delete globalThis.addEventListener; });
  await import('../public/chat/store.js');
  await import('../public/chat/view.js');
  const seen = [];
  globalThis.cdashChat.watchFocus(on => seen.push(on));
  t.mock.timers.tick(119_000);
  assert.deepEqual(seen, []);
  t.mock.timers.tick(1_100);
  assert.deepEqual(seen, [false]);
});

function notifyHelpers(extra = {}) {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const slice = src.slice(src.indexOf('function notifyBlocked('), src.indexOf('/* notify wiring */'));
  const opened = [], toasts = [];
  const ctx = { atob, URLSearchParams, listed: true, lastRunning: [], opened, toasts,
    cdashHome: { go: to => opened.push(to.chat) }, toast: m => toasts.push(m), ...extra };
  runInNewContext(slice, ctx);
  return ctx;
}
test('the switch says why it cannot work here', () => {
  const { notifyBlocked } = notifyHelpers();
  const env = o => ({ tauri: false, secure: true, push: true, permission: 'default', ...o });
  assert.equal(notifyBlocked(env({ secure: false })), 'needs HTTPS or 127.0.0.1');
  assert.equal(notifyBlocked(env({ push: false })), 'this browser cannot receive push notifications');
  assert.equal(notifyBlocked(env({ permission: 'denied' })), 'notifications are blocked for this site');
  assert.equal(notifyBlocked(env({})), '');
  assert.equal(notifyBlocked(env({ tauri: true, secure: false, push: false })), '', 'the apps use their own channel');
});
test('a tapped notification opens its chat, its schedule, or says the session has ended', async () => {
  const schedules = [], answers = [{ schedules: [{ id: '9a1b2c3d', runs: [] }, { id: '0a1b2c3d', runs: [{ text: 'Skipped' }, { session: 'cdash-run' }] }] }, { schedules: [{ id: '0a1b2c3d', runs: [{ session: 'cdash-new', open: true }, { session: 'cdash-run' }] }] }, { schedules: [] }, Object.assign(new Error('Not Found'), { status: 404 }),
    {}, new Error('The agent did not answer.'), Object.assign(new Error('Computer offline'), { status: 503 }), Object.assign(new Error('Internal Server Error'), { status: 500 })];
  const c = notifyHelpers({ NO_ANSWER: 'The agent did not answer.', lastRunning: [{ name: 'cdash-a', chat: true }], cdashSchedules: { open: id => schedules.push(id) },
    pollSignal: () => 'a limit', api: async (path, body, signal) => { assert.deepEqual([path, body, signal], ['/api/schedules', undefined, 'a limit']); const a = answers.shift(); if (a instanceof Error) throw a; return a; } });
  c.noteOpen('cdash-a');
  c.noteOpen('schedule-5a1b2c3d');
  assert.deepEqual([c.opened, schedules, answers.length], [['cdash-a'], ['5a1b2c3d'], 8], 'a skipped run has no session, only its schedule');
  await c.noteOpen('cdash-run');
  assert.deepEqual([schedules, c.toasts], [['5a1b2c3d', '0a1b2c3d'], []], 'a run that was closed since');
  await c.noteOpen('cdash-new');
  assert.deepEqual([c.opened.splice(1), schedules.length, c.toasts], [['cdash-new'], 2, []], 'a run that started while the page was hidden is not in its list yet');
  await c.noteOpen('cdash-gone');
  await c.noteOpen('cdash-gone');
  assert.deepEqual([c.opened, schedules.length, c.toasts], [['cdash-a'], 2, ['This session has ended.', 'This session has ended.']], 'also with an agent that has no schedules');
  c.toasts.length = 0;
  for (let i = 0; i < 4; i++) await c.noteOpen('cdash-run');
  assert.deepEqual([c.toasts, schedules.length], [['The agent did not answer.', 'The agent did not answer.', 'Computer offline', 'Internal Server Error'], 2], 'stopped half-way, none, a computer that is off, a fault: nobody knows whether it has ended');
});
test('a chat of the Schedules dialog that has to wait for typed text says so', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8'), code = src.slice(src.indexOf('Object.assign(cdashSchedules, {'), src.indexOf("$('#schedules-open').innerHTML"));
  const did = [], ctx = { typing: false, api() {}, poll() {}, unsaved: () => ctx.typing, toast: text => did.push(text), cdashHome: { started() {}, go: to => did.push(to.chat) }, cdashSchedules: {} };
  runInNewContext(code, ctx);
  ctx.cdashSchedules.openChat('cdash-a', { dir: '/proj' });
  ctx.typing = true;
  ctx.cdashSchedules.openChat('cdash-b');
  assert.deepEqual(did, ['cdash-a', 'cdash-b', 'The chat opens when you close the form below.']);
});
test('a tap before the first session list waits for it', () => {
  const c = notifyHelpers({ listed: false, lastRunning: [{ name: 'cdash-a', chat: true }] });
  c.noteOpen('cdash-a');
  assert.deepEqual(c.opened, []);
  assert.deepEqual(c.toasts, []);
  c.listed = true;
  c.flushOpen();
  c.flushOpen();
  assert.deepEqual(c.opened, ['cdash-a'], 'opened once, after the list arrived');
});
test('a browser subscription follows the agent key and is registered again on each load', async () => {
  const { syncPush } = notifyHelpers();
  const posted = [];
  const sub = k => ({ options: { applicationServerKey: Uint8Array.from([k]).buffer }, toJSON: () => ({ endpoint: 'https://p/' + k }),
    unsubscribe: async () => { pm.current = null; return true; } });
  const pm = { current: null, getSubscription: async () => pm.current,
    subscribe: async o => (pm.current = sub(new Uint8Array(o.applicationServerKey)[0])) };
  assert.equal(await syncPush(pm, 'AQ', s => posted.push(s)), false, 'not subscribed: nothing to sync');
  pm.current = sub(1);
  assert.equal(await syncPush(pm, 'AQ', s => posted.push(s)), true);
  assert.equal(await syncPush(pm, 'Ag', s => posted.push(s)), true);
  assert.deepEqual(posted.map(s => s.endpoint), ['https://p/1', 'https://p/2']);
});

test('view.js never assigns state.mine: only the store mutates what rows() reads', () => {
  const src = readFileSync(new URL('../public/chat/view.js', import.meta.url), 'utf8');
  assert.ok(!src.includes('state.mine ='));
});

test('one rewind or undo at a time, a caret not after the code wrapper, and keyboard-reachable messages', () => {
  const view = readFileSync(new URL('../public/chat/view.js', import.meta.url), 'utf8');
  const sends = view.split('\n').filter(l => /t: 'rewind(_undo)?'/.test(l));
  assert.ok(sends.length >= 2 && sends.every(l => l.includes('rewinding')), sends.join('\n'));
  assert.ok(view.includes('tabIndex = 0'), 'message bodies take focus');
  assert.ok(!/MARK\[/.test(view) || /Object\.hasOwn\(MARK/.test(view), 'MARK is looked up as own keys only');
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  for (const rule of css.match(/[^{}]*streaming[^{}]*::after[^{}]*\{/g) || []) assert.ok(rule.includes(':not(.chat-code)') || rule.includes('.chat-code'), rule);
});

test('/btw opens the side sheet and is never sent; the menu offers it; aside frames reach the sheets', () => {
  const view = readFileSync(new URL('../public/chat/view.js', import.meta.url), 'utf8');
  const submit = view.slice(view.indexOf("$('#chat-form').addEventListener('submit'"), view.indexOf("input.addEventListener('keydown'"));
  assert.ok(submit.indexOf('cdashSheets.btw(') > 0 && submit.indexOf('cdashSheets.btw(') < submit.indexOf('submitText('), submit);
  assert.match(view, /cdashSheets\.onFrame\(/);
  assert.match(readFileSync(new URL('../public/chat/menu.js', import.meta.url), 'utf8'), /name: 'btw'/);
});

test('the folder picker shows only what the last tap asked for, and comes in from the side of its tab', async () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = src.slice(src.indexOf("const picker = $('#picker')"), src.indexOf('let bk = cdashBackoff'));
  const nodes = {}, asked = [], slid = [];
  const make = () => ({ dataset: {}, value: '', style: { setProperty(k, v) { this[k] = v; } }, classList: { toggle() {} }, setAttribute(k, v) { this[k] = v; }, addEventListener() {}, focus() {}, querySelectorAll: () => [], close() { this.open = false; }, animate(frames) { slid.push(frames[0].translate); } });
  const $ = id => nodes[id] ||= make();
  $('#picker-tabs').children = ['browse', 'recents', 'favorites'].map(tab => ({ ...make(), dataset: { tab } }));
  const context = {
    $, document: { querySelector: $ }, ICONS: {}, esc: s => s, calm: { matches: false }, URLSearchParams, newDlg: { open: false }, toast() {},
    stepped: dlg => () => { dlg.open = true; }, cdashHome: { where: () => ({ tab: '/proj/infra' }) }, openNew: dir => { $('#dir').value = dir; context.newDlg.open = !context.late; },
    api: path => new Promise(yes => asked.push([path, yes])),
  };
  runInNewContext(`${code}; Object.assign(this, { setTab, openFavorites });`, context);
  const answer = async (i, body) => { asked[i][1](body); await new Promise(setImmediate); }, list = () => $('#picker-list').innerHTML, tab = () => $('#picker-tabs').children.map(b => b['aria-selected']).indexOf('true');
  context.late = true; context.openFavorites();
  assert.deepEqual([asked.length, Boolean($('#picker').open)], [0, false], 'no picker without its dialog');
  context.late = false; context.openFavorites();
  assert.deepEqual([asked.map(([path]) => path), $('#dir').value, tab(), $('#picker').open], [['/api/places'], '/proj/infra', 2, true]);
  await answer(0, { recents: [], favorites: ['/proj/api'] });
  assert.match(list(), /data-pick="\/proj\/api"/);
  assert.deepEqual(slid, [], 'it opens in place');
  context.setTab('browse'); context.setTab('recents');
  assert.match(asked[1][0], /^\/api\/browse\?path=%2Fproj%2Finfra/);
  await answer(2, { recents: ['/proj/web'], favorites: [] });
  await answer(1, { path: '/proj/infra', entries: [{ name: 'src', path: '/proj/infra/src' }] });
  assert.match(list(), /data-pick="\/proj\/web"/, 'the late answer to Browse is not shown under Recents');
  assert.deepEqual([slid, tab(), $('#picker-tabs').style['--at']], [['32px'], 1, 1], 'from the right of Browse');
  context.setTab('favorites'); await answer(3, { recents: [], favorites: [] });
  assert.match(list(), /No favorites yet\. The star/);
  $('#picker-list').querySelectorAll = () => stars; const stars = [{ dataset: { fav: '/proj/web' } }];
  context.setTab('favorites'); context.setTab('browse');
  await answer(5, { path: '/proj', entries: [{ name: 'web', path: '/proj/web' }] });
  await answer(4, { recents: [], favorites: ['/proj/web'] });
  assert.match(stars[0].outerHTML, /pk-star on.*Remove favorite/, 'favorites that come late still fill their stars');
  context.setTab('recents'); await answer(6, { recents: [], favorites: [] });
  assert.deepEqual([slid.slice(1), list().includes('No recents yet<')], [['32px', '-32px', '32px'], true]);
});

test('a rename writes to the store it was opened for, and the lists are told; a refused one stays open', async () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = src.slice(src.indexOf("const renameDlg = $('#rename')"), src.indexOf('/* ---------- Folder picker'));
  const nodes = {}, calls = [];
  let refuse = true;
  const $ = id => nodes[id] ||= { on: {}, addEventListener(type, f) { this.on[type] = f; }, showModal() { this.open = true; }, close() { this.open = false; } };
  const context = { $, ICONS: {}, stepped: dlg => () => dlg.showModal(), toast: text => calls.push(text), api: async (path, body) => { if (refuse) throw Error('no prompt yet'); calls.push([path, { ...body }]); }, cdashHome: { changed: (...of) => calls.push(['changed', ...of]) } };
  runInNewContext(`${code}; this.open = openRename;`, context);
  context.open({ sid: 's', tool: 'codex', dir: '/p', name: 'Old' });
  assert.deepEqual([nodes['#rename-name'].value, nodes['#rename'].open], ['Old', true]);
  const submit = () => nodes['#rename-form'].on.submit({ preventDefault() {} });
  nodes['#rename-name'].value = '  '; await submit();
  nodes['#rename-name'].value = ' New '; await submit();
  assert.deepEqual([calls.splice(1), nodes['#rename'].open, nodes['#rename-name'].value], [['no prompt yet'], true, ' New ']);
  nodes['#rename-name'].value = 'Old'; await submit();
  assert.deepEqual([calls.length, nodes['#rename'].open], [1, false], 'an unchanged name is not sent, and closes');
  context.open({ sid: 's', tool: 'codex', dir: '/p', name: 'Old' });
  nodes['#rename-name'].value = ' New ';
  refuse = false; await submit();
  assert.deepEqual(calls, ['Name must be 1–120 characters, no control characters', ['/api/rename', { sid: 's', tool: 'codex', dir: '/p', name: 'New' }], ['changed', 's', 'New']]);
  assert.equal(nodes['#rename'].open, false);
});

test('a slow answer to a rename closes no dialog that was opened meanwhile, and names its own session', async () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = src.slice(src.indexOf("const renameDlg = $('#rename')"), src.indexOf('/* ---------- Folder picker'));
  const nodes = {}, changed = [], answers = [];
  const $ = id => nodes[id] ||= { on: {}, addEventListener(type, f) { this.on[type] = f; }, showModal() { this.open = true; }, close() { this.open = false; } };
  const context = { $, ICONS: {}, stepped: dlg => () => dlg.showModal(), toast() {}, api: () => new Promise(done => answers.push(done)), cdashHome: { changed: (...of) => changed.push(of) } };
  runInNewContext(`${code}; this.open = openRename;`, context);
  const rename = (sid, name) => { context.open({ sid, name: 'Old' }); nodes['#rename-name'].value = name; return nodes['#rename-form'].on.submit({ preventDefault() {} }); };
  const first = rename('a', 'Name of a');
  nodes['#rename-cancel'].onclick();
  const second = rename('b', 'Name of b');
  answers[0](); await first;
  assert.deepEqual([changed, nodes['#rename'].open], [[['a', 'Name of a']], true]);
  answers[1](); await second;
  assert.deepEqual([changed[1], nodes['#rename'].open], [['b', 'Name of b'], false]);
});

test('the bars of an open chat and Terminal say what the newest list says', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = src.slice(src.indexOf('const headline ='), src.indexOf('// Called by home/home.js'));
  const els = { '#term-title': { textContent: 'old' }, '#term-more': {} }, told = [];
  const list = { a: { row: { displayName: '[Claude] storefront · Renamed', title: 'Renamed', opens: 'chat' }, project: 'storefront', others: 2 }, sh: { row: { displayName: null, title: 'Terminal', opens: 'term' } } };
  const paint = (chatOpenName, term) => runInNewContext(`${code}; paintBars();`, {
    $: id => els[id], cdashChat: { row: (row, more) => told.push([row, more.project, more.others]) }, cdashHome: { about: name => list[name] || null }, chatOpenName, term,
  });
  const terminal = () => [els['#term-title'].textContent, els['#term-more'].hidden];
  paint('a', { name: 'sh' });
  assert.deepEqual([told, terminal()], [[[list.a.row, 'storefront', 2]], ['Terminal', false]], 'the title that its row has');
  paint('a', { name: 'a' });
  assert.deepEqual(terminal(), ['Renamed', true], 'one with a chat has its menu there');
  paint(null, { name: 'sh', ended: true });
  assert.equal(els['#term-more'].hidden, true);
  paint('gone', { name: 'gone' });
  assert.deepEqual([told.at(-1), terminal()], [[null, undefined, undefined], ['Terminal', true]], 'an ended session leaves the names alone');
});

test('hover looks apply only while the input is not a finger', () => {
  // A touch screen counts a tap as a hover, and the tapped control kept its hover
  // look until the next tap somewhere else: a web page's tell inside the app. The
  // gate is the `touch` class on <html> (app.js), not a media query, so a touchscreen
  // laptop is covered too.
  const css = ['style.css', 'home/home.css'].map(f => readFileSync(new URL(`../public/${f}`, import.meta.url), 'utf8')).join('').replace(/\/\*[\s\S]*?\*\//g, '');
  const gate = ':where(html:not(.touch)) ';
  const loose = [];
  let from = 0, depth = 0;
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (ch === '{') {
      const prelude = css.slice(from, i).trim();
      // a comma that is not inside parentheses starts the next selector
      let inside = 0;
      const selectors = [...prelude].map(c => { inside += (c === '(') - (c === ')'); return c === ',' && !inside ? '\0' : c; }).join('').split('\0');
      const bare = selectors.map(s => s.trim()).filter(s => s.includes(':hover') && !s.startsWith(gate));
      loose.push(...bare);
      depth++;
    } else if (ch === '}') depth--;
    if (ch === '{' || ch === '}' || ch === ';') from = i + 1;
  }
  assert.equal(depth, 0, 'braces balance');
  assert.deepEqual(loose, []);
});

test('the page follows the input in use: a finger is touch, a mouse is not', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const section = src.slice(src.indexOf('/* ---------- Native feel'), src.indexOf('// Switches tick'));
  assert.ok(section.includes('function leave('), 'the Native feel section is found');
  const run = hoverNone => {
    const on = new Set(), listeners = {}, views = [];
    const document = {
      documentElement: { classList: { toggle: (c, f) => void (f ? on.add(c) : on.delete(c)), contains: c => on.has(c) } },
      addEventListener: (t, f) => (listeners[t] ||= []).push(f),
      startViewTransition: update => (views.push(update), { ready: Promise.resolve() }),
    };
    const context = { document, matchMedia: q => ({ matches: q.includes('hover: none') && hoverNone }) };
    runInNewContext(`${section}\nthis.leave = leave;`, context);
    const point = (t, pointerType) => listeners[t].forEach(f => f({ pointerType }));
    return { on, point, views, leave: context.leave };
  };
  const phone = run(true);
  assert.ok(phone.on.has('touch'), 'a phone starts as touch');
  phone.point('pointermove', 'mouse');
  assert.ok(!phone.on.has('touch'), 'a mouse plugged into it is a mouse');
  phone.point('pointerdown', 'touch');
  assert.ok(phone.on.has('touch'), 'and a tap is touch again');
  let closed = 0;
  phone.leave(() => closed++);
  assert.deepEqual([closed, phone.views.length], [0, 1], 'touch closes a screen inside a view transition');

  const laptop = run(false);
  assert.ok(!laptop.on.has('touch'), 'a desktop starts as a mouse');
  laptop.point('pointerdown', 'touch');
  assert.ok(laptop.on.has('touch'), 'a finger on its touchscreen is touch');
  laptop.point('pointermove', 'pen');
  assert.ok(!laptop.on.has('touch'), 'a pen can hover, so it is not touch');
  laptop.leave(() => closed++);
  assert.deepEqual([closed, laptop.views.length], [1, 0], 'a mouse closes a screen at once');
});

test('holding a session for half a second copies its ID, and the plus opens the favorites; a tap, a scroll or another button does not', async () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = src.slice(src.indexOf('let holdTimer'), src.indexOf('// Registration lives here'));
  const on = {}, copied = [], home = {};
  let timer = null, now = 1000, refused = false;
  const end = (type, e = {}) => { for (const f of on[`doc:${type}`]) f(e); };
  const title = { dataset: { copy: 'sid-1' } };
  const target = hit => ({ closest: sel => (assert.equal(sel, '[data-copy], #new-fab'), hit && (hit === true ? title : hit)) });
  runInNewContext(code, {
    document: { body: { addEventListener: (type, fn) => { on[type] = fn; } }, addEventListener: (type, fn) => { (on[`doc:${type}`] ||= []).push(fn); } },
    $: () => ({ addEventListener: (type, fn) => { home[type] = fn; } }), performance: { now: () => now }, toast: text => copied.push(text),
    tryCopy: async text => !refused && copied.push(text) > 0,
    setTimeout: (fn, ms) => (timer = { fn, ms }),
    clearTimeout: () => { timer = null; },
    copyText: id => copied.push('again', id), openFavorites: () => copied.push('favorites'),
  });
  on.pointerdown({ button: 0, target: target({ dataset: {} }) });
  timer.fn();
  assert.deepEqual(copied.splice(0), ['favorites'], 'the plus');
  on.pointerdown({ button: 0, target: target(true) });
  assert.equal(timer.ms, 500);
  assert.deepEqual(copied, [], 'nothing is copied before the hold is long enough');
  timer.fn(); await new Promise(setImmediate);
  assert.deepEqual(copied.splice(0), ['sid-1', 'Session ID copied'], 'while it is still held');
  let clicks = 0;
  const click = () => on.click({ detail: 1, stopPropagation: () => clicks++ });
  click();
  assert.equal(clicks, 1, 'the click at its end opens nothing');
  click();
  assert.equal(clicks, 1, 'the next one does');
  refused = true;
  on.pointerdown({ button: 0, target: target(true) });
  timer.fn(); await new Promise(setImmediate);
  end('pointerup', { pointerType: 'touch' }); await new Promise(setImmediate);
  assert.deepEqual(copied, [], 'a finger makes a tap only when it leaves the glass');
  end('touchend'); await new Promise(setImmediate);
  assert.deepEqual(copied.splice(0), ['again', 'sid-1']);
  for (const type of ['pointerup', 'pointercancel']) {
    on.pointerdown({ button: 0, target: target(true) });
    end(type);
    assert.equal(timer, null, `${type} cancels the hold`);
  }
  on.pointerdown({ button: 0, target: target(true) });
  end('pointerout', { target: target(true), relatedTarget: target(true) });
  assert.ok(timer, 'from the title to the time of one row');
  end('pointerout', { target: target(true), relatedTarget: target({}) });
  assert.equal(timer, null, 'the mouse went on to another row');
  home.scroll(); now += 100;
  on.pointerdown({ button: 0, target: target(true) });
  assert.equal(timer, null, 'the finger that stops a moving list copies nothing');
  now += 100;
  on.pointerdown({ button: 2, target: target(true) });
  assert.equal(timer, null, 'only the primary button holds');
  on.pointerdown({ button: 0, target: target(false) });
  assert.equal(timer, null, 'anything but a title does nothing');
  let prevented = 0;
  on.contextmenu({ target: target(true), preventDefault: () => prevented++ });
  on.contextmenu({ target: target(false), preventDefault: () => prevented++ });
  assert.equal(prevented, 1, 'the long-press menu is suppressed on titles only');
});

// sessionLost, api, and the listeners that ask again, as app.js has them.
function signInHarness({ pageMode = 'web', loaded = ['JupyterLab'] } = {}) {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const part = (from, to) => src.slice(src.indexOf(from), src.indexOf(to));
  const h = { renews: 0, reloads: 0, opened: [], toasts: [], action: null, asked: [], polled: [], loaded, note: new Map(), shown: false, hidden: false };
  const timers = [], on = {}, nodes = {};
  const box = { textContent: '', classList: { contains: () => h.shown, remove: () => { h.shown = false; } } };
  const context = {
    pageMode, live: null,
    cdashBackoff: globalThis.cdashBackoff,
    cdashSites: { loaded: () => h.loaded.map((name, i) => ({ port: 8888 + i, name })), renew: () => { h.renews++; return new Promise(() => {}); } },  // never done: api must not wait for it
    fetch: () => new Promise(give => h.asked.push(status => give({ ok: status < 400, status, json: async () => (status < 400 ? {} : { error: 'unauthorized' }) }))),
    sessionStorage: { getItem: k => h.note.get(k) ?? null, setItem: (k, v) => h.note.set(k, v) },
    location: { reload: () => h.reloads++ },
    window: { open: (...args) => h.opened.push(args) },
    toast: (msg, action) => { h.toasts.push(msg); h.action = action; h.shown = true; box.textContent = action ? `${msg} ${action.label}` : msg; },
    $: sel => (sel === '#toast' ? box : (nodes[sel] ??= { addEventListener: (type, fn) => { nodes[sel][type] = fn; } })),
    term: null, browserView: null,
    document: { get hidden() { return h.hidden; }, addEventListener: (type, fn) => { on[type] = fn; } },
    addEventListener: (type, fn) => { on[type] = fn; },
    setTimeout: f => timers.push(f),
    poll: () => h.polled.push(context.api('/api/sessions').catch(() => {})),
  };
  runInNewContext([
    part('/* Through the relay, a 401', 'let listed ='),
    part("document.addEventListener('visibilitychange', () => {\n  if (!document.hidden)", '/* ---------- Agent setup'),
    ...['term', 'browser'].map(of => src.match(new RegExp(`^\\$\\('#${of}-reconnect'\\)\\.addEventListener.*$`, 'm'))[0]),
    'this.api = api;',
  ].join(';\n'), context);
  const flush = async () => { await new Promise(setImmediate); timers.splice(0).forEach(f => f()); };
  // Sends a request, and gives what answers it. Its error is toasted, as most callers do.
  h.ask = (path = '/api/sessions', say = true) => {
    const done = context.api(path).then(() => 'ok', e => { if (say) context.toast(e.message); return e.message; });
    const give = h.asked.at(-1);
    return async status => { give(status); const got = await done; await flush(); return got; };
  };
  h.probe = () => h.ask('/api/hostinfo', false);  // as a chat whose socket was refused asks
  h.answer = async status => { h.asked.at(-1)(status); await flush(); };  // the last one sent, such as a poll's
  h.fire = async type => { on[type]?.(); await flush(); };
  h.tap = async sel => { nodes[sel].click(); await flush(); };
  return h;
}
const SIGNED_OUT = "You're signed out. Reloading loses unsaved work in ";

test('a 401 with no site loaded reloads once, as before', async () => {
  const h = signInHarness({ loaded: [] });
  await h.ask()(401);
  await h.ask()(401);
  assert.deepEqual([h.reloads, h.note.size, h.toasts], [1, 1, ['unauthorized', 'unauthorized']], 'a reload under way is not asked for again');
});

test('a 401 with a site loaded keeps the page, and says so over the caller’s own words', async () => {
  const h = signInHarness();
  await h.ask()(401);
  assert.deepEqual([h.reloads, h.note.size, h.toasts.at(-1), h.action.label], [0, 0, `${SIGNED_OUT}JupyterLab.`, 'Sign in again']);
  h.action.run();
  assert.deepEqual([h.opened, h.reloads], [[['/']], 0]);
  const remote = signInHarness({ pageMode: 'remote' });
  await remote.ask()(401);
  remote.action.run();
  assert.deepEqual([remote.opened, remote.reloads], [[], 1]);
});

test('it names every loaded site', async () => {
  for (const [loaded, names] of [[['JupyterLab', 'My shop'], 'JupyterLab and My shop'], [['A', 'B', 'C'], 'A, B and C']]) {
    const h = signInHarness({ loaded });
    await h.ask()(401);
    assert.equal(h.toasts.at(-1), `${SIGNED_OUT}${names}.`);
  }
});

test('a 401 while it already says so leaves the toast and its button under the pointer', async () => {
  const h = signInHarness();
  await h.ask()(401);
  h.toasts.length = 0;
  await h.fire('focus');  // a tap on the button, from inside a site, focuses the window first
  await h.answer(401);
  assert.deepEqual(h.toasts, []);
  h.shown = false;  // its 10 seconds are over
  await h.fire('focus');
  await h.answer(401);
  assert.deepEqual(h.toasts, [`${SIGNED_OUT}JupyterLab.`], 'and then it is said again');
});

test('once an answer succeeds again the toast no longer says signed out, and another one stays', async () => {
  const h = signInHarness();
  await h.ask()(401);
  await h.ask()(200);
  assert.equal(h.shown, false);
  await h.ask()(401);
  const other = h.ask();
  await h.fire('focus');
  await other(503);  // toasts its own words
  await h.answer(200);
  assert.deepEqual([h.shown, h.renews], [true, 2]);
});

test('when the last site is closed while signed out, the next 401 does as before', async () => {
  const h = signInHarness();
  await h.ask()(401);
  h.loaded = [];
  await h.ask()(401);
  assert.equal(h.reloads, 1);
});

test('the first answer that succeeds after such a 401 renews the sites, once', async () => {
  const h = signInHarness();
  const early = h.ask(), one = h.ask(), two = h.ask();
  await one(401);
  await early(200);
  assert.equal(h.renews, 0, 'sent before the 401: it says nothing about now');
  await two(401);
  await h.ask()(500);
  assert.equal(h.renews, 0);
  await h.ask()(200);
  await h.ask()(200);
  assert.equal(h.renews, 1);
});

test('a page shown again renews after its next answer, which never waits for it', async () => {
  const h = signInHarness();
  await h.ask()(200);
  assert.equal(h.renews, 0);
  const early = h.ask();
  h.hidden = true; await h.fire('visibilitychange');
  h.hidden = false; await h.fire('visibilitychange');
  await early(200);
  assert.equal(h.renews, 0, 'sent before the page was shown');
  await h.answer(200);
  await h.ask()(200);
  assert.deepEqual([h.polled.length, h.renews], [1, 1]);
});

test('while signed out a focused window asks again, and only then', async () => {
  const h = signInHarness();
  await h.fire('focus');
  h.hidden = false; await h.fire('visibilitychange');  // shown again is not signed out
  await h.fire('focus');
  assert.equal(h.polled.length, 1);
  await h.answer(401);
  await h.fire('focus');
  assert.equal(h.polled.length, 2);
  h.hidden = false; await h.fire('visibilitychange');  // and stays signed out over being shown
  await h.fire('focus');
  assert.equal(h.polled.length, 4);
  await h.answer(200);
  await h.fire('focus');
  assert.deepEqual([h.polled.length, h.renews], [4, 1]);
});

test('while signed out a refused socket’s question says nothing more, and a poll or a tap says it again', async () => {
  const h = signInHarness();
  await h.probe()(401);
  assert.deepEqual(h.toasts, [`${SIGNED_OUT}JupyterLab.`], 'whoever finds it says it');
  h.shown = false;  // its 10 seconds are over
  h.toasts.length = 0;
  await h.probe()(401);
  await h.probe()(401);
  assert.deepEqual([h.toasts, h.shown], [[], false]);
  await h.ask()(401);
  assert.equal(h.toasts.at(-1), `${SIGNED_OUT}JupyterLab.`);
});

test('the socket’s question that succeeds renews the sites, and the next sign-out is said', async () => {
  const h = signInHarness();
  await h.probe()(401);
  await h.probe()(401);
  await h.probe()(200);
  assert.equal(h.renews, 1, 'nothing else may have asked');
  h.toasts.length = 0;
  await h.probe()(401);
  assert.deepEqual(h.toasts, [`${SIGNED_OUT}JupyterLab.`]);
});

test('a sign-out found while hidden is said again once the page is shown', async () => {
  const h = signInHarness();
  h.hidden = true; await h.fire('visibilitychange');
  await h.probe()(401);
  h.shown = false; h.toasts.length = 0;
  h.hidden = false; await h.fire('visibilitychange');
  await h.answer(401);  // its poll
  assert.deepEqual(h.toasts, [`${SIGNED_OUT}JupyterLab.`]);
});

test('with the last site closed while signed out, a socket’s question reloads as before', async () => {
  const h = signInHarness();
  await h.probe()(401);
  h.loaded = [];
  await h.probe()(401);
  assert.equal(h.reloads, 1);
});

test('a 401 to a request sent before the last renewal is not believed, but asked again, and that answer counts', async () => {
  for (const [status, said] of [[200, []], [401, [`${SIGNED_OUT}JupyterLab.`]]]) {
    const h = signInHarness();
    const late = h.ask('/api/sessions', false);
    await h.ask()(401);
    await h.ask()(200);
    h.toasts.length = 0;
    await late(401);
    assert.deepEqual([h.toasts, h.reloads, h.polled.length], [[], 0, 1], 'the poll asks, so it is not left halted');
    await h.answer(status);
    assert.deepEqual(h.toasts, said, String(status));
  }
});

test('once said, the next 401 says it again after the page is shown, a focus or a tap on either Reconnect', async () => {
  for (const [what, again] of [
    ['shown', h => h.fire('visibilitychange')],
    ['focus', h => h.fire('focus')],
    ['the Terminal’s Reconnect', h => h.tap('#term-reconnect')],
    ['the browser view’s Reconnect', h => h.tap('#browser-reconnect')],
  ]) {
    const h = signInHarness();
    const redial = async () => { h.shown = false; h.toasts.length = 0; await h.probe()(401); return h.toasts; };
    await h.probe()(401);
    assert.deepEqual(await redial(), [], `${what}: a redial by itself says nothing new`);
    await again(h);
    assert.deepEqual(await redial(), [`${SIGNED_OUT}JupyterLab.`], what);
    assert.deepEqual(await redial(), [], `${what}: once`);
  }
});
