/* Which view the page paints first: the landing page for strangers, "My computers" for someone
   signed in, returning from a sign-in, or on the way to opening a computer. No DOM required, so
   `node --test` can load it; in the page it runs from the head, before anything is drawn. */
(function (g) {
  // A Supabase session lives under `sb-<ref>-auth-token`, sometimes split into `.0`, `.1` parts.
  // The PKCE code verifier (`sb-<ref>-auth-token-code-verifier`) is not a session.
  const SESSION = /^sb-.+-auth-token(?:\.\d+)?$/;

  const hasSession = keys => (keys || []).some(k => SESSION.test(k));

  /* 'landing' or 'app' from what is readable before the first paint. A missing value reads as
     none: only what is there counts. */
  function viewFor({ path, search, keys, pending } = {}) {
    const q = new URLSearchParams(search || '');
    if (q.has('code')) return 'app'; // back from Google or GitHub with a sign-in
    if (path === '/open' && q.has('host')) return 'app'; // on the way to a computer
    if (pending) return 'app'; // an open that waits for a sign-in
    return hasSession(keys) ? 'app' : 'landing';
  }

  /* Reads the storage (which a strict browser may block) and sets the view on <html>. */
  function apply(doc, loc, win) {
    let keys = [];
    let pending = null;
    try {
      keys = Object.keys(win.localStorage);
      pending = win.sessionStorage.getItem('cdash-open');
    } catch { /* a browser that blocks storage still gets the landing page */ }
    doc.documentElement.dataset.view = viewFor({ path: loc.pathname, search: loc.search, keys, pending });
  }

  g.cdashBoot = { viewFor, apply, hasSession };
  if (typeof document !== 'undefined') apply(document, location, window);
})(globalThis);
