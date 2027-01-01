begin;

-- The payment finalizer is an internal primitive. Only trusted service-side
-- payment processing and other SECURITY DEFINER routines may invoke it.
revoke all on function private.finalize_commerce_order(
  uuid, public.commerce_payment_provider, text, text, bigint, text, jsonb
) from public, anon, authenticated;
grant execute on function private.finalize_commerce_order(
  uuid, public.commerce_payment_provider, text, text, bigint, text, jsonb
) to service_role;

-- A manual payment reference must identify one verified offline transaction.
-- Existing historical manual records have no reference; the partial index
-- preserves them without making new reference-less approvals possible.
create unique index if not exists commerce_payments_manual_reference_uniq
  on public.commerce_payments (
    lower(regexp_replace(trim(provider_payment_reference), '[[:space:]]+', '', 'g'))
  )
  where provider = 'manual'::public.commerce_payment_provider
    and status = 'verified'::public.commerce_payment_status
    and provider_payment_reference is not null
    and trim(provider_payment_reference) <> '';

create or replace function private.finalize_commerce_order(
  target_order uuid,
  target_provider public.commerce_payment_provider,
  target_event_id text,
  target_payment_reference text,
  target_amount bigint,
  target_currency text,
  target_payload jsonb
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  order_row public.commerce_orders;
  payment_row public.commerce_payments;
  offer_row public.batch_offers;
  profile_row public.profiles;
  course_title_value text;
  batch_title_value text;
  access_end timestamptz;
  event_id_value text := nullif(trim(target_event_id), '');
  payment_reference_value text := nullif(trim(target_payment_reference), '');
  payload_value jsonb := coalesce(target_payload, '{}'::jsonb);
  inserted_payment_id uuid;
begin
  if target_order is null then
    raise exception 'Order is required';
  end if;
  if target_provider is distinct from 'manual'::public.commerce_payment_provider
     and target_provider is distinct from 'razorpay'::public.commerce_payment_provider then
    raise exception 'Payment provider is not enabled for order finalization';
  end if;
  if event_id_value is null or length(event_id_value) > 255 then
    raise exception 'A valid payment event identifier is required';
  end if;
  if target_amount is null or target_amount < 0 then
    raise exception 'Payment amount is invalid';
  end if;
  if coalesce(upper(trim(target_currency)), '') = '' then
    raise exception 'Payment currency is required';
  end if;

  select *
    into order_row
    from public.commerce_orders
   where id = target_order
   for update;

  if order_row.id is null then
    raise exception 'Order not found';
  end if;

  -- A manual approval must never change a gateway order into a manual order.
  if order_row.provider is distinct from target_provider then
    raise exception 'Payment provider does not match the original order';
  end if;
  if target_amount <> order_row.total_minor
     or upper(trim(target_currency)) is distinct from order_row.currency then
    raise exception 'Verified payment amount/currency does not match the order';
  end if;

  if target_amount > 0 and payment_reference_value is null then
    raise exception 'A payment reference is required for paid orders';
  end if;

  if target_provider = 'razorpay'::public.commerce_payment_provider then
    if payload_value ->> 'captured' is distinct from 'true' then
      raise exception 'Razorpay payment must be captured before enrollment';
    end if;
    if order_row.provider_order_reference is null
       or payload_value ->> 'razorpay_order_id' is distinct from order_row.provider_order_reference
       or payment_reference_value is null then
      raise exception 'Captured payment does not match the bound Razorpay order';
    end if;
  end if;

  if target_provider = 'manual'::public.commerce_payment_provider then
    if target_amount = 0 then
      if payload_value ->> 'source' is distinct from 'free_enrollment'
         or payload_value ->> 'method' is distinct from 'no_payment_required' then
        raise exception 'Zero-value manual finalization is reserved for free enrollment';
      end if;
    elsif payload_value ->> 'confirmed_received' is distinct from 'true' then
      raise exception 'Manual payment requires an explicit received-funds confirmation';
    end if;
  end if;

  -- A replay is accepted only when it is the same verified event for this
  -- exact order and payment. A reused provider event cannot pay a second order.
  select *
    into payment_row
    from public.commerce_payments
   where provider = target_provider
     and provider_event_id = event_id_value;

  if order_row.status = 'paid'::public.commerce_order_status then
    if payment_row.id is not null
       and payment_row.order_id = order_row.id
       and payment_row.status = 'verified'::public.commerce_payment_status
       and payment_row.provider_payment_reference is not distinct from payment_reference_value
       and payment_row.amount_minor = target_amount
       and payment_row.currency = upper(trim(target_currency) )
    then
      return order_row.id;
    end if;
    raise exception 'Order has already been settled by a different payment';
  end if;

  if order_row.status not in (
    'pending'::public.commerce_order_status,
    'failed'::public.commerce_order_status
  ) and not (
    target_provider = 'razorpay'::public.commerce_payment_provider
    and order_row.status = 'cancelled'::public.commerce_order_status
    and order_row.expires_at <= now()
  ) then
    raise exception 'Order cannot be paid in its current state';
  end if;

  insert into public.commerce_payments(
    order_id,
    provider,
    provider_event_id,
    provider_payment_reference,
    amount_minor,
    currency,
    status,
    payload
  )
  values (
    order_row.id,
    target_provider,
    event_id_value,
    payment_reference_value,
    target_amount,
    upper(trim(target_currency)),
    'verified'::public.commerce_payment_status,
    payload_value
  )
  on conflict (provider, provider_event_id) do nothing
  returning id into inserted_payment_id;

  if inserted_payment_id is null then
    select *
      into payment_row
      from public.commerce_payments
     where provider = target_provider
       and provider_event_id = event_id_value;

    if payment_row.id is null
       or payment_row.order_id <> order_row.id
       or payment_row.status <> 'verified'::public.commerce_payment_status
       or payment_row.provider_payment_reference is distinct from payment_reference_value
       or payment_row.amount_minor <> target_amount
       or payment_row.currency <> upper(trim(target_currency))
    then
      raise exception 'Payment event has already been used for a different transaction';
    end if;
  end if;

  update public.commerce_orders
     set status = 'paid'::public.commerce_order_status,
         provider_payment_reference = payment_reference_value,
         paid_at = coalesce(paid_at, now())
   where id = order_row.id;

  select *
    into offer_row
    from public.batch_offers
   where id = order_row.offer_id;

  if offer_row.access_days is not null then
    access_end := now() + make_interval(days => offer_row.access_days);
  else
    select case
             when b.ends_on is null then null
             else (b.ends_on::timestamp + interval '1 day')
           end
      into access_end
      from public.batches b
     where b.id = order_row.batch_id;
  end if;

  insert into public.enrollments(
    student_id,
    batch_id,
    status,
    enrolled_at,
    access_starts_at,
    access_ends_at,
    granted_by,
    source
  )
  values (
    order_row.student_id,
    order_row.batch_id,
    'active'::public.enrollment_status,
    now(),
    now(),
    access_end,
    auth.uid(),
    case
      when target_amount = 0 then 'free_enrollment'
      else 'payment:' || target_provider::text
    end
  )
  on conflict (student_id, batch_id) do update
    set status = 'active'::public.enrollment_status,
        access_starts_at = now(),
        access_ends_at = excluded.access_ends_at,
        source = excluded.source,
        updated_at = now()
    where public.enrollments.status not in (
      'active'::public.enrollment_status,
      'completed'::public.enrollment_status
    );

  select *
    into profile_row
    from public.profiles p
   where p.id = order_row.student_id;

  select c.title, b.title
    into course_title_value, batch_title_value
    from public.batches b
    join public.courses c on c.id = b.course_id
   where b.id = order_row.batch_id;

  insert into public.commerce_receipts(
    order_id,
    student_id,
    student_name,
    student_email,
    course_title,
    batch_title,
    currency,
    subtotal_minor,
    discount_minor,
    total_minor
  )
  values (
    order_row.id,
    order_row.student_id,
    profile_row.full_name,
    profile_row.email,
    course_title_value,
    batch_title_value,
    order_row.currency,
    order_row.subtotal_minor,
    order_row.discount_minor,
    order_row.total_minor
  )
  on conflict (order_id) do nothing;

  return order_row.id;
end;
$function$;

-- Provider-order binding and captured-payment recording are trusted gateway
-- operations. Keep both server-only in ACLs and in their function bodies.
create or replace function public.bind_commerce_provider_order(
  target_order uuid,
  payment_provider public.commerce_payment_provider,
  provider_order_reference text
)
returns void
language plpgsql
security definer
set search_path = ''
as $function$
declare
  order_row public.commerce_orders;
  reference_value text := nullif(trim(provider_order_reference), '');
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Only the payment service may bind a gateway order';
  end if;
  if payment_provider is distinct from 'razorpay'::public.commerce_payment_provider then
    raise exception 'Only Razorpay gateway orders are supported';
  end if;
  if reference_value is null or length(reference_value) > 128 then
    raise exception 'A valid provider order reference is required';
  end if;

  select * into order_row
    from public.commerce_orders
   where id = target_order
   for update;

  if order_row.id is null then
    raise exception 'Order not found';
  end if;
  if order_row.status <> 'pending'::public.commerce_order_status then
    raise exception 'Only pending orders may be bound to a payment provider order';
  end if;
  if order_row.provider <> payment_provider then
    raise exception 'Payment provider does not match the order';
  end if;
  if order_row.provider_order_reference is not null
     and order_row.provider_order_reference <> reference_value then
    raise exception 'Order is already bound to a different provider order';
  end if;

  update public.commerce_orders
     set provider_order_reference = reference_value,
         updated_at = now()
   where id = order_row.id;
end;
$function$;

revoke all on function public.bind_commerce_provider_order(
  uuid, public.commerce_payment_provider, text
) from public, anon, authenticated;
grant execute on function public.bind_commerce_provider_order(
  uuid, public.commerce_payment_provider, text
) to service_role;

create or replace function public.record_verified_commerce_payment(
  target_order uuid,
  payment_provider public.commerce_payment_provider,
  provider_event_id text,
  provider_payment_reference text,
  amount_minor bigint,
  currency text,
  payload jsonb default '{}'::jsonb
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Only the payment service may record a verified gateway payment';
  end if;
  if payment_provider is distinct from 'razorpay'::public.commerce_payment_provider then
    raise exception 'Only verified Razorpay payments may be recorded through this endpoint';
  end if;
  return private.finalize_commerce_order(
    target_order,
    payment_provider,
    provider_event_id,
    provider_payment_reference,
    amount_minor,
    currency,
    coalesce(payload, '{}'::jsonb)
  );
end;
$function$;

revoke all on function public.record_verified_commerce_payment(
  uuid, public.commerce_payment_provider, text, text, bigint, text, jsonb
) from public, anon, authenticated;
grant execute on function public.record_verified_commerce_payment(
  uuid, public.commerce_payment_provider, text, text, bigint, text, jsonb
) to service_role;

-- Replace the unsafe legacy RPC. The old two-argument endpoint accepted a
-- blank reference, trusted the order's own total, and converted any provider
-- (including a failed Razorpay order) into a manual payment.
drop function if exists public.mark_commerce_order_paid(uuid, text);

create function public.mark_commerce_order_paid(
  target_order uuid,
  payment_reference text,
  amount_minor bigint,
  payment_method text,
  confirmed_received boolean
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  order_row public.commerce_orders;
  reference_value text := nullif(trim(payment_reference), '');
  method_value text := lower(trim(payment_method));
begin
  if not private.is_active_user()
     or not private.has_role('owner'::public.app_role) then
    raise exception 'An active owner is required to verify an offline payment';
  end if;

  if confirmed_received is distinct from true then
    raise exception 'Confirm that the funds have actually been received before verification';
  end if;
  if reference_value is null
     or length(reference_value) < 4
     or length(reference_value) > 128
     or reference_value !~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{3,127}$' then
    raise exception 'Enter a valid UTR, bank transaction ID or cash receipt reference';
  end if;
  if method_value is null or method_value not in ('upi', 'bank_transfer', 'cash', 'cheque', 'other') then
    raise exception 'Select a supported offline payment method';
  end if;
  if amount_minor is null or amount_minor <= 0 then
    raise exception 'Received amount must be greater than zero';
  end if;

  select *
    into order_row
    from public.commerce_orders
   where id = target_order
   for update;

  if order_row.id is null then
    raise exception 'Order not found';
  end if;
  if order_row.status <> 'pending'::public.commerce_order_status then
    raise exception 'Only pending orders can be manually verified';
  end if;
  if order_row.provider <> 'manual'::public.commerce_payment_provider
     or order_row.provider_order_reference is not null then
    raise exception 'Gateway orders must be verified by the payment provider; manual override is blocked';
  end if;
  if order_row.expires_at <= now() then
    raise exception 'This order has expired. Ask the student to create a new order';
  end if;
  if order_row.total_minor <= 0 or amount_minor <> order_row.total_minor then
    raise exception 'Received amount does not exactly match the order total';
  end if;

  return private.finalize_commerce_order(
    order_row.id,
    'manual'::public.commerce_payment_provider,
    'manual:' || order_row.id::text || ':' ||
      upper(regexp_replace(reference_value, '[[:space:]]+', '', 'g')),
    reference_value,
    amount_minor,
    order_row.currency,
    jsonb_build_object(
      'source', 'owner_manual_verification',
      'method', method_value,
      'verified_by', auth.uid(),
      'confirmed_received', true,
      'amount_minor', amount_minor,
      'currency', order_row.currency,
      'verified_at', now()
    )
  );
end;
$function$;

revoke all on function public.mark_commerce_order_paid(
  uuid, text, bigint, text, boolean
) from public, anon, authenticated;
grant execute on function public.mark_commerce_order_paid(
  uuid, text, bigint, text, boolean
) to authenticated;

-- Prevent an Admin account from changing the money configuration. Admins may
-- still review offers/coupons; only the active Owner may mutate them.
drop policy if exists batch_offers_insert_admin on public.batch_offers;
drop policy if exists batch_offers_update_admin on public.batch_offers;
drop policy if exists batch_offers_delete_admin on public.batch_offers;
create policy batch_offers_insert_owner on public.batch_offers for insert to authenticated
with check ((select private.is_active_user()) and (select private.has_role('owner'::public.app_role)));
create policy batch_offers_update_owner on public.batch_offers for update to authenticated
using ((select private.is_active_user()) and (select private.has_role('owner'::public.app_role)))
with check ((select private.is_active_user()) and (select private.has_role('owner'::public.app_role)));
create policy batch_offers_delete_owner on public.batch_offers for delete to authenticated
using ((select private.is_active_user()) and (select private.has_role('owner'::public.app_role)));

drop policy if exists commerce_coupons_insert_admin on public.commerce_coupons;
drop policy if exists commerce_coupons_update_admin on public.commerce_coupons;
drop policy if exists commerce_coupons_delete_admin on public.commerce_coupons;
create policy commerce_coupons_insert_owner on public.commerce_coupons for insert to authenticated
with check ((select private.is_active_user()) and (select private.has_role('owner'::public.app_role)));
create policy commerce_coupons_update_owner on public.commerce_coupons for update to authenticated
using ((select private.is_active_user()) and (select private.has_role('owner'::public.app_role)))
with check ((select private.is_active_user()) and (select private.has_role('owner'::public.app_role)));
create policy commerce_coupons_delete_owner on public.commerce_coupons for delete to authenticated
using ((select private.is_active_user()) and (select private.has_role('owner'::public.app_role)));

-- Commerce runtime settings affect payment acceptance and offline payment
-- instructions. Admins may manage ordinary operational settings, but only
-- the Owner may change any commerce_* setting, even through direct table REST.
drop policy if exists app_settings_read_admin on public.app_settings;
create policy app_settings_read_admin on public.app_settings for select to authenticated
using (
  (select private.is_active_user())
  and (select private.has_any_role(array['admin','owner']::public.app_role[]))
  and (left(key,9) <> 'commerce_' or (select private.has_role('owner'::public.app_role)))
);

drop policy if exists app_settings_update_admin on public.app_settings;
create policy app_settings_update_admin on public.app_settings for update to authenticated
using (
  (select private.is_active_user())
  and (select private.has_any_role(array['admin','owner']::public.app_role[]))
  and (left(key,9) <> 'commerce_' or (select private.has_role('owner'::public.app_role)))
)
with check (
  (select private.is_active_user())
  and (select private.has_any_role(array['admin','owner']::public.app_role[]))
  and (left(key,9) <> 'commerce_' or (select private.has_role('owner'::public.app_role)))
);

create or replace function public.save_app_setting(target_key text,target_value jsonb)
returns void
language plpgsql
security invoker
set search_path = ''
as $function$
begin
  if not private.is_active_user() then
    raise exception 'Active account required';
  end if;

  if left(coalesce(target_key,''),9) = 'commerce_' then
    if not private.has_role('owner'::public.app_role) then
      raise exception 'Owner required to change Commerce settings';
    end if;
  elsif not private.has_any_role(array['admin','owner']::public.app_role[]) then
    raise exception 'Admin or owner required';
  end if;

  if not exists(select 1 from public.app_settings where key=target_key) then
    raise exception 'Unknown setting key';
  end if;

  update public.app_settings
     set value=target_value,
         updated_by=auth.uid(),
         updated_at=now()
   where key=target_key;
end;
$function$;

-- Manual enrollment management is another path around paid checkout. Keep
-- enrollment reads available to Admin/Owner, but make manual grants/changes
-- Owner-only. Payment webhooks/finalization run server-side and bypass RLS.
drop policy if exists enrollments_insert_admin on public.enrollments;
drop policy if exists enrollments_update_admin on public.enrollments;
drop policy if exists enrollments_delete_admin on public.enrollments;
create policy enrollments_insert_owner on public.enrollments for insert to authenticated
with check (
  (select private.is_active_user())
  and (select private.has_role('owner'::public.app_role))
  and granted_by = (select auth.uid())
);
create policy enrollments_update_owner on public.enrollments for update to authenticated
using ((select private.is_active_user()) and (select private.has_role('owner'::public.app_role)))
with check ((select private.is_active_user()) and (select private.has_role('owner'::public.app_role)));
grant update on table public.enrollments to authenticated;
create policy enrollments_delete_owner on public.enrollments for delete to authenticated
using ((select private.is_active_user()) and (select private.has_role('owner'::public.app_role)));

-- Serialize a student's order creation for a batch, close stale pending
-- records for that same student/batch, and reuse a live matching order instead
-- of generating duplicates on repeated button taps / retries.
create or replace function private.create_commerce_order(
  target_batch uuid,
  coupon_code_input text,
  target_provider public.commerce_payment_provider
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  offer_row public.batch_offers;
  coupon_row public.commerce_coupons;
  existing_order public.commerce_orders;
  subtotal bigint;
  discount bigint := 0;
  result_id uuid;
  existing_enrollment uuid;
  reserved_count integer;
  user_reserved_count integer;
  final_total bigint;
  final_provider public.commerce_payment_provider;
begin
  if not private.is_active_user() then
    raise exception 'Active account required';
  end if;
  if target_provider is distinct from 'manual'::public.commerce_payment_provider
     and target_provider is distinct from 'razorpay'::public.commerce_payment_provider then
    raise exception 'Unsupported payment provider';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(auth.uid()::text || ':' || target_batch::text, 0)
  );

  select bo.* into offer_row
    from public.batch_offers bo
    join public.batches b on b.id = bo.batch_id
    join public.courses c on c.id = b.course_id
   where bo.batch_id = target_batch
     and bo.status = 'active'::public.commerce_offer_status
     and b.status in ('scheduled'::public.batch_status, 'active'::public.batch_status)
     and c.status = 'published'::public.course_status
     and (b.enrollment_opens_at is null or b.enrollment_opens_at <= now())
     and (b.enrollment_closes_at is null or b.enrollment_closes_at > now());

  if offer_row.id is null then
    raise exception 'This batch is not currently available for purchase';
  end if;

  update public.commerce_orders
     set status = 'cancelled'::public.commerce_order_status,
         cancelled_at = coalesce(cancelled_at, now()),
         updated_at = now()
   where student_id = auth.uid()
     and batch_id = target_batch
     and status = 'pending'::public.commerce_order_status
     and expires_at <= now()
     and (
       provider = 'manual'::public.commerce_payment_provider
       or (
         provider = 'razorpay'::public.commerce_payment_provider
         and provider_order_reference is null
       )
     );

  select e.id into existing_enrollment
    from public.enrollments e
   where e.student_id = auth.uid()
     and e.batch_id = target_batch
     and e.status in ('active'::public.enrollment_status, 'completed'::public.enrollment_status)
   limit 1;

  if existing_enrollment is not null then
    raise exception 'You already have access to this batch';
  end if;

  subtotal := coalesce(offer_row.sale_price_minor, offer_row.list_price_minor);

  if nullif(trim(coupon_code_input), '') is not null then
    select c.* into coupon_row
      from public.commerce_coupons c
     where c.code = upper(trim(coupon_code_input))
       and c.is_active
       and (c.starts_at is null or c.starts_at <= now())
       and (c.ends_at is null or c.ends_at > now())
       and subtotal >= c.min_order_minor
     for update;

    if coupon_row.id is null then
      raise exception 'Coupon is invalid or not currently applicable';
    end if;

    discount := private.commerce_coupon_discount(coupon_row, subtotal);
  end if;

  final_total := subtotal - discount;
  final_provider := case
    when final_total = 0 then 'manual'::public.commerce_payment_provider
    else target_provider
  end;

  -- A student may have only one live payment route for a batch. This
  -- avoids simultaneous manual/Razorpay orders and accidental double payment.
  select o.* into existing_order
    from public.commerce_orders o
   where o.student_id = auth.uid()
     and o.batch_id = target_batch
     and o.status = 'pending'::public.commerce_order_status
   order by o.created_at desc
   limit 1
   for update;

  if existing_order.id is not null then
    if existing_order.offer_id = offer_row.id
       and existing_order.coupon_id is not distinct from coupon_row.id
       and existing_order.provider = final_provider
       and existing_order.subtotal_minor = subtotal
       and existing_order.discount_minor = discount
       and existing_order.total_minor = final_total then
      -- A Razorpay order reference remains payable at the gateway after our
      -- local checkout window. Reuse that same order ID; never create a
      -- second independent gateway charge for this student/batch.
      return existing_order.id;
    end if;
    raise exception 'There is already a pending order for this batch. Complete or reconcile it before creating another payment.';
  end if;

  if coupon_row.id is not null then
    select count(*) into reserved_count
      from public.commerce_orders o
     where o.coupon_id = coupon_row.id
       and (
         o.status = 'paid'::public.commerce_order_status
         or (o.status = 'pending'::public.commerce_order_status and o.expires_at > now())
       );

    if coupon_row.max_redemptions is not null
       and reserved_count >= coupon_row.max_redemptions then
      raise exception 'Coupon redemption limit reached';
    end if;

    select count(*) into user_reserved_count
      from public.commerce_orders o
     where o.coupon_id = coupon_row.id
       and o.student_id = auth.uid()
       and (
         o.status = 'paid'::public.commerce_order_status
         or (o.status = 'pending'::public.commerce_order_status and o.expires_at > now())
       );

    if user_reserved_count >= coupon_row.per_user_limit then
      raise exception 'Coupon usage limit reached for this account';
    end if;
  end if;

  insert into public.commerce_orders(
    student_id, batch_id, offer_id, currency, subtotal_minor, discount_minor,
    total_minor, coupon_id, coupon_code, provider
  )
  values (
    auth.uid(), target_batch, offer_row.id, offer_row.currency, subtotal,
    discount, final_total, coupon_row.id, coupon_row.code, final_provider
  )
  returning id into result_id;

  if final_total = 0 then
    perform private.finalize_commerce_order(
      result_id,
      'manual'::public.commerce_payment_provider,
      'free-enrollment:' || result_id::text,
      null,
      0,
      offer_row.currency,
      jsonb_build_object('source', 'free_enrollment', 'method', 'no_payment_required')
    );
  end if;

  return result_id;
end;
$function$;

commit;
