// Dashboard — GET /app/api/dashboard
// The v7 getDashboard shape, ported: subscription + accessActive, sites
// with latest scores and connection (never the token), issues capped 100,
// keywords with last-30-day history, best/first position, checks count,
// AI status/detail, first cited date, latest SERP, link checks capped 120,
// competitor analyses capped 20, weekly reports capped 12, indexing
// capped 50, audits capped 30, applied fixes capped 50, creators with
// referral links and commission owed. NOT gated (v7 left getDashboard
// ungated); locked users see their data with accessActive false.
// Env: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY.

import {
  ERR,
  getAdminClient,
  getAuthedUser,
  getSubscription,
  isAccessActive,
  jsonResponse,
  logSafe,
  publicSubscription,
  safeErrorTag,
} from "./fixrankings-shared.mts";

export default async (req: Request): Promise<Response> => {
  if (req.method !== "GET") return ERR.methodNotAllowed();
  const user = await getAuthedUser(req);
  if (!user) return ERR.unauthorized();
  try {
    const admin = getAdminClient();
    const sub = await getSubscription(admin, user.id);
    const accessActive = isAccessActive(sub);
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const [
      sites, audits, issues, keywords, checks, links, competitors,
      reports, indexing, fixes, referrals,
    ] = await Promise.all([
      admin.from("sites").select("id, url, display_name, created_at").eq("owner_id", user.id).order("created_at"),
      admin.from("audits").select("id, site_id, seo_score, aeo_score, geo_score, overall_score, pages_checked, created_at")
        .eq("owner_id", user.id).order("created_at", { ascending: false }).limit(30),
      admin.from("issues").select("id, site_id, url, category, title, detail, fix_snippet, status, github_pr_url, check_key, created_at")
        .eq("owner_id", user.id).order("created_at", { ascending: false }).limit(100),
      admin.from("keywords").select("id, site_id, keyword, created_at").eq("owner_id", user.id),
      admin.from("keyword_checks").select("id, keyword_id, position, serp_snapshot, ai_status, ai_detail, checked_at")
        .eq("owner_id", user.id).gte("checked_at", thirtyDaysAgo).order("checked_at", { ascending: false }),
      admin.from("link_checks").select("id, site_id, url, status_code, checked_at")
        .eq("owner_id", user.id).order("checked_at", { ascending: false }).limit(120),
      admin.from("competitors").select("id, site_id, keyword_id, competitor_url, gaps, checked_at")
        .eq("owner_id", user.id).order("checked_at", { ascending: false }).limit(20),
      admin.from("weekly_reports").select("id, site_id, report, created_at")
        .eq("owner_id", user.id).order("created_at", { ascending: false }).limit(12),
      admin.from("indexing_queue").select("id, site_id, url, priority, status, reason, created_at")
        .eq("owner_id", user.id).order("created_at", { ascending: false }).limit(50),
      admin.from("applied_fixes").select("id, site_id, issue_id, check_key, file_path, status, github_pr_url, commit_sha, created_at")
        .eq("owner_id", user.id).order("created_at", { ascending: false }).limit(50),
      admin.from("referrals").select("id, referrer_code, referrer_handle, referrer_name, referred_email, commission_cents, status, created_at")
        .eq("owner_id", user.id),
    ]);

    const latestAuditBySite = new Map<string, Record<string, unknown>>();
    for (const a of (audits.data ?? []) as Record<string, unknown>[]) {
      if (!latestAuditBySite.has(a.site_id as string)) latestAuditBySite.set(a.site_id as string, a);
    }
    const { data: conns } = await admin.from("github_connections_safe")
      .select("site_id, repo_owner, repo_name, base_path, mode").eq("owner_id", user.id);
    const connBySite = new Map((conns ?? []).map((c: { site_id: string }) => [c.site_id, c]));

    const checksByKeyword = new Map<string, Record<string, unknown>[]>();
    for (const c of (checks.data ?? []) as Record<string, unknown>[]) {
      const arr = checksByKeyword.get(c.keyword_id as string) ?? [];
      arr.push(c);
      checksByKeyword.set(c.keyword_id as string, arr);
    }
    const keywordViews = (keywords.data ?? []).map((k: Record<string, unknown>) => {
      const hist = (checksByKeyword.get(k.id as string) ?? []).slice().sort(
        (a, b) => new Date(b.checked_at as string).getTime() - new Date(a.checked_at as string).getTime(),
      );
      const positions = hist.map((h) => h.position).filter((p): p is number => typeof p === "number");
      const latest = hist[0];
      const cited = hist.find((h) => h.ai_status === "cited");
      return {
        id: k.id, siteId: k.site_id, keyword: k.keyword,
        position: latest?.position ?? null,
        previousPosition: hist[1]?.position ?? null,
        bestPosition: positions.length ? Math.min(...positions) : null,
        firstPosition: positions.length ? positions[positions.length - 1] : null,
        checksCount: hist.length,
        lastCheckedAt: latest?.checked_at ?? null,
        aiStatus: latest?.ai_status ?? null,
        aiDetail: latest?.ai_detail ?? null,
        firstCitedAt: cited?.checked_at ?? null,
        latestSerp: latest?.serp_snapshot ?? null,
        history: hist.slice(0, 30),
      };
    });

    const totals = {
      sites: (sites.data ?? []).length,
      openIssues: (issues.data ?? []).filter((i: { status: string }) => i.status === "open").length,
      keywords: (keywords.data ?? []).length,
      audits: (audits.data ?? []).length,
    };

    return jsonResponse(200, {
      user: { email: user.email },
      subscription: publicSubscription(sub),
      accessActive,
      sites: (sites.data ?? []).map((s: Record<string, unknown>) => ({
        id: s.id, url: s.url, displayName: s.display_name, createdAt: s.created_at,
        latestAudit: latestAuditBySite.get(s.id as string) ?? null,
        connection: connBySite.get(s.id as string) ?? null,
      })),
      issues: issues.data ?? [],
      keywords: keywordViews,
      linkChecks: links.data ?? [],
      competitorAnalyses: competitors.data ?? [],
      weeklyReports: reports.data ?? [],
      indexing: indexing.data ?? [],
      audits: audits.data ?? [],
      appliedFixes: fixes.data ?? [],
      creators: (referrals.data ?? []).map((r: Record<string, unknown>) => ({
        code: r.referrer_code,
        handle: r.referrer_handle,
        name: r.referrer_name,
        link: `https://fixrankings.com/app?ref=${r.referrer_code}`,
        commissionOwedCents: r.status === "converted" ? (r.commission_cents as number) : null,
        status: r.status,
        referredEmail: r.referred_email,
      })),
      totals,
    });
  } catch (err) {
    logSafe("dashboard_error", safeErrorTag(err));
    return ERR.unavailable();
  }
};
