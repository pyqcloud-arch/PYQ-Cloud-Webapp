create table if not exists public.membership_plans (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  period text not null check (period in ('monthly', 'quarterly', 'yearly')),
  interval integer not null check (interval > 0),
  amount_paise integer not null check (amount_paise >= 100),
  description text not null default '',
  razorpay_plan_id text,
  active boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (period)
);

create table if not exists public.memberships (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  plan_id uuid references public.membership_plans (id) on delete set null,
  razorpay_subscription_id text unique,
  status text not null default 'pending',
  starts_at timestamptz,
  ends_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.payments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.profiles (id) on delete set null,
  membership_id uuid references public.memberships (id) on delete set null,
  razorpay_payment_id text unique,
  razorpay_subscription_id text,
  amount_paise integer not null,
  currency text not null default 'INR',
  status text not null,
  method text,
  payload jsonb not null default '{}'::jsonb,
  paid_at timestamptz,
  created_at timestamptz not null default now()
);

alter table public.membership_plans enable row level security;
alter table public.memberships enable row level security;
alter table public.payments enable row level security;

grant select on public.membership_plans to anon, authenticated;
grant select on public.memberships, public.payments to authenticated;
grant select, insert, update on public.membership_plans, public.memberships, public.payments to service_role;

drop policy if exists "Active membership plans are public" on public.membership_plans;
create policy "Active membership plans are public"
  on public.membership_plans
  for select to anon, authenticated
  using (active = true);

drop policy if exists "Users view their own memberships" on public.memberships;
create policy "Users view their own memberships"
  on public.memberships
  for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users view their own payments" on public.payments;
create policy "Users view their own payments"
  on public.payments
  for select to authenticated
  using ((select auth.uid()) = user_id);
