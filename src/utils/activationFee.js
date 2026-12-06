// Frais d'activation du profil client : seulement si le client a choisi de recevoir son code
// d'inscription par SMS (WhatsApp est gratuit). Payés UNE SEULE FOIS, sur sa première réservation
// (tant que le paiement Mobile Money n'est pas branché à l'inscription). Montant réglable dans l'Admin.
const pool = require('../db');

const DEFAULT_FEE = 100;
let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      await pool.query(`CREATE TABLE IF NOT EXISTS app_settings (key VARCHAR(60) PRIMARY KEY, value TEXT NOT NULL, updated_at TIMESTAMPTZ DEFAULT now())`);
      await pool.query(`INSERT INTO app_settings (key, value) VALUES ('activation_fee_fcfa', $1) ON CONFLICT (key) DO NOTHING`, [String(DEFAULT_FEE)]);
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS activation_fee_paid_at TIMESTAMPTZ`);
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS activation_channel VARCHAR(20)`); // 'sms' | 'whatsapp'
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS otp_channel VARCHAR(20)`);
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

async function getFee(db = pool) {
  await ensure();
  const { rows } = await db.query(`SELECT value FROM app_settings WHERE key = 'activation_fee_fcfa'`);
  const n = Math.round(Number(rows[0] && rows[0].value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

async function setFee(amount) {
  await ensure();
  await pool.query(`INSERT INTO app_settings (key, value, updated_at) VALUES ('activation_fee_fcfa', $1, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [String(amount)]);
}

// Montant dû par ce client (0 s'il l'a déjà payé)
async function feeDueFor(userId, db = pool) {
  await ensure();
  const { rows } = await db.query('SELECT activation_fee_paid_at, activation_channel FROM users WHERE id = $1', [userId]);
  const u = rows[0];
  if (!u || u.activation_fee_paid_at || u.activation_channel !== 'sms') return 0;
  return getFee(db);
}

module.exports = { ensure, getFee, setFee, feeDueFor };
