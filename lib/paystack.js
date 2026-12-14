'use strict';
/**
 * Paystack client (zero dependencies, global fetch).
 *
 * Dashboard alignment (Paystack > Developers > API configuration):
 * the merchant copies the Live public key + Live secret key FROM
 * Paystack into the panel admin, and pastes the panel's two URLs INTO
 * Paystack: "Live callback URL" (customer return, verify-on-return)
 * and "Live webhook URL" (server-to-server charge.success events).
 *
 * Deposits: POST /transaction/initialize with the secret key returns
 * an authorization_url the customer is redirected to. Crediting is
 * driven by the signed webhook and/or verify-on-return
 * (GET /transaction/verify/:reference) — never by the browser alone.
 *
 * Webhook signatures: HMAC-SHA512 of the RAW request body. When the
 * admin configured the optional whsec_ signing secret (Developers >
 * Webhooks, where shown) it is the HMAC key; otherwise the classic
 * check keys the HMAC with the secret key (X-Paystack-Signature).
 *
 * PAYSTACK_API_BASE overrides the API origin (used by tests with a
 * local stub; production default is https://api.paystack.co).
 */
const crypto = require('crypto');

const API_BASE = (process.env.PAYSTACK_API_BASE || 'https://api.paystack.co').replace(/\/+$/, '');

// Currencies Paystack can charge in (minor unit = 1/100 for all of them).
const SUPPORTED_CURRENCIES = ['NGN', 'GHS', 'ZAR', 'KES', 'USD', 'XOF', 'EGP', 'RWF'];

// Paystack transaction minimums in minor units (official supported-
// currencies table: NGN 50.00, USD 2.00, GHS 0.10, ZAR 1.00,
// KES 3.00, XOF 1.00). Attempts below these are rejected by Paystack
// with a validation error, so the panel must never offer — or start —
// a checkout under the minimum: cheap services (e.g. KES 0.48 for
// 1,000 views) need an honest "too small for checkout" path instead
// of a button that silently cannot work. EGP/RWF are not in the
// published table; 1.00 is used as a conservative floor for them.
const MINIMUM_MINOR = { NGN: 5000, USD: 200, GHS: 10, ZAR: 100, KES: 300, XOF: 100, EGP: 100, RWF: 100 };
function minimumMinor(currency) {
  return MINIMUM_MINOR[String(currency || '').toUpperCase()] || 100;
}

async function apiCall(secretKey, method, path, payload) {
  // A hanging gateway must never hang checkout forever (chaos round:
  // deposit request never returned). Bound every call at 15s.
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15000);
  let res;
  try {
    res = await fetch(API_BASE + path, {
    method,
    signal: ctrl.signal,
    headers: {
      Authorization: `Bearer ${secretKey}`,
      'Content-Type': 'application/json',
    },
    body: payload ? JSON.stringify(payload) : undefined,
    });
  } catch (e) {
    clearTimeout(t);
    if (e && e.name === 'AbortError') throw new Error('Paystack did not respond in time — please try again');
    throw e;
  }
  let data = null;
  try { data = await res.json(); } catch (_) { /* non-JSON reply */ } finally { clearTimeout(t); }
  if (!res.ok || !data || data.status !== true) {
    const msg = (data && (data.message || data.error)) || `Paystack request failed (${res.status})`;
    throw new Error(msg);
  }
  return data.data;
}

/** Start a transaction; returns { authorization_url, access_code, reference }. */
function initialize(secretKey, { email, amountMinor, currency, reference, callbackUrl, metadata }) {
  return apiCall(secretKey, 'POST', '/transaction/initialize', {
    email,
    amount: amountMinor, // minor units (kobo/cents)
    currency,
    reference,
    callback_url: callbackUrl,
    metadata: metadata || {},
  });
}

/** Fetch a transaction's true state from Paystack. */
function verify(secretKey, reference) {
  return apiCall(secretKey, 'GET', `/transaction/verify/${encodeURIComponent(reference)}`);
}

function hmacSha512Hex(key, rawBody) {
  return crypto.createHmac('sha512', key).update(rawBody).digest('hex');
}

function safeEqualHex(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb);
}

/**
 * Verify a webhook delivery against one saved Paystack config.
 * config: { secret_key, webhook_signing_secret? }
 * headers: lower-cased header map. rawBody: Buffer (exact bytes).
 * Returns true only on an exact HMAC-SHA512 match:
 *  - whsec_ configured -> HMAC keyed with the whsec_ value
 *  - otherwise          -> HMAC keyed with the secret key (legacy)
 * Either signature header name is accepted in both modes.
 */
function verifyWebhookSignature(config, headers, rawBody) {
  if (!config || !config.secret_key) return false;
  const signature = headers['x-paystack-signature'] || headers['paystack-signature'] || '';
  if (!signature) return false;
  const key = config.webhook_signing_secret || config.secret_key;
  return safeEqualHex(hmacSha512Hex(key, rawBody), String(signature).trim().toLowerCase());
}

module.exports = { API_BASE, SUPPORTED_CURRENCIES, MINIMUM_MINOR, minimumMinor, initialize, verify, verifyWebhookSignature, hmacSha512Hex };
