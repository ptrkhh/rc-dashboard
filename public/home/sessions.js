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

  const midnight = t => new Date(t).setHours(0, 0, 0, 0);
  function when(ts, now) {
    const t = ms(ts), date = new Date(t);
    const days = Math.round((midnight(now) - midnight(t)) / 86400000);  // rounded: some days have 23 or 25 hours
    if (days < 1) return ago(t, now);
    if (days === 1) return 'Yesterday';
    if (days < 7) return date.toLocaleDateString('en-GB', { weekday: 'short' });
    const year = date.getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric';
    return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year });
  }

  function branch(git) {
    if (!git?.branch) return '';
    const counts = [git.dirty && `${git.dirty} changed`, git.ahead && `${git.ahead} ahead`, git.behind && `${git.behind} behind`].filter(Boolean);
    return !counts.length && /^(main|master)$/.test(git.branch) ? '' : [git.branch, ...counts].join(', ');
  }

  // No sentence ends in a quote, code, brackets (but for their last "?") or an abbreviation. An open quote runs to the end.
  // Abbreviations are listed because a name often follows them ("e.g. Redis", "vs. Postgres"): its capital would pass for a new sentence.
  const INSIDE = /"[^"]*"?|`[^`]*`?|“[^”]*”?|«[^»]*»?|\([^()]*?(?=\??\))|\b(?:[a-z]|vs|cf|etc|approx|incl|no)\./gi;
  // A line that stops without punctuation goes on in the next.
  const WRAP = /[^\s.!?:][^\S\n]*\n[^\S\n]*(?=\p{L})/gu;
  // A sentence ends before a capital letter, or with its line.
  const SENTENCE = /\S[^\n]*?[.!?][)*_]*(?=\s+[[(*_]*(?!\p{Ll})\p{L}|[^\S\n]*(?:\n|$))|\S[^\n]*/gu;
  // The last question of a long text; the whole text when it is not clear where that begins or ends.
  // shortcut: only "?" asks, a text with "？" or "؟" comes back whole; add them to both patterns when an agent asks in such a language.
  function needLine(text) {
    if (text.length <= 90) return text;
    const blank = m => 'x'.repeat(m.length);  // the same length, so places stay right
    const last = [...text.replace(INSIDE, blank).replace(WRAP, blank).matchAll(SENTENCE)].filter(([s]) => /\?[)*_]*(?:\s|$)/.test(s)).pop();
    return last && /\?[)*_]*$/.test(last[0]) ? text.slice(last.index, last.index + last[0].length) : text;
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
    const rank = r => waits(r) ? 0 : r.pinned ? 1 : 2;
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

  // `page` is the first page, asked for again; `old` may hold more pages, or be null.
  function mergeEarlier(old, page, runningSids) {
    const gone = new Set(runningSids), stays = s => !gone.has(s.sid);
    const pinned = page.pinned.filter(stays), sessions = page.sessions.filter(stays);
    for (const s of [...page.pinned, ...page.sessions]) gone.add(s.sid);
    // Raw `ts`, as the agent sorts and pages by it. Up to `end` the new page knows best.
    const end = page.sessions[page.sessions.length - 1]?.ts;
    // Starting further down, the old list would leave a gap nobody loads.
    const joins = page.more && old?.sessions[0]?.ts >= end;
    const later = joins ? old.sessions.filter(s => s.ts <= end && stays(s)) : [];
    return { pinned, sessions: [...sessions, ...later], more: later.length ? old.more : page.more };
  }

  function earlierOf(data, dir) {
    const here = s => dir === null || (s.dir || '') === dir;
    return { pinned: (data.pinned || []).filter(here), sessions: data.resumable.filter(here), more: false };
  }

  g.cdashSessions = { build, title, names, ago, when, branch, needLine, order, edges, mergeEarlier, earlierOf };
})(typeof globalThis === 'undefined' ? this : globalThis);
