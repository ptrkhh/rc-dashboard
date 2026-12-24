/* The slash menu, the header chip and the session settings. Command names,
   descriptions, hints, model labels and agent names come from tools, so they
   reach the page only through textContent (cdashCards.el) or app.js's
   dropdown, which escapes them. document is touched only inside functions so
   node --test can import filter and changes. */
(function (g) {
  const $ = s => document.querySelector(s);
  const el = (...a) => g.cdashCards.el(...a);
  const MAX = 50;
  // Every tool gets it: chat answers it in the side sheet (cdashSheets), never in the session.
  const BTW = { name: 'btw', description: 'Ask aside: answered in a side sheet, never added to the conversation', hint: '<question>' };
  // A model goes first: the agent checks an effort or variant against the model it has by then.
  const ORDER = ['model', 'effort', 'variant', 'agent', 'plan'];
  // draft: the settings edited since the dialog opened; queue: what Apply still has to send.
  const ui = { send: null, get: null, asked: false, sel: 0, closed: false, list: [], draft: {}, queue: null, failed: '', sentReply: null, sheetSig: '', dd: null };

  // "/co" lists commands starting with "co"; once arguments start the menu closes.
  function filter(commands, text) {
    const m = /^\/(\S*)$/.exec(text);
    if (!m) return [];
    const p = m[1].toLowerCase();
    return commands.filter(c => c.name.toLowerCase().startsWith(p)).slice(0, MAX);
  }

  const askMenu = () => { if (ui.send({ t: 'menu' })) ui.asked = true; };

  function complete(c) {
    const input = $('#chat-input');
    input.value = '/' + c.name + ' ';
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new Event('input')); // the composer resizes and re-reads its mode
    input.focus();
  }

  function renderList(s) {
    const box = $('#chat-menu');
    const text = $('#chat-input').value;
    const typing = !!s && !ui.closed && /^\/\S*$/.test(text);
    ui.list = typing && s.menu ? filter([BTW, ...s.menu.commands], text) : [];
    ui.sel = Math.min(ui.sel, Math.max(0, ui.list.length - 1));
    box.textContent = '';
    box.hidden = !(ui.list.length || (typing && !s.menu));
    $('#chat-input').setAttribute('aria-expanded', String(!box.hidden));
    if (typing && !s.menu) box.append(el('div', 'chat-menu-note', 'Loading…'));
    ui.list.forEach((c, i) => {
      const item = el('div', 'chat-menu-item');
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(i === ui.sel));
      item.append(el('span', 'chat-menu-name', '/' + c.name));
      if (c.hint) item.append(el('span', 'chat-menu-hint', c.hint));
      if (c.description) item.append(el('span', 'chat-menu-desc', c.description));
      item.onmousedown = e => e.preventDefault(); // keep the composer focused
      item.onclick = () => complete(c);
      box.append(item);
    });
    box.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }

  // The session's settings as the pickers name them: Claude reports a model by its ID, its menu lists aliases.
  function current(s) {
    const cur = s.settings || {};
    const model = s.menu?.models.find(x => x.value === cur.model || x.model === cur.model);
    return { model: model ? model.value : cur.model ?? null, effort: cur.effort ?? null, variant: cur.variant ?? '', agent: cur.agent ?? null, plan: cur.plan === true };
  }

  // What Apply sends, in ORDER: the edits that differ from the session.
  function changes(s, draft) {
    const cur = current(s);
    return ORDER.filter(k => k in draft && draft[k] !== cur[k]).map(k => [k, draft[k]]);
  }

  const dirty = () => { const s = ui.get(); return !!s && changes(s, ui.draft).length > 0; };
  const levelKey = s => s?.tool === 'opencode' ? 'variant' : 'effort';
  // The efforts, or OpenCode's variants, a model offers.
  function levels(s, value) {
    const m = s.menu.models.find(x => x.value === value);
    return s.tool === 'opencode' ? m?.variants || [] : m?.efforts || s.menu.efforts;
  }

  function edit(k, v) {
    const s = ui.get();
    if (!s?.menu) return;
    ui.draft[k] = v;
    ui.failed = '';
    // An edited effort or variant the new model lacks goes: the agent would refuse it.
    const lk = levelKey(s);
    if (k === 'model' && ui.draft[lk] && !levels(s, v).includes(ui.draft[lk])) delete ui.draft[lk];
    render(s);
  }

  function apply() {
    const s = ui.get();
    if (!s || ui.queue) return;
    ui.queue = changes(s, ui.draft);
    ui.failed = '';
    if (ui.queue.length) next(s); else ui.queue = null;
    render(s);
  }

  // One change at a time: the next goes once the agent answered the last.
  function next(s) {
    const [what, value] = ui.queue[0];
    ui.sentReply = s.setReply;
    if (!ui.send({ t: 'set', what, value })) { ui.queue = null; ui.failed = 'Offline: apply again once connected.'; }
  }

  function step(s) {
    if (!ui.queue || s.setReply === ui.sentReply) return;
    const r = ui.sentReply = s.setReply;
    const [what, value] = ui.queue.shift();
    if (!r?.ok) { ui.failed = r?.error || 'Not saved'; ui.queue = null; return; }
    if (ui.draft[what] === value) delete ui.draft[what];  // unless it was edited again meanwhile
    if (ui.queue.length) next(s); else ui.queue = null;
  }

  // The socket went: the answer to the change in flight went with it.
  function lost() {
    if (!ui.queue) return;
    ui.queue = null;
    ui.failed = 'Connection lost: apply again.';
    render(ui.get());
  }

  // The home screen's dropdowns (app.js), built on first use: app.js loads after this file.
  function pickers() {
    if (ui.dd) return ui.dd;
    const build = (id, label, onChange) => g.cdashDropdown.build($(id), label, [], '', onChange);
    ui.dd = {
      model: build('#chat-set-model', 'Model', v => edit('model', v)),
      level: build('#chat-set-effort', 'Effort', v => edit(levelKey(ui.get()), v)),
      agent: build('#chat-set-agent', 'Agent', v => edit('agent', v)),
    };
    $('#chat-set-plan').addEventListener('change', e => edit('plan', e.target.checked));
    return ui.dd;
  }

  function renderSheet(s) {
    if (!$('#chat-settings').open || !s) return;
    step(s);
    const m = s.menu;
    const sig = JSON.stringify([m && [m.models, m.efforts, m.agents], s.settings, s.tool, s.working, s.waiting, ui.draft, ui.queue, ui.failed]);
    if (sig === ui.sheetSig) return;
    ui.sheetSig = sig;
    $('#chat-set-loading').hidden = !!m;
    $('#chat-set-form').hidden = !m;
    const claude = s.tool === 'claude', opencode = s.tool === 'opencode';
    const busy = claude && (s.working || s.waiting);
    $('#chat-settings-apply').disabled = !m || busy || !!ui.queue || !changes(s, ui.draft).length;
    if (!m) return;
    const dd = pickers();
    const shown = { ...current(s), ...ui.draft };
    // A value the list lacks (a fresh Claude session has no model yet) shows as a dash.
    const fill = (d, items, v) => d.setItems(items, items.some(i => i.value === v) ? v : '—', true);
    fill(dd.model, m.models.map(x => ({ value: x.value, label: x.label || x.value })), shown.model);
    const list = levels(s, shown.model);
    $('#chat-set-effort').hidden = !list.length;
    dd.level.setLabel(opencode ? 'Variant' : 'Effort');
    fill(dd.level, opencode ? [{ value: '', label: 'Default' }, ...list.map(v => ({ value: v, label: v }))]
      : list.map(v => ({ value: v, label: g.cdashDropdown.effortLabel(v) })), shown[levelKey(s)]);
    $('#chat-set-agent').hidden = !opencode;
    if (opencode) fill(dd.agent, m.agents.map(a => ({ value: a.value, label: a.label || a.value })), shown.agent);
    $('#chat-set-plan-row').hidden = !(claude || s.tool === 'codex');
    $('#chat-set-plan').checked = shown.plan;
    const notes = $('#chat-set-notes');
    notes.textContent = '';
    for (const n of [claude && 'Model and effort also become your default for new Claude sessions.', s.tool === 'codex' && 'Changes apply from the next turn.',
      busy && 'Stop the turn or wait for it to finish to apply.', ui.queue && 'Saving…'])
      if (n) notes.append(el('p', 'chat-set-note', n));
    if (ui.failed) notes.append(el('p', 'chat-set-error', ui.failed));
    notes.hidden = !notes.firstChild;
  }

  function render(s) {
    const chip = $('#chat-chip');
    // Shown for every chat: the dialog also holds Usage, which a session has before any setting.
    const text = s ? cdashChatStore.chipText(s) || 'Settings' : '';
    chip.textContent = text;
    chip.hidden = !text;
    renderList(s);
    renderSheet(s);
  }

  function reset() {
    Object.assign(ui, { asked: false, closed: false, sel: 0, sheetSig: '', list: [], draft: {}, queue: null, failed: '' });
    $('#chat-menu').hidden = true;
    $('#chat-menu').textContent = '';
    $('#chat-input').setAttribute('aria-expanded', 'false');
    for (const id of ['#chat-discard', '#chat-settings']) if ($(id).open) $(id).close();
  }

  function wire(send, getState) {
    ui.send = send;
    ui.get = getState;
    const input = $('#chat-input');
    input.addEventListener('input', () => {
      ui.closed = false;
      ui.sel = 0;
      const s = getState();
      if (s && !s.menu && !ui.asked && /^\/\S*$/.test(input.value)) askMenu();
      renderList(s);
    });
    input.addEventListener('keydown', e => {
      if (e.isComposing || $('#chat-menu').hidden) return;
      const k = e.key;
      if (!ui.list.length && k !== 'Escape') return; // Loading…: only Escape acts
      if (!['ArrowUp', 'ArrowDown', 'Enter', 'Tab', 'Escape'].includes(k)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (k === 'Escape') { ui.closed = true; renderList(getState()); }
      else if (k === 'Enter' || k === 'Tab') complete(ui.list[ui.sel]);
      else { ui.sel = (ui.sel + (k === 'ArrowDown' ? 1 : -1) + ui.list.length) % ui.list.length; renderList(getState()); }
    }, true);
    input.addEventListener('blur', () => { ui.closed = true; renderList(getState()); });
    const dlg = $('#chat-settings'), discard = $('#chat-discard');
    $('#chat-chip').addEventListener('click', () => {
      Object.assign(ui, { draft: {}, queue: null, failed: '', sheetSig: '', sentReply: getState()?.setReply ?? null });
      dlg.showModal();
      history.pushState({ ...history.state, settings: true }, ''); // Android back closes the dialog, not the chat
      askMenu();
      render(getState());
    });
    // Every way out asks first while an edit is not applied: the X, Escape, back.
    const ask = () => { if (!discard.open) discard.showModal(); };
    $('#chat-settings-close').addEventListener('click', () => dirty() ? ask() : dlg.close());
    $('#chat-settings-apply').addEventListener('click', apply);
    // Prevented, Escape leaves the dialog open: an open menu closes on its own (app.js), or the question shows.
    document.addEventListener('keydown', e => {
      if (e.key !== 'Escape' || !dlg.open || discard.open) return;
      if (dlg.querySelector('.cb-menu:not([hidden])')) e.preventDefault();
      else if (dirty()) { e.preventDefault(); ask(); }
    }, true);
    dlg.addEventListener('cancel', e => { if (dirty()) { e.preventDefault(); ask(); } });
    dlg.addEventListener('close', () => { if (history.state?.settings) history.back(); });
    addEventListener('popstate', () => {
      if (!dlg.open || history.state?.settings) return;
      if (!dirty()) { dlg.close(); return; }
      history.pushState({ ...history.state, settings: true }, '');
      if (discard.open) discard.close(); else ask();  // back on the question keeps editing
    });
    $('#chat-discard-keep').addEventListener('click', () => discard.close());
    $('#chat-discard-go').addEventListener('click', () => { ui.draft = {}; ui.queue = null; discard.close(); dlg.close(); });
  }

  g.cdashMenu = { wire, render, reset, lost, filter, changes, dirty };
})(typeof globalThis === 'undefined' ? this : globalThis);
