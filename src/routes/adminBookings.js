const express = require("express");
const pool = require("../db");
const { notifyPartner } = require("../utils/push");
const { recordConfirmedPayment } = require("../utils/payments");

const router = express.Router();

function requireAdmin(req, res, next) {
  const key = req.headers["x-admin-key"];
  if (!key || key !== process.env.ADMIN_KEY) {
    return res.status(401).json({ error: "Non autorisé" });
  }
  next();
}

// ==========================================
// GET /admin/bookings
// Toutes les réservations, tous services confondus
// ==========================================
router.get("/bookings", requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        b.id,
        b.reference,
        b.status,
        b.price_fcfa,
        b.commission_fcfa,
        b.partner_amount_fcfa,
        b.payment_method,
        b.payment_status,
        b.created_at,

        b.passenger_name,
        b.passenger_document,
        b.contact_phone,
        b.contact_email,
        b.options,

        u.id AS user_id,
        u.full_name AS user_name,
        u.phone AS user_phone,
        u.email AS user_email,

        l.id AS listing_id,
        l.type AS listing_type,
        l.title AS listing_title,
        l.subtitle AS listing_subtitle,

        p.id AS partner_id,
        p.name AS partner_name,
        p.type AS partner_type

      FROM bookings b
      LEFT JOIN users u ON b.user_id = u.id
      LEFT JOIN listings l ON b.listing_id = l.id
      LEFT JOIN partners p ON l.partner_id = p.id
      ORDER BY b.created_at DESC
    `);

    res.json({
      success: true,
      count: result.rows.length,
      bookings: result.rows,
    });
  } catch (error) {
    console.error("Erreur GET /admin/bookings :", error.message);
    res.status(500).json({ success: false, error: "Impossible de récupérer les réservations" });
  }
});

// ==========================================
// GET /admin/refunds — demandes de remboursement à traiter (sous 24 h)
// POST /admin/bookings/:id/refunded — marquer le remboursement comme effectué
// ==========================================
router.get("/refunds", requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT b.id, b.reference, b.price_fcfa, b.payment_method, b.payment_status, b.contact_phone, b.passenger_name,
             b.options->>'refund_requested_at' AS refund_requested_at, b.options->>'refund_due_at' AS refund_due_at,
             b.options->>'refund_reason' AS refund_reason, b.options->>'refunded_at' AS refunded_at,
             b.refund_status, b.options->>'refund_approved_at' AS refund_approved_at,
             b.options->>'refund_refused_at' AS refund_refused_at, b.options->>'refund_refuse_reason' AS refund_refuse_reason,
             u.full_name AS user_name, u.phone AS user_phone, l.title AS listing_title, p.name AS partner_name
      FROM bookings b
      LEFT JOIN users u ON b.user_id = u.id
      LEFT JOIN listings l ON b.listing_id = l.id
      LEFT JOIN partners p ON l.partner_id = p.id
      WHERE b.options::jsonb ? 'refund_requested_at'
      ORDER BY CASE b.refund_status WHEN 'approuvé' THEN 0 WHEN 'demandé' THEN 1 WHEN 'refusé' THEN 3 ELSE 2 END, b.options->>'refund_due_at', b.options->>'refund_requested_at' DESC`);
    res.json({ success: true, count: rows.length, refunds: rows });
  } catch (error) {
    console.error("Erreur GET /admin/refunds :", error.message);
    res.status(500).json({ success: false, error: "Impossible de récupérer les remboursements" });
  }
});

router.post("/bookings/:id/refunded", requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE bookings SET payment_status='remboursé', refund_status='effectué', refunded_at=now(), options=COALESCE(options::jsonb,'{}'::jsonb)||jsonb_build_object('refunded_at', now()::text)
       WHERE id=$1 AND options::jsonb ? 'refund_requested_at' AND refund_status='approuvé' RETURNING id, reference, payment_status, options`, [req.params.id]);
    if (!rows[0]) return res.status(409).json({ success: false, error: "Remboursement pas encore approuvé par la compagnie (ou déjà fait)" });
    res.json({ success: true, booking: rows[0] });
  } catch (error) {
    console.error("Erreur POST /admin/bookings/:id/refunded :", error.message);
    res.status(500).json({ success: false, error: "Impossible d'enregistrer le remboursement" });
  }
});

// ==========================================
// GET /admin/bookings/:id
// ==========================================
router.get("/bookings/:id", requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(`
      SELECT
        b.*,
        u.full_name AS user_name,
        u.email AS user_email,
        l.type AS listing_type,
        l.title AS listing_title,
        l.subtitle AS listing_subtitle,
        p.name AS partner_name,
        p.type AS partner_type
      FROM bookings b
      LEFT JOIN users u ON b.user_id = u.id
      LEFT JOIN listings l ON b.listing_id = l.id
      LEFT JOIN partners p ON l.partner_id = p.id
      WHERE b.id = $1
    `, [id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: "Réservation introuvable" });
    }
    res.json({ success: true, booking: result.rows[0] });
  } catch (error) {
    console.error("Erreur GET /admin/bookings/:id :", error.message);
    res.status(500).json({ success: false, error: "Impossible de récupérer la réservation" });
  }
});

// ==========================================
// PUT /admin/bookings/:id/status
// ==========================================
router.put("/bookings/:id/status", requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    const allowedStatuses = ["Confirmé", "En attente", "Annulé", "Rejeté"];

    if (!status) {
      return res.status(400).json({ success: false, error: "Le statut est obligatoire" });
    }
    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({ success: false, error: "Statut invalide", allowedStatuses });
    }

    const result = await pool.query(
      "UPDATE bookings SET status = $1 WHERE id = $2 RETURNING *",
      [status, id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: "Réservation introuvable" });
    }
    res.json({ success: true, message: "Statut de la réservation mis à jour", booking: result.rows[0] });
  } catch (error) {
    console.error("Erreur PUT /admin/bookings/:id/status :", error.message);
    res.status(500).json({ success: false, error: "Impossible de modifier le statut" });
  }
});

// ==========================================
// PUT /admin/bookings/:id/payment
// ==========================================
router.put("/bookings/:id/payment", requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { payment_status } = req.body;
    const allowedPaymentStatuses = ["en_attente", "payé", "échoué"];

    if (!payment_status) {
      return res.status(400).json({ success: false, error: "payment_status est obligatoire" });
    }
    if (!allowedPaymentStatuses.includes(payment_status)) {
      return res.status(400).json({ success: false, error: "Statut de paiement invalide", allowedPaymentStatuses });
    }

    // Confirmation manuelle d'un paiement réellement reçu (espèces, Orange Money vérifié à la main...) :
    // on enregistre l'entrée comptable et on prévient le partenaire, comme pour un paiement automatique.
    const client = await pool.connect();
    let booking, partnerId = null;
    try {
      await client.query("BEGIN");
      const cur = await client.query("SELECT payment_status FROM bookings WHERE id = $1 FOR UPDATE", [id]);
      if (cur.rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ success: false, error: "Réservation introuvable" });
      }
      const wasPaid = cur.rows[0].payment_status === "payé";
      const result = await client.query(
        `UPDATE bookings SET payment_status = $1,
           paid_at = CASE WHEN $1 = 'payé' THEN COALESCE(paid_at, now()) ELSE paid_at END,
           payment_provider = CASE WHEN $1 = 'payé' AND payment_provider IS NULL THEN 'manuel' ELSE payment_provider END
         WHERE id = $2 RETURNING *`,
        [payment_status, id]
      );
      booking = result.rows[0];
      if (payment_status === "payé" && !wasPaid) {
        partnerId = await recordConfirmedPayment(client, id, "Paiement confirmé par l'admin");
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    if (partnerId) notifyPartner(partnerId);
    res.json({ success: true, message: "Statut du paiement mis à jour", booking });
  } catch (error) {
    console.error("Erreur PUT /admin/bookings/:id/payment :", error.message);
    res.status(500).json({ success: false, error: "Impossible de modifier le paiement" });
  }
});

module.exports = router;
