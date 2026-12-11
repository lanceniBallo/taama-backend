// Moyens de paiement encaissés par Moneroo (https://moneroo.io).
//
// MONEROO_METHODS (variable Railway) liste les méthodes Moneroo actives, séparées par des virgules :
//   card_xof                     carte bancaire seule (valeur par défaut, comme avant)
//   card_xof,orange_ml,moov_ml   carte + Orange Money Mali + Moov Money Mali
//   all                          tout ce que le compte Moneroo propose (pour les essais)
// Un moyen choisi dans l'appli passe par la page Moneroo seulement si sa méthode est dans la liste ;
// sinon il garde l'ancien parcours (en attente jusqu'au webhook Mobile Money ou à l'admin).

// Moyen choisi dans l'appli -> méthode Moneroo (Wave n'existe pas chez Moneroo pour le Mali)
const MONEROO_CODES = { card: 'card_xof', orange: 'orange_ml', moov: 'moov_ml' };
const LABELS = { card: 'carte', orange: 'Orange Money', moov: 'Moov Money' };

function monerooKey() { return String(process.env.MONEROO_SECRET_KEY || '').trim(); }

// null = toutes les méthodes du compte ; sinon la liste des codes Moneroo actifs
function activeMonerooMethods() {
  const v = String(process.env.MONEROO_METHODS || 'card_xof').trim();
  return v.toLowerCase() === 'all' ? null : v.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
}

// Ce moyen de paiement de l'appli est-il payé sur la page Moneroo ?
function viaMoneroo(appMethod) {
  const m = String(appMethod || '');
  if (m === 'card') return true; // la carte passe toujours par Moneroo (désactivée tant qu'il n'y a pas de clé)
  if (!monerooKey()) return false;
  const code = MONEROO_CODES[m];
  if (!code) return false;
  const list = activeMonerooMethods();
  return list === null || list.includes(code);
}

// Méthodes à proposer sur la page Moneroo pour ce moyen de paiement
function monerooMethodsFor(appMethod) {
  const code = MONEROO_CODES[String(appMethod || '')];
  if (code) return [code];
  return activeMonerooMethods(); // ancien comportement
}

function monerooLabel(appMethod) { return LABELS[String(appMethod || '')] || 'paiement en ligne'; }

// Moyens de l'appli payés via Moneroo (pour l'écran de paiement)
function monerooAppMethods() { return Object.keys(MONEROO_CODES).filter(viaMoneroo); }

module.exports = { viaMoneroo, monerooMethodsFor, monerooLabel, monerooAppMethods, activeMonerooMethods };
