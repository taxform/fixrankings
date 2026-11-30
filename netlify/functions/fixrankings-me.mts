// Me — GET /app/api/me
// User + subscription + accessActive, as the frontend expects:
// { user: { email }, subscription: { plan, status, trialEndsAt,
//   currentPeriodEnd }, accessActive }. NOT gated (a locked user must
// still be able to read their own status to see the paywall).
// Env: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY.

import {
  ERR,
  getAdminClient,
  getAuthedUser,
  getSubscription,
  isAccessActive,
  jsonResponse,
  logSafe,
  publicSubscription,
  safeErrorTag,
} from "./fixrankings-shared.mts";

export default async (req: Request): Promise<Response> => {
  if (req.method !== "GET") return ERR.methodNotAllowed();
  const user = await getAuthedUser(req);
  if (!user) return ERR.unauthorized();
  try {
    const admin = getAdminClient();
    const row = await getSubscription(admin, user.id);
    const pub = publicSubscription(row);
    return jsonResponse(200, {
      user: { email: user.email },
      subscription: {
        plan: pub.plan,
        status: pub.status,
        trialEndsAt: pub.trialEndsAt,
        currentPeriodEnd: pub.currentPeriodEnd,
      },
      accessActive: pub.accessActive,
    });
  } catch (err) {
    logSafe("me_error", safeErrorTag(err));
    return ERR.unavailable();
  }
};
