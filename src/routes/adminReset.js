// POST /admin/reset-test-data — remise à zéro avant le lancement.
// Efface DÉFINITIVEMENT les partenaires, offres, réservations, remboursements, revenus,
// retraits, avis, comptes clients et abonnements aux notifications.
// Garde les réglages (taux de commission, tarifs taxi).
// Protégé par la clé admin ET une phrase de confirmation exacte.
const express = require("express");
const pool = require("../db");
const { safeEqual } = require("../middleware/security");

const router = express.Router();
const PHRASE = "EFFACER TOUT";
// Ordre : d'abord ce qui dépend des autres tables
const TABLES = [
  "reviews", "financial_ledger", "revenue", "withdrawals", "partner_withdrawals",
  "partner_push_subscriptions", "user_push_subscriptions",
  "bookings", "reservation_lock", "availability_slot", "availability_range", "inventory",
  "listings", "partners", "users",
];

router.post("/reset-test-data", async (req, res) => {
  const key = String(req.headers["x-admin-key"] || "");
  if (!process.env.ADMIN_KEY || !key || !safeEqual(key, process.env.ADMIN_KEY)) return res.status(401).json({ error: "Non autorisé" });
  if (String(req.body?.confirm || "") !== PHRASE) return res.status(400).json({ error: `Tapez exactement « ${PHRASE} » pour confirmer` });
  const client = await pool.connect();
  const deleted = {};
  try {
    await client.query("BEGIN");
    for (const t of TABLES) {
      await client.query("SAVEPOINT step");
      try {
        const r = await client.query(`DELETE FROM ${t}`);
        deleted[t] = r.rowCount;
        await client.query("RELEASE SAVEPOINT step");
      } catch (e) {
        await client.query("ROLLBACK TO SAVEPOINT step");
        if (e.code !== "42P01") throw new Error(`${t} : ${e.message}`); // 42P01 = table absente, rien à effacer
      }
    }
    await client.query("COMMIT");
    console.log("Remise à zéro des données de test :", JSON.stringify(deleted));
    return res.json({ success: true, deleted });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("reset-test-data:", err.message);
    return res.status(500).json({ error: "Rien n'a été effacé : " + err.message });
  } finally { client.release(); }
});

module.exports = router;
