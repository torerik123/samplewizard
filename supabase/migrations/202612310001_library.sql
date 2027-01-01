-- Additive. Existing rows and existing emails.user_id mappings are preserved.
begin;
create schema if not exists library_private;
revoke all on schema library_private from public, anon, authenticated;

-- PostgREST validates the bearer token. Return only the caller's own claim.
create function public.library_identity() returns text language sql stable
  security invoker set search_path = '' as $$
    select nullif(auth.jwt() ->> 'email', '')
$$;
revoke execute on function public.library_identity() from public;
grant execute on function public.library_identity() to anon, authenticated;

create table library_private.request_windows (
  owner_id text primary key,
  window_start timestamptz not null default now(),
  requests integer not null default 1
);

alter table public.files
  add column r2_state text check (r2_state in ('pending','ready','deleting','deleted','stale')),
  add column r2_bytes bigint,
  add column r2_format text check (r2_format in ('wav','webm')),
  add column r2_request uuid,
  add column r2_source text,
  add column r2_digest text,
  add column r2_expires timestamptz,
  add constraint r2_required check (r2_state is null or
    (r2_bytes is not null and r2_bytes >= 44 and r2_format is not null and file_url like 'r2://%'));
create unique index library_active_name on public.files(uploaded_by,filename)
  where r2_state in ('pending','ready','deleting');
create unique index library_request on public.files(uploaded_by,r2_request) where r2_request is not null;
create unique index library_source on public.files(r2_source) where r2_source is not null;
create unique index library_object on public.files(file_url) where r2_state is not null;
create index library_page on public.files(uploaded_by,created_at desc,file_id desc) where r2_state='ready';

-- Protect R2 metadata even when legacy policies permit writes to the files table.
alter table public.files enable row level security;
-- TRUNCATE operates on the whole table and is outside row-level policies.
revoke truncate on public.files from public, anon, authenticated;
create policy library_backend_only on public.files as restrictive for all
  to anon,authenticated using (r2_state is null) with check (r2_state is null);
commit;
