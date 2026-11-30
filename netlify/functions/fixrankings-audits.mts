// Audit history — GET /app/api/audits?siteId=
// Newest first, capped at 30. Read-only; any signed-in owner of the site
// may call it. Field names match the frontend contract (createdAt;
// auditAt/checkedAt also accepted by the frontend).
// Env: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY.

import {
  ERR,
  getAdminClient,
  getAuthedUser,
  jsonResponse,
  logSafe,
  safeErrorTag,
} from "./fixrankings-shared.mts";

export default async (req: Request): Promise<Response> => {
  if (req.method !== "GET") return ERR.methodNotAllowed();
  const user = await getAuthedUser(req);
  if (!user) return ERR.unauthorized();
  const siteId = new URL(req.url).searchParams.get("siteId") ?? "";
  if (!siteId) return ERR.invalidRequest();
  try {
    const admin = getAdminClient();
    const { data: site } = await admin.from("sites").select("id")
      .eq("owner_id", user.id).eq("id", siteId).maybeSingle();
    if (!site) return jsonResponse(404, { error: "not_found" });
    const { data, error } = await admin.from("audits")
      .select("id, site_id, seo_score, aeo_score, geo_score, overall_score, pages_checked, raw, created_at")
      .eq("owner_id", user.id).eq("site_id", siteId)
      .order("created_at", { ascending: false }).limit(30);
    if (error) throw new Error("audit_read_failed");
    const audits = (data ?? []).map((a: Record<string, unknown>) => ({
      id: a.id,
      siteId: a.site_id,
      seoScore: a.seo_score,
      aeoScore: a.aeo_score,
      geoScore: a.geo_score,
      overallScore: a.overall_score,
      pagesChecked: a.pages_checked,
      summary: (a.raw as Record<string, unknown> | null)?.summary ?? null,
      checks: (a.raw as Record<string, unknown> | null)?.checks ?? null,
      createdAt: a.created_at,
    }));
    return jsonResponse(200, { audits });
  } catch (err) {
    logSafe("audits_error", safeErrorTag(err));
    return ERR.unavailable();
  }
};
