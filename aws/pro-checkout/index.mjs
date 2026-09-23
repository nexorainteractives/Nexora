/**
 * Nexora Pro checkout Lambda.
 *
 * Routes (mount behind an HTTP API v2 Gateway):
 *   POST /pro/checkout — auth-required. Creates (or reuses) a Stripe
 *     Customer + Subscription in `default_incomplete` state and returns
 *     { clientSecret, subscriptionId } for a PaymentIntent. The client
 *     mounts its own Stripe Payment Element (custom-styled, supports card
 *     + Cash App Pay) instead of Stripe's hosted/embedded Checkout page.
 *   POST /pro/portal — auth-required. Creates a Stripe Billing Portal
 *     session so a Pro subscriber can update payment method or cancel.
 *   POST /pro/webhook — public (Stripe signs it). Verifies the Stripe
 *     signature against STRIPE_WEBHOOK_SECRET and updates NexoraUsers on
 *     customer.subscription.updated / customer.subscription.deleted (the
 *     subscription flips from `incomplete` to `active` once the client
 *     confirms the PaymentIntent, which fires subscription.updated).
 *
 * SECURITY REQUIREMENTS:
 *   1. STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_ID are set
 *      as Lambda environment variables. Never commit them, never log them.
 *   2. Session token must be verified against NexoraUsers[username].
 *      sessionToken. Rejected sessions get 401 before touching Stripe.
 *   3. Webhook signature verification uses the RAW request body. If API
 *      Gateway base64-encoded the body we decode first — otherwise
 *      Stripe's signature check will silently fail on binary bodies.
 *   4. ALLOWED_ORIGINS is enforced on the two POST endpoints (not on the
 *      webhook — Stripe won't send an Origin header).
 *   5. metadata.nexoraUsername is the only trust anchor between the
 *      Stripe subscription and the Nexora account. Do NOT trust the
 *      email or customer_id alone.
 *
 * REQUIRED ENV VARS:
 *   STRIPE_SECRET_KEY       — sk_test_… (test) or sk_live_… (live). NEVER pk_.
 *   STRIPE_WEBHOOK_SECRET   — whsec_… from Stripe dashboard → Webhooks.
 *   STRIPE_PRICE_ID         — price_… (recurring, $8.99/mo). Create via Dashboard.
 *   USERS_TABLE             — NexoraUsers
 *   ALLOWED_ORIGINS         — https://thenexoraproject.xyz  (comma-separated OK)
 *   PRO_MONTHLY_EXTEND_MS   — optional. Default: 32 * 86400 * 1000 (32 days).
 */

import Stripe from 'stripe';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const USERS_TABLE = process.env.USERS_TABLE || 'NexoraUsers';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'https://thenexoraproject.xyz')
  .split(',').map(s => s.trim()).filter(Boolean);
const PRICE_ID = process.env.STRIPE_PRICE_ID || '';
const EXTEND_MS = Number(process.env.PRO_MONTHLY_EXTEND_MS) || 32 * 86400 * 1000;

// Instantiate lazily so a missing secret at cold-start doesn't kill non-Stripe routes.
let _stripe = null;
function stripe() {
  if (_stripe) return _stripe;
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw httpError(500, 'STRIPE_SECRET_KEY is not configured on the Lambda.');
  if (!key.startsWith('sk_')) throw httpError(500, 'STRIPE_SECRET_KEY must be a secret key (sk_...). Never use a publishable key here.');
  _stripe = new Stripe(key, { apiVersion: '2024-06-20' });
  return _stripe;
}

function httpError(status, message) { return Object.assign(new Error(message), { status }); }

// True when Stripe rejects a request because a stored customer id no longer
// exists on the Stripe account (deleted customer, or a test/live-mode or
// account mismatch). Lets callers clear the stale id and recover instead of
// failing every checkout/portal attempt forever.
function isStaleCustomerError(err) {
  return !!err && err.code === 'resource_missing' && err.param === 'customer';
}

function readHeader(event, name) {
  const h = event.headers || {};
  return h[name] || h[name.toLowerCase()] || h[name.toUpperCase()] || '';
}
function extractToken(event) {
  const raw = readHeader(event, 'Authorization');
  if (!raw) return '';
  const m = String(raw).match(/^Bearer\s+(\S+)$/i);
  return m ? m[1] : String(raw).trim();
}
function pickOrigin(reqOrigin) {
  if (ALLOWED_ORIGINS.includes('*')) return reqOrigin || '*';
  if (reqOrigin && ALLOWED_ORIGINS.includes(reqOrigin)) return reqOrigin;
  if (reqOrigin && isLocalhostOrigin(reqOrigin)) return reqOrigin;
  return ALLOWED_ORIGINS[0];
}
function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': pickOrigin(origin),
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Nexora-Username, Stripe-Signature',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin',
  };
}
function originAllowed(origin) {
  if (ALLOWED_ORIGINS.includes('*')) return true;
  if (!origin) return false;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  return isLocalhostOrigin(origin);
}
// Localhost is always allowed for dev without touching env vars. Safe because
// CORS enforces origin match on the browser side — a malicious page can't
// spoof its Origin to localhost and then read the response.
function isLocalhostOrigin(origin) {
  try {
    const u = new URL(origin);
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1';
  } catch { return false; }
}
function respond(statusCode, body, origin) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  };
}

/** Verify session token against NexoraUsers. Returns { username, record }. */
async function authorizeUser(event) {
  const username = String(readHeader(event, 'X-Nexora-Username') || '').trim().toLowerCase();
  const token = extractToken(event);
  if (!username || !token) throw httpError(401, 'Missing credentials');
  const user = await ddb.send(new GetCommand({ TableName: USERS_TABLE, Key: { username } }));
  const record = user.Item;
  if (!record) throw httpError(401, 'User not found');
  if (record.sessionToken !== token) throw httpError(401, 'Invalid session');
  if (record.tokenExpiresAt && Number(record.tokenExpiresAt) < Date.now()) {
    throw httpError(401, 'Session expired');
  }
  return { username, record };
}

/**
 * Resolve a Stripe customer id for this account, creating one if needed and
 * self-healing a stale/deleted id (e.g. from a test-data reset) instead of
 * failing every checkout attempt forever.
 */
async function ensureCustomer(username, record) {
  if (record.stripeCustomerId) {
    try {
      const existing = await stripe().customers.retrieve(record.stripeCustomerId);
      if (!existing.deleted) return record.stripeCustomerId;
    } catch (err) {
      if (!isStaleCustomerError(err)) throw err;
    }
    console.warn('Stale stripeCustomerId', record.stripeCustomerId, 'for', username, '- clearing.');
    await patchUser(username, { stripeCustomerId: null });
  }
  const customer = await stripe().customers.create({
    email: record.email || undefined,
    metadata: { nexoraUsername: username, product: 'nexora_pro' },
  });
  await patchUser(username, { stripeCustomerId: customer.id });
  return customer.id;
}

/**
 * POST /pro/checkout — create (or reuse) a subscription in
 * `default_incomplete` state and return its PaymentIntent client_secret.
 * Unlike Checkout Sessions, this isn't scoped by Managed Payments (which
 * only applies to Checkout Sessions / Payment Links) so no product tax_code
 * is required. The client mounts a Stripe Payment Element against the
 * returned clientSecret inside Nexora's own modal, fully custom-styled,
 * instead of Stripe's hosted/embedded Checkout UI.
 */
async function createCheckout(event, origin) {
  if (!PRICE_ID) throw httpError(500, 'STRIPE_PRICE_ID is not configured on the Lambda.');
  const { username, record } = await authorizeUser(event);

  // Already Pro? Return a friendly error instead of double-charging.
  const proExpiresAt = Number(record.proExpiresAt || 0);
  if (record.isPro === true && (!proExpiresAt || proExpiresAt > Date.now())) {
    throw httpError(409, 'Nexora Pro is already active on this account.');
  }

  const customerId = await ensureCustomer(username, record);

  // Reuse a still-open subscription from a previous abandoned attempt
  // instead of creating a new one every time the checkout modal reopens.
  if (record.stripeSubscriptionId) {
    try {
      const existing = await stripe().subscriptions.retrieve(record.stripeSubscriptionId, {
        expand: ['latest_invoice.payment_intent'],
      });
      const pi = existing.latest_invoice && existing.latest_invoice.payment_intent;
      if (existing.status === 'incomplete' && pi && pi.status !== 'succeeded' && pi.client_secret) {
        return respond(200, { clientSecret: pi.client_secret, subscriptionId: existing.id }, origin);
      }
    } catch {
      // Deleted/invalid subscription id — fall through and create a new one.
    }
  }

  const subscription = await stripe().subscriptions.create({
    customer: customerId,
    items: [{ price: PRICE_ID }],
    payment_behavior: 'default_incomplete',
    payment_settings: {
      payment_method_types: ['card', 'cashapp'],
      save_default_payment_method: 'on_subscription',
    },
    expand: ['latest_invoice.payment_intent'],
    // Explicitly tie this subscription to the Nexora account. metadata is
    // the only field we trust in the webhook — email is not authoritative.
    metadata: { nexoraUsername: username, product: 'nexora_pro' },
  });

  const paymentIntent = subscription.latest_invoice && subscription.latest_invoice.payment_intent;
  if (!paymentIntent || !paymentIntent.client_secret) {
    throw httpError(502, 'Stripe did not return a client_secret for the subscription invoice.');
  }

  await patchUser(username, { stripeCustomerId: customerId, stripeSubscriptionId: subscription.id });

  return respond(200, { clientSecret: paymentIntent.client_secret, subscriptionId: subscription.id }, origin);
}

/** POST /pro/portal — create Billing Portal session for cancels / payment updates. */
async function createPortal(event, origin) {
  const { username, record } = await authorizeUser(event);
  if (!record.stripeCustomerId) throw httpError(404, 'No Stripe customer on file for this account.');

  let body = {};
  try { body = event.body ? JSON.parse(event.body) : {}; } catch { /* ignore */ }
  const returnUrl = typeof body.returnUrl === 'string' && /^https?:\/\//i.test(body.returnUrl)
    ? body.returnUrl
    : (ALLOWED_ORIGINS[0] || 'https://thenexoraproject.xyz');

  try {
    const portal = await stripe().billingPortal.sessions.create({
      customer: record.stripeCustomerId,
      return_url: returnUrl,
    });
    return respond(200, { url: portal.url }, origin);
  } catch (err) {
    if (!isStaleCustomerError(err)) throw err;
    // No new customer to fall back to here (portal needs a real one) —
    // clear the stale id so the account stops referencing a dead customer
    // and tell the user to subscribe again to create a fresh one.
    console.warn('Stale stripeCustomerId', record.stripeCustomerId, 'for', username, '- clearing.');
    await patchUser(username, { stripeCustomerId: null });
    throw httpError(404, 'Your billing account reference is out of date. Please subscribe to Nexora Pro again to create a new one.');
  }
}

// ── Webhook ──────────────────────────────────────────────────────────────

/** Update NexoraUsers[username] with the given attributes. Only writes listed keys. */
async function patchUser(username, attrs) {
  const sets = [];
  const names = {};
  const values = {};
  Object.keys(attrs).forEach((k, i) => {
    const nk = '#k' + i;
    const vk = ':v' + i;
    names[nk] = k;
    values[vk] = attrs[k];
    sets.push(`${nk} = ${vk}`);
  });
  if (!sets.length) return;
  await ddb.send(new UpdateCommand({
    TableName: USERS_TABLE,
    Key: { username },
    UpdateExpression: 'SET ' + sets.join(', '),
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  }));
}

/** Look up the Nexora username on a Stripe object via metadata. */
function nexoraUsernameFrom(obj) {
  const m = (obj && obj.metadata) || {};
  return String(m.nexoraUsername || '').trim().toLowerCase();
}

async function handleWebhook(event) {
  const sig = readHeader(event, 'Stripe-Signature');
  const whsec = process.env.STRIPE_WEBHOOK_SECRET;
  if (!whsec) return { statusCode: 500, body: 'STRIPE_WEBHOOK_SECRET is not configured.' };
  if (!sig) return { statusCode: 400, body: 'Missing Stripe-Signature header.' };

  // Signature verification requires the RAW body. API Gateway may deliver
  // it base64-encoded; decode as needed.
  let rawBody = event.body || '';
  if (event.isBase64Encoded) {
    rawBody = Buffer.from(rawBody, 'base64').toString('utf8');
  }

  let evt;
  try {
    evt = stripe().webhooks.constructEvent(rawBody, sig, whsec);
  } catch (err) {
    console.warn('Stripe webhook signature verification failed:', err.message);
    return { statusCode: 400, body: 'Invalid signature.' };
  }

  try {
    switch (evt.type) {
      case 'customer.subscription.updated': {
        const sub = evt.data.object;
        const username = nexoraUsernameFrom(sub);
        if (!username) break;
        // "active" and "trialing" grant Pro; anything else revokes.
        const active = ['active', 'trialing'].includes(sub.status);
        // current_period_end (unix seconds) moved off the top-level
        // Subscription object for newer Stripe billing accounts — it now
        // only lives per subscription item. Check both, and if neither is
        // present, fall back to a full billing cycle from now rather than
        // Date.now() (which would revoke Pro the instant this event lands,
        // exactly the bug that caused Pro to disappear right after purchase).
        const periodEndSec = sub.current_period_end
          || sub.items?.data?.[0]?.current_period_end
          || null;
        const exp = !active
          ? Date.now()
          : periodEndSec
            ? periodEndSec * 1000 + (2 * 86400 * 1000) // 2-day grace
            : Date.now() + EXTEND_MS;
        await patchUser(username, {
          isPro: !!active,
          proExpiresAt: exp,
          stripeSubscriptionStatus: sub.status,
        });
        break;
      }
      case 'customer.subscription.deleted': {
        const sub = evt.data.object;
        const username = nexoraUsernameFrom(sub);
        if (!username) break;
        await patchUser(username, {
          isPro: false,
          proExpiresAt: Date.now(),
          stripeSubscriptionStatus: 'canceled',
        });
        break;
      }
      default:
        // Ignore other event types silently.
        break;
    }
  } catch (err) {
    console.error('Webhook handler error for', evt.type, ':', err);
    // Return 500 so Stripe retries. Never return 200 on internal failure.
    return { statusCode: 500, body: 'Internal error handling webhook.' };
  }

  return { statusCode: 200, body: 'ok' };
}

// ── Dispatcher ───────────────────────────────────────────────────────────

export async function handler(event) {
  const origin = readHeader(event, 'Origin') || readHeader(event, 'origin');
  const method = event.requestContext?.http?.method || event.httpMethod || 'GET';
  const path = (event.rawPath || event.path || '/').replace(/\/+$/, '') || '/';

  if (method === 'OPTIONS') {
    if (path === '/pro/webhook') return { statusCode: 200, body: '' };
    if (!originAllowed(origin)) {
      return { statusCode: 403, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'Origin not allowed' }) };
    }
    return respond(200, {}, origin);
  }

  if (method === 'POST' && path === '/pro/webhook') {
    return handleWebhook(event);
  }

  if (!originAllowed(origin)) return respond(403, { error: 'Origin not allowed' }, origin);

  try {
    if (method === 'POST' && path === '/pro/checkout') return await createCheckout(event, origin);
    if (method === 'POST' && path === '/pro/portal')   return await createPortal(event, origin);
    return respond(404, { error: 'Not found' }, origin);
  } catch (err) {
    if (err && typeof err.status === 'number') {
      return respond(err.status, { error: err.message }, origin);
    }
    // Stripe SDK errors use `.statusCode`, not `.status` — without this
    // branch every real Stripe error (bad price ID, unknown param, card
    // error, etc.) fell through to a generic 500 "Internal error" with the
    // real reason only visible in CloudWatch, which is why checkout looked
    // permanently broken with no actionable message.
    if (err && typeof err.statusCode === 'number') {
      console.error('pro-checkout Stripe error:', err.type, err.code, err.message);
      const status = err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 502;
      return respond(status, { error: err.message || 'Payment provider error.' }, origin);
    }
    console.error('pro-checkout error:', err && err.stack ? err.stack : err);
    return respond(500, { error: 'Internal error' }, origin);
  }
}
