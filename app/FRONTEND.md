# FixRankings App — Frontend

Static single-page app served at `fixrankings.com/app/` from the `app/` folder
in the `taxform/fixrankings` repo (Netlify publish dir = repo root, no build
command). The launch page (`index.html` at repo root) is untouched.

Files:

- `index.html` — app shell: all views in one page, hash-routed.
- `app.js` — all client logic (vanilla JS, ES module). Supabase JS via CDN ESM import.
- `styles.css` — dashboard styling, no framework.

No secrets, tokens or keys appear in any of these files. No demo
"Activate" button exists anywhere in the app.

## Views / routes (hash routing, no page reloads)

| Route | View | What it shows |
|---|---|---|
| `#/dashboard` (default) | Sites list | Add-site form + each site's URL, display name, last audit time. Empty state when no sites yet. |
| `#/site/<id>` | Site detail | Overall / SEO / AEO / GEO scores (latest audit), pages-checked count, Run audit now, Check keywords, open/all issues with fix snippets and "Fix it for me" per issue, Fix-all button, audit history table. |
| `#/keywords` | Keywords | Site picker + keyword / position / last-checked table. A null position renders as "Not ranked yet" — never as 0. |
| `#/connections` | GitHub connections | Connected repos (owner/name, base path, mode) + add-connection form. Tokens are never displayed back. |
| `#/subscription` | Subscription | Plan, status, access, trial end, current period end + Stripe checkout links. |
| (no session) | Sign-in / sign-up | Email + password. Toggle between sign-in and create-account. Shows a generic referral notice when `?ref=` is present. |
| (signed in, no access) | Locked | "Your FixRankings access is paused" + Monthly/Annual Stripe checkout links + "I've just paid — check my subscription" refresh button. |

Auth state is shown in the top bar (email + Sign out) whenever signed in.

## Config flow (must happen first)

1. On boot, `app.js` calls `GET /app/api/config` — the only unauthenticated API call.
2. It expects `{ supabaseUrl, supabaseAnonKey }` (both public values).
3. It initialises the Supabase JS client from that response:
   `createClient(supabaseUrl, supabaseAnonKey)` via the CDN ESM import
   `https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm`.
4. If `/config` fails or returns incomplete data, the app shows an error and
   does not attempt sign-in — it cannot start without config.

## Auth flow

- Session is restored via `supabase.auth.getSession()`; `onAuthStateChange`
  signs the UI out if the session disappears.
- Sign-up: `supabase.auth.signUp({ email, password, options: { data: { ref } } })`
  where `ref` is the `?ref=` URL parameter when present. **Backend note:**
  the referral is carried as Supabase user metadata (`user_metadata.ref`).
  The backend must read it from there (e.g. on the `auth.users` row or the
  `user_metadata` in the JWT) and record the $25-flat creator referral.
  If email confirmation is enabled, sign-up shows "check your email for a
  confirmation link" and does not enter the app until a session exists.
- Sign-in: `supabase.auth.signInWithPassword({ email, password })`.
- Sign-out: `supabase.auth.signOut()` + local state cleared.
- After sign-in, the app calls `GET /app/api/me`. If `accessActive` is not
  `true`, the locked view is shown. A trial counts as full access until
  `trialEndsAt` — the backend decides this; the frontend only reads
  `accessActive`.

## Payment return handling

After Stripe/PayPal checkout the user returns to the app with a query param:

- `?session_id=…` → `POST /app/api/verify-stripe { sessionId }`
- `?subscription_id=…` → `POST /app/api/verify-paypal { subscriptionId }`

The app verifies (only when a session exists), shows the result, then strips
the params from the URL so a refresh does not re-verify. If the user returns
signed out, they are asked to sign in first.

## API contract built against

Base: `/app/api/*`. Every call except `/config` sends
`Authorization: Bearer <Supabase access token>`.

| Method + path | Request body / query | Response (as built against) |
|---|---|---|
| `GET /app/api/config` | — | `{ supabaseUrl, supabaseAnonKey }` |
| `GET /app/api/me` | — | `{ user: { email }, subscription: { plan, status, trialEndsAt, currentPeriodEnd }, accessActive }` |
| `GET /app/api/sites` | — | `[{ id, url, displayName, lastAuditAt }]` (a `{ sites: [...] }` wrapper is also accepted) |
| `POST /app/api/sites` | `{ url }` | The created site `{ id, url, displayName, lastAuditAt }` |
| `POST /app/api/run-audit` | `{ siteId }` | `{ audit: { id, seoScore, aeoScore, geoScore, overallScore, pagesChecked } }` |
| `GET /app/api/audits?siteId=` | — | Array of audits, newest first: `{ id, seoScore, aeoScore, geoScore, overallScore, pagesChecked, createdAt }` (a `{ audits: [...] }` wrapper is also accepted). Date field may be `createdAt`, `auditAt` or `checkedAt`. |
| `GET /app/api/issues?siteId=&status=open` | `status=open` or omitted for all | `[{ id, url, category, title, detail, fixSnippet, status, githubPrUrl }]` (a `{ issues: [...] }` wrapper is also accepted) |
| `POST /app/api/apply-fix` | `{ issueId }` | `{ prUrl }` (Review mode) or `{ committed: true }` (Auto mode) |
| `POST /app/api/apply-all-fixes` | `{ siteId }` | `{ applied: <number> }` is read if present; otherwise any 2xx is treated as success |
| `GET /app/api/keywords?siteId=` | — | `[{ keyword, position, checkedAt }]` where `position` is a number or `null` (not ranked). A `{ keywords: [...] }` wrapper is also accepted. |
| `POST /app/api/check-keywords` | `{ siteId }` | Any 2xx; positions are re-fetched afterwards |
| `GET /app/api/competitors?siteId=` | — | Not yet rendered — no competitors view is built; the endpoint is reserved for a later slice (see "Known gaps") |
| `GET /app/api/connections` | — | `[{ id, repoOwner, repoName, basePath, mode }]` (a `{ connections: [...] }` wrapper is also accepted). Must never return the token. |
| `POST /app/api/connections` | `{ repoOwner, repoName, basePath, mode, token }` | Any 2xx; the token is sent once, stored encrypted server-side, never returned |
| `GET /app/api/subscription` | — | `{ plan, status, trialEndsAt, currentPeriodEnd, accessActive }` |
| `POST /app/api/verify-stripe` | `{ sessionId }` | Any 2xx = confirmed |
| `POST /app/api/verify-paypal` | `{ subscriptionId }` | Any 2xx = confirmed |

Error handling:

- `401` → session expired; the app signs out locally and shows sign-in.
- `403` (or `accessActive: false` from `/me`) → locked view.
- `404` → treated as "this endpoint is not live yet": the view shows a
  plain "not available yet" message instead of crashing. Other HTTP errors
  surface the server's `error`/`message` field when present, else the status.
- Scores render as `—` when null/undefined. `pagesChecked` is shown exactly
  as reported (e.g. "1 page checked"). No score, date or count is ever
  invented client-side.

## GitHub connection form

Fields: repo owner, repo name, base path (blank = repo root), mode
(`review` = open a pull request per fix; `auto` = commit directly),
token (password input). The token is sent once in the POST body, then the
field is cleared immediately on success *and* on failure. It is never
written to `localStorage`, never displayed back, and the connections list
never shows it.

## Checkout links used (live, from the launch page)

- Stripe Monthly $24.99: `https://buy.stripe.com/6oU5kC2ENbbl0X1fYh5Vu01`
- Stripe Annual $249.99: `https://buy.stripe.com/14AaEW1AJenx8pt4fz5Vu02`

PayPal checkout (live links, verified verbatim from the launch page source in taxform/fixrankings main index.html on Nov 30):

- Monthly $24.99: `https://www.paypal.com/webapps/billing/plans/subscribe?plan_id=P-9DL20212WP1405024NMC7YTY`
- Annual $249.99: `https://www.paypal.com/webapps/billing/plans/subscribe?plan_id=P-07R380916X7918513NMC7ZAY`

Both links are wired into the locked and subscription views (coordinator fix, Nov 30 — the frontend worker had left them as placeholders because the links were not in its brief).

## What the backend workers must still provide

1. `GET /app/api/config` returning `{ supabaseUrl, supabaseAnonKey }`.
   Without this, the app cannot start at all.
2. All `/app/api/*` endpoints above, with the exact shapes in the table.
   The frontend tolerates array-vs-`{ key: [...] }` wrappers for list
   endpoints, but nothing else is flexible: field names must match.
3. `GET /app/api/me` must compute `accessActive` correctly: `true` during
   an unexpired trial (until `trialEndsAt`) and while a subscription is
   active; `false` otherwise. The frontend does not compute trial logic.
4. Referral recording: read `user_metadata.ref` from the Supabase sign-up
   (see "Auth flow") and store it against the user for the $25-flat creator
   commission. If the backend instead expects the ref via a different
   channel, the frontend must be told — `app.js` currently only sends it
   as sign-up metadata.
5. `POST /app/api/connections` must store the GitHub token encrypted
   server-side and never return it from `GET /app/api/connections`.
6. `POST /app/api/verify-stripe` and `POST /app/api/verify-paypal`, plus
   the live PayPal plan/checkout link so it can be added to the locked and
   subscription views (currently Stripe-only).
7. `netlify.toml` redirects exposing the functions as `/app/api/*`, and the
   `app/` folder deployed so `/app/` serves `app/index.html` with relative
   `./app.js` / `./styles.css` resolving.
8. Supabase Auth: email/password enabled; email-confirmation setting must
   be confirmed to the frontend (the sign-up flow already handles both
   cases, but a surprise confirmation requirement changes the first-run UX).

## Known gaps / deliberate non-builds

- No competitors view: `GET /app/api/competitors?siteId=` has no agreed
  response shape yet, so no UI is built for it. Add the shape to the
  contract first, then a view can be added.
- No billing-portal / cancel flow in the app: the subscription view points
  users to their payment receipt / support@payrolltaxreform.com until a
  portal URL exists.
- No multi-page crawl claims: the UI reports `pagesChecked` per audit and
  says nothing about whole-site coverage beyond that number.
- No dates are hardcoded anywhere; trial/period dates render only from API
  responses.

## Verification done

- `node --check` on the JS (run against a `.mjs` copy, because the file
  uses ESM `import` from the CDN and `node --check` on a plain `.js` file
  parses as CommonJS): passed.
- `index.html` parsed with Python's `html.parser` (tag-balance / parse
  check): passed.
- Grepped all three files for `sk-`, `api_key`, `token` in storage, and
  "Activate": no secrets, no localStorage use for tokens, no demo Activate
  button. (The word "token" appears only in code/comments about the GitHub
  token field, which is never persisted.)
- Launch page (`index.html` at repo root) not touched; no files written
  outside `~/workspace/fixrankings-rebuild/app/`.
