import { adminResponse, authorizeAdmin } from "../../../../lib/supabase/admin-server";
import { getRazorpay } from "../../../../lib/razorpay/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const periodConfig = {
  monthly: { period: "monthly", interval: 1 },
  quarterly: { period: "monthly", interval: 3 },
  yearly: { period: "yearly", interval: 1 },
};

export async function GET(request) {
  const auth = await authorizeAdmin(request);
  if (auth.error) return auth.error;
  const { data, error } = await auth.database.from("membership_plans").select("*").order("sort_order", { ascending: true });
  if (error) return adminResponse({ error: "Could not load membership plans." }, 500);
  return adminResponse({ plans: data || [] });
}

export async function POST(request) {
  const auth = await authorizeAdmin(request);
  if (auth.error) return auth.error;
  let body;
  try { body = await request.json(); } catch { return adminResponse({ error: "Provide valid plan details." }, 400); }

  const name = String(body?.name || "").trim();
  const period = String(body?.period || "").toLowerCase();
  const amountRupees = Number(body?.amount);
  const description = String(body?.description || "").trim();
  const active = body?.active !== false;
  const sortOrder = Number.isInteger(Number(body?.sort_order)) ? Number(body.sort_order) : 0;
  const config = periodConfig[period];
  if (!name || !config || !Number.isFinite(amountRupees) || amountRupees < 1 || amountRupees > 100000) {
    return adminResponse({ error: "Enter a plan name, period, and a valid amount." }, 400);
  }

  let razorpayPlan;
  try {
    const razorpay = getRazorpay();
    razorpayPlan = await razorpay.plans.create({
      period: config.period,
      interval: config.interval,
      item: {
        name,
        amount: Math.round(amountRupees * 100),
        currency: "INR",
        description,
      },
      notes: { source: "PYQ Cloud admin", period },
    });
  } catch (error) {
    console.error("[admin/plans] Razorpay plan creation failed", {
      message: error instanceof Error ? error.message : String(error),
      statusCode: error?.statusCode,
      code: error?.error?.code || error?.code,
      description: error?.error?.description || error?.description,
    });
    return adminResponse({
      error: error?.error?.description || error?.message || "Could not create the Razorpay plan.",
    }, 500);
  }

  const plan = {
    name,
    period,
    interval: config.interval,
    amount_paise: Math.round(amountRupees * 100),
    description,
    razorpay_plan_id: razorpayPlan.id,
    active,
    sort_order: sortOrder,
    updated_at: new Date().toISOString(),
  };
  const { data, error } = await auth.database.from("membership_plans").upsert(plan, { onConflict: "period" }).select().single();
  if (error) {
    console.error("[admin/plans] Supabase membership_plans upsert failed", {
      code: error.code,
      message: error.message,
      details: error.details,
      hint: error.hint,
    });
    return adminResponse({ error: "Razorpay plan was created, but it could not be saved in Supabase." }, 500);
  }

  return adminResponse({ saved: true, plan: data });
}

export async function PATCH(request) {
  const auth = await authorizeAdmin(request);
  if (auth.error) return auth.error;
  let body;
  try { body = await request.json(); } catch { return adminResponse({ error: "Provide valid plan details." }, 400); }
  if (!body?.id) return adminResponse({ error: "Plan ID is required." }, 400);
  const updates = {
    active: body.active === true,
    sort_order: Number.isInteger(Number(body.sort_order)) ? Number(body.sort_order) : 0,
    updated_at: new Date().toISOString(),
  };
  const { data, error } = await auth.database.from("membership_plans").update(updates).eq("id", body.id).select().single();
  if (error) return adminResponse({ error: "Could not update the membership plan." }, 500);
  return adminResponse({ saved: true, plan: data });
}
