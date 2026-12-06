-- Account service for remote access: which computers belong to which account,
-- and the functions an agent, the relay and a signed-in owner call.
--
-- Supabase hands every new table and function in `public` to `anon` (the
-- public key, which is no secret) and `authenticated`. So each table below
-- takes that back right after it is made, and each function does the same and
-- then grants itself to exactly who may call it. Secrets and codes are stored
-- and compared as lowercase hex SHA-256 only.

-- ---------------------------------------------------------------- tables

-- One row per account that has asked for a code or linked a computer. Its
-- `for update` lock is what makes a cap check and the insert it guards one
-- step, so two links for one account run one after the other.
create table public.accounts (
  id uuid primary key references auth.users on delete cascade,
  sessions_valid_from timestamptz not null default 'epoch'
);
alter table public.accounts enable row level security;
revoke all on public.accounts from anon, authenticated;

-- A deleted account takes its computers with it, so they read "not linked" at
-- their next check-in instead of staying linked to nobody.
create table public.computers (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null references auth.users on delete cascade,
  name text not null,
  address text not null unique,
  secret_hash text not null unique check (secret_hash ~ '^[0-9a-f]{64}$'),
  tunnel_key text not null unique check (char_length(tunnel_key) between 1 and 128),
  created_at timestamptz not null default now(),
  last_seen timestamptz
);
alter table public.computers enable row level security;
revoke all on public.computers from anon, authenticated;
-- An owner sees and renames their own computers and removes them; the secret,
-- the key and the owner column stay out of reach.
grant select (id, name, address, created_at, last_seen) on public.computers to authenticated;
grant update (name) on public.computers to authenticated;
grant delete on public.computers to authenticated;
create policy computers_select on public.computers for select to authenticated
  using (owner = (select auth.uid()));
create policy computers_update on public.computers for update to authenticated
  using (owner = (select auth.uid())) with check (owner = (select auth.uid()));
create policy computers_delete on public.computers for delete to authenticated
  using (owner = (select auth.uid()));

create table public.pairing_codes (
  hash text primary key,
  account uuid not null references auth.users on delete cascade,
  expires_at timestamptz not null
);
alter table public.pairing_codes enable row level security;
revoke all on public.pairing_codes from anon, authenticated;

-- --------------------------------------------------------------- helpers
-- Called only by the functions below, which run as the table owner. Nobody
-- else may call them.

create function public._sha256(t text) returns text
language sql immutable set search_path = public, extensions, pg_temp as $$
  select encode(extensions.digest(t, 'sha256'), 'hex')
$$;
revoke execute on function public._sha256(text) from public, anon, authenticated;

-- A pairing code as typed: any case, with or without dashes or spaces.
create function public._pairing_hash(code text) returns text
language sql immutable set search_path = public, extensions, pg_temp as $$
  select public._sha256(replace(replace(upper(code), '-', ''), ' ', ''))
$$;
revoke execute on function public._pairing_hash(text) from public, anon, authenticated;

-- `n` random characters of `alphabet`. Bytes at or above `cut` are thrown away,
-- or the first letters of the alphabet would come up more often.
create function public._random_string(alphabet text, n int) returns text
language plpgsql volatile set search_path = public, extensions, pg_temp as $$
declare
  len int := length(alphabet);
  cut int := 256 - 256 % len;
  b int;
  s text := '';
begin
  while length(s) < n loop
    b := get_byte(extensions.gen_random_bytes(1), 0);
    if b < cut then s := s || substr(alphabet, b % len + 1, 1); end if;
  end loop;
  return s;
end $$;
revoke execute on function public._random_string(text, int) from public, anon, authenticated;

-- Take the account's row (made on demand) and hold it to the end of the call.
create function public._lock_account(acct uuid) returns void
language plpgsql set search_path = public, extensions, pg_temp as $$
begin
  insert into public.accounts (id) values (acct) on conflict (id) do nothing;
  perform 1 from public.accounts a where a.id = acct for update;
end $$;
revoke execute on function public._lock_account(uuid) from public, anon, authenticated;

-- A name as stored: trimmed and cut at 64 characters; null when it is empty or
-- has a control character (C0, DEL or C1). The name is shown on a page.
create function public._clean_name(raw text) returns text
language sql immutable set search_path = public, extensions, pg_temp as $$
  select case when t = '' or t ~ '[\u0001-\u001f\u007f-\u009f]' then null
              else btrim(left(t, 64)) end
  from (select btrim(raw) as t) s
$$;
revoke execute on function public._clean_name(text) from public, anon, authenticated;

-- The same rules for an owner's rename. A trigger, because a check constraint
-- would need the owner to be allowed to call `_clean_name`.
create function public._computers_name() returns trigger
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
begin
  new.name := public._clean_name(new.name);
  if new.name is null then raise exception 'bad_name' using errcode = '23514'; end if;
  return new;
end $$;
revoke execute on function public._computers_name() from public, anon, authenticated;
create trigger computers_name before insert or update of name on public.computers
  for each row execute function public._computers_name();

-- ------------------------------------------------------------- functions

-- Signed-in user: a code to type into the agent. 12 characters, valid 10
-- minutes, one use.
create function public.new_pairing_code() returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  acct uuid := auth.uid();
  raw text;
begin
  perform public._lock_account(acct);
  delete from public.pairing_codes where account = acct and expires_at <= now();
  if (select count(*) from public.computers where owner = acct) >= 20 then
    return jsonb_build_object('error', 'cap_computers');
  end if;
  if (select count(*) from public.pairing_codes where account = acct) >= 5 then
    return jsonb_build_object('error', 'cap_codes');
  end if;
  raw := public._random_string('ABCDEFGHJKMNPQRSTUVWXYZ23456789', 12);
  insert into public.pairing_codes (hash, account, expires_at)
    values (public._sha256(raw), acct, now() + interval '10 minutes');
  return jsonb_build_object('code', substr(raw, 1, 4) || '-' || substr(raw, 5, 4) || '-' || substr(raw, 9, 4));
end $$;
revoke execute on function public.new_pairing_code() from public, anon, authenticated;
grant execute on function public.new_pairing_code() to authenticated;

-- Agent: whose account does this code belong to? It shows the email so the
-- user can refuse a code that came from somewhere else.
create function public.pairing_code_owner(code text) returns jsonb
language sql security definer set search_path = public, extensions, pg_temp as $$
  select coalesce(
    (select jsonb_build_object('email', u.email)
       from public.pairing_codes p join auth.users u on u.id = p.account
      where p.hash = public._pairing_hash(code) and p.expires_at > now()),
    jsonb_build_object('error', 'bad_code'))
$$;
revoke execute on function public.pairing_code_owner(text) from public, anon, authenticated;
grant execute on function public.pairing_code_owner(text) to anon, authenticated;

-- Agent: use the code up and add the computer. A refusal other than bad_code
-- leaves the code usable, so the user can fix the cause and try again.
create function public.link_computer(code text, secret_hash text, tunnel_key text, hostname text)
returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  h text := public._pairing_hash(code);
  nm text := public._clean_name(hostname);
  acct uuid;
  addr text;
  cid uuid;
begin
  select p.account into acct from public.pairing_codes p where p.hash = h and p.expires_at > now();
  if acct is null then return jsonb_build_object('error', 'bad_code'); end if;
  perform public._lock_account(acct);
  -- A link that held the lock before us may have used this code.
  perform 1 from public.pairing_codes p where p.hash = h and p.expires_at > now();
  if not found then return jsonb_build_object('error', 'bad_code'); end if;
  if (select count(*) from public.computers c where c.owner = acct) >= 20 then
    return jsonb_build_object('error', 'cap_computers');
  end if;
  if nm is null then return jsonb_build_object('error', 'bad_name'); end if;
  if exists (select 1 from public.computers c
              where c.tunnel_key = link_computer.tunnel_key
                 or c.secret_hash = link_computer.secret_hash) then
    return jsonb_build_object('error', 'key_taken');
  end if;
  loop
    addr := public._random_string('abcdefghijklmnopqrstuvwxyz0123456789', 10);
    exit when not exists (select 1 from public.computers c where c.address = addr);
  end loop;
  delete from public.pairing_codes p where p.hash = h;
  insert into public.computers (owner, name, address, secret_hash, tunnel_key)
    values (acct, nm, addr, link_computer.secret_hash, link_computer.tunnel_key)
    returning id into cid;
  return jsonb_build_object('id', cid, 'address', addr);
end $$;
revoke execute on function public.link_computer(text, text, text, text) from public, anon, authenticated;
grant execute on function public.link_computer(text, text, text, text) to anon, authenticated;

-- Agent: still linked? Stamps last_seen. `signins` are the sign-ins behind the
-- agent's sessions; `ended` stays empty until sign-outs are recorded.
-- `sessions_valid_from` is whole unix seconds.
create function public.check_in(secret text, signins text[]) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  c record;
begin
  update public.computers set last_seen = now()
   where secret_hash = public._sha256(secret)
   returning owner, name into c;
  if not found then return jsonb_build_object('linked', false); end if;
  return jsonb_build_object(
    'linked', true,
    'name', c.name,
    'sessions_valid_from', coalesce((select floor(extract(epoch from a.sessions_valid_from))
                                       from public.accounts a where a.id = c.owner), 0)::bigint,
    'ended', '[]'::jsonb);
end $$;
revoke execute on function public.check_in(text, text[]) from public, anon, authenticated;
grant execute on function public.check_in(text, text[]) to anon, authenticated;

-- Agent: remove this computer from its account.
create function public.unlink_computer(secret text) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
begin
  delete from public.computers where secret_hash = public._sha256(secret);
  if found then return jsonb_build_object('ok', true); end if;
  return jsonb_build_object('linked', false);
end $$;
revoke execute on function public.unlink_computer(text) from public, anon, authenticated;
grant execute on function public.unlink_computer(text) to anon, authenticated;

-- Relay: the address for a tunnel key it has verified. Addresses are public.
create function public.address_for_key(tunnel_key text) returns jsonb
language sql security definer set search_path = public, extensions, pg_temp as $$
  select jsonb_build_object('address',
    (select c.address from public.computers c where c.tunnel_key = address_for_key.tunnel_key))
$$;
revoke execute on function public.address_for_key(text) from public, anon, authenticated;
grant execute on function public.address_for_key(text) to anon, authenticated;
