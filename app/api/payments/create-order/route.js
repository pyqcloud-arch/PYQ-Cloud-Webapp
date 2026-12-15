import { randomUUID } from "crypto";
import { authorizeAppUser } from "../../../../lib/supabase/user-server";
import { getRazorpay } from "../../../../lib/razorpay/server";
import { adminResponse } from "../../../../lib/supabase/admin-server";
import { resolveActivePaidMembership } from "../../../../lib/membership/resolve";

export const runtime = "nodejs";

export async function POST(request) {
  const auth = await authorizeAppUser(request);
  if (auth.error) return auth.error;

  let body;
  try { body = await request.json(); } catch { return adminResponse({ error: "Choose a membership plan." }, 400); }
  if (!body?.planId) return adminResponse({ error: "Choose a membership plan." }, 400);

  const [{ data: memberships, error: membershipError }, { data: payments, error: paymentsError }] = await Promise.all([
    auth.database.from("memberships")
      .select("id,status,starts_at,ends_at,plan_id,created_at")
      .eq("user_id", auth.profileId)
      .order("created_at", { ascending: false }).limit(10),
    auth.database.from("membership_payments")
      .select("plan_id,status,paid_at")
      .eq("user_id", auth.profileId)
      .in("status", ["paid", "captured", "success"])
      .order("paid_at", { ascending: false }).limit(50),
  ]);
  if (membershipError || paymentsError) {
    console.error("[payments/create-order] Could not verify existing membership", {
      membershipCode: membershipError?.code,
      paymentsCode: paymentsError?.code,
    });
    return adminResponse({ error: "Could not verify your current membership. Refresh membership status and try again." }, 503);
  }
  const membershipPlanIds = [...new Set((memberships || []).map((item) => item.plan_id).filter(Boolean))];
  let existingPlans = [];
  if (membershipPlanIds.length) {
    const { data, error } = await auth.database.from("membership_plans").select("id,name,period")
      .in("id", membershipPlanIds);
    if (error) {
      console.error("[payments/create-order] Could not load current membership plan", { code: error.code });
      return adminResponse({ error: "Could not verify your current membership. Refresh membership status and try again." }, 503);
    }
    existingPlans = data || [];
  }
  const activeMembership = resolveActivePaidMembership(memberships || [], payments || [], existingPlans);
  if (activeMembership) {
    const planName = activeMembership.plan?.name || activeMembership.plan_key || "current";
    return adminResponse({ error: `You are already subscribed to the ${planName} plan.`, alreadySubscribed: true, planName }, 409);
  }

  const { data: plan, error: planError } = await auth.database
    .from("membership_plans")
    .select("id,name,period,interval,amount_paise,active")
    .eq("id", body.planId)
    .eq("active", true)
    .maybeSingle();
  if (planError) {
    console.error("[payments/create-order] Could not load membership plan", { code: planError.code, message: planError.message });
    return adminResponse({ error: "Could not load this membership plan." }, 500);
  }
  if (!plan) return adminResponse({ error: "This membership plan is unavailable." }, 404);
  if (!Number.isSafeInteger(plan.amount_paise) || plan.amount_paise < 100) {
    return adminResponse({ error: "This membership plan has an invalid amount." }, 400);
  }

  try {
    const razorpay = getRazorpay();
    const order = await razorpay.orders.create({
      amount: plan.amount_paise,
      currency: "INR",
      receipt: `membership_${randomUUID().replace(/-/g, "").slice(0, 28)}`,
      notes: {
        user_id: auth.profileId,
        plan_id: plan.id,
        plan_key: plan.period === "monthly" ? "Monthly" : plan.period === "quarterly" ? "Quarterly" : "Yearly",
      },
    });

    const { error: paymentError } = await auth.database.from("membership_payments").upsert({
      user_id: auth.profileId,
      plan_id: plan.id,
      razorpay_order_id: order.id,
      plan_key: plan.period === "monthly" ? "Monthly" : plan.period === "quarterly" ? "Quarterly" : "Yearly",
      amount_paise: plan.amount_paise,
      currency: "INR",
      status: "pending",
    }, { onConflict: "razorpay_order_id" });
    if (paymentError) {
      console.error("[payments/create-order] Could not save Razorpay order", { code: paymentError.code, message: paymentError.message });
      return adminResponse({ error: "Could not save the payment order. Please try again." }, 500);
    }

    return adminResponse({
      orderId: order.id,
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
    console.error("[payments/create-order] Razorpay order creation failed", {
      code: error.code,
      message: error.error?.description || error.message,
    });
    return adminResponse({ error: error.error?.description || "Could not create the Razorpay order." }, 500);
  }
}
