const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('express-async-errors');
const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const { client: redisClient } = require('./redis');
const { query } = require('./db');
const { logSuccess, logError } = require('./lib/log');

const authRoutes = require('./routes/auth');
const gamesRoutes = require('./routes/games');
const bookingsRoutes = require('./routes/bookings');
const ticketsRoutes = require('./routes/tickets');
const staffRoutes = require('./routes/staff');
const userLogsRoutes = require('./routes/userLogs');
const counterRoutes = require('./routes/counter');
const attendanceRoutes = require('./routes/attendance');
const refundsRoutes = require('./routes/refunds');
const offersRoutes = require('./routes/offers');
const financeRoutes = require('./routes/finance');

const app = express();

// Allowed browser origins: FRONTEND_ORIGIN (comma-separated for several), plus any localhost port so
// local development works whether Next runs on :3000, :3001, …
const allowedOrigins = String(process.env.FRONTEND_ORIGIN || '')
  .split(',')
  .map((o) => o.trim().replace(/\/$/, ''))
  .filter(Boolean);
const LOCALHOST_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
app.use(
  cors({
    origin: (origin, callback) => {
      // No Origin header = not a browser page (curl, Android app's native requests): allowed.
      callback(null, !origin || allowedOrigins.includes(origin) || LOCALHOST_RE.test(origin));
    },
    credentials: true,
  })
);
// Bill photo uploads (base64) need a bigger body limit; parsed here first so the default 100 KB limit doesn't apply.
app.use('/finance/expenses', express.json({ limit: '8mb' }));
app.use(express.json());
app.use(cookieParser());

app.get('/health', (req, res) => res.json({ ok: true }));

app.use('/auth', authRoutes);
app.use('/games', gamesRoutes);
app.use('/bookings', bookingsRoutes);
app.use('/tickets', ticketsRoutes);
app.use('/staff', staffRoutes);
app.use('/user-logs', userLogsRoutes);
app.use('/counter', counterRoutes);
app.use('/attendance', attendanceRoutes);
app.use('/refunds', refundsRoutes);
app.use('/offers', offersRoutes);
app.use('/finance', financeRoutes);

app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'The upload is too large' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body' });
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
});

const port = process.env.PORT || 4000;

async function start() {
  try {
    await query('SELECT 1');
    logSuccess('Postgres connected');
  } catch (err) {
    logError(`Postgres connection failed: ${err.message}`);
    process.exit(1);
  }

  try {
    await redisClient.connect();
  } catch (err) {
    logError(`Redis connection failed: ${err.message}`);
    process.exit(1);
  }

  app.listen(port, () => logSuccess(`Backend listening on port ${port}`));
}

start();
