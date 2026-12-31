/* The small ⋯ menu, the two taps before anything ends, and the second tap of two that was not meant. Same IIFE shape as chat/store.js. */
(function (g) {
  const TOO_SOON = 400, FORGET = 3000, EDGE = 8, GAP = 4, TWICE = 600, REACH = 48;  // a slow double tap is 500 ms, and a finger comes down a little beside
  const doc = g.document;
  const menu = doc.getElementById('popup'), veil = doc.getElementById('popup-veil'), say = doc.getElementById('say');
  let at = null, watch = null, y = 0;  // the anchor of the open menu, and the height it was placed at
  let held = null;  // the key whose repeats are swallowed until it is pressed anew
  const buzz = ms => { try { g.navigator?.vibrate?.(ms); } catch {} };

  function sure(button, { label, confirm, run }) {
    button.onblur?.();  // an earlier call's first tap, and its timer, are over
    let armed = null, timer;  // when the first tap came
    const back = () => {
      if (armed === null) return;
      armed = null; g.clearTimeout(timer);
      say.textContent = '';
      button.textContent = label; button.style.minWidth = ''; button.classList.remove('armed');
    };
    button.textContent = label;
    button.onclick = () => {
      if (armed === null) {
        button.style.minWidth = `${button.offsetWidth}px`;
        button.textContent = confirm; button.classList.add('armed');
        button.focus();  // so that blur and Escape find it where a click gives no focus
        say.textContent = confirm;  // a focused button's new name is not announced
        armed = performance.now(); timer = g.setTimeout(back, FORGET); buzz(8);
      } else if (performance.now() - armed >= TOO_SOON) { back(); buzz(20); run(); }
    };
    button.onblur = back;
    button.onmousedown = e => { if (armed !== null) e.preventDefault(); };  // Safari would blur it before the second click
    button.onkeydown = e => {
      if (e.repeat) e.preventDefault();  // a held Enter is not a second tap
      else if (e.key === 'Escape' && armed !== null) { e.preventDefault(); e.stopPropagation(); held = e.key; back(); }
    };
  }

  function row(item) {
    if (item === '-') return doc.createElement('hr');
    if (item.note !== undefined) {
      const note = doc.createElement('p');
      note.textContent = item.note;
      return note;
    }
    const link = item.href && !item.off;
    const el = doc.createElement(link ? 'a' : 'button');
    if (link) Object.assign(el, { href: item.href, target: '_blank', rel: 'noopener' });
    else el.type = 'button';
    el.setAttribute('role', 'menuitem');
    el.tabIndex = -1;
    el.textContent = item.label;
    if (item.danger) el.classList.add('danger');
    const run = () => { close(); item.run?.(); };  // a rejected promise stays unhandled, so it shows
    if (item.off) el.setAttribute('aria-disabled', 'true');
    else if (item.confirm) sure(el, { label: item.label, confirm: item.confirm, run });
    else el.onclick = run;
    if (link && !item.confirm) el.onauxclick = e => { if (e.button === 1) run(); };  // a middle click opens it too
    if (!item.also) return el;
    // A second item at the end of the same row, such as Close. Read out on its own, it says of what.
    const line = doc.createElement('div'), also = row(item.also);
    line.className = 'also';
    line.setAttribute('role', 'none');
    also.setAttribute('aria-label', `${item.also.label} ${item.label}`);
    line.append(el, also);
    return line;
  }

  // Below the anchor with right edges aligned, above it for want of room, never off the window.
  function place() {
    if (!at) return;
    const a = at.getBoundingClientRect(), w = menu.offsetWidth, h = menu.offsetHeight;
    const clamp = (v, room) => Math.max(EDGE, Math.min(v, room - EDGE));
    const under = a.bottom + GAP;
    menu.style.left = `${clamp(a.right - w, doc.documentElement.clientWidth - w)}px`;
    menu.style.setProperty('--y', `${clamp(under + h > g.innerHeight - EDGE ? a.top - GAP - h : under, g.innerHeight - h)}px`);
    y = a.top;
  }

  const shown = el => el.getClientRects().length > 0;  // neither removed nor hidden, itself or around it
  const follow = () => { if (at && !shown(at)) close(); };

  function open(anchor, items) {
    const again = anchor === at;
    close();
    if (again || !shown(anchor)) return;
    at = anchor;
    menu.replaceChildren(...items.map(row));
    menu.setAttribute('aria-label', anchor.getAttribute('aria-label') || anchor.textContent);
    anchor.setAttribute('aria-haspopup', 'menu');
    anchor.setAttribute('aria-expanded', 'true');
    menu.hidden = veil.hidden = false;
    menu.scrollTop = 0;
    place();
    (menu.querySelectorAll('[role=menuitem]')[0] || menu).focus({ preventScroll: true });
    if (!g.history.state?.menu) g.history.pushState({ ...g.history.state, menu: true }, '');  // Back closes it, and nothing under it
    watch = new g.MutationObserver(follow);
    watch.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
  }

  function close() {
    if (!at) return;
    const anchor = at;
    at = null;
    watch.disconnect();
    menu.hidden = veil.hidden = true;  // the rows stay until the next open: a tapped link still has to be followed
    anchor.setAttribute('aria-expanded', 'false');
    if (anchor.isConnected) anchor.focus({ preventScroll: true });
    g.setTimeout(() => g.cdashHome.tidy());  // later: the row may open something, with a step on top of this one
  }

  /* The second tap of two must not press what the first one uncovered. Once a click has closed what it was on, by a ×, beside
     a dialog or however else, the presses at that place go nowhere for a moment. Everywhere else they count at once.
     Not `touchstart`: nothing is pressed by it, and a swipe may begin there. */
  const ON_TOP = 'dialog[open], #panel.on, :is(.cb-menu, .chat-menu, #popup, #popup-veil, #chat, #term, #browser, #site):not([hidden])';
  let first = null;  // the last click that counted
  const again = new Map();  // the pointers that came down once more at the place of a click: which click
  const closed = el => el && !(el.matches(ON_TOP) && shown(el));  // the first for one that still fades out, the second for one in something closed
  for (const type of ['pointerdown', 'pointercancel', 'mousedown', 'click', 'auxclick']) g.addEventListener(type, e => {
    const { pointerId: id, clientX: x, clientY: y, timeStamp: time } = e, near = c => c && Math.hypot(x - c.x, y - c.y) <= REACH;
    if (type === 'pointercancel') return void again.delete(id);  // a swipe: no click will come
    if (type === 'pointerdown') { if (near(first) && time - first.time < TWICE) again.set(id, first); else again.delete(id); }
    if (type === 'click' && !e.detail) return;  // by a key or a script
    const whose = id ?? [...again.keys()].find(k => near(again.get(k))), last = again.get(whose);  // a mousedown does not say, nor does Safari's click
    if (near(last) && closed(last.on)) { e.preventDefault(); e.stopImmediatePropagation(); }
    else if (type === 'click') first = { on: e.target.closest(ON_TOP), x, y, time };
    if (type === 'click') again.delete(whose);  // a screen reader's click has no press before it
  }, true);

  function key(e) {
    if (e.repeat && (e.key === held || at && (e.key === 'Enter' || e.key === ' '))) { e.preventDefault(); e.stopPropagation(); return; }
    if (!e.repeat) held = null;
    if (!at) return;
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Escape') held = e.key;  // closing hands the key to whoever has the focus next
    if (e.key === 'Tab') return close();  // from the anchor the browser moves on by itself
    if (e.key === ' ' && doc.activeElement.href) { e.preventDefault(); return doc.activeElement.click(); }
    const rows = [...menu.querySelectorAll('[role=menuitem]')], n = rows.length, i = rows.indexOf(doc.activeElement);
    const to = { ArrowDown: (i + 1) % n, ArrowUp: i > 0 ? i - 1 : n - 1, Home: 0, End: n - 1 }[e.key];
    if (e.key !== 'Escape' && to === undefined) return;
    e.preventDefault(); e.stopPropagation();  // the chat and the Terminal have an Escape of their own
    if (e.key === 'Escape') close(); else rows[to]?.focus();
  }

  menu.onclick = place;  // the second step's words change the size
  veil.onclick = close;  // on click, not on press: the finger's click must not reach what is under it
  veil.onmousedown = e => e.preventDefault();  // a middle or right press would drop the focus to the body
  doc.addEventListener('keydown', key, true);
  g.addEventListener('popstate', () => { if (!g.history.state?.menu) close(); });
  // a phone's keyboard folds as the menu takes the focus, and that resizes the window
  g.addEventListener('resize', () => { follow(); place(); });
  // A taller window shortens what can scroll, so a folding keyboard scrolls too: only a moved anchor counts.
  doc.addEventListener('scroll', e => { if (at && e.target.contains(at) && Math.abs(at.getBoundingClientRect().top - y) >= 1) close(); }, true);

  g.cdashPopup = { open, close, sure };
})(typeof globalThis === 'undefined' ? this : globalThis);
