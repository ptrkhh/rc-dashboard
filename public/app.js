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
const picks = {}; // explicit model/effort choices for past sessions by sid, kept across the poll's re-render
const picking = new Map(); // the past sessions whose pickers are on the page, by sid
let paged = false; // the agent has /api/past, so the list need not bring past sessions
let query = ''; // the search box, trimmed; sent as ?q= and read when each request is built
let findLimit = 20; // how many past sessions a search asks for; "Show more" raises it, and it matches the server's first page
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
const { esc } = cdashHtml;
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
// Switches tick as they flip.
document.addEventListener('click', e => { if (e.target.closest('[role="switch"]')) buzz(); });

/* ---------- Inline icons (stroke = currentColor, sized via CSS) ---------- */
const svg = body => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const ICONS = {
  back: svg('<path d="M15 6l-6 6 6 6"/>'),
  x: svg('<path d="M18 6 6 18"/><path d="M6 6l12 12"/>'),
  download: svg('<path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M5 21h14"/>'),
  refresh: svg('<path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 4v5h-5"/>'),
  out: svg('<path d="M7 17 17 7"/><path d="M8 7h9v9"/>'),
  sun: svg('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'),
  moon: svg('<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>'),
  system: svg('<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/>'),
  folder: svg('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'),
  chevronRight: svg('<path d="M9 6l6 6-6 6"/>'),
  clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  pencil: svg('<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M14 6l4 4"/>'),
  star: svg('<path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.7l5.9-.9z"/>'),
  bell: svg('<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/>'),
  bellOff: svg('<path d="M13.7 21a2 2 0 0 1-3.4 0"/><path d="M18.6 13A17 17 0 0 1 18 8a6 6 0 0 0-9.3-5"/><path d="M6.3 6.3A6 6 0 0 0 6 8c0 7-3 9-3 9h14"/><path d="M2 2l20 20"/>'),
  cloud: svg('<path d="M17.5 19H9a7 7 0 1 1 6.7-9h1.8a4.5 4.5 0 1 1 0 9z"/>'),
  servers: svg('<rect x="4" y="4" width="16" height="6" rx="1.5"/><rect x="4" y="14" width="16" height="6" rx="1.5"/><path d="M8 7h.01M8 17h.01"/>'),
  search: svg('<path d="M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM15.5 15.5 20 20"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  lines: svg('<path d="M5 6h14M5 12h14M5 18h9"/>'),
  link: svg('<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>'),
  cloudOff: svg('<path d="M2 2l20 20"/><path d="M5.8 5.8A7 7 0 0 0 9 19h8.5a4.5 4.5 0 0 0 1.3-.2"/><path d="M21.5 16.5A4.5 4.5 0 0 0 17.5 10h-1.8A7 7 0 0 0 10 5.1"/>'),
  trash: svg('<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/>'),
  trashOff: svg('<path d="M2 2l20 20"/><path d="M4 7h3M11 7h9"/><path d="M9 5V4h6v3"/><path d="M6 7l1 13h10l.3-3.5"/><path d="M17.6 13.5 18 7"/>'),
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
   the past sessions' and the ⋯ menu's all do this to each other), and resets the
   trigger before it — a menu's previousElementSibling — of aria-expanded. */
function closeOtherMenus(keep) {
  if (keep !== moreMenu) closeMore();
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
    if (e.key === 'Escape') { if (isOpen()) { e.preventDefault(); close(); trigger.focus(); } return; }  // the dialog around it stays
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
let lastChoice = { model: MODELS[0], effort: 'medium' }; // the user's, also while a project does not offer it
const modelDD = buildDropdown($('#model'), 'Model', [...MODELS, TERMINAL], 'sonnet', () => { updateEfforts(); choose(); });
const effortDD = buildDropdown($('#effort'), 'Effort', EFFORTS.map(value => ({ value, label: effortLabel(value) })), 'medium', choose);
function choose() { lastChoice = { model: modelChoices.find(m => m.value === modelDD.value) || TERMINAL, effort: effortDD.value }; }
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
  const again = modelDD.value === lastChoice.model.value && choices.some(c => c.value === lastChoice.effort);
  effortDD.setItems(choices, again ? lastChoice.effort : isOpenCode ? model?.defaultVariant || '' : model?.defaultEffort || 'medium', changed || again);
}
let modelsGeneration = -1;
let modelsFailed = false; // told of once, until a list has come again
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
    const items = [...modelChoices, ...(form.schedule ? [] : [TERMINAL])], again = items.find(model => model.value === lastChoice.model.value);
    if (again) lastChoice.model = again; // with the label and variants of this list
    modelDD.setItems(items, again ? again.value : 'sonnet', !!again); updateEfforts();
  };
  // Only OpenCode models belong to a project: Claude versions and Codex carry over while this one loads, and so does the last choice.
  apply(entry?.models || [...modelChoices.filter(model => !model.value.startsWith('opencode:')), lastChoice.model]);
  if (entry?.loading) return entry.loading;
  if (entry?.at && Date.now() - entry.at < 60_000) return;
  if (!entry) {
    if (modelCatalogs.size >= 32) modelCatalogs.delete(modelCatalogs.keys().next().value);
    entry = { at: 0, models: null, loading: null }; modelCatalogs.set(key, entry);
  }
  entry.loading = (async () => {
    try {
      const models = await api(`/api/models${dir ? `?dir=${encodeURIComponent(dir)}` : ''}`);
      if (g !== gen || modelCatalogs.get(key) !== entry) return;
      if (!Array.isArray(models)) throw new Error('no list');
      entry.models = models; entry.at = Date.now(); modelsFailed = false; apply(models);
    } catch {
      if (g === gen && modelCatalogs.get(key) === entry) {
        entry.at = Date.now();
        if (entry.models) apply(entry.models);
        else if (active() && !modelsFailed) { modelsFailed = true; toast('Could not load the list of models.'); }
      }
    } finally {
      if (modelCatalogs.get(key) === entry) entry.loading = null;
    }
  })();
  return entry.loading;
}

// navigator.clipboard needs a secure context, which a phone on plain-HTTP LAN
// lacks; execCommand still works there. Last resort: show it, with a button, whose tap may be what the browser wants.
async function copyText(text, label = 'Session ID') {
  if (await tryCopy(text)) toast(`${label} copied`);
  else toast(`${label}: ${text}`, { label: 'Copy', run: () => copyText(text, label) });
}
async function tryCopy(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {}
  const ta = document.createElement('textarea');
  ta.readOnly = true; // no keyboard
  ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.append(ta); ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  return ok;
}

// A copy from inside the terminal comes with no tap, and Safari, Firefox and
// Android WebView refuse the clipboard without one; the toast's button is that tap.
async function termCopy(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied from terminal'); return; } catch {}
  toast('Terminal copied text', { label: 'Copy', run: () => copyText(text, 'Text') });
}

let toastTimer;
function toast(msg, action, ms = action ? 10000 : 4000) { // time to reach the button
  const t = $('#toast'), at = document.activeElement;
  t.textContent = msg; t.classList.add('show');
  if (action) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = action.label;
    b.onclick = () => { t.classList.remove('show'); action.run(); }; // it would cover what it opens
    t.append(' ', b);
  }
  // Re-enter the top layer, above a dialog opened since the last toast. Browsers without popover keep z-index.
  try { t.hidePopover(); } catch {}
  try { t.showPopover(action && at !== document.body ? { source: at } : undefined); } catch {} // Tab goes from there to the button
  const hide = () => {
    if (action && t.matches(':hover, :focus-within')) toastTimer = setTimeout(hide, 2000);
    else t.classList.remove('show');
  };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hide, ms);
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
/* A restart of the agent ends the sites' sessions with the dashboard's own. Set while the loaded
   sites may be cut off: the next answer that succeeds renews them. Only an answer to a request sent
   since counts, so it is a new object each time. `out`: this page saw the 401. `said`: and has said so since
   it was last shown, focused or told to reconnect. A 401 counts likewise only for a request sent since the
   last renewal (`renewals`). */
let renewDue = null, renewals = 0;
const SIGNED_OUT = "You're signed out.";
/* `unasked`: a socket asked, a refused one or the live one, not the user or the timer. Sockets ask every
   few seconds, so with a site loaded they say nothing twice: the toast would lie over the site, and be
   read out, for as long as the user stays there. */
function sessionLost(unasked) {
  if (reloading) return;
  const names = cdashSites.loaded().map(s => s.name);
  if (names.length) { // a reload would throw their unsaved work away, so the user chooses
    const said = renewDue?.said;
    renewDue = { out: true, said: true };
    if (unasked && said) return;
    const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
    const text = `${SIGNED_OUT} Reloading loses unsaved work in ${list}.`;
    // Later: the caller's own "unauthorized" would take its place. And not anew while it shows: the tap on
    // its button can itself ask again, and the button would be swapped under the pointer.
    setTimeout(() => {
      if ($('#toast').classList.contains('show') && $('#toast').textContent.startsWith(text)) return;
      toast(text, { label: 'Sign in again', run: () => pageMode === 'web' ? window.open('/') : location.reload() });
    });
    return;
  }
  let last = null, kept = true;
  try { last = sessionStorage.getItem(RELOAD_KEY); last = last == null ? null : Number(last); } catch { kept = false; }
  const now = Date.now();
  if (kept && cdashBackoff.reloadFor(401, last, now) === 'reload') {
    try { sessionStorage.setItem(RELOAD_KEY, String(now)); } catch { kept = false; }
  } else kept = false; // refused, or no way to remember it: a reload could loop
  if (kept) { reloading = true; location.reload(); return; }
  toast('The server still refuses after signing in', { label: 'Sign in again', run: () => location.reload() });
}

const NO_ANSWER = 'The agent did not answer.';  // the browser's own words, and the app's, say nothing to the user
async function api(path, body, signal, unasked) {
  if (pageMode === 'bundled') {
    let res;
    try {
      res = await invoke('api_request', { method: body ? 'POST' : 'GET', path, body });
    } catch {
      throw new Error(NO_ANSWER);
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
  const due = renewDue, sent = renewals; // as they were when this was sent
  const res = await fetch(path, { ...opts, signal }).catch(() => { throw new Error(NO_ANSWER); });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && sent === renewals) sessionLost(unasked || path === '/api/hostinfo'); // what a refused socket asks
    else if (res.status === 401) poll(); // sent before the last renewal, so it says nothing about now: ask again, lest the poll stays halted
    const err = new Error(data.error || res.statusText || NO_ANSWER);  // the relay's own page over HTTP/2 has neither
    err.status = res.status;
    err.data = data;
    throw err;
  }
  if (due && due === renewDue) {
    renewDue = null;
    renewals++;
    if ($('#toast').textContent.startsWith(SIGNED_OUT)) $('#toast').classList.remove('show'); // no longer so
    cdashSites.renew(); // not awaited: the caller has its answer
  }
  return data;
}

let listed = false; // a session list has arrived (render sets it; `polled` also counts failures)
let lastRunning = []; // the last poll's running sessions, for a tapped notification
let lastStats = null; // the last poll's stats, for the chat's usage sheet
// A session resumes only with its own provider's models: a Claude transcript and
// a Codex thread cannot stand in for each other. Everything shown is concrete
// (the model and effort the session last ran with); there is no "default" entry.
function pickState(s) {
  const tool = cdashSessions.tool(s), isOpenCode = tool === 'opencode';
  const projectModels = modelCatalogs.get(s.dir || '')?.models || [];
  const base = isOpenCode ? projectModels.filter(m => m.value.startsWith('opencode:'))
    : tool === 'codex' ? latestModels(modelChoices.filter(m => m.value.startsWith('codex:')))
    : modelChoices.filter(m => !m.value.startsWith('codex:') && !m.value.startsWith('opencode:'));
  const short = m => ({ ...m, label: m.label.replace(/^(Claude|OpenCode) /, '') }); // the row says which tool it is
  // The session's own model stays selectable even if the catalog no longer lists it.
  const models = (!s.modelId || base.some(m => m.value === s.modelId)
    ? base : [{ value: s.modelId, label: s.model || s.modelId }, ...base]).map(short);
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
  picking.set(s.sid, s);
  const { models, model, efforts, effort, variants, variant, isOpenCode } = pickState(s);
  const options = [{ value: '', label: 'Default' }, ...variants.map(value => ({ value, label: value }))];
  if (variant && !options.some(item => item.value === variant)) options.push({ value: variant, label: variant });
  return `<div class="pick">
      ${pickDropdown(s, 'model', 'Model', models, model)}
      ${isOpenCode ? (variants.length ? pickDropdown(s, 'variant', 'Variant', options, variant) : '')
        : pickDropdown(s, 'effort', 'Effort', efforts.map(value => ({ value, label: effortLabel(value) })), effort)}
    </div>`;
}

// Setting the query starts a fresh search from the first page; the answer repaints the lists.
function setQuery(value) {
  value = value.trim();
  if (value === query) return;
  answered();
  query = value; findLimit = 20;
  poll();
}
let finding = null; // ends the wait of "Show more" of a search
function answered(err) { finding?.(err); finding = null; }
// Gives the error when there was one, and then the next poll asks for no more than before.
// It does not wait for its own poll: another can take the place of that one, and then answers for it.
async function findMore(most) {
  if (finding) return; // on its way
  const before = findLimit;
  findLimit = most;
  const err = await new Promise(done => { finding = done; poll(); });
  if (err) findLimit = before;
  return err;
}

function render(d) {
  lastStats = d.stats;
  cdashPanel.stats(d.stats);
  lastRunning = d.running;
  for (const s of d.running) delete picks[s.sid]; // resumed with them, or elsewhere without
  listed = true;
  paintRemoteControl(d.remoteControl, d.remoteControlBlocked);
  paintAllowDeletes(d.autoAllowDeletes);
  // An agent too old to know q answers with the usual lists: `asked`, but without `query`.
  cdashHome.update(query ? { ...d, asked: query, limit: findLimit } : d);

  // Folder suggestions: the projects. An older agent has none, and its search results are only a part of the history.
  if (!d.query) {
    const dirs = [...new Set((d.projects || [...(d.pinned || []), ...d.resumable]).map(s => s.dir).filter(Boolean))];
    $('#dirs').innerHTML = dirs.map(x => `<option value="${esc(x)}">`).join('');
  }
}

// Dropdowns of past sessions: the launcher's look and keys, but delegated, because
// a repaint replaces the rows and listeners of their own would pile up.
const ddMenu = dd => dd.querySelector('.cb-menu');
const ddTrigger = dd => dd.querySelector('.cb-trigger');
function ddClose(dd) {
  ddMenu(dd).hidden = true; ddTrigger(dd).setAttribute('aria-expanded', 'false');
  ddMenu(dd).querySelectorAll('.active').forEach(li => li.classList.remove('active'));
}
// A click that ends a dropdown takes its focus too: while it has that, the list waits with updates.
function ddEnd(dd) { ddClose(dd); ddTrigger(dd).blur(); }
function ddActive(dd, li) {
  ddMenu(dd).querySelectorAll('.active').forEach(o => o.classList.remove('active'));
  if (li) { li.classList.add('active'); li.scrollIntoView({ block: 'nearest' }); }
}
function ddOpen(dd) {
  const session = picking.get(dd.dataset.sid);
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
  ddMenu(dd).scrollIntoView({ block: 'nearest' });
  ddActive(dd, ddMenu(dd).querySelector('li.on'));
}
function ddPick(dd, li, refocus) {
  const { sid, pick } = dd.dataset;
  const selected = picks[sid] ||= {};
  if (pick === 'model' && selected.model !== li.dataset.value) delete selected.variant;
  selected[pick] = li.dataset.value;
  (refocus ? ddClose : ddEnd)(dd);
  cdashHome.update();
  // Keyboard users keep their place; a mouse click lets the list refresh again.
  if (refocus) document.querySelector(`.pick-dd[data-sid="${CSS.escape(sid)}"][data-pick="${pick}"] .cb-trigger`)?.focus();
}
document.addEventListener('click', e => {
  const dd = e.target.closest('.pick-dd');
  document.querySelectorAll('.pick-dd .cb-menu:not([hidden])').forEach(m => { if (m.parentElement !== dd) ddEnd(m.parentElement); });
  if (!dd) return;
  const li = e.target.closest('li[data-value]');
  if (li) ddPick(dd, li, false);
  else if (e.target.closest('.cb-trigger')) ddMenu(dd).hidden ? ddOpen(dd) : ddEnd(dd);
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
function closeMore() {
  if (moreMenu.hidden) return;
  moreMenu.hidden = true;
  more.setAttribute('aria-expanded', 'false');
  setTimeout(() => cdashHome.tidy()); // later: the row may open a dialog, with a step on top of this one
}
more.onclick = () => {
  if (!moreMenu.hidden) return closeMore();
  closeOtherMenus(moreMenu);
  moreMenu.hidden = false;
  more.setAttribute('aria-expanded', 'true');
  if (!history.state?.menu) history.pushState({ ...history.state, menu: true }, ''); // Back closes it, and nothing under it
};
// Focus goes back to ⋯ first, so the dialog's showModal() records it as where to return (the row is hidden by then).
for (const sel of ['#server-switch', '#agent-update', '#remote-toggle', '#schedules-open', '#logs-open']) $(sel).addEventListener('click', () => { closeMore(); more.focus(); });
document.addEventListener('click', e => {
  // composedPath, not target: a row's own handler can replace the icon that was clicked (Theme does), which detaches e.target before this runs.
  const path = e.composedPath();
  if (!moreMenu.hidden && !path.includes(more) && !path.includes(moreMenu)) closeMore();
});
const leaveMore = () => { if (!moreMenu.hidden) { closeMore(); more.focus(); } };
document.addEventListener('keydown', e => { if (e.key === 'Escape') leaveMore(); });
addEventListener('popstate', () => { if (!history.state?.menu) leaveMore(); });

// The search box waits for a pause in typing; closing it (home/home.js) does not wait.
const searchBox = $('#search');
let searchTimer = null;
$('#find-open').innerHTML = ICONS.search;
$('#search-clear').innerHTML = ICONS.x;
searchBox.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => setQuery(searchBox.value), 300);
});
function endSearch() {
  clearTimeout(searchTimer);
  searchBox.value = '';
  setQuery('');
}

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
    if (e.code === 4000) { t.ended = true; paintBars(); return termStatus('This session has ended.', false); }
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
  if (term || browserView || cdashSites.isOpen()) return;
  const opener = document.activeElement;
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
  term = { name, opener, xterm, fit, ro: null, ws: null, ctrl: false, retry: false };
  setCtrl(false); // the key bar is shared DOM: clear a highlight left by the last session
  xterm.onData(d => {
    if (!term) return;  // it is sliding away
    if (term.ctrl) { d = cdashKeys.applyCtrl(d); setCtrl(false); }
    termSend(d);
  });
  xterm.onResize(({ cols, rows }) => {
    if (term.ws?.readyState === WebSocket.OPEN) term.ws.send(JSON.stringify({ resize: [cols, rows] }));
  });
  // Rotation and the keyboard opening both resize the container.
  term.ro = new ResizeObserver(() => fit.fit());
  term.ro.observe($('#term-screen'));
  history.pushState({ ...history.state, term: name }, ''); // Android back closes the overlay
  term.unwatch = cdashChat.watchFocus(on => {
    if (term?.ws?.readyState === WebSocket.OPEN) term.ws.send(JSON.stringify({ t: 'focus', on }));
  });
  paintBars();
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
  leave(() => {
    t.xterm.dispose();
    if (term) return; // opened again before the last picture was taken
    $('#term').hidden = true;
    cdashHome.termClosed(t.opener);
  });
  poll(); // the poll paused while the overlay was open
}

$('#term-more').onclick = () => { if (term) cdashHome.menu($('#term-more'), term.name); };
$('#term-close').innerHTML = ICONS.x;
$('#term-close').addEventListener('click', () => cdashHome.back()); // popstate closes it
addEventListener('popstate', () => { if (!history.state?.term) closeTerm(); }); // not when only something on top of it has closed
$('#term-reconnect').addEventListener('click', () => { if (renewDue) renewDue.said = false; if (term && !term.ws) termConnect(); });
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
  if (browserView || term || cdashSites.isOpen()) return; // one overlay at a time; each covers the page
  browserView = {
    name, opener: document.activeElement, ws: null, retry: false, active: null, want: null,
    epoch: 0, seq: 0, pending: null, shown: null, composing: false, dedupe: null, enterSeen: false,
    scale: 1, tx: 0, ty: 0, pointers: new Map(), multi: false,
    paced: false, owed: null, hold: null, queue: {}, raf: 0, decoder: null, noVideo: [],
  };
  browserDrag(browserView, false);
  $('#browser-title').textContent = `Browser · ${title}`;
  $('#browser').hidden = false;
  history.pushState({ ...history.state, browser: name }, ''); // Android back closes the overlay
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
$('#browser-close').addEventListener('click', () => cdashHome.back()); // popstate closes it
addEventListener('popstate', () => { if (!history.state?.browser) closeBrowser(); });
$('#browser-back').addEventListener('click', () => browserSend({ nav: 'back' }, false));
$('#browser-reload').addEventListener('click', () => browserSend({ nav: 'reload' }, false));
$('#browser-reconnect').addEventListener('click', () => { if (renewDue) renewDue.said = false; if (browserView && !browserView.ws) browserConnect(); });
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
   Full screen on a phone, beside the main screen from 720 px on (home/home.css).
   Polling goes on under both. */
let chatOpenName = null; // the session whose chat overlay is open; its row is highlighted

const headline = name => cdashHome.about(name)?.row.title;
// The bars of what is open say what the newest list says. Called by home/home.js after every update and every change made here.
function paintBars() {
  if (chatOpenName) { const at = cdashHome.about(chatOpenName); cdashChat.row(at?.row ?? null, at ?? {}); }
  if (!term) return;
  const r = cdashHome.about(term.name)?.row;
  if (r) $('#term-title').textContent = headline(term.name);
  $('#term-more').hidden = r?.opens !== 'term' || !!term.ended;  // one with a chat has its menu there
}

// Called by home/home.js, which keeps the history and the layout. `agent` is the subagent whose chat it is, `left` the one
// that was just closed.
function openChat(name, agent, left) {
  const open = cdashHome.where().agent;
  chatOpenName = name;
  cdashChat.open({
    name, agent, left, nested: open?.includes('/'),
    openAgent: id => cdashHome.go({ agent: open ? `${open}/${id}` : id }),
    openMain: () => cdashHome.go({ agent: null }),
    wsUrl, toast, showSheet,
    openTerm: () => openTerm(name, headline(name) || name),
    openBrowser: () => openBrowser(name, cdashHome.about(name)?.project),
    // The answer takes a moment: not over another chat, or over what has been opened meanwhile.
    sites: button => cdashSites.menu(name, button, () => chatOpenName === name && !term && !browserView && $('#popup').hidden && !document.querySelector('dialog[open]')),
    menu: (button, more) => cdashHome.menu(button, name, more),
    end: () => cdashHome.end(name),
    store,
    copy: text => copyText(text, 'Text'),
    api,
    limits: () => ({ claude: lastStats?.claudeUsage || [], codex: lastStats?.codexUsage || [] }),
  });
  paintBars();
  if (agent) return;
  // Opening the chat answers the notification: clear it, ignoring failures.
  if (pageMode !== 'web') { try { invoke('notify_clear', { name }).catch(() => {}); } catch {} }
  else if ('serviceWorker' in navigator) navigator.serviceWorker.ready
    .then(r => r.getNotifications({ tag: name })).then(ns => ns.forEach(n => n.close())).catch(() => {});
}

function closeChat() {
  if (!cdashChat.isOpen()) return;
  chatOpenName = null;
  leave(() => {
    if (chatOpenName) return; // another session's chat replaced this one meanwhile
    cdashChat.close();
    cdashHome.chatClosed();
  });
  poll(); // an older agent does not tell of what the chat changed
}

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

/* Schedules: the dialog lives in schedules.js. `started` is a session that no list has yet. */
Object.assign(cdashSchedules, {
  api, toast,
  onNew: () => openNew(cdashHome.where().tab, { schedule: true }),
  openChat: (name, started) => {
    if (started) { cdashHome.started({ name, ...started, stay: true }); poll(); }
    cdashHome.go({ chat: name });
    if (unsaved()) toast('The chat opens when you close the form below.'); // with typed text in it: `go` waits for that
  },
  resume: s => { for (const id of ['#schedule', '#schedules']) $(id).close(); cdashHome.resume(s); }, // its toast has a button, and under a dialog that is out of reach
});
$('#schedules-open').innerHTML = ICONS.clock;
$('#schedules-open').onclick = () => cdashSchedules.open();
for (const id of ['#schedules', '#schedule']) {
  $(`${id}-close`).innerHTML = ICONS.x;
  $(`${id}-close`).onclick = () => $(id).close();
}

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

/* Auto-allow risky deletes: one setting on the agent too. The agent reads it at every prompt, so running sessions follow it. */
let allowDeletes = false;
function paintAllowDeletes(on) {
  const btn = $('#deletes-toggle');
  btn.hidden = typeof on !== 'boolean'; // an agent from before the switch
  allowDeletes = on === true;
  btn.innerHTML = allowDeletes ? ICONS.trash : ICONS.trashOff;
  btn.setAttribute('aria-checked', String(allowDeletes));
  btn.title = allowDeletes
    ? 'Claude Code’s risky deletes run without asking. Click to be asked first.'
    : 'Claude Code asks before an rm it finds risky. Click to run them without asking.';
}
$('#deletes-toggle').onclick = async () => {
  const on = !allowDeletes;
  try {
    await api('/api/settings', { autoAllowDeletes: on });
    toast(on ? 'Claude Code’s risky deletes now run without asking' : 'Claude Code now asks before risky deletes');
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
function noteOpen(s) {
  if (!listed) { pendingOpen = s; return; }
  if (s.startsWith('schedule-')) return cdashSchedules.open(s.slice('schedule-'.length)); // a skipped run has no session
  if (lastRunning.some(r => r.name === s && r.chat)) return cdashHome.go({ chat: s });
  // A run that was closed since is still in the list of its schedule.
  return api('/api/schedules', undefined, pollSignal()).then(d => {
    if (!d?.schedules) throw new Error(NO_ANSWER); // it stopped half-way
    const of = d.schedules.find(x => x.runs.some(r => r.session === s));
    if (of?.runs.some(r => r.session === s && r.open)) cdashHome.go({ chat: s }); // it started while this page was hidden, so the list is from before
    else if (of) cdashSchedules.open(of.id); else toast('This session has ended.');
  }).catch(e => toast(e.status === 404 ? 'This session has ended.' : e.message)); // an older agent has no schedules
}
function flushOpen() {
  const s = pendingOpen;
  if (s && listed) { pendingOpen = null; noteOpen(s); }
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
      try { invoke('notify_take_open').then(o => { if (o) noteOpen(o.s); }).catch(() => {}); } catch {}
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
      navigator.serviceWorker.addEventListener('message', e => { if (e.data?.t === 'open-chat') noteOpen(e.data.s); });
    }
  }
  const tapped = new URLSearchParams(location.search).get('chat');
  if (tapped) { history.replaceState(null, '', location.pathname); noteOpen(tapped); }
}

/* The Sites button shows where a site's own address can be reached. Only the agent can tell that this came through the relay:
   after a start offline it is asked until it answers. A 401 is an answer: api() has said so, and signing in loads the page anew. */
const showSites = viaRelay => { $('#chat-sites').hidden = !cdashSites.here({ pageMode, hostname: location.hostname, viaRelay }); };
const askSites = () => api('/api/remote').then(r => showSites(r.via_relay)).catch(e => { if (e.status !== 401) setTimeout(askSites, 30000); });
showSites(false);
if ($('#chat-sites').hidden) askSites();

/* The view of a site (site/site.js). */
for (const [id, icon] of [['back', ICONS.back], ['reload', ICONS.refresh], ['out', ICONS.out], ['close', ICONS.x]]) $(`#site-${id}`).innerHTML = icon;

/* ---------- Dialogs that a tap beside them closes ---------- */
function closeBeside(dlg) {
  let down; // where the press began: text selected past the edge of a field also ends in a click out there
  dlg.addEventListener('pointerdown', e => { down = e.target; });
  dlg.addEventListener('click', e => {
    if (e.target === dlg && down === dlg && e.detail < 2) dlg.close(); // nor the second click of the two that opened it
  });
}

/* Dialogs with a step in the history: Back closes them, as it does the Terminal, and not what is under them. Returns what opens the dialog. */
const dialogs = { settings: $('#chat-settings'), viewer: $('#chat-viewer') }; // by the key of their step
function stepped(dlg, key) {
  dialogs[key] = dlg;
  dlg.addEventListener('close', () => cdashHome.tidy()); // not history.back(): a menu's timer may just have done that
  addEventListener('popstate', () => { if (dlg.open && !history.state?.[key]) dlg.close(); });
  return () => { dlg.showModal(); history.pushState({ ...history.state, [key]: true }, ''); };
}

$('#logs-open').innerHTML = ICONS.lines;
for (const id of ['#logs-dialog', '#new', '#picker', '#rename', '#site-port', '#schedules', '#schedule']) closeBeside($(id)); // not those where a stray tap would lose an answer or a code
const showSheet = stepped($('#chat-sheet'), 'sheet'), showLogs = stepped($('#logs-dialog'), 'logs');
cdashRemote.show = stepped($('#remote'), 'remote');
const showSchedule = { schedules: stepped($('#schedules'), 'schedules'), schedule: stepped($('#schedule'), 'schedule') };
cdashSchedules.show = key => showSchedule[key]();
$('#logs-open').onclick = () => { showLogs(); poll(); };
$('#logs-close').innerHTML = ICONS.x;
$('#logs-close').onclick = () => $('#logs-dialog').close();

/* ---------- New session ---------- */
const newDlg = $('#new'), showNew = stepped(newDlg, 'new');
let form = { dir: '' }; // one for each time the dialog opens: the folder it came with, whether it sets up a schedule, when that was, whether it is being launched, and when a launch closed it
const typed = () => newDlg.open && $('#dir').value.trim() !== form.dir;
function paintLaunch() {
  $('#launch').textContent = form.schedule ? (form.busy ? 'Setting up…' : 'Set up') : form.busy ? 'Launching…' : 'Launch';
  $('#launch').disabled = form.busy || !$('#dir').value.trim();
}

function openNew(dir, { schedule = false } = {}) {
  if (performance.now() - form.launched < 500) return; // the second tap of two on Launch, see there
  form = { dir: dir || '', schedule, at: performance.now(), busy: false };
  $('#new-title').textContent = schedule ? 'New schedule' : 'New session';
  $('#dir').value = form.dir;
  $('#launch-error').textContent = '';
  paintLaunch();
  refreshModels(gen);
  closeOtherMenus();
  // On a touch screen the title has the focus: the field would bring up the keyboard.
  $('#dir').toggleAttribute('autofocus', !root.classList.contains('touch'));
  showNew();
  showEnd();
}
// Of a long path the end tells which project it is.
const showEnd = () => { $('#dir').scrollLeft = $('#dir').scrollWidth; };

let modelDirTimer;
$('#dir').addEventListener('input', () => {
  paintLaunch();
  clearTimeout(modelDirTimer);
  modelDirTimer = setTimeout(() => refreshModels(gen), 250);
});
$('#new-fab').innerHTML = ICONS.plus;
$('#new-cancel').onclick = () => newDlg.close();
newDlg.addEventListener('close', () => { if (!newDlg.open) $('#dir').value = ''; }); // or each poll would ask for the models of that folder
// On a phone Launch and the plus lie in the same place, so the second tap of two on one lands on the other. Its detail is 2, except
// perhaps on iOS: there only the time tells. Enter is meant, however fast: its click has the detail 0.
$('#launch').addEventListener('click', e => { if (e.detail > 1 || (e.detail && e.timeStamp - form.at < 500)) e.preventDefault(); });
// Launch closes the dialog and the plus has the focus again: a held Enter would go round and launch each time. So would Run now, and a schedule open and close.
for (const el of [newDlg, $('#new-fab'), $('#schedules'), $('#schedule')]) el.addEventListener('keydown', e => { if (e.key === 'Enter' && e.repeat) e.preventDefault(); });
$('#launcher').addEventListener('submit', async e => {
  e.preventDefault();
  refreshModels(gen); // Enter can be faster than the pause after typing: the model chosen last, if this folder may have it
  const dir = $('#dir').value.trim().replace(/(.)\/+$/, '$1'), model = modelDD.value;
  const selection = model.startsWith('opencode:') ? { model, variant: effortDD.value } : { model, effort: effortDD.value };
  const mine = form, shown = () => form === mine && newDlg.open;
  mine.busy = true;
  $('#launch-error').textContent = '';
  paintLaunch();
  try {
    const { name } = (await (mine.schedule ? api('/api/schedules/setup', { dir, ...selection, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }) : api('/api/launch', { dir, ...selection }))) ?? {};
    if (mine.schedule && !name) throw new Error(NO_ANSWER); // it stopped half-way
    const stay = !shown();
    if (!stay) mine.launched = performance.now();
    mine.dir = $('#dir').value.trim(); // launched, so nothing typed is lost now
    // Opening the project, or the chat, closes the dialog, and until then the button stays off.
    if (mine.schedule && !stay) cdashSchedules.setUp(name, { dir });
    else cdashHome.started({ name, dir, stay });
  } catch (err) {
    mine.busy = false;
    paintLaunch();
    if (!shown()) toast(err.message);
    else {
      $('#launch-error').textContent = err.message;
      if (document.activeElement === document.body) $('#launch').focus(); // switched off, it had lost the focus
    }
  }
  poll(); // also after a refusal: it ends a halt
});

/* ---------- Rename dialog ----------
   window.prompt is unreliable in the Android webview, hence a <dialog>. */
const renameDlg = $('#rename'), showRename = stepped(renameDlg, 'rename');
let renaming = null; // the session, with its tool: that says which name store a rename writes
function openRename(session) {
  renaming = session;
  $('#rename-name').value = renaming.name;
  showRename();
}
$('#rename-close').innerHTML = ICONS.x;
$('#rename-close').onclick = $('#rename-cancel').onclick = () => renameDlg.close();
$('#rename-form').addEventListener('submit', async e => {
  e.preventDefault();
  const name = $('#rename-name').value.trim();
  if (name && name === renaming.name) return renameDlg.close();
  if (!name || [...name].length > 120 || /[\u0000-\u001f\u007f-\u009f]/.test(name)) {
    toast('Name must be 1–120 characters, no control characters'); return;
  }
  const mine = renaming;
  try {
    await api('/api/rename', { ...mine, name });
    if (renaming === mine) renameDlg.close();  // or another one was opened meanwhile
    cdashHome.changed(mine.sid, name);
  } catch (err) { toast(err.message); }
});

/* ---------- A site on a port that is not in the list ---------- */
const portDlg = $('#site-port'), showPort = stepped(portDlg, 'port');
let portTyped; // what site/site.js does with the number
function askPort(typed) {
  portTyped = typed;
  $('#site-port-number').value = '';
  showPort();
}
$('#site-port-close').innerHTML = ICONS.x;
$('#site-port-close').onclick = $('#site-port-cancel').onclick = () => portDlg.close();
$('#site-port-form').addEventListener('submit', e => {
  e.preventDefault();
  portTyped($('#site-port-number').value, () => portDlg.close());
});

/* ---------- Folder picker ----------
   A touch-friendly modal that browses server directories from "/", plus
   server-backed Recents and Favorites. Folders only; dotfolders hidden by
   default. Selecting a folder fills the directory field. */
$('#browse').innerHTML = ICONS.folder;
$('#picker-close').innerHTML = ICONS.x;

const picker = $('#picker'), showPicker = stepped(picker, 'picker');
const pkList = $('#picker-list');
const pkCrumbs = $('#picker-crumbs');
const pkFoot = document.querySelector('.picker-foot');
const pkHiddenInput = $('#picker-hidden');
let pkTab = 'browse';
let pkPath = null;      // current browse directory
let favorites = [];     // cached from /api/places, for the star state
let pkFrom = 0;         // the side the list of a newly chosen tab comes in from, -1 or 1
let pkAsked = 0;        // only the answer to the last request is shown

function openPicker(tab) {
  const typed = $('#dir').value.trim();
  pkPath = typed.startsWith('/') ? typed : null; // seed from field, else server default (home)
  if (tab === 'browse') api('/api/places').then(p => { favorites = p.favorites; refreshStars(); }).catch(() => {});
  setTab(tab);
  showPicker();
}
// Held, the plus leads on to the favorite folders. A pick there leaves New session with its models.
function openFavorites() {
  $('#new-fab').focus(); // as after its click
  openNew(cdashHome.where().tab);
  if (newDlg.open) openPicker('favorites');
}
function closePicker() { if (picker.open) picker.close(); }

$('#browse').onclick = () => openPicker('browse');
$('#picker-close').onclick = closePicker;
pkHiddenInput.addEventListener('change', () => { if (pkTab === 'browse') browseTo(pkPath); });
$('#picker-select').onclick = () => { if (pkPath) selectFolder(pkPath); };
$('#picker-tabs').addEventListener('click', e => { const t = e.target.dataset.tab; if (t) setTab(t); });

function setTab(tab) {
  const tabs = [...$('#picker-tabs').children], at = name => tabs.findIndex(b => b.dataset.tab === name);
  pkFrom = picker.open ? Math.sign(at(tab) - at(pkTab)) : 0;
  pkTab = tab;
  tabs.forEach(b => { b.classList.toggle('on', b.dataset.tab === tab); b.setAttribute('aria-selected', String(b.dataset.tab === tab)); });
  $('#picker-tabs').style.setProperty('--at', at(tab));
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

function fillPicker(html) {
  pkList.innerHTML = html;
  if (pkFrom && !calm.matches) pkList.animate([{ opacity: 0, translate: `${pkFrom * 32}px` }, { opacity: 1, translate: '0px' }], { duration: 260, easing: 'cubic-bezier(.2,.8,.2,1)' });
  pkFrom = 0;
}

async function browseTo(path) {
  const mine = ++pkAsked;
  pkList.innerHTML = '<div class="picker-empty wait">Loading…</div>';
  try {
    const q = new URLSearchParams();
    if (path) q.set('path', path);
    if (pkHiddenInput.checked) q.set('hidden', '1');
    const d = await api('/api/browse?' + q);
    if (mine !== pkAsked) return;
    pkPath = d.path;
    $('#picker-current').textContent = d.path;
    renderCrumbs(d.path);
    fillPicker(d.entries.length
      ? d.entries.map(e => folderRow(e.name, e.path)).join('') + (d.truncated ? '<div class="picker-empty">…more folders not shown</div>' : '')
      : '<div class="picker-empty">No subfolders here — use “Use this folder” to pick it.</div>');
  } catch (err) {
    if (mine !== pkAsked) return;
    if (path) { pkPath = null; return browseTo(null); } // dead-end guard: fall back to home
    fillPicker(`<div class="picker-empty">${esc(err.message)}</div>`);
  }
}

async function renderPlaces(tab) {
  const mine = ++pkAsked;
  pkList.innerHTML = '<div class="picker-empty wait">Loading…</div>';
  try {
    const p = await api('/api/places');
    favorites = p.favorites;
    if (mine !== pkAsked) return refreshStars(); // of the list that is shown instead
    const list = tab === 'recents' ? p.recents : p.favorites;
    const icon = tab === 'recents' ? ICONS.clock : ICONS.starFilled;
    fillPicker(list.length
      ? list.map(path => placeRow(path, icon)).join('')
      : `<div class="picker-empty">No ${tab} yet${tab === 'favorites' ? '. The star beside a folder in Browse adds it here.' : ''}</div>`);
  } catch (err) { if (mine === pkAsked) fillPicker(`<div class="picker-empty">${esc(err.message)}</div>`); }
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
function selectFolder(path) { $('#dir').value = path; paintLaunch(); closePicker(); $('#launch').focus(); showEnd(); refreshModels(gen, path); }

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
let gone = false; // the last request failed, or its answer is late
let updated = 0; // when the last list came
let late = null;
const OLD = 90000; // a poll was missed
// Whether the times in the list stand still. An old list may not look live, also before the page says that it is old.
const stale = () => gone || Date.now() - updated > OLD;
// For the styles. Not on #health, where a script error is told too.
function setGone(on) { gone = on; document.body.classList.toggle('gone', on); }

// The list stays when the agent is gone, so the title line says how old it is.
function sayGone() {
  setGone(true);
  const ago = cdashSessions.ago(updated, Date.now());
  $('#health').className = 'dot bad';
  // The title is the label's tooltip where it is cut. "Updated just now" would read as good news.
  $('#health-label').textContent = $('.health').title = !ago || ago === 'now' ? 'Disconnected' : `Updated ${ago} ago`;
}
setInterval(() => { if (gone && !$('#health-label').textContent.startsWith('Error: ')) sayGone(); }, 10000); // not over a script error

function arm(delay = cdashBackoff.delay(bk)) {
  clearTimeout(timer);
  timer = setTimeout(() => ticking = tick(), delay);
}

// A request left over from before a sleep may never be answered, and the next poll waits for this one.
const pollSignal = () => AbortSignal.timeout?.(30000);

async function tick() {
  clearTimeout(late);
  if (term || browserView) return; // closing the overlay restarts polling
  const g = gen;
  // Skip background polls, but never the first one. An Android WebView is
  // hidden until its activity resumes, and `visibilitychange` can fire before
  // the listener below is attached — which left the app arming forever on
  // "Connecting…", with no request ever sent.
  if (document.hidden && polled) { arm(); return; }
  let outcome, waitingForLink = false;
  // A request can hang for its 30 s. Not at once: after a pause an answer in time must not flash it.
  if (updated) late = setTimeout(sayGone, Math.max(1000, updated + OLD - Date.now()));
  try {
    const data = await api(`/api/sessions?resumable=${paged && !query ? 0 : findLimit}${query ? `&q=${encodeURIComponent(query)}` : ''}`, undefined, pollSignal(), bk.halted); // halted: the live socket asks
    if (g !== gen) return; // superseded mid-flight: never paint the old snapshot
    clearTimeout(late);
    setGone(false);
    $('#health').className = 'dot ok'; // before the list, whose marks turn again from here
    $('#health-label').textContent = $('.health').title = 'Connected';
    render(data);
    updated = Date.now();
    answered();
    if (!data.query) paged = Boolean(data.projects);
    flushOpen();
    if (data.projects && !live) listen();
    markConnected();
    refreshModels(g);
    checkAgent();
    outcome = 'ok';
    waitingForLink = data.running.some(s => !s.external && !s.rcLink && !s.rcUnavailable);
  } catch (err) {
    if (g !== gen) return;
    clearTimeout(late);
    // Only transport errors and 401/403 reach here as distinct things;
    // everything non-auth backs off. A halt is cleared only by poll(),
    // which is user-initiated.
    answered(err);
    outcome = cdashBackoff.outcomeFor(err.status);
    sayGone();
    // Only the thin clients have a story the user can act on from here; on
    // every other platform the agent is in-process and already running.
    // One that answered before may be restarting: only the second failure in a row counts, unless none will follow.
    if (pageMode === 'bundled' && (!live || bk.i || outcome === 'auth')) cdashServers.dashboardShown().then(on => on && hostPlatform().then(p => { if (SHELL[p]) showSetup(); }));
  }
  // Logs are secondary: their failure must not flip the indicator or
  // advance the ladder once sessions have rendered.
  if ($('#logs-dialog').open && outcome === 'ok') {
    try { $('#logs').textContent = (await api('/api/logs', undefined, pollSignal())).lines.join('\n'); } catch {}
  }
  if (g !== gen) return;
  polled = true;
  bk = cdashBackoff.next(bk, outcome);
  if (!bk.halted) arm(waitingForLink ? 2000 : cdashBackoff.delay(bk));
}

// Any user-initiated action (launch, end, resume, hide) calls poll():
// reset the ladder and try immediately.
function poll() {
  clearTimeout(timer);
  gen++;
  bk = cdashBackoff.initial();
  overtake();
  ticking = tick();
}
// A socket that died with the network can look open for minutes, so it is dialled anew.
addEventListener('online', () => { poll(); live?.stop(); live?.sync(); });
addEventListener('offline', () => poll()); // an agent on this device answers all the same

// The agent says something changed. Unlike poll(), this drops no answer and ends no halt, save the one of a sign-out
// with a site loaded: the live socket opens only for someone signed in, and that may be the only sign of it.
async function refresh() {
  const g = gen, overtaken = new Promise(done => { overtake = done; });
  await Promise.race([ticking, overtaken]); // that answer may be older than the change
  if (g !== gen || (bk.halted && !renewDue?.out)) return;
  clearTimeout(timer);
  ticking = tick();
  return Promise.race([ticking, overtaken]);
}

function listen() {
  live = cdashLive.start({ url: () => wsUrl('/api/live'), dial, onChange: cdashLive.batch(refresh), visible: () => !document.hidden });
  live.sync();
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    renewDue = { out: renewDue?.out }; // the agent may have restarted, and another tab signed in, while this one saw nothing
    poll();
  }
  live?.sync();
});
// A sign-in in a new window beside this one, as an installed dashboard opens it, never hides this page.
addEventListener('focus', () => { if (renewDue?.out) { renewDue.said = false; poll(); } });

/* ---------- Agent setup (the thin clients: Android and Windows) ----------
   These builds carry their own UI, so — unlike the PWA, which the agent itself
   serves — they can say how to install an agent before one exists. On Linux and
   macOS the agent is part of the app, and the same dialog only installs the
   coding tools.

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
///
/// In WSL, ~/.local/bin is made before the agent starts: Ubuntu's and Debian's
/// ~/.profile puts it first on the PATH, ahead of Windows' own, only if it exists.
const setupScript = (fetch, port, kind, tools = []) => `${tools.length ? 'cdash_failed=\n' : ''}${kind === 'copy' ? 'mkdir -p "$HOME/.local/bin"\n' : ''}${fetch}${fetchFailureHint(kind)} &&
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
`}. "$HOME/.bashrc"${tools.length ? toolsScript(kind, tools) : ''}`;

/// The coding tools ticked in the dialog, and what they need to run. Codex and
/// OpenCode are Termux packages. Claude Code is not open source, so Termux cannot
/// carry it; this installer fetches it from Anthropic.
/// Termux packages do not say which version of a library they need, so on a phone
/// with old packages an install succeeds and the program cannot link; only
/// upgrading everything reliably fixes that.
const TERMUX = {
  prepare: '',
  needs: [
    { cmd: 'tmux', check: 'tmux -V', install: 'pkg install -y tmux' },
    { cmd: 'git', install: 'pkg install -y git' },
    { cmd: 'node', install: 'pkg install -y nodejs' },
  ],
  coding: [
    { cmd: 'claude', from: 'github.com/gtbuchanan/claude-code-termux', signIn: 'claude auth login', install: 'curl -fsSL https://raw.githubusercontent.com/gtbuchanan/claude-code-termux/main/install.sh | bash' },
    { cmd: 'codex', from: 'github.com/termux/termux-packages', signIn: 'codex login', install: 'pkg install -y codex' },
    { cmd: 'opencode', from: 'github.com/termux/termux-packages', signIn: 'opencode auth login', install: 'pkg install -y opencode' },
  ],
  repair: (cmd, check) => `
  case "$(${check} 2>&1)" in *"CANNOT LINK"*)
    echo "${cmd} needs newer Termux packages than this phone has. Upgrading all of them."
    pkg upgrade -y ;;
  esac`,
  link: () => '',
  hint: `If Termux was unable to locate a package, run termux-change-repo and pick another mirror first.
If a program could not be linked, run pkg upgrade first.`,
};

/// Linux (WSL too) and macOS. tmux and git come from the system's package manager,
/// everything else goes to ~/.local, which needs no password and is where the agent
/// looks. Node is the official build: most distributions carry one older than the 22
/// that Codex and OpenCode sessions need. WSL puts the Windows PATH behind its own,
/// and a Windows `claude` or `npm` found there does not work in WSL.
/// A tool found somewhere the agent may not look, such as nvm's folder, is linked.
const npm = name => `npm install -g --prefix "$HOME/.local" ${name}`;
const DESKTOP = {
  prepare: `
  mkdir -p "$HOME/.local/bin"
  PATH="$HOME/.local/bin:/opt/homebrew/bin:$(printf %s "$PATH" | tr ":" "\\n" | grep -v "^/mnt/[a-z]/" | paste -sd: -)"
  sudo=sudo; [ "$(id -u)" != 0 ] || sudo=
  system_install() {
    if [ "$(uname)" = Darwin ]; then
      command -v brew >/dev/null || /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
      brew install "$1"
    elif command -v apt-get >/dev/null; then $sudo apt-get update; $sudo apt-get install -y "$1"
    elif command -v dnf >/dev/null; then $sudo dnf install -y "$1"
    elif command -v pacman >/dev/null; then $sudo pacman -S --noconfirm "$1"
    elif command -v zypper >/dev/null; then $sudo zypper --non-interactive install "$1"
    else echo "Install $1 with your package manager."; fi
  }
  node_install() {
    from=https://nodejs.org/dist/latest-v24.x to="$HOME/.local/share/cdash-node"
    build="$(uname | tr A-Z a-z)-$(uname -m | sed "s/x86_64/x64/;s/aarch64/arm64/")"
    file=$(curl -fsSL "$from/SHASUMS256.txt" | grep -o "node-v[0-9.]*-$build\\.tar\\.gz") &&
    mkdir -p "$to" && curl -fsSL "$from/$file" | tar -xz --strip-components=1 -C "$to" &&
    ln -sf "$to/bin/node" "$to/bin/npm" "$to/bin/npx" "$HOME/.local/bin/"
  }
`,
  needs: [
    { cmd: 'curl', install: 'system_install curl', retry: 'install curl' },
    { cmd: 'tmux', check: 'tmux -V', install: 'system_install tmux', retry: 'install tmux' },
    { cmd: 'git', install: 'system_install git', retry: 'install git' },
    { cmd: 'node', check: 'node -e "process.exit(+(parseInt(process.versions.node) < 22))"', install: 'node_install', retry: 'install Node.js 22 or later, or update the one you have' },
  ],
  coding: [
    { cmd: 'claude', from: 'claude.ai/install.sh', signIn: '$(command -v claude) auth login', install: 'curl -fsSL https://claude.ai/install.sh | bash' },
    { cmd: 'codex', from: 'npmjs.com/package/@openai/codex', signIn: '$(command -v codex) login', install: npm('@openai/codex') },
    { cmd: 'opencode', from: 'npmjs.com/package/@opencode/cli', signIn: '$(command -v opencode) auth login', install: npm('@opencode/cli') },
  ],
  repair: () => '',
  link: cmd => `
    at=$(command -v ${cmd})
    case "$at" in "$HOME"/.local/bin/*|/usr/*|/bin/*|/opt/homebrew/*) ;; *) ln -sf "$at" "$HOME/.local/bin/${cmd}" ;; esac
    `,
  hint: 'Then paste the command again: it skips what is already there.',
};

/// Whatever is already there is left alone: it may be running, or hand-made.
/// Success is the tool starting, not the installer's exit status, which is 0
/// when the curl in `curl | bash` fails.
const installSteps = ({ prepare, needs, coding, repair, link, hint }, tools) => `${prepare}
  ready= failed=
${[...needs, ...coding.filter(t => tools.includes(t.cmd))].map(({ cmd, check = `${cmd} --version`, install, retry = `try again with: ${install}`, signIn }) => `
  command -v ${cmd} >/dev/null 2>&1 || ${install}${repair(cmd, check)}
  if ${check} >/dev/null; then ${link(cmd)}${signIn ? `ready="$ready
  ${cmd}: sign in with: ${signIn}"` : ':'}; else failed="$failed
  ${cmd}: ${retry.replace(/"/g, '\\"')}"; fi`).join('\n')}

  [ -z "$ready" ] || echo "
Ready to use:$ready"
  [ -z "$failed" ] || echo "
Not working (the error is above):$failed
${hint}"
`;

/// The desktop steps run in bash whatever the terminal's shell is, on one single-quoted
/// argument: they may not contain a single quote. stdin stays the terminal, for sudo
/// and Homebrew to ask on.
const desktopScript = tools => `bash -c '${installSteps(DESKTOP, tools)}'`;

/// Runs last, and only once the agent is in place: minutes of package output would
/// hide why the agent is missing. The subshell keeps its variables out of the user's
/// own shell.
const toolsScript = (kind, tools) => `
if [ -n "$cdash_failed" ]; then
  echo "No coding tools were installed, because the agent was not. Tick them again when you copy the new command."
else ${kind === 'curl' ? `(${installSteps(TERMUX, tools)})` : desktopScript(tools)}
fi`;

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
  $('#setup-tools').dataset.kind = kind;
  for (const { cmd, from } of (kind === 'curl' ? TERMUX : DESKTOP).coding) $(`#setup-from-${cmd}`).textContent = from;
  $('#setup-script').textContent = kind === 'none' ? desktopScript(tools) : setupScript(fetchLine(kind, source), port, kind, tools);
}

/// `mode` is 'down' (no agent answering), 'update' (one answers, but not the
/// one this app carries) or 'tools' (the app is the agent, and only the coding
/// tools are to be installed); `status` is the first line of the last two. Unless
/// the user `asked`, it never opens over a chat, which shows its own connection
/// state; preparing it takes a while, so that is checked again at the end.
async function showSetup(mode = 'down', status = '', asked = false) {
  const dlg = $('#setup');
  const blocked = () => dlg.open || (chatOpenName && !asked);
  if (blocked() || (mode === 'down' && setupDismissed)) return;
  dlg.dataset.mode = mode;
  $('#setup-title').textContent = { update: 'Update the agent', tools: 'Install coding tools' }[mode] ?? 'Can’t reach the agent';
  $('#setup-status').textContent = status;
  $('#setup-retry').textContent = mode === 'down' ? 'Try again' : 'Done';
  document.querySelectorAll('.shell-name').forEach(el => {
    el.textContent = SHELL[host] || 'your shell';
  });
  try {
    handoff = mode === 'tools' ? { kind: 'none' } : await invoke('agent_handoff');
    if (handoff.port) $('#setup-addr').textContent = `localhost:${handoff.port}`;
    showSetupScript();
  } catch (e) {
    handoff = null;
    // No bundled agent (a build without CDASH_AGENT_BIN): say so rather than
    // showing a command that fetches nothing.
    $('#setup-script').textContent = String(e?.message ?? e);
  }
  $('#setup-tools').hidden = !handoff;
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
/// The app's own page only: a computer's page is served by the agent it would ask about.
async function checkAgent() {
  if (pageMode !== 'bundled' || agentChecked || (chatOpenName && $('#more').classList.contains('has-update'))) return;
  agentChecked = true;
  try {
    if (!SHELL[await hostPlatform()]) return await checkTools(); // the agent runs in process here
    const { bundled, running } = await agentBuilds();
    if (running !== bundled) {
      $('#more').classList.add('has-update');
      await showSetup('update', `The agent running in ${SHELL[host]} (${shortBuild(running)}) is not the one this app carries (${shortBuild(bundled)}). Paste the command below to replace it.`);
      agentChecked = $('#setup').open;
    }
  } catch {}
}

/// The desktop apps on Linux and macOS: says so when nothing could be launched here.
/// Once closed with ✕ it stays away: some people only open other computers in this app.
async function checkTools() {
  if (store.get('cdash-tools-dismissed')) return;
  const { missing } = await api('/api/hostinfo');
  const has = cmd => !missing.includes(cmd);
  if (has('tmux') && (has('claude') || (has('node') && (has('codex') || has('opencode'))))) return;
  await showSetup('tools', 'Launching a session here needs tmux and at least one coding tool. Tick the ones you want, then paste the command into a terminal.');
  agentChecked = $('#setup').open;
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
if (pageMode === 'bundled') hostPlatform().then(p => {
  const row = $('#agent-update');
  row.hidden = false;
  if (SHELL[p]) return;
  row.title = row.parentElement.lastChild.data = 'Install coding tools';
  row.setAttribute('aria-label', row.title);
  row.onclick = () => showSetup('tools', 'Tick the coding tools you want on this computer, then paste the command into a terminal.', true);
});

function markConnected() {
  setupDismissed = false;
  // The other dialogs are not about a lost connection, so reconnecting (which the
  // paste itself causes) must not close them under the user.
  const dlg = $('#setup');
  if (dlg.open && dlg.dataset.mode === 'down') dlg.close();
}

$('#setup-close').innerHTML = ICONS.x;
$('#setup-close').onclick = () => {
  setupDismissed = true;
  if ($('#setup').dataset.mode === 'tools') store.set('cdash-tools-dismissed', '1');
  $('#setup').close();
};
$('#setup-tools').onchange = showSetupScript;
$('#setup-retry').onclick = () => {
  if ($('#setup').dataset.mode === 'tools') agentChecked = false; // look again: it comes back while something is missing
  $('#setup').close();
  poll();
};
$('#setup').addEventListener('close', syncUpdateDot);
$('#setup-copy').onclick = async () => {
  const text = $('#setup-script').textContent;
  try {
    await navigator.clipboard.writeText(text);
    toast(`Copied \u2014 paste it into ${SHELL[host] || 'a terminal'}`);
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

// Whether that is open which has this key in the history.
const over = key => ({ term, browser: browserView, site: cdashSites.isOpen(), menu: !moreMenu.hidden || !$('#popup').hidden, panel: $('#panel.on') })[key] ?? dialogs[key]?.open;
// What opening something else would throw away: edited settings, a question for the side sheet that was not asked yet, a pairing code, a new name, and a folder typed for a new session.
const unsaved = () => typed() || ($('#chat-settings').open && cdashMenu.dirty()) || ($('#chat-sheet').open && !!$('.chat-aside-q:enabled')?.value.trim())
  || ($('#remote').open && !!$('#remote-body input')?.value.trim()) || (renameDlg.open && $('#rename-name').value.trim() !== renaming.name);
// Before cdashHome.start: on Back the view has closed by the time home.js looks.
cdashSites.start({ api, toast, popup: cdashPopup, askPort, openExternal, pageMode, platform: hostPlatform, transition: leave });
cdashHome.start({ api, toast, openNew, openChat, closeChat, openTerm, openBrowser, poll, endSearch, findMore, over, unsaved, pickHtml, resumePayload, openRename, copy: copyText, stale, told: paintBars, tooShort: cdashChat.tooShort });
poll();

// Press and hold: a session, in the list or as the title of its chat, gives its ID, and the plus the favorite folders.
let holdTimer, heldLong = false, lifted = () => {}, rolled = -Infinity;
const HOLDS = '[data-copy], #new-fab';
// Many browsers let only a tap copy, and a finger makes one when it leaves the glass: a refused copy is tried again then.
async function copyHeld(text) {
  const lift = new Promise(done => { lifted = done; });
  if (await tryCopy(text)) return toast('Session ID copied');
  await lift;
  copyText(text);
}
for (const type of ['touchend', 'touchcancel']) document.addEventListener(type, () => lifted());
$('#home').addEventListener('scroll', () => { rolled = performance.now(); }, { passive: true });
document.body.addEventListener('pointerdown', e => {
  clearTimeout(holdTimer);
  heldLong = false;
  const t = e.button === 0 && performance.now() - rolled > 150 && e.target.closest(HOLDS); // not the finger that stops a moving list
  if (t) holdTimer = setTimeout(() => { heldLong = true; if (t.dataset.copy) copyHeld(t.dataset.copy); else openFavorites(); }, 500);
});
// A tap there opens something, the end of a hold does not.
document.body.addEventListener('click', e => { if (heldLong && e.detail) e.stopPropagation(); heldLong = false; }, true);
// A scroll ends in pointercancel, so scrolling past a title never copies.
for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, () => clearTimeout(holdTimer));
document.addEventListener('pointerup', e => { if (e.pointerType !== 'touch') lifted(); });
document.addEventListener('pointerout', e => { if (e.target.closest?.(HOLDS) !== e.relatedTarget?.closest?.(HOLDS)) clearTimeout(holdTimer); }); // the mouse slid off it
// Touch browsers open a menu or select the word on a long press.
document.body.addEventListener('contextmenu', e => { if (e.target.closest(HOLDS)) e.preventDefault(); });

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
  openExternal(a.href);
});
function openExternal(url) {
  // `invoke` throws synchronously when the IPC is missing, so the rejection
  // path alone would not catch it.
  try {
    invoke('open_external', { url })
      .catch(err => toast(String(err?.message ?? err)));
  } catch (err) {
    toast(String(err?.message ?? err));
  }
}

})();
