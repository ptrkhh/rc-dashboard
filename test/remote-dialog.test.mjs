// The "Remote access" dialog and what the page does when its account session ends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const read = f => readFileSync(new URL(f, import.meta.url), 'utf8');
const html = read('../public/index.html');
const app = read('../public/app.js');

await import('../public/transport/backoff.js');
await import('../public/remote.js');
const R = globalThis.cdashRemote;

test('every status reads as a sentence', () => {
  assert.equal(R.describe({ state: 'other_agent' }),
    'Remote access is handled by another agent on this machine.');
  assert.match(R.describe({ state: 'replaced_elsewhere' }), /another copy of this computer/);
  assert.equal(R.describe({ state: 'connecting' }), 'Connecting to the relay…');
  assert.equal(R.describe({ state: 'error', reason: "The account service can't be reached." }),
    "The account service can't be reached.");
  assert.equal(R.describe(null), 'Remote access is not available in this build.');
  for (const state of ['not_linked', 'online'])
    assert.ok(R.describe({ state }).endsWith('.'), state);
});

test('the page has the dialog, the header buttons and the script, in the right order', () => {
  assert.match(html, /<dialog id="remote" class="dialog" aria-label="Remote access">/);
  assert.match(html, /<button id="remote-toggle" class="icon-btn" type="button"[^>]*>/);
  assert.ok(!html.includes('relay-signout'), 'Sign out lives in the dialog');
  assert.match(html, /<h2 id="remote-title" class="dialog-title">Remote access<\/h2>/);
  const at = s => html.indexOf(`<script src="${s}"></script>`);
  assert.ok(at('remote.js') !== -1 && at('remote.js') < at('app.js'));
  assert.ok(app.includes('cdashRemote.api = api'), 'the dialog talks through the page\'s api()');
  assert.match(app, /#remote-toggle[\s\S]*cdashRemote\.open\(\)/);
  assert.match(app, /\$\('#remote-toggle'\)\.hidden = pageMode !== 'web'/);
});

test('the dialog never builds markup from what the agent says', () => {
  assert.ok(!/innerHTML|insertAdjacentHTML|document\.write|eval\(/.test(read('../public/remote.js')));
});

/* A page with just enough DOM for the dialog: elements, text, buttons to press. */
function page(routes) {
  function el(tag) {
    const e = {
      tag, children: [], attrs: {}, open: false, disabled: false, value: '',
      append(...cs) { e.children.push(...cs); },
      setAttribute(k, v) { e.attrs[k] = String(v); },
      showModal() { e.open = true; }, close() { e.open = false; }, focus() { globalThis.document.activeElement = e; },
    };
    let own = '';
    Object.defineProperty(e, 'textContent', {
      get: () => own + e.children.map(c => (typeof c === 'string' ? c : c.textContent)).join(''),
      set: v => { own = String(v); e.children = []; },
    });
    return e;
  }
  const nodes = { '#remote': el('dialog'), '#remote-body': el('div'), '#remote-title': el('h2') };
  globalThis.document = { querySelector: s => nodes[s], createElement: el };
  const calls = [];
  R.show = () => nodes['#remote'].showModal();
  R.api = async (path, body) => {
    calls.push(body === undefined ? [path] : [path, body]);
    const r = routes[path];
    if (r instanceof Error) throw r;
    return typeof r === 'function' ? r(body) : r;
  };
  const all = (n = nodes['#remote-body']) => [n, ...n.children.filter(c => typeof c !== 'string').flatMap(c => all(c))];
  return {
    calls, dialog: nodes['#remote'], title: () => nodes['#remote-title'].textContent, text: () => nodes['#remote-body'].textContent,
    /* Where focus is, and whether that element is still on the page. */
    focused: () => globalThis.document.activeElement,
    onPage: e => all().includes(e),
    find: tag => all().find(e => e.tag === tag),
    button: label => all().find(e => e.tag === 'button' && e.textContent === label),
  };
}
const linked = (status, extra = {}) => ({
  available: true, via_relay: false, address: 'abcdefghij.relay.test', owner_email: 'owner@example.test', status, ...extra,
});

test('not linked: a code is checked, shown with whose it is, and linked on Link', async () => {
  const routes = {
    '/api/remote': { available: true, via_relay: false, status: { state: 'not_linked' } },
    '/api/remote/code': { email: 'owner@example.test' },
    '/api/remote/link': { ok: true, address: 'abcdefghij.relay.test' },
  };
  const p = page(routes);
  await R.open();
  assert.equal(p.dialog.open, true);
  assert.ok(p.button('Check code'), 'a code field and "Check code"');
  assert.ok(!p.button('Unlink'));

  p.find('input').value = ' ABCD-EFGH-1234 ';
  await p.find('form').onsubmit({ preventDefault() {} });
  assert.deepEqual(p.calls.at(-1), ['/api/remote/code', { code: 'ABCD-EFGH-1234' }]);
  assert.match(p.text(), /Link this computer to owner@example\.test\?/);
  assert.equal(p.calls.some(c => c[0] === '/api/remote/link'), false, 'checking links nothing');

  // Cancel goes back to the field, with the code still in it.
  await p.button('Cancel').onclick();
  assert.equal(p.find('input').value, 'ABCD-EFGH-1234');
  await p.find('form').onsubmit({ preventDefault() {} });

  routes['/api/remote'] = linked({ state: 'connecting' });
  await p.button('Link').onclick();
  assert.deepEqual(p.calls.find(c => c[0] === '/api/remote/link'), ['/api/remote/link', { code: 'ABCD-EFGH-1234' }]);
  assert.match(p.text(), /abcdefghij\.relay\.test/);
  assert.match(p.text(), /Connecting to the relay…/);
});

test('an error from the agent is said in the dialog and the form stays', async () => {
  const p = page({
    '/api/remote': { available: true, via_relay: false, status: { state: 'not_linked' } },
    '/api/remote/code': new Error("The account service can't be reached. Nothing was changed; try again in a moment."),
  });
  await R.open();
  p.find('input').value = 'ABCD';
  await p.find('form').onsubmit({ preventDefault() {} });
  assert.match(p.text(), /can't be reached/);
  assert.ok(p.button('Check code'), 'the field is still there');
  assert.equal(p.button('Check code').disabled, false, 'and can be tried again');
});

test('linked: the address, whose it is, where it stands and Unlink', async () => {
  const routes = { '/api/remote': linked({ state: 'online' }), '/api/remote/unlink': { ok: true } };
  const p = page(routes);
  await R.open();
  assert.match(p.text(), /abcdefghij\.relay\.test/);
  assert.match(p.text(), /owner@example\.test/);
  assert.match(p.text(), new RegExp(R.describe({ state: 'online' })));
  assert.ok(!p.button('Use this computer'));
  // Not through the relay, nothing is cut by it: no question first.
  routes['/api/remote'] = { available: true, via_relay: false, status: { state: 'not_linked' } };
  await p.button('Unlink').onclick();
  assert.deepEqual(p.calls.at(-2), ['/api/remote/unlink', {}]);
  assert.ok(p.button('Check code'), 'and the dialog is the empty one again');
});

test('replaced: Use this computer asks the agent to dial again', async () => {
  const routes = { '/api/remote': linked({ state: 'replaced_elsewhere' }), '/api/remote/use-here': { ok: true } };
  const p = page(routes);
  await R.open();
  assert.match(p.text(), /another copy of this computer/);
  routes['/api/remote'] = linked({ state: 'connecting' });
  await p.button('Use this computer').onclick();
  assert.deepEqual(p.calls.find(c => c[0] === '/api/remote/use-here'), ['/api/remote/use-here', {}]);
  assert.ok(!p.button('Use this computer'));
});

test('through the relay, Unlink asks first and then leaves for the relay', async () => {
  const p = page({
    '/api/remote': linked({ state: 'online' }, { via_relay: true, home: 'https://relay.test/' }),
    '/api/remote/unlink': { ok: true },
  });
  globalThis.location = 'https://abcdefghij.relay.test/';
  await R.open();
  await p.button('Unlink').onclick();
  assert.match(p.text(), /This cuts your own connection\. Only someone with another way in can link this computer again\./);
  assert.equal(p.calls.some(c => c[0] === '/api/remote/unlink'), false, 'nothing is sent before the answer');

  await p.button('Cancel').onclick();
  assert.match(p.text(), /owner@example\.test/, 'Cancel goes back to the linked view');

  await p.button('Unlink').onclick();
  await p.button('Unlink').onclick();
  assert.deepEqual(p.calls.at(-1), ['/api/remote/unlink', {}]);
  assert.equal(globalThis.location, 'https://relay.test/');
});

test('through the relay, an unlink whose answer was lost still leaves; a refusal does not', async () => {
  const routes = { '/api/remote': linked({ state: 'online' }, { via_relay: true, home: 'https://relay.test/' }) };
  const p = page(routes);
  const unlink = async () => {
    globalThis.location = 'https://abcdefghij.relay.test/';
    await R.open();
    await p.button('Unlink').onclick();
    await p.button('Unlink').onclick();
  };
  // The tunnel went down under the answer: the fetch fails, or the relay answers its own 503 page.
  for (const lost of [new TypeError('Failed to fetch'), Object.assign(new Error('Service Unavailable'), { status: 503, data: {} })]) {
    routes['/api/remote/unlink'] = lost;
    await unlink();
    assert.equal(globalThis.location, 'https://relay.test/', String(lost.status ?? lost.name));
    assert.doesNotMatch(p.text(), /Service Unavailable/);
  }

  // The agent's own 503 is a refusal, and so is Cloudflare's 502: the relay was not reached.
  routes['/api/remote/unlink'] = Object.assign(new Error('Bad Gateway'), { status: 502, data: {} });
  await unlink();
  assert.equal(globalThis.location, 'https://abcdefghij.relay.test/', 'a 502 never reached the agent');
  const refusal = 'The account service is down. Nothing was changed.';
  routes['/api/remote/unlink'] = Object.assign(new Error(refusal), { status: 503, data: { error: refusal } });
  await unlink();
  assert.equal(globalThis.location, 'https://abcdefghij.relay.test/', 'it did not unlink: stay');
  assert.match(p.text(), /Nothing was changed/);
});

test("the relay's 503 is only taken for a lost answer through the relay", async () => {
  const p = page({
    '/api/remote': linked({ state: 'online' }),
    '/api/remote/unlink': Object.assign(new Error('Service Unavailable'), { status: 503, data: {} }),
  });
  globalThis.location = 'http://127.0.0.1:23274/';
  await R.open();
  await p.button('Unlink').onclick();
  assert.equal(globalThis.location, 'http://127.0.0.1:23274/');
  assert.match(p.text(), /Service Unavailable/);
});

test('while it says Connecting, the dialog looks again until the state changes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settle = () => new Promise(setImmediate);
  const routes = { '/api/remote': linked({ state: 'connecting' }) };
  const p = page(routes);
  const asks = () => p.calls.filter(c => c[0] === '/api/remote').length;
  await R.open();
  assert.match(p.text(), /Connecting to the relay…/);

  t.mock.timers.tick(2000);
  await settle();
  assert.equal(asks(), 2, 'still connecting: asked again');

  routes['/api/remote'] = linked({ state: 'online' });
  t.mock.timers.tick(2000);
  await settle();
  assert.match(p.text(), /Online: this computer can be opened/);
  t.mock.timers.tick(10000);
  await settle();
  assert.equal(asks(), 3, 'online: no more asking');

  // Closed while connecting: nothing more is asked.
  routes['/api/remote'] = linked({ state: 'connecting' });
  await R.open();
  p.dialog.close();
  t.mock.timers.tick(10000);
  await settle();
  assert.equal(asks(), 4);
});

test('after a view changes, focus is in the new view, never on the button that left', async () => {
  const routes = {
    '/api/remote': { available: true, via_relay: false, status: { state: 'not_linked' } },
    '/api/remote/code': { email: 'owner@example.test' },
    '/api/remote/link': { ok: true },
    '/api/remote/use-here': { ok: true },
  };
  const p = page(routes);
  await R.open();
  assert.equal(p.focused(), p.find('input'), 'the code field');

  p.find('input').value = 'ABCD';
  await p.find('form').onsubmit({ preventDefault() {} });
  assert.equal(p.focused(), p.button('Cancel'), 'the safe button, not Link');

  // Link -> linked view. Its only button is Unlink: focus goes to the view, so a second Enter cannot unlink.
  routes['/api/remote'] = linked({ state: 'connecting' });
  await p.button('Link').onclick();
  assert.ok(p.onPage(p.focused()), 'in the new view');
  assert.notEqual(p.focused(), p.button('Unlink'));
  assert.equal(p.focused().className, 'setup-body');
  assert.equal(p.focused().tabIndex, -1, 'a view that can hold focus');

  // Replaced: the way back is the first button.
  routes['/api/remote'] = linked({ state: 'replaced_elsewhere' });
  await R.open();
  assert.equal(p.focused(), p.button('Use this computer'));
  routes['/api/remote'] = linked({ state: 'connecting' });
  await p.button('Use this computer').onclick();
  assert.ok(p.onPage(p.focused()) && !p.button('Use this computer'));
});

test('without an account service the dialog says so and offers nothing', async () => {
  const p = page({ '/api/remote': { available: false } });
  await R.open();
  assert.match(p.text(), /Remote access is not available in this build\./);
  assert.ok(!p.find('form') && !p.button('Unlink'));
});

test('signing out ends the account session and goes to the relay', async () => {
  const p = page({ '/api/logout': { ok: true, home: 'https://relay.test/' } });
  globalThis.location = 'https://abcdefghij.relay.test/';
  await R.signOut();
  assert.deepEqual(p.calls, [['/api/logout', {}]]);
  assert.equal(globalThis.location, 'https://relay.test/');
});

test('in the app, a computer\'s page opens the dialog as Servers, with a way back focused first', async () => {
  const via = linked({ state: 'online' }, { via_relay: true, home: 'https://relay.test/' });
  let p = page({ '/api/remote': via });
  let back = 0;
  await R.open({ back: () => back++ });
  assert.equal(p.title(), 'Servers');
  assert.equal(p.dialog.attrs['aria-label'], 'Servers');
  assert.equal(p.focused(), p.button('All servers'));
  assert.ok(p.button('Sign out') && p.button('Unlink'));
  p.button('All servers').onclick();
  assert.equal(back, 1);

  p = page({ '/api/remote': new Error('The agent did not answer.') });
  await R.open({ back: () => back++ });
  assert.match(p.text(), /The agent did not answer\./);
  assert.ok(p.button('All servers'), 'never stuck on a computer\'s page');

  p = page({ '/api/remote': via });
  await R.open();
  assert.equal(p.title(), 'Remote access');
  assert.ok(!p.button('All servers'));
});

test('not linked: "All servers" is focused first when there is a way back, else the code field', async () => {
  const routes = { '/api/remote': { available: true, via_relay: false, status: { state: 'not_linked' } } };
  let p = page(routes);
  await R.open({ back: () => {} });
  assert.equal(p.focused(), p.button('All servers'));
  p = page(routes);
  await R.open();
  assert.equal(p.focused(), p.find('input'));
});

test('Sign out is in the dialog only through the relay', async () => {
  let p = page({ '/api/remote': linked({ state: 'online' }, { via_relay: true, home: 'https://relay.test/' }), '/api/logout': { home: 'https://relay.test/' } });
  globalThis.location = 'https://abcdefghij.relay.test/';
  await R.open();
  await p.button('Sign out').onclick();
  assert.deepEqual(p.calls.at(-1), ['/api/logout', {}]);
  assert.equal(globalThis.location, 'https://relay.test/');

  p = page({ '/api/remote': linked({ state: 'online' }) });
  await R.open();
  assert.ok(!p.button('Sign out'));
});

/* The page's own api(), run against a fake network. */
function pageApi({ tauri = false, last = null, storage = 'works', status = 401, page = false, lost } = {}) {
  const code = app.slice(app.indexOf('let reloading = false'), app.indexOf('let listed = '));
  assert.ok(code.includes('async function api('), 'the 401 handling sits with api()');
  const log = { reloads: 0, toasts: [], stored: [] };
  const context = {
    pageMode: tauri ? 'bundled' : 'web',
    invoke: async () => { if (lost) throw lost; return { status, body: { error: 'no' } }; },
    fetch: async () => { if (lost) throw lost; return { ok: false, status, statusText: page ? '' : 'x', json: async () => { if (page) throw new SyntaxError('<h1>'); return { error: 'no' }; } }; },
    cdashBackoff: globalThis.cdashBackoff,
    cdashSites: { loaded: () => [] },
    sessionStorage: storage === 'works'
      ? { getItem: () => (last === null ? null : String(last)), setItem: (k, v) => log.stored.push([k, v]) }
      : { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } },
    location: { reload: () => { log.reloads++; } },
    toast: (msg, action) => log.toasts.push([msg, action]),
    Date,
  };
  runInNewContext(`${code}; this.api = api;`, context);
  return { api: context.api, log };
}

test('a 401 from the page\'s fetch reloads it once, however many calls fail together', async () => {
  const { api, log } = pageApi();
  const failed = await Promise.all([api('/api/sessions'), api('/api/hostinfo')].map(p => p.catch(e => e)));
  assert.deepEqual(failed.map(e => e.status), [401, 401], 'the callers still see the error');
  assert.equal(log.reloads, 1);
  assert.equal(log.stored.length, 1, 'the time is kept for the next page');
  assert.deepEqual(log.toasts, []);
});

test('a 401 right after such a reload says so, with a button that reloads', async () => {
  const { api, log } = pageApi({ last: Date.now() - 1000 });
  await api('/api/sessions').catch(() => {});
  assert.equal(log.reloads, 0);
  const [msg, action] = log.toasts[0];
  assert.equal(msg, 'The server still refuses after signing in');
  assert.equal(action.label, 'Sign in again');
  action.run();
  assert.equal(log.reloads, 1);
});

test('a page that cannot keep the time does not reload in a loop', async () => {
  const { api, log } = pageApi({ storage: 'denied' });
  await api('/api/sessions').catch(() => {});
  assert.equal(log.reloads, 0);
  assert.equal(log.toasts[0][0], 'The server still refuses after signing in');
});

test('a failure without a word still says something: the page of a relay without an agent, over HTTP/2', async () => {
  await assert.rejects(pageApi({ status: 503, page: true }).api('/api/kill', { name: 'x' }), { message: 'The agent did not answer.', status: 503 });
});

test('a request that got no answer says so in our words, not in the browser\'s or the app\'s', async () => {
  for (const o of [{ lost: new DOMException('signal timed out', 'TimeoutError') }, { lost: new TypeError('Failed to fetch') }, { tauri: true, lost: 'error sending request for url (http://127.0.0.1:1/api/pin)' }, { tauri: true, lost: 'server not running' }]) {
    await assert.rejects(pageApi(o).api('/api/pin', {}), e => e.message === 'The agent did not answer.' && e.status === undefined, String(o.lost));
  }
});

test('only a 401 over fetch reloads: not Tauri, not a refusal', async () => {
  for (const o of [{ tauri: true }, { status: 403 }, { status: 500 }]) {
    const { api, log } = pageApi(o);
    await api('/api/sessions').catch(() => {});
    assert.equal(log.reloads, 0, JSON.stringify(o));
    assert.deepEqual(log.toasts, [], JSON.stringify(o));
  }
});
