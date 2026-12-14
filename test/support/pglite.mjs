// A PGlite database with the Supabase stub and the account-service migrations
// applied, and helpers to call it as a signed-in user or as the public key.
import { readdirSync, readFileSync } from 'node:fs';
import { after } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
// Every PGlite holds a few hundred MB. A file's tests run one after another,
// so a new database means the last test is over: close that one, and the last
// when the file is done. (The hook is added on first use, not on import:
// `node --test` also runs this file itself, and a hook with no test hangs it
// under --test-force-exit.)
let current;
async function closeCurrent() { const db = current; current = undefined; await db?.close(); }

export async function freshDb() {
  if (current) await closeCurrent(); else after(closeCurrent);
  const db = current = new PGlite({ extensions: { pgcrypto } });
  await db.exec(read('./supabase-stub.sql'));
  const dir = '../../supabase/migrations/';
  for (const f of readdirSync(new URL(dir, import.meta.url)).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(read(dir + f));
  }
  return db;
}

export async function user(db, email) {
  const r = await db.query(
    'insert into auth.users (id, email) values (gen_random_uuid(), $1) returning id', [email]);
  return r.rows[0].id;
}

// The claims of an account token: `sub`, plus the `session_id` and `iat` the
// sign-in functions read.
export const me = (uid, session_id = 's1', iat = Math.floor(Date.now() / 1000)) =>
  ({ sub: uid, role: 'authenticated', session_id, iat });

// Run one statement the way PostgREST does: claims in a setting, then the role.
// `who` is 'anon' (the public key alone) or a claims object from me().
export async function as(db, who, sql, params = []) {
  const anon = who === 'anon';
  await db.query("select set_config('request.jwt.claims', $1, false)",
    [JSON.stringify(anon ? { role: 'anon' } : who)]);
  await db.exec(`set role ${anon ? 'anon' : 'authenticated'}`);
  try {
    return await db.query(sql, params);
  } finally {
    await db.exec('reset role');
  }
}

// POST /rest/v1/rpc/<fn> with named arguments; returns the jsonb answer.
export async function rpc(db, who, fn, args = {}) {
  const keys = Object.keys(args);
  const named = keys.map((k, i) => `${k} => $${i + 1}`).join(', ');
  const r = await as(db, who, `select public.${fn}(${named}) as r`, keys.map((k) => args[k]));
  return r.rows[0].r;
}
