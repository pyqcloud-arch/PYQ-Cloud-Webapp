// Persisted membership state is a UI hint. Protected server operations and
// Supabase RLS still verify the subscription against the database.
export const MEMBERSHIP_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const MEMBERSHIP_CACHE_FREE_AGE_MS = 2 * 60 * 1000;

export function membershipCacheExpiry(membership, access, now = Date.now()) {
  if (access?.eligible) {
    const endsAt = membership?.ends_at ? Date.parse(membership.ends_at) : NaN;
    if (!Number.isFinite(endsAt) || endsAt <= now) return now;
    return Math.min(endsAt, now + MEMBERSHIP_CACHE_MAX_AGE_MS);
  }
  return now + MEMBERSHIP_CACHE_FREE_AGE_MS;
}
