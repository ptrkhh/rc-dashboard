/* The rows, cards and tabs of the main screen as HTML, from what sessions.js makes of the agent's answers.
   Pure: everything comes in as an argument, so node --test can drive it. Same IIFE shape as chat/store.js. */
(function (g) {
  const S = g.cdashSessions;
  const esc = s => (s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  const svg = (body, size, width = 2) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  const ICON = {
    work: svg('<circle cx="12" cy="12" r="9" opacity=".28"/><path d="M12 3a9 9 0 1 1-8.5 6"/>', 17, 3),
    done: svg('<path d="M5 12.5 10 17.5 19.5 7"/>', 16, 3),
    term: svg('<path d="M4 17l6-5-6-5M12 19h8"/>', 18),
    out: svg('<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>', 17),
    globe: svg('<path d="M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3.5 9.5h17M3.5 14.5h17M12 3c-5 5.5-5 12.5 0 18M12 3c5 5.5 5 12.5 0 18"/>', 18),
    chev: svg('<path d="M9 5l7 7-7 7"/>', 15, 2.6),
    pin: svg('<path d="M9 4h6l-1 6 4 4H6l4-4zM12 14v6"/>', 14),
    clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', 14),
    more: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>',
  };

  const MARKS = { needs: ['Needs you'], working: ['Working', ICON.work], starting: ['Starting', ICON.work], finished: ['Finished', ICON.done], seen: ['Seen'], terminal: ['Terminal', ICON.term] };
  function mark(state) {
    if (!MARKS[state]) state = 'seen';  // an agent newer than the page may know more states
    const [label, icon = ''] = MARKS[state];
    return `<span class="h-mark ${state}" role="img" aria-label="${label}">${icon}</span>`;
  }

  // The space before each part keeps a screen reader from joining two words.
  const part = (cls, text, attrs = '') => text ? ` <span class="${cls}"${attrs}>${esc(text)}</span>` : '';
  const time = (text, { pinned, schedule } = {}, attrs = '') => text || pinned || schedule
    ? ` <span class="h-time"${attrs}>${pinned ? `<span class="h-pin" role="img" aria-label="Pinned">${ICON.pin}</span> ` : ''}${schedule ? `<span class="h-clock" role="img" aria-label="Scheduled">${ICON.clock}</span> ` : ''}${text}</span>` : '';

  function find(model, dir) {
    const listed = [...model.live, ...model.quiet];
    // An open project may have no session any more.
    return listed.find(p => p.dir === dir) || { dir, name: S.names([dir, ...listed.map(p => p.dir)]).get(dir) };
  }
  function sorted(projects, order) {
    const at = p => order.includes(p.dir) ? order.indexOf(p.dir) : order.length;
    return [...projects].sort((a, b) => at(a) - at(b));
  }

  // Outside sessions of one folder can share a name.
  const key = r => esc(r.external ? r.sid : r.name);

  function claude(r, rc) {
    if (r.provider === 'terminal' || (!rc && r.opens !== 'claude')) return '';
    // With Remote Control off nobody sees the icon, but a row that opens in Claude follows its link.
    if (r.rcLink) return `<a ${rc ? 'class="h-claude"' : 'hidden'} data-claude="${esc(r.name)}" data-key="claude:${key(r)}" href="${esc(r.rcLink)}" target="_blank" rel="noopener" aria-label="Open ${esc(r.title)} in Claude" title="Open in Claude">${ICON.out}</a>`;
    // A session started elsewhere gets its link only when its user asks for one there.
    if (!rc || r.rcUnavailable || r.external) return '';
    return `<span class="h-claude wait" role="img" aria-label="Waiting for link…" title="Waiting for link…">${ICON.out}</span>`;
  }

  // Held, a row or a card gives the session's ID (app.js).
  const held = sid => sid ? ` data-copy="${esc(sid)}"` : '';

  // A running session, as a row or a card, and its shortcut beside it.
  function item(r, kind, title, lines, { model, chat, now }) {
    const tap = r.state === 'starting' ? 'aria-disabled="true"' : `data-${r.opens}="${esc(r.name)}"`;
    return `<div class="h-item"><button type="button" class="${kind} ${esc(r.state)}" ${tap} data-key="session:${key(r)}"${held(r.sid)}${r.name === chat ? ' aria-current="true"' : ''}>${mark(r.state)}${part('h-title', title)}${time(S.ago(r.since, now), r)}${lines}</button>${claude(r, model.rc)}</div>`;
  }
  function row(r, view, full) {
    const branch = full ? S.branch(r.git) : '';
    const still = !r.background ? '' : branch ? ', still running in background' : 'Still running in background';
    return item(r, 'h-row', r.title, part('h-line', r.state === 'starting' ? 'Starting…' : r.lastMessage) + part('h-branch', branch + still), view);
  }
  const asks = r => part('h-ask', S.needLine(r.needText || ''));
  // On its project's tab a session has its branch too.
  const full = (r, view) => r.state === 'needs' ? item(r, 'h-card', r.title, asks(r), view) : row(r, view, true);
  // On All a card goes by its project, and names the session only when the text does not tell which one it is.
  function card(r, view, short) {
    const dir = r.dir || '', { needs } = view.model;
    const named = ['terminal', 'plan', 'error'].includes(r.need) || needs.filter(n => (n.dir || '') === dir).length > 1;
    return item(r, 'h-card', find(view.model, dir).name, (named ? part('h-name', r.title) : '') + (named && short ? '' : asks(r)), view);
  }

  const web = (p, named) => p.web ? `<button type="button" class="h-web" data-web="${esc(p.web)}" data-key="web:${esc(p.dir)}" title="Browser" aria-label="Browser of ${esc(p.name)}">${ICON.globe}${named ? '<span>Browser</span>' : ''}</button>` : '';
  // `open` is for those that fold a list again.
  const more = (what, text, open) => `<button type="button" class="h-more" data-more="${what}" data-key="more:${what}"${open === undefined ? '' : ` aria-expanded="${open}"`}>${text}${ICON.chev}</button>`;

  const TOOLS = { claude: 'Claude', codex: 'Codex', opencode: 'OpenCode' };
  function old(s, { opened, pick, now }, project, pinned) {
    const sid = esc(s.sid), open = opened.has(s.sid), id = name => ` id="h-${name}-${sid}"`;
    const all = s.summary || `↳ ${s.prompts.length ? s.prompts.join(' · ') : 'No conversation preview available'}`, match = s.matchLine && `↳ "${s.matchLine}"`;
    const both = open && (s.summary || s.prompts.length) && match, said = both ? all : match || all;  // unfolded, a match has the summary below it
    const about = ['time', project && 'project', both && 'match', 'about'].filter(Boolean).map(name => `h-${name}-${sid}`).join(' ');
    const button = `<button type="button" class="h-row past" data-past="${sid}" data-key="past:${sid}"${held(s.sid)} aria-expanded="${open}" aria-labelledby="h-title-${sid}" aria-describedby="${about}">${part('h-title', S.title(s), id('title'))}${time(S.when(s.ts, now), { pinned }, id('time'))}${part('h-line', project, id('project'))}${part('h-about brief', both, id('match'))}${part(said === s.summary ? 'h-about' : 'h-about brief', said, id('about'))}</button>`;
    if (!open) return `<div class="h-item">${button}</div>`;
    return `<div class="h-item open">${button}<div class="h-open">${part('h-facts', [TOOLS[S.tool(s)], s.branch].filter(Boolean).join(', '))}${pick(s)}<button type="button" class="h-resume" data-resume="${sid}" data-key="resume:${sid}">Resume</button><button type="button" class="h-menu" data-menu="past" data-sid="${sid}" data-key="menu:${sid}" aria-haspopup="menu" aria-expanded="false" aria-label="More" title="More">${ICON.more}</button></div></div>`;
  }
  // One string for each past session, so that home.js can paint again only those that changed.
  function past(model, view, named) {
    const { pinned = [], sessions = [] } = view.earlier || {}, project = s => named && find(model, s.dir || '').name;
    return [...pinned.map(s => old(s, view, project(s), true)), ...sessions.map(s => old(s, view, project(s)))];
  }

  const head = p => `<div class="h-head"><h2 class="h-project"><button type="button" data-project="${esc(p.dir)}" data-key="project:${esc(p.dir)}"><span>${esc(p.name)}</span>${ICON.chev}</button></h2>${web(p)}</div>`;

  // `model` is null until the first answer, and then there is nothing to show.
  function all(model, view) {
    if (!model) return '';
    view = { ...view, model };
    const { needs, quiet } = model;
    const cards = (view.moreNeeds ? needs : needs.slice(0, 6)).map(r => card(r, view, needs.length > 4)).join('');
    const projects = sorted(model.live, view.order).map(p => {
      const rows = p.rows.filter(r => r.state !== 'needs');
      return rows.length ? `<section>${head(p)}${rows.map(r => row(r, view)).join('')}</section>` : '';
    }).join('');
    const rest = (view.allQuiet ? quiet : quiet.slice(0, 3)).map(p => `<button type="button" class="h-quiet" data-project="${esc(p.dir)}" data-key="project:${esc(p.dir)}">${part('h-title', p.name)}${time(S.when(p.at, view.now))}</button>`).join('');
    const older = view.earlier && (view.earlier.more || view.earlier.pinned.length || view.earlier.sessions.length);
    if (!model.rows.length && !quiet.length && !older) return '<p class="h-none">No sessions yet. Press +, choose a folder and launch one.</p>';
    return (needs.length
      ? `<h2 class="h-label you">Needs you</h2><div class="h-cols${needs.length > 4 ? ' short' : ''}">${cards}</div>${needs.length > 6 ? more('needs', view.moreNeeds ? 'Show fewer' : `${needs.length - 6} more`, Boolean(view.moreNeeds)) : ''}`
      : model.old ? '' : '<p class="h-none">Nothing needs you.</p>')  // an older agent does not say who waits
      + (projects && `<div class="h-cols">${projects}</div>`)
      + (rest && `<div class="h-cols h-rest">${rest}${quiet.length > 3 ? more('quiet', view.allQuiet ? 'Show fewer' : 'All projects', Boolean(view.allQuiet)) : ''}</div>`);
  }

  // Of a project: its folder and its browser, then what runs there.
  const top = (model, dir) => part('h-path', dir) + web(find(model, dir), true);
  function project(model, dir, view) {
    if (!model) return '';
    view = { ...view, model };
    return (find(model, dir).rows || []).map(r => full(r, view)).join('');
  }

  // What S.found() made. One string for each project and for "Show more", as in past().
  function results(groups, view) {
    const made = groups.map(p => `<section class="h-cols">${head(p)}${p.rows.map(r => full(r, view)).join('')}${p.past.map(s => old(s, view, '', s.pinned)).join('')}</section>`);
    return view.more ? [...made, more('past', 'Show more')] : made;
  }

  function tabs(model, { tab, order }) {
    if (!model) return '';
    const open = tab === null || model.live.some(p => p.dir === tab) ? [] : [find(model, tab)];
    const button = (attr, key, on, body) => `<button type="button" role="tab" ${attr} data-key="${key}" aria-selected="${on}" tabindex="${on ? 0 : -1}">${body}</button>`;
    const n = model.needs.length;
    return button('data-all', 'all', tab === null, `All${n ? ` <span class="h-count" role="img" aria-label="${n} ${n > 1 ? 'need' : 'needs'} you">${n}</span>` : ''}`)
      + sorted([...model.live, ...open], order).map(p => button(`data-project="${esc(p.dir)}"`, `project:${esc(p.dir)}`, p.dir === tab,
        `<span>${esc(p.name)}</span>${p.rows?.some(r => r.state === 'needs') ? ' <span class="h-dot" role="img" aria-label="Needs you"></span>' : ''}`)).join('');
  }

  g.cdashHtml = { esc, all, tabs, top, project, past, results, more, ICON };
})(typeof globalThis === 'undefined' ? this : globalThis);
