-- Extend the existing membership_payments table. This migration deliberately
-- does not create a payment table; it expects the project's existing table.
alter table public.membership_payments
  add column if not exists plan_id uuid references public.membership_plans (id) on delete set null,
  add column if not exists plan_key text,
  add column if not exists amount_paise integer,
  add column if not exists currency text not null default 'INR',
  add column if not exists status text not null default 'pending',
  add column if not exists razorpay_order_id text,
  add column if not exists razorpay_payment_id text,
  add column if not exists paid_at timestamptz,
  add column if not exists created_at timestamptz not null default now();

create unique index if not exists membership_payments_razorpay_order_id_uidx
  on public.membership_payments (razorpay_order_id);
create unique index if not exists membership_payments_razorpay_payment_id_uidx
  on public.membership_payments (razorpay_payment_id);
create index if not exists membership_payments_user_created_idx
  on public.membership_payments (user_id, created_at desc);

create or replace function public.activate_membership_payment(
  p_user_id uuid,
  p_plan_id uuid,
  p_plan_key text,
  p_amount_paise integer,
  p_currency text,
  p_razorpay_order_id text,
  p_razorpay_payment_id text,
  p_payment_status text,
  p_paid_at timestamptz
)
returns table (membership_id uuid, ends_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_plan public.membership_plans%rowtype;
  v_membership public.memberships%rowtype;
  v_existing public.membership_payments%rowtype;
  v_start timestamptz;
  v_end timestamptz;
  v_months integer;
begin
  if p_payment_status <> 'captured' or p_currency <> 'INR' or p_amount_paise < 100 then
    raise exception 'Invalid captured membership payment';
  end if;
  if p_user_id is null or p_plan_id is null or p_razorpay_order_id is null or p_razorpay_payment_id is null then
    raise exception 'Required payment identity is missing';
  end if;

  -- Serialize webhook and browser verification for this account.
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));

  select * into v_plan from public.membership_plans where id = p_plan_id;
  -- Existing production CHECK requires title case billing-period keys.
  if not found or initcap(v_plan.period) <> p_plan_key then
    raise exception 'Payment does not match an active membership plan';
  end if;

  select * into v_existing from public.membership_payments
  where razorpay_order_id = p_razorpay_order_id for update;
  if found and v_existing.status = 'captured' then
    select * into v_membership from public.memberships where user_id = p_user_id;
    if not found then raise exception 'Captured payment has no activated membership'; end if;
    return query select v_membership.id, v_membership.ends_at;
    return;
  end if;

  select * into v_membership from public.memberships where user_id = p_user_id for update;
  v_months := case v_plan.period when 'yearly' then 12 when 'quarterly' then 3 else v_plan.interval end;
  if found and v_membership.ends_at > p_paid_at then
    v_start := coalesce(v_membership.starts_at, p_paid_at);
    v_end := v_membership.ends_at + make_interval(months => v_months);
  else
    v_start := p_paid_at;
    v_end := p_paid_at + make_interval(months => v_months);
  end if;

  if v_membership.id is null then
    insert into public.memberships(user_id, plan_id, status, starts_at, ends_at, updated_at)
    values (p_user_id, p_plan_id, 'active', v_start, v_end, now())
    returning * into v_membership;
  else
    update public.memberships set plan_id = p_plan_id, status = 'active', starts_at = v_start,
      ends_at = v_end, updated_at = now()
    where id = v_membership.id returning * into v_membership;
  end if;

  insert into public.membership_payments(
    user_id, plan_id, plan_key, amount_paise, currency, status,
    razorpay_order_id, razorpay_payment_id, paid_at, created_at
  ) values (
    p_user_id, p_plan_id, initcap(v_plan.period), p_amount_paise, p_currency, 'captured',
    p_razorpay_order_id, p_razorpay_payment_id, p_paid_at, now()
  )
  on conflict (razorpay_order_id)
  do update set user_id = excluded.user_id, plan_id = excluded.plan_id,
    plan_key = excluded.plan_key, amount_paise = excluded.amount_paise,
    currency = excluded.currency, status = excluded.status,
    razorpay_payment_id = excluded.razorpay_payment_id, paid_at = excluded.paid_at;

  return query select v_membership.id, v_membership.ends_at;
end;
$$;

revoke all on function public.activate_membership_payment(uuid, uuid, text, integer, text, text, text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.activate_membership_payment(uuid, uuid, text, integer, text, text, text, text, timestamptz) to service_role;
