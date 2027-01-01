-- Apply once with the Library schema, before configuring the backend login.
-- The importer uses a separate connection. Runtime access never changes owner or object keys.
create role library_backend nologin noinherit nocreatedb nocreaterole nobypassrls;
grant usage on schema public, library_private to library_backend;
grant select (user_id, user_email) on public.emails to library_backend;
create policy library_owner_lookup on public.emails for select to library_backend using (true);
grant select, insert, update (requests, window_start) on library_private.request_windows to library_backend;
grant select, insert (uploaded_by, filename, file_url, r2_format, r2_bytes, r2_state, r2_request, r2_expires),
  update (r2_state) on public.files to library_backend;
do $$
declare seq regclass := pg_get_serial_sequence('public.files', 'file_id');
begin
  if seq is null then raise exception 'Review the file ID default'; end if;
  execute format('grant usage on sequence %s to library_backend', seq);
end $$;
create policy library_backend_rows on public.files to library_backend
  using (r2_state is not null) with check (r2_state is not null);
-- Enforce the boundary even with pre-existing permissive policies addressed to PUBLIC.
create policy library_backend_scope on public.files as restrictive to library_backend
  using (r2_state is not null) with check (r2_state is not null);
create policy library_backend_new on public.files as restrictive for insert to library_backend
  with check (r2_state = 'pending' and r2_request is not null and r2_source is null);
