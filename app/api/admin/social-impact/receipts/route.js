import { randomUUID } from "node:crypto";
import { adminResponse, authorizeAdmin } from "../../../../../lib/supabase/admin-server";
import { SOCIAL_IMPACT_RECEIPT_BUCKET, SOCIAL_IMPACT_RECEIPT_MAX_BYTES, SOCIAL_IMPACT_RECEIPT_TYPES } from "../../../../../lib/social-impact/schema";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request) {
  const auth = await authorizeAdmin(request);
  if (auth.error) return auth.error;
  let form;
  try { form = await request.formData(); } catch { return adminResponse({ error: "Choose a PDF receipt to upload." }, 400); }
  const file = form.get("file");
  if (!file || typeof file === "string" || typeof file.arrayBuffer !== "function") return adminResponse({ error: "Choose a receipt file." }, 400);
  if (!SOCIAL_IMPACT_RECEIPT_TYPES.includes(file.type)) return adminResponse({ error: "Only PDF receipts are supported. You may also add a Google Drive share link." }, 400);
  if (!file.size || file.size > SOCIAL_IMPACT_RECEIPT_MAX_BYTES) return adminResponse({ error: "Receipt files must be smaller than 4 MB." }, 400);
  const safeName = file.name.normalize("NFKD").replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(-120) || "receipt";
  const path = `social-impact/${Date.now()}-${randomUUID()}-${safeName}`;
  const { error } = await auth.database.storage.from(SOCIAL_IMPACT_RECEIPT_BUCKET).upload(path, Buffer.from(await file.arrayBuffer()), {
    contentType: file.type,
    cacheControl: "3600",
    upsert: false,
  });
  if (error) {
    console.error("[admin/social-impact] Receipt upload failed", { message: error.message });
    return adminResponse({ error: "Could not upload this receipt. Check that the Social Impact receipt bucket migration has been applied." }, 500);
  }
  return adminResponse({ receipt: { path, name: safeName, contentType: file.type, size: file.size } }, 201);
}

export async function DELETE(request) {
  const auth = await authorizeAdmin(request);
  if (auth.error) return auth.error;
  let body;
  try { body = await request.json(); } catch { return adminResponse({ error: "Provide the receipt file path." }, 400); }
  const path = typeof body?.path === "string" ? body.path : "";
  if (!path.startsWith("social-impact/") || path.includes("..") || path.startsWith("/")) return adminResponse({ error: "Receipt path is invalid." }, 400);
  const { error } = await auth.database.storage.from(SOCIAL_IMPACT_RECEIPT_BUCKET).remove([path]);
  if (error) return adminResponse({ error: "Could not delete the Social Impact receipt." }, 500);
  return adminResponse({ deleted: true });
}
