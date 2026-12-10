import crypto from "crypto";
import { authorizeAppUser } from "../../../../lib/supabase/user-server";
import { adminResponse } from "../../../../lib/supabase/admin-server";

export const runtime = "nodejs";

export async function POST(request) {
  const auth = await authorizeAppUser(request);
  if (auth.error) return auth.error;
  let body;
  try { body = await request.json(); } catch { return adminResponse({ error: "Provide payment details." }, 400); }

  const subscriptionId = body?.razorpay_subscription_id;
  const paymentId = body?.razorpay_payment_id;
  const signature = body?.razorpay_signature;
  const secret = process.env.RAZORPAY_KEY_SECRET;
  if (!subscriptionId || !paymentId || !signature || !secret) return adminResponse({ error: "Payment details are incomplete." }, 400);

  const expected = crypto.createHmac("sha256", secret).update(`${paymentId}|${subscriptionId}`).digest("hex");
  if (expected.length !== signature.length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) {
    return adminResponse({ error: "Razorpay payment signature verification failed." }, 400);
  }

  const { data: membership, error } = await auth.database.from("memberships").select("id,plan_id,plans:plan_id(period)").eq("razorpay_subscription_id", subscriptionId).eq("user_id", auth.profileId).maybeSingle();
  if (error || !membership) return adminResponse({ error: "Could not find the membership for this payment." }, 404);

  const period = membership.plans?.period;
  const now = new Date();
  const endsAt = new Date(now);
  if (period === "quarterly") endsAt.setMonth(endsAt.getMonth() + 3);
  else if (period === "yearly") endsAt.setFullYear(endsAt.getFullYear() + 1);
  else endsAt.setMonth(endsAt.getMonth() + 1);

  await auth.database.from("memberships").update({
    status: "active",
    starts_at: now.toISOString(),
    ends_at: endsAt.toISOString(),
    updated_at: now.toISOString(),
  }).eq("id", membership.id);

  await auth.database.from("payments").upsert({
    user_id: auth.profileId,
    membership_id: membership.id,
    razorpay_payment_id: paymentId,
    razorpay_subscription_id: subscriptionId,
    amount_paise: 0,
    currency: "INR",
    status: "paid",
    payload: body,
    paid_at: now.toISOString(),
  }, { onConflict: "razorpay_payment_id" });

  return adminResponse({ verified: true, endsAt: endsAt.toISOString() });
}
