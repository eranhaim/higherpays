'use strict';
const express = require('express');
const { query, withTransaction } = require('../db');
const { requirePermission, requireArchiveManager } = require('../middleware');
const { asyncHandler } = require('../lib/http');
const { audit } = require('../util/audit');
const { badRequest, assertDateFilter } = require('../util/validate');
const { parseLimit, decodeCursor, page } = require('../lib/cursor');
const { resolveDataScope, scopeParams } = require('../auth/dataScope');
const { resolveCallerAgentId } = require('../auth/callerAgent');
const { hasPermission } = require('../auth/permissions');
const { status: vocab } = require('../schema/entities');
const config = require('../config');
const linksService = require('../services/links.service');
const currencies = require('../services/currencies.service');
const { recordLinkEvent } = require('../services/linkEvents');
const { resolveAttribution, repostSales } = require('../services/attribution');
const { generateOrderReference } = require('../lib/orderReference');
const { payUrl } = require('../lib/payUrl');

const router = express.Router({ mergeParams: true });
const { wid, uid } = require('../lib/scope');

const MIN_FIXED_AMOUNT = 3;             // provider minimum: 3 USD/EUR
// MantaPay has no documented per-link expiry on the APM start request, and
// their support said there is no fixed maximum. A year is the guard against
// a mistyped duration; a link with no deadline sends noExpiry instead.
const MAX_LINK_EXPIRY_MINUTES = 366 * 24 * 60;

function isValidMoneyAmount(value) {
  return typeof value === 'number'
    && Number.isFinite(value)
    && value > 0
    && Math.abs(value * 100 - Math.round(value * 100)) < 0.000001;
}

// A single-use link that went unpaid past its deadline reads as expired even
// though the column still says active; the reconciler writes it later.
const EFFECTIVE_STATUS = `CASE WHEN pl.status = 'active' AND pl.expires_at IS NOT NULL AND pl.expires_at < now()
                               THEN 'expired' ELSE pl.status END`;

// The order's outcome at MantaPay, not its last attempt. An approved order is
// often retried afterwards -- HP-NXEW-YCSX-EVMS was approved at 21:13 and
// declined twice by 21:23 -- and picking the latest attempt made a paid link
// report "Declined", which is the contradiction the agency keeps reporting.
// An approval wins; otherwise the most recent attempt stands.
const PROVIDER_OUTCOME = `
  LEFT JOIN LATERAL (
    SELECT t.status AS provider_status,
           t.provider_transaction_id,
           t.occurred_at AS provider_occurred_at,
           COALESCE(
             t.raw_payload->>'reply_code',
             t.raw_payload->>'replyCode',
             t.raw_payload->>'Reply',
             t.raw_payload->>'payment_request_status_id'
           ) AS provider_reply_code,
           COALESCE(
             t.raw_payload->>'reply_desc',
             t.raw_payload->>'replyDesc',
             t.raw_payload->>'ReplyDesc',
             t.raw_payload->>'reply_description'
           ) AS provider_reply_description
      FROM payments p
      JOIN transactions t ON t.payment_id = p.id AND t.type = 'payment' AND p.archived_at IS NULL
     WHERE p.payment_link_id = pl.id
     ORDER BY (t.status = 'approved') DESC, t.occurred_at DESC, t.id DESC
     LIMIT 1
  ) latest ON true`;

const publicLink = (l) => ({
  id: l.id, type: l.type, pricingMode: l.pricing_mode,
  amount: l.amount == null ? null : Number(l.amount), currency: l.currency,
  status: l.status, referenceId: l.reference_id, description: l.description,
  checkoutUrl: l.checkout_url, expiresAt: l.expires_at, paidAt: l.paid_at,
  archivedAt: l.archived_at, createdAt: l.created_at,
  accountId: l.account_id, account: l.account,
  agentId: l.created_by_agent_id, agent: l.agent,
  approvedCount: l.approved_count != null ? l.approved_count : undefined,
  providerOutcome: l.provider_status ? {
    status: l.provider_status,
    replyCode: l.provider_reply_code,
    replyDescription: l.provider_reply_description,
    transactionId: l.provider_transaction_id,
    occurredAt: l.provider_occurred_at,
  } : null,
});

function numberFilter(value) {
  return value === undefined || value === '' || Number.isNaN(Number(value)) ? null : Number(value);
}

function linkFilterParams(req, scope, includeArchived = null) {
  const q = typeof req.query.q === 'string' && req.query.q.trim()
    ? `%${req.query.q.trim().toLowerCase()}%`
    : null;
  return [
    wid(req), ...scopeParams(scope),
    req.query.status || null, req.query.type || null,
    numberFilter(req.query.min), numberFilter(req.query.max),
    req.query.from || null, req.query.to || null,
    req.query.accountId || null, q, req.query.providerStatus || null,
    includeArchived === false ? false : req.query.showArchived === 'true',
  ];
}

// Everything that selects a link other than the date range. Split out because
// /summary dates its money by the payment rather than by the link, so it needs
// these predicates without the range.
const LINK_FILTERS_UNDATED = `
  ($2::uuid IS NULL OR pl.created_by_agent_id = $2::uuid)
  AND ($3::uuid IS NULL OR pl.account_id = $3::uuid)
  AND ($4::text IS NULL OR pl.effective_status = $4::text)
  AND ($5::text IS NULL OR pl.type = $5::text)
  AND ($6::numeric IS NULL OR pl.amount >= $6::numeric)
  AND ($7::numeric IS NULL OR pl.amount <= $7::numeric)
  AND ($10::uuid IS NULL OR pl.account_id = $10::uuid)
  AND ($11::text IS NULL OR lower(pl.reference_id) LIKE $11::text
       OR lower(COALESCE(pl.provider_transaction_id, '')) LIKE $11::text
       OR lower(COALESCE(u.full_name, '')) LIKE $11::text)
  AND ($12::text IS NULL OR pl.provider_status = $12::text)
  AND ($13::boolean OR pl.archived_at IS NULL)`;

// A link belongs to the window when it was created in it.
const LINK_CREATED_IN_RANGE = `
  ($8::timestamptz IS NULL OR pl.created_at >= $8::timestamptz)
  AND ($9::timestamptz IS NULL OR pl.created_at <= $9::timestamptz)`;

const LINK_FILTERS = `${LINK_FILTERS_UNDATED} AND ${LINK_CREATED_IN_RANGE}`;

// A payment belongs to the window when it was taken in it. Same column and
// same bounds as GET /analytics, so the two screens total the same rows.
const PAYMENT_OCCURRED_IN_RANGE = `
  ($8::timestamptz IS NULL OR t.occurred_at >= $8::timestamptz)
  AND ($9::timestamptz IS NULL OR t.occurred_at <= $9::timestamptz)`;

// What a caller may sort by. Not free text: the key picks the expression and
// the cast the cursor comparison. A link's amount is optional, so it sorts as
// zero rather than as NULL, which keyset pagination would drop.
// Mirrored in frontend/src/api/endpoints/links.ts.
const LINK_SORTS = {
  created: { expr: 'pl.created_at', cast: 'timestamptz', keyOf: (r) => r.created_at },
  amount: { expr: 'coalesce(pl.amount, 0)', cast: 'numeric', keyOf: (r) => r.amount ?? 0 },
  status: { expr: 'pl.effective_status', cast: 'text', keyOf: (r) => r.effective_status },
};

function sortFor(req) {
  const key = typeof req.query.sort === 'string' && LINK_SORTS[req.query.sort] ? req.query.sort : 'created';
  const dir = req.query.dir === 'asc' ? 'ASC' : 'DESC';
  return { ...LINK_SORTS[key], dir, after: dir === 'ASC' ? '>' : '<' };
}

// GET /?limit&cursor&sort&dir&status&type&min&max&from&to&q&accountId&providerStatus&showArchived
// Newest first by default. An agent sees the links they created; an owner the
// links against their account; everyone else the workspace. Filtering happens
// here, not in the browser: the list is cursor-paginated.
router.get('/', requirePermission('links.view'), asyncHandler(async (req, res) => {
  const limit = parseLimit(req.query.limit);
  const sort = sortFor(req);
  const cursor = decodeCursor(req.query.cursor);
  const min = numberFilter(req.query.min), max = numberFilter(req.query.max);
  if (min != null && max != null && max < min) return badRequest(res, 'max must be >= min', ['min', 'max']);
  assertDateFilter(req.query);

  const rows = await withTransaction(async (c) => {
    const scope = await resolveDataScope(c, req);
    return (await c.query(
      `WITH effective AS (
         SELECT pl.*, ${EFFECTIVE_STATUS} AS effective_status,
                latest.provider_status, latest.provider_reply_code, latest.provider_reply_description,
                latest.provider_transaction_id, latest.provider_occurred_at
           FROM payment_links pl
           ${PROVIDER_OUTCOME}
          WHERE pl.workspace_id = $1
       )
       SELECT pl.*, pl.effective_status AS status,
              a.name AS account, u.full_name AS agent,
              (SELECT COUNT(*)::int FROM payments p
                 JOIN transactions t ON t.payment_id = p.id AND t.type = 'payment' AND t.status = 'approved'
                WHERE p.payment_link_id = pl.id AND p.archived_at IS NULL) AS approved_count
         FROM effective pl
         JOIN accounts a ON a.id = pl.account_id
         LEFT JOIN agents ag ON ag.id = pl.created_by_agent_id
         LEFT JOIN users u ON u.id = ag.user_id
        WHERE ${LINK_FILTERS}
          AND ($14::text IS NULL OR (${sort.expr}, pl.id) ${sort.after} ($14::${sort.cast}, $15::uuid))
        ORDER BY ${sort.expr} ${sort.dir}, pl.id ${sort.dir} LIMIT $16`,
      [...linkFilterParams(req, scope),
        cursor ? cursor.value : null, cursor ? cursor.id : null, limit + 1])).rows;
  });
  const result = page(rows, limit, sort.keyOf, (r) => r.id);
  res.json({ items: result.items.map(publicLink), nextCursor: result.nextCursor });
}));

// GET /summary — every matching link and successful payment, before pagination.
//
// Two date axes, deliberately. How many links there are, and how many of them
// converted, is a property of the links created in the window, so those count
// on pl.created_at. Money is a property of the payments taken in the window,
// so it counts on transactions.occurred_at over the ledger rows GET /analytics
// reads. Dating revenue by the link's creation instead made this screen
// under-report whenever a link was paid on a later day, which is what put it
// at odds with Analytics.
router.get('/summary', requirePermission('links.view'), asyncHandler(async (req, res) => {
  const min = numberFilter(req.query.min), max = numberFilter(req.query.max);
  if (min != null && max != null && max < min) return badRequest(res, 'max must be >= min', ['min', 'max']);
  assertDateFilter(req.query);

  const row = await withTransaction(async (c) => {
    const scope = await resolveDataScope(c, req);
    // Counts, price bands and revenue are about one currency; summing across
    // currencies would be meaningless.
    const currency = await currencies.resolveReportingCurrency(c, wid(req), req.query.currency);
    return (await c.query(
      `WITH effective AS (
         SELECT pl.*, ${EFFECTIVE_STATUS} AS effective_status,
                latest.provider_status, latest.provider_transaction_id
           FROM payment_links pl
           ${PROVIDER_OUTCOME}
          WHERE pl.workspace_id = $1
       ),
       matching_links AS (
         SELECT pl.id, pl.amount, pl.created_at
           FROM effective pl
           JOIN accounts a ON a.id = pl.account_id
           LEFT JOIN agents ag ON ag.id = pl.created_by_agent_id
           LEFT JOIN users u ON u.id = ag.user_id
          WHERE ${LINK_FILTERS_UNDATED} AND pl.currency = $14::char(3)
       ),
       links_in_range AS (
         SELECT pl.id, pl.amount,
                EXISTS (
                  SELECT 1 FROM payments p
                   JOIN transactions t ON t.payment_id = p.id
                        AND t.type = 'payment' AND t.status = 'approved'
                  WHERE p.payment_link_id = pl.id AND p.archived_at IS NULL
                ) AS is_paid
           FROM matching_links pl
          WHERE ${LINK_CREATED_IN_RANGE}
       ),
       link_counts AS (
         SELECT COUNT(*)::int AS total_links,
                COUNT(*) FILTER (WHERE is_paid)::int AS paid_links,
                COUNT(*) FILTER (WHERE amount >= 0 AND amount < 50)::int AS band_0_50,
                COUNT(*) FILTER (WHERE amount >= 50 AND amount < 100)::int AS band_50_100,
                COUNT(*) FILTER (WHERE amount >= 100 AND amount < 200)::int AS band_100_200,
                COUNT(*) FILTER (WHERE amount >= 200 AND amount < 500)::int AS band_200_500,
                COUNT(*) FILTER (WHERE amount >= 500)::int AS band_500_plus
           FROM links_in_range
       ),
       revenue AS (
         SELECT COUNT(*) FILTER (WHERE re.entry_type = 'sale')::int AS successful_payments,
                COALESCE(SUM(re.gross) FILTER (WHERE re.entry_type = 'sale'), 0) AS gross_sales,
                COALESCE(SUM(re.distributable), 0) AS net_after_fees
           FROM revenue_entries re
           JOIN transactions t ON t.id = re.transaction_id
           JOIN payments p ON p.id = t.payment_id
           JOIN matching_links ml ON ml.id = p.payment_link_id
          WHERE re.workspace_id = $1 AND p.archived_at IS NULL
            AND ${PAYMENT_OCCURRED_IN_RANGE}
       )
       SELECT link_counts.*, revenue.*, $14::char(3) AS currency
         FROM link_counts, revenue`,
      [...linkFilterParams(req, scope, false), currency])).rows[0];
  });
  res.json({
    totalLinks: row.total_links,
    paidLinks: row.paid_links,
    successfulPayments: row.successful_payments,
    // An agent or creator gets the net figure only. Reporting gross beside it
    // hands them the platform fee by subtraction.
    ...(hasPermission(req.access, 'data.view_all') ? { grossSales: Number(row.gross_sales) } : {}),
    netAfterFees: Number(row.net_after_fees),
    priceBands: [
      { min: 0, max: 50, count: row.band_0_50 },
      { min: 50, max: 100, count: row.band_50_100 },
      { min: 100, max: 200, count: row.band_100_200 },
      { min: 200, max: 500, count: row.band_200_500 },
      { min: 500, max: null, count: row.band_500_plus },
    ],
    currency: row.currency,
  });
}));

// GET /:id
router.get('/:id', requirePermission('links.view'), asyncHandler(async (req, res) => {
  const out = await withTransaction(async (c) => {
    const scope = await resolveDataScope(c, req);
    const row = (await c.query(
      `SELECT pl.*, ${EFFECTIVE_STATUS} AS status, a.name AS account, u.full_name AS agent,
              latest.provider_status, latest.provider_reply_code, latest.provider_reply_description,
              latest.provider_transaction_id, latest.provider_occurred_at
         FROM payment_links pl
         JOIN accounts a ON a.id = pl.account_id
         LEFT JOIN agents ag ON ag.id = pl.created_by_agent_id
         LEFT JOIN users u ON u.id = ag.user_id
         ${PROVIDER_OUTCOME}
        WHERE pl.workspace_id = $1 AND pl.id = $2
          AND ($3::uuid IS NULL OR pl.created_by_agent_id = $3::uuid)
          AND ($4::uuid IS NULL OR pl.account_id = $4::uuid)`,
      [wid(req), req.params.id, ...scopeParams(scope)])).rows[0];
    if (!row) return null;
    const events = (await c.query(
      `SELECT event_type, source, occurred_at
         FROM payment_link_events
        WHERE payment_link_id = $1
        ORDER BY occurred_at, id`,
      [row.id])).rows;
    const opens = events.filter((event) => event.event_type === 'opened');
    return {
      row,
      events,
      firstOpenedAt: opens[0]?.occurred_at || null,
      lastOpenedAt: opens[opens.length - 1]?.occurred_at || null,
      openCount: opens.length,
    };
  });
  if (!out) return res.status(404).json({ error: 'not_found' });
  res.json({
    ...publicLink(out.row),
    events: out.events.map((event) => ({
      type: event.event_type,
      source: event.source,
      occurredAt: event.occurred_at,
    })),
    firstOpenedAt: out.firstOpenedAt,
    lastOpenedAt: out.lastOpenedAt,
    openCount: out.openCount,
  });
}));

// POST /  { accountId, type, amount, currency, description?, noExpiry?, expiresInMinutes? }
// The customer is attached later, when the agent completes the payment's details.
// noExpiry keeps a single_use link open until it is paid or cancelled by hand.
// expiresInMinutes overrides the workspace TTL for that one single_use link.
router.post('/', requirePermission('links.create'), asyncHandler(async (req, res) => {
  const { accountId, type, amount, currency, description, noExpiry, expiresInMinutes } = req.body || {};
  if (!accountId) return badRequest(res, 'accountId is required', ['accountId']);
  if (description != null && typeof description !== 'string') return badRequest(res, 'description must be text', ['description']);
  if (noExpiry != null && typeof noExpiry !== 'boolean') return badRequest(res, 'noExpiry must be true or false', ['noExpiry']);
  if (noExpiry === true && expiresInMinutes != null) {
    return badRequest(res, 'a link cannot have both noExpiry and expiresInMinutes', ['noExpiry', 'expiresInMinutes']);
  }
  if (expiresInMinutes != null && (
    typeof expiresInMinutes !== 'number'
    || !Number.isInteger(expiresInMinutes)
    || expiresInMinutes < 1
    || expiresInMinutes > MAX_LINK_EXPIRY_MINUTES
  )) {
    return badRequest(res, `expiresInMinutes must be a whole number from 1 to ${MAX_LINK_EXPIRY_MINUTES}`, ['expiresInMinutes']);
  }
  if (!vocab.LINK_TYPE.includes(type)) return badRequest(res, `type must be one of ${vocab.LINK_TYPE.join(', ')}`, ['type']);
  if (!/^[A-Za-z]{3}$/.test(currency || '')) return badRequest(res, 'currency must be a 3-letter code', ['currency']);
  if (!isValidMoneyAmount(amount)) {
    return badRequest(res, 'amount must be a finite positive number with at most 2 decimal places', ['amount']);
  }
  const amt = amount;
  if (amt < MIN_FIXED_AMOUNT) return badRequest(res, `minimum amount is ${MIN_FIXED_AMOUNT}`, ['amount']);
  const cur = currency.toUpperCase();
  if (!currencies.isCheckoutSupported(cur)) {
    return badRequest(res, `links cannot be created in ${cur} yet: the payment provider does not support it`, ['currency']);
  }

  // The provider echoes this back unchanged as the attribution key.
  const referenceId = generateOrderReference();

  const result = await withTransaction(async (c) => {
    // This conflicts with the platform currency update's FOR UPDATE lock.
    // Currency and limits therefore come from the same state as the insert.
    const ws = (await c.query(
      'SELECT min_link_amount, max_link_amount, link_ttl_minutes, reusable_links_enabled FROM workspaces WHERE id=$1 FOR SHARE',
      [wid(req)])).rows[0];
    const allowed = await c.query('SELECT 1 FROM workspace_currencies WHERE workspace_id=$1 AND currency=$2 AND enabled', [wid(req), cur]);
    if (!allowed.rowCount) {
      return { validation: `currency ${cur} is not allowed for this workspace`, fields: ['currency'] };
    }
    if (type === 'reusable' && !ws.reusable_links_enabled) {
      return { validation: 'reusable links are disabled for this workspace', fields: ['type'] };
    }
    if (ws.min_link_amount != null && amt < Number(ws.min_link_amount)) {
      return { validation: `amount is below the workspace minimum of ${Number(ws.min_link_amount)}`, fields: ['amount'] };
    }
    if (ws.max_link_amount != null && amt > Number(ws.max_link_amount)) {
      return { validation: `amount is above the workspace maximum of ${Number(ws.max_link_amount)}`, fields: ['amount'] };
    }

    const scope = await resolveDataScope(c, req);
    // Who owns the link is a question about the caller, not about what they
    // may see. An agent granted data.view_all resolves to a workspace scope,
    // and reading the agent out of that scope left their links unattributed.
    const createdByAgentId = await resolveCallerAgentId(c, req);

    // The account must be active, in this workspace and, for an agent, one
    // they are assigned. An unassigned account reports the same not-found as a
    // nonexistent one, so this is not an existence oracle.
    const account = (await c.query(
      `SELECT id FROM accounts a
        WHERE a.id = $1 AND a.workspace_id = $2 AND a.status = 'active'
          AND ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM account_agents ag WHERE ag.account_id = a.id AND ag.agent_id = $3::uuid))`,
      [accountId, wid(req), scope.kind === 'agent' ? scope.agentId : null])).rows[0];
    if (!account) return { err: 'account_not_found' };

    // HigherPays' own fee, paid by the customer on top of the price. Copied
    // onto the link so a later rate change cannot rewrite what this customer
    // was charged, and never part of the amount the agency is credited.
    const card = (await c.query('SELECT checkout_fee FROM effective_platform_fee($1, now())', [wid(req)])).rows[0];
    const checkoutFee = Number(card?.checkout_fee || 0);
    if (config.mantapayFeeMode === 'additive' && checkoutFee >= amt) {
      return {
        validation: `checkout fee must be less than the link amount in additive mode`,
        fields: ['amount'],
      };
    }

    const checkoutUrl = payUrl(referenceId);
    const ttlMinutes = expiresInMinutes != null
      ? expiresInMinutes
      : (ws.link_ttl_minutes == null ? config.linkTtlMinutes : Number(ws.link_ttl_minutes));
    // A reusable link never has a deadline. A single_use one uses the minutes
    // chosen on this link, or the workspace TTL, unless it was created with no expiry.
    const expiresAt = type === 'single_use' && !noExpiry
      ? new Date(Date.now() + ttlMinutes * 60_000)
      : null;

    const link = (await c.query(
      `INSERT INTO payment_links
         (workspace_id, account_id, created_by_agent_id, type, pricing_mode, amount, checkout_fee, currency,
          status, reference_id, provider_link_id, description, expires_at, checkout_url)
       VALUES ($1,$2,$3,$4,'fixed',$5,$6,$7,'active',$8,$8,$9,$10,$11)
       RETURNING *`,
      [wid(req), accountId, createdByAgentId,
        type, amt, checkoutFee, cur, referenceId, description || null, expiresAt, checkoutUrl])).rows[0];
    await recordLinkEvent(c, {
      workspaceId: wid(req), linkId: link.id, eventType: 'created',
      source: 'higherpays', idempotencyKey: 'created',
    });
    return { link };
  });

  if (result.validation) return badRequest(res, result.validation, result.fields);
  if (result.err) return res.status(404).json({ error: result.err });

  await audit({
    workspaceId: wid(req), actorUserId: uid(req), action: 'link.create',
    entityType: 'payment_link', entityId: result.link.id,
    metadata: {
      type, amount: amt, currency: cur,
      noExpiry: result.link.expires_at == null && type === 'single_use',
      expiresInMinutes: expiresInMinutes ?? null,
    },
  });
  res.status(201).json(publicLink(result.link));
}));

// POST /:id/cancel — close a link by hand. Only an unpaid one; a paid link is
// history, not something to withdraw.
router.post('/:id/cancel', requirePermission('links.create'), asyncHandler(async (req, res) => {
  const out = await withTransaction(async (c) => {
    const scope = await resolveDataScope(c, req);
    const row = (await c.query(
      `UPDATE payment_links SET status = 'cancelled'
        WHERE workspace_id = $1 AND id = $2 AND status = 'active'
          AND ($3::uuid IS NULL OR created_by_agent_id = $3::uuid)
          AND ($4::uuid IS NULL OR account_id = $4::uuid)
        RETURNING *`, [wid(req), req.params.id, ...scopeParams(scope)])).rows[0];
    if (row) {
      await recordLinkEvent(c, {
        workspaceId: wid(req), linkId: row.id, eventType: 'cancelled',
        source: 'higherpays', idempotencyKey: 'cancelled',
      });
    }
    return row;
  });
  if (!out) return res.status(404).json({ error: 'not_found_or_not_active' });
  await audit({ workspaceId: wid(req), actorUserId: uid(req), action: 'link.cancel', entityType: 'payment_link', entityId: out.id });
  res.json(publicLink(out));
}));

// DELETE /:id — permanently remove a cancelled link that has never received
// a payment attempt. Paid links stay immutable financial history; cancelled
// drafts have no accounting value and should not clutter the operator's list.
router.delete('/:id', requirePermission('links.create'), asyncHandler(async (req, res) => {
  const out = await withTransaction(async (c) => {
    const scope = await resolveDataScope(c, req);
    const link = (await c.query(
      `SELECT id
         FROM payment_links
        WHERE workspace_id = $1 AND id = $2 AND status = 'cancelled'
          AND ($3::uuid IS NULL OR created_by_agent_id = $3::uuid)
          AND ($4::uuid IS NULL OR account_id = $4::uuid)
        FOR UPDATE`,
      [wid(req), req.params.id, ...scopeParams(scope)],
    )).rows[0];
    if (!link) return null;

    const hasPayments = (await c.query(
      'SELECT 1 FROM payments WHERE workspace_id=$1 AND payment_link_id=$2 LIMIT 1',
      [wid(req), link.id],
    )).rows[0];
    if (hasPayments) return { hasPayments: true };

    await c.query('DELETE FROM payment_link_events WHERE workspace_id=$1 AND payment_link_id=$2', [wid(req), link.id]);
    await c.query('DELETE FROM payment_links WHERE workspace_id=$1 AND id=$2', [wid(req), link.id]);
    return { id: link.id };
  });
  if (!out) return res.status(404).json({ error: 'not_found_or_not_cancelled' });
  if (out.hasPayments) return res.status(409).json({ error: 'payment_history_exists' });
  await audit({ workspaceId: wid(req), actorUserId: uid(req), action: 'link.delete', entityType: 'payment_link', entityId: out.id });
  res.status(204).end();
}));

router.patch('/:id/note', requirePermission('links.create'), asyncHandler(async (req, res) => {
  const description = req.body?.description;
  if (description != null && typeof description !== 'string') {
    return badRequest(res, 'description must be text', ['description']);
  }
  const row = await withTransaction(async (c) => {
    const scope = await resolveDataScope(c, req);
    return (await c.query(
      `UPDATE payment_links
          SET description = $5
        WHERE workspace_id = $1 AND id = $2
          AND ($3::uuid IS NULL OR created_by_agent_id = $3::uuid)
          AND ($4::uuid IS NULL OR account_id = $4::uuid)
        RETURNING *`,
      [wid(req), req.params.id, ...scopeParams(scope), description?.trim() || null])).rows[0];
  });
  if (!row) return res.status(404).json({ error: 'not_found' });
  await audit({
    workspaceId: wid(req), actorUserId: uid(req), action: 'link.note_update',
    entityType: 'payment_link', entityId: row.id,
  });
  res.json(publicLink(row));
}));

router.post('/:id/archive', requirePermission('archive.manage'), requireArchiveManager, asyncHandler(async (req, res) => {
  const row = await withTransaction(async (c) => {
    const scope = await resolveDataScope(c, req);
    return (await c.query(
      `UPDATE payment_links SET archived_at = now()
        WHERE workspace_id = $1 AND id = $2 AND archived_at IS NULL
          AND ($3::uuid IS NULL OR created_by_agent_id = $3::uuid)
          AND ($4::uuid IS NULL OR account_id = $4::uuid)
        RETURNING *`,
      [wid(req), req.params.id, ...scopeParams(scope)])).rows[0];
  });
  if (!row) return res.status(404).json({ error: 'not_found_or_archived' });
  await audit({
    workspaceId: wid(req), actorUserId: uid(req), action: 'link.archive',
    entityType: 'payment_link', entityId: row.id,
  });
  res.json(publicLink(row));
}));

router.post('/:id/reactivate', requirePermission('archive.manage'), requireArchiveManager, asyncHandler(async (req, res) => {
  const row = await withTransaction(async (c) => {
    const scope = await resolveDataScope(c, req);
    return (await c.query(
      `UPDATE payment_links SET archived_at = NULL
        WHERE workspace_id = $1 AND id = $2 AND archived_at IS NOT NULL
          AND ($3::uuid IS NULL OR created_by_agent_id = $3::uuid)
          AND ($4::uuid IS NULL OR account_id = $4::uuid)
        RETURNING *`,
      [wid(req), req.params.id, ...scopeParams(scope)])).rows[0];
  });
  if (!row) return res.status(404).json({ error: 'not_found_or_active' });
  await audit({
    workspaceId: wid(req), actorUserId: uid(req), action: 'link.reactivate',
    entityType: 'payment_link', entityId: row.id,
  });
  res.json(publicLink(row));
}));

// GET /:id/impact — how much money reassigning this link would move, and how
// much of it a payout has already settled. Read before the confirmation, so the
// dialog can say it in numbers rather than in general.
// Only settled payments are counted: a declined or superseded attempt moves
// with the order, but it is not money and must not appear in a money figure.
router.get('/:id/impact', requirePermission('revenue.manage'), asyncHandler(async (req, res) => {
  const row = (await query(`
    SELECT count(*)::int AS payments,
           count(*) FILTER (WHERE re.account_payout_id IS NOT NULL OR re.agent_payout_id IS NOT NULL)::int AS paid_out,
           COALESCE(SUM(p.amount), 0) AS amount,
           (SELECT currency FROM payment_links WHERE workspace_id = $1 AND id = $2) AS currency
      FROM payments p
      LEFT JOIN transactions t ON t.payment_id = p.id AND t.type = 'payment'
      LEFT JOIN revenue_entries re ON re.transaction_id = t.id AND re.entry_type = 'sale'
     WHERE p.workspace_id = $1 AND p.payment_link_id = $2 AND p.archived_at IS NULL
       AND p.status IN ('paid', 'refunded')`, [wid(req), req.params.id])).rows[0];
  // One link is one currency, so this sum is never mixed.
  res.json({ payments: row.payments, paidOut: row.paid_out, amount: Number(row.amount), currency: row.currency });
}));

// PATCH /:id/attribution  { accountId?, agentId? }
// Moves the link and the payments already taken on it to another creator or
// agent, re-posting each sale against the new attribution so the ledger, the
// payout figures and analytics all agree with the page. A payout that already
// paid the old creator is left overpaid -- /impact says so before confirming.
// A reversed payment cannot move: only its sale entry would be re-posted,
// leaving the refund that mirrors it against the old creator.
router.patch('/:id/attribution', requirePermission('revenue.manage'), asyncHandler(async (req, res) => {
  const { accountId, agentId } = req.body || {};
  if (accountId === undefined && agentId === undefined) {
    return badRequest(res, 'accountId or agentId is required', ['accountId', 'agentId']);
  }

  const out = await withTransaction(async (c) => {
    const link = (await c.query(
      'SELECT * FROM payment_links WHERE workspace_id = $1 AND id = $2', [wid(req), req.params.id])).rows[0];
    if (!link) return { notFound: true };

    const next = await resolveAttribution(c, wid(req), {
      accountId: accountId === undefined ? link.account_id : accountId,
      agentId: agentId === undefined ? link.created_by_agent_id : (agentId || null),
    });
    if (next.err) return next;

    const reversed = (await c.query(
      `SELECT 1 FROM payments
        WHERE payment_link_id = $1 AND status = 'refunded' AND archived_at IS NULL LIMIT 1`,
      [link.id])).rows[0];
    if (reversed) return { err: 'payment_reversed', fields: [] };

    await c.query(
      'UPDATE payment_links SET account_id = $2, created_by_agent_id = $3 WHERE id = $1',
      [link.id, next.accountId, next.agentId]);

    const moved = (await c.query(
      `UPDATE payments SET account_id = $2, agent_id = $3
        WHERE payment_link_id = $1 AND workspace_id = $4
          AND archived_at IS NULL AND review_reason IS NULL
        RETURNING id`,
      [link.id, next.accountId, next.agentId, wid(req)])).rows.map((r) => r.id);
    const reposted = moved.length ? await repostSales(c, moved) : 0;

    return {
      moved: moved.length,
      reposted,
      link: (await c.query(`
        SELECT pl.*, ${EFFECTIVE_STATUS} AS status, a.name AS account, u.full_name AS agent,
               latest.provider_status, latest.provider_reply_code, latest.provider_reply_description,
               latest.provider_transaction_id, latest.provider_occurred_at
          FROM payment_links pl
          JOIN accounts a ON a.id = pl.account_id
          LEFT JOIN agents ag ON ag.id = pl.created_by_agent_id
          LEFT JOIN users u ON u.id = ag.user_id
          ${PROVIDER_OUTCOME}
         WHERE pl.id = $1`, [link.id])).rows[0],
      from: { accountId: link.account_id, agentId: link.created_by_agent_id },
    };
  });

  if (out.notFound) return res.status(404).json({ error: 'not_found' });
  if (out.err) return badRequest(res, out.err, out.fields);
  await audit({
    workspaceId: wid(req), actorUserId: uid(req), action: 'link.reassign',
    entityType: 'payment_link', entityId: req.params.id,
    metadata: {
      from: out.from,
      to: { accountId: out.link.account_id, agentId: out.link.created_by_agent_id },
      moved: out.moved,
      reposted: out.reposted,
    },
  });
  res.json({ ...publicLink(out.link), moved: out.moved, reposted: out.reposted });
}));

// POST /reconcile — the same reconciliation the server runs on a timer, on
// demand. Kept for support: nobody has to wait for the next pass.
router.post('/reconcile', requirePermission('revenue.manage'), asyncHandler(async (req, res) => {
  const requested = Number(req.body && req.body.graceMinutes);
  const graceMin = Number.isFinite(requested) && requested >= 0 ? requested : linksService.DEFAULT_GRACE_MINUTES;
  const ws = (await query('SELECT * FROM workspaces WHERE id=$1', [wid(req)])).rows[0];
  const summary = await linksService.reconcileWorkspace(ws, graceMin);
  res.json(summary);
}));

module.exports = router;
