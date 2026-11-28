-- Offers / coupon codes, usable at online checkout and at the counter.
CREATE TABLE IF NOT EXISTS offers (
  id BIGSERIAL PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,                  -- stored UPPERCASE, e.g. WEEKDAY10
  title TEXT NOT NULL,                        -- e.g. "10% off your rides"
  description TEXT,
  type TEXT NOT NULL CHECK (type IN ('percent', 'flat', 'bxgy')),
  percent_off NUMERIC(5, 2),                  -- percent: 1–100
  max_discount NUMERIC(10, 2),                -- percent: optional cap in ₹
  flat_off NUMERIC(10, 2),                    -- flat: ₹ off the order
  buy_qty INT,                                -- bxgy: buy this many tickets ...
  free_qty INT,                               -- ... get this many (the cheapest) free
  is_public BOOLEAN NOT NULL DEFAULT true,    -- listed at checkout; false = hidden code, works only if typed
  is_active BOOLEAN NOT NULL DEFAULT true,
  usage_limit INT,                            -- total uses across everyone (NULL = unlimited)
  per_customer_limit INT,                     -- uses per customer (NULL = unlimited)
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- What a booking was charged: subtotal (list price) − discount = total_amount (what was paid).
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS offer_id BIGINT REFERENCES offers(id);
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS subtotal_amount NUMERIC(10, 2);
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS discount_amount NUMERIC(10, 2) NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS bookings_offer_idx ON bookings (offer_id) WHERE offer_id IS NOT NULL;
