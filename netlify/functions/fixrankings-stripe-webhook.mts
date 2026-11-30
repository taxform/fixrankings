// Stripe webhook — POST /.netlify/functions/fixrankings-stripe-webhook
//
// Source of truth for subscription state. No auth header: the Stripe
// signature over the RAW body is the authentication (STRIPE_WEBHOOK_SECRET,
// whsec_...). A redirect or a client-side claim is NEVER proof of payment.
//
// Events handled:
//   checkout.session.completed     -> fetch the subscription, upsert row
//   invoice.paid                   -> fetch the subscription, upsert row
//   customer.subscription.updated  -> use event.data.object directly
//   customer.subscription.deleted  -> status canceled
// Everything else: 200, ignored.
//
// Idempotency: stripe_events.event_id (PK). A redelivered event returns 200
// without re-applying. Return 200 fast; PayPal/Stripe retry non-2xx.
//
// Env: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, SUPABASE_URL,
// SUPABASE_SERVICE_ROLE_KEY. No secret values in this file.
//
// Stripe API used: plain fetch + node:crypto, no Stripe SDK (keeps the
// functions dependency-free apart from @supabase/supabase-js).

import { createHmac, timingSafeEqual } from "node:crypto";
import {
  ERR,
  claimStripeEvent,
  getAdminClient,
  getSubscriptionByStripeSubscriptionId,
  getUserIdByEmail,
  jsonResponse,
  logSafe,
  normalizeStripeStatus,
  requiredEnv,
  safeErrorTag,
  unixToIso,
  upsertSubscription,
  type Plan,
} from "./fixrankings-shared.mts";

const STRIPE_API = "https://api.stripe.com";
const SIGNATURE_TOLERANCE_SECONDS = 300; // Stripe's documented 5-minute tolerance.

// ---------------------------------------------------------------------------
// Signature verification (Stripe docs: HMAC-SHA256 over "t.payload")
// ---------------------------------------------------------------------------

function verifyStripeSignature(
  rawBody: string,
  signatureHeader: string,
  secret: string,
): boolean {
  // Header form: t=<unix timestamp>,v1=<hex hmac>[,v0=<legacy hex hmac>]
  const parts = new Map<string, string>();
  for (const segment of signatureHeader.split(",")) {
    const eq = segment.indexOf("=");
    if (eq > 0) parts.set(segment.slice(0, eq).trim(), segment.slice(eq + 1).trim());
  }
  const timestamp = parts.get("t");
  const v1 = parts.get("v1");
  if (!timestamp || !v1) return false;

  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - ts) > SIGNATURE_TOLERANCE_SECONDS) {
    return false; // Replay protection.
  }

  const signedPayload = `${timestamp}.${rawBody}`;
  const expected = createHmac("sha256", secret).update(signedPayload, "utf8").digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(v1, "utf8");
  if (expectedBuf.length !== actualBuf.length) return false;
  return timingSafeEqual(expectedBuf, actualBuf);
}

// ---------------------------------------------------------------------------
// Stripe API (server-side, secret key)
// ---------------------------------------------------------------------------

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
  if (!res.ok) {
    // Do NOT include the provider body in the error: it can contain ids.
    throw new Error(`stripe_api_failed:${res.status}`);
  }
  return (await res.json()) as T;
}

/**
 * Map a Stripe subscription to our monthly/yearly plan. Primary signal is
 * the Price's recurring interval (month/year); unit_amount (2499 / 24999
 * cents) is the fallback. Returns null when neither matches — the caller
 * must NOT guess a plan.
 *
 * OPEN QUESTION (see PAYMENTS.md): confirm the live Stripe Price IDs for the
 * $24.99/mo and $249.99/yr Payment Links and map by price id instead; the
 * amount/interval mapping works today but would silently mis-map if the
 * prices ever change.
 */
function planFromStripeSubscription(sub: StripeSubscription): Plan | null {
  const price = sub.items?.data?.[0]?.price;
  if (price?.recurring?.interval === "month") return "monthly";
  if (price?.recurring?.interval === "year") return "yearly";
  if (price?.unit_amount === 2499) return "monthly";
  if (price?.unit_amount === 24999) return "yearly";
  return null;
}

// ---------------------------------------------------------------------------
// Owner resolution
// ---------------------------------------------------------------------------

async function resolveOwnerId(
  admin: ReturnType<typeof getAdminClient>,
  sub: StripeSubscription,
  customerEmail: string | null,
): Promise<string | null> {
  // 1. An existing row for this subscription already knows its owner.
  const existing = await getSubscriptionByStripeSubscriptionId(admin, sub.id);
  if (existing) return existing.owner_id;
  // 2. Fall back to the payer's email -> Auth user.
  if (customerEmail) return getUserIdByEmail(admin, customerEmail);
  return null;
}

async function applySubscription(
  admin: ReturnType<typeof getAdminClient>,
  sub: StripeSubscription,
  customerEmail: string | null,
): Promise<void> {
  const ownerId = await resolveOwnerId(admin, sub, customerEmail);
  if (!ownerId) {
    // No FixRankings account matches this payment yet (e.g. the customer
    // paid before creating/signing in to an account, or paid with a
    // different email). Return 200 so Stripe stops retrying, but log it:
    // the success-URL verify step is what links a payment to a user, and
    // an unmatched payment needs a human look, not silent loss.
    logSafe("stripe_webhook_unresolved_owner", `subscription=${sub.id}`);
    return;
  }
  const plan = planFromStripeSubscription(sub);
  if (!plan) {
    logSafe("stripe_webhook_unknown_plan", `subscription=${sub.id}`);
  }
  await upsertSubscription(admin, {
    owner_id: ownerId,
    plan: plan ?? undefined,
    status: normalizeStripeStatus(sub.status),
    trial_ends_at: unixToIso(sub.trial_end),
    current_period_end: unixToIso(sub.current_period_end),
    stripe_customer_id: typeof sub.customer === "string" ? sub.customer : null,
    stripe_subscription_id: sub.id,
  });
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export default async (req: Request): Promise<Response> => {
  if (req.method !== "POST") return ERR.methodNotAllowed();

  let secret: string;
  let webhookSecret: string;
  try {
    secret = requiredEnv("STRIPE_SECRET_KEY");
    webhookSecret = requiredEnv("STRIPE_WEBHOOK_SECRET");
  } catch {
    return ERR.unavailable();
  }

  // RAW body — parsing to JSON first would break signature verification.
  const rawBody = await req.text();
  const signature = req.headers.get("stripe-signature") ?? "";
  if (!verifyStripeSignature(rawBody, signature, webhookSecret)) {
    logSafe("stripe_webhook_bad_signature");
    return ERR.verificationFailed();
  }

  let event: { id?: string; type?: string; data?: { object?: Record<string, unknown> } };
  try {
    event = JSON.parse(rawBody) as typeof event;
  } catch {
    return ERR.invalidRequest();
  }
  if (!event.id || !event.type) return ERR.invalidRequest();

  let admin: ReturnType<typeof getAdminClient>;
  try {
    admin = getAdminClient();
  } catch {
    return ERR.unavailable();
  }

  // Idempotency first: a redelivery returns 200 without re-applying.
  let firstSeen: boolean;
  try {
    firstSeen = await claimStripeEvent(admin, event.id, event.type, event);
  } catch (error) {
    logSafe("stripe_event_record_error", safeErrorTag(error));
    return ERR.unavailable();
  }
  if (!firstSeen) return jsonResponse(200, { received: true, duplicate: true });

  try {
    const object = event.data?.object ?? {};

    switch (event.type) {
      case "checkout.session.completed": {
        // Payment Links: the session carries the subscription id; fetch the
        // full subscription server-side (never trust client-supplied state).
        const subscriptionId =
          typeof object.subscription === "string" ? object.subscription : null;
        if (!subscriptionId) {
          logSafe("stripe_checkout_no_subscription", `event=${event.id}`);
          break;
        }
        const sub = await stripeGet<StripeSubscription>(
          `/v1/subscriptions/${subscriptionId}`,
          secret,
        );
        const email =
          (object.customer_details as { email?: unknown } | undefined)?.email;
        await applySubscription(
          admin,
          sub,
          typeof email === "string" ? email : null,
        );
        break;
      }

      case "invoice.paid": {
        const subscriptionId =
          typeof object.subscription === "string" ? object.subscription : null;
        if (!subscriptionId) break; // One-off invoice, not our subscription.
        const sub = await stripeGet<StripeSubscription>(
          `/v1/subscriptions/${subscriptionId}`,
          secret,
        );
        await applySubscription(admin, sub, null);
        break;
      }

      case "customer.subscription.updated": {
        const sub = object as unknown as StripeSubscription;
        if (!sub.id || !sub.status) break;
        await applySubscription(admin, sub, null);
        break;
      }

      case "customer.subscription.deleted": {
        const sub = object as unknown as StripeSubscription;
        if (!sub.id) break;
        // Deleted = canceled at period end (or immediately). Keep the row,
        // flip status; the trial check in isAccessActive() handles the rest.
        const existing = await getSubscriptionByStripeSubscriptionId(admin, sub.id);
        const ownerId = existing?.owner_id ?? null;
        if (!ownerId) {
          logSafe("stripe_webhook_unresolved_owner", `subscription=${sub.id}`);
          break;
        }
        await upsertSubscription(admin, {
          owner_id: ownerId,
          status: "canceled",
          trial_ends_at: unixToIso(sub.trial_end),
          current_period_end: unixToIso(sub.current_period_end),
          stripe_subscription_id: sub.id,
        });
        break;
      }

      default:
        // Unknown / unhandled event type: acknowledged, intentionally ignored.
        break;
    }
  } catch (error) {
    // The event id is already claimed, so a Stripe retry would be treated
    // as a duplicate and skipped. That is the safer failure mode than
    // re-applying a half-processed event — but it means a transient Stripe
    // API failure here needs the verify endpoint (success URL) or a manual
    // re-sync to heal. Log it loudly.
    logSafe("stripe_webhook_apply_error", safeErrorTag(error));
    return ERR.unavailable();
  }

  return jsonResponse(200, { received: true });
};
