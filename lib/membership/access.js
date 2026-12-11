export function getMembershipAccess(membership, now = Date.now()) {
  if (!membership) return { eligible: false, status: "free", plan: null, endsAt: null };
  const status = String(membership.status || "").toLowerCase();
  const startsAt = membership.starts_at ? Date.parse(membership.starts_at) : 0;
  const endsAt = membership.ends_at ? Date.parse(membership.ends_at) : Infinity;
  const hasPlan = Boolean(membership.plan_id || membership.plan?.id);
  const eligible = status === "active" && hasPlan && Number.isFinite(startsAt) && startsAt <= now && endsAt > now;
  return {
    eligible,
    status: eligible ? "active" : !hasPlan ? "unpaid" : status === "active" && endsAt <= now ? "expired" : status === "active" && startsAt > now ? "pending" : status || "inactive",
    plan: membership.plan || null,
    endsAt: membership.ends_at || null,
  };
}
