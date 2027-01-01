-- Apply only at the approved write freeze. Keep service-role verification available.
begin;
create policy sw_pause_insert on storage.objects as restrictive for insert
  to anon, authenticated with check (bucket_id <> 'uploaded_files');
create policy sw_pause_update on storage.objects as restrictive for update
  to anon, authenticated using (bucket_id <> 'uploaded_files') with check (bucket_id <> 'uploaded_files');
create policy sw_pause_delete on storage.objects as restrictive for delete
  to anon, authenticated using (bucket_id <> 'uploaded_files');
commit;
