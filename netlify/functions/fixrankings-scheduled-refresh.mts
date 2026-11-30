// Scheduled daily re-audit — Netlify Scheduled Function.
//
// Runs daily at 07:50 EST (12:50 UTC; EST = UTC-5). Note the DST drift:
// during daylight time this fires at 08:50 EDT. The time is fixed in UTC
// because Netlify cron schedules are UTC; if Dan wants a strict 07:50
// local time year-round, the schedule must be changed twice a year.
// Calls the same refreshAll() as the HTTP refresh-all endpoint.
// No HTTP auth is needed here: Netlify invokes scheduled functions
// directly; the function uses the service-role key server-side only.

import { getAdminClient, logSafe, safeErrorTag } from "./fixrankings-shared.mts";
import { refreshAll } from "../lib/fixrankings-refresh.mjs";

export const config = {
  schedule: "50 12 * * *", // daily 12:50 UTC == 07:50 EST (08:50 EDT in summer)
};

export default async (): Promise<Response> => {
  try {
    const admin = getAdminClient();
    const result = await refreshAll(admin);
    logSafe("scheduled_refresh_done", `sites_audited=${result.sitesAudited}`);
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  } catch (err) {
    logSafe("scheduled_refresh_error", safeErrorTag(err));
    return new Response(JSON.stringify({ error: "unavailable" }), {
      status: 503,
      headers: { "content-type": "application/json" },
    });
  }
};
