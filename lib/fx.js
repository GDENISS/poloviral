'use strict';
/**
 * Countries, currencies and FX.
 * Conversion chain: provider currency -> USD base -> display currency.
 * Live rates come from open.er-api.com (free, no key), cached 12h in settings;
 * if the fetch fails, the offline fallback table below is used.
 * Rates are "units of currency per 1 USD".
 */
const { getSetting, setSetting } = require('./db');

// [ISO country, name, currency, native payment methods]
const COUNTRY_ROWS = [
  ['KE','Kenya','KES',['M-Pesa','Airtel Money','Card','Pesapal','Flutterwave','Paystack']],
  ['UG','Uganda','UGX',['MTN MoMo','Airtel Money','Card','Flutterwave']],
  ['TZ','Tanzania','TZS',['M-Pesa','Tigo Pesa','Airtel Money','Card']],
  ['RW','Rwanda','RWF',['MTN MoMo','Airtel Money','Card']],
  ['NG','Nigeria','NGN',['Bank Transfer','Card','Paystack','Flutterwave','OPay']],
  ['GH','Ghana','GHS',['MTN MoMo','Telecel Cash','AirtelTigo','Card','Paystack']],
  ['ZA','South Africa','ZAR',['Card','PayFast','EFT','SnapScan','Paystack']],
  ['ID','Indonesia','IDR',['QRIS','DANA','OVO','GoPay','Bank Transfer']],
  ['BR','Brazil','BRL',['PIX','Boleto','Card','Mercado Pago']],
  ['IN','India','INR',['UPI','Paytm','Card','Razorpay']],
  ['PH','Philippines','PHP',['GCash','Maya','Card','Bank Transfer']],
  ['MX','Mexico','MXN',['OXXO','SPEI','Card','Mercado Pago']],
  ['SA','Saudi Arabia','SAR',['mada','Card','Apple Pay','STC Pay']],
  ['EG','Egypt','EGP',['Fawry','Vodafone Cash','Card','Paymob']],
  ['PK','Pakistan','PKR',['JazzCash','Easypaisa','Card']],
  ['BD','Bangladesh','BDT',['bKash','Nagad','Card']],
  ['US','United States','USD',['Card','PayPal','Apple Pay','Cash App']],
  ['GB','United Kingdom','GBP',['Card','PayPal','Bank Transfer']],
  ['CA','Canada','CAD',['Card','Interac','PayPal']],
  ['AE','United Arab Emirates','AED',['Card','Apple Pay','Tabby']],
  ['TR','Turkey','TRY',['Card','Bank Transfer']],
  ['VN','Vietnam','VND',['MoMo','ZaloPay','Bank Transfer','Card']],
  ['TH','Thailand','THB',['PromptPay','TrueMoney','Card']],
  ['MY','Malaysia','MYR',['FPX','Touch n Go','Card']],
  ['SG','Singapore','SGD',['PayNow','Card']],
  ['JP','Japan','JPY',['Card','Konbini','PayPay']],
  ['KR','South Korea','KRW',['Card','KakaoPay']],
  ['AU','Australia','AUD',['Card','PayPal','Afterpay']],
  ['DE','Germany','EUR',['Card','PayPal','SEPA','Klarna']],
  ['FR','France','EUR',['Card','PayPal','SEPA']],
  ['ES','Spain','EUR',['Card','Bizum','PayPal']],
  ['IT','Italy','EUR',['Card','PayPal']],
  ['NL','Netherlands','EUR',['iDEAL','Card']],
  ['PL','Poland','PLN',['BLIK','Card','Przelewy24']],
  ['UA','Ukraine','UAH',['Card','PrivatBank']],
  ['RU','Russia','RUB',['Card','SBP']],
  ['AR','Argentina','ARS',['Mercado Pago','Card']],
  ['CO','Colombia','COP',['PSE','Nequi','Card']],
  ['CL','Chile','CLP',['Webpay','Card']],
  ['PE','Peru','PEN',['Yape','Card']],
  ['VE','Venezuela','VES',['Pago Movil','Card']],
  ['EC','Ecuador','USD',['Card','Bank Transfer']],
  ['MA','Morocco','MAD',['Card','CIH','Cash']],
  ['DZ','Algeria','DZD',['CIB','Edahabia']],
  ['TN','Tunisia','TND',['Card','Flouci']],
  ['SN','Senegal','XOF',['Orange Money','Wave','Card']],
  ['CI','Ivory Coast','XOF',['Orange Money','MTN MoMo','Wave']],
  ['CM','Cameroon','XAF',['MTN MoMo','Orange Money']],
  ['CD','DR Congo','CDF',['M-Pesa','Orange Money','Airtel Money']],
  ['ET','Ethiopia','ETB',['Telebirr','CBE Birr']],
  ['AO','Angola','AOA',['Multicaixa','Card']],
  ['MZ','Mozambique','MZN',['M-Pesa','e-Mola']],
  ['ZM','Zambia','ZMW',['MTN MoMo','Airtel Money']],
  ['ZW','Zimbabwe','ZWG',['EcoCash','Card']],
  ['BW','Botswana','BWP',['Orange Money','Card']],
  ['NA','Namibia','NAD',['Card','EFT']],
  ['MG','Madagascar','MGA',['MVola','Orange Money']],
  ['ML','Mali','XOF',['Orange Money','Moov Money']],
  ['BF','Burkina Faso','XOF',['Orange Money','Moov Money']],
  ['NE','Niger','XOF',['Orange Money','Airtel Money']],
  ['TD','Chad','XAF',['Airtel Money','Moov Money']],
  ['SO','Somalia','SOS',['EVC Plus','Card']],
  ['SD','Sudan','SDG',['Bank Transfer']],
  ['SS','South Sudan','SSP',['MTN MoMo']],
  ['MR','Mauritania','MRU',['Bankily','Masrvi']],
  ['GM','Gambia','GMD',['Wave','Afrimoney']],
  ['GN','Guinea','GNF',['Orange Money','MTN MoMo']],
  ['BJ','Benin','XOF',['MTN MoMo','Moov Money']],
  ['TG','Togo','XOF',['Flooz','TMoney']],
  ['SL','Sierra Leone','SLE',['Orange Money','Afrimoney']],
  ['LR','Liberia','LRD',['MTN MoMo','Orange Money']],
  ['MW','Malawi','MWK',['Airtel Money','TNM Mpamba']],
  ['MU','Mauritius','MUR',['MCB Juice','Card']],
  ['SC','Seychelles','SCR',['Card']],
  ['CV','Cape Verde','CVE',['Card']],
  ['ST','Sao Tome and Principe','STN',['Card']],
  ['KM','Comoros','KMF',['Orange Money']],
  ['DJ','Djibouti','DJF',['D-Money']],
  ['ER','Eritrea','ERN',['Cash']],
  ['CF','Central African Republic','XAF',['Orange Money']],
  ['CG','Congo','XAF',['MTN MoMo','Airtel Money']],
  ['GA','Gabon','XAF',['Airtel Money','Moov Money']],
  ['GQ','Equatorial Guinea','XAF',['Mobile Money']],
  ['LS','Lesotho','LSL',['M-Pesa','EcoCash']],
  ['SZ','Eswatini','SZL',['MTN MoMo']],
  ['AF','Afghanistan','AFN',['Mobile Money']],
  ['IQ','Iraq','IQD',['ZainCash','Card']],
  ['IR','Iran','IRR',['Card']],
  ['SY','Syria','SYP',['Cash']],
  ['LB','Lebanon','LBP',['Card','Whish']],
  ['JO','Jordan','JOD',['Card','CliQ']],
  ['IL','Israel','ILS',['Card','Bit']],
  ['PS','Palestine','ILS',['Jawwal Pay','Card']],
  ['YE','Yemen','YER',['Cash']],
  ['OM','Oman','OMR',['Card']],
  ['QA','Qatar','QAR',['Card','Apple Pay']],
  ['KW','Kuwait','KWD',['KNET','Card']],
  ['BH','Bahrain','BHD',['BenefitPay','Card']],
  ['LK','Sri Lanka','LKR',['Card','Bank Transfer']],
  ['NP','Nepal','NPR',['eSewa','Khalti']],
  ['MM','Myanmar','MMK',['KBZPay','Wave Money']],
  ['KH','Cambodia','KHR',['ABA Pay','Wing']],
  ['LA','Laos','LAK',['BCEL One']],
  ['BN','Brunei','BND',['Card']],
  ['TL','Timor-Leste','USD',['Card']],
  ['MN','Mongolia','MNT',['QPay','Card']],
  ['KZ','Kazakhstan','KZT',['Kaspi','Card']],
  ['UZ','Uzbekistan','UZS',['Click','Payme','Card']],
  ['KG','Kyrgyzstan','KGS',['Mbank','Card']],
  ['TJ','Tajikistan','TJS',['Card']],
  ['TM','Turkmenistan','TMT',['Card']],
  ['AZ','Azerbaijan','AZN',['Card']],
  ['GE','Georgia','GEL',['Card']],
  ['AM','Armenia','AMD',['Idram','Card']],
  ['BY','Belarus','BYN',['Card']],
  ['MD','Moldova','MDL',['Card']],
  ['RS','Serbia','RSD',['Card']],
  ['BA','Bosnia and Herzegovina','BAM',['Card']],
  ['ME','Montenegro','EUR',['Card']],
  ['MK','North Macedonia','MKD',['Card']],
  ['AL','Albania','ALL',['Card']],
  ['XK','Kosovo','EUR',['Card']],
  ['CH','Switzerland','CHF',['Card','Twint']],
  ['AT','Austria','EUR',['Card','SEPA']],
  ['BE','Belgium','EUR',['Bancontact','Card']],
  ['PT','Portugal','EUR',['MB Way','Card']],
  ['GR','Greece','EUR',['Card']],
  ['IE','Ireland','EUR',['Card','SEPA']],
  ['SE','Sweden','SEK',['Swish','Card','Klarna']],
  ['NO','Norway','NOK',['Vipps','Card']],
  ['DK','Denmark','DKK',['MobilePay','Card']],
  ['FI','Finland','EUR',['Card','MobilePay']],
  ['IS','Iceland','ISK',['Card']],
  ['CZ','Czechia','CZK',['Card']],
  ['SK','Slovakia','EUR',['Card']],
  ['HU','Hungary','HUF',['Card']],
  ['RO','Romania','RON',['Card']],
  ['BG','Bulgaria','BGN',['Card']],
  ['HR','Croatia','EUR',['Card']],
  ['SI','Slovenia','EUR',['Card']],
  ['LT','Lithuania','EUR',['Card']],
  ['LV','Latvia','EUR',['Card']],
  ['EE','Estonia','EUR',['Card']],
  ['CY','Cyprus','EUR',['Card']],
  ['MT','Malta','EUR',['Card']],
  ['LU','Luxembourg','EUR',['Card']],
  ['NZ','New Zealand','NZD',['Card','PayPal']],
  ['FJ','Fiji','FJD',['M-PAiSA']],
  ['PG','Papua New Guinea','PGK',['Card']],
  ['CU','Cuba','CUP',['Card']],
  ['DO','Dominican Republic','DOP',['Card']],
  ['GT','Guatemala','GTQ',['Card']],
  ['HN','Honduras','HNL',['Tigo Money','Card']],
  ['SV','El Salvador','USD',['Card','Bitcoin']],
  ['NI','Nicaragua','NIO',['Card']],
  ['CR','Costa Rica','CRC',['SINPE Movil','Card']],
  ['PA','Panama','PAB',['Yappy','Card']],
  ['JM','Jamaica','JMD',['Card']],
  ['TT','Trinidad and Tobago','TTD',['Card']],
  ['BS','Bahamas','BSD',['Card']],
  ['BZ','Belize','BZD',['Card']],
  ['GY','Guyana','GYD',['Card']],
  ['SR','Suriname','SRD',['Card']],
  ['BO','Bolivia','BOB',['QR Simple','Card']],
  ['PY','Paraguay','PYG',['Tigo Money','Card']],
  ['UY','Uruguay','UYU',['Card','Mercado Pago']],
  ['HT','Haiti','HTG',['MonCash','NatCash']],
  ['PR','Puerto Rico','USD',['Card','ATH Movil']],
  // Reconciled with the website copy (2026-12-11 bug round): the same
  // 201-country selector on both copies, so a customer who can pick
  // their country on one copy can pick it on the other.
  ['LY','Libya','LYD',['Card','Bank transfer']],
  ['BI','Burundi','BIF',['EcoCash','Lumicash','Card']],
  ['GW','Guinea-Bissau','XOF',['Orange Money','Card']],
  ['BT','Bhutan','BTN',['Card','Bank transfer']],
  ['MV','Maldives','MVR',['Card','Bank transfer']],
  ['CN','China','CNY',['Alipay','WeChat Pay','Card']],
  ['HK','Hong Kong','HKD',['Card','FPS','AlipayHK']],
  ['TW','Taiwan','TWD',['Card','LINE Pay','Bank transfer']],
  ['MO','Macao','MOP',['Card','MPay']],
  ['BB','Barbados','BBD',['Card','Bank transfer']],
  ['SB','Solomon Islands','SBD',['Card','Bank transfer']],
  ['TO','Tonga','TOP',['Card','Bank transfer']],
  ['WS','Samoa','WST',['Card','Bank transfer']],
  ['VU','Vanuatu','VUV',['Card','Bank transfer']],
  ['KP','North Korea','KPW',['Crypto']],
  ['AG','Antigua and Barbuda','XCD',['Card','Bank transfer']],
  ['DM','Dominica','XCD',['Card','Bank transfer']],
  ['GD','Grenada','XCD',['Card','Bank transfer']],
  ['KN','Saint Kitts and Nevis','XCD',['Card','Bank transfer']],
  ['LC','Saint Lucia','XCD',['Card','Bank transfer']],
  ['VC','Saint Vincent and the Grenadines','XCD',['Card','Bank transfer']],
  ['AD','Andorra','EUR',['Card','PayPal']],
  ['LI','Liechtenstein','CHF',['Card','PayPal']],
  ['MC','Monaco','EUR',['Card','PayPal']],
  ['SM','San Marino','EUR',['Card','PayPal']],
  ['VA','Vatican City','EUR',['Card']],
  ['KI','Kiribati','AUD',['Card','Bank transfer']],
  ['MH','Marshall Islands','USD',['Card','Bank transfer']],
  ['FM','Micronesia','USD',['Card','Bank transfer']],
  ['NR','Nauru','AUD',['Card','Bank transfer']],
  ['PW','Palau','USD',['Card','Bank transfer']],
  ['TV','Tuvalu','AUD',['Card','Bank transfer']],
  ['GU','Guam','USD',['Card','PayPal']],
];
// International calling code for every selector country — the
// WhatsApp country selector (main + reseller) lists ALL of these.
const CALLING_CODES = { KE:'254', UG:'256', TZ:'255', RW:'250', NG:'234', GH:'233', ZA:'27', ID:'62', BR:'55', IN:'91', PH:'63', MX:'52', SA:'966', EG:'20', PK:'92', BD:'880', US:'1', GB:'44', CA:'1', AE:'971', TR:'90', VN:'84', TH:'66', MY:'60', SG:'65', JP:'81', KR:'82', AU:'61', DE:'49', FR:'33', ES:'34', IT:'39', NL:'31', PL:'48', UA:'380', RU:'7', AR:'54', CO:'57', CL:'56', PE:'51', VE:'58', EC:'593', MA:'212', DZ:'213', TN:'216', SN:'221', CI:'225', CM:'237', CD:'243', ET:'251', AO:'244', MZ:'258', ZM:'260', ZW:'263', BW:'267', NA:'264', MG:'261', ML:'223', BF:'226', NE:'227', TD:'235', SO:'252', SD:'249', SS:'211', MR:'222', GM:'220', GN:'224', BJ:'229', TG:'228', SL:'232', LR:'231', MW:'265', MU:'230', SC:'248', CV:'238', ST:'239', KM:'269', DJ:'253', ER:'291', CF:'236', CG:'242', GA:'241', GQ:'240', LS:'266', SZ:'268', AF:'93', IQ:'964', IR:'98', SY:'963', LB:'961', JO:'962', IL:'972', PS:'970', YE:'967', OM:'968', QA:'974', KW:'965', BH:'973', LK:'94', NP:'977', MM:'95', KH:'855', LA:'856', BN:'673', TL:'670', MN:'976', KZ:'7', UZ:'998', KG:'996', TJ:'992', TM:'993', AZ:'994', GE:'995', AM:'374', BY:'375', MD:'373', RS:'381', BA:'387', ME:'382', MK:'389', AL:'355', XK:'383', CH:'41', AT:'43', BE:'32', PT:'351', GR:'30', IE:'353', SE:'46', NO:'47', DK:'45', FI:'358', IS:'354', CZ:'420', SK:'421', HU:'36', RO:'40', BG:'359', HR:'385', SI:'386', LT:'370', LV:'371', EE:'372', CY:'357', MT:'356', LU:'352', NZ:'64', FJ:'679', PG:'675', CU:'53', DO:'1809', GT:'502', HN:'504', SV:'503', NI:'505', CR:'506', PA:'507', JM:'1876', TT:'1868', BS:'1242', BZ:'501', GY:'592', SR:'597', BO:'591', PY:'595', UY:'598', HT:'509', PR:'1787', LY:'218', BI:'257', GW:'245', BT:'975', MV:'960', CN:'86', HK:'852', TW:'886', MO:'853', BB:'1246', SB:'677', TO:'676', WS:'685', VU:'678', KP:'850', AG:'1268', DM:'1767', GD:'1473', KN:'1869', LC:'1758', VC:'1784', AD:'376', LI:'423', MC:'377', SM:'378', VA:'379', KI:'686', MH:'692', FM:'691', NR:'674', PW:'680', TV:'688', GU:'1671' };
const COUNTRIES = COUNTRY_ROWS.map(([code, name, currency, methods]) => ({ code, name, currency, methods, callingCode: CALLING_CODES[code] || '' }));

const FALLBACK_RATES = { // units per 1 USD — offline fallback, refreshed by live FX when online.
  // Covers EVERY currency used by COUNTRIES above: a currency missing here
  // would silently price at 1:1 with USD whenever live FX is unreachable.
  // Values are approximate — live rates replace them whenever the FX
  // service can be reached.
  USD:1, EUR:0.92, GBP:0.79, KES:129, UGX:3750, TZS:2500, RWF:1300, NGN:1550, GHS:12.2,
  ZAR:17.4, EGP:48, MAD:10, IDR:16400, BRL:5.7, INR:84, PHP:59, MXN:20, SAR:3.75, AED:3.67,
  PKR:278, BDT:110, TRY:34, THB:33, VND:25400, JPY:155, KRW:1380, CNY:7.25, AUD:1.52,
  CAD:1.36, CHF:0.88, PLN:3.95, UAH:41, RUB:90, XOF:605, XAF:605, ETB:57,
  KZT:470, UZS:12700, LKR:300, NPR:134, MMK:2100, KHR:4100, SGD:1.34, MYR:4.7, HKD:7.8,
  ARS:1200, COP:4200, CLP:950, PEN:3.8, VES:290, DZD:132, TND:3.1, CDF:2800, AOA:920,
  MZN:64, ZMW:24, ZWG:13.5, BWP:13.6, NAD:17.4, MGA:4600, SOS:571, SDG:600, SSP:4700,
  MRU:39.7, GMD:72, GNF:8600, SLE:22.5, LRD:190, MWK:1740, MUR:46, SCR:14.5, CVE:102,
  STN:22.7, KMF:453, DJF:178, ERN:15, LSL:17.4, SZL:17.4, AFN:66, IQD:1310, IRR:42000,
  SYP:13000, LBP:89500, JOD:0.71, ILS:3.7, YER:250, OMR:0.385, QAR:3.64, KWD:0.31,
  BHD:0.376, LAK:21600, BND:1.34, MNT:3400, KGS:87, TJS:10.9, TMT:3.5, AZN:1.7,
  GEL:2.7, AMD:387, BYN:3.25, MDL:17.5, RSD:108, BAM:1.8, MKD:56.5, ALL:92,
  SEK:10.4, NOK:10.6, DKK:6.87, ISK:138, CZK:23.2, HUF:365, RON:4.6, BGN:1.8,
  NZD:1.68, FJD:2.25, PGK:4.1, CUP:24, DOP:60, GTQ:7.8, HNL:25, NIO:36.8, CRC:510,
  PAB:1, JMD:157, TTD:6.8, BSD:1, BZD:2, GYD:209, SRD:38, BOB:6.9, PYG:7900,
  UYU:42, HTG:131,
  LYD:6.49, BIF:3009, BTN:92.6, MVR:15.44, TWD:33, MOP:8.06, BBD:2,
  SBD:8.08, TOP:2.43, WST:2.82, VUV:122, KPW:900, XCD:2.7,
};

let ratesCache = null;
let ratesCacheAt = 0;
const RATES_TTL_MS = 12 * 3600 * 1000;
// A rate is only usable if it is a positive finite number: a poisoned /
// glitched FX reply (0, negative, string) must never reprice the shop.
function cleanRates(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const n = Number(v);
    // Sanity-bound against the offline table: a glitched/poisoned rate
    // 1000x off must be dropped (fallback serves that currency), never
    // silently reprice the whole shop. 50x headroom is far beyond any
    // real FX move between refreshes.
    const fb = FALLBACK_RATES[k];
    if (/^[A-Z]{3}$/.test(k) && Number.isFinite(n) && n > 0 && (!fb || (n >= fb / 50 && n <= fb * 50))) out[k] = n;
  }
  return out.KES && out.USD ? out : null;
}
const knownCurrency = (c) => c === 'USD' || Object.prototype.hasOwnProperty.call(FALLBACK_RATES, c);
let ratesRefreshInFlight = null;
function refreshRates() {
  if (ratesRefreshInFlight) return ratesRefreshInFlight;
  ratesRefreshInFlight = (async () => {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 6000);
      const res = await fetch('https://open.er-api.com/v6/latest/USD', { signal: ctrl.signal });
      const data = await res.json(); // timer armed until body read (slow-drip guard)
      clearTimeout(t);
      const clean = cleanRates(data && data.rates);
      if (clean) {
        ratesCache = clean; ratesCacheAt = Date.now();
        setSetting('fx_cache', JSON.stringify(clean));
        setSetting('fx_cache_at', String(Date.now()));
        return;
      }
      throw new Error('bad fx reply');
    } catch (_) {
      // Failure backoff: retry in 5 minutes, not on every request
      // (expired-cache + FX-down previously made every pricing call
      // pay the 6s fetch timeout).
      if (!ratesCache) ratesCache = FALLBACK_RATES;
      ratesCacheAt = Date.now() - RATES_TTL_MS + 5 * 60 * 1000;
    } finally { ratesRefreshInFlight = null; }
  })();
  return ratesRefreshInFlight;
}
async function getRates() {
  // Stale-while-revalidate: pricing must NEVER block on the FX network
  // (chaos round: cold catalogue took 6.6s waiting out the FX timeout).
  // Serve memory/DB cache or the offline fallback immediately and
  // refresh in the background when stale.
  if (ratesCache && Date.now() - ratesCacheAt < RATES_TTL_MS) return ratesCache;
  try {
    const cached = cleanRates(JSON.parse(getSetting('fx_cache') || 'null'));
    const at = Number(getSetting('fx_cache_at') || 0);
    if (cached && (!ratesCache || at > ratesCacheAt)) { ratesCache = cached; ratesCacheAt = at; }
  } catch (_) {}
  if (!ratesCache) { ratesCache = FALLBACK_RATES; ratesCacheAt = 0; }
  if (Date.now() - ratesCacheAt >= RATES_TTL_MS) refreshRates().catch(() => {});
  return ratesCache;
}

/** Convert an amount in `from` currency to USD micro-units. */
async function toUsdMicro(amount, from) {
  if (!from || from === 'USD') return Math.round(amount * 1e6);
  const rates = await getRates();
  const r = rates[from] || FALLBACK_RATES[from];
  // Unknown currency must NEVER convert 1:1 with USD — that silently
  // misprices provider costs / deposits by orders of magnitude.
  if (!r) throw new Error(`Unknown currency: ${from}`);
  return Math.round((amount / r) * 1e6);
}
/** Convert USD micro-units to a display amount in `to` currency. */
async function fromUsdMicro(micro, to) {
  if (!to || to === 'USD') return micro / 1e6;
  const rates = await getRates();
  const r = rates[to] || FALLBACK_RATES[to];
  if (!r) throw new Error(`Unknown currency: ${to}`);
  return (micro / 1e6) * r;
}
/**
 * Decimals for a display amount: exactly zero gets 2 ("0.00"); ordinary
 * amounts 2–4; tiny non-zero amounts get as many as they need (up to
 * 10) so a real amount NEVER renders as zero — in strong currencies
 * like KWD/OMR/BHD even 6 decimals round a micro-amount to 0.000000.
 */
function decimalsFor(abs) {
  if (abs === 0) return 2;
  if (abs >= 1) return 2;
  if (abs >= 0.01) return 4;
  let dec = 6;
  while (dec < 10 && Number(abs.toFixed(dec)) === 0) dec += 2;
  return dec;
}
/** Format USD micro as a display-currency price string. */
const formatters = new Map(); // Intl.NumberFormat construction per service made a 5,000-service catalogue crawl
function fmtNum(amt, locale, dec) {
  const key = `${locale || 'en-US'}|${dec}`;
  let f = formatters.get(key);
  if (!f) { f = new Intl.NumberFormat(locale || 'en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec }); formatters.set(key, f); }
  return f.format(amt);
}
async function formatPrice(micro, currency, locale) {
  const amt = await fromUsdMicro(micro, currency);
  const dec = decimalsFor(Math.abs(amt));
  return `${currency} ${fmtNum(amt, locale, dec)}`;
}
/**
 * Format USD micro as Kenyan Shillings ("KSh …") via the same single
 * conversion path (fromUsdMicro with KES). Used for admin-side pricing and
 * profit displays only; stored/base amounts stay in USD micro.
 */
async function formatKsh(micro) {
  const amt = await fromUsdMicro(micro, 'KES');
  const dec = decimalsFor(Math.abs(amt));
  return `KSh ${fmtNum(amt, 'en-US', dec)}`;
}

const countryByCode = (code) => COUNTRIES.find((c) => c.code === code) || COUNTRIES[0];

module.exports = { COUNTRIES, CALLING_CODES, FALLBACK_RATES, getRates, toUsdMicro, fromUsdMicro, formatPrice, formatKsh, countryByCode, knownCurrency };
