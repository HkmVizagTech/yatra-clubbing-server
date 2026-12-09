const express = require('express');
const { getDb, isMongoConfigured } = require('../lib/mongodb');
const { confirmIfDue } = require('../lib/confirm');

const router = express.Router();

// POST /api/whatsapp { ref } — booking confirmation, asked for by the browser the
// moment a payment succeeds. The message goes to the number stored on that
// booking, only when it is PAID, only once, and only if the trip sends
// confirmations instantly (otherwise the admin sends it). The webhook and the
// payment reconciler call the same confirmIfDue(), so whichever is first sends.
router.post('/', async (req, res) => {
  const ref = String((req.body && req.body.ref) || '').trim();
  if (!ref) return res.status(400).json({ sent: false, error: 'Missing booking ref' });
  if (!isMongoConfigured()) return res.json({ sent: false, reason: 'no database' });
  try {
    const db = await getDb();
    const row = await db.collection('registrations').findOne({ ref });
    if (!row) return res.status(404).json({ sent: false, error: 'Booking not found' });
    const result = await confirmIfDue(row);
    res.json({ sent: !!result.sent, reason: result.reason || undefined });
  } catch (e) {
    res.status(502).json({ sent: false, error: 'Could not send right now.' });
  }
});

module.exports = router;
