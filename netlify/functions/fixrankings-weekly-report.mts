// Weekly reports — GET /app/api/reports/weekly?siteId=
// (list, newest first) and POST /app/api/reports/weekly { siteId }
// (generate one now). Built ONLY from last-7-day rows. POST is gated by
// has_active_access(); GET is readable by the signed-in owner.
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
import { generateWeeklyReportForSite } from "../lib/fixrankings-refresh.mjs";

export default async (req: Request): Promise<Response> => {
  const user = await getAuthedUser(req);
  if (!user) return ERR.unauthorized();
  try {
    const admin = getAdminClient();
    if (req.method === "GET") {
      const siteId = new URL(req.url).searchParams.get("siteId") ?? "";
      let q = admin.from("weekly_reports").select("id, site_id, report, created_at")
        .eq("owner_id", user.id).order("created_at", { ascending: false }).limit(12);
      if (siteId) q = q.eq("site_id", siteId);
      const { data, error } = await q;
      if (error) throw new Error("report_read_failed");
      return jsonResponse(200, { weeklyReports: data ?? [] });
    }
    if (req.method !== "POST") return ERR.methodNotAllowed();
    if (!isAccessActive(await getSubscription(admin, user.id))) {
      return jsonResponse(402, { error: "subscription_required" });
    }
    let body: { siteId?: string };
    try {
      body = await req.json();
    } catch {
      return ERR.invalidRequest();
    }
    if (!body.siteId) return ERR.invalidRequest();
    const { data: site, error } = await admin.from("sites").select("*")
      .eq("owner_id", user.id).eq("id", body.siteId).maybeSingle();
    if (error) throw new Error("site_read_failed");
    if (!site) return jsonResponse(404, { error: "not_found" });
    const result = await generateWeeklyReportForSite(admin, user.id, site as never);
    return jsonResponse(200, { reportId: result.reportId, report: result.report });
  } catch (err) {
    logSafe("weekly_report_error", safeErrorTag(err));
    return ERR.unavailable();
  }
};
