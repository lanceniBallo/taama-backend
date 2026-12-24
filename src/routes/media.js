// Photos des offres (hôtels, appartements, véhicules…)
//   POST /partner/photos      (appli partenaire) corps = l'image elle-même (image/jpeg, png ou webp, 2 Mo max)
//   GET  /media/:id           (public) renvoie l'image, mise en cache longtemps
// Les images sont gardées dans Postgres : le disque de Railway est effacé à chaque déploiement.
const express = require('express');
const pool = require('../db');
const requirePartner = require('../middleware/requirePartner');

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_PER_PARTNER = 120;
let ready = null;
function ensure() {
  if (!ready) {
    ready = pool.query(`CREATE TABLE IF NOT EXISTS media (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      partner_id UUID REFERENCES partners(id) ON DELETE CASCADE,
      mime TEXT NOT NULL,
      data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now())`)
      .then(() => pool.query('CREATE INDEX IF NOT EXISTS media_partner_idx ON media(partner_id)'))
      .then(() => pool.query('ALTER TABLE partners ADD COLUMN IF NOT EXISTS logo_url TEXT'))
      .catch((e) => { ready = null; throw e; });
  }
  return ready;
}

// Type réel du fichier, lu dans ses premiers octets (on ne se fie pas à l'en-tête envoyé)
function sniff(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 8 && buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

const partner = express.Router();
partner.post('/photos', requirePartner,
  express.raw({ type: ['image/*', 'application/octet-stream'], limit: MAX_BYTES }),
  async (req, res) => {
    const buf = Buffer.isBuffer(req.body) ? req.body : null;
    if (!buf || !buf.length) return res.status(400).json({ error: 'Aucune image reçue' });
    const mime = sniff(buf);
    if (!mime) return res.status(415).json({ error: 'Format non accepté (JPEG, PNG ou WebP)' });
    try {
      await ensure();
      const { rows: c } = await pool.query('SELECT count(*)::int AS n FROM media WHERE partner_id = $1', [req.partnerId]);
      if (c[0].n >= MAX_PER_PARTNER) return res.status(429).json({ error: 'Trop de photos envoyées. Contacte Taama Sira.' });
      const { rows } = await pool.query('INSERT INTO media (partner_id, mime, data) VALUES ($1,$2,$3) RETURNING id', [req.partnerId, mime, buf]);
      return res.status(201).json({ id: rows[0].id, url: `/media/${rows[0].id}` });
    } catch (e) { console.error('upload photo:', e.message); return res.status(500).json({ error: 'Erreur serveur' }); }
  });

// Logo de l'entreprise (appli partenaire > Paramètres) : montré aux clients à côté de ses offres
partner.get('/profile', requirePartner, async (req, res) => {
  try {
    await ensure();
    const { rows } = await pool.query('SELECT id, name, type, logo_url FROM partners WHERE id = $1', [req.partnerId]);
    if (!rows[0]) return res.status(404).json({ error: 'Partenaire introuvable' });
    return res.json(rows[0]);
  } catch (e) { console.error('profil partenaire:', e.message); return res.status(500).json({ error: 'Erreur serveur' }); }
});
partner.put('/logo', requirePartner,
  express.raw({ type: ['image/*', 'application/octet-stream'], limit: MAX_BYTES }),
  async (req, res) => {
    const buf = Buffer.isBuffer(req.body) ? req.body : null;
    if (!buf || !buf.length) return res.status(400).json({ error: 'Aucune image reçue' });
    const mime = sniff(buf);
    if (!mime) return res.status(415).json({ error: 'Format non accepté (JPEG, PNG ou WebP)' });
    try {
      await ensure();
      const { rows: old } = await pool.query('SELECT logo_url FROM partners WHERE id = $1', [req.partnerId]);
      const { rows } = await pool.query('INSERT INTO media (partner_id, mime, data) VALUES ($1,$2,$3) RETURNING id', [req.partnerId, mime, buf]);
      const url = `/media/${rows[0].id}`;
      await pool.query('UPDATE partners SET logo_url = $1 WHERE id = $2', [url, req.partnerId]);
      const prev = old[0] && /^\/media\/([0-9a-f-]{36})$/i.exec(old[0].logo_url || '');
      if (prev) await pool.query('DELETE FROM media WHERE id = $1 AND partner_id = $2', [prev[1], req.partnerId]);
      return res.json({ logo_url: url });
    } catch (e) { console.error('logo partenaire:', e.message); return res.status(500).json({ error: 'Erreur serveur' }); }
  });
partner.delete('/logo', requirePartner, async (req, res) => {
  try {
    await ensure();
    const { rows: old } = await pool.query('SELECT logo_url FROM partners WHERE id = $1', [req.partnerId]);
    await pool.query('UPDATE partners SET logo_url = NULL WHERE id = $1', [req.partnerId]);
    const prev = old[0] && /^\/media\/([0-9a-f-]{36})$/i.exec(old[0].logo_url || '');
    if (prev) await pool.query('DELETE FROM media WHERE id = $1 AND partner_id = $2', [prev[1], req.partnerId]);
    return res.json({ logo_url: null });
  } catch (e) { console.error('logo partenaire:', e.message); return res.status(500).json({ error: 'Erreur serveur' }); }
});

const pub = express.Router();
pub.get('/:id', async (req, res) => {
  const { id } = req.params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(404).end();
  try {
    await ensure();
    const { rows } = await pool.query('SELECT mime, data FROM media WHERE id = $1', [id]);
    if (!rows[0]) return res.status(404).end();
    res.set({
      'Content-Type': rows[0].mime,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.send(rows[0].data);
  } catch (e) { console.error('media:', e.message); return res.status(500).end(); }
});

// Nettoie la liste de photos d'une offre : 6 au plus, seulement nos images ou des liens https.
function cleanPhotos(metadata) {
  if (!metadata || typeof metadata !== 'object' || !Array.isArray(metadata.photos)) return null;
  const photos = metadata.photos
    .filter((u) => typeof u === 'string' && (/^\/media\/[0-9a-f-]{36}$/i.test(u) || /^https:\/\/\S+$/i.test(u)))
    .slice(0, 6);
  metadata.photos = photos;
  return photos;
}

// Enregistre une image (déjà lue en mémoire) sans partenaire : utilisé pour les publicités de l'admin
async function saveImage(buf) {
  const mime = sniff(buf);
  if (!mime) { const e = new Error('Format non accepté (JPEG, PNG ou WebP)'); e.status = 415; throw e; }
  await ensure();
  const { rows } = await pool.query('INSERT INTO media (partner_id, mime, data) VALUES (NULL,$1,$2) RETURNING id', [mime, buf]);
  return `/media/${rows[0].id}`;
}

module.exports = { partner, pub, cleanPhotos, saveImage };
