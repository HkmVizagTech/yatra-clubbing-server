const crypto = require('crypto');
const express = require('express');
const config = require('../config');
const { getDb, isMongoConfigured } = require('../lib/mongodb');
const { getEventBySlug, getNextRef } = require('../lib/events');
const { parseDataUri } = require('../lib/cloudinary'); // just the data-URI parser; uploads go to R2 (lib/storage.js)
const { resolvePrice } = require('../lib/pricing');
const { findPaidRegistration, ALREADY_REGISTERED } = require('../lib/duplicates');
const { uploadStudentId, signedIdUrl } = require('../lib/storage');
const { autoApproveOn } = require('../lib/confirm');

const router = express.Router();

// A payment from the browser is only trusted when Razorpay's signature checks
// out (HMAC of "order_id|payment_id" with our key secret). Anything else stays
// pending; the webhook / reconciler confirm it with Razorpay directly.
function paymentIsGenuine(p) {
  const secret = config.razorpay.keySecret;
  if (!secret || !p || !p.paymentId || !p.orderId || !p.signature) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${p.orderId}|${p.paymentId}`).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(p.signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Seat and accommodation on a yatra are allocated separately for men and
// women, so every student registration carries one of exactly these two.
const GENDERS = ['male', 'female'];

// POST /api/register
router.post('/', async (req, res) => {
  const b = req.body || {};

  if (!isMongoConfigured()) {
    console.log('[register] MongoDB not configured — booking:', JSON.stringify({ ...b, id_card: '[omitted]', idCard: '[omitted]' }));
    return res.json({ saved: false, configured: false });
  }

  const sentPayment = b.payment || {};
  const paidNow = paymentIsGenuine(sentPayment);
  const eventSlug = String(b.event_code || b.event_slug || b.eventSlug || '');
  const event = eventSlug ? await getEventBySlug(eventSlug) : null;
  if (eventSlug && !event) {
    return res.status(404).json({ saved: false, error: 'Event not found' });
  }
  const eventCode = event?.code || eventSlug;

  // Closed (or ended) trips take no NEW bookings. A booking that already exists,
  // or one that is being saved after a payment went through, must still be saved.
  if (event && event.status !== 'active') {
    const paid = paidNow;
    let existing = null;
    if (!paid && b.ref) {
      try { existing = await (await getDb()).collection('registrations').findOne({ ref: b.ref }, { projection: { _id: 1 } }); } catch { /* treated as new */ }
    }
    if (!paid && !existing) {
      return res.status(409).json({ saved: false, closed: true, error: event.ended ? 'This trip has ended, so registrations are closed.' : 'Registrations for this trip are closed.' });
    }
  }

  const tickets = b.tickets || {};
  // An unverified payment is kept for reference but does NOT make the booking paid.
  const payment = paidNow ? sentPayment : { orderId: sentPayment.orderId };

  // The pass decides who the booking is for. The event (set in admin) is the
  // source of truth: a tier flagged requiresStudentId is a student pass, any
  // other tier is for working people. Price comes from the tier, never from
  // the browser.
  const tierKey = String(b.pass_key || Object.keys(tickets)[0] || '');
  const eventTiers = Array.isArray(event && event.tickets) ? event.tickets : [];
  const tier = eventTiers.find((t) => t.key === tierKey) || null;
  if (eventTiers.length > 0 && !tier) {
    return res.status(400).json({ saved: false, error: 'That pass is not available for this yatra.' });
  }
  const passType = tier ? (tier.requiresStudentId ? 'student' : 'general') : (b.pass_type === 'general' ? 'general' : 'student');

  const name = String(b.name || '').trim();
  const phone = String(b.phone || '').trim();

  // Normal price, or the returning-attendee price if this number is on the
  // admin's uploaded list.
  let priced = null;
  if (tier) {
    try {
      priced = await resolvePrice(event, tier, phone);
    } catch (e) {
      return res.status(502).json({ saved: false, error: 'Could not confirm the price right now. Please try again.' });
    }
  }
  const total = priced ? priced.amount : Number(b.total) || 0;
  const returning = !!(priced && priced.returning);
  const college = String(b.college || '').trim();
  const organisation = String(b.organisation || '').trim();
  const age = Number(b.age);
  const gender = String(b.gender || '').trim().toLowerCase();

  if (!name) return res.status(400).json({ saved: false, error: 'Full name is required.' });
  if (!/^[0-9]{10}$/.test(phone)) return res.status(400).json({ saved: false, error: 'Enter a valid 10-digit mobile number.' });

  // One number, one booking. A new attempt is turned away; but if a payment has ALREADY
  // gone through (two tabs racing), the booking is saved and flagged for the admin, because
  // the money is taken and has to be accounted for (refund).
  let duplicateOf = null;
  if (event) {
    try {
      const dup = await findPaidRegistration(event.code, phone, b.ref);
      if (dup) {
        if (!paidNow) {
          return res.status(409).json({ saved: false, already_registered: true, error: ALREADY_REGISTERED });
        }
        duplicateOf = dup.ref;
      }
    } catch (e) { /* a failed check must not block a genuine booking */ }
  }
  if (!Number.isFinite(age) || age < 10 || age > 100) return res.status(400).json({ saved: false, error: 'Enter a valid age.' });
  if (!GENDERS.includes(gender)) return res.status(400).json({ saved: false, error: 'Please select your gender.' });
  if (passType === 'student' && !college) {
    return res.status(400).json({ saved: false, error: 'College / school name is required.' });
  }

  // Student passes MUST have an ID on file. It arrives as a data-URI on the first
  // save and goes to Cloudflare R2; later saves for the same booking (after
  // payment) reuse the stored one.
  // People on the returning list (attended before) don't need to upload an ID on trips
  // that are set that way. The server decides this from their phone number — never from
  // anything the browser says.
  const waiveId = passType === 'student' && !!(priced && priced.returning) && !!(event && event.returning && event.returning.skipId);
  let newIdKey = null;
  if (passType === 'student' && !waiveId) {
    const query0 = { ref: b.ref };
    if (eventCode) query0.event_code = eventCode;
    if (b.id_card) {
      const { mime, b64 } = parseDataUri(String(b.id_card), 'image/jpeg');
      if (!/^image\/(jpeg|png|webp)$/.test(mime) || b64.length > 6 * 1024 * 1024) {
        return res.status(400).json({ saved: false, error: 'Upload a clear JPG or PNG photo of your ID (under 4 MB).' });
      }
      try {
        newIdKey = await uploadStudentId(Buffer.from(b64, 'base64'), mime, b.ref || Date.now(), eventCode);
      } catch (e) {
        console.error('[register] ID upload to R2 failed:', e.message);
        return res.status(e.code === 'NOT_CONFIGURED' ? 503 : 502).json({ saved: false, error: 'We could not upload your ID. Please try again.' });
      }
    } else {
      const db0 = await getDb();
      const prior = await db0.collection('registrations').findOne(query0, { projection: { id_card_key: 1, id_card_url: 1 } });
      if (!prior || !(prior.id_card_key || prior.id_card_url)) {
        return res.status(400).json({ saved: false, error: 'Please upload your student ID card. It is required for a student pass.' });
      }
    }
  }

  const now = new Date();
  const totalQty = Object.values(tickets).reduce((s, n) => s + (Number(n) || 0), 0);
  const setFields = {
    event_code: eventCode || eventSlug,
    event_slug: event.slug || eventSlug,
    ref: b.ref,
    name,
    phone,
    email: b.email || null,
    age: Number.isFinite(age) ? age : null,
    college: passType === 'student' ? college : null,
    organisation: passType === 'general' ? (organisation || null) : null,
    pass_key: tier ? tier.key : tierKey || null,
    ...(newIdKey ? { id_card_key: newIdKey } : {}),
    course: passType === 'student' ? String(b.course || '').trim() || null : null,
    year_of_study: passType === 'student' ? String(b.year_of_study || '').trim() || null : null,
    gender: GENDERS.includes(gender) ? gender : null,
    pass_type: passType,
    qty_general: passType === 'general' ? totalQty : 0,
    qty_student: passType === 'student' ? totalQty : 0,
    total,
    returning_attendee: returning,
    student_status: passType === 'student' ? (waiveId ? 'verified' : (b.studentStatus || 'Pending ID verification')) : null,
    id_waived: waiveId,
    duplicate_of: duplicateOf,
    payment_id: payment.paymentId || null,
    order_id: payment.orderId || null,
    payment_signature: payment.signature || null,
    ...(paidNow ? { paid_via: 'browser' } : {}),
    raw: { ...b, id_card: undefined, idCard: undefined },
    updated_at: now,
  };

  try {
    const db = await getDb();
    // Upsert by ref so an incomplete booking captured on entry is updated in
    // place when payment completes (no duplicate row).
    const query = { ref: b.ref };
    if (eventCode) query.event_code = eventCode;
    // Never move a paid booking back to pending (a late pre-save, a retry).
    const existingRow = await db.collection('registrations').findOne(query, { projection: { payment_status: 1, order_id: 1 } });
    if (paidNow) setFields.payment_status = 'paid';
    else if (!existingRow || existingRow.payment_status !== 'paid') setFields.payment_status = 'pending';
    // Trip set to approve students automatically once they pay (not a duplicate payment).
    if (paidNow && passType === 'student' && !duplicateOf && autoApproveOn(event)) {
      const cur = await db.collection('registrations').findOne(query, { projection: { student_status: 1 } });
      if (!cur || !/^rejected/.test(String(cur.student_status || ''))) {
        setFields.student_status = 'verified';
        setFields.approved_by = 'auto (paid)';
        setFields.approved_at = now;
      }
    }
    if (existingRow && existingRow.payment_status === 'paid' && !paidNow) {
      delete setFields.payment_id;
      delete setFields.payment_signature;
      if (!setFields.order_id) delete setFields.order_id;
    }
    // Keep the order id create-order stored if this save doesn't carry one.
    if (!setFields.order_id && existingRow && existingRow.order_id) delete setFields.order_id;
    await db.collection('registrations').updateOne(
      query,
      { $set: setFields, $setOnInsert: { created_at: now } },
      { upsert: true }
    );
    res.json({ saved: true, paid: paidNow || !!(existingRow && existingRow.payment_status === 'paid') });
  } catch (e) {
    res.status(502).json({ saved: false, error: String(e) });
  }
});

module.exports = router;
