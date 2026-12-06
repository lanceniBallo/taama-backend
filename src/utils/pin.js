// Code personnel du client (4 à 6 chiffres), choisi à l'inscription.
// Après la vérification du numéro (SMS ou WhatsApp, une seule fois), le client se reconnecte
// avec son numéro + son code. Stocké haché (scrypt + sel), 5 essais puis blocage 15 minutes.
const crypto = require('crypto');
const pool = require('../db');

const MAX_TRIES = 5, LOCK_MIN = 15;
const isValidPin = (p) => /^\d{4,6}$/.test(String(p || ''));

function hashPin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(String(pin), salt, 32).toString('hex');
  return `scrypt$${salt}$${h}`;
}
function checkPin(pin, stored) {
  const [alg, salt, h] = String(stored || '').split('$');
  if (alg !== 'scrypt' || !salt || !h) return false;
  const got = crypto.scryptSync(String(pin), salt, 32);
  const exp = Buffer.from(h, 'hex');
  return got.length === exp.length && crypto.timingSafeEqual(got, exp);
}

let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS pin_hash VARCHAR(120)');
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS pin_attempts INTEGER NOT NULL DEFAULT 0');
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS pin_locked_until TIMESTAMPTZ');
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

module.exports = { ensure, hashPin, checkPin, isValidPin, MAX_TRIES, LOCK_MIN };
