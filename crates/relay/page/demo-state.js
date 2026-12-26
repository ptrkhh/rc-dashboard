// The landing page demo's made-up sessions and what happens to them. No drawing: demo.js does that.
// list() tells of them as the agent does, so that the dashboard's own code can draw them.
(() => {
  const EFFORTS = [['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'xHigh'], ['max', 'Max']], VARIANTS = [['', 'Default'], ['high', 'high']];
  const MODELS = [
    ['Claude', 'Sonnet', 'Claude Sonnet 5.6'], ['Claude', 'Opus', 'Claude Opus 5.6'], ['Claude', 'Haiku', 'Claude Haiku 5.5'], ['Claude', 'Fable', 'Claude Fable 5.2'],
    ['Codex', 'gpt-6.1-sol', 'Codex: GPT-6.1-Sol'], ['Codex', 'gpt-6-luna', 'Codex: GPT-6-Luna'], ['OpenCode', 'big-pickle', 'OpenCode: Big Pickle'], ['Terminal', '', 'Terminal'],
  ];
  const effortsFor = agent => agent === 'Terminal' ? [] : agent === 'OpenCode' ? VARIANTS : EFFORTS;
  const effortLabel = (agent, effort) => agent === 'OpenCode' ? effort && `Variant: ${effort}` : (EFFORTS.find(x => x[0] === effort) || [])[1];
  const HOME = '/home/dev/projects';
  const FOLDERS = {
    home: ['api-gateway', 'data-pipeline', 'docs-site', 'infra', 'mobile-app', 'storefront'], homeHidden: ['.dotfiles'],
    inside: ['docs', 'src', 'tests'], insideHidden: ['.git'], recents: ['storefront', 'mobile-app', 'api-gateway'],
  };
  const FAVORITES = ['mobile-app', 'storefront'];
  const ANIMALS = ['penguin', 'tiger', 'parrot', 'dolphin', 'goose', 'zebra'];
  const PROVIDER = { Codex: 'codex', OpenCode: 'opencode', Terminal: 'terminal' };
  const ago = min => Date.now() - min * 6e4, HOUR = 60, DAY = 24 * HOUR;
  const me = t => ['me', t], say = t => ['say', t], did = t => ['did', t], busy = t => ['busy', t];

  function create({ wait, changed, named, finished }) {
    const running = [
      { title: 'panda', name: 'Checkout postcode validation', project: 'storefront', agent: 'Claude', model: 'Opus', effort: 'high', git: { branch: 'feat/checkout', dirty: 3 }, working: true, web: true, since: ago(4),
        peek: 'Postcode validation is in. Running the checkout tests before I touch the payment step.',
        todo: ['Find where checkout validates fields', 'Add UK and US postcode rules', 'Show the error under the field', 'Run the checkout tests', 'Check the payment step'], done: 3,
        diff: [['src/checkout/useCheckoutForm.ts', '+6 −0', ['@@ -18,4 +18,10 @@ const rules = {', '   email: isEmail,', '+  postcode: (v, country) =>', '+    country === "GB" ? UK.test(v)', '+      : US_ZIP.test(v),', '   city: required,']], ['src/checkout/Form.tsx', '+2 −1', ['@@ -41,3 +41,4 @@', '-  <Input {...postcode} />', '+  <Input {...postcode} invalid={!!error} />', '+  {error && <FieldError>{error}</FieldError>}']]],
        log: [me('What’s left before checkout v2 can ship?'), say('Three things: postcode validation, Apple Pay on Safari, and a test for expired cards. Want me to start with validation?'), me('Yes. UK and US formats, with the error shown right under the field.'), say('On it. First I’ll find where checkout validates its fields.'), did('Searched validate'), did('Read 2 files'), say('Validation lives in `useCheckoutForm`. I’ll add a `postcode` rule there for UK and US formats.'), did('Edited useCheckoutForm.ts +6 −0'), did('Edited Form.tsx +2 −1'), busy('npm test -- checkout')] },
      { title: 'koala', name: 'Save posts offline', project: 'mobile-app', agent: 'OpenCode', model: 'big-pickle', effort: '', git: { branch: 'offline-drafts' }, working: false, since: ago(6),
        peek: 'Drafts only live in memory today. Where should offline drafts be stored? I need your call before I build sync.',
        ask: { head: 'Offline drafts', q: 'Where should offline drafts be stored?', opts: [['SQLite (recommended)', 'Survives restarts and app updates.'], ['Plain files', 'One JSON file per draft. Simplest to build.']] },
        log: [me('Add pull to refresh to the feed.'), say('Done. Pulling down reloads the feed, and the new test passes.'), me('Add a light haptic tap to it.'), say('Added, on phones that support it.'), me('Let people keep writing posts offline and sync them when they’re back online.'), say('I’ll start with how drafts are saved today.'), did('Searched saveDraft'), did('Read 2 files'), say('Drafts only live in memory right now, so they vanish when the app closes. Before I build sync I need one decision from you.')] },
      { title: 'fox', name: 'Rate limits on every route', project: 'api-gateway', agent: 'Codex', model: 'gpt-6.1-sol', effort: 'high', git: { branch: 'main', ahead: 2 }, working: true, since: ago(12),
        peek: 'Rate limiting now covers every route. Writing a burst-traffic test next.',
        diff: [['src/limits.ts', '+3 −1', ['@@ -7,3 +7,5 @@', '-export const limit = perRoute(["/login"]);', '+export const limit = perRoute(ALL_ROUTES, {', '+  burst: 20, perMinute: 120,', '+});']]],
        log: [me('Add rate limiting to every route.'), did('Read 4 files'), did('Edited limits.ts +3 −1'), say('Rate limiting now covers every route. Writing a burst-traffic test next.'), busy('npm test -- limits')] },
      { title: 'Gift card refunds', project: 'storefront', agent: 'Claude', model: 'Sonnet', effort: 'medium', git: { branch: 'gift-cards', ahead: 1 }, working: false, web: true, since: ago(38),
        peek: 'Refunds now go back to the gift card first. All 14 refund tests pass.',
        log: [me('Refunds should go back to the gift card first, then to the bank card.'), did('Read 3 files'), did('Edited refunds.ts +18 −7'), did('Ran npm test -- refunds'), say('Refunds now go back to the gift card first. All 14 refund tests pass.')] },
    ];
    const old = [
      { title: 'Ship release 2.4', project: 'storefront', agent: 'Claude', model: 'Opus', effort: 'high', branch: 'release/2.4', ts: ago(21 * DAY), pinned: true, summary: 'Prepare release 2.4 of the storefront app, covering payments, emailed receipts and the listings for both app stores. Payments and receipts are merged. The Android listing still needs new screenshots before it can be submitted.', next: 'Payments and receipts are merged. The Android listing still needs new screenshots. Shall I take them?' },
      { title: 'Easier start guide', project: 'docs-site', agent: 'Claude', model: 'Sonnet', effort: 'medium', branch: 'main', ts: ago(3 * HOUR), summary: 'Make the documentation site friendlier for newcomers. Rewrote the getting-started guide around a five-minute first project and added a copy button to every code block. Nobody has read the new guide on a phone yet.', next: 'The new guide builds cleanly. It still needs a read on a phone before we publish.' },
      { title: 'Staging to Postgres 17', project: 'infra', agent: 'OpenCode', model: 'big-pickle', effort: '', branch: 'pg-17', ts: ago(3 * DAY), summary: 'Move the staging database from Postgres 15 to 17 without losing data. Staging now runs Postgres 17 and one nightly run has passed. Production has not been migrated yet.', next: 'Staging has been stable since. Shall I rehearse the rollback before production?' },
      { title: 'Keep failed exports', project: 'data-pipeline', agent: 'Codex', model: 'gpt-6.1-sol', effort: 'low', branch: 'main', ts: ago(12 * DAY), summary: 'Stop the nightly export from silently dropping batches when the warehouse connection times out. Failed batches now retry three times, and anything still failing is kept with its error.', next: 'Retries are in place. Want an alert for batches that still fail after three tries?' },
    ];
    let pet = 0, count = 0;
    for (const s of [...running, ...old]) Object.assign(s, { id: `s${++count}`, dir: `${HOME}/${s.project}` });
    const drop = (list, s) => { const i = list.indexOf(s); if (i >= 0) list.splice(i, 1); };
    const cancel = s => { s.turn = (s.turn || 0) + 1; };
    // As in the app it is on the list at once, and can be opened a moment later.
    const start = s => {
      running.unshift(Object.assign(s, { starting: true, since: Date.now() })); changed(s);
      wait(900).then(() => { s.starting = false; changed(s); });
      return s;
    };
    const words = s => [s.title, s.project, s.agent, s.model, s.branch || s.git?.branch, s.summary, ...(s.log || []).map(l => l[1])].join(' ').toLowerCase();

    // Ends whatever the session was running, then adds the replies one by one. False if it was cut off.
    async function reply(s, ...items) {
      cancel(s); const mine = s.turn; s.working = true; s.since = Date.now(); changed(s);
      for (const i of items) { await wait(900); if (s.turn !== mine) return false; s.log = s.log.filter(l => l[0] !== 'busy'); s.log.push(i); if (i[0] === 'say') s.peek = i[1]; changed(s); }
      Object.assign(s, { working: false, seen: false, since: Date.now() });
      if (s.name && s.log.filter(l => l[0] === 'me').length > 2) { // as in the app: an animal until the third message
        named(s.title); s.title = s.name; s.name = '';
      }
      changed(s);
      return true;
    }

    return {
      running, old,
      find: id => [...running, ...old].find(s => s.id === id),
      list({ remote = true, query = '' } = {}) {
        const q = query.trim().toLowerCase();
        const same = s => ({ sid: s.id, dir: s.dir, displayName: `[${s.agent}] ${s.project} · ${s.title}`, matched: words(s).includes(q) });
        const past = old.filter(s => words(s).includes(q)).sort((a, b) => b.ts - a.ts).map(s => ({ ...same(s), pinned: s.pinned, branch: s.branch, ts: s.ts, summary: s.summary, prompts: [], modelId: PROVIDER[s.agent] && `${PROVIDER[s.agent]}:${s.model}` }));
        return {
          running: running.map(s => ({ ...same(s), ...(s.agent === 'Terminal' && { sid: '', displayName: '' }), name: s.id, provider: PROVIDER[s.agent], nativeTerminal: true, chat: s.agent !== 'Terminal', browser: s.web, git: s.git, since: s.since,
            rcLink: '#demo', lastMessage: s.peek, need: s.ask && 'question', needText: s.ask?.q, pinned: s.pinned, state: s.starting ? 'starting' : s.ask ? 'needs' : s.working ? 'working' : s.seen ? 'seen' : 'finished' })),
          pinned: past.filter(s => s.pinned), resumable: past.filter(s => !s.pinned), projects: old.map(s => ({ dir: s.dir, ts: s.ts })), remoteControl: remote,
        };
      },
      launch(dir, agent, model, effort) {
        const path = dir.trim().replace(/(.)\/+$/, '$1');
        if (!path) return null;
        const project = path.split('/').pop() || '/';
        return start({ id: `s${++count}`, title: agent === 'Terminal' ? agent : ANIMALS[pet++ % ANIMALS.length], name: 'Just trying out the demo', project, dir: path, agent, model, effort, git: { branch: 'main' }, working: false, seen: true, log: agent === 'Terminal' ? [] : [say(`${agent} is ready in ${project}. What should I work on?`)] });
      },
      resume(s) {
        drop(old, s);
        const log = s.log ? [...s.log] : [me(s.summary.split('. ')[0] + '.')];
        return start({ ...s, summary: '', git: { branch: s.branch }, working: false, seen: true, peek: s.next, log: [...log, did('Resumed'), say(s.next)] });
      },
      end(s) {
        cancel(s); drop(running, s); s.working = false; s.log = s.log.filter(l => l[0] !== 'busy');
        if (s.agent !== 'Terminal') old.unshift({ ...s, ask: null, branch: s.git.branch, ts: Date.now(), summary: s.log.findLast(l => l[0] === 'say')?.[1] || '', next: 'Picking up where we stopped. What’s next?' });
        changed(s);
      },
      hide(s) { drop(old, s); changed(s); },
      rename(s, title) { if (title.trim()) { s.title = title.trim(); s.name = ''; changed(s); } },
      pin(s) { s.pinned = !s.pinned; changed(s); },
      answer(s, text) { s.ask = null; s.log.push(me(text)); return reply(s, say(`Got it: ${text}. This is a demo, so the work stops here.`)); },
      send(s, text) {
        s.log.push(me(text));
        if (s.agent === 'Terminal') { s.log.push(['out', 'This is a demo, so nothing ran. On your computer this is a real shell.']); return changed(s); }
        return reply(s, busy('a pretend task'), say(`This is a demo, so nobody is working on that. On your computer it would have gone straight to ${s.agent === 'Claude' ? 'Claude Code' : s.agent}.`));
      },
      stop(s) { cancel(s); s.log = s.log.filter(l => l[0] !== 'busy'); s.log.push(did('Stopped')); Object.assign(s, { working: false, since: Date.now() }); changed(s); },
      async finish(s) {
        const mine = s.turn;
        await wait(6000);
        if (s.turn !== mine || !s.todo || !s.working || !running.includes(s)) return;
        s.done = 5; s.git.dirty = 4;
        if (await reply(s, did('Ran npm test -- checkout'), say('All 21 checkout tests pass, and the payment step still works. Ready for you to look at.'))) finished(s);
      },
    };
  }

  globalThis.cdashDemo = { create, effortsFor, effortLabel, MODELS, ANIMALS, HOME, FOLDERS, FAVORITES };
})();
