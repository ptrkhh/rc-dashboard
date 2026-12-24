// A WebView with DOM storage disabled throws on *reading* window.localStorage,
// not just on get/set. One unguarded touch at the top of app.js took the whole
// file down and shipped a dead shell stuck on "Connecting…", twice. The rule
// that prevents it: nothing reaches localStorage except the `store` wrapper.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
await import('../public/home/sessions.js');
const { cdashSessions } = globalThis;

function statsRenderer() {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const statTile = src.slice(src.indexOf('function statTile('), src.indexOf('function runningCard('));
  const render = src.slice(src.indexOf('function render(d) {'), src.indexOf("document.body.addEventListener('click'", src.indexOf('function render(d) {')));
  const nodes = {};
  const context = {
    $: id => nodes[id] ||= {},
    document: { activeElement: null, querySelectorAll: () => [] },
    esc: s => s, fmtKb: String, fmtReset: String,
    runningCard: () => '', resumableCard: () => '',
    resLimit: 20, query: '', lastRes: [], lastPinned: [],
    markChatCards: () => {}, retitleOverlays: () => {}, paintRemoteControl: () => {}, remoteControl: true,
  };
  runInNewContext(`${statTile}\n${render}; this.render = render;`, context);
  return stats => {
    context.render({ running: [], resumable: [], stats: { cpuPct: 1, ramUsedKb: 1, ramTotalKb: 2, disks: [], ...stats } });
    return nodes['#stats'].innerHTML;
  };
}

test('battery tile shows percentage, meter and connection only with both readings', () => {
  const render = statsRenderer();
  const show = battery => render({ battery });
  for (const battery of [undefined, null, {}, { pct: 50 }, { pct: null, plugged: true }, { pct: -1, plugged: false }, { pct: 101, plugged: true }])
    assert.ok(!show(battery).includes('Battery'));
  assert.match(show({ pct: 100, plugged: true }), /Battery.*100.*Plugged in/);
  assert.match(show({ pct: 0, plugged: false }), /Battery.*0.*Unplugged/);
  for (const pct of [0, 50, 100]) {
    const tile = show({ pct, plugged: false }).split('Battery')[1];
    assert.match(tile, new RegExp(`class="meter-fill [^"]*" style="width:${pct}%"`));
  }
  assert.ok(!show(undefined).includes('Battery'), 'tile disappears if a later poll loses readings');
});

test('CPU tile is hidden when the server cannot read a load average', () => {
  const render = statsRenderer();
  assert.match(render({ cpuPct: 0 }), /CPU/);
  assert.ok(!render({ cpuPct: null }).includes('CPU'));
});

test('hardware and usage tiles stay in separate rows as optional readings disappear', () => {
  const show = statsRenderer();
  const stats = {
    disks: [{ mount: '/', freeKb: 50, totalKb: 100 }, { mount: '/data', freeKb: 25, totalKb: 100 }],
    battery: { pct: 50, plugged: true },
    claudeUsage: [{ short: '5h', long: 'Five hours', pct: 25 }],
    codexUsage: [{ short: 'Codex 5h', long: 'Codex five hours', pct: 75 }],
  };
  const rows = html => html.split('<div class="stats-row">').slice(1);
  const both = rows(show(stats));
  assert.equal(both.length, 2);
  assert.match(both[0], /CPU.*RAM.*\/.*\/data.*Battery/);
  assert.doesNotMatch(both[0], /Claude|Codex/);
  assert.match(both[1], /Claude 5h.*Codex 5h/);
  const claudeOnly = rows(show({ ...stats, battery: null, codexUsage: [] }));
  assert.equal(claudeOnly.length, 2);
  assert.doesNotMatch(claudeOnly[0], /Battery/);
  assert.match(claudeOnly[1], /Claude 5h/);
  assert.doesNotMatch(claudeOnly[1], /Codex/);
  assert.equal(rows(show({})).length, 1, 'no empty usage row');
});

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

test('legacy Codex sessions do not offer unsupported terminal controls', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = app.slice(app.indexOf('const holdCopy ='), app.indexOf('let lastRes ='));
  const context = { esc: s => String(s || ''), ICONS: {}, gitBadge: () => '', fmtUp: () => '', armedKill: null, armedDelete: null, armedPurge: null };
  runInNewContext(`${code}; this.card = runningCard;`, context);
  const session = { name: 'cdash-test', dir: '/tmp/project', provider: 'codex' };
  assert.doesNotMatch(context.card(session), /data-term=/);
  assert.match(context.card(session), /Terminal.*new or resumed sessions/);
  assert.match(context.card({ ...session, nativeTerminal: true }), /data-term=/);
  for (const rcUnavailable of [undefined, false]) {
    const card = context.card({ ...session, nativeTerminal: true, rcUnavailable });
    assert.match(card, /Waiting for link/);
    assert.doesNotMatch(card, /Claude link unavailable/);
  }
  const failed = { ...session, nativeTerminal: true, rcUnavailable: true };
  assert.match(context.card(failed), /Claude link unavailable/);
  assert.doesNotMatch(context.card(failed), /Waiting for link/);
  assert.match(context.card({ ...failed, rcLink: 'https://claude.ai/code/session_test' }), /Open in Claude/);
  assert.match(context.card({ ...session, provider: undefined }), /data-term=/);
  assert.doesNotMatch(context.card({ ...session, nativeTerminal: true, external: true }), /data-term=/);
});

test('a card\'s title holds the session ID for copying once one exists', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = app.slice(app.indexOf('const holdCopy ='), app.indexOf('let lastRes ='));
  const context = { esc: s => String(s || ''), ICONS: {}, gitBadge: () => '', fmtUp: () => '', armedKill: null, armedDelete: null, armedPurge: null };
  runInNewContext(`${code}; this.card = runningCard;`, context);
  const session = { name: 'cdash-test', dir: '/tmp/project' };
  assert.doesNotMatch(context.card(session), /data-copy=/, 'no sid yet, nothing to hold');
  assert.match(context.card({ ...session, sid: '3c7254a1-54ff' }), /data-copy="3c7254a1-54ff"/);
  assert.match(context.card({ ...session, sid: 'ext', external: true }), /data-copy="ext"/);
});

test('copy reports success and shows the ID when the clipboard APIs fail', async () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = app.slice(app.indexOf('async function copyText('), app.indexOf('function toast('));
  const run = async (write, exec, args = ['sid-123']) => {
    let toastMsg;
    const field = { style: {}, select() {}, remove() {} };
    const context = {
      navigator: { clipboard: { writeText: write } },
      document: { createElement: () => field, body: { append() {} }, execCommand: () => exec },
      toast: msg => { toastMsg = msg; },
    };
    runInNewContext(`${code}; this.copy = copyText;`, context);
    await context.copy(...args);
    return toastMsg;
  };
  assert.equal(await run(async () => {}, false), 'Session ID copied');
  assert.equal(await run(async () => { throw Error('denied'); }, true), 'Session ID copied');
  assert.equal(await run(async () => { throw Error('denied'); }, false), 'Session ID: sid-123');
  assert.equal(await run(async () => {}, false, ['x', 'Text']), 'Text copied');
  assert.equal(await run(async () => { throw Error('denied'); }, false, ['x', 'Text']), 'Text: x');
});

test('chat gets the store, copy, api and limits', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const open = app.slice(app.indexOf('function openChat('), app.indexOf('function closeChat('));
  for (const s of ['store,', 'copy:', 'api,', 'limits:']) assert.ok(open.includes(s), s);
});

test('external sessions without a link explain how to enable Remote Control instead of waiting forever', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = app.slice(app.indexOf('const holdCopy ='), app.indexOf('let lastRes ='));
  const context = {
    esc: s => String(s || ''), ICONS: { spinner: '<svg class="spinner"></svg>' },
    gitBadge: () => '', fmtUp: () => '', armedKill: null, armedDelete: null, armedPurge: null,
  };
  runInNewContext(`${code}; this.card = runningCard;`, context);
  const session = { name: 'external-test', dir: '/tmp/project', external: true, rcLink: null };
  for (const uptimeSec of [0, 180, 8940]) {
    const card = context.card({ ...session, uptimeSec });
    assert.match(card, /\/remote-control/);
    assert.match(card, /original terminal/);
    assert.doesNotMatch(card, /Waiting for link|class="spinner"|data-term=|data-kill=/);
  }
  const linked = context.card({ ...session, rcLink: 'https://claude.ai/code/session_external' });
  assert.match(linked, /href="https:\/\/claude.ai\/code\/session_external"[^>]*>.*Open in Claude/);
  assert.doesNotMatch(linked, /\/remote-control|Waiting for link/);
  assert.match(context.card({ ...session, external: false }), /Waiting for link/);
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
    ['server-switch', 'agent-update', 'rc-toggle', 'codec-toggle', 'remote-toggle', 'notify-toggle', 'theme-toggle'],
    'the seven rows keep the header buttons\' ids and order');
});

test('the ⋯ menu grows to fit its rows instead of scrolling them', () => {
  // .cb-menu caps its dropdowns at 264px with overflow-y: auto; seven rows plus
  // padding and border overflow that, clipping Theme behind a scrollbar.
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

test('resumable summary uses escaped, keyboard-expandable peek and retains prompt fallback', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const card = src.slice(src.indexOf('function resumableCard('), src.indexOf('function renderResumable('));
  const context = {
    esc: s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;'),
    fmtTs: () => '', gitBadge: () => '', pickHtml: () => '', effortLabel: String,
    ICONS: { refresh: '', trash: '', pin: '', pencil: '' }, armedDelete: null, armedPurge: null, holdCopy: sid => ` data-copy="${sid}"`,
  };
  runInNewContext(`${card}; this.card = resumableCard;`, context);
  const session = { sid: 'one', title: 'Title', prompts: ['Earlier prompt'] };
  const fallback = context.card(session);
  assert.match(fallback, /Earlier prompt/);
  assert.doesNotMatch(fallback, /<details/);
  const summary = context.card({ ...session, summary: '<script>alert("x")</script>' });
  assert.match(summary, /<details class="peek summary" data-summary="one"><summary class="peek-text">/);
  assert.match(summary, /&lt;script&gt;/);
  assert.doesNotMatch(summary, /<script>|Earlier prompt|class="desc"|Title/);
  const empty = context.card({ sid: 'empty', prompts: [] });
  assert.match(empty, /No conversation preview available/);
  assert.doesNotMatch(empty, /undefined|class="desc"/);
  const codex = context.card({ sid: 'codex', prompts: ['<img src=x onerror=alert(1)>', 'Add tests'] });
  assert.match(codex, /&lt;img src=x onerror=alert\(1\)&gt; · Add tests/);
  assert.doesNotMatch(codex, /<img/);
  assert.match(summary, /data-resume="one"/);
  assert.match(summary, /data-copy="one"/);
});

test('polling preserves expanded summaries and keyboard focus by session ID', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const render = src.slice(src.indexOf('function renderResumable('), src.indexOf('function render(d) {'));
  const before = [{ dataset: { summary: 'one' } }];
  let focused = false, replaced = false;
  const after = ['one', 'two'].map(sid => ({
    dataset: { summary: sid }, open: false,
    querySelector: () => ({ focus: options => { focused = options.preventScroll; } }),
  }));
  const container = {
    querySelectorAll: () => replaced ? after : before,
    set innerHTML(_) { replaced = true; },
  };
  const context = {
    $: id => id === '#pinned' ? { querySelectorAll: () => [] } : container,
    lastRes: [{ sid: 'one' }, { sid: 'two' }], lastPinned: [], resLimit: 20, searching: false,
    resumableCard: () => '', document: { activeElement: { closest: () => before[0] } },
  };
  runInNewContext(`${render}; renderResumable();`, context);
  assert.equal(after[0].open, true);
  assert.equal(after[1].open, false);
  assert.equal(focused, true);
});

function openCodePicker() {
  const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('function pickState('), source.indexOf('function resumableCard('));
  const context = {
    MODELS: [{ value: 'sonnet', label: 'Claude Sonnet' }], EFFORTS: ['low', 'medium', 'high'],
    modelChoices: [{ value: 'codex:gpt', label: 'Codex GPT', efforts: ['high'] }],
    modelCatalogs: new Map(), picks: {}, esc: value => String(value ?? ''), effortLabel: String, cdashSessions,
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
  assert.equal(h.payload(session).variant, undefined, 'unchanged resume preserves the native variant');
  h.picks.ses_saved = { variant: 'fast' };
  assert.equal(h.payload(session).variant, 'fast');
  assert.equal('effort' in h.payload(session), false);
  h.picks.ses_saved.variant = '';
  assert.equal(h.payload(session).variant, '', 'the default is an explicit selection');
  const claude = { sid: 'uuid', modelId: 'sonnet', effort: 'high' };
  assert.equal(h.payload(claude).effort, 'high');
  assert.equal('variant' in h.payload(claude), false);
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
    TERMINAL: { value: 'terminal', label: 'Terminal' }, MODELS: [{ value: 'sonnet', label: 'Claude' }, { value: 'opus', label: 'Claude Opus' }], EFFORTS: ['medium'], effortLabel: String, gen: 1,
    $: selector => selector === '#dir' ? dir : {},
    buildDropdown: (_el, _label, _items, initial) => ({ value: initial, setItems() {}, setLabel() {} }),
    api: path => { calls.push(path); return new Promise((resolve, reject) => pending.push({ resolve, reject })); },
    toast() {}, renderResumable() {},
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
    TERMINAL: { value: 'terminal', label: 'Terminal' }, EFFORTS: ['high'], effortLabel: String, effortModel: 'sonnet', $: () => control };
  runInNewContext(`${code}; updateEfforts();`, context);
  assert.equal(captured[0].label, 'Variant');
  assert.equal(captured[1].reset, true, 'an old effort must not silently become an OpenCode variant');
  assert.equal(captured[1].items[0].value, '');
  assert.equal(control.hidden, false);
  modelDD.value = 'terminal';
  runInNewContext('updateEfforts();', context);
  assert.equal(control.hidden, true, 'a bare terminal takes no effort');
});


test('opening an OpenCode card loads that card project', async () => {
  const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('function ddOpen('), source.indexOf('function ddPick('));
  const calls = [], menu = { hidden: true, querySelector: () => null }, trigger = { setAttribute() {} };
  const dd = { dataset: { sid: 'ses_saved', pick: 'model' }, isConnected: true };
  const context = { lastRes: [{ sid: 'ses_saved', modelId: 'opencode:fixture/model', dir: '/saved' }], gen: 1,
    refreshModels: async (...args) => calls.push(args), ddMenu: () => menu, ddTrigger: () => trigger,
    ddActive() {}, closeOtherMenus() {}, document: { querySelectorAll: () => [] }, pickState: () => ({ models: [], model: '' }), optionsHtml: () => '' };
  runInNewContext(`${code}; this.open = ddOpen;`, context);
  context.open(dd);
  await Promise.resolve();
  assert.deepEqual(calls[0], [1, '/saved']);
  assert.equal(menu.hidden, false);
});

test('the ⋯ menu closes only on outside clicks, and Escape returns focus', () => {
  const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf("const more = $('#more')"), source.indexOf('// The search box'));
  const els = {};
  const el = id => els[id] ||= {
    hidden: true, attrs: {}, focused: 0,
    setAttribute(k, v) { this.attrs[k] = v; },
    contains(n) { return n === this; },
    focus() { this.focused++; },
    addEventListener(type, fn) { if (type === 'click') this.onClick = fn; },
  };
  const handlers = {};
  const context = { $: el, document: { addEventListener: (type, fn) => (handlers[type] ||= []).push(fn) }, closeOtherMenus() {} };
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

  // A row that opens a dialog hides the menu, so focus must already be on ⋯ for showModal() to return to it.
  more.onclick();
  el('#server-switch').onClick();
  assert.equal(menu.hidden, true, 'a dialog row closes the menu');
  assert.equal(more.focused, 2, 'and puts focus on ⋯');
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
    TERMINAL: { value: 'terminal', label: 'Terminal' }, MODELS: [{ value: 'sonnet', label: 'Claude' }], EFFORTS: ['medium'], effortLabel: String, gen: 1,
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
    TERMINAL: { value: 'terminal', label: 'Terminal' }, EFFORTS: ['high'], effortLabel: String, effortModel: 'sonnet', $: () => ({}) };
  runInNewContext(`${code}; updateEfforts();`, context);
  assert.equal(reset, false);
});

test('inactive cards offer pin and unpin without changing Resume', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const card = src.slice(src.indexOf('function resumableCard('), src.indexOf('function renderResumable('));
  const context = { esc: String, fmtTs: () => '', gitBadge: () => '', armedDelete: null, armedPurge: null, pickHtml: () => '', ICONS: {}, holdCopy: () => '' };
  runInNewContext(`${card}; this.card = resumableCard;`, context);
  const s = { sid: 'one', prompts: [] };
  assert.match(context.card(s), /data-pin="one"[^>]*aria-pressed="false"[^>]*>.*Pin/s);
  assert.match(context.card(s, true), /data-pin="one"[^>]*aria-pressed="true"[^>]*>.*Unpin/s);
  assert.match(context.card(s, true), /data-resume="one"/);
});

test('pinned summaries retain expansion and keyboard focus during polling', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const render = src.slice(src.indexOf('function renderResumable('), src.indexOf('function render(d) {'));
  let replaced = false, focused = false;
  const detail = { dataset: { summary: 'pinned' }, open: false,
    querySelector: () => ({ focus: () => { focused = true; } }) };
  const pinned = { querySelectorAll: () => replaced ? [detail] : [{ dataset: { summary: 'pinned' } }],
    set innerHTML(value) { this.html = value; replaced = true; } };
  const resumable = { querySelectorAll: () => [] };
  const context = {
    $: id => id === '#pinned' ? pinned : resumable,
    lastPinned: [{ sid: 'pinned' }], lastRes: [{ sid: 'history' }], resLimit: 1, searching: false,
    resumableCard: (s, pin) => `${s.sid}:${pin}`,
    document: { activeElement: { closest: () => detail } },
  };
  runInNewContext(`${render}; renderResumable();`, context);
  assert.equal(detail.open, true);
  assert.equal(focused, true);
  assert.match(pinned.html, /pinned:true/);
  assert.doesNotMatch(pinned.html, /data-more|history/);
  assert.match(resumable.innerHTML, /history:false.*data-more/);
});

test('a newly running conversation leaves inactive sections without disturbing another picker', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = src.slice(src.indexOf('function render(d) {'), src.indexOf("document.body.addEventListener('click'", src.indexOf('function render(d) {')));
  let painted = false;
  const nodes = {};
  const context = {
    $: id => nodes[id] ||= {},
    document: { activeElement: { closest: () => ({ dataset: { sid: 'two' } }) },
      querySelectorAll: () => [{ dataset: { resume: 'one' }, closest: () => card }] },
    lastPinned: [{ sid: 'one' }], lastRes: [], query: '',
    esc: String, fmtKb: String, runningCard: () => '',
    statTile: () => '', renderResumable: () => { painted = true; },
    markChatCards: () => {}, retitleOverlays: () => {}, paintRemoteControl: () => {}, remoteControl: true,
  };
  let removed = false;
  const card = { parentElement: { id: 'pinned', querySelector: () => null }, remove: () => { removed = true; } };
  runInNewContext(`${code}; this.render = render;`, context);
  context.render({ running: [{ sid: 'one' }], pinned: [], resumable: [],
    stats: { cpuPct: 1, ramUsedKb: 1, ramTotalKb: 2, disks: [] } });
  assert.equal(removed, true, 'a stale pinned card must not remain beside its running card');
  assert.equal(painted, false, 'the unrelated open picker keeps its DOM and focus');
});

test('summary expansion follows a conversation when it moves between inactive sections', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const render = src.slice(src.indexOf('function renderResumable('), src.indexOf('function render(d) {'));
  for (const destination of ['#pinned', '#resumable']) {
    const detail = { dataset: { summary: 'one' }, open: false };
    const nodes = Object.fromEntries(['#pinned', '#resumable'].map(id => {
      let replaced = false;
      return [id, { querySelectorAll: () => replaced ? (id === destination ? [detail] : [])
        : (id !== destination ? [{ dataset: { summary: 'one' } }] : []),
        set innerHTML(_) { replaced = true; } }];
    }));
    runInNewContext(`${render}; renderResumable();`, {
      $: id => nodes[id], document: { activeElement: null },
      lastPinned: destination === '#pinned' ? [{ sid: 'one' }] : [],
      lastRes: destination === '#resumable' ? [{ sid: 'one' }] : [],
      resLimit: 20, searching: false, resumableCard: () => '',
    });
    assert.equal(detail.open, true, `summary stays expanded after moving to ${destination}`);
  }
});

test('pin keeps keyboard focus unless the user focuses something else while saving', async () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const start = src.indexOf("document.body.addEventListener('click'");
  const handler = src.slice(start, src.indexOf('// Resume-card dropdowns:', start));
  for (const moveFocus of [false, true]) {
    const body = {};
    const other = {};
    const document = { body, activeElement: null };
    const el = {
      dataset: { pin: 'one' }, getAttribute: () => 'false', setAttribute() {}, lastElementChild: {},
      set disabled(value) { if (value && document.activeElement === el) document.activeElement = body; },
      focus: () => { document.activeElement = el; },
    };
    document.activeElement = el;
    let click, polledFocus;
    body.addEventListener = (_, callback) => { click = callback; };
    runInNewContext(handler, { document,
      api: async (path, request) => {
        assert.equal(path, '/api/pin');
        assert.equal(request.sid, 'one');
        assert.equal(request.pinned, true);
        if (moveFocus) document.activeElement = other;
      },
      poll: () => { polledFocus = document.activeElement; },
      toast: message => { assert.fail(message); },
    });
    await click({ target: { closest: selector => selector === '[data-term]' || selector === '[data-browser]' || selector === '[data-chat]' ? null : el } });
    assert.equal(polledFocus, moveFocus ? other : el);
  }});

test('only sessions with a live browser get the Browser button', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const card = src.slice(src.indexOf('function runningCard('), src.indexOf('\n}\n', src.indexOf('function runningCard(')) + 2);
  const context = { esc: s => s, effortLabel: s => s, gitBadge: () => '', holdCopy: () => '', fmtUp: () => '', armedKill: null, armedDelete: null, armedPurge: null, ICONS: new Proxy({}, { get: () => '' }) };
  runInNewContext(`${card}; this.runningCard = runningCard;`, context);
  const row = { name: 'cdash-a', dir: '/x/JOBS', working: false };
  assert.match(context.runningCard({ ...row, browser: true }), /data-browser="cdash-a"/);
  assert.doesNotMatch(context.runningCard(row), /data-browser/);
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
    cdashChat: { watchFocus: () => () => {}, focusNow: () => false },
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

test('chat scripts load before app.js and the chat markup exists', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const at = s => html.indexOf(s);
  for (const f of ['chat/highlight.js', 'chat/md.js', 'chat/store.js', 'chat/cards.js', 'chat/menu.js', 'chat/sheets.js', 'chat/attach.js', 'chat/view.js']) {
    assert.ok(at(`<script src="${f}"></script>`) > 0 && at(`<script src="${f}"></script>`) < at('<script src="app.js"></script>'), f);
  }
  for (const id of ['chat', 'chat-log', 'chat-cards', 'chat-held', 'chat-form', 'chat-input', 'chat-go', 'chat-banner', 'chat-jump', 'chat-sheet', 'chat-chip', 'chat-menu', 'chat-settings', 'notify-toggle', 'chat-attach', 'chat-file', 'chat-atts', 'chat-viewer', 'chat-viewer-img', 'chat-todo', 'chat-hint', 'chat-changes', 'chat-running', 'chat-discard', 'chat-settings-apply'])
    assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(/id="chat"[^>]*\shidden/.test(html), 'chat starts hidden');
  assert.ok(at('<script src="chat/attach.js"></script>') < at('<script src="chat/view.js"></script>'));
  assert.ok(/id="chat-running"[^>]*\shidden/.test(html), 'the running button starts hidden');
  assert.ok(at('id="chat-menu"') < at('id="chat-atts"') && at('id="chat-atts"') < at('id="chat-form"'), 'menu, then chips, then the form');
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

function runningCardWith(ICONS) {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = app.slice(app.indexOf('const holdCopy ='), app.indexOf('let lastRes ='));
  const context = { esc: s => String(s || ''), ICONS, gitBadge: () => '', fmtUp: () => '', armedKill: null, armedDelete: null, armedPurge: null };
  runInNewContext(`${code}; this.card = runningCard;`, context);
  return context.card;
}
test('cards offer Chat as the primary action where the agent says chat works', () => {
  const card = runningCardWith({});
  const base = { name: 'cdash-a', dir: '/p/proj', uptimeSec: 60, working: false, model: 'opus', sid: 's1', rcLink: 'https://claude.ai/code/x' };
  const withChat = card({ ...base, chat: true });
  assert.match(withChat, /<button class="action primary" type="button" data-chat="cdash-a" data-title="proj">/);
  assert.match(withChat, /<a class="action" href="https:\/\/claude\.ai\/code\/x"/, 'Open in Claude stays, no longer primary');
  assert.match(withChat, /data-term="cdash-a"/);
  const without = card({ ...base });
  assert.ok(!without.includes('data-chat='));
  assert.match(without, /<a class="action primary" href=/);
  assert.ok(!card({ ...base, chat: false, external: true }).includes('data-chat='));
});
test('a Claude card whose link never came says so instead of waiting', () => {
  const html = runningCardWith({ spinner: '' })({ name: 'cdash-a', dir: '/p/proj', uptimeSec: 90, working: false, model: 'opus', chat: true, rcUnavailable: true });
  assert.match(html, /Claude link unavailable/);
  assert.ok(!html.includes('Waiting for link'));
});
test('running cards put Chat and Open in Claude on one row and the session tools on the next', () => {
  const card = runningCardWith({});
  const rows = html => [...html.matchAll(/<div class="actions-row">(.*?)<\/div>/gs)].map(m => m[1]);
  const full = rows(card({ name: 'cdash-a', dir: '/p/proj', sid: 's1', chat: true, rcLink: 'https://claude.ai/code/x' }));
  assert.equal(full.length, 2);
  assert.match(full[0], /data-chat="cdash-a".*Open in Claude/s);
  assert.ok(!/data-term=|data-copy=|data-kill=/.test(full[0]));
  assert.ok(/data-term=/.test(full[1]) && /data-kill=/.test(full[1]));
  assert.ok(!/data-copy=|data-rename=/.test(full[1]), 'the ID and the rename sit on the title, not in the actions');
  assert.equal(rows(card({ name: 'cdash-t', dir: '/p', provider: 'terminal' })).length, 1, 'a bare terminal has no empty row');
});
test('with Remote Control off a running card is one row without its Claude link or link statuses', () => {
  const card = runningCardWith({ spinner: '' });
  const rows = html => [...html.matchAll(/<div class="actions-row">(.*?)<\/div>/gs)].map(m => m[1]);
  const base = { name: 'cdash-a', dir: '/p/proj', sid: 's1', chat: true, browser: true };
  for (const r of [{ ...base, rcLink: 'https://claude.ai/code/x' }, base, { ...base, rcUnavailable: true }, { ...base, chat: false, external: true }]) {
    const html = card(r, false);
    assert.match(html, /class="actions actions-stack actions-one"/);
    assert.equal(rows(html).length, 1);
    assert.ok(!/Open in Claude|claude\.ai|Waiting for link|Claude link unavailable|No Claude link/.test(html), html);
  }
  assert.match(rows(card({ ...base, rcLink: 'https://claude.ai/code/x' }, false))[0], /data-chat=.*data-term=.*data-browser=.*data-kill=/s);
  const legacy = card({ name: 'cdash-c', dir: '/p', sid: 's2', provider: 'codex', rcLink: 'https://claude.ai/code/y' }, false);
  assert.match(legacy, /Open in Claude/, 'a Codex bridge from before native terminals is only reachable through claude.ai');
  assert.ok(!legacy.includes('actions-one'));
});
test('the Remote Control switch shows the agent\'s setting and asks the agent to flip it', async () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = src.slice(src.indexOf('let remoteControl = true;'), src.indexOf('/* ---------- Notifications'));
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

test('older history is asked for while the list cannot scroll, and Send again keeps its row offline', async () => {
  globalThis.document = undefined;
  await import('../public/chat/store.js');
  await import('../public/chat/view.js');
  const { needPage, resend, httpBase } = globalThis.cdashChat;
  assert.equal(httpBase('wss://h.example:8443/api/chat?name=a'), 'https://h.example:8443', 'thumbnails come from the agent the socket reached');
  assert.equal(httpBase('ws://127.0.0.1:41234/api/chat?name=a'), 'http://127.0.0.1:41234');
  assert.equal(httpBase('wss://h/prefix/api/chat?name=a&after=3'), 'https://h/prefix', "a profile's path prefix stays");
  assert.equal(needPage(true, false, 0, 500, 600), true, 'a first screen that does not scroll still pages');
  assert.equal(needPage(true, false, 10, 3000, 600), true, 'scrolled to the top');
  assert.equal(needPage(true, false, 900, 3000, 600), false);
  assert.equal(needPage(false, false, 0, 500, 600), false, 'nothing older');
  assert.equal(needPage(true, true, 0, 500, 600), false, 'one page at a time');
  const s = { mine: [{ cid: 'c1', text: 'hi', status: 'unconfirmed', seq: null }] };
  assert.equal(resend(s, 'c1', () => false), false);
  assert.deepEqual(s.mine.map(m => m.cid), ['c1'], 'offline: the row and its text stay');
  assert.equal(resend(s, 'c1', text => text === 'hi'), true);
  assert.deepEqual(s.mine, []);
  const files = [{ id: '0123456789abcdef', name: 'a.png', kind: 'image', size: 8, mime: 'image/png' }];
  const t = { mine: [{ cid: 'c2', text: '', status: 'unconfirmed', seq: null, files }] };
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
    openChat: (s, p) => opened.push([s, p]), toast: m => toasts.push(m), ...extra };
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
const plain = o => JSON.parse(JSON.stringify(o)); // objects from the vm context have another prototype
test('a tapped notification opens its chat, or says the session has ended', () => {
  const c = notifyHelpers({ lastRunning: [{ name: 'cdash-a', chat: true }] });
  assert.deepEqual(plain(c.chatFromQuery('?chat=cdash-a&title=proj')), { s: 'cdash-a', p: 'proj' });
  assert.deepEqual(plain(c.chatFromQuery('?chat=cdash-a&title=a%26b%23c%20d')), { s: 'cdash-a', p: 'a&b#c d' });
  assert.equal(c.chatFromQuery('?x=1'), null);
  c.noteOpen('cdash-a', 'proj');
  c.noteOpen('cdash-gone', 'old');
  assert.deepEqual(c.opened, [['cdash-a', 'proj']]);
  assert.deepEqual(c.toasts, ['That session has ended']);
});
test('a tap before the first session list waits for it', () => {
  const c = notifyHelpers({ listed: false, lastRunning: [{ name: 'cdash-a', chat: true }] });
  c.noteOpen('cdash-a', 'proj');
  assert.deepEqual(c.opened, []);
  assert.deepEqual(c.toasts, []);
  c.listed = true;
  c.flushOpen();
  c.flushOpen();
  assert.deepEqual(c.opened, [['cdash-a', 'proj']], 'opened once, after the list arrived');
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

test('overlay titles carry the session headline, not just its folder', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const card = src.slice(src.indexOf('function runningCard('), src.indexOf('\n}\n', src.indexOf('function runningCard(')) + 2);
  const context = { esc: s => s, effortLabel: s => s, gitBadge: () => '', holdCopy: () => '', fmtUp: () => '', armedKill: null, armedDelete: null, armedPurge: null, ICONS: new Proxy({}, { get: () => '' }) };
  runInNewContext(`${card}; this.runningCard = runningCard;`, context);
  const row = {
    name: 'cdash-a', dir: '/git/rc-dashboard', displayName: '[Codex] rc-dashboard · monkey',
    working: false, chat: true, nativeTerminal: true, browser: true,
  };
  const html = context.runningCard(row);
  for (const kind of ['chat', 'term', 'browser'])
    assert.match(html, new RegExp(`data-${kind}="cdash-a" data-title="\\[Codex\\] rc-dashboard · monkey"`));
  // The card splits the headline: the name is the title, the tool leads the facts under it.
  assert.match(html, /class="session-title">rc-dashboard · monkey</);
  assert.match(html, /class="session-meta">\s*<span class="chip">Codex<\/span>/);
  const bare = { ...row, displayName: undefined, chat: false, browser: false };
  assert.match(context.runningCard(bare), /data-term="cdash-a" data-title="rc-dashboard"/);
});

test('only the running card whose chat is open is marked active', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = src.slice(src.indexOf('function markChatCards('), src.indexOf('\n}\n', src.indexOf('function markChatCards(')) + 2);
  for (const open of ['a', null]) {
    const marks = {};
    const btn = chat => ({
      dataset: { chat },
      closest: () => ({ classList: { toggle: (cls, on) => { marks[chat] = [cls, on]; } } }),
    });
    runInNewContext(`${code}; markChatCards();`, {
      chatOpenName: open,
      document: { querySelectorAll: () => [btn('a'), btn('b')] },
    });
    assert.deepEqual(marks.a, ['chat-active', open === 'a']);
    assert.deepEqual(marks.b, ['chat-active', open === 'b']);
  }
});

test('cards with a session id offer Rename; terminals and sid-less panes do not', () => {
  const card = runningCardWith({});
  const base = { name: 'cdash-a', dir: '/p/proj', uptimeSec: 60, working: false };
  assert.match(card({ ...base, sid: 's1' }), /data-rename="s1"[^>]*aria-label="Rename session"/);
  assert.match(card({ ...base, sid: 's1', external: true }), /data-rename="s1"/);
  assert.doesNotMatch(card(base), /data-rename/);
  assert.doesNotMatch(card({ ...base, provider: 'terminal' }), /data-rename/);
  assert.match(card({ ...base, sid: 's1' }), /<span class="session-title"[^>]*>[^<]*<\/span><button[^>]*data-rename="s1"/, 'the pencil sits right after the title');
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const res = src.slice(src.indexOf('function resumableCard('), src.indexOf('function renderResumable('));
  const context = { esc: String, fmtTs: () => '', gitBadge: () => '', armedDelete: null, armedPurge: null, pickHtml: () => '', ICONS: {}, holdCopy: () => '' };
  runInNewContext(`${res}; this.card = resumableCard;`, context);
  assert.match(context.card({ sid: 'one', prompts: [] }, true), /data-rename="one"[^>]*aria-label="Rename session"/);
  assert.match(context.card({ sid: 'one', prompts: [] }, true), /<span class="session-title"[^>]*>[^<]*<\/span>\s*<button[^>]*data-rename="one"/, 'the pencil sits right after the title');
});

test('a rename targets the name store of the session\'s own tool', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = src.slice(src.indexOf('function renameTarget('), src.indexOf('\n}\n', src.indexOf('function renameTarget(')) + 2);
  const context = {
    cdashSessions,
    lastRunning: [{ sid: 'run-c', dir: '/r', displayName: 'Live' }, { sid: 'run-x', dir: '/r', provider: 'codex' }],
    lastPinned: [{ sid: 'pin-x', dir: '/p', modelId: 'codex', displayName: 'Pinned' }],
    lastRes: [{ sid: 'ses_o', dir: '/o' }, { sid: 'res-o', dir: '/o', modelId: 'opencode:a/b' }, { sid: 'res-x', dir: '/x', modelId: 'codex:gpt' }, { sid: 'res-c', dir: '/c', modelId: 'opus' }],
  };
  runInNewContext(`${code}; this.target = renameTarget;`, context);
  const t = sid => JSON.parse(JSON.stringify(context.target(sid)));
  assert.deepEqual(t('run-c'), { sid: 'run-c', tool: 'claude', dir: '/r', name: 'Live' });
  assert.equal(t('run-x').tool, 'codex');
  assert.deepEqual(t('pin-x'), { sid: 'pin-x', tool: 'codex', dir: '/p', name: 'Pinned' });
  assert.equal(t('ses_o').tool, 'opencode');
  assert.equal(t('res-o').tool, 'opencode');
  assert.equal(t('ses_gone').tool, 'opencode', 'no longer listed');
  assert.equal(t('res-x').tool, 'codex');
  assert.equal(t('res-c').tool, 'claude');
});

test('open overlays take a session\'s new name on the next poll', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = src.slice(src.indexOf('function retitleOverlays('), src.indexOf('\n}\n', src.indexOf('function retitleOverlays(')) + 2);
  const els = { '#term-title': { textContent: 'old' }, '#browser-title': { textContent: 'old' } };
  let chat = 'old';
  const context = {
    $: id => els[id], cdashChat: { retitle: t => { chat = t; } },
    lastRunning: [{ name: 'cdash-a', dir: '/p/proj', displayName: 'Renamed' }, { name: 'cdash-b', dir: '/p/bare' }],
    chatOpenName: 'cdash-a', term: { name: 'cdash-b' }, browserView: { name: 'cdash-a' },
  };
  runInNewContext(`${code}; retitleOverlays();`, context);
  assert.equal(chat, 'Renamed');
  assert.equal(els['#term-title'].textContent, 'bare', 'no custom name: the folder, as the card shows');
  assert.equal(els['#browser-title'].textContent, 'Browser · Renamed');
  chat = 'kept';
  runInNewContext(`${code}; retitleOverlays();`, { ...context, chatOpenName: 'gone', term: null, browserView: null });
  assert.equal(chat, 'kept', 'an ended session leaves the open overlay alone');
});

test('sizes and uptimes read in the largest sensible unit', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const context = {};
  runInNewContext(`${src.slice(src.indexOf('const fmtUp ='), src.indexOf('const fmtReset ='))}; this.fmtUp = fmtUp; this.fmtKb = fmtKb;`, context);
  const GB = 1048576;
  assert.deepEqual([0.4, 13.4, 32, 612, 3400].map(g => context.fmtKb(g * GB)), ['410 MB', '13.4 GB', '32 GB', '612 GB', '3.3 TB']);
  assert.deepEqual([3, 2580, 4380, 400000].map(context.fmtUp), ['3s', '43m', '1h 13m', '4d 15h']);
});

test('hover looks apply only while the input is not a finger', () => {
  // A touch screen counts a tap as a hover, and the tapped control kept its hover
  // look until the next tap somewhere else: a web page's tell inside the app. The
  // gate is the `touch` class on <html> (app.js), not a media query, so a touchscreen
  // laptop is covered too.
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const gate = ':where(html:not(.touch)) ';
  const loose = [];
  let from = 0, depth = 0;
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (ch === '{') {
      const prelude = css.slice(from, i).trim();
      // a comma that is not inside parentheses starts the next selector
      const bare = prelude.split(/,(?![^(]*\))/).map(s => s.trim()).filter(s => s.includes(':hover') && !s.startsWith(gate));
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
  const section = src.slice(src.indexOf('/* ---------- Native feel'), src.indexOf('// Switches and the pin tick'));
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

test('holding a title for half a second copies its session ID; a tap, a scroll or another button does not', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = src.slice(src.indexOf('let holdTimer;'), src.indexOf('// Registration lives here'));
  const on = {}, copied = [];
  let timer = null;
  const title = { dataset: { copy: 'sid-1' } };
  const target = hit => ({ closest: sel => (sel === '[data-copy]' && hit ? title : null) });
  runInNewContext(code, {
    document: { body: { addEventListener: (type, fn) => { on[type] = fn; } }, addEventListener: (type, fn) => { on[`doc:${type}`] = fn; } },
    setTimeout: (fn, ms) => (timer = { fn, ms }),
    clearTimeout: () => { timer = null; },
    copyText: id => copied.push(id),
  });
  on.pointerdown({ button: 0, target: target(true) });
  assert.equal(timer.ms, 500);
  assert.deepEqual(copied, [], 'nothing is copied before the hold is long enough');
  timer.fn();
  assert.deepEqual(copied, ['sid-1']);
  for (const end of ['doc:pointerup', 'doc:pointercancel']) {
    on.pointerdown({ button: 0, target: target(true) });
    on[end]();
    assert.equal(timer, null, `${end} cancels the hold`);
  }
  on.pointerdown({ button: 2, target: target(true) });
  assert.equal(timer, null, 'only the primary button holds');
  on.pointerdown({ button: 0, target: target(false) });
  assert.equal(timer, null, 'anything but a title does nothing');
  let prevented = 0;
  on.contextmenu({ target: target(true), preventDefault: () => prevented++ });
  on.contextmenu({ target: target(false), preventDefault: () => prevented++ });
  assert.equal(prevented, 1, 'the long-press menu is suppressed on titles only');
});

test('every card offers the hold-to-delete; once armed its trash button asks to confirm', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const card = src.slice(src.indexOf('function resumableCard('), src.indexOf('function renderResumable('));
  const context = { esc: String, fmtTs: () => '', gitBadge: () => '', pickHtml: () => '', ICONS: {}, armedDelete: null, armedPurge: null, holdCopy: () => '' };
  runInNewContext(`${card}; this.card = resumableCard;`, context);
  const trash = s => context.card(s).match(/<button[^>]*data-purge[^>]*>[^<]*/)[0];
  // Claude, Codex and OpenCode ids alike.
  for (const sid of ['2f8a1c94-3b7e-4d51-9a02-6c5f8e1b7d34', 'ses_abc']) assert.match(trash({ sid, prompts: [] }), /data-forever/);
  context.armedDelete = 's1';
  assert.match(trash({ sid: 's1', prompts: [] }), /class="action danger"[^>]*data-arm="1"[^>]*>Delete forever\?/);
  assert.doesNotMatch(trash({ sid: 's1', prompts: [] }), /data-forever/);
  assert.doesNotMatch(trash({ sid: 's3', prompts: [] }), /data-arm/, 'only the armed card changes');
  context.armedDelete = null; context.armedPurge = 's2';
  assert.match(trash({ sid: 's2', prompts: [] }), /class="action danger"[^>]*data-arm="1"[^>]*>Sure\?/);
  assert.doesNotMatch(trash({ sid: 's2', prompts: [] }), /data-forever/);
});

test('a tap on the trash asks Sure? and a second tap hides the card; once armed forever, the next tap deletes it', async () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const start = src.indexOf("document.body.addEventListener('click'");
  const handler = src.slice(start, src.indexOf('// Resume-card dropdowns:', start));
  const tap = async (sid, state = {}) => {
    const calls = [], timers = [];
    let click;
    const context = {
      renderResumable() {}, buzz() {}, dismiss() {}, setTimeout: fn => timers.push(fn),
      document: { body: { addEventListener: (_, callback) => { click = callback; } } },
      api: async (path, body) => { calls.push([path, body.sid, body.pinned]); },
      poll() {}, toast: message => assert.fail(message),
      lastPinned: [{ sid: 'pinned' }], armedDelete: null, armedPurge: null, foreverHeld: false, ...state,
    };
    runInNewContext(handler, context);
    const el = { dataset: { purge: sid }, closest: () => null };
    await click({ target: { closest: selector => ['[data-term]', '[data-browser]', '[data-copy]', '[data-chat]'].includes(selector) ? null : el } });
    return { calls, context, timers };
  };
  // The first tap only asks; walking away disarms it.
  const asked = await tap('s1');
  assert.deepEqual([asked.calls, asked.context.armedPurge], [[], 's1']);
  asked.timers.forEach(fn => fn());
  assert.equal(asked.context.armedPurge, null);
  const sure = await tap('s1', { armedPurge: 's1' });
  assert.deepEqual([sure.calls, sure.context.armedPurge], [[['/api/purge', 's1', undefined]], null]);
  assert.deepEqual((await tap('pinned', { armedPurge: 'pinned' })).calls, [['/api/pin', 'pinned', false], ['/api/purge', 'pinned', undefined]]);
  // "Sure?" on one card does not hide another: that tap asks again for its own card.
  const other = await tap('s2', { armedPurge: 's1' });
  assert.deepEqual([other.calls, other.context.armedPurge], [[], 's2']);
  const armed = await tap('s1', { armedDelete: 's1' });
  assert.deepEqual(armed.calls, [['/api/delete', 's1', undefined]]);
  assert.equal(armed.context.armedDelete, null, 'one confirming tap, not a standing permission');
  // A pinned card is unpinned first, as for a hide, or its pin would outlive it.
  assert.deepEqual((await tap('pinned', { armedDelete: 'pinned' })).calls, [['/api/pin', 'pinned', false], ['/api/delete', 'pinned', undefined]]);
  // Armed for one card does not delete another.
  assert.deepEqual((await tap('s2', { armedDelete: 's1' })).calls, []);
  // The click that ends the press which armed the delete is not the confirming tap.
  assert.deepEqual((await tap('s1', { armedDelete: 's1', foreverHeld: true })).calls, []);
});

test('holding the trash for 600 ms arms the delete; a tap, a scroll or another button does not', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const hold = src.slice(src.indexOf('let foreverTimer;'), src.lastIndexOf('})();'));
  const timers = [];
  let now = 0, repaints = 0;
  const on = {};
  const listen = (type, callback) => (on[type] ||= []).push(callback);
  const context = {
    armedDelete: null, armedPurge: null, foreverHeld: false, renderResumable: () => { repaints++; },
    document: { addEventListener: listen, body: { addEventListener: listen } },
    setTimeout: (fn, ms = 0) => { const t = { fn, at: now + ms }; timers.push(t); return t; },
    clearTimeout: t => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  };
  runInNewContext(hold, context);
  const advance = ms => {
    now += ms;
    for (const t of timers.filter(t => t.at <= now).sort((a, b) => a.at - b.at)) { timers.splice(timers.indexOf(t), 1); t.fn(); }
  };
  const press = (button = 0, onTrash = true) => on.pointerdown.forEach(fn => fn({
    button, target: { closest: selector => (onTrash && selector === '[data-forever]' ? { dataset: { purge: 'sid-1' } } : null) },
  }));
  const release = type => on[type].forEach(fn => fn());

  press(); advance(599);
  assert.equal(context.armedDelete, null, 'not yet');
  advance(1);
  assert.deepEqual([context.armedDelete, context.foreverHeld, repaints], ['sid-1', true, 1]);
  // The click ends the press right after pointerup: the flag outlives that, then clears.
  release('pointerup');
  assert.equal(context.foreverHeld, true);
  advance(0);
  assert.equal(context.foreverHeld, false);
  // Walking away disarms it, like Kill's "Sure?".
  advance(3000);
  assert.deepEqual([context.armedDelete, repaints], [null, 2]);

  // Let go early (a tap), scroll away (pointercancel), the wrong button, another button: nothing arms.
  press(); advance(300); release('pointerup'); advance(1000);
  press(); advance(300); release('pointercancel'); advance(1000);
  press(2); advance(1000);
  press(0, false); advance(1000);
  assert.deepEqual([context.armedDelete, repaints], [null, 2]);

  // A long press must not open the browser's menu on that button.
  let prevented = 0;
  const menu = onTrash => on.contextmenu.forEach(fn => fn({ target: { closest: s => (onTrash && s === '[data-forever]' ? {} : null) }, preventDefault: () => { prevented++; } }));
  menu(false); menu(true);
  assert.equal(prevented, 1);
});
