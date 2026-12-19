/* A "‹ Servers" strip on a computer's pages that are not its dashboard (an
   error page, a sign-in on the way), so there is always a way back to the
   server list. The app runs it after each page load, with the placeholder on
   the last line replaced by the strip's data as a JSON string. */
(function (cdash) {
  const bundled = cdash.bundled;
  function add() {
    if (document.querySelector('meta[name="cdash-dashboard"]') || document.getElementById('cdash-strip')) return;
    const host = document.createElement('div');
    host.id = 'cdash-strip';
    host.style.cssText = 'display:block;position:relative;z-index:2147483647';
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent =
      '.bar{display:flex;gap:12px;align-items:center;padding:6px 12px;font:14px system-ui,sans-serif;' +
      'background:#1f2937;color:#e5e7eb}a{color:#93c5fd;text-decoration:none}a:focus-visible{outline:2px solid #93c5fd}';
    const bar = document.createElement('nav');
    bar.className = 'bar';
    bar.setAttribute('aria-label', 'RC Dashboard');
    const back = document.createElement('a');
    back.href = bundled + '#servers';
    back.textContent = '‹ Servers';
    const where = document.createElement('span');
    where.textContent = location.host;
    bar.append(back, where);
    root.append(style, bar);
    // In the flow, above the page, so it pushes the page down instead of covering it.
    (document.body || document.documentElement).prepend(host);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', add, { once: true });
  else add();
})(__CDASH__);
