'use strict';
/**
 * SMM Panel API v2 client + service import.
 * POST form fields: key, action (services|add|status|multi-status|refill|
 * refill_status|cancel|balance).
 * Some providers (notably Delix Kenya) 301-redirect www/trailing-slash URLs,
 * which turns a POST into a GET and breaks the call — so redirects are
 * followed manually and the POST is re-sent.
 */
const { db } = require('./db');
const { toUsdMicro, knownCurrency } = require('./fx');

/** Known panels the admin can discover and connect. No keys are ever bundled. */
const PROVIDER_DIRECTORY = [
  { name: 'Delix Gains', baseUrl: 'https://delixgains.com/api/v2', currency: 'USD', website: 'https://delixgains.com' },
  { name: 'Delix Gains Kenya', baseUrl: 'https://delixgainske.com/api/v2', currency: 'KES', website: 'https://delixgainske.com' },
  { name: 'SmmSoc', baseUrl: 'https://smmsoc.com/api/v2', currency: 'USD', website: 'https://smmsoc.com' },
  { name: 'JustAnotherPanel', baseUrl: 'https://justanotherpanel.com/api/v2', currency: 'USD', website: 'https://justanotherpanel.com' },
  { name: 'SMMKings', baseUrl: 'https://smmkings.com/api/v2', currency: 'USD', website: 'https://smmkings.com' },
  { name: 'SMM.GG', baseUrl: 'https://smm.gg/api/v2', currency: 'USD', website: 'https://smm.gg' },
  { name: 'IndianSMMServices', baseUrl: 'https://indiansmmservices.com/api/v2', currency: 'USD', website: 'https://indiansmmservices.com' },
  { name: 'Peakerr', baseUrl: 'https://peakerr.com/api/v2', currency: 'USD', website: 'https://peakerr.com' },
  { name: 'SMMReseller', baseUrl: 'https://smmreseller.com/api/v2', currency: 'USD', website: 'https://smmreseller.com' },
];

function normaliseUrl(u) {
  let s = String(u || '').trim();
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  return s.replace(/\/+$/, '');
}

// Only read-only actions may be retried: re-sending add/refill/cancel
// after a lost response can create a SECOND paid provider order.
const IDEMPOTENT_ACTIONS = new Set(['services', 'balance', 'status', 'multi-status', 'multi_status', 'refill_status']);
async function providerPost(provider, params, opts = {}) {
  const body = new URLSearchParams({ key: provider.api_key, ...params });
  const retryable = !opts.noRetry && IDEMPOTENT_ACTIONS.has(String(params.action || ''));
  let url = normaliseUrl(provider.base_url);
  let lastErr = null;
  let networkRetries = 0;
  for (let hop = 0; hop < 6; hop++) {
    let t = null;
    try {
      const ctrl = new AbortController();
      t = setTimeout(() => ctrl.abort(), opts.timeoutMs || (params.action === 'services' ? 20000 : 8000)); // balance/status/add fail fast; big imports longer; list polls shortest
      const res = await fetch(url, {
        method: 'POST',
        redirect: 'manual',
        signal: ctrl.signal,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'Mozilla/5.0 (PoloViral Panel)',
          Accept: 'application/json, text/plain, */*',
        },
        body,
      });
      if ([301, 302, 303, 307, 308].includes(res.status)) { clearTimeout(t);
        const loc = res.headers.get('location');
        if (!loc) throw new Error(`Provider redirected (HTTP ${res.status}) with no location`);
        url = new URL(loc, url).toString();
        continue; // re-POST to the new location instead of letting it degrade to GET
      }
      const text = await res.text(); // abort timer stays armed until the body is fully read — a slow-drip reply must not hang forever
      clearTimeout(t);
      if (text.length > 10e6) { const e = new Error('Provider reply too large'); e.noRetry = true; throw e; }
      let json = null;
      try { json = JSON.parse(text); } catch (_) {}
      if (json === null) {
        const e = new Error(`Provider replied HTTP ${res.status} with a non-JSON body: ${text.slice(0, 160)}`);
        e.noRetry = !retryable; throw e;
      }
      if (json.error) { const e = new Error(String(json.error)); e.noRetry = true; throw e; }
      return json;
    } catch (e) {
      try { clearTimeout(t); } catch (_) {}
      lastErr = e && e.name === 'AbortError' ? new Error('Provider did not respond in time (timeout)') : e;
      // A provider's own error reply, a timeout (already waited the
      // full budget — retrying a hanging services call 3x turned one
      // Refresh-all into a 60s freeze), and ANY failure on a
      // non-idempotent action, is final — never re-send.
      if (e.noRetry || e.name === 'AbortError' || !retryable || networkRetries >= 2) break;
      networkRetries++;
      await new Promise((r) => setTimeout(r, 600 * networkRetries));
    }
  }
  throw lastErr || new Error('Provider unreachable');
}

async function providerBalance(provider) {
  const out = await providerPost(provider, { action: 'balance' });
  const bal = parseFloat(out.balance);
  if (!Number.isFinite(bal) || bal < 0) throw new Error('Provider balance reply did not include a valid balance');
  const currency = String(out.currency || provider.currency || 'USD').toUpperCase();
  if (!knownCurrency(currency)) throw new Error(`Provider reported an unknown balance currency: ${currency}`);
  const micro = await toUsdMicro(bal, currency);
  return { balance: bal, currency, balanceUsdMicro: micro };
}

// ---- Import / classification -------------------------------------------
// Known platforms, matched on WORD boundaries (substring matching put
// "Instant Delivery" under Instagram via "insta"). A provider can add
// a network we have never heard of tomorrow (Reddit yesterday, Kick /
// Bluesky today): anything identifiable from the category/name gets
// its own section auto-created at import — see derivePlatformName —
// and only truly unidentifiable services land in "Other".
const PLATFORM_HINTS = [
  ['WhatsApp Numbers', ['whatsapp number', 'whatsapp numbers']],
  ['TikTok', ['tiktok', 'tik tok']],
  ['Instagram', ['instagram', 'insta', 'ig']],
  ['Facebook', ['facebook', 'fb']],
  ['YouTube', ['youtube', 'yt']],
  ['Telegram', ['telegram']],
  ['Twitter (X)', ['twitter', 'x.com', 'x']],
  ['Threads', ['threads']],
  ['Spotify', ['spotify']],
  ['Audiomack', ['audiomack']],
  ['Boomplay', ['boomplay']],
  ['LinkedIn', ['linkedin']],
  ['Twitch', ['twitch']],
  ['Discord', ['discord']],
  ['Snapchat', ['snapchat']],
  ['Pinterest', ['pinterest']],
  ['Reddit', ['reddit']],
  ['Kick', ['kick.com', 'kick']],
  ['Bluesky', ['bluesky', 'bsky']],
  ['Rumble', ['rumble']],
  ['Quora', ['quora']],
  ['SoundCloud', ['soundcloud']],
  ['Vimeo', ['vimeo']],
  ['Dailymotion', ['dailymotion', 'daily motion']],
  ['VK', ['vk.com', 'vk']],
  ['Medium', ['medium.com', 'medium followers', 'medium claps']],
  ['Mastodon', ['mastodon']],
  ['Likee', ['likee']],
  ['Kwai', ['kwai']],
  ['Bigo Live', ['bigo']],
  ['Trovo', ['trovo']],
  ['Lemon8', ['lemon8']],
  ['Clubhouse', ['clubhouse']],
  ['Google', ['google reviews', 'google maps', 'google business']],
  ['Trustpilot', ['trustpilot']],
  ['IMDb', ['imdb']],
  ['GitHub', ['github']],
  ['WhatsApp', ['whatsapp']],
  ['Website Traffic', ['website traffic', 'web traffic', 'website views']],
];
const hintRe = (h) => new RegExp(`(?<![a-z0-9])${h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`);
const PLATFORM_MATCHERS = PLATFORM_HINTS.map(([platform, hints]) => [platform, hints.map(hintRe)]);

// Words that describe the service, not the network — stripped from the
// tail (and generic adjectives from the head) when deriving a brand-new
// platform name from e.g. "Kick Followers" or "Zora - Collectors".
const SERVICE_TYPE_WORDS = new Set([
  'followers', 'follower', 'following', 'likes', 'like', 'views', 'view',
  'subscribers', 'subscriber', 'subscriptions', 'members', 'member',
  'upvotes', 'downvotes', 'comments', 'comment', 'shares', 'share',
  'plays', 'play', 'streams', 'stream', 'votes', 'vote', 'reactions',
  'reviews', 'review', 'traffic', 'engagement', 'growth', 'boost',
  'collectors', 'watch', 'hours', 'saves', 'reposts', 'retweets',
]);
const GENERIC_WORDS = new Set([
  'premium', 'cheap', 'cheapest', 'best', 'fast', 'instant', 'real',
  'organic', 'high', 'quality', 'top', 'new', 'guaranteed', 'safe',
  'private', 'public', 'social', 'media', 'general', 'misc', 'other',
  'all', 'any', 'worldwide', 'global', 'service', 'services', 'smm',
  'panel', 'special', 'offer', 'offers', 'discount', 'sale', 'vip',
  'pro', 'max', 'ultra', 'super', 'mega', 'power', 'active', 'daily',
  'delivery', 'pack', 'package', 'bundle', 'combo', 'human', 'humans',
  'people', 'users', 'user', 'accounts', 'account', 'channels',
  'channel', 'groups', 'group', 'pages', 'page', 'profiles',
  'profile', 'posts', 'post', 'videos', 'video', 'refill', 'drip',
  'feed', 'start', 'speed', 'slow', 'non', 'drop', 'drops',
]);
function derivePlatformName(category, name) {
  for (const raw of [category, name]) {
    let s = String(raw || '').trim().replace(/^[^a-z0-9]+/i, '');
    if (!s) continue;
    // "Zora - Collectors" / "Zora | Followers" -> head segment "Zora".
    s = s.split(/\s*[-–—|~»>:•/]\s*/)[0].trim();
    let words = s.split(/\s+/).filter(Boolean);
    while (words.length && GENERIC_WORDS.has(words[0].toLowerCase())) words.shift();
    while (words.length && SERVICE_TYPE_WORDS.has(words[words.length - 1].toLowerCase())) words.pop();
    if (!words.length || words.length > 3) continue;
    if (words.every((w) => GENERIC_WORDS.has(w.toLowerCase()) || SERVICE_TYPE_WORDS.has(w.toLowerCase()))) continue;
    const candidate = words.join(' ');
    if (candidate.length < 2 || candidate.length > 28 || !/[a-z]/i.test(candidate)) continue;
    if (!/^[a-z0-9][a-z0-9 .&'-]*$/i.test(candidate)) continue;
    // Clean display name: title-case, keeping short all-caps tokens (TV).
    return words.map((w) => (w.length <= 2 && w === w.toUpperCase() && /[A-Z]/.test(w))
      ? w : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
  }
  return null;
}
function classifyPlatform(category, name) {
  // Category wins over service name: a raw name/description mentioning
  // another network (or a lone "x") must not override the section the
  // provider filed it under. Within one field, earliest mention wins.
  for (const raw of [category, name]) {
    const hay = String(raw || '').toLowerCase();
    let best = null;
    PLATFORM_MATCHERS.forEach(([platform, res], order) => {
      for (const re of res) {
        const m = re.exec(hay);
        if (!m) continue;
        const cand = { platform, index: m.index, len: m[0].length, order };
        if (!best || cand.index < best.index
          || (cand.index === best.index && (cand.len > best.len
            || (cand.len === best.len && cand.order < best.order)))) best = cand;
      }
    });
    if (best) return best.platform;
  }
  return derivePlatformName(category, name) || 'Other';
}
const escapeRe = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Provider identity must never reach customers, but raw provider
// category/service descriptions often embed it ("Delix Gains -
// Facebook Followers", "Peakerr | FB Premium"). Strip the importing
// provider's name, every known directory panel name, and compact /
// domain-label variants (DelixGains, delixgainske) wherever they sit.
function providerNameVariants(provider) {
  const names = [];
  const add = (v) => { if (v) names.push(String(v)); };
  const collect = (prov) => {
    if (!prov) return;
    if (typeof prov === 'string') { add(prov); return; }
    add(prov.name);
    try {
      const host = new URL(normaliseUrl(prov.base_url || prov.website || '')).hostname.replace(/^www\./, '');
      add(host.split('.')[0]);
    } catch (_) {}
  };
  (Array.isArray(provider) ? provider : [provider]).forEach(collect);
  PROVIDER_DIRECTORY.forEach(collect);
  const generic = new Set([...GENERIC_WORDS, ...SERVICE_TYPE_WORDS,
    ...PLATFORM_HINTS.flatMap(([platform, hints]) => [platform.toLowerCase(), ...hints])]);
  const variants = new Set();
  for (const name of names) {
    const clean = name.trim().toLowerCase();
    if (clean.length < 3 || generic.has(clean)) continue;
    variants.add(clean);
    const compact = clean.replace(/[^a-z0-9]/g, '');
    if (compact.length >= 3 && !generic.has(compact)) variants.add(compact);
    // "Delix Gains Kenya" also appears as just "Delix Gains".
    const words = clean.split(/[^a-z0-9]+/).filter(Boolean);
    if (words.length > 2) variants.add(words.slice(0, 2).join(' '));
  }
  return [...variants].sort((a, b) => b.length - a.length);
}
function stripProviderNames(text, provider) {
  let out = String(text || '');
  for (const variant of providerNameVariants(provider)) {
    const phrase = variant.split(/[^a-z0-9]+/).filter(Boolean).map(escapeRe).join('[\\s._-]*');
    if (!phrase) continue;
    out = out.replace(new RegExp(`(?<![a-z0-9])${phrase}(?![a-z0-9])`, 'gi'), ' ');
  }
  return out
    .replace(/\(\s*\)|\[\s*\]/g, ' ')
    .replace(/\s*[-–—|~»>•:/]+\s*(?=[-–—|~»>•:/])/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—|~»>•:/]+|[\s\-–—|~»>•:/]+$/g, '')
    .trim();
}
// Canonical category name within a platform. Owner rule: customers
// must never see provider separation — two providers' Facebook
// services sit in the SAME Facebook section/category. Providers name
// the same category differently ("Facebook Followers",
// "Facebook - Followers", "FB Followers", "followers"), so the
// platform name/aliases are stripped from the front and the rest is
// normalised (case, separators, singular/plural service types).
// Per-category markups set on an old variant name are inherited by
// the canonical category at import (see importServices).
const CATEGORY_SINGULARS = {
  follower: 'Followers', like: 'Likes', view: 'Views',
  subscriber: 'Subscribers', member: 'Members', comment: 'Comments',
  share: 'Shares', play: 'Plays', stream: 'Streams', vote: 'Votes',
  reaction: 'Reactions', review: 'Reviews', save: 'Saves',
  repost: 'Reposts', retweet: 'Retweets', upvote: 'Upvotes',
  downvote: 'Downvotes', collector: 'Collectors',
};
function cleanCategory(category, platform, provider) {
  let c = stripProviderNames(category, provider).trim();
  if (!c) return 'General';
  c = c.replace(/^[^a-z0-9]+/i, '').replace(/\s*[|~»>•]\s*/g, ' - ');
  const hint = PLATFORM_HINTS.find(([p]) => p === platform);
  const aliases = [...new Set([
    platform.toLowerCase(), platform.split(' ')[0].toLowerCase(),
    ...(hint ? hint[1] : []),
  ])].sort((a, b) => b.length - a.length);
  // Strip the platform name/alias wherever the provider put it
  // ("FB Premium", "Facebook Premium", "Premium FB Followers" and
  // "Premium Facebook Followers" are one category), only when
  // something real remains after it.
  for (const alias of aliases) {
    const phrase = alias.split(/[^a-z0-9]+/).filter(Boolean).map(escapeRe).join('[\\s._-]*');
    const rest = c.replace(new RegExp(`(?<![a-z0-9])${phrase}(?![a-z0-9])`, 'gi'), ' ')
      .replace(/\s+/g, ' ').replace(/^[\s\-–—|:•/>]+|[\s\-–—|:•/>]+$/g, '').trim();
    if (rest) c = rest;
    else if (c.toLowerCase() === alias) { c = 'General'; break; }
  }
  // Normalise separators/case so spelling variants merge.
  c = c.replace(/\s*[-–—]\s*/g, ' - ').replace(/\s+/g, ' ').trim();
  c = c.split(' ').map((w) => {
    if (w === '-') return w;
    const lower = w.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (CATEGORY_SINGULARS[lower] && /^[a-z]+$/i.test(w)) return CATEGORY_SINGULARS[lower];
    if (/^[A-Z]{2,4}$/.test(w) && ['USA', 'UK', 'UAE', 'HD', 'HQ', 'VIP', 'NFT', 'AI'].includes(w)) return w;
    return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
  }).join(' ');
  return c.trim() || 'General';
}

// Merge duplicate platform sections / categories already in the DB
// (casing or alias variants from older imports: DailyMotion vs
// DAILYMOTION, "FB Premium" vs "Facebook Premium"), inheriting a
// per-category profit % set under a variant label, and strip provider
// names out of stored service names. Runs at boot and on every import
// so existing shops self-heal without a manual cleanup.
function canonicalPlatformName(name) {
  const classified = classifyPlatform(name, '');
  return classified !== 'Other' ? classified : String(name || '').trim();
}
const platformKey = (name) => canonicalPlatformName(name).toLowerCase().replace(/[^a-z0-9]/g, '');
function mergeDuplicateSections() {
  let platformsMerged = 0, categoriesMerged = 0, namesCleaned = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    const providers = db.prepare('SELECT name, base_url FROM providers').all();
    // --- platforms ---
    const platGroups = new Map();
    for (const row of db.prepare('SELECT * FROM platforms ORDER BY sort, id').all()) {
      const key = platformKey(row.name);
      if (!platGroups.has(key)) platGroups.set(key, []);
      platGroups.get(key).push(row);
    }
    for (const rows of platGroups.values()) {
      const canonical = canonicalPlatformName(rows[0].name);
      const target = rows.find((r) => r.name === canonical) || rows[0];
      for (const row of rows) {
        if (row.id === target.id) continue;
        for (const cat of db.prepare('SELECT * FROM categories WHERE platform_id = ?').all(row.id)) {
          const clash = db.prepare('SELECT * FROM categories WHERE platform_id = ? AND name = ?').get(target.id, cat.name);
          if (clash) {
            if (clash.markup_pct == null && cat.markup_pct != null)
              db.prepare('UPDATE categories SET markup_pct = ? WHERE id = ?').run(cat.markup_pct, clash.id);
            db.prepare('UPDATE services SET category_id = ? WHERE category_id = ?').run(clash.id, cat.id);
            db.prepare('DELETE FROM categories WHERE id = ?').run(cat.id);
          } else {
            db.prepare('UPDATE categories SET platform_id = ? WHERE id = ?').run(target.id, cat.id);
          }
        }
        db.prepare('UPDATE services SET platform_id = ? WHERE platform_id = ?').run(target.id, row.id);
        db.prepare('DELETE FROM platforms WHERE id = ?').run(row.id);
        platformsMerged++;
      }
      if (target.name !== canonical)
        db.prepare('UPDATE platforms SET name = ? WHERE id = ?').run(canonical, target.id);
    }
    // --- categories within each platform ---
    for (const plat of db.prepare('SELECT * FROM platforms').all()) {
      const groups = new Map();
      for (const cat of db.prepare('SELECT * FROM categories WHERE platform_id = ? ORDER BY id').all(plat.id)) {
        const canonical = cleanCategory(cat.name, plat.name, providers);
        if (!groups.has(canonical)) groups.set(canonical, []);
        groups.get(canonical).push(cat);
      }
      for (const [canonical, rows] of groups) {
        const target = rows.find((r) => r.name === canonical) || rows[0];
        // Profit % set under a variant label applies to the merged
        // category; an explicit canonical-row % wins over variants.
        if (target.markup_pct == null) {
          const donor = rows.find((r) => r.id !== target.id && r.markup_pct != null);
          if (donor) db.prepare('UPDATE categories SET markup_pct = ? WHERE id = ?').run(donor.markup_pct, target.id);
        }
        for (const row of rows) {
          if (row.id === target.id) continue;
          db.prepare('UPDATE services SET category_id = ? WHERE category_id = ?').run(target.id, row.id);
          db.prepare('DELETE FROM categories WHERE id = ?').run(row.id);
          categoriesMerged++;
        }
        if (target.name !== canonical)
          db.prepare('UPDATE categories SET name = ? WHERE id = ?').run(canonical, target.id);
      }
    }
    // --- stored service names: no provider identity, ever ---
    const svcRows = db.prepare(`SELECT s.id, s.name, pr.name AS provider_name, pr.base_url,
        pl.name AS platform_name, c.name AS category_name
      FROM services s JOIN providers pr ON pr.id = s.provider_id
      JOIN platforms pl ON pl.id = s.platform_id JOIN categories c ON c.id = s.category_id`).all();
    for (const row of svcRows) {
      const cleaned = stripProviderNames(row.name, [{ name: row.provider_name, base_url: row.base_url }, ...providers])
        || `${row.platform_name} ${row.category_name} Service`;
      if (cleaned !== row.name) {
        db.prepare('UPDATE services SET name = ? WHERE id = ?').run(cleaned.slice(0, 300), row.id);
        namesCleaned++;
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw e;
  }
  return { platformsMerged, categoriesMerged, namesCleaned };
}

async function importServices(provider, opts = {}) {
  const list = await providerPost(provider, { action: 'services' }, opts);
  if (!Array.isArray(list)) throw new Error('Provider services reply was not a list');
  if (list.length > 20000) throw new Error('Provider returned an implausibly large service list — import stopped, catalogue unchanged');
  // An empty list is a provider glitch, not "delete my catalogue":
  // refuse it so a bad reply can never wipe the shop.
  if (!list.length) throw new Error('Provider returned no services — import stopped, catalogue unchanged');
  const getPlatform = db.prepare('SELECT id FROM platforms WHERE name = ?');
  // A platform the panel has never seen (provider just added Reddit /
  // Kick / anything) gets its section created on the spot, slotted
  // after the known networks and before "Other", so it appears in the
  // customer Choose-social-media grid with no manual step.
  const platformsCreated = [];
  const ensurePlatform = (name) => {
    let row = getPlatform.get(name)
      || db.prepare('SELECT * FROM platforms').all().find((r) => platformKey(r.name) === platformKey(name));
    if (row) return row;
    const maxSort = db.prepare("SELECT COALESCE(MAX(sort), 19) m FROM platforms WHERE name <> 'Other'").get().m;
    db.prepare('INSERT OR IGNORE INTO platforms (name, sort) VALUES (?, ?)').run(name, maxSort + 1);
    db.prepare("UPDATE platforms SET sort = ? WHERE name = 'Other'").run(maxSort + 2);
    row = getPlatform.get(name);
    if (row) platformsCreated.push(name);
    return row;
  };
  const insCategory = db.prepare('INSERT OR IGNORE INTO categories (platform_id, name) VALUES (?, ?)');
  const getCategory = db.prepare('SELECT id FROM categories WHERE platform_id = ? AND name = ?');
  const existing = db.prepare('SELECT id, removed, cost_usd_micro, name FROM services WHERE provider_id = ? AND provider_service_id = ?');
  const upsert = db.prepare(`
    INSERT INTO services (provider_id, provider_service_id, platform_id, category_id, name,
      cost_usd_micro, cost_raw, min_qty, max_qty, type, dripfeed, refill, cancel_supported, active)
    VALUES (@provider_id, @sid, @platform_id, @category_id, @name, @cost, @raw, @min, @max, @type, @drip, @refill, @cancel, 1)
    ON CONFLICT(provider_id, provider_service_id) DO UPDATE SET
      platform_id = excluded.platform_id, category_id = excluded.category_id, name = excluded.name,
      cost_usd_micro = excluded.cost_usd_micro, cost_raw = excluded.cost_raw, min_qty = excluded.min_qty,
      max_qty = excluded.max_qty, type = excluded.type, dripfeed = excluded.dripfeed,
      refill = excluded.refill, cancel_supported = excluded.cancel_supported,
      active = CASE WHEN services.removed = 1 THEN services.active ELSE 1 END
  `);
  let imported = 0, updated = 0, skippedRemoved = 0, skippedInvalid = 0, categoriesCreated = 0;
  let priceRises = 0, priceFalls = 0, priceUnchanged = 0;
  const priceChanges = [];
  const seenPlatforms = new Set();
  const seenSids = new Set();
  const before = db.prepare('SELECT COUNT(*) c FROM categories').get().c;
  // Pass 1 (async FX): validate + price every row. A duplicate service
  // ID in one reply is ignored after the first — a glitched second row
  // must not overwrite the real price. An invalid row does NOT count
  // as "seen", so a service whose rate turned garbage is deactivated
  // below instead of staying sellable at its stale price.
  const prepared = [];
  for (const s of list) {
    if (!s || typeof s !== 'object') { skippedInvalid++; continue; }
    const sid = String(s.service ?? s.id ?? '').trim();
    if (!sid || sid.length > 64) { skippedInvalid++; continue; }
    if (seenSids.has(sid)) { skippedInvalid++; continue; }
    const prev = existing.get(provider.id, sid);
    if (prev && prev.removed) { seenSids.add(sid); skippedRemoved++; continue; }
    const rate = parseFloat(s.rate);
    const minQty = parseInt(s.min, 10);
    const maxQty = parseInt(s.max, 10);
    if (!Number.isFinite(rate) || rate <= 0 || rate > 1e9
      || !Number.isSafeInteger(minQty) || minQty < 1
      || !Number.isSafeInteger(maxQty) || maxQty < minQty || maxQty > 100000000) { skippedInvalid++; continue; }
    let costUsd;
    try { costUsd = await toUsdMicro(rate, provider.currency || 'USD'); }
    catch (e) { throw new Error(`Provider currency ${provider.currency} cannot be converted: ${e.message}`); }
    if (!Number.isSafeInteger(costUsd) || costUsd <= 0) { skippedInvalid++; continue; }
    seenSids.add(sid);
    prepared.push({ s, sid, prev, costUsd, minQty, maxQty,
      platformName: classifyPlatform(s.category, s.name) });
  }
  if (!prepared.length && !skippedRemoved)
    throw new Error('Provider returned no valid services — import stopped, catalogue unchanged');
  // Pass 2 (sync, atomic): a crash mid-import can never leave a
  // half-updated catalogue.
  mergeDuplicateSections();
  // Strip EVERY known provider's name (not just the importing one):
  // a service named after an inactive/keyless provider must not leak
  // that provider or split its category until that provider syncs.
  const allProviders = [provider, ...db.prepare('SELECT name, base_url FROM providers').all()];
  let deactivated = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const { s, sid, prev, costUsd, minQty, maxQty, platformName } of prepared) {
      const platform = ensurePlatform(platformName) || ensurePlatform('Other');
      const catName = cleanCategory(s.category, platformName, allProviders);
      insCategory.run(platform.id, catName);
      const cat = getCategory.get(platform.id, catName);
      // Markup inheritance: a per-category % set on an old variant
      // name ("Facebook Followers") must follow its services into the
      // canonical category ("Followers"), never silently orphan.
      const catRow = db.prepare('SELECT markup_pct FROM categories WHERE id = ?').get(cat.id);
      if (catRow && catRow.markup_pct == null) {
        const donor = db.prepare('SELECT name, markup_pct FROM categories WHERE platform_id = ? AND id != ? AND markup_pct IS NOT NULL')
          .all(platform.id, cat.id)
          .find((r) => cleanCategory(r.name, platformName, allProviders) === catName);
        if (donor) db.prepare('UPDATE categories SET markup_pct = ? WHERE id = ?').run(donor.markup_pct, cat.id);
      }
      upsert.run({
        provider_id: provider.id, sid, platform_id: platform.id, category_id: cat.id,
        name: (stripProviderNames(s.name, allProviders) || `${platformName} ${catName} Service`).slice(0, 300),
        cost: costUsd, raw: String(s.rate ?? ''),
        min: minQty, max: maxQty,
        type: String(s.type || 'Default').slice(0, 60), drip: s.dripfeed ? 1 : 0,
        refill: s.refill ? 1 : 0, cancel: s.cancel ? 1 : 0,
      });
      if (prev) {
        updated++;
        if (costUsd > prev.cost_usd_micro) priceRises++;
        else if (costUsd < prev.cost_usd_micro) priceFalls++;
        else priceUnchanged++;
        if (costUsd !== prev.cost_usd_micro && priceChanges.length < 20) {
          priceChanges.push({
            providerServiceId: sid, name: stripProviderNames(s.name || prev.name, allProviders) || `Service ${sid}`,
            oldCostMicro: prev.cost_usd_micro, newCostMicro: costUsd,
            changePct: prev.cost_usd_micro > 0 ? Math.round(((costUsd - prev.cost_usd_micro) / prev.cost_usd_micro) * 1000) / 10 : null,
          });
        }
      } else imported++;
      seenPlatforms.add(platformName);
    }
    categoriesCreated = db.prepare('SELECT COUNT(*) c FROM categories').get().c - before;
    // Services this provider no longer lists (or now lists invalidly)
    // are deactivated, so a dropped platform leaves the customer grid
    // instead of selling dead services. Admin-removed stays removed.
    const liveRows = db.prepare('SELECT id, provider_service_id FROM services WHERE provider_id = ? AND active = 1 AND removed = 0').all(provider.id);
    const deactivate = db.prepare('UPDATE services SET active = 0 WHERE id = ?');
    for (const row of liveRows) {
      if (!seenSids.has(String(row.provider_service_id))) { deactivate.run(row.id); deactivated++; }
    }
    // Prune empty duplicate-variant categories left behind by
    // canonicalisation ("FB Followers" once its services moved to
    // "Followers") so Admin Prices never shows phantom duplicates.
    // A category holding any service (even removed/inactive, whose
    // history/pricing may matter) is never deleted.
    const emptyCats = db.prepare(`SELECT c.id, c.name, c.platform_id, pl.name AS platform_name
      FROM categories c JOIN platforms pl ON pl.id = c.platform_id
      WHERE NOT EXISTS (SELECT 1 FROM services s WHERE s.category_id = c.id)`).all();
    for (const c of emptyCats) {
      const canonical = cleanCategory(c.name, c.platform_name, allProviders);
      const dupe = db.prepare('SELECT id FROM categories WHERE platform_id = ? AND name = ? AND id != ?')
        .get(c.platform_id, canonical, c.id);
      if (dupe || canonical !== c.name)
        db.prepare('DELETE FROM categories WHERE id = ?').run(c.id);
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw e;
  }
  return {
    imported, updated, skippedRemoved, skippedInvalid, categoriesCreated,
    platformsCreated, deactivated, platforms: [...seenPlatforms], total: list.length,
    priceRises, priceFalls, priceUnchanged, priceChanges,
  };
}

module.exports = { PROVIDER_DIRECTORY, normaliseUrl, providerPost, providerBalance, importServices, classifyPlatform, cleanCategory, stripProviderNames, mergeDuplicateSections };
