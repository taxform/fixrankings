// Keywords — GET / POST / DELETE /app/api/keywords
// GET ?siteId= lists keywords with latest position (null = not ranked).
// POST { siteId, keyword } adds one (gated by has_active_access()).
// DELETE { keywordId } removes one (ungated in v7).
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

export default async (req: Request): Promise<Response> => {
  const user = await getAuthedUser(req);
  if (!user) return ERR.unauthorized();
  try {
    const admin = getAdminClient();
    if (req.method === "GET") {
      const siteId = new URL(req.url).searchParams.get("siteId") ?? "";
      let q = admin.from("keywords").select("id, site_id, keyword, created_at")
        .eq("owner_id", user.id).order("created_at");
      if (siteId) q = q.eq("site_id", siteId);
      const { data, error } = await q;
      if (error) throw new Error("keyword_read_failed");
      const ids = (data ?? []).map((k: { id: string }) => k.id);
      const latest = new Map<string, Record<string, unknown>>();
      if (ids.length) {
        const { data: checks } = await admin.from("keyword_checks")
          .select("keyword_id, position, ai_status, ai_detail, checked_at")
          .in("keyword_id", ids).order("checked_at", { ascending: false });
        for (const c of (checks ?? []) as Record<string, unknown>[]) {
          if (!latest.has(c.keyword_id as string)) latest.set(c.keyword_id as string, c);
        }
      }
      const keywords = (data ?? []).map((k: Record<string, unknown>) => {
        const c = latest.get(k.id as string);
        return {
          id: k.id, siteId: k.site_id, keyword: k.keyword,
          position: c?.position ?? null,
          checkedAt: c?.checked_at ?? null,
          aiStatus: c?.ai_status ?? null,
          aiDetail: c?.ai_detail ?? null,
          createdAt: k.created_at,
        };
      });
      return jsonResponse(200, { keywords });
    }
    if (req.method !== "POST" && req.method !== "DELETE") return ERR.methodNotAllowed();
    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      return ERR.invalidRequest();
    }
    if (req.method === "DELETE") {
      const keywordId = body.keywordId as string | undefined;
      if (!keywordId) return ERR.invalidRequest();
      const { error } = await admin.from("keywords").delete()
        .eq("owner_id", user.id).eq("id", keywordId);
      if (error) throw new Error("keyword_delete_failed");
      return jsonResponse(200, { deleted: true });
    }
    // POST — add (gated).
    if (!isAccessActive(await getSubscription(admin, user.id))) {
      return jsonResponse(402, { error: "subscription_required" });
    }
    const siteId = body.siteId as string | undefined;
    const keyword = String(body.keyword ?? "").trim();
    if (!siteId || !keyword) return ERR.invalidRequest();
    const { data: site } = await admin.from("sites").select("id")
      .eq("owner_id", user.id).eq("id", siteId).maybeSingle();
    if (!site) return jsonResponse(404, { error: "not_found" });
    const { data, error } = await admin.from("keywords")
      .insert({ owner_id: user.id, site_id: siteId, keyword })
      .select("id, site_id, keyword, created_at")
      .single();
    if (error) {
      if (error.code === "23505") return jsonResponse(409, { error: "keyword_exists" });
      throw new Error("keyword_write_failed");
    }
    return jsonResponse(200, {
      id: (data as Record<string, unknown>).id,
      siteId, keyword, position: null, checkedAt: null,
    });
  } catch (err) {
    logSafe("keywords_error", safeErrorTag(err));
    return ERR.unavailable();
  }
};
