'use strict';
/* PoloViral standalone frontend — hash-routed SPA talking to /api/*. */

/* Automatic motion mode (owner request 2026-12-11): full neon flicker
   and glow when the network is good, steady glow when it is slow, so a
   weak connection never makes the page feel frozen. Sets
   data-pv-motion="full|steady" on <html>; styles.css keys the steady
   rules off it. Live in both directions, no reload.
   Owner follow-up ("Its too slow while watching the network"): the
   Network Information estimate alone was not enough — on a throttled
   4-9 KB/s link Chrome can still report effectiveType "4g". The
   watcher now also believes two measured signals, both cheap and
   self-limiting (no polling, no permanent rAF loop):
   1. Real throughput of transfers already made (bundle/catalogue):
      a large transfer that arrived slowly locks steady until the
      connection changes and a later transfer proves fast.
   2. A short frame-rate sample after load and after each upgrade:
      a device that cannot hold ~30fps with animations running drops
      to steady for 10 minutes whatever the network claims.
   Browsers without the API keep full animation unless a measured
   signal says steady; prefers-reduced-motion still wins. */
(function installNetworkMotion() {
  const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  let mode = null;
  let upgradeTimer;
  let measuredSlow = false;
  let connectionChangedSinceSlow = false;
  let fpsLockUntil = 0;
  let fpsSampling = false;
  let lastDropAt = 0; // anti-flap dwell, see website network-motion.ts
  function evaluateEstimate(current) {
    if (!navigator.onLine) return 'steady';
    if (!conn) return current || 'full';
    if (conn.saveData) return 'steady';
    const eff = conn.effectiveType || '';
    const downlink = conn.downlink || 0; // estimated Mbps
    const rtt = conn.rtt || 0; // estimated ms
    if (eff === 'slow-2g' || eff === '2g') return 'steady';
    if (downlink > 0 && downlink < 0.5) return 'steady';
    if (rtt >= 900) return 'steady';
    if (eff === '4g' && (downlink === 0 || downlink >= 1) && rtt < 600) return 'full';
    if (current) return current;
    return downlink >= 0.75 ? 'full' : 'steady';
  }
  function lockedSteady() { return measuredSlow || Date.now() < fpsLockUntil; }
  function apply(next) {
    if (next === mode) return;
    if (next === 'steady' && mode === 'full') lastDropAt = Date.now();
    mode = next;
    document.documentElement.dataset.pvMotion = next;
    if (next === 'full') sampleFrameRate();
  }
  function check() {
    if (lockedSteady() || evaluateEstimate(mode) === 'steady') {
      if (upgradeTimer !== undefined) { clearTimeout(upgradeTimer); upgradeTimer = undefined; }
      apply('steady');
      return;
    }
    if (mode === 'full' || mode === null) { apply('full'); return; }
    if (upgradeTimer !== undefined) return;
    const dwellMs = Math.max(1500, 10000 - (Date.now() - lastDropAt));
    upgradeTimer = setTimeout(() => {
      upgradeTimer = undefined;
      if (!lockedSteady() && evaluateEstimate(mode) === 'full') apply('full');
    }, dwellMs);
  }
  // Each transfer judged once: the slow bundle download that locked
  // steady stays in the timing buffer all session and must not veto
  // recovery when a later catalogue fetch arrives fast.
  const judgedTransfers = new WeakSet();
  function measuredThroughputKBs() {
    try {
      const entries = performance.getEntriesByType('resource');
      const nav = performance.getEntriesByType('navigation')[0];
      let slowest = null, fastest = null;
      for (const entry of nav ? [nav, ...entries] : entries) {
        if (judgedTransfers.has(entry)) continue;
        const bytes = entry.transferSize || 0;
        const start = entry.responseStart > 0 ? entry.responseStart : entry.startTime;
        const seconds = (entry.responseEnd - start) / 1000;
        if (bytes < 40000 || seconds < 0.25) continue;
        judgedTransfers.add(entry);
        const kbs = bytes / 1024 / seconds;
        if (slowest === null || kbs < slowest) slowest = kbs;
        if (fastest === null || kbs > fastest) fastest = kbs;
      }
      return slowest === null ? null : { slowest, fastest };
    } catch (_) { return null; }
  }
  function checkMeasured() {
    const measured = measuredThroughputKBs();
    if (measured === null) return;
    if (measured.slowest < 60) {
      if (!measuredSlow) { measuredSlow = true; connectionChangedSinceSlow = false; }
    } else if (measured.fastest >= 250 && connectionChangedSinceSlow) {
      measuredSlow = false;
      connectionChangedSinceSlow = false;
    }
    check();
  }
  function sampleFrameRate() {
    if (fpsSampling || typeof requestAnimationFrame !== 'function') return;
    fpsSampling = true;
    let frames = 0, longFrames = 0, totalMs = 0, last = null, started = null;
    const tick = (now) => {
      if (mode !== 'full' || document.hidden) { fpsSampling = false; return; }
      if (started === null) started = now;
      if (last !== null) {
        const delta = now - last;
        if (delta < 1000) {
          frames += 1;
          totalMs += delta;
          if (delta > 50) longFrames += 1;
        }
      }
      last = now;
      if (now - started < 2500) { requestAnimationFrame(tick); return; }
      fpsSampling = false;
      if (frames < 40) return;
      if (totalMs / frames > 36 || longFrames / frames > 0.25) {
        fpsLockUntil = Date.now() + 10 * 60 * 1000;
        check();
        setTimeout(check, 10 * 60 * 1000 + 1000);
      }
    };
    setTimeout(() => requestAnimationFrame(tick), 800);
  }
  check();
  checkMeasured();
  setTimeout(checkMeasured, 4000);
  if (conn && conn.addEventListener) conn.addEventListener('change', () => {
    if (measuredSlow) {
      connectionChangedSinceSlow = true;
      setTimeout(() => {
        if (measuredSlow && connectionChangedSinceSlow
          && evaluateEstimate('steady') === 'full') {
          measuredSlow = false;
          connectionChangedSinceSlow = false;
          check();
        }
      }, 20000);
    }
    check();
    setTimeout(checkMeasured, 4000);
  });
  window.addEventListener('online', check);
  window.addEventListener('offline', check);
})();
const app = document.getElementById('app');
const toastEl = document.getElementById('toast');
let ME = null;
let CONFIG = { countries: [], googleEnabled: false, emailConfigured: false };
const PANEL_SLUG = (() => { const m = /^\/panel\/([a-z0-9-]+)/.exec(location.pathname);
  return m ? m[1] : (new URLSearchParams(location.search).get('panel') || ''); })();
const panelBrand = () => CONFIG.panel || null;
const brandName = () => panelBrand() ? panelBrand().name : 'PoloViral';
const brandLogo = () => panelBrand() && panelBrand().logoUrl ? panelBrand().logoUrl : '/logo.jpg';

// ---- Reseller CTA (prominent before + after signup) ----
// Main panel only: tenant storefronts never advertise child panels,
// and staff/mini login-as sessions never see the offer. Existing
// resellers get the Manage wording instead of Become everywhere.
const ownedPanels = () => (ME && Array.isArray(ME.ownedPanels) ? ME.ownedPanels : []);
const hasOwnedPanel = () => ownedPanels().length > 0;
// Shop preview vs Home/dashboard are different places and must never
// blur together (owner report: tapping SHOP landed on the customer
// landing with Home lit, instead of the orders/wallet user UI).
// - Home (signed-in customer/reseller) = clean dashboard sections.
// - Preview shop = the tenant storefront exactly as a guest/customer
//   sees it, opened by the panel owner (or main admin) whose account
//   belongs to the MAIN panel, not to that tenant. It carries a
//   banner + Back to panel admin, no wallet/account, ordering off.
// - A session from another panel browsing here is a foreign session:
//   guest browsing only, never that account's dashboard/wallet here.
const effectivePanelSlug = () => (panelBrand() && panelBrand().slug) || PANEL_SLUG || '';
function shopPreview() {
  const slug = effectivePanelSlug();
  if (!ME || !slug || ME.panelId) return null;
  const owned = ownedPanels().find((x) => x.slug === slug);
  if (owned) return { kind: 'owner', slug, name: owned.name || brandName() };
  if (ME.role === 'admin') return { kind: 'admin', slug, name: brandName() };
  return null;
}
function foreignPanelSession() {
  if (!ME || shopPreview()) return false;
  const slug = effectivePanelSlug();
  if (!slug) return !!ME.panelId; // tenant account on the main panel
  const brand = panelBrand();
  if (brand && brand.id) return Number(ME.panelId || 0) !== Number(brand.id);
  // Unresolved tenant slug: a tenant account may belong to it; a main
  // account that does not own it is foreign here.
  return !ME.panelId;
}
const browsingAsGuest = () => !ME || !!shopPreview() || foreignPanelSession();
const accountSession = () => !!ME && !shopPreview() && !foreignPanelSession();
// Main-admin persona: Ian sells the services — he is not a customer
// or reseller of his own panel. Every chrome/route decision for him
// keys off this, so customer dashboard, wallet, New-order services
// and Manage-my-panel can never leak into his admin screens.
// (Log-in-as is a customer session, shop preview is guest browsing:
// neither is the admin persona.)
const isMainAdminPersona = () => !!(ME && ME.role === 'admin' && accountSession() && !ME.impersonated);
const isPathTenant = () => /^\/panel\/[a-z0-9-]+/.test(location.pathname);
function panelAdminBackHref(slug) {
  const target = `#/panel-admin${slug ? `?slug=${encodeURIComponent(slug)}` : ''}`;
  // Path tenants (/panel/<slug>) share the main host: root path leaves
  // the tenant path so panel admin/dashboard are the main-panel ones.
  // Subdomain/custom-domain tenants keep the same host, where panel
  // admin resolves from the host itself.
  return isPathTenant() ? `/${target}` : target;
}
function backToPoloViralHref() {
  const home = signedInHomeHash();
  return isPathTenant() ? '/' + home : home;
}
function mainDashboardHref() {
  // Only path tenants share a host with the main dashboard. On a
  // tenant subdomain/custom domain there is no honest main-dashboard
  // link from here — Back to panel admin is the way back.
  return isPathTenant() ? '/#/dashboard' : '';
}
const previewShopHref = (slug) => `/panel/${encodeURIComponent(slug)}/#/?preview=1`;
function shopPreviewBannerHtml() {
  const preview = shopPreview();
  if (preview) {
    const dash = mainDashboardHref();
    return `<section class="shop-preview-banner" role="note" aria-label="Shop preview">
      <span><b>Previewing ${esc(preview.name)} shop</b> — this is what your customers see. You are not signed in as a customer here, so ordering is off in preview. Your orders and wallet live in your dashboard / panel admin, not on this page.</span>
      <span class="row"><a class="btn small lime" href="${panelAdminBackHref(preview.slug)}">← Back to panel admin</a>${dash ? `<a class="btn small" href="${dash}">My dashboard</a>` : ''}</span>
    </section>`;
  }
  if (foreignPanelSession()) {
    return `<section class="shop-preview-banner" role="note" aria-label="Different panel account">
      <span><b>You are signed in to a different panel.</b> You are browsing ${esc(brandName())} as a guest — that account's orders and wallet are not available here. Log out to sign in or order on this panel.</span>
      <span class="row"><button type="button" class="btn small lime" data-preview-logout>Log out</button></span>
    </section>`;
  }
  return '';
}
function wireShopPreviewBanner(root = document) {
  root.querySelectorAll('[data-preview-logout]').forEach((b) => { b.onclick = doLogout; });
}
function resellerCtaVisible() {
  // Tenant customer UI is the plain pre-reseller panel: no Become /
  // Manage panel offer on a tenant storefront (branded or unresolved
  // slug), for a tenant account, or in staff/mini login-as sessions.
  return !panelBrand() && !PANEL_SLUG && !impersonatedByMini()
    && !(ME && (ME.panelId || ME.role === 'admin' || ME.role === 'mini_admin' || ME.role === 'tenant_mini_admin'));
}
function resellerHref() {
  if (hasOwnedPanel()) return `#/panel-admin?slug=${encodeURIComponent(ownedPanels()[0].slug)}`;
  return ME ? '#/dashboard?tab=panel' : '#/signup?intent=reseller';
}
// Owner routing rule: the marketing/landing home is for guests/new
// visitors only. A signed-in customer or reseller's Home is the clean
// dashboard-section UI. Services live behind the left rail's first
// button, New, which opens the clean #/order platform flow without
// the landing hero, reseller pitch, proof or track card. Staff land
// in their admin sections.
function signedInHomeHash() {
  if (!ME) return '#/';
  if (ME.role === 'tenant_mini_admin') return '#/panel-admin';
  if (ME.role === 'admin' || ME.role === 'mini_admin') return '#/admin';
  return '#/dashboard';
}
const orderHash = () => accountSession() ? '#/order' : '#/';
function syncBrandHomeLink() {
  const el = document.getElementById('topBrandLink');
  // In shop preview the logo is the CUSTOMER shop home (landing);
  // everywhere else signed-in Home is the dashboard/admin UI.
  if (el) el.href = browsingAsGuest() ? '#/' : signedInHomeHash();
}
const BECOME_RESELLER_CTA = 'Become a reseller & earn — free';
const MANAGE_PANEL_CTA = 'Manage my panel & earn';
const resellerLabel = () => hasOwnedPanel() ? MANAGE_PANEL_CTA : BECOME_RESELLER_CTA;
const RESELLER_BENEFITS = [
  'Free panel — no creation fee, no rent',
  'Your own domain',
  'Your logo & colours',
  'Your payment processors',
  'Set your prices and earn your markup on every sale',
];
function resellerBenefitsHtml() {
  return `<ul class="reseller-benefits">${RESELLER_BENEFITS.map((b) => `<li>${b}</li>`).join('')}</ul>`;
}
function resellerHeroHtml() {
  if (!resellerCtaVisible()) return '';
  if (hasOwnedPanel()) {
    const p = ownedPanels()[0];
    return `<section class="reseller-hero reseller-manage" aria-label="${MANAGE_PANEL_CTA}">
      <div class="reseller-hero-copy"><p class="eyebrow">Your reseller panel</p>
      <h2>Manage <span data-no-i18n>${esc(p.name)}</span></h2>
      <p>Your panel is live at <b data-no-i18n>${esc(p.customDomain || p.subdomain || '')}</b>${p.suspended ? ' · <b class="status-Cancelled">Suspended</b>' : ''}. Keep your main wallet funded so orders dispatch.</p></div>
      <div class="reseller-hero-actions"><a class="btn lime reseller-cta" href="${resellerHref()}">${MANAGE_PANEL_CTA}</a>
      <a class="btn" href="${previewShopHref(p.slug)}" title="Preview your shop as customers see it">Preview shop</a></div></section>`;
  }
  return `<section class="reseller-hero" aria-label="${BECOME_RESELLER_CTA}">
    <div class="reseller-hero-copy"><p class="eyebrow">${BECOME_RESELLER_CTA}</p>
    <h2>Own your panel. Earn on every sale.</h2>
    <p>Create your own branded SMM panel free, connect your domain and payment processors, set your prices — and keep your markup.</p>
    ${resellerBenefitsHtml()}</div>
    <div class="reseller-hero-actions"><a class="btn lime reseller-cta" href="${resellerHref()}">${BECOME_RESELLER_CTA}</a>
    <small>${ME ? 'Takes a minute — no fee, no rent.' : 'Create your free account first, then your panel.'}</small></div></section>`;
}
function resellerSectionHtml() {
  if (!resellerCtaVisible() || hasOwnedPanel()) return '';
  return `<section class="card reseller-section" aria-label="How reselling works">
    <p class="eyebrow">${BECOME_RESELLER_CTA}</p><h2>Sell under your own brand</h2>
    <p class="muted">Your customers pay you through your own payment processors. Wholesale is deducted from your PoloViral wallet per order, and you keep the difference.</p>
    <ol class="reseller-steps">
      <li><b>Create your free account</b><span>Sign up in a minute.</span></li>
      <li><b>Create your free panel</b><span>Your name, logo and colours.</span></li>
      <li><b>Connect domain &amp; processors</b><span>Your domain, your payment methods.</span></li>
      <li><b>Set prices &amp; earn</b><span>Your markup on every sale.</span></li>
    </ol>${resellerBenefitsHtml()}
    <a class="btn lime reseller-cta" href="${resellerHref()}">${BECOME_RESELLER_CTA}</a></section>`;
}
function resellerDashboardCardHtml() {
  if (!resellerCtaVisible()) return '';
  if (hasOwnedPanel()) {
    const p = ownedPanels()[0];
    return `<section class="reseller-card reseller-manage" aria-label="${MANAGE_PANEL_CTA}">
      <div><p class="eyebrow">Your reseller panel</p><h3>Manage <span data-no-i18n>${esc(p.name)}</span></h3>
      <p class="muted"><span data-no-i18n>${esc(p.customDomain || p.subdomain || '')}</span>${p.suspended ? ' · Suspended' : ''} — orders, users, processors, domain and profit.</p></div>
      <span class="row"><a class="btn lime reseller-cta" href="${resellerHref()}">${MANAGE_PANEL_CTA}</a>
      <a class="btn" href="${previewShopHref(p.slug)}" title="Preview your shop as customers see it">Preview shop</a></span></section>`;
  }
  return `<section class="reseller-card" aria-label="${BECOME_RESELLER_CTA}">
    <div><p class="eyebrow">${BECOME_RESELLER_CTA}</p><h3>Own your panel. Earn on every sale.</h3>
    <p class="muted">Free panel with your domain, logo, colours and payment processors. Set your prices and keep your markup.</p></div>
    <button type="button" class="btn lime reseller-cta" data-tab="panel">${BECOME_RESELLER_CTA}</button></section>`;
}
function syncResellerTopLink() {
  const show = resellerCtaVisible();
  const el = document.getElementById('resellerLink');
  if (el) {
    el.classList.toggle('hidden', !show);
    if (show) { el.href = resellerHref(); el.textContent = resellerLabel(); }
  }
  const footer = document.getElementById('resellerFooter');
  const footerLink = document.getElementById('resellerFooterLink');
  const footerText = document.getElementById('resellerFooterText');
  if (footer) footer.classList.toggle('hidden', !show);
  if (show && footerLink) { footerLink.href = resellerHref(); footerLink.innerHTML = `<b>${resellerLabel()}</b>`; }
  if (show && footerText) footerText.textContent = hasOwnedPanel()
    ? ' — orders, users, processors, domain and profit.'
    : ' — create your own free panel with your domain, logo and payment processors, and earn your markup on every sale.';
}
function applyPanelBranding() {
  const b = panelBrand();
  // Favicon follows the current panel on every transition (child path
  // included): tenant logo when set, otherwise the root PoloViral
  // favicon — never a stale tenant icon back on the main panel.
  let f = document.querySelector('link[rel="icon"]');
  if (!f) { f = document.createElement('link'); f.rel = 'icon'; document.head.appendChild(f); }
  f.href = b && b.logoUrl ? b.logoUrl : '/favicon.png';
  if (!b) { document.title = 'PoloViral'; return; }
  document.title = b.name;
  document.documentElement.style.setProperty('--teal', b.colorPrimary);
  document.documentElement.style.setProperty('--lime', b.colorAccent);
  // Tenant storefront carries only the tenant's brand — top bar,
  // boot placeholder and footer included, never PoloViral's.
  const topLogo = document.getElementById('topBrandLogo');
  if (topLogo) { topLogo.src = brandLogo(); topLogo.alt = `${b.name} logo`; }
  const topName = document.getElementById('topBrandName');
  if (topName) topName.textContent = b.logoText || b.name;
  const footerLogo = document.getElementById('footerLogo');
  if (footerLogo) footerLogo.src = brandLogo();
  const footerText = document.getElementById('footerBrandText');
  if (footerText) footerText.textContent = `${b.name} — followers, likes, views and engagement for every platform, priced per 1,000 in your own currency.`;
  const boot = document.getElementById('bootBrand');
  if (boot) boot.textContent = `Loading ${b.name}…`;
  const bootReload = document.getElementById('bootReload');
  if (bootReload) bootReload.textContent = `Reload ${b.name}`;
}
// ---- Country/currency/language preferences: per panel + user ----
// Owner report (2026-12-13): changing currency to UGX while logged in
// as a Gitau customer left UGX showing after returning to Gregory.
// Cause: one global pv_country/pv_currency/pv_lang for every identity
// and panel on the device, with no restore on identity transitions.
// Now every preference lives under pv_pref:<scope>:<kind> where scope
// is guest:panel:<slug> / guest:host:<host> for guest browsing
// (including shop preview and foreign-session browsing, which are
// guest contexts) and user:<panelId>:<userId> for a signed-in account
// (the VIEWED account during login-as, the owner/admin/mini identity
// in panel-admin/Admin). Legacy global keys migrate to the guest
// scope only and are then removed, so existing devices self-heal:
// a signed-in account always starts from its own account country.
const guestPrefScope = () => {
  const slug = effectivePanelSlug();
  return slug ? `guest:panel:${slug}` : `guest:host:${location.hostname}`;
};
const userPrefScope = (u) => `user:${(u && u.panelId) || 0}:${u && u.id}`;
const prefKey = (scope, kind) => `pv_pref:${scope}:${kind}`;
function readPref(scope, kind) {
  try {
    const v = localStorage.getItem(prefKey(scope, kind));
    if (v != null) return v;
    if (scope.startsWith('guest:')) {
      const legacy = { country: 'pv_country', currency: 'pv_currency', lang: 'pv_lang' }[kind];
      if (legacy) return localStorage.getItem(legacy);
    }
  } catch (_) {}
  return null;
}
function writePref(scope, kind, value) {
  try { localStorage.setItem(prefKey(scope, kind), value); } catch (_) {}
}
let PREF_SCOPE = guestPrefScope();
let COUNTRY = readPref(PREF_SCOPE, 'country') || 'KE';
let CURRENCY = readPref(PREF_SCOPE, 'currency') || 'KES';
function currentPrefScope() {
  const h = location.hash.split('?')[0] || '#/';
  // Panel-admin/Admin are the staff/owner identity's own context even
  // on a tenant host where the storefront is a shop preview.
  if (ME && (h === '#/panel-admin' || h === '#/admin')) return userPrefScope(ME);
  if (ME && (accountSession() || ME.impersonated)) return userPrefScope(ME);
  return guestPrefScope();
}
// Restore the current identity's own country/currency/language.
// Called on every identity transition: boot, login, login-as, Return,
// logout, panel switch, and preview <-> panel-admin route changes.
function syncPreferenceScope() {
  const scope = currentPrefScope();
  PREF_SCOPE = scope;
  const savedCountry = readPref(scope, 'country');
  const savedCurrency = readPref(scope, 'currency');
  let code = null; let currency = null;
  if (ME && scope === userPrefScope(ME)) {
    if (ME.impersonated && savedCountry) {
      // Login-as country picks are local to the viewed account's
      // scope (the server refuses changing their account country);
      // they must never touch the actor's own preference.
      code = savedCountry; currency = savedCurrency;
    } else if (ME.country) {
      // Own sign-in: the account country is authoritative (it is what
      // checkout/pricing use), and it refreshes this user's scope.
      code = ME.country; currency = ME.currency;
    }
  }
  if (!code) { code = savedCountry || 'KE'; currency = savedCurrency; }
  const known = (CONFIG.countries || []).find((c) => c.code === code);
  if (CONFIG.countries && CONFIG.countries.length && !known) {
    code = (ME && scope === userPrefScope(ME) && ME.country) || 'KE';
    currency = null;
  }
  const entry = (CONFIG.countries || []).find((c) => c.code === code);
  COUNTRY = code;
  CURRENCY = (entry && entry.currency) || currency || (ME && ME.currency) || 'KES';
  writePref(scope, 'country', COUNTRY);
  writePref(scope, 'currency', CURRENCY);
  if (scope.startsWith('guest:')) {
    // Legacy globals have now migrated into the guest scope; remove
    // them so they can never be read as another identity's choice.
    try {
      localStorage.removeItem('pv_country');
      localStorage.removeItem('pv_currency');
      localStorage.removeItem('pv_lang');
    } catch (_) {}
  }
  const sel = document.getElementById('countrySelect');
  if (sel) sel.value = COUNTRY;
  if (window.PV_I18N && PV_I18N.setScope) PV_I18N.setScope(scope, COUNTRY);
  else if (window.PV_I18N) PV_I18N.onCountry(COUNTRY);
  return scope;
}
try { const _ref = new URLSearchParams(location.search).get('ref') || new URLSearchParams((location.hash.split('?')[1] || '')).get('ref');
  if (_ref && /^\d+$/.test(_ref)) localStorage.setItem('pv_ref', _ref); } catch (_) {}

// Copy that actually copies, everywhere the panel runs — with a
// manual fallback that can never dead-end (owner report 2026-12-13:
// "The copy buttons are not working now. When I try to copy the
// password for mini admin that action is not done").
//
// Why a plain navigator.clipboard.writeText() is not enough: inside
// an embedded frame (the owner opens the panel inside another app on
// his phone) the async Clipboard API is refused by the frame's
// permissions policy, and on plain-http / non-secure origins it does
// not exist at all. The legacy execCommand('copy') path still works
// in most of those places, but only when it runs synchronously in
// the tap, on a selected editable element — and some phone browsers
// refuse a readonly, near-invisible (1px / opacity) textarea while
// accepting an editable one, an <input>, or a contentEditable range.
// So every copy button tries, in order:
//   1. synchronous legacy copy via several element shapes,
//   2. the async Clipboard API (writeText, then ClipboardItem),
//   3. a manual-copy sheet: the exact text, pre-selected in a
//      readonly box, with "long-press the selected text and tap
//      Copy" instructions, Select all / Try copy again / Close.
// Success is only announced on a real copy; a refusal always lands
// on the sheet, never on a silent no-op or a toast the user cannot
// act on. This covers ALL copy buttons: mini-admin temporary
// password / sign-in details / sign-in link (main + child panels),
// referral link, API endpoint + key, order link + provider order
// ID, and every gateway/Google dashboard URL.
function legacyCopyAttempt(value, shape) {
  const prevFocus = document.activeElement;
  const prevSelection = (() => {
    try {
      const sel = window.getSelection && window.getSelection();
      return sel && sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
    } catch (_) { return null; }
  })();
  let el = null;
  try {
    if (shape === 'editable-div') {
      el = document.createElement('div');
      el.textContent = value;
      el.setAttribute('contenteditable', 'true');
    } else if (shape === 'input') {
      el = document.createElement('input');
      el.type = 'text';
      el.value = value;
    } else {
      el = document.createElement('textarea');
      el.value = value;
      if (shape === 'textarea-readonly') el.setAttribute('readonly', '');
      if (shape === 'textarea-editable') el.setAttribute('contenteditable', 'true');
    }
    el.setAttribute('aria-hidden', 'true');
    el.setAttribute('data-no-i18n', '');
    // On-screen but unobtrusive: some phone browsers refuse to copy
    // from a 1px / transparent / off-screen element. 16px font stops
    // iOS focus-zoom; position fixed stops the page jumping.
    el.style.position = 'fixed';
    el.style.left = '0';
    el.style.bottom = '0';
    el.style.width = '2em';
    el.style.height = '2em';
    el.style.padding = '0';
    el.style.border = 'none';
    el.style.outline = 'none';
    el.style.boxShadow = 'none';
    el.style.background = 'transparent';
    el.style.fontSize = '16px';
    document.body.appendChild(el);
    el.focus({ preventScroll: true });
    if (shape === 'editable-div') {
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } else {
      el.select();
      try { el.setSelectionRange(0, value.length); } catch (_) { /* select() already did it */ }
    }
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
    return !!ok;
  } catch (_) {
    return false;
  } finally {
    if (el) el.remove();
    try {
      const sel = window.getSelection && window.getSelection();
      if (sel) {
        sel.removeAllRanges();
        if (prevSelection) sel.addRange(prevSelection);
      }
    } catch (_) { /* selection restore is best-effort */ }
    try {
      if (prevFocus && prevFocus !== document.body && document.contains(prevFocus)) {
        prevFocus.focus({ preventScroll: true });
      }
    } catch (_) { /* focus restore is best-effort */ }
  }
}
async function copyToClipboard(value) {
  const text = value == null ? '' : String(value);
  if (!text) return false;
  // Synchronous legacy attempts first, while the tap's user
  // activation is still live (an awaited Clipboard API refusal can
  // consume it, after which execCommand is refused too).
  const shapes = ['textarea-readonly', 'textarea-editable'];
  if (!/[\r\n]/.test(text)) shapes.push('input');
  shapes.push('editable-div');
  for (const shape of shapes) {
    if (legacyCopyAttempt(text, shape)) return true;
  }
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_) { /* fall through to ClipboardItem */ }
  try {
    if (navigator.clipboard && navigator.clipboard.write && typeof ClipboardItem !== 'undefined') {
      await navigator.clipboard.write([
        new ClipboardItem({ 'text/plain': new Blob([text], { type: 'text/plain' }) }),
      ]);
      return true;
    }
  } catch (_) { /* every automatic path refused — manual sheet next */ }
  return false;
}
// Last-resort manual copy: never leave the user staring at a button
// that "did nothing". The exact text is shown pre-selected so a
// long-press (phone) or Ctrl/Cmd+C (computer) copies it. The value
// is set via .value / textContent only — never innerHTML — so a
// temporary password or API key cannot break out of the sheet.
function showManualCopySheet(value, label, successMessage) {
  const text = value == null ? '' : String(value);
  const previous = document.querySelector('.copy-fallback-backdrop');
  if (previous) previous.remove();
  const returnFocus = document.activeElement;
  const backdrop = document.createElement('div');
  backdrop.className = 'copy-fallback-backdrop';
  backdrop.setAttribute('data-no-i18n', '');
  const sheet = document.createElement('div');
  sheet.className = 'copy-fallback-sheet';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  sheet.setAttribute('aria-label', `Copy ${label || 'text'} manually`);
  const title = document.createElement('h3');
  title.textContent = `Copy ${label || 'this text'}`;
  const hint = document.createElement('p');
  hint.className = 'muted';
  hint.textContent = 'Automatic copy was blocked by this browser. The text below is already selected — long-press it and tap Copy (on a computer, press Ctrl+C or Cmd+C).';
  const area = document.createElement('textarea');
  area.className = 'copy-fallback-text';
  area.readOnly = true;
  area.rows = Math.min(8, Math.max(2, text.split('\n').length + 1));
  area.value = text;
  area.setAttribute('aria-label', label || 'Text to copy');
  const row = document.createElement('div');
  row.className = 'row copy-fallback-actions';
  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'btn small lime';
  retryBtn.textContent = 'Try copy again';
  const selectBtn = document.createElement('button');
  selectBtn.type = 'button';
  selectBtn.className = 'btn small';
  selectBtn.textContent = 'Select all';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'btn small';
  closeBtn.textContent = 'Close';
  row.append(retryBtn, selectBtn, closeBtn);
  sheet.append(title, hint, area, row);
  backdrop.appendChild(sheet);
  document.body.appendChild(backdrop);
  const selectAll = () => {
    try {
      area.focus({ preventScroll: true });
      area.select();
      area.setSelectionRange(0, text.length);
    } catch (_) { /* user can still long-press the box */ }
  };
  const close = () => {
    backdrop.remove();
    document.removeEventListener('keydown', onKey, true);
    try {
      if (returnFocus && document.contains(returnFocus)) returnFocus.focus({ preventScroll: true });
    } catch (_) { /* best-effort */ }
  };
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } };
  document.addEventListener('keydown', onKey, true);
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
  closeBtn.onclick = close;
  selectBtn.onclick = selectAll;
  retryBtn.onclick = async () => {
    if (await copyToClipboard(text)) {
      close();
      toast(successMessage || 'Copied');
    } else {
      selectAll();
      toast('Still blocked — long-press the selected text and tap Copy', true);
    }
  };
  selectAll();
  return backdrop;
}
function copyWithToast(value, successMessage, label) {
  const text = value == null ? '' : String(value);
  if (!text) { toast('Nothing to copy yet', true); return Promise.resolve(false); }
  return copyToClipboard(text).then((ok) => {
    if (ok) toast(successMessage || 'Copied');
    else showManualCopySheet(text, label || String(successMessage || 'text').replace(/\s+copied$/i, '').toLowerCase(), successMessage);
    return ok;
  });
}
// Copy order ID + destination link from ANY order row/detail —
// main mini, main admin, panel owner and child mini alike (owner
// report 2026-12-13: mini could see the link/code but had no way
// to copy either from the orders list). Values come from the
// already-loaded order objects, never from re-parsed page text.
const orderCopyButtonsHtml = (o) => `<button type="button" class="btn small" data-copy-order-code="${o.id}">Copy order ID</button><button type="button" class="btn small" data-copy-order-link="${o.id}">Copy link</button>`;
function wireOrderCopyButtons(root, orders) {
  const byId = new Map((orders || []).map((o) => [Number(o.id), o]));
  (root || document).querySelectorAll('[data-copy-order-code],[data-copy-order-link]').forEach((b) => {
    if (b.dataset.boundCopy) return;
    const o = byId.get(Number(b.dataset.copyOrderCode || b.dataset.copyOrderLink));
    if (!o) return;
    b.dataset.boundCopy = '1';
    b.onclick = (e) => {
      e.preventDefault(); e.stopPropagation();
      if (b.dataset.copyOrderCode) copyWithToast(o.code, 'Order ID copied', 'order ID');
      else copyWithToast(o.link, 'Link copied', 'order link');
    };
  });
}
// Wrong-link warnings (owner request): customers confuse what to
// paste — a username where a profile link is needed, a profile link
// where a specific post/video link is needed, and the order then
// fails at the provider or delivers to the wrong place. The service
// name/category says what input it needs (followers/subscribers/
// members -> profile/channel link; likes/views/comments/shares ->
// the specific post/video link); the pasted link is classified the
// same way, and a mismatch warns clearly BEFORE checkout, telling
// the customer exactly what to paste instead. It warns, never
// silently accepts, and never hard-blocks: some providers do accept
// a username or a short link, so the customer can confirm and order
// anyway. Unknown/ambiguous services and unclassifiable links
// (shorteners) get no warning — a false alarm is its own confusion.
const LINK_PLATFORM_HOSTS = {
  tiktok: ["tiktok.com"],
  instagram: ["instagram.com", "instagr.am"],
  facebook: ["facebook.com", "fb.com", "fb.watch", "messenger.com"],
  youtube: ["youtube.com", "youtu.be", "youtube-nocookie.com"],
  telegram: ["t.me", "telegram.me", "telegram.org"],
  whatsapp: ["whatsapp.com", "wa.me"],
  x: ["x.com", "twitter.com"],
  threads: ["threads.net", "threads.com"],
  spotify: ["spotify.com"],
  snapchat: ["snapchat.com"],
  pinterest: ["pinterest.com", "pin.it"],
  linkedin: ["linkedin.com"],
  twitch: ["twitch.tv"],
  discord: ["discord.com", "discord.gg"],
  reddit: ["reddit.com", "redd.it"],
  soundcloud: ["soundcloud.com"],
  audiomack: ["audiomack.com"],
  boomplay: ["boomplay.com"],
};
const LINK_SHORT_POST_HOSTS = new Set([
  "vm.tiktok.com", "vt.tiktok.com", "youtu.be", "fb.watch",
]);

function linkPlatformKey(platform) {
  const key = platform.toLowerCase().replace(/[^a-z]/g, "");
  if (key === "twitter" || key === "xtwitter") return "x";
  if (key === "whatsappnumbers" || key === "whatsappchannel") return "whatsapp";
  return key;
}

function serviceLinkNeed(platform, category, name) {
  const key = linkPlatformKey(platform);
  const text = `${category} ${name}`.toLowerCase();
  // Explicit phrases first: "page likes" and "profile views" are
  // profile services even though they contain likes/views.
  const explicitProfile = /page likes|page followers|profile likes|profile views|profile visits|monthly listeners|channel subscribers|channel members|group members|server members/.test(text);
  const explicitPost = /post likes|video likes|story views|live viewers|watch hours|watch time|playlist/.test(text);
  let profile = explicitProfile;
  let post = explicitPost;
  // Explicit phrases win over the generic words inside them: "page
  // likes" is a profile service, not a post-likes service, and
  // "story views" is a post service even beside a profile word.
  if (!explicitPost && /followers|subscribers|members|friends|connections|visitors|audience/.test(text)) profile = true;
  if (!explicitProfile && /likes|views|comments|shares|saves|reposts|retweets|reactions|bookmarks|favourites|favorites|plays|streams|downloads|poll votes|story|live/.test(text)) post = true;
  // A combo package (followers + likes) or an unrecognised service:
  // either link may be right, so do not warn.
  const kind = profile && !post ? "profile" : post && !profile ? "post" : "any";
  const profileNouns = {
    youtube: "channel", twitch: "channel", telegram: "channel/group",
    whatsapp: "channel/group", facebook: "page/profile",
    spotify: "artist profile", linkedin: "profile/page",
    reddit: "subreddit/profile", discord: "server invite",
  };
  const postNouns = {
    youtube: "video", tiktok: "video", instagram: "post/reel",
    spotify: "track", telegram: "post", x: "post", threads: "post",
    facebook: "post/video",
  };
  const examples = {
    tiktok: ["https://www.tiktok.com/@yourusername", "https://www.tiktok.com/@yourusername/video/1234567890"],
    instagram: ["https://www.instagram.com/yourusername", "https://www.instagram.com/reel/ABC123/"],
    facebook: ["https://www.facebook.com/yourpage", "https://www.facebook.com/yourpage/posts/1234567890"],
    youtube: ["https://www.youtube.com/@yourchannel", "https://www.youtube.com/watch?v=VIDEO_ID"],
    telegram: ["https://t.me/yourchannel", "https://t.me/yourchannel/123"],
    whatsapp: ["https://whatsapp.com/channel/ABC123", "https://whatsapp.com/channel/ABC123/POST_ID"],
    x: ["https://x.com/yourusername", "https://x.com/yourusername/status/1234567890"],
    threads: ["https://www.threads.net/@yourusername", "https://www.threads.net/@yourusername/post/ABC123"],
    spotify: ["https://open.spotify.com/artist/ABC123", "https://open.spotify.com/track/ABC123"],
    snapchat: ["https://www.snapchat.com/add/yourusername", "https://www.snapchat.com/spotlight/ABC123"],
    pinterest: ["https://www.pinterest.com/yourusername", "https://www.pinterest.com/pin/1234567890"],
    linkedin: ["https://www.linkedin.com/in/yourname", "https://www.linkedin.com/posts/yourname-abc123"],
    twitch: ["https://www.twitch.tv/yourchannel", "https://www.twitch.tv/videos/1234567890"],
    discord: ["https://discord.gg/yourinvite", "https://discord.com/channels/123/456"],
    reddit: ["https://www.reddit.com/r/yoursubreddit", "https://www.reddit.com/r/yoursubreddit/comments/abc123"],
    soundcloud: ["https://soundcloud.com/yourusername", "https://soundcloud.com/yourusername/yourtrack"],
  };
  const pair = examples[key];
  return {
    kind,
    noun: kind === "profile"
      ? (profileNouns[key] ?? "profile")
      : (postNouns[key] ?? "post/video"),
    example: pair ? pair[kind === "profile" ? 0 : 1] : "",
  };
}

function classifyOrderLink(raw, platform) {
  const value = raw.trim();
  if (!value) return { kind: "unknown", hostPlatform: null };
  // A bare username/handle: no slash, and not a domain name.
  if (/^@?[A-Za-z0-9._-]{2,40}$/.test(value)
    && !/\.(com|net|org|io|me|co|tv|gg|ly|be|watch)$/i.test(value)) {
    return { kind: "username", hostPlatform: null };
  }
  const withoutProtocol = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const slash = withoutProtocol.indexOf("/");
  const host = (slash === -1 ? withoutProtocol : withoutProtocol.slice(0, slash))
    .toLowerCase().replace(/^(www\.|m\.)/, "").split(/[?#]/)[0] ?? "";
  const rest = slash === -1 ? "" : withoutProtocol.slice(slash + 1);
  const [pathPart = "", queryPart = ""] = rest.split("?");
  const segments = pathPart.split("/").map((seg) => {
    try { return decodeURIComponent(seg).toLowerCase(); } catch { return seg.toLowerCase(); }
  }).filter(Boolean);
  let hostPlatform = null;
  for (const [candidate, hosts] of Object.entries(LINK_PLATFORM_HOSTS)) {
    if (hosts.some((h) => host === h || host.endsWith(`.${h}`))) {
      hostPlatform = candidate;
      break;
    }
  }
  if (LINK_SHORT_POST_HOSTS.has(host)) return { kind: "post", hostPlatform };
  if (!segments.length) {
    return { kind: hostPlatform ? "root" : "unknown", hostPlatform };
  }
  const first = segments[0] ?? "";
  const second = segments[1] ?? "";
  const key = linkPlatformKey(platform);
  const platformForShape = hostPlatform ?? key;
  let kind = "unknown";
  switch (platformForShape) {
    case "instagram":
      if (["p", "reel", "reels", "tv", "stories", "share"].includes(first)) kind = "post";
      else if (segments.length === 1) kind = "profile";
      else if (["reels", "tagged"].includes(second)) kind = "profile";
      break;
    case "tiktok":
      if (segments.includes("video") || segments.includes("photo") || second === "live") kind = "post";
      else if (first.startsWith("@") && segments.length === 1) kind = "profile";
      break;
    case "youtube":
      if (["watch", "shorts", "live", "embed", "clip"].includes(first) || /(^|&)v=/.test(queryPart)) kind = "post";
      else if (["channel", "c", "user"].includes(first) || first.startsWith("@")) kind = "profile";
      break;
    case "facebook":
      if (["posts", "videos", "reel", "reels", "photo", "photos", "watch", "share", "story.php", "permalink.php"].includes(first)
        || segments.includes("posts") || segments.includes("videos")) kind = "post";
      else if (first === "profile.php" || first === "groups" || segments.length === 1) kind = "profile";
      break;
    case "x":
      if (second === "status" || segments.includes("status")) kind = "post";
      else if (segments.length === 1) kind = "profile";
      break;
    case "threads":
      if (second === "post") kind = "post";
      else if (segments.length === 1) kind = "profile";
      break;
    case "telegram":
      if (segments.length >= 2 && /^\d+$/.test(second)) kind = "post";
      else if (segments.length === 1 || first === "joinchat" || first.startsWith("+")) kind = "profile";
      break;
    case "whatsapp":
      if (first === "channel" && segments.length >= 3) kind = "post";
      else if (first === "channel" || host === "chat.whatsapp.com") kind = "profile";
      break;
    case "spotify":
      if (["track", "album", "episode", "playlist"].includes(first)) kind = "post";
      else if (["artist", "user", "show"].includes(first)) kind = "profile";
      break;
    case "snapchat":
      if (first === "spotlight") kind = "post";
      else if (first === "add" || segments.length === 1) kind = "profile";
      break;
    case "pinterest":
      if (first === "pin") kind = "post";
      else kind = "profile";
      break;
    case "linkedin":
      if (["posts", "feed", "pulse"].includes(first)) kind = "post";
      else if (["in", "company", "school"].includes(first)) kind = "profile";
      break;
    case "twitch":
      if (["videos", "clip"].includes(first) || second === "clip") kind = "post";
      else if (segments.length === 1) kind = "profile";
      break;
    case "discord":
      if (first === "channels") kind = "post";
      else kind = "profile";
      break;
    case "reddit":
      if (segments.includes("comments")) kind = "post";
      else if (["r", "user", "u"].includes(first)) kind = "profile";
      break;
    default:
      kind = segments.length >= 2 ? "post" : "profile";
  }
  return { kind, hostPlatform };
}

// One warning per wrong link (mass orders keep their line numbers).
function orderLinkWarnings(service, links) {
  const need = serviceLinkNeed(service.platform, service.category ?? "", service.name);
  if (need.kind === "any") return [];
  const warnings = [];
  const exampleText = need.example ? ` — e.g. ${need.example}` : "";
  links.forEach((link, index) => {
    const prefix = links.length > 1 ? `Line ${index + 1}: ` : "";
    const classified = classifyOrderLink(link, service.platform);
    if (classified.hostPlatform
      && classified.hostPlatform !== linkPlatformKey(service.platform)) {
      warnings.push(`${prefix}That link is not ${/^[aeiou]/i.test(service.platform) ? "an" : "a"} ${service.platform} link, but this is a ${service.platform} service. Paste your ${service.platform} ${need.noun} link instead${exampleText}.`);
      return;
    }
    if (classified.kind === "username") {
      warnings.push(need.kind === "profile"
        ? `${prefix}That looks like just a username. For this service paste the full ${need.noun} link instead${exampleText}. Providers often cannot find the account from a username alone, and the order can fail.`
        : `${prefix}That looks like just a username. This service needs the link to the specific ${need.noun} — open the ${need.noun}, tap Share, copy the link, and paste that${exampleText}.`);
    } else if (classified.kind === "root") {
      warnings.push(`${prefix}That is only the ${service.platform} home page. Paste the full ${need.noun} link instead${exampleText}.`);
    } else if (classified.kind === "post" && need.kind === "profile") {
      warnings.push(`${prefix}That is a post/video link. This service needs your ${need.noun} link instead${exampleText} — open your ${need.noun}, tap Share, copy the link, and paste that.`);
    } else if (classified.kind === "profile" && need.kind === "post") {
      warnings.push(`${prefix}That is ${/^[aeiou]/i.test(serviceLinkNeed(service.platform, "", "followers").noun) ? "an" : "a"} ${serviceLinkNeed(service.platform, "", "followers").noun} link. This service needs the specific ${need.noun} link instead — open the ${need.noun}, tap Share, copy the link, and paste that${exampleText}.`);
    }
  });
  return warnings;
}
let toastHideTimer = null;
function toast(msg, err) {
  // Owner report 2026-12-13: "when I do a refresh it doesn't bring
  // the message of the refresh". Two causes: (1) every toast armed
  // its own hide timer without cancelling the previous one, so an
  // earlier message's timer could hide the refresh result almost
  // immediately; (2) refresh handlers toasted BEFORE re-rendering,
  // and on a slow link the re-render outlived the 4.2s toast, so the
  // message expired before the refreshed screen even settled.
  // Fix: one timer, cancelled on each new message; longer messages
  // stay longer; refresh handlers now toast after the re-render.
  if (toastHideTimer) { clearTimeout(toastHideTimer); toastHideTimer = null; }
  toastEl.textContent = msg;
  toastEl.className = 'toast' + (err ? ' err' : '');
  const ms = Math.min(9000, Math.max(5000, 2600 + String(msg || '').length * 45));
  toastHideTimer = setTimeout(() => { toastEl.classList.add('hidden'); toastHideTimer = null; }, ms);
}
/* Slow-network guard (owner regression report 2026-12-11: "it keep
   stopping responding when network goes down and before that it
   would work even at 1kbs"): fetch had NO timeout, so on a dropped
   or half-open link requests hung for minutes and every tap queued
   behind them. Catalogue/admin payloads get 90s (slow but working
   still finishes), everything else 30s, and at most 4 API requests
   run at once so background refreshes cannot saturate a weak link
   or exhaust the browser's connection limit. */
let pvApiInFlight = 0;
const pvApiWaiters = [];
async function api(path, opts = {}) {
  // Priority queue + deadline from enqueue (parity with website
  // api.ts): user actions (POST) jump ahead of queued background
  // reads, and no request waits past its own budget in the queue.
  const large = /^\/api\/(catalogue|admin)/.test(path);
  const deadline = Date.now() + (large ? 90000 : 30000);
  if (pvApiInFlight >= 4) {
    await new Promise((resolve, reject) => {
      const waiter = { priority: (opts.method || 'GET') !== 'GET', resolve };
      const expiry = setTimeout(() => {
        const idx = pvApiWaiters.indexOf(waiter);
        if (idx !== -1) pvApiWaiters.splice(idx, 1);
        reject(new Error('Connection too slow — the request timed out. Check your network and try again.'));
      }, Math.max(0, deadline - Date.now()));
      waiter.resolve = () => { clearTimeout(expiry); resolve(); };
      if (waiter.priority) {
        const firstBackground = pvApiWaiters.findIndex((w) => !w.priority);
        if (firstBackground === -1) pvApiWaiters.push(waiter);
        else pvApiWaiters.splice(firstBackground, 0, waiter);
      } else pvApiWaiters.push(waiter);
    });
  }
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    const next = pvApiWaiters.shift();
    if (next) next.resolve();
    throw new Error('Connection too slow — the request timed out. Check your network and try again.');
  }
  pvApiInFlight += 1;
  try {
    const signal = (typeof AbortSignal !== 'undefined' && AbortSignal.timeout)
      ? AbortSignal.timeout(remainingMs) : undefined;
    const res = await fetch(path, {
      method: opts.method || 'GET',
      headers: { 'Content-Type': 'application/json', 'X-PV-Locale': (window.PV_I18N ? PV_I18N.locale() : 'en-US'), ...(PANEL_SLUG ? { 'x-panel-slug': PANEL_SLUG } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.code = data.code || ''; err.status = res.status; err.data = data;
      throw err;
    }
    return data;
  } catch (err) {
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new Error('Connection too slow — the request timed out. Check your network and try again.');
    }
    throw err;
  } finally {
    pvApiInFlight -= 1;
    const next = pvApiWaiters.shift();
    if (next) next.resolve();
  }
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Separate, visible ADD FUNDS / REMOVE FUNDS actions (owner request):
// one shared amount box per person, but the direction is chosen by
// tapping the clearly labelled button — never by typing a negative
// number into a combined "± Funds" control. Every tap asks for a
// visible confirmation naming the person and amount, both buttons
// lock while the request runs (no double-apply on a slow link), and
// the result toast states what was added/removed and the new balance.
async function runFundsAction({ direction, inputId, targetLabel, buttons, send }) {
  const el = document.getElementById(inputId);
  const amount = el && el.value.trim() !== '' ? Number(el.value) : NaN;
  if (!Number.isFinite(amount) || amount <= 0) {
    toast('Enter an amount in KSh above zero, then tap ADD FUNDS or REMOVE FUNDS', true);
    if (el) el.focus();
    return false;
  }
  const verb = direction === 'add' ? 'Add' : 'Remove';
  const amountLabel = `KSh ${amount.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
  if (!confirm(`${verb} ${amountLabel} ${direction === 'add' ? 'to' : 'from'} ${targetLabel}?${direction === 'remove' ? '\n\nThe balance cannot go below zero.' : ''}`)) return false;
  const group = (buttons || []).filter(Boolean);
  group.forEach((b) => { b.disabled = true; });
  try {
    const balanceLabel = await send(direction === 'add' ? amount : -amount);
    toast(`${direction === 'add' ? 'Added' : 'Removed'} ${amountLabel} ${direction === 'add' ? 'to' : 'from'} ${targetLabel}${balanceLabel ? ` — new balance ${balanceLabel}` : ''}`);
    return true;
  } catch (e) {
    toast(e.message, true);
    group.forEach((b) => { b.disabled = false; });
    return false;
  }
}

// ---- Real presence heartbeat ----
// One random ID per tab. While signed in this tab pulses every 25s;
// the server calls a user online only if a pulse/API activity landed
// in the last 90s. Closing the tab sends an offline beacon (other
// tabs/devices keep the user online), logout stops the pulse and the
// server deletes that session's presence immediately.
const PV_PRESENCE_TAB = (() => {
  try {
    const bytes = new Uint8Array(12);
    (window.crypto || {}).getRandomValues ? crypto.getRandomValues(bytes)
      : bytes.forEach((_, i) => { bytes[i] = Math.floor(Math.random() * 256); });
    return 'tab-' + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch (_) { return 'tab-' + Math.random().toString(36).slice(2, 14); }
})();
let pvPresenceTimer = null;
let pvPresenceLastSent = 0;
function pvPresencePulse(force = false) {
  if (!ME || !navigator.onLine) return;
  const now = Date.now();
  if (!force && now - pvPresenceLastSent < 15000) return;
  pvPresenceLastSent = now;
  try {
    fetch('/api/auth/presence', {
      method: 'POST', credentials: 'same-origin', keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tabId: PV_PRESENCE_TAB }),
      signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(10000) : undefined,
    }).catch(() => {});
  } catch (_) {}
}
function pvPresenceStart() {
  if (!ME) { pvPresenceStop(); return; }
  pvPresencePulse(true);
  if (pvPresenceTimer) return;
  pvPresenceTimer = setInterval(() => pvPresencePulse(), 25000);
}
function pvPresenceStop() {
  if (pvPresenceTimer) { clearInterval(pvPresenceTimer); pvPresenceTimer = null; }
}
window.addEventListener('pagehide', () => {
  if (!ME) return;
  try {
    const blob = new Blob([JSON.stringify({ tabId: PV_PRESENCE_TAB })], { type: 'application/json' });
    if (!(navigator.sendBeacon && navigator.sendBeacon('/api/auth/presence/offline', blob))) {
      fetch('/api/auth/presence/offline', {
        method: 'POST', credentials: 'same-origin', keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tabId: PV_PRESENCE_TAB }),
      }).catch(() => {});
    }
  } catch (_) {}
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) pvPresencePulse(true); });
window.addEventListener('focus', () => pvPresencePulse(true));
window.addEventListener('online', () => pvPresencePulse(true));
// Presence display: green dot + Online, or Offline with last seen.
function presenceLabel(u) {
  if (!u) return '';
  if (u.online) return 'Online now';
  const sec = u.lastSeenSecondsAgo;
  if (sec == null || !u.lastSeenAt) return 'Offline · never seen';
  if (sec < 60) return 'Offline · last seen just now';
  if (sec < 3600) return `Offline · last seen ${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `Offline · last seen ${Math.floor(sec / 3600)}h ago`;
  if (sec < 86400 * 30) return `Offline · last seen ${Math.floor(sec / 86400)}d ago`;
  return `Offline · last seen ${String(u.lastSeenAt).slice(0, 10)}`;
}

const presenceTabsHtml = (active, counts = {}) => `<div class="tabs presence-tabs" role="tablist" aria-label="Filter by presence">${[['all', 'All'], ['online', 'Online'], ['offline', 'Offline']]
  .map(([v, l]) => `<button type="button" data-presence-filter="${v}" class="${active === v ? 'on' : ''}">${l} <span class="tab-count">${counts[v] ?? 0}</span></button>`).join('')}</div>`;
// While a Users list is on screen, refresh only presence cells +
// counts every 30s (never the whole table, so typed fund amounts /
// search text survive). Self-clears when the list leaves the DOM.
function watchPresence(root, loadUsers, listId = 'uList') {
  if (window.__pvPresenceWatch) clearInterval(window.__pvPresenceWatch);
  window.__pvPresenceWatch = setInterval(async () => {
    const list = document.getElementById(listId);
    if (!list || !document.body.contains(list)) {
      clearInterval(window.__pvPresenceWatch); window.__pvPresenceWatch = null; return;
    }
    try {
      const data = await loadUsers();
      const byId = new Map(((data && (data.users || data.employees)) || []).map((u) => [String(u.id), u]));
      list.querySelectorAll('[data-presence-user]').forEach((el) => {
        const u = byId.get(el.dataset.presenceUser);
        if (u) el.outerHTML = presenceHtml(u);
      });
      list.querySelectorAll('[data-presence-short]').forEach((el) => {
        const u = byId.get(el.dataset.presenceShort);
        if (!u) return;
        el.className = `presence ${u.online ? 'on' : 'off'}`;
        el.innerHTML = `<span class="presence-dot" aria-hidden="true"></span>${u.online ? 'Online' : 'Offline'}`;
      });
      root.querySelectorAll('[data-presence-filter]').forEach((b) => {
        const c = b.querySelector('.tab-count');
        if (c && data.counts) c.textContent = data.counts[b.dataset.presenceFilter] ?? 0;
      });
    } catch (_) {}
  }, 30000);
}
const presenceHtml = (u) => `<span class="presence ${u && u.online ? 'on' : 'off'}" data-presence-user="${u ? u.id : ''}"><span class="presence-dot" aria-hidden="true"></span>${esc(presenceLabel(u))}</span>`;
// Initial/final count clarification: initial = the real count before
// the order (captured by PoloViral before dispatch where public,
// otherwise the provider start_count); final/current = initial +
// delivered (quantity - remains). Until the initial count is
// confirmed the customer side shows "Counting" — the real number
// replaces it once captured/reported, never an invented one. Admin
// keeps the explicit not-reported wording and sees the provider's
// own number when it differs.
const initialSourceNote = (o, admin) => {
  let note = '';
  if (o.initialCount != null && o.initialCountSource === 'panel')
    note += ' · captured by PoloViral before dispatch';
  else if (o.initialCount != null && o.initialCountSource === 'provider')
    note += ' · reported by provider';
  if (admin && o.providerStartCount != null && o.initialCount != null
    && o.providerStartCount !== o.initialCount)
    note += ` · provider reported initial: ${o.providerStartCount}`;
  return note;
};
const countsLine = (o, admin = false) => {
  if (o.initialCount == null)
    return `<br><small class="muted">Initial count: ${admin ? 'not reported by provider yet' : 'Counting'}${o.remains != null ? ` · remains ${o.remains}` : ''}</small>`;
  const end = o.finalCount != null ? `Final count: ${o.finalCount}`
    : o.currentCount != null ? `Current count (est.): ${o.currentCount}` : `Current/final count: ${admin ? 'not reported yet' : 'Counting'}`;
  return `<br><small class="muted">Initial count: ${o.initialCount}${initialSourceNote(o, admin)} · ${end}${o.deliveredCount != null ? ` · delivered ${o.deliveredCount}` : ''}${o.remains != null ? ` · remains ${o.remains}` : ''}</small>`;
};
const countsKv = (o, admin = false) => {
  if (o.initialCount == null)
    return `<div class="kv"><span>Initial count</span><span class="muted">${admin ? 'Not reported by provider yet' : 'Counting'}</span></div>`;
  const endLabel = o.finalCount != null ? 'Final count' : 'Current count (est.)';
  const endVal = o.finalCount != null ? o.finalCount : o.currentCount;
  return `<div class="kv"><span>Initial count</span><span>${o.initialCount}<small class="muted">${initialSourceNote(o, admin)}</small></span></div>
    ${o.deliveredCount != null ? `<div class="kv"><span>Delivered</span><span>${o.deliveredCount}${o.remains != null ? ` · remains ${o.remains}` : ''}</span></div>` : ''}
    <div class="kv"><span>${endLabel}</span><span>${endVal != null ? `<b>${endVal}</b>` : `<span class="muted">${admin ? 'Not reported yet' : 'Counting'}</span>`}</span></div>`;
};
// Price-sync interval display: seconds under a minute, minutes/hours above.
const fmtSyncInterval = (sec) => {
  const s = Number(sec) || 30;
  if (s < 60) return `${s} second${s === 1 ? '' : 's'}`;
  if (s < 3600) { const m = s / 60; return `${Number.isInteger(m) ? m : m.toFixed(1)} minute${m === 1 ? '' : 's'}`; }
  const h = s / 3600; return `${Number.isInteger(h) ? h : h.toFixed(1)} hour${h === 1 ? '' : 's'}`;
};
function pwField(id, placeholder, autocomplete = 'off') {
  return `<div class="pw-wrap"><input type="password" id="${id}" placeholder="${placeholder}" autocomplete="${autocomplete}">
    <button type="button" class="pw-eye" data-eye="${id}" title="Show / hide password" aria-label="Show password" aria-pressed="false"><svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="1.8"/></svg></button></div>`;
}
document.addEventListener('click', (e) => {
  const eye = e.target.closest('[data-eye]');
  if (eye) { const inp = document.getElementById(eye.dataset.eye); inp.type = inp.type === 'password' ? 'text' : 'password';
    eye.setAttribute('aria-pressed', inp.type === 'text' ? 'true' : 'false');
    eye.setAttribute('aria-label', inp.type === 'text' ? 'Hide password' : 'Show password'); }
});

// Identity-transition guard (mirror of the website login-as fix):
// a slow /api/auth/me started BEFORE a session swap (admin ->
// login-as reseller) must never land afterwards and overwrite the
// new identity with the stale admin one — that stale identity made
// the main-admin route guard bounce the dashboard back to Admin.
// Every refreshMe takes a generation; only the newest may apply.
let meGeneration = 0;
let identityTransition = null; // { label } while entering login-as
// Apply a server-confirmed identity immediately and invalidate any
// older /api/auth/me still in flight. Return/logout/login-as responses
// carry the restored/viewed user; waiting for a second refresh on a
// slow link left the old login-as banner over the restored admin.
function applyServerIdentity(user) {
  meGeneration++;
  ME = user || null;
  // Identity changed: restore THAT identity's country/currency/
  // language immediately, never carry the previous identity's over.
  syncPreferenceScope();
  renderImpersonationBanner();
  renderSidebar();
}
function clearLoginAsBannerNow() {
  const el = document.getElementById('impersonationBanner');
  if (el) { el.innerHTML = ''; el.classList.add('hidden'); }
}
async function refreshMe() {
  const gen = ++meGeneration;
  try { const r = await api('/api/auth/me'); if (gen !== meGeneration) return ME; ME = r.user; }
  catch (e) {
    if (gen !== meGeneration) return ME;
    // Only a real auth refusal signs the UI out. A transient network
    // failure/timeout must never drop a signed-in user to the guest
    // landing for a few seconds (owner-reported flash when going
    // Back to PoloViral on a slow link) — keep the known session;
    // the server still enforces auth on every API call.
    if (!ME || e.status === 401 || e.status === 403) ME = null;
  }
  syncPreferenceScope();
  const preview = shopPreview();
  const foreign = foreignPanelSession();
  document.getElementById('loginLink').classList.toggle('hidden', !!ME);
  const su = document.getElementById('signupLink'); if (su) su.classList.toggle('hidden', !!ME);
  document.getElementById('logoutBtn').classList.toggle('hidden', !ME || impersonatedByMini());
  const supportLink = document.getElementById('supportLink');
  if (supportLink) {
    supportLink.classList.toggle('hidden', impersonatedByMini());
    if (isMainAdminPersona()) {
      supportLink.href = '#/admin?tab=support';
      supportLink.title = 'Support tickets';
      const t = supportLink.querySelector('.support-link-text'); if (t) t.textContent = 'Tickets';
    }
  }
  // Preview chrome is explicit: no Dashboard/Wallet under tenant
  // branding — the way back is labelled Back to panel admin.
  const dashLink = document.getElementById('dashLink');
  dashLink.classList.toggle('hidden', (!!foreign && !(ME && ME.impersonated)) || !ME || isMainAdminPersona() || ME.role === 'mini_admin' || ME.role === 'tenant_mini_admin' || impersonatedByMini());
  dashLink.textContent = preview ? 'Back to panel admin' : 'Dashboard';
  dashLink.href = preview ? panelAdminBackHref(preview.slug)
    : ME && ME.impersonated && ME.panelSlug && !PANEL_SLUG && !panelBrand()
      ? `/panel/${encodeURIComponent(ME.panelSlug)}/#/dashboard`
      : '#/dashboard';
  const adminLink = document.getElementById('adminLink');
  // During login-as the actor keeps a visible, direct Admin link:
  // tapping it swaps back to their admin session and opens it —
  // never a locked "Admin access required" page.
  const loginAsActor = impersonatedActorRole();
  adminLink.classList.toggle('hidden', (!!foreign && !loginAsActor) || !(ME && (ME.role === 'admin' || ME.role === 'mini_admin' || ME.role === 'tenant_mini_admin' || loginAsActor)));
  adminLink.textContent = preview ? 'PANEL ADMIN'
    : loginAsActor ? directAdminLabel()
    : ME && (ME.role === 'mini_admin' || ME.role === 'tenant_mini_admin') ? 'MINI ADMIN' : 'ADMIN PANEL';
  adminLink.href = preview ? panelAdminBackHref(preview.slug)
    : loginAsActor ? directAdminHref()
    : ME && ME.role === 'tenant_mini_admin' ? '#/panel-admin' : '#/admin';
  const chip = document.getElementById('walletChip');
  const balBox = document.getElementById('balanceBox');
  const adminStatsBox = document.getElementById('adminStatsBox');
  // Main admin is the seller, not a customer of his own panel: no
  // wallet balance and no Add funds in his header (he would be
  // selling services to himself). Admin stats take that slot.
  // Customers, resellers (wholesale wallet) and admin log-in-as
  // (viewing a customer's balance) keep the wallet header.
  const isMainAdmin = isMainAdminPersona();
  if (adminStatsBox) adminStatsBox.classList.toggle('hidden', !isMainAdmin);
  if (isMainAdmin) {
    chip.classList.add('hidden'); if (balBox) balBox.classList.add('hidden');
    const statsEl = document.getElementById('adminStatsText');
    if (statsEl) statsEl.textContent = '…';
    api('/api/admin/overview').then((ov) => {
      if (!statsEl || !(ME && ME.role === 'admin')) return;
      const pending = (ov.orders && ov.orders['Pending']) || 0;
      statsEl.textContent = `${ov.users || 0} users · ${pending} pending · ${ov.pendingDeposits || 0} deposits`;
    }).catch(() => { if (statsEl) statsEl.textContent = 'Admin Panel'; });
  } else if (!accountSession() || (ME && (ME.role === 'mini_admin' || ME.role === 'tenant_mini_admin'))) {
    chip.classList.add('hidden'); if (balBox) balBox.classList.add('hidden');
  } else if (ME) {
    // Country/currency already restored for this identity by
    // syncPreferenceScope() above (per panel + user, no global keys).
    const balEl = document.getElementById('walletBalance');
    if (balEl) balEl.textContent = '…';
    // Login-as: viewed customer's balance visible. Add funds shows
    // only for full-power main-admin/owner login-as (scoped to the
    // viewed account/panel); mini login-as stays wallet-order-only.
    chip.classList.toggle('hidden', !!(ME && ME.impersonated && !ME.loginAsFullPower));
    if (balBox) balBox.classList.remove('hidden');
    api('/api/wallet').then((w) => { if (balEl) balEl.textContent = w.balance; })
      .catch(() => { chip.classList.add('hidden'); if (balBox) balBox.classList.add('hidden'); });
  } else { chip.classList.add('hidden'); if (balBox) balBox.classList.add('hidden'); }
  renderSidebar();
  syncResellerTopLink();
  syncBrandHomeLink();
  renderImpersonationBanner();
  pvPresenceStart();
}
// Login-as banner on every screen: who you really are (main admin /
// panel owner / mini), wallet-order power, what stays disabled, plus the
// one-tap way back. The server enforces the same rule on every
// mutating endpoint, so this is explanation, not the only guard.
// Enter a login-as view only once fresh identity confirms the swap.
// On a slow link refreshMe can fail transiently and keep the stale
// admin identity; routing then would bounce/kill the new session.
// Retry a few times, and if still unconfirmed stay on an honest
// entering screen with Retry — never route on stale identity.
async function confirmLoginAsIdentity(label, destHash) {
  identityTransition = { label };
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      await refreshMe();
      if (ME && ME.impersonated) return true;
      if (attempt < 3) await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
    }
    app.innerHTML = `<div class="card"><h3>Opening ${esc(label)}…</h3>
      <p class="muted">Your connection is slow, so the account switch has not confirmed yet. The login-as session is safe — tap Retry to finish opening it.</p>
      <div class="row"><button class="btn lime" id="loginAsRetry">Retry</button></div></div>`;
    document.getElementById('loginAsRetry').onclick = async () => {
      if (await confirmLoginAsIdentity(label, destHash)) {
        history.replaceState(null, '', destHash); route();
      }
    };
    return false;
  } finally { identityTransition = null; }
}
const impersonatedByMini = () => !!(ME && ME.impersonated && (ME.impersonatedByRole === 'mini_admin' || ME.impersonatedByRole === 'tenant_mini_admin'));
// Main-admin-only mini test view: ME is the mini account, but every
// mutation is disabled server-side and in the UI. It is never the
// employee's real sign-in and never changes their password/status.
const miniTestView = () => !!(ME && ME.impersonated && (ME.miniTestView || ME.role === 'mini_admin' || ME.role === 'tenant_mini_admin'));
// Server-authoritative: main admin, panel owner and mini admins may
// place WALLET orders while logged in as a customer/reseller. The
// actor kind keeps identities unmixed in every label/audit line.
const canPlaceLoginAsOrders = () => !!(ME && ME.impersonated && ME.canPlaceOrders);
// Server-authoritative full power: main admin / panel owner only.
// Mini login-as never gets checkout, deposits, cancel,
// tickets or API changes.
const hasFullLoginAsPower = () => !!(ME && ME.impersonated && ME.loginAsFullPower);
const loginAsActorLabel = () => ME && ME.loginAsUltimateKind === 'main_admin' && ME.loginAsActorKind === 'owner'
  ? 'main admin via panel owner'
  : ME && ME.loginAsActorKind === 'main_admin' ? 'main admin'
  : ME && ME.loginAsActorKind === 'owner' ? 'panel owner' : 'mini admin';
const impersonatedActorRole = () => (ME && ME.impersonated ? ME.impersonatedByRole : null);
// Direct admin access from login-as: the person who started the
// view (main admin, main mini, tenant mini, or the panel owner) can
// open their admin straight from the customer view — tapping Admin
// ends the view-as session server-side and lands in that admin,
// never on an "Admin access required" locked page. A regular
// customer (not impersonated) gets no such path. The one exception
// is main-admin impersonation of a panel owner: #/panel-admin is
// the intended working page there, so it is left alone.
function loginAsAdminDest(h, params) {
  const actor = impersonatedActorRole();
  if (!actor || (h !== '#/admin' && h !== '#/panel-admin')) return null;
  if (miniTestView()) {
    // The mini panel itself is the intended test page. Only an
    // explicit Admin/Return tap (return=1) or browser Back to the
    // level below ends the test — ordinary tab taps stay inside.
    if (h === '#/panel-admin' && ME.role === 'tenant_mini_admin' && !(params && params.get('return') === '1')) return null;
    if (h === '#/admin' && ME.role === 'mini_admin' && !(params && params.get('return') === '1')) return null;
    if (actor === 'customer') {
      const slug = (ME && ME.panelSlug) || (ME && ME.originPanelSlug) || effectivePanelSlug() || '';
      return `#/panel-admin?slug=${encodeURIComponent(slug)}&tab=employees`;
    }
    if (ME.role === 'tenant_mini_admin') {
      const slug = (ME && ME.panelSlug) || effectivePanelSlug() || '';
      return `#/panel-admin?slug=${encodeURIComponent(slug)}&tab=employees`;
    }
    return '#/admin?tab=employees';
  }
  const tab = params && params.get('tab');
  if (actor === 'admin') {
    if (h === '#/admin') return `#/admin${tab ? `?tab=${encodeURIComponent(tab)}` : ''}`;
    // Main admin viewing a panel owner: panel admin for that owner's
    // panel is the intended working page (owner override).
    const wantedSlug = (params && params.get('slug')) || '';
    if (ownedPanels().some((x) => x.slug === wantedSlug)) return null;
    // Main admin viewing a tenant customer: restore Admin first, then
    // open that tenant's panel admin with full main-admin control.
    const slug = (ME && ME.panelSlug) || (ME && ME.originPanelSlug) || effectivePanelSlug() || wantedSlug;
    return slug ? `#/panel-admin?slug=${encodeURIComponent(slug)}` : '#/admin?tab=panels';
  }
  if (actor === 'mini_admin') return h === '#/admin' && tab ? `#/admin?tab=${encodeURIComponent(tab)}` : '#/admin';
  if (actor === 'tenant_mini_admin' || actor === 'customer') {
    const slug = (ME && ME.panelSlug) || (ME && ME.originPanelSlug) || effectivePanelSlug()
      || panelAdminSlug || (params && params.get('slug')) || '';
    const q = new URLSearchParams();
    if (slug) q.set('slug', slug);
    if (h === '#/panel-admin' && tab) q.set('tab', tab);
    return `#/panel-admin${q.toString() ? `?${q}` : ''}`;
  }
  return null;
}
const directAdminHref = () => {
  const dest = miniTestView()
    ? (impersonatedActorRole() === 'customer' || ME.role === 'tenant_mini_admin'
      ? `#/panel-admin?slug=${encodeURIComponent(ME.panelSlug || effectivePanelSlug() || '')}&tab=employees`
      : '#/admin?tab=employees')
    : loginAsAdminDest(
      ['tenant_mini_admin', 'customer'].includes(impersonatedActorRole()) ? '#/panel-admin' : '#/admin',
      new URLSearchParams()) || '#/admin';
  // Explicit Admin/Return taps carry return=1. Browser Back landing
  // on an admin hash without it must NOT end login-as (see route()).
  return dest + (dest.includes('?') ? '&' : '?') + 'return=1';
};
const directAdminLabel = () => miniTestView() ? (impersonatedActorRole() === 'customer' ? 'PANEL ADMIN' : 'ADMIN PANEL')
  : impersonatedByMini() ? 'MINI ADMIN'
  : impersonatedActorRole() === 'customer' ? 'PANEL ADMIN' : 'ADMIN PANEL';
const returnLabel = () => impersonatedByMini() ? 'Return to mini admin'
  : impersonatedActorRole() === 'customer' ? 'Return to panel admin' : 'Return to admin';
// Login-as origin navigation: the server returns the exact origin
// path+hash (main PoloViral panel admin for Gregory, Admin for the
// main admin/mini, tenant panel admin for a tenant mini). Crossing
// between / and /panel/<slug>/ needs a full navigation so tenant
// branding/config and the session context reload together; staying
// on the same path is a hash route.
function contextDestination(to, fallbackHash = '#/') {
  const path = to && (to.path === '/' || /^\/panel\/[a-z0-9-]+\/$/.test(String(to.path || '')))
    ? to.path : null;
  const hash = to && /^#\/(admin|panel-admin|dashboard|login|order)?(\?|$)/.test(String(to.hash || ''))
    ? to.hash : fallbackHash;
  let url = '';
  try {
    const parsed = new URL(String((to && to.url) || ''));
    if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.pathname === '/')
      url = parsed.origin + '/' + hash;
  } catch (_) {}
  return path ? { path, hash, url } : null;
}
function navigateToContext(to, fallbackHash = '#/') {
  const dest = contextDestination(to, fallbackHash);
  if (!dest) return false;
  if (dest.url && new URL(dest.url).origin !== location.origin) {
    location.href = dest.url;
    return true;
  }
  if (location.pathname !== dest.path) {
    location.href = dest.path + dest.hash;
    return true;
  }
  history.replaceState(null, '', dest.hash);
  route();
  return true;
}
const VIEW_ONLY_TEXT = 'You can inspect this account, but placing orders (including mass orders and checkout), adding funds, cancelling, checkout retries, tickets and account/API changes are disabled — this customer\'s wallet cannot be spent while you are viewing as them.';
const LOGIN_AS_ORDER_TEXT = () => `Full ${loginAsActorLabel()} power, scoped to this account and its panel: wallet/mass orders, checkout, adding funds, cancel, checkout check/retry, tickets and API key/whitelist — every action audit-logged as done by you. Password/country changes stay disabled in login-as.`;
const MINI_ORDER_TEXT = 'Only New order and Orders are available here. You can place an order from this customer\'s wallet balance only, if their balance covers the charge. Funds, referrals, panel/API, profile, support/chat and every other customer section are hidden and disabled — if their balance is not enough, the customer must add funds themselves.';
function renderImpersonationBanner() {
  const el = document.getElementById('impersonationBanner');
  if (!el) return;
  if (ME && ME.impersonated) {
    el.innerHTML = miniTestView()
      ? `<span><b>Testing mini admin ${esc(ME.email)} — main admin view-only.</b> Services, Users and Orders are exactly what this employee sees. Changes, refresh, cancel, log-in-as, password reset and password change are disabled in this test.${ME.mustChangePassword ? ' This employee is still waiting for first sign-in / password change.' : ''}</span>
      <button class="btn lime" id="returnToAdmin">${returnLabel()}</button>`
      : impersonatedByMini()
      ? `<span><b>Placing orders for ${esc(ME.email)}.</b> ${MINI_ORDER_TEXT}</span>
      <button class="btn lime" id="returnToAdmin">${returnLabel()}</button>`
      : canPlaceLoginAsOrders()
      ? `<span><b>Signed in as ${esc(ME.email)} (${loginAsActorLabel()}).</b> ${LOGIN_AS_ORDER_TEXT()}</span>
      <button class="btn lime" id="returnToAdmin">${returnLabel()}</button>`
      : `<span><b>View-only — viewing as ${esc(ME.email)}.</b> ${VIEW_ONLY_TEXT}</span>
      <button class="btn lime" id="returnToAdmin">${returnLabel()}</button>`;
    el.classList.remove('hidden');
    document.getElementById('returnToAdmin').onclick = returnToAdmin;
  } else { el.innerHTML = ''; el.classList.add('hidden'); }
}
let returningToAdmin = false;
async function returnToAdmin(destHash, opts = {}) {
  // Also used directly as a click handler, where the argument is
  // the click event — only a string destination counts.
  const wanted = typeof destHash === 'string' && /^#\/(admin|panel-admin)(\?|$)/.test(destHash) ? destHash : '';
  if (returningToAdmin) return false;
  returningToAdmin = true;
  const actor = impersonatedActorRole();
  const viewedSlug = panelAdminSlug || effectivePanelSlug() || (ME && ME.panelSlug) || '';
  try {
    const r = await api('/api/auth/return-to-admin', { method: 'POST' });
    if (r.user) applyServerIdentity(r.user);
    else if (r.restored === false) { applyServerIdentity(null); }
    else clearLoginAsBannerNow();
    const serverDest = contextDestination(r.returnTo);
    const wantedDest = r.restored === false ? '' : wanted;
    // Origin is another context (tenant customer -> Gregory on main
    // PoloViral, or tenant mini -> tenant panel admin): full
    // navigation reloads the right branding/config with the restored
    // session. Never fall through to tenant landing/signup.
    // Back hierarchy: an explicit Return replaces the login-as
    // history entry with the admin level (PoloViral dashboard ->
    // child panel admin, no stale tenant-user entry in between).
    // A browser-Back arrival has already popped to the level below,
    // so it pushes the admin level above it instead — the next Back
    // then lands on PoloViral as the user, exactly one level at a
    // time: checkout -> user interface -> child panel -> PoloViral.
    const pushHistory = !!(opts && opts.pushHistory);
    if (!pushHistory && viewedSlug) {
      try { sessionStorage.setItem('pvSkipStaleTenant', viewedSlug); } catch (_) {}
    }
    if (serverDest && serverDest.url && new URL(serverDest.url).origin !== location.origin) {
      const target = wantedDest ? serverDest.url.replace(/#.*$/, wantedDest) : serverDest.url;
      if (pushHistory) location.href = target; else location.replace(target);
      return true;
    }
    if (serverDest && location.pathname !== serverDest.path) {
      const target = serverDest.path + (wantedDest || serverDest.hash);
      if (pushHistory) location.href = target; else location.replace(target);
      return true;
    }
    await refreshConfig().catch(() => {});
    if (!r.user) await refreshMe();
    renderImpersonationBanner();
    let dest = wantedDest || (serverDest && serverDest.hash) || '';
    if (!dest) {
      if (ME && ME.role === 'tenant_mini_admin') dest = '#/panel-admin';
      else if (ME && ME.role === 'admin') dest = '#/admin';
      else if (ME && ME.role === 'mini_admin') dest = '#/admin';
      else if (actor === 'customer') {
        const slug = viewedSlug || (ownedPanels()[0] && ownedPanels()[0].slug) || '';
        dest = `#/panel-admin${slug ? `?slug=${encodeURIComponent(slug)}` : ''}`;
      } else dest = panelBrand() ? '#/panel-admin' : '#/admin';
    }
    if (ME && (ME.role === 'tenant_mini_admin' || actor === 'customer') && dest.startsWith('#/admin'))
      dest = '#/panel-admin';
    if (pushHistory && dest.split('?')[0] !== location.hash.split('?')[0]) history.pushState(null, '', dest);
    else history.replaceState(null, '', dest);
    route();
    toast(r.message || 'Back in your origin account', r.restored === false);
    return true;
  } catch (e) {
    // Already restored in another tap/tab: the server says there is
    // no login-as session, but stale UI still showed its banner over
    // panel admin. Re-read identity; if restored, clear banner and
    // open the wanted admin instead of erroring.
    await refreshMe().catch(() => {});
    renderImpersonationBanner();
    if (ME && !ME.impersonated) {
      const dest = wanted || (ME.role === 'admin' || ME.role === 'mini_admin' ? '#/admin' : '#/panel-admin');
      history.replaceState(null, '', dest); route(); return true;
    }
    toast(e.message, true); return false;
  }
  finally { returningToAdmin = false; }
}
// Route entry for Admin tapped during login-as: swap back to the
// actor session and open their admin directly. No locked page is
// ever rendered in between; a failed swap (actor disabled meanwhile)
// shows an honest retry, not "Admin access required".
async function openAdminFromLoginAs(dest, opts = {}) {
  app.innerHTML = '<div class="card"><h3>Opening your admin…</h3><p class="muted">Ending the customer view and taking you straight to your admin panel.</p></div>';
  const ok = await returnToAdmin(dest, opts);
  if (ok) return;
  app.innerHTML = `<div class="card"><h3>Could not open your admin</h3>
    <p class="muted">The account that started this customer view could not be restored. Try again, or go back to the customer view.</p>
    <div class="row"><button class="btn lime" id="loginAsAdminRetry">Open my admin</button>
    <a class="btn" href="#/dashboard">Back to customer view</a></div></div>`;
  document.getElementById('loginAsAdminRetry').onclick = () => openAdminFromLoginAs(dest, opts);
}
async function loginAsCustomer(userId, email) {
  const who = email || 'this customer';
  const asMini = ME && ME.role === 'mini_admin';
  if (!confirm(asMini
    ? `Sign in as ${who} to place orders for them?\n\n${MINI_ORDER_TEXT}\n\nUse "Return to mini admin" in the banner at the top to go back.`
    : `Sign in as ${who} with full main-admin power?\n\nScoped to this account and its panel, you can place wallet/mass orders, use checkout, add funds, cancel, check/retry checkout, open/reply to tickets and change their API key/whitelist — all audit-logged as done by you. Password/country changes stay disabled.\n\nUse "Return to admin" in the banner at the top to go back.`)) return;
  try {
    const r = await api('/api/admin/users/login-as', { method: 'POST', body: { userId } });
    if (r.user) applyServerIdentity(r.user);
    const viewDest = contextDestination(r.viewTo, '#/dashboard');
    if (viewDest && location.pathname !== viewDest.path) {
      location.replace(viewDest.path + viewDest.hash);
      return;
    }
    await refreshConfig().catch(() => {});
    const destHash = (viewDest && viewDest.hash) || '#/dashboard';
    if (!(await confirmLoginAsIdentity(who, destHash))) return;
    history.replaceState(null, '', destHash);
    route();
    toast(r.message || `Signed in as ${who} — wallet orders only.`);
  } catch (e) { toast(e.message, true); }
}
async function doLogout() {
  const wasImpersonated = !!(ME && ME.impersonated);
  if (wasImpersonated && ME.panelSlug) {
    try { sessionStorage.setItem('pvSkipStaleTenant', ME.panelSlug); } catch (_) {}
  }
  pvPresenceStop();
  // Clear per-account intent so the next sign-in on this browser is
  // recognised fresh (existing reseller -> Manage my panel), never
  // pushed back through sign-up / panel creation by stale state.
  try { localStorage.removeItem('pv_reseller_intent'); localStorage.removeItem('pv_dash_section'); } catch (_) {}
  const r = await api('/api/auth/logout', { method: 'POST' }).catch(() => null);
  // Inside login-as, Log out leaves the viewed customer and restores
  // the origin session/context (Gregory on main PoloViral panel
  // admin; main admin/mini in Admin; tenant mini in panel admin).
  if (wasImpersonated && r && (r.restored || r.returnTo)) {
    if (r.user) applyServerIdentity(r.user);
    else if (!r.restored) applyServerIdentity(null);
    else clearLoginAsBannerNow();
    const dest = contextDestination(r.returnTo, r.restored ? '#/dashboard' : '#/login');
    if (dest && dest.url && new URL(dest.url).origin !== location.origin) {
      location.replace(dest.url);
      return;
    }
    if (dest && location.pathname !== dest.path) {
      location.replace(dest.path + dest.hash);
      return;
    }
    if (!r.restored) ME = null;
    await refreshConfig().catch(() => {});
    if (!r.user) await refreshMe();
    renderImpersonationBanner();
    history.replaceState(null, '', (dest && dest.hash) || (r.restored ? signedInHomeHash() : '#/login'));
    route();
    if (r.message) toast(r.message, !r.restored);
    return;
  }
  applyServerIdentity(null);
  location.hash = '#/'; await refreshMe(); route();
}
document.getElementById('logoutBtn').onclick = doLogout;

// ---------------- Sidebar navigation ----------------
// Owner's reference layout: left sidebar (logo, New order highlighted,
// My orders, Add Funds, Referrals/Bonus, Own a panel, Profile, API,
// Support, Log out). Guests get the same shell with Sign in / Create
// account. On phones it collapses to an icon rail; the top-bar menu
// button expands it as an overlay. PoloViral branding throughout.
const NAV_ICONS = {
  home: '<path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1Z"/>',
  services: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  order: '<circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/>',
  orders: '<path d="M8 6h13M8 12h13M8 18h13"/><circle cx="3.5" cy="6" r="1" fill="currentColor"/><circle cx="3.5" cy="12" r="1" fill="currentColor"/><circle cx="3.5" cy="18" r="1" fill="currentColor"/>',
  funds: '<path d="M3 7a2 2 0 0 1 2-2h13a1 1 0 0 1 1 1v2"/><path d="M3 7v10a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1H5a2 2 0 0 1-2-2Z"/><circle cx="16.5" cy="14" r="1.4" fill="currentColor"/>',
  bonus: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.2 3.4-5 6.5-5s5.7 1.8 6.5 5"/><path d="M16 5.5a3.5 3.5 0 0 1 0 6.4M18.5 15.4c1.6.7 2.7 2.2 3.1 4.6"/>',
  panel: '<path d="M4 20V9l8-5 8 5v11"/><path d="M9 20v-6h6v6"/>',
  profile: '<circle cx="12" cy="8" r="4"/><path d="M4.5 20.5c1-3.6 4-5.5 7.5-5.5s6.5 1.9 7.5 5.5"/>',
  api: '<path d="m8 7-5 5 5 5M16 7l5 5-5 5"/>',
  support: '<path d="M21 11.5a8.5 8.5 0 0 1-12.4 7.5L3 21l2-5.6A8.5 8.5 0 1 1 21 11.5Z"/>',
  track: '<circle cx="11" cy="11" r="7"/><path d="m20.5 20.5-4.6-4.6"/>',
  logout: '<path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3"/><path d="m10 8-4 4 4 4M6 12h11"/>',
  login: '<path d="M9 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h3"/><path d="m14 8 4 4-4 4M18 12H8"/>',
  admin: '<path d="M12 3l7 3v5c0 4.6-3 8.4-7 10-4-1.6-7-5.4-7-10V6l7-3Z"/>',
};
function navIcon(name) {
  return `<svg class="nav-icon" viewBox="0 0 24 24" width="21" height="21" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${NAV_ICONS[name] || ''}</g></svg>`;
}
function navActiveKey() {
  const h = location.hash.split('?')[0] || '#/';
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  if (h === '#/' || h === '#' || h === '#/order') return 'order';
  if (h === '#/panel-admin') return ME && ME.role === 'tenant_mini_admin' ? 'admin' : (isMainAdminPersona() ? 'admin-panels' : 'panel');
  if (h === '#/admin') {
    if (!isMainAdminPersona()) return 'admin';
    const tab = params.get('tab') || 'overview';
    return { overview: 'admin', orders: 'admin-orders', users: 'admin-users', services: 'admin-services', panels: 'admin-panels', providers: 'admin-providers', balances: 'admin-providers', support: 'admin-support', account: 'admin-account' }[tab] || 'admin';
  }
  if (h === '#/dashboard') {
    const tab = params.get('tab') || rememberedDashSection();
    if (tab === 'api') return params.get('panel') ? 'panel' : 'api';
    return { orders: 'orders', wallet: 'funds', history: 'funds', bonus: 'bonus', profile: 'profile', tickets: 'support', mass: 'orders', panel: 'panel' }[tab] || 'orders';
  }
  return '';
}
function renderSidebar() {
  const el = document.getElementById('sidebar');
  if (!el) return;
  const active = navActiveKey();
  const item = (key, icon, label, href, extra = '') =>
    `<a class="nav-item${active === key ? ' on' : ''}${key === 'panel' ? ' nav-reseller' : ''}" data-nav="${key}" href="${href}" ${extra}>${navIcon(icon)}<span class="nav-label">${label}</span></a>`;
  const guestSupportUrl = CONFIG.supportWhatsappEnabled ? supportUrl('whatsapp')
    : (CONFIG.supportTelegramEnabled ? supportUrl('telegram') : '');
  const supportHref = accountSession() ? '#/dashboard?tab=tickets' : (guestSupportUrl || '#/login');
  const supportExtra = (browsingAsGuest() && guestSupportUrl) ? 'target="_blank" rel="noopener"' : '';
  const preview = shopPreview();
  if (preview || (foreignPanelSession() && !(ME && ME.impersonated))) {
    const dash = preview ? mainDashboardHref() : '';
    el.innerHTML = `
    <a class="side-brand" href="#/"><span class="logo-anim"><img src="${esc(brandLogo())}" alt="${esc(brandName())} logo" class="side-logo"></span>
      <span class="nav-label side-brand-name">${panelBrand() ? esc(panelBrand().logoText) : 'Polo<em>Viral</em>'}</span></a>
    ${primaryRailHtml()}
    <nav class="side-nav">
      ${item('order', 'order', preview ? 'Preview shop' : 'New order', '#/')}
      ${item('track', 'track', 'Track order', '#/', 'data-track-link="1"')}
      ${preview ? item('panel', 'admin', 'Back to panel admin', panelAdminBackHref(preview.slug)) : ''}
      ${dash ? item('orders', 'home', 'My dashboard', dash) : ''}
      ${item('support', 'support', 'Support', supportHref, supportExtra)}
    </nav>
    <div class="side-foot"><button class="nav-item nav-btn" id="sideLogout">${navIcon('logout')}<span class="nav-label">${preview ? 'Log out' : 'Log out to sign in here'}</span></button></div>`;
    const loPreview = document.getElementById('sideLogout');
    if (loPreview) loPreview.onclick = doLogout;
    el.querySelectorAll('.nav-item').forEach((a) => a.addEventListener('click', () => {
      document.body.classList.remove('sidebar-open');
      if (a.dataset.trackLink) {
        window.__guestTrackFlow = true;
        window.__focusTrack = true;
        if ((location.hash.split('?')[0] || '#/') === '#/') focusTrackCard();
      }
    }));
    bindPrimaryRail(el);
    const slPreview = document.getElementById('supportLink');
    if (slPreview) { slPreview.href = supportHref; if (supportExtra) { slPreview.target = '_blank'; slPreview.rel = 'noopener'; } else { slPreview.removeAttribute('target'); } }
    return;
  }
  if (impersonatedByMini()) {
    el.innerHTML = `
    <a class="side-brand" href="#/dashboard?tab=orders"><span class="logo-anim"><img src="${esc(brandLogo())}" alt="${esc(brandName())} logo" class="side-logo"></span>
      <span class="nav-label side-brand-name">${panelBrand() ? esc(panelBrand().logoText) : 'Polo<em>Viral</em>'}</span></a>
    ${primaryRailHtml()}
    <nav class="side-nav">${item('order', 'order', 'New order', '#/order')}${item('orders', 'orders', 'Orders', '#/dashboard?tab=orders')}</nav>
    <div class="side-foot"><button class="nav-item nav-btn" id="sideReturn">${navIcon('admin')}<span class="nav-label">Return to mini admin</span></button></div>`;
    document.getElementById('sideReturn').onclick = returnToAdmin;
    bindPrimaryRail(el);
    return;
  }
  if (ME && (ME.role === 'mini_admin' || ME.role === 'tenant_mini_admin')) {
    el.innerHTML = `
    <a class="side-brand" href="${signedInHomeHash()}"><span class="logo-anim"><img src="${esc(brandLogo())}" alt="${esc(brandName())} logo" class="side-logo"></span>
      <span class="nav-label side-brand-name">${panelBrand() ? esc(panelBrand().logoText) : 'Polo<em>Viral</em>'}</span></a>
    ${primaryRailHtml()}
    <nav class="side-nav">${item('admin', 'admin', 'Mini Admin', ME.role === 'tenant_mini_admin' ? '#/panel-admin' : '#/admin')}</nav>
    <div class="side-foot"><button class="nav-item nav-btn" id="sideLogout">${navIcon('logout')}<span class="nav-label">Log out</span></button></div>`;
    const lo2 = document.getElementById('sideLogout');
    if (lo2) lo2.onclick = doLogout;
    bindPrimaryRail(el);
    return;
  }
  if (isMainAdminPersona()) {
    // Proper admin sections only: no New order / My orders / Add
    // Funds / Referrals / Manage my panel / customer Profile/API.
    // Every label says which admin section it opens.
    el.innerHTML = `
    <a class="side-brand" href="#/admin"><span class="logo-anim"><img src="${esc(brandLogo())}" alt="${esc(brandName())} logo" class="side-logo"></span>
      <span class="nav-label side-brand-name">${panelBrand() ? esc(panelBrand().logoText) : 'Polo<em>Viral</em>'}</span></a>
    ${primaryRailHtml()}
    <nav class="side-nav" aria-label="Admin sections">
      ${item('admin', 'admin', 'Admin overview', '#/admin')}
      ${item('admin-orders', 'orders', 'Orders', '#/admin?tab=orders')}
      ${item('admin-users', 'profile', 'Users', '#/admin?tab=users')}
      ${item('admin-services', 'services', 'Services', '#/admin?tab=services')}
      ${item('admin-panels', 'panel', 'Child panels', '#/admin?tab=panels')}
      ${item('admin-providers', 'api', 'Providers & balances', '#/admin?tab=providers')}
      ${item('admin-support', 'support', 'Support tickets', '#/admin?tab=support')}
      ${item('admin-account', 'profile', 'Admin account', '#/admin?tab=account')}
    </nav>
    <div class="side-foot"><button class="nav-item nav-btn" id="sideLogout">${navIcon('logout')}<span class="nav-label">Log out</span></button></div>`;
    const loAdmin = document.getElementById('sideLogout');
    if (loAdmin) loAdmin.onclick = doLogout;
    el.querySelectorAll('.nav-item').forEach((a) => a.addEventListener('click', () => document.body.classList.remove('sidebar-open')));
    bindPrimaryRail(el);
    const slAdmin = document.getElementById('supportLink');
    if (slAdmin) { slAdmin.href = '#/admin?tab=support'; slAdmin.title = 'Support tickets'; const t = slAdmin.querySelector('.support-link-text'); if (t) t.textContent = 'Tickets'; }
    return;
  }
  el.innerHTML = `
    <a class="side-brand" href="${browsingAsGuest() ? '#/' : signedInHomeHash()}"><span class="logo-anim"><img src="${esc(brandLogo())}" alt="${esc(brandName())} logo" class="side-logo"></span>
      <span class="nav-label side-brand-name">${panelBrand() ? esc(panelBrand().logoText) : 'Polo<em>Viral</em>'}</span></a>
    ${primaryRailHtml()}
    <nav class="side-nav">
      ${item('order', 'order', 'New order', orderHash())}
      ${ME ? item('orders', 'orders', 'My orders', '#/dashboard?tab=orders')
           : item('track', 'track', 'Track order', '#/', 'data-track-link="1"')}
      ${ME && ME.role === 'admin' ? '' : item('funds', 'funds', 'Add Funds', ME ? '#/dashboard?tab=wallet' : '#/signup')}
      ${item('bonus', 'bonus', 'Referrals / Bonus', ME ? '#/dashboard?tab=bonus' : '#/signup')}
      ${resellerCtaVisible() ? item('panel', 'panel', resellerLabel(), resellerHref()) : ''}
      ${item('profile', 'profile', 'Profile', ME ? '#/dashboard?tab=profile' : '#/login')}
      ${item('api', 'api', 'API', ME ? '#/dashboard?tab=api' : '#/signup')}
      ${ME && ME.impersonated ? item('admin', 'admin', directAdminLabel() === 'PANEL ADMIN' ? 'Panel admin' : 'Admin panel', directAdminHref()) : ''}
      ${item('support', 'support', 'Support', supportHref, supportExtra)}
    </nav>
    <div class="side-foot">
      ${ME ? `<button class="nav-item nav-btn" id="sideLogout">${navIcon('logout')}<span class="nav-label">Log out</span></button>`
           : `${item('login', 'login', 'Sign in', '#/login')}
              <a class="nav-item nav-cta" href="#/signup">${navIcon('order')}<span class="nav-label">Create account</span></a>`}
    </div>`;
  const lo = document.getElementById('sideLogout');
  if (lo) lo.onclick = doLogout;
  el.querySelectorAll('.nav-item').forEach((a) => a.addEventListener('click', () => {
    document.body.classList.remove('sidebar-open');
    if (a.dataset.trackLink) {
      if (!ME) window.__guestTrackFlow = true;
      window.__focusTrack = true;
      if ((location.hash.split('?')[0] || '#/') === '#/') focusTrackCard();
    }
  }));
  bindPrimaryRail(el);
  // Top-bar support shortcut follows the same route as the sidebar.
  const sl = document.getElementById('supportLink');
  if (sl) { sl.href = supportHref; if (supportExtra) { sl.target = '_blank'; sl.rel = 'noopener'; } else { sl.removeAttribute('target'); } }
}
// Primary navigation (New · Home · Track order · Wallet ·
// Account) lives VERTICALLY in the left rail — the owner's initial
// design — never in a bottom bar: at big zoom / large phone text a
// bottom bar can sit below the visible screen and strand the
// customer, while the fixed left rail is always on screen. The
// group is sticky at the top of the rail so it stays visible even
// if the rest of the sidebar is scrolled. It renders inside the
// sidebar (phone/big-zoom widths; desktop keeps the full sidebar)
// and route renders re-render the sidebar, so it cannot vanish
// after a tap. Taps are handled explicitly: same-hash destinations
// (New/Track on the guest landing) scroll/focus instead of relying on
// hashchange, which does not fire when the hash is unchanged.
function primaryRailActiveKey() {
  const h = location.hash.split('?')[0] || '#/';
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  if (h === '#/' || h === '#') {
    // Shop landing is never "Home" for a signed-in account: Home is
    // the dashboard. Preview/foreign/guest landing lights New/Track.
    if (browsingAsGuest()) return window.__primaryRailIntent === 'track' ? 'track' : 'new';
    return ['new', 'track'].includes(window.__primaryRailIntent) ? window.__primaryRailIntent : 'home';
  }
  if (h === '#/order') return 'new';
  if (h === '#/dashboard') {
    if (impersonatedByMini()) return 'track';
    if (!params.get('tab')) return 'home';
    const tab = params.get('tab');
    if (tab === 'wallet' || tab === 'history') return 'wallet';
    if (tab === 'orders' || tab === 'mass') return 'track';
    if (tab === 'profile') return 'account';
    return 'home';
  }
  if (h === '#/login' || h === '#/signup' || h === '#/forgot') return window.__primaryRailIntent === 'wallet' ? 'wallet' : 'account';
  if (h === '#/admin' || h === '#/panel-admin') {
    if (!isMainAdminPersona()) return 'admin';
    if (h === '#/panel-admin') return 'admin-panels';
    const tab = params.get('tab') || 'overview';
    return { overview: 'admin', orders: 'admin-orders', users: 'admin-users', services: 'admin-services', panels: 'admin-panels', providers: 'admin-providers', balances: 'admin-providers' }[tab] || 'admin';
  }
  return '';
}
function primaryRailVisible() {
  // Owner rule: these buttons ONLY when logged in, or for a guest
  // who is confirming an order / at checkout / tracking an order.
  // Never on the guest landing/main page or auth screens.
  return !!ME || !!window.__guestOrderFlow || !!window.__guestTrackFlow;
}
function setGuestOrderFlow(on) {
  window.__guestOrderFlow = !!on;
  renderPrimaryRail();
}
function primaryRailItems() {
  // [key, icon, full label, short rail label, href]
  const preview = shopPreview();
  if (preview) {
    return [
      ['new', 'order', 'Preview shop', 'Shop', '#/'],
      ['admin', 'admin', 'Back to panel admin', 'Admin', panelAdminBackHref(preview.slug)],
      ['track', 'track', 'Track order', 'Track', '#/'],
    ];
  }
  if (foreignPanelSession() && !(ME && ME.impersonated)) {
    return [
      ['new', 'order', 'New order', 'New', '#/'],
      ['track', 'track', 'Track order', 'Track', '#/'],
      ['account', 'profile', 'Account on another panel', 'Account', '#/login'],
    ];
  }
  if (ME && ME.mustChangePassword) {
    return [['account', 'profile', 'Change password', 'Password', location.hash || '#/login']];
  }
  if (impersonatedByMini()) {
    return [
      ['new', 'order', 'New order', 'New', '#/order'],
      ['track', 'orders', 'Orders', 'Orders', '#/dashboard?tab=orders'],
      ['admin', 'admin', 'Return to mini admin', 'Admin', directAdminHref()],
    ];
  }
  if (ME && (ME.role === 'mini_admin' || ME.role === 'tenant_mini_admin')) {
    return [['admin', 'admin', 'Mini Admin', 'Mini', ME.role === 'tenant_mini_admin' ? '#/panel-admin' : '#/admin']];
  }
  // Main admin rail — labelled admin sections only. No New/Home/
  // Track/Wallet/Account customer buttons: he sells the services,
  // he does not buy them from himself, and each button names the
  // admin section it opens.
  if (isMainAdminPersona()) {
    return [
      ['admin', 'admin', 'Admin overview', 'Overview', '#/admin'],
      ['admin-orders', 'orders', 'Admin orders', 'Orders', '#/admin?tab=orders'],
      ['admin-users', 'profile', 'Admin users', 'Users', '#/admin?tab=users'],
      ['admin-services', 'services', 'Admin services catalogue', 'Services', '#/admin?tab=services'],
      ['admin-panels', 'panel', 'Child panels (resellers)', 'Panels', '#/admin?tab=panels'],
      ['admin-providers', 'api', 'Providers & balances', 'Providers', '#/admin?tab=providers'],
    ];
  }
  return [
    ['new', 'order', 'New order', 'New', orderHash()],
    ['home', 'home', 'Home', 'Home', signedInHomeHash()],
    ['track', 'track', 'Track order', 'Track', accountSession() ? '#/dashboard?tab=orders' : '#/'],
    ['wallet', 'funds', 'Wallet', 'Wallet', accountSession() ? '#/dashboard?tab=wallet' : '#/signup'],
    ['account', 'profile', 'Account', 'Account', accountSession() ? '#/dashboard?tab=profile' : '#/login'],
    // Login-as actor: direct Admin access from the rail, no locked page.
    ...(ME && ME.impersonated
      ? [['admin', 'admin', directAdminLabel() === 'PANEL ADMIN' ? 'Panel admin' : 'Admin panel', 'Admin', directAdminHref()]]
      : []),
  ];
}
function primaryRailHtml() {
  if (!primaryRailVisible()) return '';
  const active = primaryRailActiveKey();
  const items = primaryRailItems().map(([key, icon, label, shortLabel, href]) =>
    `<a class="primary-rail-item${active === key ? ' on' : ''}" data-primary-rail="${key}" href="${href}" aria-label="${label}" title="${label}"${active === key ? ' aria-current="page"' : ''}>${navIcon(icon)}<span>${shortLabel}</span></a>`).join('');
  return `<nav class="primary-rail-nav" aria-label="${isMainAdminPersona() ? 'Admin sections' : 'Primary'}">${items}</nav>`;
}
function renderPrimaryRail() {
  // The primary buttons live inside the sidebar; refreshing them is
  // a sidebar re-render (which re-binds their tap handlers).
  renderSidebar();
}
function bindPrimaryRail(root) {
  if (!root) return;
  root.querySelectorAll('[data-primary-rail]').forEach((a) => a.addEventListener('click', (e) => {
    e.preventDefault();
    document.body.classList.remove('sidebar-open');
    const key = a.dataset.primaryRail;
    const href = a.getAttribute('href');
    window.__primaryRailIntent = key;
    if (browsingAsGuest() && (key === 'home' || key === 'wallet' || key === 'account')) { window.__guestOrderFlow = false; window.__guestTrackFlow = false; }
    if (browsingAsGuest() && key === 'new') { window.__guestOrderFlow = true; window.__guestTrackFlow = false; }
    if (browsingAsGuest() && key === 'track') window.__guestTrackFlow = true;
    const onHome = ['#/', '#', ''].includes(location.hash.split('?')[0] || '#/');
    if ((key === 'new' || (key === 'track' && browsingAsGuest())) && onHome) {
      renderPrimaryRail();
      if (key === 'track') { window.__focusTrack = true; focusTrackCard(); }
      else {
        const target = document.getElementById('catRoot') || document.querySelector('.grow-head');
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      return;
    }
    if (key === 'new' && (location.hash.split('?')[0] || '') === '#/order') {
      renderPrimaryRail();
      const target = document.getElementById('catRoot') || document.querySelector('.grow-head');
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    if (key === 'new') window.__focusServices = true;
    if (key === 'track' && browsingAsGuest()) window.__focusTrack = true;
    if (href.startsWith('/')) { location.href = href; return; }
    if (location.hash === href) {
      // Same destination tapped again: hashchange will not fire, so
      // re-route explicitly instead of leaving the page stuck.
      if (key === 'home') window.scrollTo({ top: 0, behavior: 'smooth' });
      route();
      return;
    }
    location.hash = href;
  }));
}
function focusTrackCard() {
  const t = document.getElementById('trackCode');
  if (t) { t.scrollIntoView({ behavior: 'smooth', block: 'center' }); t.focus(); }
  window.__focusTrack = false;
}
document.getElementById('menuBtn').onclick = (e) => {
  const open = document.body.classList.toggle('sidebar-open');
  e.currentTarget.setAttribute('aria-expanded', open ? 'true' : 'false');
};

// ---------------- WhatsApp + Telegram support ----------------
// Privacy: /api/config only exposes supportWhatsappEnabled /
// supportTelegramEnabled booleans. The accounts themselves are NEVER
// sent to the browser — customer buttons point at the server-side
// redirects /support/whatsapp and /support/telegram (with the tenant
// slug on path-based panels, so a reseller's customers reach the
// reseller, not the main panel). Only admin / panel-owner settings
// screens ever show the accounts. Unset channel = hidden everywhere.
function supportUrl(channel, orderCode) {
  const enabled = channel === 'telegram' ? CONFIG.supportTelegramEnabled : CONFIG.supportWhatsappEnabled;
  if (!enabled) return '';
  const q = new URLSearchParams();
  if (orderCode) q.set('order', orderCode);
  if (PANEL_SLUG) q.set('panel', PANEL_SLUG);
  const qs = q.toString();
  return `/support/${channel}${qs ? `?${qs}` : ''}`;
}
function waUrl(orderCode) { return supportUrl('whatsapp', orderCode); }
function tgUrl(orderCode) { return supportUrl('telegram', orderCode); }
function supportButtonsHtml(orderCode, small) {
  const cls = small ? 'btn small' : 'btn';
  return [
    CONFIG.supportWhatsappEnabled ? `<a class="${cls} whatsapp" target="_blank" rel="noopener" href="${waUrl(orderCode)}">${small ? 'WhatsApp' : 'Chat on WhatsApp'}</a>` : '',
    CONFIG.supportTelegramEnabled ? `<a class="${cls} telegram" target="_blank" rel="noopener" href="${tgUrl(orderCode)}">${small ? 'Telegram' : 'Chat on Telegram'}</a>` : '',
  ].filter(Boolean).join(' ');
}
// WhatsApp country selector: ALL selector countries with calling
// codes (main Admin + reseller Settings use the same list).
function whatsappCountryOptions(selected) {
  const sel = String(selected || 'KE').toUpperCase();
  return (CONFIG.countries || []).map((c) =>
    `<option value="${esc(c.code)}" data-calling-code="${esc(c.callingCode || '')}" ${c.code === sel ? 'selected' : ''}>${esc(c.name)} (+${esc(c.callingCode || '')})</option>`).join('');
}
function whatsappPreviewText(typedRaw, callingCode) {
  let typed = String(typedRaw || '').trim();
  if (!typed) return { text: '— (blank: WhatsApp buttons stay hidden)', ok: null };
  const link = /^(?:https?:\/\/)?(?:www\.)?wa\.me\/([^/?#]+)/i.exec(typed);
  if (link) typed = decodeURIComponent(link[1]);
  if (typed.startsWith('@') || /[A-Za-z]/.test(typed)) {
    const username = typed.replace(/^@/, '').replace(/\/+$/, '');
    const ok = /^[A-Za-z0-9](?:[A-Za-z0-9._]{1,28}[A-Za-z0-9])?$/.test(username) && /[A-Za-z]/.test(username);
    return { text: ok ? `https://wa.me/${username}` : 'Username must be 3–30 letters, numbers, dots or underscores', ok };
  }
  const hadPlus = typed.startsWith('+');
  let d = typed.replace(/\D/g, '');
  if (!hadPlus && d.startsWith('00')) d = d.slice(2);
  else if (!hadPlus && d.startsWith('0')) d = String(callingCode || '').replace(/\D/g, '') + d.slice(1);
  if (d.length < 7 || d.length > 15)
    return { text: `That becomes "${d}" — ${d.length} digits, but an international number needs 7–15`, ok: false };
  return { text: `https://wa.me/${d}`, ok: true };
}
function syncSupportFloats() {
  const wa = document.getElementById('waFloat');
  const tg = document.getElementById('tgFloat');
  if (!wa && !tg) return;
  const onAdmin = (location.hash || '').startsWith('#/admin') || (location.hash || '').startsWith('#/panel-admin')
    || isMainAdminPersona()
    || (ME && (ME.role === 'mini_admin' || ME.role === 'tenant_mini_admin')) || impersonatedByMini();
  if (wa) {
    if (CONFIG.supportWhatsappEnabled && !onAdmin) { wa.href = waUrl(); wa.classList.remove('hidden'); }
    else wa.classList.add('hidden');
  }
  if (tg) {
    if (CONFIG.supportTelegramEnabled && !onAdmin) { tg.href = tgUrl(); tg.classList.remove('hidden'); }
    else tg.classList.add('hidden');
  }
}
const syncWaFloat = syncSupportFloats;

// ---------------- Sticky checkout bar ----------------
// Persistent bottom bar on the order form and add-funds page: exact
// amount + the primary pay action, always visible without scrolling
// (owner bug: after inserting the email the pay option was below the
// fold and looked missing). One bar at a time; removed on route/tab
// changes so it never leaks onto other screens.
function showStickyBar(html) {
  let bar = document.getElementById('stickyBar');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'stickyBar';
    bar.className = 'sticky-bar';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Checkout');
    document.body.appendChild(bar);
  }
  bar.innerHTML = `<div class="sticky-bar-inner">${html}</div>`;
  document.body.classList.add('has-sticky-bar');
  if (!ME) { window.__guestOrderFlow = true; renderPrimaryRail(); }
  return bar;
}
function hideStickyBar() {
  const bar = document.getElementById('stickyBar');
  if (bar) bar.remove();
  document.body.classList.remove('has-sticky-bar');
}
// Instant-checkout transaction minimum (minor units) for a currency
// and processor, from /api/config — below this a checkout can never
// be processed.
function checkoutMinMinor(processorId, currency) {
  const table = processorId === 'flutterwave' ? CONFIG.flutterwaveMinimums
    : processorId === 'pawapay' ? CONFIG.pawapayMinimums
    : processorId === 'heleket' ? CONFIG.heleketMinimums : CONFIG.paystackMinimums;
  return (table || {})[currency] || 100;
}
function minorDisplay(currency, minor) {
  const zero = (CONFIG.flutterwaveZeroDecimal || []).includes(currency)
    || (CONFIG.pawapayZeroDecimal || []).includes(currency);
  const dec = zero && Number(minor) % 100 === 0 ? 0 : 2; // shown = charged exactly
  return `${currency} ${(minor / 100).toLocaleString(window.PV_LOCALE ? PV_LOCALE() : 'en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec })}`;
}
// Exact wallet-charge display: wallet debits are micro-exact, so the
// shown amount must carry sub-cent digits instead of minor rounding.
function exactDisplay(currency, chargeMicro, rate) {
  const amt = (chargeMicro / 1e6) * (rate || 1);
  let dec = amt === 0 ? 2 : Math.abs(amt) >= 1 ? 2 : Math.abs(amt) >= 0.01 ? 4 : 6;
  while (dec < 10 && Number(Math.abs(amt).toFixed(dec)) === 0) dec += 2;
  return `${currency} ${amt.toLocaleString(window.PV_LOCALE ? PV_LOCALE() : 'en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec })}`;
}

function fillCountries() {
  const sel = document.getElementById('countrySelect');
  sel.innerHTML = CONFIG.countries.map((c) => `<option value="${c.code}" ${c.code === COUNTRY ? 'selected' : ''}>${esc(c.name)} (${c.currency})</option>`).join('');
  sel.onchange = async () => {
    const c = CONFIG.countries.find((x) => x.code === sel.value);
    if (!c) return;
    await setCountry(c.code);
  };
}
// Country switch reprices in the new currency / country % WITHOUT
// losing the customer's place in the guided order flow: selections,
// link, quantity and email are kept, the catalogue is refetched.
async function setCountry(code) {
  const c = CONFIG.countries.find((x) => x.code === code);
  if (!c) return;
  COUNTRY = c.code; CURRENCY = c.currency;
  // Write ONLY the current panel+identity scope. Guest/preview picks
  // stay in that panel's guest scope; login-as picks stay in the
  // viewed account's scope; neither can leak back to the actor.
  const scope = currentPrefScope();
  PREF_SCOPE = scope;
  writePref(scope, 'country', COUNTRY);
  writePref(scope, 'currency', CURRENCY);
  if (window.PV_I18N && PV_I18N.setScope) PV_I18N.setScope(scope, COUNTRY);
  else if (window.PV_I18N) PV_I18N.onCountry(COUNTRY); // auto-language follows country
  const sel = document.getElementById('countrySelect');
  if (sel) sel.value = COUNTRY;
  if (ME && scope === userPrefScope(ME) && !ME.impersonated) {
    // Own account (customer, reseller owner, admin, mini): persist to
    // the account too. Login-as never changes the viewed account's
    // stored country — that stays disabled server-side as before.
    try { await api('/api/profile/country', { method: 'POST', body: { country: COUNTRY, referredBy: Number(localStorage.getItem('pv_ref') || 0) || undefined } }); }
    catch (e) { toast(e.message, true); }
    await refreshMe();
    // If the profile save failed, refreshMe restored the account
    // country into this user's scope — keep the select in sync.
    const s2 = document.getElementById('countrySelect'); if (s2) s2.value = COUNTRY;
  }
  const h = location.hash.split('?')[0] || '#/';
  const onOrderFlow = h === '#/' || h === '#' || h === '#/order';
  if (onOrderFlow) {
    const keep = { ...catState };
    const form = {};
    ['ordLink', 'ordQty', 'ordRuns', 'ordInterval', 'ordEmail', 'svcSearch', 'trackCode'].forEach((id) => {
      const el = document.getElementById(id); if (el) form[id] = el.value;
    });
    const dripWas = document.getElementById('ordDrip');
    form.__drip = !!(dripWas && dripWas.checked);
    try {
      catState.data = await api(`/api/catalogue?currency=${CURRENCY}&country=${COUNTRY}`);
      catState = { ...keep, data: catState.data };
      // Drop selections that no longer exist in the new catalogue.
      const plat = catState.data.platforms.find((p) => p.id === catState.platform);
      if (!plat) { catState.platform = null; catState.category = null; catState.service = null; }
      else {
        const cat = plat.categories.find((x) => x.id === catState.category);
        if (!cat) { catState.category = null; catState.service = null; }
        else if (!cat.services.find((s) => s.id === catState.service)) catState.service = null;
      }
      renderCatalogue();
      Object.entries(form).forEach(([id, v]) => { if (id === '__drip') return; const el = document.getElementById(id); if (el) { el.value = v; el.dispatchEvent(new Event('input')); } });
      const dripEl2 = document.getElementById('ordDrip');
      if (dripEl2 && form.__drip && !dripEl2.checked) { dripEl2.checked = true; dripEl2.dispatchEvent(new Event('change')); }
    } catch (e) { toast(e.message, true); }
  } else route();
}

// ---------------- Tasteful animations (owner request) ----------------
// Light, transform/opacity only, prefers-reduced-motion respected in
// CSS. Nothing here blocks checkout or covers amounts: the ticker and
// marquee are decorative (pointer-events none), confetti is a brief
// overlay that removes itself.
const REDUCED_MOTION = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
let tickerTimer = null;
// Service-icon marquee (owner: replace the galloping polo player
// with real service icons moving slowly up and down to the end,
// loop restarting immediately). Built from the same BRAND_GLYPHS
// as the platform grid so icons/colours match exactly. Two
// identical groups; CSS translates the track 0 -> -50%, putting
// group 2 exactly where group 1 started — seamless, no gap/jump.
// Each group repeats the sequence twice so one group is wider
// than any top bar. Duration is set from the measured group width
// for a slow constant drift (~28px/s) at any viewport.
// Decorative only; CSS hides it under prefers-reduced-motion.
const MARQUEE_SERVICES = ['TikTok','WhatsApp','Instagram','Telegram','Facebook','YouTube','X','Spotify','Threads','Reddit','Audiomack','Boomplay','Kick','Bluesky'];
function setupServiceMarquee() {
  const track = document.getElementById('svcMarqueeTrack');
  if (!track) return;
  const seq = MARQUEE_SERVICES.map((name, i) =>
    `<span class="svc-marquee-icon" style="--bd:${(i % 7) * 320}ms;--d:${(i % 7) * 320}ms">${brandIcon(name)}</span>`).join('');
  const group = `<div class="svc-marquee-group">${seq}${seq}</div>`;
  track.innerHTML = group + group;
  const apply = () => {
    const w = track.scrollWidth / 2;
    if (w > 0) track.style.setProperty('--marquee-dur', `${(w / 28).toFixed(1)}s`);
  };
  apply();
  if (window.ResizeObserver) new ResizeObserver(apply).observe(track);
}
// Live activity ticker (original pill) in its own lane below the
// main top-bar row, fed ONLY by real recent paid orders; hidden
// entirely when there are none, and CSS removes the lane at widths
// where it cannot fit without overlapping the other animations.
async function loadLiveTicker() {
  const box = document.getElementById('liveTicker');
  const lane = document.getElementById('liveTickerLane');
  try {
    const r = await api('/api/recent-orders');
    // Always-visible counting strip next to the logo: real figures,
    // count-up animated, shown even when there are no orders yet.
    countUp(document.getElementById('topStatOrders'), Number(r.panelOrders || 0));
    countUp(document.getElementById('topStatServices'), Number(r.servicesCount || 0));
    countUp(document.getElementById('topStatCountries'), Number(r.countriesCount || (CONFIG.countries || []).length));
    if (!box) return;
    if (!r.orders || !r.orders.length) { box.classList.add('hidden'); if (lane) lane.classList.add('hidden'); return; }
    let i = 0;
    const draw = () => {
      const o = r.orders[i % r.orders.length]; i++;
      box.innerHTML = `<span class="proof-dot"></span><span class="ticker-text"><b>${esc(o.who)}</b> ordered ${Number(o.quantity).toLocaleString(window.PV_LOCALE ? PV_LOCALE() : 'en-US')} ${esc(o.what)} · ${esc(timeAgo(o.createdAt))}</span>`;
      box.classList.remove('hidden');
      if (lane) lane.classList.remove('hidden');
      if (!REDUCED_MOTION) { box.classList.remove('ticker-in'); void box.offsetWidth; box.classList.add('ticker-in'); }
    };
    draw();
    if (tickerTimer) clearInterval(tickerTimer);
    if (r.orders.length > 1) tickerTimer = setInterval(draw, 6000);
  } catch (_) { box.classList.add('hidden'); if (lane) lane.classList.add('hidden'); }
}
// Panel-orders count-up (real number, animated presentation only).
function countUp(el, target) {
  if (!el) return;
  if (REDUCED_MOTION || !target) { el.textContent = Number(target || 0).toLocaleString(window.PV_LOCALE ? PV_LOCALE() : 'en-US'); return; }
  const t0 = performance.now(); const dur = 1600;
  const tick = (t) => {
    const p = Math.min(1, (t - t0) / dur);
    el.textContent = Math.round(target * (1 - Math.pow(1 - p, 3))).toLocaleString(window.PV_LOCALE ? PV_LOCALE() : 'en-US');
    if (p < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
// Payment-success confetti burst + animated checkmark. Brief, then gone.
function celebrate() {
  if (REDUCED_MOTION) return;
  const wrap = document.createElement('div');
  wrap.className = 'confetti-wrap'; wrap.setAttribute('aria-hidden', 'true');
  const colours = ['#b6f34a', '#14e0c8', '#c9a227', '#eef5f0'];
  for (let n = 0; n < 42; n++) {
    const p = document.createElement('i');
    p.style.left = `${8 + Math.random() * 84}%`;
    p.style.background = colours[n % colours.length];
    p.style.setProperty('--dx', `${(Math.random() - 0.5) * 180}px`);
    p.style.setProperty('--rot', `${Math.random() * 540 - 270}deg`);
    p.style.animationDelay = `${Math.random() * 0.25}s`;
    wrap.appendChild(p);
  }
  document.body.appendChild(wrap);
  setTimeout(() => wrap.remove(), 2600);
}
function successCheckHtml() {
  return `<span class="success-check" aria-hidden="true"><svg viewBox="0 0 52 52"><circle cx="26" cy="26" r="24"/><path d="M14 27l8 8 16-17"/></svg></span>`;
}

// Brand-coloured animated platform icons (owner request): each
// network's icon animates in its own brand colours — TikTok note in
// cyan/magenta glitch, Instagram gradient ring, Facebook blue wave,
// YouTube red play pulse, WhatsApp green bubble, Telegram plane
// glide, X flip, Threads swirl, Spotify arcs, Audiomack equaliser,
// Boomplay note, Reddit orange bob, Kick green, Bluesky blue.
// Original simple SVG glyphs drawn here (no copied logo assets);
// unknown/auto-created platforms fall back to the letter badge.
// Transform/opacity only, staggered via --d, hover/tap intensifies,
// prefers-reduced-motion leaves them static (CSS).
const BRAND_GLYPHS = [
  ['tiktok', ['tiktok'], `<g class="bi-glitch-c"><path d="M14.5 3v10.6a4.1 4.1 0 1 1-2.9-3.9V6.4a6.6 6.6 0 0 0 2.9 4V3z"/><path d="M14.5 3c.3 2.2 1.8 3.7 4 4.1v2.5a6.4 6.4 0 0 1-4-1.3z"/></g><g class="bi-glitch-m"><path d="M14.5 3v10.6a4.1 4.1 0 1 1-2.9-3.9V6.4a6.6 6.6 0 0 0 2.9 4V3z"/><path d="M14.5 3c.3 2.2 1.8 3.7 4 4.1v2.5a6.4 6.4 0 0 1-4-1.3z"/></g><g class="bi-glitch-w"><path d="M14.5 3v10.6a4.1 4.1 0 1 1-2.9-3.9V6.4a6.6 6.6 0 0 0 2.9 4V3z"/><path d="M14.5 3c.3 2.2 1.8 3.7 4 4.1v2.5a6.4 6.4 0 0 1-4-1.3z"/></g>`],
  ['instagram', ['instagram'], `<g class="bi-ring"><rect x="3.5" y="3.5" width="17" height="17" rx="5" fill="none" stroke="#e1306c" stroke-width="2.2"/><circle cx="12" cy="12" r="4" fill="none" stroke="#f77737" stroke-width="2.2"/><circle cx="17.2" cy="6.8" r="1.5" fill="#fcaf45"/></g>`],
  ['facebook', ['facebook'], `<circle cx="12" cy="12" r="9.5" fill="#1877f2"/><path class="bi-wave" d="M14.2 21v-6.6h2.4l.4-2.9h-2.8V9.6c0-.8.3-1.4 1.5-1.4h1.4V5.6c-.3 0-1.2-.1-2.2-.1-2.2 0-3.7 1.3-3.7 3.8v2.2H8.8v2.9h2.4V21z" fill="#fff"/>`],
  ['youtube', ['youtube'], `<rect x="2.5" y="5.5" width="19" height="13" rx="3.6" fill="#ff0033"/><path class="bi-play" d="M10 9.2v5.6L15.2 12z" fill="#fff"/>`],
  ['whatsapp', ['whatsapp'], `<g class="bi-bubble"><path d="M12 3a9 9 0 0 0-7.8 13.5L3 21l4.6-1.2A9 9 0 1 0 12 3z" fill="#25d366"/><path d="M8.8 7.6c.2-.5.5-.5.8-.5h.6c.2 0 .4 0 .6.4l.8 1.9c.1.2 0 .5-.1.7l-.6.7a6.4 6.4 0 0 0 2.8 2.8l.7-.6c.2-.2.5-.2.7-.1l1.9.8c.4.2.4.4.4.6v.6c0 .3-.2.7-.7.8-4.9.6-9.4-3.9-8.8-8.8.1-.5.5-.7.9-.3z" fill="#fff"/></g>`],
  ['telegram', ['telegram'], `<circle cx="12" cy="12" r="9.5" fill="#229ed9"/><path class="bi-plane" d="M18.6 5.8 6.9 10.3c-.8.3-.8 1.3.1 1.6l2.9.9 1.1 3.4c.2.6 1 .8 1.5.3l1.6-1.5 2.9 2.1c.6.4 1.4.1 1.6-.6l1.7-9.6c.2-.9-.7-1.5-1.7-1.1z" fill="#fff"/>`],
  ['threads', ['threads'], `<circle cx="12" cy="12" r="9.5" fill="#111"/><path class="bi-swirl" d="M16.8 9.2a5.4 5.4 0 1 0 .7 5.6M15.9 8.6a3.6 3.6 0 1 0 1 4.9c.7.5 1.9.2 2.3-.7" fill="none" stroke="#fff" stroke-width="1.9" stroke-linecap="round"/>`],
  ['x', ['twitter', 'x'], `<rect x="3" y="3" width="18" height="18" rx="4.5" fill="#000" stroke="#3a3a3a"/><path class="bi-flip" d="M7 6.5 17 17.5M17 6.5 7 17.5" stroke="#fff" stroke-width="2.4" stroke-linecap="round"/>`],
  ['spotify', ['spotify'], `<circle cx="12" cy="12" r="9.5" fill="#1db954"/><g fill="none" stroke="#0b100e" stroke-width="1.9" stroke-linecap="round"><path class="bi-arc" d="M7 9.6a7.4 7.4 0 0 1 10 .8"/><path class="bi-arc d1" d="M7.6 12.4a6 6 0 0 1 8.2.6"/><path class="bi-arc d2" d="M8.2 15a4.6 4.6 0 0 1 6.2.5"/></g>`],
  ['audiomack', ['audiomack'], `<rect x="3" y="3" width="18" height="18" rx="4.5" fill="#ffa200"/><g fill="#141414"><rect class="bi-eq" x="6" y="9" width="2.4" height="7" rx="1.2"/><rect class="bi-eq d1" x="9.6" y="6.5" width="2.4" height="11.5" rx="1.2"/><rect class="bi-eq d2" x="13.2" y="8" width="2.4" height="9" rx="1.2"/><rect class="bi-eq d3" x="16.8" y="10.5" width="2.4" height="5.5" rx="1.2"/></g>`],
  ['boomplay', ['boomplay'], `<circle cx="12" cy="12" r="9.5" fill="#00bfa6"/><g class="bi-note"><path d="M15.5 6v8.3a3.4 3.4 0 1 1-2.4-3.2V8.6a5.4 5.4 0 0 0 2.4 3.2V6z" fill="#fff"/><path d="M15.5 6c.2 1.8 1.4 3 3.2 3.3v2a5.2 5.2 0 0 1-3.2-1z" fill="#ffe082"/></g>`],
  ['reddit', ['reddit'], `<g class="bi-bob"><circle cx="12" cy="13" r="8" fill="#ff4500"/><path d="M12 5.5 15 2.8" stroke="#ff4500" stroke-width="1.8" stroke-linecap="round"/><circle cx="16" cy="2.6" r="1.6" fill="#ff4500"/><circle cx="9" cy="12.4" r="1.5" fill="#fff"/><circle cx="15" cy="12.4" r="1.5" fill="#fff"/><path d="M8.6 16.2a4.6 4.6 0 0 0 6.8 0" fill="none" stroke="#fff" stroke-width="1.7" stroke-linecap="round"/></g>`],
  ['kick', ['kick'], `<rect x="3" y="3" width="18" height="18" rx="4" fill="#53fc18"/><path class="bi-kick" d="M8 5.5v13M15.8 5.5 10.4 12l5.6 6.5" fill="none" stroke="#0b100e" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round"/>`],
  ['bluesky', ['bluesky'], `<g class="bi-flap"><path d="M12 12C9.8 8.6 6.4 6.4 3.6 6.2c.4 3.6 2 6.6 4.4 8.2 1.6 1 3.2.8 4-.4z" fill="#1185fe"/><path d="M12 12c2.2-3.4 5.6-5.6 8.4-5.8-.4 3.6-2 6.6-4.4 8.2-1.6 1-3.2.8-4-.4z" fill="#38a1ff"/><path d="M12 12v7.5" stroke="#1185fe" stroke-width="2" stroke-linecap="round"/></g>`],
  ['snapchat', ['snapchat'], `<path class="bi-bob" d="M12 3.4c3 0 5 2.2 5 5.4 0 1.6.5 2.6 1.6 3.4.5.4.3 1.1-.3 1.3-.7.3-1 .8-1.1 1.6 0 .6-.5 1-1.1 1-1.3 0-2-.6-4.1-.6s-2.8.6-4.1.6c-.6 0-1.1-.4-1.1-1-.1-.8-.4-1.3-1.1-1.6-.6-.2-.8-.9-.3-1.3C6.5 11.4 7 10.4 7 8.8 7 5.6 9 3.4 12 3.4z" fill="#fffc00" stroke="#c9b800"/>`],
  ['twitch', ['twitch'], `<path class="bi-bob" d="M5 3.5h15v10.6l-3.8 3.8h-4.4L8.9 21H6.2v-3.1H4z" fill="#9146ff"/><path d="M10 8v4.4M14.8 8v4.4" stroke="#fff" stroke-width="2.2" stroke-linecap="round"/>`],
  ['discord', ['discord'], `<path class="bi-bob" d="M6.5 5.5A14 14 0 0 1 12 4.6c1.9 0 3.7.3 5.5.9 1.4 2.3 2 4.8 1.8 7.6-1.3 1-2.8 1.7-4.4 2l-.7-1.2a10 10 0 0 1-4.4 0l-.7 1.2c-1.6-.3-3.1-1-4.4-2-.2-2.8.4-5.3 1.8-7.6z" fill="#5865f2"/><circle cx="9.2" cy="12" r="1.4" fill="#fff"/><circle cx="14.8" cy="12" r="1.4" fill="#fff"/>`],
  ['linkedin', ['linkedin'], `<rect x="3" y="3" width="18" height="18" rx="3.5" fill="#0a66c2"/><path class="bi-wave" d="M7.4 10v7M7.4 7v.1M11 17v-3.8c0-1.2.8-2 1.9-2s1.9.8 1.9 2V17" fill="none" stroke="#fff" stroke-width="2.3" stroke-linecap="round"/>`],
  ['pinterest', ['pinterest'], `<circle cx="12" cy="12" r="9.5" fill="#e60023"/><path class="bi-bob" d="M13.8 6.4a4.7 4.7 0 0 0-1.5 9.2l-.9 3.6 2-4.9a4.7 4.7 0 1 0-1.6-7.9z" fill="#fff"/>`],
  ['soundcloud', ['soundcloud'], `<g fill="#ff5500"><rect class="bi-eq" x="3.4" y="10" width="1.8" height="6" rx=".9"/><rect class="bi-eq d1" x="6.2" y="8" width="1.8" height="9" rx=".9"/><rect class="bi-eq d2" x="9" y="9.4" width="1.8" height="7.6" rx=".9"/><path d="M12 17.6V8.2a5.6 5.6 0 0 1 5.2 3.4A3.7 3.7 0 0 1 16.4 19H12z"/></g>`],
];
function brandIcon(name, size) {
  const key = String(name || '').toLowerCase().replace(/[^a-z]/g, '');
  const hit = BRAND_GLYPHS.find(([, keys]) => keys.some((k) => (k.length <= 2 ? key === k : key.includes(k))));
  if (!hit) return `<span class="plat-icon${size ? ' ' + size : ''}" aria-hidden="true">${esc((name || '?').trim().charAt(0).toUpperCase())}</span>`;
  return `<span class="plat-icon brand brand-${hit[0]}${size ? ' ' + size : ''}" aria-hidden="true"><svg viewBox="0 0 24 24" width="24" height="24" focusable="false">${hit[2]}</svg></span>`;
}

function brandKey(name) {
  const key = String(name || '').toLowerCase().replace(/[^a-z]/g, '');
  const hit = BRAND_GLYPHS.find(([, keys]) => keys.some((k) => (k.length <= 2 ? key === k : key.includes(k))));
  return hit ? hit[0] : 'default';
}

// ---------------- Home / guided new-order flow ----------------
// Owner's reference layout: "What would you like to grow?", step
// indicator 1 Network -> 2 Category -> 3 Service -> 4 Order, a
// "Find a service" search, then one clear step card at a time.
// Back steps keep earlier selections; search jumps straight to a
// service. Prices are in the customer's currency at their country %.
let catState = { platform: null, category: null, service: null, data: null };
let lastRenderedCatStep = null;
// Step 4 is the checkout sheet: on phones it sits up under the
// header (the grow heading + Find-a-service card hide) and is
// compact, instead of starting far down the page below them.
function setOrderSheet(open, root) {
  document.body.classList.toggle('order-checkout-open', !!open);
  if (root) root.classList.toggle('order-sheet', !!open);
}
// Category/services steps live in browser history (p/c/s hash params)
// so Back — browser, phone gesture, in-page button, step bar — steps
// back one level (service -> services -> categories -> networks)
// instead of leaving the flow / doing nothing.
let catNavStack = [];
let catPopSuppress = '';
const catSel = () => ({ platform: catState.platform || null, category: catState.category || null, service: catState.service || null });
const catSelKey = (x) => `${x.platform || ''}:${x.category || ''}:${x.service || ''}`;
function catHashFor(sel) {
  const base = (location.hash.split('?')[0] || '#/');
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  ['p', 'c', 's'].forEach((k) => params.delete(k));
  if (sel.platform) params.set('p', sel.platform);
  if (sel.platform && sel.category) params.set('c', sel.category);
  if (sel.platform && sel.category && sel.service) params.set('s', sel.service);
  const q = params.toString();
  return `${base === '#' ? '#/' : base}${q ? `?${q}` : ''}`;
}
function catSelFromHash() {
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  const num = (k) => { const v = Number(params.get(k)); return Number.isFinite(v) && v > 0 ? v : null; };
  const platform = num('p'); const category = platform ? num('c') : null; const service = category ? num('s') : null;
  return { platform, category, service };
}
function pushCatHistory() {
  const sel = catSel();
  if (!catNavStack.length || catSelKey(catNavStack[catNavStack.length - 1]) !== catSelKey(sel)) catNavStack.push(sel);
  const h = catHashFor(sel);
  if (location.hash !== h) history.pushState({ pvCat: sel }, '', h);
}
function replaceCatHistory() {
  const sel = catSel();
  catNavStack = [sel];
  const h = catHashFor(sel);
  if (location.hash !== h) history.replaceState({ pvCat: sel }, '', h);
}
// In-page Back / X / step-bar: step back inside this panel only.
function goBackCat(target) {
  // In-app Back/X/step taps NEVER use history.back(): the previous
  // browser entry can be the main-panel panel-admin page the owner
  // came from, and crossing it ended login-as and dumped him back
  // on PoloViral. Step back inside this panel's catalogue instead,
  // preserving the viewed user session exactly as it is.
  catState.platform = target.platform; catState.category = target.category; catState.service = target.service;
  const idx = catNavStack.map(catSelKey).lastIndexOf(catSelKey(target));
  catNavStack = idx >= 0 ? catNavStack.slice(0, idx + 1) : [target];
  const h = catHashFor(target);
  if (location.hash !== h) history.replaceState({ pvCat: target }, '', h);
  renderCatalogue();
  const root = document.getElementById('catRoot');
  if (root) root.scrollIntoView({ block: 'start' });
}
function closeOrderSheet() {
  goBackCat({ platform: catState.platform, category: catState.category, service: null });
}
let proofTimer = null;
function timeAgo(iso) {
  const then = new Date(String(iso).replace(' ', 'T') + 'Z').getTime();
  const mins = Math.max(0, Math.round((Date.now() - then) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'} ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs} hour${hrs === 1 ? '' : 's'} ago`;
  const days = Math.round(hrs / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}
async function viewHome(cleanOrder = false) {
  const miniLoginAs = impersonatedByMini();
  // Landing/marketing content is guest-only. Signed-in ordering is a
  // clean section page: no reseller hero/pitch, proof, stat chips or
  // guest track card — those users track from dashboard Orders. The
  // left rail's New button is where services appear.
  const landing = browsingAsGuest() && !cleanOrder;
  app.innerHTML = `
    ${landing ? shopPreviewBannerHtml() : ''}
    ${landing ? resellerHeroHtml() : ''}
    ${landing ? '<div class="stat-chips" id="statChips"></div>' : ''}
    <div class="grow-head">
      <p class="eyebrow">${landing ? 'Start an order' : 'New order'}</p>
      <h1>What would you like to grow?</h1>
      <p class="muted">Choose social media, a category and a service to place your order.</p>
    </div>
    ${landing ? '<div id="proofToast"></div>' : ''}
    <div class="steps" id="stepBar" aria-label="Order steps"></div>
    <div class="card find-card">
      <div class="row find-head"><h3>Find a service</h3>
        <button class="btn small" id="refreshSvc">Refresh services</button></div>
      <input id="svcSearch" placeholder="Enter service ID or service name" autocomplete="off">
      <div id="svcSearchOut"></div>
    </div>
    <div class="card" id="catRoot"><p class="muted">Loading services…</p></div>
    ${landing ? `<div class="card" id="trackCard"><h2>Track an order</h2>
      <div class="row"><input id="trackCode" class="grow" placeholder="Order ID, e.g. PV-AB12CD">
      <button class="btn primary" id="trackBtn">Track</button></div>
      <div id="trackOut"></div></div>` : ''}
    ${landing ? resellerSectionHtml() : ''}`;
  wireShopPreviewBanner(app);
  const trackBtn = document.getElementById('trackBtn');
  if (trackBtn) trackBtn.onclick = async () => {
    if (browsingAsGuest()) { window.__guestTrackFlow = true; renderPrimaryRail(); }
    const code = document.getElementById('trackCode').value.trim();
    const out = document.getElementById('trackOut');
    try {
      const o = await api(`/api/track?code=${encodeURIComponent(code)}`);
      const deliveredPct = o.quantity > 0 && o.remains != null
        ? Math.max(0, Math.min(100, Math.round(((o.quantity - o.remains) / o.quantity) * 100)))
        : (o.status === 'Completed' ? 100 : 0);
      out.innerHTML = `${o.paymentState === 'paid' || !o.paymentState ? `<div class="paid-banner">${successCheckHtml()}<span>Payment confirmed — your order is being processed.</span></div>` : ''}
        <div class="kv"><span data-no-i18n>${esc(o.service)}</span>${orderStatusHtml(o)}</div>
        <div class="kv"><span>Quantity</span><span>${o.quantity}${o.remains != null ? ` · remains ${o.remains}` : ''}</span></div>
        ${countsKv(o)}
        <div class="progress" role="progressbar" aria-valuenow="${deliveredPct}" aria-valuemin="0" aria-valuemax="100" aria-label="Delivery progress"><i style="--pct:${deliveredPct / 100}"></i></div>
        <p class="muted" style="margin:4px 0 10px">${deliveredPct}% delivered</p>
        ${o.paymentState && o.paymentState !== 'paid' ? `<div class="kv"><span>Payment</span>${paymentStatusHtml(o)}</div>` : ''}
        ${o.cancelledBy ? `<div class="kv"><span>Cancelled by</span><span>${esc(o.cancelledBy)}${o.cancelReason ? ` — ${esc(o.cancelReason)}` : ''}</span></div>` : ''}
        ${o.refundedMicro ? `<div class="kv"><span>Refund</span><span>Refund recorded for this order — wallet orders are credited back automatically; checkout payments are refunded to the payment method via support.</span></div>` : ''}
        ${(shopPreview() || foreignPanelSession()) ? `<p class="muted">${shopPreview() ? 'Preview only — payment retry is disabled while previewing your shop.' : 'You are signed in to a different panel — log out to retry payment on this panel.'}</p>` : ''}
        ${o.canRetryPayment && (!ME || accountSession()) ? `<label for="trackPayEmail">Email for payment receipt &amp; order recovery</label>
        <input id="trackPayEmail" type="email" autocomplete="email" placeholder="you@email.com (leave blank to reuse the email from your first payment)" value="${accountSession() ? esc(ME.email) : ''}">` : ''}
        ${(o.canCheckPayment || o.canRetryPayment) && (!ME || accountSession()) ? `<div class="row">${o.canCheckPayment ? `<button class="btn small" id="trackCheckPay">Check payment status</button>` : ''}${o.canRetryPayment ? `<button class="btn small lime" id="trackRetryPay">Retry payment${o.payAmount ? ` ${esc(o.payAmount)}` : ''}</button>` : ''}</div>` : ''}
        ${o.refillStatus ? `<div class="kv"><span>Refill</span><span>${esc(o.refillStatus)}</span></div>` : ''}
        ${(CONFIG.supportWhatsappEnabled || CONFIG.supportTelegramEnabled) ? `<div class="kv"><span>Need help with this order?</span><span class="row">${supportButtonsHtml(o.code, true)}</span></div>` : ''}`;
      const tcp = document.getElementById('trackCheckPay');
      if (tcp) tcp.onclick = async () => {
        tcp.disabled = true;
        try { const r = await api('/api/orders/check-payment', { method: 'POST', body: { code: o.code } });
          toast(r.message, r.state === 'failed' || r.state === 'mismatch'); document.getElementById('trackBtn').click();
        } catch (e) { toast(e.message, true); tcp.disabled = false; }
      };
      const trp = document.getElementById('trackRetryPay');
      if (trp) trp.onclick = async () => {
        if (trp.disabled) return; trp.disabled = true;
        const emEl = document.getElementById('trackPayEmail');
        try { const r = await api('/api/orders/retry-payment', { method: 'POST', body: { code: o.code, country: COUNTRY, email: emEl ? emEl.value : undefined } });
          if (r.redirectUrl) { toast(r.message || 'Redirecting to checkout…'); location.href = r.redirectUrl; return; }
          toast(r.message || 'Checkout started');
        } catch (e) { toast(e.message, true); trp.disabled = false; }
      };
    } catch (e) { out.innerHTML = `<p class="status-Cancelled">${esc(e.message)}</p>`; }
  };
  // Search: match service ID or name across the whole catalogue and
  // jump straight to that service's order form (step 4).
  const searchEl = document.getElementById('svcSearch');
  searchEl.oninput = () => {
    const out = document.getElementById('svcSearchOut');
    const q = searchEl.value.trim().toLowerCase();
    if (!q || !catState.data) { out.innerHTML = ''; return; }
    const hits = [];
    catState.data.platforms.forEach((p) => p.categories.forEach((c) => c.services.forEach((s) => {
      if (String(s.id) === q || s.name.toLowerCase().includes(q)) hits.push({ p, c, s });
    })));
    out.innerHTML = hits.length
      ? hits.slice(0, 12).map(({ p, c, s }) => `<button type="button" class="kv svc-hit" data-hit="${p.id}:${c.id}:${s.id}">
          <span><b data-no-i18n>${esc(s.name)}</b><br><small class="muted">${esc(p.name)} · ${esc(c.name)} · ID ${s.id}</small><br>${serviceStatusHtml(s)}</span>
          <span class="row"><b>${esc(s.price)}</b><span class="chev">›</span></span></button>`).join('')
      : '<p class="muted">No service matches that search.</p>';
    out.querySelectorAll('[data-hit]').forEach((el) => el.onclick = () => {
      const [pid, cid, sid] = el.dataset.hit.split(':').map(Number);
      catState.platform = pid; catState.category = cid; catState.service = sid;
      searchEl.value = ''; out.innerHTML = '';
      pushCatHistory();
      renderCatalogue(); // entering step 4 scrolls the sheet up itself
    });
  };
  document.getElementById('refreshSvc').onclick = async (e) => {
    const refreshBtn = e.currentTarget;
    const refreshLabel = refreshBtn.textContent;
    refreshBtn.disabled = true;
    refreshBtn.textContent = 'Refreshing…';
    const form = {};
    ['ordLink', 'ordQty', 'ordRuns', 'ordInterval', 'ordEmail', 'svcSearch', 'trackCode'].forEach((id) => {
      const el = document.getElementById(id); if (el) form[id] = el.value;
    });
    const dripWas = document.getElementById('ordDrip');
    try {
      const keep = { ...catState };
      catState.data = await api(`/api/catalogue?currency=${CURRENCY}&country=${COUNTRY}`);
      catState = { ...keep, data: catState.data };
      renderCatalogue();
      Object.entries(form).forEach(([id, v]) => { const el = document.getElementById(id); if (el) { el.value = v; el.dispatchEvent(new Event('input')); } });
      const dripEl2 = document.getElementById('ordDrip');
      if (dripEl2 && dripWas && dripWas.checked && !dripEl2.checked) { dripEl2.checked = true; dripEl2.dispatchEvent(new Event('change')); }
      toast('Services refreshed');
    } catch (err) { toast(err.message, true); }
    const liveBtn = document.getElementById('refreshSvc');
    if (liveBtn) { liveBtn.disabled = false; liveBtn.textContent = refreshLabel; }
  };
  if (landing) loadProofAndStats();
  try {
    catState.data = await api(`/api/catalogue?currency=${CURRENCY}&country=${COUNTRY}`);
    const fromHash = catSelFromHash();
    if (fromHash.platform) { catState.platform = fromHash.platform; catState.category = fromHash.category; catState.service = fromHash.service; }
    catNavStack = [catSel()];
    renderCatalogue();
  } catch (e) {
    document.getElementById('catRoot').innerHTML = `<p class="status-Cancelled">${esc(e.message)}</p>
      <button class="btn primary" id="catRetry">Try again</button>`;
    document.getElementById('catRetry').onclick = () => viewHome(cleanOrder);
  }
  if (window.__focusTrack) focusTrackCard();
  else if (window.__focusServices) {
    window.__focusServices = false;
    const target = document.getElementById('catRoot') || document.querySelector('.grow-head');
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}
// Social-proof toast + stat chips from REAL orders only. With zero
// recent orders the toast stays hidden — never fabricated.
async function loadProofAndStats() {
  if (impersonatedByMini()) return;
  if (proofTimer) { clearInterval(proofTimer); proofTimer = null; }
  try {
    const r = await api('/api/recent-orders');
    const chips = document.getElementById('statChips');
    if (chips) {
      let spend = '';
      if (ME) { try { const w = await api('/api/wallet'); spend = `<span class="stat-chip">Your spending: ${esc(w.spending || w.balance)}</span>`; } catch (_) {} }
      chips.innerHTML = `<span class="stat-chip">Panel orders: <b id="panelOrdersCount">0</b></span>${spend}`;
      countUp(document.getElementById('panelOrdersCount'), Number(r.panelOrders || 0));
    }
    const box = document.getElementById('proofToast');
    if (!box || !r.orders || !r.orders.length) return;
    let i = 0;
    const draw = () => {
      const o = r.orders[i % r.orders.length]; i++;
      box.innerHTML = `<div class="proof-toast"><span class="proof-dot"></span>
        <span class="grow"><b>${esc(o.who)}</b> ordered ${Number(o.quantity).toLocaleString(window.PV_LOCALE ? PV_LOCALE() : 'en-US')} ${esc(o.what)}</span>
        <small class="muted">${esc(timeAgo(o.createdAt))}</small>
        <button class="proof-x" id="proofX" aria-label="Dismiss">×</button></div>`;
      document.getElementById('proofX').onclick = () => {
        box.innerHTML = '';
        if (proofTimer) { clearInterval(proofTimer); proofTimer = null; }
      };
    };
    draw();
    if (r.orders.length > 1) proofTimer = setInterval(draw, 6000);
  } catch (_) { /* proof is decorative; never block ordering */ }
}
// Real-status icons: the glyph/colour always come from server state
// (service dispatchable/hidden, wallet balance, processor availability),
// never from the step the UI happens to be showing.
const STATUS_ICONS = { live: '●', ready: '●', hidden: '◐', pending: '◐', unavailable: '○', warn: '▲', blocked: '✕' };
function statusIconHtml(kind, label) {
  const k = STATUS_ICONS[kind] ? kind : 'pending';
  return `<span class="svc-status svc-status-${k}" role="status" aria-label="${esc(label || k)}"><span aria-hidden="true">${STATUS_ICONS[k]}</span>${label ? ` ${esc(label)}` : ''}</span>`;
}
function serviceStatusHtml(svc) {
  if (!svc) return '';
  const kind = svc.status || (svc.dispatchable === false ? 'unavailable' : 'live');
  const label = svc.statusLabel || (kind === 'live' ? 'Live' : kind === 'hidden' ? 'Hidden on this panel' : 'Unavailable');
  const feats = [svc.cancel ? 'Cancel supported' : '', svc.dripfeed ? 'Drip-feed' : ''].filter(Boolean);
  return `${statusIconHtml(kind, label)}${feats.length ? ` <span class="muted">${feats.join(' · ')}</span>` : ''}`;
}
const ORDER_STATUS_ICONS = { Pending: ['pending', '◐'], 'In Progress': ['live', '●'], Completed: ['ready', '✓'],
  Partial: ['warn', '▲'], Cancelled: ['blocked', '✕'], Refunded: ['blocked', '↩'] };
function orderStatusHtml(o) {
  const status = (o && o.status) || 'Pending';
  const [kind, glyph] = ORDER_STATUS_ICONS[status] || ['pending', '◐'];
  return `<b class="status-${status.replace(' ', '')} order-status" role="status" aria-label="Order status: ${esc(status)}"><span class="svc-status svc-status-${kind}" aria-hidden="true">${glyph}</span> ${esc(status)}</b>`;
}
function paymentStatusHtml(o) {
  if (!o || !o.paymentState || o.paymentState === 'paid') return '';
  const kind = o.paymentState === 'awaiting_payment' ? 'pending' : 'blocked';
  return `<span class="status-Pending">${statusIconHtml(kind)} ${esc(o.paymentLabel || o.paymentState)}${o.payAmount ? ` · ${esc(o.payAmount)}` : ''}</span>`;
}
function currentStep() {
  // A step only counts as done when the selection still exists in the
  // live catalogue — a stale/deep-linked id never shows a fake ✓.
  const data = catState.data;
  const plat = data && catState.platform ? data.platforms.find((x) => x.id === catState.platform) : null;
  if (!plat) return 1;
  const cat = catState.category ? plat.categories.find((x) => x.id === catState.category) : null;
  if (!cat) return 2;
  if (!catState.service || !cat.services.some((x) => x.id === catState.service)) return 3;
  return 4;
}
function renderSteps() {
  const bar = document.getElementById('stepBar');
  if (!bar) return;
  const step = currentStep();
  const labels = ['Network', 'Category', 'Service', 'Order'];
  bar.innerHTML = labels.map((label, i) => {
    const n = i + 1;
    return `${i ? '<span class="step-line"></span>' : ''}<button type="button" class="step${n === step ? ' on' : ''}${n < step ? ' done' : ''}" data-step="${n}" ${n < step ? '' : 'disabled'}${n === step ? ' aria-current="step"' : ''} aria-label="${label}${n < step ? ' — done' : n === step ? ' — current step' : ' — not reached yet'}">
      <span class="step-num" aria-hidden="true">${n < step ? '✓' : n}</span><span class="step-label">${label}</span></button>`;
  }).join('');
  // Tapping a completed step goes back to it, keeping selections.
  bar.querySelectorAll('[data-step]').forEach((b) => b.onclick = () => {
    const n = Number(b.dataset.step);
    if (n >= step) return;
    goBackCat({
      platform: n === 1 ? null : catState.platform,
      category: n <= 2 ? null : catState.category,
      service: null,
    });
  });
}
function renderCatalogue() {
  if (browsingAsGuest()) window.__guestOrderFlow = !!catState.service;
  hideStickyBar();
  renderPrimaryRail();
  renderSteps();
  const root = document.getElementById('catRoot');
  if (!root) return;
  const data = catState.data;
  if (!data || !data.platforms.length) { setOrderSheet(false, root); lastRenderedCatStep = null; root.innerHTML = '<p class="muted">No services are live yet — the admin is still importing the catalogue.</p>'; return; }
  const stepHead = (n, title, side) => `<div class="row step-head"><span><p class="eyebrow">Step ${n} of 4</p><h2>${title}</h2></span><span class="muted step-side">${side || ''}</span></div>`;
  if (!catState.platform) {
    setOrderSheet(false, root); lastRenderedCatStep = 1;
    root.innerHTML = `${stepHead(1, 'Choose social media', 'Select one network')}
      <div class="platform-grid">${data.platforms.map((p, i) =>
        `<button type="button" class="platform-card anim-in neon neon-${brandKey(p.name)}" style="animation-delay:${Math.min(i, 11) * 55}ms;--d:${i * 90}ms" data-plat="${p.id}">
          <span class="plat-main">${brandIcon(p.name)}<span><b data-no-i18n>${esc(p.name)}</b><small>${p.categories.reduce((n, c) => n + c.services.length, 0)} services</small></span></span>
          <span class="chev">›</span></button>`).join('')}</div>`;
    root.querySelectorAll('[data-plat]').forEach((el) => el.onclick = () => { catState.platform = Number(el.dataset.plat); catState.category = null; catState.service = null; pushCatHistory(); renderCatalogue(); });
    return;
  }
  const plat = data.platforms.find((p) => p.id === catState.platform);
  if (!plat) { catState.platform = null; catState.category = null; catState.service = null; replaceCatHistory(); renderCatalogue(); return; }
  if (!catState.category) {
    setOrderSheet(false, root); lastRenderedCatStep = 2;
    root.innerHTML = `<button class="btn small ghost" id="backPlat">← All networks</button>
      ${stepHead(2, `Choose a category`, `${brandIcon(plat.name, 'sm')}${esc(plat.name)}`)}
      <div class="platform-grid">${plat.categories.map((c, i) =>
        `<button type="button" class="platform-card anim-in neon neon-${brandKey(plat.name)}" style="animation-delay:${Math.min(i, 11) * 55}ms;--d:${i * 90}ms" data-cat="${c.id}">
          <span class="plat-main">${brandIcon(plat.name)}<span><b data-no-i18n>${esc(c.name)}</b><small>${c.services.length} services</small></span></span>
          <span class="chev">›</span></button>`).join('')}</div>`;
    document.getElementById('backPlat').onclick = () => goBackCat({ platform: null, category: null, service: null });
    root.querySelectorAll('[data-cat]').forEach((el) => el.onclick = () => { catState.category = Number(el.dataset.cat); catState.service = null; pushCatHistory(); renderCatalogue(); });
    return;
  }
  const cat = plat.categories.find((c) => c.id === catState.category);
  if (!cat) { catState.category = null; catState.service = null; replaceCatHistory(); renderCatalogue(); return; }
  if (!catState.service) {
    setOrderSheet(false, root); lastRenderedCatStep = 3;
    root.innerHTML = `<button class="btn small ghost" id="backCat">← ${esc(plat.name)} categories</button>
      ${stepHead(3, 'Choose a service', `${brandIcon(plat.name, 'sm')}${esc(plat.name)} · ${esc(cat.name)}`)}
      <div class="clean-list">${cat.services.map((s) => `<div class="clean-row">${cleanHead(s.id, s.name, `<span class="clean-price"><b>${esc(s.price)}</b><small>per 1,000</small></span>`, s.name)}<div class="clean-body hidden">
        <p class="muted" style="margin:2px 0 8px">${serviceStatusHtml(s)}<br>Min ${s.min} · Max ${Number(s.max).toLocaleString(window.PV_LOCALE ? PV_LOCALE() : 'en-US')}</p>
        <button class="btn small primary" data-svc="${s.id}">Order</button></div></div>`).join('')}</div>`;
    document.getElementById('backCat').onclick = () => goBackCat({ platform: catState.platform, category: null, service: null });
    root.querySelectorAll('[data-svc]').forEach((el) => el.onclick = () => { catState.service = Number(el.dataset.svc); pushCatHistory(); renderCatalogue(); });
    wireCleanRows(root);
    return;
  }
  const svc = cat.services.find((s) => s.id === catState.service);
  if (!svc) { catState.service = null; replaceCatHistory(); renderCatalogue(); return; }
  const enteringOrderSheet = lastRenderedCatStep !== 4;
  setOrderSheet(true, root); lastRenderedCatStep = 4;
  root.innerHTML = `<div class="row" style="justify-content:space-between;align-items:center"><button class="btn small ghost" id="backSvc">← ${esc(cat.name)} services</button><button type="button" class="btn small ghost" id="closeOrderSheet" aria-label="Close checkout and return to services" title="Close — back to services">✕</button></div>
    ${stepHead(4, 'Place your order', `${brandIcon(plat.name, 'sm')}${esc(plat.name)} · ${esc(cat.name)}`)}
    <h3 class="order-sheet-title" data-no-i18n>${esc(svc.name)}</h3>
    <p class="muted order-sheet-price">${serviceStatusHtml(svc)}<br>Price: <b>${esc(svc.price)}</b> per 1,000 · Min ${svc.min} · Max ${Number(svc.max).toLocaleString(window.PV_LOCALE ? PV_LOCALE() : 'en-US')}</p>
    <label for="ordLink" id="ordLinkLabel">Public link (profile, post or video)</label><input id="ordLink" placeholder="https://…">
    <p class="muted" id="ordLinkHint">Keep the account/post public during delivery. Never share your password.</p>
    <div id="ordLinkWarning" class="hidden" role="alert" style="border:1px solid #fbbf24;background:rgba(251,191,36,.1);border-radius:12px;padding:10px 12px;margin:8px 0"></div>
    <div class="row"><span class="grow"><label for="ordQty">Quantity</label><input id="ordQty" type="number" value="1000" min="${svc.min}" max="${svc.max}">
    <small class="muted">Min ${svc.min} · Max ${Number(svc.max).toLocaleString(window.PV_LOCALE ? PV_LOCALE() : 'en-US')}</small></span>
    <span class="grow"><label>Charge</label><div class="charge-box" id="ordCharge">—</div>
    <small class="muted">${esc(svc.price)} per 1,000 · ${esc(CURRENCY)}</small></span></div>
    ${svc.dripfeed ? `<label class="check-row"><input type="checkbox" id="ordDrip"> Drip-feed — quantity per run, charged for every run</label>
      <div id="dripFields" class="hidden">
      <label for="ordRuns">Runs</label><input id="ordRuns" type="number" placeholder="Runs">
      <label for="ordInterval">Interval between runs (minutes)</label><input id="ordInterval" type="number" value="60"></div>` : ''}
    <label for="ordCountry">Your country</label>
    <select id="ordCountry">${CONFIG.countries.map((c) => `<option value="${c.code}" ${c.code === COUNTRY ? 'selected' : ''}>${esc(c.name)} (${c.currency})</option>`).join('')}</select>
    <label for="ordEmail">Email for receipt &amp; order recovery</label>
    <input id="ordEmail" type="email" autocomplete="email" placeholder="you@email.com" value="${accountSession() ? esc(ME.email) : ''}">
    <p class="muted">Used for your payment receipt, and so support can find this order if you lose your tracking code.</p>
    <div id="ordActions"><p class="muted">Loading payment options…</p></div>`;
  document.getElementById('backSvc').onclick = closeOrderSheet;
  document.getElementById('closeOrderSheet').onclick = closeOrderSheet;
  document.getElementById('ordCountry').onchange = (e) => setCountry(e.target.value);
  // Wrong-link warning: this service needs a specific kind of link
  // (profile/channel for followers/subscribers/members, the specific
  // post/video for likes/views/comments). Warn clearly as they type
  // and gate checkout behind an explicit acknowledgement — never
  // silently accept, never hard-block a link that may still work.
  const linkNeed = serviceLinkNeed(plat.name, cat.name, svc.name);
  const ordLinkEl = document.getElementById('ordLink');
  if (linkNeed.kind !== 'any') {
    document.getElementById('ordLinkLabel').textContent = `Public ${linkNeed.noun} link`;
    if (linkNeed.example) ordLinkEl.placeholder = linkNeed.example;
    document.getElementById('ordLinkHint').textContent =
      `This service needs your ${linkNeed.noun} link${linkNeed.example ? ` — e.g. ${linkNeed.example}` : ''}. Keep it public during delivery. Never share your password.`;
  }
  let linkWarningAckFor = '';
  const currentLinkWarnings = () => orderLinkWarnings(
    { platform: plat.name, category: cat.name, name: svc.name },
    [ordLinkEl.value.trim()].filter(Boolean));
  const drawLinkWarning = () => {
    const warnings = currentLinkWarnings();
    const box = document.getElementById('ordLinkWarning');
    if (!warnings.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
    const acked = linkWarningAckFor === ordLinkEl.value.trim();
    box.classList.remove('hidden');
    box.innerHTML = warnings.map((w) => `<p style="margin:0 0 6px;font-weight:600;color:#fde68a">Warning: ${esc(w)}</p>`).join('')
      + `<label class="check-row" style="margin:0"><input type="checkbox" id="ordLinkAck" ${acked ? 'checked' : ''}> I understand — order with this link anyway</label>`;
    document.getElementById('ordLinkAck').onchange = (e) => {
      linkWarningAckFor = e.target.checked ? ordLinkEl.value.trim() : '';
    };
  };
  ordLinkEl.oninput = drawLinkWarning;
  const linkWarningGate = () => {
    if (!currentLinkWarnings().length || linkWarningAckFor === ordLinkEl.value.trim()) return true;
    drawLinkWarning();
    toast('Check the link warning — fix the link, or tick "I understand" to order with it anyway.', true);
    document.getElementById('ordLinkWarning').scrollIntoView({ behavior: 'smooth', block: 'center' });
    return false;
  };
  const qtyEl = document.getElementById('ordQty');
  const runsEl = document.getElementById('ordRuns');
  const dripEl = document.getElementById('ordDrip');
  if (dripEl) dripEl.onchange = () => {
    document.getElementById('dripFields').classList.toggle('hidden', !dripEl.checked);
    drawActions();
  };
  // Exact quote, same formula the server locks at checkout creation:
  // chargeMicro -> display currency -> minor units. Shown = charged.
  const quote = () => {
    const perRun = Number(qtyEl.value) || 0;
    const runs = svc.dripfeed && (!dripEl || dripEl.checked) && Number(runsEl && runsEl.value) >= 2 ? Number(runsEl.value) : null;
    const totalQty = runs ? perRun * runs : perRun;
    const chargeMicro = Math.max(1, Math.round(((svc.priceMicro || 0) * totalQty) / 1000)); // server never dispatches free: min 1 micro
    const rate = (catState.data && catState.data.fxRate) || 1;
    let minor = Math.round((chargeMicro / 1e6) * rate * 100);
    // Flutterwave zero-decimal currencies (UGX/RWF/XOF/XAF) charge whole
    // units — quote the same rounded amount the server will lock.
    if (checkoutProcessorId === 'flutterwave' && (CONFIG.flutterwaveZeroDecimal || []).includes(CURRENCY))
      minor = Math.round(minor / 100) * 100;
    // Heleket crypto invoices are USD-denominated: quote USD cents.
    if (checkoutProcessorId === 'heleket') minor = Math.round(chargeMicro / 10000);
    const display = checkoutProcessorId === 'heleket' ? minorDisplay('USD', minor) : minorDisplay(CURRENCY, minor);
    return { chargeMicro, minor, runs, totalQty, rate, display, displayExact: exactDisplay(CURRENCY, chargeMicro, rate) };
  };
  // Integrated+capable only: checkout is offered only where an instant
  // processor (Paystack preferred, Flutterwave for UGX & co) is actually
  // connected for this country and can charge this currency.
  const methods = (CONFIG.paymentMethodsByCountry || {})[COUNTRY] || [];
  const checkoutMethod = methods.find((m) => m.processorId === 'paystack' && (CONFIG.paystackCurrencies || []).includes(CURRENCY))
    || methods.find((m) => m.processorId === 'flutterwave' && (CONFIG.flutterwaveCurrencies || []).includes(CURRENCY))
    || methods.find((m) => m.processorId === 'pawapay' && (CONFIG.pawapayCurrencies || []).includes(CURRENCY))
    || methods.find((m) => m.processorId === 'heleket')
    || null;
  const checkoutAvail = !!checkoutMethod;
  const checkoutProcessorId = checkoutMethod ? checkoutMethod.processorId : null;
  let wallet = null;
  const drawActions = () => {
    const q = quote();
    const preview = shopPreview();
    if (preview || foreignPanelSession()) {
      document.getElementById('ordCharge').textContent = q.display;
      document.getElementById('ordActions').innerHTML = preview
        ? `<p class="muted"><b>Preview only.</b> This is the customer checkout for ${esc(preview.name)} — ordering is disabled while you preview, and your main wallet will not be charged. Customers order here; your orders and wallet are in your dashboard / panel admin.</p>`
        : `<p class="muted"><b>Different panel account.</b> Log out to order on ${esc(brandName())} as a guest or customer here.</p>`;
      showStickyBar(`<span class="sticky-bar-info"><span class="sticky-bar-amount">${esc(q.display)}</span><br>
        <span class="sticky-bar-note warn">${statusIconHtml('blocked')} ${preview ? 'Shop preview — ordering disabled' : 'Signed in to a different panel — log out to order here'}</span></span>
        <button class="btn" disabled>Place order disabled</button>
        ${preview ? `<a class="btn lime" href="${panelAdminBackHref(preview.slug)}">Back to panel admin</a>` : '<button class="btn lime" id="ordPreviewLogout">Log out</button>'}`);
      const lo = document.getElementById('ordPreviewLogout');
      if (lo) lo.onclick = doLogout;
      return;
    }
    if (canPlaceLoginAsOrders() && !hasFullLoginAsPower()) {
      document.getElementById('ordCharge').textContent = q.displayExact;
      const boxMini = document.getElementById('ordActions');
      if (!wallet) {
        boxMini.innerHTML = `<p class="muted">Loading ${esc(ME.email)}'s wallet balance…</p>`;
        showStickyBar(`<span class="sticky-bar-info"><span class="sticky-bar-amount">${esc(q.displayExact)}</span><br>
          <span class="sticky-bar-note">${statusIconHtml('pending')} Checking customer wallet balance…</span></span>
          <button class="btn" disabled>Place order</button>`);
        return;
      }
      if (wallet.balanceMicro >= q.chargeMicro) {
        boxMini.innerHTML = `<p class="muted">Placing for <b>${esc(ME.email)}</b> · paying from their wallet · balance <b>${esc(wallet.balance)}</b>. You will confirm the charge and remaining balance before it is placed.</p>`;
        showStickyBar(`<span class="sticky-bar-info"><span class="sticky-bar-amount">${esc(q.displayExact)}</span><br>
          <span class="sticky-bar-note">${statusIconHtml('ready')} Customer wallet · balance ${esc(wallet.balance)}</span></span>
          <button class="btn lime" id="ordGo">Place order for customer — ${esc(q.displayExact)}</button>
          <button class="btn" id="ordReturnAdmin">${returnLabel()}</button>`);
        document.getElementById('ordGo').onclick = () => submitOrder(false, document.getElementById('ordGo'));
      } else {
        boxMini.innerHTML = `<p class="muted"><b>Insufficient balance:</b> this order costs <b>${esc(q.displayExact)}</b> but ${esc(ME.email)} has <b>${esc(wallet.balance)}</b>. You cannot add funds or use checkout while signed in as them — the customer must add funds themselves, then you can place the order.</p>`;
        showStickyBar(`<span class="sticky-bar-info"><span class="sticky-bar-amount">${esc(q.displayExact)}</span><br>
          <span class="sticky-bar-note warn">${statusIconHtml('blocked')} Insufficient customer balance (${esc(wallet.balance)}) — customer must add funds</span></span>
          <button class="btn" disabled>Place order — insufficient balance</button>
          <button class="btn lime" id="ordReturnAdmin">${returnLabel()}</button>`);
      }
      document.getElementById('ordReturnAdmin').onclick = returnToAdmin;
      return;
    }
    if (ME && ME.impersonated && !canPlaceLoginAsOrders()) {
      document.getElementById('ordActions').innerHTML =
        `<p class="muted"><b>View-only:</b> you are viewing as ${esc(ME.email)}, so placing this order is disabled and their wallet will not be charged. Return to admin to place orders from your own account.</p>`;
      showStickyBar(`<span class="sticky-bar-info"><span class="sticky-bar-amount">${esc(q.displayExact)}</span><br>
        <span class="sticky-bar-note warn">${statusIconHtml('blocked')} View-only as this customer — orders are disabled, wallet will not be charged</span></span>
        <button class="btn" disabled>Place order disabled (view-only)</button>
        <button class="btn lime" id="ordReturnAdmin">${returnLabel()}</button>`);
      document.getElementById('ordReturnAdmin').onclick = returnToAdmin;
      return;
    }
    document.getElementById('ordCharge').textContent = q.display;
    const box = document.getElementById('ordActions');
    const waBtn = supportButtonsHtml() ? ` ${supportButtonsHtml()}` : '';
    // The pay action lives in the STICKY BOTTOM BAR (always visible,
    // no scrolling to find it); the inline area keeps the explanation
    // and secondary options.
    const bar = (note, noteClass, buttons, amountDisplay, statusKind) => { document.getElementById('ordCharge').textContent = amountDisplay || q.display; return showStickyBar(
      `<span class="sticky-bar-info"><span class="sticky-bar-amount">${esc(amountDisplay || q.display)}</span><br>
       <span class="sticky-bar-note ${noteClass || ''}">${statusIconHtml(statusKind || (noteClass === 'warn' ? 'warn' : 'ready'))} ${note}</span></span>${buttons}`); };
    if (ME && wallet && wallet.balanceMicro >= q.chargeMicro) {
      box.innerHTML = `<p class="muted">Paying from wallet · balance <b>${esc(wallet.balance)}</b>. Use the bar at the bottom of the screen to place the order.</p>`;
      bar(`Paying from wallet · balance ${esc(wallet.balance)}`, '',
        `<button class="btn lime" id="ordGo">Place order — ${esc(q.displayExact)}</button>`, q.displayExact);
    } else if (checkoutAvail && q.minor < checkoutMinMinor(checkoutProcessorId, checkoutProcessorId === 'heleket' ? 'USD' : CURRENCY)) {
      // Below the processor's processable minimum (e.g. KES 0.48 of views
      // vs the KES 3.00 minimum): NEVER hide the pay option silently
      // — the bar says why and offers the quantity that reaches it.
      const minCurrency = checkoutProcessorId === 'heleket' ? 'USD' : CURRENCY;
      const minMinor = checkoutMinMinor(checkoutProcessorId, minCurrency);
      const minDisplay = minorDisplay(minCurrency, minMinor);
      const perUnitMinor = checkoutProcessorId === 'heleket'
        ? (svc.priceMicro || 0) / 1e7
        : (svc.priceMicro || 0) * q.rate / 1e7; // minor per 1 unit
      let suggested = perUnitMinor > 0 ? Math.ceil(minMinor / perUnitMinor) : 0;
      if (q.runs) suggested = Math.ceil(suggested / q.runs);
      suggested = Math.max(suggested, svc.min || 0);
      const canSuggest = suggested > 0 && suggested <= (svc.max || Infinity) && suggested !== Number(qtyEl.value);
      const note = `Too small for checkout — minimum is ${esc(minDisplay)}.${canSuggest ? ` Increase quantity to ${suggested.toLocaleString(window.PV_LOCALE ? PV_LOCALE() : 'en-US')} to pay at checkout.` : ' Add funds and pay from your wallet instead.'}`;
      box.innerHTML = `<p class="muted">${note}</p>
        ${ME ? '<button class="btn" id="ordAddFunds">Add funds instead</button>' : '<a class="btn" href="#/signup">Create account &amp; add funds</a>'}`;
      bar(note, 'warn',
        `${canSuggest ? `<button class="btn lime" id="ordUseQty">Use quantity ${suggested.toLocaleString(window.PV_LOCALE ? PV_LOCALE() : 'en-US')}</button>` : ''}
         ${ME ? '<button class="btn" id="ordAddFundsBar">Add funds</button>' : '<a class="btn lime" href="#/signup">Create account</a>'}`);
      const uq = document.getElementById('ordUseQty');
      if (uq) uq.onclick = () => { qtyEl.value = suggested; drawActions(); };
      const afb = document.getElementById('ordAddFundsBar');
      if (afb) afb.onclick = () => { location.hash = '#/dashboard?tab=wallet'; };
    } else if (checkoutAvail) {
      // Not enough wallet funds (or guest): pay for THIS order at
      // checkout for the exact amount — no top-up detour.
      box.innerHTML = `${ME && wallet ? `<p class="muted">Wallet balance <b>${esc(wallet.balance)}</b> — not enough for this order. Pay for this order directly using the bar at the bottom of the screen:</p>` : '<p class="muted">Pay for this order directly using the bar at the bottom of the screen — no account or top-up needed:</p>'}
        ${ME ? '<button class="btn" id="ordAddFunds">Add funds instead</button>' : ''}`;
      bar(ME && wallet ? `Wallet ${esc(wallet.balance)} — pay for this order directly` : 'Pay for this order directly — no account needed', '',
        `<button class="btn lime" id="ordCheckout">Checkout &amp; pay ${esc(q.display)}</button>`);
    } else if (!methods.length) {
      box.innerHTML = `<p class="muted">No payment methods available yet for your country — please contact support to complete this order.</p>${waBtn}`;
      bar('No payment methods available yet for your country — contact support', 'warn', waBtn, undefined, 'blocked');
    } else if (ME) {
      box.innerHTML = `<p class="muted">Wallet balance <b>${esc(wallet ? wallet.balance : '—')}</b> — not enough for this order, and instant checkout is not available for your country/currency yet.</p>`;
      bar(`Wallet ${esc(wallet ? wallet.balance : '—')} — add funds to pay`, 'warn',
        `<button class="btn lime" id="ordAddFundsBar">Add funds — ${esc(q.display)}</button>`);
      const afb = document.getElementById('ordAddFundsBar');
      if (afb) afb.onclick = () => { location.hash = '#/dashboard?tab=wallet'; };
    } else {
      box.innerHTML = `<p class="muted">Instant checkout is not available for your country/currency yet. Place the order and contact support to complete payment, or create an account and add funds first.</p>${waBtn}`;
      bar('Place the order, then contact support to complete payment', '',
        `<button class="btn lime" id="ordGo">Place order — ${esc(q.displayExact)}</button>`, q.displayExact);
    }
    const goBtn = document.getElementById('ordGo');
    if (goBtn) goBtn.onclick = () => submitOrder(false, goBtn);
    const coBtn = document.getElementById('ordCheckout');
    if (coBtn) coBtn.onclick = () => submitOrder(true, coBtn);
    const afBtn = document.getElementById('ordAddFunds');
    if (afBtn) afBtn.onclick = () => { location.hash = '#/dashboard?tab=wallet'; };
  };
  const submitOrder = async (payForOrder, btn) => {
    if (btn.disabled) return; // double-click guard: one submit = one order = one charge
    if (!linkWarningGate()) return;
    if (canPlaceLoginAsOrders()) {
      const q2 = quote();
      const remainingMicro = wallet ? wallet.balanceMicro - q2.chargeMicro : 0;
      const payText = payForOrder
        ? `Checkout payment: ${q2.displayExact} (paid at checkout for this order; their wallet is not charged)`
        : `Charge from their wallet: ${q2.displayExact}\nTheir balance: ${wallet ? wallet.balance : '—'} → ${exactDisplay(CURRENCY, Math.max(0, remainingMicro), q2.rate)} remaining`;
      if (!confirm(`Place this order for ${ME.email}?\n\nService: ${svc.name}\nLink: ${document.getElementById('ordLink').value.trim()}\nQuantity: ${Number(qtyEl.value).toLocaleString()}${q2.runs ? ` x ${q2.runs} runs` : ''}\n${payText}\n\nThis is audit-logged as placed by you (${loginAsActorLabel()}) for this customer.`)) return;
    }
    btn.disabled = true;
    try {
      const r = await api('/api/order', { method: 'POST', body: {
        serviceId: svc.id, link: document.getElementById('ordLink').value, quantity: Number(qtyEl.value),
        runs: svc.dripfeed && dripEl && dripEl.checked ? (runsEl.value || undefined) : undefined,
        interval: svc.dripfeed && dripEl && dripEl.checked ? (document.getElementById('ordInterval').value || undefined) : undefined,
        email: document.getElementById('ordEmail').value,
        payForOrder: payForOrder || undefined, country: COUNTRY,
      }});
      if (r.checkout && r.redirectUrl) { toast(r.message || 'Redirecting to checkout…'); location.href = r.redirectUrl; return; }
      const res = (r.results || [])[0] || {};
      if (res.error) throw new Error(res.error);
      if (res.status === 'Cancelled') throw new Error(`Order ${res.code} was cancelled${res.cancelReason ? `: ${res.cancelReason}` : ''} — any charge was refunded.`);
      toast(`Order placed: ${res.code} (${res.status}) — charge ${res.charge}`); celebrate();
      catState = { platform: null, category: null, service: null, data: catState.data };
      await refreshMe();
      if (accountSession()) location.hash = '#/dashboard?tab=orders'; else renderCatalogue();
    } catch (e) { toast(e.message, true); btn.disabled = false; if (accountSession()) { try { await refreshMe(); } catch (_) {} } }
  };
  qtyEl.oninput = drawActions;
  if (runsEl) runsEl.oninput = drawActions;
  if (accountSession()) api('/api/wallet').then((w) => { wallet = w; drawActions(); }).catch(() => drawActions());
  else drawActions();
  // Bring the sheet up under the header when it first opens (normal
  // Order tap, search jump, deep link) instead of leaving the
  // customer scrolled down where the service list was. Re-renders
  // (country switch, refresh) keep their scroll position.
  if (enteringOrderSheet) requestAnimationFrame(() => {
    const topbar = document.querySelector('.topbar');
    const y = root.getBoundingClientRect().top + window.scrollY - (topbar ? topbar.offsetHeight : 0) - 6;
    window.scrollTo(0, Math.max(0, y));
  });
}

// ---------------- Auth ----------------
function logoPanel() { return `<div class="logo-panel"><img src="${esc(brandLogo())}" alt="${esc(brandName())}"><div class="wm">${esc(panelBrand() ? panelBrand().logoText : 'PoloViral')}</div></div>`; }
// Auth/password screens (sign in, sign up, forgot, forced temp-
// password change, preview notice, Google handoff) must open AT THE
// TOP and stay usable with the phone keyboard up (owner screenshot:
// the set-password form sat far down the page, its button hidden
// below the fold/keyboard, so the user got stuck). Entering an auth
// screen scrolls to the very top regardless of where the previous
// screen was scrolled; body.auth-screen compacts the logo strip and
// hides the support floats; the submit button sticks above the
// keyboard (CSS --kb-inset from visualViewport below) and the focused
// field is scrolled into the visible area once the keyboard settles.
function authScreenTop() {
  document.body.classList.add('auth-screen');
  window.scrollTo(0, 0);
  requestAnimationFrame(() => window.scrollTo(0, 0));
}
function scrollAuthFieldIntoView(el) {
  if (!el || !el.closest || !el.closest('.auth-wrap')) return;
  // Wait for the keyboard animation, then centre the field in the
  // visible (visual) viewport — scroll-margin in CSS keeps it clear
  // of the sticky topbar above and the sticky submit button below.
  setTimeout(() => {
    if (document.activeElement === el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, 320);
}
document.addEventListener('focusin', (e) => scrollAuthFieldIntoView(e.target));
if (window.visualViewport) {
  const syncKbInset = () => {
    const vv = window.visualViewport;
    const inset = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
    document.documentElement.style.setProperty('--kb-inset', inset + 'px');
    if (inset > 0) scrollAuthFieldIntoView(document.activeElement);
  };
  window.visualViewport.addEventListener('resize', syncKbInset);
  window.visualViewport.addEventListener('scroll', syncKbInset);
}
function viewPreviewAuthNotice() {
  const preview = shopPreview();
  const dash = preview ? mainDashboardHref() : '';
  app.innerHTML = `${shopPreviewBannerHtml()}
    <div class="auth-wrap">${logoPanel()}
    <div class="card"><h2>${preview ? 'You are previewing your shop' : 'Signed in to a different panel'}</h2>
    <p class="muted">${preview
      ? `This sign-in page is what ${esc(preview.name)} customers use. You are already signed in as the panel owner on PoloViral, so we will not ask for customer details or sign you in here. To test a customer account, log out first or use a private window.`
      : `Your current account belongs to another panel, so it cannot sign in here. Log out first, then sign in or create an account on ${esc(brandName())}.`}</p>
    <div class="row">
      ${preview ? `<a class="btn lime" href="${panelAdminBackHref(preview.slug)}">← Back to panel admin</a>` : ''}
      ${dash ? `<a class="btn" href="${dash}">My dashboard</a>` : ''}
      <a class="btn" href="#/">${preview ? 'Back to shop preview' : 'Back to shop'}</a>
      <button type="button" class="btn" data-preview-logout>Log out</button>
    </div></div></div>`;
  wireShopPreviewBanner(app);
  authScreenTop();
}
async function viewLogin() {
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  // Already signed in: never ask for details again — an existing
  // reseller goes straight to Manage my panel.
  if (ME) {
    location.hash = ME.role === 'tenant_mini_admin' ? '#/panel-admin'
      : (ME.role === 'admin' || ME.role === 'mini_admin') ? '#/admin'
      : hasOwnedPanel() ? resellerHref() : '#/dashboard';
    route(); return;
  }
  const resellerIntent = params.get('intent') === 'reseller' && resellerCtaVisible();
  if (resellerIntent) { try { localStorage.setItem('pv_reseller_intent', '1'); } catch (_) {} }
  app.innerHTML = `<div class="auth-wrap">${logoPanel()}
    ${resellerIntent ? `<div class="card reseller-auth"><p class="eyebrow">${BECOME_RESELLER_CTA}</p><h2>Sign in to create your free panel</h2><p class="muted">Your domain, your logo, your payment processors — set your prices and earn your markup on every sale.</p></div>` : ''}
    ${params.get('error') ? `<div class="card" style="border-color:var(--red)">${esc(params.get('error'))}</div>` : ''}
    <div class="card"><h2>Sign in</h2>
      <label for="liEmail">Email</label><input id="liEmail" type="email" autocomplete="email" value="${esc(params.get('email') || '')}">
      <label for="liPass">Password</label>${pwField('liPass', 'Your password', 'current-password')}
      <button class="btn primary" id="liGo" style="width:100%">Sign in</button>
      ${CONFIG.googleEnabled ? `<button class="btn" id="gGo" style="width:100%;margin-top:10px">Continue with Google</button>` : `<p class="muted" style="margin-top:10px">Google sign-in is not set up yet.</p>`}
      <p class="muted"><a href="#/forgot">Forgot password?</a> · <a href="#/signup${resellerIntent ? '?intent=reseller' : ''}">Create account</a></p>
    </div></div>`;
  authScreenTop();
  document.getElementById('liGo').onclick = async () => {
    try { await api('/api/auth/login', { method: 'POST', body: { email: document.getElementById('liEmail').value, password: document.getElementById('liPass').value } });
      await refreshMe();
      location.hash = ME && ME.role === 'tenant_mini_admin' ? '#/panel-admin' : ME && (ME.role === 'admin' || ME.role === 'mini_admin') ? '#/admin' : resellerIntent ? resellerHref() : '#/dashboard';
      route(); } catch (e) { toast(e.message, true); }
  };
  const g = document.getElementById('gGo');
  if (g) g.onclick = async () => { try { const _ref = Number(localStorage.getItem('pv_ref') || 0) || 0; const _slug = effectivePanelSlug(); const _q = new URLSearchParams(); if (_ref) _q.set('ref', String(_ref)); if (_slug) _q.set('panel', _slug); const r = await api('/api/auth/google/start' + (_q.toString() ? `?${_q}` : '')); location.href = r.url; } catch (e) { toast(e.message, true); } };
}
async function viewSignup() {
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  const resellerIntent = params.get('intent') === 'reseller' && resellerCtaVisible();
  // Signed-in accounts never see sign-up again: existing resellers
  // go to their one panel, everyone else to their dashboard.
  if (ME) { location.hash = hasOwnedPanel() ? resellerHref() : '#/dashboard'; route(); return; }
  if (resellerIntent) { try { localStorage.setItem('pv_reseller_intent', '1'); } catch (_) {} }
  app.innerHTML = `<div class="auth-wrap">${logoPanel()}
    ${resellerIntent ? `<div class="card reseller-auth"><p class="eyebrow">${BECOME_RESELLER_CTA}</p><h2>Create your account, then your free panel</h2><p class="muted">No creation fee, no rent. Next step: your panel name, logo and colours — then connect your domain and payment processors, set your prices and earn your markup on every sale.</p>${resellerBenefitsHtml()}</div>` : ''}
    <div class="card"><h2>Create account</h2>
      <label for="suName">Name</label><input id="suName" autocomplete="name">
      <label for="suEmail">Email</label><input id="suEmail" type="email" autocomplete="email">
      <label for="suPass">Password</label>${pwField('suPass', 'At least 6 characters', 'new-password')}
      <label for="suPassConfirm">Confirm password</label>${pwField('suPassConfirm', 'Repeat your password', 'new-password')}
      <p class="status-Cancelled hidden" id="suPassMismatch" role="alert" style="margin:6px 0">Passwords do not match — retype the same password in both fields.</p>
      <button class="btn primary" id="suGo" style="width:100%">${resellerIntent ? 'Create account &amp; become a reseller' : 'Create account'}</button>
      ${CONFIG.googleEnabled ? `<button class="btn" id="gGo" style="width:100%;margin-top:10px">Continue with Google</button>` : ''}
      <p class="muted">Already have an account? <a href="#/login${resellerIntent ? '?intent=reseller' : ''}">Sign in</a></p>
    </div></div>`;
  authScreenTop();
  const suPassEl = document.getElementById('suPass');
  const suConfirmEl = document.getElementById('suPassConfirm');
  const suMismatchEl = document.getElementById('suPassMismatch');
  const suPasswordsMatch = () => suPassEl.value === suConfirmEl.value;
  const drawSuMismatch = () => {
    const mismatch = suConfirmEl.value.length > 0 && !suPasswordsMatch();
    suMismatchEl.classList.toggle('hidden', !mismatch);
    suConfirmEl.setAttribute('aria-invalid', mismatch ? 'true' : 'false');
    return !mismatch;
  };
  suPassEl.oninput = drawSuMismatch;
  suConfirmEl.oninput = drawSuMismatch;
  document.getElementById('suGo').onclick = async () => {
    if (!suPasswordsMatch()) {
      suMismatchEl.classList.remove('hidden');
      suConfirmEl.setAttribute('aria-invalid', 'true');
      toast('Passwords do not match — retype the same password in both fields.', true);
      suConfirmEl.focus();
      return;
    }
    try { const r = await api('/api/auth/register', { method: 'POST', body: { name: document.getElementById('suName').value, email: document.getElementById('suEmail').value, password: suPassEl.value, confirmPassword: suConfirmEl.value, country: COUNTRY, referredBy: Number(localStorage.getItem('pv_ref') || 0) || undefined } });
      localStorage.removeItem('pv_ref');
      if (r.referralApplied === false) toast('Account created, but that referral link was not recognised, so no referrer was credited. Contact support if your friend sent you the link.', true);
      await refreshMe();
      if (hasOwnedPanel()) { try { localStorage.removeItem('pv_reseller_intent'); } catch (_) {} location.hash = resellerHref(); }
      else if (resellerIntent) { try { localStorage.removeItem('pv_reseller_intent'); } catch (_) {} location.hash = '#/dashboard?tab=panel'; }
      else location.hash = '#/dashboard';
      route();
    } catch (e) {
      // Returning account: send them to sign-in (email prefilled)
      // instead of leaving them on sign-up to create a duplicate.
      if (e.code === 'account_exists' || /already exists/.test(e.message || '')) {
        toast('That email already has an account — sign in instead. Your panel is waiting there.', true);
        const email = document.getElementById('suEmail').value.trim();
        location.hash = `#/login?email=${encodeURIComponent(email)}${resellerIntent ? '&intent=reseller' : ''}`;
        route(); return;
      }
      toast(e.message, true);
      if (e.code === 'password_mismatch') {
        suMismatchEl.classList.remove('hidden');
        suConfirmEl.setAttribute('aria-invalid', 'true');
        suConfirmEl.focus();
      }
    }
  };
  const g = document.getElementById('gGo');
  if (g) g.onclick = async () => { try { const _ref = Number(localStorage.getItem('pv_ref') || 0) || 0; const _slug = effectivePanelSlug(); const _q = new URLSearchParams(); if (_ref) _q.set('ref', String(_ref)); if (_slug) _q.set('panel', _slug); const r = await api('/api/auth/google/start' + (_q.toString() ? `?${_q}` : '')); location.href = r.url; } catch (e) { toast(e.message, true); } };
}
async function viewGoogleHandoff() {
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  app.innerHTML = `<div class="auth-wrap">${logoPanel()}
    <div class="card"><h2>Finishing Google sign-in…</h2>
    <p class="muted">Returning you to ${esc(brandName())}.</p></div></div>`;
  authScreenTop();
  try {
    const r = await api('/api/auth/google/handoff', { method: 'POST', body: { token: params.get('token') || '' } });
    if (r.user) applyServerIdentity(r.user);
    await refreshConfig().catch(() => {});
    await refreshMe().catch(() => {});
    const dest = ['#/admin', '#/panel-admin', '#/dashboard'].includes(r.destHash) ? r.destHash : signedInHomeHash();
    history.replaceState(null, '', dest);
    route();
  } catch (e) {
    app.innerHTML = `<div class="auth-wrap">${logoPanel()}
      <div class="card"><h2>Google sign-in expired</h2>
      <p class="muted">${esc(e.message || 'Try Google sign-in again.')}</p>
      <a class="btn lime" href="#/login">Back to sign in</a></div></div>`;
    authScreenTop();
  }
}
async function viewForgot() {
  app.innerHTML = `<div class="auth-wrap">${logoPanel()}
    <div class="card"><h2>Forgot password</h2>
      ${CONFIG.emailConfigured ? '' : '<p class="status-Cancelled">Password reset by email is not set up yet. Please contact support.</p>'}
      <label for="fpEmail">Email</label><input id="fpEmail" type="email">
      <button class="btn primary" id="fpSend" style="width:100%" ${CONFIG.emailConfigured ? '' : 'disabled'}>Send 6-digit code</button>
      <div id="fpStep2" class="hidden">
        <label for="fpCode">Code from your email</label><input id="fpCode" inputmode="numeric" maxlength="6">
        <label for="fpPass">New password</label>${pwField('fpPass', 'New password', 'new-password')}
        <button class="btn lime" id="fpReset" style="width:100%">Reset password</button>
      </div>
      <p class="muted"><a href="#/login">Back to sign in</a></p>
    </div></div>`;
  authScreenTop();
  document.getElementById('fpSend').onclick = async () => {
    try { const r = await api('/api/auth/forgot', { method: 'POST', body: { email: document.getElementById('fpEmail').value } });
      toast(r.message); document.getElementById('fpStep2').classList.remove('hidden'); document.getElementById('fpCode').focus(); scrollAuthFieldIntoView(document.getElementById('fpCode')); } catch (e) { toast(e.message, true); }
  };
  document.getElementById('fpReset').onclick = async () => {
    try { await api('/api/auth/reset', { method: 'POST', body: { email: document.getElementById('fpEmail').value, code: document.getElementById('fpCode').value, password: document.getElementById('fpPass').value } });
      toast('Password reset — sign in with your new password'); location.hash = '#/login'; } catch (e) { toast(e.message, true); }
  };
}

// ---------------- Customer dashboard ----------------
const STATUSES = ['All', 'Pending', 'In Progress', 'Completed', 'Partial', 'Cancelled', 'Refunded'];
// An exact order code / numeric ID pasted or entered in an orders
// search always finds that order in scope (server removes the filter
// veto); the UI also resets the status tab to All so the result is
// never hidden behind a leftover tab.
const isExactOrderQuery = (v) => /^(?:PV-[A-Za-z0-9_-]{4,}|\d+)$/i.test(String(v || '').trim());
const noOrdersHtml = (msg = 'No orders match.') =>
  `<p class="muted">${msg}</p><div class="row"><button type="button" class="btn small" data-clear-order-filters>Clear search and filters</button></div>`;
// Order status tabs: one swipeable line across the top of the orders
// list (All · Pending · In Progress · Completed · Partial · Cancelled
// · Refunded) — never wraps; swipe/drag sideways for the options past
// the edge. Edge fade = more tabs that way; selected tab scrolls into
// view inside the strip only.
function statusTabsHtml(statuses, filter, counts) {
  return `<div class="tabs status-tabs" role="group" aria-label="Filter orders by status">${statuses.map((st) => `<button data-f="${st}" class="${st === filter ? 'on' : ''}" aria-pressed="${st === filter}">${ORDER_STATUS_ICONS[st] ? `<span class="svc-status svc-status-${ORDER_STATUS_ICONS[st][0]}" aria-hidden="true">${ORDER_STATUS_ICONS[st][1]}</span> ` : ''}${st}<span class="tab-count${st === 'Cancelled' || st === 'Refunded' ? ' danger' : ''}">${counts[st] || 0}</span></button>`).join('')}</div>`;
}
// Clean rows (orders + services, customer and admin): collapsed shows
// only the ID and name (services also their price); the toggle opens
// link/counts/actions underneath. Small and tight so phone users do
// not swipe/scroll through big cards to find things.
function wireCleanRows(root) {
  root.querySelectorAll('[data-clean-toggle]').forEach((btn) => {
    if (btn.dataset.boundCleanToggle) return;
    btn.dataset.boundCleanToggle = '1';
    btn.onclick = () => {
      const bodyEl = btn.nextElementSibling;
      if (!bodyEl) return;
      const open = bodyEl.classList.toggle('hidden') === false;
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      btn.classList.toggle('open', open);
      const label = btn.querySelector('.clean-toggle-label');
      if (label) label.textContent = open ? 'Hide details' : 'Show details';
      btn.setAttribute('aria-label', `${open ? 'Hide' : 'Show'} details for ${btn.dataset.toggleLabel || 'this item'}`);
    };
  });
}
const cleanHead = (id, name, extra, label) => `<button type="button" class="clean-head" data-clean-toggle data-toggle-label="${esc(label)}" aria-expanded="false" aria-label="Show details for ${esc(label)}"><span class="id-chip">${esc(id)}</span><span class="clean-name" data-no-i18n>${esc(name)}</span>${extra || ''}<span class="clean-toggle-label">Show details</span><span class="clean-chev" aria-hidden="true">▾</span></button>`;
// Every order list (customer, main mini, main admin, panel owner
// and child mini) collapses to code + service + status with an
// explicit Show/Hide details toggle — full details (link, counts,
// charge, actions) only open on tap (owner report 2026-12-13:
// Gitau panel orders had no toggle and always showed everything).
const orderHead = (o) => cleanHead(o.code, o.service, orderStatusHtml(o), `order ${o.code}`);
// Every Users list (main admin, main mini, panel owner and child
// mini — plus payment-email account results and the employee lists)
// collapses the same way: #id + email + short presence with an
// explicit Show/Hide details toggle; balance/orders/actions open
// only on tap (owner request 2026-12-13, organise Users like
// Orders). Collapsing is display-only — typed fund amounts stay in
// the DOM, search/filters/pagination are untouched.
const presenceShortHtml = (u) => `<span class="presence ${u && u.online ? 'on' : 'off'}" data-presence-short="${u ? u.id : ''}"><span class="presence-dot" aria-hidden="true"></span>${u && u.online ? 'Online' : 'Offline'}</span>`;
const userRolePill = (u) => (u && (u.role === 'mini_admin' || u.role === 'tenant_mini_admin'))
  ? '<span class="pill">Mini admin</span>'
  : (u && u.isPanelOwner) ? '<span class="pill">Reseller</span>' : '';
const userHead = (u) => cleanHead('#' + u.id, u.email,
  `${userRolePill(u)}${u && u.isSelf ? '<span class="pill">You</span>' : ''}${presenceShortHtml(u)}${u.banned ? '<span class="pill">Banned</span>' : u.staffDisabled ? '<span class="pill">Disabled</span>' : ''}`,
  `user ${u.email}`);

function wireStatusTabs(root, selector = '.status-tabs') {
  const strip = root.querySelector(selector);
  if (!strip) return;
  const fades = () => {
    const max = strip.scrollWidth - strip.clientWidth;
    const scrolled = Math.abs(strip.scrollLeft);
    strip.dataset.fadeStart = scrolled > 4;
    strip.dataset.fadeEnd = max - scrolled > 4;
  };
  strip.addEventListener('scroll', fades, { passive: true });
  strip.addEventListener('wheel', (e) => {
    if (strip.scrollWidth > strip.clientWidth && Math.abs(e.deltaY) > Math.abs(e.deltaX)) strip.scrollLeft += e.deltaY;
  }, { passive: true });
  let drag = null; let suppress = false;
  strip.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') drag = { x: e.clientX, scroll: strip.scrollLeft, moved: false };
  });
  strip.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x;
    if (Math.abs(dx) > 6) drag.moved = true;
    if (drag.moved) strip.scrollLeft = drag.scroll - dx;
  });
  strip.addEventListener('pointerup', () => { if (drag && drag.moved) suppress = true; drag = null; });
  strip.addEventListener('pointerleave', () => { drag = null; });
  strip.addEventListener('click', (e) => {
    if (suppress) { suppress = false; e.preventDefault(); e.stopPropagation(); }
  }, true);
  const showActive = () => {
    const active = strip.querySelector('button.on');
    if (!active || !strip.clientWidth) return;
    const sr = strip.getBoundingClientRect(); const ar = active.getBoundingClientRect();
    if (ar.left < sr.left + 4 || ar.right > sr.right - 4) {
      strip.scrollLeft += (ar.left - sr.left) - 12;
    }
    fades();
  };
  showActive();
  // Re-check after layout/i18n settles and on rotation/resize, so the
  // selected tab (e.g. Refunded at the far end) is never left cut off.
  requestAnimationFrame(showActive);
  if (window.ResizeObserver && !strip.dataset.roWired) {
    strip.dataset.roWired = '1';
    new ResizeObserver(() => { if (strip.isConnected) showActive(); }).observe(strip);
  }
  fades();
}


// Collapse/expand toggle on every customer dashboard section card,
// each with its own Hide/Show button (same pattern as Admin).
// Payment history is separated out of Add funds into its own card
// below it, with its own toggle. Owner rule 2026-12-11: every
// section is ALWAYS hidden when the page opens — customer side and
// Admin — and only opens when Show is tapped to work on it (or a
// tab/Add funds button navigates straight to it). The map lives in
// memory only: open choices are deliberately NOT remembered
// between visits, so the page always starts clean.
const customerCollapsedState = {};
function customerCollapsedMap() { return customerCollapsedState; }
function expandCustomerSection(id) {
  customerCollapsedState[id] = false;
}
// Dashboard sections are columns/tiles, not one long stack: the
// customer picks a section (Orders | Add funds | History | Referrals
// | Mass order | Support | API | Profile) and only that section is
// rendered/expanded below the selector, so a customer with 1,000
// orders never scrolls past them to reach Add funds. Services are
// not a dashboard section: the left rail starts with New, and that
// is where the platform order flow appears.
const DASH_SECTIONS = [
  ['orders', 'orders', 'Orders', 'Track & manage'],
  ['wallet', 'funds', 'Add funds', 'Deposit money'],
  ['history', 'funds', 'History', 'Payments & wallet'],
  ['bonus', 'bonus', 'Referrals', 'Bonus earnings'],
  ['mass', 'orders', 'Mass order', 'Many at once'],
  ['tickets', 'support', 'Support', 'Tickets & help'],
  ['api', 'api', 'API', 'Reseller panel'],
  ['panel', 'panel', BECOME_RESELLER_CTA, 'Free own panel'],
  ['profile', 'profile', 'Profile', 'Account & password'],
];
const DASH_SECTION_IDS = DASH_SECTIONS.map(([id]) => id);
function rememberedDashSection() {
  // Home/dashboard returns to the last section the customer used;
  // first visit (or a stale Services value from the short-lived
  // services-first dashboard) opens Orders.
  try {
    const saved = localStorage.getItem('pv_dash_section');
    if (DASH_SECTION_IDS.includes(saved) && !(saved === 'panel' && !resellerCtaVisible())) return saved;
  } catch (_) {}
  return 'orders';
}
function enhanceCustomerSections(root) {
  if (!root) return;
  root.querySelectorAll('.card[data-customer-section]').forEach((card) => {
    if (card.dataset.customerEnhanced) return;
    const head = [...card.children].find((el) => el.tagName === 'H3');
    if (!head) return;
    const id = card.dataset.customerSection;
    // Only the selected dashboard section is rendered, and it opens
    // expanded — no extra Show tap, no scrolling past other sections.
    if (card.closest('#dashBody') && customerCollapsedState[id] === undefined) customerCollapsedState[id] = false;
    const title = head.textContent.trim();
    card.dataset.customerEnhanced = '1';
    card.id = card.id || id;
    const bodyEl = document.createElement('div');
    bodyEl.className = 'pv-section-body';
    [...card.childNodes].forEach((node) => { if (node !== head) bodyEl.appendChild(node); });
    card.appendChild(bodyEl);
    head.classList.add('pv-admin-head');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pv-admin-toggle';
    btn.setAttribute('aria-controls', card.id);
    const paint = () => {
      const isCollapsed = customerCollapsedMap()[id] !== false;
      card.dataset.pvCollapsed = isCollapsed ? 'true' : 'false';
      btn.setAttribute('aria-expanded', String(!isCollapsed));
      btn.setAttribute('aria-label', `${isCollapsed ? 'Show' : 'Hide'} ${title}`);
      btn.innerHTML = `${isCollapsed ? 'Show' : 'Hide'} <span class="pv-admin-chev" aria-hidden="true">\u25be</span>`;
    };
    btn.onclick = () => {
      const map = customerCollapsedMap();
      map[id] = map[id] === false;
      paint();
    };
    head.appendChild(btn);
    paint();
  });
}

async function viewDashboard(tab = rememberedDashSection()) {
  hideStickyBar();
  if (!ME) { location.hash = '#/login'; return; }
  if (isMainAdminPersona()) { history.replaceState(null, '', '#/admin'); route(); return; }
  const preview = shopPreview();
  if (preview) { history.replaceState(null, '', `#/panel-admin?slug=${encodeURIComponent(preview.slug)}`); route(); return; }
  if (foreignPanelSession()) { history.replaceState(null, '', '#/'); route(); return; }
  if (impersonatedByMini()) tab = 'orders';
  if (tab === 'panel' && !resellerCtaVisible()) tab = 'orders';
  if (!DASH_SECTION_IDS.includes(tab)) tab = 'orders';
  try { localStorage.setItem('pv_dash_section', tab); } catch (_) {}
  // Balance + Add funds are pinned in the sticky top bar on every
  // screen AND repeated in a strip at the top of the dashboard, so
  // depositing never means scrolling past orders. Sections are a
  // column/tile selector (4 across on desktop/tablet, 2 across on
  // phones); only the selected section renders below it.
  app.innerHTML = `<div class="dash-head"><h2>${ME.impersonated ? `Viewing ${esc(ME.email)}` : 'My account'}</h2>
    <div class="dash-wallet-pin" aria-label="${ME.impersonated && !hasFullLoginAsPower() ? 'Customer wallet balance — wallet orders only' : 'Wallet balance and add funds'}">
      <span class="dash-wallet-label">Balance</span>
      <b id="dashBalance">…</b>
      ${ME.impersonated && !hasFullLoginAsPower() ? '<a class="btn lime small" href="#/order">Place order</a>' : `<a class="btn lime small" href="#/order">${ME.impersonated ? 'Place order' : 'New order'}</a><button type="button" class="btn small" data-tab="wallet">Add funds</button>`}
    </div></div>
    <nav class="dash-sections" aria-label="Account sections">
      ${(impersonatedByMini() ? DASH_SECTIONS.filter(([id]) => id === 'orders') : DASH_SECTIONS.filter(([id]) => !(id === 'panel' && !resellerCtaVisible()))).map(([id, icon, label, hint]) => `<button type="button" data-tab="${id}" class="dash-section-tile${id === 'panel' ? ' dash-section-reseller' : ''}${id === tab ? ' on' : ''}" aria-pressed="${id === tab}">${navIcon(icon)}<span class="dash-section-label">${id === 'panel' ? resellerLabel() : label}</span><small>${id === 'panel' && hasOwnedPanel() ? 'Your panel admin' : hint}</small></button>`).join('')}
    </nav><div id="dashBody" class="dash-body dash-body-${tab}"></div>${tab === 'panel' || impersonatedByMini() ? '' : resellerDashboardCardHtml()}`;
  const dashBal = document.getElementById('dashBalance');
  const topBal = document.getElementById('walletBalance');
  if (dashBal && topBal && topBal.textContent && topBal.textContent !== '…') dashBal.textContent = topBal.textContent;
  else if (dashBal) api('/api/wallet').then((w) => { dashBal.textContent = w.balance; }).catch(() => { dashBal.textContent = '—'; });
  app.querySelectorAll('[data-tab]').forEach((b) => b.onclick = () => {
    history.replaceState(null, '', `#/dashboard?tab=${b.dataset.tab}`);
    renderSidebar();
    viewDashboard(b.dataset.tab);
  });
  const body = document.getElementById('dashBody');
  if (tab === 'orders') {
    body.innerHTML = '<p class="muted">Loading…</p>';
    let filter = 'All'; let page = 1; let search = ''; const pageSize = 20; // server-paginated: 1,000 orders = 50 pages of 20, never 1,000 rows rendered
    const draw = async () => {
      const p = new URLSearchParams({ page, pageSize });
      if (filter !== 'All') p.set('status', filter);
      if (search) p.set('search', search);
      const data = await api(`/api/orders?${p}`);
      const { orders, counts, total, totalPages } = data;
      page = data.page;
      body.innerHTML = `<div class="card" data-customer-section="my-orders"><h3>Your orders</h3>
        <div class="row"><input id="mySearch" class="grow" placeholder="Search order code / ID / link" value="${esc(search)}"><button class="btn" id="mySearchGo">Search</button></div>
        ${statusTabsHtml(STATUSES, filter, counts)}
        ${orders.length ? `<div class="clean-list">${orders.map((o) => `<div class="clean-row">${orderHead(o)}<div class="clean-body hidden">
          <div class="kv"><span>Code</span><span class="pill id">${esc(o.code)}</span></div>
          <div class="kv"><span>Link</span><small style="word-break:break-all" data-no-i18n>${esc(o.link)}</small></div>
          <div class="kv"><span>Quantity</span><span>${o.quantity}${countsLine(o)}</span></div>
          ${panelOrderHtml(o)}
          <div class="kv"><span>${o.viaPanel ? 'Customer charge' : 'Charge'}</span><b>${esc(o.charge)}</b></div>
          <div class="kv"><span>Status</span><span>${orderStatusHtml(o)}${o.source === 'api' ? ' <span class="pill">API</span>' : ''}${o.paymentState && o.paymentState !== 'paid' ? `<br><small>${paymentStatusHtml(o)}</small>` : ''}${o.cancelledBy ? `<br><small class="muted">by ${esc(o.cancelledBy)}${o.cancelReason ? ` — ${esc(o.cancelReason)}` : ''}</small>` : ''}</span></div>
          <div class="row" style="margin-top:8px">${orderCopyButtonsHtml(o)}${o.canCheckPayment ? `<button class="btn small" data-check-pay="${o.id}">Check payment status</button>` : ''}${o.canRetryPayment ? `<button class="btn small lime" data-retry-pay="${o.id}">Retry payment${o.payAmount ? ` ${esc(o.payAmount)}` : ''}</button>` : ''}${o.canCancel ? `<button class="btn small danger" data-cancel="${o.id}">Cancel</button>` : (o.cancelDisabledReason ? `<small class="muted">${esc(o.cancelDisabledReason)}</small>` : '')}${!impersonatedByMini() ? supportButtonsHtml(o.code, true) : ''}</div>
        </div></div>`).join('')}</div>
        <div class="row"><button class="btn small" id="myPrev" ${page <= 1 ? 'disabled' : ''}>← Prev</button>
          <span class="muted">Page ${page} of ${totalPages} — ${total} order${total === 1 ? '' : 's'}</span>
          <button class="btn small" id="myNext" ${page >= totalPages ? 'disabled' : ''}>Next →</button></div>`
        : (search || filter !== 'All' ? noOrdersHtml() : '<p class="muted">No orders here yet.</p>')}</div>`;
      enhanceCustomerSections(body);
      bindAdminDetailLinks(body);
      body.querySelectorAll('[data-f]').forEach((b) => b.onclick = () => { filter = b.dataset.f; page = 1; draw(); });
      wireStatusTabs(body);
      wireCleanRows(body);
      wireOrderCopyButtons(body, orders);
      const mySearchGo = () => {
        search = document.getElementById('mySearch').value.trim();
        if (isExactOrderQuery(search)) filter = 'All';
        page = 1; draw();
      };
      document.getElementById('mySearchGo').onclick = mySearchGo;
      const mySearchEl = document.getElementById('mySearch');
      mySearchEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') mySearchGo(); });
      mySearchEl.addEventListener('paste', () => setTimeout(() => {
        if (isExactOrderQuery(mySearchEl.value)) mySearchGo();
      }, 0));
      body.querySelectorAll('[data-clear-order-filters]').forEach((b) => b.onclick = () => {
        search = ''; filter = 'All'; page = 1; draw();
      });
      body.querySelectorAll('[data-check-pay]').forEach((b) => b.onclick = async () => {
        b.disabled = true;
        try { const r = await api('/api/orders/check-payment', { method: 'POST', body: { orderId: Number(b.dataset.checkPay) } });
          toast(r.message, r.state === 'failed' || r.state === 'mismatch'); viewDashboard('orders');
        } catch (e) { toast(e.message, true); b.disabled = false; }
      });
      body.querySelectorAll('[data-retry-pay]').forEach((b) => b.onclick = async () => {
        if (b.disabled) return; b.disabled = true;
        try { const r = await api('/api/orders/retry-payment', { method: 'POST', body: { orderId: Number(b.dataset.retryPay), country: COUNTRY } });
          if (r.redirectUrl) { toast(r.message || 'Redirecting to checkout…'); location.href = r.redirectUrl; return; }
          toast(r.message || 'Checkout started'); viewDashboard('orders');
        } catch (e) { toast(e.message, true); b.disabled = false; }
      });
      body.querySelectorAll('[data-cancel]').forEach((b) => b.onclick = async () => {
        if (!confirm('Cancel this order? The unused part is refunded to your wallet.')) return;
        try { await api('/api/orders/cancel', { method: 'POST', body: { orderId: Number(b.dataset.cancel) } }); toast('Order cancelled'); viewDashboard('orders'); await refreshMe(); }
        catch (e) { toast(e.message, true); }
      });
      const prev = document.getElementById('myPrev'); if (prev) prev.onclick = () => { if (page > 1) { page--; draw(); } };
      const next = document.getElementById('myNext'); if (next) next.onclick = () => { page++; draw(); };
    };
    await draw();
  }
  if (tab === 'wallet') {
    const w = await api('/api/wallet');
    // Integrated-only: only methods whose processor the admin has
    // actually connected for this country are ever listed.
    const methods = w.paymentMethods || [];
    body.innerHTML = `<div class="card" data-customer-section="add-funds"><h3>Add funds</h3>
      ${ME.impersonated && !hasFullLoginAsPower() ? `<p class="muted"><b>Mini login-as:</b> deposits are disabled while signed in as this customer — wallet orders only, from their existing balance. <button class="btn small lime" id="walletReturnAdmin">${returnLabel()}</button></p>`
      : methods.length ? `${ME.impersonated ? `<p class="muted"><b>Full ${loginAsActorLabel()} power:</b> adding funds credits <b>${esc(ME.email)}</b> through this panel's payment methods and is audit-logged as done by you.</p>` : ''}
      <label for="depAmt">Amount (${esc(w.currency)})</label><input id="depAmt" type="number" min="0.01" step="0.01">
      <label for="depEmail">Email for payment receipt &amp; recovery</label>
      <input id="depEmail" type="email" autocomplete="email" placeholder="you@email.com" value="${ME ? esc(ME.email) : ''}">
      <p class="muted">We keep this email with your payment — if you lose track of your account, support can retrieve everything from this email alone.</p>
      <label for="depMethod">Payment method</label><select id="depMethod">${methods.map((m) => `<option>${esc(m.method)}</option>`).join('')}</select>
      <p class="muted">Use the bar at the bottom of the screen to continue to payment.</p>
      <p class="muted">${w.instantAvailable ? 'Instant methods (Paystack / Flutterwave / pawaPay / Heleket Crypto) redirect you to pay and credit your wallet automatically once the payment succeeds. Other methods are credited after admin approval.' : 'Pay using the chosen method; your balance is credited once payment is confirmed by the admin.'}</p>`
      : `<p class="muted">No payment methods available yet for your country — please contact support to add funds.</p>
      ${supportButtonsHtml()}`}
      <p><button type="button" class="btn small" id="walletToHistory">Payment &amp; wallet history</button></p>
      </div>`;
    const wth = document.getElementById('walletToHistory');
    if (wth) wth.onclick = () => { history.replaceState(null, '', '#/dashboard?tab=history'); renderSidebar(); viewDashboard('history'); };
    const wra = document.getElementById('walletReturnAdmin');
    if (wra) wra.onclick = returnToAdmin;
    // Sticky bottom bar for add-funds too: amount + pay action always
    // visible, live as the amount/method changes, with Paystack's
    // minimum stated honestly instead of a checkout that cannot work.
    const amtEl = document.getElementById('depAmt');
    const methodEl = document.getElementById('depMethod');
    const drawDepBar = () => {
      if (!amtEl || !methodEl) { hideStickyBar(); return; }
      const amount = Number(amtEl.value) || 0;
      const instantMethod = methods.find((m) => m.method === methodEl.value && m.instant);
      let minor = Math.round(amount * 100);
      if (instantMethod && instantMethod.processorId === 'flutterwave'
        && (CONFIG.flutterwaveZeroDecimal || []).includes(w.currency))
        minor = Math.round(minor / 100) * 100;
      // Heleket invoices in USD: show the USD amount + USD minimum.
      const isHeleket = instantMethod && instantMethod.processorId === 'heleket';
      const usdMinor = isHeleket ? Math.round((amount / (w.fxRate || 1)) * 100) : minor;
      const display = isHeleket ? minorDisplay('USD', usdMinor) : minorDisplay(w.currency, minor);
      const minMinor = instantMethod ? checkoutMinMinor(instantMethod.processorId, isHeleket ? 'USD' : w.currency) : 0;
      if (instantMethod && (isHeleket ? usdMinor : minor) < minMinor) {
        const minDisplay = minorDisplay(isHeleket ? 'USD' : w.currency, minMinor);
        showStickyBar(`<span class="sticky-bar-info"><span class="sticky-bar-amount">${esc(display)}</span><br>
          <span class="sticky-bar-note warn">Too small for ${esc(methodEl.value)} checkout — minimum is ${esc(minDisplay)}</span></span>
          <button class="btn lime" id="depUseMin">Use ${esc(minDisplay)}</button>`);
        document.getElementById('depUseMin').onclick = () => { amtEl.value = ((minMinor / 100) * (isHeleket ? (w.fxRate || 1) : 1)).toFixed(2); drawDepBar(); };
        return;
      }
      showStickyBar(`<span class="sticky-bar-info"><span class="sticky-bar-amount">${esc(display)}</span><br>
        <span class="sticky-bar-note">${instantMethod ? `Instant via ${esc(methodEl.value)} — wallet credited automatically` : `Via ${esc(methodEl.value)} — credited after confirmation`}</span></span>
        <button class="btn lime" id="depGo" ${minor > 0 ? '' : 'disabled'}>${instantMethod ? `Continue to ${esc(methodEl.value)} — ${esc(display)}` : `Request deposit — ${esc(display)}`}</button>`);
      const depBtn = document.getElementById('depGo');
      depBtn.onclick = async () => {
        if (depBtn.disabled) return; // double-click guard
        depBtn.disabled = true;
        try { const r = await api('/api/wallet/deposit', { method: 'POST', body: { amount: Number(amtEl.value), currency: w.currency, method: methodEl.value, email: document.getElementById('depEmail').value } });
          if (r.redirectUrl) { toast(r.message || 'Redirecting to checkout…'); location.href = r.redirectUrl; return; }
          toast(r.message); viewDashboard('wallet'); } catch (e) { toast(e.message, true); depBtn.disabled = false; }
      };
    };
    if (amtEl && methodEl) { amtEl.oninput = drawDepBar; methodEl.onchange = drawDepBar; drawDepBar(); }
  }
  if (tab === 'history') {
    const w = await api('/api/wallet');
    body.innerHTML = `<div class="card" data-customer-section="payment-history"><h3>Payment history</h3>
      ${w.deposits.length ? `<table><tr><th>Amount</th><th>Method</th><th>Status</th><th>Date</th><th></th></tr>${w.deposits.map((d) => `<tr><td>${esc(d.display_amount)} ${esc(d.currency)}</td><td>${esc(d.method)}</td><td>${esc(d.status)}</td><td>${esc(d.created_at)}</td><td>${(!ME.impersonated || hasFullLoginAsPower()) && (d.provider === 'paystack' || d.provider === 'flutterwave' || d.provider === 'pawapay' || d.provider === 'heleket') && d.status === 'pending' ? `<button class="btn small" data-check-deposit="${esc(d.reference)}">Check ${esc(d.method)} status</button>` : ''}</td></tr>`).join('')}</table>` : '<p class="muted">No payments yet.</p>'}
      </div>
      <div class="card" data-customer-section="wallet-history"><h3>Wallet history</h3>
      ${w.ledger.length ? `<table><tr><th>Type</th><th>Amount (USD)</th><th>Ref</th><th>Date</th></tr>${w.ledger.map((l) => `<tr><td>${esc(l.type)}</td><td>${(l.amount_micro / 1e6).toFixed(6)}</td><td>${esc(l.ref)}</td><td>${esc(l.created_at)}</td></tr>`).join('')}</table>` : '<p class="muted">No movements yet.</p>'}
      </div>`;
    body.querySelectorAll('[data-check-deposit]').forEach((b) => b.onclick = async () => {
      b.disabled = true;
      try { const r = await api('/api/wallet/deposit/check', { method: 'POST', body: { reference: b.dataset.checkDeposit } });
        toast(r.message || `Deposit status: ${r.status}`, r.status === 'rejected'); await refreshMe(); viewDashboard('history');
      } catch (e) { toast(e.message, true); b.disabled = false; }
    });
  }
  if (tab === 'mass') {
    const cat = await api(`/api/catalogue?currency=${CURRENCY}&country=${COUNTRY}`);
    const services = [];
    cat.platforms.forEach((p) => p.categories.forEach((ct) => ct.services.forEach((s) => services.push({ ...s, platform: p.name, category: ct.name, label: `${p.name} — ${s.name}` }))));
    body.innerHTML = `<div class="card" data-customer-section="mass-order"><h3>Mass order</h3>
      <label for="massSvc">Service</label><select id="massSvc">${services.map((s) => `<option value="${s.id}">${esc(s.label)} — ${esc(s.price)}</option>`).join('')}</select>
      <label for="massText">One order per line: link | quantity</label>
      <textarea id="massText" rows="7" placeholder="https://… | 1000&#10;https://… | 500"></textarea>
      <div id="massLinkWarning" class="hidden" role="alert" style="border:1px solid #fbbf24;background:rgba(251,191,36,.1);border-radius:12px;padding:10px 12px;margin:8px 0"></div>
      <p class="muted" id="massTotal">Total charge: — (enter lines to see the exact total before placing)</p>
      ${canPlaceLoginAsOrders() ? `<p class="muted"><b>Placing for ${esc(ME.email)}:</b> wallet balance <b id="massBalance">…</b> — the total must fit their balance${hasFullLoginAsPower() ? '; add funds to their wallet first if it does not (mass orders are wallet-paid)' : '; you cannot add funds or use checkout'}.</p>`
        : ME.impersonated ? '<p class="muted"><b>View-only:</b> mass orders are disabled while viewing as this customer — their wallet will not be charged.</p>' : ''}<button class="btn lime" id="massGo" ${ME.impersonated && !canPlaceLoginAsOrders() ? 'disabled' : ''}>${ME.impersonated && !canPlaceLoginAsOrders() ? 'Mass order disabled (view-only)' : canPlaceLoginAsOrders() ? 'Place mass order for customer' : 'Place mass order'}</button><div id="massOut"></div></div>`;
    let massWallet = null;
    if (canPlaceLoginAsOrders()) api('/api/wallet').then((w) => { massWallet = w; const mb = document.getElementById('massBalance'); if (mb) mb.textContent = w.balance; massTotal(); }).catch(() => {});
    const massLinkWarnings = () => {
      const svc = services.find((s) => s.id === Number(document.getElementById('massSvc').value));
      if (!svc) return [];
      const links = document.getElementById('massText').value.split('\n').map((l) => l.trim()).filter(Boolean)
        .map((l) => (l.split('|')[0] || '').trim()).filter(Boolean);
      return orderLinkWarnings(svc, links);
    };
    const massTotal = () => {
      const svc = services.find((s) => s.id === Number(document.getElementById('massSvc').value));
      const warnings = massLinkWarnings();
      const warnBox = document.getElementById('massLinkWarning');
      if (warnings.length) {
        warnBox.classList.remove('hidden');
        warnBox.innerHTML = warnings.map((w) => `<p style="margin:0 0 6px;font-weight:600;color:#fde68a">Warning: ${esc(w)}</p>`).join('');
      } else { warnBox.classList.add('hidden'); warnBox.innerHTML = ''; }
      const lines = document.getElementById('massText').value.split('\n').map((l) => l.trim()).filter(Boolean);
      let microTotal = 0; let valid = 0;
      for (const l of lines) { const q = Number((l.split('|')[1] || '').trim());
        if (svc && Number.isInteger(q) && q >= svc.min && q <= svc.max) { microTotal += Math.max(1, Math.round(svc.priceMicro * q / 1000)); valid++; } }
      window.__massQuote = { microTotal, valid, display: exactDisplay(CURRENCY, microTotal, cat.fxRate || 1) };
      document.getElementById('massTotal').textContent = valid
        ? `Total charge for ${valid} valid line(s): ${exactDisplay(CURRENCY, microTotal, cat.fxRate || 1)} — charged from ${canPlaceLoginAsOrders() ? "the customer's" : 'your'} wallet${canPlaceLoginAsOrders() && massWallet ? (massWallet.balanceMicro >= microTotal ? ` · balance ${massWallet.balance} → ${exactDisplay(CURRENCY, massWallet.balanceMicro - microTotal, cat.fxRate || 1)} remaining` : ` · INSUFFICIENT: balance is ${massWallet.balance} — ${hasFullLoginAsPower() ? 'add funds to their wallet first' : 'customer must add funds'}`) : ''}`
        : 'Total charge: — (enter lines to see the exact total before placing)';
      const mg = document.getElementById('massGo');
      if (mg && canPlaceLoginAsOrders()) mg.disabled = !(valid && massWallet && massWallet.balanceMicro >= microTotal);
    };
    document.getElementById('massText').oninput = massTotal;
    document.getElementById('massSvc').onchange = massTotal;
    const massBtn = document.getElementById('massGo');
    massBtn.onclick = async () => {
      if (massBtn.disabled) return; // double-click guard
      const warnings = massLinkWarnings();
      if (warnings.length && !confirm(`Link warning:\n\n${warnings.join('\n\n')}\n\nOrder with these links anyway?`)) return;
      if (canPlaceLoginAsOrders()) {
        const mq = window.__massQuote || {};
        if (!confirm(`Place this mass order for ${ME.email}?\n\n${mq.valid || 0} order(s) · total charge from their wallet: ${mq.display || '—'}\nTheir balance: ${massWallet ? massWallet.balance : '—'}\n\nThis is audit-logged as placed by you (${loginAsActorLabel()}) for this customer.`)) return;
      }
      massBtn.disabled = true;
      const items = document.getElementById('massText').value.split('\n').map((l) => l.trim()).filter(Boolean)
        .map((l) => { const [link, quantity] = l.split('|').map((x) => x.trim()); return { link, quantity: Number(quantity) }; });
      try { const r = await api('/api/order', { method: 'POST', body: { serviceId: Number(document.getElementById('massSvc').value), items, link: items[0]?.link, quantity: items[0]?.quantity } });
        document.getElementById('massOut').innerHTML = r.results.map((x) => `<div class="kv"><span>${esc(x.link || x.code || '')}</span><span>${x.error ? `<span class="status-Cancelled">${esc(x.error)}</span>` : `${esc(x.code)} — ${esc(x.status)}`}</span></div>`).join('');
        await refreshMe(); } catch (e) { toast(e.message, true); } finally { massBtn.disabled = false; }
    };
  }
  if (tab === 'bonus') {
    const link = `${location.origin}${PANEL_SLUG ? '/panel/' + PANEL_SLUG : ''}/#/?ref=${ME.id}`;
    const pct = CONFIG.referralPercent ?? 10;
    let stats = { referralCount: 0, referralEarnings: '—' };
    try { stats = await api('/api/wallet'); } catch (_) {}
    body.innerHTML = `<div class="card" data-customer-section="referrals"><h3>Referrals / Bonus · ${pct}%</h3>
      <p class="muted">Share ${esc(brandName())} with friends and other sellers. When someone joins with your link, you earn ${pct}% of each approved deposit they make, credited automatically to your wallet.</p>
      <label>Your referral link</label>
      <div class="row"><input id="refLink" class="grow" readonly value="${esc(link)}">
      <button class="btn lime" id="refCopy">Copy link</button></div>
      <div class="card" data-customer-section="referral-stats" style="margin-top:12px"><h3>Referral stats</h3>
        <div class="kv"><span>Customers brought</span><b>${Number(stats.referralCount || 0).toLocaleString()}</b></div>
        <div class="kv"><span>Commission earned</span><b>${esc(stats.referralEarnings || '—')}</b></div>
      </div>
      </div>`;
    enhanceCustomerSections(body);
    document.getElementById('refCopy').onclick = () => copyWithToast(link, 'Referral link copied', 'referral link');
  }
  if (tab === 'tickets') {
    const { tickets } = await api('/api/tickets');
    body.innerHTML = `${(CONFIG.supportWhatsappEnabled || CONFIG.supportTelegramEnabled) ? `<div class="card" data-customer-section="chat-support" style="border-color:#25D366"><h3>Chat with us</h3>
      <p class="muted">The fastest way to reach us — tap below and ${CONFIG.supportWhatsappEnabled && CONFIG.supportTelegramEnabled ? 'WhatsApp or Telegram' : (CONFIG.supportWhatsappEnabled ? 'WhatsApp' : 'Telegram')} opens ready to message. For order problems, the support buttons next to the order in the Orders tab include your order code automatically.</p>
      <div class="row">${supportButtonsHtml()}</div></div>` : ''}
      <div class="card" data-customer-section="support-tickets"><h3>Support tickets</h3>
      ${ME.impersonated && !hasFullLoginAsPower() ? `<p class="muted"><b>View-only:</b> opening or replying to tickets as this customer is disabled. ${returnLabel()} and reply from support instead.</p>` : ME.impersonated ? `<p class="muted"><b>Full ${loginAsActorLabel()} power:</b> tickets opened/replied here are for <b>${esc(ME.email)}</b> and audit-logged as done by you.</p>` : ''}
      <label for="tkSubj">Subject</label><input id="tkSubj" ${ME.impersonated && !hasFullLoginAsPower() ? 'disabled' : ''}><label for="tkMsg">Message</label><textarea id="tkMsg" rows="3" ${ME.impersonated && !hasFullLoginAsPower() ? 'disabled' : ''}></textarea>
      <button class="btn primary" id="tkGo" ${ME.impersonated && !hasFullLoginAsPower() ? 'disabled' : ''}>${ME.impersonated && !hasFullLoginAsPower() ? 'Open ticket disabled (view-only)' : 'Open ticket'}</button></div>
      ${tickets.map((t) => `<div class="card"><h4>#${t.id} — ${esc(t.subject)} <span class="pill">${esc(t.status)}</span></h4>
        ${t.messages.map((m) => `<p><b>${m.author === 'admin' ? 'Support' : 'You'}:</b> ${esc(m.body)} <small class="muted">${esc(m.created_at)}</small></p>`).join('')}
        <div class="row"><input class="grow" id="tkReply${t.id}" placeholder="${ME.impersonated && !hasFullLoginAsPower() ? 'Reply disabled (view-only)' : 'Reply…'}" ${ME.impersonated && !hasFullLoginAsPower() ? 'disabled' : ''}><button class="btn small" data-reply="${t.id}" ${ME.impersonated && !hasFullLoginAsPower() ? 'disabled' : ''}>Send</button></div></div>`).join('')}`;
    document.getElementById('tkGo').onclick = async () => {
      try { await api('/api/tickets', { method: 'POST', body: { subject: document.getElementById('tkSubj').value, message: document.getElementById('tkMsg').value } }); viewDashboard('tickets'); }
      catch (e) { toast(e.message, true); }
    };
    body.querySelectorAll('[data-reply]').forEach((b) => b.onclick = async () => {
      try { await api('/api/tickets/reply', { method: 'POST', body: { ticketId: Number(b.dataset.reply), message: document.getElementById('tkReply' + b.dataset.reply).value } }); viewDashboard('tickets'); }
      catch (e) { toast(e.message, true); }
    });
  }
  if (tab === 'api') {
    const k = await api('/api/profile/apikey');
    const endpoint = `${location.origin}/api/v2`;
    const ex = (action, extra) => `curl -X POST ${endpoint} \\\n  -d "key=YOUR_API_KEY" -d "action=${action}"${extra || ''}`;
    body.innerHTML = `<div class="card" data-customer-section="reseller-api"><h3>Reseller API</h3>
      <p class="muted">Run your own panel on top of PoloViral. Connect any SMM API v2 system (Perfect Panel and similar) with your personal API key — orders are charged to your wallet and delivered by our provider network.</p>
      <div class="kv"><span>API endpoint</span><span class="row"><code id="apiEndpoint">${esc(endpoint)}</code><button class="btn small" id="apiCopyEndpoint">Copy</button></span></div>
      <div class="kv"><span>Your API key</span><b>${k.hasKey ? esc(k.masked) : 'Not generated yet'}</b></div>
      ${k.hasKey ? `<div class="kv"><span>Status</span><span>${k.enabled ? '<b style="color:var(--lime)">Enabled</b>' : '<b class="status-Cancelled">Disabled by admin</b>'}</span></div>
      <div class="kv"><span>Last regenerated</span><span>${esc(k.regeneratedAt || '—')}</span></div>
      <div class="kv"><span>Last used</span><span>${esc(k.lastUsedAt || 'Never')}</span></div>` : ''}
      <div id="apiNewKey"></div>
      ${ME.impersonated && !hasFullLoginAsPower() ? '<p class="muted"><b>View-only:</b> generating/regenerating this customer\'s API key and changing their IP whitelist are disabled.</p>' : ME.impersonated ? `<p class="muted"><b>Full ${loginAsActorLabel()} power:</b> API key/whitelist changes here apply to <b>${esc(ME.email)}</b> and are audit-logged as done by you (the key itself is never logged).</p>` : ''}
      ${k.hasKey ? `<p class="muted">Regenerating creates a new key and the old one stops working immediately. For security your key is stored hashed, so the full key is shown only once, right after it is generated — copy it then.</p>
      <h4>IP whitelist (optional)</h4>
      <label for="apiIps">Allowed IPs or CIDR ranges, one per line or comma-separated. Leave empty to allow any IP.</label>
      <textarea id="apiIps" rows="2" placeholder="e.g. 203.0.113.10, 198.51.100.0/24">${esc(k.ipWhitelist)}</textarea>
      <button class="btn" id="apiSaveIps" ${ME.impersonated && !hasFullLoginAsPower() ? 'disabled' : ''}>Save whitelist</button>` : ''}
      </div>
      <div class="card" data-customer-section="api-docs"><h3>API documentation</h3>
      <p class="muted">SMM API v2 compatible. Send a POST request with form fields <code>key</code> and <code>action</code> to <code>${esc(endpoint)}</code>. All prices and balances are in USD. Errors come back as JSON: <code>{"error":"..."}</code>.</p>
      <table><tr><th>Action</th><th>Parameters</th><th>Returns</th></tr>
      <tr><td><code>services</code></td><td>—</td><td>List of services with PoloViral service IDs and selling rates per 1,000</td></tr>
      <tr><td><code>balance</code></td><td>—</td><td>Your wallet balance</td></tr>
      <tr><td><code>add</code></td><td><code>service</code>, <code>link</code>, <code>quantity</code>, optional <code>runs</code> + <code>interval</code> (drip-feed)</td><td>The new order ID</td></tr>
      <tr><td><code>status</code></td><td><code>order</code> (one ID, or several comma-separated)</td><td>Charge, start count, status, remains</td></tr>
      <tr><td><code>multi-status</code></td><td><code>orders</code> (comma-separated IDs)</td><td>Status object per order ID</td></tr>
      <tr><td><code>refill</code></td><td><code>order</code></td><td>Not available — refill requests are removed; returns an error</td></tr>
      <tr><td><code>refill_status</code></td><td><code>refill</code></td><td>Status of a historical refill (read-only)</td></tr>
      <tr><td><code>cancel</code></td><td><code>order</code></td><td><code>{"status":"success"}</code>; the undelivered part is refunded to your wallet</td></tr></table>
      <h4>Examples</h4>
      <label>Balance</label><pre>${esc(ex('balance'))}</pre><pre>{"balance":"25.50","currency":"USD"}</pre>
      <label>Services</label><pre>${esc(ex('services'))}</pre><pre>[{"service":"12","name":"TikTok Likes | Real","type":"Default","category":"TikTok - Likes","rate":"1.20","min":"10","max":"10000","dripfeed":false,"refill":false,"cancel":true}]</pre>
      <label>Add order</label><pre>${esc(ex('add', ' \\\n  -d "service=12" -d "link=https://www.tiktok.com/@user/video/123" -d "quantity=1000"'))}</pre><pre>{"order":1042}</pre>
      <label>Order status</label><pre>${esc(ex('status', ' \\\n  -d "order=1042"'))}</pre><pre>{"charge":"1.20","start_count":"0","status":"In progress","remains":"500","currency":"USD"}</pre>
      <label>Multi-status</label><pre>${esc(ex('multi-status', ' \\\n  -d "orders=1042,1043"'))}</pre><pre>{"1042":{"charge":"1.20","start_count":"0","status":"In progress","remains":"500","currency":"USD"},"1043":{"error":"Incorrect order ID"}}</pre>
      <label>Refill (removed)</label><pre>${esc(ex('refill', ' \\\n  -d "order=1042"'))}</pre><pre>{"error":"Refill requests are not available"}</pre>
      <label>Refill status</label><pre>${esc(ex('refill_status', ' \\\n  -d "refill=7"'))}</pre><pre>{"status":"Completed"}</pre>
      <label>Cancel</label><pre>${esc(ex('cancel', ' \\\n  -d "order=1042"'))}</pre><pre>{"status":"success"}</pre>
      </div>`;
    const copyText = (t, msg) => copyWithToast(t, msg);
    document.getElementById('apiCopyEndpoint').onclick = () => copyText(endpoint, 'Endpoint copied');
    document.getElementById('apiGen').onclick = async () => {
      if (k.hasKey && !confirm(ME.impersonated ? `Regenerate ${ME.email}'s API key? Their old key stops working immediately. This is audit-logged as done by you (${loginAsActorLabel()}).` : 'Regenerate your API key? The old key stops working immediately and anything using it (e.g. your own panel) must be updated.')) return;
      try {
        const r = await api('/api/profile/apikey/generate', { method: 'POST' });
        const box = document.getElementById('apiNewKey');
        box.innerHTML = `<div class="card" style="border-color:var(--lime)"><h4>Your new API key — copy it now</h4>
          <div class="row"><code class="grow" style="word-break:break-all">${esc(r.apiKey)}</code><button class="btn small lime" id="apiCopyKey">Copy key</button></div>
          <p class="muted">This full key is shown only once. It is stored hashed, so it cannot be displayed again — if you lose it, regenerate a new one.</p></div>`;
        document.getElementById('apiCopyKey').onclick = () => copyText(r.apiKey, 'API key copied');
        toast('New API key generated');
      } catch (e) { toast(e.message, true); }
    };
    const saveIps = document.getElementById('apiSaveIps');
    if (saveIps) saveIps.onclick = async () => {
      try { const r = await api('/api/profile/apikey/whitelist', { method: 'POST', body: { ips: document.getElementById('apiIps').value } });
        toast('Whitelist saved'); document.getElementById('apiIps').value = r.ipWhitelist; } catch (e) { toast(e.message, true); }
    };
  }
  if (tab === 'panel') await viewOwnPanel(body);
  if (tab === 'profile') {
    body.innerHTML = `<div class="card" data-customer-section="profile"><h3>Profile</h3>
      <div class="kv"><span>Email</span><span>${esc(ME.email)}</span></div>
      <div class="kv"><span>Country / currency</span><span>${esc(ME.country)} · ${esc(ME.currency)}</span></div></div>
      <div class="card" data-customer-section="change-password"><h3>Change password</h3>
      <label for="pfCur">Current password</label>${pwField('pfCur', 'Current password')}
      <label for="pfNew">New password</label>${pwField('pfNew', 'New password')}
      <label for="pfConf">Confirm new password</label>${pwField('pfConf', 'Repeat new password')}
      ${ME.impersonated ? '<p class="muted"><b>View-only:</b> changing this customer\'s password is disabled. Return to admin and use Reset PW if they need a new password.</p>' : ''}
      <button class="btn primary" id="pfGo" ${ME.impersonated ? 'disabled' : ''}>${ME.impersonated ? 'Change password disabled (view-only)' : 'Change password'}</button></div>`;
    document.getElementById('pfGo').onclick = async () => {
      try { await api('/api/profile/password', { method: 'POST', body: { current: document.getElementById('pfCur').value, next: document.getElementById('pfNew').value, confirm: document.getElementById('pfConf').value } });
        toast('Password changed'); } catch (e) { toast(e.message, true); }
    };
  }
  enhanceCustomerSections(body);
}

// ---------------- Admin detail views ----------------
// Clicking a retrieved account / order customer opens full account
// activity; clicking an order opens its detail (link destination,
// account, cancel for wrong-link cases). Rendered into #adminDetail
// at the top of the admin page so lists/filters underneath survive.
function bindAdminDetailLinks(root) {
  (root || document).querySelectorAll('[data-acct],[data-guest-acct],[data-order-detail]').forEach((b) => {
    if (b.dataset.boundDetail) return;
    b.dataset.boundDetail = '1';
    b.onclick = (e) => {
      e.preventDefault();
      if (b.dataset.acct) showAccountActivity(`userId=${encodeURIComponent(b.dataset.acct)}`);
      else if (b.dataset.guestAcct) showAccountActivity(`email=${encodeURIComponent(b.dataset.guestAcct)}`);
      else showOrderDetail(b.dataset.orderDetail);
    };
  });
}
const acctBtn = (o) => o.userId
  ? `<button class="linklike" data-acct="${o.userId}" title="View account activity">${esc(o.userEmail || o.userName || ('#' + o.userId))}</button>`
  : `<button class="linklike" data-guest-acct="${esc(o.paymentEmail || o.guestEmail || '')}" title="View guest activity">${esc(o.guestEmail || o.paymentEmail || 'Guest')}</button>`;
const panelOrderHtml = (o) => o && o.panelName ? `<div class="kv"><span>Panel</span><span><span class="pill">${esc(o.panelName)}</span>${o.panelCustomerEmail ? `<br><small class="muted">customer ${esc(o.panelCustomerEmail)}</small>` : ''}${o.wholesaleCharge ? `<br><small class="muted">wholesale ${esc(o.wholesaleCharge)}</small>` : ''}</span></div>` : '';
const orderBtn = (o) => `<button class="linklike" data-order-detail="${o.id}" title="View order detail"><span class="pill id">${esc(o.code)}</span></button>`;
function detailShell(title, inner) {
  const box = document.getElementById('adminDetail');
  if (!box) return null;
  box.innerHTML = `<div class="card detail-card"><div class="row" style="justify-content:space-between">
    <h3 style="margin:0">${title}</h3><button class="btn small" id="detailClose">Close</button></div>${inner}</div>`;
  document.getElementById('detailClose').onclick = () => { box.innerHTML = ''; };
  box.scrollIntoView({ behavior: 'smooth', block: 'start' });
  return box;
}
async function showAccountActivity(qs) {
  const box = detailShell('Account activity', '<p class="muted">Loading…</p>');
  if (!box) return;
  let r;
  try { r = await api(`/api/admin/users/activity?${qs}`); }
  catch (e) { detailShell('Account activity', `<p class="status-Cancelled">${esc(e.message)}</p>`); return; }
  const u = r.account;
  const ordersTable = r.orders.length ? `<h4>Orders (${r.counts.orders})</h4>
    <table><tr><th>Code</th><th>Service</th><th>Link</th><th>Qty</th><th>Charge</th><th>Status</th><th>Date</th></tr>
    ${r.orders.map((o) => `<tr><td>${orderBtn(o)}<div class="row" style="margin-top:6px">${orderCopyButtonsHtml(o)}</div></td><td data-no-i18n>${esc(o.service)}${o.panelName ? `<br><small class="muted">via ${esc(o.panelName)}${o.panelCustomerEmail ? ' · ' + esc(o.panelCustomerEmail) : ''}</small>` : ''}</td>
      <td><small style="word-break:break-all">${esc(o.link)}</small></td><td>${o.quantity}${countsLine(o, true)}</td><td>${esc(o.charge)}</td>
      <td>${orderStatusHtml(o)}${o.cancelledBy ? `<br><small class="muted">by ${esc(o.cancelledBy)}</small>` : ''}</td>
      <td><small>${esc(o.createdAt)}</small></td></tr>`).join('')}</table>`
    : '<p class="muted">No orders yet.</p>';
  const payments = r.payments.length ? `<h4>Order payments (${r.payments.length})</h4>
    ${r.payments.map((p) => `<div class="kv"><span><button class="linklike" data-order-detail="${p.orderId}">${esc(p.orderCode)}</button> · ${esc(p.reference)} · ${esc(p.provider)}</span><span>${esc(p.amount)} · ${esc(p.status)} · ${esc(p.createdAt)}</span></div>`).join('')}` : '';
  if (r.guest) {
    detailShell(`Guest activity — ${esc(r.email)}`, `
      <p class="muted">No account — guest checkout only. Orders and payments tied to this payment email:</p>
      ${ordersTable}${payments}`);
    bindAdminDetailLinks(box);
    wireOrderCopyButtons(box, r.orders);
    return;
  }
  detailShell(`Account #${u.id} — ${esc(u.email)}`, `
    <div class="kv"><span>Name</span><span>${esc(u.name || '—')}</span></div>
    <div class="kv"><span>Presence</span><span>${presenceHtml(u)}</span></div>
    <div class="kv"><span>Role / status</span><span>${esc(u.role)}${u.banned ? ' · <b class="status-Cancelled">Banned</b>' : ' · Active'}</span></div>
    <div class="kv"><span>Country / currency</span><span>${esc(u.country || '—')} / ${esc(u.currency || '—')}</span></div>
    <div class="kv"><span>Balance</span><b>${esc(u.balance)}</b></div>
    <div class="kv"><span>Total spent (net of refunds)</span><b>${esc(u.spent)}</b></div>
    <div class="kv"><span>Orders / deposits / tickets / API orders</span><span>${r.counts.orders} / ${r.counts.deposits} / ${r.counts.tickets} / ${r.counts.apiOrders}</span></div>
    ${u.referredByEmail ? `<div class="kv"><span>Referred by</span><span>${esc(u.referredByEmail)}</span></div>` : ''}
    <div class="kv"><span>Joined</span><span>${esc(u.createdAt)}</span></div>
    <div class="kv"><span>Reseller API</span><span>${r.api.hasKey ? `${esc(r.api.masked)} · ${r.api.enabled ? 'Enabled' : 'Disabled'}${r.api.lastUsedAt ? ` · last used ${esc(r.api.lastUsedAt)}` : ''}` : 'No key generated'}</span></div>
    <div class="row" style="margin:10px 0">
      <input type="number" id="actAmt" min="0" step="any" placeholder="Amount KSh" title="Amount in KSh — then tap ADD FUNDS or REMOVE FUNDS" style="width:120px;margin:0">
      <button class="btn small lime" id="actAddFunds">ADD FUNDS</button>
      <button class="btn small danger" id="actRemoveFunds">REMOVE FUNDS</button>
      <button class="btn small" id="actBan">${u.banned ? 'Unban' : 'Ban'}</button>
      ${u.role === 'customer' ? `<button class="btn small" id="actAs">Log in as${u.isPanelOwner ? ' reseller' : ''}</button>` : ''}
      ${r.api.hasKey ? `<button class="btn small ${r.api.enabled ? 'danger' : 'lime'}" id="actApi">${r.api.enabled ? 'Disable API' : 'Enable API'}</button>` : ''}
      <button class="btn small" id="actRp">Reset PW</button>
    </div>
    ${ordersTable}
    ${r.deposits.length ? `<h4>Deposits (${r.counts.deposits})</h4>
      ${r.deposits.map((d) => `<div class="kv"><span>${esc(d.method)}${d.reference ? ` · ${esc(d.reference)}` : ''}${d.paymentEmail ? `<br><small class="muted">paid with ${esc(d.paymentEmail)}</small>` : ''}</span><span>${esc(d.amount)} (${esc(d.amountKsh)}) · ${esc(d.status)} · ${esc(d.createdAt)}</span></div>`).join('')}` : ''}
    ${payments}
    ${r.tickets.length ? `<h4>Support tickets (${r.counts.tickets})</h4>
      ${r.tickets.map((t) => `<div class="kv"><span>#${t.id} ${esc(t.subject)}</span><span>${esc(t.status)} · ${esc(t.createdAt)}</span></div>
        ${t.messages.map((m) => `<p style="margin:4px 0 4px 14px"><small class="muted">${esc(m.author)} · ${esc(m.created_at)}:</small> ${esc(m.body)}</p>`).join('')}`).join('')}` : ''}
    ${r.ledger.length ? `<h4>Wallet ledger (latest ${r.ledger.length})</h4>
      ${r.ledger.map((l) => `<div class="kv"><span>${esc(l.type)}${l.ref ? ` · ${esc(l.ref)}` : ''}</span><span>${l.amountMicro < 0 ? '−' : '+'}${esc(String(l.amount).replace('-', ''))} · ${esc(l.createdAt)}</span></div>`).join('')}` : ''}`);
  bindAdminDetailLinks(box);
  wireOrderCopyButtons(box, r.orders);
  const reload = () => showAccountActivity(`userId=${u.id}`);
  const actFundsButtons = [document.getElementById('actAddFunds'), document.getElementById('actRemoveFunds')];
  actFundsButtons.forEach((b, i) => { if (b) b.onclick = async () => {
    const done = await runFundsAction({ direction: i === 0 ? 'add' : 'remove', inputId: 'actAmt',
      targetLabel: `${u.email} (#${u.id})`, buttons: actFundsButtons,
      send: async (amountKsh) => (await api('/api/admin/users/adjust', { method: 'POST', body: { userId: u.id, amountKsh } })).balance });
    if (done) reload();
  }; });
  document.getElementById('actBan').onclick = async () => {
    try { await api('/api/admin/users/ban', { method: 'POST', body: { userId: u.id, banned: !u.banned } }); toast(u.banned ? 'Unbanned' : 'Banned'); reload(); } catch (e) { toast(e.message, true); } };
  const asBtn = document.getElementById('actAs');
  if (asBtn) asBtn.onclick = async () => {
    loginAsCustomer(u.id, u.email); };
  const apiBtn = document.getElementById('actApi');
  if (apiBtn) apiBtn.onclick = async () => {
    try { await api('/api/admin/users/api-access', { method: 'POST', body: { userId: u.id, enabled: !r.api.enabled } }); toast(r.api.enabled ? 'API access disabled' : 'API access enabled'); reload(); } catch (e) { toast(e.message, true); } };
  document.getElementById('actRp').onclick = async () => {
    const pw = prompt('New password for this user (min 6 characters):'); if (!pw) return;
    try { await api('/api/admin/users/reset-password', { method: 'POST', body: { userId: u.id, password: pw } }); toast('Password reset'); } catch (e) { toast(e.message, true); } };
}
async function showOrderDetail(id) {
  const box = detailShell('Order detail', '<p class="muted">Loading…</p>');
  if (!box) return;
  let r;
  try { r = await api(`/api/admin/orders/detail?id=${encodeURIComponent(id)}`); }
  catch (e) { detailShell('Order detail', `<p class="status-Cancelled">${esc(e.message)}</p>`); return; }
  const o = r.order;
  const isUrl = /^https?:\/\//i.test(o.link || '');
  detailShell(`Order ${esc(o.code)} — ${orderStatusHtml(o)}`, `
    <label>Link destination (what the customer asked to boost)</label>
    <div class="dest-link"><div class="url" data-no-i18n>${esc(o.link)}</div>
      <div class="row" style="margin-top:8px">
        <button class="btn small" id="odCopyCode">Copy order ID</button>
        <button class="btn small" id="odCopy">Copy link</button>
        ${isUrl ? `<a class="btn small lime" href="${esc(o.link)}" target="_blank" rel="noopener noreferrer">Open link ↗</a>` : '<small class="muted">Not a web URL — copy it to check the profile/handle.</small>'}
      </div></div>
    <label>Provider order ID (give this to the provider in a dispute)</label>
    <div class="dest-link"><div class="url" data-no-i18n>${o.providerOrderId ? esc(o.providerOrderId) : 'Not dispatched yet — no provider order ID'}</div>
      <div class="row" style="margin-top:8px">
        ${o.providerOrderId ? '<button class="btn small lime" id="odCopyProvider">Copy provider order ID</button>' : ''}
        <small class="muted">Provider: ${esc(o.provider || '—')}${o.providerStatus ? ` · ${esc(o.provider || 'Provider')} says: ${esc(o.providerStatus)}${o.providerStatusCheckedAt ? ` · checked ${esc(o.providerStatusCheckedAt)} UTC` : ''}` : ' · provider status not checked yet'} · PoloViral order ${esc(o.code)}</small>
      </div></div>
    <div class="kv"><span>Placed by</span><span>${r.account
      ? `<button class="linklike" data-acct="${r.account.id}" title="View account activity">#${r.account.id} ${esc(r.account.email)}</button>${r.account.name ? ` (${esc(r.account.name)})` : ''} · balance ${esc(r.account.balance)} · spent ${esc(r.account.spent)}${r.account.banned ? ' · <b class="status-Cancelled">Banned</b>' : ''}`
      : `Guest${o.paymentEmail || o.guestEmail ? ` — <button class="linklike" data-guest-acct="${esc(o.paymentEmail || o.guestEmail)}" title="View guest activity">${esc(o.paymentEmail || o.guestEmail)}</button>` : ''}`}</span></div>
    ${o.paymentEmail ? `<div class="kv"><span>Payment email</span><span>${esc(o.paymentEmail)}</span></div>` : ''}
    ${panelOrderHtml(o)}
    <div class="kv"><span>Service</span><span data-no-i18n>${esc(o.service)}</span></div>
    <div class="kv"><span>Quantity${o.runs ? ` (drip-feed ${o.runs} runs${o.intervalMin ? `, every ${o.intervalMin} min` : ''})` : ''}</span><span>${o.quantity}${o.remains != null ? ` · remains ${o.remains}` : ''}</span></div>
    ${countsKv(o, true)}
    <div class="kv"><span>Charge</span><b>${esc(o.charge)}</b></div>
    ${o.paid ? `<div class="kv"><span>Actually paid</span><span>${esc(o.paid)}${o.paidAt ? ` · ${esc(o.paidAt)}` : ''}</span></div>` : ''}
    ${o.refundedMicro ? `<div class="kv"><span>Refunded</span><span>${esc(o.refunded)}</span></div>` : ''}
    <div class="kv"><span>Payment</span><span>${esc(o.paymentLabel)}${o.payAmount ? ` · ${esc(o.payAmount)}` : ''}${o.payReference ? ` · ${esc(o.payReference)}` : ''}</span></div>
    <div class="kv"><span>Source / placed / updated</span><span>${esc(o.source)} · ${esc(o.createdAt)}${o.updatedAt ? ` · ${esc(o.updatedAt)}` : ''}</span></div>
    ${o.cancelledBy ? `<div class="kv"><span>Cancelled by</span><span>${esc(o.cancelledBy)}${o.cancelReason ? ` — ${esc(o.cancelReason)}` : ''}</span></div>` : ''}
    ${o.negativeMargin ? '<p class="status-Cancelled">Warning: provider cost is above the charge on this order (negative margin).</p>' : ''}
    ${r.payments.length ? `<h4>Payment attempts</h4>${r.payments.map((p) => `<div class="kv"><span>${esc(p.reference)} · ${esc(p.provider)}${p.paymentEmail ? `<br><small class="muted">${esc(p.paymentEmail)}</small>` : ''}</span><span>${esc(p.amount)} · ${esc(p.status)} · ${esc(p.createdAt)}</span></div>`).join('')}` : ''}
    ${r.refills.length ? `<h4>Refills</h4>${r.refills.map((x) => `<div class="kv"><span>#${x.id}${x.providerRefillId ? ` · provider refill ${esc(x.providerRefillId)}` : ''}</span><span>${esc(x.status)} · ${esc(x.createdAt)}</span></div>`).join('')}` : ''}
    <div class="row" style="margin-top:12px">
      ${o.paymentState && o.paymentState !== 'paid' ? '<button class="btn small lime" id="odMarkPaid">Mark paid &amp; dispatch</button>' : ''}
      ${o.canCancel
        ? '<button class="btn danger" id="odCancel">Cancel order &amp; refund</button>'
        : `<button class="btn danger" disabled title="${esc(o.cancelDisabledReason || '')}">Cancel order</button>
           <small class="muted">${esc(o.cancelDisabledReason || 'This order cannot be cancelled.')}</small>`}
    </div>
    ${o.canCancel ? '<p class="muted">Wrong link? Cancelling asks the provider to cancel first, then refunds the undelivered portion to the customer (guests: refund recorded against their payment email).</p>' : ''}`);
  bindAdminDetailLinks(box);
  document.getElementById('odCopyCode').onclick = () => copyWithToast(o.code, 'Order ID copied', 'order ID');
  document.getElementById('odCopy').onclick = () => copyWithToast(o.link, 'Link copied', 'order link');
  const ocp = document.getElementById('odCopyProvider');
  if (ocp) ocp.onclick = () => copyWithToast(o.providerOrderId, 'Provider order ID copied');
  const mp = document.getElementById('odMarkPaid');
  if (mp) mp.onclick = async () => {
    if (!confirm('Confirm manual payment received? This marks the order paid and dispatches it.')) return;
    try { const r = await api('/api/admin/orders/mark-paid', { method: 'POST', body: { orderId: o.id } }); toast(r.order && r.order.status === 'Cancelled' ? `Marked paid, but provider rejected it: ${r.order.cancelReason || 'cancelled and refunded'}` : 'Marked paid and dispatched', !!(r.order && r.order.status === 'Cancelled')); showOrderDetail(o.id); } catch (e) { toast(e.message, true); } };
  const cb = document.getElementById('odCancel');
  if (cb) cb.onclick = async () => {
    if (!confirm(`Cancel order ${o.code}?\n\nLink: ${o.link}\n\nThe provider is asked to cancel first, then the undelivered portion is refunded to the customer.`)) return;
    cb.disabled = true;
    try { await api('/api/admin/orders/cancel', { method: 'POST', body: { orderId: o.id } }); toast('Order cancelled and refund processed'); showOrderDetail(o.id); }
    catch (e) { toast(e.message, true); cb.disabled = false; } };
}

// Employee entry: creation/reset always shows WHERE to sign in, with
// copyable details and (main admin only) a view-only test entry.
// The panel owner gets the same sign-in details for his employee,
// but cannot log in as the mini — that distinction is preserved.
const employeeStatusLabel = (u) => u.staffDisabled || u.banned || u.status === 'disabled'
  ? '<b class="status-Cancelled">Disabled</b>'
  : (u.mustChangePassword || u.status === 'waiting_first_sign_in')
    ? 'Waiting for first sign-in / password change' : 'Active';
function employeeSignInCardHtml(r, { canTest = false, userId = null } = {}) {
  const signIn = (r && r.signIn) || (r && r.employee && r.employee.signIn) || {};
  const employee = (r && r.employee) || {};
  const email = signIn.email || employee.email || '';
  const temp = (r && r.tempPassword) || '';
  if (!signIn.signInUrl) return '';
  return `<div class="card" style="border-color:var(--lime)" data-employee-signin-card>
    <h4>${temp ? 'Mini admin sign-in details — temporary password shown once' : 'Mini admin sign-in details'}</h4>
    <div class="kv"><span>Panel</span><span>${esc(signIn.panelName || '')}</span></div>
    <div class="kv"><span>Sign-in address</span><span style="word-break:break-all" data-no-i18n>${esc(signIn.signInUrl)}</span></div>
    ${signIn.alternateUrl ? `<div class="kv"><span>Alternate address</span><span style="word-break:break-all" data-no-i18n>${esc(signIn.alternateUrl)}</span></div>` : ''}
    <div class="kv"><span>Email</span><span data-no-i18n>${esc(email)}</span></div>
    ${temp ? `<div class="kv"><span>Temporary password</span><span data-no-i18n><b>${esc(temp)}</b></span></div>` : ''}
    ${(signIn.instructions || []).map((x) => `<p class="muted">${esc(x)}</p>`).join('')}
    <div class="row" style="margin-top:8px">
      <button type="button" class="btn small lime" data-copy-signin-details>Copy sign-in details</button>
      <button type="button" class="btn small" data-copy-signin-link>Copy sign-in link</button>
      ${temp ? '<button type="button" class="btn small" data-copy-temp-password>Copy temporary password</button>' : ''}
      <a class="btn small" href="${esc(signIn.signInUrl)}" target="_blank" rel="noopener noreferrer">Open sign-in page</a>
      ${canTest && userId ? `<button type="button" class="btn small lime" data-test-mini="${userId}" data-test-mini-email="${esc(email)}">Log in as mini admin (test)</button>` : ''}
    </div>
    ${canTest ? '<p class="muted">Test view is main-admin only and view-only — it does not change the employee password or status.</p>' : ''}
  </div>`;
}
function wireEmployeeSignInCard(root, r, onTest) {
  if (!root) return;
  const signIn = (r && r.signIn) || (r && r.employee && r.employee.signIn) || {};
  const copyDetails = root.querySelector('[data-copy-signin-details]');
  if (copyDetails) copyDetails.onclick = () => copyWithToast(signIn.copyText || signIn.signInUrl || '', 'Sign-in details copied', 'sign-in details');
  const copyLink = root.querySelector('[data-copy-signin-link]');
  if (copyLink) copyLink.onclick = () => copyWithToast(signIn.signInUrl || '', 'Sign-in link copied', 'sign-in link');
  const copyTemp = root.querySelector('[data-copy-temp-password]');
  if (copyTemp) copyTemp.onclick = () => copyWithToast((r && r.tempPassword) || '', 'Temporary password copied', 'temporary password');
  root.querySelectorAll('[data-test-mini]').forEach((b) => {
    b.onclick = () => onTest && onTest(Number(b.dataset.testMini), b.dataset.testMiniEmail);
  });
}
async function enterMiniTestView(send, email) {
  if (!confirm(`Log in as mini admin ${email || ''} to test their panel?\n\nView-only: Services, Users and Orders exactly as they see them. Changes, refresh, cancel, log-in-as, password reset and password change are disabled. Use Return in the banner to go back.`)) return;
  try {
    const r = await send();
    if (r.user) applyServerIdentity(r.user);
    const viewDest = contextDestination(r.viewTo, ME && ME.role === 'tenant_mini_admin' ? '#/panel-admin' : '#/admin');
    if (viewDest && location.pathname !== viewDest.path) {
      location.replace(viewDest.path + viewDest.hash);
      return;
    }
    await refreshConfig().catch(() => {});
    const destHash = (viewDest && viewDest.hash) || '#/admin';
    if (!(await confirmLoginAsIdentity(email || 'mini admin test view', destHash))) return;
    history.replaceState(null, '', destHash);
    route();
    toast(r.message || 'Mini admin test view — view-only');
  } catch (e) { toast(e.message, true); }
}

// ---------------- Mini admin (employee) ----------------
// Employee panel: Services (refresh/import all together, hide/remove),
// Users view-only, Orders view/detail/cancel/refresh-all. No supplier
// names or IDs anywhere here; the server allowlist enforces the same
// boundary for crafted requests.
function viewChangeTempPassword() {
  app.innerHTML = `<div class="auth-wrap">${logoPanel()}
    <div class="card"><h2>Change your temporary password</h2>
      <p class="muted">You signed in with a temporary password from the admin. Choose your own password to open ${ME.role === 'mini_admin' ? 'the mini admin panel' : 'your account'}.</p>
      <label for="tpCurrent">Temporary password</label>${pwField('tpCurrent', 'Temporary password', 'current-password')}
      <label for="tpNext">New password</label>${pwField('tpNext', 'At least 6 characters', 'new-password')}
      <label for="tpConfirm">Confirm new password</label>${pwField('tpConfirm', 'Repeat new password', 'new-password')}
      <button class="btn primary" id="tpGo" style="width:100%">Change password</button>
    </div></div>`;
  authScreenTop();
  document.getElementById('tpGo').onclick = async () => {
    try {
      await api('/api/profile/password', { method: 'POST', body: {
        current: document.getElementById('tpCurrent').value,
        next: document.getElementById('tpNext').value,
        confirm: document.getElementById('tpConfirm').value } });
      await refreshMe();
      toast('Password changed');
      location.hash = ME && ME.role === 'tenant_mini_admin' ? '#/panel-admin' : ME && (ME.role === 'admin' || ME.role === 'mini_admin') ? '#/admin' : '#/dashboard';
      route();
    } catch (e) { toast(e.message, true); }
  };
}
// Mini admin order cancel (incorrect/stuck orders): confirmation
// names the exact link; server does provider-cancel-first and refunds
// the undelivered portion. Disabled with the reason when the order
// cannot be cancelled (already finished / provider refuses cancels).

// Retrieve-by-payment-email + password-reset help (mini admins and
// reseller owner, scoped server-side to their own panel's regular
// customers). Exact email only. Temp password shown once; customer
// must change it at next sign-in.
const retrieveCardHtml = (prefix, scopeLabel) => `<div class="card" data-retrieve-card="${prefix}"><h3>Retrieve by payment email</h3>
  <p class="muted">Customer lost their account or orders? Enter the exact email they used while paying — you get their ${scopeLabel} account and orders from that email alone.</p>
  <div class="row"><input id="${prefix}Email" type="email" class="grow" placeholder="Email used while paying, e.g. customer@email.com"><button class="btn lime" id="${prefix}Go">Retrieve</button></div>
  <div id="${prefix}Out"></div></div>`;
async function resetPasswordHelp(email, send) {
  if (!confirm(`Reset password for ${email}?\n\nA temporary password is shown once for you to give the customer. Their current password and sessions stop working, and they must change it at next sign-in.`)) return;
  try {
    const r = await send();
    await copyWithToast(r.tempPassword, 'Temporary password copied — give it to the customer (shown once, they must change it at next sign-in)');
  } catch (e) { toast(e.message, true); }
}
function wireRetrieve(prefix, fetchLookup, { onLoginAs, onReset } = {}) {
  const go = document.getElementById(prefix + 'Go');
  const input = document.getElementById(prefix + 'Email');
  const out = document.getElementById(prefix + 'Out');
  if (!go || !input || !out) return;
  const run = async () => {
    try {
      const r = await fetchLookup(input.value.trim());
      const none = !r.accounts.length && !r.orders.length && !(r.deposits || []).length && !(r.payments || []).length;
      out.innerHTML = none
        ? `<p class="muted">Nothing found for ${esc(r.email)} on this panel — check the spelling, or ask the customer which email they paid with.</p>`
        : `${r.accounts.length ? `<h4>Linked account${r.accounts.length > 1 ? 's' : ''}</h4><div class="clean-list">${r.accounts.map((u) => `<div class="clean-row">${userHead(u)}<div class="clean-body hidden">
            <div class="kv"><span>Matched by</span><span>${esc(u.matchedBy || 'payment email')}</span></div>
            ${u.balance ? `<div class="kv"><span>Balance</span><span><b>${esc(u.balance)}</b></span></div>` : ''}
            ${u.orders != null ? `<div class="kv"><span>Orders</span><span>${u.orders}</span></div>` : ''}
            ${u.banned ? '<div class="kv"><span>Status</span><span><b class="status-Cancelled">Banned</b></span></div>' : ''}
            <div class="row" style="margin-top:8px">${u.canLoginAs ? `<button class="btn small" data-retrieve-as="${u.id}" data-retrieve-email="${esc(u.email)}" ${miniTestView() ? 'disabled title="Disabled in main-admin mini test view"' : ''}>Log in as</button>` : ''}${u.canResetPassword ? `<button class="btn small lime" data-retrieve-reset="${u.id}" data-retrieve-email="${esc(u.email)}" ${miniTestView() ? 'disabled title="Disabled in main-admin mini test view"' : ''}>Reset password</button>` : ''}</div>
          </div></div>`).join('')}</div>`
          : '<p class="muted">No account linked — guest payments only.</p>'}
        ${r.orders.length ? `<h4>Orders (${r.orders.length})</h4><table><tr><th>Code</th><th>Customer</th><th>Service</th><th>Status</th></tr>
          ${r.orders.map((o) => `<tr><td><span class="pill id">${esc(o.code)}</span><div class="row" style="margin-top:6px">${orderCopyButtonsHtml(o)}</div></td><td>${esc(o.userEmail || o.paymentEmail || 'Guest')}${o.paymentEmail && o.paymentEmail !== o.userEmail ? `<br><small class="muted">paid with ${esc(o.paymentEmail)}</small>` : ''}</td><td data-no-i18n>${esc(o.service)}<br><small style="word-break:break-all">${esc(o.link)}</small></td><td>${orderStatusHtml(o)}${o.paymentState && o.paymentState !== 'paid' ? `<br><small>${paymentStatusHtml(o)}</small>` : ''}</td></tr>`).join('')}</table>` : ''}
        ${(r.payments || []).length ? `<h4>Order payments (${r.payments.length})</h4>${r.payments.map((x) => `<div class="kv"><span>${esc(x.orderCode)} · ${esc(x.reference)}</span><span>${esc(x.amount)} · ${esc(x.status)} · ${esc(x.createdAt)}</span></div>`).join('')}` : ''}
        ${(r.deposits || []).length ? `<h4>Deposits (${r.deposits.length})</h4>${r.deposits.map((d) => `<div class="kv"><span>${esc(d.userEmail)} · ${esc(d.method)}${d.reference ? ` · ${esc(d.reference)}` : ''}</span><span>${esc(d.amount)} (${esc(d.amountKsh)}) · ${esc(d.status)} · ${esc(d.createdAt)}</span></div>`).join('')}` : ''}`;
      wireCleanRows(out);
      wireOrderCopyButtons(out, r.orders);
      out.querySelectorAll('[data-retrieve-as]').forEach((b) => b.onclick = () => onLoginAs && onLoginAs(Number(b.dataset.retrieveAs), b.dataset.retrieveEmail));
      out.querySelectorAll('[data-retrieve-reset]').forEach((b) => b.onclick = () => onReset && onReset(Number(b.dataset.retrieveReset), b.dataset.retrieveEmail));
    } catch (e) { out.innerHTML = `<p class="status-Cancelled">${esc(e.message)}</p>`; }
  };
  go.onclick = run;
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
}
const miniCancelHtml = (o) => miniTestView()
  ? '<button class="btn small danger" disabled title="Disabled in main-admin mini test view">Cancel order</button> <small class="muted">View-only test</small>'
  : o.canCancel
  ? `<button class="btn small danger" data-mcancel="${o.id}">Cancel order &amp; refund</button>`
  : `<button class="btn small danger" disabled title="${esc(o.cancelDisabledReason || 'This order cannot be cancelled')}">Cancel order</button>${o.cancelDisabledReason ? ` <small class="muted">${esc(o.cancelDisabledReason)}</small>` : ''}`;
function wireMiniCancel(root, orders, after) {
  root.querySelectorAll('[data-mcancel]').forEach((b) => b.onclick = async () => {
    const o = orders.find((x) => x.id === Number(b.dataset.mcancel));
    if (!o) return;
    if (!confirm(`Cancel order ${o.code} (${o.service}) for this link?\n\n${o.link}\n\nCancellation is requested first and the undelivered portion is refunded to the customer.`)) return;
    b.disabled = true;
    try {
      const r = await api('/api/admin/orders/cancel', { method: 'POST', body: { orderId: o.id } });
      toast(r.message || 'Order cancelled — undelivered portion refunded');
      after();
    } catch (e) { toast(e.message, true); b.disabled = false; }
  });
}
// Panel-admin services refresh (grafted search/pagination block):
// visible Refreshing… state, then a result toast after re-render;
// failures are shown, never silent. Disabled in mini test view.
function wirePanelRefresh(root) {
  (root || document).querySelectorAll('[data-pa-refresh-services]').forEach((b) => {
    if (b.dataset.boundRefresh) return;
    b.dataset.boundRefresh = '1';
    b.onclick = async () => {
      const label = b.textContent;
      b.disabled = true; b.textContent = 'Refreshing…';
      try {
        const r = await pa('/api/panel-admin/services/refresh', { method: 'POST' });
        await viewPanelAdmin('', 'services');
        toast(r && r.message ? r.message : 'Services refreshed');
      } catch (e) { toast(e.message, true); b.disabled = false; b.textContent = label; }
    };
  });
}
async function viewMiniAdmin(tab = 'services') {
  if (!['services', 'users', 'orders'].includes(tab)) tab = 'services';
  app.innerHTML = `<h2><img src="/logo.jpg" style="width:34px;vertical-align:-8px;border-radius:50%"> Mini Admin Panel</h2>
    <p class="muted">Signed in as ${esc(ME.email)} · Services, Users and Orders only. In Users you can retrieve a customer by the exact email they paid with, reset their password (temporary, shown once), and log in as them to place wallet orders.</p>
    <div id="adminDetail"></div><div id="adminBody"></div>
    <nav class="admin-tabs tabs status-tabs" role="group" aria-label="Admin sections">${[['services', 'Services'], ['users', 'Users'], ['orders', 'Orders']]
      .map(([t, l]) => `<button data-mtab="${t}" class="${t === tab ? 'on' : ''}">${l}</button>`).join('')}</nav>`;
  app.querySelectorAll('[data-mtab]').forEach((b) => b.onclick = () => viewMiniAdmin(b.dataset.mtab));
  const body = document.getElementById('adminBody');
  if (tab === 'services') {
    const status = await api('/api/admin/mini/services-status').catch(() => ({ connected: false, services: 0 }));
    body.innerHTML = `<div class="card"><h3>Services — refresh / import</h3>
      <p class="muted">${status.connected ? `${status.services} service${status.services === 1 ? '' : 's'} in the catalogue${status.lastSyncAt ? ` · last refreshed ${esc(status.lastSyncAt)} UTC` : ''}.` : 'No services connected yet — ask the admin to finish the setup.'} One button refreshes and imports everything together.</p>
      <div class="row"><button class="btn lime" id="mRefreshImportAll" ${status.connected && !miniTestView() ? '' : 'disabled'}${miniTestView() ? ' title="Disabled in main-admin mini test view"' : ''}>Refresh / Import all services</button></div></div>
    <div class="card"><h3>Services</h3>
      <div class="row"><input id="sSearch" class="grow" placeholder="Search service name or ID"><button class="btn" id="sGo">Search</button></div>
      <div id="sList"></div></div>`;
    document.getElementById('mRefreshImportAll').onclick = async (e) => {
      const btn = e.currentTarget; const label = btn.textContent;
      btn.disabled = true; btn.textContent = 'Refreshing…';
      try {
        const r = await api('/api/admin/providers/sync', { method: 'POST', body: {} });
        const sm = r.summary || {};
        toast(`Done: ${sm.imported || 0} new, ${sm.deactivated || 0} hidden, ${sm.priceRises || 0} price rises, ${sm.priceFalls || 0} falls${r.failed ? ` · ${r.failed} connection(s) could not refresh` : ''}`, !!r.failed && !r.refreshed);
        await viewMiniAdmin('services');
      } catch (err) { toast(err.message, true); btn.disabled = false; btn.textContent = label; }
    };
    const draw = async () => {
      const { services } = await api(`/api/admin/services?search=${encodeURIComponent(document.getElementById('sSearch').value)}`);
      document.getElementById('sList').innerHTML = services.length ? `<div class="clean-list">${services.map((s) => `<div class="clean-row">${cleanHead(s.id, s.name, s.active ? '' : '<span class="pill">hidden</span>', s.name)}<div class="clean-body hidden">
        <div class="kv"><span>Service</span><span>${esc(s.platform)} › ${esc(s.category)}<br><b>${esc(s.name)}</b></span></div>
        <div class="kv"><span>Min / max</span><span>${s.min} / ${s.max}</span></div>
        <div class="kv"><span>Status</span><span>${serviceStatusHtml(s)}${s.hiddenReason ? ` · <span class="status-Cancelled">${esc(s.hiddenReason)}</span>` : ''}</span></div>
        <div class="row" style="margin-top:8px">
          <button class="btn small" data-mtoggle="${s.id}" ${miniTestView() ? 'disabled title="Disabled in main-admin mini test view"' : ''}>${s.active ? 'Hide' : 'Show'}</button>
          <button class="btn small danger" data-mremove="${s.id}" ${miniTestView() ? 'disabled title="Disabled in main-admin mini test view"' : ''}>Remove</button></div>
      </div></div>`).join('')}</div>` : '<p class="muted">No services yet — use Refresh / Import all services above.</p>';
      wireCleanRows(body);
      body.querySelectorAll('[data-mtoggle]').forEach((b) => b.onclick = async () => {
        const s = services.find((x) => x.id === Number(b.dataset.mtoggle));
        try { await api('/api/admin/services/update', { method: 'POST', body: { id: s.id, active: !s.active } }); draw(); }
        catch (e) { toast(e.message, true); } });
      body.querySelectorAll('[data-mremove]').forEach((b) => b.onclick = async () => {
        if (!confirm('Remove this service? It stays removed even after re-import.')) return;
        try { await api('/api/admin/services/remove', { method: 'POST', body: { id: Number(b.dataset.mremove) } }); draw(); }
        catch (e) { toast(e.message, true); } });
    };
    document.getElementById('sGo').onclick = draw;
    await draw();
  }
  if (tab === 'users') {
    body.innerHTML = `${retrieveCardHtml('mRetrieve', 'main PoloViral')}<div class="card"><h3>Users (view-only)</h3>
      <div class="row"><input id="uSearch" class="grow" placeholder="Search by email, name or ID"><button class="btn" id="uGo">Search</button></div>
      <div id="uPresenceTabs"></div>
      <div id="uList"></div></div>`;
    let presenceFilter = 'all';
    const draw = async () => {
      const { users, counts } = await api(`/api/admin/users?search=${encodeURIComponent(document.getElementById('uSearch').value)}&presence=${presenceFilter}`);
      document.getElementById('uPresenceTabs').innerHTML = presenceTabsHtml(presenceFilter, counts);
      body.querySelectorAll('[data-presence-filter]').forEach((b) => b.onclick = () => { presenceFilter = b.dataset.presenceFilter; draw(); });
      document.getElementById('uList').innerHTML = users.length ? `<div class="clean-list">${users.map((u) => `<div class="clean-row">${userHead(u)}<div class="clean-body hidden">
          ${u.name ? `<div class="kv"><span>Name</span><span>${esc(u.name)}</span></div>` : ''}
          <div class="kv"><span>Presence</span><span>${presenceHtml(u)}</span></div>
          <div class="kv"><span>Role</span><span>${esc(u.role === 'mini_admin' ? 'mini admin' : u.isPanelOwner ? 'reseller (panel owner)' : u.role)}</span></div>
          <div class="kv"><span>Balance</span><span>${u.balance ? `<b>${esc(u.balance)}</b>` : '<span class="muted">—</span>'}</span></div>
          <div class="kv"><span>Orders</span><span>${u.orders}</span></div>
          <div class="kv"><span>Status</span><span>${u.banned ? '<b class="status-Cancelled">Banned</b>' : u.staffDisabled ? '<b class="status-Cancelled">Disabled</b>' : 'Active'}</span></div>
          <div class="kv"><span>Joined</span><span>${esc(u.createdAt || '')}</span></div>
          <div class="row" style="margin-top:8px">${u.canLoginAs ? `<button class="btn small" data-mas="${u.id}" data-mas-email="${esc(u.email)}" ${miniTestView() ? 'disabled title="Disabled in main-admin mini test view"' : ''}>Log in as</button>` : u.isPanelOwner ? '<span class="pill">Reseller — main admin only</span>' : ''}</div>
        </div></div>`).join('')}</div>` : '<p class="muted">No users match.</p>';
      wireCleanRows(body);
      body.querySelectorAll('[data-mas]').forEach((b) => b.onclick = () => loginAsCustomer(Number(b.dataset.mas), b.dataset.masEmail));
    };
    document.getElementById('uGo').onclick = draw;
    wireRetrieve('mRetrieve',
      (email) => api(`/api/admin/lookup?email=${encodeURIComponent(email)}`),
      { onLoginAs: (id, email) => loginAsCustomer(id, email),
        onReset: (id, email) => resetPasswordHelp(email, () => api('/api/admin/users/reset-password-help', { method: 'POST', body: { userId: id } })) });
    await draw();
    watchPresence(body, () => api(`/api/admin/users?search=${encodeURIComponent(document.getElementById('uSearch').value)}&presence=${presenceFilter}`), 'uList');
  }
  if (tab === 'orders') {
    body.innerHTML = `<div class="card"><h3>Orders</h3>
      <div class="row"><input id="oSearch" class="grow" placeholder="Search order code / ID / link"><button class="btn" id="oGo">Search</button>
      <button class="btn lime" id="oRefreshAll" ${miniTestView() ? 'disabled title="Disabled in main-admin mini test view"' : ''}>Refresh all orders</button></div>
      <div id="oList"></div></div>`;
    let filter = 'All'; let page = 1;
    const draw = async () => {
      const p = new URLSearchParams({ page, pageSize: 50 });
      if (filter !== 'All') p.set('status', filter);
      const search = document.getElementById('oSearch').value.trim(); if (search) p.set('search', search);
      let data;
      try { data = await api(`/api/admin/orders?${p}`); }
      catch (e) { document.getElementById('oList').innerHTML = `<p class="status-Cancelled">${esc(e.message)}</p>`; return; }
      const { orders, counts, total, totalPages } = data; page = data.page;
      document.getElementById('oList').innerHTML = `${statusTabsHtml(STATUSES, filter, counts)}
        ${orders.length ? `<div class="clean-list">${orders.map((o) => `<div class="clean-row">${orderHead(o)}<div class="clean-body hidden">
          <div class="kv"><span>Customer</span><span>${esc(o.userEmail || o.paymentEmail || 'Guest')}</span></div>
          <div class="kv"><span>Order code</span><span><button class="linklike" data-morder="${o.id}"><span class="pill id">${esc(o.code)}</span></button></span></div>
          <div class="row" style="margin:6px 0">${orderCopyButtonsHtml(o)}</div>
          <div class="kv"><span>Link</span><small style="word-break:break-all" data-no-i18n>${esc(o.link)}</small></div>
          <div class="kv"><span>Quantity</span><span>${o.quantity}${countsLine(o, true)}</span></div>
          <div class="kv"><span>Status</span><span>${orderStatusHtml(o)}${o.paymentState && o.paymentState !== 'paid' ? `<br><small>${paymentStatusHtml(o)}</small>` : ''}</span></div>
          <div class="kv"><span>Placed</span><span>${esc(o.createdAt)}</span></div>
          ${o.cancelledBy ? `<div class="kv"><span>Cancelled by</span><span>${esc(o.cancelledBy)}</span></div>` : ''}
          <div class="row" style="margin-top:8px">${miniCancelHtml(o)}</div>
        </div></div>`).join('')}</div>` : '<p class="muted">No orders match.</p>'}
        <div class="row"><button class="btn small" id="oPrev" ${page <= 1 ? 'disabled' : ''}>← Prev</button>
          <span class="muted">Page ${page} of ${totalPages} — ${total} order${total === 1 ? '' : 's'}</span>
          <button class="btn small" id="oNext" ${page >= totalPages ? 'disabled' : ''}>Next →</button></div>`;
      body.querySelectorAll('[data-f]').forEach((b) => b.onclick = () => { filter = b.dataset.f; page = 1; draw(); });
      wireStatusTabs(body); wireCleanRows(body); wireOrderCopyButtons(body, orders);
      body.querySelectorAll('[data-morder]').forEach((b) => b.onclick = () => showMiniOrderDetail(Number(b.dataset.morder)));
      wireMiniCancel(body, orders, draw);
      const prev = document.getElementById('oPrev'); if (prev) prev.onclick = () => { if (page > 1) { page--; draw(); } };
      const next = document.getElementById('oNext'); if (next) next.onclick = () => { page++; draw(); };
    };
    const miniOrderSearch = () => { if (isExactOrderQuery(document.getElementById('oSearch').value)) filter = 'All'; page = 1; draw(); };
    document.getElementById('oGo').onclick = miniOrderSearch;
    document.getElementById('oRefreshAll').onclick = async (e) => {
      const btn = e.currentTarget; const label = btn.textContent;
      btn.disabled = true; btn.textContent = 'Refreshing…';
      try {
        const r = await api('/api/admin/orders/sync', { method: 'POST', body: {} });
        await draw();
        toast(`Refreshed ${r.synced || 0} open order(s)${r.recovered ? ` · ${r.recovered} recovered` : ''}`);
      } catch (err) { toast(err.message, true); }
      btn.disabled = false; btn.textContent = label;
    };
    document.getElementById('oSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') miniOrderSearch(); });
    await draw();
  }
  enhanceAdminSections(body);
}
async function showMiniOrderDetail(id) {
  const box = detailShell('Order detail', '<p class="muted">Loading…</p>');
  if (!box) return;
  let r;
  try { r = await api(`/api/admin/orders/detail?id=${encodeURIComponent(id)}`); }
  catch (e) { detailShell('Order detail', `<p class="status-Cancelled">${esc(e.message)}</p>`); return; }
  const o = r.order;
  const isUrl = /^https?:\/\//i.test(o.link || '');
  detailShell(`Order ${esc(o.code)} — ${orderStatusHtml(o)}`, `
    <label>Link destination</label>
    <div class="dest-link"><div class="url" data-no-i18n>${esc(o.link)}</div>
      <div class="row" style="margin-top:8px"><button class="btn small" id="modCopyCode">Copy order ID</button><button class="btn small" id="modCopy">Copy link</button>
      ${isUrl ? `<a class="btn small lime" href="${esc(o.link)}" target="_blank" rel="noopener noreferrer">Open link ↗</a>` : ''}</div></div>
    <div class="kv"><span>Placed by</span><span>${r.account ? `#${r.account.id} ${esc(r.account.email)}${r.account.balance ? ` · balance <b>${esc(r.account.balance)}</b>` : ''}` : `Guest${o.paymentEmail ? ` — ${esc(o.paymentEmail)}` : ''}`}</span></div>
    <div class="kv"><span>Service</span><span data-no-i18n>${esc(o.service)}</span></div>
    <div class="kv"><span>Quantity</span><span>${o.quantity}${o.remains != null ? ` · remains ${o.remains}` : ''}</span></div>
    ${countsKv(o, true)}
    <div class="kv"><span>Payment</span><span>${o.paymentState && o.paymentState !== 'paid' ? paymentStatusHtml(o) : esc(o.paymentLabel || o.paymentState || 'Paid')}</span></div>
    <div class="kv"><span>Placed / updated</span><span>${esc(o.createdAt)}${o.updatedAt ? ` · ${esc(o.updatedAt)}` : ''}</span></div>
    ${o.cancelledBy ? `<div class="kv"><span>Cancelled by</span><span>${esc(o.cancelledBy)}${o.cancelReason ? ` — ${esc(o.cancelReason)}` : ''}</span></div>` : ''}
    <div class="row" style="margin-top:10px">${miniCancelHtml(o)}</div>`);
  document.getElementById('modCopyCode').onclick = () => copyWithToast(o.code, 'Order ID copied', 'order ID');
  document.getElementById('modCopy').onclick = () => copyWithToast(o.link, 'Link copied', 'order link');
  wireMiniCancel(document, [o], () => showMiniOrderDetail(o.id));
}

// ---------------- Admin ----------------
// ---- Admin section collapse toggles ------------------------------------
// Every Admin card/section gets its own Hide/Show button (Google
// sign-in its own, countries/payment gateways its own, processors
// their own, …); the whole Profit report card has one button, and
// inside it the monthly summary and the Orders by day or month
// search each have their own too. The API-keys area nests the same
// way: one button for the whole section, with Provider API, Global
// payment aggregators API and Country payment gateways API each
// toggling independently inside it (closing the whole hides all).
// Owner rule 2026-12-11: every section is ALWAYS hidden when the
// page opens — Admin and customer side — and only opens when Show
// is tapped to work on it. The map lives in memory only: open
// choices are deliberately NOT remembered between visits, so the
// Admin page always starts short and scannable on a phone.
const adminCollapsedState = {};
function adminCollapsedMap() { return adminCollapsedState; }
function enhanceAdminSections(root) {
  if (!root) return;
  root.querySelectorAll('.card').forEach((card) => {
    if (card.dataset.adminEnhanced) return;
    const head = [...card.children].find((el) => el.tagName === 'H3');
    if (!head) return;
    const title = head.textContent.trim();
    // data-admin-id keeps a section's remembered choice stable when
    // its heading wording changes.
    const id = card.dataset.adminId
      || title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (!id) return;
    card.dataset.adminEnhanced = '1';
    card.id = card.id || `admin-sec-${id}`;
    const body = document.createElement('div');
    body.className = 'pv-admin-body';
    [...card.childNodes].forEach((node) => { if (node !== head) body.appendChild(node); });
    card.appendChild(body);
    head.classList.add('pv-admin-head');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pv-admin-toggle';
    btn.dataset.adminToggle = id;
    btn.setAttribute('aria-controls', card.id);
    const paint = () => {
      const isCollapsed = adminCollapsedMap()[id] !== false;
      card.dataset.adminCollapsed = isCollapsed ? 'true' : 'false';
      btn.setAttribute('aria-expanded', String(!isCollapsed));
      btn.setAttribute('aria-label', `${isCollapsed ? 'Show' : 'Hide'} ${title}`);
      btn.innerHTML = `${isCollapsed ? 'Show' : 'Hide'} <span class="pv-admin-chev" aria-hidden="true">▾</span>`;
    };
    btn.onclick = () => {
      const map = adminCollapsedMap();
      map[id] = map[id] === false;
      paint();
    };
    head.appendChild(btn);
    paint();
  });
}

// Profit report subsections (monthly summary / Orders by day or
// month search): each gets its own Hide/Show button in its heading,
// in the same in-memory admin map (always hidden until Show). The
// profit body is
// re-rendered on every period change, so this runs after each render.
function enhanceProfitSubsections(root) {
  if (!root) return;
  root.querySelectorAll('[data-profit-sub]').forEach((sec) => {
    const head = sec.querySelector('h4');
    if (!head || head.querySelector('.pv-admin-toggle')) return;
    const id = sec.dataset.profitSub;
    const title = head.textContent.trim();
    head.classList.add('pv-admin-head');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pv-admin-toggle';
    btn.dataset.adminToggle = id;
    const paint = () => {
      const isCollapsed = adminCollapsedMap()[id] !== false;
      sec.dataset.adminCollapsed = isCollapsed ? 'true' : 'false';
      btn.setAttribute('aria-expanded', String(!isCollapsed));
      btn.setAttribute('aria-label', `${isCollapsed ? 'Show' : 'Hide'} ${title}`);
      btn.innerHTML = `${isCollapsed ? 'Show' : 'Hide'} <span class="pv-admin-chev" aria-hidden="true">▾</span>`;
    };
    btn.onclick = () => {
      const map = adminCollapsedMap();
      map[id] = map[id] === false;
      paint();
    };
    head.appendChild(btn);
    paint();
  });
}

async function viewAdmin(tab = 'users') {
  if (!['users', 'orders', 'services', 'support', 'menu'].includes(tab)) tab = 'users';
  if (!ME) { location.hash = '#/login'; return; }
  if (ME.role === 'mini_admin') return viewMiniAdmin(tab === 'users' || tab === 'orders' ? tab : 'services');
  if (ME.role !== 'admin') { app.innerHTML = '<div class="card">Admin access required.</div>'; return; }
  const ov = await api('/api/admin/overview').catch(() => null);
  app.innerHTML = `<h2><img src="/logo.jpg" style="width:34px;vertical-align:-8px;border-radius:50%"> Admin Panel</h2>
    ${ov ? `<div class="row">
      <span class="pill">Users: ${ov.users}</span><span class="pill">Online now: ${ov.onlineUsers || 0}</span><span class="pill">Services: ${ov.services}</span>
      <span class="pill">Pending orders: ${ov.orders['Pending'] || 0}</span><span class="pill">In progress: ${ov.orders['In Progress'] || 0}</span>
      <span class="pill">Open tickets: ${ov.openTickets}</span><span class="pill">Pending deposits: ${ov.pendingDeposits}</span></div>` : ''}
    <div id="adminDetail"></div>
    <div id="adminBody"></div>
    <nav class="admin-tabs">
      ${[['users', 'Users'], ['orders', 'Orders'], ['services', 'Services'], ['support', 'Support'], ['menu', 'Menu']].map(([t, l]) =>
        `<button data-atab="${t}" class="${t === tab ? 'on' : ''}">${l}${t === 'support' && ov && ov.openTickets ? ` (${ov.openTickets})` : ''}</button>`).join('')}
    </nav>`;
  app.querySelectorAll('[data-atab]').forEach((b) => b.onclick = () => viewAdmin(b.dataset.atab));
  wireStatusTabs(app, '.admin-tabs');
  const body = document.getElementById('adminBody');
  if (tab === 'users') {
    body.innerHTML = `<div class="card"><h3>Mini admin (employee) logins</h3>
      <p class="muted">Give an employee a mini admin login: they can only see/refresh/remove/import <b>Services</b>, view <b>Users</b> (including customer wallet balances), view <b>Orders</b>, cancel incorrect/stuck orders (provider-cancel-first, undelivered refund, audit-logged), and <b>log in as a customer to place a wallet order for them</b> (only New order + Orders are visible there; only if their balance covers it — no checkout or adding funds). No provider keys or provider/panel balances, profit, prices, settings, payments, add/remove funds, tickets or API — enforced on the server.</p>
      <div class="row"><input id="empName" class="grow" placeholder="Employee name">
        <input id="empEmail" type="email" class="grow" placeholder="Employee email">
        <button class="btn lime" id="empCreate">Create mini admin</button></div>
      <div id="empTemp"></div><div id="empList"></div></div>
    ${retrieveCardHtml('aRetrieve', 'main PoloViral')}
    <div class="card"><h3>Users</h3>
      <div class="row"><input id="uSearch" class="grow" placeholder="Search by account email, payment email or ID"><button class="btn" id="uGo">Search</button></div>
      <div id="uPresenceTabs"></div>
      <p class="muted">Balances and totals spent are shown in Kenyan Shillings (KSh). Type an amount in KSh, then tap ADD FUNDS or REMOVE FUNDS (you confirm the exact amount first) — it is converted to the wallet's USD base at the live rate, so the amount you type is exactly what lands or leaves.</p><div id="uApiDetail"></div><div id="uList"></div></div>`;
    let presenceFilter = 'all';
    const draw = async () => {
      const { users, counts } = await api(`/api/admin/users?search=${encodeURIComponent(document.getElementById('uSearch').value)}&presence=${presenceFilter}`);
      document.getElementById('uPresenceTabs').innerHTML = presenceTabsHtml(presenceFilter, counts);
      body.querySelectorAll('[data-presence-filter]').forEach((b) => b.onclick = () => { presenceFilter = b.dataset.presenceFilter; draw(); });
      document.getElementById('uList').innerHTML = users.length ? `<div class="clean-list">${users.map((u) => `<div class="clean-row">${userHead(u)}<div class="clean-body hidden">
          <div class="kv"><span>Account</span><span><button class="linklike" data-acct="${u.id}" title="View account activity">${esc(u.email)}</button><br><small class="muted">${esc(u.isPanelOwner ? 'reseller (panel owner)' : u.role)}</small></span></div>
          <div class="kv"><span>Presence</span><span>${presenceHtml(u)}</span></div>
          <div class="kv"><span>Balance (KSh)</span><b>${esc(u.balance)}</b></div>
          <div class="kv"><span>Spent (KSh)</span><span>${esc(u.spent)}</span></div>
          <div class="kv"><span>Status</span><span>${u.banned ? '<b class="status-Cancelled">Banned</b>' : u.staffDisabled ? '<b class="status-Cancelled">Disabled</b>' : 'Active'}</span></div>
          <div class="row" style="margin-top:8px">
            ${u.role === 'customer' ? `<input type="number" id="amt${u.id}" min="0" step="any" placeholder="Amount KSh" title="Amount in KSh — then tap ADD FUNDS or REMOVE FUNDS" style="width:110px;margin:0">
            <button class="btn small lime" data-addfunds="${u.id}" data-email="${esc(u.email)}">ADD FUNDS</button>
            <button class="btn small danger" data-removefunds="${u.id}" data-email="${esc(u.email)}">REMOVE FUNDS</button>` : ''}
            <button class="btn small" data-ban="${u.id}" data-b="${u.banned ? 0 : 1}">${u.banned ? 'Unban' : 'Ban'}</button>
            ${u.role === 'customer' ? `<button class="btn small" data-as="${u.id}" data-as-email="${esc(u.email)}">Log in as</button>
            <button class="btn small" data-uapi="${u.id}">API</button>
            <button class="btn small lime" data-promote="${u.id}">Make mini admin</button>` : ''}
            ${u.role === 'mini_admin' ? '<span class="pill">mini admin — manage above</span>' : ''}
            <button class="btn small" data-rp="${u.id}">Reset PW</button></div>
        </div></div>`).join('')}</div>` : '<p class="muted">No users match.</p>';
      wireCleanRows(body);
      bindAdminDetailLinks(body);
      body.querySelectorAll('[data-addfunds],[data-removefunds]').forEach((b) => b.onclick = async () => {
        const id = Number(b.dataset.addfunds || b.dataset.removefunds);
        const done = await runFundsAction({ direction: b.dataset.addfunds ? 'add' : 'remove', inputId: 'amt' + id,
          targetLabel: `${b.dataset.email} (#${id})`,
          buttons: [...body.querySelectorAll(`[data-addfunds="${id}"],[data-removefunds="${id}"]`)],
          send: async (amountKsh) => (await api('/api/admin/users/adjust', { method: 'POST', body: { userId: id, amountKsh } })).balance });
        if (done) draw();
      });
      body.querySelectorAll('[data-ban]').forEach((b) => b.onclick = async () => {
        try { await api('/api/admin/users/ban', { method: 'POST', body: { userId: Number(b.dataset.ban), banned: b.dataset.b === '1' } }); draw(); } catch (e) { toast(e.message, true); } });
      body.querySelectorAll('[data-as]').forEach((b) => b.onclick = async () => {
        loginAsCustomer(Number(b.dataset.as), b.dataset.asEmail); });
      body.querySelectorAll('[data-promote]').forEach((b) => b.onclick = async () => {
        if (!confirm('Make this account a mini admin? Their password is replaced with a temporary one (shown once), their sessions and reseller API key are removed, and they must change the password at first sign-in.')) return;
        try {
          const r = await api('/api/admin/employees/promote', { method: 'POST', body: { userId: Number(b.dataset.promote) } });
          showTemp(r);
          drawEmployees(); draw();
        } catch (e) { toast(e.message, true); } });
      body.querySelectorAll('[data-rp]').forEach((b) => b.onclick = async () => {
        const pw = prompt('New password for this user (min 6 characters):'); if (!pw) return;
        try { await api('/api/admin/users/reset-password', { method: 'POST', body: { userId: Number(b.dataset.rp), password: pw } }); toast('Password reset'); } catch (e) { toast(e.message, true); } });
      body.querySelectorAll('[data-uapi]').forEach((b) => b.onclick = async () => {
        const box = document.getElementById('uApiDetail');
        try {
          const s = await api(`/api/admin/users/api-status?userId=${b.dataset.uapi}`);
          box.innerHTML = `<div class="card" style="border-color:var(--teal)"><h4>Reseller API — ${esc(s.email)}</h4>
            ${s.hasKey ? `<div class="kv"><span>API key</span><span>${esc(s.masked)}</span></div>
            <div class="kv"><span>API access</span><span>${s.enabled ? '<b style="color:var(--lime)">Enabled</b>' : '<b class="status-Cancelled">Disabled</b>'}</span></div>
            <div class="kv"><span>IP whitelist</span><span>${esc(s.ipWhitelist || 'Any IP')}</span></div>
            <div class="kv"><span>Last regenerated</span><span>${esc(s.regeneratedAt || '—')}</span></div>
            <div class="kv"><span>Last used</span><span>${esc(s.lastUsedAt || 'Never')}</span></div>
            <div class="kv"><span>Orders placed via API</span><span>${s.apiOrders}</span></div>
            <button class="btn small ${s.enabled ? 'danger' : 'lime'}" id="uApiToggle">${s.enabled ? 'Disable API access' : 'Re-enable API access'}</button>
            <p class="muted">Disabling API access blocks this user's reseller API key only — their account, wallet and web orders are unaffected (that is what Ban is for).</p>`
            : '<p class="muted">This user has not generated an API key yet.</p>'}</div>`;
          const t = document.getElementById('uApiToggle');
          if (t) t.onclick = async () => {
            try { await api('/api/admin/users/api-access', { method: 'POST', body: { userId: s.userId, enabled: !s.enabled } }); toast(s.enabled ? 'API access disabled' : 'API access re-enabled'); b.click(); }
            catch (e) { toast(e.message, true); } };
        } catch (e) { toast(e.message, true); } });
    };
    document.getElementById('uGo').onclick = draw;
    wireRetrieve('aRetrieve',
      (email) => api(`/api/admin/lookup?email=${encodeURIComponent(email)}`),
      { onLoginAs: (id, email) => loginAsCustomer(id, email),
        onReset: (id, email) => resetPasswordHelp(email, () => api('/api/admin/users/reset-password-help', { method: 'POST', body: { userId: id } })) });
    const testMainMini = (userId, email) => enterMiniTestView(
      () => api('/api/admin/employees/test-login-as', { method: 'POST', body: { userId } }), email);
    const showTemp = (r) => {
      const box = document.getElementById('empTemp');
      box.innerHTML = employeeSignInCardHtml(r, {
        canTest: !!(r.employee && r.employee.canTest),
        userId: (r.employee && r.employee.id) || r.employeeId,
      }) || `<div class="card" style="border-color:var(--lime)"><h4>Temporary password — shown once</h4><div class="dest-link"><div class="url" data-no-i18n>${esc(r.tempPassword || '')}</div></div></div>`;
      wireEmployeeSignInCard(box, r, testMainMini);
      box.scrollIntoView({ behavior: 'smooth', block: 'center' });
    };
    const drawEmployees = async () => {
      const { employees } = await api('/api/admin/employees').catch(() => ({ employees: [] }));
      document.getElementById('empList').innerHTML = employees.length
        ? `<div class="clean-list">${employees.map((u) => `<div class="clean-row">${userHead(u)}<div class="clean-body hidden">
            ${u.name ? `<div class="kv"><span>Name</span><span>${esc(u.name)}</span></div>` : ''}
            <div class="kv"><span>Presence</span><span>${presenceHtml(u)}</span></div>
            <div class="kv"><span>Status</span><span>${employeeStatusLabel(u)}</span></div>
            ${u.signIn ? `<div class="kv"><span>Sign-in address</span><small class="muted" style="word-break:break-all" data-no-i18n>${esc(u.signIn.signInUrl)}</small></div>` : ''}
            <div class="row" style="margin-top:8px">
              ${u.canTest ? `<button class="btn small lime" data-emp-test="${u.id}" data-emp-email="${esc(u.email)}">Log in as mini admin (test)</button>` : ''}
              ${u.signIn ? `<button class="btn small" data-emp-copy="${u.id}">Copy sign-in details</button>
              <a class="btn small" href="${esc(u.signIn.signInUrl)}" target="_blank" rel="noopener noreferrer">Open sign-in page</a>` : ''}
              <button class="btn small" data-emp-temp="${u.id}">New temp password</button>
              <button class="btn small" data-emp-disable="${u.id}" data-d="${u.staffDisabled ? 0 : 1}">${u.staffDisabled ? 'Enable' : 'Disable'}</button>
              <button class="btn small danger" data-emp-revoke="${u.id}">Revoke mini admin</button>
            </div>
          </div></div>`).join('')}</div>`
        : '<p class="muted">No mini admin logins yet.</p>';
      wireCleanRows(document.getElementById('empList'));
      body.querySelectorAll('[data-emp-test]').forEach((b) => b.onclick = () => testMainMini(Number(b.dataset.empTest), b.dataset.empEmail));
      body.querySelectorAll('[data-emp-copy]').forEach((b) => b.onclick = () => {
        const u = employees.find((x) => x.id === Number(b.dataset.empCopy));
        if (u && u.signIn) copyWithToast(u.signIn.copyText || u.signIn.signInUrl, 'Sign-in details copied', 'sign-in details');
      });
      body.querySelectorAll('[data-emp-temp]').forEach((b) => b.onclick = async () => {
        if (!confirm('Issue a new temporary password? Their current sessions end and they must change it at next sign-in.')) return;
        try { showTemp(await api('/api/admin/employees/promote', { method: 'POST', body: { userId: Number(b.dataset.empTemp) } })); drawEmployees(); }
        catch (e) { toast(e.message, true); } });
      body.querySelectorAll('[data-emp-disable]').forEach((b) => b.onclick = async () => {
        try { await api('/api/admin/employees/disable', { method: 'POST', body: { userId: Number(b.dataset.empDisable), disabled: b.dataset.d === '1' } });
          toast(b.dataset.d === '1' ? 'Mini admin disabled — sessions ended' : 'Mini admin enabled'); drawEmployees(); draw(); }
        catch (e) { toast(e.message, true); } });
      body.querySelectorAll('[data-emp-revoke]').forEach((b) => b.onclick = async () => {
        if (!confirm('Revoke mini admin access? This account becomes a plain customer again and its sessions end.')) return;
        try { await api('/api/admin/employees/revoke', { method: 'POST', body: { userId: Number(b.dataset.empRevoke) } });
          toast('Mini admin revoked'); drawEmployees(); draw(); }
        catch (e) { toast(e.message, true); } });
    };
    document.getElementById('empCreate').onclick = async () => {
      try {
        const r = await api('/api/admin/employees', { method: 'POST', body: {
          name: document.getElementById('empName').value,
          email: document.getElementById('empEmail').value } });
        showTemp(r); drawEmployees(); draw();
      } catch (e) { toast(e.message, true); } };
    await drawEmployees();
    await draw();
    watchPresence(body, () => api(`/api/admin/users?search=${encodeURIComponent(document.getElementById('uSearch').value)}&presence=${presenceFilter}`), 'uList');
  }
  if (tab === 'orders') {
    // Server-side pagination + combinable filters (status, search, date,
    // customer, provider) so the list scales past 1,000 orders. Any
    // filter change resets to page 1. Dates are Africa/Nairobi days,
    // matching the profit report.
    const nboToday = () => {
      const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
      const g = (t) => parts.find((x) => x.type === t).value;
      return `${g('year')}-${g('month')}-${g('day')}`;
    };
    const shiftDay = (ymd, n) => { const d = new Date(`${ymd}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
    const presetRange = (name) => {
      const t = nboToday();
      switch (name) {
        case 'today': return [t, t];
        case 'yesterday': return [shiftDay(t, -1), shiftDay(t, -1)];
        case 'last7': return [shiftDay(t, -6), t];
        case 'last30': return [shiftDay(t, -29), t];
        case 'month': return [`${t.slice(0, 8)}01`, t];
        default: return ['', ''];
      }
    };
    const provs = await api('/api/admin/providers').catch(() => ({ providers: [] }));
    body.innerHTML = `<div class="card"><h3>Orders</h3>
      <div class="row"><input id="oSearch" class="grow" placeholder="Search order code / ID / provider ID / link"><button class="btn" id="oGo">Search</button>
      <button class="btn lime" id="oSync">Refresh all orders</button><button class="btn" id="oExport">Export CSV</button></div>
      <div class="row">
        <select id="oPreset" title="Date range (Kenya time)">
          <option value="all">All time</option><option value="today">Today</option><option value="yesterday">Yesterday</option>
          <option value="last7">Last 7 days</option><option value="last30">Last 30 days</option><option value="month">This month</option>
        </select>
        <input type="date" id="oFrom" title="From date (Kenya time)"><input type="date" id="oTo" title="To date (Kenya time)">
        <input id="oCustomer" class="grow" placeholder="Customer / payment email / name / user ID">
        <select id="oCustType" title="Customer group">
          <option value="all">All customers</option><option value="guest">Guests only</option><option value="registered">Registered only</option>
        </select>
        <select id="oProvider" title="Provider"><option value="">All providers</option>
          ${provs.providers.map((pr) => `<option value="${pr.id}">${esc(pr.name)}</option>`).join('')}</select>
      </div>
      <div id="oList"></div></div>`;
    let filter = 'All'; let page = 1; let pageSize = 50;
    const filterParams = () => {
      const p = new URLSearchParams();
      if (filter !== 'All') p.set('status', filter);
      const search = document.getElementById('oSearch').value.trim(); if (search) p.set('search', search);
      const from = document.getElementById('oFrom').value; if (from) p.set('from', from);
      const to = document.getElementById('oTo').value; if (to) p.set('to', to);
      const cust = document.getElementById('oCustomer').value.trim(); if (cust) p.set('customer', cust);
      const ct = document.getElementById('oCustType').value; if (ct !== 'all') p.set('customerType', ct);
      const prov = document.getElementById('oProvider').value; if (prov) p.set('providerId', prov);
      return p;
    };
    const draw = async () => {
      const p = filterParams(); p.set('page', page); p.set('pageSize', pageSize);
      let data;
      try { data = await api(`/api/admin/orders?${p}`); }
      catch (e) { document.getElementById('oList').innerHTML = `<p class="status-Cancelled">${esc(e.message)}</p>`; return; }
      const { orders, counts, total, totalPages } = data;
      page = data.page;
      const all = ['All', ...STATUSES.slice(1)];
      document.getElementById('oList').innerHTML = `${statusTabsHtml(all, filter, counts)}
        ${orders.length ? `<div class="clean-list">${orders.map((o) => `<div class="clean-row">${orderHead(o)}<div class="clean-body hidden">
          <div class="kv"><span>Customer</span><span>${acctBtn(o)}${o.paymentEmail && o.paymentEmail !== o.userEmail ? `<br><small class="muted">paid with ${esc(o.paymentEmail)}</small>` : ''}</span></div>
          ${panelOrderHtml(o)}
          <div class="kv"><span>Order code</span><span>${orderBtn(o)}</span></div>
          <div class="row" style="margin:6px 0">${orderCopyButtonsHtml(o)}</div>
          <div class="kv"><span>Link</span><small style="word-break:break-all" data-no-i18n>${esc(o.link)}</small></div>
          <div class="kv"><span>Quantity</span><span>${o.quantity}${countsLine(o, true)}</span></div>
          <div class="kv"><span>Charge</span><b>${esc(o.charge)}</b></div>
          <div class="kv"><span>Status</span><span>${orderStatusHtml(o)}${o.source === 'api' ? ' <span class="pill">API</span>' : ''}${o.paymentState && o.paymentState !== 'paid' ? `<br><small>${paymentStatusHtml(o)}</small>` : ''}${o.cancelledBy ? `<br><small class="muted">by ${esc(o.cancelledBy)}</small>` : ''}</span></div>
          <div class="kv"><span>Provider</span><span>${o.provider ? esc(o.provider) : '<span class="muted">—</span>'}${o.providerOrderId ? ` · <b>${esc(o.providerOrderId)}</b>` : ' · <span class="muted">no provider order ID yet</span>'}</span></div>
          <div class="row" style="margin-top:8px">${o.paymentState && o.paymentState !== 'paid' ? `<button class="btn small lime" data-markpaid="${o.id}">Mark paid &amp; dispatch</button>` : ''}${o.canCancel ? `<button class="btn small danger" data-cancel="${o.id}">Cancel</button>` : ''}</div>
        </div></div>`).join('')}</div>` : noOrdersHtml('No orders match these filters.')}
        <div class="row"><button class="btn small" id="oPrev" ${page <= 1 ? 'disabled' : ''}>← Prev</button>
          <span class="muted">Page ${page} of ${totalPages} — ${total} order${total === 1 ? '' : 's'}</span>
          <button class="btn small" id="oNext" ${page >= totalPages ? 'disabled' : ''}>Next →</button>
          <select id="oPageSize" title="Orders per page">${[25, 50, 100].map((n) => `<option value="${n}" ${n === pageSize ? 'selected' : ''}>${n} / page</option>`).join('')}</select></div>`;
      body.querySelectorAll('[data-f]').forEach((b) => b.onclick = () => { filter = b.dataset.f; page = 1; draw(); });
      wireStatusTabs(body);
      wireCleanRows(body);
      wireOrderCopyButtons(body, orders);
      bindAdminDetailLinks(body);
      body.querySelectorAll('[data-clear-order-filters]').forEach((b) => b.onclick = () => {
        filter = 'All'; page = 1;
        ['oSearch','oCustomer','oFrom','oTo'].forEach((id) => { document.getElementById(id).value = ''; });
        document.getElementById('oPreset').value = 'all';
        document.getElementById('oCustType').value = 'all';
        document.getElementById('oProvider').value = '';
        draw();
      });
      body.querySelectorAll('[data-markpaid]').forEach((b) => b.onclick = async () => {
        if (!confirm('Confirm manual payment received? This marks the order paid and dispatches it.')) return;
        try { const r = await api('/api/admin/orders/mark-paid', { method: 'POST', body: { orderId: Number(b.dataset.markpaid) } }); toast(r.order && r.order.status === 'Cancelled' ? `Marked paid, but provider rejected it: ${r.order.cancelReason || 'cancelled and refunded'}` : 'Marked paid and dispatched', !!(r.order && r.order.status === 'Cancelled')); draw(); } catch (e) { toast(e.message, true); } });
      body.querySelectorAll('[data-cancel]').forEach((b) => b.onclick = async () => {
        if (!confirm('Cancel this order and refund the customer?')) return;
        try { await api('/api/admin/orders/cancel', { method: 'POST', body: { orderId: Number(b.dataset.cancel) } }); toast('Order cancelled'); draw(); } catch (e) { toast(e.message, true); } });
      const prev = document.getElementById('oPrev'); if (prev) prev.onclick = () => { if (page > 1) { page--; draw(); } };
      const next = document.getElementById('oNext'); if (next) next.onclick = () => { page++; draw(); };
      const ps = document.getElementById('oPageSize'); if (ps) ps.onchange = () => { pageSize = Number(ps.value); page = 1; draw(); };
    };
    const resetAndDraw = () => {
      // Exact order code/ID: drop leftover status/date/customer
      // filters so the order is never hidden behind them.
      if (isExactOrderQuery(document.getElementById('oSearch').value)) {
        filter = 'All';
        ['oCustomer','oFrom','oTo'].forEach((id) => { document.getElementById(id).value = ''; });
        document.getElementById('oPreset').value = 'all';
      }
      page = 1; draw();
    };
    document.getElementById('oGo').onclick = resetAndDraw;
    document.getElementById('oSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') resetAndDraw(); });
    document.getElementById('oCustomer').addEventListener('keydown', (e) => { if (e.key === 'Enter') resetAndDraw(); });
    document.getElementById('oPreset').onchange = (e) => {
      const [f, t] = presetRange(e.target.value);
      document.getElementById('oFrom').value = f; document.getElementById('oTo').value = t;
      resetAndDraw();
    };
    ['oFrom', 'oTo', 'oCustType', 'oProvider'].forEach((id) => { document.getElementById(id).onchange = resetAndDraw; });
    document.getElementById('oCustomer').onchange = resetAndDraw;
    document.getElementById('oExport').onclick = () => {
      const a = document.createElement('a');
      a.href = `/api/admin/orders/export?${filterParams()}`;
      a.download = 'poloviral-orders.csv';
      document.body.appendChild(a); a.click(); a.remove();
    };
    document.getElementById('oSync').onclick = async (e) => {
      const btn = e.currentTarget; const label = btn.textContent;
      btn.disabled = true; btn.textContent = 'Refreshing…';
      try {
        const r = await api('/api/admin/orders/sync', { method: 'POST', body: {} });
        await draw();
        toast(`Refreshed ${r.synced || 0} open order(s)${r.recovered ? ` · ${r.recovered} recovered` : ''}`);
      } catch (err) { toast(err.message, true); }
      btn.disabled = false; btn.textContent = label;
    };
    await draw();
  }
  if (tab === 'services') {
    body.innerHTML = `<div class="card"><h3>Services</h3>
      <div class="row"><button class="btn lime" id="sRefreshAll">Refresh / Import all services</button></div>
      <div class="row"><input id="sSearch" class="grow" placeholder="Search service name or ID"><button class="btn" id="sGo">Search</button></div><div id="sList"></div></div>`;
    const draw = async () => {
      const { services } = await api(`/api/admin/services?search=${encodeURIComponent(document.getElementById('sSearch').value)}`);
      document.getElementById('sList').innerHTML = services.length ? `<div class="clean-list">${services.map((s) => `<div class="clean-row">${cleanHead(s.id, s.name, `<span class="clean-price"><b>${esc(s.sell)}</b><small>per 1,000</small></span>`, s.name)}<div class="clean-body hidden">
          <div class="kv"><span>Service</span><span>${esc(s.platform)} › ${esc(s.category)}<br><b>${esc(s.name)}</b><br>${serviceStatusHtml(s)}</span></div>
          <div class="kv"><span>Provider</span><span>${esc(s.provider)} · provider #${esc(s.providerServiceId)}</span></div>
          <div class="kv"><span>Cost (KSh)</span><span>${esc(s.cost)}</span></div>
          <div class="kv"><span>Sell (KSh)</span><span>${esc(s.sell)}${s.marginWarning ? ` <span class="pill" style="background:#7f1d1d;color:#fecaca" title="${esc(s.marginWarning)}">BELOW COST</span>` : ''}${s.hiddenReason ? ` <span class="pill" style="background:#7f1d1d;color:#fecaca" title="${esc(s.hiddenReason)}">HIDDEN</span>` : ''}${s.isManual ? ' <span class="pill manual" title="Manual price — fixed until cleared; survives re-imports and markup changes">MANUAL</span>' : ''}</span></div>
          <div class="kv"><span>Profit (KSh)</span><span>${esc(s.profit)}</span></div>
          <div class="kv"><span>Markup %</span><span><input type="number" id="mk${s.id}" value="${s.markupPct ?? ''}" placeholder="global" style="width:80px;margin:0"> <button class="btn small" data-save="${s.id}">Save</button></span></div>
          <div class="row" style="margin-top:8px">
            <button class="btn small" data-price="${s.id}">Edit price</button>
            <button class="btn small" data-toggle="${s.id}">${s.active ? 'Hide' : 'Show'}</button>
            <button class="btn small danger" data-remove="${s.id}">Remove</button></div>
          <div class="price-editor hidden" id="pe${s.id}" style="margin-top:10px">
            <div class="kv"><span>Provider cost (per 1,000)</span><b>${esc(s.cost)}</b></div>
            <div class="kv"><span>Current selling price (per 1,000)</span><b>${esc(s.sell)}${s.isManual ? ' — manual override' : ' — from markup'}</b></div>
            <div class="kv"><span>Profit at current price (per 1,000)</span><b>${esc(s.profit)}</b></div>
            <label>New selling price per 1,000 (KSh)</label>
            <div class="row"><input type="number" step="0.01" min="0" id="pp${s.id}" value="${s.sellKsh}" style="max-width:180px;margin:0">
            <button class="btn small lime" data-setprice="${s.id}">Set price</button>
            ${s.isManual ? `<button class="btn small danger" data-clearprice="${s.id}">Clear manual price</button>` : ''}</div>
            <p class="muted">A manual price is fixed: it survives provider re-imports and global/category markup changes until you clear it, which returns the service to markup pricing.</p>
          </div>
        </div></div>`).join('')}</div>`
        : '<p class="muted">No services imported yet — add a provider in Menu → Providers, then import.</p>';
      wireCleanRows(body);
      body.querySelectorAll('[data-save]').forEach((b) => b.onclick = async () => {
        const v = document.getElementById('mk' + b.dataset.save).value;
        try { await api('/api/admin/services/update', { method: 'POST', body: { id: Number(b.dataset.save), markupPct: v === '' ? null : Number(v) } }); toast('Saved'); draw(); } catch (e) { toast(e.message, true); } });
      body.querySelectorAll('[data-price]').forEach((b) => b.onclick = () => {
        const row = document.getElementById('pe' + b.dataset.price);
        if (row) row.classList.toggle('hidden');
      });
      body.querySelectorAll('[data-setprice]').forEach((b) => b.onclick = async () => {
        const v = document.getElementById('pp' + b.dataset.setprice).value;
        try { const r = await api('/api/admin/services/price', { method: 'POST', body: { id: Number(b.dataset.setprice), priceKsh: Number(v) } });
          toast(`Manual price set: ${r.sell} per 1,000`); draw(); } catch (e) { toast(e.message, true); } });
      body.querySelectorAll('[data-clearprice]').forEach((b) => b.onclick = async () => {
        if (!confirm('Clear the manual price? This service returns to markup pricing.')) return;
        try { const r = await api('/api/admin/services/price', { method: 'POST', body: { id: Number(b.dataset.clearprice), clear: true } });
          toast(`Manual price cleared — selling at ${r.sell} per 1,000`); draw(); } catch (e) { toast(e.message, true); } });
      body.querySelectorAll('[data-toggle]').forEach((b) => b.onclick = async () => {
        const s = services.find((x) => x.id === Number(b.dataset.toggle));
        try { await api('/api/admin/services/update', { method: 'POST', body: { id: s.id, active: !s.active } }); draw(); } catch (e) { toast(e.message, true); } });
      body.querySelectorAll('[data-remove]').forEach((b) => b.onclick = async () => {
        if (!confirm('Remove this service? It stays removed even after re-import.')) return;
        try { await api('/api/admin/services/remove', { method: 'POST', body: { id: Number(b.dataset.remove) } }); draw(); } catch (e) { toast(e.message, true); } });
    };
    document.getElementById('sGo').onclick = draw;
    document.getElementById('sRefreshAll').onclick = async (e) => {
      const btn = e.currentTarget; const label = btn.textContent;
      btn.disabled = true; btn.textContent = 'Refreshing…';
      try {
        const r = await api('/api/admin/providers/sync', { method: 'POST', body: {} });
        const sm = r.summary || {};
        await draw();
        toast(`Done: ${sm.imported || 0} new, ${sm.deactivated || 0} hidden, ${sm.priceRises || 0} price rises, ${sm.priceFalls || 0} falls${r.failed ? ` · ${r.failed} connection(s) could not refresh` : ''}`, !!r.failed && !r.refreshed);
      } catch (err) { toast(err.message, true); }
      btn.disabled = false; btn.textContent = label;
    };
    await draw();
  }
  if (tab === 'support') {
    const { tickets } = await api('/api/admin/tickets');
    body.innerHTML = tickets.length ? tickets.map((t) => `<div class="card"><h4>#${t.id} — ${esc(t.subject)} <span class="pill">${esc(t.status)}</span> <small class="muted">${esc(t.user_email)}</small></h4>
      ${t.messages.map((m) => `<p><b>${m.author === 'admin' ? 'You (support)' : 'Customer'}:</b> ${esc(m.body)}</p>`).join('')}
      <div class="row"><input class="grow" id="ar${t.id}" placeholder="Reply…"><button class="btn small" data-areply="${t.id}">Reply</button>
      <button class="btn small danger" data-aclose="${t.id}">Reply & close</button></div></div>`).join('')
      : '<div class="card">No tickets.</div>';
    body.querySelectorAll('[data-areply],[data-aclose]').forEach((b) => b.onclick = async () => {
      const id = Number(b.dataset.areply || b.dataset.aclose);
      try { await api('/api/admin/tickets/reply', { method: 'POST', body: { ticketId: id, message: document.getElementById('ar' + id).value, close: !!b.dataset.aclose } }); viewAdmin('support'); }
      catch (e) { toast(e.message, true); }
    });
  }
  if (tab === 'menu') return adminMenu(body);
  enhanceAdminSections(body);
}

async function adminMenu(body) {
  const s = await api('/api/admin/settings');
  const provData = await api('/api/admin/providers');
  const { providers, directory } = provData;
  const prices = await api('/api/admin/prices');
  const deposits = await api('/api/admin/deposits');
  // Gateway catalog (verified per-processor field sets) from the server.
  const gwProcs = s.gatewayProcessors || [];
  const gwLabel = (method, key) => {
    for (const pr of gwProcs) {
      const names = pr.variants ? pr.variants.map((v) => v.storedName) : [pr.name];
      if (!names.includes(method)) continue;
      const fields = pr.variants ? pr.variants.flatMap((v) => v.fields) : (pr.fields || []);
      const f = fields.find((x) => x.key === key);
      if (f) return f.label;
    }
    return key;
  };
  const childPanels = await api('/api/admin/panels').catch(() => ({ panels: [], wholesaleMarkupPct: 30, nameservers: {} }));
  body.innerHTML = `
  <div class="card" data-admin-id="child-panels"><h3>Child reseller panels</h3>
    <p class="muted">Customers create panels free; you earn the wholesale markup. Wholesale is deducted from each panel owner's main wallet at dispatch — insufficient balance cancels and refunds their customer, you never front provider money.</p>
    <div class="row"><label>Reseller wholesale markup % <input id="cpWholesale" type="number" value="${childPanels.wholesaleMarkupPct}" style="width:90px;margin:0"></label>
    <button class="btn small lime" id="cpWholesaleSave">Save</button>
    <button class="btn small danger" id="cpWholesaleBulk">Apply to ALL resellers</button></div>
    <p class="muted">Save sets the default for resellers without their own %. Apply to ALL resellers sets this % for every panel and clears each panel's own % override (you confirm first).</p>
    <div class="row"><button type="button" class="btn small" id="cpNsToggle" aria-expanded="false">Advanced: nameservers</button></div>
    <div id="cpNsBox" class="hidden">
      <p class="muted">Plain English: when a reseller connects their own domain (like theirpanel.com), their registrar asks for two nameserver addresses — NS1 and NS2. Those addresses point the domain at PoloViral so the panel opens on their domain. You set them once here; every reseller is shown the same pair to paste at their registrar. Only change these if your hosting/DNS provider gives you new ones.</p>
      <div class="row"><label>NS1 <input id="cpNs1" value="${esc(childPanels.nameservers.ns1 || '')}" style="margin:0"></label>
      <label>NS2 <input id="cpNs2" value="${esc(childPanels.nameservers.ns2 || '')}" style="margin:0"></label>
      <button class="btn small" id="cpNsSave">Save nameservers</button></div>
    </div>
    ${childPanels.panels.length ? `<div class="clean-list">${childPanels.panels.map((x) => `<div class="clean-row">${cleanHead(x.slug, x.name, `${x.suspended ? '<span class="pill">Suspended</span>' : ''}<span class="muted">${x.users} users · ${x.orders} orders</span>`, `panel ${x.name}`)}<div class="clean-body hidden">
      <div class="kv"><span>Address</span><span>${esc(x.subdomain)}${x.customDomain ? ' · ' + esc(x.customDomain) + (x.domainVerified ? ' (active)' : ' (pending)') : ''}</span></div>
      <div class="kv"><span>Owner</span><span>${esc(x.owner ? x.owner.email : '')} · wholesale wallet $${x.owner ? (x.owner.balanceMicro/1e6).toFixed(2) : '0'}</span></div>
      <div class="kv"><span>Wholesale</span><span>${x.effectiveWholesaleMarkupPct}%${x.wholesaleMarkupPct != null ? ' (own %)' : ' (global)'}</span></div>
      <div class="row" style="margin-top:8px"><input type="number" id="cpPct${x.id}" placeholder="own %" value="${x.wholesaleMarkupPct ?? ''}" style="width:80px;margin:0">
      <button class="btn small" data-cp-pct="${x.id}">Set %</button>
      <button class="btn small ${x.suspended ? 'lime' : 'danger'}" data-cp-susp="${x.id}" data-s="${x.suspended ? 0 : 1}">${x.suspended ? 'Unsuspend' : 'Suspend'}</button>
      ${x.customDomain ? `<button class="btn small" data-cp-dom="${x.id}" data-v="${x.domainVerified ? 0 : 1}">${x.domainVerified ? 'Unverify domain' : 'Force-verify domain'}</button>` : ''}
      <a class="btn small" href="#/panel-admin?slug=${esc(x.slug)}">Open panel admin</a>
      <button class="btn small" data-cp-imp="${x.id}">Impersonate tenant admin</button></div>
      <div class="row" style="margin-top:8px"><input type="number" id="cpAmt${x.id}" min="0" step="any" placeholder="Amount KSh" title="Amount in KSh — then tap ADD FUNDS or REMOVE FUNDS" style="width:110px;margin:0">
      <button class="btn small lime" data-cp-addfunds="${x.id}" data-panel="${esc(x.name)}">ADD FUNDS</button>
      <button class="btn small danger" data-cp-removefunds="${x.id}" data-panel="${esc(x.name)}">REMOVE FUNDS</button></div>
    </div></div>`).join('')}</div>`
    : '<p class="muted">No child panels yet.</p>'}
  </div>
  <div class="card" data-admin-id="api-keys"><h3>API keys — providers, global aggregators &amp; countries</h3>
    <p class="muted">Three separate areas, each with its own Hide/Show button: Provider API (panels you buy services from), Global payment aggregators API (Paystack, pawaPay, Flutterwave, Pesapal, Stripe — added once, used across countries), and Country payment gateways API (native keys per country). The button above hides or shows this whole section at once.</p>
  <div class="card" data-admin-id="providers-smm-api-v2"><h3>Provider API — providers (SMM API v2)</h3>
    <p class="muted"><b>Automatic price sync is on:</b> every connected provider's prices re-import every ${fmtSyncInterval(provData.syncIntervalSeconds)} (and when the catalogue loads with stale prices), so cost changes flow straight into catalogue prices, checkout and your profit % within seconds — no manual re-import, no stale-price losses. Locked checkouts keep their shown amount. A failing provider backs off automatically instead of being hammered.</p>
    ${provData.marginWarningCount ? `<p style="border-left:3px solid var(--red,#f87171);padding:6px 10px"><b>${provData.marginWarningCount} service(s) selling at/below provider cost</b> — check Prices &amp; profit % below and the Services tab (BELOW COST badge).</p>` : ''}
    <div class="row"><label>Sync every <input id="syncSecs" type="number" min="10" max="86400" step="5" value="${provData.syncIntervalSeconds || 30}" style="width:90px;margin:0"> seconds</label>
      <span class="muted">(10 seconds – 24 hours; default 30 seconds)</span>
      <button class="btn small" id="syncSecsSave">Save interval</button>
      <button class="btn small lime" id="syncAllNow">Refresh all prices now</button></div>
    <div id="provList">${providers.map((pr) => { const sm = pr.lastSyncSummary; return `<div class="kv"><span><b>${esc(pr.name)}</b>${pr.marginWarningCount ? ` <span class="pill" style="background:#7f1d1d;color:#fecaca">${pr.marginWarningCount} BELOW COST</span>` : ''}<br><small class="muted">${esc(pr.base_url)} · ${esc(pr.currency)} · key: ${pr.hasKey ? esc(pr.apiKeyMasked) : 'not set'}${pr.last_balance_at ? ` · balance checked ${esc(pr.last_balance_at)}` : ''}<br>
      ${pr.last_sync_at ? `Prices last synced ${esc(pr.last_sync_at)} UTC (${esc(pr.last_sync_status || '')})${sm ? ` — ${sm.priceRises || 0} rises, ${sm.priceFalls || 0} falls, ${sm.imported || 0} new, ${sm.deactivated || 0} hidden${sm.marginWarningCount ? `, <b>${sm.marginWarningCount} margin warning(s)</b>` : ''}` : ''}${pr.last_sync_error ? `<br><span class="status-Cancelled">${esc(pr.last_sync_error)}</span>` : ''}${pr.syncBackoff && pr.syncBackoff.active ? `<br>Backing off after ${pr.syncBackoff.failures} failed sync(s) — next automatic retry ${esc(pr.syncBackoff.nextRetryAt)} (Refresh now retries immediately)` : ''}` : 'Prices not synced yet'}</small></span>
      <span class="row"><button class="btn small" data-ptest="${pr.id}">Test / balance</button><button class="btn small lime" data-psync="${pr.id}">Refresh now</button><button class="btn small" data-pimport="${pr.id}">Import services</button><button class="btn small danger" data-pdel="${pr.id}">Delete</button></span></div>`; }).join('') || '<p class="muted">No providers connected yet.</p>'}</div>
    <h4>Add a provider</h4>
    <label for="dirSel">Quick connect from directory</label><select id="dirSel"><option value="">— choose a known panel —</option>
      ${directory.map((d) => `<option value="${esc(d.name)}" data-url="${esc(d.baseUrl)}" data-cur="${esc(d.currency)}">${esc(d.name)} (${esc(d.baseUrl)})</option>`).join('')}</select>
    <p class="muted">Standard SMM API v2: copy the <b>API URL</b> (ends /api/v2) and <b>API key</b> from the provider panel's API page — those two are all a provider issues. Account currency is the currency that provider account prices in.</p>
    <label for="pvName">Name</label><input id="pvName"><label for="pvUrl">API URL</label><input id="pvUrl" placeholder="https://panel.example/api/v2">
    <label for="pvCur">Account currency</label><input id="pvCur" value="USD"><label for="pvKey">API key (stored server-side, shown masked)</label>${pwField('pvKey', 'Paste the provider API key')}
    <button class="btn primary" id="pvAdd">Add provider</button>
  </div>
  <div class="card" data-admin-id="global-payment-aggregators"><h3>Global payment aggregators API</h3>
    <p class="muted">One aggregator account can collect many countries' native methods at once (Paystack: bank cards, bank transfer &amp; mobile money · Flutterwave: M-Pesa, MTN/Airtel Mobile Money, bank transfer &amp; cards · Pesapal: East Africa · Stripe: global cards). Add it once here — you do not add it again under each country. Each aggregator is shown to customers only in the countries and currencies it can actually charge; a country's own keys below win over the global set. Keys are stored server-side and shown masked.</p>
    ${(s.globalGateways || []).map((g) => `<div class="kv"><span>${esc(g.method)}${g.warning ? `<br><small style="color:var(--red,#f87171)"><b>Not shown to customers:</b> ${esc(g.warning)}</small>` : ' <span class="pill">CONNECTED</span>'}</span><span>${Object.entries(g.keys).map(([k, v]) => `${esc(gwLabel(g.method, k))}: ${esc(v)}`).join(' · ')} <button class="btn small danger" data-ggremove="${esc(g.processorId || '')}" data-ggmethod="${esc(g.method)}">Remove</button></span></div>`).join('') || '<p class="muted">No global aggregator connected yet.</p>'}
    <label for="ggProc">Aggregator</label><select id="ggProc"></select>
    <div id="ggForm"></div>
    <button class="btn" id="ggSave">Save global aggregator keys</button>
  </div>
  <div class="card" data-admin-id="payment-gateways-by-country"><h3>Country payment gateways API — native keys by country</h3>
    <p class="muted">Pick a country, then a processor — each processor shows ONLY the credential fields it really uses, verified against its official docs (there is no universal key set: only Pesapal and M-Pesa Daraja use a "Consumer Secret", and webhook handling differs per processor). Keys are stored server-side and shown masked. For a global aggregator account instead — Paystack, pawaPay, Flutterwave, Pesapal or Stripe added once for all countries — use Global payment aggregators API above; this section is for a country's own native gateway.</p>
    ${s.gateways.map((g) => `<div class="kv"><span>${esc(g.country)} · ${esc(g.method)}${g.warning ? `<br><small style="color:var(--red,#f87171)"><b>Not shown to customers:</b> ${esc(g.warning)}</small>` : ''}</span><span>${Object.entries(g.keys).map(([k, v]) => `${esc(gwLabel(g.method, k))}: ${esc(v)}`).join(' · ')} <button class="btn small danger" data-gwremove="${esc(g.country)}" data-gwmethod="${esc(g.method)}">Remove</button></span></div>`).join('') || '<p class="muted">None configured.</p>'}
    <label for="gwCountry">Country</label><select id="gwCountry">${CONFIG.countries.map((c) => `<option value="${c.code}">${esc(c.name)}</option>`).join('')}</select>
    <label for="gwProc">Processor</label><select id="gwProc"></select>
    <div id="gwForm"></div>
    <button class="btn" id="gwSave">Save gateway keys</button>
  </div>
  </div>
  <div class="card"><h3>Provider balances</h3><button class="btn" id="balGo">Check all balances</button><div id="balOut"></div>
  </div>
  <div class="card"><h3>Profit report</h3>
    <p class="muted">All amounts in Kenyan Shillings (KSh). Days run on <b>Kenya time (Africa/Nairobi, UTC+3)</b> — an order counts on the Nairobi date it was placed. Pick a single day by setting From and To to the same date.</p>
    <div class="row" id="pfPresets">
      <button class="btn small" data-preset="today">Today</button>
      <button class="btn small" data-preset="yesterday">Yesterday</button>
      <button class="btn small" data-preset="last7">Last 7 days</button>
      <button class="btn small" data-preset="last30">Last 30 days</button>
      <button class="btn small" data-preset="thismonth">This month</button>
      <button class="btn small" data-preset="lastmonth">Last month</button>
      <button class="btn small" data-preset="all">All time</button>
    </div>
    <div class="row"><label>From <input type="date" id="pfFrom"></label><label>To <input type="date" id="pfTo"></label><button class="btn small" id="pfGo">View range</button></div>
    <div id="profitBody"><p class="muted">Loading…</p></div>
    <div class="pv-profit-sub" data-profit-sub="profit-order-search" id="profitOrderSearch">
      <h4>Orders by day or month</h4>
      <div class="pv-profit-sub-body">
        <p class="muted">Search a specific day or month to see every order placed then (Africa/Nairobi dates), with its selling price, provider cost and profit.</p>
        <div class="row" role="group" aria-label="Search by day or by month">
          <button class="btn small primary" id="posModeDay" aria-pressed="true">Day</button>
          <button class="btn small" id="posModeMonth" aria-pressed="false">Month</button>
          <label id="posDayWrap">Day <input type="date" id="posDay"></label>
          <label id="posMonthWrap" hidden>Month <input type="month" id="posMonth"></label>
        </div>
        <div class="row" role="group" aria-label="Quick day and month choices">
          <button class="btn small" data-pos-quick="today">Today</button>
          <button class="btn small" data-pos-quick="yesterday">Yesterday</button>
          <button class="btn small" data-pos-quick="thismonth">This month</button>
          <button class="btn small" data-pos-quick="lastmonth">Last month</button>
        </div>
        <div id="posOut"><p class="muted">Loading…</p></div>
      </div>
    </div>
  </div>
  <div class="card"><h3>Prices &amp; profit %</h3>
    <p class="muted">Service cost/sell prices in the Services tab and the profit report above are shown in Kenyan Shillings (KSh) at Kenya pricing.</p>
    <p class="muted"><b>Price precedence:</b> manual price override &gt; per-service % &gt; per-category % &gt; per-country % &gt; global %. Customers are priced by their country — guests by the country they select, signed-in customers and resellers by their account country. Provider costs sync automatically every ${fmtSyncInterval(prices.syncIntervalSeconds)}; % layers reprice on the new cost instantly, manual prices stay fixed (and are flagged if cost rises past them).</p>
    ${prices.marginWarningCount ? `<div style="border-left:3px solid var(--red,#f87171);padding:6px 10px;margin:8px 0"><b>${prices.marginWarningCount} service(s) at/below provider cost — you would lose money on these:</b>
      ${(prices.marginWarnings || []).map((w) => `<div class="kv"><span>#${w.serviceId} ${esc(w.name)}<br><small class="muted">${esc(w.reason)}</small></span><span>cost $${(w.costMicro / 1e6).toFixed(4)} · sell $${(w.sellMicro / 1e6).toFixed(4)} /1,000</span></div>`).join('')}</div>` : ''}
    <label>Global markup % (selling = cost × (1 + %))</label>
    <div class="row"><input id="gmPct" type="number" value="${prices.globalMarkupPct}" style="max-width:140px"><button class="btn" id="gmSave">Save global</button></div>
    <label>Referral commission % (paid to the referrer on each approved deposit)</label>
    <div class="row"><input id="refPct" type="number" min="0" max="50" step="any" value="${prices.referralPercent ?? 1}" style="max-width:140px"><button class="btn" id="refPctSave">Save referral %</button></div>
    <label>Per-country profit % — set each country individually (e.g. Kenya 20, Ghana 30, South Africa 50). Leave blank to inherit the global %.</label>
    <input id="ctrySearch" placeholder="Search country…" style="margin-bottom:8px">
    <div id="ctryList">
    ${(prices.countries || []).map((c) => `<div class="kv" data-ctryrow="${esc((c.name + ' ' + c.code + ' ' + c.currency).toLowerCase())}"><span>${esc(c.name)} <small class="muted">${esc(c.code)} · ${esc(c.currency)}</small><br><small class="muted" id="ctryEff${c.code}">effective ${c.effectivePct}% (${c.source === 'country' ? 'own %' : 'inherited from global'})</small></span>
      <span class="row"><input type="number" id="ctrymk${c.code}" value="${c.markupPct ?? ''}" placeholder="inherit global" style="width:110px;margin:0">
      <button class="btn small" data-ctrymk="${c.code}">Save</button>
      <button class="btn small ghost" data-ctryclear="${c.code}">Clear</button></span></div>`).join('')}
    </div>
    <label>Per-category markup overrides</label>
    ${prices.categories.map((c) => `<div class="kv"><span>${esc(c.platform)} › ${esc(c.name)}</span>
      <span class="row"><input type="number" id="catmk${c.id}" value="${c.markup_pct ?? ''}" placeholder="global" style="width:90px;margin:0">
      <button class="btn small" data-catmk="${c.id}">Save</button></span></div>`).join('')}
  </div>
  <div class="card"><h3>Deposits</h3>
    ${deposits.deposits.length ? `<table><tr><th>User</th><th>Amount</th><th>Method</th><th>Status</th><th></th></tr>
      ${deposits.deposits.map((d) => `<tr><td>${esc(d.user_email)}${d.payment_email && d.payment_email !== d.user_email ? `<br><small class="muted">paid with ${esc(d.payment_email)}</small>` : ''}</td><td>${esc(d.display_amount)} ${esc(d.currency)} (${esc(d.amountKsh)})</td><td>${esc(d.method)}</td><td>${esc(d.status)}</td>
      <td>${d.status === 'pending' ? `<button class="btn small lime" data-dok="${d.id}">Approve</button> <button class="btn small danger" data-dno="${d.id}">Reject</button>` : ''}</td></tr>`).join('')}</table>` : '<p class="muted">No deposits.</p>'}
  </div>
  <div class="card"><h3>Support WhatsApp &amp; Telegram</h3>
    <p class="muted">WhatsApp: ${s.whatsapp.target ? `<b style="color:var(--lime)">On — customers are sent to https://wa.me/${esc(s.whatsapp.target)}</b>` : '<b class="status-Cancelled">Off — no WhatsApp buttons are shown anywhere</b>'}
    · Telegram: ${s.telegram && s.telegram.username ? `<b style="color:var(--lime)">On — customers are sent to https://t.me/${esc(s.telegram.username)}</b>` : '<b class="status-Cancelled">Off — no Telegram buttons are shown anywhere</b>'}</p>
    <label for="waNum">WhatsApp support — number in ANY format (0712 345 678, +254…), @username, or wa.me link</label>
    <input id="waNum" value="${esc(s.whatsapp.target || '')}" placeholder="e.g. 0712 345 678 or @yourname">
    <label for="waCc">Default country calling code (used when a number starts with 0)</label>
    <input id="waCc" value="${esc(s.whatsapp.defaultCallingCode)}" style="max-width:140px">
    <div class="kv"><span>WhatsApp customers will be sent to</span><span id="waPreview" style="word-break:break-all"></span></div>
    <div class="row"><button class="btn" id="waSave">Save WhatsApp settings</button><button class="btn danger" id="waClear">Switch WhatsApp off</button></div>
    <label for="tgUser">Telegram support — @username or t.me link</label>
    <input id="tgUser" value="${esc(s.telegram ? s.telegram.username : '')}" placeholder="e.g. @yourname or https://t.me/yourname">
    <div class="kv"><span>Telegram customers will be sent to</span><span id="tgPreview" style="word-break:break-all"></span></div>
    <div class="row"><button class="btn" id="tgSave">Save Telegram settings</button><button class="btn danger" id="tgClear">Switch Telegram off</button></div>
    <p class="muted">Buttons appear beside each other (floating, support page, checkout and per-order) only for channels you switch on. Accounts are never shown to customers in page code — buttons redirect server-side. Tickets stay available either way.</p>
  </div>
  <div class="card"><h3>Email / SMTP (for password-reset codes)</h3>
    <p class="muted">Status: ${s.email.configured ? '<b style="color:var(--lime)">Configured</b>' : '<b class="status-Cancelled">Not configured — reset codes cannot be sent</b>'}</p>
    <label for="emHost">SMTP host (Gmail: smtp.gmail.com · Resend: smtp.resend.com · SendGrid: smtp.sendgrid.net)</label><input id="emHost" value="${esc(s.email.host)}">
    <label for="emPort">Port</label><input id="emPort" type="number" value="${s.email.port}">
    <label for="emUser">Username</label><input id="emUser" value="${esc(s.email.user)}">
    <label>Password / app password ${s.email.hasPass ? '(saved — leave blank to keep)' : ''}</label>${pwField('emPass', 'SMTP password')}
    <label for="emFrom">From address</label><input id="emFrom" value="${esc(s.email.from)}">
    <label for="emSecure">Security</label><select id="emSecure"><option value="starttls" ${s.email.secure === 'starttls' ? 'selected' : ''}>STARTTLS</option><option value="tls" ${s.email.secure === 'tls' ? 'selected' : ''}>TLS</option><option value="none" ${s.email.secure === 'none' ? 'selected' : ''}>None</option></select>
    <div class="row"><button class="btn" id="emSave">Save email settings</button><button class="btn" id="emTest">Send test email to me</button></div>
  </div>
  <div class="card"><h3>Google sign-in</h3>
    <p class="muted">Redirect URI for Google Cloud: use <b>this site's root address</b> exactly (the address in your browser bar, ending in a single "/"). JavaScript origin: the same address without the trailing slash.</p>
    <label for="gId">Client ID</label><input id="gId" value="${esc(s.google.clientId)}">
    <label for="gSecret">Client secret ${s.google.hasSecret ? '(saved — leave blank to keep)' : ''}</label>${pwField('gSecret', 'Google client secret')}
    <label><input type="checkbox" id="gOn" style="width:auto" ${s.google.enabled ? 'checked' : ''}> Enable Continue with Google</label>
    <button class="btn" id="gSave">Save Google settings</button>
  </div>`;
  // wiring
  const dirSel = document.getElementById('dirSel');
  dirSel.onchange = () => { const o = dirSel.selectedOptions[0]; if (o && o.dataset.url) { document.getElementById('pvName').value = o.value; document.getElementById('pvUrl').value = o.dataset.url; document.getElementById('pvCur').value = o.dataset.cur; } };
  document.getElementById('pvAdd').onclick = async () => {
    try { await api('/api/admin/providers', { method: 'POST', body: { name: document.getElementById('pvName').value, baseUrl: document.getElementById('pvUrl').value, currency: document.getElementById('pvCur').value, apiKey: document.getElementById('pvKey').value } });
      toast('Provider added'); viewAdmin('menu'); } catch (e) { toast(e.message, true); } };
  body.querySelectorAll('[data-ptest]').forEach((b) => b.onclick = async () => {
    try { const r = await api('/api/admin/providers/test', { method: 'POST', body: { id: Number(b.dataset.ptest) } });
      toast(`Balance: ${r.balance} ${r.currency}${r.low ? ' — LOW BALANCE' : ''}`); } catch (e) { toast(e.message, true); } });
  body.querySelectorAll('[data-pimport]').forEach((b) => b.onclick = async () => {
    try { const r = await api('/api/admin/providers/import', { method: 'POST', body: { id: Number(b.dataset.pimport) } });
      const s = r.summary;
      toast(`Import: ${s.imported} new, ${s.updated} updated (${s.priceRises || 0} price rises, ${s.priceFalls || 0} falls), ${s.categoriesCreated} categories created`
        + (s.platformsCreated && s.platformsCreated.length ? ` — new section${s.platformsCreated.length > 1 ? 's' : ''} added to the shop: ${s.platformsCreated.join(', ')}` : '')
        + (s.deactivated ? ` — ${s.deactivated} service(s) the provider dropped were hidden` : '')); } catch (e) { toast('Import failed: ' + e.message, true); } });
  const syncToast = (s) => toast(`Prices synced: ${s.priceRises || 0} rises, ${s.priceFalls || 0} falls, ${s.imported || 0} new, ${s.deactivated || 0} hidden`
    + (s.platformsCreated && s.platformsCreated.length ? ` — new section(s): ${s.platformsCreated.join(', ')}` : '')
    + (s.marginWarningCount ? ` — WARNING: ${s.marginWarningCount} service(s) at/below cost` : ''), !!s.marginWarningCount);
  body.querySelectorAll('[data-psync]').forEach((b) => b.onclick = async () => {
    const label = b.textContent; b.disabled = true; b.textContent = 'Refreshing…';
    try { const r = await api('/api/admin/providers/sync', { method: 'POST', body: { id: Number(b.dataset.psync) } });
      await viewAdmin('menu'); syncToast(r.summary); } catch (e) { toast('Sync failed: ' + e.message, true); b.disabled = false; b.textContent = label; } });
  const syncAllBtn = document.getElementById('syncAllNow');
  if (syncAllBtn) syncAllBtn.onclick = async () => {
    const syncLabel = syncAllBtn.textContent;
    syncAllBtn.disabled = true; syncAllBtn.textContent = 'Refreshing…';
    try { const r = await api('/api/admin/providers/sync', { method: 'POST', body: {} });
      const okN = (r.results || []).filter((x) => x.ok).length;
      await viewAdmin('menu');
      toast(`Refreshed ${okN}/${(r.results || []).length} provider(s)`);
    } catch (e) { toast('Sync failed: ' + e.message, true); syncAllBtn.disabled = false; syncAllBtn.textContent = syncLabel; } };
  const syncSecsBtn = document.getElementById('syncSecsSave');
  if (syncSecsBtn) syncSecsBtn.onclick = async () => {
    try { const r = await api('/api/admin/providers/sync-interval', { method: 'POST', body: { seconds: Number(document.getElementById('syncSecs').value) } });
      toast(`Price sync every ${fmtSyncInterval(r.syncIntervalSeconds)}`); } catch (e) { toast(e.message, true); } };
  body.querySelectorAll('[data-pdel]').forEach((b) => b.onclick = async () => {
    if (!confirm('Delete this provider and its services?')) return;
    try { await api('/api/admin/providers/delete', { method: 'POST', body: { id: Number(b.dataset.pdel) } }); viewAdmin('menu'); } catch (e) { toast(e.message, true); } });
  document.getElementById('balGo').onclick = async () => {
    const out = document.getElementById('balOut'); out.innerHTML = 'Checking…';
    try { const r = await api('/api/admin/providers/balances');
      out.innerHTML = r.balances.map((b) => `<div class="kv"><span>${esc(b.name)}</span><span>${b.error ? `<span class="status-Cancelled">${esc(b.error)}</span>` : `${b.balance} ${esc(b.currency)}${b.low ? ' <b class="status-Cancelled">LOW</b>' : ''}`}</span></div>`).join(''); }
    catch (e) { out.innerHTML = esc(e.message); } };
  // ---- Profit report periods -------------------------------------------
  // Preset ranges are computed on Africa/Nairobi calendar days (the
  // server buckets orders by Nairobi date too).
  const nboToday = () => {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
    const g = (t) => parts.find((x) => x.type === t).value;
    return `${g('year')}-${g('month')}-${g('day')}`;
  };
  const shiftDay = (ymd, n) => { const d = new Date(`${ymd}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const presetRange = (name) => {
    const t = nboToday();
    switch (name) {
      case 'today': return [t, t];
      case 'yesterday': return [shiftDay(t, -1), shiftDay(t, -1)];
      case 'last7': return [shiftDay(t, -6), t];
      case 'last30': return [shiftDay(t, -29), t];
      case 'thismonth': return [`${t.slice(0, 7)}-01`, t];
      case 'lastmonth': {
        const firstThis = `${t.slice(0, 7)}-01`;
        const lastPrev = shiftDay(firstThis, -1);
        return [`${lastPrev.slice(0, 7)}-01`, lastPrev];
      }
      default: return [null, null]; // all time
    }
  };
  const pfFrom = document.getElementById('pfFrom');
  const pfTo = document.getElementById('pfTo');
  const markPreset = (name) => body.querySelectorAll('#pfPresets [data-preset]').forEach((b) => b.classList.toggle('primary', b.dataset.preset === name));
  const aggTable = (head, rows, totals) => `<table><tr><th>${head}</th><th>Orders</th><th>Revenue</th><th>Cost</th><th>Refunds</th><th>Profit</th></tr>
    ${rows.map((r) => `<tr><td>${esc(r.label)}</td><td>${r.orders}</td><td>${esc(r.paid)}</td><td>${esc(r.cost)}</td><td>${esc(r.refunds)}</td><td>${esc(r.profit)}</td></tr>`).join('')}
    <tr><th>Total</th><th>${totals.orders}</th><th>${esc(totals.paid)}</th><th>${esc(totals.cost)}</th><th>${esc(totals.refunds)}</th><th>${esc(totals.profit)}</th></tr></table>`;
  const loadProfit = async (from, to) => {
    const out = document.getElementById('profitBody');
    out.innerHTML = '<p class="muted">Loading…</p>';
    try {
      const qs = from && to ? `?from=${from}&to=${to}` : (from ? `?from=${from}` : (to ? `?to=${to}` : ''));
      const data = await api(`/api/admin/profit${qs}`);
      const per = data.period; const t = per.totals;
      out.innerHTML = `
        <p class="muted">${per.from || per.to ? `Period: <b>${esc(per.from || 'beginning')}</b> to <b>${esc(per.to || 'today')}</b> (Africa/Nairobi)` : 'All time (Africa/Nairobi days)'}</p>
        <div class="kv"><span>Orders</span><b>${t.orders}</b></div>
        <div class="kv"><span>Customers paid (revenue)</span><b>${esc(t.paid)}</b></div>
        <div class="kv"><span>Provider cost</span><b>${esc(t.cost)}</b></div>
        <div class="kv"><span>Refunds</span><b>${esc(t.refunds)}</b></div>
        <div class="kv"><span>Net profit</span><b style="color:var(--lime)">${esc(t.profit)}</b></div>
        ${per.monthly ? `<div class="pv-profit-sub" data-profit-sub="profit-by-month"><h4>Monthly summary</h4><div class="pv-profit-sub-body">${aggTable('Month', per.monthly.map((m) => ({ ...m, label: m.month })), t)}</div></div>` : ''}`;
      enhanceProfitSubsections(out);
    } catch (e) { out.innerHTML = `<p class="status-Cancelled">${esc(e.message)}</p>`; }
  };
  body.querySelectorAll('#pfPresets [data-preset]').forEach((b) => b.onclick = () => {
    const [f, t] = presetRange(b.dataset.preset);
    pfFrom.value = f || ''; pfTo.value = t || '';
    markPreset(b.dataset.preset);
    loadProfit(f, t);
  });
  document.getElementById('pfGo').onclick = () => {
    const f = pfFrom.value || null; const t = pfTo.value || null;
    if (f && t && f > t) { toast('From date must be on or before To date', true); return; }
    markPreset(''); loadProfit(f, t);
  };
  markPreset('all');
  loadProfit(null, null);
  // ---- Orders by day or month search -----------------------------------
  // One Nairobi day or one calendar month; the server returns every
  // order placed then (50 per page) with period totals.
  enhanceProfitSubsections(body);
  const posDay = document.getElementById('posDay');
  const posMonth = document.getElementById('posMonth');
  const posOut = document.getElementById('posOut');
  let posMode = 'day';
  let posPage = 1;
  posDay.value = nboToday(); posDay.max = nboToday();
  posMonth.value = nboToday().slice(0, 7); posMonth.max = nboToday().slice(0, 7);
  const posLabel = () => {
    if (posMode === 'day') {
      const d = new Date(`${posDay.value}T12:00:00Z`);
      return Number.isNaN(d.getTime()) ? 'that day'
        : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
    }
    const d = new Date(`${posMonth.value}-01T12:00:00Z`);
    return Number.isNaN(d.getTime()) ? 'that month'
      : d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  };
  const posRange = () => {
    if (posMode === 'day') return [posDay.value, posDay.value];
    const [y, m] = posMonth.value.split('-').map(Number);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return [`${posMonth.value}-01`, `${posMonth.value}-${String(last).padStart(2, '0')}`];
  };
  const loadPos = async () => {
    const [from, to] = posRange();
    const prep = posMode === 'day' ? 'on' : 'in';
    if (!from || !to || from.length !== 10 || to.length !== 10) {
      posOut.innerHTML = `<p class="status-Cancelled">Pick a valid ${posMode} to search.</p>`;
      return;
    }
    posOut.innerHTML = '<p class="muted">Loading…</p>';
    try {
      const data = await api(`/api/admin/profit-orders?from=${from}&to=${to}&page=${posPage}`);
      const t = data.totals;
      posOut.innerHTML = `
        <p class="muted"><b>${t.ordersPlaced} order${t.ordersPlaced === 1 ? '' : 's'} placed ${prep} ${esc(posLabel())}</b>
          · revenue <b>${esc(t.revenue)}</b> · cost <b>${esc(t.cost)}</b>
          · profit <b style="color:var(--lime)">${esc(t.profit)}</b> (${esc(t.margin)} margin)</p>
        ${data.orders.length ? `<table><tr><th>Order</th><th>Service</th><th>Status</th><th>Selling price</th><th>Provider cost</th><th>Profit</th><th>Margin</th></tr>
          ${data.orders.map((o) => `<tr><td>${esc(o.code)}<br><small class="muted">${esc(o.placedDay)}</small></td>
            <td>${esc(o.service)}<br><small class="muted">${esc(o.customer)} · ${o.quantity} · ${esc(o.provider)}</small></td>
            <td>${esc(o.status)}${o.paid ? '' : ' · unpaid'}</td>
            <td>${esc(o.selling)}</td><td>${esc(o.cost)}</td>
            <td>${o.profit === null ? '—' : esc(o.profit)}</td><td>${esc(o.margin)}</td></tr>`).join('')}</table>`
          : `<p class="muted">No orders were placed ${prep} ${esc(posLabel())}.</p>`}
        ${data.pageCount > 1 ? `<div class="row" style="margin-top:8px">
          <button class="btn small" id="posPrev" ${data.page <= 1 ? 'disabled' : ''}>← Previous</button>
          <span class="muted">Page ${data.page} of ${data.pageCount}</span>
          <button class="btn small" id="posNext" ${data.page >= data.pageCount ? 'disabled' : ''}>Next →</button></div>` : ''}`;
      const prev = document.getElementById('posPrev');
      if (prev) prev.onclick = () => { posPage = Math.max(1, posPage - 1); loadPos(); };
      const next = document.getElementById('posNext');
      if (next) next.onclick = () => { posPage += 1; loadPos(); };
    } catch (e) {
      posOut.innerHTML = `<p class="status-Cancelled">Could not load those orders. ${esc(e.message)}</p>
        <button class="btn small" id="posRetry">Retry</button>`;
      document.getElementById('posRetry').onclick = loadPos;
    }
  };
  const setPosMode = (mode) => {
    posMode = mode; posPage = 1;
    document.getElementById('posModeDay').classList.toggle('primary', mode === 'day');
    document.getElementById('posModeDay').setAttribute('aria-pressed', String(mode === 'day'));
    document.getElementById('posModeMonth').classList.toggle('primary', mode === 'month');
    document.getElementById('posModeMonth').setAttribute('aria-pressed', String(mode === 'month'));
    document.getElementById('posDayWrap').hidden = mode !== 'day';
    document.getElementById('posMonthWrap').hidden = mode !== 'month';
    loadPos();
  };
  document.getElementById('posModeDay').onclick = () => setPosMode('day');
  document.getElementById('posModeMonth').onclick = () => setPosMode('month');
  posDay.onchange = () => { posPage = 1; loadPos(); };
  posMonth.onchange = () => { posPage = 1; loadPos(); };
  body.querySelectorAll('[data-pos-quick]').forEach((b) => b.onclick = () => {
    const t = nboToday();
    if (b.dataset.posQuick === 'today') { posDay.value = t; setPosMode('day'); }
    else if (b.dataset.posQuick === 'yesterday') { posDay.value = shiftDay(t, -1); setPosMode('day'); }
    else if (b.dataset.posQuick === 'thismonth') { posMonth.value = t.slice(0, 7); setPosMode('month'); }
    else {
      const [y, m] = t.slice(0, 7).split('-').map(Number);
      const d = new Date(Date.UTC(y, m - 2, 1));
      posMonth.value = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      setPosMode('month');
    }
  });
  loadPos();
  document.getElementById('refPctSave').onclick = async () => {
    try { await api('/api/admin/prices', { method: 'POST', body: { referralPercent: Number(document.getElementById('refPct').value) } }); toast('Referral % saved'); viewAdmin('menu'); } catch (e) { toast(e.message, true); } };
  document.getElementById('gmSave').onclick = async () => {
    try { await api('/api/admin/prices', { method: 'POST', body: { globalMarkupPct: Number(document.getElementById('gmPct').value) } }); toast('Global markup saved'); viewAdmin('menu'); } catch (e) { toast(e.message, true); } };
  body.querySelectorAll('[data-catmk]').forEach((b) => b.onclick = async () => {
    const v = document.getElementById('catmk' + b.dataset.catmk).value;
    try { await api('/api/admin/prices', { method: 'POST', body: { categoryId: Number(b.dataset.catmk), markupPct: v === '' ? null : Number(v) } }); toast('Category markup saved'); } catch (e) { toast(e.message, true); } });
  // Per-country profit %: searchable list, save/clear per country, the
  // effective-% label updates in place (own vs inherited from global).
  const ctrySearch = document.getElementById('ctrySearch');
  if (ctrySearch) ctrySearch.oninput = () => {
    const term = ctrySearch.value.trim().toLowerCase();
    body.querySelectorAll('[data-ctryrow]').forEach((row) => {
      row.style.display = !term || row.dataset.ctryrow.includes(term) ? '' : 'none';
    });
  };
  const saveCountryMarkup = async (code, value) => {
    const r = await api('/api/admin/prices', { method: 'POST', body: { countryCode: code, markupPct: value } });
    const eff = document.getElementById('ctryEff' + code);
    if (eff && r.country) eff.textContent = `effective ${r.country.effectivePct}% (${r.country.source === 'country' ? 'own %' : 'inherited from global'})`;
    return r;
  };
  body.querySelectorAll('[data-ctrymk]').forEach((b) => b.onclick = async () => {
    const code = b.dataset.ctrymk;
    const v = document.getElementById('ctrymk' + code).value;
    try { await saveCountryMarkup(code, v === '' ? null : Number(v)); toast(v === '' ? `${code} now inherits the global %` : `${code} profit % saved`); }
    catch (e) { toast(e.message, true); } });
  body.querySelectorAll('[data-ctryclear]').forEach((b) => b.onclick = async () => {
    const code = b.dataset.ctryclear;
    try { await saveCountryMarkup(code, null); document.getElementById('ctrymk' + code).value = ''; toast(`${code} now inherits the global %`); }
    catch (e) { toast(e.message, true); } });
  body.querySelectorAll('[data-dok],[data-dno]').forEach((b) => b.onclick = async () => {
    try { await api('/api/admin/deposits/decide', { method: 'POST', body: { id: Number(b.dataset.dok || b.dataset.dno), approve: !!b.dataset.dok } }); viewAdmin('menu'); } catch (e) { toast(e.message, true); } });
  // ---- Guided gateway forms -------------------------------------------
  // The processor dropdown is built from the selected country's listed
  // payment methods, resolved server-side to verified processors (a
  // method like QRIS or GCash resolves to its underlying gateway,
  // Xendit). Methods with no verified processor are listed as
  // "not integrated yet" and cannot be selected or saved — the
  // free-form key entry was removed at the owner's request.
  const gwCountryEl = document.getElementById('gwCountry');
  const gwProcEl = document.getElementById('gwProc');
  const gwFormEl = document.getElementById('gwForm');
  let gwSelection = null;
  const gwExisting = (country, method) => {
    const g = (s.gateways || []).find((x) => x.country === country && x.method === method);
    return g ? g.keys : null;
  };
  const gwFieldsFor = (pr, variantId) => pr.variants
    ? (pr.variants.find((v) => v.id === variantId) || pr.variants[0]).fields
    : (pr.fields || []);
  const gwStoredFor = (pr, variantId) => pr.variants
    ? (pr.variants.find((v) => v.id === variantId) || pr.variants[0]).storedName
    : pr.name;
  function gwRenderFields(pr, variantId) {
    const fields = gwFieldsFor(pr, variantId);
    const variant = pr.variants ? (pr.variants.find((v) => v.id === variantId) || pr.variants[0]) : null;
    const existing = gwExisting(gwCountryEl.value, gwStoredFor(pr, variantId));
    // Upfront journey notes (not-self-serve credentials, "nothing to
    // paste into X", per-transaction URLs) so the merchant never hunts
    // for a dashboard page/field that does not exist.
    const notes = [...(pr.notes || []), ...((variant && variant.notes) || [])];
    let html = notes.map((n) => `<p class="muted" style="border-left:3px solid var(--accent,#2dd4bf);padding:6px 10px;margin:8px 0">${esc(n)}</p>`).join('');
    // Capability warning BEFORE saving: if this processor cannot charge
    // the selected country's currency, customers there will never see
    // it — say so here, not after the owner wonders where it went.
    const gwCaps = s.gatewayCapabilities || {};
    const gwCountry = (CONFIG.countries || []).find((c) => c.code === gwCountryEl.value);
    const gwCapList = gwCaps[pr.id];
    if (gwCountry && Array.isArray(gwCapList) && !gwCapList.includes(gwCountry.currency)) {
      html = `<p style="border-left:3px solid var(--red,#f87171);padding:6px 10px;margin:8px 0"><b>${esc(pr.name)} cannot charge in ${esc(gwCountry.currency)} (${esc(gwCountry.name)}), so customers there will NOT see it</b> — a payment method that cannot work is never shown. ${esc(pr.name)} charges in: ${esc(gwCapList.join(', '))}. Connect a processor that supports ${esc(gwCountry.currency)} for ${esc(gwCountry.name)} customers.</p>` + html;
    }
    html += fields.map((f) => {
      const saved = existing && existing[f.key];
      const lbl = `${esc(f.label)}${f.optional ? ' (optional)' : ''}${saved ? ' (saved — leave blank to keep)' : ''}`;
      const input = f.secret === false
        ? `<input id="gwf_${f.key}" autocomplete="off">`
        : pwField('gwf_' + f.key, f.label);
      const clearBox = saved && f.optional
        ? `<label style="display:block;margin:-2px 0 8px"><input type="checkbox" id="gwclear_${f.key}" style="width:auto"> Clear the saved value (removes it on save)</label>` : '';
      return `<label>${lbl}</label>${input}<small class="muted" style="display:block;margin:-4px 0 8px">${esc(f.hint)}</small>${clearBox}`;
    }).join('');
    // Panel URLs to paste INTO the processor's dashboard, each labelled
    // in that dashboard's own words. Paystack asks for two ("Live
    // callback URL" + "Live webhook URL"); the other dashboard-paste
    // processors ask for one webhook/endpoint URL.
    for (const u of [...(pr.panelUrls || []), ...((variant && variant.panelUrls) || [])]) {
      const full = u.path ? `${location.origin}${u.path}` : location.host; // empty path = host only (e.g. MTN providerCallbackHost)
      html += `<label>${esc(u.label)} — copy this into ${esc(pr.name)}</label>
        <div class="row"><input id="gwUrl_${esc(u.key)}" readonly value="${esc(full)}" style="flex:1"><button type="button" class="btn small" data-gwcopy="gwUrl_${esc(u.key)}">Copy</button></div>
        <small class="muted" style="display:block;margin:-4px 0 8px">${esc(u.hint)}</small>`;
    }
    document.getElementById('gwFields').innerHTML = html;
    document.querySelectorAll('[data-gwcopy]').forEach((btn) => btn.onclick = () => {
      const inp = document.getElementById(btn.dataset.gwcopy);
      copyToClipboard(inp.value).then((ok) => {
        if (ok) toast('URL copied');
        else { inp.focus(); inp.select(); toast('Copy was blocked — copy the selected URL', true); }
      });
    });
    gwSelection = { type: 'processor', proc: pr, variant: variantId || null };
  }
  function gwRenderForm() {
    const val = gwProcEl.value || '';
    if (val.startsWith('proc:')) {
      const pr = gwProcs.find((x) => x.id === val.slice(5));
      if (!pr) { gwFormEl.innerHTML = ''; return; }
      let variantId = pr.variants ? pr.variants[0].id : null;
      gwFormEl.innerHTML = (pr.variants
        ? `<label for="gwVariant">Product</label><select id="gwVariant">${pr.variants.map((v) => `<option value="${v.id}">${esc(v.label)}</option>`).join('')}</select>
           <small class="muted" style="display:block;margin:-4px 0 8px">Peach's products use different credentials — pick the one you signed up for.</small>`
        : '') + '<div id="gwFields"></div>';
      if (pr.variants) document.getElementById('gwVariant').onchange = (e) => { variantId = e.target.value; gwRenderFields(pr, variantId); };
      gwRenderFields(pr, variantId);
    } else { gwFormEl.innerHTML = ''; gwSelection = null; }
  }
  function gwBuildProcessors() {
    const code = gwCountryEl.value;
    const entries = (s.gatewayMethods && s.gatewayMethods[code]) || [];
    const byProc = new Map();
    const notIntegrated = [];
    for (const e of entries) {
      if (e.processorId) { if (!byProc.has(e.processorId)) byProc.set(e.processorId, []); byProc.get(e.processorId).push(e.method); }
      else notIntegrated.push(e.method);
    }
    let html = '<optgroup label="Processors for this country">';
    for (const [pid, methods] of byProc) {
      const pr = gwProcs.find((x) => x.id === pid);
      if (!pr) continue;
      const via = methods.filter((m) => m !== pr.name);
      html += `<option value="proc:${pid}">${esc(pr.name)}${via.length ? ` — for ${via.map(esc).join(', ')}` : ''}</option>`;
    }
    for (const m of notIntegrated) html += `<option disabled>${esc(m)} — not integrated yet (no verified field set)</option>`;
    html += '</optgroup><optgroup label="More verified processors">';
    const gwCaps2 = s.gatewayCapabilities || {};
    const gwCtry = (CONFIG.countries || []).find((c) => c.code === code);
    for (const pr of gwProcs) if (!byProc.has(pr.id)) {
      const cap = gwCaps2[pr.id];
      const incapable = gwCtry && Array.isArray(cap) && !cap.includes(gwCtry.currency);
      html += `<option value="proc:${pr.id}">${esc(pr.name)}${incapable ? ` — cannot charge ${esc(gwCtry.currency)}, customers won't see it` : ''}</option>`;
    }
    html += '</optgroup>';
    gwProcEl.innerHTML = html;
    gwRenderForm();
  }
  gwCountryEl.onchange = gwBuildProcessors;
  gwProcEl.onchange = gwRenderForm;
  gwBuildProcessors();
  body.querySelectorAll('[data-gwremove]').forEach((b) => b.onclick = async () => {
    if (!confirm(`Remove saved ${b.dataset.gwmethod} keys for ${b.dataset.gwremove}? Customers will no longer see this method.`)) return;
    try { await api('/api/admin/settings/gateway', { method: 'POST', body: { country: b.dataset.gwremove, method: b.dataset.gwmethod, remove: true } }); toast('Gateway keys removed'); viewAdmin('menu'); }
    catch (e) { toast(e.message, true); } });
  document.getElementById('gwSave').onclick = async () => {
    try {
      const country = gwCountryEl.value;
      let payload;
      if (gwSelection && gwSelection.type === 'processor') {
        const pr = gwSelection.proc;
        const keys = {}; const clearKeys = [];
        for (const f of gwFieldsFor(pr, gwSelection.variant)) {
          const el = document.getElementById('gwf_' + f.key);
          if (el && el.value) keys[f.key] = el.value;
          const cb = document.getElementById('gwclear_' + f.key);
          if (cb && cb.checked && !(el && el.value)) clearKeys.push(f.key);
        }
        if (!Object.keys(keys).length && !clearKeys.length) { toast('Enter at least one key', true); return; }
        payload = { country, processorId: pr.id, keys, clearKeys };
        if (gwSelection.variant) payload.variant = gwSelection.variant;
      } else { toast('Pick a verified processor first', true); return; }
      const gwRes = await api('/api/admin/settings/gateway', { method: 'POST', body: payload });
      toast(gwRes && gwRes.warning ? `Saved — but customers won't see it: ${gwRes.warning}` : 'Gateway keys saved', !!(gwRes && gwRes.warning));
      viewAdmin('menu');
    } catch (e) { toast(e.message, true); } };
  // ---- Global payment aggregators form -------------------------------
  // One Paystack/pawaPay/Flutterwave/Pesapal/Stripe account saved once
  // (GLOBAL row on the server), separate from the per-country
  // gateway form below it.
  const ggProcEl = document.getElementById('ggProc');
  const ggFormEl = document.getElementById('ggForm');
  const ggIds = s.globalAggregatorIds || ['paystack', 'pawapay', 'flutterwave', 'pesapal', 'stripe'];
  ggProcEl.innerHTML = ggIds.map((id) => {
    const pr = gwProcs.find((x) => x.id === id);
    return pr ? `<option value="${esc(pr.id)}">${esc(pr.name)}</option>` : '';
  }).join('');
  const ggRenderForm = () => {
    const pr = gwProcs.find((x) => x.id === ggProcEl.value);
    if (!pr) { ggFormEl.innerHTML = ''; return; }
    const existing = (s.globalGateways || []).find((g) => g.processorId === pr.id);
    let html = (pr.notes || []).map((n) => `<p class="muted" style="border-left:3px solid var(--accent,#2dd4bf);padding:6px 10px;margin:8px 0">${esc(n)}</p>`).join('');
    html += (pr.fields || []).map((f) => {
      const saved = existing && existing.keys[f.key];
      const lbl = `${esc(f.label)}${f.optional ? ' (optional)' : ''}${saved ? ' (saved — leave blank to keep)' : ''}`;
      const input = f.secret === false
        ? `<input id="ggf_${f.key}" autocomplete="off">`
        : pwField('ggf_' + f.key, f.label);
      const clearBox = saved && f.optional
        ? `<label style="display:block;margin:-2px 0 8px"><input type="checkbox" id="ggclear_${f.key}" style="width:auto"> Clear the saved value (removes it on save)</label>` : '';
      return `<label>${lbl}</label>${input}<small class="muted" style="display:block;margin:-4px 0 8px">${esc(f.hint)}</small>${clearBox}`;
    }).join('');
    for (const u of pr.panelUrls || []) {
      const full = u.path ? `${location.origin}${u.path}` : location.host;
      html += `<label>${esc(u.label)} — copy this into ${esc(pr.name)}</label>
        <div class="row"><input id="ggUrl_${esc(u.key)}" readonly value="${esc(full)}" style="flex:1"><button type="button" class="btn small" data-ggcopy="ggUrl_${esc(u.key)}">Copy</button></div>
        <small class="muted" style="display:block;margin:-4px 0 8px">${esc(u.hint)}</small>`;
    }
    ggFormEl.innerHTML = html;
    ggFormEl.querySelectorAll('[data-ggcopy]').forEach((btn) => btn.onclick = () => {
      const inp = document.getElementById(btn.dataset.ggcopy);
      copyToClipboard(inp.value).then((ok) => {
        if (ok) toast('URL copied');
        else { inp.focus(); inp.select(); toast('Copy was blocked — copy the selected URL', true); }
      });
    });
  };
  ggProcEl.onchange = ggRenderForm;
  ggRenderForm();
  document.getElementById('ggSave').onclick = async () => {
    try {
      const pr = gwProcs.find((x) => x.id === ggProcEl.value);
      if (!pr) { toast('Pick an aggregator first', true); return; }
      const keys = {}; const clearKeys = [];
      for (const f of pr.fields || []) {
        const el = document.getElementById('ggf_' + f.key);
        if (el && el.value) keys[f.key] = el.value;
        const cb = document.getElementById('ggclear_' + f.key);
        if (cb && cb.checked && !(el && el.value)) clearKeys.push(f.key);
      }
      if (!Object.keys(keys).length && !clearKeys.length) { toast('Enter at least one key', true); return; }
      const r = await api('/api/admin/settings/global-gateway', { method: 'POST', body: { processorId: pr.id, keys, clearKeys } });
      toast(r && r.warning ? `Saved — but customers won't see it: ${r.warning}` : 'Global aggregator keys saved', !!(r && r.warning));
      viewAdmin('menu');
    } catch (e) { toast(e.message, true); } };
  body.querySelectorAll('[data-ggremove]').forEach((b) => b.onclick = async () => {
    if (!confirm(`Remove saved global ${b.dataset.ggmethod} keys? Customers will no longer see it in any country (country keys, if any, stay).`)) return;
    try { await api('/api/admin/settings/global-gateway', { method: 'POST', body: { processorId: b.dataset.ggremove, remove: true } }); toast('Global aggregator keys removed'); viewAdmin('menu'); }
    catch (e) { toast(e.message, true); } });
  document.getElementById('emSave').onclick = async () => {
    try { const r = await api('/api/admin/settings/email', { method: 'POST', body: { host: document.getElementById('emHost').value, port: Number(document.getElementById('emPort').value), user: document.getElementById('emUser').value, pass: document.getElementById('emPass').value, from: document.getElementById('emFrom').value, secure: document.getElementById('emSecure').value } });
      toast(r.configured ? 'Email configured' : 'Saved (still incomplete)'); } catch (e) { toast(e.message, true); } };
  document.getElementById('emTest').onclick = async () => {
    try { await api('/api/admin/settings/email/test', { method: 'POST', body: {} }); toast('Test email sent'); } catch (e) { toast(e.message, true); } };
  document.getElementById('gSave').onclick = async () => {
    try { await api('/api/admin/settings/google', { method: 'POST', body: { clientId: document.getElementById('gId').value, clientSecret: document.getElementById('gSecret').value, enabled: document.getElementById('gOn').checked } });
      toast('Google settings saved'); await refreshConfig(); } catch (e) { toast(e.message, true); } };
  // WhatsApp settings: live preview mirrors the server-side normalisation.
  const waNumEl = document.getElementById('waNum');
  const waCcEl = document.getElementById('waCc');
  const waPreviewEl = document.getElementById('waPreview');
  const waPreview = () => {
    let cc = waCcEl.value.replace(/\D/g, '');
    if (cc.startsWith('00')) cc = cc.slice(2);
    if (cc.startsWith('0')) cc = cc.slice(1);
    let typed = waNumEl.value.trim();
    if (!typed) { waPreviewEl.textContent = '— (blank: WhatsApp buttons stay hidden)'; waPreviewEl.style.color = 'var(--muted)'; return; }
    const link = /^(?:https?:\/\/)?(?:www\.)?wa\.me\/([^/?#]+)/i.exec(typed);
    if (link) typed = decodeURIComponent(link[1]);
    if (typed.startsWith('@') || /[A-Za-z]/.test(typed)) {
      const username = typed.replace(/^@/, '').replace(/\/+$/, '');
      const ok = /^[A-Za-z0-9](?:[A-Za-z0-9._]{1,28}[A-Za-z0-9])?$/.test(username) && /[A-Za-z]/.test(username);
      waPreviewEl.textContent = ok ? `https://wa.me/${username}` : 'Username must be 3–30 letters, numbers, dots or underscores';
      waPreviewEl.style.color = ok ? 'var(--lime)' : 'var(--red)';
      return;
    }
    const hadPlus = typed.startsWith('+');
    let d = typed.replace(/\D/g, '');
    if (!hadPlus && d.startsWith('00')) d = d.slice(2);
    else if (!hadPlus && d.startsWith('0')) d = cc + d.slice(1);
    if (d.length < 7 || d.length > 15) {
      waPreviewEl.textContent = `That becomes "${d}" — ${d.length} digits, but an international number needs 7–15`;
      waPreviewEl.style.color = 'var(--red)';
    } else {
      waPreviewEl.textContent = `https://wa.me/${d}`;
      waPreviewEl.style.color = 'var(--lime)';
    }
  };
  waNumEl.oninput = waPreview;
  waCcEl.oninput = waPreview;
  waPreview();
  document.getElementById('waSave').onclick = async () => {
    try { const r = await api('/api/admin/settings/whatsapp', { method: 'POST', body: { number: waNumEl.value, defaultCallingCode: waCcEl.value } });
      toast(r.whatsapp.target ? `WhatsApp on: wa.me/${r.whatsapp.target}` : 'WhatsApp support switched off');
      await refreshConfig(); viewAdmin('menu'); } catch (e) { toast(e.message, true); } };
  document.getElementById('waClear').onclick = async () => {
    try { await api('/api/admin/settings/whatsapp', { method: 'POST', body: { number: '', defaultCallingCode: waCcEl.value } });
      toast('WhatsApp support switched off'); await refreshConfig(); viewAdmin('menu'); } catch (e) { toast(e.message, true); } };
  const tgEl = document.getElementById('tgUser');
  const tgPreviewEl = document.getElementById('tgPreview');
  const tgPreview = () => {
    let typed = tgEl.value.trim();
    if (!typed) { tgPreviewEl.textContent = '— (blank: Telegram buttons stay hidden)'; tgPreviewEl.style.color = 'var(--muted)'; return; }
    const link = /^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/(.+)$/i.exec(typed);
    if (link) typed = decodeURIComponent(link[1].replace(/\/+$/, ''));
    if (typed.startsWith('joinchat/')) typed = `+${typed.slice('joinchat/'.length)}`;
    const username = typed.replace(/^@/, '');
    const ok = /^\+[A-Za-z0-9_-]{8,64}$/.test(username)
      || (/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(username) && !username.endsWith('_'));
    tgPreviewEl.textContent = ok ? `https://t.me/${username}`
      : 'Username must be 5–32 characters, start with a letter, letters/numbers/underscores only';
    tgPreviewEl.style.color = ok ? 'var(--lime)' : 'var(--red)';
  };
  tgEl.oninput = tgPreview; tgPreview();
  document.getElementById('tgSave').onclick = async () => {
    try { const r = await api('/api/admin/settings/telegram', { method: 'POST', body: { username: tgEl.value } });
      toast(r.telegram.username ? `Telegram on: t.me/${r.telegram.username}` : 'Telegram support switched off');
      await refreshConfig(); viewAdmin('menu'); } catch (e) { toast(e.message, true); } };
  document.getElementById('tgClear').onclick = async () => {
    try { await api('/api/admin/settings/telegram', { method: 'POST', body: { username: '' } });
      toast('Telegram support switched off'); await refreshConfig(); viewAdmin('menu'); } catch (e) { toast(e.message, true); } };
  const cpWs = document.getElementById('cpWholesaleSave');
  if (cpWs) cpWs.onclick = async () => { try { await api('/api/admin/panels',{method:'POST',body:{wholesaleMarkupPct:Number(document.getElementById('cpWholesale').value)}}); toast('Wholesale markup saved'); } catch(e){ toast(e.message,true); } };
  const cpNs = document.getElementById('cpNsSave');
  if (cpNs) cpNs.onclick = async () => { try { await api('/api/admin/panels',{method:'POST',body:{ns1:document.getElementById('cpNs1').value,ns2:document.getElementById('cpNs2').value}}); toast('Nameservers saved'); } catch(e){ toast(e.message,true); } };
  body.querySelectorAll('[data-cp-susp]').forEach((b) => b.onclick = async () => {
    try { await api('/api/admin/panels',{method:'POST',body:{panelId:Number(b.dataset.cpSusp),suspended:b.dataset.s==='1'}}); viewAdmin('menu'); } catch(e){ toast(e.message,true); } });
  body.querySelectorAll('[data-cp-pct]').forEach((b) => b.onclick = async () => {
    const v = document.getElementById('cpPct'+b.dataset.cpPct).value;
    try { await api('/api/admin/panels',{method:'POST',body:{panelId:Number(b.dataset.cpPct),panelWholesaleMarkupPct:v===''?null:Number(v)}}); toast('Panel wholesale % saved'); } catch(e){ toast(e.message,true); } });
  wireCleanRows(body);
  const cpBulk = document.getElementById('cpWholesaleBulk');
  if (cpBulk) cpBulk.onclick = async () => {
    const v = Number(document.getElementById('cpWholesale').value);
    if (!confirm(`Apply ${v}% wholesale markup to ALL resellers?\n\nThis clears every panel's own % override. Resellers keep selling; only their wholesale cost changes.`)) return;
    try {
      const r = await api('/api/admin/panels', { method: 'POST', body: { action: 'bulk_wholesale', wholesaleMarkupPct: v, applyToAllResellers: true, confirmApplyToAll: true } });
      toast(`Applied ${v}% to ${r.panels} reseller(s) — ${r.overridesCleared} override(s) cleared`);
      viewAdmin('menu');
    } catch (e) { toast(e.message, true); }
  };
  const cpNsToggle = document.getElementById('cpNsToggle');
  if (cpNsToggle) cpNsToggle.onclick = () => {
    const box = document.getElementById('cpNsBox');
    const open = box.classList.toggle('hidden') === false;
    cpNsToggle.setAttribute('aria-expanded', String(open));
    cpNsToggle.textContent = open ? 'Hide nameservers' : 'Advanced: nameservers';
  };
  body.querySelectorAll('[data-cp-addfunds],[data-cp-removefunds]').forEach((b) => b.onclick = async () => {
    const id = Number(b.dataset.cpAddfunds || b.dataset.cpRemovefunds);
    const done = await runFundsAction({ direction: b.dataset.cpAddfunds ? 'add' : 'remove', inputId: 'cpAmt' + id,
      targetLabel: `${b.dataset.panel} wholesale wallet`,
      buttons: [...body.querySelectorAll(`[data-cp-addfunds="${id}"],[data-cp-removefunds="${id}"]`)],
      send: async (amountKsh) => {
        await api('/api/admin/panels', { method: 'POST', body: { action: 'funds', panelId: id, target: 'owner', amountKsh } });
        return 'updated';
      } });
    if (done) viewAdmin('menu');
  });
  body.querySelectorAll('[data-cp-imp]').forEach((b) => b.onclick = async () => {
    if (!confirm('Impersonate this tenant admin? Audit-logged; Return to admin brings you back.')) return;
    try { const r = await api('/api/admin/panels',{method:'POST',body:{action:'impersonate',panelId:Number(b.dataset.cpImp)}});
      await refreshMe(); location.hash = `#/panel-admin?slug=${r.panelSlug}`; route(); } catch(e){ toast(e.message,true); } });
  body.querySelectorAll('[data-cp-dom]').forEach((b) => b.onclick = async () => {
    try { await api('/api/admin/panels',{method:'POST',body:{panelId:Number(b.dataset.cpDom),domainVerified:b.dataset.v==='1'}}); viewAdmin('menu'); } catch(e){ toast(e.message,true); } });
  enhanceAdminSections(body);
}

// ---------------- Child reseller panels ----------------
async function viewOwnPanel(body) {
  const { panels } = await api('/api/my-panels');
  body.innerHTML = `<div class="card" data-customer-section="own-panel"><h3>${panels.length ? MANAGE_PANEL_CTA : BECOME_RESELLER_CTA}</h3>
    <p class="muted">Create your own branded panel free. No fee, no rent: your customers pay you through your own payment processors, wholesale is deducted from your main PoloViral wallet per order, and you keep your markup. Keep your main wallet funded so orders dispatch.</p>
    ${panels.map((x) => `<div class="kv"><span><b>${esc(x.name)}</b><br><small class="muted">${esc(x.subdomain)}${x.customDomain ? ' · ' + esc(x.customDomain) : ''} · ${x.users} users · ${x.orders} orders${x.suspended ? ' · SUSPENDED' : ''}</small></span>
      <span class="row"><a class="btn small" href="/panel/${esc(x.slug)}/#/" target="_blank" rel="noopener">Open panel</a>
      <a class="btn small lime" href="#/panel-admin?slug=${esc(x.slug)}">${MANAGE_PANEL_CTA}</a></span></div>`).join('')}
    <h4>${panels.length ? 'Create another panel' : 'Create your panel'}</h4>
    <label>Panel name</label><input id="cpName" placeholder="e.g. BoostHub">
    <label>Panel address (subdomain)</label><input id="cpSlug" placeholder="boosthub">
    <p class="muted">Your panel will live at <b id="cpPreview">boosthub.poloviral.com</b> — you can connect your own domain later in Panel admin.</p>
    <label>Logo text</label><input id="cpLogo" placeholder="BoostHub">
    <div class="row"><span><label>Primary colour</label><input id="cpPrimary" type="color" value="#14b8a6"></span>
    <span><label>Accent colour</label><input id="cpAccent" type="color" value="#a3e635"></span>
    <span><label>Your markup %</label><input id="cpMarkup" type="number" value="50" min="0" max="1000"></span></div>
    <button class="btn lime" id="cpGo">Create my panel free</button></div>`;
  document.getElementById('cpSlug').oninput = (e) => {
    document.getElementById('cpPreview').textContent = `${e.target.value.trim().toLowerCase() || 'yourpanel'}.poloviral.com`; };
  document.getElementById('cpGo').onclick = async () => {
    try { const r = await api('/api/my-panels', { method: 'POST', body: {
      name: document.getElementById('cpName').value, slug: document.getElementById('cpSlug').value,
      logoText: document.getElementById('cpLogo').value, colorPrimary: document.getElementById('cpPrimary').value,
      colorAccent: document.getElementById('cpAccent').value, markupPct: Number(document.getElementById('cpMarkup').value) } });
      toast(r.message); await refreshMe(); location.hash = `#/panel-admin?slug=${r.panel.slug}`; route();
    } catch (e) { toast(e.message, true); } };
}
let panelAdminSlug = '';
const pa = (path, opts = {}) => api(path, { ...opts, body: { ...(opts.body || {}), ...(panelAdminSlug ? { panelSlug: panelAdminSlug } : {}) } });
const paGet = (path) => api(path + (panelAdminSlug ? `${path.includes('?') ? '&' : '?'}panelSlug=${encodeURIComponent(panelAdminSlug)}` : ''));
async function viewPanelAdmin(slug = '', tab = 'overview') {
  hideStickyBar();
  if (!ME) { location.hash = '#/login'; return; }
  if (slug) panelAdminSlug = slug;
  let ov;
  try { ov = await paGet('/api/panel-admin/overview'); }
  catch (e) { app.innerHTML = `<div class="card"><h3>Panel admin</h3><p class="status-Cancelled">${esc(e.message)}</p>
    <p class="muted">Create your free panel from Dashboard → ${BECOME_RESELLER_CTA}.</p></div>`; return; }
  const mini = ov.role === 'mini_admin';
  const tabs = mini ? [['services','Services','panel','Catalogue'],['users','Users','profile','Customers'],['orders','Orders','orders','Track & manage']]
    : [['overview','Overview','panel','All sections'],['topup','Top up wallet','funds','Wholesale wallet'],['profit','Profit','funds','Revenue & profit'],['branding','Branding','panel','Logo & colours'],['domain','Domain','api','Connect domain'],['users','Users','profile','Customers'],['orders','Orders','orders','Track & manage'],['services','Services','panel','Catalogue & prices'],['gateways','Processors','funds','Your gateways'],['deposits','Deposits','funds','Approve payments'],['employees','Mini admins','bonus','Your staff'],['tickets','Support','support','Tickets & help'],['settings','Settings','admin','Markup & WhatsApp']];
  const usd = (micro) => '$' + ((micro || 0) / 1e6).toFixed(2);
  const stats = mini
    ? [['Users', ov.users], ['Orders', ov.orders]]
    : [['Wholesale wallet', usd(ov.wholesaleWalletMicro)], ['Revenue', usd(ov.revenueMicro)],
       ['Your profit', usd(ov.profitMicro)], ['Users', ov.users], ['Orders', ov.orders],
       ['Pending deposits', ov.pendingDeposits || 0], ['Open tickets', ov.openTickets || 0]];
  if (!tabs.some(([t]) => t === tab)) tab = tabs[0][0];
  app.innerHTML = `<div class="row" style="justify-content:space-between;align-items:center">
      <h2 style="margin:0"><img src="${esc(ov.panel.logoUrl || brandLogo())}" style="width:34px;height:34px;object-fit:cover;vertical-align:-8px;border-radius:50%"> ${esc(ov.panel.name)} ${mini ? 'Mini Admin' : 'Panel Admin'}</h2>
      ${mini ? '' : `<span class="row">
        <a class="btn small" href="${backToPoloViralHref()}">← Back to PoloViral</a>
        <button type="button" class="btn small" data-pa-edit-panel>Edit Panel</button>
        <a class="btn small lime" href="${previewShopHref(ov.panel.slug)}">Shop</a>
      </span>`}
    </div>
    <p class="muted">${esc(ov.panel.subdomain)}${ov.panel.customDomain ? ' · ' + esc(ov.panel.customDomain) : ''}${ov.panel.suspended ? ' · <b class="status-Cancelled">Suspended</b>' : ''}
    ${mini ? ' · Services, Users and Orders only.' : ' · Keep the wholesale wallet funded or orders cannot dispatch.'}</p>
    <div class="pa-pin">
      <div class="pa-stats" aria-label="Panel stats">${stats.map(([l,v]) => `<div class="pa-stat"><span>${l}</span><b>${v}</b></div>`).join('')}</div>
      <nav class="tabs status-tabs panel-section-tabs" role="group" aria-label="Panel admin sections">${tabs.map(([t,l]) => `<button data-patab="${t}" class="${t===tab?'on':''}" aria-pressed="${t===tab}">${l}</button>`).join('')}</nav>
    </div>
    <div id="paBody"></div>`;
  wireStatusTabs(app, '.panel-section-tabs');
  app.querySelectorAll('[data-patab]').forEach((b) => b.onclick = () => viewPanelAdmin('', b.dataset.patab));
  const editPanelBtn = app.querySelector('[data-pa-edit-panel]');
  if (editPanelBtn) editPanelBtn.onclick = () => viewPanelAdmin('', 'branding');
  const body = document.getElementById('paBody');
  if (tab === 'overview') {
    const hints = { users: `${ov.users} customers`, orders: `${ov.orders} orders — one tap`,
      deposits: `${ov.pendingDeposits || 0} pending`, tickets: `${ov.openTickets || 0} open` };
    body.innerHTML = `<nav class="dash-sections pa-tiles" aria-label="Panel admin sections">
      ${tabs.filter(([t]) => t !== 'overview').map(([t,l,icon,hint]) => `<button type="button" data-patab="${t}" class="dash-section-tile">${navIcon(icon)}<span class="dash-section-label">${l}</span><small>${hints[t] || hint}</small></button>`).join('')}
      </nav>
      <div class="card"><p class="muted">Your customers pay you; wholesale comes out of your main wallet at dispatch. If it is empty the order is cancelled and your customer refunded — top up before selling.</p>
      <a class="btn lime" href="${previewShopHref(ov.panel.slug)}">Open my panel shop</a>
      <button type="button" class="btn" data-patab="topup">Top up wholesale wallet</button></div>
      <div class="card"><h3>Activity log</h3>
        <div class="row"><button type="button" class="btn small" id="paActivityToggle" aria-expanded="false">Show activity</button></div>
        <div id="paActivity" class="hidden"><p class="muted">Loading…</p></div>
      </div>`;
    body.querySelectorAll('[data-patab]').forEach((b) => b.onclick = () => viewPanelAdmin('', b.dataset.patab));
    const actToggle = document.getElementById('paActivityToggle');
    let actLoaded = false;
    actToggle.onclick = async () => {
      const box = document.getElementById('paActivity');
      const open = box.classList.toggle('hidden') === false;
      actToggle.setAttribute('aria-expanded', String(open));
      actToggle.textContent = open ? 'Hide activity' : 'Show activity';
      if (!open || actLoaded) return;
      try {
        const { activity } = await paGet('/api/panel-admin/activity');
        actLoaded = true;
        box.innerHTML = activity.length ? activity.map((a) => `<div class="kv"><span>${esc(a.action)}${a.detail ? ` — ${esc(a.detail)}` : ''}<br><small class="muted">${esc(a.actor)}</small></span><span>${esc(a.createdAt)}</span></div>`).join('')
          : '<p class="muted">No activity yet.</p>';
      } catch (e) { box.innerHTML = `<p class="status-Cancelled">${esc(e.message)}</p>`; }
    };
  }
  if (tab === 'orders') {
    let filter = 'All'; let page = 1; const pageSize = 20; let search = '';
    const draw = async () => {
      const qs = new URLSearchParams({ page, pageSize });
      if (filter !== 'All') qs.set('status', filter);
      if (search) qs.set('search', search);
      let data;
      try { data = await paGet(`/api/panel-admin/orders?${qs}`); }
      catch (e) { body.innerHTML = `<div class="card"><h3>Orders</h3><p class="status-Cancelled">${esc(e.message)}</p></div>`; return; }
      page = data.page;
      body.innerHTML = `<div class="card"><h3>Orders</h3>
        <div class="row"><input id="paOrderSearch" class="grow" placeholder="Search order code / ID / link" value="${esc(search)}">
        <button type="button" class="btn" id="paOrderGo">Search</button>
        <button type="button" class="btn lime" id="paSync" ${miniTestView() ? 'disabled title="Disabled in main-admin mini test view"' : ''}>Refresh all orders</button></div>
        ${statusTabsHtml(STATUSES, filter, data.counts)}
        ${data.orders.length ? `<div class="clean-list">${data.orders.map((o) => `<div class="clean-row">${orderHead(o)}<div class="clean-body hidden">
          <div class="kv"><span>Customer</span><span>${esc(o.userEmail || o.guestEmail || 'Guest')}${o.paymentEmail && o.paymentEmail !== o.userEmail ? `<br><small class="muted">paid with ${esc(o.paymentEmail)}</small>` : ''}</span></div>
          <div class="row" style="margin:6px 0">${orderCopyButtonsHtml(o)}</div>
          <div class="kv"><span>Link</span><small style="word-break:break-all" data-no-i18n>${esc(o.link)}</small></div>
          <div class="kv"><span>Quantity</span><span>${o.quantity}${countsLine(o)}</span></div>
          <div class="kv"><span>Status</span><span>${orderStatusHtml(o)}${o.paymentState && o.paymentState !== 'paid' ? `<br><small>${paymentStatusHtml(o)}</small>` : ''}</span></div>
          ${mini ? '' : `<div class="kv"><span>Profit</span><span>$${((o.profitMicro || 0) / 1e6).toFixed(4)}</span></div>`}
          <div class="kv"><span>Placed</span><span>${esc(o.createdAt || '')}</span></div>
          <div class="row" style="margin-top:8px">${miniTestView()
            ? '<button class="btn small danger" disabled title="Disabled in main-admin mini test view">Cancel order</button> <small class="muted">View-only test</small>'
            : o.canCancel ? `<button class="btn small danger" data-pacancel="${o.id}" data-link="${esc(o.link)}">Cancel &amp; refund</button>` : `<small class="muted">${esc(o.cancelDisabledReason || '')}</small>`}</div>
        </div></div>`).join('')}</div>`
        : noOrdersHtml('No orders match.')}
        ${data.total ? `<div class="row"><button type="button" class="btn small" id="paPrev" ${page <= 1 ? 'disabled' : ''}>← Prev</button>
          <span class="muted">Page ${page} of ${data.totalPages} — ${data.total} order${data.total === 1 ? '' : 's'}</span>
          <button type="button" class="btn small" id="paNext" ${page >= data.totalPages ? 'disabled' : ''}>Next →</button></div>` : ''}</div>`;
      wireStatusTabs(body); wireCleanRows(body); wireOrderCopyButtons(body, data.orders);
      body.querySelectorAll('[data-f]').forEach((b) => b.onclick = () => { filter = b.dataset.f; page = 1; draw(); });
      body.querySelectorAll('[data-clear-order-filters]').forEach((b) => b.onclick = () => { filter = 'All'; search = ''; page = 1; draw(); });
      const goSearch = () => {
        search = document.getElementById('paOrderSearch').value.trim();
        if (isExactOrderQuery(search)) filter = 'All';
        page = 1; draw();
      };
      document.getElementById('paOrderGo').onclick = goSearch;
      document.getElementById('paOrderSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') goSearch(); });
      const pv = document.getElementById('paPrev'); if (pv) pv.onclick = () => { if (page > 1) { page--; draw(); } };
      const nx = document.getElementById('paNext'); if (nx) nx.onclick = () => { page++; draw(); };
      document.getElementById('paSync').onclick = async (e) => {
        const btn = e.currentTarget; const label = btn.textContent;
        btn.disabled = true; btn.textContent = 'Refreshing…';
        try {
          const r = await pa('/api/panel-admin/orders/sync', { method: 'POST' });
          await draw();
          toast(`Refreshed ${r.synced || 0} open order(s)`);
        } catch (err) { toast(err.message, true); btn.disabled = false; btn.textContent = label; }
      };
      body.querySelectorAll('[data-pacancel]').forEach((b) => b.onclick = async () => {
        if (!confirm(`Cancel this order for this link?\n\n${b.dataset.link}\n\nThe undelivered portion is refunded to your customer.`)) return;
        try { await pa('/api/panel-admin/orders/cancel', { method: 'POST', body: { orderId: Number(b.dataset.pacancel) } }); toast('Order cancelled and refunded'); draw(); }
        catch (e) { toast(e.message, true); } });
    };
    await draw();
  }
  if (tab === 'users') {
    let presenceFilter = 'all'; let search = '';
    body.innerHTML = `${retrieveCardHtml('paRetrieve', 'this panel')}<div class="card"><h3>Users</h3>
      <div class="row"><input id="paUserSearch" class="grow" placeholder="Search by email, name or ID">
      <button type="button" class="btn" id="paUserGo">Search</button></div>
      <div id="paPresenceTabs"></div><div id="paUserList"><p class="muted">Loading…</p></div></div>`;
    const loginAsPanelUser = async (userId) => {
      if (!confirm(mini ? 'Place wallet orders for this customer? Only New order + Orders will be visible.' : 'Log in as this customer?')) return;
      try {
        const r = await pa('/api/panel-admin/users/login-as', { method: 'POST', body: { userId } });
        if (r.user) applyServerIdentity(r.user);
        await refreshConfig().catch(() => {});
        await refreshMe();
        location.hash = '#/dashboard?tab=orders'; route();
      } catch (e) { toast(e.message, true); }
    };
    wireRetrieve('paRetrieve',
      (email) => paGet(`/api/panel-admin/lookup?email=${encodeURIComponent(email)}`),
      { onLoginAs: (id) => loginAsPanelUser(id),
        onReset: (id, email) => resetPasswordHelp(email, () => pa('/api/panel-admin/users/reset-password', { method: 'POST', body: { userId: id } })) });
    const draw = async () => {
      let data;
      try { data = await paGet(`/api/panel-admin/users?search=${encodeURIComponent(search)}&presence=${presenceFilter}`); }
      catch (e) { document.getElementById('paUserList').innerHTML = `<p class="status-Cancelled">${esc(e.message)}</p>`; return; }
      const counts = data.counts || {};
      // Mini admins first, then customers (counts include staff, so
      // the list must show them too, with real presence).
      const users = [...(data.users || [])].sort((a, b) =>
        (b.role === 'tenant_mini_admin') - (a.role === 'tenant_mini_admin') || b.id - a.id);
      document.getElementById('paPresenceTabs').innerHTML = presenceTabsHtml(presenceFilter, counts)
        + `<p class="muted">${counts.all || 0} users (${counts.customers || 0} customers · ${counts.miniAdmins || 0} mini admin${counts.miniAdmins === 1 ? '' : 's'})</p>`;
      body.querySelectorAll('[data-presence-filter]').forEach((b) => b.onclick = () => { presenceFilter = b.dataset.presenceFilter; draw(); });
      document.getElementById('paUserList').innerHTML = users.length
        ? `<div class="clean-list">${users.map((u) => `<div class="clean-row">${userHead(u)}<div class="clean-body hidden">
          ${u.name ? `<div class="kv"><span>Name</span><span>${esc(u.name)}</span></div>` : ''}
          <div class="kv"><span>Presence</span><span>${presenceHtml(u)}</span></div>
          <div class="kv"><span>Role</span><span>${u.role === 'tenant_mini_admin' ? '<span class="pill">MINI ADMIN</span>' : esc(u.roleLabel || u.role)}${u.isSelf ? ' <span class="pill">You</span>' : ''}</span></div>
          <div class="kv"><span>Balance</span><span>${u.balance ? `<b>${esc(u.balance)}</b>` : '—'}</span></div>
          <div class="kv"><span>Orders</span><span>${u.orders == null ? '—' : u.orders}</span></div>
          <div class="kv"><span>Status</span><span>${u.banned ? '<b class="status-Cancelled">Banned</b>' : u.staffDisabled ? '<b class="status-Cancelled">Disabled</b>' : u.mustChangePassword ? 'Waiting for first sign-in / password change' : 'Active'}</span></div>
          <div class="row" style="margin-top:8px">
            ${u.canLoginAs ? `<button type="button" class="btn small" data-pa-as="${u.id}" ${miniTestView() ? 'disabled title="Disabled in main-admin mini test view"' : ''}>Log in as</button>` : u.role !== 'customer' ? '<span class="pill">Staff — no login-as</span>' : ''}
            ${u.canResetPassword ? `<button type="button" class="btn small" data-pa-rp="${u.id}" data-pa-email="${esc(u.email)}" ${miniTestView() ? 'disabled title="Disabled in main-admin mini test view"' : ''}>Reset password</button>` : ''}
            ${!mini && u.role === 'customer' ? `<input type="number" id="paAmt${u.id}" min="0" step="any" placeholder="Amount KSh" title="Amount in KSh — then tap ADD FUNDS or REMOVE FUNDS" style="width:110px;margin:0">
            <button type="button" class="btn small lime" data-pa-addfunds="${u.id}" data-pa-email="${esc(u.email)}">ADD FUNDS</button>
            <button type="button" class="btn small danger" data-pa-removefunds="${u.id}" data-pa-email="${esc(u.email)}">REMOVE FUNDS</button>
            <button type="button" class="btn small" data-pa-ban="${u.id}" data-b="${u.banned ? 0 : 1}">${u.banned ? 'Unban' : 'Ban'}</button>` : ''}
          </div>
        </div></div>`).join('')}</div>`
        : '<p class="muted">No users match — share your panel link.</p>';
      wireCleanRows(body);
      body.querySelectorAll('[data-pa-as]').forEach((b) => b.onclick = () => loginAsPanelUser(Number(b.dataset.paAs)));
      body.querySelectorAll('[data-pa-rp]').forEach((b) => b.onclick = () =>
        resetPasswordHelp(b.dataset.paEmail, () => pa('/api/panel-admin/users/reset-password', { method: 'POST', body: { userId: Number(b.dataset.paRp) } })));
      body.querySelectorAll('[data-pa-addfunds],[data-pa-removefunds]').forEach((b) => b.onclick = async () => {
        const id = Number(b.dataset.paAddfunds || b.dataset.paRemovefunds);
        const done = await runFundsAction({ direction: b.dataset.paAddfunds ? 'add' : 'remove', inputId: 'paAmt' + id,
          targetLabel: `${b.dataset.paEmail} (#${id})`,
          buttons: [...body.querySelectorAll(`[data-pa-addfunds="${id}"],[data-pa-removefunds="${id}"]`)],
          send: async (amountKsh) => (await pa('/api/panel-admin/users/adjust', { method: 'POST', body: { userId: id, amountKsh } })).balanceKsh });
        if (done) draw();
      });
      body.querySelectorAll('[data-pa-ban]').forEach((b) => b.onclick = async () => {
        try { await pa('/api/panel-admin/users/ban', { method: 'POST', body: { userId: Number(b.dataset.paBan), banned: b.dataset.b === '1' } }); draw(); } catch (e) { toast(e.message, true); } });
    };
    const goSearch = () => { search = document.getElementById('paUserSearch').value.trim(); draw(); };
    document.getElementById('paUserGo').onclick = goSearch;
    document.getElementById('paUserSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') goSearch(); });
    await draw();
    watchPresence(body, () => paGet(`/api/panel-admin/users?search=${encodeURIComponent(search)}&presence=${presenceFilter}`), 'paUserList');
  }
  if (tab === 'services') {
    let svcSearch = ''; let svcPage = 1;
    const drawSvc = async () => {
      const data = await paGet(`/api/panel-admin/services?search=${encodeURIComponent(svcSearch)}&page=${svcPage}&pageSize=100`);
      const services = data.services || [];
      body.innerHTML = `<div class="card"><h3>Services</h3>
        <button type="button" class="btn lime" data-pa-refresh-services ${miniTestView() ? 'disabled title="Disabled in main-admin mini test view"' : ''}>Refresh services</button>
        <p class="muted">${data.total} services${mini ? '' : ' — wholesale is what your wallet pays, sell is your customer price (panel markup)'}. Hide removes a service from <b>this panel only</b> — main PoloViral and other panels keep selling it.</p>
        <div class="row"><input id="paSvcSearch" class="grow" placeholder="Search services…" value="${esc(svcSearch)}">
        <button type="button" class="btn small" id="paSvcGo">Search</button></div>
        <div class="pa-svc-list">${services.map((sv) => `<div class="pa-svc-row">
          <div class="pa-svc-main"><div class="pa-svc-name" data-no-i18n>${esc(sv.name)}</div>
          <div class="pa-svc-meta muted">${serviceStatusHtml(sv)}<br>${mini?'':`Wholesale $${(sv.wholesaleMicro/1e6).toFixed(4)}/1k · You sell $${(sv.sellMicro/1e6).toFixed(4)}/1k · `}Min ${sv.min} – Max ${sv.max}</div></div>
          <button type="button" class="btn small${sv.hiddenOnPanel ? ' lime' : ''}" data-pa-svc-hide="${sv.id}" data-hidden="${sv.hiddenOnPanel ? '1' : '0'}"${miniTestView() ? ' disabled title="Disabled in main-admin mini test view"' : sv.active ? '' : ' disabled title="Service is unavailable — it cannot be shown or hidden until it is live again"'}>${sv.hiddenOnPanel ? 'Show' : 'Hide'}</button>
        </div>`).join('') || '<p class="muted">No services match.</p>'}</div>
        <div class="row"><button type="button" class="btn small" id="paSvcPrev" ${data.page <= 1 ? 'disabled' : ''}>← Prev</button>
        <span class="muted">Page ${data.page} of ${data.totalPages} — ${data.total} services</span>
        <button type="button" class="btn small" id="paSvcNext" ${data.page >= data.totalPages ? 'disabled' : ''}>Next →</button></div></div>`;
      wirePanelRefresh(body);
      const goSvc = () => { svcSearch = document.getElementById('paSvcSearch').value.trim(); svcPage = 1; drawSvc(); };
      document.getElementById('paSvcGo').onclick = goSvc;
      document.getElementById('paSvcSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') goSvc(); });
      document.getElementById('paSvcPrev').onclick = () => { if (svcPage > 1) { svcPage--; drawSvc(); } };
      document.getElementById('paSvcNext').onclick = () => { svcPage++; drawSvc(); };
      body.querySelectorAll('[data-pa-svc-hide]').forEach((b) => b.onclick = async () => {
        b.disabled = true;
        try {
          const r = await pa('/api/panel-admin/services/hide', { method: 'POST',
            body: { serviceId: Number(b.dataset.paSvcHide), hidden: b.dataset.hidden !== '1' } });
          toast(r.hiddenOnPanel ? 'Hidden on this panel only' : 'Shown on this panel again');
          drawSvc();
        } catch (e) { toast(e.message, true); b.disabled = false; }
      });
    };
    await drawSvc();
  }
  if (tab === 'profit') {
    let pf;
    try { pf = await paGet('/api/panel-admin/profit'); }
    catch (e) { body.innerHTML = `<div class="card"><h3>Profit</h3><p class="status-Cancelled">${esc(e.message)}</p></div>`; pf = null; }
    if (pf) body.innerHTML = `<div class="card"><h3>Profit</h3>
      <p class="muted">Paid orders on this panel, in Kenyan Shillings (KSh). Revenue is what your customers paid (net of refunds); wholesale is what your PoloViral wallet paid; profit is the difference.</p>
      <div class="kv"><span>Paid orders</span><b>${pf.orders}</b></div>
      <div class="kv"><span>Revenue</span><b>${esc(pf.revenue)}</b></div>
      <div class="kv"><span>Wholesale cost</span><span>${esc(pf.wholesale)}</span></div>
      <div class="kv"><span>Your profit</span><b>${esc(pf.profit)}</b></div>
      <div class="row" style="margin-top:10px"><button type="button" class="btn small" data-patab="orders">See orders</button>
      <button type="button" class="btn small lime" data-patab="topup">Top up wholesale wallet</button></div></div>`;
    body.querySelectorAll('[data-patab]').forEach((b) => b.onclick = () => viewPanelAdmin('', b.dataset.patab));
  }
  if (tab === 'gateways') {
    const g = await paGet('/api/panel-admin/gateways');
    body.innerHTML = `<div class="card"><h3>Your payment processors</h3>
      <p class="muted">Connect your own processors — your customers pay you directly. Paystack, Flutterwave, pawaPay and Heleket Crypto credit automatically; others are approved by you in Deposits. Keys are stored only for your panel and shown masked.</p>
      <p class="muted">Webhooks — Paystack: <code>${esc(g.webhookUrls.paystack)}</code><br>Flutterwave: <code>${esc(g.webhookUrls.flutterwave)}</code><br>pawaPay callback: <code>${esc(g.webhookUrls.pawapay)}</code><br>Heleket callback (sent per invoice): <code>${esc(g.webhookUrls.heleket || '')}</code></p>
      ${g.gateways.length ? g.gateways.map((x) => `<div class="kv"><span>${esc(x.country)} · ${esc(x.method)} ${x.complete?'<b style="color:var(--lime)">connected</b>':'<b class="status-Pending">incomplete</b>'}<br><small class="muted">${Object.entries(x.keys || {}).map(([k,v]) => `${esc(k)}: ${esc(v)}`).join(' · ')}</small>${x.warning?`<br><small class="status-Cancelled">${esc(x.warning)}</small>`:''}</span>
        <button class="btn small danger" data-gw-remove="${esc(x.country)}|${esc(x.method)}" data-gw-proc="${esc(x.processorId || '')}" data-gw-variant="${esc(x.variantId || '')}">Remove</button></div>`).join('') : '<p class="muted">No processors connected yet.</p>'}
      <h4>Connect or re-edit a processor</h4>
      <p class="muted">You can change keys anytime: pick the same country + processor, type the new keys and save — blank fields keep the saved value. Remove disconnects it completely.</p>
      <label>Country (or GLOBAL for pawaPay / Flutterwave / Paystack / Heleket Crypto aggregators)</label>
      <select id="gwCountry"><option value="GLOBAL">GLOBAL aggregator</option>
      ${(CONFIG.countries||[]).map((c) => `<option value="${c.code}">${esc(c.name)} (${c.code})</option>`).join('')}</select>
      <label>Processor</label><select id="gwProc">${g.gatewayProcessors.map((pr) => `<option value="${pr.id}">${esc(pr.name)}</option>`).join('')}</select>
      <div id="gwFields"></div>
      <button class="btn lime" id="gwSave">Save processor keys</button></div>`;
    const drawFields = () => {
      const pr = g.gatewayProcessors.find((x) => x.id === document.getElementById('gwProc').value);
      document.getElementById('gwFields').innerHTML = (pr.fields || []).map((f) =>
        `<label>${esc(f.label)} (blank keeps the saved value)</label><input data-gwkey="${esc(f.key)}" type="password" autocomplete="off" placeholder="${esc(f.hint || '')}">
        <label style="font-weight:normal"><input type="checkbox" data-gwclear="${esc(f.key)}" style="width:auto"> Clear saved ${esc(f.label)}</label>`).join('');
    };
    document.getElementById('gwProc').onchange = drawFields; drawFields();
    document.getElementById('gwSave').onclick = async () => {
      const keys = {}; body.querySelectorAll('[data-gwkey]').forEach((i) => { if (i.value.trim()) keys[i.dataset.gwkey] = i.value.trim(); });
      const clearKeys = [...body.querySelectorAll('[data-gwclear]')].filter((c) => c.checked && !keys[c.dataset.gwclear]).map((c) => c.dataset.gwclear);
      if (!Object.keys(keys).length && !clearKeys.length) { toast('Type a new key, or tick Clear for a saved field — blank fields keep their saved values', true); return; }
      try { const r = await pa('/api/panel-admin/gateways',{method:'POST',body:{country:document.getElementById('gwCountry').value,
        processorId:document.getElementById('gwProc').value,keys,clearKeys}});
        toast(r.complete ? 'Processor connected' : 'Saved — more fields needed before customers can pay', !r.complete);
        if (r.warning) toast(r.warning, true);
        viewPanelAdmin('','gateways'); } catch(e){ toast(e.message,true); } };
    body.querySelectorAll('[data-gw-remove]').forEach((b) => b.onclick = async () => {
      const [country, method] = b.dataset.gwRemove.split('|');
      const pr = g.gatewayProcessors.find((x) => x.id === b.dataset.gwProc)
        || g.gatewayProcessors.find((x) => x.name === method);
      if (!pr) { toast('Unknown processor', true); return; }
      if (!confirm(`Remove ${method} (${country}) from your panel? Customers will no longer see it.`)) return;
      try { await pa('/api/panel-admin/gateways',{method:'POST',body:{country,processorId:pr.id,variant:b.dataset.gwVariant||undefined,method,remove:true}});
        toast('Processor removed'); viewPanelAdmin('','gateways'); }
      catch(e){ toast(e.message,true); } });
  }
  if (tab === 'topup') {
    // Owner top-up: he is a normal PoloViral user, not a customer of
    // his own panel — PoloViral's main payment methods, credited to
    // his wholesale wallet. His customers' deposits stay in Deposits.
    const w = await paGet('/api/panel-admin/wallet-topup');
    const methods = w.paymentMethods || [];
    body.innerHTML = `<div class="card" data-panel-section="wallet-topup"><h3>Top up your PoloViral wallet</h3>
      <p class="muted">This pays <b>wholesale</b> for your customers' orders. You pay through <b>PoloViral's</b> payment methods — not your panel's processors (your customers pay you through those, in Deposits). Current wholesale wallet: <b>${esc(w.balance)}</b>.</p>
      ${methods.length ? `
      <label for="paDepAmt">Amount (${esc(w.currency)})</label><input id="paDepAmt" type="number" min="0.01" step="0.01">
      <label for="paDepEmail">Email for payment receipt &amp; recovery</label>
      <input id="paDepEmail" type="email" autocomplete="email" placeholder="you@email.com" value="${ME ? esc(ME.email) : ''}">
      <label for="paDepMethod">Payment method (PoloViral)</label><select id="paDepMethod">${methods.map((m) => `<option>${esc(m.method)}</option>`).join('')}</select>
      <p class="muted">${w.instantAvailable ? 'Instant methods redirect you to pay and credit your PoloViral wallet automatically once the payment succeeds. Other methods are credited after PoloViral admin approval.' : 'Pay using the chosen method; your PoloViral wallet is credited once payment is confirmed by the PoloViral admin.'}</p>
      <button type="button" class="btn lime" id="paDepGo">Add funds</button>`
      : '<p class="muted">No PoloViral payment methods available yet for your country — please contact PoloViral support to top up.</p>'}
      ${w.deposits && w.deposits.length ? `<h4>Your PoloViral wallet top-ups</h4>${w.deposits.map((d) => `<div class="kv"><span>${esc(d.display_amount)} ${esc(d.currency)} · ${esc(d.method)}${d.reference ? ` · ${esc(d.reference)}` : ''}</span><span>${esc(d.status)}${(d.provider === 'paystack' || d.provider === 'flutterwave' || d.provider === 'pawapay' || d.provider === 'heleket') && d.status === 'pending' ? ` <button class="btn small" data-pa-check-deposit="${esc(d.reference)}">Check status</button>` : ''}</span></div>`).join('')}` : ''}
      </div>`;
    const amtEl = document.getElementById('paDepAmt');
    const methodEl = document.getElementById('paDepMethod');
    const goBtn = document.getElementById('paDepGo');
    const drawGo = () => {
      if (!amtEl || !methodEl || !goBtn) return;
      const amount = Number(amtEl.value) || 0;
      const instantMethod = methods.find((m) => m.method === methodEl.value && m.instant);
      let minor = Math.round(amount * 100);
      if (instantMethod && instantMethod.processorId === 'flutterwave'
        && (CONFIG.flutterwaveZeroDecimal || []).includes(w.currency))
        minor = Math.round(minor / 100) * 100;
      const isHeleket = instantMethod && instantMethod.processorId === 'heleket';
      const usdMinor = isHeleket ? Math.round((amount / (w.fxRate || 1)) * 100) : minor;
      const display = isHeleket ? minorDisplay('USD', usdMinor) : minorDisplay(w.currency, minor);
      const minMinor = instantMethod ? checkoutMinMinor(instantMethod.processorId, isHeleket ? 'USD' : w.currency) : 0;
      if (instantMethod && minor > 0 && (isHeleket ? usdMinor : minor) < minMinor) {
        goBtn.disabled = true;
        goBtn.textContent = `Too small for ${methodEl.value} — minimum ${minorDisplay(isHeleket ? 'USD' : w.currency, minMinor)}`;
        return;
      }
      goBtn.disabled = !(minor > 0);
      goBtn.textContent = instantMethod ? `Continue to ${methodEl.value} — ${display}` : `Request top-up — ${display}`;
    };
    if (amtEl && methodEl) { amtEl.oninput = drawGo; methodEl.onchange = drawGo; drawGo(); }
    if (goBtn) goBtn.onclick = async () => {
      if (goBtn.disabled) return;
      goBtn.disabled = true;
      try {
        const r = await pa('/api/panel-admin/wallet-topup/deposit', { method: 'POST', body: {
          amount: Number(amtEl.value), currency: w.currency, method: methodEl.value,
          email: document.getElementById('paDepEmail').value } });
        if (r.redirectUrl) { toast(r.message || 'Redirecting to checkout…'); location.href = r.redirectUrl; return; }
        toast(r.message); viewPanelAdmin('', 'topup');
      } catch (e) { toast(e.message, true); goBtn.disabled = false; drawGo(); }
    };
    body.querySelectorAll('[data-pa-check-deposit]').forEach((b) => b.onclick = async () => {
      b.disabled = true;
      try { const r = await pa('/api/panel-admin/wallet-topup/deposit/check', { method: 'POST', body: { reference: b.dataset.paCheckDeposit } });
        toast(r.message || `Deposit status: ${r.status}`, r.status === 'rejected'); viewPanelAdmin('', 'topup');
      } catch (e) { toast(e.message, true); b.disabled = false; }
    });
  }
  if (tab === 'deposits') {
    const { deposits } = await paGet('/api/panel-admin/deposits');
    body.innerHTML = `<div class="card"><h3>Deposits</h3>
      ${deposits.length ? deposits.map((d) => `<div class="kv"><span>${esc(d.user_email)} · ${esc(d.display_amount)} ${esc(d.currency)} · ${esc(d.method)}</span>
        <span>${esc(d.status)} ${d.status==='pending' ? `<button class="btn small lime" data-dep-ok="${d.id}">Approve</button>
        <button class="btn small danger" data-dep-no="${d.id}">Reject</button>` : ''}</span></div>`).join('')
      : '<p class="muted">No deposits yet.</p>'}</div>`;
    body.querySelectorAll('[data-dep-ok],[data-dep-no]').forEach((b) => b.onclick = async () => {
      try { await pa('/api/panel-admin/deposits/decide',{method:'POST',body:{depositId:Number(b.dataset.depOk||b.dataset.depNo),approve:!!b.dataset.depOk}});
        viewPanelAdmin('','deposits'); } catch(e){ toast(e.message,true); } });
  }
  if (tab === 'tickets') {
    const { tickets } = await paGet('/api/panel-admin/tickets');
    body.innerHTML = `<div class="card"><h3>Support tickets</h3>
      ${tickets.length ? tickets.map((t) => `<div class="card"><h4>#${t.id} ${esc(t.subject)} <span class="pill">${esc(t.status)}</span></h4>
        ${t.messages.map((m) => `<p><b>${esc(m.author)}:</b> ${esc(m.body)}</p>`).join('')}
        <div class="row"><input class="grow" id="paTk${t.id}" placeholder="Reply…">
        <button class="btn small lime" data-pa-tk="${t.id}">Send</button></div></div>`).join('')
      : '<p class="muted">No tickets yet.</p>'}</div>`;
    body.querySelectorAll('[data-pa-tk]').forEach((b) => b.onclick = async () => {
      try { await pa('/api/panel-admin/tickets/reply',{method:'POST',body:{ticketId:Number(b.dataset.paTk),message:document.getElementById('paTk'+b.dataset.paTk).value}});
        viewPanelAdmin('','tickets'); } catch(e){ toast(e.message,true); } });
  }
  if (tab === 'employees') {
    const testPanelMini = (userId, email) => enterMiniTestView(
      () => pa('/api/panel-admin/employees', { method: 'POST', body: { action: 'test-login-as', userId } }), email);
    const drawEmployees = async () => {
      const { employees, canTestMini } = await paGet('/api/panel-admin/employees');
      const list = document.getElementById('paEmpList');
      if (!list) return;
      list.innerHTML = employees.length ? `<div class="clean-list">${employees.map((u) => `<div class="clean-row">${userHead(u)}<div class="clean-body hidden">
        ${u.name ? `<div class="kv"><span>Name</span><span>${esc(u.name)}</span></div>` : ''}
        <div class="kv"><span>Presence</span><span>${presenceHtml(u)}</span></div>
        <div class="kv"><span>Status</span><span>${employeeStatusLabel(u)}</span></div>
        ${u.signIn ? `<div class="kv"><span>Sign-in address</span><small class="muted" style="word-break:break-all" data-no-i18n>${esc(u.signIn.signInUrl)}</small></div>` : ''}
        <div class="row" style="margin-top:8px">
          ${u.canTest ? `<button class="btn small lime" data-pa-emp-test="${u.id}" data-pa-emp-email="${esc(u.email)}">Log in as mini admin (test)</button>` : ''}
          ${u.signIn ? `<button class="btn small" data-pa-emp-copy="${u.id}">Copy sign-in details</button>
          <a class="btn small" href="${esc(u.signIn.signInUrl)}" target="_blank" rel="noopener noreferrer">Open sign-in page</a>` : ''}
          <button class="btn small" data-emp-reset="${u.id}">New temp password</button>
          <button class="btn small" data-emp-dis="${u.id}" data-d="${u.staffDisabled?0:1}">${u.staffDisabled?'Enable':'Disable'}</button>
          <button class="btn small danger" data-emp-rev="${u.id}">Revoke</button>
        </div>
      </div></div>`).join('')}</div>`
        : '<p class="muted">No mini admins yet.</p>';
      wireCleanRows(list);
      list.querySelectorAll('[data-pa-emp-test]').forEach((b) => b.onclick = () => testPanelMini(Number(b.dataset.paEmpTest), b.dataset.paEmpEmail));
      list.querySelectorAll('[data-pa-emp-copy]').forEach((b) => b.onclick = () => {
        const u = employees.find((x) => x.id === Number(b.dataset.paEmpCopy));
        if (u && u.signIn) copyWithToast(u.signIn.copyText || u.signIn.signInUrl, 'Sign-in details copied', 'sign-in details');
      });
      list.querySelectorAll('[data-emp-reset],[data-emp-dis],[data-emp-rev]').forEach((b) => b.onclick = async () => {
        const action = b.dataset.empReset ? 'reset' : b.dataset.empDis ? 'disable' : 'revoke';
        if (action === 'reset' && !confirm('Issue a new temporary password? Their current sessions end and they must change it at next sign-in.')) return;
        if (action === 'revoke' && !confirm('Revoke mini admin access? This account becomes a plain customer of this panel again and its sessions end.')) return;
        try {
          const r = await pa('/api/panel-admin/employees',{method:'POST',body:{action,userId:Number(b.dataset.empReset||b.dataset.empDis||b.dataset.empRev),disabled:b.dataset.d==='1'}});
          if (r.tempPassword) showSignIn(r);
          await drawEmployees();
        } catch(e){ toast(e.message,true); }
      });
      watchPresence(body, () => paGet('/api/panel-admin/employees'), 'paEmpList');
      return canTestMini;
    };
    const showSignIn = (r) => {
      const box = document.getElementById('paEmpTemp');
      box.innerHTML = employeeSignInCardHtml(r, {
        canTest: !!(r.employee && r.employee.canTest),
        userId: (r.employee && r.employee.id) || r.employeeId,
      });
      wireEmployeeSignInCard(box, r, testPanelMini);
      box.scrollIntoView({ behavior: 'smooth', block: 'center' });
    };
    body.innerHTML = `<div class="card"><h3>Your mini admins</h3>
      <p class="muted">Employees see Services, Users (balances visible, no add/remove funds; exact payment-email retrieve and temporary-password reset help for your customers) and Orders only — no prices, processors, profit or wholesale wallet. They can log in as a customer to place wallet orders. Add, reset password, disable/enable or revoke anytime — a revoked mini can be re-added later with the same email.</p>
      <p class="muted"><b>How your mini admin signs in:</b> give them the sign-in address, email and temporary password shown after creation/reset. They open that address (private window if you are signed in on the same browser), sign in, and choose a new password before the mini panel opens. Employee credentials work only on this panel. Only the main PoloViral admin can use the view-only test entry.</p>
      <div class="row"><input id="paEmpName" class="grow" placeholder="Employee name">
      <input id="paEmpEmail" type="email" class="grow" placeholder="Employee email">
      <button class="btn lime" id="paEmpGo">Create mini admin</button></div><div id="paEmpTemp"></div><div id="paEmpList"></div></div>`;
    document.getElementById('paEmpGo').onclick = async () => {
      try {
        const r = await pa('/api/panel-admin/employees',{method:'POST',body:{name:document.getElementById('paEmpName').value,email:document.getElementById('paEmpEmail').value}});
        showSignIn(r);
        await drawEmployees();
      } catch(e){ toast(e.message,true); }
    };
    await drawEmployees();
  }
  if (tab === 'domain') {
    const d = ov.domain;
    body.innerHTML = `<div class="card"><h3>Connect your domain</h3>
      ${d.domain ? `<div class="kv"><span>Domain</span><b>${esc(d.domain)}</b></div>
        <div class="kv"><span>Status</span><b>${d.verified ? 'Active' : 'Pending propagation'}</b></div>
        <h4>Set these nameservers at your registrar</h4>
        <div class="kv"><span>NS1</span><code>${esc(d.nameservers[0])}</code></div>
        <div class="kv"><span>NS2</span><code>${esc(d.nameservers[1])}</code></div>
        ${d.instructions.map((x) => `<p class="muted">${esc(x)}</p>`).join('')}
        <div class="row"><button class="btn lime" id="domVerify">Verify now</button>
        <button class="btn danger" id="domRemove">Remove domain</button></div><div id="domOut"></div>
        <h4>Change to a different domain</h4>
        <p class="muted">You can re-edit this anytime — changing replaces the domain above and it must verify again with the same NS1/NS2 at the new registrar.</p>
        <label>New domain</label><input id="domInput" placeholder="newpanel.com">
        <button class="btn lime" id="domAdd">Change domain</button>`
      : `<p class="muted">Enter your domain, then set NS1/NS2 at your registrar (SocPanel style). Activation is automatic once delegation propagates.</p>
        <label>Your domain</label><input id="domInput" placeholder="yourpanel.com">
        <button class="btn lime" id="domAdd">Connect domain</button>`}
      </div>`;
    const add = document.getElementById('domAdd');
    if (add) add.onclick = async () => {
      try { await pa('/api/panel-admin/domain',{method:'POST',body:{domain:document.getElementById('domInput').value}});
        toast('Domain saved — set the nameservers at your registrar, then verify'); viewPanelAdmin('','domain'); } catch(e){ toast(e.message,true); } };
    const ver = document.getElementById('domVerify');
    if (ver) ver.onclick = async () => {
      try { const r = await pa('/api/panel-admin/domain',{method:'POST',body:{verify:true}});
        document.getElementById('domOut').innerHTML = `<p class="${r.verified?'':'status-Pending'}">${r.verified
          ? `Verified via ${esc(r.method)} — your domain is active.`
          : `Not delegated yet. Seen: ${esc((r.seenNameservers||[]).join(', ') || 'none')} — wait for propagation and verify again.`}</p>`;
        if (r.verified) setTimeout(() => viewPanelAdmin('','domain'), 1200);
      } catch(e){ toast(e.message,true); } };
    const rem = document.getElementById('domRemove');
    if (rem) rem.onclick = async () => {
      if (!confirm('Remove this domain from your panel?')) return;
      try { await pa('/api/panel-admin/domain',{method:'POST',body:{remove:true}}); viewPanelAdmin('','domain'); } catch(e){ toast(e.message,true); } };
  }
  if (tab === 'branding' || tab === 'settings') {
    const cm = await paGet('/api/panel-admin/country-markups').catch(() => ({ markups: [] }));
    body.innerHTML = tab === 'branding' ? `<div class="card"><h3>Branding</h3>
      <p class="muted">Edit anytime — name, logo text, colours and logo image can be changed as often as you like; saving again replaces the old values.</p>
      <label>Panel name</label><input id="psName" value="${esc(ov.panel.name)}">
      <label>Logo text</label><input id="psLogoText" value="${esc(ov.panel.logoText)}">
      <div class="row"><span><label>Primary colour</label><input id="psPrimary" type="color" value="${esc(ov.panel.colorPrimary)}"></span>
      <span><label>Accent colour</label><input id="psAccent" type="color" value="${esc(ov.panel.colorAccent)}"></span></div>
      <button class="btn lime" id="psSave">Save branding</button>
      <h4>Logo image</h4>
      ${ov.panel.logoUrl ? `<img src="${esc(ov.panel.logoUrl)}" style="width:72px;height:72px;object-fit:cover;border-radius:14px" alt="Panel logo">` : '<p class="muted">No logo image yet — logo text is used.</p>'}
      <div class="row"><input type="file" id="psLogoFile" accept="image/png,image/jpeg,image/webp,image/svg+xml">
      <button class="btn" id="psLogoUp">Upload / replace logo</button>
      ${ov.panel.logoUrl ? '<button class="btn danger" id="psLogoRm">Remove logo</button>' : ''}</div>
      <p class="muted">PNG, JPG, WebP or SVG, under 512 KB. Used in header, login and favicon.</p></div>`
    : `<div class="card"><h3>Panel settings</h3>
      <p class="muted">Edit anytime — markup, referral and support contacts can be changed as often as you like; new prices apply to new orders.</p>
      <p class="muted"><b>Google sign-in: ${CONFIG.googleEnabled ? '<span style="color:var(--lime)">ENABLED</span>' : '<span class="status-Pending">NOT SET UP YET</span>'}</b> — this panel inherits PoloViral's shared Google setup; there are no per-panel Google fields to fill in. ${CONFIG.googleEnabled ? 'Continue with Google is live on this panel and accounts stay scoped to this panel.' : 'When the main admin enables it on PoloViral, Continue with Google appears here automatically.'}</p>
      <div class="row"><span><label>Your markup %</label><input id="psMarkup" type="number" value="${ov.panel.markupPct}"></span>
      <span><label>Referral %</label><input id="psReferral" type="number" value="${ov.panel.referralPercent||0}"></span></div>
      <label>WhatsApp country (used when your number starts with 0)</label>
      <select id="psWaCountry">${whatsappCountryOptions(ov.panel.whatsappCountry || 'KE')}</select>
      <label>WhatsApp support — number, @username or wa.me link (blank = off)</label>
      <input id="psWa" value="${esc(ov.panel.whatsappSupport || '')}" placeholder="0712… or @yourname">
      <div class="kv"><span>Your customers will be sent to</span><span id="psWaPreview" style="word-break:break-all"></span></div>
      <label>Telegram support — @username or t.me link (blank = off)</label>
      <input id="psTg" value="${esc(ov.panel.telegramUsername || '')}" placeholder="@yourname or https://t.me/yourname">
      <p class="muted">Your customers see floating WhatsApp/Telegram buttons, support-page and checkout buttons, and per-order buttons — only for channels you fill in. Leave blank to hide that channel. Your panel only ever shows YOUR contacts — never the main panel owner's.</p>
      <button class="btn lime" id="psSave">Save settings</button>
      <h4>Per-country markup %</h4>
      ${cm.markups.map((m) => `<div class="kv"><span>${esc(m.country)}</span><span>${m.markup_pct}%</span></div>`).join('') || '<p class="muted">None — global markup applies.</p>'}
      <div class="row"><select id="psCountry">${(CONFIG.countries||[]).map((c) => `<option value="${c.code}">${esc(c.name)}</option>`).join('')}</select>
      <input id="psCountryPct" type="number" placeholder="%" style="width:90px">
      <button class="btn" id="psCountrySave">Set</button><button class="btn" id="psCountryClear">Clear</button></div>
      </div>`;
    document.getElementById('psSave').onclick = async () => {
      const val = (id) => { const el = document.getElementById(id); return el ? el.value : undefined; };
      const payload = tab === 'branding'
        ? { name: val('psName'), logoText: val('psLogoText'), colorPrimary: val('psPrimary'), colorAccent: val('psAccent') }
        : { markupPct: Number(val('psMarkup')), referralPct: Number(val('psReferral')),
            whatsappSupport: val('psWa'), whatsappCountry: val('psWaCountry'), telegramUsername: val('psTg') };
      try { await pa('/api/panel-admin/settings',{method:'POST',body:payload});
        toast(tab === 'branding' ? 'Branding saved' : 'Settings saved'); await refreshConfig().catch(()=>{}); viewPanelAdmin('',tab); } catch(e){ toast(e.message,true); } };
    const psWaEl = document.getElementById('psWa');
    const psWaCountryEl = document.getElementById('psWaCountry');
    if (psWaEl && psWaCountryEl) {
      const psWaPreview = () => {
        const el = document.getElementById('psWaPreview');
        const opt = psWaCountryEl.selectedOptions[0];
        const r = whatsappPreviewText(psWaEl.value, opt ? opt.dataset.callingCode : '');
        el.textContent = r.text;
        el.style.color = r.ok === null ? 'var(--muted)' : r.ok ? 'var(--lime)' : 'var(--red)';
      };
      psWaEl.oninput = psWaPreview;
      psWaCountryEl.onchange = psWaPreview;
      psWaPreview();
    }
    const logoUp = document.getElementById('psLogoUp');
    if (logoUp) logoUp.onclick = () => {
      const f = document.getElementById('psLogoFile').files[0];
      if (!f) { toast('Choose a logo file first', true); return; }
      if (f.size > 512*1024) { toast('Logo must be under 512 KB', true); return; }
      const reader = new FileReader();
      reader.onload = async () => {
        try { await pa('/api/panel-admin/logo',{method:'POST',body:{dataUrl:reader.result}});
          toast('Logo updated'); await refreshConfig().catch(()=>{}); viewPanelAdmin('','branding'); }
        catch(e){ toast(e.message,true); } };
      reader.readAsDataURL(f); };
    const rm = document.getElementById('psLogoRm');
    if (rm) rm.onclick = async () => { await pa('/api/panel-admin/logo',{method:'POST',body:{remove:true}}); viewPanelAdmin('','branding'); };
    const saveCountry = async (clear) => {
      try { await pa('/api/panel-admin/country-markups',{method:'POST',body:{country:document.getElementById('psCountry').value,
        markupPct: clear ? null : Number(document.getElementById('psCountryPct').value)}});
        toast('Country markup saved'); viewPanelAdmin('','settings'); } catch(e){ toast(e.message,true); } };
    const cs = document.getElementById('psCountrySave'); if (cs) cs.onclick = () => saveCountry(false);
    const cc = document.getElementById('psCountryClear'); if (cc) cc.onclick = () => saveCountry(true);
  }
}

// ---------------- Router ----------------
async function refreshConfig() { CONFIG = await api('/api/config'); applyPanelBranding(); syncPreferenceScope(); fillCountries(); syncWaFloat(); renderSidebar(); syncResellerTopLink(); }
// A failed view must never leave a stuck/blank page with no way out:
// show an honest recovery card; the left rail (outside #app) stays.
function showRouteError(e) {
  renderPrimaryRail();
  app.innerHTML = `<div class="card" style="text-align:center;padding:30px 18px">
    <h2>This page could not load</h2>
    <p class="muted">${esc((e && e.message) || 'Check your connection and try again.')} Your account, wallet and orders are safe.</p>
    <div class="row" style="justify-content:center"><button class="btn lime" id="routeRetry">Try again</button>
    <a class="btn" href="${signedInHomeHash()}">Go home</a></div></div>`;
  const b = document.getElementById('routeRetry');
  if (b) b.onclick = () => route();
}
function guardView(p) { Promise.resolve(p).catch(showRouteError); }
function route() {
  if (catPopSuppress && catPopSuppress === location.hash) { catPopSuppress = ''; return; }
  hideStickyBar();
  document.body.classList.remove('order-checkout-open');
  document.body.classList.remove('auth-screen');
  lastRenderedCatStep = null;
  syncWaFloat();
  renderSidebar();
  document.body.classList.remove('sidebar-open');
  if (proofTimer && (accountSession() || (location.hash.split('?')[0] || '#/') !== '#/')) { clearInterval(proofTimer); proofTimer = null; }
  const h = location.hash.split('?')[0] || '#/';
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  syncPreferenceScope();
  if (browsingAsGuest()) {
    if (params.get('order') || params.get('code')) window.__guestTrackFlow = true;
    else if (h === '#/login' || h === '#/signup' || h === '#/forgot') { window.__guestOrderFlow = false; window.__guestTrackFlow = false; }
    renderPrimaryRail();
  }
  catState = { platform: null, category: null, service: null, data: null };
  if (h === '#/' || h === '#' || h === '#/order') {
    const sel = catSelFromHash();
    catState.platform = sel.platform; catState.category = sel.category; catState.service = sel.service;
  }
  if (h === '#/google-handoff') { guardView(viewGoogleHandoff()); return; }
  if (ME && ME.mustChangePassword && !miniTestView() && !accountSession()) { viewPreviewAuthNotice(); return; }
  if (accountSession() && ME.mustChangePassword && !miniTestView()) { guardView(viewChangeTempPassword()); return; }
  try {
    if (ME && resellerCtaVisible() && localStorage.getItem('pv_reseller_intent') === '1'
        && h !== '#/dashboard' && h !== '#/panel-admin') {
      localStorage.removeItem('pv_reseller_intent');
      history.replaceState(null, '', resellerHref());
      route();
      return;
    }
    if (ME && h === '#/dashboard' && params.get('tab') === 'panel')
      localStorage.removeItem('pv_reseller_intent');
  } catch (_) {}
  if (identityTransition && (h === '#/dashboard' || h === '#/panel-admin' || h === '#/order')) {
    // Entering login-as on a slow link: identity not yet confirmed.
    // Hold here instead of letting stale admin identity bounce the
    // new session back to Admin (website login-as regression).
    app.innerHTML = '<div class="card"><h3>Opening account view…</h3><p class="muted">Confirming the account switch on your connection.</p></div>';
    return;
  }
  if (isMainAdminPersona() && (h === '#/dashboard' || h === '#/order' || h === '#/login' || h === '#/signup' || h === '#/forgot')) {
    // Proper admin sections only: customer dashboard, New-order
    // services and auth screens never render for the main admin.
    history.replaceState(null, '', '#/admin');
    guardView(viewAdmin());
    return;
  }
  if (accountSession() && ME.role === 'mini_admin' && h !== '#/admin') {
    history.replaceState(null, '', '#/admin');
    guardView(viewAdmin());
    return;
  }
  if (accountSession() && ME.role === 'tenant_mini_admin' && h !== '#/panel-admin') {
    history.replaceState(null, '', '#/panel-admin');
    guardView(viewPanelAdmin());
    return;
  }
  // Back hierarchy on a child panel (owner's words): checkout ->
  // user interface -> child panel admin -> PoloViral panel as the
  // user. Browser/phone Back from the tenant user interface lands
  // on the main-panel entry below it (dashboard/admin/panel-admin
  // hash on the main path) while the session is still the viewed
  // tenant user: that is the step back to the child panel, so end
  // login-as one level and push the child panel admin above the
  // PoloViral entry — the next Back lands on PoloViral as Gregory.
  if (ME && ME.impersonated && ME.panelId && ME.panelSlug && !PANEL_SLUG && !panelBrand()
      && (h === '#/dashboard' || h === '#/admin' || h === '#/panel-admin')
      && impersonatedActorRole() !== 'tenant_mini_admin') {
    guardView(openAdminFromLoginAs(
      `#/panel-admin?slug=${encodeURIComponent(ME.panelSlug)}`, { pushHistory: true }));
    return;
  }
  const loginAsDest = loginAsAdminDest(h, params);
  if (loginAsDest) {
    // Admin/Return tapped, or browser/phone Back landed on the
    // admin level: go straight to the actor's admin (ending the
    // customer view one level), never a locked page and never a
    // bounce back into the user view. This must run before the
    // mini login-as restriction below, which otherwise bounces
    // Admin taps back to Orders.
    guardView(openAdminFromLoginAs(loginAsDest,
      { pushHistory: params.get('return') !== '1' }));
    return;
  }
  if (ME && ME.impersonated && ['#/', '#', '#/order', '#/dashboard'].includes(h)) {
    // A viewed account belongs to exactly one context. If browser
    // Back/manual navigation lands it on the wrong path, move to its
    // own context instead of treating it as a foreign guest session.
    if (ME.panelId && ME.panelSlug && !PANEL_SLUG && !panelBrand()) {
      location.href = `/panel/${encodeURIComponent(ME.panelSlug)}/${h === '#/' || h === '#' ? '#/dashboard' : location.hash}`;
      return;
    }
    if (!ME.panelId && (PANEL_SLUG || panelBrand())) {
      location.href = `/${h === '#/' || h === '#' ? '#/dashboard' : location.hash}`;
      return;
    }
  }
  if (impersonatedByMini() && h !== '#/order' && h !== '#/dashboard') {
    history.replaceState(null, '', '#/dashboard?tab=orders');
    guardView(viewDashboard('orders'));
    return;
  }
  if (impersonatedByMini() && h === '#/dashboard' && params.get('tab') && params.get('tab') !== 'orders') {
    history.replaceState(null, '', '#/dashboard?tab=orders');
    guardView(viewDashboard('orders'));
    return;
  }
  const preview = shopPreview();
  if (preview && (h === '#/dashboard' || h === '#/order') && !params.get('preview')) {
    // Stale tenant-user history entries below an explicit Return
    // from deep in checkout: Back from child panel admin should
    // continue to PoloViral as the user, not replay the viewed
    // user's services/dashboard as a foreign preview.
    let skip = '';
    try { skip = sessionStorage.getItem('pvSkipStaleTenant') || ''; } catch (_) {}
    if (skip && skip === preview.slug) { history.back(); return; }
  }
  if (!PANEL_SLUG && !panelBrand() && (h === '#/dashboard' || h === '#/admin')) {
    try { sessionStorage.removeItem('pvSkipStaleTenant'); } catch (_) {}
  }
  if (preview || foreignPanelSession()) {
    // Shop preview / foreign session: landing + catalogue + track are
    // guest browsing. Dashboard/account routes never render here —
    // Home for the owner is panel admin / main dashboard, reached by
    // the labelled back buttons, not by lighting Home on the shop.
    if (h === '#/dashboard') {
      history.replaceState(null, '', preview ? `#/panel-admin?slug=${encodeURIComponent(preview.slug)}` : '#/');
      route(); return;
    }
    if (h === '#/admin') {
      if (preview && preview.kind === 'admin' && isPathTenant()) { location.href = '/#/admin'; return; }
      history.replaceState(null, '', preview ? `#/panel-admin?slug=${encodeURIComponent(preview.slug)}` : '#/');
      route(); return;
    }
    if (h === '#/login' || h === '#/signup' || h === '#/forgot') { viewPreviewAuthNotice(); return; }
    if (h === '#/order') {
      const q = new URLSearchParams(params); q.delete('preview');
      history.replaceState(null, '', `#/${q.toString() ? `?${q}` : ''}`);
      route(); return;
    }
    if (h === '#/panel-admin' && !preview) {
      history.replaceState(null, '', '#/');
      route(); return;
    }
    if (h !== '#/' && h !== '#' && h !== '#/panel-admin') {
      history.replaceState(null, '', '#/');
      route(); return;
    }
    // Fall through: #/ renders the customer landing with the preview
    // banner; #/panel-admin renders panel admin for the owner/admin.
  }
  if (accountSession() && (h === '#/' || h === '#')) {
    // Signed-in Home is never the guest landing — main-panel and
    // tenant customers/resellers alike go to clean dashboard
    // sections (staff to their admin sections). A checkout return
    // keeps its order/code and lands on dashboard Orders.
    const ord = params.get('order'); const code = params.get('code');
    let dest = signedInHomeHash();
    if ((ord || code) && dest === '#/dashboard') {
      const q = new URLSearchParams({ tab: 'orders' });
      if (ord) q.set('order', ord);
      if (code) q.set('code', code);
      dest = `#/dashboard?${q}`;
    }
    history.replaceState(null, '', dest);
    route();
    return;
  }
  if (h === '#/order') {
    if (browsingAsGuest()) {
      // Guests order from the landing catalogue itself.
      history.replaceState(null, '', `#/${params.toString() ? `?${params}` : ''}`);
      route();
      return;
    }
    guardView(viewHome(true));
  }
  else if (h === '#/' || h === '#') {
    // Guest checkout return lands here: #/?order=success|pending|failed&code=PV-…
    viewHome().then(() => {
      const ord = params.get('order'); const code = params.get('code');
      if (code) { const t = document.getElementById('trackCode'); if (t) { t.value = code; document.getElementById('trackBtn').click(); } }
      if (ord === 'success') { toast(`Payment successful — order ${code || ''} is paid and being processed`); celebrate(); }
      else if (ord === 'pending') toast('Payment is still being confirmed — track your order below or check payment status shortly');
      else if (ord === 'failed') toast('That payment did not complete — you were not charged. Track the order below to retry payment.', true);
    }).catch(showRouteError);
  }
  else if (h === '#/login') guardView(viewLogin());
  else if (h === '#/signup') guardView(viewSignup());
  else if (h === '#/forgot') guardView(viewForgot());
  else if (h === '#/dashboard' && params.get('tab') === 'services') {
    // Legacy services-first dashboard links now open New, where the
    // services/order flow lives.
    history.replaceState(null, '', '#/order');
    route();
  }
  else if (h === '#/dashboard') {
    // Paystack callback return lands here: #/dashboard?tab=wallet&deposit=success|pending|failed
    const tab = DASH_SECTION_IDS.includes(params.get('tab')) ? params.get('tab') : rememberedDashSection();
    viewDashboard(tab).then(() => {
      const dep = params.get('deposit');
      if (dep === 'success') { toast('Payment successful — your wallet has been credited'); celebrate(); }
      else if (dep === 'pending') toast('Payment is still being confirmed — your wallet will be credited automatically once the processor confirms it');
      else if (dep === 'failed') toast('That payment did not complete — no money was credited. You can try again.', true);
      if (dep) refreshMe();
      // Pay-for-this-order checkout return: ?tab=orders&order=success|pending|failed&code=PV-…
      const ord = params.get('order'); const code = params.get('code');
      if (ord === 'success') { toast(`Payment successful — order ${code || ''} is paid and being processed`); celebrate(); }
      else if (ord === 'pending') toast('Payment is still being confirmed — use Check payment status on the order shortly');
      else if (ord === 'failed') toast('That payment did not complete — you were not charged. Use Retry payment on the order to try again.', true);
    }).catch(showRouteError);
  }
  else if (h === '#/admin') guardView(viewAdmin(params.get('tab') || 'overview'));
  else if (h === '#/panel-admin') guardView(viewPanelAdmin(params.get('slug') || '', params.get('tab') || 'overview'));
  else if (ME) { history.replaceState(null, '', signedInHomeHash()); route(); }
  else guardView(viewHome());
}
window.addEventListener('popstate', () => {
  const h = location.hash.split('?')[0] || '#/';
  if ((h !== '#/' && h !== '#' && h !== '#/order') || !document.getElementById('catRoot') || !catState.data) return;
  const sel = catSelFromHash();
  if (catSelKey(sel) === catSelKey(catSel())) return;
  // Step back/forward inside the order flow without a full route
  // reload (which reset the selection and refetched everything).
  catPopSuppress = location.hash;
  const prev = catNavStack[catNavStack.length - 2];
  if (prev && catSelKey(prev) === catSelKey(sel)) catNavStack.pop();
  else if (!catNavStack.length || catSelKey(catNavStack[catNavStack.length - 1]) !== catSelKey(sel)) catNavStack.push(sel);
  catState.platform = sel.platform; catState.category = sel.category; catState.service = sel.service;
  renderCatalogue();
  const root = document.getElementById('catRoot');
  if (root) root.scrollIntoView({ block: 'start' });
});
// Explicit back-level taps replace the current history entry
// instead of pushing a duplicate level above it, so phone Back
// afterwards continues down the hierarchy (child panel ->
// PoloViral as the user) instead of bouncing back up a level.
document.addEventListener('click', (e) => {
  const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
  if (!a) return;
  const href = a.getAttribute('href') || '';
  if (ME && ME.impersonated && href.includes('return=1')) {
    e.preventDefault();
    returnToAdmin(href.replace(/([?&])return=1&?/, '$1').replace(/[?&]$/, ''));
    return;
  }
  if (a.hasAttribute('data-back-poloviral')) {
    e.preventDefault();
    const target = a.href;
    if (new URL(target).pathname !== location.pathname) location.replace(target);
    else { history.replaceState(null, '', new URL(target).hash || '#/dashboard'); route(); }
  }
});
window.addEventListener('hashchange', route);
setupServiceMarquee();
(async () => {
  try {
    await refreshConfig(); await refreshMe(); route(); loadLiveTicker();
  } catch (e) {
    // Never a blank page: honest recovery screen with a retry.
    app.innerHTML = `<div class="card" style="text-align:center;padding:34px 18px">
      <h2>We could not load PoloViral</h2>
      <p class="muted">Check your connection and try again. Your account, wallet and orders are safe.</p>
      <button class="btn lime" id="bootRetry">Try again</button></div>`;
    document.getElementById('bootRetry').onclick = () => location.reload();
  }
})();
