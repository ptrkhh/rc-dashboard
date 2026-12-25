/* What the main screen shows, and in which order, from the agent's answers.
   Pure: no DOM, so node --test can drive it. Same IIFE shape as chat/store.js. */
(function (g) {
  const ms = ts => ts < 1e12 ? ts * 1000 : ts;  // older histories have seconds
  // The last `n` parts of a folder's path, or all of it when there are fewer.
  const tail = (dir, n) => { const parts = dir.split('/').filter(Boolean); return parts.length < n ? dir : parts.slice(-n).join('/'); };

  // "[Claude] storefront · Checkout v2" is "Checkout v2": the page shows the tool and the project elsewhere.
  function title(s) {
    if (!s.displayName) return s.provider === 'terminal' ? 'Terminal' : s.external ? s.name : 'New session';
    const name = s.displayName.replace(/^\[(?:Claude|Codex|OpenCode)\]\s*(?=\S)/, '');
    // Without a folder the agent writes "?" or nothing for the project.
    const project = (s.dir ? [tail(s.dir, 1) + ' · '] : ['? · ', '· ']).find(p => name.startsWith(p)) || '';
    return name.slice(project.length).trim() || name;
  }

  // Which tool a past session belongs to; a running one says it in `provider`.
  const tool = s => s.modelId?.startsWith('opencode:') || s.sid?.startsWith('ses_') ? 'opencode' : s.modelId?.startsWith('codex') ? 'codex' : 'claude';

  function names(dirs) {
    const all = [...new Set(dirs)];
    const labels = n => all.map(dir => dir ? tail(dir, n) : 'Other');
    const shared = list => { const seen = new Set(), twice = new Set(); for (const l of list) (seen.has(l) ? twice : seen).add(l); return twice; };
    const one = labels(1), two = labels(2), ones = shared(one), twos = shared(two);
    return new Map(all.map((dir, i) => [dir, !dir || !ones.has(one[i]) ? one[i] : !twos.has(two[i]) ? two[i] : dir]));
  }

  function ago(t, now) {
    if (!t) return '';  // unknown
    const min = Math.floor((now - t) / 60000);
    return min < 1 ? 'now' : min < 60 ? min + 'm' : min < 1440 ? Math.floor(min / 60) + 'h' : Math.floor(min / 1440) + 'd';
  }

  // "2h 10m"
  function lasted(time) {
    const min = Math.max(1, Math.floor(time / 60000)), h = Math.floor(min / 60), d = Math.floor(h / 24);
    const two = (n, big, rest, small) => `${n}${big}` + (rest ? ` ${rest}${small}` : '');
    return d ? two(d, 'd', h % 24, 'h') : h ? two(h, 'h', min % 60, 'm') : `${min}m`;
  }

  // Made once: with hundreds of past sessions one for each time would take most of a repaint.
  const format = options => new Intl.DateTimeFormat('en-GB', options);
  const WEEKDAY = format({ weekday: 'short' }), DAY = format({ day: 'numeric', month: 'short' }), DATE = format({ day: 'numeric', month: 'short', year: 'numeric' });
  const midnight = t => new Date(t).setHours(0, 0, 0, 0);
  function when(ts, now) {
    const t = ms(ts), date = new Date(t);
    const days = Math.round((midnight(now) - midnight(t)) / 86400000);  // rounded: some days have 23 or 25 hours
    if (days < 1) return ago(t, now);
    if (days === 1) return 'Yesterday';
    if (days < 7) return WEEKDAY.format(date);
    return (date.getFullYear() === new Date(now).getFullYear() ? DAY : DATE).format(date);
  }

  function branch(git) {
    if (!git?.branch) return '';
    const counts = [git.dirty && `${git.dirty} changed`, git.ahead && `${git.ahead} ahead`, git.behind && `${git.behind} behind`].filter(Boolean);
    return !counts.length && /^(main|master)$/.test(git.branch) ? '' : [git.branch, ...counts].join(', ');
  }

  // No sentence ends in a quote, code, brackets (but for their last "?") or an abbreviation.
  // Abbreviations count because a name often follows them ("e.g. Redis", "Dr. Smith"): its capital would pass for a new sentence.
  // Any word of up to three letters is taken for one, and a number for that of a list.
  const INSIDE = /"[^"]*"|`+[^`]*`+|[“„][^“”]*[“”]|«[^»]*»?|(?:\B'(?=\w)|‘)[^]*?(?:['’](?![a-z])|$)|\([^()]*?(?=\??\))|\b(?:[a-z]{1,3}|\d+|approx|incl|resp|prof|corp)\./gi;
  // A line that stops without . ! or ? goes on in the next.
  const WRAP = /[^\s.!?)*_][)*_]*[^\S\n]*\n\s*(?=\p{L})/gu;
  // A sentence ends before a capital letter, or with its line.
  const SENTENCE = /\S[^\n]*?[.!?][)*_]*(?=\s+[[(*_¿¡]*(?!\p{Ll})\p{L}|[^\S\n]*(?:\n|$))|\S[^\n]*/gu;
  // The last question of a long text. When it is not clear where that begins or ends, or something may be asked after it, the whole text.
  // shortcut: a question with "？" or "؟" is not cut out; add them to the patterns when an agent asks in such a language.
  // shortcut: two lone quotation marks of one kind pass for a pair, so what stands around them can be cut wrong; parse quotes properly if that shows.
  function needLine(text) {
    if (text.length <= 90) return text;
    if ([/"/, /`+/, /[“”„]/].some(quote => text.split(quote).length % 2 === 0)) return text;  // one stands alone: a 5" screen
    const blank = m => 'x'.repeat(m.length);  // the same length, so places stay right
    const last = [...text.replace(INSIDE, blank).replace(WRAP, blank).matchAll(SENTENCE)].filter(([s]) => /\?[)*_]*$/.test(s)).pop();
    if (!last) return text;
    const end = last.index + last[0].length, asked = text.slice(last.index, end);
    return /^[[(*_¿¡]*(?!\p{Ll})\p{L}/u.test(asked) && !/[?？؟]/.test(text.slice(end)) ? asked : text;
  }

  const waits = row => row.state === 'needs';
  function build(data, now) {
    const rows = data.running.map(s => ({
      ...s,
      title: title(s),
      state: s.provider === 'terminal' ? 'terminal' : s.state || (s.working ? 'working' : 'seen'),
      // 0 is unknown: an outside session whose file has no start time. It sorts last.
      since: s.since || (s.uptimeSec ? now - s.uptimeSec * 1000 : 0),
      // A Codex bridge from before native terminals has no control but its claude.ai session.
      opens: s.external || (s.provider === 'codex' && !s.nativeTerminal) ? 'claude' : s.chat ? 'chat' : 'term',
    })).sort((a, b) => b.since - a.since);

    const live = new Map();  // dir -> its rows; newest first, as the rows are
    for (const r of rows) {
      const dir = r.dir || '';
      if (!live.has(dir)) live.set(dir, []);
      live.get(dir).push(r);
    }
    const quiet = new Map();  // dir -> when it was last used
    for (const p of data.projects || [...(data.pinned || []), ...data.resumable]) {
      const dir = p.dir || '';
      if (!live.has(dir)) quiet.set(dir, Math.max(quiet.get(dir) ?? 0, ms(p.ts)));
    }
    const name = names([...live.keys(), ...quiet.keys()]);
    const rank = r => waits(r) || r.state === 'starting' ? 0 : r.pinned ? 1 : 2;
    return {
      old: !data.projects,
      rc: data.remoteControl !== false,  // agents from before the switch do not send it
      rows,
      needs: rows.filter(waits),
      live: [...live].map(([dir, own]) => ({
        dir, name: name.get(dir), at: own[0].since, web: own.find(r => r.browser)?.name ?? null,
        rows: [...own].sort((a, b) => rank(a) - rank(b)),
      })),
      quiet: [...quiet].map(([dir, at]) => ({ dir, name: name.get(dir), at })).sort((a, b) => b.at - a.at),
    };
  }

  // What a search found, by project: those with a running match in the order of All, then by their newest past match.
  function found(data, now) {
    const past = [...(data.pinned || []).filter(s => s.matched).map(s => ({ ...s, pinned: true })), ...data.resumable];
    // Named as the tabs are, so by every project there is, with a match or not.
    const { live, quiet } = build({ ...data, projects: [...(data.projects || []), ...past] }, now);
    const groups = [...live, ...quiet].map(({ dir, name, web, rows = [] }) => ({ dir, name, web, rows: rows.filter(r => r.matched), past: past.filter(s => (s.dir || '') === dir) }));
    const newest = p => Math.max(...p.past.map(s => ms(s.ts)));
    return [...groups.filter(p => p.rows.length), ...groups.filter(p => !p.rows.length && p.past.length).sort((a, b) => newest(b) - newest(a))];
  }

  // `held` is the open project, `frozen` while a pointer is on the list.
  function order(prev, projects, { held, frozen } = {}) {
    const dirs = projects.map(p => p.dir);
    if (frozen) return [...prev.filter(d => dirs.includes(d)), ...dirs.filter(d => !prev.includes(d))];
    const at = prev.indexOf(held);
    if (at < 0 || !dirs.includes(held)) return dirs;
    const rest = dirs.filter(d => d !== held);
    rest.splice(at, 0, held);
    return rest;
  }

  function edges(dots, view) {
    const sorted = [...dots].sort((a, b) => a.left - b.left);
    const left = sorted.filter(d => d.right <= view.left), right = sorted.filter(d => d.left >= view.right);
    const pointer = (hidden, nearest) => nearest ? { count: hidden.reduce((n, d) => n + d.count, 0), dir: nearest.dir } : null;
    return { left: pointer(left, left[left.length - 1]), right: pointer(right, right[0]) };
  }

  // `page` begins at the top, or `before` a raw `ts`, and takes the place of what `old` has there. `old` may hold more pages, or be null.
  function mergeEarlier(old, page, runningSids, before = Infinity) {
    const gone = new Set(runningSids), stays = s => !gone.has(s.sid);
    const pinned = (before === Infinity ? page : old).pinned.filter(stays), sessions = page.sessions.filter(stays);
    for (const s of [...page.pinned, ...page.sessions]) gone.add(s.sid);
    const above = before === Infinity ? [] : old.sessions.filter(s => s.ts >= before && stays(s));
    // Raw `ts`, as the agent sorts and pages by it. Up to `end` the new page knows best.
    const end = page.sessions[page.sessions.length - 1]?.ts;
    // Starting further down, the old list would leave a gap nobody loads.
    const joins = page.more && old?.sessions[0]?.ts >= end;
    const later = joins ? old.sessions.filter(s => s.ts <= end && stays(s)) : [];
    return { pinned, sessions: [...above, ...sessions, ...later], more: later.length ? old.more : page.more };
  }

  // Newest first, as the agent lists both. Further down than what is loaded, a session comes with its page.
  function pin(list, sid, pinned) {
    const s = [...list.pinned, ...list.sessions].find(s => s.sid === sid);
    if (!s) return list;
    const without = sessions => sessions.filter(s => s.sid !== sid), put = sessions => [...without(sessions), s].sort((a, b) => b.ts - a.ts);
    const comes = list.more && s.ts < list.sessions[list.sessions.length - 1]?.ts;
    return { ...list, pinned: (pinned ? put : without)(list.pinned), sessions: (pinned || comes ? without : put)(list.sessions) };
  }

  function earlierOf(data, dir) {
    const here = s => dir === null || (s.dir || '') === dir;
    return { pinned: (data.pinned || []).filter(here), sessions: data.resumable.filter(here), more: false };
  }

  g.cdashSessions = { build, found, title, tool, names, ago, lasted, when, branch, needLine, order, edges, mergeEarlier, pin, earlierOf };
})(typeof globalThis === 'undefined' ? this : globalThis);
