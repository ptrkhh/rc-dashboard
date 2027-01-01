// The setup command is copy-pasted by hand into a shell we never see — Termux
// on Android, WSL on Windows — so it is tested as a shell script. The three
// functions that build it are evaluated as written in app.js, not re-typed
// here: a second copy of the text could drift from the one that ships.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, chmodSync, copyFileSync, existsSync, statSync, lstatSync, rmSync, readdirSync, readlinkSync, symlinkSync, mkdirSync } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import vm from 'node:vm';
import { createServer } from 'node:http';
import os from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

// Async, not execFileSync: the handoff server below runs in this process, and a
// synchronous child would block the event loop that has to answer its curl.
// Every shell step has a ceiling, so a stuck child fails its test instead of
// holding the file open until the CI job times out.
const execFileAsync = promisify(execFile);
const run = (file, args, opts = {}) => execFileAsync(file, args, { timeout: 30_000, ...opts });

// Every folder these tests make goes in this one, removed at the end. Retries: an agent a test started may still write to it.
const TMP = mkdtempSync(join(os.tmpdir(), 'cdash-install-'));
const tmpdir = () => TMP;
after(() => rmSync(TMP, { recursive: true, force: true, maxRetries: 10 }));

const AGENT = '#!/bin/sh\ntouch "$HOME/agent-started"\nprintf "%s" "${SSL_CERT_FILE-}" > "$HOME/agent-cert-file"\nsleep 2\n';
// A port nothing else here is using: "down" must be decided from the agent's
// own port, not from whatever else happens to be listening.
const PORT = 23274;

const src = () => readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

const shipped = (() => {
  const js = src();
  const from = js.indexOf('const setupScript =');
  const to = js.indexOf('async function showSetup');
  assert.ok(from > 0 && to > from, 'app.js still defines the setup helpers in one block');
  return vm.runInNewContext(`${js.slice(from, to)}; ({ setupScript, fetchLine, keepAwakeLine, desktopScript })`);
})();

/** The shipped command for one platform, assembled the way showSetup does. */
const setupScript = (kind, source, tools) =>
  shipped.setupScript(shipped.fetchLine(kind, source), PORT, kind, tools);

/** Stands in for the app's loopback handoff on Android. */
async function handoff() {
  const server = createServer((_, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(AGENT);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}/cdash-agent`, server };
}

/** A loopback port with no listener on it: curl is refused at once, not left to time out. */
async function closedPort() {
  const probe = createServer();
  await new Promise(r => probe.listen(0, '127.0.0.1', r));
  const { port } = probe.address();
  await new Promise(r => probe.close(r));
  return port;
}

/** Resolves to the signal `child` died of, or null if it is still alive after `ms`. */
async function stopSignal(child, ms) {
  const deadline = Date.now() + ms;
  while (child.signalCode === null && child.exitCode === null && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 100));
  }
  return child.signalCode;
}

/** Live processes whose name or command line contains `needle`, as the kernel reports them. */
function procsNamed(needle) {
  const found = readdirSync('/proc').filter(d => /^\d+$/.test(d)).flatMap(pid => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const [, comm, state] = /^\d+ \((.*)\) (\S)/.exec(stat);
      const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
      return comm.includes(needle) || cmd.includes(needle) ? [`${pid} ${state} [${cmd}]`] : [];
    } catch {
      return [];
    }
  });
  return found.length ? found.join('; ') : 'none';
}

/** Everything after the fetch is identical on both platforms, so assert it once. */
async function checkCommon(script, HOME) {
  const dir = mkdtempSync(join(tmpdir(), 'cdash-paste-'));
  const file = join(dir, 'setup.sh');
  writeFileSync(file, script);
  const env = { ...process.env, HOME, PREFIX: join(HOME, 'prefix with spaces'), SSL_CERT_FILE: '' };
  const paste = () => run('bash', [file], { env });

  // A syntax error would surface in the user's shell, one paste too late.
  await run('bash', ['-n', file]);
  // The hint hangs off the fetch with `||`, so it must stay silent when the fetch works.
  const { stderr } = await paste();
  assert.doesNotMatch(stderr, /could not reach the app/i, 'no failure hint on a good fetch');

  const agent = join(HOME, 'cdash-agent');
  assert.equal(readFileSync(agent, 'utf8'), AGENT, 'delivered byte for byte');
  assert.ok(statSync(agent).mode & 0o111, 'executable');
  assert.ok(!existsSync(`${agent}.new`), 'no staging file left behind');

  const bashrc = () => readFileSync(join(HOME, '.bashrc'), 'utf8');
  const blocks = () => bashrc().split('claude-dashboard: start the agent').length - 1;
  assert.equal(blocks(), 1, 'one startup block');
  assert.match(bashrc(), new RegExp(`127\\.0\\.0\\.1:${PORT}/api/health`),
    'the guard checks the agent on its own port');

  // Pasting again — the "reinstall" case the dialog offers — must not stack a
  // second copy into .bashrc.
  await paste();
  assert.equal(blocks(), 1, 'still one startup block after a second paste');

  // Opening the shell with the agent down must start it. curl is stubbed to
  // fail so "down" does not depend on that port being free on this machine.
  const bin = mkdtempSync(join(tmpdir(), 'cdash-bin-'));
  writeFileSync(join(bin, 'curl'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(bin, 'curl'), 0o755);
  env.PATH = `${bin}:${process.env.PATH}`;
  rmSync(join(HOME, 'agent-cert-file'), { force: true });
  await run('bash', ['-c', '. "$HOME/.bashrc"; sleep 0.5'], {
    env,
  });
  assert.ok(existsSync(join(HOME, 'agent-started')), 'the startup block launched the agent');
  const certFile = readFileSync(join(HOME, 'agent-cert-file'), 'utf8');
  rmSync(join(HOME, 'agent-cert-file'));
  await run('bash', ['-c', '. "$HOME/.bashrc"; sleep 0.5'], {
    env: { ...env, SSL_CERT_FILE: '/custom CA bundle.pem' },
  });
  assert.equal(readFileSync(join(HOME, 'agent-cert-file'), 'utf8'), '/custom CA bundle.pem',
    'an explicit certificate bundle is preserved');
  await run('pkill', ['-f', agent]).catch(() => {});
  return certFile;
}

test('the Termux command curls the agent out of the app and arms the shell', async () => {
  const { url, server } = await handoff();
  const HOME = mkdtempSync(join(tmpdir(), 'cdash-home-'));
  try {
    const script = setupScript('curl', url);
    assert.match(script, /termux-wake-lock/, 'Android holds a wake lock');
    assert.equal(await checkCommon(script, HOME), join(HOME, 'prefix with spaces/etc/tls/cert.pem'),
      'the agent inherits the Termux CA bundle in a new shell');
  } finally {
    server.close();
  }
});

test('the Termux command fixes the certificate path in an existing startup block', async () => {
  const { url, server } = await handoff();
  const HOME = mkdtempSync(join(tmpdir(), 'cdash-home-'));
  writeFileSync(join(HOME, '.bashrc'), `# user shell configuration
export CDASH_TEST_SETTING=keep
# claude-dashboard: start the agent whenever this shell opens, unless it is up
if ! curl -fsS -m 1 http://127.0.0.1:${PORT}/api/health >/dev/null 2>&1; then
  termux-wake-lock 2>/dev/null
  nohup "$HOME/cdash-agent" >"$HOME/cdash-agent.log" 2>&1 </dev/null &
fi
`);
  try {
    assert.equal(await checkCommon(setupScript('curl', url), HOME),
      join(HOME, 'prefix with spaces/etc/tls/cert.pem'));
    assert.match(readFileSync(join(HOME, '.bashrc'), 'utf8'), /export CDASH_TEST_SETTING=keep/,
      'unrelated shell configuration is preserved');
  } finally {
    server.close();
  }
});

test('the WSL command copies the agent off the Windows filesystem', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'cdash-home-'));
  // Stands in for /mnt/c/…, with the space a real Windows username can have.
  const winDir = mkdtempSync(join(tmpdir(), 'cdash-mnt-')) + '/Ada Lovelace';
  await run('mkdir', ['-p', winDir]);
  const source = join(winDir, 'cdash-agent');
  writeFileSync(source, AGENT);

  const script = setupScript('copy', source);
  assert.doesNotMatch(script, /termux-wake-lock/, 'nothing termux-shaped in a WSL .bashrc');
  assert.equal(await checkCommon(script, HOME), '', 'WSL keeps its default certificate lookup');
  assert.doesNotMatch(readFileSync(join(HOME, '.bashrc'), 'utf8'), /SSL_CERT_FILE/);
});

test('pasting again replaces an agent that is running, and stops the old one', async () => {
  const { url, server } = await handoff();
  const HOME = mkdtempSync(join(tmpdir(), 'cdash-home-'));
  const agent = join(HOME, 'cdash-agent');
  // A real executable: Linux refuses to open a *running* binary for writing
  // ("Text file busy"), which a shell-script stub would never show. Not a copy
  // of sleep: a multicall coreutils picks its program from the name it was
  // started as, so "cdash-agent" exits at once ("unknown program"). sh has no
  // such dispatch, and its loop keeps the process alive until it is stopped.
  copyFileSync('/bin/sh', agent);
  chmodSync(agent, 0o755);
  const running = spawn(agent, ['-c', 'while :; do sleep 1; done'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let runStderr = '';
  running.stderr.on('data', d => { runStderr += d; });
  let runExit = 'alive';
  running.once('exit', (code, signal) => { runExit = `code=${code} signal=${signal}`; });
  // Mentions the agent's path but is not the agent — an editor on its log, say.
  // The stop is anchored on the full command line, so this must survive.
  // "sleep 30; :" is not exec'd by the shell. A lone command is, and on dash
  // that drops the path from its command line, so the decoy would not mention it.
  const decoy = spawn('/bin/sh', ['-c', 'sleep 30; :', 'tail', `${agent}.log`], { stdio: 'ignore' });
  try {
    await Promise.all([once(running, 'spawn'), once(decoy, 'spawn')]);
    const before = procsNamed('cdash-agent');
    const file = join(mkdtempSync(join(tmpdir(), 'cdash-paste-')), 'setup.sh');
    writeFileSync(file, setupScript('curl', url));
    // -x traces every step to stderr, so a failure below shows which kill ran.
    const { stderr } = await run('bash', ['-x', file], { env: { ...process.env, HOME }, maxBuffer: 16 * 1024 * 1024 });
    assert.equal(readFileSync(agent, 'utf8'), AGENT, 'the new agent is in place');
    assert.ok(!existsSync(`${agent}.new`), 'no staging file left behind');
    // Left running, the old agent keeps answering the health check and the
    // startup guard never starts the new one — the stale-agent bug.
    const stopped = await stopSignal(running, 10_000);
    const trace = stderr.split('\n').filter(l => l.includes('cdash-agent') || l.includes('kill ')).slice(0, 20).join(' | ');
    assert.equal(stopped, 'SIGTERM',
      `the old agent was stopped. HOME=${HOME} pid=${running.pid} exit=${runExit} ` +
      `stub stderr=${runStderr.trim() || 'none'} before=${before} ` +
      `processes now: ${procsNamed('cdash-agent')}. Script trace: ${trace || 'none'}`);
    assert.equal(decoy.exitCode ?? decoy.signalCode, null, 'a process that only names the path was left alone');
  } finally {
    running.kill();
    decoy.kill();
    server.close();
    await run('pkill', ['-f', agent]).catch(() => {});
  }
});

test('a failed download leaves the agent that was already there', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'cdash-home-'));
  const agent = join(HOME, 'cdash-agent');
  writeFileSync(agent, '#!/bin/sh\nexit 0\n');
  chmodSync(agent, 0o755);
  const before = readFileSync(agent, 'utf8');
  const file = join(mkdtempSync(join(tmpdir(), 'cdash-paste-')), 'setup.sh');
  // Nothing listens on that port: curl fails, and the rename must not happen.
  writeFileSync(file, setupScript('curl', `http://127.0.0.1:${await closedPort()}/cdash-agent`));
  await run('bash', [file], { env: { ...process.env, HOME } }).catch(() => {});
  assert.equal(readFileSync(agent, 'utf8'), before, 'the old agent is untouched');
  assert.ok(!existsSync(`${agent}.new`), 'no partial download left behind');
  await run('pkill', ['-f', agent]).catch(() => {});
});

test('the Termux command says why it cannot reach the app, and what to do', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'cdash-home-'));
  const agent = join(HOME, 'cdash-agent');
  writeFileSync(agent, '#!/bin/sh\nexit 0\n');
  chmodSync(agent, 0o755);
  const file = join(mkdtempSync(join(tmpdir(), 'cdash-paste-')), 'setup.sh');
  // The state a pasted command is in once Android has stopped the app that
  // printed it: its loopback server died with it, so the port refuses.
  writeFileSync(file, setupScript('curl', 'http://127.0.0.1:1/cdash-agent'));
  const { stderr } = await run('bash', [file], { env: { ...process.env, HOME } }).catch(e => e);
  assert.match(stderr, /could not reach the app/i, 'names the failure rather than ending on curl\'s error');
  assert.match(stderr, /split-screen/, 'says how to keep the app alive while pasting');
  assert.match(stderr, /copy/i, 'says to fetch a fresh command: a relaunched app has a new port');
  await run('pkill', ['-f', agent]).catch(() => {});
});

test('the WSL command gives no Android advice when its copy fails', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'cdash-home-'));
  const file = join(mkdtempSync(join(tmpdir(), 'cdash-paste-')), 'setup.sh');
  writeFileSync(file, setupScript('copy', join(HOME, 'no such dir', 'cdash-agent')));
  const { stderr } = await run('bash', [file], { env: { ...process.env, HOME } }).catch(e => e);
  assert.match(stderr, /No such file/, 'cp\'s own error is still shown');
  assert.doesNotMatch(stderr, /app|Android|split-screen/i);
  await run('pkill', ['-f', join(HOME, 'cdash-agent')]).catch(() => {});
});

test('a truncated download leaves the agent that was already there', async () => {
  // Promises 1000 bytes, sends 10, hangs up: curl exits non-zero but has already
  // written a partial file, which is the case the && chain exists for. (A refused
  // connection, as above, writes nothing, so it cannot tell a chain from no chain.)
  const server = createServer((_, res) => {
    res.writeHead(200, { 'content-length': '1000' });
    res.write('0123456789');
    setTimeout(() => res.destroy(), 50);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const HOME = mkdtempSync(join(tmpdir(), 'cdash-home-'));
  const agent = join(HOME, 'cdash-agent');
  writeFileSync(agent, '#!/bin/sh\nexit 0\n');
  chmodSync(agent, 0o755);
  const before = readFileSync(agent, 'utf8');
  try {
    const file = join(mkdtempSync(join(tmpdir(), 'cdash-paste-')), 'setup.sh');
    writeFileSync(file, setupScript('curl', `http://127.0.0.1:${server.address().port}/cdash-agent`));
    await run('bash', [file], { env: { ...process.env, HOME } }).catch(() => {});
    assert.equal(readFileSync(agent, 'utf8'), before, 'a 10-byte fragment did not replace the agent');
    assert.ok(!existsSync(`${agent}.new`), 'and the partial download was cleaned up');
  } finally {
    server.close();
    await run('pkill', ['-f', agent]).catch(() => {});
  }
});

test('the WSL command survives a Windows path full of shell metacharacters', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'cdash-home-'));
  // $, backtick, double quote and backslash all stay live inside double quotes.
  const winDir = mkdtempSync(join(tmpdir(), 'cdash-mnt-')) + '/A $HOME "q" `x` \\y';
  await run('mkdir', ['-p', winDir]);
  const source = join(winDir, 'cdash-agent');
  writeFileSync(source, AGENT);
  await checkCommon(setupScript('copy', source), HOME);
});

/** Pastes the Termux command with `tools` ticked on a phone that has only `present`.
 *  PATH holds nothing but the utilities the command uses and stubs for what it installs, so
 *  neither this machine's own tools nor the network can answer for them. `broken` never install;
 *  `unlinked` do, but need a newer library than the phone has until `pkg upgrade`. */
async function pasteWithTools(tools, { present = [], broken = [], unlinked = [], url } = {}) {
  const HOME = mkdtempSync(join(tmpdir(), 'cdash-home-'));
  const bin = mkdtempSync(join(tmpdir(), 'cdash-bin-'));
  const { stdout } = await run('bash', ['-c', 'for c in bash sh cat chmod grep mv nohup rm sed sleep touch tr; do command -v "$c"; done; command -v curl']);
  const real = stdout.trim().split('\n');
  const curl = real.pop();
  for (const path of real) symlinkSync(path, join(bin, path.split('/').pop()));
  const stub = (name, text) => { writeFileSync(join(bin, name), `#!/bin/sh\n${text}\n`); chmodSync(join(bin, name), 0o755); };
  const start = name => unlinked.includes(name)
    ? `[ -e "$HOME/upgraded" ] || { echo 'CANNOT LINK EXECUTABLE "${name}": library "libssl.so.4" not found: needed by main executable' >&2; exit 1; }\n` : '';
  for (const name of present) stub(name, `${start(name)}echo mine`);
  for (const name of unlinked) writeFileSync(join(bin, `${name}.new`), `#!/bin/sh\n${start(name)}echo new\n`);
  const install = `[ -e "$HOME/cdash-agent" ] || echo "before the agent" >> "$HOME/log"
case " ${broken.join(' ')} " in *" $p "*) echo "E: Unable to locate package $p" >&2; exit 100 ;; esac
if [ -e "${bin}/$p.new" ]; then cat "${bin}/$p.new"; else printf '#!/bin/sh\\necho new\\n'; fi > "${bin}/$p"; chmod +x "${bin}/$p"`;
  stub('pkg', `echo "pkg $*" >> "$HOME/log"; [ "$1" != upgrade ] || { touch "$HOME/upgraded"; exit; }; for p; do :; done; [ "$p" = nodejs ] && p=node\n${install}`);
  writeFileSync(join(bin, 'claude-install.sh'), `echo claude-installer >> "$HOME/log"; p=claude\n${install}`);
  stub('curl', `case "$*" in
  *https://raw.githubusercontent.com/gtbuchanan/claude-code-termux/main/install.sh*)
    ${broken.includes('claude') ? 'exit 6' : `exec cat "${bin}/claude-install.sh"`} ;;
esac
exec "${curl}" "$@"`);
  const served = url ? null : await handoff();
  const file = join(HOME, 'setup.sh');
  writeFileSync(file, setupScript('curl', url ?? served.url, tools));
  try {
    const out = await run('bash', [file], { env: { ...process.env, HOME, PATH: bin, PREFIX: join(HOME, 'prefix') } });
    const log = existsSync(join(HOME, 'log')) ? readFileSync(join(HOME, 'log'), 'utf8').trim().split('\n') : [];
    return { ...out, log, tool: name => readFileSync(join(bin, name), 'utf8') };
  } finally {
    served?.server.close();
    await run('pkill', ['-f', join(HOME, 'cdash-agent')]).catch(() => {});
  }
}

test('ticked tools are installed after the agent, with what they need to run here', async () => {
  const { stdout, log } = await pasteWithTools(['claude', 'codex', 'opencode'], { present: ['git'] });
  assert.deepEqual(log, ['pkg install -y tmux', 'pkg install -y nodejs',
    'claude-installer', 'pkg install -y codex', 'pkg install -y opencode']);
  for (const signIn of ['claude auth login', 'codex login', 'opencode auth login']) {
    assert.ok(stdout.includes(signIn), `says how to sign in: ${signIn}`);
  }
  assert.doesNotMatch(stdout, /not working/i);
});

test('with no tool ticked the command installs nothing', async () => {
  assert.deepEqual((await pasteWithTools([])).log, []);
});

test('a tool that is already there is left alone', async () => {
  const all = ['tmux', 'git', 'node', 'claude', 'codex', 'opencode'];
  const { stdout, log, tool } = await pasteWithTools(['claude', 'codex', 'opencode'], { present: all });
  assert.deepEqual(log, [], 'nothing was downloaded');
  assert.match(tool('opencode'), /echo mine/, 'a hand-made launcher is not overwritten');
  assert.match(stdout, /codex login/, 'and it still counts as ready');
});

test('one tool that fails to install is named, and the others still install', async () => {
  // `curl … | bash` exits 0 when curl fails, so Claude Code covers an exit status that lies.
  const { stdout, log } = await pasteWithTools(['claude', 'codex', 'opencode'], { broken: ['claude', 'codex'] });
  assert.equal(log.at(-1), 'pkg install -y opencode');
  const [ready, failed] = stdout.split(/not working/i);
  assert.match(ready, /opencode auth login/);
  assert.doesNotMatch(ready, /claude auth login|codex login/);
  assert.match(failed, /claude.*gtbuchanan/, 'gives the command to retry');
  assert.match(failed, /pkg install -y codex/);
  assert.match(failed, /termux-change-repo/, 'an outdated mirror is the likely cause on Termux');
});

test('a tool that needs newer libraries than the phone has gets them, once', async () => {
  // Termux packages do not say which version of a library they need, so installing one on a
  // phone that was not upgraded for a while succeeds and leaves a program that cannot start.
  const present = ['tmux', 'git', 'node'];
  const fresh = await pasteWithTools(['codex', 'opencode'], { present, unlinked: ['codex', 'opencode'] });
  assert.deepEqual(fresh.log, ['pkg install -y codex', 'pkg upgrade -y', 'pkg install -y opencode']);
  assert.match(fresh.stdout, /codex login/);
  assert.doesNotMatch(fresh.stdout, /not working/i);

  const again = await pasteWithTools(['codex'], { present: [...present, 'codex'], unlinked: ['codex'] });
  assert.deepEqual(again.log, ['pkg upgrade -y'], 'pasting again repairs one that was left broken');
  assert.match(again.stdout, /codex login/);
});

test('no tool is installed when the agent could not be fetched', async () => {
  // Minutes of package output would push "could not reach the app" off the screen.
  const { stdout, stderr, log } = await pasteWithTools(['codex'], { url: `http://127.0.0.1:${await closedPort()}/cdash-agent` });
  assert.match(stderr, /could not reach the app/i);
  assert.deepEqual(log, []);
  assert.match(stdout, /tick/i, 'says to tick the tools again: a relaunched app forgets them');
});

test('the setup dialog offers the tools for where the command is pasted, and ticking one rewrites it', async () => {
  const js = src();
  const code = js.slice(js.indexOf('const setupScript ='), js.indexOf('/* ---------- Is the agent the one'));
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const boxes = [...html.matchAll(/<input type="checkbox" name="setup-tool" value="(\w+)">/g)].map(m => ({ value: m[1], checked: false }));
  assert.deepEqual(boxes.map(b => b.value), ['claude', 'codex', 'opencode']);
  const els = {};
  const $ = id => els[id] ||= { dataset: {}, showModal() {} };
  const document = { querySelectorAll: sel => sel === '[name="setup-tool"]:checked' ? boxes.filter(b => b.checked) : [] };
  let answer = async () => ({ kind: 'curl', source: 'http://127.0.0.1:1/cdash-agent', port: PORT });
  const context = { $, document, invoke: () => answer(), SHELL: {}, host: 'android', setupDismissed: false, chatOpenName: null };
  const wiring = js.match(/^\$\('#setup-tools'\)\.onchange = .*$/m)?.[0];
  vm.runInNewContext(`${code}; globalThis.showSetup = showSetup; ${wiring}`, context);
  const script = () => $('#setup-script').textContent;

  await context.showSetup();
  assert.equal($('#setup-tools').hidden, false);
  assert.doesNotMatch(script(), /pkg install/, 'nothing is ticked at first');
  boxes[1].checked = true;
  $('#setup-tools').onchange();
  assert.match(script(), /pkg install -y codex/);
  assert.doesNotMatch(script(), /pkg install -y opencode|gtbuchanan/);

  answer = async () => { throw new Error('no bundled agent'); };
  await context.showSetup();
  assert.equal($('#setup-tools').hidden, true);
  $('#setup-tools').onchange();
  assert.equal(script(), 'no bundled agent', 'the error is not replaced by a stale command');

  answer = async () => ({ kind: 'copy', source: '/mnt/c/cdash-agent', port: PORT });
  await context.showSetup();
  assert.equal($('#setup-tools').hidden, false);
  assert.match(script(), /^cp "\/mnt\/c\/cdash-agent"/m);
  assert.match(script(), /npm install -g .* @openai\/codex/);
  assert.doesNotMatch(script(), /pkg install|termux/i, 'Windows is not offered Termux packages');
  assert.match($('#setup-from-codex').textContent, /npmjs/);

  answer = async () => { throw new Error('asked for an agent the app already is'); };
  await context.showSetup('tools');
  assert.equal($('#setup-tools').hidden, false);
  assert.match(script(), /@openai\/codex/);
  assert.doesNotMatch(script(), /cdash-agent|bashrc/, 'on Linux and macOS there is no agent to install');
});

/** Runs the desktop command with `tools` ticked on a computer that has only `present`, whose
 *  PATH is stubs as in pasteWithTools. With `agent`, the file to copy it from, it runs the
 *  WSL command instead, which starts no agent: the curl here says one is up. `elsewhere` are in a folder of their own, as with nvm. */
async function pasteOnDesktop(tools, { present = [], elsewhere = [], node = 24, os = 'Linux', manager = 'apt-get', broken = [], agent } = {}) {
  const HOME = mkdtempSync(join(tmpdir(), "cdash home '"));
  const [bin, own] = ['bin', 'own'].map(d => { mkdirSync(join(HOME, d)); return join(HOME, d); });
  const { stdout } = await run('bash', ['-c', 'for c in bash sh cat chmod cp grep gzip ln mkdir mv paste rm sed sleep tar touch tr; do command -v "$c"; done']);
  for (const path of stdout.trim().split('\n')) symlinkSync(path, join(bin, path.split('/').pop()));
  const stub = (dir, name, text) => { writeFileSync(join(dir, name), `#!/bin/sh\n${text}\n`); chmodSync(join(dir, name), 0o755); };
  const nodeText = v => `[ "$1" != -e ] || exit ${v < 22 ? 1 : 0}\necho v${v}`;
  for (const name of present) stub(bin, name, name === 'node' ? nodeText(node) : 'echo mine');
  for (const name of elsewhere) stub(own, name, name === 'node' ? nodeText(node) : 'echo mine');
  const make = (dir, name) => `printf '#!/bin/sh\\necho new\\n' > "${dir}/${name}"; chmod +x "${dir}/${name}"`;
  const log = 'echo "${0##*/} $*" >> "$HOME/log"';
  stub(bin, 'uname', `[ "$1" = -m ] && echo x86_64 || echo ${os}`);
  stub(bin, 'id', 'echo 1000');
  stub(bin, 'sudo', `${log}\nexec "$@"`);
  const install = `for p; do :; done; case " ${broken.join(' ')} update " in *" $p "*) exit 1 ;; esac\nprintf '#!/bin/sh\\necho new\\n' > "${bin}/$p"; chmod +x "${bin}/$p"`;
  if (manager) stub(bin, manager, `${log}\n${install}`);
  // What nodejs.org serves: a sum list naming the build, and an archive of it.
  const dist = join(HOME, 'node-v24.1.0-linux-x64');
  mkdirSync(join(dist, 'bin'), { recursive: true });
  stub(join(dist, 'bin'), 'node', nodeText(24));
  stub(join(dist, 'bin'), 'npx', 'exit 0');
  stub(join(dist, 'bin'), 'npm', `echo "npm $*" >> "$HOME/log"
for p; do :; done; p=\${p##*/}; [ "$p" = cli ] && p=opencode
[ "$1 $2 $3" = "install -g --prefix" ] && [ "$4" = "$HOME/.local" ] || exit 1
case " ${broken.join(' ')} " in *" $p "*) exit 1 ;; esac
${make('$HOME/.local/bin', '$p')}`);
  if (present.includes('node')) copyFileSync(join(dist, 'bin/npm'), join(bin, 'npm'));
  if (elsewhere.includes('node')) copyFileSync(join(dist, 'bin/npm'), join(own, 'npm'));
  await run('tar', ['-czf', join(HOME, 'node.tgz'), '-C', HOME, 'node-v24.1.0-linux-x64']);
  stub(bin, 'curl', `echo "curl $*" >> "$HOME/log"
case "$*" in
  *SHASUMS256.txt) printf 'aa  node-v24.1.0-darwin-arm64.tar.gz\\nbb  node-v24.1.0-linux-x64-musl.tar.gz\\ncc  node-v24.1.0-linux-x64.tar.gz\\n' ;;
  */node-v24.1.0-linux-x64.tar.gz) cat "$HOME/node.tgz" ;;
  *claude.ai/install.sh) ${broken.includes('claude') ? 'exit 6' : `echo '${make('$HOME/.local/bin', 'claude').replace(/'/g, `'\\''`)}'`} ;;
  *Homebrew*) echo 'echo homebrew >> "$HOME/log"' ;;
esac`);
  const script = agent ? setupScript('copy', agent, tools) : shipped.desktopScript(tools);
  const out = await run('bash', ['-c', script], { env: { HOME, PATH: `${own}:/mnt/c/Windows:${bin}` } });
  const ran = existsSync(join(HOME, 'log')) ? readFileSync(join(HOME, 'log'), 'utf8').trim().split('\n') : [];
  // The stubs' folder is no system folder, so what is found there is linked too: not installed.
  const local = join(HOME, '.local/bin');
  const installed = readdirSync(local).filter(f => !lstatSync(join(local, f)).isSymbolicLink() || !readlinkSync(join(local, f)).startsWith(bin)).sort();
  return { ...out, HOME, ran, installed };
}

test('the desktop command installs what is missing, all but tmux and git without a password', async () => {
  const { stdout, HOME, ran, installed } = await pasteOnDesktop(['claude', 'codex', 'opencode'], { present: ['git'] });
  assert.deepEqual(ran.filter(l => l.startsWith('sudo')), ['sudo apt-get update', 'sudo apt-get install -y tmux']);
  assert.deepEqual(installed, ['claude', 'codex', 'node', 'npm', 'npx', 'opencode']);
  assert.ok(stdout.includes(`codex: sign in with: ${HOME}/.local/bin/codex login`), 'in full: a new folder is not on this shell\'s PATH');
  assert.doesNotMatch(stdout, /not working/i);
});

test('the desktop command leaves alone what is there, and links what the agent would not find', async () => {
  const all = ['tmux', 'git', 'claude'];
  const own = await pasteOnDesktop(['claude', 'codex'], { present: all, elsewhere: ['node', 'codex'] });
  assert.deepEqual(own.ran, ['curl --version'], 'nothing was downloaded');
  assert.ok(own.installed.includes('node') && own.installed.includes('codex'));
  assert.equal(readlinkSync(join(own.HOME, '.local/bin/codex')), join(own.HOME, 'own/codex'));

  const old = await pasteOnDesktop([], { present: all, elsewhere: ['node'], node: 18 });
  assert.match(old.stdout, /not working[^]*node: install Node\.js 22 or later, or update/i);
  assert.ok(!old.installed.includes('node'), 'an old one is not linked: it would hide the update');
});

test('the desktop command names what failed, and uses the package manager that is there', async () => {
  const { stdout } = await pasteOnDesktop(['claude', 'codex', 'opencode'], { present: ['tmux', 'git'], broken: ['claude', 'codex'] });
  const [ready, failed] = stdout.split(/not working/i);
  assert.match(ready, /opencode auth login/);
  assert.doesNotMatch(ready, /claude auth login|codex login/);
  assert.match(failed, /claude: try again with: curl .*claude\.ai/);
  assert.match(failed, /codex: try again with: npm install -g --prefix ".*\.local" @openai\/codex/);

  assert.ok((await pasteOnDesktop([], { present: ['git', 'node'], manager: 'dnf' })).ran.includes('sudo dnf install -y tmux'));
  assert.match((await pasteOnDesktop([], { present: ['git', 'node'], manager: null })).stdout, /Install tmux with your package manager/);
  const mac = await pasteOnDesktop([], { present: ['git', 'node'], os: 'Darwin', manager: null });
  assert.ok(mac.ran.includes('homebrew'), 'Homebrew is installed when missing');
  const brewed = await pasteOnDesktop([], { present: ['git', 'node'], os: 'Darwin', manager: 'brew' });
  assert.deepEqual(brewed.ran.filter(l => !l.startsWith('curl')), ['brew install tmux'], 'and never run with sudo');
});

test('the WSL command installs the agent, then the ticked tools, which Windows\' own do not stand in for', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cdash-win-'));
  writeFileSync(join(dir, 'cdash-agent'), AGENT);
  const { stdout, HOME, installed } = await pasteOnDesktop(['codex'], { present: ['tmux', 'git'], agent: join(dir, 'cdash-agent') });
  assert.equal(readFileSync(join(HOME, 'cdash-agent'), 'utf8'), AGENT);
  assert.ok(installed.includes('codex') && installed.includes('node'));
  assert.match(stdout, /codex: sign in with/);

  const failed = await pasteOnDesktop(['codex'], { present: ['tmux', 'git'], agent: join(dir, 'gone') });
  assert.match(failed.stdout, /No coding tools were installed/);
  assert.deepEqual([failed.ran.filter(l => /npm|sudo/.test(l)), failed.installed], [[], []]);
});
