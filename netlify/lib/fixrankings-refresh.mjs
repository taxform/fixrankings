// FixRankings shared refresh logic — used by BOTH the HTTP refresh-all
// endpoint (service key) and the Netlify Scheduled Function. One code path,
// so the daily run and a manual run can never drift apart.
//
// refreshAll (v7 refreshAllAudits, gate fixed): for every customer with
// has_active_access() true, audit every site, auto-apply open issues where
// autoApplyEnabled + a connection exists, re-check all keywords, scan
// links, analyse up to 5 keywords per site, and write a weekly report per
// site when the newest is missing or >= 7 days old. Customers WITHOUT
// access are SKIPPED (recorded, not failed) — the v7 bug was a silent
// zero-audit "success"; here the run records sitesAudited honestly and
// lists skipped owners in the result.
//
// No secrets in this file. SERP and GitHub calls go through the provider
// libs; a missing SERP key skips keyword checks for that site (recorded,
// not faked).

import { runAuditForSite, fetchPage, discoverSitemapUrls } from "./fixrankings-audit.mjs";
import { searchSerp, detectAiStatus, firstOwnPosition } from "./fixrankings-serp.mjs";
import { decryptToken, applyOneIssue, shortHash, verifyConnection } from "./fixrankings-github.mjs";

const LINK_BATCH = 6;
const LINK_TIMEOUT_MS = 8000;
const MAX_LINK_PAGES = 4; // sitemap pages + homepage
const MAX_LINKS = 40;

// ---------------------------------------------------------------------------
// Dead-link scan (v7 scanLinks, ported)
// Homepage + up to 4 sitemap pages, max 40 unique outbound links, batches
// of 6, 8s fetch. 0 = unreachable, 401/403 = blocked (NOT dead), 400+ = dead.
// Replacement candidates fetched live; only an exact 200 becomes
// suggestedUrl. Only dead/unreachable WITH a verified replacement become
// issues (deadlink.<hash>).
// ---------------------------------------------------------------------------

function pageLinks(html, baseUrl) {
  const ownHost = new URL(baseUrl).hostname;
  const out = new Set();
  for (const m of html.matchAll(/<a[^>]*href=["']([^"']+)["']/gi)) {
    try {
      const u = new URL(m[1], baseUrl);
      if ((u.protocol === "http:" || u.protocol === "https:") && u.hostname !== ownHost) {
        out.add(u.toString());
      }
    } catch { /* skip */ }
  }
  return [...out];
}

async function checkLink(url) {
  try {
    const res = await fetch(url, {
      headers: { "user-agent": LINKCHECK_UA },
      redirect: "follow",
      signal: AbortSignal.timeout(LINK_TIMEOUT_MS),
    });
    return { url, status: res.status, finalUrl: res.url || url };
  } catch {
    return { url, status: 0, finalUrl: url };
  }
}

function replacementCandidates(link) {
  const out = [];
  try {
    const u = new URL(link.url);
    if (link.finalUrl && link.finalUrl !== link.url) out.push(link.finalUrl);
    if (u.protocol === "http:") { const h = new URL(link.url); h.protocol = "https:"; out.push(h.toString()); }
    if (!u.pathname.endsWith("/") && !u.pathname.split("/").pop().includes(".")) out.push(`${link.url.replace(/\/$/, "")}/`);
    if (!u.pathname.endsWith(".html") && !u.pathname.endsWith("/")) out.push(`${link.url}.html`);
  } catch { /* no candidates */ }
  return [...new Set(out)];
}

async function findReplacement(link) {
  for (const cand of replacementCandidates(link)) {
    try {
      const res = await fetch(cand, {
        headers: { "user-agent": LINKCHECK_UA },
        redirect: "manual",
        signal: AbortSignal.timeout(LINK_TIMEOUT_MS),
      });
      if (res.status === 200) return cand;
    } catch { /* try next candidate */ }
  }
  return null;
}

export async function scanLinksForSite(admin, ownerId, site) {
  const home = await fetchPage(site.url);
  const discovered = await discoverSitemapUrls(site.url);
  const ownHost = new URL(site.url).hostname;
  const pageUrls = [site.url];
  for (const u of discovered.urls) {
    try {
      if (new URL(u).hostname === ownHost && u !== site.url) pageUrls.push(u);
    } catch { /* skip */ }
    if (pageUrls.length > MAX_LINK_PAGES + 1) break;
  }
  const links = new Set();
  for (const u of pageUrls.slice(0, MAX_LINK_PAGES + 1)) {
    const p = u === site.url ? home : await fetchPage(u);
    if (!p.ok) continue;
    for (const l of pageLinks(p.html, u)) links.add(l);
    if (links.size >= MAX_LINKS) break;
  }
  const unique = [...links].slice(0, MAX_LINKS);

  const results = [];
  for (let i = 0; i < unique.length; i += LINK_BATCH) {
    const batch = await Promise.all(unique.slice(i, i + LINK_BATCH).map(checkLink));
    results.push(...batch);
  }

  // Replace prior link_checks for this site (v7 behaviour).
  await admin.from("link_checks").delete().eq("owner_id", ownerId).eq("site_id", site.id);
  if (results.length) {
    await admin.from("link_checks").insert(
      results.map((r) => ({ owner_id: ownerId, site_id: site.id, url: r.url, status_code: r.status })),
    );
  }

  const dead = results.filter((r) => r.status === 0 || r.status >= 400);
  const issues = [];
  for (const link of dead) {
    if (link.status === 401 || link.status === 403) continue; // blocked, NOT dead
    const suggested = await findReplacement(link);
    if (!suggested) continue; // only dead WITH a verified replacement become issues
    const hash = shortHash(link.url);
    const checkKey = `deadlink.${hash}`;
    issues.push({
      owner_id: ownerId, site_id: site.id, url: link.url, category: "links",
      title: `Dead link: ${link.url}`,
      detail: `Link returned ${link.status === 0 ? "unreachable" : link.status}. Verified replacement: ${suggested}.`,
      fix_snippet: `${link.url} → ${suggested}`,
      fix_instructions: `Replace the link ${link.url} with ${suggested}. The replacement was fetched live and returned 200.`,
      check_key: checkKey, status: "open",
    });
  }
  if (issues.length) {
    // Remove stale deadlink issues for links no longer dead, then insert.
    const { data: old } = await admin.from("issues").select("id, check_key")
      .eq("owner_id", ownerId).eq("site_id", site.id).eq("status", "open");
    const stale = (old ?? []).filter((i) => (i.check_key ?? "").startsWith("deadlink.") &&
      !issues.some((n) => n.check_key === i.check_key));
    if (stale.length) await admin.from("issues").delete().in("id", stale.map((i) => i.id));
    const fresh = issues.filter((n) => !(old ?? []).some((o) => o.check_key === n.check_key));
    if (fresh.length) await admin.from("issues").insert(fresh);
  }
  return { checked: results.length, dead: dead.length, issuesCreated: issues.length };
}

// ---------------------------------------------------------------------------
// Keyword checks (one site's keywords via the SERP provider)
// ---------------------------------------------------------------------------

export async function checkKeywordsForSite(admin, ownerId, site) {
  const { data: keywords } = await admin.from("keywords")
    .select("id, keyword").eq("owner_id", ownerId).eq("site_id", site.id);
  if (!keywords?.length) return { checked: 0, skipped: true, reason: "no_keywords" };
  const out = [];
  for (const kw of keywords) {
    const serp = await searchSerp(kw.keyword, site.url); // throws if unconfigured
    const position = firstOwnPosition(serp.results);
    const ai = detectAiStatus(serp, site.url);
    await admin.from("keyword_checks").insert({
      owner_id: ownerId,
      keyword_id: kw.id,
      position,
      serp_snapshot: {
        provider: serp.provider,
        results: serp.results,
        answerKind: serp.answerKind ?? null,
        answerText: (serp.answerText ?? "").slice(0, 500),
      },
      ai_status: ai.aiStatus,
      ai_detail: ai.aiDetail,
    });
    out.push({ keywordId: kw.id, keyword: kw.keyword, position, aiStatus: ai.aiStatus });
  }
  return { checked: out.length, results: out };
}

// ---------------------------------------------------------------------------
// Competitor analysis (v7 analyzeCompetitors, ported)
// Latest saved SERP; own page vs top 3 non-own results above it.
// ---------------------------------------------------------------------------

function measurePageSignals(html, url) {
  const text = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ?? "";
  const meta = /<meta[^>]*name=["']description["'][^>]*content=["']([^"']*)["']/i.exec(html)?.[1] ?? "";
  const types = new Set();
  for (const m of html.matchAll(/"@type"\s*:\s*"([^"]+)"/g)) types.add(m[1]);
  return {
    url, title,
    hasMetaDesc: meta.length >= 20,
    wordCount: text ? text.split(/\s+/).length : 0,
    h1Count: (html.match(/<h1[\s>]/gi) || []).length,
    h2Count: (html.match(/<h2[\s>]/gi) || []).length,
    hasFaq: /\bfaq\b|frequently asked questions/i.test(text),
    schemaTypes: [...types],
  };
}

export async function analyzeCompetitorsForSite(admin, ownerId, site, keywordIds) {
  const { data: keywords } = await admin.from("keywords")
    .select("id, keyword").eq("owner_id", ownerId).eq("site_id", site.id);
  const wanted = (keywords ?? []).filter((k) => !keywordIds || keywordIds.includes(k.id)).slice(0, 5);
  const analyses = [];
  for (const kw of wanted) {
    const { data: latest } = await admin.from("keyword_checks")
      .select("serp_snapshot, position").eq("owner_id", ownerId).eq("keyword_id", kw.id)
      .order("checked_at", { ascending: false }).limit(1).maybeSingle();
    const results = latest?.serp_snapshot?.results ?? [];
    if (!results.length) continue;
    const ownPos = latest?.position ?? null;
    const above = results.filter((r) => !r.isOwn && (ownPos === null || r.rank < ownPos)).slice(0, 3);
    if (!above.length) continue;
    const ownPage = await fetchPage(site.url);
    const own = ownPage.ok ? measurePageSignals(ownPage.html, site.url) : null;
    if (!own) continue;
    const comps = [];
    for (const r of above) {
      const p = await fetchPage(r.url);
      if (p.ok) comps.push(measurePageSignals(p.html, r.url));
    }
    if (!comps.length) continue;
    const avgWords = comps.reduce((a, c) => a + c.wordCount, 0) / comps.length;
    const avgH2 = comps.reduce((a, c) => a + c.h2Count, 0) / comps.length;
    const schemaWanted = ["Article", "BlogPosting", "FAQPage", "WebPage", "Product", "LocalBusiness"];
    const gaps = [];
    if (comps.some((c) => c.hasFaq) && !own.hasFaq) {
      gaps.push({ gapKey: "faq", title: "Competitors have an FAQ section and this page does not", autoFixable: true });
    }
    if (comps.some((c) => c.schemaTypes.some((t) => schemaWanted.includes(t))) &&
        !own.schemaTypes.some((t) => schemaWanted.includes(t))) {
      gaps.push({ gapKey: "schema", title: "Competitors carry structured data this page lacks", autoFixable: true });
    }
    if (avgWords >= 300 && own.wordCount < 0.7 * avgWords) {
      gaps.push({ gapKey: "length", title: `Competitors average ${Math.round(avgWords)} words vs this page's ${own.wordCount}`, autoFixable: false });
    }
    if (comps.some((c) => c.title.length >= 15) && own.title.length < 15) {
      gaps.push({ gapKey: "title", title: "Competitors have descriptive titles; this page's title is short or missing", autoFixable: true });
    }
    if (comps.some((c) => c.hasMetaDesc) && !own.hasMetaDesc) {
      gaps.push({ gapKey: "meta", title: "Competitors have meta descriptions; this page does not", autoFixable: true });
    }
    if (own.h2Count < 2 && avgH2 >= 3) {
      gaps.push({ gapKey: "headings", title: `Competitors average ${avgH2.toFixed(1)} H2s vs this page's ${own.h2Count}`, autoFixable: false });
    }
    if (!gaps.length) continue;
    for (const comp of comps) {
      await admin.from("competitors").upsert(
        { owner_id: ownerId, site_id: site.id, keyword_id: kw.id, competitor_url: comp.url, gaps: { keyword: kw.keyword, own, competitors: comps, gaps } },
        { onConflict: "owner_id,site_id,competitor_url" },
      );
    }
    for (const gap of gaps) {
      const checkKey = `competitor.${kw.id}.${gap.gapKey}`;
      // No unique constraint on (owner, site, url) for issues, so check
      // for an existing open issue with this check_key before inserting.
      const { data: existingGap } = await admin.from("issues").select("id")
        .eq("owner_id", ownerId).eq("site_id", site.id).eq("check_key", checkKey)
        .eq("status", "open").maybeSingle();
      if (existingGap) continue;
      await admin.from("issues").insert({
        owner_id: ownerId, site_id: site.id, url: site.url, category: gap.gapKey === "faq" ? "aeo" : "seo",
        title: `Competitor gap (${kw.keyword}): ${gap.title}`,
        detail: gap.title,
        fix_snippet: "",
        fix_instructions: gap.autoFixable
          ? "This gap can be fixed with the matching audit fix (FAQ, schema, title, or meta description)."
          : "This gap needs new content, not a code fix: expand the page and its headings to match competitor depth.",
        check_key: checkKey, status: "open",
      });
    }
    analyses.push({ keywordId: kw.id, keyword: kw.keyword, gaps: gaps.map((g) => g.gapKey), competitors: comps.map((c) => c.url) });
  }
  return { analysed: analyses.length, analyses };
}

// ---------------------------------------------------------------------------
// Weekly report (v7 generateWeeklyReport: ONLY last-7-day rows)
// ---------------------------------------------------------------------------

export async function generateWeeklyReportForSite(admin, ownerId, site) {
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const [audits, fixes, checks, links] = await Promise.all([
    admin.from("audits").select("seo_score, aeo_score, geo_score, overall_score, created_at")
      .eq("owner_id", ownerId).eq("site_id", site.id).gte("created_at", since).order("created_at", { ascending: true }),
    admin.from("applied_fixes").select("check_key, status, created_at")
      .eq("owner_id", ownerId).eq("site_id", site.id).gte("created_at", since),
    admin.from("keyword_checks").select("keyword_id, position, ai_status, checked_at")
      .eq("owner_id", ownerId).gte("checked_at", since),
    admin.from("link_checks").select("url, status_code")
      .eq("owner_id", ownerId).eq("site_id", site.id),
  ]);
  const auditRows = audits.data ?? [];
  const scoreChange = auditRows.length >= 2
    ? auditRows[auditRows.length - 1].overall_score - auditRows[0].overall_score
    : null;
  const keywordMoves = [];
  const byKeyword = new Map();
  for (const c of checks.data ?? []) {
    if (!byKeyword.has(c.keyword_id)) byKeyword.set(c.keyword_id, []);
    byKeyword.get(c.keyword_id).push(c);
  }
  for (const [keywordId, rows] of byKeyword) {
    rows.sort((a, b) => new Date(a.checked_at) - new Date(b.checked_at));
    const first = rows[0].position, last = rows[rows.length - 1].position;
    if (first !== last) keywordMoves.push({ keywordId, from: first, to: last });
  }
  const firstCitations = (checks.data ?? []).filter((c) => c.ai_status === "cited").length;
  const deadLinks = (links.data ?? []).filter((l) => l.status_code === 0 || l.status_code >= 400).length;
  const report = {
    siteId: site.id,
    siteUrl: site.url,
    periodDays: 7,
    generatedAt: new Date().toISOString(),
    auditsInPeriod: auditRows.length,
    overallScoreChange: scoreChange,
    latestOverallScore: auditRows.length ? auditRows[auditRows.length - 1].overall_score : null,
    appliedFixes: (fixes.data ?? []).length,
    appliedFixesByStatus: Object.fromEntries(
      Object.entries((fixes.data ?? []).reduce((acc, f) => { acc[f.status] = (acc[f.status] ?? 0) + 1; return acc; }, {})),
    ),
    keywordMoves,
    firstAiCitations: firstCitations,
    deadLinks,
  };
  const { data, error } = await admin.from("weekly_reports")
    .insert({ owner_id: ownerId, site_id: site.id, report }).select("id").single();
  if (error) throw new Error("weekly_report_write_failed");
  return { reportId: data.id, report };
}

export async function weeklyReportDue(admin, ownerId, siteId) {
  const { data } = await admin.from("weekly_reports")
    .select("created_at").eq("owner_id", ownerId).eq("site_id", siteId)
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (!data) return true;
  return Date.now() - new Date(data.created_at).getTime() >= 7 * 24 * 60 * 60 * 1000;
}

// ---------------------------------------------------------------------------
// Auto-apply open issues for one site (Review mode opens PRs; Auto commits)
// ---------------------------------------------------------------------------

export async function autoApplyForSite(admin, ownerId, site) {
  const { data: conn } = await admin.from("github_connections")
    .select("*").eq("owner_id", ownerId).eq("site_id", site.id).maybeSingle();
  if (!conn?.encrypted_token) return { applied: 0, reason: "no_connection" };
  const { data: issues } = await admin.from("issues")
    .select("*").eq("owner_id", ownerId).eq("site_id", site.id).eq("status", "open");
  const fixable = (issues ?? []).filter((i) => (i.fix_snippet ?? "").length > 0 &&
    !(i.check_key ?? "").startsWith("deadlink.") &&
    !(i.check_key ?? "").startsWith("competitor."));
  if (!fixable.length) return { applied: 0, reason: "no_fixable_issues" };
  let token;
  try { token = decryptToken(conn.encrypted_token); } catch { return { applied: 0, reason: "token_decrypt_failed" }; }
  const baseBranch = conn.default_branch ?? "main";
  const verified = await verifyConnection(token, conn.repo_owner, conn.repo_name, baseBranch);
  if (!verified.ok) return { applied: 0, reason: "connection_invalid" };
  let applied = 0;
  for (const issue of fixable) {
    const result = await applyOneIssue({ token, connection: conn, issue, baseBranch });
    await admin.from("applied_fixes").insert({
      owner_id: ownerId, site_id: site.id, issue_id: issue.id,
      check_key: issue.check_key, file_path: result.filePath ?? "",
      status: result.status, github_pr_url: result.prUrl ?? null,
      commit_sha: result.commitSha ?? null, detail: result.detail ?? null,
    }).catch(() => null);
    if (result.status === "pushed" || result.status === "pr_open") {
      applied += 1;
      await admin.from("issues").update({ status: "fixed", github_pr_url: result.prUrl ?? null })
        .eq("id", issue.id);
    }
  }
  return { applied, attempted: fixable.length };
}

// ---------------------------------------------------------------------------
// refreshAll — the daily re-audit for every active customer
// ---------------------------------------------------------------------------

export async function refreshAll(admin) {
  const { data: subs } = await admin.from("subscriptions")
    .select("owner_id, status, trial_ends_at");
  const owners = (subs ?? []).filter((s) => {
    if (s.status === "active") return true;
    return s.status === "trialing" && s.trial_ends_at && new Date(s.trial_ends_at).getTime() > Date.now();
  }).map((s) => s.owner_id);

  const { data: run } = await admin.from("audit_runs")
    .insert({ status: "running", sites_audited: 0 }).select("id").single();

  let sitesAudited = 0;
  const skipped = [];
  const errors = [];
  for (const ownerId of owners) {
    const { data: sites } = await admin.from("sites").select("*").eq("owner_id", ownerId);
    for (const site of sites ?? []) {
      try {
        await runAuditForSite(admin, ownerId, site);
        sitesAudited += 1;
        try { await scanLinksForSite(admin, ownerId, site); } catch (e) { errors.push({ site: site.url, step: "scan_links", error: String(e?.message ?? e).slice(0, 120) }); }
        try { await checkKeywordsForSite(admin, ownerId, site); } catch (e) { errors.push({ site: site.url, step: "check_keywords", error: String(e?.message ?? e).slice(0, 120) }); }
        try { await analyzeCompetitorsForSite(admin, ownerId, site, null); } catch (e) { errors.push({ site: site.url, step: "competitors", error: String(e?.message ?? e).slice(0, 120) }); }
        const { data: conn } = await admin.from("github_connections")
          .select("id, auto_apply_enabled").eq("owner_id", ownerId).eq("site_id", site.id).maybeSingle();
        if (conn?.auto_apply_enabled) {
          try { await autoApplyForSite(admin, ownerId, site); } catch (e) { errors.push({ site: site.url, step: "auto_apply", error: String(e?.message ?? e).slice(0, 120) }); }
        }
        if (await weeklyReportDue(admin, ownerId, site.id)) {
          try { await generateWeeklyReportForSite(admin, ownerId, site); } catch (e) { errors.push({ site: site.url, step: "weekly_report", error: String(e?.message ?? e).slice(0, 120) }); }
        }
      } catch (e) {
        errors.push({ site: site.url, step: "audit", error: String(e?.message ?? e).slice(0, 120) });
      }
    }
  }
  // Customers with a subscription row but no access are skipped, not failed.
  const allOwnerIds = new Set((subs ?? []).map((s) => s.owner_id));
  for (const id of allOwnerIds) if (!owners.includes(id)) skipped.push(id);

  if (run?.id) {
    await admin.from("audit_runs").update({
      finished_at: new Date().toISOString(),
      sites_audited: sitesAudited,
      status: errors.length && sitesAudited === 0 ? "failed" : "completed",
    }).eq("id", run.id);
  }
  return { sitesAudited, customersAudited: owners.length, skippedCustomers: skipped.length, errors };
}
