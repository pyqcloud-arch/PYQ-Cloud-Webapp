export async function getCurrentMembership(database, userId, now = new Date()) {
  const nowIso = now.toISOString();
  const { data: rows, error } = await database.from("memberships")
    .select("id,status,starts_at,ends_at,plan_id")
    .eq("user_id", userId)
    .eq("status", "active")
    .gt("ends_at", nowIso)
    .order("ends_at", { ascending: false })
    .limit(10);
  if (error) throw new Error(`Could not check membership status: ${error.message}`);

  const membership = (rows || []).find((row) => {
    const endsAt = row.ends_at ? new Date(row.ends_at) : null;
    const startsAt = row.starts_at ? new Date(row.starts_at) : null;
    return endsAt && Number.isFinite(endsAt.getTime()) && endsAt > now
      && (!startsAt || (Number.isFinite(startsAt.getTime()) && startsAt <= now));
  });
  if (!membership) return null;

  let plan = null;
  if (membership.plan_id) {
    const { data, error: planError } = await database.from("membership_plans")
      .select("id,name,period")
      .eq("id", membership.plan_id)
      .maybeSingle();
    if (planError) throw new Error(`Could not load membership plan: ${planError.message}`);
    plan = data || null;
  }

  return { ...membership, plan };
}
