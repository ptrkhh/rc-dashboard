// The account service's SQL (supabase/migrations) on PGlite. Every function
// is called the way PostgREST would: as the public key alone or as a signed-in
// user, so the grants are part of what is tested.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { freshDb, user, me, as, rpc } from './support/pglite.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const CODE = /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/;
// The agent keeps a random secret and gives the service only its hash.
const S1 = 'secret-one', S2 = 'secret-two';
const H1 = sha(S1), H2 = sha(S2);
const K1 = 'key-one', K2 = 'key-two';

const linkArgs = (code, secret, tunnel_key, hostname = 'cdash-asus') =>
  ({ code, secret_hash: sha(secret), tunnel_key, hostname });
// A fresh code for `u`, used at once.
async function pair(db, u, secret, key, hostname) {
  const { code } = await rpc(db, me(u), 'new_pairing_code');
  return rpc(db, 'anon', 'link_computer', linkArgs(code, secret, key, hostname));
}
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;

test('a signed-in user gets a pairing code; anon does not', async () => {
  const db = await freshDb(); const u = await user(db, 'a@x.test');
  const r = await rpc(db, me(u), 'new_pairing_code');
  assert.match(r.code, CODE);
  await assert.rejects(rpc(db, 'anon', 'new_pairing_code'), /permission denied/);
  // The service keeps only a hash of the code, as typed without dashes.
  assert.deepEqual(await rows(db, 'select hash from pairing_codes'),
    [{ hash: sha(r.code.replaceAll('-', '')) }]);
});

test('whose code: the owner email for a live code, bad_code otherwise', async () => {
  const db = await freshDb(); const u = await user(db, 'a@x.test');
  const { code } = await rpc(db, me(u), 'new_pairing_code');
  const typed = [code, code.toLowerCase(), code.replaceAll('-', ''),
    code.replaceAll('-', ' ').toLowerCase()];
  for (const t of typed) {
    assert.deepEqual(await rpc(db, 'anon', 'pairing_code_owner', { code: t }), { email: 'a@x.test' }, t);
  }
  assert.deepEqual(await rpc(db, 'anon', 'pairing_code_owner', { code: 'ABCD-EFGH-JKMN' }), { error: 'bad_code' });
  assert.deepEqual(await rpc(db, 'anon', 'pairing_code_owner', { code: '' }), { error: 'bad_code' });
  await db.query("update pairing_codes set expires_at = expires_at - interval '11 minutes'");
  assert.deepEqual(await rpc(db, 'anon', 'pairing_code_owner', { code }), { error: 'bad_code' });
});

test('link uses the code once and returns a 10-character address', async () => {
  const db = await freshDb(); const u = await user(db, 'a@x.test');
  const { code } = await rpc(db, me(u), 'new_pairing_code');
  const r = await rpc(db, 'anon', 'link_computer', linkArgs(code.toLowerCase(), S1, K1));
  assert.match(r.address, /^[a-z0-9]{10}$/);
  assert.deepEqual(await rows(db, 'select id, owner, name, address, secret_hash, tunnel_key from computers'),
    [{ id: r.id, owner: u, name: 'cdash-asus', address: r.address, secret_hash: H1, tunnel_key: K1 }]);
  assert.deepEqual(await rows(db, 'select 1 from pairing_codes'), []);
  assert.deepEqual(await rpc(db, 'anon', 'link_computer', linkArgs(code, S2, K2, 'x')), { error: 'bad_code' });
  assert.deepEqual(await rpc(db, 'anon', 'pairing_code_owner', { code }), { error: 'bad_code' });
  // A code that was never issued, or has run out, links nothing.
  const { code: late } = await rpc(db, me(u), 'new_pairing_code');
  await db.query("update pairing_codes set expires_at = expires_at - interval '11 minutes'");
  assert.deepEqual(await rpc(db, 'anon', 'link_computer', linkArgs(late, S2, K2)), { error: 'bad_code' });
  assert.deepEqual(await rpc(db, 'anon', 'link_computer', linkArgs('ABCD-EFGH-JKMN', S2, K2)), { error: 'bad_code' });
  assert.equal((await rows(db, 'select 1 from computers')).length, 1);
});

test('a refused link keeps its code; a key or secret already linked is key_taken', async () => {
  const db = await freshDb(); const u = await user(db, 'a@x.test');
  await pair(db, u, S1, K1);
  const { code } = await rpc(db, me(u), 'new_pairing_code');
  assert.deepEqual(await rpc(db, 'anon', 'link_computer', linkArgs(code, S2, K1)), { error: 'key_taken' });
  assert.deepEqual(await rpc(db, 'anon', 'link_computer', linkArgs(code, S1, K2)), { error: 'key_taken' });
  assert.deepEqual(await rpc(db, 'anon', 'link_computer', linkArgs(code, S2, K2, '\u0007')), { error: 'bad_name' });
  // A hash that is not lowercase hex SHA-256, or a key too long to be one, is
  // an error and rolls the whole call back, so the code is not used up.
  await assert.rejects(rpc(db, 'anon', 'link_computer', { ...linkArgs(code, S2, K2), secret_hash: S2 }), /check constraint/);
  await assert.rejects(rpc(db, 'anon', 'link_computer', linkArgs(code, S2, 'k'.repeat(129))), /check constraint/);
  const ok = await rpc(db, 'anon', 'link_computer', linkArgs(code, S2, K2));
  assert.match(ok.address, /^[a-z0-9]{10}$/);
});

test('caps: 5 unused codes, 20 computers', async () => {
  const db = await freshDb(); const u = await user(db, 'a@x.test'); const w = await user(db, 'w@x.test');
  for (let i = 0; i < 5; i++) assert.match((await rpc(db, me(u), 'new_pairing_code')).code, CODE);
  assert.deepEqual(await rpc(db, me(u), 'new_pairing_code'), { error: 'cap_codes' });
  // Another account has its own five.
  assert.match((await rpc(db, me(w), 'new_pairing_code')).code, CODE);
  // An expired code does not count, and its row is cleared.
  await db.query("update pairing_codes set expires_at = expires_at - interval '11 minutes' where hash = (select hash from pairing_codes where account = $1 limit 1)", [u]);
  assert.match((await rpc(db, me(u), 'new_pairing_code')).code, CODE);
  assert.equal((await rows(db, 'select 1 from pairing_codes where account = $1', [u])).length, 5);
  assert.deepEqual(await rpc(db, me(u), 'new_pairing_code'), { error: 'cap_codes' });

  const v = await user(db, 'v@x.test');
  const ids = [];
  for (let i = 0; i < 19; i++) ids.push((await pair(db, v, `s${i}`, `k${i}`)).id);
  const { code: spare } = await rpc(db, me(v), 'new_pairing_code'); // made at 19 computers
  ids.push((await pair(db, v, 's19', 'k19')).id);
  assert.deepEqual(await rpc(db, me(v), 'new_pairing_code'), { error: 'cap_computers' });
  assert.deepEqual(await rpc(db, 'anon', 'link_computer', linkArgs(spare, 's20', 'k20')), { error: 'cap_computers' });
  assert.equal((await rows(db, 'select 1 from computers where owner = $1', [v])).length, 20);
  // Deleting a computer frees its place, and the refused spare code still works.
  await as(db, me(v), 'delete from computers where id = $1', [ids[0]]);
  assert.match((await rpc(db, me(v), 'new_pairing_code')).code, CODE);
  assert.match((await rpc(db, 'anon', 'link_computer', linkArgs(spare, 's20', 'k20'))).address, /^[a-z0-9]{10}$/);
});

test('check in: linked answer, last_seen stamped; unknown secret -> linked false', async () => {
  const db = await freshDb(); const u = await user(db, 'a@x.test');
  await pair(db, u, S1, K1, 'cdash-asus');
  assert.equal((await rows(db, 'select last_seen from computers'))[0].last_seen, null);
  const r = await rpc(db, 'anon', 'check_in', { secret: S1, signins: ['s1', 's2'] });
  assert.deepEqual(r, { linked: true, name: 'cdash-asus', sessions_valid_from: 0, ended: [] });
  assert.deepEqual(await rpc(db, me(u), 'check_in', { secret: S1, signins: [] }), r);
  const seen = async () => (await rows(db, 'select extract(epoch from now() - last_seen) as age from computers'))[0].age;
  assert.ok(await seen() < 5);
  // Each check-in stamps again.
  await db.query("update computers set last_seen = now() - interval '1 hour'");
  await rpc(db, 'anon', 'check_in', { secret: S1, signins: [] });
  assert.ok(await seen() < 5);
  // Only the exact secret counts; its hash or another text is nobody.
  for (const s of [S2, H1, '', S1.toUpperCase()]) {
    assert.deepEqual(await rpc(db, 'anon', 'check_in', { secret: s, signins: [] }), { linked: false }, s);
  }
});

test('deleting the account unlinks its computers', async () => {
  const db = await freshDb(); const u = await user(db, 'a@x.test');
  await pair(db, u, S1, K1);
  await rpc(db, me(u), 'new_pairing_code');
  await db.query('delete from auth.users where id = $1', [u]);
  assert.deepEqual(await rpc(db, 'anon', 'check_in', { secret: S1, signins: [] }), { linked: false });
  for (const t of ['computers', 'pairing_codes', 'accounts']) assert.deepEqual(await rows(db, `select 1 from ${t}`), [], t);
});

test('unlink deletes only the caller computer', async () => {
  const db = await freshDb(); const u = await user(db, 'a@x.test'); const v = await user(db, 'b@x.test');
  await pair(db, u, S1, K1); const other = await pair(db, v, S2, K2);
  assert.deepEqual(await rpc(db, 'anon', 'unlink_computer', { secret: S1 }), { ok: true });
  assert.deepEqual(await rpc(db, 'anon', 'unlink_computer', { secret: S1 }), { linked: false });
  assert.deepEqual(await rpc(db, 'anon', 'unlink_computer', { secret: 'nobody' }), { linked: false });
  assert.deepEqual(await rows(db, 'select id from computers'), [{ id: other.id }]);
  assert.equal((await rpc(db, 'anon', 'check_in', { secret: S2, signins: [] })).linked, true);
  assert.deepEqual(await rpc(db, 'anon', 'check_in', { secret: S1, signins: [] }), { linked: false });
});

test('address_for_key maps a key to its label and nothing else', async () => {
  const db = await freshDb(); const u = await user(db, 'a@x.test');
  const a = await pair(db, u, S1, K1);
  assert.deepEqual(await rpc(db, 'anon', 'address_for_key', { tunnel_key: K1 }), { address: a.address });
  assert.deepEqual(await rpc(db, me(u), 'address_for_key', { tunnel_key: K1 }), { address: a.address });
  for (const k of [K2, '', K1.toUpperCase(), H1]) {
    assert.deepEqual(await rpc(db, 'anon', 'address_for_key', { tunnel_key: k }), { address: null }, k);
  }
});

test('an owner reads, renames and deletes own computers only and never sees secret_hash', async () => {
  const db = await freshDb(); const u = await user(db, 'a@x.test'); const v = await user(db, 'b@x.test');
  const mine = await pair(db, u, S1, K1, 'mine'); const theirs = await pair(db, v, S2, K2, 'theirs');
  for (const col of ['secret_hash', 'tunnel_key', 'owner', '*']) {
    await assert.rejects(as(db, me(u), `select ${col} from computers`), /permission denied/, col);
  }
  const seen = await as(db, me(u), 'select id, name, address, created_at, last_seen from computers');
  assert.deepEqual(seen.rows.map((r) => r.id), [mine.id]);

  const rename = (id, name) => as(db, me(u), 'update computers set name = $1 where id = $2', [name, id]);
  assert.equal((await rename(mine.id, 'renamed')).affectedRows, 1);
  assert.equal((await rename(theirs.id, 'hijacked')).affectedRows, 0);
  for (const set of ["address = 'abcdefghij'", `owner = '${v}'`, "secret_hash = 'x'", "tunnel_key = 'x'"]) {
    await assert.rejects(as(db, me(u), `update computers set ${set} where id = $1`, [mine.id]), /permission denied/, set);
  }
  await assert.rejects(as(db, me(u), "insert into computers (owner, name, address, secret_hash, tunnel_key) values ($1, 'n', 'abcdefghij', 'h', 'k')", [u]), /permission denied/);

  assert.equal((await as(db, me(u), 'delete from computers where id = $1', [theirs.id])).affectedRows, 0);
  assert.equal((await as(db, me(u), 'delete from computers where id = $1', [mine.id])).affectedRows, 1);
  assert.deepEqual(await rows(db, 'select id, name from computers'), [{ id: theirs.id, name: 'theirs' }]);
});

test('a_name_is_trimmed_capped_and_free_of_control_characters', async () => {
  const db = await freshDb(); const u = await user(db, 'a@x.test');
  const { code } = await rpc(db, me(u), 'new_pairing_code');
  // Refused names leave the code usable, so one code serves the whole loop.
  for (const bad of [' a\nb ', 'a\u007fb', 'a\u0085b', '\u0007', '   ', '', 'tab\there']) {
    assert.deepEqual(await rpc(db, 'anon', 'link_computer', linkArgs(code, S1, K1, bad)), { error: 'bad_name' }, JSON.stringify(bad));
  }
  await rpc(db, 'anon', 'link_computer', linkArgs(code, S1, K1, `  ${'x'.repeat(65)}  `));
  const name = async () => (await rows(db, 'select name from computers'))[0].name;
  assert.equal(await name(), 'x'.repeat(64));
  assert.equal((await pair(db, u, S2, K2, '  padded  ')).error, undefined);
  assert.deepEqual((await rows(db, "select name from computers where secret_hash = $1", [H2])), [{ name: 'padded' }]);

  // The owner's rename follows the same rules.
  const rename = (name) => as(db, me(u), 'update computers set name = $1', [name]);
  for (const bad of ['\u0007', 'a\nb', '   ', '']) {
    await assert.rejects(rename(bad), /bad_name/, JSON.stringify(bad));
  }
  await rename(`  ${'y'.repeat(70)} `);
  assert.deepEqual(await rows(db, 'select distinct name from computers'), [{ name: 'y'.repeat(64) }]);
  await rename('  kitchen PC ');
  assert.deepEqual(await rows(db, 'select distinct name from computers'), [{ name: 'kitchen PC' }]);
});

test('nothing_internal_is_reachable_with_the_public_key', async () => {
  const db = await freshDb();
  // Tables: row level security on, and no privilege for anyone but the one
  // delete and the column grants an owner has on its own computers.
  const tables = await rows(db, `select oid, relname, relrowsecurity from pg_class
    where relnamespace = 'public'::regnamespace and relkind in ('r', 'p', 'v', 'm', 'f') order by relname`);
  assert.deepEqual(tables.map((t) => t.relname), ['accounts', 'computers', 'pairing_codes']);
  for (const t of tables) assert.ok(t.relrowsecurity, `${t.relname}: row level security`);

  const granted = [];
  for (const role of ['anon', 'authenticated']) {
    for (const t of tables) {
      const tablePrivs = await rows(db, `select p from unnest(array['select', 'insert', 'update', 'delete',
        'truncate', 'references', 'trigger']) p where has_table_privilege($1, $2::oid, p)`, [role, t.oid]);
      for (const { p } of tablePrivs) granted.push(`${role} ${t.relname} ${p}`);
      const columns = await rows(db, `select a.attname, p from pg_attribute a,
        unnest(array['select', 'insert', 'update', 'references']) p
        where a.attrelid = $1::oid and a.attnum > 0 and not a.attisdropped
          and has_column_privilege($2, $1::oid, a.attname, p) order by a.attnum`, [t.oid, role]);
      for (const { attname, p } of columns) granted.push(`${role} ${t.relname}.${attname} ${p}`);
    }
  }
  assert.deepEqual(granted.sort(), [
    'authenticated computers delete',
    'authenticated computers.address select',
    'authenticated computers.created_at select',
    'authenticated computers.id select',
    'authenticated computers.last_seen select',
    'authenticated computers.name select',
    'authenticated computers.name update',
  ]);
  // And the statements really are refused.
  for (const who of ['anon', me('00000000-0000-0000-0000-000000000000')]) {
    for (const t of tables.filter((t) => who === 'anon' || t.relname !== 'computers')) {
      const col = (await rows(db, 'select attname from pg_attribute where attrelid = $1::oid and attnum = 1', [t.oid]))[0].attname;
      for (const sql of [`select count(*) from public.${t.relname}`, `insert into public.${t.relname} default values`,
        `update public.${t.relname} set ${col} = ${col}`, `delete from public.${t.relname}`]) {
        await assert.rejects(as(db, who, sql), /permission denied/, `${who === 'anon' ? 'anon' : 'authenticated'}: ${sql}`);
      }
    }
  }

  // Functions: callable only as intended; helpers by nobody.
  const anon = ['address_for_key', 'check_in', 'link_computer', 'pairing_code_owner', 'unlink_computer'];
  const fns = await rows(db, `select oid, proname, prosecdef, proconfig from pg_proc
    where pronamespace = 'public'::regnamespace order by proname`);
  const callable = { anon: [], authenticated: [] };
  for (const f of fns) {
    const r = (await rows(db, `select has_function_privilege('anon', $1::oid, 'execute') as a,
      has_function_privilege('authenticated', $1::oid, 'execute') as b`, [f.oid]))[0];
    if (r.a) callable.anon.push(f.proname);
    if (r.b) callable.authenticated.push(f.proname);
    assert.deepEqual(f.proconfig, ['search_path=public, extensions, pg_temp'], `${f.proname}: search_path`);
    if (r.a || r.b) assert.ok(f.prosecdef, `${f.proname}: security definer`);
  }
  assert.deepEqual(callable.anon, anon);
  assert.deepEqual(callable.authenticated, [...anon, 'new_pairing_code'].sort());
});
