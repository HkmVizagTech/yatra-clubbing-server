const { getDb } = require('./mongodb');
const { getEventBySlug } = require('./events');
const { sendBookingConfirmation } = require('./whatsapp');

// When does a paid booking get its WhatsApp booking confirmation?
//
// Each trip has payments.instantConfirm (admin: "Send the confirmation as soon as
// they pay"). On (the default): the moment the payment is confirmed. Off: the
// admin sends it, by approving the student ID or with "Resend WhatsApp".
function instantConfirmOn(event) {
  return !(event && event.payments && event.payments.instantConfirm === false);
}

// payments.autoApprove: a student booking counts as approved the moment it is
// paid (no manual ID check). Off unless the admin switches it on for the trip.
function autoApproveOn(event) {
  return !!(event && event.payments && event.payments.autoApprove === true);
}

/** Approve a paid student booking if the trip says so. Returns the (updated) row. Never throws. */
async function autoApproveIfOn(row, event) {
  try {
    if (!row || row.payment_status !== 'paid' || row.pass_type !== 'student') return row;
    if (row.student_status === 'verified' || /^rejected/.test(String(row.student_status || ''))) return row;
    const ev = event || (await eventFor(row));
    if (!autoApproveOn(ev)) return row;
    const db = await getDb();
    const updated = await db.collection('registrations').findOneAndUpdate(
      { ref: row.ref, payment_status: 'paid' },
      { $set: { student_status: 'verified', approved_by: 'auto (paid)', approved_at: new Date() } },
      { returnDocument: 'after' }
    );
    return updated || row;
  } catch (e) {
    console.warn('[confirm] auto-approve failed for', row && row.ref, '-', e.message);
    return row;
  }
}

async function eventFor(row) {
  const id = row && (row.event_slug || row.event_code);
  return id ? getEventBySlug(id).catch(() => null) : null;
}

/**
 * Send the booking confirmation for a PAID row if it is due and not sent yet.
 * Never throws. `force` skips the instant-confirm setting (admin approval).
 * A booking flagged as a duplicate payment is never messaged a second time.
 */
async function confirmIfDue(row, { event, force = false } = {}) {
  try {
    if (!row || row.payment_status !== 'paid' || !row.phone) return { sent: false, reason: 'not paid' };
    if (row.duplicate_of) return { sent: false, reason: 'duplicate payment' };
    const ev = event || (await eventFor(row));
    if (!force && !instantConfirmOn(ev)) return { sent: false, reason: 'waiting for admin' };

    // Claim the send first, so the browser, the webhook and the reconciler
    // racing for the same booking send ONE message.
    const db = await getDb();
    const claimed = await db.collection('registrations').findOneAndUpdate(
      { ref: row.ref, whatsapp_sent_at: { $exists: false }, whatsapp_claimed_at: { $exists: false } },
      { $set: { whatsapp_claimed_at: new Date() } },
      { returnDocument: 'after' }
    );
    if (!claimed) return { sent: false, reason: 'already sent' };

    const result = await sendBookingConfirmation(claimed, ev);
    if (!result.sent) {
      // let a later attempt (resend / reconciler) try again
      await db.collection('registrations').updateOne({ ref: row.ref }, { $unset: { whatsapp_claimed_at: '' } }).catch(() => {});
    }
    return result;
  } catch (e) {
    console.warn('[confirm] could not send for', row && row.ref, '-', e.message);
    return { sent: false, error: e.message };
  }
}

module.exports = { confirmIfDue, instantConfirmOn, eventFor, autoApproveOn, autoApproveIfOn };
