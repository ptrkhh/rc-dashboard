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
const FOLDERS = ['api-gateway', 'data-pipeline', 'docs-site', 'infra', 'mobile-app', 'storefront'];
const TOOL = { claude: 'Claude', codex: 'Codex', opencode: 'OpenCode' };
// `state` is what the agent says of it, since that many minutes.
const run = (name, provider, project, title, state, minutes, more) => ({
  name, sid: name, displayName: `[${TOOL[provider]}] ${project} · ${title}`, dir: `${P}/${project}`, provider, nativeTerminal: true, chat: true,
  state, since: ago(minutes), working: state === 'working', rcLink: `https://claude.ai/code/${name}`, ...more,
});
const RUNNING = [
  run('storefront-panda', 'claude', 'storefront', 'Checkout v2', 'working', 6, { browser: true, lastMessage: 'Running the checkout tests.' }),
  run('storefront-otter', 'codex', 'storefront', 'Guest login', 'finished', 48, { lastMessage: 'Guests can pay without an account now.' }),
  run('mobile-koala', 'opencode', 'mobile-app', 'Offline drafts', 'needs', 7, { need: 'question', needText: 'Where should drafts be stored while the phone is offline?' }),
  run('api-heron', 'claude', 'api-gateway', 'Token refresh', 'needs', 21, { need: 'plan', needText: 'The plan is ready for you to approve.' }),
  run('api-fox', 'codex', 'api-gateway', 'Rate limiting', 'working', 12, { lastMessage: 'Testing bursts on every route.' }),
  run('docs-lynx', 'claude', 'docs-site', 'Dark mode', 'finished', 25, { lastMessage: 'Code samples follow the theme now.' }),
  run('infra-crane', 'claude', 'infra', 'Nightly backups', 'working', 34, { lastMessage: 'Restoring last night’s copy as a test.' }),
  run('data-badger', 'opencode', 'data-pipeline', 'Faster imports', 'finished', 130, { lastMessage: 'An import takes 4 minutes, not 19.' }),
];
const past = (displayName, dir, model, effort, modelId, branch, hoursAgo, summary, extra = {}) =>
  ({ displayName, sid: `${dir}-${hoursAgo}`, dir: `${P}/${dir}`, model, effort, modelId, branch, ts: ago(hoursAgo * 60), summary, prompts: [], ...extra });
// Summaries follow the agent's format: four sentences, on the goal, the work, the status and what is next.
const PINNED = [
  past('[Claude] storefront · Ship release 2.4', 'storefront', 'opus', 'high', 'opus', 'release/2.4', 26,
    'Prepare release 2.4 of the storefront app for both app stores. Payments, emailed receipts and analytics are merged, and the release branch builds signed packages. The release candidate passed every test and a manual checkout on two phones. Next: take new store screenshots, then submit it for review.'),
];
const RESUMABLE = [
  past('[Codex] api-gateway · One login check', 'api-gateway', 'gpt-6.1-sol', 'medium', 'codex:gpt-6.1-sol', 'main', 3,
    'Make every route of the API gateway read the signed-in user the same way. Token checks moved from twelve handlers into one middleware, which all routes now use. Unit and contract tests pass, but the load test on staging has not run yet. Next: run it, then delete the old token helper.'),
  past('[OpenCode] infra · Staging to Postgres 17', 'infra', 'opencode/big-pickle', null, 'opencode:opencode/big-pickle', 'main', 5,
    'Move the staging database to Postgres 17 without breaking the nightly reports that read from it. A migration script, a version check on deploy and instructions for going back are in place. Staging runs on 17 and last night’s reports came out right. Next: rehearse the rollback, then pick a date for production.',
    { variant: 'default' }),
  past('[Claude] docs-site · Easier start guide', 'docs-site', 'sonnet', 'medium', 'sonnet', 'main', 20,
    'Make the documentation site friendlier for newcomers, focusing on the getting-started guide and the code examples across every page. Rewrote the guide around a five-minute first project and added a copy button with keyboard support to every code block. The site builds cleanly and all link checks pass locally, but nobody has read the new guide on a phone yet. Check the guide on a phone, replace the outdated install screenshots, then publish the updated site.'),
  past('[Claude] mobile-app · Camera crash on Android 15', 'mobile-app', 'opus', 'xhigh', 'opus', 'main', 28,
    'Fix the Android 15 crash that happens when people open the camera after denying camera access in the system settings. Made the camera screen check permission before starting the preview and explain the problem, with a button that opens the app settings. Latest result: a regression test reproduces the original crash and now passes, but the fix was only checked on an Android 15 emulator. Confirm the fix on a physical Android 15 phone before it goes into the next beta.'),
  past('[Codex] data-pipeline · Keep failed exports', 'data-pipeline', 'gpt-6.1-sol', 'low', 'codex:gpt-6.1-sol', 'main', 70,
    'Stop the nightly export from silently dropping batches whenever the warehouse connection times out under heavy load. Failed batches now retry three times with backoff, and anything still failing lands in a dead-letter table with its error. Latest result: the retry path passes its tests and survived two simulated timeouts locally, but it has not seen production traffic. Watch the first three production runs and alert the data team if the dead-letter table grows.'),
];
const SESSIONS = {
  running: RUNNING, pinned: PINNED, resumable: RESUMABLE, projects: FOLDERS.map(name => ({ dir: `${P}/${name}`, ts: NOW })),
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
const PLACES = { favorites: [`${P}/storefront`, `${P}/mobile-app`], recents: FOLDERS.map(f => `${P}/${f}`) };

/* ---------- Chat: transcript events as the agent sends them ---------- */
let n = 0;
const user = (text, min) => ({ type: 'user', uuid: `u${++n}`, ts: ago(min), message: { content: text } });
const say = (text, min) => ({ type: 'assistant', ts: ago(min), message: { id: `m${++n}`, content: [{ type: 'text', text }] } });
const call = (id, name, input, min) => ({ type: 'assistant', ts: ago(min), message: { id: `m${++n}`, content: [{ type: 'tool_use', id, name, input }] } });
const done = (id, content) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });
const file = f => `${P}/storefront/src/checkout/${f}`;

const CHATS = {
  'storefront-panda': {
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
    state: { working: true, settings: { model: 'claude-opus-5-6' }, // no effort: a phone's bar would cut it off
      todo: [
        { text: 'Find where checkout validates fields', status: 'completed' },
        { text: 'Add UK and US postcode rules', status: 'completed' },
        { text: 'Show the error under the field', status: 'completed' },
        { text: 'Run the checkout tests', status: 'in_progress' },
        { text: 'Check the payment step', status: 'pending' },
      ] },
  },
  'mobile-koala': {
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
    `${dim('>')} Run the checkout tests and fix failures`,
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
    case '/api/past': return json({ pinned: PINNED, sessions: RESUMABLE, more: false });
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
  .screen::after { content: ''; position: absolute; left: 50%; bottom: 8px; width: 36%; height: 4px; margin-left: -18%; border-radius: 2px; background: #fff; mix-blend-mode: difference; }
  .over { position: absolute; right: 48px; bottom: 48px; }`;
const win = (png, w, bar = '#ddd8c9') => `<div class="win" style="--w:${w}px;--bar:${bar}"><div class="bar"><i></i><i></i><i></i></div><img src="${src(png)}"></div>`;
// The status bar is painted from the screenshot's top edge in compose(), as a phone's own would be.
const phone = (png, w) => `<div class="phone" style="--p:${w}px"><div class="screen">
  <div class="status"><span>9:41</span><svg viewBox="0 0 46 13" fill="currentColor">
    <rect x="0" y="8" width="3" height="5" rx="1"/><rect x="5" y="5.5" width="3" height="7.5" rx="1"/><rect x="10" y="3" width="3" height="10" rx="1"/><rect x="15" y="0.5" width="3" height="12.5" rx="1"/>
    <rect x="23" y="0.5" width="20" height="12" rx="3.5" fill="none" stroke="currentColor" stroke-opacity=".45"/><rect x="25" y="2.5" width="14" height="8" rx="2"/><rect x="44" y="4.5" width="1.6" height="4" rx=".8" fill-opacity=".45"/></svg></div>
  <div class="island"></div><img src="${src(png)}"></div></div>`;

/* ---------- Shots ---------- */
const DESKTOP = { width: 1280, height: 860 }, HERO = { width: 1200, height: 700 };
let STREAM = { width: DESKTOP.width, height: DESKTOP.height - 101 }; // the Browser view's stage, guessed here and measured below once the view is open
const PHONE = { width: 430, height: 932 };

// Hinting pushes letters onto whole pixels, which leaves uneven gaps between them.
const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, args: ['--font-render-hinting=none'] });
const shootStream = async viewport => {
  const page = await browser.newPage({ viewport });
  await page.setContent(CHECKOUT_PAGE);
  const jpeg = await page.screenshot({ type: 'jpeg', quality: 92 });
  await page.close();
  return jpeg;
};
let jpeg = await shootStream(STREAM);

// `insets` are edges the page keeps clear of. A phone has the bar at its bottom.
async function dashboard({ viewport, dark = false, scale = 2, insets }) {
  const isPhone = viewport.width < 600;
  const context = await browser.newContext({
    viewport, deviceScaleFactor: scale, colorScheme: dark ? 'dark' : 'light', locale: 'en-GB', timezoneId: 'Europe/London',
    serviceWorkers: 'block', isMobile: isPhone, hasTouch: isPhone,
  });
  await context.route(`${ORIGIN}/**`, answer);
  await context.routeWebSocket(/\/api\/(live|chat|term|browser)\b/, socket(jpeg));
  const page = await context.newPage();
  await page.clock.setFixedTime(NOW);
  await (await context.newCDPSession(page)).send('Emulation.setSafeAreaInsetsOverride', { insets: insets ?? { bottom: isPhone ? 30 : 0 } });
  await page.goto(ORIGIN);
  await page.waitForSelector('#home [data-past]');
  await page.evaluate(() => document.fonts.ready.then(() => true));
  return page;
}
const settle = page => page.waitForTimeout(600);
const shoot = (page, opts) => page.screenshot({ animations: 'disabled', caret: 'hide', ...opts });

async function openChat(page, name) {
  await page.click(`[data-chat="${name}"]`);
  await page.waitForSelector('#chat-log > *');
  await page.mouse.move(0, 0); // or what comes to lie under it lights up
  await settle(page);
}

{
  // The Browser view's stage decides the stream's frame: measure it with the
  // view open, and take the picture at the stage's own size, so it fills it.
  const page = await dashboard({ viewport: DESKTOP });
  await page.click('#home [data-web]');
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
  const page = await dashboard({ viewport: HERO, dark, insets: { right: 64 } }); // the phone stands there
  await settle(page);
  shots[dark ? 'deskDark' : 'desk'] = await shoot(page);
  await page.context().close();
  const phonePage = await dashboard({ viewport: PHONE, dark });
  await openChat(phonePage, 'storefront-panda');
  shots[dark ? 'chatWorkDark' : 'chatWork'] = await shoot(phonePage);
  await phonePage.context().close();
}
{
  const page = await dashboard({ viewport: PHONE });
  await page.click('#new-fab');
  await page.fill('#dir', `${P}/storefront/packages/checkout`);
  await page.waitForTimeout(800); // the model list reloads for the folder, and that closes an open menu
  await page.click('#model .cb-trigger');
  await page.evaluate(() => { const dir = document.querySelector('#dir'); dir.scrollLeft = dir.scrollWidth; }); // the end of the path, as after choosing a folder
  await settle(page);
  shots.launch = await shoot(page);
  await page.keyboard.press('Escape');
  await page.click('#new-cancel');
  await openChat(page, 'mobile-koala');
  await page.waitForSelector('.chat-card-q'); // the question card, which the phone's chat picture shows
  await page.click('#chat-cards .chat-card-opt >> nth=0');
  await settle(page);
  shots.ask = await shoot(page);
  await page.click('#chat-close');
  await page.waitForSelector('#chat', { state: 'hidden' });
  await openChat(page, 'storefront-panda');
  await page.click('#chat-term');
  await page.waitForTimeout(1000);
  shots.term = await shoot(page);
  await page.context().close();
}
{
  const page = await dashboard({ viewport: DESKTOP });
  await page.click('#home [data-web]');
  await page.waitForSelector('#browser-screen[src]');
  await settle(page);
  shots.browser = await shoot(page);
  await page.context().close();
}
{
  const page = await dashboard({ viewport: HERO });
  await page.click('#new-fab');
  await page.click('#browse');
  await page.waitForSelector('#picker-list .pk-row');
  await page.mouse.move(0, 0);
  await settle(page);
  shots.picker = await shoot(page);
  await page.context().close();
}
{
  // Earlier, its first row unfolded, in a window just high enough for the list to end with it.
  const page = await dashboard({ viewport: DESKTOP });
  for (const i of [0, 1, 2]) await page.click(`#home [data-past] >> nth=${i}`);
  await settle(page);
  const height = await page.evaluate(() => {
    const home = document.querySelector('#home');
    return Math.ceil(2 * home.getBoundingClientRect().top + home.scrollHeight - home.scrollTop - document.querySelector('.h-earlier').getBoundingClientRect().top);
  });
  await page.setViewportSize({ width: DESKTOP.width, height });
  await page.evaluate(() => { document.querySelector('#home').scrollTop = 1e6; });
  await page.mouse.move(0, 0);
  await settle(page);
  shots.resumable = await shoot(page);
  // The landing page's history picture: those three, with 10 px of margin around them.
  const clip = await page.evaluate(() => {
    const [first, , last] = [...document.querySelectorAll('.h-item.open')].map(e => e.getBoundingClientRect());
    return { x: first.left - 10, y: first.top - 10, width: last.right - first.left + 20, height: first.height + 20 };
  });
  shots.history = await shoot(page, { clip });
  await page.context().close();
}
{
  // The landing page's desktop scene, for the two sizes it ships in: no frame,
  // and storefront's chat open beside the list. In these viewports the plus
  // stands between two projects, and neither the list nor the chat ends in half a line.
  const scene = async (viewport, scale) => {
    const page = await dashboard({ viewport, scale });
    await openChat(page, 'storefront-panda');
    const shot = await shoot(page);
    await page.context().close();
    return shot;
  };
  shots.desktop = await scene({ width: 1232, height: 770 }, 2560 / 1232);
  shots.share = await scene({ width: 1221, height: 641 });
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
  `<div style="padding:0 268px 100px 0">${win(desk, 1180, bar)}</div><div class="over">${phone(chat, 300)}</div>`;
await compose('hero-light.png', hero(shots.desk, shots.chatWork));
await compose('hero-dark.png', hero(shots.deskDark, shots.chatWorkDark, '#262522'));
await compose('phone-launch.png', phone(shots.launch, 360));
await compose('phone-chat.png', phone(shots.ask, 360));
await compose('phone-terminal.png', phone(shots.term, 360));
await compose('terminal.webp', phone(shots.term, 360), true);
await compose('browser-view.png', win(shots.browser, 1180));
await compose('browser.webp', win(shots.browser, 1180), true);
await compose('folder-picker.png', win(shots.picker, 1180));
await compose('resumable.png', win(shots.resumable, 1180));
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
