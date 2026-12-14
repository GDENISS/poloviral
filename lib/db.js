'use strict';
/**
 * SQLite data layer using Node's built-in node:sqlite (Node >= 22.5).
 * Zero npm dependencies. Database file lives in ./data/poloviral.db
 * (override with the DATABASE_PATH env var).
 */
const fs = require('fs');
const path = require('path');

let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (e) {
  console.error('ERROR: node:sqlite is not available. PoloViral needs Node.js >= 22.5 (built-in SQLite).');
  console.error('Install a current Node LTS from https://nodejs.org or via NodeSource, then run again.');
  process.exit(1);
}

const DB_PATH = process.env.DATABASE_PATH || path.join(__dirname, '..', 'data', 'poloviral.db');
// Create the DB directory level by level. mkdirSync(..., {recursive})
// can spin forever on some unwritable paths (e.g. under /proc), and a
// typo'd DATABASE_PATH on a fresh VPS must fail fast with a clear
// message, not hang or dump a stack trace.
(function ensureDbDir() {
  const dir = path.dirname(path.resolve(DB_PATH));
  const missing = [];
  let cur = dir;
  while (!fs.existsSync(cur)) {
    missing.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  try {
    for (const d of missing.reverse()) fs.mkdirSync(d, { mode: 0o700 });
  } catch (e) {
    console.error(`ERROR: cannot create database directory ${dir} (${e.code || e.message}).`);
    console.error('Check DATABASE_PATH and that the service user can write there, then run again.');
    process.exit(1);
  }
})();

let db;
try {
  db = new DatabaseSync(DB_PATH);
} catch (e) {
  console.error(`ERROR: cannot open database at ${DB_PATH} (${e.code || e.message}).`);
  console.error('Check DATABASE_PATH, file permissions, and that no other copy is holding it exclusively.');
  process.exit(1);
}
// The DB holds provider/gateway/Google/SMTP secrets: owner-only file
// permissions regardless of the VPS umask (default 022 would leave it
// world-readable). Directory tightened only when it is clearly ours.
try { fs.chmodSync(DB_PATH, 0o600); } catch (_) {}
try {
  const dir = path.dirname(path.resolve(DB_PATH));
  if (['data', 'poloviral'].includes(path.basename(dir))) fs.chmodSync(dir, 0o700);
} catch (_) {}
db.exec('PRAGMA journal_mode = WAL;');
for (const suffix of ['-wal', '-shm']) { try { fs.chmodSync(DB_PATH + suffix, 0o600); } catch (_) {} }
// Wait up to 5s for a competing writer (backup, admin sqlite3 session,
// a second process during deploy) instead of failing the customer's
// request instantly with "database is locked".
db.exec('PRAGMA busy_timeout = 5000;');
db.exec('PRAGMA synchronous = NORMAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  name TEXT DEFAULT '',
  pass_hash TEXT DEFAULT '',
  salt TEXT DEFAULT '',
  role TEXT NOT NULL DEFAULT 'customer',        -- 'customer' | 'mini_admin' | 'admin' | 'tenant_mini_admin'
  banned INTEGER NOT NULL DEFAULT 0,
  balance_micro INTEGER NOT NULL DEFAULT 0,     -- USD micro-units (1 USD = 1,000,000)
  spent_micro INTEGER NOT NULL DEFAULT 0,
  country TEXT DEFAULT 'KE',
  currency TEXT DEFAULT 'KES',
  google_id TEXT DEFAULT '',
  referred_by INTEGER DEFAULT NULL,
  last_seen_at TEXT DEFAULT NULL,              -- last real web presence heartbeat/activity (UTC)
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  impersonated_by INTEGER DEFAULT NULL,
  origin_stack TEXT NOT NULL DEFAULT '[]', -- login-as return frames: [{userId, impersonatedBy, panelSlug, returnHash}]
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Real presence, one row per browser tab (plus a session marker for
-- ordinary authenticated API activity). A user is online only while
-- a row for a still-valid session was seen in the last 90 seconds;
-- merely holding a 30-day login cookie never counts as online.
-- user_id is the ACTOR: for admin/mini login-as it is the employee,
-- never the customer being viewed.
CREATE TABLE IF NOT EXISTS presence (
  session_token TEXT NOT NULL,
  tab_id TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (session_token, tab_id)
);
CREATE INDEX IF NOT EXISTS idx_presence_user_seen ON presence (user_id, last_seen_at);
CREATE INDEX IF NOT EXISTS idx_presence_seen ON presence (last_seen_at);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS providers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  api_key TEXT NOT NULL DEFAULT '',             -- server-side only, always shown masked
  currency TEXT NOT NULL DEFAULT 'USD',         -- currency the provider account prices in
  active INTEGER NOT NULL DEFAULT 1,
  low_balance_threshold_micro INTEGER NOT NULL DEFAULT 5000000,
  last_balance_micro INTEGER DEFAULT NULL,
  last_balance_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS platforms (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE NOT NULL,
  sort INTEGER NOT NULL DEFAULT 100
);
CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform_id INTEGER NOT NULL REFERENCES platforms(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  markup_pct REAL DEFAULT NULL,                 -- NULL = use global markup
  UNIQUE(platform_id, name)
);
CREATE TABLE IF NOT EXISTS services (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id INTEGER NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  provider_service_id TEXT NOT NULL,
  platform_id INTEGER NOT NULL REFERENCES platforms(id) ON DELETE CASCADE,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  cost_usd_micro INTEGER NOT NULL DEFAULT 0,    -- provider cost per 1,000, converted to USD at import
  cost_raw TEXT DEFAULT '',                     -- raw provider rate string, for reference
  min_qty INTEGER NOT NULL DEFAULT 10,
  max_qty INTEGER NOT NULL DEFAULT 1000000,
  type TEXT DEFAULT 'Default',
  dripfeed INTEGER NOT NULL DEFAULT 0,
  refill INTEGER NOT NULL DEFAULT 0,
  cancel_supported INTEGER NOT NULL DEFAULT 0,
  markup_pct REAL DEFAULT NULL,                 -- per-service override, NULL = category/global
  manual_price_micro INTEGER DEFAULT NULL,      -- hard manual selling price per 1,000 (USD micro)
  active INTEGER NOT NULL DEFAULT 1,
  removed INTEGER NOT NULL DEFAULT 0,           -- admin-removed: stays removed across re-imports
  UNIQUE(provider_id, provider_service_id)
);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT UNIQUE NOT NULL,                    -- public unique ID, e.g. PV-8F3K2Q
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  guest_email TEXT DEFAULT '',
  payment_email TEXT DEFAULT '',                -- email entered on the payment page (guest or account); admin retrieval key
  service_id INTEGER NOT NULL REFERENCES services(id),
  provider_id INTEGER NOT NULL REFERENCES providers(id),
  provider_order_id TEXT DEFAULT '',
  link TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  runs INTEGER DEFAULT NULL,                    -- drip-feed
  interval_min INTEGER DEFAULT NULL,
  start_count INTEGER DEFAULT NULL,
  start_count_source TEXT DEFAULT NULL,         -- 'panel' (captured by PoloViral before dispatch) | 'provider' (reported start_count fallback)
  start_count_captured_at TEXT DEFAULT NULL,    -- when the panel captured the real count
  start_count_checked_at TEXT DEFAULT NULL,     -- pre-dispatch capture attempted (once only, even on failure)
  provider_start_count INTEGER DEFAULT NULL,    -- provider's own first reported start_count, kept for admin disputes
  remains INTEGER DEFAULT NULL,
  charge_micro INTEGER NOT NULL DEFAULT 0,      -- what the customer paid (USD micro)
  cost_micro INTEGER NOT NULL DEFAULT 0,        -- provider cost for this order (USD micro)
  status TEXT NOT NULL DEFAULT 'Pending',       -- Pending|In Progress|Completed|Partial|Cancelled|Refunded
  provider_status TEXT DEFAULT '',              -- provider's own raw status words as last reported (admin-only)
  provider_status_checked_at TEXT DEFAULT NULL, -- when PoloViral last asked the provider for this order's status
  cancelled_by TEXT DEFAULT '',                 -- '' | customer | admin | provider
  cancel_reason TEXT DEFAULT '',
  refunded_micro INTEGER NOT NULL DEFAULT 0,
  payment_state TEXT NOT NULL DEFAULT 'paid',   -- paid | awaiting_payment | unpaid (pay-for-this-order checkout)
  paid_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- One row per pay-for-this-order checkout attempt. The amount is locked
-- at checkout creation (minor units of the customer's currency), so the
-- amount shown = amount charged = order charge. Retrying an unpaid
-- order creates a FRESH row/reference; a late success on an older
-- reference still settles the order (or credits the wallet if the order
-- was already paid another way) instead of stranding the customer's money.
CREATE TABLE IF NOT EXISTS order_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  reference TEXT UNIQUE NOT NULL,               -- processor transaction reference
  provider TEXT NOT NULL DEFAULT 'paystack',
  gateway_country TEXT DEFAULT '',              -- gateways.country row whose keys started this payment
  currency TEXT NOT NULL DEFAULT 'KES',
  minor_amount INTEGER NOT NULL,                -- exact amount sent to the processor (kobo/cents)
  payment_email TEXT DEFAULT '',                -- email used for this payment attempt
  status TEXT NOT NULL DEFAULT 'pending',       -- pending|paid|failed
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_order_payments_order ON order_payments (order_id);
CREATE TABLE IF NOT EXISTS deposits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount_micro INTEGER NOT NULL,                -- USD micro credited on approval
  display_amount TEXT DEFAULT '',               -- amount as entered by the user, in their currency
  currency TEXT DEFAULT 'USD',
  method TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',       -- pending|approved|rejected
  reference TEXT DEFAULT '',                    -- processor transaction reference (e.g. Paystack), unique per deposit
  provider TEXT DEFAULT '',                     -- '' = manual approval | 'paystack'
  gateway_country TEXT DEFAULT '',              -- gateways.country row whose keys started this deposit
  minor_amount INTEGER DEFAULT NULL,            -- amount in the currency's minor units (kobo/cents) sent to the processor
  payment_email TEXT DEFAULT '',                -- email entered on the add-funds payment page; admin retrieval key
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL,                           -- deposit|order|refund|admin_adjust
  amount_micro INTEGER NOT NULL,                -- signed
  ref TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',          -- open|answered|closed
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS ticket_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  author TEXT NOT NULL,                         -- 'customer' | 'mini_admin' | 'admin'
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS reset_codes (
  email TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_sent_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  referred_by INTEGER DEFAULT NULL,
  panel_id INTEGER DEFAULT NULL,              -- panel where Google sign-in started (NULL/0 = main)
  return_origin TEXT NOT NULL DEFAULT '',     -- validated shop origin to return to after callback
  redirect_uri TEXT NOT NULL DEFAULT '',      -- canonical main-root URI used for this flow
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS oauth_handoffs (
  token_hash TEXT PRIMARY KEY,                -- SHA-256 of one-time custom-domain handoff token
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  panel_id INTEGER DEFAULT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS gateways (
  country TEXT NOT NULL,
  method TEXT NOT NULL,
  config TEXT NOT NULL DEFAULT '{}',            -- JSON of key fields, server-side only, shown masked
  PRIMARY KEY (country, method)
);
CREATE TABLE IF NOT EXISTS country_markups (
  country TEXT PRIMARY KEY,                     -- ISO country code, e.g. 'KE'
  markup_pct REAL NOT NULL                      -- per-country profit %; no row = inherit global
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT DEFAULT '',
  action TEXT NOT NULL,
  detail TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS api_keys (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  key_prefix TEXT NOT NULL,                     -- first chars of the key, stored plaintext for lookup
  key_last4 TEXT NOT NULL DEFAULT '',           -- last 4 chars, only for the masked display
  key_hash TEXT NOT NULL,                       -- SHA-256 hex of the full key; the key itself is never stored
  ip_whitelist TEXT NOT NULL DEFAULT '',        -- comma/newline separated IPs or CIDRs; empty = any IP
  enabled INTEGER NOT NULL DEFAULT 1,           -- admin can disable API access without banning the account
  last_used_at TEXT DEFAULT NULL,
  regenerated_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_api_keys_prefix ON api_keys (key_prefix);
CREATE TABLE IF NOT EXISTS refills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  provider_id INTEGER NOT NULL REFERENCES providers(id),
  provider_refill_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'Pending',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

// Migration for databases created before panel-captured initial
// counts: orders record where the initial count came from, when the
// panel captured the real count before dispatch, that capture was
// attempted (once only), and the provider's own reported number.
{
  const cols = db.prepare('PRAGMA table_info(orders)').all().map((c) => c.name);
  if (!cols.includes('start_count_source')) db.exec("ALTER TABLE orders ADD COLUMN start_count_source TEXT DEFAULT NULL");
  if (!cols.includes('start_count_captured_at')) db.exec('ALTER TABLE orders ADD COLUMN start_count_captured_at TEXT DEFAULT NULL');
  if (!cols.includes('start_count_checked_at')) db.exec('ALTER TABLE orders ADD COLUMN start_count_checked_at TEXT DEFAULT NULL');
  if (!cols.includes('provider_start_count')) db.exec('ALTER TABLE orders ADD COLUMN provider_start_count INTEGER DEFAULT NULL');
  if (!cols.includes('provider_status_checked_at')) db.exec('ALTER TABLE orders ADD COLUMN provider_status_checked_at TEXT DEFAULT NULL');
}

// Migration: real online/offline presence. Existing accounts start
// with no last-seen time (honestly offline/never seen) until their
// next heartbeat; the presence table above is created if missing.
{
  const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!cols.includes('last_seen_at')) db.exec('ALTER TABLE users ADD COLUMN last_seen_at TEXT DEFAULT NULL');
}

// Migration: mini-admin employee logins. must_change_password forces a
// temp-password change before any panel use; staff_disabled revokes
// employee access (sessions are also killed) without banning/deleting
// the underlying account.
{
  const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!cols.includes('must_change_password')) db.exec('ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0');
  if (!cols.includes('staff_disabled')) db.exec('ALTER TABLE users ADD COLUMN staff_disabled INTEGER NOT NULL DEFAULT 0');
}

// Migration for databases created before order sources existed.
{
  const cols = db.prepare('PRAGMA table_info(orders)').all().map((c) => c.name);
  if (!cols.includes('source')) {
    db.exec("ALTER TABLE orders ADD COLUMN source TEXT NOT NULL DEFAULT 'web'"); // 'web' | 'api'
  }
}

// Migration for databases created before processor deposits (Paystack):
// deposits gain the transaction reference + minor-unit amount needed to
// credit a wallet exactly once from a webhook / verify-on-return.
{
  const cols = db.prepare('PRAGMA table_info(deposits)').all().map((c) => c.name);
  if (!cols.includes('reference')) db.exec("ALTER TABLE deposits ADD COLUMN reference TEXT DEFAULT ''");
  if (!cols.includes('provider')) db.exec("ALTER TABLE deposits ADD COLUMN provider TEXT DEFAULT ''");
  if (!cols.includes('gateway_country')) db.exec("ALTER TABLE deposits ADD COLUMN gateway_country TEXT DEFAULT ''");
  if (!cols.includes('minor_amount')) db.exec('ALTER TABLE deposits ADD COLUMN minor_amount INTEGER DEFAULT NULL');
  // pawaPay depositId (merchant UUIDv4) stored before initiation.
  if (!cols.includes('provider_reference')) db.exec("ALTER TABLE deposits ADD COLUMN provider_reference TEXT DEFAULT ''");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_deposits_reference ON deposits (reference) WHERE reference != ''");
}

// Migration for databases created before pay-for-this-order checkout:
// orders gain a payment_state so an order created before payment is
// never dispatched, refunded or counted as profit until it is paid.
{
  const cols = db.prepare('PRAGMA table_info(orders)').all().map((c) => c.name);
  if (!cols.includes('payment_state')) {
    db.exec("ALTER TABLE orders ADD COLUMN payment_state TEXT NOT NULL DEFAULT 'paid'");
    db.exec('ALTER TABLE orders ADD COLUMN paid_at TEXT DEFAULT NULL');
    // Legacy guest orders were recorded awaiting payment (never charged
    // or dispatched); legacy wallet orders were charged at creation.
    db.exec("UPDATE orders SET payment_state = 'awaiting_payment' WHERE user_id IS NULL AND (provider_order_id IS NULL OR provider_order_id = '') AND status NOT IN ('Cancelled', 'Refunded')");
    db.exec("UPDATE orders SET payment_state = 'unpaid' WHERE user_id IS NULL AND (provider_order_id IS NULL OR provider_order_id = '') AND status IN ('Cancelled', 'Refunded')");
  }
  db.exec(`CREATE TABLE IF NOT EXISTS order_payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    reference TEXT UNIQUE NOT NULL,
    provider TEXT NOT NULL DEFAULT 'paystack',
    gateway_country TEXT DEFAULT '',
    currency TEXT NOT NULL DEFAULT 'KES',
    minor_amount INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_order_payments_order ON order_payments (order_id)');
  const opCols = db.prepare('PRAGMA table_info(order_payments)').all().map((c) => c.name);
  if (!opCols.includes('provider_reference')) db.exec("ALTER TABLE order_payments ADD COLUMN provider_reference TEXT DEFAULT ''");
}

// Migration for databases created before payment-email capture: the
// email a customer types on the payment page (checkout or add-funds,
// guest or signed in) is stored on the order, each payment attempt and
// the deposit, so the admin can retrieve everything from that email
// alone when a customer loses track of their orders or account.
// Old guest orders backfill from guest_email; other old records stay
// empty (null-safe — search simply does not match them).
{
  const oCols = db.prepare('PRAGMA table_info(orders)').all().map((c) => c.name);
  if (!oCols.includes('payment_email')) {
    db.exec("ALTER TABLE orders ADD COLUMN payment_email TEXT DEFAULT ''");
    db.exec("UPDATE orders SET payment_email = lower(guest_email) WHERE (payment_email IS NULL OR payment_email = '') AND guest_email != ''");
  }
  const pCols = db.prepare('PRAGMA table_info(order_payments)').all().map((c) => c.name);
  if (!pCols.includes('payment_email')) db.exec("ALTER TABLE order_payments ADD COLUMN payment_email TEXT DEFAULT ''");
  const dCols = db.prepare('PRAGMA table_info(deposits)').all().map((c) => c.name);
  if (!dCols.includes('payment_email')) db.exec("ALTER TABLE deposits ADD COLUMN payment_email TEXT DEFAULT ''");
  db.exec('CREATE INDEX IF NOT EXISTS idx_orders_payment_email ON orders (payment_email)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_deposits_payment_email ON deposits (payment_email)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_order_payments_email ON order_payments (payment_email)');
}

// Migration for automatic provider price sync: providers remember when
// they last synced (and the summary), orders remember the ACTUAL
// provider cost recorded at dispatch (prices can move between order
// placement and dispatch; profit reporting uses actuals).
{
  const pCols = db.prepare('PRAGMA table_info(providers)').all().map((c) => c.name);
  if (!pCols.includes('last_sync_at')) db.exec("ALTER TABLE providers ADD COLUMN last_sync_at TEXT DEFAULT NULL");
  if (!pCols.includes('last_sync_status')) db.exec("ALTER TABLE providers ADD COLUMN last_sync_status TEXT DEFAULT ''");
  if (!pCols.includes('last_sync_summary')) db.exec("ALTER TABLE providers ADD COLUMN last_sync_summary TEXT DEFAULT ''");
  if (!pCols.includes('last_sync_error')) db.exec("ALTER TABLE providers ADD COLUMN last_sync_error TEXT DEFAULT ''");
  const oCols = db.prepare('PRAGMA table_info(orders)').all().map((c) => c.name);
  if (!oCols.includes('dispatch_cost_micro')) db.exec('ALTER TABLE orders ADD COLUMN dispatch_cost_micro INTEGER DEFAULT NULL');
  // Actual amount received (USD micro) for checkout orders: minor-unit
  // rounding (whole-unit UGX etc.) means received != charge_micro;
  // profit/refunds/spent run on what was actually paid.
  if (!oCols.includes('paid_micro')) db.exec('ALTER TABLE orders ADD COLUMN paid_micro INTEGER DEFAULT NULL');
  const uCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!uCols.includes('referred_by')) db.exec('ALTER TABLE users ADD COLUMN referred_by INTEGER DEFAULT NULL');
  const oaCols = db.prepare('PRAGMA table_info(oauth_states)').all().map((c) => c.name);
  if (!oaCols.includes('referred_by')) db.exec('ALTER TABLE oauth_states ADD COLUMN referred_by INTEGER DEFAULT NULL');
  if (!oaCols.includes('panel_id')) db.exec('ALTER TABLE oauth_states ADD COLUMN panel_id INTEGER DEFAULT NULL');
  if (!oaCols.includes('return_origin')) db.exec("ALTER TABLE oauth_states ADD COLUMN return_origin TEXT NOT NULL DEFAULT ''");
  if (!oaCols.includes('redirect_uri')) db.exec("ALTER TABLE oauth_states ADD COLUMN redirect_uri TEXT NOT NULL DEFAULT ''");
}

function getSetting(key, dflt = '') {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : dflt;
}
function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}
function audit(actor, action, detail = '') {
  try { db.prepare('INSERT INTO audit (actor, action, detail) VALUES (?, ?, ?)').run(actor || '', action, String(detail).slice(0, 500)); } catch (_) {}
}

// One OPEN refill per order, enforced by the database: concurrent
// refill requests (web + guest + reseller API) must never send two
// refills upstream. Closed states free the slot for a future refill.
// (Skipped silently if a legacy DB already holds duplicate open rows —
// the claim-first insert + open check still guard new requests.)
try {
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_refills_one_open
           ON refills (order_id)
           WHERE status NOT IN ('Completed', 'Rejected', 'Cancelled', 'Canceled', 'Refunded')`);
} catch (_) { /* legacy duplicates — see above */ }


// ---- Child reseller panels (SocPanel-style tenants) -------------------
// A panel owner is a MAIN customer (users.panel_id NULL) who creates a
// free child panel; tenant customers/employees are users rows scoped by
// panel_id. Orders/deposits/tickets/gateways/country markups carry the
// tenant scope (0/NULL = main panel) so every money path can isolate.
db.exec(`
CREATE TABLE IF NOT EXISTS panels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT UNIQUE NOT NULL,
  owner_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, -- one per owner: idx_panels_one_per_owner (after duplicate merge below)
  name TEXT NOT NULL,
  logo_text TEXT DEFAULT '',
  color_primary TEXT NOT NULL DEFAULT '#14b8a6',
  color_accent TEXT NOT NULL DEFAULT '#a3e635',
  markup_pct REAL NOT NULL DEFAULT 50,
  wholesale_markup_pct REAL DEFAULT NULL,
  suspended INTEGER NOT NULL DEFAULT 0,
  custom_domain TEXT UNIQUE DEFAULT NULL,
  domain_token TEXT DEFAULT '',
  domain_verified INTEGER NOT NULL DEFAULT 0,
  domain_verified_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_panels_owner ON panels(owner_user_id);
-- Per-panel service hiding: owner / child mini hide a service on
-- THEIR panel only; main catalogue and other panels are untouched.
CREATE TABLE IF NOT EXISTS panel_hidden_services (
  panel_id INTEGER NOT NULL REFERENCES panels(id) ON DELETE CASCADE,
  service_id INTEGER NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (panel_id, service_id)
);
CREATE INDEX IF NOT EXISTS idx_panel_hidden_services_service ON panel_hidden_services(service_id);
`);
{
  const add=(table,col,ddl)=>{const cols=db.prepare(`PRAGMA table_info(${table})`).all().map(c=>c.name); if(!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);};
  // Login-as origin stack: logout/return from a tenant customer view
  // must restore the exact origin session/context (e.g. Gregory on
  // main PoloViral, possibly himself viewed by the main admin), not
  // strand the actor on the tenant landing/signup. Legacy sessions
  // have an empty stack and are handled conservatively server-side.
  add('sessions','origin_stack',"origin_stack TEXT NOT NULL DEFAULT '[]'");
  add('users','panel_id','panel_id INTEGER DEFAULT NULL REFERENCES panels(id) ON DELETE CASCADE');
  add('orders','panel_id','panel_id INTEGER DEFAULT NULL REFERENCES panels(id)');
  add('orders','wholesale_micro','wholesale_micro INTEGER NOT NULL DEFAULT 0');
  add('orders','wholesale_charged','wholesale_charged INTEGER NOT NULL DEFAULT 0');
  add('orders','wholesale_refunded_micro','wholesale_refunded_micro INTEGER NOT NULL DEFAULT 0');
  add('deposits','panel_id','panel_id INTEGER DEFAULT NULL REFERENCES panels(id)');
  add('panels','logo_data',"logo_data TEXT DEFAULT ''");
  add('panels','logo_mime',"logo_mime TEXT DEFAULT ''");
  add('panels','referral_pct',"referral_pct REAL DEFAULT 0");
  add('panels','whatsapp_number',"whatsapp_number TEXT DEFAULT ''");
  add('panels','whatsapp_username',"whatsapp_username TEXT DEFAULT ''");
  add('panels','telegram_username',"telegram_username TEXT DEFAULT ''");
  add('panels','whatsapp_country',"whatsapp_country TEXT DEFAULT 'KE'");
  add('tickets','panel_id','panel_id INTEGER DEFAULT NULL REFERENCES panels(id)');
  add('gateways','panel_id','panel_id INTEGER NOT NULL DEFAULT 0');
  add('country_markups','panel_id','panel_id INTEGER NOT NULL DEFAULT 0');
  db.exec('CREATE INDEX IF NOT EXISTS idx_users_panel ON users(panel_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_orders_panel ON orders(panel_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_deposits_panel ON deposits(panel_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_tickets_panel ON tickets(panel_id)');
  // gateways/country_markups originally keyed only by country(+method):
  // rebuild so the same country/method can exist per tenant with the
  // tenant's own keys, never shared with main or another panel.
  const gwSql=(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='gateways'").get()||{}).sql||'';
  if(!gwSql.includes('PRIMARY KEY (panel_id')){
    db.exec(`CREATE TABLE gateways_new (panel_id INTEGER NOT NULL DEFAULT 0, country TEXT NOT NULL, method TEXT NOT NULL, config TEXT NOT NULL DEFAULT '{}', PRIMARY KEY (panel_id, country, method));
      INSERT OR IGNORE INTO gateways_new (panel_id,country,method,config) SELECT panel_id,country,method,config FROM gateways;
      DROP TABLE gateways; ALTER TABLE gateways_new RENAME TO gateways;`);
  }
  const cmSql=(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='country_markups'").get()||{}).sql||'';
  if(!cmSql.includes('PRIMARY KEY (panel_id')){
    db.exec(`CREATE TABLE country_markups_new (panel_id INTEGER NOT NULL DEFAULT 0, country TEXT NOT NULL, markup_pct REAL NOT NULL, PRIMARY KEY (panel_id, country));
      INSERT OR IGNORE INTO country_markups_new (panel_id,country,markup_pct) SELECT panel_id,country,markup_pct FROM country_markups;
      DROP TABLE country_markups; ALTER TABLE country_markups_new RENAME TO country_markups;`);
  }
  // One child panel per owner (owner rule). Older builds let a
  // reseller who was not recognised after re-login create a second
  // panel, so existing duplicates are merged into the earliest
  // panel before the unique index is added: tenant users, orders,
  // deposits, tickets, gateway keys and country markups move over
  // (canonical rows win conflicts), a custom domain/logo/support
  // contact/wholesale override the canonical panel lacks is kept,
  // and suspension is never bypassed by merging. The duplicate
  // slug then stops resolving — its owner lands on the one panel.
  const dupOwners = db.prepare(
    'SELECT owner_user_id FROM panels GROUP BY owner_user_id HAVING COUNT(*) > 1').all();
  if (dupOwners.length) {
    db.exec('BEGIN');
    try {
      for (const { owner_user_id } of dupOwners) {
        const rows = db.prepare('SELECT * FROM panels WHERE owner_user_id = ? ORDER BY id').all(owner_user_id);
        const keep = rows[0];
        for (const dup of rows.slice(1)) {
          if (!keep.custom_domain && dup.custom_domain) {
            db.prepare('UPDATE panels SET custom_domain = NULL, domain_token = \'\', domain_verified = 0 WHERE id = ?').run(dup.id);
            db.prepare('UPDATE panels SET custom_domain = ?, domain_token = ?, domain_verified = ?, domain_verified_at = ? WHERE id = ?')
              .run(dup.custom_domain, dup.domain_token || '', dup.domain_verified || 0, dup.domain_verified_at || null, keep.id);
            keep.custom_domain = dup.custom_domain;
          }
          if (!keep.logo_data && dup.logo_data) {
            db.prepare('UPDATE panels SET logo_data = ?, logo_mime = ? WHERE id = ?').run(dup.logo_data, dup.logo_mime || '', keep.id);
            keep.logo_data = dup.logo_data;
          }
          if (keep.wholesale_markup_pct == null && dup.wholesale_markup_pct != null) {
            db.prepare('UPDATE panels SET wholesale_markup_pct = ? WHERE id = ?').run(dup.wholesale_markup_pct, keep.id);
            keep.wholesale_markup_pct = dup.wholesale_markup_pct;
          }
          for (const col of ['whatsapp_number', 'whatsapp_username', 'telegram_username']) {
            if (!keep[col] && dup[col]) {
              db.prepare(`UPDATE panels SET ${col} = ? WHERE id = ?`).run(dup[col], keep.id);
              keep[col] = dup[col];
            }
          }
          if (dup.suspended && !keep.suspended) {
            db.prepare('UPDATE panels SET suspended = 1 WHERE id = ?').run(keep.id);
            keep.suspended = 1;
          }
          for (const table of ['users', 'orders', 'deposits', 'tickets'])
            db.prepare(`UPDATE ${table} SET panel_id = ? WHERE panel_id = ?`).run(keep.id, dup.id);
          db.exec(`INSERT OR IGNORE INTO panel_hidden_services (panel_id, service_id)
                   SELECT ${keep.id}, service_id FROM panel_hidden_services WHERE panel_id = ${dup.id}`);
          db.prepare('DELETE FROM panel_hidden_services WHERE panel_id = ?').run(dup.id);
          db.exec(`INSERT OR IGNORE INTO gateways (panel_id, country, method, config)
                   SELECT ${keep.id}, country, method, config FROM gateways WHERE panel_id = ${dup.id}`);
          db.prepare('DELETE FROM gateways WHERE panel_id = ?').run(dup.id);
          db.exec(`INSERT OR IGNORE INTO country_markups (panel_id, country, markup_pct)
                   SELECT ${keep.id}, country, markup_pct FROM country_markups WHERE panel_id = ${dup.id}`);
          db.prepare('DELETE FROM country_markups WHERE panel_id = ?').run(dup.id);
          db.prepare('DELETE FROM panels WHERE id = ?').run(dup.id);
          try {
            db.prepare('INSERT INTO audit (actor, action, detail) VALUES (?, ?, ?)')
              .run('system', 'panel.duplicate_merge', `${dup.slug} merged into ${keep.slug} (owner ${owner_user_id})`);
          } catch (_) { /* audit table shape differs on very old DBs */ }
        }
      }
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (_) {}
      throw e;
    }
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_panels_one_per_owner ON panels(owner_user_id)');
}

// ---- Seed -------------------------------------------------------------
if (!getSetting('global_markup_pct')) setSetting('global_markup_pct', '50');
// Reseller wholesale defaults to 30% (owner can change the global % in
// Admin, and a per-panel override still takes precedence). Seeding only
// when absent preserves any owner-set global value on existing installs.
if (!getSetting('reseller_wholesale_markup_pct')) setSetting('reseller_wholesale_markup_pct', '30');
if (!getSetting('site_name')) setSetting('site_name', 'PoloViral');
if (!getSetting('fx_cache')) setSetting('fx_cache', '');
if (!getSetting('fx_cache_at')) setSetting('fx_cache_at', '0');
// Price-sync interval is in SECONDS (owner: "or even seconds would be
// better" — default 30s to prevent losses from stale provider prices).
// Migration from the old minutes setting: an untouched old default
// (60 minutes, seeded automatically) becomes the new 30s default; a
// custom admin value (anything else) is respected, converted to
// seconds. An admin who deliberately set exactly 60 minutes gets
// 30s — indistinguishable from the old default, and 30s is the
// owner's stated preference.
if (!getSetting('provider_sync_interval_seconds')) {
  const oldMinutes = Number(getSetting('provider_sync_interval_minutes'));
  const migrated = Number.isFinite(oldMinutes) && oldMinutes > 0 && oldMinutes !== 60
    ? Math.min(86400, Math.max(10, Math.round(oldMinutes * 60)))
    : 30;
  setSetting('provider_sync_interval_seconds', String(migrated));
}

// Customer new-order grid order (owner's reference layout): the big
// networks first, in this order; everything else after.
const PLATFORM_SEED = [
  'WhatsApp', 'Facebook', 'TikTok', 'Instagram', 'Threads', 'YouTube',
  'Telegram', 'Twitter (X)', 'Audiomack', 'Spotify', 'Boomplay',
  'WhatsApp Numbers', 'LinkedIn', 'Twitch', 'Discord', 'Snapchat',
  'Pinterest', 'Reddit', 'Website Traffic', 'Other',
];
const insPlatform = db.prepare('INSERT OR IGNORE INTO platforms (name, sort) VALUES (?, ?)');
PLATFORM_SEED.forEach((name, i) => insPlatform.run(name, i + 1));
// Existing databases: apply the same grid order (display order only).
const updPlatformSort = db.prepare('UPDATE platforms SET sort = ? WHERE name = ?');
PLATFORM_SEED.forEach((name, i) => updPlatformSort.run(i + 1, name));
// Platforms auto-created at import (a provider's brand-new network)
// sit after the seeded ones; "Other" always stays last in the grid.
db.prepare(`UPDATE platforms SET sort = (SELECT COALESCE(MAX(sort), 19) + 1 FROM platforms WHERE name <> 'Other')
            WHERE name = 'Other'`).run();

module.exports = { db, getSetting, setSetting, audit, DB_PATH };
