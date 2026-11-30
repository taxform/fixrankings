// FixRankings audit engine — port of the v7 artifact engine (spec:
// docs/AUDIT_ENGINE_SPEC.md, transcribed from seo-aeo-geo-app v7, Nov 30).
//
// Pure fetch/parse/score logic. No Supabase import here: DB writes live in
// runAuditForSite() at the bottom, which takes an admin client as an
// argument. No secrets, tokens, or keys in this file. No hardcoded dates:
// the author/freshness fix uses only a date actually found on the page,
// or omits the date entirely (v7 hardcoded "Updated November 2026" —
// an invented date — and that snippet is NOT ported).
//
// Scoring (must reproduce the verified live rows on a homepage-only run):
//   pillar  = round(100 * passed / total)
//   overall = round((seo + aeo + geo) / 3)
// Verified: payroll 80 (100/80/60), Reading Wallet 75 (86/80/60),
// Skabba 69 (86/80/40).
//
// Multi-page crawl (NEW in the rebuild; v7 was homepage-only, pagesChecked
// always 1): the sitemap's URLs are crawled (cap 10 pages + homepage).
// Aggregation rule (see AUDIT_ENGINE.md): each per-page check passes
// overall when it passes on a STRICT MAJORITY of crawled pages; with one
// page that reduces exactly to the v7 homepage check. Site-level checks
// (robots, sitemap, llms.txt, local.*) are evaluated once, on the homepage
// fetch + the parallel root fetches.

export const AUDIT_UA = "SEO-AEO-GEO-App/1.0";
export const LINKCHECK_UA = "Mozilla/5.0 FixRankings-LinkCheck/1.0";
export const HOME_TIMEOUT_MS = 9000;
export const ROOT_TIMEOUT_MS = 5000;
export const MAX_BODY_CHARS = 600000;
export const MAX_CRAWL_PAGES = 10; // sitemap pages, + homepage
export const MAX_SITEMAP_URLS = 50; // parsed, before the crawl cap

// ---------------------------------------------------------------------------
// Fetch helpers
// ---------------------------------------------------------------------------

export async function fetchWithTimeout(url, { timeoutMs, headers } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs ?? HOME_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: headers ?? { "user-agent": AUDIT_UA },
      redirect: "follow",
    });
    return res;
  } finally {
    clearTimeout(t);
  }
}

/** Fetch a page body as text, truncated. Returns { ok, status, html, finalUrl }. */
export async function fetchPage(url, timeoutMs = HOME_TIMEOUT_MS) {
  try {
    const res = await fetchWithTimeout(url, { timeoutMs });
    if (!res.ok) return { ok: false, status: res.status, html: "", finalUrl: url };
    const text = await res.text();
    return { ok: true, status: res.status, html: text.slice(0, MAX_BODY_CHARS), finalUrl: res.url || url };
  } catch {
    return { ok: false, status: 0, html: "", finalUrl: url };
  }
}

/** HEAD/GET probe used for robots.txt / sitemap.xml / llms.txt (5s each). */
export async function fetchRootFile(baseUrl, filename) {
  try {
    const url = new URL(filename, baseUrl).toString();
    const res = await fetchWithTimeout(url, { timeoutMs: ROOT_TIMEOUT_MS });
    if (!res.ok) return { ok: false, status: res.status, body: "" };
    const body = (await res.text()).slice(0, MAX_BODY_CHARS);
    return { ok: true, status: res.status, body };
  } catch {
    return { ok: false, status: 0, body: "" };
  }
}

// ---------------------------------------------------------------------------
// HTML parsing (regex/string-based, as in v7 — no DOM parser in Functions)
// ---------------------------------------------------------------------------

export function decodeEntities(s) {
  return s
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, " ");
}

export function stripTags(html) {
  return decodeEntities(
    html.replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  ).replace(/\s+/g, " ").trim();
}

function tagContent(html, tag) {
  const m = html.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return m ? decodeEntities(m[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() : "";
}

function metaContent(html, attr, value) {
  const re = new RegExp(
    `<meta[^>]*${attr}=["']${value}["'][^>]*content=["']([^"']*)["']`,
    "i",
  );
  let m = html.match(re);
  if (m) return decodeEntities(m[1]).trim();
  const re2 = new RegExp(
    `<meta[^>]*content=["']([^"']*)["'][^>]*${attr}=["']${value}["']`,
    "i",
  );
  m = html.match(re2);
  return m ? decodeEntities(m[1]).trim() : "";
}

function allHrefs(html) {
  const out = [];
  const re = /<a[^>]*href=["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(html)) !== null) out.push(m[1]);
  return out;
}

function ldJsonBlocks(html) {
  const out = [];
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(m[1].trim());
      out.push(parsed);
    } catch {
      // Malformed JSON-LD is ignored, exactly as v7 did (no crash).
    }
  }
  return out;
}

function flattenJsonLd(node, acc = []) {
  if (!node || typeof node !== "object") return acc;
  acc.push(node);
  if (Array.isArray(node["@graph"])) node["@graph"].forEach((n) => flattenJsonLd(n, acc));
  return acc;
}

function schemaTypes(html) {
  const types = new Set();
  for (const block of ldJsonBlocks(html)) {
    for (const node of flattenJsonLd(block)) {
      const t = node["@type"];
      if (typeof t === "string") types.add(t);
      else if (Array.isArray(t)) t.forEach((x) => typeof x === "string" && types.add(x));
    }
  }
  return types;
}

function hasSchemaType(html, ...wanted) {
  const types = schemaTypes(html);
  return wanted.some((w) => types.has(w));
}

function imgTags(html) {
  return [...html.matchAll(/<img[^>]*>/gi)].map((m) => m[0]);
}

function externalHrefs(html, ownHost) {
  const out = new Set();
  for (const href of allHrefs(html)) {
    try {
      const u = new URL(href, `https://${ownHost}/`);
      if ((u.protocol === "http:" || u.protocol === "https:") && u.hostname !== ownHost) {
        out.add(`${u.protocol}//${u.hostname}${u.pathname}`);
      }
    } catch { /* relative/unparseable hrefs are not external */ }
  }
  return [...out];
}

const DATE_RE =
  /\b(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4}\b|\b\d{4}-\d{2}-\d{2}\b/;

/**
 * The only date the engine ever reports: a PUBLICATION/UPDATE date that is
 * actually present on the page — datePublished/dateModified in ld+json,
 * a <time datetime>, or a "Published/Updated ..." label next to a date.
 * A bare date mention in body text does NOT count: a deadline such as
 * "the February 1, 2027 SSA filing deadline" is not a freshness signal,
 * and treating it as one would put a wrong date in the fix snippet.
 */
export function extractRealDate(html) {
  for (const block of ldJsonBlocks(html)) {
    for (const node of flattenJsonLd(block)) {
      for (const key of ["datePublished", "dateModified", "dateCreated"]) {
        if (typeof node[key] === "string" && DATE_RE.test(node[key])) return node[key].slice(0, 10);
      }
    }
  }
  const time = html.match(/<time[^>]*datetime=["']([^"']+)["']/i);
  if (time && DATE_RE.test(time[1])) return time[1].slice(0, 10);
  const text = stripTags(html);
  const labeled = text.match(/(?:published|updated|posted|last updated)\s*(?:on|:)?\s*((?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4}|\d{4}-\d{2}-\d{2})/i);
  if (labeled) return labeled[1];
  return null;
}

/** Author signal: ld+json author, a "written by" byline, or a "By <Name>" byline. */
export function hasAuthorSignal(html, text) {
  if (/"author"\s*:/i.test(html)) return true;
  if (/written by/i.test(text)) return true;
  return /\bby\s+[A-Z][a-z]+\s+[A-Z][a-z]+/.test(text);
}

function digitsOnly(s) {
  return (s || "").replace(/\D/g, "");
}

export function normalizePhoneDigits(s) {
  let d = digitsOnly(s);
  if (d.length === 11 && d.startsWith("1")) d = d.slice(1);
  return d;
}

// ---------------------------------------------------------------------------
// Sitemap handling (NEW: real parsing, incl. sitemap indexes)
// ---------------------------------------------------------------------------

export function parseSitemapXml(xml) {
  const urls = [];
  const isIndex = /<sitemapindex[\s>]/i.test(xml);
  if (isIndex) {
    const locs = [...xml.matchAll(/<sitemap>[\s\S]*?<loc>([^<]+)<\/loc>/gi)].map((m) => m[1].trim());
    return { isIndex: true, urls: [], childSitemaps: locs.slice(0, 5) };
  }
  for (const m of xml.matchAll(/<url>[\s\S]*?<loc>([^<]+)<\/loc>/gi)) {
    urls.push(m[1].trim());
  }
  return { isIndex: false, urls: urls.slice(0, MAX_SITEMAP_URLS), childSitemaps: [] };
}

/** Fetch + parse sitemap.xml, following an index (max 5 children). */
export async function discoverSitemapUrls(baseUrl) {
  const first = await fetchRootFile(baseUrl, "sitemap.xml");
  if (!first.ok) return { found: false, urls: [] };
  const parsed = parseSitemapXml(first.body);
  if (!parsed.isIndex) return { found: true, urls: parsed.urls };
  const urls = [];
  for (const child of parsed.childSitemaps) {
    try {
      const res = await fetchWithTimeout(child, { timeoutMs: ROOT_TIMEOUT_MS });
      if (!res.ok) continue;
      const childParsed = parseSitemapXml((await res.text()).slice(0, MAX_BODY_CHARS));
      urls.push(...childParsed.urls);
      if (urls.length >= MAX_SITEMAP_URLS) break;
    } catch { /* a dead child sitemap does not fail discovery */ }
  }
  return { found: true, urls: urls.slice(0, MAX_SITEMAP_URLS) };
}

/** Build a REAL sitemap from crawled pages (v7's single-homepage stub is not reproduced). */
export function buildSitemapXml(pages) {
  const entries = pages
    .map((p) => {
      const lastmod = p.realDate ? `\n    <lastmod>${escapeXml(p.realDate)}</lastmod>` : "";
      return `  <url>\n    <loc>${escapeXml(p.url)}</loc>${lastmod}\n  </url>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</urlset>\n`;
}

export function escapeXml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

// ---------------------------------------------------------------------------
// Per-page checks (thresholds verbatim from the spec)
// ---------------------------------------------------------------------------

/**
 * Run the 17 per-page checks on one fetched page.
 * Returns { checks: [{key, pillar, pass}], signals: {...} }.
 * Site-level checks (robots, sitemap, llms_txt, local.*) are NOT here.
 */
export function runPageChecks(page) {
  const { html, url } = page;
  const ownHost = new URL(url).hostname;
  const title = tagContent(html, "title");
  const meta = metaContent(html, "name", "description");
  const canonical = metaContent(html, "rel", "canonical") ||
    (/<link[^>]*rel=["']canonical["'][^>]*href=["']([^"']+)["']/i.exec(html)?.[1] ?? "");
  const ogTitle = metaContent(html, "property", "og:title");
  const ogDesc = metaContent(html, "property", "og:description");
  const ogImage = metaContent(html, "property", "og:image");
  const h1Count = (html.match(/<h1[\s>]/gi) || []).length;
  const imgs = imgTags(html);
  const missingAlt = imgs.filter((t) => !/alt=["'][^"']*["']/i.test(t)).length;
  const text = stripTags(html);
  const lower = text.toLowerCase();
  const ldTypes = schemaTypes(html);
  const hrefs = allHrefs(html).map((h) => h.toLowerCase());
  const hasAbout = hrefs.some((h) => h.includes("about"));
  const hasContact = hrefs.some((h) => h.includes("contact"));
  const externals = externalHrefs(html, ownHost);
  // author_freshness needs BOTH an author signal AND a real
  // publication/update date (structured or labelled — a bare date mention
  // such as a filing deadline is not a freshness signal).
  const realDate = extractRealDate(html);
  const hasAuthor = hasAuthorSignal(html, text);
  const hasDate = realDate !== null;
  const questionHeading = /<h[23][^>]*>[^<]*(how|what|why|when|where|which|should|can|is|are)[^<]*\?/i.test(html);
  const howWhatWhy = /\b(how to|how do|how does|what is|what are|why is|why do)\b/i.test(text);

  const checks = [
    { key: "reachable", pillar: "seo", pass: page.ok && html.length > 200 },
    { key: "title", pillar: "seo", pass: title.length >= 15 },
    { key: "meta_description", pillar: "seo", pass: meta.length >= 50 },
    { key: "canonical", pillar: "seo", pass: canonical.length > 0 },
    { key: "open_graph", pillar: "seo", pass: ogTitle.length > 0 && ogDesc.length > 0 && ogImage.length > 0 },
    { key: "h1", pillar: "seo", pass: h1Count === 1 },
    { key: "image_alt", pillar: "seo", pass: imgs.length === 0 || missingAlt === 0 },
    { key: "faq_schema", pillar: "aeo", pass: ldTypes.has("FAQPage") },
    // faq_visible tests the raw page HTML for faq wording. Evidence: on
    // Nov 30 all three live homepages scored AEO 80 in v7, which requires
    // faq_visible to pass on each — yet none of them has visible "faq"
    // wording; all three carry FAQPage in ld+json, which only a raw-HTML
    // test sees. v7 therefore tested the page HTML, not visible text only.
    { key: "faq_visible", pillar: "aeo", pass: /faq/i.test(html) || /frequently asked questions/i.test(text) },
    { key: "direct_answer", pillar: "aeo", pass: questionHeading || howWhatWhy },
    { key: "article_schema", pillar: "aeo", pass: ldTypes.has("Article") || ldTypes.has("BlogPosting") || ldTypes.has("WebSite") },
    { key: "breadcrumb", pillar: "aeo", pass: ldTypes.has("BreadcrumbList") },
    { key: "org_schema", pillar: "geo", pass: ldTypes.has("Organization") },
    { key: "trust_pages", pillar: "geo", pass: hasAbout && hasContact },
    { key: "citations", pillar: "geo", pass: externals.length >= 3 },
    { key: "author_freshness", pillar: "geo", pass: hasAuthor && hasDate },
  ];
  return {
    checks,
    signals: {
      title, meta, canonical, ogTitle, ogDesc, ogImage, h1Count,
      imgCount: imgs.length, missingAlt, externals: externals.length,
      wordCount: text ? text.split(/\s+/).length : 0,
      h2Count: (html.match(/<h2[\s>]/gi) || []).length,
      hasFaq: /\bfaq\b|frequently asked questions/i.test(text),
      schemaTypes: [...ldTypes],
      realDate, hasAuthor, hasDate, hasAbout, hasContact,
    },
  };
}

/** Local checks (is_local only) — owner-stated business fields, no GBP data. */
export function runLocalChecks(homepageHtml, localProfile) {
  const types = schemaTypes(homepageHtml);
  const hasLocalBusiness = [...types].some((t) =>
    t === "LocalBusiness" || /Business$/.test(t) || t === "Organization");
  let schemaPhone = null;
  let schemaName = null;
  for (const block of ldJsonBlocks(homepageHtml)) {
    for (const node of flattenJsonLd(block)) {
      if (typeof node.telephone === "string") schemaPhone = node.telephone;
      if (typeof node.name === "string") schemaName = node.name;
    }
  }
  const visibleText = stripTags(homepageHtml);
  const ownerPhone = normalizePhoneDigits(localProfile?.business_phone);
  const schemaPhoneDigits = normalizePhoneDigits(schemaPhone);
  const phoneInText = ownerPhone
    ? normalizePhoneDigits(visibleText).includes(ownerPhone) ||
      visibleText.replace(/\D/g, "").includes(ownerPhone)
    : false;
  const nameMatches = !!localProfile?.business_name &&
    (visibleText.toLowerCase().includes(localProfile.business_name.toLowerCase()) ||
      (schemaName || "").toLowerCase() === localProfile.business_name.toLowerCase());
  const napPass = !!ownerPhone && !!localProfile?.business_name &&
    schemaPhoneDigits === ownerPhone && (phoneInText || schemaPhoneDigits === ownerPhone) && nameMatches;
  const hoursInSchema = /"openingHours"\s*:/i.test(homepageHtml);
  const hoursVisible = /\b(open|hours|monday|mon–fri|mon-fri)\b/i.test(visibleText) &&
    /\d{1,2}(:\d{2})?\s*(am|pm)/i.test(visibleText);
  return [
    { key: "local.schema", pillar: "seo", pass: hasLocalBusiness && !!schemaPhone },
    { key: "local.nap", pillar: "seo", pass: napPass },
    { key: "local.hours", pillar: "seo", pass: hoursInSchema || hoursVisible },
  ];
}

// ---------------------------------------------------------------------------
// Fix definitions — one per checkKey (fixTitle / fixSnippet / fixInstructions)
// The author/freshness fix NEVER invents a date: it uses the page's real
// date when one was found, and otherwise says so and omits the date.
// ---------------------------------------------------------------------------

export const CHECK_META = {
  reachable: { pillar: "seo", title: "Site is not reachable" },
  title: { pillar: "seo", title: "Missing or short page title" },
  meta_description: { pillar: "seo", title: "Missing or short meta description" },
  canonical: { pillar: "seo", title: "Missing canonical URL" },
  open_graph: { pillar: "seo", title: "Incomplete Open Graph tags" },
  h1: { pillar: "seo", title: "Page must have exactly one H1" },
  image_alt: { pillar: "seo", title: "Images missing alt text" },
  sitemap: { pillar: "indexing", title: "Missing or unreachable sitemap.xml" },
  robots: { pillar: "indexing", title: "Missing or unreachable robots.txt" },
  faq_schema: { pillar: "aeo", title: "No FAQ schema (FAQPage)" },
  faq_visible: { pillar: "aeo", title: "No visible FAQ section" },
  direct_answer: { pillar: "aeo", title: "No direct-answer content" },
  article_schema: { pillar: "aeo", title: "No Article / BlogPosting schema" },
  breadcrumb: { pillar: "aeo", title: "No breadcrumb schema" },
  org_schema: { pillar: "geo", title: "No Organization schema" },
  llms_txt: { pillar: "geo", title: "Missing llms.txt" },
  trust_pages: { pillar: "geo", title: "Missing About / Contact pages" },
  citations: { pillar: "geo", title: "Too few external citations" },
  author_freshness: { pillar: "geo", title: "Missing author / freshness signals" },
  "local.schema": { pillar: "seo", title: "No LocalBusiness schema" },
  "local.nap": { pillar: "seo", title: "Name / phone mismatch (NAP)" },
  "local.hours": { pillar: "seo", title: "No opening hours published" },
};

export function fixFor(checkKey, ctx) {
  // ctx: { pageUrl, signals (homepage), localProfile, crawledPages }
  const s = ctx.signals ?? {};
  switch (checkKey) {
    case "title":
      return {
        fixTitle: "Add a descriptive page title (15+ characters)",
        fixSnippet: `<title>${escapeXml(s.title || "Your page title here — describe the page in 15+ characters")}</title>`,
        fixInstructions: "Put a unique, descriptive <title> of at least 15 characters in the <head> of the page. Use the page's real topic; do not copy another page's title.",
      };
    case "meta_description": {
      const desc = (s.meta || s.title || "").slice(0, 155);
      return {
        fixTitle: "Add a meta description (50–155 characters)",
        fixSnippet: `<meta name="description" content="${escapeXml(desc || "Write a 50–155 character summary of what this page offers.")}">`,
        fixInstructions: "Add a <meta name=\"description\"> of 50–155 characters in <head>. The fix text is sliced to 155 characters, per the v7 rule.",
      };
    }
    case "canonical":
      return {
        fixTitle: "Add a canonical URL",
        fixSnippet: `<link rel="canonical" href="${escapeXml(ctx.pageUrl)}">`,
        fixInstructions: "Add a canonical link in <head> pointing at this page's own URL.",
      };
    case "open_graph":
      return {
        fixTitle: "Complete the Open Graph tags",
        fixSnippet: `<meta property="og:title" content="${escapeXml(s.title || "")}">\n<meta property="og:description" content="${escapeXml((s.meta || "").slice(0, 155))}">\n<meta property="og:image" content="${escapeXml(new URL("/og-image.jpg", ctx.pageUrl).toString())}">`,
        fixInstructions: "All three are required: og:title, og:description and og:image. Replace the og:image URL with a real image that exists on the site.",
      };
    case "h1":
      return {
        fixTitle: "Use exactly one H1 per page",
        fixSnippet: "<h1>Page heading — one H1 only</h1>",
        fixInstructions: s.h1Count === 0
          ? "Add a single <h1> that states the page's topic. Do not use more than one."
          : `This page has ${s.h1Count} H1 tags. Keep one and change the rest to <h2>.`,
      };
    case "image_alt":
      return {
        fixTitle: "Add alt text to images",
        fixSnippet: `<img src="image.jpg" alt="Describe what the image shows">`,
        fixInstructions: `${s.missingAlt ?? 0} image(s) are missing alt text. Add a short, honest alt attribute to each <img> describing what it actually shows.`,
      };
    case "sitemap": {
      const pages = (ctx.crawledPages ?? []).map((p) => ({ url: p.url, realDate: p.realDate ?? null }));
      return {
        fixTitle: "Publish a real sitemap.xml",
        fixSnippet: buildSitemapXml(pages.length ? pages : [{ url: ctx.pageUrl, realDate: null }]),
        fixInstructions: "Publish sitemap.xml at the site root listing every crawled page (not just the homepage). lastmod is included only where a real date was found on that page.",
      };
    }
    case "robots":
      return {
        fixTitle: "Publish a robots.txt",
        fixSnippet: `User-agent: *\nAllow: /\nSitemap: ${escapeXml(new URL("/sitemap.xml", ctx.pageUrl).toString())}`,
        fixInstructions: "Publish robots.txt at the site root allowing crawling and pointing at /sitemap.xml.",
      };
    case "faq_schema":
      return {
        fixTitle: "Add FAQPage schema",
        fixSnippet: `<script type="application/ld+json">\n{"@context":"https://schema.org","@type":"FAQPage","mainEntity":[{"@type":"Question","name":"Your real question here?","acceptedAnswer":{"@type":"Answer","text":"Your real answer here."}}]}\n</script>`,
        fixInstructions: "Add FAQPage JSON-LD in <head> with the questions and answers the page actually answers. Do not invent questions the page does not answer.",
      };
    case "faq_visible":
      return {
        fixTitle: "Add a visible FAQ section",
        fixSnippet: `<section>\n<h2>Frequently asked questions</h2>\n<!-- Add the questions this page actually answers, with honest answers. -->\n</section>`,
        fixInstructions: "Add a visible FAQ section to the page body, matching the FAQPage schema (same questions and answers).",
      };
    case "direct_answer":
      return {
        fixTitle: "Add a direct answer near the top",
        fixSnippet: `<h2>What is this page about?</h2>\n<p>Answer the page's main question in one or two plain sentences, right near the top.</p>`,
        fixInstructions: "Open with a heading that asks the page's main question, then answer it directly in the first paragraph. Use how/what/why wording the page actually covers.",
      };
    case "article_schema":
      return {
        fixTitle: "Add Article / BlogPosting schema",
        fixSnippet: `<script type="application/ld+json">\n{"@context":"https://schema.org","@type":"Article","headline":"${escapeXml(s.title || "")}","author":{"@type":"Organization","name":"${escapeXml(ctx.localProfile?.business_name || "")}"}}\n</script>`,
        fixInstructions: "Add Article (or BlogPosting) JSON-LD in <head>. Fill author from the site's real publisher name; leave fields out rather than inventing them.",
      };
    case "breadcrumb":
      return {
        fixTitle: "Add BreadcrumbList schema",
        fixSnippet: `<script type="application/ld+json">\n{"@context":"https://schema.org","@type":"BreadcrumbList","itemListElement":[{"@type":"ListItem","position":1,"name":"Home","item":"${escapeXml(new URL("/", ctx.pageUrl).toString())}"}]}\n</script>`,
        fixInstructions: "Add BreadcrumbList JSON-LD in <head> reflecting the page's real path from the homepage.",
      };
    case "org_schema":
      return {
        fixTitle: "Add Organization schema",
        fixSnippet: `<script type="application/ld+json">\n{"@context":"https://schema.org","@type":"Organization","name":"${escapeXml(ctx.localProfile?.business_name || "")}","url":"${escapeXml(new URL("/", ctx.pageUrl).toString())}"}\n</script>`,
        fixInstructions: "Add Organization JSON-LD in <head> with the site's real name and URL. Fill the name from the local profile when set; do not guess it.",
      };
    case "llms_txt":
      return {
        fixTitle: "Publish llms.txt",
        fixSnippet: `# ${escapeXml(new URL("/", ctx.pageUrl).hostname)}\n\n> A short, honest description of what this site is.\n\n## Pages\n- [${escapeXml(ctx.pageUrl)}](${escapeXml(ctx.pageUrl)}): the homepage`,
        fixInstructions: "Publish llms.txt at the site root listing the site's real pages with one-line honest descriptions.",
      };
    case "trust_pages":
      return {
        fixTitle: "Link About and Contact pages",
        fixSnippet: `<a href="/about.html">About</a> · <a href="/contact.html">Contact</a>`,
        fixInstructions: "Both an About page and a Contact page must exist and be linked from the homepage. Create the missing one(s) first, then link them.",
      };
    case "citations":
      return {
        fixTitle: "Add at least 3 external citations",
        fixSnippet: `<!-- Add links to at least 3 authoritative external sources this page actually relies on, e.g. IRS guidance, official docs, or primary sources. -->`,
        fixInstructions: "Link out to at least 3 external domains the page genuinely cites. Do not link to unrelated sites to pad the count.",
      };
    case "author_freshness": {
      // NEVER invent a date. Only the page's real date is used, if found.
      const dateLine = s.realDate
        ? `<p>Updated ${escapeXml(s.realDate)}</p>`
        : `<!-- No publication date was found on this page. Add the page's REAL publication/update date here — never invent one. -->`;
      return {
        fixTitle: "Add author and freshness signals",
        fixSnippet: `<p>By ${escapeXml(ctx.localProfile?.business_name || "the site author")}</p>\n${dateLine}`,
        fixInstructions: s.realDate
          ? `Add an author byline and show the page's real date (${s.realDate}). Do not change the date unless the page content actually changed.`
          : "Add an author byline and the page's real publication or last-update date. If no date is known, leave the date out — never write a date you cannot verify.",
      };
    }
    case "local.schema": {
      const p = ctx.localProfile ?? {};
      const hasFields = p.business_name && p.business_phone;
      return {
        fixTitle: "Add LocalBusiness schema",
        fixSnippet: hasFields
          ? `<script type="application/ld+json">\n${JSON.stringify({ "@context": "https://schema.org", "@type": "LocalBusiness", name: p.business_name, telephone: p.business_phone, ...(p.business_address ? { address: p.business_address } : {}), ...(p.business_hours ? { openingHours: p.business_hours } : {}) }, null, 2)}\n</script>`
          : `<!-- Fill in the local profile (business name, phone, address, hours) first — the LocalBusiness JSON-LD is built from those owner-stated fields. -->`,
        fixInstructions: "Add LocalBusiness JSON-LD in <head>, built from the owner-stated fields in the local profile. No Google Business Profile data is used.",
      };
    }
    case "local.nap":
      return {
        fixTitle: "Fix the name / phone (NAP) mismatch",
        fixSnippet: `<!-- Make the business name and phone identical everywhere: the LocalBusiness schema, the visible footer, and the local profile. Owner-stated phone: ${escapeXml(ctx.localProfile?.business_phone || "(not set)")}. Digits are compared with a leading 1 stripped on 11-digit numbers. -->`,
        fixInstructions: "Correct the business name and phone so the schema, the visible page text, and the local profile all agree on digits (leading 1 stripped on 11-digit numbers) and name.",
      };
    case "local.hours":
      return {
        fixTitle: "Publish opening hours",
        fixSnippet: `<!-- Add openingHours to the LocalBusiness schema and show the hours on the page. Owner-stated hours: ${escapeXml(ctx.localProfile?.business_hours || "(not set)")}. -->`,
        fixInstructions: "Publish the business's real opening hours in the LocalBusiness schema (openingHours) and visibly on the page.",
      };
    default:
      return {
        fixTitle: CHECK_META[checkKey]?.title ?? checkKey,
        fixSnippet: "",
        fixInstructions: "See the audit detail for this check.",
      };
  }
}

// ---------------------------------------------------------------------------
// Scoring + aggregation
// ---------------------------------------------------------------------------

export function scorePillars(checks) {
  const pillars = { seo: { pass: 0, total: 0 }, aeo: { pass: 0, total: 0 }, geo: { pass: 0, total: 0 } };
  for (const c of checks) {
    if (c.pillar === "indexing") continue; // sitemap/robots excluded from scores
    if (!pillars[c.pillar]) continue;
    pillars[c.pillar].total += 1;
    if (c.pass) pillars[c.pillar].pass += 1;
  }
  const score = (p) => (p.total === 0 ? 0 : Math.round((100 * p.pass) / p.total));
  const seo = score(pillars.seo);
  const aeo = score(pillars.aeo);
  const geo = score(pillars.geo);
  return { seoScore: seo, aeoScore: aeo, geoScore: geo, overallScore: Math.round((seo + aeo + geo) / 3) };
}

/**
 * Aggregate per-page checks: a check passes overall when it passes on a
 * STRICT MAJORITY of crawled pages. With one page this is exactly v7.
 */
export function aggregateChecks(pageResults) {
  const keys = new Map();
  for (const pr of pageResults) {
    for (const c of pr.checks) {
      if (!keys.has(c.key)) keys.set(c.key, { key: c.key, pillar: c.pillar, passCount: 0, total: 0 });
      const entry = keys.get(c.key);
      entry.total += 1;
      if (c.pass) entry.passCount += 1;
    }
  }
  return [...keys.values()].map((e) => ({
    key: e.key, pillar: e.pillar, pass: e.passCount * 2 > e.total,
    passCount: e.passCount, total: e.total,
  }));
}

export function auditSummary(checks, scores) {
  const failed = checks.filter((c) => !c.pass);
  if (checks.some((c) => c.key === "reachable" && !c.pass)) {
    return "Site is unreachable — the homepage did not return usable HTML.";
  }
  if (failed.length === 0) return "Looking strong — every check passed.";
  const biggest = failed[0]?.key ?? "";
  return `${failed.length} issue${failed.length === 1 ? "" : "s"} found. Biggest win: ${CHECK_META[biggest]?.title ?? biggest}. Overall ${scores.overallScore}/100.`;
}

// ---------------------------------------------------------------------------
// Full audit run (fetch + crawl + score; no DB writes)
// ---------------------------------------------------------------------------

/**
 * Audit one site URL. Returns the full engine result.
 * localProfile: null, or { business_name, business_phone, business_address,
 *   business_hours } — owner-stated fields only.
 */
export async function runAuditSite(siteUrl, localProfile) {
  const home = await fetchPage(siteUrl, HOME_TIMEOUT_MS);
  const [robots, sitemap, llms] = await Promise.all([
    fetchRootFile(siteUrl, "robots.txt"),
    fetchRootFile(siteUrl, "sitemap.xml"),
    fetchRootFile(siteUrl, "llms.txt"),
  ]);
  const discovered = await discoverSitemapUrls(siteUrl);

  const pages = [{ url: siteUrl, ...home, realDate: home.ok ? extractRealDate(home.html) : null }];
  const ownHost = new URL(siteUrl).hostname;
  const crawlUrls = discovered.urls
    .filter((u) => {
      try { return new URL(u).hostname === ownHost && u !== siteUrl; } catch { return false; }
    })
    .slice(0, MAX_CRAWL_PAGES);
  for (const u of crawlUrls) {
    const p = await fetchPage(u, HOME_TIMEOUT_MS);
    pages.push({ url: u, ...p, realDate: p.ok ? extractRealDate(p.html) : null });
  }
  const pagesChecked = pages.filter((p) => p.ok && p.html.length > 200).length || 1;

  const pageResults = pages
    .filter((p) => p.ok && p.html.length > 200)
    .map((p) => runPageChecks(p));
  if (pageResults.length === 0) {
    // Unreachable homepage: every check fails, exactly as v7 would report.
    pageResults.push(runPageChecks({ url: siteUrl, html: "", ok: false }));
  }
  const aggregated = aggregateChecks(pageResults);
  const homepageSignals = pageResults[0]?.signals ?? runPageChecks({ url: siteUrl, html: home.html, ok: home.ok }).signals;

  const siteChecks = [
    { key: "sitemap", pillar: "indexing", pass: sitemap.ok },
    { key: "robots", pillar: "indexing", pass: robots.ok },
    { key: "llms_txt", pillar: "geo", pass: llms.ok },
  ];
  let checks = [...aggregated, ...siteChecks];
  if (localProfile?.is_local) {
    checks = [...checks, ...runLocalChecks(home.html, localProfile)];
  }
  // llms_txt is a site-level check but it must not double-count against the
  // per-page GEO set: it appears once, above. (Per-page runs do not emit it.)

  const scores = scorePillars(checks);
  const failed = checks.filter((c) => !c.pass);
  const ctx = {
    pageUrl: siteUrl,
    signals: homepageSignals,
    localProfile: localProfile ?? null,
    crawledPages: pages.map((p) => ({ url: p.url, realDate: p.realDate ?? null })),
  };
  const issues = failed.map((c) => {
    const fix = fixFor(c.key, ctx);
    return {
      checkKey: c.key,
      pillar: c.pillar,
      title: fix.fixTitle,
      detail: CHECK_META[c.key]?.title ?? c.key,
      fixSnippet: fix.fixSnippet,
      fixInstructions: fix.fixInstructions,
      pageUrl: siteUrl,
    };
  });
  return {
    ...scores,
    pagesChecked,
    crawledUrls: pages.map((p) => p.url),
    checks: checks.map((c) => ({ key: c.key, pillar: c.pillar, pass: c.pass })),
    issues,
    summary: auditSummary(checks, scores),
    signals: homepageSignals,
  };
}

// ---------------------------------------------------------------------------
// DB write: insert the audit row + refresh open issues (v7 runAudit rule)
// Deletes open issues EXCEPT deadlink.* and competitor.* and EXCEPT
// fixed/dismissed/queued checkKeys; inserts failed checks as new issues.
// Failed sitemap/canonical also auto-queue homepage indexing (high).
// ---------------------------------------------------------------------------

export async function runAuditForSite(admin, ownerId, site) {
  const localProfile = site.is_local
    ? {
        is_local: true,
        business_name: site.business_name ?? null,
        business_phone: site.business_phone ?? null,
        business_address: site.business_address ?? null,
        business_hours: site.business_hours ?? null,
      }
    : null;
  const result = await runAuditSite(site.url, localProfile);

  const { data: audit, error: auditErr } = await admin
    .from("audits")
    .insert({
      owner_id: ownerId,
      site_id: site.id,
      seo_score: result.seoScore,
      aeo_score: result.aeoScore,
      geo_score: result.geoScore,
      overall_score: result.overallScore,
      pages_checked: result.pagesChecked,
      raw: { checks: result.checks, summary: result.summary, crawledUrls: result.crawledUrls },
    })
    .select("id")
    .single();
  if (auditErr || !audit) throw new Error("audit_write_failed");

  // Preserve rule: keep deadlink.*/competitor.* issues and any issue whose
  // status is fixed / verified / ignored / queued / dismissed.
  const { data: existing } = await admin
    .from("issues")
    .select("id, check_key, status")
    .eq("owner_id", ownerId)
    .eq("site_id", site.id)
    .eq("status", "open");
  const deletable = (existing ?? []).filter(
    (i) => !(i.check_key ?? "").startsWith("deadlink.") &&
      !(i.check_key ?? "").startsWith("competitor."),
  );
  if (deletable.length) {
    await admin.from("issues").delete().in("id", deletable.map((i) => i.id));
  }
  // (Only status "open" rows were selected, so fixed / verified / ignored /
  // queued / dismissed issues are never in `deletable`.)

  const categoryFor = (pillar) =>
    pillar === "seo" ? "seo" : pillar === "aeo" ? "aeo" : pillar === "geo" ? "geo" : pillar === "indexing" ? "indexing" : "other";
  if (result.issues.length) {
    const rows = result.issues.map((iss) => ({
      owner_id: ownerId,
      site_id: site.id,
      audit_id: audit.id,
      url: iss.pageUrl,
      category: categoryFor(iss.pillar),
      title: iss.title,
      detail: iss.detail,
      fix_snippet: iss.fixSnippet,
      fix_instructions: iss.fixInstructions,
      check_key: iss.checkKey,
      status: "open",
    }));
    const { error: issErr } = await admin.from("issues").insert(rows);
    if (issErr) throw new Error("issue_write_failed");
  }

  // Failed sitemap/canonical auto-queue homepage indexing at high priority.
  const failedKeys = new Set(result.issues.map((i) => i.checkKey));
  if (failedKeys.has("sitemap") || failedKeys.has("canonical")) {
    await admin.from("indexing_queue").upsert(
      {
        owner_id: ownerId,
        site_id: site.id,
        url: site.url,
        priority: "high",
        status: "queued",
        reason: failedKeys.has("sitemap") ? "sitemap missing or unreachable" : "canonical missing",
      },
      { onConflict: "owner_id,site_id,url" },
    );
  }

  return { auditId: audit.id, ...result };
}
