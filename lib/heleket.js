'use strict';
/**
 * Heleket crypto hosted-invoice client (global aggregator).
 * Verified against Heleket's official SDK/docs (heleket.hk):
 *  - POST https://api.heleket.hk/v1/payment
 *    { amount: "15.00", currency: "USD", order_id, url_callback,
 *      url_return, url_success, lifetime, payer_email }
 *    -> { state: 0, result: { uuid, url, payment_status, ... } }
 *    The customer picks a coin/network on Heleket's hosted page;
 *    the invoice is denominated in USD so it works from any country.
 *  - POST /v1/payment/info { uuid } or { order_id } -> result with
 *    status/payment_status. Successful: paid, paid_over. Final
 *    failures: wrong_amount, fail, cancel, system_fail, locked,
 *    refund_paid, refund_fail. Others are still processing
 *    (check, confirm_check, process, wrong_amount_waiting,
 *    refund_process).
 *  - Auth headers: merchant: <Merchant ID>, sign:
 *    md5(base64_encode(json_body) + Payment API key), PHP-style JSON
 *    (forward slashes escaped, unicode unescaped).
 *  - Webhooks POST JSON with a `sign` field computed the same way
 *    over the body WITHOUT the sign field, using the Payment API
 *    key. Deliveries may repeat; settlement is idempotent upstream.
 * HELEKET_API_BASE overrides the API host (local stub in tests).
 */
const crypto = require('crypto');

const SUPPORTED_CURRENCIES = ['USD']; // invoice currency; coins convert on Heleket's page
const ZERO_DECIMAL_CURRENCIES = [];
const MINIMUM_MINOR = { USD: 100 };
function minimumMinor() { return 100; } // USD 1.00 floor; coin/network minimums apply on Heleket's page
function canCharge() { return true; } // global: USD invoice, customer pays any enabled coin
function isZeroDecimal() { return false; }
function roundMinor(currency, minor) { return Math.round(minor); }

function apiBase() {
  return (process.env.HELEKET_API_BASE || 'https://api.heleket.hk').replace(/\/+$/, '');
}
function keyProblem(config) {
  const merchant = String((config && config.merchant_id) || '').trim();
  const key = String((config && config.payment_api_key) || '').trim();
  if (!merchant && !key) return null;
  if (merchant && (/\s/.test(merchant) || merchant.length < 8)) {
    return 'That does not look like a complete Heleket Merchant ID. Copy it from your Heleket merchant/project settings.';
  }
  if (key && (/^(sk_|pk_|whsec_|FLW|xnd_)/i.test(key))) {
    return "That looks like another processor's key, not a Heleket Payment API key. Use the Payment API key (not the Payout API key) from your Heleket merchant settings.";
  }
  if (key && (/\s/.test(key) || key.length < 16)) {
    return 'That does not look like a complete Heleket Payment API key. Paste the whole Payment API key (not the Payout API key).';
  }
  return null;
}
function isConfigured(config) {
  return Boolean(config && String(config.merchant_id || '').trim()
    && String(config.payment_api_key || '').trim() && !keyProblem(config));
}

/** PHP json_encode(JSON_UNESCAPED_UNICODE): slashes escaped. */
function phpJson(value) {
  return JSON.stringify(value).replace(/\//g, '\\/');
}
function signBody(bodyText, apiKey) {
  return crypto.createHash('md5')
    .update(Buffer.from(bodyText, 'utf8').toString('base64') + String(apiKey || ''), 'utf8')
    .digest('hex');
}
function signObject(obj, apiKey) { return signBody(phpJson(obj), apiKey); }

/**
 * Verify a webhook payload's `sign` field with the Payment API key.
 * Re-encodes the decoded body (minus sign) PHP-style, exactly as
 * Heleket's SDK verifier does. Constant-time compare.
 */
function verifyWebhookSignature(config, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const given = String(body.sign || '').trim().toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(given)) return false;
  const rest = {};
  for (const [k, v] of Object.entries(body)) if (k !== 'sign') rest[k] = v;
  const expected = signObject(rest, config && config.payment_api_key);
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

async function heleketFetch(config, path, payload) {
  if (!isConfigured(config)) throw new Error('Heleket Merchant ID / Payment API key are not saved');
  const bodyText = phpJson(payload || {});
  const res = await fetch(apiBase() + path, {
    method: 'POST',
    headers: {
      merchant: String(config.merchant_id).trim(),
      sign: signBody(bodyText, String(config.payment_api_key).trim()),
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: bodyText,
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) { /* non-JSON */ }
  if (!res.ok || !data || (data.state !== undefined && Number(data.state) !== 0)) {
    const msg = (data && (data.message || data.error
      || (data.errors && JSON.stringify(data.errors)))) || `Heleket request failed (HTTP ${res.status})`;
    throw new Error(String(msg).slice(0, 300));
  }
  return data.result !== undefined ? data.result : data;
}

/** Create a hosted crypto invoice; returns { link, uuid, status }. */
async function initialize(config, { amountMinor, reference, email, callbackUrl, returnUrl, purpose }) {
  const amount = (Math.round(amountMinor) / 100).toFixed(2);
  const result = await heleketFetch(config, '/v1/payment', {
    amount,
    currency: 'USD',
    order_id: reference,
    url_callback: callbackUrl,
    url_return: returnUrl,
    url_success: returnUrl,
    lifetime: 3600,
    is_payment_multiple: false,
    payer_email: email || undefined,
    additional_data: purpose === 'order' ? 'poloviral_order_checkout' : 'poloviral_wallet_topup',
  });
  const link = result && result.url;
  if (!link || !/^https:\/\//i.test(link) && !/^http:\/\/(localhost|127\.0\.0\.1)/i.test(link)) {
    throw new Error('Heleket did not return a checkout URL');
  }
  return { link, uuid: result.uuid || '', status: String(result.payment_status || result.status || '') };
}

const SUCCESS_STATUSES = ['paid', 'paid_over'];
const FAILED_STATUSES = ['wrong_amount', 'fail', 'cancel', 'system_fail', 'locked', 'refund_paid', 'refund_fail'];

/** Fetch invoice state by uuid (preferred) or our order_id/reference. */
async function checkPayment(config, { uuid, reference } = {}) {
  const payload = uuid ? { uuid } : { order_id: reference };
  const r = await heleketFetch(config, '/v1/payment/info', payload);
  const rawStatus = String((r && (r.status || r.payment_status)) || '').toLowerCase();
  const amount = r && r.amount != null ? Number(r.amount) : NaN;
  return {
    uuid: (r && r.uuid) || uuid || '',
    reference: (r && r.order_id) || reference || '',
    rawStatus,
    status: SUCCESS_STATUSES.includes(rawStatus) ? 'success'
      : FAILED_STATUSES.includes(rawStatus) ? 'failed' : 'pending',
    // Invoice fiat amount (USD), not the coin amount the payer sent.
    amountMinor: Number.isFinite(amount) ? Math.round(amount * 100) : null,
    currency: String((r && r.currency) || 'USD').toUpperCase(),
  };
}

module.exports = {
  SUPPORTED_CURRENCIES, ZERO_DECIMAL_CURRENCIES, MINIMUM_MINOR,
  minimumMinor, canCharge, isZeroDecimal, roundMinor,
  keyProblem, isConfigured, phpJson, signBody, signObject,
  verifyWebhookSignature, initialize, checkPayment,
  SUCCESS_STATUSES, FAILED_STATUSES,
};
