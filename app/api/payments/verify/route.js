import crypto from "crypto";
import { authorizeAppUser } from "../../../../lib/supabase/user-server";
import { adminResponse } from "../../../../lib/supabase/admin-server";
import { getRazorpay } from "../../../../lib/razorpay/server";
import { persistCapturedMembershipPayment } from "../../../../lib/payments/membership-payment";

export const runtime = "nodejs";

function validSignature(secret, orderId, paymentId, signature) {
  if (typeof signature !== "string" || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = crypto.createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest();
  const received = Buffer.from(signature, "hex");
  return received.length === expected.length && crypto.timingSafeEqual(expected, received);
}

export async function POST(request) {
  const auth = await authorizeAppUser(request);
  if (auth.error) return auth.error;
  let body;
  try { body = await request.json(); } catch { return adminResponse({ error: "Provide payment details." }, 400); }

  const orderId = body?.razorpay_order_id || body?.order_id;
  const paymentId = body?.razorpay_payment_id;
  const signature = body?.razorpay_signature || body?.signature;
  const secret = process.env.RAZORPAY_KEY_SECRET;
  if (typeof orderId !== "string" || typeof paymentId !== "string" || !signature || !secret) {
    return adminResponse({ error: "Payment details are incomplete." }, 400);
  }
  if (!validSignature(secret, orderId, paymentId, signature)) {
    return adminResponse({ error: "Razorpay payment signature verification failed." }, 400);
  }

  try {
    const razorpay = getRazorpay();
    const [order, payment] = await Promise.all([
      razorpay.orders.fetch(orderId),
      razorpay.payments.fetch(paymentId),
    ]);
    if (payment.order_id !== orderId) return adminResponse({ error: "Payment does not match this order." }, 400);
    if (payment.status !== "captured") return adminResponse({ error: "Payment has not been captured yet." }, 409);

    const result = await persistCapturedMembershipPayment({
      database: auth.database,
      userId: auth.profileId,
      order,
      payment,
    });
    return adminResponse({ verified: true, endsAt: result.endsAt });
  } catch (error) {
    console.error("[payments/verify] Payment verified but persistence or activation failed", {
      code: error.code,
      message: error.error?.description || error.message,
    });
    return adminResponse({ error: "Payment was received, but its record or membership could not be saved. Please contact support." }, 500);
  }
}
