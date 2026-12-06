// Taama Sira — suppression du compte client (exigée par Google Play).
// DELETE /auth/me : le client connecté supprime son compte depuis l'application.
// Le compte est anonymisé : nom, téléphone et e-mail sont effacés, les appareils
// de notification sont retirés. Les montants des réservations passées restent
// (comptabilité des partenaires), sans les informations personnelles du client.
const express = require('express');
const jwt = require('jsonwebtoken');
const pool = require('../db');

const router = express.Router();

function requireAuth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Non authentifié' });
  try { req.user = jwt.verify(token, process.env.JWT_SECRET); return next(); }
  catch { return res.status(401).json({ error: 'Session expirée, reconnectez-vous' }); }
}

// Profil du client : GET /auth/me, PATCH /auth/me { nom, prenoms, email }, POST /auth/me/pin { current_pin, new_pin }
const pinUtil = require('../utils/pin');
const onlyClient = (req, res) => { if (req.user.role && req.user.role !== 'user') { res.status(403).json({ error: 'Réservé aux comptes clients' }); return false; } return true; };

router.get('/me', requireAuth, async (req, res) => {
  if (!onlyClient(req, res)) return;
  try {
    await pinUtil.ensure();
    const { rows } = await pool.query('SELECT id, phone, full_name, email, created_at, (pin_hash IS NOT NULL) AS has_pin FROM users WHERE id = $1', [req.user.userId]);
    if (!rows[0]) return res.status(404).json({ error: 'Compte introuvable' });
    return res.json(rows[0]);
  } catch (e) { console.error('GET /auth/me:', e.message); return res.status(500).json({ error: 'Erreur serveur' }); }
});

router.patch('/me', requireAuth, async (req, res) => {
  if (!onlyClient(req, res)) return;
  const nom = String(req.body?.nom || '').trim().slice(0, 70), prenoms = String(req.body?.prenoms || '').trim().slice(0, 70);
  const email = String(req.body?.email || '').trim().slice(0, 150);
  if (!nom || !prenoms) return res.status(400).json({ error: 'Nom et prénom(s) requis' });
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Adresse e-mail invalide' });
  try {
    const { rows } = await pool.query('UPDATE users SET full_name = $2, email = $3 WHERE id = $1 RETURNING id, phone, full_name, email', [req.user.userId, `${prenoms} ${nom}`, email || null]);
    if (!rows[0]) return res.status(404).json({ error: 'Compte introuvable' });
    return res.json(rows[0]);
  } catch (e) { console.error('PATCH /auth/me:', e.message); return res.status(500).json({ error: 'Erreur serveur' }); }
});

router.post('/me/pin', requireAuth, async (req, res) => {
  if (!onlyClient(req, res)) return;
  const cur = String(req.body?.current_pin || ''), next = String(req.body?.new_pin || '');
  if (!pinUtil.isValidPin(next)) return res.status(400).json({ error: 'Le nouveau code doit faire 4 à 6 chiffres' });
  try {
    await pinUtil.ensure();
    const u = (await pool.query('SELECT pin_hash, pin_attempts, pin_locked_until FROM users WHERE id = $1', [req.user.userId])).rows[0];
    if (!u) return res.status(404).json({ error: 'Compte introuvable' });
    if (u.pin_hash) {
      if (u.pin_locked_until && new Date(u.pin_locked_until) > new Date()) return res.status(429).json({ error: "Trop d'essais. Réessayez plus tard." });
      if (!pinUtil.checkPin(cur, u.pin_hash)) {
        const tries = Number(u.pin_attempts || 0) + 1;
        if (tries >= pinUtil.MAX_TRIES) await pool.query(`UPDATE users SET pin_attempts = 0, pin_locked_until = now() + interval '${pinUtil.LOCK_MIN} minutes' WHERE id = $1`, [req.user.userId]);
        else await pool.query('UPDATE users SET pin_attempts = $2 WHERE id = $1', [req.user.userId, tries]);
        return res.status(401).json({ error: 'Code actuel incorrect' });
      }
    }
    await pool.query('UPDATE users SET pin_hash = $2, pin_attempts = 0, pin_locked_until = NULL WHERE id = $1', [req.user.userId, pinUtil.hashPin(next)]);
    return res.json({ ok: true });
  } catch (e) { console.error('POST /auth/me/pin:', e.message); return res.status(500).json({ error: 'Erreur serveur' }); }
});

router.delete('/me', requireAuth, async (req, res) => {
  if (req.user.role && req.user.role !== 'user') return res.status(403).json({ error: 'Réservé aux comptes clients' });
  const userId = req.user.userId;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (!rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Compte introuvable ou déjà supprimé' }); }

    // Réservations : on garde les montants, on retire les données personnelles.
    await client.query(`UPDATE bookings SET passenger_name = 'Compte supprimé', passenger_document = NULL,
      contact_phone = NULL, contact_email = NULL WHERE user_id = $1`, [userId]);

    // Avis : la note reste visible sur l'offre, le commentaire écrit est retiré.
    const t = (await client.query(`SELECT to_regclass('public.reviews') AS r, to_regclass('public.user_push_subscriptions') AS p`)).rows[0];
    if (t.r) await client.query('UPDATE reviews SET comment = NULL WHERE user_id = $1', [userId]);
    if (t.p) await client.query('DELETE FROM user_push_subscriptions WHERE user_id = $1', [userId]);

    // Le numéro (unique) est remplacé par un identifiant sans valeur.
    const placeholder = ('del-' + String(userId).replace(/-/g, '')).slice(0, 20);
    await pinUtil.ensure().catch(() => {});
    await client.query('UPDATE users SET pin_hash = NULL WHERE id = $1', [userId]).catch(() => {});
    await client.query(`UPDATE users SET phone = $2, full_name = NULL, email = NULL, otp_code = NULL,
      otp_expires_at = NULL, phone_verified = FALSE WHERE id = $1`, [userId, placeholder]);

    await client.query('COMMIT');
    return res.json({ ok: true, message: 'Votre compte a été supprimé.' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('delete account:', err.message);
    return res.status(500).json({ error: 'Erreur serveur' });
  } finally {
    client.release();
  }
});

module.exports = router;
