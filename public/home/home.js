/* The main screen: what is open, its history, and when it is painted. The markup is html.js, the
   rules are sessions.js. It does not know the window's width: that is for home.css alone. */
(function (g) {
  const S = g.cdashSessions, H = g.cdashHtml, $ = s => document.querySelector(s);
  // The open tab (a folder, or null for All), the session whose chat is open, which of its subagents is (the IDs from the
  // outermost to that one, with a / between), and whether the search field is.
  const here = { tab: null, chat: null, find: false, agent: null };
  let deps, usual = null, found = null;     // the last answers, each { data, at, model }: the list, and a search's, which is `full` when more may match
  let onScreen = null;                      // the one that is painted: a newer one may wait
  let running = new Set();
  const listed = new Set();                 // every session a list has had
  let moreNeeds = false, allQuiet = false;  // "4 more" and "All projects" are unfolded
  const places = new Map();                 // where each list was scrolled to
  let before = null;                        // this one when the chat was opened: { top, seen } before that, { left } right after it

  /* ---------- Painting ---------- */
  const FRAME = '<p class="h-said" role="status"></p><div class="h-hits h-cols"></div><div class="h-top"></div><div class="h-body" hidden><section class="h-now"></section><section class="h-earlier"><h2 class="h-label">Earlier</h2><div class="h-past"></div><div class="h-next"></div></section></div>';
  const painted = new WeakMap();
  // The focus stays with what has the same key.
  function change(el, how) {
    const key = el.contains(document.activeElement) && document.activeElement.closest('[data-key]')?.dataset.key;
    how();
    if (key && lost()) [...el.querySelectorAll('[data-key]')].find(e => e.dataset.key === key)?.focus({ preventScroll: true });
  }
  function put(el, html) {
    if (painted.get(el) === html) return;
    change(el, () => { el.innerHTML = html; });
    painted.set(el, html);
  }
  // Past sessions can be hundreds: only the rows that changed are made again.
  function fill(el, rows) {
    const had = new Map([...el.children].map(e => [painted.get(e), e])), stays = new Set(rows);
    change(el, () => {
      for (const [html, e] of had) if (!stays.has(html)) e.remove();
      rows.forEach((html, i) => {
        const at = el.children[i], e = had.get(html);
        if (e) { if (e !== at) el.insertBefore(e, at); return; }
        if (at) at.insertAdjacentHTML('beforebegin', html); else el.insertAdjacentHTML('beforeend', html);
        painted.set(el.children[i], html);
      });
    });
  }
  // What is in sight, and where. Nothing at the very top, where new things may appear.
  const y = e => e.getBoundingClientRect().top;
  const marked = e => e.dataset.key + Boolean(e.closest('.h-item')?.querySelector('.h-card, .h-pin'));  // a row that became a card, or was pinned, went elsewhere
  function inSight(list) {
    const { top, bottom } = list.getBoundingClientRect();
    return list.scrollTop > 0 ? keyed().filter(e => { const r = e.getBoundingClientRect(); return r.bottom > top && r.top < bottom; }).map(e => [marked(e), y(e)]) : [];
  }
  // How far the first of it that is still there has moved.
  function shift(seen) {
    for (const [was, at] of seen) {
      const e = keyed().find(e => marked(e) === was);
      if (e) return y(e) - at;
    }
    return 0;
  }
  // What comes or goes above must not move what is on screen: the first thing in sight stays where it is.
  function still(list, how, seen = inSight(list)) {
    how();
    const by = shift(seen);
    if (by) list.scrollTop += by;  // not by 0: that would stop a glide
  }

  let tabOrder = [];  // folders; the projects on All stand in the same order
  // What the user does shows at once, in what is on screen already. News comes with land().
  function paint() {
    const text = sought();
    if (!onScreen || onScreen.data.query && !text) onScreen = usual;
    const list = $('#home');
    if (!list.children.length) list.innerHTML = FRAME;
    const [said, hits, top, body, now, past, next, whole] = ['.h-said', '.h-hits', '.h-top', '.h-body', '.h-now', '.h-past', '.h-next', '.h-earlier'].map(part => list.querySelector(part));
    if (!onScreen) return put(said, text && 'Searching…');
    const row = heirs(rowOf(history.state?.term ?? here.chat));
    if (row) kin = row;
    const { data, model, at, full } = onScreen, results = Boolean(data.query), answered = data.asked === text;
    const tab = results ? null : here.tab;
    // The open project has a tab, and so a place, also when nothing runs there any more.
    const tabbed = here.tab === null || model.live.some(p => p.dir === here.tab) ? model.live : [...model.live, { dir: here.tab }];
    const order = S.order(tabOrder, tabbed, { held: here.tab, frozen: moving() });
    const old = model.old || results ? S.earlierOf(data, tab) : pages.get(tab)?.shown || NONE, stays = s => !gone.has(s.sid) && !live.has(s.sid);
    earlier = { pinned: old.pinned.filter(stays), sessions: old.sessions.filter(stays), more: old.more };
    const groups = results ? S.found({ ...data, pinned: earlier.pinned, resumable: earlier.sessions }, at) : [];
    const more = full && answered && data.limit < 100;  // the agent gives no more than that
    const view = { model, more, chat: here.chat, opened, pick: deps.pickHtml, order, moreNeeds, allQuiet, earlier, now: deps.stale() ? at : Date.now() };
    if (!results) { tabOrder = order; paintTabs(model); }
    still(list, () => {
      body.hidden = false;
      body.className = tab === null ? 'h-body' : 'h-body h-cols fit';
      past.className = tab === null ? 'h-past h-cols' : 'h-past';
      put(said, !text ? '' : !answered ? 'Searching…' : results ? counted(groups, full, more) : 'This agent can’t search yet. Update it to search.');
      fill(hits, H.results(groups, view));
      put(top, tab === null ? '' : H.top(model, tab));
      put(now, results ? '' : tab === null ? H.all(model, view) : H.project(model, tab, view));
      const rows = results ? [] : H.past(model, view, tab === null), none = !rows.length && !earlier.more;
      fill(past, rows);
      put(next, earlier.more ? H.more('past', 'Show more') : '');
      if (whole.hidden !== none) whole.hidden = none;
    });
    coming.disconnect();
    if (earlier.more && !pages.get(tab).failed) coming.observe(next.children[0]);  // anew, or it says nothing when the button is still near
    // One start for all: they turn in step, and go on where they were after a repaint.
    for (const a of list.getAnimations({ subtree: true })) if (a.animationName === 'h-turn') a.startTime = 0;
    deps.told();
  }

  /* ---------- Search ----------
     The field says what is looked for. Until its answer is there the last list stays, under "Searching…". */
  const sought = () => here.find ? $('#search').value.trim() : '';
  const newest = () => sought() && found || usual;
  function counted(groups, full, more) {
    const n = groups.reduce((sum, p) => sum + p.rows.length + p.past.length, 0);
    return !n ? 'No matches' : full && !more ? 'The first 100 matches. Type more to find fewer.' : more ? `${n}+ matches` : n === 1 ? '1 match' : `${n} matches`;
  }
  function typed() {
    if (sought() !== (onScreen?.data.asked || '')) $('#home').scrollTop = 0;
    if (found?.data.asked === sought()) onScreen = found;  // typed again, and answered already
    paint();
  }
  // The agent has no pages of a search: the whole list comes again, longer, and new rows stand in every project.
  async function further() {
    const { limit } = found.data, had = new Set(pastRows().map(e => e.dataset.past));
    const err = await deps.findMore(limit + PAGE);
    if (err) return deps.toast(err.message);
    if (!(found?.data.limit > limit) || choosing()) return;
    onScreen = found;
    paint();
    if (!lost() && !document.activeElement.dataset.more) return;
    const { top } = $('#home').getBoundingClientRect(), fresh = pastRows().filter(e => !had.has(e.dataset.past));
    refocus(fresh.find(e => e.getBoundingClientRect().bottom > top) || fresh[0] || pastRows().at(-1));
  }

  // Without `data` the user changed something: it paints again what it has, at once.
  function update(data) {
    if (!data) return paint();
    const now = Date.now();
    data.running = data.running.map(s => ({ ...s, ...pinning.get(s.sid) }));
    running = new Set(data.running.map(s => s.name));
    live = new Set(data.running.map(s => s.sid));
    for (const sid of live) { gone.delete(sid); opened.delete(sid); }
    for (const name of running) listed.add(name);
    for (const s of data.running.filter(reported)) {
      const was = starting.get(s.name);
      if (was && !was.stay && s.dir && s.dir !== was.dir) moved = { from: was.dir, to: s.dir };
      starting.delete(s.name);
    }
    found = null;
    if (!data.query) usual = made(data, now);
    else {
      usual ||= made({ ...data, query: '', asked: '' }, now);
      const projects = data.projects || [...(usual.data.pinned || []), ...usual.data.resumable];  // of an older agent the tabs have only these
      data = { ...data, projects };
      found = { ...made(data, now), full: data.resumable.length >= data.limit };
    }
    if (!onScreen || now - onScreen.at > 90000 || data.asked !== onScreen.data.asked) wanted = true;
    news = true;
    tell((found || usual).model);
    deps.told();
    land();
    load({ update: true });
  }

  // Read out: who needs the user since the last list. Not the one whose chat is on screen, which says it there.
  let waited = null;  // name -> its row in the last list
  function tell({ needs, live }) {
    const was = waited, key = r => r.external ? r.sid : r.name;
    waited = new Map(needs.map(r => [key(r), r]));
    // Asked anew between two lists: another text or a later time. The agent can date one question twice, a moment apart.
    const anew = (r, old) => !old || old.needText !== r.needText || r.since - old.since > 5000;
    const fresh = was ? needs.filter(r => anew(r, was.get(key(r))) && (r.name !== here.chat || here.agent || covered())) : [];
    if (!fresh.length) return;
    const text = fresh.map(r => `${live.find(p => p.dir === (r.dir || '')).name} needs you: ${S.needLine(r.needText || r.title)}`).join('; ');
    $('#say').textContent = '';
    setTimeout(() => { $('#say').textContent = text; }, 100);  // the same words twice are read out twice
  }

  /* ---------- Sessions started here ---------- */
  const starting = new Map();  // name -> its row until the agent has reported it, at most 30 s
  let moved = null;            // a link was typed, and the agent says which folder it is: { from, to }
  const reported = s => s.displayName || s.sid || s.provider === 'terminal';  // a plain terminal never has a name or an ID

  // What starts here is no result of a search.
  function made(data, at) {
    const running = data.query ? data.running : [...starting.values(), ...data.running.filter(s => !starting.has(s.name))];
    return { data, at, model: S.build({ ...data, running }, at) };
  }

  // Launch and Resume call this with the agent's answer. An older agent may not say the name.
  function started({ name, dir, title, pinned, stay }) {
    const known = usual?.data.running.find(s => s.name === name && reported(s));  // the update can be faster than the answer
    if (name && !known) {
      const newest = usual?.model.rows[0]?.since ?? 0;  // this device's clock may be behind the agent's
      starting.set(name, { name, dir, displayName: title, pinned, state: 'starting', since: Math.max(Date.now(), newest), stay });
      setTimeout(() => {
        if (!starting.delete(name) || !usual) return;
        usual = made(usual.data, usual.at);
        land();
      }, 30000);
      if (usual) usual = made(usual.data, usual.at);
    }
    onScreen = newest();
    paint();
    if (!stay) go({ tab: known?.dir || dir, find: false });
  }

  // Not under what lies on top, like endChat().
  function follow() {
    if (!moved || covered() || deps.unsaved()) return;
    const { from, to } = moved;
    moved = null;
    if (here.tab === from) go({ tab: to });
  }

  /* ---------- Under a finger or the mouse ----------
     A repaint would stop a scroll, lose the tap or click that began before it, and put another row where the
     mouse points. So an update waits while the tabs or the list are in use. */
  const fingers = new Set();  // what each finger went down on
  let pressed = '';           // 'button' of the mouse or 'key', while it is down
  let until = 0, rest = 0;    // when a scroll, a glide or a tap is over, and when the mouse has lain still long enough
  let spot = '', timer;       // where the mouse was
  let news = false, wanted = false;  // an update waits; it is the first, the answer to a search, or takes the place of an old list: no mouse holds those up
  const end = () => wanted ? until : Math.max(until, rest);
  // A menu ends with its button, and a picker's list with a repaint.
  const choosing = () => !$('#popup').hidden || [...$('#home').querySelectorAll('.cb-menu')].some(m => !m.hidden) || Boolean(document.activeElement?.closest('.pick-dd'));
  const moving = () => pressed || choosing() || [...fingers].some(e => e.isConnected) || performance.now() < end();
  const hold = ms => { until = Math.max(until, performance.now() + ms); };
  const stay = ms => { rest = performance.now() + ms; };

  // Paints what waited as soon as it may. What ends a touch, a press, a menu or the mouse's stay calls it again.
  function land() {
    clearTimeout(timer);
    const left = end() - performance.now();
    if (moving()) { if (left > 0) timer = setTimeout(land, left); return; }
    const next = newest();
    if (sought() && next?.data.asked !== onScreen?.data.asked) $('#home').scrollTop = 0;
    onScreen = next;
    for (const p of pages.values()) if (p.list) p.shown = p.list;
    repaint();
    wanted = false;
    if (!news) return;
    news = false;
    endChat();
    follow();
  }
  function lift() {
    hold(400);  // the click comes after it, up to 350 ms on a zoomed iPhone
    land();
  }
  // Its events go to what it went down on, even when that has left the page.
  function finger(e) {
    fingers[e.targetTouches.length ? 'add' : 'delete'](e.target);
    lift();
  }

  function watch(part) {
    const on = (type, f) => part.addEventListener(type, f, { passive: true }), mouse = f => e => { if (e.pointerType !== 'touch') f(e); };
    on('scroll', () => hold(200));
    // No pointer events: the browser ends those when it starts to scroll.
    on('touchstart', e => {
      for (const type of ['touchend', 'touchcancel']) e.target.addEventListener(type, finger);
      finger(e);
    });
    on('pointermove', mouse(e => {
      const at = `${e.screenX} ${e.screenY}`;
      if (at !== spot) stay(5000);  // Safari sends one when the page moves under a mouse that lies still
      spot = at;
    }));
    on('wheel', () => stay(5000));
    // Not at once: from the list to the tabs it crosses a gap.
    on('pointerleave', mouse(() => { stay(300); land(); }));
    on('pointerdown', mouse(e => { if (e.button < 2) pressed = 'button'; }));  // not the right one: its menu swallows the release
    on('keydown', e => { if (e.key === ' ') pressed = 'key'; });
  }
  function released(what) {
    if (pressed !== what) return;
    pressed = '';
    lift();
  }
  function letGo() {
    fingers.clear();
    pressed = '';
    if (document.hidden) until = rest = 0;
    land();
  }

  /* ---------- The tabs ---------- */
  const calm = g.matchMedia('(prefers-reduced-motion: reduce)');
  const tabs = () => [...$('#tabs').querySelectorAll('[role="tab"]')];
  const openTab = () => $('#tabs').querySelector('[aria-selected="true"]');
  let middle = null;  // the open tab that was brought to the middle; All starts out in its place
  function centre(tab, smooth = !calm.matches) {
    const strip = $('.tabs-wrap');
    if (smooth) hold(200);  // its first scroll event comes a frame later
    strip.scrollTo({ left: tab.offsetLeft - (strip.clientWidth - tab.offsetWidth) / 2, behavior: smooth ? 'smooth' : 'instant' });
  }

  function reach(tab) {
    tab.focus({ preventScroll: true });
    centre(tab);
  }

  function paintTabs(model) {
    const strip = $('.tabs-wrap'), { left, right } = strip.getBoundingClientRect(), x = b => b.getBoundingClientRect().left;
    const was = new Map(tabs().map(b => [b.dataset.key, x(b)]));
    // Tabs differ in width. One keeps its place on screen: that with the keyboard's ring, or else the open one, if in sight.
    const stays = [tabs().find(b => b.matches(':focus-visible')), openTab()].find(b => b && x(b) < right && b.getBoundingClientRect().right > left)?.dataset.key;
    const next = nearest(tabs(), document.activeElement);
    put($('#tabs'), H.tabs(model, { tab: here.tab, order: tabOrder }));
    if (next && lost()) reach(first(tabs(), next));  // its project left
    if (here.tab !== middle) {
      if (!here.find) { middle = here.tab; centre(openTab(), was.size > 0 && !calm.matches); }
      return point();
    }
    const kept = tabs().find(b => b.dataset.key === stays), shift = kept && x(kept) - was.get(stays);
    if (shift) strip.scrollLeft += shift;  // not by 0: that would stop a glide
    if (!calm.matches) {
      const moved = tabs().map(b => [b, was.get(b.dataset.key) - x(b)]).filter(([, by]) => Math.abs(by) > 1);
      for (const [b, by] of moved) b.animate([{ transform: `translateX(${by}px)` }, { transform: 'none' }], { duration: 260, easing: 'cubic-bezier(.2,.8,.2,1)' }).onfinish = point;
    }
    point();
  }

  // Who waits out of sight, at either end. What lies under a pointer is out of sight too.
  let hidden = {}, due = false;
  function point() {
    if (due) return;
    due = true;
    requestAnimationFrame(() => {
      due = false;
      const { left, right } = $('.tabs-wrap').getBoundingClientRect(), view = { left, right };
      const dots = tabs().filter(b => b.querySelector('.h-dot')).map(b => {
        const dir = b.dataset.project, r = b.querySelector('.h-dot').getBoundingClientRect(), x = (r.left + r.right) / 2;
        return { dir, left: x, right: x, count: onScreen.model.needs.filter(n => (n.dir || '') === dir).length };
      });
      const needed = S.edges(dots, view), pointers = [...$('#edges').querySelectorAll('[data-edge]')];
      for (const b of pointers) {
        const side = b.dataset.edge;
        if (!needed[side] && b === document.activeElement) reach(tabs().find(t => t.dataset.project === hidden[side]?.dir) ?? openTab());
        b.hidden = !needed[side];
        view[side] += side === 'left' ? b.offsetWidth : -b.offsetWidth;
      }
      hidden = S.edges(dots, view);
      for (const b of pointers) {
        const side = b.dataset.edge, n = hidden[side]?.count;
        if (!n) continue;
        put(b, `<span>${side === 'left' ? H.ICON.chev + n : n + H.ICON.chev}</span>`);
        b.setAttribute('aria-label', `${n} more waiting on the ${side}`);
      }
    });
  }
  function toNearest(e) {
    const to = hidden[e.target.closest('[data-edge]').dataset.edge], tab = to && tabs().find(b => b.dataset.project === to.dir);
    if (tab) reach(tab);  // with the focus: the pointer may go
  }

  function arrows(e) {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const all = tabs(), i = all.indexOf(document.activeElement);
    const to = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: -1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    reach(all.at(to % all.length));
  }

  /* ---------- What is open, and the history ----------
     Each open part (a project, a chat, a subagent in it, the search field) has one entry, so Back closes the last one opened. */
  const agents = agent => agent?.split('/') ?? [];
  // What ← changes: a subagent gives way to the one it was opened from or to the session's chat, and that to the list.
  const less = () => here.agent ? { agent: agents(here.agent).slice(0, -1).join('/') || null } : { chat: null };
  const steps = at => (at?.tab != null) + (at?.chat != null) + Boolean(at?.find) + agents(at?.agent).length;
  // The Terminal, the browser, a picture and some dialogs lie on top, each with an entry of its own.
  const covered = () => Object.keys(history.state || {}).some(k => !(k in here));
  // The last of these steps is of something that has closed, and leads nowhere.
  const dead = () => covered() && !deps.over(Object.keys(history.state).at(-1));
  let travelling = false;  // on the way back to an entry of ours: popstate says when it is there
  let held = null;         // what to open once nothing lies on top any more, and no typed text would be lost

  // Back over `n` entries of our own; popstate says when it is there. `history.go` counts a site's pages too.
  // Chromium keeps 50 entries in all: where ours is gone, what lies on top closes as if Back had reached what is open.
  function back(n = 1) {
    const nav = g.navigation;
    // shortcut: without the Navigation API a site's pages are counted too, until such browsers can be left out
    if (!nav?.currentEntry) return history.go(-n);
    const stay = () => { history.replaceState({ ...here }, ''); dispatchEvent(new PopStateEvent('popstate')); };
    const to = nav.entries()[nav.currentEntry.index - n];
    if (!to) return queueMicrotask(stay);
    const way = nav.traverseTo(to.key);
    way.committed.catch(stay);
    way.finished.catch(() => {});  // rejects with `committed`
  }
  // For what must not open while a step of ours is on its way: popstate would close it again.
  async function settled() {
    while (travelling) await new Promise(done => addEventListener('popstate', done, { once: true }));
  }

  // Gives the history as many entries as parts are open, the last one saying all of them.
  function settle() {
    if (covered() && !dead()) return;
    const by = steps(here) - steps(history.state) - covered();
    if (by < 0) { travelling = true; return back(-by); }
    if (by > 1) history.pushState({ ...here, ...less() }, '');  // a project and a chat at once
    history[by ? 'pushState' : 'replaceState']({ ...here }, '');
  }

  // Changes only the parts it is given, and those that were held. A chat opens without a subagent.
  function go(to) {
    to = { ...held, ...('chat' in to && { agent: null }), ...to };
    held = null;
    if (covered() || deps.unsaved()) {
      held = to;
      if (!travelling && !deps.unsaved()) { travelling = true; back(); }
      return;
    }
    const was = { ...here };
    if (Object.keys(to).every(k => to[k] === here[k])) return;
    Object.assign(here, to);
    if (!travelling) settle();
    show(was);
  }

  // The entry of the history the page is on.
  const noted = () => { const { tab = null, chat = null, find = false, agent = null } = history.state || {}; return { tab, chat, find, agent }; };

  function arrived() {
    const back = travelling;
    travelling = false;
    if (back && !held) { settle(); endChat(); return follow(); }
    const was = { ...here };
    Object.assign(here, noted());
    show(was);
    if (held) go({});
    else if (dead()) settle();  // Forward opens nothing again
    endChat();
    follow();
  }

  // For what lies on top and has closed by itself.
  function tidy() { if (!travelling && dead()) settle(); }

  // The focused element went with a repaint or with what closed.
  const lost = () => [null, document.body].includes(document.activeElement);
  // On a touch screen without a ring, until a key is pressed.
  function refocus(e) {
    $('.app').classList.add('no-ring');
    e?.focus({ preventScroll: true });
  }
  const above = () => here.find ? $('#search-clear') : openTab();  // where the focus goes when the list has no place for it
  // The row of the session whose Terminal or chat is open, and those that take its place when it has gone.
  let kin = [];
  const rowOf = name => name && keyed().find(e => [e.dataset.chat, e.dataset.term].includes(name));
  const toRow = () => refocus(first(keyed(), kin) || above());

  // Where the chat lies over the list nothing behind it can be reached, and the focus goes into it. Not into the field: that brings up a phone's keyboard.
  function shield() {
    const on = $('.app').classList.contains('open') && $('#chat').offsetLeft <= $('#home').offsetLeft;  // wherever it slides just now
    if (on === $('#home').inert) return;
    const at = document.activeElement;
    for (const s of ['.topbar', '#home', '#new-fab']) $(s).inert = on;
    if (on && (lost() || $('.app').contains(at))) refocus($('#chat-close'));
  }

  const page = at => at.find || at.tab;  // which list is on screen
  function show(was) {
    const list = $('#home'), top = list.scrollTop, turned = page(here) !== page(was);
    if (turned) { if (!was.find) places.set(was.tab, top); before = null; }
    else if (here.chat && !was.chat) before = { top, seen: inSight(list) };
    if (turned || here.chat && here.chat !== was.chat) kin = [];
    if (here.chat) $('.app').classList.add('open');  // chatClosed() takes it away
    if (was.find && !here.find) { found = null; deps.endSearch(); }
    $('.tabs-wrap').hidden = here.find;
    $('#find').hidden = !here.find;
    paint();
    if (turned) list.scrollTop = here.find ? 0 : places.get(here.tab) ?? 0;
    if (here.find && !was.find) $('#search').focus();
    else if (was.find && !here.find && here.tab === was.tab) refocus($('#find-open'));
    else if (turned && lost()) refocus(openTab());
    load();
    const same = here.chat === was.chat, now = agents(here.agent), then = same ? agents(was.agent) : [];
    if (same && here.agent === was.agent) return;
    if (!here.chat) return deps.closeChat();
    deps.openChat(here.chat, now.at(-1) ?? null, then[now.length] ?? null);
    if (same) { if (lost() || $('#chat').contains(document.activeElement)) refocus($('#chat-close')); return; }
    list.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
    if (before && !was.chat) before.left = inSight(list);
    shield();
  }

  // app.js calls this once the chat has gone from the screen.
  function chatClosed() {
    const list = $('#home'), stayed = before && (before.left.length ? Math.abs(shift(before.left)) <= 1 : !list.scrollTop);
    // Where the user has scrolled meanwhile, there it stays. Else it goes back to where it was.
    still(list, () => {
      $('.app').classList.remove('open');
      if (stayed) list.scrollTop = before.top;
    }, stayed ? before.seen : inSight(list));
    before = null;
    shield();
    if (lost() || $('#chat').contains(document.activeElement)) toRow();
  }
  // And this once the Terminal has, with what had the focus before.
  function termClosed(opener) {
    if (opener !== document.body) refocus(opener);
    if (lost()) toRow();
  }

  // Not under what lies on top: closing that comes back here.
  function endChat() {
    if (!usual || !listed.has(here.chat) || running.has(here.chat) || ending.has(here.chat) || covered() || deps.unsaved()) return;
    go({ chat: null });
    deps.toast('This session has ended.');
  }

  /* ---------- Earlier ----------
     Each tab has pages of its own. `list` is the newest that is known, `shown` what is on screen: what was asked for again may wait. */
  const PAGE = 20, NONE = { pinned: [], sessions: [], more: false };
  const pages = new Map();    // tab -> { list, shown, ids: what ran there when it was asked for, sought, at, busy, stale, failed }
  const opened = new Set();   // the unfolded sessions, on every tab
  const gone = new Set();     // left the list before the agent said so, or for good
  let live = new Set();       // the sessions that run now
  let earlier = NONE;         // what is on screen of them
  let coming;                 // watches for "Show more" to come near

  /* Asks for what the open tab lacks: its first page, again when something changed; with `more` the next one; with an
     `update` those where a summary is missing. One request at a time.
     A page that failed waits for a `tap`; the first one is asked for again by the updates too, at most every ten seconds. */
  async function load({ more, tap, update } = {}) {
    const tab = here.tab, p = pages.get(tab) || { shown: NONE, sought: new Set(), at: 0 }, had = p.list;
    if (!usual || usual.model.old || sought() && found || document.hidden || p.busy || !had && p.failed && !tap && Date.now() - p.at < 10000) return;
    pages.set(tab, p);
    const ids = usual.data.running.filter(s => s.sid && (tab === null || (s.dir || '') === tab)).map(s => s.sid).sort();
    const anew = !had || p.stale || String(ids) !== String(p.ids), late = update && Date.now() - p.at >= 30000;
    for (const sid of p.ids || []) if (!ids.includes(sid)) p.sought.add(sid);
    const lacks = i => late && [...(i ? [] : p.list.pinned), ...p.list.sessions.slice(i, i + PAGE)].some(s => !s.summary);
    const get = async i => {
      if (document.hidden) { p.stale = true; p.at = 0; return; }  // the rest when the page is back
      const before = p.list?.sessions[i - 1]?.ts;
      const query = [tab !== null && `dir=${encodeURIComponent(tab)}`, before !== undefined && `before=${before}`].filter(Boolean).join('&');
      p.at = Date.now();
      const page = await deps.api(`/api/past${query && `?${query}`}`, undefined, g.AbortSignal?.timeout?.(30000));
      if (p.stale) return;  // from before a change
      p.list = S.mergeEarlier(p.list, page, live, before);
      for (const s of [...page.pinned, ...page.sessions]) p.sought.delete(s.sid);
    };
    let asked = false, next = !had;
    Object.assign(p, { busy: true, stale: false, ids });
    if (tap || !had) p.failed = false;
    try {
      // A session that ended or has a new name can stand further down: the pages after the first one are asked for until it is found.
      for (let i = 0; !p.stale && i < (p.list?.sessions.length || 1); i += PAGE) if (i ? p.sought.size || lacks(i) : anew || lacks(i)) { asked = true; await get(i); }
      if (!p.stale) p.sought.clear();
      if (had && more && p.list.more && !p.failed && !p.stale) { asked = next = true; await get(p.list.sessions.length); }
    } catch (err) {
      if (next) p.failed = true; else p.ids = null;  // the next update asks again
      if (!had) p.shown = { ...NONE, more: true };
      if (tap) deps.toast(err.message);
    }
    p.busy = false;
    if (p.stale) return here.tab === tab ? load({ more, tap }) : undefined;  // the other tab asks when it is open again
    if (!asked) return;
    if (!next || choosing()) return land();
    p.shown = p.list || p.shown;
    if (here.tab === tab) paint();
    if (tap && (lost() || document.activeElement.dataset.more)) refocus(row(p.list?.sessions[had?.sessions.length]?.sid));
  }
  const pastRows = () => [...$('#home').querySelectorAll('[data-past]')];
  const row = sid => pastRows().find(e => e.dataset.past === sid);
  const session = sid => [...earlier.pinned, ...earlier.sessions].find(s => s.sid === sid);

  // Something was changed here, so every list is out of date. With a `sid` that session is looked for, also on a later page.
  // One that runs has its new name at once.
  function changed(sid, name) {
    if (name) edit(s => s.sid === sid, s => [{ ...s, displayName: name }]);
    for (const p of pages.values()) {
      p.stale = true;
      if (p.list?.sessions.some(s => s.sid === sid)) p.sought.add(sid);
    }
    load();
    deps.poll();
  }

  // The box glides to its new size, and the list goes along as far as it must to show it. Folding, the old box covers the new one and then fades out.
  const GLIDE = { duration: 300, easing: 'cubic-bezier(.4,0,.2,1)' };
  function unfold(sid) {
    const box = e => { const { marginBottom, backgroundColor } = getComputedStyle(e); return { height: `${e.getBoundingClientRect().height}px`, marginBottom, backgroundColor, overflow: 'clip' }; };
    const old = row(sid).closest('.h-item'), from = box(old), folds = opened.delete(sid), list = $('#home');
    if (!folds) opened.add(sid);
    paint();
    const item = row(sid)?.closest('.h-item');
    if (!item) return;
    const show = () => item.scrollIntoView({ block: 'nearest' });
    if (calm.matches) return show();
    const glide = item.animate([from, box(item)], GLIDE);
    if (folds) {
      for (const e of old.querySelectorAll('[data-key]')) for (const name of Object.keys(e.dataset)) delete e.dataset[name];  // it is no row any more
      old.inert = true;
      item.append(old);
      old.animate([{ opacity: 1 }, { opacity: 1, offset: 0.4 }, { opacity: 0 }], GLIDE).onfinish = () => old.remove();
    }
    let at = list.scrollTop;
    (function follow() {
      if (list.scrollTop !== at) return;  // the user scrolls
      show();
      at = list.scrollTop;
      if (glide.playState === 'running') requestAnimationFrame(follow);
    })();
  }

  // Who gets the focus when `e` has gone: itself if it is there again, those after it, and then those before it, the nearest first.
  function nearest(all, e) {
    const i = all.indexOf(e);
    if (i >= 0) return [...all.slice(i), ...all.slice(0, i).reverse()];
  }
  // The first of them that is there now. By their keys: others can have come in between.
  function first(all, were) {
    const now = new Map(all.map(e => [e.dataset.key, e]));
    return were.map(e => now.get(e.dataset.key)).find(Boolean);
  }
  const keyed = () => [...$('#home').querySelectorAll('[data-key]')];
  // In the list these are the rows, beginning with the one that `e` stands in.
  const heirs = e => nearest(keyed(), e?.closest('.h-item')?.children[0] ?? e)?.filter(e => e.matches('.h-row, .h-card, .h-quiet'));
  function step(were = []) {
    const next = first(keyed(), were);
    refocus(next || above());
    return next;
  }
  // Paints when what has the focus may leave with it.
  function repaint() {
    const next = heirs(document.activeElement);
    paint();
    if (next && lost()) step(next);
  }

  // Out of every list, until an answer has it again.
  function forget(sid) {
    const lists = [onScreen, usual, found].map(at => at?.data);
    for (const p of pages.values()) lists.push(p.list, p.shown);
    for (const list of lists) for (const part of ['pinned', 'sessions', 'resumable']) if (list?.[part]) list[part] = list[part].filter(s => s.sid !== sid);
  }

  // The row goes at once and the next one has the focus. Refused, it is back.
  let went = -Infinity;  // when a row last left or came back: another Resume can stand under the finger now
  async function leave(sid, how) {
    const next = heirs(row(sid));
    gone.add(sid);
    went = performance.now();
    paint();
    const to = step(next);
    (to?.closest('.h-item') ?? to)?.scrollIntoView({ block: 'nearest' });
    try { await how(); } catch (err) {
      const unknown = /^unknown (opencode )?session|^no conversation has that id/i.test(err.message);
      if (gone.delete(sid)) went = performance.now();
      changed(sid);  // the agent's next answer decides
      if (unknown) forget(sid);
      paint();
      return deps.toast(unknown ? 'This session no longer exists.' : err.message);
    }
    changed();
  }

  const GIVE_UP = 180000;  // the agent's own time limits for a Resume add up to less than two minutes
  function resume(s, payload = deps.resumePayload(s)) {
    const title = S.title(s), pinned = earlier.pinned.includes(s);
    deps.toast(`Starting ${title}…`, null, GIVE_UP);
    leave(s.sid, async () => {
      const late = new Promise((_, no) => setTimeout(() => no(new Error('The agent did not answer.')), GIVE_UP));
      const { name } = await Promise.race([deps.api('/api/resume', payload), late]);
      setTimeout(() => { if (gone.delete(s.sid)) { went = performance.now(); land(); } }, 30000);  // it may have ended before a list had it
      started({ name, dir: s.dir || '', title, pinned, stay: true });
      deps.toast(`${title} is running`, { label: 'Open', run: () => {
        visit(name);
        if (here.chat === name) refocus($($('html').classList.contains('touch') ? '#chat-close' : '#chat-input'));  // the field brings up a phone's keyboard
      } });
    });
  }

  async function pin(s, pinned) {
    try { await deps.api('/api/pin', { sid: s.sid, pinned }, limit()); } catch (err) { return deps.toast(err.message); }
    for (const p of pages.values()) if (p.list) p.list = p.shown = S.pin(p.list, s.sid, pinned);
    for (const at of new Set([onScreen, found])) if (at?.data.query) {
      const list = S.pin({ ...S.earlierOf(at.data, null), more: at.full }, s.sid, pinned);
      Object.assign(at.data, { pinned: list.pinned, resumable: list.sessions });
    }
    repaint();
    if (!pinned && !row(s.sid)) deps.toast(`${S.title(s)} is unpinned`);  // older than what is loaded
    changed();
  }

  function menu(button) {
    const s = session(button.dataset.sid), { sid } = s, pinned = earlier.pinned.includes(s);
    const drop = path => () => leave(sid, async () => {
      await deps.api(path, { sid });
      if (pinned) await deps.api('/api/pin', { sid, pinned: false }, limit()).catch(() => {});  // the pin of what is gone shows nowhere
    });
    g.cdashPopup.open(button, [
      { label: pinned ? 'Unpin' : 'Pin', run: () => pin(s, !pinned) },
      { label: 'Rename', run: () => rename(s, S.tool(s)) },
      { label: 'Copy session ID', run: () => deps.copy(sid) },
      '-',
      { label: 'Hide', confirm: 'Sure?', run: drop('/api/purge') },
      { label: 'Delete forever', confirm: 'Delete forever?', danger: true, run: drop('/api/delete') },
    ]);
  }

  // The dialog gives the focus back, but not to a row that was painted anew meanwhile.
  let from;
  function rename(s, tool) {
    from = document.activeElement?.closest('[data-key]')?.dataset.key;
    deps.openRename({ sid: s.sid, tool, dir: s.dir || '', name: s.displayName ? S.title(s) : '' });
  }
  function renameClosed() {
    if (lost()) refocus([...$('#home').querySelectorAll('[data-key]')].find(e => e.dataset.key === from) || above());
  }

  /* ---------- Sessions that run ----------
     The ⋯ in the bar of their chat, or of the Terminal for those without one. */
  const ending = new Set();   // names, until the agent has answered
  const pinning = new Map();  // sid -> { pinned }, what the last tap wants, until the agent has answered it
  const limit = () => g.AbortSignal?.timeout?.(30000);

  // For those bars: the session as the newest list has it, its project's name, and how many other sessions wait.
  function about(name) {
    const at = found || usual, r = at?.model.rows.find(r => r.name === name);
    if (!r) return null;
    const { state } = at.data.running.find(s => s.name === name) ?? r;  // an older agent sends none
    return { row: { ...r, state }, project: at.model.live.find(p => p.dir === (r.dir || '')).name, others: at.model.needs.filter(n => n.name !== name).length, rc: at.model.rc, began: r.uptimeSec && at.at - r.uptimeSec * 1000 };
  }

  // Changes sessions in every list at once: `how` gives what stands there instead, or nothing.
  function edit(which, how) {
    for (const at of new Set([onScreen, usual, found])) if (at) {
      at.data.running = at.data.running.flatMap(s => which(s) ? how(s) : [s]);
      Object.assign(at, made(at.data, at.at));
    }
    paint();
  }

  async function pinRunning({ sid }, pinned) {
    const set = pinned => edit(s => s.sid === sid, s => [{ ...s, pinned }]), mine = { pinned };
    const last = () => pinning.get(sid) === mine && pinning.delete(sid);  // not when it was tapped again meanwhile
    pinning.set(sid, mine);
    set(pinned);
    try { await deps.api('/api/pin', { sid, pinned }, limit()); last(); } catch (err) {
      if (last()) set(!pinned);
      deps.toast(err.message);
    }
    changed();
  }

  // The one way to end a session: from below its last reply, or from ⋯.
  async function endSession(name) {
    if (ending.has(name)) return;
    const row = about(name)?.row;
    ending.add(name);
    deps.toast('Ending…', null, 60000);
    let refused = null;
    try { await deps.api('/api/kill', { name }, limit()); } catch (err) {
      // The agent does not say when it is gone already, here or by another device: its list does.
      const still = await deps.api('/api/sessions?resumable=0', undefined, limit()).then(d => d.running.some(s => s.name === name)).catch(() => true);
      if (still) refused = err;
    }
    ending.delete(name);
    if (refused) return deps.toast(`Could not end it: ${refused.message.replace(/^tmux kill-session: /, '').replace(/^The agent/, 'the agent') || 'the agent did not answer.'}`);
    const back = row?.sid && row.provider !== 'terminal' && (row.pinned || !deps.tooShort(name));  // only its open chat knows
    running.delete(name); starting.delete(name); live.delete(row?.sid);
    edit(s => s.name === name, () => []);
    if (here.chat === name) go({ chat: null });
    else if (history.state?.term === name) go({});  // the Terminal lies on top, and gives way
    deps.toast(back ? 'Ended. You can resume it from Earlier.' : 'Ended.');
    changed();
  }

  // `more` is what the bar has no room for.
  function runningMenu(button, name, more = []) {
    const at = about(name);
    if (!at) return;
    const { row, rc, began } = at, { sid, rcLink } = row;
    const claude = !rc || row.provider === 'terminal' ? []
      : rcLink ? [{ label: 'Open in Claude', href: rcLink, run: () => inClaude(name) }]
      : [{ label: row.rcUnavailable ? 'Claude link unavailable' : 'Waiting for link…', off: true }];
    const own = !sid ? [] : [
      { label: row.pinned ? 'Unpin' : 'Pin', run: () => pinRunning(row, !row.pinned) },
      { label: 'Rename', run: () => rename(row, row.provider || 'claude') },
      { label: 'Copy session ID', run: () => deps.copy(sid) },
    ];
    const above = [...more, ...claude, ...own];
    g.cdashPopup.open(button, [
      ...(began ? [{ note: `Running for ${S.lasted(Date.now() - began)}` }] : []), ...above, ...(began || above.length ? ['-'] : []),
      { label: 'End session', confirm: row.background ? 'End it, and what still runs?' : 'End it?', danger: true, run: () => endSession(name) },
    ]);
  }

  /* ---------- Taps ---------- */
  const inClaude = name => deps.api('/api/opened', { name }).catch(() => {});  // the browser follows the link
  function visit(name) {
    const r = [...onScreen.model.rows, ...usual.model.rows].find(r => r.name === name);
    if (r?.opens === 'term' && r.state !== 'starting') deps.openTerm(name, r.title);
    else go({ chat: name });
  }
  let touched = 0;  // when a finger or a button came down on the tabs
  function tapped(e) {
    const at = e.target.closest('[data-key]');
    if (!at || e.detail > 1) return;  // the first click of two may have moved the page
    if (at === openTab()) {
      if (!e.detail || e.timeStamp - touched < 500) $('#home').scrollTo({ top: 0, behavior: calm.matches ? 'instant' : 'smooth' });  // not after a hold
      return;
    }
    const { chat, term, claude, web, project, more, past } = at.dataset;
    if (chat !== undefined) go({ chat });
    else if (term !== undefined) visit(term);
    else if (past !== undefined) unfold(past);
    else if (at.dataset.resume !== undefined) { if (!e.detail || e.timeStamp - went >= 1000) resume(session(at.dataset.resume)); }  // a key has no `detail`
    else if (at.dataset.menu !== undefined) menu(at);
    else if (more === 'past') onScreen.data.query ? further() : load({ more: true, tap: true });
    else if (web !== undefined) deps.openBrowser(web, onScreen.model.live.find(p => p.web === web).name);
    else if (project !== undefined) go({ tab: project, find: false });
    else if (at.dataset.all !== undefined) go({ tab: null });
    else if (more === 'needs') { moreNeeds = !moreNeeds; paint(); }
    else if (more === 'quiet') { allQuiet = !allQuiet; paint(); }
    else if (claude !== undefined) {
      if (at.matches('a')) return inClaude(claude);
      const link = at.parentElement.querySelector('a[data-claude]');
      if (link) link.click();
      else deps.toast('No Claude link. Run /remote-control in the original terminal.');
    }
  }

  function start(d) {
    deps = d;
    addEventListener('resize', shield);
    addEventListener('popstate', arrived);  // here, behind those of app.js: what lay on top has closed then, and holds nothing back
    // After a reload the history is still where it was: back to the first step, unless a subagent was open.
    const at = noted(), was = { ...here };
    if (at.agent) { Object.assign(here, at); listed.add(at.chat); }  // the first list may say that it has ended
    settle();
    if (at.agent) show(was);
    $('#home').addEventListener('click', tapped);
    $('#home').addEventListener('keydown', e => { if (e.key === 'Enter' && e.repeat) e.preventDefault(); });
    $('#tabs').addEventListener('pointerdown', e => { touched = e.timeStamp; });
    $('#tabs').addEventListener('click', tapped);
    $('#tabs').addEventListener('keydown', arrows);
    $('#edges').innerHTML = ['left', 'right'].map(side => `<button type="button" data-edge="${side}" hidden></button>`).join('');
    $('#edges').addEventListener('click', toNearest);
    for (const part of ['.tabs-wrap', '#home']) watch($(part));
    coming = new IntersectionObserver(seen => { if (seen.at(-1).isIntersecting) load({ more: true }); }, { root: $('#home'), rootMargin: '0px 0px 600px' });
    const closed = new MutationObserver(land), what = { attributes: true, attributeFilter: ['hidden'] };
    closed.observe($('#popup'), what);
    closed.observe($('#home'), { ...what, subtree: true });
    $('#home').addEventListener('focusout', e => { if (e.target.closest('.pick-dd')) setTimeout(land); });  // by then the next one has the focus
    $('.tabs-wrap').addEventListener('scroll', point, { passive: true });
    new ResizeObserver(point).observe($('.tabs-wrap'));
    // A release can go unseen, under a menu or outside the window. The next move tells: 5 is the main and the middle button.
    for (const type of ['pointerup', 'pointercancel', 'pointermove']) addEventListener(type, e => { if (!(e.buttons & 5)) released('button'); }, { passive: true });
    addEventListener('keyup', () => released('key'), { capture: true });  // any: a modifier pressed since gives Space another name
    addEventListener('keydown', () => $('.app').classList.remove('no-ring'), { capture: true });
    for (const type of ['blur', 'visibilitychange']) addEventListener(type, letGo);
    $('#chat-close').addEventListener('click', () => go(less()));
    $('#rename').addEventListener('close', renameClosed);
    $('#new-fab').addEventListener('click', e => { if (e.detail > 1) return; $('#new-fab').focus(); deps.openNew(here.tab); });  // Safari gives a clicked button no focus, and the dialog returns it
    $('#find-open').addEventListener('click', () => go({ find: !here.find }));
    $('#search-clear').addEventListener('click', () => go({ find: false }));
    $('#search').addEventListener('input', typed);
    $('#search').addEventListener('keydown', e => { if (e.key === 'Escape') go({ find: false }); });
    setInterval(land, 30000);  // the times
  }

  g.cdashHome = { start, update, changed, started, go, tidy, back, settled, where: () => ({ tab: here.tab, chat: here.chat, agent: here.agent }), chatClosed, termClosed, about, end: endSession, menu: runningMenu,
    resume: s => resume(s, { sid: s.sid }) };  // one that Earlier may not have loaded: the agent knows its model
})(typeof globalThis === 'undefined' ? this : globalThis);
