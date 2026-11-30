// Competitor analysis — POST /app/api/analyze-competitors { siteId, keywordIds? }
// Gated by has_active_access(). Uses the latest SAVED SERP per keyword
// (no fresh SERP call here — run check-keywords first). Own page vs the
// top 3 non-own results above it. Gaps stored in `competitors` and as
// issues competitor.<keywordId>.<gapKey>.
// Env: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY.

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
import { analyzeCompetitorsForSite } from "../lib/fixrankings-refresh.mjs";

export default async (req: Request): Promise<Response> => {
  if (req.method !== "POST") return ERR.methodNotAllowed();
  const user = await getAuthedUser(req);
  if (!user) return ERR.unauthorized();
  let body: { siteId?: string; keywordIds?: string[] };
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
    const result = await analyzeCompetitorsForSite(admin, user.id, site as never, body.keywordIds ?? null);
    return jsonResponse(200, result);
  } catch (err) {
    logSafe("analyze_competitors_error", safeErrorTag(err));
    return ERR.unavailable();
  }
};
