-- Only for a rollback before the first R2 mutation. Leave all prior policies in place.
begin;
drop policy if exists sw_retire_read on storage.objects;
drop policy sw_pause_insert on storage.objects;
drop policy sw_pause_update on storage.objects;
drop policy sw_pause_delete on storage.objects;
commit;
