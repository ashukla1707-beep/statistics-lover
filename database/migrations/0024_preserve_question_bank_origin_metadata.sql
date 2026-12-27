alter table public.assessment_questions
  add column if not exists origin_course_title text,
  add column if not exists origin_batch_title text,
  add column if not exists origin_subject_title text,
  add column if not exists origin_module_title text,
  add column if not exists origin_lecture_title text;

update public.assessment_questions q
set origin_course_title=coalesce(q.origin_course_title,c.title),
    origin_batch_title=coalesce(q.origin_batch_title,b.title),
    origin_subject_title=coalesce(q.origin_subject_title,s.title),
    origin_module_title=coalesce(q.origin_module_title,m.title),
    origin_lecture_title=coalesce(q.origin_lecture_title,l.title)
from public.subjects s join public.batches b on b.id=s.batch_id
join public.courses c on c.id=b.course_id
left join public.modules m on m.subject_id=s.id
left join public.lectures l on l.module_id=m.id
where q.subject_id=s.id and (q.module_id is null or q.module_id=m.id)
and (q.lecture_id is null or q.lecture_id=l.id);

create or replace function private.capture_assessment_question_origin()
returns trigger language plpgsql security definer set search_path=''
as $$
begin
 if new.subject_id is not null then
  select c.title,b.title,s.title,m.title,l.title
  into new.origin_course_title,new.origin_batch_title,new.origin_subject_title,new.origin_module_title,new.origin_lecture_title
  from public.subjects s join public.batches b on b.id=s.batch_id join public.courses c on c.id=b.course_id
  left join public.modules m on m.id=new.module_id and m.subject_id=s.id
  left join public.lectures l on l.id=new.lecture_id and l.module_id=m.id
  where s.id=new.subject_id;
 end if;
 return new;
end; $$;

create or replace function private.snapshot_question_origin_before_course_delete()
returns trigger language plpgsql security definer set search_path=''
as $$
begin
 update public.assessment_questions q set
 origin_course_title=coalesce(q.origin_course_title,old.title),
 origin_batch_title=coalesce(q.origin_batch_title,b.title),
 origin_subject_title=coalesce(q.origin_subject_title,s.title)
 from public.subjects s join public.batches b on b.id=s.batch_id
 where q.subject_id=s.id and b.course_id=old.id;
 return old;
end; $$;

create or replace function private.snapshot_question_origin_before_batch_delete()
returns trigger language plpgsql security definer set search_path=''
as $$
declare course_title text;
begin
 select c.title into course_title from public.courses c where c.id=old.course_id;
 update public.assessment_questions q set
 origin_course_title=coalesce(q.origin_course_title,course_title),
 origin_batch_title=coalesce(q.origin_batch_title,old.title),
 origin_subject_title=coalesce(q.origin_subject_title,s.title)
 from public.subjects s where q.subject_id=s.id and s.batch_id=old.id;
 return old;
end; $$;

create or replace function private.snapshot_question_origin_before_subject_delete()
returns trigger language plpgsql security definer set search_path=''
as $$
declare batch_title text; course_title text;
begin
 select b.title,c.title into batch_title,course_title from public.batches b
 join public.courses c on c.id=b.course_id where b.id=old.batch_id;
 update public.assessment_questions q set
 origin_course_title=coalesce(q.origin_course_title,course_title),
 origin_batch_title=coalesce(q.origin_batch_title,batch_title),
 origin_subject_title=coalesce(q.origin_subject_title,old.title)
 where q.subject_id=old.id;
 return old;
end; $$;

create or replace function private.snapshot_question_origin_before_module_delete()
returns trigger language plpgsql security definer set search_path=''
as $$
begin
 update public.assessment_questions q set origin_module_title=coalesce(q.origin_module_title,old.title)
 where q.module_id=old.id;
 return old;
end; $$;

create or replace function private.snapshot_question_origin_before_lecture_delete()
returns trigger language plpgsql security definer set search_path=''
as $$
begin
 update public.assessment_questions q set origin_lecture_title=coalesce(q.origin_lecture_title,old.title)
 where q.lecture_id=old.id;
 return old;
end; $$;

drop trigger if exists assessment_questions_capture_origin on public.assessment_questions;
create trigger assessment_questions_capture_origin before insert or update of subject_id,module_id,lecture_id
on public.assessment_questions for each row execute function private.capture_assessment_question_origin();
drop trigger if exists courses_snapshot_question_origin on public.courses;
create trigger courses_snapshot_question_origin before delete on public.courses
for each row execute function private.snapshot_question_origin_before_course_delete();
drop trigger if exists batches_snapshot_question_origin on public.batches;
create trigger batches_snapshot_question_origin before delete on public.batches
for each row execute function private.snapshot_question_origin_before_batch_delete();
drop trigger if exists subjects_snapshot_question_origin on public.subjects;
create trigger subjects_snapshot_question_origin before delete on public.subjects
for each row execute function private.snapshot_question_origin_before_subject_delete();
drop trigger if exists modules_snapshot_question_origin on public.modules;
create trigger modules_snapshot_question_origin before delete on public.modules
for each row execute function private.snapshot_question_origin_before_module_delete();
drop trigger if exists lectures_snapshot_question_origin on public.lectures;
create trigger lectures_snapshot_question_origin before delete on public.lectures
for each row execute function private.snapshot_question_origin_before_lecture_delete();