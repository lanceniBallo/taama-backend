// Paiements : une réservation n'est « payée » que lorsque l'argent est réellement reçu
// (carte via Moneroo, webhook Mobile Money, ou admin qui confirme un paiement reçu à la main).
//
// Pour les essais seulement (hors production), PAIEMENT_SIMULE=true remet l'ancien
// comportement : la réservation est marquée payée tout de suite, sans argent reçu.
// En production (NODE_ENV=production), cette variable est ignorée.
function simulatedPaymentsAllowed() {
  return process.env.NODE_ENV !== 'production' && process.env.PAIEMENT_SIMULE === 'true';
}

// Écritures comptables d'une réservation dont le paiement vient d'être confirmé
// (à appeler dans la transaction qui passe payment_status à 'payé').
// Renvoie le partner_id du partenaire à prévenir (null pour un vol Duffel).
async function recordConfirmedPayment(client, bookingId, label) {
  const { rows } = await client.query(
    `INSERT INTO financial_ledger (booking_id, partner_id, kind, amount_fcfa, description)
       SELECT b.id, l.partner_id, 'booking_paid', b.price_fcfa, $2 || ' ' || b.reference
       FROM bookings b LEFT JOIN listings l ON l.id = b.listing_id
       WHERE b.id = $1
     RETURNING partner_id`,
    [bookingId, label || 'Paiement confirmé']
  );
  await client.query(
    `INSERT INTO financial_ledger (booking_id, partner_id, kind, amount_fcfa, description)
       SELECT b.id, NULL, 'activation_fee', (b.options::jsonb->>'activation_fee_fcfa')::int,
              'Frais du code SMS d''inscription (' || b.reference || ')'
       FROM bookings b
       WHERE b.id = $1 AND COALESCE((b.options::jsonb->>'activation_fee_fcfa')::int, 0) > 0`,
    [bookingId]
  );
  return rows[0] ? rows[0].partner_id : null;
}

module.exports = { simulatedPaymentsAllowed, recordConfirmedPayment };
