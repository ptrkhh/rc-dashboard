/* The main screen: what is open, its history, and when it is painted. The markup is html.js, the
   rules are sessions.js. It does not know the window's width: that is for home.css alone. */
(function (g) {
  const S = g.cdashSessions, H = g.cdashHtml, $ = s => document.querySelector(s);
  // The open tab (a folder, or null for All), the session whose chat is open, and whether the search field is.
  const here = { tab: null, chat: null, find: false };
  let deps, usual = null, found = null;     // the last answers, each { data, at, model }: the list, and a search's
  let onScreen = null;                      // the one that is painted: a newer one may wait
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

  let tabOrder = [];  // folders; the projects on All stand in the same order
  // What the user does shows at once, in what is on screen already. News comes with land().
  function paint() {
    if (!onScreen || onScreen.model.results && !here.find) onScreen = usual;
    if (!onScreen) return;
    const { data, model } = onScreen, { results } = model, unsearched = here.find && data.unsearched;
    const tab = results || unsearched ? null : here.tab, list = $('#home');
    // The open project has a tab, and so a place, also when nothing runs there any more.
    const tabbed = here.tab === null || model.live.some(p => p.dir === here.tab) ? model.live : [...model.live, { dir: here.tab }];
    const order = S.order(tabOrder, tabbed, { held: here.tab, frozen: moving() });
    const view = { chat: here.chat, opened: new Set(), pick: () => '', order, moreNeeds, allQuiet, earlier: S.earlierOf(data, tab), now: Date.now() };
    if (!results) { tabOrder = order; paintTabs(model); }
    put(list, (unsearched ? '<p class="h-none">This agent can\'t search yet. Update it to search.</p>' : '')
      + (tab === null ? H.all(model, view) : H.project(model, tab, view)));
    // One start for all: they turn in step, and go on where they were after a repaint.
    for (const a of list.getAnimations({ subtree: true })) if (a.animationName === 'h-turn') a.startTime = 0;
  }

  // Without `data` the user changed something: it paints again what it has, at once.
  function update(data) {
    if (!data) return paint();
    const now = Date.now(), hits = list => (list || []).filter(s => s.matched);
    running = new Set(data.running.map(s => s.name));
    for (const name of running) listed.add(name);
    for (const s of data.running.filter(reported)) {
      const was = starting.get(s.name);
      if (was && !was.stay && s.dir && s.dir !== was.dir) moved = { from: was.dir, to: s.dir };
      starting.delete(s.name);
    }
    found = null;
    if (!data.query) usual = made(data, now);
    else {
      data = { ...data, running: hits(data.running), pinned: hits(data.pinned), projects: [] };
      found = { data, at: now, model: { ...S.build(data, now), results: true } };
    }
    if (!onScreen || now - onScreen.at > 90000 || (data.query || '') !== (onScreen.data.query || '')) wanted = true;
    news = true;
    land();
  }

  /* ---------- Sessions started here ---------- */
  const starting = new Map();  // name -> its row until the agent has reported it, at most 30 s
  let moved = null;            // a link was typed, and the agent says which folder it is: { from, to }
  const reported = s => s.displayName || s.sid || s.provider === 'terminal';  // a plain terminal never has a name or an ID

  function made(data, at) {
    const running = [...starting.values(), ...data.running.filter(s => !starting.has(s.name))];
    return { data, at, model: S.build({ ...data, running }, at) };
  }

  // Launch and Resume call this with the agent's answer. An older agent may not say the name.
  function started({ name, dir, title, stay }) {
    const known = usual?.data.running.find(s => s.name === name && reported(s));  // the update can be faster than the answer
    if (name && !known) {
      const newest = usual?.model.rows[0]?.since ?? 0;  // this device's clock may be behind the agent's
      starting.set(name, { name, dir, displayName: title, state: 'starting', since: Math.max(Date.now(), newest), stay });
      setTimeout(() => {
        if (!starting.delete(name) || !usual) return;
        usual = made(usual.data, usual.at);
        land();
      }, 30000);
      if (usual) usual = made(usual.data, usual.at);
    }
    onScreen = here.find && found || usual;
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
  const moving = () => pressed || [...fingers].some(e => e.isConnected) || performance.now() < end();
  const hold = ms => { until = Math.max(until, performance.now() + ms); };
  const stay = ms => { rest = performance.now() + ms; };

  // Paints what waited as soon as it may. What ends a touch, a press or the mouse's stay calls it again.
  function land() {
    clearTimeout(timer);
    const left = end() - performance.now();
    if (moving()) { if (left > 0) timer = setTimeout(land, left); return; }
    onScreen = here.find && found || usual;
    paint();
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
    put($('#tabs'), H.tabs(model, { tab: here.tab, order: tabOrder }));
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
     Each open part (a project, a chat, the search field) has one entry, so Back closes the last one opened. */
  const steps = at => (at?.tab != null) + (at?.chat != null) + Boolean(at?.find);
  // The Terminal, the browser, a picture and some dialogs lie on top, each with an entry of its own.
  const covered = () => Object.keys(history.state || {}).some(k => !(k in here));
  let travelling = false;  // on the way back to an entry of ours: popstate says when it is there
  let held = null;         // what to open once nothing lies on top any more, and no typed text would be lost

  // Gives the history as many entries as parts are open, the last one saying all of them.
  function settle() {
    const by = steps(here) - steps(history.state) - covered();
    if (by < 0) { travelling = true; return history.go(by); }
    if (by > 1) history.pushState({ ...here, chat: null }, '');  // a project and a chat at once
    history[by ? 'pushState' : 'replaceState']({ ...here }, '');
  }

  // Changes only the parts it is given, and those that were held.
  function go(to) {
    to = { ...held, ...to };
    held = null;
    if (covered() || deps.unsaved()) {
      held = to;
      if (!travelling && !deps.unsaved()) { travelling = true; history.back(); }
      return;
    }
    const was = { ...here };
    if (Object.keys(to).every(k => to[k] === here[k])) return;
    Object.assign(here, to);
    if (!travelling) settle();
    show(was);
  }

  function arrived() {
    const back = travelling;
    travelling = false;
    if (back && !held) return settle();
    const was = { ...here }, { tab = null, chat = null, find = false } = history.state || {};
    Object.assign(here, { tab, chat, find });
    show(was);
    if (held) go({});
    else if (covered() && !deps.over()) settle();  // Forward opens nothing again: leave the step of what was closed
    endChat();
    follow();
  }

  // The focused element went with a repaint or with what closed.
  const lost = () => [null, document.body].includes(document.activeElement);
  // On a touch screen without a ring, until a key is pressed.
  function refocus(e) {
    $('.app').classList.add('no-ring');
    e?.focus({ preventScroll: true });
  }
  let closing = null;  // the chat that is sliding out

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
    if (here.find && !was.find) $('#search').focus();
    else if (was.find && !here.find && here.tab === was.tab) refocus($('#find-open'));
    else if (turned && lost()) refocus(openTab());
    if (here.chat === was.chat) return;
    if (!here.chat) { closing = was.chat; return deps.closeChat(); }
    deps.openChat(here.chat);
    list.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
  }

  // app.js calls this once the chat has gone from the screen.
  function chatClosed() {
    $('.app').classList.remove('open');
    if (before !== null) $('#home').scrollTop = before;
    before = null;
    if (!lost() && !$('#chat').contains(document.activeElement)) return;
    refocus([...$('#home').querySelectorAll('[data-chat]')].find(e => e.dataset.chat === closing) || openTab());
  }

  // Not under what lies on top: closing that comes back here.
  function endChat() {
    if (!listed.has(here.chat) || running.has(here.chat) || covered() || deps.unsaved()) return;
    go({ chat: null });
    deps.toast('This session has ended.');
  }

  /* ---------- Taps ---------- */
  function tapped(e) {
    const at = e.target.closest('[data-key]');
    if (!at || e.detail > 1) return;  // the first click of two may have moved the page
    const { chat, term, claude, web, project, more } = at.dataset;
    if (chat !== undefined) go({ chat });
    else if (term !== undefined) {
      const { displayName, title } = onScreen.model.rows.find(r => r.name === term);
      deps.openTerm(term, displayName || title);
    } else if (web !== undefined) deps.openBrowser(web, onScreen.model.live.find(p => p.web === web).name);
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
    addEventListener('popstate', arrived);  // here, behind those of app.js: what lay on top has closed then, and holds nothing back
    settle();  // after a reload the history is still where it was: back to the first step
    $('#home').addEventListener('click', tapped);
    $('#tabs').addEventListener('click', tapped);
    $('#tabs').addEventListener('keydown', arrows);
    $('#edges').innerHTML = ['left', 'right'].map(side => `<button type="button" data-edge="${side}" hidden></button>`).join('');
    $('#edges').addEventListener('click', toNearest);
    for (const part of ['.tabs-wrap', '#home']) watch($(part));
    $('.tabs-wrap').addEventListener('scroll', point, { passive: true });
    new ResizeObserver(point).observe($('.tabs-wrap'));
    // A release can go unseen, under a menu or outside the window. The next move tells: 5 is the main and the middle button.
    for (const type of ['pointerup', 'pointercancel', 'pointermove']) addEventListener(type, e => { if (!(e.buttons & 5)) released('button'); }, { passive: true });
    addEventListener('keyup', () => released('key'), { capture: true });  // any: a modifier pressed since gives Space another name
    addEventListener('keydown', () => $('.app').classList.remove('no-ring'), { capture: true });
    for (const type of ['blur', 'visibilitychange']) addEventListener(type, letGo);
    $('#chat-close').addEventListener('click', () => go({ chat: null }));
    $('#new-fab').addEventListener('click', e => { if (e.detail > 1) return; $('#new-fab').focus(); deps.openNew(here.tab); });  // Safari gives a clicked button no focus, and the dialog returns it
    $('#find-open').addEventListener('click', () => go({ find: !here.find }));
    $('#search-clear').addEventListener('click', () => go({ find: false }));
    $('#search').addEventListener('keydown', e => { if (e.key === 'Escape') go({ find: false }); });
    setInterval(land, 30000);  // the times
  }

  g.cdashHome = { start, update, started, go, where: () => ({ tab: here.tab, chat: here.chat }), chatClosed };
})(typeof globalThis === 'undefined' ? this : globalThis);
