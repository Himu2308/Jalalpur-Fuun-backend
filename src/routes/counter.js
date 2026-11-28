const express = require('express');
const { query, pool } = require('../db');
const { requireWorkerOrAdmin } = require('../middleware/auth');
const { variantLabel, resolveCart, issueTickets, normalizePhone } = require('../lib/bookingHelpers');
const { applyOffer } = require('../lib/offers');

const router = express.Router();

// Admin can always sell; a worker only when the admin has turned on "can sell" for them (checked live, not from the session).
async function requireSeller(req, res, next) {
  if (req.isAdmin) return next();
  const result = await query('SELECT can_sell FROM staff WHERE id = $1', [req.workerId]);
  if (!result.rows[0]?.can_sell) {
    return res.status(403).json({ error: 'You are not allowed to sell tickets. Ask the admin to enable counter sales for you.' });
  }
  next();
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PAYMENT_METHODS = new Set(['cash', 'upi', 'split']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const toPaise = (amount) => Math.round(Number(amount) * 100);

// Walk-in sale at the counter: any logged-in worker, or admin, sells tickets on behalf of a customer
// who pays cash, UPI (to the park's own UPI QR, recorded manually), or a split of both.
// Body: { items, customer: { phone?, email?, name? }, payment: { method, cashAmount?, upiRef? }, expectedTotal, offerCode? }
router.post('/sales', requireWorkerOrAdmin, requireSeller, async (req, res) => {
  const { items, customer = {}, payment = {}, expectedTotal, offerCode } = req.body;

  const phone = customer.phone ? normalizePhone(customer.phone) : null;
  const email = customer.email ? String(customer.email).trim().toLowerCase() : null;
  const name = customer.name ? String(customer.name).trim().slice(0, 100) : null;
  if (!phone && !email) return res.status(400).json({ error: 'Enter the customer phone number or email' });
  if (phone && !/^[6-9]\d{9}$/.test(phone)) return res.status(400).json({ error: 'Enter a valid 10-digit mobile number' });
  if (email && !EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });

  const cart = await resolveCart(items);
  if (cart.error) return res.status(400).json({ error: cart.error });

  const method = payment.method;
  if (!PAYMENT_METHODS.has(method)) return res.status(400).json({ error: 'Choose cash, UPI, or split payment' });

  // If this customer already has an app account, put the tickets straight into it (email match wins over phone).
  const userResult = await query(
    `SELECT id FROM users
     WHERE (LOWER(email) = LOWER($1) AND $1::text IS NOT NULL) OR (phone = $2 AND $2::text IS NOT NULL)
     ORDER BY (LOWER(email) = LOWER($1)) DESC NULLS LAST, id
     LIMIT 1`,
    [email, phone]
  );
  const userId = userResult.rows[0]?.id || null;

  const client = await pool.connect();
  let bookingId;
  let visitDate;
  let issuedItems;
  let subtotalPaise = toPaise(cart.total);
  let discountPaise = 0;
  let offer = null;
  let cashPaise;
  let upiPaise;
  let upiRef;
  try {
    await client.query('BEGIN');
    const fail = async (status, error) => {
      await client.query('ROLLBACK');
      return res.status(status).json({ error });
    };

    if (offerCode) {
      // Locks the offer row so its usage limit can't be overshot by simultaneous sales.
      const priced = await applyOffer(client, offerCode, cart.resolvedItems, { userId, phone }, { lock: true });
      if (priced.error) return await fail(priced.status, priced.error);
      subtotalPaise = priced.subtotalPaise;
      discountPaise = priced.discountPaise;
      offer = priced.offer;
    }
    const totalPaise = subtotalPaise - discountPaise;

    // Guards against a price or offer changing between the counter screen and taking the money.
    if (expectedTotal != null && toPaise(expectedTotal) !== totalPaise) {
      return await fail(409, `Prices have changed — the total is now ₹${totalPaise / 100}. Refresh and check the amount with the customer.`);
    }

    if (method === 'cash') cashPaise = totalPaise;
    else if (method === 'upi') cashPaise = 0;
    else {
      cashPaise = toPaise(payment.cashAmount);
      if (!Number.isFinite(cashPaise) || cashPaise <= 0 || cashPaise >= totalPaise) {
        return await fail(400, 'For split payment, the cash part must be more than ₹0 and less than the total');
      }
    }
    upiPaise = totalPaise - cashPaise;
    upiRef = upiPaise > 0 && payment.upiRef ? String(payment.upiRef).trim().slice(0, 64) : null;

    const bookingResult = await client.query(
      `INSERT INTO bookings
         (user_id, visit_date, total_amount, status, source, sold_by_staff_id,
          customer_name, customer_phone, customer_email, payment_method, cash_amount, upi_amount, upi_ref,
          offer_id, subtotal_amount, discount_amount)
       VALUES ($1, CURRENT_DATE, $2, 'paid', 'counter', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING id, visit_date`,
      [
        userId,
        totalPaise / 100,
        req.isAdmin ? null : req.workerId,
        name,
        phone,
        email,
        method,
        cashPaise / 100,
        upiPaise / 100,
        upiRef,
        offer ? offer.id : null,
        subtotalPaise / 100,
        discountPaise / 100,
      ]
    );
    bookingId = bookingResult.rows[0].id;
    visitDate = bookingResult.rows[0].visit_date;

    for (const item of cart.resolvedItems) {
      await client.query(
        'INSERT INTO booking_items (booking_id, game_id, game_variant_id, quantity, unit_price) VALUES ($1, $2, $3, $4, $5)',
        [bookingId, item.gameId, item.variantId, item.quantity, item.unitPrice]
      );
    }
    issuedItems = await issueTickets(client, bookingId, visitDate);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  res.status(201).json({
    sale: {
      id: bookingId,
      visitDate,
      total: (subtotalPaise - discountPaise) / 100,
      subtotal: subtotalPaise / 100,
      discount: discountPaise / 100,
      offerCode: offer ? offer.code : null,
      paymentMethod: method,
      cashAmount: cashPaise / 100,
      upiAmount: upiPaise / 100,
      upiRef,
      customer: { name, phone, email },
      linkedToAccount: Boolean(userId),
      items: issuedItems.map((item) => ({ ...item, tickets: item.tickets.map((t) => ({ id: t.id, qrToken: t.qr_token, status: 'unused' })) })),
    },
  });
});

// Counter sales for one day with totals. Admin sees everyone's (optionally one seller's); a worker sees only their own.
router.get('/sales', requireWorkerOrAdmin, async (req, res) => {
  const date = DATE_RE.test(String(req.query.date || '')) ? req.query.date : null;
  const params = [date];
  let sellerFilter = '';
  if (!req.isAdmin) {
    params.push(req.workerId);
    sellerFilter = `AND b.sold_by_staff_id = $${params.length}`;
  } else if (req.query.seller === 'admin') {
    sellerFilter = 'AND b.sold_by_staff_id IS NULL';
  } else if (/^\d+$/.test(String(req.query.seller || ''))) {
    params.push(req.query.seller);
    sellerFilter = `AND b.sold_by_staff_id = $${params.length}`;
  }

  const result = await query(
    `SELECT b.id, b.created_at, b.total_amount, b.payment_method, b.cash_amount, b.upi_amount, b.upi_ref,
            b.discount_amount, (SELECT o.code FROM offers o WHERE o.id = b.offer_id) AS offer_code,
            b.customer_name, b.customer_phone, b.customer_email, b.user_id IS NOT NULL AS linked,
            s.uid AS sold_by_uid, s.name AS sold_by_name,
            (SELECT STRING_AGG(g.name || COALESCE(' (' || INITCAP(gv.mode) || ' · ' || gv.laps || ' min)', '') || ' × ' || bi.quantity, ', ' ORDER BY bi.id)
               FROM booking_items bi
               JOIN games g ON g.id = bi.game_id
               LEFT JOIN game_variants gv ON gv.id = bi.game_variant_id
              WHERE bi.booking_id = b.id) AS items_summary,
            (SELECT COALESCE(SUM(bi.quantity), 0) FROM booking_items bi WHERE bi.booking_id = b.id)::int AS ticket_count,
            (SELECT COUNT(*) FROM tickets t JOIN booking_items bi ON bi.id = t.booking_item_id
              WHERE bi.booking_id = b.id AND t.status = 'cancelled')::int AS cancelled_count,
            (SELECT COALESCE(SUM(r.cash_amount), 0) FROM refunds r WHERE r.booking_id = b.id) AS refunded_cash,
            (SELECT COALESCE(SUM(r.upi_amount), 0) FROM refunds r WHERE r.booking_id = b.id) AS refunded_upi
     FROM bookings b
     LEFT JOIN staff s ON s.id = b.sold_by_staff_id
     WHERE b.source = 'counter' AND b.visit_date = COALESCE($1::date, CURRENT_DATE) ${sellerFilter}
     ORDER BY b.created_at DESC`,
    params
  );

  const totals = result.rows.reduce(
    (acc, row) => ({
      sales: acc.sales + 1,
      tickets: acc.tickets + row.ticket_count - row.cancelled_count,
      cancelledTickets: acc.cancelledTickets + row.cancelled_count,
      total: acc.total + Number(row.total_amount),
      cash: acc.cash + Number(row.cash_amount),
      upi: acc.upi + Number(row.upi_amount),
      refundedCash: acc.refundedCash + Number(row.refunded_cash),
      refundedUpi: acc.refundedUpi + Number(row.refunded_upi),
    }),
    { sales: 0, tickets: 0, cancelledTickets: 0, total: 0, cash: 0, upi: 0, refundedCash: 0, refundedUpi: 0 }
  );

  // Admin's full-day view: cash/UPI handed back on *online* bookings also comes out of the counter.
  totals.onlineRefundedCash = 0;
  totals.onlineRefundedUpi = 0;
  if (req.isAdmin && !req.query.seller) {
    const online = await query(
      `SELECT COALESCE(SUM(r.cash_amount), 0) AS cash, COALESCE(SUM(r.upi_amount), 0) AS upi
       FROM refunds r JOIN bookings b ON b.id = r.booking_id
       WHERE b.source = 'online' AND r.created_at::date = COALESCE($1::date, CURRENT_DATE)`,
      [date]
    );
    totals.onlineRefundedCash = Number(online.rows[0].cash);
    totals.onlineRefundedUpi = Number(online.rows[0].upi);
  }
  for (const key of Object.keys(totals)) totals[key] = Math.round(totals[key] * 100) / 100;

  res.json({ sales: result.rows, totals });
});

// One counter sale with its QR tickets, for reprinting. A worker can only open their own sales.
router.get('/sales/:id', requireWorkerOrAdmin, async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(404).json({ error: 'Sale not found' });

  const bookingResult = await query(
    `SELECT id, visit_date, total_amount, payment_method, cash_amount, upi_amount, upi_ref,
            customer_name, customer_phone, customer_email, sold_by_staff_id, user_id, discount_amount,
            (SELECT o.code FROM offers o WHERE o.id = bookings.offer_id) AS offer_code
     FROM bookings WHERE id = $1 AND source = 'counter'`,
    [req.params.id]
  );
  const booking = bookingResult.rows[0];
  if (!booking || (!req.isAdmin && String(booking.sold_by_staff_id) !== String(req.workerId))) {
    return res.status(404).json({ error: 'Sale not found' });
  }

  const rows = await query(
    `SELECT bi.id AS booking_item_id, g.key AS game_key, g.name AS game_name, g.image_url, gv.mode, gv.laps,
            t.id AS ticket_id, t.qr_token, t.status
     FROM booking_items bi
     JOIN games g ON g.id = bi.game_id
     LEFT JOIN game_variants gv ON gv.id = bi.game_variant_id
     JOIN tickets t ON t.booking_item_id = bi.id
     WHERE bi.booking_id = $1
     ORDER BY bi.id, t.id`,
    [booking.id]
  );

  const itemsMap = new Map();
  for (const row of rows.rows) {
    if (!itemsMap.has(row.booking_item_id)) {
      itemsMap.set(row.booking_item_id, {
        bookingItemId: row.booking_item_id,
        gameKey: row.game_key,
        gameName: row.game_name,
        imageUrl: row.image_url,
        variantLabel: variantLabel(row.mode, row.laps),
        tickets: [],
      });
    }
    itemsMap.get(row.booking_item_id).tickets.push({ id: row.ticket_id, qrToken: row.qr_token, status: row.status });
  }

  res.json({
    sale: {
      id: booking.id,
      visitDate: booking.visit_date,
      total: Number(booking.total_amount),
      discount: Number(booking.discount_amount),
      offerCode: booking.offer_code,
      paymentMethod: booking.payment_method,
      cashAmount: Number(booking.cash_amount),
      upiAmount: Number(booking.upi_amount),
      upiRef: booking.upi_ref,
      customer: { name: booking.customer_name, phone: booking.customer_phone, email: booking.customer_email },
      linkedToAccount: Boolean(booking.user_id),
      items: Array.from(itemsMap.values()),
    },
  });
});

module.exports = router;
