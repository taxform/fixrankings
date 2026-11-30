// Re-check keywords — POST /app/api/check-keywords { siteId }
// Gated by has_active_access(). Uses the configured SERP provider
// (SERP_PROVIDER + SERP_API_KEY). If no provider is configured the endpoint
// returns 503 { error: "serp_unavailable" } — it never invents a position.
// Env: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY,
//   SERP_PROVIDER, SERP_API_KEY.

import {
  ERR,
  getAdminClient,
  getAuthedUser,
  getSubscription,
  isAccessActive,
  jsonResponse,
  logSafe,
  safeErrorTag,
} from "./fixrankings-shared.mts";
import { checkKeywordsForSite } from "../lib/fixrankings-refresh.mjs";

export default async (req: Request): Promise<Response> => {
  if (req.method !== "POST") return ERR.methodNotAllowed();
  const user = await getAuthedUser(req);
  if (!user) return ERR.unauthorized();
  let body: { siteId?: string };
  try {
    body = await req.json();
  } catch {
    return ERR.invalidRequest();
  }
  if (!body.siteId) return ERR.invalidRequest();
  try {
    const admin = getAdminClient();
    if (!isAccessActive(await getSubscription(admin, user.id))) {
      return jsonResponse(402, { error: "subscription_required" });
    }
    const { data: site, error } = await admin
      .from("sites")
      .select("*")
      .eq("owner_id", user.id)
      .eq("id", body.siteId)
      .maybeSingle();
    if (error) throw new Error("site_read_failed");
    if (!site) return jsonResponse(404, { error: "not_found" });
    const result = await checkKeywordsForSite(admin, user.id, site as never);
    return jsonResponse(200, { checked: result.checked, results: result.results ?? [] });
  } catch (err) {
    const tag = safeErrorTag(err);
    if (tag.startsWith("serp_not_configured") || tag.startsWith("serp_provider")) {
      logSafe("check_keywords_serp_unavailable", tag);
      return jsonResponse(503, { error: "serp_unavailable" });
    }
    logSafe("check_keywords_error", tag);
    return ERR.unavailable();
  }
};
