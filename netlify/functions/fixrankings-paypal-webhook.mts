// PayPal webhook — POST /.netlify/functions/fixrankings-paypal-webhook
//
// No auth header: the signature is verified by asking PayPal itself
// (POST /v1/notifications/verify-webhook-signature with OAuth2 client
// credentials). A redirect or a client-side claim is NEVER proof of payment.
//
// Events handled:
//   BILLING.SUBSCRIPTION.ACTIVATED   -> status active
//   BILLING.SUBSCRIPTION.CANCELLED   -> status canceled
//   BILLING.SUBSCRIPTION.SUSPENDED   -> status past_due (access locked)
//   PAYMENT.SALE.COMPLETED           -> confirm status active (payment landed)
//   BILLING.SUBSCRIPTION.PAYMENT.FAILED -> status past_due
// Everything else: 200, ignored.
//
// Owner resolution: the event's resource carries billing_agreement_id (the
// PayPal subscription id, I-...). An existing subscriptions row for that id
// already knows its owner. If no row exists, the subscriber's email is
// resolved to an Auth user id. If neither resolves, the event is logged as
// unresolved_owner and answered 200 (so PayPal stops retrying) — the
// success-URL verify step is the primary linkage, so this should be rare,
// and an unmatched payment needs a human look, not silent loss.
//
// Idempotency: PayPal redelivers on non-2xx (up to 25 times over 3 days).
// These handlers are upserts keyed on paypal_subscription_id, so a
// redelivery re-applies the same state instead of duplicating anything.
//
// Env: PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET, PAYPAL_WEBHOOK_ID,
// SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY. No secret values in this file.
//
// PayPal API: live https://api-m.paypal.com (NOT sandbox).

import {
  ERR,
  getAdminClient,
  getSubscriptionByPaypalSubscriptionId,
  getUserIdByEmail,
  jsonResponse,
  logSafe,
  requiredEnv,
  safeErrorTag,
  upsertSubscription,
  type Plan,
} from "./fixrankings-shared.mts";

const PAYPAL_API = "https://api-m.paypal.com";

export const PAYPAL_PLAN_IDS: Record<Plan, string> = {
  monthly: "P-9DL20212WP1405024NMC7YTY",
  yearly: "P-07R380916X7918513NMC7ZAY",
};

const PLAN_ID_TO_PLAN: Record<string, Plan> = {
  [PAYPAL_PLAN_IDS.monthly]: "monthly",
  [PAYPAL_PLAN_IDS.yearly]: "yearly",
};

// ---------------------------------------------------------------------------
// PayPal OAuth2 (client credentials) + signature verification
// ---------------------------------------------------------------------------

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

async function verifyPaypalSignature(
  req: Request,
  event: unknown,
  accessToken: string,
  webhookId: string,
): Promise<boolean> {
  const res = await fetch(`${PAYPAL_API}/v1/notifications/verify-webhook-signature`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      auth_algo: req.headers.get("paypal-auth-algo") ?? "",
      cert_url: req.headers.get("paypal-cert-url") ?? "",
      transmission_id: req.headers.get("paypal-transmission-id") ?? "",
      transmission_sig: req.headers.get("paypal-transmission-sig") ?? "",
      transmission_time: req.headers.get("paypal-transmission-time") ?? "",
      webhook_id: webhookId,
      webhook_event: event,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return false;
  const data = (await res.json()) as { verification_status?: string };
  return data.verification_status === "SUCCESS";
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

type PaypalWebhookEvent = {
  id?: string;
  event_type?: string;
  resource?: {
    id?: string;
    billing_agreement_id?: string;
    plan_id?: string;
    subscriber?: { email_address?: string | null } | null;
    payer?: { email_address?: string | null } | null;
    status?: string;
    start_time?: string;
  };
};

export default async (req: Request): Promise<Response> => {
  if (req.method !== "POST") return ERR.methodNotAllowed();

  let clientId: string;
  let clientSecret: string;
  let webhookId: string;
  try {
    clientId = requiredEnv("PAYPAL_CLIENT_ID");
    clientSecret = requiredEnv("PAYPAL_CLIENT_SECRET");
    webhookId = requiredEnv("PAYPAL_WEBHOOK_ID");
  } catch {
    return ERR.unavailable();
  }

  const rawBody = await req.text();
  let event: PaypalWebhookEvent;
  try {
    event = JSON.parse(rawBody) as PaypalWebhookEvent;
  } catch {
    return ERR.invalidRequest();
  }
  if (!event.event_type || !event.resource) return ERR.invalidRequest();

  let admin: ReturnType<typeof getAdminClient>;
  try {
    admin = getAdminClient();
  } catch {
    return ERR.unavailable();
  }

  // Verify the signature with PayPal before trusting anything in the body.
  try {
    const accessToken = await getPaypalAccessToken(clientId, clientSecret);
    const valid = await verifyPaypalSignature(
      req,
      event,
      accessToken,
      webhookId,
    );
    if (!valid) {
      logSafe("paypal_webhook_bad_signature", `event=${event.id ?? "unknown"}`);
      return ERR.verificationFailed();
    }
  } catch (error) {
    logSafe("paypal_webhook_verify_error", safeErrorTag(error));
    return ERR.unavailable();
  }

  const resource = event.resource;
  // The PayPal subscription id: on BILLING.SUBSCRIPTION.* it is resource.id;
  // on PAYMENT.SALE.COMPLETED it is resource.billing_agreement_id.
  const paypalSubscriptionId =
    resource.billing_agreement_id ?? resource.id ?? null;
  if (!paypalSubscriptionId || !paypalSubscriptionId.startsWith("I-")) {
    // Not a subscription event we can attach to a row; acknowledge anyway.
    return jsonResponse(200, { received: true });
  }

  try {
    const existing = await getSubscriptionByPaypalSubscriptionId(
      admin,
      paypalSubscriptionId,
    );
    let ownerId = existing?.owner_id ?? null;
    if (!ownerId) {
      const email =
        resource.subscriber?.email_address ?? resource.payer?.email_address ?? null;
      if (email) ownerId = await getUserIdByEmail(admin, email);
    }
    if (!ownerId) {
      logSafe("paypal_webhook_unresolved_owner", `subscription=${paypalSubscriptionId}`);
      return jsonResponse(200, { received: true, unresolved_owner: true });
    }

    // DB plan 'none' means "no plan yet" — normalize it to null so the
    // patch never tries to write it (upsert skips a null plan).
    const existingPlan: Plan | null =
      existing?.plan && existing.plan !== "none" ? existing.plan : null;
    const plan = resource.plan_id
      ? (PLAN_ID_TO_PLAN[resource.plan_id] ?? existingPlan)
      : existingPlan;
    if (resource.plan_id && !PLAN_ID_TO_PLAN[resource.plan_id]) {
      // A plan id we do not recognise: do not invent a plan mapping.
      logSafe("paypal_webhook_unknown_plan", `plan=${resource.plan_id}`);
    }

    switch (event.event_type) {
      case "BILLING.SUBSCRIPTION.ACTIVATED":
        await upsertSubscription(admin, {
          owner_id: ownerId,
          plan,
          status: "active",
          paypal_subscription_id: paypalSubscriptionId,
        });
        break;

      case "BILLING.SUBSCRIPTION.CANCELLED":
        await upsertSubscription(admin, {
          owner_id: ownerId,
          plan,
          status: "canceled",
          paypal_subscription_id: paypalSubscriptionId,
        });
        break;

      case "BILLING.SUBSCRIPTION.SUSPENDED":
      case "BILLING.SUBSCRIPTION.PAYMENT.FAILED":
        // Suspended / failed payment: access locked until PayPal says
        // otherwise. Stored as past_due (our shared status vocabulary).
        await upsertSubscription(admin, {
          owner_id: ownerId,
          plan,
          status: "past_due",
          paypal_subscription_id: paypalSubscriptionId,
        });
        break;

      case "PAYMENT.SALE.COMPLETED": {
        // A payment landed for this subscription: confirm active. Never
        // downgrade here — a completed sale only ever confirms payment.
        await upsertSubscription(admin, {
          owner_id: ownerId,
          plan,
          status: "active",
          paypal_subscription_id: paypalSubscriptionId,
        });
        break;
      }

      default:
        // Unknown / unhandled event type: acknowledged, intentionally ignored.
        break;
    }
  } catch (error) {
    logSafe("paypal_webhook_apply_error", safeErrorTag(error));
    return ERR.unavailable();
  }

  return jsonResponse(200, { received: true });
};
