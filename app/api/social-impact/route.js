import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { normalizeSocialImpact, SOCIAL_IMPACT_RECEIPT_BUCKET } from "../../../lib/social-impact/schema";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  const headers = { "Cache-Control": "no-store" };
  if (!url || !key) return NextResponse.json({ error: "Social Impact content service is not configured." }, { status: 503, headers });
  try {
    const database = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
    const { data, error } = await database.from("app_settings").select("value").eq("key", "social_impact").maybeSingle();
    if (error) throw error;
    const settings = normalizeSocialImpact(data?.value);
    const receiptPaths = [...new Set(settings.donations.flatMap((record) => record.receipts.map((receipt) => receipt.path)))];
    const { data: signedReceipts, error: signedError } = receiptPaths.length
      ? await database.storage.from(SOCIAL_IMPACT_RECEIPT_BUCKET).createSignedUrls(receiptPaths, 60 * 60)
      : { data: [], error: null };
    if (signedError) console.error("[social-impact] Could not sign one or more receipt links", { message: signedError.message });
    const signedByPath = new Map((signedReceipts || []).map((item) => [item.path, item.signedUrl || ""]));
    const donations = settings.donations.map((record) => ({
      ...record,
      receipts: record.receipts.map((receipt) => ({ name: receipt.name, contentType: receipt.contentType, size: receipt.size, url: signedByPath.get(receipt.path) || "" })),
    }));
    return NextResponse.json({ ...settings, donations }, { headers });
  } catch (error) {
    console.error("[social-impact] Could not load content", error);
    return NextResponse.json({ error: "Could not load Social Impact content." }, { status: 503, headers });
  }
}
