-- Backfill order payments in the existing membership_payments table.
-- No new payment table is created here.
alter table public.membership_payments
  add column if not exists plan_id uuid references public.membership_plans (id) on delete set null,
  add column if not exists plan_key text,
  add column if not exists paid_at timestamptz,
  add column if not exists created_at timestamptz not null default now();

-- Tie pending and completed Razorpay orders to their owning user and plan.
update public.membership_payments as payment
set user_id = membership.user_id,
    plan_id = coalesce(payment.plan_id, membership.plan_id),
    plan_key = coalesce(payment.plan_key, plan.period)
from public.memberships as membership
join public.membership_plans as plan on plan.id = membership.plan_id
where payment.razorpay_order_id = membership.razorpay_order_id
  and (payment.user_id is distinct from membership.user_id
    or payment.plan_id is distinct from membership.plan_id
    or payment.plan_key is distinct from plan.period);

-- Recalculate active membership dates for captured payments. This is an
-- idempotent repair: an already active membership with dates is left intact.
with captured_orders as (
  select distinct on (membership.id)
    membership.id as membership_id,
    membership.user_id,
    plan.period,
    plan.interval,
    coalesce(payment.paid_at, payment.created_at, now()) as paid_at
  from public.memberships as membership
  join public.membership_plans as plan on plan.id = membership.plan_id
  join public.membership_payments as payment on payment.razorpay_order_id = membership.razorpay_order_id
  where lower(payment.status) in ('captured', 'success', 'paid')
  order by membership.id, coalesce(payment.paid_at, payment.created_at) desc
), calculated as (
  select *,
    paid_at + make_interval(months => case period
      when 'quarterly' then 3
      when 'yearly' then 12
      else interval
    end) as period_ends_at
  from captured_orders
)
update public.memberships as membership
set status = 'active',
    starts_at = calculated.paid_at,
    ends_at = calculated.period_ends_at,
    updated_at = now()
from calculated
where membership.id = calculated.membership_id
  and (membership.status is distinct from 'active'
    or membership.starts_at is null
    or membership.ends_at is null);
