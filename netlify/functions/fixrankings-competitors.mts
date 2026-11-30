// Competitors — GET /app/api/competitors?siteId=
// Response shape defined in netlify/functions/AUDIT_ENGINE.md: one entry
// per keyword with a saved analysis (own page vs top 3 non-own results
// above it, gaps, and the matching competitor.* issues). A keyword with
// no saved SERP or no non-own results above the site has no entry —
// the response never invents competitor data. Read-only; any signed-in
// owner of the site may call it.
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
    const { data: site } = await admin.from("sites").select("id, url")
      .eq("owner_id", user.id).eq("id", siteId).maybeSingle();
    if (!site) return jsonResponse(404, { error: "not_found" });
    const { data: rows, error } = await admin.from("competitors")
      .select("id, keyword_id, competitor_url, gaps, checked_at")
      .eq("owner_id", user.id).eq("site_id", siteId)
      .order("checked_at", { ascending: false }).limit(20);
    if (error) throw new Error("competitor_read_failed");
    const { data: issues } = await admin.from("issues")
      .select("id, check_key, status, title")
      .eq("owner_id", user.id).eq("site_id", siteId)
      .like("check_key", "competitor.%");
    const byKeyword = new Map<string, Record<string, unknown>>();
    for (const r of (rows ?? []) as Record<string, unknown>[]) {
      const gaps = r.gaps as Record<string, unknown> | null;
      const keywordId = (r.keyword_id as string) ?? "";
      if (!byKeyword.has(keywordId)) {
        byKeyword.set(keywordId, {
          keywordId,
          keyword: (gaps?.keyword as string) ?? null,
          checkedAt: r.checked_at,
          own: (gaps?.own as unknown) ?? null,
          competitors: (gaps?.competitors as unknown) ?? [],
          gaps: (gaps?.gaps as unknown) ?? [],
          issues: [],
        });
      }
    }
    for (const issue of (issues ?? []) as Record<string, unknown>[]) {
      const parts = String(issue.check_key).split(".");
      const keywordId = parts[1] ?? "";
      const entry = byKeyword.get(keywordId);
      if (entry) {
        (entry.issues as unknown[]).push({
          id: issue.id, checkKey: issue.check_key, status: issue.status, title: issue.title,
        });
      }
    }
    return jsonResponse(200, { siteId, analyses: [...byKeyword.values()] });
  } catch (err) {
    logSafe("competitors_error", safeErrorTag(err));
    return ERR.unavailable();
  }
};
