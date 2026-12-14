'use strict';
// Panel-captured initial counts.
//
// Providers often report start_count as 0 (or never report it), so the
// customer sees "initial 0 -> delivered 10 -> final 10" on an account
// that really started at 5. Where the target's real count is public,
// PoloViral reads it itself immediately BEFORE dispatching the order
// upstream and stores it as the initial count; the provider's own
// start_count is kept separately (orders.provider_start_count) for
// admin dispute checks but never overwrites a captured count. When no
// exact public count can be read, this returns null and the provider's
// reported start_count fills the initial count exactly as before.
//
// Only exact counts are accepted: an abbreviated display value
// ("684M Followers", "46.8M subscribers", "2.82M views") is rejected
// rather than recorded as a rounded "initial" that would make
// initial + delivered = final wrong. TikTok's structured stats are
// the one exception: the platform itself rounds very large counts in
// that payload, and there is no exact public alternative.
//
// Safety: the order link is customer-supplied, so nothing here ever
// fetches it as given. Each platform parser extracts only a username /
// post id from the link and rebuilds a canonical URL on that
// platform's own host; redirects are followed manually and every hop
// must stay on the allowlist. Capture is best-effort with a hard time
// budget and never throws: a slow or blocked platform must not delay
// or fail a paid order.

// Bounded body read: a platform page answering with a gigantic body
// must never be buffered whole; over the cap reads as no count.
async function readResponseTextCapped(response, maxBytes) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    if (response.body) await response.body.cancel().catch(() => undefined);
    throw new Error('Response body too large');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error('Response body too large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(merged);
}

const CAPTURE_UA = "PoloViralBot/1.0 (+https://poloviral.com)";
const CAPTURE_BUDGET_MS = 7_000;
const MAX_PAGE_BYTES = 4_500_000;

const ALLOWED_HOSTS = new Set([
  "www.instagram.com", "instagram.com",
  "www.tiktok.com", "tiktok.com", "vt.tiktok.com", "vm.tiktok.com",
  "www.youtube.com", "youtube.com", "m.youtube.com", "youtu.be",
  "t.me", "telegram.me",
  "www.threads.net", "threads.net", "www.threads.com", "threads.com",
  "www.facebook.com", "facebook.com", "m.facebook.com",
  "cdn.syndication.twimg.com",
]);

async function fetchPublicPage(url, deadline, extraHeaders = {}) {
  let current = url;
  for (let hop = 0; hop <= 3; hop += 1) {
    const remaining = deadline - Date.now();
    if (remaining < 400) return null;
    let parsed;
    try {
      parsed = new URL(current);
    } catch {
      return null;
    }
    if (parsed.protocol !== "https:" || !ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) {
      return null;
    }
    let res;
    try {
      res = await fetch(current, {
        redirect: "manual",
        headers: {
          "User-Agent": CAPTURE_UA,
          Accept: "text/html,application/json;q=0.9,*/*;q=0.5",
          "Accept-Language": "en-US,en;q=0.9",
          ...extraHeaders,
        },
        signal: AbortSignal.timeout(remaining),
      });
    } catch {
      return null;
    }
    const location = res.headers.get("location");
    if ([301, 302, 303, 307, 308].includes(res.status) && location && hop < 3) {
      await res.body?.cancel().catch(() => undefined);
      try {
        current = new URL(location, current).toString();
      } catch {
        return null;
      }
      continue;
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    try {
      const text = await readResponseTextCapped(res, MAX_PAGE_BYTES);
      return { text, finalUrl: current };
    } catch {
      return null;
    }
  }
  return null;
}

// An exact displayed count: plain digits, optionally grouped with
// commas/spaces/dots ("5", "8,674", "8 968 350", "121,752,843").
// Abbreviated values carry a K/M/B suffix and are rejected by the
// callers' patterns before this is reached; a bare decimal ("46.8"
// with the suffix stripped by a sloppy pattern) must never parse as
// 468, so dot-grouping must be in threes.
function exactDisplayedCount(token) {
  const cleaned = token.trim();
  if (!/^\d+$/.test(cleaned)
    && !/^\d{1,3}(,\d{3})+$/.test(cleaned)
    && !/^\d{1,3}([ .]\d{3})+$/.test(cleaned)) {
    return null;
  }
  const value = Number(cleaned.replace(/[,\s.]/g, ""));
  return Number.isSafeInteger(value) && value >= 0 && value <= 1e15 ? value : null;
}

// "<count> <unit>" in page text, exact only: the pattern captures an
// abbreviation suffix when present so "684M Followers" is seen and
// rejected instead of matching "684".
function exactCountBeforeUnit(text, unitPattern) {
  const match = new RegExp(
    `([\\d][\\d,.\\s]*?\\d|\\d)\\s*([KMB])?\\s+(?:${unitPattern})\\b`,
    "i",
  ).exec(text);
  if (!match || match[2]) return null;
  return exactDisplayedCount(match[1] ?? "");
}

function ogDescription(html) {
  const match = /<meta[^>]+property="og:description"[^>]+content="([^"]*)"/i.exec(html)
    ?? /<meta[^>]+content="([^"]*)"[^>]+property="og:description"/i.exec(html);
  if (!match) return null;
  return (match[1] ?? "")
    .replace(/&#0?64;/g, "@")
    .replace(/&#x2022;/gi, "•")
    .replace(/&#xb7;/gi, "·")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'");
}

// Parse the customer's link without trusting it: returns the URL when
// it is (or plainly abbreviates) a web link, plus the bare handle when
// they pasted just a username / @handle.
function parseOrderLink(link) {
  const trimmed = link.trim();
  const handleMatch = /^@?([A-Za-z0-9._]{1,64})$/.exec(trimmed);
  // No slash and no scheme: a bare username/@handle (dots included —
  // Instagram/TikTok usernames use them), not a domain.
  if (handleMatch && !trimmed.includes("/")) {
    return { url: null, handle: handleMatch[1] ?? null };
  }
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `https://${trimmed.replace(/^\/+/, "")}`;
  try {
    return { url: new URL(withScheme), handle: null };
  } catch {
    return { url: null, handle: handleMatch?.[1] ?? null };
  }
}

function pathSegments(url) {
  return url.pathname.split("/").map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  }).filter(Boolean);
}

const PROFILE_KINDS = new Set([
  "Followers", "Profile Followers", "Page Followers",
  "Subscribers", "Members", "Channel Members", "Group Members",
]);
const VIEW_KINDS = new Set(["Views", "Reels Views", "Post Views"]);
const LIKE_KINDS = new Set(["Likes", "Post Likes"]);

// ---- Instagram ------------------------------------------------------
// Followers: the web profile endpoint carries the exact count when it
// answers; the public profile page's og:description ("5 Followers,
// 46 Following, 7 Posts") is exact for smaller accounts and
// abbreviated for large ones (rejected). Post/reel likes and comments
// come from the post page og:description ("123 likes, 4 comments -
// ..."), exact only. Reel/story views are not public, so view orders
// fall back to the provider's start_count.
async function captureInstagram(kind, link, deadline) {
  const { url, handle } = parseOrderLink(link);
  const segments = url ? pathSegments(url) : [];
  const host = url?.hostname.toLowerCase() ?? "";
  const onInstagram = !url || host === "www.instagram.com" || host === "instagram.com";
  if (!onInstagram) return null;
  const postKinds = new Set(["p", "reel", "reels", "tv"]);
  const isPost = segments.length >= 2 && postKinds.has((segments[0] ?? "").toLowerCase());
  if (PROFILE_KINDS.has(kind)) {
    const username = handle
      ?? (segments.length === 1 && !postKinds.has((segments[0] ?? "").toLowerCase())
        && !["stories", "explore", "accounts", "direct"].includes((segments[0] ?? "").toLowerCase())
        ? segments[0]
        : null);
    if (!username || !/^[A-Za-z0-9._]{1,30}$/.test(username)) return null;
    // Both sources in parallel under the same deadline: the API
    // payload is exact at any size but often rate-limited; the
    // profile page og:description is exact for smaller accounts.
    // Prefer the API value, fall back to the page.
    const [api, page] = await Promise.all([
      fetchPublicPage(
        `https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`,
        deadline,
        { "x-ig-app-id": "936619743392459" },
      ),
      fetchPublicPage(
        `https://www.instagram.com/${encodeURIComponent(username)}/`, deadline,
      ),
    ]);
    if (api) {
      try {
        const data = JSON.parse(api.text);
        const count = data.data?.user?.edge_followed_by?.count;
        if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) {
          return count;
        }
      } catch { /* fall through to the profile page */ }
    }
    const description = page ? ogDescription(page.text) : null;
    return description ? exactCountBeforeUnit(description, "followers?") : null;
  }
  if ((LIKE_KINDS.has(kind) || kind === "Comments") && isPost) {
    const code = segments[1] ?? "";
    if (!/^[A-Za-z0-9_-]{5,30}$/.test(code)) return null;
    const page = await fetchPublicPage(
      `https://www.instagram.com/p/${encodeURIComponent(code)}/`, deadline,
    );
    const description = page ? ogDescription(page.text) : null;
    if (!description) return null;
    return exactCountBeforeUnit(
      description, LIKE_KINDS.has(kind) ? "likes?" : "comments?",
    );
  }
  return null;
}

// ---- TikTok ---------------------------------------------------------
// Profile and video pages embed a rehydration JSON payload with the
// structured stats (followerCount / playCount / diggCount /
// shareCount / commentCount / collectCount). Short links
// (vt.tiktok.com/...) redirect to the canonical video URL; the final
// URL decides whether the payload is a profile or a video.
async function captureTikTok(kind, link, deadline) {
  const { url, handle } = parseOrderLink(link);
  const host = url?.hostname.toLowerCase() ?? "";
  const onTikTok = !url
    || ["www.tiktok.com", "tiktok.com", "vt.tiktok.com", "vm.tiktok.com"].includes(host);
  if (!onTikTok) return null;
  const segments = url ? pathSegments(url) : [];
  let target = null;
  if (handle) {
    target = `https://www.tiktok.com/@${encodeURIComponent(handle)}`;
  } else if (url && (host === "vt.tiktok.com" || host === "vm.tiktok.com"
    || (segments[0] ?? "").toLowerCase() === "t")) {
    // Short link: fetch as given (host is allowlisted) and let the
    // redirect land on the canonical profile/video URL.
    target = url.toString();
  } else if (segments.length >= 1 && (segments[0] ?? "").startsWith("@")) {
    const user = (segments[0] ?? "").slice(1);
    if (!/^[A-Za-z0-9._]{1,30}$/.test(user)) return null;
    if (segments.length >= 3 && (segments[1] ?? "").toLowerCase() === "video"
      && /^\d{5,25}$/.test(segments[2] ?? "")) {
      target = `https://www.tiktok.com/@${encodeURIComponent(user)}/video/${segments[2]}`;
    } else if (segments.length === 1) {
      target = `https://www.tiktok.com/@${encodeURIComponent(user)}`;
    }
  }
  if (!target) return null;
  const page = await fetchPublicPage(target, deadline);
  if (!page) return null;
  const script = /<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application\/json">([\s\S]*?)<\/script>/
    .exec(page.text);
  if (!script) return null;
  let scope;
  try {
    const data = JSON.parse(script[1] ?? "{}");
    scope = data["__DEFAULT_SCOPE__"] ?? {};
  } catch {
    return null;
  }
  const stat = (stats, field) => {
    if (!stats || typeof stats !== "object") return null;
    const raw = stats[field];
    const value = typeof raw === "number" ? raw
      : typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw)
        : NaN;
    return Number.isSafeInteger(value) && value >= 0 && value <= 1e15 ? value : null;
  };
  if (PROFILE_KINDS.has(kind)) {
    const detail = scope["webapp.user-detail"];
    return stat(detail?.userInfo?.stats, "followerCount");
  }
  const field = VIEW_KINDS.has(kind) ? "playCount"
    : LIKE_KINDS.has(kind) ? "diggCount"
      : kind === "Shares" ? "shareCount"
        : kind === "Comments" ? "commentCount"
          : kind === "Saves" ? "collectCount"
            : null;
  if (!field) return null;
  const detail = scope["webapp.video-detail"];
  return stat(detail?.itemInfo?.itemStruct?.stats, field);
}

// ---- YouTube --------------------------------------------------------
// Video/shorts pages carry exact viewCount and likeCount. Channel
// subscriber counts are only displayed abbreviated above ~1K
// ("46.8M subscribers"), so only an exact displayed value (small
// channels) is accepted.
async function captureYouTube(kind, link, deadline) {
  const { url, handle } = parseOrderLink(link);
  const host = url?.hostname.toLowerCase() ?? "";
  const onYouTube = !url
    || ["www.youtube.com", "youtube.com", "m.youtube.com", "youtu.be"].includes(host);
  if (!onYouTube) return null;
  const segments = url ? pathSegments(url) : [];
  if (PROFILE_KINDS.has(kind)) {
    let channelPath = null;
    let channelHandle = handle;
    if (handle) {
      channelPath = `/@${encodeURIComponent(handle)}`;
    } else if (segments.length >= 1 && (segments[0] ?? "").startsWith("@")) {
      channelHandle = (segments[0] ?? "").slice(1);
      channelPath = `/@${encodeURIComponent(channelHandle)}`;
    } else if (segments.length >= 2
      && ["channel", "c", "user"].includes((segments[0] ?? "").toLowerCase())
      && /^[A-Za-z0-9._-]{1,64}$/.test(segments[1] ?? "")) {
      channelPath = `/${(segments[0] ?? "").toLowerCase()}/${encodeURIComponent(segments[1] ?? "")}`;
    }
    if (!channelPath) return null;
    const page = await fetchPublicPage(`https://www.youtube.com${channelPath}`, deadline);
    if (!page) return null;
    if (!channelHandle) {
      const vanity = /"vanityChannelUrl":"[^"]*\/@([A-Za-z0-9._-]+)"/.exec(page.text);
      channelHandle = vanity?.[1] ?? null;
    }
    if (!channelHandle) return null;
    const escaped = channelHandle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const subtitle = new RegExp(
      `@${escaped}[^"]{0,40}?([\\d][\\d,.]*?\\d|\\d)\\s*([KMB])?\\s+subscribers\\b`,
      "i",
    ).exec(page.text);
    if (!subtitle || subtitle[2]) return null;
    return exactDisplayedCount(subtitle[1] ?? "");
  }
  if (VIEW_KINDS.has(kind) || LIKE_KINDS.has(kind)) {
    let videoId = null;
    if (url && host === "youtu.be" && segments.length >= 1) {
      videoId = segments[0] ?? null;
    } else if (url && (segments[0] ?? "").toLowerCase() === "watch") {
      videoId = url.searchParams.get("v");
    } else if (segments.length >= 2
      && ["shorts", "live", "embed", "v"].includes((segments[0] ?? "").toLowerCase())) {
      videoId = segments[1] ?? null;
    }
    if (!videoId || !/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) return null;
    const page = await fetchPublicPage(
      `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`, deadline,
    );
    if (!page) return null;
    const field = VIEW_KINDS.has(kind) ? "viewCount" : "likeCount";
    const match = new RegExp(`"${field}":"(\\d+)"`).exec(page.text);
    if (!match) return null;
    const value = Number(match[1]);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  return null;
}

// ---- Telegram -------------------------------------------------------
// The public channel/group page shows the exact member count
// ("8 968 350 subscribers"); a post's embed page shows its view count
// (exact only — abbreviated "2.82M" is rejected).
async function captureTelegram(kind, link, deadline) {
  const { url, handle } = parseOrderLink(link);
  const host = url?.hostname.toLowerCase() ?? "";
  const onTelegram = !url || host === "t.me" || host === "telegram.me";
  if (!onTelegram) return null;
  const segments = url ? pathSegments(url) : [];
  const name = handle ?? segments[0] ?? null;
  if (!name || !/^[A-Za-z0-9_]{3,64}$/.test(name)) return null;
  if (PROFILE_KINDS.has(kind)) {
    const page = await fetchPublicPage(`https://t.me/${encodeURIComponent(name)}`, deadline);
    if (!page) return null;
    const extra = /tgme_page_extra">([^<]+)</.exec(page.text);
    if (!extra) return null;
    return exactCountBeforeUnit(extra[1] ?? "", "subscribers?|members?");
  }
  if (VIEW_KINDS.has(kind) && segments.length >= 2 && /^\d{1,12}$/.test(segments[1] ?? "")) {
    const page = await fetchPublicPage(
      `https://t.me/${encodeURIComponent(name)}/${segments[1]}?embed=1`, deadline,
    );
    if (!page) return null;
    const views = /tgme_widget_message_views">([^<]+)</.exec(page.text);
    if (!views) return null;
    return exactDisplayedCount((views[1] ?? "").trim());
  }
  return null;
}

// ---- Threads / Facebook ---------------------------------------------
// Both publish the follower count in the profile page's
// og:description. Facebook's is exact ("121,752,843 followers");
// Threads abbreviates large accounts (rejected, exact only).
async function captureOgFollowers(platform, link, deadline) {
  const { url, handle } = parseOrderLink(link);
  const host = url?.hostname.toLowerCase() ?? "";
  const segments = url ? pathSegments(url) : [];
  let target = null;
  if (platform === "threads") {
    const onThreads = !url
      || ["www.threads.net", "threads.net", "www.threads.com", "threads.com"].includes(host);
    if (!onThreads) return null;
    const user = handle
      ?? ((segments[0] ?? "").startsWith("@") ? (segments[0] ?? "").slice(1) : null);
    if (!user || !/^[A-Za-z0-9._]{1,30}$/.test(user)) return null;
    target = `https://www.threads.com/@${encodeURIComponent(user)}`;
  } else {
    const onFacebook = !url
      || ["www.facebook.com", "facebook.com", "m.facebook.com"].includes(host);
    if (!onFacebook) return null;
    const reserved = new Set([
      "watch", "reel", "reels", "groups", "events", "marketplace",
      "profile.php", "people", "pages", "photo", "video", "story.php",
    ]);
    const user = handle
      ?? (segments.length === 1 && !reserved.has((segments[0] ?? "").toLowerCase())
        ? segments[0]
        : null);
    if (!user || !/^[A-Za-z0-9._-]{1,64}$/.test(user)) return null;
    target = `https://www.facebook.com/${encodeURIComponent(user)}`;
  }
  const page = await fetchPublicPage(target, deadline);
  const description = page ? ogDescription(page.text) : null;
  return description ? exactCountBeforeUnit(description, "followers?") : null;
}

// ---- X --------------------------------------------------------------
// The public syndication payload for a post carries exact like and
// reply counts. Follower and view counts are not public this way, so
// those orders fall back to the provider.
async function captureX(kind, link, deadline) {
  if (!LIKE_KINDS.has(kind) && kind !== "Comments") return null;
  const { url } = parseOrderLink(link);
  if (!url) return null;
  const host = url.hostname.toLowerCase();
  if (!["x.com", "www.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com"]
    .includes(host)) {
    return null;
  }
  const segments = pathSegments(url);
  const statusAt = segments.findIndex((part) => part.toLowerCase() === "status");
  const id = statusAt >= 0 ? segments[statusAt + 1] ?? "" : "";
  if (!/^\d{1,25}$/.test(id)) return null;
  const page = await fetchPublicPage(
    `https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=a`, deadline,
  );
  if (!page) return null;
  try {
    const data = JSON.parse(page.text);
    const raw = LIKE_KINDS.has(kind) ? data.favorite_count : data.conversation_count;
    return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  } catch {
    return null;
  }
}

// Canonical service kinds, same patterns as the website copy: the
// kind decides which public count an order's initial count is.
const KIND_PATTERNS = [
  [/live (stream )?views?|live viewers?/i, 'LIVE Views'],
  [/story views?/i, 'Story Views'],
  [/reels? views?/i, 'Reels Views'],
  [/post views?/i, 'Post Views'],
  [/channel members?/i, 'Channel Members'],
  [/channel reactions?/i, 'Channel Reactions'],
  [/group members?/i, 'Group Members'],
  [/profile followers?/i, 'Profile Followers'],
  [/page followers?/i, 'Page Followers'],
  [/post likes?/i, 'Post Likes'],
  [/watch (time|hours?)/i, 'Watch Hours'],
  [/followers?/i, 'Followers'],
  [/subscribers?/i, 'Subscribers'],
  [/members?/i, 'Members'],
  [/likes?/i, 'Likes'],
  [/views?/i, 'Views'],
  [/shares?/i, 'Shares'],
  [/saves?|bookmarks?/i, 'Saves'],
  [/comments?/i, 'Comments'],
  [/reactions?/i, 'Reactions'],
  [/streams?/i, 'Streams'],
  [/plays?/i, 'Plays'],
  [/retweets?|reposts?/i, 'Reposts'],
  [/mentions?/i, 'Mentions'],
  [/votes?/i, 'Votes'],
  [/numbers?/i, 'Numbers'],
];

function kindInText(text) {
  let best = null;
  for (const [pattern, kind] of KIND_PATTERNS) {
    const match = pattern.exec(String(text || ''));
    if (!match) continue;
    const candidate = { index: match.index, length: match[0].length, kind };
    if (!best || candidate.index < best.index
      || (candidate.index === best.index && candidate.length > best.length)) {
      best = candidate;
    }
  }
  return best ? best.kind : null;
}

// Read the target's real current count for this service kind, or null
// when the platform/kind/link combination has no exact public count
// (WhatsApp channels, Spotify streams, story/live views, private
// accounts, blocked fetches, ...). Never throws.
async function captureInitialCount({ platform, kind, link }) {
  if (!kind) return null;
  const deadline = Date.now() + CAPTURE_BUDGET_MS;
  try {
    switch (String(platform || '').trim().toLowerCase()) {
      case 'instagram':
        return await captureInstagram(kind, link, deadline);
      case 'tiktok':
        return await captureTikTok(kind, link, deadline);
      case 'youtube':
        return await captureYouTube(kind, link, deadline);
      case 'telegram':
        return await captureTelegram(kind, link, deadline);
      case 'threads':
        return PROFILE_KINDS.has(kind)
          ? await captureOgFollowers('threads', link, deadline)
          : null;
      case 'facebook':
        return PROFILE_KINDS.has(kind)
          ? await captureOgFollowers('facebook', link, deadline)
          : null;
      case 'x':
      case 'twitter':
      case 'twitter (x)':
        return await captureX(kind, link, deadline);
      default:
        return null;
    }
  } catch (_) {
    return null;
  }
}

module.exports = { captureInitialCount, kindInText, exactDisplayedCount };
