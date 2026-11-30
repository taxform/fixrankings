// Issues — GET /app/api/issues?siteId=&status=open
// and POST /app/api/issues { issueId, status } (update status).
// Status update is gated by has_active_access() (v7 gated
// updateIssueStatus). Allowed statuses: open, fixed, verified, ignored,
// queued, dismissed. The check_key is returned so the frontend and the
// audit-preservation rule can match issues across runs.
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

const ALLOWED = new Set(["open", "fixed", "verified", "ignored", "queued", "dismissed"]);

function publicIssue(i: Record<string, unknown>) {
  return {
    id: i.id, siteId: i.site_id, url: i.url, category: i.category,
    title: i.title, detail: i.detail, fixSnippet: i.fix_snippet,
    fixInstructions: i.fix_instructions, checkKey: i.check_key,
    status: i.status, githubPrUrl: i.github_pr_url, createdAt: i.created_at,
  };
}

export default async (req: Request): Promise<Response> => {
  const user = await getAuthedUser(req);
  if (!user) return ERR.unauthorized();
  try {
    const admin = getAdminClient();
    if (req.method === "GET") {
      const params = new URL(req.url).searchParams;
      const siteId = params.get("siteId") ?? "";
      const status = params.get("status") ?? "";
      let q = admin.from("issues")
        .select("id, site_id, url, category, title, detail, fix_snippet, fix_instructions, check_key, status, github_pr_url, created_at")
        .eq("owner_id", user.id).order("created_at", { ascending: false }).limit(100);
      if (siteId) q = q.eq("site_id", siteId);
      if (status) q = q.eq("status", status);
      const { data, error } = await q;
      if (error) throw new Error("issue_read_failed");
      return jsonResponse(200, { issues: (data ?? []).map((i: Record<string, unknown>) => publicIssue(i)) });
    }
    if (req.method !== "POST") return ERR.methodNotAllowed();
    if (!isAccessActive(await getSubscription(admin, user.id))) {
      return jsonResponse(402, { error: "subscription_required" });
    }
    let body: { issueId?: string; status?: string };
    try {
      body = await req.json();
    } catch {
      return ERR.invalidRequest();
    }
    if (!body.issueId || !body.status || !ALLOWED.has(body.status)) return ERR.invalidRequest();
    const { data, error } = await admin.from("issues")
      .update({ status: body.status })
      .eq("owner_id", user.id).eq("id", body.issueId)
      .select("id, site_id, url, category, title, detail, fix_snippet, fix_instructions, check_key, status, github_pr_url, created_at")
      .single();
    if (error) throw new Error("issue_write_failed");
    if (!data) return jsonResponse(404, { error: "not_found" });
    return jsonResponse(200, { issue: publicIssue(data as unknown as Record<string, unknown>) });
  } catch (err) {
    logSafe("issues_error", safeErrorTag(err));
    return ERR.unavailable();
  }
};
