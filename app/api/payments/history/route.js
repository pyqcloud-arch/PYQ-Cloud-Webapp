import { authorizeAppUser } from "../../../../lib/supabase/user-server";
import { adminResponse } from "../../../../lib/supabase/admin-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request) {
  const auth = await authorizeAppUser(request);
  if (auth.error) return auth.error;

  const [{ data: payments, error: paymentError }, { data: membership, error: membershipError }] = await Promise.all([
    auth.database.from("membership_payments")
      .select("id,user_id,plan_id,plan_key,amount_paise,currency,status,paid_at,created_at,razorpay_order_id,razorpay_payment_id")
      .eq("user_id", auth.profileId).order("created_at", { ascending: false }).limit(20),
    auth.database.from("memberships")
      .select("id,status,starts_at,ends_at,plan_id")
      .eq("user_id", auth.profileId).eq("status", "active")
      .gt("ends_at", new Date().toISOString()).order("ends_at", { ascending: false }).limit(1).maybeSingle(),
  ]);
  if (paymentError || membershipError) {
    console.error("[payments/history] Database query failed", {
      paymentCode: paymentError?.code, paymentMessage: paymentError?.message,
      membershipCode: membershipError?.code, membershipMessage: membershipError?.message,
    });
    return adminResponse({ error: "Could not load your membership details." }, 500);
  }
  const planIds = [...new Set([membership?.plan_id, ...(payments || []).map((payment) => payment.plan_id)].filter(Boolean))];
  let plansById = {};
  if (planIds.length) {
    const { data: plans, error: plansError } = await auth.database.from("membership_plans")
      .select("id,name,period").in("id", planIds);
    if (plansError) {
      console.error("[payments/history] Could not load plan labels", { code: plansError.code, message: plansError.message });
      return adminResponse({ error: "Could not load your membership plan details." }, 500);
    }
    plansById = Object.fromEntries((plans || []).map((plan) => [plan.id, plan]));
  }
  return adminResponse({
    payments: (payments || []).map((payment) => ({ ...payment, plan: plansById[payment.plan_id] || null })),
    membership: membership ? { ...membership, plan: plansById[membership.plan_id] || null } : null,
  });
}
