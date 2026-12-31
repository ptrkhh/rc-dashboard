// What the chat's bar and its last reply say, from the feed and the session's row in the list.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

for (const file of ['home/sessions.js', 'chat/store.js', 'chat/view.js']) await import(`../public/${file}`);
const { statusText, asking, isGuide } = globalThis.cdashChat, S = globalThis.cdashChatStore;

const NOW = Date.UTC(2026, 11, 24, 12), min = n => NOW - n * 60000;
const reply = { t: 'ev', seq: 1, ev: { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Done.' }] } } };
const feed = (state, events = [reply]) => [{ t: 'hello', epoch: 'e', first: 1, tool: 'claude' }, ...events, { t: 'state', hooks: true, ...state }].reduce((s, f) => S.apply(s, f), S.initial());
const says = (state, row, events) => { const { text, kind } = statusText(feed(state, events), row, NOW); return kind ? `${kind}: ${text}` : text; };

test('the status is the first that fits', () => {
  const card = { asks: [{ id: 'a', kind: 'question', questions: [] }] }, asked = { state: 'needs', need: 'reply', since: min(9) }, done = { state: 'finished', since: min(130) };
  assert.equal(says({ ended: true, ...card }, asked), 'Ended');
  assert.equal(says({ working: true, waiting: true, ...card }, { state: 'working', since: min(12) }), 'you: Needs your answer', 'Codex works on while it asks');
  assert.equal(says({ waiting: true }, { state: 'needs', need: 'terminal', since: min(1) }), 'you: Waiting in Terminal');
  assert.equal(says({ working: true }, { state: 'working', since: min(12.5) }), 'work: Working, 12m');
  assert.equal(says({}, asked), 'you: Asked you, 9m ago');
  assert.equal(says({}, { ...asked, need: 'error' }), 'you: Stopped with an error, 9m ago');
  assert.equal(says({}, done), 'Finished 2h ago');
  assert.equal(says({}, { ...done, state: 'seen', background: true }), 'Finished 2h ago, still running in background');
  assert.equal(says({}, done, []), '', 'nothing was said yet');
  assert.equal(says({}, { state: 'starting', since: NOW }), '');
});
test('what the agent itself wrote into the chat is no reply that finished', () => {
  const own = { t: 'ev', seq: 2, ev: { ...reply.ev, own: true } }, done = { state: 'finished', since: min(130) };
  assert.equal(says({}, done, [own]), '', 'above "The setup did not start."');
  assert.equal(says({}, done, [reply, own]), 'Finished 2h ago');
});
test('the status in the first minute, and where nobody knows since when', () => {
  assert.equal(says({ working: true }, { state: 'working', since: min(0.5) }), 'work: Working');
  assert.equal(says({ working: true }, { state: 'finished', since: min(50) }), 'work: Working', 'the list is a moment behind: 50m is how long it was done');
  assert.equal(says({}, { state: 'finished', since: min(0.5) }), 'Finished just now');
  assert.equal(says({}, { state: 'needs', need: 'reply', since: NOW }), 'you: Asked you just now');
  assert.equal(says({}, { state: 'finished', since: 0 }), 'Finished');
  assert.equal(says({}, { state: 'needs', need: 'error' }), 'you: Stopped with an error');
});
test('an older agent sends no state: the chat says that it works, or nothing', () => {
  assert.equal(says({ working: true }, { uptimeSec: 7200 }), 'work: Working');
  assert.equal(says({}, { uptimeSec: 7200 }), '');
  assert.equal(says({}, null), '', 'nor before the list has the session');
});

test('the question is the last paragraph that holds it, whatever marks and spaces it has', () => {
  const find = (texts, needText) => asking(texts.map(textContent => ({ textContent })), needText)?.textContent ?? null;
  assert.equal(find(['Shall I go on?', 'I did.', 'So: shall  I go on? It takes a while.', 'Bye.'], 'Shall I go on?'), 'Shall I go on?', 'as it is written');
  assert.equal(find(['Shall I drop the_old_table now, or later?', 'Bye.'], 'Shall I drop `the_old_table` **now**,  or later?'), 'Shall I drop the_old_table now, or later?');
  assert.equal(find(['Merge it?', 'Text.', 'Merge it? Yes or no.'], 'Merge it?'), 'Merge it? Yes or no.', 'the last one');
  assert.equal(find([`Is ${'x'.repeat(700)} right?`, 'Bye.'], `Is ${'x'.repeat(597)}`), `Is ${'x'.repeat(700)} right?`, 'the agent cuts a long one');
  assert.equal(find(['One?', 'Two? Yes.', 'Three.'], 'Not in there?'), 'Two? Yes.', 'else the last one with a question mark');
  assert.equal(find(['One?', 'Two.'], ''), 'One?');
  assert.equal(find(['One.', 'Two.'], 'Not in there?'), null);
});

test('the setup guide of a schedule is known by its first words, and nothing else is', () => {
  const guide = readFileSync(new URL('../crates/agent/src/schedule/guide.md', import.meta.url), 'utf8');
  assert.equal(isGuide(guide), true, 'view.js and guide.md begin alike');
  for (const text of [undefined, '', 'Read this: ' + guide, 'This is a run of the schedule "Client data", due at 03:00. '.repeat(200)]) assert.equal(isGuide(text), false);
});
