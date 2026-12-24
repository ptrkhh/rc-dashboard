// The landing page demo's made-up sessions and what happens to them. No drawing: demo.js does that.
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
  const at = (days, hours = 0) => { const d = new Date(Date.now() + days * 864e5 + hours * 36e5); return `${d.getDate()} ${d.toLocaleString('en-GB', { month: 'short' })}, ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const me = t => ['me', t], say = t => ['say', t], did = t => ['did', t], busy = t => ['busy', t];

  function create({ wait, changed, named, finished }) {
    const running = [
      { title: 'storefront · panda', name: 'Checkout postcode validation', project: 'storefront', agent: 'Claude', model: 'Opus', effort: 'high', branch: 'feat/checkout', mark: ' ●3', age: '43m', working: true, web: true, since: 47,
        peek: 'Postcode validation is in. Running the checkout tests before I touch the payment step.',
        todo: ['Find where checkout validates fields', 'Add UK and US postcode rules', 'Show the error under the field', 'Run the checkout tests', 'Check the payment step'], done: 3,
        diff: [['src/checkout/useCheckoutForm.ts', '+6 −0', ['@@ -18,4 +18,10 @@ const rules = {', '   email: isEmail,', '+  postcode: (v, country) =>', '+    country === "GB" ? UK.test(v)', '+      : US_ZIP.test(v),', '   city: required,']], ['src/checkout/Form.tsx', '+2 −1', ['@@ -41,3 +41,4 @@', '-  <Input {...postcode} />', '+  <Input {...postcode} invalid={!!error} />', '+  {error && <FieldError>{error}</FieldError>}']]],
        log: [me('What’s left before checkout v2 can ship?'), say('Three things: postcode validation, Apple Pay on Safari, and a test for expired cards. Want me to start with validation?'), me('Yes. UK and US formats, with the error shown right under the field.'), say('On it. First I’ll find where checkout validates its fields.'), did('Searched validate'), did('Read 2 files'), say('Validation lives in `useCheckoutForm`. I’ll add a `postcode` rule there for UK and US formats.'), did('Edited useCheckoutForm.ts +6 −0'), did('Edited Form.tsx +2 −1'), busy('npm test -- checkout')] },
      { title: 'mobile-app · koala', name: 'Save posts offline', project: 'mobile-app', agent: 'OpenCode', model: 'big-pickle', effort: '', branch: 'offline-drafts', mark: '', age: '19m', working: false,
        peek: 'Drafts only live in memory today. Where should offline drafts be stored? I need your call before I build sync.',
        ask: { head: 'Offline drafts', q: 'Where should offline drafts be stored?', opts: [['SQLite (recommended)', 'Survives restarts and app updates.'], ['Plain files', 'One JSON file per draft. Simplest to build.']] },
        log: [me('Add pull to refresh to the feed.'), say('Done. Pulling down reloads the feed, and the new test passes.'), me('Add a light haptic tap to it.'), say('Added, on phones that support it.'), me('Let people keep writing posts offline and sync them when they’re back online.'), say('I’ll start with how drafts are saved today.'), did('Searched saveDraft'), did('Read 2 files'), say('Drafts only live in memory right now, so they vanish when the app closes. Before I build sync I need one decision from you.')] },
      { title: 'api-gateway · fox', name: 'Rate limits on every route', project: 'api-gateway', agent: 'Codex', model: 'gpt-6.1-sol', effort: 'high', branch: 'main', mark: ' ↑2', age: '1h 13m', working: true, since: 128,
        peek: 'Rate limiting now covers every route. Writing a burst-traffic test next.',
        diff: [['src/limits.ts', '+3 −1', ['@@ -7,3 +7,5 @@', '-export const limit = perRoute(["/login"]);', '+export const limit = perRoute(ALL_ROUTES, {', '+  burst: 20, perMinute: 120,', '+});']]],
        log: [me('Add rate limiting to every route.'), did('Read 4 files'), did('Edited limits.ts +3 −1'), say('Rate limiting now covers every route. Writing a burst-traffic test next.'), busy('npm test -- limits')] },
    ];
    const old = [
      { title: 'storefront · Ship release 2.4', project: 'storefront', agent: 'Claude', model: 'Opus', effort: 'high', branch: 'release/2.4', when: at(-21, -5), pinned: true, summary: 'Prepare release 2.4 of the storefront app, covering payments, emailed receipts and the listings for both app stores. Payments and receipts are merged. The Android listing still needs new screenshots before it can be submitted.', next: 'Payments and receipts are merged. The Android listing still needs new screenshots. Shall I take them?' },
      { title: 'docs-site · Easier start guide', project: 'docs-site', agent: 'Claude', model: 'Sonnet', effort: 'medium', branch: 'main', when: at(-1, -3), summary: 'Make the documentation site friendlier for newcomers. Rewrote the getting-started guide around a five-minute first project and added a copy button to every code block. Nobody has read the new guide on a phone yet.', next: 'The new guide builds cleanly. It still needs a read on a phone before we publish.' },
      { title: 'infra · Staging to Postgres 17', project: 'infra', agent: 'OpenCode', model: 'big-pickle', effort: '', branch: 'pg-17', when: at(-9, -6), summary: 'Move the staging database from Postgres 15 to 17 without losing data. Staging now runs Postgres 17 and one nightly run has passed. Production has not been migrated yet.', next: 'Staging has been stable since. Shall I rehearse the rollback before production?' },
      { title: 'data-pipeline · Keep failed exports', project: 'data-pipeline', agent: 'Codex', model: 'gpt-6.1-sol', effort: 'low', branch: 'main', when: at(-64, 2), summary: 'Stop the nightly export from silently dropping batches when the warehouse connection times out. Failed batches now retry three times, and anything still failing is kept with its error.', next: 'Retries are in place. Want an alert for batches that still fail after three tries?' },
    ];
    let pet = 0;
    const drop = (list, s) => { const i = list.indexOf(s); if (i >= 0) list.splice(i, 1); };
    const cancel = s => { s.turn = (s.turn || 0) + 1; };
    const start = s => { running.unshift(s); changed(s); return s; };

    // Ends whatever the session was running, then adds the replies one by one. False if it was cut off.
    async function reply(s, ...items) {
      cancel(s); const mine = s.turn; s.working = true; s.since = 0; changed(s);
      for (const i of items) { await wait(900); if (s.turn !== mine) return false; s.log = s.log.filter(l => l[0] !== 'busy'); s.log.push(i); if (i[0] === 'say') s.peek = i[1]; changed(s); }
      s.working = false;
      if (s.name && s.log.filter(l => l[0] === 'me').length > 2) { // as in the app: an animal until the third message
        named(s.title.split(' · ').pop()); s.title = `${s.project} · ${s.name}`; s.name = '';
      }
      changed(s);
      return true;
    }

    return {
      running, old,
      launch(dir, agent, model, effort) {
        const path = dir.trim();
        if (!path) return null;
        const project = path.replace(/\/+$/, '').split('/').pop() || '/';
        return start({ title: `${project} · ${ANIMALS[pet++ % ANIMALS.length]}`, name: 'Just trying out the demo', project, agent, model, effort, branch: 'main', mark: '', age: '0m', working: false, log: agent === 'Terminal' ? [] : [say(`${agent} is ready in ${project}. What should I work on?`)] });
      },
      resume(s) { drop(old, s); return start({ ...s, summary: '', pinned: false, age: '0m', working: false, peek: s.next, log: [me(s.summary.split('. ')[0] + '.'), did(`Resumed from ${s.when}`), say(s.next)] }); },
      end(s) {
        cancel(s); drop(running, s); s.working = false;
        if (s.agent !== 'Terminal') old.push({ ...s, working: false, ask: null, when: at(0), summary: s.peek || s.log.at(-1)[1], next: 'Picking up where we stopped. What’s next?' });
        changed(s);
      },
      hide(s) { drop(old, s); changed(s); },
      rename(s, title) { if (title.trim()) { s.title = title.trim(); s.name = ''; changed(s); } },
      answer(s, text) { s.ask = null; s.log.push(me(text)); return reply(s, say(`Got it: ${text}. This is a demo, so the work stops here.`)); },
      send(s, text) {
        s.log.push(me(text));
        if (s.agent === 'Terminal') { s.log.push(['out', 'This is a demo, so nothing ran. On your computer this is a real shell.']); return changed(s); }
        return reply(s, busy('a pretend task'), say(`This is a demo, so nobody is working on that. On your computer it would have gone straight to ${s.agent === 'Claude' ? 'Claude Code' : s.agent}.`));
      },
      stop(s) { cancel(s); s.log = s.log.filter(l => l[0] !== 'busy'); s.log.push(did('Stopped')); s.working = false; changed(s); },
      async finish(s) {
        const mine = s.turn;
        await wait(6000);
        if (s.turn !== mine || !s.todo || !s.working || !running.includes(s)) return;
        s.done = 5; s.mark = ' ●4';
        if (await reply(s, did('Ran npm test -- checkout'), say('All 21 checkout tests pass, and the payment step still works. Ready for you to look at.'))) finished(s);
      },
      find(list, query) {
        const q = query.trim().toLowerCase();
        return list.filter(s => !q || [s.title, s.agent, s.model, s.branch, s.summary, ...(s.log || []).map(l => l[1])].join(' ').toLowerCase().includes(q));
      },
    };
  }

  globalThis.cdashDemo = { create, effortsFor, effortLabel, at, MODELS, ANIMALS, HOME, FOLDERS, FAVORITES };
})();
