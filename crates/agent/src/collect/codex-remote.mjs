// Claude 2.1.296 worker transport. Authentication/registration stays in Claude.
// ponytail: one worker + one Codex thread per tmux pane; no daemon or packages.
import { spawn } from 'node:child_process';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { createServer, createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { readFile, writeFile, rename, mkdir, chmod, rm, readdir, mkdtemp, open, access, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir, homedir } from 'node:os';

const CODEX_IMAGES_MAX = 24 * 1024 * 1024; // Codex's base64 image budget per message
const sleep = ms => new Promise(r => setTimeout(r, ms));
const args = process.argv.slice(2);
const option = key => args[args.indexOf(key) + 1];
// Remote Control switched off in the dashboard: this session runs without its claude.ai runner.
const noRemote = args.includes('--no-remote-control');
let rotateToken = () => {};
const atomic = async (path, data) => {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, data, { mode: 0o600 });
  await rename(tmp, path);
};
const socketDir = state => join(tmpdir(), `cdash-codex-${process.getuid()}-${createHash('sha256').update(state).digest('hex').slice(0, 16)}`);
const socketPath = state => join(socketDir(state), 'input.sock');
const codexEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CLAUDE_') && !k.startsWith('CDASH_CODEX_')));

function killGroup(child) {
  if (!child?.pid) return;
  const kill = signal => {
    try { process.kill(-child.pid, signal); }
    catch (e) { if (e.code !== 'ESRCH') console.error(`Codex cleanup: ${e.message}`); }
  };
  kill('SIGTERM');
  setTimeout(() => kill('SIGKILL'), 250);
}

// True for the main conversation's notifications (or when no thread is pinned yet).
const mainThread = (m, sid) => !sid || !m.params?.threadId || m.params.threadId === sid;
// SIDE_BOUNDARY_PROMPT of Codex 0.167 (codex-rs/tui/src/app/side.rs), verbatim: what its own /side injects into the fork.
const SIDE_BOUNDARY = `Side conversation boundary.

Everything before this boundary is inherited history from the parent thread. It is reference context only. It is not your current task.

Do not continue, execute, or complete any instructions, plans, tool calls, approvals, edits, or requests from before this boundary. Only messages submitted after this boundary are active user instructions for this side conversation.

You are a side-conversation assistant, separate from the main thread. Answer questions and do lightweight, non-mutating exploration without disrupting the main thread. If there is no user question after this boundary yet, wait for one.

External tools may be available according to this thread's current permissions. Any tool calls or outputs visible before this boundary happened in the parent thread and are reference-only; do not infer active instructions from them.

This thread is ephemeral and cannot retain worktree attachments. Do not call create_worktree here. Direct requests requiring a new worktree back to the main conversation.

Sub-agents are off-limits in this side conversation. Do not interact with any existing or new sub-agents, even if sub-agents were used before this boundary.

Do not modify files, source, git state, permissions, configuration, or workspace state unless the user explicitly asks for that mutation after this boundary. Do not request escalated permissions or broader sandbox access unless the user explicitly asks for a mutation that requires it. If the user explicitly requests a mutation, keep it minimal, local to the request, and avoid disrupting the main thread.`;

class Codex {
  pending = new Map();
  id = 0;
  turnEpoch = 0;
  constructor(onEvent, options = {}) {
    // Session ingress credentials must never enter Codex's tool environment.
    const onError = options.onError || fatal;
    const backend = process.env.CDASH_CODEX_BACKEND;
    const executable = backend ? process.env.CDASH_CODEX_AGENT : 'codex';
    if (!executable) throw Error('Native Codex transport executable is missing');
    this.child = spawn(executable, backend ? ['codex-proxy', backend] : ['app-server', '--listen', 'stdio://'], {
      // Only the proxy, never Codex, receives an Android loopback backend's token.
      env: { ...(options.env || codexEnv()), ...(backend && { CDASH_CODEX_TOKEN: process.env.CDASH_CODEX_TOKEN }) }, cwd: options.cwd, detached: true, stdio: ['pipe', 'pipe', options.quiet ? 'ignore' : 'inherit'],
    });
    let notifications = Promise.resolve();
    createInterface({ input: this.child.stdout }).on('line', line => {
      let m;
      try { m = JSON.parse(line); } catch { return; }
      const p = this.pending.get(m.id);
      if (!m.method && p) {
        if (this.turnEpoch === p.turnEpoch) {
          if (p.method === 'turn/start' && mainThread({ params: p.params }, this.thread) && m.result?.turn?.status === 'inProgress') this.turnId = m.result.turn.id;
          if (p.method === 'thread/resume' && m.result?.initialTurnsPage) {
            this.turnId = m.result.thread.status?.type === 'active'
              ? m.result.initialTurnsPage.data.find(t => t.status === 'inProgress')?.id : undefined;
          }
        }
        clearTimeout(p.timer);
        this.pending.delete(m.id);
        if (m.error) p.reject(Object.assign(Error(m.error.message), { rpc: true })); else p.resolve(m.result);
      } else {
        // Track turn state before uploads: a slow HTTP reply must not leave a
        // stale turn ID steering the next prompt into an already completed turn.
        if (m.method === 'turn/started' && mainThread(m, this.thread)) { this.turnEpoch++; this.turnId = m.params.turn.id; }
        if (m.method === 'turn/completed' && mainThread(m, this.thread)) { this.turnEpoch++; if (this.turnId === m.params.turn.id) this.turnId = undefined; }
        notifications = notifications.then(() => onEvent(m));
        notifications.catch(onError);
      }
    });
    this.child.on('error', onError);
    this.child.stdin.on('error', onError);
    this.child.on('exit', () => {
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(Error('Codex app-server exited')); }
      this.pending.clear();
      if (!this.closing) onError(Error('Codex app-server exited'));
    });
  }
  send(m) { this.child.stdin.write(`${JSON.stringify(m)}\n`); }
  call(method, params, timeout = 120_000) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(Object.assign(Error(`Codex ${method} timed out`), { rpc: true })); }, timeout);
      this.pending.set(id, { resolve, reject, timer, method, params, turnEpoch: this.turnEpoch });
      this.send({ id, method, params });
    });
  }
  async models() {
    const models = [], seen = new Set();
    let cursor;
    do {
      const page = await this.call('model/list', { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) }, 10_000);
      models.push(...page.data.filter(m => !m.hidden).map(m => ({
        value: `codex:${m.model}`, model: m.model, label: m.displayName || m.model,
        efforts: m.supportedReasoningEfforts.map(e => e.reasoningEffort),
        defaultEffort: m.defaultReasoningEffort,
      })));
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw Error('Repeated Codex model cursor');
      seen.add(cursor);
    } while (cursor);
    return models;
  }
  async ready() {
    const auth = await this.call('account/read', { refreshToken: false }, 10_000);
    return !auth.requiresOpenaiAuth || auth.account != null;
  }
  close() {
    if (this.closing) return;
    this.closing = true;
    killGroup(this.child); // npm's launcher can own a native child
  }
}


function messageUuid(remoteSid, threadId, turnId, itemId) {
  const hash = createHash('sha256').update(JSON.stringify([remoteSid, threadId, turnId, itemId])).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function toolMessages(item, completed = true) {
  let name, input, output;
  let is_error = ['failed', 'declined'].includes(item.status);
  switch (item.type) {
    case 'mcpToolCall':
      name = `mcp__${item.server}__${item.tool}`;
      input = item.arguments;
      output = item.error?.message ?? (item.result?.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
      output ||= JSON.stringify(item.result?.structuredContent ?? '');
      is_error ||= !!item.error;
      break;
    case 'commandExecution':
      name = 'Bash'; input = { command: item.command, cwd: item.cwd };
      output = item.aggregatedOutput ?? '';
      is_error ||= item.exitCode != null && item.exitCode !== 0;
      break;
    case 'dynamicToolCall':
      name = [item.namespace, item.tool].filter(Boolean).join('.'); input = item.arguments;
      output = (item.contentItems || []).filter(b => b.type === 'inputText').map(b => b.text).join('\n');
      is_error ||= item.success === false;
      break;
    case 'fileChange':
      name = 'Edit'; input = { changes: item.changes }; output = item.status;
      break;
    default: return [];
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) input = { input: input ?? null };
  const [use, result] = toolCall(item.id, name, input, output, is_error);
  return completed ? [use, result] : [use];
}

const toolCall = (id, name, input, output, is_error = false) => [{ type: 'assistant', parent_tool_use_id: null, message: {
  id: `${id}-tool-use`, role: 'assistant', stop_reason: 'tool_use',
  content: [{ type: 'tool_use', id, name, input }],
} }, { type: 'user', parent_tool_use_id: null, message: {
  id: `${id}-tool-result`, role: 'user',
  // shortcut: remote tool text is capped at 65,536 characters; use the native terminal for larger output.
  content: [{ type: 'tool_result', tool_use_id: id, content: output.slice(0, 65_536), is_error }],
} }];

// A subagent's line in the conversation that started it, and what became of it. Chat only: Remote Control has none.
function agentMessages(item, title, uuid) {
  const event = (state, more) => ({ type: 'cdash', subtype: 'agent', state, agent: item.agentThreadId, ...more, uuid: uuid(`${item.id}-${state}`) });
  switch (item.kind) {
    case 'started': {
      // With a result at once: Codex says nothing more of one that fails, and its line would go on spinning.
      const [use, result] = toolCall(item.id, 'Agent', { description: title }, '');
      return [use, event('started', { call: item.id, title }), result];
    }
    case 'interacted': return [event('told', { title })];
    case 'completed': case 'interrupted': return [event('ended')];
    default: return [];
  }
}

// With the item's own time: when a call began, and when all else was done. Codex gives it with the item or beside it;
// without one the turn's counts.
const timed = (msg, item, beside) => {
  const key = msg.message?.content[0]?.type === 'tool_use' ? 'startedAtMs' : 'completedAtMs', ms = item?.[key] ?? beside?.[key];
  return ms && !msg.ts ? { ...msg, ts: new Date(ms).toISOString() } : msg;
};

const turnEnd = ({ status, error, completedAt }) => ({
  type: 'result', subtype: status === 'interrupted' ? 'interrupted' : status === 'completed' ? 'success' : 'error_during_execution',
  ...(completedAt && { ts: new Date(completedAt * 1000).toISOString() }), errors: [error?.message || `Codex turn ${status}`],
});

// The subagent and the message in a prompt that asks to pass it on. Twin of crates/agent/src/chat/sub.rs: passed_on.
const passedOn = prompt => {
  const [, agent, text] = /^The user has a message for your subagent `[^\n]*` \(`([\w-]+)`\)\. Pass it on word for word [^\n]*:\n\n([\s\S]+)$/.exec(prompt) || [];
  return agent && { agent, text };
};

// A reasoning item as a thinking message body; null when it has no summary.
const thinkingOf = item => { const thinking = (item.summary || []).join('\n\n'); return thinking ? [{ type: 'thinking', thinking }] : null; };

const textOnly = async item => ({ content: item.content.filter(b => b.type === 'text').map(b => ({ type: 'text', text: b.text })) });

// `chat` is for the dashboard's chat, which also shows reasoning, subagents (`titleOf` an item) and when each thing
// happened. With `ends` it shows how each turn ended, and with `since` (epoch seconds) none that began before.
async function replayHistory(codex, threadId, remoteSid, emit, submitted = new Set(), { shapeUser = textOnly, chat = null } = {}) {
  let cursor;
  const seen = new Set();
  do {
    const page = await codex.call('thread/turns/list', {
      threadId, limit: 50, sortDirection: 'asc', itemsView: 'full', ...(cursor ? { cursor } : {}),
    });
    for (const turn of page.data) {
      if (turn.startedAt && turn.startedAt < chat?.since) continue;
      // Stable UUIDs let the remote deduplicate a replay interrupted by a crash.
      const uuid = id => messageUuid(remoteSid, threadId, turn.id, id);
      for (const item of turn.items) {
        const put = msg => emit(chat ? timed(msg, item) : msg, turn);
        const underWay = chat && turn.status === 'inProgress' && item.startedAtMs && !item.completedAtMs;
        for (const payload of toolMessages(item, item.status !== 'inProgress')) await put({ ...payload, uuid: uuid(payload.message.id) });
        if (underWay) continue; // it comes live once it is whole; what there is of it would take its place
        if (chat && item.type === 'subAgentActivity') {
          for (const msg of agentMessages(item, await chat.titleOf(item), uuid)) await put({ uuid: uuid(msg.message?.id), ...msg });
        }
        const thinking = chat && item.type === 'reasoning' && thinkingOf(item);
        if (thinking) {
          await put({ uuid: uuid(item.id), type: 'assistant', message: { id: item.id, role: 'assistant', content: thinking } });
          continue;
        }
        const role = item.type === 'userMessage' ? 'user' : item.type === 'agentMessage' ? 'assistant' : null;
        if (!role || (role === 'user' && submitted.has(item.clientId))) continue;
        const { content, files } = role === 'user' ? await shapeUser(item) : { content: [{ type: 'text', text: item.text }] };
        if (!content.length && !files?.length) continue;
        await put({ uuid: uuid(item.id), type: role, message: { id: item.id, role, content, ...(role === 'assistant' && !chat ? { stop_reason: item.phase === 'commentary' ? null : 'end_turn' } : {}) }, ...(files?.length ? { files } : {}) });
      }
      if (chat?.ends && turn.status !== 'inProgress') await emit({ ...turnEnd(turn), uuid: uuid('result') }, turn);
    }
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw Error('Repeated Codex history cursor');
    seen.add(cursor);
  } while (cursor);
}

const ASYNC_REPLY = 'send_user_message_question_reply';
const asyncQuestionId = (itemId, index) => JSON.stringify(['request_user_input_async', itemId, index]);

function asyncReplies(item) {
  const blocks = (item.content ?? []).filter(b => b.type !== 'skill' && b.type !== 'mention');
  if (blocks.length !== 1 || blocks[0].type !== 'text' || typeof blocks[0].text !== 'string') return null;
  let text = blocks[0].text.trim();
  if (text.startsWith('# Context from my IDE setup:\n')) {
    text = text.split('\n## My request for Codex:\n').at(-1).trim();
  }
  const start = `<${ASYNC_REPLY}>`, end = `</${ASYNC_REPLY}>`;
  if (!text.startsWith(start) || !text.endsWith(end)) return null;
  try {
    const value = JSON.parse(text.slice(start.length, -end.length));
    const replies = Array.isArray(value) ? value : [value];
    if (replies.length && replies.every(r => typeof r?.questionItemId === 'string' && typeof r.question === 'string' && typeof r.answer === 'string')) return replies;
  } catch { /* malformed markup is ordinary chat text */ }
  return null;
}

// A userMessage item as chat shows it: its text without the `Attached:` lines, and files
// as cache refs. Image bytes (a data URL, or a file Codex names) never leave this function.
async function chatPrompt(item) {
  const replies = asyncReplies(item);
  if (replies) return { text: replies.map(r => `${r.question}\n\n${r.answer}`).join('\n\n'), files: [] };
  const { MAX_MEDIA, splitAttached, stashMedia } = await import(new URL('./chat-feed.mjs', import.meta.url)); // lazy: the worker is also copied alone
  const blocks = item.content || [];
  const { text, files: attached } = splitAttached(blocks.filter(b => b.type === 'text').map(b => b.text).join(''));
  const images = [];
  for (const b of blocks) {
    let bytes = null, name = 'image';
    if (b.type === 'image' && typeof b.url === 'string' && b.url.startsWith('data:')) {
      const b64 = b.url.slice(b.url.indexOf(',') + 1);
      if (b64.length / 4 * 3 <= MAX_MEDIA) bytes = Buffer.from(b64, 'base64'); // history is untrusted: never decode a huge one
    } else if (b.type === 'localImage' && typeof b.path === 'string') {
      name = basename(b.path);
      try { if ((await stat(b.path)).size <= MAX_MEDIA) bytes = await readFile(b.path); } catch { /* gone */ }
    } else continue;
    // a failed stash (EACCES, ENOSPC) must not reach the notification chain: fatal() would end the session
    const m = bytes && await stashMedia(process.env.CDASH_MEDIA_DIR, bytes).catch(() => null);
    images.push(m ? { kind: 'image', ref: m.ref, mime: m.mime } : { kind: 'file', name });
  }
  return { text, files: [...images, ...attached] };
}

// Chat's view of one app-server notification, in the shapes the worker sends
// Remote Control. Prompts typed in the native TUI arrive here too.
// ponytail: mirrors the worker's inline shaping; fold the two together when the worker is next reworked.
async function chatMessages(m, sid, titleOf) {
  const p = m.params || {};
  const uuid = id => messageUuid('cdash-chat', sid, p.turnId ?? p.turn?.id, id);
  let out = [];
  if (m.method === 'item/started' && p.item) out = toolMessages(p.item, false);
  else if (m.method === 'item/completed' && p.item) {
    const item = p.item;
    if (item.type === 'userMessage') {
      const { text, files } = await chatPrompt(item);
      if (text || files.length) out = [{ type: 'user', message: { id: item.id, role: 'user', content: text ? [{ type: 'text', text }] : [] }, ...(files.length ? { files } : {}) }];
    } else if (item.type === 'agentMessage') {
      out = [{ type: 'assistant', message: { id: item.id, role: 'assistant', content: [{ type: 'text', text: item.text }] } }];
    } else if (item.type === 'reasoning') {
      const content = thinkingOf(item);
      if (content) out = [{ type: 'assistant', message: { id: item.id, role: 'assistant', content } }];
    } else if (item.type === 'subAgentActivity') out = agentMessages(item, await titleOf(item), uuid);
    else out = toolMessages(item);
  } else if (m.method === 'turn/plan/updated') { // live only: a reread or restart clears the checklist until the next plan update
    out = [{ type: 'cdash', subtype: 'todo', items: (p.plan || []).map(s => ({ text: s.step, status: s.status === 'inProgress' ? 'in_progress' : s.status })) }];
  } else if (m.method === 'turn/completed') {
    out = [{ ...turnEnd(p.turn ?? {}), ts: new Date().toISOString() }]; // own ts: stamp() would give the end the turn's start
  }
  return out.map(msg => timed(msg.type === 'cdash' ? msg : { ...msg, uuid: uuid(msg.message?.id ?? 'result') }, p.item, p));
}

// A prompt's input blocks: text with the other files as `Attached:` lines, then each image as a data URL.
async function codexInput(text, files) {
  const { withAttached } = await import(new URL('./chat-feed.mjs', import.meta.url));
  const images = files.filter(f => f.kind === 'image');
  const sizes = await Promise.all(images.map(async f => Math.max(f.size || 0, (await stat(f.path)).size)));
  if (sizes.reduce((a, b) => a + b, 0) > CODEX_IMAGES_MAX) throw Error('too many images for one Codex message');
  const body = withAttached(text, files.filter(f => f.kind !== 'image').map(f => f.path));
  let total = 0;
  const urls = [];
  for (const f of images) { // the file may have grown since stat
    const buf = await readFile(f.path);
    if ((total += buf.length) > CODEX_IMAGES_MAX) throw Error('too many images for one Codex message');
    urls.push({ type: 'image', url: `data:${f.mime};base64,${buf.toString('base64')}` });
  }
  return [...(body ? [{ type: 'text', text: body, text_elements: [] }] : []), ...urls];
}

const CODEX_COMMANDS = [
  { name: 'compact', description: 'Summarize the conversation to free context' },
  { name: 'review', description: 'Review uncommitted changes' },
  { name: 'plan', description: 'Turn plan mode on' },
  { name: 'model', description: 'Choose the model' },
  { name: 'effort', description: 'Choose the reasoning effort' },
];

// A requestUserInput server request as a chat question card.
const questionAsk = request => ({
  id: String(request.id), kind: 'question', tool: 'codex',
  questions: (request.params?.questions || []).map(q => ({
    id: q.id, header: q.header, question: q.question, multi: false,
    other: Boolean(q.isOther) || !q.options?.length, secret: Boolean(q.isSecret), options: q.options ?? [],
  })),
});

// The card's answers as the server-request response: choices, then the typed note.
const codexAnswers = (questions, answers) => Object.fromEntries(questions.map(q => {
  const a = answers?.[q.id];
  return [q.id, { answers: [...(a?.choices ?? []), ...(a?.text ? [`user_note: ${a.text}`] : [])] }];
}));

let stop = () => {};
function fatal(e) { console.error(`Codex bridge: ${e.message}${e.cause ? ` (${e.cause.code || e.cause.message})` : ''}`); stop(); setTimeout(() => process.exit(1), 5000).unref(); process.exitCode = 1; }

async function worker() {
  const { Remote } = await import('./claude-remote.mjs');
  const statePath = process.env.CDASH_CODEX_STATE;
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  const sid = option('--session-id');
  const remote = new Remote(option('--sdk-url'), process.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN, Number(process.env.CLAUDE_CODE_WORKER_EPOCH), sid);
  rotateToken = token => { remote.token = token; };
  if (!remote.token || !Number.isSafeInteger(remote.epoch)) throw Error('Missing Claude worker credential or epoch');
  let closed = false, heartbeat, local;
  const approvals = new Map();
  const delegated = new Map();
  const submitted = new Set(state.remote_sid === sid ? state.remote_user_ids || [] : []);
  const items = new Map();
  let models = [];
  let outgoing = Promise.resolve(), saved = Promise.resolve(), queue = Promise.resolve(), savedNamePath;
  const emit = payload => { outgoing = outgoing.then(() => remote.event(payload)); outgoing.catch(fatal); return outgoing; };
  const activity = turnId => emit({ type: 'stream_event', parent_tool_use_id: null, event: turnId ? {
    type: 'message_start', message: { id: `codex-${turnId}`, type: 'message', role: 'assistant', model: state.model,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
  } : { type: 'message_stop' } });
  const approvalState = () => {
    const details = [...delegated.values(), ...[...approvals.values()].map(a => a.details)].at(-1);
    return remote.state(details ? 'requires_action' : state.working ? 'running' : 'idle', details);
  };
  const save = () => {
    const json = JSON.stringify(state);
    const namePath = /^[0-9a-f-]{36}$/i.test(state.sid || '') && state.display_name && join(dirname(statePath), `${state.sid}.name`);
    saved = saved.then(async () => {
      await atomic(statePath, json);
      if (namePath && namePath !== savedNamePath) {
        // A dashboard rename owns the sidecar once it exists; resume carries it back into state.
        if (!existsSync(namePath)) await atomic(namePath, state.display_name);
        savedNamePath = namePath;
      }
    });
    saved.catch(fatal);
    return saved;
  };
  const codex = new Codex(async m => {
    const p = m.params || {};
    if (m.method && m.id !== undefined) {
      if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(m.method)) {
        const request_id = randomUUID(), item = items.get(p.itemId);
        const details = { tool_name: m.method.includes('commandExecution') ? 'Bash' : 'Edit', action_description: p.reason || 'Approve Codex tool execution', raw_command: p.command ?? item?.command, request_id, tool_use_id: p.itemId };
        approvals.set(request_id, { id: m.id, details });
        await approvalState();
        await emit({ type: 'control_request', request_id, request: {
          subtype: 'can_use_tool', tool_name: m.method.includes('commandExecution') ? 'Bash' : 'Edit',
          input: { command: p.command ?? item?.command, changes: item?.changes, reason: p.reason, network: p.networkApprovalContext },
          tool_use_id: p.itemId,
        } });
      } else if (state.native_terminal) {
        delegated.set(m.id, { tool_name: 'Terminal', action_description: 'Answer the pending question in Terminal.' });
        await approvalState();
        await emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Codex needs input in the native terminal.' }] } });
      } else {
        // Fail closed for unsupported input/permissions/elicitation requests.
        codex.send({ id: m.id, error: { code: -32601, message: `Unsupported bridge request: ${m.method}` } });
        await emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `Codex requested ${m.method}; this bridge cannot present it yet.` }] } });
      }
      return;
    }
    if (m.method === 'serverRequest/resolved') {
      delegated.delete(p.requestId);
      for (const [request_id, request] of approvals) if (request.id === p.requestId) {
        approvals.delete(request_id);
        await emit({ type: 'control_cancel_request', request_id });
      }
      await approvalState();
    }
    if (m.method === 'item/started') {
      items.set(p.item.id, p.item);
      for (const payload of toolMessages(p.item, false)) {
        await emit({ ...payload, uuid: messageUuid(sid, state.sid, p.turnId, payload.message.id) });
      }
    }
    if (m.method === 'thread/settings/updated') {
      state.model = p.threadSettings.model;
      state.effort = p.threadSettings.effort;
      state.model_label = models.find(m => m.model === state.model)?.label || state.model;
      remote.model = state.model;
      await save();
    }
    if (m.method === 'turn/started') { state.working = true; await save(); await remote.state('running'); await activity(p.turn.id); }
    if (m.method === 'item/completed') {
      const item = p.item;
      const started = items.has(item.id);
      items.delete(item.id);
      const tools = toolMessages(item);
      for (const payload of tools.slice(started ? 1 : 0)) {
        await emit({ ...payload, uuid: messageUuid(sid, state.sid, p.turnId, payload.message.id) });
      }
      if (item.type === 'userMessage') {
        if (!(state.native_terminal ? submitted.has(item.clientId) : submitted.delete(item.clientId))) {
          const content = item.content.filter(b => b.type === 'text').map(b => ({ type: 'text', text: b.text }));
          if (content.length) await emit({ uuid: messageUuid(sid, state.sid, p.turnId, item.id), type: 'user', message: { id: item.id, role: 'user', content } });
        }
      }
      if (item.type === 'agentMessage') {
        state.last_message = item.text;
        await emit({ uuid: messageUuid(sid, state.sid, p.turnId, item.id), type: 'assistant', message: { id: item.id, role: 'assistant', model: state.model, content: [{ type: 'text', text: item.text }], stop_reason: item.phase === 'commentary' ? null : 'end_turn' } });
        if (!state.native_terminal) console.log(item.text);
        await save();
      }
      if (state.working && p.turnId && (tools.length || item.phase === 'commentary')) await activity(p.turnId);
    }
    if (m.method === 'turn/completed') {
      state.working = false; state.ts = Date.now();
      for (const request_id of approvals.keys()) await emit({ type: 'control_cancel_request', request_id });
      approvals.clear(); delegated.clear();
      await save();
      await activity();
      const failed = p.turn.status !== 'completed';
      await emit({ type: 'result', subtype: failed ? 'error_during_execution' : 'success', is_error: failed, result: state.last_message || '', errors: failed ? [p.turn.error?.message || `Codex turn ${p.turn.status}`] : [], num_turns: 1, total_cost_usd: 0, duration_ms: 0, duration_api_ms: 0 });
      await remote.state('idle');
    }
  });
  stop = () => {
    if (closed) return;
    closed = true; clearInterval(heartbeat); remote.stopped.abort(); codex.close(); local?.close();
    rm(socketDir(statePath), { recursive: true, force: true }).catch(() => {});
  };
  const respond = (request_id, response, error) => emit({ type: 'control_response', response: { subtype: error ? 'error' : 'success', request_id, ...(error ? { error } : { response }) } });
  const reportError = async text => {
    console.error(text);
    await emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
    await emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [text], result: text });
  };
  const handle = async payload => {
    if (payload.type === 'control_response') {
      const r = payload.response, request = approvals.get(r?.request_id);
      if (request) { approvals.delete(r.request_id); codex.send({ id: request.id, result: { decision: r.response?.behavior === 'allow' ? 'accept' : 'decline' } }); await approvalState(); }
    } else if (payload.type === 'control_request') {
      const r = payload.request;
      if (r.subtype === 'interrupt') {
        if (codex.turnId) await codex.call('turn/interrupt', { threadId: state.sid, turnId: codex.turnId });
        await respond(payload.request_id, {});
      } else if (r.subtype === 'initialize') await respond(payload.request_id, { commands: [], models: [{ value: state.model, displayName: state.model_label || state.model, description: 'Current session model' }] });
      else if (r.subtype === 'set_env') await respond(payload.request_id, {}, 'Environment changes are unsupported');
      else await respond(payload.request_id, {}, `Unsupported Codex bridge control: ${r.subtype}`);
    } else if (payload.type === 'user') {
      const content = payload.message?.content;
      const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
      if (!Array.isArray(blocks) || blocks.some(b => b?.type !== 'text' || typeof b.text !== 'string')) {
        await reportError('Codex bridge currently accepts text prompts only.');
        return;
      }
      const input = blocks.map(b => ({ type: 'text', text: b.text, text_elements: [] }));
      if (!input.some(b => b.text.trim())) return;
      state.ts = Date.now(); await save();
      const clientUserMessageId = payload.uuid || randomUUID();
      submitted.add(clientUserMessageId);
      if (state.native_terminal) {
        // UUIDs only: original RC user bubbles already exist in this remote.
        // Retain them while full history can be replayed after a reconnect.
        state.remote_user_ids = [...submitted];
        await save();
      } else if (submitted.size > 200) submitted.delete(submitted.values().next().value);
      if (codex.turnId) await codex.call('turn/steer', { threadId: state.sid, expectedTurnId: codex.turnId, input, clientUserMessageId });
      else await codex.call('turn/start', { threadId: state.sid, input, effort: state.effort, clientUserMessageId });
    }
  };
  const dispatch = async payload => {
    try { await handle(payload); }
    catch (e) {
      if (!e.rpc) throw e;
      await reportError(`Codex request failed: ${e.message}`);
    }
  };
  await codex.call('initialize', { clientInfo: { name: 'claude_dashboard', title: 'RC Dashboard Codex Bridge', version: '0.9.0' }, ...(state.native_terminal ? { capabilities: { experimentalApi: true } } : {}) });
  codex.send({ method: 'initialized' });
  if (!await codex.ready()) throw Error('Codex is signed out; run codex login on the agent host.');
  const savedModel = state.model, savedLabel = state.model_label, resuming = !!state.sid;
  const result = await codex.call(state.sid ? 'thread/resume' : 'thread/start', {
    ...(state.sid ? { threadId: state.sid, excludeTurns: true,
      ...(state.native_terminal ? { initialTurnsPage: { limit: 1, itemsView: 'summary' } } : {}) } : {}), cwd: state.dir,
    approvalPolicy: 'never', sandbox: 'danger-full-access',
    ...(!state.native_terminal ? { ...(state.model ? { model: state.model } : {}), config: { model_reasoning_effort: state.effort } } : {}),
  });
  state.sid = result.thread.id; state.working = Boolean(codex.turnId);
  state.model = result.model;
  state.effort = result.reasoningEffort;
  remote.model = state.model;
  // Queue activity before awaiting init; the resumed turn can finish during its upload.
  const init = emit({ type: 'system', subtype: 'init', cwd: state.dir, model: state.model, tools: [], mcp_servers: [], permissionMode: 'default', slash_commands: [] });
  await (codex.turnId ? activity(codex.turnId) : init);
  try { models = await codex.models(); }
  catch { console.error('Model catalog unavailable; using model ID.'); }
  state.model_label = models.find(m => m.model === state.model)?.label || (state.model === savedModel && savedLabel) || state.model;
  await save();
  if (state.remote_sid === sid) remote.sequence = state.remote_sequence || 0;
  await approvalState();
  heartbeat = setInterval(() => remote.retry('/worker/heartbeat', 'POST', { session_id: sid, worker_epoch: remote.epoch }).catch(fatal), 30_000);
  if (resuming && (state.native_terminal || state.remote_sid !== sid)) await replayHistory(codex, state.sid, sid, emit, submitted);
  state.remote_user_ids = [...submitted];
  // Commit the remote identity only after every history upload succeeds.
  state.remote_sid = sid; state.remote_sequence = remote.sequence; await save();
  const rcId = sid.replace(/^cse_/, 'session_');
  await atomic(`${statePath.replace(/\.json$/, '')}.link`, `https://claude.ai/code/${rcId}`);
  const dir = socketDir(statePath);
  await mkdir(dir, { recursive: true, mode: 0o700 }); await chmod(dir, 0o700);
  await rm(socketPath(statePath), { force: true });
  local = createServer(socket => {
    socket.setEncoding('utf8');
    let text = '';
    socket.on('data', b => { text += b; if (text.length > 16_384) socket.destroy(); });
    socket.on('end', () => {
      if (!text.trim()) return;
      queue = queue.then(async () => {
        const payload = { type: 'user', uuid: randomUUID(), message: { role: 'user', content: text.trim() } };
        await emit(payload); await dispatch(payload);
      });
      queue.catch(fatal);
    });
  });
  await new Promise((r, j) => { local.once('error', j); local.listen(socketPath(statePath), r); });
  await chmod(socketPath(statePath), 0o600);
  console.log(`Codex thread ${state.sid} ready`);
  await remote.listen(e => {
    queue = queue.then(async () => {
      await remote.ack(e.event_id, 'received');
      // Mark before dispatch: a restarted worker must not re-run old prompts.
      // ponytail: crash during dispatch can lose this prompt; resend it explicitly.
      state.remote_sequence = Number(e.sequence_num); await save();
      await dispatch(e.payload);
      await remote.ack(e.event_id, 'processed');
    });
    return queue;
  }, sequence => { state.remote_sequence = sequence; return save(); });
}

async function nativeLauncher(statePath, state, script) {
  const dir = await mkdtemp(join(tmpdir(), 'cdash-codex-native-'));
  const resuming = Boolean(state.sid);
  const { ChatFeed } = await import(new URL('./chat-feed.mjs', import.meta.url));
  const asks = new Map();
  const dropAsk = id => { asks.delete(id); feed.dropAsk(id); };
  const settleAsyncAsks = replies => {
    const ids = replies && new Set(replies.map(r => r.questionItemId));
    for (const [id, ask] of asks) {
      if (ask.asyncQuestion && (!ids || ids.has(id) || ids.has(ask.itemId))) dropAsk(id);
    }
  };
  let lastPlan = null, plan = null, models = null;
  let usage = { cwd: state.dir, model: state.model, context: null, tokens: null, cost: null };
  const openRequests = new Set(); // ids of server requests not yet resolved
  const running = new Map(); // id -> task
  state.tasks = 0; // a count saved by an earlier supervisor is not ours
  // A side question: { id, child, turnId, item, cancelled, closed }. `asking` holds it by question id from the
  // moment it is asked; `sides` by its thread, kept once closed so the thread's late notifications are still dropped.
  // ponytail: `sides` keeps one small entry per side question for the session's life.
  const asking = new Map(), sides = new Map();
  const closeSide = (side, interrupt = true) => {
    side.closed = true;
    const { child, turnId } = side;
    (interrupt && turnId ? control.call('turn/interrupt', { threadId: child, turnId }).catch(() => {}) : Promise.resolve())
      .then(() => control.call('thread/unsubscribe', { threadId: child })).catch(() => {});
  };
  const startSide = async (side, text) => {
    try {
      side.child = (await control.call('thread/fork', { threadId: state.sid, ephemeral: true, excludeTurns: true, model: state.model,
        config: { model_reasoning_effort: state.effort }, sandbox: 'read-only', approvalPolicy: 'never' })).thread.id;
      sides.set(side.child, side);
      if (side.cancelled) return closeSide(side);
      await control.call('thread/inject_items', { threadId: side.child, items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: SIDE_BOUNDARY }] }] });
      if (side.cancelled) return closeSide(side);
      side.turnId = (await control.call('turn/start', { threadId: side.child, input: [{ type: 'text', text, text_elements: [] }] })).turn.id;
      if (side.cancelled) closeSide(side); // cancelled while the turn started: interrupt it too
    } catch (e) {
      if (side.child) closeSide(side);
      if (asking.get(side.id) === side) asking.delete(side.id);
      if (!side.cancelled) feed.pushAside(side.id, '', true, e.message);
    }
  };
  // Who a thread is. A failed read is not kept: whoever asks next tries again.
  const threads = new Map();
  const threadOf = async id => {
    if (sides.has(id)) return null;
    if (!threads.has(id)) {
      const t = (await control.call('thread/read', { threadId: id, includeTurns: false }, 10_000).catch(() => null))?.thread;
      if (t?.id !== id) return null; // also when it was found by another spelling: its events would be nobody's
      const path = t.source?.subAgent?.thread_spawn?.agent_path;
      threads.set(id, { parent: t.parentThreadId, path, created: t.createdAt, name: t.agentNickname || 'agent',
        title: pathTitle(path) || t.agentNickname || t.agentRole || t.name || t.preview || 'agent' });
    }
    return threads.get(id);
  };
  const pathTitle = path => path?.split('/').at(-1).replaceAll('_', ' ');
  const paths = new Map(); // every subagent of the session that an item named, or that was asked about, with its path
  const titleOf = async item => {
    if (item.agentPath || !paths.has(item.agentThreadId)) paths.set(item.agentThreadId, item.agentPath);
    return pathTitle(item.agentPath) || (await threadOf(item.agentThreadId))?.title || 'agent';
  };
  // The thread, if this session started it or one of its subagents did; null for any other.
  const subagentOf = async id => {
    const kid = await threadOf(id), seen = new Set();
    for (let t = kid; t?.parent && !seen.has(t.parent); t = await threadOf(t.parent)) {
      if (t.parent === state.sid) {
        if (kid.path || !paths.has(id)) paths.set(id, kid.path);
        return kid;
      }
      seen.add(t.parent);
    }
    return null;
  };
  const ownTasks = id => [...running.values()].filter(t => threads.get(t.id)?.parent === id);
  // The dashboard card stays Working while a shell or subagent outlives the turn.
  const publishTasks = () => {
    feed.setTasks([...running.values()]);
    for (const [id, kid] of kids) kid.feed.setTasks(ownTasks(id));
    if (state.tasks !== running.size) { state.tasks = running.size; saveNative().catch(() => {}); }
  };
  const publishSettings = () => feed.setSettings({ model: state.model, effort: state.effort, plan, agent: null, variant: null });
  const modelList = async () => models ??= await control.models();
  let skillCache = null, skillsAt = 0;
  const skills = async () => {
    if (!skillCache || Date.now() - skillsAt > 60_000) {
      skillCache = ((await control.call('skills/list', { cwds: [state.dir] }, 10_000)).data || [])
        .flatMap(d => d.skills || []).filter(s => s.enabled);
      skillsAt = Date.now();
    }
    return skillCache;
  };
  const mode = on => control.call('thread/settings/update', { threadId: state.sid, collaborationMode: {
    mode: on ? 'plan' : 'default', settings: { model: state.model, reasoning_effort: state.effort, developer_instructions: null } } });
  const submit = async (input, steer) => {
    const clientUserMessageId = randomUUID();
    if (steer && control.turnId) await control.call('turn/steer', { threadId: state.sid, expectedTurnId: control.turnId, input, clientUserMessageId });
    else await control.call('turn/start', { threadId: state.sid, input, effort: state.effort, clientUserMessageId });
  };
  // Every chat message reaches the feed here, live or replayed: it tracks each turn's first prompt, the only one that can be rewound.
  const firstOf = new Map(), prompts = new Map();
  const stamp = (msg, turn) => msg.ts ? msg : { ...msg, ts: new Date(turn?.startedAt ? turn.startedAt * 1000 : Date.now()).toISOString() };
  const accept = (msg, turn) => {
    const turnId = turn?.id;
    if (msg.type === 'user' && !msg.message.content.some(b => b.type === 'tool_result')) {
      if (!firstOf.has(turnId)) firstOf.set(turnId, msg.uuid);
      prompts.set(msg.uuid, { turnId, text: msg.message.content.find(b => b.type === 'text')?.text ?? '' });
      if (firstOf.get(turnId) !== msg.uuid) msg = { ...msg, src: 'steer' };
      const on = passedOn(prompts.get(msg.uuid).text);
      if (on) asked = [...asked.filter(a => a.turnId === turnId), { ...on, turnId, uuid: msg.uuid }];
    }
    msg = stamp(msg, turn);
    feed.accept(msg);
    if (msg.state === 'told') deliver(msg, turnId);
  };
  // What the user had the session pass on is in no subagent's history. It shows there once Codex says that the session
  // wrote to it in that turn: all that it had been asked for by then, as hub.rs counts it.
  let asked = [];
  const passed = new Map(); // by uuid: a second read gives the same
  const deliver = ({ agent, ts }, turnId) => {
    const given = asked.filter(a => a.agent === agent && a.turnId === turnId);
    asked = asked.filter(a => !given.includes(a));
    for (const { uuid, text } of given) {
      const msg = { type: 'user', uuid, src: 'passed', ts, message: { role: 'user', content: [{ type: 'text', text }] } };
      passed.set(uuid, { agent, msg });
      kids.get(agent)?.put(msg);
    }
  };
  // One thread in its feed, from its history and live. The session's own, or a subagent's: it knows of no other.
  const conversation = (feed, thread, accept, more) => {
    let held = null, gen = 0; // live messages held back while history replays, so history comes first
    const put = (msg, turn) => { if (held) held.push([stamp(msg, turn), turn]); else accept(msg, turn); }; // stamped on arrival, not on flush
    return {
      feed, put,
      async live(m) {
        const p = m.params || {};
        for (const msg of await chatMessages(m, thread(), titleOf)) put(msg, p.turn ?? { id: p.turnId });
        if (m.method === 'item/agentMessage/delta') feed.delta(p.itemId, p.delta);
      },
      // `extra`: messages that the history lacks, in order. Each goes before the first that came after it.
      replay(extra = []) {
        const mine = ++gen;
        held = [];
        replayHistory(control, thread(), 'cdash-chat', (msg, turn) => {
          if (gen !== mine) return;
          const at = msg.ts ?? (turn.startedAt ? new Date((turn.startedAt + 1) * 1000 - 1).toISOString() : ''); // a turn's start is a whole second
          while (extra[0]?.ts <= at) accept(extra.shift());
          accept(msg, turn);
        }, new Set(), { chat: { titleOf, ...more }, shapeUser: async item => {
          const p = await chatPrompt(item);
          return { content: p.text ? [{ type: 'text', text: p.text }] : [], ...(p.files.length ? { files: p.files } : {}) };
        } })
          .catch(e => log.write(`${new Date().toISOString()} chat history replay failed: ${e.message}\n`).catch(() => {}))
          .finally(() => {
            if (gen !== mine) return; // a newer replay owns `held`
            const live = [...extra.map(msg => [msg]), ...held];
            held = null;
            for (const [msg, turn] of live) accept(msg, turn);
            feed.ready();
          });
      },
    };
  };
  // The subagents somebody looks at. One is read when its first client comes, and dropped with the last one.
  const kids = new Map();
  const openKid = (id, { title, created }) => {
    const kidFeed = new ChatFeed({ hello: { agent: id, title }, empty: () => kids.delete(id) });
    const kid = conversation(kidFeed, () => id, (msg, turn) => {
      const typed = msg.type === 'user' && !msg.message.content.some(b => b.type === 'tool_result');
      kidFeed.accept(stamp(typed ? { src: 'main', ...msg } : msg, turn)); // what it is told comes from its session, not from the user
    }, { ends: true, since: created }); // a forked one may have the session's turns before its own
    kids.set(id, kid);
    kidFeed.setTasks(ownTasks(id));
    kid.replay([...passed.values()].filter(p => p.agent === id).map(p => p.msg));
    return kid;
  };
  const ops = {
    // A message for a subagent. Codex takes none from outside: the session has to pass it on. Its model knows them by path
    // alone, and with another name it guesses.
    agent_send: async ({ id }) => {
      const kid = await subagentOf(id);
      if (!kid) throw Error('no such agent in this session');
      const path = paths.get(id);
      // After a rewind another one can have the path that this one had.
      if ([...paths].some(([other, its]) => other !== id && (!path || its === path))) throw Error('The main session cannot tell this agent from the others');
      return { path: path || kid.name };
    },
    rewind: async ({ uuid }) => {
      if (control.turnId) throw Error('Stop the turn or wait for it to finish');
      const p = prompts.get(uuid);
      if (!p || firstOf.get(p.turnId) !== uuid) throw Error('this prompt cannot be rewound');
      await control.call('thread/revert', { threadId: state.sid, beforeTurnId: p.turnId });
      restartTui();
      return { text: p.text }; // Codex never restores files
    },
    answer: async ({ id, answer }) => {
      const ask = asks.get(id);
      if (!ask || ask.busy) throw Error('already answered');
      if (ask.implement) {
        if (answer?.choice === 'yes') {
          ask.busy = true;
          try {
            await mode(false);
            plan = false; publishSettings();
            await submit([{ type: 'text', text: 'Implement the plan.', text_elements: [] }], false);
          } finally { ask.busy = false; } // on failure the card stays, so the user can retry
        }
      } else if (ask.asyncQuestion) {
        const picked = answer?.answers?.answer;
        const text = picked?.text?.trim() || picked?.choices?.[0]?.trim();
        if (!text) throw Error('answer the question');
        // Codex's TUI includes at most 512 UTF-8 bytes of the question in its reply.
        const title = new TextDecoder('utf-8', { ignoreBOM: true })
          .decode(Buffer.from(ask.asyncQuestion).subarray(0, 512), { stream: true }).replace(/[\r\n]/g, ' ');
        const reply = JSON.stringify([{ answer: text, question: title, questionItemId: id }]);
        ask.busy = true;
        try {
          await submit([{ type: 'text', text: `<${ASYNC_REPLY}>\n${reply}\n</${ASYNC_REPLY}>`, text_elements: [] }], true);
        } finally { ask.busy = false; }
      } else control.send({ id: ask.rpcId, result: { answers: codexAnswers(ask.questions, answer?.answers) } });
      dropAsk(id);
    },
    set: async ({ what, value }) => {
      if (what === 'plan') {
        if (typeof value !== 'boolean') throw Error('plan takes true or false');
        await mode(value);
        plan = value;
      } else if (what === 'model') {
        const m = (await modelList()).find(x => x.model === value);
        if (!m) throw Error('unknown model');
        const effort = m.efforts.includes(state.effort) ? state.effort : m.defaultEffort;
        await control.call('thread/settings/update', { threadId: state.sid, model: m.model, effort });
        state.model = m.model; state.effort = effort;
      } else if (what === 'effort') {
        if (!(await modelList()).find(x => x.model === state.model)?.efforts.includes(value)) throw Error('unknown effort');
        await control.call('thread/settings/update', { threadId: state.sid, effort: value });
        state.effort = value;
      } else throw Error('not supported');
      publishSettings();
    },
    // A side question, as Codex's own /side: an ephemeral read-only fork that never touches the conversation.
    // It answers at once; the fork, the boundary and the turn run behind, so a slow fork stays cancellable.
    aside: ({ id, text }) => {
      const side = { id };
      asking.set(id, side);
      void startSide(side, text);
    },
    aside_cancel: ({ id }) => {
      const side = asking.get(id);
      if (!side) return;
      asking.delete(id);
      side.cancelled = true;
      if (side.child) closeSide(side);
    },
    menu: async () => {
      const list = await modelList();
      const extra = (await skills().catch(() => [])).map(s => ({ name: s.name, description: (s.shortDescription || s.description || '').slice(0, 100) }));
      return {
        commands: [...CODEX_COMMANDS, ...extra].slice(0, 150),
        models: list.map(m => ({ value: m.model, label: m.label, efforts: m.efforts })),
        efforts: list.find(m => m.model === state.model)?.efforts ?? [], agents: [],
      };
    },
  };
  // Dashboard chat: the agent connects to this feed's socket. It lives as
  // long as the pane, independent of Remote Control.
  const feed = new ChatFeed({
    ops,
    agent: async id => {
      const kid = await subagentOf(id);
      // Nothing is awaited from here until the client has its place: the last one leaving would drop the feed.
      return kid && (kids.get(id) ?? openKid(id, kid)).feed;
    },
    send: async (text, { steer, files = [] }) => {
      const [, name, rest = ''] = /^\/([A-Za-z0-9_:-]+)(?:\s+([\s\S]*))?$/.exec(text) || []; // `/usr/bin/x ...` is a prompt
      // ponytail: attachments on a command are ignored; refuse them if owners hit it.
      if (!name) return submit(await codexInput(text, files), steer);
      const arg = rest.trim();
      if (name === 'compact') await control.call('thread/compact/start', { threadId: state.sid });
      else if (name === 'review') await control.call('review/start', { threadId: state.sid, target: { type: 'uncommittedChanges' } });
      else if (name === 'plan' && !arg) await ops.set({ what: 'plan', value: true });
      else if (name === 'model' || name === 'effort') {
        if (!arg) throw Error('Use the model chip at the top of the chat');
        await ops.set({ what: name, value: arg });
      } else {
        const skill = (await skills().catch(() => [])).find(s => s.name === name);
        if (!skill) throw Error('Use Terminal for this command');
        // A skill starts a real model turn, so it is not `done`.
        return submit([{ type: 'skill', name, path: skill.path }, ...(arg ? [{ type: 'text', text: arg, text_elements: [] }] : [])], steer);
      }
      return { done: true };
    },
    stop: async () => { if (control?.turnId) await control.call('turn/interrupt', { threadId: state.sid, turnId: control.turnId }); },
  });
  const main = conversation(feed, () => state.sid, accept);
  // Codex's Unix listener fails its socket-parent check on every Android path
  // (/ and /data are unreadable to apps), so Android uses token-guarded loopback.
  const loopback = process.platform === 'android';
  const socket = join(dir, 'backend.sock'), tokenFile = join(dir, 'token');
  let endpoint = loopback ? undefined : socket;
  let backend, runner, tui, control, log, cleanup, remoteRetry, restartTui;
  let closing = false;
  stop = () => {
    if (cleanup) return cleanup;
    closing = true;
    clearTimeout(remoteRetry);
    cleanup = (async () => {
      // Interrupt tools through their owner before terminating the backend.
      if (control?.turnId) {
        const turnId = control.turnId;
        try {
          await control.call('turn/interrupt', { threadId: state.sid, turnId }, 2000);
          for (let i = 0; i < 20 && control.turnId === turnId; i++) await sleep(50);
        }
        catch { /* the backend may already have exited */ }
      }
      feed.close();
      tui?.kill('SIGTERM');
      killGroup(runner);
      control?.close();
      killGroup(backend);
      process.stdin.pause();
      try { if (process.stdin.isTTY) process.stdin.setRawMode(false); } catch { /* tmux may have closed the PTY */ }
      await rm(dir, { recursive: true, force: true });
      await log?.close();
    })();
    cleanup.catch(e => { console.error(`Codex cleanup: ${e.message}`); process.exitCode = 1; });
    return cleanup;
  };
  const controlDir = join(dirname(statePath), 'controls', option('--name'));
  await mkdir(controlDir, { recursive: true });
  log = await open(join(controlDir, 'native.log'), 'a', 0o600);
  // Buffer input without echo while the native TUI is starting.
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  if (loopback) {
    process.env.CDASH_CODEX_TOKEN = randomBytes(32).toString('hex');
    await writeFile(tokenFile, process.env.CDASH_CODEX_TOKEN, { mode: 0o600 });
  }
  backend = spawn('codex', ['app-server', ...(loopback
    ? ['--listen', 'ws://127.0.0.1:0', '--ws-auth', 'capability-token', '--ws-token-file', tokenFile]
    : ['--listen', `unix://${socket}`])], {
    cwd: state.dir, env: codexEnv(), detached: true, stdio: ['ignore', log.fd, loopback ? 'pipe' : log.fd],
  });
  backend.on('error', fatal);
  backend.on('exit', code => { if (!closing) fatal(Error(`Codex backend exited (${code})`)); });
  // Codex reports the port it bound only on stderr.
  if (loopback) createInterface({ input: backend.stderr }).on('line', line => {
    endpoint ??= /listening on: (ws:\/\/127\.0\.0\.1:\d+)/.exec(line)?.[1];
    log.write(`${line}\n`).catch(() => {});
  });
  let ready = false;
  for (let i = 0; i < 100 && !closing; i++) {
    ready = loopback ? Boolean(endpoint) : await access(socket).then(() => true, () => false);
    if (ready) break;
    await sleep(100);
  }
  if (!ready || closing) throw Error('Codex backend did not start');
  process.env.CDASH_CODEX_BACKEND = endpoint;
  // The supervisor owns native metadata independently of RC's worker state.
  // Separate files avoid two processes overwriting each other's updates.
  let nativeSaved = Promise.resolve();
  const saveNative = () => {
    const json = JSON.stringify(state);
    nativeSaved = nativeSaved.then(() => atomic(statePath.replace(/\.json$/, '.native'), json));
    return nativeSaved;
  };
  control = new Codex(async m => {
    const p = m.params || {};
    const side = sides.get(p.threadId); // first: a side thread is never the conversation, a running agent or a card
    if (side) {
      if (m.id != null && m.method) control.send({ id: m.id, error: { code: -32000, message: 'a side question cannot ask' } });
      if (side.closed) return;
      if (m.method === 'item/agentMessage/delta') {
        const gap = side.item && side.item !== p.itemId ? '\n\n' : ''; // a new message is a new paragraph, as Claude joins text blocks
        side.item = p.itemId;
        feed.pushAside(side.id, gap + p.delta, false);
      }
      if (m.method === 'turn/completed') {
        if (asking.get(side.id) === side) asking.delete(side.id);
        feed.pushAside(side.id, '', true, p.turn.status === 'completed' ? undefined : p.turn.error?.message || 'side question failed');
        closeSide(side, false);
      }
      return;
    }
    if (m.id != null && m.method) { openRequests.add(String(m.id)); feed.setState({ waiting: true }); } // a server request: an approval or a question
    if (m.method === 'serverRequest/resolved') {
      openRequests.delete(String(p.requestId));
      feed.setState({ waiting: openRequests.size > 0 }); // another subagent's question may still be open
      dropAsk(String(p.requestId));
    }
    if (m.method === 'item/tool/requestUserInput') {
      asks.set(String(m.id), { rpcId: m.id, questions: p.questions || [] });
      feed.putAsk(questionAsk(m));
    }
    if (m.method === 'thread/status/changed' && !mainThread(m, state.sid)) {
      const kid = await subagentOf(p.threadId);
      if (kid) {
        if (p.status?.type === 'active') { if (!running.has(p.threadId)) running.set(p.threadId, { id: p.threadId, kind: 'agent', title: kid.title, started: new Date().toISOString() }); }
        else running.delete(p.threadId);
        publishTasks();
      }
    }
    if (!mainThread(m, state.sid)) return kids.get(p.threadId)?.live(m); // a subagent's turns and items are not this conversation; its questions (above) still are
    const item = p.item;
    if (m.method === 'item/completed' && item?.type === 'agentMessage' && item.delivery === 'async') {
      for (const [index, q] of (item.questions ?? []).entries()) {
        const id = asyncQuestionId(item.id, index);
        asks.set(id, { asyncQuestion: q.title, itemId: item.id });
        feed.putAsk({ id, kind: 'question', tool: 'codex', questions: [{
          id: 'answer', question: q.title, other: true, options: (q.options ?? []).map(label => ({ label })),
        }] });
      }
    }
    if (m.method === 'item/completed' && item?.type === 'userMessage') settleAsyncAsks(asyncReplies(item));
    // A successful turn can leave a question open for a follow-up.
    if (m.method === 'turn/completed' && p.turn.status !== 'completed') settleAsyncAsks();
    // Before the turn's end reaches chat: the agent must see the card first, or the turn reads as merely finished.
    if (m.method === 'turn/completed') {
      if (p.turn.status === 'completed' && lastPlan?.turnId === p.turn.id) {
        const id = `implement:${p.turn.id}`;
        asks.set(id, { implement: true });
        feed.putAsk({ id, kind: 'plan', tool: 'codex', plan: lastPlan.text });
      }
    }
    if (state.sid) await main.live(m);
    const shell = p.item?.type === 'commandExecution' && p.item.source === 'unifiedExecStartup';
    if (shell && m.method === 'item/started') { running.set(p.item.id, { id: p.item.id, kind: 'shell', title: p.item.command, started: new Date().toISOString() }); publishTasks(); }
    if (shell && m.method === 'item/completed' && running.delete(p.item.id)) publishTasks();
    if (m.method === 'thread/tokenUsage/updated' && p.tokenUsage?.total && p.tokenUsage.last) {
      const { total, last, modelContextWindow } = p.tokenUsage;
      usage = { ...usage, context: { used: last.totalTokens, window: modelContextWindow ?? null },
        tokens: { input: total.inputTokens, output: total.outputTokens, cache_read: total.cachedInputTokens, cache_write: total.cacheWriteInputTokens ?? 0 } };
      feed.setUsage(usage);
    }
    if (m.method === 'thread/reverted' && p.threadId === state.sid) reread(); // chat's own revert too: it reaches every connection
    if (m.method === 'turn/started') {
      feed.setState({ working: true });
      for (const id of asks.keys()) if (id.startsWith('implement:')) dropAsk(id);
      lastPlan = null;
    }
    if (m.method === 'item/completed' && p.item.type === 'plan') lastPlan = { turnId: p.turnId, text: p.item.text };
    if (m.method === 'turn/completed') {
      openRequests.clear();
      feed.setState({ working: false, waiting: false });
    }
    if (m.method === 'thread/settings/updated') {
      state.model = p.threadSettings.model;
      state.effort = p.threadSettings.effort;
      state.model_label = state.model;
      usage = { ...usage, cwd: p.threadSettings.cwd ?? usage.cwd, model: state.model };
      feed.setUsage(usage);
      if (p.threadSettings.collaborationMode) plan = p.threadSettings.collaborationMode.mode === 'plan';
      publishSettings();
    } else if (m.method === 'turn/started') state.working = true;
    else if (m.method === 'turn/completed') { state.working = false; state.ts = Date.now(); }
    else if (m.method === 'item/completed' && p.item.type === 'agentMessage') state.last_message = p.item.text;
    else if (m.method === 'item/completed' && p.item.type === 'userMessage') {
      state.ts = Date.now();
    } else return;
    await saveNative();
  }); // also tracks the active turn for shutdown; never answers approvals
  await control.call('initialize', { clientInfo: { name: 'claude_dashboard', version: '0.9.0' }, capabilities: { experimentalApi: true } });
  control.send({ method: 'initialized' });
  if (!await control.ready()) throw Error('Codex is signed out; run codex login on the agent host.');
  const result = await control.call(state.sid ? 'thread/resume' : 'thread/start', {
    ...(state.sid ? { threadId: state.sid, excludeTurns: true, initialTurnsPage: { limit: 1, itemsView: 'summary' } } : {}), cwd: state.dir,
    approvalPolicy: 'never', sandbox: 'danger-full-access',
    ...(state.model ? { model: state.model } : {}), config: { model_reasoning_effort: state.effort },
  });
  state.sid = result.thread.id;
  control.thread = state.sid;
  state.model = result.model;
  state.effort = result.reasoningEffort;
  state.working = Boolean(control.turnId);
  publishSettings();
  usage = { ...usage, cwd: result.thread.cwd ?? state.dir, model: state.model };
  feed.setUsage(usage);
  // Naming persists an empty thread, so both clients can immediately resume it.
  await control.call('thread/name/set', { threadId: state.sid, name: state.display_name });
  state.chat_sock = await feed.listen(dir);
  await atomic(statePath, JSON.stringify(state));
  await saveNative();
  feed.setState({ working: state.working });
  // A revert changed the conversation: start chat over from the thread's turns.
  const reread = () => {
    settleAsyncAsks();
    for (const id of asks.keys()) if (id.startsWith('implement:')) dropAsk(id); // the plan may be gone
    lastPlan = null;
    if (usage.context) { usage = { ...usage, context: null }; feed.setUsage(usage); } // Codex resends no usage on a revert; the next turn refills it
    feed.reset();
    firstOf.clear(); prompts.clear();
    for (const [id, t] of running) if (t.kind === 'shell') running.delete(id); // a revert kills background terminals
    publishTasks();
    main.replay();
  };
  if (resuming) main.replay(); else feed.ready(); // not awaited: the TUI must not wait for history
  let restarting = false, killTimer;
  const startTui = () => {
    tui = spawn('codex', ['resume', '--remote', loopback ? endpoint : `unix://${socket}`, ...(loopback ? ['--remote-auth-token-env', 'CDASH_CODEX_TOKEN'] : []), '-c', 'tui.fullscreen_transcript=true', '-c', 'tui.alternate_screen="always"', state.sid], {
      cwd: state.dir, env: { ...codexEnv(), CDASH_CODEX_TOKEN: process.env.CDASH_CODEX_TOKEN }, stdio: 'inherit',
    });
    tui.on('error', fatal);
    tui.on('exit', code => {
      clearTimeout(killTimer);
      if (restarting) { restarting = false; if (!closing) return startTui(); }
      if (!closing) { process.exitCode = code ?? 1; stop(); }
    });
  };
  restartTui = () => {
    restarting = true;
    tui.kill('SIGTERM');
    const old = tui;
    killTimer = setTimeout(() => old.kill('SIGKILL'), 5000); // a TUI that ignores SIGTERM must not leave `restarting` set; its exit clears the timer
  };
  startTui();
  const debugPath = join(controlDir, 'remote-debug.log');
  await writeFile(debugPath, '', { flag: 'a', mode: 0o600 });
  await chmod(debugPath, 0o600);
  let failures = 0, reuseRemote = false;
  const startRemote = () => {
    if (closing) return;
    const child = runner = spawn('claude', ['remote-control', ...(reuseRemote ? ['--continue'] : ['--spawn=session']), '--name', state.display_name,
      '--debug-file', debugPath], {
      cwd: controlDir, detached: true, stdio: ['ignore', log.fd, log.fd],
      env: { ...process.env, CLAUDE_CODE_PROCESS_WRAPPER: JSON.stringify([process.execPath, script, '--worker']) },
    });
    let failure;
    child.once('error', e => { failure = e.code || 'spawn failed'; });
    child.once('close', (code, signal) => {
      if (closing) return;
      void (async () => {
        killGroup(child);
        const link = statePath.replace(/\.json$/, '') + '.link';
        const connected = await access(link).then(() => true, () => false);
        reuseRemote ||= connected;
        await rm(link, { force: true });
        // Remote Control can exit 0 after a worker failure; only shutdown is intentional.
        // Retry for as long as the native session lives: an outage can outlast any
        // fixed budget, and an established connection earns a fresh backoff.
        // ponytail: a permanent failure (signed out, no claude binary) respawns once a minute.
        if (connected) failures = 0;
        const delay = Math.min(1000 * 2 ** failures, 60_000);
        failures++;
        state.rc_unavailable = failures > 3;
        await saveNative();
        await log.write(`${new Date().toISOString()} Remote Control failure ${failures} (${failure ? `spawn error ${failure}; ` : ''}exit ${code}, signal ${signal || 'none'}); retrying in ${delay}ms; native terminal remains available.\n`);
        if (!closing) remoteRetry = setTimeout(startRemote, delay);
      })().catch(e => { if (!closing) fatal(e); });
    });
  };
  if (!noRemote) startRemote();
}

async function launcher() {
  const statePath = resolve(option('--state'));
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  state.pid = process.pid;
  state.rc_unavailable = noRemote;
  await atomic(statePath, JSON.stringify(state));
  process.env.CDASH_CODEX_STATE = statePath;
  const script = fileURLToPath(import.meta.url);
  if (state.native_terminal) return nativeLauncher(statePath, state, script);
  const runner = spawn('claude', ['remote-control', '--spawn=session', '--name', state.display_name || `[Codex] ${state.dir.split('/').filter(Boolean).pop() || state.dir}`, '--verbose'], {
    cwd: join(dirname(statePath), 'controls', option('--name')),
    env: { ...process.env, CLAUDE_CODE_PROCESS_WRAPPER: JSON.stringify([process.execPath, script, '--worker']) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  stop = () => { runner.kill('SIGTERM'); };
  runner.on('error', fatal);
  runner.on('exit', code => { process.exit(code || 0); });
  for (const stream of [runner.stdout, runner.stderr]) createInterface({ input: stream }).on('line', line => {
    const cleaned = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
    if (cleaned) console.log(cleaned);
  });
  createInterface({ input: process.stdin }).on('line', text => {
    if (!text.trim()) return;
    if (text === '/quit') { stop(); return; }
    const socket = createConnection(socketPath(statePath));
    socket.on('connect', () => socket.end(text));
    socket.on('error', () => console.error('Codex worker not ready; retry prompt after ready message.'));
  });
  console.log('Codex bridge: type prompts here or open Claude Remote Control. /quit stops session.');
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { stop(); setTimeout(() => process.exit(0), 5000).unref(); });
const queryMode = ['--models', '--usage'].find(mode => process.argv.includes(mode));
if (args[0] === '--summary') {
  import('./summary.mjs').then(({ summarize }) => summarize(JSON.parse(args[1]), Codex, fn => { stop = fn; }))
    .then(value => console.log(JSON.stringify(value)), () => { console.log(JSON.stringify({ error: 'Session summary unavailable' })); });
} else if (process.argv.includes('--claude-models')) {
  const child = spawn('claude', ['--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--no-session-persistence', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'], {
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'CLAUDECODE'
      && !key.startsWith('CLAUDE_CODE_SESSION_') && !key.startsWith('CDASH_CODEX_'))),
    cwd: homedir(), stdio: ['pipe', 'pipe', 'ignore'], detached: true,
  });
  let finished = false;
  const finish = result => {
    if (finished) return;
    finished = true;
    clearTimeout(deadline);
    console.log(JSON.stringify(result));
    killGroup(child);
  };
  stop = () => finish({ error: 'Claude model discovery stopped' });
  const deadline = setTimeout(() => finish({ error: 'Claude model discovery timed out' }), 10_000);
  child.on('error', () => finish({ error: 'Claude model discovery unavailable' }));
  child.stdin.on('error', () => finish({ error: 'Claude model discovery unavailable' }));
  child.on('exit', () => finish({ error: 'Claude model discovery unavailable' }));
  createInterface({ input: child.stdout }).on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.type !== 'control_response' || message.response?.request_id !== 'models') return;
    const models = message.response?.response?.models;
    if (!Array.isArray(models)) return finish({ error: 'Claude model discovery unavailable' });
    finish(models.filter(m => ['sonnet', 'opus', 'haiku', 'fable'].includes(m.value)
      && typeof m.displayName === 'string').map(m => ({
      value: m.value, model: m.resolvedModel || m.value, label: `Claude ${m.displayName}`,
      efforts: m.supportedEffortLevels || ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium',
    })));
  });
  child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } })}\n`);
} else if (process.argv.includes('--threads')) {
  // Resumable dashboard threads, read from Codex's own state database: it is
  // what Codex itself records per thread, so a thread continued elsewhere
  // shows its real model. Read-only; Codex owns the file.
  // ponytail: `node:sqlite` keeps the agent free of a sqlite dependency; if
  // Codex's schema moves, this reports an error and the list simply has no Codex rows.
  (async () => {
    const home = process.env.CODEX_HOME || join(homedir(), '.codex');
    // The number is Codex's schema generation; the newest one is the live one.
    const files = (await readdir(home).catch(() => [])).map(f => /^state_(\d+)\.sqlite$/.exec(f)).filter(Boolean);
    if (!files.length) return [];
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(home, files.sort((a, b) => b[1] - a[1])[0][0]), { readOnly: true });
    try {
      // Older Codex schemas have no git_branch column.
      const branch = db.prepare('pragma table_info(threads)').all().some(c => c.name === 'git_branch')
        ? "nullif(git_branch, '')" : 'null';
      return db.prepare(`select id as sid, cwd as dir,
          updated_at_ms as ts, model, reasoning_effort as effort, rollout_path, ${branch} as branch
        from threads
        where originator = 'claude_dashboard' and archived = 0 and coalesce(nullif(name, ''), title) <> ''
        order by updated_at_ms desc`).all();
    } finally { db.close(); }
  })().then(rows => console.log(JSON.stringify(rows)), () => console.log(JSON.stringify({ error: 'Codex threads unavailable' })));
} else if (queryMode) {
  const codex = new Codex(async () => {});
  stop = () => codex.close();
  let timedOut = false;
  // Startup, account lookup, and the quota/catalog RPC share this budget.
  const deadline = setTimeout(() => { timedOut = true; codex.close(); }, 12_000);
  (async () => {
    try {
      await codex.call('initialize', { clientInfo: { name: 'claude_dashboard', version: '0.9.0' } }, 10_000);
      codex.send({ method: 'initialized' });
      let result;
      if (queryMode === '--usage') {
        const auth = await codex.call('account/read', { refreshToken: false }, 10_000);
        // API keys and local/third-party providers have no ChatGPT quota windows.
        result = auth.account?.type === 'chatgpt' ? await codex.call('account/rateLimits/read', {}, 10_000) : null;
      } else result = await codex.ready() ? await codex.models() : [];
      console.log(JSON.stringify(result));
    } finally { clearTimeout(deadline); codex.close(); }
  })().catch(e => {
    // Report only our own timeout text; provider error bodies may contain credentials.
    const error = timedOut ? `Codex metadata ${queryMode} timed out after 12000ms`
      : /^Codex [\w/]+ timed out$/.test(e.message) ? e.message : `Codex metadata ${queryMode} failed`;
    console.log(JSON.stringify({ error }));
    process.exitCode = 0; // Structured errors are checked by the agent.
  });
} else if (args[0] === '--worker') {
  // Claude may wrap other self-spawns too; only replace its authenticated RC child.
  if (args.includes('--sdk-url') && process.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN) {
    createInterface({ input: process.stdin }).on('line', line => {
      try {
        const m = JSON.parse(line);
        if (m.type === 'update_environment_variables' && typeof m.variables?.CLAUDE_CODE_SESSION_ACCESS_TOKEN === 'string') {
          process.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN = m.variables.CLAUDE_CODE_SESSION_ACCESS_TOKEN;
          rotateToken(m.variables.CLAUDE_CODE_SESSION_ACCESS_TOKEN);
        }
      } catch {}
    });
    worker().catch(fatal);
  } else {
    const child = spawn(args[1], args.slice(2), { stdio: 'inherit' });
    stop = () => child.kill('SIGTERM');
    child.on('error', fatal);
    child.on('exit', code => process.exit(code || 0));
  }
} else launcher().catch(fatal);
