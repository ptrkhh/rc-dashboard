/* The agent's word that something changed (/api/live), and how often the page may
   ask because of it. No DOM, so node --test can drive it with its own clock. */
(function (g) {
  const LADDER = [1000, 2000, 5000, 10000];
  const steady = () => performance.now();  // Date.now() jumps when the clock is set

  // Many calls, one `run`: `wait` after the first, `gap` between two starts, never two at a time.
  function batch(run, { wait = 150, gap = 1000, now = steady, setTimeout = g.setTimeout } = {}) {
    let last = -Infinity, due = false, busy = false;
    const arm = () => setTimeout(go, Math.max(wait, last + gap - now()));
    function go() {
      due = false; busy = true; last = now();
      run().finally(() => { busy = false; if (due) arm(); });
    }
    return function soon() {
      if (due) return;
      due = true;
      if (!busy) arm();
    };
  }

  // `sync()` dials or closes as `visible()` says: call it once the agent is known to have the route, and whenever that changes.
  function start({ url, dial, onChange, visible, setTimeout = g.setTimeout, clearTimeout = g.clearTimeout }) {
    let turn = 0;  // a dial that was stopped finds a newer one here, and gives up
    let ws = null, timer = null, step = 0, busy = false;

    function stop() {
      turn++; busy = false;
      clearTimeout(timer);
      ws?.close();
      ws = null;
    }

    async function connect() {
      const mine = ++turn;
      let opened = false;
      busy = true;
      clearTimeout(timer);
      const lost = () => {
        if (mine !== turn) return;
        ws = null; busy = false;
        clearTimeout(timer);
        timer = setTimeout(connect, LADDER[step]);
        step = Math.min(step + 1, LADDER.length - 1);
        if (opened) onChange();
      };
      try {
        const to = await url();
        if (mine !== turn) return;
        ws = dial(to);
      } catch { return lost(); }
      ws.onopen = () => {
        opened = true;
        timer = setTimeout(() => { step = 0; }, LADDER.at(-1));  // not at once: some sockets open only to close
      };
      // The first one comes on opening, and counts: it stands for what changed since the page last asked.
      ws.onmessage = e => { if (JSON.parse(e.data).t === 'changed') onChange(); };
      ws.onclose = lost;
    }

    function sync() {
      if (!visible()) stop();
      else if (!busy) connect();
    }

    return { sync, stop };
  }

  g.cdashLive = { batch, start };
})(typeof globalThis === 'undefined' ? this : globalThis);
