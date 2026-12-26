/* The "Remote access" dialog: link this computer to an account, see where it
   stands, unlink it. Everything the agent says goes in as text, never markup.
   A classic script loaded before app.js, which hands it the page's `api()` and what shows the dialog. */
(function (g) {
  function describe(s) {
    if (!s) return 'Remote access is not available in this build.';
    switch (s.state) {
      case 'not_linked': return 'This computer is not linked to an account.';
      case 'other_agent': return 'Remote access is handled by another agent on this machine.';
      case 'connecting': return 'Connecting to the relay…';
      case 'online': return 'Online: this computer can be opened at its address.';
      case 'replaced_elsewhere': return 'Remote access is off here because another copy of this computer took over its address.';
      case 'error': return s.reason;
      default: return 'Remote access is in a state this page does not know.';
    }
  }

  const $ = s => document.querySelector(s);
  const api = (...a) => g.cdashRemote.api(...a);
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
  const message = () => { const m = el('p', '', { className: 'setup-note' }); m.setAttribute('role', 'alert'); return m; };

  let recheck;
  let back; // the app's way back to its server list, when this page is a computer's in the app
  /* A page of the dialog: what is said, then the buttons. `root` is the form, if it is one. */
  function render(said, buttons, root = el('div')) {
    clearTimeout(recheck);
    if (back) buttons = [el('button', 'All servers', { type: 'button', className: 'btn', onclick: back }), ...buttons];
    const main = el('div', null, { className: 'setup-body', tabIndex: -1 });
    const foot = el('div', null, { className: 'dialog-foot' });
    main.append(...said);
    foot.append(...buttons);
    root.append(main, foot);
    $('#remote-body').textContent = '';
    $('#remote-body').append(root);
    // The button that was pressed is gone with the old view. Focus goes to the first button that
    // is no danger, else to the view itself, so that a second Enter cannot unlink.
    (buttons.find(b => !/btn-danger/.test(b.className)) ?? main).focus();
  }
  const lede = t => el('p', t, { className: 'setup-lede' });

  function unlinked(code = '') {
    const msg = message();
    const input = el('input', null, { value: code, className: 'cb-dir rename-input', autocomplete: 'off', spellcheck: false });
    input.setAttribute('aria-label', 'Pairing code');
    const go = el('button', 'Check code', { type: 'submit', className: 'btn btn-primary' });
    const form = el('form');
    form.onsubmit = e => {
      e.preventDefault();
      return run(go, msg, async () => {
        const code = input.value.trim();
        confirmLink(code, (await api('/api/remote/code', { code })).email);
      });
    };
    render([lede('Enter a pairing code from your account to link this computer to it.'), input, msg], [go], form);
    if (!back) input.focus(); // with a way back, render() has focused it
  }

  function confirmLink(code, email) {
    const msg = message();
    render([lede(`Link this computer to ${email}?`), msg], [
      button('Cancel', '', msg, async () => unlinked(code)),
      button('Link', 'btn-primary', msg, async () => { await api('/api/remote/link', { code }); await show(); }),
    ]);
  }

  function linked(st) {
    const msg = message();
    const replaced = st.status?.state === 'replaced_elsewhere';
    const leave = async () => {
      try { await api('/api/remote/unlink', {}); }
      // Through the relay the answer travels the connection that was just ended: it is lost
      // (no status), or the relay answers its "not connected" page, a 503 without the agent's
      // JSON. Either way the unlink happened.
      catch (e) { if (!(st.via_relay && (e.status === undefined || (e.status === 503 && !e.data?.error)))) throw e; }
      if (st.via_relay) g.location = st.home;
      else await show();
    };
    const ask = async () => {
      const m = message();
      render([lede('This cuts your own connection. Only someone with another way in can link this computer again.'), m], [
        button('Cancel', '', m, async () => linked(st)),
        button('Unlink', 'btn-danger', m, leave),
      ]);
    };
    render([lede(st.address), lede(st.owner_email), lede(describe(st.status)), msg], [
      ...(replaced ? [button('Use this computer', 'btn-primary', msg, async () => { await api('/api/remote/use-here', {}); await show(); })] : []),
      ...(st.via_relay ? [button('Sign out', '', msg, signOut)] : []),
      button('Unlink', 'btn-danger', msg, st.via_relay ? ask : leave),
    ]);
    // The tunnel comes up a moment after Link: look again while the dialog is open.
    if (st.status?.state === 'connecting') recheck = setTimeout(() => $('#remote').open && show(), 2000);
  }

  async function show() {
    let st;
    try { st = await api('/api/remote'); }
    catch (e) { return render([lede(e.message)], []); }
    if (!st.available) return render([lede(describe(null))], []);
    if (st.address) linked(st); else unlinked();
  }

  /* In the app, a computer's page passes `back`: the dialog then is that computer's entry in the server list. */
  async function open({ back: way } = {}) {
    back = way;
    const dlg = $('#remote');
    const title = back ? 'Servers' : 'Remote access';
    $('#remote-title').textContent = title;
    dlg.setAttribute('aria-label', title);
    if (!dlg.open) g.cdashRemote.show();
    await show();
  }

  /* Through the relay the visitor has an account session, and this ends it. */
  async function signOut() {
    g.location = (await api('/api/logout', {})).home;
  }

  g.cdashRemote = { describe, open, signOut, api: null, show: null };
})(typeof globalThis === 'undefined' ? this : globalThis);
