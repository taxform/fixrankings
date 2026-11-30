// Dead-link scan — POST /app/api/scan-links { siteId }
// Gated by has_active_access(). Homepage + up to 4 sitemap pages, max 40
// unique outbound links, batches of 6, 8s fetch. Only dead/unreachable
// links WITH a live-verified replacement become issues (deadlink.<hash>).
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
import { scanLinksForSite } from "../lib/fixrankings-refresh.mjs";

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
    const result = await scanLinksForSite(admin, user.id, site as never);
    return jsonResponse(200, result);
  } catch (err) {
    logSafe("scan_links_error", safeErrorTag(err));
    return ERR.unavailable();
  }
};
