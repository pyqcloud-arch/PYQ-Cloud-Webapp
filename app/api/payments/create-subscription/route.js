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
  if (!plan.razorpay_plan_id) return adminResponse({ error: "This plan has not been synced to Razorpay." }, 503);

  try {
    const razorpay = getRazorpay();
    const subscription = await razorpay.subscriptions.create({
      plan_id: plan.razorpay_plan_id,
      total_count: plan.period === "yearly" ? 10 : 120,
      customer_notify: 1,
      quantity: 1,
      notes: { user_id: auth.profileId, plan_id: plan.id },
    });
    const { data: membership, error: membershipError } = await auth.database.from("memberships").insert({
      user_id: auth.profileId,
      plan_id: plan.id,
      razorpay_subscription_id: subscription.id,
      status: "pending",
    }).select("id").single();
    if (membershipError) throw new Error("Subscription was created but could not be saved.");

    return adminResponse({
      subscriptionId: subscription.id,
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
