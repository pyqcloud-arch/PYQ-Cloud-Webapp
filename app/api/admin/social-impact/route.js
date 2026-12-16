import { adminResponse, authorizeAdmin } from "../../../../lib/supabase/admin-server";
import { normalizeSocialImpact, validateSocialImpact, SOCIAL_IMPACT_RECEIPT_BUCKET } from "../../../../lib/social-impact/schema";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const receiptPaths = (settings) => (settings?.donations || []).flatMap((record) => (record.receipts || []).map((receipt) => receipt.path));

export async function GET(request) {
  const auth = await authorizeAdmin(request);
  if (auth.error) return auth.error;
  const { data, error } = await auth.database.from("app_settings").select("value").eq("key", "social_impact").maybeSingle();
  if (error) return adminResponse({ error: "Could not load Social Impact content from Supabase." }, 500);
  return adminResponse(normalizeSocialImpact(data?.value));
}

export async function PUT(request) {
  const auth = await authorizeAdmin(request);
  if (auth.error) return auth.error;
  let body;
  try { body = await request.json(); } catch { return adminResponse({ error: "Provide valid Social Impact settings." }, 400); }
  const validation = validateSocialImpact(body);
  if (validation.error) return adminResponse({ error: validation.error }, 400);
  const { data: previous, error: readError } = await auth.database.from("app_settings").select("value").eq("key", "social_impact").maybeSingle();
  if (readError) return adminResponse({ error: "Could not verify the saved Social Impact data." }, 500);
  const settings = validation.value;
  const { error } = await auth.database.from("app_settings").upsert({ key: "social_impact", value: settings, updated_at: new Date().toISOString() }, { onConflict: "key" });
  if (error) {
    console.error("[admin/social-impact] Could not save settings", { code: error.code });
    return adminResponse({ error: "Could not save Social Impact content to Supabase." }, 500);
  }
  const kept = new Set(receiptPaths(settings));
  const removed = receiptPaths(normalizeSocialImpact(previous?.value)).filter((path) => !kept.has(path));
  if (removed.length) {
    const { error: removeError } = await auth.database.storage.from(SOCIAL_IMPACT_RECEIPT_BUCKET).remove(removed);
    if (removeError) console.error("[admin/social-impact] Could not remove an unused receipt", { message: removeError.message });
  }
  return adminResponse({ saved: true, settings });
}
