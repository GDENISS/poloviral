'use strict';
/**
 * Payment gateway (processor) credential catalog.
 *
 * Every field set below was verified against the processor's official
 * developer documentation. There is NO universal "Consumer Secret +
 * Webhook URL" pair — only Pesapal and M-Pesa Daraja literally use a
 * "Consumer Secret", and webhook handling differs per processor:
 * some need URL(s) pasted into their dashboard (panelUrls below — each
 * entry is one labelled, copyable panel URL, named in the processor's
 * own dashboard words). Callback-vs-webhook audit: only Paystack asks
 * for BOTH a callback URL and a webhook URL in its dashboard;
 * Flutterwave, Stripe, Razorpay, Xendit, Mercado Pago and PayPal ask
 * for ONE dashboard URL (the webhook/endpoint URL) and take the
 * customer return/redirect URL per transaction instead.
 * some take the URL per API request, some use a token/ID instead of a
 * secret, and some have no webhook secret at all.
 *
 * `secret: false` fields render as plain text inputs; everything else
 * renders as a masked password field. Keys are stored server-side in
 * the gateways table and only ever returned masked.
 */

// panelUrls: the panel's own URL(s) the admin pastes INTO the
// processor's dashboard. Each renders as a labelled read-only field
// with a copy button (location.origin + path), labelled in the exact
// words that processor's dashboard uses.
const PROCESSORS = [
  {
    id: 'pesapal', name: 'Pesapal',
    notes: ['No dashboard keys page for live credentials: Pesapal emails your live Consumer Key/Secret when the account is opened (sandbox keys are a developer-portal download). The IPN URL below is not pasted into a dashboard either \u2014 it is registered through Pesapal\u2019s RegisterIPN API, which returns the IPN ID to paste back here.'],
    panelUrls: [
      { key: 'ipn_url', label: 'IPN URL (register via RegisterIPN API)', path: '/api/webhooks/pesapal', hint: 'Register this URL with Pesapal\u2019s RegisterIPN API (POST /URLSetup/RegisterIPN) before taking orders \u2014 Pesapal returns an ipn_id, which you paste into the IPN ID field below. It must be a public HTTPS URL. (Legacy API v2 merchants: paste it under IPN Settings in the Pesapal merchant dashboard instead.) The customer callback URL is sent by the panel with each order, so there is no callback field to fill.' },
    ],
    fields: [
      { key: 'consumer_key', label: 'Consumer Key', hint: 'Live keys are emailed to you by Pesapal when your account is opened; sandbox keys are in the Pesapal developer portal.' },
      { key: 'consumer_secret', label: 'Consumer Secret', hint: 'Emailed with your Consumer Key by Pesapal — the pair is exchanged for a short-lived access token.' },
      { key: 'ipn_id', label: 'IPN ID (notification_id)', secret: false, optional: true, hint: 'Returned when your IPN URL is registered via Pesapal\u2019s RegisterIPN API — the panel sends it as notification_id on every order.' },
    ],
  },
  {
    id: 'daraja', name: 'M-Pesa Daraja',
    notes: ['Nothing to paste into Safaricom\u2019s portal: Daraja has no dashboard webhook/callback field. The panel sends the CallBackURL with every STK Push request (it must be public HTTPS). Sandbox and production are separate apps with separate keys; production needs Go-Live with a real Paybill/Till.'],
    fields: [
      { key: 'consumer_key', label: 'Consumer Key', hint: 'Safaricom developer portal \u2192 My Apps \u2192 your app \u2192 Keys.' },
      { key: 'consumer_secret', label: 'Consumer Secret', hint: 'Same My Apps page as the Consumer Key. Sandbox and production apps have separate keys.' },
      { key: 'shortcode', label: 'Business ShortCode', secret: false, hint: 'Your Paybill or Till number issued by Safaricom for this business.' },
      { key: 'passkey', label: 'Passkey (STK Push)', optional: true, hint: 'Only issued when your app goes live (sandbox passkey is shown with the test credentials in the portal) — used to sign STK Push requests. No webhook field: Daraja takes the CallBackURL with each request.' },
    ],
  },
  {
    id: 'flutterwave', name: 'Flutterwave',
    notes: ['Automatic checkout is live for Flutterwave: deposits and pay-for-this-order checkout redirect to Flutterwave\u2019s hosted page and settle by webhook / verify-on-return. It charges UGX and the other currencies Paystack cannot, so Uganda customers get a working checkout once keys are saved under Uganda. Check the Test/Live toggle in Flutterwave before copying keys \u2014 test keys only take test payments.'],
    panelUrls: [
      { key: 'webhook_url', label: 'Webhook URL', path: '/api/webhooks/flutterwave', hint: 'Paste into Flutterwave \u2192 Settings \u2192 Webhooks \u2192 Webhook URL, and set the same Secret Hash there and below. Flutterwave asks for this ONE dashboard URL; the customer return (redirect) URL is sent by the panel with each payment, so there is no callback field to fill there.' },
    ],
    fields: [
      { key: 'public_key', label: 'Public Key', secret: false, hint: 'Flutterwave dashboard \u2192 Settings \u2192 API Keys (starts FLWPUBK_). Check the Test/Live toggle before copying.' },
      { key: 'secret_key', label: 'Secret Key', hint: 'Same page \u2014 Settings \u2192 API Keys (starts FLWSECK_).' },
      { key: 'encryption_key', label: 'Encryption Key', optional: true, hint: 'Same page \u2014 Settings \u2192 API Keys, third value beside the two keys. Hosted checkout does not use it (direct card-charge encryption only), so it is optional here \u2014 paste it anyway so all three dashboard values are on file.' },
      { key: 'webhook_secret_hash', label: 'Webhook Secret Hash', optional: true, hint: 'Recommended: a value you invent yourself \u2014 enter the SAME hash in Settings \u2192 Webhooks (Secret Hash) and here. Flutterwave sends it back in the verif-hash header and the panel rejects deliveries that do not match. Leave blank only if you have not set one there; webhooks are then verified server-side with Flutterwave before anything is credited.' },
    ],
  },
  {
    id: 'paystack', name: 'Paystack',
    // Mirrors Paystack dashboard \u2192 Developers \u2192 API configuration,
    // which shows FOUR things: Live secret key, Live public key,
    // Live callback URL, Live webhook URL. The two keys are pasted
    // FROM Paystack into the fields below; the two URLs are copied
    // from here INTO Paystack.
    panelUrls: [
      { key: 'callback_url', label: 'Live callback URL', path: '/api/payments/paystack/callback', hint: 'Paste into Paystack \u2192 Developers \u2192 API configuration \u2192 "Live callback URL". This is where Paystack sends the customer back after paying; the panel verifies the payment there and lands them on their wallet. (Using test keys? Paste the same URL into the Test callback URL field too.)' },
      { key: 'webhook_url', label: 'Live webhook URL', path: '/api/webhooks/paystack', hint: 'Paste into Paystack \u2192 Developers \u2192 API configuration \u2192 "Live webhook URL". Paystack calls this server-to-server when a payment succeeds and the wallet is credited automatically. (Using test keys? Paste the same URL into the Test webhook URL field too.)' },
    ],
    fields: [
      { key: 'public_key', label: 'Live public key', secret: false, hint: 'Copy FROM Paystack \u2192 Developers \u2192 API configuration \u2192 "Live public key" (starts pk_live_; pk_test_ when testing).' },
      { key: 'secret_key', label: 'Live secret key', hint: 'Copy FROM the same page \u2192 "Live secret key" (starts sk_live_; sk_test_ when testing). The panel uses it to start payments and verify them \u2014 never share it.' },
      { key: 'webhook_signing_secret', label: 'Webhook Signing Secret (whsec_)', optional: true, hint: 'Only if your Paystack shows one, under Developers \u2192 Webhooks. If it is not shown, leave this blank \u2014 webhook signatures are then verified with your Secret Key (the classic X-Paystack-Signature check).' },
    ],
  },
  {
    id: 'payfast', name: 'PayFast',
    notes: ['Nothing to paste into PayFast: there is no dashboard webhook field and no webhook secret. PayFast sends its ITN notification to the notify_url the panel sends with each payment (return/cancel URLs likewise travel per payment). Sandbox is a separate PayFast account with its own Merchant ID/Key/passphrase.'],
    fields: [
      { key: 'merchant_id', label: 'Merchant ID', secret: false, hint: 'Shown in your PayFast dashboard account/developer settings (PayFast\u2019s docs name the passphrase location, Settings \u2192 Developer settings; your Merchant ID/Key are in the same account area).' },
      { key: 'merchant_key', label: 'Merchant Key', hint: 'Same PayFast dashboard account/developer settings area as the Merchant ID.' },
      { key: 'passphrase', label: 'Passphrase (Security Passphrase)', optional: true, hint: 'The passphrase you set in Settings \u2192 Developer settings. Optional for basic payments, required for recurring/tokenised \u2014 if set there it must match here or signatures fail. No webhook secret: PayFast sends ITN to the notify_url sent with each payment.' },
    ],
  },
  {
    id: 'peach', name: 'Peach Payments',
    variants: [
      {
        id: 'checkout', label: 'Checkout', storedName: 'Peach Payments (Checkout)',
        notes: ['Peach Checkout webhooks: paste the Notification URL below in the Peach Dashboard, or leave it and the panel sends notificationUrl per payment (if both are set, Peach notifies both). Payloads are signed with your Secret Token. Sandbox is a separate Peach dashboard with separate credentials.'],
        panelUrls: [
          { key: 'notification_url', label: 'Notification URL (webhook)', path: '/api/webhooks/peach', hint: 'Optional dashboard paste: Peach Dashboard \u2192 Checkout webhook/notification settings. Peach asks for this ONE dashboard URL; the customer return (shopper result) URL is sent per payment.' },
        ],
        fields: [
          { key: 'entity_id', label: 'Entity ID', secret: false, hint: 'Peach Dashboard \u2192 Checkout \u2192 API keys.' },
          { key: 'secret_token', label: 'Secret Token', hint: 'Same page \u2014 Checkout \u2192 API keys. Used to sign Checkout webhook payloads.' },
          { key: 'client_id', label: 'Client ID', secret: false, hint: 'Same page \u2014 Checkout V2 signs in with OAuth (Client ID + Client Secret + Merchant ID).' },
          { key: 'client_secret', label: 'Client Secret', hint: 'Same page \u2014 Checkout \u2192 API keys.' },
          { key: 'merchant_id', label: 'Merchant ID', secret: false, hint: 'Same page \u2014 Checkout \u2192 API keys. Your domain must be allowlisted in the dashboard before API calls work.' },
          { key: 'webhook_security_secret', label: 'Webhook security shared secret', optional: true, hint: 'Only if you enabled "Webhook security" in the Peach Dashboard, which generates this separate shared secret. If you never enabled it, leave blank \u2014 payloads are signed with the Secret Token.' },
        ],
      },
      {
        id: 'payments_api', label: 'Payments API (classic)', storedName: 'Peach Payments (Payments API)',
        notes: ['Payments API webhooks are INACTIVE by default \u2014 Peach support must activate them for your account before any notification URL works; there is no self-serve switch. Sandbox is a separate Peach dashboard.'],
        panelUrls: [
          { key: 'notification_url', label: 'Notification URL (webhook)', path: '/api/webhooks/peach', hint: 'Give this URL to Peach support when they activate Payments API webhooks for you. The customer return URL is sent per payment.' },
        ],
        fields: [
          { key: 'entity_id', label: 'Entity ID', secret: false, hint: 'Peach Dashboard \u2192 Payments API \u2192 API keys.' },
          { key: 'username', label: 'Username', secret: false, hint: 'Same page \u2014 Payments API \u2192 API keys.' },
          { key: 'password', label: 'Password', hint: 'Same page \u2014 Payments API \u2192 API keys.' },
          { key: 'webhook_encryption_secret', label: 'Webhook encryption secret', optional: true, hint: 'Only after Peach support activates Payments API webhooks: the 64-character hex secret is an AES decryption key for the payload, not a signature. Leave blank until Peach gives you one.' },
        ],
      },
    ],
  },
  {
    id: 'xendit', name: 'Xendit',
    notes: ['Ignore the Public API Key if Xendit shows one \u2014 it only tokenises cards and is not a checkout credential; the panel needs the Secret API Key. Test and live have separate keys AND separate verification tokens.'],
    panelUrls: [
      { key: 'webhook_url', label: 'Webhook URL', path: '/api/webhooks/xendit', hint: 'Paste into Xendit \u2192 Settings \u2192 Developers \u2192 Webhooks, into EACH event topic you enable (every topic needs its own URL filled or it never delivers). Xendit asks for this one dashboard URL; success/failure redirect URLs are sent per invoice.' },
    ],
    fields: [
      { key: 'secret_api_key', label: 'Secret API Key', hint: 'Xendit dashboard \u2192 Settings \u2192 Developers \u2192 API Keys \u2014 generate one with Write permission (you start with none). Test and live keys differ.' },
      { key: 'callback_verification_token', label: 'Callback Verification Token', hint: 'Settings \u2192 Developers \u2192 Webhooks ("Webhook verification token"). Xendit sends it in the x-callback-token header \u2014 it is a token, not a signing secret. Paste the panel Webhook URL above into each event topic there.' },
    ],
  },
  {
    id: 'razorpay', name: 'Razorpay',
    panelUrls: [
      { key: 'webhook_url', label: 'Webhook URL', path: '/api/webhooks/razorpay', hint: 'Paste into Razorpay \u2192 Account & Settings \u2192 Webhooks \u2192 Add New Webhook (the URL field there). Razorpay asks for this one dashboard URL; the customer callback URL is sent per payment.' },
    ],
    fields: [
      { key: 'key_id', label: 'Key ID', secret: false, hint: 'Razorpay dashboard \u2192 Account & Settings \u2192 API Keys \u2192 Generate Key. Test and live mode have separate key pairs and webhooks \u2014 copy from the mode you are connecting.' },
      { key: 'key_secret', label: 'Key Secret', hint: 'Shown only ONCE when the key pair is generated \u2014 if lost, regenerate (the old pair dies).' },
      { key: 'webhook_secret', label: 'Webhook Secret', optional: true, hint: 'Required only if you add the webhook. A password you invent when adding the webhook in Account & Settings \u2192 Webhooks. It is NOT the Key Secret \u2014 verifying with the Key Secret always fails.' },
    ],
  },
  {
    id: 'mercadopago', name: 'Mercado Pago',
    notes: ['Your production Credentials screen may also show a Client ID and Client Secret \u2014 ignore them; they are for OAuth flows and the panel does not need them.'],
    panelUrls: [
      { key: 'webhook_url', label: 'Webhook URL', path: '/api/webhooks/mercadopago', hint: 'Paste into your Mercado Pago app \u2192 Webhooks (separate test/production URLs there). Saving it generates the Webhook Secret Signature to copy back below. Mercado Pago asks for this one dashboard URL; return (back) URLs are sent per payment.' },
    ],
    fields: [
      { key: 'public_key', label: 'Public Key', secret: false, hint: 'Mercado Pago \u2192 Your integrations \u2192 your app \u2192 Credentials. Production credentials only work after production is activated.' },
      { key: 'access_token', label: 'Access Token', hint: 'Same Credentials page \u2014 separate Test and Production pairs.' },
      { key: 'webhook_secret_signature', label: 'Webhook Secret Signature', optional: true, hint: 'Generated by Mercado Pago when you SAVE the webhook URL in your app \u2014 set the webhook first, then copy the secret signature back here.' },
    ],
  },
  {
    id: 'tap', name: 'Tap Payments',
    notes: ['Nothing to paste into Tap: there is no dashboard webhook URL field and no webhook secret. The panel sends the callback URL with each charge (post.url) and Tap signs it with your Secret Key. Test vs live is set by the key prefix (sk_test_/sk_live_), not a dashboard toggle.'],
    fields: [
      { key: 'secret_key', label: 'Secret Key', hint: 'Tap dashboard \u2192 goSell \u2192 API Credentials \u2192 Generate Key (sk_live_ / sk_test_). No webhook fields: Tap sends the callback URL with each charge (post.url) and validates with this key.' },
      { key: 'public_key', label: 'Public Key', secret: false, optional: true, hint: 'Same page (pk_live_ / pk_test_) \u2014 only needed if you use the hosted goSell checkout page.' },
    ],
  },
  {
    id: 'paymob', name: 'Paymob',
    notes: ['Paymob callbacks are set PER Integration ID, not globally: open Settings \u2192 Payment Integrations, open each integration you use, and paste BOTH URLs below into its Webhook URL / Redirect URL fields.'],
    panelUrls: [
      { key: 'processed_callback_url', label: 'Transaction Processed Callback (Webhook URL)', path: '/api/webhooks/paymob', hint: 'Paste into each Integration ID\u2019s Webhook URL field (Settings \u2192 Payment Integrations). This server-to-server POST is the authoritative payment confirmation.' },
      { key: 'response_callback_url', label: 'Transaction Response Callback (Redirect URL)', path: '/api/payments/paymob/callback', hint: 'Paste into each Integration ID\u2019s Redirect URL field. This is where Paymob sends the customer\u2019s browser back; the panel lands them on their wallet. It is never trusted to confirm payment \u2014 that is the Processed Callback above.' },
    ],
    fields: [
      { key: 'secret_key', label: 'Secret Key', hint: 'Paymob dashboard \u2192 Settings \u2192 API Keys (Developers section).' },
      { key: 'public_key', label: 'Public Key', secret: false, hint: 'Same page \u2014 Settings \u2192 API Keys.' },
      { key: 'api_key', label: 'API Key', hint: 'Same page \u2014 Settings \u2192 API Keys. The API Key is the same for test and live; the other keys are mode-specific.' },
      { key: 'hmac_secret', label: 'HMAC Secret', hint: 'Same API Keys page \u2014 only the MAIN account user can see it; sub-users cannot. Used to verify transaction callbacks.' },
      { key: 'integration_ids', label: 'Integration ID(s)', secret: false, hint: 'Settings \u2192 Payment Integrations \u2014 one numeric ID per payment method, in the same test/live mode as your keys. Paste the two callback URLs above into each integration there.' },
    ],
  },
  {
    id: 'bkash', name: 'bKash',
    notes: ['Not self-serve: bKash live credentials (and the API base URL) come from your bKash merchant onboarding pack \u2014 there is no dashboard page to copy them from. Nothing to paste into bKash either: the panel sends callbackURL with each payment; the optional IPN listener is provisioned by bKash support during onboarding.'],
    fields: [
      { key: 'app_key', label: 'App Key', hint: 'Issued by bKash during merchant onboarding \u2014 there is no self-service keys page for live credentials.' },
      { key: 'app_secret', label: 'App Secret', hint: 'Issued with the App Key in your bKash onboarding pack.' },
      { key: 'username', label: 'Username', secret: false, hint: 'Issued during onboarding \u2014 sent as a header on the Grant Token call.' },
      { key: 'password', label: 'Password', hint: 'Issued during onboarding with the username.' },
      { key: 'base_url', label: 'API Base URL', secret: false, optional: true, hint: 'The base_URL shared by bKash in your onboarding pack (sandbox and live differ). Leave blank to use the standard live endpoint.' },
    ],
  },
  {
    id: 'pawapay', name: 'pawaPay',
    notes: ['Automatic checkout is live for pawaPay: one API token added once in Global payment aggregators collects mobile money across Africa (MTN, Airtel, M-Pesa, Orange, Moov, Wave) on pawaPay\u2019s hosted Payment Page \u2014 customers pick their operator, enter their number and authorise with their PIN. Setup order (pawaPay docs): paste the deposit callback URL below under Developers > Callback URLs first, then generate the API token under Developers > API tokens. Customers see pawaPay only in markets it can charge and that are enabled on your pawaPay account.'],
    panelUrls: [
      { key: 'callback_url', label: 'Deposits callback URL', path: '/api/webhooks/pawapay', hint: 'Paste into pawaPay Dashboard > Developers > Callback URLs > Deposits callback, and save BEFORE generating your API token. pawaPay calls this server-to-server once at final payment status; the panel re-checks the deposit with pawaPay before crediting anything, so no webhook secret is needed. The customer return URL is sent by the panel with each payment, so there is no return field to fill there.' },
    ],
    fields: [
      { key: 'api_token', label: 'API Token', hint: 'pawaPay Dashboard > Developers > API tokens > Generate token. Store it immediately \u2014 pawaPay does not show it again. There is no public key or webhook secret; this one token is the whole credential set.' },
      { key: 'environment', label: 'Environment (production or sandbox)', secret: false, optional: true, hint: 'Must match where the token was generated: production tokens come from dashboard.pawapay.io, sandbox tokens from dashboard.sandbox.pawapay.io. Leave blank for production.' },
    ],
  },
  {
    id: 'heleket', name: 'Heleket Crypto',
    notes: ['Automatic crypto checkout is live for Heleket: one Merchant ID + Payment API key added once in Global payment aggregators collects crypto worldwide on Heleket\u2019s hosted invoice page (customer picks the coin/network; invoices are denominated in USD and converted by Heleket). Use the Payment API key, NOT the Payout API key \u2014 webhooks verify with the Payment key. The panel sends the callback (webhook) URL with each invoice, so there is no dashboard URL to paste; the copyable URL below is shown for reference/testing in Heleket.'],
    panelUrls: [
      { key: 'webhook_url', label: 'Callback (webhook) URL', path: '/api/webhooks/heleket', hint: 'Sent by the panel as url_callback with every invoice \u2014 nothing to paste into Heleket for normal use. Shown so you can test deliveries against it; signatures are verified with your Payment API key.' },
    ],
    fields: [
      { key: 'merchant_id', label: 'Merchant ID', secret: false, hint: 'Heleket dashboard \u2192 your merchant/project settings \u2192 Merchant ID (UUID). Sent as the merchant header on every request.' },
      { key: 'payment_api_key', label: 'Payment API key', hint: 'Same merchant settings page \u2014 the Payment API key specifically (Heleket also issues a separate Payout API key; do not paste that one, payment webhooks would fail verification).' },
    ],
  },
  {
    id: 'stripe', name: 'Stripe',
    panelUrls: [
      { key: 'webhook_url', label: 'Endpoint URL (webhook)', path: '/api/webhooks/stripe', hint: 'Paste into Stripe \u2192 Developers \u2192 Webhooks \u2192 Add endpoint (the Endpoint URL field). Stripe asks for this one dashboard URL; success/cancel return URLs are sent per checkout session.' },
    ],
    fields: [
      { key: 'publishable_key', label: 'Publishable Key', secret: false, hint: 'Stripe dashboard \u2192 Developers \u2192 API keys (starts pk_). Separate pairs for test and live.' },
      { key: 'secret_key', label: 'Secret Key', hint: 'Same page (starts sk_). A live secret key cannot be viewed again after creation without rotating it.' },
      { key: 'webhook_signing_secret', label: 'Webhook Signing Secret (whsec_)', optional: true, hint: 'Required only once you add the endpoint. Per endpoint: shown under Developers \u2192 Webhooks after you add the endpoint. Each endpoint/mode has its own secret \u2014 a test whsec_ will not verify live events.' },
    ],
  },
  {
    id: 'paypal', name: 'PayPal',
    panelUrls: [
      { key: 'webhook_url', label: 'Webhook URL', path: '/api/webhooks/paypal', hint: 'Paste via Add Webhook on your REST app page (Apps & Credentials). PayPal asks for this one dashboard URL; the customer return URL is sent per order. Saving shows the Webhook ID to copy back below.' },
    ],
    fields: [
      { key: 'client_id', label: 'Client ID', secret: false, hint: 'PayPal Developer Dashboard \u2192 Apps & Credentials \u2192 your REST API app. Credentials are per app \u2014 create the app first; sandbox and live are separate apps.' },
      { key: 'client_secret', label: 'Client Secret', hint: 'Same app page in Apps & Credentials.' },
      { key: 'webhook_id', label: 'Webhook ID', secret: false, optional: true, hint: 'Required only once you add the webhook. Displayed on the same app page after you Add Webhook and save \u2014 store it here; verification uses this ID (it is an ID, not a signing secret). Sandbox and live apps have separate Webhook IDs.' },
    ],
  },
  {
    id: 'mtnmomo', name: 'MTN MoMo',
    notes: ['Not fully self-serve: the Subscription Key comes from the MoMo Developer Portal, but the API User/API Key must be provisioned (sandbox: provisioning API calls; production: MTN go-live/KYC, then the MoMo Partner Portal \u2192 API Access \u2014 the production API Key is shown only once). There is no webhook secret; MTN validates callbacks by host only.'],
    panelUrls: [
      { key: 'provider_callback_host', label: 'Provider Callback Host (register at provisioning)', path: '', hint: 'When the API User is provisioned, register this panel\u2019s host (domain only, no path) as providerCallbackHost. Every per-transaction callback URL must use this exact host or MTN rejects it (INVALID_CALLBACK_URL_HOST).' },
    ],
    fields: [
      { key: 'subscription_key', label: 'Subscription Key', hint: 'MoMo Developer Portal \u2192 Profile, after subscribing to the product. Collections and Disbursements use DIFFERENT subscription keys.' },
      { key: 'api_user_id', label: 'API User ID (UUID)', secret: false, hint: 'The UUID of the API user created at provisioning (sandbox: via the provisioning API; production: MoMo Partner Portal \u2192 API Access).' },
      { key: 'api_key', label: 'API Key', hint: 'Generated for that API User \u2014 in production it is shown in a popup only ONCE, copy it immediately.' },
      { key: 'provider_callback_host', label: 'Provider Callback Host', secret: false, hint: 'The host registered as providerCallbackHost when the API user was provisioned. Per-transaction callback URLs must use this exact host or MTN rejects them. No webhook secret exists.' },
    ],
  },
  {
    id: 'dpo', name: 'DPO Pay',
    notes: ['Not self-serve: CompanyToken and ServiceType are issued by DPO during onboarding \u2014 DPO\u2019s docs name no dashboard page to view or regenerate them. Nothing to paste into DPO: there is no dashboard webhook; the panel sends RedirectURL/BackURL with each transaction and confirms payment server-side with verifyToken.'],
    fields: [
      { key: 'company_token', label: 'CompanyToken', hint: 'Issued by DPO during onboarding (UUID format) \u2014 there is no self-serve dashboard page for it in DPO\u2019s docs. Sent in every API request; no key/secret pair and no webhook secret.' },
      { key: 'service_type', label: 'ServiceType', secret: false, hint: 'Numeric service type assigned by DPO for your service during onboarding.' },
    ],
  },
];

const byId = Object.fromEntries(PROCESSORS.map((pr) => [pr.id, pr]));

/** All stored method names a processor can be saved under (Peach has one per variant). */
function storedNames(proc) {
  if (proc.variants) return proc.variants.map((v) => v.storedName);
  return [proc.name];
}

/** Field list for a processor, honouring the selected variant (Peach). */
function fieldsFor(proc, variantId) {
  if (proc.variants) {
    const v = proc.variants.find((x) => x.id === variantId) || proc.variants[0];
    return v.fields;
  }
  return proc.fields || [];
}

/** Stored method name for a processor + variant. */
function storedNameFor(proc, variantId) {
  if (proc.variants) {
    const v = proc.variants.find((x) => x.id === variantId) || proc.variants[0];
    return v.storedName;
  }
  return proc.name;
}

/** Find a processor by a stored method name (e.g. "Peach Payments (Checkout)"). */
function processorByStoredName(method) {
  for (const proc of PROCESSORS) if (storedNames(proc).includes(method)) return proc;
  return null;
}

/**
 * Country payment-method -> processor resolution.
 * Keyed per country where the same method name means a different
 * processor (or none) elsewhere:
 *  - "M-Pesa" is Safaricom Daraja ONLY in Kenya; in TZ/CD/MZ/LS it is
 *    Vodacom M-Pesa, which has no verified field set -> not integrated.
 *  - "MoMo" in Vietnam is the Vietnamese MoMo wallet, NOT MTN MoMo.
 * Where a listed item is a payment method rather than a gateway, it
 * resolves to its underlying gateway (QRIS/DANA/OVO/GoPay -> Xendit,
 * GCash/Maya -> Xendit, PIX/Boleto/OXXO/SPEI -> Mercado Pago).
 */
const METHOD_MAP = {
  KE: { 'Pesapal': 'pesapal', 'M-Pesa': 'daraja', 'Flutterwave': 'flutterwave', 'Paystack': 'paystack' },
  UG: { 'MTN MoMo': 'mtnmomo', 'Flutterwave': 'flutterwave' },
  RW: { 'MTN MoMo': 'mtnmomo' },
  NG: { 'Paystack': 'paystack', 'Flutterwave': 'flutterwave' },
  GH: { 'MTN MoMo': 'mtnmomo', 'Paystack': 'paystack' },
  ZA: { 'PayFast': 'payfast', 'Paystack': 'paystack' },
  ID: { 'QRIS': 'xendit', 'DANA': 'xendit', 'OVO': 'xendit', 'GoPay': 'xendit' },
  PH: { 'GCash': 'xendit', 'Maya': 'xendit' },
  IN: { 'Razorpay': 'razorpay' },
  BR: { 'Mercado Pago': 'mercadopago', 'PIX': 'mercadopago', 'Boleto': 'mercadopago' },
  MX: { 'Mercado Pago': 'mercadopago', 'OXXO': 'mercadopago', 'SPEI': 'mercadopago' },
  AR: { 'Mercado Pago': 'mercadopago' },
  UY: { 'Mercado Pago': 'mercadopago' },
  EG: { 'Paymob': 'paymob' },
  BD: { 'bKash': 'bkash' },
};
// MTN MoMo is the same API platform in every country where it is listed.
const GLOBAL_METHOD_MAP = { 'MTN MoMo': 'mtnmomo', 'PayPal': 'paypal' };

/**
 * For one country, resolve each listed payment method to a processor id
 * (verified form) or null (not integrated yet — cannot be connected).
 * Returns [{ method, processorId|null }].
 */
function methodsForCountry(country) {
  const out = [];
  for (const method of country.methods || []) {
    const perCountry = (METHOD_MAP[country.code] || {})[method];
    const procId = perCountry || GLOBAL_METHOD_MAP[method] || null;
    out.push({ method, processorId: procId && byId[procId] ? procId : null });
  }
  return out;
}

/**
 * Is a saved processor config actually INTEGRATED — i.e. every required
 * (non-optional) credential field for that processor/variant is filled?
 * Customer-visible payment methods are integrated-only: a processor the
 * admin has not connected (e.g. no Daraja keys saved) is never shown to
 * customers, and saving/removing keys flips visibility automatically.
 */
function isIntegratedConfig(proc, storedName, config) {
  if (!proc || !config) return false;
  let fields;
  if (proc.variants) {
    const v = proc.variants.find((x) => x.storedName === storedName);
    if (!v) return false;
    fields = v.fields;
  } else fields = proc.fields || [];
  return fields.filter((f) => !f.optional)
    .every((f) => String(config[f.key] || '').trim() !== '');
}

/**
 * CAPABILITY-AWARE VISIBILITY (owner rule): "If payment processor cant
 * work how its supposed it should not be there because i dont want
 * confusion to the user." Integrated keys are NOT enough — a method is
 * customer-visible only if the processor can actually charge that
 * country's currency. Canonical case: Paystack keys saved under Uganda
 * must never show to Ugandan customers, because Paystack cannot charge
 * UGX (supported: NGN/GHS/ZAR/KES/USD/XOF/EGP/RWF — kept in sync with
 * lib/paystack.js SUPPORTED_CURRENCIES).
 *
 * Chargeable currencies per processor (conservative, from each
 * processor's documented markets). null = genuinely multi-currency
 * global processor (Stripe/PayPal charge in 100+ currencies; whether
 * the merchant account itself may receive is the account's business,
 * surfaced by the processor at onboarding, not a currency mismatch).
 */
const PROCESSOR_CURRENCIES = {
  pesapal: ['KES', 'UGX', 'TZS', 'RWF', 'ZMW', 'MWK', 'USD'],
  daraja: ['KES'],
  flutterwave: ['NGN', 'GHS', 'KES', 'UGX', 'TZS', 'RWF', 'ZMW', 'ZAR', 'XOF', 'XAF', 'MWK', 'EGP', 'MAD', 'USD', 'GBP', 'EUR'],
  paystack: ['NGN', 'GHS', 'ZAR', 'KES', 'USD', 'XOF', 'EGP', 'RWF'],
  // pawaPay charges each market in its local currency only; the
  // country+currency pair table below is the real gate (XOF alone
  // would wrongly include Mali/Niger/Togo, which pawaPay does not serve).
  pawapay: ['XOF', 'XAF', 'CDF', 'ETB', 'GHS', 'KES', 'LSL', 'MWK', 'MZN', 'NGN', 'RWF', 'TZS', 'UGX', 'ZMW'],
  payfast: ['ZAR'],
  peach: ['ZAR', 'KES', 'MUR', 'BWP', 'NAD', 'ZMW', 'GHS'],
  xendit: ['IDR', 'PHP', 'MYR', 'SGD', 'THB', 'VND', 'USD'],
  razorpay: ['INR', 'USD', 'EUR', 'GBP', 'AED', 'SGD'],
  mercadopago: ['ARS', 'BRL', 'CLP', 'COP', 'MXN', 'PEN', 'UYU', 'USD'],
  tap: ['KWD', 'SAR', 'AED', 'BHD', 'QAR', 'OMR', 'EGP', 'JOD', 'USD', 'EUR', 'GBP'],
  paymob: ['EGP', 'SAR', 'AED', 'PKR', 'OMR', 'KWD', 'USD'],
  bkash: ['BDT'],
  heleket: null, // global crypto: USD invoice, any enabled coin, any country
  stripe: null,
  paypal: null,
  mtnmomo: ['UGX', 'RWF', 'GHS', 'XAF', 'XOF', 'ZMW', 'SZL', 'LRD', 'GNF', 'CDF', 'SSP'],
  dpo: ['KES', 'UGX', 'TZS', 'RWF', 'ZMW', 'MWK', 'BWP', 'NAD', 'ZAR', 'GHS', 'NGN', 'USD', 'EUR', 'GBP'],
};

/**
 * Method-level currency locks: the named wallet/rail only exists in one
 * currency even though its underlying gateway serves more (GCash cannot
 * take an IDR payment just because Xendit can).
 */
const METHOD_CURRENCIES = {
  'QRIS': ['IDR'], 'DANA': ['IDR'], 'OVO': ['IDR'], 'GoPay': ['IDR'],
  'GCash': ['PHP'], 'Maya': ['PHP'],
  'PIX': ['BRL'], 'Boleto': ['BRL'],
  'OXXO': ['MXN'], 'SPEI': ['MXN'],
};

/** Can this processor charge in the given currency at all? */
function canProcessorServe(processorId, currency) {
  const list = PROCESSOR_CURRENCIES[processorId];
  if (list === undefined) return false; // unknown processor: never promise it
  if (list === null) return true; // global multi-currency
  return list.includes(String(currency || '').toUpperCase());
}

/** Can this named method (via its processor) serve the currency? */
function canMethodServe(method, processorId, currency) {
  const cur = String(currency || '').toUpperCase();
  const lock = METHOD_CURRENCIES[method];
  if (lock && !lock.includes(cur)) return false;
  return processorId ? canProcessorServe(processorId, cur) : true;
}

/**
 * Owner-facing warning when keys are saved for a country whose currency
 * the processor cannot charge: customers will never see it (capability
 * rule), so the admin must be told plainly instead of wondering why the
 * method is missing from the shop. Returns null when it can serve.
 */
// pawaPay country -> local currency pairs (docs.pawapay.io providers
// list). Sierra Leone (SLE) and Zimbabwe (USD) excluded: the panel
// prices SL in SLL and ZW in ZWL, so charges could never match.
const PAWAPAY_COUNTRY_CURRENCIES = {
  BJ: 'XOF', BF: 'XOF', CI: 'XOF', SN: 'XOF',
  CM: 'XAF', CF: 'XAF', GA: 'XAF', CG: 'XAF',
  CD: 'CDF', ET: 'ETB', GH: 'GHS', KE: 'KES', LS: 'LSL',
  MW: 'MWK', MZ: 'MZN', NG: 'NGN', RW: 'RWF', TZ: 'TZS',
  UG: 'UGX', ZM: 'ZMW',
};
/** Country-aware capability: pawaPay needs the exact pair; others
 *  fall back to the currency list. */
function canProcessorServeCountry(processorId, countryCode, currency) {
  if (processorId === 'pawapay') {
    return PAWAPAY_COUNTRY_CURRENCIES[String(countryCode || '').toUpperCase()]
      === String(currency || '').toUpperCase();
  }
  return canProcessorServe(processorId, currency);
}

function capabilityWarning(processorId, country) {
  const proc = byId[processorId];
  if (!proc || !country || canProcessorServeCountry(processorId, country.code, country.currency)) return null;
  const list = PROCESSOR_CURRENCIES[processorId];
  return `${proc.name} cannot charge in ${country.currency} (${country.name}), so customers there will NOT see it — a payment method that cannot work is never shown. ${proc.name} charges in: ${list.join(', ')}. Connect a processor that supports ${country.currency} for ${country.name} customers.`;
}

module.exports = { PROCESSORS, byId, storedNames, fieldsFor, storedNameFor, processorByStoredName, methodsForCountry, METHOD_MAP, GLOBAL_METHOD_MAP, isIntegratedConfig, PROCESSOR_CURRENCIES, METHOD_CURRENCIES, PAWAPAY_COUNTRY_CURRENCIES, canProcessorServe, canProcessorServeCountry, canMethodServe, capabilityWarning };
