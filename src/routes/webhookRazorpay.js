const crypto = require('crypto');
const express = require('express');
const config = require('../config');
const { getDb, isMongoConfigured } = require('../lib/mongodb');
const { confirmIfDue, autoApproveIfOn } = require('../lib/confirm');
const { findPaidRegistration } = require('../lib/duplicates');

const router = express.Router();

// Events we act on. Razorpay fires payment.captured AND order.paid for the same
// successful payment, so both are handled and the DB guard below keeps the pair
// from being applied twice.
const PAID_EVENTS = new Set(['payment.captured', 'order.paid']);
const FAILED_EVENTS = new Set(['payment.failed']);

/**
 * Constant-time signature check.
 *
 * A plain `expected !== signature` leaks, through timing, how much of a guess
 * was correct — which is the one thing a signature check must not do.
 * timingSafeEqual throws when the buffers differ in length, so length is
 * compared first (that much is public: it's a fixed-width hex digest).
 */
function signatureMatches(rawBody, signature, secret) {
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signature || ''), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Keep a record of every webhook we accept, whether or not it matched a
 * booking. When someone says "I paid but got no confirmation", this collection
 * is the only place that can answer whether Razorpay ever told us.
 * Best-effort: never let logging fail the request.
 */
async function audit(db, entry) {
  try {
    await db.collection('webhook_events').insertOne({ ...entry, received_at: new Date() });
  } catch (e) {
    console.warn('[webhook/razorpay] could not write audit row:', e.message);
  }
}

// Receipt prefixes of Yatra trips (YC-, RT-, VR-, …), so an unmatched paid order
// can be told apart from the other apps sharing this Razorpay account.
async function isYatraReceipt(db, receipt) {
  if (typeof receipt !== 'string' || !/^[A-Za-z0-9]{1,6}-/.test(receipt)) return false;
  const prefix = receipt.slice(0, receipt.indexOf('-') + 1).toUpperCase();
  if (prefix === 'YC-') return true;
  try {
    return !!(await db.collection('events').findOne({ 'payments.receiptPrefix': prefix }, { projection: { _id: 1 } }));
  } catch (e) {
    return false;
  }
}

// Razorpay sends application/json; we need the RAW body to verify the
// signature, so this router consumes `express.raw` (mounted in index.js before
// JSON parsing, for this path only).
router.post('/', async (req, res) => {
  const secret = config.razorpay.webhookSecret;
  if (!secret) {
    console.error('[webhook/razorpay] RAZORPAY_WEBHOOK_SECRET is not set — rejecting');
    return res.status(500).json({ error: 'Webhook secret not configured' });
  }

  // Must be the byte-for-byte body Razorpay signed. If it isn't a Buffer the
  // raw parser didn't run for this content-type, and re-serialising a parsed
  // object would not reproduce those bytes — so fail loudly instead of
  // computing a signature over something else and reporting "invalid".
  if (!Buffer.isBuffer(req.body)) {
    console.error('[webhook/razorpay] body was parsed, not raw — check the express.raw mount in index.js');
    return res.status(500).json({ error: 'Raw body unavailable' });
  }
  const rawBody = req.body.toString('utf8');

  if (!signatureMatches(rawBody, req.headers['x-razorpay-signature'], secret)) {
    console.warn('[webhook/razorpay] invalid signature — ignoring');
    return res.status(400).json({ error: 'Invalid signature' });
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return res.status(400).json({ error: 'Malformed JSON' });
  }

  const eventName = event && event.event;
  const deliveryId = String(req.headers['x-razorpay-event-id'] || '');
  const payment = event?.payload?.payment?.entity || null;
  const order = event?.payload?.order?.entity || null;

  // Nothing we act on — acknowledge so Razorpay stops retrying.
  if (!PAID_EVENTS.has(eventName) && !FAILED_EVENTS.has(eventName)) {
    return res.json({ ok: true, ignored: eventName || 'unknown' });
  }

  if (!isMongoConfigured()) {
    console.warn('[webhook/razorpay] MongoDB not configured — cannot reconcile', eventName);
    return res.json({ ok: true, reconciled: false });
  }
  if (!payment) {
    console.warn('[webhook/razorpay]', eventName, 'carried no payment entity');
    return res.json({ ok: true, reconciled: false });
  }

  const orderId = payment.order_id || order?.id || null;
  // The order's receipt is the booking ref (create-order writes it), so it is a
  // usable fallback for bookings made before order_id was stored on the row.
  const receipt = order?.receipt || null;

  try {
    const db = await getDb();

    // Retries deliver the same event id. Skip work we've already done rather
    // than sending a second WhatsApp message.
    if (deliveryId) {
      const seen = await db.collection('webhook_events').findOne({ delivery_id: deliveryId, handled: true });
      if (seen) return res.json({ ok: true, duplicate: true });
    }

    const match = { $or: [] };
    if (orderId) match.$or.push({ order_id: orderId });
    if (receipt) match.$or.push({ ref: receipt });
    if (match.$or.length === 0) {
      await audit(db, { delivery_id: deliveryId, event: eventName, handled: false, reason: 'no order_id or receipt' });
      return res.json({ ok: true, reconciled: false });
    }

    if (FAILED_EVENTS.has(eventName)) {
      // Only ever move a still-pending booking to failed — never contradict a
      // capture that already landed.
      const r = await db.collection('registrations').updateOne(
        { ...match, payment_status: 'pending' },
        { $set: { payment_status: 'failed', payment_id: payment.id, updated_at: new Date() } }
      );
      await audit(db, {
        delivery_id: deliveryId, event: eventName, handled: true,
        order_id: orderId, payment_id: payment.id, matched: r.matchedCount,
      });
      console.log('[webhook/razorpay] payment failed:', orderId, '→ rows updated:', r.modifiedCount);
      return res.json({ ok: true, reconciled: r.modifiedCount > 0 });
    }

    // Paid. The `$ne: 'paid'` guard makes this idempotent: whichever of
    // payment.captured / order.paid arrives first does the work, and the second
    // (and any retry) finds nothing to change.
    // A second payment from a number that already has a paid booking for the
    // trip is flagged duplicate_of (refund it) and gets no second message.
    let duplicateOf = null;
    try {
      const target = await db.collection('registrations').findOne({ ...match, payment_status: { $ne: 'paid' } });
      if (target) {
        const dup = await findPaidRegistration(target.event_code, target.phone, target.ref);
        if (dup) duplicateOf = dup.ref;
      }
    } catch (e) { /* unknown: not flagged */ }
    const row = await db.collection('registrations').findOneAndUpdate(
      { ...match, payment_status: { $ne: 'paid' } },
      {
        $set: {
          payment_status: 'paid',
          payment_id: payment.id,
          order_id: orderId,
          paid_via: 'webhook',
          ...(duplicateOf ? { duplicate_of: duplicateOf } : {}),
          updated_at: new Date(),
        },
      },
      { returnDocument: 'after' }
    );

    if (!row) {
      // Either the browser already confirmed it (normal), or nothing matches
      // (needs a human) — the audit row tells them apart.
      const exists = await db.collection('registrations').findOne(match, { projection: { ref: 1, payment_status: 1 } });
      await audit(db, {
        delivery_id: deliveryId, event: eventName, handled: true,
        order_id: orderId, payment_id: payment.id, receipt,
        matched: exists ? 1 : 0,
        reason: exists ? 'already ' + exists.payment_status : 'no matching booking',
      });
      if (!exists) {
        // This Razorpay account is shared with the other apps, so every payment
        // they take also arrives here and legitimately matches no Yatra
        // booking. Logging that at warning level buried the real problems in
        // red, so an unknown order is now an ordinary info line; only an order
        // carrying one of OUR receipt prefixes is worth shouting about.
        const ours = await isYatraReceipt(db, receipt);
        if (ours) {
          console.warn('[webhook/razorpay] PAID but no matching Yatra booking — order', orderId, 'receipt', receipt);
        } else {
          console.log('[webhook/razorpay] paid order not from Yatra (another app on this Razorpay account) — order', orderId);
        }
      }
      return res.json({ ok: true, reconciled: false });
    }

    console.log('[webhook/razorpay] payment confirmed:', orderId, '→', payment.id, 'ref', row.ref);
    await audit(db, {
      delivery_id: deliveryId, event: eventName, handled: true,
      order_id: orderId, payment_id: payment.id, ref: row.ref, matched: 1,
    });

    await confirmIfDue(row.duplicate_of ? row : await autoApproveIfOn(row));
    return res.json({ ok: true, reconciled: true });
  } catch (e) {
    // A non-2xx makes Razorpay retry, which is what we want for a transient
    // database problem.
    console.error('[webhook/razorpay] DB error:', e);
    return res.status(502).json({ error: String(e) });
  }
});

module.exports = router;
