/* The app's server list: this device and its link to an account, the
   account's computers, signing in.
   Only the app's own page has it; a computer's page gets a button that
   opens that computer's entry, with a way back to the list.
   What the account service says goes in as text, never markup. A classic
   script loaded after remote.js (for `cdashRemote.describe`) and before
   app.js, which hands it the app's `invoke`, `api`, `poll` and `icon`. */
(function (g) {
  /* Where the page runs: `web` in a browser, `bundled` as the app's own page,
     `remote` as a computer's page opened in the app. */
  function pageMode({ isTauri, protocol, hostname }) {
    if (!isTauri) return 'web';
    return protocol === 'tauri:' || hostname === 'tauri.localhost' ? 'bundled' : 'remote';
  }

  const CODE_LIFE = 10 * 60 * 1000; // a pairing code works for 10 minutes (the account service does not say when)
  const AGENT_WAIT = 3000; // how long the list waits for this device's agent before it shows without its answer

  const $ = s => document.querySelector(s);
  const call = async (cmd, args) => {
    try { return await g.cdashServers.invoke(cmd, args); }
    // invoke rejects with the command's Err(String), not an Error.
    catch (e) { throw new Error(String(e?.message ?? e)); }
  };
  const el = (tag, text, props) => {
    const e = document.createElement(tag);
    if (text != null) e.textContent = text;
    return Object.assign(e, props);
  };

  /* Runs `fn` for a button. Why it could not goes into `msg`, and the button
     comes back for another try. */
  async function run(btn, msg, fn) {
    btn.disabled = true;
    msg.textContent = '';
    try { await fn(); } catch (e) { msg.textContent = e.message; btn.disabled = false; }
  }
  function button(label, cls, msg, fn) {
    const b = el('button', label, { type: 'button', className: 'btn ' + cls });
    b.onclick = () => run(b, msg, fn);
    return b;
  }
  /* An icon-only button, as on the home screen's Running cards. The icon's
     markup comes from the app, so this file never parses any. */
  function iconButton(icon, cls, verb, name, msg, fn) {
    const b = el('button', null, { type: 'button', className: 'action ' + cls, title: verb });
    b.setAttribute('aria-label', `${verb} ${name}`);
    b.append(g.cdashServers.icon(icon));
    b.onclick = () => run(b, msg, fn);
    return b;
  }
  const message = () => { const m = el('p', '', { className: 'setup-note' }); m.setAttribute('role', 'alert'); return m; };
  const api = (...a) => g.cdashServers.api(...a);
  const lede = t => el('p', t, { className: 'setup-lede' });
  const group = (...bs) => { const d = el('div', null, { className: 'server-group' }); d.append(...bs); return d; };
  const row = (name, bs, beside) => {
    const d = el('div', null, { className: 'server-row' }), n = el('span', name, { className: 'server-name' });
    if (beside) n.append(' ', beside);
    d.append(n, group(...bs));
    return d;
  };

  let state = null; // the last servers_state
  let ready = Promise.resolve(); // settles once the page has read it on load
  let view = 0; // counts views, so a late answer does not replace a newer one
  let pairing = null; // the last pairing code, when it stops working, and the computers there when it was made
  let signing = 0; // the latest sign-in: the app cancels an older one when a newer one starts
  let recheck; // looks at this device again while it connects

  /* A view of the dialog: what is said, then the buttons. Focus moves into it,
     to `focus`, else the first button that is no danger, else the view. */
  function render(said, buttons, { root = el('div'), focus } = {}) {
    clearTimeout(recheck);
    view++;
    const main = el('div', null, { className: 'setup-body', tabIndex: -1 });
    const foot = el('div', null, { className: 'dialog-foot' });
    main.append(...said);
    foot.append(...buttons);
    root.append(main, foot);
    $('#servers-body').textContent = '';
    $('#servers-body').append(root);
    // Closing shows the dashboard behind, which is this device's: with no agent here there is none.
    $('#servers-close').hidden = !closable();
    (focus ?? buttons.find(b => !/btn-danger/.test(b.className)) ?? main).focus();
  }
  const closable = () => !!state?.local;

  async function useHere() {
    await call('local_choose');
    state.local = true;
    $('#servers').close();
    // The dashboard behind may have stopped asking its agent; on a phone or Windows it now offers the setup.
    g.cdashServers.poll();
  }

  function list(st, note, dev) {
    const msg = message();
    const said = note ? [lede(note)] : [];
    let first;
    said.push(el('h3', 'This device', { className: 'server-head' }));
    if (st.local) {
      first = button('Open', 'btn-primary', msg, useHere);
      const remove = button('Remove', 'btn-danger', msg, async () => { await call('local_remove'); await show(); });
      said.push(row('This device', [first, ...(st.inproc ? [] : [remove])]));
      if (dev) said.push(...linkLines(st, dev));
    } else {
      first = button('Use this device', 'btn-primary', msg, useHere);
      said.push(lede('Run the agent on this device and open it here.'), group(first));
    }
    said.push(el('h3', 'My computers', { className: 'server-head' }));
    if (!st.available) said.push(lede('Signing in is not available in this build.'));
    else if (!st.email) said.push(lede('Sign in to open your computers from anywhere.'), group(signIn('google', 'Sign in with Google', msg), signIn('github', 'Sign in with GitHub', msg)));
    else {
      if (!st.computers.length) said.push(lede('No computers yet.'));
      const here = dev?.address?.split('.')[0]; // the account lists a computer by the first part of its address
      for (const c of st.computers) {
        said.push(row(here && c.address === here ? `${c.name} (this device)` : c.name,
          [button('Open', 'btn-primary', msg, () => opening(c)), iconButton('x', 'danger', 'Remove', c.name, msg, async () => remove(c))],
          iconButton('pencil', 'ghost', 'Rename', c.name, msg, async () => rename(c))));
      }
      said.push(group(button('Add a computer', '', msg, add)), lede(`Signed in as ${st.email}`),
        group(button('Sign out', '', msg, async () => {
          await call('account_sign_out'); pairing = null;
          // shortcut: the list under the title, or an older app's strip, is emptied and not rebuilt; strip.js does that on the next page load.
          g.cdashPanel?.servers(null);
          $('#cdash-strip')?.remove();
          await show();
        })));
    }
    said.push(msg);
    render(said, [], { focus: first });
    if (st.local && dev?.status?.state === 'connecting') recheck = setTimeout(() => $('#servers').open && show(), 2000);
    return msg;
  }

  /* What this device's agent says about its link to an account, as lines under its row. */
  function linkLines(st, dev) {
    const { describe } = g.cdashRemote;
    if (dev.error) return [lede(dev.error)];
    if (!dev.available) return [lede(describe(null))];
    const s = dev.status, msg = message(); // its own, so what the agent refuses shows here and not at the end of the list
    if (dev.address) {
      const act = path => async () => { await api(path, {}); await show(); };
      return [lede(`${dev.address}, linked to ${dev.owner_email}`), lede(describe(s)), group(
        ...(s?.state === 'replaced_elsewhere' ? [button('Use this computer', 'btn-primary', msg, act('/api/remote/use-here'))] : []),
        button('Unlink', 'btn-danger', msg, act('/api/remote/unlink')),
      ), msg];
    }
    if (s?.state === 'other_agent') return [lede(describe(s))];
    const input = el('input', null, { className: 'cb-dir rename-input', autocomplete: 'off', spellcheck: false });
    input.setAttribute('aria-label', 'Pairing code');
    const go = el('button', 'Check code', { type: 'submit', className: 'btn' });
    const form = el('form');
    form.onsubmit = e => {
      e.preventDefault();
      return run(go, msg, async () => { const code = input.value.trim(); linking((await api('/api/remote/code', { code })).email, code); });
    };
    form.append(group(input, go));
    return [lede(describe(s)), ...(st.email
      ? [group(button('Add this computer', '', msg, async () => linking(st.email))), lede('Or enter a pairing code:')]
      : [lede('Enter a pairing code from your account to link this computer to it.')]), form, msg];
  }

  /* Asks whether to link this computer to `email`. Without a `typed` code the account makes one
     on the first Link, and a retry in this view sends the same one, unless the agent called it
     bad (400): a made code is then made again, a typed one is sent as it was. */
  function linking(email, typed) {
    const msg = message();
    let code = typed;
    render([lede(`Link this computer to ${email}?`), msg], [
      button('Cancel', '', msg, show),
      button('Link', 'btn-primary', msg, async () => {
        if (!code) code = await call('account_pairing_code');
        try { await api('/api/remote/link', { code }); }
        catch (e) { if (e.status === 400) code = typed; throw e; }
        await show();
      }),
    ]);
  }

  function signIn(provider, label, msg) {
    const b = el('button', label, { type: 'button', className: 'btn' });
    b.onclick = async () => {
      const me = ++signing;
      msg.textContent = 'Finish signing in in your browser.';
      try { await call('account_sign_in', { provider }); }
      catch (e) { if (me === signing) msg.textContent = e.message; return; }
      if (me === signing) await show();
    };
    return b;
  }

  function rename(c) {
    const msg = message();
    const input = el('input', null, { value: c.name, className: 'cb-dir rename-input', autocomplete: 'off', spellcheck: false });
    input.setAttribute('aria-label', 'Name for this computer');
    const save = el('button', 'Save', { type: 'submit', className: 'btn btn-primary' });
    const form = el('form');
    form.onsubmit = e => {
      e.preventDefault();
      return run(save, msg, async () => { await call('account_rename', { id: c.id, name: input.value.trim() }); await show(); });
    };
    render([input, msg], [button('Cancel', '', msg, show), save], { root: form, focus: input });
  }

  function remove(c) {
    const msg = message();
    render([lede(`Remove "${c.name}" from your account? It can no longer be opened from anywhere. Sessions already open on it keep working for up to 5 minutes. You can add it again later.`), msg], [
      button('Cancel', '', msg, show),
      button('Remove', 'btn-danger', msg, async () => { await call('account_remove', { id: c.id }); await show(); }),
    ]);
  }

  async function add() {
    // Each code counts against the account's five unused ones, so one still good is shown again.
    if (!pairing || pairing.expires <= Date.now()) {
      const asked = Date.now(); // the code is made after this moment, so it lasts at least this long
      const ids = new Set(state.computers.map(c => c.id));
      pairing = { code: await call('account_pairing_code'), expires: asked + CODE_LIFE, ids };
    }
    const msg = message();
    const code = t => el('pre', t, { className: 'setup-script', tabIndex: 0 });
    render([
      lede('On the computer you want to add, run this in a terminal:'), code(`cdash-agent link ${pairing.code}`),
      lede("Or type this code into that computer’s dashboard (Servers in the app, Remote access in a browser):"), code(pairing.code), msg,
    ], [button('Done', 'btn-primary', msg, show)]);
  }

  /* Opens computer `c` in the app. On success the app navigates away from this page.
     Modal while it runs; on failure the error sits in the open, non-modal dialog,
     so the tabs above stay usable. */
  async function opening(c) {
    toModal();
    render([lede(`Opening ${c.name}…`)], []);
    const mine = view;
    try { await call('computer_open', { id: c.id }); }
    catch (e) {
      const dlg = $('#servers');
      if (!dlg.open || mine !== view) return; // closed, or a newer view took over
      dlg.close();
      dlg.show();
      const msg = message();
      render([lede(e.message), msg], [button('Retry', 'btn-primary', msg, () => opening(c)), button('All servers', '', msg, open)]);
    }
  }

  /* This device's agent on remote access, or why it did not say. It gets AGENT_WAIT, then counts as an error. */
  async function askAgent() {
    let timer;
    const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error('This device’s agent did not answer.')), AGENT_WAIT); });
    try { return (await Promise.race([api('/api/remote'), late])) ?? {}; }
    catch (e) { return { error: e.message }; }
    finally { clearTimeout(timer); }
  }

  /* Shows the list: the app's servers_state and this device's agent first, then, signed in,
     once more when the account's computers differ from what the app had. */
  async function show(note) {
    const mine = ++view; // a view rendered since, or a newer list, has the person's attention
    let st;
    try { st = await call('servers_state'); }
    catch (e) { return render([lede(e.message)], []); }
    state = st;
    // With no agent here there is nothing to ask. An agent that does not answer is said in the list, not instead of it.
    const dev = st.local ? await askAgent() : null;
    if (mine !== view) return;
    const msg = list(st, note ?? st.notice, dev);
    if (!st.email) return;
    const v = view;
    let failed = '';
    try { await call('account_refresh'); } catch (e) { failed = e.message; }
    try { st = await call('servers_state'); } catch { return; }
    // A computer that was not there when the code was made has linked, and may have used it up.
    if (pairing && st.computers.some(c => !pairing.ids.has(c.id))) pairing = null;
    if (v !== view) return; // the person moved on, and the next list shows what came back
    const changed = JSON.stringify([st.email, st.computers]) !== JSON.stringify([state.email, state.computers]);
    state = st;
    if (changed) list(st, failed || note, dev);
    else if (failed) msg.textContent = failed;
  }

  /* The modal transition shared by `open()` and `opening()`: an already modal
     dialog stays, a non-modal one is closed first (the native dialog throws
     when either show method meets the other mode). */
  function toModal() {
    const dlg = $('#servers');
    try { if (dlg.matches(':modal')) return; } catch {} // :modal throws on WebViews older than Chrome 105; closing then showModal() is right there
    if (dlg.open) dlg.close();
    dlg.showModal();
  }

  async function open(note) {
    toModal();
    await show(note);
  }
  function close() { if (closable()) $('#servers').close(); }

  /* The app's own page on load: back to the computer open last time, or the
     list when there is no dashboard on this device to show. A tab's hash
     (`#local`, `#open=…`) names the server to act on instead. */
  async function boot() {
    const hash = g.location.hash;
    const tabbed = isTab(hash);
    if (tabbed || hash === '#servers' || hash === '#signin') g.history.replaceState(null, '', g.location.pathname + g.location.search);
    let st;
    ready = call('servers_state').then(s => { state = st = s; }, () => {});
    await ready;
    if (!st) return;
    if (tabbed) return tab(hash);
    if (hash === '#signin') return open('Sign in again to open your computers.');
    const last = st.computers.find(c => c.id === st.current);
    if (hash !== '#servers' && last) return opening(last);
    // servers_state says a notice only once, and it was this read.
    if (hash === '#servers' || !st.local) return open(st.notice ?? undefined);
  }

  const isTab = hash => hash === '#local' || hash.startsWith('#open=');

  /* Follows a tab: `#local` picks This device, `#open=<id>` opens that
     computer. An id the list does not know shows the list instead. */
  function tab(hash) {
    if (hash === '#local') return state.local ? useHere() : open();
    // Comparing the encoded form means a malformed `%` in the hash cannot throw.
    const c = state.computers.find(c => '#open=' + encodeURIComponent(c.id) === hash);
    return c ? opening(c) : open();
  }

  /* Whether this device's dashboard is what the page shows, so its setup may open over it. */
  async function dashboardShown() {
    await ready;
    return state ? state.local && !$('#servers').open : true;
  }

  /* The header button: the list on the app's own page, this computer's entry in it from a computer's. */
  function start(mode) {
    if (mode === 'web') return;
    const sw = $('#server-switch');
    sw.hidden = false;
    sw.onclick = () => (mode === 'bundled' ? open() : g.cdashRemote.open({ back: () => call('servers_open').catch(() => {}) }));
    if (mode === 'bundled') {
      // A tab tapped while this page is live only changes the hash; a fresh load with one goes through boot().
      g.addEventListener('hashchange', async () => {
        const hash = g.location.hash;
        if (!isTab(hash)) return;
        g.history.replaceState(null, '', g.location.pathname + g.location.search);
        await ready;
        // The app's list may be newer than the one boot read, and a stale local
        // flag must never re-enable a removed device, so the fresh state goes first.
        let fresh;
        try { fresh = await call('servers_state'); }
        catch (e) { return open(e.message); }
        state = fresh;
        return tab(hash);
      });
      return boot();
    }
  }

  g.cdashServers = { pageMode, start, open, close, dashboardShown, invoke: null, api: null, poll: null, icon: null };
})(typeof globalThis === 'undefined' ? this : globalThis);
