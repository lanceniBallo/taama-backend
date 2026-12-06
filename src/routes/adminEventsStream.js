// GET /admin/events — flux temps réel (Server-Sent Events) pour l'application Taama Sira Admin :
// nouvelle réservation, offre à valider, demande / accord / refus de remboursement.
// EventSource ne permet pas d'envoyer d'en-têtes : la clé admin passe en paramètre pour cette route seulement.
const express = require("express");
const adminEvents = require("../adminEvents");
const { safeEqual } = require("../middleware/security");

const router = express.Router();
const EVENTS = ["booking", "listing", "refund"];

router.get("/events", (req, res) => {
  const key = String(req.query.key || "");
  if (!process.env.ADMIN_KEY || !key || !safeEqual(key, process.env.ADMIN_KEY)) return res.status(401).end();
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Accel-Buffering": "no" });
  res.write("retry: 5000\n\n");
  const handlers = EVENTS.map((name) => {
    const fn = (payload) => res.write(`event: ${name}\ndata: ${JSON.stringify(payload || {})}\n\n`);
    adminEvents.on(name, fn);
    return [name, fn];
  });
  const heartbeat = setInterval(() => res.write(": ping\n\n"), 25000);
  req.on("close", () => {
    clearInterval(heartbeat);
    handlers.forEach(([name, fn]) => adminEvents.off(name, fn));
  });
});

module.exports = router;
