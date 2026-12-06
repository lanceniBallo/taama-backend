// Position en direct des chauffeurs taxi partenaires
//   POST /partner/location { lat, lng, online }   (appli partenaire, chauffeur « En ligne »)
//   GET  /taxi/drivers?lat=&lng=                    (appli client : chauffeurs en ligne à proximité)
// Les chauffeurs n'apparaissent que s'ils ont envoyé leur position depuis moins de 2 minutes.
// Le client ne reçoit ni nom ni numéro : seulement une position arrondie (~100 m) et le type de véhicule.
const express = require('express');
const pool = require('../db');
const requirePartner = require('../middleware/requirePartner');

const FRESH_SEC = 120, RADIUS_KM = 15;
let ready = null;
function ensure() {
  if (!ready) {
    ready = pool.query(`CREATE TABLE IF NOT EXISTS driver_locations (
      partner_id UUID PRIMARY KEY REFERENCES partners(id) ON DELETE CASCADE,
      lat DOUBLE PRECISION NOT NULL, lng DOUBLE PRECISION NOT NULL,
      online BOOLEAN NOT NULL DEFAULT TRUE,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`).catch((e) => { ready = null; throw e; });
  }
  return ready;
}
// Les partenaires et offres « taxi » (et « airline ») doivent être acceptés par les contraintes des tables.
// Mise à jour au démarrage, dans une transaction : si une ligne existante ne passait pas, rien n'est changé.
(async function ensurePartnerTypes() {
  const c = await pool.connect().catch(() => null);
  if (!c) return;
  try {
    await c.query('BEGIN');
    await c.query('ALTER TABLE partners DROP CONSTRAINT IF EXISTS partners_type_check');
    await c.query(`ALTER TABLE partners ADD CONSTRAINT partners_type_check CHECK (type IN ('hotel','ticket','bus','flight','airline','vehicle','car_rental','insurance','apartment','real_estate','taxi'))`);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); console.error('partners_type_check:', e.message); }
  try {
    await c.query('BEGIN');
    await c.query('ALTER TABLE listings DROP CONSTRAINT IF EXISTS listings_type_check');
    await c.query(`ALTER TABLE listings ADD CONSTRAINT listings_type_check CHECK (type IN ('hotel','ticket','bus','flight','airline','vehicle','car_rental','insurance','apartment','real_estate','taxi'))`);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); console.error('listings_type_check:', e.message); }
  finally { c.release(); }
})();

const isTaxi = (t) => /taxi|chauffeur/i.test(String(t || ''));
const okCoord = (lat, lng) => Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

const partner = express.Router();
partner.post('/location', requirePartner, async (req, res) => {
  if (!isTaxi(req.partnerType)) return res.status(403).json({ error: 'Réservé aux chauffeurs taxi' });
  const online = req.body?.online !== false;
  const lat = Number(req.body?.lat), lng = Number(req.body?.lng);
  try {
    await ensure();
    if (!online) {
      await pool.query('UPDATE driver_locations SET online = FALSE, updated_at = now() WHERE partner_id = $1', [req.partnerId]);
      return res.json({ online: false });
    }
    if (!okCoord(lat, lng)) return res.status(400).json({ error: 'Position invalide' });
    await pool.query(`INSERT INTO driver_locations (partner_id, lat, lng, online, updated_at) VALUES ($1,$2,$3,TRUE,now())
      ON CONFLICT (partner_id) DO UPDATE SET lat = EXCLUDED.lat, lng = EXCLUDED.lng, online = TRUE, updated_at = now()`, [req.partnerId, lat, lng]);
    return res.json({ online: true });
  } catch (e) { console.error('partner location:', e.message); return res.status(500).json({ error: 'Erreur serveur' }); }
});

const pub = express.Router();
pub.get('/drivers', async (req, res) => {
  const lat = Number(req.query.lat), lng = Number(req.query.lng);
  if (!okCoord(lat, lng)) return res.status(400).json({ error: 'Position invalide' });
  try {
    await ensure();
    const { rows } = await pool.query(`
      SELECT d.lat, d.lng, l.id AS listing_id, l.metadata->>'vehicle_type' AS vehicle_type
      FROM driver_locations d
      JOIN partners p ON p.id = d.partner_id AND p.is_active = TRUE
      JOIN listings l ON l.partner_id = p.id AND l.is_active = TRUE AND l.type = 'taxi'
      WHERE d.online = TRUE AND d.updated_at > now() - ($3 || ' seconds')::interval
        AND abs(d.lat - $1) < 0.15 AND abs(d.lng - $2) < 0.15`, [lat, lng, String(FRESH_SEC)]);
    const R = 6371, rad = (x) => (x * Math.PI) / 180;
    const seen = new Map();
    for (const r of rows) {
      const dLat = rad(r.lat - lat), dLng = rad(r.lng - lng);
      const km = 2 * R * Math.asin(Math.sqrt(Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat)) * Math.cos(rad(r.lat)) * Math.sin(dLng / 2) ** 2));
      if (km > RADIUS_KM) continue;
      const key = r.lat + ',' + r.lng + ',' + (r.vehicle_type || '');
      const d = seen.get(key) || { lat: Math.round(r.lat * 1000) / 1000, lng: Math.round(r.lng * 1000) / 1000, vehicle_type: r.vehicle_type || 'voiture', km: Math.round(km * 10) / 10, listing_ids: [] };
      d.listing_ids.push(r.listing_id);
      seen.set(key, d);
    }
    const drivers = [...seen.values()].sort((a, b) => a.km - b.km).slice(0, 30);
    res.set('Cache-Control', 'no-store');
    return res.json({ drivers });
  } catch (e) { console.error('taxi drivers:', e.message); return res.status(500).json({ error: 'Erreur serveur' }); }
});

module.exports = { partner, pub };
