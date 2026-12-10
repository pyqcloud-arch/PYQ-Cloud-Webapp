alter table public.memberships
  add column if not exists razorpay_order_id text unique;

alter table public.membership_payments
  add column if not exists razorpay_order_id text;

alter table public.membership_plans
  drop constraint if exists membership_plans_period_key;
