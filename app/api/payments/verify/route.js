import crypto from "crypto";
import { authorizeAppUser } from "../../../../lib/supabase/user-server";
import { adminResponse } from "../../../../lib/supabase/admin-server";
import { getRazorpay } from "../../../../lib/razorpay/server";

export const runtime = "nodejs";

export async function POST(request) {
  const auth = await authorizeAppUser(request);
  if (auth.error) return auth.error;
  let body;
  try { body = await request.json(); } catch { return adminResponse({ error: "Provide payment details." }, 400); }

  const orderId = body?.razorpay_order_id;
  const paymentId = body?.razorpay_payment_id;
  const signature = body?.razorpay_signature;
  const secret = process.env.RAZORPAY_KEY_SECRET;
  if (!orderId || !paymentId || !signature || !secret) return adminResponse({ error: "Payment details are incomplete." }, 400);

  const expected = crypto.createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");
  if (expected.length !== signature.length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) {
    return adminResponse({ error: "Razorpay payment signature verification failed." }, 400);
  }

  let { data: membership, error } = await auth.database.from("memberships")
    .select("id,plan_id,status,starts_at,ends_at,plans:membership_plans!memberships_plan_id_fkey(period,amount_paise)")
    .eq("razorpay_order_id", orderId).eq("user_id", auth.profileId).maybeSingle();
  if (error) return adminResponse({ error: "Could not find the membership for this payment.", detail: error.message, code: error.code }, 500);

  if (!membership) {
    try {
      const order = await getRazorpay().orders.fetch(orderId);
      const notes = order.notes || {};
      if (notes.user_id !== auth.profileId || !notes.plan_id) {
        return adminResponse({ error: "This Razorpay order is not linked to your account." }, 404);
      }
      const { data: plan, error: planError } = await auth.database.from("membership_plans")
        .select("id,period,amount_paise").eq("id", notes.plan_id).maybeSingle();
      if (planError || !plan) return adminResponse({ error: "Could not find the selected plan in Supabase.", detail: planError?.message }, 500);
      const { data: recoveredMembership, error: recoverError } = await auth.database.from("memberships").insert({
        user_id: auth.profileId, plan_id: plan.id, razorpay_order_id: orderId, status: "pending",
      }).select("id,plan_id,status,starts_at,ends_at").single();
      if (recoverError) return adminResponse({ error: "Could not create the membership record in Supabase.", detail: recoverError.message, code: recoverError.code }, 500);
      membership = { ...recoveredMembership, plans: plan };
    } catch (recoveryError) {
      return adminResponse({ error: "Could not recover the Supabase membership for this Razorpay order.", detail: recoveryError?.error?.description || recoveryError?.message }, 500);
    }
  }

  let payment;
  try {
    payment = await getRazorpay().payments.fetch(paymentId);
  } catch {
    return adminResponse({ error: "Could not verify this Razorpay payment." }, 400);
  }
  if (payment.order_id !== orderId || payment.amount !== membership.plans?.amount_paise || payment.currency !== "INR") {
    return adminResponse({ error: "Razorpay payment does not match the selected plan." }, 400);
  }
  if (payment.status === "authorized") {
    try {
      payment = await getRazorpay().payments.capture(paymentId, membership.plans.amount_paise, "INR");
    } catch {
      return adminResponse({ error: "Payment was authorized but could not be captured." }, 400);
    }
  }
  if (payment.status !== "captured") {
    return adminResponse({ error: "Razorpay payment is not captured for the selected plan." }, 400);
  }

  const now = new Date();
  const [{ data: priorMembership, error: priorMembershipError }, { data: selectedPlan, error: selectedPlanError }] = await Promise.all([
    auth.database.from("memberships").select("starts_at,ends_at")
      .eq("user_id", auth.profileId).eq("status", "active").neq("id", membership.id)
      .gt("ends_at", now.toISOString()).order("ends_at", { ascending: false }).limit(1).maybeSingle(),
    auth.database.from("membership_plans").select("name,period").eq("id", membership.plan_id).maybeSingle(),
  ]);
  if (priorMembershipError || selectedPlanError) return adminResponse({ error: "Payment verified, but membership details could not be loaded." }, 500);
  const startsAt = membership.status === "active" && membership.ends_at && new Date(membership.ends_at) > now
    ? new Date(membership.ends_at)
    : priorMembership?.ends_at && new Date(priorMembership.ends_at) > now ? new Date(priorMembership.ends_at) : now;
  const endsAt = new Date(startsAt);
  if (membership.plans?.period === "quarterly") endsAt.setMonth(endsAt.getMonth() + 3);
  else if (membership.plans?.period === "yearly") endsAt.setFullYear(endsAt.getFullYear() + 1);
  else endsAt.setMonth(endsAt.getMonth() + 1);

  const { error: paymentSaveError } = await auth.database.from("payments").upsert({
    user_id: auth.profileId,
    membership_id: membership.id,
    razorpay_payment_id: paymentId,
    razorpay_order_id: orderId,
    amount_paise: payment.amount,
    currency: payment.currency,
    status: payment.status,
    method: payment.method || null,
    payload: body,
    paid_at: now.toISOString(),
  }, { onConflict: "razorpay_payment_id" });
  if (paymentSaveError) return adminResponse({ error: "Payment was captured, but could not be saved in Supabase.", detail: paymentSaveError.message, code: paymentSaveError.code }, 500);

  const { error: membershipUpdateError } = await auth.database.from("memberships").update({
    status: "active",
    starts_at: startsAt.toISOString(),
    ends_at: endsAt.toISOString(),
    updated_at: now.toISOString(),
  }).eq("id", membership.id);
  if (membershipUpdateError) return adminResponse({ error: "Payment verified, but membership could not be activated." }, 500);

  return adminResponse({ verified: true, endsAt: endsAt.toISOString(), planName: selectedPlan?.name || "Premium" });
}
