# PoloViral — Standalone SMM Panel

A portable, self-hosted version of the PoloViral SMM panel (followers, likes,
views and engagement, priced per 1,000, multi-provider SMM API v2, wallet,
orders, admin panel). Built to be deployed on a small VPS and served at
**poloviral.com**.

- **Stack:** Node.js + built-in SQLite (`node:sqlite`). **Zero npm dependencies** — nothing to `npm install`.
- **One command to run:** `npm start` (or `node server.js`).
- All secrets (provider API keys, gateway keys, Google secret, SMTP password) are stored **server-side in the database only**, shown masked in admin, and are never in this codebase.

## Requirements

- Node.js **>= 22.5** (for the built-in `node:sqlite`). Install current LTS from nodejs.org or NodeSource.
- A Linux VPS (Oracle Cloud Always Free works; 1–2 GB RAM is enough to start).
- Optional: Nginx or Caddy as a reverse proxy + a domain pointed at the VPS.

## Quick start (local or VPS)

```bash
cd poloviral-standalone
cp .env.example .env        # optional — defaults work without it
npm start                   # listens on http://0.0.0.0:3000
```

Open the site, **create the first account — it automatically becomes the admin**.
Then in **Admin Panel** (pinned stats + swipeable section strip + overview tiles; only the selected section shows — Orders, Users, Mini admins, Retrieve, Services, Support, Child panels, Providers, Aggregators, Gateways, Balances, Profit, Prices, Deposits, WhatsApp/Telegram, Email and Google each on its own):

1. **Providers:** quick-connect Delix Gains / Delix Kenya (or any SMM API v2 panel), paste *your* API key, set the provider's account currency (Delix Kenya = KES, most others = USD), **Test / balance**, then **Import services** — services are auto-placed into Platform → Category. If a provider adds a brand-new network (e.g. Reddit, Kick), its section and categories are created automatically and appear in the customer Choose-social-media grid, priced and orderable immediately — no manual step. Re-importing after the provider drops a network hides those services (and the empty section leaves the grid); an empty provider reply is refused so it can never wipe the catalogue.
2. **Prices & profit %:** default markup is 50% (selling = cost × 1.50). Override globally, **per country** (Admin → Prices → searchable per-country list — e.g. Kenya 20%, Ghana 30%, South Africa 50%; a country left blank inherits the global %, and each row shows its effective % as own vs inherited), per category, or per service. Customers are priced by their country — guests by the country they select, signed-in customers and reseller-API users by their account country — and changing one country's % reprices only that country, live. **Precedence: manual price override > per-service % > per-category % > per-country % > global %** (markup applied once on the USD-base cost; checkout amounts lock at creation and the profit report always uses the actual charged amount). A service can also carry a **manual selling price**: Admin → Services → **Edit price** (entered in KSh, converted to the USD base at the live FX rate; the editor shows provider cost, current sell and profit). Manual prices are badged **MANUAL**, survive provider re-imports/syncs and global markup changes, and can be cleared from the same editor to return the service to markup pricing.
3. **Email / SMTP:** add an SMTP host + app password (Gmail: `smtp.gmail.com`, port 587, STARTTLS, username = Gmail address, password = a Google **App Password**) so forgot-password codes can be sent. Until this is set, the reset screen honestly says email is not set up.
4. **Google sign-in (shared, panel-bound):** create ONE Web application OAuth client in Google Cloud, set **Authorised JavaScript origin** = `https://poloviral.com` and **Authorised redirect URI** = `https://poloviral.com/` (the main site root — exactly one trailing slash), then paste the Client ID + Secret into Admin → Google and enable it. That one PoloViral Google app serves the main panel and every child panel (path, subdomain and verified custom domain); resellers never add Google credentials. The starting panel is stored server-side in the OAuth state, the callback always uses the canonical main redirect URI, and the customer/employee returns to the panel where sign-in started — a child Google sign-in creates/links only a child-panel account, never a main or another tenant's account. Verified custom domains receive a one-time two-minute handoff (fragment token, hash stored, single use) because the canonical callback cannot set a cookie for that domain. Google never bypasses a temporary password: an unlinked account waiting for first password change must sign in with the temp password first; an already-linked account still faces the forced change. Disabled/banned staff are refused.
**Customer dashboard sections:** every section on the customer side (Your orders, Add funds, Referrals/Bonus, Support tickets, Profile, API, …) has its own Hide/Show toggle button, remembered between visits. **Payment history is separated from Add funds** into its own section below it with its own toggle and starts closed, so the Add funds area stays clean; Wallet history is its own section too. There is no wallet-balance card in the dashboard body — the balance and Add funds sit in the top bar. **Referrals are automatic:** a customer who joins through a referral link (password or Google sign-up) is attributed to the referrer once, at sign-up only; the referrer earns the referral % (default 10%, Admin → Prices → Referral commission %) of each approved deposit that customer makes, credited to their wallet exactly once with the deposit. Referrals/Bonus carries a **Referral stats** toggle (starts closed) showing customers brought and commission earned.

5. **API keys — providers, global aggregators & countries:** three separate Admin sections in the swipe strip: **Providers** (SMM panels you buy from), **Aggregators** (one Flutterwave, Heleket Crypto, Pesapal or Stripe account saved once and used across every country it can charge — do not re-add it per country; a country's own keys win over the global set), and **Gateways** (native keys per country).
6. **Payment gateways by country:** pick a country, then a processor — the form shows only that processor's real credential fields (verified against its official docs: Pesapal/Daraja Consumer Key + Secret, Flutterwave Public/Secret/Encryption keys, PayFast Merchant ID/Key/Passphrase, Xendit Secret Key + Callback Token, bKash's onboarding-issued credentials, etc.), each with a "where to find this" hint. Payment methods resolve to their underlying gateway (QRIS/DANA/OVO/GoPay and GCash/Maya → Xendit; PIX/Boleto/OXXO/SPEI → Mercado Pago; M-Pesa in Kenya → Daraja). Where a processor needs panel URL(s) pasted into its dashboard, the form shows them labelled in that dashboard's own words, each with a copy button. **Paystack asks for two** (Developers → API configuration): paste the panel's **Live callback URL** (`<your-site>/api/payments/paystack/callback`) and **Live webhook URL** (`<your-site>/api/webhooks/paystack`) there, and copy the **Live public key** + **Live secret key** from that page into the panel (test keys work the same way — also paste the URLs into Paystack's Test callback/webhook fields). The whsec_ signing secret is optional: only fill it if your Paystack shows one under Developers → Webhooks; otherwise webhook signatures are verified with the secret key. Flutterwave, Stripe, Razorpay, Xendit, Mercado Pago and PayPal each ask for ONE dashboard webhook/endpoint URL (their customer return URL is sent per payment, and the form says so). Paymob also asks for TWO URLs, set per Integration ID (Transaction Processed Callback = webhook, Transaction Response Callback = redirect). Pesapal's IPN URL is registered via its RegisterIPN API (the form shows the URL and takes the returned IPN ID); Peach Checkout/Payments API show a Notification URL; MTN MoMo shows the Provider Callback Host to register at provisioning. Daraja, PayFast, Tap, bKash and DPO have NO dashboard URL field (URLs travel per transaction) and their forms say that upfront, as do the not-self-serve credential warnings (bKash/DPO onboarding, MTN production provisioning, Pesapal live keys emailed). Fields a dashboard only sometimes shows (webhook secrets generated after saving a webhook, PayFast passphrase, Daraja passkey before Go-Live, etc.) are marked optional. Processors with no verified field set are shown as "not integrated yet" and cannot be connected — there is no free-form key entry (removed at the owner's request, 2026-12-11); legacy free-form entries are never shown to customers and can be deleted from Admin → Gateways with the Remove button.
   - **Customers only ever see integrated AND capable payment methods.** A method appears in Add funds / checkout only when its processor's required keys are saved for that country (no Daraja keys → Kenyan customers never see M-Pesa) **and the processor can actually charge that country's currency** — e.g. Paystack keys saved under Uganda never show to Ugandan customers, because Paystack cannot charge UGX (it charges NGN/GHS/ZAR/KES/USD/XOF/EGP/RWF). A manual method needs usable details saved. Saving/removing keys flips visibility automatically, the server rejects deposit/checkout attempts for non-integrated or incapable methods before creating any record, and a country with nothing usable shows an honest "No payment methods available yet" state. Admin still sees every processor to integrate, with a clear "customers won't see it" warning wherever saved keys cannot serve that country's currency.
   - **Pay-for-this-order checkout:** when a customer's wallet cannot cover an order (or for guests), the order form offers **Checkout & pay \<exact amount\>** instead of a top-up detour. The order is created pending-payment (wallet untouched, not dispatched), the instant processor (Paystack where it can charge the currency, otherwise Flutterwave — e.g. UGX in Uganda) charges the exact locked amount, and verified success (webhook or verify-on-return/check-status, idempotent) marks it paid and dispatches it exactly once. Failed/abandoned checkout closes the order cancelled/unpaid with a one-tap **Retry payment**; profit reporting counts the order only once paid. Where no instant processor is integrated for the country/currency, customers fall back to add-funds/manual with a clear message.
   - **Sticky checkout bar + processor minimums:** the order form and Wallet → Add funds carry a persistent bottom bar (safe-area aware) with the exact amount and the primary pay action, updating live with quantity/drip-feed/country/amount — the customer never scrolls to find how to pay. On phones the step-4 order/checkout sheet itself opens up under the header (grow heading + Find-a-service hide while it is open) in a minimised compact form, with a slimmer sticky pay bar, instead of starting far down the page. Processor transaction minimums (Paystack: KES 3.00, NGN 50.00, GHS 0.10, ZAR 1.00, USD 2.00, XOF 1.00; Flutterwave panel floors e.g. UGX 500, KES 10.00) are enforced in the bar and server-side: a sub-minimum order (e.g. KES 0.48 of views) shows an honest too-small-for-checkout message with the quantity that reaches the minimum (or add-funds), and sub-minimum checkout/deposit initialization is rejected with the reason before any order/deposit/payment record is created.
   - **Payment email + admin retrieval:** every payment page (pay-for-this-order checkout, retry payment, and Wallet → Add funds) has an email field — prefilled from the account when signed in (editable), required for guests, validated before checkout. The email used is stored on the order, each payment attempt and the deposit. If a customer loses track of their orders or account, Admin → Retrieve returns their linked account, orders, payments and deposits from that email alone. **Mini admins (main + tenant) and the reseller owner get the same retrieve in Users, scoped:** exact payment email only (no substring probing), regular customers and orders of their own panel only (main mini: main panel, never resellers/tenant customers/staff; tenant mini/owner: their panel only), mini results sanitized (account + balance + orders, no deposits/payment references/provider/profit), owner results add own-panel deposits/payment attempts; every retrieve is audit-logged. Admin Orders customer search, Admin Users search and the orders CSV export also match/include the payment email. It is admin-visible only (and shown to the payer on their own orders) — guest track-by-code never exposes it.
   - **Heleket Crypto is automatic and global:** add the **Merchant ID + Payment API key** (not the Payout API key) once in Admin → Aggregators (tenants: Panel admin → Processors, GLOBAL, their own keys — fully isolated per panel). Customers in every country see **Heleket Crypto** in Add funds/checkout, are redirected to Heleket's hosted invoice to pay in any enabled coin, and the wallet/order settles exactly once on the signed webhook (`sign = md5(base64(php-json(body minus sign)) + Payment API key)`, bound to the panel/gateway row that started the payment) or verify-on-return/check-status. Invoices are denominated in **USD** (local amounts convert at initiation; USD 1.00 minimum); `paid`/`paid_over` settle, `wrong_amount`/`fail`/`cancel`/`system_fail`/`locked` close cleanly, processing statuses stay pending. The callback URL is sent with each invoice — nothing to paste into Heleket.
   - **Paystack and Flutterwave deposits are automatic** once their keys are saved: the customer picks the method in Wallet → Add funds, is redirected to the processor's hosted checkout to pay, and the wallet is credited exactly once when the webhook arrives and/or the return verifies the transaction server-side (amount + currency must match the initiated deposit). For Flutterwave, copy the **Public Key**, **Secret Key** and **Encryption Key** from Flutterwave → Settings → API Keys into Admin (check the Test/Live toggle first; hosted checkout needs the Secret Key, the Encryption Key is on file for completeness), paste the panel's **Webhook URL** (`<your-site>/api/webhooks/flutterwave`) into Flutterwave → Settings → Webhooks, and enter the same invented **Secret Hash** there and in Admin — deliveries whose `verif-hash` header does not match are rejected, and if no Secret Hash is saved the panel re-verifies every webhook transaction with Flutterwave before crediting (the body is never trusted alone). Flutterwave charges UGX/TZS/RWF/XAF and other currencies Paystack cannot, so saving its keys under Uganda gives Ugandan customers a working checkout (whole-unit amounts for UGX/RWF/XOF/XAF). Failed/abandoned payments land the customer back on their wallet with a clear message and the deposit is marked rejected (never left pending); a delayed webhook or a processor outage on return leaves it pending and it credits automatically once the processor confirms. Saved optional gateway values (e.g. a webhook secret pasted by mistake) can be removed with the "Clear the saved value" checkbox in the gateway form. Deposits are capped at USD 100,000 per deposit. All other methods stay **pending admin approval** — approve them in Admin → Deposits after confirming payment manually (e.g. via your Take App checkout).

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | Listen port |
| `HOST` | `0.0.0.0` | Bind address |
| `SITE_URL` | request origin | Public base URL; used for Google OAuth redirect and payment callback/webhook URLs |
| `DATABASE_PATH` | `./data/poloviral.db` | SQLite file location |
| `PANEL_BASE_DOMAIN` | `poloviral.com` | Base domain for child-panel subdomains (`name.<base>`) |
| `TRUST_PROXY` | unset | Set to `1` ONLY behind your own Nginx/Cloudflare proxy, so reseller-API IP whitelists and login throttling use the real client IP from `X-Forwarded-For`. Leave unset if Node is exposed directly (the header would be spoofable). |

## Production deploy (Ubuntu VPS)

```bash
# 1. Install Node 22+, Nginx, Certbot and the sqlite3 CLI (backups)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs nginx certbot python3-certbot-nginx sqlite3 unzip
node --version   # must print v22.5 or newer

# 2. Unzip and copy the code (run from the folder you uploaded the zip to)
unzip poloviral-standalone.zip
cd poloviral-standalone
sudo mkdir -p /opt/poloviral /var/lib/poloviral
sudo cp -r . /opt/poloviral/
sudo chown -R www-data:www-data /opt/poloviral /var/lib/poloviral   # or your service user
sudo chmod 700 /var/lib/poloviral   # the DB inside holds every API/gateway secret
```

**systemd service** — `/etc/systemd/system/poloviral.service`:

```ini
[Unit]
Description=PoloViral SMM panel
After=network.target

[Service]
Type=simple
User=www-data
WorkingDirectory=/opt/poloviral
Environment=PORT=3000
Environment=SITE_URL=https://poloviral.com
Environment=DATABASE_PATH=/var/lib/poloviral/poloviral.db
Environment=TRUST_PROXY=1
ExecStart=/usr/bin/node /opt/poloviral/server.js
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=/var/lib/poloviral

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now poloviral
sudo systemctl status poloviral
```

**Nginx reverse proxy** (then get free HTTPS with `sudo certbot --nginx -d poloviral.com -d www.poloviral.com`):

```nginx
server {
    listen 80;
    server_name poloviral.com www.poloviral.com;
    client_max_body_size 4m;   # panel accepts up to 2MB bodies; Nginx default 1m would 413 mass orders
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_connect_timeout 10s;
        proxy_read_timeout 120s;   # provider imports/syncs can be slow
    }
}
```

**DNS:** at your registrar (Truehost), point `poloviral.com` (A record) and `www` (A or CNAME) to the VPS public IP. If you front the site with Cloudflare, add the domain there instead and proxy the records (orange cloud) — keep `SITE_URL=https://poloviral.com`.

**Verify the deploy:** `curl -s http://127.0.0.1:3000/api/config` should return JSON; `sudo journalctl -u poloviral -n 20` should show `PoloViral standalone running` with no ERROR/WARNING lines (a WARNING about `.env` lines means a typo in that file). The database file and its `-wal`/`-shm` sidecars are created owner-only (`600`) automatically.

## Upgrading to a newer zip

The database lives outside the code (`/var/lib/poloviral/`), so upgrading is code-only and schema migrations run automatically on first boot:

```bash
sqlite3 /var/lib/poloviral/poloviral.db ".backup /backup/pre-upgrade-$(date +%F).db"   # safety first
unzip poloviral-standalone.zip && cd poloviral-standalone
sudo cp -r . /opt/poloviral/
sudo chown -R www-data:www-data /opt/poloviral
sudo systemctl restart poloviral
sudo journalctl -u poloviral -n 20   # confirm clean start
```

Users, orders, balances, provider/gateway keys and settings all carry over. Note: one past upgrade hashed session tokens, so everyone (including admin) had to sign in once after it — that is expected, not data loss.

## Backups

Everything lives in one SQLite file (`data/poloviral.db`, or `DATABASE_PATH`),
in WAL mode — recent writes may live in the `-wal` sidecar file, so do
**not** plain-`cp` just the `.db` file while the service runs (the copy
can silently miss the newest orders/deposits). Use SQLite's backup:

```bash
sqlite3 /var/lib/poloviral/poloviral.db ".backup /backup/poloviral-$(date +%F).db"
```

Restore = stop the service, replace the `.db` file with the backup
(delete any stale `-wal`/`-shm` sidecars), start the service. A clean
stop (SIGTERM/systemd stop) checkpoints the WAL first, so a copy taken
after a clean stop is complete.

## Reseller API — PoloViral as a provider

PoloViral can act as an SMM provider itself: every registered customer gets
their own API key and can plug PoloViral into their own panel (Perfect Panel
and any other SMM API v2 system), so *their* customers' orders are charged to
their PoloViral wallet and delivered by your provider network.

**Endpoint:** `POST https://poloviral.com/api/v2` (form fields `key` + `action`;
query-string parameters are also accepted). All amounts are in USD. Errors use
the standard v2 shape: HTTP 200 with `{"error":"..."}`.

| Action | Extra fields | Response |
|---|---|---|
| `services` | — | Array of `{service, name, type, category, rate, min, max, dripfeed, refill, cancel}` — PoloViral's own service IDs and **selling** prices per 1,000 |
| `balance` | — | `{"balance":"25.50","currency":"USD"}` — the key owner's wallet |
| `add` | `service`, `link`, `quantity`, optional `runs` + `interval` (drip-feed) | `{"order":1042}` — the PoloViral order ID; charged to the wallet and routed upstream |
| `status` | `order` (one ID, or comma-separated for several) | `{charge, start_count, status, remains, currency}` (or a per-ID object for several) |
| `multi-status` | `orders` (comma-separated, max 100) | `{ "1042": {...}, "1043": {"error":"Incorrect order ID"} }` |
| `refill` | `order` | `{"error":"Refill requests are not available"}` — denied, nothing sent upstream |
| `refill_status` | `refill` | `{"status":"Completed"}` — read-only, for historical refills |

> **No refill option anywhere:** customers and guests cannot request a refill from My Orders or order tracking, on the main panel or any child panel (the shop endpoint refuses with `refill_removed`), mini admins/login-as have no refill action, and the reseller API `refill` action is denied with `Refill requests are not available` — services advertise `refill: false`. Only `refill_status` remains, read-only, so historical refills stay readable.
| `cancel` | `order` | `{"status":"success"}` — goes through the upstream provider's cancel where supported, and the undelivered part is refunded to the wallet |

Statuses are returned in v2 spelling: `Pending`, `In progress`, `Completed`,
`Partial`, `Canceled`, `Refunded`.

**Keys:** customers generate/regenerate their key in **Dashboard → API**. Keys
are stored as SHA-256 hashes (only a short prefix is kept in plaintext, for
lookup), so the full key is shown **once**, at generation — regenerating
invalidates the old key immediately. Each key supports an optional **IP
whitelist** (exact IPs or CIDR ranges). Banned users are rejected, and the
admin can disable/re-enable a user's API access in **Admin → Users → API**
without touching their account.

**Connecting from Perfect Panel-type systems:** in the reseller's panel, add a
new provider with API URL `https://poloviral.com/api/v2`, paste the customer's
PoloViral API key, set the provider currency to **USD**, then import services —
PoloViral's service IDs, names and selling rates come across like any other
v2 provider.

**Orders placed via the API** carry an `API` label in both the customer's and
the admin's order lists, and appear in the profit report like web orders.

## How it behaves (mirrors the PoloViral spec)

- **Customer UI:** the landing/marketing home (`#/`) is for **guests/new visitors only** on both the main panel and tenant storefronts. Signed-in customers, resellers and tenant customers opening Home (logo, left-rail Home, old `#/` links or an unknown route) land on the clean dashboard-section UI instead; staff land in their admin sections. The dashboard itself opens on its normal account sections (last-used section, Orders first visit) — services do **not** lead the dashboard. The left rail starts with **New** before Home, and New opens the clean `#/order` platform order flow (Network → Category → Service → Order; also the mini login-as order page) with no landing hero, reseller pitch, social proof or guest track card; tracking is dashboard Orders. Legacy `#/dashboard?tab=services` links redirect to `#/order`. Sign-up (main panel and tenant storefronts) asks for the password twice: a **Confirm password** mismatch is flagged live in the form and rejected by the server (`password_mismatch`), so no account is created until both fields match. Guests order/track from the landing catalogue, and checkout returns keep their order/code on dashboard Orders when signed in. Panel admin's **Back to PoloViral dashboard (orders & wallet)** goes straight to the signed-in dashboard (owner: Admin) — never via the guest landing, not even as a flash on a slow link (a transient session-check failure keeps the known signed-in UI; only a real 401/403 signs it out). **Preview shop** is a different, clearly labelled place: the tenant customer shop front (landing + services) with a “Previewing … shop” banner, **Back to panel admin** (plus **My dashboard** on path tenants), no wallet/account chrome, Home never lit on the shop landing (rail reads Shop · Admin · Track), and ordering/payment-retry/refill disabled in preview so the owner's main wallet can never be spent under tenant branding. In panel admin, the owner's **Add funds** (top wallet chip, header button and Add funds tab) tops up his **PoloViral wholesale wallet through PoloViral's main payment methods** — he is a normal PoloViral user there, not a customer of his own panel, so his panel's processors are never offered to him (that would be paying himself) and the deposit is recorded on the main panel; his customers keep depositing through his panel's own methods in Deposits. Mini admins cannot top up. Panel admin Overview also carries an **Activity log** card with a Hide/Show toggle (hidden on open, loaded on first Show) listing the latest 50 audit entries for that panel only — settings, processors, domain, staff, customer funds/bans, refreshes and wallet top-ups, newest first; mini admins cannot view it. The server allows only read-only public browsing (config/catalogue/recent-orders/track/identity/presence) for a preview or foreign-panel session; every account/action endpoint stays panel-bound (`panel_mismatch`). A session from another panel browses as a guest with a “different panel” banner and must log out to sign in/order here; sign-in/sign-up routes in preview explain this instead of asking for customer details again. Left sidebar navigation (New order, My orders, Add Funds, Referrals/Bonus, Become a reseller & earn — free / Manage my panel & earn, Profile, API, Support, Log out; guests get the same shell with Sign in / Create account; icon rail + expandable overlay on phones; primary buttons New · Home · Track order · Wallet · Account stacked vertically at the top of the fixed left rail on phones/big zoom — no bottom navigation bar, so big zoom can never push them off screen — only when logged in or a guest is confirming an order/at checkout/tracking, never on the guest landing page) and a top bar with the country/currency selector, Balance and a prominent Add funds button. **The main admin is the seller, not a customer/reseller of his own panel — proper admin sections only:** his header shows **Admin stats** (users · pending orders · pending deposits, linking to Admin Panel) instead of a wallet balance/Add funds, there is no Dashboard link, Manage-my-panel offer, customer dashboard, New-order services page or support-chat float for him (direct `#/dashboard` / `#/order` / auth links redirect to Admin), and his labelled left rail reads **Overview · Orders · Users · Services · Panels · Providers** (sidebar adds Child panels, Providers & balances, Support tickets and Admin account with email/password; each opens that Admin section via `#/admin?tab=…`, and the rail/sidebar highlight follows the section shown, including inside a child panel). Customers and resellers keep the wallet header and customer rail; admin log-in-as (full scoped power, below) and Preview shop keep their own labelled identities. Ordering is a guided 4-step flow — 1 Network → 2 Category → 3 Service → 4 Order — under a "What would you like to grow?" heading, with a "Find a service" search (service ID or name, jumps straight to the order form) and Refresh services. Back steps keep earlier selections; each step is a browser-history entry (`p`/`c`/`s` hash params), so browser/phone Back, the in-page ← buttons and the step bar all step back one level (Order → services → categories → networks) without leaving the flow or refetching, and Forward/deep links restore the step. Switching country reprices in place without losing the form. A social-proof toast shows only real recent paid orders, anonymised (`pato** ordered 1,000 TikTok followers`), and stays hidden when there are none — it is never fabricated.
- **Catalogue:** Platform → Category → Services drill-down; prices per 1,000; 201-country selector; conversion chain provider currency → USD base → display currency with live FX (open.er-api.com, cached 12 h) and an offline fallback table.
- **Orders:** wallet orders dispatch to the service's own provider immediately; guest orders are recorded as Pending awaiting payment. Statuses: Pending / In Progress / Completed / Partial / Cancelled / Refunded, with count filters on both customer and admin lists. Provider status sync runs when orders are viewed/tracked and via Admin → Orders → Sync. The **Admin → Orders** list is built for volume (1,000+ orders): server-side pagination (50 per page by default, 25/50/100 selectable), combinable filters — status tabs (whose counts reflect the other active filters), search (code / ID / provider ID / link), date presets + From/To range on Africa/Nairobi days, customer (email/name/user ID, with Guests-only and Registered-only groups) and provider — plus an **Export CSV** button that downloads the full filtered set (order ID, code, date, customer, payment email, service, link, quantity, charge in USD and KSh, status, provider). Admin can also **Mark paid & dispatch** an awaiting-payment order once a manual payment is confirmed via support. The customer's My Orders list pages server-side the same way. **Exact order-code / numeric-ID search always finds that order within its scope** (main Admin, main Mini Admin, child panel admin owner + child mini, and customer My Orders including a panel owner's reflected panel orders): leftover status-tab, date, customer or provider filters never veto an exact code/ID hit, pasting/entering one resets the status tab to All, and empty results offer **Clear search and filters**; scope is never bypassed (main mini stays main-panel only, a child panel never finds another panel's order) and partial searches still respect every filter.
- **Failures & cancels:** a provider-reported cancelled/failed/refunded state moves the order to Cancelled on both sides with an automatic wallet refund (full if undelivered, otherwise the undelivered portion) and a `cancelled by customer/admin/provider` label. Customers cancel their own eligible orders; admins cancel any order. Dispatched orders go through the provider's `cancel` action first where the service supports it; where it doesn't, the button is disabled with the reason.
- **Providers:** any SMM API v2 panel (name + base URL + key). Directory pre-fills Delix Gains (USD), Delix Kenya (KES), SmmSoc, JustAnotherPanel, SMMKings, SMM.GG, IndianSMMServices, Peakerr, SMMReseller. Imports auto-place services and never resurrect admin-removed ones. Balances are checkable in admin with low-balance alerts against a per-provider threshold, and each provider row / balance row carries an **Add funds ↗** button that opens that provider's own add-funds checkout (`/addfunds` on the provider site, derived from its API URL) in a new tab — top-ups happen on the provider site after signing in there, never through the API, and no key is put in the link.
- **Money:** all balances/charges are stored in USD micro-units; customer display converts per visitor currency. Profit report compares customer charge vs provider cost per order. Admin-side pricing displays — the Services tab cost/sell columns and the Profit report — are shown in Kenyan Shillings (KSh), converted from the USD base through the same FX path (display only; stored amounts and markup % are unchanged). The Profit report also breaks results down by time: presets (Today, Yesterday, Last 7/30 days, This month, Last month, All time), a custom From/To range (From = To views a single day), a per-day table and, for periods covering more than one month, a per-month summary. Days are Africa/Nairobi calendar days (orders are stored in UTC; Nairobi is UTC+3).
- **Auth:** scrypt-hashed passwords, cookie sessions, show/hide password eye, 6-digit emailed reset codes (10-minute expiry, attempt limits), Continue with Google (OAuth 2.0, redirect = site root). First registered account = admin. Admins can add/remove funds, ban/unban, reset passwords, and log in as a user.
- **Mini admin (employee) logins:** Admin → Mini admins creates an employee account (or **Make mini admin** promotes an existing customer). The admin is shown a temporary password **once**; the employee must change it at first sign-in before the panel opens. A mini admin can ONLY see/hide/remove **Services** with a single **Refresh / Import all services** button (everything together — no per-provider list, and no provider names/IDs anywhere in services, orders, search, sync results or errors), view **Users** (including customer wallet balances, exact payment-email retrieve, and **password-reset help**: a temporary password shown once for a regular main customer — never a reseller, tenant customer or staff — which they must change at next sign-in, sessions killed, audit-logged) and view **Orders**/order detail (link + initial/delivered/final counts and the customer's wallet balance) with a **Refresh all orders** button for open-order statuses, and **cancel incorrect/stuck orders** (confirmation names the link; provider-cancel-first, undelivered portion refunded, who-cancelled recorded as mini admin, audit-logged; disabled with reason when not cancellable). Order status filter tabs (All/Pending/In Progress/Completed/Partial/Cancelled/Refunded, with counts) are one horizontally swipeable line on phone on customer, Admin and Mini Admin orders — never wrapping or cut off. A mini admin can also **Log in as** a customer to **place an order for them from their wallet balance only** (only **New order** + **Orders** are visible/accessible in login-as — Funds/Bonus/Panel/Profile/API/Chat, dashboard tiles other than Orders and Add funds are hidden, balance stays visible, and direct links to other sections redirect to Orders; confirmation shows charge/balance/remaining, audit-logged as placed by the employee for that customer; insufficient balance is blocked before any debit with charge vs balance stated — the customer must add funds themselves). Checkout/deposit/add funds, cancel, checkout check/retry, tickets, profile/API/password/country changes stay blocked in **mini** login-as, referral/profit % and gateway/payment methods stay hidden, and **Return to mini admin** swaps back. The **main admin has full power in log-in-as** and the **panel owner has full power over his own panel's customers**, always scoped to the viewed account and that account's own panel/processors: wallet orders (single + mass), **checkout** (initiate/check/retry), **adding funds/deposit check**, **cancel**, **tickets** (open/reply) and **API key generation/whitelist** — confirmation shows charge/balance or checkout amount, insufficient wallet balance is blocked before any debit with add-funds/checkout offered, and every action is audit-logged under the true ultimate actor (main admin, panel owner or mini — nested main-admin → owner → customer audits the main admin via the owner; tenant actions also appear in that panel's activity log). Password/country changes stay blocked in every login-as. Identities never mix: the viewed account's wallet, pricing, panel and payment methods always apply (main customer = main pricing/methods; tenant customer = tenant retail/methods + owner wholesale), never the actor's wallet or another panel's processors. Provider keys/balances, panel balance, profit, prices/markup, gateway/country %, settings, payments/deposits, add/remove funds, ban, refill/mark-paid, reseller API and tickets are full-admin only, enforced by a server allowlist (crafted requests get 403), and employee actions/denied attempts are audited. Admin can issue a new temp password, **Disable**/**Enable**, or **Revoke** mini admin (back to a plain customer); disabling/revoking ends their sessions immediately. **Mini entry is explicit:** create/promote/reset shows copyable sign-in details (sign-in address, email, temporary password shown once, private-window instruction, forced password change), the employee list shows **Waiting for first sign-in / password change**, **Active** or **Disabled** with copy/open sign-in actions, and the main admin gets **Log in as mini admin (test)** — a view-only Services/Users/Orders session (changes, refresh, cancel, log-in-as, password reset/change disabled server-side and in the UI; Return restores Admin; audit-logged). Correct-password sign-in on the wrong panel names the correct panel sign-in address instead of a generic failure. **Every copy button** (temporary password, sign-in details/link, referral link, API endpoint/key, order ID/link/provider ID — Copy order ID + Copy link buttons on every order row and detail in main mini, main admin, panel owner and child mini views — gateway/Google URLs) tries synchronous legacy copy in several element shapes, then the Clipboard API, and if the browser/embedded frame refuses all of them opens a manual-copy sheet with the exact text pre-selected for long-press/Ctrl+C — a copy tap never silently does nothing. **Order rows collapse everywhere** (customer My Orders, main mini, main admin, panel owner and child mini): code + service + status with an explicit **Show details / Hide details** toggle; link, counts, charge/profit and actions (copy, cancel) open only on tap — panel orders are no longer an always-open table. **User rows collapse the same way** (main admin, main mini, panel owner and child mini Users, payment-email account results, and both employee lists): #id + email + Online/Offline (plus Banned/Disabled pill) with an explicit **Show details / Hide details** toggle; balance, orders, presence detail and actions (funds, log-in-as, ban, reset, API) open only on tap — collapsing is display-only, so typed fund amounts, search, presence filters and pagination are untouched.
- **Login-as origin return/logout:** every login-as session records its origin stack (actor, panel and return section), including nested main admin → panel owner → tenant customer. **Return** and **Log out** inside login-as leave the viewed account and restore the origin session/context: a reseller owner returns to his panel admin on main PoloViral, the main admin/mini returns to Admin, and a tenant mini returns to tenant panel admin — never tenant sign-up/landing. Nested returns restore one level at a time without escalating the owner session beyond its origin. Genuine customer logout stays on that customer's own panel. A pre-upgrade owner login-as session has no origin proof, so it ends safely at main sign-in instead of risking restoring the owner as fully signed in. Entering login-as (Admin → Users, Admin → Child panels → impersonate, panel-admin login-as) is identity-transition guarded for slow links: stale `/api/auth/me` responses from before the session swap can never overwrite the new identity, routing holds on an entering screen until fresh identity confirms the impersonated account (with Retry if the link drops), and the main-admin guard can never bounce/kill the new session.
- **Presence (real online/offline):** Admin, Mini Admin and child-panel Users show a green **Online now** dot only while a browser tab heartbeat (~every 25s) or authenticated API activity was seen in the last **90 seconds** on a still-valid session — holding a 30-day login cookie never counts as online. Closing a tab sends an offline beacon (other tabs/devices keep the user online), logout is immediate offline for that session, and a crashed/offline browser ages out within the window. Offline rows show **last seen** (just now / minutes / hours / days / date). All / Online / Offline filter tabs carry SQL counts over every search match (child-panel Users searches email/name/ID or the words customer/mini admin, and its summary breaks the total into customers · mini admins · online — the panel Users count includes staff, so the list does too, with a **Mini admin** pill on the collapsed row), the Admin overview shows **Online now**, the panel overview breaks Users into customers/mini admins/online, and presence cells refresh every 30s while a Users or Mini admins list is open. A disabled mini admin (main or tenant) never shows online. During admin/mini **log in as**, presence belongs to the employee, never the customer being viewed.
- **Layout density:** the owner's 50%-browser-zoom screenshot proportions are the default at normal 100% zoom, all round (landing, guest shop, auth, customer dashboard columns/tiles, Admin, Mini Admin, reseller/tenant panels) — compact type/padding/icons/chrome and more on screen per view on phone, tablet and desktop, so zooming the browser to 50% now goes smaller again. It is a proportion scale, not a literal `zoom:.5`: readable floors hold (body 11.8px phone / 12.4px desktop, hints ~10px), every button/tab/row/input stays at least 36px tall, and phone input text stays 16px so iOS does not auto-zoom.
- **Support:** built-in tickets, plus optional WhatsApp and Telegram channels
  beside each other. Set **Admin → WhatsApp/Telegram** to show
  floating buttons, support-page and checkout buttons, and per-order buttons
  (WhatsApp prefills the order code). WhatsApp accepts a number in any format
  (`0712 345 678`, `+254…`, `00254…`, normalised to international digits with
  the WhatsApp country selector — all 201 selector countries with calling
  codes, on both main Admin and each reseller's Settings), an `@username`, or a `wa.me`
  link; Telegram accepts an `@username`, a `t.me`/`telegram.me` link, or a
  private invite link — both validated with a live preview before saving, and
  invalid accounts are rejected without changing the saved setting.
  **Privacy:** accounts are only ever shown in admin / panel-owner settings.
  Customers never see them in page code — `/api/config` exposes only
  `supportWhatsappEnabled` / `supportTelegramEnabled` booleans, and buttons
  point at the server-side redirects `GET /support/whatsapp` and
  `GET /support/telegram`. Leave a channel blank and every element for it
  disappears; tickets keep working either way. **Child panels never fall
  back to the owner's contacts:** a tenant shows only its own WhatsApp/
  Telegram (blank = hidden, support redirects go home, an unresolved
  tenant slug gets no owner contact), and a tenant's local number is
  normalised with that panel's own selected WhatsApp country, never the
  owner's.

## Project layout

```
server.js          HTTP server + all API routes (auth, catalogue, orders, admin, reseller /api/v2)
lib/db.js          SQLite schema + seed (platforms, settings, api_keys, refills)
lib/fx.js          201 countries, currencies, live FX + offline fallback
lib/smm.js         SMM API v2 client (redirect-safe POST), import + classification
lib/apikeys.js     Reseller API keys (SHA-256 hashed, prefix lookup, IP whitelist)
lib/mail.js        Minimal SMTP client (STARTTLS/TLS, AUTH LOGIN)
lib/whatsapp.js    WhatsApp/Telegram support account parsing, validation + settings
lib/gateways.js    16-processor credential catalog + chargeable-currency capability table
lib/paystack.js    Paystack automatic deposits/checkout (webhook-verified, exactly once)
lib/flutterwave.js Flutterwave automatic deposits/checkout (incl. UGX whole-unit charging)
public/            SPA frontend (index.html, app.js, i18n.js auto-language, styles.css, logos)
data/              SQLite database (created on first run)
```

- **Automatic provider price sync:** connected providers re-import on a timer (**default every 30 seconds**, adjustable in Admin → Providers in seconds, 10 seconds–24 hours) and whenever the catalogue loads with stale prices — no manual re-import needed when a provider changes prices, and a price change is picked up within ~35 seconds at the default, so stale prices can't eat your margin. Concurrent syncs dedupe per provider; a failing/rate-limiting provider backs off exponentially (interval × 2^failures, capped at 30 minutes, shown on its provider card) and resumes the normal cadence on the first success — **Refresh now** always retries immediately. Upgrading from the old minutes setting: an untouched 60-minute default becomes 30 seconds; a custom interval you set is respected, converted to seconds. Synced costs flow immediately into catalogue prices, the charge box/sticky checkout and reseller API rates, with your profit % layers (global/category/service/country) applied once on the NEW cost; new services/platforms auto-create their sections and dropped services hide, exactly as in a manual import. Each provider shows last-sync time and a summary (price rises/falls, new/hidden, margin warnings) with a **Refresh now** button. Locked in-flight checkouts are honoured at the amount shown, placed orders keep their recorded cost, dispatch records the actual cost at dispatch, and the profit report runs on actuals. **Loss protection:** a manual price (or 0% layer) left at/below a risen provider cost is flagged loudly — BELOW COST badge in Services, warning list in Prices & profit %, count on the provider card — and orders dispatched above their charge are flagged NEGATIVE MARGIN in Admin → Orders.
- **Customer UI animations (tasteful, light):** logo emblem at the top next to the wordmark with a service-icon marquee drifting slowly across the top bar in a continuous seamless loop (TikTok, WhatsApp, Instagram, Telegram, Facebook, YouTube, X, Spotify, Threads, Reddit and more in brand colours — same original glyphs as the platform grid — gently bobbing up/down, two identical groups translating 0→−50% so the loop restarts immediately with no gap or jump, behind the logo/counting strip/balance/buttons, slow constant drift at any viewport; replaces the earlier galloping polo player at the owner's request); an always-visible counting-numbers strip at the top next to the logo (Panel orders / Services / Countries, count-up animated from real figures — customer-visible services and the true country-selector count — shown even at zero orders) plus the original live activity ticker pill in its own lane below the main top-bar row (the service-icon marquee is confined to that upper row so the ticker never displays on top of the emblem/marquee/counting strip/balance/buttons, and the lane is removed entirely at ≤900px where it cannot fit cleanly), fed only by real recent paid orders (hidden when none, never fabricated); platform/category cards stagger in with brand-coloured animated icons (TikTok cyan/magenta glitch-bounce, Instagram gradient ring pulse, Facebook blue wave, YouTube red play pulse, WhatsApp green bubble, Telegram plane glide, X flip, Threads swirl, Spotify arcs, Audiomack equaliser bars, Boomplay note, Reddit orange bob, Kick green, Bluesky blue — auto-created platforms included, letter-badge fallback; original glyphs, hover/tap intensifies) and hover lift/glow; platform icons are large (48px) and clearly moving at rest with a resting brand glow, and Add funds plus the sticky Checkout & pay bar carry a strong pulsing lime glow; neon signage lights around each platform/category box in brand colours (TikTok cyan/magenta, Instagram pink/orange, WhatsApp green, etc. — glow breathes with a brief neon-tube flicker once per 3.6s cycle, staggered so the light chases around the grid, steady glow under reduced-motion); payment-success confetti + animated checkmark and an animated delivery progress bar on order tracking. Transform/opacity only, `prefers-reduced-motion` disables them, and nothing overlays amounts or blocks checkout.
- **Auto-language by country:** the customer UI automatically switches to the main language of the selected country (Russia → Russian, France → French, Brazil → Portuguese, Saudi/Egypt → Arabic with full RTL flip, Indonesia → Indonesian, Spain/Mexico → Spanish, Germany → German, Turkey → Turkish, India → Hindi, Pakistan → Urdu RTL, Bangladesh → Bengali, China → Chinese, Japan → Japanese, Korea → Korean, Vietnam → Vietnamese, Thailand → Thai, Iran → Persian RTL, Ukraine → Ukrainian, Poland → Polish, Netherlands → Dutch, Italy → Italian; English-official countries stay English). 21 languages covering the customer UI strings (sidebar, top bar, order flow, form, sticky checkout, add funds, auth, tracking, support, errors) — a few long help/FAQ paragraphs may fall back to English in some languages; provider service/category names stay exactly as supplied; numbers/currency format per locale; a manual language picker in the top bar overrides the country language and is remembered **per panel + user** (guest browsing, including shop preview, has its own per-panel guest preference; login-as picks stay in the viewed account's scope and never leak back to the main admin, panel owner or mini admin on Return/logout/panel switch — country, currency and language are all restored for the identity you return to, and legacy global preference keys migrate to guest scope only); switching country re-languages instantly without losing the order form; the main Admin and child panel-admin always stay English.

## Child reseller panels (SocPanel-style)

Any customer can create their own panel **free** — **Become a reseller & earn — free** is
prominent before sign-up (landing hero/section, top nav and sidebar; it
carries through sign-up/sign-in straight to panel creation) and after
sign-up (dashboard card + sidebar), switching to **Manage my panel & earn** once
they own one. No
creation fee, no rent. You earn the **reseller wholesale markup** (Admin → Child panels; **30% global default**, owner-changeable, plus an
optional per-panel override for each reseller that takes precedence).
**One panel per account**, enforced on the server and by a unique DB index:
creating again returns the existing panel (no duplicate), signing out/in
recognises the reseller straight back to **Manage my panel & earn**, and
signing up with an existing email routes to sign-in instead. Databases
from older builds that already contain duplicate panels for one owner are
merged automatically on startup into the earliest panel (tenant users,
orders, deposits, tickets, gateway keys and country markups move over;
custom domain/logo/support contacts/wholesale override are kept when the
kept panel lacks them; suspension is preserved), audit-logged as
`panel.duplicate_merge`.

- **Address:** `name.poloviral.com` (host routing) with a `/panel/<slug>`
  fallback that works before DNS is set up. Set `PANEL_BASE_DOMAIN` if your
  base domain is not `poloviral.com`.
- **Branding:** name, logo text, uploaded logo image (PNG/JPG/WebP/SVG ≤512 KB,
  shown in header, login and as favicon), primary/accent colours.
- **Re-edit anytime:** nothing about a child panel is one-time. The reseller
  can change branding (name, logo text, colours, logo image
  upload/replace/remove), custom domain (change directly to a new domain —
  it re-verifies with the same NS1/NS2 — or remove/re-add), markup
  (global + per-country set/change/clear), referral %, WhatsApp/Telegram
  support contacts, and payment processors (replace keys — blank fields
  keep saved values — or remove and reconnect) as often as they like from
  Panel Admin; partial saves never clobber the other sections, and new
  prices apply to new orders. Staff mini admins (main and tenant) can
  likewise be added, password-reset, disabled/enabled and revoked
  anytime; a revoked tenant mini can be re-added later with the same
  email (fresh temp password), and a revoked main mini re-promoted.
- **Money flow:** the tenant sets their own markup % (global + per-country),
  connects their **own payment processors per country** (same verified gateway
  forms; Paystack/Flutterwave/pawaPay/Heleket Crypto automatic, others tenant-approved), and
  their customers pay them directly. At dispatch, the **wholesale price is
  deducted from the panel owner's main PoloViral wallet**. If that wallet cannot
  cover wholesale, the order is cancelled and the tenant's customer refunded —
  you never front provider money and the owner wallet never goes negative.
  Refunds/cancels reverse the undelivered wholesale portion exactly once.
- **Tenant admin layout** mirrors the customer dashboard: stats (wholesale
  wallet, revenue, profit, users, orders, pending deposits, open tickets)
  pinned at the top, a one-line swipeable section tab strip (Overview ·
  Branding · Domain · Users · Orders · Services · Processors · Deposits ·
  Mini admins · Support · Settings, edge fades, active tab scrolls into
  view), section tiles/columns on Overview, and only the selected section
  below — no long stacked scroll. Orders are one tap away and
  server-paginated 20/page with status filters. Both the tenant admin
  and tenant mini admin get prominent aggregate **Refresh order
  statuses** and **Refresh services** buttons pinned with the panel
  stats/tabs (also inside Orders/Services): one tap refreshes all open
  order statuses for that panel or the whole service catalogue, with
  aggregate counts only — no provider names, IDs or raw errors for
  either role. Tenant admin gets
  overview/profit, orders (counts, cancel/refund), users (presence,
  balances, ±funds, ban, reset, log-in-as),
  services (wholesale vs sell price, plus **Hide/Show per service on
  this panel only** — catalogue, order placement and the tenant
  reseller API honour it; main and other panels keep selling it),
  deposits, support tickets,
  referrals %, WhatsApp (own country selector, all 201 countries) + Telegram support accounts (number/@username/link;
  floating, support-page, checkout and per-order buttons for their customers,
  hidden when unset), employees and domain settings.
  **Tenant mini admins** see Services/Users/Orders only — balances visible, no
  add/remove funds, no prices/processors/profit/provider names — can
  Hide/Show services on their panel only, and can log in
  as a regular customer of their panel to place wallet orders (New order +
  Orders only; wallet-only, insufficient balance blocked before debit,
  audit-logged into that panel's activity log), never as the panel
  admin/owner or staff accounts. The main admin inside a child panel
  (directly or via Child panels → impersonate owner) is an explicit
  **owner override with full panel-admin control**, labelled as such —
  not view-only; only the owner's wholesale-wallet top-up stays blocked
  while impersonating. **Tenant mini entry is explicit:** create/reset/re-add shows copyable sign-in details for THIS panel (path address, subdomain/custom alternate, email, temporary password shown once, private-window instruction, forced change), and the Mini admins list shows waiting/active/disabled status with copy/open sign-in actions. Only the **main PoloViral admin** (directly in panel admin or via owner override) gets **Log in as mini admin (test)** for a child mini — view-only Services/Users/Orders, mutations disabled, Return steps back to child panel admin then PoloViral, audit-logged under the main admin. The panel owner on his own cannot log in as his mini. Any other impersonated mini-admin session is likewise view-only and cannot mutate. In Users,
  tenant mini and owner both get exact **retrieve by payment email** and
  **password-reset help** (temporary password shown once, forced change,
  sessions killed) for regular customers of that panel only — never staff,
  the owner, main accounts or another panel's customers; staff passwords
  are reset only by the owner via Mini admins. Self-service forgot/reset
  codes are likewise panel-scoped: a code only works on the panel the
  account belongs to. **Cross-panel credentials never authenticate:**
  a main-panel account cannot password/Google log in on a reseller
  panel (and vice versa), its session cookie gets `panel_mismatch`
  on every account/action endpoint there (read-only guest browsing
  with a "different panel" banner only), and an unresolved tenant
  address (unknown `/panel/<slug>` or subdomain) returns
  `panel_not_found` for auth/account actions instead of falling back
  to main-panel login.
- **Login-as distinction:** only the **main admin** can log in as everyone —
  regular customers and reseller/panel-owner accounts. A main mini admin can
  log in as regular main customers only, never a reseller, a reseller's
  tenant customer, or an admin/mini-admin account; a tenant mini admin can
  log in as regular customers of their own panel only, never the tenant
  admin/panel owner or staff. Staff accounts cannot be logged in as by
  anyone except the main admin's explicit view-only mini test entry above. Enforced on the server (403), the button is hidden/labelled
  "main admin only" in the UI, and denied attempts are audit-logged.
  **Direct admin access from login-as:** while viewing as a customer, the
  actor keeps a visible Admin link (top bar, left rail and sidebar, plus
  the banner's Return button). Tapping Admin — or opening `#/admin`
  directly — ends the customer view server-side and opens that actor's
  admin straight away (main admin → Admin Panel with the requested tab,
  main mini → Mini Admin, tenant mini/panel owner → panel admin), never
  an "Admin access required" locked page. Regular customers who were not
  logged in as still cannot open Admin.
- **Isolation:** tenant users/orders/deposits/tickets/gateway keys are scoped to
  their panel; providers, provider costs and other panels are never visible.
  Tenant customers also get the full customer experience: dashboard sections,
  guest checkout + track, counts, cancel, language/currency, referrals
  and their own reseller API (`/api/v2` on the tenant host, tenant prices).
  Note: email addresses are unique across the whole installation, so the same
  email cannot register on two panels. The tenant customer UI is the plain
  pre-reseller panel: **no Become/Manage reseller offer anywhere on a tenant
  storefront** (landing, dashboard, sidebar, footer, sign-up — including
  direct `tab=panel` links and the pre-config flash), while the main panel
  keeps it prominent.
- **Owner oversight:** Admin → Child panels lists every panel
  (owner, wallet, users, orders), each with its own **Show/Hide toggle**
  — the summary line stays visible and that panel's detail controls stay
  collapsed until Show is tapped (Hide collapses them again; panels
  expand independently, and a panel opened stays open across the
  re-render after one of its own actions). The inline controls per
  reseller are:
  separate visible **ADD FUNDS** / **REMOVE FUNDS** buttons per reseller
  (type the KSh amount, tap one, confirm the named reseller + amount;
  new balance shown after — the same separate buttons + confirmation are
  used in Admin → Users, account activity, and each tenant panel's
  Users section; no combined "± Funds" / negative-amount control),
  **wholesale % override** per reseller (Set / Clear override
  back to global), **tenant markup %**, suspend/unsuspend, impersonate
  tenant admin, and force-verify/remove a tenant domain. At the top,
  **Save global %** changes the default wholesale % and keeps per-reseller
  overrides, while **Apply to ALL resellers** (confirmation required)
  sets that % for every reseller and clears all per-reseller overrides.
  The **nameservers** (NS1/NS2) shown there are only for resellers
  connecting their own domain SocPanel-style — the reseller sets them at
  their registrar so their domain points at their panel; leave the
  defaults unless your DNS hosting provides different ones.

### Subdomain + wildcard SSL setup

Point a wildcard record at the VPS and let Nginx pass the original host through
(the app routes by `Host`):

```
*.poloviral.com.  A  <VPS-IP>
poloviral.com.    A  <VPS-IP>
```

Wildcard certificates need DNS-01 validation (HTTP-01 cannot issue `*.`):
use Certbot with your DNS provider's plugin (e.g. Cloudflare:
`certbot certonly --dns-cloudflare -d poloviral.com -d '*.poloviral.com'`), or
Caddy, which automates wildcard issuance with a DNS plugin. Behind Cloudflare,
keep the wildcard record **DNS-only (grey cloud)** unless your plan supports
wildcard proxying, and set `TRUST_PROXY=1` only when the proxy is yours.

### Tenant custom domains (NS delegation, SocPanel format)

Tenant admin → Domain: enter the domain; the panel shows **NS1/NS2**
(owner-configurable in Admin → Child panels, default
`ns1.poloviral.com` / `ns2.poloviral.com`). The tenant replaces the nameservers
at their registrar, waits for propagation, and presses **Verify** — the app
checks NS delegation via DNS and activates routing automatically. A fallback is
also shown: `CNAME www → <slug>.poloviral.com` plus a
`TXT _poloviral-verify.<domain>` token (TXT verification also activates).
Pending/unverified domains never route; domains are unique across panels;
remove/replace resets verification; the owner can force-verify or remove.

**Hosting honesty:** for NS delegation to actually serve traffic you must run
authoritative DNS for those zones (e.g. PowerDNS/BIND on the VPS answering for
tenant domains with A records to the VPS, plus glue records
`ns1/ns2.poloviral.com → <VPS-IP>` at your registrar), or delegate each tenant
zone to a DNS host you control (a Cloudflare account you manage — tenants
cannot delegate to Cloudflare nameservers assigned to *your* account unless
that zone exists in it). The app verifies delegation and routes by host; it is
not itself a DNS server. Custom-domain HTTPS needs a certificate per domain
(Certbot HTTP-01 once DNS points at the VPS, or Caddy on-demand TLS with an
ask endpoint restricted to verified domains) — plan certificate automation
before advertising custom domains.

- **Login-as banner/checkout close:** Return, Log out and login-as entry apply the server-returned identity immediately (older identity refreshes are invalidated), so a stale “logged in as customer” banner never sits over restored panel/main admin. The order-sheet ✕ and in-app Back/step taps close/step back **inside the same panel's services** and never use browser history across the main↔tenant boundary; **Back hierarchy on a child panel:** checkout ✕/Back → the tenant user interface (services/dashboard), Back/Return there → child panel admin, Back there → PoloViral panel as the user (owner dashboard; main admin: Admin) — one level per Back press, for browser/phone Back and the labelled buttons alike. Login-as entry and explicit Return/Log out replace the current history entry and a browser-Back arrival pushes the restored admin level above the PoloViral entry, so no stale tenant-user entry traps Back or dumps the owner on main PoloViral/sign-up mid-chain. Main admin and panel owner have full scoped checkout power in login-as; main and tenant mini admins remain wallet-order-only.
- **Pinned Back + real-status icons:** panel admin's **Back to PoloViral** (with Preview shop / Add funds, stats and section tabs) lives in a pinned header that sticks under the topbar — reachable at any scroll depth, even with 1,000+ orders below. Status icons show **real server status** everywhere: services carry `status`/`statusLabel` (● Live only when dispatchable, ◐ Hidden on this panel, ○ Unavailable when inactive/undispatchable) in the customer catalogue/search/checkout header and in main/mini/panel-admin service lists; checkout's sticky bar icon reflects the actual wallet/processor state (ready / pending / warning / blocked — no processors, below minimum, insufficient balance, preview/view-only); order statuses on **all panels** (customer orders, tracking, main admin, both mini admins, child panel admin, retrieve/activity lists and the status filter tabs) show the matching glyph (◐ Pending, ● In Progress, ✓ Completed, ▲ Partial, ✕ Cancelled, ↩ Refunded) plus a payment-status icon when unpaid/awaiting payment. Checkout step checkmarks only appear for selections that still exist in the live catalogue. Panel admin's retained panel slug is scoped to the current identity (explicit slug, then current tenant context, then that identity's own panel), so a slug left over from a previous sign-in/login-as can never load the wrong panel or strand the owner/mini on an access error; a failed panel-admin load shows the real reason with **Try again** (a refused/unknown panel clears the retained slug and re-derives it) plus that identity's correct home.
- **Auth/password screens + starter services:** sign-in, sign-up, forgot-password, the forced temporary-password change, the preview notice and the Google handoff open **at the top of the page** (previous scroll position never carries over), with a compact logo strip so the form starts immediately, support floats hidden, 16px fields (no focus-zoom), the focused field scrolled into the visible area when the phone keyboard opens, and the submit button sticky above the keyboard (`visualViewport` inset + `interactive-widget=resizes-content`) — the set-password button can no longer hide below the fold. **Starter/placeholder services** (generic seed rows with no provider service ID, never imported) are removed from **every list and count** — customer catalogue/search/checkout, reseller API, main-admin and both mini-admin service lists, panel-admin services, overview/mini service counts and margin warnings — and cannot be priced, toggled or panel-hidden by ID; the rows stay in the DB only so historical orders keep their reference. Real imported services that are inactive or keyless still list as Unavailable for the admin to fix.
- **Refresh result messages:** every refresh (customer Refresh services, main-admin Refresh now / Refresh all prices / Import services / orders sync, both mini admins' refresh/import and refresh-orders, panel-admin Refresh order statuses / Refresh services for owner and child mini) shows **Refreshing…** on the button while it runs, then the result message **after** the screen re-renders — so a slow re-render can never eat the message. Toasts use one shared hide timer (a previous message can never hide a new one early), stay 5–9s by length, and render above the sticky bar/support floats without intercepting taps. Refresh failures toast the error the same way.

> **Child-panel orders reflect upward:** a reseller's customers' orders appear in the owner's PoloViral **My Orders** (labelled with his panel, the customer and the wholesale charge; customer checkout retry stays with the customer) and in **main Admin Orders** — list, code/panel/owner search, lookup, detail, account activity, overview counts and CSV export. Main mini admin stays main-panel only. The main panel's public **Panel orders** counting strip (and anonymised recent-orders proof) likewise counts paid, non-cancelled/refunded orders from the main panel **and every child panel**, because PoloViral is the provider behind them all; a child panel's strip counts only that panel's own orders.
