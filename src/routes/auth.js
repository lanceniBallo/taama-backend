const express = require('express');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const pool = require('../db');
const { rateLimit } = require('../middleware/security');
const sms = require('../utils/sms');
const whatsapp = require('../utils/whatsapp');
const activationFee = require('../utils/activationFee');
const pinUtil = require('../utils/pin');

const router = express.Router();
const otpLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 5, keyFn: (req) => `${req.ip}:${req.body?.phone || ''}` });
// Connexion par code personnel : le blocage du compte (5 essais faux) est géré plus bas ; ici on freine seulement les robots
const pinLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 15, keyFn: (req) => `${req.ip}:pin` });

function signUserToken(user) {
  // Le client reste connecté jusqu'à ce qu'il se déconnecte (jeton d'un an)
  return jwt.sign({ userId: user.id, phone: user.phone, role: 'user' }, process.env.JWT_SECRET, { expiresIn: '365d' });
}

// ---------------------------------------------------------------------------
// Connexion des clients par code, reçu au choix par SMS (Orange, utils/sms.js)
// ou par WhatsApp (Meta WhatsApp Cloud, utils/whatsapp.js)
// 1. POST /auth/request-otp { phone, channel: 'sms'|'whatsapp' } -> envoie un code à 6 chiffres (valable 5 min)
// 2. POST /auth/verify-otp  { phone, code, nom, prenoms } -> vérifie et connecte
// Le code est stocké haché ; 5 essais faux maximum par code ; 1 envoi par minute.
// ---------------------------------------------------------------------------
const OTP_TTL_MS = 5 * 60 * 1000, OTP_COOLDOWN_MS = 60 * 1000, OTP_MAX_TRIES = 5;

function normalizePhone(raw) {
  let p = String(raw || '').replace(/[\s.\-()]/g, '');
  if (p.startsWith('00')) p = '+' + p.slice(2);
  if (/^\d{8}$/.test(p)) p = '+223' + p;            // numéro malien sans indicatif
  if (/^223\d{8}$/.test(p)) p = '+' + p;
  return /^\+\d{8,15}$/.test(p) ? p : null;
}
const hashOtp = (phone, code) => crypto.createHmac('sha256', process.env.JWT_SECRET || 'taama').update(`${phone}:${code}`).digest('hex');

let otpSchemaReady = null;
function ensureOtpSchema() {
  if (!otpSchemaReady) {
    otpSchemaReady = (async () => {
      await pool.query('ALTER TABLE users ALTER COLUMN otp_code TYPE VARCHAR(64)');
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS otp_attempts INTEGER NOT NULL DEFAULT 0');
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS otp_sent_at TIMESTAMPTZ');
    })().catch((e) => { otpSchemaReady = null; throw e; });
  }
  return otpSchemaReady;
}

const isProd = () => process.env.NODE_ENV === 'production';
// Canaux d'envoi du code disponibles. En test (hors production), les deux sont proposés et le code s'affiche.
function codeChannels() {
  const list = [];
  if (sms.isConfigured() || !isProd()) list.push('sms');
  if (whatsapp.isConfigured() || !isProd()) list.push('whatsapp');
  return list;
}
const smsReceiveConfigured = () => !!(process.env.SMS_GATEWAY_NUMBER && (process.env.SMS_GATEWAY_SIGNING_KEY || process.env.SMS_GATEWAY_WEBHOOK_TOKEN));
const anyProviderConfigured = () => sms.isConfigured() || whatsapp.isConfigured() || whatsapp.isReceiveConfigured() || smsReceiveConfigured();
const simpleLoginAllowed = () => !anyProviderConfigured() && (!isProd() || process.env.ALLOW_SIMPLE_LOGIN === 'true');

// L'app client demande ici comment se connecter :
//   login « code » + channels ['sms','whatsapp'] : le client choisit comment recevoir son code
//   login « simple » : en attendant qu'un canal soit configuré
router.get('/config', async (req, res) => {
  const channels = codeChannels();
  const login = anyProviderConfigured() ? 'code' : simpleLoginAllowed() ? 'simple' : channels.length ? 'code' : 'unavailable';
  const smsFee = await activationFee.getFee().catch(() => 0); // frais si le code d'inscription est envoyé par SMS
  // « wa_send » : le client envoie lui-même le code sur le WhatsApp de Taama Sira (gratuit, recommandé)
  let list = login === 'code' ? channels : [];
  if (whatsapp.isReceiveConfigured() || (!isProd() && login === 'code')) list = ['wa_send', ...list.filter((c) => c !== 'whatsapp')];
  // « sms_send » : le client envoie lui-même le code par SMS (payé à son opérateur) — remplace l'envoi payant par Taama
  if (smsReceiveConfigured() || (!isProd() && login === 'code')) list = [...list.filter((c) => c !== 'sms'), 'sms_send'];
  res.json({ login, channels: list, sms_fee_fcfa: smsFee });
});

router.post('/request-otp', otpLimit, async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  if (!phone) return res.status(400).json({ error: 'Numéro de téléphone invalide' });
  if (!process.env.JWT_SECRET) return res.status(503).json({ error: 'Authentification non configurée' });
  const channel = req.body?.channel === 'whatsapp' ? 'whatsapp' : 'sms';
  if (!codeChannels().includes(channel)) {
    return res.status(503).json({ error: channel === 'whatsapp' ? "L'envoi du code par WhatsApp n'est pas encore activé" : "L'envoi du code par SMS n'est pas encore activé" });
  }

  const code = String(crypto.randomInt(100000, 1000000));
  try {
    await ensureOtpSchema();
    await activationFee.ensure();
    const prev = (await pool.query('SELECT otp_sent_at FROM users WHERE phone = $1', [phone])).rows[0];
    if (prev && prev.otp_sent_at && Date.now() - new Date(prev.otp_sent_at).getTime() < OTP_COOLDOWN_MS) {
      return res.status(429).json({ error: 'Un code vient d’être envoyé. Attendez une minute avant d’en demander un autre.' });
    }
    await pool.query(`
      INSERT INTO users (phone, otp_code, otp_expires_at, otp_attempts, otp_sent_at, otp_channel)
      VALUES ($1, $2, $3, 0, now(), $4)
      ON CONFLICT (phone) DO UPDATE SET otp_code = EXCLUDED.otp_code, otp_expires_at = EXCLUDED.otp_expires_at, otp_attempts = 0, otp_sent_at = now(), otp_channel = EXCLUDED.otp_channel
    `, [phone, hashOtp(phone, code), new Date(Date.now() + OTP_TTL_MS), channel]);

    const payload = { message: 'Code envoyé', phone, channel };
    const provider = channel === 'whatsapp' ? whatsapp : sms;
    if (provider.isConfigured()) {
      try {
        if (channel === 'whatsapp') await whatsapp.sendOtp(phone, code);
        else await sms.sendSms(phone, `Taama Sira : votre code de connexion est ${code}. Il expire dans 5 minutes. Ne le donnez à personne.`);
      } catch (e) {
        console.error(`envoi ${channel}:`, e.message);
        await pool.query('UPDATE users SET otp_code = NULL, otp_expires_at = NULL, otp_sent_at = NULL WHERE phone = $1', [phone]);
        return res.status(502).json({ error: channel === 'whatsapp'
          ? "Le message WhatsApp n'a pas pu être envoyé. Ce numéro a-t-il WhatsApp ? Essayez par SMS."
          : "Le SMS n'a pas pu être envoyé. Vérifiez le numéro et réessayez." });
      }
    }
    if (!isProd()) payload.dev_otp = code; // en test seulement : le code est affiché
    return res.json(payload);
  } catch (err) {
    console.error('request-otp:', err.message);
    return res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/verify-otp', otpLimit, async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  const code = String(req.body?.code || '').trim();
  if (!phone || !/^\d{6}$/.test(code)) return res.status(400).json({ error: 'Numéro et code à 6 chiffres requis' });
  const nom = String(req.body?.nom || '').trim().slice(0, 70), prenoms = String(req.body?.prenoms || '').trim().slice(0, 70);
  const pin = req.body?.pin ? String(req.body.pin) : null;
  if (pin && !pinUtil.isValidPin(pin)) return res.status(400).json({ error: 'Le code personnel doit faire 4 à 6 chiffres' });
  try {
    await ensureOtpSchema();
    await pinUtil.ensure();
    await activationFee.ensure();
    const { rows } = await pool.query('SELECT * FROM users WHERE phone = $1', [phone]);
    const user = rows[0];
    const expired = !user || !user.otp_code || !user.otp_expires_at || new Date(user.otp_expires_at) < new Date();
    if (expired) return res.status(401).json({ error: 'Code expiré. Demandez un nouveau code.' });
    const ok = crypto.timingSafeEqual(Buffer.from(hashOtp(phone, code)), Buffer.from(String(user.otp_code).padEnd(64).slice(0, 64)));
    if (!ok) {
      const tries = Number(user.otp_attempts || 0) + 1;
      if (tries >= OTP_MAX_TRIES) {
        await pool.query('UPDATE users SET otp_code = NULL, otp_expires_at = NULL, otp_attempts = 0 WHERE id = $1', [user.id]);
        return res.status(401).json({ error: 'Trop d’essais. Demandez un nouveau code.' });
      }
      await pool.query('UPDATE users SET otp_attempts = $2 WHERE id = $1', [user.id, tries]);
      return res.status(401).json({ error: `Code incorrect. Il vous reste ${OTP_MAX_TRIES - tries} essai(s).` });
    }
    const fullName = nom && prenoms ? `${prenoms} ${nom}` : null;
    const up = await pool.query(
      `UPDATE users SET phone_verified = TRUE, otp_code = NULL, otp_expires_at = NULL, otp_attempts = 0,
         full_name = COALESCE($2, full_name),
         activation_channel = COALESCE(activation_channel, otp_channel), -- 1re activation : SMS (payant) ou WhatsApp (gratuit)
         pin_hash = COALESCE($3, pin_hash), pin_attempts = 0, pin_locked_until = NULL
       WHERE id = $1 RETURNING *`, [user.id, fullName, pin ? pinUtil.hashPin(pin) : null]);
    const u = up.rows[0];
    return res.json({ token: signUserToken(u), user: { id: u.id, phone: u.phone, full_name: u.full_name } });
  } catch (err) {
    console.error('verify-otp:', err.message);
    return res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------------------------------------------------------------------------
// Connexion avec le code personnel : POST /auth/pin-login { phone, pin }
// (le numéro a été vérifié une fois par SMS / WhatsApp lors de l'inscription)
// ---------------------------------------------------------------------------
router.post('/pin-login', pinLimit, async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  const pin = String(req.body?.pin || '');
  if (!phone || !pinUtil.isValidPin(pin)) return res.status(400).json({ error: 'Numéro et code personnel (4 à 6 chiffres) requis' });
  if (!process.env.JWT_SECRET) return res.status(503).json({ error: 'Authentification non configurée' });
  try {
    await pinUtil.ensure();
    const u = (await pool.query('SELECT * FROM users WHERE phone = $1', [phone])).rows[0];
    if (!u || !u.phone_verified || !u.pin_hash) {
      return res.status(404).json({ error: 'Aucun compte activé avec ce numéro. Créez votre compte.', code: 'no_account' });
    }
    if (u.pin_locked_until && new Date(u.pin_locked_until) > new Date()) {
      const min = Math.ceil((new Date(u.pin_locked_until) - Date.now()) / 60000);
      return res.status(429).json({ error: `Trop d'essais. Réessayez dans ${min} minute(s), ou touchez « Code oublié ».` });
    }
    if (!pinUtil.checkPin(pin, u.pin_hash)) {
      const tries = Number(u.pin_attempts || 0) + 1;
      if (tries >= pinUtil.MAX_TRIES) {
        await pool.query(`UPDATE users SET pin_attempts = 0, pin_locked_until = now() + interval '${pinUtil.LOCK_MIN} minutes' WHERE id = $1`, [u.id]);
        return res.status(429).json({ error: `Trop d'essais. Compte bloqué ${pinUtil.LOCK_MIN} minutes. Touchez « Code oublié » pour en créer un nouveau.` });
      }
      await pool.query('UPDATE users SET pin_attempts = $2 WHERE id = $1', [u.id, tries]);
      return res.status(401).json({ error: `Code incorrect. Il vous reste ${pinUtil.MAX_TRIES - tries} essai(s).` });
    }
    await pool.query('UPDATE users SET pin_attempts = 0, pin_locked_until = NULL WHERE id = $1', [u.id]);
    return res.json({ token: signUserToken(u), user: { id: u.id, phone: u.phone, full_name: u.full_name } });
  } catch (err) {
    console.error('pin-login:', err.message);
    return res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Connexion simple (nom + prénom + téléphone), utilisée par l'app client tant
// qu'aucun fournisseur SMS n'est branché pour les codes OTP.
// En production, elle n'est active que si ALLOW_SIMPLE_LOGIN=true ET qu'aucun envoi de code (SMS ou WhatsApp) n'est configuré.
router.post('/simple-login', async (req, res) => {
  // Dès que l'envoi des SMS est configuré, cette connexion sans code est coupée automatiquement.
  if (!simpleLoginAllowed()) {
    return res.status(410).json({ error: 'La connexion se fait maintenant par code (SMS ou WhatsApp). Mettez l’application à jour (rechargez la page).' });
  }
  const { nom, prenoms, phone } = req.body || {};
  if (!nom || !prenoms || !phone) return res.status(400).json({ error: 'Nom, prénom(s) et numéro de téléphone requis' });
  const fullName = `${String(prenoms).trim()} ${String(nom).trim()}`;
  try {
    const { rows } = await pool.query('SELECT * FROM users WHERE phone = $1', [phone]);
    let user = rows[0];
    if (!user) {
      user = (await pool.query(`INSERT INTO users (phone, full_name, phone_verified) VALUES ($1,$2,FALSE) RETURNING *`, [phone, fullName])).rows[0];
    } else if (!user.full_name) {
      user = (await pool.query('UPDATE users SET full_name = $1 WHERE id = $2 RETURNING *', [fullName, user.id])).rows[0];
    } else {
      // Protection minimale : un numéro déjà enregistré ne peut être utilisé qu'avec le même nom.
      const norm = (v) => String(v).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (norm(user.full_name) !== norm(fullName)) {
        return res.status(401).json({ error: 'Ce numéro est déjà associé à un autre nom. Vérifiez votre nom et vos prénoms.' });
      }
    }
    return res.json({ token: signUserToken(user), user: { id: user.id, phone: user.phone, full_name: user.full_name } });
  } catch (err) {
    console.error('simple-login:', err.message);
    return res.status(500).json({ error: 'Erreur serveur' });
  }
});

module.exports = router;
