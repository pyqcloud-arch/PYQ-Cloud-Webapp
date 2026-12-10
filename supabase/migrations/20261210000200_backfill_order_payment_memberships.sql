-- Attach existing Razorpay order payments to their membership/user rows so
-- existing successful payments are visible in the account history and plan.
update public.payments as payment
set user_id = membership.user_id,
    membership_id = membership.id
from public.memberships as membership
where payment.razorpay_order_id = membership.razorpay_order_id
  and (payment.user_id is distinct from membership.user_id
    or payment.membership_id is distinct from membership.id);

-- Repair membership state for already captured payments. The expiry is based
-- on the payment time and selected catalog plan period.
with captured_orders as (
  select distinct on (membership.id)
    membership.id as membership_id,
    membership.user_id,
    plan.name as plan_name,
    plan.period,
    coalesce(payment.paid_at, payment.created_at, now()) as paid_at
  from public.memberships as membership
  join public.membership_plans as plan on plan.id = membership.plan_id
  join public.payments as payment on payment.razorpay_order_id = membership.razorpay_order_id
  where payment.status = 'captured'
  order by membership.id, coalesce(payment.paid_at, payment.created_at) desc
), calculated as (
  select *,
    case period
      when 'quarterly' then paid_at + interval '3 months'
      when 'yearly' then paid_at + interval '1 year'
      else paid_at + interval '1 month'
    end as period_ends_at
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
