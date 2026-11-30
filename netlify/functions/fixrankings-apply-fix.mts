// Apply one fix — POST /app/api/apply-fix { issueId }
// Gated by has_active_access(). Review mode opens a PR
// (fixrankings/{issueId}-{checkKey}); Auto mode commits directly.
// Returns { prUrl } (Review) or { committed: true } (Auto).
// The GitHub token is decrypted server-side only, never returned.
// Env: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY,
//   FIXRANKINGS_TOKEN_ENC_KEY.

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
import {
  decryptToken,
  applyOneIssue,
  verifyConnection,
} from "../lib/fixrankings-github.mjs";

export default async (req: Request): Promise<Response> => {
  if (req.method !== "POST") return ERR.methodNotAllowed();
  const user = await getAuthedUser(req);
  if (!user) return ERR.unauthorized();
  let body: { issueId?: string };
  try {
    body = await req.json();
  } catch {
    return ERR.invalidRequest();
  }
  if (!body.issueId) return ERR.invalidRequest();
  try {
    const admin = getAdminClient();
    if (!isAccessActive(await getSubscription(admin, user.id))) {
      return jsonResponse(402, { error: "subscription_required" });
    }
    const { data: issue, error } = await admin
      .from("issues")
      .select("*")
      .eq("owner_id", user.id)
      .eq("id", body.issueId)
      .maybeSingle();
    if (error) throw new Error("issue_read_failed");
    if (!issue) return jsonResponse(404, { error: "not_found" });
    if (issue.status !== "open" && issue.status !== "queued") {
      return jsonResponse(200, { skipped: true, reason: "issue_not_open" });
    }
    const { data: conn } = await admin
      .from("github_connections")
      .select("*")
      .eq("owner_id", user.id)
      .eq("site_id", issue.site_id)
      .maybeSingle();
    if (!conn?.encrypted_token) {
      return jsonResponse(400, { error: "no_connection" });
    }
    let token: string;
    try {
      token = decryptToken(conn.encrypted_token as string);
    } catch {
      return jsonResponse(503, { error: "unavailable" });
    }
    const baseBranch = (conn.default_branch as string) ?? "main";
    const verified = await verifyConnection(token, conn.repo_owner as string, conn.repo_name as string, baseBranch);
    if (!verified.ok) return jsonResponse(400, { error: "connection_invalid" });
    const result = await applyOneIssue({ token, connection: conn as never, issue: issue as never, baseBranch });
    await admin.from("applied_fixes").insert({
      owner_id: user.id,
      site_id: issue.site_id,
      issue_id: issue.id,
      check_key: issue.check_key,
      file_path: result.filePath ?? "",
      status: result.status,
      github_pr_url: result.prUrl ?? null,
      commit_sha: result.commitSha ?? null,
      detail: result.detail ?? null,
    });
    if (result.status === "pushed" || result.status === "pr_open") {
      await admin.from("issues").update({
        status: "fixed",
        github_pr_url: result.prUrl ?? null,
      }).eq("id", issue.id);
      return result.status === "pr_open"
        ? jsonResponse(200, { prUrl: result.prUrl })
        : jsonResponse(200, { committed: true, commitSha: result.commitSha });
    }
    if (result.status === "skipped") {
      return jsonResponse(200, { skipped: true, reason: result.detail ?? "already_applied" });
    }
    return jsonResponse(502, { error: "github_apply_failed" });
  } catch (err) {
    logSafe("apply_fix_error", safeErrorTag(err));
    return ERR.unavailable();
  }
};
