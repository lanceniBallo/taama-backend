// Activation du compte client « par WhatsApp, dans l'autre sens » : c'est le CLIENT qui envoie
// un code à Taama Sira. WhatsApp fournit au serveur le vrai numéro de l'expéditeur : si ce numéro
// est celui que le client a saisi, le compte s'active tout seul. Gratuit pour Taama Sira
// (message envoyé par le client), et impossible de s'inscrire avec le numéro de quelqu'un d'autre.
//
//   POST /auth/wa-start  { phone, nom, prenoms } -> { sid, code, wa_link, expires_in }
//   GET  /auth/wa-status?sid=...                 -> { status: pending|verified|mismatch|expired, token?, user? }
//   GET  /webhooks/whatsapp                      -> vérification du webhook par Meta
//   POST /webhooks/whatsapp                      -> messages reçus sur le WhatsApp de Taama Sira
const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const pool = require('../db');
const whatsapp = require('../utils/whatsapp');
const activationFee = require('../utils/activationFee');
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
const available = () => whatsapp.isReceiveConfigured() || !isProd();

const auth = express.Router();

auth.post('/wa-start', startLimit, async (req, res) => {
  if (!available()) return res.status(503).json({ error: "L'activation par WhatsApp n'est pas encore en service" });
  const phone = normalizePhone(req.body?.phone);
  if (!phone) return res.status(400).json({ error: 'Numéro de téléphone invalide' });
  const nom = String(req.body?.nom || '').trim().slice(0, 70), prenoms = String(req.body?.prenoms || '').trim().slice(0, 70);
  if (!nom || !prenoms) return res.status(400).json({ error: 'Nom et prénom(s) requis' });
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
    await pool.query(`INSERT INTO wa_activations (sid, phone, full_name, code, expires_at) VALUES ($1,$2,$3,$4, now() + interval '${TTL_MIN} minutes')`,
      [sid, phone, `${prenoms} ${nom}`, code]);
    const text = `Activation Taama Sira : ${code}`;
    const num = whatsapp.businessNumber();
    return res.json({ sid, code, phone, expires_in: TTL_MIN * 60, wa_link: num ? `https://wa.me/${num}?text=${encodeURIComponent(text)}` : null, text });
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
    const up = await pool.query(`
      INSERT INTO users (phone, full_name, phone_verified, activation_channel) VALUES ($1, $2, TRUE, 'whatsapp')
      ON CONFLICT (phone) DO UPDATE SET phone_verified = TRUE, full_name = COALESCE(EXCLUDED.full_name, users.full_name),
        activation_channel = COALESCE(users.activation_channel, 'whatsapp')
      RETURNING *`, [a.phone, a.full_name]);
    const u = up.rows[0];
    return res.json({ status: 'verified', token: signUserToken(u), user: { id: u.id, phone: u.phone, full_name: u.full_name } });
  } catch (err) { console.error('wa-status:', err.message); return res.status(500).json({ error: 'Erreur serveur' }); }
});

// Hors production seulement : simule l'arrivée du message WhatsApp (pour tester sans Meta)
auth.post('/wa-dev-confirm', async (req, res) => {
  if (isProd()) return res.status(404).end();
  await ensure();
  await handleIncoming(String(req.body?.from || ''), String(req.body?.text || ''));
  res.json({ ok: true });
});

async function handleIncoming(fromDigits, text) {
  const m = String(text).match(/\b(\d{6})\b/);
  if (!m || !fromDigits) return;
  const from = '+' + String(fromDigits).replace(/\D/g, '');
  const a = (await pool.query(`SELECT * FROM wa_activations WHERE code = $1 AND status IN ('pending','mismatch') AND expires_at > now() ORDER BY created_at DESC LIMIT 1`, [m[1]])).rows[0];
  if (!a) return;
  if (a.phone === from) {
    await pool.query(`UPDATE wa_activations SET status = 'verified', verified_at = now() WHERE sid = $1`, [a.sid]);
    whatsapp.sendText(from, '✅ Votre compte Taama Sira est activé. Retournez dans l’application pour réserver.');
  } else {
    await pool.query(`UPDATE wa_activations SET status = 'mismatch', wrong_from = $2 WHERE sid = $1`, [a.sid, from]);
    whatsapp.sendText(from, `Ce code a été demandé pour un autre numéro. Envoyez-le depuis le WhatsApp du numéro saisi dans l’application.`);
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

module.exports = { auth, hooks, available };
