-- Apply once alongside backend.sql. Authorize a time-limited login only for an approved import.
create role library_import nologin noinherit nocreatedb nocreaterole nobypassrls;
grant usage on schema public to library_import;
grant select, insert (uploaded_by, filename, file_url, created_at, r2_format, r2_bytes, r2_source, r2_digest, r2_state),
  update (r2_state) on public.files to library_import;
do $$
declare seq regclass := pg_get_serial_sequence('public.files', 'file_id');
begin
  if seq is null then raise exception 'Review the file ID default'; end if;
  execute format('grant usage on sequence %s to library_import', seq);
end $$;
create policy library_import_rows on public.files to library_import
  using (r2_source is not null) with check (r2_source is not null);
create policy library_import_scope on public.files as restrictive to library_import
  using (r2_source is not null)
  with check (r2_source is not null and r2_digest is not null and r2_state in ('ready','stale'));
create policy library_import_new on public.files as restrictive for insert to library_import
  with check (r2_state='ready');
create policy library_import_retire on public.files as restrictive for update to library_import
  using (r2_state='ready') with check (r2_state='stale');
