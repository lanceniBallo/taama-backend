// Activation du compte client « par WhatsApp, dans l'autre sens » : c'est le CLIENT qui envoie
// un code à Taama Sira. WhatsApp fournit au serveur le vrai numéro de l'expéditeur : si ce numéro
// est celui que le client a saisi, le compte s'active tout seul. Gratuit pour Taama Sira
// (message envoyé par le client), et impossible de s'inscrire avec le numéro de quelqu'un d'autre.
//
// Même principe par SMS : le client envoie le code par SMS au numéro de Taama Sira. Son opérateur
// lui facture un SMS normal (prix fixé par Orange / Moov / Telecel), Taama Sira ne paie rien.
// Les SMS arrivent sur un téléphone Android avec la puce de Taama Sira et l'appli « SMS Gateway for Android »
// (sms-gate.app), qui les transmet au serveur (webhook signé).
//
//   POST /auth/wa-start  { phone, nom, prenoms, via: 'whatsapp'|'sms' } -> { sid, code, wa_link|sms_link, expires_in }
//   GET  /auth/wa-status?sid=...                 -> { status: pending|verified|mismatch|expired, token?, user? }
//   GET  /webhooks/whatsapp                      -> vérification du webhook par Meta
//   POST /webhooks/whatsapp                      -> messages reçus sur le WhatsApp de Taama Sira
//   POST /webhooks/sms                           -> SMS reçus sur la puce de Taama Sira (SMS Gateway for Android)
const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const pool = require('../db');
const whatsapp = require('../utils/whatsapp');
const activationFee = require('../utils/activationFee');
const pinUtil = require('../utils/pin');
const { rateLimit, safeEqual } = require('../middleware/security');

const TTL_MIN = 10;
const startLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 6, keyFn: (req) => `${req.ip}:wa` });

let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      await activationFee.ensure();
      await pool.query(`CREATE TABLE IF NOT EXISTS wa_activations (
        sid UUID PRIMARY KEY,
        phone VARCHAR(20) NOT NULL,
        full_name VARCHAR(150),
        code VARCHAR(6) NOT NULL,
        status VARCHAR(12) NOT NULL DEFAULT 'pending',
        wrong_from VARCHAR(20),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        expires_at TIMESTAMPTZ NOT NULL,
        verified_at TIMESTAMPTZ)`);
      await pool.query(`ALTER TABLE wa_activations ADD COLUMN IF NOT EXISTS via VARCHAR(10) NOT NULL DEFAULT 'whatsapp'`);
      await pool.query(`ALTER TABLE wa_activations ADD COLUMN IF NOT EXISTS pin_hash VARCHAR(120)`); // code personnel choisi à l'inscription
      await pinUtil.ensure();
      await pool.query(`CREATE INDEX IF NOT EXISTS wa_activations_code ON wa_activations (code) WHERE status = 'pending'`);
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

function normalizePhone(raw) {
  let p = String(raw || '').replace(/[\s.\-()]/g, '');
  if (p.startsWith('00')) p = '+' + p.slice(2);
  if (/^\d{8}$/.test(p)) p = '+223' + p;
  if (/^223\d{8}$/.test(p)) p = '+' + p;
  return /^\+\d{8,15}$/.test(p) ? p : null;
}
const signUserToken = (u) => jwt.sign({ userId: u.id, phone: u.phone, role: 'user' }, process.env.JWT_SECRET, { expiresIn: '365d' });
const isProd = () => process.env.NODE_ENV === 'production';
// SMS reçus : numéro de la puce Taama Sira + clé de signature de l'appli SMS Gateway
// Protection du webhook SMS : clé de signature de l'appli (SMS_GATEWAY_SIGNING_KEY) et/ou jeton secret
// placé dans l'adresse du webhook (SMS_GATEWAY_WEBHOOK_TOKEN : …/webhooks/sms?token=XXXX)
const smsReceiveConfigured = () => !!(process.env.SMS_GATEWAY_NUMBER && (process.env.SMS_GATEWAY_SIGNING_KEY || process.env.SMS_GATEWAY_WEBHOOK_TOKEN));
const smsNumber = () => String(process.env.SMS_GATEWAY_NUMBER || '').replace(/\D/g, '');
const available = (via) => (via === 'sms' ? smsReceiveConfigured() : whatsapp.isReceiveConfigured()) || !isProd();

const auth = express.Router();

auth.post('/wa-start', startLimit, async (req, res) => {
  const via = req.body?.via === 'sms' ? 'sms' : 'whatsapp';
  if (!available(via)) return res.status(503).json({ error: via === 'sms' ? "L'activation par SMS n'est pas encore en service" : "L'activation par WhatsApp n'est pas encore en service" });
  const phone = normalizePhone(req.body?.phone);
  if (!phone) return res.status(400).json({ error: 'Numéro de téléphone invalide' });
  const nom = String(req.body?.nom || '').trim().slice(0, 70), prenoms = String(req.body?.prenoms || '').trim().slice(0, 70);
  if (!nom || !prenoms) return res.status(400).json({ error: 'Nom et prénom(s) requis' });
  const pin = String(req.body?.pin || '');
  if (!pinUtil.isValidPin(pin)) return res.status(400).json({ error: 'Choisissez un code personnel de 4 à 6 chiffres' });
  try {
    await ensure();
    await pool.query(`UPDATE wa_activations SET status = 'expired' WHERE status = 'pending' AND (expires_at < now() OR phone = $1)`, [phone]);
    let code;
    for (let i = 0; i < 5; i++) {
      code = String(crypto.randomInt(100000, 1000000));
      const clash = await pool.query(`SELECT 1 FROM wa_activations WHERE code = $1 AND status = 'pending'`, [code]);
      if (!clash.rows[0]) break;
    }
    const sid = crypto.randomUUID();
    await pool.query(`INSERT INTO wa_activations (sid, phone, full_name, code, expires_at, via, pin_hash) VALUES ($1,$2,$3,$4, now() + interval '${TTL_MIN} minutes', $5, $6)`,
      [sid, phone, `${prenoms} ${nom}`, code, via, pinUtil.hashPin(pin)]);
    const text = `Activation Taama Sira : ${code}`;
    if (via === 'sms') {
      const num = smsNumber();
      // « sms:numéro?&body=… » ouvre l'appli Messages avec le texte déjà écrit (Android et iPhone)
      return res.json({ sid, code, phone, via, expires_in: TTL_MIN * 60, sms_number: num ? '+' + num : null, sms_link: num ? `sms:+${num}?&body=${encodeURIComponent(text)}` : null, text });
    }
    const num = whatsapp.businessNumber();
    return res.json({ sid, code, phone, via, expires_in: TTL_MIN * 60, wa_link: num ? `https://wa.me/${num}?text=${encodeURIComponent(text)}` : null, text });
  } catch (err) { console.error('wa-start:', err.message); return res.status(500).json({ error: 'Erreur serveur' }); }
});

auth.get('/wa-status', async (req, res) => {
  const sid = String(req.query.sid || '');
  if (!/^[0-9a-f-]{36}$/i.test(sid)) return res.status(400).json({ error: 'Session invalide' });
  try {
    await ensure();
    const a = (await pool.query('SELECT * FROM wa_activations WHERE sid = $1', [sid])).rows[0];
    if (!a) return res.status(404).json({ status: 'expired' });
    if (a.status === 'pending' && new Date(a.expires_at) < new Date()) return res.json({ status: 'expired' });
    if (a.status === 'mismatch') return res.json({ status: 'mismatch', wrong_from: a.wrong_from });
    if (a.status !== 'verified') return res.json({ status: a.status });
    // Vérifié : on crée (ou retrouve) le compte et on le connecte. La session ne sert qu'une fois.
    const used = await pool.query(`UPDATE wa_activations SET status = 'used' WHERE sid = $1 AND status = 'verified' RETURNING sid`, [sid]);
    if (!used.rows[0]) return res.json({ status: 'used' });
    const channel = a.via === 'sms' ? 'sms_client' : 'whatsapp'; // aucun frais Taama : le client paie son SMS à son opérateur
    const up = await pool.query(`
      INSERT INTO users (phone, full_name, phone_verified, activation_channel, pin_hash) VALUES ($1, $2, TRUE, $3, $4)
      ON CONFLICT (phone) DO UPDATE SET phone_verified = TRUE, full_name = COALESCE(EXCLUDED.full_name, users.full_name),
        activation_channel = COALESCE(users.activation_channel, EXCLUDED.activation_channel),
        pin_hash = COALESCE(EXCLUDED.pin_hash, users.pin_hash), pin_attempts = 0, pin_locked_until = NULL
      RETURNING *`, [a.phone, a.full_name, channel, a.pin_hash || null]);
    const u = up.rows[0];
    return res.json({ status: 'verified', token: signUserToken(u), user: { id: u.id, phone: u.phone, full_name: u.full_name } });
  } catch (err) { console.error('wa-status:', err.message); return res.status(500).json({ error: 'Erreur serveur' }); }
});

// Hors production seulement : simule l'arrivée du message WhatsApp (pour tester sans Meta)
auth.post('/wa-dev-confirm', async (req, res) => {
  if (isProd()) return res.status(404).end();
  await ensure();
  await handleIncoming(String(req.body?.from || ''), String(req.body?.text || ''), req.body?.via === 'sms' ? 'sms' : 'whatsapp');
  res.json({ ok: true });
});

async function handleIncoming(fromRaw, text, via = 'whatsapp') {
  const m = String(text).match(/\b(\d{6})\b/);
  if (!m || !fromRaw) return;
  const from = normalizePhone(String(fromRaw).startsWith('+') ? fromRaw : (String(fromRaw).replace(/\D/g, '').length > 8 ? '+' + String(fromRaw).replace(/\D/g, '') : fromRaw));
  if (!from) return;
  const a = (await pool.query(`SELECT * FROM wa_activations WHERE code = $1 AND via = $2 AND status IN ('pending','mismatch') AND expires_at > now() ORDER BY created_at DESC LIMIT 1`, [m[1], via])).rows[0];
  if (!a) return;
  if (a.phone === from) {
    await pool.query(`UPDATE wa_activations SET status = 'verified', verified_at = now() WHERE sid = $1`, [a.sid]);
    if (via === 'whatsapp') whatsapp.sendText(from, '✅ Votre compte Taama Sira est activé. Retournez dans l’application pour réserver.');
  } else {
    await pool.query(`UPDATE wa_activations SET status = 'mismatch', wrong_from = $2 WHERE sid = $1`, [a.sid, from]);
    if (via === 'whatsapp') whatsapp.sendText(from, `Ce code a été demandé pour un autre numéro. Envoyez-le depuis le WhatsApp du numéro saisi dans l’application.`);
  }
}

const hooks = express.Router();
hooks.get('/whatsapp', (req, res) => {
  const ok = req.query['hub.mode'] === 'subscribe' && process.env.WHATSAPP_VERIFY_TOKEN && safeEqual(String(req.query['hub.verify_token'] || ''), process.env.WHATSAPP_VERIFY_TOKEN);
  if (!ok) return res.status(403).end();
  res.type('text/plain').send(String(req.query['hub.challenge'] || ''));
});
hooks.post('/whatsapp', async (req, res) => {
  // Signature Meta obligatoire : sinon n'importe qui pourrait « activer » un numéro
  const secret = process.env.WHATSAPP_APP_SECRET;
  const sig = String(req.headers['x-hub-signature-256'] || '');
  if (!secret || !req.rawBody) return res.status(403).end();
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex');
  if (!safeEqual(sig, expected)) return res.status(403).end();
  res.sendStatus(200); // Meta attend une réponse rapide
  try {
    await ensure();
    for (const entry of req.body?.entry || []) for (const ch of entry.changes || []) {
      for (const msg of ch.value?.messages || []) {
        if (msg.type === 'text') await handleIncoming(msg.from, msg.text?.body || '');
      }
    }
  } catch (e) { console.error('webhook whatsapp:', e.message); }
});

// SMS reçus sur la puce Taama Sira, transmis par l'appli « SMS Gateway for Android » (événement sms:received)
// ou par l'appli « SMS Gateway » d'InfiniReach (événement message.inbound, adresse avec ?token=…).
// Signature : HMAC-SHA256(corps brut + X-Timestamp) avec la clé de l'appli (Paramètres > Webhooks > Signing Key).
// Le jeton peut aussi être placé à la fin du chemin (…/webhooks/sms/XXXX), pour les applis qui retirent le « ?token= ».
function smsWebhookAllowed(req) {
  const token = process.env.SMS_GATEWAY_WEBHOOK_TOKEN;
  const given = String(req.query.token || (req.params && req.params.token) || '');
  if (token && token.length >= 16 && safeEqual(given, token)) return true;
  const key = process.env.SMS_GATEWAY_SIGNING_KEY;
  const sig = String(req.headers['x-signature'] || '');
  const ts = String(req.headers['x-timestamp'] || '');
  if (!key || !req.rawBody || !/^\d+$/.test(ts)) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false; // message trop vieux (rejeu)
  const expected = crypto.createHmac('sha256', key).update(Buffer.concat([req.rawBody, Buffer.from(ts)])).digest('hex');
  return safeEqual(sig.toLowerCase(), expected);
}

hooks.post(['/sms', '/sms/:token'], async (req, res) => {
  if (!smsWebhookAllowed(req)) {
    // Raison du refus dans les journaux (sans jamais écrire le jeton) pour savoir quoi corriger chez l'expéditeur.
    const given = String(req.query.token || req.params.token || '');
    console.warn('webhook sms refusé:', JSON.stringify({
      ua: String(req.headers['user-agent'] || '').slice(0, 60),
      jeton: given ? `présent mais différent (${given.length} car.)` : 'absent',
      signature: req.headers['x-signature'] ? 'présente' : 'absente',
      event: (req.body && req.body.event) || null,
    }));
    return res.status(403).end();
  }
  res.sendStatus(200);
  try {
    await ensure();
    const b = req.body || {};
    if (b.event === 'sms:received' && b.payload) await handleIncoming(b.payload.sender, b.payload.message || '', 'sms');
    // Appli « SMS Gateway » d'InfiniReach (tableau de bord app.infinireach.io) : événement message.inbound
    else if (b.event === 'message.inbound' && b.data) await handleIncoming(b.data.from, b.data.body || '', 'sms');
  } catch (e) { console.error('webhook sms:', e.message); }
});

module.exports = { auth, hooks, available, smsReceiveConfigured };
