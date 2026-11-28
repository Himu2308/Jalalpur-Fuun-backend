const express = require('express');
const { query, pool } = require('../db');
const { requireAdmin, requireAnySession } = require('../middleware/auth');
const { resolveCart, normalizePhone } = require('../lib/bookingHelpers');
const { applyOffer, describeOffer, publicOfferJson, parseOfferForm, PENDING_HOLD_SQL } = require('../lib/offers');

const router = express.Router();

// Offers listed at checkout / counter: active and public (hidden codes only work when typed).
router.get('/available', async (req, res) => {
  const result = await query(
    `SELECT * FROM offers o
     WHERE o.is_active AND o.is_public
       AND (o.usage_limit IS NULL OR o.usage_limit >
            (SELECT COUNT(*) FROM bookings b WHERE b.offer_id = o.id AND ${PENDING_HOLD_SQL}))
     ORDER BY o.created_at DESC`
  );
  res.json({ offers: result.rows.map(publicOfferJson) });
});

// Price a cart with an offer code, without booking. Customers (checkout), staff and admin (counter).
// Body: { items: [{ gameKey, variantId?, quantity }], code, customerPhone? (counter) }
router.post('/preview', requireAnySession, async (req, res) => {
  const cart = await resolveCart(req.body.items);
  if (cart.error) return res.status(400).json({ error: cart.error });

  let customer = {};
  if (req.userId) {
    const u = await query('SELECT id, phone FROM users WHERE id = $1', [req.userId]);
    customer = { userId: req.userId, phone: u.rows[0]?.phone || null };
  } else if (req.body.customerPhone) {
    customer = { phone: normalizePhone(req.body.customerPhone) };
  }

  const priced = await applyOffer(pool, req.body.code, cart.resolvedItems, customer, {
    minTotalPaise: req.sessionKind === 'user' ? 100 : 0, // Razorpay needs at least ₹1
  });
  if (priced.error) return res.status(priced.status).json({ error: priced.error });
  res.json({
    offer: publicOfferJson(priced.offer),
    subtotal: priced.subtotalPaise / 100,
    discount: priced.discountPaise / 100,
    total: priced.totalPaise / 100,
  });
});

// ---------- Admin ----------

function adminOfferJson(o) {
  return {
    id: o.id,
    code: o.code,
    title: o.title,
    description: o.description,
    type: o.type,
    summary: describeOffer(o),
    percentOff: o.percent_off == null ? null : Number(o.percent_off),
    maxDiscount: o.max_discount == null ? null : Number(o.max_discount),
    flatOff: o.flat_off == null ? null : Number(o.flat_off),
    buyQty: o.buy_qty,
    freeQty: o.free_qty,
    isPublic: o.is_public,
    isActive: o.is_active,
    usageLimit: o.usage_limit,
    perCustomerLimit: o.per_customer_limit,
    usedCount: o.used_count ?? 0,
    totalDiscount: Number(o.total_discount ?? 0),
    createdAt: o.created_at,
  };
}

router.get('/', requireAdmin, async (req, res) => {
  const result = await query(
    `SELECT o.*,
            (SELECT COUNT(*)::int FROM bookings b WHERE b.offer_id = o.id AND b.status = 'paid') AS used_count,
            (SELECT COALESCE(SUM(b.discount_amount), 0) FROM bookings b WHERE b.offer_id = o.id AND b.status = 'paid') AS total_discount
     FROM offers o ORDER BY o.created_at DESC`
  );
  res.json({ offers: result.rows.map(adminOfferJson) });
});

const COLUMNS = ['code', 'title', 'description', 'type', 'percent_off', 'max_discount', 'flat_off', 'buy_qty', 'free_qty', 'is_public', 'is_active', 'usage_limit', 'per_customer_limit'];

router.post('/', requireAdmin, async (req, res) => {
  const parsed = parseOfferForm(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  try {
    const result = await query(
      `INSERT INTO offers (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
      COLUMNS.map((c) => parsed.values[c])
    );
    res.status(201).json({ offer: adminOfferJson(result.rows[0]) });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: `The code ${parsed.values.code} already exists` });
    throw err;
  }
});

router.patch('/:id', requireAdmin, async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(404).json({ error: 'Offer not found' });
  const parsed = parseOfferForm(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  try {
    const result = await query(
      `UPDATE offers SET ${COLUMNS.map((c, i) => `${c} = $${i + 1}`).join(', ')}, updated_at = now()
       WHERE id = $${COLUMNS.length + 1} RETURNING *`,
      [...COLUMNS.map((c) => parsed.values[c]), req.params.id]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Offer not found' });
    res.json({ offer: adminOfferJson(result.rows[0]) });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: `The code ${parsed.values.code} already exists` });
    throw err;
  }
});

// Quick on/off from the list.
router.patch('/:id/active', requireAdmin, async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(404).json({ error: 'Offer not found' });
  if (typeof req.body.isActive !== 'boolean') return res.status(400).json({ error: 'isActive must be true or false' });
  const result = await query('UPDATE offers SET is_active = $1, updated_at = now() WHERE id = $2 RETURNING *', [req.body.isActive, req.params.id]);
  if (!result.rows[0]) return res.status(404).json({ error: 'Offer not found' });
  res.json({ offer: adminOfferJson(result.rows[0]) });
});

// An offer that has been used is kept for the booking history; switch it off instead.
router.delete('/:id', requireAdmin, async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(404).json({ error: 'Offer not found' });
  const used = await query('SELECT COUNT(*)::int AS n FROM bookings WHERE offer_id = $1', [req.params.id]);
  if (used.rows[0].n > 0) {
    return res.status(409).json({ error: 'This offer has been used on bookings, so it can only be switched off, not deleted.' });
  }
  const result = await query('DELETE FROM offers WHERE id = $1 RETURNING id', [req.params.id]);
  if (!result.rows[0]) return res.status(404).json({ error: 'Offer not found' });
  res.json({ ok: true });
});

module.exports = router;
