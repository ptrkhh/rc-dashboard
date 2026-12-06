-- The parts of a Supabase project the account service relies on, so its
-- migration runs unchanged on PGlite: the two API roles, the auth schema, and
-- the default privileges that hand every new table and function in `public`
-- to them. The migration has to take those back.
create role anon nologin;
create role authenticated nologin;

create schema auth;
create schema extensions;
create extension pgcrypto with schema extensions;

create table auth.users (id uuid primary key, email text);
-- One row per sign-in; a refreshed token keeps its sign-in's id.
create table auth.sessions (id uuid primary key, user_id uuid not null references auth.users on delete cascade);

create function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
$$;
create function auth.uid() returns uuid language sql stable as $$
  select nullif(auth.jwt() ->> 'sub', '')::uuid
$$;

grant usage on schema auth to anon, authenticated;
grant usage on schema public to anon, authenticated;
-- One statement per kind of object: ALTER DEFAULT PRIVILEGES takes only one.
alter default privileges in schema public grant all on tables to anon, authenticated;
alter default privileges in schema public grant all on functions to anon, authenticated;
alter default privileges in schema public grant all on sequences to anon, authenticated;
