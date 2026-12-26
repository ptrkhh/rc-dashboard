import test from 'node:test';
import assert from 'node:assert/strict';
await import('../public/chat/menu.js');
const { filter } = globalThis.cdashMenu;
const cmds = [{ name: 'compact' }, { name: 'clear' }, { name: 'config' }];
test('the slash menu filters by the typed prefix and closes once arguments start', () => {
  assert.deepEqual(filter(cmds, '/').map(c => c.name), ['compact', 'clear', 'config']);
  assert.deepEqual(filter(cmds, '/CO').map(c => c.name), ['compact', 'config']);
  assert.deepEqual(filter(cmds, '/compact x'), []);
  assert.deepEqual(filter(cmds, 'hello'), []);
  assert.equal(filter(Array.from({ length: 80 }, (_, i) => ({ name: 'c' + i })), '/c').length, 50);
});
const MENU = { commands: [], models: [{ value: 'opus', label: 'Opus', model: 'claude-opus-5-5' }, { value: 'sonnet', label: 'Sonnet', model: 'claude-sonnet-5' }], efforts: ['low', 'high'], agents: [] };
test('Apply sends only what differs from the session, a model before its effort', () => {
  const { changes } = globalThis.cdashMenu;
  const s = { tool: 'claude', menu: MENU, settings: { model: 'claude-opus-5-5', effort: 'high', plan: false } };
  assert.deepEqual(changes(s, {}), []);
  assert.deepEqual(changes(s, { model: 'opus', effort: 'high', plan: false }), [], 'picked back to what it has');
  assert.deepEqual(changes(s, { plan: true, effort: 'low', model: 'sonnet' }), [['model', 'sonnet'], ['effort', 'low'], ['plan', true]]);
  const oc = { tool: 'opencode', menu: { ...MENU, models: [{ value: 'a/b', variants: ['max'] }] }, settings: { model: 'a/b', variant: null, agent: 'build' } };
  assert.deepEqual(changes(oc, { variant: '', agent: 'build' }), [], 'no variant is the default');
  assert.deepEqual(changes(oc, { agent: 'plan', variant: 'max' }), [['variant', 'max'], ['agent', 'plan']]);
});

// Just enough page for the settings dialog: any id is a node that keeps its listeners and children.
function page() {
  const node = () => ({
    kids: [], on: {}, hidden: false, disabled: false, checked: false, open: false, value: '',
    set textContent(v) { this.kids = v ? [{ textContent: String(v) }] : []; },
    get textContent() { return this.kids.map(k => k.textContent).join(' '); },
    get firstChild() { return this.kids[0] ?? null; },
    append(...xs) { this.kids.push(...xs); },
    setAttribute() {}, querySelector: () => null,
    addEventListener(t, f) { (this.on[t] ||= []).push(f); },
    fire(t) { for (const f of this.on[t] || []) f({ target: this, preventDefault() {} }); },
    showModal() { this.open = true; },
    close() { if (this.open) { this.open = false; this.fire('close'); } },
  });
  const nodes = {}, dds = {}, popstate = [];
  const $ = s => nodes[s] ??= node();
  globalThis.document = { querySelector: $, addEventListener() {} };
  globalThis.addEventListener = (t, f) => { if (t === 'popstate') popstate.push(f); };
  globalThis.history = { state: { chat: 'c' }, pushState(s) { this.state = s; }, back() { this.state = { chat: 'c' }; } };
  globalThis.cdashHome = { tidy: () => { if (history.state.settings && !$('#chat-settings').open) history.back(); } };
  globalThis.cdashCards = { el: (tag, cls, text) => ({ tag, className: cls, textContent: text }) };
  globalThis.cdashChatStore = { chipText: () => '' };
  globalThis.cdashDropdown = { effortLabel: v => v, build: (el, label, items, value, onChange) => (dds[label] = { onChange, setItems(i, v) { this.value = v; }, setLabel() {} }) };
  return { $, dds, back: () => { history.state = { chat: 'c' }; popstate.forEach(f => f()); } };
}

test('settings wait for Apply, go one at a time, and closing with edits asks first', () => {
  const M = globalThis.cdashMenu;
  const { $, dds, back } = page();
  const sent = [];
  const s = { tool: 'claude', menu: null, settings: { model: 'claude-opus-5-5', effort: 'high', plan: false }, setReply: null };
  M.wire(f => (sent.push(f), true), () => s);
  $('#chat-chip').fire('click');
  assert.deepEqual([$('#chat-settings').open, sent.splice(0)], [true, [{ t: 'menu' }]]);
  assert.equal($('#chat-chip').textContent, 'Settings', 'a session with nothing to show still opens its settings');
  s.menu = MENU;
  M.render(s);
  assert.deepEqual([dds.Model.value, dds.Effort.value, $('#chat-settings-apply').disabled], ['opus', 'high', true]);
  dds.Model.onChange('sonnet');
  dds.Effort.onChange('low');
  assert.deepEqual([sent, dds.Model.value, $('#chat-settings-apply').disabled], [[], 'sonnet', false], 'nothing sent before Apply');
  $('#chat-settings-close').fire('click');
  assert.deepEqual([$('#chat-discard').open, $('#chat-settings').open], [true, true], 'the X asks');
  $('#chat-discard-keep').fire('click');
  back();
  assert.deepEqual([$('#chat-discard').open, $('#chat-settings').open, history.state.settings], [true, true, true], 'so does back, which stays on the dialog');
  $('#chat-discard-keep').fire('click');
  $('#chat-settings-apply').fire('click');
  assert.deepEqual(sent, [{ t: 'set', what: 'model', value: 'sonnet' }]);
  assert.match($('#chat-set-notes').textContent, /Saving/);
  assert.equal($('#chat-settings-apply').disabled, true, 'one Apply at a time');
  s.setReply = { ok: true };
  M.render(s);
  assert.deepEqual(sent[1], { t: 'set', what: 'effort', value: 'low' }, 'the effort goes once the model is in');
  s.settings = { ...s.settings, model: 'claude-sonnet-5' };
  s.setReply = { ok: false, error: 'Stop the turn first' };
  M.render(s);
  assert.match($('#chat-set-notes').textContent, /Stop the turn first/);
  assert.deepEqual([dds.Model.value, dds.Effort.value, $('#chat-settings-apply').disabled], ['sonnet', 'low', false], 'the refused effort stays to apply again');
  $('#chat-settings-close').fire('click');
  $('#chat-discard-go').fire('click');
  assert.deepEqual([$('#chat-discard').open, $('#chat-settings').open, sent.length], [false, false, 2]);
  $('#chat-chip').fire('click');
  M.render(s);
  $('#chat-settings-close').fire('click');
  assert.deepEqual([$('#chat-discard').open, $('#chat-settings').open], [false, false], 'nothing edited: the X just closes');
});
