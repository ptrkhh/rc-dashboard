/* The chat screen: one WebSocket to the agent, frames through cdashChatStore,
   rows to DOM by key. Conversation text reaches markup only through
   cdashMd.render; everything else is textContent. Touches the DOM only inside
   functions, so node --test can import it for its pure helpers. */
(function (g) {
  const $ = s => document.querySelector(s);
  const RETRY = [1000, 2000, 5000, 10000];
  const NEAR = 80; // px from the bottom that still counts as following
  const CONFIRM = 10000; // ms after which the agent itself says that a message is not confirmed
  // The answers that only the socket that asked gets.
  const REPLY = { send: 'ack', answer: 'answered', set: 'set', menu: 'menu', rewind: 'rewound', rewind_undo: 'rewound', aside: 'aside', upload: 'uploaded' };
  const owed = (kind, f) => kind + ' ' + (f.cid ?? f.ref ?? f.id ?? '');
  const TWICE = 600; // ms in which the second tap of two may come down on what took the place of the first
  let c = null;    // the open chat
  let wired = false;

  /* What the composer offers: 'send' while idle, 'stop' while a turn runs or
     a message is still on its way, 'off' when typing would go nowhere useful.
     A subagent is never stopped from here. */
  function composerMode(state, hasPending) {
    const { sub } = state;
    if (state.waiting || state.ended || state.unreadable) return 'off';
    if (sub) return !sub.asking && ['agent', 'main'].includes(sub.to) ? 'send' : 'off';
    return state.working || hasPending ? 'stop' : 'send';
  }
  // Stop while a turn runs and nothing would go out: an empty box, and no chip but failed ones.
  const stopOffered = (mode, text, u) => mode === 'stop' && !text && u.items.every(i => i.error);
  // What the main session's last reply left open. Nothing else says so here, and a message that it passes on starts a new turn.
  const OPEN = { reply: 'The main session asked you something.', error: 'The main session stopped with an error.' };
  // What stands above the field of a subagent's chat, and whether the way to the main chat stands beside it.
  function subLine({ sub, ended, unreadable }, need) {
    if (!sub || ended || unreadable) return ['', false];
    if (sub.asking) return ['The main session needs your answer first.', true];
    if (sub.to === 'no') return ['The main session is waiting for this agent. You can write to it once it has finished.', false];
    const finished = sub.to === 'main' && !sub.running && 'This agent has finished. The main session will pass your message on.';
    return [[OPEN[need], finished].filter(Boolean).join(' '), !!OPEN[need]];
  }
  const pending = s => s.mine.some(m => m.seq == null && (m.status === 'sending' || m.status === 'sent'));

  const busy = s => s.working || s.waiting || s.asks.length > 0 || pending(s);
  const said = s => cdashChatStore.rows(s).filter(r => r.kind === 'text');
  // It waits, and no card says for what: only its Terminal can answer.
  const inTerminal = (s, now) => cdashChatStore.needsTerminal(s, now - (s.waitSince || 0));

  // Where the session stands, the first that fits. `row` is the session in the last list; an older agent gives it no `state`.
  function statusText(s, row, now) {
    const { state, need, since, background } = row || {}, ago = g.cdashSessions.ago(since, now);
    const past = comma => !ago ? '' : ago === 'now' ? ' just now' : comma + ' ' + ago + ' ago';
    const say = (text, kind = '') => ({ text, kind });
    if (s.ended) return say('Ended');
    if (s.sub) return !s.heard ? say('') : s.sub.running ? say('Working', 'work') : say('Finished');
    if (s.asks.length) return say('Needs your answer', 'you');
    if (inTerminal(s, now)) return say('Waiting in Terminal', 'you');
    if (s.working) return say(state === 'working' && ago && ago !== 'now' ? 'Working, ' + ago : 'Working', 'work');
    if (need === 'reply') return say('Asked you' + past(','), 'you');
    if (need === 'error') return say('Stopped with an error' + past(','), 'you');
    if ((state === 'finished' || state === 'seen') && said(s).some(r => !r.own)) return say('Finished' + past('') + (background ? ', still running in background' : ''));
    return say('');
  }

  // The paragraph that asks: the last one with the agent's `text`, or else with a question mark. Only the plain text of both counts.
  const plain = t => t.replace(/[`*_~]/g, '').replace(/\s+/g, ' ').trim();
  function asking(paragraphs, text) {
    const want = plain(text || ''), has = part => paragraphs.filter(p => plain(p.textContent).includes(part)).pop();
    return want && has(want) || has('?') || null;
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function wireOnce() {
    if (wired) return;
    wired = true;
    const log = $('#chat-log');
    // A card or the keyboard of a phone takes some of the height: the end of the log stays in sight, and so does the field in a card that is being typed in.
    new ResizeObserver(() => { if (c?.follow) log.scrollTop = log.scrollHeight; }).observe(log);
    addEventListener('resize', () => { const at = document.activeElement; if (at?.closest('#chat-cards')) at.scrollIntoView({ block: 'nearest' }); });
    // `detail` is 0 for a click by a key or a script.
    $('#chat').addEventListener('click', e => {
      if (!e.detail || ![...came].some(([el, at]) => el.contains(e.target) && performance.now() - at < TWICE)) return;
      e.preventDefault();
      e.stopPropagation();
    }, true);
    // A held Enter on a line would go on pressing the ← that gets the focus. On the arrows of the search it goes through the matches.
    $('#chat').addEventListener('keydown', e => { if (e.key === 'Enter' && e.repeat && e.target.closest('button') && !$('#chat-find').contains(e.target)) e.preventDefault(); });
    const scrolled = () => {
      if (!c) return;
      if (log.scrollTop !== c.held) c.held = null;
      c.follow = atEnd(log) && c.held == null;
      $('#chat-jump').hidden = atEnd(log);
      askPage(log);
    };
    log.addEventListener('scroll', scrolled);
    log.addEventListener('toggle', scrolled, true);  // the opened guide moves the end away: it is read from its top
    $('#chat-jump').addEventListener('click', () => {
      if (!c) return;
      c.follow = true;
      log.scrollTop = log.scrollHeight;
      $('#chat-jump').hidden = true;
    });
    log.addEventListener('click', e => {
      const b = e.target.closest('[data-tools]');
      if (b && c) showTools(b.dataset.tools);
      const a = e.target.closest('[data-agent]');
      if (a && c) c.opts.openAgent(a.dataset.agent);
      const v = e.target.closest('[data-view]');
      if (v && c) cdashAttach.view(v.dataset.view);
    });
    log.addEventListener('click', e => {
      if (!c) return;
      const t = e.target;
      const code = t.closest('[data-copy-code]');
      if (code) { c.opts.copy(code.previousSibling.textContent); return; }
      const think = t.closest('[data-think]');
      if (think) { const k = think.dataset.think; if (!c.opened.delete(k)) c.opened.add(k); schedule(); return; }
      const undo = t.closest('[data-undo]');
      if (undo) { if (!c.rewinding && sendFrame({ t: 'rewind_undo' })) c.rewinding = undo; return; }
      const rowEl = t.closest('[data-row]');
      const row = rowEl && (c.rows || []).find(r => r.key === rowEl.dataset.row);
      if (!row) return;
      const act = t.closest('[data-act]')?.dataset.act;
      if (act === 'copy') c.opts.copy(row.text);
      else if (act === 'rewind') { if (cdashChatStore.canRewind(c.state, row)) showRewind(row); }
      else if (!t.closest('button, a, input, summary') && !getSelection().toString()) toggleActions(row.key);
    });
    log.addEventListener('keydown', e => {
      if (!c || (e.key !== 'Enter' && e.key !== ' ') || !e.target.dataset?.row) return;
      e.preventDefault();
      toggleActions(e.target.dataset.row);
    });
    const main = () => c?.opts.agent ? null : c;  // a subagent takes no commands, and nothing is searched in its chat
    cdashMenu.wire(sendFrame, () => main()?.state ?? null);
    cdashFind.wire({ chat: main, send: f => post(c.ws, f), schedule });
    $('#chat-sheet-close').addEventListener('click', () => $('#chat-sheet').close());
    $('#chat-changes').addEventListener('click', () => { if (c) cdashSheets.openDiff(c); });
    $('#chat-chip').addEventListener('click', () => { if (c) cdashSheets.refresh(c); }); // Usage, as the settings open
    $('#chat-running').addEventListener('click', () => { if (c) cdashSheets.openRunning(c, $('#chat-running')); });
    $('#chat-browser').addEventListener('click', () => c?.opts.openBrowser());
    $('#chat-sites').addEventListener('click', () => c?.opts.sites($('#chat-sites')));
    $('#chat-term').addEventListener('click', () => c?.opts.openTerm());
    $('#chat-sub-main').addEventListener('click', () => {
      const main = c && under.get(draftKey({ name: c.opts.name }));
      if (main) main.need = null;  // to the question, also when it was there before
      c?.opts.openMain();
    });
    // Only CSS knows what the bar has room for. The rest is in the menu.
    $('#chat-more').addEventListener('click', () => {
      const x = c, rest = [['#chat-search', cdashFind.open], ['#chat-running', x => cdashSheets.openRunning(x, $('#chat-more'))], ['#chat-changes', cdashSheets.openDiff], ['#chat-sites', x => x.opts.sites($('#chat-more'))]].map(([id, run]) => [$(id), run]).filter(([b]) => !b.hidden && !b.getClientRects().length);
      x?.opts.menu($('#chat-more'), rest.map(([b, run]) => ({ label: b.textContent, run: () => { if (c === x) run(x); } })));
    });
    log.addEventListener('click', e => {
      const b = e.target.closest('[data-edit],[data-again],[data-dismiss]');
      if (!b || !c) return;
      const cid = b.dataset.edit ?? b.dataset.again ?? b.dataset.dismiss;
      const m = c.state.mine.find(x => x.cid === cid);
      if (!m) return;
      // No other device shall offer it any more. Offline it stays; once the session has ended nobody offers it.
      const forget = () => !c.opts.agent || c.done || sendFrame({ t: 'forget', cid });
      if (b.dataset.again !== undefined) { if (resend(c.state, cid, submitText)) forget(); }
      else if (forget()) {
        cdashChatStore.dropMine(c.state, cid);
        if (b.dataset.edit !== undefined) { toBox(m.text); c.uploads.restore(m.files); }
      }
      schedule();
    });
    $('#chat-held').addEventListener('click', e => {
      const b = e.target.closest('[data-op]');
      if (!b || !c) return;
      const h = c.state.held.find(x => x.id === b.dataset.id);
      if (!h || !sendFrame({ t: 'held', op: b.dataset.op === 'now' ? 'now' : 'remove', id: h.id })) return;
      if (b.dataset.op === 'edit') { toBox(h.text); c.uploads.restore(h.files); }
    });
    for (const id of ['#chat-banner', '#chat-wait']) $(id).addEventListener('click', e => { if (e.target.closest('[data-open-term]')) c?.opts.openTerm(); });
    const input = $('#chat-input');
    $('#chat-form').addEventListener('submit', e => {
      e.preventDefault();
      if (!c) return;
      const text = input.value.trim();
      // A side question: answered in its sheet, never sent to the session.
      const q = c.opts.agent ? null : cdashSheets.btw(text);
      if (q !== null) {
        input.value = '';
        saveDraft();
        grow();
        renderComposer();
        cdashSheets.openAside(c, q);
        return;
      }
      const mode = composerMode(c.state, pending(c.state));
      const u = c.uploads;
      if (mode === 'off') return;
      if (stopOffered(mode, text, u)) { sendFrame({ t: 'stop' }); return; }
      const ready = u.ready();
      if (u.pending() || (!text && !ready.length)) return;
      if (submitText(text, ready)) {
        input.value = '';
        saveDraft();
        c.hint = '';
        // remove(), not clear(): an upload removed mid-flight still holds the queue until the agent answers it.
        for (const i of [...u.items]) u.remove(i.key);
        grow();
        renderComposer();
      }
    });
    input.addEventListener('keydown', e => {
      // Enter inserts a newline on touch keyboards; a hardware keyboard sends.
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer: fine)').matches) {
        e.preventDefault();
        $('#chat-form').requestSubmit();
      }
    });
    input.addEventListener('input', () => { grow(); if (c) { saveDraft(); renderComposer(); } });
    cdashAttach.wire(() => c?.uploads ?? null, schedule);
    document.addEventListener('visibilitychange', () => {
      if (!c || c.done) return;
      if (document.hidden) { c.hid = Date.now(); return; }
      const x = c, slept = Date.now() - x.hid > 60000;  // long enough for its socket to have died with nobody to say so
      if (!slept && (!x.link || x.next || x.ws?.readyState === 0)) return;
      if (slept) {
        x.checking = true;
        setTimeout(() => { if (c === x && x.checking) away(x); }, 1000);
      }
      connect();
    });
    // A socket that died with the network can look open for minutes, so a new one is dialled. Also when the browser goes offline: an agent on this device answers all the same.
    for (const type of ['online', 'offline']) addEventListener(type, () => {
      if (!c || c.done) return;
      away(c);
      connect();
    });
  }

  // The chats that the open one was opened from, by the keys of their drafts. ← goes on there as after a lost connection:
  // with what was loaded, and with the messages that nobody has answered yet.
  let under = new Map();

  // With `agent` it is the chat of that subagent, which the agent has to confirm; `nested` when another subagent started it.
  // `left` is the subagent whose chat was just closed.
  function open(opts) {
    const same = c?.opts.name === opts.name, below = same ? under : new Map(), kept = opts.left && below.get(draftKey(opts));
    if (same && !opts.left) below.set(draftKey(), { state: c.state, need: c.row?.need && c.row.since, files: c.uploads.ready(), unsent: c.uploads.items.filter(i => i.file && !['done', 'refused'].includes(i.state)).map(i => i.file) });
    if (c) close();
    under = below;
    kept?.state.streams.clear();  // what came of them meanwhile is missing
    wireOnce();
    c = {
      opts, state: kept?.state ?? Object.assign(cdashChatStore.initial(), opts.agent && { sub: {}, nested: opts.nested }), left: opts.left, nodes: new Map(), raf: 0,
      ws: null, next: null,  // the socket in use, and the one that is dialled beside it
      sockets: new Set(),    // these two, and those that are out of use and owe an answer
      turn: null,            // the last dial: only that one counts
      carrier: null,         // the socket that the file on its way goes by
      hid: Date.now(), checking: false,  // when the page was hidden, and whether the chat is asked if it is still there
      attempt: 0, refused: 0, retryTimer: 0, done: false, follow: true, paging: false, paged: false,
      link: 'Connecting…', clock: 0,
      now: Date.now(),  // stands still while the connection is gone or in doubt, and with it every time that counts
      acted: null, opened: new Set(), todoOpen: false, todoSig: null, hint: '',  // row with its action line, open Thinking rows
      rewinding: null,  // the button whose rewind or undo awaits its `rewound`
      row: null, project: '', others: 0,  // what the last list says, see row()
      end: el('button', 'chat-end'), endAs: '',  // "End session" under the last reply, and its second step
      asked: {},  // the paragraph that asks, in which reply
      cards: '',  // the IDs of the open ones
      find: null,  // the search, while its bar is open
      held: null,  // where it scrolled to: a match in the last screen stays in sight while a reply comes in below
    };
    c.end.type = 'button';
    c.end.hidden = true;
    c.end.setAttribute('aria-live', 'off');  // it is no message
    came.clear();
    if (opts.agent || opts.left) came.set($('#chat'), performance.now());  // it took the place of another chat
    cdashCards.open(opts.name);
    $('#chat').classList.toggle('sub', !!opts.agent);
    $('#chat-close').title = opts.agent ? 'Back' : 'Close chat';
    $('#chat-title').textContent = opts.name;
    $('#chat-title').title = '';
    $('#chat-project').textContent = '';
    delete $('.chat-heading').dataset.copy;
    $('#chat-foot').hidden = !!opts.agent;
    $('#chat-others').hidden = $('#chat-browser').hidden = true;
    $('#chat-more').hidden = $('#chat-running').hidden = true;  // closes the menu of the session before
    $('#chat-log').textContent = '';
    $('#chat-jump').hidden = true;
    $('#chat').hidden = false;
    $('#chat-input').value = opts.store.get(draftKey()) || '';
    grow();
    c.clock = setInterval(() => { if (!c || still(c)) return; renderStatus(); renderTimes(); cdashSheets.refresh(c); }, 1000);
    const x = c;
    x.send = f => c === x && sendFrame(f);  // for the sheets: never onto a later chat's socket
    x.uploads = new cdashAttach.Uploads({
      // A file begins with a frame of text, on the socket in use by then, and all of it goes by that one.
      send: d => {
        if (typeof d === 'string') return post(x.carrier = x.ws, JSON.parse(d));
        if (x.carrier?.readyState !== WebSocket.OPEN) return false;
        x.carrier.send(d);
        settle(x, x.carrier);
        return true;
      },
      buffered: () => x.carrier?.bufferedAmount ?? 0,
      onChange: () => { if (c === x) schedule(); },
    });
    if (kept) { x.uploads.restore(kept.files); kept.unsent.forEach(f => x.uploads.add(f)); x.knew = kept.need; }
    x.unwatch = watchFocus(on => { for (const ws of x.sockets) post(ws, { t: 'focus', on }); });
    schedule();
    connect();
  }

  function close() {
    if (!c) return;
    const x = c;
    c = null;
    under = new Map();
    clearTimeout(x.retryTimer);
    clearInterval(x.clock);
    x.unwatch?.();
    x.uploads.clear();
    if (x.raf) cancelAnimationFrame(x.raf);
    for (const ws of x.sockets) ws.close();
    $('#chat').hidden = true;
    $('#chat-log').textContent = '';
    $('#chat-held').textContent = '';
    $('#chat-cards').textContent = '';
    if ($('#chat-sheet').open) $('#chat-sheet').close();
    if ($('#chat-viewer').open) $('#chat-viewer').close();
    cdashAttach.renderChips(null);
    cdashMenu.reset();
    cdashFind.close();
  }

  // The socket in use stays so until the new one has said `hello`.
  async function connect() {
    const x = c, turn = x.turn = {}, { next } = x;
    const s = x.state;
    clearTimeout(x.retryTimer);
    x.next = null;
    if (next) drop(x, next);
    const q = '/api/chat?name=' + encodeURIComponent(x.opts.name)
      + (x.opts.agent ? '&agent=' + encodeURIComponent(x.opts.agent) : '')
      + (s.epoch ? '&after=' + s.head + '&epoch=' + encodeURIComponent(s.epoch) : '');
    let url;
    try { url = await x.opts.wsUrl(q); }
    catch { if (c === x && x.turn === turn) retry(x); return; }
    if (c !== x || x.turn !== turn) return; // closed, ended or dialled again while resolving the URL
    clearTimeout(x.retryTimer);  // the one in use may have gone meanwhile
    const ws = new WebSocket(url);
    ws.owes = new Set();
    x.sockets.add(ws);
    if (x.ws) x.next = ws; else x.ws = ws;
    const late = setTimeout(() => ws.onclose({}), 15000);  // never dialled through, or silent since: a dead one takes long to say that it closed
    let opened = false;
    ws.onopen = () => { opened = true; };
    ws.onmessage = e => {
      if (c !== x || !x.sockets.has(ws)) return;
      let f;
      try { f = JSON.parse(e.data); } catch { return; }
      if (f.t === 'hello') {
        clearTimeout(late);
        if (ws === x.next) {
          const old = x.ws;
          Object.assign(x, { ws, next: null, paging: false });
          settle(x, old);
        }
        if (!x.next) { clearTimeout(x.retryTimer); Object.assign(x, { attempt: 0, refused: 0, link: '', checking: false }); }
        x.base = httpBase(url);
        post(ws, { t: 'focus', on: focusNow() });
        cdashChatStore.doubt(x.state);
        setTimeout(() => { if (c === x && x.ws === ws) { cdashChatStore.giveUp(x.state); schedule(); } }, CONFIRM);
      }
      const reply = owed(f.t, f), mine = ws.owes.has(reply);
      if (f.t !== 'aside' || f.done) ws.owes.delete(reply);
      if (ws !== x.ws) {
        if (!mine) return;  // the one in use says it too
        settle(x, ws);
      }
      if (x.opts.agent && f.t === 'state') {
        // An agent from before this ignores which chat was asked for, and answers with the session's.
        if (!f.sub) { x.opts.openMain(); return; }
        ws.sub = true;
      }
      if (f.t === 'uploaded') { x.uploads.onFrame(f); return; }
      if (f.t === 'rewound') { rewound(f); return; }
      if (f.t === 'stop') { x.opts.toast?.(f.error); return; }  // comes only when Stop failed
      if (f.t === 'aside') { cdashSheets.onFrame(x, f); return; }
      if (f.t === 'page') {
        const asked = x.paging;
        x.paging = false;
        if (asked !== x.state.epoch) { schedule(); return; }  // its rows are of the conversation before a cut
        x.paged = true;
      }
      const wasWaiting = x.state.waiting;
      const prevAsks = x.state.asks.length;
      cdashChatStore.apply(x.state, f);
      cdashFind.onFrame(x, f);
      const hadAsks = prevAsks > 0 && x.state.asks.length === 0;
      if (x.state.waiting && (!wasWaiting || hadAsks)) { x.state.waitSince = Date.now(); setTimeout(() => { if (c === x) schedule(); }, 550); } // "Answer in Terminal" waits 500 ms for a card
      schedule();
    };
    ws.onclose = e => {
      if (c !== x || !x.sockets.has(ws)) return; // the page closed it
      const { next } = x, used = ws === x.ws;
      drop(x, ws);
      if (!used && ws !== next) return;
      if (e.code === 4000) {
        for (const other of x.sockets) drop(x, other);
        Object.assign(x, { ws: null, next: null, turn: null, done: true, link: '', checking: false });
        Object.assign(x.state, { ended: true, asks: [] });
        cdashChatStore.doubt(x.state);
        cdashChatStore.giveUp(x.state);  // nobody is left to say more
        schedule();
        return;
      }
      x.next = null;
      if (used) Object.assign(x, { ws: next, paging: false });
      if (used && next) { away(x); return; }  // a new one is on its way
      if (e.code === 4002) { connect(); return; } // fell behind: catch up from the last position now
      // A refused upgrade says only 1006: ask over fetch, which 401s into a reload. An answer before the next dial means that
      // the network is there and the agent refuses. A subagent it refuses three times in a row, as after `/clear`, is gone.
      if (!opened) x.opts.api?.('/api/hostinfo')?.then(() => {
        if (c !== x || x.turn !== turn || !x.opts.agent || ++x.refused !== 3) return;
        x.opts.toast?.('This agent could not be opened.');
        if (!$('#chat-input').value.trim() && !x.state.mine.length) x.opts.openMain();  // what the user wrote stays in sight
      }, () => { x.refused = 0; });
      retry(x);
    };
  }

  // Closed for good: what waited for its answers will not get them.
  function drop(x, ws) {
    clearTimeout(ws.idle);
    x.sockets.delete(ws);
    ws.close();
    if (c !== x) return;
    const owes = kind => [...ws.owes].some(k => k.startsWith(kind + ' '));
    if (owes('uploaded')) x.uploads.lost();
    if (owes('rewound') && x.rewinding) { x.rewinding.disabled = false; x.rewinding = null; }
    if (owes('aside')) cdashSheets.lost(x);
    if (owes('set')) cdashMenu.lost();
    if (owes('answered')) cdashCards.lost();
    schedule();
  }

  // A socket out of use lives on for the answers it owes.
  function settle(x, ws) {
    clearTimeout(ws.idle);
    if (ws === x.ws || ws === x.next || !x.sockets.has(ws)) return;
    if (!ws.owes.size) { drop(x, ws); return; }
    // shortcut: a side question, a file or a rewind that is silent for a minute counts as lost, wait longer if slow ones get cut off
    ws.idle = setTimeout(() => drop(x, ws), [...ws.owes].some(k => /^(aside|uploaded|rewound) /.test(k)) ? 60000 : CONFIRM);
  }

  const atEnd = log => log.scrollHeight - log.scrollTop - log.clientHeight < NEAR;

  // Older history is wanted once the latest messages are in, from two screens before the top or for a match in it.
  function needPage(s, paging, top, view, wanted = false) {
    return s.more && s.head >= s.due && !paging && (wanted || top < 2 * view);
  }

  function askPage(log) {
    const wanted = !!c.find && cdashFind.wants(c.find, c.state);
    if (!needPage(c.state, c.paging, log.scrollTop, log.clientHeight, wanted)) return;
    c.paging = post(c.ws, { t: 'page', before: c.state.first, limit: wanted ? 200 : 50 }) && c.state.epoch;
  }

  // How far the rows on the screen went, by the first of them that is still there: an older page can merge a row into one above it.
  function moved(was, place) {
    for (const [key, y] of was) { const now = place(key); if (now != null) return now - y; }
    return 0;
  }

  // Thumbnails load over http(s) from the agent the socket reached: in the apps that is not the page's origin.
  // The socket URL minus its /api/chat part, so a profile's path prefix stays.
  const httpBase = url => url.slice(0, url.indexOf('/api/chat')).replace(/^ws/, 'http');

  // Send again: the row goes only once the text has been sent, so offline it stays.
  function resend(state, cid, send) {
    const m = state.mine.find(x => x.cid === cid);
    if (!m || !send(m.text, m.files ?? [])) return false;
    cdashChatStore.dropMine(state, cid);
    return true;
  }

  function post(ws, f) {
    if (ws?.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(f));
    if (REPLY[f.t]) ws.owes.add(owed(REPLY[f.t], f));
    return true;
  }

  function sendFrame(f) {
    if (!c) return false;
    // A side question is cancelled where it was asked.
    const cancels = f.t === 'aside_cancel', asked = cancels && [...c.sockets].find(ws => ws.owes.delete(owed('aside', f))), ws = asked || c.ws;
    // While the chat says that it has no connection, a socket that looks open can be dead. And one that has not said yet
    // that it is the subagent's could lead to the session itself.
    if (c.link && !cancels || c.opts.agent && !ws?.sub || !post(ws, f)) { c.opts.toast?.('Offline'); return false; }
    settle(c, ws);
    return true;
  }

  function submitText(text, files = []) {
    const cid = crypto.randomUUID();
    if (!sendFrame({ t: 'send', cid, text, files: files.map(f => f.id) })) return false;
    cdashChatStore.addMine(c.state, cid, text, files);
    c.follow = true;
    schedule();
    return true;
  }

  function toBox(text) {
    const input = $('#chat-input');
    input.value = input.value ? input.value + '\n' + text : text;
    saveDraft();
    grow();
    input.focus();
    renderComposer();
  }

  // ponytail: keyed by tmux name and never expire; a later session reusing the name finds the old draft. Expire by age if that shows.
  const draftKey = ({ name, agent } = c.opts) => 'cdash-draft:' + name + (agent ? '/' + agent : '');
  // Attachments are not kept: only the text.
  function saveDraft() {
    const v = $('#chat-input').value;
    if (v.trim()) c.opts.store.set(draftKey(), v); else c.opts.store.remove(draftKey());
  }

  // The answer to a rewind or an undo. The cut's reload comes before it, and leaves the box alone.
  function rewound(f) {
    const sheet = $('#chat-sheet');
    const by = c.rewinding;
    c.rewinding = null;
    if (!f.ok) {
      c.opts.toast?.(f.error || 'Rewind failed');
      if (by) by.disabled = false;
      return;
    }
    if (sheet.open && sheet.dataset.kind === 'rewind') sheet.close();
    if (f.text) toBox(f.text);
    const n = f.attachments || 0;
    c.hint = f.uuid && n > 0 ? 'This prompt had ' + n + (n === 1 ? ' attachment' : ' attachments') + '; attach them again' : '';
    schedule();
  }

  function showRewind(row) {
    const sheet = $('#chat-sheet');
    if (sheet.open || c.rewinding) return;
    sheet.dataset.kind = 'rewind';
    $('#chat-sheet-title').textContent = 'Rewind to here?';
    const body = $('#chat-sheet-body');
    body.textContent = '';
    body.append(el('p', 'chat-rewind-text', 'The conversation goes back to before this message. Its text returns to the composer.'));
    let files = null;
    if (c.state.tool === 'codex') body.append(el('p', 'chat-rewind-text', 'Files stay as they are.'));
    else {
      const label = el('label', 'chat-rewind-files');
      files = el('input');
      files.type = 'checkbox';
      label.append(files, ' Also restore files');
      body.append(label);
    }
    const bar = el('div', 'chat-rewind-actions');
    const cancel = el('button', '', 'Cancel');
    const go = el('button', 'chat-rewind-go', 'Rewind');
    cancel.type = go.type = 'button';
    cancel.onclick = () => sheet.close();
    go.onclick = () => { if (!c.rewinding && sendFrame({ t: 'rewind', uuid: row.uuid, files: !!files?.checked })) { go.disabled = true; c.rewinding = go; } };
    bar.append(cancel, go);
    body.append(bar);
    c.opts.showSheet();
  }

  function grow() {
    const input = $('#chat-input');
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, innerHeight * 0.4) + 'px';
  }

  const still = x => x.link || x.checking || document.hidden;
  function away(x) {
    x.link = navigator.onLine === false ? 'Offline' : 'Reconnecting…';
    schedule();
  }
  function retry(x) {
    away(x);
    clearTimeout(x.retryTimer);
    x.retryTimer = setTimeout(() => { if (c === x) connect(); }, RETRY[Math.min(x.attempt++, RETRY.length - 1)]);
  }

  function schedule() {
    if (c && !c.raf) c.raf = requestAnimationFrame(render);
  }

  const STATUS = { sending: 'Sending…', queued: 'Waiting for Claude', held: 'Held', unconfirmed: 'Not confirmed', returned: 'Not sent', refused: 'Not sent' };
  // Of a message to a subagent. There is no time limit: it is read between two steps, and sent again it could arrive twice.
  const MAIL = { sent: 'Waiting for the agent to read it', passing: 'Asking the main session to pass it on…', passed: 'Passed on by the main session' };
  function status(r) {
    if (!c.opts.agent) return r.status === 'sent' ? '' : STATUS[r.status] + (r.error ? ': ' + r.error : '');
    if (!r.cid) return '';  // it has been read
    if (r.error) return r.error[0].toUpperCase() + r.error.slice(1);
    return r.status === 'sending' && c.state.sub.to === 'main' ? MAIL.passing : MAIL[r.status] ?? STATUS[r.status];
  }
  // What can be done about it. Nothing is ever resent on its own: the owner decides.
  function choices({ cid, status, error }) {
    const lost = ['unconfirmed', 'returned', 'refused'].includes(status);
    if (!cid || !lost && status !== 'passed' && !(status === 'sent' && error)) return [];
    // To a subagent an unconfirmed one may still arrive. After the end nothing goes out.
    return [lost && ['edit', 'Edit'], !c.state.ended && status === (c.opts.agent ? 'refused' : 'unconfirmed') && ['again', 'Send again'], ['dismiss', 'Dismiss']].filter(Boolean);
  }

  // How schedule/guide.md begins: the agent sends it as the first message of a chat that sets up a schedule.
  const GUIDE = 'You are setting up a schedule together with the user: a job that starts by itself at set times';
  const isGuide = text => !!text?.startsWith(GUIDE);

  function build(r) {
    if (r.kind === 'text') {
      const n = el('div', 'chat-text' + (r.streaming ? ' streaming' : ''));
      n.innerHTML = cdashMd.render(r.text);
      return codeCopy(n);
    }
    if (r.kind === 'thinking') {
      const n = el('div', 'chat-thinking');
      const open = c.opened.has(r.key);
      const b = el('button', 'chat-thinking-btn', 'Thinking');
      b.type = 'button';
      b.dataset.think = r.key;
      b.setAttribute('aria-expanded', open);
      n.append(b);
      if (open) {
        const body = el('div', 'chat-text chat-thinking-body');
        body.innerHTML = cdashMd.render(r.text);
        n.append(codeCopy(body));
      }
      return n;
    }
    if (r.kind === 'day') return el('div', 'chat-note', new Date(r.ts).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }));
    if (r.kind === 'staged') {
      const n = el('div', 'chat-note chat-staged');
      const undo = el('button', '', 'Undo');
      undo.type = 'button';
      undo.dataset.undo = '';
      n.append(el('span', '', r.count + (r.count === 1 ? ' message' : ' messages') + ' rewound'), undo);
      return n;
    }
    if (r.kind === 'user') {
      const n = el('div', 'chat-user chat-' + r.status);
      if (r.files?.length) n.append(files(r.files));
      if (r.text || !r.files?.length) n.append(el(isGuide(r.text) ? 'details' : 'div', 'chat-bubble', r.text));
      n.querySelector('details')?.prepend(el('summary', '', 'Setup guide'));
      const text = status(r);
      if (text) {
        const meta = el('div', 'chat-meta', text);
        for (const [act, label] of choices(r)) {
          const b = el('button', '', label);
          b.type = 'button';
          b.dataset[act] = r.cid;
          meta.append(b);
        }
        n.append(meta);
      }
      return n;
    }
    if (r.kind === 'box') {
      const n = el('div', 'chat-box'), body = el('div', 'chat-text');
      body.innerHTML = cdashMd.render(r.text);
      n.append(el('div', 'chat-box-head', r.head), codeCopy(body));
      return n;
    }
    if (r.kind === 'tools' || r.kind === 'agent') {
      const failed = r.calls.some(call => call.error);
      const b = el('button', 'chat-tool' + (r.running ? ' running' : failed ? ' failed' : ''));
      b.type = 'button';
      if (r.agent && c.opts.openAgent) b.dataset.agent = r.agent; else b.dataset.tools = r.key;
      b.append(el('span', r.running ? 'chat-spinner' : 'chat-tool-dot'), r.kind === 'agent' ? el('span', 'chat-tool-label', r.label) : labelled(el('span', 'chat-tool-label'), r.label));
      if (r.kind === 'agent') {
        const time = el('span', 'chat-tool-time', lasted(r));
        time.setAttribute('aria-live', 'off');  // the log is read out, and this changes every second
        b.append(time);
      }
      return b;
    }
    if (r.kind === 'shell') {
      const n = el('div', 'chat-shell');
      n.append(el('pre', 'chat-shell-cmd', '! ' + r.command));
      const out = [r.stdout, r.stderr].filter(Boolean).join('\n');
      if (out) n.append(el('pre', 'chat-shell-out', out));
      return n;
    }
    return el('div', 'chat-note', r.text);
  }

  // Images with a ref as thumbnails, then chips; my own not yet shown images have no ref and show as chips.
  function files(fs) {
    const box = el('div', 'chat-files');
    const thumbs = fs.filter(f => f.kind === 'image' && f.ref);
    for (const f of thumbs) {
      const src = c.base + '/api/chat/media/' + f.ref; // the store let through only 64-hex refs
      const b = el('button', 'chat-thumb');
      b.type = 'button';
      b.dataset.view = src;
      b.setAttribute('aria-label', 'View image');
      const img = el('img');
      Object.assign(img, { loading: 'lazy', decoding: 'async', alt: 'Image', src });
      b.append(img);
      box.append(b);
    }
    for (const f of fs) {
      if (thumbs.includes(f)) continue;
      const chip = el('div', 'chat-file');
      chip.append(el('span', 'chat-file-name', f.name ?? 'Image'));
      if (typeof f.size === 'number') chip.append(el('span', 'chat-file-size', cdashAttach.fmtSize(f.size)));
      box.append(chip);
    }
    return box;
  }

  // A Copy button beside each code block, outside the pre so it stays put while the code scrolls.
  function codeCopy(n) {
    for (const pre of n.querySelectorAll('pre')) {
      const box = el('div', 'chat-code');
      const b = el('button', 'chat-code-copy', 'Copy');
      b.type = 'button';
      b.dataset.copyCode = '';
      pre.replaceWith(box);
      box.append(pre, b);
    }
    return n;
  }

  // Under a tapped message: its time, Copy, and Rewind to here where the store allows it.
  function actions(r) {
    const a = el('div', 'chat-actions');
    if (r.ts) a.append(el('span', 'chat-time', new Date(r.ts).toLocaleTimeString()));
    const add = (label, act) => { const b = el('button', '', label); b.type = 'button'; b.dataset.act = act; a.append(b); };
    add('Copy', 'copy');
    if (cdashChatStore.canRewind(c.state, r)) add('Rewind to here', 'rewind');
    return a;
  }

  // "Ran `npm test`": the command shows as code, without the backticks.
  function labelled(node, text) {
    const m = /^(.*?)`(.*)`$/s.exec(text);
    if (m) node.append(m[1], el('code', '', m[2])); else node.textContent = text;
    return node;
  }

  // How long a subagent has run or ran; '' where its end is not known.
  const lasted = r => r.running || r.ended ? cdashSheets.elapsed(r.started, r.running ? c.now : Date.parse(r.ended)) : '';
  function renderTimes() {
    for (const r of c.rows || []) {
      if (r.kind !== 'agent' || !r.running) continue;
      const time = c.nodes.get(r.key).el.querySelector('.chat-tool-time'), text = lasted(r);
      if (time.textContent !== text) time.textContent = text;
    }
  }

  function render() {
    const x = c;
    if (!x) return;
    x.raf = 0;
    const log = $('#chat-log');
    const height = log.scrollHeight;
    const top = log.scrollTop;
    const edge = log.getBoundingClientRect().top, at = key => x.nodes.get(key)?.el.getBoundingClientRect();
    const was = x.paged && !x.follow ? (x.rows || []).map(r => [r.key, at(r.key)]).filter(([, b]) => b?.bottom > edge).map(([key, b]) => [key, b.top]) : [];
    // Held messages live in the list above the composer, with their controls.
    const rows = cdashChatStore.rows(x.state).filter(r => !(r.kind === 'user' && r.status === 'held'));
    x.rows = rows;
    const keep = new Set();
    let prev = null;
    for (const r of rows) {
      keep.add(r.key);
      const acted = x.acted === r.key;
      const sig = r.sig + (acted ? '|a' + cdashChatStore.canRewind(x.state, r) : '') + (x.opened.has(r.key) ? '|o' : '') + (r.cid && x.state.ended ? '|e' : '');
      let n = x.nodes.get(r.key);
      if (!n) {
        n = { el: decorate(r, acted), sig };
        x.nodes.set(r.key, n);
      } else if (n.sig !== sig) {
        const fresh = decorate(r, acted);
        const focused = document.activeElement === n.el;
        if (n.el.querySelector('details[open]')) fresh.querySelector('details')?.setAttribute('open', '');
        n.el.replaceWith(fresh);
        if (focused) fresh.focus({ preventScroll: true });  // Enter or Space on a message keeps the keyboard there
        Object.assign(n, { el: fresh, sig });
      }
      const want = prev ? prev.nextSibling : log.firstChild;
      if (n.el !== want) log.insertBefore(n.el, want);
      prev = n.el;
    }
    for (const [k, n] of x.nodes) if (!keep.has(k)) { n.el.remove(); x.nodes.delete(k); }
    // A cut reuses seqs, so a key that left must not come back opened.
    if (!keep.has(x.acted)) x.acted = null;
    for (const k of x.opened) if (!keep.has(k)) x.opened.delete(k);
    renderEnd(log);
    renderAsked(rows);
    renderBar();
    renderTimes();
    renderBanner();
    renderTodo();
    cdashSheets.refresh(x);
    const hint = $('#chat-hint');
    hint.textContent = x.hint;
    hint.hidden = !x.hint;
    const back = renderCards();
    cdashMenu.render(x.opts.agent ? null : x.state);
    renderHeld();
    renderComposer();
    if (back) $('#chat-input').focus({ preventScroll: true });
    // Last: the held list and composer above change how tall the log is.
    if (x.paged) {
      x.paged = false;
      // Older rows went on top; keep the view still. Newer ones can have come below in the same frame, so not by the height while reading.
      log.scrollTop = x.follow ? top + (log.scrollHeight - height) : log.scrollTop + moved(was, key => at(key)?.top);
      if (x.held != null) x.held = log.scrollTop;
    } else if (x.follow) {
      log.scrollTop = log.scrollHeight;
    }
    if (cdashFind.render(x) || toLeft(x, log)) { x.follow = false; x.held = log.scrollTop; }
    $('#chat-jump').hidden = x.follow || atEnd(log);
    askPage(log);
  }

  // Back from a subagent, once the latest messages are in: to its line, unless the user has gone on or the session needs an
  // answer that it did not need before, which stands at the end. Says whether the log has to stay where it is now.
  function toLeft(x, log) {
    if (!x.left || !x.state.heard) return false;
    const r = x.rows.find(r => r.kind === 'agent' && r.agent === x.left), at = document.activeElement;
    x.left = null;
    if (!r || x.row?.need && x.row.since !== x.knew || x.state.asks.length || x.state.waiting || at && at !== document.body && at !== $('#chat-close')) return false;
    const line = x.nodes.get(r.key).el;
    line.scrollIntoView({ block: 'nearest' });
    line.focus({ preventScroll: true });
    return !atEnd(log);
  }

  function toggleActions(key) {
    c.acted = c.acted === key ? null : key;
    schedule();
  }

  function decorate(r, acted) {
    const n = build(r);
    if (!['user', 'box', 'text', 'thinking'].includes(r.kind)) return n;
    n.dataset.row = r.key;
    n.tabIndex = 0;
    if (acted) n.append(actions(r));
    return n;
  }

  const MARK = { completed: '\u2713', in_progress: '\u2022' };
  function renderTodo() {
    const box = $('#chat-todo');
    const t = cdashChatStore.todo(c.state);
    const sig = t ? JSON.stringify(t.items) + c.todoOpen : '';
    if (c.todoSig === sig) return;
    c.todoSig = sig;
    box.textContent = '';
    box.hidden = !t;
    if (!t) return;
    const b = el('button', 'chat-todo-sum', t.done + ' of ' + t.total + ' done');
    b.type = 'button';
    b.setAttribute('aria-expanded', c.todoOpen);
    b.onclick = () => { c.todoOpen = !c.todoOpen; renderTodo(); };
    box.append(b);
    if (!c.todoOpen) return;
    const list = el('ul', 'chat-todo-list');
    for (const i of t.items) {
      const li = el('li', i.status === 'completed' ? 'done' : '');
      li.append(el('span', 'chat-todo-mark', Object.hasOwn(MARK, i.status) ? MARK[i.status] : '\u25cb'), el('span', '', i.text));
      list.append(li);
    }
    box.append(list);
  }

  function renderHeld() {
    const box = $('#chat-held');
    const off = composerMode(c.state, false) === 'off';
    box.textContent = '';
    if (c.state.held.length) box.append(el('div', 'chat-held-title', 'Held'));
    for (const h of c.state.held) {
      const item = el('div', 'chat-held-item');
      item.append(el('span', 'chat-held-text', h.text));
      if (Array.isArray(h.files) && h.files.length) item.append(files(h.files.map(f => ({ ...f, ref: undefined })))); // uploads, not media: chips
      for (const [op, label] of [['now', 'Send now'], ['edit', 'Edit'], ['remove', 'Remove']]) {
        const b = el('button', '', label);
        b.type = 'button';
        b.dataset.op = op;
        b.dataset.id = h.id;
        b.disabled = op === 'now' && off; // never typed into a dialog or a session chat cannot read
        item.append(b);
      }
      box.append(item);
    }
  }

  function renderComposer() {
    const s = c.state;
    const input = $('#chat-input');
    const go = $('#chat-go');
    const mode = composerMode(s, pending(s));
    const u = c.uploads;
    const stop = stopOffered(mode, input.value.trim(), u), [line, main] = subLine(s, c.need);
    write('#chat-sub-text', line);
    $('#chat-sub').hidden = !line;
    show($('#chat-sub-main'), main);
    input.disabled = mode === 'off';
    $('#chat-attach').disabled = mode === 'off' || !!s.sub;  // which keeps out a file that is pasted or dropped, too
    go.disabled = mode === 'off' || (!stop && u.pending());
    input.placeholder = s.ended ? (s.sub ? 'Chat ended' : 'Session ended')
      : s.unreadable ? 'Use Terminal for this session'
      : s.sub ? 'Message this agent…'
      : s.waiting ? 'Waiting for your answer'  // until the card is there
      : s.working ? 'Queue a message…'
      : c.row?.need === 'reply' && !pending(s) ? 'Reply…' : 'Message…';
    go.textContent = stop ? 'Stop'
      : u.items.some(i => i.state === 'uploading' || i.state === 'queued') ? 'Uploading…'
      : u.items.some(i => i.error) ? 'Remove failed files' : 'Send';
    if (stop && !go.classList.contains('stop')) came.set(go, performance.now());
    go.classList.toggle('stop', stop);
    cdashAttach.renderChips(u);
  }

  const write = (id, text) => { if ($(id).textContent !== text) $(id).textContent = text; };

  // What came into reach a moment ago, and when: the second tap of two was meant for what was there before.
  const came = new Map();
  function show(node, on) {
    if (on && node.hidden) came.set(node, performance.now());
    node.hidden = !on;
  }

  // From app.js, on opening and after every update: the session in the last list or null, its project's name, and how many other sessions wait.
  function row(r, { project = '', others = 0 } = {}) {
    if (!c) return;
    // Of a subagent's session only the title and what it waits for count: what it can do belongs to its own chat.
    Object.assign(c, c.opts.agent ? { project: r?.title ?? '', need: r?.need } : { row: r, project, others });
    schedule();
  }

  function renderStatus() {
    if (!still(c)) c.now = Date.now();
    const { state: s, row: r, now } = c, { text, kind } = statusText(s, r, now);
    write('#chat-state', text);
    $('#chat-state').className = 'chat-state ' + kind;
    write('#chat-said', statusText(s, r && { ...r, since: 0 }, now).text);  // read out without the time, or a screen reader would say it again every minute
  }

  function renderBar() {
    const { row: r, others } = c, count = $('#chat-others');
    if (c.opts.agent) {
      write('#chat-title', c.state.sub.title || 'Agent');
      write('#chat-project', c.project && 'in ' + c.project);
    }
    if (r) {
      write('#chat-title', r.title);
      write('#chat-project', c.project);
      $('#chat-title').title = r.sid ? 'Hold to copy the session ID' : '';
      if (r.sid) $('.chat-heading').dataset.copy = r.sid; else delete $('.chat-heading').dataset.copy;
    }
    renderStatus();
    write('#chat-others', String(others));
    count.setAttribute('aria-label', others + (others === 1 ? ' other needs you' : ' others need you'));
    count.hidden = !others;
    $('#chat-browser').hidden = !r?.browser;
    $('#chat-more').hidden = !r || c.state.ended;  // an open menu closes with its button
  }

  // Under the last reply of a session that rests. Not under a question: there it would read as an answer.
  function renderEnd(log) {
    const x = c, { state: s, row: r, end } = x;
    if (log.lastChild !== end) log.append(end);
    const on = !!r && s.heard && ['finished', 'seen', undefined].includes(r.state) && !busy(s) && !s.ended && said(s).length > 0;
    const confirm = r?.background ? 'End it, and what still runs?' : 'End it?';
    if (x.endAs !== confirm) g.cdashPopup.sure(end, { label: 'End session', confirm, run: () => x.opts.end() });
    x.endAs = confirm;
    if (!on && !end.hidden) end.onblur();  // the first tap is over
    show(end, on);
  }

  // The question of the last reply stands out until the user has sent something. Nothing but a class is set.
  function renderAsked(rows) {
    const { state: s, row: r, asked } = c, last = rows.filter(x => x.kind === 'text' || x.kind === 'user').pop();
    const node = r?.need === 'reply' && !busy(s) && last?.kind === 'text' ? c.nodes.get(last.key).el : null, text = r?.needText;
    if (asked.node === node && (!node || asked.text === text)) return;
    asked.p?.classList.remove('chat-asks');
    const p = node && asking([...node.querySelectorAll('p, li, h1, h2, h3, h4, h5, h6')], text);
    p?.classList.add('chat-asks');
    c.asked = { node, text, p };
  }

  // A card stands in the place of the message field, which keeps what was typed. Says whether the field is back.
  function renderCards() {
    const s = c.state, box = $('#chat-cards'), foot = $('#chat-foot'), had = c.cards, term = !s.ended && inTerminal(s, Date.now());
    cdashCards.render(box, s, sendFrame);
    c.cards = s.asks.map(a => a.id).join();
    if (c.cards && c.cards !== had) came.set(box, performance.now());
    write('#chat-wait-text', (s.waiting_for === 'permission prompt' ? 'It wants your permission. ' : '') + 'Answer in Terminal to continue.' + (s.hooks ? '' : ' Restart the session to answer from chat.'));
    show($('#chat-wait'), term);
    const away = foot.hidden;
    show(foot, !c.cards && !term && (!s.sub || s.heard));  // no field before the agent has said whose chat this is
    // The focus goes from the field to the card, and back when the caller has switched the field on. Not with a finger: that brings up the keyboard.
    const at = document.activeElement, lost = !at || at === document.body || !at.getClientRects().length;
    if (!lost || document.documentElement.classList.contains('touch')) return false;
    if (c.cards && !had) box.focus({ preventScroll: true });
    return away && !foot.hidden;
  }

  function renderBanner() {
    const b = $('#chat-banner');
    const s = c.state;
    $('#chat').classList.toggle('away', Boolean(c.link));
    const [text, term] = c.link ? [c.link, false]
      : s.ended ? [s.sub ? 'This agent’s chat has ended.' : 'This session has ended.', false]
      : s.unreadable ? ['Chat can’t read this session.', true]
      : ['', false];
    const sig = text + term;
    if (b.dataset.sig === sig) return;
    b.dataset.sig = sig;
    b.textContent = '';
    b.hidden = !text;
    if (!text) return;
    b.append(el('span', '', text));
    if (term) {
      const open = el('button', 'chat-bar-btn', 'Open Terminal');
      open.type = 'button';
      open.dataset.openTerm = '';
      b.append(open);
    }
  }

  function showTools(key) {
    const row = (c.rows || []).find(r => r.key === key);
    if (!row) return;
    $('#chat-sheet').dataset.kind = 'tools';
    const body = $('#chat-sheet-body');
    body.textContent = '';
    const title = $('#chat-sheet-title');
    title.textContent = '';
    if (row.kind === 'agent') title.textContent = row.label; else labelled(title, row.label);
    for (const call of row.calls) {
      const sec = el('section', 'chat-call');
      const input = call.input || {};
      // The command or the path when that is all there is to see; JSON otherwise.
      const shown = typeof input.command === 'string' ? input.command
        : typeof input.file_path === 'string' && Object.keys(input).length === 1 ? input.file_path
        : JSON.stringify(input, null, 2);
      sec.append(labelled(el('h3', 'chat-call-name'), cdashChatStore.toolLabel(call.name, input, call.done)));
      const d = cdashChatStore.editDiff(call);
      if (d) sec.append(editLines(d));
      else sec.append(el('pre', '', shown));
      if (call.done) sec.append(el('pre', 'chat-call-result' + (call.error ? ' error' : ''), call.result || '(no output)'));
      else sec.append(el('p', 'chat-call-wait', 'Running…'));
      body.append(sec);
    }
    c.opts.showSheet();
  }

  // An edit as a diff: per file "path +A −D", then its lines as text.
  const DIFF_CLS = { '+': 'diff-add', '-': 'diff-del' };
  function editLines(d) {
    const box = el('div', 'chat-edit');
    for (const f of d.files) {
      box.append(el('div', 'chat-diff-head', (f.path ?? '') + ' +' + (f.add ?? 0) + ' \u2212' + (f.del ?? 0)));
      const lines = el('div', 'chat-diff');
      for (const l of f.lines) lines.append(el('div', DIFF_CLS[l.t] ?? 'diff-ctx', l.t + l.s));
      box.append(lines);
    }
    return box;
  }

  // Focus: a page counts only while visible, focused and used in the last two minutes.
  const FOCUS_IDLE = 120000;
  const focusActive = ({ visible, focused, lastInput, now }) => visible && focused && now - lastInput < FOCUS_IDLE;
  const fw = { subs: new Set(), last: 0, on: false, timer: 0, started: false };
  const focusNow = () => focusActive({
    visible: !document.hidden, focused: document.hasFocus(), lastInput: fw.last, now: Date.now(),
  });
  function focusCheck() {
    clearTimeout(fw.timer);
    const on = focusNow();
    if (on) fw.timer = setTimeout(focusCheck, fw.last + FOCUS_IDLE - Date.now() + 5);
    if (on !== fw.on) { fw.on = on; for (const fn of fw.subs) fn(on); }
  }
  function watchFocus(fn) {
    if (!fw.started) {
      fw.started = true;
      fw.last = Date.now();
      document.addEventListener('visibilitychange', focusCheck);
      addEventListener('focus', focusCheck);
      addEventListener('blur', focusCheck);
      for (const t of ['keydown', 'pointerdown', 'touchstart'])
        document.addEventListener(t, () => { fw.last = Date.now(); focusCheck(); }, { capture: true, passive: true });
    }
    focusCheck(); // arms the idle timer and settles fw.on before fn subscribes
    fw.subs.add(fn);
    return () => fw.subs.delete(fn);
  }

  g.cdashChat = {
    isGuide,
    focusActive,
    watchFocus,
    focusNow,
    composerMode,
    needPage,
    moved,
    resend,
    httpBase,
    open,
    close,
    isOpen: () => !!c,
    row,
    statusText,
    asking,
    // Whether the agent will not list this session under Earlier: a conversation of Claude's needs three replies for that.
    tooShort: name => !!c && c.opts.name === name && !c.opts.agent && c.state.tool === 'claude' && !c.state.more && [...c.state.events.values()].filter(ev => ev.type === 'assistant' && !ev.own).length < 3,
  };
})(typeof globalThis === 'undefined' ? this : globalThis);
