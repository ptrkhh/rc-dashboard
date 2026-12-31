/* The Schedules dialog: the list, one schedule over it, and what can be done with it. The agent writes the
   sentences; all it says goes in as text, never markup.
   A classic script loaded before app.js, which hands it the page's `api()` and what shows and opens things. */
(function (g) {
  const $ = s => document.querySelector(s);
  const el = (tag, text, props) => {
    const e = document.createElement(tag);
    if (text != null) e.textContent = text;
    return Object.assign(e, props);
  };
  const write = (e, text) => { if (e.textContent !== text) e.textContent = text; };  // an alert is read out again, and a selection gone, with each write

  let data = null;       // the last answer
  let at = {};           // the open schedule: a new object each time one is opened, with `s`, what the last answer says of it
  let rows = new Map();  // by what they show: an update that made them anew would take the focus, or a tap that has begun
  const shown = () => $('#schedules').open, bare = () => shown() && !$('#schedule').open && !$('#new').open, found = () => data?.schedules.find(s => s.id === at.id);

  /* ---------- Asking the agent ---------- */
  const within = ms => g.AbortSignal?.timeout?.(ms);  // a request from before a sleep may never be answered
  // Of an answer that stops half-way `api()` leaves {}, and the app null.
  const whole = (got, what) => { if (!got?.[what]) throw new Error('The agent did not answer.'); return got; };
  let turn = 0, timer, lost = '';  // `lost` is why the last list did not come
  async function refresh() {
    clearTimeout(timer);
    const mine = ++turn;
    let got = null, why = '', old = false;
    try { got = whole(await S.api('/api/schedules', undefined, within(30000)), 'schedules'); } catch (e) {
      old = e.status === 404;
      why = old ? 'This agent can’t run schedules yet. Update it to use them.' : e.message;
    }
    if (mine !== turn) return;  // from before a change
    // It takes back only what another list has said, not why a button could not do its work.
    for (const p of [$('#schedules-error'), $('#schedule-error')]) if (!p.textContent || p.textContent === lost) write(p, why);
    lost = why;
    $('#schedule-new').disabled = old;
    if (got) data = got;
    paint();
    if (shown()) timer = setTimeout(() => { if (shown()) refresh(); }, 30000);
  }

  /* What a button asks for. `then` is only for who still looks at what the button was on.
     A request can fail here and be done there, so the list is asked again after every one. */
  async function act(b, path, body, then = () => {}) {
    const mine = at, inList = $('#schedules-list').contains(b), error = $(inList ? '#schedules-error' : '#schedule-error');
    const seen = () => inList ? bare() : $('#schedule').open && at === mine;
    write(error, '');
    b.disabled = mine.busy = true;
    buttons();
    try {
      const got = whole(await S.api(`/api/schedules/${path}`, body, within(180000)), path === 'delete' ? 'ok' : 'name');  // a launch may take the agent nearly two minutes
      if (seen()) then(got);
    } catch (e) { if (seen()) write(error, e.message); else S.toast(e.message); }
    b.disabled = mine.busy = false;
    buttons();
    await refresh();
    if (document.activeElement === document.body && seen()) (b.disabled || !b.isConnected ? $(inList ? '#schedules-list' : '#schedule-about') : b).focus();
  }

  /* ---------- Painting ---------- */
  function row(key, make) {
    if (!rows.has(key)) rows.set(key, make());
    return rows.get(key);
  }
  function put(box, all) {
    if (all.length === box.children.length && all.every((e, i) => e === box.children[i])) return;
    const e = document.activeElement, had = box.contains(e);
    box.replaceChildren(...all);
    if (had) (box.contains(e) ? e : box).focus({ preventScroll: true });
  }

  function listed(id) {
    const parts = ['pk-name', 'pk-line', 'pk-line', 'pk-line'].map(className => el('span', '', { className }));
    const col = el('span', null, { className: 'pk-col' }), open = el('button', null, { type: 'button', className: 'pk-main', onclick: () => openOne(id) });
    const box = el('input', null, { type: 'checkbox', className: 'switch' }), label = el('label', null, { className: 'pk-switch' }), e = el('div', null, { className: 'pk-row' });
    let busy = false;
    box.setAttribute('role', 'switch');
    box.onclick = e => { if (busy) e.preventDefault(); };
    box.onchange = async () => {
      busy = true;
      write($('#schedules-error'), '');
      try { await S.api('/api/schedules/switch', { id, on: box.checked }, within(30000)); } catch (e) {
        box.checked = !box.checked;
        if (bare()) write($('#schedules-error'), e.message); else S.toast(e.message);
      }
      busy = false;
      return refresh();
    };
    col.append(...parts.flatMap(p => [p, ' ']));  // the space keeps a screen reader from joining two words
    open.append(col); label.append(box); e.append(open, label);
    return { e, set(s) {
      [s.name, s.when, s.next, s.last].forEach((text, i) => write(parts[i], text));
      box.setAttribute('aria-label', s.name);
      if (!busy) box.checked = s.on;
    } };
  }
  function unreadable(id) {
    const e = el('div', null, { className: 'pk-row' }), said = el('p', null, { className: 'pk-text', id: `schedule-broken-${id}` }), col = el('span', null, { className: 'pk-col' });
    const b = el('button', '', { type: 'button', className: 'btn btn-danger' });
    b.setAttribute('aria-describedby', said.id);
    b.setAttribute('aria-live', 'polite');  // what cdashPopup.sure() has said elsewhere is not read out while a dialog is open
    g.cdashPopup.sure(b, { label: 'Delete', confirm: 'Delete it?', run: () => act(b, 'delete', { id }) });
    col.append(el('span', `One schedule cannot be read: ${id}`), ' ', el('span', 'It cannot be repaired here. Delete it and set it up again.', { className: 'pk-line' }));
    said.append(col); e.append(said, b);
    return { e };
  }
  // Why none starts here, if so.
  const elsewhere = () => data.noLock ? 'The agent cannot use a file it needs, so no schedule starts. See Logs.' : data.otherAgent ? 'Another agent on this computer runs these.' : '';
  const note = (text, className) => row(`note ${text}`, () => ({ e: el('p', text, { className }) })).e;
  function paintList() {
    const all = [];
    if (!data) { if (!lost) all.push(note('Loading…', 'picker-empty wait')); }
    else {
      if (elsewhere()) all.push(note(elsewhere(), 'setup-note'));
      for (const s of [...data.schedules].sort((a, b) => a.name.localeCompare(b.name))) {
        const r = row(`schedule ${s.id}`, () => listed(s.id));
        r.set(s);
        all.push(r.e);
      }
      for (const id of data.broken) all.push(row(`broken ${id}`, () => unreadable(id)).e);
      if (!data.schedules.length && !data.broken.length) all.push(note('No schedules yet.', 'picker-empty'));
    }
    put($('#schedules-list'), all);
  }

  // Only what has a chat to open is a button: not one that is just being launched, was skipped or never got its message.
  function run(r) {
    const e = el('li', null, { className: 'pk-row' });
    const open = r.open ? r.session && (() => S.openChat(r.session)) : r.sid && (() => S.resume({ sid: r.sid, displayName: at.s.name, dir: at.s.dir }));
    e.append(open ? el('button', r.text, { type: 'button', className: 'pk-main', onclick: open }) : el('span', r.text, { className: 'pk-text' }));
    return { e };
  }
  // One at a time.
  const buttons = () => { for (const what of ['run', 'change', 'delete']) $(`#schedule-${what}`).disabled = Boolean(at.busy || what === 'run' && at.s?.going); };
  function paintOne(s) {
    at.s = s;
    for (const [part, text] of Object.entries({ name: s.name, text: s.instructions, when: s.when, next: s.next, late: s.late })) write($(`#schedule-${part}`), text);
    write($('#schedule-other'), elsewhere());
    $('#schedule-other').hidden = !elsewhere();
    $('#schedule-run').hidden = Boolean(elsewhere());
    buttons();
    const n = s.runs.length;
    put($('#schedule-runs'), n ? s.runs.map((r, i) => row(`run ${s.id} ${n - i} ${JSON.stringify(r)}`, () => run(r)).e) : [row(`none ${s.last}`, () => run({ text: s.last })).e]);
  }
  function paint() {
    const s = $('#schedule').open && found();
    if (s) paintOne(s);
    else if ($('#schedule').open && data) { $('#schedule').close(); gone(); }
    paintList();  // after it: closed, it has given the focus back to a row that may leave now
  }
  const gone = () => S.toast(data.broken.includes(at.id) ? 'This schedule cannot be read.' : 'This schedule no longer exists.');

  /* ---------- Opening ---------- */
  // The second tap of two on a row lands in the schedule that the first one opened: on a run, which would start, or on a button. A key's click has no `detail`.
  // Beside the dialog and on its × there was no row, and a tap counts at once.
  const tooSoon = e => {
    if (!e.detail || e.timeStamp - at.since >= 600 || e.target === $('#schedule') || e.target.closest('#schedule-close')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  function openOne(id) {
    at = { id, since: performance.now() };
    $('#schedule').addEventListener('click', tooSoon, true);
    const change = $('#schedule-change'), start = $('#schedule-run'), drop = $('#schedule-delete');
    write($('#schedule-error'), lost);
    paintOne(found());
    change.onclick = () => act(change, 'setup', { id, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }, ({ name }) => setUp(name, { dir: at.s.dir }));
    start.onclick = () => act(start, 'run', { id }, ({ name }) => S.openChat(name, { dir: at.s.dir, title: at.s.name }));
    g.cdashPopup.sure(drop, { label: 'Delete', confirm: 'Delete it?', run: () => act(drop, 'delete', { id }, () => $('#schedule').close()) });
    if (!$('#schedule').open) S.show('schedule');
    $('#schedule-about').scrollTop = $('#schedule-text').scrollTop = 0;
  }

  // With an `id`, as from a notification, that schedule opens over the list as soon as it is there.
  async function open(id) {
    if (!shown()) {
      data = null; lost = ''; rows = new Map();
      write($('#schedules-error'), '');
      $('#schedule-new').onclick = () => S.onNew();
      paintList();
      S.show('schedules');
    }
    await refresh();
    if (!id || !data || !shown()) return;
    at = { id };
    if (found()) return openOne(id);
    $('#schedule').close();
    gone();
  }

  // The chat that sets a schedule up has just been started, and is empty until its tool is ready for the guide.
  function setUp(name, { dir }) {
    S.toast('The setup starts in a moment…', null, 10000);
    S.openChat(name, { dir });  // may have something else to say
  }

  const S = g.cdashSchedules = { api: null, show: null, onNew: null, openChat: null, resume: null, toast: null, open, setUp };
})(typeof globalThis === 'undefined' ? this : globalThis);
