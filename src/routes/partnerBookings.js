const express = require('express');
const pool = require('../db');
const requirePartner = require('../middleware/requirePartner');
const { notifyUser } = require('../utils/userPush');
const { ensureFeatureTables } = require('../utils/features');
const adminEvents = require('../adminEvents');

const router = express.Router();
router.use(requirePartner);

// Départ prévu d'une réservation : date et heure reprogrammées, sinon celles de l'offre
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
function departureOf(b) {
  const o = b.options || {}, m = b.listing_metadata || {};
  const date = ISO_DATE.test(o.travel_date || '') ? o.travel_date : (ISO_DATE.test(m.date || '') ? m.date : null);
  const time = HHMM.test(o.travel_time || '') ? o.travel_time : (HHMM.test(m.time || '') ? m.time : null);
  return { date, time };
}
// Date du jour à Bamako (UTC+0)
const todayIso = () => new Date().toISOString().slice(0, 10);
const frDay = (iso) => new Date(iso + 'T00:00:00Z').toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const departLabel = (d) => [d.date ? frDay(d.date) : null, d.time].filter(Boolean).join(' à ');

router.get('/bookings', async (req, res) => {
  try {
    const result = await pool.query(`SELECT b.*, l.title,l.subtitle,l.type, l.metadata AS listing_metadata FROM bookings b JOIN listings l ON l.id=b.listing_id WHERE l.partner_id=$1 ORDER BY b.created_at DESC`, [req.partnerId]);
    return res.json(result.rows.map(b => ({ ...b, departure: departureOf(b) })));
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
    const { rows } = await pool.query(`SELECT b.*, l.title, l.subtitle, l.type, l.metadata AS listing_metadata FROM bookings b JOIN listings l ON l.id=b.listing_id WHERE UPPER(b.reference)=$1 AND l.partner_id=$2`, [code, req.partnerId]);
    const b = rows[0] ? { ...rows[0], departure: departureOf(rows[0]) } : null;
    if (!b) return res.json({ result: 'unknown', error: 'Billet inconnu pour votre compagnie' });
    if (b.status !== 'Confirmé') return res.json({ result: 'not_confirmed', booking: b, error: b.status === 'En attente' ? 'Réservation pas encore validée' : (b.options && b.options.refund_requested_at) ? 'Réservation annulée : le client a demandé un remboursement' : b.status === 'Rejeté' ? 'Réservation refusée' : 'Réservation annulée' });
    if (b.boarded_at) return res.json({ result: 'already', booking: b, error: 'Déjà embarqué' });
    // Respect des horaires : l'embarquement se fait le jour du départ prévu
    const d = b.departure, today = todayIso();
    if (d.date && d.date < today) return res.json({ result: 'missed', booking: b, error: `Départ du ${departLabel(d)} passé — reprogrammez le voyage` });
    if (d.date && d.date > today) return res.json({ result: 'not_today', booking: b, error: `Billet pour le ${departLabel(d)}` });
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

// Reprogrammer un voyage (client absent au départ) : nouvelle date et heure
router.patch('/bookings/:id/reschedule', async (req, res) => {
  const date = String(req.body?.date || '').trim();
  const time = String(req.body?.time || '').trim();
  if (!ISO_DATE.test(date) || isNaN(new Date(date + 'T00:00:00Z'))) return res.status(400).json({ error: 'Date invalide' });
  if (time && !HHMM.test(time)) return res.status(400).json({ error: 'Heure invalide (format HH:MM)' });
  if (date < todayIso()) return res.status(400).json({ error: 'La nouvelle date ne peut pas être passée' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`SELECT b.*, l.title AS listing_title, l.metadata AS listing_metadata FROM bookings b JOIN listings l ON l.id=b.listing_id WHERE b.id=$1 AND l.partner_id=$2 FOR UPDATE OF b`, [req.params.id, req.partnerId]);
    const b = rows[0];
    if (!b) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Réservation introuvable pour ce partenaire' }); }
    if (b.status !== 'Confirmé') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Seule une réservation confirmée peut être reprogrammée' }); }
    if (b.boarded_at) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Le client a déjà embarqué' }); }
    const before = departureOf(b);
    const newTime = time || before.time || null;
    const patch = { travel_date: date, travel_time: newTime, rescheduled_at: new Date().toISOString(), rescheduled_from: before };
    const up = await client.query(`UPDATE bookings SET options = COALESCE(options::jsonb,'{}'::jsonb) || $1::jsonb WHERE id=$2 RETURNING *`, [JSON.stringify(patch), b.id]);
    await client.query('COMMIT');
    const after = { date, time: newTime };
    notifyUser(b.user_id, { title: 'Voyage reprogrammé 🗓️', body: `${b.listing_title} · ${b.reference} — nouveau départ le ${departLabel(after)}.`, url: `/app/?recu=${b.reference}`, tag: b.reference });
    const out = { ...up.rows[0], listing_metadata: b.listing_metadata };
    return res.json({ ...out, departure: departureOf(out) });
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); console.error('reschedule:', err.message); return res.status(500).json({ error: 'Erreur serveur' }); }
  finally { client.release(); }
});

// Remboursement demandé par le client : la compagnie approuve (Taama Sira rembourse
// alors sous 24 h) ou refuse en donnant une raison (la réservation est rétablie).
const frDateTime = (d) => new Date(d).toLocaleString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });
router.post('/bookings/:id/refund-approve', (req, res) => decideRefund(req, res, true));
router.post('/bookings/:id/refund-refuse', (req, res) => decideRefund(req, res, false));
async function decideRefund(req, res, approve) {
  const reason = String(req.body?.reason || '').trim().slice(0, 300);
  if (!approve && !reason) return res.status(400).json({ error: 'Indiquez la raison du refus' });
  await ensureFeatureTables().catch(() => {});
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`SELECT b.*, l.title AS listing_title, l.metadata AS listing_metadata FROM bookings b JOIN listings l ON l.id=b.listing_id WHERE b.id=$1 AND l.partner_id=$2 FOR UPDATE OF b`, [req.params.id, req.partnerId]);
    const b = rows[0];
    if (!b) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Réservation introuvable pour ce partenaire' }); }
    const o = (b.options && typeof b.options === 'object') ? b.options : {};
    if (!o.refund_requested_at) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Aucune demande de remboursement' }); }
    if (b.refund_status && b.refund_status !== 'demandé') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Cette demande a déjà été traitée' }); }
    const now = new Date();
    let up, due = null;
    if (approve) {
      due = new Date(now.getTime() + 24 * 3600 * 1000);
      up = await client.query(`UPDATE bookings SET refund_status='approuvé', options=COALESCE(options::jsonb,'{}'::jsonb)||$1::jsonb WHERE id=$2 RETURNING *`,
        [JSON.stringify({ refund_approved_at: now.toISOString(), refund_due_at: due.toISOString() }), b.id]);
    } else {
      const back = ['En attente', 'Confirmé'].includes(o.status_before_refund) ? o.status_before_refund : 'Confirmé';
      up = await client.query(`UPDATE bookings SET status=$3::varchar, cancelled_at=NULL, refund_status='refusé', refund_fcfa=0, options=COALESCE(options::jsonb,'{}'::jsonb)||$1::jsonb WHERE id=$2 RETURNING *`,
        [JSON.stringify({ refund_refused_at: now.toISOString(), refund_refuse_reason: reason }), b.id, back]);
    }
    await client.query('COMMIT');
    notifyUser(b.user_id, approve
      ? { title: 'Remboursement accepté ↩︎', body: `${b.listing_title} · ${b.reference} — la compagnie a accepté. Vous serez remboursé au plus tard le ${frDateTime(due)}.`, url: '/app/', tag: b.reference }
      : { title: 'Remboursement refusé', body: `${b.listing_title} · ${b.reference} — ${reason}. Votre billet reste valable.`, url: `/app/?recu=${b.reference}`, tag: b.reference });
    adminEvents.emit('refund', { step: approve ? 'approuve' : 'refuse', reference: b.reference, listing: b.listing_title });
    adminEvents.emit('booking', { id: b.id, reference: b.reference });
    const out = { ...up.rows[0], listing_metadata: b.listing_metadata };
    return res.json({ ...out, departure: departureOf(out) });
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); console.error('refund decision:', err.message); return res.status(500).json({ error: 'Erreur serveur' }); }
  finally { client.release(); }
}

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
