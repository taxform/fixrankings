// Apply all fixes — POST /app/api/apply-all-fixes { siteId }
// Gated by has_active_access(). Two steps, preserving the v7 semantics:
//   1. All open issues are flipped to "queued" (the v7 applyAllFixes step).
//   2. They are then applied sequentially, grouped by target file
//      (the v7 applyAllFixesToSite step): Review mode opens one PR per
//      issue; Auto mode commits directly.
// Deadlink and competitor issues are NOT auto-applied (deadlink fixes
// need the owner's eye on the replacement URL; competitor gaps need
// content work, not code). Returns { applied, queued, failed, prUrls }.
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
  resolveFilePath,
} from "../lib/fixrankings-github.mjs";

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
    const { data: conn } = await admin
      .from("github_connections")
      .select("*")
      .eq("owner_id", user.id)
      .eq("site_id", body.siteId)
      .maybeSingle();
    if (!conn?.encrypted_token) {
      return jsonResponse(400, { error: "no_connection" });
    }
    const { data: issues } = await admin
      .from("issues")
      .select("*")
      .eq("owner_id", user.id)
      .eq("site_id", body.siteId)
      .eq("status", "open");
    const all = issues ?? [];
    // Step 1: flip every open issue to queued.
    if (all.length) {
      await admin.from("issues").update({ status: "queued" }).in("id", all.map((i: { id: string }) => i.id));
    }
    const fixable = all.filter(
      (i: { fix_snippet?: string; check_key?: string }) =>
        (i.fix_snippet ?? "").length > 0 &&
        !(i.check_key ?? "").startsWith("deadlink.") &&
        !(i.check_key ?? "").startsWith("competitor."),
    );
    let token: string;
    try {
      token = decryptToken(conn.encrypted_token as string);
    } catch {
      return jsonResponse(503, { error: "unavailable" });
    }
    const baseBranch = (conn.default_branch as string) ?? "main";
    const verified = await verifyConnection(token, conn.repo_owner as string, conn.repo_name as string, baseBranch);
    if (!verified.ok) return jsonResponse(400, { error: "connection_invalid" });
    // Step 2: apply sequentially, grouped by target file (stable order).
    const grouped = [...fixable].sort((a: { url: string }, b: { url: string }) =>
      resolveFilePath(a as never, (conn.base_path as string) ?? "").localeCompare(
        resolveFilePath(b as never, (conn.base_path as string) ?? ""),
      ),
    );
    let applied = 0;
    let failed = 0;
    const prUrls: string[] = [];
    for (const issue of grouped) {
      const result = await applyOneIssue({ token, connection: conn as never, issue: issue as never, baseBranch });
      await admin.from("applied_fixes").insert({
        owner_id: user.id,
        site_id: body.siteId,
        issue_id: issue.id,
        check_key: issue.check_key,
        file_path: result.filePath ?? "",
        status: result.status,
        github_pr_url: result.prUrl ?? null,
        commit_sha: result.commitSha ?? null,
        detail: result.detail ?? null,
      });
      if (result.status === "pushed" || result.status === "pr_open") {
        applied += 1;
        if (result.prUrl) prUrls.push(result.prUrl);
        await admin.from("issues").update({
          status: "fixed",
          github_pr_url: result.prUrl ?? null,
        }).eq("id", issue.id);
      } else if (result.status === "failed") {
        failed += 1;
        // A failed apply goes back to open so it can be retried.
        await admin.from("issues").update({ status: "open" }).eq("id", issue.id);
      }
      // "skipped" stays queued (already present) — nothing to do.
    }
    return jsonResponse(200, { applied, queued: all.length, failed, prUrls });
  } catch (err) {
    logSafe("apply_all_fixes_error", safeErrorTag(err));
    return ERR.unavailable();
  }
};
