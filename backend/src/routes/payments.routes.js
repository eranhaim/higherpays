'use strict';
// Payments: one row per checkout attempt. Created by the webhook or the
// reconciler, completed by the agent (customer + category), reversed here.
const express = require('express');
const { query, withTransaction } = require('../db');
const {
  requirePermission, requireArchiveManager, requirePlatformAdmin, requireWorkspaceManager,
} = require('../middleware');
const { asyncHandler } = require('../lib/http');
const { audit } = require('../util/audit');
const { isStr, isOptStr, badRequest, assertDateFilter, toCSV } = require('../util/validate');
const { parseLimit, decodeCursor, page } = require('../lib/cursor');
const { resolveDataScope, scopeParams } = require('../auth/dataScope');
const { hasPermission } = require('../auth/permissions');
const { isActingPlatformAdmin } = require('../auth/platformAdmin');
const { resolveAttribution, repostSales } = require('../services/attribution');
const paymentsService = require('../services/payments.service');
const { recordLinkEvent } = require('../services/linkEvents');
const config = require('../config');
const currencies = require('../services/currencies.service');
const { getProviderReserve } = require('../services/providerReserve');
const { getRollingReserve, revenueAdjustment, releaseRollingReserve } = require('../services/rollingReserve');
const { round2 } = require('../lib/money');
const {
  enqueueLifecycleEventForReference,
  drainMarketplaceOutbox,
  queueLifecycleEventForReference,
} = require('./marketplace.routes');

const router = express.Router({ mergeParams: true });
const { wid, uid } = require('../lib/scope');

const SELECT = `
  SELECT p.*, a.name AS account, cu.name AS customer, cu.telegram_name AS customer_telegram,
         ca.name AS category, u.full_name AS agent, pl.reference_id AS link_reference, pl.type AS link_type,
         t.provider_transaction_id, t.fee AS provider_fee, t.surcharge, t.fee_is_estimate,
         t.status AS provider_status, t.provider_decline_code, t.provider_decline_reason,
         t.provider_decline_code_source, t.provider_decline_reason_source,
         (SELECT SUM(platform_fee) FROM revenue_entries re WHERE re.transaction_id = t.id AND re.entry_type = 'sale') AS platform_fee,
         (SELECT SUM(distributable) FROM revenue_entries re WHERE re.transaction_id = t.id AND re.entry_type = 'sale') AS distributable
    FROM payments p
    JOIN accounts a ON a.id = p.account_id
    LEFT JOIN customers cu ON cu.id = p.customer_id
    LEFT JOIN categories ca ON ca.id = p.category_id
    LEFT JOIN agents ag ON ag.id = p.agent_id
    LEFT JOIN users u ON u.id = ag.user_id
    LEFT JOIN payment_links pl ON pl.id = p.payment_link_id
         LEFT JOIN transactions t ON t.payment_id = p.id AND t.type = 'payment'`;

// Whether the platform fee is shown depends on who asks: an agent or an owner
// sees the payment, not what the agency was charged for it.
//
// No fee figure of any kind reaches a scoped caller — not the platform fee,
// not its margin or PSP parts, and not a combined total.
function publicPayment(p, { seesFees, seesAgents }) {
  return {
    id: p.id, currency: p.currency, status: p.status,
    paymentMethod: p.payment_method, providerPaymentId: p.provider_payment_id,
    providerTransactionId: p.provider_transaction_id, occurredAt: p.occurred_at,
    accountId: p.account_id, account: p.account,
    ...(seesAgents ? { agentId: p.agent_id, agent: p.agent } : {}),
    customerId: p.customer_id, customer: p.customer, customerTelegram: p.customer_telegram,
    categoryId: p.category_id, category: p.category,
    linkId: p.payment_link_id, linkReference: p.link_reference, linkType: p.link_type,
    reviewRequired: p.review_reason != null,
    reviewReason: p.review_reason,
    archivedAt: p.archived_at,
    needsDetails: p.status === 'paid' && p.review_reason == null && p.category_id == null,
    ...(p.status === 'failed' ? {
      declineCode: p.provider_decline_code,
      declineReason: p.provider_decline_reason,
      declineCodeSource: p.provider_decline_code_source,
      declineReasonSource: p.provider_decline_reason_source,
    } : {}),
    ...(seesFees ? {
      amount: Number(p.amount),
      checkoutFee: Number(p.surcharge || 0),
      platformFee: p.platform_fee == null ? null : Number(p.platform_fee),
      feeIsEstimate: p.fee_is_estimate !== false,
    } : {
      amountAfterFees: p.distributable == null ? null : Number(p.distributable),
    }),
  };
}

// What a caller may sort by. Not free text: the key picks the expression, the
// cast the cursor comparison, and `keyOf` reads the value back off a row for
// the next cursor. Mirrored in frontend/src/api/endpoints/payments.ts.
const PAYMENT_SORTS = {
  date: { expr: 'p.occurred_at', cast: 'timestamptz', keyOf: (r) => r.occurred_at },
  amount: { expr: 'p.amount', cast: 'numeric', keyOf: (r) => r.amount },
  status: { expr: 'p.status', cast: 'text', keyOf: (r) => r.status },
};
const DEFAULT_SORT = 'date';

function sortFor(req) {
  const key = typeof req.query.sort === 'string' && PAYMENT_SORTS[req.query.sort] ? req.query.sort : DEFAULT_SORT;
  const dir = req.query.dir === 'asc' ? 'ASC' : 'DESC';
  return { ...PAYMENT_SORTS[key], dir, after: dir === 'ASC' ? '>' : '<' };
}

function numericFilter(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  return Number.isFinite(Number(value)) ? value : null;
}

function paymentFilterParams(req, scope, { canFilterFees }) {
  const q = typeof req.query.q === 'string' && req.query.q.trim()
    ? `%${req.query.q.trim().toLowerCase()}%`
    : null;
  return [
    wid(req), ...scopeParams(scope),
    req.query.status || null, req.query.accountId || null, req.query.agentId || null,
    req.query.customerId || null, req.query.categoryId || null,
    req.query.from || null, req.query.to || null, q, req.query.needsDetails === 'true',
    numericFilter(req.query.minAmount), numericFilter(req.query.maxAmount),
    canFilterFees ? numericFilter(req.query.minFee) : null,
    canFilterFees ? numericFilter(req.query.maxFee) : null,
  ];
}

const PAYMENT_FILTERS = `
  ($2::uuid IS NULL OR p.agent_id = $2::uuid)
  AND ($3::uuid IS NULL OR (p.account_id = $3::uuid
       OR EXISTS (SELECT 1 FROM marketplace_order_lines mol
                    JOIN marketplace_orders mo ON mo.marketplace_order_id = mol.marketplace_order_id
                   WHERE mo.payment_link_id = p.payment_link_id AND mol.account_id = $3::uuid)))
  AND ($4::text IS NULL OR p.status = $4::text)
  AND ($5::uuid IS NULL OR (p.account_id = $5::uuid
       OR EXISTS (SELECT 1 FROM marketplace_order_lines mol
                    JOIN marketplace_orders mo ON mo.marketplace_order_id = mol.marketplace_order_id
                   WHERE mo.payment_link_id = p.payment_link_id AND mol.account_id = $5::uuid)))
  AND ($6::uuid IS NULL OR p.agent_id = $6::uuid)
  AND ($7::uuid IS NULL OR p.customer_id = $7::uuid)
  AND ($8::uuid IS NULL OR p.category_id = $8::uuid)
  AND ($9::timestamptz IS NULL OR p.occurred_at >= $9::timestamptz)
  AND ($10::timestamptz IS NULL OR p.occurred_at <= $10::timestamptz)
  AND ($11::text IS NULL OR lower(COALESCE(pl.reference_id, '')) LIKE $11::text
       OR lower(COALESCE(t.provider_transaction_id, '')) LIKE $11::text
       OR lower(COALESCE(t.provider_decline_code, '')) LIKE $11::text
       OR lower(COALESCE(t.provider_decline_reason, '')) LIKE $11::text
       OR lower(COALESCE(p.provider_payment_id, '')) LIKE $11::text
       OR lower(COALESCE(cu.name, '')) LIKE $11::text
       OR lower(COALESCE(cu.telegram_name, '')) LIKE $11::text
       OR lower(a.name) LIKE $11::text
       OR lower(COALESCE(u.full_name, '')) LIKE $11::text
       OR lower(COALESCE(ca.name, '')) LIKE $11::text
       OR lower(p.status) LIKE $11::text
       OR lower(COALESCE(p.payment_method, '')) LIKE $11::text
       OR lower(p.amount::text) LIKE $11::text
       OR lower(p.currency) LIKE $11::text
       OR lower(COALESCE(t.fee::text, '')) LIKE $11::text)
  AND (NOT $12::boolean OR (p.status = 'paid' AND p.review_reason IS NULL AND p.category_id IS NULL))
  AND ($13::numeric IS NULL OR p.amount >= $13::numeric)
  AND ($14::numeric IS NULL OR p.amount <= $14::numeric)
  AND ($15::numeric IS NULL OR EXISTS (
    SELECT 1 FROM revenue_entries fee_entry
     WHERE fee_entry.transaction_id = t.id
       AND fee_entry.entry_type = 'sale'
       AND fee_entry.platform_fee >= $15::numeric
  ))
  AND ($16::numeric IS NULL OR EXISTS (
    SELECT 1 FROM revenue_entries fee_entry
     WHERE fee_entry.transaction_id = t.id
       AND fee_entry.entry_type = 'sale'
       AND fee_entry.platform_fee <= $16::numeric
  ))
  AND p.archived_at IS NULL`;

// The list and the export answer the same question with the same filters;
// only the page size differs. `cursor` null and `limit` null mean "all".
//
// A superseded attempt is not listed: the agency asked to see one paid row per
// order. The attempt stays in the link's timeline and in the summary's
// attempt and decline counts.
async function listPayments(c, req, { cursor, limit, canFilterFees }) {
  const sort = sortFor(req);
  const scope = await resolveDataScope(c, req);
  return (await c.query(
    `${SELECT}
      WHERE p.workspace_id = $1
        AND ${PAYMENT_FILTERS}
        AND p.status <> 'superseded'
        AND ($17::text IS NULL OR (${sort.expr}, p.id) ${sort.after} ($17::${sort.cast}, $18::uuid))
      ORDER BY ${sort.expr} ${sort.dir}, p.id ${sort.dir} LIMIT $19`,
    [...paymentFilterParams(req, scope, { canFilterFees }),
      cursor ? cursor.value : null, cursor ? cursor.id : null, limit])).rows;
}

// GET /?limit&cursor&sort&dir&status&accountId&agentId&customerId&categoryId&from&to&q&needsDetails&minAmount&maxAmount&minFee&maxFee
router.get('/', requirePermission('payments.view'), asyncHandler(async (req, res) => {
  assertDateFilter(req.query);
  const limit = parseLimit(req.query.limit);
  const cursor = decodeCursor(req.query.cursor);
  const seesFees = hasPermission(req.access, 'data.view_all');
  const rows = await withTransaction((c) => listPayments(c, req, {
    cursor, limit: limit + 1, canFilterFees: seesFees,
  }));
  const result = page(rows, limit, sortFor(req).keyOf, (r) => r.id);
  res.json({ items: result.items.map((r) => publicPayment(r, { seesFees, seesAgents: hasPermission(req.access, 'agents.view') })), nextCursor: result.nextCursor });
}));

// GET /summary — the filtered totals across all matching rows, before pagination.
router.get('/summary', requirePermission('payments.view'), asyncHandler(async (req, res) => {
  assertDateFilter(req.query);
  const out = await withTransaction(async (c) => {
    const scope = await resolveDataScope(c, req);
    // Every total below is in one currency; summing across currencies would be meaningless.
    const currency = await currencies.resolveReportingCurrency(c, wid(req), req.query.currency);
    const row = (await c.query(
      `WITH matching AS (
         ${SELECT}
          WHERE p.workspace_id = $1
            AND ${PAYMENT_FILTERS}
            AND p.currency = $17::char(3)
       )
       SELECT COALESCE(SUM(amount) FILTER (WHERE status = 'paid' AND review_reason IS NULL), 0) AS gross_content,
              COALESCE(SUM(COALESCE(platform_fee, 0)) FILTER (WHERE status = 'paid' AND review_reason IS NULL), 0) AS platform_fees,
              COALESCE(SUM(COALESCE(distributable, 0)) FILTER (WHERE status = 'paid' AND review_reason IS NULL), 0) AS after_fees,
              COUNT(*) FILTER (WHERE provider_status = 'approved')::int AS approved_payments,
              COUNT(*) FILTER (WHERE provider_status IN ('pending', 'approved', 'declined'))::int AS attempts,
              COUNT(*) FILTER (WHERE provider_status = 'declined')::int AS declined_count,
              COUNT(*) FILTER (WHERE status = 'paid' AND review_reason IS NULL AND category_id IS NULL)::int AS details_needed,
              COUNT(*) FILTER (
                WHERE status = 'paid' AND review_reason IS NULL AND fee_is_estimate IS DISTINCT FROM false
              )::int AS estimated_fee_sales,
              COUNT(*) FILTER (WHERE status = 'refunded')::int AS refunded_count,
              COALESCE(SUM(amount) FILTER (WHERE status = 'refunded'), 0) AS refunded_amount,
              COALESCE(SUM(surcharge) FILTER (
                WHERE status IN ('paid', 'refunded') AND review_reason IS NULL
              ), 0) AS checkout_fees,
              $17::char(3) AS currency
         FROM matching`,
      [...paymentFilterParams(req, scope, {
        canFilterFees: hasPermission(req.access, 'data.view_all'),
      }), currency])).rows[0];
    const rollingReserve = hasPermission(req.access, 'data.view_all')
      ? await getRollingReserve(c, wid(req), currency, { from: req.query.from, to: req.query.to })
      : null;
    return { row, rollingReserve };
  });

  const grossContent = Number(out.row.gross_content);
  const platformFees = Number(out.row.platform_fees);
  const afterFees = Number(out.row.after_fees);
  const seesFees = hasPermission(req.access, 'data.view_all');
  res.json({
    ...(seesFees ? {
      grossContent,
      platformFees,
      netRevenue: round2(afterFees + revenueAdjustment(out.rollingReserve)),
      netProfit: grossContent - platformFees,
      feesEstimated: out.row.estimated_fee_sales > 0,
      declinedCount: out.row.declined_count,
      checkoutFeeRevenue: Number(out.row.checkout_fees),
    } : { afterFees }),
    approvedPayments: out.row.approved_payments,
    attempts: out.row.attempts,
    approvalRate: out.row.attempts ? Math.round((out.row.approved_payments / out.row.attempts) * 100) : 0,
    detailsNeeded: out.row.details_needed,
    refundedCount: out.row.refunded_count,
    refundedAmount: Number(out.row.refunded_amount),
    currency: out.row.currency,
  });
}));

// GET /provider-reserve — what MantaPay holds back under the settlement terms.
// Not filtered by the payment list's filters: the reserve is a workspace-wide
// position, not a per-query figure.
router.get('/provider-reserve', requirePermission('payments.view'), asyncHandler(async (req, res) => {
  if (!hasPermission(req.access, 'data.view_all')) return res.json({});
  const currency = await currencies.resolveReportingCurrency({ query }, wid(req), req.query.currency);
  res.json(await getProviderReserve({ query }, wid(req), currency));
}));

// GET /rolling-reserve — the agency's own reserve ledger for the date range.
router.get('/rolling-reserve', requirePermission('revenue.view'), asyncHandler(async (req, res) => {
  assertDateFilter(req.query);
  if (!hasPermission(req.access, 'data.view_all')) return res.json({});
  const currency = await currencies.resolveReportingCurrency({ query }, wid(req), req.query.currency);
  res.json(await getRollingReserve({ query }, wid(req), currency, { from: req.query.from, to: req.query.to }));
}));

// POST /rolling-reserve/release { currency, amount?, note? } — no amount
// releases the whole balance.
router.post('/rolling-reserve/release', requirePermission('revenue.manage'), requireWorkspaceManager, asyncHandler(async (req, res) => {
  const currency = await currencies.resolveReportingCurrency({ query }, wid(req), req.body?.currency);
  const amount = req.body?.amount == null ? null : Number(req.body.amount);
  if (amount != null && (!Number.isFinite(amount) || amount <= 0 || round2(amount) !== amount)) {
    return badRequest(res, 'amount must be a positive value with at most two decimal places', ['amount']);
  }
  if (!isOptStr(req.body?.note, 240)) {
    return badRequest(res, 'note must be 240 characters or fewer', ['note']);
  }
  const note = req.body?.note?.trim() || null;
  const result = await withTransaction((c) => releaseRollingReserve(c, wid(req), {
    currency, amount, note, userId: uid(req),
  }));
  if (!result) return res.status(409).json({ error: 'no_reserve_available' });
  await audit({
    workspaceId: wid(req), actorUserId: uid(req), action: 'revenue.reserve.release',
    entityType: 'rolling_reserve_release', entityId: result.releaseBatchId,
    metadata: { amount: result.amount, currency: result.currency, note },
  });
  res.json(result);
}));

// GET /filters — only values that appear in payments visible to this caller.
// Keeping these options on the payments scope prevents a dropdown from
// revealing a customer, creator, or category from another caller's data.
router.get('/filters', requirePermission('payments.view'), asyncHandler(async (req, res) => {
  const options = await withTransaction(async (c) => {
    const scope = await resolveDataScope(c, req);
    const result = await c.query(
      `WITH visible AS (
        SELECT p.status, p.account_id, a.name AS account,
               p.agent_id, u.full_name AS agent,
               p.customer_id, cu.name AS customer,
               p.category_id, ca.name AS category
          FROM payments p
          JOIN accounts a ON a.id = p.account_id
          LEFT JOIN agents ag ON ag.id = p.agent_id
          LEFT JOIN users u ON u.id = ag.user_id
          LEFT JOIN customers cu ON cu.id = p.customer_id
          LEFT JOIN categories ca ON ca.id = p.category_id
         WHERE p.workspace_id = $1
           AND ($2::uuid IS NULL OR p.agent_id = $2::uuid)
           AND ($3::uuid IS NULL OR p.account_id = $3::uuid)
           AND p.archived_at IS NULL
      )
      SELECT
        COALESCE((SELECT json_agg(status ORDER BY status) FROM (
          SELECT DISTINCT status FROM visible WHERE status <> 'superseded'
        ) statuses), '[]'::json) AS statuses,
        COALESCE((SELECT json_agg(row_to_json(items) ORDER BY items.name) FROM (
          SELECT DISTINCT account_id AS id, account AS name FROM visible
        ) items), '[]'::json) AS accounts,
        COALESCE((SELECT json_agg(row_to_json(items) ORDER BY items.name) FROM (
          SELECT DISTINCT agent_id AS id, agent AS name FROM visible
           WHERE agent_id IS NOT NULL
        ) items), '[]'::json) AS agents,
        COALESCE((SELECT json_agg(row_to_json(items) ORDER BY items.name) FROM (
          SELECT DISTINCT customer_id AS id, customer AS name FROM visible
           WHERE customer_id IS NOT NULL
        ) items), '[]'::json) AS customers,
        COALESCE((SELECT json_agg(row_to_json(items) ORDER BY items.name) FROM (
          SELECT DISTINCT category_id AS id, category AS name FROM visible
           WHERE category_id IS NOT NULL
        ) items), '[]'::json) AS categories`,
      [wid(req), ...scopeParams(scope)],
    );
    return result.rows[0];
  });
  res.json(options);
}));

// Every column the export can carry, in file order. Headers are what the agency
// reads in the file, not our column names. `feesOnly` columns reach only a caller who sees the whole
// workspace. Mirrored in frontend/src/api/endpoints/payments.ts.
//
// Gross is `feesOnly` for the same reason it is withheld from the list: beside
// net it is the platform fee by subtraction. Net is the figure a scoped caller
// is paid on, so it stays, and it is read off the ledger rather than
// recalculated here.
//
// Money columns are bare numbers with the currency in its own column, so the
// file sums in a spreadsheet and one currency can be filtered out of it.
const exportColumns = (labels, { showProviderName = false, timeZone, dateFormat }) => [
  { key: 'date', header: `Date (${timeZone})`, value: (r) => dateFormat.format(new Date(r.occurred_at)) },
  { key: 'reference', header: 'HigherPays Order', value: (r) => r.link_reference },
  { key: 'providerTransaction', header: showProviderName ? 'MantaPay Transaction ID' : 'Provider Transaction ID', value: (r) => r.provider_transaction_id },
  { key: 'status', header: 'Status', value: (r) => r.status },
  { key: 'gross', header: 'Gross Revenue', feesOnly: true, value: (r) => r.amount },
  { key: 'fee', header: 'Platform Fee', feesOnly: true, value: (r) => r.platform_fee },
  { key: 'net', header: 'Net Revenue',
    value: (r) => (r.distributable == null ? null : Number(r.distributable).toFixed(2)) },
  { key: 'currency', header: 'Currency', value: (r) => r.currency },
  { key: 'customer', header: 'Customer', value: (r) => r.customer },
  { key: 'telegram', header: 'Telegram', value: (r) => r.customer_telegram },
  { key: 'creator', header: labels.account, value: (r) => r.account },
  { key: 'agent', header: labels.agent, value: (r) => r.agent },
  { key: 'category', header: 'Category', value: (r) => r.category },
];

// `2026-11-11 00:30:00` in one time zone. Throws a RangeError for an unknown zone.
const exportDateFormat = (timeZone) => new Intl.DateTimeFormat('sv-SE', {
  timeZone, hour12: false,
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});

// GET /export?columns&limit&tz — the filtered list as CSV. Capped so a runaway
// range cannot hold a connection open building a file nobody can open.
//
// Dates are written in `tz`, the zone the caller's date filter picked whole
// days in. In UTC, a sale made after midnight in Israel read as the day
// before, so a filtered file seemed to hold sales from outside its range.
const EXPORT_MAX_ROWS = 20000;
router.get('/export', requirePermission('payments.export'), asyncHandler(async (req, res) => {
  assertDateFilter(req.query);
  const timeZone = typeof req.query.tz === 'string' && req.query.tz ? req.query.tz : 'UTC';
  let dateFormat;
  try { dateFormat = exportDateFormat(timeZone); }
  catch { return badRequest(res, 'tz must be an IANA time zone', ['tz']); }
  const seesFees = hasPermission(req.access, 'data.view_all');
  const workspace = (await query(
    'SELECT account_label, agent_label FROM workspaces WHERE id=$1',
    [wid(req)])).rows[0];
  const showProviderName = await isActingPlatformAdmin(req.user);
  const columnsForWorkspace = exportColumns({
    account: workspace.account_label,
    agent: workspace.agent_label,
  }, { showProviderName, timeZone, dateFormat });
  // No `columns` means every column the caller may see.
  const requested = typeof req.query.columns === 'string' && req.query.columns.trim()
    ? new Set(req.query.columns.split(',').map((k) => k.trim()))
    : null;
  const columns = columnsForWorkspace.filter((c) => (!c.feesOnly || seesFees) && (!requested || requested.has(c.key)));
  if (columns.length === 0) return badRequest(res, 'columns must name at least one column', ['columns']);

  const asked = Number(req.query.limit);
  const limit = Number.isFinite(asked) && asked > 0 ? Math.min(asked, EXPORT_MAX_ROWS) : EXPORT_MAX_ROWS;

  const rows = await withTransaction((c) => listPayments(c, req, {
    cursor: null, limit, canFilterFees: seesFees,
  }));
  await audit({ workspaceId: wid(req), actorUserId: uid(req), action: 'payment.export', metadata: { count: rows.length }, ip: req.ip || null });
  const csv = toCSV(columns.map((c) => c.header), rows.map((r) => columns.map((c) => c.value(r))));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="payments_${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send('\ufeff' + csv);
}));

async function loadScoped(c, req, id, { includeArchived = false } = {}) {
  const scope = await resolveDataScope(c, req);
  return (await c.query(
    `${SELECT} WHERE p.workspace_id = $1 AND p.id = $2
        ${includeArchived ? '' : 'AND p.archived_at IS NULL'}
        AND ($3::uuid IS NULL OR p.agent_id = $3::uuid)
        AND ($4::uuid IS NULL OR p.account_id = $4::uuid)`, [wid(req), id, ...scopeParams(scope)])).rows[0];
}

// GET /:id
router.get('/:id', requirePermission('payments.view'), asyncHandler(async (req, res) => {
  const row = await withTransaction((c) => loadScoped(c, req, req.params.id, { includeArchived: true }));
  if (!row) return res.status(404).json({ error: 'not_found' });
  res.json(publicPayment(row, { seesFees: hasPermission(req.access, 'data.view_all'), seesAgents: hasPermission(req.access, 'agents.view') }));
}));

router.post('/:id/archive', requirePermission('archive.manage'), requireArchiveManager, asyncHandler(async (req, res) => {
  const row = await withTransaction(async (c) => {
    const archived = (await c.query(
      `UPDATE payments SET archived_at = now()
         WHERE workspace_id = $1 AND id = $2 AND archived_at IS NULL
         RETURNING id, customer_id, archived_at`,
      [wid(req), req.params.id])).rows[0];
    if (archived?.customer_id) {
      await c.query(
        `UPDATE customers SET
            last_purchase_at = (SELECT MAX(occurred_at)
                                  FROM payments
                                 WHERE customer_id = $1 AND status = 'paid'
                                   AND archived_at IS NULL)
          WHERE id = $1`,
        [archived.customer_id]);
    }
    return archived;
  });
  if (!row) return res.status(404).json({ error: 'not_found_or_archived' });
  await audit({
    workspaceId: wid(req), actorUserId: uid(req), action: 'payment.archive',
    entityType: 'payment', entityId: row.id,
  });
  res.json({ id: row.id, archivedAt: row.archived_at });
}));

router.post('/:id/reactivate', requirePermission('archive.manage'), requireArchiveManager, asyncHandler(async (req, res) => {
  const row = await withTransaction(async (c) => {
    const restored = (await c.query(
      `UPDATE payments SET archived_at = NULL
         WHERE workspace_id = $1 AND id = $2 AND archived_at IS NOT NULL
         RETURNING id, customer_id`,
      [wid(req), req.params.id])).rows[0];
    if (restored?.customer_id) {
      await c.query(
        `UPDATE customers SET
            last_purchase_at = (SELECT MAX(occurred_at)
                                  FROM payments
                                 WHERE customer_id = $1 AND status = 'paid'
                                   AND archived_at IS NULL)
          WHERE id = $1`,
        [restored.customer_id]);
    }
    return restored;
  });
  if (!row) return res.status(404).json({ error: 'not_found_or_active' });
  await audit({
    workspaceId: wid(req), actorUserId: uid(req), action: 'payment.reactivate',
    entityType: 'payment', entityId: row.id,
  });
  res.json({ id: row.id, restored: true });
}));

// GET /:id/flow — the immutable sale waterfall for HigherPays operators.
// This is intentionally separate from the payment list: workspace members see
// the payment they need to operate, while only the platform can inspect every
// fee and allocation that produced the result.
router.get('/:id/flow', requirePermission('payments.view'), requirePlatformAdmin, asyncHandler(async (req, res) => {
  const row = (await query(
    `SELECT p.id, p.status, p.amount, p.currency, pl.reference_id AS link_reference,
            t.id AS tx_id, t.provider_transaction_id, t.gross AS transaction_gross, t.surcharge, t.fee_is_estimate,
            pf.fee_model, pf.mdr_pct, pf.psp_rate_pct, pf.settlement_pct, pf.margin_rate_pct
       FROM payments p
       LEFT JOIN payment_links pl ON pl.id = p.payment_link_id
       LEFT JOIN transactions t ON t.payment_id = p.id AND t.type = 'payment'
       LEFT JOIN LATERAL effective_platform_fee(p.workspace_id, COALESCE(t.occurred_at, p.occurred_at)) pf ON true
      WHERE p.workspace_id = $1 AND p.id = $2`,
    [wid(req), req.params.id])).rows[0];
  if (!row) return res.status(404).json({ error: 'not_found' });

  // Fetch all sale entries (1 for normal, N for multi-creator marketplace).
  const saleEntries = row.tx_id ? (await query(
    `SELECT re.*, a.name AS account, a.revenue_split_pct, a.pay_model,
            u.full_name AS agent, ag.commission_pct
       FROM revenue_entries re
       LEFT JOIN accounts a ON a.id = re.account_id
       LEFT JOIN agents ag ON ag.id = re.agent_id
       LEFT JOIN users u ON u.id = ag.user_id
      WHERE re.transaction_id = $1 AND re.entry_type = 'sale'
      ORDER BY re.id`,
    [row.tx_id])).rows : [];

  const first = saleEntries[0] || {};
  const saleAmount = Number(first.gross ?? row.transaction_gross ?? row.amount);
  const checkoutFee = Number(row.surcharge || 0);
  const customerTotal = saleAmount + checkoutFee;
  const mdrAmount = Number(first.fee_mdr || 0);
  const fixedAmount = Number(first.fee_fixed || 0);
  const settlementBase = row.fee_model === 'cascade'
    ? customerTotal - mdrAmount - fixedAmount
    : customerTotal;
  const mdrRate = row.mdr_pct == null ? Number(row.psp_rate_pct || 0) : Number(row.mdr_pct);
  const settlementRate = row.mdr_pct == null ? 0 : Number(row.settlement_pct || 0);
  const marginRate = Number(row.margin_rate_pct || 0);

  // Aggregate across all sale entries.
  const totals = {
    gross: 0, platformFee: 0, platformMargin: 0, pspFee: 0, distributable: 0,
    accountAmount: 0, agentAmount: 0, agencyAmount: 0,
    feeMdr: 0, feeFixed: 0, feeSettlement: 0,
  };
  for (const e of saleEntries) {
    totals.gross += Number(e.gross || 0);
    totals.platformFee += Number(e.platform_fee || 0);
    totals.platformMargin += Number(e.platform_margin || 0);
    totals.pspFee += Number(e.psp_fee || 0);
    totals.distributable += Number(e.distributable || 0);
    totals.accountAmount += Number(e.account_amount || 0);
    totals.agentAmount += Number(e.agent_amount || 0);
    totals.agencyAmount += Number(e.agency_amount || 0);
    totals.feeMdr += Number(e.fee_mdr || 0);
    totals.feeFixed += Number(e.fee_fixed || 0);
    totals.feeSettlement += Number(e.fee_settlement || 0);
  }

  const providerItemised = totals.feeMdr + totals.feeFixed + totals.feeSettlement;
  const flowRes = {
    paymentId: row.id,
    status: row.status,
    currency: row.currency,
    linkReference: row.link_reference,
    providerTransactionId: row.provider_transaction_id,
    customerTotal,
    saleAmount: totals.gross || saleAmount,
    checkoutFee,
    settled: saleEntries.length > 0,
    fees: {
      mdr: totals.feeMdr,
      fixed: totals.feeFixed,
      settlement: totals.feeSettlement,
      provider: totals.pspFee || providerItemised,
      providerSource: row.fee_is_estimate === false ? 'actual' : 'estimated',
      platform: totals.platformFee,
      higherPaysMargin: totals.platformMargin,
    },
    distributable: totals.distributable,
    distribution: saleEntries.length <= 1 ? {
      account: {
        name: first.account,
        amount: Number(first.account_amount || 0),
        percentage: first.pay_model === 'salary' ? 0 : Number(first.revenue_split_pct || 0),
        base: Number(first.distributable || 0),
      },
      agent: {
        name: first.agent,
        amount: Number(first.agent_amount || 0),
        percentage: Number(first.commission_pct || 0),
        base: Number(first.distributable || 0),
      },
      agency: {
        amount: Number(first.agency_amount || 0),
        percentage: Math.max(0, 100
          - (first.pay_model === 'salary' ? 0 : Number(first.revenue_split_pct || 0))
          - Number(first.commission_pct || 0)),
        base: Number(first.distributable || 0),
      },
    } : undefined,
    rates: {
      mdr: { percentage: mdrRate, base: customerTotal },
      settlement: row.settlement_pct == null || row.mdr_pct == null
        ? null
        : { percentage: settlementRate, base: settlementBase },
      higherPaysMargin: { percentage: marginRate, base: totals.gross || saleAmount },
    },
  };

  // Multi-creator allocations.
  if (saleEntries.length > 1) {
    flowRes.allocations = saleEntries.map((e) => ({
      accountId: e.account_id,
      account: e.account,
      gross: Number(e.gross),
      distributable: Number(e.distributable),
      accountAmount: Number(e.account_amount),
      agencyAmount: Number(e.agency_amount),
      splitPct: e.pay_model === 'salary' ? 0 : Number(e.revenue_split_pct || 0),
    }));
  }

  res.json(flowRes);
}));

// PATCH /:id/details  { categoryId, customerId? | customer?: { name, telegramName?, email? } }
// The agent completes a paid payment: who paid, and what for. A new customer
// is created inline so the name is typed once and reused on later payments.
router.patch('/:id/details', requirePermission('payments.complete'), asyncHandler(async (req, res) => {
  const { categoryId, customerId, customer } = req.body || {};
  if (!isStr(categoryId)) return badRequest(res, 'categoryId is required', ['categoryId']);
  if (customer != null && (
    !isStr(customer.name, 200)
    || !isOptStr(customer.telegramName, 100)
    || !isOptStr(customer.email, 200)
  )) {
    return badRequest(res, 'customer.name is required', ['customer']);
  }

  const out = await withTransaction(async (c) => {
    const payment = await loadScoped(c, req, req.params.id);
    if (!payment) return { err: 'not_found', code: 404 };
    if (payment.status !== 'paid') return { err: 'payment_not_paid', code: 409 };
    if (payment.review_reason) return { err: 'payment_requires_review', code: 409 };

    const category = (await c.query(
      'SELECT id FROM categories WHERE id = $1 AND workspace_id = $2 AND active', [categoryId, wid(req)])).rows[0];
    if (!category) return { err: 'category_not_found', code: 404 };

    let resolvedCustomerId = customerId || null;
    if (resolvedCustomerId) {
      const scope = await resolveDataScope(c, req);
      const found = (await c.query(
        `SELECT id FROM customers c
          WHERE c.id=$1 AND c.workspace_id=$2 AND c.deleted_at IS NULL AND c.archived_at IS NULL
            AND (
              $3::text='workspace'
              OR ($3::text='agent' AND EXISTS (
                SELECT 1 FROM payments scoped
                 WHERE scoped.customer_id=c.id AND scoped.workspace_id=c.workspace_id
                   AND scoped.archived_at IS NULL
                   AND (scoped.agent_id=$4::uuid OR scoped.account_id IN (
                     SELECT account_id FROM account_agents WHERE agent_id=$4::uuid
                   ))
              ))
              OR ($3::text='account' AND EXISTS (
                SELECT 1 FROM payments scoped
                 WHERE scoped.customer_id=c.id AND scoped.workspace_id=c.workspace_id
                   AND scoped.archived_at IS NULL
                   AND scoped.account_id=$5::uuid
              ))
            )`,
        [resolvedCustomerId, wid(req), scope.kind, scope.agentId, scope.accountId])).rows[0];
      if (!found) return { err: 'customer_not_found', code: 404 };
    } else if (customer) {
      resolvedCustomerId = (await c.query(
        'INSERT INTO customers (workspace_id, name, telegram_name, email) VALUES ($1,$2,$3,$4) RETURNING id',
        [wid(req), customer.name.trim(), customer.telegramName || null, customer.email || null])).rows[0].id;
    } else {
      resolvedCustomerId = payment.customer_id;
    }

    await c.query(
      'UPDATE payments SET category_id = $2, customer_id = $3 WHERE id = $1', [payment.id, category.id, resolvedCustomerId]);
    if (resolvedCustomerId) {
      await c.query(
        `UPDATE customers SET last_purchase_at = GREATEST(coalesce(last_purchase_at, $2), $2)
          WHERE id = $1`, [resolvedCustomerId, payment.occurred_at]);
    }
    // A single-use link is finished once its one payment is complete.
    if (payment.payment_link_id) {
      await c.query(
        "UPDATE payment_links SET status = 'done', customer_id = COALESCE(customer_id, $2) WHERE id = $1 AND type = 'single_use' AND status = 'pending'",
        [payment.payment_link_id, resolvedCustomerId]);
      await recordLinkEvent(c, {
        workspaceId: wid(req),
        linkId: payment.payment_link_id,
        paymentId: payment.id,
        eventType: 'details_completed',
        source: 'higherpays',
        idempotencyKey: payment.id,
      });
    }
    return { row: await loadScoped(c, req, payment.id) };
  });
  if (out.err) return res.status(out.code).json({ error: out.err });
  await audit({ workspaceId: wid(req), actorUserId: uid(req), action: 'payment.complete', entityType: 'payment', entityId: out.row.id, metadata: { categoryId } });
  res.json(publicPayment(out.row, { seesFees: hasPermission(req.access, 'data.view_all'), seesAgents: hasPermission(req.access, 'agents.view') }));
}));

// GET /:id/impact — how much money reassigning this payment's order would
// move, and how much of it a payout has already settled. Read before the
// confirmation, so the dialog can say it in numbers rather than in general.
// Only settled payments are counted: a declined or superseded attempt moves
// with the order, but it is not money and must not appear in a money figure.
router.get('/:id/impact', requirePermission('revenue.manage'), asyncHandler(async (req, res) => {
  const row = (await query(`
    SELECT count(*)::int AS payments,
           count(*) FILTER (WHERE re.account_payout_id IS NOT NULL OR re.agent_payout_id IS NOT NULL)::int AS paid_out,
           COALESCE(SUM(p.amount), 0) AS amount,
           (SELECT currency FROM payments WHERE workspace_id = $1 AND id = $2) AS currency
      FROM payments p
      LEFT JOIN transactions t ON t.payment_id = p.id AND t.type = 'payment'
      LEFT JOIN revenue_entries re ON re.transaction_id = t.id AND re.entry_type = 'sale'
     WHERE p.workspace_id = $1 AND p.archived_at IS NULL
       AND p.status IN ('paid', 'refunded')
       AND (p.id = $2 OR p.payment_link_id = (
             SELECT pl.id FROM payments src
               JOIN payment_links pl ON pl.id = src.payment_link_id
              WHERE src.id = $2 AND src.workspace_id = $1 AND pl.type = 'single_use'))`,
    [wid(req), req.params.id])).rows[0];
  // One order is one currency, so this sum is never mixed.
  res.json({ payments: row.payments, paidOut: row.paid_out, amount: Number(row.amount), currency: row.currency });
}));

// PATCH /:id/attribution  { accountId?, agentId? }
// Moves a payment, and the rest of its single-use order, to another creator or
// agent. Each sale is re-posted against the new attribution, so a payout that
// already paid the old creator for it is left overpaid — /impact says so
// before confirming.
router.patch('/:id/attribution', requirePermission('revenue.manage'), asyncHandler(async (req, res) => {
  const { accountId, agentId } = req.body || {};
  if (accountId === undefined && agentId === undefined) {
    return badRequest(res, 'accountId or agentId is required', ['accountId', 'agentId']);
  }

  const out = await withTransaction(async (c) => {
    const payment = (await c.query(
      'SELECT * FROM payments WHERE workspace_id = $1 AND id = $2 AND archived_at IS NULL', [wid(req), req.params.id])).rows[0];
    if (!payment) return { notFound: true };
    if (payment.review_reason) return { err: 'payment_requires_review', fields: [] };
    // A reversed sale cannot be moved: only its sale entry would be re-posted,
    // leaving the refund that mirrors it against the old creator.
    if (payment.status === 'refunded') return { err: 'payment_reversed', fields: [] };

    const next = await resolveAttribution(c, wid(req), {
      accountId: accountId === undefined ? payment.account_id : accountId,
      agentId: agentId === undefined ? payment.agent_id : (agentId || null),
    });
    if (next.err) return next;

    // A single-use link is one order, so the link and every attempt on it
    // follow the payment. Moving the winner alone is what left
    // HP-NXEW-YCSX-EVMS showing one Completed payment under one creator and
    // two beaten attempts under another. A reusable link stays where it is:
    // its other payments are other orders and have not moved.
    let orderPaymentIds = [payment.id];
    if (payment.payment_link_id) {
      const link = (await c.query(
        "UPDATE payment_links SET account_id = $2, created_by_agent_id = $3 WHERE id = $1 AND type = 'single_use' RETURNING id",
        [payment.payment_link_id, next.accountId, next.agentId])).rows[0];
      if (link) {
        orderPaymentIds = (await c.query(
          `SELECT id FROM payments
            WHERE payment_link_id = $1 AND workspace_id = $2
              AND archived_at IS NULL AND review_reason IS NULL`,
          [link.id, wid(req)])).rows.map((r) => r.id);
      }
    }
    await c.query(
      'UPDATE payments SET account_id = $2, agent_id = $3 WHERE workspace_id = $4 AND id = ANY($1::uuid[])',
      [orderPaymentIds, next.accountId, next.agentId, wid(req)]);
    const reposted = await repostSales(c, orderPaymentIds);
    return {
      row: await loadScoped(c, req, payment.id),
      reposted,
      moved: orderPaymentIds.length,
      from: { accountId: payment.account_id, agentId: payment.agent_id },
    };
  });

  if (out.notFound) return res.status(404).json({ error: 'not_found' });
  if (out.err) return badRequest(res, out.err, out.fields);
  await audit({
    workspaceId: wid(req), actorUserId: uid(req), action: 'payment.reassign',
    entityType: 'payment', entityId: req.params.id,
    metadata: {
      from: out.from,
      to: { accountId: out.row.account_id, agentId: out.row.agent_id },
      moved: out.moved,
      reposted: out.reposted,
    },
  });
  res.json({
    ...publicPayment(out.row, { seesFees: hasPermission(req.access, 'data.view_all'), seesAgents: hasPermission(req.access, 'agents.view') }),
    moved: out.moved,
    reposted: out.reposted,
  });
}));

// A refund or chargeback reverses the sale in the ledger and records a second
// transaction under the same payment. Idempotent: the ledger refuses a second
// reversal.
async function reverse(req, res, kind) {
  const result = await withTransaction(async (c) => {
    const reversal = await paymentsService.recordPaymentReversal(c, wid(req), {
      paymentId: req.params.id,
      kind,
    });
    if (reversal.notFound || reversal.noSale || reversal.already) return reversal;
    const link = (await c.query(
      'SELECT reference_id FROM payment_links WHERE id=(SELECT payment_link_id FROM payments WHERE id=$1)',
      [req.params.id],
    )).rows[0];
    if (link?.reference_id) {
      await enqueueLifecycleEventForReference(
        c,
        link.reference_id,
        kind === 'refund' ? 'payment.refunded' : 'payment.chargeback',
        `${kind}:${req.params.id}`,
      );
    }
    return reversal;
  });

  if (result.notFound) return res.status(404).json({ error: 'not_found' });
  if (result.noSale) return res.status(400).json({ error: 'no_sale_to_reverse' });
  if (result.already) return res.status(409).json({ error: 'already_reversed', as: result.already });

  await audit({ workspaceId: wid(req), actorUserId: uid(req), action: `payment.${kind}`, entityType: 'payment', entityId: req.params.id });
  const link = (await query(
    'SELECT reference_id FROM payment_links WHERE id=(SELECT payment_link_id FROM payments WHERE id=$1)',
    [req.params.id],
  )).rows[0];
  if (link?.reference_id) void queueLifecycleEventForReference(
    link.reference_id,
    kind === 'refund' ? 'payment.refunded' : 'payment.chargeback',
    `${kind}:${req.params.id}`,
  );
  void drainMarketplaceOutbox();
  const e = result.entry;
  res.json({
    ok: true, reversed: result.amount, currency: result.currency,
    fee: Number(e.chargeback_fee || 0),
    accountAdjustment: Number(e.account_amount || 0),
    agentAdjustment: Number(e.agent_amount || 0),
    agencyAdjustment: Number(e.agency_amount || 0),
  });
}

// POST /:id/refund — records a refund issued in MantaPay's dashboard. The
// provider has no refund API today (MANTAPAY_REFUND_ENABLED=false).
router.post('/:id/refund', requirePermission('revenue.manage'), asyncHandler(async (req, res) => {
  if (config.mantapayRefundEnabled) return res.status(501).json({ error: 'provider_refund_not_implemented' });
  return reverse(req, res, 'refund');
}));

// POST /:id/chargeback
router.post('/:id/chargeback', requirePermission('revenue.manage'), asyncHandler((req, res) => reverse(req, res, 'chargeback')));

// POST /:id/count-duplicate — keeps a duplicate single-use charge as its own
// sale instead of refunding it.
router.post('/:id/count-duplicate', requirePermission('revenue.manage'), asyncHandler(async (req, res) => {
  const row = await withTransaction(async (c) => {
    const counted = await paymentsService.countDuplicateCharge(c, wid(req), req.params.id);
    return counted ? loadScoped(c, req, req.params.id) : null;
  });
  if (!row) return res.status(409).json({ error: 'not_a_held_duplicate' });
  await audit({ workspaceId: wid(req), actorUserId: uid(req), action: 'payment.count_duplicate', entityType: 'payment', entityId: req.params.id });
  res.json(publicPayment(row, { seesFees: hasPermission(req.access, 'data.view_all'), seesAgents: hasPermission(req.access, 'agents.view') }));
}));

module.exports = router;
