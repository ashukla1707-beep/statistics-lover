-- Cover all foreign keys on shared extraction job and keep queue lookups indexed.
create index if not exists question_extraction_jobs_subject_idx
  on public.question_extraction_jobs(subject_id);
create index if not exists question_extraction_jobs_module_idx
  on public.question_extraction_jobs(module_id)
  where module_id is not null;
create index if not exists question_extraction_jobs_lecture_idx
  on public.question_extraction_jobs(lecture_id)
  where lecture_id is not null;
