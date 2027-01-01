import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const b64 = text => Buffer.from(text).toString('base64');

function openTerminal() {
  const open = src.slice(src.indexOf('function openTerm('), src.indexOf('function closeTerm('));
  let handler = () => true, selected = false;
  const osc = {}, copies = [];
  class Terminal {
    textarea = { setAttribute() {} };
    parser = { registerOscHandler(code, fn) { osc[code] = fn; } };
    loadAddon() {} open() {} onData() {} onResize() {} focus() {}
    hasSelection() { return selected; }
    attachCustomKeyEventHandler(fn) { handler = fn; }
  }
  runInNewContext(`${open}\nopenTerm('test', 'Test');`, {
    term: null, browserView: null, Terminal, atob, TextDecoder, termCopy: text => copies.push(text),
    $: () => ({}), document: { documentElement: {} },
    getComputedStyle: () => ({ getPropertyValue: () => 'monospace' }),
    FitAddon: { FitAddon: class { fit() {} } },
    ResizeObserver: class { observe() {} },
    history: { pushState() {} }, setCtrl() {}, paintBars() {}, termConnect() {}, cdashChat: { watchFocus: () => () => {} }, cdashSites: { isOpen: () => false },
  });
  const key = (key, modifiers = {}, selection = false) => {
    selected = selection;
    return handler({ type: 'keydown', key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...modifiers });
  };
  return { key, osc, copies };
}
const terminalKeys = () => openTerminal().key;

/** termCopy from app.js, run against a stand-in navigator. */
function termCopyWith(navigator) {
  const start = src.indexOf('async function termCopy(');
  assert.ok(start >= 0, 'app.js defines termCopy');
  const toasts = [], copied = [];
  const ctx = { navigator, toast: (msg, action) => toasts.push({ msg, action }), copyText: (...a) => copied.push(a) };
  runInNewContext(src.slice(start, src.indexOf('\n}\n', start) + 2), ctx);
  return { termCopy: ctx.termCopy, toasts, copied };
}

test('paste shortcuts reach the browser instead of sending terminal control characters', () => {
  const key = terminalKeys();
  for (const modifiers of [{ ctrlKey: true }, { metaKey: true }, { ctrlKey: true, shiftKey: true }]) {
    assert.equal(key('v', modifiers), false);
    assert.equal(key('V', modifiers), false);
  }
});

test('copy shortcuts reach the browser only when terminal text is selected', () => {
  const key = terminalKeys();
  for (const modifiers of [{ ctrlKey: true }, { metaKey: true }, { ctrlKey: true, shiftKey: true }]) {
    assert.equal(key('c', modifiers, true), false);
    assert.equal(key('C', modifiers, true), false);
    assert.equal(key('c', modifiers), true, 'Ctrl+C without a selection still interrupts');
  }
});

test('typing and other terminal shortcuts keep xterm handling', () => {
  const key = terminalKeys();
  for (const letter of ['c', 'v']) {
    assert.equal(key(letter), true);
    assert.equal(key(letter, { altKey: true, ctrlKey: true }, true), true);
  }
  assert.equal(key('r', { ctrlKey: true }), true);
  assert.equal(key('Escape'), true);
});

test('a copy made inside the terminal (OSC 52) goes to this device clipboard', () => {
  const { osc, copies } = openTerminal();
  assert.equal(typeof osc[52], 'function', 'openTerm registers an OSC 52 handler');
  // Claude Code and Codex arrive through `tmux load-buffer -w`, which sends an
  // empty selection; OpenCode's passthrough keeps its "c".
  assert.equal(osc[52](`;${b64('from tmux')}`), true);
  assert.equal(osc[52](`c;${b64('héllo ✓ 🙂')}`), true);
  assert.deepEqual(copies, ['from tmux', 'héllo ✓ 🙂']);
});

test('the terminal never answers a clipboard read, nor copies an empty or broken write', () => {
  const { osc, copies } = openTerminal();
  assert.equal(typeof osc[52], 'function', 'openTerm registers an OSC 52 handler');
  for (const data of ['c;?', 'c;not base64!', 'c;', 'c']) assert.equal(osc[52](data), true, data);
  assert.deepEqual(copies, []);
});

test('a terminal copy the browser allows lands without a tap', async () => {
  const writes = [];
  const { termCopy, toasts } = termCopyWith({ clipboard: { writeText: async text => { writes.push(text); } } });
  await termCopy('hi');
  assert.deepEqual(writes, ['hi']);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].action, undefined);
});

test('a terminal copy the browser refuses offers a button whose tap copies it', async () => {
  const refused = { clipboard: { writeText: async () => { throw new DOMException('Document is not focused.', 'NotAllowedError'); } } };
  // Plain-HTTP LAN: no secure context, so no navigator.clipboard at all.
  for (const navigator of [refused, {}]) {
    const { termCopy, toasts, copied } = termCopyWith(navigator);
    await termCopy('hi');
    assert.equal(toasts.length, 1);
    assert.equal(typeof toasts[0].action?.run, 'function', 'the toast offers a Copy button');
    toasts[0].action.run();
    assert.deepEqual(copied, [['hi', 'Text']]);
  }
});
