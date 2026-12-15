-- 8 characters from 31 letters and digits are too many to guess with at most 5 live codes per account, so no guess limit is needed.
-- The odds that a guess hits some live code do grow with how many accounts hold live codes at the same time.
create or replace function public.new_pairing_code() returns jsonb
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
  raw := public._random_string('ABCDEFGHJKMNPQRSTUVWXYZ23456789', 8);
  insert into public.pairing_codes (hash, account, expires_at)
    values (public._sha256(raw), acct, now() + interval '10 minutes');
  return jsonb_build_object('code', substr(raw, 1, 4) || '-' || substr(raw, 5, 4));
end $$;
revoke execute on function public.new_pairing_code() from public, anon, authenticated;
grant execute on function public.new_pairing_code() to authenticated;
