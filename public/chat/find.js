/* Search inside the chat. The page matches the messages it has loaded; for the
   older ones the agent says where they are, and the paging loads back to the one
   that is gone to. A match is a message, by its position. document is touched
   only inside functions so node --test can import the pure helpers. */
(function (g) {
  // So that what reads the same matches: no bold or code marks, one space for any white space, lower case. The agent's twin is `fold` in chat/hub.rs.
  const MARK = /[*`]/g;
  const fold = text => text.replace(MARK, '').replace(/\s+/g, ' ').toLowerCase();

  // Where `q`, folded, stands in the text of consecutive nodes: [part, offset, end part, end offset], the end exclusive.
  function ranges(parts, q) {
    if (!q) return [];
    const from = [];  // the original [part, offset, end offset] of each unit of `out`
    let out = '';
    parts.forEach((part, p) => {
      let i = 0;
      for (const ch of part) {
        const at = [p, i, i += ch.length];
        const low = fold(ch);
        if (!low || (low === ' ' && out.endsWith(' '))) continue;
        out += low;
        for (let n = low.length; n--;) from.push(at);
      }
    });
    const hits = [];
    for (let k = out.indexOf(q); k >= 0; k = out.indexOf(q, k + q.length)) {
      const [p, i] = from[k], [end, , j] = from[k + q.length - 1];
      hits.push([p, i, end, j]);
    }
    return hits;
  }

  // `at` is the position of the current match, `older` what the agent found, `short` that it could not read all.
  const initial = () => ({ q: '', at: null, id: 0, older: [], answered: false, short: false });
  const anew = { at: null, older: [] };
  let ids = 0;  // never the same twice: an answer can come after the bar was closed and opened again
  const renew = f => Object.assign(f, { id: ++ids, answered: false, short: false });
  const type = (f, q) => Object.assign(renew(f), anew, { q: fold(q).trim() });
  // After `hello` or `reset`: the answer may have gone with the socket. Positions hold unless the chat is sent anew, which can be under the same epoch.
  const again = (f, frame) => Object.assign(renew(f), (frame.t === 'reset' || frame.reset) && anew);
  // The agent drops a frame whose id is a number.
  const request = (f, s) => f.q && s.more && s.find ? { t: 'find', id: String(f.id), text: f.q, before: s.first } : null;
  const found = (f, frame) => { if (frame.id === String(f.id)) Object.assign(f, { older: frame.seqs, answered: true, short: !frame.ok }); };

  const folded = new WeakMap();  // event -> its text: hits are counted again on every frame while a reply streams
  function has(ev, q) {
    if (!folded.has(ev)) folded.set(ev, fold(g.cdashChatStore.said(ev)));
    return folded.get(ev).includes(q);
  }

  // A chat that is sent anew: until its latest messages are in, none of them is the newest match. The agent's answer can come before them.
  const early = (f, s) => f.at == null && s.head < s.due;

  function hits(f, s) {
    if (!f.q || early(f, s)) return [];
    const events = [...s.events], back = new Set(events.filter(([, ev]) => ev.subtype === 'retract').map(([, ev]) => ev.uuid));
    const loaded = events.filter(([, ev]) => has(ev, f.q) && !(ev.type === 'user' && back.has(ev.uuid))).map(([seq]) => seq);
    const all = [...(s.more ? f.older.filter(seq => seq < s.first) : []), ...loaded.sort((a, b) => a - b)];
    if (!all.includes(f.at)) f.at = (f.at == null ? all.at(-1) : all.filter(seq => seq < f.at).at(-1) ?? all[0]) ?? null;
    return all;
  }

  function step(f, s, by) {
    const all = hits(f, s);
    f.at = all[all.indexOf(f.at) + by] ?? f.at;
  }

  const settled = (f, s) => !early(f, s) && (f.answered || !request(f, s));  // no more matches are on their way
  const wants = (f, s) => f.at != null && f.at < s.first && s.more;

  function status(f, s) {
    if (!f.q) return '';
    const all = hits(f, s);
    if (wants(f, s)) return 'Loading…';
    if (!all.length && !settled(f, s)) return 'Searching…';
    const unread = s.first > 1 && (!s.find || !s.more || f.short);
    return (all.length ? `${all.indexOf(f.at) + 1} of ${all.length}` : 'No matches') + (unread ? ', older messages not searched' : '');
  }

  /* ---------- The bar ---------- */
  const $ = s => document.querySelector(s);
  const BLOCK = 'p, li, pre, td, th, h1, h2, h3, h4, h5, h6, div';
  const NOT_SAID = 'button, summary, .chat-files, .chat-actions';
  let io = null;        // from view.js: chat() is the open one, its `find` the search while the bar is open; send, schedule
  let timer = 0;
  let back = null;      // what had the focus before the bar
  let outlined = null;  // a match that has no highlight
  const inRow = new WeakMap();  // row element -> { q, found }: a row that changes is a new element

  // The hits in a row as [node, offset, end node, end offset]. Words of two blocks or lines do not run together.
  function rowHits(row, q) {
    if (inRow.get(row)?.q === q) return inRow.get(row).found;
    const nodes = [], parts = [], add = (node, text) => { nodes.push(node); parts.push(text); };
    const walk = document.createTreeWalker(row, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, n => n.nodeType === 1 && n.matches(NOT_SAID) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT);
    let block = null;
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      if (n.nodeType === 1) { if (n.localName === 'br') add(null, ' '); continue; }
      const within = n.parentElement.closest(BLOCK);
      if (within !== block) add(null, ' ');
      block = within;
      add(n, n.data);
    }
    const found = ranges(parts, q).map(([p, i, end, j]) => [nodes[p], i, nodes[end], j]);
    inRow.set(row, { q, found });
    return found;
  }

  function paint(name, found) {
    if (!found.length) { CSS.highlights.delete(name); return; }
    const all = new Highlight();
    // Static ones: thousands of live ranges would make every change of the page slow.
    for (const [startContainer, startOffset, endContainer, endOffset] of found) all.add(new StaticRange({ startContainer, startOffset, endContainer, endOffset }));
    CSS.highlights.set(name, all);
  }

  function show(rest, now, outline) {
    if (g.CSS?.highlights) { paint('chat-find', rest); paint('chat-find-now', now); }
    if (outlined !== outline) { outlined?.classList.remove('chat-found'); outline?.classList.add('chat-found'); }
    outlined = outline;
  }

  // The first hit a third down the log, and in sight in a code block or table that scrolls sideways.
  function goTo(row, hit) {
    const log = $('#chat-log'), range = document.createRange();
    hit?.[0].parentElement.closest('details')?.setAttribute('open', '');
    if (hit) { range.setStart(hit[0], hit[1]); range.setEnd(hit[2], hit[3]); } else range.selectNode(row);
    const wide = hit?.[0].parentElement.closest('pre, table');
    if (wide) {
      const at = range.getBoundingClientRect(), box = wide.getBoundingClientRect();
      if (at.left < box.left || at.right > box.right) wide.scrollLeft += at.left - box.left - box.width / 3;
    }
    log.scrollTop += range.getBoundingClientRect().top - log.getBoundingClientRect().top - log.clientHeight / 3;
  }

  // After each render of the chat. True when it went to a match: once per move, so that scrolling by hand is not fought.
  function render(x) {
    const f = x.find;
    if (!f) return false;
    const said = status(f, x.state), n = $('#chat-find-n');
    if (n.textContent !== said) n.textContent = said;
    const rest = [];
    let now = [];
    const row = x.nodes.get('e' + f.at)?.el;
    for (const seq of hits(f, x.state)) {
      const el = x.nodes.get('e' + seq)?.el;
      if (!el) continue;
      if (el === row) now = rowHits(el, f.q); else rest.push(...rowHits(el, f.q));
    }
    show(rest, now, row && !(now.length && g.CSS?.highlights) ? row : null);
    if (f.at == null && settled(f, x.state)) f.go = false;  // what comes later is not gone to
    if (!f.go || !row) return false;
    f.go = false;
    goTo(row, now[0]);
    return true;
  }

  function ask() {
    clearTimeout(timer);
    const x = io.chat(), frame = x?.find && request(x.find, x.state);
    if (frame) io.send(frame);
  }

  function open() {
    const x = io.chat(), input = $('#chat-find-q');
    if (!x) return;
    if (!x.find) {
      back = document.activeElement;
      x.find = initial();
      input.value = '';
      $('#chat-find').hidden = false;
    }
    input.focus();
    input.select();
    io.schedule();
  }

  function close() {
    const x = io?.chat(), bar = $('#chat-find'), mine = bar.contains(document.activeElement);
    clearTimeout(timer);
    if (x) x.find = null;
    bar.hidden = true;
    $('#chat-find-n').textContent = '';
    show([], [], null);
    if (x && mine) back?.focus({ preventScroll: true });
    back = null;
  }

  // `go` asks render() to bring the current match into sight, once its row is there.
  function move(by) {
    const x = io.chat();
    if (!x?.find) return;
    step(x.find, x.state, by);
    x.find.go = true;
    io.schedule();
  }

  // Once the store has taken the frame.
  function onFrame(x, frame) {
    if (!x.find) return;
    if (frame.t === 'found') found(x.find, frame);
    if (frame.t !== 'hello' && frame.t !== 'reset') return;
    again(x.find, frame);
    if (x.find.at == null) x.find.go = true;
    ask();
  }

  function wire(deps) {
    io = deps;
    const input = $('#chat-find-q');
    $('#chat-search').addEventListener('click', open);
    $('#chat-find-up').addEventListener('click', () => move(-1));
    $('#chat-find-down').addEventListener('click', () => move(1));
    $('#chat-find-x').addEventListener('click', close);
    input.addEventListener('input', () => {
      const x = io.chat();
      if (!x?.find) return;
      type(x.find, input.value).go = true;
      clearTimeout(timer);
      timer = setTimeout(ask, 300);
      io.schedule();
    });
    $('#chat-find').addEventListener('keydown', e => {
      if (e.isComposing || e.keyCode === 229) return;  // 229: Safari sends the key that ends the composing after it
      if (e.key === 'Enter' && e.target === input) { e.preventDefault(); move(e.shiftKey ? 1 : -1); }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    });
    document.addEventListener('keydown', e => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key?.toLowerCase() !== 'f') return;
      if (!io.chat() || !$('#term').hidden || !$('#browser').hidden || !$('#site').hidden || $('dialog[open]')) return;
      if (document.activeElement === input) return;  // once more: the browser's own
      e.preventDefault();
      open();
    });
  }

  g.cdashFind = { fold, ranges, initial, type, again, request, found, hits, step, wants, status, wire, open, close, onFrame, render };
})(typeof globalThis === 'undefined' ? this : globalThis);
