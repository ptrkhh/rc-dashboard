import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';

function validURL(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.port || Number(url.port) < 1 || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Invalid loopback server URL');
  return url.origin;
}

// Once fetch has answered, a garbage collection can take the request that ties its signal to the body (undici, Node 22).
const until = (signal, body) => body.pipeThrough(new TransformStream(), { signal });

export class OpenCode {
  constructor({ url, password }) {
    this.url = validURL(url);
    this.password = password;
    // 10 PDFs of 20 MiB are about 267 MiB of base64; V8 strings stop at about 512 MiB
    this.bodyMax = 8 * 1024 * 1024; this.rowMax = 320 * 1024 * 1024; this.eventMax = 1024 * 1024;
  }
  async request(path, { method = 'GET', body, signal, timeout = 15000 } = {}) {
    if (!path.startsWith('/api/') || path.startsWith('//')) throw new Error('Invalid API path');
    const ends = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
    let response;
    try {
      response = await fetch(this.url + path, { method, redirect: 'error', signal: ends, headers: { authorization: `Basic ${Buffer.from(`opencode:${this.password}`).toString('base64')}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    } catch (cause) {
      if (signal?.aborted) throw cause;
      // `unknown`: the server may have the request. A chat send reports it, and a schedule then counts its message as sent.
      throw Object.assign(new Error('OpenCode API request failed'), { unknown: cause.cause?.code !== 'ECONNREFUSED' });
    }
    if (!response.ok) { const error = new Error(`OpenCode API returned HTTP ${response.status}`); error.status = response.status; error.unknown = response.status >= 500; throw error; }
    if (response.status === 204) return;
    const chunks = []; let size = 0;
    const max = /^\/api\/session\/[^/?]+\/message(?:[/?]|$)/.test(path) ? this.rowMax : this.bodyMax;
    try {
      for await (const chunk of until(ends, response.body)) {
        size += chunk.length;
        if (size > max) throw Object.assign(new Error('OpenCode API response too large'), { unknown: true });
        chunks.push(chunk);
      }
    } catch (error) {
      if (error.message === 'OpenCode API response too large' || signal?.aborted) throw error;
      throw Object.assign(new Error('OpenCode API response failed'), { unknown: true });
    }
    try { return JSON.parse(Buffer.concat(chunks).toString()); } catch { throw Object.assign(new Error('Invalid OpenCode API JSON response'), { unknown: true }); }
  }
  async messages(sid, { maxPages = 100 } = {}) {
    const messages = [], cursors = new Set(); let cursor;
    for (let pageNumber = 0; pageNumber < maxPages; pageNumber++) {
      const get = limit => this.request(`/api/session/${encodeURIComponent(sid)}/message?${new URLSearchParams({ limit, ...(cursor ? { cursor } : { order: 'asc' }) })}`);
      // a page of big rows (attachments) may be too large: read one row from the same cursor, then back to pages
      const page = await get('100').catch(error => { if (/too large/i.test(error.message)) return get('1'); throw error; });
      if (!Array.isArray(page?.data)) throw new Error('Invalid OpenCode message page');
      messages.push(...page.data);
      cursor = page.cursor?.next;
      if (!cursor || !page.data.length) return messages;
      if (cursors.has(cursor)) throw new Error('Repeated OpenCode message cursor');
      cursors.add(cursor);
    }
    throw new Error('OpenCode message page limit exceeded');
  }
  async subscribe(onEvent, onConnected, signal) {
    while (!signal?.aborted) {
      try {
        const response = await fetch(this.url + '/api/event', { signal, redirect: 'error', headers: { authorization: `Basic ${Buffer.from(`opencode:${this.password}`).toString('base64')}` } });
        if (!response.ok) throw new Error(`OpenCode event stream HTTP ${response.status}`);
        onConnected();
        const decoder = new TextDecoder(); let buffer = '', skipping = false;
        for await (const chunk of until(signal, response.body)) {
          buffer = (buffer + decoder.decode(chunk, { stream: true })).replace(/\r\n/g, '\n');
          let end;
          for (;;) {
            end = buffer.indexOf('\n\n');
            if (end === -1) {
              if (skipping || buffer.length > this.eventMax) { skipping = true; buffer = buffer.slice(-2); } // keep a boundary split across chunks
              break;
            }
            const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
            if (skipping || end > this.eventMax) { skipping = false; continue; } // a frame over eventMax is dropped, not the stream
            const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
            if (!data) continue;
            let event; try { event = JSON.parse(data); } catch { continue; }
            onEvent(event);
          }
        }
      } catch (error) { if (signal?.aborted) return; }
      if (!signal?.aborted) await new Promise(resolve => { const timer = setTimeout(resolve, 1000); signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); });
    }
  }
  async close() {
    if (!this.child) return;
    const child = this.child; this.child = null;
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit'); child.stdin.end();
    const terminate = setTimeout(() => { try { process.kill(-child.pid, 'SIGTERM'); } catch {} }, 2000);
    const kill = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 4000);
    terminate.unref(); kill.unref();
    try { await exited; } finally { clearTimeout(terminate); clearTimeout(kill); }
  }
}

export async function startServer({ cwd, env = process.env, onError, metadataOnly = false } = {}) {
  let serverEnv = env;
  if (metadataOnly) {
    let config;
    try { config = env.OPENCODE_CONFIG_CONTENT ? JSON.parse(env.OPENCODE_CONFIG_CONTENT) : {}; }
    catch { throw new Error('Metadata discovery requires OPENCODE_CONFIG_CONTENT to be JSON'); }
    if (!config || typeof config !== 'object' || Array.isArray(config) || (config.plugins !== undefined && !Array.isArray(config.plugins))) throw new Error('Invalid OpenCode inline configuration');
    // shortcut: inline JSONC is unsupported for metadata queries, upgrade when OpenCode provides a config parser or MCP-off flag.
    config.plugins = [...(config.plugins || []), '-opencode.config.mcp', '-opencode.warming'];
    serverEnv = { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) };
  }
  const password = randomBytes(32).toString('hex');
  const child = spawn('opencode', ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'], { cwd, env: { ...serverEnv, OPENCODE_PASSWORD: password }, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.on('data', () => {});
  let buffer = '';
  try {
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('OpenCode readiness timeout')), 10000);
      const finish = (error, value) => { clearTimeout(timer); child.off('error', failed); child.off('exit', exited); child.stdout.off('data', data); error ? reject(error) : resolve(value); };
      const failed = () => finish(new Error('Unable to start OpenCode'));
      const exited = () => finish(new Error('OpenCode exited before readiness'));
      const data = chunk => { buffer += chunk; if (buffer.length > 65536) return finish(new Error('Invalid OpenCode readiness')); const end = buffer.indexOf('\n'); if (end < 0) return; try { finish(null, validURL(JSON.parse(buffer.slice(0, end)).url)); } catch { finish(new Error('Invalid loopback OpenCode readiness')); } };
      child.once('error', failed); child.once('exit', exited); child.stdout.on('data', data);
    });
    child.stdout.resume();
    const client = new OpenCode({ url, password }); client.child = child;
    child.on('error', () => onError?.(new Error('OpenCode process failed')));
    child.on('exit', () => { if (client.child) onError?.(new Error('OpenCode process exited')); });
    return client;
  } catch (error) {
    if (child.pid) {
      const cleanup = new OpenCode({ url: 'http://127.0.0.1:1', password });
      cleanup.child = child;
      try { process.kill(-child.pid, 'SIGTERM'); } catch {}
      await cleanup.close();
    }
    throw error;
  }
}

export function normalizeModels(payload) {
  if (!Array.isArray(payload?.data)) return [];
  return payload.data.filter(model => model.enabled !== false && typeof model.providerID === 'string' && typeof model.id === 'string').map(model => {
    const canonical = `${model.providerID}/${model.id}`;
    return { value: `opencode:${canonical}`, model: canonical, label: `OpenCode: ${model.name || canonical}`, provider: 'opencode', variants: Array.isArray(model.variants) ? model.variants.map(variant => variant.id).filter(id => typeof id === 'string') : [], defaultVariant: typeof model.defaultVariant === 'string' ? model.defaultVariant : null };
  });
}

// After readiness OpenCode answers an empty catalog for up to two seconds (2.4.3), then for a moment only its built-in
// models (2.6.6), until its providers load. So two answers in a row have to name the same ones, turned off or not.
export async function listModels(client) {
  const deadline = Date.now() + 5000;
  let before;
  for (;;) {
    const answer = await client.request('/api/model');
    const names = Array.isArray(answer?.data) ? answer.data.map(model => `${model.providerID}/${model.id}`).sort().join('\n') : '';
    if ((names && names === before) || Date.now() >= deadline) return normalizeModels(answer);
    before = names;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}
