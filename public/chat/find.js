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
  const ask = f => Object.assign(f, { id: f.id + 1, answered: false, short: false });
  const type = (f, q) => Object.assign(ask(f), anew, { q: fold(q).trim() });
  // After `hello` or `reset`: the answer may have gone with the socket. Positions hold unless the chat is sent anew, which can be under the same epoch.
  const again = (f, frame) => Object.assign(ask(f), (frame.t === 'reset' || frame.reset) && anew);
  // The agent drops a frame whose id is a number.
  const request = (f, s) => f.q && s.more && s.find ? { t: 'find', id: String(f.id), text: f.q, before: s.first } : null;
  const found = (f, frame) => { if (frame.id === String(f.id)) Object.assign(f, { older: frame.seqs, answered: true, short: !frame.ok }); };

  const folded = new WeakMap();  // event -> its text: hits are counted again on every frame while a reply streams
  function has(ev, q) {
    if (!folded.has(ev)) folded.set(ev, fold(g.cdashChatStore.said(ev)));
    return folded.get(ev).includes(q);
  }

  function hits(f, s) {
    if (!f.q) return [];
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

  const wants = (f, s) => f.at != null && f.at < s.first && s.more;

  function status(f, s) {
    if (!f.q) return '';
    const all = hits(f, s);
    if (wants(f, s)) return 'Loading…';
    if (!all.length && !f.answered && request(f, s)) return 'Searching…';
    const unread = s.first > 1 && (!s.find || !s.more || f.short);
    return (all.length ? `${all.indexOf(f.at) + 1} of ${all.length}` : 'No matches') + (unread ? ', older messages not searched' : '');
  }

  g.cdashFind = { fold, ranges, initial, type, again, request, found, hits, step, wants, status };
})(typeof globalThis === 'undefined' ? this : globalThis);
