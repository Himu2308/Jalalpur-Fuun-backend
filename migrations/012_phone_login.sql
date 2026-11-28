-- Customers can sign up with just a 10-digit mobile number (no OTP yet), so a customer may have
-- no Google account and no email. A number belongs to one account: phone login opens it.
ALTER TABLE users ALTER COLUMN google_sub DROP NOT NULL;
ALTER TABLE users ALTER COLUMN email DROP NOT NULL;

-- Store numbers the same way everywhere: 10 digits, no +91 / spaces.
UPDATE users
SET phone = RIGHT(REGEXP_REPLACE(phone, '\D', '', 'g'), 10)
WHERE phone IS NOT NULL
  AND phone !~ '^[0-9]{10}$'
  AND LENGTH(REGEXP_REPLACE(phone, '\D', '', 'g')) >= 10;

CREATE INDEX IF NOT EXISTS users_phone_idx ON users (phone);
