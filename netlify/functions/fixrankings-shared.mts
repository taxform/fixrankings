// Shared helpers for the FixRankings payment functions.
//
// FixRankings — Netlify Functions + Supabase (mirrors the PayrollCheck 360
// conventions: generic error bodies, no secret leakage, server-side checks
// only). No secret, token, or key value lives in this file — only env var
// NAMES are read here.
//
// Assumed schema (owned by the schema worker; see netlify/PAYMENTS.md):
//   public.subscriptions (owner_id uuid PK, plan text, status text,
//     trial_ends_at timestamptz, current_period_end timestamptz,
//     stripe_customer_id text, stripe_subscription_id text,
//     paypal_subscription_id text, updated_at timestamptz)
//   public.stripe_events (event_id text PK, type text,
//     received_at timestamptz, payload jsonb)
//
// TRIAL RULE (non-negotiable): trial = full access until trial_ends_at, then
// locked unless paid. isAccessActive() grants on status "active", or on
// status "trialing" while trial_ends_at is still in the future — exactly
// the DB-side rule (migration 0001, public.has_active_access). A
// "trialing" row whose trial already ended is STALE and locked — Stripe
// moves a real trial to active/past_due when the trial ends, so a past
// trial_end with no paid status means no access. The old artifact's demo
// trial did NOT unlock audits; never repeat that. There is NO demo
// Activate path anywhere in this codebase.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export type Plan = "monthly" | "yearly";

export type SubscriptionRow = {
  owner_id: string;
  // DB check: plan in ('monthly','yearly','none'); 'none' means "no plan
  // yet" (e.g. Dan's seeded trial row) and is exposed as null publicly.
  plan: Plan | "none" | null;
  // DB check: status in ('trialing','active','past_due','canceled','none').
  status: string;
  trial_ends_at: string | null;
  current_period_end: string | null;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  paypal_subscription_id: string | null;
  updated_at?: string;
};

export type AuthedUser = { id: string; email: string | null };

// ---------------------------------------------------------------------------
// Env
// ---------------------------------------------------------------------------

export function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing_env:${name}`);
  return value;
}

function optionalEnv(name: string): string | undefined {
  return process.env[name] || undefined;
}

// ---------------------------------------------------------------------------
// HTTP helpers — generic errors only, mirroring the 360 pattern.
// ---------------------------------------------------------------------------

export function jsonResponse(
  status: number,
  body: Record<string, unknown>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export const ERR = {
  methodNotAllowed: () => jsonResponse(405, { error: "method_not_allowed" }),
  unauthorized: () => jsonResponse(401, { error: "unauthorized" }),
  invalidRequest: () => jsonResponse(400, { error: "invalid_request" }),
  verificationFailed: () =>
    jsonResponse(403, { error: "verification_failed" }),
  unavailable: () => jsonResponse(503, { error: "unavailable" }),
} as const;

/** Never log or return a secret. Log only a short, safe error tag. */
export function safeErrorTag(error: unknown): string {
  if (error instanceof Error) {
    // Strip anything after the first line; never echo provider bodies.
    return error.message.split("\n")[0].slice(0, 120);
  }
  return "unknown_error";
}

// ---------------------------------------------------------------------------
// Supabase clients
// ---------------------------------------------------------------------------

/** Bound any single Supabase HTTP call: a hung upstream must fail fast
 * (webhooks must answer 200 quickly; a stalled DB call must not hang the
 * function until Netlify's own timeout). */
function fetchWithTimeout(
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  const signal = init?.signal
    ? AbortSignal.any([init.signal, controller.signal])
    : controller.signal;
  return fetch(input, { ...init, signal }).finally(() =>
    clearTimeout(timer),
  );
}

/** Service-role client: bypasses RLS, server-side only. Never expose to the browser. */
export function getAdminClient(): SupabaseClient {
  return createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"), {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { fetch: fetchWithTimeout },
  });
}

/**
 * Verify the caller's Supabase JWT (Authorization: Bearer <token>) and
 * return their user id + email. The JWT is verified server-side against
 * Supabase Auth; a token the caller forged or borrowed from another app
 * does not verify here.
 */
export async function getAuthedUser(req: Request): Promise<AuthedUser | null> {
  const header = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/.exec(header);
  if (!match) return null;
  const token = match[1].trim();
  if (!token) return null;
  try {
    const anon = createClient(
      requiredEnv("SUPABASE_URL"),
      requiredEnv("SUPABASE_ANON_KEY"),
      {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { fetch: fetchWithTimeout },
      },
    );
    const { data, error } = await anon.auth.getUser(token);
    if (error || !data?.user) return null;
    return { id: data.user.id, email: data.user.email ?? null };
  } catch {
    return null;
  }
}

/**
 * Resolve an Auth user id from an email address (webhook path: the provider
 * tells us the payer's email, not our user id). Returns null when no such
 * user exists yet — the caller must then NOT invent an owner.
 *
 * Implementation note: the current supabase-js admin API has NO
 * getUserByEmail method (it was removed; only listUsers/getUserById
 * exist — verified against supabase-js 2.119.2 types, Nov 30, 2026), so
 * the fallback scans listUsers pages of 1,000 (bounded at 10 pages /
 * 10,000 users). Primary lookup is the `profiles` table (id = auth user
 * id, email), written server-side at signup. The primary linkage is
 * the success / return-URL verify step, which already knows the user id —
 * this email fallback only matters for webhooks that arrive before any
 * verify call created the row.
 */
export async function getUserIdByEmail(
  admin: SupabaseClient,
  email: string,
): Promise<string | null> {
  const wanted = email.toLowerCase();
  try {
    const { data, error } = await admin
      .from("profiles")
      .select("id")
      .eq("email", wanted)
      .maybeSingle();
    if (!error && data?.id) return data.id as string;
  } catch {
    // Fall through to the listUsers scan below.
  }
  try {
    for (let page = 1; page <= 10; page++) {
      const { data, error } = await admin.auth.admin.listUsers({
        page,
        perPage: 1000,
      });
      if (error || !data?.users) return null;
      const found = data.users.find(
        (u) => u.email?.toLowerCase() === wanted,
      );
      if (found) return found.id;
      if (data.users.length < 1000) return null; // Last page: not found.
    }
    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Access decision — the single source of truth for "can this user audit?"
// ---------------------------------------------------------------------------

/**
 * accessActive = status is "active"
 *             OR (status is "trialing" AND trial_ends_at is still in the future).
 * This is exactly the DB-side rule in migration 0001
 * (public.has_active_access) — one definition, in two places, kept in
 * agreement. "past_due" / "canceled" / "none" never grant access, even
 * with a future trial_ends_at (that combination is stale/inconsistent
 * data). A "trialing" row whose trial already ended is locked.
 */
export function isAccessActive(row: SubscriptionRow | null): boolean {
  if (!row) return false;
  if (row.status === "active") return true;
  if (row.status === "trialing" && row.trial_ends_at) {
    const trialEnd = new Date(row.trial_ends_at).getTime();
    if (Number.isFinite(trialEnd) && trialEnd > Date.now()) return true;
  }
  return false;
}

/**
 * Map a Stripe subscription status onto the statuses the DB allows
 * (migration 0001 CHECK: trialing | active | past_due | canceled | none).
 * Stripe can also send incomplete, incomplete_expired, unpaid, paused —
 * storing one verbatim would violate the CHECK and fail the upsert, so
 * they map to the closest locked state. "unpaid"/"incomplete"/"paused"
 * mean payment is owed but not received -> past_due (locked);
 * "incomplete_expired" means the checkout was abandoned -> canceled.
 */
export function normalizeStripeStatus(status: string): string {
  switch (status) {
    case "active":
    case "trialing":
    case "past_due":
    case "canceled":
      return status;
    case "incomplete_expired":
      return "canceled";
    case "incomplete":
    case "unpaid":
    case "paused":
      return "past_due";
    default:
      logSafe("unknown_stripe_status", status.slice(0, 40));
      return "past_due";
  }
}

/** Whole days of trial remaining; null when there is no live trial. */
export function trialDaysLeft(row: SubscriptionRow | null): number | null {
  if (!row?.trial_ends_at) return null;
  const ms = new Date(row.trial_ends_at).getTime() - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.ceil(ms / 86_400_000);
}

/** Public shape returned by fixrankings-subscription and the verify endpoints. */
export function publicSubscription(row: SubscriptionRow | null): {
  subscribed: boolean;
  accessActive: boolean;
  plan: Plan | null;
  status: string | null;
  trialEndsAt: string | null;
  trialDaysLeft: number | null;
  currentPeriodEnd: string | null;
} {
  return {
    subscribed: row !== null,
    accessActive: isAccessActive(row),
    // DB plan 'none' ("no plan yet", e.g. a seeded trial row) is null here.
    plan: row?.plan && row.plan !== "none" ? row.plan : null,
    status: row?.status ?? null,
    trialEndsAt: row?.trial_ends_at ?? null,
    trialDaysLeft: trialDaysLeft(row),
    currentPeriodEnd: row?.current_period_end ?? null,
  };
}

// ---------------------------------------------------------------------------
// Subscriptions table
// ---------------------------------------------------------------------------

export async function getSubscription(
  admin: SupabaseClient,
  ownerId: string,
): Promise<SubscriptionRow | null> {
  const { data, error } = await admin
    .from("subscriptions")
    .select(
      "owner_id, plan, status, trial_ends_at, current_period_end, stripe_customer_id, stripe_subscription_id, paypal_subscription_id, updated_at",
    )
    .eq("owner_id", ownerId)
    .maybeSingle();
  if (error) throw new Error(`subscription_read_failed:${error.code ?? "unknown"}`);
  return (data as SubscriptionRow | null) ?? null;
}

export async function getSubscriptionByStripeSubscriptionId(
  admin: SupabaseClient,
  stripeSubscriptionId: string,
): Promise<SubscriptionRow | null> {
  const { data, error } = await admin
    .from("subscriptions")
    .select(
      "owner_id, plan, status, trial_ends_at, current_period_end, stripe_customer_id, stripe_subscription_id, paypal_subscription_id, updated_at",
    )
    .eq("stripe_subscription_id", stripeSubscriptionId)
    .maybeSingle();
  if (error) throw new Error(`subscription_read_failed:${error.code ?? "unknown"}`);
  return (data as SubscriptionRow | null) ?? null;
}

export async function getSubscriptionByPaypalSubscriptionId(
  admin: SupabaseClient,
  paypalSubscriptionId: string,
): Promise<SubscriptionRow | null> {
  const { data, error } = await admin
    .from("subscriptions")
    .select(
      "owner_id, plan, status, trial_ends_at, current_period_end, stripe_customer_id, stripe_subscription_id, paypal_subscription_id, updated_at",
    )
    .eq("paypal_subscription_id", paypalSubscriptionId)
    .maybeSingle();
  if (error) throw new Error(`subscription_read_failed:${error.code ?? "unknown"}`);
  return (data as SubscriptionRow | null) ?? null;
}

export type SubscriptionPatch = {
  owner_id: string;
  plan?: Plan | null;
  status?: string;
  trial_ends_at?: string | null;
  current_period_end?: string | null;
  stripe_customer_id?: string | null;
  stripe_subscription_id?: string | null;
  paypal_subscription_id?: string | null;
};

/**
 * Upsert keyed on owner_id. Only fields present in the patch are written;
 * provider ids already stored are never blanked by a partial update.
 */
export async function upsertSubscription(
  admin: SupabaseClient,
  patch: SubscriptionPatch,
): Promise<SubscriptionRow> {
  const row: Record<string, unknown> = {
    owner_id: patch.owner_id,
    updated_at: new Date().toISOString(),
  };
  if (patch.plan) row.plan = patch.plan; // Never write null: plan is NOT NULL in the DB; null/undefined means "leave as-is" (a new row takes the 'none' default).
  if (patch.status !== undefined) row.status = patch.status;
  if (patch.trial_ends_at !== undefined) row.trial_ends_at = patch.trial_ends_at;
  if (patch.current_period_end !== undefined)
    row.current_period_end = patch.current_period_end;
  if (patch.stripe_customer_id !== undefined)
    row.stripe_customer_id = patch.stripe_customer_id;
  if (patch.stripe_subscription_id !== undefined)
    row.stripe_subscription_id = patch.stripe_subscription_id;
  if (patch.paypal_subscription_id !== undefined)
    row.paypal_subscription_id = patch.paypal_subscription_id;

  const { data, error } = await admin
    .from("subscriptions")
    .upsert(row, { onConflict: "owner_id" })
    .select(
      "owner_id, plan, status, trial_ends_at, current_period_end, stripe_customer_id, stripe_subscription_id, paypal_subscription_id, updated_at",
    )
    .single();
  if (error) throw new Error(`subscription_write_failed:${error.code ?? "unknown"}`);
  return data as SubscriptionRow;
}

// ---------------------------------------------------------------------------
// Stripe event idempotency
// ---------------------------------------------------------------------------

/**
 * Record a Stripe event id. Returns true when this is the FIRST time the
 * event is seen; false when it was already recorded (duplicate delivery —
 * the caller must return 200 without re-applying the event).
 */
export async function claimStripeEvent(
  admin: SupabaseClient,
  eventId: string,
  eventType: string,
  payload: unknown,
): Promise<boolean> {
  const { error } = await admin.from("stripe_events").insert({
    event_id: eventId,
    type: eventType,
    received_at: new Date().toISOString(),
    payload: payload ?? null,
  });
  if (!error) return true;
  // 23505 = unique violation: this event_id was already recorded.
  if (error.code === "23505") return false;
  throw new Error(`stripe_event_record_failed:${error.code ?? "unknown"}`);
}

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------

export function unixToIso(seconds: number | null | undefined): string | null {
  if (!seconds || !Number.isFinite(seconds)) return null;
  return new Date(seconds * 1000).toISOString();
}

export function logSafe(message: string, detail?: string): void {
  // eslint-disable-next-line no-console
  console.log(`[fixrankings-payments] ${message}${detail ? ` ${detail}` : ""}`);
}

export { optionalEnv };
