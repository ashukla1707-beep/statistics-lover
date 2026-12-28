-- Rollback-only database reconciliation acceptance. Does not invoke the webhook or Razorpay API.
begin;
select set_config('refund_test.student',(
 select p.id::text from public.profiles p
 where p.account_status='active'::public.account_status
 and exists(select 1 from public.user_roles ur where ur.user_id=p.id and ur.role='student'::public.app_role)
 and not exists(select 1 from public.user_roles ur where ur.user_id=p.id and ur.role<>'student'::public.app_role)
 order by p.created_at limit 1
),true);
do $student_guard$
begin
 if nullif(current_setting('refund_test.student',true),'') is null then
   raise exception 'Acceptance test requires a seeded active student profile with the student role';
 end if;
end $student_guard$;
with c as (
 insert into public.courses(slug,title,status,published_at)
 values('refund-test-'||substr(gen_random_uuid()::text,1,8),'Refund Acceptance Course','published',now()) returning id
), b as (
 insert into public.batches(course_id,slug,title,status)
 select id,'refund-test-batch','Refund Acceptance Batch','active' from c returning id
), o as (
 insert into public.batch_offers(batch_id,currency,list_price_minor,status)
 select id,'INR',10000,'active' from b returning id,batch_id
)
select set_config('refund_test.batch',(select batch_id::text from o),true);
select set_config('request.jwt.claims',json_build_object('sub',current_setting('refund_test.student'),'role','authenticated')::text,true);
set local role authenticated;
select set_config('refund_test.order',public.create_commerce_order(current_setting('refund_test.batch')::uuid,null,'razorpay')::text,true);
reset role;
select set_config('request.jwt.claims',json_build_object('role','service_role')::text,true);
set local role service_role;
select public.bind_commerce_provider_order(current_setting('refund_test.order')::uuid,'razorpay','order_refund_test');
select public.record_verified_commerce_payment(current_setting('refund_test.order')::uuid,'razorpay','payment:refund-test:captured','pay_refund_test',10000,'INR','{"test":true}'::jsonb);
-- Late failed-payment notifications are audit-only and must not downgrade capture.
insert into public.commerce_payments(order_id,provider,provider_event_id,provider_payment_reference,amount_minor,currency,status,payload)
values(current_setting('refund_test.order')::uuid,'razorpay','payment:refund-test:failed','pay_refund_test',10000,'INR','failed','{"test":"late failure"}'::jsonb)
on conflict(provider,provider_event_id) do nothing;
do $late_failure$
begin
 if (select status from public.commerce_orders where id=current_setting('refund_test.order')::uuid)<>'paid' then
  raise exception 'Late failed event downgraded a captured order';
 end if;
end $late_failure$;
do $refund_lifecycle$
declare result_id uuid;
begin
 result_id:=public.record_processed_commerce_refund(current_setting('refund_test.order')::uuid,'razorpay','refund:part-1:processed','rfnd_part_1','pay_refund_test',4000,'INR','{"test":true}'::jsonb);
 if (select status from public.commerce_orders where id=result_id)<>'paid' then raise exception 'Partial refund must preserve paid order'; end if;
 perform public.record_processed_commerce_refund(result_id,'razorpay','refund:part-1:processed','rfnd_part_1','pay_refund_test',4000,'INR','{"test":"replay"}'::jsonb);
 if (select count(*) from public.commerce_refunds where order_id=result_id)<>1 then raise exception 'Duplicate refund event was stored'; end if;
 begin
  perform public.record_processed_commerce_refund(result_id,'razorpay','refund:part-1:processed','rfnd_part_1','pay_refund_test',3999,'INR','{"test":"mismatched replay"}'::jsonb);
  raise exception 'Mismatched duplicate refund event was accepted';
 exception when others then
  if sqlerrm not like '%already used with different refund details%' then raise; end if;
 end;
 perform public.record_processed_commerce_refund(result_id,'razorpay','refund:part-2:processed','rfnd_part_2','pay_refund_test',6000,'INR','{"test":true}'::jsonb);
 if (select status from public.commerce_orders where id=result_id)<>'refunded' then raise exception 'Full refund did not update order'; end if;
 if not exists(select 1 from public.enrollments where student_id=current_setting('refund_test.student')::uuid and batch_id=current_setting('refund_test.batch')::uuid and status='cancelled' and source='payment:razorpay') then
  raise exception 'Full refund did not cancel payment-created active enrollment';
 end if;
end $refund_lifecycle$;
select 'PASS: database refund idempotency, partial/full refund and access reconciliation' as result;
reset role;
rollback;
