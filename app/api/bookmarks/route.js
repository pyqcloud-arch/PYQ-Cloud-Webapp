import { authorizeAppUser } from "../../../lib/supabase/user-server";
import { adminResponse } from "../../../lib/supabase/admin-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const questionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function GET(request) {
  const auth = await authorizeAppUser(request);
  if (auth.error) return auth.error;

  const { data, error } = await auth.database
    .from("bookmarks")
    .select("question_id, created_at, questions(prompt, subject)")
    .eq("user_id", auth.profileId)
    .order("created_at", { ascending: false });

  if (error) {
    console.error("Could not load user bookmarks", { code: error.code });
    return adminResponse({ error: "Could not load bookmarks. Please refresh and try again." }, 500);
  }

  return adminResponse({ bookmarks: data || [] });
}

export async function POST(request) {
  const auth = await authorizeAppUser(request);
  if (auth.error) return auth.error;

  let body;
  try { body = await request.json(); }
  catch { return adminResponse({ error: "Provide a valid bookmark request." }, 400); }

  const questionId = String(body?.questionId || "");
  if (!questionIdPattern.test(questionId)) {
    return adminResponse({ error: "This question is not linked to the question bank." }, 400);
  }
  if (typeof body?.saved !== "boolean") {
    return adminResponse({ error: "Choose whether to save or remove this bookmark." }, 400);
  }

  const query = body.saved
    ? auth.database.from("bookmarks").upsert(
      { user_id: auth.profileId, question_id: questionId },
      { onConflict: "user_id,question_id", ignoreDuplicates: true },
    )
    : auth.database.from("bookmarks").delete()
      .eq("user_id", auth.profileId)
      .eq("question_id", questionId);
  const { error } = await query;

  if (error) {
    console.error("Could not save user bookmark", { code: error.code });
    return adminResponse({ error: "Could not sync this bookmark. Please try again." }, 500);
  }

  return adminResponse({ saved: body.saved });
}
