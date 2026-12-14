'use strict';
/**
 * Reseller API keys.
 * A key is 48 hex chars. Only its SHA-256 hash is stored, plus a plaintext
 * prefix (first 12 chars) used to find the row and the last 4 chars used
 * purely for the masked display. The full key is returned exactly once —
 * when it is generated/regenerated — and can never be read back afterwards.
 */
const crypto = require('crypto');
const net = require('net');
const { db } = require('./db');

const PREFIX_LEN = 12;

function hashKey(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex');
}

/** Create (or replace) the user's key. Returns the full plaintext key once. */
function generateKey(userId) {
  const key = crypto.randomBytes(24).toString('hex');
  db.prepare(`
    INSERT INTO api_keys (user_id, key_prefix, key_last4, key_hash, regenerated_at)
    VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT(user_id) DO UPDATE SET
      key_prefix = excluded.key_prefix,
      key_last4 = excluded.key_last4,
      key_hash = excluded.key_hash,
      regenerated_at = datetime('now')`)
    .run(userId, key.slice(0, PREFIX_LEN), key.slice(-4), hashKey(key));
  return key;
}

function getKeyRow(userId) {
  return db.prepare('SELECT * FROM api_keys WHERE user_id = ?').get(userId) || null;
}

function maskedOf(row) {
  if (!row) return '';
  return row.key_prefix.slice(0, 8) + '••••••••' + (row.key_last4 || '');
}

/** Resolve a presented key to { user, keyRow } or { error }. */
function authenticateKey(presented) {
  const key = String(presented || '').trim();
  if (!key) return { error: 'Invalid API key' };
  const row = db.prepare('SELECT * FROM api_keys WHERE key_prefix = ?').get(key.slice(0, PREFIX_LEN));
  if (!row) return { error: 'Invalid API key' };
  const a = Buffer.from(hashKey(key), 'hex');
  const b = Buffer.from(row.key_hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { error: 'Invalid API key' };
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
  if (!user) return { error: 'Invalid API key' };
  if (user.banned) return { error: 'User is banned' };
  if (!row.enabled) return { error: 'API access is disabled for this account' };
  return { user, keyRow: row };
}

function touchKey(userId) {
  db.prepare("UPDATE api_keys SET last_used_at = datetime('now') WHERE user_id = ?").run(userId);
}

// ---- IP whitelist ---------------------------------------------------------
function parseWhitelist(text) {
  return String(text || '').split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
}
function normaliseIp(ip) {
  let s = String(ip || '').trim();
  if (s.startsWith('::ffff:')) s = s.slice(7);
  return s;
}
function requestIp(req) {
  // X-Forwarded-For is only trustworthy behind a proxy the owner
  // controls; otherwise any caller could spoof a whitelisted IP.
  // Set TRUST_PROXY=1 when running behind Nginx/Cloudflare as in README.
  const fwd = process.env.TRUST_PROXY === '1'
    ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    : '';
  return normaliseIp(fwd || req.socket.remoteAddress || '');
}
function ipv4ToInt(ip) {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}
function ipv6ToBigInt(ip) {
  let s = String(ip).toLowerCase();
  if (s.includes('.')) { // embedded IPv4 tail
    const i = s.lastIndexOf(':'); const v4 = ipv4ToInt(s.slice(i + 1));
    if (v4 == null) return null;
    s = s.slice(0, i + 1) + ((v4 >>> 16).toString(16)) + ':' + ((v4 & 0xffff).toString(16));
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && head.length !== 8) return null;
  const parts = [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail];
  if (parts.length !== 8 || parts.some((x) => !/^[0-9a-f]{1,4}$/.test(x))) return null;
  return parts.reduce((acc, x) => (acc << 16n) + BigInt(parseInt(x, 16)), 0n);
}
/** A whitelist entry must be a real IP, or IP/bits with bits in range —
 *  anything else would silently never match and lock the reseller out. */
function validWhitelistEntry(entry) {
  const e = normaliseIp(entry);
  const slash = e.indexOf('/');
  if (slash < 0) return net.isIP(e) !== 0;
  const base = e.slice(0, slash); const bits = e.slice(slash + 1);
  if (!/^\d+$/.test(bits)) return false;
  const fam = net.isIP(base);
  if (fam === 4) return Number(bits) <= 32;
  if (fam === 6) return Number(bits) <= 128;
  return false;
}
function ipMatches(ip, entry) {
  if (ip === entry) return true;
  const slash = entry.indexOf('/');
  if (slash > 0) {
    const bits = Number(entry.slice(slash + 1));
    const base4 = ipv4ToInt(entry.slice(0, slash));
    const val4 = ipv4ToInt(ip);
    if (base4 != null && val4 != null && bits >= 0 && bits <= 32) {
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      return (val4 & mask) === (base4 & mask);
    }
    const base6 = ipv6ToBigInt(entry.slice(0, slash));
    const val6 = ipv6ToBigInt(ip);
    if (base6 != null && val6 != null && bits >= 0 && bits <= 128) {
      const mask = bits === 0 ? 0n : ((1n << BigInt(bits)) - 1n) << BigInt(128 - bits);
      return (val6 & mask) === (base6 & mask);
    }
  }
  return false;
}
/** Empty whitelist = any IP allowed. */
function ipAllowed(req, whitelistText) {
  const entries = parseWhitelist(whitelistText);
  if (!entries.length) return true;
  const ip = requestIp(req);
  return entries.some((e) => ipMatches(ip, normaliseIp(e)));
}

module.exports = { generateKey, getKeyRow, maskedOf, authenticateKey, touchKey, parseWhitelist, ipAllowed, requestIp, validWhitelistEntry };
