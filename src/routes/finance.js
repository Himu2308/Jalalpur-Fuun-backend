const express = require('express');
const { nanoid } = require('nanoid');
const { query } = require('../db');
const { requireAdmin } = require('../middleware/auth');
const { billPhotosEnabled, billPhotosStatus, putObject, signedGetUrl, deleteObject } = require('../lib/r2');

// Finance (admin only): dashboard, expenses (+ bill photos), other income, budget, assets, balance sheet.
const router = express.Router();
router.use(requireAdmin);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const PAYMENT_MODES = new Set(['cash', 'upi', 'bank', 'card']);
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const clean = (v, max) => (v == null ? null : String(v).trim().slice(0, max) || null);

// "Today" and months are in India time.
function todayIST() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
}
function currentMonth() {
  return todayIST().slice(0, 7);
}
function addMonths(month, delta) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
const monthStart = (month) => `${month}-01`;

function isRealDate(s) {
  if (!DATE_RE.test(String(s || ''))) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function parseAmount(v, { allowZero = false } = {}) {
  const n = Number(v);
  if (v === '' || v == null || !Number.isFinite(n) || n < 0 || (!allowZero && n === 0)) return null;
  if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) return null; // max 2 decimals
  return n;
}

async function validGameId(v) {
  if (v === '' || v == null) return { id: null };
  if (!/^\d+$/.test(String(v))) return { error: 'Unknown ride' };
  const g = await query('SELECT id FROM games WHERE id = $1', [v]);
  return g.rows[0] ? { id: g.rows[0].id } : { error: 'Unknown ride' };
}

// ---------- Revenue (read live from bookings) ----------
// Each booking's paid total (after any offer) is split across its rides in proportion to list price.
const ITEM_SHARES_SQL = `
  items AS (SELECT bi.booking_id, bi.game_id, COALESCE(bi.unit_price, 0) * bi.quantity AS line FROM booking_items bi),
  totals AS (SELECT booking_id, SUM(line) AS s FROM items GROUP BY booking_id)`;

// Rows of { month: 'YYYY-MM', game_id, amount } for [from, to) dates.
async function ticketRevenue(from, to) {
  const r = await query(
    `WITH ${ITEM_SHARES_SQL}
     SELECT to_char(b.visit_date, 'YYYY-MM') AS month, i.game_id,
            SUM(CASE WHEN t.s > 0 THEN b.total_amount * i.line / t.s ELSE 0 END) AS amount
     FROM bookings b JOIN items i ON i.booking_id = b.id JOIN totals t ON t.booking_id = b.id
     WHERE b.status = 'paid' AND b.visit_date >= $1 AND b.visit_date < $2
     GROUP BY 1, 2`,
    [from, to]
  );
  return r.rows;
}

// Money returned, counted in the month the refund happened (a failed Razorpay refund returned nothing).
async function refundsOut(from, to) {
  const r = await query(
    `WITH ${ITEM_SHARES_SQL}
     SELECT to_char((r.created_at AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM') AS month, i.game_id,
            SUM(CASE WHEN t.s > 0 THEN
                  (r.cash_amount + r.upi_amount + CASE WHEN r.razorpay_status = 'failed' THEN 0 ELSE r.razorpay_amount END)
                  * i.line / t.s ELSE 0 END) AS amount
     FROM refunds r JOIN items i ON i.booking_id = r.booking_id JOIN totals t ON t.booking_id = r.booking_id
     WHERE (r.created_at AT TIME ZONE 'Asia/Kolkata')::date >= $1 AND (r.created_at AT TIME ZONE 'Asia/Kolkata')::date < $2
     GROUP BY 1, 2`,
    [from, to]
  );
  return r.rows;
}

async function otherIncomeRows(from, to) {
  const r = await query(
    `SELECT to_char(date, 'YYYY-MM') AS month, game_id, SUM(amount) AS amount
     FROM other_income WHERE date >= $1 AND date < $2 GROUP BY 1, 2`,
    [from, to]
  );
  return r.rows;
}

async function expenseRows(from, to) {
  const r = await query(
    `SELECT to_char(date, 'YYYY-MM') AS month, category_id, game_id, SUM(amount) AS amount
     FROM expenses WHERE date >= $1 AND date < $2 GROUP BY 1, 2, 3`,
    [from, to]
  );
  return r.rows;
}

const sumWhere = (rows, pred) => round2(rows.filter(pred).reduce((s, r) => s + Number(r.amount), 0));

async function getSettings() {
  const r = await query('SELECT * FROM finance_settings WHERE id = 1');
  const s = r.rows[0] || {};
  return {
    revenueTarget: Number(s.revenue_target || 0),
    ownerCapital: Number(s.owner_capital || 0),
    loansReceived: Number(s.loans_received || 0),
    loansRepaid: Number(s.loans_repaid || 0),
    actualCashBank: s.actual_cash_bank == null ? null : Number(s.actual_cash_bank),
  };
}

function categoryBudget(cat, revenueTarget) {
  const v = Number(cat.budget_value);
  return round2(cat.budget_basis === 'percent' ? (v / 100) * revenueTarget : v);
}

// ---------- Dashboard ----------
// GET /finance/summary?month=YYYY-MM
router.get('/summary', async (req, res) => {
  const month = MONTH_RE.test(String(req.query.month || '')) ? req.query.month : currentMonth();
  const first = addMonths(month, -5);
  const from = monthStart(first);
  const to = monthStart(addMonths(month, 1));

  const [tickets, refunds, other, exps, settings, cats, games] = await Promise.all([
    ticketRevenue(from, to),
    refundsOut(from, to),
    otherIncomeRows(from, to),
    expenseRows(from, to),
    getSettings(),
    query('SELECT * FROM expense_categories ORDER BY sort_order, name'),
    query("SELECT id, name, status, is_active FROM games ORDER BY sort_order, name"),
  ]);

  const monthTotals = (m) => {
    const ticketRevenue = sumWhere(tickets, (r) => r.month === m);
    const refunded = sumWhere(refunds, (r) => r.month === m);
    const otherIncome = sumWhere(other, (r) => r.month === m);
    const revenue = round2(ticketRevenue - refunded + otherIncome);
    const expenses = sumWhere(exps, (r) => r.month === m);
    return { month: m, ticketRevenue, refunds: refunded, otherIncome, revenue, expenses, profit: round2(revenue - expenses) };
  };

  const trend = [];
  for (let i = 0; i < 6; i += 1) trend.push(monthTotals(addMonths(first, i)));
  const cur = trend[5];
  const prev = trend[4];

  const categories = cats.rows
    .map((c) => {
      const actual = sumWhere(exps, (r) => r.month === month && String(r.category_id) === String(c.id));
      const budget = categoryBudget(c, settings.revenueTarget);
      let status = 'none';
      if (budget > 0) status = actual > budget ? 'over' : actual >= budget * 0.9 ? 'near' : 'ok';
      else if (actual > 0) status = 'unbudgeted';
      return {
        id: c.id,
        name: c.name,
        isActive: c.is_active,
        budget,
        actual,
        remaining: round2(budget - actual),
        usedPct: budget > 0 ? round2((actual / budget) * 100) : null,
        status,
      };
    })
    .filter((c) => c.isActive || c.actual > 0);

  const inMonth = (r) => r.month === month;
  const rides = games.rows
    .map((g) => {
      const same = (r) => inMonth(r) && String(r.game_id) === String(g.id);
      const revenue = round2(sumWhere(tickets, same) - sumWhere(refunds, same) + sumWhere(other, same));
      const directCosts = sumWhere(exps, same);
      return { gameId: g.id, name: g.name, status: g.status, revenue, directCosts, profit: round2(revenue - directCosts) };
    })
    .filter((g) => g.status === 'live' || g.revenue !== 0 || g.directCosts !== 0);
  const sharedCosts = sumWhere(exps, (r) => inMonth(r) && r.game_id == null);
  const sharedIncome = sumWhere(other, (r) => inMonth(r) && r.game_id == null);

  const recent = await query(
    `(SELECT 'expense' AS type, e.id, e.date, e.description, e.amount, c.name AS category, g.name AS ride, e.bill_key IS NOT NULL AS has_bill, e.created_at
      FROM expenses e JOIN expense_categories c ON c.id = e.category_id LEFT JOIN games g ON g.id = e.game_id
      WHERE e.date >= $1 AND e.date < $2)
     UNION ALL
     (SELECT 'income', o.id, o.date, o.description, o.amount, NULL, g.name, false, o.created_at
      FROM other_income o LEFT JOIN games g ON g.id = o.game_id
      WHERE o.date >= $1 AND o.date < $2)
     ORDER BY date DESC, created_at DESC LIMIT 10`,
    [monthStart(month), monthStart(addMonths(month, 1))]
  );

  const totalBudget = round2(categories.reduce((s, c) => s + c.budget, 0));
  res.json({
    month,
    billPhotos: billPhotosStatus(),
    kpis: {
      ...cur,
      margin: cur.revenue ? round2((cur.profit / cur.revenue) * 100) : 0,
      revenueTarget: settings.revenueTarget,
      expenseBudget: totalBudget,
      prev: { revenue: prev.revenue, expenses: prev.expenses, profit: prev.profit },
    },
    trend,
    categories,
    rides,
    sharedCosts,
    sharedIncome,
    recent: recent.rows.map((r) => ({
      type: r.type,
      id: r.id,
      date: r.date,
      description: r.description,
      amount: Number(r.amount),
      category: r.category,
      ride: r.ride,
      hasBill: r.has_bill,
    })),
  });
});

// ---------- Settings (revenue target + balance sheet inputs) ----------
router.get('/settings', async (req, res) => {
  res.json({ settings: await getSettings(), billPhotos: billPhotosStatus() });
});

router.put('/settings', async (req, res) => {
  const fields = { revenueTarget: 'revenue_target', ownerCapital: 'owner_capital', loansReceived: 'loans_received', loansRepaid: 'loans_repaid' };
  const values = {};
  for (const [key, col] of Object.entries(fields)) {
    if (req.body[key] === undefined) continue;
    const n = parseAmount(req.body[key] === '' ? 0 : req.body[key], { allowZero: true });
    if (n == null) return res.status(400).json({ error: `${key} must be 0 or a positive amount` });
    values[col] = n;
  }
  if (req.body.actualCashBank !== undefined) {
    if (req.body.actualCashBank === '' || req.body.actualCashBank === null) values.actual_cash_bank = null;
    else {
      const n = Number(req.body.actualCashBank);
      if (!Number.isFinite(n)) return res.status(400).json({ error: 'Actual cash + bank must be a number' });
      values.actual_cash_bank = round2(n);
    }
  }
  const cols = Object.keys(values);
  if (cols.length) {
    await query(
      `UPDATE finance_settings SET ${cols.map((c, i) => `${c} = $${i + 1}`).join(', ')}, updated_at = now() WHERE id = 1`,
      cols.map((c) => values[c])
    );
  }
  res.json({ settings: await getSettings() });
});

// ---------- Expense categories + budget ----------
function categoryJson(c) {
  return {
    id: c.id,
    name: c.name,
    sortOrder: c.sort_order,
    isActive: c.is_active,
    budgetBasis: c.budget_basis,
    budgetValue: Number(c.budget_value),
    usedCount: c.used_count == null ? undefined : Number(c.used_count),
  };
}

function parseCategory(body) {
  const name = clean(body.name, 60);
  const basis = body.budgetBasis === 'percent' ? 'percent' : 'fixed';
  const value = parseAmount(body.budgetValue === '' || body.budgetValue == null ? 0 : body.budgetValue, { allowZero: true });
  if (!name) return { error: 'Category name is required' };
  if (value == null) return { error: 'Budget must be 0 or a positive number' };
  if (basis === 'percent' && value > 100) return { error: 'A % budget must be between 0 and 100' };
  return { name, basis, value, isActive: body.isActive !== false };
}

router.get('/categories', async (req, res) => {
  const r = await query(
    `SELECT c.*, (SELECT COUNT(*) FROM expenses e WHERE e.category_id = c.id) AS used_count
     FROM expense_categories c ORDER BY c.sort_order, c.name`
  );
  res.json({ categories: r.rows.map(categoryJson), settings: await getSettings() });
});

router.post('/categories', async (req, res) => {
  const c = parseCategory(req.body);
  if (c.error) return res.status(400).json({ error: c.error });
  try {
    const r = await query(
      `INSERT INTO expense_categories (name, sort_order, budget_basis, budget_value, is_active)
       VALUES ($1, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM expense_categories), $2, $3, $4) RETURNING *`,
      [c.name, c.basis, c.value, c.isActive]
    );
    res.status(201).json({ category: categoryJson(r.rows[0]) });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'A category with this name already exists' });
    throw err;
  }
});

router.patch('/categories/:id', async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(404).json({ error: 'Category not found' });
  const c = parseCategory(req.body);
  if (c.error) return res.status(400).json({ error: c.error });
  try {
    const r = await query(
      'UPDATE expense_categories SET name = $1, budget_basis = $2, budget_value = $3, is_active = $4 WHERE id = $5 RETURNING *',
      [c.name, c.basis, c.value, c.isActive, req.params.id]
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'Category not found' });
    res.json({ category: categoryJson(r.rows[0]) });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'A category with this name already exists' });
    throw err;
  }
});

// A category with expenses can only be switched off (kept for history).
router.delete('/categories/:id', async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(404).json({ error: 'Category not found' });
  const used = await query('SELECT COUNT(*)::int AS n FROM expenses WHERE category_id = $1', [req.params.id]);
  if (used.rows[0].n > 0) return res.status(409).json({ error: 'This category has expenses, so it can only be switched off.' });
  const r = await query('DELETE FROM expense_categories WHERE id = $1 RETURNING id', [req.params.id]);
  if (!r.rows[0]) return res.status(404).json({ error: 'Category not found' });
  res.json({ ok: true });
});

// ---------- Expenses ----------
function expenseJson(e) {
  return {
    id: e.id,
    date: e.date,
    categoryId: e.category_id,
    category: e.category_name,
    gameId: e.game_id,
    ride: e.game_name,
    description: e.description,
    amount: Number(e.amount),
    paymentMode: e.payment_mode,
    paidTo: e.paid_to,
    notes: e.notes,
    hasBill: Boolean(e.bill_key),
    billContentType: e.bill_content_type,
  };
}

const EXPENSE_SELECT = `SELECT e.*, c.name AS category_name, g.name AS game_name
  FROM expenses e JOIN expense_categories c ON c.id = e.category_id LEFT JOIN games g ON g.id = e.game_id`;

async function parseExpense(body) {
  if (!isRealDate(body.date)) return { error: 'Enter a valid date' };
  if (body.date > todayIST()) return { error: "The date can't be in the future" };
  if (!/^\d+$/.test(String(body.categoryId || ''))) return { error: 'Choose a category' };
  const cat = await query('SELECT id FROM expense_categories WHERE id = $1', [body.categoryId]);
  if (!cat.rows[0]) return { error: 'Choose a category' };
  const game = await validGameId(body.gameId);
  if (game.error) return { error: game.error };
  const description = clean(body.description, 200);
  if (!description) return { error: 'Enter a description' };
  const amount = parseAmount(body.amount);
  if (amount == null) return { error: 'Enter an amount above ₹0 (max 2 decimals)' };
  if (!PAYMENT_MODES.has(body.paymentMode)) return { error: 'Choose a payment mode' };
  return {
    values: [body.date, body.categoryId, game.id, description, amount, body.paymentMode, clean(body.paidTo, 100), clean(body.notes, 500)],
  };
}

// GET /finance/expenses?month=YYYY-MM&categoryId=&gameId=(id|shared)
router.get('/expenses', async (req, res) => {
  const month = MONTH_RE.test(String(req.query.month || '')) ? req.query.month : currentMonth();
  const params = [monthStart(month), monthStart(addMonths(month, 1))];
  let where = 'e.date >= $1 AND e.date < $2';
  if (/^\d+$/.test(String(req.query.categoryId || ''))) {
    params.push(req.query.categoryId);
    where += ` AND e.category_id = $${params.length}`;
  }
  if (req.query.gameId === 'shared') where += ' AND e.game_id IS NULL';
  else if (/^\d+$/.test(String(req.query.gameId || ''))) {
    params.push(req.query.gameId);
    where += ` AND e.game_id = $${params.length}`;
  }
  const r = await query(`${EXPENSE_SELECT} WHERE ${where} ORDER BY e.date DESC, e.id DESC`, params);
  const expenses = r.rows.map(expenseJson);
  res.json({ month, expenses, total: round2(expenses.reduce((s, e) => s + e.amount, 0)), billPhotos: billPhotosStatus() });
});

router.post('/expenses', async (req, res) => {
  const p = await parseExpense(req.body);
  if (p.error) return res.status(400).json({ error: p.error });
  const r = await query(
    `INSERT INTO expenses (date, category_id, game_id, description, amount, payment_mode, paid_to, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    p.values
  );
  const row = await query(`${EXPENSE_SELECT} WHERE e.id = $1`, [r.rows[0].id]);
  res.status(201).json({ expense: expenseJson(row.rows[0]) });
});

router.patch('/expenses/:id', async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(404).json({ error: 'Expense not found' });
  const p = await parseExpense(req.body);
  if (p.error) return res.status(400).json({ error: p.error });
  const r = await query(
    `UPDATE expenses SET date = $1, category_id = $2, game_id = $3, description = $4, amount = $5,
            payment_mode = $6, paid_to = $7, notes = $8, updated_at = now()
     WHERE id = $9 RETURNING id`,
    [...p.values, req.params.id]
  );
  if (!r.rows[0]) return res.status(404).json({ error: 'Expense not found' });
  const row = await query(`${EXPENSE_SELECT} WHERE e.id = $1`, [req.params.id]);
  res.json({ expense: expenseJson(row.rows[0]) });
});

router.delete('/expenses/:id', async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(404).json({ error: 'Expense not found' });
  const r = await query('DELETE FROM expenses WHERE id = $1 RETURNING bill_key', [req.params.id]);
  if (!r.rows[0]) return res.status(404).json({ error: 'Expense not found' });
  // Remove the photo too (best effort; the expense is already gone).
  if (r.rows[0].bill_key && billPhotosEnabled()) {
    deleteObject(r.rows[0].bill_key).catch((err) => console.error('R2 delete failed:', err.message));
  }
  res.json({ ok: true });
});

// ---------- Bill photos (only when switched on) ----------
const BILL_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };
const MAX_BILL_BYTES = 5 * 1024 * 1024;

function requireBillPhotos(req, res, next) {
  if (!billPhotosEnabled()) return res.status(503).json({ error: 'Bill photos are switched off. Set BILL_PHOTOS_ENABLED=true and the R2 keys to turn them on.' });
  next();
}

// POST /finance/expenses/:id/bill  { contentType, dataBase64 }
router.post('/expenses/:id/bill', requireBillPhotos, async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(404).json({ error: 'Expense not found' });
  const ext = BILL_TYPES[req.body.contentType];
  if (!ext) return res.status(400).json({ error: 'Upload a JPG, PNG, WEBP or PDF' });
  const buffer = Buffer.from(String(req.body.dataBase64 || ''), 'base64');
  if (buffer.length === 0) return res.status(400).json({ error: 'The file is empty' });
  if (buffer.length > MAX_BILL_BYTES) return res.status(413).json({ error: 'The file is larger than 5 MB' });

  const existing = await query('SELECT id, date, bill_key FROM expenses WHERE id = $1', [req.params.id]);
  const exp = existing.rows[0];
  if (!exp) return res.status(404).json({ error: 'Expense not found' });

  const d = new Date(exp.date);
  const key = `bills/${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/expense-${exp.id}-${nanoid(10)}.${ext}`;
  try {
    await putObject(key, buffer, req.body.contentType);
  } catch (err) {
    console.error('R2 upload failed:', err.name, err.message);
    return res.status(502).json({ error: 'Could not upload the bill. Check the R2 keys and bucket name.' });
  }
  await query('UPDATE expenses SET bill_key = $1, bill_content_type = $2, updated_at = now() WHERE id = $3', [key, req.body.contentType, exp.id]);
  if (exp.bill_key) deleteObject(exp.bill_key).catch((err) => console.error('R2 delete failed:', err.message));
  res.json({ ok: true, hasBill: true });
});

// GET /finance/expenses/:id/bill -> { url } short-lived link to view the bill
router.get('/expenses/:id/bill', requireBillPhotos, async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(404).json({ error: 'Expense not found' });
  const r = await query('SELECT bill_key, bill_content_type FROM expenses WHERE id = $1', [req.params.id]);
  if (!r.rows[0]?.bill_key) return res.status(404).json({ error: 'No bill attached' });
  try {
    res.json({ url: await signedGetUrl(r.rows[0].bill_key, 300), contentType: r.rows[0].bill_content_type });
  } catch (err) {
    console.error('R2 sign failed:', err.message);
    res.status(502).json({ error: 'Could not open the bill' });
  }
});

router.delete('/expenses/:id/bill', requireBillPhotos, async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(404).json({ error: 'Expense not found' });
  const before = await query('SELECT bill_key FROM expenses WHERE id = $1', [req.params.id]);
  if (!before.rows[0]) return res.status(404).json({ error: 'Expense not found' });
  await query('UPDATE expenses SET bill_key = NULL, bill_content_type = NULL, updated_at = now() WHERE id = $1', [req.params.id]);
  if (before.rows[0].bill_key) deleteObject(before.rows[0].bill_key).catch((err) => console.error('R2 delete failed:', err.message));
  res.json({ ok: true });
});

// ---------- Other income ----------
function incomeJson(o) {
  return {
    id: o.id,
    date: o.date,
    gameId: o.game_id,
    ride: o.game_name,
    description: o.description,
    amount: Number(o.amount),
    paymentMode: o.payment_mode,
    notes: o.notes,
  };
}

async function parseIncome(body) {
  if (!isRealDate(body.date)) return { error: 'Enter a valid date' };
  if (body.date > todayIST()) return { error: "The date can't be in the future" };
  const game = await validGameId(body.gameId);
  if (game.error) return { error: game.error };
  const description = clean(body.description, 200);
  if (!description) return { error: 'Enter a description' };
  const amount = parseAmount(body.amount);
  if (amount == null) return { error: 'Enter an amount above ₹0 (max 2 decimals)' };
  if (!PAYMENT_MODES.has(body.paymentMode)) return { error: 'Choose a payment mode' };
  return { values: [body.date, game.id, description, amount, body.paymentMode, clean(body.notes, 500)] };
}

const INCOME_SELECT = 'SELECT o.*, g.name AS game_name FROM other_income o LEFT JOIN games g ON g.id = o.game_id';

router.get('/income', async (req, res) => {
  const month = MONTH_RE.test(String(req.query.month || '')) ? req.query.month : currentMonth();
  const r = await query(`${INCOME_SELECT} WHERE o.date >= $1 AND o.date < $2 ORDER BY o.date DESC, o.id DESC`, [
    monthStart(month),
    monthStart(addMonths(month, 1)),
  ]);
  const income = r.rows.map(incomeJson);
  res.json({ month, income, total: round2(income.reduce((s, i) => s + i.amount, 0)) });
});

router.post('/income', async (req, res) => {
  const p = await parseIncome(req.body);
  if (p.error) return res.status(400).json({ error: p.error });
  const r = await query(
    'INSERT INTO other_income (date, game_id, description, amount, payment_mode, notes) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
    p.values
  );
  const row = await query(`${INCOME_SELECT} WHERE o.id = $1`, [r.rows[0].id]);
  res.status(201).json({ income: incomeJson(row.rows[0]) });
});

router.patch('/income/:id', async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(404).json({ error: 'Entry not found' });
  const p = await parseIncome(req.body);
  if (p.error) return res.status(400).json({ error: p.error });
  const r = await query(
    `UPDATE other_income SET date = $1, game_id = $2, description = $3, amount = $4, payment_mode = $5, notes = $6, updated_at = now()
     WHERE id = $7 RETURNING id`,
    [...p.values, req.params.id]
  );
  if (!r.rows[0]) return res.status(404).json({ error: 'Entry not found' });
  const row = await query(`${INCOME_SELECT} WHERE o.id = $1`, [req.params.id]);
  res.json({ income: incomeJson(row.rows[0]) });
});

router.delete('/income/:id', async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(404).json({ error: 'Entry not found' });
  const r = await query('DELETE FROM other_income WHERE id = $1 RETURNING id', [req.params.id]);
  if (!r.rows[0]) return res.status(404).json({ error: 'Entry not found' });
  res.json({ ok: true });
});

// ---------- Assets (at cost, no depreciation) ----------
function assetJson(a) {
  return {
    id: a.id,
    name: a.name,
    gameId: a.game_id,
    ride: a.game_name,
    quantity: a.quantity,
    unitCost: Number(a.unit_cost),
    totalCost: round2(a.quantity * Number(a.unit_cost)),
    purchaseDate: a.purchase_date,
    notes: a.notes,
  };
}

async function parseAsset(body) {
  const name = clean(body.name, 100);
  if (!name) return { error: 'Enter what was bought' };
  const game = await validGameId(body.gameId);
  if (game.error) return { error: game.error };
  const quantity = Number(body.quantity);
  if (!Number.isInteger(quantity) || quantity < 1) return { error: 'Quantity must be a whole number of 1 or more' };
  const unitCost = parseAmount(body.unitCost, { allowZero: true });
  if (unitCost == null) return { error: 'Enter the cost per item' };
  if (!isRealDate(body.purchaseDate)) return { error: 'Enter a valid purchase date' };
  return { values: [name, game.id, quantity, unitCost, body.purchaseDate, clean(body.notes, 300)] };
}

const ASSET_SELECT = 'SELECT a.*, g.name AS game_name FROM assets a LEFT JOIN games g ON g.id = a.game_id';

router.get('/assets', async (req, res) => {
  const r = await query(`${ASSET_SELECT} ORDER BY a.purchase_date DESC, a.id DESC`);
  const assets = r.rows.map(assetJson);
  res.json({ assets, total: round2(assets.reduce((s, a) => s + a.totalCost, 0)) });
});

router.post('/assets', async (req, res) => {
  const p = await parseAsset(req.body);
  if (p.error) return res.status(400).json({ error: p.error });
  const r = await query(
    'INSERT INTO assets (name, game_id, quantity, unit_cost, purchase_date, notes) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
    p.values
  );
  const row = await query(`${ASSET_SELECT} WHERE a.id = $1`, [r.rows[0].id]);
  res.status(201).json({ asset: assetJson(row.rows[0]) });
});

router.patch('/assets/:id', async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(404).json({ error: 'Asset not found' });
  const p = await parseAsset(req.body);
  if (p.error) return res.status(400).json({ error: p.error });
  const r = await query(
    'UPDATE assets SET name = $1, game_id = $2, quantity = $3, unit_cost = $4, purchase_date = $5, notes = $6 WHERE id = $7 RETURNING id',
    [...p.values, req.params.id]
  );
  if (!r.rows[0]) return res.status(404).json({ error: 'Asset not found' });
  const row = await query(`${ASSET_SELECT} WHERE a.id = $1`, [req.params.id]);
  res.json({ asset: assetJson(row.rows[0]) });
});

router.delete('/assets/:id', async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(404).json({ error: 'Asset not found' });
  const r = await query('DELETE FROM assets WHERE id = $1 RETURNING id', [req.params.id]);
  if (!r.rows[0]) return res.status(404).json({ error: 'Asset not found' });
  res.json({ ok: true });
});

// ---------- Balance sheet ----------
// GET /finance/balance-sheet?asOf=YYYY-MM-DD (default today)
router.get('/balance-sheet', async (req, res) => {
  const asOf = isRealDate(req.query.asOf) ? req.query.asOf : todayIST();
  const end = new Date(`${asOf}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() + 1);
  const to = end.toISOString().slice(0, 10);
  const from = '1900-01-01';

  const [tickets, refunds, other, exps, settings, assets] = await Promise.all([
    ticketRevenue(from, to),
    refundsOut(from, to),
    otherIncomeRows(from, to),
    expenseRows(from, to),
    getSettings(),
    query(`${ASSET_SELECT} WHERE a.purchase_date <= $1 ORDER BY a.purchase_date`, [asOf]),
  ]);

  const all = () => true;
  const ticketRevenueTotal = sumWhere(tickets, all);
  const refundsTotal = sumWhere(refunds, all);
  const otherIncomeTotal = sumWhere(other, all);
  const revenue = round2(ticketRevenueTotal - refundsTotal + otherIncomeTotal);
  const expenses = sumWhere(exps, all);
  const assetRows = assets.rows.map(assetJson);
  const assetsCost = round2(assetRows.reduce((s, a) => s + a.totalCost, 0));

  // Group assets by ride for the balance sheet lines.
  const byRide = new Map();
  for (const a of assetRows) {
    const label = a.ride || 'Track & shared';
    byRide.set(label, round2((byRide.get(label) || 0) + a.totalCost));
  }

  const cash = round2(settings.ownerCapital + settings.loansReceived - settings.loansRepaid + revenue - expenses - assetsCost);
  const totalAssets = round2(cash + assetsCost);
  const loanOutstanding = round2(settings.loansReceived - settings.loansRepaid);
  const retained = round2(revenue - expenses);
  const totalEquity = round2(settings.ownerCapital + retained);

  res.json({
    asOf,
    settings,
    running: { ticketRevenue: ticketRevenueTotal, refunds: refundsTotal, otherIncome: otherIncomeTotal, revenue, expenses, assetsCost },
    assets: {
      cash,
      lines: [...byRide.entries()].map(([label, amount]) => ({ label, amount })),
      total: totalAssets,
    },
    liabilities: { loanOutstanding, total: loanOutstanding },
    equity: { ownerCapital: settings.ownerCapital, retainedEarnings: retained, total: totalEquity },
    check: round2(totalAssets - (loanOutstanding + totalEquity)),
    cashCheck:
      settings.actualCashBank == null
        ? null
        : { calculated: cash, actual: settings.actualCashBank, difference: round2(settings.actualCashBank - cash) },
  });
});

module.exports = router;
