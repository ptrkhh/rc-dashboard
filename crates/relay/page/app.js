/* The "My computers" page: sign in, the list with each computer's state, open, rename, remove,
   add, sign out. What others chose (names, addresses, emails) goes in as text and nothing else.
   A classic script, loaded after the vendored supabase-js and state.js. */
(function (g) {
  const { stateLabel, pendingOpen, renderName, computerUrl, openUrl, healthUrl, explain, GENERIC, DOWN } = g.cdashPage;
  const app = document.querySelector('#app');
  const PENDING = 'cdash-open'; // sessionStorage: an open that waits for a sign-in
  const REFRESH = 5000; // ms between list reads while "Add a computer" is open
  const PROBE = 5000; // ms a computer, or the account service, has to answer before it counts as not reachable
  const CODE_LIFE = 10 * 60 * 1000; // a pairing code works for 10 minutes (the account service does not say when)

  let config; // /config.json: the account service's address and public key
  let db; // the account service
  let timer = null; // the list refresh, running only while "Add a computer" is open
  let stale = false; // the last refresh failed, so the next good one clears its message
  let holder; // the signed-in view's list, add panel and add button
  let addBox;
  let addButton;
  let pairing = null; // the last pairing code, when it stops working and the computers that existed when it was made

  // What the list shows, so a refresh that finds nothing new leaves the buttons alone.
  let shown = '';
  const byId = new Map();
  const stateEls = new Map(); // computer id -> the element that says its state
  const reach = new Map(); // computer id -> did it answer when last asked
  const probing = new Set();

  const el = (tag, text, props) => {
    const e = document.createElement(tag);
    if (text != null) e.textContent = text;
    return Object.assign(e, props);
  };

  /* Two message regions, made once and never re-rendered, so a screen reader announces what is put
     into them: errors in the alert, plain news (a sign-out, an open under way) in the status. */
  const region = role => {
    const r = el('p', '', { className: 'notice' });
    r.setAttribute('role', role);
    return r;
  };
  const alertBox = region('alert');
  const statusBox = region('status');
  const landingAlert = document.querySelector('#landing-alert');
  const landingStatus = document.querySelector('#landing-status');
  const view = el('div'); // the part that is drawn again for each view
  view.append(el('p', 'Loading…'));
  app.textContent = '';
  app.append(el('h1', 'My computers'), alertBox, statusBox, view);

  /* Which view stands, and the two views' message regions. A message goes to the region of the
     view on screen, and all four regions are emptied first, so no old text stays in the view
     behind it. */
  const viewName = () => document.documentElement.dataset.view;
  const LANDING_TITLE = document.title; // the landing page's own title, read before anything changes it
  const setView = v => {
    if (viewName() !== v) document.documentElement.dataset.view = v;
    document.title = v === 'app' ? 'My computers' : LANDING_TITLE;
  };
  setView(viewName()); // the title matches the view from the first moment, whatever the settings do
  // The address as it came, before the account library can change it: `?code=` or `?error=` say
  // the person is coming back from a sign-in, and the view has to decide before it is gone.
  const back = new URLSearchParams(location.search);
  const returned = back.has('code') || back.has('error');
  let stored = false; // was a session stored as the page loaded? read now: the account library drops an ended one
  try { stored = g.cdashBoot.hasSession(Object.keys(localStorage)); } catch { /* storage blocked: there is none */ }
  const quiet = () => { for (const r of [alertBox, statusBox, landingAlert, landingStatus]) r.textContent = ''; };
  const say = text => { quiet(); (viewName() === 'landing' ? landingAlert : alertBox).textContent = text; };
  const tell = text => { quiet(); (viewName() === 'landing' ? landingStatus : statusBox).textContent = text; };

  /* A supabase-js call, whatever happens to it, as `{ data, error, status }`. */
  async function ask(call) {
    try { return await call; } catch (e) { return { data: null, error: e || {}, status: 0 }; }
  }
  /* True when `res` is a failure, now said on the page. A sign-in that has ended is cleared from this
     browser too, or the next load would find it and think it still stands. */
  async function failed(res) {
    const why = explain(res);
    if (!why) return false;
    if (why.signedOut) {
      await ask(db.auth.signOut({ scope: 'local' }));
      signedOut();
      tell(SIGNED_OUT);
    } else say(why.text);
    return true;
  }
  function button(label, action, props) {
    const b = el('button', label, { type: 'button', ...props });
    b.addEventListener('click', async () => {
      b.disabled = true;
      say('');
      try { await action(); } finally { b.disabled = false; }
    });
    return b;
  }
  const group = (...kids) => { const d = el('div', null, { className: 'actions' }); d.append(...kids); return d; };
  const show = (...kids) => { view.textContent = ''; view.append(...kids); };

  function stopRefresh() {
    if (timer !== null) clearInterval(timer);
    timer = null;
  }

  // ---------------------------------------------------------------- sign in

  /* The settings and the account service, loaded once: the page's own start and every sign-in
     press wait on this same answer. */
  const SETTINGS = "This page couldn't load its settings. Reload to try again.";
  const SIGNED_OUT = 'You were signed out. Sign in again to carry on.';
  let readyPromise = null;
  const ready = () => readyPromise ??= (async () => {
    config = await (await fetch('/config.json', { signal: AbortSignal.timeout(PROBE) })).json();
    db = supabase.createClient(config.url, config.key, { auth: { flowType: 'pkce', storage: localStorage } });
  })().catch(e => { readyPromise = null; throw e; }); // the next press asks again

  let signing = false;
  /* One sign-in at a time, however many buttons are pressed. signInWithOAuth only builds a link
     and sends the browser there, so with the service down the person would land on a browser
     error page: ask first, to say so here instead. While it is under way the buttons give a
     sign, as the check can take seconds. */
  async function signIn(provider) {
    if (signing) return;
    signing = true;
    const buttons = document.querySelectorAll('[data-signin]');
    const busy = on => { for (const b of buttons) { b.disabled = on; b.setAttribute('aria-busy', String(on)); } };
    busy(true);
    say('');
    try {
      try { await ready(); } catch { return say(SETTINGS); }
      if (!(await serviceUp())) return say(DOWN);
      // Back to exactly `/`: the account service accepts only exact return addresses.
      await failed(await ask(db.auth.signInWithOAuth({ provider, options: { redirectTo: `https://${location.host}/` } })));
    } finally {
      signing = false;
      busy(false);
    }
  }

  // ---------------------------------------------------------------- signed out

  /* Is the account service answering? Any answer, even a refusal, says it is. */
  async function serviceUp() {
    try {
      const res = await fetch(`${config.url}/auth/v1/settings`, { headers: { apikey: config.key }, signal: AbortSignal.timeout(PROBE) });
      return res.status < 500;
    } catch { return false; }
  }

  /* The short signed-out view is drawn in #app only when an open waits for a sign-in, so its
     buttons are there to press; the landing page stands over an empty app otherwise, holding
     nothing of the account that signed out. The page jumps to the top only when the view really
     changes from the app to the landing page — a stranger who never saw the app keeps their place. */
  function signedOut() {
    stopRefresh();
    shown = '';
    pairing = null; // a code belongs to the account that asked for it
    for (const m of [byId, stateEls, reach, probing]) m.clear();
    const waiting = pendingOpen(sessionStorage.getItem(PENDING) || '');
    const was = viewName();
    setView(waiting ? 'app' : 'landing');
    say('');
    if (waiting) {
      show(
        el('p', 'Sign in to open your computer.'),
        group(button('Sign in with Google', () => signIn('google')), button('Sign in with GitHub', () => signIn('github'))),
      );
    } else show();
    if (viewName() === 'landing' && was === 'app') scrollTo(0, 0);
  }

  // ----------------------------------------------------------------- signed in

  function signedIn(email) {
    setView('app');
    say('');
    holder = el('div');
    addBox = el('section', null, { className: 'add', hidden: true });
    addButton = button('Add a computer', toggleAdd);
    const account = el('section', null, { className: 'account' });
    account.append(
      el('h2', 'Sign out'),
      el('p', 'Signing out closes the sessions it opened on your computers in up to 5 minutes.'),
      group(button('Sign out', () => leave(false))),
      el('p', 'Signing out everywhere signs you out on every device. Every computer ends its sessions in up to 5 minutes.'),
      group(button('Sign out everywhere', () => leave(true))),
    );
    show(el('p', `Signed in as ${email}`, { className: 'who' }), holder, group(addButton), addBox, account);
  }

  /* Both sign-outs tell the computers first: only a sign-in that is marked ended makes them
     drop its sessions. If they cannot be told, this browser stays signed in, so nothing is
     left open behind a person who thinks they have left. */
  async function leave(everywhere) {
    if (await failed(await ask(db.rpc(everywhere ? 'sign_out_everywhere' : 'sign_out')))) return;
    if (await failed(await ask(db.auth.signOut({ scope: everywhere ? 'global' : 'local' })))) return;
    sessionStorage.removeItem(PENDING);
    signedOut();
    tell(everywhere
      ? 'You are signed out everywhere. Your computers end all their sessions in up to 5 minutes.'
      : 'You are signed out. Your computers close the sessions this sign-in opened in up to 5 minutes.');
  }

  // ------------------------------------------------------------------ the list

  async function reachable(c) {
    const url = healthUrl(c.address, location.host);
    if (!url) return false;
    try {
      // No cookies. Only a computer itself adds the header that lets this page read the answer,
      // so the relay's "not connected" page fails here and reads as not reachable.
      const res = await fetch(url, { mode: 'cors', credentials: 'omit', signal: AbortSignal.timeout(PROBE) });
      return res.ok;
    } catch { return false; }
  }
  function paint(id) {
    const s = stateEls.get(id);
    if (!s) return;
    const label = reach.has(id) ? stateLabel(byId.get(id), reach.get(id), Date.now()) : 'Checking…';
    s.textContent = label;
    s.className = `state ${label.split(/[ ,…]/)[0].toLowerCase()}`;
  }
  function probe(c) {
    if (probing.has(c.id)) return;
    probing.add(c.id);
    reachable(c).then(ok => { probing.delete(c.id); reach.set(c.id, ok); paint(c.id); });
  }

  /* A tap on a computer: its own address, where it signs the person in or sends them to `/open`.
     The code is not asked for here, so a tap on a computer that is already signed in costs none. */
  function goTo(c) {
    const url = computerUrl(c.address, location.host);
    if (!url) return say(GENERIC);
    location.assign(url);
  }

  function draw(list) {
    byId.clear();
    stateEls.clear();
    holder.textContent = '';
    if (!list.length) { holder.append(el('p', 'You have no computers yet.')); return; }
    const ul = el('ul', null, { className: 'computers' });
    for (const c of list) {
      byId.set(c.id, c);
      const name = el('span', null, { className: 'name' });
      renderName(name, c.name);
      const state = el('span', null, { className: 'state' });
      stateEls.set(c.id, state);
      const act = (label, action) => {
        const b = button(label, action);
        b.setAttribute('aria-label', `${label} ${c.name}`);
        return b;
      };
      const li = el('li');
      li.append(name, state, group(
        act('Open', () => goTo(c)),
        act('Rename', () => rename(c)),
        act('Remove', () => remove(c)),
      ));
      ul.append(li);
      paint(c.id);
    }
    holder.append(ul);
  }

  /* Reads the list and draws it if it changed. True when the list was read. */
  async function refresh() {
    const res = await ask(db.from('computers').select('id,name,address,created_at,last_seen'));
    if (explain(res)) { stale = true; await failed(res); return false; }
    if (stale) { stale = false; say(''); }
    const list = [...(res.data || [])].sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1));
    // A computer that was not there when the code was made has linked, and may have used it up.
    if (pairing && list.some(c => !pairing.ids.has(c.id))) {
      pairing = null;
      if (timer !== null) {
        closeAdd(); // the panel must not go on showing a code that no longer works
        tell('A new computer appeared in your list. Choose "Add a computer" for a fresh code.');
      }
    }
    const now = JSON.stringify(list);
    if (now !== shown) { shown = now; draw(list); }
    list.forEach(probe);
    return true;
  }

  async function rename(c) {
    const name = prompt('Name for this computer', c.name);
    if (name === null) return;
    if (!(await failed(await ask(db.from('computers').update({ name }).eq('id', c.id))))) await refresh();
  }

  async function remove(c) {
    if (!confirm(`Remove "${c.name}" from your account? It can no longer be opened from anywhere. Sessions already open on it keep working for up to 5 minutes. You can add it again later.`)) return;
    if (!(await failed(await ask(db.from('computers').delete().eq('id', c.id))))) await refresh();
  }

  // ---------------------------------------------------------------- add a computer

  function closeAdd() {
    stopRefresh();
    addBox.hidden = true;
    addBox.textContent = '';
    addButton.textContent = 'Add a computer';
  }
  async function toggleAdd() {
    if (timer !== null) return closeAdd();
    // Nothing reads the list while this panel is shut, so a computer may have linked with the code
    // since: read it now, before deciding whether the code can be shown again.
    if (!(await refresh())) return;
    // Each code counts against the account's five unused ones, so one still good is shown again.
    if (!pairing || pairing.expires <= Date.now()) {
      const asked = Date.now(); // the code is made after this moment, so it lasts at least this long
      const ids = new Set(byId.keys()); // the computers there before it: any other has linked since
      const res = await ask(db.rpc('new_pairing_code'));
      if (await failed(res)) return;
      const fresh = res.data && res.data.code;
      if (typeof fresh !== 'string') return say(GENERIC);
      pairing = { code: fresh, expires: asked + CODE_LIFE, ids };
    }
    const { code } = pairing;
    addBox.textContent = '';
    addBox.append(
      el('p', 'On the computer you want to add, run this in a terminal:'),
      el('code', `cdash-agent link ${code}`, { className: 'command' }),
      el('p', "Or type this code into that computer's dashboard (Servers in the app, Remote access in a browser):"),
      el('code', code, { className: 'command' }),
      el('p', 'The code works once and expires in 10 minutes. The computer appears in the list above when it has linked.'),
    );
    addBox.hidden = false;
    addButton.textContent = 'Close';
    timer = setInterval(refresh, REFRESH);
  }

  // ---------------------------------------------------------------------- open

  /* An open that waited for a sign-in (`/open?host=`): asks for a one-time code and sends the
     browser to the computer. The address comes from the account service, never from the page's
     own address. */
  async function open(id, next) {
    const res = await ask(db.rpc('issue_signin_code', { computer: id }));
    if (await failed(res)) return;
    const url = res.data && openUrl(res.data.address, res.data.code, next, location.host);
    if (!url) return say(GENERIC);
    // `replace`: the page that only forwards should not be in the history behind the computer.
    location.replace(url);
  }

  /* It is used up here, so a reload does not open again. */
  async function resume() {
    const wanted = pendingOpen(sessionStorage.getItem(PENDING) || '');
    sessionStorage.removeItem(PENDING);
    if (!wanted) return;
    tell('Opening your computer…');
    await open(wanted.host, wanted.next);
  }

  async function start() {
    try { await ready(); } catch {
      // On the landing page a failed setting stays quiet until someone presses a sign-in button.
      if (viewName() === 'app') { show(); say(SETTINGS); }
      return;
    }
    // `/open?host=<computer id>&next=<path>`: remember it before anything sends the person away to
    // sign in; the return address stays exactly `/`.
    const asked = location.pathname === '/open' ? pendingOpen(location.search) : null;
    if (asked) sessionStorage.setItem(PENDING, new URLSearchParams(asked).toString());
    const got = await ask(db.auth.getSession());
    const session = got.data && got.data.session;
    if (!session) {
      const why = got.error && explain(got);
      signedOut();
      if (why && why.down) say(why.text); // the service-down message goes before both
      else if (returned) {
        say("That sign-in didn't finish. Try again.");
        history.replaceState(null, '', '/'); // or every reload says it again
      } else if (stored && !pendingOpen(sessionStorage.getItem(PENDING) || '')) tell(SIGNED_OUT); // a stored session that has ended
      return;
    }
    signedIn(session.user.email || 'your account');
    await Promise.all([resume(), refresh()]);
  }

  // The landing page's sign-in buttons, in its header and in the setup steps.
  // They ship disabled: a press before this script runs would do nothing.
  for (const b of document.querySelectorAll('[data-signin]')) {
    b.addEventListener('click', () => signIn(b.dataset.signin));
    b.disabled = false;
  }

  start().catch(() => { show(); say(GENERIC); });
})(typeof globalThis === 'undefined' ? this : globalThis);
