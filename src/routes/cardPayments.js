// Paiement par carte bancaire (Visa / Mastercard) via Moneroo — https://moneroo.io
//
// Parcours :
//   1. Le client choisit « Carte bancaire » : ses réservations sont créées avec payment_status 'en_attente'.
//   2. POST /payments/card/start -> Moneroo renvoie une page de paiement sécurisée, le client y est redirigé.
//   3. Retour sur l'appli (/app/?paiement=carte&ref=…) -> GET /payments/card/check vérifie auprès de Moneroo.
//      Le webhook POST /webhooks/moneroo fait la même vérification si le client ne revient pas sur l'appli.
//   4. Paiement confirmé -> réservations 'payé', écritures comptables, partenaire prévenu.
//   Une réservation par carte non payée au bout de 2 h est annulée (place libérée).
//
// Variables Railway :
//   MONEROO_SECRET_KEY       clé secrète Moneroo (clé de test pour les essais, clé live pour les vrais paiements)
//   MONEROO_WEBHOOK_SECRET   secret du webhook créé dans le tableau de bord Moneroo (URL : https://app.taamasira.com/webhooks/moneroo)
//   MONEROO_FALLBACK_EMAIL   e-mail envoyé à Moneroo si le client n'en a pas (défaut paiements@taamasira.com)
//   MONEROO_METHODS          « all » = toutes les méthodes sur la page Moneroo (pour les essais)
//   PUBLIC_APP_URL           adresse de l'appli client (défaut https://app.taamasira.com/app/)
const express = require('express');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const pool = require('../db');
const { notifyPartner } = require('../utils/push');
const adminEvents = require('../adminEvents');

const API = 'https://api.moneroo.io/v1';
const STALE_HOURS = 2;

function secret() { return String(process.env.MONEROO_SECRET_KEY || '').trim(); }
function isEnabled() { return Boolean(secret()); }
// Moyens payés via Moneroo. Orange Money et Moov : le client reçoit la demande sur son téléphone et tape seulement son code secret.
const MONEROO_METHOD = { card: 'card_xof', orange: 'orange_ml', moov: 'moov_ml' };
const ONLINE_METHODS = Object.keys(MONEROO_METHOD);
// La carte passe toujours par Moneroo ; Orange/Moov seulement quand la clé Moneroo est configurée (sinon ancien fonctionnement)
function paidOnline(method) { return method === 'card' || (isEnabled() && ONLINE_METHODS.includes(method)); }
// MONEROO_METHODS=all : toutes les méthodes sur la page (utile en mode test)
function methods(method) {
  if (String(process.env.MONEROO_METHODS || '').trim().toLowerCase() === 'all') return null;
  return [MONEROO_METHOD[method] || 'card_xof'];
}

async function moneroo(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: 'Bearer ' + secret(), Accept: 'application/json', 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(json.message || `Moneroo ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return json.data;
}

function requireAuth(req, res, next) {
  const t = (req.headers.authorization || '').startsWith('Bearer ') ? req.headers.authorization.slice(7) : null;
  if (!t) return res.status(401).json({ error: 'Non authentifié' });
  try { req.user = jwt.verify(t, process.env.JWT_SECRET); next(); } catch { res.status(401).json({ error: 'Token invalide ou expiré' }); }
}

// Numéro au format international sans « + » (ex. 22370112233) ; un numéro malien à 8 chiffres reçoit l'indicatif 223
function intlPhone(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 8) d = '223' + d;
  return d.length >= 8 ? d : undefined;
}
const dueOf = (b) => Number(b.price_fcfa || 0) + Number((b.options && b.options.activation_fee_fcfa) || 0);

// Réservations par carte jamais payées : annulées au bout de 2 h pour libérer la place
async function cancelStale() {
  try {
    const { rows } = await pool.query(
      `UPDATE bookings SET status='Annulé', payment_status='échoué', cancelled_at=now()
       WHERE payment_method = ANY($1) AND payment_provider='moneroo' AND payment_status='en_attente' AND status='En attente' AND created_at < now() - interval '${STALE_HOURS} hours'
       RETURNING id, reference`, [ONLINE_METHODS]);
    rows.forEach((b) => adminEvents.emit('booking', { id: b.id, reference: b.reference, status: 'Annulé' }));
  } catch (e) { console.error('carte (annulation des impayés):', e.message); }
}
setInterval(cancelStale, 15 * 60_000).unref();

// Vérifie un paiement auprès de Moneroo et, s'il est réussi, marque les réservations payées (sans effet si déjà fait)
async function settle(paymentId) {
  const p = await moneroo('GET', `/payments/${encodeURIComponent(paymentId)}/verify`);
  const status = String(p.status || '').toLowerCase();
  if (status !== 'success') {
    if (status === 'failed' || status === 'cancelled') {
      await pool.query(`UPDATE bookings SET options = COALESCE(options::jsonb,'{}'::jsonb) || '{"card_status":"échoué"}'::jsonb WHERE options->>'card_payment_id' = $1 AND payment_status='en_attente'`, [paymentId]);
    }
    return { status: status || 'pending' };
  }
  const currency = (p.currency && (p.currency.code || p.currency)) || '';
  const client = await pool.connect();
  const paid = [];
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT b.*, l.partner_id, l.title AS listing_title FROM bookings b JOIN listings l ON l.id=b.listing_id
       WHERE b.options->>'card_payment_id' = $1 FOR UPDATE OF b`, [paymentId]);
    const expected = rows.reduce((s, b) => s + dueOf(b), 0);
    if (!rows.length) { await client.query('ROLLBACK'); return { status: 'unknown' }; }
    if (String(currency).toUpperCase() !== 'XOF' || Number(p.amount) < expected) {
      await client.query('ROLLBACK');
      console.error(`carte: montant incohérent pour ${paymentId} (${p.amount} ${currency}, attendu ${expected} XOF)`);
      return { status: 'mismatch' };
    }
    for (const b of rows) {
      if (b.payment_status === 'payé') continue;
      // Une réservation annulée pendant le paiement est remise en attente : le client a payé
      await client.query(
        `UPDATE bookings SET payment_status='payé', paid_at=now(), payment_provider='moneroo', payment_reference=$2,
           status = CASE WHEN status='Annulé' THEN 'En attente' ELSE status END, cancelled_at = CASE WHEN status='Annulé' THEN NULL ELSE cancelled_at END,
           options = COALESCE(options::jsonb,'{}'::jsonb) || '{"card_status":"payé"}'::jsonb
         WHERE id=$1`, [b.id, paymentId + (rows.length > 1 ? ':' + b.reference : '')]);
      await client.query(`INSERT INTO financial_ledger (booking_id,partner_id,kind,amount_fcfa,description) VALUES ($1,$2,'booking_paid',$3,$4)`,
        [b.id, b.partner_id, b.price_fcfa, `Réservation ${b.reference} (carte)`]);
      const fee = Number((b.options && b.options.activation_fee_fcfa) || 0);
      if (fee > 0) {
        await client.query(`INSERT INTO financial_ledger (booking_id,partner_id,kind,amount_fcfa,description) VALUES ($1,NULL,'activation_fee',$2,$3)`,
          [b.id, fee, `Frais du code SMS d'inscription (${b.reference})`]);
      }
      paid.push(b);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally { client.release(); }
  paid.forEach((b) => {
    if (b.partner_id) notifyPartner(b.partner_id);
    adminEvents.emit('booking', { id: b.id, reference: b.reference, status: 'En attente' });
  });
  return { status: 'success' };
}

const pub = express.Router();

pub.post('/card/start', requireAuth, async (req, res) => {
  if (!isEnabled()) return res.status(503).json({ error: "Le paiement par carte n'est pas encore activé." });
  const refs = (Array.isArray(req.body && req.body.references) ? req.body.references : []).map(String).filter((r) => /^TM-[A-F0-9]{10}$/.test(r)).slice(0, 4);
  if (!refs.length) return res.status(400).json({ error: 'Réservation manquante' });
  try {
    await cancelStale();
    const { rows } = await pool.query(
      `SELECT b.*, u.email AS user_email, u.full_name AS user_name, u.phone AS user_phone, l.title AS listing_title
       FROM bookings b JOIN listings l ON l.id=b.listing_id LEFT JOIN users u ON u.id=b.user_id
       WHERE b.user_id=$1 AND b.reference = ANY($2) AND b.payment_method = ANY($3) AND b.payment_status='en_attente' AND b.status='En attente'
       ORDER BY b.created_at`, [req.user.userId, refs, ONLINE_METHODS]);
    if (!rows.length) return res.status(409).json({ error: 'Rien à payer : réservation déjà payée, annulée ou introuvable.' });
    const amount = rows.reduce((s, b) => s + dueOf(b), 0);
    const first = rows[0];
    const fullName = String(first.passenger_name || first.user_name || 'Client Taama Sira').trim().split(/\s+/);
    const email = [first.contact_email, first.user_email].find((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e || '').trim()));
    const base = (process.env.PUBLIC_APP_URL || 'https://app.taamasira.com/app/').replace(/\/?$/, '/');
    const payment = await moneroo('POST', '/payments/initialize', {
      amount,
      currency: 'XOF',
      description: `Taama Sira ${rows.map((b) => b.reference).join(', ')} · ${first.listing_title}`.slice(0, 250),
      return_url: `${base}?paiement=carte&ref=${first.reference}`,
      customer: {
        email: String(email || process.env.MONEROO_FALLBACK_EMAIL || 'paiements@taamasira.com').trim(),
        first_name: fullName[0] || 'Client',
        last_name: fullName.slice(1).join(' ') || fullName[0] || 'Taama Sira',
        phone: intlPhone((req.body && req.body.payer_phone) || first.contact_phone || first.user_phone),
      },
      metadata: { references: rows.map((b) => b.reference).join(','), user_id: String(req.user.userId) },
      ...(methods(first.payment_method) ? { methods: methods(first.payment_method) } : {}),
    });
    await pool.query(
      `UPDATE bookings SET options = COALESCE(options::jsonb,'{}'::jsonb) || jsonb_build_object('card_payment_id', $2::text, 'card_status', 'en cours') WHERE id = ANY($1::uuid[])`,
      [rows.map((b) => b.id), payment.id]);
    return res.json({ checkout_url: payment.checkout_url, amount, references: rows.map((b) => b.reference) });
  } catch (err) {
    console.error('carte start:', err.message);
    return res.status(502).json({ error: 'La page de paiement par carte est momentanément indisponible. Réessayez ou payez par Mobile Money.' });
  }
});

pub.get('/card/check', requireAuth, async (req, res) => {
  const ref = String(req.query.ref || '');
  try {
    const { rows } = await pool.query(`SELECT payment_status, options->>'card_payment_id' AS pid FROM bookings WHERE user_id=$1 AND reference=$2`, [req.user.userId, ref]);
    const b = rows[0];
    if (!b) return res.status(404).json({ error: 'Réservation introuvable' });
    if (b.payment_status === 'payé') return res.json({ status: 'success' });
    if (!b.pid || !isEnabled()) return res.json({ status: 'pending' });
    const r = await settle(b.pid);
    return res.json({ status: r.status });
  } catch (err) {
    console.error('carte check:', err.message);
    return res.json({ status: 'pending' });
  }
});

// Webhook Moneroo (événements payment.success / payment.failed / …)
const hooks = express.Router();
hooks.post('/moneroo', async (req, res) => {
  const key = String(process.env.MONEROO_WEBHOOK_SECRET || '');
  if (!key) return res.sendStatus(503);
  const raw = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
  const expected = crypto.createHmac('sha256', key).update(raw).digest('hex');
  const got = String(req.headers['x-moneroo-signature'] || '');
  if (got.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected))) return res.sendStatus(403);
  const id = req.body && req.body.data && req.body.data.id;
  res.sendStatus(200);
  if (id && String(req.body.event || '').startsWith('payment.')) {
    settle(String(id)).catch((e) => console.error('carte webhook:', e.message));
  }
});

module.exports = { pub, hooks, settle, isEnabled, paidOnline };
