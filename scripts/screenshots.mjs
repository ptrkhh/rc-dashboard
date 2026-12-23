#!/usr/bin/env node
/* Regenerates the README screenshots in docs/screenshots/, and the landing
   page's pictures in crates/relay/page/img/.

   The real dashboard (public/) runs in Chromium with every /api request and
   WebSocket answered here from sample data, so no agent or session is touched.

     npm i --no-save playwright && npx playwright install chromium
     node scripts/screenshots.mjs

   PLAYWRIGHT points at another playwright(-core) entry file, CHROME at another
   Chromium. Text renders in the system's fonts; the published shots used Inter
   as system-ui, Gelasio for Georgia, Cascadia Code, and Noto Sans Symbols for
   the terminal's marks. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium } = await import(process.env.PLAYWRIGHT || 'playwright');
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT = join(ROOT, 'docs/screenshots');
const IMG = join(ROOT, 'crates/relay/page/img');
// Loopback keeps it a secure context. Nothing needs to listen there: every request is answered below.
const ORIGIN = 'http://127.0.0.1:23999';
const NOW = Date.parse('2026-12-01T09:41:00Z');
const ago = min => NOW - min * 60_000;
const later = min => new Date(NOW + min * 60_000).toISOString();
const GB = 1048576; // the agent reports KB

/* ---------- Sample data ---------- */
const P = '/home/dev/projects';
const rc = id => `https://claude.ai/code/session_${id}`;
const RUNNING = [
  { name: 'cdash-storefront-panda', displayName: '[Claude] storefront · panda', dir: `${P}/storefront`, sid: 'f3a1c2d4-5b6e-4f70-8a91-b2c3d4e5f601',
    model: 'opus', effort: 'high', git: { branch: 'feat/checkout', dirty: 3 }, uptimeSec: 2580, working: true, chat: true, browser: true,
    rcLink: rc('01StorefrontPanda'), lastMessage: 'Postcode validation is in. Running the checkout tests before I touch the payment step.' },
  { name: 'cdash-mobile-koala', displayName: '[OpenCode] mobile-app · koala', provider: 'opencode', nativeTerminal: true, dir: `${P}/mobile-app`, sid: '7d2e9f10-3a4b-4c5d-9e6f-0a1b2c3d4e5f',
    model: 'opencode/big-pickle', git: { branch: 'offline-drafts' }, uptimeSec: 1140, working: false, chat: true,
    rcLink: rc('01MobileAppKoala'), lastMessage: 'Drafts only live in memory today. Where should offline drafts be stored? I need your call before I build sync.' },
  { name: 'cdash-api-fox', displayName: '[Codex] api-gateway · fox', dir: `${P}/api-gateway`, sid: '0193a8e2-7c41-7d10-b2f4-9e8d7c6b5a40', provider: 'codex', nativeTerminal: true,
    model: 'gpt-6.1-sol', effort: 'high', git: { branch: 'main', ahead: 2 }, uptimeSec: 4380, working: true, chat: true,
    rcLink: rc('01ApiGatewayFox'), lastMessage: 'Rate limiting now covers every route. Writing a burst-traffic test next.' },
];
const past = (displayName, dir, model, effort, modelId, branch, hoursAgo, summary, extra = {}) =>
  ({ displayName, sid: `${dir}-${hoursAgo}`, dir: `${P}/${dir}`, model, effort, modelId, branch, ts: ago(hoursAgo * 60), summary, prompts: [], ...extra });
// Summaries follow the agent's format: four sentences, on the goal, the work, the status and what is next.
const PINNED = [
  past('[Claude] storefront · Ship release 2.4', 'storefront', 'opus', 'high', 'opus', 'release/2.4', 26,
    'Prepare release 2.4 of the storefront app, covering payments, emailed receipts, analytics events and the listings for both app stores. Finished and merged payments, receipts and analytics events, then set up the release branch to build signed packages for both stores. Latest result: the release candidate passed the full test suite and a manual checkout on two phones, but the store screenshots are still missing. Awaiting team approval of the final build before capturing new store screenshots and submitting the release for review.'),
];
const RESUMABLE = [
  past('[Claude] docs-site · Easier start guide', 'docs-site', 'sonnet', 'medium', 'sonnet', 'main', 3,
    'Make the documentation site friendlier for newcomers, focusing on the getting-started guide and the code examples across every page. Rewrote the guide around a five-minute first project and added a copy button with keyboard support to every code block. The site builds cleanly and all link checks pass locally, but nobody has read the new guide on a phone yet. Check the guide on a phone, replace the outdated install screenshots, then publish the updated site.'),
  past('[OpenCode] infra · Staging to Postgres 17', 'infra', 'opencode/big-pickle', null, 'opencode:opencode/big-pickle', null, 5,
    'Move the staging database from Postgres 15 to 17 without losing data or breaking the nightly reporting jobs that read from it. Wrote a dump-and-restore migration script, added a version check to the deploy pipeline and documented a rollback runbook. Staging now runs Postgres 17 and one nightly reporting run has passed, but production has not been migrated yet. Awaiting a production migration window; rehearse the rollback runbook on a fresh staging copy before then.',
    { variant: 'default' }),
  past('[Codex] api-gateway · One login check', 'api-gateway', 'gpt-6.1-sol', 'medium', 'codex:gpt-6.1-sol', 'main', 20,
    'Simplify authentication in the API gateway so every route reads the signed-in user the same way instead of checking tokens itself. Moved token checks from individual handlers into one middleware and switched twelve routes to read the user from the request context. Unit and contract tests pass locally, but the load test against the staging gateway has not been run yet. Run the staging load test, then delete the old per-route token helper if latency looks normal.'),
  past('[Claude] mobile-app · Camera crash on Android 15', 'mobile-app', 'opus', 'xhigh', 'opus', 'main', 28,
    'Fix the Android 15 crash that happens when people open the camera after denying camera access in the system settings. Made the camera screen check permission before starting the preview and explain the problem, with a button that opens the app settings. Latest result: a regression test reproduces the original crash and now passes, but the fix was only checked on an Android 15 emulator. Confirm the fix on a physical Android 15 phone before it goes into the next beta.'),
  past('[Claude] storefront · Faster home page', 'storefront', 'haiku', 'low', 'haiku', 'main', 50,
    'Speed up the storefront home page, which loaded slowly on phones because product photos were stored at full resolution. Product photos are now resized and compressed on upload, and a one-off background job reprocessed every existing photo. The home page loads about 40% faster in local Lighthouse runs, but no real-user metrics have been collected yet. No further action was agreed beyond watching real-user load times after the next deploy.'),
  past('[Codex] data-pipeline · Keep failed exports', 'data-pipeline', 'gpt-6.1-sol', 'low', 'codex:gpt-6.1-sol', 'main', 70,
    'Stop the nightly export from silently dropping batches whenever the warehouse connection times out under heavy load. Failed batches now retry three times with backoff, and anything still failing lands in a dead-letter table with its error. Latest result: the retry path passes its tests and survived two simulated timeouts locally, but it has not seen production traffic. Watch the first three production runs and alert the data team if the dead-letter table grows.'),
];
const SESSIONS = {
  running: RUNNING, pinned: PINNED, resumable: RESUMABLE,
  stats: {
    cpuPct: 23, ramUsedKb: 13.4 * GB, ramTotalKb: 32 * GB,
    disks: [{ mount: '/', freeKb: 612 * GB, totalKb: 1000 * GB }],
    battery: { pct: 92, plugged: true },
    claudeUsage: [
      { key: 'five_hour', short: 'Session', long: 'Current session', pct: 34, resetsAt: later(140) },
      { key: 'seven_day', short: 'Week', long: 'Current week (all models)', pct: 52, resetsAt: later(4520) },
    ],
    codexUsage: [
      { short: 'Codex Session', long: 'Codex: current session', pct: 18, resetsAt: later(200) },
      { short: 'Codex Week', long: 'Codex: current week', pct: 27, resetsAt: later(6800) },
    ],
  },
};
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const claude = (value, label) => ({ value, label, model: `claude-${value}`, efforts: EFFORTS, defaultEffort: 'medium' });
const MODELS = [
  claude('opus', 'Claude Opus 5.6'), claude('sonnet', 'Claude Sonnet 5.6'), claude('haiku', 'Claude Haiku 5.5'), claude('fable', 'Claude Fable 5.2'),
  { value: 'codex:gpt-6.1-sol', model: 'gpt-6.1-sol', label: 'Codex: GPT-6.1-Sol', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
  { value: 'opencode:opencode/big-pickle', model: 'opencode/big-pickle', label: 'OpenCode: Big Pickle', provider: 'opencode', variants: [], defaultVariant: null },
];
const FOLDERS = ['api-gateway', 'data-pipeline', 'docs-site', 'infra', 'mobile-app', 'storefront'];
const PLACES = { favorites: [`${P}/storefront`, `${P}/mobile-app`], recents: FOLDERS.map(f => `${P}/${f}`) };

/* ---------- Chat: transcript events as the agent sends them ---------- */
let n = 0;
const user = (text, min) => ({ type: 'user', uuid: `u${++n}`, ts: ago(min), message: { content: text } });
const say = (text, min) => ({ type: 'assistant', ts: ago(min), message: { id: `m${++n}`, content: [{ type: 'text', text }] } });
const call = (id, name, input, min) => ({ type: 'assistant', ts: ago(min), message: { id: `m${++n}`, content: [{ type: 'tool_use', id, name, input }] } });
const done = (id, content) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });
const file = f => `${P}/storefront/src/checkout/${f}`;

const CHATS = {
  'cdash-storefront-panda': {
    events: [
      user('What’s left before checkout v2 can ship?', 14),
      say('Three things: postcode validation, Apple Pay on Safari, and a test for expired cards. Want me to start with validation?', 13),
      user('Yes. UK and US formats, with the error shown right under the field.', 6),
      say('On it. First I’ll find where checkout validates its fields.', 6),
      call('t1', 'Grep', { pattern: 'validate' }, 6), done('t1', 'src/checkout/useCheckoutForm.ts\nsrc/checkout/Form.tsx'),
      call('t2', 'Read', { file_path: file('useCheckoutForm.ts') }, 5), done('t2', '…'),
      call('t3', 'Read', { file_path: file('Form.tsx') }, 5), done('t3', '…'),
      say('Validation lives in `useCheckoutForm`. I’ll add a `postcode` rule there for UK and US formats.', 4),
      call('t4', 'Edit', { file_path: file('useCheckoutForm.ts'),
        old_string: "  city: required('City'),",
        new_string: [
          "  city: required('City'),",
          '  postcode: (value, { country }) => {',
          "    const ok = country === 'US'",
          '      ? /^\\d{5}(-\\d{4})?$/.test(value)',
          '      : /^[A-Z]{1,2}\\d[A-Z\\d]? ?\\d[A-Z]{2}$/i.test(value);',
          "    return ok ? null : `Enter a full ${country === 'US' ? 'ZIP' : 'UK'} postcode`;",
          '  },',
        ].join('\n') }, 3), done('t4', 'ok'),
      say('Now the inline message under the field.', 2),
      call('t5', 'Edit', { file_path: file('Form.tsx'),
        old_string: '<Input {...field("postcode")} />',
        new_string: '<Input {...field("postcode")} aria-invalid={!!errors.postcode} />\n{errors.postcode && <FieldError>{errors.postcode}</FieldError>}' }, 2), done('t5', 'ok'),
      call('t6', 'Bash', { command: 'npm test -- checkout' }, 1),
    ],
    state: { working: true, settings: { model: 'claude-opus-5-5', effort: 'high' },
      todo: [
        { text: 'Find where checkout validates fields', status: 'completed' },
        { text: 'Add UK and US postcode rules', status: 'completed' },
        { text: 'Show the error under the field', status: 'completed' },
        { text: 'Run the checkout tests', status: 'in_progress' },
        { text: 'Check the payment step', status: 'pending' },
      ] },
  },
  'cdash-mobile-koala': {
    events: [
      user('Add pull to refresh on the home feed.', 31),
      say('Done. Pulling down reloads the feed with a light haptic tap, and the new test passes.', 27),
      user('Let people keep writing posts offline and sync them when they’re back online.', 9),
      say('I’ll start with how drafts are saved today.', 9),
      call('k1', 'Grep', { pattern: 'saveDraft' }, 8), done('k1', 'src/editor/PostEditor.tsx\nsrc/editor/drafts.ts'),
      call('k2', 'Read', { file_path: `${P}/mobile-app/src/editor/PostEditor.tsx` }, 8), done('k2', '…'),
      call('k3', 'Read', { file_path: `${P}/mobile-app/src/editor/drafts.ts` }, 8), done('k3', '…'),
      say('Drafts only live in memory right now, so they vanish when the app closes. Before I build sync I need one decision from you.', 7),
    ],
    state: { waiting: true, settings: { model: 'opencode/big-pickle' },
      asks: [{ id: 'ask1', kind: 'question', questions: [{
        id: 'storage', header: 'Offline drafts', question: 'Where should drafts be stored while the phone is offline?', other: true,
        options: [
          { label: 'SQLite (recommended)', description: 'Survives restarts and app updates; easy to query when syncing.' },
          { label: 'Plain files', description: 'One JSON file per draft. Simplest to build.' },
          { label: 'Keep them in memory', description: 'No offline support; drafts are lost when the app closes.' },
        ] }] }] },
  },
};

/* ---------- Terminal: a Claude Code screen in ANSI ---------- */
function terminalScreen(cols, rows) {
  const sgr = code => s => `\x1b[${code}m${s}\x1b[0m`;
  const clay = sgr('38;2;217;119;87'), green = sgr('38;2;125;186;120'), red = sgr('38;2;224;108;108');
  const dim = sgr('38;2;140;137;128'), bold = sgr('1'), violet = sgr('38;2;175;160;240');
  const dot = green('●'), out = dim('⎿'); // ● is what Claude Code draws outside macOS
  const rule = dim('─'.repeat(cols));
  const lines = [
    `${clay('✻')} ${bold('Claude Code')}`,
    dim('  ~/projects/storefront'),
    '',
    `${dim('>')} What’s left before checkout v2 can ship?`,
    '',
    `${dot} Three things: postcode validation, Apple`,
    '  Pay on Safari, and a test for expired',
    '  cards. Want me to start with validation?',
    '',
    `${dim('>')} Add postcode validation to checkout. UK`,
    '  and US formats, error under the field.',
    '',
    `${dot} ${bold('Search')}(pattern: "validate")`,
    `  ${out}  Found 2 files`,
    '',
    `${dot} ${bold('Read')}(src/checkout/useCheckoutForm.ts)`,
    `  ${out}  Read 64 lines`,
    '',
    `${dot} ${bold('Update')}(src/checkout/useCheckoutForm.ts)`,
    `  ${out}  Updated useCheckoutForm.ts with 6`,
    '     additions',
    '',
    `${dot} Postcode rule is in for UK and US formats.`,
    '',
    `${dim('>')} Run the checkout tests and fix anything`,
    '  that fails',
    '',
    `${dot} ${bold('Bash')}(npm test -- checkout)`,
    `  ${out}  ${green('✓')} validates UK postcodes`,
    `     ${green('✓')} validates US ZIP codes`,
    `     ${red('✗')} shows the error after blur`,
    dim('     … +18 lines (ctrl+o to expand)'),
    '',
    `${dot} One test fails: the message appears`,
    '  before the field is touched. Fixing the',
    '  blur check.',
    '',
    `${dot} ${bold('Update')}(src/checkout/Form.tsx)`,
    `  ${out}  Updated Form.tsx with 2 additions and`,
    '     1 removal',
    '',
    `${dot} ${bold('Bash')}(npm test -- checkout)`,
    `  ${out}  ${green('✓')} 21 passed ${dim('(1.2s)')}`,
    '',
    `${dot} All 21 checkout tests pass. The error`,
    '  now waits until you leave the field.',
    '',
    rule,
    `${dim('>')} `,
    rule,
    violet('  ⏵⏵ accept edits on') + dim(' (shift+tab to cycle)'),
  ];
  // A screen shows the end of the scrollback, prompt at the bottom, cursor waiting in it.
  const shown = lines.slice(-rows), top = rows - shown.length;
  return '\r\n'.repeat(top) + shown.join('\r\n') + `\x1b[${top + shown.length - 2};3H`;
}

/* ---------- Browser view: the page the agent is testing ---------- */
const CHECKOUT_PAGE = `<!doctype html><meta charset="utf-8"><style>
  body { margin: 0; font: 15px/1.5 Inter, system-ui, sans-serif; color: #1d2320; background: #f7f5f0; }
  nav { display: flex; align-items: center; justify-content: space-between; padding: 18px 48px; background: #23412f; color: #f7f5f0; }
  nav b { font: 600 22px Georgia, serif; letter-spacing: .3px; } nav span { opacity: .85; }
  main { display: grid; grid-template-columns: 1fr 380px; gap: 40px; padding: 36px 48px; }
  h1 { font: 600 28px Georgia, serif; margin: 0 0 6px; } p.lead { margin: 0 0 24px; color: #5d665f; }
  h2 { font-size: 15px; margin: 22px 0 10px; text-transform: uppercase; letter-spacing: .08em; color: #5d665f; }
  .row { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
  label { display: block; font-weight: 600; font-size: 13px; margin: 0 0 6px; }
  .in { border: 1.5px solid #d6d2c7; border-radius: 10px; background: #fff; padding: 11px 14px; margin-bottom: 14px; }
  .bad .in { border-color: #c2412d; box-shadow: 0 0 0 3px #f6d9d2; margin-bottom: 6px; }
  .err { color: #c2412d; font-size: 13px; font-weight: 600; margin-bottom: 14px; }
  button { margin-top: 10px; border: 0; border-radius: 10px; padding: 14px 22px; font: 600 15px Inter, sans-serif; color: #fff; background: #23412f; }
  aside { background: #fff; border: 1px solid #e4e0d6; border-radius: 16px; padding: 22px 24px; align-self: start; }
  .item { display: flex; gap: 14px; align-items: center; margin-bottom: 16px; }
  .thumb { width: 54px; height: 54px; border-radius: 10px; background: linear-gradient(135deg, #b98a5a, #6e4a2c); }
  .thumb.c { background: linear-gradient(135deg, #e9e2d3, #b7ab95); }
  .item div:nth-child(2) { flex: 1; } .item small { display: block; color: #5d665f; }
  .sum { display: flex; justify-content: space-between; padding: 6px 0; color: #5d665f; }
  .total { border-top: 1px solid #e4e0d6; margin-top: 8px; padding-top: 12px; color: #1d2320; font-weight: 700; font-size: 17px; }
</style>
<nav><b>Fernhill Coffee</b><span>Shop &nbsp;·&nbsp; Subscriptions &nbsp;·&nbsp; Cart (3)</span></nav>
<main><section>
  <h1>Checkout</h1><p class="lead">Free delivery on orders over £30.</p>
  <h2>Contact</h2><label>Email</label><div class="in">sam@example.com</div>
  <h2>Delivery</h2>
  <div class="row"><div><label>First name</label><div class="in">Sam</div></div><div><label>Last name</label><div class="in">Rivera</div></div></div>
  <label>Address</label><div class="in">14 Orchard Lane</div>
  <div class="row"><div><label>City</label><div class="in">Bristol</div></div>
    <div class="bad"><label>Postcode</label><div class="in">BS1 4</div><div class="err">Enter a full UK postcode</div></div></div>
  <button>Continue to payment</button>
</section><aside>
  <div class="item"><div class="thumb"></div><div><b>House Blend, 250 g</b><small>Whole bean · × 2</small></div><b>£19.00</b></div>
  <div class="item"><div class="thumb c"></div><div><b>Ceramic Pour-over</b><small>Oat white</small></div><b>£15.50</b></div>
  <div class="sum"><span>Subtotal</span><span>£34.50</span></div><div class="sum"><span>Delivery</span><span>Free</span></div>
  <div class="sum total"><span>Total</span><span>£34.50</span></div>
</aside></main>`;

/* ---------- Mock agent ---------- */
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
async function answer(route) {
  const url = new URL(route.request().url());
  const json = body => route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
  switch (url.pathname) {
    case '/api/sessions': return json(SESSIONS);
    case '/api/models': return json(MODELS);
    case '/api/places': return json(PLACES);
    case '/api/browse': {
      const path = url.searchParams.get('path') || P;
      const entries = path === P ? FOLDERS.map(name => ({ name, path: `${P}/${name}` })) : [];
      return json({ path, parent: path.replace(/\/[^/]+$/, '') || '/', entries, truncated: false });
    }
    case '/api/hostinfo': return json({ build: 'screenshots', missing: [], platform: 'linux', version: '0.9.1' });
    case '/api/logs': return json({ lines: [] });
  }
  if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not in the screenshot script"}' });
  const path = url.pathname === '/' ? '/index.html' : url.pathname;
  try { return route.fulfill({ contentType: TYPES[extname(path)] ?? 'application/octet-stream', body: await readFile(join(ROOT, 'public', path)) }); }
  catch { return route.fulfill({ status: 404, body: '' }); }
}

function socket(jpeg) {
  return ws => {
    const url = new URL(ws.url());
    const name = url.searchParams.get('name');
    if (url.pathname === '/api/chat') {
      const chat = CHATS[name] ?? { events: [], state: {} };
      ws.send(JSON.stringify({ t: 'hello', epoch: 'sample', tool: RUNNING.find(r => r.name === name)?.provider ?? 'claude', first: 1 }));
      chat.events.forEach((ev, i) => ws.send(JSON.stringify({ t: 'ev', seq: i + 1, ev })));
      ws.send(JSON.stringify({ t: 'state', held: [], asks: [], hooks: true, ...chat.state }));
    } else if (url.pathname === '/api/term') {
      ws.send(Buffer.from(terminalScreen(+url.searchParams.get('cols'), +url.searchParams.get('rows'))));
    } else if (url.pathname === '/api/browser') {
      ws.send(JSON.stringify({ tabs: [
        { id: 'A', title: 'Checkout · Fernhill Coffee', origin: 'http://localhost:5173' },
        { id: 'B', title: 'Orders · Fernhill Admin', origin: 'http://localhost:5173' },
      ], active: 'A' }));
      ws.send(JSON.stringify({ frame: { deviceWidth: STREAM.width, deviceHeight: STREAM.height } }));
      ws.send(jpeg);
    }
  };
}

/* ---------- Frames: a window for desktop shots, a phone for narrow ones ---------- */
const src = png => `data:image/png;base64,${png.toString('base64')}`;
const CHROME_CSS = `
  body { margin: 0; background: transparent; }
  .stage { position: relative; padding: 48px; width: max-content; }
  .win { width: var(--w); border-radius: 14px; overflow: hidden; background: var(--bar);
    box-shadow: 0 0 0 1px rgba(0,0,0,.12), 0 28px 70px rgba(0,0,0,.28); }
  .bar { height: 34px; display: flex; align-items: center; gap: 8px; padding: 0 16px; }
  .bar i { width: 12px; height: 12px; border-radius: 50%; background: #ff5f57; } .bar i + i { background: #febc2e; } .bar i + i + i { background: #28c840; }
  .win img, .screen img { display: block; width: 100%; }
  .phone { width: var(--p); padding: 11px; border-radius: 58px; background: #101012;
    box-shadow: inset 0 0 0 1.5px #3c3c40, 0 0 0 1px rgba(0,0,0,.25), 0 30px 70px rgba(0,0,0,.32); }
  .screen { position: relative; border-radius: 47px; overflow: hidden; }
  .status { height: 46px; display: flex; align-items: center; justify-content: space-between; padding: 0 30px 0 36px;
    font: 600 15px Inter, system-ui, sans-serif; }
  .status svg { width: 46px; height: 13px; }
  .island { position: absolute; top: 11px; left: 50%; width: 96px; height: 28px; margin-left: -48px; border-radius: 20px; background: #000; }
  .over { position: absolute; right: 48px; bottom: 48px; }`;
const win = (png, w, bar) => `<div class="win" style="--w:${w}px;--bar:${bar}"><div class="bar"><i></i><i></i><i></i></div><img src="${src(png)}"></div>`;
// The status bar is painted from the screenshot's top edge in compose(), as a phone's own would be.
const phone = (png, w) => `<div class="phone" style="--p:${w}px"><div class="screen">
  <div class="status"><span>9:41</span><svg viewBox="0 0 46 13" fill="currentColor">
    <rect x="0" y="8" width="3" height="5" rx="1"/><rect x="5" y="5.5" width="3" height="7.5" rx="1"/><rect x="10" y="3" width="3" height="10" rx="1"/><rect x="15" y="0.5" width="3" height="12.5" rx="1"/>
    <rect x="23" y="0.5" width="20" height="12" rx="3.5" fill="none" stroke="currentColor" stroke-opacity=".45"/><rect x="25" y="2.5" width="14" height="8" rx="2"/><rect x="44" y="4.5" width="1.6" height="4" rx=".8" fill-opacity=".45"/></svg></div>
  <div class="island"></div><img src="${src(png)}"></div></div>`;

/* ---------- Shots ---------- */
const BELL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg>';
const DESKTOP = { width: 1280, height: 860 };
let STREAM = { width: DESKTOP.width, height: DESKTOP.height - 101 }; // the Browser view's stage, guessed here and measured below once the view is open
const PHONE = { width: 430, height: 932 };

const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
const shootStream = async viewport => {
  const page = await browser.newPage({ viewport });
  await page.setContent(CHECKOUT_PAGE);
  const jpeg = await page.screenshot({ type: 'jpeg', quality: 92 });
  await page.close();
  return jpeg;
};
let jpeg = await shootStream(STREAM);

async function dashboard({ viewport, dark = false }) {
  const context = await browser.newContext({
    viewport, deviceScaleFactor: 2, colorScheme: dark ? 'dark' : 'light', locale: 'en-GB', timezoneId: 'Europe/London',
    serviceWorkers: 'block', isMobile: viewport.width < 600, hasTouch: viewport.width < 600,
  });
  await context.route(`${ORIGIN}/**`, answer);
  await context.routeWebSocket(/\/api\/(chat|term|browser)\b/, socket(jpeg));
  const page = await context.newPage();
  await page.clock.setFixedTime(NOW);
  await page.goto(ORIGIN);
  await page.waitForSelector('#running .session');
  // Notifications on, as on a device that turned them on: push needs a service worker, which is blocked here.
  await page.evaluate(bell => {
    const b = document.querySelector('#notify-toggle');
    b.disabled = false; b.innerHTML = bell; b.setAttribute('aria-checked', 'true');
  }, BELL);
  await page.evaluate(() => document.fonts.ready.then(() => true));
  return page;
}
const settle = page => page.waitForTimeout(600);
const shoot = (page, opts) => page.screenshot({ animations: 'disabled', caret: 'hide', ...opts });

async function openChat(page, name) {
  await page.click(`[data-chat="${name}"]`);
  await page.waitForSelector('#chat-log > *');
  // "Working… 47s": the status counts from the moment the chat saw the session working.
  await page.clock.setFixedTime(NOW + 47_000);
  await page.waitForTimeout(1200);
}

{
  // The Browser view's stage decides the stream's frame: measure it with the
  // view open, and take the picture at the stage's own size, so it fills it.
  const page = await dashboard({ viewport: DESKTOP });
  await page.click('[data-browser="cdash-storefront-panda"]');
  await page.waitForSelector('#browser-screen[src]');
  await settle(page);
  STREAM = await page.evaluate(() => {
    const s = document.querySelector('#browser-stage');
    return { width: s.clientWidth, height: s.clientHeight };
  });
  await page.context().close();
  jpeg = await shootStream(STREAM);
  console.log('stage', `${STREAM.width}x${STREAM.height}`);
}

const shots = {};
for (const dark of [false, true]) {
  const page = await dashboard({ viewport: DESKTOP, dark });
  await settle(page);
  shots[dark ? 'deskDark' : 'desk'] = await shoot(page);
  await page.context().close();
  const phonePage = await dashboard({ viewport: PHONE, dark });
  await openChat(phonePage, 'cdash-storefront-panda');
  shots[dark ? 'chatWorkDark' : 'chatWork'] = await shoot(phonePage);
  await phonePage.context().close();
}
{
  const page = await dashboard({ viewport: PHONE });
  await page.fill('#dir', `${P}/storefront`);
  await page.waitForTimeout(800); // the model list reloads for the folder, and that closes an open menu
  await page.click('#model .cb-trigger');
  await settle(page);
  shots.launch = await shoot(page);
  await page.keyboard.press('Escape');
  await openChat(page, 'cdash-mobile-koala');
  await page.waitForSelector('.chat-card-q'); // the question card, which the phone's chat picture shows
  await page.click('.chat-card-opt >> nth=0');
  await settle(page);
  shots.ask = await shoot(page);
  await page.evaluate(() => history.back());
  await page.waitForSelector('#chat', { state: 'hidden' });
  await page.click('[data-term="cdash-storefront-panda"]');
  await page.waitForTimeout(1000);
  shots.term = await shoot(page);
  await page.context().close();
}
{
  const page = await dashboard({ viewport: DESKTOP });
  await page.click('[data-browser="cdash-storefront-panda"]');
  await page.waitForSelector('#browser-screen[src]');
  await settle(page);
  shots.browser = await shoot(page);
  await page.evaluate(() => history.back());
  await page.click('#browse');
  await page.waitForSelector('#picker-list .pk-row');
  await settle(page);
  shots.picker = await shoot(page);
  await page.context().close();
}
{
  // Resumable, every summary opened, cut from the page with a margin like a scrolled window.
  const page = await dashboard({ viewport: DESKTOP });
  await page.evaluate(() => document.querySelectorAll('#resumable details').forEach(d => { d.open = true; }));
  await settle(page);
  const box = await page.locator('section:has(#resumable)').boundingBox();
  shots.resumable = await shoot(page, { fullPage: true, clip: { x: 0, y: box.y - 28, width: DESKTOP.width, height: box.height + 48 } });
  // The landing page's history picture: one row of the three, 14 px of margin
  // around it — and only 10 below, so the next row's cards stay out.
  const cards = await page.evaluate(() => [...document.querySelectorAll('#resumable .session')].slice(0, 3)
    .map(e => { const r = e.getBoundingClientRect(); return [r.left + scrollX, r.top + scrollY, r.width, r.height]; }));
  const [x, y] = cards[0];
  shots.history = await shoot(page, { fullPage: true, clip: { x: x - 14, y: y - 14, width: cards[2][0] + cards[2][2] - x + 28, height: Math.max(...cards.map(c => c[3])) + 24 } });
  await page.context().close();
}
{
  // The landing page's desktop scene, at the two viewports it ships in: the
  // plain dashboard, no frame, its list scrolled to the running sessions and
  // storefront's chat open beside them.
  const scene = async viewport => {
    const page = await dashboard({ viewport });
    await openChat(page, 'cdash-storefront-panda');
    await settle(page);
    await page.evaluate(() => { const y = document.querySelector('section:has(#running)').getBoundingClientRect().top + scrollY; scrollTo(0, y - 96); });
    await settle(page);
    const shot = await shoot(page);
    await page.context().close();
    return shot;
  };
  shots.desktop = await scene({ width: 1280, height: 800 });
  shots.share = await scene({ width: 1200, height: 630 });
}

/* ---------- Compose and write ---------- */
const sheet = await browser.newPage({ deviceScaleFactor: 1.5, viewport: { width: 1700, height: 1400 } });
await mkdir(IMG, { recursive: true });
// The sheet page's canvas writes WebP, so the script needs no image tool.
async function toWebp(png) {
  const url = await sheet.evaluate(async b64 => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width; c.height = img.height;
    c.getContext('2d').drawImage(img, 0, 0);
    return c.toDataURL('image/webp', .82);
  }, png.toString('base64'));
  return Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
}
async function write(file, png) {
  const webp = file.endsWith('.webp');
  await writeFile(webp ? join(IMG, file) : join(OUT, file), webp ? await toWebp(png) : png);
  console.log('wrote', file);
}
async function compose(file, body, flat = false) {
  // flat cuts to the frame's edge: no stage padding, no shadow around the frame.
  const css = CHROME_CSS + (flat ? '\n  .stage { padding: 0; } .stage .win, .stage .phone { box-shadow: none; }' : '');
  await sheet.setContent(`<!doctype html><style>${css}</style><div class="stage">${body}</div>`);
  await sheet.evaluate(async () => {
    await Promise.all([...document.images].map(i => i.decode()));
    for (const s of document.querySelectorAll('.screen')) {
      const c = document.createElement('canvas').getContext('2d');
      c.drawImage(s.querySelector('img'), 4, 4, 1, 1, 0, 0, 1, 1);
      const [r, g, b] = c.getImageData(0, 0, 1, 1).data;
      Object.assign(s.querySelector('.status').style, { background: `rgb(${r},${g},${b})`, color: r * .3 + g * .59 + b * .11 > 140 ? '#1f1e1d' : '#f4f2ec' });
    }
  });
  await write(file, await sheet.locator('.stage').screenshot({ omitBackground: true }));
}
const hero = (desk, chat, bar) =>
  `<div style="padding:0 180px 120px 0">${win(desk, 1180, bar)}</div><div class="over">${phone(chat, 330)}</div>`;
await compose('hero-light.png', hero(shots.desk, shots.chatWork, '#e4e1d8'));
await compose('hero-dark.png', hero(shots.deskDark, shots.chatWorkDark, '#2b2a27'));
await compose('phone-launch.png', phone(shots.launch, 360));
await compose('phone-chat.png', phone(shots.ask, 360));
await compose('phone-terminal.png', phone(shots.term, 360));
await compose('terminal.webp', phone(shots.term, 360), true);
await compose('browser-view.png', win(shots.browser, 1180, '#e4e1d8'));
await compose('browser.webp', win(shots.browser, 1180, '#e4e1d8'), true);
await compose('folder-picker.png', win(shots.picker, 1180, '#e4e1d8'));
await compose('resumable.png', win(shots.resumable, 1180, '#e4e1d8'));
await write('desktop.webp', shots.desktop);
await write('history.webp', shots.history);
{
  // The share picture: the 1200x630 scene drawn down to its own pixels.
  const png = await sheet.evaluate(async b64 => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = 1200; c.height = 630;
    c.getContext('2d').drawImage(img, 0, 0, 1200, 630);
    return c.toDataURL('image/png');
  }, shots.share.toString('base64'));
  await writeFile(join(OUT, 'share.png'), Buffer.from(png.slice(png.indexOf(',') + 1), 'base64'));
  console.log('wrote', 'share.png');
}
await browser.close();
