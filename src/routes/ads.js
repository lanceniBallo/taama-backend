// Publicités affichées dans la bannière d'accueil de l'appli client (carrousel)
//   GET    /ads[?place=side]        (public)  publicités actives (bannière de l'appli, ou vignettes du site)
//   GET    /admin/ads               (admin)   toutes les publicités
//   POST   /admin/ads/image         (admin)   envoi d'une image (corps = l'image) -> { url }
//   POST   /admin/ads               (admin)   créer
//   PATCH  /admin/ads/:id           (admin)   modifier (actif, ordre, textes, lien, dates)
//   DELETE /admin/ads/:id           (admin)   supprimer
const express = require('express');
const pool = require('../db');
const requireAdmin = require('../middleware/requireAdmin');
const { saveImage } = require('./media');

const SERVICES = ['tickets', 'hotels', 'taxi', 'vehicles', 'insurance', 'mybookings'];
let ready = null;
function ensure() {
  if (!ready) {
    ready = pool.query(`CREATE TABLE IF NOT EXISTS ads (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      subtitle TEXT NOT NULL DEFAULT '',
      image_url TEXT NOT NULL,
      link_type TEXT NOT NULL DEFAULT 'none',
      link TEXT NOT NULL DEFAULT '',
      advertiser TEXT NOT NULL DEFAULT '',
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      sort_order INT NOT NULL DEFAULT 0,
      starts_on DATE,
      ends_on DATE,
      clicks INT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now())`)
      // Emplacement : bannière de l'appli, vignette à gauche du site, ou les deux
      .then(() => pool.query("ALTER TABLE ads ADD COLUMN IF NOT EXISTS placement TEXT NOT NULL DEFAULT 'banner'"))
      .catch((e) => { ready = null; throw e; });
  }
  return ready;
}

// Vérifie et nettoie les champs envoyés par l'admin
function clean(b, partial) {
  const out = {};
  const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
  if (!partial || 'title' in b) out.title = str(b.title, 80);
  if (!partial || 'subtitle' in b) out.subtitle = str(b.subtitle, 140);
  if (!partial || 'advertiser' in b) out.advertiser = str(b.advertiser, 80);
  if (!partial || 'image_url' in b) {
    const u = str(b.image_url, 500);
    if (!/^\/media\/[0-9a-f-]{36}$/i.test(u) && !/^https:\/\/\S+$/i.test(u)) throw Object.assign(new Error('Image manquante ou invalide'), { status: 400 });
    out.image_url = u;
  }
  if (!partial || 'link_type' in b || 'link' in b) {
    const t = ['none', 'service', 'url', 'whatsapp'].includes(b.link_type) ? b.link_type : 'none';
    let link = str(b.link, 500);
    if (t === 'service' && !SERVICES.includes(link)) throw Object.assign(new Error('Rubrique inconnue'), { status: 400 });
    if (t === 'url' && !/^https:\/\/\S+$/i.test(link)) throw Object.assign(new Error('Le lien doit commencer par https://'), { status: 400 });
    if (t === 'whatsapp') { link = link.replace(/[^\d]/g, ''); if (link.length < 8) throw Object.assign(new Error('Numéro WhatsApp invalide'), { status: 400 }); }
    if (t === 'none') link = '';
    out.link_type = t; out.link = link;
  }
  if (!partial || 'placement' in b) out.placement = ['banner', 'side', 'both'].includes(b.placement) ? b.placement : 'banner';
  if ('is_active' in b) out.is_active = !!b.is_active;
  if ('sort_order' in b) out.sort_order = Math.max(-1000, Math.min(1000, Math.round(Number(b.sort_order) || 0)));
  for (const k of ['starts_on', 'ends_on']) {
    if (k in b) out[k] = /^\d{4}-\d{2}-\d{2}$/.test(String(b[k] || '')) ? b[k] : null;
  }
  return out;
}
const fail = (res, e) => { if (!e.status) console.error('ads:', e.message); res.status(e.status || 500).json({ error: e.status ? e.message : 'Erreur serveur' }); };

const pub = express.Router();
// ?place=side pour les vignettes du site ; par défaut la bannière de l'appli
pub.get('/', async (req, res) => {
  try {
    await ensure();
    const place = req.query.place === 'side' ? 'side' : 'banner';
    const { rows } = await pool.query(`SELECT id, title, subtitle, image_url, link_type, link FROM ads
      WHERE is_active AND placement IN ($1, 'both') AND (starts_on IS NULL OR starts_on <= CURRENT_DATE) AND (ends_on IS NULL OR ends_on >= CURRENT_DATE)
      ORDER BY sort_order, id DESC LIMIT 12`, [place]);
    res.set('Cache-Control', 'public, max-age=60');
    res.json(rows);
  } catch (e) { fail(res, e); }
});
// Compte les clics (sans données personnelles)
pub.post('/:id/click', async (req, res) => {
  try { await ensure(); await pool.query('UPDATE ads SET clicks = clicks + 1 WHERE id = $1', [Number(req.params.id) || 0]); } catch (_) {}
  res.status(204).end();
});

const admin = express.Router();
admin.get('/ads', requireAdmin, async (_req, res) => {
  try { await ensure(); const { rows } = await pool.query('SELECT * FROM ads ORDER BY sort_order, id DESC'); res.json(rows); } catch (e) { fail(res, e); }
});
admin.post('/ads/image', requireAdmin, express.raw({ type: ['image/*', 'application/octet-stream'], limit: 3 * 1024 * 1024 }), async (req, res) => {
  try {
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Aucune image reçue' });
    res.status(201).json({ url: await saveImage(req.body) });
  } catch (e) { fail(res, e); }
});
admin.post('/ads', requireAdmin, async (req, res) => {
  try {
    await ensure();
    const a = clean(req.body || {}, false);
    const { rows } = await pool.query(`INSERT INTO ads (title, subtitle, advertiser, image_url, link_type, link, is_active, sort_order, starts_on, ends_on, placement)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [a.title, a.subtitle, a.advertiser, a.image_url, a.link_type, a.link, a.is_active !== false, a.sort_order || 0, a.starts_on || null, a.ends_on || null, a.placement]);
    res.status(201).json(rows[0]);
  } catch (e) { fail(res, e); }
});
admin.patch('/ads/:id', requireAdmin, async (req, res) => {
  try {
    await ensure();
    const a = clean(req.body || {}, true);
    const keys = Object.keys(a);
    if (!keys.length) return res.status(400).json({ error: 'Rien à modifier' });
    const sets = keys.map((k, i) => `${k} = $${i + 1}`).join(', ');
    const { rows } = await pool.query(`UPDATE ads SET ${sets} WHERE id = $${keys.length + 1} RETURNING *`, [...keys.map((k) => a[k]), Number(req.params.id) || 0]);
    if (!rows[0]) return res.status(404).json({ error: 'Publicité introuvable' });
    res.json(rows[0]);
  } catch (e) { fail(res, e); }
});
admin.delete('/ads/:id', requireAdmin, async (req, res) => {
  try {
    await ensure();
    const { rowCount } = await pool.query('DELETE FROM ads WHERE id = $1', [Number(req.params.id) || 0]);
    if (!rowCount) return res.status(404).json({ error: 'Publicité introuvable' });
    res.status(204).end();
  } catch (e) { fail(res, e); }
});

module.exports = { pub, admin };
