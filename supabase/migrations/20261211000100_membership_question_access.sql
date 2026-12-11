-- Keep the existing question bank and restrict its rows to authenticated
-- active members and admins. No new tables are created by this migration.
create or replace function public.can_read_question_bank()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.profiles as profile
    where profile.id = public.current_app_user_id()
      and profile.role = 'admin'
  ) or exists (
    select 1
    from public.memberships as membership
    where membership.user_id = public.current_app_user_id()
      and membership.status = 'active'
      and (membership.starts_at is null or membership.starts_at <= now())
      and membership.ends_at > now()
  );
$$;

revoke all on function public.can_read_question_bank() from public, anon;
grant execute on function public.can_read_question_bank() to authenticated;

drop policy if exists "Questions are readable by everyone" on public.questions;
drop policy if exists "Active members and admins can read questions" on public.questions;
create policy "Active members and admins can read questions"
  on public.questions
  for select to authenticated
  using ((select public.can_read_question_bank()));
