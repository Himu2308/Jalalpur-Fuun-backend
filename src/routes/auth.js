const express = require('express');
const { OAuth2Client } = require('google-auth-library');
const { query, pool } = require('../db');
const {
  createSession,
  destroySession,
  destroyAllSessions,
  USER_TTL_SECONDS,
  WORKER_TTL_SECONDS,
  ADMIN_TTL_SECONDS,
} = require('../lib/sessions');
const { requireUser, requireWorker, requireAdmin } = require('../middleware/auth');
const { linkCounterBookings, normalizePhone, isValidIndianMobile } = require('../lib/bookingHelpers');

const router = express.Router();
const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

// Customer login via Google ID token (from Google Identity Services on the frontend)
router.post('/google', async (req, res) => {
  const { idToken } = req.body;
  if (!idToken) return res.status(400).json({ error: 'idToken is required' });

  let payload;
  try {
    const ticket = await googleClient.verifyIdToken({
      idToken,
      audience: process.env.GOOGLE_CLIENT_ID,
    });
    payload = ticket.getPayload();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid Google token' });
  }

  const { sub, email, name } = payload;

  const existing = await query('SELECT * FROM users WHERE google_sub = $1', [sub]);
  let user = existing.rows[0];

  if (!user) {
    const inserted = await query(
      'INSERT INTO users (google_sub, email, name) VALUES ($1, $2, $3) RETURNING *',
      [sub, email, name]
    );
    user = inserted.rows[0];
  }

  // Tickets bought at the counter with this email/phone before the customer had an account show up now.
  await linkCounterBookings(user.id, { email: user.email, phone: user.phone });

  const token = await createSession('user', user.id, {}, USER_TTL_SECONDS);
  res.json({ token, user: userJson(user) });
});

function userJson(user) {
  return { id: user.id, email: user.email, name: user.name, phone: user.phone };
}

// Customer login with just a 10-digit mobile number — NO OTP yet (planned).
// The number opens the account it belongs to (including a Google account that added this number);
// a new number creates a phone-only account.
router.post('/phone-login', async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  if (!isValidIndianMobile(phone)) {
    return res.status(400).json({ error: 'Enter a valid 10-digit Indian mobile number' });
  }

  // If two old accounts share a number, prefer the Google-linked one, then the oldest.
  const existing = await query(
    'SELECT * FROM users WHERE phone = $1 ORDER BY (google_sub IS NOT NULL) DESC, id LIMIT 1',
    [phone]
  );
  let user = existing.rows[0];
  const created = !user;
  if (!user) {
    const inserted = await query('INSERT INTO users (phone) VALUES ($1) RETURNING *', [phone]);
    user = inserted.rows[0];
  }

  await linkCounterBookings(user.id, { phone });
  const token = await createSession('user', user.id, {}, USER_TTL_SECONDS);
  res.status(created ? 201 : 200).json({ token, user: userJson(user), created });
});

// Current customer — lets the app confirm a saved session is still valid when a page opens.
router.get('/me', requireUser, async (req, res) => {
  const result = await query('SELECT id, email, name, phone FROM users WHERE id = $1', [req.userId]);
  if (!result.rows[0]) return res.status(401).json({ error: 'Account no longer exists' });
  res.json({ user: result.rows[0] });
});

router.post('/logout', requireUser, async (req, res) => {
  await destroySession('user', req.userId, req.sid);
  res.json({ ok: true });
});

// Add/update the phone number of the logged-in customer (the step after a first Google login).
// If a phone-only account (made with phone login) already has this number, it is merged into this one:
// its bookings move here and the phone-only account is removed. A number already on a different
// Google account is refused.
router.post('/phone', requireUser, async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  if (!isValidIndianMobile(phone)) {
    return res.status(400).json({ error: 'Enter a valid 10-digit Indian mobile number' });
  }

  const others = await query('SELECT id, google_sub FROM users WHERE phone = $1 AND id <> $2', [phone, req.userId]);
  if (others.rows.some((u) => u.google_sub)) {
    return res.status(409).json({ error: 'This number is already linked to another Google account. Use a different number, or sign in with that Google account.' });
  }
  const mergeIds = others.rows.map((u) => u.id);

  const client = await pool.connect();
  let user;
  try {
    await client.query('BEGIN');
    if (mergeIds.length > 0) {
      await client.query('UPDATE bookings SET user_id = $1 WHERE user_id = ANY($2::bigint[])', [req.userId, mergeIds]);
      await client.query('DELETE FROM users WHERE id = ANY($1::bigint[])', [mergeIds]);
    }
    const result = await client.query(
      'UPDATE users SET phone = $1 WHERE id = $2 RETURNING id, email, name, phone',
      [phone, req.userId]
    );
    user = result.rows[0];
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  // The merged-away phone accounts no longer exist: end their logins on other devices.
  for (const id of mergeIds) await destroyAllSessions('user', id);

  await linkCounterBookings(req.userId, { phone });
  res.json({ user, mergedAccounts: mergeIds.length });
});

function workerJson(worker) {
  return { id: worker.id, uid: worker.uid, name: worker.name, role: worker.role, canSell: worker.can_sell };
}

// Worker login: UID only, no password. A worker can only scan tickets for their assigned game.
router.post('/worker-login', async (req, res) => {
  const { uid } = req.body;
  if (!uid) return res.status(400).json({ error: 'uid is required' });

  const result = await query('SELECT * FROM staff WHERE uid = $1', [uid]);
  const worker = result.rows[0];
  if (!worker) return res.status(401).json({ error: 'Invalid UID' });

  const token = await createSession('worker', worker.id, { role: worker.role }, WORKER_TTL_SECONDS);
  res.json({ token, worker: workerJson(worker) });
});

// Current worker profile, so the staff app picks up permission changes (e.g. can_sell) without re-login.
router.get('/worker-me', requireWorker, async (req, res) => {
  const result = await query('SELECT * FROM staff WHERE id = $1', [req.workerId]);
  if (!result.rows[0]) return res.status(401).json({ error: 'Worker account no longer exists' });
  res.json({ worker: workerJson(result.rows[0]) });
});

router.post('/worker-logout', requireWorker, async (req, res) => {
  await destroySession('worker', req.workerId, req.sid);
  res.json({ ok: true });
});

// Admin login: a single shared password (ADMIN_PASSWORD env var) — no individual admin accounts.
router.post('/admin-login', async (req, res) => {
  const { password } = req.body;
  if (!password || password !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Invalid password' });
  }
  const token = await createSession('admin', 'shared', {}, ADMIN_TTL_SECONDS);
  res.json({ token });
});

// Lets the admin panel confirm its saved session is still valid before showing the dashboard.
router.get('/admin-me', requireAdmin, (req, res) => {
  res.json({ ok: true });
});

router.post('/admin-logout', requireAdmin, async (req, res) => {
  await destroySession('admin', 'shared', req.sid);
  res.json({ ok: true });
});

module.exports = router;
