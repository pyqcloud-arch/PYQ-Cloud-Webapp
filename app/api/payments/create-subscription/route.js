import { authorizeAppUser } from "../../../../lib/supabase/user-server";
import { getRazorpay } from "../../../../lib/razorpay/server";
import { adminResponse } from "../../../../lib/supabase/admin-server";

export const runtime = "nodejs";

export async function POST(request) {
  const auth = await authorizeAppUser(request);
  if (auth.error) return auth.error;
  let body;
  try { body = await request.json(); } catch { return adminResponse({ error: "Provide a plan." }, 400); }
  if (!body?.planId) return adminResponse({ error: "Choose a membership plan." }, 400);

  const { data: plan, error } = await auth.database.from("membership_plans").select("*").eq("id", body.planId).eq("active", true).maybeSingle();
  if (error || !plan) return adminResponse({ error: "This membership plan is unavailable." }, 404);

  try {
    const razorpay = getRazorpay();
    const order = await razorpay.orders.create({
      amount: plan.amount_paise,
      currency: "INR",
      receipt: `membership_${auth.profileId}_${Date.now()}`.slice(0, 40),
      notes: { user_id: auth.profileId, plan_id: plan.id, period: plan.period },
    });
    const { data: membership, error: membershipError } = await auth.database.from("memberships").insert({
      user_id: auth.profileId,
      plan_id: plan.id,
      razorpay_order_id: order.id,
      status: "pending",
    }).select("id").single();
    if (membershipError) throw new Error("Payment order was created but could not be saved.");

    return adminResponse({
      orderId: order.id,
      membershipId: membership.id,
      keyId: process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID,
      planName: plan.name,
      amountPaise: plan.amount_paise,
      user: {
        name: auth.profile.full_name || auth.user.name || "",
        email: auth.user.email || "",
        contact: auth.user.phone || "",
      },
    });
  } catch (error) {
    return adminResponse({ error: error.error?.description || error.message || "Could not create the Razorpay subscription." }, 500);
  }
}
