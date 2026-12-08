'use strict';
// The HigherPays operator console, above any single workspace. Mounted behind
// requireAuth + requirePlatformAdmin.
const config = require('../config');
const express = require('express');
const crypto = require('crypto');
const { query, withTransaction } = require('../db');
const { asyncHandler } = require('../lib/http');
const { audit } = require('../util/audit');
const { requirePlatformAdmin } = require('../middleware');
const { signImpersonationToken } = require('../auth/tokens');
const { revokeUserSessions } = require('../auth/sessions');
const { ensureWorkspaceRoles } = require('../services/workspaceRoles');
const { ROLE_PERMISSIONS } = require('../auth/permissions');
const { isStr, badRequest } = require('../util/validate');
const { sendEmail } = require('../util/email');
const { validatePasswordStrength, PASSWORD_RULE } = require('../auth/passwords');
const { grantWorkspaceRole } = require('../services/people');
const { status: vocab } = require('../schema/entities');
const { BACKUP_NAME, isBackupStorageConfigured, listBackups, backupDownloadUrl } = require('../lib/backupStorage');

const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');
const router = express.Router();
const { uid } = require('../lib/scope');
const { toNumber, round2 } = require('../lib/money');
const { reportRange } = require('../lib/reportRange');
const pct = (v) => typeof v === 'number' && v >= 0 && v <= 100;
const PROVIDER_MIN_LINK_AMOUNT = 3;

function checkoutFeeValidation(checkoutFee, workspaceMinimum = null) {
  if (typeof checkoutFee !== 'number' || !Number.isFinite(checkoutFee) || checkoutFee < 0) {
    return 'checkoutFee must be a finite number >= 0';
  }
  const minimum = Math.max(PROVIDER_MIN_LINK_AMOUNT, Number(workspaceMinimum || 0));
  if (config.mantapayFeeMode === 'additive' && checkoutFee >= minimum) {
    return `checkoutFee must be less than the minimum permitted link amount (${minimum}) in additive mode`;
  }
  return null;
}

router.post('/impersonation/stop', asyncHandler(async (req, res) => {
  if (!req.user.actorId) return res.status(400).json({ error: 'not_impersonating' });
  await query(
    `UPDATE impersonation_sessions SET revoked_at=now()
      WHERE jti=$1 AND revoked_at IS NULL`,
    [req.user.impersonationJti]);
  await audit({
    workspaceId: req.user.impersonationWorkspaceId,
    actorUserId: req.user.actorId,
    action: 'platform.impersonation.stop',
    entityType: 'user',
    entityId: req.user.id,
  });
  res.status(204).end();
}));

router.use(requirePlatformAdmin);

router.get('/impersonation/targets', asyncHandler(async (req, res) => {
  const params = [uid(req)];
  const workspaceFilter = req.query.workspaceId ? 'AND wu.workspace_id=$2' : '';
  if (req.query.workspaceId) params.push(req.query.workspaceId);
  const rows = (await query(
    `SELECT wu.workspace_id, w.name AS workspace_name, wu.user_id,
            u.full_name, u.email, wu.role,
            CASE wu.role
              WHEN 'agent' THEN w.agent_label
              WHEN 'account_owner' THEN w.account_label || ' owner'
              ELSE wr.name
            END AS role_name
       FROM workspace_users wu
       JOIN users u ON u.id=wu.user_id
       JOIN workspaces w ON w.id=wu.workspace_id
       JOIN workspace_roles wr ON wr.workspace_id=wu.workspace_id AND wr.key=wu.role
      WHERE wu.status='active' AND w.status='active'
        AND u.is_platform_admin=false AND wu.user_id<>$1
        ${workspaceFilter}
      ORDER BY w.name, u.full_name`,
    params)).rows;
  res.json({
    targets: rows.map((row) => ({
      workspaceId: row.workspace_id,
      workspaceName: row.workspace_name,
      userId: row.user_id,
      fullName: row.full_name,
      email: row.email,
      role: row.role,
      roleName: row.role_name,
    })),
  });
}));

router.post('/impersonation/start', asyncHandler(async (req, res) => {
  const workspaceId = String(req.body?.workspaceId || '');
  const userId = String(req.body?.userId || '');
  if (!workspaceId || !userId) return res.status(400).json({ error: 'target_required' });
  const target = (await query(
    `SELECT u.id, u.email, u.full_name, u.is_platform_admin, u.two_factor_enabled,
            wu.role, wr.name AS role_name, w.name AS workspace_name, w.currency,
            w.account_label, w.account_label_plural, w.agent_label, w.agent_label_plural
       FROM workspace_users wu
       JOIN users u ON u.id=wu.user_id
       JOIN workspaces w ON w.id=wu.workspace_id
       JOIN workspace_roles wr ON wr.workspace_id=wu.workspace_id AND wr.key=wu.role
      WHERE wu.workspace_id=$1 AND wu.user_id=$2
        AND wu.status='active' AND u.status='active' AND w.status='active'`,
    [workspaceId, userId])).rows[0];
  if (!target) return res.status(404).json({ error: 'target_not_found' });
  if (target.is_platform_admin || target.id === uid(req)) {
    return res.status(403).json({ error: 'impersonation_target_forbidden' });
  }
  const actor = (await query('SELECT id FROM users WHERE id=$1', [uid(req)])).rows[0];
  const jti = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
  await query(
    `INSERT INTO impersonation_sessions
       (jti, actor_user_id, subject_user_id, workspace_id, expires_at)
     VALUES ($1,$2,$3,$4,$5)`,
    [jti, actor.id, target.id, workspaceId, expiresAt]);
  const token = signImpersonationToken({ actor, subject: target, workspaceId, role: target.role, jti });
  await audit({
    workspaceId, actorUserId: uid(req), action: 'platform.impersonation.start',
    entityType: 'user', entityId: target.id, metadata: { role: target.role },
  });
  res.json({
    accessToken: token,
    expiresAt: expiresAt.toISOString(),
    user: {
      id: target.id,
      email: target.email,
      fullName: target.full_name,
      isPlatformAdmin: !!target.is_platform_admin,
      twoFactorEnabled: !!target.two_factor_enabled,
    },
    workspace: {
      id: workspaceId,
      name: target.workspace_name,
      currency: target.currency,
      role: target.role,
      roleName: target.role === 'agent' ? target.agent_label
        : target.role === 'account_owner' ? `${target.account_label} owner`
          : target.role_name,
      status: 'active',
      labels: {
        account: target.account_label,
        accounts: target.account_label_plural,
        agent: target.agent_label,
        agents: target.agent_label_plural,
      },
    },
  });
}));

const publicFee = (f) => ({
  feeModel: f.fee_model, pspRatePct: toNumber(f.psp_rate_pct), mdrPct: f.mdr_pct == null ? null : toNumber(f.mdr_pct),
  settlementPct: f.settlement_pct == null ? null : toNumber(f.settlement_pct), pspFixedFee: toNumber(f.psp_fixed_fee),
  marginRatePct: toNumber(f.margin_rate_pct), checkoutFee: toNumber(f.checkout_fee),
  blendedRatePct: toNumber(f.blended_rate_pct), effectiveFrom: f.effective_from,
});
const publicSettlementFee = (s) => ({
  chargebackFee: toNumber(s.chargeback_fee), refundFee: toNumber(s.refund_fee), declineFee: toNumber(s.decline_fee),
  settlementFeePct: toNumber(s.settlement_fee_pct), settlementFeeFlat: toNumber(s.settlement_fee_flat),
  reservePct: toNumber(s.reserve_pct), reserveReleaseDays: toNumber(s.reserve_release_days), effectiveFrom: s.effective_from,
});

// A platform admin holds a workspace_users row in every workspace; creating a
// workspace grants every platform admin, and promoting a user grants them
// everywhere. Both go through here.
async function grantPlatformAdminsAccess(c, workspaceId) {
  await c.query(
    `INSERT INTO workspace_users (workspace_id, user_id, role, permissions, platform_granted)
     SELECT $1, id, 'workspace_admin', $2, true FROM users WHERE is_platform_admin
     ON CONFLICT (workspace_id, user_id) DO NOTHING`,
    [workspaceId, [...ROLE_PERMISSIONS.workspace_admin]]);
}

router.get('/me', (req, res) => res.json({ isPlatformAdmin: true }));

router.get('/archive', asyncHandler(async (_req, res) => {
  const rows = (await query(
    `SELECT id, name, currency, status, updated_at AS archived_at
       FROM workspaces
      WHERE status = 'archived'
      ORDER BY updated_at DESC, id DESC`)).rows;
  res.json({
    type: 'workspaces',
    items: rows.map((w) => ({
      id: w.id, type: 'workspaces', name: w.name, detail: w.currency,
      status: w.status, currency: w.currency, archivedAt: w.archived_at,
    })),
  });
}));

router.post('/archive/workspaces/:id/restore', asyncHandler(async (req, res) => {
  const workspace = (await query(
    `UPDATE workspaces SET status = 'active'
       WHERE id = $1 AND status = 'archived'
       RETURNING id, name, status`,
    [req.params.id])).rows[0];
  if (!workspace) return res.status(404).json({ error: 'not_found_or_active' });
  await audit({
    actorUserId: uid(req), action: 'archive.restore',
    entityType: 'workspace', entityId: workspace.id,
    metadata: { archiveType: 'workspaces' },
  });
  res.json({ id: workspace.id, type: 'workspaces', restored: true });
}));

// GET /platform/overview
router.get('/overview', asyncHandler(async (req, res) => {
  const counts = (await query(`
    SELECT (SELECT count(*) FROM workspaces) AS workspaces,
           (SELECT count(*) FROM workspaces WHERE status='active') AS workspaces_active,
           (SELECT count(*) FROM accounts) AS accounts,
           (SELECT count(*) FROM agents) AS agents,
           (SELECT count(*) FROM users) AS users`)).rows[0];
  const money = (await query(`
    SELECT t.currency,
           COALESCE(SUM(re.gross) FILTER (WHERE re.entry_type='sale'),0) AS gross,
           COALESCE(SUM(re.psp_fee),0) AS psp_fees,
           COALESCE(SUM(re.platform_fee),0) AS platform_fees,
           COALESCE(SUM(re.platform_margin),0) AS higherpays_margin,
           COUNT(*) FILTER (WHERE re.entry_type='sale') AS sales
      FROM revenue_entries re
      JOIN transactions t ON t.id = re.transaction_id
      JOIN payments p ON p.id = t.payment_id AND p.archived_at IS NULL
     GROUP BY t.currency ORDER BY t.currency`)).rows;
  // One row per currency: agencies trade in different currencies, and a total
  // across them would be meaningless.
  res.json({ counts, moneyByCurrency: money, supportedCurrencies: config.supportedCurrencies });
}));

// GET /platform/workspaces — every agency with its rate and live counters.
router.get('/workspaces', asyncHandler(async (req, res) => {
  const rows = (await query(`
    SELECT w.id, w.name, w.currency, w.status, w.merchant_id, w.created_at,
           (SELECT count(*) FROM accounts a WHERE a.workspace_id = w.id) AS accounts,
           (SELECT count(*) FROM agents ag WHERE ag.workspace_id = w.id) AS agents,
           (SELECT count(*) FROM workspace_users wu WHERE wu.workspace_id = w.id AND wu.status='active') AS members,
           (SELECT count(*) FROM payments p WHERE p.workspace_id = w.id AND p.status='paid' AND p.archived_at IS NULL) AS paid_payments,
           (SELECT COALESCE(SUM(amount),0) FROM payments p
             WHERE p.workspace_id = w.id AND p.status='paid' AND p.review_reason IS NULL AND p.archived_at IS NULL
               AND p.currency = w.currency) AS gross_volume,
           (SELECT max(created_at) FROM audit_log a WHERE a.workspace_id = w.id) AS last_activity,
           f.blended_rate_pct, f.psp_rate_pct, f.settlement_pct, f.margin_rate_pct,
           f.psp_fixed_fee, f.checkout_fee
      FROM workspaces w
      LEFT JOIN LATERAL effective_platform_fee(w.id, now()) f ON true
     ORDER BY w.name`)).rows;
  res.json({
    workspaces: rows.map((w) => ({
      id: w.id, name: w.name, currency: w.currency, status: w.status, merchantId: w.merchant_id, createdAt: w.created_at,
      accounts: toNumber(w.accounts), agents: toNumber(w.agents), members: toNumber(w.members),
      paidPayments: toNumber(w.paid_payments), grossVolume: toNumber(w.gross_volume), lastActivity: w.last_activity,
      blendedRatePct: toNumber(w.blended_rate_pct), pspRatePct: toNumber(w.psp_rate_pct),
      settlementPct: w.settlement_pct == null ? 0 : toNumber(w.settlement_pct),
      marginRatePct: toNumber(w.margin_rate_pct), pspFixedFee: toNumber(w.psp_fixed_fee), checkoutFee: toNumber(w.checkout_fee),
    })),
  });
}));

// GET /platform/workspaces/:id — detail + fee history
router.get('/workspaces/:id', asyncHandler(async (req, res) => {
  const w = (await query('SELECT id, name, currency, status, merchant_id, webhook_endpoint_id, created_at FROM workspaces WHERE id=$1', [req.params.id])).rows[0];
  if (!w) return res.status(404).json({ error: 'not_found' });
  const feeHistory = (await query('SELECT * FROM platform_fee_rates WHERE workspace_id=$1 ORDER BY effective_from DESC', [w.id])).rows;
  const settlement = (await query('SELECT * FROM effective_settlement_fees($1, now())', [w.id])).rows[0];
  const hasMoneyHistory = (await query(
    `SELECT EXISTS (
       SELECT 1 FROM payment_links WHERE workspace_id=$1
       UNION ALL SELECT 1 FROM payments WHERE workspace_id=$1
       UNION ALL SELECT 1 FROM payouts WHERE workspace_id=$1
       UNION ALL SELECT 1 FROM settlements WHERE workspace_id=$1
       UNION ALL SELECT 1 FROM transactions WHERE workspace_id=$1
     ) AS found`,
    [w.id])).rows[0].found;
  res.json({
    id: w.id, name: w.name, currency: w.currency, status: w.status, merchantId: w.merchant_id,
    webhookEndpointId: w.webhook_endpoint_id, createdAt: w.created_at,
    currencyChangeAllowed: !hasMoneyHistory,
    feeHistory: feeHistory.map(publicFee),
    settlementFee: settlement && settlement.id ? publicSettlementFee(settlement) : null,
  });
}));

// PATCH /platform/workspaces/:id/currency — only a completely unused money
// workspace may change denomination. The workspace lock makes the history
// check atomic with child-row inserts, whose foreign keys take a conflicting
// key-share lock.
router.patch('/workspaces/:id/currency', asyncHandler(async (req, res) => {
  const currency = String(req.body?.currency || '').toUpperCase();
  if (!config.supportedCurrencies.includes(currency)) {
    return badRequest(
      res,
      `currency must be one of ${config.supportedCurrencies.join(', ')}`,
      ['currency'],
    );
  }
  const out = await withTransaction(async (c) => {
    const workspace = (await c.query(
      'SELECT id, currency FROM workspaces WHERE id=$1 FOR UPDATE',
      [req.params.id])).rows[0];
    if (!workspace) return { error: 'not_found', status: 404 };
    if (workspace.currency === currency) return { workspace, changed: false };
    const history = (await c.query(
      `SELECT EXISTS (
         SELECT 1 FROM payment_links WHERE workspace_id=$1
         UNION ALL SELECT 1 FROM payments WHERE workspace_id=$1
         UNION ALL SELECT 1 FROM payouts WHERE workspace_id=$1
         UNION ALL SELECT 1 FROM settlements WHERE workspace_id=$1
         UNION ALL SELECT 1 FROM transactions WHERE workspace_id=$1
       ) AS found`,
      [workspace.id])).rows[0].found;
    if (history) return { error: 'currency_history_exists', status: 409 };
    const updated = (await c.query(
      'UPDATE workspaces SET currency=$2 WHERE id=$1 RETURNING id, currency',
      [workspace.id, currency])).rows[0];
    await c.query(
      `INSERT INTO audit_log
         (workspace_id, actor_user_id, effective_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1,$2,$2,'platform.workspace.currency','workspace',$1,$3)`,
      [workspace.id, uid(req), { from: workspace.currency, to: currency }]);
    return { workspace: updated, changed: true };
  });
  if (out.error) return res.status(out.status).json({ error: out.error });
  res.json({ id: out.workspace.id, currency: out.workspace.currency, changed: out.changed });
}));

router.post('/workspaces/:id/owner-recovery', asyncHandler(async (req, res) => {
  const targetUserId = String(req.body?.userId || '');
  if (!targetUserId) return res.status(400).json({ error: 'target_required' });

  const out = await withTransaction(async (c) => {
    const workspace = (await c.query(
      'SELECT id FROM workspaces WHERE id=$1 FOR UPDATE',
      [req.params.id])).rows[0];
    if (!workspace) return { error: 'not_found', status: 404 };
    const owner = (await c.query(
      "SELECT 1 FROM workspace_users WHERE workspace_id=$1 AND role='workspace_owner'",
      [workspace.id])).rows[0];
    if (owner) return { error: 'owner_already_exists', status: 409 };

    const target = (await c.query(
      `SELECT wu.role, wu.status, u.status AS user_status, u.is_platform_admin,
              EXISTS (
                SELECT 1 FROM agents
                 WHERE workspace_id=wu.workspace_id AND user_id=wu.user_id
              ) AS has_agent,
              EXISTS (
                SELECT 1 FROM accounts
                 WHERE workspace_id=wu.workspace_id AND user_id=wu.user_id
              ) AS has_account
         FROM workspace_users wu
         JOIN users u ON u.id=wu.user_id
        WHERE wu.workspace_id=$1 AND wu.user_id=$2
        FOR UPDATE OF wu`,
      [workspace.id, targetUserId])).rows[0];
    if (!target) return { error: 'target_not_found', status: 404 };
    if (target.status !== 'active' || target.user_status !== 'active') {
      return { error: 'target_not_active', status: 409 };
    }
    if (target.is_platform_admin || target.has_agent || target.has_account
      || target.role === 'agent' || target.role === 'account_owner') {
      return { error: 'target_not_eligible', status: 409 };
    }

    await c.query(
      "UPDATE workspace_users SET role='workspace_owner' WHERE workspace_id=$1 AND user_id=$2",
      [workspace.id, targetUserId]);
    await c.query(
      `INSERT INTO audit_log
         (workspace_id, actor_user_id, effective_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1,$2,$2,'platform.workspace.owner_recovery','user',$3,$4)`,
      [workspace.id, uid(req), targetUserId, { previousRole: target.role }]);
    return { ownerUserId: targetUserId };
  });
  if (out.error) return res.status(out.status).json({ error: out.error });
  res.json(out);
}));

// PUT /platform/workspaces/:id/platform-fee — a new versioned rate row.
router.put('/workspaces/:id/platform-fee', asyncHandler(async (req, res) => {
  const b = req.body || {};
  const feeModel = b.feeModel || 'flat';
  const pspFixedFee = Number(b.pspFixedFee || 0);
  const settlementPct = b.settlementPct == null ? 0 : Number(b.settlementPct);
  if (!vocab.FEE_MODEL.includes(feeModel)) return badRequest(res, 'invalid feeModel', ['feeModel']);
  if (!pct(b.pspRatePct) || !pct(b.marginRatePct)) return badRequest(res, 'pspRatePct/marginRatePct must be 0..100', ['pspRatePct', 'marginRatePct']);
  if (b.mdrPct != null && !pct(b.mdrPct)) return badRequest(res, 'mdrPct must be 0..100', ['mdrPct']);
  if (!pct(settlementPct)) return badRequest(res, 'settlementPct must be 0..100', ['settlementPct']);
  if (!(pspFixedFee >= 0)) return badRequest(res, 'pspFixedFee must be >= 0', ['pspFixedFee']);
  const checkoutFee = b.checkoutFee == null ? 0 : b.checkoutFee;

  const ws = (await query(
    'SELECT min_link_amount FROM workspaces WHERE id=$1',
    [req.params.id])).rows[0];
  if (!ws) return res.status(404).json({ error: 'not_found' });
  const checkoutFeeError = checkoutFeeValidation(checkoutFee, ws.min_link_amount);
  if (checkoutFeeError) return badRequest(res, checkoutFeeError, ['checkoutFee']);
  const fee = (await query(
    `INSERT INTO platform_fee_rates (workspace_id, fee_model, psp_rate_pct, mdr_pct, settlement_pct, psp_fixed_fee, margin_rate_pct, checkout_fee, created_by_user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [req.params.id, settlementPct > 0 ? 'cascade' : feeModel, b.pspRatePct,
      settlementPct > 0 ? Number(b.pspRatePct) : b.mdrPct ?? null,
      settlementPct, pspFixedFee, b.marginRatePct, checkoutFee, uid(req)])).rows[0];
  await audit({ workspaceId: req.params.id, actorUserId: uid(req), action: 'platform.fee.update', entityType: 'workspace', entityId: req.params.id, metadata: b });
  res.status(201).json(publicFee(fee));
}));

// PUT /platform/workspaces/:id/settlement-fee
router.put('/workspaces/:id/settlement-fee', asyncHandler(async (req, res) => {
  const b = req.body || {};
  const nn = (v) => typeof v === 'number' && v >= 0;
  const vals = {
    chargebackFee: Number(b.chargebackFee || 0), refundFee: Number(b.refundFee || 0), declineFee: Number(b.declineFee || 0),
    settlementFeePct: Number(b.settlementFeePct || 0), settlementFeeFlat: Number(b.settlementFeeFlat || 0),
    reservePct: Number(b.reservePct || 0), reserveReleaseDays: Number(b.reserveReleaseDays || 0),
  };
  if (!Object.values(vals).every(nn)) return badRequest(res, 'all fees must be numbers >= 0');
  if (!pct(vals.reservePct) || !pct(vals.settlementFeePct)) return badRequest(res, 'percentages must be 0..100', ['reservePct', 'settlementFeePct']);

  const ws = (await query('SELECT 1 FROM workspaces WHERE id=$1', [req.params.id])).rows[0];
  if (!ws) return res.status(404).json({ error: 'not_found' });
  const row = (await query(
    `INSERT INTO settlement_fee_config (workspace_id, chargeback_fee, refund_fee, decline_fee, settlement_fee_pct, settlement_fee_flat, reserve_pct, reserve_release_days, created_by_user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [req.params.id, vals.chargebackFee, vals.refundFee, vals.declineFee, vals.settlementFeePct, vals.settlementFeeFlat, vals.reservePct, vals.reserveReleaseDays, uid(req)])).rows[0];
  await audit({ workspaceId: req.params.id, actorUserId: uid(req), action: 'platform.settlement_fee.update', entityType: 'workspace', entityId: req.params.id, metadata: vals });
  res.status(201).json(publicSettlementFee(row));
}));

// PATCH /platform/workspaces/:id/status  { status }
router.patch('/workspaces/:id/status', asyncHandler(async (req, res) => {
  const { status } = req.body || {};
  if (!vocab.WORKSPACE_STATUS.includes(status)) return badRequest(res, 'invalid status', ['status']);
  const w = (await query('UPDATE workspaces SET status=$2 WHERE id=$1 RETURNING id, name, status', [req.params.id, status])).rows[0];
  if (!w) return res.status(404).json({ error: 'not_found' });
  await audit({
    workspaceId: w.id,
    actorUserId: uid(req),
    action: status === 'archived' ? 'workspace.archive' : 'platform.workspace.status',
    entityType: 'workspace',
    entityId: w.id,
    metadata: { status },
  });
  res.json(w);
}));

// POST /platform/agencies — onboard a new agency in one step: workspace,
// rate card, settlement fees, default split, and an invite for its first
// admin. The admin sets their own password through the invite link, or the
// operator sets it here when email delivery is not available.
router.post('/agencies', asyncHandler(async (req, res) => {
  const b = req.body || {};
  const currency = (b.currency || 'EUR').toUpperCase();
  const settlementPct = b.settlementPct == null ? 0 : Number(b.settlementPct);
  const checkoutFee = b.checkoutFee == null ? 0 : b.checkoutFee;
  if (!isStr(b.name, 120)) return badRequest(res, 'name is required', ['name']);
  if (!isStr(b.adminEmail, 120)) return badRequest(res, 'a valid adminEmail is required', ['adminEmail']);
  if (!config.supportedCurrencies.includes(currency)) return badRequest(res, `currency ${currency} is not enabled`, ['currency']);
  if (!pct(b.pspRatePct) || !pct(b.marginRatePct)) return badRequest(res, 'pspRatePct/marginRatePct must be 0..100', ['pspRatePct', 'marginRatePct']);
  if (!pct(settlementPct)) return badRequest(res, 'settlementPct must be 0..100', ['settlementPct']);
  const checkoutFeeError = checkoutFeeValidation(checkoutFee);
  if (checkoutFeeError) return badRequest(res, checkoutFeeError, ['checkoutFee']);

  const setsPasswordNow = b.adminPassword != null;
  const passwordError = setsPasswordNow ? validatePasswordStrength(b.adminPassword) : null;
  if (passwordError) return badRequest(res, PASSWORD_RULE, ['adminPassword']);

  const token = crypto.randomBytes(32).toString('base64url');
  const out = await withTransaction(async (c) => {
    const ws = (await c.query(
      'INSERT INTO workspaces (name, currency, merchant_id) VALUES ($1,$2,$3) RETURNING id, webhook_endpoint_id',
      [b.name.trim(), currency, b.merchantId || null])).rows[0];
    await ensureWorkspaceRoles(c, ws.id);
    // Effective from the beginning of time so any backfilled history is priced.
    await c.query(
      `INSERT INTO platform_fee_rates (workspace_id, fee_model, psp_rate_pct, mdr_pct, settlement_pct, psp_fixed_fee, margin_rate_pct, checkout_fee, effective_from, created_by_user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'-infinity',$9)`,
      [ws.id, settlementPct > 0 ? 'cascade' : vocab.FEE_MODEL.includes(b.feeModel) ? b.feeModel : 'flat',
        b.pspRatePct, settlementPct > 0 ? Number(b.pspRatePct) : b.mdrPct ?? null,
        settlementPct, Number(b.pspFixedFee || 0), b.marginRatePct, checkoutFee, uid(req)]);
    await c.query(
      `INSERT INTO settlement_fee_config (workspace_id, chargeback_fee, refund_fee, decline_fee, effective_from, created_by_user_id)
       VALUES ($1,$2,$3,$4,'-infinity',$5)`,
      [ws.id, Number(b.chargebackFee || 0), Number(b.refundFee || 0), Number(b.declineFee || 0), uid(req)]);
    await c.query(
      `INSERT INTO revenue_rules (workspace_id, account_split_pct, agency_split_pct, agent_pct, effective_from, created_by_user_id)
       VALUES ($1,0,100,0,'-infinity',$2)`, [ws.id, uid(req)]);
    await grantPlatformAdminsAccess(c, ws.id);
    if (setsPasswordNow) {
      await grantWorkspaceRole(c, ws.id, { email: b.adminEmail, fullName: isStr(b.adminName, 120) ? b.adminName.trim() : b.adminEmail, password: b.adminPassword }, 'workspace_owner');
    } else {
      await c.query(
        `INSERT INTO invites (workspace_id, email, role, permissions, token_hash, invited_by_user_id, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [ws.id, b.adminEmail, 'workspace_owner', [...ROLE_PERMISSIONS.workspace_owner],
          hashToken(token), uid(req), new Date(Date.now() + 7 * 86400 * 1000)]);
    }
    return ws;
  });

  if (!setsPasswordNow) {
    const link = `${config.appPublicBase}/accept-invite?token=${token}`;
    await sendEmail({ to: b.adminEmail, subject: `You're invited to run ${b.name} on HigherPays`, body: `Set up your login: ${link}` });
  }
  await audit({ workspaceId: out.id, actorUserId: uid(req), action: 'platform.agency.onboard', entityType: 'workspace', entityId: out.id, metadata: { name: b.name, adminEmail: b.adminEmail } });
  res.status(201).json({
    workspaceId: out.id,
    name: b.name,
    webhookEndpointId: out.webhook_endpoint_id,
    blendedRatePct: b.pspRatePct + settlementPct + b.marginRatePct,
  });
}));

// PATCH /platform/users/:id/platform-admin  { isPlatformAdmin }
// One cross-agency people directory for HigherPays operators. Agency admins
// manage the people in their own workspace from People & access.
router.get('/users', asyncHandler(async (_req, res) => {
  const rows = (await query(
    `SELECT u.id, u.full_name, u.email, u.is_platform_admin, u.two_factor_enabled, u.last_login_at,
            COALESCE(json_agg(json_build_object(
              'workspaceId', w.id, 'workspaceName', w.name, 'role', wu.role, 'status', wu.status
            ) ORDER BY w.name) FILTER (WHERE wu.workspace_id IS NOT NULL), '[]'::json) AS memberships
       FROM users u
       LEFT JOIN workspace_users wu ON wu.user_id=u.id
       LEFT JOIN workspaces w ON w.id=wu.workspace_id
      GROUP BY u.id
      ORDER BY u.full_name, u.email`)).rows;
  res.json({ users: rows.map((r) => ({
    id: r.id, fullName: r.full_name, email: r.email, isPlatformAdmin: r.is_platform_admin,
    twoFactorEnabled: r.two_factor_enabled, lastLoginAt: r.last_login_at, memberships: r.memberships,
  })) });
}));

router.patch('/users/:id/platform-admin', asyncHandler(async (req, res) => {
  const on = !!(req.body || {}).isPlatformAdmin;
  if (req.params.id === uid(req) && !on) return res.status(403).json({ error: 'cannot_demote_self' });
  const user = await withTransaction(async (c) => {
    if (on) {
      const profile = (await c.query(
        `SELECT 1 FROM agents WHERE user_id=$1
         UNION ALL SELECT 1 FROM accounts WHERE user_id=$1 LIMIT 1`,
        [req.params.id])).rows[0];
      if (profile) return { error: 'profile_user_cannot_be_platform_admin' };
    }
    const u = (await c.query('UPDATE users SET is_platform_admin=$2 WHERE id=$1 RETURNING id, email, is_platform_admin', [req.params.id, on])).rows[0];
    if (!u) return null;
    if (on) {
      await c.query(
        `INSERT INTO workspace_users (workspace_id, user_id, role, permissions, platform_granted)
         SELECT id, $1, 'workspace_admin', $2, true FROM workspaces
         ON CONFLICT (workspace_id, user_id) DO NOTHING`,
        [u.id, [...ROLE_PERMISSIONS.workspace_admin]]);
    } else {
      await c.query(
        'DELETE FROM workspace_users WHERE user_id=$1 AND platform_granted=true',
        [u.id]);
    }
    return u;
  });
  if (user?.error) return res.status(409).json({ error: user.error });
  if (!user) return res.status(404).json({ error: 'not_found' });
  await revokeUserSessions(user.id);
  await audit({ actorUserId: uid(req), action: 'platform.admin.grant', entityType: 'user', entityId: user.id, metadata: { isPlatformAdmin: on } });
  res.json({ id: user.id, email: user.email, isPlatformAdmin: user.is_platform_admin });
}));

// GET /platform/activity — recent actions across all agencies
router.get('/activity', asyncHandler(async (req, res) => {
  const rows = (await query(
    `SELECT a.action, a.entity_type, a.created_at, w.name AS workspace,
            actor.email AS actor, actor.full_name AS actor_name,
            effective.email AS effective_user, effective.full_name AS effective_user_name
       FROM audit_log a
       LEFT JOIN workspaces w ON w.id = a.workspace_id
       LEFT JOIN users actor ON actor.id = a.actor_user_id
       LEFT JOIN users effective ON effective.id = a.effective_user_id
      ORDER BY a.created_at DESC LIMIT 100`)).rows;
  res.json({ activity: rows });
}));

// GET /platform/fees?from&to — itemised fees for every agency, side by side.
router.get('/fees', asyncHandler(async (req, res) => {
  const { from, to } = reportRange(req.query);
  const rows = (await query(
    `SELECT w.id AS workspace_id, w.name AS agency, COALESCE(t.currency, w.currency) AS currency,
            COUNT(re.id) FILTER (WHERE re.entry_type='sale')                    AS sales,
            COALESCE(SUM(re.gross) FILTER (WHERE re.entry_type='sale'),0)       AS gross,
            COALESCE(SUM(re.fee_mdr),0) AS mdr, COALESCE(SUM(re.fee_fixed),0) AS fixed,
            COALESCE(SUM(re.fee_settlement),0) AS settlement, COALESCE(SUM(re.fee_surcharge),0) AS surcharge,
            COALESCE(SUM(re.platform_margin),0) AS hp_margin, COALESCE(SUM(re.chargeback_fee),0) AS reversal_fees,
            COALESCE(SUM(re.platform_fee),0) AS total_deducted,
            p.fee_model, p.mdr_pct, p.settlement_pct, p.psp_fixed_fee, p.margin_rate_pct, p.psp_rate_pct
       FROM workspaces w
       LEFT JOIN revenue_entries re ON re.workspace_id = w.id
       LEFT JOIN transactions t ON t.id = re.transaction_id AND t.occurred_at >= $1 AND t.occurred_at <= $2
       LEFT JOIN payments pay ON pay.id = t.payment_id AND pay.archived_at IS NULL
       LEFT JOIN LATERAL effective_platform_fee(w.id, now()) p ON true
      WHERE (t.id IS NOT NULL AND pay.id IS NOT NULL) OR re.id IS NULL
      GROUP BY w.id, w.name, COALESCE(t.currency, w.currency), p.fee_model, p.mdr_pct, p.settlement_pct, p.psp_fixed_fee, p.margin_rate_pct, p.psp_rate_pct
      ORDER BY gross DESC`, [from, to])).rows;

  const agencies = rows.map((x) => {
    const gross = toNumber(x.gross);
    const providerTotal = toNumber(x.mdr) + toNumber(x.fixed) + toNumber(x.settlement);
    const ourRevenue = toNumber(x.hp_margin) + toNumber(x.surcharge);
    return {
      workspaceId: x.workspace_id, agency: x.agency, currency: x.currency, sales: toNumber(x.sales), gross: round2(gross),
      providerFees: { mdr: round2(x.mdr), fixed: round2(x.fixed), settlement: round2(x.settlement), reversalFees: round2(x.reversal_fees), total: round2(providerTotal), percentOfGross: gross ? round2(providerTotal / gross * 100) : 0 },
      higherPays: { margin: round2(x.hp_margin), surcharge: round2(x.surcharge), total: round2(ourRevenue), percentOfGross: gross ? round2(ourRevenue / gross * 100) : 0 },
      totalDeducted: round2(x.total_deducted),
      rateCard: { feeModel: x.fee_model || 'flat', mdrPct: x.mdr_pct == null ? toNumber(x.psp_rate_pct) : toNumber(x.mdr_pct), settlementPct: toNumber(x.settlement_pct), fixedFee: toNumber(x.psp_fixed_fee), marginPct: toNumber(x.margin_rate_pct) },
    };
  });
  res.json({
    range: { from, to },
    agencies,
    // One total per currency, never one across currencies.
    totals: [...new Set(agencies.map((a) => a.currency))].sort().map((currency) => {
      const rows = agencies.filter((a) => a.currency === currency);
      return {
        currency,
        gross: round2(rows.reduce((s, a) => s + a.gross, 0)),
        providerFees: round2(rows.reduce((s, a) => s + a.providerFees.total, 0)),
        higherPaysRevenue: round2(rows.reduce((s, a) => s + a.higherPays.total, 0)),
      };
    }),
  });
}));

// POST /platform/workspaces/:id/reserve-release  { amount, currency, note? }
// Record that the payment provider released held reserve funds.
router.post('/workspaces/:id/reserve-release', asyncHandler(async (req, res) => {
  const { amount, currency, note } = req.body || {};
  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt <= 0) return badRequest(res, 'amount must be a positive number', ['amount']);
  if (!currency || typeof currency !== 'string') return badRequest(res, 'currency is required', ['currency']);

  const ws = (await query('SELECT 1 FROM workspaces WHERE id=$1', [req.params.id])).rows[0];
  if (!ws) return res.status(404).json({ error: 'not_found' });

  const row = (await query(
    `INSERT INTO reserve_releases (workspace_id, amount, currency, note, released_by_user_id)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [req.params.id, amt, currency.toUpperCase(), note || null, uid(req)])).rows[0];

  await audit({
    workspaceId: req.params.id, actorUserId: uid(req),
    action: 'platform.reserve.release', entityType: 'workspace', entityId: req.params.id,
    metadata: { amount: amt, currency: currency.toUpperCase(), note },
  });
  res.status(201).json({
    id: row.id, amount: Number(row.amount), currency: row.currency,
    note: row.note, releasedAt: row.released_at,
  });
}));

// GET /platform/workspaces/:id/reserve-releases
router.get('/workspaces/:id/reserve-releases', asyncHandler(async (req, res) => {
  const rows = (await query(
    `SELECT rr.*, u.full_name AS released_by
       FROM reserve_releases rr JOIN users u ON u.id = rr.released_by_user_id
      WHERE rr.workspace_id = $1 ORDER BY rr.released_at DESC`,
    [req.params.id])).rows;
  res.json(rows.map((r) => ({
    id: r.id, amount: Number(r.amount), currency: r.currency,
    note: r.note, releasedBy: r.released_by, releasedAt: r.released_at,
  })));
}));

router.get('/backups', asyncHandler(async (req, res) => {
  if (!isBackupStorageConfigured()) return res.status(503).json({ error: 'backups_not_configured' });
  res.json({ backups: await listBackups() });
}));

router.get('/backups/:name/download', asyncHandler(async (req, res) => {
  if (!isBackupStorageConfigured()) return res.status(503).json({ error: 'backups_not_configured' });
  if (!BACKUP_NAME.test(req.params.name)) return badRequest(res, 'unknown backup name');
  // The URL is a bearer credential for the whole database: log the name only.
  await audit({ actorUserId: uid(req), action: 'platform.backup.download', metadata: { name: req.params.name } });
  res.json({ url: backupDownloadUrl(req.params.name) });
}));

module.exports = router;
