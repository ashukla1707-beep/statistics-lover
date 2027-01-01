-- Commerce security acceptance. All writes are rolled back.
-- Exercises the actual role boundary and the new manual-verification RPC.

begin;

select set_config(
  'commerce_security.owner',
  (select user_id::text from public.user_roles where role='owner'::public.app_role order by created_at limit 1),
  true
);
select set_config(
  'commerce_security.admin',
  (select p.id::text
     from public.profiles p
     join public.user_roles r on r.user_id=p.id and r.role='student'::public.app_role
    where p.account_status='active'::public.account_status
      and p.id<>current_setting('commerce_security.owner')::uuid
      and not exists (
        select 1 from public.user_roles elevated
         where elevated.user_id=p.id
           and elevated.role in ('admin'::public.app_role,'owner'::public.app_role)
      )
    order by p.created_at
    limit 1),
  true
);

do $$
begin
  if nullif(current_setting('commerce_security.owner',true),'') is null then
    raise exception 'commerce security test requires an active Owner';
  end if;
  if nullif(current_setting('commerce_security.admin',true),'') is null then
    raise exception 'commerce security test requires an active student profile for the temporary Admin role';
  end if;
end $$;

-- Promote the disposable test identity to Admin for this transaction only.
insert into public.user_roles(user_id,role,assigned_by)
values (
  current_setting('commerce_security.admin')::uuid,
  'admin'::public.app_role,
  current_setting('commerce_security.owner')::uuid
)
on conflict do nothing;

with c as (
  insert into public.courses(slug,title,status,published_at)
  values (
    'commerce-security-'||substr(gen_random_uuid()::text,1,8),
    'Commerce Security Acceptance',
    'published',
    now()
  )
  returning id
), b1 as (
  insert into public.batches(course_id,slug,title,status)
  select id,'security-manual-'||substr(gen_random_uuid()::text,1,8),'Manual payment case','active' from c
  returning id
), b2 as (
  insert into public.batches(course_id,slug,title,status)
  select id,'security-gateway-'||substr(gen_random_uuid()::text,1,8),'Gateway payment case','active' from c
  returning id
), b3 as (
  insert into public.batches(course_id,slug,title,status)
  select id,'security-expired-'||substr(gen_random_uuid()::text,1,8),'Expired order case','active' from c
  returning id
), b4 as (
  insert into public.batches(course_id,slug,title,status)
  select id,'security-duplicate-'||substr(gen_random_uuid()::text,1,8),'Duplicate reference case','active' from c
  returning id
), b5 as (
  insert into public.batches(course_id,slug,title,status)
  select id,'security-policy-'||substr(gen_random_uuid()::text,1,8),'Owner policy case','active' from c
  returning id
), offers as (
  insert into public.batch_offers(batch_id,currency,list_price_minor,sale_price_minor,status)
  select id,'INR',50000,40000,'active'::public.commerce_offer_status from (
    select id from b1 union all select id from b2 union all select id from b3 union all select id from b4
  ) x
  returning batch_id
)
select
  set_config('commerce_security.manual_batch',(select id::text from b1),true),
  set_config('commerce_security.gateway_batch',(select id::text from b2),true),
  set_config('commerce_security.expired_batch',(select id::text from b3),true),
  set_config('commerce_security.duplicate_batch',(select id::text from b4),true),
  set_config('commerce_security.policy_batch',(select id::text from b5),true);

select set_config(
  'request.jwt.claims',
  json_build_object('sub',current_setting('commerce_security.owner'),'role','authenticated')::text,
  true
);
set local role authenticated;

select set_config(
  'commerce_security.manual_order',
  public.create_commerce_order(current_setting('commerce_security.manual_batch')::uuid,null,'manual'::public.commerce_payment_provider)::text,
  true
);
select set_config(
  'commerce_security.gateway_order',
  public.create_commerce_order(current_setting('commerce_security.gateway_batch')::uuid,null,'razorpay'::public.commerce_payment_provider)::text,
  true
);
select set_config(
  'commerce_security.expired_order',
  public.create_commerce_order(current_setting('commerce_security.expired_batch')::uuid,null,'manual'::public.commerce_payment_provider)::text,
  true
);
select set_config(
  'commerce_security.duplicate_order',
  public.create_commerce_order(current_setting('commerce_security.duplicate_batch')::uuid,null,'manual'::public.commerce_payment_provider)::text,
  true
);

reset role;
update public.commerce_orders
   set expires_at=now()-interval '1 minute'
 where id in (
   current_setting('commerce_security.expired_order')::uuid,
   current_setting('commerce_security.gateway_order')::uuid
 );

-- Bind the Razorpay gateway order using the trusted service role.
select set_config(
  'request.jwt.claims',
  json_build_object('role','service_role')::text,
  true
);
set local role service_role;
select public.bind_commerce_provider_order(
  current_setting('commerce_security.gateway_order')::uuid,
  'razorpay'::public.commerce_payment_provider,
  'order_commerce_security_acceptance'
);
reset role;

select set_config(
  'request.jwt.claims',
  json_build_object('sub',current_setting('commerce_security.owner'),'role','authenticated')::text,
  true
);
set local role authenticated;

do $commerce_test$
declare
  v_existing uuid:=current_setting('commerce_security.gateway_order')::uuid;
  v_reused uuid;
begin
  v_reused:=public.create_commerce_order(
    current_setting('commerce_security.gateway_batch')::uuid,
    null,
    'razorpay'::public.commerce_payment_provider
  );
  if v_reused<>v_existing then
    raise exception 'expired Razorpay order was not reused';
  end if;
  if (select count(*) from public.commerce_orders
       where student_id=auth.uid()
         and batch_id=current_setting('commerce_security.gateway_batch')::uuid
         and status='pending'::public.commerce_order_status)<>1 then
    raise exception 'multiple pending Razorpay orders were created for one student/batch';
  end if;
end $commerce_test$;

do $commerce_test$
declare
  v_manual_order uuid:=current_setting('commerce_security.manual_order')::uuid;
  v_gateway_order uuid:=current_setting('commerce_security.gateway_order')::uuid;
  v_expired_order uuid:=current_setting('commerce_security.expired_order')::uuid;
  v_duplicate_order uuid:=current_setting('commerce_security.duplicate_order')::uuid;
  v_result uuid;
  v_blocked boolean;
begin
  -- Owner retains control over Commerce runtime configuration.
  perform public.save_app_setting(
    'commerce_payment_instructions',
    to_jsonb('owner-managed-payment-instructions'::text)
  );
  perform public.save_app_setting('commerce_razorpay_enabled','false'::jsonb);
  -- Set a known flag value so the Admin direct-table test can prove RLS
  -- prevented a write rather than relying on a silent zero-row UPDATE.
  perform public.save_app_setting('commerce_razorpay_enabled','true'::jsonb);

  -- A blank/missing payment reference must never authorize enrollment.
  v_blocked:=false;
  begin
    perform public.mark_commerce_order_paid(v_manual_order,'',40000,'upi',true);
  exception when others then v_blocked:=true; end;
  if not v_blocked then raise exception 'manual payment without a reference was accepted'; end if;

  -- The amount is independently entered and must exactly match the order.
  v_blocked:=false;
  begin
    perform public.mark_commerce_order_paid(v_manual_order,'UTR-WRONG-AMOUNT',39999,'upi',true);
  exception when others then v_blocked:=true; end;
  if not v_blocked then raise exception 'manual payment with a mismatched amount was accepted'; end if;

  -- The owner must explicitly attest that the funds have actually arrived.
  v_blocked:=false;
  begin
    perform public.mark_commerce_order_paid(v_manual_order,'UTR-NO-CONFIRMATION',40000,'upi',false);
  exception when others then v_blocked:=true; end;
  if not v_blocked then raise exception 'manual payment without received-funds confirmation was accepted'; end if;

  -- A failed/unverified gateway order may not be converted into a manual order.
  v_blocked:=false;
  begin
    perform public.mark_commerce_order_paid(v_gateway_order,'UTR-GATEWAY-BYPASS',40000,'bank_transfer',true);
  exception when others then v_blocked:=true; end;
  if not v_blocked then raise exception 'Razorpay order was manually finalized'; end if;

  -- Expired pending orders are closed to manual verification.
  v_blocked:=false;
  begin
    perform public.mark_commerce_order_paid(v_expired_order,'UTR-EXPIRED-ORDER',40000,'bank_transfer',true);
  exception when others then v_blocked:=true; end;
  if not v_blocked then raise exception 'expired manual order was finalized'; end if;

  if exists(select 1 from public.enrollments where student_id=auth.uid() and batch_id=current_setting('commerce_security.manual_batch')::uuid) then
    raise exception 'invalid manual attempts provisioned enrollment';
  end if;

  -- A real offline payment requires a reference, exact amount and attestation.
  v_result:=public.mark_commerce_order_paid(v_manual_order,'UTR-COMMERCE-SECURITY-0001',40000,'bank_transfer',true);
  if v_result<>v_manual_order then raise exception 'manual verifier returned an unexpected order'; end if;
  if not exists(
    select 1 from public.commerce_orders
     where id=v_manual_order and status='paid' and provider='manual'
       and total_minor=40000 and provider_payment_reference='UTR-COMMERCE-SECURITY-0001'
  ) then raise exception 'verified manual order was not recorded correctly'; end if;
  if not exists(
    select 1 from public.commerce_payments
     where order_id=v_manual_order and provider='manual' and status='verified'
       and provider_payment_reference='UTR-COMMERCE-SECURITY-0001'
       and amount_minor=40000 and payload->>'confirmed_received'='true'
  ) then raise exception 'manual payment proof record is missing'; end if;
  if not exists(
    select 1 from public.enrollments
     where student_id=auth.uid() and batch_id=current_setting('commerce_security.manual_batch')::uuid
       and status='active'
  ) then raise exception 'verified payment did not activate enrollment'; end if;
  if not exists(select 1 from public.commerce_receipts where order_id=v_manual_order) then
    raise exception 'verified manual payment did not issue a receipt';
  end if;

  -- A bank/cash reference cannot be recycled for another order.
  v_blocked:=false;
  begin
    perform public.mark_commerce_order_paid(v_duplicate_order,'UTR-COMMERCE-SECURITY-0001',40000,'bank_transfer',true);
  exception when others then v_blocked:=true; end;
  if not v_blocked then raise exception 'duplicate manual payment reference was accepted'; end if;

  if has_function_privilege(
    'authenticated',
    'private.finalize_commerce_order(uuid,public.commerce_payment_provider,text,text,bigint,text,jsonb)',
    'EXECUTE'
  ) then
    raise exception 'authenticated role can directly execute the private finalizer';
  end if;

  if has_function_privilege(
    'authenticated',
    'public.bind_commerce_provider_order(uuid,public.commerce_payment_provider,text)',
    'EXECUTE'
  ) then
    raise exception 'authenticated role can directly bind gateway orders';
  end if;
  if has_function_privilege(
    'authenticated',
    'public.record_verified_commerce_payment(uuid,public.commerce_payment_provider,text,text,bigint,text,jsonb)',
    'EXECUTE'
  ) then
    raise exception 'authenticated role can directly record captured gateway payments';
  end if;
  if has_function_privilege(
    'anon',
    'public.mark_commerce_order_paid(uuid,text,bigint,text,boolean)',
    'EXECUTE'
  ) then
    raise exception 'anonymous role can manually verify payments';
  end if;
end $commerce_test$;

-- Create an Owner-managed coupon that Admin update/delete checks can target.
select set_config(
  'commerce_security.policy_coupon_code',
  upper('SECURITY-OWNER-'||substr(gen_random_uuid()::text,1,8)),
  true
);
insert into public.commerce_coupons(code,discount_type,discount_value,per_user_limit)
values(current_setting('commerce_security.policy_coupon_code'),'percent',10,1);

-- A genuine delayed Razorpay capture can still settle an expired/cancelled
-- local order, but only for the exact bound gateway order and exact amount.
reset role;
select set_config(
  'request.jwt.claims',
  json_build_object('role','service_role')::text,
  true
);
set local role service_role;
update public.commerce_orders
   set status='cancelled'::public.commerce_order_status,
       cancelled_at=now()
 where id=current_setting('commerce_security.gateway_order')::uuid;

do $commerce_test$
declare
  v_order uuid:=current_setting('commerce_security.gateway_order')::uuid;
  v_blocked boolean;
begin
  -- A captured payment tied to a different gateway order must fail.
  v_blocked:=false;
  begin
    perform public.record_verified_commerce_payment(
      v_order,
      'razorpay'::public.commerce_payment_provider,
      'payment:pay-commerce-security-wrong-order:captured',
      'pay-commerce-security-wrong-order',
      40000,
      'INR',
      jsonb_build_object(
        'source','commerce_security_acceptance',
        'razorpay_order_id','order-not-this-order',
        'razorpay_payment_id','pay-commerce-security-wrong-order',
        'captured',true,
        'status','captured'
      )
    );
  exception when others then
    v_blocked:=true;
  end;
  if not v_blocked then raise exception 'captured payment for another gateway order was accepted'; end if;

  -- Amount mismatch must fail even for the trusted service role.
  v_blocked:=false;
  begin
    perform public.record_verified_commerce_payment(
      v_order,
      'razorpay'::public.commerce_payment_provider,
      'payment:pay-commerce-security-wrong-amount:captured',
      'pay-commerce-security-wrong-amount',
      39999,
      'INR',
      jsonb_build_object(
        'source','commerce_security_acceptance',
        'razorpay_order_id','order_commerce_security_acceptance',
        'razorpay_payment_id','pay-commerce-security-wrong-amount',
        'captured',true,
        'status','captured'
      )
    );
  exception when others then
    v_blocked:=true;
  end;
  if not v_blocked then raise exception 'captured payment with mismatched amount was accepted'; end if;

  v_blocked:=false;
  begin
    perform public.record_verified_commerce_payment(
      v_order,
      'razorpay'::public.commerce_payment_provider,
      'payment:pay-commerce-security-1:captured',
      'pay-commerce-security-1',
      40000,
      'INR',
      jsonb_build_object(
        'source','commerce_security_acceptance',
        'razorpay_order_id','order_commerce_security_acceptance',
        'razorpay_payment_id','pay-commerce-security-1',
        'captured',true,
        'status','captured'
      )
    );
  exception when others then
    v_blocked:=true;
  end;
  if v_blocked then
    raise exception 'verified delayed Razorpay capture was rejected';
  end if;
  if not exists(select 1 from public.commerce_orders where id=v_order and status='paid') then
    raise exception 'delayed Razorpay capture did not settle the order';
  end if;
  if not exists(select 1 from public.commerce_payments where order_id=v_order and provider='razorpay' and status='verified') then
    raise exception 'delayed Razorpay capture did not create a verified payment record';
  end if;
  if not exists(select 1 from public.enrollments where student_id=current_setting('commerce_security.owner')::uuid and batch_id=current_setting('commerce_security.gateway_batch')::uuid and status='active') then
    raise exception 'delayed Razorpay capture did not provision enrollment';
  end if;
  -- Exact replay of the same provider event is idempotent.
  perform public.record_verified_commerce_payment(
    v_order,
    'razorpay'::public.commerce_payment_provider,
    'payment:pay-commerce-security-1:captured',
    'pay-commerce-security-1',
    40000,
    'INR',
    jsonb_build_object(
      'source','commerce_security_acceptance',
      'razorpay_order_id','order_commerce_security_acceptance',
      'razorpay_payment_id','pay-commerce-security-1',
      'captured',true,
      'status','captured'
    )
  );
  if (select count(*) from public.commerce_payments
       where order_id=v_order
         and provider_event_id='payment:pay-commerce-security-1:captured')<>1 then
    raise exception 'same Razorpay event replay created a duplicate payment record';
  end if;
end $commerce_test$;
reset role;

-- Admin is a legitimate reviewer but may not verify payments, change price or
-- coupons, or manually grant an enrollment.
select set_config(
  'request.jwt.claims',
  json_build_object('sub',current_setting('commerce_security.admin'),'role','authenticated')::text,
  true
);
set local role authenticated;

do $commerce_test$
declare
  v_blocked boolean;
begin
  v_blocked:=false;
  begin
    perform public.mark_commerce_order_paid(
      current_setting('commerce_security.duplicate_order')::uuid,
      'UTR-ADMIN-ATTEMPT',
      40000,
      'upi',
      true
    );
  exception when others then v_blocked:=true; end;
  if not v_blocked then raise exception 'Admin role manually verified a payment'; end if;

  v_blocked:=false;
  begin
    insert into public.user_roles(user_id,role,assigned_by)
    values(auth.uid(),'owner'::public.app_role,auth.uid());
  exception when others then v_blocked:=true; end;
  if not v_blocked then raise exception 'Admin role escalated itself to Owner'; end if;

  v_blocked:=false;
  begin
    insert into public.batch_offers(batch_id,currency,list_price_minor,status)
    values(current_setting('commerce_security.policy_batch')::uuid,'INR',1000,'active');
  exception when others then v_blocked:=true; end;
  if not v_blocked then raise exception 'Admin role created a batch offer'; end if;

  -- UPDATE and DELETE must be blocked too, not just INSERT.
  update public.batch_offers
     set list_price_minor=1
   where batch_id=current_setting('commerce_security.manual_batch')::uuid;
  if not exists(
    select 1 from public.batch_offers
     where batch_id=current_setting('commerce_security.manual_batch')::uuid
       and list_price_minor=50000
  ) then raise exception 'Admin role changed an existing batch price'; end if;
  delete from public.batch_offers
   where batch_id=current_setting('commerce_security.manual_batch')::uuid;
  if not exists(
    select 1 from public.batch_offers
     where batch_id=current_setting('commerce_security.manual_batch')::uuid
  ) then raise exception 'Admin role deleted an existing batch price'; end if;

  v_blocked:=false;
  begin
    insert into public.commerce_coupons(code,discount_type,discount_value,per_user_limit)
    values('SECURITY-ADMIN-'||substr(gen_random_uuid()::text,1,8),'percent',100,1);
  exception when others then v_blocked:=true; end;
  if not v_blocked then raise exception 'Admin role created a coupon'; end if;

  update public.commerce_coupons
     set discount_value=99
   where code=current_setting('commerce_security.policy_coupon_code');
  if not exists(
    select 1 from public.commerce_coupons
     where code=current_setting('commerce_security.policy_coupon_code')
       and discount_value=10
  ) then raise exception 'Admin role changed an existing coupon'; end if;
  delete from public.commerce_coupons
   where code=current_setting('commerce_security.policy_coupon_code');
  if not exists(
    select 1 from public.commerce_coupons
     where code=current_setting('commerce_security.policy_coupon_code')
  ) then raise exception 'Admin role deleted an existing coupon'; end if;

  v_blocked:=false;
  begin
    perform public.save_app_setting(
      'commerce_payment_instructions',
      to_jsonb('admin-change-not-allowed'::text)
    );
  exception when others then v_blocked:=true; end;
  if not v_blocked then raise exception 'Admin role changed Commerce payment instructions'; end if;

  update public.app_settings
     set value='false'::jsonb
   where key='commerce_razorpay_enabled';

  if exists(select 1 from public.app_settings where left(key,9)='commerce_') then
    raise exception 'Admin role can read Commerce-only settings';
  end if;

  -- Ordinary operational settings remain editable by Admin.
  perform public.save_app_setting('student_portal_notice',to_jsonb('Commerce security acceptance test'::text));

  v_blocked:=false;
  begin
    insert into public.enrollments(student_id,batch_id,status,source,granted_by)
    values(
      current_setting('commerce_security.admin')::uuid,
      current_setting('commerce_security.policy_batch')::uuid,
      'active'::public.enrollment_status,
      'manual',
      auth.uid()
    );
  exception when others then v_blocked:=true; end;
  if not v_blocked then raise exception 'Admin role manually granted an enrollment'; end if;

  update public.enrollments
     set status='cancelled'::public.enrollment_status
   where student_id=current_setting('commerce_security.owner')::uuid
     and batch_id=current_setting('commerce_security.manual_batch')::uuid;
  if not exists(
    select 1 from public.enrollments
     where student_id=current_setting('commerce_security.owner')::uuid
       and batch_id=current_setting('commerce_security.manual_batch')::uuid
       and status='active'::public.enrollment_status
  ) then raise exception 'Admin role changed an existing enrollment'; end if;

  delete from public.enrollments
   where student_id=current_setting('commerce_security.owner')::uuid
     and batch_id=current_setting('commerce_security.manual_batch')::uuid;
  if not exists(
    select 1 from public.enrollments
     where student_id=current_setting('commerce_security.owner')::uuid
       and batch_id=current_setting('commerce_security.manual_batch')::uuid
  ) then raise exception 'Admin role deleted an existing enrollment'; end if;
end $commerce_test$;

-- Verify the direct UPDATE was silently filtered by Admin RLS, using the
-- database test owner after leaving the Admin JWT context.
reset role;
do $commerce_test$
begin
  if not exists(
    select 1 from public.app_settings
     where key='commerce_razorpay_enabled' and value='true'::jsonb
  ) then
    raise exception 'Admin role changed Commerce rollout settings through direct table access';
  end if;
end $commerce_test$;

-- Remove the temporary elevated role and prove the same boundaries for a
-- pure Student account, including isolation from another student's records.
delete from public.user_roles
 where user_id=current_setting('commerce_security.admin')::uuid
   and role='admin'::public.app_role;

select set_config(
  'request.jwt.claims',
  json_build_object('sub',current_setting('commerce_security.admin'),'role','authenticated')::text,
  true
);
set local role authenticated;

do $commerce_test$
declare
  v_blocked boolean;
begin
  v_blocked:=false;
  begin
    perform public.mark_commerce_order_paid(
      current_setting('commerce_security.manual_order')::uuid,
      'UTR-STUDENT-ATTEMPT',
      40000,
      'upi',
      true
    );
  exception when others then v_blocked:=true; end;
  if not v_blocked then raise exception 'Student role manually verified a payment'; end if;

  if exists(
    select 1 from public.commerce_orders
     where id=current_setting('commerce_security.manual_order')::uuid
  ) then raise exception 'Student can read another user''s commerce order'; end if;

  if exists(
    select 1 from public.commerce_receipts
     where order_id=current_setting('commerce_security.manual_order')::uuid
  ) then raise exception 'Student can read another user''s commerce receipt'; end if;

  v_blocked:=false;
  begin
    insert into public.enrollments(student_id,batch_id,status,source,granted_by)
    values(
      auth.uid(),
      current_setting('commerce_security.policy_batch')::uuid,
      'active'::public.enrollment_status,
      'manual',
      auth.uid()
    );
  exception when others then v_blocked:=true; end;
  if not v_blocked then raise exception 'Student manually granted its own enrollment'; end if;

  update public.enrollments
     set status='cancelled'::public.enrollment_status
   where student_id=current_setting('commerce_security.owner')::uuid
     and batch_id=current_setting('commerce_security.manual_batch')::uuid;
  if not exists(
    select 1 from public.enrollments
     where student_id=current_setting('commerce_security.owner')::uuid
       and batch_id=current_setting('commerce_security.manual_batch')::uuid
       and status='active'::public.enrollment_status
  ) then raise exception 'Student changed another user''s enrollment'; end if;

  delete from public.enrollments
   where student_id=current_setting('commerce_security.owner')::uuid
     and batch_id=current_setting('commerce_security.manual_batch')::uuid;
  if not exists(
    select 1 from public.enrollments
     where student_id=current_setting('commerce_security.owner')::uuid
       and batch_id=current_setting('commerce_security.manual_batch')::uuid
  ) then raise exception 'Student deleted another user''s enrollment'; end if;
end $commerce_test$;
reset role;

rollback;

select 'PASS: Commerce payment proof, provider binding, expiry, idempotency and owner-only controls' as result;
