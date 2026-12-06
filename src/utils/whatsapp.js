// Envoi du code de connexion par WhatsApp (API WhatsApp Cloud de Meta).
// Variables à mettre sur Railway (jamais dans le code) :
//   WHATSAPP_TOKEN            : jeton d'accès permanent (utilisateur système Meta Business)
//   WHATSAPP_PHONE_NUMBER_ID  : identifiant du numéro WhatsApp Business (pas le numéro lui-même)
//   WHATSAPP_OTP_TEMPLATE     : (facultatif) nom du modèle « Authentification » approuvé, par défaut taama_code
//   WHATSAPP_OTP_LANG         : (facultatif) langue du modèle, par défaut fr
const GRAPH_VERSION = process.env.WHATSAPP_GRAPH_VERSION || 'v25.0';

function isConfigured() {
  return !!(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID);
}

// Activation « le client envoie le code » : il faut le numéro WhatsApp public de Taama Sira
// (WHATSAPP_BUSINESS_NUMBER, ex. 22370000000) et le webhook Meta (WHATSAPP_VERIFY_TOKEN, WHATSAPP_APP_SECRET).
function isReceiveConfigured() {
  return !!(process.env.WHATSAPP_BUSINESS_NUMBER && process.env.WHATSAPP_VERIFY_TOKEN && process.env.WHATSAPP_APP_SECRET);
}
const businessNumber = () => String(process.env.WHATSAPP_BUSINESS_NUMBER || '').replace(/\D/g, '');

// Réponse texte libre (gratuite dans les 24 h qui suivent un message du client). Ne lève jamais d'erreur.
async function sendText(phone, text) {
  if (!isConfigured()) return false;
  try {
    const url = `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(process.env.WHATSAPP_PHONE_NUMBER_ID)}/messages`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: String(phone).replace(/\D/g, ''), type: 'text', text: { body: text } }),
    });
    return res.ok;
  } catch (e) { console.error('whatsapp sendText:', e.message); return false; }
}

// phone : +223XXXXXXXX ; code : 6 chiffres
async function sendOtp(phone, code) {
  if (!isConfigured()) throw new Error('WhatsApp non configuré');
  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(process.env.WHATSAPP_PHONE_NUMBER_ID)}/messages`;
  const body = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: String(phone).replace(/\D/g, ''),
    type: 'template',
    template: {
      name: process.env.WHATSAPP_OTP_TEMPLATE || 'taama_code',
      language: { code: process.env.WHATSAPP_OTP_LANG || 'fr' },
      components: [
        { type: 'body', parameters: [{ type: 'text', text: code }] },
        { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] },
      ],
    },
  };
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`envoi WhatsApp refusé (${res.status}) ${(await res.text().catch(() => '')).slice(0, 200)}`);
  return true;
}

module.exports = { isConfigured, sendOtp, isReceiveConfigured, businessNumber, sendText };
