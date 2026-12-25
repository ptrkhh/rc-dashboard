import test from 'node:test';
import assert from 'node:assert/strict';
await import('../public/chat/cards.js');
const C = globalThis.cdashCards;
const ask = { id: 'a1', kind: 'question', tool: 'claude', questions: [
  { id: 'q0', header: 'Color', question: 'Pick a color', multi: false, other: true, secret: false, options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }] },
  { id: 'q1', header: 'Fruits', question: 'Pick fruits', multi: true, other: false, secret: false, options: [{ label: 'Apple', description: '' }, { label: 'Pear', description: '' }] }] };
test('Submit waits for every question, and the frame carries choices and trimmed text', () => {
  assert.equal(C.complete(ask, {}), false);
  assert.equal(C.complete(ask, { q0: { choices: ['Red'], text: '' } }), false);
  assert.equal(C.complete(ask, { q0: { choices: [], text: '  ' }, q1: { choices: ['Pear'], text: '' } }), false);
  const picks = { q0: { choices: [], text: ' Green ' }, q1: { choices: ['Apple', 'Pear'], text: '' } };
  assert.equal(C.complete(ask, picks), true);
  assert.deepEqual(C.frame(ask, picks), { t: 'answer', id: 'a1', answers: { q0: { choices: [], text: 'Green' }, q1: { choices: ['Apple', 'Pear'], text: '' } } });
});

// Just enough of a document for a card. Whatever is drawn anew is another node.
const node = tag => ({
  tag, kids: [], attrs: {}, dataset: {}, style: {}, className: '', value: '', checked: false, disabled: false, own: '',
  set textContent(v) { this.own = String(v); this.kids = []; },
  get textContent() { return this.own + this.kids.map(k => k.textContent).join(''); },
  get firstChild() { return this.kids[0] ?? null; },
  get children() { return this.kids; },
  append(...xs) { this.kids.push(...xs.map(x => typeof x === 'string' ? { textContent: x, kids: [] } : x)); }, // like the DOM: undefined
  setAttribute(k, v) { this.attrs[k] = v; }, addEventListener() {}, classList: { toggle() {}, add() {} },
});
globalThis.document = { createElement: node, createTextNode: t => ({ textContent: t, kids: [] }) };
const all = n => [n, ...(n.kids || []).flatMap(all)];
const button = (box, text) => all(box).find(n => n.tag === 'button' && n.textContent === text);
const field = box => all(box).find(n => n.tag === 'input' && n.type === 'text');
const state = (asks, more) => ({ asks, answered: new Map(), heard: true, ...more });

test('a question card renders with its Submit button (DOM append returns nothing)', () => {
  const box = node('div');
  C.open('s');
  C.render(box, state([ask]), () => true);
  assert.ok(button(box, 'Submit'), 'Submit is shown');
  assert.ok(all(box).some(n => n.textContent === 'Pick a color'));
});

test('a pick changes the card in place, so the focus and the scrolled place stay', () => {
  const box = node('div'), sent = [];
  C.open('s');
  C.render(box, state([ask]), f => sent.push(f));
  const red = button(box, 'Red'), blue = button(box, 'Blue'), pressed = () => [red, blue].map(b => b.attrs['aria-pressed']);
  const pear = all(box).filter(n => n.type === 'checkbox')[1];
  red.onclick();
  assert.equal(button(box, 'Red'), red, 'the same button');
  assert.deepEqual([pressed(), button(box, 'Submit').disabled], [['true', 'false'], true]);
  blue.onclick();
  assert.deepEqual(pressed(), ['false', 'true']);
  pear.checked = true; pear.onchange();
  assert.equal(button(box, 'Submit').disabled, false);
  blue.onclick();
  assert.deepEqual([pressed(), button(box, 'Submit').disabled], [['false', 'false'], true], 'a second tap takes it back');
  blue.onclick();
  button(box, 'Submit').onclick();
  assert.deepEqual(sent, [{ t: 'answer', id: 'a1', answers: { q0: { choices: ['Blue'], text: '' }, q1: { choices: ['Pear'], text: '' } } }]);
});

test('what is typed or picked in a card is there again after another chat, until the card is answered', () => {
  const box = node('div'), plan = { id: 'a1', kind: 'plan', tool: 'claude', plan: '' };  // the ID of the other session's question
  globalThis.cdashMd = { render: t => t };
  const show = (name, s, send = () => true) => { box.textContent = ''; C.open(name); C.render(box, state([], { heard: false }), send); C.render(box, s, send); };
  const typed = () => [field(box).value, button(box, 'Red')?.attrs['aria-pressed']];
  show('one', state([ask]));
  button(box, 'Red').onclick();
  field(box).value = 'dark red'; field(box).oninput();
  show('two', state([plan]));
  assert.equal(field(box).value, '', 'each session has its own');
  field(box).value = 'smaller steps'; field(box).oninput();
  show('one', state([ask]));
  assert.deepEqual(typed(), ['dark red', 'true']);
  show('two', state([plan]));
  assert.equal(field(box).value, 'smaller steps');
  show('one', state([]));  // answered elsewhere
  show('one', state([ask]));
  assert.deepEqual(typed(), ['', 'false']);
});

test('an answer that was on its way when the chat was left can be given again', () => {
  const box = node('div');
  C.open('left');
  C.render(box, state([ask]), () => true);
  button(box, 'Red').onclick();
  const pear = all(box).filter(n => n.type === 'checkbox')[1];
  pear.checked = true; pear.onchange();
  button(box, 'Submit').onclick();
  assert.ok(all(box).some(n => n.textContent === 'Sending…'));
  box.textContent = '';
  C.open('left');
  C.render(box, state([ask]), () => true);
  assert.deepEqual([button(box, 'Submit').disabled, all(box).some(n => n.textContent === 'Sending…')], [false, false]);
});
