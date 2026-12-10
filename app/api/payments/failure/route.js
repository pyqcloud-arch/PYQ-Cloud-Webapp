import { authorizeAppUser } from "../../../../lib/supabase/user-server";
import { adminResponse } from "../../../../lib/supabase/admin-server";
import { getRazorpay } from "../../../../lib/razorpay/server";

export const runtime = "nodejs";

export async function POST(request) {
  const auth = await authorizeAppUser(request);
  if (auth.error) return auth.error;
  let body;
  try { body = await request.json(); } catch { return adminResponse({ error: "Payment order is required." }, 400); }
  if (typeof body?.orderId !== "string" || !body.orderId) return adminResponse({ error: "Payment order is required." }, 400);

  try {
    const order = await getRazorpay().orders.fetch(body.orderId);
    if (String(order.notes?.user_id || "") !== String(auth.profileId)) return adminResponse({ error: "Payment order does not belong to this user." }, 403);
    const { error } = await auth.database.from("membership_payments").update({
      status: "failed",
      ...(typeof body.paymentId === "string" ? { razorpay_payment_id: body.paymentId } : {}),
    }).eq("user_id", auth.profileId).eq("razorpay_order_id", body.orderId).eq("status", "pending");
    if (error) throw error;
    return adminResponse({ updated: true });
  } catch (error) {
    console.error("[payments/failure] Could not mark payment as failed", { code: error.code, message: error.message });
    return adminResponse({ error: "Could not update the payment status." }, 500);
  }
}
