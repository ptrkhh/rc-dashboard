// The app's server list, its first-run choices, and where the page thinks it runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const read = f => readFileSync(new URL(f, import.meta.url), 'utf8');
const html = read('../public/index.html');
const app = read('../public/app.js');

await import('../public/remote.js');
await import('../public/servers.js');
const S = globalThis.cdashServers;

test('the page knows whether it is on the web, the app\'s own page or a computer\'s', () => {
  const mode = (isTauri, url) => { const u = new URL(url); return S.pageMode({ isTauri, protocol: u.protocol, hostname: u.hostname }); };
  assert.equal(mode(false, 'https://abcdefghij.relay.test/'), 'web');
  assert.equal(mode(false, 'http://localhost:23274/'), 'web');
  assert.equal(mode(true, 'tauri://localhost/'), 'bundled');
  assert.equal(mode(true, 'http://tauri.localhost/'), 'bundled');
  assert.equal(mode(true, 'https://tauri.localhost/'), 'bundled');
  assert.equal(mode(true, 'https://abcdefghij.relay.test/'), 'remote');
  assert.equal(mode(true, 'http://localhost:23274/'), 'remote');
});

test('the page has the marker, the switcher, the dialog and the script before app.js', () => {
  assert.match(html, /<meta name="cdash-dashboard" content="">/);
  assert.match(html, /<button id="server-switch" class="icon-btn" type="button"[^>]*\shidden>/);
  assert.match(html, /<dialog id="servers" class="dialog" aria-label="Servers">/);
  const at = s => html.indexOf(`<script src="${s}"></script>`);
  assert.ok(at('servers.js') !== -1 && at('servers.js') < at('app.js'));
  assert.match(app, /cdashServers\.start\(pageMode\)/);
  assert.match(app, /Object\.assign\(cdashServers, \{[^\n]*\bicon: /);
  assert.match(app, /Object\.assign\(cdashServers, \{[^\n]*\bapi\b/);
});

test('the agent serves every script and style the page loads', () => {
  const serve = read('../crates/agent/src/http/serve.rs');
  for (const [, src] of html.matchAll(/<(?:script src|link rel="stylesheet" href)="([^"]+)"/g))
    assert.ok(serve.includes(`"${src}" =>`), src);
});

test('only the app\'s own page talks to this device\'s agent through the app', () => {
  assert.ok(!/\bisTauri\b/.test(app.slice(app.indexOf('const pageMode') + 1).replace(/^.*\n/, '')), 'every later check is by page mode');
  assert.match(app, /if \(pageMode === 'bundled'\) \{\n\s+let res;\n\s+try \{\n\s+res = await invoke\('api_request'/);
  assert.match(app, /if \(pageMode === 'bundled'\) return \(await invoke\('agent_base'\)\)/);
  assert.match(app, /if \(pageMode === 'web' && 'serviceWorker' in navigator\)/);
});

test('notifications have one switch, the app\'s, for every server\'s page', () => {
  assert.match(app, /invoke\('notify_get'\)\.then\(on => \{ if \(on \?\? store\.get\(KEY\) === '1'\)/, 'this page\'s own only until the app has one');
  assert.ok(!/store\.set\(KEY/.test(app), 'the page no longer keeps its own');
});

test('the list never builds markup from what the account says', () => {
  assert.ok(!/innerHTML|insertAdjacentHTML|document\.write|eval\(/.test(read('../public/servers.js')));
});

/* A page with just enough DOM for the dialog, and an app that answers `routes`. */
function page(routes, { hash = '' } = {}) {
  function el(tag) {
    const e = {
      tag, children: [], attrs: {}, open: false, modal: false, disabled: false, hidden: false, removed: false, value: '',
      append(...cs) { e.children.push(...cs); },
      setAttribute(k, v) { e.attrs[k] = String(v); },
      // A native dialog: a show method on an already open dialog in the other mode throws.
      showModal() { if (e.open && !e.modal) throw new Error('showModal on a shown dialog'); e.open = true; e.modal = true; },
      show() { if (e.open && e.modal) throw new Error('show on a modal dialog'); e.open = true; },
      close() { e.open = false; e.modal = false; e.closes = (e.closes || 0) + 1; },
      matches: sel => sel === ':modal' && e.modal,
      remove() { e.removed = true; },
      focus() { globalThis.document.activeElement = e; },
    };
    let own = '';
    Object.defineProperty(e, 'textContent', {
      get: () => own + e.children.map(c => (typeof c === 'string' ? c : c.textContent)).join(''),
      set: v => { own = String(v); e.children = []; },
    });
    return e;
  }
  const nodes = Object.fromEntries(['#servers', '#servers-body', '#servers-close', '#server-switch', '#cdash-strip'].map(s => [s, el(s)]));
  nodes['#server-switch'].hidden = true;
  let onHash = null;
  globalThis.addEventListener = (type, f) => { if (type === 'hashchange') onHash = f; };
  globalThis.document = { querySelector: s => nodes[s], createElement: el };
  globalThis.location = { hash, pathname: '/', search: '' };
  globalThis.history = { replaceState() { globalThis.location.hash = ''; } };
  const calls = [];
  S.invoke = async (cmd, args) => {
    calls.push(args === undefined ? [cmd] : [cmd, args]);
    const r = routes[cmd];
    if (typeof r === 'string' && r.startsWith('!')) throw r.slice(1); // the app rejects with a string
    return typeof r === 'function' ? r(args) : r;
  };
  S.api = async (path, body) => {
    calls.push(body === undefined ? [path] : [path, body]);
    const r = path in routes ? routes[path] : path === '/api/remote' ? { available: false } : undefined;
    if (r instanceof Error) throw r;
    return typeof r === 'function' ? r(body) : r;
  };
  S.poll = () => calls.push(['poll']);
  S.icon = n => el('svg-' + n);
  const all = (n = nodes['#servers-body']) => [n, ...n.children.filter(c => typeof c !== 'string').flatMap(c => all(c))];
  return {
    calls, nodes, dialog: nodes['#servers'], text: () => nodes['#servers-body'].textContent,
    focused: () => globalThis.document.activeElement,
    hashchange: () => onHash?.(),
    buttons: label => all().filter(e => e.tag === 'button' && e.textContent === label),
    button: label => all().find(e => e.tag === 'button' && e.textContent === label),
    find: tag => all().find(e => e.tag === tag),
    labelled: l => all().find(e => e.attrs['aria-label'] === l),
    where: f => all().filter(f),
  };
}
const settle = () => new Promise(r => setTimeout(r, 0));
const state = extra => ({ available: true, local: false, inproc: false, email: null, computers: [], current: null, notice: null, ...extra });
const pc = { id: 'c1', name: 'Workstation', address: 'abcdefghij' };
const laptop = { id: 'c2', name: 'Laptop', address: 'bbbbbbbbbb' };
const notLinked = { available: true, via_relay: false, status: { state: 'not_linked' } };
const linkedHere = s => ({ available: true, via_relay: false, address: 'abcdefghij.relay.test', owner_email: 'me@example.test', status: { state: s } });

test('this device: open and remove, no remove where the app runs the agent, else an offer to use it', async () => {
  let p = page({ servers_state: state({ local: true }) });
  await S.open();
  assert.match(p.text(), /This device/);
  assert.equal(p.focused(), p.button('Open'), 'focus moves into the list');
  assert.ok(p.button('Remove'));
  assert.equal(p.nodes['#servers-close'].hidden, false);

  p = page({ servers_state: state({ local: true, inproc: true }) });
  await S.open();
  assert.ok(p.button('Open') && !p.button('Remove'));

  p = page({ servers_state: state(), local_choose: null });
  await S.open();
  assert.equal(p.nodes['#servers-close'].hidden, true, 'no dashboard behind to close to');
  S.close();
  assert.ok(p.dialog.open, 'nor does Escape leave an empty page');
  await p.button('Use this device').onclick();
  assert.deepEqual(p.calls.slice(-2), [['local_choose'], ['poll']]);
  assert.equal(p.dialog.open, false);
});

test('my computers: not available, signed out, signed in with none, signed in with some', async () => {
  let p = page({ servers_state: state({ available: false }) });
  await S.open();
  assert.match(p.text(), /Signing in is not available in this build\./);
  assert.ok(!p.button('Sign in with Google'));

  let signedIn = false;
  p = page({
    servers_state: () => state(signedIn ? { email: 'me@example.test', computers: [pc] } : {}),
    account_sign_in: () => { signedIn = true; return 'me@example.test'; },
    account_sign_out: () => { signedIn = false; return null; },
    account_refresh: [pc],
  });
  await S.open();
  assert.ok(p.button('Sign in with GitHub'));
  await p.button('Sign in with Google').onclick();
  assert.deepEqual(p.calls.find(c => c[0] === 'account_sign_in'), ['account_sign_in', { provider: 'google' }]);
  await settle();
  assert.match(p.text(), /Workstation/);
  assert.match(p.text(), /Signed in as me@example\.test/);
  for (const b of ['Add a computer', 'Sign out']) assert.ok(p.button(b), b);
  assert.ok(p.labelled('Rename Workstation') && p.labelled('Remove Workstation'));
  assert.equal(p.buttons('Open').length, 1, 'no "Open" for this device when it is not in the list');

  const lists = [];
  globalThis.cdashPanel = { servers: list => lists.push(list) };
  await p.button('Sign out').onclick();
  delete globalThis.cdashPanel;
  assert.ok(p.nodes['#cdash-strip'].removed, 'the old account\'s strip goes at once');
  assert.deepEqual(lists, [null], 'and so does the list under the title');
  assert.match(p.text(), /Sign in with Google/);
  assert.match(p.text(), /Sign in with GitHub/);
  assert.ok(!/Workstation/.test(p.text()));

  p = page({ servers_state: state({ email: 'me@example.test' }), account_refresh: [] });
  await S.open();
  assert.match(p.text(), /No computers yet\./);
});

test('a sign-in the app refused says why; an older one a newer replaced says nothing', async () => {
  let n = 0;
  const p = page({ servers_state: state(), account_sign_in: () => (++n === 1 ? new Promise((_, no) => setTimeout(() => no('Sign-in was cancelled.'), 5)) : Promise.reject('Sign-in did not finish. Try again.')) });
  await S.open();
  const first = p.button('Sign in with Google').onclick();
  await p.button('Sign in with GitHub').onclick();
  await first;
  assert.match(p.text(), /Sign-in did not finish\. Try again\./);
  assert.doesNotMatch(p.text(), /cancelled/);
});

test('rename, remove and add a computer', async () => {
  let name = 'Workstation';
  const p = page({
    servers_state: () => state({ email: 'me@example.test', computers: [{ ...pc, name }] }),
    account_refresh: () => [{ ...pc, name }],
    account_rename: ({ name: n }) => { name = n; return []; },
    account_remove: [],
    account_pairing_code: 'ABCD-1234',
  });
  await S.open();
  await settle();
  const pen = p.labelled('Rename Workstation'), x = p.labelled('Remove Workstation');
  assert.equal(pen.className, 'action ghost');
  assert.equal(pen.children[0].tag, 'svg-pencil');
  assert.ok(p.where(e => e.className === 'server-name')[0].children.includes(pen), 'the pencil sits beside the name');
  assert.equal(x.className, 'action danger');
  assert.equal(x.children[0].tag, 'svg-x');
  const row = p.where(e => e.className === 'server-row').find(r => r.textContent.includes('Workstation'));
  assert.equal(row.children.at(-1).children.at(-1), x, 'the X ends the row');
  assert.ok(!p.button('Rename') && !p.button('Sure?'));
  await pen.onclick();
  const input = p.find('input');
  assert.equal(p.focused(), input);
  input.value = '  Desk  ';
  await p.nodes['#servers-body'].children[0].onsubmit({ preventDefault() {} });
  await settle();
  assert.match(p.text(), /Desk/);

  await p.labelled('Remove Desk').onclick();
  assert.match(p.text(), /Remove "Desk" from your account\?/);
  assert.equal(p.focused(), p.button('Cancel'), 'a second Enter does not remove');
  await p.button('Remove').onclick();
  assert.deepEqual(p.calls.find(c => c[0] === 'account_remove'), ['account_remove', { id: 'c1' }]);
  await settle();

  await p.button('Add a computer').onclick();
  assert.match(p.text(), /cdash-agent link ABCD-1234/);
  assert.match(p.text(), /Servers in the app, Remote access in a browser/);
  await p.button('Done').onclick();
  await settle();
  await p.button('Add a computer').onclick();
  assert.equal(p.calls.filter(c => c[0] === 'account_pairing_code').length, 1, 'a code still good is shown again');
});

/* strip.js against a small fake document: the row scrolls sideways, so the marked tab is brought into view once the strip is in the page. */
function runStrip(current, more) {
  const scrolls = [], loaded = [];
  let inserted = false;
  const el = tag => {
    const e = { tag, children: [], attrs: {}, append(...cs) { e.children.push(...cs); }, setAttribute(k, v) { e.attrs[k] = v; },
      addEventListener() {}, attachShadow: () => el('shadow'),
      querySelector: sel => sel === '[aria-current]' ? e.children.find(c => c.attrs?.['aria-current']) : undefined };
    if (tag === 'a') e.scrollIntoView = opts => scrolls.push({ opts, inserted });
    return e;
  };
  const actions = { before: () => { inserted = true; } };
  const document = { readyState: 'complete', getElementById: () => null, createElement: el,
    querySelector: () => ({ querySelector: () => actions }), addEventListener: (_, f) => loaded.push(f) };
  const tabs = [{ id: 'local', name: 'This device' }, { id: 'c1', name: 'Workstation' }];
  const run = () => runInNewContext(read('../crates/tauri-app/src/strip.js').replace('__CDASH__', JSON.stringify({ bundled: 'tauri://localhost/', tabs, current })), context);
  const context = { document, location: { host: 'x' } };
  if (more) return more({ context, document, tabs, run, loaded, inserted: () => inserted });
  run();
  return scrolls;
}

test('a page with a panel under its title gets the servers there and nothing in its header; one without gets the tabs', () => {
  runStrip('c1', ({ context, document, tabs, run, loaded, inserted }) => {
    const got = [], panel = { servers: data => got.push(structuredClone(data)) }, data = { bundled: 'tauri://localhost/', tabs, current: 'c1' };
    document.readyState = 'loading';
    run();
    context.cdashPanel = panel;  // the page's scripts come after the app's
    assert.deepEqual(got, []);
    for (const f of loaded) f();
    assert.deepEqual([got, inserted()], [[data], false]);
    delete context.cdashPanel;
    document.readyState = 'complete';
    run();
    assert.deepEqual([got.length, inserted()], [1, true], 'an older page');
  });
});

test('the strip scrolls the marked tab into view once it is in the page, and copes with none marked', () => {
  const [one, ...rest] = runStrip('c1');
  assert.deepEqual([{ ...one.opts }, one.inserted, rest.length], [{ block: 'nearest', inline: 'nearest' }, true, 0]);
  assert.deepEqual(runStrip('gone'), []);
});

test('an engine whose :modal selector throws still opens the dialog modally', async () => {
  const p = page({ servers_state: state({ local: true }) });
  let shown = 0;
  const showModal = p.dialog.showModal;
  p.dialog.showModal = () => { shown++; showModal(); };
  p.dialog.matches = () => { throw new SyntaxError(':modal is not a valid selector'); };
  await S.open();
  assert.equal(shown, 1);
  assert.ok(p.dialog.open && p.dialog.modal);
});

test('opening a computer that does not answer offers Retry', async () => {
  let up = false;
  const p = page({
    servers_state: state({ email: 'me@example.test', computers: [pc] }),
    account_refresh: [pc],
    computer_open: () => (up ? null : Promise.reject("Can't reach Workstation.")),
  });
  await S.open();
  await settle();
  await p.button('Open').onclick();
  assert.match(p.text(), /Can't reach Workstation\./);
  assert.equal(p.focused(), p.button('Retry'));
  assert.ok(p.dialog.open && !p.dialog.modal, 'the failed opening leaves the tabs usable, so the panel sits in flow');
  up = true;
  await p.button('Retry').onclick();
  assert.match(p.text(), /Opening Workstation…/);
  assert.ok(p.dialog.modal, 'Retry restores the modal opening view');
  assert.equal(p.calls.filter(c => c[0] === 'computer_open').length, 2);
});

test('on load, the app\'s own page: first run, the computer open last time, and back from one', async () => {
  let p = page({ servers_state: state() });
  await S.start('bundled');
  assert.ok(p.dialog.open, 'first run opens the list');
  assert.equal(p.nodes['#server-switch'].hidden, false);
  assert.equal(await S.dashboardShown(), false, 'so the agent setup does not open over it');

  p = page({ servers_state: state({ local: true }) });
  await S.start('bundled');
  assert.ok(!p.dialog.open, 'this device\'s dashboard, as before');
  assert.equal(await S.dashboardShown(), true);

  p = page({ servers_state: state({ local: true, computers: [pc], current: 'c1' }), computer_open: null });
  await S.start('bundled');
  assert.ok(p.dialog.open);
  assert.match(p.text(), /Opening Workstation…/);
  assert.deepEqual(p.calls.at(-1), ['computer_open', { id: 'c1' }]);

  p = page({ servers_state: state({ local: true, computers: [pc], current: 'c1', notice: 'The session on Workstation ended.' }) }, { hash: '#servers' });
  await S.start('bundled');
  assert.ok(!p.calls.some(c => c[0] === 'computer_open'), 'the list, not the computer again');
  assert.match(p.text(), /The session on Workstation ended\./);
  assert.equal(globalThis.location.hash, '', 'a reload does not come back to the list');

  p = page({ servers_state: state({ local: true }) }, { hash: '#signin' });
  await S.start('bundled');
  assert.match(p.text(), /Sign in again to open your computers\./);
});

test('a server tab: #open= opens that computer, #local this device, and the same tab works twice', async () => {
  const two = state({ local: true, computers: [pc, laptop], current: 'c2' });
  let p = page({ servers_state: two, computer_open: null }, { hash: '#open=c1' });
  await S.start('bundled');
  assert.deepEqual(p.calls.filter(c => c[0] === 'computer_open'), [['computer_open', { id: 'c1' }]], 'the tapped one, not the one open last time');
  assert.match(p.text(), /Opening Workstation…/);
  assert.equal(globalThis.location.hash, '');

  p = page({ servers_state: two, local_choose: null }, { hash: '#local' });
  await S.start('bundled');
  assert.ok(p.calls.some(c => c[0] === 'local_choose'));
  assert.ok(!p.calls.some(c => c[0] === 'computer_open'));
  assert.ok(!p.dialog.open);
  assert.equal(globalThis.location.hash, '');

  p = page({ servers_state: state({ local: true, computers: [pc] }), computer_open: null });
  await S.start('bundled');
  for (let i = 0; i < 2; i++) {
    globalThis.location.hash = '#open=c1';
    await p.hashchange();
    await settle();
    assert.equal(globalThis.location.hash, '', 'cleared, so the same tab fires again');
  }
  assert.equal(p.calls.filter(c => c[0] === 'computer_open').length, 2);
});

test('a server tab that cannot be followed shows the list', async () => {
  let p = page({ servers_state: state({ local: false, computers: [pc] }) }, { hash: '#local' });
  await S.start('bundled');
  assert.ok(!p.calls.some(c => c[0] === 'local_choose'), 'a removed This device stays removed');
  assert.ok(p.dialog.open);

  for (const hash of ['#open=gone', '#open=%E0']) {
    p = page({ servers_state: state({ local: true, computers: [pc] }) }, { hash });
    await S.start('bundled');
    assert.ok(!p.calls.some(c => c[0] === 'computer_open'), hash);
    assert.ok(p.dialog.open, hash);
  }
});

test('a remote-only phone can switch straight from an unreachable computer to another tab', async () => {
  const p = page({
    servers_state: state({ email: 'me@example.test', computers: [pc, laptop], current: pc.id }),
    computer_open: ({ id }) => id === laptop.id ? Promise.reject("Can't reach Laptop.") : null,
  }, { hash: '#open=c2' });
  await S.start('bundled');
  assert.match(p.text(), /Can't reach Laptop\./);
  assert.ok(p.dialog.open && !p.dialog.modal);
  assert.equal(p.focused(), p.button('Retry'));
  assert.ok(p.button('All servers'));
  assert.equal(await S.dashboardShown(), false);
  assert.ok(p.nodes['#servers-close'].hidden);
  globalThis.location.hash = '#open=c1';
  await p.hashchange();
  assert.equal(globalThis.location.hash, '');
  assert.ok(p.dialog.modal);
  assert.match(p.text(), /Opening Workstation…/);
  assert.deepEqual(p.calls.filter(([cmd]) => cmd === 'computer_open').map(([, a]) => a.id), ['c2', 'c1']);
  assert.ok(!p.calls.some(([cmd]) => cmd === 'local_choose'));
});

test('failed startup offers All servers and a usable local tab', async () => {
  const p = page({
    servers_state: state({ local: true, email: 'me@example.test', computers: [pc], current: pc.id }),
    computer_open: "!Can't reach Workstation.", local_choose: null,
  });
  await S.start('bundled');
  assert.ok(p.dialog.open && !p.dialog.modal);
  await p.button('All servers').onclick();
  assert.ok(p.dialog.modal);
  assert.equal(p.buttons('Open').length, 2);
  await p.buttons('Open').at(-1).onclick();
  assert.ok(p.dialog.open && !p.dialog.modal);
  globalThis.location.hash = '#local';
  await p.hashchange();
  assert.ok(!p.dialog.open && await S.dashboardShown());
  assert.ok(p.calls.some(([cmd]) => cmd === 'local_choose'));
});

test('the switcher: hidden on the web, the list on the app\'s page, back to it from a computer\'s', async () => {
  let p = page({});
  S.start('web');
  assert.equal(p.nodes['#server-switch'].hidden, true);

  p = page({ servers_open: null });
  const opened = [], real = globalThis.cdashRemote.open;
  globalThis.cdashRemote.open = o => opened.push(o);
  S.start('remote');
  assert.equal(p.nodes['#server-switch'].hidden, false);
  assert.equal(p.calls.length, 0, 'a computer\'s page asks the app for nothing on load');
  await p.nodes['#server-switch'].onclick();
  assert.equal(opened.length, 1, 'the Servers button opens this computer\'s dialog');
  await opened[0].back();
  assert.deepEqual(p.calls, [['servers_open']]);
  globalThis.cdashRemote.open = real;

  p = page({ servers_state: state({ local: true }) });
  await S.start('bundled');
  await p.nodes['#server-switch'].onclick();
  assert.ok(p.dialog.open);
});

test('this device: Add this computer links it to the app\'s account with a fresh code', async () => {
  let code = null;
  const p = page({
    servers_state: () => state({ local: true, email: 'me@example.test', computers: code ? [pc] : [] }),
    account_refresh: [], account_pairing_code: 'K7QM-4XPA',
    '/api/remote': () => (code ? linkedHere('online') : notLinked),
    '/api/remote/link': b => { code = b.code; return { ok: true }; },
  });
  await S.open(); await settle();
  assert.match(p.text(), /This computer is not linked to an account\./);
  assert.match(p.text(), /Or enter a pairing code:/);
  await p.button('Add this computer').onclick();
  assert.match(p.text(), /Link this computer to me@example\.test\?/);
  assert.equal(p.focused(), p.button('Cancel'), 'a second Enter does not link');
  await p.button('Link').onclick(); await settle();
  assert.equal(code, 'K7QM-4XPA');
  assert.match(p.text(), /abcdefghij\.relay\.test, linked to me@example\.test/);
  assert.match(p.text(), /Workstation \(this device\)/);
  assert.ok(p.button('Unlink') && p.labelled('Rename Workstation'));
});

test('Add this computer: a refusal says why, and a retry after a failed link reuses the code', async () => {
  let made = 0, links = [];
  const p = page({
    servers_state: state({ local: true, email: 'me@example.test' }), account_refresh: [],
    account_pairing_code: () => { if (++made === 1) throw 'You already have 5 unused pairing codes.'; return 'K7QM-4XPA'; },
    '/api/remote': notLinked,
    '/api/remote/link': b => { links.push(b.code); if (links.length === 1) throw new Error('The relay did not answer.'); return { ok: true }; },
  });
  await S.open(); await settle();
  await p.button('Add this computer').onclick();
  await p.button('Link').onclick();
  assert.match(p.text(), /You already have 5 unused pairing codes\./);
  assert.equal(p.button('Link').disabled, false);
  await p.button('Link').onclick();
  assert.match(p.text(), /The relay did not answer\./);
  await p.button('Link').onclick();
  assert.equal(made, 2);
  assert.deepEqual(links, ['K7QM-4XPA', 'K7QM-4XPA']);
});

test('this device, signed out: no Add this computer; a typed code is checked, then linked', async () => {
  const p = page({
    servers_state: state({ local: true }),
    '/api/remote': notLinked, '/api/remote/code': { email: 'other@example.test' }, '/api/remote/link': { ok: true },
  });
  await S.open();
  assert.ok(!p.button('Add this computer'));
  assert.match(p.text(), /Enter a pairing code from your account to link this computer to it\./);
  assert.equal(p.find('input').attrs['aria-label'], 'Pairing code');
  p.find('input').value = ' k7qm-4xpa ';
  await p.find('form').onsubmit({ preventDefault() {} });
  assert.deepEqual(p.calls.at(-1), ['/api/remote/code', { code: 'k7qm-4xpa' }]);
  assert.match(p.text(), /Link this computer to other@example\.test\?/);
  await p.button('Link').onclick();
  assert.ok(p.calls.some(c => c[0] === '/api/remote/link' && c[1].code === 'k7qm-4xpa'));
});

test('this device, linked: Use this computer when replaced, Unlink, and a computer the account no longer lists', async () => {
  const p = page({
    servers_state: state({ local: true, email: 'me@example.test', computers: [] }), account_refresh: [],
    '/api/remote': linkedHere('replaced_elsewhere'), '/api/remote/use-here': { ok: true }, '/api/remote/unlink': { ok: true },
  });
  await S.open(); await settle();
  assert.match(p.text(), /another copy of this computer/);
  assert.ok(!/\(this device\)/.test(p.text()));
  await p.button('Use this computer').onclick();
  assert.ok(p.calls.some(c => c[0] === '/api/remote/use-here'));
  await settle();
  await p.button('Unlink').onclick();
  assert.ok(p.calls.some(c => c[0] === '/api/remote/unlink'));
});

test('this device: an agent that does not answer, is handled elsewhere, or has no remote access still leaves the list', async () => {
  let p = page({ servers_state: state({ local: true, email: 'me@example.test', computers: [pc] }), account_refresh: [], '/api/remote': new Error('The agent is not running.') });
  await S.open(); await settle();
  assert.match(p.text(), /The agent is not running\./);
  assert.ok(p.button('Open') && /Workstation/.test(p.text()));

  p = page({ servers_state: state({ local: true, email: 'me@example.test' }), account_refresh: [], '/api/remote': { available: true, via_relay: false, status: { state: 'other_agent' } } });
  await S.open(); await settle();
  assert.match(p.text(), /handled by another agent/);
  assert.ok(!p.button('Check code') && !p.button('Add this computer'));

  p = page({ servers_state: state({ local: true }) });
  await S.open();
  assert.match(p.text(), /Remote access is not available in this build\./);

  p = page({ servers_state: state() });
  await S.open();
  assert.ok(!p.calls.some(c => c[0] === '/api/remote'), 'no local agent, nothing to ask');
});

test('while this device says Connecting, the list looks again until it changes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const answers = [linkedHere('connecting'), linkedHere('online')];
  const p = page({ servers_state: state({ local: true }), '/api/remote': () => answers.shift() ?? linkedHere('online') });
  const asks = () => p.calls.filter(c => c[0] === '/api/remote').length;
  await S.open();
  assert.equal(asks(), 1);
  t.mock.timers.tick(2000); await new Promise(setImmediate);
  assert.equal(asks(), 2);
  assert.match(p.text(), /Online/);
  t.mock.timers.tick(2000); await new Promise(setImmediate);
  assert.equal(asks(), 2, 'stops once it changed');
});

test('the look-again timer does not outlive the list: closing, a new view or a newer list stops it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = page({ servers_state: state({ local: true, email: 'me@example.test', computers: [pc] }), account_refresh: [pc], '/api/remote': linkedHere('connecting') });
  const asks = () => p.calls.filter(c => c[0] === '/api/remote').length;
  const tick = async () => { t.mock.timers.tick(2000); await new Promise(setImmediate); };
  await S.open();
  p.dialog.close();
  await tick();
  assert.equal(asks(), 1, 'a closed dialog is not looked at');
  await S.open(); await S.open();
  assert.equal(asks(), 3);
  await tick();
  assert.equal(asks(), 4, 'one timer, not one per list');
  await p.labelled('Rename Workstation').onclick();
  await tick();
  assert.equal(asks(), 4, 'another view is not replaced by the list');
});

test('a slow answer from this device does not replace the view the person has moved on to', async () => {
  let hold = null, release;
  const p = page({ servers_state: state({ local: true, email: 'me@example.test', computers: [pc] }), account_refresh: [pc], '/api/remote': () => hold ?? notLinked });
  await S.open();
  hold = new Promise(r => { release = r; });
  const closes = p.dialog.closes || 0;
  const slow = S.open(); // already modal: toModal must leave it open, not close and re-show
  await p.labelled('Rename Workstation').onclick();
  release(notLinked); await slow;
  assert.equal(p.dialog.closes || 0, closes, 'the already-modal dialog is not closed and re-opened');
  assert.ok(p.labelled('Name for this computer') && !p.button('Add a computer'), 'still renaming');
});

test('an agent that never answers holds up the list for 3 s at most, then the list says so', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = page({ servers_state: state({ local: true, email: 'me@example.test', computers: [pc] }), account_refresh: [pc], '/api/remote': () => new Promise(() => {}) });
  const opened = S.open();
  await new Promise(setImmediate);
  assert.equal(p.text(), '', 'nothing yet: the agent is still being asked');
  t.mock.timers.tick(2999); await new Promise(setImmediate);
  assert.equal(p.text(), '');
  t.mock.timers.tick(1); await opened;
  assert.match(p.text(), /This device's agent did not answer\./);
  assert.ok(p.button('Open') && /Workstation/.test(p.text()), 'the rest of the list is there');
});

test('the 3 s limit leaves no timer behind once the agent has answered', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const live = new Set(), set = globalThis.setTimeout, clear = globalThis.clearTimeout;
  globalThis.setTimeout = (...a) => { const h = set(...a); live.add(h); return h; };
  globalThis.clearTimeout = h => { live.delete(h); clear(h); };
  try {
    page({ servers_state: state({ local: true }), '/api/remote': notLinked });
    await S.open();
    assert.equal(live.size, 0);
  } finally { globalThis.setTimeout = set; globalThis.clearTimeout = clear; }
});

test('a refused pairing code is said right under the code form, and the typed code stays', async () => {
  const p = page({
    servers_state: state({ local: true, email: 'me@example.test' }), account_refresh: [],
    '/api/remote': notLinked, '/api/remote/code': new Error('That code is not valid.'),
  });
  await S.open(); await settle();
  p.find('input').value = 'k7qm-4xpa';
  await p.find('form').onsubmit({ preventDefault() {} });
  const [here, last] = p.where(e => e.attrs.role === 'alert');
  assert.equal(here.textContent, 'That code is not valid.');
  assert.equal(last.textContent, '', 'not at the end of the list');
  assert.equal(p.find('input').value, 'k7qm-4xpa');
  assert.equal(p.button('Check code').disabled, false);
});

test('a link the agent calls bad (400) makes a new code on the next Link; a typed code is sent as typed', async () => {
  const bad = Object.assign(new Error('That code is not valid.'), { status: 400 });
  let made = 0, links = [];
  let p = page({
    servers_state: state({ local: true, email: 'me@example.test' }), account_refresh: [],
    account_pairing_code: () => `CODE-000${++made}`, '/api/remote': notLinked,
    '/api/remote/link': b => { links.push(b.code); if (links.length === 1) throw bad; return { ok: true }; },
  });
  await S.open(); await settle();
  await p.button('Add this computer').onclick();
  await p.button('Link').onclick();
  assert.match(p.text(), /That code is not valid\./);
  await p.button('Link').onclick();
  assert.equal(made, 2);
  assert.deepEqual(links, ['CODE-0001', 'CODE-0002']);

  links = [];
  p = page({
    servers_state: state({ local: true }), account_pairing_code: 'NEVER-ASKED',
    '/api/remote': notLinked, '/api/remote/code': { email: 'other@example.test' }, '/api/remote/link': b => { links.push(b.code); throw bad; },
  });
  await S.open();
  p.find('input').value = 'k7qm-4xpa';
  await p.find('form').onsubmit({ preventDefault() {} });
  await p.button('Link').onclick();
  await p.button('Link').onclick();
  assert.deepEqual(links, ['k7qm-4xpa', 'k7qm-4xpa']);
  assert.ok(!p.calls.some(c => c[0] === 'account_pairing_code'));
});
