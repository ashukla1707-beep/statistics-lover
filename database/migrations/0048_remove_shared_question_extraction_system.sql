-- Remove the shared-computer extraction system.
-- Verified before applying: no jobs, registered workers, or uploaded files exist.
-- Supabase protects storage.buckets/storage.objects from direct SQL deletes.
-- Its bucket stays empty and private until it is removed through the Storage API.

drop function if exists public.claim_question_extraction_job(text);

drop policy if exists question_import_upload_staff on storage.objects;
drop policy if exists question_import_read_own on storage.objects;
drop policy if exists question_import_delete_own on storage.objects;

drop table if exists public.question_extraction_jobs;
drop table if exists public.question_extraction_workers;
