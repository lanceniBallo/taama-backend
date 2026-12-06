// Envoi de SMS via l'API SMS Orange (Orange Developer, offre Mali).
// Variables à mettre sur Railway (jamais dans le code) :
//   ORANGE_CLIENT_ID, ORANGE_CLIENT_SECRET : identifiants de l'application Orange Developer
//   ORANGE_SMS_SENDER       : numéro expéditeur du pays, chiffres seulement (Mali : 2230000 par défaut)
//   ORANGE_SMS_SENDER_NAME  : (facultatif) nom d'expéditeur validé par Orange Mali, ex. « TAAMA SIRA »
const TOKEN_URL = 'https://api.orange.com/oauth/v3/token';

let cached = { token: null, until: 0 };

function isConfigured() {
  return !!(process.env.ORANGE_CLIENT_ID && process.env.ORANGE_CLIENT_SECRET);
}

async function getToken(force = false) {
  if (!force && cached.token && Date.now() < cached.until) return cached.token;
  const basic = Buffer.from(`${process.env.ORANGE_CLIENT_ID}:${process.env.ORANGE_CLIENT_SECRET}`).toString('base64');
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: 'grant_type=client_credentials',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error(`jeton Orange refusé (${res.status})`);
  cached = { token: data.access_token, until: Date.now() + (Number(data.expires_in || 3600) - 120) * 1000 };
  return cached.token;
}

// phone : +223XXXXXXXX
async function sendSms(phone, message) {
  if (!isConfigured()) throw new Error('SMS non configuré');
  const sender = String(process.env.ORANGE_SMS_SENDER || '2230000').replace(/\D/g, '');
  const body = {
    outboundSMSMessageRequest: {
      address: `tel:${phone}`,
      senderAddress: `tel:+${sender}`,
      outboundSMSTextMessage: { message },
    },
  };
  if (process.env.ORANGE_SMS_SENDER_NAME) body.outboundSMSMessageRequest.senderName = process.env.ORANGE_SMS_SENDER_NAME;
  const url = `https://api.orange.com/smsmessaging/v1/outbound/tel%3A%2B${sender}/requests`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getToken(attempt > 0);
    const res = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (res.status === 401 && attempt === 0) continue; // jeton expiré : on en redemande un
    if (!res.ok) throw new Error(`envoi SMS refusé (${res.status}) ${(await res.text().catch(() => '')).slice(0, 200)}`);
    return true;
  }
  throw new Error('envoi SMS refusé');
}

module.exports = { isConfigured, sendSms };
