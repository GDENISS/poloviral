'use strict';
/**
 * Flutterwave client (zero dependencies, global fetch).
 *
 * Dashboard alignment (Flutterwave dashboard > Settings > API Keys):
 * the merchant copies the Public Key (FLWPUBK_…), Secret Key
 * (FLWSECK_…) and Encryption Key from there into the panel admin.
 * Hosted (standard) checkout only needs the Secret Key server-side;
 * the Encryption Key is for direct card-charge encryption and is
 * stored for completeness. Flutterwave asks for ONE dashboard URL
 * (Settings > Webhooks > Webhook URL) — the panel's
 * /api/webhooks/flutterwave — plus a Secret Hash the merchant invents
 * and enters in BOTH places; Flutterwave sends it back in the
 * `verif-hash` header on every webhook delivery. The customer return
 * (redirect_url) is sent per payment, so there is no callback field
 * to fill in their dashboard.
 *
 * Deposits / order checkout: POST /v3/payments with the secret key
 * returns data.link, the hosted checkout page the customer is
 * redirected to. Amounts are MAJOR units (e.g. 624.35 KES, 50000
 * UGX) — unlike Paystack's minor units. Settlement is driven by the
 * webhook and/or verify-on-return (GET /v3/transactions/{id}/verify
 * or /v3/transactions/verify_by_reference?tx_ref=…) — never by the
 * browser alone. If no Secret Hash is saved, the webhook body is
 * never trusted: the transaction is re-verified server-side first.
 *
 * FLUTTERWAVE_API_BASE overrides the API origin (used by tests with a
 * local stub; production default is https://api.flutterwave.com/v3).
 */
const crypto = require('crypto');

const API_BASE = (process.env.FLUTTERWAVE_API_BASE || 'https://api.flutterwave.com/v3').replace(/\/+$/, '');

// Currencies Flutterwave can charge in (kept in sync with
// PROCESSOR_CURRENCIES.flutterwave in lib/gateways.js). This is what
// unlocks Uganda: Paystack cannot charge UGX, Flutterwave can.
const SUPPORTED_CURRENCIES = ['NGN', 'GHS', 'KES', 'UGX', 'TZS', 'RWF', 'ZMW', 'ZAR', 'XOF', 'XAF', 'MWK', 'EGP', 'MAD', 'USD', 'GBP', 'EUR'];

// Zero-decimal currencies: Flutterwave/mobile-money rails charge whole
// units only, so the locked checkout amount is rounded to a whole
// major unit BEFORE it is shown/charged (shown = charged stays exact).
const ZERO_DECIMAL_CURRENCIES = ['UGX', 'RWF', 'XOF', 'XAF'];
function isZeroDecimal(currency) {
  return ZERO_DECIMAL_CURRENCIES.includes(String(currency || '').toUpperCase());
}
/** Round an internal minor-unit amount (major*100) to a chargeable one. */
function roundMinor(currency, minor) {
  return isZeroDecimal(currency) ? Math.round(minor / 100) * 100 : minor;
}

// Conservative panel floors in internal minor units (major*100).
// Flutterwave/channel minimums vary by country and payment channel
// (e.g. mobile-money minimums in UGX/TZS are far above card minimums),
// so the panel never offers — or starts — a checkout under these
// floors: a too-small order gets the honest "too small for checkout"
// path instead of a checkout that cannot work (owner rule).
const MINIMUM_MINOR = {
  NGN: 10000, // 100.00
  GHS: 100, // 1.00
  KES: 1000, // 10.00
  UGX: 50000, // 500
  TZS: 100000, // 1,000.00
  RWF: 10000, // 100
  ZMW: 500, // 5.00
  ZAR: 500, // 5.00
  XOF: 10000, // 100
  XAF: 10000, // 100
  MWK: 100000, // 1,000.00
  EGP: 500, // 5.00
  MAD: 500, // 5.00
  USD: 100, GBP: 100, EUR: 100, // 1.00
};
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
    if (e && e.name === 'AbortError') throw new Error('Flutterwave did not respond in time — please try again');
    throw e;
  }
  let data = null;
  try { data = await res.json(); } catch (_) { /* non-JSON reply */ } finally { clearTimeout(t); }
  if (!res.ok || !data || data.status !== 'success') {
    const msg = (data && data.message) || `Flutterwave request failed (${res.status})`;
    throw new Error(msg);
  }
  return data.data;
}

/**
 * Start a standard (hosted) checkout; returns { link }.
 * amountMinor is the panel's internal minor amount (major*100); the
 * API is sent the exact major-unit amount.
 */
function initialize(secretKey, { email, amountMinor, currency, reference, redirectUrl, meta }) {
  return apiCall(secretKey, 'POST', '/payments', {
    tx_ref: reference,
    amount: amountMinor / 100,
    currency,
    redirect_url: redirectUrl,
    customer: { email },
    meta: meta || {},
    customizations: { title: 'PoloViral' },
  });
}

/** Fetch a transaction's true state by Flutterwave transaction id. */
function verifyById(secretKey, transactionId) {
  return apiCall(secretKey, 'GET', `/transactions/${encodeURIComponent(transactionId)}/verify`);
}

/** Fetch a transaction's true state by the panel's tx_ref. */
function verifyByReference(secretKey, reference) {
  return apiCall(secretKey, 'GET', `/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`);
}

/** Internal minor amount for a Flutterwave transaction (major units). */
function txAmountMinor(tx) {
  return Math.round(Number(tx && tx.amount) * 100);
}

/**
 * Check a webhook delivery's verif-hash against the saved Secret Hash.
 * Returns true (match), false (mismatch — reject), or null when no
 * Secret Hash is saved, meaning the caller must verify the transaction
 * server-side before trusting anything in the body.
 */
function verifyWebhookHash(config, headers) {
  const expected = config && String(config.webhook_secret_hash || '').trim();
  if (!expected) return null;
  const got = String((headers && headers['verif-hash']) || '');
  const a = Buffer.from(got, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

module.exports = {
  API_BASE, SUPPORTED_CURRENCIES, ZERO_DECIMAL_CURRENCIES, isZeroDecimal, roundMinor,
  MINIMUM_MINOR, minimumMinor, initialize, verifyById, verifyByReference,
  txAmountMinor, verifyWebhookHash,
};
