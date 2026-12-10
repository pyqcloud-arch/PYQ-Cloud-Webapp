export async function persistCapturedMembershipPayment({ database, userId, order, payment }) {
  if (!userId || !order?.id || !payment?.id || order.id !== payment.order_id || payment.status !== "captured") {
    throw new Error("Razorpay order and captured payment do not match.");
  }
  if (String(order.notes?.user_id || "") !== String(userId)) throw new Error("Razorpay order does not belong to this user.");
  const planId = order.notes?.plan_id;
  if (!planId) throw new Error("Razorpay order does not contain a membership plan.");

  const { data: plan, error: planError } = await database.from("membership_plans")
    .select("id,period,interval,amount_paise,active").eq("id", planId).maybeSingle();
  if (planError) throw new Error(`Could not load membership plan: ${planError.message}`);
  if (!plan || !["monthly", "quarterly", "yearly"].includes(plan.period)) throw new Error("Razorpay order references an unavailable plan.");
  if (!Number.isSafeInteger(order.amount) || order.amount !== payment.amount
    || order.currency !== "INR" || payment.currency !== "INR") throw new Error("Razorpay payment amount does not match the membership plan.");
  const paidAt = new Date(Number(payment.created_at) * 1000);
  if (!Number.isFinite(paidAt.getTime())) throw new Error("Razorpay payment timestamp is invalid.");

  const { data, error } = await database.rpc("activate_membership_payment", {
    p_user_id: userId,
    p_plan_id: plan.id,
    p_plan_key: plan.period === "monthly" ? "Monthly" : plan.period === "quarterly" ? "Quarterly" : "Yearly",
    p_amount_paise: payment.amount,
    p_currency: payment.currency,
    p_razorpay_order_id: order.id,
    p_razorpay_payment_id: payment.id,
    p_payment_status: "captured",
    p_paid_at: paidAt.toISOString(),
  });
  if (error) throw new Error(`Could not record payment and activate membership: ${error.message}`);
  const result = Array.isArray(data) ? data[0] : data;
  if (!result?.ends_at) throw new Error("Database did not confirm membership activation.");
  return { endsAt: result.ends_at, membershipId: result.membership_id };
}
