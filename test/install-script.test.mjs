// The setup command is copy-pasted by hand into a shell we never see — Termux
// on Android, WSL on Windows — so it is tested as a shell script. The three
// functions that build it are evaluated as written in app.js, not re-typed
// here: a second copy of the text could drift from the one that ships.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, chmodSync, copyFileSync, existsSync, statSync, rmSync, readdirSync } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import vm from 'node:vm';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

// Async, not execFileSync: the handoff server below runs in this process, and a
// synchronous child would block the event loop that has to answer its curl.
// Every shell step has a ceiling, so a stuck child fails its test instead of
// holding the file open until the CI job times out.
const execFileAsync = promisify(execFile);
const run = (file, args, opts = {}) => execFileAsync(file, args, { timeout: 30_000, ...opts });

const AGENT = '#!/bin/sh\ntouch "$HOME/agent-started"\nprintf "%s" "${SSL_CERT_FILE-}" > "$HOME/agent-cert-file"\nprintf "%s" "${TMUX-}" > "$HOME/agent-tmux"\nsleep 2\n';
// A port nothing else here is using: "down" must be decided from the agent's
// own port, not from whatever else happens to be listening.
const PORT = 23274;

const src = () => readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

const shipped = (() => {
  const js = src();
  const from = js.indexOf('const setupScript =');
  const to = js.indexOf('async function showSetup');
  assert.ok(from > 0 && to > from, 'app.js still defines the setup helpers in one block');
  return vm.runInNewContext(`${js.slice(from, to)}; ({ setupScript, fetchLine, keepAwakeLine })`);
})();

/** The shipped command for one platform, assembled the way showSetup does. */
const setupScript = (kind, source) =>
  shipped.setupScript(shipped.fetchLine(kind, source), PORT, kind);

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
  // A shell opened inside a tmux pane must not hand its tmux server to the agent.
  rmSync(join(HOME, 'agent-tmux'), { force: true });
  await run('bash', ['-c', '. "$HOME/.bashrc"; sleep 0.5'], {
    env: { ...env, TMUX: '/tmp/tmux-pane-server,1,0' },
  });
  assert.equal(readFileSync(join(HOME, 'agent-tmux'), 'utf8'), '', 'the agent does not inherit $TMUX');
  assert.equal(bashrc().match(/env -u TMUX/g).length, 1, 'one patched launch line, however many pastes');
  rmSync(join(HOME, 'agent-cert-file'), { force: true });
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

// The launch line as earlier releases wrote it: bare, then with the certificate fix.
for (const [name, prefix] of [['original', ''], ['certificate-patched', 'SSL_CERT_FILE="${SSL_CERT_FILE:-$PREFIX/etc/tls/cert.pem}" ']]) test(`the Termux command patches a ${name} startup block`, async () => {
  const { url, server } = await handoff();
  const HOME = mkdtempSync(join(tmpdir(), 'cdash-home-'));
  writeFileSync(join(HOME, '.bashrc'), `# user shell configuration
export CDASH_TEST_SETTING=keep
# claude-dashboard: start the agent whenever this shell opens, unless it is up
if ! curl -fsS -m 1 http://127.0.0.1:${PORT}/api/health >/dev/null 2>&1; then
  termux-wake-lock 2>/dev/null
  ${prefix}nohup "$HOME/cdash-agent" >"$HOME/cdash-agent.log" 2>&1 </dev/null &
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
