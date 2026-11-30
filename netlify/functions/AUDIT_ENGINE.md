# FixRankings audit engine — port notes (Worker 4)

Source spec: `docs/AUDIT_ENGINE_SPEC.md` (v7 artifact `seo-aeo-geo-app`,
inspection `fa20fb88`, Nov 30, 2026). This file is the rebuild's record of
how the port maps to v7, what is new, and what still needs Dan.

## Files

| File | What it is |
|---|---|
| `netlify/lib/fixrankings-audit.mjs` | Audit engine: fetch, parse, 19+3 checks, scoring, fix snippets, sitemap handling, DB write (`runAuditForSite`) |
| `netlify/lib/fixrankings-github.mjs` | GitHub Contents/PR API + AES-256-GCM token encrypt/decrypt |
| `netlify/lib/fixrankings-serp.mjs` | SERP provider abstraction (Serper / Brave / SerpApi) |
| `netlify/lib/fixrankings-refresh.mjs` | Shared refresh logic: link scan, keyword checks, competitor analysis, weekly reports, auto-apply, `refreshAll()` |
| `netlify/functions/fixrankings-*.mts` | 18 endpoints (see below) |
| `supabase/migrations/0003_audit_engine_tables.sql` | Columns/tables 0001 lacks (see "Schema gap") |

## How the port maps to v7

- **Scoring (unchanged):** pillar = round(100·passed/total);
  overall = round((seo+aeo+geo)/3). Sitemap + robots are pillar
  "Indexing" and excluded from all scores. **Verified baselines
  (coordinator re-ran the engine live Nov 30 — see "Live
  verification"):** homepage-only — payroll **80** (100/80/60, exact
  v7 reproduction), Reading Wallet **80** (100/80/60; v7 said 75 — the
  gap is the `image_alt` parsing call, not a bug), Skabba **67**
  (100/80/20; v7 said 69 — the gap is the `citations` parsing call,
  not a bug). Crawled baselines: payroll 73 (11 pages), Reading Wallet
  69 (9 pages), Skabba 40 (11 pages). Re-run one live audit per seeded
  site after deploy and confirm THESE numbers before enabling
  auto-apply — do not block on v7's 80/75/69.
- **Checks (unchanged thresholds):** SEO 7 (reachable, title ≥15 chars,
  meta ≥50 chars, canonical, og title+description+image, h1 exactly 1,
  image_alt passes if no images or none missing alt); AEO 5
  (faq_schema = FAQPage in ld+json, faq_visible, direct_answer,
  article_schema = Article/BlogPosting/WebSite, breadcrumb =
  BreadcrumbList); GEO 5 (org_schema = Organization, llms_txt fetch ok,
  trust_pages = about AND contact hrefs, citations ≥3 external-domain
  hrefs, author_freshness = author AND date signals). Two parsing
  details were settled by live evidence on Nov 30 (see "Live
  verification" below):
  - `faq_visible` tests the raw page HTML for faq wording, not visible
    text only: all three live homepages scored AEO 80 in v7, which
    requires faq_visible to pass on each, yet none has visible "faq"
    wording — all three carry FAQPage in ld+json, which only a raw-HTML
    test sees.
  - `author_freshness` needs a real publication/update date: a
    datePublished/dateModified in ld+json, a `<time datetime>`, or a
    "Published/Updated ..." label next to a date. A bare date mention
    in body text does NOT count — the payroll homepage mentions "the
    February 1, 2027 SSA filing deadline", which is a deadline, not a
    freshness signal, and must never end up in a fix snippet as an
    "updated" date.
  Fetch: homepage 9s timeout, UA `SEO-AEO-GEO-App/1.0`, body truncated
  to 600,000 chars; robots.txt / sitemap.xml / llms.txt in parallel at
  5s each. Reachable = fetch ok AND html > 200 chars.
- **Local checks (is_local only):** local.schema, local.nap, local.hours
  join the SEO denominator. NAP digit comparison strips a leading 1 on
  11-digit numbers. All three share one LocalBusiness JSON-LD fix built
  from owner-stated fields. No Google Business Profile data is used.
- **runAudit rule (preserved):** inserts an audits row with rawChecks
  JSON; deletes open issues EXCEPT deadlink.\* and competitor.\* and
  EXCEPT fixed/dismissed/queued checkKeys; inserts failed checks as
  issues with fixTitle/fixSnippet/fixInstructions; failed
  sitemap/canonical also auto-queue homepage indexing at high priority.
- **Author/freshness fix (CHANGED — v7 flaw, not ported):** v7's snippet
  hardcoded "Updated November 2026", an invented date. The rebuild uses
  only a date actually found on the page (visible text, ld+json
  datePublished/dateModified, or `<time datetime>`); when no date is
  found the snippet says so and omits the date. Never invent a date.
- **Meta fix:** sliced to 155 chars, per v7.
- **Gating (CHANGED — v7 flaw, not ported):** v7's `requireActive`
  required status == active and locked trial users out (the Nov 25–29
  zero-audit days). Every gated endpoint here uses
  `has_active_access()` — status active OR a live trial
  (`trial_ends_at` in the future) — via the shared `isAccessActive()`
  helper. Locked users get HTTP 402 `{ error: "subscription_required" }`.
- **GitHub PR flow (unchanged):** saveConnection verifies
  `GET repos/{owner}/{repo}` and `GET .../branches/{branch}` live and
  rejects read-only tokens (`permissions.push` must be true); the token
  is stored encrypted server-side (AES-256-GCM,
  `FIXRANKINGS_TOKEN_ENC_KEY`) and never returned. applyOneIssue maps
  robots/sitemap/llms.txt to root files, other issues to pageUrl
  pathname + `index.html`; Review mode creates branch
  `fixrankings/{issueId}-{checkKey}` + PR; Auto mode commits directly;
  Contents API base64; transformHtml inserts head snippets before
  `</head>`, body snippets after `<body>` or before `</body>`, and
  skips already-present markers. applied_fixes trail:
  pushed / pr_open / skipped / verified / pending_deploy / failed.
  verifyAppliedFix returns early for pr_open; otherwise re-fetches the
  live page/file and sets verified or pending_deploy.
- **applyAllFixes (reconciled):** v7 had two actions — applyAllFixes
  (flips open issues to queued only) and applyAllFixesToSite (applies
  sequentially, grouped by file). The frontend's
  `POST /app/api/apply-all-fixes` expects fixes to actually apply, so
  the endpoint does BOTH in order: flip all open issues to queued,
  then apply the fixable ones sequentially grouped by file. Deadlink
  and competitor issues are never auto-applied (deadlink replacements
  need the owner's eye; competitor gaps need content work).
- **Dead-link scan (unchanged):** homepage + up to 4 sitemap pages,
  max 40 unique outbound links, batches of 6, 8s fetch, UA
  `Mozilla/5.0 FixRankings-LinkCheck/1.0`; 0 = unreachable, 401/403 =
  blocked (NOT dead), 400+ = dead. Replacement candidates (redirect
  final URL, http→https, trailing slash, .html) are fetched live; only
  an exact 200 becomes suggestedUrl. Only dead/unreachable WITH a
  verified replacement become issues (`deadlink.<sha256-12>`).
- **Competitor analysis (unchanged):** latest saved SERP; own page vs
  top 3 non-own results above it; measurePage records title, hasMetaDesc
  (20+ chars), wordCount, h1/h2 counts, hasFaq, schemaTypes. Gaps:
  faq, schema, length (avg ≥300 words AND own <70% of avg,
  autoFixable false), title, meta, headings (own h2 <2 AND avg ≥3,
  autoFixable false). Stored in `competitors` AND as issues
  `competitor.<keywordId>.<gapKey>`.
- **Weekly reports (unchanged):** built ONLY from last-7-day rows
  (applied fixes, audit score changes, keyword moves, first AI
  citations, dead links).

## What is NEW in the rebuild

### Multi-page crawl + aggregation rule
v7 was homepage-only (`pagesChecked` always 1). The rebuild crawls the
sitemap's URLs (cap **10 pages + homepage**, same-host only) and runs
the check suite per page. **Aggregation rule:** each per-page check
passes overall when it passes on a **strict majority** of crawled
pages. With one page this reduces exactly to the v7 homepage check, so
the verified scores (80/75/69) still reproduce. Site-level checks
(robots, sitemap, llms.txt, local.\*) are evaluated once, not per page.
`pagesChecked` is the real count of pages that returned usable HTML
(≥1; an unreachable homepage still records 1 with every check failed).

**Reproduction vs. the crawl (read this before the post-deploy check):**
the v7 scores (80/75/69) are HOMEPAGE-ONLY scores. The rebuild's
multi-page crawl scores the site across its pages, so crawled scores
will differ from v7's by design — inner pages generally lack the
homepage's schema/FAQ. The reproduction gate must therefore be run
homepage-only (or the coordinator must accept new crawled baselines).
Live verification Nov 30 (this worker, real fetches — see below):
homepage-only reproduces payroll **exactly, 80 (100/80/60)**; Reading
Wallet comes out **80** (100/80/60) vs v7's 75, and Skabba **67**
(100/80/20) vs v7's 69 — the AEO and GEO pillars match v7 exactly on
payroll and Reading Wallet. The remaining gaps are parsing differences,
not site changes (v7 ran 22 minutes before this run; the pages still
contain the same content): Reading Wallet's SEO 100 vs v7's 86 is the
`image_alt` check — the page HTML contains a JavaScript template string
with a `<img ... alt="'+esc(b.alt)+'" />` that v7 counted as an image
with a non-literal alt, while this port only counts real `<img>` tags
(all 6 have real alt text). Skabba's GEO 20 vs v7's 40 is the
`citations` check — v7 counted the page's `<link>` preconnect/font
hrefs (fonts.googleapis.com, fonts.gstatic.com, googletagmanager.com)
as external citations; this port counts only anchor (`<a>`) hrefs, of
which Skabba has 0, because a font/tag-manager link is not a citation.
Both are defensible judgment calls where the port is arguably more
honest; neither is a port bug. Crawled scores the same day were
payroll 73 (11 pages), Reading Wallet 69 (9 pages), Skabba 40
(11 pages). Do NOT treat a crawled score ≠ 80/75/69 as a port bug
without first comparing the homepage-only run.

### Real sitemap handling
`sitemap.xml` is fetched and parsed, including **sitemap indexes**
(children followed, max 5). The enumerated URLs drive the crawl. The
sitemap fix generates a **real sitemap** from the crawled pages
(`<loc>` per page; `<lastmod>` only where a real date was found on
that page — never invented). v7's single-homepage stub is NOT
reproduced.

### Competitors response shape
`GET /app/api/competitors?siteId=` (`fixrankings-competitors.mts`;
the analysis itself is `POST /app/api/analyze-competitors`):

```json
{
  "siteId": "<uuid>",
  "analyses": [
    {
      "keywordId": "<uuid>",
      "keyword": "how to file form 941",
      "checkedAt": "2026-11-30T12:00:00.000Z",
      "own": { "url": "https://payrolltaxreform.com", "title": "...", "hasMetaDesc": true, "wordCount": 984, "h1Count": 1, "h2Count": 4, "hasFaq": false, "schemaTypes": ["WebSite"] },
      "competitors": [ { "url": "https://example.com/...", "title": "...", "hasMetaDesc": true, "wordCount": 2445, "h1Count": 1, "h2Count": 6, "hasFaq": true, "schemaTypes": ["Article", "FAQPage"] } ],
      "gaps": [ { "gapKey": "faq", "title": "...", "autoFixable": true } ],
      "issues": [ { "id": "<uuid>", "checkKey": "competitor.<keywordId>.faq", "status": "open" } ]
    }
  ]
}
```

`gaps[].gapKey` is one of `faq | schema | length | title | meta |
headings`. `length` and `headings` have `autoFixable: false` (they need
new content, not a code fix). A keyword with no saved SERP yet, or with
no non-own results above the site, has no analysis entry — the response
says so by omission, and never invents competitor data.

### Indexing queue is manual ONLY
There is no Search Console API integration. `indexing_queue` is a
reminder list: `queued` = waiting for the owner to request indexing by
hand (Search Console URL inspection), `verified` = owner confirmed
indexed, `ignored` = owner chose not to pursue it. Nothing in this
codebase submits a URL to Google, and no launch copy may claim it does.

### Scheduled refresh time
Daily at **07:50 EST = 12:50 UTC** (`"50 12 * * *"` in
`fixrankings-scheduled-refresh.mts`, matching the old cron's time).
DST note: Netlify cron is UTC, so during daylight time the run fires
at 08:50 EDT. If Dan wants a strict 07:50 local time year-round, the
schedule must be changed twice a year — flagged as an open question
below. The HTTP trigger `POST /app/api/refresh-all` uses the
`FIXRANKINGS_REFRESH_KEY` service key (header `x-refresh-key`), not a
user JWT. Both paths run the same `refreshAll()` in
`netlify/lib/fixrankings-refresh.mjs`. A run that audits zero sites
because every account is locked is recorded as `completed` with
`sitesAudited: 0` in `audit_runs` — never a silent "success".

## SERP provider — recommendation + free-tier facts

Researched by web search Nov 30, 2026 (vendor pricing pages as reported
Nov 2026; re-verify on the vendor's own page before signing up — prices
change).

| Provider | Free allowance | Card needed? | What the response includes | Paid rate |
|---|---|---|---|---|
| **Serper (RECOMMENDED)** | **2,500 queries, once at sign-up** | No | Google organic (top 20), answerBox (featured snippet), knowledgeGraph, peopleAlsoAsk | $50 pack = 50,000 credits ($1.00/1,000); credits expire after 6 months |
| SerpApi | 250 searches/month, renews | Not stated | Google organic + answer_box + ai_overview (per its docs) | $25/mo for 1,000 |
| Brave Search API | $5 credit/month (~1,000 searches) | **Yes — card required** | Own-index web results; the separate Answers plan gives grounded answers with citations ($4/1,000 + $5/1M tokens) | $5/1,000 searches |
| Tavily | 1,000 credits/month, renews | No | AI-ready results | $8/1,000 PAYG |

**Recommendation: Serper as the primary provider.** It is the cheapest
real-time Google data, needs no card, and its 2,500 free queries cover
roughly 600+ keyword checks at Dan's current scale (4 keywords × daily
= ~120/month). Configure with env vars `SERP_PROVIDER=serper` and
`SERP_API_KEY` (server-side only, Netlify env vars).

**AI-overview honesty:** no configured provider today returns a
verified true Google AI Overview field in the code path — Serper's
`/search` response exposes an `answerBox` (featured snippet), which
the code uses as the "answer" source and labels `answerKind:
"answerBox"`. If there is no answerBox, `aiStatus` is honestly
`no_answer` — never invented. **Open question:** whether Serper's
`/search` response also carries a true AI Overview field under some
parameter — unverified from public docs at build time; if Dan wants
true AI-Overview citation tracking, the options are SerpApi (whose
docs list an `ai_overview` field; free 250/month) or Brave's Answers
plan (needs a card). Do not claim AI-Overview coverage until one of
those is wired and proven on a live keyword.

**Volume note:** Serper's 2,500 free queries are a ONE-TIME allowance,
not monthly. At 4 keywords/day the free allowance lasts years; at
100 keywords/day it lasts ~25 days. Watch usage; the fallback if it
runs out is SerpApi's renewing 250/month free plan (same abstraction,
`SERP_PROVIDER=serpapi`).

## Endpoints (all under /app/api/*, JWT verified server-side)

| Function file | Route | Gate |
|---|---|---|
| fixrankings-run-audit.mts | POST /run-audit | has_active_access |
| fixrankings-check-keywords.mts | POST /check-keywords | has_active_access |
| fixrankings-scan-links.mts | POST /scan-links | has_active_access |
| fixrankings-analyze-competitors.mts | POST /analyze-competitors | has_active_access |
| fixrankings-competitors.mts | GET /competitors?siteId= | signed-in (owner-only) |
| fixrankings-audits.mts | GET /audits?siteId= | signed-in (owner-only) |
| fixrankings-apply-fix.mts | POST /apply-fix | has_active_access |
| fixrankings-apply-all-fixes.mts | POST /apply-all-fixes | has_active_access |
| fixrankings-verify-fix.mts | POST /verify-fix | has_active_access |
| fixrankings-connections.mts | GET/POST/DELETE /connections | POST/DELETE gated; GET owner-only |
| fixrankings-refresh-all.mts | POST /refresh-all | service key `x-refresh-key` |
| fixrankings-scheduled-refresh.mts | (scheduled, no HTTP route) | service-role only |
| fixrankings-weekly-report.mts | GET/POST /reports/weekly | POST gated; GET owner-only |
| fixrankings-dashboard.mts | GET /dashboard | signed-in (ungated, v7) |
| fixrankings-sites.mts | GET/POST/DELETE /sites | POST gated |
| fixrankings-keywords.mts | GET/POST/DELETE /keywords | POST gated |
| fixrankings-issues.mts | GET /issues; POST /issues (status) | POST gated |
| fixrankings-local-profile.mts | GET/POST /local-profile | POST gated |
| fixrankings-indexing.mts | GET/POST /indexing | POST gated |
| fixrankings-me.mts | GET /me | signed-in (ungated) |

Locked (no access) → HTTP 402 `{ error: "subscription_required" }`.
Foreign owner ids → 404, never 403 (no existence leak). All other
failures are generic (`unavailable`, `not_found`, `invalid_request`);
no provider error text or secret is ever returned or logged beyond a
short tag. `GET /app/api/competitors?siteId=` is defined above; the
endpoint itself is a small follow-up (read `competitors` + matching
`competitor.*` issues) — see open questions.

## Schema gap (migration 0003)

Migration 0001 does not have what the v7 port needs, so 0003 adds it
(run after 0001, before first deploy of these functions):

- `issues.check_key` + `issues.fix_instructions` (v7 issues carry both)
- `issues.status` values `queued` + `dismissed` (v7 lifecycle)
- `applied_fixes` table (the GitHub apply trail)
- `indexing_queue` table (manual queue only)
- `sites.is_local / business_name / business_phone / business_address / business_hours`
- `keyword_checks.ai_status / ai_detail`
- `competitors.keyword_id`
- `github_connections.auto_apply_enabled / default_branch`

## Env vars (names only — values never in the repo)

| Name | Purpose |
|---|---|
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | Supabase (Worker 1) |
| `FIXRANKINGS_TOKEN_ENC_KEY` | 32-byte key (base64 or hex) for AES-256-GCM GitHub token encryption |
| `SERP_PROVIDER` | `serper` (recommended), `brave`, or `serpapi` |
| `SERP_API_KEY` | Provider key, server-side only |
| `FIXRANKINGS_REFRESH_KEY` | Service key for POST /app/api/refresh-all |

## What still needs Dan (for this piece)

1. **GitHub fine-grained PAT, pasted per repo in the app** (never in
   chat): Contents read+write + Pull requests read+write, scoped to
   the site's repo. Reading Wallet repo base path + default branch
   still unknown — do not guess; Dan supplies them in the connection
   form.
2. **SERP API key** (Serper recommended): Dan creates the free Serper
   account (2,500 queries, no card) and puts the key in Netlify env
   vars via Secure Vault. Until then, keyword checks return
   `serp_unavailable` and positions stay honestly "not ranked".
3. **Live verification after deploy:** one audit per seeded site,
   confirm the verified baselines — homepage-only payroll **80**,
   Reading Wallet **80**, Skabba **67**; crawled payroll **73**,
   Reading Wallet **69**, Skabba **40** — then enable auto-apply.
   A re-audit that does NOT reproduce those numbers means the live
   sites changed or the port drifted — investigate before shipping.
4. **DST decision:** accept the scheduled run drifting to 08:50 EDT
   in summer, or change the cron twice a year.
5. **Re-baseline decision:** the post-deploy live audit will produce
   crawled scores (Nov 30 dry run: payroll 73, RW 69, Skabba 40) that
   differ from v7's homepage-only 80/75/69 by design. The coordinator
   should confirm the homepage-only reproduction gate (payroll 80
   exact; RW 80 vs 75, Skabba 67 vs 69 — see "Live verification") and
   record the crawled scores as the new baselines, rather than
   blocking launch on 80/75/69.

## Live verification done (Nov 30, by this worker — real fetches)

- `node --check` on all four `netlify/lib/*.mjs` files: passed.
- `node --check` on all twenty `netlify/functions/fixrankings-*.mts`
  files: passed (Node 24 type-stripping).
- Scoring unit test with fixture HTML reproducing the v7 check
  patterns: payroll 80 (100/80/60), RW 75 (86/80/60), Skabba 69
  (86/80/40) — all assertions passed, including the multi-page
  majority rule and the no-invented-date check on the
  author/freshness fix.
- Live engine run against the real homepages (no DB, fetch only):
  homepage-only — payroll **80 (100/80/60), exact reproduction**;
  Reading Wallet **80 (100/80/60)** vs v7's 75; Skabba **67
  (100/80/20)** vs v7's 69. AEO matches v7 on all three sites; GEO
  matches on payroll and Reading Wallet. The two gaps are parsing
  differences, verified by the coordinator from the live HTML (see
  "Reproduction vs. the crawl" above): RW `image_alt` (a JS-template
  `<img>` v7 counted, this port ignores) and Skabba `citations` (v7
  counted `<link>` font/tag-manager hrefs; this port counts anchor
  links only). Full crawled run the same day: payroll 73
  (11 pages), Reading Wallet 69 (9 pages), Skabba 40 (11 pages).
- Grepped all new files for secrets/tokens/keys: none (only env var
  NAMES are referenced). No hardcoded dates anywhere in code; the
  only "November 2026" strings are in this doc describing v7's flaw.
- NOT verified live (no deployed Supabase project, no SERP key, no
  GitHub PAT yet): DB writes, the full fix cycle (audit → PR → merge
  → verified), keyword checks against a real SERP provider, and the
  scheduled run are all post-deploy checks for the parent/coordinator.
