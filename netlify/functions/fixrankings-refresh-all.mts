// Daily refresh (manual trigger) — POST /app/api/refresh-all
// Service-key auth, NOT a user JWT: header `x-refresh-key` must equal
// FIXRANKINGS_REFRESH_KEY (Netlify env var). The Netlify Scheduled
// Function calls the same logic directly (see fixrankings-scheduled-
// refresh.mts). A run that audits zero sites because every account is
// locked is a completed run with sitesAudited 0 — recorded honestly,
// never a silent "success" (the v7 Nov 25–29 bug).
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, FIXRANKINGS_REFRESH_KEY.

import { ERR, getAdminClient, jsonResponse, logSafe, requiredEnv, safeErrorTag } from "./fixrankings-shared.mts";
import { refreshAll } from "../lib/fixrankings-refresh.mjs";

export default async (req: Request): Promise<Response> => {
  if (req.method !== "POST") return ERR.methodNotAllowed();
  let expected: string;
  try {
    expected = requiredEnv("FIXRANKINGS_REFRESH_KEY");
  } catch {
    return ERR.unavailable();
  }
  const provided = req.headers.get("x-refresh-key") ?? "";
  if (!provided || provided !== expected) return ERR.unauthorized();
  try {
    const admin = getAdminClient();
    const result = await refreshAll(admin);
    return jsonResponse(200, result);
  } catch (err) {
    logSafe("refresh_all_error", safeErrorTag(err));
    return ERR.unavailable();
  }
};
