const express = require('express');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const pool = require('../db');
const { splitAmount, getLiveCommissionRate } = require('../utils/finance');
const { requireEnv, safeEqual } = require('../middleware/security');
const { notifyPartner } = require('../utils/push');
const { ensureFeatureTables } = require('../utils/features');
const adminEvents = require('../adminEvents');
const activationFee = require('../utils/activationFee');
const { simulatedPaymentsAllowed, recordConfirmedPayment } = require('../utils/payments');
const { viaMoneroo } = require('../utils/moneroo');

const router = express.Router();

function requireAuth(req,res,next){
  const token=(req.headers.authorization||'').startsWith('Bearer ')?req.headers.authorization.slice(7):null;
  if(!token)return res.status(401).json({error:'Non authentifié'});
  try{req.user=jwt.verify(token,process.env.JWT_SECRET);next();}catch{res.status(401).json({error:'Token invalide ou expiré'});}
}
function makeReference(){ return 'TM-' + crypto.randomBytes(5).toString('hex').toUpperCase(); }

router.get('/', requireAuth, async(req,res)=>{
  try{ await ensureFeatureTables(); const me=await pool.query('SELECT 1 FROM users WHERE id=$1',[req.user.userId]); if(!me.rows.length) return res.status(401).json({error:'Compte introuvable, reconnectez-vous'}); const {rows}=await pool.query(`SELECT b.*,l.title,l.subtitle,l.icon,l.accent_color,l.type AS listing_type,l.metadata AS listing_metadata,p.name AS partner_name,(SELECT r.rating FROM reviews r WHERE r.booking_id=b.id) AS my_rating FROM bookings b JOIN listings l ON l.id=b.listing_id LEFT JOIN partners p ON p.id=l.partner_id WHERE b.user_id=$1 ORDER BY b.created_at DESC`,[req.user.userId]); return res.json(rows); }
  catch(err){console.error(err.message);return res.status(500).json({error:'Erreur serveur'});}
});

// Frais d'activation du profil encore dus par ce client (0 si déjà payés)
router.get('/activation-fee', requireAuth, async(req,res)=>{
  try{ return res.json({ fee_fcfa: await activationFee.feeDueFor(req.user.userId) }); }
  catch(err){console.error('activation-fee:',err.message);return res.json({ fee_fcfa: 0 });}
});

router.post('/', requireAuth, async(req,res)=>{
  const {listing_id,payment_method,passenger_name,passenger_document,contact_phone,contact_email,options}=req.body||{};
  if(!listing_id)return res.status(400).json({error:'listing_id requis'});
  try{
    const {rows}=await pool.query(`SELECT l.*,p.id AS partner_id FROM listings l LEFT JOIN partners p ON p.id=l.partner_id WHERE l.id=$1 AND l.is_active=TRUE AND (p.id IS NULL OR p.is_active=TRUE)`,[listing_id]);
    const listing=rows[0];
    if(!listing)return res.status(404).json({error:'Offre introuvable ou inactive'});
    if(!Number.isInteger(Number(listing.price_fcfa))||Number(listing.price_fcfa)<0)return res.status(400).json({error:'Prix invalide'});
    // Taxi : le client peut proposer son prix (entre 70 % et 150 % du prix recommandé du chauffeur)
    let price=Number(listing.price_fcfa);
    const offer=options&&typeof options==='object'?Math.round(Number(options.offer_fcfa)):NaN;
    if(String(listing.type).toLowerCase()==='taxi'&&Number.isFinite(offer)&&offer>0){
      const min=Math.round(price*0.7),max=Math.round(price*1.5);
      if(offer<min||offer>max)return res.status(400).json({error:`Prix proposé hors limites (${min} à ${max} FCFA)`});
      price=offer;
    }
    // Location à l'heure (appartement meublé, hôtel) : prix par heure du partenaire × nombre d'heures
    const hours=options&&typeof options==='object'?Number(options.duration_hours):NaN;
    if(options&&options.booking_kind==='hourly'){
      const meta=listing.metadata&&typeof listing.metadata==='object'?listing.metadata:{};
      const perHour=Math.round(Number(meta.price_hour));
      if(!Number.isFinite(perHour)||perHour<=0)return res.status(400).json({error:"Cette offre ne se loue pas à l'heure"});
      if(!Number.isInteger(hours)||hours<1||hours>12)return res.status(400).json({error:'Durée invalide (1 à 12 heures)'});
      price=perHour*hours;
    }
    const {rate,commission,partnerAmount}=splitAmount(price,listing.type,await getLiveCommissionRate(listing.type));
    // Carte bancaire (et Orange Money / Moov si activés dans MONEROO_METHODS) : la réservation attend
    // la confirmation de Moneroo (voir routes/cardPayments.js et utils/moneroo.js)
    const isCard=viaMoneroo(payment_method);
    // Mobile Money / autres moyens : la réservation reste « en attente de paiement » jusqu'à la
    // confirmation réelle (webhook PATCH /bookings/:id/confirm ou admin). Plus de « payé » automatique.
    const paidNow=!isCard&&simulatedPaymentsAllowed();
    const client=await pool.connect();
    try{
      await client.query('BEGIN');
      // Frais du code SMS d'inscription : une seule fois, sur la première réservation (verrou sur le client)
      await activationFee.ensure();
      const me=await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[req.user.userId]);
      if(!me.rows.length){await client.query('ROLLBACK');return res.status(401).json({error:"Votre session n'est plus valide. Reconnectez-vous avec votre numéro, puis refaites la réservation."});} // compte supprimé : jeton resté dans le téléphone
      const fee=await activationFee.feeDueFor(req.user.userId,client); // seulement si inscrit avec un code SMS

      const opts={...(options&&typeof options==='object'?options:{})};
      delete opts.activation_fee_fcfa;
      if(fee>0)opts.activation_fee_fcfa=fee;
      let inserted;
      for(let attempt=0;attempt<3;attempt++){
        const reference=makeReference();
        try{ inserted=await client.query(`INSERT INTO bookings (reference,user_id,listing_id,status,price_fcfa,payment_method,passenger_name,passenger_document,contact_phone,contact_email,options,commission_rate,commission_fcfa,partner_amount_fcfa,payment_status,paid_at,payment_provider) VALUES ($1,$2,$3,'En attente',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::varchar,CASE WHEN $14::varchar='payé' THEN now() END,$15) RETURNING *`,[reference,req.user.userId,listing_id,price,payment_method||'manuel',passenger_name||null,passenger_document||null,contact_phone||null,contact_email||null,opts,rate,commission,partnerAmount,paidNow?'payé':'en_attente',isCard?'moneroo':(payment_method||'manuel')]);break;}catch(e){if(e.code!=='23505'||attempt===2)throw e;}
      }
      // Écritures comptables seulement si l'argent est reçu (sinon : au moment de la confirmation du paiement)
      if(paidNow)await client.query(`INSERT INTO financial_ledger (booking_id,partner_id,kind,amount_fcfa,description) VALUES ($1,$2,'booking_paid',$3,$4)`,[inserted.rows[0].id,listing.partner_id,price,`Réservation ${inserted.rows[0].reference}`]);
      if(fee>0){
        await client.query('UPDATE users SET activation_fee_paid_at=now() WHERE id=$1',[req.user.userId]);
        if(paidNow)await client.query(`INSERT INTO financial_ledger (booking_id,partner_id,kind,amount_fcfa,description) VALUES ($1,NULL,'activation_fee',$2,$3)`,[inserted.rows[0].id,fee,`Frais du code SMS d'inscription (${inserted.rows[0].reference})`]);
      }
      await client.query('COMMIT');
      if(paidNow)notifyPartner(listing.partner_id); // notification "Nouvelle réservation" sur les appareils du partenaire
      return res.status(201).json(inserted.rows[0]);
    }catch(err){await client.query('ROLLBACK');throw err;}finally{client.release();}
  }catch(err){console.error('create booking:',err.message);return res.status(500).json({error:'Erreur serveur'});}
});

// Avis du client après une réservation validée (une seule fois par réservation)
const REVIEW_TAGS=['Ponctuel','Propre','Confortable','Chauffeur prudent','Climatisation','Personnel aimable','Bon accueil','Bon rapport qualité-prix'];
router.post('/:id/review', requireAuth, async(req,res)=>{
  const rating=Number(req.body?.rating);
  if(!Number.isInteger(rating)||rating<1||rating>5)return res.status(400).json({error:'Note entre 1 et 5 requise'});
  const tags=Array.isArray(req.body?.tags)?req.body.tags.filter(t=>REVIEW_TAGS.includes(t)).slice(0,8):[];
  const comment=String(req.body?.comment||'').trim().slice(0,600)||null;
  try{
    await ensureFeatureTables();
    const {rows}=await pool.query(`SELECT b.id,b.status,b.listing_id,l.partner_id FROM bookings b JOIN listings l ON l.id=b.listing_id WHERE b.id=$1 AND b.user_id=$2`,[req.params.id,req.user.userId]);
    const b=rows[0];
    if(!b)return res.status(404).json({error:'Réservation introuvable'});
    if(b.status!=='Confirmé')return res.status(409).json({error:'Vous pourrez donner votre avis une fois la réservation validée'});
    const ins=await pool.query(`INSERT INTO reviews (booking_id,user_id,partner_id,listing_id,rating,tags,comment) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (booking_id) DO NOTHING RETURNING *`,[b.id,req.user.userId,b.partner_id,b.listing_id,rating,tags,comment]);
    if(!ins.rows[0])return res.status(409).json({error:'Vous avez déjà donné votre avis pour cette réservation'});
    return res.status(201).json(ins.rows[0]);
  }catch(err){console.error('review:',err.message);return res.status(500).json({error:'Erreur serveur'});}
});

// Le client demande un remboursement : la réservation est annulée (place libérée),
// la compagnie partenaire doit approuver, puis Taama Sira rembourse sous 24 h.
// L'admin est prévenu à chaque étape (demande du client, accord du partenaire).
router.post('/:id/refund-request', requireAuth, async(req,res)=>{
  const reason=String(req.body?.reason||'').trim().slice(0,300)||null;
  await ensureFeatureTables().catch(()=>{});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const {rows}=await client.query(`SELECT * FROM bookings WHERE id=$1 AND user_id=$2 FOR UPDATE`,[req.params.id,req.user.userId]);
    const b=rows[0];
    if(!b){await client.query('ROLLBACK');return res.status(404).json({error:'Réservation introuvable'});}
    const o=(b.options&&typeof b.options==='object')?b.options:{};
    if(o.refund_requested_at){await client.query('ROLLBACK');return res.status(409).json({error:'Remboursement déjà demandé'});}
    if(!['En attente','Confirmé'].includes(b.status)){await client.query('ROLLBACK');return res.status(409).json({error:'Cette réservation ne peut plus être remboursée'});}
    if(b.boarded_at){await client.query('ROLLBACK');return res.status(409).json({error:'Vous avez déjà embarqué : remboursement impossible'});}
    if(b.payment_status!=='payé'){await client.query('ROLLBACK');return res.status(409).json({error:"Aucun paiement à rembourser"});}
    const now=new Date();
    const patch={refund_requested_at:now.toISOString(),refund_reason:reason,status_before_refund:b.status};
    const up=await client.query(`UPDATE bookings SET status='Annulé', cancelled_at=now(), refund_status='demandé', refund_fcfa=price_fcfa, options=(COALESCE(options::jsonb,'{}'::jsonb)-'refund_due_at')||$1::jsonb WHERE id=$2 RETURNING *`,[JSON.stringify(patch),b.id]);
    await client.query('COMMIT');
    const info=await pool.query(`SELECT l.partner_id, l.title FROM listings l WHERE l.id=$1`,[b.listing_id]).catch(()=>({rows:[]}));
    const partnerId=info.rows[0]&&info.rows[0].partner_id;
    notifyPartner(partnerId);
    adminEvents.emit('refund',{step:'demande',reference:b.reference,listing:info.rows[0]&&info.rows[0].title});
    adminEvents.emit('booking',{id:b.id,reference:b.reference,status:'Annulé'});
    return res.json(up.rows[0]);
  }catch(err){await client.query('ROLLBACK').catch(()=>{});console.error('refund-request:',err.message);return res.status(500).json({error:'Erreur serveur'});}
  finally{client.release();}
});

router.patch('/:id/confirm', async(req,res)=>{
  if(!process.env.PAYMENT_WEBHOOK_SECRET)return res.status(503).json({error:'Webhook paiement non configuré'});
  if(!safeEqual(req.headers['x-payment-webhook-secret'],process.env.PAYMENT_WEBHOOK_SECRET))return res.status(401).json({error:'Webhook non autorisé'});
  const paymentReference=String(req.body?.payment_reference||'').trim();
  const provider=String(req.body?.provider||'orange_money').trim();
  if(!paymentReference)return res.status(400).json({error:'payment_reference requis'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const existing=await client.query('SELECT * FROM bookings WHERE payment_reference=$1 FOR UPDATE',[paymentReference]);
    if(existing.rows[0]){await client.query('COMMIT');return res.json(existing.rows[0]);}
    const {rows}=await client.query(`UPDATE bookings SET status='En attente',payment_status='payé',paid_at=now(),payment_provider=$2,payment_reference=$3 WHERE id=$1 AND payment_status<>'payé' RETURNING *`,[req.params.id,provider,paymentReference]);
    if(!rows[0]){await client.query('ROLLBACK');return res.status(409).json({error:'Réservation introuvable ou paiement déjà traité'});}
    const partnerId=await recordConfirmedPayment(client,rows[0].id,'Paiement confirmé');
    await client.query('COMMIT');
    if(partnerId)notifyPartner(partnerId); // le partenaire peut maintenant valider
    adminEvents.emit('booking',{id:rows[0].id,reference:rows[0].reference,status:'En attente'});
    return res.json(rows[0]);
  }catch(err){await client.query('ROLLBACK');console.error('confirm booking:',err.message);return res.status(500).json({error:'Erreur serveur'});}finally{client.release();}
});

module.exports=router;
