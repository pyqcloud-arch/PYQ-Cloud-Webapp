function addMonths(date, months) {
  const result = new Date(date);
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, lastDay));
  return result;
}

export async function persistCapturedMembershipPayment({ database, userId, order, payment }) {
  if (!userId || !order?.id || !payment?.id || order.id !== payment.order_id || payment.status !== "captured") {
    throw new Error("Razorpay order and captured payment do not match.");
  }
  if (String(order.notes?.user_id || "") !== String(userId)) throw new Error("Razorpay order does not belong to this user.");

  const planId = order.notes?.plan_id;
  if (!planId) throw new Error("Razorpay order does not contain a membership plan.");
  const { data: plan, error: planError } = await database.from("membership_plans")
    .select("id,name,period,interval,amount_paise,active").eq("id", planId).maybeSingle();
  if (planError) throw new Error(`Could not load membership plan: ${planError.message}`);
  if (!plan || !["monthly", "quarterly", "yearly"].includes(plan.period)) throw new Error("Razorpay order references an unavailable membership plan.");
  if (!Number.isSafeInteger(plan.amount_paise) || order.amount !== plan.amount_paise || payment.amount !== plan.amount_paise
    || order.currency !== "INR" || payment.currency !== "INR") throw new Error("Razorpay payment amount does not match the membership plan.");

  const paidAt = new Date(Number(payment.created_at) * 1000);
  if (!Number.isFinite(paidAt.getTime())) throw new Error("Razorpay payment timestamp is invalid.");
  const { data: existingMembership, error: membershipReadError } = await database.from("memberships")
    .select("id,starts_at,ends_at,plan_id").eq("user_id", userId).maybeSingle();
  if (membershipReadError) throw new Error(`Could not load current membership: ${membershipReadError.message}`);

  const months = plan.period === "yearly" ? 12 : plan.period === "quarterly" ? 3 : plan.interval;
  const previousEnd = existingMembership?.ends_at ? new Date(existingMembership.ends_at) : null;
  const extendsCurrent = previousEnd && Number.isFinite(previousEnd.getTime()) && previousEnd > paidAt;
  const startsAt = extendsCurrent && existingMembership.starts_at ? new Date(existingMembership.starts_at) : paidAt;
  const endsAt = addMonths(extendsCurrent ? previousEnd : paidAt, months);
  const membershipId = existingMembership?.id;
  let membershipQuery = membershipId
    ? database.from("memberships").update({ plan_id: plan.id, status: "active", starts_at: startsAt.toISOString(), ends_at: endsAt.toISOString(), updated_at: new Date().toISOString() }).eq("id", membershipId)
    : database.from("memberships").insert({ user_id: userId, plan_id: plan.id, razorpay_order_id: order.id, status: "active", starts_at: startsAt.toISOString(), ends_at: endsAt.toISOString() });
  const { data: membership, error: membershipError } = await membershipQuery.select("id").single();
  if (membershipError) throw new Error(`Could not activate membership: ${membershipError.message}`);

  const { error: paymentError } = await database.from("payments").upsert({
    user_id: userId,
    membership_id: membership.id,
    razorpay_order_id: order.id,
    razorpay_payment_id: payment.id,
    amount_paise: payment.amount,
    currency: payment.currency,
    status: "captured",
    method: payment.method || null,
    payload: { plan_id: plan.id, plan_key: plan.period },
    paid_at: paidAt.toISOString(),
  }, { onConflict: "razorpay_order_id" });
  if (paymentError) throw new Error(`Could not save membership payment: ${paymentError.message}`);

  return { endsAt: endsAt.toISOString(), membershipId: membership.id, planName: plan.name };
}
