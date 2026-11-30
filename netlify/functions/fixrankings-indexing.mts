// Indexing queue — GET / POST /app/api/indexing?siteId=
// MANUAL queue only. There is no Search Console API integration: rows
// here are a reminder list for the owner to request indexing by hand
// (Search Console URL inspection). Nothing in this endpoint ever submits
// a URL to Google, and no copy may claim otherwise.
// POST { siteId, url, priority?, reason? } adds a row (gated by
// has_active_access(), v7 gated addIndexing); POST { id, status } with
// status queued/verified/ignored updates one (gated, v7 gated
// updateIndexingStatus). GET lists the caller's queue (newest first).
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

const PRIORITIES = new Set(["low", "normal", "high"]);
const STATUSES = new Set(["queued", "verified", "ignored"]);

export default async (req: Request): Promise<Response> => {
  const user = await getAuthedUser(req);
  if (!user) return ERR.unauthorized();
  try {
    const admin = getAdminClient();
    if (req.method === "GET") {
      const siteId = new URL(req.url).searchParams.get("siteId") ?? "";
      let q = admin.from("indexing_queue")
        .select("id, site_id, url, priority, status, reason, created_at")
        .eq("owner_id", user.id).order("created_at", { ascending: false }).limit(50);
      if (siteId) q = q.eq("site_id", siteId);
      const { data, error } = await q;
      if (error) throw new Error("indexing_read_failed");
      return jsonResponse(200, { indexing: data ?? [] });
    }
    if (req.method !== "POST") return ERR.methodNotAllowed();
    if (!isAccessActive(await getSubscription(admin, user.id))) {
      return jsonResponse(402, { error: "subscription_required" });
    }
    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      return ERR.invalidRequest();
    }
    // Status update: { id, status }
    if (body.id && body.status) {
      if (!STATUSES.has(String(body.status))) return ERR.invalidRequest();
      const { data, error } = await admin.from("indexing_queue")
        .update({ status: String(body.status) })
        .eq("owner_id", user.id).eq("id", String(body.id))
        .select("id, site_id, url, priority, status, reason, created_at")
        .single();
      if (error) throw new Error("indexing_write_failed");
      if (!data) return jsonResponse(404, { error: "not_found" });
      return jsonResponse(200, { item: data });
    }
    // Add: { siteId, url, priority?, reason? }
    const siteId = body.siteId as string | undefined;
    const url = String(body.url ?? "").trim();
    if (!siteId || !url) return ERR.invalidRequest();
    const { data: site } = await admin.from("sites").select("id")
      .eq("owner_id", user.id).eq("id", siteId).maybeSingle();
    if (!site) return jsonResponse(404, { error: "not_found" });
    const { data, error } = await admin.from("indexing_queue")
      .upsert(
        {
          owner_id: user.id, site_id: siteId, url,
          priority: PRIORITIES.has(String(body.priority)) ? String(body.priority) : "normal",
          status: "queued",
          reason: (body.reason as string | undefined)?.slice(0, 500) ?? null,
        },
        { onConflict: "owner_id,site_id,url" },
      )
      .select("id, site_id, url, priority, status, reason, created_at")
      .single();
    if (error) throw new Error("indexing_write_failed");
    return jsonResponse(200, { item: data });
  } catch (err) {
    logSafe("indexing_error", safeErrorTag(err));
    return ERR.unavailable();
  }
};
