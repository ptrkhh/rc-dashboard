/* The main screen: what is open, its history, and when it is painted. The markup is html.js, the
   rules are sessions.js. It does not know the window's width: that is for home.css alone. */
(function (g) {
  const S = g.cdashSessions, H = g.cdashHtml, $ = s => document.querySelector(s);
  // The open tab (a folder, or null for All), the session whose chat is open, and whether the search field is.
  const here = { tab: null, chat: null, find: false };
  let deps, usual = null, found = null;     // the last answers, each { data, model }: the list, and a search's
  let running = new Set();
  const listed = new Set();                 // every session a list has had
  let moreNeeds = false, allQuiet = false;  // "4 more" and "All projects" are unfolded
  const places = new Map();                 // where each list was scrolled to
  let before = null;                        // where this one was when the chat was opened

  /* ---------- Painting ---------- */
  const painted = new Map();
  function put(el, html) {
    if (painted.get(el) === html) return;
    const { scrollTop, scrollLeft } = el;
    const key = el.contains(document.activeElement) && document.activeElement.closest('[data-key]')?.dataset.key;
    el.innerHTML = html;
    painted.set(el, html);
    if (key) [...el.querySelectorAll('[data-key]')].find(e => e.dataset.key === key)?.focus({ preventScroll: true });
    Object.assign(el, { scrollTop, scrollLeft });
  }

  const shown = () => here.find && found || usual;
  const note = text => `<p class="h-none">${text}</p>`;
  function paint() {
    if (!shown()) return;
    const { data, model } = shown(), results = shown() === found, unsearched = here.find && data.unsearched;
    const tab = results || unsearched ? null : here.tab;
    const order = model.live.map(p => p.dir), list = $('#home');
    const view = { chat: here.chat, opened: new Set(), pick: () => '', order, moreNeeds, allQuiet, earlier: S.earlierOf(data, tab), now: Date.now() };
    if (!results) put($('#tabs'), H.tabs(model, { tab: here.tab, order }));
    put(list, (unsearched ? note("This agent can't search yet. Update it to search.") : '')
      + ((tab === null ? H.all(model, view) : H.project(model, tab, view)) || note(results ? 'No matches' : 'No sessions yet')));
    // One start for all: they turn in step, and go on where they were after a repaint.
    for (const a of list.getAnimations({ subtree: true })) if (a.animationName === 'h-turn') a.startTime = 0;
  }

  // Without `data` it paints again what it has.
  function update(data) {
    if (data) {
      const now = Date.now(), hits = list => (list || []).filter(s => s.matched);
      running = new Set(data.running.map(s => s.name));
      for (const name of running) listed.add(name);
      found = null;
      if (!data.query) usual = { data, model: S.build(data, now) };
      else {
        data = { ...data, running: hits(data.running), pinned: hits(data.pinned), projects: [] };
        // As from an older agent: results cannot say that nothing needs the user.
        found = { data, model: { ...S.build(data, now), old: true } };
      }
    }
    paint();
    endChat();
  }

  /* ---------- What is open, and the history ----------
     Each open part (a project, a chat, the search field) has one entry, so Back closes the last one opened. */
  const steps = at => (at?.tab != null) + (at?.chat != null) + Boolean(at?.find);
  let travelling = false;  // on the way back to an entry of ours: popstate says when it is there

  // Gives the history as many entries as parts are open, the last one saying all of them.
  function settle() {
    const by = steps(here) - steps(history.state);
    if (by < 0) { travelling = true; history.go(by); }
    else history[by ? 'pushState' : 'replaceState']({ ...here }, '');
  }

  // Changes only the parts it is given.
  function go(to) {
    const was = { ...here };
    if (Object.keys(to).every(k => to[k] === here[k])) return;
    Object.assign(here, to);
    if (!travelling) settle();
    show(was);
  }

  addEventListener('popstate', () => {
    if (travelling) { travelling = false; return settle(); }
    const was = { ...here }, { tab = null, chat = null, find = false } = history.state || {};
    Object.assign(here, { tab, chat, find });
    show(was);
    endChat();
  });

  const page = at => at.find || at.tab;  // which list is on screen
  function show(was) {
    const list = $('#home'), top = list.scrollTop, turned = page(here) !== page(was);
    if (turned) { places.set(page(was), top); before = null; }
    else if (here.chat && !was.chat) before = top;
    if (here.chat) $('.app').classList.add('open');  // chatClosed() takes it away
    if (was.find && !here.find) { found = null; deps.endSearch(); }
    $('.tabs-wrap').hidden = here.find;
    $('#find').hidden = !here.find;
    paint();
    if (turned) list.scrollTop = places.get(page(here)) ?? 0;
    if (here.find !== was.find) $(here.find ? '#search' : '#find-open').focus();
    if (here.chat === was.chat) return;
    if (!here.chat) return deps.closeChat();
    deps.openChat(here.chat);
    list.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
  }

  // app.js calls this once the chat has gone from the screen.
  function chatClosed() {
    $('.app').classList.remove('open');
    if (before !== null) $('#home').scrollTop = before;
    before = null;
  }

  // Not under the chat's Terminal, settings or pictures: they have entries of their own, and closing them comes back here.
  function endChat() {
    if (!listed.has(here.chat) || running.has(here.chat) || Object.keys(history.state || {}).some(k => !(k in here))) return;
    go({ chat: null });
    deps.toast('This session has ended.');
  }

  /* ---------- Taps ---------- */
  function tapped(e) {
    const at = e.target.closest('[data-key]');
    if (!at) return;
    const { chat, term, claude, web, project, more } = at.dataset;
    if (chat !== undefined) go({ chat });
    else if (term !== undefined) {
      const { displayName, title } = shown().model.rows.find(r => r.name === term);
      deps.openTerm(term, displayName || title);
    } else if (web !== undefined) deps.openBrowser(web, shown().model.live.find(p => p.web === web).name);
    else if (project !== undefined) go({ tab: project, find: false });
    else if (at.dataset.all !== undefined) go({ tab: null });
    else if (more === 'needs') { moreNeeds = !moreNeeds; paint(); }
    else if (more === 'quiet') { allQuiet = !allQuiet; paint(); }
    else if (claude !== undefined) {
      if (at.matches('a')) return deps.api('/api/opened', { name: claude }).catch(() => {});  // the browser follows the link
      const link = at.parentElement.querySelector('a[data-claude]');
      if (link) link.click();
      else deps.toast('No Claude link. Run /remote-control in the original terminal.');
    }
  }

  function start(d) {
    deps = d;
    history.replaceState({ ...here }, '');  // after a reload it still says what was open
    $('#home').addEventListener('click', tapped);
    $('#tabs').addEventListener('click', tapped);
    $('#chat-close').addEventListener('click', () => go({ chat: null }));
    $('#find-open').addEventListener('click', () => go({ find: !here.find }));
    $('#search-clear').addEventListener('click', () => go({ find: false }));
    $('#search').addEventListener('keydown', e => { if (e.key === 'Escape') go({ find: false }); });
    setInterval(paint, 30000);  // the times
  }

  g.cdashHome = { start, update, go, where: () => ({ tab: here.tab, chat: here.chat }), chatClosed };
})(typeof globalThis === 'undefined' ? this : globalThis);
