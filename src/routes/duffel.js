// Vols internationaux via l'API Duffel (https://duffel.com)
//
// Parcours choisi : « réservé après validation »
//   1. Le client cherche un vol : GET /duffel/search  -> offres Duffel converties en FCFA (+ commission Taama Sira)
//   2. Il paie Taama Sira : POST /duffel/book        -> réservation Taama « En attente » (rien n'est encore acheté chez Duffel)
//   3. L'admin vérifie le paiement puis clique « Émettre le billet » : POST /admin/duffel/:id/issue
//      -> le billet est acheté chez Duffel (paiement sur le solde Duffel), le PNR est enregistré, la réservation passe « Confirmé ».
//
// Variables Railway :
//   DUFFEL_ACCESS_TOKEN       jeton Duffel (duffel_test_… pour les essais, duffel_live_… pour les vrais billets)
//   DUFFEL_ORDER_FEE_FCFA     frais Duffel par billet, ajoutés au coût (défaut 2000 FCFA ≈ 3 $)
//   DUFFEL_FALLBACK_EMAIL     e-mail mis sur le billet si le client n'en donne pas (défaut billets@taamasira.com)
//   DUFFEL_FX_USD / _GBP / …  taux de secours en FCFA si le service de change ne répond pas
//
// Détection de fraude Duffel (active à partir du 1er février 2027) :
//   - l'adresse IP et le navigateur (user agent) du client sont notés au moment où il réserve (POST /duffel/book),
//     puis envoyés à Duffel à l'émission du billet (en-têtes x-duffel-device-ip et x-duffel-device-user-agent) ;
//   - si Duffel bloque un billet pour risque de fraude, la réservation passe « bloqué » et ne peut plus être émise :
//     on ne réessaie jamais, et le numéro de demande Duffel est gardé pour leur support. Le client ne voit jamais la raison.
const express = require('express');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const net = require('net');
const pool = require('../db');
const { getLiveCommissionRate } = require('../utils/finance');
const { notifyUser } = require('../utils/userPush');
const adminEvents = require('../adminEvents');
const { simulatedPaymentsAllowed } = require('../utils/payments');
const { viaMoneroo } = require('../utils/moneroo');

const API = 'https://api.duffel.com';
const EUR_XOF = 655.957; // parité fixe
const FX_BUFFER = 1.02; // marge de change (Duffel prend ~2 % sur la conversion)
const FALLBACK_FX = { EUR: EUR_XOF, USD: 610, GBP: 770, CHF: 690, CAD: 445, MAD: 61, XOF: 1 };

function token() { return String(process.env.DUFFEL_ACCESS_TOKEN || '').trim(); }
function isEnabled() { return Boolean(token()); }
function isTestMode() { return token().startsWith('duffel_test_'); }

async function duffel(method, path, body, extraHeaders) {
  const res = await fetch(API + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + token(),
      'Duffel-Version': 'v2',
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(extraHeaders || {}),
    },
    body: body ? JSON.stringify({ data: body }) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = (json.errors && json.errors[0]) || {};
    const err = new Error(e.message || e.title || `Duffel ${res.status}`);
    err.status = res.status;
    err.code = e.code;
    err.type = e.type;
    // Numéro de la demande, à donner au support Duffel si un refus paraît faux
    err.requestId = res.headers.get('x-request-id') || (json.meta && json.meta.request_id) || null;
    throw err;
  }
  return json.data;
}

// ---------- Appareil du client (pour la détection de fraude Duffel) ----------
// Sur Railway, l'en-tête X-Real-IP donne l'adresse IP réelle du client.
function clientIp(req) {
  const candidates = [
    req.headers['x-real-ip'],
    String(req.headers['x-forwarded-for'] || '').split(',').pop(),
    req.socket && req.socket.remoteAddress,
  ];
  for (const raw of candidates) {
    const ip = String(raw || '').trim().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '');
    if (net.isIP(ip)) return ip;
  }
  return null;
}
function deviceDetails(req) {
  const ua = String(req.headers['user-agent'] || '').replace(/[\r\n]/g, ' ').trim().slice(0, 512);
  return { ip: clientIp(req), user_agent: ua || null, captured_at: new Date().toISOString() };
}
// En-têtes acceptés par Duffel à la création d'une commande (facultatifs : une valeur invalide est ignorée)
function deviceHeaders(device) {
  const h = {};
  if (device && device.ip && net.isIP(device.ip)) h['x-duffel-device-ip'] = device.ip;
  if (device && device.user_agent) h['x-duffel-device-user-agent'] = device.user_agent;
  return h;
}
function isFraudBlock(err) {
  return Boolean(err && (err.type === 'fraud_error' || err.code === 'high_fraud_risk'));
}

// ---------- Villes -> codes IATA ----------
const CITY_IATA = {
  bamako: 'BKO', dakar: 'DSS', abidjan: 'ABJ', lome: 'LFW', casablanca: 'CMN', nouakchott: 'NKC',
  'addis-abeba': 'ADD', 'addis abeba': 'ADD', tunis: 'TUN', istanbul: 'IST', paris: 'PAR', conakry: 'CKY',
  gao: 'GAQ', kayes: 'KYS', mopti: 'MZI', tombouctou: 'TOM', ouagadougou: 'OUA', niamey: 'NIM',
  accra: 'ACC', lagos: 'LOS', cotonou: 'COO', bruxelles: 'BRU', marseille: 'MRS', lyon: 'LYS',
  madrid: 'MAD', londres: 'LON', rome: 'ROM', dubai: 'DXB', dubaï: 'DXB', djeddah: 'JED', jeddah: 'JED',
  'le caire': 'CAI', alger: 'ALG', nairobi: 'NBO', libreville: 'LBV', douala: 'DLA', kinshasa: 'FIH',
  'new york': 'NYC', montreal: 'YMQ', banjul: 'BJL', freetown: 'FNA', bissau: 'OXB', praia: 'RAI',
  'guangzhou': 'CAN', 'canton': 'CAN', 'pekin': 'BJS', 'washington': 'WAS', 'francfort': 'FRA', 'doha': 'DOH',
};
function normCity(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\(.*\)/, '').trim();
}
function toIata(city) {
  const raw = String(city || '').trim();
  if (/^[A-Za-z]{3}$/.test(raw)) return raw.toUpperCase();
  const n = normCity(raw);
  return CITY_IATA[n] || CITY_IATA[n.replace(/-/g, ' ')] || null;
}

// ---------- Prix en FCFA ----------
let fxCache = { at: 0, rates: null };
async function rateToXof(currency) {
  const cur = String(currency || '').toUpperCase();
  if (cur === 'XOF') return 1;
  if (cur === 'EUR') return EUR_XOF;
  try {
    if (!fxCache.rates || Date.now() - fxCache.at > 12 * 3600_000) {
      const r = await fetch('https://open.er-api.com/v6/latest/EUR');
      const j = await r.json();
      if (j && j.rates && j.rates.USD) fxCache = { at: Date.now(), rates: j.rates };
    }
    const perEur = fxCache.rates && Number(fxCache.rates[cur]);
    if (perEur > 0) return (EUR_XOF / perEur) * FX_BUFFER;
  } catch (_) { /* service de change indisponible : taux de secours */ }
  const env = Number(process.env['DUFFEL_FX_' + cur]);
  if (env > 0) return env;
  if (FALLBACK_FX[cur]) return FALLBACK_FX[cur] * FX_BUFFER;
  throw new Error('Devise non prise en charge : ' + cur);
}
function orderFeeFcfa() {
  const v = Number(process.env.DUFFEL_ORDER_FEE_FCFA);
  return Number.isFinite(v) && v >= 0 ? Math.round(v) : 2000;
}
// coût (billet Duffel + frais Duffel) puis commission Taama Sira, arrondi à la centaine supérieure
async function priceFcfa(amount, currency) {
  const cost = Number(amount) * (await rateToXof(currency)) + orderFeeFcfa();
  const rate = await getLiveCommissionRate('flight');
  const total = Math.ceil((cost * (1 + rate / 100)) / 100) * 100;
  return { total, cost: Math.round(cost), commission: total - Math.round(cost), rate };
}

// ---------- Offres -> format "trajet" de l'appli ----------
const hhmm = (iso) => (String(iso || '').match(/T(\d{2}:\d{2})/) || [])[1] || null;
function signature(offer) {
  const s = offer.slices && offer.slices[0];
  return (s ? s.segments : []).map((g) => `${(g.marketing_carrier || {}).iata_code}${g.marketing_carrier_flight_number}@${g.departing_at}`).join('|');
}
function baggageText(offer) {
  const s = offer.slices && offer.slices[0];
  const seg = s && s.segments && s.segments[0];
  const bags = (seg && seg.passengers && seg.passengers[0] && seg.passengers[0].baggages) || [];
  const checked = bags.filter((b) => b.type === 'checked').reduce((n, b) => n + Number(b.quantity || 0), 0);
  const cabin = bags.filter((b) => b.type === 'carry_on').reduce((n, b) => n + Number(b.quantity || 0), 0);
  const parts = [];
  if (checked) parts.push(`${checked} bagage${checked > 1 ? 's' : ''} en soute`);
  if (cabin) parts.push(`${cabin} bagage${cabin > 1 ? 's' : ''} cabine`);
  return parts.join(' · ') || 'Bagage cabine selon la compagnie';
}
async function mapOffer(offer, fromLabel, toLabel) {
  const s = offer.slices[0];
  const segs = s.segments || [];
  const first = segs[0] || {}, last = segs[segs.length - 1] || {};
  const p = await priceFcfa(offer.total_amount, offer.total_currency);
  const refund = offer.conditions && offer.conditions.refund_before_departure;
  return {
    id: 'duffel:' + offer.id,
    source: 'duffel',
    offerId: offer.id,
    company: (offer.owner && offer.owner.name) || (first.marketing_carrier && first.marketing_carrier.name) || 'Compagnie aérienne',
    airlineLogo: (offer.owner && offer.owner.logo_symbol_url) || null,
    flightNo: segs.map((g) => `${(g.marketing_carrier || {}).iata_code || ''}${g.marketing_carrier_flight_number || ''}`).join(' + '),
    dep: fromLabel, dest: toLabel,
    depStation: [first.origin && first.origin.iata_code, first.origin && first.origin.name].filter(Boolean).join(' · '),
    arrStation: [last.destination && last.destination.iata_code, last.destination && last.destination.name].filter(Boolean).join(' · '),
    dateIso: String(first.departing_at || '').slice(0, 10) || null,
    timeHHMM: hhmm(first.departing_at),
    arrTime: hhmm(last.arriving_at),
    arrDate: String(last.arriving_at || '').slice(0, 10) || null,
    duration: s.duration || null,
    stops: Math.max(0, segs.length - 1),
    via: segs.slice(0, -1).map((g) => g.destination && (g.destination.city_name || g.destination.iata_code)).filter(Boolean),
    seats: null,
    priceRaw: p.total,
    baggage: baggageText(offer),
    refundable: refund ? Boolean(refund.allowed) : null,
    expiresAt: offer.expires_at || null,
    ratingAvg: null, ratingCount: 0,
  };
}

async function searchOffers({ origin, destination, date, adults }) {
  const req = await duffel('POST', '/air/offer_requests?return_offers=true&supplier_timeout=20000', {
    slices: [{ origin, destination, departure_date: date }],
    passengers: Array.from({ length: adults }, () => ({ type: 'adult' })),
    cabin_class: 'economy',
  });
  return (req.offers || []).sort((a, b) => Number(a.total_amount) - Number(b.total_amount));
}

// ---------- Routes client ----------
const pub = express.Router();
function requireAuth(req, res, next) {
  const t = (req.headers.authorization || '').startsWith('Bearer ') ? req.headers.authorization.slice(7) : null;
  if (!t) return res.status(401).json({ error: 'Non authentifié' });
  try { req.user = jwt.verify(t, process.env.JWT_SECRET); next(); } catch { res.status(401).json({ error: 'Token invalide ou expiré' }); }
}

const searchCache = new Map(); // évite de relancer Duffel pour la même recherche pendant 5 min
pub.get('/search', async (req, res) => {
  if (!isEnabled()) return res.json({ enabled: false, results: [] });
  const fromLabel = String(req.query.from || '').slice(0, 80);
  const toLabel = String(req.query.to || '').slice(0, 80);
  const date = String(req.query.date || '');
  const origin = toIata(fromLabel), destination = toIata(toLabel);
  if (!origin || !destination) return res.json({ enabled: true, results: [], message: "Ville non reconnue pour les vols en ligne (essayez le code de l'aéroport, ex. BKO)." });
  if (origin === destination) return res.json({ enabled: true, results: [] });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < new Date().toISOString().slice(0, 10)) return res.status(400).json({ error: 'Date invalide' });
  const key = [origin, destination, date].join('|');
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60_000) return res.json({ enabled: true, test: isTestMode(), results: hit.results.map((r) => ({ ...r, dep: fromLabel, dest: toLabel })) });
  try {
    const offers = (await searchOffers({ origin, destination, date, adults: 1 })).slice(0, 25);
    const results = [];
    for (const o of offers) { try { results.push(await mapOffer(o, fromLabel, toLabel)); } catch (_) { /* devise inconnue : offre ignorée */ } }
    searchCache.set(key, { at: Date.now(), results });
    if (searchCache.size > 300) searchCache.delete(searchCache.keys().next().value);
    return res.json({ enabled: true, test: isTestMode(), results });
  } catch (err) {
    console.error('duffel search:', err.message);
    return res.json({ enabled: true, results: [], message: 'Les vols internationaux en ligne sont momentanément indisponibles.' });
  }
});

function makeReference() { return 'TM-' + crypto.randomBytes(5).toString('hex').toUpperCase(); }
const ISO_COUNTRY = { mali: 'ML', senegal: 'SN', 'cote d\'ivoire': 'CI', 'cote divoire': 'CI', guinee: 'GN', 'burkina faso': 'BF', niger: 'NE', mauritanie: 'MR', france: 'FR', maroc: 'MA', togo: 'TG', benin: 'BJ', ghana: 'GH', nigeria: 'NG', cameroun: 'CM', gabon: 'GA', tunisie: 'TN', algerie: 'DZ', 'etats-unis': 'US', canada: 'CA', belgique: 'BE', espagne: 'ES', italie: 'IT', 'royaume-uni': 'GB', turquie: 'TR', chine: 'CN', gambie: 'GM' };
function countryCode(s, fallback) {
  const raw = String(s || '').trim();
  if (/^[A-Za-z]{2}$/.test(raw)) return raw.toUpperCase();
  return ISO_COUNTRY[normCity(raw)] || fallback || null;
}
function e164(phone) {
  let d = String(phone || '').replace(/[^\d+]/g, '');
  if (d.startsWith('00')) d = '+' + d.slice(2);
  if (!d.startsWith('+')) d = /^\d{8}$/.test(d) ? '+223' + d : '+' + d;
  return /^\+\d{8,15}$/.test(d) ? d : null;
}

pub.post('/book', requireAuth, async (req, res) => {
  if (!isEnabled()) return res.status(503).json({ error: 'Vols internationaux en ligne non activés' });
  const b = req.body || {};
  const offerId = String(b.offer_id || '').replace(/^duffel:/, '');
  const p = b.passenger || {}, c = b.contact || {};
  if (!/^off_[A-Za-z0-9]+$/.test(offerId)) return res.status(400).json({ error: 'Offre invalide' });
  const given = String(p.prenoms || '').trim(), family = String(p.nom || '').trim();
  if (!given || !family) return res.status(400).json({ error: 'Nom et prénom du passager requis' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(p.naissance || ''))) return res.status(400).json({ error: 'Date de naissance du passager requise' });
  const phone = e164(c.telephone);
  if (!phone) return res.status(400).json({ error: 'Le numéro de téléphone des coordonnées est invalide (ex. +223 70 00 00 00). Revenez à l\'étape Coordonnées pour le corriger.' });
  const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(c.email || '').trim()) ? String(c.email).trim() : null;

  let offer;
  try { offer = await duffel('GET', `/air/offers/${offerId}?return_available_services=false`); }
  catch (err) { return res.status(409).json({ error: 'Ce vol n\'est plus disponible à ce prix. Relancez la recherche.' }); }
  if (offer.expires_at && new Date(offer.expires_at) < new Date()) return res.status(409).json({ error: 'Cette offre a expiré. Relancez la recherche.' });

  const fromLabel = String(b.from || '').slice(0, 80), toLabel = String(b.to || '').slice(0, 80);
  const item = await mapOffer(offer, fromLabel, toLabel);
  const price = await priceFcfa(offer.total_amount, offer.total_currency);
  const s0 = offer.slices[0], seg0 = s0.segments[0], segN = s0.segments[s0.segments.length - 1];
  const duffelData = {
    offer_id: offer.id,
    amount: offer.total_amount,
    currency: offer.total_currency,
    cost_fcfa: price.cost,
    signature: signature(offer),
    search: { origin: seg0.origin.iata_code, destination: segN.destination.iata_code, date: String(seg0.departing_at).slice(0, 10) },
    passenger: {
      given_name: given, family_name: family, born_on: p.naissance,
      gender: /^f/i.test(String(p.sexe || '')) ? 'f' : 'm',
      title: /^f/i.test(String(p.sexe || '')) ? 'ms' : 'mr',
      email, phone_number: phone,
      doc_type: p.docType || null, doc_number: String(p.docNumero || '').trim() || null,
      doc_expires: /^\d{4}-\d{2}-\d{2}$/.test(String(p.docExpiration || '')) ? p.docExpiration : null,
      doc_country: countryCode(p.docPays, countryCode(p.nationalite, 'ML')),
    },
    identity_documents_required: Boolean(offer.passenger_identity_documents_required),
    device: deviceDetails(req), // envoyé à Duffel à l'émission (détection de fraude)
    status: 'à émettre',
    test: isTestMode(),
  };
  const isCard = viaMoneroo(b.payment_method); // payé ensuite sur la page Moneroo (carte, et Orange Money / Moov si activés)
  // Payé seulement quand l'argent est reçu (carte, webhook Mobile Money ou admin) : jamais de billet émis sans paiement
  const paidNow = !isCard && simulatedPaymentsAllowed();
  const subtitle = `${fromLabel || seg0.origin.iata_code} → ${toLabel || segN.destination.iata_code} · ${item.flightNo}`;
  const me = await pool.query('SELECT id FROM users WHERE id=$1', [req.user.userId]);
  if (!me.rows.length) return res.status(401).json({ error: "Votre session n'est plus valide. Reconnectez-vous avec votre numéro, puis refaites la réservation." }); // compte supprimé : jeton resté dans le téléphone
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Une "offre" interne, non visible dans le catalogue, pour que le vol apparaisse partout (Mes réservations, Admin)
    const lst = await client.query(
      `INSERT INTO listings (partner_id,type,title,subtitle,price_fcfa,icon,accent_color,metadata,is_active) VALUES (NULL,'flight',$1,$2,$3,'✈️','#1B2A4A',$4,FALSE) RETURNING id`,
      [item.company.slice(0, 200), subtitle.slice(0, 200), price.total, JSON.stringify({ source: 'duffel', departure: fromLabel, destination: toLabel, date: item.dateIso, time: item.timeHHMM, arrival_time: item.arrTime, flight_no: item.flightNo, stops: item.stops, departure_station: item.depStation, arrival_station: item.arrStation, baggage: item.baggage })]);
    const opts = { travel_date: item.dateIso, travel_time: item.timeHHMM, duffel: duffelData };
    let inserted;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        inserted = await client.query(
          `INSERT INTO bookings (reference,user_id,listing_id,status,price_fcfa,payment_method,passenger_name,passenger_document,contact_phone,contact_email,options,commission_rate,commission_fcfa,partner_amount_fcfa,payment_status,paid_at,payment_provider)
           VALUES ($1,$2,$3,'En attente',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$15::varchar,CASE WHEN $15::varchar='payé' THEN now() END,$14) RETURNING *`,
          [makeReference(), req.user.userId, lst.rows[0].id, price.total, String(b.payment_method || 'manuel').slice(0, 20), `${given} ${family}`, duffelData.passenger.doc_number ? `${duffelData.passenger.doc_type || 'Document'} · ${duffelData.passenger.doc_number}` : null, phone, email, opts, price.rate, price.commission, price.cost, isCard ? 'moneroo' : String(b.payment_method || 'manuel').slice(0, 20), paidNow ? 'payé' : 'en_attente']);
        break;
      } catch (e) { if (e.code !== '23505' || attempt === 2) throw e; }
    }
    if (paidNow) await client.query(`INSERT INTO financial_ledger (booking_id,partner_id,kind,amount_fcfa,description) VALUES ($1,NULL,'booking_paid',$2,$3)`, [inserted.rows[0].id, price.total, `Vol ${item.company} ${inserted.rows[0].reference}`]);
    await client.query('COMMIT');
    adminEvents.emit('booking', { id: inserted.rows[0].id, reference: inserted.rows[0].reference, status: 'En attente' });
    return res.status(201).json(inserted.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('duffel book:', err.message);
    return res.status(500).json({ error: 'Erreur serveur' });
  } finally { client.release(); }
});

// ---------- Routes admin ----------
const admin = express.Router();
function requireAdmin(req, res, next) {
  const key = req.headers['x-admin-key'];
  if (!key || key !== process.env.ADMIN_KEY) return res.status(401).json({ error: 'Non autorisé' });
  next();
}

admin.get('/duffel/pending', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT b.id, b.reference, b.status, b.price_fcfa, b.commission_fcfa, b.payment_method, b.payment_status, b.created_at,
             b.passenger_name, b.contact_phone, b.contact_email, b.options->'duffel' AS duffel,
             l.title AS listing_title, l.subtitle AS listing_subtitle, l.metadata AS listing_metadata,
             u.full_name AS user_name, u.phone AS user_phone
      FROM bookings b JOIN listings l ON l.id = b.listing_id LEFT JOIN users u ON u.id = b.user_id
      WHERE b.options::jsonb ? 'duffel'
      ORDER BY CASE WHEN b.options->'duffel'->>'status' = 'à émettre' AND b.status = 'En attente' THEN 0 ELSE 1 END, b.created_at DESC
      LIMIT 100`);
    res.json({ enabled: isEnabled(), test: isTestMode(), bookings: rows });
  } catch (err) {
    console.error('duffel pending:', err.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Retrouve une offre valide pour le même vol (l'offre d'origine expire au bout de ~30 min)
async function freshOffer(d) {
  try {
    const o = await duffel('GET', `/air/offers/${d.offer_id}?return_available_services=false`);
    if (!o.expires_at || new Date(o.expires_at) > new Date(Date.now() + 60_000)) return o;
  } catch (_) { /* expirée : on relance la recherche */ }
  const offers = await searchOffers({ ...d.search, adults: 1 });
  return offers.find((o) => signature(o) === d.signature) || null;
}

admin.post('/duffel/:id/issue', requireAdmin, async (req, res) => {
  if (!isEnabled()) return res.status(503).json({ error: 'DUFFEL_ACCESS_TOKEN manquant sur Railway' });
  const client = await pool.connect();
  let b;
  try {
    await client.query('BEGIN');
    b = (await client.query(`SELECT * FROM bookings WHERE id=$1 FOR UPDATE`, [req.params.id])).rows[0];
    const d = b && b.options && b.options.duffel;
    if (!d) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Réservation Duffel introuvable' }); }
    if (d.order_id) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Billet déjà émis (PNR ' + d.booking_reference + ')' }); }
    if (d.status === 'bloqué') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Duffel a bloqué ce billet pour risque de fraude. Ne réessaie pas : vérifie le client, puis contacte le support Duffel avec le numéro de demande ' + (d.fraud_request_id || '(inconnu)') + '.' }); }
    if (b.status !== 'En attente' || b.payment_status !== 'payé') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Réservation annulée ou non payée' }); }
    // On marque "en cours" pour éviter un double achat si on clique deux fois
    await client.query(`UPDATE bookings SET options = jsonb_set(options::jsonb, '{duffel,status}', '"en cours"') WHERE id=$1`, [b.id]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
    console.error('duffel issue lock:', err.message);
    return res.status(500).json({ error: 'Erreur serveur' });
  }
  client.release();

  const d = b.options.duffel;
  const setStatus = (patch) => pool.query(`UPDATE bookings SET options = jsonb_set(options::jsonb, '{duffel}', (options::jsonb->'duffel') || $2::jsonb) WHERE id=$1`, [b.id, JSON.stringify(patch)]);
  try {
    const offer = await freshOffer(d);
    if (!offer) {
      await setStatus({ status: 'à émettre', last_error: 'Vol plus disponible' });
      return res.status(409).json({ error: 'Ce vol n\'est plus disponible chez la compagnie. Contactez le client pour un autre vol ou un remboursement.' });
    }
    const newPrice = await priceFcfa(offer.total_amount, offer.total_currency);
    if (newPrice.cost > Number(b.price_fcfa)) {
      await setStatus({ status: 'à émettre', last_error: `Prix monté à ${newPrice.total} FCFA` });
      return res.status(409).json({ error: `Le prix du vol a augmenté (coût actuel ${newPrice.cost.toLocaleString('fr-FR')} FCFA, payé ${Number(b.price_fcfa).toLocaleString('fr-FR')} FCFA). Billet non émis.` });
    }
    const p = d.passenger;
    const pax = {
      id: offer.passengers[0].id,
      given_name: p.given_name, family_name: p.family_name, born_on: p.born_on,
      gender: p.gender, title: p.title,
      email: p.email || process.env.DUFFEL_FALLBACK_EMAIL || 'billets@taamasira.com',
      phone_number: p.phone_number,
    };
    if (offer.passenger_identity_documents_required) {
      if (!p.doc_number || !p.doc_expires) {
        await setStatus({ status: 'à émettre', last_error: 'Passeport requis' });
        return res.status(409).json({ error: 'Cette compagnie exige le numéro et la date d\'expiration du passeport. Demandez-les au client.' });
      }
      pax.identity_documents = [{ type: 'passport', unique_identifier: p.doc_number, issuing_country_code: p.doc_country || 'ML', expires_on: p.doc_expires }];
    }
    const order = await duffel('POST', '/air/orders', {
      type: 'instant',
      selected_offers: [offer.id],
      passengers: [pax],
      payments: [{ type: 'balance', currency: offer.total_currency, amount: offer.total_amount }],
      metadata: { taama_reference: b.reference },
    }, deviceHeaders(d.device));
    const tickets = (order.documents || []).filter((x) => x.type === 'electronic_ticket').map((x) => x.unique_identifier);
    const patch = { status: 'émis', order_id: order.id, booking_reference: order.booking_reference, tickets, issued_at: new Date().toISOString(), paid_amount: offer.total_amount, paid_currency: offer.total_currency, last_error: null };
    const { rows } = await pool.query(
      `UPDATE bookings SET status='Confirmé', partner_amount_fcfa=$3, commission_fcfa=price_fcfa-$3, options = jsonb_set(options::jsonb, '{duffel}', (options::jsonb->'duffel') || $2::jsonb) WHERE id=$1 RETURNING *`,
      [b.id, JSON.stringify(patch), newPrice.cost]);
    notifyUser(b.user_id, { title: 'Billet d\'avion émis ✈️', body: `${b.reference} — PNR ${order.booking_reference}. Bon voyage !`, url: `/app/?recu=${b.reference}`, tag: b.reference });
    adminEvents.emit('booking', { id: b.id, reference: b.reference, status: 'Confirmé' });
    return res.json({ success: true, booking: rows[0], pnr: order.booking_reference, tickets });
  } catch (err) {
    const rid = err.requestId || null;
    console.error('duffel issue:', err.message, rid ? '(request-id ' + rid + ')' : '');
    if (isFraudBlock(err)) {
      // Ne jamais réessayer une demande refusée pour fraude (consigne Duffel)
      await setStatus({ status: 'bloqué', fraud_request_id: rid, blocked_at: new Date().toISOString(), last_error: 'Bloqué par Duffel : risque de fraude' + (rid ? ' · demande ' + rid : '') }).catch(() => {});
      adminEvents.emit('booking', { id: b.id, reference: b.reference, status: 'Bloqué (fraude)' });
      return res.status(409).json({ error: 'Duffel a bloqué ce billet pour risque de fraude. Ne réessaie pas : vérifie le client (paiement, identité), puis contacte le support Duffel avec le numéro de demande ' + (rid || '(inconnu)') + '. Si c\'est une fraude, annule et rembourse la réservation.' });
    }
    await setStatus({ status: 'à émettre', last_error: (String(err.message) + (rid ? ' · demande ' + rid : '')).slice(0, 250) }).catch(() => {});
    return res.status(502).json({ error: 'Duffel a refusé l\'émission : ' + err.message + (rid ? ' (numéro de demande ' + rid + ')' : '') });
  }
});

module.exports = { pub, admin, _test: { toIata, priceFcfa, e164, signature, mapOffer, clientIp, deviceDetails, deviceHeaders, isFraudBlock } };
