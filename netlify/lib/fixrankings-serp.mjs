// FixRankings SERP provider abstraction (Worker 4).
//
// v7 used an internal web-search tool with no Netlify equivalent, so keyword
// checks need a real SERP provider. No account has been created and no key
// is stored: the provider is chosen at deploy time via env vars
// (SERP_PROVIDER + SERP_API_KEY, server-side only, never in the repo).
// When no provider is configured, checkKeywords returns "unavailable" —
// it never invents a position.
//
// RECOMMENDATION (researched Nov 30, 2026 — see AUDIT_ENGINE.md for the
// full comparison):
//   Primary: Serper (google.serper.dev) — 2,500 free queries once, no card
//   required; then $50 prepaid packs (50,000 credits, $1.00/1,000). Returns
//   Google organic results + answerBox (featured snippet) + knowledgeGraph
//   + peopleAlsoAsk. No verified true AI-Overview field in its /search
//   response — the answerBox is used as the "answer" source and labelled
//   as such; a missing answerBox means aiStatus = "no_answer".
//   Optional second source: Brave Search API Answers plan — grounded
//   answers with citations ($4/1,000 requests + $5/1M tokens, $5 free
//   credit/month) — but it requires a card on file, so it is NOT the
//   default for a cash-constrained launch. Do not sign up for it without
//   Dan's say.
//   Free monthly-renewing alternatives if Serper's one-time allowance runs
//   out: SerpApi free plan (250 searches/month, renews, 50/hour) or Tavily
//   (1,000 credits/month, no card).

export const SERP_PROVIDERS = ["serper", "brave", "serpapi"];

/**
 * Search one keyword. Returns a normalized result:
 * { results: [{ rank, url, domain, title, snippet, isOwn }],
 *   answerText, answerSources: [{title, url}], provider, rawCount }
 * `isOwn` is true when the result URL's hostname matches the site's host
 * (or is a subdomain of it). Throws on provider failure — callers turn
 * that into a generic 503, never a fabricated position.
 */
export async function searchSerp(keyword, siteUrl) {
  const provider = (process.env.SERP_PROVIDER ?? "serper").toLowerCase();
  const apiKey = process.env.SERP_API_KEY;
  if (!apiKey) {
    const err = new Error("serp_not_configured");
    err.code = "serp_not_configured";
    throw err;
  }
  const ownHost = new URL(siteUrl).hostname;
  if (provider === "serper") return searchSerper(keyword, ownHost, apiKey);
  if (provider === "brave") return searchBrave(keyword, ownHost, apiKey);
  if (provider === "serpapi") return searchSerpApi(keyword, ownHost, apiKey);
  const err = new Error("serp_provider_unknown");
  err.code = "serp_provider_unknown";
  throw err;
}

function normalizeResults(organic, ownHost) {
  return organic.slice(0, 20).map((r, i) => {
    let domain = "";
    try { domain = new URL(r.link ?? r.url).hostname; } catch { domain = r.domain ?? ""; }
    const host = domain.toLowerCase();
    const own = host === ownHost || host.endsWith(`.${ownHost}`);
    return {
      rank: r.position ?? i + 1,
      url: r.link ?? r.url ?? "",
      domain,
      title: r.title ?? "",
      snippet: r.snippet ?? "",
      isOwn: own,
    };
  });
}

async function searchSerper(keyword, ownHost, apiKey) {
  const res = await fetch("https://google.serper.dev/search", {
    method: "POST",
    headers: { "x-api-key": apiKey, "content-type": "application/json" },
    body: JSON.stringify({ q: keyword, num: 20, gl: "us", hl: "en" }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`serp_provider_error:${res.status}`);
  const data = await res.json();
  const results = normalizeResults(data.organic ?? [], ownHost);
  // Serper returns an answerBox (featured snippet) when Google shows one.
  // That is NOT a Google AI Overview; it is labelled as an answerBox below.
  const answerBox = data.answerBox ?? null;
  const answerText = answerBox?.answer ?? answerBox?.snippet ?? "";
  const answerSources = answerBox?.link ? [{ title: answerBox.title ?? "", url: answerBox.link }] : [];
  return { results, answerText, answerSources, answerKind: answerText ? "answerBox" : null, provider: "serper", rawCount: results.length };
}

async function searchBrave(keyword, ownHost, apiKey) {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(keyword)}&count=20&country=US&search_lang=en`;
  const res = await fetch(url, {
    headers: { "x-subscription-token": apiKey, accept: "application/json" },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`serp_provider_error:${res.status}`);
  const data = await res.json();
  const web = data.web?.results ?? [];
  const results = normalizeResults(web.map((r) => ({ link: r.url, title: r.title, snippet: r.description, position: undefined })), ownHost);
  // Brave's web endpoint has no AI answer; the separate Answers plan does.
  // Without it, aiStatus is honestly no_answer (never invented).
  return { results, answerText: "", answerSources: [], answerKind: null, provider: "brave", rawCount: results.length };
}

async function searchSerpApi(keyword, ownHost, apiKey) {
  const url = `https://serpapi.com/search.json?q=${encodeURIComponent(keyword)}&num=20&gl=us&hl=en&api_key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`serp_provider_error:${res.status}`);
  const data = await res.json();
  const results = normalizeResults(data.organic_results ?? [], ownHost);
  const answerText = data.answer_box?.answer ?? data.answer_box?.snippet ?? "";
  const answerSources = data.answer_box?.link ? [{ title: data.answer_box.title ?? "", url: data.answer_box.link }] : [];
  return { results, answerText, answerSources, answerKind: answerText ? "answerBox" : null, provider: "serpapi", rawCount: results.length };
}

/**
 * AI-overview status, v7 rule preserved:
 * - has answer if combined answer/overview text > 20 chars or sources present
 * - cited if the site domain appears in the answer text or a source hostname
 * - else not_cited; no AI data -> no_answer (never invent a citation).
 * answerKind records WHERE the answer came from ("answerBox" vs a true
 * "aiOverview" — no configured provider today returns a true AI Overview,
 * so aiOverview is never claimed).
 */
export function detectAiStatus({ answerText, answerSources, answerKind }, siteUrl) {
  const ownHost = new URL(siteUrl).hostname;
  const text = (answerText ?? "").trim();
  const sources = answerSources ?? [];
  if (text.length <= 20 && sources.length === 0) {
    return { aiStatus: "no_answer", aiDetail: "No answer shown for this keyword.", answerKind: answerKind ?? null };
  }
  const citedInText = text.toLowerCase().includes(ownHost.toLowerCase());
  const citedInSources = sources.some((s) => {
    try { return new URL(s.url).hostname === ownHost; } catch { return false; }
  });
  if (citedInText || citedInSources) {
    return {
      aiStatus: "cited",
      aiDetail: `Site cited in the ${answerKind ?? "answer"} for this keyword.`,
      answerKind: answerKind ?? null,
    };
  }
  return {
    aiStatus: "not_cited",
    aiDetail: `An answer was shown for this keyword but it does not cite this site.`,
    answerKind: answerKind ?? null,
  };
}

/** Position = rank of the first own result, else null ("not ranked"). */
export function firstOwnPosition(results) {
  const own = results.find((r) => r.isOwn);
  return own ? own.rank : null;
}
