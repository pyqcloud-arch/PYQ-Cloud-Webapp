import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

export const dynamic = "force-dynamic";

export async function GET() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const secretKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !secretKey) return NextResponse.json({ error: "Membership plans are not configured." }, { status: 503 });
  const database = createClient(url, secretKey, { auth: { autoRefreshToken: false, persistSession: false } });
  const { data, error } = await database.from("membership_plans").select("id,name,period,interval,amount_paise,description,sort_order").eq("active", true).order("sort_order", { ascending: true });
  if (error) return NextResponse.json({ error: "Could not load membership plans." }, { status: 500 });
  return NextResponse.json({ plans: data || [] });
}
