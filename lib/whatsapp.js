'use strict';
/**
 * WhatsApp support channel helpers.
 *
 * The admin can type the support number in ANY format — local
 * ("0712 345 678"), "+254 712 345 678", "00254 712 345 678",
 * "(0712) 345-678" — and it is normalised here to the digits-only
 * international form wa.me requires:
 *   - non-digits are stripped (spaces, dashes, brackets, a leading "+")
 *   - a leading "00" (international call prefix) is removed
 *   - a leading single "0" (local trunk prefix) is replaced with the
 *     default country calling code (admin-selectable, 254 unless changed)
 *   - anything else is assumed to already be full international form
 * The normalised result must be 7–15 digits (E.164 limits); anything
 * outside that is rejected with a plain-language error.
 */
const { getSetting, setSetting } = require('./db');
const { COUNTRIES } = require('./fx');

const DEFAULT_CALLING_CODE = '254';
const MIN_DIGITS = 7;
const MAX_DIGITS = 15;

/** Tidy a country calling code ("+254", "254", " 254 ") to bare digits. */
function normaliseCallingCode(raw) {
  let d = String(raw == null ? '' : raw).replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('0')) d = d.slice(1);
  return d;
}

/**
 * Normalise any typed phone number to digits-only international form.
 * Returns { ok: true, digits } or { ok: false, error }.
 */
function normaliseWhatsappNumber(raw, defaultCallingCode) {
  const cc = normaliseCallingCode(defaultCallingCode || DEFAULT_CALLING_CODE);
  if (!cc || cc.length > 4) {
    return { ok: false, error: 'The default country calling code does not look right — use digits only, e.g. 254.' };
  }
  const typed = String(raw == null ? '' : raw).trim();
  if (!typed) return { ok: false, error: 'Enter a WhatsApp number, or leave it blank to switch WhatsApp support off.' };
  const hadPlus = typed.startsWith('+');
  let d = typed.replace(/\D/g, '');
  if (!hadPlus && d.startsWith('00')) {
    d = d.slice(2); // 00254... -> 254...
  } else if (!hadPlus && d.startsWith('0')) {
    d = cc + d.slice(1); // 0712... -> 254712...
  }
  // With a leading "+" the digits are already the full international
  // number, so no prefix surgery applies.
  if (d.length < MIN_DIGITS) {
    return { ok: false, error: `That number is too short — after tidying it becomes "${d}" (${d.length} digits). An international WhatsApp number needs ${MIN_DIGITS}–${MAX_DIGITS} digits, e.g. 254712345678.` };
  }
  if (d.length > MAX_DIGITS) {
    return { ok: false, error: `That number is too long — after tidying it becomes "${d}" (${d.length} digits). An international WhatsApp number needs ${MIN_DIGITS}–${MAX_DIGITS} digits, e.g. 254712345678.` };
  }
  return { ok: true, digits: d };
}

/** Build the wa.me link, optionally with a prefilled message. */
function waLink(target, text) {
  if (!target) return '';
  const base = `https://wa.me/${encodeURIComponent(String(target).replace(/^@/, ''))}`;
  return text ? `${base}?text=${encodeURIComponent(text)}` : base;
}

function telegramLink(target) {
  if (!target) return '';
  return `https://t.me/${String(target).replace(/^@/, '')}`;
}

/** Prefilled support messages. */
function supportMessage(orderCode, brand) {
  const name = String(brand || 'PoloViral').trim() || 'PoloViral';
  return orderCode
    ? `Hello ${name} support, I need help with my order ${orderCode}.`
    : `Hello ${name} support, I need help.`;
}

function validWhatsappUsername(username) {
  return /^[A-Za-z0-9](?:[A-Za-z0-9._]{1,28}[A-Za-z0-9])?$/.test(username)
    && /[A-Za-z]/.test(username) && !username.includes('..') && !username.includes('__');
}

/**
 * Parse a WhatsApp support account typed as a phone number (any
 * format), an @username, a bare username, or a wa.me link.
 * Blank means support is off. Returns {ok,kind,value} where kind is
 * 'number', 'username' or ''.
 */
function parseWhatsappSupport(raw, defaultCallingCode) {
  if (raw !== undefined && raw !== null && typeof raw !== 'string' && typeof raw !== 'number')
    return { ok: false, error: 'WhatsApp support must be text — a number, @username or wa.me link' };
  let typed = String(raw == null ? '' : raw).trim();
  if (!typed) return { ok: true, kind: '', value: '' };
  const urlish = /^(?:https?:\/\/)?(?:www\.)?(wa\.me|api\.whatsapp\.com|whatsapp\.com|chat\.whatsapp\.com)\//i.test(typed);
  if (urlish) {
    try {
      const u = new URL(/^https?:\/\//i.test(typed) ? typed : `https://${typed}`);
      const host = u.hostname.toLowerCase().replace(/^www\./, '');
      const parts = u.pathname.split('/').filter(Boolean).map((x) => decodeURIComponent(x));
      if (host === 'wa.me') typed = parts[0] || '';
      else if (host === 'api.whatsapp.com') typed = u.searchParams.get('phone') || u.searchParams.get('username') || '';
      else return { ok: false, error: 'That is a WhatsApp channel/group link, not a direct support account — enter your number, @username or wa.me link' };
    } catch (_) {
      return { ok: false, error: 'That WhatsApp link does not look right — enter your number, @username or a wa.me link' };
    }
    if (!typed) return { ok: false, error: 'That WhatsApp link has no number or username in it' };
  }
  typed = typed.replace(/\/+$/, '');
  if (typed.startsWith('@') || /[A-Za-z]/.test(typed)) {
    const username = typed.replace(/^@/, '');
    if (!validWhatsappUsername(username))
      return { ok: false, error: 'WhatsApp username must be 3–30 letters, numbers, dots or underscores (for example @yourname), or enter a phone number / wa.me link' };
    return { ok: true, kind: 'username', value: username };
  }
  const r = normaliseWhatsappNumber(typed, defaultCallingCode);
  return r.ok ? { ok: true, kind: 'number', value: r.digits } : r;
}

/**
 * Parse a Telegram support account typed as @username, a bare
 * username, a t.me/telegram.me link, or a private invite link
 * (t.me/+hash). Blank means support is off.
 */
function parseTelegramSupport(raw) {
  if (raw !== undefined && raw !== null && typeof raw !== 'string' && typeof raw !== 'number')
    return { ok: false, error: 'Telegram support must be text — an @username or t.me link' };
  let typed = String(raw == null ? '' : raw).trim();
  if (!typed) return { ok: true, kind: '', value: '' };
  if (/^tg:\/\/resolve\?/i.test(typed)) {
    try { typed = new URL(typed).searchParams.get('domain') || ''; } catch (_) { typed = ''; }
    if (!typed) return { ok: false, error: 'That Telegram link has no username in it' };
  } else if (/^(?:https?:\/\/)?(?:www\.)?(t\.me|telegram\.me)\//i.test(typed)) {
    try {
      const u = new URL(/^https?:\/\//i.test(typed) ? typed : `https://${typed}`);
      const parts = u.pathname.split('/').filter(Boolean).map((x) => decodeURIComponent(x));
      if (parts[0] === 'joinchat' && parts[1]) typed = `+${parts[1]}`;
      else typed = parts[0] || '';
    } catch (_) {
      return { ok: false, error: 'That Telegram link does not look right — enter your @username or a t.me link' };
    }
    if (!typed) return { ok: false, error: 'That Telegram link has no username in it' };
  } else if (/^(?:https?:\/\/|www\.)/i.test(typed) || typed.includes('/')) {
    return { ok: false, error: 'Enter your Telegram @username or a t.me link' };
  }
  typed = typed.replace(/\/+$/, '');
  if (typed.startsWith('+')) {
    if (!/^\+[A-Za-z0-9_-]{8,64}$/.test(typed))
      return { ok: false, error: 'That Telegram invite link does not look right — enter your @username or a t.me link' };
    return { ok: true, kind: 'invite', value: typed };
  }
  const username = typed.replace(/^@/, '');
  if (!/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(username) || username.endsWith('_'))
    return { ok: false, error: 'Telegram username must be 5–32 characters, start with a letter, and use only letters, numbers or underscores (for example @yourname)' };
  return { ok: true, kind: 'username', value: username };
}

function countryByCode(code) {
  return COUNTRIES.find((c) => c.code === String(code || '').trim().toUpperCase()) || null;
}
function whatsappConfig() {
  const number = getSetting('support_whatsapp_number', ''); // normalised digits
  const username = getSetting('support_whatsapp_username', '');
  const cc = normaliseCallingCode(getSetting('support_whatsapp_default_cc', DEFAULT_CALLING_CODE)) || DEFAULT_CALLING_CODE;
  const storedCountry = countryByCode(getSetting('support_whatsapp_default_country', ''));
  // Legacy installs only stored the calling code: infer the selector
  // country from it (Kenya first for 254) until the admin re-saves.
  const country = storedCountry && storedCountry.callingCode === cc
    ? storedCountry
    : (COUNTRIES.find((c) => c.callingCode === cc) || countryByCode('KE'));
  return {
    number,
    username,
    target: number || username,
    enabled: Boolean(number || username),
    defaultCountry: country ? country.code : 'KE',
    defaultCallingCode: cc,
  };
}

function telegramConfig() {
  const username = getSetting('support_telegram_username', '');
  return { username, target: username, enabled: Boolean(username) };
}

function saveTelegramConfig(input) {
  input = input && typeof input === 'object' ? input : {};
  const raw = input.username !== undefined ? input.username
    : (input.link !== undefined ? input.link : input.support);
  const r = parseTelegramSupport(raw === undefined ? telegramConfig().username : raw);
  if (!r.ok) return r;
  setSetting('support_telegram_username', r.value);
  return { ok: true, username: r.value, kind: r.kind };
}

/**
 * Save admin input. `number` may be typed in any format; an empty
 * number clears the setting (WhatsApp support off). Returns
 * { ok: true, number } or { ok: false, error }.
 */
function saveWhatsappConfig(input) {
  input = input && typeof input === 'object' ? input : {};
  if ((input.number !== undefined && typeof input.number !== 'string' && typeof input.number !== 'number')
      || (input.defaultCallingCode !== undefined && typeof input.defaultCallingCode !== 'string' && typeof input.defaultCallingCode !== 'number')
      || (input.defaultCountry !== undefined && typeof input.defaultCountry !== 'string'))
    return { ok: false, error: 'WhatsApp number and country must be text' };
  const country = input.defaultCountry !== undefined ? countryByCode(input.defaultCountry) : null;
  if (input.defaultCountry !== undefined && !country)
    return { ok: false, error: 'Choose a WhatsApp country from the list' };
  const ccRaw = country ? country.callingCode
    : (input.defaultCallingCode !== undefined ? input.defaultCallingCode : whatsappConfig().defaultCallingCode);
  const cc = normaliseCallingCode(ccRaw);
  if (!cc || cc.length > 4) {
    return { ok: false, error: 'The default country calling code does not look right — use digits only, e.g. 254.' };
  }
  const rawSupport = input.support !== undefined ? input.support
    : (input.username !== undefined ? input.username
      : (input.number === undefined ? whatsappConfig().target : input.number));
  const r = parseWhatsappSupport(rawSupport, cc);
  if (!r.ok) return r; // failed save changes neither account nor calling code
  setSetting('support_whatsapp_default_cc', cc);
  setSetting('support_whatsapp_default_country',
    country ? country.code : (COUNTRIES.find((c) => c.callingCode === cc) || countryByCode('KE')).code);
  setSetting('support_whatsapp_number', r.kind === 'number' ? r.value : '');
  setSetting('support_whatsapp_username', r.kind === 'username' ? r.value : '');
  return { ok: true, number: r.kind === 'number' ? r.value : '',
    username: r.kind === 'username' ? r.value : '', target: r.value, kind: r.kind };
}

module.exports = {
  DEFAULT_CALLING_CODE, MIN_DIGITS, MAX_DIGITS,
  normaliseCallingCode, normaliseWhatsappNumber, waLink, telegramLink, supportMessage,
  parseWhatsappSupport, parseTelegramSupport, countryByCode,
  whatsappConfig, saveWhatsappConfig, telegramConfig, saveTelegramConfig,
};
