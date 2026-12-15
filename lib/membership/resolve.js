const successfulPaymentStatuses = new Set(["paid", "captured", "success"]);

export function resolveActivePaidMembership(memberships = [], payments = [], plans = [], now = Date.now()) {
  const plansById = new Map(plans.map((plan) => [plan.id, plan]));
  const membership = memberships.find((membership) => {
    if (String(membership.status || "").toLowerCase() !== "active" || !membership.plan_id) return false;
    const startsAt = membership.starts_at ? Date.parse(membership.starts_at) : 0;
    const endsAt = membership.ends_at ? Date.parse(membership.ends_at) : Infinity;
    if (!Number.isFinite(startsAt) || startsAt > now || endsAt <= now) return false;
    return payments.some((payment) => payment.plan_id === membership.plan_id
      && successfulPaymentStatuses.has(String(payment.status || "").toLowerCase())
      && (!membership.starts_at || !payment.paid_at || Date.parse(payment.paid_at) >= startsAt));
  });
  return membership ? { ...membership, plan: plansById.get(membership.plan_id) || null } : null;
}
