-- Idempotent Razorpay refund ledger and full-refund enrollment reconciliation.
-- This migration adds webhook handling only; it never issues refunds.
create table if not exists public.commerce_refunds (
 id uuid primary key default gen_random_uuid(),
 order_id uuid not null references public.commerce_orders(id) on delete restrict,
 provider public.commerce_payment_provider not null,
 provider_event_id text not null,
 provider_refund_reference text not null,
 provider_payment_reference text not null,
 amount_minor bigint not null,
 currency text not null,
 status text not null default 'processed',
 payload jsonb,
 processed_at timestamptz not null default now(),
 created_at timestamptz not null default now(),
 constraint commerce_refunds_event_key unique(provider,provider_event_id),
 constraint commerce_refunds_amount_positive check(amount_minor>0),
 constraint commerce_refunds_currency check(currency ~ '^[A-Z]{3}$'),
 constraint commerce_refunds_status check(status='processed')
);
create index if not exists commerce_refunds_order_idx on public.commerce_refunds(order_id,processed_at desc);
alter table public.commerce_refunds enable row level security;
revoke all on public.commerce_refunds from anon,authenticated,public;
grant select,insert,update,delete on public.commerce_refunds to service_role;

create or replace function public.record_processed_commerce_refund(
 target_order uuid,payment_provider public.commerce_payment_provider,
 provider_event_id text,provider_refund_reference text,provider_payment_reference text,
 amount_minor bigint,currency text,payload jsonb default null
) returns uuid language plpgsql security definer set search_path='' as $$
declare order_row public.commerce_orders; refund_row_id uuid; refunded_total bigint; existing_refund public.commerce_refunds;
begin
 if payment_provider <> 'razorpay'::public.commerce_payment_provider then raise exception 'Unsupported refund provider'; end if;
 if nullif(trim(provider_event_id),'') is null or nullif(trim(provider_refund_reference),'') is null or nullif(trim(provider_payment_reference),'') is null then raise exception 'Refund identifiers are required'; end if;
 if amount_minor<=0 then raise exception 'Refund amount must be positive'; end if;
 select * into order_row from public.commerce_orders where id=target_order for update;
 if order_row.id is null then raise exception 'Order not found'; end if;
 if order_row.provider<>payment_provider or order_row.provider_payment_reference<>provider_payment_reference then raise exception 'Refund does not match the captured payment'; end if;
 if order_row.status not in ('paid'::public.commerce_order_status,'refunded'::public.commerce_order_status) then raise exception 'Refund cannot be applied before payment capture'; end if;
 if upper(currency)<>order_row.currency then raise exception 'Refund currency does not match the order'; end if;
 insert into public.commerce_refunds(order_id,provider,provider_event_id,provider_refund_reference,provider_payment_reference,amount_minor,currency,payload)
 values(order_row.id,payment_provider,trim(provider_event_id),trim(provider_refund_reference),trim(provider_payment_reference),amount_minor,upper(currency),payload)
 on conflict(provider,provider_event_id) do nothing returning id into refund_row_id;
 if refund_row_id is null then
   select * into existing_refund from public.commerce_refunds
   where provider=payment_provider and provider_event_id=trim(provider_event_id)
   for update;
   if existing_refund.id is null
      or existing_refund.order_id<>order_row.id
      or existing_refund.provider_refund_reference<>trim(provider_refund_reference)
      or existing_refund.provider_payment_reference<>trim(provider_payment_reference)
      or existing_refund.amount_minor<>amount_minor
      or existing_refund.currency<>upper(currency) then
     raise exception 'Refund event ID was already used with different refund details';
   end if;
   return order_row.id;
 end if;
 select coalesce(sum(r.amount_minor),0) into refunded_total from public.commerce_refunds r where r.order_id=order_row.id and r.status='processed';
 if refunded_total>order_row.total_minor then raise exception 'Cumulative refunds exceed the captured order amount'; end if;
 if refunded_total=order_row.total_minor then
   update public.commerce_orders set status='refunded'::public.commerce_order_status where id=order_row.id and status='paid'::public.commerce_order_status;
   update public.enrollments set status='cancelled'::public.enrollment_status,updated_at=now()
   where student_id=order_row.student_id and batch_id=order_row.batch_id and status='active'::public.enrollment_status and source='payment:razorpay';
 end if;
 return order_row.id;
end;
$$;
revoke all on function public.record_processed_commerce_refund(uuid,public.commerce_payment_provider,text,text,text,bigint,text,jsonb) from public,anon,authenticated;
grant execute on function public.record_processed_commerce_refund(uuid,public.commerce_payment_provider,text,text,text,bigint,text,jsonb) to service_role;
