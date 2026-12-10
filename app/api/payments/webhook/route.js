import crypto from "crypto";
import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getRazorpay } from "../../../../lib/razorpay/server";
import { persistCapturedMembershipPayment } from "../../../../lib/payments/membership-payment";

export const runtime = "nodejs";

function validSignature(secret, rawBody, signature) {
  if (typeof signature !== "string" || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest();
  const received = Buffer.from(signature, "hex");
  return received.length === expected.length && crypto.timingSafeEqual(expected, received);
}

export async function POST(request) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "Razorpay webhook is not configured." }, { status: 503 });
  const signature = request.headers.get("x-razorpay-signature");
  const rawBody = await request.text();
  if (!signature) return NextResponse.json({ error: "Missing webhook signature." }, { status: 400 });
  if (!validSignature(secret, rawBody, signature)) {
    return NextResponse.json({ error: "Webhook signature verification failed." }, { status: 400 });
  }

  let event;
  try { event = JSON.parse(rawBody); } catch { return NextResponse.json({ error: "Invalid webhook payload." }, { status: 400 }); }
  if (!event || typeof event !== "object") return NextResponse.json({ error: "Invalid webhook payload." }, { status: 400 });
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const secretKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (["payment.failed", "order.paid", "payment.captured"].includes(event.event) && (!url || !secretKey)) {
    return NextResponse.json({ error: "Database is not configured." }, { status: 503 });
  }
  if (event.event === "payment.failed") {
    const failedPayment = event.payload?.payment?.entity;
    if (!failedPayment?.id || !failedPayment?.order_id) return NextResponse.json({ error: "Failed payment details are missing." }, { status: 500 });
    try {
      const razorpay = getRazorpay();
      const order = await razorpay.orders.fetch(failedPayment.order_id);
      const userId = order.notes?.user_id;
      if (!userId) return NextResponse.json({ error: "Payment order has no user identity." }, { status: 500 });
      const { error } = await createClient(url, secretKey, { auth: { autoRefreshToken: false, persistSession: false } })
        .from("membership_payments").update({ status: "failed", razorpay_payment_id: failedPayment.id })
        .eq("user_id", userId).eq("razorpay_order_id", failedPayment.order_id).eq("status", "pending");
      if (error) throw error;
      return NextResponse.json({ received: true });
    } catch (error) {
      console.error("[payments/webhook] Could not save failed payment", { code: error.code, message: error.message });
      return NextResponse.json({ error: "Could not save failed payment status." }, { status: 500 });
    }
  }
  if (!["order.paid", "payment.captured"].includes(event.event)) {
    return NextResponse.json({ received: true });
  }

  const database = createClient(url, secretKey, { auth: { autoRefreshToken: false, persistSession: false } });

  const webhookPayment = event.payload?.payment?.entity;
  if (!webhookPayment?.id || !webhookPayment?.order_id) {
    return NextResponse.json({ error: "Captured payment details are missing from the webhook." }, { status: 500 });
  }

  try {
    const razorpay = getRazorpay();
    const [order, payment] = await Promise.all([
      razorpay.orders.fetch(webhookPayment.order_id),
      razorpay.payments.fetch(webhookPayment.id),
    ]);
    if (payment.order_id !== order.id || payment.status !== "captured") {
      return NextResponse.json({ error: "Razorpay payment is not captured for this order." }, { status: 500 });
    }

    await persistCapturedMembershipPayment({
      database,
      userId: order.notes?.user_id,
      order,
      payment,
    });
    return NextResponse.json({ received: true });
  } catch (error) {
    console.error("[payments/webhook] Captured payment persistence or activation failed", {
      code: error.code,
      message: error.error?.description || error.message,
    });
    return NextResponse.json({ error: "Could not save the captured membership payment." }, { status: 500 });
  }
}
