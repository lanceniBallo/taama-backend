require('dotenv').config();
const express=require('express');
const path=require('path');
const cors=require('cors');
const authRoutes=require('./routes/auth');
const listingsRoutes=require('./routes/listings');
const bookingsRoutes=require('./routes/bookings');
const partnerAuthRoutes=require('./routes/partnerAuth');
const partnerBookingsRoutes=require('./routes/partnerBookings');
const partnerListingsRoutes=require('./routes/partnerListings');
const adminBookingsRoutes = require('./routes/adminBookings');
const adminFinancesRoutes = require('./routes/adminFinances');
const adminListingsRoutes = require('./routes/adminListings');
const adminSettingsRoutes = require('./routes/adminSettings');
const adminPartnersRoutes=require('./routes/adminPartners');
const financeRoutes=require('./routes/finance');
const partnerFinanceRoutes=require('./routes/partnerFinance');
const partnerPushRoutes=require('./routes/partnerPush');
const userPushRoutes=require('./routes/userPush');
const partnerWithdrawalsRoutes=require('./routes/partnerWithdrawals');
const {rateLimit}=require('./middleware/security');

const app=express();
const allowedOrigins=(process.env.CORS_ORIGINS||'').split(',').map(s=>s.trim()).filter(Boolean);
// Publicités : lisibles aussi par le site vitrine taamasira.com (vignettes), avant le filtre CORS général
const ads=require('./routes/ads');
app.use('/ads',cors({origin:['https://taamasira.com','https://www.taamasira.com','https://app.taamasira.com']}),ads.pub);
app.use(cors({origin(origin,cb){if(!origin||allowedOrigins.length===0||allowedOrigins.includes(origin))return cb(null,true);return cb(new Error('Origin non autorisée'));}}));
app.use(express.json({limit:'1mb',verify:(req,res,buf)=>{if(req.originalUrl.startsWith('/webhooks/'))req.rawBody=buf;}})); // corps brut gardé pour vérifier la signature Meta
app.use(rateLimit({windowMs:60_000,max:300}));
app.disable('x-powered-by');

// Espace partenaire (application installable sur téléphone et ordinateur)
// Adresse : https://taama-backend-production.up.railway.app/partenaire
app.use('/partenaire',express.static(path.join(__dirname,'..','public','partenaire'),{
  setHeaders(res,file){
    if(file.endsWith('sw.js')||file.endsWith('.html'))res.setHeader('Cache-Control','no-cache');
    if(file.endsWith('.webmanifest'))res.setHeader('Content-Type','application/manifest+json');
  }
}));

// Admin Taama Sira, version téléphone (installable sur l'écran d'accueil)
// Adresse : https://app.taamasira.com/gestion  — les données restent protégées par la clé admin
app.get('/gestion',(req,res,next)=>req.originalUrl.split('?')[0]==='/gestion'?res.redirect(301,'/gestion/'):next());
app.use('/gestion',express.static(path.join(__dirname,'..','public','gestion'),{
  setHeaders(res,file){
    if(file.endsWith('sw.js')||file.endsWith('.html'))res.setHeader('Cache-Control','no-cache');
    if(file.endsWith('.webmanifest'))res.setHeader('Content-Type','application/manifest+json');
    res.setHeader('X-Robots-Tag','noindex');
  }
}));

// Page de téléchargement de l'application Android (en attendant le Play Store)
app.get('/telecharger',(req,res,next)=>req.path==='/telecharger'?res.redirect(301,'/telecharger/'):next());
app.use('/telecharger',express.static(path.join(__dirname,'..','public','telecharger'),{
  setHeaders(res,file){
    if(file.endsWith('.apk')){res.setHeader('Content-Type','application/vnd.android.package-archive');res.setHeader('Content-Disposition','attachment; filename="Taama-Sira.apk"');res.setHeader('Cache-Control','no-cache');}
    if(file.endsWith('.html'))res.setHeader('Cache-Control','no-cache');
  }
}));

// Application client Taama (installable sur téléphone et ordinateur)
// Adresse : https://taama-backend-production.up.railway.app/app  (la racine "/" y renvoie)
app.get('/',(req,res)=>res.redirect(302,'/app/'));
app.use('/app',express.static(path.join(__dirname,'..','public','app'),{
  setHeaders(res,file){
    if(file.endsWith('sw.js')||file.endsWith('.html'))res.setHeader('Cache-Control','no-cache');
    if(file.endsWith('.webmanifest'))res.setHeader('Content-Type','application/manifest+json');
  }
}));

// Pages exigées par Google Play : confidentialité et suppression de compte
const legalDir=path.join(__dirname,'..','public','legal');
app.use('/legal',express.static(legalDir));
app.get('/confidentialite',(req,res)=>res.sendFile(path.join(legalDir,'confidentialite.html')));
app.get('/supprimer-compte',(req,res)=>res.sendFile(path.join(legalDir,'supprimer-compte.html')));

// Lien entre l'application Android (Play Store) et ce site.
// Sur Railway, ajouter les variables :
//   ANDROID_PACKAGE_NAME = com.taamasira.app
//   ANDROID_SHA256       = empreinte(s) SHA-256 donnée(s) par Google Play (séparées par des virgules)
// Par défaut : l'empreinte publique de la clé de l'appli Android Taama Sira (PWABuilder, déc. 2026).
// Quand Google Play signera l'appli, ajouter aussi son empreinte (Play Console > Intégrité de l'appli).
const ANDROID_DEFAULT_SHA256='12:7E:B0:AA:7D:B2:C7:44:76:4B:83:12:6B:B0:85:97:32:CC:1A:DF:03:AE:A8:53:2E:FF:0B:36:4D:2C:D1:AC';
// Clé de signature de Google Play (Play Console > Intégrité de l'appli > Signature de l'appli, déc. 2026)
const ANDROID_PLAY_SHA256='53:3A:B6:56:C5:6B:2F:FF:23:38:9A:5B:C4:88:B7:DD:B9:76:C4:39:FA:8B:9B:2E:AB:01:FB:1A:76:71:26:B8';
app.get('/.well-known/assetlinks.json',(req,res)=>{
  const pkg=(process.env.ANDROID_PACKAGE_NAME||'com.taamasira.app').trim();
  const prints=[...new Set([ANDROID_PLAY_SHA256,ANDROID_DEFAULT_SHA256,...(process.env.ANDROID_SHA256||'').split(',')].map(s=>s.trim().toUpperCase()).filter(Boolean))];
  if(!pkg||prints.length===0)return res.json([]);
  res.json([{relation:['delegate_permission/common.handle_all_urls'],target:{namespace:'android_app',package_name:pkg,sha256_cert_fingerprints:prints}}]);
});

app.get('/health',(req,res)=>res.json({status:'ok',service:'taama-api'}));
const waActivation=require('./routes/waActivation');
app.use('/auth',waActivation.auth); // activation du compte en envoyant un code sur WhatsApp
app.use('/webhooks',waActivation.hooks);
app.use('/auth',authRoutes);
app.use('/listings',listingsRoutes);
app.use('/bookings',bookingsRoutes);
const duffel=require('./routes/duffel');
app.use('/duffel',duffel.pub); // vols internationaux (recherche + réservation)
app.use('/admin',duffel.admin); // émission des billets Duffel après validation
const cardPayments=require('./routes/cardPayments');
app.use('/payments',cardPayments.pub); // paiement par carte bancaire (Moneroo)
app.use('/webhooks',cardPayments.hooks);
app.use('/auth',partnerAuthRoutes);
app.use('/auth',require('./routes/account')); // DELETE /auth/me : suppression du compte client
app.use('/admin', require('./routes/adminEventsStream')); // temps réel pour l'app Admin
app.use('/admin', require('./routes/adminReset')); // remise à zéro avant lancement
app.use('/admin', adminBookingsRoutes);
const driverLocation=require('./routes/driverLocation');
app.use('/partner',driverLocation.partner); // position en direct des chauffeurs taxi
app.use('/taxi',driverLocation.pub);
const media=require('./routes/media');
app.use('/partner',media.partner); // photos des offres (envoi)
app.use('/media',media.pub); // photos des offres (affichage)
app.use('/partner',partnerBookingsRoutes);
app.use('/partner', partnerListingsRoutes);
app.use('/admin',adminPartnersRoutes);
app.use('/admin', adminFinancesRoutes);
app.use('/admin', adminListingsRoutes);
app.use('/admin', ads.admin); // gestion des publicités
app.use('/admin', adminSettingsRoutes); // Paramètres > Taux de commission
app.use('/partner/finance',partnerFinanceRoutes);
app.use('/partner',partnerPushRoutes);
app.use('/me',userPushRoutes); // notifications des clients
app.use('/partner',partnerWithdrawalsRoutes);

app.use((err,req,res,next)=>{console.error('Unhandled error:',err.message);if(res.headersSent)return next(err);return res.status(500).json({error:'Erreur serveur'});});

const port=process.env.PORT||4000;
app.listen(port,()=>{
  console.log(`Taama API démarrée sur le port ${port}`);
  // Avis clients et embarquement : tables créées au besoin
  require('./utils/features').ensureFeatureTables().catch((e)=>console.error('features:',e.message));
});
