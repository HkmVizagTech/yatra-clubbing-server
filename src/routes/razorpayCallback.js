const crypto = require('crypto');
const express = require('express');
const config = require('../config');
const { getDb, isMongoConfigured } = require('../lib/mongodb');
const { markPaid } = require('../lib/paymentReconcile');

const router = express.Router();

// POST /api/razorpay/callback?ref=…&return=<site origin>
//
// Razorpay's "redirect" checkout. Browsers that block the payment popup (in-app
// browsers of Instagram / WhatsApp / Facebook, strict popup blockers) are sent
// through Razorpay as a full-page redirect instead, and Razorpay POSTs the
// result here as a form. We check the signature, mark the booking paid (which
// also sends the WhatsApp confirmation when the trip does that instantly), and
// send the person on to the success page — or back to the trip on failure.

function allowedOrigin(raw) {
  const fallback = config.frontendUrls[0] || 'https://yatra.harekrishnavizag.org';
  let origin;
  try {
    origin = new URL(String(raw || '')).origin;
  } catch (e) {
    return fallback.replace(/\/+$/, '');
  }
  const ok = config.frontendUrls.some((u) => {
    try { return new URL(u).origin === origin; } catch (e) { return false; }
  });
  return ok || /^http:\/\/localhost(:\d+)?$/.test(origin) ? origin : fallback.replace(/\/+$/, '');
}

function signatureOk(orderId, paymentId, signature) {
  const secret = config.razorpay.keySecret;
  if (!secret || !orderId || !paymentId || !signature) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function handle(req, res) {
  const q = req.query || {};
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const site = allowedOrigin(q.return);
  const ref = String(q.ref || '').trim();

  let row = null;
  if (ref && isMongoConfigured()) {
    try { row = await (await getDb()).collection('registrations').findOne({ ref }); } catch (e) { /* below */ }
  }
  const tripPath = row && (row.event_slug || row.event_code) ? '/' + encodeURIComponent(row.event_slug || row.event_code) : '/';

  const paymentId = b.razorpay_payment_id;
  const orderId = b.razorpay_order_id;
  if (!row || !signatureOk(orderId, paymentId, b.razorpay_signature) || (row.order_id && row.order_id !== orderId)) {
    // Failed, cancelled or unverifiable. If money was actually taken, the
    // reconciler will still find it with Razorpay within a few minutes.
    const why = (b.error && (b.error.description || b.error.reason)) || b['error[description]'] || 'Payment was not completed.';
    return res.redirect(303, `${site}${tripPath}?payment=failed&reason=${encodeURIComponent(String(why).slice(0, 160))}`);
  }

  try {
    if (row.payment_status !== 'paid') {
      row = (await markPaid(row, { paymentId, orderId, via: 'redirect' })) || row;
    }
  } catch (e) {
    console.warn('[razorpay/callback] could not mark', ref, 'paid:', e.message);
  }

  const params = new URLSearchParams({
    ref: row.ref,
    event: row.event_code || '',
    name: row.name || '',
    phone: row.phone || '',
    total: String(row.total || ''),
    tier: row.pass_key || '',
    idw: row.id_waived ? '1' : '',
  });
  return res.redirect(303, `${site}/success?${params.toString()}`);
}

router.post('/', handle);
router.get('/', handle);

module.exports = router;
