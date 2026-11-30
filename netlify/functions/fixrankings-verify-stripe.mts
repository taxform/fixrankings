// Verify a Stripe Checkout (Payment Link) session —
// POST /.netlify/functions/fixrankings-verify-stripe
// (also reachable as /app/api/stripe/verify)
//
// Called from the Payment Link success URL, which carries
// ?session_id={CHECKOUT_SESSION_ID}. The redirect itself proves NOTHING —
// this function re-checks the session and the subscription server-side with
// STRIPE_SECRET_KEY and only then writes the subscriptions row.
//
// Flow:
//   1. Verify the caller's Supabase JWT (Authorization: Bearer <token>).
//   2. GET /v1/checkout/sessions/:id  -> subscription id, payment_status,
//      customer_details.email.
//   3. GET /v1/subscriptions/:id      -> status, trial_end, current_period_end.
//   4. Grant on status "active" OR "trialing" (trial users must NOT be
//      locked out on day one). Require payment_status "paid".
//   5. Link the payment to the signed-in user by customer_details.email
//      matching the JWT user's email.
//
// TODO (client_reference_id): dashboard Payment Links do NOT expose a
// verified way to attach the signed-in user's id to the session before
// checkout (whether client_reference_id can be set on a dashboard-created
// Payment Link is UNVERIFIED — do not assume it works). Email matching is
// therefore the linkage used here; it is WEAKER than an id-based link: a
// customer who pays with a different email than their FixRankings account
// will NOT be linked (they get verification_failed and must contact
// support / re-verify), and anyone who can pay with the account email gets
// linked to that account. If Stripe confirms client_reference_id support
// for dashboard Payment Links, switch the linkage to it and keep email
// only as a fallback.
//
// Env: STRIPE_SECRET_KEY, SUPABASE_URL, SUPABASE_ANON_KEY,
// SUPABASE_SERVICE_ROLE_KEY. No secret values in this file.

import {
  ERR,
  getAdminClient,
  getAuthedUser,
  jsonResponse,
  logSafe,
  normalizeStripeStatus,
  publicSubscription,
  requiredEnv,
  safeErrorTag,
  unixToIso,
  upsertSubscription,
  type Plan,
} from "./fixrankings-shared.mts";

const STRIPE_API = "https://api.stripe.com";

type CheckoutSession = {
  id: string;
  mode?: string;
  payment_status?: string;
  subscription?: string | { id?: string } | null;
  customer?: string | { id?: string } | null;
  customer_details?: { email?: string | null } | null;
};

type StripeSubscription = {
  id: string;
  customer: string | null;
  status: string;
  trial_end: number | null;
  current_period_end: number | null;
  items?: { data?: Array<{ price?: { unit_amount?: number | null; recurring?: { interval?: string } | null } | null }> };
};

async function stripeGet<T>(path: string, secretKey: string): Promise<T> {
  const res = await fetch(`${STRIPE_API}${path}`, {
    method: "GET",
    headers: {
      Authorization: `Basic ${Buffer.from(`${secretKey}:`).toString("base64")}`,
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`stripe_api_failed:${res.status}`);
  return (await res.json()) as T;
}

/** See fixrankings-stripe-webhook.mts: interval first, unit_amount fallback. */
function planFromStripeSubscription(sub: StripeSubscription): Plan | null {
  const price = sub.items?.data?.[0]?.price;
  if (price?.recurring?.interval === "month") return "monthly";
  if (price?.recurring?.interval === "year") return "yearly";
  if (price?.unit_amount === 2499) return "monthly";
  if (price?.unit_amount === 24999) return "yearly";
  return null;
}

export default async (req: Request): Promise<Response> => {
  if (req.method !== "POST") return ERR.methodNotAllowed();

  let secret: string;
  try {
    secret = requiredEnv("STRIPE_SECRET_KEY");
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
  const sessionId =
    typeof (body as { sessionId?: unknown })?.sessionId === "string"
      ? ((body as { sessionId: string }).sessionId.trim())
      : "";
  if (!sessionId || !sessionId.startsWith("cs_")) return ERR.invalidRequest();

  try {
    const session = await stripeGet<CheckoutSession>(
      `/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
      secret,
    );

    // The session must be a subscription checkout that was actually paid.
    if (session.mode !== "subscription") return ERR.verificationFailed();
    if (session.payment_status !== "paid") return ERR.verificationFailed();

    const subscriptionId =
      typeof session.subscription === "string"
        ? session.subscription
        : (session.subscription?.id ?? null);
    if (!subscriptionId) return ERR.verificationFailed();

    const sub = await stripeGet<StripeSubscription>(
      `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`,
      secret,
    );

    // Grant on active OR trialing — never on active alone.
    if (sub.status !== "active" && sub.status !== "trialing") {
      return ERR.verificationFailed();
    }

    // Linkage (weaker — see the TODO at the top of this file): the email
    // Stripe collected must match the signed-in user's email.
    const payerEmail = session.customer_details?.email ?? null;
    if (
      !payerEmail ||
      !user.email ||
      payerEmail.toLowerCase() !== user.email.toLowerCase()
    ) {
      logSafe("verify_stripe_email_mismatch", `session=${session.id}`);
      return ERR.verificationFailed();
    }

    const plan = planFromStripeSubscription(sub);
    const admin = getAdminClient();
    const row = await upsertSubscription(admin, {
      owner_id: user.id,
      plan: plan ?? undefined,
      status: normalizeStripeStatus(sub.status),
      trial_ends_at: unixToIso(sub.trial_end),
      current_period_end: unixToIso(sub.current_period_end),
      stripe_customer_id:
        typeof sub.customer === "string" ? sub.customer : null,
      stripe_subscription_id: sub.id,
    });

    return jsonResponse(200, publicSubscription(row));
  } catch (error) {
    logSafe("verify_stripe_error", safeErrorTag(error));
    return ERR.unavailable();
  }
};
