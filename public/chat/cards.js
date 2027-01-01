/* Question and plan cards. Every string comes from the model or a tool, so it
   is shown with textContent, or through cdashMd.render for the plan, which
   escapes first. Same IIFE shape as store.js; document is touched only inside
   functions so node --test can import the pure helpers. */
(function (g) {
  // What is typed or picked outlives the chat being closed, until its card is answered: session -> ask id -> {picks, note, sent, stale}.
  const kept = new Map();
  let ui = new Map();   // those of the open chat
  const stamps = new WeakMap(); let stamp = 0; // answered entries are compared by identity, never by text
  const idOf = e => e ? (stamps.get(e) || (stamps.set(e, ++stamp), stamp)) : 0;
  let drawn = new Map(); // ask id -> {node, sig}, what the box holds

  const pick = (picks, id) => picks[id] || { choices: [], text: '' };
  const complete = (ask, picks) => ask.questions.every(q => { const p = pick(picks, q.id); return p.choices.length > 0 || p.text.trim() !== ''; });
  function frame(ask, picks) {
    const answers = {};
    for (const q of ask.questions) { const p = pick(picks, q.id); answers[q.id] = { choices: [...p.choices], text: p.text.trim() }; }
    return { t: 'answer', id: ask.id, answers };
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function btn(label, onclick, disabled, look = '') {
    const b = el('button', ('btn ' + look).trim(), label);
    b.type = 'button';
    b.disabled = !!disabled;
    b.onclick = onclick;
    return b;
  }

  // `changed` is called after each pick or letter. The card itself stays, with its focus and where it was scrolled to.
  function question(q, u, changed) {
    const box = el('div', 'chat-card-q');
    if (q.header) box.append(el('div', 'chat-card-head', q.header));
    const [title, ...code] = q.code ? q.question.split('\n') : [q.question];  // a permission: the command is under its title
    box.append(el('div', 'chat-card-text', title));
    if (code.length) box.append(el('pre', 'chat-card-code', code.join('\n')));
    const p = u.picks[q.id] ||= { choices: [], text: '' };
    const opts = el('div', 'chat-card-opts'), marks = [];
    for (const o of q.options) {
      const picked = () => p.choices.includes(o.label);
      let b;
      if (q.multi) {
        b = el('label', 'chat-card-opt');
        const cb = el('input');
        cb.type = 'checkbox';
        cb.checked = picked();
        cb.disabled = u.locked;
        cb.onchange = () => { p.choices = [...p.choices.filter(l => l !== o.label), ...(cb.checked ? [o.label] : [])]; changed(); };
        b.append(cb, el('span', '', o.label));
      } else {
        b = el('button', 'chat-card-opt', o.label);
        b.type = 'button';
        b.disabled = u.locked;
        const mark = () => b.setAttribute('aria-pressed', String(picked()));
        marks.push(mark);
        mark();
        b.onclick = () => { p.choices = picked() ? [] : [o.label]; for (const f of marks) f(); changed(); };
      }
      if (o.description) b.append(el('span', 'chat-card-desc', o.description));
      opts.append(b);
    }
    if (q.options.length) box.append(opts);
    if (q.other) {
      const t = el('input', 'chat-card-other');
      t.type = q.secret ? 'password' : 'text';
      t.placeholder = q.code ? 'No, do this instead' : 'Other answer';
      t.setAttribute('aria-label', t.placeholder);
      t.value = p.text;
      t.disabled = u.locked;
      if (q.secret) t.autocomplete = 'off';
      t.oninput = () => { p.text = t.value; changed(); };
      box.append(t);
    }
    return box;
  }

  function card(ask, u, answered, send, again) {
    const root = el('div', 'chat-card');
    const a = answered.get(ask.id);
    const live = a && a !== u.stale ? a : null;
    const gone = live && !live.ok && live.error === 'already answered';
    if (live && !live.ok && !gone) u.sent = false;
    const busy = u.sent && !(live && !live.ok);
    u.locked = busy || gone;
    const fire = f => { if (send(f)) { u.sent = true; u.stale = answered.get(ask.id); again(); } };
    const row = el('div', 'chat-card-actions');
    if (ask.kind === 'plan') {
      const codex = ask.tool === 'codex';
      root.append(el('div', 'chat-card-text', codex ? 'Implement this plan?' : 'Approve this plan?'));
      const plan = el('div', 'chat-card-plan chat-text');
      plan.innerHTML = g.cdashMd.render(ask.plan || ''); // render() escapes everything first
      root.append(plan);
      if (codex) {
        row.append(btn('No', () => fire({ t: 'answer', id: ask.id, choice: 'no' }), busy),
          btn('Yes', () => fire({ t: 'answer', id: ask.id, choice: 'yes' }), busy, 'btn-you'));
      } else {
        const t = el('input', 'chat-card-other');
        t.type = 'text';
        t.placeholder = 'What to change';
        t.setAttribute('aria-label', 'What to change');
        t.value = u.note || '';
        t.disabled = u.locked;
        t.oninput = () => { u.note = t.value; };
        row.append(t, btn('Keep planning', () => fire({ t: 'answer', id: ask.id, choice: 'no', text: (u.note || '').trim() }), busy),
          btn('Approve', () => fire({ t: 'answer', id: ask.id, choice: 'yes' }), busy, 'btn-you'));
      }
    } else {
      const check = () => { go.disabled = u.locked || !complete(ask, u.picks); };
      for (const q of ask.questions) root.append(question(q, u, () => check()));
      const go = btn('Submit', () => fire(frame(ask, u.picks)), false, 'btn-you');
      check();
      row.append(go);
    }
    const note = gone ? 'Already answered' : busy ? 'Sending…' : live && !live.ok ? live.error || 'Could not answer' : '';
    if (note) root.append(el('div', 'chat-card-note', note));
    if (!gone) root.append(row);
    return root;
  }

  // Another chat is on screen, still empty.
  function open(name) {
    if (!kept.has(name)) kept.set(name, new Map());
    ui = kept.get(name);
    drawn = new Map();
    lost();
  }

  // What became of an answer on its way nobody heard: a card that is still open can be answered again.
  function lost() { for (const u of ui.values()) u.sent = false; }

  function render(box, state, send) {
    const asks = state.asks || [];
    // A subagent's chat has none of its session's cards, and does not say that they are answered.
    if (state.heard && !state.sub) for (const id of ui.keys()) if (!asks.some(a => a.id === id)) ui.delete(id);
    for (const [id, d] of drawn) if (!asks.some(a => a.id === id)) { d.node.remove(); drawn.delete(id); }
    // Only a card that changed is drawn anew: another one may be typed in.
    asks.forEach((a, i) => {
      if (!ui.has(a.id)) ui.set(a.id, { picks: {}, note: '', sent: false, stale: null });
      const u = ui.get(a.id), sig = () => `${idOf(state.answered.get(a.id))} ${u.sent}`;
      let d = drawn.get(a.id);
      if (d?.sig !== sig()) {
        d?.node.remove();
        d = { node: card(a, u, state.answered, send, () => render(box, state, send)) };
        d.sig = sig();  // card() takes back `sent` when the answer was refused
        drawn.set(a.id, d);
      }
      if (box.children[i] !== d.node) box.insertBefore(d.node, box.children[i] ?? null);
    });
  }

  g.cdashCards = { open, lost, render, complete, frame, el };
})(typeof globalThis === 'undefined' ? this : globalThis);
