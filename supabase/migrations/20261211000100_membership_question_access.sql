-- Restrict direct question-bank reads to active paid members and admins.
-- This restrictive policy intersects existing permissive policies without
-- replacing or weakening them. Review live pg_policies before applying.

create or replace function public.current_app_has_active_membership()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.memberships as membership
    join public.membership_plans as plan on plan.id = membership.plan_id
    where membership.user_id = (select public.current_app_user_id())
      and membership.status = 'active'
      and (membership.starts_at is null or membership.starts_at <= now())
      and (membership.ends_at is null or membership.ends_at > now())
      and exists (
        select 1 from public.membership_payments as payment
        where payment.user_id = membership.user_id
          and payment.plan_id = membership.plan_id
          and payment.status = 'paid'
      )
  );
$$;

revoke all on function public.current_app_has_active_membership() from public, anon;
grant execute on function public.current_app_has_active_membership() to authenticated;

create policy "Active members can read questions"
  on public.questions
  as restrictive
  for select to authenticated
  using (
    (select public.current_app_has_active_membership())
    or exists (
      select 1 from public.profiles as profile
      where profile.id = (select public.current_app_user_id())
        and profile.role = 'admin'
    )
  );

-- Anonymous question reads bypass membership entirely, so remove only that grant.
revoke select on public.questions from anon;
