import crypto from "crypto";
import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

export const runtime = "nodejs";

function addPeriod(date, period) {
  const end = new Date(date);
  if (period === "quarterly") end.setMonth(end.getMonth() + 3);
  else if (period === "yearly") end.setFullYear(end.getFullYear() + 1);
  else end.setMonth(end.getMonth() + 1);
  return end;
}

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

  let event;
  try { event = JSON.parse(rawBody); } catch { return NextResponse.json({ error: "Invalid webhook payload." }, { status: 400 }); }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const secretKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !secretKey) return NextResponse.json({ error: "Database is not configured." }, { status: 503 });
  const database = createClient(url, secretKey, { auth: { autoRefreshToken: false, persistSession: false } });
  const payment = event.payload?.payment?.entity;

  // One-time order checkout: reconcile the payment and membership from Razorpay's event.
  if (payment?.order_id) {
    const { data: membership, error: lookupError } = await database.from("memberships")
      .select("id,user_id,plan_id,plans:plan_id(period,amount_paise)")
      .eq("razorpay_order_id", payment.order_id).maybeSingle();
    if (lookupError) return NextResponse.json({ error: "Could not load membership." }, { status: 500 });
    if (!membership) return NextResponse.json({ received: true });

    const captured = event.event === "payment.captured" || payment.status === "captured";
    const failed = event.event === "payment.failed";
    const now = new Date();
    if (captured && payment.amount === membership.plans?.amount_paise && payment.currency === "INR") {
      const { error: paymentError } = await database.from("payments").upsert({
        user_id: membership.user_id,
        membership_id: membership.id,
        razorpay_payment_id: payment.id,
        razorpay_order_id: payment.order_id,
        amount_paise: payment.amount,
        currency: payment.currency,
        status: "captured",
        method: payment.method || null,
        payload: event,
        paid_at: new Date((payment.created_at || Math.floor(now.getTime() / 1000)) * 1000).toISOString(),
      }, { onConflict: "razorpay_payment_id" });
      if (paymentError) return NextResponse.json({ error: "Could not save payment." }, { status: 500 });

      const { data: priorMembership, error: priorMembershipError } = await database.from("memberships").select("ends_at")
        .eq("user_id", membership.user_id).eq("status", "active").neq("id", membership.id)
        .gt("ends_at", now.toISOString()).order("ends_at", { ascending: false }).limit(1).maybeSingle();
      if (priorMembershipError) return NextResponse.json({ error: "Could not load current membership." }, { status: 500 });
      const start = membership.status === "active" && membership.ends_at && new Date(membership.ends_at) > now
        ? new Date(membership.ends_at)
        : priorMembership?.ends_at && new Date(priorMembership.ends_at) > now ? new Date(priorMembership.ends_at) : now;
      const end = addPeriod(start, membership.plans?.period);
      const { error: membershipError } = await database.from("memberships").update({
        status: "active", starts_at: start.toISOString(), ends_at: end.toISOString(), updated_at: now.toISOString(),
      }).eq("id", membership.id);
      if (membershipError) return NextResponse.json({ error: "Payment saved but membership activation failed." }, { status: 500 });
    } else if (failed) {
      await database.from("memberships").update({ status: "failed", updated_at: now.toISOString() }).eq("id", membership.id);
      if (payment?.id) await database.from("payments").upsert({
        user_id: membership.user_id, membership_id: membership.id,
        razorpay_payment_id: payment.id, razorpay_order_id: payment.order_id,
        amount_paise: payment.amount || 0, currency: payment.currency || "INR",
        status: payment.status || "failed", method: payment.method || null, payload: event,
      }, { onConflict: "razorpay_payment_id" });
    }
    return NextResponse.json({ received: true });
  }

  // Keep the existing subscription webhook handling for any legacy subscriptions.
  const subscription = event.payload?.subscription?.entity;
  const subscriptionId = subscription?.id || payment?.subscription_id;
  if (!subscriptionId) return NextResponse.json({ received: true });
  const status = event.event?.includes("cancelled") ? "cancelled"
    : event.event?.includes("halted") ? "halted"
    : event.event?.includes("pending") ? "pending"
    : event.event?.includes("completed") ? "completed"
    : event.event?.includes("charged") || event.event?.includes("activated") ? "active"
    : "pending";
  await database.from("memberships").update({ status, updated_at: new Date().toISOString() }).eq("razorpay_subscription_id", subscriptionId);
  if (payment?.id) await database.from("payments").upsert({
    razorpay_payment_id: payment.id,
    razorpay_subscription_id: subscriptionId,
    amount_paise: payment.amount || 0,
    currency: payment.currency || "INR",
    status: payment.status || status,
    method: payment.method || null,
    payload: event,
    paid_at: payment.status === "captured" ? new Date().toISOString() : null,
  }, { onConflict: "razorpay_payment_id" });
  return NextResponse.json({ received: true });
}
