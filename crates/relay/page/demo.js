// The landing page's live demo: the dashboard's own stylesheets, page structure and, for its main screen,
// its own code (home/sessions.js and home/html.js), over the made-up sessions of demo-state.js. No network.
(() => {
  const box = document.getElementById('demo'), frame = document.getElementById('df');
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  const wait = ms => new Promise(r => setTimeout(r, calm.matches ? 0 : ms));
  const S = globalThis.cdashSessions, H = globalThis.cdashHtml;
  let D, root, demo; // the frame's document and <html>, and the sessions

  /* ---- small helpers ---- */
  const h = (spec, props, ...kids) => {
    const [tag, ...cls] = spec.split('.'), e = document.createElement(tag);
    if (cls.length) e.className = cls.join(' ');
    if (tag === 'button') e.type = 'button';
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v === true ? '' : v);
    }
    e.append(...kids.flat().filter(k => k != null && k !== false));
    return e;
  };
  const dot = (x, y, r) => `M${x - r} ${y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;
  const ICON = {
    more: [5, 12, 19].map(x => dot(x, 12, 2)).join(''), down: 'M6 9l6 6 6-6', search: 'M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM15.5 15.5 20 20', plus: 'M12 5v14M5 12h14', terminal: 'M4 17l6-5-6-5M12 19h8',
    globe: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3.5 9.5h17M3.5 14.5h17M12 3c-5 5.5-5 12.5 0 18M12 3c5 5.5 5 12.5 0 18', back: 'M15 5l-7 7 7 7',
    x: 'M18 6 6 18M6 6l12 12', refresh: 'M21 12a9 9 0 1 1-3-6.7M21 4v5h-5', moon: 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z',
    folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', right: 'M9 6l6 6-6 6', star: 'M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.7l5.9-.9z',
    bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0', cloud: 'M17.5 19H9a7 7 0 1 1 6.7-9h1.8a4.5 4.5 0 1 1 0 9z',
    clip: 'M21 11.5l-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6l7.9-7.9',
  };
  const icon = (name, fill) => {
    const NS = 'http://www.w3.org/2000/svg', s = document.createElementNS(NS, 'svg'), p = document.createElementNS(NS, 'path');
    p.setAttribute('d', ICON[name]); s.append(p);
    const solid = fill || name === 'more';
    for (const [k, v] of Object.entries({ width: 16, height: 16, viewBox: '0 0 24 24', fill: solid ? 'currentColor' : 'none', stroke: solid ? 'none' : 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) s.setAttribute(k, v);
    return s;
  };
  const { effortsFor, effortLabel, MODELS, HOME, FOLDERS, FAVORITES } = globalThis.cdashDemo;
  const of = a => MODELS.filter(m => m[0] === a);
  const favs = new Set(FAVORITES), opened = new Set();
  // The session whose screens are open, and those screens: the terminal and the browser lie on the chat, or on the list.
  let cur = null, stack = [];
  let tab = null, order = [], find = false, query = '', remote = true, notify = true, dark = false, todoOpen = false, allQuiet = false;
  const $ = s => D.querySelector(s);
  const glide = (e, frames, duration, easing = 'cubic-bezier(.2,.8,.2,1)') => calm.matches ? null : e.animate(frames, { duration, easing });

  /* ---- shared pieces ---- */
  // A redraw replaces controls and titles change, so each gets a `data-k` of its session and its role. On the list it is the dashboard's own `data-key`.
  const key = (s, role) => `${s.id}-${role}`;
  // A redraw replaces or moves the focused control: call the result afterwards to put the focus, and the caret, back on it or its twin.
  function hold() {
    const a = D.activeElement, name = ['id', 'data-k', 'data-key', 'aria-label'].find(n => a?.getAttribute(n));
    const from = a?.selectionStart, to = a?.selectionEnd;
    return () => {
      if (D.activeElement === a) return;
      const twin = a.isConnected ? a : name && $(`[${name}="${CSS.escape(a.getAttribute(name))}"]`);
      if (!twin || twin.closest('[inert]')) return;
      twin.focus({ preventScroll: true });
      if (from != null) twin.setSelectionRange(from, to);
    };
  }
  // The dashboard's dropdown: a button-like trigger and a listbox, by mouse or keyboard.
  function dropdown(name, items, value, pick) {
    let i = Math.max(0, items.findIndex(x => x[0] === value));
    const now = h('span.cb-current', null, items[i][1]);
    const list = h('ul.cb-menu', { role: 'listbox', hidden: true }, items.map((x, n) => h('li' + (n === i ? '.on' : ''), { role: 'option', 'aria-selected': String(n === i), onclick: () => choose(n) }, x[1])));
    const trig = h('div.cb-trigger', { role: 'button', tabindex: 0, 'aria-haspopup': 'listbox', 'aria-expanded': 'false', 'aria-label': `${name}: ${items[i][1]}`,
      onclick: () => show(list.hidden), onkeydown: e => {
        if (e.key === 'Escape' && !list.hidden) { e.preventDefault(); show(false); }
        else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); list.hidden ? show(true) : choose(i); }
        else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (list.hidden) return show(true); i = (i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length; mark(); }
      } }, h('span.cb-lead', null, name), now, h('span.cb-caret'));
    const mark = () => [...list.children].forEach((li, n) => li.classList.toggle('active', n === i));
    function show(on) { if (on) closeMenus(); list.hidden = !on; trig.setAttribute('aria-expanded', String(on)); if (on) mark(); }
    function choose(n) { i = n; now.textContent = items[n][1]; trig.setAttribute('aria-label', `${name}: ${items[n][1]}`); [...list.children].forEach((li, k) => { li.className = k === n ? 'on' : ''; li.setAttribute('aria-selected', String(k === n)); }); show(false); trig.focus({ preventScroll: true }); pick(items[n][0]); }
    return h('div.cb-select', null, trig, list);
  }
  function closeMenus(keep) { D.querySelectorAll('.cb-menu:not([hidden])').forEach(m => { if (keep && m.parentElement.contains(keep)) return; m.hidden = true; m.parentElement.querySelector('[aria-expanded]')?.setAttribute('aria-expanded', 'false'); }); }
  function show(d) { const back = hold(); d.addEventListener('close', () => { d.remove(); back(); }); D.body.append(d); d.showModal(); return d; }
  const dialog = (title, body, foot, id) => {
    const d = h('dialog.dialog', { id, 'aria-label': title }, h('div.dialog-body', null,
      h('div.dialog-head', null, h('h2.dialog-title', null, title), h('button.icon-btn', { 'aria-label': 'Close', onclick: () => d.close() }, icon('x'))), body, foot && h('div.dialog-foot', null, foot)));
    return show(d);
  };
  let toasting;
  function toast(text, label, run) {
    const e = $('#toast'); e.replaceChildren(text, ...(label ? [h('button', { onclick: () => { e.classList.remove('show'); run(); } }, label)] : []));
    e.classList.add('show'); clearTimeout(toasting); toasting = setTimeout(() => e.classList.remove('show'), 3500);
  }
  // The first tap asks, the second does it.
  function twice(b, label, confirm, run) {
    let timer;
    const back = () => { clearTimeout(timer); b.classList.remove('armed'); b.textContent = label; };
    b.addEventListener('blur', back);
    b.addEventListener('mousedown', e => { if (b.classList.contains('armed')) e.preventDefault(); }); // Safari would blur it before the second click
    b.addEventListener('click', () => {
      if (b.classList.contains('armed')) return run();
      b.classList.add('armed'); b.textContent = confirm; b.focus(); timer = setTimeout(back, 3000);
    });
    back();
    return b;
  }
  // The small ⋯ menu: { label, run, confirm, danger } or '-'.
  let anchor = null, giveBack;
  function menu(at, items) {
    const box = $('#popup'), r = at.getBoundingClientRect(), { innerWidth: w, innerHeight: high } = frame.contentWindow;
    box.replaceChildren(...items.map(i => {
      if (i === '-') return h('hr');
      const run = () => { shut(); i.run(); };
      const b = h('button' + (i.danger ? '.danger' : ''), { role: 'menuitem', tabindex: -1, onclick: !i.confirm && run }, i.label);
      return i.confirm ? twice(b, i.label, i.confirm, run) : b;
    }));
    at.focus({ preventScroll: true }); giveBack = hold();
    anchor = at; at.setAttribute('aria-expanded', 'true'); box.hidden = $('#popup-veil').hidden = false;
    box.style.left = `${Math.max(8, Math.min(r.right, w - 8) - box.offsetWidth)}px`;
    box.style.setProperty('--y', `${r.bottom + 4 + box.offsetHeight > high - 8 ? Math.max(8, r.top - 4 - box.offsetHeight) : r.bottom + 4}px`);
    box.querySelector('button').focus({ preventScroll: true });
  }
  function shut() {
    if (!anchor) return;
    $('#popup').hidden = $('#popup-veil').hidden = true;
    anchor.setAttribute('aria-expanded', 'false'); anchor = null; giveBack();
  }
  // Up, Down, Home and End in a menu; Left and Right among the tabs. Says which of `all` is next.
  function step(e, all, less, more) {
    const i = all.indexOf(D.activeElement), to = { [less]: i - 1, [more]: (i + 1) % all.length, Home: 0, End: -1 }[e.key];
    return to === undefined ? null : all.at(to);
  }
  /* ---- the main screen ---- */
  function shell() {
    const meter = ([name, pct, note]) => { const u = h('u'); u.style.width = pct + '%'; return h('div.p-meter', null, h('span', null, name), h('b', null, pct + '%'), h('i', { 'aria-hidden': 'true' }, u), h('small', null, note)); };
    const usage = [['Claude', [['Session', 34, 'Resets in 2h 20m'], ['Week', 52, 'Resets in 3 days']]], ['Codex', [['Session', 18, 'Resets in 3h 40m'], ['Week', 27, 'Resets in 5 days']]],
      ['This computer', [['CPU', 23, ''], ['RAM', 42, '13.4 of 32 GB'], ['Disk', 39, '612 GB free'], ['Battery', 92, 'Plugged in']]]];
    const row = (id, name, ic, on, flip) => { const b = h('button.icon-btn', { id, role: 'switch', 'aria-checked': String(on), 'aria-label': name, onclick: () => { const v = flip(); b.setAttribute('aria-checked', String(v)); b.style.color = v ? 'var(--accent-text)' : ''; } }, icon(ic)); if (on) b.style.color = 'var(--accent-text)'; return h('label.more-row', null, b, name); };
    const rows = h('div.cb-menu.more-menu', { hidden: true },
      row('rc', 'Remote Control', 'cloud', remote, () => { remote = !remote; home(); toast(remote ? 'Remote Control on for new and resumed sessions' : 'Remote Control off'); return remote; }),
      row('nt', 'Notifications', 'bell', notify, () => { notify = !notify; toast(notify ? 'Notifications on' : 'Notifications off'); return notify; }),
      row('th', 'Dark theme', 'moon', dark, () => { dark = !dark; root.dataset.theme = dark ? 'dark' : 'light'; return dark; }));
    const more = h('button.icon-btn', { id: 'more', 'aria-label': 'More', 'aria-expanded': 'false', onclick: () => { const on = rows.hidden; closeMenus(); rows.hidden = !on; more.setAttribute('aria-expanded', String(on)); } }, icon('more'));
    const search = h('input', { type: 'search', id: 'search', 'aria-label': 'Search sessions', placeholder: 'Search sessions', autocomplete: 'off', oninput: () => { query = search.value; home(); }, onkeydown: e => { if (e.key === 'Escape') seek(false); } });
    const seek = on => { closeMenus(); find = on; query = search.value = ''; $('.tabs-wrap').hidden = on; $('#find').hidden = !on; home(); (on ? search : $('#find-open')).focus({ preventScroll: true }); };
    D.body.append(h('div.app', null,
      h('header.topbar', null,
        h('h1', { id: 'title' }, h('img.brand-light', { src: '/icon-light.svg', width: 28, height: 28, alt: '' }), h('img.brand-dark', { src: '/icon.svg', width: 28, height: 28, alt: '' }),
          h('button', { id: 'server', 'aria-expanded': 'false', 'aria-controls': 'panel', 'aria-label': 'RC Dashboard, usage', onclick: () => panel(!$('#panel.on')) }, h('span', null, 'RC Dashboard'), icon('down'))),
        h('div', { id: 'panel' }, h('div', { id: 'panel-veil', onclick: () => panel(false) }), h('div.p-fold.whole', { inert: true },
          h('div.p-in', null, h('div', { id: 'panel-usage' }, usage.map(([name, list]) => h('section', null, h('h2', null, name), h('div.p-meters', null, list.map(meter)))))), h('button.p-grab', { 'aria-label': 'Close', onclick: () => panel(false) }))),
        h('div.tabs-wrap', null, h('div', { id: 'tabs', role: 'tablist', 'aria-label': 'Projects', onclick: tapped, onkeydown: e => { const next = step(e, [...$('#tabs').children], 'ArrowLeft', 'ArrowRight'); if (next) { e.preventDefault(); next.focus(); } } })),
        h('div', { id: 'find', role: 'search', hidden: true }, search, h('button.icon-btn', { id: 'search-clear', 'aria-label': 'Close search', onclick: () => seek(false) }, icon('x'))),
        h('div.topbar-actions', null, h('button.icon-btn', { id: 'find-open', 'aria-label': 'Search', onclick: () => seek(!find) }, icon('search')), more, rows)),
      h('main', { id: 'home', onclick: tapped }, h('p.h-said', { role: 'status' }), h('div.h-top'), h('section.h-now'), h('section.h-earlier', null, h('h2.h-label', null, 'Earlier'), h('div.h-past'))),
      h('button', { id: 'new-fab', 'aria-label': 'New session', title: 'New session', onclick: fresh }, icon('plus'))),
      h('div', { id: 'toast', role: 'status', 'aria-live': 'polite' }), h('div', { id: 'popup-veil', hidden: true, onclick: shut }),
      h('div', { id: 'popup', role: 'menu', 'aria-label': 'More', hidden: true, onkeydown: e => {
        const next = step(e, [...$('#popup').querySelectorAll('button')], 'ArrowUp', 'ArrowDown');
        if (next) { e.preventDefault(); next.focus(); } else if (e.key === 'Escape' || e.key === 'Tab') { if (e.key === 'Escape') e.preventDefault(); shut(); }
      } }));
    D.addEventListener('pointerdown', e => closeMenus(e.target));
    D.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      if ($('#panel.on')) panel(false);
      if ($('.more-menu:not([hidden])')) { closeMenus(); $('#more').focus({ preventScroll: true }); }
    });
    // The second of two quick taps was meant for what the first one changed. A key's click has no `detail`.
    let last = { timeStamp: -1e3 };
    D.addEventListener('click', e => {
      if (!e.detail || e.target.closest('.term-keys, input, textarea')) return;
      if (e.timeStamp - last.timeStamp < 400 && Math.hypot(e.clientX - last.clientX, e.clientY - last.clientY) < 48) { e.preventDefault(); e.stopPropagation(); } else last = e;
    }, true);
    home();
  }
  // The usage and the hardware, under the title.
  function panel(on) {
    const fold = $('.p-fold'), from = fold.offsetHeight, had = fold.contains(D.activeElement);
    $('#panel').classList.toggle('on', on); fold.inert = !on; $('#server').setAttribute('aria-expanded', String(on));
    glide(fold, [from, fold.offsetHeight].map(n => ({ height: `${n}px`, visibility: 'visible' })), 260);
    if (had) $('#server').focus({ preventScroll: true });
  }
  const painted = new WeakMap(); // element -> its HTML: what has not changed stays, with an open dropdown in it
  function put(e, html) { if (painted.get(e) !== html) { painted.set(e, html); e.innerHTML = html; } }
  function fill(e, rows) {
    const had = new Map([...e.children].map(c => [painted.get(c), c]));
    for (const [html, c] of had) if (!rows.includes(html)) c.remove();
    rows.forEach((html, i) => {
      const c = had.get(html) || Object.assign(D.createElement('template'), { innerHTML: html }).content.firstElementChild;
      painted.set(c, html);
      if (c !== e.children[i]) e.insertBefore(c, e.children[i] || null);
    });
  }
  function home() {
    const back = hold(), now = Date.now(), data = demo.list({ remote, query }), model = S.build(data, now), hits = query.trim() && S.found(data, now), at = hits ? null : tab;
    order = S.order(order, tab === null || model.live.some(p => p.dir === tab) ? model.live : [...model.live, { dir: tab }], { held: tab });
    const view = { model, opened, order, allQuiet, now, earlier: S.earlierOf(data, at), pick: s => `<div class="pick" data-of="${s.sid}"></div>` }, past = hits ? [] : H.past(model, view, at === null);
    put($('#tabs'), H.tabs(model, { tab, order }));
    if (!model.needs.length) document.getElementById('say').textContent = 'Live demo with sample data. Tap anything to try it.';
    put($('.h-said'), hits ? `${hits.reduce((n, p) => n + p.rows.length + p.past.length, 0) || 'No'} matches`.replace(/^1 matches/, '1 match') : '');
    put($('.h-top'), at === null ? '' : H.top(model, tab));
    put($('.h-now'), hits ? H.results(hits, view).join('') : at === null ? H.all(model, view) : H.project(model, tab, view));
    if (past.length || $('.h-past').children.length) fill($('.h-past'), past);
    $('.h-earlier').hidden = !past.length;
    for (const e of D.querySelectorAll('.pick:empty')) {
      const s = demo.find(e.dataset.of), pick = (role, ...args) => { const d = dropdown(...args); d.querySelector('.cb-trigger').dataset.k = key(s, role); return d; };
      e.append(pick('model', 'Model', of(s.agent).map(m => [m[1], m[1]]), s.model, v => { s.model = v; }), pick('effort', s.agent === 'OpenCode' ? 'Variant' : 'Effort', effortsFor(s.agent), s.effort, v => { s.effort = v; }));
    }
    for (const a of $('#home').getAnimations({ subtree: true })) if (a.animationName === 'h-turn') a.startTime = 0; // on from where it was
    back();
  }
  const row = id => $(`[data-key="session:${id}"]`);
  const claude = s => toast(`This opens ${s.title} in the Claude app.`);
  function tapped(e) {
    const d = e.target.closest('[data-key]')?.dataset, s = d && demo.find(d.claude || d.chat || d.term || d.web || d.past || d.resume || d.sid);
    if (!d) return;
    if (d.claude) { e.preventDefault(); claude(s); }
    else if (d.chat || d.term || d.web) go(s, d.chat ? 'chat' : d.term ? 'term' : 'web');
    else if (d.past) unfold(d.past);
    else if (d.resume) { opened.delete(s.id); let r; gone(() => { r = demo.resume(s); }); toast(`${r.title} is running`, 'Open', () => go(r, 'chat')); }
    else if (d.menu) menu(e.target.closest('button'), [
      { label: s.pinned ? 'Unpin' : 'Pin', run: () => demo.pin(s) }, { label: 'Rename', run: () => rename(s) }, '-',
      { label: 'Hide', confirm: 'Sure?', run: () => gone(() => demo.hide(s)) }, { label: 'Delete forever', confirm: 'Delete forever?', danger: true, run: () => gone(() => demo.hide(s)) }]);
    else if (d.more === 'quiet') { allQuiet = !allQuiet; home(); }
    else if (d.project || d.all !== undefined) turn(d.project ?? null);
  }
  function turn(to) {
    if (find) { find = false; query = $('#search').value = ''; $('.tabs-wrap').hidden = false; $('#find').hidden = true; }
    tab = to; home(); $('#home').scrollTop = 0;
    const on = $('#tabs [aria-selected="true"]'), strip = $('.tabs-wrap');
    strip.scrollTo({ left: on.offsetLeft - (strip.clientWidth - on.offsetWidth) / 2, behavior: calm.matches ? 'instant' : 'smooth' });
    if (D.activeElement === D.body) on.focus({ preventScroll: true });
  }
  // The box glides to its new size. Folding, the old one covers the new one and then fades out, as in the app.
  function unfold(id) {
    const find = () => $(`[data-past="${id}"]`).closest('.h-item'), box = e => { const { marginBottom, backgroundColor } = getComputedStyle(e); return { height: `${e.getBoundingClientRect().height}px`, marginBottom, backgroundColor, overflow: 'clip' }; };
    const old = find(), from = box(old), folds = opened.delete(id), ease = 'cubic-bezier(.4,0,.2,1)';
    if (!folds) opened.add(id);
    home();
    const item = find();
    const list = $('#home'), grows = glide(item, [from, box(item)], 300, ease);
    // The list goes along as far as it must to show the box. scrollIntoView would move the landing page too.
    (function follow() {
      const at = item.getBoundingClientRect(), all = list.getBoundingClientRect();
      list.scrollTop += Math.min(Math.max(0, at.bottom - all.bottom), at.top - all.top);
      if (grows?.playState === 'running') requestAnimationFrame(follow);
    })();
    if (!grows || !folds) return;
    for (const e of old.querySelectorAll('[data-key]')) for (const name of Object.keys(e.dataset)) delete e.dataset[name]; // it is no row any more
    old.inert = true; item.append(old);
    glide(old, [{ opacity: 1 }, { opacity: 1, offset: .4 }, { opacity: 0 }], 300, ease).onfinish = () => old.remove();
  }
  // What had the focus leaves with its session.
  function gone(how) { how(); if (D.activeElement === D.body) $('#tabs [aria-selected="true"]').focus({ preventScroll: true }); }
  function end(s) { gone(() => { while (stack.length) leave(); demo.end(s); }); toast(s.agent === 'Terminal' ? 'Ended.' : 'Ended. You can resume it from Earlier.'); }
  function rename(s) {
    const i = h('input.cb-dir.rename-input', { maxlength: 120, 'aria-label': 'Session name', value: s.title });
    const save = () => { if (!i.value.trim()) return i.focus(); d.close(); demo.rename(s, i.value); };
    i.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); save(); } });
    const d = dialog('Rename session', h('div.setup-body', null, i), [h('button.btn', { onclick: () => d.close() }, 'Cancel'), h('button.btn.btn-primary', { onclick: save }, 'Save')]); i.select();
  }
  function fresh() {
    let model = '1', effort;
    const dir = h('input.cb-dir', { id: 'dir', value: tab || `${HOME}/storefront`, spellcheck: 'false', autocapitalize: 'off', placeholder: '/path/to/project' });
    const picks = h('div.new-picks'), wrong = h('p', { id: 'launch-error', role: 'alert' });
    const levels = () => { const a = MODELS[model][0]; effort = effortsFor(a)[a === 'OpenCode' ? 0 : 1]?.[0] ?? ''; picks.children[1]?.remove(); if (a !== 'Terminal') { const e = dropdown(a === 'OpenCode' ? 'Variant' : 'Effort', effortsFor(a), effort, v => { effort = v; }); e.id = 'effort'; picks.append(e); } };
    const models = dropdown('Model', MODELS.map((m, i) => [String(i), m[2]]), model, v => { model = v; levels(); }); models.id = 'model'; picks.append(models); levels();
    const launch = () => { const [a, m] = MODELS[model], s = demo.launch(dir.value, a, m, effort); if (!s) { wrong.textContent = 'Choose a folder first.'; return dir.focus(); } d.close(); turn(s.dir); };
    const d = show(h('dialog.dialog', { id: 'new', 'aria-labelledby': 'new-title' }, h('form.dialog-body', { id: 'launcher', onsubmit: e => { e.preventDefault(); launch(); } },
      h('h2', { id: 'new-title', tabindex: -1 }, 'New session'),
      h('div', null, h('label', { for: 'dir' }, 'Folder'), h('div.cb-dir-wrap', null, dir, h('button.cb-browse', { id: 'browse', 'aria-label': 'Browse folders', onclick: () => picker(dir) }, icon('folder')))),
      picks, wrong, h('div.new-foot', null, h('button.btn', { onclick: () => d.close() }, 'Cancel'), h('button.btn.btn-primary', { id: 'launch', type: 'submit' }, 'Launch')))));
  }
  function picker(dir) {
    let on = 0, here = HOME, dots = false;
    const NAMES = ['Browse', 'Recents', 'Favorites'], done = path => { dir.value = path; d.close(); };
    const tabs = h('div.picker-tabs', { role: 'tablist' }, NAMES.map((name, i) => h('button', { role: 'tab', onclick: () => { const by = Math.sign(i - on); on = i; paint(); if (by) glide(list, [{ opacity: 0, translate: `${by * 32}px` }, { opacity: 1, translate: '0px' }], 260); } }, name)));
    const crumbs = h('div.picker-crumbs'), list = h('div.picker-list'), sel = h('span.picker-current-path');
    const foot = h('div.picker-foot', null, h('label.picker-hidden', null, h('input', { type: 'checkbox', onchange: e => { dots = e.target.checked; paint(); } }), ' Show hidden'), h('div.picker-current', null, h('span.picker-current-label', null, 'Selected'), sel), h('button.btn.btn-primary', { id: 'picker-select', onclick: () => done(sel.textContent) }, 'Use this folder'));
    const paint = () => {
      const back = hold(), parts = here.split('/').filter(Boolean);
      [...tabs.children].forEach((t, i) => { t.classList.toggle('on', i === on); t.setAttribute('aria-selected', String(i === on)); }); tabs.style.setProperty('--at', on);
      crumbs.hidden = foot.hidden = on > 0;
      crumbs.replaceChildren(...['/', ...parts].flatMap((p, n) => [n ? h('span.picker-crumb-sep', null, '›') : '', h('button.picker-crumb', { disabled: n < 3, onclick: () => { here = '/' + parts.slice(0, n).join('/'); paint(); } }, p)]).filter(Boolean));
      const names = [here === HOME ? [...(dots ? FOLDERS.homeHidden : []), ...FOLDERS.home] : [...(dots ? FOLDERS.insideHidden : []), ...FOLDERS.inside], FOLDERS.recents, [...favs]][on];
      list.replaceChildren(...names.map(n => {
        const path = `${on ? HOME : here}/${n}`, main = on ? h('span.pk-col', null, h('span.pk-name', null, n), h('span.pk-sub', null, path)) : h('span.pk-name', null, n);
        const open = () => { if (on) done(path); else if (path.split('/').length > 5) sel.textContent = path; else { here = path; paint(); } };
        return h('div.pk-row', null, h('button.pk-main', { onclick: open }, h('span.pk-icon', null, icon('folder')), main, !on && h('span.pk-chevron', null, icon('right'))),
          h('button.pk-star' + (favs.has(n) ? '.on' : ''), { 'aria-label': `${favs.has(n) ? 'Remove' : 'Add'} favorite: ${n}`, onclick: () => { favs.has(n) ? favs.delete(n) : favs.add(n); paint(); } }, icon('star', favs.has(n))));
      }));
      sel.textContent = here; back();
    };
    paint();
    const d = dialog('Choose folder', h('div', { style: 'display:contents' }, tabs, crumbs, list, foot), null, 'picker');
  }

  /* ---- a session ---- */
  const IDS = { chat: 'chat', term: 'term', web: 'browser' };
  // What an open view covers is out of reach.
  function cover() { $('.app').inert = stack.length > 0; stack.forEach((v, i) => { $('#' + IDS[v]).inert = i < stack.length - 1; }); }
  function go(s, v) {
    if (v === 'chat') while (stack.length) leave(); // the toast's Open, over another view
    cur = s; stack.push(v); todoOpen = false;
    if (v === 'chat') s.seen = true;
    ({ chat, term, web })[v](); cover(); home(); $(`#${IDS[v]}-close`).focus({ preventScroll: true });
    if (v === 'chat' && s.todo && s.working) demo.finish(s);
  }
  function leave() {
    const v = stack.pop(), pane = $('#' + IDS[v]), s = cur;
    for (const e of [pane, ...pane.querySelectorAll('[id], [data-k]')]) { e.removeAttribute('id'); e.removeAttribute('data-k'); } // it only slides out
    pane.inert = true; cover(); home(); if (stack.length) chat(); // the terminal may have changed it
    const out = glide(pane, [{ transform: 'none' }, { transform: 'translateX(100%)' }], 200, 'cubic-bezier(.3,0,.8,.15)');
    if (out) out.onfinish = () => pane.remove(); else pane.remove();
    ((stack.length ? $(`#chat-${v === 'web' ? 'browser' : v}`) : v === 'web' ? $(`[data-key="web:${CSS.escape(s.dir)}"]`) : row(s.id)) || $('#tabs [aria-selected="true"]')).focus({ preventScroll: true });
  }
  const refresh = s => { if (cur === s && stack.includes('chat')) s.seen = true; home(); if (cur === s) for (const v of stack) if (v !== 'web') ({ chat, term })[v](); };
  function named(animal) {
    document.getElementById('pet').textContent = `Bye, ${animal}. That session has a real name now.`;
  }
  const finished = s => { if (notify && !(cur === s && stack.length)) toast(`${s.title} finished`); };
  const pane = (id, spec, kids) => { const was = D.getElementById(id); if (was) was.replaceChildren(...kids.filter(Boolean)); else D.body.append(h(spec, { id }, kids)); };

  function chat() {
    const back = hold(), s = cur, was = $('#chat-log'), top = was && was.scrollTop + was.clientHeight < was.scrollHeight - 40 ? was.scrollTop : null;
    const bar = (id, ic, text, on) => h('button.chat-bar-btn', { id, 'aria-label': text, title: text, onclick: on }, icon(ic), h('span.chat-bar-label', null, text));
    const others = demo.running.filter(r => r.ask && r !== s).length, ago = S.ago(s.since, Date.now()), rests = !s.working && !s.ask;
    const [state, kind] = s.ask ? ['Needs your answer', 'you'] : s.working ? [ago === 'now' ? 'Working' : `Working, ${ago}`, 'work'] : [ago === 'now' ? 'Finished just now' : `Finished ${ago} ago`, 'rest'];
    const actions = () => menu($('#chat-more'), [...(s.diff ? [{ label: 'Changes', run: () => changes(s) }] : []), ...(remote ? [{ label: 'Open in Claude', run: () => claude(s) }] : []),
      { label: s.pinned ? 'Unpin' : 'Pin', run: () => demo.pin(s) }, { label: 'Rename', run: () => rename(s) }, '-', { label: 'End session', confirm: 'End it?', danger: true, run: () => end(s) }]);
    const log = h('div.chat-log', { id: 'chat-log', 'aria-live': 'polite' }, s.log.map(([k, t]) => k === 'me' ? h('div.chat-user.chat-sent', null, h('div.chat-bubble', null, t)) : k === 'say' ? h('div.chat-text', null, h('p', null, t.split('`').map((x, i) => i % 2 ? h('code', null, x) : x)))
      : h('div.chat-tool' + (k === 'busy' ? '.running' : ''), null, h(k === 'busy' ? 'span.chat-spinner' : 'span.chat-tool-dot'), h('span.chat-tool-label', null, k === 'busy' ? ['Running ', h('code', null, t)] : t))),
      rests && twice(h('button.chat-end', { 'data-k': key(s, 'end') }), 'End session', 'End it?', () => end(s)));
    const input = h('textarea', { id: 'chat-input', rows: 1, 'aria-label': 'Message', placeholder: s.working ? 'Queue a message…' : 'Message…', oninput: () => { s.draft = input.value; paint(); }, onkeydown: e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } } });
    input.value = s.draft || '';
    const btn = h('button.btn.btn-primary.btn-lg.chat-go', { type: 'submit', id: 'chat-go' });
    const paint = () => { const st = s.working && !input.value.trim(); btn.textContent = st ? 'Stop' : 'Send'; btn.classList.toggle('stop', !!st); };
    const submit = () => { const t = input.value.trim(); if (t) { s.draft = ''; input.value = ''; demo.send(s, t); } else if (s.working) demo.stop(s); };
    const file = h('input', { type: 'file', hidden: true, onchange: () => { if (file.files[0]) toast(`In the real thing, ${file.files[0].name} goes to your agent. Nothing was uploaded.`); file.value = ''; } });
    paint();
    pane('chat', 'div.chat', [h('div.chat-bar', null, h('button.icon-btn', { id: 'chat-close', 'aria-label': others ? `Back, ${others} ${others > 1 ? 'others need' : 'other needs'} you` : 'Back', onclick: leave }, h('span.chat-back', null, icon('back'), others > 0 && h('span.h-count', null, String(others)))),
      h('div.chat-heading', null, h('span.chat-title', null, s.title), h('span.chat-sub', null, h('span.chat-where', null, h('span.chat-project', null, s.project), h('span.chat-state' + (kind === 'rest' ? '' : `.${kind}`), { id: 'chat-state', role: 'status' }, state)),
        h('button.chat-chip', { 'data-k': key(s, 'chip'), title: 'Session settings', 'aria-label': 'Session settings', onclick: () => settings(s) }, [s.model, effortLabel(s.agent, s.effort)?.toLowerCase()].filter(Boolean).join(' · ')))),
      s.web && bar('chat-browser', 'globe', 'Browser', () => go(s, 'web')), bar('chat-term', 'terminal', 'Terminal', () => go(s, 'term')), h('button.icon-btn', { id: 'chat-more', 'aria-label': 'More', 'aria-haspopup': 'menu', 'aria-expanded': 'false', onclick: actions }, icon('more'))),
      s.todo && h('div.chat-todo', null, h('button.chat-todo-sum', { id: 'chat-todo-sum', 'aria-expanded': String(todoOpen), onclick: () => { todoOpen = !todoOpen; chat(); } }, `${s.done} of 5 done`), todoOpen && h('ul.chat-todo-list', null, s.todo.map((t, i) => h('li' + (i < s.done ? '.done' : ''), null, h('span.chat-todo-mark', null, i < s.done ? '✓' : i === s.done ? '•' : '○'), h('span', null, t))))),
      log, s.ask ? h('div.chat-cards', null, askCard(s)) : h('form.chat-form', { id: 'chat-form', onsubmit: e => { e.preventDefault(); submit(); } }, h('button.btn.btn-quiet.btn-icon.btn-lg.chat-attach', { 'aria-label': 'Attach files', onclick: () => file.click() }, icon('clip')), file, input, btn)]);
    back(); log.scrollTop = top ?? log.scrollHeight;
  }
  function askCard(s) {
    const pick = () => s.other?.trim() || s.choice || '';
    const other = h('input.chat-card-other', { type: 'text', placeholder: 'Other answer', 'aria-label': 'Other answer', oninput: () => { s.other = other.value; s.choice = ''; mark(); } }), ok = h('button.btn.btn-you', { 'data-k': key(s, 'answer'), onclick: () => { demo.answer(s, pick()); if (!matchMedia('(pointer: coarse)').matches) $('#chat-input').focus({ preventScroll: true }); } }, 'Submit');
    const opts = s.ask.opts.map(([t, d], i) => h('button.chat-card-opt', { 'data-k': key(s, `option${i}`), onclick: () => { s.choice = t.replace(' (recommended)', ''); s.other = other.value = ''; mark(); } }, t, h('span.chat-card-desc', null, d)));
    const mark = () => { opts.forEach((o, i) => o.setAttribute('aria-pressed', String(s.ask.opts[i][0].replace(' (recommended)', '') === s.choice))); ok.disabled = !pick(); };
    other.value = s.other || ''; mark();
    return h('div.chat-card', null, h('div.chat-card-q', null, h('div.chat-card-head', null, s.ask.head), h('div.chat-card-text', null, s.ask.q), h('div.chat-card-opts', null, opts), other), h('div.chat-card-actions', null, ok));
  }
  function changes(s) {
    dialog('Changes', h('div.chat-sheet-body', null, s.diff.map(([p, n, lines], i) => h('details.chat-diff-file', { open: i === 0 }, h('summary', null, h('span.chat-diff-path', null, p), h('span.chat-diff-count', null, n)), h('div.chat-diff', null, lines.map(l => h('div' + ({ '+': '.diff-add', '-': '.diff-del', '@': '.diff-hunk' }[l[0]] || ''), null, l)))))));
  }
  function settings(s) {
    let m = s.model, e = s.effort; const use = (t, rows) => h('section.chat-usage', null, h('h3.chat-usage-title', null, t), rows.map(r => h('div.chat-usage-row', null, h('span', null, r)))), who = { Claude: ['34%', '52%'], Codex: ['18%', '27%'] }[s.agent];
    const d = dialog('Session settings', h('div.chat-sheet-body', null, h('div.chat-set-form', null, h('div.chat-set-picks', null, dropdown('Model', of(s.agent).map(x => [x[1], x[2]]), m, v => { m = v; }), dropdown(s.agent === 'OpenCode' ? 'Variant' : 'Effort', effortsFor(s.agent), e, v => { e = v; }))),
      h('div.chat-set-usage', null, use('Context', ['61k of 200k tokens']), who && use('Plan limits', [`Session: ${who[0]} used`, `Week: ${who[1]} used`]))), h('button.btn.btn-primary', { onclick: () => { s.model = m; s.effort = e; d.close(); refresh(s); toast('Settings applied'); } }, 'Apply'));
  }

  function term() {
    const back = hold(), s = cur, had = $('#term .tty'), top = had && had.scrollTop + had.clientHeight < had.scrollHeight - 40 ? had.scrollTop : null, opts = of(s.agent), plain = s.agent === 'Terminal';
    const line = (k, t) => k === 'me' ? h('p.u', null, `${plain ? '$' : '>'} ${t}`) : k === 'out' ? h('p', null, t) : h('p', null, h('i' + (k === 'busy' ? '.b' : ''), null, '● '), k === 'say' ? t.replaceAll('`', '') : h('b', null, k === 'busy' ? `Running ${t}…` : t));
    // Tab is taken from the page only when it completes "/model" and changes the text.
    const completes = () => input.value.startsWith('/') && input.value !== '/model' && '/model'.startsWith(input.value);
    const input = h('input', { 'aria-label': 'Terminal input', autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false', placeholder: s.pick != null ? '' : plain ? '' : 'Type here, or try /model', onkeydown: e => { const k = { Enter: 'enter', Escape: 'esc', ArrowUp: 'up', ArrowDown: 'down', Tab: !e.shiftKey && completes() && 'tab' }[e.key] || (e.ctrlKey && e.key === 'c' && 'ctrlc'); if (k) { e.preventDefault(); press(k); } }, oninput: () => { s.typed = input.value; } });
    input.value = s.typed || '';
    const scr = h('div.tty', { onclick: () => { if (!D.getSelection().toString()) input.focus({ preventScroll: true }); } },
      h('p.dim', null, plain ? `dev@laptop:~/projects/${s.project}` : `${{ Claude: 'Claude Code', Codex: 'OpenAI Codex', OpenCode: 'OpenCode' }[s.agent]}  ~/projects/${s.project}`), s.log.map(([k, t]) => line(k, t)),
      s.pick != null && h('div.menu', null, h('p', null, h('b', null, 'Select a model')), opts.map((o, i) => h('p' + (i === s.pick ? '.on' : ''), null, `${i === s.pick ? '>' : ' '} ${o[1]}`)), h('p.dim', null, 'Up and Down to move, Enter to choose, Esc to cancel')),
      h('div.prompt' + (plain ? '.plain' : ''), null, plain ? '$ ' : '> ', input), !plain && h('p.mode', null, s.agent === 'Claude' ? 'bypass permissions on (shift+tab to cycle)' : [s.model, s.effort, `~/projects/${s.project}`].filter(Boolean).join(' · ')));
    const bottom = () => { D.querySelector('.tty').scrollTop = 1e6; };
    const press = k => {
      const picking = s.pick != null, n = opts.length;
      if (k === 'up' || k === 'down') { if (picking) s.pick = (s.pick + (k === 'up' ? n - 1 : 1)) % n; else s.typed = k === 'up' ? s.log.findLast(l => l[0] === 'me')?.[1] || '' : ''; }
      else if (k === 'esc' || k === 'ctrlc') { s.pick = null; s.typed = ''; }
      else if (k === 'tab') { if (completes()) s.typed = '/model'; }
      else if (k === 'pgup' || k === 'pgdn') return scr.scrollBy(0, k === 'pgup' ? -200 : 200);
      else if (k === 'enter') {
        const t = input.value.trim(); s.typed = '';
        if (picking) { s.model = opts[s.pick][1]; s.pick = null; s.log.push(['out', `  Model set to ${s.model}`]); }
        else if (t === '/model' && !plain) s.pick = Math.max(0, opts.findIndex(o => o[1] === s.model));
        else if (t) { demo.send(s, t); return bottom(); } // which redraws
      } else return bottom();
      term();
      const next = D.querySelector('.tty input'); next.focus({ preventScroll: true }); next.setSelectionRange(next.value.length, next.value.length); // a recalled line is typed on at its end
      bottom();
    };
    const keys = [['esc', 'Esc'], ['tab', 'Tab'], ['stab', '⇧Tab', 'Shift Tab'], ['ctrl', 'Ctrl'], ['pgup', 'PgUp'], ['pgdn', 'PgDn'], ['ctrlc', '^C', 'Control C'], ['left', '←', 'Left'], ['up', '↑', 'Up'], ['down', '↓', 'Down'], ['right', '→', 'Right'], ['enter', '⏎', 'Enter']];
    const more = plain && h('button.icon-btn', { id: 'term-more', 'aria-label': 'More', 'aria-haspopup': 'menu', 'aria-expanded': 'false', onclick: () => menu($('#term-more'), [{ label: 'End session', confirm: 'End it?', danger: true, run: () => end(s) }]) }, icon('more'));
    pane('term', 'div.term', [h('div.term-bar', null, h('span.term-title', null, s.title), h('span.term-status'), more, h('button.icon-btn', { id: 'term-close', 'aria-label': 'Close terminal', onclick: leave }, icon('x'))), h('div.term-screen', null, scr), h('div.term-keys', null, keys.map(([k, t, l]) => h('button', { 'aria-label': l || t, onclick: () => press(k) }, t)))]);
    back(); scr.scrollTop = top ?? scr.scrollHeight;
  }

  function web() {
    const s = cur, stage = h('div.browser-stage'), tabs = h('div.browser-tabs', { role: 'tablist', 'aria-label': 'Browser tabs' }); let tab = 0;
    const field = (l, v, on) => { const i = h('input', { value: v, oninput: on }); return [h('label', null, l, i), i]; };
    const checkout = () => {
      const msg = h('small', null, 'Enter a full UK postcode'), [pl, pc] = field('Postcode', 'BS1 4', () => { const ok = /^[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}$/i.test(pc.value.trim()); pc.className = ok ? '' : 'bad'; msg.className = ok ? 'ok' : ''; msg.textContent = ok ? 'Looks good' : 'Enter a full UK postcode'; }); pc.className = 'bad'; pc.id = 'dp'; pl.append(msg);
      const main = h('div.co', null, h('div', null, h('h3', null, 'Checkout'), h('p', null, 'Try it: finish the postcode, for example BS1 4DJ.'), field('Email', 'sam@example.com')[0], field('Address', '14 Orchard Lane')[0], h('div.two', null, field('City', 'Bristol')[0], pl), h('button', { onclick: () => { if (msg.className) main.firstChild.replaceChildren(h('h3', null, 'Payment'), h('p', null, 'It works. Your agent sees this same page.')); else pc.focus(); } }, 'Continue to payment')),
        h('div.cart', null, [['House Blend, 250 g', '£19.00'], ['Ceramic Pour-over', '£15.50'], ['Total', '£34.50']].map(([a, b]) => h('p', null, a, h('b', null, b)))));
      return main;
    };
    const orders = () => h('div.co.one', null, h('div', null, h('h3', null, 'Orders'), [['#1042', 'Sam Rivera', '£34.50'], ['#1041', 'Ana Petrov', '£19.00'], ['#1040', 'Lee Wong', '£52.00']].map(r => h('p.row', null, r.map(x => h('span', null, x))))));
    const paint = () => {
      tabs.replaceChildren(...['Checkout · Fernhill Coffee', 'Orders · Fernhill Admin'].map((t, i) => h('button', { role: 'tab', 'aria-selected': String(i === tab), onclick: () => { tab = i; paint(); } }, h('span.tab-title', null, t), h('span.tab-site', null, 'http://localhost:5173'))));
      stage.replaceChildren(h('div.site', null, h('div.nav', null, h('b', null, tab ? 'Fernhill Admin' : 'Fernhill Coffee'), h('span', null, tab ? 'Orders · Stock' : 'Shop · Cart (3)')), tab ? orders() : checkout()));
    };
    paint(); pane('browser', 'div.term.browser', [h('div.term-bar', null, h('span.term-title', null, `Browser · ${s.project}`), h('span.term-status'), h('button.icon-btn', { 'aria-label': 'Back', onclick: () => { tab = 0; paint(); } }, icon('back')), h('button.icon-btn', { 'aria-label': 'Reload', onclick: paint }, icon('refresh')), h('button.icon-btn', { id: 'browser-close', 'aria-label': 'Close browser', onclick: leave }, icon('x'))), tabs, stage]);
  }

  /* ---- the device around it ---- */
  frame.addEventListener('load', () => {
    demo = globalThis.cdashDemo.create({ wait, changed: refresh, named, finished });
    D = frame.contentDocument; root = D.documentElement; root.dataset.theme = 'light'; root.classList.add('as-phone'); shell();
    box.hidden = false; // only once it is drawn: no script or a broken one leaves no empty box
    setInterval(home, 30000); // the times
  }, { once: true });
  frame.srcdoc = `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/dash.css"><link rel="stylesheet" href="/home.css"><link rel="stylesheet" href="/demo.css"><title>Demo</title>`;
})();
