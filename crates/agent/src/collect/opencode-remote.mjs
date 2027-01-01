import { randomBytes, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { stat, readFile, writeFile, rename, readdir, mkdir, open, rm, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, resolve, join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { OpenCode, startServer, listModels } from './opencode-api.mjs';

function inputID() {
  const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  const time = (BigInt(Date.now()) * 4096n).toString(16).slice(-12).padStart(12, '0');
  return `msg_${time}${Array.from(randomBytes(14), byte => chars[byte % chars.length]).join('')}`;
}

export async function submitPrompt(client, state, remoteId, text, save, files = []) {
  if (typeof remoteId !== 'string' || !remoteId || typeof text !== 'string' || !state.sid) throw new Error('Invalid OpenCode prompt association');
  state.remote_inputs ||= {};
  let entry = Object.hasOwn(state.remote_inputs, remoteId) ? state.remote_inputs[remoteId] : undefined;
  if (!entry) {
    entry = { id: inputID(), sessionID: state.sid, text };
    Object.defineProperty(state.remote_inputs, remoteId, { value: entry, enumerable: true, configurable: true, writable: true });
    await save();
  }
  if (entry.sessionID !== state.sid || entry.text !== text) throw new Error('OpenCode prompt association conflict');
  const path = `/api/session/${encodeURIComponent(state.sid)}`;
  try {
    const result = await client.request(`${path}/prompt`, { method: 'POST', body: { id: entry.id, text, delivery: 'steer', ...(files.length ? { files } : {}) } });
    if (result?.data?.id !== entry.id || result.data.sessionID !== state.sid || result.data.type !== 'user') throw Object.assign(new Error('OpenCode returned an unmatched prompt'), { unmatched: true, unknown: true });
  } catch (error) {
    if (error.status !== 409) throw error;
    const inbox = (await client.request(`${path}/inbox`))?.data;
    const accepted = Array.isArray(inbox) && inbox.some(item => item.id === entry.id && item.sessionID === state.sid && item.type === 'user');
    if (!accepted && !(await client.messages(state.sid)).some(item => item.id === entry.id && item.type === 'user')) throw Object.assign(new Error('OpenCode prompt ID conflict'), { status: 409 });
  }
}

function messageUuid(remoteSid, nativeSid, messageId, part) {
  const hash = createHash('sha256').update(JSON.stringify([remoteSid, nativeSid, messageId, part])).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

// The edit tool's file list as chat diffs. ponytail: patches are cut so one event's patch text stays under 16 KiB (the socket's line limit is 64 KiB); the rest keep counts only.
function editFiles(files) {
  let room = 16 * 1024;
  return files.filter(f => f && typeof f === 'object').map(f => {
    const out = { file: String(f.file ?? f.relativePath ?? f.filePath ?? ''), additions: Number(f.additions) || 0, deletions: Number(f.deletions) || 0 };
    const patch = f.patch ?? f.diff, size = typeof patch === 'string' ? Buffer.byteLength(patch) : Infinity;
    if (size <= room) { out.patch = patch; room -= size; }
    return out;
  });
}

// The calls in a reply that start a subagent. With a session's ID a call tells that one something more.
const agentCalls = row => (Array.isArray(row.content) ? row.content : []).filter(p => p?.type === 'tool' && p.name === 'subagent' && p.state && !p.state.input?.sessionID);
// OpenCode 2.2.6 names the subagent only once the call is done, if the session waits for it.
const isOpen = call => call.state.status === 'running' && !call.state.metadata?.sessionID;

const timed = ms => ms != null && Number.isFinite(Number(ms)) ? { ts: new Date(Number(ms)).toISOString() } : {};

export function historyMessages(row, nativeSid, remoteSid, submitted = new Set(), { chat = false } = {}) {
  const messages = [];
  const ts = chat ? timed(row.time?.created) : {};
  const emit = (part, payload) => messages.push({ ...ts, ...payload, uuid: messageUuid(remoteSid, nativeSid, row.id, part) });
  if (row.type === 'user' && typeof row.text === 'string' && !submitted.has(row.id)) {
    emit('user', { type: 'user', message: { id: row.id, role: 'user', content: [{ type: 'text', text: row.text }] } });
  }
  // Written for the model each time a subagent that works in the background has nothing left to do; its text is not shown.
  if (chat && row.type === 'synthetic' && row.metadata?.source === 'subagent' && row.metadata.childID) {
    emit('agent', { type: 'cdash', subtype: 'agent', state: 'ended', agent: row.metadata.childID });
  }
  if (row.type !== 'assistant' || !Array.isArray(row.content)) return messages;
  for (const [index, part] of row.content.entries()) {
    if (part.type === 'text' && typeof part.text === 'string' && part.text) {
      emit(`text:${index}`, { type: 'assistant', message: { id: `${row.id}-text-${index}`, role: 'assistant', content: [{ type: 'text', text: part.text }], stop_reason: null } });
    }
    if (chat && part.type === 'reasoning' && typeof part.text === 'string' && part.text) {
      emit(`reasoning:${index}`, { type: 'assistant', message: { id: `${row.id}-reasoning-${index}`, role: 'assistant', content: [{ type: 'thinking', thinking: part.text }], stop_reason: null } });
    }
    if (part.type !== 'tool' || !part.state || !part.id) continue;
    const tool = part.state, input = tool.input && typeof tool.input === 'object' && !Array.isArray(tool.input) ? tool.input : {};
    const agent = chat && part.name === 'subagent', told = !!input.sessionID, child = agent && tool.metadata?.sessionID;
    const name = ['shell', 'bash'].includes(part.name) ? 'Bash' : agent && !told ? 'Agent' : part.name;
    emit(`tool:${part.id}:start`, { type: 'assistant', parent_tool_use_id: null, message: { id: `${part.id}-tool-use`, role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: part.id, name, input }] } });
    const life = (state, ms, more) => emit(`tool:${part.id}:${state}`, { type: 'cdash', subtype: 'agent', state, agent: child, ...more, ...timed(ms) });
    if (child && told) life('told', part.time?.ran);
    if (child) life('started', part.time?.ran, !told && { call: part.id, title: input.description });
    if (!['completed', 'error'].includes(tool.status)) continue;
    // shortcut: tool results are capped at 65,536 characters; use Terminal for larger output.
    const output = (tool.content || []).filter(item => item.type === 'text' && typeof item.text === 'string').map(item => item.text).join('\n').slice(0, 65536);
    const files = chat && Array.isArray(tool.metadata?.files) ? editFiles(tool.metadata.files) : null;
    emit(`tool:${part.id}:result`, { type: 'user', parent_tool_use_id: null, message: { id: `${part.id}-tool-result`, role: 'user', content: [{ type: 'tool_result', tool_use_id: part.id, content: output || (tool.status === 'error' ? 'Tool failed' : ''), is_error: tool.status === 'error', ...(files?.length && { diff: files }) }] } });
    // One that goes on in the background is still "running" then. A failed call keeps that word, but waits no more.
    if (child && (tool.status === 'error' || tool.metadata.status !== 'running')) life('ended', part.time?.completed);
  }
  return messages;
}

// What a reply that is still being written shows already.
const isTool = m => m.type === 'cdash' || ['tool_use', 'tool_result'].includes(m.message?.content?.[0]?.type);
// Whether that is new of a subagent, by those that run, `runs`: one that runs is not started again, and it ends once, though
// OpenCode tells of each later round too.
const isNews = (m, runs) => m.subtype !== 'agent' || m.state === 'told' || (m.state === 'ended' ? runs.delete(m.agent) : !runs.has(m.agent) && !!runs.add(m.agent));
const isPrompt = m => m.type === 'user' && m.message?.content?.[0]?.type !== 'tool_result';

function updateModel(state, selected) {
  const model = `${selected.providerID}/${selected.id}`;
  if (state.model !== model) state.model_label = null;
  state.model = model;
  state.variant = selected.variant || null;
}

// A user row as chat shows it: text without its `Attached:` lines, and files as cache refs
// (images) or chips. Base64 never leaves this function.
async function chatPrompt(m, rowFiles) {
  const { MAX_MEDIA, splitAttached, stashMedia } = await import(new URL('./chat-feed.mjs', import.meta.url)); // lazy: the worker is also copied alone
  const { text, files: attached } = splitAttached(m.message.content.map(b => b.text).join(''));
  const files = [];
  for (const f of Array.isArray(rowFiles) ? rowFiles : []) {
    const data = typeof f?.data === 'string' ? f.data : '';
    const name = typeof f?.name === 'string' && f.name ? f.name : 'file';
    let entry = { kind: 'file', name, size: Math.floor(data.length / 4 * 3) - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0) };
    if (typeof f?.mime === 'string' && f.mime.startsWith('image/') && data.length / 4 * 3 <= MAX_MEDIA) { // history is untrusted: never decode a huge one
      // a failed stash must not reach the event chain: it would end the session
      const s = await stashMedia(process.env.CDASH_MEDIA_DIR, Buffer.from(data, 'base64')).catch(() => null);
      if (s) entry = { kind: 'image', ref: s.ref, mime: s.mime };
    }
    files.push(entry);
  }
  return { ...m, message: { ...m.message, content: text ? [{ type: 'text', text }] : [] }, ...(files.length || attached.length ? { files: [...files, ...attached] } : {}) };
}

export class RemoteBridge {
  constructor(client, remote, state, save) {
    this.client = client; this.remote = remote; this.state = state; this.save = save;
    this.approvals = new Map(); this.forms = new Set(); this.sent = new Set(); this.activity = false; this.completedSinceStart = false; this.chat = false;
    this.openRow = null; this.named = new Map(); // the reply with calls that are open, and whom OpenCode says a call started, by reply and call: a later one can have the same ID
    this.path = `/api/session/${encodeURIComponent(state.sid)}`;
  }
  connect(signal, onError = () => {}, beforeReplay = Promise.resolve()) {
    let queue = Promise.resolve(beforeReplay), first = true;
    return new Promise((resolve, reject) => {
      const enqueue = operation => {
        queue = queue.then(operation);
        queue.catch(error => { reject(error); onError(error); });
      };
      const abort = () => reject(new Error('OpenCode event stream stopped'));
      if (signal.aborted) return abort();
      signal.addEventListener('abort', abort, { once: true });
      void this.client.subscribe(event => { if (event.type !== 'server.connected') enqueue(() => this.nativeEvent(event)); }, () => {
        enqueue(async () => {
          await this.reconcile();
          if (first) { first = false; signal.removeEventListener('abort', abort); resolve(); }
        });
      }, signal).catch(error => { reject(error); onError(error); });
    });
  }
  async emitHistory(row, onlyTools = false) {
    if (this.chat && row.type === 'assistant') this.openRow = agentCalls(row).some(isOpen) ? row.id : null; // open ones before the last reply are dead
    const prefix = `${this.remote.sid || ''}:`;
    const submitted = new Set(Object.entries(this.state.remote_inputs || {}).filter(([key]) => key.startsWith(prefix)).map(([, value]) => value.id));
    for (const payload of historyMessages(row, this.state.sid, this.remote.sid || '', submitted, { chat: this.chat })) {
      if (onlyTools && !isTool(payload)) continue;
      if (this.sent.has(payload.uuid)) continue;
      await this.remote.event(payload);
      if (payload.type === 'assistant' && payload.message?.content?.[0]?.type === 'text') this.state.last_message = payload.message.content[0].text;
      this.sent.add(payload.uuid);
    }
  }
  async reconcile() {
    for (const row of await this.client.messages(this.state.sid)) {
      await this.emitHistory(row, row.type === 'assistant' && !row.time?.completed);
    }
    const session = (await this.client.request(this.path)).data;
    if (session?.model) {
      updateModel(this.state, session.model);
      this.remote.model = this.state.model;
    }
    const active = (await this.client.request('/api/session/active')).data;
    this.state.working = Boolean(active?.[this.state.sid]);
    if (this.state.working) this.completedSinceStart = false;
    else this.openRow = null;
    await this.syncWaits();
    await this.syncForms();
    await this.syncPermissions();
    if (this.state.remote_sid !== this.remote.sid) this.state.remote_sequence = 0;
    this.state.remote_sid = this.remote.sid;
    await this.save();
  }
  // Whom the open calls wait for, so that their lines can be opened. OpenCode says it once, in `session.tool.progress`. Where
  // that was missed the title tells, but only if a single call and a single subagent can be meant.
  async syncWaits() {
    if (!this.chat) return;
    if (!this.openRow) return this.remote.waits([]);
    const waits = [];
    try {
      // In this order: who is in the list by now has been called before, and the reply shows that call.
      const kids = (await this.client.request('/api/session?' + new URLSearchParams({ parentID: this.state.sid }))).data;
      const calls = agentCalls((await this.client.request(`${this.path}/message/${encodeURIComponent(this.openRow)}`)).data);
      const nameOf = call => call.state.metadata?.sessionID ?? this.named.get(`${this.openRow}/${call.id}`), taken = new Set(calls.map(nameOf));
      for (const call of calls.filter(isOpen)) {
        const title = call.state.input?.description, since = call.time?.ran;
        const fits = kids.filter(k => !taken.has(k.id) && k.title === title && k.time?.created >= since);
        const single = fits.length === 1 && calls.filter(c => !nameOf(c) && c.state.input?.description === title).length === 1;
        const id = nameOf(call) ?? (single ? fits[0].id : null);
        if (id) waits.push({ id, call: call.id, title, started: timed(since).ts });
      }
    } catch { return; } // only links: the conversation goes on, and the next event tries again
    this.remote.waits(waits);
  }
  // OpenCode files what an MCP server asks for under "global", also when a subagent or a `/new` conversation
  // caused it. A pane has a server of its own, so all of it waits in this pane's Terminal.
  ownsForm(sessionID) { return sessionID === this.state.sid || sessionID === 'global'; }
  async nativeEvent(event) {
    const data = event.data || {};
    if (event.type === 'form.created' && this.ownsForm(data.form?.sessionID)) { await this.showForm(data.form.id); return; }
    if (event.type === 'session.created' && data.parentID === this.state.sid) return this.syncWaits();
    if (['form.replied', 'form.cancelled'].includes(event.type) && this.ownsForm(data.sessionID)) { this.forms.delete(data.id); await this.syncPermissions(); return; }
    if (data.sessionID !== this.state.sid) return;
    if (event.type === 'session.tool.progress' && data.metadata?.sessionID) { this.named.set(`${data.assistantMessageID}/${data.id}`, data.metadata.sessionID); return this.syncWaits(); }
    if (event.type === 'permission.asked' || event.type === 'permission.replied') { await this.syncPermissions(); return; }
    if (event.type === 'session.execution.started') {
      this.state.working = true; this.completedSinceStart = false;
      if (!this.forms.size) await this.remote.state('running');
      if (!this.activity) await this.startActivity();
      await this.save();
      return;
    }
    if (event.type === 'session.inbox.delivered') {
      const row = (await this.client.request(`${this.path}/message/${encodeURIComponent(data.inboxID)}`)).data;
      await this.emitHistory(row);
      return;
    }
    if (['session.tool.called', 'session.tool.success', 'session.tool.failed', 'session.step.ended', 'session.step.failed', 'session.text.ended'].includes(event.type) && data.assistantMessageID) {
      const row = (await this.client.request(`${this.path}/message/${encodeURIComponent(data.assistantMessageID)}`)).data;
      await this.emitHistory(row, !['session.step.ended', 'session.step.failed', 'session.text.ended'].includes(event.type));
      return this.syncWaits();
    }
    if (['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted'].includes(event.type)) {
      if (this.completedSinceStart) return;
      await this.reconcile();
      this.openRow = null; // also if the session is still listed as active
      await this.syncWaits();
      if (!this.activity) await this.startActivity();
      await this.remote.event({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } });
      const failed = event.type !== 'session.execution.succeeded';
      // Chat must tell a stopped turn from a failed one, so a stop from any door holds the queue.
      const stopped = this.chat && event.type === 'session.execution.interrupted';
      await this.remote.event({ type: 'result', subtype: stopped ? 'interrupted' : failed ? 'error_during_execution' : 'success', is_error: failed, result: this.state.last_message || '', errors: failed ? [data.error?.message || 'OpenCode execution did not complete'] : [], num_turns: 1, total_cost_usd: 0, duration_ms: 0, duration_api_ms: 0 });
      this.state.working = false; this.state.ts = Date.now(); this.activity = false; this.completedSinceStart = true;
      await this.syncPermissions(); await this.save();
    }
  }
  async startActivity() {
    this.activity = true;
    await this.remote.event({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: `opencode-${this.state.sid}`, type: 'message', role: 'assistant', model: this.state.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } } });
  }
  async showForm(id) {
    if (!id || this.forms.has(id)) return;
    this.forms.add(id);
    await this.remote.event({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'OpenCode needs input. Use Terminal to answer the pending form.' }] } });
    await this.remote.state('requires_action', { tool_name: 'Terminal', action_description: 'Answer the pending form in Terminal.' });
  }
  async openForms() {
    const own = (await this.client.request(`${this.path}/form`)).data;
    const mcp = (await this.client.request('/api/session/global/form')).data;
    if (!Array.isArray(own) || !Array.isArray(mcp)) throw new Error('Invalid OpenCode form list');
    return [...own, ...mcp].filter(form => this.ownsForm(form.sessionID));
  }
  async syncForms() {
    const ids = new Set((await this.openForms()).map(form => form.id));
    for (const id of this.forms) if (!ids.has(id)) this.forms.delete(id);
    for (const id of ids) await this.showForm(id);
  }
  async syncPermissions() {
    const pending = (await this.client.request(`${this.path}/permission`)).data;
    if (!Array.isArray(pending)) throw new Error('Invalid OpenCode permission list');
    const ids = new Set(pending.filter(request => request.sessionID === this.state.sid).map(request => request.id));
    for (const [requestId, request] of this.approvals) if (!ids.has(request.id)) {
      this.approvals.delete(requestId);
      await this.remote.event({ type: 'control_cancel_request', request_id: requestId });
    }
    for (const request of pending) {
      if (request.sessionID !== this.state.sid || !/^per[A-Za-z0-9_-]*$/.test(request.id || '')) continue;
      const requestId = messageUuid(this.remote.sid || '', this.state.sid, request.id, 'permission');
      if (this.approvals.has(requestId)) continue;
      const name = ['shell', 'bash'].includes(request.action) ? 'Bash' : request.action;
      const details = { tool_name: name, action_description: request.message || `Approve OpenCode ${request.action}`, request_id: requestId, tool_use_id: request.source?.id || request.id };
      this.approvals.set(requestId, { ...request, details });
      await this.remote.state('requires_action', details);
      await this.remote.event({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: name, input: { resources: request.resources }, tool_use_id: details.tool_use_id } });
    }
    if (this.forms.size) await this.remote.state('requires_action', { tool_name: 'Terminal', action_description: 'Answer the pending form in Terminal.' });
    else if (this.approvals.size) await this.remote.state('requires_action', [...this.approvals.values()].at(-1).details);
    else await this.remote.state(this.state.working ? 'running' : 'idle');
  }
  async handle(payload, eventId) {
    if (payload.type === 'control_response') {
      const response = payload.response, request = this.approvals.get(response?.request_id);
      if (!request) return;
      const pending = (await this.client.request(`${this.path}/permission`)).data;
      if (!Array.isArray(pending)) throw new Error('Invalid OpenCode permission list');
      if (!pending.some(item => item.id === request.id && item.sessionID === this.state.sid)) {
        this.approvals.delete(response.request_id);
        await this.syncPermissions();
        return;
      }
      const decision = response.response?.behavior === 'allow' ? 'once' : 'reject';
      try { await this.client.request(`${this.path}/permission/${encodeURIComponent(request.id)}/reply`, { method: 'POST', body: { decision } }); }
      catch (error) { if (error.status !== 404 && error.status !== 409) throw error; }
      await this.syncPermissions();
      return;
    }
    if (payload.type === 'control_request') {
      const request = payload.request || {};
      let result = {}, error;
      if (request.subtype === 'interrupt') await this.client.request(`${this.path}/interrupt`, { method: 'POST', body: {} });
      else if (request.subtype === 'initialize') result = { commands: [], models: [{ value: this.state.model, displayName: this.state.model_label || this.state.model, description: 'Current session model' }] };
      else error = `Unsupported OpenCode control: ${request.subtype}`;
      await this.remote.event({ type: 'control_response', response: { subtype: error ? 'error' : 'success', request_id: payload.request_id, ...(error ? { error } : { response: result }) } });
      return;
    }
    if (payload.type !== 'user') return;
    const content = payload.message?.content;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    if (!Array.isArray(blocks) || blocks.some(block => block?.type !== 'text' || typeof block.text !== 'string')) {
      await this.remote.event({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Use Terminal for attachments or interactive forms.' }] } });
      return;
    }
    const text = blocks.map(block => block.text).join('\n');
    if (!text.trim()) return;
    const sourceId = payload.uuid || eventId;
    if (typeof sourceId !== 'string' || !sourceId) throw new Error('Missing Claude prompt identity');
    await submitPrompt(this.client, this.state, `${this.remote.sid || ''}:${sourceId}`, text, this.save);
  }
}

const nativeEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('CLAUDE_') && !key.startsWith('CDASH_OPENCODE_')));

async function models(dir) {
  if (!dir || !isAbsolute(dir) || !(await stat(dir)).isDirectory()) throw new Error('OpenCode project directory must exist and be absolute');
  const client = await startServer({ cwd: dir, env: nativeEnv(), metadataOnly: true });
  try { return await listModels(client); }
  finally { await client.close(); }
}

async function atomic(path, value) {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, value, { mode: 0o600 });
  await rename(tmp, path);
}

async function threads(root, limit) {
  if (!root || !isAbsolute(root)) throw new Error('OpenCode state root must be absolute');
  const files = (await readdir(root).catch(error => { if (error.code === 'ENOENT') return []; throw error; }))
    .filter(name => /^ses_[A-Za-z0-9_-]+\.owned\.json$/.test(name)).slice(0, 1000);
  if (!files.length || limit < 1) return [];
  const client = await startServer({ cwd: process.cwd(), env: nativeEnv(), metadataOnly: true });
  try {
    const rows = [];
    for (const file of files) {
      try {
        const owned = JSON.parse(await readFile(join(root, file), 'utf8'));
        if (`${owned.sid}.owned.json` !== file) continue;
        const session = (await client.request(`/api/session/${encodeURIComponent(owned.sid)}`)).data;
        if (!session || session.id !== owned.sid || !session.metadata?.cdash_owner || session.parentID || session.time?.archived || !isAbsolute(session.location?.directory || '')) continue;
        const messages = await client.messages(owned.sid);
        const text = messages.flatMap(message => {
          if (message.type === 'user' && typeof message.text === 'string') return [{ type: 'user', message: { content: message.text } }];
          if (message.type !== 'assistant') return [];
          const content = (message.content || []).filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n');
          return content ? [{ type: 'assistant', message: { content } }] : [];
        });
        const snapshot = join(root, `${owned.sid}.jsonl`), data = text.map(row => JSON.stringify(row)).join('\n') + (text.length ? '\n' : '');
        if (await readFile(snapshot, 'utf8').catch(() => null) !== data) await atomic(snapshot, data);
        const model = session.model ? `${session.model.providerID}/${session.model.id}` : null;
        rows.push({ sid: owned.sid, dir: session.location.directory, ts: session.time?.updated || 0, display_name: owned.display_name || session.title || 'OpenCode', model, model_label: model, variant: session.model?.variant || null, prompts: text.filter(row => row.type === 'user').map(row => row.message.content).slice(0, 3), source_file: snapshot });
      } catch { /* preserve existing snapshot when discovery fails */ }
    }
    return rows.sort((a, b) => b.ts - a.ts).slice(0, limit);
  } finally { await client.close(); }
}

// Deletes one dashboard session in OpenCode itself (and its child sessions); the agent removes the dashboard's own files after.
async function remove(root, sid) {
  if (!root || !isAbsolute(root)) throw new Error('OpenCode state root must be absolute');
  if (!/^ses_[A-Za-z0-9_-]+$/.test(sid || '')) throw new Error('Invalid OpenCode session ID');
  // Only sessions the dashboard owns: the same marker the history list requires.
  const owned = JSON.parse(await readFile(join(root, `${sid}.owned.json`), 'utf8'));
  if (owned.sid !== sid) throw new Error('Not a dashboard session');
  const client = await startServer({ cwd: process.cwd(), env: nativeEnv(), metadataOnly: true });
  try {
    // A 404 means OpenCode no longer has it, which is the goal.
    await client.request(`/api/session/${encodeURIComponent(sid)}`, { method: 'DELETE' }).catch(error => { if (error.status !== 404) throw error; });
  } finally { await client.close(); }
  return { ok: true };
}

async function worker(args) {
  const { Remote } = await import('./claude-remote.mjs');
  const option = name => args[args.indexOf(name) + 1];
  const statePath = process.env.CDASH_OPENCODE_STATE;
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  if (!/^ses_[A-Za-z0-9_-]+$/.test(state.sid || '')) throw new Error('Invalid OpenCode session ID');
  const sid = option('--session-id'), token = process.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN;
  const epoch = Number(process.env.CLAUDE_CODE_WORKER_EPOCH);
  if (!token || !Number.isSafeInteger(epoch)) throw new Error('Missing Claude worker credential or epoch');
  const remote = new Remote(option('--sdk-url'), token, epoch, sid);
  const client = new OpenCode({ url: process.env.CDASH_OPENCODE_URL, password: process.env.CDASH_OPENCODE_PASSWORD });
  remote.model = state.model;
  if (state.remote_sid === sid) remote.sequence = state.remote_sequence || 0;
  let saved = Promise.resolve(), stopped = false;
  const save = () => { const json = JSON.stringify(state); saved = saved.then(() => atomic(statePath, json)); return saved; };
  const bridge = new RemoteBridge(client, remote, state, save);
  const nativeStop = new AbortController();
  let heartbeat;
  const stop = () => { if (stopped) return; stopped = true; clearInterval(heartbeat); nativeStop.abort(); remote.stopped.abort(); process.stdin.pause(); };
  const fatal = error => { if (stopped) return; console.error(`OpenCode worker: ${error.message}`); stop(); process.exitCode = 1; };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => { stop(); process.exit(0); });
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    input += chunk;
    let end;
    while ((end = input.indexOf('\n')) !== -1) {
      const line = input.slice(0, end); input = input.slice(end + 1);
      try { const update = JSON.parse(line); const next = update.variables?.CLAUDE_CODE_SESSION_ACCESS_TOKEN; if (update.type === 'update_environment_variables' && typeof next === 'string') remote.token = next; } catch {}
    }
    if (input.length > 65536) input = '';
  });
  const init = remote.event({ type: 'system', subtype: 'init', cwd: state.dir, model: state.model, tools: [], mcp_servers: [], permissionMode: 'default', slash_commands: [] });
  init.catch(fatal);
  heartbeat = setInterval(() => remote.retry('/worker/heartbeat', 'POST', { session_id: sid, worker_epoch: epoch }).catch(fatal), 30000);
  try {
    await bridge.connect(nativeStop.signal, fatal, init);
    const rcId = sid.replace(/^cse_/, 'session_');
    await atomic(statePath.replace(/\.json$/, '.link'), `https://claude.ai/code/${rcId}`);
    await remote.listen(async event => {
      await remote.ack(event.event_id, 'received');
      await bridge.handle(event.payload, event.event_id);
      await remote.ack(event.event_id, 'processed');
    }, sequence => { state.remote_sequence = sequence; return save(); });
  } finally { stop(); await saved.catch(() => {}); await client.close(); }
}

const BTW = 'The user is asking a quick side question about the conversation so far. Answer directly and concisely in markdown from what you already know. Do not call any tools and do not take any actions.';

function modelRef(model, variant) {
  const split = typeof model === 'string' ? model.indexOf('/') : -1;
  if (split < 1 || split === model.length - 1) throw new Error('Invalid OpenCode model');
  return { providerID: model.slice(0, split), id: model.slice(split + 1), ...(variant ? { variant } : {}) };
}

// A question form becomes a card only when every field is a plain string or
// multiselect; any other form keeps the Terminal banner.
export function formAsk(form) {
  const fields = form?.fields;
  if (!Array.isArray(fields) || !fields.length || !fields.every(f => ['string', 'multiselect'].includes(f.type) && f.when === undefined)) return null;
  // An MCP server says what it wants in the message; its fields are often no more than a name.
  return { id: form.id, kind: 'question', tool: 'opencode', questions: fields.map((f, i) => ({
    id: f.key, header: f.title ?? '', question: [i ? '' : form.metadata?.message, f.description].filter(Boolean).join('\n') || (f.title ?? ''), multi: f.type === 'multiselect',
    other: f.custom === true || !f.options?.length, secret: false,
    options: (f.options ?? []).map(o => ({ label: o.label ?? o.value, description: o.description ?? '' })) })) };
}

// answers: { <key>: { choices, text } } -> { <key>: "text" | ["a", "b"] }
// A card picks labels; OpenCode checks values, which an MCP choice keeps apart from its labels.
export function formAnswer(form, answers) {
  return Object.fromEntries(form.fields.map(f => {
    const a = answers?.[f.key], text = typeof a?.text === 'string' ? a.text.trim() : '';
    const choices = (Array.isArray(a?.choices) ? a.choices : []).map(c => f.options?.find(o => (o.label ?? o.value) === c)?.value ?? c);
    return [f.key, f.type === 'multiselect' ? [...choices, ...(text ? [text] : [])] : text || choices[0] || ''];
  }));
}

function stopGroup(child) {
  if (!child?.pid) return;
  const kill = signal => { try { process.kill(-child.pid, signal); } catch {} };
  kill('SIGTERM');
  setTimeout(() => kill('SIGKILL'), 250).unref();
}

// `remote` false: Remote Control is switched off in the dashboard, so no claude.ai runner starts.
async function supervise(statePath, name, remote) {
  if (!isAbsolute(statePath) || !/^cdash-[A-Za-z0-9_-]+$/.test(name || '')) throw new Error('Invalid OpenCode state or pane name');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  if (!isAbsolute(state.dir || '') || !(await stat(state.dir)).isDirectory()) throw new Error('Invalid OpenCode project directory');
  const root = dirname(statePath), nativePath = statePath.replace(/\.json$/, '.native');
  const controlDir = join(root, 'controls', name);
  await mkdir(controlDir, { recursive: true, mode: 0o700 });
  const log = await open(join(controlDir, 'native.log'), 'a', 0o600);
  let client, tui, runner, retry, closing = false, cleanup, feed, chatDir;
  let saved = Promise.resolve();
  const saveNative = () => { const data = JSON.stringify(state); saved = saved.then(() => atomic(nativePath, data)); return saved; };
  const events = new AbortController();
  const stop = () => {
    if (cleanup) return cleanup;
    closing = true; clearTimeout(retry); events.abort();
    cleanup = (async () => {
      if (client && state.sid) await client.request(`/api/session/${encodeURIComponent(state.sid)}/interrupt`, { method: 'POST', body: {} }).catch(() => {});
      feed?.close();
      tui?.kill('SIGTERM');
      stopGroup(runner);
      await client?.close();
      if (chatDir) await rm(chatDir, { recursive: true, force: true });
      await saved.catch(() => {});
      await rm(statePath.replace(/\.json$/, '.link'), { force: true });
      await log.close();
    })();
    return cleanup;
  };
  const signal = () => { stop().then(() => process.exit(0), () => process.exit(1)); };
  for (const event of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(event, signal);
  try {
    client = await startServer({ cwd: state.dir, env: nativeEnv(), onError: () => { if (!closing) stop().then(() => process.exit(1)); } });
    const selected = modelRef(state.model, state.variant);
    if (state.sid) {
      if (!/^ses_[A-Za-z0-9_-]+$/.test(state.sid)) throw new Error('Invalid OpenCode session ID');
      const owned = JSON.parse(await readFile(join(root, `${state.sid}.owned.json`), 'utf8'));
      const previous = (await client.request(`/api/session/${encodeURIComponent(state.sid)}`)).data;
      if (owned.sid !== state.sid || !previous?.metadata?.cdash_owner || previous.parentID || previous.time?.archived) throw new Error('OpenCode session is not owned by this dashboard');
      if (previous.model?.providerID !== selected.providerID || previous.model?.id !== selected.id || (previous.model?.variant || null) !== (selected.variant || null)) await client.request(`/api/session/${encodeURIComponent(state.sid)}/model`, { method: 'POST', body: { model: selected } });
    } else {
      const session = (await client.request('/api/session', { method: 'POST', body: { title: state.display_name, model: selected, metadata: { cdash_owner: true } } })).data;
      if (!/^ses_[A-Za-z0-9_-]+$/.test(session?.id || '')) throw new Error('Invalid OpenCode session response');
      state.sid = session.id;
      await atomic(join(root, `${state.sid}.owned.json`), JSON.stringify({ sid: state.sid, dir: state.dir, display_name: state.display_name }));
    }
    state.pid = process.pid; state.native_terminal = true; state.working = false; state.rc_unavailable = !remote; state.tasks = 0;
    await atomic(statePath, JSON.stringify(state)); await saveNative();
    // Dashboard chat. Its own state object, so the worker's file is never
    // touched; the `dash:` prefix differs from the sink's sid on purpose, so
    // emitHistory still echoes chat's own prompts. OpenCode takes one delivery
    // mode (steer) whether or not a turn is running, so `steer` is not consulted.
    const { ChatFeed, startedBy } = await import(new URL('./chat-feed.mjs', import.meta.url));
    chatDir = await mkdtemp(join(tmpdir(), 'cdash-opencode-'));
    const chatState = { sid: state.sid, model: state.model, variant: state.variant, remote_inputs: {} };
    const sessionPath = '/api/session/' + encodeURIComponent(state.sid);
    let bridge; // the running ChatBridge
    const forms = new Map(); // form id -> form shown as a card, shared by every ChatBridge
    const publishSettings = () => feed.setSettings({ model: chatState.model, effort: null, plan: null, agent: chatState.agent ?? null, variant: chatState.variant ?? null });
    const dropForm = id => { forms.delete(id); feed.dropAsk(id); };
    const list = async path => { const data = (await client.request(path)).data; if (!Array.isArray(data)) throw new Error('Invalid OpenCode list'); return data; };
    // The agents the TUI's Tab cycle keeps.
    const agents = async () => (await list('/api/agent')).filter(a => a.mode !== 'subagent' && !a.hidden);
    const models = () => listModels(client);
    const promptRows = new Map(); // chat row uuid -> {id, text}, the prompts a rewind can stage
    const sides = new Map(); // side question id -> AbortController of its generate call
    const letters = {}; // what went to subagents from here, as submitPrompt keeps it
    const ops = {
      // A message for a subagent. OpenCode takes it like any other, also while the subagent works.
      agent_send: async ({ id, text }) => {
        // The hub waits 10 seconds and then says that nobody knows. Nothing may go out after that: by then the user may have typed it again.
        const signal = AbortSignal.timeout(8000);
        const kid = await childOf(id, signal).catch(error => { throw signal.aborted ? new Error('OpenCode did not answer. Nothing was sent.') : error; });
        if (!kid) throw new Error('no such agent in this session');
        const quick = Object.create(client, { request: { value: (path, options) => client.request(path, { ...options, signal, timeout: 4000 }) } });
        const key = randomBytes(8).toString('hex'), send = () => submitPrompt(quick, { sid: id, remote_inputs: letters }, key, text, async () => {});
        const refused = { 404: 'This agent no longer exists.', 409: 'This agent is closed and takes no more messages.' };
        let lost = false;
        try {
          // Without an answer it can have arrived all the same. Asked again with the same ID, OpenCode gives back what it has.
          await send().catch(error => { if (error.status < 500 || error.unmatched) throw error; lost = true; return send(); });
        } catch (error) {
          // Any other no to the second try leaves the first one in doubt, and Send again could deliver it twice.
          if (refused[error.status] || !lost && error.status < 500) throw new Error(refused[error.status] ?? error.message);
          return { unsure: true };
        }
        return { typed: true };
      },
      rewind: async ({ uuid, files }) => {
        const row = promptRows.get(uuid);
        if (!row) throw new Error('this prompt cannot be rewound');
        try { await client.request(`${sessionPath}/revert/stage`, { method: 'POST', body: { messageID: row.id, files: !!files } }); }
        catch (error) { throw error.status === 409 ? new Error('the session is busy') : error; }
        return { text: row.text };
      },
      rewind_undo: async () => { await client.request(`${sessionPath}/revert`, { method: 'DELETE' }); },
      answer: async ({ id, answer }) => {
        const form = forms.get(id);
        if (!form) throw new Error('already answered');
        try { await client.request(`/api/session/${encodeURIComponent(form.sessionID)}/form/${encodeURIComponent(id)}/reply`, { method: 'POST', body: { answer: formAnswer(form, answer?.answers) } }); }
        catch (error) { if (error.status === 409 || error.status === 404) { dropForm(id); bridge?.forms.delete(id); bridge?.syncPermissions().catch(() => {}); throw new Error('already answered'); } throw error; }
        dropForm(id);
      },
      set: async ({ what, value }) => {
        if (what === 'agent') {
          if (!(await agents()).some(a => a.id === value)) throw new Error('unknown agent');
          await client.request(`${sessionPath}/agent`, { method: 'POST', body: { agent: value } });
          chatState.agent = value;
        } else if (what === 'model' || what === 'variant') {
          const all = await models();
          const m = all.find(x => x.model === (what === 'model' ? value : chatState.model));
          if (!m) throw new Error('unknown model');
          let variant = chatState.variant;
          if (what === 'variant') {
            if (value && !m.variants.includes(value)) throw new Error('unknown variant');
            variant = value || null;
          } else if (!m.variants.includes(variant)) variant = null;
          await client.request(`${sessionPath}/model`, { method: 'POST', body: { model: modelRef(m.model, variant) } });
          chatState.model = m.model; chatState.variant = variant;
        } else throw new Error('not supported');
        publishSettings();
      },
      // A side question: OpenCode's own /btw, one tool-less call that leaves the session's history and cost alone.
      aside: ({ id, text }) => {
        const ac = new AbortController();
        sides.get(id)?.abort();
        sides.set(id, ac);
        client.request(`${sessionPath}/generate`, { method: 'POST', body: { prompt: BTW + '\n\n' + text }, signal: ac.signal, timeout: 300000 })
          .then(r => feed.pushAside(id, r?.data?.text || '', true), e => { if (!ac.signal.aborted) feed.pushAside(id, '', true, e.message); })
          .finally(() => { if (sides.get(id) === ac) sides.delete(id); });
      },
      aside_cancel: ({ id }) => { sides.get(id)?.abort(); sides.delete(id); },
      menu: async () => ({
        commands: (await commands()).slice(0, 150).map(c => ({ name: c.name, description: (c.description ?? '').slice(0, 100) })),
        models: (await models()).map(m => ({ value: m.model, label: m.label.replace(/^OpenCode: /, ''), variants: m.variants })),
        efforts: [], agents: (await agents()).map(a => ({ value: a.id, label: a.name ?? a.id })),
      }),
    };
    const commands = () => list('/api/command');
    feed = new ChatFeed({
      ops,
      agent: async id => {
        const kid = await childOf(id);
        // Nothing is awaited from here until the client has its place: the last one leaving would drop the feed.
        return kid && (kids.get(id) ?? openKid(id, kid));
      },
      send: async (text, { cid, files = [] }) => {
        const [, name, rest = ''] = /^\/([A-Za-z0-9_:-]+)(?:\s+([\s\S]*))?$/.exec(text) || []; // `/usr/bin/x ...` is a prompt
        // ponytail: attachments on a command are ignored; refuse them if owners hit it
        if (name && (await commands().catch(() => [])).some(c => c.name === name)) {
          await client.request(`${sessionPath}/command`, { method: 'POST', body: { name, text: rest.trim() } });
          return { done: true }; // the server expands the template, so no prompt row matches this cid
        }
        const { withAttached } = await import(new URL('./chat-feed.mjs', import.meta.url));
        const asPart = f => f.kind === 'image' || f.mime === 'application/pdf';
        const parts = files.filter(asPart).map(f => ({ uri: pathToFileURL(f.path).href, name: f.name }));
        return submitPrompt(client, chatState, 'dash:' + cid, withAttached(text, files.filter(f => !asPart(f)).map(f => f.path)), async () => {}, parts);
      },
      stop: () => client.request(sessionPath + '/interrupt', { method: 'POST', body: {} }),
    });
    publishSettings();
    let held = null; // events that arrive while rebuild() replays are kept and follow it
    const runs = new Set(); // see isNews
    const emit = async m => {
      if (!m) return runs.clear(); // a new bridge begins with the whole record
      if (!isNews(m, runs)) return;
      if (isPrompt(m)) {
        m = await chatPrompt(m, rowFiles.get(m.message?.id));
        if (m.uuid) promptRows.set(m.uuid, { id: m.message.id, text: m.message.content[0]?.text ?? '' });
      }
      return feed.accept(m);
    };
    const sink = {
      sid: 'cdash-chat',
      event: async m => held ? void held.push(m) : emit(m),
      state: async status => feed.setState({ working: status === 'running', waiting: status === 'requires_action' }),
      waits: waits => feed.setWaits(waits),
    };
    const rowFiles = new Map(); // user row id -> its files, only while a row is replayed
    const withRowFiles = async (row, fn) => {
      if (row.type === 'user' && row.files) rowFiles.set(row.id, row.files);
      try { return await fn(); } finally { rowFiles.delete(row.id); }
    };
    // The chat as the session shows it now: rows from a staged revert on are
    // hidden and one `staged` row stands for them. RemoteBridge.emitHistory is
    // not used: its `sent` set would skip rows already shown once.
    let stagedAt = null; // revert.messageID while a revert is staged: every replay hides rows from it on
    const rebuild = async () => {
      held = [];
      try {
        // read first: a failed read must leave the chat as it is
        const at = (await client.request(sessionPath)).data?.revert?.messageID ?? null;
        const rows = await client.messages(state.sid);
        const shown = at ? rows.filter(r => r.id < at) : rows; // ids ascend
        stagedAt = at; promptRows.clear(); runs.clear(); lastTokens = null; feed.reset();
        for (const row of shown) {
          if (row.type === 'assistant' && row.tokens) lastTokens = row.tokens;
          const onlyTools = row.type === 'assistant' && !row.time?.completed;
          await withRowFiles(row, async () => {
            for (const p of historyMessages(row, state.sid, sink.sid, new Set(), { chat: true })) {
              if (!onlyTools || isTool(p) || bridge?.sent.has(p.uuid)) await emit(p);
            }
          });
        }
        if (at) feed.accept({ type: 'cdash', subtype: 'staged', messages: rows.length - shown.length });
      } catch (error) {
        log.write('chat rebuild: ' + error.message + '\n').catch(() => {});
      } finally {
        while (held.length) await emit(held.shift());
        held = null;
        await readUsage().catch(error => log.write('chat usage: ' + error.message + '\n').catch(() => {}));
        feed.ready();
      }
    };
    // Usage, as OpenCode's TUI counts it: the context is every token of the last call.
    const num = x => Number(x) || 0;
    const usedOf = t => num(t.input) + num(t.output) + num(t.reasoning) + num(t.cache?.read) + num(t.cache?.write);
    const tokensOf = t => ({ input: num(t.input), output: num(t.output) + num(t.reasoning), cache_read: num(t.cache?.read), cache_write: num(t.cache?.write) });
    let usage = { cwd: state.dir, model: state.model, context: null, tokens: null, cost: null };
    let lastTokens = null; // tokens of the last visible assistant row, seen as rows replay
    let modelList = null; // GET /api/model, read once
    const windowOf = model => modelList?.find(m => `${m.providerID}/${m.id}` === model)?.limit?.context ?? null;
    const publishUsage = patch => { usage = { ...usage, ...patch }; feed.setUsage(usage); };
    const readUsage = async () => {
      const session = (await client.request(sessionPath)).data;
      modelList ??= await list('/api/model').catch(() => null); // a failing model list must not block tokens and cost
      publishUsage({ cwd: session?.location?.directory ?? usage.cwd, ...(session?.tokens && { tokens: tokensOf(session.tokens) }), ...(session?.cost != null && { cost: session.cost }),
        context: lastTokens ? { used: usedOf(lastTokens), window: windowOf(usage.model) } : usage.context });
    };
    // The running list: shells of the session or its subagents, and the subagents themselves.
    const children = new Map(); // session id -> { parent, title } of a subagent, or of one that a subagent started
    // One of these, or null for any other session. A failed read says neither, and is thrown.
    const childOf = async (id, signal) => {
      const kid = await startedBy(id, state.sid, async id => {
        if (children.has(id) || !/^ses_[A-Za-z0-9_-]+$/.test(id)) return children.get(id) ?? null;
        const session = (await client.request(`/api/session/${encodeURIComponent(id)}`, { signal }).catch(error => { if (error.status < 500) return null; throw error; }))?.data;
        return session?.id === id ? { parent: session.parentID, title: session.title ?? id } : null;
      });
      if (kid) children.set(id, kid);
      return kid;
    };
    const shells = new Map(), subagents = new Map();
    // The dashboard card stays Working while a shell or subagent outlives the turn.
    const ownTasks = id => [...subagents.values()].filter(t => children.get(t.id).parent === id);
    const publishTasks = () => {
      feed.setTasks([...shells.values(), ...subagents.values()]);
      for (const [id, kid] of kids) kid.setTasks(ownTasks(id));
      const n = shells.size + subagents.size;
      if (state.tasks !== n) { state.tasks = n; saveNative().catch(() => {}); }
    };
    const addShell = info => {
      if (info?.id && info.status === 'running' && (info.metadata?.sessionID === state.sid || children.has(info.metadata?.sessionID)))
        shells.set(info.id, { id: info.id, kind: 'shell', title: info.command, started: new Date(Number.isFinite(Number(info.time?.started)) ? Number(info.time.started) : Date.now()).toISOString() });
    };
    const addAgent = (id, started = new Date().toISOString()) => subagents.set(id, { id, kind: 'agent', title: children.get(id).title, started });
    const loadTasks = async () => {
      const own = await list('/api/session?' + new URLSearchParams({ parentID: state.sid }));
      const found = await list('/api/shell');
      const active = Object.keys((await client.request('/api/session/active')).data ?? {}); // all reads first: a failure keeps the list as it was
      for (const c of own) children.set(c.id, { parent: state.sid, title: c.title ?? c.id });
      const running = []; let failed;
      // One that cannot be read must not hide the others. If it is in the list, it stays.
      for (const id of active) if (await childOf(id).catch(error => { failed = error; return subagents.has(id); })) running.push([id, subagents.get(id)?.started]);
      shells.clear(); subagents.clear();
      for (const sh of found) addShell(sh);
      for (const [id, since] of running) addAgent(id, since);
      publishTasks();
      if (failed) throw failed;
    };
    // Tried again after a failed read: one that runs and is not in the list would show as finished.
    let again, failing = false;
    const load = () => loadTasks().then(() => { failing = false; }, error => {
      if (!failing) log.write('chat tasks: ' + error.message + '\n').catch(() => {});
      failing = true;
      clearTimeout(again);
      again = setTimeout(() => { if (!closing) enqueue(load); }, 2000).unref();
    });
    const taskEvent = async (type, data) => {
      if (type === 'session.created' && (data.parentID === state.sid || children.has(data.parentID))) children.set(data.sessionID ?? data.id, { parent: data.parentID, title: data.title ?? data.sessionID ?? data.id });
      else if (type === 'shell.created') addShell(data.info ?? data);
      else if (type === 'shell.exited' || type === 'shell.deleted') { if (!shells.delete(data.id)) return; }
      // After a restart a nested one is not known before it runs again.
      else if (type === 'session.execution.started') { if (data.sessionID === state.sid || !await childOf(data.sessionID)) return; addAgent(data.sessionID); }
      else if (children.has(data.sessionID) && ['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted'].includes(type)) { if (!subagents.delete(data.sessionID)) return; }
      else return;
      publishTasks();
    };
    class ChatBridge extends RemoteBridge {
      chat = true;
      emitHistory(row, onlyTools) {
        if (stagedAt && row.id >= stagedAt) return;
        if (row.type === 'assistant' && row.tokens) lastTokens = row.tokens;
        return withRowFiles(row, () => super.emitHistory(row, onlyTools));
      }
      async nativeEvent(event) {
        const data = event.data || {};
        if (event.type === 'form.created' && this.ownsForm(data.form?.sessionID)) return this.addForm(data.form);
        if (['form.replied', 'form.cancelled'].includes(event.type) && this.ownsForm(data.sessionID)) dropForm(data.id);
        if (data.sessionID === this.state.sid) {
          if (event.type === 'session.model.selected') { updateModel(this.state, data.model); publishSettings(); }
          else if (event.type === 'session.agent.selected') { this.state.agent = data.agent; publishSettings(); }
        }
        return super.nativeEvent(event);
      }
      async reconcile() {
        await super.reconcile();
        await readUsage().catch(error => log.write('chat usage: ' + error.message + '\n').catch(() => {}));
        this.state.agent = (await this.client.request(this.path)).data?.agent ?? null;
        publishSettings();
      }
      // A form with a card never gets RemoteBridge's "Use Terminal" message.
      async addForm(form) {
        if (!form?.id || this.forms.has(form.id)) return;
        this.forms.add(form.id); forms.set(form.id, form);
        const ask = formAsk(form);
        if (ask) feed.putAsk(ask);
        await this.remote.state('requires_action', { tool_name: 'Terminal', action_description: 'Answer the pending form.' });
      }
      async syncForms() {
        const mine = await this.openForms();
        const ids = new Set(mine.map(form => form.id));
        for (const id of new Set([...this.forms, ...forms.keys()])) if (!ids.has(id)) { this.forms.delete(id); dropForm(id); } // the shared Map outlives a replaced bridge
        for (const form of mine) await this.addForm(form);
      }
    }
    // A bridge stops for good after one failed operation, so chat replaces it
    // after a pause; the feed drops what the new one replays. connect()
    // resolves after the first reconcile (the history replay). A failing feed
    // must not stop the pane, nor leave chat connecting forever.
    const startChat = (feed, make, signal, connected = () => feed.ready()) => {
      if (signal.aborted) return;
      const own = new AbortController();
      signal.addEventListener('abort', () => own.abort(), { once: true });
      let failed = false;
      const restart = error => {
        if (failed) return;
        failed = true;
        own.abort();
        if (signal.aborted) return;
        log.write('chat feed: ' + error.message + '\n').catch(() => {});
        feed.ready();
        setTimeout(startChat, 2000, feed, make, signal, connected).unref();
      };
      make().connect(own.signal, restart).then(connected, restart);
    };
    // A subagent's conversation. Its questions are not part of it.
    class KidBridge extends RemoteBridge {
      chat = true;
      emitHistory(row, onlyTools) { return withRowFiles(row, () => super.emitHistory(row, onlyTools)); }
      async showForm() {}
      async syncForms() {}
      async syncPermissions() {}
      // Stopped, it leaves what it has not read in its inbox, to be read with whatever comes next. Taken back, it can be sent again.
      async nativeEvent(event) {
        await super.nativeEvent(event);
        const { sessionID, inboxID } = event.data || {}, ours = id => Object.values(letters).find(l => l.id === id);
        if (sessionID !== this.state.sid) return;
        if (event.type === 'session.execution.interrupted') {
          for (const { id } of await list(`${this.path}/inbox`)) if (ours(id)) await client.request(`${this.path}/inbox/${encodeURIComponent(id)}`, { method: 'DELETE' });
        }
        // Only this says that it was not read: the request is answered alike for one that was.
        if (event.type === 'session.inbox.cancelled' && ours(inboxID)) await this.remote.event({ type: 'cdash', subtype: 'unread', text: ours(inboxID).text });
      }
    }
    // The feeds of the subagents somebody looks at. One is read when its first client comes, and dropped with the last one.
    const kids = new Map();
    const openKid = (id, { parent, title }) => {
      const gone = new AbortController();
      const kid = new ChatFeed({ hello: { agent: id, title }, empty: () => { kids.delete(id); gone.abort(); } });
      // OpenCode keeps what the one that started it told it later like what somebody typed; only that call tells them apart.
      // shortcut: reads all messages of the other one for each such row; keep its calls if opening a subagent gets slow.
      const told = async text => (await client.messages(parent)).flatMap(row => Array.isArray(row.content) ? row.content : [])
        .some(({ name, state: call }) => name === 'subagent' && call?.input?.sessionID === id && call.input.prompt === text);
      let task; // the id of its first message
      const from = async (row, text) => {
        if (Object.values(letters).some(l => l.id === row)) return 'steer';
        task ??= row;
        return row === task ? 'task' : !await told(text) ? 'steer' : parent === state.sid ? 'main' : 'agent';
      };
      const runs = new Set();
      const event = async m => {
        if (!isNews(m, runs)) return;
        if (isPrompt(m)) {
          const { id: row, content: [{ text }] } = m.message, src = await from(row, text);
          const shown = src === 'task' ? text.replace(/^You are a subagent spawned by another session\.\n/, '') : text;
          m = { ...await chatPrompt({ ...m, message: { ...m.message, content: [{ type: 'text', text: shown }] } }, rowFiles.get(row)), src };
        }
        kid.accept(m);
      };
      kids.set(id, kid);
      kid.setTasks(ownTasks(id));
      startChat(kid, () => { runs.clear(); return new KidBridge(client, { sid: sink.sid, event, state: async () => {}, waits: waits => kid.setWaits(waits) }, { sid: id }, async () => {}); }, gone.signal);
      return kid;
    };
    state.chat_sock = await feed.listen(chatDir);
    await saveNative();
    let first = true;
    stagedAt = (await client.request(sessionPath).catch(() => ({}))).data?.revert?.messageID ?? null; // a revert staged before this start; a failed read only loses the hiding
    startChat(feed, () => { sink.event(null); return bridge = new ChatBridge(client, sink, chatState, async () => {}); }, events.signal, () => {
      const staged = first && stagedAt;
      first = false;
      return staged ? rebuild() : feed.ready();
    });
    let updates = Promise.resolve();
    const enqueue = operation => { updates = updates.then(operation).catch(() => {}); };
    void client.subscribe(event => enqueue(async () => {
      const data = event.data || {};
      await taskEvent(event.type, data).catch(load);
      if (data.sessionID !== state.sid) return;
      if (event.type === 'session.usage.updated' && data.tokens) publishUsage({ tokens: tokensOf(data.tokens), cost: data.cost ?? usage.cost });
      else if (event.type === 'session.step.ended' && data.tokens) publishUsage({ context: { used: usedOf(data.tokens), window: usage.context?.window ?? windowOf(usage.model) } });
      else if (event.type === 'session.model.selected' && data.model) { const model = `${data.model.providerID}/${data.model.id}`; publishUsage({ model, ...(usage.context && { context: { ...usage.context, window: windowOf(model) } }) }); }
      if (['session.revert.staged', 'session.revert.cleared', 'session.revert.committed'].includes(event.type)) return rebuild();
      if (event.type === 'session.execution.started') state.working = true;
      else if (['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted'].includes(event.type)) { state.working = false; state.ts = Date.now(); }
      else if (event.type === 'session.text.ended') state.last_message = data.text;
      else if (event.type === 'session.model.selected') updateModel(state, data.model);
      else return;
      await saveNative();
    }), () => {
      enqueue(async () => {
      const active = (await client.request('/api/session/active')).data;
      const session = (await client.request(`/api/session/${encodeURIComponent(state.sid)}`)).data;
      state.working = Boolean(active?.[state.sid]);
      if (session?.model) updateModel(state, session.model);
      await saveNative();
      });
      enqueue(load); // its own step: a failed read above cannot skip it
    }, events.signal);
    tui = spawn('opencode', ['--server', client.url, '--session', state.sid, '--auto'], { cwd: state.dir, env: { ...nativeEnv(), OPENCODE_PASSWORD: client.password }, stdio: 'inherit' });
    tui.once('error', () => stop().then(() => process.exit(1)));
    tui.once('exit', code => { if (!closing) stop().then(() => process.exit(code || 0)); });
    let failures = 0, reuseRemote = false;
    const startRemote = () => {
      if (closing) return;
      const child = runner = spawn('claude', ['remote-control', ...(reuseRemote ? ['--continue'] : ['--spawn=session']), '--name', state.display_name, '--debug-file', join(controlDir, 'remote-debug.log')], {
        cwd: controlDir, detached: true, stdio: ['ignore', log.fd, log.fd],
        env: { ...process.env, CLAUDE_CODE_PROCESS_WRAPPER: JSON.stringify([process.execPath, resolve(process.argv[1]), '--worker']), CDASH_OPENCODE_STATE: statePath, CDASH_OPENCODE_URL: client.url, CDASH_OPENCODE_PASSWORD: client.password },
      });
      child.on('error', () => {});
      child.once('close', () => {
        stopGroup(child);
        if (closing) return;
        void (async () => {
          const link = statePath.replace(/\.json$/, '.link');
          const connected = await stat(link).then(() => true, () => false);
          reuseRemote ||= connected;
          await rm(link, { force: true });
          if (connected) failures = 0;
          const delay = Math.min(1000 * 2 ** failures++, 60000);
          state.rc_unavailable = failures > 3; await saveNative();
          if (!closing) retry = setTimeout(startRemote, delay);
        })().catch(() => stop().then(() => process.exit(1)));
      });
    };
    if (remote) startRemote();
  } catch (error) { await stop(); throw error; }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  const option = name => args[args.indexOf(name) + 1];
  // The agent reads nothing but this, so a failure is told here too.
  const answer = asked => asked.catch(error => ({ error: error.message })).then(value => console.log(JSON.stringify(value)));
  if (args[0] === '--models') {
    answer(models(option('--dir')));
  } else if (args[0] === '--worker' && args.includes('--sdk-url') && process.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN) {
    worker(args).catch(error => { console.error(`OpenCode worker: ${error.message}`); process.exitCode = 1; });
  } else if (args[0] === '--worker') {
    const child = spawn(args[1], args.slice(2), { stdio: 'inherit' });
    child.once('error', () => { process.exitCode = 1; });
    child.once('exit', code => { process.exitCode = code || 0; });
  } else if (args[0] === '--state') {
    supervise(option('--state'), option('--name'), !args.includes('--no-remote-control')).catch(error => { console.error(`OpenCode supervisor: ${error.message}`); process.exitCode = 1; });
  } else if (args[0] === '--threads') {
    const limit = Math.min(1000, Math.max(0, Number.parseInt(option('--limit'), 10) || 0));
    answer(threads(option('--root'), limit));
  } else if (args[0] === '--delete') {
    answer(remove(option('--root'), option('--session')));
  } else {
    console.error('Unsupported OpenCode command');
    process.exitCode = 1;
  }
}
