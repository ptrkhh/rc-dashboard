/* The "My computers" page's own logic. No DOM and no network, so `node --test` can load it.
   A classic script loaded before app.js. */
(function (g) {
  const TEN_MINUTES = 10 * 60 * 1000;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const LABEL = /^[a-z0-9]{10}$/; // an address: 10 characters of a-z and 0-9
  // A path on the computer itself: one `/`, then not another `/` or a `\` (browsers read it as `/`),
  // and no control characters (browsers drop tabs and newlines inside it) and no `\` anywhere.
  const PATH = /^\/(?![/\\])[^\u0000-\u001f\u007f-\u009f\\]*$/;

  const plural = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  function ago(ms) {
    const minutes = Math.floor(ms / 60000);
    if (minutes < 60) return plural(minutes, 'minute');
    if (minutes < 24 * 60) return plural(Math.floor(minutes / 60), 'hour');
    return plural(Math.floor(minutes / (24 * 60)), 'day');
  }

  /* What the list says about a computer. `reachable` is whether the computer itself just answered. */
  function stateLabel(c, reachable, nowMs) {
    if (reachable) return 'Online';
    const seen = Date.parse(c.last_seen);
    // Just linked: the tunnel is not up yet, so there is no last_seen.
    if (Number.isNaN(seen)) return nowMs - Date.parse(c.created_at) <= TEN_MINUTES ? 'Connecting' : 'Offline, not seen yet';
    if (nowMs - seen <= TEN_MINUTES) return 'Connecting';
    return `Offline, last seen ${ago(nowMs - seen)} ago`;
  }

  const safeNext = n => (typeof n === 'string' && PATH.test(n) ? n : '/');

  /* The open that `/open?host=<computer id>&next=<path>` asks for: a computer id and a path on it,
     or null. Anything else in `next` becomes `/`. */
  function pendingOpen(search) {
    const q = new URLSearchParams(search);
    const host = q.get('host');
    if (!UUID.test(host || '')) return null;
    return { host: host.toLowerCase(), next: safeNext(q.get('next')) };
  }

  /* Where "Open" goes: the computer's own address, from the account service, with the one-time code.
     null when the address is not an address, so a hostile value cannot steer the browser. */
  function openUrl(address, code, next, host) {
    if (!LABEL.test(address) || typeof code !== 'string') return null;
    return `https://${address}.${host}/auth/account?${new URLSearchParams({ code, next: safeNext(next) })}`;
  }

  function healthUrl(address, host) {
    return LABEL.test(address) ? `https://${address}.${host}/api/health` : null;
  }

  /* Where a tap on a computer in the list goes: its own front door. With no session there, the
     computer sends the browser to `/open`. null when the address is not an address. */
  function computerUrl(address, host) {
    return LABEL.test(address) ? `https://${address}.${host}/` : null;
  }

  /* A name is text somebody else chose. */
  function renderName(el, name) {
    el.textContent = String(name);
  }

  const DOWN = "The account service can't be reached.";
  const GENERIC = 'Something went wrong. Try again in a moment.';
  const WORDS = {
    not_yours: "This computer isn't in your account.",
    cap_computers: 'This account already has 20 computers. Remove one to add another.',
    cap_codes: 'This account already has 5 unused codes. Use one, or wait up to 10 minutes for one to run out.',
    bad_name: "That name can't be used. Give it at least one character, and no control characters.",
  };

  /* An answer from the account service (supabase-js's `{ data, error, status }`) as null when it is
     fine, `{ signedOut: true }` when this sign-in has ended, or `{ text }`, one plain sentence
     (`down` too when the service could not be reached). The raw error is never shown. */
  function explain(res) {
    const said = res.data && res.data.error;
    const e = res.error;
    if (!said && !e) return null;
    const status = res.status ?? (e && e.status) ?? 0;
    if (said === 'signed_out' || (e && status === 401)) return { signedOut: true };
    if (said) return { text: WORDS[said] || GENERIC };
    if (e.code === '23514') return { text: WORDS.bad_name };
    // No answer at all, or the service itself failing.
    if (status === 0 || status >= 500) return { text: DOWN, down: true };
    return { text: GENERIC };
  }

  g.cdashPage = { stateLabel, pendingOpen, renderName, openUrl, healthUrl, computerUrl, explain, GENERIC, DOWN };
})(typeof globalThis === 'undefined' ? this : globalThis);
