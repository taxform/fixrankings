// FixRankings GitHub auto-apply — port of the v7 GitHub flow (spec:
// docs/AUDIT_ENGINE_SPEC.md). Tokens are encrypted server-side with
// AES-256-GCM using FIXRANKINGS_TOKEN_ENC_KEY (env var name only; the key
// itself never appears in any file). Tokens are never returned to clients.
//
// Flow (v7, preserved):
// - saveConnection verifies GET repos/{owner}/{repo} and
//   GET repos/{owner}/{repo}/branches/{branch} live, rejects read-only
//   tokens, stores the token encrypted server-side.
// - applyOneIssue: robots/sitemap/llms.txt map to root files; other issues
//   to pageUrl pathname + index.html. Review mode creates branch
//   fixrankings/{issueId}-{checkKey} + a PR; Auto mode commits directly.
//   Writes via the Contents API (base64). transformHtml inserts head
//   snippets before </head>, body snippets after <body> or before </body>,
//   and skips already-present markers.
// - applied_fixes trail: pushed / pr_open / skipped / verified /
//   pending_deploy / failed.

import { createCipheriv, createDecipheriv, randomBytes, createHash } from "node:crypto";

const GITHUB_API = "https://api.github.com";

// ---------------------------------------------------------------------------
// Token encryption (AES-256-GCM). Key from env, base64 or hex or raw 32 bytes.
// Stored format: base64(iv):base64(ciphertext+authTag) — one opaque string.
// ---------------------------------------------------------------------------

export function getTokenEncKey() {
  const raw = process.env.FIXRANKINGS_TOKEN_ENC_KEY;
  if (!raw) throw new Error("missing_env:FIXRANKINGS_TOKEN_ENC_KEY");
  let key;
  if (/^[0-9a-fA-F]{64}$/.test(raw.trim())) key = Buffer.from(raw.trim(), "hex");
  else {
    try {
      const b = Buffer.from(raw.trim(), "base64");
      key = b.length === 32 ? b : Buffer.from(raw, "utf8");
    } catch {
      key = Buffer.from(raw, "utf8");
    }
  }
  if (key.length !== 32) throw new Error("token_enc_key_invalid");
  return key;
}

export function encryptToken(plaintext) {
  const key = getTokenEncKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64")}:${Buffer.concat([ciphertext, tag]).toString("base64")}`;
}

export function decryptToken(stored) {
  const key = getTokenEncKey();
  const [ivB64, dataB64] = String(stored).split(":");
  if (!ivB64 || !dataB64) throw new Error("token_decrypt_failed");
  const iv = Buffer.from(ivB64, "base64");
  const data = Buffer.from(dataB64, "base64");
  const tag = data.subarray(data.length - 16);
  const ciphertext = data.subarray(0, data.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

// ---------------------------------------------------------------------------
// GitHub API helpers
// ---------------------------------------------------------------------------

async function gh(token, path, { method = "GET", body } = {}) {
  const res = await fetch(`${GITHUB_API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "FixRankings/1.0",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  return { status: res.status, ok: res.ok, data };
}

export function githubErrorTag(status) {
  if (status === 401 || status === 403) return "github_auth_failed";
  if (status === 404) return "github_not_found";
  if (status === 422) return "github_unprocessable";
  return "github_error";
}

/**
 * Verify a connection live: repo exists AND branch exists, and the token
 * can write (a read-only token is rejected). Write access is proven by
 * checking the repo's `permissions.push` flag on the repo response.
 * Returns { ok, error? } — never throws provider detail outward.
 */
export async function verifyConnection(token, owner, repo, branch) {
  const repoRes = await gh(token, `/repos/${owner}/${repo}`);
  if (!repoRes.ok) return { ok: false, error: githubErrorTag(repoRes.status) };
  if (repoRes.data?.permissions && repoRes.data.permissions.push !== true) {
    return { ok: false, error: "github_read_only_token" };
  }
  const branchRes = await gh(token, `/repos/${owner}/${repo}/branches/${branch}`);
  if (!branchRes.ok) return { ok: false, error: githubErrorTag(branchRes.status) };
  return { ok: true, defaultBranch: repoRes.data?.default_branch ?? branch };
}

// ---------------------------------------------------------------------------
// File mapping + transform (v7, preserved)
// ---------------------------------------------------------------------------

/** robots/sitemap/llms.txt map to root files; other issues to page pathname + index.html. */
export function resolveFilePath(issue, basePath) {
  const key = issue.check_key ?? issue.checkKey ?? "";
  const rootFile =
    key === "robots" ? "robots.txt" :
    key === "sitemap" ? "sitemap.xml" :
    key === "llms_txt" ? "llms.txt" : null;
  const join = (...parts) =>
    parts.filter((p) => p && p !== "/").map((p) => String(p).replace(/^\/+|\/+$/g, "")).join("/");
  if (rootFile) return join(basePath, rootFile);
  let pathname = "/";
  try { pathname = new URL(issue.url).pathname; } catch { /* keep root */ }
  if (pathname.endsWith(".html")) return join(basePath, pathname);
  return join(basePath, pathname, "index.html");
}

/** Does the snippet's marker already exist in the file? Skip if so. */
export function snippetAlreadyPresent(content, snippet) {
  const marker = snippetMarker(snippet);
  if (marker) return content.includes(marker);
  // Fallback: a long distinctive slice of the snippet itself.
  const probe = snippet.replace(/\s+/g, " ").trim().slice(0, 80);
  return probe.length > 20 && content.includes(probe);
}

/** First distinctive line of a snippet, used as the idempotency marker. */
export function snippetMarker(snippet) {
  const lines = String(snippet).split("\n").map((l) => l.trim()).filter(Boolean);
  return lines[0] ?? "";
}

/**
 * Insert a fix snippet into HTML: head snippets before </head>, body
 * snippets after <body> or before </body>. Non-HTML files (robots.txt,
 * sitemap.xml, llms.txt) are replaced wholesale by the snippet.
 */
export function transformHtml(content, snippet, kind) {
  if (kind === "file") return snippet; // root text files are written whole
  if (snippetAlreadyPresent(content, snippet)) return { content, skipped: true };
  if (/<\/head>/i.test(content)) {
    return { content: content.replace(/<\/head>/i, `${snippet}\n</head>`), skipped: false };
  }
  if (/<body[^>]*>/i.test(content)) {
    return { content: content.replace(/<body[^>]*>/i, (m) => `${m}\n${snippet}`), skipped: false };
  }
  if (/<\/body>/i.test(content)) {
    return { content: content.replace(/<\/body>/i, `${snippet}\n</body>`), skipped: false };
  }
  return { content: `${content}\n${snippet}\n`, skipped: false };
}

export function isHeadSnippet(snippet) {
  const s = snippet.trimStart();
  return s.startsWith("<title") || s.startsWith("<meta") || s.startsWith("<link") ||
    s.startsWith("<script type=\"application/ld+json\"");
}

// ---------------------------------------------------------------------------
// Contents API + branches + PRs
// ---------------------------------------------------------------------------

export async function getFile(token, owner, repo, path, branch) {
  const res = await gh(
    token,
    `/repos/${owner}/${repo}/contents/${encodeURIComponent(path).replace(/%2F/g, "/")}?ref=${encodeURIComponent(branch)}`,
  );
  if (res.status === 404) return { exists: false, sha: null, content: null };
  if (!res.ok) throw new Error(githubErrorTag(res.status));
  const content = res.data?.content
    ? Buffer.from(String(res.data.content).replace(/\n/g, ""), "base64").toString("utf8")
    : "";
  return { exists: true, sha: res.data?.sha ?? null, content };
}

export async function putFile(token, owner, repo, path, branch, content, message, sha) {
  const res = await gh(token, `/repos/${owner}/${repo}/contents/${encodeURIComponent(path).replace(/%2F/g, "/")}`, {
    method: "PUT",
    body: {
      message,
      content: Buffer.from(content, "utf8").toString("base64"),
      branch,
      ...(sha ? { sha } : {}),
    },
  });
  if (!res.ok) throw new Error(githubErrorTag(res.status));
  return res.data?.commit?.sha ?? null;
}

export async function createBranch(token, owner, repo, baseBranch, newBranch) {
  const base = await gh(token, `/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(baseBranch)}`);
  if (!base.ok) throw new Error(githubErrorTag(base.status));
  const sha = base.data?.object?.sha;
  if (!sha) throw new Error("github_error");
  const res = await gh(token, `/repos/${owner}/${repo}/git/refs`, {
    method: "POST",
    body: { ref: `refs/heads/${newBranch}`, sha },
  });
  if (!res.ok) throw new Error(githubErrorTag(res.status));
  return true;
}

export async function createPullRequest(token, owner, repo, head, base, title, body) {
  const res = await gh(token, `/repos/${owner}/${repo}/pulls`, {
    method: "POST",
    body: { title, head, base, body },
  });
  if (!res.ok) throw new Error(githubErrorTag(res.status));
  return res.data?.html_url ?? null;
}

/** Short stable hash for branch names / deadlink keys. */
export function shortHash(s) {
  return createHash("sha256").update(s).digest("hex").slice(0, 12);
}

/**
 * Apply ONE issue to a connected repo. Returns
 * { status: 'pushed'|'pr_open'|'skipped'|'failed', prUrl?, commitSha?, detail? }.
 * mode 'review' => branch + PR; 'auto' => commit directly to the base branch.
 * Never throws provider detail; failures return { status: 'failed' }.
 */
export async function applyOneIssue({ token, connection, issue, baseBranch }) {
  const owner = connection.repo_owner;
  const repo = connection.repo_name;
  const basePath = connection.base_path ?? "";
  const mode = connection.mode ?? "review";
  const checkKey = issue.check_key ?? issue.checkKey ?? "fix";
  const filePath = resolveFilePath(issue, basePath);
  const snippet = issue.fix_snippet ?? "";
  if (!snippet) return { status: "skipped", detail: "no fix snippet for this issue" };
  const branchName = `fixrankings/${issue.id}-${String(checkKey).replace(/[^a-z0-9.-]/gi, "-")}`;
  try {
    let branch = baseBranch;
    if (mode === "review") {
      await createBranch(token, owner, repo, baseBranch, branchName);
      branch = branchName;
    }
    const file = await getFile(token, owner, repo, filePath, branch);
    const kind = filePath.endsWith(".html") ? "html" : "file";
    let nextContent;
    if (kind === "file") {
      if (file.exists && file.content.trim() === snippet.trim()) {
        return { status: "skipped", detail: "file already has this content" };
      }
      nextContent = snippet;
    } else {
      const transformed = transformHtml(file.content ?? "", snippet, "html");
      if (transformed.skipped) return { status: "skipped", detail: "snippet already present" };
      nextContent = transformed.content;
    }
    const commitSha = await putFile(
      token, owner, repo, filePath, branch, nextContent,
      `FixRankings: fix ${checkKey} (${issue.title ?? ""})`.slice(0, 200),
      file.sha,
    );
    if (mode === "review") {
      const prUrl = await createPullRequest(
        token, owner, repo, branchName, baseBranch,
        `FixRankings: fix ${checkKey}`,
        `Automated fix for "${issue.title ?? checkKey}" on ${issue.url ?? ""}.\n\nCheck: ${checkKey}\n\nReview and merge to apply.`,
      );
      return { status: "pr_open", prUrl, commitSha, filePath };
    }
    return { status: "pushed", commitSha, filePath };
  } catch (err) {
    const tag = err instanceof Error ? err.message : "github_error";
    return { status: "failed", detail: tag.startsWith("github_") ? tag : "github_error", filePath };
  }
}

/** Re-fetch the live page/file to confirm a fix landed (verifyAppliedFix). */
export async function verifyFixLive(issue, connection) {
  const filePath = resolveFilePath(issue, connection.base_path ?? "");
  const snippet = issue.fix_snippet ?? "";
  if (!snippet) return "pending_deploy";
  try {
    if (filePath.endsWith(".html")) {
      const res = await fetch(issue.url, { headers: { "user-agent": "FixRankings-Verify/1.0" }, signal: AbortSignal.timeout(9000) });
      if (!res.ok) return "pending_deploy";
      const html = await res.text();
      return snippetAlreadyPresent(html, snippet) ? "verified" : "pending_deploy";
    }
    // Root text files: compare against the raw file on the default branch.
    const rawUrl = `https://raw.githubusercontent.com/${connection.repo_owner}/${connection.repo_name}/${connection.default_branch ?? "main"}/${filePath}`;
    const res = await fetch(rawUrl, { signal: AbortSignal.timeout(9000) });
    if (!res.ok) return "pending_deploy";
    const body = await res.text();
    return body.trim() === snippet.trim() || body.includes(snippetMarker(snippet)) ? "verified" : "pending_deploy";
  } catch {
    return "pending_deploy";
  }
}
