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
    select * into coupon_row
    from public.commerce_coupons c
    where c.code = upper(trim(coupon_code_input))
      and c.is_active
      and (c.starts_at is null or c.starts_at <= now())
      and (c.ends_at is null or c.ends_at > now())
      and subtotal >= c.min_order_minor;

    if coupon_row.id is null then
      raise exception 'Coupon is invalid or not currently applicable';
    end if;

    select count(*) into reserved_count
    from public.commerce_orders o
    where o.coupon_id = coupon_row.id
      and (
        o.status = 'paid'::public.commerce_order_status
        or (o.status = 'pending'::public.commerce_order_status and o.expires_at > now())
      );

    if coupon_row.max_redemptions is not null and reserved_count >= coupon_row.max_redemptions then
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

    discount := private.commerce_coupon_discount(coupon_row, subtotal);
  end if;

  final_total := subtotal - discount;
  final_provider := case
    when final_total = 0 then 'manual'::public.commerce_payment_provider
    else target_provider
  end;

  insert into public.commerce_orders(
    student_id,
    batch_id,
    offer_id,
    currency,
    subtotal_minor,
    discount_minor,
    total_minor,
    coupon_id,
    coupon_code,
    provider
  ) values (
    auth.uid(),
    target_batch,
    offer_row.id,
    offer_row.currency,
    subtotal,
    discount,
    final_total,
    coupon_row.id,
    coupon_row.code,
    final_provider
  )
  returning id into result_id;

  -- Free orders are fulfilled immediately by the database. No Razorpay
  -- request is created and the student is enrolled in the same transaction.
  if final_total = 0 then
    perform private.finalize_commerce_order(
      result_id,
      'manual'::public.commerce_payment_provider,
      'free-enrollment:' || result_id::text,
      null,
      0,
      offer_row.currency,
      jsonb_build_object(
        'source', 'free_enrollment',
        'method', 'no_payment_required'
      )
    );
  end if;

  return result_id;
end;
$function$;
