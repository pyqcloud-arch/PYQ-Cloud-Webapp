function addMonths(date, months) {
  const result = new Date(date);
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, lastDay));
  return result;
}

function throwDatabaseError(action, error) {
  const failure = new Error(`${action}: ${error.message}`);
  failure.code = error.code;
  throw failure;
}

export async function persistCapturedMembershipPayment({ database, userId, order, payment }) {
  if (!order?.id || !payment?.id || order.id !== payment.order_id || payment.status !== "captured") {
    throw new Error("Razorpay order and captured payment do not match.");
  }
  if (String(order.notes?.user_id || "") !== String(userId)) {
    throw new Error("Razorpay order does not belong to this user.");
  }

  const planId = order.notes?.plan_id;
  if (!planId) throw new Error("Razorpay order does not contain a membership plan.");
  const { data: plan, error: planError } = await database
    .from("membership_plans")
    .select("id,period,interval,amount_paise")
    .eq("id", planId)
    .maybeSingle();
  if (planError) throwDatabaseError("Could not load membership plan", planError);
  if (!plan || !["monthly", "quarterly", "yearly"].includes(plan.period)) {
    throw new Error("Razorpay order references an unavailable membership plan.");
  }
  if (!Number.isSafeInteger(plan.amount_paise) || !Number.isSafeInteger(plan.interval)
    || order.amount !== plan.amount_paise || payment.amount !== plan.amount_paise
    || order.currency !== "INR" || payment.currency !== "INR") {
    throw new Error("Razorpay payment amount does not match the membership plan.");
  }

  const paidAt = new Date(Number(payment.created_at) * 1000);
  if (!Number.isFinite(paidAt.getTime())) throw new Error("Razorpay payment timestamp is invalid.");

  const { error: paymentError } = await database.from("membership_payments").upsert({
    user_id: userId,
    razorpay_order_id: order.id,
    razorpay_payment_id: payment.id,
    plan_key: plan.period,
    amount_paise: payment.amount,
    currency: payment.currency,
    status: payment.status,
    paid_at: paidAt.toISOString(),
  }, { onConflict: "razorpay_order_id" });
  if (paymentError) throwDatabaseError("Could not save membership payment", paymentError);

  const { data: membership, error: membershipQueryError } = await database
    .from("memberships")
    .select("starts_at,expires_at")
    .eq("user_id", userId)
    .maybeSingle();
  if (membershipQueryError) throwDatabaseError("Could not load current membership", membershipQueryError);

  const months = plan.period === "yearly" ? 12 : plan.interval;
  const calculatedEnd = addMonths(paidAt, months);
  const existingEnd = membership?.expires_at ? new Date(membership.expires_at) : null;
  const endsAt = existingEnd && Number.isFinite(existingEnd.getTime()) && existingEnd > calculatedEnd
    ? existingEnd
    : calculatedEnd;
  const existingStart = membership?.starts_at ? new Date(membership.starts_at) : null;
  const startsAt = existingStart && Number.isFinite(existingStart.getTime()) && existingEnd > paidAt
    ? existingStart
    : paidAt;
  const now = new Date().toISOString();

  const { error: membershipError } = await database.from("memberships").upsert({
    user_id: userId,
    plan_id: plan.id,
    plan_key: plan.period,
    status: "active",
    starts_at: startsAt.toISOString(),
    ends_at: endsAt.toISOString(),
    expires_at: endsAt.toISOString(),
    updated_at: now,
  }, { onConflict: "user_id" });
  if (membershipError) throwDatabaseError("Could not activate membership", membershipError);

  return { endsAt: endsAt.toISOString() };
}
