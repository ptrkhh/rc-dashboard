/* Poll-interval decision logic, deliberately free of DOM so node --test can
   exercise it. Loaded as a classic script by index.html; the IIFE form makes
   the same file a valid side-effect ES module under node --test. */
(function (g) {
  // The first is the wait while all is well. After a failure the next try comes soon, then
  // backs off to 30 s: a page that lost its connection finds it again without a reload.
  const LADDER = [60000, 2000, 5000, 10000, 30000];
  g.cdashBackoff = {
    initial: () => ({ i: 0, halted: false }),
    next(state, outcome) {
      if (outcome === 'ok') return { i: 0, halted: false };
      if (state.halted) return { ...state };
      if (outcome === 'auth') return { i: 0, halted: true };
      return { i: Math.min(state.i + 1, LADDER.length - 1), halted: false };
    },
    delay: state => LADDER[state.i],
    /* The halt rule lived inline in app.js where no test could see it. Only
       401/403 are terminal — the user must act. Throttling (429) and every
       other failure are transient and must back off, never halt. */
    outcomeFor: status => (status === 401 || status === 403 ? 'auth' : 'fail'),
    /* A 401 means the account session behind the relay ended: one reload lets the
       relay ask for a new sign-in. A second 401 within a minute of that reload means
       signing in did not help, and another reload would only loop. */
    reloadFor: (status, lastReloadAt, now) =>
      status !== 401 ? null : lastReloadAt != null && now - lastReloadAt < 60000 ? 'refused' : 'reload',
  };
})(typeof globalThis === 'undefined' ? this : globalThis);
