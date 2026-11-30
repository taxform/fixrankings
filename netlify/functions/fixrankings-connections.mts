// GitHub connections — GET / POST / DELETE /app/api/connections
// GET returns connections WITHOUT the token (github_connections_safe view).
// POST { repoOwner, repoName, basePath, mode, token, siteId, defaultBranch?,
//   autoApplyEnabled? } verifies the repo + branch live, rejects read-only
// tokens, and stores the token encrypted server-side (AES-GCM,
// FIXRANKINGS_TOKEN_ENC_KEY). The token is sent once and never returned.
// DELETE { siteId } disconnects (deletes the row). Gated by
// has_active_access() for POST/DELETE (v7 gated saveConnection/
// disconnectSite); GET is readable by any signed-in owner of the site.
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
import { encryptToken, verifyConnection } from "../lib/fixrankings-github.mjs";

type ConnRow = {
  id: string;
  site_id: string;
  repo_owner: string;
  repo_name: string;
  base_path: string;
  mode: string;
  auto_apply_enabled?: boolean;
  default_branch?: string;
  created_at?: string;
  updated_at?: string;
};

function publicConn(c: ConnRow) {
  return {
    id: c.id,
    siteId: c.site_id,
    repoOwner: c.repo_owner,
    repoName: c.repo_name,
    basePath: c.base_path,
    mode: c.mode,
    autoApplyEnabled: c.auto_apply_enabled ?? false,
    defaultBranch: c.default_branch ?? "main",
  };
}

export default async (req: Request): Promise<Response> => {
  const user = await getAuthedUser(req);
  if (!user) return ERR.unauthorized();
  try {
    const admin = getAdminClient();
    if (req.method === "GET") {
      const { data, error } = await admin
        .from("github_connections_safe")
        .select("id, site_id, repo_owner, repo_name, base_path, mode, created_at, updated_at")
        .eq("owner_id", user.id);
      if (error) throw new Error("connection_read_failed");
      const rows = (data ?? []) as unknown as ConnRow[];
      return jsonResponse(200, { connections: rows.map(publicConn) });
    }
    if (req.method !== "POST" && req.method !== "DELETE") return ERR.methodNotAllowed();
    if (!isAccessActive(await getSubscription(admin, user.id))) {
      return jsonResponse(402, { error: "subscription_required" });
    }
    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      return ERR.invalidRequest();
    }
    const siteId = body.siteId as string | undefined;
    if (!siteId) return ERR.invalidRequest();
    const { data: site } = await admin.from("sites").select("id")
      .eq("owner_id", user.id).eq("id", siteId).maybeSingle();
    if (!site) return jsonResponse(404, { error: "not_found" });

    if (req.method === "DELETE") {
      const { error } = await admin.from("github_connections")
        .delete().eq("owner_id", user.id).eq("site_id", siteId);
      if (error) throw new Error("connection_delete_failed");
      return jsonResponse(200, { disconnected: true });
    }

    // POST — save (create or replace) a connection.
    const repoOwner = String(body.repoOwner ?? "").trim();
    const repoName = String(body.repoName ?? "").trim();
    const token = String(body.token ?? "");
    const mode = body.mode === "auto" ? "auto" : "review";
    const basePath = String(body.basePath ?? "").trim().replace(/^\/+|\/+$/g, "");
    const defaultBranch = String(body.defaultBranch ?? "main").trim() || "main";
    const autoApplyEnabled = body.autoApplyEnabled === true;
    if (!repoOwner || !repoName || !token) return ERR.invalidRequest();
    const verified = await verifyConnection(token, repoOwner, repoName, defaultBranch);
    if (!verified.ok) {
      return jsonResponse(400, { error: verified.error ?? "github_error" });
    }
    let encrypted: string;
    try {
      encrypted = encryptToken(token);
    } catch {
      return jsonResponse(503, { error: "unavailable" });
    }
    const { data, error } = await admin
      .from("github_connections")
      .upsert(
        {
          owner_id: user.id,
          site_id: siteId,
          repo_owner: repoOwner,
          repo_name: repoName,
          base_path: basePath,
          mode,
          default_branch: verified.defaultBranch ?? defaultBranch,
          auto_apply_enabled: autoApplyEnabled,
          encrypted_token: encrypted,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "site_id" },
      )
      .select("id, site_id, repo_owner, repo_name, base_path, mode, auto_apply_enabled, default_branch, created_at, updated_at")
      .single();
    if (error) throw new Error("connection_write_failed");
    return jsonResponse(200, { connection: publicConn(data as unknown as ConnRow) });
  } catch (err) {
    logSafe("connections_error", safeErrorTag(err));
    return ERR.unavailable();
  }
};
