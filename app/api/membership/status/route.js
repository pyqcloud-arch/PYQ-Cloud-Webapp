import { authorizeAppUser } from "../../../../lib/supabase/user-server";
import { adminResponse } from "../../../../lib/supabase/admin-server";
import { getCurrentMembership } from "../../../../lib/membership/access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request) {
  const auth = await authorizeAppUser(request);
  if (auth.error) return auth.error;

  try {
    const membership = await getCurrentMembership(auth.database, auth.profileId);
    return adminResponse({ active: Boolean(membership), membership });
  } catch (error) {
    console.error("[membership/status] Could not verify membership", error);
    return adminResponse({ error: "Could not verify your membership right now." }, 503);
  }
}
