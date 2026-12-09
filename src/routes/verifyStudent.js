const express = require('express');
const { getDb, isMongoConfigured } = require('../lib/mongodb');
const { isAdminAuthorized } = require('../lib/auth');
const { getEventBySlug } = require('../lib/events');
const { sendStudentOutcome } = require('../lib/whatsapp');
const { confirmIfDue, instantConfirmOn } = require('../lib/confirm');

const router = express.Router();

// POST /api/verify-student
router.post('/', async (req, res) => {
  if (!isAdminAuthorized(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const body = req.body || {};
  const { ref, action, reason = '' } = body;
  if (!ref || !['approve', 'reject'].includes(action || '')) {
    return res.status(400).json({ error: 'Missing ref or invalid action' });
  }

  if (!isMongoConfigured()) {
    return res.json({ updated: false, reason: 'MongoDB not configured' });
  }

  const newStatus = action === 'approve' ? 'verified' : 'rejected' + (reason ? ` — ${reason}` : '');

  try {
    const db = await getDb();
    // Only a paid booking can be approved or rejected; an unpaid one may never complete.
    const current = await db.collection('registrations').findOne({ ref }, { projection: { payment_status: 1 } });
    if (!current) return res.status(404).json({ updated: false, error: 'Booking not found' });
    if (current.payment_status !== 'paid') {
      return res.status(409).json({ updated: false, error: 'This booking is not paid yet. Approve or reject it after the payment goes through.' });
    }
    const row = await db.collection('registrations').findOneAndUpdate(
      { ref },
      { $set: { student_status: newStatus } },
      { returnDocument: 'after' }
    );

    if (!row) return res.status(404).json({ updated: false, error: 'Booking not found' });

    if (row.phone) {
      // Load the event so the message can name which yatra this is about —
      // with more than one open at a time, the ref alone isn't enough.
      const event = (row.event_slug || row.event_code)
        ? await getEventBySlug(row.event_slug || row.event_code).catch(() => null)
        : null;

      // Not awaited: the admin's approve/reject click must not wait on WhatsApp;
      // neither call throws.
      // On a trip that does NOT confirm instantly, approving a paid booking is
      // what sends its booking confirmation (in place of the "ID approved" note).
      if (action === 'approve' && !instantConfirmOn(event) && row.payment_status === 'paid' && !row.whatsapp_sent_at) {
        confirmIfDue(row, { event, force: true });
      } else {
        sendStudentOutcome(row, event, { approved: action === 'approve', reason });
      }
    }

    return res.json({ updated: true, ref, status: newStatus });
  } catch (e) {
    return res.status(502).json({ updated: false, error: String(e) });
  }
});

module.exports = router;
