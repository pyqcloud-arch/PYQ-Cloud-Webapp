import { authorizeAppUser } from "../../../../lib/supabase/user-server";
import { adminResponse } from "../../../../lib/supabase/admin-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request) {
  const auth = await authorizeAppUser(request);
  if (auth.error) return auth.error;

  const [{ data: payments, error: paymentError }, { data: membership, error: membershipError }] = await Promise.all([
    auth.database.from("payments")
      .select("id,amount_paise,currency,status,method,paid_at,created_at,razorpay_order_id,razorpay_payment_id,payload,membership:memberships!payments_membership_id_fkey(plan:membership_plans!memberships_plan_id_fkey(name,period))")
      .eq("user_id", auth.profileId).order("created_at", { ascending: false }).limit(20),
    auth.database.from("memberships")
      .select("id,status,starts_at,ends_at,created_at,plan:membership_plans!memberships_plan_id_fkey(name,period)")
      .eq("user_id", auth.profileId).eq("status", "active")
      .gt("ends_at", new Date().toISOString()).order("ends_at", { ascending: false }).limit(1).maybeSingle(),
  ]);
  if (paymentError || membershipError) return adminResponse({ error: "Could not load your membership details." }, 500);

  return adminResponse({ payments: payments || [], membership: membership || null });
}
