-- Finance: expenses, other income, monthly budget, simple asset list and balance-sheet inputs.
-- Ticket income is NOT stored here: it is read live from bookings (online + counter) minus refunds.

CREATE TABLE IF NOT EXISTS expense_categories (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  sort_order INT NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT true,
  -- Monthly budget: a fixed ₹ amount, or a % of the monthly revenue target.
  budget_basis TEXT NOT NULL DEFAULT 'fixed' CHECK (budget_basis IN ('fixed', 'percent')),
  budget_value NUMERIC(12, 2) NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS expenses (
  id BIGSERIAL PRIMARY KEY,
  date DATE NOT NULL,
  category_id BIGINT NOT NULL REFERENCES expense_categories(id),
  game_id BIGINT REFERENCES games(id) ON DELETE SET NULL,     -- NULL = common / shared cost
  description TEXT NOT NULL,
  amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
  payment_mode TEXT NOT NULL CHECK (payment_mode IN ('cash', 'upi', 'bank', 'card')),
  paid_to TEXT,
  notes TEXT,
  bill_key TEXT,                                               -- object key of the bill photo in R2
  bill_content_type TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS expenses_date_idx ON expenses (date);

-- Income from outside the ticketing app (events, parties, sponsorship …).
CREATE TABLE IF NOT EXISTS other_income (
  id BIGSERIAL PRIMARY KEY,
  date DATE NOT NULL,
  game_id BIGINT REFERENCES games(id) ON DELETE SET NULL,
  description TEXT NOT NULL,
  amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
  payment_mode TEXT NOT NULL CHECK (payment_mode IN ('cash', 'upi', 'bank', 'card')),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS other_income_date_idx ON other_income (date);

-- Vehicles and big purchases: shown on the balance sheet at cost, not counted as monthly expenses.
CREATE TABLE IF NOT EXISTS assets (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  game_id BIGINT REFERENCES games(id) ON DELETE SET NULL,
  quantity INT NOT NULL DEFAULT 1 CHECK (quantity > 0),
  unit_cost NUMERIC(14, 2) NOT NULL CHECK (unit_cost >= 0),
  purchase_date DATE NOT NULL,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Single row of finance settings.
CREATE TABLE IF NOT EXISTS finance_settings (
  id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  revenue_target NUMERIC(14, 2) NOT NULL DEFAULT 0,   -- monthly revenue target
  owner_capital NUMERIC(14, 2) NOT NULL DEFAULT 0,
  loans_received NUMERIC(14, 2) NOT NULL DEFAULT 0,
  loans_repaid NUMERIC(14, 2) NOT NULL DEFAULT 0,
  actual_cash_bank NUMERIC(14, 2),                    -- what's really in hand + bank, to check against
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO finance_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- One-time: the 11 categories and starting budgets from the Jalalpur_Fuun_Accounts.xlsx workbook.
CREATE TABLE IF NOT EXISTS app_seeds (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now());
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_seeds WHERE name = '015_expense_categories') THEN
    INSERT INTO app_seeds (name) VALUES ('015_expense_categories');
    INSERT INTO expense_categories (name, sort_order, budget_basis, budget_value) VALUES
      ('Salaries & Wages', 1, 'fixed', 120000),
      ('Petrol & Fuel', 2, 'percent', 8),
      ('Accessories & Safety Gear', 3, 'fixed', 15000),
      ('Maintenance & Spare Parts', 4, 'percent', 6),
      ('Miscellaneous', 5, 'fixed', 10000),
      ('Social Media Marketing', 6, 'percent', 3),
      ('Advertising (Offline & Paid)', 7, 'percent', 3),
      ('Interest on Investment / Loan', 8, 'fixed', 25000),
      ('Electricity & Water', 9, 'fixed', 15000),
      ('Insurance & Permits', 10, 'fixed', 5000),
      ('Rent / Lease', 11, 'fixed', 0)
    ON CONFLICT (name) DO NOTHING;
  END IF;
END $$;
