const express = require('express');
const pool = require('../db');
const requirePartner = require('../middleware/requirePartner');
const { notifyUser } = require('../utils/userPush');
const { ensureFeatureTables } = require('../utils/features');

const router = express.Router();
router.use(requirePartner);

router.get('/bookings', async (req, res) => {
  try {
    const result = await pool.query(`SELECT b.*, l.title,l.subtitle,l.type FROM bookings b JOIN listings l ON l.id=b.listing_id WHERE l.partner_id=$1 ORDER BY b.created_at DESC`, [req.partnerId]);
    return res.json(result.rows);
  } catch (err) { console.error(err.message); return res.status(500).json({ error: 'Erreur serveur' }); }
});

// Embarquement : le partenaire scanne le QR code du billet (ou tape la référence)
router.post('/bookings/scan', async (req, res) => {
  let code = String(req.body?.code || '').trim().toUpperCase().replace(/^TAAMA:/, '').replace(/\s+/g, '');
  // Le client peut dicter le numéro sans « TM- » : on l'ajoute.
  if (/^TM[A-Z0-9]{6,}$/.test(code)) code = 'TM-' + code.slice(2);
  else if (/^[A-Z0-9]{6,}$/.test(code)) code = 'TM-' + code;
  if (!/^[A-Z0-9-]{4,30}$/.test(code)) return res.status(400).json({ result: 'invalid', error: 'Code illisible' });
  try {
    await ensureFeatureTables();
    const { rows } = await pool.query(`SELECT b.*, l.title, l.subtitle, l.type FROM bookings b JOIN listings l ON l.id=b.listing_id WHERE UPPER(b.reference)=$1 AND l.partner_id=$2`, [code, req.partnerId]);
    const b = rows[0];
    if (!b) return res.json({ result: 'unknown', error: 'Billet inconnu pour votre compagnie' });
    if (b.status !== 'Confirmé') return res.json({ result: 'not_confirmed', booking: b, error: b.status === 'En attente' ? 'Réservation pas encore validée' : 'Réservation ' + String(b.status).toLowerCase() });
    if (b.boarded_at) return res.json({ result: 'already', booking: b, error: 'Billet déjà contrôlé' });
    if (req.body?.confirm) {
      const up = await pool.query(`UPDATE bookings SET boarded_at=now() WHERE id=$1 AND boarded_at IS NULL RETURNING *`, [b.id]);
      return res.json({ result: 'boarded', booking: { ...b, ...(up.rows[0] || {}) } });
    }
    return res.json({ result: 'valid', booking: b });
  } catch (err) { console.error('scan:', err.message); return res.status(500).json({ error: 'Erreur serveur' }); }
});

// Avis des clients sur ce partenaire
router.get('/reviews', async (req, res) => {
  try {
    await ensureFeatureTables();
    const sum = await pool.query(`SELECT ROUND(AVG(rating)::numeric,1) AS avg, COUNT(*)::int AS count FROM reviews WHERE partner_id=$1`, [req.partnerId]);
    const last = await pool.query(`SELECT r.rating, r.tags, r.comment, r.created_at, b.reference FROM reviews r JOIN bookings b ON b.id=r.booking_id WHERE r.partner_id=$1 ORDER BY r.created_at DESC LIMIT 20`, [req.partnerId]);
    return res.json({ avg: sum.rows[0].avg, count: sum.rows[0].count, reviews: last.rows });
  } catch (err) { console.error('reviews:', err.message); return res.status(500).json({ error: 'Erreur serveur' }); }
});

router.patch('/bookings/:id/confirm', (req,res) => updateBookingStatus(req,res,'Confirmé'));
router.patch('/bookings/:id/reject', (req,res) => updateBookingStatus(req,res,'Rejeté'));

async function updateBookingStatus(req,res,status) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const check = await client.query(`SELECT b.*, l.title AS listing_title FROM bookings b JOIN listings l ON l.id=b.listing_id WHERE b.id=$1 AND l.partner_id=$2 FOR UPDATE OF b`, [req.params.id, req.partnerId]);
    const booking = check.rows[0];
    if (!booking) { await client.query('ROLLBACK'); return res.status(404).json({ error:'Réservation introuvable pour ce partenaire' }); }
    if (status === 'Confirmé' && booking.payment_status !== 'payé') { await client.query('ROLLBACK'); return res.status(409).json({ error:'Le paiement doit être confirmé avant la validation partenaire' }); }
    if (booking.status === status) { await client.query('ROLLBACK'); return res.json(booking); }
    if (['Confirmé','Rejeté'].includes(booking.status)) { await client.query('ROLLBACK'); return res.status(409).json({ error:'Réservation déjà traitée dans un autre état' }); }
    const result = await client.query(`UPDATE bookings SET status=$1::varchar, cancelled_at=CASE WHEN $1::varchar='Rejeté' THEN now() ELSE cancelled_at END WHERE id=$2 RETURNING *`, [status, req.params.id]);
    if (status === 'Rejeté') {
      await client.query(`INSERT INTO financial_ledger (booking_id,partner_id,kind,amount_fcfa,description) VALUES ($1,$2,'booking_rejected',0,$3)`, [booking.id, req.partnerId, `Réservation ${booking.reference} rejetée par le partenaire`]);
    }
    await client.query('COMMIT');
    // Prévenir le client sur son téléphone
    notifyUser(booking.user_id, status === 'Confirmé'
      ? { title: 'Réservation validée ✅', body: `${booking.listing_title} · ${booking.reference} — votre reçu est disponible.`, url: `/app/?recu=${booking.reference}`, tag: booking.reference }
      : { title: 'Réservation refusée', body: `${booking.listing_title} · ${booking.reference} — touchez pour voir le détail.`, url: '/app/', tag: booking.reference });
    return res.json(result.rows[0]);
  } catch (err) { await client.query('ROLLBACK'); console.error(err.message); return res.status(500).json({ error:'Erreur serveur' }); }
  finally { client.release(); }
}

module.exports = router;
