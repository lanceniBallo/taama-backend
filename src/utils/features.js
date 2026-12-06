// Taama — tables et colonnes des nouvelles fonctions (avis clients, embarquement).
// Créées automatiquement au démarrage si elles n'existent pas encore.
const pool = require('../db');

let ready = null;
function ensureFeatureTables() {
  if (!ready) {
    ready = (async () => {
      await pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS boarded_at TIMESTAMPTZ`);
      // Remboursements demandés par les clients (traités sous 24 h)
      await pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS refund_status VARCHAR(30) DEFAULT 'aucun'`);
      await pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS refund_fcfa INTEGER NOT NULL DEFAULT 0`);
      await pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ`);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS reviews (
          id SERIAL PRIMARY KEY,
          booking_id UUID NOT NULL UNIQUE,
          user_id UUID NOT NULL,
          partner_id UUID,
          listing_id UUID,
          rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
          tags TEXT[] NOT NULL DEFAULT '{}',
          comment TEXT,
          created_at TIMESTAMPTZ DEFAULT now()
        )`);
      await pool.query(`CREATE INDEX IF NOT EXISTS idx_reviews_partner ON reviews(partner_id)`);
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

module.exports = { ensureFeatureTables };
