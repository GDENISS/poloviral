'use strict';
/**
 * pawaPay hosted Payment Page client (global mobile-money aggregator).
 * Verified against pawaPay's official docs (docs.pawapay.io, v2):
 *  - POST /v2/paymentpage { depositId (merchant UUIDv4), returnUrl,
 *    amountDetails { amount: string, currency }, country (ISO alpha-3),
 *    customerMessage, reason, metadata } -> { redirectUrl } (15 min)
 *    or { status: 'REJECTED', failureReason }.
 *  - GET /v2/deposits/{depositId} -> { status: 'FOUND', data: {...} }
 *    or { status: 'NOT_FOUND' }. Deposit statuses: COMPLETED, FAILED,
 *    PROCESSING, ACCEPTED, IN_RECONCILIATION.
 *  - Bearer API token from Dashboard > Developers > API tokens.
 *    Sandbox https://api.sandbox.pawapay.io, production
 *    https://api.pawapay.io. The token does not reveal its
 *    environment, so Admin records it beside the token.
 *  - Callbacks are configured in Developers > Callback URLs and sent
 *    once at final status; the panel never trusts the callback body —
 *    it re-checks status server-side before settling.
 * The customer picks their operator and enters their number + PIN on
 * pawaPay's page, so no phone-number field exists in PoloViral.
 */

// Country (alpha-2) -> local currency pawaPay can charge there
// (docs.pawapay.io providers list). Sierra Leone (SLE) and Zimbabwe
// (USD) are deliberately excluded: the panel prices SL in SLL and ZW
// in ZWL, so the charged amount could never match the shown amount.
const COUNTRY_CURRENCIES = {
  BJ: 'XOF', BF: 'XOF', CI: 'XOF', SN: 'XOF',
  CM: 'XAF', CF: 'XAF', GA: 'XAF', CG: 'XAF',
  CD: 'CDF', ET: 'ETB', GH: 'GHS', KE: 'KES', LS: 'LSL',
  MW: 'MWK', MZ: 'MZN', NG: 'NGN', RW: 'RWF', TZ: 'TZS',
  UG: 'UGX', ZM: 'ZMW',
};
const SUPPORTED_CURRENCIES = [...new Set(Object.values(COUNTRY_CURRENCIES))].sort();
// Currencies where the fixed Payment Page amount must be whole units
// (no-decimal operators, or mixed-operator countries where the
// customer picks the operator on pawaPay's page).
const ZERO_DECIMAL_CURRENCIES = ['XOF', 'XAF', 'CDF', 'KES', 'NGN', 'RWF', 'TZS', 'UGX'];
const ALPHA3 = {
  BJ: 'BEN', BF: 'BFA', CI: 'CIV', SN: 'SEN', CM: 'CMR', CF: 'CAF',
  GA: 'GAB', CG: 'COG', CD: 'COD', ET: 'ETH', GH: 'GHA', KE: 'KEN',
  LS: 'LSO', MW: 'MWI', MZ: 'MOZ', NG: 'NGA', RW: 'RWA', TZ: 'TZA',
  UG: 'UGA', ZM: 'ZMB',
};

function canCharge(countryCode, currency) {
  return COUNTRY_CURRENCIES[String(countryCode || '').toUpperCase()]
    === String(currency || '').toUpperCase();
}
function isZeroDecimal(currency) {
  return ZERO_DECIMAL_CURRENCIES.includes(String(currency || '').toUpperCase());
}
function roundMinor(currency, minor) {
  return isZeroDecimal(currency) ? Math.round(minor / 100) * 100 : Math.round(minor);
}
const MINIMUM_MINOR = Object.fromEntries(SUPPORTED_CURRENCIES.map((c) => [c, 100]));
function minimumMinor() { return 100; } // 1 major unit; operator limits apply on pawaPay's page
function environmentOf(value) {
  return String(value || '').trim().toLowerCase() === 'sandbox' ? 'sandbox' : 'production';
}
function apiBase(config) {
  if (process.env.PAWAPAY_API_BASE) return process.env.PAWAPAY_API_BASE.replace(/\/$/, '');
  return environmentOf(config && config.environment) === 'sandbox'
    ? 'https://api.sandbox.pawapay.io'
    : 'https://api.pawapay.io';
}
function tokenProblem(token) {
  const t = String(token || '').trim();
  if (!t) return null;
  if (/^(sk_|pk_|whsec_|FLW|xnd_)/i.test(t)) {
    return "That looks like another processor's key, not a pawaPay API token. Generate the token in the pawaPay Dashboard under Developers > API tokens.";
  }
  if (/\s/.test(t) || t.length < 20) {
    return 'That does not look like a complete pawaPay API token. Paste the whole token from Developers > API tokens.';
  }
  return null;
}
function isConfigured(config) {
  return Boolean(config && String(config.api_token || '').trim()
    && !tokenProblem(config.api_token));
}

async function pawapayFetch(config, path, init) {
  const token = String((config && config.api_token) || '').trim();
  if (!token) throw new Error('pawaPay API token is not saved');
  const res = await fetch(apiBase(config) + path, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) { /* non-JSON */ }
  if (!res.ok) {
    const msg = (data && (data.failureReason && data.failureReason.failureMessage
      || data.message || data.error)) || `pawaPay request failed (HTTP ${res.status})`;
    throw new Error(String(msg).slice(0, 300));
  }
  return data || {};
}

/** Start a hosted Payment Page deposit; returns { link }. */
async function initialize(config, { depositId, amountMinor, currency, countryCode, reference, returnUrl, purpose }) {
  const cur = String(currency || '').toUpperCase();
  const amount = isZeroDecimal(cur)
    ? String(Math.round(amountMinor / 100))
    : (amountMinor / 100).toFixed(2);
  const data = await pawapayFetch(config, '/v2/paymentpage', {
    method: 'POST',
    body: JSON.stringify({
      depositId,
      returnUrl,
      customerMessage: 'PoloViral',
      amountDetails: { amount, currency: cur },
      country: ALPHA3[String(countryCode || '').toUpperCase()],
      reason: purpose === 'order' ? 'PoloViral order payment' : 'PoloViral wallet top-up',
      metadata: [{ reference }, { purpose: purpose === 'order' ? 'poloviral_order_checkout' : 'poloviral_wallet_topup' }],
    }),
  });
  if (data.status === 'REJECTED' || !data.redirectUrl) {
    const reason = data.failureReason && data.failureReason.failureMessage;
    throw new Error(reason ? `pawaPay rejected the payment: ${reason}` : 'pawaPay did not return a checkout URL');
  }
  if (!/^https:\/\//i.test(data.redirectUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)/i.test(data.redirectUrl)) {
    throw new Error('pawaPay returned an invalid checkout URL');
  }
  return { link: data.redirectUrl };
}

/** Check a deposit by depositId; returns normalised status/amount. */
async function checkDeposit(config, depositId) {
  const data = await pawapayFetch(config, `/v2/deposits/${encodeURIComponent(depositId)}`, { method: 'GET' });
  if (data.status === 'NOT_FOUND' || !data.data) {
    return { depositId, status: 'NOT_FOUND', amountMinor: null, currency: '' };
  }
  const d = data.data;
  return {
    depositId: d.depositId || depositId,
    status: String(d.status || '').toUpperCase(),
    amountMinor: d.amount != null ? Math.round(Number(d.amount) * 100) : null,
    currency: String(d.currency || '').toUpperCase(),
    providerTransactionId: d.providerTransactionId || '',
  };
}

module.exports = {
  COUNTRY_CURRENCIES, SUPPORTED_CURRENCIES, ZERO_DECIMAL_CURRENCIES,
  canCharge, isZeroDecimal, roundMinor, MINIMUM_MINOR, minimumMinor,
  environmentOf, tokenProblem, isConfigured, initialize, checkDeposit,
};
