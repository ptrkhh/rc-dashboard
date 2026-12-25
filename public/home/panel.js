/* The panel under the title: the servers, the usage and the hardware. It opens by a tap on the name or by pulling the
   title line down, as a phone's own shade. app.js gives it the agent's numbers, the app its servers (tauri-app/src/strip.js). */
(function (g) {
  const $ = s => document.querySelector(s);
  const name = $('#server'), [plain] = $('#title').querySelectorAll('span'), panel = $('#panel'), veil = $('#panel-veil'), fold = $('.p-fold'), inner = $('.p-in'), servers = $('#panel-servers'), usage = $('#panel-usage'), dialog = $('#servers');
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  const isOpen = () => panel.classList.contains('on');

  /* ---------- What it says ---------- */
  let app = null, numbers = null;

  // Three significant figures at most: 410 MB, 13.4 GB, 612 GB, 3.3 TB.
  function size(kb) {
    const [unit, by] = kb >= 1073741824 ? ['TB', 1073741824] : kb >= 1048576 ? ['GB', 1048576] : ['MB', 1024], n = kb / by;
    return [(n >= 100 || unit === 'MB' ? Math.round(n) : +n.toFixed(1)).toLocaleString(), unit];
  }
  function reset(iso) {
    const at = new Date(iso ?? NaN), min = Math.ceil((at - Date.now()) / 60000);
    if (!(min > 0)) return '';
    if (min < 1440) return `Resets in ${[[Math.floor(min / 60), 'h'], [min % 60, 'm']].filter(([n]) => n).map(([n, unit]) => n + unit).join(' ')}`;
    return `Resets ${at.toLocaleDateString([], min < 10080 ? { weekday: 'long' } : { month: 'short', day: 'numeric' })}`;
  }
  const share = (part, all) => Math.min(Math.round(part / all * 100), part < all ? 99 : 100);  // full only when nothing is left
  const limits = (list, tool) => (list || []).map(u => ({ name: u.short.replace(`${tool} `, ''), pct: u.pct, note: reset(u.resetsAt), title: u.long }));
  function hardware({ cpuPct, ramUsedKb, ramTotalKb, disks = [], battery }) {
    const list = [], [used, unit] = size(ramUsedKb), [total, of] = size(ramTotalKb);
    if (Number.isFinite(cpuPct)) list.push({ name: 'CPU', pct: cpuPct });
    if (ramTotalKb) list.push({ name: 'RAM', pct: share(ramUsedKb, ramTotalKb), note: `${used}${unit === of ? '' : ` ${unit}`} of ${total} ${of}` });
    for (const d of disks) if (d.totalKb) list.push({ name: disks.length > 1 ? `Disk ${d.mount}` : 'Disk', pct: share(d.totalKb - d.freeKb, d.totalKb), note: `${size(d.freeKb).join(' ')} free` });
    const { pct, plugged } = battery || {};
    // The one number that says how much is left.
    if (pct >= 0 && pct <= 100 && Number.isFinite(pct) && typeof plugged === 'boolean') list.push({ name: 'Battery', pct, note: plugged ? 'Plugged in' : 'Unplugged', bad: !plugged && pct <= 10 });
    return list;
  }

  // As many elements as there are things to show. Those that stay are the same ones: an update moves neither focus nor place.
  function rows(box, count, html) {
    while (box.children.length > count) box.lastElementChild.remove();
    while (box.children.length < count) box.insertAdjacentHTML('beforeend', html);
    return [...box.children];
  }
  // The Servers dialog stands in for the dashboard. An engine that does not know :modal throws.
  const standsIn = () => { try { return dialog.matches('[open]:not(:modal)'); } catch { return false; } };

  function paint() {
    const tabs = app?.tabs.length > 1 ? app.tabs : [], here = !standsIn() && tabs.find(t => t.id === app.current);
    const st = numbers || {}, groups = [['Claude', limits(st.claudeUsage, 'Claude')], ['Codex', limits(st.codexUsage, 'Codex')], [here ? here.name : 'This computer', hardware(st)]].filter(([, list]) => list.length);
    const title = here ? here.name : tabs.length ? 'Servers' : 'RC Dashboard';
    name.firstElementChild.textContent = title;
    name.setAttribute('aria-label', tabs.length ? `${title}, servers and usage` : `${title}, usage`);
    name.hidden = !tabs.length && !groups.length;
    plain.hidden = !name.hidden;

    servers.hidden = !tabs.length;
    rows(servers.lastElementChild, tabs.length, `<a><span></span>${g.cdashHtml.ICON.done}</a>`).forEach((a, i) => {
      const { id, name } = tabs[i];
      a.href = app.bundled + (id === 'local' ? '#local' : `#open=${encodeURIComponent(id)}`);
      a.firstElementChild.textContent = name;  // from the account: never as HTML
      if (tabs[i] === here) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    rows(usage, groups.length, '<section><h2></h2><div class="p-meters"></div></section>').forEach((s, i) => {
      const [head, list] = groups[i];
      s.firstElementChild.textContent = head;
      rows(s.lastElementChild, list.length, '<div class="p-meter"><span></span> <b></b> <i aria-hidden="true"><u></u></i> <small></small></div>').forEach((e, i) => {
        const { name, pct, note = '', title = '', bad = pct >= 90 } = list[i], [label, value, bar, below] = e.children;
        label.textContent = name; value.textContent = `${pct}%`; below.textContent = note;
        bar.firstElementChild.style.width = `${pct}%`;
        e.title = title;
        e.classList.toggle('bad', bad);
      });
    });
    edge();
    if (drag && !drag.on.isConnected) drop();  // nothing more is heard of a finger whose element is gone
    if (name.hidden) close();
  }

  /* ---------- Open and closed ----------
     Open it has a step in the history, as the Terminal: `panel` in its state. */
  // From the height it had to the one it has now.
  function slide(from) {
    const to = fold.offsetHeight;
    if (from !== to && !calm.matches) fold.animate([{ height: `${from}px`, visibility: 'visible' }, { height: `${to}px`, visibility: 'visible' }], { duration: 260, easing: 'cubic-bezier(.2, .8, .2, 1)' });
  }
  // Where it is on its way, too.
  function halt() {
    const at = fold.offsetHeight;
    for (const a of fold.getAnimations()) a.cancel();
    return at;
  }
  function turn(on, from = halt()) {
    const at = document.activeElement, had = !at || at === document.body || panel.contains(at);
    panel.classList.toggle('on', on);
    fold.inert = !on;  // and not the veil: that still takes taps while it fades
    name.setAttribute('aria-expanded', String(on));
    slide(from);
    edge();
    if (at !== name && (on || had)) give(name);  // open, nobody types into a field behind it any more
  }
  function give(button) {
    $('.app').classList.add('no-ring');  // on a touch screen, until a key is pressed: home.js
    button.focus({ preventScroll: true });
  }
  function open(from) {
    if (isOpen() || name.hidden) return;
    inner.scrollTop = 0;
    turn(true, from);
    if (!history.state?.panel) history.pushState({ ...history.state, panel: true }, '');
  }
  function close(from) {
    if (!isOpen()) return;
    turn(false, from);
    // Only its own step: what has opened on top of it keeps its place.
    if (Object.keys(history.state || {}).at(-1) === 'panel') g.cdashHome.go({});
  }

  name.addEventListener('click', e => { if (e.detail < 2) isOpen() ? close() : open(); });  // not the second click of two
  servers.addEventListener('click', e => {
    const a = e.target.closest('a');
    if (!a) return;
    if (a.hasAttribute('aria-current')) { e.preventDefault(); close(); }
    else turn(false);  // the link is followed; going back would stop that
  });
  for (const e of [veil, $('.p-grab')]) e.addEventListener('click', () => close());
  panel.addEventListener('click', e => { if (!isOpen()) g.cdashPopup.shield(e); });
  document.addEventListener('click', e => { if (isOpen() && !e.composedPath().some(n => n === fold || n === name)) close(); });
  // What gets the focus may be opening: its step is there a moment later.
  document.addEventListener('focusin', () => setTimeout(() => {
    const at = document.activeElement;
    if (at && at !== document.body && at !== name && !panel.contains(at)) close();
  }));
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !isOpen()) return;
    e.preventDefault(); e.stopPropagation();
    close();
  }, { capture: true });
  addEventListener('popstate', () => { if (isOpen() && !history.state?.panel) turn(false); });

  /* ---------- Under a finger ---------- */
  const below = () => inner.scrollTop + inner.clientHeight < inner.scrollHeight - 1;
  // Whether something is hidden behind the handle, and whether there is anything to scroll at all: home.css.
  function edge() {
    fold.classList.toggle('more', drag?.height < drag?.full || below());
    fold.classList.toggle('whole', inner.scrollHeight <= inner.clientHeight);
  }
  inner.addEventListener('scroll', edge, { passive: true });

  let drag = null;  // { on: what it went down on, y, last, speed, at: when it moved last } and, once it is a drag: { from, full, height }

  // Where it goes when the finger lets go: with a flick that way, else to the end it has left a quarter of the way behind.
  const settle = ({ open, share, speed }) => Math.abs(speed) > 3 ? speed > 0 : share > (open ? 0.75 : 0.25);

  function start(e) {
    if (drag) drop();  // the end of the last one was lost
    if (e.touches.length > 1 || name.hidden || !$('#more-menu').hidden) return;
    drag = { on: e.target, y: e.touches[0].clientY };
  }
  function move(e) {
    if (!drag) return;
    if (e.touches.length > 1) return drop();
    const y = e.touches[0].clientY, by = y - drag.y;
    if (!drag.full) {
      const scrolls = inner.contains(drag.on), ours = isOpen() ? by < 0 && !(scrolls && below()) : by > 0;
      // Safari decides at the first move whether it scrolls. On a link a tap that trembles has to stay one.
      if (ours && scrolls && !drag.on.closest('a')) prevent(e);
      if (Math.abs(by) < 6) return;
      if (!ours) { drag = null; return; }  // nowhere to go, or the browser scrolls
      const from = halt();
      panel.classList.add('drag');
      Object.assign(drag, { y, last: y, from, full: fold.offsetHeight });
    }
    prevent(e);
    Object.assign(drag, { height: Math.min(drag.full, Math.max(0, drag.from + y - drag.y)), speed: y - drag.last, last: y, at: e.timeStamp });
    fold.style.height = `${drag.height}px`;
    veil.style.opacity = drag.height / drag.full;
    edge();
  }
  const prevent = e => { if (e.cancelable) e.preventDefault(); };
  // However it ends, the panel is open or closed.
  function drop(speed = 0) {
    const { full, height } = drag, was = isOpen();
    drag = null;
    if (!full) return;
    panel.classList.remove('drag');
    fold.style.height = veil.style.opacity = '';
    const on = settle({ open: was, share: height / full, speed });
    if (on === was) { slide(height); edge(); } else on ? open(height) : close(height);
  }
  function end(e) {
    if (!drag) return;
    if (drag.full) prevent(e);  // no click on what is under the finger
    drop(e.timeStamp - drag.at > 100 ? 0 : drag.speed);
  }
  for (const e of [$('#title'), $('.topbar-actions'), fold]) {
    e.addEventListener('touchstart', start, { passive: true });
    e.addEventListener('touchmove', move, { passive: false });
    e.addEventListener('touchend', end);
    e.addEventListener('touchcancel', () => drag && drop());
  }
  document.addEventListener('touchstart', e => e.touches.length > 1 && drag && drop(), { passive: true });
  addEventListener('resize', () => {
    if (drag) drop();
    edge();
    // On a turned phone the chat may lie over the title line now: nobody could close it there.
    const { left, top, width, height } = name.getBoundingClientRect(), chat = $('#chat');
    if (!isOpen() || !chat.contains(document.elementFromPoint(left + width / 2, top + height / 2))) return;
    close();
    give($('#chat-close'));
  });

  new MutationObserver(paint).observe(dialog, { attributes: true, attributeFilter: ['open'] });
  fold.inert = true;
  paint();

  g.cdashPanel = {
    servers(list) { app = list; paint(); },
    stats(stats) { numbers = stats; paint(); },
    open: () => open(), close: () => close(), settle,
  };
})(globalThis);
