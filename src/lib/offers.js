// Offers are always priced on the server: the client only sends a code.
const OFFER_TYPES = new Set(['percent', 'flat', 'bxgy']);
// Online pending bookings hold their offer use for this long (unpaid checkouts don't block it forever).
const PENDING_HOLD_SQL = "(b.status = 'paid' OR (b.status = 'pending' AND b.created_at > now() - interval '30 minutes'))";

const toPaise = (n) => Math.round(Number(n) * 100);
const normalizeCode = (code) => String(code || '').trim().toUpperCase().replace(/\s+/g, '');
const rupees = (n) => `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

function describeOffer(o) {
  if (o.type === 'percent') {
    return `${Number(o.percent_off)}% off${o.max_discount != null ? ` (up to ${rupees(o.max_discount)})` : ''}`;
  }
  if (o.type === 'flat') return `${rupees(o.flat_off)} off`;
  return `Buy ${o.buy_qty} get ${o.free_qty} free`;
}

function publicOfferJson(o) {
  return { code: o.code, title: o.title, description: o.description, summary: describeOffer(o), type: o.type };
}

// Discount in paise for a priced cart: items = [{ unitPrice, quantity }].
function computeDiscountPaise(offer, items) {
  const subtotal = items.reduce((sum, i) => sum + toPaise(i.unitPrice) * i.quantity, 0);
  let discount = 0;
  if (offer.type === 'percent') {
    discount = Math.round((subtotal * Number(offer.percent_off)) / 100);
    if (offer.max_discount != null) discount = Math.min(discount, toPaise(offer.max_discount));
  } else if (offer.type === 'flat') {
    discount = toPaise(offer.flat_off);
  } else if (offer.type === 'bxgy') {
    // Every (buy + free) tickets, the `free` cheapest ones cost nothing.
    const units = items.flatMap((i) => Array(i.quantity).fill(toPaise(i.unitPrice))).sort((a, b) => a - b);
    const freeCount = Math.floor(units.length / (offer.buy_qty + offer.free_qty)) * offer.free_qty;
    discount = units.slice(0, freeCount).reduce((a, b) => a + b, 0);
  }
  return { subtotal, discount: Math.max(0, Math.min(discount, subtotal)) };
}

// Checks an offer can be used for this cart and customer, and prices it.
// db: pool or a transaction client (pass lock: true inside a transaction to serialise usage counting).
// customer: { userId?, phone? } — used for the per-customer limit.
// Returns { offer, subtotalPaise, discountPaise, totalPaise } or { error, status }.
async function applyOffer(db, code, items, customer = {}, { lock = false, minTotalPaise = 0 } = {}) {
  const normalized = normalizeCode(code);
  if (!normalized) return { error: 'Enter an offer code', status: 400 };

  const found = await db.query(`SELECT * FROM offers WHERE code = $1 ${lock ? 'FOR UPDATE' : ''}`, [normalized]);
  const offer = found.rows[0];
  if (!offer || !offer.is_active) return { error: `"${normalized}" is not a valid offer code`, status: 404 };

  if (offer.usage_limit != null) {
    const used = await db.query(`SELECT COUNT(*)::int AS n FROM bookings b WHERE b.offer_id = $1 AND ${PENDING_HOLD_SQL}`, [offer.id]);
    if (used.rows[0].n >= offer.usage_limit) return { error: 'This offer has been fully used up', status: 409 };
  }
  if (offer.per_customer_limit != null && (customer.userId || customer.phone)) {
    const mine = await db.query(
      `SELECT COUNT(*)::int AS n FROM bookings b
       WHERE b.offer_id = $1 AND ${PENDING_HOLD_SQL}
         AND ((b.user_id = $2 AND $2::bigint IS NOT NULL) OR (b.customer_phone = $3 AND $3::text IS NOT NULL))`,
      [offer.id, customer.userId || null, customer.phone || null]
    );
    if (mine.rows[0].n >= offer.per_customer_limit) {
      return { error: `You've already used this offer${offer.per_customer_limit > 1 ? ` ${offer.per_customer_limit} times` : ''}`, status: 409 };
    }
  }

  const { subtotal, discount } = computeDiscountPaise(offer, items);
  if (discount <= 0) {
    const need = offer.type === 'bxgy' ? ` Add at least ${offer.buy_qty + offer.free_qty} tickets.` : '';
    return { error: `This offer doesn't apply to your cart.${need}`, status: 400 };
  }
  const total = subtotal - discount;
  if (total < minTotalPaise) {
    return { error: 'This offer would make the order free online. Please use it at the park counter.', status: 400 };
  }
  return { offer, subtotalPaise: subtotal, discountPaise: discount, totalPaise: total };
}

// Validates the admin form. Returns { values } or { error }.
function parseOfferForm(body) {
  const code = normalizeCode(body.code);
  const title = String(body.title || '').trim().slice(0, 80);
  const type = String(body.type || '');
  const num = (v) => (v === '' || v == null ? null : Number(v));
  const int = (v) => (v === '' || v == null ? null : Number(v));

  if (!/^[A-Z0-9_-]{3,20}$/.test(code)) return { error: 'Code must be 3–20 letters/numbers (e.g. WEEKDAY10)' };
  if (!title) return { error: 'Title is required' };
  if (!OFFER_TYPES.has(type)) return { error: 'Choose a discount type' };

  const v = {
    code, title, type,
    description: String(body.description || '').trim().slice(0, 200) || null,
    percent_off: null, max_discount: null, flat_off: null, buy_qty: null, free_qty: null,
    is_public: body.isPublic !== false,
    is_active: body.isActive !== false,
    usage_limit: int(body.usageLimit),
    per_customer_limit: int(body.perCustomerLimit),
  };
  if (type === 'percent') {
    v.percent_off = num(body.percentOff);
    v.max_discount = num(body.maxDiscount);
    if (!(v.percent_off > 0 && v.percent_off <= 100)) return { error: 'Percent off must be between 1 and 100' };
    if (v.max_discount != null && !(v.max_discount > 0)) return { error: 'Max discount must be a positive amount (or empty)' };
  } else if (type === 'flat') {
    v.flat_off = num(body.flatOff);
    if (!(v.flat_off > 0)) return { error: 'Flat discount must be a positive amount' };
  } else {
    v.buy_qty = int(body.buyQty);
    v.free_qty = int(body.freeQty);
    if (!Number.isInteger(v.buy_qty) || v.buy_qty < 1 || !Number.isInteger(v.free_qty) || v.free_qty < 1) {
      return { error: 'Buy and free quantities must be whole numbers of 1 or more' };
    }
  }
  for (const [key, label] of [['usage_limit', 'Total uses'], ['per_customer_limit', 'Uses per customer']]) {
    if (v[key] != null && !(Number.isInteger(v[key]) && v[key] >= 1)) return { error: `${label} must be a whole number of 1 or more (or empty)` };
  }
  return { values: v };
}

module.exports = {
  applyOffer,
  computeDiscountPaise,
  describeOffer,
  publicOfferJson,
  parseOfferForm,
  normalizeCode,
  PENDING_HOLD_SQL,
};
