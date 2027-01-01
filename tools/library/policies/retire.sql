-- After all legacy clients have upgraded. Existing signed read URLs must still expire.
create policy sw_retire_read on storage.objects as restrictive for select
  to anon, authenticated using (bucket_id <> 'uploaded_files');
