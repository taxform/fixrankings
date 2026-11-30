// Verify a PayPal subscription —
// POST /.netlify/functions/fixrankings-verify-paypal
// (also reachable as /app/api/paypal/verify)
//
// Called from the PayPal return URL, which carries subscription_id=I-....
// The return itself proves NOTHING — this function re-checks the
// subscription server-side with OAuth2 client credentials against live
// https://api-m.paypal.com and only then writes the subscriptions row.
//
// Requirements to grant:
//   1. GET /v1/billing/subscriptions/{id} returns status "ACTIVE"
//      (PayPal keeps a subscription ACTIVE through its 14-day trial, so a
//      trialing customer is ACTIVE here — trial users must NOT be locked
//      out on day one).
//   2. plan_id matches P-9DL20212WP1405024NMC7YTY (monthly) or
//      P-07R380916X7918513NMC7ZAY (yearly); anything else is rejected.
//   3. subscriber.email_address matches the signed-in user's email
//      (same weaker linkage as Stripe — see the TODO in
//      fixrankings-verify-stripe.mts; PayPal has no per-user reference
//      field on these plans).
//
// trial_ends_at: PayPal's subscription object does not expose a trial end
// directly, so it is computed best-effort from the plan's TRIAL billing
// cycle (GET /v1/billing/plans/{plan_id}) plus the subscription start_time.
// When it cannot be computed it stays null and access is driven by the
// ACTIVE status alone — which is correct, because PayPal moves a
// subscription out of ACTIVE when payment fails after the trial.
//
// Env: PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET, SUPABASE_URL,
// SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY. No secret values here.

import {
  ERR,
  getAdminClient,
  getAuthedUser,
  jsonResponse,
  logSafe,
  publicSubscription,
  requiredEnv,
  safeErrorTag,
  upsertSubscription,
  type Plan,
} from "./fixrankings-shared.mts";
import { PAYPAL_PLAN_IDS } from "./fixrankings-paypal-webhook.mts";

const PAYPAL_API = "https://api-m.paypal.com";

const PLAN_ID_TO_PLAN: Record<string, Plan> = {
  [PAYPAL_PLAN_IDS.monthly]: "monthly",
  [PAYPAL_PLAN_IDS.yearly]: "yearly",
};

type PaypalSubscription = {
  id: string;
  status?: string;
  plan_id?: string;
  start_time?: string;
  subscriber?: { email_address?: string | null } | null;
  billing_info?: { next_billing_time?: string | null } | null;
};

type PaypalPlan = {
  billing_cycles?: Array<{
    tenure_type?: string;
    frequency?: { interval_unit?: string; interval_count?: number } | null;
  }>;
};

async function getPaypalAccessToken(
  clientId: string,
  clientSecret: string,
): Promise<string> {
  const res = await fetch(`${PAYPAL_API}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`paypal_token_failed:${res.status}`);
  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) throw new Error("paypal_token_failed:no_token");
  return data.access_token;
}

async function paypalGet<T>(path: string, accessToken: string): Promise<T> {
  const res = await fetch(`${PAYPAL_API}${path}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`paypal_api_failed:${res.status}`);
  return (await res.json()) as T;
}

/**
 * Best-effort trial end: plan's TRIAL billing cycle frequency added to the
 * subscription start_time. Returns null when the plan has no TRIAL cycle
 * or anything about the shape is unexpected — never invent a date.
 */
function computeTrialEnd(
  plan: PaypalPlan,
  startTime: string | undefined,
): string | null {
  if (!startTime) return null;
  const trialCycle = plan.billing_cycles?.find(
    (cycle) => cycle.tenure_type === "TRIAL",
  );
  const frequency = trialCycle?.frequency;
  if (!frequency?.interval_unit || !frequency.interval_count) return null;
  const start = new Date(startTime).getTime();
  if (!Number.isFinite(start)) return null;
  const count = frequency.interval_count;
  const end = new Date(start);
  switch (frequency.interval_unit) {
    case "DAY":
      end.setUTCDate(end.getUTCDate() + count);
      break;
    case "WEEK":
      end.setUTCDate(end.getUTCDate() + count * 7);
      break;
    case "MONTH":
      end.setUTCMonth(end.getUTCMonth() + count);
      break;
    case "YEAR":
      end.setUTCFullYear(end.getUTCFullYear() + count);
      break;
    default:
      return null;
  }
  return end.toISOString();
}

export default async (req: Request): Promise<Response> => {
  if (req.method !== "POST") return ERR.methodNotAllowed();

  let clientId: string;
  let clientSecret: string;
  try {
    clientId = requiredEnv("PAYPAL_CLIENT_ID");
    clientSecret = requiredEnv("PAYPAL_CLIENT_SECRET");
  } catch {
    return ERR.unavailable();
  }

  const user = await getAuthedUser(req);
  if (!user) return ERR.unauthorized();

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return ERR.invalidRequest();
  }
  const subscriptionId =
    typeof (body as { subscriptionId?: unknown })?.subscriptionId === "string"
      ? ((body as { subscriptionId: string }).subscriptionId.trim())
      : "";
  if (!subscriptionId || !subscriptionId.startsWith("I-")) {
    return ERR.invalidRequest();
  }

  try {
    const accessToken = await getPaypalAccessToken(clientId, clientSecret);
    const sub = await paypalGet<PaypalSubscription>(
      `/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}`,
      accessToken,
    );

    if (sub.status !== "ACTIVE") return ERR.verificationFailed();

    const plan = sub.plan_id ? (PLAN_ID_TO_PLAN[sub.plan_id] ?? null) : null;
    if (!plan) {
      logSafe("verify_paypal_unknown_plan", `plan=${sub.plan_id ?? "none"}`);
      return ERR.verificationFailed();
    }

    // Linkage (weaker — same caveat as Stripe): the subscriber email must
    // match the signed-in user's email.
    const subscriberEmail = sub.subscriber?.email_address ?? null;
    if (
      !subscriberEmail ||
      !user.email ||
      subscriberEmail.toLowerCase() !== user.email.toLowerCase()
    ) {
      logSafe("verify_paypal_email_mismatch", `subscription=${sub.id}`);
      return ERR.verificationFailed();
    }

    // Best-effort trial end; null is fine — ACTIVE status drives access.
    let trialEndsAt: string | null = null;
    try {
      const planDetail = await paypalGet<PaypalPlan>(
        `/v1/billing/plans/${encodeURIComponent(sub.plan_id as string)}`,
        accessToken,
      );
      trialEndsAt = computeTrialEnd(planDetail, sub.start_time);
    } catch (error) {
      logSafe("verify_paypal_plan_lookup_failed", safeErrorTag(error));
    }

    const admin = getAdminClient();
    const row = await upsertSubscription(admin, {
      owner_id: user.id,
      plan,
      status: "active",
      trial_ends_at: trialEndsAt,
      current_period_end: sub.billing_info?.next_billing_time ?? null,
      paypal_subscription_id: sub.id,
    });

    return jsonResponse(200, publicSubscription(row));
  } catch (error) {
    logSafe("verify_paypal_error", safeErrorTag(error));
    return ERR.unavailable();
  }
};
