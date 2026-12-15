import { authorizeAppUser } from "../../../lib/supabase/user-server";
import { adminResponse } from "../../../lib/supabase/admin-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function GET(request) {
  const auth = await authorizeAppUser(request);
  if (auth.error) return auth.error;

  const { data, error } = await auth.database.from("bookmarks")
    .select("question_id,created_at,questions(prompt,subject)")
    .eq("user_id", auth.profileId)
    .order("created_at", { ascending: false });
  if (error) {
    console.error("[bookmarks] Could not load bookmark rows", { code: error.code, message: error.message });
    return adminResponse({ error: "Could not load your bookmarks." }, 500);
  }
  return adminResponse({ bookmarks: data || [] });
}

export async function POST(request) {
  const auth = await authorizeAppUser(request);
  if (auth.error) return auth.error;

  let body;
  try { body = await request.json(); } catch { return adminResponse({ error: "Provide a valid question ID." }, 400); }
  const questionId = String(body?.questionId || "");
  if (!uuidPattern.test(questionId)) return adminResponse({ error: "This question cannot be bookmarked." }, 400);

  const { error } = await auth.database.from("bookmarks")
    .upsert({ user_id: auth.profileId, question_id: questionId }, { onConflict: "user_id,question_id", ignoreDuplicates: true });
  if (error) {
    console.error("[bookmarks] Could not save bookmark", { code: error.code, message: error.message });
    return adminResponse({ error: "Could not save this bookmark." }, 500);
  }
  return adminResponse({ saved: true });
}

export async function DELETE(request) {
  const auth = await authorizeAppUser(request);
  if (auth.error) return auth.error;

  let body;
  try { body = await request.json(); } catch { return adminResponse({ error: "Provide a valid question ID." }, 400); }
  const questionId = String(body?.questionId || "");
  if (!uuidPattern.test(questionId)) return adminResponse({ error: "This question cannot be removed from bookmarks." }, 400);

  const { error } = await auth.database.from("bookmarks")
    .delete()
    .eq("user_id", auth.profileId)
    .eq("question_id", questionId);
  if (error) {
    console.error("[bookmarks] Could not remove bookmark", { code: error.code, message: error.message });
    return adminResponse({ error: "Could not remove this bookmark." }, 500);
  }
  return adminResponse({ saved: false });
}
