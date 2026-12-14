'use strict';
/**
 * PoloViral — standalone SMM panel server.
 * Zero npm dependencies: Node's http, crypto and node:sqlite only.
 * Run:  node server.js        (or npm start)
 * Env:  PORT (default 3000), HOST (default 0.0.0.0), DATABASE_PATH,
 *       SITE_URL (public base URL, used for Google OAuth redirect;
 *       defaults to the request origin — the site root).
 */
// Load ./.env when present (README quick start: cp .env.example .env).
// Real environment variables (systemd Environment=, shell) win —
// loadEnvFile never overwrites an already-set variable. Must run
// before lib/db and the payment clients read their env vars.
try {
  const envPath = require('path').join(__dirname, '.env');
  if (process.loadEnvFile) process.loadEnvFile(envPath);
  // loadEnvFile silently ignores malformed lines — a typo'd .env on a
  // fresh VPS would quietly run on defaults (wrong SITE_URL/port).
  // Warn by line number only; never echo contents (may hold secrets).
  const badLines = require('fs').readFileSync(envPath, 'utf8').split(/\r?\n/)
    .map((line, i) => ({ line: line.trim(), n: i + 1 }))
    .filter(({ line }) => line && !line.startsWith('#') && !/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line) && !/^export\s+[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line))
    .map(({ n }) => n);
  if (badLines.length) console.error(`WARNING: .env line(s) ${badLines.join(', ')} are not KEY=value and were ignored. Check for typos.`);
} catch (_) { /* no .env — defaults apply */ }
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const dns = require('dns').promises;
const { db, getSetting, setSetting, audit: auditRaw } = require('./lib/db');
const fx = require('./lib/fx');
const smm = require('./lib/smm');
const mail = require('./lib/mail');
const apikeys = require('./lib/apikeys');
const whatsapp = require('./lib/whatsapp');
const gatewaysLib = require('./lib/gateways');
const paystack = require('./lib/paystack');
const flutterwave = require('./lib/flutterwave');
const pawapay = require('./lib/pawapay');
const heleket = require('./lib/heleket');
const initialCount = require('./lib/initial-count');

const PORT = Number(process.env.PORT || 3000);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(`ERROR: PORT must be a whole number between 1 and 65535 (got "${process.env.PORT}"). Fix .env / systemd Environment= and run again.`);
  process.exit(1);
}
const HOST = process.env.HOST || '0.0.0.0';
// Never let a secret-shaped string reach logs/audit/provider-error
// fields via an upstream error message that echoes credentials.
function redactSecrets(s) {
  return String(s == null ? '' : s)
    .replace(/\b(sk|pk|rk)_(live|test)_[A-Za-z0-9_-]+/g, '$1_$2_•••')
    .replace(/\bwhsec_[A-Za-z0-9_-]+/g, 'whsec_•••')
    .replace(/\bFLW(SECK|PUBK)[-_][A-Za-z0-9_-]+/g, 'FLW$1-•••')
    .replace(/\b(key|api_key|secret|token|password)=[^\s&]+/gi, '$1=•••');
}
const audit = (actor, action, detail) => auditRaw(actor, action, redactSecrets(detail));
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------- helpers ------------------------------------------------------
const micro = (usd) => Math.round(Number(usd) * 1e6);
function hashPassword(password, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { salt, hash };
}
function checkPassword(password, user) {
  if (!user.pass_hash || String(password).length > 1024) return false;
  const { hash } = hashPassword(password, user.salt);
  const a = Buffer.from(hash, 'hex'); const b = Buffer.from(String(user.pass_hash), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// Strict integer: a JSON integer, or a digits-only string. parseInt
// silently turned "10abc" into 10 and 10.9 into 10 — a customer typing
// a malformed quantity must get an error, never a different order.
function strictInt(v) {
  if (typeof v === 'number') return Number.isSafeInteger(v) ? v : NaN;
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) { const n = Number(v.trim()); return Number.isSafeInteger(n) ? n : NaN; }
  return NaN;
}
// Strict decimal number: a JSON number, or a plain decimal string.
// Number() coercion silently turned true->[1], [50]->50, "0x32"->50 and
// ""->0 — on money/markup fields a malformed type must be an error,
// never a different amount (round-3 type fuzz).
function strictNum(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v === 'string' && /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(v.trim())) {
    const n = Number(v.trim()); return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}
// Boolean fields must be real booleans: the string "false" is truthy
// and banned:"false" banned the customer (round-3 type fuzz).
const isBool = (v) => typeof v === 'boolean';
// String fields must be strings: String({}) stored "[object Object]"
// as provider/gateway secrets and ticket text (round-3 type fuzz).
const isStr = (v) => typeof v === 'string';
function validLink(v) {
  if (typeof v !== 'string') return false;
  const t = v.trim();
  if (t.length < 1 || t.length > 2048) return false;
  // Same rule as the website copy: spaces/hidden/bidi characters are
  // never part of a public profile/post link — they only spoof what
  // the admin sees ("not a link" was accepted and dispatched).
  // Bare handles/domains stay allowed: some services take a username.
  if (/[\u0000-\u0020\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(t)) return false;
  // Only http(s) schemes: scriptable/local/other schemes
  // (javascript:, data:, file:, ftp:, mailto:) must never be stored
  // or dispatched (admin Open-link).
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(t);
  if (scheme && !/^https?$/i.test(scheme[1])) return false;
  return true;
}
function newCode(prefix) {
  return prefix + '-' + crypto.randomBytes(5).toString('hex').toUpperCase().slice(0, 8); // 8 hex chars: track-by-code must resist guessing
}
function maskKey(k) {
  if (!k) return '';
  return k.length <= 6 ? '••••••' : k.slice(0, 3) + '••••••' + k.slice(-3);
}
// Provider top-up link: SMM panels take balance top-ups on their own
// site (standard /addfunds page), never through the API — so the admin
// "Add funds" button beside a provider balance opens that provider's
// checkout directly. Derived from the saved API URL by stripping the
// /api/v2 suffix; only http(s) URLs qualify, anything else yields null
// and no button is shown. The admin signs in on the provider site as
// usual — no key or credential is ever put in the link.
function providerAddFundsUrl(baseUrl) {
  let u; try { u = new URL(String(baseUrl || '').trim()); } catch (_) { return null; }
  if (!['http:', 'https:'].includes(u.protocol) || !u.hostname) return null;
  const prefix = u.pathname.replace(/\/api(\/v2)?\/?$/i, '').replace(/\/+$/, '');
  return `${u.origin}${prefix}/addfunds`;
}
// Payment-page email: every payment (pay-for-this-order checkout and
// add-funds) captures the email the customer types while paying —
// prefilled from the account when signed in, required for guests — and
// stores it on the order/payment/deposit so the admin can retrieve
// everything from that email alone. A typed-but-invalid email is
// rejected before checkout; an empty field falls back (account email /
// previously stored email) so a signed-in customer is never blocked.
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
function resolvePaymentEmail(body, fallback) {
  if (body && body.email !== undefined && body.email !== null && body.email !== '' && !isStr(body.email))
    return { error: 'Enter a valid email address for the payment receipt and order recovery' };
  const typed = String((body && body.email) || '').trim().toLowerCase();
  if (typed) return EMAIL_RE.test(typed) ? { email: typed } : { error: 'Enter a valid email address for the payment receipt and order recovery' };
  const fb = String(fallback || '').trim().toLowerCase();
  if (fb && EMAIL_RE.test(fb)) return { email: fb };
  return { error: 'Enter a valid email address for the payment receipt and order recovery' };
}
function isHttpsRequest(req) {
  if (String(process.env.SITE_URL || '').startsWith('https://')) return true;
  if (process.env.TRUST_PROXY === '1' && req && req.headers)
    return String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  return false;
}
function securityHeaders(req) {
  const h = {
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    // Inline boot script/handlers in index.html require unsafe-inline
    // for script/style; everything else is locked to self (images may
    // be provider/platform https assets, checkout form posts may go
    // to processor https endpoints).
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self' https:; object-src 'none'; base-uri 'self'; frame-ancestors 'self'; form-action 'self' https:",
  };
  if (isHttpsRequest(req)) h['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  return h;
}
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  const headers = { 'Content-Type': 'application/json; charset=utf-8', ...securityHeaders(res._req) };
  // Large API payloads (5,000-service catalogue ~940KB) gzip when the
  // client accepts it — same treatment static files already get.
  if (res._acceptGzip && body.length > 32768) {
    headers['Content-Encoding'] = 'gzip'; headers.Vary = 'Accept-Encoding';
    res.writeHead(code, headers);
    return res.end(zlib.gzipSync(body));
  }
  res.writeHead(code, headers);
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req._bodyTooLarge = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > 2e6) {
        // Oversized: stop storing (memory), keep draining briefly so the
        // handler can answer a clean 413 instead of destroying the
        // socket mid-upload (which clients see as a crash). A truly
        // endless stream is cut off at 10MB.
        req._bodyTooLarge = true;
        if (size > 10e6) req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      req._rawBody = raw; // exact bytes, for webhook HMAC verification
      const data = raw.toString('utf8');
      let parsed = {};
      if (data) {
        try { parsed = JSON.parse(data); } catch (_) {
          try { parsed = Object.fromEntries(new URLSearchParams(data)); } catch (_) { parsed = {}; }
        }
      }
      // JSON primitives/arrays ("null", "123", "[]") are not request
      // bodies: normalise to {} so handlers never 500 on body.x.
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = {};
      // ID-shaped fields must be strict integers or null: arrays/objects
      // AND omitted/undefined values reach SQLite binding and throw a
      // 500 (e.g. serviceId:[1], or no serviceId at all). Normalising
      // here makes every handler's id lookup a clean 404 instead.
      for (const k of Object.keys(parsed)) {
        // processorId/clientId/tabId are strings (gateway + Google +
        // presence tab), not row ids.
        // pawaPay callback depositId is a UUID string, not a row id either.
        if ((k === 'id' || /Id$/.test(k)) && k !== 'processorId' && k !== 'clientId' && k !== 'tabId'
          && !(k === 'depositId' && typeof parsed[k] === 'string' && !/^\d+$/.test(parsed[k]))) {
          const n = strictInt(parsed[k]);
          parsed[k] = Number.isSafeInteger(n) ? n : null;
        }
      }
      // Omitted id fields are undefined, which SQLite also refuses to
      // bind — default the known ones to null so lookups 404 cleanly.
      for (const k of ['id', 'serviceId', 'orderId', 'userId', 'ticketId', 'depositId', 'categoryId']) {
        if (parsed[k] === undefined) parsed[k] = null;
      }
      resolve(parsed);
    });
    req.on('error', () => resolve({ id: null, serviceId: null, orderId: null, userId: null, ticketId: null, depositId: null, categoryId: null }));
  });
}
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      const rawVal = part.slice(i + 1).trim().slice(0, 4096);
      try { out[part.slice(0, i).trim()] = decodeURIComponent(rawVal); }
      catch (_) { out[part.slice(0, i).trim()] = rawVal; } // malformed %-encoding must not 500 every request
    }
  }
  return out;
}
// Session tokens are stored only as SHA-256 hashes: a database leak
// must not hand out live sessions. (Sessions issued before this change
// are invalidated once — users simply sign in again.)
const sessionHash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const cookieSecure = (req) => (isHttpsRequest(req) ? '; Secure' : '');
function currentUser(req) {
  const token = parseCookies(req).pv_session;
  if (!token) return null;
  const row = db.prepare(`
    SELECT u.*, s.impersonated_by, s.origin_stack,
      (SELECT role FROM users WHERE id = s.impersonated_by) AS impersonated_by_role,
      (SELECT email FROM users WHERE id = s.impersonated_by) AS impersonated_by_email,
      (SELECT slug FROM panels WHERE id = u.panel_id) AS panel_slug
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ? AND s.expires_at > datetime('now')`).get(sessionHash(token));
  return row || null;
}
// ---- Real presence ---------------------------------------------------
// Online means a browser tab heartbeat (every ~25s) or authenticated
// API activity was seen in the last 90 seconds on a still-valid
// session. The 30-day login cookie alone NEVER counts: closing the
// tab sends an offline beacon, logout deletes the session's presence,
// and a crashed/offline browser ages out within the window. Presence
// belongs to the ACTOR — during admin/mini login-as the employee is
// online, not the customer being viewed.
const PRESENCE_ONLINE_SECONDS = 90;
const PRESENCE_SESSION_TAB = '__session__';
const presenceActorId = (u) => (u ? ultimateActorId(u.id, u.impersonated_by, u.origin_stack) : null);
const validPresenceTab = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(v);
function touchPresence(sessionTokenHash, actorId, tabId) {
  if (!sessionTokenHash || !actorId || !validPresenceTab(tabId)) return;
  db.prepare(`INSERT INTO presence (session_token, tab_id, user_id, last_seen_at)
              VALUES (?, ?, ?, datetime('now'))
              ON CONFLICT(session_token, tab_id) DO UPDATE SET
                user_id = excluded.user_id, last_seen_at = excluded.last_seen_at`)
    .run(sessionTokenHash, tabId, actorId);
  db.prepare(`UPDATE users SET last_seen_at = datetime('now')
              WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < datetime('now', '-10 seconds'))`)
    .run(actorId);
}
// Ordinary authenticated API activity also proves the session is in
// use (covers a stale cached client without the heartbeat), throttled
// to one write per 30s per session by the conditional update.
function touchSessionPresence(req, u) {
  const token = parseCookies(req).pv_session;
  const actorId = presenceActorId(u);
  if (!token || !actorId) return;
  const hash = sessionHash(token);
  const changed = db.prepare(`UPDATE presence SET user_id = ?, last_seen_at = datetime('now')
              WHERE session_token = ? AND tab_id = ?
                AND last_seen_at < datetime('now', '-30 seconds')`)
    .run(actorId, hash, PRESENCE_SESSION_TAB).changes;
  if (!changed) {
    db.prepare(`INSERT OR IGNORE INTO presence (session_token, tab_id, user_id, last_seen_at)
                VALUES (?, ?, ?, datetime('now'))`).run(hash, PRESENCE_SESSION_TAB, actorId);
  }
  db.prepare(`UPDATE users SET last_seen_at = datetime('now')
              WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < datetime('now', '-30 seconds'))`)
    .run(actorId);
}
function clearPresence(sessionTokenHash, tabId = null) {
  if (!sessionTokenHash) return;
  if (tabId) {
    // One tab closed: drop its row and the generic session marker.
    // Other tabs/devices keep their own rows, so the user stays
    // online while any of them is still heartbeating.
    db.prepare('DELETE FROM presence WHERE session_token = ? AND tab_id IN (?, ?)')
      .run(sessionTokenHash, tabId, PRESENCE_SESSION_TAB);
  } else {
    db.prepare('DELETE FROM presence WHERE session_token = ?').run(sessionTokenHash);
  }
}
// Presence fields for a user row that may already carry
// presence_last_seen_at / presence_online from a list query; otherwise
// they are looked up. lastSeenAt is the freshest of the durable
// users.last_seen_at and any presence row, so it survives logout,
// session deletion and restarts.
function presenceFields(u) {
  let online = u.presence_online;
  let seen = u.presence_last_seen_at || null;
  if (online === undefined || online === null) {
    const row = db.prepare(`SELECT MAX(p.last_seen_at) AS seen,
        MAX(CASE WHEN s.token IS NOT NULL
                  AND p.last_seen_at >= datetime('now', '-${PRESENCE_ONLINE_SECONDS} seconds')
                 THEN 1 ELSE 0 END) AS online
      FROM presence p
      LEFT JOIN sessions s ON s.token = p.session_token AND s.expires_at > datetime('now')
      WHERE p.user_id = ?`).get(u.id);
    seen = row && row.seen;
    online = row && row.online;
  }
  const lastSeenAt = [u.last_seen_at, seen].filter(Boolean).sort().pop() || null;
  const secondsAgo = lastSeenAt
    ? Math.max(0, Math.floor((Date.now() - Date.parse(lastSeenAt.replace(' ', 'T') + 'Z')) / 1000))
    : null;
  return {
    online: !!online && !u.banned && !((u.role === 'mini_admin' || u.role === 'tenant_mini_admin') && u.staff_disabled),
    lastSeenAt,
    lastSeenSecondsAgo: Number.isFinite(secondsAgo) ? secondsAgo : null,
  };
}
const presenceSelect = (alias = 'users') => `
  (SELECT MAX(p.last_seen_at) FROM presence p WHERE p.user_id = ${alias}.id) AS presence_last_seen_at,
  EXISTS (SELECT 1 FROM presence p
          JOIN sessions ps ON ps.token = p.session_token AND ps.expires_at > datetime('now')
          WHERE p.user_id = ${alias}.id
            AND p.last_seen_at >= datetime('now', '-${PRESENCE_ONLINE_SECONDS} seconds')) AS presence_online`;
// Login-as origin stack. Each frame is the exact session/context the
// actor came from, so Log out / Return inside a tenant customer view
// restores that origin (Gregory on main PoloViral, his panel admin)
// instead of destroying the actor session and stranding him on the
// tenant landing/signup. Nested views keep every frame: main admin
// -> Gregory (view-only) -> Gitau customer returns to Gregory still
// view-only under the main admin, never to a full Gregory session.
const ORIGIN_HASH_RE = /^#\/(admin|panel-admin|dashboard)(\?[A-Za-z0-9_=&%+.-]*)?$/;
function parseOriginStack(raw) {
  let rows = [];
  try { rows = Array.isArray(raw) ? raw : JSON.parse(String(raw || '[]')); } catch (_) { rows = []; }
  if (!Array.isArray(rows)) return [];
  return rows.slice(-5).map((f) => {
    if (!f || typeof f !== 'object') return null;
    const userId = Number(f.userId);
    const impersonatedBy = f.impersonatedBy == null ? null : Number(f.impersonatedBy);
    if (!Number.isSafeInteger(userId) || userId <= 0) return null;
    if (impersonatedBy !== null && (!Number.isSafeInteger(impersonatedBy) || impersonatedBy <= 0)) return null;
    const panelSlug = /^[a-z0-9-]{3,40}$/.test(String(f.panelSlug || '')) ? String(f.panelSlug) : '';
    const returnHash = ORIGIN_HASH_RE.test(String(f.returnHash || '')) ? String(f.returnHash) : '';
    return { userId, impersonatedBy, panelSlug, returnHash };
  }).filter(Boolean);
}
function originFrameFor(actor, context = {}) {
  return {
    userId: actor.id,
    impersonatedBy: actor.impersonated_by || null,
    panelSlug: /^[a-z0-9-]{3,40}$/.test(String(context.panelSlug || '')) ? String(context.panelSlug) : '',
    returnHash: ORIGIN_HASH_RE.test(String(context.returnHash || '')) ? String(context.returnHash) : '',
  };
}
function loginAsOriginStack(actor, context = {}) {
  return [...parseOriginStack(actor && actor.origin_stack), originFrameFor(actor, context)].slice(-5);
}
function ultimateActorId(userId, impersonatedBy, originStack) {
  const stack = parseOriginStack(originStack);
  if (stack.length) return stack[0].impersonatedBy || stack[0].userId;
  return impersonatedBy || userId;
}
function sessionCookieDomain(req) {
  const host = String((req && req.headers && req.headers.host) || '').toLowerCase().split(':')[0];
  const base = String(process.env.PANEL_BASE_DOMAIN || 'poloviral.com').toLowerCase();
  return host === base || host.endsWith('.' + base) ? `; Domain=.${base}` : '';
}
function startSession(res, userId, impersonatedBy = null, originStack = [], req = null) {
  const token = crypto.randomBytes(32).toString('hex');
  const hash = sessionHash(token);
  const stack = parseOriginStack(originStack);
  db.prepare(`INSERT INTO sessions (token, user_id, impersonated_by, origin_stack, expires_at)
              VALUES (?, ?, ?, ?, datetime('now', '+30 days'))`)
    .run(hash, userId, impersonatedBy, JSON.stringify(stack));
  // Signing in is real activity: online immediately, then the tab
  // heartbeat keeps it true. Actor = ultimate origin during login-as.
  touchPresence(hash, ultimateActorId(userId, impersonatedBy, stack), PRESENCE_SESSION_TAB);
  const domain = sessionCookieDomain(req);
  const cookie = `pv_session=${token}; Path=/; HttpOnly; SameSite=Lax${cookieSecure(req)}${domain}; Max-Age=${30 * 24 * 3600}`;
  // Base-domain cookie lets a restored origin session survive
  // tenant subdomain -> main domain navigation. Clear any older
  // host-only cookie so duplicate pv_session values cannot shadow it.
  res.setHeader('Set-Cookie', domain
    ? [`pv_session=; Path=/; HttpOnly; Max-Age=0${cookieSecure(req)}`, cookie]
    : cookie);
  return token;
}
function dropPresentedSession(req) {
  // Session-fixation defence: any session cookie presented at login /
  // register is destroyed before the fresh one is issued, so a planted
  // or previous-user token can never survive an identity change.
  const token = parseCookies(req).pv_session;
  if (token) {
    try {
      clearPresence(sessionHash(token));
      db.prepare('DELETE FROM sessions WHERE token = ?').run(sessionHash(token));
    } catch (_) {}
  }
}
function endSession(req, res) {
  const u = currentUser(req);
  const token = parseCookies(req).pv_session;
  if (token) {
    // Logout is immediate offline for THIS session; other devices /
    // sessions of the same user keep their own presence rows.
    if (u) db.prepare("UPDATE users SET last_seen_at = datetime('now') WHERE id = ?").run(presenceActorId(u));
    clearPresence(sessionHash(token));
    db.prepare('DELETE FROM sessions WHERE token = ?').run(sessionHash(token));
  }
  const domain = sessionCookieDomain(req);
  const clear = `pv_session=; Path=/; HttpOnly; Max-Age=0${cookieSecure(req)}`;
  res.setHeader('Set-Cookie', domain ? [clear, clear + domain] : clear);
}
function accountById(id) {
  if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0) return null;
  return db.prepare(`SELECT u.*, (SELECT slug FROM panels WHERE id = u.panel_id) AS panel_slug
                     FROM users u WHERE u.id = ?`).get(Number(id)) || null;
}
const accountActive = (u) => !!u && !u.banned
  && !((u.role === 'mini_admin' || u.role === 'tenant_mini_admin') && u.staff_disabled);
// Who may be restored as the actor for this viewed account. This is
// the same distinction as login-as itself: main admin everyone, main
// mini regular main customers only, tenant mini own-panel customers
// only, and a panel owner (main customer) own-panel customers only.
function originRelationValid(actor, viewed, frame = null) {
  if (!accountActive(actor) || !viewed || actor.id === viewed.id) return false;
  // Main-admin-only mini test view: the main admin may inspect a
  // main/tenant mini exactly as that mini sees it, view-only. A panel
  // owner reached through main-admin owner override may be the
  // immediate return frame, but the owner on his own can never log
  // in as (or return from) his mini — identities stay unmixed.
  if (viewed.role === 'mini_admin')
    return actor.role === 'admin' && !actor.panel_id && !viewed.panel_id;
  if (viewed.role === 'tenant_mini_admin') {
    if (actor.role === 'admin') return !actor.panel_id && !!viewed.panel_id;
    if (actor.role === 'customer' && !actor.panel_id && viewed.panel_id && frame && frame.impersonatedBy) {
      const ultimate = accountById(frame.impersonatedBy);
      const panel = db.prepare('SELECT owner_user_id FROM panels WHERE id = ?').get(viewed.panel_id);
      return !!ultimate && ultimate.role === 'admin' && !ultimate.panel_id
        && !!panel && panel.owner_user_id === actor.id;
    }
    return false;
  }
  if (viewed.role !== 'customer') return false;
  if (actor.role === 'admin') return !actor.panel_id;
  if (actor.role === 'mini_admin')
    return !actor.panel_id && !viewed.panel_id && !isPanelOwnerUser(viewed.id);
  if (actor.role === 'tenant_mini_admin')
    return !!actor.panel_id && actor.panel_id === viewed.panel_id;
  if (actor.role === 'customer' && !actor.panel_id && viewed.panel_id) {
    const panel = db.prepare('SELECT owner_user_id FROM panels WHERE id = ?').get(viewed.panel_id);
    return !!panel && panel.owner_user_id === actor.id;
  }
  return false;
}
function mainReturnUrl(req, hash) {
  const host = String((req && req.headers && req.headers.host) || '').toLowerCase().split(':')[0];
  const base = String(process.env.PANEL_BASE_DOMAIN || 'poloviral.com').toLowerCase();
  if (!host || host === base || host === 'www.' + base || host === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(host))
    return null;
  const site = String(process.env.SITE_URL || '').replace(/\/+$/, '');
  if (/^https?:\/\/[^/]+$/i.test(site)) return site + '/' + hash;
  return host.endsWith('.' + base) ? `https://${base}/${hash}` : null;
}
function originReturnTo(actor, frame, viewed, req = null) {
  const slug = frame.panelSlug || viewed.panel_slug || actor.panel_slug || '';
  if (actor.role === 'tenant_mini_admin') {
    return {
      path: slug ? `/panel/${slug}/` : '/',
      hash: frame.returnHash.startsWith('#/panel-admin') ? frame.returnHash : '#/panel-admin',
      panelSlug: slug,
    };
  }
  const hash = actor.role === 'customer'
    ? (frame.returnHash.startsWith('#/panel-admin')
      ? frame.returnHash
      : `#/panel-admin${slug ? `?slug=${encodeURIComponent(slug)}` : ''}`)
    : actor.role === 'admin' && frame.returnHash.startsWith('#/panel-admin')
      ? frame.returnHash
      : (frame.returnHash.startsWith('#/admin') ? frame.returnHash : '#/admin');
  return { path: '/', hash, panelSlug: slug, url: mainReturnUrl(req, hash) || undefined };
}
// Restore the immediate login-as origin. Used by both Return and Log
// out inside login-as: leaving the viewed customer must not log the
// actor out of PoloViral or drop him on that tenant's signup page.
function restoreOriginSession(req, res, viewed) {
  if (!viewed || !viewed.impersonated_by) return null;
  const stack = parseOriginStack(viewed.origin_stack);
  const legacy = stack.length === 0;
  const frame = legacy
    ? { userId: viewed.impersonated_by, impersonatedBy: null, panelSlug: viewed.panel_slug || '', returnHash: '' }
    : stack.pop();
  if (frame.userId !== viewed.impersonated_by)
    return { error: 'The account that started this view could not be verified — please sign in again on the main panel.', code: 'origin_unverified' };
  const actor = accountById(frame.userId);
  if (!originRelationValid(actor, viewed, frame))
    return { error: 'The account that started this view is no longer available — please sign in again.', code: 'origin_unavailable' };
  // A pre-origin-stack owner session cannot prove whether Gregory
  // signed in himself or the main admin was viewing as Gregory first.
  // Restoring a full Gregory session could bypass view-only, so that
  // one legacy case ends the view and sends him to main sign-in; every
  // login-as started after this fix carries the proof in its stack.
  if (legacy && actor.role === 'customer')
    return { error: 'This customer view was started before origin tracking, so it cannot safely return to the panel owner session. Sign in on the main PoloViral panel to continue as the owner.', code: 'origin_unknown', legacy: true };
  let originActor = null;
  if (frame.impersonatedBy) {
    originActor = accountById(frame.impersonatedBy);
    if (!originRelationValid(originActor, actor))
      return { error: 'The account that started this view could not be verified — please sign in again on the main panel.', code: 'origin_unverified' };
  }
  dropPresentedSession(req);
  startSession(res, actor.id, frame.impersonatedBy, stack, req);
  const returnTo = originReturnTo(actor, frame, viewed, req);
  const restoredUser = { ...actor, impersonated_by: frame.impersonatedBy,
    impersonated_by_role: originActor ? originActor.role : null };
  audit(actor.email, 'auth.return_to_origin', `${viewed.email} -> ${returnTo.path}${returnTo.hash}`);
  return {
    ok: true,
    restored: true,
    user: userWithOwnedPanels(restoredUser),
    returnTo,
    message: actor.role === 'customer'
      ? `Back on PoloViral as ${actor.email} — panel admin${frame.impersonatedBy ? ' (owner override)' : ''}.`
      : `Back in your ${actor.role.includes('mini') ? 'mini admin' : 'admin'} account (${actor.email}).`,
  };
}
function requireUser(req, res) {
  const u = currentUser(req);
  if (!u) { json(res, 401, { error: 'Please sign in' }); return null; }
  if (u.banned) { json(res, 403, { error: 'This account has been banned' }); return null; }
  if (u.role === 'mini_admin' && u.staff_disabled) { json(res, 403, { error: 'This employee account has been disabled by the admin' }); return null; }
  return u;
}
const isMiniAdmin = (u) => !!u && u.role === 'mini_admin';
// Mini-admin (employee) server allowlist. This is the ONLY surface an
// employee session can reach in Admin: services view/refresh/remove/
// import from EXISTING providers, users view-only, orders view/detail
// plus cancelling incorrect/stuck orders (provider-cancel-first,
// undelivered refund, who-cancelled = mini admin, audit-logged).
// Scoped customer help is also allowlisted: exact payment-email
// retrieve (main-panel accounts/orders only, sanitized) and
// temp-password reset help for regular main customers only.
// Everything else in /api/admin/* (provider keys/balances, profit,
// prices, settings, payments, funds, ban, refill, mark-paid,
// API controls, tickets, employees) is full-admin
// only, enforced here on the server — never by hiding UI buttons.
const MINI_ADMIN_ALLOWLIST = new Set([
  'GET /api/admin/mini/services-status',
  'POST /api/admin/orders/sync',
  'GET /api/admin/services',
  'POST /api/admin/services/update',
  'POST /api/admin/services/remove',
  'POST /api/admin/providers/sync',
  'POST /api/admin/providers/import',
  'GET /api/admin/users',
  'GET /api/admin/orders',
  'GET /api/admin/orders/detail',
  'GET /api/admin/orders/lookup',
  'POST /api/admin/orders/cancel',
  'POST /api/admin/users/login-as',
  'GET /api/admin/lookup',
  'POST /api/admin/users/reset-password-help',
]);
function miniAdminAllowed(req, pathname) {
  return MINI_ADMIN_ALLOWLIST.has(`${req.method} ${pathname}`);
}
function tempPassword() {
  // Shown to the admin ONCE at create/promote/reset; only its hash is
  // stored, and the employee must change it before any panel use.
  return 'PV-' + crypto.randomBytes(9).toString('base64url');
}
const loginFailures = new Map(); // email|ip -> {count, until}
setInterval(() => { // prune expired throttle entries (unbounded-map guard)
  const now = Date.now();
  for (const [k, v] of loginFailures) if ((v.until || 0) < now && now - (v.windowStart || 0) > 15 * 60 * 1000) loginFailures.delete(k);
}, 60000).unref();
function clientIp(req) {
  return (process.env.TRUST_PROXY === '1'
    ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '')
    || req.socket.remoteAddress || '';
}
function loginThrottleKey(req, email) {
  return `${email}|${clientIp(req)}`;
}
// Generic per-IP abuse brake (register / forgot / reseller-API auth):
// returns true when the caller is over `limit` hits in the window.
function ipRateLimited(req, bucket, limit, windowMs) {
  const key = `${bucket}|${clientIp(req)}`;
  const now = Date.now();
  const rec = loginFailures.get(key);
  if (rec && rec.until > now) return true;
  const cur = rec && now - rec.windowStart < windowMs ? rec : { count: 0, until: 0, windowStart: now };
  cur.count += 1;
  if (cur.count > limit) { cur.until = now + windowMs; cur.count = 0; cur.windowStart = now; loginFailures.set(key, cur); return true; }
  loginFailures.set(key, cur);
  return false;
}
function requireAdmin(req, res) {
  const u = requireUser(req, res);
  if (!u) return null;
  if (u.role !== 'admin') { json(res, 403, { error: 'Admin access required' }); return null; }
  return u;
}
// Login-as powers (owner rule, 2026-12-13): the MAIN ADMIN has full
// power, the PANEL OWNER has full power over his own panel's
// customers, and mini admins keep their narrower wallet-order-only
// power. Full power covers the viewed account's wallet/mass orders,
// checkout + checkout check/retry, add-funds deposits + deposit
// checks, order cancel, support tickets and reseller-API key
// generation/whitelist — always scoped to the viewed account and
// that account's own panel/processors, never the actor's wallet or
// another panel. Mini login-as remains wallet-order-only. Every
// login-as mutation is audit-logged under the ACTOR's identity (main
// admin, panel owner and mini are never mixed up; a nested
// main-admin -> owner -> customer action audits the main admin as
// ultimate actor, via the owner). Password/country changes stay
// blocked in login-as. /api/auth/return-to-admin swaps back.
const viewOnlyError = (action, byRole) => ({
  error: `View-only: you are signed in as this customer to inspect their account, so ${action} is disabled and their wallet will not be charged. Use "Return to ${String(byRole||'').includes('mini') ? 'mini admin' : byRole === 'customer' ? 'panel admin' : 'admin'}" to go back to your ${String(byRole||'').includes('mini') ? 'mini admin' : byRole === 'customer' ? 'panel admin' : 'admin'} account.`,
  code: 'view_only', viewOnly: true,
});
const impersonatedByMini = (u) => !!u && !!u.impersonated_by && (u.impersonated_by_role === 'mini_admin' || u.impersonated_by_role === 'tenant_mini_admin');
// Who is really acting in login-as, resolved from the database
// (never from client claims): main admin, the owner of the viewed
// customer's panel, or a mini admin scoped to that viewed account's
// panel. Anyone else impersonating (or a forged/stale/out-of-scope
// actor) gets null and stays view-only. `ultimate` is the person who
// started the chain, so a nested main-admin -> owner -> customer
// action is audited as the main admin acting via the owner —
// identities never blended.
function loginAsActor(u) {
  if (!u || !u.impersonated_by) return null;
  const actor = db.prepare('SELECT * FROM users WHERE id = ?').get(u.impersonated_by);
  if (!actor || actor.banned || actor.staff_disabled) return null;
  const ultimateId = ultimateActorId(u.id, u.impersonated_by, u.origin_stack);
  const ultimate = ultimateId === actor.id ? actor
    : db.prepare('SELECT * FROM users WHERE id = ?').get(ultimateId) || actor;
  if (u.role !== 'customer') return null;
  let kind = null; let label = null;
  if (actor.role === 'admin') { kind = 'main_admin'; label = 'Main admin'; }
  else if (actor.role === 'mini_admin' && !u.panel_id && !isPanelOwnerUser(u.id)) { kind = 'mini'; label = 'Mini admin'; }
  else if (actor.role === 'tenant_mini_admin' && u.panel_id && actor.panel_id === u.panel_id
    && !db.prepare('SELECT 1 FROM panels WHERE id = ? AND owner_user_id = ?').get(u.panel_id, u.id)) {
    kind = 'mini'; label = 'Mini admin';
  }
  else if (actor.role === 'customer' && u.panel_id
    && db.prepare('SELECT 1 FROM panels WHERE id = ? AND owner_user_id = ?').get(u.panel_id, actor.id)) {
    kind = 'owner'; label = 'Panel owner';
  }
  if (!kind) return null;
  const ultimateLabel = ultimate.role === 'admin' ? 'Main admin'
    : ultimate.role === 'mini_admin' || ultimate.role === 'tenant_mini_admin' ? 'Mini admin' : 'Panel owner';
  return { kind, label, actor, ultimate, ultimateLabel,
    ultimateKind: ultimate.role === 'admin' ? 'main_admin'
      : ultimate.role === 'mini_admin' || ultimate.role === 'tenant_mini_admin' ? 'mini' : 'owner',
    auditActor: ultimate.email,
    description: ultimate.id !== actor.id
      ? `${ultimateLabel} via ${label.toLowerCase()} ${actor.email}` : label };
}
const loginAsOrderActor = loginAsActor;
const canPlaceLoginAsWalletOrder = (u) => !!loginAsActor(u);
// Full login-as power is main-admin/owner only — mini admins never
// inherit checkout, deposits, cancel, tickets or API changes.
const loginAsFullPowerActor = (u) => {
  const actor = loginAsActor(u);
  return actor && actor.kind !== 'mini' ? actor : null;
};
const hasLoginAsFullPower = (u) => !!loginAsFullPowerActor(u);
// Audit a login-as mutation under the ultimate actor. Tenant actions
// use panel.* actions with the slug first in detail, so they appear
// in that reseller's activity log; main-panel actions stay main-only.
// Detail must never contain passwords, API keys or processor secrets.
function auditLoginAs(u, actor, verb, detail) {
  if (!u || !actor) return;
  const panel = u.panel_id
    ? db.prepare('SELECT slug FROM panels WHERE id = ?').get(u.panel_id) : null;
  const action = panel
    ? `panel.${actor.kind}_${verb}_for_user`
    : `${actor.kind}.login_as.${verb}`;
  audit(actor.auditActor, action,
    `${panel ? panel.slug + ' ' : ''}${actor.description} ${detail} for ${u.email}`);
}
function siteUrl(req) {
  if (process.env.SITE_URL) return process.env.SITE_URL.replace(/\/+$/, '') + '/';
  const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0];
  return `${proto}://${req.headers.host}/`;
}

// ---- Child reseller panels -------------------------------------------
// Tenant resolution is server-side: verified custom domain, then
// <slug>.<PANEL_BASE_DOMAIN|poloviral.com>, then the /panel/<slug>
// fallback signalled by the SPA (x-panel-slug). The slug is a public
// identifier, never a credential: every authenticated route also
// checks the session user's panel_id against the resolved tenant.
const PANEL_BASE_DOMAIN = String(process.env.PANEL_BASE_DOMAIN || 'poloviral.com').toLowerCase();
const RESERVED_SLUGS = new Set(['www','api','admin','app','mail','support','poloviral','panel','login','signup']);
function panelBySlug(slug){ return db.prepare('SELECT * FROM panels WHERE slug = ?').get(String(slug||'').toLowerCase()) || null; }
// Login-as distinction (owner rule): a reseller/panel-owner account is
// a main customer who owns a child panel — ONLY the main admin may
// log in as them (or as any customer). Mini admins (main or tenant)
// may log in as regular customers of their own panel only, never as
// a reseller/panel owner, tenant admin, or any admin/mini-admin
// staff account. Staff accounts are never impersonatable by anyone.
// Returns a denial reason string, or null when login-as is allowed.
const isPanelOwnerUser = (userId) => !!db.prepare('SELECT 1 FROM panels WHERE owner_user_id = ? LIMIT 1').get(userId);
// Child-panel orders belong to the panel customer, but PoloViral is
// the provider and the reseller paid wholesale from his main wallet:
// they reflect in the owner's PoloViral My Orders (labelled with his
// panel + customer) and in main-admin orders/search. Main mini admin
// stays main-panel only.
const ownedPanelIds = (userId) => db.prepare('SELECT id FROM panels WHERE owner_user_id = ?').all(userId).map((r) => r.id);
const visibleOrdersWhere = (user) => {
  const ids = user && !user.panel_id ? ownedPanelIds(user.id) : [];
  return ids.length
    ? { where: `(user_id = ? OR panel_id IN (${ids.map(() => '?').join(',')}))`, args: [user.id, ...ids], panelIds: ids }
    : { where: 'user_id = ?', args: [user.id], panelIds: [] };
};
// One child panel per owner. Auth responses carry the owned-panel
// summary immediately (login/register/me) so a returning reseller is
// recognised as "Manage my panel & earn" at once — never sent back
// through sign-up/panel creation to make a duplicate.
function ownedPanelSummaries(u) {
  if (!u || u.panel_id || (u.role !== 'customer' && u.role !== 'admin')) return [];
  return db.prepare('SELECT * FROM panels WHERE owner_user_id = ? ORDER BY id').all(u.id).map((panel) => ({
    slug: panel.slug, name: panel.name, suspended: !!panel.suspended,
    subdomain: `${panel.slug}.${PANEL_BASE_DOMAIN}`,
    customDomain: panel.domain_verified ? panel.custom_domain : null,
  }));
}
const userWithOwnedPanels = (u) => ({ ...safeUser(u), ownedPanels: ownedPanelSummaries(u) });
function loginAsBlockReason(actor, target, panel = null) {
  if (!actor || !target) return 'Account not found';
  if (target.id === actor.id) return 'You cannot log in as your own account';
  if (['admin', 'mini_admin', 'tenant_mini_admin'].includes(target.role))
    return 'Admin and mini admin accounts cannot be logged in as — only the main admin can log in as customers and resellers';
  if (target.role !== 'customer') return 'Only customer accounts can be logged in as';
  if (target.banned) return 'This account is banned — unban it before logging in as them';
  if (actor.role === 'mini_admin') {
    if (target.panel_id) return 'Mini admin cannot log in as a reseller panel customer — only the main admin can log in as everyone';
    if (isPanelOwnerUser(target.id)) return 'Mini admin cannot log in as a reseller (panel owner) account — only the main admin can log in as a reseller';
    return null;
  }
  if (actor.role === 'tenant_mini_admin') {
    if (panel && target.id === panel.owner_user_id) return 'Mini admin cannot log in as the panel admin (panel owner) — only regular customers of this panel';
    if (!panel || target.panel_id !== panel.id) return 'Mini admin can only log in as regular customers of this panel — never the panel admin, a reseller, or staff accounts';
    if (isPanelOwnerUser(target.id)) return 'Mini admin cannot log in as a reseller (panel owner) account';
    return null;
  }
  if (actor.role === 'admin') return null; // main admin: customers + resellers, everyone
  // Panel owner (tenant admin) via panel-admin: own panel customers only.
  if (panel) {
    if (target.id === panel.owner_user_id) return 'You cannot log in as your own panel admin account';
    if (target.panel_id !== panel.id) return 'Panel admin can only log in as customers of their own panel';
    if (isPanelOwnerUser(target.id)) return 'A reseller (panel owner) account cannot be logged in as from another panel';
    return null;
  }
  return 'Login-as is not available for this account';
}
function resolvePanel(req, url) {
  if (req._panel !== undefined) return req._panel;
  let panel = null;
  const host = String(req.headers.host || '').toLowerCase().split(':')[0].replace(/\.$/,'');
  if (host) panel = db.prepare('SELECT * FROM panels WHERE custom_domain = ? AND domain_verified = 1').get(host) || null;
  if (!panel && host.endsWith('.' + PANEL_BASE_DOMAIN)) {
    const slug = host.slice(0, -(PANEL_BASE_DOMAIN.length + 1));
    if (/^[a-z0-9-]{3,40}$/.test(slug) && !slug.includes('.')) panel = panelBySlug(slug);
  }
  if (!panel) {
    const slug = String(req.headers['x-panel-slug'] || (url && url.searchParams.get('panel')) || '').toLowerCase();
    if (/^[a-z0-9-]{3,40}$/.test(slug)) panel = panelBySlug(slug);
  }
  req._panel = panel;
  return panel;
}
function tenantIntent(req, url) {
  const host = String(req.headers.host || '').toLowerCase().split(':')[0].replace(/\.$/,'');
  if (host.endsWith('.' + PANEL_BASE_DOMAIN)) {
    const slug = host.slice(0, -(PANEL_BASE_DOMAIN.length + 1));
    if (slug && slug !== 'www' && !slug.includes('.')) return true;
  }
  const slug = String(req.headers['x-panel-slug'] || (url && url.searchParams.get('panel')) || '').trim();
  return Boolean(slug);
}
function panelPublic(panel) {
  if (!panel) return null;
  return { id: panel.id, slug: panel.slug, name: panel.name, logoText: panel.logo_text || panel.name,
    colorPrimary: panel.color_primary, colorAccent: panel.color_accent, suspended: !!panel.suspended,
    customDomain: panel.domain_verified ? panel.custom_domain : null, logoUrl: panel.logo_data ? `/panel-logo/${panel.slug}` : null, referralPercent: panel.referral_pct || 0,
    url: `/panel/${panel.slug}`, subdomain: `${panel.slug}.${PANEL_BASE_DOMAIN}` };
}
// ---- Employee sign-in details + shared Google origins -----------------
// A mini admin account is panel-scoped: creation/reset must always say
// WHERE to sign in (main panel vs this child panel), not just show a
// temp password. The path address works before wildcard DNS/custom
// domain propagation; subdomain/custom addresses are alternates.
function requestOrigin(req) {
  const proto = String((req && req.headers && req.headers['x-forwarded-proto']) || 'http').split(',')[0].trim() || 'http';
  const host = String((req && req.headers && req.headers.host) || '').trim();
  return host ? `${proto}://${host}` : '';
}
function mainSiteOrigin(req) {
  const site = String(process.env.SITE_URL || '').replace(/\/+$/, '');
  if (/^https?:\/\/[^/]+$/i.test(site)) return site;
  const host = String((req && req.headers && req.headers.host) || '').toLowerCase().split(':')[0].replace(/\.$/, '');
  if (host === PANEL_BASE_DOMAIN || host === 'www.' + PANEL_BASE_DOMAIN || host.endsWith('.' + PANEL_BASE_DOMAIN))
    return `https://${PANEL_BASE_DOMAIN}`;
  // A verified tenant custom domain is not the main origin; the
  // canonical main address is the base domain in production.
  if (host && db.prepare('SELECT 1 FROM panels WHERE custom_domain = ? AND domain_verified = 1').get(host))
    return `https://${PANEL_BASE_DOMAIN}`;
  return requestOrigin(req);
}
function employeeStatus(u) {
  if (!u || u.staff_disabled || u.banned) return 'disabled';
  return u.must_change_password ? 'waiting_first_sign_in' : 'active';
}
function employeeSignInDetails(req, panel, employee, tempPassword = '') {
  const email = String((employee && employee.email) || '').toLowerCase();
  const loginHash = `#/login?email=${encodeURIComponent(email)}`;
  const mainOrigin = mainSiteOrigin(req);
  let signInUrl; let alternateUrl = '';
  if (panel && panel.custom_domain && panel.domain_verified) {
    signInUrl = `https://${panel.custom_domain}/${loginHash}`;
    alternateUrl = `${mainOrigin}/panel/${panel.slug}/${loginHash}`;
  } else if (panel) {
    signInUrl = `${mainOrigin}/panel/${panel.slug}/${loginHash}`;
    alternateUrl = `https://${panel.slug}.${PANEL_BASE_DOMAIN}/${loginHash}`;
  } else {
    signInUrl = `${mainOrigin}/${loginHash}`;
  }
  const panelName = panel ? panel.name : getSetting('site_name', 'PoloViral');
  const instructions = [
    `Open the ${panelName} sign-in address below.`,
    'If you are already signed in as the owner/main admin on this browser, use a private/incognito window (or log out first) — employee credentials only work on their own panel.',
    tempPassword
      ? 'Sign in with the email and temporary password, then choose a new password. The mini admin panel opens after that change.'
      : 'Sign in with the email and the password set for this employee. A temporary password must be changed at first sign-in before the mini admin panel opens.',
  ];
  const copyText = [
    `${panelName} mini admin sign-in`,
    `Address: ${signInUrl}`,
    alternateUrl ? `Alternate address: ${alternateUrl}` : '',
    `Email: ${email}`,
    tempPassword ? `Temporary password: ${tempPassword}` : '',
    ...instructions,
  ].filter(Boolean).join('\n');
  return {
    panelId: panel ? panel.id : null,
    panelSlug: panel ? panel.slug : '',
    panelName,
    email,
    signInUrl,
    alternateUrl: alternateUrl || undefined,
    status: employeeStatus(employee),
    instructions,
    copyText,
  };
}
function employeeViewWithSignIn(req, panel, u, canTest = false) {
  return {
    id: u.id, email: u.email, name: u.name || '', role: u.role,
    staffDisabled: !!u.staff_disabled, banned: !!u.banned,
    mustChangePassword: !!u.must_change_password,
    status: employeeStatus(u), createdAt: u.created_at,
    canTest: !!canTest && !u.staff_disabled && !u.banned,
    signIn: employeeSignInDetails(req, panel, u),
    ...presenceFields(u),
  };
}
// One PoloViral Google OAuth app serves main + every child panel.
// The redirect URI registered in Google Cloud is always the canonical
// main root; the starting panel + validated return origin travel in
// the server-side OAuth state, so a child sign-in can never create or
// link a main-panel account (or another tenant's).
function googleRedirectUri(req) {
  return mainSiteOrigin(req).replace(/\/+$/, '') + '/';
}
function allowedGoogleReturnOrigin(req, panel, rawOrigin) {
  const canonical = mainSiteOrigin(req);
  let parsed;
  try { parsed = new URL(String(rawOrigin || '')); } catch (_) { return canonical; }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password)
    return canonical;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  const canonicalHost = (() => { try { return new URL(canonical).hostname.toLowerCase(); } catch (_) { return ''; } })();
  if (host === canonicalHost) return parsed.origin;
  if (panel && host === `${panel.slug}.${PANEL_BASE_DOMAIN}`) return parsed.origin;
  if (panel && panel.custom_domain && panel.domain_verified && host === String(panel.custom_domain).toLowerCase())
    return parsed.origin;
  return canonical;
}
function googleReturnDestination(req, panel, returnOrigin, hash) {
  const origin = String(returnOrigin || '').replace(/\/+$/, '');
  const canonicalHost = (() => { try { return new URL(mainSiteOrigin(req)).hostname.toLowerCase(); } catch (_) { return ''; } })();
  const returnHost = (() => { try { return new URL(origin).hostname.toLowerCase(); } catch (_) { return ''; } })();
  // Path tenants share the canonical host; subdomain/custom tenants
  // already carry the panel in the host, so no /panel/<slug> prefix.
  const prefix = panel && returnHost === canonicalHost ? `/panel/${panel.slug}/` : '/';
  return `${origin}${prefix}${hash}`;
}
function isServiceHiddenOnPanel(panelId, serviceId) {
  if (!panelId) return false;
  return !!db.prepare('SELECT 1 FROM panel_hidden_services WHERE panel_id = ? AND service_id = ?').get(panelId, serviceId);
}
const PANEL_HIDDEN_SQL = (panelId) => panelId
  ? `AND NOT EXISTS (SELECT 1 FROM panel_hidden_services phs WHERE phs.panel_id = ${Number(panelId)} AND phs.service_id = s.id)` : '';
function wholesaleMarkupPct(panel) {
  if (panel && panel.wholesale_markup_pct != null) return Number(panel.wholesale_markup_pct);
  const g = getSetting('reseller_wholesale_markup_pct','');
  return g === '' ? 30 : Number(g);
}
function wholesalePriceMicro(service, panel) {
  return Math.round(service.cost_usd_micro * (1 + wholesaleMarkupPct(panel)/100));
}
function tenantCountryMarkupPct(panel, countryCode) {
  if (!panel) return null;
  const row = db.prepare('SELECT markup_pct FROM country_markups WHERE panel_id = ? AND country = ?')
    .get(panel.id, String(countryCode||'').toUpperCase());
  return row ? Number(row.markup_pct) : null;
}
function tenantSellingPriceMicro(service, panel, countryCode) {
  const pct = tenantCountryMarkupPct(panel, countryCode);
  return Math.round(wholesalePriceMicro(service, panel) * (1 + (pct == null ? Number(panel.markup_pct) : pct)/100));
}
/**
 * Per-country profit %: the admin can set a markup for each country
 * individually (e.g. Kenya 20%, Ghana 30%, South Africa 50%). A country
 * with no row inherits the global %. Returns null when unset/unknown.
 */
function countryMarkupPct(countryCode) {
  const code = String(countryCode || '').toUpperCase();
  if (!fx.COUNTRIES.some((c) => c.code === code)) return null;
  const row = db.prepare('SELECT markup_pct FROM country_markups WHERE panel_id = 0 AND country = ?').get(code);
  return row ? Number(row.markup_pct) : null;
}
/**
 * Effective markup % for a service priced for a customer in
 * `countryCode`. Precedence (labelled in Admin → Prices & profit %):
 * manual price override > per-service % > per-category % >
 * per-country % > global %. The markup is applied exactly once, on the
 * USD-base provider cost; display conversion happens afterwards.
 */
// Per-category profit %, honouring a % set under a variant label
// ("FB Premium" for the merged "Premium" category) even before the
// next import/boot merge folds the duplicate rows together.
function categoryMarkupPct(categoryId) {
  const cat = db.prepare(`SELECT c.*, pl.name AS platform_name FROM categories c
    JOIN platforms pl ON pl.id = c.platform_id WHERE c.id = ?`).get(categoryId);
  if (!cat) return null;
  if (cat.markup_pct != null) return Number(cat.markup_pct);
  const canonical = smm.cleanCategory(cat.name, cat.platform_name);
  const donor = db.prepare('SELECT name, markup_pct FROM categories WHERE platform_id = ? AND id != ? AND markup_pct IS NOT NULL ORDER BY id')
    .all(cat.platform_id, cat.id)
    .find((r) => smm.cleanCategory(r.name, cat.platform_name) === canonical);
  return donor ? Number(donor.markup_pct) : null;
}
function effectiveMarkup(service, countryCode) {
  if (service.markup_pct != null) return { pct: Number(service.markup_pct), source: 'service' };
  const catPct = categoryMarkupPct(service.category_id);
  if (catPct != null) return { pct: catPct, source: 'category' };
  const countryPct = countryMarkupPct(countryCode);
  if (countryPct != null) return { pct: countryPct, source: 'country' };
  return { pct: Number(getSetting('global_markup_pct', '50')), source: 'global' };
}
function sellingPriceMicro(service, countryCode, panel = null) {
  if (panel) return tenantSellingPriceMicro(service, panel, countryCode);
  if (service.manual_price_micro != null) return service.manual_price_micro;
  const { pct } = effectiveMarkup(service, countryCode);
  return Math.round(service.cost_usd_micro * (1 + pct / 100));
}
const PV_LOCALES = new Set(['en-US','fr-FR','es-ES','pt-BR','de-DE','it-IT','nl-NL','pl-PL','ru-RU','uk-UA','tr-TR','ar-EG','fa-IR','ur-PK','hi-IN','bn-BD','id-ID','zh-CN','ja-JP','ko-KR','vi-VN','th-TH']);
function reqLocale(req) { const l = req && req.headers && req.headers['x-pv-locale']; return PV_LOCALES.has(l) ? l : 'en-US'; }
// A service is sellable ONLY if an order on it can actually dispatch:
// a real provider row that is active, has an API key and a usable API
// URL, and a non-blank provider service ID to send upstream. Anything
// else (seed/manual placeholder, key removed, provider deactivated)
// is hidden from customers and blocked at order time, so a paid order
// can never strand undispatched. Aliases: services s, providers pr.
const DISPATCHABLE_SQL = `pr.active = 1 AND trim(pr.api_key) <> ''
  AND (trim(pr.base_url) LIKE 'http://%' OR trim(pr.base_url) LIKE 'https://%')
  AND trim(s.provider_service_id) <> ''`;
// Starter/placeholder services (no provider service ID — the generic
// seed rows, never imported from a provider) are removed from EVERY
// list and count: customer catalogue/search/checkout and the reseller
// API already exclude them via DISPATCHABLE_SQL; the admin, mini-admin
// and panel-admin service lists, overview/mini service counts and
// margin warnings filter them with this too. The rows themselves stay
// in the DB so historical orders keep their service reference; they
// are simply never listed, counted or actionable. Real imported
// services that are inactive/keyless still list as Unavailable so the
// admin can fix/reactivate them. Alias: services s.
const NOT_STARTER_SQL = `trim(s.provider_service_id) <> ''`;
function providerDispatchable(provider, service) {
  return !!(provider && provider.active && String(provider.api_key || '').trim()
    && /^https?:\/\//i.test(String(provider.base_url || '').trim())
    && service && String(service.provider_service_id || '').trim());
}
function publicService(s, currency, countryCode, locale, panel = null) {
  const priceMicro = sellingPriceMicro(s, countryCode, panel);
  return fx.formatPrice(priceMicro, currency, locale).then((price) => ({
    id: s.id, name: s.name, price, priceMicro, pricePer: '1,000',
    min: s.min_qty, max: s.max_qty, type: s.type,
    // Catalogue rows are dispatchable-only (see DISPATCHABLE_SQL), so
    // this is the service's real sellable status, not a UI guess.
    status: 'live', statusLabel: 'Live', dispatchable: true,
    dripfeed: !!s.dripfeed, refill: false, cancel: !!s.cancel_supported,
  }));
}
function referralPercent() {
  // Owner-set referral is 10% (Ian changed it himself); only the unset
  // fresh-install default is 10 — a saved admin value always wins.
  const raw = getSetting('referral_percent', '');
  const value = raw === '' ? 10 : Number(raw);
  return Number.isFinite(value) && value >= 0 && value <= 50 ? value : 10;
}
function adjustBalance(userId, amountMicro, type, ref) {
  db.prepare('UPDATE users SET balance_micro = balance_micro + ? WHERE id = ?').run(amountMicro, userId);
  db.prepare('INSERT INTO ledger (user_id, type, amount_micro, ref) VALUES (?, ?, ?, ?)').run(userId, type, amountMicro, ref || '');
}


// ---------- automatic provider price sync --------------------------------
// Owner rule: "sometimes the provider may change prices and my panel
// would not update accurately causing a mismatch in profits or funds
// or loss ... automatically update everything related to the change
// to the final checkout of the customer and profit % in real time."
// Every connected provider is re-imported on a timer (default every
// 30 seconds — owner: "or even seconds would be better", to prevent
// losses from stale prices — admin-adjustable 10s–24h) and whenever
// the catalogue is loaded with stale
// data — no manual re-import needed. Because catalogue, charge box,
// sticky checkout and reseller API rates all price live from
// services.cost_usd_micro through the % layers, a synced cost change
// propagates everywhere immediately, markup applied once on the NEW
// cost. Locked in-flight checkouts keep their shown amount (the
// order_payments row is never repriced); placed orders keep their
// recorded cost, and dispatch records the ACTUAL cost at dispatch.
const SYNC_INTERVAL_DEFAULT_SECONDS = 30;
const SYNC_INTERVAL_MIN_SECONDS = 10;
const SYNC_INTERVAL_MAX_SECONDS = 86400; // 24h
function syncIntervalSeconds() {
  const n = Number(getSetting('provider_sync_interval_seconds', String(SYNC_INTERVAL_DEFAULT_SECONDS)));
  return Number.isFinite(n) && n >= SYNC_INTERVAL_MIN_SECONDS && n <= SYNC_INTERVAL_MAX_SECONDS
    ? Math.round(n) : SYNC_INTERVAL_DEFAULT_SECONDS;
}
/**
 * Loss protection: services whose selling price is at/below the
 * (possibly just-changed) provider cost under the cheapest pricing
 * layer that can apply. Manual overrides are the main risk (they do
 * not move when cost rises); a 0% layer is the other. Flagged loudly
 * in Admin instead of silently selling at a loss.
 */
function marginWarnings(providerId) {
  const rows = db.prepare(`SELECT s.*, c.markup_pct AS cat_markup FROM services s
    JOIN categories c ON c.id = s.category_id
    WHERE s.active = 1 AND s.removed = 0 AND ${NOT_STARTER_SQL} ${providerId ? 'AND s.provider_id = ?' : ''}`)
    .all(...(providerId ? [providerId] : []));
  const globalPct = Number(getSetting('global_markup_pct', '50'));
  const countryPcts = db.prepare('SELECT markup_pct FROM country_markups WHERE panel_id=0').all().map((r) => Number(r.markup_pct));
  const warnings = [];
  for (const s of rows) {
    let sellMicro; let reason;
    if (s.manual_price_micro != null) {
      sellMicro = s.manual_price_micro;
      reason = 'Manual price is at/below the current provider cost';
    } else {
      const catPct = categoryMarkupPct(s.category_id);
      const pct = s.markup_pct != null ? Number(s.markup_pct)
        : catPct != null ? catPct
        : Math.min(globalPct, ...countryPcts);
      sellMicro = Math.round(s.cost_usd_micro * (1 + pct / 100));
      reason = `Cheapest profit layer is ${pct}% — selling at/below cost`;
    }
    if (sellMicro <= s.cost_usd_micro) {
      warnings.push({ serviceId: s.id, providerServiceId: s.provider_service_id, name: s.name,
        costMicro: s.cost_usd_micro, sellMicro, reason });
    }
  }
  return warnings;
}
const syncInFlight = new Map(); // providerId -> Promise (dedupe concurrent syncs)
// Error backoff: at a 30s cadence a down/rate-limiting (429) provider
// must not be hammered. Consecutive automatic failures back off
// exponentially (interval × 2^failures, capped at 30 minutes); the
// first success clears it and the normal cadence resumes. Manual
// "Refresh now" bypasses the gate (admin's explicit choice) but still
// records success/failure here. In-memory only: a restart retries
// promptly, which is what you want after fixing a provider/key.
const syncBackoff = new Map(); // providerId -> { failures, nextRetryAt }
const SYNC_BACKOFF_CAP_MS = 30 * 60000;
function syncBackoffState(providerId) {
  const b = syncBackoff.get(providerId);
  if (!b) return null;
  return { failures: b.failures, nextRetryAt: new Date(b.nextRetryAt).toISOString(),
    active: Date.now() < b.nextRetryAt };
}
function syncProvider(provIn, source, actorEmail) {
  if (syncInFlight.has(provIn.id)) return syncInFlight.get(provIn.id);
  const prov = db.prepare('SELECT * FROM providers WHERE id = ?').get(provIn.id) || provIn;
  const run = (async () => {
    try {
      // Manual Refresh-all (main/tenant admin + mini) is a person
      // waiting on a button: bound a hanging provider to 10s, no
      // retries, so the aggregate answer lands promptly and other
      // providers (synced in parallel) are never held hostage.
      // Background sync keeps the longer budget for big catalogues.
      const manualRefresh = source === 'manual' || source === 'panel-refresh';
      const summary = await smm.importServices(prov,
        manualRefresh ? { timeoutMs: 10000, noRetry: true } : {});
      const warnings = marginWarnings(prov.id);
      summary.marginWarnings = warnings.slice(0, 50);
      summary.marginWarningCount = warnings.length;
      summary.syncedAt = new Date().toISOString();
      summary.source = source;
      db.prepare(`UPDATE providers SET last_sync_at = datetime('now'), last_sync_status = 'ok',
                  last_sync_summary = ?, last_sync_error = '' WHERE id = ?`)
        .run(JSON.stringify(summary), prov.id);
      audit(manualRefresh ? (actorEmail || 'admin') : 'system', 'provider.sync',
        `${prov.name} (${source}): ${summary.priceRises} rises, ${summary.priceFalls} falls, ` +
        `${summary.imported} new, ${summary.deactivated} hidden, ${warnings.length} margin warning(s)`);
      syncBackoff.delete(prov.id); // success: resume normal cadence
      return summary;
    } catch (e) {
      const failures = (syncBackoff.get(prov.id)?.failures || 0) + 1;
      const delayMs = Math.min(SYNC_BACKOFF_CAP_MS,
        syncIntervalSeconds() * 1000 * 2 ** failures);
      syncBackoff.set(prov.id, { failures, nextRetryAt: Date.now() + delayMs });
      db.prepare(`UPDATE providers SET last_sync_at = datetime('now'), last_sync_status = 'error',
                  last_sync_error = ? WHERE id = ?`).run(redactSecrets(e.message).slice(0, 300), prov.id);
      audit('system', 'provider.sync_failed', `${prov.name} (${source}): ${e.message}`);
      throw e;
    } finally {
      syncInFlight.delete(prov.id);
    }
  })();
  syncInFlight.set(prov.id, run);
  return run;
}
async function syncAllProviders(source, actorEmail) {
  const rows = db.prepare("SELECT * FROM providers WHERE active = 1 AND api_key != '' ORDER BY id").all();
  // Bounded-parallel, never sequential: one hanging/down provider must
  // not delay the others' price sync (a hanging services call retries
  // for ~60s; sequential sync-all made every later provider wait it
  // out). Results keep provider order.
  const out = new Array(rows.length);
  const queue = rows.map((prov, i) => ({ prov, i }));
  const workers = Array.from({ length: Math.min(5, queue.length) }, async () => {
    while (queue.length) {
      const { prov, i } = queue.shift();
      try { out[i] = { id: prov.id, name: prov.name, ok: true, summary: await syncProvider(prov, source, actorEmail) }; }
      catch (e) { out[i] = { id: prov.id, name: prov.name, ok: false, error: e.message }; }
    }
  });
  await Promise.all(workers);
  return out;
}
function providerSyncStale(prov) {
  const backoff = syncBackoff.get(prov.id);
  if (backoff && Date.now() < backoff.nextRetryAt) return false; // backing off
  if (!prov.last_sync_at) return true;
  const last = Date.parse(String(prov.last_sync_at).replace(' ', 'T') + 'Z');
  return !Number.isFinite(last) || (Date.now() - last) >= syncIntervalSeconds() * 1000;
}
/** Stale-check: kick off background sync for any stale provider. */
function maybeSyncStaleProviders(source) {
  const rows = db.prepare("SELECT * FROM providers WHERE active = 1 AND api_key != ''").all();
  for (const prov of rows) {
    if (providerSyncStale(prov) && !syncInFlight.has(prov.id)) {
      syncProvider(prov, source).catch(() => { /* recorded on the provider row */ });
    }
  }
}

// ---------- processor deposits (Paystack) ---------------------------------
// Saved gateway configs for one processor, e.g. every country row where
// the admin saved Paystack keys. Config values are server-side only.
function gatewayConfigs(method, panelId = null) {
  return (panelId == null ? db.prepare('SELECT panel_id, country, config FROM gateways WHERE method = ?').all(method) : db.prepare('SELECT panel_id, country, config FROM gateways WHERE method = ? AND panel_id = ?').all(method, panelId))
    .map((r) => ({ country: r.country, config: JSON.parse(r.config || '{}') }));
}
// Global payment aggregators (Paystack, pawaPay, Flutterwave,
// Pesapal, Stripe): one account saved once under the GLOBAL pseudo-country,
// shown to customers only where that processor can actually charge
// (Paystack joined 2026-12-11 — owner: it processes bank cards like
// the rest). A country's own saved keys always win over the global
// set; payments record the exact gateway_country they started with
// ('GLOBAL' included), so webhooks/verify bind to the right keys.
const GLOBAL_GATEWAY_COUNTRY = 'GLOBAL';
const GLOBAL_AGGREGATOR_IDS = ['paystack', 'pawapay', 'flutterwave', 'heleket', 'pesapal', 'stripe'];
const GLOBAL_AGGREGATOR_NAMES = GLOBAL_AGGREGATOR_IDS
  .map((id) => gatewaysLib.byId[id].name);
function processorConfigFor(method, country, panelId = 0) {
  const rows = gatewayConfigs(method, panelId).filter((r) => r.config.secret_key || r.config.api_token || r.config.payment_api_key);
  // Exact-country first: another country's saved keys must never be
  // used silently for this customer's checkout or availability
  // promise. The one exception is a global aggregator account the
  // admin deliberately saved once for all countries.
  return rows.find((r) => r.country === country)
    || (GLOBAL_AGGREGATOR_NAMES.includes(method)
      ? rows.find((r) => r.country === GLOBAL_GATEWAY_COUNTRY) || null
      : null);
}
function processorConfigExact(method, country, panelId = 0) {
  // Verify/webhook/check paths bind to the exact row recorded at
  // initiation (gateway_country, 'GLOBAL' included) — never fall back
  // to a different account's keys if that row was deleted/rotated.
  return gatewayConfigs(method, panelId)
    .filter((r) => r.config.secret_key || r.config.api_token || r.config.payment_api_key)
    .find((r) => r.country === country) || null;
}
function paystackConfigFor(country, panelId = 0) { return processorConfigFor('Paystack', country, panelId); }
function flutterwaveConfigFor(country, panelId = 0) { return processorConfigFor('Flutterwave', country, panelId); }
function pawapayConfigFor(country, panelId = 0) { return processorConfigFor('pawaPay', country, panelId); }
function heleketConfigFor(country, panelId = 0) { return processorConfigFor('Heleket Crypto', country, panelId); }
/** A processor counts as integrated only with ALL required keys saved. */
function processorConfigUsable(processorId, method, config) {
  if (!gatewaysLib.isIntegratedConfig(gatewaysLib.byId[processorId], method, config)) return false;
  // Junk-but-complete credentials are not integrated: a malformed
  // pawaPay token / Heleket key must never show customers a dead method.
  if (processorId === 'pawapay') return pawapay.isConfigured(config);
  if (processorId === 'heleket') return heleket.isConfigured(config);
  return true;
}
function processorIntegrated(processorId, method, country, panelId = 0) {
  const gw = processorConfigFor(method, country, panelId);
  return gw && gatewaysLib.isIntegratedConfig(gatewaysLib.byId[processorId], method, gw.config) ? gw : null;
}
function paystackIntegrated(country, panelId = 0) { return processorIntegrated('paystack', 'Paystack', country, panelId); }
function flutterwaveIntegrated(country, panelId = 0) { return processorIntegrated('flutterwave', 'Flutterwave', country, panelId); }
function pawapayIntegrated(country, panelId = 0) {
  const gw = processorIntegrated('pawapay', 'pawaPay', country, panelId);
  return gw && pawapay.isConfigured(gw.config) ? gw : null;
}
function heleketIntegrated(country, panelId = 0) {
  const gw = processorIntegrated('heleket', 'Heleket Crypto', country, panelId);
  return gw && heleket.isConfigured(gw.config) ? gw : null;
}
/**
 * Instant (automatic) checkout processors, in preference order.
 * Paystack first where it works (existing behaviour); Flutterwave
 * covers the currencies Paystack cannot charge — above all UGX, so
 * Uganda gets a working checkout instead of a dead end.
 */
const INSTANT_PROCESSORS = [
  { id: 'paystack', name: 'Paystack', lib: paystack, integrated: paystackIntegrated, configFor: (country, panelId = 0) => processorConfigExact('Paystack', country, panelId) },
  { id: 'flutterwave', name: 'Flutterwave', lib: flutterwave, integrated: flutterwaveIntegrated, configFor: (country, panelId = 0) => processorConfigExact('Flutterwave', country, panelId) },
  // pawaPay last: mobile money across Africa where cards cannot go;
  // country+currency pair gate applies (see checkoutProcessorFor).
  { id: 'pawapay', name: 'pawaPay', lib: pawapay, integrated: pawapayIntegrated, configFor: (country, panelId = 0) => processorConfigExact('pawaPay', country, panelId) },
  // Heleket last: global crypto fallback — USD invoice, coin chosen
  // on Heleket's page, works in every country/currency.
  { id: 'heleket', name: 'Heleket Crypto', lib: heleket, integrated: heleketIntegrated, configFor: (country, panelId = 0) => processorConfigExact('Heleket Crypto', country, panelId) },
];
const instantById = Object.fromEntries(INSTANT_PROCESSORS.map((x) => [x.id, x]));
/**
 * The instant processor that can actually take this checkout: keys
 * integrated for the country AND able to charge the currency
 * (integrated+capable rule). Returns { ...proc, gw } or null.
 */
function checkoutProcessorFor(country, currency, panelId = 0) {
  const cur = String(currency || '').toUpperCase();
  for (const proc of INSTANT_PROCESSORS) {
    const gw = proc.integrated(country, panelId);
    if (gw && (proc.id === 'heleket'
      || (proc.lib.SUPPORTED_CURRENCIES.includes(cur)
        && gatewaysLib.canProcessorServeCountry(proc.id, country, cur)))) return { ...proc, gw };
  }
  return null;
}
function checkoutAvailable(country, currency, panelId = 0) { return !!checkoutProcessorFor(country, currency, panelId); }
/**
 * CUSTOMER-VISIBLE PAYMENT METHODS = INTEGRATED **AND CAPABLE** ONLY.
 * Owner rule: "If payment processor cant work how its supposed it
 * should not be there because i dont want confusion to the user."
 * For one country, the methods a customer may see/choose:
 *  - a listed method whose processor has every required key saved in
 *    Admin for that country (no Daraja keys -> no M-Pesa shown) AND
 *    can actually charge that country's currency (Paystack keys under
 *    Uganda never show — Paystack cannot charge UGX), or
 *  - a processor the admin integrated for that country even if it is
 *    not in the country's default method list (e.g. Stripe for KE),
 *    subject to the same currency-capability check.
 * Nothing else is ever listed — no teasers, no dead buttons, no
 * checkout that cannot complete. Admin screens are unaffected (they
 * see everything, with a warning where keys cannot serve a currency).
 * Returns [{ method, processorId|null, instant }] — instant = the
 * panel credits automatically (Paystack/Flutterwave); others are admin-approved.
 */
function customerPaymentMethods(countryCode, panelId = 0) {
  const country = fx.countryByCode(countryCode);
  const rows = db.prepare('SELECT method, config FROM gateways WHERE country = ? AND panel_id = ?').all(country.code, panelId)
    .map((r) => ({ method: r.method, config: JSON.parse(r.config || '{}') }));
  const byMethod = new Map(rows.map((r) => [r.method, r.config]));
  const out = [];
  const representedProcessors = new Set();
  for (const { method, processorId } of gatewaysLib.methodsForCountry(country)) {
    if (processorId) {
      const proc = gatewaysLib.byId[processorId];
      const integrated = gatewaysLib.storedNames(proc)
        .some((sn) => processorConfigUsable(processorId, sn, byMethod.get(sn)));
      // Capability gate: integrated keys are not enough if the
      // processor cannot charge this country's currency.
      if (integrated && gatewaysLib.canMethodServe(method, processorId, country.currency)
        && gatewaysLib.canProcessorServeCountry(processorId, country.code, country.currency)) {
        out.push({ method, processorId, instant: !!instantById[processorId] });
        representedProcessors.add(processorId);
      }
    }
    // Methods with no verified processor are never listed: the
    // free-form entry that used to surface them was removed.
  }
  // Processors integrated for this country but not in its default list.
  for (const row of rows) {
    const proc = gatewaysLib.processorByStoredName(row.method);
    if (proc) {
      if (!representedProcessors.has(proc.id) && processorConfigUsable(proc.id, row.method, row.config)
        && gatewaysLib.canProcessorServeCountry(proc.id, country.code, country.currency)) {
        out.push({ method: proc.name, processorId: proc.id, instant: !!instantById[proc.id] });
        representedProcessors.add(proc.id);
      }
    }
    // Legacy free-form rows (method resolves to no verified processor)
    // are never shown to customers; Admin lists them with a warning
    // and a Remove button.
  }
  // Global aggregators saved once: shown only where the processor
  // can actually charge this country's currency, and never twice
  // when the country also has its own keys for it.
  const globalRows = db.prepare('SELECT method, config FROM gateways WHERE country = ? AND panel_id = ?')
    .all(GLOBAL_GATEWAY_COUNTRY, panelId)
    .map((r) => ({ method: r.method, config: JSON.parse(r.config || '{}') }));
  for (const row of globalRows) {
    const proc = gatewaysLib.processorByStoredName(row.method);
    if (!proc || !GLOBAL_AGGREGATOR_IDS.includes(proc.id)) continue;
    if (representedProcessors.has(proc.id)) continue;
    if (!processorConfigUsable(proc.id, row.method, row.config)) continue;
    if (!gatewaysLib.canProcessorServeCountry(proc.id, country.code, country.currency)) continue;
    out.push({ method: proc.name, processorId: proc.id, instant: !!instantById[proc.id] });
    representedProcessors.add(proc.id);
  }
  return out;
}
/**
 * Credit a pending deposit exactly once. The status flip is the claim:
 * only the caller whose UPDATE moves pending -> approved credits the
 * wallet, so a webhook, a verify-on-return and an admin approval racing
 * each other can never double-credit. Returns true if THIS call credited.
 */
function creditDepositOnce(deposit, source, allowRejected = false) {
  // Processor settlement may revive a deposit an admin rejected before a
  // delayed success arrived — the customer really paid, so the money must
  // land. Manual/admin approval remains pending-only.
  const claim = allowRejected
    ? db.prepare("UPDATE deposits SET status = 'approved' WHERE id = ? AND status IN ('pending', 'rejected')").run(deposit.id)
    : db.prepare("UPDATE deposits SET status = 'approved' WHERE id = ? AND status = 'pending'").run(deposit.id);
  if (!claim.changes) return false;
  adjustBalance(deposit.user_id, deposit.amount_micro, 'deposit',
    deposit.reference ? `${deposit.method || 'Processor'} ${deposit.reference}` : `deposit #${deposit.id}`);
  // Referral commission, paid automatically exactly once with the
  // deposit claim above (webhook/verify/admin races cannot double-pay):
  // the referrer earns referralPercent() of each approved deposit the
  // customer they brought makes, credited to their wallet. Banned
  // referrers earn nothing; very small deposits can round to zero.
  try {
    const owner = db.prepare('SELECT referred_by FROM users WHERE id = ?').get(deposit.user_id);
    const referrer = owner && owner.referred_by
      ? db.prepare('SELECT id, banned FROM users WHERE id = ? AND COALESCE(panel_id,0)=COALESCE(?,0)').get(owner.referred_by, deposit.panel_id || null) : null;
    if (referrer && !referrer.banned && referrer.id !== deposit.user_id) {
      const percent = deposit.panel_id ? ((db.prepare('SELECT referral_pct FROM panels WHERE id=?').get(deposit.panel_id)||{}).referral_pct || 0) : referralPercent();
      const commission = Math.round((deposit.amount_micro * percent) / 100);
      if (commission > 0) {
        adjustBalance(referrer.id, commission, 'referral',
          `${percent}% referral on ${deposit.reference || `deposit #${deposit.id}`}`);
        audit('referral', 'referral.credit', `user ${referrer.id} +${commission} micro on deposit #${deposit.id}`);
      }
    }
  } catch (e) {
    audit('referral', 'referral.credit_failed', `deposit #${deposit.id}: ${e.message}`);
  }
  audit(deposit.provider || 'paystack', 'deposit.credit', `#${deposit.id} ${deposit.reference || ''} via ${source}`);
  return true;
}
/**
 * Validate a processor-reported payment against the initiated deposit
 * and credit it. Amount (minor units) and currency must match exactly;
 * mismatches are rejected and logged, never credited.
 * Returns { outcome: 'credited'|'already'|'mismatch'|'unknown', ... }.
 */
function settleProcessorDeposit(reference, amountMinor, currency, source) {
  const deposit = db.prepare('SELECT * FROM deposits WHERE reference = ?').get(reference || '');
  if (!deposit) {
    audit('processor', 'deposit.unknown_reference', `${reference} via ${source}`);
    return { outcome: 'unknown' };
  }
  if (deposit.status === 'approved') return { outcome: 'already', deposit };
  if (Number(amountMinor) !== deposit.minor_amount || String(currency || '').toUpperCase() !== deposit.currency) {
    audit(deposit.provider || 'processor', 'deposit.mismatch',
      `#${deposit.id} ${reference}: processor reported ${amountMinor} ${currency}, initiated ${deposit.minor_amount} ${deposit.currency} via ${source} — NOT credited`);
    return { outcome: 'mismatch', deposit };
  }
  return { outcome: creditDepositOnce(deposit, source, true) ? 'credited' : 'already', deposit };
}

const settlePaystackDeposit = settleProcessorDeposit; // legacy name

// ---------- pay-for-this-order checkout (Paystack / Flutterwave) --------
// A customer whose wallet cannot cover an order (or a guest) checks out
// for the EXACT order amount instead of topping up first: the order is
// created pending-payment (wallet untouched, not dispatched), Paystack
// charges the locked minor-unit amount, and verified success marks the
// order paid and dispatches it exactly once. Failed/abandoned checkout
// closes the order cleanly as cancelled/unpaid with a one-tap retry.
function minorDisplay(currency, minor, locale) {
  // Zero-decimal currencies charge whole units — never show "UGX 6,212.00"
  // for an amount that will be charged as 6212.
  const zero = flutterwave.ZERO_DECIMAL_CURRENCIES.includes(String(currency || '').toUpperCase())
    || pawapay.ZERO_DECIMAL_CURRENCIES.includes(String(currency || '').toUpperCase());
  // Shown must equal charged exactly: whole-unit display only when the
  // locked minor amount really is whole (pawaPay rounds KES/NGN/TZS/CDF
  // to whole units before locking; Paystack/Flutterwave charge cents,
  // so KES 193.50 must never display as "KES 194").
  const dec = zero && Number(minor) % 100 === 0 ? 0 : 2;
  return `${currency} ${(minor / 100).toLocaleString(locale || 'en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec })}`;
}
function paystackCheckoutAvailable(country, currency, panelId = 0) {
  return !!paystackIntegrated(country, panelId) && paystack.SUPPORTED_CURRENCIES.includes(String(currency || '').toUpperCase());
}
/** Countries where an instant processor is actually connected: its
 *  per-country key rows that can charge that country's currency,
 *  plus — for a global aggregator set — every country whose currency
 *  it can charge. Country codes only, never keys. */
function instantCountries(method, processorId, panelId = 0) {
  const out = new Set();
  for (const r of gatewayConfigs(method, panelId)) {
    if (!processorConfigUsable(processorId, method, r.config)) continue;
    if (r.country === GLOBAL_GATEWAY_COUNTRY) {
      for (const c of fx.COUNTRIES) {
        if (gatewaysLib.canProcessorServeCountry(processorId, c.code, c.currency)) out.add(c.code);
      }
    } else if (gatewaysLib.canProcessorServeCountry(processorId, r.country, fx.countryByCode(r.country).currency)) {
      out.add(r.country);
    }
  }
  return [...out].sort();
}
/**
 * Create a payment attempt for an unpaid order and start instant
 * checkout with whichever processor can actually take it (Paystack
 * preferred, Flutterwave for UGX & co). The exact amount is locked
 * here: shown = charged = order charge (whole units for Flutterwave
 * zero-decimal currencies like UGX).
 */
async function startOrderCheckout(req, order, { country, currency, email }) {
  const proc = checkoutProcessorFor(country, currency, order.panel_id || 0);
  if (!proc) {
    const e = new Error('Instant checkout is not available for your country/currency yet — please add funds to your wallet first, then place the order.');
    e.checkoutUnavailable = true;
    throw e;
  }
  const gw = proc.gw;
  // Heleket invoices are USD-denominated (coin conversion on their
  // page): lock USD cents from the order's exact USD charge.
  const chargeCurrency = proc.id === 'heleket' ? 'USD' : currency;
  let minorAmount = proc.id === 'heleket'
    ? Math.round(order.charge_micro / 10000)
    : Math.round((await fx.fromUsdMicro(order.charge_micro, currency)) * 100);
  if (proc.id === 'flutterwave') minorAmount = flutterwave.roundMinor(currency, minorAmount);
  if (proc.id === 'pawapay') minorAmount = pawapay.roundMinor(currency, minorAmount);
  if (!(minorAmount > 0)) throw new Error('This order amount cannot be charged — please add funds instead.');
  // Below the processor's processable minimum the checkout can never
  // succeed (e.g. a KES 0.48 views order vs the KES 3.00 minimum) —
  // reject with the reason BEFORE creating a payment attempt, so the
  // customer gets an honest message instead of a dead checkout.
  const minMinor = proc.lib.minimumMinor(chargeCurrency);
  if (minorAmount < minMinor) {
    const e = new Error(`This order (${minorDisplay(chargeCurrency, minorAmount)}) is below the ${minorDisplay(chargeCurrency, minMinor)} minimum for checkout payment — increase the quantity, or add funds to your wallet and pay from your balance.`);
    e.belowMinimum = true;
    e.minimumMinor = minMinor;
    e.minimumDisplay = minorDisplay(chargeCurrency, minMinor);
    throw e;
  }
  const reference = `PVORD-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  // pawaPay depositId (UUIDv4) stored before initiation, as required.
  const providerReference = proc.id === 'pawapay' ? crypto.randomUUID() : '';
  const ins = db.prepare(`INSERT INTO order_payments (order_id, reference, provider, gateway_country, currency, minor_amount, payment_email, provider_reference)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(order.id, reference, proc.id, gw.country, chargeCurrency, minorAmount, email || '', providerReference);
  // The order carries the latest payment email too, so admin retrieval
  // by that email finds the order even before/without a payment row.
  if (email) db.prepare("UPDATE orders SET payment_email = ?, updated_at = datetime('now') WHERE id = ?").run(email, order.id);
  const payment = db.prepare('SELECT * FROM order_payments WHERE id = ?').get(ins.lastInsertRowid);
  try {
    let redirectUrl;
    if (proc.id === 'heleket') {
      const init = await heleket.initialize(gw.config, {
        amountMinor: minorAmount, reference, email, purpose: 'order',
        callbackUrl: siteUrl(req) + 'api/webhooks/heleket',
        returnUrl: `${siteUrl(req)}api/payments/heleket/callback?reference=${encodeURIComponent(reference)}`,
      });
      redirectUrl = init && init.link;
      if (!redirectUrl) throw new Error('Heleket did not return a checkout URL');
      if (init.uuid) db.prepare('UPDATE order_payments SET provider_reference = ? WHERE id = ?').run(init.uuid, payment.id);
    } else if (proc.id === 'pawapay') {
      const init = await pawapay.initialize(gw.config, {
        depositId: providerReference, amountMinor: minorAmount, currency,
        countryCode: country, reference, purpose: 'order',
        returnUrl: `${siteUrl(req)}api/payments/pawapay/callback?reference=${encodeURIComponent(reference)}`,
      });
      redirectUrl = init && init.link;
      if (!redirectUrl) throw new Error('pawaPay did not return a checkout URL');
    } else if (proc.id === 'flutterwave') {
      const init = await flutterwave.initialize(gw.config.secret_key, {
        email, amountMinor: minorAmount, currency, reference,
        redirectUrl: siteUrl(req) + 'api/payments/flutterwave/callback',
        meta: { order_id: order.id, order_code: order.code },
      });
      redirectUrl = init && init.link;
      if (!redirectUrl) throw new Error('Flutterwave did not return a checkout URL');
    } else {
      const init = await paystack.initialize(gw.config.secret_key, {
        email, amountMinor: minorAmount, currency, reference,
        callbackUrl: siteUrl(req) + 'api/payments/paystack/callback',
        metadata: { order_id: order.id, order_code: order.code },
      });
      redirectUrl = init && init.authorization_url;
      if (!redirectUrl) throw new Error('Paystack did not return a checkout URL');
    }
    audit(email, 'order.checkout_init', `${order.code} ${reference} ${minorDisplay(chargeCurrency, minorAmount)} via ${proc.name}`);
    return { redirectUrl, reference, minorAmount, chargeDisplay: minorDisplay(chargeCurrency, minorAmount), processor: proc.name, processorId: proc.id };
  } catch (e) {
    // Initialization failed: close this attempt (and the order, if no
    // other attempt is live) so nothing sits stranded as pending.
    closeFailedOrderPayment(payment, 'Checkout could not be started');
    audit(email, 'order.checkout_init_failed', `${order.code} ${reference}: ${e.message}`);
    throw e;
  }
}
/** Mark a payment attempt failed; close the order if nothing else is live. */
function closeFailedOrderPayment(payment, reason) {
  db.prepare("UPDATE order_payments SET status = 'failed', updated_at = datetime('now') WHERE id = ? AND status = 'pending'")
    .run(payment.id);
  const live = db.prepare("SELECT COUNT(*) c FROM order_payments WHERE order_id = ? AND status = 'pending'").get(payment.order_id).c;
  if (!live) {
    db.prepare(`UPDATE orders SET status = 'Cancelled', payment_state = 'unpaid', cancel_reason = ?,
                updated_at = datetime('now') WHERE id = ? AND payment_state = 'awaiting_payment'`)
      .run(reason || 'Payment not completed', payment.order_id);
  }
}
/**
 * Validate a processor-reported payment against the initiated order
 * checkout and settle it. The payment-row claim + order payment_state
 * claim are atomic (synchronous SQLite), so webhook, verify-on-return
 * and check-status racing each other dispatch exactly once and never
 * double-charge. A success arriving after abandonment revives the
 * order; a second successful payment for an already-paid order credits
 * the wallet instead of vanishing.
 */
async function settleOrderPayment(reference, amountMinor, currency, source) {
  const payment = db.prepare('SELECT * FROM order_payments WHERE reference = ?').get(reference || '');
  if (!payment) {
    audit('processor', 'order_payment.unknown_reference', `${reference} via ${source}`);
    return { outcome: 'unknown' };
  }
  let order = db.prepare('SELECT * FROM orders WHERE id = ?').get(payment.order_id);
  if (payment.status === 'paid') {
    if (order.payment_state === 'paid') order = await dispatchOrder(order); // recovery if dispatch never ran
    return { outcome: 'already', payment, order };
  }
  if (Number(amountMinor) !== payment.minor_amount || String(currency || '').toUpperCase() !== payment.currency) {
    audit(payment.provider || 'processor', 'order_payment.mismatch',
      `${order.code} ${reference}: processor reported ${amountMinor} ${currency}, initiated ${payment.minor_amount} ${payment.currency} via ${source} — NOT settled`);
    return { outcome: 'mismatch', payment, order };
  }
  const claim = db.prepare("UPDATE order_payments SET status = 'paid', updated_at = datetime('now') WHERE id = ? AND status IN ('pending', 'failed')")
    .run(payment.id);
  if (!claim.changes) return { outcome: 'already', payment, order: db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id) };
  const wasCancelled = order.status === 'Cancelled';
  const paidMicro = await fx.toUsdMicro(payment.minor_amount / 100, payment.currency);
  const orderClaim = db.prepare(`UPDATE orders SET payment_state = 'paid', paid_at = datetime('now'), paid_micro = ${paidMicro},
      status = ?, cancelled_by = ?, cancel_reason = ?, updated_at = datetime('now')
      WHERE id = ? AND payment_state IN ('awaiting_payment', 'unpaid')`)
    .run(wasCancelled ? 'Pending' : order.status, wasCancelled ? '' : order.cancelled_by,
         wasCancelled ? '' : order.cancel_reason, order.id);
  if (orderClaim.changes) {
    if (order.user_id) db.prepare('UPDATE users SET spent_micro = spent_micro + ? WHERE id = ?').run(paidMicro, order.user_id);
    audit(payment.provider || 'processor', 'order_payment.paid', `${order.code} ${reference} ${minorDisplay(payment.currency, payment.minor_amount)} via ${source}`);
    order = await dispatchOrder(db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id));
    return { outcome: 'paid', payment, order };
  }
  // Order was already paid another way and this payment also succeeded:
  // the customer really paid twice — credit the wallet, never strand it.
  if (order.user_id) {
    adjustBalance(order.user_id, paidMicro, 'refund', order.code);
    audit(payment.provider || 'processor', 'order_payment.duplicate_credited', `${order.code} ${reference} via ${source} — wallet credited`);
    return { outcome: 'duplicate_credited', payment, order };
  }
  db.prepare("UPDATE order_payments SET status = 'duplicate_refund_due', updated_at = datetime('now') WHERE id = ?").run(payment.id);
  audit(payment.provider || 'processor', 'order_payment.duplicate_guest', `${order.code} ${reference} via ${source} — guest duplicate needs manual refund`);
  return { outcome: 'duplicate', payment, order };
}
/**
 * Ask the payment's processor for its true state and settle/close
 * accordingly. The processor is whichever one the attempt was created
 * with (order_payments.provider) — a Flutterwave attempt is never
 * verified against Paystack or vice versa.
 */
async function verifyOrderPayment(reference, source, transactionId) {
  const payment = db.prepare('SELECT * FROM order_payments WHERE reference = ?').get(reference || '');
  if (!payment) return { state: 'unknown' };
  let order = db.prepare('SELECT * FROM orders WHERE id = ?').get(payment.order_id);
  if (payment.status === 'paid') {
    if (order.payment_state === 'paid') order = await dispatchOrder(order);
    return { state: 'success', payment, order };
  }
  const proc = instantById[payment.provider] || instantById.paystack;
  const gw = proc.configFor(payment.gateway_country || '', order.panel_id || 0);
  if (!gw) return { state: 'pending', payment, order };
  try {
    let status; let amountMinor; let currency;
    if (proc.id === 'heleket') {
      const tx = await heleket.checkPayment(gw.config, { uuid: payment.provider_reference || '', reference });
      if (!tx || String(tx.reference || '') !== reference) return { state: 'pending', payment, order };
      status = tx.status;
      amountMinor = tx.amountMinor;
      currency = tx.currency;
    } else if (proc.id === 'pawapay') {
      const tx = await pawapay.checkDeposit(gw.config, payment.provider_reference || '');
      if (!tx || tx.depositId !== (payment.provider_reference || '')) return { state: 'pending', payment, order };
      status = tx.status === 'COMPLETED' ? 'success' : tx.status === 'FAILED' ? 'failed' : 'pending';
      amountMinor = tx.amountMinor;
      currency = tx.currency;
    } else if (proc.id === 'flutterwave') {
      const tx = transactionId
        ? await flutterwave.verifyById(gw.config.secret_key, transactionId)
        : await flutterwave.verifyByReference(gw.config.secret_key, reference);
      if (!tx || String(tx.tx_ref || '') !== reference) return { state: 'pending', payment, order };
      status = String(tx.status || '').toLowerCase();
      amountMinor = flutterwave.txAmountMinor(tx);
      currency = tx.currency;
      if (status === 'successful') status = 'success';
      if (status === 'cancelled' || status === 'canceled') status = 'abandoned';
    } else {
      const tx = await paystack.verify(gw.config.secret_key, reference);
      if (!tx || String(tx.reference || '') !== reference) return { state: 'pending', payment, order };
      status = tx && tx.status;
      amountMinor = tx && tx.amount;
      currency = tx && tx.currency;
    }
    if (status === 'success') {
      const r = await settleOrderPayment(reference, amountMinor, currency, source);
      if (r.outcome === 'paid' || r.outcome === 'already' || r.outcome === 'duplicate_credited' || r.outcome === 'duplicate')
        return { state: 'success', payment, order: r.order };
      return { state: 'mismatch', payment, order: r.order };
    }
    if (status === 'failed' || status === 'abandoned') {
      closeFailedOrderPayment(payment, 'Payment not completed');
      return { state: 'failed', payment, order: db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id) };
    }
    return { state: 'pending', payment, order };
  } catch (e) {
    audit(proc.id, 'order_payment.verify_failed', `${reference}: ${e.message}`);
    return { state: 'pending', payment, order };
  }
}

// ---------- order status sync / cancel ----------------------------------
const STATUS_MAP = {
  pending: 'Pending', processing: 'In Progress', 'in progress': 'In Progress',
  inprogress: 'In Progress', completed: 'Completed', partial: 'Partial',
  canceled: 'Cancelled', cancelled: 'Cancelled', refunded: 'Refunded',
  error: 'Cancelled', fail: 'Cancelled', failed: 'Cancelled',
};
function refundFor(order, deliveredQty) {
  // Refund the undelivered portion of the charge. Only a PAID order can
  // refund: a pay-for-this-order checkout that was never paid must never
  // credit the wallet (that would mint money from an unpaid order).
  const total = order.quantity || 0;
  if (order.payment_state && order.payment_state !== 'paid') return 0;
  if (!order.charge_micro || total <= 0) return 0;
  let undelivered = total;
  if (deliveredQty != null && !Number.isNaN(deliveredQty)) undelivered = Math.min(total, Math.max(0, total - deliveredQty));
  if (order.status === 'Completed') undelivered = 0;
  const paidBase = order.paid_micro != null ? order.paid_micro : order.charge_micro;
  const due = Math.round((paidBase * undelivered) / total) - (order.refunded_micro || 0);
  if (due <= 0) return 0;
  // Atomic claim: concurrent syncs/cancels racing on the same stale row
  // must refund exactly once. Only the caller that moves refunded_micro
  // from the value it read gets to credit the wallet.
  const claim = db.prepare('UPDATE orders SET refunded_micro = refunded_micro + ? WHERE id = ? AND refunded_micro = ?')
    .run(due, order.id, order.refunded_micro || 0);
  if (!claim.changes) return 0;
  // Tenant order: reverse the undelivered wholesale portion to the
  // panel owner's MAIN wallet exactly once (own claim column).
  if (order.panel_id && order.wholesale_charged && order.wholesale_micro > 0) {
    const wDue = Math.round((order.wholesale_micro * undelivered) / total) - (order.wholesale_refunded_micro || 0);
    if (wDue > 0) {
      const wClaim = db.prepare('UPDATE orders SET wholesale_refunded_micro = wholesale_refunded_micro + ? WHERE id = ? AND wholesale_refunded_micro = ?')
        .run(wDue, order.id, order.wholesale_refunded_micro || 0);
      const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(order.panel_id);
      if (wClaim.changes && panel) adjustBalance(panel.owner_user_id, wDue, 'wholesale_refund', order.code);
    }
  }
  if (!order.user_id) {
    // Guest paid by checkout: no wallet to credit. Record the refund
    // DUE (refunded_micro reverses the revenue in profit reporting)
    // and audit it loudly so the owner refunds the payment email /
    // processor reference manually — never silently strand it.
    audit('system', 'order.refund_due_guest', `${order.code}: guest refund due ${due} micro — refund to ${order.payment_email || order.guest_email || 'payment email'} via processor`);
    return due;
  }
  adjustBalance(order.user_id, due, 'refund', order.code);
  db.prepare('UPDATE users SET spent_micro = MAX(0, spent_micro - ?) WHERE id = ?').run(due, order.user_id); // spent = net spending
  return due;
}
// Status-poll throttle (chaos round): My Orders synced up to 200 open
// orders SEQUENTIALLY, each poll retrying a dead provider for ~37s —
// the page could hang for hours, and every reload re-polled everything.
// List views now poll at most once per order per 30s, with bounded
// concurrency and a time budget; a failing provider backs off for all
// its orders. Single-order actions (cancel/track) still force fresh.
const orderSyncAt = new Map(); // orderId -> last poll attempt ms
const providerSyncFailAt = new Map(); // providerId -> last poll failure ms
// Non-enumerable internal marker: aggregate refresh buttons can count
// successful polls without exposing provider details in any response.
const markOrderSync = (order, ok) => {
  if (order && typeof order === 'object') {
    try { Object.defineProperty(order, '_providerSyncOk', { value: !!ok, enumerable: false, configurable: true }); } catch (_) {}
  }
  return order;
};
async function syncOrder(order, opts = {}) {
  if (!order.provider_order_id) return order;
  if (!opts.force) {
    const now = Date.now();
    if (now - (orderSyncAt.get(order.id) || 0) < 30000) return order;
    if (now - (providerSyncFailAt.get(order.provider_id) || 0) < 60000) return order;
  }
  orderSyncAt.set(order.id, Date.now());
  // Final states are never overwritten by a provider status poll: a
  // cancelled, refunded or completed order stays that way even if the
  // provider keeps reporting a stale "in progress" afterwards.
  if (['Cancelled', 'Refunded', 'Completed', 'Partial'].includes(order.status)) return order;
  const provider = db.prepare('SELECT * FROM providers WHERE id = ?').get(order.provider_id);
  if (!provider || !provider.api_key) return order;
  try {
    const out = await smm.providerPost(provider, { action: 'status', order: order.provider_order_id },
      opts.force ? { timeoutMs: 8000, noRetry: true } : { timeoutMs: 3000, noRetry: true });
    // One attempt either way: retrying a HANGING provider 3x made a
    // single track/cancel click wait ~26s (journey round).
    // The provider's own words, recorded for Admin next to PoloViral's
    // mapped status (with the check time below), so "has the provider
    // marked it completed and we haven't?" is answered on the order
    // itself. An error answer is recorded as such, never blanked.
    const raw = String(out.status || (out.error ? `Error: ${out.error}` : '')).slice(0, 300);
    const mapped = STATUS_MAP[String(out.status || '').trim().toLowerCase()] || order.status;
    // Strict count parsing: a garbage/negative provider value must
    // never be clamped/parsed into an invented count (e.g. initial 0).
    // Invalid/missing keeps the last honestly reported value (or null).
    const strictCount = (v) => {
      if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? v : null;
      if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
        const n = Number(v.trim());
        return Number.isSafeInteger(n) ? n : null;
      }
      return null;
    };
    const parsedRemains = strictCount(out.remains);
    let remains = parsedRemains == null ? order.remains : Math.min(order.quantity, parsedRemains);
    if (mapped === 'Completed') remains = 0; // completed = fully delivered, whatever stale/missing remains says
    const parsedStart = strictCount(out.start_count);
    // Initial count is immutable once set: the panel-captured real
    // count (read before dispatch) wins, otherwise the FIRST
    // start_count the provider reports — some providers later report
    // the CURRENT count as start_count, which would move the initial
    // and inflate the final (clarification must not drift). The
    // provider's own first number is kept separately for Admin.
    const start = order.start_count != null ? order.start_count : parsedStart;
    const startSource = order.start_count != null
      ? (order.start_count_source || null)
      : (parsedStart != null ? 'provider' : (order.start_count_source || null));
    const providerStart = order.provider_start_count != null
      ? order.provider_start_count : parsedStart;
    let cancelledBy = order.cancelled_by;
    if ((mapped === 'Cancelled' || mapped === 'Refunded') && !cancelledBy) cancelledBy = 'provider';
    // Conditional: a cancel that landed while the provider poll was in
    // flight (final state) must never be overwritten by this stale sync.
    const upd = db.prepare(`UPDATE orders SET status = ?, provider_status = ?, provider_status_checked_at = datetime('now'), remains = ?, start_count = ?,
                start_count_source = ?, provider_start_count = ?,
                cancelled_by = ?, updated_at = datetime('now') WHERE id = ?
                AND status NOT IN ('Cancelled', 'Refunded', 'Completed', 'Partial')`)
      .run(mapped, raw || order.provider_status || '', remains, start, startSource, providerStart, cancelledBy || '', order.id);
    const fresh = db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
    const syncOk = !out.error && !!STATUS_MAP[String(out.status || '').trim().toLowerCase()];
    if (!upd.changes) return markOrderSync(fresh, syncOk);
    if (mapped === 'Refunded') {
      refundFor(fresh, 0); // provider refunded: full charge back, whatever remains says
    } else if (mapped === 'Cancelled') {
      const delivered = remains != null && !Number.isNaN(remains) ? fresh.quantity - remains : 0;
      refundFor(fresh, delivered);
    } else if (mapped === 'Partial' && remains != null && !Number.isNaN(remains)) {
      // Partial = provider stopped part-way: refund the undelivered
      // portion (refundFor is idempotent via refunded_micro).
      refundFor(fresh, fresh.quantity - remains);
    }
    return markOrderSync(db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id), syncOk);
  } catch (_) {
    providerSyncFailAt.set(order.provider_id, Date.now());
    return markOrderSync(order, false); // provider unreachable — keep last known state
  }
}
/** Poll a list of orders: max 5 concurrent, ~8s budget, throttled. */
async function syncOrdersBounded(rows, opts = {}) {
  const deadline = Date.now() + (opts.budgetMs || 8000);
  const queue = [...rows];
  const syncOkById = new Map();
  const workers = Array.from({ length: Math.min(5, queue.length) }, async () => {
    while (queue.length && Date.now() < deadline) {
      const o = queue.shift();
      try {
        const synced = await syncOrder(o, opts);
        if (synced && synced._providerSyncOk !== undefined) syncOkById.set(o.id, !!synced._providerSyncOk);
      } catch (_) { syncOkById.set(o.id, false); }
    }
  });
  await Promise.all(workers);
  return rows.map((o) => markOrderSync(
    db.prepare('SELECT * FROM orders WHERE id = ?').get(o.id) || o,
    syncOkById.get(o.id)));
}
async function cancelOrder(order, byWho, actor, auditOverride = null) {
  const open = ['Pending', 'In Progress', 'Partial'];
  if (!open.includes(order.status)) return { ok: false, error: `Order is already ${order.status}` };
  // Refresh from the provider first: the refund is the undelivered
  // portion, so cancelling against a stale `remains` would over- or
  // under-refund. If the sync shows the order already finished or was
  // cancelled provider-side (refund handled by syncOrder), say so.
  if (order.provider_order_id) {
    order = await syncOrder(order, { force: true });
    if (!open.includes(order.status)) return { ok: false, error: `Order is already ${order.status}` };
  }
  const service = db.prepare('SELECT * FROM services WHERE id = ?').get(order.service_id);
  // Dispatched orders go through the provider's cancel first, where supported.
  if (order.provider_order_id) {
    if (!service || !service.cancel_supported) {
      return { ok: false, error: 'Provider does not allow cancelling this order', cancelSupported: false };
    }
    const provider = db.prepare('SELECT * FROM providers WHERE id = ?').get(order.provider_id);
    try {
      await smm.providerPost(provider, { action: 'cancel', order: order.provider_order_id });
    } catch (e) {
      return { ok: false, error: `Provider refused the cancellation: ${e.message}`, cancelSupported: true };
    }
  }
  // Cancelling an unpaid checkout order just closes it (payment_state
  // 'unpaid', no refund — nothing was paid). A late processor success
  // on one of its references still settles it (see settleOrderPayment).
  const claim = db.prepare(`UPDATE orders SET status = 'Cancelled', cancelled_by = ?,
              payment_state = CASE WHEN payment_state = 'awaiting_payment' THEN 'unpaid' ELSE payment_state END,
              updated_at = datetime('now') WHERE id = ? AND status IN ('Pending', 'In Progress', 'Partial')`)
    .run(byWho, order.id);
  if (!claim.changes) {
    const now = db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
    return { ok: false, error: `Order is already ${now ? now.status : 'gone'}` };
  }
  const fresh = db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
  const delivered = fresh.remains != null ? fresh.quantity - fresh.remains : 0;
  refundFor(fresh, order.provider_order_id ? delivered : 0);
  if (auditOverride) auditOverride(order);
  else audit(actor || byWho, byWho === 'mini admin' ? 'mini_admin.order.cancel' : 'order.cancel', `${order.code} cancelled by ${byWho}${actor && actor !== byWho ? ` (${actor})` : ''}`);
  return { ok: true, order: db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id) };
}
// ---------- refill (removed; historical status only) -----
// Owner rule: there is NO refill request option anywhere — not in
// My Orders, not in guest tracking, not on the main panel, not on
// child panels, not for mini admins/login-as, and not through the
// reseller API v2 `refill` action (denied in resellerApi below).
// Nothing is ever sent upstream. Historical refill rows stay
// readable: order views expose the latest refill status and the
// API `refill_status` action still answers for refills created
// before the removal.
function latestRefill(orderId) {
  return db.prepare('SELECT * FROM refills WHERE order_id = ? ORDER BY id DESC LIMIT 1').get(orderId);
}
const dispatchInFlight = new Map();
async function dispatchOrder(order) {
  // Concurrent settle paths (webhook + callback + check-status racing a
  // slow provider) must dispatch upstream exactly once: join the
  // in-flight dispatch instead of starting a second provider order.
  if (dispatchInFlight.has(order.id)) return dispatchInFlight.get(order.id);
  const run = dispatchOrderOnce(order).finally(() => dispatchInFlight.delete(order.id));
  dispatchInFlight.set(order.id, run);
  return run;
}
// Capture the target's real initial count ourselves, immediately
// before dispatch. Providers routinely report start_count 0, which
// made a 5-follower account show initial 0 -> final 10 instead of
// 5 -> 15. Where the real count is public and exact, the panel reads
// it (lib/initial-count.js) and that becomes the initial count; the
// provider's own start_count is stored separately and only fills the
// initial count when capture was not possible. Best-effort and
// once-only: the attempt is claimed atomically before fetching, so a
// retried dispatch never re-reads the count after delivery may have
// started, and a slow platform never fails a paid order.
async function captureInitialCountBeforeDispatch(order, service) {
  if (order.start_count != null || order.start_count_checked_at || order.provider_order_id) return;
  const claimed = db.prepare(`UPDATE orders SET start_count_checked_at = datetime('now'), updated_at = datetime('now')
      WHERE id = ? AND start_count IS NULL AND start_count_checked_at IS NULL AND provider_order_id = ''`)
    .run(order.id);
  if (!claimed.changes) return;
  const names = db.prepare(`SELECT pl.name AS platform_name, c.name AS category_name
      FROM services s JOIN platforms pl ON pl.id = s.platform_id
      JOIN categories c ON c.id = s.category_id WHERE s.id = ?`).get(service.id) || {};
  const kind = initialCount.kindInText(names.category_name)
    || initialCount.kindInText(service.name);
  const captured = await initialCount.captureInitialCount({
    platform: names.platform_name || '', kind, link: order.link,
  }).catch(() => null);
  if (captured == null) return;
  db.prepare(`UPDATE orders SET start_count = ?, start_count_source = 'panel',
      start_count_captured_at = datetime('now'), updated_at = datetime('now')
      WHERE id = ? AND start_count IS NULL`).run(captured, order.id);
}
async function dispatchOrderOnce(order) {
  // Never dispatch an unpaid checkout order, and never dispatch twice.
  if (order.payment_state && order.payment_state !== 'paid') return order;
  if (order.provider_order_id) return order;
  if (['Cancelled', 'Refunded', 'Completed'].includes(order.status)) return order;
  const provider = db.prepare('SELECT * FROM providers WHERE id = ?').get(order.provider_id);
  const service = db.prepare('SELECT * FROM services WHERE id = ?').get(order.service_id);
  if (!providerDispatchable(provider, service)) {
    // Paid but nowhere to dispatch (provider removed/keyless/inactive,
    // placeholder service): cancel + refund now. Sitting Pending with
    // the customer's money kept is the one outcome never allowed.
    const upd = db.prepare(`UPDATE orders SET status = 'Cancelled', cancelled_by = 'provider',
        cancel_reason = 'Service is not connected to a provider — order cancelled and refunded', updated_at = datetime('now')
        WHERE id = ? AND provider_order_id = '' AND status NOT IN ('Cancelled', 'Refunded', 'Completed')`).run(order.id);
    if (upd.changes) refundFor(db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id), 0);
    return db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
  }
  // Tenant dispatch: deduct wholesale from panel owner's MAIN wallet
  // atomically. Insufficient/suspended = cancel + refund tenant
  // customer; provider is never called and owner never goes negative.
  if (order.panel_id && !order.wholesale_charged) {
    const panel = db.prepare('SELECT * FROM panels WHERE id = ?').get(order.panel_id);
    let charged = false;
    if (panel && !panel.suspended) {
      const debit = db.prepare('UPDATE users SET balance_micro = balance_micro - ? WHERE id = ? AND balance_micro >= ?')
        .run(order.wholesale_micro, panel.owner_user_id, order.wholesale_micro);
      if (debit.changes) {
        const claim = db.prepare('UPDATE orders SET wholesale_charged = 1 WHERE id = ? AND wholesale_charged = 0').run(order.id);
        if (claim.changes) {
          db.prepare('INSERT INTO ledger (user_id,type,amount_micro,ref) VALUES (?,?,?,?)')
            .run(panel.owner_user_id,'wholesale_order',-order.wholesale_micro,order.code);
          charged = true; order.wholesale_charged = 1;
        } else {
          adjustBalance(panel.owner_user_id, order.wholesale_micro, 'wholesale_refund', order.code);
          charged = true;
        }
      }
    }
    if (!charged) {
      const upd = db.prepare(`UPDATE orders SET status='Cancelled', cancelled_by='provider',
        cancel_reason='This panel cannot complete the order right now — order cancelled and refunded', updated_at=datetime('now')
        WHERE id=? AND provider_order_id='' AND status NOT IN ('Cancelled','Refunded','Completed')`).run(order.id);
      if (upd.changes) refundFor(db.prepare('SELECT * FROM orders WHERE id=?').get(order.id),0);
      audit('system','panel.wholesale_insufficient',`${order.code} panel ${order.panel_id}`);
      return db.prepare('SELECT * FROM orders WHERE id=?').get(order.id);
    }
  }
  // Real initial count first, before anything is sent upstream.
  await captureInitialCountBeforeDispatch(order, service);
  try {
    // Drip-feed: stored quantity is the TOTAL (per-run x runs); the
    // provider expects quantity PER RUN, so divide back down — sending
    // the total with runs would make the provider deliver runs x total.
    const perRunQty = order.runs ? Math.round(order.quantity / order.runs) : order.quantity;
    const params = { action: 'add', service: service.provider_service_id, link: order.link, quantity: perRunQty };
    if (order.runs) { params.runs = order.runs; params.interval = order.interval_min || 60; }
    const out = await smm.providerPost(provider, params);
    // Garbage-shape guard: an object/negative/oversized "order id" is
    // not a dispatch — fall through to cancel+refund, never store
    // "[object Object]" as a provider order that can never sync.
    if (out && (typeof out.order === 'string' || typeof out.order === 'number')
        && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(String(out.order))) {
      // Record the ACTUAL provider cost at dispatch (prices may have
      // moved since placement); profit reporting uses actuals, and a
      // cost that rose above the locked charge flags negative margin.
      const actualCost = Math.round((service.cost_usd_micro * order.quantity) / 1000);
      const upd = db.prepare(`UPDATE orders SET provider_order_id = ?, status = 'In Progress', dispatch_cost_micro = ?, updated_at = datetime('now')
                              WHERE id = ? AND provider_order_id = '' AND status NOT IN ('Cancelled', 'Refunded', 'Completed')`)
        .run(String(out.order), actualCost, order.id);
      if (!upd.changes) {
        // Cancelled (and refunded) while dispatch was in flight: the
        // provider order exists upstream, so cancel it there too and
        // record it — never resurrect the local order.
        audit('system', 'order.dispatch_after_cancel', `${order.code}: provider order ${out.order} created after local cancel — cancelling upstream`);
        try { await smm.providerPost(provider, { action: 'cancel', order: String(out.order) }); } catch (_) {}
        db.prepare(`UPDATE orders SET provider_order_id = ? WHERE id = ? AND provider_order_id = ''`).run(String(out.order), order.id);
        return db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
      }
      if (actualCost > order.charge_micro)
        audit('system', 'order.negative_margin', `${order.code}: actual cost ${actualCost} > charge ${order.charge_micro} (USD micro)`);
    } else {
      // A reply with neither an order ID nor an error is a failed
      // dispatch — cancel + refund instead of stranding a paid order.
      throw new Error('Provider dispatch reply did not include an order ID');
    }
  } catch (e) {
    // A rejected dispatch is a failed order: cancel + refund so money is never stuck.
    const upd = db.prepare(`UPDATE orders SET status = 'Cancelled', cancelled_by = 'provider', cancel_reason = ?, updated_at = datetime('now')
                            WHERE id = ? AND status NOT IN ('Cancelled', 'Refunded', 'Completed')`)
      .run(redactSecrets(e.message).slice(0, 300), order.id);
    if (upd.changes) {
      const fresh = db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
      refundFor(fresh, 0);
    }
  }
  return db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
}
// Honest dispatch-rejection message: a provider rejection cancels +
// refunds the order, and that must reach the customer as an error
// naming the provider's reason and the refund — never a success-shaped
// "Order placed (Cancelled)" and never a generic failure. Returns null
// when the order was not provider-rejected.
async function dispatchRejectionMessage(order, currency) {
  if (!order || order.status !== 'Cancelled' || order.cancelled_by !== 'provider') return null;
  const reason = (scrubMiniText(order.cancel_reason || '', [order.provider_order_id]) || 'provider rejected the order').slice(0, 300);
  const refunded = order.refunded_micro || 0;
  const refundText = refunded > 0
    ? (order.user_id
      ? `${await fx.formatPrice(refunded, currency || 'USD')} refunded to your wallet`
      : `${await fx.formatPrice(refunded, currency || 'USD')} refund due to your payment method — support will send it to your payment email`)
    : 'no charge was kept';
  return `The provider could not accept this order: ${reason}. Order ${order.code} was cancelled and ${refundText}. Check the link and try again, or choose another service.`;
}

/**
 * Restart recovery: a paid order whose dispatch never completed
 * (server killed/restarted mid-dispatch, provider unreachable at
 * placement) sits Pending with no provider_order_id and nothing ever
 * retries it — the customer paid and gets nothing. Sweep those and
 * dispatch. Age-gated (default 90s) so a dispatch genuinely in flight
 * in this process is never doubled; dispatchOrder itself dedupes
 * concurrent calls and refuses cancelled/unpaid orders.
 */
async function recoverStrandedOrders(minAgeSeconds = 90) {
  const rows = db.prepare(`SELECT * FROM orders WHERE status = 'Pending' AND payment_state = 'paid'
    AND provider_order_id = '' AND created_at <= datetime('now', ?)
    ORDER BY id ASC LIMIT 50`).all(`-${Math.max(0, minAgeSeconds)} seconds`);
  let recovered = 0;
  for (const o of rows) {
    const after = await dispatchOrder(o);
    if (after && (after.provider_order_id || after.status === 'Cancelled')) recovered++;
  }
  if (recovered) audit('system', 'order.recovery_sweep', `${recovered} stranded paid order(s) dispatched/refunded`);
  return recovered;
}

// ---------- Google OAuth ---------------------------------------------------
function googleConfig() {
  return {
    enabled: getSetting('google_enabled', '0') === '1',
    clientId: getSetting('google_client_id', ''),
    clientSecret: getSetting('google_client_secret', ''),
  };
}
async function handleGoogleCallback(req, res, url) {
  const cfg = googleConfig();
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const st = state
    ? db.prepare("SELECT * FROM oauth_states WHERE state = ? AND created_at > datetime('now', '-10 minutes')").get(state)
    : null;
  const panel = st && st.panel_id
    ? db.prepare('SELECT * FROM panels WHERE id = ?').get(st.panel_id) || null
    : null;
  const returnOrigin = st
    ? allowedGoogleReturnOrigin(req, panel, st.return_origin || mainSiteOrigin(req))
    : mainSiteOrigin(req);
  const fail = (msg) => {
    res.writeHead(302, { Location: googleReturnDestination(req, panel, returnOrigin, `#/login?error=${encodeURIComponent(msg)}`), ...securityHeaders(req) });
    res.end();
  };
  if (!cfg.enabled || !cfg.clientId || !cfg.clientSecret) return fail('Google sign-in is not set up');
  const cookieState = parseCookies(req).pv_oauth;
  if (!st || !cookieState || cookieState !== state) return fail('Google sign-in session expired — try again');
  if (st.panel_id && !panel) return fail('This panel no longer exists — sign in on the main PoloViral panel instead');
  if (panel && panel.suspended) return fail('This panel is suspended');
  db.prepare('DELETE FROM oauth_states WHERE state = ?').run(state);
  const oauthCookieDomain = sessionCookieDomain(req);
  res.setHeader('Set-Cookie', oauthCookieDomain
    ? [`pv_oauth=; Path=/; HttpOnly; Max-Age=0${cookieSecure(req)}`, `pv_oauth=; Path=/; HttpOnly; Max-Age=0${cookieSecure(req)}${oauthCookieDomain}`]
    : `pv_oauth=; Path=/; HttpOnly; Max-Age=0${cookieSecure(req)}`);
  try {
    const redirectUri = st.redirect_uri || googleRedirectUri(req);
    const gFetch = (u, o) => fetch(u, { ...o, signal: AbortSignal.timeout(10000) }); // hanging Google must not hang sign-in
    const tokenRes = await gFetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code, client_id: cfg.clientId, client_secret: cfg.clientSecret,
        redirect_uri: redirectUri, grant_type: 'authorization_code',
      }),
    });
    const tok = await tokenRes.json();
    if (!tok.access_token) return fail('Google did not complete the sign-in');
    const infoRes = await gFetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${tok.access_token}` },
    });
    const info = await infoRes.json();
    if (!info.email || info.verified_email === false) return fail('Google account has no verified email');
    const email = String(info.email).toLowerCase();
    const panelId = panel ? panel.id : 0;
    let user = db.prepare('SELECT * FROM users WHERE email = ? AND COALESCE(panel_id,0)=?').get(email, panelId);
    if (!user && panel) { // owner exception, same as password login
      const owner = db.prepare('SELECT * FROM users WHERE id = ?').get(panel.owner_user_id);
      if (owner && owner.email.toLowerCase() === email && owner.role === 'customer') user = owner;
    }
    if (!user) {
      const elsewhere = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      if (elsewhere) {
        const correctPanel = elsewhere.panel_id
          ? db.prepare('SELECT * FROM panels WHERE id = ?').get(elsewhere.panel_id) : null;
        const details = employeeSignInDetails(req, correctPanel, elsewhere);
        return fail(`This Google account belongs to ${correctPanel ? correctPanel.name : 'the main PoloViral panel'} — sign in there instead: ${details.signInUrl}`);
      }
    }
    if (user) {
      if (user.banned) return fail('This account has been banned');
      if ((user.role === 'mini_admin' || user.role === 'tenant_mini_admin') && user.staff_disabled)
        return fail('This employee account has been disabled by the admin');
      if (user.google_id && info.id && user.google_id !== info.id)
        return fail('This account is linked to a different Google account');
      // Google must never become a way around a temporary password:
      // an unlinked account still waiting for its first password
      // change signs in with the temp password first. An already
      // linked account may use Google, but the forced change still
      // gates the panel after sign-in.
      if (user.must_change_password && !user.google_id)
        return fail('Sign in with your temporary password and choose a new password first — Google can be used after that');
      if (!user.google_id && info.id)
        db.prepare('UPDATE users SET google_id = ? WHERE id = ?').run(info.id, user.id);
    } else {
      const count = panel ? 1 : db.prepare('SELECT COUNT(*) c FROM users WHERE panel_id IS NULL').get().c;
      const refOk = st.referred_by
        ? db.prepare('SELECT id FROM users WHERE id=? AND COALESCE(panel_id,0)=?').get(st.referred_by, panelId)
        : null;
      const ins = db.prepare(`INSERT INTO users (email, name, role, google_id, referred_by, panel_id) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(email, info.name || '', count === 0 ? 'admin' : 'customer', info.id || '', refOk ? refOk.id : null, panel ? panel.id : null);
      user = db.prepare('SELECT * FROM users WHERE id = ?').get(ins.lastInsertRowid);
    }
    audit(user.email, 'auth.google_login', `${panel ? panel.slug : 'main'} ${user.role}${user.must_change_password ? ' temp password — change required' : ''}`);
    const destHash = (user.role === 'tenant_mini_admin' || (panel && user.id === panel.owner_user_id)) ? '#/panel-admin'
      : (user.role === 'admin' || user.role === 'mini_admin') ? '#/admin' : '#/dashboard';
    const destination = googleReturnDestination(req, panel, returnOrigin, destHash);
    const returnHost = (() => { try { return new URL(returnOrigin).hostname.toLowerCase(); } catch (_) { return ''; } })();
    const callbackHost = String(req.headers.host || '').toLowerCase().split(':')[0];
    const sharedCookieHost = returnHost === callbackHost
      || (returnHost.endsWith('.' + PANEL_BASE_DOMAIN) && callbackHost === PANEL_BASE_DOMAIN)
      || (callbackHost.endsWith('.' + PANEL_BASE_DOMAIN) && returnHost === PANEL_BASE_DOMAIN);
    if (!sharedCookieHost) {
      // Verified custom domain: the canonical callback cannot set a
      // session cookie for that domain. Hand over with a one-time,
      // two-minute token in the URL fragment (never sent to a server
      // or logged as a query string); only its hash is stored and the
      // tenant host exchanges it once for its own session cookie.
      const handoff = crypto.randomBytes(32).toString('hex');
      db.prepare("DELETE FROM oauth_handoffs WHERE expires_at <= datetime('now')").run();
      db.prepare(`INSERT INTO oauth_handoffs (token_hash, user_id, panel_id, expires_at)
                  VALUES (?, ?, ?, datetime('now', '+2 minutes'))`)
        .run(sessionHash(handoff), user.id, panel ? panel.id : null);
      res.writeHead(302, { Location: `${returnOrigin}/#/google-handoff?token=${handoff}&dest=${encodeURIComponent(destHash)}` });
      res.end();
      return;
    }
    dropPresentedSession(req);
    startSession(res, user.id, null, [], req);
    res.writeHead(302, { Location: destination });
    res.end();
  } catch (e) {
    fail('Google sign-in failed: ' + e.message);
  }
}

// ---------- Reseller API (SMM API v2) --------------------------------------
// PoloViral acting as a provider: POST /api/v2 with form fields
// key + action (services|balance|add|status|multi-status|refill|
// refill_status|cancel). `refill` is denied (owner rule, as in the
// shop); `refill_status` stays readable for historical refills. Errors follow the v2 convention: HTTP 200 with
// a JSON body of { "error": "..." }.
const V2_STATUS = {
  'Pending': 'Pending', 'In Progress': 'In progress', 'Completed': 'Completed',
  'Partial': 'Partial', 'Cancelled': 'Canceled', 'Refunded': 'Refunded',
};
function usdStr(microVal) {
  let s = ((Number(microVal) || 0) / 1e6).toFixed(6); // cheap views rate <$0.0001 — 4dp rendered them 0.00
  s = s.replace(/0+$/, '').replace(/\.$/, '');
  if (!s.includes('.')) s += '.00';
  else if (s.split('.')[1].length === 1) s += '0';
  return s;
}
function v2Error(res, message) { return json(res, 200, { error: message }); }
function findApiOrder(user, ref) {
  const s = String(ref || '').trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return db.prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?').get(Number(s), user.id) || null;
  return db.prepare('SELECT * FROM orders WHERE code = ? AND user_id = ?').get(s, user.id) || null;
}
async function v2StatusObject(order) {
  const fresh = await syncOrder(order, { force: true });
  return {
    charge: usdStr(fresh.charge_micro),
    // Honest counts: unknown is empty, never invented as 0.
    start_count: fresh.start_count != null ? String(fresh.start_count) : '',
    status: V2_STATUS[fresh.status] || fresh.status,
    remains: fresh.remains != null ? String(fresh.remains) : '',
    currency: 'USD',
  };
}
async function resellerApi(req, res) {
  const v2body = await readBody(req);
  if (req._bodyTooLarge) return v2Error(res, 'Request too large');
  const params = { ...Object.fromEntries(new URL(req.url, 'http://x').searchParams), ...v2body };
  const auth = apikeys.authenticateKey(isStr(params.key) ? params.key : '');
  if (auth.error) {
    if (ipRateLimited(req, 'apiv2auth', 60, 15 * 60 * 1000)) return v2Error(res, 'Too many failed API requests — wait a few minutes and try again');
    return v2Error(res, auth.error);
  }
  const { user, keyRow } = auth;
  if (user.role === 'mini_admin' || user.role === 'tenant_mini_admin' || user.staff_disabled || user.must_change_password)
    return v2Error(res, 'API access is not available for this account');
  if (!apikeys.ipAllowed(req, keyRow.ip_whitelist)) return v2Error(res, 'IP not whitelisted for this API key');
  apikeys.touchKey(user.id);
  const action = isStr(params.action) ? params.action.trim().toLowerCase() : '';

  if (action === 'balance') {
    const fresh = db.prepare('SELECT balance_micro FROM users WHERE id = ?').get(user.id);
    return json(res, 200, { balance: usdStr(fresh.balance_micro), currency: 'USD' });
  }
  if (action === 'services') {
    const rows = db.prepare(`
      SELECT s.*, c.name AS category_name, pl.name AS platform_name FROM services s
      JOIN categories c ON c.id = s.category_id JOIN platforms pl ON pl.id = s.platform_id
      JOIN providers pr ON pr.id = s.provider_id
      WHERE s.active = 1 AND s.removed = 0 AND ${DISPATCHABLE_SQL} ${PANEL_HIDDEN_SQL(user.panel_id || 0)} ORDER BY pl.sort, c.name, s.cost_usd_micro`).all();
    // Reseller API prices use the reseller's own account country %.
    return json(res, 200, rows.map((s) => ({
      service: String(s.id), name: user.panel_id ? (scrubMiniText(s.name) || 'Service') : s.name, type: s.type || 'Default',
      category: `${s.platform_name} - ${s.category_name}`,
      rate: usdStr(sellingPriceMicro(s, user.country, user.panel_id ? db.prepare('SELECT * FROM panels WHERE id=?').get(user.panel_id) : null)), min: String(s.min_qty), max: String(s.max_qty),
      dripfeed: !!s.dripfeed, refill: false, cancel: !!s.cancel_supported,
    })));
  }
  if (action === 'add') {
    const service = db.prepare(`SELECT s.*, pr.name AS provider_name FROM services s JOIN providers pr ON pr.id = s.provider_id
                                 WHERE s.id = ? AND s.active = 1 AND s.removed = 0 AND ${DISPATCHABLE_SQL}`).get(strictInt(params.service));
    if (!service || isServiceHiddenOnPanel(user.panel_id || 0, service.id)) return v2Error(res, 'Invalid service');
    const link = String(params.link || '').trim();
    if (!validLink(params.link)) return v2Error(res, 'Invalid link');
    const quantity = strictInt(params.quantity);
    if (!quantity || quantity < service.min_qty || quantity > service.max_qty)
      return v2Error(res, `Quantity must be between ${service.min_qty} and ${service.max_qty}`);
    const r = await createSingleOrder(user, service, {
      link, quantity, runs: params.runs, interval: params.interval, source: 'api',
      country: user.country, // reseller account country %
    });
    if (r.error) return v2Error(res, r.error === 'Insufficient wallet balance' ? 'Insufficient funds' : r.error);
    const rejection = await dispatchRejectionMessage(r.order, 'USD');
    if (rejection) return v2Error(res, rejection);
    audit(user.email, 'api.order.add', `${r.order.code} via reseller API`);
    return json(res, 200, { order: r.order.id });
  }
  if (action === 'status' || action === 'multi-status' || action === 'multi_status') {
    const multi = action !== 'status' || (isStr(params.orders) && params.orders.includes(',')) || (isStr(params.order) && params.order.includes(','));
    if (multi) {
      const ids = (isStr(params.orders) ? params.orders : isStr(params.order) ? params.order : '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 100);
      if (!ids.length) return v2Error(res, 'Incorrect order ID');
      const out = {};
      for (const idRef of ids) {
        const order = findApiOrder(user, idRef);
        out[idRef] = order ? await v2StatusObject(order) : { error: 'Incorrect order ID' };
      }
      return json(res, 200, out);
    }
    const order = findApiOrder(user, params.order);
    if (!order) return v2Error(res, 'Incorrect order ID');
    return json(res, 200, await v2StatusObject(order));
  }
  if (action === 'cancel') {
    // Standard API v2 panels send orders=<csv>; older clients send
    // order=<id>. Accept both, cancel each of the caller's own orders.
    const ids = String(params.orders || params.order || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (!ids.length) return v2Error(res, 'Incorrect order ID');
    if (ids.length === 1 && params.orders === undefined) {
      const order = findApiOrder(user, ids[0]);
      if (!order) return v2Error(res, 'Incorrect order ID');
      const r = await cancelOrder(order, 'customer');
      if (!r.ok) return v2Error(res, scrubMiniText(r.error || '') || 'Cancellation could not be confirmed');
      return json(res, 200, { status: 'success' });
    }
    const out = [];
    for (const id of ids.slice(0, 100)) {
      const order = findApiOrder(user, id);
      if (!order) { out.push({ order: Number(id) || id, cancel: { error: 'Incorrect order ID' } }); continue; }
      const r = await cancelOrder(order, 'customer');
      out.push(r.ok ? { order: order.id, cancel: 1 }
        : { order: order.id, cancel: { error: scrubMiniText(r.error || '') || 'Cancellation could not be confirmed' } });
    }
    return json(res, 200, out);
  }
  if (action === 'refill') {
    // Denied like the shop (main + child panels): no order lookup,
    // no refill row, nothing sent upstream. Historical refills
    // remain readable via refill_status below.
    return v2Error(res, 'Refill requests are not available');
  }
  if (action === 'refill_status') {
    const refill = db.prepare('SELECT * FROM refills WHERE id = ? AND user_id = ?').get(strictInt(params.refill), user.id);
    if (!refill) return v2Error(res, 'Incorrect refill ID');
    const provider = db.prepare('SELECT * FROM providers WHERE id = ?').get(refill.provider_id);
    if (provider && provider.api_key && refill.provider_refill_id) {
      try {
        const out = await smm.providerPost(provider, { action: 'refill_status', refill: refill.provider_refill_id });
        const raw = String(out.status || '');
        const mapped = STATUS_MAP[raw.trim().toLowerCase()];
        const v2 = mapped ? (V2_STATUS[mapped] || mapped) : raw;
        if (v2 && v2 !== refill.status) {
          db.prepare("UPDATE refills SET status = ?, updated_at = datetime('now') WHERE id = ?").run(v2, refill.id);
          refill.status = v2;
        }
      } catch (_) { /* provider unreachable — return last known state */ }
    }
    return json(res, 200, { status: refill.status });
  }
  return v2Error(res, 'Invalid action');
}

// ---------- Paystack webhook + callback ------------------------------------
async function paystackWebhook(req, res, body) {
  const refPre = String((body && body.data && body.data.reference) || '');
  const panelRow = db.prepare('SELECT o.panel_id FROM order_payments op JOIN orders o ON o.id=op.order_id WHERE op.reference=?').get(refPre)
    || db.prepare('SELECT panel_id FROM deposits WHERE reference=?').get(refPre);
  const configs = gatewayConfigs('Paystack', panelRow ? (panelRow.panel_id || 0) : 0).filter((r) => r.config.secret_key);
  if (!configs.length) return json(res, 401, { error: 'Paystack is not configured' });
  // Bind the delivery to the country whose keys started this payment:
  // a webhook signed with another country's keys must not settle it.
  const ref0 = String((body && body.data && body.data.reference) || '');
  const row0 = db.prepare('SELECT gateway_country FROM order_payments WHERE reference = ?').get(ref0)
    || db.prepare('SELECT gateway_country FROM deposits WHERE reference = ?').get(ref0);
  const eligible = row0 && row0.gateway_country ? configs.filter((r) => r.country === row0.gateway_country) : configs;
  const matched = eligible.find((r) => paystack.verifyWebhookSignature(r.config, req.headers, req._rawBody || Buffer.alloc(0)));
  if (!matched) {
    audit('paystack', 'webhook.bad_signature', `event=${body && body.event || '?'} rejected`);
    return json(res, 401, { error: 'Invalid signature' });
  }
  const event = String((body && body.event) || '');
  if (event !== 'charge.success') return json(res, 200, { ok: true, received: true, ignored: event || 'unknown event' });
  const data = (body && body.data) || {};
  if (data.status && data.status !== 'success') return json(res, 200, { ok: true, received: true, ignored: `status ${data.status}` });
  // A reference is either a wallet deposit (PVDEP-…) or a
  // pay-for-this-order checkout (PVORD-…); settle whichever it is.
  const isOrderPayment = !!db.prepare('SELECT id FROM order_payments WHERE reference = ?').get(data.reference || '');
  const r = isOrderPayment
    ? await settleOrderPayment(data.reference, data.amount, data.currency, 'webhook')
    : settlePaystackDeposit(data.reference, data.amount, data.currency, 'webhook');
  if (r.outcome === 'mismatch') return json(res, 400, { error: 'Amount/currency does not match the initiated payment — not credited' });
  // credited/paid / already (replay) / unknown reference: acknowledge so
  // Paystack stops retrying; money moved at most once.
  return json(res, 200, { ok: true, received: true, outcome: r.outcome });
}

async function paystackCallback(req, res, url) {
  const reference = (url.searchParams.get('reference') || url.searchParams.get('trxref') || '').trim();
  const land = (state) => { res.writeHead(302, { Location: `/#/dashboard?tab=wallet&deposit=${state}`, 'Cache-Control': 'no-store' }); res.end(); };
  if (!reference) return land('failed');
  // Pay-for-this-order checkout return: verify server-side, then land
  // the customer on their orders (signed in) or the track box (guest)
  // with the order's truthful live status.
  const orderPayment = db.prepare('SELECT * FROM order_payments WHERE reference = ?').get(reference);
  if (orderPayment) {
    const r = await verifyOrderPayment(reference, 'verify-on-return');
    const code = r.order ? r.order.code : '';
    const state = r.state === 'success' ? 'success' : r.state === 'failed' || r.state === 'mismatch' ? 'failed' : 'pending';
    const signedIn = !!currentUser(req);
    const dest = signedIn
      ? `/#/dashboard?tab=orders&order=${state}&code=${encodeURIComponent(code)}`
      : `/#/?order=${state}&code=${encodeURIComponent(code)}`;
    res.writeHead(302, { Location: dest, 'Cache-Control': 'no-store' });
    return res.end();
  }
  const deposit = db.prepare('SELECT * FROM deposits WHERE reference = ?').get(reference);
  if (!deposit) return land('failed');
  if (deposit.status === 'approved') return land('success'); // webhook beat the browser back
  const gw = processorConfigExact('Paystack', deposit.gateway_country || '', deposit.panel_id || 0);
  if (!gw) return land('pending');
  try {
    const tx = await paystack.verify(gw.config.secret_key, reference);
    if (tx && String(tx.reference || '') !== reference) return land('pending');
    if (tx && tx.status === 'success') {
      const r = settlePaystackDeposit(reference, tx.amount, tx.currency, 'verify-on-return');
      if (r.outcome === 'credited' || r.outcome === 'already') return land('success');
      return land('failed'); // mismatch — logged in settlePaystackDeposit
    }
    if (tx && (tx.status === 'failed' || tx.status === 'abandoned')) {
      // Terminal at the processor: mark the deposit rejected so the
      // customer's history shows the truth instead of "pending" forever.
      db.prepare("UPDATE deposits SET status = 'rejected' WHERE id = ? AND status = 'pending'").run(deposit.id);
      return land('failed');
    }
    return land('pending'); // still processing at Paystack; webhook will settle it
  } catch (e) {
    audit('paystack', 'callback.verify_failed', `${reference}: ${e.message}`);
    return land('pending');
  }
}

// ---------- Flutterwave webhook + callback ---------------------------------
/**
 * Flutterwave webhook (Settings > Webhooks > Webhook URL). If the admin
 * saved a Secret Hash, the delivery's verif-hash header must match it
 * exactly or the delivery is rejected. If NO Secret Hash is saved, the
 * body is never trusted — the transaction is re-verified server-side
 * with Flutterwave before anything settles. Either way, amount +
 * currency must match the initiated payment exactly, and settlement is
 * idempotent (replays credit/dispatch at most once).
 */
async function flutterwaveWebhook(req, res, body) {
  const data = (body && body.data) || {};
  const reference = String(data.tx_ref || '');
  const event = String((body && body.event) || '');
  if (!reference) return json(res, 400, { error: 'Missing tx_ref' });
  const orderPayment = db.prepare('SELECT * FROM order_payments WHERE reference = ?').get(reference);
  const deposit = orderPayment ? null : db.prepare('SELECT * FROM deposits WHERE reference = ?').get(reference);
  if (!orderPayment && !deposit) {
    audit('flutterwave', 'webhook.unknown_reference', `${reference} event=${event || '?'} ignored`);
    return json(res, 200, { ok: true, received: true, outcome: 'unknown' });
  }
  const row = orderPayment || deposit;
  const gw = processorConfigExact('Flutterwave', row.gateway_country || '', (orderPayment ? (db.prepare('SELECT panel_id FROM orders WHERE id=?').get(orderPayment.order_id)||{}).panel_id : deposit.panel_id) || 0);
  if (!gw) return json(res, 401, { error: 'Flutterwave is not configured for this payment' });
  const hashCheck = flutterwave.verifyWebhookHash(gw.config, req.headers);
  if (hashCheck === false) {
    audit('flutterwave', 'webhook.bad_verif_hash', `${reference} event=${event || '?'} rejected`);
    return json(res, 401, { error: 'Invalid verif-hash' });
  }
  const status = String(data.status || '').toLowerCase();
  if (event && event !== 'charge.completed')
    return json(res, 200, { ok: true, received: true, ignored: event });
  if (hashCheck === true) {
    // Secret Hash matched: the body is authenticated. Settle/close from
    // it (amount+currency still enforced against the initiated payment).
    if (status === 'successful') {
      const r = orderPayment
        ? await settleOrderPayment(reference, flutterwave.txAmountMinor(data), data.currency, 'webhook')
        : settleProcessorDeposit(reference, flutterwave.txAmountMinor(data), data.currency, 'webhook');
      if (r.outcome === 'mismatch') return json(res, 400, { error: 'Amount/currency does not match the initiated payment — not credited' });
      return json(res, 200, { ok: true, received: true, outcome: r.outcome });
    }
    if (status === 'failed' || status === 'cancelled' || status === 'canceled') {
      if (orderPayment) closeFailedOrderPayment(orderPayment, 'Payment not completed');
      else db.prepare("UPDATE deposits SET status = 'rejected' WHERE id = ? AND status = 'pending'").run(deposit.id);
      return json(res, 200, { ok: true, received: true, outcome: 'failed' });
    }
    return json(res, 200, { ok: true, received: true, ignored: `status ${status || 'unknown'}` });
  }
  // No Secret Hash saved: never trust the body — verify server-side.
  try {
    if (orderPayment) {
      const r = await verifyOrderPayment(reference, 'webhook-verify', data.id);
      return json(res, 200, { ok: true, received: true, outcome: r.state });
    }
    const tx = data.id
      ? await flutterwave.verifyById(gw.config.secret_key, data.id)
      : await flutterwave.verifyByReference(gw.config.secret_key, reference);
    if (!tx || String(tx.tx_ref || '') !== reference)
      return json(res, 200, { ok: true, received: true, outcome: 'pending' });
    const txStatus = String(tx.status || '').toLowerCase();
    if (txStatus === 'successful') {
      const r = settleProcessorDeposit(reference, flutterwave.txAmountMinor(tx), tx.currency, 'webhook-verify');
      if (r.outcome === 'mismatch') return json(res, 400, { error: 'Amount/currency does not match the initiated payment — not credited' });
      return json(res, 200, { ok: true, received: true, outcome: r.outcome });
    }
    if (txStatus === 'failed' || txStatus === 'cancelled' || txStatus === 'canceled') {
      db.prepare("UPDATE deposits SET status = 'rejected' WHERE id = ? AND status = 'pending'").run(deposit.id);
      return json(res, 200, { ok: true, received: true, outcome: 'failed' });
    }
    return json(res, 200, { ok: true, received: true, outcome: 'pending' });
  } catch (e) {
    // Could not verify: ask Flutterwave to retry rather than guessing.
    audit('flutterwave', 'webhook.verify_failed', `${reference}: ${e.message}`);
    return json(res, 502, { error: 'Could not verify transaction — please retry' });
  }
}

/**
 * Flutterwave redirect_url return: ?status=successful&tx_ref=…&
 * transaction_id=…. The browser is never trusted — the transaction is
 * verified server-side, settled if paid, then the customer lands on
 * their orders/track box (order checkout) or wallet (deposit).
 */
async function flutterwaveCallback(req, res, url) {
  const reference = (url.searchParams.get('tx_ref') || '').trim();
  const transactionId = (url.searchParams.get('transaction_id') || '').trim();
  const landWallet = (state) => { res.writeHead(302, { Location: `/#/dashboard?tab=wallet&deposit=${state}`, 'Cache-Control': 'no-store' }); res.end(); };
  if (!reference) return landWallet('failed');
  const orderPayment = db.prepare('SELECT * FROM order_payments WHERE reference = ?').get(reference);
  if (orderPayment) {
    const r = await verifyOrderPayment(reference, 'verify-on-return', transactionId || undefined);
    const code = r.order ? r.order.code : '';
    const state = r.state === 'success' ? 'success' : r.state === 'failed' || r.state === 'mismatch' ? 'failed' : 'pending';
    const signedIn = !!currentUser(req);
    const dest = signedIn
      ? `/#/dashboard?tab=orders&order=${state}&code=${encodeURIComponent(code)}`
      : `/#/?order=${state}&code=${encodeURIComponent(code)}`;
    res.writeHead(302, { Location: dest, 'Cache-Control': 'no-store' });
    return res.end();
  }
  const deposit = db.prepare('SELECT * FROM deposits WHERE reference = ?').get(reference);
  if (!deposit) return landWallet('failed');
  if (deposit.status === 'approved') return landWallet('success');
  const gw = processorConfigExact('Flutterwave', deposit.gateway_country || '', deposit.panel_id || 0);
  if (!gw) return landWallet('pending');
  try {
    const tx = transactionId
      ? await flutterwave.verifyById(gw.config.secret_key, transactionId)
      : await flutterwave.verifyByReference(gw.config.secret_key, reference);
    if (!tx || String(tx.tx_ref || '') !== reference) return landWallet('pending');
    const status = String(tx.status || '').toLowerCase();
    if (status === 'successful') {
      const r = settleProcessorDeposit(reference, flutterwave.txAmountMinor(tx), tx.currency, 'verify-on-return');
      return landWallet(r.outcome === 'credited' || r.outcome === 'already' ? 'success' : 'failed');
    }
    if (status === 'failed' || status === 'cancelled' || status === 'canceled') {
      db.prepare("UPDATE deposits SET status = 'rejected' WHERE id = ? AND status = 'pending'").run(deposit.id);
      return landWallet('failed');
    }
    return landWallet('pending');
  } catch (e) {
    audit('flutterwave', 'callback.verify_failed', `${reference}: ${e.message}`);
    return landWallet('pending');
  }
}

// ---------- pawaPay callback (webhook) + return ----------------------------
/**
 * pawaPay deposit callback (Developers > Callback URLs). Sent once at
 * final status and retried on non-200. Signed callbacks are optional
 * in pawaPay, so the body is NEVER trusted: the deposit is re-checked
 * server-side by depositId and settled only on exact amount/currency.
 */
async function pawapayWebhook(req, res, body) {
  const depositId = String((body && body.depositId) || '').trim();
  if (!depositId) return json(res, 200, { ok: true, received: true, ignored: 'no depositId' });
  const orderPayment = db.prepare('SELECT * FROM order_payments WHERE provider_reference = ?').get(depositId);
  const deposit = orderPayment ? null
    : db.prepare('SELECT * FROM deposits WHERE provider_reference = ?').get(depositId);
  if (!orderPayment && !deposit) {
    audit('pawapay', 'webhook.unknown_deposit', `${depositId} ignored`);
    return json(res, 200, { ok: true, received: true, outcome: 'unknown' });
  }
  const row = orderPayment || deposit;
  const gw = processorConfigExact('pawaPay', row.gateway_country || '', (orderPayment ? (db.prepare('SELECT panel_id FROM orders WHERE id=?').get(orderPayment.order_id)||{}).panel_id : deposit.panel_id) || 0);
  if (!gw) return json(res, 503, { error: 'pawaPay is not configured for this payment — please retry' });
  let tx;
  try {
    tx = await pawapay.checkDeposit(gw.config, depositId);
  } catch (e) {
    audit('pawapay', 'webhook.verify_failed', `${depositId}: ${e.message}`);
    return json(res, 503, { error: 'Could not verify deposit — please retry' });
  }
  if (tx.status === 'COMPLETED') {
    const r = orderPayment
      ? await settleOrderPayment(orderPayment.reference, tx.amountMinor, tx.currency, 'webhook')
      : settleProcessorDeposit(deposit.reference, tx.amountMinor, tx.currency, 'webhook');
    if (r.outcome === 'mismatch') return json(res, 400, { error: 'Amount/currency does not match the initiated payment — not credited' });
    return json(res, 200, { ok: true, received: true, outcome: r.outcome });
  }
  if (tx.status === 'FAILED') {
    if (orderPayment) closeFailedOrderPayment(orderPayment, 'Payment not completed');
    else db.prepare("UPDATE deposits SET status = 'rejected' WHERE id = ? AND status = 'pending'").run(deposit.id);
    return json(res, 200, { ok: true, received: true, outcome: 'failed' });
  }
  return json(res, 200, { ok: true, received: true, outcome: 'pending' });
}

/** pawaPay Payment Page returnUrl: ?reference=PVDEP-…/PVORD-…
 *  (pawaPay also appends depositId). Verified server-side. */
async function pawapayCallback(req, res, url) {
  const reference = (url.searchParams.get('reference') || '').trim();
  const landWallet = (state) => { res.writeHead(302, { Location: `/#/dashboard?tab=wallet&deposit=${state}`, 'Cache-Control': 'no-store' }); res.end(); };
  if (!reference) return landWallet('failed');
  const orderPayment = db.prepare('SELECT * FROM order_payments WHERE reference = ?').get(reference);
  if (orderPayment) {
    const r = await verifyOrderPayment(reference, 'verify-on-return');
    const code = r.order ? r.order.code : '';
    const state = r.state === 'success' ? 'success' : r.state === 'failed' || r.state === 'mismatch' ? 'failed' : 'pending';
    const signedIn = !!currentUser(req);
    const dest = signedIn
      ? `/#/dashboard?tab=orders&order=${state}&code=${encodeURIComponent(code)}`
      : `/#/?order=${state}&code=${encodeURIComponent(code)}`;
    res.writeHead(302, { Location: dest, 'Cache-Control': 'no-store' });
    return res.end();
  }
  const deposit = db.prepare('SELECT * FROM deposits WHERE reference = ?').get(reference);
  if (!deposit) return landWallet('failed');
  if (deposit.status === 'approved') return landWallet('success');
  const gw = processorConfigExact('pawaPay', deposit.gateway_country || '', deposit.panel_id || 0);
  if (!gw) return landWallet('pending');
  try {
    const tx = await pawapay.checkDeposit(gw.config, deposit.provider_reference || '');
    if (tx.status === 'COMPLETED') {
      const r = settleProcessorDeposit(reference, tx.amountMinor, tx.currency, 'verify-on-return');
      return landWallet(r.outcome === 'credited' || r.outcome === 'already' ? 'success' : 'failed');
    }
    if (tx.status === 'FAILED') {
      db.prepare("UPDATE deposits SET status = 'rejected' WHERE id = ? AND status = 'pending'").run(deposit.id);
      return landWallet('failed');
    }
    return landWallet('pending'); // still processing / not started; callback settles it
  } catch (e) {
    audit('pawapay', 'callback.verify_failed', `${reference}: ${e.message}`);
    return landWallet('pending');
  }
}

// ---------- Heleket webhook + return -------------------------------------
/**
 * Heleket payment webhook (url_callback sent with each invoice).
 * Body carries order_id (= our PVDEP-/PVORD- reference), uuid,
 * status and a `sign` field: md5(base64(php-json(body minus sign))
 * + Payment API key). The delivery is bound to the exact panel +
 * gateway row that started the payment — a webhook signed with the
 * main panel's key can never settle a tenant payment or vice versa.
 * Settlement itself is idempotent (claim-based), so replays and
 * paid -> paid_over progressions credit/dispatch at most once.
 */
async function heleketWebhook(req, res, body) {
  // Verify against the RAW payload: readBody normalises id-shaped
  // fields (adds nulls), which would change the signed bytes.
  let raw = body;
  try { if (req._rawBody && req._rawBody.length) raw = JSON.parse(req._rawBody.toString('utf8')); } catch (_) { raw = body; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {};
  body = raw;
  const reference = String((body && body.order_id) || '').trim();
  if (!reference) return json(res, 400, { error: 'Missing order_id' });
  const orderPayment = db.prepare('SELECT * FROM order_payments WHERE reference = ?').get(reference);
  const deposit = orderPayment ? null : db.prepare('SELECT * FROM deposits WHERE reference = ?').get(reference);
  if (!orderPayment && !deposit) {
    audit('heleket', 'webhook.unknown_reference', `${reference} ignored`);
    return json(res, 200, { ok: true, received: true, outcome: 'unknown' });
  }
  const row = orderPayment || deposit;
  const panelId = (orderPayment
    ? (db.prepare('SELECT panel_id FROM orders WHERE id=?').get(orderPayment.order_id) || {}).panel_id
    : deposit.panel_id) || 0;
  const gw = processorConfigExact('Heleket Crypto', row.gateway_country || '', panelId);
  if (!gw) return json(res, 503, { error: 'Heleket is not configured for this payment — please retry' });
  if (!heleket.verifyWebhookSignature(gw.config, body)) {
    audit('heleket', 'webhook.bad_signature', `${reference} rejected`);
    return json(res, 401, { error: 'Invalid signature' });
  }
  const rawStatus = String(body.status || body.payment_status || '').toLowerCase();
  if (heleket.SUCCESS_STATUSES.includes(rawStatus)) {
    // Amount/currency still enforced against the initiated payment;
    // paid_over settles at the invoice amount, never the overpay.
    const amountMinor = body.amount != null ? Math.round(Number(body.amount) * 100) : row.minor_amount;
    const currency = String(body.currency || row.currency || 'USD').toUpperCase();
    const r = orderPayment
      ? await settleOrderPayment(reference, amountMinor, currency, 'webhook')
      : settleProcessorDeposit(reference, amountMinor, currency, 'webhook');
    if (r.outcome === 'mismatch') return json(res, 400, { error: 'Amount/currency does not match the initiated payment — not credited' });
    return json(res, 200, { ok: true, received: true, outcome: r.outcome });
  }
  if (heleket.FAILED_STATUSES.includes(rawStatus)) {
    if (orderPayment) closeFailedOrderPayment(orderPayment, 'Payment not completed');
    else db.prepare("UPDATE deposits SET status = 'rejected' WHERE id = ? AND status = 'pending'").run(deposit.id);
    return json(res, 200, { ok: true, received: true, outcome: 'failed' });
  }
  return json(res, 200, { ok: true, received: true, outcome: 'pending', status: rawStatus || 'unknown' });
}

/** Heleket url_return/url_success return: verified server-side. */
async function heleketCallback(req, res, url) {
  const reference = (url.searchParams.get('reference') || '').trim();
  const landWallet = (state) => { res.writeHead(302, { Location: `/#/dashboard?tab=wallet&deposit=${state}`, 'Cache-Control': 'no-store' }); res.end(); };
  if (!reference) return landWallet('failed');
  const orderPayment = db.prepare('SELECT * FROM order_payments WHERE reference = ?').get(reference);
  if (orderPayment) {
    const r = await verifyOrderPayment(reference, 'verify-on-return');
    const code = r.order ? r.order.code : '';
    const state = r.state === 'success' ? 'success' : r.state === 'failed' || r.state === 'mismatch' ? 'failed' : 'pending';
    const signedIn = !!currentUser(req);
    const dest = signedIn
      ? `/#/dashboard?tab=orders&order=${state}&code=${encodeURIComponent(code)}`
      : `/#/?order=${state}&code=${encodeURIComponent(code)}`;
    res.writeHead(302, { Location: dest, 'Cache-Control': 'no-store' });
    return res.end();
  }
  const deposit = db.prepare('SELECT * FROM deposits WHERE reference = ?').get(reference);
  if (!deposit) return landWallet('failed');
  if (deposit.status === 'approved') return landWallet('success');
  const gw = processorConfigExact('Heleket Crypto', deposit.gateway_country || '', deposit.panel_id || 0);
  if (!gw) return landWallet('pending');
  try {
    const tx = await heleket.checkPayment(gw.config, { uuid: deposit.provider_reference || '', reference });
    if (!tx || String(tx.reference || '') !== reference) return landWallet('pending');
    if (tx.status === 'success') {
      const r = settleProcessorDeposit(reference, tx.amountMinor, tx.currency, 'verify-on-return');
      return landWallet(r.outcome === 'credited' || r.outcome === 'already' ? 'success' : 'failed');
    }
    if (tx.status === 'failed') {
      db.prepare("UPDATE deposits SET status = 'rejected' WHERE id = ? AND status = 'pending'").run(deposit.id);
      return landWallet('failed');
    }
    return landWallet('pending');
  } catch (e) {
    audit('heleket', 'callback.verify_failed', `${reference}: ${e.message}`);
    return landWallet('pending');
  }
}

// Wallet deposit creation/check, shared by the customer wallet
// and the reseller panel-admin top-up. Scope comes from the
// ACCOUNT (user.panel_id): a tenant customer pays through that
// panel's own processors; the panel owner is a main-panel
// account (panel_id NULL), so his top-up uses PoloViral's main
// processors and credits his wholesale wallet — never his own
// panel's methods (that would be paying himself).
async function createWalletDeposit(req, res, user, body, blockImpersonated, loginAsActor = null) {
  if (blockImpersonated('adding funds / making a deposit')) return;
  const amount = strictNum(body.amount);
  if (!Number.isFinite(amount) || amount <= 0) return json(res, 400, { error: 'Enter an amount' });
  if (amount > 1e12) return json(res, 400, { error: 'That amount is too large — contact support for large deposits' });
  if ((body.currency !== undefined && !isStr(body.currency)) || (body.method !== undefined && !isStr(body.method)))
    return json(res, 400, { error: 'Currency and payment method must be text' });
  const currency = String(body.currency || user.currency || 'USD').trim().toUpperCase();
  // An unrecognised currency code must never fall through to the
  // 1:1-with-USD conversion in fx — validate against the known list.
  if (!fx.COUNTRIES.some((c) => c.currency === currency)) return json(res, 400, { error: `Unknown currency: ${currency}` });
  const usdMicro = await fx.toUsdMicro(amount, currency);
  if (!Number.isSafeInteger(usdMicro) || usdMicro <= 0) return json(res, 400, { error: 'That amount cannot be processed' });
  if (usdMicro > 100000 * 1e6) return json(res, 400, { error: 'Deposits are capped at USD 100,000 per deposit — contact support for larger amounts' });
  const method = String(body.method || '');
  // Payment email (prefilled from the account, editable): stored on
  // the deposit so the admin can retrieve it by that email alone.
  const { email: paymentEmail, error: emailErr } = resolvePaymentEmail(body, user.email);
  if (emailErr) return json(res, 400, { error: emailErr });
  // Integrated-and-capable-only, enforced server-side (not just hidden
  // in the UI): a deposit for a method whose processor the admin has
  // not connected for this country — or which cannot charge this
  // currency — is rejected before any record is created, never
  // recorded as a dead pending row.
  const chosenMethod = customerPaymentMethods(user.country, user.panel_id || 0).find((m) => m.method === method);
  if (!chosenMethod)
    return json(res, 400, { error: 'That payment method is not available yet — please choose one of the available methods or contact support' });
  if (chosenMethod.processorId && chosenMethod.processorId !== 'heleket' && !gatewaysLib.canMethodServe(method, chosenMethod.processorId, currency))
    return json(res, 400, { error: `That payment method cannot take payments in ${currency} — please choose one of the available methods or contact support` });
  if (method === 'Paystack' || method === 'Flutterwave' || method === 'pawaPay' || method === 'Heleket Crypto') {
    // Real instant checkout: create the pending deposit with a
    // unique reference, initialize with the saved secret key, and
    // send the customer to the processor to pay. The wallet is
    // credited by the webhook and/or verify-on-return — exactly
    // once (creditDepositOnce). Amount charged = amount credited =
    // amount displayed (whole units for Flutterwave UGX & co).
    const proc = method === 'Flutterwave' ? instantById.flutterwave
      : method === 'pawaPay' ? instantById.pawapay
      : method === 'Heleket Crypto' ? instantById.heleket : instantById.paystack;
    const gw = proc.integrated(user.country, user.panel_id || 0);
    if (!gw) return json(res, 400, { error: `${method} is not connected yet — the admin has not saved ${method} keys` });
    if (proc.id !== 'heleket' && (!proc.lib.SUPPORTED_CURRENCIES.includes(currency)
      || !gatewaysLib.canProcessorServeCountry(proc.id, user.country, currency)))
      return json(res, 400, { error: `${method} cannot charge in ${currency} for your country. Supported: ${proc.lib.SUPPORTED_CURRENCIES.join(', ')}` });
    // Heleket invoices are USD-denominated: convert the entered
    // local amount to exact USD cents; that USD amount is what the
    // invoice charges and what the wallet is credited.
    const chargeCurrency = proc.id === 'heleket' ? 'USD' : currency;
    let minorAmount = proc.id === 'heleket'
      ? Math.round(usdMicro / 10000)
      : Math.round(amount * 100);
    if (proc.id === 'flutterwave') minorAmount = flutterwave.roundMinor(currency, minorAmount);
    if (proc.id === 'pawapay') minorAmount = pawapay.roundMinor(currency, minorAmount);
    if (minorAmount <= 0) return json(res, 400, { error: 'Enter an amount' });
    const minMinor = proc.lib.minimumMinor(chargeCurrency);
    if (minorAmount < minMinor)
      return json(res, 400, { error: `That amount is below the ${minorDisplay(chargeCurrency, minMinor)} minimum for ${method} checkout — please enter at least ${minorDisplay(chargeCurrency, minMinor)} worth.`, belowMinimum: true, minimumDisplay: minorDisplay(chargeCurrency, minMinor) });
    const effectiveAmount = minorAmount / 100;
    const effectiveMicro = proc.id === 'heleket'
      ? minorAmount * 10000
      : await fx.toUsdMicro(effectiveAmount, currency);
    const reference = `PVDEP-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
    const providerReference = proc.id === 'pawapay' ? crypto.randomUUID() : '';
    const ins = db.prepare(`INSERT INTO deposits (user_id, amount_micro, display_amount, currency, method, reference, provider, gateway_country, minor_amount, payment_email, provider_reference, panel_id)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(user.id, effectiveMicro, String(effectiveAmount), chargeCurrency, method, reference, proc.id, gw.country, minorAmount, paymentEmail, providerReference, user.panel_id || null);
    const depositId = ins.lastInsertRowid;
    try {
      let redirectUrl;
      if (proc.id === 'heleket') {
        const init = await heleket.initialize(gw.config, {
          amountMinor: minorAmount, reference, email: paymentEmail, purpose: 'deposit',
          callbackUrl: siteUrl(req) + 'api/webhooks/heleket',
          returnUrl: `${siteUrl(req)}api/payments/heleket/callback?reference=${encodeURIComponent(reference)}`,
        });
        redirectUrl = init && init.link;
        if (!redirectUrl) throw new Error('Heleket did not return a checkout URL');
        if (init.uuid) db.prepare('UPDATE deposits SET provider_reference = ? WHERE id = ?').run(init.uuid, depositId);
      } else if (proc.id === 'pawapay') {
        const init = await pawapay.initialize(gw.config, {
          depositId: providerReference, amountMinor: minorAmount, currency,
          countryCode: user.country, reference,
          returnUrl: `${siteUrl(req)}api/payments/pawapay/callback?reference=${encodeURIComponent(reference)}`,
        });
        redirectUrl = init && init.link;
        if (!redirectUrl) throw new Error('pawaPay did not return a checkout URL');
      } else if (proc.id === 'flutterwave') {
        const init = await flutterwave.initialize(gw.config.secret_key, {
          email: paymentEmail, amountMinor: minorAmount, currency, reference,
          redirectUrl: siteUrl(req) + 'api/payments/flutterwave/callback',
          meta: { deposit_id: depositId, user_id: user.id },
        });
        redirectUrl = init && init.link;
        if (!redirectUrl) throw new Error('Flutterwave did not return a checkout URL');
      } else {
        const init = await paystack.initialize(gw.config.secret_key, {
          email: paymentEmail, amountMinor: minorAmount, currency, reference,
          callbackUrl: siteUrl(req) + 'api/payments/paystack/callback',
          metadata: { deposit_id: depositId, user_id: user.id },
        });
        redirectUrl = init && init.authorization_url;
        if (!redirectUrl) throw new Error('Paystack did not return a checkout URL');
      }
      audit(user.email, `deposit.${proc.id}_init`, `#${depositId} ${reference} ${effectiveAmount} ${chargeCurrency}`);
      auditLoginAs(user, loginAsActor, 'deposit_init', `started ${method} add-funds deposit #${depositId} ${reference} ${minorDisplay(chargeCurrency, minorAmount)}`);
      return json(res, 200, { ok: true, depositId, reference, status: 'pending', redirectUrl, paymentEmail, charge: minorDisplay(chargeCurrency, minorAmount), message: `Redirecting to ${method} to pay ${minorDisplay(chargeCurrency, minorAmount)}…` });
    } catch (e) {
      db.prepare("UPDATE deposits SET status = 'rejected' WHERE id = ? AND status = 'pending'").run(depositId);
      audit(user.email, `deposit.${proc.id}_init_failed`, `#${depositId} ${reference}: ${e.message}`);
      auditLoginAs(user, loginAsActor, 'deposit_init_failed', `failed to start ${method} add-funds deposit #${depositId} ${reference}: ${e.message}`);
      return json(res, 502, { error: `Could not start the ${method} payment: ${e.message}` });
    }
  }
  // Manual deposits round to the currency's chargeable unit BEFORE
  // recording, so the amount shown, the amount the customer pays
  // externally and the amount credited are the same number.
  let manualMinor = Math.round(amount * 100);
  if (flutterwave.ZERO_DECIMAL_CURRENCIES.includes(currency)) manualMinor = Math.round(manualMinor / 100) * 100;
  if (manualMinor <= 0) return json(res, 400, { error: 'Enter an amount' });
  const manualAmount = manualMinor / 100;
  const manualMicro = await fx.toUsdMicro(manualAmount, currency);
  const ins = db.prepare('INSERT INTO deposits (user_id, amount_micro, display_amount, currency, method, payment_email, panel_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(user.id, manualMicro, String(manualAmount), currency, method, paymentEmail, user.panel_id || null);
  auditLoginAs(user, loginAsActor, 'deposit_init', `recorded manual ${method} add-funds deposit #${ins.lastInsertRowid} ${minorDisplay(currency, manualMinor)}`);
  return json(res, 200, { ok: true, depositId: ins.lastInsertRowid, status: 'pending', paymentEmail, charge: minorDisplay(currency, manualMinor), message: `Deposit of ${minorDisplay(currency, manualMinor)} recorded. It will be credited once payment is confirmed by the admin.` });
}
async function checkWalletDeposit(req, res, user, body, blockImpersonated, loginAsActor = null) {
  if (blockImpersonated('checking a deposit payment')) return;
  const reference = isStr(body.reference) ? body.reference.trim() : '';
  const deposit = reference
    ? db.prepare('SELECT * FROM deposits WHERE reference = ? AND user_id = ?').get(reference, user.id)
    : db.prepare('SELECT * FROM deposits WHERE id = ? AND user_id = ?').get(body.depositId, user.id);
  if (!deposit) return json(res, 404, { error: 'Deposit not found' });
  const auditCheck = (outcome) => auditLoginAs(user, loginAsActor, 'deposit_check',
    `checked add-funds deposit #${deposit.id} ${deposit.reference || ''} (${outcome})`);
  const proc = instantById[deposit.provider];
  if (!proc || !deposit.reference)
    return json(res, 400, { error: 'Only instant-checkout deposits can be checked automatically' });
  if (deposit.status === 'approved') {
    auditCheck('approved');
    return json(res, 200, { ok: true, status: 'approved', message: 'Payment confirmed — your wallet has been credited' });
  }
  const gw = proc.configFor(deposit.gateway_country || '', deposit.panel_id || 0);
  if (!gw) return json(res, 400, { error: `${proc.name} is not connected for this deposit — contact support` });
  try {
    let status; let amountMinor; let currency;
    if (proc.id === 'heleket') {
      const tx = await heleket.checkPayment(gw.config, { uuid: deposit.provider_reference || '', reference: deposit.reference });
      if (!tx || String(tx.reference || '') !== deposit.reference)
        { auditCheck('pending'); return json(res, 200, { ok: true, status: 'pending', message: `${proc.name} is still confirming this payment — check again shortly` }); }
      status = tx.status;
      amountMinor = tx.amountMinor;
      currency = tx.currency;
    } else if (proc.id === 'pawapay') {
      const tx = await pawapay.checkDeposit(gw.config, deposit.provider_reference || '');
      if (!tx || tx.depositId !== (deposit.provider_reference || ''))
        { auditCheck('pending'); return json(res, 200, { ok: true, status: 'pending', message: `${proc.name} is still confirming this payment — check again shortly` }); }
      status = tx.status === 'COMPLETED' ? 'success' : tx.status === 'FAILED' ? 'failed' : 'pending';
      amountMinor = tx.amountMinor;
      currency = tx.currency;
    } else if (proc.id === 'flutterwave') {
      const tx = await flutterwave.verifyByReference(gw.config.secret_key, deposit.reference);
      if (!tx || String(tx.tx_ref || '') !== deposit.reference)
        { auditCheck('pending'); return json(res, 200, { ok: true, status: 'pending', message: `${proc.name} is still confirming this payment — check again shortly` }); }
      status = String(tx.status || '').toLowerCase();
      if (status === 'successful') status = 'success';
      if (status === 'cancelled' || status === 'canceled') status = 'abandoned';
      amountMinor = flutterwave.txAmountMinor(tx);
      currency = tx.currency;
    } else {
      const tx = await paystack.verify(gw.config.secret_key, deposit.reference);
      if (!tx || String(tx.reference || '') !== deposit.reference)
        { auditCheck('pending'); return json(res, 200, { ok: true, status: 'pending', message: `${proc.name} is still confirming this payment — check again shortly` }); }
      status = tx && tx.status;
      amountMinor = tx && tx.amount;
      currency = tx && tx.currency;
    }
    if (status === 'success') {
      const r = settleProcessorDeposit(deposit.reference, amountMinor, currency, 'check-status');
      if (r.outcome === 'credited' || r.outcome === 'already') {
        auditCheck('approved');
        return json(res, 200, { ok: true, status: 'approved', message: 'Payment confirmed — your wallet has been credited' });
      }
      auditCheck('amount mismatch');
      return json(res, 200, { ok: true, status: deposit.status, message: 'The payment amount does not match this deposit — contact support' });
    }
    if (status === 'failed' || status === 'abandoned') {
      db.prepare("UPDATE deposits SET status = 'rejected' WHERE id = ? AND status = 'pending'").run(deposit.id);
      auditCheck('rejected');
      return json(res, 200, { ok: true, status: 'rejected', message: `That ${proc.name} checkout was not completed, so your wallet was not credited. Start a new top-up when you are ready.` });
    }
    auditCheck('pending');
    return json(res, 200, { ok: true, status: 'pending', message: `${proc.name} is still confirming this payment — check again shortly` });
  } catch (e) {
    audit(user.email, `deposit.${proc.id}_check_failed`, `${deposit.reference}: ${e.message}`);
    auditCheck(`check failed: ${e.message}`);
    return json(res, 200, { ok: true, status: deposit.status, message: `Could not reach ${proc.name} just now — your deposit is unchanged, try again shortly` });
  }
}
// ---------- API ------------------------------------------------------------
async function api(req, res, url) {
  const p = url.pathname;
  const panel = resolvePanel(req, url);
  req.panel = panel;
  if (panel && panel.suspended && !p.startsWith('/api/panel-admin/') && p !== '/api/config' && p !== '/api/auth/logout')
    return json(res,403,{error:'This panel is suspended'});
  // Unresolved tenant intent (unknown /panel/<slug>, x-panel-slug, or
  // <slug>.<base> subdomain): NEVER fall back to main-panel auth or
  // account actions — a main account (e.g. Gregory) must not appear
  // signed in on a reseller panel address that does not resolve.
  // Read-only public browsing + logout/presence stay available so the
  // SPA can render its not-found/guest state; panel-admin resolves
  // its target from the body slug and is exempt.
  if (!panel && tenantIntent(req, url) && !p.startsWith('/api/panel-admin/')) {
    const publicOnly = (req.method === 'GET' && ['/api/config', '/api/auth/me', '/api/catalogue', '/api/recent-orders', '/api/track'].includes(p))
      || (req.method === 'POST' && ['/api/auth/logout', '/api/auth/presence', '/api/auth/presence/offline'].includes(p));
    if (!publicOnly)
      return json(res,404,{error:'This panel does not exist — check the panel address, or sign in on the main PoloViral panel',code:'panel_not_found'});
  }
  const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};
  if (req._bodyTooLarge) return json(res, 413, { error: 'Request too large' });
  const q = url.searchParams;

  {
    const su = currentUser(req);
    if (su && su.role === 'tenant_mini_admin') {
      const self = ['GET /api/auth/me','POST /api/auth/logout','POST /api/auth/presence','POST /api/auth/presence/offline','POST /api/profile/password','POST /api/profile/country','GET /api/config','POST /api/auth/return-to-admin'];
      const impersonating = !!su.impersonated_by;
      // Tenant mini login-as: session user is tenant customer, actor tenant mini.
      // Containment also in main-admin mini test view (impersonating):
      // exactly the mini surface, no customer GETs (wallet/tickets/...).
      if (!self.includes(`${req.method} ${p}`) && !p.startsWith('/api/panel-admin/'))
        return json(res,403,{error:'Mini admin access is limited to Services, Users and Orders',code:'mini_admin_forbidden'});
      // Main-admin mini test view is view-only inspection: it must
      // not force (or allow) changing the employee's temp password.
      if (!impersonating && su.must_change_password && !self.includes(`${req.method} ${p}`))
        return json(res,403,{error:'Change your temporary password before using the mini admin panel',code:'must_change_password',mustChangePassword:true});
      if ((su.staff_disabled || su.banned) && !(impersonating && self.includes(`${req.method} ${p}`)))
        return json(res,403,{error:'This employee account has been disabled'});
    }
    if (su && su.impersonated_by_role === 'tenant_mini_admin') {
      const allowed = ['GET /api/auth/me','POST /api/auth/logout','POST /api/auth/presence','POST /api/auth/presence/offline','POST /api/auth/return-to-admin','GET /api/config','GET /api/catalogue','GET /api/orders','GET /api/wallet','POST /api/order'].includes(`${req.method} ${p}`);
      if (!allowed) return json(res,403,{error:'Mini admin can only view orders and place wallet orders for this customer',code:'mini_admin_forbidden'});
    }
    // Session/panel binding: tenant user only on own panel; main user
    // only on main (panel owner uses panel-admin from main session).
    // Shop preview exception is READ-ONLY public browsing: the panel
    // owner/main admin (or any foreign session) may load the tenant
    // shop front — config, catalogue, recent orders, order tracking,
    // own identity for the preview banner, presence/logout. Every
    // account/action endpoint (wallet, orders, deposits, placing an
    // order, profile, tickets, auth changes) stays panel-bound, so a
    // main wallet can never be spent under tenant branding.
    // Return-to-admin is exempt like logout: leaving a viewed tenant
    // customer must always restore the origin identity, even if the
    // request arrives without tenant context (never panel_mismatch).
    if (su && !p.startsWith('/api/panel-admin/') && p !== '/api/auth/logout' && p !== '/api/auth/return-to-admin') {
      const userPanel = su.panel_id || null;
      const reqPanel = panel ? panel.id : null;
      const publicPreview = (req.method === 'GET' && ['/api/config', '/api/auth/me', '/api/catalogue', '/api/recent-orders', '/api/track'].includes(p))
        || (req.method === 'POST' && ['/api/auth/presence', '/api/auth/presence/offline'].includes(p));
      if (!publicPreview && userPanel !== reqPanel && !(su.impersonated_by && userPanel === reqPanel))
        return json(res,403,{error:'This account belongs to a different panel',code:'panel_mismatch'});
    }
  }
  // Mini-admin containment + forced temp-password change, enforced
  // before every route. An employee session can reach ONLY: config
  // (boot), me/logout, own password change, and the Admin allowlist
  // (checked again in adminApi). Customer wallet/orders/tickets/API,
  // catalogue ordering, track and every other endpoint are denied —
  // a crafted request gets the same 403 as the hidden UI.
  {
    const sessionUser = currentUser(req);
    if (impersonatedByMini(sessionUser)) {
      // Mini admin signed in as a customer: inspect + PLACE WALLET
      // ORDERS ONLY (owner rule — help a customer who provides a link
      // but cannot order). Reachable: me/logout/return, config
      // (redacted below), catalogue (customer sell prices, needed to
      // quote the charge), recent-orders (anonymised shop strip),
      // the customer's orders, a balance-only wallet shell, and
      // POST /api/order (wallet-only enforced in the route/placeOrder:
      // payForOrder checkout is rejected, insufficient balance is
      // blocked before any debit). Deposits/add-funds, cancel,
      // refill, checkout retry/check, tickets, profile/API/password/
      // country changes stay denied server-side, like the hidden UI.
      const allowed = (p === '/api/auth/me' && req.method === 'GET')
        || (p === '/api/auth/logout' && req.method === 'POST')
        || (p === '/api/auth/presence' && req.method === 'POST')
        || (p === '/api/auth/presence/offline' && req.method === 'POST')
        || (p === '/api/auth/return-to-admin' && req.method === 'POST')
        || (p === '/api/config' && req.method === 'GET')
        || (p === '/api/catalogue' && req.method === 'GET')
        || (p === '/api/recent-orders' && req.method === 'GET')
        || (p === '/api/orders' && req.method === 'GET')
        || (p === '/api/wallet' && req.method === 'GET')
        || (p === '/api/order' && req.method === 'POST');
      if (!allowed) {
        audit(sessionUser.impersonated_by_email || 'mini_admin', 'mini_admin.denied_login_as', `${req.method} ${p} as ${sessionUser.email}`);
        return json(res, 403, { ...viewOnlyError('that action', 'mini_admin'), code: 'mini_admin_forbidden' });
      }
    } else if (sessionUser && sessionUser.role === 'mini_admin') {
      const selfService = (p === '/api/auth/me' && req.method === 'GET')
        || (p === '/api/auth/logout' && req.method === 'POST')
        || (p === '/api/auth/presence' && req.method === 'POST')
        || (p === '/api/auth/presence/offline' && req.method === 'POST')
        || (p === '/api/auth/return-to-admin' && req.method === 'POST')
        || (p === '/api/profile/password' && req.method === 'POST')
        || (p === '/api/profile/country' && req.method === 'POST')
        || (p === '/api/config' && req.method === 'GET');
      if ((sessionUser.banned || sessionUser.staff_disabled)
          && !(sessionUser.impersonated_by && selfService))
        return json(res, 403, { error: 'This employee account has been disabled by the admin' });
      if (!sessionUser.impersonated_by && sessionUser.must_change_password && !selfService) {
        audit(sessionUser.email, 'mini_admin.denied_must_change_password', `${req.method} ${p}`);
        return json(res, 403, { error: 'Change your temporary password before using the mini admin panel', code: 'must_change_password', mustChangePassword: true });
      }
      if (!selfService && !miniAdminAllowed(req, p)) {
        audit(sessionUser.email, 'mini_admin.denied', `${req.method} ${p}`);
        return json(res, 403, { error: 'Mini admin access is limited to Services, Users (view-only) and Orders', code: 'mini_admin_forbidden' });
      }
    } else if (sessionUser && sessionUser.must_change_password
        && !(sessionUser.role === 'tenant_mini_admin' && sessionUser.impersonated_by)) {
      // Impersonated tenant mini = main-admin test view: inspection
      // only, never forced (or allowed) to change the temp password.
      const selfService = (p === '/api/auth/me' && req.method === 'GET')
        || (p === '/api/auth/logout' && req.method === 'POST')
        || (p === '/api/auth/presence' && req.method === 'POST')
        || (p === '/api/auth/presence/offline' && req.method === 'POST')
        || (p === '/api/auth/return-to-admin' && req.method === 'POST')
        || (p === '/api/profile/password' && req.method === 'POST')
        || (p === '/api/config' && req.method === 'GET');
      if (!selfService)
        return json(res, 403, { error: 'Change your temporary password before continuing', code: 'must_change_password', mustChangePassword: true });
    }
  }

  // Authenticated API activity refreshes the session presence marker
  // (actor-aware). Logout/offline are excluded: they mean leaving.
  {
    const activeUser = currentUser(req);
    if (activeUser && p !== '/api/auth/logout' && p !== '/api/auth/presence/offline'
        && !activeUser.banned && !(activeUser.role === 'mini_admin' && activeUser.staff_disabled)) {
      try { touchSessionPresence(req, activeUser); } catch (_) {}
    }
  }

  // ----- public -----
  if (p === '/api/config' && req.method === 'GET') {
    const g = googleConfig();
    const cfgViewer = currentUser(req);
    if (cfgViewer && (cfgViewer.role === 'mini_admin' || cfgViewer.role === 'tenant_mini_admin' || impersonatedByMini(cfgViewer) || cfgViewer.impersonated_by_role === 'tenant_mini_admin')) {
      // Employees never see referral/profit %, gateway availability or
      // payment methods — boot needs only site name + countries.
      return json(res, 200, {
        siteName: panel ? panel.name : getSetting('site_name', 'PoloViral'), panel: panel ? { ...panelPublic(panel), referralPercent: null } : null,
        referralPercent: null, googleEnabled: false, emailConfigured: false,
        supportWhatsappEnabled: false, supportTelegramEnabled: false,
        paystackCountries: [], paystackCurrencies: [], paystackMinimums: {},
        flutterwaveCountries: [], flutterwaveCurrencies: [], flutterwaveMinimums: {}, flutterwaveZeroDecimal: [],
        pawapayCountries: [], pawapayCurrencies: [], pawapayMinimums: {}, pawapayZeroDecimal: [],
        heleketCountries: [], heleketCurrencies: [], heleketMinimums: {},
        paymentMethodsByCountry: {},
        countries: fx.COUNTRIES.map((c) => ({ code: c.code, name: c.name, currency: c.currency, callingCode: c.callingCode, methods: [] })),
      });
    }
    return json(res, 200, {
      siteName: panel ? panel.name : getSetting('site_name', 'PoloViral'),
      panel: panelPublic(panel),
      referralPercent: panel ? (panel.referral_pct || 0) : referralPercent(),
      // Shared PoloViral Google app: main + every child panel inherit
      // the one main-admin configuration (no per-panel credentials).
      // Never advertise it on an unresolved/suspended tenant address.
      googleEnabled: g.enabled && Boolean(g.clientId) && Boolean(g.clientSecret)
        && !(panel && panel.suspended) && !(!panel && tenantIntent(req, url)),
      emailConfigured: mail.emailConfigured(),
      // Tenant panels: ONLY that panel's own contacts — never the
      // owner's, and no fallback when the tenant slug is unresolved.
      supportWhatsappEnabled: !(cfgViewer && cfgViewer.role === 'tenant_mini_admin')
        && (panel ? Boolean(panel.whatsapp_number || panel.whatsapp_username)
          : tenantIntent(req, url) ? false : whatsapp.whatsappConfig().enabled), // booleans only — support accounts are never exposed to customers
      supportTelegramEnabled: !(cfgViewer && cfgViewer.role === 'tenant_mini_admin')
        && (panel ? Boolean(panel.telegram_username)
          : tenantIntent(req, url) ? false : whatsapp.telegramConfig().enabled),
      // Countries where instant Paystack checkout (deposits and
      // pay-for-this-order) is actually connected — country codes only,
      // never keys. Lets the order form offer checkout only where it works.
      paystackCountries: instantCountries('Paystack', 'paystack', panel ? panel.id : 0),
      paystackCurrencies: paystack.SUPPORTED_CURRENCIES,
      // Paystack transaction minimums (minor units) so the order form
      // can show an honest too-small-for-checkout message in the
      // sticky bar instead of offering a checkout that cannot work.
      paystackMinimums: paystack.MINIMUM_MINOR,
      // Same for Flutterwave — the processor that covers UGX and the
      // other currencies Paystack cannot charge.
      flutterwaveCountries: instantCountries('Flutterwave', 'flutterwave', panel ? panel.id : 0),
      flutterwaveCurrencies: flutterwave.SUPPORTED_CURRENCIES,
      flutterwaveMinimums: flutterwave.MINIMUM_MINOR,
      flutterwaveZeroDecimal: flutterwave.ZERO_DECIMAL_CURRENCIES,
      pawapayCountries: instantCountries('pawaPay', 'pawapay', panel ? panel.id : 0),
      pawapayCurrencies: pawapay.SUPPORTED_CURRENCIES,
      pawapayMinimums: pawapay.MINIMUM_MINOR,
      pawapayZeroDecimal: pawapay.ZERO_DECIMAL_CURRENCIES,
      heleketCountries: instantCountries('Heleket Crypto', 'heleket', panel ? panel.id : 0),
      heleketCurrencies: heleket.SUPPORTED_CURRENCIES,
      heleketMinimums: heleket.MINIMUM_MINOR,
      // Integrated-only customer payment methods per country (only
      // countries with at least one integrated method appear).
      paymentMethodsByCountry: Object.fromEntries(
        fx.COUNTRIES.map((c) => [c.code, customerPaymentMethods(c.code, panel ? panel.id : 0)]).filter(([, m]) => m.length)),
      countries: fx.COUNTRIES,
    });
  }
  // Payment-processor webhook endpoints — the panel URLs the admin
  // pastes into each processor's dashboard. Paystack's is a real
  // handler: signed charge.success events credit the wallet exactly
  // once. The other processors' endpoints acknowledge deliveries with
  // 200 so their dashboards accept the URL (their deposits remain
  // admin-approved until a live integration is built for them).
  if (p.startsWith('/api/webhooks/')) {
    const procId = p.slice('/api/webhooks/'.length).split('/')[0];
    if (!gatewaysLib.byId[procId]) return json(res, 404, { error: 'Unknown processor' });
    if (procId === 'paystack' && req.method === 'POST') return paystackWebhook(req, res, body);
    if (procId === 'flutterwave' && req.method === 'POST') return flutterwaveWebhook(req, res, body);
    if (procId === 'pawapay' && req.method === 'POST') return pawapayWebhook(req, res, body);
    if (procId === 'heleket' && req.method === 'POST') return heleketWebhook(req, res, body);
    return json(res, 200, { ok: true, received: true });
  }
  // Paystack "Live callback URL": where Paystack sends the customer
  // back after paying. The payment is verified server-side against
  // Paystack (never trusted from the browser) and credited if it
  // succeeded and the webhook has not already credited it; then the
  // customer lands on their wallet with a clear status.
  if (p === '/api/payments/paystack/callback' && req.method === 'GET') {
    return paystackCallback(req, res, url);
  }
  // Flutterwave redirect_url return (sent per payment; no dashboard
  // callback field exists). Verified server-side before settling.
  if (p === '/api/payments/flutterwave/callback' && req.method === 'GET') {
    return flutterwaveCallback(req, res, url);
  }
  // pawaPay Payment Page returnUrl (sent per payment). Verified
  // server-side by depositId before settling.
  if (p === '/api/payments/pawapay/callback' && req.method === 'GET') {
    return pawapayCallback(req, res, url);
  }
  if (p === '/api/payments/heleket/callback' && req.method === 'GET') {
    return heleketCallback(req, res, url);
  }
  // Paymob "Transaction Response Callback (Redirect URL)": where Paymob
  // sends the customer's browser back. Per Paymob's docs this redirect
  // must NEVER be trusted to confirm payment (that is the server-side
  // Transaction Processed Callback webhook), so it only lands the
  // customer on their wallet with a pending status.
  if (p === '/api/payments/paymob/callback' && req.method === 'GET') {
    res.writeHead(302, { Location: '/#/dashboard?tab=wallet&deposit=pending', 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (p === '/api/catalogue' && req.method === 'GET') {
    // Real-time prices: if any provider's prices are stale, sync in the
    // background so the next catalogue load (and every checkout after
    // it) prices from the provider's current cost.
    maybeSyncStaleProviders('catalogue');
    // Pricing country: a signed-in customer is priced by their ACCOUNT
    // country; a guest by the country they selected. Display currency
    // follows the request (the client sends the country's currency).
    const rawViewer = currentUser(req);
    // Shop preview / foreign session prices as a guest of THIS panel,
    // never by the other panel account's country/currency.
    const viewer = rawViewer && Number(rawViewer.panel_id || 0) === Number(panel ? panel.id : 0) ? rawViewer : null;
    const guestCountry = fx.COUNTRIES.find((c) => c.code === String(q.get('country') || '').toUpperCase());
    const pricingCountry = viewer ? viewer.country : (guestCountry ? guestCountry.code : null);
    let currency = (q.get('currency') || (guestCountry ? guestCountry.currency : 'USD')).toUpperCase();
    if (!fx.knownCurrency(currency)) currency = guestCountry ? guestCountry.currency : (viewer ? viewer.currency : 'USD');
    const platforms = db.prepare('SELECT * FROM platforms ORDER BY sort, name').all();
    const out = [];
    for (const plat of platforms) {
      const cats = db.prepare('SELECT * FROM categories WHERE platform_id = ? ORDER BY name').all(plat.id);
      const catOut = [];
      for (const cat of cats) {
        const services = db.prepare(`
          SELECT s.*, pr.name AS provider_name FROM services s JOIN providers pr ON pr.id = s.provider_id
          WHERE s.category_id = ? AND s.active = 1 AND s.removed = 0 AND ${DISPATCHABLE_SQL} ${PANEL_HIDDEN_SQL(panel ? panel.id : 0)} ORDER BY s.cost_usd_micro`).all(cat.id);
        if (!services.length) continue;
        catOut.push({ id: cat.id, name: cat.name, services: await Promise.all(services.map(async (s) => {
          const pub = await publicService(s, currency, pricingCountry, reqLocale(req), panel);
          if (panel) pub.name = scrubMiniText(pub.name) || 'Service';
          if (impersonatedByMini(viewer)) pub.name = scrubMiniText(pub.name) || 'Service';
          return pub;
        })) });
      }
      if (catOut.length) out.push({ id: plat.id, name: plat.name, categories: catOut });
    }
    // fxRate lets the order form quote the exact checkout amount
    // (chargeMicro -> display currency -> minor units, same formula
    // the server locks at checkout creation).
    const rates = await fx.getRates();
    return json(res, 200, { platforms: out, currency, country: pricingCountry, fxRate: rates[currency] || fx.FALLBACK_RATES[currency] || 1 });
  }
  // Social proof for the new-order page: REAL recent paid orders only,
  // anonymised (first 4 chars of the customer's name/email handle +
  // **). No orders -> empty list and the client hides the toast.
  // Nothing here is ever fabricated.
  if (p === '/api/recent-orders' && req.method === 'GET') {
    // PoloViral is the provider for every child panel, so the MAIN
    // panel's Panel orders count (and its anonymised recent-orders
    // proof) includes child-panel orders as PoloViral orders. A
    // child panel still counts/shows only its own orders.
    const orderScope = panel ? 'AND COALESCE(o.panel_id,0) = ?' : '';
    const orderScopeArgs = panel ? [panel.id] : [];
    const rows = db.prepare(`
      SELECT o.quantity, o.created_at, u.name AS user_name, u.email AS user_email,
             o.payment_email, o.guest_email, pl.name AS platform, c.name AS category
      FROM orders o
      LEFT JOIN users u ON u.id = o.user_id
      JOIN services s ON s.id = o.service_id
      JOIN platforms pl ON pl.id = s.platform_id
      JOIN categories c ON c.id = s.category_id
      WHERE o.payment_state = 'paid' AND o.status NOT IN ('Cancelled', 'Refunded') ${orderScope}
        AND o.created_at >= datetime('now', '-7 days')
      ORDER BY o.id DESC LIMIT 8`).all(...orderScopeArgs);
    const anon = (r) => {
      const raw = String(r.user_name || '').trim().split(/\s+/)[0]
        || String(r.user_email || r.payment_email || r.guest_email || '').split('@')[0];
      const clean = raw.replace(/[^a-zA-Z0-9._-]/g, '');
      return clean ? `${clean.slice(0, 4)}**` : 'A customer';
    };
    // Panel orders = every order placed (owner: counter must match
    // real orders incl. cancelled; child orders count on main).
    const panelOrders = db.prepare(
      `SELECT COUNT(*) c FROM orders o WHERE 1=1 ${orderScope}`).get(...orderScopeArgs).c;
    // Real figures for the always-visible top counting strip:
    // customer-visible services only, and the true country-selector
    // count. Never padded, never fabricated.
    const servicesCount = db.prepare(
      `SELECT COUNT(*) c FROM services s JOIN providers pr ON pr.id = s.provider_id
       WHERE s.active = 1 AND s.removed = 0 AND ${DISPATCHABLE_SQL} ${PANEL_HIDDEN_SQL(panel ? panel.id : 0)}`).get().c;
    return json(res, 200, {
      panelOrders,
      servicesCount,
      countriesCount: fx.COUNTRIES.length,
      orders: rows.map((r) => ({
        who: anon(r),
        quantity: r.quantity,
        what: `${r.platform} ${String(r.category || '').toLowerCase()}`.trim(),
        createdAt: r.created_at,
      })),
    });
  }
  if (p === '/api/track' && req.method === 'GET') {
    const code = (q.get('code') || '').trim();
    // Order codes are short: throttle failed lookups per IP so the
    // track box cannot be used to enumerate other customers' orders.
    const tKey = 'track|' + apikeys.requestIp(req);
    const tRec = loginFailures.get(tKey);
    if (tRec && tRec.until > Date.now())
      return json(res, 429, { error: 'Too many lookups — wait a few minutes and try again' });
    let order = db.prepare('SELECT * FROM orders WHERE code = ? AND COALESCE(panel_id,0)=?').get(code, panel ? panel.id : 0);
    if (!order) {
      const rec = tRec && Date.now() - tRec.windowStart < 15 * 60 * 1000 ? tRec : { count: 0, until: 0, windowStart: Date.now() };
      rec.count += 1;
      if (rec.count >= 20) { rec.until = Date.now() + 15 * 60 * 1000; rec.count = 0; rec.windowStart = Date.now(); }
      loginFailures.set(tKey, rec);
      return json(res, 404, { error: 'Order not found' });
    }
    order = await syncOrder(order, { force: true });
    const trackViewer = currentUser(req);
    const trackViewOnly = !!(trackViewer && trackViewer.impersonated_by);
    const s = db.prepare('SELECT name, refill FROM services WHERE id = ?').get(order.service_id);
    const lastRefill = latestRefill(order.id);
    const pay = db.prepare('SELECT * FROM order_payments WHERE order_id = ? ORDER BY id DESC LIMIT 1').get(order.id);
    const paymentState = order.payment_state || 'paid';
    return json(res, 200, { code: order.code, service: s ? s.name : '', status: order.status, quantity: order.quantity, remains: order.remains, ...orderCounts(order), link: order.link, createdAt: order.created_at, cancelledBy: order.cancelled_by || undefined,
      cancelReason: scrubMiniText(order.cancel_reason || '', [order.provider_order_id]) || undefined, refundedMicro: order.refunded_micro || 0,
      paymentState,
      paymentLabel: paymentState === 'paid' ? 'Paid' : paymentState === 'awaiting_payment' ? 'Awaiting payment' : 'Unpaid — payment not completed',
      payAmount: pay ? minorDisplay(pay.currency, pay.minor_amount, reqLocale(req)) : undefined,
      canCheckPayment: !trackViewOnly && paymentState === 'awaiting_payment' && !!pay,
      canRetryPayment: !trackViewOnly && paymentState !== 'paid' && !order.provider_order_id && !!pay,
      viewOnly: trackViewOnly || undefined,
      canRefill: false, // refill requests removed from the shop (main + child panels)
      refillStatus: lastRefill ? lastRefill.status : undefined });
  }

  // ----- auth -----
  if (p === '/api/auth/register' && req.method === 'POST') {
    if (ipRateLimited(req, 'register', 20, 60 * 60 * 1000))
      return json(res, 429, { error: 'Too many sign-ups from this connection — wait a while and try again' });
    if (!isStr(body.email) || !isStr(body.password) || !isStr(body.confirmPassword) || (body.name !== undefined && !isStr(body.name))
        || (body.country !== undefined && !isStr(body.country)))
      return json(res, 400, { error: 'Email, password, confirm password, name and country must be text' });
    const email = body.email.trim().toLowerCase();
    const password = body.password;
    if (email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json(res, 400, { error: 'Enter a valid email address' });
    if (password.length < 6 || password.length > 128) return json(res, 400, { error: 'Password must be 6–128 characters' });
    // Confirm password (owner rule, main panel + tenant storefronts):
    // a mismatch never creates the account, even if the client check
    // is bypassed.
    if (body.confirmPassword !== password)
      return json(res, 400, { error: 'Passwords do not match — retype the same password in both fields', code: 'password_mismatch' });
    if (!String(body.name || '').trim()) return json(res, 400, { error: 'Enter your name' });
    if (db.prepare('SELECT id FROM users WHERE email = ?').get(email))
      return json(res, 400, { error: 'An account with this email already exists — sign in instead, you do not need to sign up again', code: 'account_exists' });
    const { salt, hash } = hashPassword(password);
    const count = panel ? 1 : db.prepare('SELECT COUNT(*) c FROM users WHERE panel_id IS NULL').get().c;
    if (body.country && !fx.COUNTRIES.some((c) => c.code === body.country.trim().toUpperCase()))
      return json(res, 400, { error: 'Unknown country' });
    const country = fx.countryByCode(String(body.country || 'KE').trim().toUpperCase());
    // Referral attribution: the ?ref=<userId> link must actually be
    // recorded, or bonus claims are unverifiable (chaos round).
    const refId = strictInt(body.referredBy);
    const referrer = Number.isSafeInteger(refId) && refId > 0
      ? db.prepare('SELECT id FROM users WHERE id = ? AND COALESCE(panel_id,0)=?').get(refId, panel ? panel.id : 0) : null;
    const ins = db.prepare(`INSERT INTO users (email, name, pass_hash, salt, role, country, currency, referred_by, panel_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(email, (body.name || '').slice(0, 120), hash, salt, count === 0 ? 'admin' : 'customer', country.code, country.currency, referrer ? referrer.id : null, panel ? panel.id : null);
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(ins.lastInsertRowid);
    dropPresentedSession(req);
    startSession(res, user.id, null, [], req);
    audit(email, 'auth.register', user.role);
    return json(res, 200, { user: userWithOwnedPanels(user), referralApplied: !(body.referredBy) || !!referrer });
  }
  if (p === '/api/auth/login' && req.method === 'POST') {
    const email = isStr(body.email) ? body.email.trim().toLowerCase() : '';
    const tKey = loginThrottleKey(req, `${panel ? panel.id : 0}:${email}`);
    const throttle = loginFailures.get(tKey);
    if (throttle && throttle.until > Date.now())
      return json(res, 429, { error: 'Too many failed sign-in attempts — wait a few minutes and try again' });
    let user = db.prepare('SELECT * FROM users WHERE email = ? AND COALESCE(panel_id,0)=?').get(email, panel ? panel.id : 0);
    // Owner exception: the panel owner (main-panel account) may sign
    // in fresh on his OWN child panel and gets full panel admin.
    // Main admin is still refused on child panels.
    if (!user && panel && isStr(body.password)) {
      const owner = db.prepare('SELECT * FROM users WHERE id = ?').get(panel.owner_user_id);
      if (owner && owner.email.toLowerCase() === email && owner.role === 'customer'
        && checkPassword(body.password, owner)) user = owner;
    }
    if (!user && isStr(body.password)) {
      // Correct password, wrong panel: name the right sign-in address
      // instead of a generic failure that strands owners/employees.
      // A wrong password stays generic (no account enumeration).
      const elsewhere = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      if (elsewhere && checkPassword(body.password, elsewhere)) {
        const correctPanel = elsewhere.panel_id
          ? db.prepare('SELECT * FROM panels WHERE id = ?').get(elsewhere.panel_id) : null;
        const details = employeeSignInDetails(req, correctPanel, elsewhere);
        audit(email, 'auth.login_wrong_panel', `${panel ? panel.slug : 'main'} -> ${correctPanel ? correctPanel.slug : 'main'}`);
        return json(res, 403, {
          error: `This account belongs to ${correctPanel ? correctPanel.name : 'the main PoloViral panel'} — sign in there instead: ${details.signInUrl}`,
          code: 'wrong_panel', signIn: details,
        });
      }
    }
    if (!user || !isStr(body.password) || !checkPassword(body.password, user)) {
      const rec = throttle && Date.now() - throttle.windowStart < 15 * 60 * 1000
        ? throttle : { count: 0, until: 0, windowStart: Date.now() };
      rec.count += 1;
      if (rec.count >= 10) { rec.until = Date.now() + 15 * 60 * 1000; rec.count = 0; rec.windowStart = Date.now(); }
      loginFailures.set(tKey, rec);
      return json(res, 401, { error: 'Wrong email or password' });
    }
    loginFailures.delete(tKey);
    if (user.banned) return json(res, 403, { error: 'This account has been banned' });
    if ((user.role === 'mini_admin' || user.role === 'tenant_mini_admin') && user.staff_disabled)
      return json(res, 403, { error: 'This employee account has been disabled by the admin' });
    dropPresentedSession(req);
    startSession(res, user.id, null, [], req);
    if (user.role === 'mini_admin') audit(user.email, 'mini_admin.login', user.must_change_password ? 'temp password — change required' : '');
    if (user.role === 'tenant_mini_admin') audit(user.email, 'panel.mini_login', `${panel ? panel.slug : ''}${user.must_change_password ? ' temp password — change required' : ''}`);
    return json(res, 200, { user: userWithOwnedPanels(user) });
  }
  if (p === '/api/auth/logout' && req.method === 'POST') {
    const u = currentUser(req);
    // Log out inside login-as means leave the viewed customer and
    // return to the origin session/context — Gregory back on main
    // PoloViral, admin/mini back in their admin — never a tenant
    // landing/signup with the actor logged out.
    if (u && u.impersonated_by) {
      const restored = restoreOriginSession(req, res, u);
      if (restored && restored.ok) return json(res, 200, restored);
      endSession(req, res);
      const actor = accountById(u.impersonated_by);
      const tenantMiniOrigin = actor && actor.role === 'tenant_mini_admin';
      return json(res, 200, {
        ok: true, restored: false, code: restored && restored.code,
        message: restored && restored.error,
        returnTo: tenantMiniOrigin && u.panel_slug
          ? { path: `/panel/${u.panel_slug}/`, hash: '#/login', panelSlug: u.panel_slug }
          : { path: '/', hash: '#/login', panelSlug: u.panel_slug || '', url: mainReturnUrl(req, '#/login') || undefined },
      });
    }
    endSession(req, res);
    return json(res, 200, { ok: true, restored: false });
  }
  // Presence heartbeat from each open tab (~every 25s). Online is
  // derived from these rows, never from merely holding a login cookie.
  if (p === '/api/auth/presence' && req.method === 'POST') {
    const u = currentUser(req);
    if (!u) return json(res, 401, { error: 'Please sign in' });
    if (u.banned || (u.role === 'mini_admin' && u.staff_disabled))
      return json(res, 403, { error: 'This account is not active' });
    if (!validPresenceTab(body.tabId)) return json(res, 400, { error: 'Invalid tab id' });
    touchPresence(sessionHash(parseCookies(req).pv_session), presenceActorId(u), body.tabId);
    return json(res, 200, { ok: true, online: true, onlineWindowSeconds: PRESENCE_ONLINE_SECONDS });
  }
  // Tab-close beacon (pagehide): this tab is gone now. Other tabs /
  // devices keep the user online; with none left they are offline
  // immediately instead of lingering until the window expires.
  if (p === '/api/auth/presence/offline' && req.method === 'POST') {
    const u = currentUser(req);
    if (!u) return json(res, 200, { ok: true });
    if (!validPresenceTab(body.tabId)) return json(res, 400, { error: 'Invalid tab id' });
    db.prepare("UPDATE users SET last_seen_at = datetime('now') WHERE id = ?").run(presenceActorId(u));
    clearPresence(sessionHash(parseCookies(req).pv_session), body.tabId);
    return json(res, 200, { ok: true, online: false });
  }
  if (p === '/api/auth/me' && req.method === 'GET') {
    const u = currentUser(req);
    // Owned child panels drive Become-a-reseller vs Manage-my-panel
    // in the sidebar/top nav/dashboard. Main-panel accounts only;
    // summaries only (no markup/processors/provider data).
    return json(res, 200, { user: u ? userWithOwnedPanels(u) : null });
  }
  if (p === '/api/auth/return-to-admin' && req.method === 'POST') {
    const u = currentUser(req);
    if (!u || !u.impersonated_by)
      return json(res, 400, { error: 'You are not viewing as a customer, so there is no origin session to return to.' });
    const restored = restoreOriginSession(req, res, u);
    if (!restored || !restored.ok) {
      endSession(req, res);
      const actor = accountById(u.impersonated_by);
      const tenantMiniOrigin = actor && actor.role === 'tenant_mini_admin';
      return json(res, 200, {
        ok: true, restored: false, code: restored && restored.code,
        message: (restored && restored.error) || 'The account that started this view is no longer available — please sign in again.',
        returnTo: tenantMiniOrigin && u.panel_slug
          ? { path: `/panel/${u.panel_slug}/`, hash: '#/login', panelSlug: u.panel_slug }
          : { path: '/', hash: '#/login', panelSlug: u.panel_slug || '', url: mainReturnUrl(req, '#/login') || undefined },
      });
    }
    return json(res, 200, restored);
  }
  if (p === '/api/auth/google/start' && req.method === 'GET') {
    const g = googleConfig();
    if (!g.enabled || !g.clientId || !g.clientSecret) return json(res, 400, { error: 'Google sign-in is not set up yet' });
    if (panel && panel.suspended) return json(res, 403, { error: 'This panel is suspended' });
    if (!panel && tenantIntent(req, url))
      return json(res, 404, { error: 'This panel does not exist — check the panel address, or sign in on the main PoloViral panel', code: 'panel_not_found' });
    const redirectUri = googleRedirectUri(req);
    const canonicalOrigin = redirectUri.replace(/\/+$/, '');
    const reqHost = String(req.headers.host || '').toLowerCase().split(':')[0];
    const canonicalHost = (() => { try { return new URL(canonicalOrigin).hostname.toLowerCase(); } catch (_) { return ''; } })();
    const refId = strictInt(q.get('ref'));
    // Starting on a tenant subdomain/custom domain first bounces to
    // the canonical main origin, which sets the state cookie and
    // talks to Google with the ONE registered redirect URI. The
    // validated return origin + panel slug travel with the bounce;
    // a forged return origin is ignored by allowedGoogleReturnOrigin.
    if (reqHost && canonicalHost && reqHost !== canonicalHost) {
      const bounce = new URL(canonicalOrigin + '/api/auth/google/start');
      if (panel) bounce.searchParams.set('panel', panel.slug);
      bounce.searchParams.set('return_origin', requestOrigin(req));
      if (Number.isSafeInteger(refId) && refId > 0) bounce.searchParams.set('ref', String(refId));
      return json(res, 200, { url: bounce.toString() });
    }
    const returnOrigin = allowedGoogleReturnOrigin(req, panel, q.get('return_origin') || requestOrigin(req));
    const state = crypto.randomBytes(16).toString('hex');
    db.prepare("DELETE FROM oauth_states WHERE created_at < datetime('now', '-10 minutes')").run();
    // Carry the referral link's referrer through Google consent so a
    // NEW account created from Google is attributed like a password
    // sign-up — only when the referrer belongs to this same panel.
    const referrer = Number.isSafeInteger(refId) && refId > 0
      ? db.prepare('SELECT id FROM users WHERE id = ? AND COALESCE(panel_id,0)=?').get(refId, panel ? panel.id : 0) : null;
    db.prepare('INSERT INTO oauth_states (state, referred_by, panel_id, return_origin, redirect_uri) VALUES (?, ?, ?, ?, ?)')
      .run(state, referrer ? referrer.id : null, panel ? panel.id : null, returnOrigin, redirectUri);
    // Bind the state to this browser (login-CSRF defence) + short expiry.
    const oauthCookieDomain = sessionCookieDomain(req);
    res.setHeader('Set-Cookie', `pv_oauth=${state}; Path=/; HttpOnly; SameSite=Lax${cookieSecure(req)}${oauthCookieDomain}; Max-Age=600`);
    const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
      client_id: g.clientId, redirect_uri: redirectUri, response_type: 'code',
      scope: 'openid email profile', state,
    }).toString();
    return json(res, 200, { url: authUrl });
  }
  if (p === '/api/auth/google/handoff' && req.method === 'POST') {
    // One-time exchange for a verified custom domain after the
    // canonical Google callback. The token must belong to THIS panel
    // (resolved from the tenant host) and is deleted before the
    // session is issued, so replay can never sign in twice.
    const token = isStr(body.token) ? body.token.trim() : '';
    if (!/^[a-f0-9]{64}$/.test(token)) return json(res, 400, { error: 'Google sign-in link expired — try again' });
    const row = db.prepare("SELECT * FROM oauth_handoffs WHERE token_hash = ? AND expires_at > datetime('now')")
      .get(sessionHash(token));
    if (!row) return json(res, 400, { error: 'Google sign-in link expired — try again' });
    const claimed = db.prepare('DELETE FROM oauth_handoffs WHERE token_hash = ?').run(sessionHash(token));
    if (!claimed.changes) return json(res, 400, { error: 'Google sign-in link expired — try again' });
    if ((row.panel_id || 0) !== (panel ? panel.id : 0))
      return json(res, 403, { error: 'This Google sign-in belongs to a different panel' });
    const user = db.prepare('SELECT * FROM users WHERE id = ? AND COALESCE(panel_id,0)=?')
      .get(row.user_id, panel ? panel.id : 0);
    if (!user || user.banned || ((user.role === 'mini_admin' || user.role === 'tenant_mini_admin') && user.staff_disabled))
      return json(res, 403, { error: 'This account is not active' });
    if (panel && panel.suspended) return json(res, 403, { error: 'This panel is suspended' });
    dropPresentedSession(req);
    startSession(res, user.id, null, [], req);
    const destHash = (user.role === 'tenant_mini_admin' || (panel && user.id === panel.owner_user_id)) ? '#/panel-admin'
      : (user.role === 'admin' || user.role === 'mini_admin') ? '#/admin' : '#/dashboard';
    return json(res, 200, { ok: true, user: userWithOwnedPanels(user), destHash });
  }
  if (p === '/api/auth/forgot' && req.method === 'POST') {
    const email = isStr(body.email) ? body.email.trim().toLowerCase() : '';
    if (!mail.emailConfigured()) return json(res, 200, { sent: false, emailConfigured: false, message: 'Password reset email is not set up yet. Please contact support.' });
    if (ipRateLimited(req, 'forgot', 10, 60 * 60 * 1000))
      return json(res, 429, { error: 'Too many password reset requests — wait a while and try again' });
    const user = db.prepare('SELECT id FROM users WHERE email = ? AND COALESCE(panel_id,0)=?').get(email, panel ? panel.id : 0);
    // Resend cooldown: a second request within 60s neither sends another
    // mail nor invalidates the code already on its way.
    const recent = db.prepare("SELECT email FROM reset_codes WHERE email = ? AND last_sent_at > datetime('now', '-60 seconds')").get(email);
    if (user && !recent) {
      const code = String(crypto.randomInt(100000, 1000000));
      const { hash } = hashPassword(code, email);
      db.prepare(`INSERT INTO reset_codes (email, code_hash, expires_at, attempts, last_sent_at)
                  VALUES (?, ?, datetime('now', '+10 minutes'), 0, datetime('now'))
                  ON CONFLICT(email) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0, last_sent_at = datetime('now')`)
        .run(email, hash);
      try {
        await mail.sendEmail(email, 'Your PoloViral password reset code',
          `Your PoloViral password reset code is ${code}.\nIt expires in 10 minutes. If you did not request this, ignore this email.`);
      } catch (e) {
        // Do not leave a valid-but-undelivered code behind with the resend
        // cooldown blocking an immediate retry.
        db.prepare('DELETE FROM reset_codes WHERE email = ? AND code_hash = ?').run(email, hash);
        return json(res, 502, { error: 'Could not send the email: ' + e.message });
      }
    }
    // Neutral response either way, so account existence is not leaked.
    return json(res, 200, { sent: true, emailConfigured: true, message: 'If that email has an account, a 6-digit code is on its way.' });
  }
  if (p === '/api/auth/reset' && req.method === 'POST') {
    const email = isStr(body.email) ? body.email.trim().toLowerCase() : '';
    const scopedUser = db.prepare('SELECT id FROM users WHERE email = ? AND COALESCE(panel_id,0)=?').get(email, panel ? panel.id : 0);
    if (!scopedUser) return json(res, 400, { error: 'Code expired or not requested — request a new one' });
    const row = db.prepare('SELECT * FROM reset_codes WHERE email = ? AND expires_at > datetime(\'now\')').get(email);
    if (!row) return json(res, 400, { error: 'Code expired or not requested — request a new one' });
    if (row.attempts >= 5) return json(res, 400, { error: 'Too many attempts — request a new code' });
    const { hash } = hashPassword(isStr(body.code) || typeof body.code === 'number' ? String(body.code) : '', email);
    if (hash !== row.code_hash) {
      db.prepare('UPDATE reset_codes SET attempts = attempts + 1 WHERE email = ?').run(email);
      return json(res, 400, { error: 'Wrong code' });
    }
    if (!isStr(body.password)) return json(res, 400, { error: 'Password must be 6–128 characters' });
    const password = body.password;
    if (password.length < 6 || password.length > 128) return json(res, 400, { error: 'Password must be 6–128 characters' });
    const { salt, hash: ph } = hashPassword(password);
    db.prepare('UPDATE users SET pass_hash = ?, salt = ?, must_change_password = 0 WHERE id = ?').run(ph, salt, scopedUser.id);
    db.prepare('DELETE FROM reset_codes WHERE email = ?').run(email);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(scopedUser.id);
    return json(res, 200, { ok: true });
  }

  // ----- signed-in customer -----
  if (p.startsWith('/api/my-panels') || p.startsWith('/api/panel-admin/')) return panelApi(req, res, url, body);
  if (p.startsWith('/api/admin/')) return adminApi(req, res, url, body);
  if (p === '/api/order' && req.method === 'POST') {
    // Guest checkout is allowed; signed-in users pay from their wallet.
    const u = currentUser(req);
    if (u && u.banned) return json(res, 403, { error: 'This account has been banned' });
    const loginAsActor = u && u.impersonated_by ? loginAsOrderActor(u) : null;
    if (u && u.impersonated_by && !loginAsActor)
      return json(res, 403, viewOnlyError('placing orders (including mass orders and checkout)', u.impersonated_by_role));
    if (loginAsActor && loginAsActor.kind === 'mini' && body.payForOrder)
      return json(res, 403, { error: `${loginAsActor.label} can only place orders from the customer's wallet balance while signed in as them — checkout payment and adding funds are disabled in mini login-as. If their balance is not enough, the customer must add funds themselves.`, code: 'login_as_wallet_only' });
    return placeOrder(req, res, body, u, panel);
  }
  // Refill requests are removed from the shop by owner rule: no
  // Refill button in My Orders or guest tracking, on the main panel
  // or any child panel, for customers, guests or login-as sessions.
  // A stale page or direct call gets a clear refusal and nothing is
  // sent upstream. (The reseller API v2 `refill` action is denied too.)
  if (p === '/api/orders/refill' && req.method === 'POST') {
    return json(res, 410, { error: 'Refill requests are not available', code: 'refill_removed' });
  }
  // Pay-for-this-order recovery: check a checkout payment's true state
  // with Paystack (settles + dispatches if paid, closes cleanly if
  // abandoned/failed), or retry with a fresh checkout. Signed-in owners
  // use their order id/code; guests use the order code from tracking.
  if ((p === '/api/orders/check-payment' || p === '/api/orders/retry-payment') && req.method === 'POST') {
    const u = currentUser(req);
    if (u && u.banned) return json(res, 403, { error: 'This account has been banned' });
    const checkoutActor = u && u.impersonated_by ? loginAsFullPowerActor(u) : null;
    if (u && u.impersonated_by && !checkoutActor) return json(res, 403, viewOnlyError(p === '/api/orders/retry-payment' ? 'retrying checkout payment' : 'checking checkout payment', u.impersonated_by_role));
    let order = null;
    if (u && body.orderId) order = db.prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?').get(body.orderId, u.id);
    else if (body.code) {
      order = isStr(body.code) ? db.prepare('SELECT * FROM orders WHERE code = ? AND COALESCE(panel_id,0) = ?').get(body.code.trim(), panel ? panel.id : 0) : null;
      if (order && u && order.user_id !== u.id) order = null; // someone else's / guest order
      if (order && !u && order.user_id) order = null; // registered orders need sign-in
    }
    if (!order) return json(res, 404, { error: 'Order not found' });
    if (p === '/api/orders/check-payment') {
      if ((order.payment_state || 'paid') === 'paid') {
        auditLoginAs(u, checkoutActor, 'checkout_check', `checked checkout payment for order ${order.code} (paid)`);
        const rejection = await dispatchRejectionMessage(order, u ? u.currency : 'USD');
        return json(res, 200, { ok: true, code: order.code, status: order.status, paymentState: 'paid',
          message: rejection || 'Payment confirmed — this order is paid' });
      }
      const attempts = db.prepare('SELECT * FROM order_payments WHERE order_id = ? ORDER BY id DESC').all(order.id);
      if (!attempts.length) return json(res, 400, { error: 'This order has no checkout payment to check' });
      // Check every attempt, not just the latest: an earlier attempt
      // may be the one that actually got paid.
      let r = null;
      for (const pay of attempts) {
        const one = await verifyOrderPayment(pay.reference, 'check-status');
        if (one.state === 'success') { r = one; break; }
        // Report the most-live state, not the oldest attempt's failure.
        const rank = { pending: 3, mismatch: 2, failed: 1 };
        if (!r || (rank[one.state] || 0) > (rank[r.state] || 0)) r = one;
      }
      const fresh = r.order || db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
      auditLoginAs(u, checkoutActor, 'checkout_check', `checked checkout payment for order ${fresh.code} (${r.state})`);
      const rejection = r.state === 'success'
        ? await dispatchRejectionMessage(fresh, u ? u.currency : 'USD') : null;
      const messages = {
        success: rejection || 'Payment confirmed — your order is paid and being processed',
        failed: 'That checkout was not completed, so this order was not charged. You can retry payment below.',
        mismatch: 'The payment amount does not match this order — contact support',
        pending: 'The payment processor is still confirming this payment — check again shortly',
      };
      return json(res, 200, { ok: true, code: fresh.code, status: fresh.status,
        paymentState: fresh.payment_state, state: r.state, message: messages[r.state] || messages.pending });
    }
    // retry-payment: fresh checkout for an unpaid, undispatched order.
    if ((order.payment_state || 'paid') === 'paid')
      return json(res, 400, { error: 'This order is already paid' });
    if (order.provider_order_id)
      return json(res, 400, { error: 'This order is already being processed' });
    const lastPay = db.prepare('SELECT * FROM order_payments WHERE order_id = ? ORDER BY id DESC LIMIT 1').get(order.id);
    if (body.country !== undefined && (!isStr(body.country) || !fx.COUNTRIES.some((c) => c.code === body.country.trim().toUpperCase())))
      return json(res, 400, { error: 'Unknown country' });
    const country = fx.countryByCode(String(body.country || (lastPay && lastPay.gateway_country) || (u ? u.country : 'KE')).trim().toUpperCase());
    const currency = lastPay ? lastPay.currency : country.currency;
    // Guest retry must prove the payment email used at checkout: the
    // order code alone never reveals it or spawns checkout attempts.
    if (!u) {
      const supplied = isStr(body.email) ? body.email.trim().toLowerCase() : '';
      const stored = String(order.payment_email || order.guest_email || '').trim().toLowerCase();
      if (!supplied || !stored || supplied !== stored)
        return json(res, 403, { error: 'Enter the email you used while paying to retry this payment' });
    }
    const { email, error: emailErr } = resolvePaymentEmail(body,
      order.payment_email || order.guest_email || (u ? u.email : ''));
    if (emailErr) return json(res, 400, { error: emailErr });
    if (!checkoutAvailable(country.code, currency, order.panel_id || 0))
      return json(res, 400, { error: 'Instant checkout is not available for your country/currency yet — please add funds to your wallet first.', checkoutUnavailable: true });
    // Reopen a cleanly-closed unpaid order for the fresh attempt.
    if (order.status === 'Cancelled' && order.payment_state === 'unpaid')
      db.prepare("UPDATE orders SET status = 'Pending', payment_state = 'awaiting_payment', cancel_reason = '', cancelled_by = '', updated_at = datetime('now') WHERE id = ?").run(order.id);
    order = db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
    try {
      const co = await startOrderCheckout(req, order, { country: country.code, currency, email });
      auditLoginAs(u, checkoutActor, 'checkout_retry', `retried checkout for order ${order.code} ${co.chargeDisplay} via ${co.processor} ${co.reference}`);
      return json(res, 200, { ok: true, checkout: true, code: order.code, charge: co.chargeDisplay,
        reference: co.reference, redirectUrl: co.redirectUrl, paymentEmail: u ? email : undefined,
        message: `Redirecting to ${co.processor} to pay ${co.chargeDisplay} for this order…` });
    } catch (e) {
      auditLoginAs(u, checkoutActor, 'checkout_retry_failed', `failed to retry checkout for order ${order.code}: ${e.message}`);
      if (e.belowMinimum)
        return json(res, 400, { error: e.message, code: order.code, belowMinimum: true, minimumDisplay: e.minimumDisplay });
      return json(res, 502, { error: `Could not start the checkout payment: ${e.message}. Your order ${order.code} is saved unpaid — you can retry payment.`,
        code: order.code, checkoutFailed: true });
    }
  }
  const user = requireUser(req, res);
  if (!user) return; // requireUser already responded
  const fullPowerActor = user.impersonated_by ? loginAsFullPowerActor(user) : null;
  const blockImpersonated = (action = 'making changes to this account', allowFullPower = false) => {
    if (!user.impersonated_by || (allowFullPower && fullPowerActor)) return false;
    json(res, 403, viewOnlyError(action, user.impersonated_by_role));
    return true;
  };
  if (p === '/api/orders' && req.method === 'GET') {
    // Sync this customer's open orders first so status tabs, filters and
    // counts reflect the provider's current state, not the last poll.
    const vis = visibleOrdersWhere(user);
    const openRows = db.prepare(`SELECT * FROM orders WHERE ${vis.where} AND status IN ('Pending','In Progress','Partial')
                                 AND provider_order_id != '' ORDER BY id DESC LIMIT 200`).all(...vis.args);
    await syncOrdersBounded(openRows);
    // Optional search (code / numeric ID / link / guest email). An
    // exact code/ID match always finds that order within this
    // customer's visible scope (own orders + reflected panel orders
    // for a panel owner), whatever status tab is active; partial
    // searches still respect the status tab.
    const search = (q.get('search') || '').trim();
    const searchLike = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
    const searchCond = search ? `(code LIKE ? ESCAPE '\\' OR link LIKE ? ESCAPE '\\' OR guest_email LIKE ? ESCAPE '\\')` : '';
    const searchArgs = search ? [searchLike, searchLike, searchLike] : [];
    const matchWhere = search ? `(${vis.where}) AND ((code = ? OR CAST(id AS TEXT) = ?) OR ${searchCond})` : vis.where;
    const matchArgs = search ? [...vis.args, search, search, ...searchArgs] : vis.args;
    // Paged mode (used by the My Orders list): ?status=&search=&page=&pageSize=
    // filters and pages in SQL, so a customer with 1,000+ orders only
    // ever downloads one page. Per-status counts cover the search set
    // (all their orders when not searching).
    if (q.has('page') || q.has('pageSize') || q.has('status') || search) {
      const status = (q.get('status') || '').trim();
      const counts = {};
      for (const st of ORDER_STATUSES)
        counts[st] = db.prepare(`SELECT COUNT(*) c FROM orders WHERE ${matchWhere} AND status = ?`).get(...matchArgs, st).c;
      counts.All = db.prepare(`SELECT COUNT(*) c FROM orders WHERE ${matchWhere}`).get(...matchArgs).c;
      // With a status tab + search, an exact code/ID hit is included
      // even when its status differs from the tab (filter veto removed,
      // scope untouched); other rows must match tab + search.
      const listWhere = status && search
        ? `(${vis.where}) AND ((code = ? OR CAST(id AS TEXT) = ?) OR (status = ? AND ${searchCond}))`
        : status ? `(${matchWhere}) AND status = ?` : matchWhere;
      const listArgs = status && search
        ? [...vis.args, search, search, status, ...searchArgs]
        : status ? [...matchArgs, status] : matchArgs;
      const total = db.prepare(`SELECT COUNT(*) c FROM orders WHERE ${listWhere}`).get(...listArgs).c;
      let { page, pageSize } = parsePage(q);
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      if (page > totalPages) page = totalPages;
      let rows = db.prepare(`SELECT * FROM orders WHERE ${listWhere} ORDER BY id DESC LIMIT ? OFFSET ?`)
        .all(...listArgs, pageSize, (page - 1) * pageSize);
      rows = await syncOrdersBounded(rows);
      return json(res, 200, {
        orders: await Promise.all(rows.map((o) => orderView(o, user, reqLocale(req)))),
        counts, total, page, pageSize, totalPages,
      });
    }
    let rows = db.prepare(`SELECT * FROM orders WHERE ${vis.where} ORDER BY id DESC LIMIT 200`).all(...vis.args);
    rows = await syncOrdersBounded(rows);
    return json(res, 200, { orders: await Promise.all(rows.map((o) => orderView(o, user, reqLocale(req)))) });
  }
  if (p === '/api/orders/cancel' && req.method === 'POST') {
    if (blockImpersonated('cancelling orders', true)) return;
    const visC = visibleOrdersWhere(user);
    const order = db.prepare(`SELECT * FROM orders WHERE id = ? AND ${visC.where}`).get(body.orderId, ...visC.args);
    if (!order) return json(res, 404, { error: 'Order not found' });
    const r = fullPowerActor
      ? await cancelOrder(order, `${fullPowerActor.label.toLowerCase()} (login-as)`, fullPowerActor.auditActor,
          (o) => auditLoginAs(user, fullPowerActor, 'order_cancel', `cancelled order ${o.code}`))
      : await cancelOrder(order, order.panel_id && order.user_id !== user.id ? 'panel owner' : 'customer', user.email);
    return json(res, r.ok ? 200 : 400, r.ok ? { order: await orderView(r.order, user, reqLocale(req)) }
      : { ...r, error: scrubMiniText(r.error || '', [order.provider_order_id]) || 'This order could not be cancelled' });
  }
  if (p === '/api/wallet' && req.method === 'GET') {
    if (impersonatedByMini(user)) {
      // Customer wallet balance is visible to the employee (needed to
      // place wallet orders for them), but no spending total,
      // deposit/ledger amounts, referral % or payment methods — and
      // add/remove funds and checkout remain blocked.
      const freshMini = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
      return json(res, 200, {
        balance: await fx.formatPrice(freshMini.balance_micro, freshMini.currency, reqLocale(req)),
        spending: 'Hidden', balanceMicro: freshMini.balance_micro,
        currency: freshMini.currency, balanceHidden: false,
        referralPercent: null, referralCount: 0, referralEarningsMicro: 0,
        referralEarnings: 'Hidden', gatewaysConfigured: false,
        paymentMethods: [], paystackAvailable: false, flutterwaveAvailable: false,
        pawapayAvailable: false, heleketAvailable: false, instantAvailable: false, deposits: [], ledger: [],
      });
    }
    const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    const deposits = db.prepare('SELECT * FROM deposits WHERE user_id = ? ORDER BY id DESC LIMIT 50').all(user.id);
    const ledger = db.prepare('SELECT * FROM ledger WHERE user_id = ? ORDER BY id DESC LIMIT 50').all(user.id);
    return json(res, 200, {
      balance: await fx.formatPrice(fresh.balance_micro, fresh.currency, reqLocale(req)),
      spending: await fx.formatPrice(fresh.spent_micro, fresh.currency, reqLocale(req)),
      balanceMicro: fresh.balance_micro, currency: fresh.currency,
      referralPercent: user.panel_id ? ((db.prepare('SELECT referral_pct FROM panels WHERE id=?').get(user.panel_id)||{}).referral_pct || 0) : referralPercent(),
      referralCount: db.prepare('SELECT COUNT(*) c FROM users WHERE referred_by = ?').get(user.id).c,
      referralEarningsMicro: db.prepare("SELECT COALESCE(SUM(amount_micro),0) s FROM ledger WHERE user_id = ? AND type = 'referral'").get(user.id).s,
      referralEarnings: await fx.formatPrice(
        db.prepare("SELECT COALESCE(SUM(amount_micro),0) s FROM ledger WHERE user_id = ? AND type = 'referral'").get(user.id).s,
        fresh.currency, reqLocale(req)),
      gatewaysConfigured: db.prepare('SELECT COUNT(*) c FROM gateways WHERE panel_id=?').get(user.panel_id || 0).c > 0,
      paymentMethods: customerPaymentMethods(fresh.country, user.panel_id || 0),
      paystackAvailable: paystackCheckoutAvailable(fresh.country, fresh.currency, user.panel_id || 0),
      flutterwaveAvailable: !!flutterwaveIntegrated(fresh.country, user.panel_id || 0) && flutterwave.SUPPORTED_CURRENCIES.includes(fresh.currency),
      pawapayAvailable: !!pawapayIntegrated(fresh.country, user.panel_id || 0) && pawapay.canCharge(fresh.country, fresh.currency),
      heleketAvailable: !!heleketIntegrated(fresh.country, user.panel_id || 0),
      instantAvailable: checkoutAvailable(fresh.country, fresh.currency, user.panel_id || 0),
      fxRate: (await fx.getRates())[fresh.currency] || fx.FALLBACK_RATES[fresh.currency] || 1,
      deposits, ledger,
    });
  }
  if (p === '/api/wallet/deposit' && req.method === 'POST')
    return createWalletDeposit(req, res, user, body,
      (action) => blockImpersonated(action, true), fullPowerActor);
  if (p === '/api/wallet/deposit/check' && req.method === 'POST')
    return checkWalletDeposit(req, res, user, body,
      (action) => blockImpersonated(action, true), fullPowerActor);
  if (p === '/api/tickets' && req.method === 'GET') {
    const rows = db.prepare('SELECT * FROM tickets WHERE user_id = ? ORDER BY id DESC LIMIT 100').all(user.id);
    for (const t of rows) t.messages = db.prepare('SELECT * FROM ticket_messages WHERE ticket_id = ? ORDER BY id').all(t.id);
    return json(res, 200, { tickets: rows });
  }
  if (p === '/api/tickets' && req.method === 'POST') {
    if (blockImpersonated('opening support tickets as this customer', true)) return;
    if (!isStr(body.subject) || !isStr(body.message) || !body.subject.trim() || !body.message.trim())
      return json(res, 400, { error: 'Add a subject and a message' });
    // Ticket-spam guard: unlimited creation flooded admin + DB (chaos round).
    const openCount = db.prepare("SELECT COUNT(*) c FROM tickets WHERE user_id = ? AND status != 'closed'").get(user.id).c;
    if (openCount >= 10) return json(res, 429, { error: 'You already have 10 open tickets — please reply on one of those or wait for support to close some' });
    const ins = db.prepare('INSERT INTO tickets (user_id, subject, panel_id) VALUES (?, ?, ?)').run(user.id, body.subject.slice(0, 200), user.panel_id || null);
    db.prepare('INSERT INTO ticket_messages (ticket_id, author, body) VALUES (?, \'customer\', ?)').run(ins.lastInsertRowid, (isStr(body.message) ? body.message : '').slice(0, 4000));
    auditLoginAs(user, fullPowerActor, 'ticket_create', `opened support ticket #${ins.lastInsertRowid} (${body.subject.trim().slice(0, 200)})`);
    return json(res, 200, { ok: true, ticketId: ins.lastInsertRowid });
  }
  if (p === '/api/tickets/reply' && req.method === 'POST') {
    if (blockImpersonated('replying to support tickets as this customer', true)) return;
    const t = db.prepare('SELECT * FROM tickets WHERE id = ? AND user_id = ?').get(body.ticketId, user.id);
    if (!t) return json(res, 404, { error: 'Ticket not found' });
    if (!isStr(body.message) || !body.message.trim()) return json(res, 400, { error: 'Write a message first' });
    const msgCount = db.prepare('SELECT COUNT(*) c FROM ticket_messages WHERE ticket_id = ?').get(t.id).c;
    if (msgCount >= 200) return json(res, 429, { error: 'This ticket is very long — please open a new ticket so support can follow it' });
    db.prepare('INSERT INTO ticket_messages (ticket_id, author, body) VALUES (?, \'customer\', ?)').run(t.id, (isStr(body.message) ? body.message : '').slice(0, 4000));
    db.prepare('UPDATE tickets SET status = \'open\' WHERE id = ?').run(t.id);
    auditLoginAs(user, fullPowerActor, 'ticket_reply', `replied to support ticket #${t.id}`);
    return json(res, 200, { ok: true });
  }
  if (p === '/api/profile/password' && req.method === 'POST') {
    if (blockImpersonated('changing this customer\'s password')) return;
    const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    if (!isStr(body.current) || !isStr(body.next) || !isStr(body.confirm))
      return json(res, 400, { error: 'Passwords must be text' });
    if (fresh.pass_hash && !checkPassword(body.current, fresh)) return json(res, 400, { error: 'Current password is wrong' });
    if (body.next.length < 6 || body.next.length > 128) return json(res, 400, { error: 'New password must be 6–128 characters' });
    if (body.next !== body.confirm) return json(res, 400, { error: 'New passwords do not match' });
    if (fresh.must_change_password && body.next === body.current)
      return json(res, 400, { error: 'Choose a new password — it cannot be the temporary one' });
    const { salt, hash } = hashPassword(body.next);
    db.prepare('UPDATE users SET pass_hash = ?, salt = ?, must_change_password = 0 WHERE id = ?').run(hash, salt, user.id);
    if (fresh.must_change_password) audit(user.email, user.role === 'mini_admin' ? 'mini_admin.password_changed' : 'auth.temp_password_changed', 'temporary password replaced');
    const token = parseCookies(req).pv_session;
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(user.id, token ? sessionHash(token) : '');
    return json(res, 200, { ok: true });
  }
  if (p === '/api/profile/country' && req.method === 'POST') {
    if (blockImpersonated('changing this customer\'s country/currency')) return;
    const c = isStr(body.country) ? fx.COUNTRIES.find((x) => x.code === body.country.trim().toUpperCase()) : null;
    if (!c) return json(res, 400, { error: 'Unknown country' });
    db.prepare('UPDATE users SET country = ?, currency = ? WHERE id = ?').run(c.code, c.currency, user.id);
    return json(res, 200, { ok: true, currency: c.currency });
  }
  // ----- reseller API key (customer self-service) -----
  if (p === '/api/profile/apikey' && req.method === 'GET') {
    const row = apikeys.getKeyRow(user.id);
    return json(res, 200, {
      hasKey: !!row,
      masked: apikeys.maskedOf(row),
      enabled: row ? !!row.enabled : false,
      ipWhitelist: row ? row.ip_whitelist : '',
      lastUsedAt: row ? row.last_used_at : null,
      regeneratedAt: row ? row.regenerated_at : null,
      endpoint: siteUrl(req).replace(/\/+$/, '') + '/api/v2',
    });
  }
  if (p === '/api/profile/apikey/generate' && req.method === 'POST') {
    if (blockImpersonated('generating or regenerating this customer\'s API key', true)) return;
    // Also serves as Regenerate: the stored hash is replaced, so the old
    // key stops working immediately. The full key is returned only here.
    const key = apikeys.generateKey(user.id);
    if (!fullPowerActor) audit(user.email, 'api.key_generate', 'reseller API key generated/regenerated');
    auditLoginAs(user, fullPowerActor, 'api_key_generate', 'generated/regenerated reseller API key');
    const row = apikeys.getKeyRow(user.id);
    return json(res, 200, { ok: true, apiKey: key, masked: apikeys.maskedOf(row), enabled: !!row.enabled, regeneratedAt: row.regenerated_at });
  }
  if (p === '/api/profile/apikey/whitelist' && req.method === 'POST') {
    if (blockImpersonated('changing this customer\'s API IP whitelist', true)) return;
    const row = apikeys.getKeyRow(user.id);
    if (!row) return json(res, 400, { error: 'Generate an API key first' });
    if (body.ips !== undefined && !isStr(body.ips)) return json(res, 400, { error: 'IP whitelist must be text' });
    const entries = apikeys.parseWhitelist(body.ips || '');
    for (const e of entries) {
      if (!apikeys.validWhitelistEntry(e)) return json(res, 400, { error: `Not a valid IP or CIDR range: ${e}` });
    }
    db.prepare('UPDATE api_keys SET ip_whitelist = ? WHERE user_id = ?').run(entries.join(', '), user.id);
    auditLoginAs(user, fullPowerActor, 'api_whitelist', `changed reseller API IP whitelist (${entries.length} entr${entries.length === 1 ? 'y' : 'ies'})`);
    return json(res, 200, { ok: true, ipWhitelist: entries.join(', ') });
  }
  return json(res, 404, { error: 'Not found' });
}

function safeUser(u) {
  const stack = parseOriginStack(u.origin_stack);
  const origin = stack.length ? stack[stack.length - 1] : null;
  const actor = u.impersonated_by ? loginAsActor(u) : null;
  const miniTestView = !!u.impersonated_by && (u.role === 'mini_admin' || u.role === 'tenant_mini_admin');
  return { id: u.id, email: u.email, name: u.name, role: u.role, banned: !!u.banned, country: u.country, currency: u.currency, balanceMicro: (u.role === 'mini_admin' || u.role === 'tenant_mini_admin') ? 0 : u.balance_micro, referredBy: u.referred_by || null, impersonated: !!u.impersonated_by, impersonatedByRole: u.impersonated_by_role || null, impersonatedByEmail: u.impersonated_by_email || null, originPanelSlug: origin ? origin.panelSlug : null, viewOnly: !!u.impersonated_by && !actor, miniTestView, canPlaceOrders: !!actor, loginAsFullPower: !!actor && actor.kind !== 'mini', loginAsActorKind: actor ? actor.kind : null, loginAsUltimateKind: actor ? actor.ultimateKind : null, loginAsUltimateEmail: actor ? actor.auditActor : null, balanceHidden: u.role === 'mini_admin' || u.role === 'tenant_mini_admin', mustChangePassword: !!u.must_change_password, staffDisabled: !!u.staff_disabled, panelId: u.panel_id || null, panelSlug: u.panel_slug || null };
}
const ORDER_STATUSES = ['Pending', 'In Progress', 'Completed', 'Partial', 'Cancelled', 'Refunded'];
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
function validYmd(s) {
  if (!YMD_RE.test(s || '')) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
/**
 * Shared WHERE builder for the admin orders list + CSV export.
 * Filters combine (AND): status, search, Nairobi date range, customer,
 * provider — except that an exact order-code / numeric-ID search match
 * always finds that order within its scope (see ordersWhere). Dates use the same Africa/Nairobi bucketing as the profit
 * report: created_at is stored in UTC and Nairobi is UTC+3 year-round,
 * so an order's Nairobi date is date(created_at, '+3 hours').
 *   status       exact status (skipped when includeStatus is false, so
 *                per-status tab counts can reuse the other filters)
 *   search       order code / numeric id / provider order id (exact) or
 *                link (substring)
 *   from, to     YYYY-MM-DD, inclusive, on the Nairobi date
 *   customerType 'guest' (user_id IS NULL) | 'registered' | 'all'
 *   customer     numeric user id, or text matched against the account
 *                email/name and the guest email (substring)
 *   providerId   numeric provider id
 * Expects the query to LEFT JOIN users AS u (and providers AS pr).
 * Callers validate from/to/providerId first (see parseOrdersQuery).
 */
function ordersWhere(q, { includeStatus = true, mini = false } = {}) {
  // Scope (mini = main-panel orders only) is never bypassed. The other
  // filters (status/date/customer/provider) combine with a normal
  // search, BUT an exact order-code / numeric-ID match always finds
  // that order inside its scope, whatever filters are left active —
  // pasting a code into a list still sitting on the wrong status tab
  // or an old date range must not answer "no orders match" for an
  // order that exists (owner report 2026-12-13). Non-exact rows still
  // have to pass every filter, so partial searches behave as before.
  const scope = mini ? ['o.panel_id IS NULL'] : [];
  const filters = []; const filterArgs = [];
  const status = (q.get('status') || '').trim();
  if (includeStatus && status) { filters.push('o.status = ?'); filterArgs.push(status); }
  const search = (q.get('search') || '').trim();
  let searchCond = ''; const searchArgs = [];
  if (search) {
    const like = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
    // Also matches the payment email (order + any payment attempt), so
    // entering the email a customer paid with retrieves their orders.
    searchCond = mini
      ? `(o.code = ? OR CAST(o.id AS TEXT) = ? OR o.code LIKE ? ESCAPE '\\' OR o.link LIKE ? ESCAPE '\\' OR o.guest_email LIKE ? ESCAPE '\\')`
      : `(o.code = ? OR CAST(o.id AS TEXT) = ? OR o.code LIKE ? ESCAPE '\\' OR o.provider_order_id = ? OR o.link LIKE ? ESCAPE '\\'
      OR o.payment_email LIKE ? ESCAPE '\\' OR o.guest_email LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\'
      OR EXISTS (SELECT 1 FROM panels pn WHERE pn.id = o.panel_id AND (pn.name LIKE ? ESCAPE '\\' OR pn.slug LIKE ? ESCAPE '\\'))
      OR EXISTS (SELECT 1 FROM panels pn JOIN users ow ON ow.id = pn.owner_user_id WHERE pn.id = o.panel_id AND ow.email LIKE ? ESCAPE '\\')
      OR EXISTS (SELECT 1 FROM order_payments op WHERE op.order_id = o.id AND op.payment_email LIKE ? ESCAPE '\\'))`;
    if (mini) searchArgs.push(search, search, like, like, like);
    else searchArgs.push(search, search, like, search, like, like, like, like, like, like, like, like);
  }
  const from = q.get('from'); const to = q.get('to');
  if (from) { filters.push(`date(o.created_at, '+3 hours') >= ?`); filterArgs.push(from); }
  if (to) { filters.push(`date(o.created_at, '+3 hours') <= ?`); filterArgs.push(to); }
  const customerType = q.get('customerType') || 'all';
  if (customerType === 'guest') filters.push('o.user_id IS NULL');
  else if (customerType === 'registered') filters.push('o.user_id IS NOT NULL');
  const customer = (q.get('customer') || '').trim();
  if (customer) {
    if (/^\d+$/.test(customer)) { filters.push('o.user_id = ?'); filterArgs.push(Number(customer)); }
    else {
      const like = `%${customer.replace(/[\\%_]/g, '\\$&')}%`;
      filters.push(mini
        ? `(u.email LIKE ? ESCAPE '\\' OR u.name LIKE ? ESCAPE '\\' OR o.guest_email LIKE ? ESCAPE '\\')`
        : `(u.email LIKE ? ESCAPE '\\' OR u.name LIKE ? ESCAPE '\\' OR o.guest_email LIKE ? ESCAPE '\\'
        OR o.payment_email LIKE ? ESCAPE '\\'
        OR EXISTS (SELECT 1 FROM panels pn WHERE pn.id = o.panel_id AND (pn.name LIKE ? ESCAPE '\\' OR pn.slug LIKE ? ESCAPE '\\'))
        OR EXISTS (SELECT 1 FROM panels pn JOIN users ow ON ow.id = pn.owner_user_id WHERE pn.id = o.panel_id AND ow.email LIKE ? ESCAPE '\\')
        OR EXISTS (SELECT 1 FROM order_payments op WHERE op.order_id = o.id AND op.payment_email LIKE ? ESCAPE '\\'))`);
      if (mini) filterArgs.push(like, like, like); else filterArgs.push(like, like, like, like, like, like, like, like);
    }
  }
  const providerId = (q.get('providerId') || '').trim();
  if (providerId) { filters.push('o.provider_id = ?'); filterArgs.push(Number(providerId)); }
  let conds; let args;
  if (!search) { conds = [...scope, ...filters]; args = filterArgs; }
  else if (!filters.length) { conds = [...scope, searchCond]; args = searchArgs; }
  else {
    conds = [...scope, `((o.code = ? OR CAST(o.id AS TEXT) = ?) OR (${filters.join(' AND ')} AND ${searchCond}))`];
    args = [search, search, ...filterArgs, ...searchArgs];
  }
  return { where: conds.length ? ` WHERE ${conds.join(' AND ')}` : '', args };
}
/** Validate the date/provider params shared by the orders list + export.
 *  Returns an error string, or null when the params are usable. */
function ordersQueryError(q) {
  const from = q.get('from'); const to = q.get('to');
  if ((from && !validYmd(from)) || (to && !validYmd(to))) return 'Dates must be real calendar dates in YYYY-MM-DD form';
  if (from && to && from > to) return 'The from date must be on or before the to date';
  const providerId = (q.get('providerId') || '').trim();
  if (providerId && !/^\d+$/.test(providerId)) return 'Invalid provider filter';
  return null;
}
function parsePage(q, defaultSize = 50, maxSize = 200) {
  let page = parseInt(q.get('page'), 10); if (!Number.isFinite(page) || page < 1) page = 1;
  let pageSize = parseInt(q.get('pageSize'), 10);
  if (!Number.isFinite(pageSize) || pageSize < 1) pageSize = defaultSize;
  if (pageSize > maxSize) pageSize = maxSize;
  return { page, pageSize };
}
// Initial/final count clarification (owner request): initial is the
// real count before the order — captured by PoloViral itself just
// before dispatch where the count is public, otherwise the
// provider-reported start_count. Never invented. Delivered is
// quantity - remains. Finished orders show final = initial + delivered;
// open orders show current (est.) = initial + delivered so far, with
// remains alongside. Until the initial count is confirmed it stays
// null and the customer side shows "Counting".
function orderCounts(o) {
  const initialCount = Number.isSafeInteger(o.start_count) && o.start_count >= 0 ? o.start_count : null;
  const remains = Number.isSafeInteger(o.remains) && o.remains >= 0
    ? Math.min(o.quantity, o.remains) : null;
  const deliveredCount = o.status === 'Completed' ? o.quantity
    : remains == null ? null : Math.max(0, o.quantity - remains);
  const finished = ['Completed', 'Partial', 'Cancelled', 'Refunded'].includes(o.status);
  const estimated = initialCount != null && deliveredCount != null
    ? initialCount + deliveredCount : null;
  return {
    initialCount,
    initialCountSource: o.start_count_source || null,
    initialCountCapturedAt: o.start_count_captured_at || null,
    deliveredCount,
    currentCount: finished ? null : estimated,
    finalCount: finished ? estimated : null,
    countsReported: initialCount != null,
  };
}
async function orderView(o, viewer, locale) {
  const s = db.prepare('SELECT name, cancel_supported, refill FROM services WHERE id = ?').get(o.service_id);
  const open = ['Pending', 'In Progress', 'Partial'].includes(o.status);
  const actorInfo = viewer && viewer.impersonated_by ? loginAsOrderActor(viewer) : null;
  const fullPower = !!actorInfo && actorInfo.kind !== 'mini';
  const viewOnly = !!(viewer && viewer.impersonated_by) && !fullPower;
  const canCancel = !viewOnly && open && (!o.provider_order_id || !!(s && s.cancel_supported));
  const lastRefill = latestRefill(o.id);
  const canRefill = false; // refill requests removed from the shop (main + child panels)
  const panelRow = o.panel_id ? db.prepare('SELECT id, name, slug, owner_user_id FROM panels WHERE id = ?').get(o.panel_id) : null;
  const viewerOwnsPanel = !!(panelRow && viewer && panelRow.owner_user_id === viewer.id);
  const reflected = !!(panelRow && viewer && viewer.id !== o.user_id && (viewerOwnsPanel || viewer.role === 'admin'));
  const customerRow = reflected && o.user_id ? db.prepare('SELECT email, name FROM users WHERE id = ?').get(o.user_id) : null;
  // Pay-for-this-order payment truth: latest attempt + exact locked amount.
  const pay = db.prepare('SELECT * FROM order_payments WHERE order_id = ? ORDER BY id DESC LIMIT 1').get(o.id);
  const paymentState = o.payment_state || 'paid';
  return {
    id: o.id, code: o.code, service: s ? s.name : '', link: o.link, quantity: o.quantity,
    source: o.source || 'web',
    paymentState,
    paymentLabel: paymentState === 'paid' ? 'Paid'
      : paymentState === 'awaiting_payment' ? 'Awaiting payment' : 'Unpaid — payment not completed',
    payAmount: pay && !impersonatedByMini(viewer) ? minorDisplay(pay.currency, pay.minor_amount, locale) : undefined,
    payReference: pay && !impersonatedByMini(viewer) ? pay.reference : undefined,
    canCheckPayment: !reflected && !viewOnly && paymentState === 'awaiting_payment' && !!pay,
    canRetryPayment: !reflected && !viewOnly && paymentState !== 'paid' && !o.provider_order_id && !!pay,
    viewOnly: viewOnly || undefined,
    remains: o.remains, ...orderCounts(o),
    ...(impersonatedByMini(viewer) ? { initialCountSource: undefined } : {}),
    status: o.status,
    charge: viewer && viewer.role === 'admin' ? await fx.formatKsh(o.charge_micro)
      : await fx.formatPrice(o.charge_micro, viewer ? viewer.currency : 'USD', locale),
    chargeMicro: o.charge_micro, createdAt: o.created_at, cancelledBy: o.cancelled_by || undefined,
    panelId: panelRow ? panelRow.id : null,
    panelName: panelRow && (reflected || viewerOwnsPanel || (viewer && viewer.role === 'admin')) ? panelRow.name : undefined,
    panelSlug: panelRow && (reflected || viewerOwnsPanel || (viewer && viewer.role === 'admin')) ? panelRow.slug : undefined,
    viaPanel: reflected || undefined,
    panelCustomerEmail: customerRow ? customerRow.email : (reflected ? (o.guest_email || undefined) : undefined),
    panelCustomerName: customerRow ? (customerRow.name || undefined) : undefined,
    wholesaleMicro: reflected ? (o.wholesale_charged ? Math.max(0, (o.wholesale_micro || 0) - (o.wholesale_refunded_micro || 0)) : 0) : undefined,
    wholesaleCharge: reflected ? await fx.formatPrice(o.wholesale_charged ? Math.max(0, (o.wholesale_micro || 0) - (o.wholesale_refunded_micro || 0)) : 0, viewer && viewer.role === 'admin' ? 'KES' : (viewer ? viewer.currency : 'USD'), locale) : undefined,
    cancelReason: viewer && viewer.role === 'admin' && !viewer.impersonated_by
      ? (o.cancel_reason || undefined)
      : (scrubMiniText(o.cancel_reason || '', [o.provider_order_id]) || undefined), canCancel, canRefill,
    refillStatus: lastRefill ? lastRefill.status : undefined,
    cancelDisabledReason: viewOnly && open ? (impersonatedByMini(viewer)
        ? 'Cancelling is disabled in mini login-as — return to mini admin and cancel from the Orders section.'
        : 'View-only as this customer — cancelling is disabled. Return to admin to act on this order.')
      : !open ? `Order is already ${o.status} — it cannot be cancelled`
      : (o.provider_order_id && s && !s.cancel_supported ? 'Provider does not allow cancelling this order' : undefined),
    // Provider identity is admin-only, unconditionally: customers
    // must never see provider separation (catalogue/search/order/
    // track), even if a future customer query joins provider_name.
    provider: viewer && viewer.role === 'admin'
      ? (o.provider_name || (db.prepare('SELECT name FROM providers WHERE id = ?').get(o.provider_id) || {}).name || undefined)
      : undefined,
    userEmail: viewer && viewer.role === 'admin' ? (o.user_email || undefined) : undefined,
    // Admin detail fields (order detail view): who placed it, where it
    // points, provider ids and money actually paid/refunded. Admin-only
    // so supplier/customer internals never leak to customers/guests.
    ...(viewer && viewer.role === 'admin' ? {
      userId: o.user_id || null, userName: o.user_name || undefined,
      providerOrderId: o.provider_order_id || undefined,
      providerStatus: o.provider_status || undefined,
      providerStatusCheckedAt: o.provider_status_checked_at || undefined,
      runs: o.runs || undefined, intervalMin: o.interval_min || undefined,
      startCount: orderCounts(o).initialCount,
      providerStartCount: o.provider_start_count != null ? o.provider_start_count : null,
      refundedMicro: o.refunded_micro || 0,
      refunded: await fx.formatKsh(o.refunded_micro || 0),
      paidMicro: o.paid_micro != null ? o.paid_micro : undefined,
      paid: o.paid_micro != null ? await fx.formatKsh(o.paid_micro) : undefined,
      paidAt: o.paid_at || undefined, updatedAt: o.updated_at || undefined,
    } : {}),
    // Payment email is admin-visible, and shown to the payer on their
    // own orders only — never on guest track-by-code (separate view).
    paymentEmail: (viewer && (viewer.role === 'admin' || viewerOwnsPanel || (o.user_id && viewer.id === o.user_id)))
      ? (o.payment_email || undefined) : undefined,
    guestEmail: viewer && viewer.role === 'admin' ? (o.guest_email || undefined) : undefined,
    // Loss flag for admin: actual/recorded cost above what was charged.
    negativeMargin: viewer && viewer.role === 'admin'
      ? (o.dispatch_cost_micro != null ? o.dispatch_cost_micro : o.cost_micro)
        > (o.panel_id ? (o.wholesale_charged ? Math.max(0, (o.wholesale_micro || 0) - (o.wholesale_refunded_micro || 0)) : o.wholesale_micro || 0) : o.charge_micro) : undefined,
  };
}
async function placeOrder(req, res, body, user, panel = null) {
  if (panel && panel.suspended) return json(res,403,{error:'This panel is suspended'});
  const loginAsActorTop = user && user.impersonated_by ? loginAsOrderActor(user) : null; // alias: local loginAsActor const below shadows the helper name
  const service = db.prepare(`SELECT s.*, pr.name AS provider_name FROM services s JOIN providers pr ON pr.id = s.provider_id
                               WHERE s.id = ? AND s.active = 1 AND s.removed = 0 AND ${DISPATCHABLE_SQL}`).get(body.serviceId);
  if (!service || (panel && isServiceHiddenOnPanel(panel.id, service.id)))
    return json(res, 404, { error: 'Service not found' });
  const isMass = Array.isArray(body.items) && body.items.length >= 1;
  if (isMass && body.items.length > 50)
    return json(res, 400, { error: 'Mass orders are limited to 50 items at a time — split this into smaller batches' });
  const link = String(body.link || '').trim();
  const quantity = strictInt(body.quantity);
  if (!isMass) {
    // Single order: the top-level link/quantity are the order. A mass
    // order (items[]) validates each item in the loop below instead —
    // requiring top-level fields here made items-only requests fail
    // with a misleading "Paste the link" error.
    if (!validLink(body.link)) return json(res, 400, { error: 'Paste a valid link to boost (max 2048 characters)' });
    if (!quantity || quantity < service.min_qty || quantity > service.max_qty)
      return json(res, 400, { error: `Quantity must be between ${service.min_qty} and ${service.max_qty}` });
  }
  // Pricing country for the per-country profit %: signed-in customers
  // are priced by their ACCOUNT country, guests by the country they
  // selected. (The checkout gateway country below is separate.)
  const pricingCountry = user ? user.country
    : (isStr(body.country) ? (fx.COUNTRIES.find((c) => c.code === body.country.trim().toUpperCase()) || {}).code || null : null);
  // Pay-for-this-order checkout: the customer pays the exact order
  // amount at checkout instead of topping up the wallet first (also the
  // guest path). Single order only. Availability is checked BEFORE the
  // order is created, so an unintegrated processor never leaves a dead
  // pending order behind — the customer falls back to add-funds/manual.
  if (body.payForOrder !== undefined && !isBool(body.payForOrder))
    return json(res, 400, { error: 'payForOrder must be true or false' });
  if (body.payForOrder) {
    if (isMass) return json(res, 400, { error: 'Checkout payment is for single orders — place mass orders from your wallet balance' });
    if (body.country !== undefined && (!isStr(body.country) || !fx.COUNTRIES.some((c) => c.code === body.country.trim().toUpperCase())))
      return json(res, 400, { error: 'Unknown country' });
    const country = fx.countryByCode(String(body.country || (user ? user.country : 'KE')).trim().toUpperCase());
    const currency = country.currency;
    // Payment email: typed on the payment page (prefilled from the
    // account when signed in, editable; required for guests). Stored
    // on the order + payment so the admin can retrieve by it alone.
    const { email, error: emailErr } = resolvePaymentEmail(body, user ? user.email : '');
    if (emailErr) return json(res, 400, { error: emailErr });
    const checkoutProc = checkoutProcessorFor(country.code, currency, panel ? panel.id : 0);
    if (!checkoutProc)
      return json(res, 400, { error: 'Instant checkout is not available for your country/currency yet — please add funds to your wallet first, then place the order.', checkoutUnavailable: true });
    // Sub-minimum pre-check BEFORE the order exists, so a too-small
    // order (e.g. KES 0.48 of views vs Paystack's KES 3.00 minimum)
    // is rejected with the reason and leaves no dead pending order.
    {
      let runs = service.dripfeed ? strictInt(body.runs) : NaN;
      if (!Number.isFinite(runs) || runs < 2) runs = null;
      const totalQty = runs ? quantity * runs : quantity;
      const chargeMicro = Math.round((sellingPriceMicro(service, pricingCountry, panel) * totalQty) / 1000);
      const chargeCurrency = checkoutProc.id === 'heleket' ? 'USD' : currency;
      let minorAmount = checkoutProc.id === 'heleket'
        ? Math.round(chargeMicro / 10000)
        : Math.round((await fx.fromUsdMicro(chargeMicro, currency)) * 100);
      if (checkoutProc.id === 'flutterwave') minorAmount = flutterwave.roundMinor(currency, minorAmount);
      const minMinor = checkoutProc.lib.minimumMinor(chargeCurrency);
      if (minorAmount < minMinor)
        return json(res, 400, { error: `This order (${minorDisplay(chargeCurrency, minorAmount)}) is below the ${minorDisplay(chargeCurrency, minMinor)} minimum for checkout payment — increase the quantity, or add funds to your wallet and pay from your balance.`, belowMinimum: true, minimumDisplay: minorDisplay(chargeCurrency, minMinor) });
    }
    const r = await createSingleOrder(user, service, {
      link, quantity, runs: body.runs, interval: body.interval,
      email: user ? '' : email, paymentEmail: email, source: 'web', checkout: true,
      country: pricingCountry, panel,
    });
    if (r.error) return json(res, 400, { error: r.error });
    try {
      const co = await startOrderCheckout(req, r.order, { country: country.code, currency, email });
      auditLoginAs(user, loginAsActorTop && loginAsActorTop.kind !== 'mini' ? loginAsActorTop : null,
        'checkout_init', `started checkout for order ${r.order.code} ${co.chargeDisplay} via ${co.processor} ${co.reference} (${service.name})`);
      return json(res, 200, { ok: true, checkout: true, code: r.order.code, status: 'Pending',
        paymentState: 'awaiting_payment', charge: co.chargeDisplay, reference: co.reference, paymentEmail: email,
        redirectUrl: co.redirectUrl, message: `Redirecting to ${co.processor} to pay ${co.chargeDisplay} for this order…` });
    } catch (e) {
      auditLoginAs(user, loginAsActorTop && loginAsActorTop.kind !== 'mini' ? loginAsActorTop : null,
        'checkout_init_failed', `failed to start checkout for order ${r.order.code}: ${e.message}`);
      return json(res, 502, { error: `Could not start the checkout payment: ${e.message}. Your order ${r.order.code} is saved unpaid — you can retry payment from My Orders.`,
        code: r.order.code, checkoutFailed: true });
    }
  }
  // Wallet/mass/guest-manual orders also capture the payment email
  // (typed, else account email) so admin retrieve-by-email finds them.
  const { email: walletEmail, error: walletEmailErr } = resolvePaymentEmail(body, user ? user.email : '');
  if (walletEmailErr && (user || (body.email !== undefined && body.email !== null && body.email !== '')))
    return json(res, 400, { error: walletEmailErr });
  const items = isMass ? body.items : [{ link, quantity }];
  const loginAsActor = user && user.impersonated_by ? loginAsOrderActor(user) : null;
  const miniActor = !!loginAsActor && loginAsActor.kind === 'mini';
  if (loginAsActor) {
    // Wallet-only, all-or-nothing balance gate BEFORE any debit/order
    // row: total charge of the valid lines (drip-feed runs included)
    // must fit the customer's current balance. No checkout fallback,
    // no partial mass order eating part of the balance by surprise.
    let runsPre = service.dripfeed ? strictInt(body.runs) : NaN;
    if (!Number.isFinite(runsPre) || runsPre < 2) runsPre = null;
    const unitPre = sellingPriceMicro(service, pricingCountry, panel);
    let totalPre = 0;
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const qPre = strictInt(item.quantity);
      if (!validLink(item.link) || !qPre || qPre < service.min_qty || qPre > service.max_qty) continue;
      const qtyPre = runsPre ? qPre * runsPre : qPre;
      if (runsPre && qtyPre > service.max_qty) continue;
      totalPre += Math.max(1, Math.round((unitPre * qtyPre) / 1000));
    }
    const freshPre = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    if (totalPre > 0 && freshPre && freshPre.balance_micro < totalPre) {
      const chargeDisp = await fx.formatPrice(totalPre, user.currency, reqLocale(req));
      const balDisp = await fx.formatPrice(freshPre.balance_micro, user.currency, reqLocale(req));
      audit(loginAsActor.auditActor, panel ? `panel.${loginAsActor.kind}_order_insufficient_balance` : `${loginAsActor.kind === 'mini' ? 'mini_admin' : loginAsActor.kind}.order.insufficient_balance`,
        `${panel ? panel.slug + ' ' : ''}${loginAsActor.description} for ${user.email}: charge ${chargeDisp} > balance ${balDisp} (${service.name})`);
      return json(res, 400, {
        error: loginAsActor.kind === 'mini'
          ? `Insufficient wallet balance: this order costs ${chargeDisp} but ${user.email} has ${balDisp}. ${loginAsActor.label} cannot add funds or use checkout while signed in as this customer — the customer must add funds themselves, then you can place the order.`
          : `Insufficient wallet balance: this order costs ${chargeDisp} but ${user.email} has ${balDisp}. Add funds to their wallet or use checkout for this order, then place it.`,
        code: 'insufficient_balance', charge: chargeDisp, chargeMicro: totalPre,
        balance: balDisp, balanceMicro: freshPre.balance_micro,
      });
    }
  }
  const results = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') { results.push({ link: '', error: 'Invalid item' }); continue; }
    const qty = strictInt(item.quantity);
    const lnk = typeof item.link === 'string' ? item.link.trim() : '';
    if (!validLink(item.link) || !qty || qty < service.min_qty || qty > service.max_qty) { results.push({ link: lnk.slice(0, 2048), error: 'Invalid link or quantity' }); continue; }
    const r = await createSingleOrder(user, service, {
      link: lnk, quantity: qty, runs: body.runs, interval: body.interval,
      email: user ? '' : (isStr(body.email) ? body.email : ''), paymentEmail: walletEmailErr ? '' : walletEmail, source: 'web', country: pricingCountry, panel,
    });
    if (r.error) { results.push({ link: lnk, error: r.error }); continue; }
    const rejection = await dispatchRejectionMessage(r.order, user ? user.currency : 'USD');
    if (rejection) {
      results.push({ code: r.order.code, status: r.order.status, charge: await fx.formatPrice(r.charge, user ? user.currency : 'USD'),
        error: miniActor ? (scrubMiniText(rejection, [r.order.provider_order_id]) || 'This order could not be accepted and was cancelled — any charge was refunded.') : rejection,
        refunded: true,
        cancelReason: scrubMiniText(r.order.cancel_reason || '', [r.order.provider_order_id]) || undefined });
      continue;
    }
    results.push({ code: r.order.code, status: r.order.status, charge: await fx.formatPrice(r.charge, user ? user.currency : 'USD') });
  }
  if (loginAsActor) {
    const freshAfter = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    for (const r of results) {
      if (r.code) audit(loginAsActor.auditActor, panel ? `panel.${loginAsActor.kind}_order_place_for_user` : `${loginAsActor.kind === 'mini' ? 'mini_admin' : loginAsActor.kind}.order.place_for_user`,
        `${panel ? panel.slug + ' ' : ''}${loginAsActor.description} placed ${r.code} for ${user.email} (${service.name}) charge ${r.charge || ''} status ${r.status || ''} balance after ${freshAfter ? freshAfter.balance_micro : '?'} micro`);
    }
    return json(res, 200, { ok: true, results, placedByLoginAs: true, placedByMiniAdmin: miniActor || undefined, loginAsActorKind: loginAsActor.kind, loginAsFullPower: loginAsActor.kind !== 'mini' || undefined,
      balanceAfterMicro: freshAfter ? freshAfter.balance_micro : undefined,
      balanceAfter: freshAfter ? await fx.formatPrice(freshAfter.balance_micro, user.currency, reqLocale(req)) : undefined });
  }
  return json(res, 200, { ok: true, results });
}

/**
 * Shared order-creation core used by the web checkout and the reseller
 * API (POST /api/v2, action=add). Assumes link/quantity are already
 * validated against the service's min/max. Wallet users are charged and
 * the order is dispatched upstream immediately; guests (user = null) are
 * recorded as Pending awaiting payment and are not charged or dispatched.
 * Returns { order, charge } or { error }.
 */
async function createSingleOrder(user, service, opts) {
  const perRun = strictInt(opts.quantity);
  // Drip-feed: in SMM API v2 the quantity is PER RUN and the provider
  // delivers quantity x runs in total — so the charge, the provider
  // cost and the stored order quantity are all based on the TOTAL.
  // (Before this fix the customer was charged for a single run while
  // the provider delivered every run.) Runs only apply to drip-feed
  // services, and a runs value below 2 is dropped so it is never
  // stored or sent upstream.
  // A runs value that is present but invalid must error, never
  // silently degrade a drip-feed order into a single delivery.
  if (opts.runs !== undefined && opts.runs !== null && opts.runs !== '') {
    if (!service.dripfeed) return { error: 'This service does not support drip-feed runs' };
    const r = strictInt(opts.runs);
    if (!Number.isFinite(r) || r < 2 || r > 10000) return { error: 'Runs must be a whole number between 2 and 10000' };
    if (opts.interval !== undefined && opts.interval !== null && opts.interval !== ''
        && !(strictInt(opts.interval) >= 1 && strictInt(opts.interval) <= 10080))
      return { error: 'Interval must be a whole number of minutes between 1 and 10080' };
  }
  let runs = service.dripfeed ? strictInt(opts.runs) : NaN;
  if (!Number.isFinite(runs) || runs < 2) runs = null;
  if (!perRun || perRun < 1) return { error: 'Invalid quantity' };
  const qty = runs ? perRun * runs : perRun;
  if (runs && qty > service.max_qty)
    return { error: `Total quantity (quantity x runs) must not exceed ${service.max_qty}` };
  // Per-country profit %: opts.country is the pricing country resolved
  // by the caller (guest selected / account / reseller account).
  // Last gate before money moves: re-check the provider is really
  // dispatchable right now (it may have been deactivated/keyless
  // since the catalogue loaded). No debit, no order row, honest error.
  const providerRow = db.prepare('SELECT * FROM providers WHERE id = ?').get(service.provider_id);
  if (!providerDispatchable(providerRow, service))
    return { error: 'This service is temporarily unavailable — please choose another service.' };
  const panel = opts.panel || (user && user.panel_id ? db.prepare('SELECT * FROM panels WHERE id=?').get(user.panel_id) : null);
  if (panel && panel.suspended) return { error: 'This panel is suspended' };
  if (panel && isServiceHiddenOnPanel(panel.id, service.id))
    return { error: 'This service is not available on this panel — please choose another service.' };
  const unitPrice = sellingPriceMicro(service, opts.country || (user ? user.country : null), panel);
  if (!(unitPrice > 0)) return { error: 'Invalid service price' };
  // Never dispatch a free order: a sub-micro charge rounds UP to
  // 1 micro so the wallet is always actually debited.
  const charge = Math.max(1, Math.round((unitPrice * qty) / 1000));
  const cost = Math.round((service.cost_usd_micro * qty) / 1000);
  const wholesale = panel ? Math.round((wholesalePriceMicro(service, panel) * qty) / 1000) : 0;
  if (!(charge >= 0) || !(cost >= 0)) return { error: 'Invalid service price' };
  // Checkout orders (pay-for-this-order) are created pending-payment:
  // wallet untouched, not dispatched until payment is verified.
  const checkout = !!opts.checkout;
  let code = newCode('PV');
  for (let i = 0; i < 20 && db.prepare('SELECT id FROM orders WHERE code = ?').get(code); i++) code = newCode('PV');
  if (db.prepare('SELECT id FROM orders WHERE code = ?').get(code)) return { error: 'Could not create the order — please try again' };
  if (user && !checkout) {
    const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    if (!fresh || fresh.balance_micro < charge) return { error: 'Insufficient wallet balance' };
    adjustBalance(user.id, -charge, 'order', service.name);
    db.prepare('UPDATE users SET spent_micro = spent_micro + ? WHERE id = ?').run(charge, user.id);
  }
  const paymentState = checkout || !user ? 'awaiting_payment' : 'paid';
  const paymentEmail = String(opts.paymentEmail || (!user && EMAIL_RE.test(String(opts.email || '').trim().toLowerCase())
    ? String(opts.email).trim().toLowerCase() : '')).trim().toLowerCase();
  const ins = db.prepare(`INSERT INTO orders (code, user_id, guest_email, payment_email, service_id, provider_id, link, quantity, runs, interval_min, charge_micro, cost_micro, status, source, payment_state, paid_at, paid_micro, panel_id, wholesale_micro)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', ?, ?, ?, ?, ?, ?)`)
    .run(code, user ? user.id : null, user ? '' : String(opts.email || ''), paymentEmail, service.id, service.provider_id, opts.link, qty,
         runs, runs ? Math.min(10080, Math.max(1, strictInt(opts.interval) > 0 ? strictInt(opts.interval) : 60)) : null, charge, cost, opts.source || 'web',
         paymentState, paymentState === 'paid' ? new Date().toISOString().replace('T', ' ').slice(0, 19) : null, paymentState === 'paid' ? charge : null,
         panel ? panel.id : null, wholesale);
  let order = db.prepare('SELECT * FROM orders WHERE id = ?').get(ins.lastInsertRowid);
  if (user && !checkout) order = await dispatchOrder(order);
  return { order, charge };
}

// ---------- Admin API -------------------------------------------------------
// Full activity for one account (admin clicks a retrieved account /
// order customer): profile, KSh balance/spent, orders, deposits,
// order payments, tickets and wallet ledger.
async function accountActivity(admin, u) {
  const visA = visibleOrdersWhere(u);
  const orderRows = db.prepare(`SELECT o.*, u.email AS user_email, u.name AS user_name, pr.name AS provider_name
    FROM orders o LEFT JOIN users u ON u.id = o.user_id LEFT JOIN providers pr ON pr.id = o.provider_id
    WHERE ${visA.where.replaceAll('user_id', 'o.user_id').replaceAll('panel_id', 'o.panel_id')} ORDER BY o.id DESC LIMIT 200`).all(...visA.args);
  const depositRows = db.prepare('SELECT * FROM deposits WHERE user_id = ? ORDER BY id DESC LIMIT 200').all(u.id);
  const payments = db.prepare(`SELECT op.*, o.code AS order_code FROM order_payments op
    JOIN orders o ON o.id = op.order_id WHERE ${visA.where.replaceAll('user_id', 'o.user_id').replaceAll('panel_id', 'o.panel_id')} ORDER BY op.id DESC LIMIT 200`).all(...visA.args);
  const tickets = db.prepare('SELECT * FROM tickets WHERE user_id = ? ORDER BY id DESC LIMIT 100').all(u.id);
  for (const t of tickets) t.messages = db.prepare('SELECT * FROM ticket_messages WHERE ticket_id = ? ORDER BY id').all(t.id);
  const ledgerRows = db.prepare('SELECT * FROM ledger WHERE user_id = ? ORDER BY id DESC LIMIT 200').all(u.id);
  const keyRow = apikeys.getKeyRow(u.id);
  return {
    guest: false,
    account: {
      ...safeUser(u), ...presenceFields(u), isPanelOwner: u.role === 'customer' && !u.panel_id && isPanelOwnerUser(u.id),
      balance: await fx.formatKsh(u.balance_micro),
      spent: await fx.formatKsh(u.spent_micro), createdAt: u.created_at,
      referredByEmail: u.referred_by
        ? (db.prepare('SELECT email FROM users WHERE id = ?').get(u.referred_by) || {}).email : undefined,
    },
    counts: {
      orders: db.prepare(`SELECT COUNT(*) c FROM orders WHERE ${visA.where}`).get(...visA.args).c,
      deposits: db.prepare('SELECT COUNT(*) c FROM deposits WHERE user_id = ?').get(u.id).c,
      tickets: db.prepare('SELECT COUNT(*) c FROM tickets WHERE user_id = ?').get(u.id).c,
      apiOrders: db.prepare("SELECT COUNT(*) c FROM orders WHERE user_id = ? AND source = 'api'").get(u.id).c,
    },
    api: { hasKey: !!keyRow, masked: apikeys.maskedOf(keyRow), enabled: keyRow ? !!keyRow.enabled : false,
      ipWhitelist: keyRow ? keyRow.ip_whitelist : '', lastUsedAt: keyRow ? keyRow.last_used_at : null },
    orders: await Promise.all(orderRows.map((o) => orderView(o, admin))),
    deposits: await Promise.all(depositRows.map(async (d) => ({
      id: d.id, paymentEmail: d.payment_email || '', amount: `${d.display_amount} ${d.currency}`,
      amountKsh: await fx.formatKsh(d.amount_micro), method: d.method, status: d.status,
      reference: d.reference || '', createdAt: d.created_at,
    }))),
    payments: payments.map((op) => ({
      id: op.id, orderId: op.order_id, orderCode: op.order_code, reference: op.reference,
      provider: op.provider, amount: minorDisplay(op.currency, op.minor_amount), status: op.status,
      paymentEmail: op.payment_email, createdAt: op.created_at,
    })),
    tickets,
    ledger: await Promise.all(ledgerRows.map(async (l) => ({
      id: l.id, type: l.type, amountMicro: l.amount_micro,
      amount: await fx.formatKsh(l.amount_micro), ref: l.ref || '', createdAt: l.created_at,
    }))),
  };
}
// Guest activity by the email they paid with (no account): their guest
// orders + payment attempts. Exact email match, guest orders only, so
// it never merges into a registered account's activity.
async function guestActivity(admin, email) {
  const orderRows = db.prepare(`SELECT o.*, pr.name AS provider_name FROM orders o
    LEFT JOIN providers pr ON pr.id = o.provider_id
    WHERE o.user_id IS NULL AND (lower(o.payment_email) = ? OR lower(o.guest_email) = ?
      OR EXISTS (SELECT 1 FROM order_payments op WHERE op.order_id = o.id AND lower(op.payment_email) = ?))
    ORDER BY o.id DESC LIMIT 200`).all(email, email, email);
  const payments = db.prepare(`SELECT op.*, o.code AS order_code FROM order_payments op
    JOIN orders o ON o.id = op.order_id
    WHERE o.user_id IS NULL AND lower(op.payment_email) = ? ORDER BY op.id DESC LIMIT 200`).all(email);
  return {
    guest: true, email, account: null,
    counts: { orders: orderRows.length, deposits: 0, tickets: 0, apiOrders: 0 },
    orders: await Promise.all(orderRows.map((o) => orderView(o, admin))),
    deposits: [], tickets: [], ledger: [],
    payments: payments.map((op) => ({
      id: op.id, orderId: op.order_id, orderCode: op.order_code, reference: op.reference,
      provider: op.provider, amount: minorDisplay(op.currency, op.minor_amount), status: op.status,
      paymentEmail: op.payment_email, createdAt: op.created_at,
    })),
  };
}
// ---- Mini-admin sanitized views --------------------------------------
// Employees may see CUSTOMER wallet balances and customer sell prices
// (to place wallet orders), but NO supplier identity anywhere: no
// provider names/IDs (provider, provider service, provider order),
// balances, costs, profit/markup, payment references, keys or URLs —
// in services, orders, search, sync results or error text.
function scrubMiniText(text, extraIds = []) {
  let out = redactSecrets(String(text || ''));
  const provs = db.prepare('SELECT name, base_url FROM providers').all();
  out = smm.stripProviderNames(out, provs);
  for (const id of extraIds) {
    const v = String(id || '').trim();
    if (v) out = out.split(v).join('');
  }
  return out.replace(/\s+/g, ' ').replace(/^[\s\-–—|~»>•:/]+|[\s\-–—|~»>•:/]+$/g, '').trim();
}
function miniServiceView(s) {
  const dispatchable = !!s.active && !s.removed && providerDispatchable(
    { active: s.provider_active, api_key: s.provider_api_key, base_url: s.provider_base_url }, s);
  return {
    id: s.id,
    name: scrubMiniText(s.name) || 'Service', platform: s.platform_name, category: s.category_name,
    active: !!s.active,
    status: dispatchable ? 'live' : 'unavailable',
    statusLabel: dispatchable ? 'Live' : 'Unavailable',
    min: s.min_qty, max: s.max_qty, type: s.type,
    dripfeed: !!s.dripfeed, refill: false, cancel: !!s.cancel_supported,
    dispatchable, hiddenReason: dispatchable ? undefined : 'Hidden from customers — ask the admin to check the service connection',
  };
}
async function miniUserView(u) {
  const customer = u.role === 'customer';
  const panelOwner = customer && !u.panel_id && isPanelOwnerUser(u.id);
  return {
    id: u.id, email: u.email, name: u.name || '', role: u.role,
    isPanelOwner: panelOwner,
    // Main mini admin may login-as regular main customers only —
    // never a reseller/panel owner, tenant customer, or staff.
    canLoginAs: customer && !u.panel_id && !panelOwner,
    canResetPassword: customer && !u.panel_id && !panelOwner,
    banned: !!u.banned, staffDisabled: !!u.staff_disabled,
    country: u.country, currency: u.currency, createdAt: u.created_at,
    // Customer wallet balance only (admin-side KSh display, matching
    // the full-admin Users list). Admin/mini-admin account balances
    // stay hidden; spent totals are not exposed.
    balance: customer ? await fx.formatKsh(u.balance_micro) : null,
    balanceMicro: customer ? u.balance_micro : null,
    orders: db.prepare('SELECT COUNT(*) c FROM orders WHERE user_id = ?').get(u.id).c,
    ...presenceFields(u),
  };
}
function miniOrderView(o) {
  const svc = db.prepare('SELECT name, cancel_supported FROM services WHERE id = ?').get(o.service_id);
  const open = ['Pending', 'In Progress', 'Partial'].includes(o.status);
  const canCancel = open && (!o.provider_order_id || !!(svc && svc.cancel_supported));
  return {
    id: o.id, code: o.code, service: svc ? (scrubMiniText(svc.name) || 'Service') : '', link: o.link,
    quantity: o.quantity, remains: o.remains, ...orderCounts(o), initialCountSource: undefined,
    status: o.status, paymentState: o.payment_state || 'paid',
    paymentLabel: (o.payment_state || 'paid') === 'paid' ? 'Paid'
      : o.payment_state === 'awaiting_payment' ? 'Awaiting payment' : 'Unpaid — payment not completed',
    source: o.source || 'web', createdAt: o.created_at, updatedAt: o.updated_at || undefined,
    cancelledBy: o.cancelled_by || undefined,
    cancelReason: o.cancel_reason ? (scrubMiniText(o.cancel_reason, [o.provider_order_id]) || undefined) : undefined,
    userId: o.user_id || null,
    userEmail: o.user_email || o.guest_email || undefined,
    userName: o.user_name || undefined,
    canCancel, canRefill: false, canCheckPayment: false, canRetryPayment: false,
    cancelDisabledReason: !open ? `Order is already ${o.status} — it cannot be cancelled`
      : (o.provider_order_id && svc && !svc.cancel_supported ? 'This order cannot be cancelled' : undefined),
  };
}
function miniSyncSummary(summary) {
  if (!summary || typeof summary !== 'object') return {};
  const num = (v) => Number.isFinite(Number(v)) ? Number(v) : 0;
  return {
    imported: num(summary.imported), updated: num(summary.updated),
    deactivated: num(summary.deactivated), priceRises: num(summary.priceRises),
    priceFalls: num(summary.priceFalls), total: num(summary.total),
  };
}
function miniSyncAllResponse(results) {
  const totals = { imported: 0, updated: 0, deactivated: 0, priceRises: 0, priceFalls: 0, total: 0 };
  let ok = 0;
  for (const r of results || []) {
    if (!r.ok) continue;
    ok++;
    const sm = miniSyncSummary(r.summary);
    for (const k of Object.keys(totals)) totals[k] += sm[k] || 0;
  }
  return { ok: true, refreshed: ok, failed: (results || []).length - ok, summary: totals };
}

// Scoped retrieve-by-payment-email for mini admins + reseller owner.
// Exact email only (no substring probing). panelId null = main panel,
// otherwise that tenant panel only. Accounts are regular customers of
// that scope only — staff, reseller owners and other panels' accounts
// never appear. Mini view: accounts (balance visible) + sanitized
// orders only, no deposits/payment references/provider/profit. Owner
// view adds own-panel deposits + order payment attempts.
async function scopedPaymentEmailLookup(panelId, email, { mini = false } = {}) {
  const scope = panelId ? 'o.panel_id = ?' : 'o.panel_id IS NULL';
  const scopeArgs = panelId ? [panelId] : [];
  const orderRows = db.prepare(`SELECT o.*, u.email AS user_email, u.name AS user_name FROM orders o
    LEFT JOIN users u ON u.id = o.user_id
    WHERE ${scope} AND (lower(o.payment_email) = ? OR lower(o.guest_email) = ? OR lower(u.email) = ?
       OR EXISTS (SELECT 1 FROM order_payments op WHERE op.order_id = o.id AND lower(op.payment_email) = ?))
    ORDER BY o.id DESC LIMIT 200`).all(...scopeArgs, email, email, email, email);
  const dScope = panelId ? 'd.panel_id = ?' : 'd.panel_id IS NULL';
  const depositRows = db.prepare(`SELECT d.*, u.email AS user_email FROM deposits d JOIN users u ON u.id = d.user_id
    WHERE ${dScope} AND (lower(d.payment_email) = ? OR lower(u.email) = ?) ORDER BY d.id DESC LIMIT 200`)
    .all(...scopeArgs, email, email);
  const accountIds = new Set();
  orderRows.forEach((o) => { if (o.user_id) accountIds.add(o.user_id); });
  depositRows.forEach((d) => accountIds.add(d.user_id));
  const byEmail = panelId
    ? db.prepare("SELECT * FROM users WHERE lower(email) = ? AND panel_id = ? AND role = 'customer'").all(email, panelId)
    : db.prepare("SELECT * FROM users WHERE lower(email) = ? AND panel_id IS NULL AND role = 'customer'").all(email);
  byEmail.forEach((u) => accountIds.add(u.id));
  const visibleOrders = (mini && !panelId)
    ? orderRows.filter((o) => !o.user_id || !isPanelOwnerUser(o.user_id)) : orderRows;
  const accounts = [...accountIds].map((id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id))
    .filter((u) => u && u.role === 'customer' && (panelId ? u.panel_id === panelId : !u.panel_id)
      && (panelId || !isPanelOwnerUser(u.id)));
  const accountViews = await Promise.all(accounts.map(async (u) => panelId ? {
    id: u.id, email: u.email, name: u.name || '', role: u.role, banned: !!u.banned,
    country: u.country, currency: u.currency, createdAt: u.created_at,
    balance: await fx.formatKsh(u.balance_micro), balanceMicro: u.balance_micro,
    orders: db.prepare('SELECT COUNT(*) c FROM orders WHERE user_id = ? AND panel_id = ?').get(u.id, panelId).c,
    canLoginAs: true, canResetPassword: true, ...presenceFields(u),
    matchedBy: u.email.toLowerCase() === email ? 'account email' : 'payment email',
  } : {
    ...(await miniUserView(u)),
    matchedBy: u.email.toLowerCase() === email ? 'account email' : 'payment email',
  }));
  const payments = mini ? [] : db.prepare(`SELECT op.*, o.code AS order_code FROM order_payments op
    JOIN orders o ON o.id = op.order_id
    WHERE ${panelId ? 'o.panel_id = ? AND' : 'o.panel_id IS NULL AND'} lower(op.payment_email) = ?
    ORDER BY op.id DESC LIMIT 200`).all(...scopeArgs, email);
  return {
    email, scope: panelId ? 'panel' : 'main', panelId: panelId || null,
    accounts: accountViews,
    orders: visibleOrders.map((o) => ({ ...miniOrderView(o), paymentEmail: o.payment_email || undefined,
      ...(mini ? {} : { chargeMicro: o.charge_micro }) })),
    payments: payments.map((op) => ({
      id: op.id, orderCode: op.order_code, reference: op.reference, provider: op.provider,
      amount: minorDisplay(op.currency, op.minor_amount), status: op.status,
      paymentEmail: op.payment_email, createdAt: op.created_at,
    })),
    deposits: mini ? [] : await Promise.all(depositRows.map(async (d) => ({
      id: d.id, userEmail: d.user_email, paymentEmail: d.payment_email || '',
      amount: `${d.display_amount} ${d.currency}`, amountKsh: await fx.formatKsh(d.amount_micro),
      method: d.method, status: d.status, reference: d.reference || '', createdAt: d.created_at,
    }))),
  };
}
// Temp-password reset help: staff generate a one-time temporary
// password for a regular customer in their scope; customer must
// change it at next sign-in, all sessions + reset codes die.
function resetPasswordHelp(actor, target, auditAction, auditDetail) {
  const temp = tempPassword(); const { salt, hash } = hashPassword(temp);
  db.prepare('UPDATE users SET pass_hash = ?, salt = ?, must_change_password = 1 WHERE id = ?').run(hash, salt, target.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
  db.prepare('DELETE FROM reset_codes WHERE email = ?').run(target.email);
  audit(actor.impersonated_by_email || actor.email, auditAction, auditDetail);
  return { ok: true, userId: target.id, email: target.email, tempPassword: temp,
    message: 'Temporary password shown once — give it to the customer; they must change it at next sign-in.' };
}
// ---- Child panel APIs -------------------------------------------------
function panelOwnerView(panel, viewer) {
  const owner = db.prepare('SELECT id,email,name,balance_micro FROM users WHERE id=?').get(panel.owner_user_id);
  return { ...panelPublic(panel), referralPercent: viewer && viewer.role === 'tenant_mini_admin' ? undefined : panel.referral_pct || 0, markupPct: viewer && viewer.role === 'tenant_mini_admin' ? undefined : panel.markup_pct,
    wholesaleMarkupPct: viewer && viewer.role === 'admin' ? panel.wholesale_markup_pct : undefined,
    effectiveWholesaleMarkupPct: viewer && viewer.role === 'admin' ? wholesaleMarkupPct(panel) : undefined,
    owner: viewer && viewer.role === 'admin' && owner ? { id: owner.id, email: owner.email, name: owner.name, balanceMicro: owner.balance_micro } : undefined,
    whatsappNumber: viewer && viewer.role === 'tenant_mini_admin' ? undefined : (panel.whatsapp_number || ''),
    whatsappUsername: viewer && viewer.role === 'tenant_mini_admin' ? undefined : (panel.whatsapp_username || ''),
    whatsappSupport: viewer && viewer.role === 'tenant_mini_admin' ? undefined : (panel.whatsapp_number || panel.whatsapp_username || ''),
    whatsappCountry: viewer && viewer.role === 'tenant_mini_admin' ? undefined : (panel.whatsapp_country || 'KE'),
    whatsappCallingCode: viewer && viewer.role === 'tenant_mini_admin' ? undefined
      : ((whatsapp.countryByCode(panel.whatsapp_country || 'KE') || {}).callingCode || '254'),
    telegramUsername: viewer && viewer.role === 'tenant_mini_admin' ? undefined : (panel.telegram_username || ''),
    customDomain: panel.custom_domain || null, domainVerified: !!panel.domain_verified,
    domainToken: viewer && viewer.role === 'tenant_mini_admin' ? undefined : (panel.domain_token || ''), hasLogo: !!panel.logo_data, logoUrl: panel.logo_data ? `/panel-logo/${panel.slug}` : null,
    users: db.prepare('SELECT COUNT(*) c FROM users WHERE panel_id=?').get(panel.id).c,
    orders: db.prepare('SELECT COUNT(*) c FROM orders WHERE panel_id=?').get(panel.id).c,
    createdAt: panel.created_at };
}
function validSlug(slug){ return /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(slug) && !RESERVED_SLUGS.has(slug); }
function validColor(v){ return /^#[0-9a-f]{6}$/i.test(String(v||'')); }
function panelNs() {
  return { ns1: getSetting('panel_ns1', `ns1.${PANEL_BASE_DOMAIN}`), ns2: getSetting('panel_ns2', `ns2.${PANEL_BASE_DOMAIN}`) };
}
function domainInstructions(panel) {
  const ns = panelNs();
  return { domain: panel.custom_domain, verified: !!panel.domain_verified, status: panel.domain_verified ? 'active' : 'pending_propagation',
    nameservers: [ns.ns1, ns.ns2],
    instructions: panel.custom_domain ? [
      `At your registrar, open ${panel.custom_domain} → Nameservers / DNS delegation.`,
      `Replace existing nameservers with NS1: ${ns.ns1} and NS2: ${ns.ns2}.`,
      'Save and wait for propagation (often 1–24 hours), then press Verify — activation is automatic once delegation is seen.',
      `Fallback if your registrar cannot delegate: CNAME www → ${panel.slug}.${PANEL_BASE_DOMAIN}, A @ → your server IP (ask panel owner), TXT _poloviral-verify.${panel.custom_domain} → ${panel.domain_token}.`,
    ] : [],
    txtName: panel.custom_domain ? `_poloviral-verify.${panel.custom_domain}` : null,
    txtValue: panel.domain_token || null, cnameTarget: `${panel.slug}.${PANEL_BASE_DOMAIN}` };
}
async function verifyPanelDomain(panel) {
  if (!panel.custom_domain) return { ok:false, error:'Add a domain first' };
  const ns = panelNs(); const want = [ns.ns1, ns.ns2].map(x=>x.toLowerCase().replace(/\.$/,''));
  let seenNs = [], txtOk = false, cnameOk = false;
  try { seenNs = (await dns.resolveNs(panel.custom_domain)).map(x=>x.toLowerCase().replace(/\.$/,'')); } catch(_){}
  try { const txt = await dns.resolveTxt(`_poloviral-verify.${panel.custom_domain}`);
    txtOk = txt.flat().join('').includes(panel.domain_token); } catch(_){}
  try { const cn = await dns.resolveCname(`www.${panel.custom_domain}`);
    cnameOk = cn.some(x=>x.toLowerCase().replace(/\.$/,'')===`${panel.slug}.${PANEL_BASE_DOMAIN}`); } catch(_){}
  const nsOk = want.every(x=>seenNs.includes(x));
  const verified = nsOk || txtOk;
  if (verified) db.prepare("UPDATE panels SET domain_verified=1,domain_verified_at=datetime('now'),updated_at=datetime('now') WHERE id=?").run(panel.id);
  return { ok:true, verified, method: nsOk ? 'nameserver' : txtOk ? 'txt' : null, seenNameservers: seenNs,
    expectedNameservers: want, txtOk, cnameOk, status: verified ? 'active' : 'pending_propagation' };
}
function validateLogo(dataUrl) {
  const m = /^data:(image\/(?:png|jpeg|webp|svg\+xml));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl||''));
  if (!m) return { error:'Logo must be a PNG, JPG, WebP or SVG image' };
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length || buf.length > 512*1024) return { error:'Logo must be under 512 KB' };
  const mime = m[1];
  if (mime==='image/png' && !(buf[0]===0x89&&buf[1]===0x50)) return {error:'Invalid PNG file'};
  if (mime==='image/jpeg' && !(buf[0]===0xff&&buf[1]===0xd8)) return {error:'Invalid JPG file'};
  if (mime==='image/webp' && buf.toString('ascii',0,4)!=='RIFF') return {error:'Invalid WebP file'};
  if (mime==='image/svg+xml') {
    const txt = buf.toString('utf8');
    if (!/<svg[\s>]/i.test(txt) || /<script|on\w+\s*=|javascript:|foreignObject/i.test(txt))
      return {error:'SVG logo contains unsafe content'};
  }
  return { mime, data: buf.toString('base64') };
}
const panelActorEmail = (me) => (me && me.impersonated_by_email) || (me && me.email) || '';
async function panelApi(req, res, url, body) {
  const p = url.pathname; const q = url.searchParams;
  const me = currentUser(req);
  // Create/list own panels (main customer, free)
  if (p === '/api/my-panels' && req.method === 'GET') {
    if (!me || me.panel_id) return json(res,401,{error:'Please sign in'});
    return json(res,200,{panels:db.prepare('SELECT * FROM panels WHERE owner_user_id=? ORDER BY id').all(me.id).map(x=>panelOwnerView(x,me))});
  }
  if (p === '/api/my-panels' && req.method === 'POST') {
    if (!me || me.panel_id || me.banned) return json(res,401,{error:'Please sign in'});
    if (me.role === 'mini_admin') return json(res,403,{error:'Employees cannot create panels'});
    // One panel per owner, idempotent: a returning reseller (or a
    // double-tap) gets their existing panel back instead of a
    // duplicate. The DB unique index on owner_user_id backs this.
    const existingPanel = db.prepare('SELECT * FROM panels WHERE owner_user_id=? ORDER BY id LIMIT 1').get(me.id);
    if (existingPanel) return json(res,200,{ok:true,existing:true,panel:panelOwnerView(existingPanel,me),
      message:`You already have a panel (${existingPanel.name}) — one panel per account, so no duplicate was created.`});
    const slug = String(body.slug||'').trim().toLowerCase();
    const name = String(body.name||'').trim().slice(0,80);
    if (!validSlug(slug)) return json(res,400,{error:'Panel address must be 3–40 lowercase letters, numbers or hyphens'});
    if (!name) return json(res,400,{error:'Enter your panel name'});
    if (panelBySlug(slug)) return json(res,400,{error:'That panel address is taken'});
    const markup = body.markupPct === undefined ? 50 : strictNum(body.markupPct);
    if (!Number.isFinite(markup) || markup < 0 || markup > 1000) return json(res,400,{error:'Markup must be 0–1000%'});
    let ins;
    try {
      ins = db.prepare(`INSERT INTO panels (slug,owner_user_id,name,logo_text,color_primary,color_accent,markup_pct)
        VALUES (?,?,?,?,?,?,?)`).run(slug,me.id,name,String(body.logoText||name).slice(0,40),
        validColor(body.colorPrimary)?body.colorPrimary:'#14b8a6',validColor(body.colorAccent)?body.colorAccent:'#a3e635',markup);
    } catch (e) {
      // Lost a create race (double-tap / two tabs): return the panel
      // that won instead of erroring or duplicating.
      const won = db.prepare('SELECT * FROM panels WHERE owner_user_id=? ORDER BY id LIMIT 1').get(me.id);
      if (won) return json(res,200,{ok:true,existing:true,panel:panelOwnerView(won,me),
        message:`You already have a panel (${won.name}) — one panel per account, so no duplicate was created.`});
      if (panelBySlug(slug)) return json(res,400,{error:'That panel address is taken'});
      throw e;
    }
    const panel = db.prepare('SELECT * FROM panels WHERE id=?').get(ins.lastInsertRowid);
    audit(panelActorEmail(me),'panel.create',`${slug} free`);
    return json(res,200,{ok:true,panel:panelOwnerView(panel,me),message:'Panel created free — you earn on your markup, wholesale is deducted from your main wallet per order.'});
  }
  if (!p.startsWith('/api/panel-admin/')) return json(res,404,{error:'Not found'});
  // Resolve target panel: tenant host/header, or owner selecting own panelId/slug
  let panel = resolvePanel(req,url);
  const wantedId = strictInt(body.panelId || q.get('panelId'));
  const wantedSlug = String(body.panelSlug || q.get('panelSlug') || '').toLowerCase();
  if (wantedId) panel = db.prepare('SELECT * FROM panels WHERE id=?').get(wantedId) || null;
  else if (wantedSlug) panel = panelBySlug(wantedSlug);
  else if (!panel && me && !me.panel_id) panel = db.prepare('SELECT * FROM panels WHERE owner_user_id=? ORDER BY id LIMIT 1').get(me.id) || null;
  if (!panel) return json(res,404,{error:'Panel not found'});
  const isOwner = !!me && !me.panel_id && panel.owner_user_id === me.id;
  const isTenantMini = !!me && me.role === 'tenant_mini_admin' && me.panel_id === panel.id && !me.staff_disabled && !me.banned;
  const isMainAdmin = !!me && me.role === 'admin' && !me.panel_id;
  if (isOwner && me.banned && me.impersonated_by_role !== 'admin')
    return json(res,403,{error:'This account has been banned'});
  if (!isOwner && !isTenantMini && !isMainAdmin) return json(res,403,{error:'Panel admin access required'});
  const mini = isTenantMini;
  // Explicit owner-override: the main admin inside a child panel —
  // directly, or impersonating its owner via Child panels — has FULL
  // panel-admin control (settings, processors, customer funds, staff),
  // labelled as such, never mixed view-only. The one exception is the
  // owner's own wholesale wallet: top-up stays blocked while
  // impersonating (his money, his sign-in), as before.
  const ownerOverride = isMainAdmin || (isOwner && me.impersonated_by_role === 'admin');
  // Admin-as-mini is view-only: an impersonated tenant-mini session
  // (legacy/forged; staff login-as is blocked at entry) may inspect
  // Services/Users/Orders but never mutate.
  if (mini && me.impersonated_by && req.method !== 'GET')
    return json(res,403,{...viewOnlyError('mini admin changes', me.impersonated_by_role),code:'view_only'});
  const adminOnly = () => { if (mini) { json(res,403,{error:'Mini admin cannot change panel settings, prices, gateways or funds'}); return true; } return false; };
  if (p === '/api/panel-admin/overview' && req.method === 'GET') {
    const agg = db.prepare(`SELECT COUNT(*) orders, COALESCE(SUM(CASE WHEN payment_state='paid' THEN COALESCE(paid_micro,charge_micro)-refunded_micro ELSE 0 END),0) revenue,
      COALESCE(SUM(CASE WHEN payment_state='paid' AND wholesale_charged=1 THEN wholesale_micro-wholesale_refunded_micro ELSE 0 END),0) wholesale
      FROM orders WHERE panel_id=?`).get(panel.id);
    const owner = db.prepare('SELECT balance_micro FROM users WHERE id=?').get(panel.owner_user_id);
    return json(res,200,{panel:panelOwnerView(panel,me), role: mini?'mini_admin':'admin', isOwner: !!isOwner, ownerOverride: !!ownerOverride, viewOnly: false,
      users:db.prepare('SELECT COUNT(*) c FROM users WHERE panel_id=?').get(panel.id).c,
      customers:db.prepare("SELECT COUNT(*) c FROM users WHERE panel_id=? AND role='customer'").get(panel.id).c,
      miniAdmins:db.prepare("SELECT COUNT(*) c FROM users WHERE panel_id=? AND role='tenant_mini_admin'").get(panel.id).c,
      onlineUsers:db.prepare(`SELECT COUNT(DISTINCT pr.user_id) c FROM presence pr
        JOIN sessions ps ON ps.token = pr.session_token AND ps.expires_at > datetime('now')
        JOIN users pu ON pu.id = pr.user_id
        WHERE pu.panel_id=? AND pr.last_seen_at >= datetime('now', '-${PRESENCE_ONLINE_SECONDS} seconds')
          AND pu.banned = 0 AND NOT (pu.role IN ('mini_admin','tenant_mini_admin') AND pu.staff_disabled = 1)`).get(panel.id).c,
      orders:agg.orders, revenueMicro:mini?undefined:agg.revenue, wholesaleMicro:mini?undefined:agg.wholesale,
      profitMicro: mini?undefined:agg.revenue-agg.wholesale,
      wholesaleWalletMicro: mini?undefined:(owner?owner.balance_micro:0),
      pendingDeposits: mini?undefined:db.prepare("SELECT COUNT(*) c FROM deposits WHERE panel_id=? AND status='pending'").get(panel.id).c,
      openTickets: mini?undefined:db.prepare("SELECT COUNT(*) c FROM tickets WHERE panel_id=? AND status!='closed'").get(panel.id).c,
      domain: mini?undefined:domainInstructions(panel)});
  }
  // Panel activity log: audit entries for THIS panel only (detail is
  // prefixed with the panel slug by every panel.* audit call; the
  // wholesale-insufficient system entry carries "panel <id>").
  // Owner/main admin only — mini admins never see settings, funds
  // or staff activity. Aggregate-only refresh entries, so no
  // provider names/IDs can appear here.
  if (p === '/api/panel-admin/activity' && req.method === 'GET') {
    if (mini) return json(res,403,{error:'Mini admin cannot view the panel activity log'});
    const rows = db.prepare(`SELECT actor, action, detail, created_at FROM audit
      WHERE detail = ? OR detail LIKE ? OR detail LIKE ?
      ORDER BY id DESC LIMIT 50`)
      .all(panel.slug, panel.slug + ' %', '% panel ' + panel.id);
    return json(res,200,{activity: rows.map((r) => ({
      actor: r.actor, action: r.action,
      detail: r.detail.startsWith(panel.slug + ' ') ? r.detail.slice(panel.slug.length + 1)
        : r.detail === panel.slug ? '' : r.detail,
      createdAt: r.created_at }))});
  }
  // Owner wholesale-wallet top-up from inside panel admin. The owner
  // is a normal main-panel PoloViral user, NOT a customer of his own
  // panel: methods/instructions/checkout come from PoloViral's main
  // processors (panel 0) and the deposit credits his main wallet
  // (the wallet wholesale is deducted from), even on his tenant
  // subdomain/custom domain. Tenant customers keep using their own
  // panel's methods via /api/wallet. Mini admins and the main admin
  // (who has his own funds tools) cannot use this path.
  if (p === '/api/panel-admin/wallet-topup' && req.method === 'GET') {
    if (!isOwner) return json(res,403,{error:'Only the panel owner can top up the PoloViral wholesale wallet'});
    const fresh = db.prepare('SELECT * FROM users WHERE id=?').get(me.id);
    return json(res,200,{
      balance: await fx.formatPrice(fresh.balance_micro, fresh.currency, reqLocale(req)),
      balanceMicro: fresh.balance_micro, currency: fresh.currency, country: fresh.country,
      paymentMethods: customerPaymentMethods(fresh.country, 0),
      instantAvailable: checkoutAvailable(fresh.country, fresh.currency, 0),
      fxRate: (await fx.getRates())[fresh.currency] || fx.FALLBACK_RATES[fresh.currency] || 1,
      deposits: db.prepare('SELECT * FROM deposits WHERE user_id=? AND COALESCE(panel_id,0)=0 ORDER BY id DESC LIMIT 20').all(me.id),
    });
  }
  if (p === '/api/panel-admin/wallet-topup/deposit' && req.method === 'POST') {
    if (!isOwner) return json(res,403,{error:'Only the panel owner can top up the PoloViral wholesale wallet'});
    if (me.impersonated_by) return json(res,403,{error:'View-only: deposits are disabled while viewing as this account'});
    audit(panelActorEmail(me),'panel.wallet_topup',`${panel.slug} via PoloViral main methods`);
    return createWalletDeposit(req, res, me, body, () => false);
  }
  if (p === '/api/panel-admin/wallet-topup/deposit/check' && req.method === 'POST') {
    if (!isOwner) return json(res,403,{error:'Only the panel owner can top up the PoloViral wholesale wallet'});
    if (me.impersonated_by) return json(res,403,{error:'View-only: deposits are disabled while viewing as this account'});
    return checkWalletDeposit(req, res, me, body, () => false);
  }
  if (p === '/api/panel-admin/settings' && req.method === 'POST') {
    if (adminOnly()) return;
    const name = body.name===undefined?panel.name:String(body.name).trim().slice(0,80);
    if (!name) return json(res,400,{error:'Panel name required'});
    const markup = body.markupPct===undefined?panel.markup_pct:strictNum(body.markupPct);
    if (!Number.isFinite(markup)||markup<0||markup>1000) return json(res,400,{error:'Markup must be 0–1000%'});
    const refPct = body.referralPct===undefined?(panel.referral_pct||0):strictNum(body.referralPct);
    if(!Number.isFinite(refPct)||refPct<0||refPct>50) return json(res,400,{error:'Referral % must be 0–50'});
    const waCountryRaw = body.whatsappCountry!==undefined?body.whatsappCountry
      :(body.whatsappDefaultCountry!==undefined?body.whatsappDefaultCountry:(panel.whatsapp_country||'KE'));
    const waCountry = whatsapp.countryByCode(waCountryRaw);
    if (!waCountry) return json(res,400,{error:'Choose a WhatsApp country from the list'});
    const waRaw = body.whatsappSupport!==undefined?body.whatsappSupport
      :(body.whatsappUsername!==undefined?body.whatsappUsername
      :(body.whatsappNumber!==undefined?body.whatsappNumber:(panel.whatsapp_number||panel.whatsapp_username||'')));
    // The panel's OWN selected country — never the main owner's
    // calling code (no owner fallback onto a tenant panel).
    const wa = whatsapp.parseWhatsappSupport(waRaw, waCountry.callingCode);
    if(!wa.ok) return json(res,400,{error:wa.error});
    const tgRaw = body.telegramSupport!==undefined?body.telegramSupport
      :(body.telegramLink!==undefined?body.telegramLink
      :(body.telegramUsername!==undefined?body.telegramUsername:(panel.telegram_username||'')));
    const tg = whatsapp.parseTelegramSupport(tgRaw);
    if(!tg.ok) return json(res,400,{error:tg.error});
    db.prepare(`UPDATE panels SET name=?,logo_text=?,color_primary=?,color_accent=?,markup_pct=?,referral_pct=?,whatsapp_number=?,whatsapp_username=?,whatsapp_country=?,telegram_username=?,updated_at=datetime('now') WHERE id=?`)
      .run(name,String(body.logoText??panel.logo_text).slice(0,40),
        validColor(body.colorPrimary)?body.colorPrimary:panel.color_primary,
        validColor(body.colorAccent)?body.colorAccent:panel.color_accent,markup,refPct,
        wa.kind==='number'?wa.value:'',wa.kind==='username'?wa.value:'',waCountry.code,tg.value,panel.id);
    audit(panelActorEmail(me),'panel.settings',panel.slug);
    return json(res,200,{ok:true,panel:panelOwnerView(db.prepare('SELECT * FROM panels WHERE id=?').get(panel.id),me)});
  }
  if (p === '/api/panel-admin/logo' && req.method === 'POST') {
    if (adminOnly()) return;
    if (body.remove) { db.prepare("UPDATE panels SET logo_data='',logo_mime='' WHERE id=?").run(panel.id); audit(panelActorEmail(me),'panel.logo_remove',panel.slug); return json(res,200,{ok:true,hasLogo:false}); }
    const v = validateLogo(body.dataUrl); if (v.error) return json(res,400,{error:v.error});
    db.prepare('UPDATE panels SET logo_data=?,logo_mime=? WHERE id=?').run(v.data,v.mime,panel.id); audit(panelActorEmail(me),'panel.logo_update',panel.slug);
    return json(res,200,{ok:true,hasLogo:true,logoUrl:`/panel-logo/${panel.slug}`});
  }
  if (p === '/api/panel-admin/country-markups') {
    if (adminOnly()) return;
    if (req.method==='GET') return json(res,200,{markups:db.prepare('SELECT country,markup_pct FROM country_markups WHERE panel_id=?').all(panel.id),globalMarkupPct:panel.markup_pct});
    const code=String(body.country||'').toUpperCase();
    if (!fx.COUNTRIES.some(c=>c.code===code)) return json(res,400,{error:'Unknown country'});
    if (body.markupPct===null||body.markupPct==='') db.prepare('DELETE FROM country_markups WHERE panel_id=? AND country=?').run(panel.id,code);
    else { const pct=strictNum(body.markupPct); if(!Number.isFinite(pct)||pct<0||pct>1000) return json(res,400,{error:'Markup must be 0–1000%'});
      db.prepare('INSERT INTO country_markups(panel_id,country,markup_pct) VALUES(?,?,?) ON CONFLICT(panel_id,country) DO UPDATE SET markup_pct=excluded.markup_pct').run(panel.id,code,pct); }
    return json(res,200,{ok:true});
  }
  if (p === '/api/panel-admin/gateways') {
    if (mini) return json(res,403,{error:'Mini admin cannot see payment processors'});
    if (req.method==='GET') {
      const rows=db.prepare('SELECT country,method,config FROM gateways WHERE panel_id=?').all(panel.id).map(r=>{
        const cfg=JSON.parse(r.config||'{}'); const masked={}; for(const k of Object.keys(cfg)) masked[k]=maskKey(String(cfg[k]));
        const proc=gatewaysLib.processorByStoredName(r.method);
        const variant=proc&&proc.variants?proc.variants.find(v=>v.storedName===r.method):null;
        return {country:r.country,method:r.method,processorId:proc?proc.id:null,variantId:variant?variant.id:null,keys:masked,complete:!!proc&&gatewaysLib.isIntegratedConfig(proc,r.method,cfg),
          warning:proc?gatewaysLib.capabilityWarning(proc.id,fx.countryByCode(r.country)):null};});
      return json(res,200,{gateways:rows,gatewayProcessors:gatewaysLib.PROCESSORS,
        gatewayMethods:Object.fromEntries(fx.COUNTRIES.map(c=>[c.code,gatewaysLib.methodsForCountry(c)])),
        gatewayCapabilities:gatewaysLib.PROCESSOR_CURRENCIES,globalAggregatorIds:GLOBAL_AGGREGATOR_IDS,
        webhookUrls:{paystack:`https://${panel.slug}.${PANEL_BASE_DOMAIN}/api/webhooks/paystack`,
          flutterwave:`https://${panel.slug}.${PANEL_BASE_DOMAIN}/api/webhooks/flutterwave`,
          pawapay:`https://${panel.slug}.${PANEL_BASE_DOMAIN}/api/webhooks/pawapay`,
          heleket:`https://${panel.slug}.${PANEL_BASE_DOMAIN}/api/webhooks/heleket`}});
    }
    const country=String(body.country||'').trim().toUpperCase();
    const proc=body.processorId?gatewaysLib.byId[String(body.processorId)]:null;
    if (!proc) return json(res,400,{error:'Unknown processor'});
    if (country!==GLOBAL_GATEWAY_COUNTRY && !fx.COUNTRIES.some(c=>c.code===country)) return json(res,400,{error:'Unknown country'});
    if (country===GLOBAL_GATEWAY_COUNTRY && !GLOBAL_AGGREGATOR_IDS.includes(proc.id)) return json(res,400,{error:'That processor must be saved per country'});
    const method=gatewaysLib.storedNameFor(proc,body.variant?String(body.variant):undefined);
    if (body.remove) {
      // Remove by the exact stored method when the UI sends it, so a
      // variant processor (e.g. Peach Checkout vs Payments API) is
      // removed precisely — re-editing processors anytime must work.
      const exactMethod=isStr(body.method)&&gatewaysLib.storedNames(proc).includes(body.method)?body.method:method;
      const del=db.prepare('DELETE FROM gateways WHERE panel_id=? AND country=? AND method=?').run(panel.id,country,exactMethod);
      audit(panelActorEmail(me),'panel.gateway_remove',`${panel.slug} ${country} ${exactMethod}`);
      return json(res,200,{ok:true,removed:del.changes>0});
    }
    const existing=db.prepare('SELECT config FROM gateways WHERE panel_id=? AND country=? AND method=?').get(panel.id,country,method);
    const cfg=existing?JSON.parse(existing.config||'{}'):{};
    const allowed=new Set(gatewaysLib.fieldsFor(proc,body.variant?String(body.variant):undefined).map(f=>f.key));
    for(const [k,v] of Object.entries(body.keys||{})){ if(!v||!allowed.has(k)) continue;
      if(!isStr(v)) return json(res,400,{error:`Credential field ${k} must be text`}); cfg[k]=v.trim(); }
    for(const k of Array.isArray(body.clearKeys)?body.clearKeys:[]) if(allowed.has(k)) delete cfg[k];
    if (!Object.keys(cfg).length) return json(res,400,{error:'Enter at least one credential field'});
    if (proc.id === 'heleket') { const problem = heleket.keyProblem(cfg); if (problem) return json(res,400,{error:problem}); }
    if (proc.id === 'pawapay') { const problem = pawapay.tokenProblem(cfg.api_token || ''); if (problem) return json(res,400,{error:problem}); }
    db.prepare('INSERT INTO gateways(panel_id,country,method,config) VALUES(?,?,?,?) ON CONFLICT(panel_id,country,method) DO UPDATE SET config=excluded.config')
      .run(panel.id,country,method,JSON.stringify(cfg));
    audit(panelActorEmail(me),'panel.gateway_save',`${panel.slug} ${country} ${method}`);
    return json(res,200,{ok:true,complete:gatewaysLib.isIntegratedConfig(proc,method,cfg),
      warning:country===GLOBAL_GATEWAY_COUNTRY?null:gatewaysLib.capabilityWarning(proc.id,fx.countryByCode(country))});
  }
  if (p === '/api/panel-admin/lookup' && req.method==='GET') {
    const email=String(q.get('email')||q.get('search')||'').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) return json(res,400,{error:'Enter the full email the customer used while paying'});
    audit(panelActorEmail(me), mini?'panel.mini_lookup':'panel.lookup', `${panel.slug} ${email}`);
    return json(res,200,await scopedPaymentEmailLookup(panel.id,email,{mini}));
  }
  if (p === '/api/panel-admin/users' && req.method==='GET') {
    // Every account OF THIS PANEL — customers AND its mini admins.
    // The overview Users count includes staff, so this list must too:
    // a panel with 1 customer + 1 mini admin shows both rows, the
    // mini labelled Mini admin with real Online/Offline presence
    // (owner report 2026-12-13: Users said 2, only the customer
    // could be seen and the mini's presence was nowhere).
    const search=String(q.get('search')||'').trim();
    const presence=String(q.get('presence')||'all').trim().toLowerCase();
    if (!['all','online','offline'].includes(presence))
      return json(res,400,{error:'presence must be all, online or offline'});
    const like='%'+search.replace(/[\\%_]/g,'\\$&')+'%';
    const searchWhere=`(? = '' OR users.email LIKE ? ESCAPE '\\' OR users.name LIKE ? ESCAPE '\\'
      OR CAST(users.id AS TEXT) = ?
      OR (? IN ('mini','mini admin','staff','employee') AND users.role='tenant_mini_admin')
      OR (? = 'customer' AND users.role='customer'))`;
    const searchArgs=[search,like,like,search,search.toLowerCase(),search.toLowerCase()];
    const onlineExpr=`EXISTS (SELECT 1 FROM presence pr
        JOIN sessions ps ON ps.token = pr.session_token AND ps.expires_at > datetime('now')
        WHERE pr.user_id = users.id
          AND pr.last_seen_at >= datetime('now', '-${PRESENCE_ONLINE_SECONDS} seconds'))
        AND users.banned = 0
        AND NOT (users.role IN ('mini_admin','tenant_mini_admin') AND users.staff_disabled = 1)`;
    const countsRow=db.prepare(`SELECT COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN ${onlineExpr} THEN 1 ELSE 0 END),0) AS online,
        COALESCE(SUM(CASE WHEN users.role='customer' THEN 1 ELSE 0 END),0) AS customers,
        COALESCE(SUM(CASE WHEN users.role='tenant_mini_admin' THEN 1 ELSE 0 END),0) AS mini_admins
      FROM users WHERE users.panel_id=? AND ${searchWhere}`).get(panel.id,...searchArgs);
    const counts={all:countsRow.total,online:countsRow.online,
      offline:countsRow.total-countsRow.online,
      customers:countsRow.customers,miniAdmins:countsRow.mini_admins};
    const presenceWhere=presence==='online'?`AND (${onlineExpr})`
      :presence==='offline'?`AND NOT (${onlineExpr})`:'';
    const rows=db.prepare(`SELECT users.*, ${presenceSelect('users')} FROM users
      WHERE users.panel_id=? AND ${searchWhere} ${presenceWhere}
      ORDER BY users.id DESC LIMIT 300`).all(panel.id,...searchArgs);
    return json(res,200,{counts,users:await Promise.all(rows.map(async u=>({id:u.id,email:u.email,name:u.name,role:u.role,
      roleLabel:u.role==='tenant_mini_admin'?'Mini admin':u.role==='customer'?'Customer':u.role,
      isStaff:u.role==='tenant_mini_admin',isSelf:u.id===me.id,banned:!!u.banned,
      isPanelOwner:false,canLoginAs:u.role==='customer'&&u.panel_id===panel.id&&u.id!==panel.owner_user_id,
      canResetPassword:u.role==='customer'&&u.panel_id===panel.id&&u.id!==panel.owner_user_id,
      staffDisabled:!!u.staff_disabled,mustChangePassword:!!u.must_change_password,
      status:u.banned?'banned':u.staff_disabled?'disabled':u.must_change_password?'waiting':'active',
      country:u.country,currency:u.currency,createdAt:u.created_at,
      balance:u.role==='customer'?await fx.formatKsh(u.balance_micro):null,balanceMicro:u.role==='customer'?u.balance_micro:null,
      orders:u.role==='customer'?db.prepare('SELECT COUNT(*) c FROM orders WHERE user_id=?').get(u.id).c:null,...presenceFields(u)})))});
  }
  if (p === '/api/panel-admin/users/adjust' && req.method==='POST') {
    if (adminOnly()) return;
    const u=db.prepare('SELECT * FROM users WHERE id=? AND panel_id=?').get(body.userId,panel.id);
    if(!u) return json(res,404,{error:'User not found'});
    if(u.role!=='customer') return json(res,400,{error:'Mini admin accounts have no wallet — funds cannot be added or removed'});
    const amt=strictNum(body.amountKsh); if(!Number.isFinite(amt)||amt===0) return json(res,400,{error:'Enter an amount in KSh'});
    // Convert the magnitude, then apply the sign once — converting the
    // signed amount and multiplying by the sign again would turn a
    // REMOVE FUNDS into an add.
    const microAmt=Math.round(await fx.toUsdMicro(Math.abs(amt),'KES'))*(amt<0?-1:1);
    if (u.balance_micro+microAmt<0) return json(res,400,{error:'Balance cannot go below zero'});
    adjustBalance(u.id,microAmt,'admin_adjust',`panel ${panel.slug}`);
    audit(panelActorEmail(me),'panel.user_adjust',`${panel.slug} ${u.email} ${amt} KSh`);
    const newBalanceMicro=u.balance_micro+microAmt;
    return json(res,200,{ok:true,balanceMicro:newBalanceMicro,balanceKsh:await fx.formatKsh(newBalanceMicro)});
  }
  if (p === '/api/panel-admin/users/ban' && req.method==='POST') {
    if (adminOnly()) return;
    const u=db.prepare('SELECT * FROM users WHERE id=? AND panel_id=?').get(body.userId,panel.id);
    if(!u||u.role!=='customer') return json(res,404,{error:'Customer not found'});
    db.prepare('UPDATE users SET banned=? WHERE id=?').run(body.banned?1:0,u.id); audit(panelActorEmail(me),body.banned?'panel.user_ban':'panel.user_unban',`${panel.slug} ${u.email}`);
    if(body.banned) db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
    return json(res,200,{ok:true});
  }
  if (p === '/api/panel-admin/users/reset-password' && req.method==='POST') {
    // Password-reset help, scoped: owner + tenant mini may reset a
    // regular customer OF THIS PANEL only — never staff, the panel
    // owner, main accounts or another panel's customers. Staff
    // passwords are reset only via Mini admins (employees) above.
    const u=db.prepare('SELECT * FROM users WHERE id=? AND panel_id=?').get(body.userId,panel.id);
    if(!u || u.role!=='customer' || u.id===panel.owner_user_id)
      return json(res,403,{error:'Password reset help is only for regular customers of this panel'});
    return json(res,200,resetPasswordHelp(me,u,
      mini?'panel.mini_user_reset_password':'panel.user_reset_password',`${panel.slug} ${u.email}`));
  }
  if (p === '/api/panel-admin/users/login-as' && req.method==='POST') {
    const u=db.prepare('SELECT * FROM users WHERE id=?').get(body.userId);
    if(!u) return json(res,404,{error:'Customer not found'});
    const blocked=loginAsBlockReason(me,u,panel);
    if(blocked){
      audit(panelActorEmail(me),mini?'panel.mini_login_as_denied':'panel.admin_login_as_denied',`${panel.slug} tried ${u.email} (${u.role}${u.id===panel.owner_user_id?', panel owner':''}): ${blocked}`);
      return json(res,403,{error:blocked,code:'login_as_forbidden'});
    }
    const originStack=loginAsOriginStack(me,{
      panelSlug:panel.slug,
      returnHash:`#/panel-admin?slug=${encodeURIComponent(panel.slug)}&tab=users`,
    });
    dropPresentedSession(req); startSession(res,u.id,me.id,originStack,req);
    audit(panelActorEmail(me),mini?'panel.mini_login_as':'panel.admin_login_as',`${panel.slug} as ${u.email}`);
    return json(res,200,{ok:true, viewOnly:false, canPlaceOrders:true, loginAsFullPower:!mini,
      message: mini
        ? `Signed in as ${u.email} — only New order and Orders are available. You can place a wallet order for them from their balance only (audit-logged as placed by you); checkout, adding funds, cancel, tickets and API changes stay disabled in mini login-as.`
        : `Signed in as ${u.email} — full panel-owner power on this panel: wallet/mass orders, checkout, adding funds, cancel, checkout check/retry, tickets and API key/whitelist for this customer, all audit-logged as done by you. Password/country changes stay disabled in login-as.`,
      user:safeUser({...u,panel_slug:panel.slug,impersonated_by:me.id,impersonated_by_role:me.role,impersonated_by_email:me.email,origin_stack:originStack}),
      viewTo:{path:`/panel/${panel.slug}/`,hash:'#/dashboard?tab=orders',panelSlug:panel.slug}});
  }
  if (p === '/api/panel-admin/orders' && req.method==='GET') {
    const status=String(q.get('status')||''); const search=String(q.get('search')||'').trim();
    const pageSize=Math.min(50,Math.max(1,parseInt(q.get('pageSize'),10)||20));
    // Mini: no payment-email substring probing — exact-email retrieve
    // (Users → Retrieve) is the only payment-email path.
    // Exact order-code / numeric-ID match always finds that order on
    // THIS panel, whatever status tab is active; partial searches
    // still respect the tab. Scope (this panel only) never bypassed.
    const like='%'+search.replace(/[\\%_]/g,'\\$&')+'%';
    const searchCond=mini
      ? "(o.code LIKE ? ESCAPE '\\' OR CAST(o.id AS TEXT)=? OR o.link LIKE ? ESCAPE '\\' OR o.guest_email LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\')"
      : "(o.code LIKE ? ESCAPE '\\' OR CAST(o.id AS TEXT)=? OR o.link LIKE ? ESCAPE '\\' OR o.guest_email LIKE ? ESCAPE '\\' OR o.payment_email LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\')";
    const searchArgs=mini?[like,search,like,like,like]:[like,search,like,like,like,like];
    const where=!search ? `o.panel_id=? ${status?'AND o.status=?':''}`
      : !status ? `o.panel_id=? AND ${searchCond}`
      : `o.panel_id=? AND ((o.code=? OR CAST(o.id AS TEXT)=?) OR (o.status=? AND ${searchCond}))`;
    const args=!search ? [panel.id,...(status?[status]:[])]
      : !status ? [panel.id,...searchArgs]
      : [panel.id,search,search,status,...searchArgs];
    const total=db.prepare(`SELECT COUNT(*) c FROM orders o LEFT JOIN users u ON u.id=o.user_id WHERE ${where}`).get(...args).c;
    const totalPages=Math.max(1,Math.ceil(total/pageSize));
    const page=Math.min(totalPages,Math.max(1,parseInt(q.get('page'),10)||1));
    let rows=db.prepare(`SELECT o.*,u.email user_email,u.name user_name FROM orders o LEFT JOIN users u ON u.id=o.user_id
      WHERE ${where} ORDER BY o.id DESC LIMIT ? OFFSET ?`).all(...args,pageSize,(page-1)*pageSize);
    rows=await syncOrdersBounded(rows);
    const counts={};
    const countWhere=!search ? 'o.panel_id=?' : `o.panel_id=? AND ((o.code=? OR CAST(o.id AS TEXT)=?) OR (${searchCond}))`;
    const countArgs=!search ? [panel.id] : [panel.id,search,search,...searchArgs];
    for(const st of ORDER_STATUSES) counts[st]=db.prepare(`SELECT COUNT(*) c FROM orders o LEFT JOIN users u ON u.id=o.user_id WHERE ${countWhere} AND o.status=?`).get(...countArgs,st).c;
    counts.All=db.prepare(`SELECT COUNT(*) c FROM orders o LEFT JOIN users u ON u.id=o.user_id WHERE ${countWhere}`).get(...countArgs).c;
    return json(res,200,{orders:rows.map(o=>mini?miniOrderView(o):({...miniOrderView(o),
      paymentEmail:o.payment_email || undefined,
      chargeMicro:o.charge_micro,wholesaleMicro:o.wholesale_charged?Math.max(0,o.wholesale_micro-o.wholesale_refunded_micro):0,refundedMicro:o.refunded_micro,
      profitMicro:(o.paid_micro??o.charge_micro)-o.refunded_micro-(o.wholesale_charged?o.wholesale_micro-o.wholesale_refunded_micro:0)})),counts,total,page,pageSize,totalPages});
  }
  if (p === '/api/panel-admin/orders/cancel' && req.method==='POST') {
    const o=db.prepare('SELECT * FROM orders WHERE id=? AND panel_id=?').get(body.orderId,panel.id);
    if(!o) return json(res,404,{error:'Order not found'});
    const r=await cancelOrder(o,mini?'mini admin':'panel admin',me.email);
    if (r.ok) audit(panelActorEmail(me), mini?'panel.mini_order_cancel':'panel.order_cancel', `${panel.slug} ${o.code} cancelled`);
    return json(res,r.ok?200:400,r.ok?{ok:true,order:miniOrderView(r.order)}:{error:scrubMiniText(r.error||'',[o.provider_order_id])||'Cannot cancel'});
  }
  if (p === '/api/panel-admin/orders/sync' && req.method==='POST') {
    // Tenant admin + tenant mini: refresh ALL open statuses for THIS
    // panel together. Aggregate counts only in the response/audit —
    // never provider names, IDs or raw provider errors.
    const rows=db.prepare("SELECT * FROM orders WHERE panel_id=? AND status IN ('Pending','In Progress','Partial') AND provider_order_id!='' ORDER BY id DESC LIMIT 200").all(panel.id);
    const before=new Map(rows.map(o=>[o.id,[o.status,o.remains,o.provider_status].join('|')]));
    const after=await syncOrdersBounded(rows,{force:true,budgetMs:20000});
    const refreshed=after.filter(o=>o._providerSyncOk).length;
    const updated=after.filter(o=>before.get(o.id)!==[o.status,o.remains,o.provider_status].join('|')).length;
    const failed=Math.max(0,rows.length-refreshed);
    audit(panelActorEmail(me),mini?'panel.mini_orders_refresh':'panel.orders_refresh',
      `${panel.slug}: ${refreshed}/${rows.length} open orders refreshed, ${updated} updated, ${failed} could not refresh`);
    return json(res,200,{ok:true,checked:rows.length,synced:refreshed,refreshed,updated,failed});
  }
  if (p === '/api/panel-admin/services' && req.method==='GET') {
    const svcSearch=String(q.get('search')||'').trim();
    const svcLike='%'+svcSearch.replace(/[\\%_]/g,'\\$&')+'%';
    const svcWhere=`s.removed=0 AND ${NOT_STARTER_SQL}`+(svcSearch?` AND (s.name LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\' OR pl.name LIKE ? ESCAPE '\\' OR CAST(s.id AS TEXT)=?)`:'');
    const svcArgs=svcSearch?[svcLike,svcLike,svcLike,svcSearch]:[];
    const svcTotal=db.prepare(`SELECT COUNT(*) c FROM services s JOIN platforms pl ON pl.id=s.platform_id JOIN categories c ON c.id=s.category_id WHERE ${svcWhere}`).get(...svcArgs).c;
    const svcPageSize=Math.min(200,Math.max(1,parseInt(q.get('pageSize'),10)||100));
    const svcTotalPages=Math.max(1,Math.ceil(svcTotal/svcPageSize));
    const svcPage=Math.min(svcTotalPages,Math.max(1,parseInt(q.get('page'),10)||1));
    const rows=db.prepare(`SELECT s.*,pl.name platform_name,c.name category_name,pr.active provider_active,pr.api_key provider_api_key,pr.base_url provider_base_url,
        EXISTS (SELECT 1 FROM panel_hidden_services phs WHERE phs.panel_id=? AND phs.service_id=s.id) hidden_on_panel
      FROM services s JOIN platforms pl ON pl.id=s.platform_id JOIN categories c ON c.id=s.category_id JOIN providers pr ON pr.id=s.provider_id
      WHERE ${svcWhere} ORDER BY pl.sort,c.name,s.cost_usd_micro LIMIT ? OFFSET ?`).all(panel.id,...svcArgs,svcPageSize,(svcPage-1)*svcPageSize);
    return json(res,200,{total:svcTotal,page:svcPage,pageSize:svcPageSize,totalPages:svcTotalPages,services:rows.map(s=>{ const view=miniServiceView(s); return {...view,
      hiddenOnPanel:!!s.hidden_on_panel,
      status: s.hidden_on_panel ? 'hidden' : view.status,
      statusLabel: s.hidden_on_panel ? 'Hidden on this panel' : view.statusLabel,
      wholesaleMicro:mini?undefined:wholesalePriceMicro(s,panel),
      sellMicro:mini?undefined:tenantSellingPriceMicro(s,panel)}; })});
  }
  if (p === '/api/panel-admin/services/hide' && req.method==='POST') {
    // Owner + child mini: hide/show on THIS panel only. The shared
    // catalogue row is never touched, so main and other panels keep
    // selling the service.
    const svc=db.prepare("SELECT id,name,active FROM services WHERE id=? AND removed=0 AND trim(provider_service_id)<>''").get(strictInt(body.serviceId));
    if(!svc) return json(res,404,{error:'Service not found'});
    const hidden = body.hidden === undefined ? !isServiceHiddenOnPanel(panel.id,svc.id) : !!body.hidden;
    if (hidden && !svc.active) return json(res,400,{error:'Service is unavailable — it cannot be hidden until it is live again (unhiding is always allowed)'});
    if (hidden) db.prepare('INSERT OR IGNORE INTO panel_hidden_services(panel_id,service_id) VALUES(?,?)').run(panel.id,svc.id);
    else db.prepare('DELETE FROM panel_hidden_services WHERE panel_id=? AND service_id=?').run(panel.id,svc.id);
    audit(panelActorEmail(me), mini?(hidden?'panel.mini_service_hide':'panel.mini_service_show'):(hidden?'panel.service_hide':'panel.service_show'),
      `${panel.slug} #${svc.id} ${scrubMiniText(svc.name)||'Service'}`);
    return json(res,200,{ok:true,serviceId:svc.id,hiddenOnPanel:hidden});
  }
  if (p === '/api/panel-admin/services/refresh' && req.method==='POST') {
    // Tenant admin + tenant mini: one aggregate Refresh services
    // action for the whole catalogue. miniSyncAllResponse strips
    // provider names/IDs/raw errors for BOTH roles.
    const results=await syncAllProviders('panel-refresh',me.email);
    const refreshed=results.filter(r=>r.ok).length;
    audit(panelActorEmail(me),mini?'panel.mini_services_refresh':'panel.services_refresh',
      `${panel.slug}: ${refreshed}/${results.length} connections refreshed`);
    if (!results.length || !refreshed)
      return json(res,502,{error:'Services could not be refreshed right now — please try again shortly or ask the panel owner to check the service connections.'});
    return json(res,200,miniSyncAllResponse(results));
  }
  if (p === '/api/panel-admin/deposits' && req.method==='GET') {
    if(mini) return json(res,403,{error:'Mini admin cannot see deposits'});
    return json(res,200,{deposits:db.prepare(`SELECT d.*,u.email user_email FROM deposits d JOIN users u ON u.id=d.user_id WHERE d.panel_id=? ORDER BY d.id DESC LIMIT 200`).all(panel.id)});
  }
  if (p === '/api/panel-admin/deposits/decide' && req.method==='POST') {
    if(adminOnly()) return;
    const d=db.prepare('SELECT * FROM deposits WHERE id=? AND panel_id=?').get(body.depositId,panel.id);
    if(!d) return json(res,404,{error:'Deposit not found'});
    if(body.approve){ if(!creditDepositOnce(d,'panel-admin')) return json(res,400,{error:'Deposit already decided'}); }
    else { const c=db.prepare("UPDATE deposits SET status='rejected' WHERE id=? AND status='pending'").run(d.id); if(!c.changes) return json(res,400,{error:'Deposit already decided'}); }
    audit(panelActorEmail(me), body.approve?'panel.deposit_approve':'panel.deposit_reject', `${panel.slug} deposit #${d.id}`);
    return json(res,200,{ok:true});
  }
  if (p === '/api/panel-admin/tickets' && req.method==='GET') {
    if(mini) return json(res,403,{error:'Mini admin cannot see support tickets'});
    const rows=db.prepare('SELECT * FROM tickets WHERE panel_id=? ORDER BY id DESC LIMIT 100').all(panel.id);
    for(const t of rows) t.messages=db.prepare('SELECT * FROM ticket_messages WHERE ticket_id=? ORDER BY id').all(t.id);
    return json(res,200,{tickets:rows});
  }
  if (p === '/api/panel-admin/tickets/reply' && req.method==='POST') {
    if(mini) return json(res,403,{error:'Mini admin cannot reply to support tickets'});
    const t=db.prepare('SELECT * FROM tickets WHERE id=? AND panel_id=?').get(body.ticketId,panel.id);
    if(!t||!isStr(body.message)||!body.message.trim()) return json(res,400,{error:'Ticket and message required'});
    db.prepare("INSERT INTO ticket_messages(ticket_id,author,body) VALUES(?,?,?)").run(t.id,mini?'mini_admin':'admin',body.message.slice(0,4000));
    db.prepare("UPDATE tickets SET status='answered' WHERE id=?").run(t.id);
    audit(panelActorEmail(me), 'panel.ticket_reply', `${panel.slug} ticket #${t.id}`);
    return json(res,200,{ok:true});
  }
  if (p === '/api/panel-admin/profit' && req.method==='GET') {
    if(mini) return json(res,403,{error:'Mini admin cannot see profit'});
    const agg=db.prepare(`SELECT COUNT(*) orders,COALESCE(SUM(COALESCE(paid_micro,charge_micro)-refunded_micro),0) revenue,
      COALESCE(SUM(CASE WHEN wholesale_charged=1 THEN wholesale_micro-wholesale_refunded_micro ELSE 0 END),0) wholesale FROM orders WHERE panel_id=? AND payment_state='paid'`).get(panel.id);
    return json(res,200,{orders:agg.orders,revenueMicro:agg.revenue,wholesaleMicro:agg.wholesale,profitMicro:agg.revenue-agg.wholesale,
      revenue:await fx.formatKsh(agg.revenue),wholesale:await fx.formatKsh(agg.wholesale),profit:await fx.formatKsh(agg.revenue-agg.wholesale)});
  }
  if (p === '/api/panel-admin/employees') {
    if(adminOnly()) return;
    if(req.method==='GET') {
      const rows=db.prepare("SELECT * FROM users WHERE panel_id=? AND role='tenant_mini_admin' ORDER BY id").all(panel.id);
      return json(res,200,{employees:rows.map((u)=>employeeViewWithSignIn(req,panel,u,ownerOverride)),canTestMini:!!ownerOverride});
    }
    const email=String(body.email||'').trim().toLowerCase(); const name=String(body.name||'').trim().slice(0,80);
    if(body.action==='test-login-as'){
      const u=db.prepare("SELECT * FROM users WHERE id=? AND panel_id=? AND role='tenant_mini_admin'").get(body.userId,panel.id);
      if(!u) return json(res,404,{error:'Employee not found'});
      if(!ownerOverride) {
        audit(panelActorEmail(me),'panel.employee_test_denied',`${panel.slug} ${u.email}`);
        return json(res,403,{error:'Only the main PoloViral admin can test a mini admin account. Give the employee the sign-in details below, or test in a private window with their temporary password.',code:'main_admin_only'});
      }
      if(u.staff_disabled || u.banned) return json(res,403,{error:'This employee account is disabled — enable it before testing'});
      const originStack=loginAsOriginStack(me,{
        panelSlug:panel.slug,
        returnHash:`#/panel-admin?slug=${encodeURIComponent(panel.slug)}&tab=employees`,
      });
      dropPresentedSession(req); startSession(res,u.id,me.id,originStack,req);
      const ultimate = me.impersonated_by ? accountById(me.impersonated_by) : me;
      audit((ultimate && ultimate.email) || me.email,'panel.employee_test_login_as',
        `${panel.slug} ${u.email}${me.impersonated_by ? ` via panel owner ${me.email}` : ''} view-only`);
      return json(res,200,{ok:true,viewOnly:true,miniTestView:true,canPlaceOrders:false,
        message:`Testing ${u.email} as ${panel.name} mini admin — view-only. Services, Users and Orders are exactly what they see; changes, refresh, cancel, login-as and password reset are disabled in this test.${u.must_change_password ? ' They are still waiting for first sign-in / password change.' : ''}`,
        user:safeUser({...u,panel_slug:panel.slug,impersonated_by:me.id,impersonated_by_role:me.role,impersonated_by_email:me.email,origin_stack:originStack}),
        viewTo:{path:`/panel/${panel.slug}/`,hash:'#/panel-admin',panelSlug:panel.slug}});
    }
    if(body.action==='disable'||body.action==='revoke'||body.action==='reset'){
      const u=db.prepare("SELECT * FROM users WHERE id=? AND panel_id=? AND role='tenant_mini_admin'").get(body.userId,panel.id);
      if(!u) return json(res,404,{error:'Employee not found'});
      if(body.action==='revoke'){ db.prepare("UPDATE users SET role='customer',staff_disabled=0,must_change_password=1 WHERE id=?").run(u.id); db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id); }
      if(body.action==='disable'){ db.prepare('UPDATE users SET staff_disabled=? WHERE id=?').run(body.disabled?1:0,u.id); }
      let temp=null;
      if(body.action==='reset'){ temp=tempPassword(); const h=hashPassword(temp);
        db.prepare('UPDATE users SET pass_hash=?,salt=?,must_change_password=1 WHERE id=?').run(h.hash,h.salt,u.id); }
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
      audit(panelActorEmail(me),
        body.action==='reset' ? 'panel.employee_reset'
          : body.action==='revoke' ? 'panel.employee_revoke'
          : body.disabled ? 'panel.employee_disable' : 'panel.employee_enable',
        `${panel.slug} ${u.email}`);
      const fresh=db.prepare('SELECT * FROM users WHERE id=?').get(u.id);
      return json(res,200,{ok:true,tempPassword:temp||undefined,
        employee:employeeViewWithSignIn(req,panel,fresh,ownerOverride),
        signIn:employeeSignInDetails(req,panel,fresh,temp||'')});
    }
    if(!EMAIL_RE.test(email)||!name) return json(res,400,{error:'Employee name and valid email required'});
    // Staff can be managed anytime: re-adding a previously revoked
    // mini (now a plain customer of THIS panel) promotes them back
    // with a fresh temp password instead of dead-ending on the email.
    const existingEmp=db.prepare('SELECT * FROM users WHERE email=?').get(email);
    if(existingEmp){
      if(existingEmp.role==='tenant_mini_admin'&&existingEmp.panel_id===panel.id)
        return json(res,400,{error:'That person is already a mini admin on this panel — use New temp password to reset them'});
      if(existingEmp.role!=='customer'||existingEmp.panel_id!==panel.id)
        return json(res,400,{error:'An account with this email already exists outside this panel'});
      const temp=tempPassword(); const h=hashPassword(temp);
      db.prepare("UPDATE users SET role='tenant_mini_admin',name=?,pass_hash=?,salt=?,must_change_password=1,staff_disabled=0 WHERE id=?")
        .run(name,h.hash,h.salt,existingEmp.id);
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(existingEmp.id);
      db.prepare('DELETE FROM api_keys WHERE user_id=?').run(existingEmp.id);
      audit(panelActorEmail(me),'panel.employee_readd',`${panel.slug} ${email}`);
      const fresh=db.prepare('SELECT * FROM users WHERE id=?').get(existingEmp.id);
      return json(res,200,{ok:true,employeeId:existingEmp.id,tempPassword:temp,readded:true,
        employee:employeeViewWithSignIn(req,panel,fresh,ownerOverride),
        signIn:employeeSignInDetails(req,panel,fresh,temp)});
    }
    const temp=tempPassword(); const h=hashPassword(temp);
    const ins=db.prepare(`INSERT INTO users(email,name,pass_hash,salt,role,country,currency,panel_id,must_change_password)
      VALUES(?,?,?,?,?,?,?,?,1)`).run(email,name,h.hash,h.salt,'tenant_mini_admin',me.country,me.currency,panel.id);
    audit(panelActorEmail(me),'panel.employee_create',`${panel.slug} ${email}`);
    const fresh=db.prepare('SELECT * FROM users WHERE id=?').get(ins.lastInsertRowid);
    return json(res,200,{ok:true,employeeId:Number(ins.lastInsertRowid),tempPassword:temp,
      employee:employeeViewWithSignIn(req,panel,fresh,ownerOverride),
      signIn:employeeSignInDetails(req,panel,fresh,temp)});
  }
  if (p === '/api/panel-admin/domain') {
    if(adminOnly()) return;
    if(req.method==='GET') return json(res,200,{domain:domainInstructions(panel),nameservers:panelNs()});
    if(body.remove){ db.prepare("UPDATE panels SET custom_domain=NULL,domain_verified=0,domain_token='' WHERE id=?").run(panel.id); audit(panelActorEmail(me),'panel.domain_remove',panel.slug);
      return json(res,200,{ok:true}); }
    if(body.verify){ const r=await verifyPanelDomain(panel); return json(res,200,{...r,domain:domainInstructions(db.prepare('SELECT * FROM panels WHERE id=?').get(panel.id))}); }
    const domain=String(body.domain||'').trim().toLowerCase().replace(/^https?:\/\//,'').replace(/\/.*$/,'').replace(/\.$/,'');
    if(!/^(?=.{4,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/.test(domain)||domain.endsWith('.'+PANEL_BASE_DOMAIN)||domain===PANEL_BASE_DOMAIN)
      return json(res,400,{error:'Enter a valid custom domain you own'});
    const clash=db.prepare('SELECT id FROM panels WHERE custom_domain=? AND id!=?').get(domain,panel.id);
    if(clash) return json(res,400,{error:'That domain is already connected to another panel'});
    const token='pv-'+crypto.randomBytes(12).toString('hex');
    db.prepare('UPDATE panels SET custom_domain=?,domain_token=?,domain_verified=0 WHERE id=?').run(domain,token,panel.id);
    const fresh=db.prepare('SELECT * FROM panels WHERE id=?').get(panel.id);
    audit(panelActorEmail(me),'panel.domain_add',`${panel.slug} ${domain}`);
    return json(res,200,{ok:true,domain:domainInstructions(fresh)});
  }
  return json(res,404,{error:'Not found'});
}

async function adminApi(req, res, url, body) {
  const actor = requireUser(req, res);
  if (!actor) return;
  const p = url.pathname;
  const q = url.searchParams;
  const mini = isMiniAdmin(actor);
  // Admin-as-mini is view-only: staff login-as is blocked at entry,
  // and any legacy/forged impersonated mini session may inspect the
  // allowlist but never mutate (cancel/remove/sync/login-as/order).
  if (mini && actor.impersonated_by && req.method !== 'GET') {
    audit(actor.impersonated_by_email || actor.email, 'mini_admin.denied_impersonated_mutation', `${req.method} ${p}`);
    return json(res, 403, { ...viewOnlyError('mini admin changes', actor.impersonated_by_role), code: 'view_only' });
  }
  if (actor.role !== 'admin' && !mini) {
    audit(actor.email, 'admin.denied', `${req.method} ${p}`);
    return json(res, 403, { error: 'Admin access required' });
  }
  if (mini && !miniAdminAllowed(req, p)) {
    audit(actor.email, 'mini_admin.denied', `${req.method} ${p}`);
    return json(res, 403, { error: 'Mini admin access is limited to Services, Users (view-only) and Orders', code: 'mini_admin_forbidden' });
  }
  // Existing full-admin handlers below read `admin`; for allowlisted
  // mini routes the same variable is the employee, and each such
  // handler branches to its sanitized mini response/audit.
  const admin = actor;

  // Aggregate service-connection status for the employee: counts and
  // last refresh only — NO per-provider list, names or IDs.
  if (p === '/api/admin/mini/services-status' && req.method === 'GET') {
    const row = db.prepare(`SELECT COUNT(*) AS connections,
      SUM(CASE WHEN active = 1 AND api_key != '' THEN 1 ELSE 0 END) AS connected,
      MAX(last_sync_at) AS last_sync_at FROM providers`).get();
    return json(res, 200, {
      connected: !!(row && row.connected),
      services: db.prepare("SELECT COUNT(*) c FROM services WHERE removed = 0 AND trim(provider_service_id) <> ''").get().c,
      lastSyncAt: (row && row.last_sync_at) || undefined,
    });
  }

  if (p === '/api/admin/overview' && req.method === 'GET') {
    const counts = {};
    for (const s of ['Pending', 'In Progress', 'Completed', 'Partial', 'Cancelled', 'Refunded'])
      counts[s] = mini ? db.prepare('SELECT COUNT(*) c FROM orders WHERE status = ? AND panel_id IS NULL').get(s).c : db.prepare('SELECT COUNT(*) c FROM orders WHERE status = ?').get(s).c;
    return json(res, 200, {
      users: db.prepare('SELECT COUNT(*) c FROM users WHERE panel_id IS NULL').get().c,
      panels: db.prepare('SELECT COUNT(*) c FROM panels').get().c,
      onlineUsers: db.prepare(`SELECT COUNT(DISTINCT pr.user_id) c FROM presence pr
        JOIN sessions ps ON ps.token = pr.session_token AND ps.expires_at > datetime('now')
        JOIN users pu ON pu.id = pr.user_id
        WHERE pr.last_seen_at >= datetime('now', '-${PRESENCE_ONLINE_SECONDS} seconds')
          AND pu.banned = 0 AND NOT (pu.role IN ('mini_admin','tenant_mini_admin') AND pu.staff_disabled = 1)`).get().c,
      services: db.prepare("SELECT COUNT(*) c FROM services WHERE removed = 0 AND trim(provider_service_id) <> ''").get().c,
      orders: counts,
      openTickets: db.prepare("SELECT COUNT(*) c FROM tickets WHERE status = 'open' AND panel_id IS NULL").get().c,
      pendingDeposits: db.prepare("SELECT COUNT(*) c FROM deposits WHERE status = 'pending' AND panel_id IS NULL").get().c,
      providers: db.prepare('SELECT COUNT(*) c FROM providers').get().c,
    });
  }

  if (p === '/api/admin/panels') {
    if (mini) return json(res,403,{error:'Mini admin cannot see child panels'});
    if (req.method === 'GET') return json(res,200,{
      panels: db.prepare('SELECT * FROM panels ORDER BY id').all().map(x=>panelOwnerView(x,admin)),
      wholesaleMarkupPct: Number(getSetting('reseller_wholesale_markup_pct', '30')),
      nameservers: panelNs(), baseDomain: PANEL_BASE_DOMAIN });
    if (body.wholesaleMarkupPct !== undefined || body.action === 'bulk_wholesale') {
      const v=strictNum(body.wholesaleMarkupPct);
      if(!Number.isFinite(v)||v<0||v>1000) return json(res,400,{error:'Wholesale markup must be 0–1000%'});
      // Bulk apply (top section): one % for ALL resellers. This
      // overrides/clears every per-reseller wholesale override, so
      // it needs explicit confirmation — a plain global save keeps
      // individual overrides untouched.
      const bulk = body.applyToAllResellers === true || body.action === 'bulk_wholesale';
      if (bulk && body.confirmApplyToAll !== true)
        return json(res,400,{error:'Confirm bulk apply: this sets the wholesale % for ALL resellers and clears every per-reseller override',code:'confirmation_required'});
      setSetting('reseller_wholesale_markup_pct',String(v));
      if (!bulk) {
        audit(admin.email,'panels.wholesale_global',v+'%');
        return json(res,200,{ok:true,wholesaleMarkupPct:v});
      }
      const cleared = db.prepare('UPDATE panels SET wholesale_markup_pct=NULL WHERE wholesale_markup_pct IS NOT NULL').run();
      const panels = db.prepare('SELECT COUNT(*) c FROM panels').get().c;
      audit(admin.email,'panels.wholesale_bulk_apply',`${v}% to all ${panels} resellers, ${cleared.changes} override(s) cleared`);
      return json(res,200,{ok:true,wholesaleMarkupPct:v,appliedToAll:true,panels,overridesCleared:cleared.changes});
    }
    if (body.ns1 !== undefined || body.ns2 !== undefined) {
      const host=/^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
      if(body.ns1!==undefined){const v=String(body.ns1).trim().toLowerCase(); if(!host.test(v)) return json(res,400,{error:'NS1 must be a hostname'}); setSetting('panel_ns1',v);}
      if(body.ns2!==undefined){const v=String(body.ns2).trim().toLowerCase(); if(!host.test(v)) return json(res,400,{error:'NS2 must be a hostname'}); setSetting('panel_ns2',v);}
      audit(admin.email,'panels.nameservers',JSON.stringify(panelNs())); return json(res,200,{ok:true,nameservers:panelNs()});
    }
    if (body.action === 'funds' || body.action === 'impersonate') {
      const panel0=db.prepare('SELECT * FROM panels WHERE id=?').get(body.panelId);
      if(!panel0) return json(res,404,{error:'Panel not found'});
      if (body.action === 'impersonate') {
        const originStack=loginAsOriginStack(admin,{panelSlug:panel0.slug,returnHash:'#/admin?tab=panels'});
        dropPresentedSession(req); startSession(res, panel0.owner_user_id, admin.id, originStack, req);
        audit(admin.email,'panel.impersonate_admin',panel0.slug);
        const owner0 = accountById(panel0.owner_user_id);
        return json(res,200,{ok:true,panelSlug:panel0.slug,ownerOverride:true,viewOnly:false,
          user: owner0 ? safeUser({ ...owner0, impersonated_by: admin.id,
            impersonated_by_role: admin.role, impersonated_by_email: admin.email, origin_stack: originStack }) : null,
          viewTo:{path:'/',hash:`#/panel-admin?slug=${encodeURIComponent(panel0.slug)}`,panelSlug:panel0.slug},
          message:'Owner override — full panel admin control of this child panel. Use Return to admin to go back.'});
      }
      const amt=strictNum(body.amountKsh);
      if(!Number.isFinite(amt)||amt===0) return json(res,400,{error:'Enter an amount in KSh (negative removes funds)'});
      const microAmt=Math.round(await fx.toUsdMicro(Math.abs(amt),'KES'))*(amt<0?-1:1);
      const target = body.target==='owner'
        ? db.prepare('SELECT * FROM users WHERE id=?').get(panel0.owner_user_id)
        : db.prepare('SELECT * FROM users WHERE id=? AND panel_id=?').get(body.userId,panel0.id);
      if(!target) return json(res,404,{error:'Target user not found'});
      if(target.role==='mini_admin'||target.role==='tenant_mini_admin') return json(res,400,{error:'Mini admin accounts have no wallet — funds cannot be added or removed'});
      if(target.balance_micro+microAmt<0) return json(res,400,{error:'Balance cannot go below zero'});
      adjustBalance(target.id,microAmt,'admin_adjust',`owner panel ${panel0.slug}`);
      audit(admin.email,'panel.owner_funds',`${panel0.slug} ${target.email} ${amt} KSh`);
      const newBalanceMicro = target.balance_micro + microAmt;
      return json(res,200,{ok:true,balanceMicro:newBalanceMicro,balanceKsh:await fx.formatKsh(newBalanceMicro),
        panel:panelOwnerView(db.prepare('SELECT * FROM panels WHERE id=?').get(panel0.id),admin)});
    }
    const panel=db.prepare('SELECT * FROM panels WHERE id=?').get(body.panelId);
    if(!panel) return json(res,404,{error:'Panel not found'});
    if(body.suspended!==undefined){ db.prepare('UPDATE panels SET suspended=? WHERE id=?').run(body.suspended?1:0,panel.id);
      audit(admin.email,body.suspended?'panel.suspend':'panel.unsuspend',panel.slug); }
    if(body.panelWholesaleMarkupPct!==undefined){
      if(body.panelWholesaleMarkupPct===null||body.panelWholesaleMarkupPct==='') {
        db.prepare('UPDATE panels SET wholesale_markup_pct=NULL WHERE id=?').run(panel.id);
        audit(admin.email,'panel.wholesale_override_clear',panel.slug);
      } else {const v=strictNum(body.panelWholesaleMarkupPct); if(!Number.isFinite(v)||v<0||v>1000) return json(res,400,{error:'Wholesale markup must be 0–1000%'});
        db.prepare('UPDATE panels SET wholesale_markup_pct=? WHERE id=?').run(v,panel.id);
        audit(admin.email,'panel.wholesale_override',`${panel.slug} ${v}%`);} }
    const tenantMarkup = body.panelMarkupPct!==undefined ? body.panelMarkupPct : body.markupPct;
    if(tenantMarkup!==undefined){
      const v=strictNum(tenantMarkup); if(!Number.isFinite(v)||v<0||v>1000) return json(res,400,{error:'Tenant markup must be 0–1000%'});
      db.prepare('UPDATE panels SET markup_pct=? WHERE id=?').run(v,panel.id);
      audit(admin.email,'panel.tenant_markup',`${panel.slug} ${v}%`); }
    if(body.domainVerified!==undefined){ if(!panel.custom_domain) return json(res,400,{error:'Panel has no custom domain'});
      db.prepare('UPDATE panels SET domain_verified=? WHERE id=?').run(body.domainVerified?1:0,panel.id);
      audit(admin.email,'panel.domain_override',`${panel.slug} ${panel.custom_domain} ${!!body.domainVerified}`); }
    if(body.removeDomain){ db.prepare("UPDATE panels SET custom_domain=NULL,domain_verified=0,domain_token='' WHERE id=?").run(panel.id); }
    return json(res,200,{ok:true,panel:panelOwnerView(db.prepare('SELECT * FROM panels WHERE id=?').get(panel.id),admin)});
  }
  // Providers
  if (p === '/api/admin/providers' && req.method === 'GET') {
    const rows = db.prepare('SELECT * FROM providers ORDER BY id').all()
      .map((r) => ({ ...r, api_key: undefined, apiKeyMasked: maskKey(r.api_key), hasKey: !!r.api_key,
        addFundsUrl: providerAddFundsUrl(r.base_url),
        lastSyncSummary: r.last_sync_summary ? JSON.parse(r.last_sync_summary) : null,
        syncBackoff: syncBackoffState(r.id),
        marginWarningCount: marginWarnings(r.id).length }));
    return json(res, 200, { providers: rows, directory: smm.PROVIDER_DIRECTORY,
      syncIntervalSeconds: syncIntervalSeconds(), marginWarningCount: marginWarnings(null).length });
  }
  // Manual "Refresh now": sync one provider (body.id) or all connected.
  if (p === '/api/admin/providers/sync' && req.method === 'POST') {
    if (mini) {
      // Single Refresh/Import-all only: no per-provider selection, and
      // the response is aggregate totals — no names, IDs or raw errors.
      if (Object.keys(body).some((k) => body[k] !== null && body[k] !== undefined))
        return json(res, 403, { error: 'Mini admin can only refresh/import all services together', code: 'mini_admin_forbidden' });
      const results = await syncAllProviders('manual', admin.email);
      audit(admin.email, 'mini_admin.services.refresh_all', `${results.filter((r) => r.ok).length}/${results.length} connections`);
      if (results.length && !results.some((r) => r.ok))
        return json(res, 502, { error: 'Services could not be refreshed right now — please try again shortly or ask the admin to check the service connections.' });
      return json(res, 200, miniSyncAllResponse(results));
    }
    if (body.id) {
      const prov = db.prepare('SELECT * FROM providers WHERE id = ?').get(body.id);
      if (!prov) return json(res, 404, { error: 'Provider not found' });
      if (!prov.api_key) return json(res, 400, { error: 'Save an API key for this provider first' });
      try {
        const summary = await syncProvider(prov, 'manual', admin.email);
        return json(res, 200, { ok: true, summary });
      } catch (e) { return json(res, 400, { error: e.message }); }
    }
    const results = await syncAllProviders('manual', admin.email);
    return json(res, 200, { ok: true, results });
  }
  if (p === '/api/admin/providers/sync-interval' && req.method === 'POST') {
    // Seconds now (default 30); legacy {minutes} still accepted.
    const seconds = body.seconds != null ? strictNum(body.seconds)
      : body.minutes != null ? strictNum(body.minutes) * 60 : NaN;
    if (!Number.isFinite(seconds) || seconds < SYNC_INTERVAL_MIN_SECONDS || seconds > SYNC_INTERVAL_MAX_SECONDS)
      return json(res, 400, { error: 'Sync interval must be between 10 seconds and 24 hours (86400 seconds)' });
    setSetting('provider_sync_interval_seconds', String(Math.round(seconds)));
    audit(admin.email, 'provider.sync_interval', `${Math.round(seconds)} seconds`);
    return json(res, 200, { ok: true, syncIntervalSeconds: syncIntervalSeconds() });
  }
  const validProviderFields = (name, baseUrl, currency) => {
    if (!name || name.length > 80) return 'Provider name is required (max 80 characters)';
    let u; try { u = new URL(baseUrl); } catch (_) { return 'Provider API URL is not a valid URL'; }
    if (!['http:', 'https:'].includes(u.protocol) || !u.hostname.includes('.') && u.hostname !== 'localhost')
      return 'Provider API URL must be a valid http(s) URL';
    if (!fx.knownCurrency(currency)) return `Unknown provider currency: ${currency} — use the currency the provider account prices in (e.g. USD, KES)`;
    return null;
  };
  if (p === '/api/admin/providers' && req.method === 'POST') {
    if (!isStr(body.name) || !isStr(body.baseUrl) || (body.apiKey !== undefined && !isStr(body.apiKey))
        || (body.currency !== undefined && !isStr(body.currency)))
      return json(res, 400, { error: 'Provider name, API URL, API key and currency must be text' });
    const name = body.name.trim();
    const baseUrl = smm.normaliseUrl(body.baseUrl);
    const currency = (body.currency || 'USD').toUpperCase().trim();
    const bad = validProviderFields(name, baseUrl, currency);
    if (bad) return json(res, 400, { error: bad });
    const ins = db.prepare('INSERT INTO providers (name, base_url, api_key, currency) VALUES (?, ?, ?, ?)')
      .run(name, baseUrl, (body.apiKey || '').trim(), currency);
    audit(admin.email, 'provider.add', name);
    return json(res, 200, { ok: true, id: ins.lastInsertRowid });
  }
  if (p === '/api/admin/providers/update' && req.method === 'POST') {
    const prov = db.prepare('SELECT * FROM providers WHERE id = ?').get(body.id);
    if (!prov) return json(res, 404, { error: 'Provider not found' });
    if ((body.name !== undefined && !isStr(body.name)) || (body.baseUrl !== undefined && !isStr(body.baseUrl))
        || (body.apiKey !== undefined && !isStr(body.apiKey)) || (body.currency !== undefined && !isStr(body.currency)))
      return json(res, 400, { error: 'Provider name, API URL, API key and currency must be text' });
    const name = (body.name ?? prov.name).trim();
    const baseUrl = smm.normaliseUrl(body.baseUrl ?? prov.base_url);
    const currency = (body.currency ?? prov.currency).toUpperCase().trim();
    const bad = validProviderFields(name, baseUrl, currency);
    if (bad) return json(res, 400, { error: bad });
    if (body.active !== undefined && !isBool(body.active)) return json(res, 400, { error: 'active must be true or false' });
    if (body.lowBalanceUsd !== undefined
      && (!Number.isFinite(strictNum(body.lowBalanceUsd)) || strictNum(body.lowBalanceUsd) < 0 || strictNum(body.lowBalanceUsd) > 1e9))
      return json(res, 400, { error: 'Low-balance threshold must be between 0 and 1,000,000,000 USD' });
    db.prepare('UPDATE providers SET name = ?, base_url = ?, currency = ?, active = ?, low_balance_threshold_micro = ? WHERE id = ?')
      .run(name, baseUrl, currency,
           body.active === undefined ? prov.active : (body.active === true ? 1 : 0),
           body.lowBalanceUsd !== undefined ? micro(strictNum(body.lowBalanceUsd)) : prov.low_balance_threshold_micro, prov.id);
    if (body.apiKey) db.prepare('UPDATE providers SET api_key = ? WHERE id = ?').run(body.apiKey.trim(), prov.id);
    return json(res, 200, { ok: true });
  }
  if (p === '/api/admin/providers/delete' && req.method === 'POST') {
    const prov = db.prepare('SELECT * FROM providers WHERE id = ?').get(body.id);
    if (!prov) return json(res, 404, { error: 'Provider not found' });
    const svcCount = db.prepare("SELECT COUNT(*) c FROM services WHERE provider_id = ? AND trim(provider_service_id) <> ''").get(prov.id).c;
    const orderCount = db.prepare('SELECT COUNT(*) c FROM orders WHERE provider_id = ?').get(prov.id).c;
    if (svcCount || orderCount)
      return json(res, 400, { error: `Cannot delete ${prov.name}: it has ${svcCount} imported service(s) and ${orderCount} order(s) in history. Deactivate it instead.` });
    db.prepare('DELETE FROM providers WHERE id = ?').run(prov.id);
    audit(admin.email, 'provider.delete', prov.name);
    return json(res, 200, { ok: true });
  }
  if (p === '/api/admin/providers/test' && req.method === 'POST') {
    const prov = db.prepare('SELECT * FROM providers WHERE id = ?').get(body.id);
    if (!prov) return json(res, 404, { error: 'Provider not found' });
    if ((body.apiKey !== undefined && !isStr(body.apiKey)) || (body.baseUrl !== undefined && !isStr(body.baseUrl))
        || (body.currency !== undefined && !isStr(body.currency)))
      return json(res, 400, { error: 'Provider API URL, API key and currency must be text' });
    if (body.apiKey) { prov.api_key = body.apiKey.trim(); db.prepare('UPDATE providers SET api_key = ? WHERE id = ?').run(prov.api_key, prov.id); }
    if (body.baseUrl || body.currency) {
      const baseUrl = smm.normaliseUrl(body.baseUrl ?? prov.base_url);
      const currency = (body.currency ?? prov.currency).toUpperCase().trim();
      const bad = validProviderFields(prov.name, baseUrl, currency);
      if (bad) return json(res, 400, { error: bad });
      prov.base_url = baseUrl; prov.currency = currency;
      db.prepare('UPDATE providers SET base_url = ?, currency = ? WHERE id = ?').run(baseUrl, currency, prov.id);
    }
    try {
      const bal = await smm.providerBalance(prov);
      db.prepare('UPDATE providers SET last_balance_micro = ?, last_balance_at = datetime(\'now\') WHERE id = ?').run(bal.balanceUsdMicro, prov.id);
      return json(res, 200, { ok: true, balance: bal.balance, currency: bal.currency, low: bal.balanceUsdMicro < prov.low_balance_threshold_micro });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/admin/providers/balances' && req.method === 'GET') {
    const rows = db.prepare('SELECT * FROM providers WHERE active = 1').all();
    const out = await Promise.all(rows.map(async (prov) => {
      if (!prov.api_key) return { id: prov.id, name: prov.name, error: 'No API key saved', addFundsUrl: providerAddFundsUrl(prov.base_url) };
      try {
        const bal = await smm.providerBalance(prov);
        db.prepare('UPDATE providers SET last_balance_micro = ?, last_balance_at = datetime(\'now\') WHERE id = ?').run(bal.balanceUsdMicro, prov.id);
        return { id: prov.id, name: prov.name, balance: bal.balance, currency: bal.currency, low: bal.balanceUsdMicro < prov.low_balance_threshold_micro, checkedAt: new Date().toISOString(), addFundsUrl: providerAddFundsUrl(prov.base_url) };
      } catch (e) { return { id: prov.id, name: prov.name, error: e.message, addFundsUrl: providerAddFundsUrl(prov.base_url) }; }
    }));
    return json(res, 200, { balances: out });
  }
  if (p === '/api/admin/providers/import' && req.method === 'POST') {
    if (mini) {
      if (Object.keys(body).some((k) => body[k] !== null && body[k] !== undefined))
        return json(res, 403, { error: 'Mini admin can only refresh/import all services together', code: 'mini_admin_forbidden' });
      const results = await syncAllProviders('manual', admin.email);
      audit(admin.email, 'mini_admin.services.import_all', `${results.filter((r) => r.ok).length}/${results.length} connections`);
      if (results.length && !results.some((r) => r.ok))
        return json(res, 502, { error: 'Services could not be imported right now — please try again shortly or ask the admin to check the service connections.' });
      return json(res, 200, miniSyncAllResponse(results));
    }
    const prov = db.prepare('SELECT * FROM providers WHERE id = ?').get(body.id);
    if (!prov) return json(res, 404, { error: 'Provider not found' });
    if ((body.apiKey !== undefined && !isStr(body.apiKey)) || (body.baseUrl !== undefined && !isStr(body.baseUrl))
        || (body.currency !== undefined && !isStr(body.currency)))
      return json(res, 400, { error: 'Provider API URL, API key and currency must be text' });
    if (body.apiKey) { prov.api_key = body.apiKey.trim(); db.prepare('UPDATE providers SET api_key = ? WHERE id = ?').run(prov.api_key, prov.id); }
    if (body.baseUrl || body.currency) {
      const baseUrl = smm.normaliseUrl(body.baseUrl ?? prov.base_url);
      const currency = (body.currency ?? prov.currency).toUpperCase().trim();
      const bad = validProviderFields(prov.name, baseUrl, currency);
      if (bad) return json(res, 400, { error: bad });
      db.prepare('UPDATE providers SET base_url = ?, currency = ? WHERE id = ?').run(baseUrl, currency, prov.id);
    }
    if (!prov.api_key) return json(res, 400, { error: 'Save an API key for this provider first' });
    try {
      const summary = await syncProvider(prov, 'manual', admin.email);
      audit(admin.email, 'provider.import', `${prov.name}: ${JSON.stringify(summary)}`);
      return json(res, 200, { ok: true, summary });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  // Services admin
  if (p === '/api/admin/services' && req.method === 'GET') {
    const search = (q.get('search') || '').trim();
    const rows = db.prepare(`
      SELECT s.*, pr.name AS provider_name, pr.active AS provider_active, pr.api_key AS provider_api_key, pr.base_url AS provider_base_url, c.name AS category_name, pl.name AS platform_name
      FROM services s JOIN providers pr ON pr.id = s.provider_id
      JOIN categories c ON c.id = s.category_id JOIN platforms pl ON pl.id = s.platform_id
      WHERE s.removed = 0 AND ${NOT_STARTER_SQL} AND (? = '' OR s.name LIKE ? ESCAPE '\\' OR CAST(s.id AS TEXT) = ? OR (? = 0 AND s.provider_service_id = ?))
      ORDER BY pl.sort, c.name, s.cost_usd_micro LIMIT 500`).all(search, `%${search.replace(/[\\%_]/g, '\\$&')}%`, search, mini ? 1 : 0, search);
    if (mini) return json(res, 200, { services: rows.map(miniServiceView) });
    const out = await Promise.all(rows.map(async (s) => {
      // Admin sell/profit are shown in KSh, so they use Kenya pricing
      // (KE per-country % if set, else the usual precedence chain).
      const sellMicro = sellingPriceMicro(s, 'KE');
      const round2 = (n) => Math.round(n * 100) / 100;
      return {
        id: s.id, providerServiceId: s.provider_service_id, name: s.name, platform: s.platform_name,
        category: s.category_name, provider: s.provider_name, active: !!s.active,
        cost: await fx.formatKsh(s.cost_usd_micro), sell: await fx.formatKsh(sellMicro),
        profit: await fx.formatKsh(sellMicro - s.cost_usd_micro),
        costKsh: round2(await fx.fromUsdMicro(s.cost_usd_micro, 'KES')),
        sellKsh: round2(await fx.fromUsdMicro(sellMicro, 'KES')),
        isManual: s.manual_price_micro != null,
        marginWarning: sellMicro <= s.cost_usd_micro
          ? (s.manual_price_micro != null ? 'Manual price at/below provider cost — selling at a loss' : 'Selling at/below provider cost')
          : undefined,
        markupPct: s.markup_pct, manualPriceMicro: s.manual_price_micro, min: s.min_qty, max: s.max_qty,
        dispatchable: !!s.active && providerDispatchable({ active: s.provider_active, api_key: s.provider_api_key, base_url: s.provider_base_url }, s),
        status: (!!s.active && providerDispatchable({ active: s.provider_active, api_key: s.provider_api_key, base_url: s.provider_base_url }, s)) ? 'live' : 'unavailable',
        statusLabel: (!!s.active && providerDispatchable({ active: s.provider_active, api_key: s.provider_api_key, base_url: s.provider_base_url }, s)) ? 'Live' : 'Unavailable',
        hiddenReason: (!!s.active && providerDispatchable({ active: s.provider_active, api_key: s.provider_api_key, base_url: s.provider_base_url }, s)) ? undefined
          : (!String(s.provider_service_id || '').trim() ? 'No provider service ID — hidden from customers'
            : !s.provider_active ? 'Provider inactive — hidden from customers'
            : !String(s.provider_api_key || '').trim() ? 'Provider has no API key — hidden from customers'
            : 'Provider API URL unusable — hidden from customers'),
      };
    }));
    const rates = await fx.getRates();
    return json(res, 200, { services: out, kesRate: rates.KES || fx.FALLBACK_RATES.KES });
  }
  if (p === '/api/admin/services/price' && req.method === 'POST') {
    // Starter/placeholder rows are not listed anywhere and cannot be priced.
    // Manual selling-price override, entered in KSh (the admin display
    // currency) and stored as USD micro at the live FX rate. A manual
    // price is a hard override: sellingPriceMicro() returns it before any
    // markup, the import upsert never touches manual_price_micro, and
    // markup changes (global/category/service) do not move it. It stays
    // until an admin clears it here.
    const s = db.prepare('SELECT * FROM services WHERE id = ?').get(body.id);
    if (!s || !String(s.provider_service_id || '').trim()) return json(res, 404, { error: 'Service not found' });
    if (body.clear !== undefined && !isBool(body.clear)) return json(res, 400, { error: 'clear must be true or false' });
    if (body.clear === true || body.priceKsh === null) {
      db.prepare('UPDATE services SET manual_price_micro = NULL WHERE id = ?').run(s.id);
      audit(admin.email, 'service.price.clear', `#${s.id} ${s.name} — back to markup pricing`);
      const fresh = db.prepare('SELECT * FROM services WHERE id = ?').get(s.id);
      return json(res, 200, { ok: true, isManual: false, sell: await fx.formatKsh(sellingPriceMicro(fresh, 'KE')) });
    }
    const priceKsh = strictNum(body.priceKsh);
    if (!Number.isFinite(priceKsh) || priceKsh <= 0 || priceKsh > 1e12) return json(res, 400, { error: 'Enter a selling price in KSh greater than zero' });
    const microPrice = await fx.toUsdMicro(priceKsh, 'KES');
    if (!Number.isSafeInteger(microPrice) || microPrice <= 0) return json(res, 400, { error: 'That price is too small to store' });
    db.prepare('UPDATE services SET manual_price_micro = ? WHERE id = ?').run(microPrice, s.id);
    audit(admin.email, 'service.price.manual', `#${s.id} ${s.name} -> KSh ${priceKsh} per 1,000`);
    return json(res, 200, { ok: true, isManual: true, sell: await fx.formatKsh(microPrice), profit: await fx.formatKsh(microPrice - s.cost_usd_micro) });
  }
  if (p === '/api/admin/services/update' && req.method === 'POST') {
    const s = db.prepare('SELECT * FROM services WHERE id = ?').get(body.id);
    if (!s || !String(s.provider_service_id || '').trim()) return json(res, 404, { error: 'Service not found' });
    if (mini) {
      if (Object.keys(body).some((k) => !['id', 'active'].includes(k) && body[k] !== null) || !isBool(body.active))
        return json(res, 403, { error: 'Mini admin can only switch a service on/off here — prices and markup are admin-only', code: 'mini_admin_forbidden' });
      db.prepare('UPDATE services SET active = ? WHERE id = ?').run(body.active ? 1 : 0, s.id);
      audit(admin.email, body.active ? 'mini_admin.service.activate' : 'mini_admin.service.deactivate', `#${s.id} ${s.name}`);
      return json(res, 200, { ok: true });
    }
    if (body.active !== undefined && !isBool(body.active)) return json(res, 400, { error: 'active must be true or false' });
    // Validate before storing: a negative manual price or markup would
    // make sellingPriceMicro() negative, and orders would then CREDIT
    // the buyer's wallet instead of charging it.
    if (body.markupPct !== undefined && body.markupPct !== '' && body.markupPct !== null) {
      const mp = strictNum(body.markupPct);
      if (!Number.isFinite(mp) || mp < 0 || mp > 1000) return json(res, 400, { error: 'Markup % must be between 0 and 1000' });
    }
    if (body.manualPriceUsd !== undefined && body.manualPriceUsd !== '' && body.manualPriceUsd !== null) {
      const mp = strictNum(body.manualPriceUsd);
      if (!Number.isFinite(mp) || mp <= 0 || !Number.isSafeInteger(micro(mp))) return json(res, 400, { error: 'Manual price must be an amount greater than zero' });
    }
    db.prepare('UPDATE services SET active = ?, markup_pct = ?, manual_price_micro = ? WHERE id = ?')
      .run(body.active === undefined ? s.active : (body.active === true ? 1 : 0),
           body.markupPct === '' || body.markupPct === undefined ? s.markup_pct : (body.markupPct === null ? null : strictNum(body.markupPct)),
           body.manualPriceUsd === '' || body.manualPriceUsd === undefined ? s.manual_price_micro : (body.manualPriceUsd === null ? null : micro(strictNum(body.manualPriceUsd))),
           s.id);
    return json(res, 200, { ok: true });
  }
  if (p === '/api/admin/services/remove' && req.method === 'POST') {
    const s = db.prepare('SELECT * FROM services WHERE id = ?').get(body.id);
    if (!s) return json(res, 404, { error: 'Service not found' });
    db.prepare('UPDATE services SET removed = 1, active = 0 WHERE id = ?').run(s.id);
    audit(admin.email, mini ? 'mini_admin.service.remove' : 'service.remove', `#${s.id} ${s.name}`);
    return json(res, 200, { ok: true });
  }
  if (p === '/api/admin/prices' && req.method === 'GET') {
    const cats = db.prepare(`SELECT c.id, c.name, c.markup_pct, pl.name AS platform FROM categories c JOIN platforms pl ON pl.id = c.platform_id ORDER BY pl.sort, c.name`).all();
    const globalMarkupPct = Number(getSetting('global_markup_pct', '50'));
    const saved = new Map(db.prepare('SELECT country, markup_pct FROM country_markups WHERE panel_id=0').all()
      .map((r) => [r.country, Number(r.markup_pct)]));
    // Every country, with its own % (null = unset) and the effective %
    // a customer there actually gets, labelled own vs inherited.
    const countries = fx.COUNTRIES.map((c) => {
      const own = saved.has(c.code) ? saved.get(c.code) : null;
      return {
        code: c.code, name: c.name, currency: c.currency,
        markupPct: own,
        effectivePct: own != null ? own : globalMarkupPct,
        source: own != null ? 'country' : 'global',
      };
    });
    const warnings = marginWarnings(null);
    return json(res, 200, { globalMarkupPct, referralPercent: referralPercent(), categories: cats, countries,
      marginWarnings: warnings.slice(0, 50), marginWarningCount: warnings.length,
      syncIntervalSeconds: syncIntervalSeconds() });
  }
  if (p === '/api/admin/prices' && req.method === 'POST') {
    // A negative markup makes selling prices negative (orders would
    // credit buyers); reject anything outside 0–1000%.
    const validMarkup = (v) => { const n = strictNum(v); return Number.isFinite(n) && n >= 0 && n <= 1000; };
    // Validate ALL fields first: a combined save must never half-apply.
    if (body.globalMarkupPct !== undefined && !validMarkup(body.globalMarkupPct))
      return json(res, 400, { error: 'Markup % must be between 0 and 1000' });
    if (body.referralPercent !== undefined
        && !(Number.isFinite(strictNum(body.referralPercent)) && strictNum(body.referralPercent) >= 0 && strictNum(body.referralPercent) <= 50))
      return json(res, 400, { error: 'Referral % must be between 0 and 50' });
    if (body.categoryId && body.markupPct !== undefined && body.markupPct !== '' && body.markupPct !== null && !validMarkup(body.markupPct))
      return json(res, 400, { error: 'Markup % must be between 0 and 1000' });
    if (body.countryCode !== undefined && !isStr(body.countryCode)) return json(res, 400, { error: 'Unknown country' });
    if (body.countryCode !== undefined) {
      const code0 = body.countryCode.trim().toUpperCase();
      if (!fx.COUNTRIES.some((c) => c.code === code0)) return json(res, 400, { error: 'Unknown country' });
      if (body.markupPct !== '' && body.markupPct !== null && body.markupPct !== undefined && !validMarkup(body.markupPct))
        return json(res, 400, { error: 'Markup % must be between 0 and 1000' });
    }
    if (body.globalMarkupPct !== undefined) {
      setSetting('global_markup_pct', String(strictNum(body.globalMarkupPct)));
      audit(admin.email, 'prices.global', `${strictNum(body.globalMarkupPct)}%`);
    }
    if (body.referralPercent !== undefined) {
      setSetting('referral_percent', String(strictNum(body.referralPercent)));
      audit(admin.email, 'prices.referral', `${strictNum(body.referralPercent)}%`);
    }
    if (body.categoryId && body.markupPct !== undefined) {
      if (body.markupPct !== '' && body.markupPct !== null && !validMarkup(body.markupPct))
        return json(res, 400, { error: 'Markup % must be between 0 and 1000' });
      const catValue = body.markupPct === '' || body.markupPct === null ? null : strictNum(body.markupPct);
      const catRow = db.prepare(`SELECT c.*, pl.name AS platform_name FROM categories c
        JOIN platforms pl ON pl.id = c.platform_id WHERE c.id = ?`).get(body.categoryId);
      if (catRow) {
        // Setting/clearing under any variant label applies to the whole
        // merged category, so duplicate rows can never disagree.
        const canonical = smm.cleanCategory(catRow.name, catRow.platform_name);
        for (const row of db.prepare('SELECT id, name FROM categories WHERE platform_id = ?').all(catRow.platform_id)) {
          if (smm.cleanCategory(row.name, catRow.platform_name) === canonical)
            db.prepare('UPDATE categories SET markup_pct = ? WHERE id = ?').run(catValue, row.id);
        }
      }
    }
    if (body.countryCode !== undefined) {
      // Per-country profit %: set (KE 20, GH 30, ZA 50 style) or clear
      // (''/null deletes the row, back to inheriting the global %).
      const code = body.countryCode.trim().toUpperCase();
      const country = fx.COUNTRIES.find((c) => c.code === code);
      if (!country) return json(res, 400, { error: 'Unknown country' });
      if (body.markupPct === '' || body.markupPct === null || body.markupPct === undefined) {
        db.prepare('DELETE FROM country_markups WHERE panel_id=0 AND country = ?').run(code);
        audit(admin.email, 'prices.country.clear', `${country.name} (${code}) — back to global %`);
      } else {
        if (!validMarkup(body.markupPct)) return json(res, 400, { error: 'Markup % must be between 0 and 1000' });
        db.prepare(`INSERT INTO country_markups (panel_id, country, markup_pct) VALUES (0, ?, ?)
          ON CONFLICT(panel_id, country) DO UPDATE SET markup_pct = excluded.markup_pct`)
          .run(code, strictNum(body.markupPct));
        audit(admin.email, 'prices.country', `${country.name} (${code}) -> ${strictNum(body.markupPct)}%`);
      }
      const own = countryMarkupPct(code);
      const globalMarkupPct = Number(getSetting('global_markup_pct', '50'));
      return json(res, 200, { ok: true, country: {
        code, name: country.name, currency: country.currency, markupPct: own,
        effectivePct: own != null ? own : globalMarkupPct,
        source: own != null ? 'country' : 'global',
      } });
    }
    return json(res, 200, { ok: true });
  }
  // Orders admin — server-side pagination + combinable filters so the
  // list stays usable at 1,000+ orders. Filters: status, search, Nairobi
  // date range (from/to), customer (text/id, guests as a group), provider.
  // Per-status tab counts reflect every OTHER active filter (not status),
  // so the tabs always agree with the filtered list.
  if (p === '/api/admin/orders' && req.method === 'GET') {
    // Employees never filter by provider (provider split is admin-only
    // detail beyond their remit); other filters work as normal.
    if (mini) q.delete('providerId');
    const qErr = ordersQueryError(q);
    if (qErr) return json(res, 400, { error: qErr });
    // Refresh open orders first (throttled per order inside
    // syncOrder), so Admin never shows a stale "In Progress" for an
    // order the provider already completed — the customer list has
    // always done this; Admin relied on the manual Sync button.
    const openRows = db.prepare(`SELECT * FROM orders
      WHERE status IN ('Pending','In Progress','Partial') AND provider_order_id != ''
      ${mini ? 'AND panel_id IS NULL' : ''}
      ORDER BY id ASC LIMIT 200`).all();
    if (openRows.length) await syncOrdersBounded(openRows);
    const FROM = `FROM orders o
      LEFT JOIN users u ON u.id = o.user_id LEFT JOIN providers pr ON pr.id = o.provider_id`;
    const base = ordersWhere(q, { includeStatus: false, mini });
    const counts = {};
    for (const s of ORDER_STATUSES)
      counts[s] = db.prepare(`SELECT COUNT(*) c ${FROM}${base.where}${base.where ? ' AND' : ' WHERE'} o.status = ?`).get(...base.args, s).c;
    counts.All = db.prepare(`SELECT COUNT(*) c ${FROM}${base.where}`).get(...base.args).c;
    const full = ordersWhere(q, { includeStatus: true, mini });
    const total = db.prepare(`SELECT COUNT(*) c ${FROM}${full.where}`).get(...full.args).c;
    let { page, pageSize } = parsePage(q);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    if (page > totalPages) page = totalPages;
    const rows = db.prepare(`SELECT o.*, u.email AS user_email, u.name AS user_name, pr.name AS provider_name ${FROM}${full.where}
      ORDER BY o.id DESC LIMIT ? OFFSET ?`).all(...full.args, pageSize, (page - 1) * pageSize);
    return json(res, 200, {
      orders: mini ? rows.map(miniOrderView)
        : await Promise.all(rows.map((o) => orderView(o, admin))),
      counts, total, page, pageSize, totalPages,
    });
  }
  // CSV export of the FULL filtered order set (same filters as the list,
  // not just the visible page).
  if (p === '/api/admin/orders/export' && req.method === 'GET') {
    const qErr = ordersQueryError(q);
    if (qErr) return json(res, 400, { error: qErr });
    const full = ordersWhere(q, { includeStatus: true });
    const rows = db.prepare(`SELECT o.*, u.email AS user_email, u.name AS user_name, pr.name AS provider_name, s.name AS service_name
      FROM orders o
      LEFT JOIN users u ON u.id = o.user_id LEFT JOIN providers pr ON pr.id = o.provider_id
      LEFT JOIN services s ON s.id = o.service_id${full.where}
      ORDER BY o.id DESC`).all(...full.args);
    const cell = (v) => { let t = String(v == null ? '' : v); if (/^[\s]*[=+\-@|%]/.test(t) || /^[\t\r]/.test(t)) t = `'${t}`; return `"${t.replace(/"/g, '""')}"`; };
    const lines = [['Order ID', 'Code', 'Date (Africa/Nairobi)', 'Panel', 'Customer', 'Payment Email', 'Service', 'Link', 'Quantity', 'Initial Count', 'Initial Count Source', 'Provider Initial Count', 'Delivered', 'Remains', 'Current Count (est.)', 'Final Count', 'Charge (USD)', 'Charge (KSh)', 'Refunded (USD)', 'Net Charge (USD)', 'Wholesale Net Charged (USD)', 'Payment State', 'Status', 'Provider'].join(',')];
    for (const o of rows) {
      const ksh = await fx.fromUsdMicro(o.paid_micro != null ? o.paid_micro : o.charge_micro, 'KES');
      lines.push([
        o.id, o.code, new Date(Date.parse(o.created_at.replace(' ', 'T') + 'Z') + 3 * 3600e3).toISOString().replace('T', ' ').slice(0, 19), o.panel_id ? ((db.prepare('SELECT name FROM panels WHERE id=?').get(o.panel_id)||{}).name || o.panel_id) : 'PoloViral', o.user_email || o.guest_email || 'Guest', o.payment_email || '', o.service_name || '',
        o.link, o.quantity,
        ...(() => { const c = orderCounts(o); return [c.initialCount ?? '', c.initialCountSource ?? '', o.provider_start_count ?? '', c.deliveredCount ?? '', o.remains ?? '', c.currentCount ?? '', c.finalCount ?? '']; })(),
        ((o.paid_micro != null ? o.paid_micro : o.charge_micro) / 1e6).toFixed(6), ksh.toFixed(2),
        ((o.refunded_micro || 0) / 1e6).toFixed(6),
        (((o.paid_micro != null ? o.paid_micro : o.charge_micro) - (o.refunded_micro || 0)) / 1e6).toFixed(6),
        o.panel_id ? ((o.wholesale_charged ? Math.max(0, (o.wholesale_micro || 0) - (o.wholesale_refunded_micro || 0)) : 0) / 1e6).toFixed(6) : '',
        o.payment_state || 'paid', o.status, o.provider_name || '',
      ].map(cell).join(','));
    }
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="poloviral-orders.csv"',
      ...securityHeaders(req),
    });
    return res.end(lines.join('\r\n') + '\r\n');
  }
  if (p === '/api/admin/orders/sync' && req.method === 'POST') {
    // Refresh ALL open order statuses together (mini + full admin).
    const rows = db.prepare("SELECT * FROM orders WHERE status IN ('Pending','In Progress','Partial') AND provider_order_id != '' ORDER BY id DESC LIMIT 100").all();
    await syncOrdersBounded(rows, { force: true, budgetMs: 60000 });
    const recovered = await recoverStrandedOrders(0); // pressed sync: dispatch paid-but-undispatched now
    if (mini) audit(admin.email, 'mini_admin.orders.refresh_all', `${rows.length} open orders`);
    return json(res, 200, { ok: true, synced: rows.length, recovered });
  }
  if (p === '/api/admin/orders/cancel' && req.method === 'POST') {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(body.orderId);
    if (!order) return json(res, 404, { error: 'Order not found' });
    // Mini admin may cancel incorrect/stuck orders: same
    // provider-cancel-first + undelivered-refund path as full admin,
    // who-cancelled recorded as mini admin, actor = employee email in
    // the audit. Response stays sanitized (no charge/refund amounts,
    // provider name or provider order ID) for the employee.
    if (mini && order.panel_id) return json(res,404,{error:'Order not found'});
    const r = await cancelOrder(order, mini ? 'mini admin' : 'admin', admin.email);
    if (!r.ok) return json(res, 400, mini
      ? { ok: false, error: scrubMiniText(r.error || 'This order could not be cancelled', [order.provider_order_id]) || 'This order could not be cancelled' }
      : r);
    return json(res, 200, mini
      ? { ok: true, order: miniOrderView(r.order), message: 'Order cancelled — the undelivered portion has been refunded to the customer.' }
      : { ok: true });
  }
  // Manual payment confirmed by support (e.g. guest paid via a manual
  // method): mark paid at the order charge and dispatch. Makes the
  // customer-facing "contact support to complete payment" path real.
  if (p === '/api/admin/orders/mark-paid' && req.method === 'POST') {
    let order = db.prepare('SELECT * FROM orders WHERE id = ?').get(body.orderId);
    if (!order) return json(res, 404, { error: 'Order not found' });
    if (order.payment_state === 'paid') return json(res, 400, { error: 'Order is already paid' });
    const claim = db.prepare(`UPDATE orders SET payment_state = 'paid', paid_at = datetime('now'),
        paid_micro = charge_micro, status = 'Pending', cancelled_by = '', cancel_reason = '', updated_at = datetime('now')
        WHERE id = ? AND payment_state IN ('awaiting_payment', 'unpaid')`).run(order.id);
    if (!claim.changes) return json(res, 400, { error: 'Order cannot be marked paid' });
    if (order.user_id) db.prepare('UPDATE users SET spent_micro = spent_micro + ? WHERE id = ?').run(order.charge_micro, order.user_id);
    audit(admin.email, 'order.mark_paid_manual', order.code);
    order = await dispatchOrder(db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id));
    return json(res, 200, { ok: true, order: await orderView(order, admin) });
  }
  if (p === '/api/admin/orders/lookup' && req.method === 'GET') {
    const code = (q.get('code') || '').trim();
    let order = mini
      ? db.prepare(`SELECT o.*, u.email AS user_email, u.name AS user_name FROM orders o
          LEFT JOIN users u ON u.id = o.user_id
          WHERE o.code = ? OR CAST(o.id AS TEXT) = ?`).get(code, code)
      : db.prepare(`SELECT o.*, u.email AS user_email, u.name AS user_name, pr.name AS provider_name FROM orders o
          LEFT JOIN users u ON u.id = o.user_id LEFT JOIN providers pr ON pr.id = o.provider_id
          WHERE o.code = ? OR CAST(o.id AS TEXT) = ? OR o.provider_order_id = ?`).get(code, code, code);
    if (!order || (mini && order.panel_id)) return json(res, 404, { error: 'No order with that ID' });
    order = await syncOrder(order, { force: true });
    order = db.prepare(`SELECT o.*, u.email AS user_email, u.name AS user_name, pr.name AS provider_name FROM orders o
      LEFT JOIN users u ON u.id = o.user_id LEFT JOIN providers pr ON pr.id = o.provider_id WHERE o.id = ?`).get(order.id);
    return json(res, 200, { order: mini ? miniOrderView(order) : await orderView(order, admin) });
  }
  // Order detail (admin clicks an order): fresh provider status, the
  // account that placed it (or guest + payment email), full link
  // destination, payment attempts and refills. Cancel goes through
  // /api/admin/orders/cancel (provider cancel first, refund rules,
  // who-cancelled) — canCancel/cancelDisabledReason say if/why not.
  if (p === '/api/admin/orders/detail' && req.method === 'GET') {
    const idRaw = (q.get('id') || '').trim();
    const code = (q.get('code') || '').trim();
    if (idRaw && !/^\d+$/.test(idRaw)) return json(res, 400, { error: 'Invalid order id' });
    if (!idRaw && !code) return json(res, 400, { error: 'Give an order id or code' });
    let order = db.prepare(`SELECT o.*, u.email AS user_email, u.name AS user_name, pr.name AS provider_name
      FROM orders o LEFT JOIN users u ON u.id = o.user_id LEFT JOIN providers pr ON pr.id = o.provider_id
      WHERE (? = '' OR o.id = ?) AND (? = '' OR o.code = ?)`)
      .get(idRaw, idRaw ? Number(idRaw) : 0, code, code);
    if (!order || (mini && order.panel_id)) return json(res, 404, { error: 'Order not found' });
    if (order.provider_order_id && ['Pending', 'In Progress', 'Partial'].includes(order.status)) {
      await syncOrder(order, { force: true }).catch(() => {});
      order = db.prepare(`SELECT o.*, u.email AS user_email, u.name AS user_name, pr.name AS provider_name
        FROM orders o LEFT JOIN users u ON u.id = o.user_id LEFT JOIN providers pr ON pr.id = o.provider_id
        WHERE o.id = ?`).get(order.id);
    }
    const account = order.user_id ? db.prepare('SELECT * FROM users WHERE id = ?').get(order.user_id) : null;
    if (mini) {
      return json(res, 200, {
        order: miniOrderView(order),
        account: account ? await miniUserView(account) : null,
        guest: !account, payments: [], refills: [],
      });
    }
    const payments = db.prepare('SELECT * FROM order_payments WHERE order_id = ? ORDER BY id DESC').all(order.id);
    const refills = db.prepare('SELECT * FROM refills WHERE order_id = ? ORDER BY id DESC').all(order.id);
    return json(res, 200, {
      order: await orderView(order, admin),
      account: account ? {
        ...safeUser(account), ...presenceFields(account), balance: await fx.formatKsh(account.balance_micro),
        spent: await fx.formatKsh(account.spent_micro), createdAt: account.created_at,
      } : null,
      guest: !account,
      payments: payments.map((op) => ({
        id: op.id, reference: op.reference, provider: op.provider,
        amount: minorDisplay(op.currency, op.minor_amount), status: op.status,
        paymentEmail: op.payment_email, createdAt: op.created_at,
      })),
      refills: refills.map((r) => ({ id: r.id, status: r.status, providerRefillId: r.provider_refill_id || undefined, createdAt: r.created_at })),
    });
  }
  // Users admin (full + mini): real presence on every row, with an
  // online/offline filter and counts computed in SQL over ALL
  // search matches (not just the 300 rows returned).
  if (p === '/api/admin/users' && req.method === 'GET') {
    const search = (q.get('search') || '').trim();
    const presence = (q.get('presence') || 'all').trim().toLowerCase();
    if (!['all', 'online', 'offline'].includes(presence))
      return json(res, 400, { error: 'presence must be all, online or offline' });
    const like = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
    const searchWhere = mini
      ? `(? = '' OR users.email LIKE ? ESCAPE '\\' OR users.name LIKE ? ESCAPE '\\' OR CAST(users.id AS TEXT) = ?)`
      : `(? = '' OR users.email LIKE ? ESCAPE '\\' OR CAST(users.id AS TEXT) = ?
          OR EXISTS (SELECT 1 FROM orders o WHERE o.user_id = users.id AND o.payment_email LIKE ? ESCAPE '\\')
          OR EXISTS (SELECT 1 FROM order_payments op JOIN orders o ON o.id = op.order_id WHERE o.user_id = users.id AND op.payment_email LIKE ? ESCAPE '\\')
          OR EXISTS (SELECT 1 FROM deposits d WHERE d.user_id = users.id AND d.payment_email LIKE ? ESCAPE '\\'))`;
    const searchArgs = mini ? [search, like, like, search] : [search, like, search, like, like, like];
    const onlineExpr = `EXISTS (SELECT 1 FROM presence pr
        JOIN sessions ps ON ps.token = pr.session_token AND ps.expires_at > datetime('now')
        WHERE pr.user_id = users.id
          AND pr.last_seen_at >= datetime('now', '-${PRESENCE_ONLINE_SECONDS} seconds'))
        AND users.banned = 0 AND NOT (users.role IN ('mini_admin','tenant_mini_admin') AND users.staff_disabled = 1)`;
    const countsRow = db.prepare(`SELECT COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN ${onlineExpr} THEN 1 ELSE 0 END), 0) AS online
      FROM users WHERE users.panel_id IS NULL AND ${searchWhere}`).get(...searchArgs);
    const counts = {
      all: countsRow.total, online: countsRow.online,
      offline: countsRow.total - countsRow.online,
    };
    const presenceWhere = presence === 'online' ? `AND (${onlineExpr})`
      : presence === 'offline' ? `AND NOT (${onlineExpr})` : '';
    const rows = db.prepare(`SELECT users.*, ${presenceSelect('users')}
      FROM users WHERE users.panel_id IS NULL AND ${searchWhere} ${presenceWhere}
      ORDER BY users.id DESC LIMIT 300`).all(...searchArgs);
    if (mini) return json(res, 200, { users: await Promise.all(rows.map(miniUserView)), counts, presence });
    // Admin-side display: customer wallet balances and totals spent are
    // shown in Kenyan Shillings via the single formatKsh/FX path. Stored
    // amounts stay in USD micro — this is display only.
    return json(res, 200, {
      users: await Promise.all(rows.map(async (u) => ({
        ...safeUser(u), ...presenceFields(u),
        isPanelOwner: u.role === 'customer' && !u.panel_id && isPanelOwnerUser(u.id),
        balance: await fx.formatKsh(u.balance_micro),
        spent: await fx.formatKsh(u.spent_micro), createdAt: u.created_at,
      }))),
      counts, presence,
    });
  }
  // Account activity (admin clicks a retrieved account / order
  // customer). ?userId= for a registered account, ?email= for guest
  // activity by payment email.
  if (p === '/api/admin/users/activity' && req.method === 'GET') {
    const userIdRaw = (q.get('userId') || '').trim();
    const email = (q.get('email') || '').trim().toLowerCase();
    if (userIdRaw) {
      if (!/^\d+$/.test(userIdRaw)) return json(res, 400, { error: 'Invalid user id' });
      const u = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(userIdRaw));
      if (!u) return json(res, 404, { error: 'User not found' });
      return json(res, 200, await accountActivity(admin, u));
    }
    if (email) {
      if (!EMAIL_RE.test(email)) return json(res, 400, { error: 'Enter a valid email' });
      return json(res, 200, await guestActivity(admin, email));
    }
    return json(res, 400, { error: 'Give a userId or an email' });
  }
  if (p === '/api/admin/users/adjust' && req.method === 'POST') {
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(body.userId);
    if (!target) return json(res, 404, { error: 'User not found' });
    if (target.role === 'mini_admin' || target.role === 'tenant_mini_admin') return json(res, 400, { error: 'Mini admin accounts have no wallet — funds cannot be added or removed' });
    // The admin funds field is in KSh (labelled as such in the UI): the
    // amount typed is converted to the USD base at the live FX rate, so
    // exactly what the admin enters is what lands. Negative removes
    // funds. amountUsd is still accepted for older clients.
    let amt = 0, kshNote = '';
    if (body.amountKsh !== undefined && body.amountKsh !== null && body.amountKsh !== '') {
      const ksh = strictNum(body.amountKsh);
      if (!Number.isFinite(ksh) || ksh === 0) return json(res, 400, { error: 'Enter an amount in KSh' });
      amt = await fx.toUsdMicro(ksh, 'KES');
      kshNote = ` (${ksh > 0 ? '+' : ''}${ksh} KSh)`;
    } else {
      if (body.amountUsd !== undefined && body.amountUsd !== null && body.amountUsd !== '' && !Number.isFinite(strictNum(body.amountUsd)))
        return json(res, 400, { error: 'Enter an amount' });
      amt = micro(strictNum(body.amountUsd) || 0);
    }
    if (!amt) return json(res, 400, { error: 'Enter an amount' });
    if (!Number.isSafeInteger(amt) || Math.abs(amt) > 9e15) return json(res, 400, { error: 'That amount is too large' });
    // A funds removal must never drive a wallet negative.
    if (target.balance_micro + amt < 0) return json(res, 400, { error: 'That would take the user\'s balance below zero — reduce the amount' });
    adjustBalance(target.id, amt, 'admin_adjust', `by ${admin.email}`);
    audit(admin.email, 'user.adjust', `${target.email} ${amt > 0 ? '+' : ''}${(amt / 1e6).toFixed(6)} USD${kshNote}`);
    return json(res, 200, { ok: true, balance: await fx.formatKsh(target.balance_micro + amt) });
  }
  if (p === '/api/admin/users/ban' && req.method === 'POST') {
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(body.userId);
    if (!target) return json(res, 404, { error: 'User not found' });
    if (!isBool(body.banned)) return json(res, 400, { error: 'banned must be true or false' });
    if (body.banned && target.id === admin.id)
      return json(res, 400, { error: 'You cannot ban your own admin account — that would lock you out of the panel' });
    if (body.banned && target.role === 'admin' &&
        db.prepare("SELECT COUNT(*) c FROM users WHERE role = 'admin' AND banned = 0").get().c <= 1)
      return json(res, 400, { error: 'Cannot ban the last active admin account' });
    db.prepare('UPDATE users SET banned = ? WHERE id = ?').run(body.banned ? 1 : 0, body.userId);
    if (body.banned) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(body.userId);
    audit(admin.email, body.banned ? 'user.ban' : 'user.unban', String(body.userId));
    return json(res, 200, { ok: true });
  }
  if (p === '/api/admin/users/reset-password-help' && req.method === 'POST') {
    // Mini password-reset help, scoped: regular main customers only —
    // never reseller/panel owner, tenant customer, admin or staff.
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(body.userId);
    if (!target || target.role !== 'customer' || target.panel_id || isPanelOwnerUser(target.id))
      return json(res, 403, { error: 'Password reset help is only for regular main-panel customers' });
    return json(res, 200, resetPasswordHelp(admin, target,
      mini ? 'mini_admin.password_reset_help' : 'user.password_reset_help', target.email));
  }
  if (p === '/api/admin/users/reset-password' && req.method === 'POST') {
    if (!db.prepare('SELECT id FROM users WHERE id = ?').get(body.userId)) return json(res, 404, { error: 'User not found' });
    if (!isStr(body.password)) return json(res, 400, { error: 'Password must be 6–128 characters' });
    const pw = body.password;
    if (pw.length < 6 || pw.length > 128) return json(res, 400, { error: 'Password must be 6–128 characters' });
    const { salt, hash } = hashPassword(pw);
    const target = db.prepare('SELECT role FROM users WHERE id = ?').get(body.userId);
    // An admin-set password for an employee is a TEMPORARY password:
    // they must replace it before the mini panel opens again.
    db.prepare('UPDATE users SET pass_hash = ?, salt = ?, must_change_password = ? WHERE id = ?')
      .run(hash, salt, target && (target.role === 'mini_admin' || target.role === 'tenant_mini_admin') ? 1 : 0, body.userId);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(body.userId);
    audit(admin.email, 'user.reset_password', String(body.userId));
    return json(res, 200, { ok: true });
  }
  if (p === '/api/admin/users/login-as' && req.method === 'POST') {
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(body.userId);
    if (!target) return json(res, 404, { error: 'User not found' });
    // Distinction: main admin may log in as everyone (regular
    // customers AND reseller/panel-owner accounts); a main mini
    // admin may log in as regular main customers only — never a
    // reseller, tenant customer, admin or mini admin account.
    const blocked = loginAsBlockReason(admin, target, null);
    if (blocked) {
      audit(admin.email, mini ? 'mini_admin.login_as_denied' : 'user.login_as_denied',
        `tried ${target.email} (${target.role}${isPanelOwnerUser(target.id) ? ', reseller/panel owner' : ''}): ${blocked}`);
      return json(res, 403, { error: blocked, code: 'login_as_forbidden' });
    }
    const targetPanel = target.panel_id
      ? db.prepare('SELECT slug FROM panels WHERE id = ?').get(target.panel_id) : null;
    const targetSlug = targetPanel ? targetPanel.slug : '';
    const originStack = loginAsOriginStack(admin, {
      panelSlug: targetSlug,
      returnHash: '#/admin?tab=users',
    });
    dropPresentedSession(req);
    startSession(res, target.id, admin.id, originStack, req);
    audit(admin.email, mini ? 'mini_admin.login_as' : 'user.login_as', target.email);
    return json(res, 200, { ok: true, viewOnly: false, canPlaceOrders: true, loginAsFullPower: !mini,
      user: safeUser({ ...target, panel_slug: targetSlug || null, impersonated_by: admin.id,
        impersonated_by_role: admin.role, impersonated_by_email: admin.email, origin_stack: originStack }),
      viewTo: targetSlug
        ? { path: `/panel/${targetSlug}/`, hash: '#/dashboard?tab=orders', panelSlug: targetSlug }
        : { path: '/', hash: '#/dashboard', panelSlug: '' },
      message: mini
        ? `Signed in as ${target.email} — only New order and Orders are available. You can place an order from their wallet balance only, if their balance covers the charge. Funds, referrals, panel/API, profile, support/chat and every other customer section are hidden and disabled. Use "Return to mini admin" when you are done.`
        : `Signed in as ${target.email} — full main-admin power, scoped to this account and its panel: wallet/mass orders, checkout, adding funds, cancel, checkout check/retry, tickets and API key/whitelist, all audit-logged as done by you. Password/country changes stay disabled in login-as. Use "Return to admin" when you are done.` });
  }
  // Per-user reseller API controls (independent of account ban)
  if (p === '/api/admin/users/api-status' && req.method === 'GET') {
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(q.get('userId'));
    if (!target) return json(res, 404, { error: 'User not found' });
    const row = apikeys.getKeyRow(target.id);
    return json(res, 200, {
      userId: target.id, email: target.email, banned: !!target.banned,
      hasKey: !!row,
      masked: apikeys.maskedOf(row),
      enabled: row ? !!row.enabled : false,
      ipWhitelist: row ? row.ip_whitelist : '',
      lastUsedAt: row ? row.last_used_at : null,
      regeneratedAt: row ? row.regenerated_at : null,
      apiOrders: db.prepare("SELECT COUNT(*) c FROM orders WHERE user_id = ? AND source = 'api'").get(target.id).c,
    });
  }
  if (p === '/api/admin/users/api-access' && req.method === 'POST') {
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(body.userId);
    if (!target) return json(res, 404, { error: 'User not found' });
    if (target.role === 'mini_admin') return json(res, 400, { error: 'Mini admin accounts cannot use the reseller API' });
    const row = apikeys.getKeyRow(target.id);
    if (!row) return json(res, 400, { error: 'This user has not generated an API key yet' });
    if (!isBool(body.enabled)) return json(res, 400, { error: 'enabled must be true or false' });
    db.prepare('UPDATE api_keys SET enabled = ? WHERE user_id = ?').run(body.enabled ? 1 : 0, target.id);
    audit(admin.email, body.enabled ? 'user.api_enable' : 'user.api_disable', target.email);
    return json(res, 200, { ok: true, enabled: !!body.enabled });
  }
  // ---- Mini admin (employee) management — FULL ADMIN ONLY ----------
  // The allowlist above already rejects mini sessions here; these
  // handlers additionally only ever run for role='admin'.
  const employeeView = (u) => employeeViewWithSignIn(req, null, u, admin.role === 'admin' && !admin.impersonated_by);
  if (p === '/api/admin/employees' && req.method === 'GET') {
    const rows = db.prepare("SELECT * FROM users WHERE role = 'mini_admin' ORDER BY id").all();
    return json(res, 200, { employees: rows.map(employeeView) });
  }
  if (p === '/api/admin/employees' && req.method === 'POST') {
    if (!isStr(body.email) || (body.name !== undefined && !isStr(body.name)))
      return json(res, 400, { error: 'Employee email and name must be text' });
    const email = body.email.trim().toLowerCase();
    if (email.length > 254 || !EMAIL_RE.test(email)) return json(res, 400, { error: 'Enter a valid employee email address' });
    if (db.prepare('SELECT id FROM users WHERE email = ?').get(email))
      return json(res, 400, { error: 'An account with this email already exists — promote it from the Users list instead' });
    const temp = tempPassword();
    const { salt, hash } = hashPassword(temp);
    const ins = db.prepare(`INSERT INTO users (email, name, pass_hash, salt, role, country, currency, must_change_password, staff_disabled)
                            VALUES (?, ?, ?, ?, 'mini_admin', ?, ?, 1, 0)`)
      .run(email, (body.name || '').slice(0, 120), hash, salt, admin.country || 'KE', admin.currency || 'KES');
    audit(admin.email, 'employee.create', email);
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(ins.lastInsertRowid);
    // tempPassword is returned ONCE, here only — never stored or shown again.
    return json(res, 200, { ok: true, employee: employeeView(u), tempPassword: temp,
      signIn: employeeSignInDetails(req, null, u, temp),
      message: 'Give the sign-in address, email and temporary password to the employee once. They must change the password at first sign-in.' });
  }
  if (p === '/api/admin/employees/promote' && req.method === 'POST') {
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(body.userId);
    if (!target) return json(res, 404, { error: 'User not found' });
    if (target.role === 'admin') return json(res, 400, { error: 'That account is already a full admin' });
    if (target.panel_id || target.role === 'tenant_mini_admin')
      return json(res, 400, { error: 'Only a main-panel customer can become a main mini admin — tenant accounts stay on their panel' });
    if (target.role === 'customer' && isPanelOwnerUser(target.id))
      return json(res, 400, { error: 'A reseller (panel owner) cannot become a main mini admin' });
    if (target.role !== 'customer' && target.role !== 'mini_admin')
      return json(res, 400, { error: 'Only a main-panel customer can become a main mini admin' });
    const temp = tempPassword();
    const { salt, hash } = hashPassword(temp);
    db.prepare(`UPDATE users SET role = 'mini_admin', pass_hash = ?, salt = ?,
                must_change_password = 1, staff_disabled = 0 WHERE id = ?`).run(hash, salt, target.id);
    // Employee logins carry no customer powers: kill sessions and any
    // reseller API key the account held as a customer.
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
    db.prepare('DELETE FROM api_keys WHERE user_id = ?').run(target.id);
    audit(admin.email, target.role === 'mini_admin' ? 'employee.temp_reset' : 'employee.promote', target.email);
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(target.id);
    return json(res, 200, { ok: true, employee: employeeView(u), tempPassword: temp,
      signIn: employeeSignInDetails(req, null, u, temp),
      message: 'Give the sign-in address, email and temporary password to the employee once. They must change the password at first sign-in.' });
  }
  if (p === '/api/admin/employees/test-login-as' && req.method === 'POST') {
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(body.userId);
    if (!target || target.role !== 'mini_admin' || target.panel_id)
      return json(res, 404, { error: 'Mini admin account not found' });
    if (target.staff_disabled || target.banned)
      return json(res, 403, { error: 'This employee account is disabled — enable it before testing' });
    const originStack = loginAsOriginStack(admin, { panelSlug: '', returnHash: '#/admin?tab=employees' });
    dropPresentedSession(req);
    startSession(res, target.id, admin.id, originStack, req);
    audit(admin.email, 'employee.test_login_as', `${target.email} view-only`);
    return json(res, 200, { ok: true, viewOnly: true, miniTestView: true, canPlaceOrders: false,
      message: `Testing ${target.email} as main mini admin — view-only. Services, Users and Orders are exactly what they see; changes, refresh, cancel, login-as and password reset are disabled in this test.${target.must_change_password ? ' They are still waiting for first sign-in / password change.' : ''}`,
      user: safeUser({ ...target, panel_slug: null, impersonated_by: admin.id,
        impersonated_by_role: admin.role, impersonated_by_email: admin.email, origin_stack: originStack }),
      viewTo: { path: '/', hash: '#/admin', panelSlug: '' } });
  }
  if (p === '/api/admin/employees/disable' && req.method === 'POST') {
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(body.userId);
    if (!target || target.role !== 'mini_admin') return json(res, 404, { error: 'Mini admin account not found' });
    if (!isBool(body.disabled)) return json(res, 400, { error: 'disabled must be true or false' });
    db.prepare('UPDATE users SET staff_disabled = ? WHERE id = ?').run(body.disabled ? 1 : 0, target.id);
    if (body.disabled) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
    audit(admin.email, body.disabled ? 'employee.disable' : 'employee.enable', target.email);
    return json(res, 200, { ok: true, employee: employeeView(db.prepare('SELECT * FROM users WHERE id = ?').get(target.id)) });
  }
  if (p === '/api/admin/employees/revoke' && req.method === 'POST') {
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(body.userId);
    if (!target || target.role !== 'mini_admin') return json(res, 404, { error: 'Mini admin account not found' });
    // Revoke = back to a plain customer account, sessions killed. The
    // password they chose stays theirs; employee access is gone.
    db.prepare("UPDATE users SET role = 'customer', staff_disabled = 0, must_change_password = 1 WHERE id = ?").run(target.id); db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
    audit(admin.email, 'employee.revoke', target.email);
    return json(res, 200, { ok: true });
  }
  // Deposits
  if (p === '/api/admin/deposits' && req.method === 'GET') {
    const search = (q.get('search') || '').trim();
    const like = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
    const rows = db.prepare(`SELECT d.*, u.email AS user_email FROM deposits d JOIN users u ON u.id = d.user_id
      WHERE d.panel_id IS NULL AND (? = '' OR d.payment_email LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\' OR d.reference = ?)
      ORDER BY d.id DESC LIMIT 200`).all(search, like, like, search);
    return json(res, 200, { deposits: await Promise.all(rows.map(async (d) => ({ ...d, amountUsd: await fx.formatPrice(d.amount_micro, 'USD'), amountKsh: await fx.formatKsh(d.amount_micro) }))) });
  }
  if (p === '/api/admin/deposits/decide' && req.method === 'POST') {
    const d = db.prepare('SELECT * FROM deposits WHERE id = ? AND status = \'pending\' AND panel_id IS NULL').get(body.id);
    if (!d) return json(res, 404, { error: 'Deposit not found or already decided' });
    if (!isBool(body.approve)) return json(res, 400, { error: 'approve must be true or false' });
    if (body.approve) {
      // Atomic claim first (creditDepositOnce): if a Paystack webhook
      // credited this deposit a moment ago, this is a no-op, not a
      // second credit.
      creditDepositOnce(d, 'admin approval');
    } else db.prepare("UPDATE deposits SET status = 'rejected' WHERE id = ? AND status = 'pending'").run(d.id);
    audit(admin.email, body.approve ? 'deposit.approve' : 'deposit.reject', `#${d.id}`);
    return json(res, 200, { ok: true });
  }
  // Retrieve-by-payment-email: enter the email a customer used while
  // paying and get everything tied to it — linked account(s), orders
  // (guest + account), payment attempts and deposits. Exact email
  // match (case-insensitive) so one customer's records never bleed
  // into another's; also matches account/guest email for old records.
  if (p === '/api/admin/lookup' && req.method === 'GET') {
    const email = (q.get('email') || q.get('search') || '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) return json(res, 400, { error: 'Enter the full email the customer used while paying' });
    if (mini) {
      audit(admin.email, 'mini_admin.lookup', email);
      return json(res, 200, await scopedPaymentEmailLookup(null, email, { mini: true }));
    }
    const orderRows = db.prepare(`SELECT o.*, u.email AS user_email, u.name AS user_name, pr.name AS provider_name FROM orders o
      LEFT JOIN users u ON u.id = o.user_id LEFT JOIN providers pr ON pr.id = o.provider_id
      WHERE lower(o.payment_email) = ? OR lower(o.guest_email) = ? OR lower(u.email) = ?
         OR EXISTS (SELECT 1 FROM order_payments op WHERE op.order_id = o.id AND lower(op.payment_email) = ?)
      ORDER BY o.id DESC LIMIT 200`).all(email, email, email, email);
    const payments = db.prepare(`SELECT op.*, o.code AS order_code FROM order_payments op
      JOIN orders o ON o.id = op.order_id WHERE lower(op.payment_email) = ? ORDER BY op.id DESC LIMIT 200`).all(email);
    const depositRows = db.prepare(`SELECT d.*, u.email AS user_email FROM deposits d JOIN users u ON u.id = d.user_id
      WHERE lower(d.payment_email) = ? OR lower(u.email) = ? ORDER BY d.id DESC LIMIT 200`).all(email, email);
    const accountIds = new Set();
    orderRows.forEach((o) => { if (o.user_id) accountIds.add(o.user_id); });
    depositRows.forEach((d) => accountIds.add(d.user_id));
    const byEmail = db.prepare('SELECT * FROM users WHERE lower(email) = ?').all(email);
    byEmail.forEach((u) => accountIds.add(u.id));
    const accounts = [...accountIds].map((id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id)).filter(Boolean);
    return json(res, 200, {
      email,
      accounts: await Promise.all(accounts.map(async (u) => ({
        ...safeUser(u), ...presenceFields(u), balance: await fx.formatKsh(u.balance_micro),
        spent: await fx.formatKsh(u.spent_micro), createdAt: u.created_at,
        matchedBy: u.email.toLowerCase() === email ? 'account email' : 'payment email',
      }))),
      orders: await Promise.all(orderRows.map((o) => orderView(o, admin))),
      payments: payments.map((op) => ({
        id: op.id, orderCode: op.order_code, reference: op.reference, provider: op.provider,
        amount: minorDisplay(op.currency, op.minor_amount), status: op.status,
        paymentEmail: op.payment_email, createdAt: op.created_at,
      })),
      deposits: await Promise.all(depositRows.map(async (d) => ({
        id: d.id, userEmail: d.user_email, paymentEmail: d.payment_email || '',
        amount: `${d.display_amount} ${d.currency}`, amountKsh: await fx.formatKsh(d.amount_micro),
        method: d.method, status: d.status, reference: d.reference || '', createdAt: d.created_at,
      }))),
    });
  }
  // Tickets admin
  if (p === '/api/admin/tickets' && req.method === 'GET') {
    const rows = db.prepare(`SELECT t.*, u.email AS user_email FROM tickets t JOIN users u ON u.id = t.user_id WHERE t.panel_id IS NULL ORDER BY t.id DESC LIMIT 200`).all();
    for (const t of rows) t.messages = db.prepare('SELECT * FROM ticket_messages WHERE ticket_id = ? ORDER BY id').all(t.id);
    return json(res, 200, { tickets: rows });
  }
  if (p === '/api/admin/tickets/reply' && req.method === 'POST') {
    const t = db.prepare('SELECT * FROM tickets WHERE id = ? AND panel_id IS NULL').get(body.ticketId);
    if (!t) return json(res, 404, { error: 'Ticket not found' });
    if (body.close !== undefined && !isBool(body.close)) return json(res, 400, { error: 'close must be true or false' });
    if (body.message !== undefined && !isStr(body.message)) return json(res, 400, { error: 'Message must be text' });
    if (!String(body.message || '').trim() && !body.close) return json(res, 400, { error: 'Write a message first' });
    db.prepare('INSERT INTO ticket_messages (ticket_id, author, body) VALUES (?, \'admin\', ?)').run(t.id, (isStr(body.message) ? body.message : '').slice(0, 4000));
    db.prepare('UPDATE tickets SET status = ? WHERE id = ?').run(body.close ? 'closed' : 'answered', t.id);
    return json(res, 200, { ok: true });
  }
  // Profit report — overall rows/totals plus a time-period breakdown.
  // ?from=YYYY-MM-DD&to=YYYY-MM-DD selects a period (both inclusive);
  // omitting both = all time. from == to views a single day.
  // Day boundaries are Africa/Nairobi: created_at is stored in UTC and
  // Nairobi is UTC+3 year-round, so an order's Nairobi date is
  // date(created_at, '+3 hours'). Aggregates come from the SAME orders
  // table with the SAME charge/cost/refunded definitions as the rows
  // below, so period totals always equal the sum of the per-day rows
  // exactly, and all-time equals the sum of the per-month rows.
  if (p === '/api/admin/profit' && req.method === 'GET') {
    const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
    const validDate = (s) => {
      if (!DATE_RE.test(s)) return false;
      const d = new Date(`${s}T00:00:00Z`);
      return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
    };
    const from = q.get('from') || null;
    const to = q.get('to') || null;
    if ((from && !validDate(from)) || (to && !validDate(to))) return json(res, 400, { error: 'Dates must be real calendar dates in YYYY-MM-DD form' });
    if (from && to && from > to) return json(res, 400, { error: 'The from date must be on or before the to date' });

    // Bucket by when the money landed (paid_at), Nairobi days.
    const NBO_DAY = `date(COALESCE(o.paid_at, o.created_at), '+3 hours')`;
    const NBO_MONTH = `strftime('%Y-%m', COALESCE(o.paid_at, o.created_at), '+3 hours')`;
    // Effective provider cost: refunded/undelivered portions are not a
    // cost we bear (provider refunds upstream), so prorate by the
    // un-refunded fraction — a cancelled fully-refunded order is
    // profit 0, not negative its full dispatch cost.
    const EFF_COST = `CAST(ROUND(COALESCE(o.dispatch_cost_micro, o.cost_micro) * CASE WHEN COALESCE(o.paid_micro, o.charge_micro) > 0 THEN MAX(0, COALESCE(o.paid_micro, o.charge_micro) - o.refunded_micro) * 1.0 / COALESCE(o.paid_micro, o.charge_micro) ELSE 1 END) AS INTEGER)`;
    // Profit counts PAID orders only: a pay-for-this-order checkout
    // counts once, at its paid amount, when payment is verified —
    // awaiting/unpaid orders are not revenue.
    const conds = ["o.payment_state = 'paid'"]; const args = [];
    if (from) { conds.push(`${NBO_DAY} >= ?`); args.push(from); }
    if (to) { conds.push(`${NBO_DAY} <= ?`); args.push(to); }
    const whereSql = ` WHERE ${conds.join(' AND ')}`;
    const AGG = `COUNT(*) AS n, COALESCE(SUM(CASE WHEN o.panel_id IS NULL THEN COALESCE(o.paid_micro, o.charge_micro) ELSE CASE WHEN o.wholesale_charged=1 THEN o.wholesale_micro-o.wholesale_refunded_micro ELSE 0 END END), 0) AS paid, COALESCE(SUM(${EFF_COST}), 0) AS cost, COALESCE(SUM(CASE WHEN o.panel_id IS NULL THEN o.refunded_micro ELSE 0 END), 0) AS refunded`;
    const periodTotals = db.prepare(`SELECT ${AGG} FROM orders o${whereSql}`).get(...args);
    const dayAgg = db.prepare(`SELECT ${NBO_DAY} AS day, ${AGG} FROM orders o${whereSql} GROUP BY day ORDER BY day`).all(...args);
    const monAgg = db.prepare(`SELECT ${NBO_MONTH} AS month, ${AGG} FROM orders o${whereSql} GROUP BY month ORDER BY month`).all(...args);

    // Zero-fill the daily rows across the effective range (the requested
    // range, or the span of the data for all time) so the table shows
    // every day and sums visibly to the period totals.
    const effFrom = from || (dayAgg.length ? dayAgg[0].day : null);
    const effTo = to || (dayAgg.length ? dayAgg[dayAgg.length - 1].day : null);
    const dayMap = new Map(dayAgg.map((r) => [r.day, r]));
    const blank = () => ({ n: 0, paid: 0, cost: 0, refunded: 0 });
    const dailyRaw = [];
    if (effFrom && effTo) {
      const spanDays = Math.round((Date.parse(`${effTo}T00:00:00Z`) - Date.parse(`${effFrom}T00:00:00Z`)) / 86400000) + 1;
      if (spanDays <= 1100) {
        for (let t = Date.parse(`${effFrom}T00:00:00Z`); t <= Date.parse(`${effTo}T00:00:00Z`); t += 86400000) {
          const day = new Date(t).toISOString().slice(0, 10);
          dailyRaw.push({ day, ...(dayMap.get(day) || blank()) });
        }
      } else {
        for (const r of dayAgg) dailyRaw.push({ day: r.day, n: r.n, paid: r.paid, cost: r.cost, refunded: r.refunded });
      }
    }
    // Per-month summary when the effective period covers more than one
    // calendar month (zero-filled across the covered months).
    let monthlyRaw = null;
    const monthSpan = effFrom && effTo
      ? (Number(effTo.slice(0, 4)) - Number(effFrom.slice(0, 4))) * 12 + (Number(effTo.slice(5, 7)) - Number(effFrom.slice(5, 7))) + 1 : 0;
    if (effFrom && effTo && effFrom.slice(0, 7) !== effTo.slice(0, 7) && monthSpan <= 37) {
      const monMap = new Map(monAgg.map((r) => [r.month, r]));
      monthlyRaw = [];
      let [y, m] = effFrom.slice(0, 7).split('-').map(Number);
      const [ey, em] = effTo.slice(0, 7).split('-').map(Number);
      while (y < ey || (y === ey && m <= em)) {
        const key = `${y}-${String(m).padStart(2, '0')}`;
        const r = monMap.get(key);
        monthlyRaw.push({ month: key, ...(r ? { n: r.n, paid: r.paid, cost: r.cost, refunded: r.refunded } : blank()) });
        m += 1; if (m > 12) { m = 1; y += 1; }
      }
    }
    const fmtAgg = async (a) => ({
      orders: a.n,
      paid: await fx.formatKsh(a.paid), cost: await fx.formatKsh(a.cost), refunds: await fx.formatKsh(a.refunded),
      profit: await fx.formatKsh(a.paid - a.cost - a.refunded),
      paidMicro: a.paid, costMicro: a.cost, refundsMicro: a.refunded, profitMicro: a.paid - a.cost - a.refunded,
    });
    const period = {
      from, to, timezone: 'Africa/Nairobi',
      totals: await fmtAgg(periodTotals),
      daily: await Promise.all(dailyRaw.map(async (r) => ({ date: r.day, ...(await fmtAgg(r)) }))),
      // Absurd ranges (year 0001..9999) skip zero-fill: only months with
      // data are listed, totals still reconcile (chaos round: 20MB reply).
      monthly: monthlyRaw ? await Promise.all(monthlyRaw.map(async (r) => ({ month: r.month, ...(await fmtAgg(r)) })))
        : (monthSpan > 37 ? await Promise.all(monAgg.map(async (r) => ({ month: r.month, ...(await fmtAgg(r)) }))) : null),
    };

    const rows = db.prepare(`SELECT o.code, CASE WHEN o.panel_id IS NULL THEN COALESCE(o.paid_micro, o.charge_micro) ELSE CASE WHEN o.wholesale_charged=1 THEN o.wholesale_micro-o.wholesale_refunded_micro ELSE 0 END END AS charge_micro, ${EFF_COST} AS cost_micro, CASE WHEN o.panel_id IS NULL THEN o.refunded_micro ELSE 0 END AS refunded_micro, o.status, o.created_at, o.panel_id,
                             pr.name AS provider_name, s.name AS service_name
                             FROM orders o JOIN providers pr ON pr.id = o.provider_id JOIN services s ON s.id = o.service_id${whereSql}
                             ORDER BY o.id DESC LIMIT 300`).all(...args);
    const out = await Promise.all(rows.map(async (r) => {
      return { code: r.code, service: r.service_name, provider: r.provider_name, status: r.status, createdAt: r.created_at,
               paid: await fx.formatKsh(r.charge_micro), cost: await fx.formatKsh(r.cost_micro),
               profit: await fx.formatKsh(r.charge_micro - r.cost_micro - r.refunded_micro) };
    }));
    // Totals are over ALL orders (the rows above are only the latest
    // 300), so they always reconcile with the all-time period totals.
    const allAgg = db.prepare(`SELECT COALESCE(SUM(CASE WHEN o.panel_id IS NULL THEN COALESCE(o.paid_micro, o.charge_micro) ELSE CASE WHEN o.wholesale_charged=1 THEN o.wholesale_micro-o.wholesale_refunded_micro ELSE 0 END END),0) AS paid, COALESCE(SUM(${EFF_COST}),0) AS cost,
                               COALESCE(SUM(CASE WHEN o.panel_id IS NULL THEN o.refunded_micro ELSE 0 END),0) AS refunded FROM orders o WHERE o.payment_state = 'paid'`).get();
    const paid = allAgg.paid, cost = allAgg.cost, refunded = allAgg.refunded;
    return json(res, 200, { rows: out, totals: {
      paid: await fx.formatKsh(paid), cost: await fx.formatKsh(cost),
      profit: await fx.formatKsh(paid - cost - refunded) }, period });
  }
  // Orders by day or month (Profit report search): every order PLACED
  // on one Africa/Nairobi day or in one month (?from&to, a short range),
  // newest first, 50 per page, with totals over every matching order.
  // Money totals use the same kept-sale definition as the profit
  // report above (paid, not cancelled/refunded).
  if (p === '/api/admin/profit-orders' && req.method === 'GET') {
    const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
    const validDate = (v) => {
      if (!DATE_RE.test(v || '')) return false;
      const d = new Date(`${v}T00:00:00Z`);
      return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
    };
    const from = q.get('from') || '';
    const to = q.get('to') || '';
    if (!validDate(from) || !validDate(to)) return json(res, 400, { error: 'Pick a valid day or month' });
    if (from > to) return json(res, 400, { error: 'The from date must be on or before the to date' });
    const spanDays = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
    if (spanDays > 62) return json(res, 400, { error: 'Pick a single day or a single month' });
    const pageReq = Math.max(1, Math.floor(Number(q.get('page')) || 1));
    const NBO_PLACED_DAY = `date(o.created_at, '+3 hours')`;
    const EFF_COST = `CAST(ROUND(COALESCE(o.dispatch_cost_micro, o.cost_micro) * CASE WHEN COALESCE(o.paid_micro, o.charge_micro) > 0 THEN MAX(0, COALESCE(o.paid_micro, o.charge_micro) - o.refunded_micro) * 1.0 / COALESCE(o.paid_micro, o.charge_micro) ELSE 1 END) AS INTEGER)`;
    // Same definition as the profit report: main orders sell at paid
    // amount, child orders at net charged wholesale; paid cancelled
    // orders count prorated (refunds/cost already netted), never vanish.
    const SELLING = `CASE WHEN o.panel_id IS NULL THEN COALESCE(o.paid_micro, o.charge_micro) WHEN o.wholesale_charged=1 THEN o.wholesale_micro-o.wholesale_refunded_micro ELSE 0 END`;
    const KEPT = `o.payment_state = 'paid'`;
    const REFUNDED = `CASE WHEN o.panel_id IS NULL THEN o.refunded_micro ELSE 0 END`;
    const whereSql = ` WHERE ${NBO_PLACED_DAY} >= ? AND ${NBO_PLACED_DAY} <= ?`;
    const agg = db.prepare(`SELECT COUNT(*) AS n,
        COALESCE(SUM(CASE WHEN ${KEPT} THEN ${SELLING} ELSE 0 END), 0) AS revenue,
        COALESCE(SUM(CASE WHEN ${KEPT} THEN ${EFF_COST} ELSE 0 END), 0) AS cost,
        COALESCE(SUM(CASE WHEN ${KEPT} THEN ${REFUNDED} ELSE 0 END), 0) AS refunded,
        COALESCE(SUM(CASE WHEN ${KEPT} THEN ${SELLING} - ${REFUNDED} - ${EFF_COST} ELSE 0 END), 0) AS profit,
        COALESCE(SUM(CASE WHEN ${KEPT} THEN ${SELLING} - ${REFUNDED} ELSE 0 END), 0) AS known_revenue
      FROM orders o${whereSql}`).get(from, to);
    const total = agg.n;
    const pageSize = 50;
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(pageReq, pageCount);
    const rows = db.prepare(`SELECT o.id, o.code, o.link, o.status, o.payment_state, o.quantity, o.guest_email, o.panel_id,
                             o.refunded_micro, ${SELLING} AS selling_micro, ${EFF_COST} AS cost_micro,
                             ${NBO_PLACED_DAY} AS placed_day, o.created_at,
                             pr.name AS provider_name, s.name AS service_name, u.email AS user_email
                             FROM orders o JOIN providers pr ON pr.id = o.provider_id
                             JOIN services s ON s.id = o.service_id
                             LEFT JOIN users u ON u.id = o.user_id${whereSql}
                             ORDER BY o.id DESC LIMIT ? OFFSET ?`)
      .all(from, to, pageSize, (page - 1) * pageSize);
    const margin = (profit, revenue) => revenue > 0 ? `${((profit / revenue) * 100).toFixed(1)}%` : '—';
    const orders = await Promise.all(rows.map(async (r) => {
      const counted = r.payment_state === 'paid';
      const refundedMicro = r.panel_id ? 0 : r.refunded_micro;
      const profitMicro = counted ? r.selling_micro - refundedMicro - r.cost_micro : null;
      return {
        id: r.id, code: r.code, link: r.link, service: r.service_name, provider: r.provider_name,
        customer: r.user_email || r.guest_email || 'guest', quantity: r.quantity,
        status: r.status, paid: r.payment_state === 'paid', placedDay: r.placed_day,
        selling: await fx.formatKsh(r.selling_micro),
        cost: await fx.formatKsh(r.cost_micro),
        profit: profitMicro === null ? null : await fx.formatKsh(profitMicro),
        margin: profitMicro === null ? '—' : margin(profitMicro, r.selling_micro - refundedMicro),
      };
    }));
    return json(res, 200, {
      orders, total, page, pageCount,
      totals: {
        ordersPlaced: total,
        revenue: await fx.formatKsh(agg.revenue),
        cost: await fx.formatKsh(agg.cost),
        refunds: await fx.formatKsh(agg.refunded),
        profit: await fx.formatKsh(agg.profit),
        margin: margin(agg.profit, agg.known_revenue),
      },
    });
  }
  // Settings: email, google, gateways
  if (p === '/api/admin/settings' && req.method === 'GET') {
    const g = googleConfig();
    const allGatewayRows = db.prepare('SELECT country, method, config FROM gateways WHERE panel_id=0').all();
    const globalGateways = allGatewayRows
      .filter((r) => r.country === GLOBAL_GATEWAY_COUNTRY)
      .map((r) => {
        const cfg = JSON.parse(r.config || '{}'); const masked = {};
        for (const k of Object.keys(cfg)) masked[k] = maskKey(String(cfg[k]));
        const proc = gatewaysLib.processorByStoredName(r.method);
        const complete = !!proc && gatewaysLib.isIntegratedConfig(proc, r.method, cfg);
        return {
          processorId: proc ? proc.id : null, method: r.method, keys: masked, complete,
          warning: complete ? null
            : 'incomplete — customers will not see it until every required field is saved.',
        };
      });
    const gateways = allGatewayRows
      .filter((r) => r.country !== GLOBAL_GATEWAY_COUNTRY)
      .map((r) => {
        const cfg = JSON.parse(r.config || '{}'); const masked = {};
        for (const k of Object.keys(cfg)) masked[k] = maskKey(String(cfg[k]));
        // Capability warning: keys saved where the processor cannot
        // charge the currency — customers will never see this method,
        // and the owner must be told why instead of guessing.
        const proc = gatewaysLib.processorByStoredName(r.method);
        const warning = proc
          ? gatewaysLib.capabilityWarning(proc.id, fx.countryByCode(r.country))
          : 'legacy free-form entry — removed; customers no longer see it. Use Remove to delete these saved values.';
        return { country: r.country, method: r.method, processorId: proc ? proc.id : null,
          keys: masked, complete: !!proc && gatewaysLib.isIntegratedConfig(proc, r.method, cfg), warning };
      });
    return json(res, 200, {
      email: { ...mail.emailConfig(), pass: undefined, hasPass: !!mail.emailConfig().pass, configured: mail.emailConfigured() },
      google: { enabled: g.enabled, clientId: g.clientId, hasSecret: !!g.clientSecret, redirectUri: 'SITE_ROOT' },
      whatsapp: whatsapp.whatsappConfig(),
      telegram: whatsapp.telegramConfig(),
      gateways,
      globalGateways,
      globalAggregatorIds: GLOBAL_AGGREGATOR_IDS,
      // Guided gateway forms: the verified per-processor field catalog
      // plus, for every country, which of its listed payment methods
      // resolve to a verified processor (null = not integrated yet).
      gatewayProcessors: gatewaysLib.PROCESSORS,
      gatewayMethods: Object.fromEntries(fx.COUNTRIES.map((c) => [c.code, gatewaysLib.methodsForCountry(c)])),
      // Chargeable currencies per processor (null = global) so the
      // gateway form can warn BEFORE saving keys that customers in
      // that country would never see.
      gatewayCapabilities: gatewaysLib.PROCESSOR_CURRENCIES,
    });
  }
  if (p === '/api/admin/settings/email' && req.method === 'POST') {
    const r = mail.saveEmailConfig(body);
    if (r && r.error) return json(res, 400, { error: r.error });
    return json(res, 200, { ok: true, configured: mail.emailConfigured() });
  }
  if (p === '/api/admin/settings/email/test' && req.method === 'POST') {
    try { await mail.sendEmail(isStr(body.to) && body.to ? body.to : admin.email, 'PoloViral test email', 'This is a test email from your PoloViral panel. Email is working.'); return json(res, 200, { ok: true }); }
    catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/admin/settings/whatsapp' && req.method === 'POST') {
    // Number may be typed in any format; it is normalised server-side to
    // digits-only international form. Empty number = WhatsApp support off.
    const r = whatsapp.saveWhatsappConfig({ number: body.number, support: body.support,
      username: body.username, defaultCallingCode: body.defaultCallingCode,
      defaultCountry: body.defaultCountry });
    if (!r.ok) return json(res, 400, { error: r.error });
    audit(admin.email, 'settings.whatsapp', r.target ? `${r.kind} set to ${r.target}` : 'support cleared');
    return json(res, 200, { ok: true, whatsapp: whatsapp.whatsappConfig() });
  }
  if (p === '/api/admin/settings/telegram' && req.method === 'POST') {
    const r = whatsapp.saveTelegramConfig({ username: body.username, link: body.link, support: body.support });
    if (!r.ok) return json(res, 400, { error: r.error });
    audit(admin.email, 'settings.telegram', r.username ? `${r.kind} set to ${r.username}` : 'support cleared');
    return json(res, 200, { ok: true, telegram: whatsapp.telegramConfig() });
  }
  if (p === '/api/admin/settings/google' && req.method === 'POST') {
    if (body.enabled !== undefined && !isBool(body.enabled)) return json(res, 400, { error: 'enabled must be true or false' });
    if (body.clientId !== undefined && !isStr(body.clientId)) return json(res, 400, { error: 'Client ID must be text' });
    if (body.clientSecret !== undefined && body.clientSecret !== '' && !isStr(body.clientSecret)) return json(res, 400, { error: 'Client Secret must be text' });
    if (body.enabled !== undefined) setSetting('google_enabled', body.enabled ? '1' : '0');
    if (body.clientId !== undefined) setSetting('google_client_id', body.clientId.trim());
    if (body.clientSecret) setSetting('google_client_secret', body.clientSecret.trim());
    return json(res, 200, { ok: true });
  }
  if (p === '/api/admin/settings/global-gateway' && req.method === 'POST') {
    // Global payment aggregators: one Paystack/pawaPay/Flutterwave/
    // Pesapal/Stripe account saved once, used across every country it can charge.
    // Stored as a GLOBAL gateways row; only that processor's
    // verified field keys are accepted, blank means keep.
    const proc = body.processorId ? gatewaysLib.byId[String(body.processorId)] : null;
    if (!proc || !GLOBAL_AGGREGATOR_IDS.includes(proc.id))
      return json(res, 400, { error: 'Global aggregators are Paystack, pawaPay, Flutterwave, Heleket Crypto, Pesapal and Stripe — pick one of those, or save other processors under their country.' });
    const method = gatewaysLib.storedNameFor(proc, undefined);
    if (body.remove !== undefined && !isBool(body.remove)) return json(res, 400, { error: 'remove must be true or false' });
    if (body.remove) {
      db.prepare('DELETE FROM gateways WHERE panel_id=0 AND country = ? AND method = ?').run(GLOBAL_GATEWAY_COUNTRY, method);
      audit(admin.email, 'settings.global_gateway_remove', method);
      return json(res, 200, { ok: true });
    }
    if (body.keys !== undefined && (!body.keys || typeof body.keys !== 'object' || Array.isArray(body.keys)))
      return json(res, 400, { error: 'keys must be an object of credential fields' });
    const existing = db.prepare('SELECT config FROM gateways WHERE panel_id=0 AND country = ? AND method = ?')
      .get(GLOBAL_GATEWAY_COUNTRY, method);
    const cfg = existing ? JSON.parse(existing.config || '{}') : {};
    const allowed = new Set(gatewaysLib.fieldsFor(proc, undefined).map((f) => f.key));
    for (const [k, v] of Object.entries(body.keys || {})) {
      if (!v) continue;
      if (!allowed.has(k)) continue;
      if (!isStr(v)) return json(res, 400, { error: `Credential field ${k} must be text — paste the value from the processor dashboard` });
      cfg[k] = v.trim();
    }
    if (body.clearKeys !== undefined && !Array.isArray(body.clearKeys)) return json(res, 400, { error: 'clearKeys must be a list of field names' });
    for (const k of Array.isArray(body.clearKeys) ? body.clearKeys : []) {
      if (isStr(k) && allowed.has(k)) delete cfg[k];
    }
    if (!Object.keys(cfg).length)
      return json(res, 400, { error: 'Enter at least one credential field' });
    if (proc.id === 'heleket') {
      const problem = heleket.keyProblem(cfg);
      if (problem) return json(res, 400, { error: problem });
    }
    if (proc.id === 'pawapay') {
      const problem = pawapay.tokenProblem(cfg.api_token || '');
      if (problem) return json(res, 400, { error: problem });
      if (cfg.environment !== undefined
        && !['production', 'sandbox'].includes(String(cfg.environment).trim().toLowerCase()))
        return json(res, 400, { error: 'pawaPay Environment must be production or sandbox — it must match where the token was generated.' });
      if (cfg.environment) cfg.environment = pawapay.environmentOf(cfg.environment);
    }
    db.prepare('INSERT INTO gateways (panel_id, country, method, config) VALUES (0, ?, ?, ?) ON CONFLICT(panel_id, country, method) DO UPDATE SET config = excluded.config')
      .run(GLOBAL_GATEWAY_COUNTRY, method, JSON.stringify(cfg));
    audit(admin.email, 'settings.global_gateway_save', method);
    const complete = gatewaysLib.isIntegratedConfig(proc, method, cfg);
    return json(res, 200, {
      ok: true, complete,
      warning: complete ? null
        : `${proc.name} is incomplete — customers will not see it until every required field is saved.`,
    });
  }
  if (p === '/api/admin/settings/gateway' && req.method === 'POST') {
    if ((body.country !== undefined && !isStr(body.country)) || (body.method !== undefined && !isStr(body.method))
        || (body.processorId !== undefined && !isStr(body.processorId)) || (body.variant !== undefined && body.variant !== null && !isStr(body.variant)))
      return json(res, 400, { error: 'Country, method, processor and variant must be text' });
    const country = String(body.country || '').trim().toUpperCase();
    let method = String(body.method || '').trim();
    // Guided form: when a verified processor is chosen, the stored name
    // is the processor's canonical name (Peach: per product variant) and
    // only that processor's verified field keys are accepted.
    const proc = body.processorId ? gatewaysLib.byId[String(body.processorId)] : null;
    if (body.processorId && !proc) return json(res, 400, { error: 'Unknown processor' });
    if (!fx.COUNTRIES.some((c) => c.code === country)) return json(res, 400, { error: 'Unknown country' });
    if (proc && proc.variants && !proc.variants.some((v) => v.id === String(body.variant || '')))
      return json(res, 400, { error: 'Choose a valid product variant for this processor' });
    if (proc && !proc.variants && body.variant)
      return json(res, 400, { error: 'This processor has no product variants' });
    if (proc) method = gatewaysLib.storedNameFor(proc, body.variant ? String(body.variant) : undefined);
    if (!country || !method) return json(res, 400, { error: 'Country and method are required' });
    if (body.remove !== undefined && !isBool(body.remove)) return json(res, 400, { error: 'remove must be true or false' });
    if (body.keys !== undefined && (!body.keys || typeof body.keys !== 'object' || Array.isArray(body.keys)))
      return json(res, 400, { error: 'keys must be an object of credential fields' });
    if (body.remove) { db.prepare('DELETE FROM gateways WHERE panel_id=0 AND country = ? AND method = ?').run(country, method); return json(res, 200, { ok: true }); }
    if (!proc) return json(res, 400, { error: 'That processor is not integrated in PoloViral — it has no verified credential field set, so no credentials can be saved for it. Pick a verified processor from the list.' });
    const existing = db.prepare('SELECT config FROM gateways WHERE panel_id=0 AND country = ? AND method = ?').get(country, method);
    const cfg = existing ? JSON.parse(existing.config || '{}') : {};
    const allowed = new Set(gatewaysLib.fieldsFor(proc, body.variant ? String(body.variant) : undefined).map((f) => f.key));
    for (const [k, v] of Object.entries(body.keys || {})) {
      if (!v) continue;
      if (!allowed.has(k)) continue;
      if (!isStr(v)) return json(res, 400, { error: `Credential field ${k} must be text — paste the value from the processor dashboard` });
      cfg[k] = v.trim();
    }
    // Explicitly clear saved values (e.g. an optional webhook secret
    // pasted by mistake): blank fields mean "keep", so clearing needs
    // its own list or a wrong optional value could never be removed.
    if (body.clearKeys !== undefined && !Array.isArray(body.clearKeys)) return json(res, 400, { error: 'clearKeys must be a list of field names' });
    for (const k of Array.isArray(body.clearKeys) ? body.clearKeys : []) {
      if (!isStr(k)) continue;
      if (!allowed.has(k)) continue;
      delete cfg[k];
    }
    if (proc.id === 'heleket') { const problem = heleket.keyProblem(cfg); if (problem) return json(res, 400, { error: problem }); }
    if (proc.id === 'pawapay') {
      const problem = pawapay.tokenProblem(cfg.api_token || '');
      if (problem) return json(res, 400, { error: problem });
      if (cfg.environment !== undefined && !['production', 'sandbox'].includes(String(cfg.environment).trim().toLowerCase()))
        return json(res, 400, { error: 'pawaPay Environment must be production or sandbox — it must match where the token was generated.' });
      if (cfg.environment) cfg.environment = pawapay.environmentOf(cfg.environment);
    }
    db.prepare('INSERT INTO gateways (panel_id, country, method, config) VALUES (0, ?, ?, ?) ON CONFLICT(panel_id, country, method) DO UPDATE SET config = excluded.config')
      .run(country, method, JSON.stringify(cfg));
    // Saving is allowed (keys may be staged), but if the processor
    // cannot charge this country's currency the owner is warned now:
    // customers will not see this method until a capable processor
    // is connected for that country.
    const warning = gatewaysLib.capabilityWarning(proc.id, fx.countryByCode(country));
    return json(res, 200, { ok: true, warning });
  }
  return json(res, 404, { error: 'Not found' });
}

// ---------- HTTP server ------------------------------------------------------
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.json': 'application/json' };
// Static asset cache: files are read + gzipped once per mtime, served
// with ETag/304 so repeat visits (and the 400KB i18n dictionary) cost
// almost nothing. HTML stays no-cache so deploys land immediately;
// hashed-by-mtime ETags make the rest safe to cache for an hour.
const staticCache = new Map();
function serveStatic(req, res, full) {
  const stat = fs.statSync(full);
  const etag = `"${stat.size}-${Math.round(stat.mtimeMs)}"`;
  const ext = path.extname(full);
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    ...securityHeaders(req),
    ETag: etag,
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
  };
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
  let entry = staticCache.get(full);
  if (!entry || entry.etag !== etag) {
    const body = fs.readFileSync(full);
    const compressible = ['.html', '.css', '.js', '.svg', '.json'].includes(ext) && body.length > 1024;
    entry = { etag, body, gz: compressible ? zlib.gzipSync(body, { level: 9 }) : null };
    staticCache.set(full, entry);
  }
  if (entry.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = 'Accept-Encoding';
    res.writeHead(200, headers);
    return res.end(entry.gz);
  }
  res.writeHead(200, headers);
  return res.end(entry.body);
}
const server = http.createServer(async (req, res) => {
  res._acceptGzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  res._req = req;
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === '/' && url.searchParams.has('code') && url.searchParams.has('state')) {
      return await handleGoogleCallback(req, res, url);
    }
    if ((url.pathname === '/support/whatsapp' || url.pathname === '/support/telegram') && req.method === 'GET') {
      // Privacy: support accounts never appear in page HTML/JS or the
      // public config. Customer buttons point here; this endpoint
      // redirects server-side (tenant panel when on a tenant host or
      // ?panel=<slug>, otherwise the main panel account). Only admin /
      // panel-owner settings UIs ever show the account itself.
      const supportPanel = resolvePanel(req, url);
      const unresolvedTenant = !supportPanel && tenantIntent(req, url);
      const rawOrder = (url.searchParams.get('order') || '').trim();
      const orderCode = /^[A-Za-z0-9-]{1,32}$/.test(rawOrder) ? rawOrder : '';
      let location = '';
      if (url.pathname === '/support/whatsapp') {
        const target = supportPanel
          ? (supportPanel.whatsapp_number || supportPanel.whatsapp_username || '')
          : unresolvedTenant ? '' : whatsapp.whatsappConfig().target;
        if (target) location = whatsapp.waLink(target,
          whatsapp.supportMessage(orderCode, supportPanel ? supportPanel.name : getSetting('site_name', 'PoloViral')));
      } else {
        const target = supportPanel ? (supportPanel.telegram_username || '') : unresolvedTenant ? '' : whatsapp.telegramConfig().username;
        if (target) location = whatsapp.telegramLink(target);
      }
      res.writeHead(302, { Location: location || '/#/', 'Cache-Control': 'no-store', ...securityHeaders(req) });
      return res.end();
    }
    const logoMatch = /^\/panel-logo\/([a-z0-9-]+)$/.exec(url.pathname);
    if (logoMatch && req.method === 'GET') {
      const lp = panelBySlug(logoMatch[1]);
      if (!lp || !lp.logo_data) { res.writeHead(404); return res.end(); }
      res.writeHead(200, {'Content-Type': lp.logo_mime || 'image/png','Cache-Control':'public, max-age=3600','X-Content-Type-Options':'nosniff',
        'Content-Security-Policy':"default-src 'none'; sandbox"});
      return res.end(Buffer.from(lp.logo_data, 'base64'));
    }
    if (url.pathname === '/api/v2') return await resellerApi(req, res);
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    // static files — child-panel paths (/panel/<slug>/…) must still
    // resolve root assets (favicon/logo/scripts) instead of falling
    // through to the SPA HTML, which browsers reject as an icon.
    let file = url.pathname === '/' ? '/index.html' : url.pathname;
    const assetMatch = /^\/panel\/[a-z0-9-]+\/(favicon\.png|favicon\.ico|logo\.jpg|app\.js|styles\.css|i18n\.js)$/.exec(file);
    if (assetMatch) file = '/' + assetMatch[1];
    if (file === '/favicon.ico') file = '/favicon.png';
    const full = path.join(PUBLIC_DIR, path.normalize(file).replace(/^([/\\])+/, ''));
    if (!(full === PUBLIC_DIR || full.startsWith(PUBLIC_DIR + path.sep)) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      // SPA fallback (unknown paths render the app, which routes home)
      return serveStatic(req, res, path.join(PUBLIC_DIR, 'index.html'));
    }
    return serveStatic(req, res, full);
  } catch (e) {
    console.error(redactSecrets(e && e.stack || e));
    if (!res.headersSent) json(res, 500, { error: 'Something went wrong' });
  }
});
server.headersTimeout = 30000; // slow-loris guard
server.requestTimeout = 120000;
server.keepAliveTimeout = 5000;
// Deploy mistakes (port clash with a still-running old copy, bad HOST,
// privileged port as www-data) must read as one clear line in
// journalctl, not a Node stack trace. Exit non-zero so systemd's
// Restart=on-failure and `systemctl status` show the failure.
server.on('error', (e) => {
  const hint = e.code === 'EADDRINUSE' ? `port ${PORT} is already in use — is an old copy still running? (sudo ss -ltnp | grep ${PORT})`
    : e.code === 'EACCES' ? `no permission to bind ${HOST}:${PORT} — use a port above 1024 behind Nginx`
    : e.code === 'EADDRNOTAVAIL' || e.code === 'ENOTFOUND' ? `HOST "${HOST}" is not an address on this machine — use 0.0.0.0 or 127.0.0.1`
    : e.message;
  console.error(`ERROR: cannot listen on ${HOST}:${PORT} — ${hint}`);
  process.exit(1);
});
// A stray rejection/exception must not kill the panel silently or
// leave the WAL uncheckpointed: log (redacted), checkpoint, exit 1
// so systemd restarts clean. Request handlers already catch their
// own errors; this is only the last-resort net.
for (const evt of ['unhandledRejection', 'uncaughtException']) {
  process.on(evt, (e) => {
    console.error(`ERROR: ${evt}: ${redactSecrets(e && e.stack || e)}`);
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch (_) {}
    process.exit(1);
  });
}
try { smm.mergeDuplicateSections(); } catch (e) { console.error('WARNING: duplicate section merge failed:', redactSecrets(e && e.message || e)); }
server.listen(PORT, HOST, () => {
  console.log(`PoloViral standalone running at http://${HOST}:${PORT}`);
  console.log(`Database: ${require('./lib/db').DB_PATH}`);
  // Automatic provider price sync: check every 5 seconds, sync any
  // provider whose last sync is older than the admin-set interval
  // (default 30 seconds, so a price change is picked up within
  // ~35s). First check shortly after boot so a restart never serves
  // stale prices. Concurrent syncs dedupe per provider and failures
  // back off exponentially. unref: never keeps the process alive.
  const syncTick = () => maybeSyncStaleProviders('timer');
  setTimeout(syncTick, 5000).unref();
  setInterval(syncTick, 5000).unref();
  // Stranded paid-order recovery (restart mid-dispatch): first sweep
  // shortly after boot, then every minute.
  // DB-growth pruning rides the minute tick (cheap, indexed by expiry
  // comparisons on small tables): expired sessions / reset codes /
  // OAuth states otherwise accumulate forever on a long-running panel.
  const pruneTick = () => { try {
    db.prepare("DELETE FROM sessions WHERE expires_at <= datetime('now')").run();
    // Presence rows only need to outlive the online window; durable
    // last-seen lives on users.last_seen_at.
    db.prepare("DELETE FROM presence WHERE last_seen_at < datetime('now', '-1 day')").run();
    db.prepare("DELETE FROM reset_codes WHERE expires_at <= datetime('now', '-1 day')").run();
    db.prepare("DELETE FROM oauth_states WHERE created_at < datetime('now', '-10 minutes')").run();
  } catch (_) {} };
  // Open order statuses refresh in the background every minute,
  // whether or not anyone has the panel open, so a delivered order
  // moves to Completed on its own. Before this, statuses only moved
  // when the customer opened My Orders or the admin pressed Sync —
  // a delivered order sat at "In Progress" in Admin indefinitely.
  // syncOrder's own 30s-per-order throttle and provider backoff keep
  // this cheap; the budget bounds one tick's work.
  const orderStatusTick = async () => {
    const rows = db.prepare(`SELECT * FROM orders
      WHERE status IN ('Pending','In Progress') AND provider_order_id != ''
      ORDER BY id ASC LIMIT 200`).all();
    if (rows.length) await syncOrdersBounded(rows, { budgetMs: 45000 });
  };
  const recoveryTick = () => { pruneTick(); recoverStrandedOrders().catch(() => {}); orderStatusTick().catch(() => {}); };
  setTimeout(recoveryTick, 10000).unref();
  setInterval(recoveryTick, 60000).unref();
});
// Graceful shutdown: checkpoint the WAL into the main DB file so a
// plain file copy taken after a clean stop is a complete backup, and
// stop accepting work instead of dying mid-write on deploy/restart.
let shuttingDown = false;
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    if (shuttingDown) return; shuttingDown = true;
    server.close(() => {
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch (_) {}
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
