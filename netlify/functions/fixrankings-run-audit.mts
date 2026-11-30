// Run an audit — POST /app/api/run-audit { siteId }
// Gated by has_active_access() (trial-or-paid). JWT verified server-side;
// the site must belong to the caller (a foreign siteId returns 404).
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
import { runAuditForSite } from "../lib/fixrankings-audit.mjs";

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
    const result = await runAuditForSite(admin, user.id, site as never);
    return jsonResponse(200, {
      audit: {
        id: result.auditId,
        seoScore: result.seoScore,
        aeoScore: result.aeoScore,
        geoScore: result.geoScore,
        overallScore: result.overallScore,
        pagesChecked: result.pagesChecked,
        summary: result.summary,
      },
      issues: result.issues.map((i: { checkKey: string; title: string; fixSnippet: string }) => ({
        checkKey: i.checkKey,
        title: i.title,
        fixSnippet: i.fixSnippet,
      })),
    });
  } catch (err) {
    logSafe("run_audit_error", safeErrorTag(err));
    return ERR.unavailable();
  }
};
