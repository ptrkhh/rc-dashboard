/* A site that runs on the computer, over the whole window. Its frame stays loaded after ×. Same IIFE shape as chat/store.js. */
(function (g) {
  // All a site may do here. It may not move the whole window.
  const SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads';
  const doc = g.document, $ = id => doc.getElementById(id);
  const view = $('site'), title = $('site-title'), status = $('site-status'), frames = $('site-frames');
  const sites = new Map();  // port → { frame, name, url, direct }: what is still loaded
  let shown = null;         // { port, name } of the view, a new one for every open: a late answer sees that it is late
  let opener, inApp = false, api, toast, popup, askPort, openExternal, pageMode, transition;

  const here = ({ pageMode, hostname, viaRelay }) => pageMode === 'bundled' || ['localhost', '127.0.0.1', '[::1]'].includes(hostname) || Boolean(viaRelay);
  const isOpen = () => shown !== null;
  const loaded = () => [...sites].map(([port, s]) => ({ port, name: s.name }));

  // Whether the site answers this browser with its cookie. On this machine (`direct`) a browser may not
  // know the name. Through the relay it may wait for a place, without a limit unless `within` sets one.
  async function ping(url, direct, within) {
    try {
      const res = await g.fetch(`${url}.cdash/ping`, { credentials: 'include', signal: direct ? g.AbortSignal?.timeout?.(3000) : within });
      return (await res.json()).ok === true;
    } catch { return false; }
  }

  // On the own page of the macOS and Linux apps, WebKit keeps a site's cookies only at a port of its own.
  const address = (port, within) => api('/api/sites/open', { port, ...(g.location?.protocol === 'tauri:' && { own_port: true }) }, within);

  // A new code, swapped for the cookie in the background so that it stays out of the history, and whether the cookie was kept.
  async function signIn(port, within) {
    const at = await address(port, within);
    let ok = false;
    if (at.url) try {
      await g.fetch(at.enter, { mode: 'no-cors', credentials: 'include', signal: within });
      ok = await ping(at.url, at.direct, within);
    } catch {}
    return { ...at, ok };
  }

  // A restart of the agent ends the sites' sessions. Each site that no longer answers gets a new code, so it
  // carries on without a reload. One that answers is not asked for: the agent would probe it, which it logs.
  let renewing = null;
  function renew() {
    return renewing ??= Promise.all([...sites].map(async ([port, site]) => {
      const within = g.AbortSignal?.timeout?.(30000);  // for all of it: a connection that died would hold back every later renewal
      try { if (!await ping(site.url, site.direct, within) && sites.get(port) === site) await signIn(port, within); } catch {}  // silent, and the others still get theirs
    })).finally(() => { renewing = null; });
  }

  function show(port, name) {
    if (!shown) {
      opener = doc.activeElement;
      g.history.pushState({ ...g.history.state, site: port }, '');  // Back closes the view, after the site's own pages
    }
    shown = { port, name };
    const kept = sites.get(port);
    for (const [p, s] of sites) s.frame.hidden = p !== port;
    title.textContent = `${name} · ${port}`;
    status.textContent = sites.has(port) ? '' : 'Opening…';
    view.hidden = false;
    if (kept) {
      kept.name = kept.frame.title = name;
      nudge(kept.frame);
    }
    $('site-close').focus({ preventScroll: true });
    return shown;
  }

  // A frame that was `display: none` gets no resize when it is back, and JupyterLab stays collapsed without one.
  function nudge(frame) {
    frame.style.height = 'calc(100% - 1px)';
    g.requestAnimationFrame(() => g.requestAnimationFrame(() => { frame.style.height = ''; }));
  }

  function hide() {
    if (!shown) return;
    shown = null;
    // Still on its empty page: the first one would load on the step under the view, and a later × would take the site back to it.
    for (const [port, { frame }] of sites) if (frame.contentDocument) { frame.remove(); sites.delete(port); }
    const back = opener;
    transition(() => {
      if (shown) return;  // opened again before the last picture was taken
      view.hidden = true;
      back?.focus?.({ preventScroll: true });
    });
  }

  // A site's own pages are in this history too, so home.js counts only the dashboard's steps.
  function leave() {
    if (shown) g.cdashHome.back();
  }

  function newTab(url) {
    if (pageMode !== 'web') return openExternal(url);  // an app has no tabs
    const tab = g.open(url, '_blank');
    if (tab) tab.opener = null;
    else toast('Your browser blocked the new tab.', { label: 'Open', run: () => g.open(url, '_blank', 'noopener') });
  }

  async function open(port, name) {
    if (!$('term').hidden || !$('browser').hidden) return;  // one overlay at a time
    if (pageMode !== 'web' && !inApp) {
      try { const at = await address(port); openExternal(at.direct ?? at.enter); } catch (e) { toast(e.message); }
      return;
    }
    const mine = show(port, name);  // before anything is awaited: a menu takes its own step back on a timer, and would take this one
    let at;
    try { at = await signIn(port); } catch (e) { at = { refused: e.message }; }
    if (shown !== mine || sites.has(port)) return;  // closed meanwhile, or the site is there and keeps what it has
    if (!at.ok) {
      leave();
      if (at.direct) return newTab(at.direct);  // where it cannot be framed, such as Safari on localhost
      return toast(at.refused ?? 'The site could not be opened.');
    }
    const frame = doc.createElement('iframe');
    frame.setAttribute('sandbox', SANDBOX);
    frame.setAttribute('allow', 'clipboard-write; fullscreen');
    frame.title = name;
    frame.onload = () => { if (shown?.port === port) status.textContent = ''; };
    frame.src = at.url;
    sites.set(port, { frame, name, url: at.url, direct: at.direct });
    frames.append(frame);
  }

  async function reload() {
    const mine = shown, site = mine && sites.get(mine.port);
    if (!mine) return;
    if (!site) return open(mine.port, mine.name);  // still "Opening…": start over
    let at;
    try { at = await signIn(mine.port); } catch (e) { at = { refused: e.message }; }
    if (shown !== mine) return;
    if (!at.ok) return toast(at.refused ?? 'The site could not be opened.');
    site.frame.contentWindow.location.replace(at.url);  // a new element would drop unsaved work without the site asking
  }

  async function out() {
    if (!shown) return;
    const web = pageMode === 'web';
    const tab = web ? g.open('', '_blank') : null;  // at once: after the request the browser would block it
    if (tab) tab.opener = null;
    try {
      const at = await address(shown.port);
      const url = at.enter ?? at.direct;
      if (tab) tab.location = url;
      else newTab(url);
    } catch (e) { tab?.close(); toast(e.message); }
  }

  // The empty page first, so a site that asks about unsaved work can ask. Only that page is the dashboard's own.
  function shut(port) {
    const { frame } = sites.get(port);
    frame.onload = () => { if (frame.contentDocument) { frame.remove(); sites.delete(port); } };
    frame.contentWindow.location.replace('about:blank');
  }

  function typed(text, done) {
    const port = /^\s*\d{1,5}\s*$/.test(text) ? Number(text) : 0;
    if (port < 1 || port > 65535) return toast('A port is a number from 1 to 65535');
    done();  // first: the dialog gives the focus back to the button, and the view remembers that one
    open(port, sites.get(port)?.name ?? `Port ${port}`);
  }

  // `still` says whether the answer is wanted where the user is by then.
  async function menu(session, anchor, still = () => true) {
    if (anchor.getAttribute('aria-busy')) return;
    anchor.setAttribute('aria-busy', 'true');
    let found;
    try {
      found = await api(`/api/sites?name=${encodeURIComponent(session)}`, undefined, g.AbortSignal?.timeout?.(30000));
      await g.cdashHome.settled();  // the menu this was tapped in may still be taking its step back
    }
    catch (e) { return toast(e.message); }
    finally { anchor.removeAttribute('aria-busy'); }
    if (!still()) return;
    const item = ({ port, name }) => ({ label: `${name}  ${port}`, run: () => open(port, name) });
    const rows = [
      // The found name wins: another project's site may have the port by now. The loaded page stays, for its unsaved work.
      ...loaded().map(s => ({ ...item(found.sites.find(f => f.port === s.port) ?? s), also: { label: 'Close', run: () => shut(s.port) } })),
      ...found.sites.filter(s => !sites.has(s.port)).map(item),
    ];
    const device = found.scope === 'device';
    popup.open(anchor, [
      ...(device && rows.length ? [{ note: 'Sites on this device' }] : []),
      ...(rows.length ? rows : [{ note: `No sites running ${device ? 'on this device' : 'in this project'}` }]),
      { label: 'Other port…', run: () => askPort(typed) },
    ]);
  }

  function start(d) {
    ({ api, toast, popup, askPort, openExternal, pageMode, transition } = d);
    // An app from before sites does not say its platform to a computer's page: there a site opens in the system browser.
    if (pageMode !== 'web') d.platform().then(p => { inApp = p !== 'unknown'; });
    $('site-back').onclick = () => g.history.back();
    $('site-reload').onclick = reload;
    $('site-out').onclick = out;
    $('site-close').onclick = leave;
    g.addEventListener('popstate', () => { if (!g.history.state?.site) hide(); });
  }

  g.cdashSites = { here, start, menu, open, isOpen, leave, loaded, renew };
})(typeof globalThis === 'undefined' ? this : globalThis);
