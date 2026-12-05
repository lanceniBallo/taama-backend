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
