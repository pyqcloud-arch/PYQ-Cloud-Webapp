import crypto from "crypto";
import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

export const runtime = "nodejs";

export async function POST(request) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "Razorpay webhook is not configured." }, { status: 503 });
  const signature = request.headers.get("x-razorpay-signature");
  const rawBody = await request.text();
  if (!signature) return NextResponse.json({ error: "Missing webhook signature." }, { status: 400 });
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  if (expected.length !== signature.length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) {
    return NextResponse.json({ error: "Webhook signature verification failed." }, { status: 400 });
  }

  const event = JSON.parse(rawBody);
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const secretKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !secretKey) return NextResponse.json({ error: "Database is not configured." }, { status: 503 });
  const database = createClient(url, secretKey, { auth: { autoRefreshToken: false, persistSession: false } });
  const entity = event.payload?.subscription?.entity || event.payload?.payment?.entity;
  const subscriptionId = entity?.subscription_id || entity?.id;
  if (!subscriptionId) return NextResponse.json({ received: true });

  const status = event.event?.includes("cancelled") ? "cancelled"
    : event.event?.includes("halted") ? "halted"
    : event.event?.includes("pending") ? "pending"
    : event.event?.includes("completed") ? "completed"
    : event.event?.includes("charged") || event.event?.includes("activated") ? "active"
    : "pending";

  await database.from("memberships").update({ status, updated_at: new Date().toISOString() }).eq("razorpay_subscription_id", subscriptionId);

  const payment = event.payload?.payment?.entity;
  if (payment?.id) {
    await database.from("payments").upsert({
      razorpay_payment_id: payment.id,
      razorpay_subscription_id: subscriptionId,
      amount_paise: payment.amount || 0,
      currency: payment.currency || "INR",
      status: payment.status || status,
      method: payment.method || null,
      payload: event,
      paid_at: payment.status === "captured" ? new Date().toISOString() : null,
    }, { onConflict: "razorpay_payment_id" });
  }
  return NextResponse.json({ received: true });
}
