// The landing page's live demo: the dashboard's own stylesheet and page structure, drawn over the
// made-up sessions of demo-state.js. No network.
(() => {
  const box = document.getElementById('demo'), frame = document.getElementById('df');
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  const wait = ms => new Promise(r => setTimeout(r, calm.matches ? 0 : ms));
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
    play: 'M7 4.5v15a1 1 0 0 0 1.5.87l12-7.5a1 1 0 0 0 0-1.74l-12-7.5A1 1 0 0 0 7 4.5z', more: [5, 12, 19].map(x => dot(x, 12, 2)).join(''),
    external: 'M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4', terminal: 'M4 17l6-5-6-5M12 19h8',
    globe: dot(12, 12, 9) + 'M3 12h18M12 3a14 14 0 0 1 0 18a14 14 0 0 1 0-18', back: 'M15 6l-6 6 6 6', chat: 'M21 12a8 8 0 0 1-11.6 7.1L4 20l1.1-4.6A8 8 0 1 1 21 12z',
    x: 'M18 6 6 18M6 6l12 12', refresh: 'M21 12a9 9 0 1 1-3-6.7M21 4v5h-5', trash: 'M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M18 7l-.8 12a2 2 0 0 1-2 1.9H8.8a2 2 0 0 1-2-1.9L6 7',
    sun: dot(12, 12, 4) + 'M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4', moon: 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z',
    folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', right: 'M9 6l6 6-6 6', pencil: 'M4 20h4L19 9l-4-4L4 16zM14 6l4 4',
    pin: 'M16 3l5 5-4 1-3 5v3l-7-7h3l5-3zM3 21l6-6', star: 'M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.7l5.9-.9z',
    bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0', cloud: 'M17.5 19H9a7 7 0 1 1 6.7-9h1.8a4.5 4.5 0 1 1 0 9z',
    diff: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM12 9v6M9 12h6M9 17h6', clip: 'M21 11.5l-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6l7.9-7.9',
  };
  const icon = (name, fill) => {
    const NS = 'http://www.w3.org/2000/svg', s = document.createElementNS(NS, 'svg'), p = document.createElementNS(NS, 'path');
    p.setAttribute('d', ICON[name]); s.append(p);
    const solid = fill || name === 'play' || name === 'more';
    for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', fill: solid ? 'currentColor' : 'none', stroke: solid ? 'none' : 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) s.setAttribute(k, v);
    return s;
  };
  const { effortsFor, effortLabel, at, MODELS, HOME, FOLDERS, FAVORITES } = globalThis.cdashDemo;
  const of = a => MODELS.filter(m => m[0] === a);
  const favs = new Set(FAVORITES);
  let cur = null, view = '', remote = true, notify = true, dark = false, query = '', armed = null, todoOpen = false;

  /* ---- shared pieces ---- */
  // A redraw replaces controls and titles change, so each gets a `data-k` of its session and its role.
  const numbers = new WeakMap();
  let count = 0;
  const key = (s, role) => { if (!numbers.has(s)) numbers.set(s, ++count); return `${numbers.get(s)}-${role}`; };
  const find = k => D.querySelector(`[data-k="${k}"]`);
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
      } }, now, h('span.cb-caret'));
    const mark = () => [...list.children].forEach((li, n) => li.classList.toggle('active', n === i));
    function show(on) { if (on) closeMenus(); list.hidden = !on; trig.setAttribute('aria-expanded', String(on)); if (on) mark(); }
    function choose(n) { i = n; now.textContent = items[n][1]; trig.setAttribute('aria-label', `${name}: ${items[n][1]}`); [...list.children].forEach((li, k) => { li.className = k === n ? 'on' : ''; li.setAttribute('aria-selected', String(k === n)); }); show(false); trig.focus({ preventScroll: true }); pick(items[n][0]); }
    return h('div.cb-select', null, trig, list);
  }
  function closeMenus(keep) { D.querySelectorAll('.cb-menu:not([hidden])').forEach(m => { if (keep && m.parentElement.contains(keep)) return; m.hidden = true; m.parentElement.querySelector('[aria-expanded]')?.setAttribute('aria-expanded', 'false'); }); }
  function dialog(title, body, foot) {
    const back = hold();
    const d = h('dialog.dialog', { 'aria-label': title, onclose: () => { d.remove(); back(); } }, h('div.dialog-body', null,
      h('div.dialog-head', null, h('h2.dialog-title', null, title), h('button.icon-btn', { 'aria-label': 'Close', onclick: () => d.close() }, icon('x'))), body, foot && h('div.dialog-foot', null, foot)));
    D.body.append(d); d.showModal(); return d;
  }
  let toasting;
  function toast(t) { const e = D.getElementById('toast'); e.textContent = t; e.classList.add('show'); clearTimeout(toasting); toasting = setTimeout(() => e.classList.remove('show'), 3500); }
  const claude = s => toast(`This opens ${s.title} in the Claude app.`);

  /* ---- home ---- */
  function shell() {
    let model = '1', effort = 'medium';
    const dir = h('input.cb-dir', { id: 'dir', value: `${HOME}/storefront`, spellcheck: 'false', autocapitalize: 'off', 'aria-label': 'Project directory', placeholder: '/path/to/project' });
    const levelBox = h('div', { style: 'display:contents' });
    const setLevels = () => { const a = MODELS[model][0]; effort = a === 'OpenCode' ? '' : 'medium'; levelBox.replaceChildren(); if (a !== 'Terminal') { const dd = dropdown(a === 'OpenCode' ? 'Variant' : 'Effort', effortsFor(a), effort, v => { effort = v; }); dd.id = 'effort'; levelBox.append(dd); } };
    const models = dropdown('Model', MODELS.map((m, i) => [String(i), m[2]]), model, v => { model = v; setLevels(); }); models.id = 'model'; setLevels();
    const stat = (name, big, unit, pct, sub) => { const f = h('div.meter-fill'); f.style.width = pct + '%'; return h('div.stat', null, h('div.stat-top', null, h('span.stat-label', null, name), h('span.stat-value', null, big, h('span.unit', null, unit))), h('div.meter', null, f), sub && h('div.stat-sub', null, sub)); };
    const row = (id, name, ic, on, flip) => { const b = h('button.icon-btn', { id, role: 'switch', 'aria-checked': String(on), 'aria-label': name, onclick: () => { const v = flip(); b.setAttribute('aria-checked', String(v)); b.style.color = v ? 'var(--accent-text)' : ''; } }, icon(ic)); if (on) b.style.color = 'var(--accent-text)'; return h('label.more-row', null, b, name); };
    const menu = h('div.cb-menu.more-menu', { hidden: true },
      row('rc', 'Remote Control', 'cloud', remote, () => { remote = !remote; cards(); if (view === 'chat') chat(); toast(remote ? 'Remote Control on for new and resumed sessions' : 'Remote Control off'); return remote; }),
      row('nt', 'Notifications', 'bell', notify, () => { notify = !notify; toast(notify ? 'Notifications on' : 'Notifications off'); return notify; }),
      row('th', 'Dark theme', 'moon', dark, () => { dark = !dark; root.dataset.theme = dark ? 'dark' : 'light'; return dark; }));
    const more = h('button.icon-btn', { id: 'more', 'aria-label': 'More', 'aria-expanded': 'false', onclick: () => { const on = menu.hidden; closeMenus(); menu.hidden = !on; more.setAttribute('aria-expanded', String(on)); } }, icon('more'));
    const search = h('input', { type: 'search', id: 'search', 'aria-label': 'Search sessions', placeholder: 'Search sessions', autocomplete: 'off', oninput: () => { query = search.value; cards(); } });
    const section = (name, id) => h('section.section', null, h('div.section-head', null, h('h2', null, name), h('span.count', { id: 'n' + id })), h('div.grid', { id }));
    D.body.append(h('div.app', null,
      h('header.topbar', null, h('div.brand', null, h('span.brand-mark', { 'aria-hidden': 'true' }, h('img.brand-light', { src: '/icon-light.svg', width: 34, height: 34, alt: '' }), h('img.brand-dark', { src: '/icon.svg', width: 34, height: 34, alt: '' })), h('span.brand-text', null, h('span.brand-name', null, 'RC Dashboard'), h('span.brand-sub', null, 'One remote for Claude Code, Codex and OpenCode'))),
        h('div.topbar-actions', null, h('span.health', null, h('span.dot.ok', { id: 'health' }), h('span', { id: 'health-label' }, 'Connected')), more, menu)),
      h('form.command-bar', { id: 'launcher', onsubmit: e => { e.preventDefault(); launch(dir, MODELS[model], effort); } }, h('div.cb-dir-wrap', null, dir, h('button.cb-browse', { 'aria-label': 'Browse folders', onclick: () => picker(dir) }, icon('folder'))), models, levelBox, h('button.btn.btn-primary.btn-lg.cb-launch', { type: 'submit' }, icon('play'), 'Launch')),
      h('div.stats-strip', null, h('div.stats-row', null, stat('CPU', '23', '%', 23), stat('RAM', '13.4 GB', ' / 32 GB', 42), stat('Disk /', '612 GB', ' free', 39), stat('Battery', '92', '%', 92, 'Plugged in')),
        h('div.stats-row', null, stat('Claude Session', '34', '% used', 34, 'Resets ' + at(0, 3)), stat('Claude Week', '52', '% used', 52, 'Resets ' + at(3)), stat('Codex Session', '18', '% used', 18, 'Resets ' + at(0, 4)), stat('Codex Week', '27', '% used', 27, 'Resets ' + at(5)))),
      h('main.content', null, h('div.search', null, search), section('Running', 'running'), section('Pinned', 'pinned'), section('Resumable', 'resumable'))),
      h('div', { id: 'toast', role: 'status', 'aria-live': 'polite' }));
    D.addEventListener('pointerdown', e => { closeMenus(e.target); if (armed && !e.target.closest('[data-kill]')) { armed = null; cards(); } });
    cards();
  }
  const act = (cls, ic, text, props) => h('button.action' + cls, props, icon(ic), text && h('span', null, text));
  function head(s, right) {
    return [h('div.session-head', null, h('div.session-headline', null, h('span.session-title', { 'data-copy': true }, s.title), act('.ghost', 'pencil', '', { 'data-k': key(s, 'rename'), 'aria-label': `Rename ${s.title}`, title: 'Rename session', onclick: () => rename(s) })), right),
      h('div.session-meta', null, [s.agent, s.model, effortLabel(s.agent, s.effort)].filter(Boolean).map(x => h('span.chip', null, x)), s.branch && h('span.branch', null, s.branch + (s.mark || '')), s.age && h('span.time', null, s.age))];
  }
  function runningCard(s) {
    const shell = s.agent === 'Terminal', open = (v, text, ic, cls = '') => act(cls, ic, text, { 'data-k': key(s, v), [`data-${v === 'web' ? 'browser' : v}`]: true, 'aria-label': `${text}: ${s.title}`, onclick: () => go(s, v) });
    const kill = h('button.action.danger', { 'data-k': key(s, 'kill'), 'data-kill': true, 'data-arm': armed === s ? '1' : null, 'aria-label': `End ${s.title}`, onclick: () => { if (armed !== s) { armed = s; cards(); find(key(s, 'kill')).focus({ preventScroll: true }); } else end(s); } }, armed === s ? 'Sure?' : icon('x'));
    const top = shell ? [] : [open('chat', 'Chat', 'chat', '.primary'), remote && act('', 'external', 'Open in Claude', { 'data-k': key(s, 'claude'), 'aria-label': `Open in Claude: ${s.title}`, onclick: () => claude(s) })];
    const low = [open('term', 'Terminal', 'terminal'), s.web && open('web', 'Browser', 'globe'), h('span.action-icons', null, kill)];
    return h(`div.session.${s.working ? 'working' : 'idle'}${cur === s && view === 'chat' ? '.chat-active' : ''}`, null, head(s, !shell && h(`span.status.${s.working ? 'on' : 'off'}`, null, h('span.dot'), s.working ? 'Working' : 'Waiting')),
      s.peek && h('div.peek', { onclick: e => e.currentTarget.classList.toggle('open') }, h('span.peek-text', null, s.peek)),
      h('div.actions.actions-stack' + (remote ? '' : '.actions-one'), null, (remote && !shell ? [top, low] : [[...top, ...low]]).map(r => h('div.actions-row', null, r))));
  }
  function oldCard(s) {
    const pick = (role, ...args) => { const d = dropdown(...args); d.firstChild.dataset.k = key(s, role); return d; };
    return h('div.session.resumable' + (s.pinned ? '.pinned' : ''), null, head(s, h('span.time', null, s.when)),
      h('details.peek.summary', null, h('summary.peek-text', { 'data-k': key(s, 'summary') }, s.summary)),
      h('div.pick', null, pick('model', 'Model', of(s.agent).map(m => [m[1], s.agent === 'Claude' ? 'Claude ' + m[1] : m[1]]), s.model, v => { s.model = v; }), pick('effort', s.agent === 'OpenCode' ? 'Variant' : 'Effort', effortsFor(s.agent), s.effort, v => { s.effort = v; })),
      h('div.actions', null, act('', 'refresh', 'Resume', { 'data-k': key(s, 'resume'), 'aria-label': `Resume ${s.title}`, onclick: () => enter(demo.resume(s)) }), act('.pin', 'pin', '', { 'data-k': key(s, 'pin'), 'aria-pressed': String(!!s.pinned), 'aria-label': `${s.pinned ? 'Unpin' : 'Pin'} ${s.title}`, onclick: () => { s.pinned = !s.pinned; cards(); } }), act('.ghost', 'trash', '', { 'data-k': key(s, 'hide'), 'data-forever': true, 'aria-label': `Hide ${s.title}`, onclick: () => { demo.hide(s); toast(`${s.title} is hidden from the list`); } })));
  }
  // A redraw replaces the focused control: call the result afterwards to put the focus, and the caret, on its twin.
  function hold() {
    const a = D.activeElement, label = a?.getAttribute('aria-label');
    const k = a?.id ? '#' + a.id : a?.dataset.k ? `[data-k="${a.dataset.k}"]` : label && `[aria-label="${CSS.escape(label)}"]`;
    const from = a?.selectionStart, to = a?.selectionEnd;
    return () => {
      const twin = k && !a.isConnected && D.querySelector(k);
      if (!twin) return;
      twin.focus({ preventScroll: true });
      if (from != null) twin.setSelectionRange(from, to);
    };
  }
  function cards() {
    const back = hold();
    const fill = (id, list, card) => {
      const n = demo.find(list, query), g = D.getElementById(id), shown = n.map(s => key(s, s.title)).join();
      // An open dropdown would close with its card: a section that lists the same sessions stays as it is.
      if (g.dataset.shown === shown && g.querySelector('.cb-menu:not([hidden])')) return;
      g.dataset.shown = shown; D.getElementById('n' + id).textContent = n.length; g.replaceChildren(...n.map(card)); g.parentElement.hidden = !n.length && id !== 'running'; if (!n.length && id === 'running') g.append(h('div.empty', null, query.trim() ? 'No matches' : 'No running sessions. Choose a folder above and press Launch.')); };
    fill('running', demo.running, runningCard); fill('pinned', demo.old.filter(s => s.pinned), oldCard); fill('resumable', demo.old.filter(s => !s.pinned), oldCard);
    [...D.querySelectorAll('.pick .cb-select:first-child')].forEach(e => { e.dataset.pick = 'model'; }); back();
  }
  const enter = s => go(s, s.agent === 'Terminal' ? 'term' : 'chat');
  function launch(dir, [a, m], e) {
    const s = demo.launch(dir.value, a, m, e);
    if (!s) { toast('Enter a project directory first'); return dir.focus(); }
    enter(s);
  }
  function end(s) { armed = null; if (cur === s) leave(true); demo.end(s); toast(`${s.title} ended. You can resume it below.`); }
  function rename(s) {
    const i = h('input.cb-dir.rename-input', { maxlength: 120, 'aria-label': 'Session name', value: s.title });
    const save = () => { d.close(); demo.rename(s, i.value); };
    i.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); save(); } });
    const d = dialog('Rename session', h('div.setup-body', null, i), [h('button.btn', { onclick: () => d.close() }, 'Cancel'), h('button.btn.btn-primary', { onclick: save }, 'Save')]); i.select();
  }
  function picker(dir) {
    let tab = 'Browse', here = HOME, dots = false;
    const tabs = h('div.picker-tabs', { role: 'tablist' }), crumbs = h('div.picker-crumbs'), list = h('div.picker-list'), sel = h('span.picker-current-path');
    const paint = () => {
      tabs.replaceChildren(...['Browse', 'Recents', 'Favorites'].map(t => h('button' + (t === tab ? '.on' : ''), { role: 'tab', 'aria-selected': String(t === tab), onclick: () => { tab = t; paint(); } }, t)));
      const parts = here.split('/').filter(Boolean); crumbs.hidden = tab !== 'Browse';
      crumbs.replaceChildren(...['/', ...parts].flatMap((p, n) => [n ? h('span.picker-crumb-sep', null, '›') : '', h('button.picker-crumb', { onclick: () => { if (n >= 3) { here = '/' + parts.slice(0, n).join('/'); paint(); } } }, p)]).filter(Boolean));
      const names = tab === 'Recents' ? FOLDERS.recents : tab === 'Favorites' ? [...favs] : here === HOME ? [...(dots ? FOLDERS.homeHidden : []), ...FOLDERS.home] : [...(dots ? FOLDERS.insideHidden : []), ...FOLDERS.inside];
      list.replaceChildren(...names.map(n => { const path = tab === 'Browse' ? `${here}/${n}` : `${HOME}/${n}`; return h('div.pk-row', null, h('button.pk-main', { onclick: () => { here = path; if (tab === 'Browse' && path.split('/').length > 5) sel.textContent = path; else { tab = 'Browse'; paint(); } } }, h('span.pk-icon', null, icon('folder')), h('span.pk-name', null, n), h('span.pk-chevron', null, icon('right'))), h('button.pk-star' + (favs.has(n) ? '.on' : ''), { 'aria-label': `${favs.has(n) ? 'Remove' : 'Add'} favorite: ${n}`, onclick: () => { favs.has(n) ? favs.delete(n) : favs.add(n); paint(); } }, icon('star', favs.has(n)))); }));
      sel.textContent = here;
    };
    paint();
    const d = dialog('Choose folder', h('div', { style: 'display:contents' }, tabs, crumbs, list, h('div.picker-foot', null, h('label.picker-hidden', null, h('input', { type: 'checkbox', onchange: e => { dots = e.target.checked; paint(); } }), ' Show hidden'), h('div.picker-current', null, h('span.picker-current-label', null, 'Selected'), sel), h('button.btn.btn-primary', { onclick: () => { dir.value = sel.textContent; d.close(); } }, 'Use this folder'))));
  }

  /* ---- a session ---- */
  // The list behind an open view is out of reach: its scrolling is locked by demo.css, its focus here.
  const lock = on => { D.querySelector('.app').inert = on; };
  function go(s, v) { leave(true); cur = s; view = v; todoOpen = false; ({ chat, term, web })[v](); lock(true); cards(); D.querySelector('#chat-close, #term-close, #browser-close').focus({ preventScroll: true }); if (v === 'chat' && s.todo && s.working) demo.finish(s); }
  function leave(quiet) {
    const s = cur, v = view; cur = null; view = ''; D.querySelectorAll('#chat, #term, #browser').forEach(e => e.remove()); D.body.classList.remove('chat-open'); lock(false);
    if (!quiet && s) { cards(); (find(key(s, v)) || D.getElementById('search')).focus({ preventScroll: true }); }
  }
  const refresh = s => { cards(); if (cur === s) ({ chat, term, web: () => {} })[view](); };
  function named(animal) {
    document.getElementById('say').textContent = 'Live demo with sample data. Close the chat to see every session.';
    document.getElementById('pet').textContent = `Bye, ${animal}. That session has a real name now.`;
  }
  const finished = s => { if (notify && cur !== s) toast(`${s.title} finished`); };

  function chat() {
    const back = hold(), s = cur, was = D.getElementById('chat'), hadLog = was?.querySelector('#chat-log'), top = hadLog && hadLog.scrollTop + hadLog.clientHeight < hadLog.scrollHeight - 40 ? hadLog.scrollTop : null;
    const bar = (id, ic, text, on) => h('button.chat-bar-btn', { id, 'aria-label': text, onclick: on }, icon(ic), h('span.chat-bar-label', null, text));
    const state = h(`span.chat-state${s.working ? '.working' : ''}`, { id: 'chat-state', role: 'status' }, s.ask ? 'Needs an answer' : s.working ? `Working… ${s.since || 0}s` : 'Waiting for you');
    const chip = h('button.chat-chip', { 'data-k': key(s, 'chip'), title: 'Session settings', 'aria-label': 'Session settings', onclick: () => settings(s) }, [s.model, effortLabel(s.agent, s.effort)?.toLowerCase()].filter(Boolean).join(' · '));
    const log = h('div.chat-log', { id: 'chat-log', 'aria-live': 'polite' }, s.log.map(([k, t]) => k === 'me' ? h('div.chat-user.chat-sent', null, h('div.chat-bubble', null, t)) : k === 'say' ? h('div.chat-text', null, h('p', null, t.split('`').map((x, i) => i % 2 ? h('code', null, x) : x)))
      : h('div.chat-tool' + (k === 'busy' ? '.running' : ''), null, h(k === 'busy' ? 'span.chat-spinner' : 'span.chat-tool-dot'), h('span.chat-tool-label', null, k === 'busy' ? ['Running ', h('code', null, t)] : t))));
    const input = h('textarea', { id: 'chat-input', rows: 1, 'aria-label': 'Message', disabled: !!s.ask, placeholder: s.ask ? 'Answer the card first' : s.working ? 'Queue a message…' : 'Message…', oninput: () => { s.draft = input.value; paint(); }, onkeydown: e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } } });
    input.value = s.draft || '';
    const btn = h('button.btn.btn-primary.btn-lg.chat-go', { type: 'submit', id: 'chat-go', disabled: !!s.ask });
    const paint = () => { const st = s.working && !input.value.trim(); btn.textContent = st ? 'Stop' : 'Send'; btn.classList.toggle('stop', !!st); };
    const submit = () => { const t = input.value.trim(); if (t) { s.draft = ''; input.value = ''; demo.send(s, t); } else if (s.working) demo.stop(s); };
    const file = h('input', { type: 'file', hidden: true, onchange: () => { if (file.files[0]) toast(`In the real thing, ${file.files[0].name} goes to your agent. Nothing was uploaded.`); file.value = ''; } });
    paint();
    const pane = h('div.chat', { id: 'chat' }, h('div.chat-bar', null, h('button.icon-btn', { id: 'chat-close', 'aria-label': 'Close chat', onclick: () => leave() }, icon('x')), h('div.chat-heading', null, h('span.chat-title', null, s.title), h('span.chat-sub', null, state, chip)),
      s.diff && bar('chat-changes', 'diff', 'Changes', () => changes(s)), bar('chat-term', 'terminal', 'Terminal', () => go(s, 'term')), remote && bar('chat-rc', 'external', 'Open in Claude', () => claude(s))),
      s.todo && h('div.chat-todo', null, h('button.chat-todo-sum', { id: 'chat-todo-sum', 'aria-expanded': String(todoOpen), onclick: () => { todoOpen = !todoOpen; chat(); D.querySelector('.chat-todo-sum').focus(); } }, `${s.done} of 5 done`), todoOpen && h('ul.chat-todo-list', null, s.todo.map((t, i) => h('li' + (i < s.done ? '.done' : ''), null, h('span.chat-todo-mark', null, i < s.done ? '✓' : i === s.done ? '•' : '○'), h('span', null, t))))),
      log, s.ask && h('div.chat-cards', null, askCard(s)), h('form.chat-form', { id: 'chat-form', onsubmit: e => { e.preventDefault(); submit(); } }, h('button.btn.btn-quiet.btn-icon.btn-lg.chat-attach', { 'aria-label': 'Attach files', disabled: !!s.ask, onclick: () => file.click() }, icon('clip')), file, input, btn));
    was ? was.replaceWith(pane) : D.body.append(pane); D.body.classList.add('chat-open');
    back(); log.scrollTop = top ?? log.scrollHeight;
  }
  function askCard(s) {
    const pick = () => s.other?.trim() || s.choice || '';
    const other = h('input.chat-card-other', { type: 'text', placeholder: 'Other answer', 'aria-label': 'Other answer', oninput: () => { s.other = other.value; s.choice = ''; mark(); } }), ok = h('button', { 'data-k': key(s, 'answer'), onclick: () => { demo.answer(s, pick()); D.getElementById('chat-input').focus({ preventScroll: true }); } }, 'Submit');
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
    const back = hold(), s = cur, was = D.getElementById('term'), had = was?.querySelector('.tty'), top = had && had.scrollTop + had.clientHeight < had.scrollHeight - 40 ? had.scrollTop : null, opts = of(s.agent), plain = s.agent === 'Terminal';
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
        if (picking) { s.model = opts[s.pick][1]; s.pick = null; s.log.push(['out', `  Model set to ${s.model}`]); cards(); }
        else if (t === '/model' && !plain) s.pick = Math.max(0, opts.findIndex(o => o[1] === s.model));
        else if (t) { demo.send(s, t); return bottom(); } // which redraws
      } else return bottom();
      term();
      const next = D.querySelector('.tty input'); next.focus({ preventScroll: true }); next.setSelectionRange(next.value.length, next.value.length); // a recalled line is typed on at its end
      bottom();
    };
    const keys = [['esc', 'Esc'], ['tab', 'Tab'], ['stab', '⇧Tab', 'Shift Tab'], ['ctrl', 'Ctrl'], ['pgup', 'PgUp'], ['pgdn', 'PgDn'], ['ctrlc', '^C', 'Control C'], ['left', '←', 'Left'], ['up', '↑', 'Up'], ['down', '↓', 'Down'], ['right', '→', 'Right'], ['enter', '⏎', 'Enter']];
    const pane = h('div.term', { id: 'term' }, h('div.term-bar', null, h('span.term-title', null, `[${s.agent}] ${s.title}`), h('span.term-status'), h('button.icon-btn', { id: 'term-close', 'aria-label': 'Close terminal', onclick: () => leave() }, icon('x'))), h('div.term-screen', null, scr), h('div.term-keys', null, keys.map(([k, t, l]) => h('button', { 'aria-label': l || t, onclick: () => press(k) }, t))));
    was ? was.replaceWith(pane) : D.body.append(pane); back(); scr.scrollTop = top ?? scr.scrollHeight;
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
    paint(); D.body.append(h('div.term.browser', { id: 'browser' }, h('div.term-bar', null, h('span.term-title', null, `Browser · [${s.agent}] ${s.title}`), h('span.term-status'), h('button.icon-btn', { 'aria-label': 'Back', onclick: () => { tab = 0; paint(); } }, icon('back')), h('button.icon-btn', { 'aria-label': 'Reload', onclick: paint }, icon('refresh')), h('button.icon-btn', { id: 'browser-close', 'aria-label': 'Close browser', onclick: () => leave() }, icon('x'))), tabs, stage));
  }

  /* ---- the device around it ---- */
  frame.addEventListener('load', () => {
    demo = globalThis.cdashDemo.create({ wait, changed: refresh, named, finished });
    D = frame.contentDocument; root = D.documentElement; root.dataset.theme = 'light'; D.body.style.setProperty('--topbar-h', '72px'); root.classList.add('as-phone'); shell();
    cur = demo.running.find(s => s.ask); view = 'chat'; chat(); lock(true); cards(); // starts on a waiting question, without taking the focus
    box.hidden = false; // only once it is drawn: no script or a broken one leaves no empty box
    // To the end of the chat. A frame drawn on a hidden page has no size to scroll yet: then once it gets one.
    const toEnd = () => { const log = D.getElementById('chat-log'); if (log) log.scrollTop = 1e6; };
    if (frame.clientHeight) toEnd(); else frame.contentWindow.addEventListener('resize', toEnd, { once: true });
    setInterval(() => { for (const s of demo.running) if (s.working) s.since = (s.since || 0) + 1; if (view === 'chat' && cur.working && !cur.ask) D.getElementById('chat-state').textContent = `Working… ${cur.since}s`; }, 1000);
  }, { once: true });
  frame.srcdoc = `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/dash.css"><link rel="stylesheet" href="/demo.css"><title>Demo</title>`;
})();
