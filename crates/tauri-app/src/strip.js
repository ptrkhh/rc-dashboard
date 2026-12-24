/* The server tabs, so there is always a way between the person's computers:
   in the panel under the dashboard's title (public/home/panel.js), in the
   header (.topbar-actions) of an older dashboard, else in a dark "‹ Servers"
   bar on top of the page. The app runs it after each page load, with the
   placeholder on the last line replaced by the strip's data as a JSON string. */
(function (cdash) {
  const bundled = cdash.bundled;

  /* One link per tab. The current tab's click does nothing, its page is already
     open. This device stays a live link: on the app's page its dashboard may be
     hidden behind the servers dialog. No innerHTML: the names come from the account. */
  function tabLink(t) {
    const a = document.createElement('a');
    a.href = t.id === 'local' ? bundled + '#local' : bundled + '#open=' + encodeURIComponent(t.id);
    a.textContent = t.name;
    if (t.id === cdash.current) {
      a.setAttribute('aria-current', 'page');
      if (t.id !== 'local') a.addEventListener('click', e => e.preventDefault());
    }
    return a;
  }

  /* The look approved in the mock: the dashboard's .picker-tabs (style.css:550-561), a little shorter. */
  const HOST =
    ':host{display:flex;flex:1 1 0;min-width:0;justify-content:flex-end}' +
    /* On a phone the tabs take their own row under the logo and ⋯ (.topbar wraps: home/home.css). */
    '@media (max-width:560px){:host{order:1;flex-basis:100%;justify-content:flex-start}}';
  const TABS =
    '.tabs{display:flex;gap:2px;width:fit-content;max-width:100%;box-sizing:border-box;padding:3px;' +
    'overflow-x:auto;white-space:nowrap;scrollbar-width:none;' +
    'background:var(--surface-2,#ece9df);border:1px solid var(--border,#e7e4d8);border-radius:var(--r-md,10px);' +
    'font:500 var(--fs-md,13px) var(--font-ui,system-ui,sans-serif)}' +
    '.tabs::-webkit-scrollbar{display:none}' +
    '.tabs a{display:flex;align-items:center;min-height:28px;padding:0 12px;border-radius:var(--r-sm,6px);' +
    'color:var(--text-muted,#6f6d64);text-decoration:none}' +
    '.tabs a:hover{color:var(--text,#1f1e1d)}' +
    '.tabs a[aria-current]{background:var(--surface,#fff);color:var(--text,#1f1e1d);font-weight:600;box-shadow:var(--shadow-sm,0 1px 2px rgba(0,0,0,.08))}' +
    ':host-context([data-theme="dark"]) .tabs a[aria-current]{background:var(--surface-hover,#2a2926)}' +
    '.tabs a:focus-visible{outline:2px solid var(--accent,#d97757);outline-offset:-2px}';
  const BAR =
    '.bar{display:flex;gap:12px;align-items:center;padding:6px 12px;font:14px system-ui,sans-serif;' +
    'background:#1f2937;color:#e5e7eb}a{color:#93c5fd;text-decoration:none}a:focus-visible{outline:2px solid #93c5fd}';

  function add() {
    if (globalThis.cdashPanel) return globalThis.cdashPanel.servers(cdash);
    if (document.getElementById('cdash-strip')) return;
    const actions = document.querySelector('header.topbar')?.querySelector(':scope > .topbar-actions');
    if (actions && !cdash.tabs.length) return; // a dashboard with no tabs gets nothing, as today
    let local = null;
    const nav = document.createElement('nav');
    nav.className = 'tabs';
    nav.setAttribute('aria-label', 'Servers');
    nav.append(...cdash.tabs.map(t => {
      const a = tabLink(t);
      if (t.id === 'local') local = a;
      return a;
    }));
    const host = document.createElement('div');
    host.id = 'cdash-strip';
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    root.append(style);
    if (actions) {
      // The tabs only. Host rules apply only here; the fallback bar keeps its full-width placement.
      style.textContent = HOST + TABS;
      root.append(nav);
      actions.before(host);
    } else {
      host.style.cssText = 'display:block;position:relative;z-index:2147483647';
      style.textContent = TABS + BAR;
      const bar = document.createElement('nav');
      bar.className = 'bar';
      bar.setAttribute('aria-label', 'RC Dashboard');
      const back = document.createElement('a');
      back.href = bundled + '#servers';
      back.textContent = '‹ Servers';
      bar.append(back);
      if (cdash.tabs.length) bar.append(nav);
      else {
        const where = document.createElement('span');
        where.textContent = location.host;
        bar.append(where);
      }
      root.append(bar);
      // In the flow, above the page, so it pushes the page down instead of covering it.
      (document.body || document.documentElement).prepend(host);
    }
    // On the app's page This device is marked only while its dashboard is what the page shows:
    // the servers dialog's open attribute clears the mark and closing restores it.
    const dlg = local && cdash.current === 'local' && document.getElementById('servers');
    if (dlg) {
      const sync = () => {
        if (dlg.open) local.removeAttribute('aria-current');
        else local.setAttribute('aria-current', 'page');
      };
      sync(); // once on insertion, in case the dialog is already open
      new MutationObserver(sync).observe(dlg, { attributes: true, attributeFilter: ['open'] });
    }
    // The row scrolls sideways with no scrollbar, so bring the marked tab into view (a detached node would not scroll).
    nav.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', add, { once: true });
  else add();
})(__CDASH__);
