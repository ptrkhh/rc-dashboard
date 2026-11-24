// The Remote access dialog's two decisions, sliced out of app.js the way
// frontend-guards.test.mjs slices render(): which names the relay will take,
// and what a POST /api/relay answer means for the page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const ctx = {};
runInNewContext(`${src.slice(src.indexOf('const RELAY_RESERVED'), src.indexOf('const relayDlg'))}
this.validRelayName = validRelayName; this.relayOutcome = relayOutcome;`, ctx);
const { validRelayName, relayOutcome } = ctx;

test('relay names follow the relay-proto rules', () => {
  // Same lists as crates/relay-proto's valid_name test.
  for (const ok of ['pat', 'pat-desktop', 'a1b', 'x'.repeat(32)]) assert.ok(validRelayName(ok), ok);
  for (const bad of ['pa', 'x'.repeat(33), '-pat', 'pat-', 'pa--t', 'Pat', 'pät', 'pat.x', 'relay', 'www', ''])
    assert.ok(!validRelayName(bad), bad);
});

test('a relay change that went through stays put, or follows a new name', () => {
  const o = x => relayOutcome({ onRelay: true, nameChanged: false, ok: true, status: 200, json: {}, ...x });
  assert.equal(o({ nameChanged: true }), 'navigate');
  assert.equal(o({}), 'ok');
  assert.equal(o({ onRelay: false, nameChanged: true }), 'ok');
});

test('on a relay origin, a dropped or relay-made answer means the change landed', () => {
  // Network error (no status) or the relay's / Cloudflare's own HTML page.
  for (const status of [undefined, 502, 503]) {
    const x = { ok: false, status, json: null, onRelay: true };
    assert.equal(relayOutcome({ ...x, nameChanged: false }), 'reload', String(status));
    assert.equal(relayOutcome({ ...x, nameChanged: true }), 'navigate', String(status));
  }
});

test('agent errors are JSON and always show as errors', () => {
  for (const onRelay of [true, false]) for (const nameChanged of [true, false]) {
    assert.equal(relayOutcome({ ok: false, status: 409, json: { error: 'name taken' }, onRelay, nameChanged }), 'error');
    assert.equal(relayOutcome({ ok: false, status: 502, json: { error: 'relay unreachable' }, onRelay, nameChanged }), 'error');
  }
});

test('off the relay origin every failure is an error', () => {
  for (const status of [undefined, 400, 502, 503])
    for (const json of [null, { error: 'invalid name' }])
      for (const nameChanged of [true, false])
        assert.equal(relayOutcome({ ok: false, status, json, onRelay: false, nameChanged }), 'error');
});
