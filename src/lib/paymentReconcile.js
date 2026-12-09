const config = require('../config');
const { getDb, isMongoConfigured } = require('./mongodb');
const { findPaidRegistration } = require('./duplicates');
const { confirmIfDue, autoApproveIfOn } = require('./confirm');

// Bookings whose money was taken but whose row still says "pending".
//
// The browser marks a booking paid when Razorpay's checkout hands it back, and
// the webhook is the safety net when it doesn't (tab closed, UPI app switch,
// network drop). If the webhook isn't arriving either, the booking stays pending
// for ever and the person never gets a confirmation. So the server also asks
// Razorpay directly: every few minutes, for recent unpaid bookings that have an
// order, "was this order paid?".

/**
 * Mark one booking paid (idempotent) and send its confirmation if due.
 * If the same number already has a paid booking for the trip, the new one is
 * flagged duplicate_of so the admin can refund it, and no second message goes out.
 */
async function markPaid(row, { paymentId, orderId, via }) {
  const db = await getDb();
  let duplicateOf = null;
  try {
    const dup = await findPaidRegistration(row.event_code, row.phone, row.ref);
    if (dup) duplicateOf = dup.ref;
  } catch (e) { /* unknown: not flagged */ }

  const updated = await db.collection('registrations').findOneAndUpdate(
    { _id: row._id, payment_status: { $ne: 'paid' } },
    {
      $set: {
        payment_status: 'paid',
        payment_id: paymentId,
        order_id: orderId || row.order_id,
        paid_via: via,
        ...(duplicateOf ? { duplicate_of: duplicateOf } : {}),
        updated_at: new Date(),
      },
    },
    { returnDocument: 'after' }
  );
  if (!updated) return null; // someone else got there first
  const row2 = updated.duplicate_of ? updated : await autoApproveIfOn(updated);
  await confirmIfDue(row2);
  return row2;
}

function razorpayAuth() {
  const { keyId, keySecret } = config.razorpay;
  if (!keyId || !keySecret) return null;
  return 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
}

/** The captured payment for an order, or null. Throws on a Razorpay/network error. */
async function capturedPayment(orderId, auth) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch(`https://api.razorpay.com/v1/orders/${encodeURIComponent(orderId)}/payments`, {
      headers: { Authorization: auth },
      signal: ctl.signal,
    });
    if (!r.ok) throw new Error('Razorpay HTTP ' + r.status);
    const body = await r.json();
    const items = Array.isArray(body.items) ? body.items : [];
    return items.find((p) => p.status === 'captured') || null;
  } finally {
    clearTimeout(timer);
  }
}

let running = false;

/** Check recent unpaid bookings against Razorpay. Returns a small summary. */
async function reconcilePayments({ days = 7, limit = 200 } = {}) {
  if (running) return { skipped: 'already running' };
  if (!isMongoConfigured()) return { skipped: 'no database' };
  const auth = razorpayAuth();
  if (!auth) return { skipped: 'Razorpay not configured' };
  running = true;
  const out = { checked: 0, paid: [], duplicates: [], errors: 0 };
  try {
    const db = await getDb();
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const rows = await db.collection('registrations')
      .find({ payment_status: { $in: ['pending', 'failed'] }, order_id: { $type: 'string', $ne: '' }, created_at: { $gte: since } })
      .sort({ created_at: 1 })
      .limit(limit)
      .toArray();
    for (const row of rows) {
      out.checked += 1;
      try {
        const p = await capturedPayment(row.order_id, auth);
        if (!p) continue;
        const done = await markPaid(row, { paymentId: p.id, orderId: row.order_id, via: 'reconcile' });
        if (done) (done.duplicate_of ? out.duplicates : out.paid).push(done.ref);
      } catch (e) {
        out.errors += 1;
      }
    }
    return out;
  } finally {
    running = false;
  }
}

function startPaymentReconcile(minutes = 3) {
  const every = Math.max(1, Number(minutes) || 3) * 60 * 1000;
  const tick = () =>
    reconcilePayments()
      .then((r) => {
        if (r && ((r.paid && r.paid.length) || (r.duplicates && r.duplicates.length))) {
          console.log('[payment-reconcile] marked paid:', r.paid.join(', ') || '-', '| duplicate payments:', r.duplicates.join(', ') || '-');
        }
      })
      .catch((e) => console.warn('[payment-reconcile] failed:', e.message));
  setTimeout(tick, 30 * 1000).unref();
  setInterval(tick, every).unref();
  console.log('[payment-reconcile] checking unpaid bookings against Razorpay every ' + every / 60000 + ' minutes');
}

module.exports = { reconcilePayments, startPaymentReconcile, markPaid };
