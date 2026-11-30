// Verify an applied fix — POST /app/api/verify-fix { issueId }
// or { appliedFixId }. Gated by has_active_access().
// Returns early for pr_open (the PR is not merged yet — nothing to verify
// on the live site). Otherwise re-fetches the live page/file and sets the
// applied fix to verified or pending_deploy; a verified fix also marks
// its issue verified.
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
import { verifyFixLive } from "../lib/fixrankings-github.mjs";

export default async (req: Request): Promise<Response> => {
  if (req.method !== "POST") return ERR.methodNotAllowed();
  const user = await getAuthedUser(req);
  if (!user) return ERR.unauthorized();
  let body: { issueId?: string; appliedFixId?: string };
  try {
    body = await req.json();
  } catch {
    return ERR.invalidRequest();
  }
  if (!body.issueId && !body.appliedFixId) return ERR.invalidRequest();
  try {
    const admin = getAdminClient();
    if (!isAccessActive(await getSubscription(admin, user.id))) {
      return jsonResponse(402, { error: "subscription_required" });
    }
    let fix: Record<string, unknown> | null = null;
    if (body.appliedFixId) {
      const { data, error } = await admin.from("applied_fixes").select("*")
        .eq("owner_id", user.id).eq("id", body.appliedFixId).maybeSingle();
      if (error) throw new Error("fix_read_failed");
      fix = data as Record<string, unknown> | null;
    } else {
      const { data, error } = await admin.from("applied_fixes").select("*")
        .eq("owner_id", user.id).eq("issue_id", body.issueId)
        .order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (error) throw new Error("fix_read_failed");
      fix = data as Record<string, unknown> | null;
    }
    if (!fix) return jsonResponse(404, { error: "not_found" });
    if (fix.status === "pr_open") {
      return jsonResponse(200, { status: "pr_open", detail: "Pull request is still open; merge it first." });
    }
    if (fix.status === "verified") {
      return jsonResponse(200, { status: "verified" });
    }
    const { data: issue } = await admin.from("issues").select("*")
      .eq("owner_id", user.id).eq("id", fix.issue_id as string).maybeSingle();
    if (!issue) return jsonResponse(404, { error: "not_found" });
    const { data: conn } = await admin.from("github_connections").select("*")
      .eq("owner_id", user.id).eq("site_id", issue.site_id as string).maybeSingle();
    if (!conn) return jsonResponse(400, { error: "no_connection" });
    const outcome = await verifyFixLive(issue as never, conn as never);
    await admin.from("applied_fixes").update({ status: outcome }).eq("id", fix.id as string);
    if (outcome === "verified") {
      await admin.from("issues").update({ status: "verified" }).eq("id", issue.id as string);
    }
    return jsonResponse(200, { status: outcome });
  } catch (err) {
    logSafe("verify_fix_error", safeErrorTag(err));
    return ERR.unavailable();
  }
};
