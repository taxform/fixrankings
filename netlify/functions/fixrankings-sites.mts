// Sites — GET / POST / DELETE /app/api/sites
// GET lists the caller's sites. POST { url } creates one (gated by
// has_active_access(), as in v7). DELETE { siteId } removes one
// (ungated in v7). displayName is derived from the hostname.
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

function publicSite(s: Record<string, unknown>) {
  return {
    id: s.id, url: s.url, displayName: s.display_name,
    isLocal: s.is_local ?? false, lastAuditAt: null, createdAt: s.created_at,
  };
}

export default async (req: Request): Promise<Response> => {
  const user = await getAuthedUser(req);
  if (!user) return ERR.unauthorized();
  try {
    const admin = getAdminClient();
    if (req.method === "GET") {
      const { data, error } = await admin.from("sites")
        .select("id, url, display_name, is_local, created_at")
        .eq("owner_id", user.id).order("created_at");
      if (error) throw new Error("site_read_failed");
      // Attach each site's latest audit time.
      const { data: audits } = await admin.from("audits")
        .select("site_id, created_at").eq("owner_id", user.id)
        .order("created_at", { ascending: false });
      const lastBySite = new Map<string, string>();
      for (const a of (audits ?? []) as { site_id: string; created_at: string }[]) {
        if (!lastBySite.has(a.site_id)) lastBySite.set(a.site_id, a.created_at);
      }
      const sites = (data ?? []).map((s: Record<string, unknown>) => ({
        ...publicSite(s),
        lastAuditAt: lastBySite.get(s.id as string) ?? null,
      }));
      return jsonResponse(200, { sites });
    }
    if (req.method !== "POST" && req.method !== "DELETE") return ERR.methodNotAllowed();
    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      return ERR.invalidRequest();
    }
    if (req.method === "DELETE") {
      const siteId = body.siteId as string | undefined;
      if (!siteId) return ERR.invalidRequest();
      const { error } = await admin.from("sites").delete()
        .eq("owner_id", user.id).eq("id", siteId);
      if (error) throw new Error("site_delete_failed");
      return jsonResponse(200, { deleted: true });
    }
    // POST — create (gated).
    if (!isAccessActive(await getSubscription(admin, user.id))) {
      return jsonResponse(402, { error: "subscription_required" });
    }
    const rawUrl = String(body.url ?? "").trim();
    if (!rawUrl) return ERR.invalidRequest();
    let url: string;
    try {
      const u = new URL(rawUrl.startsWith("http") ? rawUrl : `https://${rawUrl}`);
      url = u.toString().replace(/\/$/, "");
    } catch {
      return ERR.invalidRequest();
    }
    const displayName = new URL(url).hostname.replace(/^www\./, "");
    const { data, error } = await admin.from("sites")
      .insert({ owner_id: user.id, url, display_name: displayName })
      .select("id, url, display_name, is_local, created_at")
      .single();
    if (error) {
      if (error.code === "23505") return jsonResponse(409, { error: "site_exists" });
      throw new Error("site_write_failed");
    }
    return jsonResponse(200, { ...publicSite(data as unknown as Record<string, unknown>), lastAuditAt: null });
  } catch (err) {
    logSafe("sites_error", safeErrorTag(err));
    return ERR.unavailable();
  }
};
