/* Wrapped so a second evaluation in the same page is harmless. Top-level
   `const`s are instantiated before any statement runs, so a re-run of this
   file threw "Identifier 'isTauri' has already been declared" at parse time —
   which then masked the error that had actually broken the first run. Inside a
   function scope, a re-run is stopped by the boot guard below. */
(() => {
// A second evaluation should also not start a second poll loop over the same
// DOM, so the boot is claimed once per page.
if (window.__cdashBooted) return;
window.__cdashBooted = true;
const $ = s => document.querySelector(s);
// Confirmed: tauri.conf.json sets withGlobalTauri, so the runtime injects
// window.__TAURI__ (and __TAURI_INTERNALS__ unconditionally) in the webview,
// on the app's own page and on a computer's, and neither on the web.
const isTauri = typeof window !== 'undefined' &&
  ('__TAURI_INTERNALS__' in window || '__TAURI__' in window);
// web, bundled (the app's own page, talking to this device's agent) or remote (a computer's page in the app).
const pageMode = cdashServers.pageMode({ isTauri, protocol: location.protocol, hostname: location.hostname });
const MODELS = ['sonnet', 'opus', 'haiku', 'fable'].map(value => ({ value, label: `Claude ${value.charAt(0).toUpperCase() + value.slice(1)}` }));
// A bare tmux shell for first-time setup (signing in to Claude, Codex, OpenCode).
// Launcher only: it is never a resume choice.
const TERMINAL = { value: 'terminal', label: 'Terminal' };
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
let armedKill = null; // ponytail: survives render() replacing #running.innerHTML
// The sid whose trash button is armed ("Delete forever?"), and whether the press that armed it is still ending.
let armedDelete = null, foreverHeld = false;
let armedPurge = null; // the sid whose trash asks "Sure?" before it hides the card
const picks = {}; // explicit model/effort choices on resumable cards by sid, kept across the poll's re-render
let resLimit = 20; // resumable entries asked for; "Show more" raises it, and it matches the server's first page
let query = ''; // the search box, trimmed; sent as ?q= and read when each request is built
let searching = false; // the last answer was a search: only an agent that understood q says so
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
const esc = s => (s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const effortLabel = value => value === 'xhigh' ? 'xHigh' : cap(value);

/* ---------- Native feel: what a touch screen expects of an app ---------- */
const calm = matchMedia('(prefers-reduced-motion: reduce)');
/* `touch` on <html> follows the input in use, not the device's primary one: a touchscreen
   laptop answers a finger like a phone and its mouse like a desktop. A phone starts as touch. */
const root = document.documentElement;
root.classList.toggle('touch', matchMedia('(hover: none)').matches);
for (const t of ['pointerdown', 'pointermove'])
  document.addEventListener(t, e => root.classList.toggle('touch', e.pointerType === 'touch'), { capture: true, passive: true });
// ponytail: navigator.vibrate is a plain motor pulse (the Android app declares VIBRATE for it). Kotlin's
// performHapticFeedback through cdash-watch would match the system's own tick, on the app's own page only.
const buzz = (ms = 8) => { try { navigator.vibrate?.(ms); } catch {} };
/* Closes a screen inside a view transition: the browser keeps the screen's last picture,
   which style.css slides away over the page already underneath. Elsewhere it just closes. */
function leave(update) {
  if (!root.classList.contains('touch') || calm.matches || !document.startViewTransition) return update();
  document.startViewTransition(update).ready.catch(() => {}); // a skipped transition still ran the update
}
// Switches and the pin tick as they flip.
document.addEventListener('click', e => { if (e.target.closest('[role="switch"], [data-pin]')) buzz(); });
/* A card leaves at once, not after the server's answer and the poll after it: it fades, then
   the cards after it close the gap. A failed action re-polls, which paints it back. */
function dismiss(card) {
  if (!card) return;
  const rest = [...card.parentElement.children].filter(c => c !== card);
  const gone = () => {
    const was = new Map(rest.map(c => [c, c.getBoundingClientRect()]));
    card.hidden = true; // not removed: an empty grid shows the loading placeholders
    if (calm.matches) return;
    for (const c of rest) {
      const a = was.get(c), b = c.getBoundingClientRect();
      if (a.top !== b.top || a.left !== b.left)
        c.animate([{ transform: `translate(${a.left - b.left}px, ${a.top - b.top}px)` }, { transform: 'none' }], { duration: 250, easing: 'cubic-bezier(0.2, 0, 0, 1)' });
    }
  };
  card.inert = true;
  if (calm.matches) return gone();
  card.animate([{ opacity: 1 }, { opacity: 0, transform: 'scale(0.96)' }], { duration: 150, easing: 'ease-in', fill: 'forwards' }).finished.then(gone, gone);
}

/* ---------- Inline icons (stroke = currentColor, sized via CSS) ---------- */
const svg = body => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const ICONS = {
  play: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4.5v15a1 1 0 0 0 1.5.87l12-7.5a1 1 0 0 0 0-1.74l-12-7.5A1 1 0 0 0 7 4.5z"/></svg>`,
  external: svg('<path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/>'),
  terminal: svg('<path d="M4 17l6-5-6-5"/><path d="M12 19h8"/>'),
  globe: svg('<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18a14 14 0 0 1 0-18"/>'),
  back: svg('<path d="M15 6l-6 6 6 6"/>'),
  chat: svg('<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1.1-4.6A8 8 0 1 1 21 12z"/>'),
  x: svg('<path d="M18 6 6 18"/><path d="M6 6l12 12"/>'),
  download: svg('<path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M5 21h14"/>'),
  refresh: svg('<path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 4v5h-5"/>'),
  trash: svg('<path d="M4 7h16"/><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/><path d="M18 7l-.8 12a2 2 0 0 1-2 1.9H8.8a2 2 0 0 1-2-1.9L6 7"/>'),
  spinner: svg('<path d="M12 3a9 9 0 1 0 9 9"/>'),
  sun: svg('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'),
  moon: svg('<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>'),
  system: svg('<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/>'),
  folder: svg('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'),
  chevronRight: svg('<path d="M9 6l6 6-6 6"/>'),
  clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  pencil: svg('<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M14 6l4 4"/>'),
  pin: svg('<path d="M16 3l5 5-4 1-3 5v3l-7-7h3l5-3zM3 21l6-6"/>'),
  star: svg('<path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.7l5.9-.9z"/>'),
  bell: svg('<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/>'),
  bellOff: svg('<path d="M13.7 21a2 2 0 0 1-3.4 0"/><path d="M18.6 13A17 17 0 0 1 18 8a6 6 0 0 0-9.3-5"/><path d="M6.3 6.3A6 6 0 0 0 6 8c0 7-3 9-3 9h14"/><path d="M2 2l20 20"/>'),
  cloud: svg('<path d="M17.5 19H9a7 7 0 1 1 6.7-9h1.8a4.5 4.5 0 1 1 0 9z"/>'),
  servers: svg('<rect x="4" y="4" width="16" height="6" rx="1.5"/><rect x="4" y="14" width="16" height="6" rx="1.5"/><path d="M8 7h.01M8 17h.01"/>'),
  link: svg('<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>'),
  cloudOff: svg('<path d="M2 2l20 20"/><path d="M5.8 5.8A7 7 0 0 0 9 19h8.5a4.5 4.5 0 0 0 1.3-.2"/><path d="M21.5 16.5A4.5 4.5 0 0 0 17.5 10h-1.8A7 7 0 0 0 10 5.1"/>'),
  starFilled: `<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.7l5.9-.9z"/></svg>`,
};

/* ---------- Theme ----------
   Three modes cycled by the toggle: system → light → dark → system.
   'system' (the default, no stored value) follows the OS via prefers-color-scheme
   and stays live if the OS setting changes. */
const THEME_KEY = 'cdash-theme';

/* An Android WebView can have DOM storage disabled, where *reading*
   `window.localStorage` throws rather than returning null. Unguarded, that
   killed this file on its first line of theme code — before the launcher, the
   dropdowns or the poll loop existed — and the app came up as a dead shell on
   "Connecting…". A theme that does not persist is the acceptable cost. */
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* not persisted */ } },
  remove(k) { try { localStorage.removeItem(k); } catch { /* nothing to clear */ } },
};
const MODES = ['system', 'light', 'dark'];
const systemDark = () => matchMedia('(prefers-color-scheme: dark)').matches;
// Keep the current choice even when the WebView cannot persist it.
let activeMode = store.get(THEME_KEY);
const themeMode = () => activeMode === 'light' || activeMode === 'dark' ? activeMode : 'system';
const resolved = mode => mode === 'system' ? (systemDark() ? 'dark' : 'light') : mode;

function applyMode(mode) {
  const dark = resolved(mode) === 'dark';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  // Explicit URLs also follow a manual override and avoid SVG media-query bugs.
  $('#favicon')?.setAttribute('href', dark ? 'icon.svg' : 'icon-light.svg');
  $('#favicon-png')?.setAttribute('href', dark ? 'icon-32.png' : 'icon-light-32.png');
  const tt = $('#theme-toggle');
  tt.innerHTML = mode === 'system' ? ICONS.system : dark ? ICONS.moon : ICONS.sun;
  const label = mode === 'system' ? 'Theme: system — click to override' : `Theme: ${mode} — click to change`;
  tt.setAttribute('aria-label', label);
  tt.title = label;
  document.querySelectorAll('meta[name="theme-color"]').forEach(m => m.remove());
  const m = document.createElement('meta');
  m.name = 'theme-color';
  m.content = dark ? '#1a1917' : '#f2f0e9';
  document.head.appendChild(m);
  // The Android app draws behind the system bars and paints them to match. Other shells ignore the call.
  // Not `invoke`: the first call comes before it is defined.
  if (pageMode === 'bundled') try { globalThis.__TAURI__?.core?.invoke('system_bars', { dark })?.catch(() => {}); } catch {}
}
$('#theme-toggle').onclick = () => {
  const next = MODES[(MODES.indexOf(themeMode()) + 1) % MODES.length];
  activeMode = next;
  if (next === 'system') store.remove(THEME_KEY);
  else store.set(THEME_KEY, next);
  applyMode(next);
};
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  if (themeMode() === 'system') applyMode('system');
});
applyMode(themeMode());

/* ---------- Launcher controls ----------
   Custom dropdown: a native <select> can't be themed and double-glowed inside
   its wrapper. Fully keyboard-accessible; closes on outside click / Escape. */
const optionsHtml = (entries, value) => entries.map(i =>
  `<li role="option" data-value="${esc(i.value)}" class="${i.value === value ? 'on' : ''}" aria-selected="${i.value === value}">${esc(i.label)}</li>`).join('');

/* One open at a time: closes every open .cb-menu except `keep` (the launcher's,
   the cards' and the ⋯ menu's all do this to each other), and resets the
   trigger before it — a menu's previousElementSibling — of aria-expanded. */
function closeOtherMenus(keep) {
  document.querySelectorAll('.cb-menu:not([hidden])').forEach(m => {
    if (m !== keep) { m.hidden = true; m.previousElementSibling.setAttribute('aria-expanded', 'false'); }
  });
}
function buildDropdown(el, label, items, initial, onChange = () => {}) {
  let value = initial;
  const choices = items => items.map(i => typeof i === 'string' ? { value: i, label: cap(i) } : i);
  let entries = choices(items);
  const text = () => entries.find(i => i.value === value)?.label || value;
  el.innerHTML = `
    <div class="cb-trigger" role="button" tabindex="0" aria-haspopup="listbox" aria-expanded="false" aria-label="${label}">
      <span class="cb-lead">${label}</span><span class="cb-current">${esc(text())}</span><span class="cb-caret"></span>
    </div>
    <ul class="cb-menu" role="listbox" hidden>
    </ul>`;
  const trigger = el.querySelector('.cb-trigger');
  const menu = el.querySelector('.cb-menu');
  const current = el.querySelector('.cb-current');
  let opts = [];
  let active = -1;
  const isOpen = () => !menu.hidden;
  const setActive = i => { active = i; opts.forEach((o, idx) => o.classList.toggle('active', idx === i)); if (opts[i]) opts[i].scrollIntoView({ block: 'nearest' }); };
  const open = () => {
    closeOtherMenus(menu);
    menu.hidden = false; trigger.setAttribute('aria-expanded', 'true');
    setActive(Math.max(0, opts.findIndex(o => o.dataset.value === value)));
  };
  const close = () => { menu.hidden = true; trigger.setAttribute('aria-expanded', 'false'); setActive(-1); };
  const pick = li => {
    value = li.dataset.value; current.textContent = text();
    opts.forEach(o => { const on = o === li; o.classList.toggle('on', on); o.setAttribute('aria-selected', on); });
    close(); trigger.focus();
    onChange(value);
  };
  trigger.addEventListener('click', e => { e.stopPropagation(); isOpen() ? close() : open(); });
  menu.addEventListener('click', e => { const li = e.target.closest('[data-value]'); if (li) pick(li); });
  el.addEventListener('keydown', e => {
    if (e.key === 'Escape') { if (isOpen()) { close(); trigger.focus(); } return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); isOpen() ? setActive(Math.min(opts.length - 1, active + 1)) : open(); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); if (isOpen()) setActive(Math.max(0, active - 1)); return; }
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (!isOpen()) open(); else if (opts[active]) pick(opts[active]); }
  });
  document.addEventListener('click', e => { if (isOpen() && !el.contains(e.target)) close(); });
  let html = '';
  const setItems = (items, fallback, reset = false) => {
    entries = choices(items);
    if (reset || !entries.some(i => i.value === value)) value = fallback ?? entries[0]?.value ?? '';
    current.textContent = text();
    const next = optionsHtml(entries, value);
    // Model discovery calls this on every poll: an unchanged list must not rebuild the rows under the pointer,
    // and a changed one keeps an open menu open, with its highlight and scroll position.
    if (next === html) return;
    const wasOpen = isOpen(), activeValue = opts[active]?.dataset.value, scrollTop = menu.scrollTop;
    menu.innerHTML = html = next;
    opts = [...menu.querySelectorAll('li')];
    const highlighted = opts.findIndex(o => o.dataset.value === activeValue);
    setActive(wasOpen ? (highlighted >= 0 ? highlighted : Math.max(0, opts.findIndex(o => o.dataset.value === value))) : -1);
    menu.scrollTop = scrollTop;
  };
  setItems(items, initial);
  const setLabel = label => { trigger.setAttribute('aria-label', label); el.querySelector('.cb-lead').textContent = label; };
  return { get value() { return value; }, setItems, setLabel };
}
// The chat's session settings use the same dropdown (chat/menu.js).
globalThis.cdashDropdown = { build: buildDropdown, effortLabel };
function latestModels(models) {
  const families = new Map();
  for (const model of models) {
    const match = /^gpt-(\d+(?:\.\d+)*)(?:-(.+))?$/.exec(model.model || '');
    const family = match ? `gpt:${match[2] || ''}` : model.value;
    const previous = families.get(family);
    if (!previous || (match && match[1].localeCompare(previous.version, 'en', { numeric: true }) > 0))
      families.set(family, { version: match?.[1], model });
  }
  return [...families.values()].map(entry => entry.model);
}
let modelChoices = MODELS;
const modelCatalogs = new Map();
const modelDD = buildDropdown($('#model'), 'Model', [...MODELS, TERMINAL], 'sonnet', updateEfforts);
const effortDD = buildDropdown($('#effort'), 'Effort', EFFORTS.map(value => ({ value, label: effortLabel(value) })), 'medium');
let effortModel = modelDD.value;
function updateEfforts() {
  const changed = effortModel !== modelDD.value && (effortModel.startsWith('opencode:') || modelDD.value.startsWith('opencode:'));
  effortModel = modelDD.value;
  const model = modelChoices.find(m => m.value === modelDD.value);
  const isOpenCode = modelDD.value.startsWith('opencode:');
  const variants = model?.variants || [];
  $('#effort').hidden = modelDD.value === TERMINAL.value || (isOpenCode && !variants.length);
  effortDD.setLabel(isOpenCode ? 'Variant' : 'Effort');
  const choices = isOpenCode ? [{ value: '', label: 'Default' }, ...variants.map(value => ({ value, label: value }))]
    : (model?.efforts || EFFORTS).map(value => ({ value, label: effortLabel(value) }));
  effortDD.setItems(choices, isOpenCode ? model?.defaultVariant || '' : model?.defaultEffort || 'medium', changed);
}
let modelsGeneration = -1;
async function refreshModels(g, dir = $('#dir').value.trim()) {
  if (g !== gen || (dir && !dir.startsWith('/'))) return;
  if (modelsGeneration !== g) {
    modelsGeneration = g;
    // A new poll revalidates every catalog but keeps showing the last one: resetting to the bare aliases dropped
    // the versions, the other providers and the selection until discovery answered, or for good when it failed.
    // Fresh entries, so a superseded request can neither write to nor unlock the new one.
    for (const [key, entry] of modelCatalogs) modelCatalogs.set(key, { at: 0, models: entry.models, loading: null });
  }
  const key = dir || '';
  let entry = modelCatalogs.get(key);
  const active = () => g === gen && $('#dir').value.trim() === key;
  const apply = models => {
    if (!active()) return;
    const catalog = new Map(models.map(model => [model.value, model]));
    modelChoices = [
      ...MODELS.map(model => catalog.get(model.value) || model),
      ...latestModels(models.filter(model => model.value.startsWith('codex:'))),
      ...models.filter(model => model.value.startsWith('opencode:')),
    ];
    modelDD.setItems([...modelChoices, TERMINAL], 'sonnet'); updateEfforts();
  };
  if (entry?.loading) return entry.loading;
  if (entry?.at && Date.now() - entry.at < 60_000) { if (entry.models) apply(entry.models); return; }
  // Only OpenCode models belong to a project: Claude versions and Codex carry over while this one loads.
  if (active()) apply(entry?.models || modelChoices.filter(model => !model.value.startsWith('opencode:')));
  if (!entry) {
    if (modelCatalogs.size >= 32) modelCatalogs.delete(modelCatalogs.keys().next().value);
    entry = { at: 0, models: null, loading: null }; modelCatalogs.set(key, entry);
  }
  entry.loading = (async () => {
    try {
      const models = await api(`/api/models${dir ? `?dir=${encodeURIComponent(dir)}` : ''}`);
      if (g !== gen || modelCatalogs.get(key) !== entry) return;
      entry.models = models; entry.at = Date.now(); apply(models);
    } catch (err) {
      if (g === gen && modelCatalogs.get(key) === entry) {
        entry.at = Date.now();
        if (entry.models) apply(entry.models);
        else if (active()) toast(`Model discovery failed: ${err.message}`);
      }
    } finally {
      if (modelCatalogs.get(key) === entry) entry.loading = null;
    }
  })();
  return entry.loading;
}

// navigator.clipboard needs a secure context, which a phone on plain-HTTP LAN
// lacks; execCommand still works there. Last resort: show it for a long-press.
async function copyText(text, label = 'Session ID') {
  try { await navigator.clipboard.writeText(text); toast(`${label} copied`); return; } catch {}
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.append(ta); ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  toast(ok ? `${label} copied` : `${label}: ${text}`);
}

// A copy from inside the terminal comes with no tap, and Safari, Firefox and
// Android WebView refuse the clipboard without one; the toast's button is that tap.
async function termCopy(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied from terminal'); return; } catch {}
  toast('Terminal copied text', { label: 'Copy', run: () => copyText(text, 'Text') });
}

let toastTimer;
function toast(msg, action) {
  const t = $('#toast');
  t.textContent = msg; t.classList.add('show');
  if (action) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = action.label; b.onclick = action.run;
    t.append(b);
  }
  // Re-enter the top layer, above a dialog opened since the last toast. Browsers without popover keep z-index.
  try { t.hidePopover(); } catch {}
  try { t.showPopover(); } catch {}
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), action ? 10000 : 4000); // time to reach the button
}

const invoke = (...a) => {
  const f = window.__TAURI__?.core?.invoke;
  if (!f) throw new Error('Tauri IPC unavailable (withGlobalTauri off?)');
  return f(...a);
};

/* Through the relay, a 401 means the account session ended. One reload lets the relay ask
   for a new sign-in; a 401 straight after that reload says so instead of looping. */
let reloading = false;
const RELOAD_KEY = 'cdash-reload-at';
function sessionLost() {
  if (reloading) return;
  let last = null, kept = true;
  try { last = sessionStorage.getItem(RELOAD_KEY); last = last == null ? null : Number(last); } catch { kept = false; }
  const now = Date.now();
  if (kept && cdashBackoff.reloadFor(401, last, now) === 'reload') {
    try { sessionStorage.setItem(RELOAD_KEY, String(now)); } catch { kept = false; }
  } else kept = false; // refused, or no way to remember it: a reload could loop
  if (kept) { reloading = true; location.reload(); return; }
  toast('The server still refuses after signing in', { label: 'Sign in again', run: () => location.reload() });
}

async function api(path, body, signal) {
  if (pageMode === 'bundled') {
    let res;
    try {
      res = await invoke('api_request', { method: body ? 'POST' : 'GET', path, body });
    } catch (e) {
      // invoke rejects with the command's Err(String), not an Error.
      throw new Error(String(e?.message ?? e));
    }
    // api_request returns { status, body } without throwing on non-2xx;
    // re-raise as an Error to keep api()'s fetch-style contract.
    if (res.status >= 400) {
      const err = new Error(res.body?.error || res.body?.message || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return res.body;
  }
  const opts = body
    ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
    : undefined;
  const res = await fetch(path, { ...opts, signal });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) sessionLost();
    const err = new Error(data.error || res.statusText);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

const fmtUp = s => s >= 86400 ? `${Math.floor(s / 86400)}d ${Math.floor(s % 86400 / 3600)}h` : s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor(s % 3600 / 60)}m` : s >= 60 ? `${Math.floor(s / 60)}m` : `${s}s`;
// Three significant figures at most: 410 MB, 13.4 GB, 612 GB, 3.3 TB.
const fmtKb = k => { const u = k >= 1073741824 ? [1073741824, 'TB'] : k >= 1048576 ? [1048576, 'GB'] : [1024, 'MB']; const v = k / u[0]; return `${v >= 100 || u[1] === 'MB' ? Math.round(v) : +v.toFixed(1)} ${u[1]}`; };
const fmtReset = iso => { const d = new Date(iso); return isNaN(d) ? iso : d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); };
const fmtTs = t => fmtReset(t < 1e12 ? t * 1000 : t); // history.jsonl timestamps may be seconds or ms

function gitBadge(g) {
  if (!g?.branch) return '';
  let s = esc(g.branch);
  if (g.dirty) s += ` ●${g.dirty}`;
  if (g.ahead) s += ` ↑${g.ahead}`;
  if (g.behind) s += ` ↓${g.behind}`;
  return `<span class="branch" title="${esc(g.branch)}">${s}</span>`;
}

// `level` colours the meter when fullness is not the worry (a battery is fine at 100%).
function statTile({ label, value, pct, sub, title, level = pct }) {
  const cls = level == null ? '' : level >= 90 ? 'crit' : level >= 75 ? 'warn' : '';
  const meter = pct == null ? ''
    : `<div class="meter"><div class="meter-fill ${cls}" style="width:${Math.min(100, Math.max(0, pct))}%"></div></div>`;
  const caption = sub ? `<div class="stat-sub">${esc(sub)}</div>` : '';
  const tip = title ? ` title="${esc(title)}"` : '';
  return `<div class="stat"${tip}><div class="stat-top"><span class="stat-label">${label}</span><span class="stat-value">${value}</span></div>${meter}${caption}</div>`;
}

// The bare session UUID, as `/status` shows it, for handing a session to another agent:
// press and hold the title to copy it. A just-launched session has no sid until its transcript appears.
const holdCopy = sid => sid ? ` data-copy="${esc(sid)}" title="Hold to copy the session ID"` : '';

// `remote` false: Remote Control is switched off, so its link and statuses go and the actions fit one row.
function runningCard(r, remote = true) {
  // A Codex bridge from before native terminals has no control but its claude.ai session.
  remote ||= r.provider === 'codex' && !r.nativeTerminal;
  const status = r.working ? 'working' : 'idle';
  // The headline doubles as the header of the chat, terminal and browser overlays.
  const raw = r.displayName || r.dir.split('/').pop();
  const title = esc(raw);
  // "[Claude] storefront · otter": the card names the session and lists the tool with its other facts.
  const [, tool, name] = /^\[([^\]]+)\]\s*(.+)$/.exec(raw) || [, '', raw];
  // A bare family name reads as a name ("Opus"); a model id is shown as it is written.
  const facts = [r.model?.replace(/^[a-z]+$/, w => w[0].toUpperCase() + w.slice(1)), r.effort && effortLabel(r.effort), r.variant && `Variant: ${r.variant}`].filter(Boolean);
  const chipHtml = [tool, ...(facts.length ? facts : [r.external ? 'External' : 'Resumed'])].filter(Boolean)
    .map(x => `<span class="chip">${esc(x)}</span>`).join('');
  const peek = r.lastMessage
    ? `<div class="peek" onclick="this.classList.toggle('open')"><span class="peek-text">${esc(r.lastMessage)}</span></div>` : '';
  // Chat leads where the agent can serve it; Open in Claude stays beside it.
  const chatBtn = r.chat
    ? `<button class="action primary" type="button" data-chat="${esc(r.name)}" data-title="${title}">${ICONS.chat}<span>Chat</span></button>` : '';
  const rc = !remote || r.provider === 'terminal' ? ''
    : r.rcLink
    ? `<a class="${r.chat ? 'action' : 'action primary'}" href="${esc(r.rcLink)}" target="_blank" rel="noopener">${ICONS.external}<span>Open in Claude</span></a>`
    : r.external
      ? '<span class="action pending">No Claude link. Run /remote-control in the original terminal.</span>'
      : r.rcUnavailable
        ? '<span class="action pending">Claude link unavailable. Use Terminal.</span>'
        : `<span class="action pending">${ICONS.spinner}<span>Waiting for link…</span></span>`;
  const kill = r.external ? ''
    : `<button class="action danger" type="button" data-kill="${esc(r.name)}" ${r.name === armedKill ? 'data-arm="1"' : ''} aria-label="Kill session">${r.name === armedKill ? 'Sure?' : ICONS.x}</button>`;
  // The session's real TUI. tmux-owned panes only: an external session lives
  // in another terminal app's PTY, which nothing can attach to.
  const termBtn = r.external ? ''
    : r.provider === 'codex' && !r.nativeTerminal
      ? '<span class="action pending">Terminal available for new or resumed sessions</span>'
      : `<button class="action" type="button" data-term="${esc(r.name)}" data-title="${title}" title="Terminal">${ICONS.terminal}<span>Terminal</span></button>`;
  // The session's Chromium tab, shown only while its configured debugging port answers.
  const browserBtn = r.browser
    ? `<button class="action" type="button" data-browser="${esc(r.name)}" data-title="${title}" title="Browser">${ICONS.globe}<span>Browser</span></button>` : '';
  const rename = r.sid
    ? `<button class="action ghost" type="button" data-rename="${esc(r.sid)}" title="Rename session" aria-label="Rename session">${ICONS.pencil}</button>` : '';
  const rows = [chatBtn + rc, termBtn + browserBtn + (kill && `<span class="action-icons">${kill}</span>`)];
  return `
    <div class="session ${status} ${r.external ? 'external' : ''}">
      <div class="session-head">
        <div class="session-headline">
          <span class="session-title"${holdCopy(r.sid)}>${esc(name)}</span>${rename}
        </div>
        ${r.provider === 'terminal' ? '' : `<span class="status ${r.working ? 'on' : 'off'}"><span class="dot"></span>${r.working ? 'Working' : 'Waiting'}</span>`}
      </div>
      <div class="session-meta">
        ${chipHtml}${gitBadge(r.git)}
        <span class="time">${fmtUp(r.uptimeSec)}</span>
      </div>
      ${peek}
      <div class="actions actions-stack${remote ? '' : ' actions-one'}">${(remote ? rows : [rows.join('')]).filter(Boolean).map(row => `<div class="actions-row">${row}</div>`).join('')}</div>
    </div>`;
}

let lastRes = [];
let listed = false; // a session list has arrived (render sets it; `polled` also counts failures)
let lastRunning = []; // the last poll's running cards, for the chat header's Claude link
let lastStats = null; // the last poll's stats, for the chat's usage sheet
let lastPinned = [];
// A session resumes only with its own provider's models: a Claude transcript and
// a Codex thread cannot stand in for each other. Everything shown is concrete
// (the model and effort the session last ran with); there is no "default" entry.
function pickState(s) {
  const codex = s.modelId?.startsWith('codex');
  const isOpenCode = s.modelId?.startsWith('opencode:') || s.sid?.startsWith('ses_');
  const projectModels = modelCatalogs.get(s.dir || '')?.models || [];
  const base = isOpenCode ? projectModels.filter(m => m.value.startsWith('opencode:'))
    : codex ? latestModels(modelChoices.filter(m => m.value.startsWith('codex:')))
    : modelChoices.filter(m => !m.value.startsWith('codex:') && !m.value.startsWith('opencode:'));
  // The session's own model stays selectable even if the catalog no longer lists it.
  const models = !s.modelId || base.some(m => m.value === s.modelId)
    ? base : [{ value: s.modelId, label: s.model || s.modelId }, ...base];
  const p = picks[s.sid] || {};
  const model = p.model ?? s.modelId ?? models[0]?.value ?? '';
  const current = models.find(m => m.value === model);
  const efforts = current?.efforts || EFFORTS;
  const wanted = p.effort ?? s.effort;
  const effort = efforts.includes(wanted) ? wanted
    : current?.defaultEffort || (efforts.includes('medium') ? 'medium' : efforts[0]);
  const variants = current?.variants || [];
  const variant = p.variant ?? (model !== s.modelId ? '' : s.variant || '');
  return { models, model, efforts, effort, variant, variants, isOpenCode };
}
function resumePayload(s) {
  const { model, effort, variant, isOpenCode } = pickState(s);
  const payload = { sid: s.sid, model };
  if (isOpenCode) {
    if (Object.hasOwn(picks[s.sid] || {}, 'variant') || model !== s.modelId) payload.variant = variant;
  } else payload.effort = effort;
  return payload;
}
const pickDropdown = (s, kind, label, items, value) => `
  <div class="cb-select pick-dd" data-sid="${esc(s.sid)}" data-pick="${kind}">
    <div class="cb-trigger" role="button" tabindex="0" aria-haspopup="listbox" aria-expanded="false" aria-label="${label}">
      <span class="cb-lead">${label}</span><span class="cb-current">${esc(items.find(i => i.value === value)?.label ?? value)}</span><span class="cb-caret"></span>
    </div>
    <ul class="cb-menu" role="listbox" hidden>${optionsHtml(items, value)}</ul>
  </div>`;
function pickHtml(s) {
  const { models, model, efforts, effort, variants, variant, isOpenCode } = pickState(s);
  const options = [{ value: '', label: 'Default' }, ...variants.map(value => ({ value, label: value }))];
  if (variant && !options.some(item => item.value === variant)) options.push({ value: variant, label: variant });
  return `<div class="pick">
      ${pickDropdown(s, 'model', 'Model', models, model)}
      ${isOpenCode ? (variants.length ? pickDropdown(s, 'variant', 'Variant', options, variant) : '')
        : pickDropdown(s, 'effort', 'Effort', efforts.map(value => ({ value, label: effortLabel(value) })), effort)}
    </div>`;
}

function resumableCard(s, pinned = false) {
  const raw = s.displayName || s.dir?.split('/').pop() || '?';
  const [, tool, name] = /^\[([^\]]+)\]\s*(.+)$/.exec(raw) || [, '', raw]; // as on a running card
  const facts = [tool, s.model?.replace(/^[a-z]+$/, w => w[0].toUpperCase() + w.slice(1)), s.model && s.effort && effortLabel(s.effort), s.model && s.variant && `Variant: ${s.variant}`]
    .filter(Boolean).map(x => `<span class="chip">${esc(x)}</span>`).join('') + gitBadge({ branch: s.branch });
  return `
    <div class="session resumable${pinned ? ' pinned' : ''}">
      <div class="session-head">
        <div class="session-headline">
          <span class="session-title"${holdCopy(s.sid)}>${esc(name)}</span>
          <button class="action ghost" type="button" data-rename="${esc(s.sid)}" title="Rename session" aria-label="Rename session">${ICONS.pencil}</button>
        </div>
        <span class="time">${fmtTs(s.ts)}</span>
      </div>
      ${facts ? `<div class="session-meta">${facts}</div>` : ''}
      ${s.matchLine ? `<div class="match-line">↳ "${esc(s.matchLine)}"</div>`
        : s.summary ? `<details class="peek summary" data-summary="${esc(s.sid)}"><summary class="peek-text">${esc(s.summary)}</summary></details>` : `<div class="prompts">↳ ${esc(s.prompts.length ? s.prompts.join(' · ') : 'No conversation preview available')}</div>`}
      ${pickHtml(s)}
      <div class="actions">
        <button class="action" type="button" data-resume="${esc(s.sid)}">${ICONS.refresh}<span>Resume</span></button>
        <button class="action pin" type="button" data-pin="${esc(s.sid)}" aria-pressed="${pinned}" title="${pinned ? 'Unpin' : 'Pin'}">${ICONS.pin}<span>${pinned ? 'Unpin' : 'Pin'}</span></button>
        ${s.sid === armedDelete
          ? `<button class="action danger" type="button" data-purge="${esc(s.sid)}" data-arm="1">Delete forever?</button>`
          : s.sid === armedPurge
          ? `<button class="action danger" type="button" data-purge="${esc(s.sid)}" data-arm="1" aria-label="Sure? Tap again to hide">Sure?</button>`
          : `<button class="action ghost" type="button" data-purge="${esc(s.sid)}" aria-label="Purge from list" data-forever title="Tap to hide, hold to delete forever">${ICONS.trash}</button>`}
      </div>
    </div>`;
}

function renderResumable() {
  const focused = document.activeElement?.closest('details[data-summary]')?.dataset.summary;
  const focusedPin = document.activeElement?.closest('[data-pin]')?.dataset.pin;
  const expanded = new Set([...$('#pinned').querySelectorAll('details[open]'), ...$('#resumable').querySelectorAll('details[open]')].map(el => el.dataset.summary));
  const shownPinned = searching ? lastPinned.filter(s => s.matched) : lastPinned;
  for (const [id, sessions, pinned] of [['#pinned', shownPinned, true], ['#resumable', lastRes, false]]) {
    const container = $(id);
    // Pinned conversations are returned in full; only ordinary history has pages.
    const more = !pinned && sessions.length >= resLimit ? '<button class="action more" type="button" data-more>Show more…</button>' : '';
    container.innerHTML = (sessions.map(s => resumableCard(s, pinned)).join('') || `<div class="empty">${searching ? 'No matches' : `No ${pinned ? 'pinned' : 'resumable'} sessions`}</div>`) + more;
    for (const el of container.querySelectorAll('details[data-summary]')) {
      el.open = expanded.has(el.dataset.summary);
      if (el.dataset.summary === focused) el.querySelector('summary').focus({ preventScroll: true });
    }
  }
  if (focusedPin) document.querySelector(`[data-pin="${CSS.escape(focusedPin)}"]`)?.focus({ preventScroll: true });
}

// Setting the query starts a fresh search from the first page; the answer repaints the lists.
function setQuery(value) {
  value = value.trim();
  if (value === query) return;
  query = value; resLimit = 20;
  poll();
}

function render(d) {
  lastStats = d.stats;
  searching = Boolean(d.query);
  // While searching, Running and Pinned show their matches; the complete lists stay in lastRunning and lastPinned.
  const matches = list => searching ? list.filter(s => s.matched) : list;
  const running = matches(d.running);
  $('#nrun').textContent = running.length;
  $('#npin').textContent = matches(d.pinned || []).length;
  $('#nres').textContent = d.resumable.length + (searching && d.resumable.length >= resLimit ? '+' : '');
  $('#res-scope').hidden = !searching;
  // An agent too old to know q answers with the usual lists.
  $('#search-note').hidden = !query || searching;
  $('#search-note').textContent = "This agent can't search yet. Update it to search.";

  const st = d.stats;
  const hardwareTiles = [
    ...(Number.isFinite(st.cpuPct) ? [{ label: 'CPU', value: `${st.cpuPct}<span class="unit">%</span>`, pct: st.cpuPct }] : []),
    { label: 'RAM', value: `${fmtKb(st.ramUsedKb)}<span class="unit"> / ${fmtKb(st.ramTotalKb)}</span>`, pct: st.ramTotalKb ? Math.round(st.ramUsedKb / st.ramTotalKb * 100) : null },
    ...st.disks.map(x => ({ label: `Disk ${esc(x.mount)}`, value: `${fmtKb(x.freeKb)}<span class="unit"> free</span>`, pct: x.totalKb ? Math.round((x.totalKb - x.freeKb) / x.totalKb * 100) : null })),
    ...(Number.isFinite(st.battery?.pct) && st.battery.pct >= 0 && st.battery.pct <= 100 && typeof st.battery.plugged === 'boolean' ? [{
      label: 'Battery', value: `${st.battery.pct}<span class="unit">%</span>`,
      pct: st.battery.pct,
      level: st.battery.plugged ? 0 : 100 - st.battery.pct, // only a draining battery warns
      sub: st.battery.plugged ? 'Plugged in' : 'Unplugged',
    }] : []),
  ];
  // Absent for API-key users and until the first background refresh lands.
  const usageTiles = [
    ...(st.claudeUsage || []).map(u => ({ ...u, short: `Claude ${u.short}`, long: `Claude: ${u.long}` })),
    ...(st.codexUsage || []),
  ].map(u => ({
    label: esc(u.short),
    value: `${u.pct}<span class="unit">% used</span>`,
    pct: u.pct,
    sub: u.resetsAt ? `Resets ${fmtReset(u.resetsAt)}` : null,
    title: u.long,
  }));
  $('#stats').innerHTML = [hardwareTiles, usageTiles].filter(row => row.length)
    .map(row => `<div class="stats-row">${row.map(statTile).join('')}</div>`).join('');

  paintRemoteControl(d.remoteControl, d.remoteControlBlocked);
  $('#running').innerHTML = running.map(r => runningCard(r, remoteControl)).join('') || `<div class="empty">${searching ? 'No matches' : 'No running sessions. Choose a folder above and press Launch.'}</div>`;
  markChatCards();
  const runningSids = new Set(d.running.map(s => s.sid).filter(Boolean));
  // Remove stale cards even when an unrelated open picker defers the full render.
  for (const button of document.querySelectorAll('#pinned [data-resume], #resumable [data-resume]')) {
    if (!runningSids.has(button.dataset.resume)) continue;
    const card = button.closest('.session'), container = card.parentElement;
    card.remove();
    if (!container.querySelector('.session')) container.innerHTML = `<div class="empty">${searching ? 'No matches' : `No ${container.id === 'pinned' ? 'pinned' : 'resumable'} sessions`}</div>`;
  }
  lastRes = d.resumable;
  lastRunning = d.running;
  retitleOverlays();
  listed = true;
  lastPinned = d.pinned || [];
  // Same rule for the pickers: re-rendering would snap an open menu shut.
  if (!document.activeElement?.closest('.pick-dd') && !$('.pick-dd .cb-menu:not([hidden])')) renderResumable();

  // Search results are a subset of history: folder suggestions come from the usual lists only.
  if (!searching) {
    const dirs = [...new Set([...lastPinned, ...lastRes].map(s => s.dir).filter(Boolean))];
    $('#dirs').innerHTML = dirs.map(x => `<option value="${esc(x)}">`).join('');
  }
}

document.body.addEventListener('click', async e => {
  const t = e.target.closest('[data-term]');
  if (t) { openTerm(t.dataset.term, t.dataset.title); return; }
  const b = e.target.closest('[data-browser]');
  if (b) { openBrowser(b.dataset.browser, b.dataset.title); return; }
  const ch = e.target.closest('[data-chat]');
  if (ch) { openChat(ch.dataset.chat, ch.dataset.title); return; }
  const el = e.target.closest('[data-kill],[data-resume],[data-purge],[data-more],[data-pin],[data-rename]');
  if (!el) return;
  try {
    if (el.dataset.more !== undefined) { resLimit += 20; poll(); }
    else if (el.dataset.kill) {
      if (armedKill === el.dataset.kill) {
        armedKill = null; buzz(20);
        dismiss(el.closest('.session'));
        await api('/api/kill', { name: el.dataset.kill }); poll();
      } else {
        armedKill = el.dataset.kill; el.dataset.arm = '1'; el.textContent = 'Sure?'; buzz();
        setTimeout(() => { if (armedKill === el.dataset.kill) armedKill = null; delete el.dataset.arm; el.innerHTML = ICONS.x; }, 3000);
      }
    } else if (el.dataset.resume) {
      // Says so at once, and keeps saying it until the poll has moved the session to Running.
      const label = el.querySelector('span');
      el.disabled = true; el.ariaBusy = 'true'; label.textContent = 'Resuming…';
      const selection = resumePayload([...lastPinned, ...lastRes].find(s => s.sid === el.dataset.resume) || { sid: el.dataset.resume });
      try { await api('/api/resume', selection); delete picks[el.dataset.resume]; await poll(); }
      finally { el.disabled = false; el.ariaBusy = null; label.textContent = 'Resume'; } // a repainted list has dropped `el`
    } else if (el.dataset.rename) {
      openRename(el.dataset.rename);
    } else if (el.dataset.purge) {
      if (foreverHeld) return; // the press that just armed the delete ends in a click: not the confirming tap
      const sid = el.dataset.purge, forever = armedDelete === sid;
      // A hide outlives restarts (#104), so a tap first asks "Sure?", like Kill.
      if (!forever && armedPurge !== sid) {
        armedPurge = sid; renderResumable(); buzz();
        setTimeout(() => { if (armedPurge === sid) { armedPurge = null; renderResumable(); } }, 3000);
        return;
      }
      armedDelete = armedPurge = null; buzz(20);
      dismiss(el.closest('.session'));
      if (lastPinned.some(s => s.sid === sid)) await api('/api/pin', { sid, pinned: false });
      await api(forever ? '/api/delete' : '/api/purge', { sid }); poll();
    } else if (el.dataset.pin) {
      if (el.dataset.busy) return;
      // Flips at once; the poll then moves the card between Pinned and Resumable.
      const pinned = el.getAttribute('aria-pressed') !== 'true';
      el.setAttribute('aria-pressed', pinned); el.title = el.lastElementChild.textContent = pinned ? 'Unpin' : 'Pin';
      el.dataset.busy = '1';
      try { await api('/api/pin', { sid: el.dataset.pin, pinned }); poll(); }
      finally { delete el.dataset.busy; }
    }
  } catch (err) { toast(err.message); poll(); } // re-arm even when the action failed
});

// Resume-card dropdowns: the launcher's look and keys, but delegated, because
// render() replaces the cards every poll and per-card listeners would pile up.
const ddMenu = dd => dd.querySelector('.cb-menu');
const ddTrigger = dd => dd.querySelector('.cb-trigger');
function ddClose(dd) {
  ddMenu(dd).hidden = true; ddTrigger(dd).setAttribute('aria-expanded', 'false');
  ddMenu(dd).querySelectorAll('.active').forEach(li => li.classList.remove('active'));
}
function ddActive(dd, li) {
  ddMenu(dd).querySelectorAll('.active').forEach(o => o.classList.remove('active'));
  if (li) { li.classList.add('active'); li.scrollIntoView({ block: 'nearest' }); }
}
function ddOpen(dd) {
  const session = lastRes.find(item => item.sid === dd.dataset.sid);
  if (dd.dataset.pick === 'model' && session?.modelId?.startsWith('opencode:') && session.dir) {
    const g = gen;
    refreshModels(g, session.dir).then(() => {
      if (g !== gen || !dd.isConnected || ddMenu(dd).hidden) return;
      const { models, model } = pickState(session);
      ddMenu(dd).innerHTML = optionsHtml(models, model);
      ddActive(dd, ddMenu(dd).querySelector('li.on'));
    });
  }
  closeOtherMenus(ddMenu(dd));
  ddMenu(dd).hidden = false; ddTrigger(dd).setAttribute('aria-expanded', 'true');
  ddActive(dd, ddMenu(dd).querySelector('li.on'));
}
function ddPick(dd, li, refocus) {
  const { sid, pick } = dd.dataset;
  const selected = picks[sid] ||= {};
  if (pick === 'model' && selected.model !== li.dataset.value) delete selected.variant;
  selected[pick] = li.dataset.value;
  renderResumable();
  // Keyboard users keep their place; a mouse click lets the list refresh again.
  if (refocus) document.querySelector(`.pick-dd[data-sid="${CSS.escape(sid)}"][data-pick="${pick}"] .cb-trigger`)?.focus();
}
document.addEventListener('click', e => {
  const dd = e.target.closest('.pick-dd');
  document.querySelectorAll('.pick-dd .cb-menu:not([hidden])').forEach(m => { if (m.parentElement !== dd) ddClose(m.parentElement); });
  if (!dd) return;
  const li = e.target.closest('li[data-value]');
  if (li) ddPick(dd, li, false);
  else if (e.target.closest('.cb-trigger')) ddMenu(dd).hidden ? ddOpen(dd) : ddClose(dd);
});
document.addEventListener('keydown', e => {
  const dd = e.target.closest?.('.pick-dd');
  if (!dd) return;
  const open = !ddMenu(dd).hidden;
  const lis = [...ddMenu(dd).querySelectorAll('li')];
  const at = lis.findIndex(li => li.classList.contains('active'));
  if (e.key === 'Escape') { if (open) { ddClose(dd); ddTrigger(dd).focus(); } }
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!open) ddOpen(dd);
    else ddActive(dd, lis[Math.min(lis.length - 1, Math.max(0, at + (e.key === 'ArrowDown' ? 1 : -1)))]);
  } else if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    if (!open) ddOpen(dd); else if (lis[at]) ddPick(dd, lis[at], true);
  }
});

/* The ⋯ menu: the header's buttons behind one button. closeOtherMenus gives
   it the dropdowns' one-open-at-a-time rule in both directions: opening Model
   or Effort closes it, and it closes them. A row that opens a dialog closes
   it; a switch row leaves it open, so its new state shows. */
const more = $('#more'), moreMenu = $('#more-menu');
const closeMore = () => { moreMenu.hidden = true; more.setAttribute('aria-expanded', 'false'); };
more.onclick = () => {
  if (!moreMenu.hidden) closeMore();
  else { closeOtherMenus(moreMenu); moreMenu.hidden = false; more.setAttribute('aria-expanded', 'true'); }
};
// Focus goes back to ⋯ first, so the dialog's showModal() records it as where to return (the row is hidden by then).
for (const sel of ['#server-switch', '#agent-update', '#remote-toggle']) $(sel).addEventListener('click', () => { closeMore(); more.focus(); });
document.addEventListener('click', e => {
  // composedPath, not target: a row's own handler can replace the icon that was clicked (Theme does), which detaches e.target before this runs.
  const path = e.composedPath();
  if (!moreMenu.hidden && !path.includes(more) && !path.includes(moreMenu)) closeMore();
});
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !moreMenu.hidden) { closeMore(); more.focus(); } });

// The search box waits for a pause in typing; the clear button does not wait.
const searchBox = $('#search'), searchClear = $('#search-clear');
let searchTimer = null;
searchClear.innerHTML = ICONS.x;
searchBox.addEventListener('input', () => {
  searchClear.hidden = !searchBox.value;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => setQuery(searchBox.value), 300);
});
searchClear.addEventListener('click', () => {
  clearTimeout(searchTimer);
  searchBox.value = ''; searchClear.hidden = true;
  setQuery('');
  searchBox.focus();
});

/* ---------- Terminal: the session's real TUI over a WebSocket ----------
   The agent runs `tmux attach` in a PTY and pipes it here. tmux owns the
   history, so xterm keeps no scrollback; PgUp/PgDn scroll inside Claude Code's
   fullscreen renderer instead. */
let term = null; // { name, xterm, fit, ro, ws, ctrl, retry } while the overlay is open

// The webview cannot proxy a WebSocket through invoke, so it dials the agent.
async function wsUrl(q) {
  if (pageMode === 'bundled') return (await invoke('agent_base')).replace(/^http/, 'ws') + q;
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${q}`;
}

function termUrl(name, cols, rows) {
  return wsUrl(`/api/term?name=${encodeURIComponent(name)}&cols=${cols}&rows=${rows}`);
}

// A dial into a network that swallows it can stay unanswered for minutes: closing it hands over to the retry.
const DIAL_WAIT = 15000;
function dial(url) {
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  setTimeout(() => { if (ws.readyState === WebSocket.CONNECTING) ws.close(); }, DIAL_WAIT);
  return ws;
}

/* A terminal or browser socket the network dropped (agent restart and sleep too) dials
   again by itself: at once when the page is shown or the network returns, else on the
   poll's failure ladder, which starts over once data arrives. */
let redialTimer = null; // one is enough: only one of the two overlays is open at a time
function redial() {
  if (document.hidden) return; // the next visibilitychange asks again
  if (term?.retry && !term.ws) termConnect();
  if (browserView?.retry && !browserView.ws) browserConnect();
}
function redialLater(o) {
  o.retry = true;
  o.bk = cdashBackoff.next(o.bk ?? cdashBackoff.initial(), 'fail');
  clearTimeout(redialTimer);
  redialTimer = setTimeout(redial, cdashBackoff.delay(o.bk));
}
document.addEventListener('visibilitychange', redial);
addEventListener('online', redial);

function termStatus(text, reconnect) {
  $('#term-status').textContent = text;
  $('#term-reconnect').hidden = !reconnect;
}

function termSend(data) {
  if (term?.ws?.readyState === WebSocket.OPEN) term.ws.send(new TextEncoder().encode(data));
}

async function termConnect() {
  const t = term;
  t.retry = false;
  termStatus('Connecting…', false);
  let url;
  try { url = await termUrl(t.name, t.xterm.cols, t.xterm.rows); }
  catch (e) { termStatus(String(e?.message ?? e), true); return; }
  if (term !== t) return; // closed while resolving the URL
  const ws = dial(url);
  t.ws = ws;
  let opened = false;
  ws.onopen = () => {
    opened = true;
    t.xterm.reset(); // not before: the last screen stays readable while the connection is down
    termStatus('', false);
    // onResize drops sizes while connecting, and the keyboard that focus()
    // opens usually lands then; send the size the screen has now.
    ws.send(JSON.stringify({ resize: [t.xterm.cols, t.xterm.rows] }));
    ws.send(JSON.stringify({ t: 'focus', on: cdashChat.focusNow() }));
  };
  ws.onmessage = e => { t.bk = null; if (typeof e.data !== 'string') t.xterm.write(new Uint8Array(e.data)); };
  ws.onclose = e => {
    if (term !== t || t.ws !== ws) return; // the UI closed it, or a newer socket replaced it
    // A refused upgrade says nothing but 1006, and polling pauses under an overlay: ask over fetch, which 401s into a reload.
    if (!opened) api('/api/hostinfo').catch(() => {});
    t.ws = null;
    if (e.code === 4000) return termStatus('Session ended', false);
    if (e.code === 4001) return termStatus('Disconnected', true);
    termStatus(e.reason || (opened ? 'Disconnected' : 'Couldn’t connect'), true);
    // The agent's own refusal, which has a reason, is tried again only when the page is next shown.
    if (e.reason) t.retry = true; else redialLater(t);
  };
}

function setCtrl(on) {
  term.ctrl = on;
  const b = $('#term-keys [data-key="ctrl"]');
  b.classList.toggle('on', on);
  b.setAttribute('aria-pressed', String(on));
}

function openTerm(name, title) {
  if (term || browserView) return;
  $('#term-title').textContent = title;
  $('#term').hidden = false;
  const xterm = new Terminal({
    fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--font-mono'),
    fontSize: 13,
    cursorBlink: true,
    scrollback: 0,
    // Dark regardless of the dashboard theme: Claude Code's own colors assume one.
    theme: { background: '#1a1917', foreground: '#f4f2ec' },
  });
  const fit = new FitAddon.FitAddon();
  xterm.loadAddon(fit);
  xterm.open($('#term-screen'));
  // Let native copy/paste events reach xterm; Ctrl+C without a selection still interrupts.
  xterm.attachCustomKeyEventHandler(e => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const key = e.key.toLowerCase();
      if (key === 'v' || (key === 'c' && xterm.hasSelection())) return false;
    }
    return true;
  });
  // Claude Code, Codex and OpenCode copy with OSC 52, which tmux forwards and
  // xterm.js drops without a handler. Write only: a "?" read request gets no
  // answer, so a session never reads this device's clipboard.
  xterm.parser.registerOscHandler(52, data => {
    let text = '';
    try { text = new TextDecoder().decode(Uint8Array.from(atob(data.slice(data.indexOf(';') + 1)), c => c.charCodeAt(0))); } catch {} // "?" or not base64
    if (text) termCopy(text);
    return true;
  });
  // The hidden textarea is what the phone keyboard types into.
  for (const [k, v] of [['autocapitalize', 'off'], ['autocorrect', 'off'], ['autocomplete', 'off'], ['spellcheck', 'false']])
    xterm.textarea.setAttribute(k, v);
  fit.fit();
  term = { name, xterm, fit, ro: null, ws: null, ctrl: false, retry: false };
  setCtrl(false); // the key bar is shared DOM: clear a highlight left by the last session
  xterm.onData(d => {
    if (term.ctrl) { d = cdashKeys.applyCtrl(d); setCtrl(false); }
    termSend(d);
  });
  xterm.onResize(({ cols, rows }) => {
    if (term.ws?.readyState === WebSocket.OPEN) term.ws.send(JSON.stringify({ resize: [cols, rows] }));
  });
  // Rotation and the keyboard opening both resize the container.
  term.ro = new ResizeObserver(() => fit.fit());
  term.ro.observe($('#term-screen'));
  history.pushState({ term: name }, ''); // Android back closes the overlay
  term.unwatch = cdashChat.watchFocus(on => {
    if (term?.ws?.readyState === WebSocket.OPEN) term.ws.send(JSON.stringify({ t: 'focus', on }));
  });
  termConnect();
  xterm.focus();
}

function closeTerm() {
  if (!term) return;
  const t = term;
  term = null;
  t.unwatch?.();
  t.ro.disconnect();
  t.ws?.close();
  // The screen leaves with its last picture: the terminal goes after it is taken.
  leave(() => { t.xterm.dispose(); if (!term) $('#term').hidden = true; });
  poll(); // the poll paused while the overlay was open
}

$('#term-close').innerHTML = ICONS.x;
$('#term-close').addEventListener('click', () => history.back()); // popstate closes it
addEventListener('popstate', closeTerm);
$('#term-reconnect').addEventListener('click', () => { if (term && !term.ws) termConnect(); });
// Act on pointerdown and cancel it, so a tap neither moves focus nor closes
// the phone keyboard; mousedown is cancelled too for browsers that still
// focus on it.
$('#term-keys').addEventListener('mousedown', e => e.preventDefault());
$('#term-keys').addEventListener('pointerdown', e => {
  const b = e.target.closest('[data-key]');
  if (!b || !term) return;
  e.preventDefault();
  buzz(); // a key, like the phone keyboard's
  const k = b.dataset.key;
  if (k === 'ctrl') return setCtrl(!term.ctrl);
  if (term.ctrl) setCtrl(false); // Ctrl applies to the next typed character only
  termSend(cdashKeys.KEYS[k]);
  if (document.activeElement !== term.xterm.textarea) term.xterm.focus();
});

/* ---------- Browser: a session's Chromium tab over a WebSocket ----------
   The agent streams frames of one tab, as JPEG or, where WebCodecs can decode
   it, H.264, and forwards taps, drags, typing and navigation; it never relays
   raw CDP. A frame's metadata arrives as text just before its picture. That
   pair stays pending until the picture has decoded,
   and only a displayed pair enables input, so a tap is always measured against
   the picture the user saw. A numbered frame is answered once it is shown or
   dropped, and the agent sends the next only then: a slow link gets fewer
   frames, never old ones. Tab labels and titles are page-controlled: DOM text,
   never HTML. Nothing typed is kept: no buffering, no replay. */
const BROWSER_SENTINEL = '​'; // keeps an empty-field Backspace observable
const BROWSER_MAX_SCALE = 5;
const BROWSER_TAP_SLOP = 10; // px a finger may travel and still be a tap
const BROWSER_CLOSED = {
  4002: 'Browser not running', 4003: 'Browser closed',
  4004: 'Browser view unsupported', 1011: 'Browser connection failed',
};
let browserView = null; // while the overlay is open: socket, tab, displayed/pending frame, input state
// What the view may stream as, best first: the agent sends the first it can encode.
const BROWSER_CODECS = { av1: 'av01.0.04M.08', h264: 'avc1.42c01f' };
const BROWSER_VIDEO_WAIT = 1000; // ms a unit may take to become a picture before the next codec takes over
// This device's stream choice, cycled from the top bar; it applies the next time the overlay opens.
const CODEC_KEY = 'cdash-codec';
const CODEC_MODES = {
  auto: ['Auto', 'the best this device plays: AV1, then H.264, then JPEG'],
  av1: ['AV1', 'AV1, or JPEG where it cannot play'],
  h264: ['H.264', 'H.264, or JPEG where it cannot play'],
  jpeg: ['JPEG', 'JPEG pictures only'],
};
let codecPick = Object.hasOwn(CODEC_MODES, store.get(CODEC_KEY)) ? store.get(CODEC_KEY) : 'auto';
function paintCodec() {
  const [label, what] = CODEC_MODES[codecPick], b = $('#codec-toggle');
  b.textContent = label;
  b.title = `Browser stream: ${what}. Click to change.`;
  b.setAttribute('aria-label', b.title);
}
$('#codec-toggle').onclick = () => {
  const modes = Object.keys(CODEC_MODES);
  codecPick = modes[(modes.indexOf(codecPick) + 1) % modes.length];
  if (codecPick === 'auto') store.remove(CODEC_KEY); else store.set(CODEC_KEY, codecPick);
  paintCodec();
};
paintCodec();

const browserStatus = (text, reconnect) => {
  $('#browser-status').textContent = text;
  $('#browser-reconnect').hidden = !reconnect;
};

function browserReady() {
  const v = browserView;
  return !!(v && v.ws?.readyState === WebSocket.OPEN && v.active && !v.want && v.shown);
}

function browserSync() {
  const v = browserView, open = v?.ws?.readyState === WebSocket.OPEN;
  $('#browser-input').disabled = !browserReady();
  $('#browser-drag').disabled = !v?.paced; // an older agent cannot hold a button down
  for (const id of ['#browser-back', '#browser-reload']) $(id).disabled = !(open && v.active);
}

function browserResetInput(v) {
  v.composing = false;
  v.dedupe = null;
  $('#browser-input').value = BROWSER_SENTINEL;
}

/* Forget the displayed frame. A tab change or a reconnect starts a new epoch;
   a decode still running belongs to the old one and is dropped when it ends. */
function browserClearFrame(v) {
  v.epoch++;
  v.pending = null;
  if (v.shown?.url) URL.revokeObjectURL(v.shown.url);
  v.shown = null;
  browserEndVideo(v);
  v.scale = 1; v.tx = 0; v.ty = 0; v.multi = false;
  v.pointers.clear();
  v.hold = null; // the agent lets go itself when a view ends
  v.queue = {};
  const img = $('#browser-screen');
  img.removeAttribute('src');
  img.style.transform = '';
  $('#browser-video').style.transform = '';
  browserPicture(false);
  browserResetInput(v);
  browserSync();
}

// Never buffered: input and navigation go out now or not at all.
function browserSend(msg, needFrame = true) {
  const v = browserView;
  if (!v || v.ws?.readyState !== WebSocket.OPEN) return;
  if (needFrame && !browserReady()) return;
  v.ws.send(JSON.stringify(msg));
}

/* Scrolls and held-button moves go out once per painted frame, merged, so a
   fast finger never sends more than the screen can show. */
function browserQueue(v, kind, val) {
  v.queue[kind] = kind === 'scroll' ? cdashBrowser.mergeScroll(v.queue.scroll, val) : val;
  v.raf ||= requestAnimationFrame(() => {
    v.raf = 0;
    const q = v.queue;
    v.queue = {};
    if (browserView !== v) return;
    if (q.scroll) browserSend({ scroll: q.scroll });
    if (q.move) browserSend({ move: q.move });
  });
}

/* Answer a numbered frame, shown or dropped: the agent sends no other until
   then. A hidden page keeps the answer back, so nothing streams to a screen
   nobody sees; it goes out when the page is visible again. */
function browserAck(v, ws, seq) {
  if (seq == null || v.ws !== ws) return; // an older agent numbers nothing
  if (document.hidden) { v.owed = seq; return; }
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ ack: seq }));
}

function browserShow(v, ws, meta, buf) {
  const frame = { epoch: v.epoch, seq: ++v.seq, meta, url: URL.createObjectURL(new Blob([buf], { type: 'image/jpeg' })) };
  const probe = new Image();
  probe.src = frame.url;
  probe.decode().then(() => {
    const stale = browserView !== v || v.ws !== ws || v.epoch !== frame.epoch || (v.shown && v.shown.seq > frame.seq);
    if (stale) { URL.revokeObjectURL(frame.url); return; }
    $('#browser-screen').src = frame.url;
    browserPicture(false, 'JPEG');
    if (v.shown?.url) URL.revokeObjectURL(v.shown.url);
    v.shown = frame;
    browserSync();
  }, () => URL.revokeObjectURL(frame.url)).finally(() => browserAck(v, ws, meta.seq));
}

/* H.264: one decoder per stream, drawing onto a canvas in the image's place.
   The agent starts every stream with a key frame and never drops a coded one.
   Units decode in order, so each picture's metadata is the oldest waiting. */
const browserScreen = () => $(browserView?.shown && !browserView.shown.url ? '#browser-video' : '#browser-screen');

// The codec label tracks what is on screen, so it also shows a fallback.
function browserPicture(video, codec = '') {
  $('#browser-video').hidden = !video;
  $('#browser-screen').hidden = video;
  const label = $('#browser-codec');
  if (label.textContent !== codec) label.textContent = codec;
}

// The codecs this browser decodes, less those that already failed in this overlay.
async function browserCanVideo(failed) {
  if (typeof VideoDecoder === 'undefined') return [];
  const ok = await Promise.all(Object.entries(BROWSER_CODECS).map(async ([name, codec]) => {
    try { return !failed.includes(name) && !!(await VideoDecoder.isConfigSupported({ codec, optimizeForLatency: true })).supported; }
    catch { return false; }
  }));
  return Object.keys(BROWSER_CODECS).filter((_, i) => ok[i]);
}

function browserVideo(v, ws, meta, buf) {
  let d = v.decoder;
  if (!d) {
    if (!meta.key) return browserAck(v, ws, meta.seq); // a stream never starts mid-way
    d = { ws, metas: [], timer: 0, codec: null };
    d.dec = new VideoDecoder({ output: f => browserDrawn(v, d, f), error: () => browserNoVideo(v, d) });
    v.decoder = d;
  }
  if (meta.key && meta.codec !== d.codec) { d.codec = meta.codec; d.dec.configure({ codec: meta.codec, optimizeForLatency: true }); }
  d.metas.push(meta);
  d.timer ||= setTimeout(() => browserNoVideo(v, d), BROWSER_VIDEO_WAIT);
  try { d.dec.decode(new EncodedVideoChunk({ type: meta.key ? 'key' : 'delta', timestamp: meta.seq ?? 0, data: buf })); }
  catch { browserNoVideo(v, d); }
}

function browserDrawn(v, d, picture) {
  const meta = d.metas.shift();
  if (v.decoder !== d || !meta) { picture.close(); return; }
  clearTimeout(d.timer);
  d.timer = d.metas.length ? setTimeout(() => browserNoVideo(v, d), BROWSER_VIDEO_WAIT) : 0;
  // While a tab switch is pending, the old tab's pictures decode but stay unseen.
  if (!v.want) {
    const c = $('#browser-video');
    if (c.width !== picture.displayWidth) c.width = picture.displayWidth;
    if (c.height !== picture.displayHeight) c.height = picture.displayHeight;
    c.getContext('2d').drawImage(picture, 0, 0);
    if (v.shown?.url) URL.revokeObjectURL(v.shown.url);
    v.shown = { epoch: v.epoch, seq: ++v.seq, meta };
    browserPicture(true, d.codec.startsWith('av01') ? 'AV1' : 'H.264');
    browserSync();
  }
  picture.close();
  browserAck(v, d.ws, meta.seq);
}

// Units still decoding are dropped, but the agent waits for the newest one's answer.
function browserEndVideo(v) {
  const d = v.decoder;
  if (!d) return;
  v.decoder = null;
  clearTimeout(d.timer);
  if (d.dec.state !== 'closed') d.dec.close();
  browserAck(v, d.ws, d.metas.at(-1)?.seq);
}

// A decoder that fails or holds pictures back: the next codec, or JPEG, for the rest of this overlay.
function browserNoVideo(v, d) {
  if (browserView !== v || v.decoder !== d) return;
  v.noVideo.push(d.codec?.startsWith('av01') ? 'av1' : 'h264');
  const ws = v.ws;
  v.ws = null; // its close is ours, not a dropped connection
  ws?.close();
  browserConnect();
}

function browserDrag(v, on) {
  v.drag = on;
  $('#browser-drag').classList.toggle('on', on);
  $('#browser-drag').setAttribute('aria-pressed', String(on));
}

/* One tab per page: the page's own title on top, the site under it. Only the
   site comes from the browser's address, so it is the line to check before
   typing a password. Built as DOM text, never HTML. Returns the selected tab. */
function browserTabStrip(tabs, active) {
  const strip = $('#browser-tabs');
  const left = strip.scrollLeft; // an update must not yank the strip back
  const focused = document.activeElement?.dataset.tab;
  strip.textContent = '';
  let selected = null;
  for (const t of tabs) {
    const site = typeof t.origin === 'string' ? t.origin.replace(/^https:\/\//, '') : 'Browser page';
    const title = document.createElement('span');
    const where = document.createElement('span');
    title.className = 'tab-title';
    title.textContent = t.title || site;
    where.className = 'tab-site';
    where.textContent = site;
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.tab = String(t.id);
    b.title = `${t.title || ''}\n${site}`.trim(); // long-press or hover shows it whole
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(t.id === active));
    b.append(title, where);
    strip.appendChild(b);
    if (t.id === focused) b.focus({ preventScroll: true });
    if (t.id === active) selected = b;
  }
  strip.scrollLeft = left;
  return selected;
}

const BROWSER_PICK = ['Tab closed. Pick a tab.', 'No tabs open yet. Pick one when it appears.'];

function browserTabs(v, tabs, active) {
  const selected = browserTabStrip(tabs, active);
  const ids = tabs.map(t => String(t.id));
  if (v.want && (active === v.want || !ids.includes(v.want))) v.want = null; // done, or the tab is gone
  if (active !== v.active) {
    v.active = active;
    v.hadTab ||= active !== null;
    browserClearFrame(v);
    selected?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }
  const status = $('#browser-status');
  if (active === null) status.textContent = BROWSER_PICK[v.hadTab ? 0 : 1];
  else if (BROWSER_PICK.includes(status.textContent)) status.textContent = '';
  browserSync();
}

function browserOnMessage(v, ws, data) {
  if (browserView !== v || v.ws !== ws) return;
  v.bk = null;
  if (typeof data === 'string') {
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (m?.frame) {
      v.pending = m.frame; // the agent sends only positive, finite sizes
      if (v.paced !== (m.frame.seq != null)) { v.paced = !v.paced; browserSync(); }
    } else if (Array.isArray(m?.tabs)) browserTabs(v, m.tabs, m.active ?? null);
    return;
  }
  // A JPEG pairs with the metadata sent just before it. While a tab switch is
  // pending, frames still on the wire belong to the old tab.
  const meta = v.pending;
  v.pending = null;
  if (meta?.codec) browserVideo(v, ws, meta, data); // every unit decodes: later ones build on it
  else if (meta && !v.want) browserShow(v, ws, meta, data);
  else browserAck(v, ws, meta?.seq);
}

async function browserConnect() {
  const v = browserView;
  v.retry = false;
  v.active = null;
  v.want = null;
  v.paced = false;
  v.owed = null;
  browserClearFrame(v);
  browserTabStrip([], null);
  browserStatus('Connecting…', false);
  let url;
  // ack=1: this client answers each frame, and the agent may wait for that from the first one.
  // video=av1,h264: an agent that can encode one of these sends the first it can; any other sends JPEG.
  // A codec picked in the top bar narrows the list to that one; JPEG empties it.
  const video = (await browserCanVideo(v.noVideo)).filter(c => codecPick === 'auto' || c === codecPick).join(',');
  try { url = await wsUrl(`/api/browser?name=${encodeURIComponent(v.name)}&ack=1${video ? `&video=${video}` : ''}`); }
  catch (e) { browserStatus(String(e?.message ?? e), true); return; }
  if (browserView !== v) return; // closed while resolving the URL
  const ws = dial(url);
  v.ws = ws;
  let opened = false;
  ws.onopen = () => { opened = true; browserStatus('', false); browserSync(); };
  ws.onmessage = e => browserOnMessage(v, ws, e.data);
  ws.onclose = e => {
    if (browserView !== v || v.ws !== ws) return; // the UI closed it, or a newer socket replaced it
    if (!opened) api('/api/hostinfo').catch(() => {}); // as for the terminal
    v.ws = null;
    v.active = null;
    v.want = null;
    browserClearFrame(v);
    // Fixed texts only: the server's own words are never shown.
    const known = BROWSER_CLOSED[e.code];
    if (known) return browserStatus(known, e.code !== 4004);
    browserStatus(opened ? 'Disconnected' : 'Couldn’t connect', true);
    redialLater(v);
  };
}

function openBrowser(name, title) {
  if (browserView || term) return; // one overlay at a time; each covers the cards
  browserView = {
    name, opener: document.activeElement, ws: null, retry: false, active: null, want: null,
    epoch: 0, seq: 0, pending: null, shown: null, composing: false, dedupe: null, enterSeen: false,
    scale: 1, tx: 0, ty: 0, pointers: new Map(), multi: false,
    paced: false, owed: null, hold: null, queue: {}, raf: 0, decoder: null, noVideo: [],
  };
  browserDrag(browserView, false);
  $('#browser-title').textContent = `Browser · ${title}`;
  $('#browser').hidden = false;
  history.pushState({ browser: name }, ''); // Android back closes the overlay
  browserConnect();
}

function closeBrowser() {
  const v = browserView;
  if (!v) return;
  browserView = null;
  v.ws?.close();
  leave(() => {
    browserClearFrame(v); // with no view, every control turns off
    if (browserView) return; // opened again before the last picture was taken
    $('#browser-input').value = '';
    $('#browser-tabs').textContent = '';
    $('#browser').hidden = true;
    v.opener?.focus?.();
  });
  poll(); // the poll paused while the overlay was open
}

/* ---- Picture gestures: tap, scroll, pinch, pan, drag ----
   Coordinates come from the transformed image's own rect, so stage padding,
   pan offsets and letterboxing never count, and a touch outside the picture is
   dropped. A drag may leave the picture (`outside`): the agent clamps it. */
function browserPoint(clientX, clientY, outside = false) {
  if (!browserReady()) return null;
  const r = browserScreen().getBoundingClientRect();
  if (!(r.width > 0 && r.height > 0)) return null;
  const x = clientX - r.left, y = clientY - r.top;
  if (!outside && (x < 0 || y < 0 || x > r.width || y > r.height)) return null;
  return cdashBrowser.toPage(x, y, { w: r.width, h: r.height }, browserView.shown.meta);
}

function browserTransform(v) {
  const img = browserScreen(), stage = $('#browser-stage');
  v.tx = Math.min(0, Math.max(v.tx, stage.clientWidth - img.offsetWidth * v.scale));
  v.ty = Math.min(0, Math.max(v.ty, stage.clientHeight - img.offsetHeight * v.scale));
  img.style.transform = `translate(${v.tx}px, ${v.ty}px) scale(${v.scale})`;
}

$('#browser-stage').addEventListener('mousedown', e => e.preventDefault());
$('#browser-stage').addEventListener('wheel', e => {
  e.preventDefault();
  const pt = browserPoint(e.clientX, e.clientY);
  if (!pt) return;
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? e.currentTarget.clientHeight : 1;
  const scale = browserView.shown.meta.deviceWidth / browserScreen().getBoundingClientRect().width;
  browserQueue(browserView, 'scroll', [pt[0], pt[1], e.deltaX * unit * scale, e.deltaY * unit * scale]);
}, { passive: false });
$('#browser-stage').addEventListener('pointerdown', e => {
  const v = browserView;
  if (!v) return;
  e.preventDefault();
  if (v.hold) return; // while the button is held, another finger does nothing
  $('#browser-stage').setPointerCapture?.(e.pointerId);
  // A mouse holds its left button for real; a finger does while Drag is on.
  // Otherwise a finger taps, scrolls and pinches, as with an older agent.
  const holds = v.paced && !v.pointers.size && (e.pointerType === 'mouse' ? e.button === 0 : v.drag);
  const at = holds && browserPoint(e.clientX, e.clientY);
  if (at) { v.hold = { id: e.pointerId, pt: at }; browserSend({ press: at }); return; }
  v.pointers.set(e.pointerId, { x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, moved: false });
  if (v.pointers.size === 2) {
    const [a, b] = [...v.pointers.values()];
    v.pinch = { d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, s0: v.scale };
    v.multi = true;
  }
});
$('#browser-stage').addEventListener('pointermove', e => {
  const v = browserView;
  if (v?.hold?.id === e.pointerId) {
    const pt = browserPoint(e.clientX, e.clientY, true);
    if (pt) { v.hold.pt = pt; browserQueue(v, 'move', pt); }
    return;
  }
  const p = v?.pointers.get(e.pointerId);
  if (!p) return;
  const dx = e.clientX - p.x, dy = e.clientY - p.y;
  p.x = e.clientX; p.y = e.clientY;
  if (Math.hypot(p.x - p.x0, p.y - p.y0) > BROWSER_TAP_SLOP) p.moved = true;
  if (v.pointers.size === 2 && v.pinch) {
    const [a, b] = [...v.pointers.values()];
    const s = Math.min(BROWSER_MAX_SCALE, Math.max(1, v.pinch.s0 * Math.hypot(a.x - b.x, a.y - b.y) / v.pinch.d0));
    const st = $('#browser-stage').getBoundingClientRect();
    const mx = (a.x + b.x) / 2 - st.left, my = (a.y + b.y) / 2 - st.top;
    v.tx = mx - (mx - v.tx) * s / v.scale;
    v.ty = my - (my - v.ty) * s / v.scale;
    v.scale = s;
    browserTransform(v);
  } else if (v.pointers.size === 1 && p.moved) {
    if (v.scale > 1) { v.tx += dx; v.ty += dy; browserTransform(v); return; }
    // At fit width a drag scrolls the page: dragging up scrolls down.
    const pt = browserPoint(p.x, p.y);
    if (!pt) return;
    const k = v.shown.meta.deviceWidth / browserScreen().getBoundingClientRect().width;
    browserQueue(v, 'scroll', [pt[0], pt[1], -dx * k, -dy * k]);
  }
});
for (const type of ['pointerup', 'pointercancel']) {
  $('#browser-stage').addEventListener(type, e => {
    const v = browserView;
    if (v?.hold?.id === e.pointerId) {
      // A cancel carries no point worth trusting: let go where the pointer last was.
      const pt = (type === 'pointerup' && browserPoint(e.clientX, e.clientY, true)) || v.hold.pt;
      v.hold = null;
      delete v.queue.move; // the release carries the last point
      browserSend({ release: pt }, false);
      if (e.pointerType === 'mouse') $('#browser-input').focus({ preventScroll: true });
      return;
    }
    const p = v?.pointers.get(e.pointerId);
    if (!p) return;
    v.pointers.delete(e.pointerId);
    if (type === 'pointerup' && !p.moved && !v.multi) {
      const pt = browserPoint(e.clientX, e.clientY);
      if (pt) {
        browserSend({ tap: pt });
        if (e.pointerType === 'mouse' && e.button === 0) $('#browser-input').focus({ preventScroll: true });
      }
    }
    if (!v.pointers.size) { v.multi = false; v.pinch = null; }
  });
}

/* ---- Typing: a concealed password-type field the phone keyboard fills ---- */
$('#browser-input').addEventListener('compositionstart', () => {
  if (browserView) browserView.composing = true;
});
$('#browser-input').addEventListener('compositionend', e => {
  const v = browserView;
  if (!v) return;
  v.composing = false;
  $('#browser-input').value = BROWSER_SENTINEL;
  const text = e.data || ''; // empty when the composition was canceled
  if (!text) return;
  browserSend({ text });
  // Some browsers also fire a trailing input event for the same commit.
  v.dedupe = text;
  setTimeout(() => { if (browserView === v) v.dedupe = null; }, 0);
});
$('#browser-input').addEventListener('input', e => {
  const v = browserView;
  if (!v) return;
  // Partial composition is neither sent nor reset, or the IME loses its text.
  if (v.composing || e.isComposing || e.inputType === 'insertCompositionText') return;
  const field = $('#browser-input');
  const duplicate = (v.dedupe !== null && e.data === v.dedupe) || (v.enterSeen && e.inputType === 'insertLineBreak');
  v.dedupe = null;
  const out = duplicate ? [] : cdashBrowser.fromInput(e.inputType, e.data);
  field.value = BROWSER_SENTINEL;
  for (const m of out) browserSend(m);
});
$('#browser-input').addEventListener('keydown', e => {
  const v = browserView;
  if (!v || e.key !== 'Enter' || v.composing || e.isComposing || e.keyCode === 229) return;
  e.preventDefault(); // a single-line field's own Enter would submit nothing useful
  v.enterSeen = true;
  setTimeout(() => { if (browserView === v) v.enterSeen = false; }, 0);
  browserSend({ key: 'Enter' });
});

/* ---- Bar buttons, tab picker, reconnect ---- */
$('#browser-close').innerHTML = ICONS.x;
$('#browser-back').innerHTML = ICONS.back;
$('#browser-reload').innerHTML = ICONS.refresh;
$('#browser-close').addEventListener('click', () => history.back()); // popstate closes it
addEventListener('popstate', closeBrowser);
$('#browser-back').addEventListener('click', () => browserSend({ nav: 'back' }, false));
$('#browser-reload').addEventListener('click', () => browserSend({ nav: 'reload' }, false));
$('#browser-reconnect').addEventListener('click', () => { if (browserView && !browserView.ws) browserConnect(); });
$('#browser-tabs').addEventListener('click', e => {
  const v = browserView, id = e.target.closest('[data-tab]')?.dataset.tab;
  if (!v || !id || id === v.active || v.ws?.readyState !== WebSocket.OPEN) return;
  v.want = id; // input and frames stay off until the agent confirms the switch
  browserSend({ tab: id }, false);
  browserSync();
});
// Keep the typing field focused on pointer use while allowing keyboard clicks.
$('#browser-keys').addEventListener('mousedown', e => e.preventDefault());
$('#browser-keys').addEventListener('click', e => {
  const b = e.target.closest('[data-bkey]');
  if (!b || !browserView) return;
  buzz();
  const k = b.dataset.bkey;
  if (k === 'kbd') { if (browserReady()) $('#browser-input').focus(); return; }
  if (k === 'drag') return browserDrag(browserView, !browserView.drag);
  const key = cdashBrowser.KEYBAR[k];
  if (key) browserSend({ key });
});
document.addEventListener('visibilitychange', () => {
  const v = browserView;
  if (!v || document.hidden) return;
  // The frame that came while hidden was never answered: answering it restarts the stream.
  if (v.owed != null && v.ws) { const seq = v.owed; v.owed = null; browserAck(v, v.ws, seq); }
});

/* ---------- Chat: the session's conversation, through the agent only ----------
   Full screen on narrow windows, beside the dashboard's narrow column on wide
   ones. Polling goes on under both. */
// Wide chat starts under the header (style.css), whose height varies.
new ResizeObserver(() => document.body.style.setProperty('--topbar-h', $('.topbar').offsetHeight + 'px'))
  .observe($('.topbar'), { box: 'border-box' }); // the header's padding changes when chat opens
let chatOpenName = null; // the session whose chat overlay is open; its running card is highlighted

// render() repaints the grid on every poll, so the highlight rides along there;
// opening and closing apply it immediately.
// A rename lands on the next poll; overlays already open take the new headline too.
function retitleOverlays() {
  const title = name => { const r = lastRunning.find(r => r.name === name); return r && (r.displayName || r.dir.split('/').pop()); };
  const chat = chatOpenName && title(chatOpenName);
  if (chat) cdashChat.retitle(chat);
  const t = term && title(term.name);
  if (t) $('#term-title').textContent = t;
  const b = browserView && title(browserView.name);
  if (b) $('#browser-title').textContent = `Browser · ${b}`;
}

function markChatCards() {
  for (const b of document.querySelectorAll('#running [data-chat]'))
    b.closest('.session')?.classList?.toggle('chat-active', b.dataset.chat === chatOpenName);
}

function openChat(name, title) {
  chatOpenName = name;
  const already = cdashChat.isOpen();
  cdashChat.open({
    name, title, wsUrl, toast,
    rcLink: remoteControl && lastRunning.find(r => r.name === name)?.rcLink || null,
    openTerm: (n, t) => openTerm(n, t),
    store,
    copy: text => copyText(text, 'Text'),
    api,
    limits: () => ({ claude: lastStats?.claudeUsage || [], codex: lastStats?.codexUsage || [] }),
  });
  document.body.classList.add('chat-open');
  // Switching cards replaces the entry, so back always leaves chat in one step.
  history[already ? 'replaceState' : 'pushState']({ chat: name }, '');
  // Opening the chat answers the notification: clear it, ignoring failures.
  if (pageMode !== 'web') { try { invoke('notify_clear', { name }).catch(() => {}); } catch {} }
  else if ('serviceWorker' in navigator) navigator.serviceWorker.ready
    .then(r => r.getNotifications({ tag: name })).then(ns => ns.forEach(n => n.close())).catch(() => {});
  markChatCards();
}

function closeChat() {
  if (!cdashChat.isOpen()) return;
  chatOpenName = null;
  leave(() => {
    if (chatOpenName) return; // another session's chat replaced this one meanwhile
    cdashChat.close();
    document.body.classList.remove('chat-open');
    markChatCards();
  });
  poll(); // an older agent does not tell of what the chat changed
}

$('#chat-close').innerHTML = ICONS.x;
$('#chat-close').addEventListener('click', () => history.back()); // popstate closes it
addEventListener('popstate', () => { if (!history.state?.chat) closeChat(); });

/* Remote access: the dialog lives in remote.js and talks through api(). In the app a computer's page reaches it through the Servers button. */
cdashRemote.api = api;
$('#remote-toggle').innerHTML = ICONS.link;
$('#remote-toggle').hidden = pageMode !== 'web';
$('#remote-toggle').onclick = () => cdashRemote.open();
$('#remote-close').innerHTML = ICONS.x;
$('#remote-close').onclick = () => $('#remote').close();
$('#server-switch').innerHTML = ICONS.servers;
$('#servers-close').innerHTML = ICONS.x;
$('#servers-close').onclick = () => cdashServers.close();
// Escape would leave an empty page when this device has no dashboard to show.
$('#servers').addEventListener('cancel', e => { e.preventDefault(); cdashServers.close(); });
Object.assign(cdashServers, { invoke, api, poll: () => poll(), icon: name => Object.assign(document.createElement('template'), { innerHTML: ICONS[name] }).content.firstElementChild });
cdashServers.start(pageMode);

/* Remote Control switch: one setting on the agent, so every device shows the same state after its next poll. */
let remoteControl = true;
// Claude Code does the registering, so without it the switch is off and cannot be turned on.
const RC_BLOCKED = {
  missing: 'Remote Control is off: Claude Code isn’t installed on the host. Codex and OpenCode work without it.',
  'signed-out': 'Remote Control is off: Claude Code isn’t signed in on the host. Run “claude auth login” there.',
};
let rcBlocked = '';
function paintRemoteControl(on, blocked) {
  const btn = $('#rc-toggle');
  btn.hidden = typeof on !== 'boolean'; // an agent from before the switch
  remoteControl = on !== false;
  btn.innerHTML = remoteControl ? ICONS.cloud : ICONS.cloudOff;
  btn.setAttribute('aria-checked', String(remoteControl));
  rcBlocked = RC_BLOCKED[blocked] || '';
  btn.setAttribute('aria-disabled', String(!!rcBlocked));
  btn.title = rcBlocked || (remoteControl
    ? 'Remote Control is on: sessions are registered with claude.ai and can be opened in Claude. Click to turn it off.'
    : 'Remote Control is off: new and resumed sessions are not registered with claude.ai. Click to turn it on.');
}
$('#rc-toggle').onclick = async () => {
  if (rcBlocked) return toast(rcBlocked); // a phone has no tooltip
  const on = !remoteControl;
  try {
    await api('/api/settings', { remoteControl: on });
    toast(on ? 'Remote Control on for new and resumed sessions' : 'Remote Control off. Running sessions stay registered until restarted.');
    poll();
  } catch (e) { toast(String(e?.message ?? e)); }
};

/* ---------- Notifications: the switch, the subscription, taps ---------- */
function notifyBlocked({ tauri, secure, push, permission }) {
  if (tauri) return '';
  if (!secure) return 'needs HTTPS or 127.0.0.1';
  if (!push) return 'this browser cannot receive push notifications';
  if (permission === 'denied') return 'notifications are blocked for this site';
  return '';
}
function chatFromQuery(search) {
  const q = new URLSearchParams(search), s = q.get('chat');
  return s ? { s, p: q.get('title') || s } : null;
}
function b64urlBytes(s) {
  return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
}
// Keeps the browser's subscription on the agent's key and registered; false when there is none.
async function syncPush(pm, key, post) {
  let sub = await pm.getSubscription();
  if (!sub) return false;
  const want = b64urlBytes(key), have = new Uint8Array(sub.options.applicationServerKey || 0);
  if (have.length !== want.length || have.some((b, i) => b !== want[i])) {
    await sub.unsubscribe();
    sub = await pm.subscribe({ userVisibleOnly: true, applicationServerKey: want });
  }
  await post(sub.toJSON());
  return true;
}
// A tap before the first session list is held; after it, the list says whether the session still runs.
let pendingOpen = null;
function noteOpen(s, p) {
  if (!listed) { pendingOpen = [s, p]; return; }
  if (lastRunning.some(r => r.name === s && r.chat)) openChat(s, lastRunning.find(r => r.name === s)?.displayName || p || s);
  else toast('That session has ended');
}
function flushOpen() {
  const o = pendingOpen;
  if (o && listed) { pendingOpen = null; noteOpen(...o); }
}
/* notify wiring */
window.cdashOpenChat = noteOpen;
{
  const btn = $('#notify-toggle'), KEY = 'cdash-notify';
  const paint = on => {
    btn.innerHTML = on ? ICONS.bell : ICONS.bellOff;
    btn.setAttribute('aria-checked', String(on));
  };
  const blocked = () => notifyBlocked({ tauri: pageMode !== 'web', secure: window.isSecureContext,
    push: 'PushManager' in window && 'serviceWorker' in navigator, permission: globalThis.Notification?.permission });
  const why = blocked();
  paint(false);
  if (why) { btn.disabled = true; btn.title = why; }
  else {
    btn.title = 'Notifications on this device';
    const reg = () => navigator.serviceWorker.ready;
    const post = sub => api('/api/push/subscribe', sub);
    if (pageMode !== 'web') {
      const set = async on => { await invoke('notify_set', { on }); paint(on); };
      btn.addEventListener('click', () => set(btn.getAttribute('aria-checked') !== 'true').catch(e => toast(String(e?.message ?? e))));
      // The app keeps the switch for every server's page; until it has one, this page's own from before.
      invoke('notify_get').then(on => { if (on ?? store.get(KEY) === '1') { paint(true); set(true).catch(() => {}); } }).catch(() => {});
      try { invoke('notify_take_open').then(o => { if (o) noteOpen(o.s, o.p); }).catch(() => {}); } catch {}
    } else {
      const toggle = async () => {
        const pm = (await reg()).pushManager, sub = await pm.getSubscription();
        if (sub) {
          await sub.unsubscribe();
          await api('/api/push/unsubscribe', { endpoint: sub.endpoint });
          return paint(false);
        }
        if (await Notification.requestPermission() !== 'granted') return toast('Notifications were not allowed');
        const { key } = await api('/api/push/key');
        await post((await pm.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlBytes(key) })).toJSON());
        paint(true);
      };
      btn.addEventListener('click', () => toggle().catch(e => toast(String(e?.message ?? e))));
      reg().then(async r => paint(await syncPush(r.pushManager, (await api('/api/push/key')).key, post))).catch(() => {});
      navigator.serviceWorker.addEventListener('message', e => { if (e.data?.t === 'open-chat') noteOpen(e.data.s, e.data.p); });
    }
  }
  const tapped = chatFromQuery(location.search);
  if (tapped) { history.replaceState(null, '', location.pathname); noteOpen(tapped.s, tapped.p); }
}

let modelDirTimer;
$('#dir').addEventListener('input', () => {
  clearTimeout(modelDirTimer);
  modelDirTimer = setTimeout(() => refreshModels(gen), 250);
});

// Launch: submitting the command bar (button or Enter in the directory field).
$('#launcher').addEventListener('submit', async e => {
  e.preventDefault();
  const btn = $('#launch');
  const dir = $('#dir').value.trim();
  if (!dir) { toast('Enter a project directory first'); $('#dir').focus(); return; }
  const model = modelDD.value;
  const selection = model.startsWith('opencode:') ? { model, variant: effortDD.value } : { model, effort: effortDD.value };
  btn.disabled = true; btn.innerHTML = `${ICONS.play}<span>Launching…</span>`;
  try { await api('/api/launch', { dir, ...selection }); $('#dir').value = ''; poll(); }
  catch (err) { toast(err.message); poll(); } // re-arm even when the launch failed
  finally { btn.disabled = false; btn.innerHTML = `${ICONS.play}<span>Launch</span>`; }
});

/* ---------- Rename dialog ----------
   window.prompt is unreliable in the Android webview, hence a <dialog>. */
// Which name store a rename writes. History rows mark their tool like pickState does.
function renameTarget(sid) {
  const live = lastRunning.find(r => r.sid === sid);
  if (live) return { sid, tool: live.provider || 'claude', dir: live.dir, name: live.displayName || '' };
  const s = [...lastPinned, ...lastRes].find(r => r.sid === sid) || {};
  const tool = s.modelId?.startsWith('opencode:') || sid.startsWith('ses_') ? 'opencode'
    : s.modelId?.startsWith('codex') ? 'codex' : 'claude';
  return { sid, tool, dir: s.dir || '', name: s.displayName || '' };
}
const renameDlg = $('#rename');
let renaming = null;
function openRename(sid) {
  renaming = renameTarget(sid);
  $('#rename-name').value = renaming.name;
  renameDlg.showModal();
}
$('#rename-close').innerHTML = ICONS.x;
$('#rename-close').onclick = $('#rename-cancel').onclick = () => renameDlg.close();
renameDlg.addEventListener('click', e => { if (e.target === renameDlg) renameDlg.close(); }); // backdrop
$('#rename-form').addEventListener('submit', async e => {
  e.preventDefault();
  const name = $('#rename-name').value.trim();
  if (!name || [...name].length > 120 || /[\u0000-\u001f\u007f-\u009f]/.test(name)) {
    toast('Name must be 1–120 characters, no control characters'); return;
  }
  try { await api('/api/rename', { ...renaming, name }); renameDlg.close(); poll(); }
  catch (err) { toast(err.message); }
});

/* ---------- Folder picker ----------
   A touch-friendly modal that browses server directories from "/", plus
   server-backed Recents and Favorites. Folders only; dotfolders hidden by
   default. Selecting a folder fills the directory field. */
$('#browse').innerHTML = ICONS.folder;
$('#picker-close').innerHTML = ICONS.x;

const picker = $('#picker');
const pkList = $('#picker-list');
const pkCrumbs = $('#picker-crumbs');
const pkFoot = document.querySelector('.picker-foot');
const pkHiddenInput = $('#picker-hidden');
let pkTab = 'browse';
let pkPath = null;      // current browse directory
let favorites = [];     // cached from /api/places, for the star state

function openPicker() {
  const typed = $('#dir').value.trim();
  pkPath = typed.startsWith('/') ? typed : null; // seed from field, else server default (home)
  api('/api/places').then(p => { favorites = p.favorites; }).catch(() => {}).finally(() => setTab('browse'));
  picker.showModal();
}
function closePicker() { if (picker.open) picker.close(); }

$('#browse').onclick = openPicker;
$('#picker-close').onclick = closePicker;
picker.addEventListener('click', e => { if (e.target === picker) closePicker(); }); // backdrop
pkHiddenInput.addEventListener('change', () => { if (pkTab === 'browse') browseTo(pkPath); });
$('#picker-select').onclick = () => { if (pkPath) selectFolder(pkPath); };
$('#picker-tabs').addEventListener('click', e => { const t = e.target.dataset.tab; if (t) setTab(t); });

function setTab(tab) {
  pkTab = tab;
  [...$('#picker-tabs').children].forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  const browse = tab === 'browse';
  pkCrumbs.hidden = !browse;
  pkFoot.hidden = !browse;
  if (browse) browseTo(pkPath); else renderPlaces(tab);
}

function starBtn(path) {
  const fav = favorites.includes(path);
  return `<button class="pk-star ${fav ? 'on' : ''}" type="button" data-fav="${esc(path)}" aria-label="${fav ? 'Remove favorite' : 'Add favorite'}">${fav ? ICONS.starFilled : ICONS.star}</button>`;
}
function folderRow(name, path) {
  return `<div class="pk-row">
    <button class="pk-main" type="button" data-nav="${esc(path)}">
      <span class="pk-icon">${ICONS.folder}</span><span class="pk-name">${esc(name)}</span>
      <span class="pk-chevron">${ICONS.chevronRight}</span>
    </button>${starBtn(path)}</div>`;
}
function placeRow(path, icon) {
  const name = path.split('/').filter(Boolean).pop() || path;
  return `<div class="pk-row">
    <button class="pk-main" type="button" data-pick="${esc(path)}">
      <span class="pk-icon">${icon}</span>
      <span class="pk-col"><span class="pk-name">${esc(name)}</span><span class="pk-sub">${esc(path)}</span></span>
    </button>${starBtn(path)}</div>`;
}

async function browseTo(path) {
  pkList.innerHTML = '<div class="picker-empty">Loading…</div>';
  try {
    const q = new URLSearchParams();
    if (path) q.set('path', path);
    if (pkHiddenInput.checked) q.set('hidden', '1');
    const d = await api('/api/browse?' + q);
    pkPath = d.path;
    $('#picker-current').textContent = d.path;
    renderCrumbs(d.path);
    pkList.innerHTML = d.entries.length
      ? d.entries.map(e => folderRow(e.name, e.path)).join('') + (d.truncated ? '<div class="picker-empty">…more folders not shown</div>' : '')
      : '<div class="picker-empty">No subfolders here — use “Use this folder” to pick it.</div>';
  } catch (err) {
    if (path) { pkPath = null; return browseTo(null); } // dead-end guard: fall back to home
    pkList.innerHTML = `<div class="picker-empty">${esc(err.message)}</div>`;
  }
}

async function renderPlaces(tab) {
  pkList.innerHTML = '<div class="picker-empty">Loading…</div>';
  try {
    const p = await api('/api/places');
    favorites = p.favorites;
    const list = tab === 'recents' ? p.recents : p.favorites;
    const icon = tab === 'recents' ? ICONS.clock : ICONS.starFilled;
    pkList.innerHTML = list.length
      ? list.map(path => placeRow(path, icon)).join('')
      : `<div class="picker-empty">No ${tab} yet</div>`;
  } catch (err) { pkList.innerHTML = `<div class="picker-empty">${esc(err.message)}</div>`; }
}

function renderCrumbs(path) {
  const parts = path.split('/').filter(Boolean);
  let acc = '';
  const out = [`<button class="picker-crumb" type="button" data-nav="/">/</button>`];
  for (const part of parts) {
    acc += '/' + part;
    out.push('<span class="picker-crumb-sep">›</span>');
    out.push(`<button class="picker-crumb" type="button" data-nav="${esc(acc)}">${esc(part)}</button>`);
  }
  pkCrumbs.innerHTML = out.join('');
  pkCrumbs.scrollLeft = pkCrumbs.scrollWidth; // keep the deepest crumb in view
}

// starBtn is the one place that decides how a star looks; querySelectorAll
// returns a static list, so replacing during iteration is safe.
function refreshStars() {
  pkList.querySelectorAll('.pk-star').forEach(b => { b.outerHTML = starBtn(b.dataset.fav); });
}
async function toggleFav(path) {
  try {
    favorites = (await api('/api/favorites', { path })).favorites;
    if (pkTab === 'favorites') renderPlaces('favorites'); else refreshStars();
  } catch (err) { toast(err.message); }
}
function selectFolder(path) { $('#dir').value = path; closePicker(); $('#dir').focus(); refreshModels(gen, path); }

pkList.addEventListener('click', e => {
  const fav = e.target.closest('[data-fav]');
  if (fav) { e.stopPropagation(); toggleFav(fav.dataset.fav); return; }
  const nav = e.target.closest('[data-nav]');
  if (nav) { pkPath = nav.dataset.nav; browseTo(pkPath); return; }
  const pick = e.target.closest('[data-pick]');
  if (pick) selectFolder(pick.dataset.pick);
});
pkCrumbs.addEventListener('click', e => { const c = e.target.closest('[data-nav]'); if (c) { pkPath = c.dataset.nav; browseTo(pkPath); } });

let bk = cdashBackoff.initial();
let timer = null;
let gen = 0; // stale-tick guard: a superseded tick's result is dropped
let polled = false; // has any tick actually run to completion?
let ticking = null; // the newest tick, done or not
let overtake = () => {}; // ends a refresh's wait: poll()'s own request replaces it
let live = null; // the agent's word that something changed; an older agent has none

function arm(delay = cdashBackoff.delay(bk)) {
  clearTimeout(timer);
  timer = setTimeout(() => ticking = tick(), delay);
}

// A request left over from before a sleep may never be answered, and the next poll waits for this one.
const pollSignal = () => AbortSignal.timeout?.(30000);

async function tick() {
  if (term || browserView) return; // closing the overlay restarts polling
  const g = gen;
  // Skip background polls, but never the first one. An Android WebView is
  // hidden until its activity resumes, and `visibilitychange` can fire before
  // the listener below is attached — which left the app arming forever on
  // "Connecting…", with no request ever sent.
  if (document.hidden && polled) { arm(); return; }
  let outcome, waitingForLink = false;
  try {
    const data = await api(`/api/sessions?resumable=${resLimit}${query ? `&q=${encodeURIComponent(query)}` : ''}`, undefined, pollSignal());
    if (g !== gen) return; // superseded mid-flight: never paint the old snapshot
    render(data);
    flushOpen();
    if (data.projects && !live) listen();
    $('#health').className = 'dot ok';
    // The title is the label's tooltip where the phone width hides the label.
    $('#health-label').textContent = $('.health').title = 'Connected';
    markConnected();
    refreshModels(g);
    checkAgent();
    outcome = 'ok';
    waitingForLink = data.running.some(s => !s.external && !s.rcLink && !s.rcUnavailable);
  } catch (err) {
    if (g !== gen) return;
    // Only transport errors and 401/403 reach here as distinct things;
    // everything non-auth backs off. A halt is cleared only by poll(),
    // which is user-initiated.
    outcome = cdashBackoff.outcomeFor(err.status);
    $('#health').className = 'dot bad';
    $('#health-label').textContent = $('.health').title = 'Disconnected';
    // Only the thin clients have a story the user can act on from here; on
    // every other platform the agent is in-process and already running.
    // One that answered before may be restarting: only the second failure in a row counts, unless none will follow.
    if (pageMode === 'bundled' && (!live || bk.i || outcome === 'auth')) cdashServers.dashboardShown().then(on => on && hostPlatform().then(p => { if (SHELL[p]) showSetup(); }));
  }
  // Logs are secondary: their failure must not flip the indicator or
  // advance the ladder once sessions have rendered.
  if ($('#logbox').open && outcome === 'ok') {
    try { $('#logs').textContent = (await api('/api/logs', undefined, pollSignal())).lines.join('\n'); } catch {}
  }
  if (g !== gen) return;
  polled = true;
  bk = cdashBackoff.next(bk, outcome);
  if (!bk.halted) arm(waitingForLink ? 2000 : cdashBackoff.delay(bk));
}

// Any user-initiated action (launch, kill, resume, purge) calls poll():
// reset the ladder and try immediately.
function poll() {
  clearTimeout(timer);
  gen++;
  bk = cdashBackoff.initial();
  overtake();
  return ticking = tick(); // awaited where a button waits for the repaint
}
// A socket that died with the network can look open for minutes, so it is dialled anew.
addEventListener('online', () => { poll(); live?.stop(); live?.sync(); });

// The agent says something changed. Unlike poll(), this drops no answer and ends no halt.
async function refresh() {
  const g = gen, overtaken = new Promise(done => { overtake = done; });
  await Promise.race([ticking, overtaken]); // that answer may be older than the change
  if (g !== gen || bk.halted) return;
  clearTimeout(timer);
  ticking = tick();
  return Promise.race([ticking, overtaken]);
}

function listen() {
  live = cdashLive.start({ url: () => wsUrl('/api/live'), dial, onChange: cdashLive.batch(refresh), visible: () => !document.hidden });
  live.sync();
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) poll();
  live?.sync();
});

/* ---------- Agent setup (the thin clients: Android and Windows) ----------
   These builds carry their own UI, so — unlike the PWA, which the agent itself
   serves — they can say how to install an agent before one exists.

   Android curls the bundled binary out of this process over loopback, which
   Android does not isolate between apps. Windows cannot: under WSL2's default
   NAT networking the distro's 127.0.0.1 is its own, not the host's, so the app
   writes the binary out and WSL reads it through /mnt/c instead.

   Either way the pasted block appends a guard to ~/.bashrc, so the agent comes
   back by itself every time that shell opens. That is what keeps the reminder
   down to "open Termux" (or WSL) instead of "run this again". */
let host = null;          // 'android' | 'windows' | 'linux' | … once resolved
let setupDismissed = false;

/// Resolved on first use rather than at load: a throw at the top level of this
/// file would take `poll()` down with it, and the whole UI with that.
async function hostPlatform() {
  if (host === null) {
    try { host = await invoke('host_platform'); } catch { host = 'unknown'; }
  }
  return host;
}

/// The shell the agent lives in, per platform — and the only thing that
/// differs in the dialog's wording.
const SHELL = { android: 'Termux', windows: 'WSL' };

/// The executable bit, startup guard, and sourcing it are shared; Termux also
/// needs its wake lock and CA bundle path.
///
/// The binary lands beside its final name and is renamed into place. Writing
/// straight over a running agent fails with "Text file busy", and re-pasting is
/// exactly the case this dialog exists for; a rename works on a running binary
/// and never leaves a half-written one at the real path. The `&&` chain stops
/// a failed or truncated download from being renamed over a good agent, and the
/// `||` tidies the leftover.
///
/// A rename leaves the old process running its old, now unlinked, binary — and
/// the guard below sees it answering and starts nothing. So once the new file is
/// in place the old agent is stopped, and the guard brings the new one up. It is
/// found by scanning /proc for a command line that starts with the agent's full
/// path: Termux ships no pkill unless procps is installed, and matching on a bare
/// name would also take out an editor or `tail` that merely has cdash-agent.log
/// open. The subshell keeps the loop variable out of the user's own shell.
const setupScript = (fetch, port, kind, tools = []) => `${tools.length ? 'cdash_failed=\n' : ''}${fetch}${fetchFailureHint(kind)} &&
chmod +x "$HOME/cdash-agent.new" &&
mv -f "$HOME/cdash-agent.new" "$HOME/cdash-agent" &&
( for p in /proc/[0-9]*; do
    case "$(tr '\\0' ' ' 2>/dev/null <"$p/cmdline")" in
      "$HOME/cdash-agent "*) kill "\${p#/proc/}" ;;
    esac
  done; sleep 1 ) ||
${tools.length ? '{ rm -f "$HOME/cdash-agent.new"; cdash_failed=1; }' : 'rm -f "$HOME/cdash-agent.new"'}
grep -q cdash-agent "$HOME/.bashrc" 2>/dev/null || cat >> "$HOME/.bashrc" <<'CDASH'

# claude-dashboard: start the agent whenever this shell opens, unless it is up
if ! curl -fsS -m 1 http://127.0.0.1:${port}/api/health >/dev/null 2>&1; then${keepAwakeLine(kind)}
  nohup "$HOME/cdash-agent" >"$HOME/cdash-agent.log" 2>&1 </dev/null &
fi
CDASH
${kind === 'copy' ? '' : `# Patch existing guards too, so re-pasting repairs Termux certificate lookup.
sed -i --follow-symlinks 's|^  nohup "$HOME/cdash-agent" |  SSL_CERT_FILE="\${SSL_CERT_FILE:-$PREFIX/etc/tls/cert.pem}" nohup "$HOME/cdash-agent" |' "$HOME/.bashrc" &&
`}. "$HOME/.bashrc"${tools.length ? toolsScript(tools) : ''}`;

/// Termux only: the coding tools ticked in the dialog, and what they need to run
/// here. Codex and OpenCode are Termux packages. Claude Code is not open source,
/// so Termux cannot carry it; this installer fetches it from Anthropic.
const NEEDS = [
  { cmd: 'tmux', check: 'tmux -V', install: 'pkg install -y tmux' },
  { cmd: 'git', install: 'pkg install -y git' },
  { cmd: 'node', install: 'pkg install -y nodejs' },
];
const TOOLS = [
  { cmd: 'claude', signIn: 'claude auth login', install: 'curl -fsSL https://raw.githubusercontent.com/gtbuchanan/claude-code-termux/main/install.sh | bash' },
  { cmd: 'codex', signIn: 'codex login', install: 'pkg install -y codex' },
  { cmd: 'opencode', signIn: 'opencode auth login', install: 'pkg install -y opencode' },
];

/// Whatever is already there is left alone: it may be running, or hand-made.
/// Success is the tool starting, not the installer's exit status, which is 0
/// when the curl in `curl | bash` fails. Runs last, and only once the agent is
/// in place: minutes of package output would hide why the agent is missing.
/// The subshell keeps its variables out of the user's own shell.
const toolsScript = tools => `
if [ -n "$cdash_failed" ]; then
  echo "No coding tools were installed, because the agent was not. Tick them again when you copy the new command."
else (
  ready= failed=
${[...NEEDS, ...TOOLS.filter(t => tools.includes(t.cmd))].map(({ cmd, check = `${cmd} --version`, install, signIn }) => `
  command -v ${cmd} >/dev/null 2>&1 || ${install}
  if ${check} >/dev/null; then ${signIn ? `ready="$ready
  ${cmd}: sign in with: ${signIn}"` : ':'}; else failed="$failed
  ${cmd}: try again with: ${install}"; fi`).join('\n')}

  [ -z "$ready" ] || echo "
Ready to use:$ready"
  [ -z "$failed" ] || echo "
Not working (the error is above):$failed
If Termux was unable to locate a package, run termux-change-repo and pick another mirror first.
If a program could not be linked, run pkg upgrade first."
) fi`;

/// `curl` out of the app's own loopback server, or `cp` from the Windows
/// filesystem that WSL already mounts. The source is quoted — a Windows path
/// runs through the user's name, and names have spaces in them — and the four
/// characters that stay live inside double quotes are escaped.
const fetchLine = (kind, source) => kind === 'copy'
  ? `cp "${source.replace(/[\\"$\x60]/g, '\\$&')}" "$HOME/cdash-agent.new"`
  : `curl -fsS -o "$HOME/cdash-agent.new" ${source}`;

/// Termux only. A refused connection almost always means the app is gone:
/// Android stops it soon after it leaves the screen — and pasting means leaving
/// it — taking the loopback server with it. A relaunched app listens on a new
/// port, so the old command cannot work again. The `false` keeps the `&&` chain
/// from going on to rename a file that was never fetched. No `!` or `$` in the
/// text: the paste lands in an interactive shell.
const fetchFailureHint = kind => kind === 'copy' ? '' : ` ||
{ echo "Could not reach the app. Android stops it soon after it leaves the screen, taking this download with it. Reopen the setup dialog, tap Copy, and paste the new command with the app visible next to Termux (split-screen)." >&2; false; }`;

/// Android kills background processes that hold no wake lock. Nothing on
/// Windows needs this, and a stray termux-* line in a WSL .bashrc is a puzzle
/// for whoever reads it later.
const keepAwakeLine = kind => kind === 'copy' ? '' : '\n  termux-wake-lock 2>/dev/null';

let handoff = null; // the last agent_handoff answer: ticking a tool rewrites the command without asking again
function showSetupScript() {
  if (!handoff) return;
  const { kind, source, port } = handoff;
  const tools = [...document.querySelectorAll('[name="setup-tool"]:checked')].map(box => box.value);
  $('#setup-script').textContent = setupScript(fetchLine(kind, source), port, kind, tools);
}

/// `mode` is 'down' (no agent answering) or 'update' (one answers, but not the
/// one this app carries); `status` is the update dialog's first line. Unless
/// the user `asked`, it never opens over a chat, which shows its own connection
/// state; preparing it takes a while, so that is checked again at the end.
async function showSetup(mode = 'down', status = '', asked = false) {
  const dlg = $('#setup');
  const blocked = () => dlg.open || (chatOpenName && !asked);
  if (blocked() || (mode === 'down' && setupDismissed)) return;
  dlg.dataset.mode = mode;
  $('#setup-title').textContent = mode === 'update' ? 'Update the agent' : 'Can’t reach the agent';
  $('#setup-status').textContent = status;
  $('#setup-retry').textContent = mode === 'update' ? 'Done' : 'Try again';
  document.querySelectorAll('.shell-name').forEach(el => {
    el.textContent = SHELL[host] || 'your shell';
  });
  try {
    handoff = await invoke('agent_handoff');
    $('#setup-addr').textContent = `localhost:${handoff.port}`;
    showSetupScript();
  } catch (e) {
    handoff = null;
    // No bundled agent (a build without CDASH_AGENT_BIN): say so rather than
    // showing a command that fetches nothing.
    $('#setup-script').textContent = String(e?.message ?? e);
  }
  $('#setup-tools').hidden = handoff?.kind !== 'curl'; // these are Termux packages
  if (!blocked()) dlg.showModal();
}

/* ---------- Is the agent the one this app carries? ----------
   The dialog above appears only when no agent answers, so once one is installed
   nothing ever says it has gone stale: a new app build left the old agent in WSL
   or Termux running, untouched, indefinitely. The crate version is the same
   across rebuilds, so the two sides compare a digest of the binary instead: the
   app hashes the agent it bundles, the agent hashes itself (`build` in
   /api/hostinfo). An agent too old to report one counts as different. */
const shortBuild = b => b ? b.slice(0, 8) : 'a build too old to report one';

/// `running` is null for an agent that predates the digest — or /api/hostinfo.
async function agentBuilds() {
  const [bundled, info] = await Promise.all([
    invoke('agent_build'),
    api('/api/hostinfo').catch(e => { if (e.status === 404) return {}; throw e; }),
  ]);
  return { bundled, running: info.build ?? null };
}

let agentChecked = false;
/// Once per launch, after the first good poll. Anything that stops the check
/// from finishing is "can't tell", which is not "out of date" — stay quiet.
/// A dialog held back by a chat comes with the first good poll after it.
async function checkAgent() {
  if (agentChecked || (chatOpenName && $('#more').classList.contains('has-update'))) return;
  agentChecked = true;
  try {
    if (!SHELL[await hostPlatform()]) return; // the agent runs in process here
    const { bundled, running } = await agentBuilds();
    if (running !== bundled) {
      $('#more').classList.add('has-update');
      await showSetup('update', `The agent running in ${SHELL[host]} (${shortBuild(running)}) is not the one this app carries (${shortBuild(bundled)}). Paste the command below to replace it.`);
      agentChecked = $('#setup').open;
    }
  } catch {}
}

/// Wherever the page learns the builds, the ⋯ dot follows them: it shows only
/// while running differs from bundled, and clears once they are equal.
// shortcut: if the agent is still restarting when the dialog closes, agentBuilds() fails and the dot is left as it was; resync on the next poll when that matters.
const syncUpdateDot = () => agentBuilds().then(({ bundled, running }) => $('#more').classList.toggle('has-update', running !== bundled)).catch(() => {});

// The same dialog on demand, for when the check said "up to date" and it isn't.
$('#agent-update').innerHTML = ICONS.download;
$('#agent-update').onclick = async () => {
  let status = 'Reinstalls the agent this app carries and restarts it, whether or not the versions differ.';
  try {
    const { bundled, running } = await agentBuilds();
    $('#more').classList.toggle('has-update', running !== bundled);
    status = `Running ${shortBuild(running)}; this app carries ${shortBuild(bundled)}${running === bundled ? ' — already up to date' : ''}. ${status}`;
  } catch {}
  showSetup('update', status, true);
};
if (pageMode === 'bundled') hostPlatform().then(p => { if (SHELL[p]) $('#agent-update').hidden = false; });

function markConnected() {
  setupDismissed = false;
  // The update dialog is not about a lost connection, so reconnecting (which the
  // paste itself causes) must not close it under the user.
  const dlg = $('#setup');
  if (dlg.open && dlg.dataset.mode !== 'update') dlg.close();
}

$('#setup-close').innerHTML = ICONS.x;
$('#setup-close').onclick = () => { setupDismissed = true; $('#setup').close(); };
$('#setup-tools').onchange = showSetupScript;
$('#setup-retry').onclick = () => { $('#setup').close(); poll(); };
$('#setup').addEventListener('close', syncUpdateDot);
$('#setup-copy').onclick = async () => {
  const text = $('#setup-script').textContent;
  try {
    await navigator.clipboard.writeText(text);
    toast(`Copied \u2014 paste it into ${SHELL[host] || 'your shell'}`);
  } catch {
    // Android WebView can refuse the async clipboard; selecting the block at
    // least makes a long-press copy one gesture.
    const r = document.createRange();
    r.selectNodeContents($('#setup-script'));
    getSelection().removeAllRanges();
    getSelection().addRange(r);
    toast('Long-press the command to copy');
  }
};

// Give the launch button its resting icon + label.
$('#launch').innerHTML = `${ICONS.play}<span>Launch</span>`;

poll();

// Press and hold a session's title to copy its ID; a tap on it does nothing.
// Delegated like the clicks: render() replaces the cards every poll.
let holdTimer;
document.body.addEventListener('pointerdown', e => {
  clearTimeout(holdTimer);
  const t = e.button === 0 && e.target.closest('[data-copy]');
  if (t) holdTimer = setTimeout(() => copyText(t.dataset.copy), 500);
});
// A scroll ends in pointercancel, so scrolling past a title never copies.
for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, () => clearTimeout(holdTimer));
// Touch browsers open a menu or select the word on a long press.
document.body.addEventListener('contextmenu', e => { if (e.target.closest('[data-copy]')) e.preventDefault(); });

// Registration lives here, not in an inline script, so it shares one pageMode.
// Both of sw.js's assumptions (same-origin /api/, http-cache semantics) break
// in the Tauri webview.
if (pageMode === 'web' && 'serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
// A wry webview swallows target="_blank": the URL never reaches Android's
// intent router, so https://claude.ai/code/<id> — a verified app link the
// Claude app claims via pathAdvancedPattern "/code/[^/]+" — loads inside the
// webview against its own empty cookie jar instead of handing off to the app.
// open_external routes it through the OS, which is what makes the app link fire.
// Delegated on body so it covers every external anchor, not just "Open in Claude".
if (pageMode !== 'web') document.body.addEventListener('click', e => {
  const a = e.target.closest('a[target="_blank"]');
  if (!a?.href) return;
  e.preventDefault();
  // `invoke` throws synchronously when the IPC is missing, so the rejection
  // path alone would not catch it.
  try {
    invoke('open_external', { url: a.href })
      .catch(err => toast(String(err?.message ?? err)));
  } catch (err) {
    toast(String(err?.message ?? err));
  }
});

// Press and hold a Claude card's trash button to arm "Delete forever?"; the next tap on it deletes for good.
// A plain tap still only hides the card. Delegated like the clicks: render() replaces the cards every poll.
let foreverTimer;
document.body.addEventListener('pointerdown', e => {
  clearTimeout(foreverTimer);
  const t = e.button === 0 && e.target.closest('[data-forever]');
  if (!t) return;
  foreverTimer = setTimeout(() => {
    foreverHeld = true;
    const sid = armedDelete = t.dataset.purge;
    renderResumable();
    // Like Kill's "Sure?": walking away disarms it.
    setTimeout(() => { if (armedDelete === sid) { armedDelete = null; renderResumable(); } }, 3000);
  }, 600);
});
// A scroll ends in pointercancel, so scrolling past the button never arms it. The click that ends a
// press comes right after pointerup, so the flag only needs to outlive that.
for (const type of ['pointerup', 'pointercancel']) {
  document.addEventListener(type, () => { clearTimeout(foreverTimer); setTimeout(() => { foreverHeld = false; }); });
}
// Touch browsers open a menu on a long press.
document.body.addEventListener('contextmenu', e => { if (e.target.closest('[data-forever]')) e.preventDefault(); });
})();
