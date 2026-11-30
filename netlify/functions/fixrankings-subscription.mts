// Subscription status — GET /.netlify/functions/fixrankings-subscription
// (also reachable as /app/api/subscription)
//
// Returns the caller's subscription status, trial days left, and the
// accessActive boolean every gated feature must check. The access decision
// lives in isAccessActive() in fixrankings-shared.mts and is shared by
// every function in this folder — there is exactly one definition of
// "can this user audit?", and it grants on status "active" or a live trial.
//
// Response shape:
//   { subscribed, accessActive, plan, status, trialEndsAt, trialDaysLeft,
//     currentPeriodEnd }
// No subscription row yet -> subscribed:false, accessActive:false.
//
// Env: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY.

import {
  ERR,
  getAdminClient,
  getAuthedUser,
  getSubscription,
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
    return jsonResponse(200, publicSubscription(row));
  } catch (error) {
    logSafe("subscription_status_error", safeErrorTag(error));
    return ERR.unavailable();
  }
};
