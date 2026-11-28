-- Activities get a status (live = bookable, coming_soon = shown on the home page but not bookable)
-- and customer-facing details for the home page cards.
ALTER TABLE games ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'live';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'games_status_check') THEN
    ALTER TABLE games ADD CONSTRAINT games_status_check CHECK (status IN ('live', 'coming_soon'));
  END IF;
END $$;
ALTER TABLE games ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE games ADD COLUMN IF NOT EXISTS badge TEXT;      -- e.g. "Most loved"
ALTER TABLE games ADD COLUMN IF NOT EXISTS min_age TEXT;    -- e.g. "8+"

-- One-time content (migrations re-run on every deploy, so this records that it ran;
-- anything the admin later edits or deletes stays that way).
CREATE TABLE IF NOT EXISTS app_seeds (
  name TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
DECLARE next_sort INT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_seeds WHERE name = '013_home_rides') THEN
    INSERT INTO app_seeds (name) VALUES ('013_home_rides');

    UPDATE games
    SET description = COALESCE(description, 'Race wheel-to-wheel on a smooth circuit built for speed and sharp corners.'),
        badge = COALESCE(badge, 'Most loved'),
        min_age = COALESCE(min_age, '8+')
    WHERE key = 'gokarting';

    SELECT COALESCE(MAX(sort_order), 0) + 1 INTO next_sort FROM games;
    INSERT INTO games (key, name, price_per_person, is_active, status, description, badge, min_age, sort_order) VALUES
      ('dirt_buggy', 'Dirt Buggy', 0, true, 'coming_soon',
       'Roll-caged buggies, mud, bumps and jumps. Hold tight and floor it.', 'Off-road', '12+', next_sort),
      ('dirt_bike', 'Dirt Bike', 0, true, 'coming_soon',
       'Take on the dirt track on two wheels. Basic riding experience needed.', 'For experienced riders', '16+', next_sort + 1)
    ON CONFLICT (key) DO NOTHING;
  END IF;
END $$;
