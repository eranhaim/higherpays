'use strict';
// Real aggregations over the revenue ledger. A sale is a positive 'sale' row
// and a reversal a negative row, so summing a column yields the true
// reversal-adjusted figure. Scope:
//   workspace — everything, plus the agent/account pivots
//   agent     — only rows credited to them
//   account   — only rows for their account
//
// Scoped callers also lose the agency-side figures. For them "revenue" means
// the distributable, never the gross: they are paid out of the distributable,
// and any gross or fee figure next to it would give away the platform fee by
// subtraction. That is why REVENUE below picks the column, and every money
// aggregate on this route sums REVENUE rather than re.gross.
const express = require('express');
const { withTransaction } = require('../db');
const { requirePermission } = require('../middleware');
const { asyncHandler } = require('../lib/http');
const { resolveDataScope } = require('../auth/dataScope');
const currencies = require('../services/currencies.service');

const router = express.Router({ mergeParams: true });
const { wid } = require('../lib/scope');
const { toNumber } = require('../lib/money');
const { DAY_MS, reportRange } = require('../lib/reportRange');

router.get('/', requirePermission('analytics.view'), asyncHandler(async (req, res) => {
  const { from, to } = reportRange(req.query);
  const days = Math.max(1, Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS));

  const out = await withTransaction(async (c) => {
    const scope = await resolveDataScope(c, req);
    let col = null, linkCol = null, payCol = null, val = null;
    if (scope.kind === 'agent') {
      col = 're.agent_id'; linkCol = 'pl.created_by_agent_id'; payCol = 'p.agent_id'; val = scope.agentId;
    } else if (scope.kind === 'account') {
      col = 're.account_id'; linkCol = 'pl.account_id'; payCol = 'p.account_id'; val = scope.accountId;
    } else if (req.query.agentId) {
      col = 're.agent_id'; linkCol = 'pl.created_by_agent_id'; payCol = 'p.agent_id'; val = req.query.agentId;
    } else if (req.query.accountId) {
      col = 're.account_id'; linkCol = 'pl.account_id'; payCol = 'p.account_id'; val = req.query.accountId;
    }
    const scoped = val != null;
    const seesAgencyFigures = scope.kind === 'workspace';
    const REVENUE = seesAgencyFigures ? 're.gross' : 're.distributable';
    // Every figure is in one currency; summing across currencies would be meaningless.
    const currency = await currencies.resolveReportingCurrency(c, wid(req), req.query.currency);
    // $1 from, $2 to, $3 workspace, ($4 scope), then the currency
    const P = scoped ? [from, to, wid(req), val] : [from, to, wid(req)];
    P.push(currency);
    const CUR = `$${P.length}::char(3)`;
    const RE_FROM = 'FROM revenue_entries re JOIN transactions t ON t.id = re.transaction_id JOIN payments p ON p.id = t.payment_id';
    const RE_WHERE = 'WHERE re.workspace_id = $3 AND t.occurred_at >= $1 AND t.occurred_at <= $2 AND p.archived_at IS NULL'
      + ` AND t.currency = ${CUR}` + (scoped ? ` AND ${col} = $4` : '');

    const h = (await c.query(`
      SELECT
        COALESCE(SUM(${REVENUE}) FILTER (WHERE re.entry_type='sale'),0)           AS revenue,
        COALESCE(SUM(re.distributable),0)                                          AS net,
        COALESCE(SUM(re.platform_fee),0)                                           AS platform_fee,
        COALESCE(SUM(re.account_amount),0)                                         AS account_payout,
        COALESCE(SUM(re.agent_amount),0)                                           AS agent_payout,
        COALESCE(SUM(re.agency_amount),0)                                          AS agency_keep,
        COUNT(*) FILTER (WHERE re.entry_type='sale')                               AS sale_count,
        COUNT(*) FILTER (WHERE re.entry_type IN ('chargeback','refund'))           AS cb_count,
        COALESCE(-SUM(${REVENUE}) FILTER (WHERE re.entry_type IN ('chargeback','refund')),0) AS cb_value,
        COALESCE(SUM(re.chargeback_fee) FILTER (WHERE re.entry_type IN ('chargeback','refund')),0) AS cb_fee,
        COALESCE(-SUM(re.account_amount) FILTER (WHERE re.entry_type IN ('chargeback','refund')),0) AS cb_account_borne,
        COALESCE(-SUM(re.agency_amount)  FILTER (WHERE re.entry_type IN ('chargeback','refund')),0) AS cb_agency_borne,
        COUNT(DISTINCT p.customer_id) FILTER (WHERE re.entry_type='sale')          AS buyers
      ${RE_FROM} ${RE_WHERE}`, P)).rows[0];
    const revenue = toNumber(h.revenue), agencyKeep = toNumber(h.agency_keep), saleCount = toNumber(h.sale_count);

    const ts = (await c.query(`
      SELECT to_char(date_trunc('day', t.occurred_at),'YYYY-MM-DD') AS d,
             COALESCE(SUM(re.gross),0) AS gross, COALESCE(SUM(re.distributable),0) AS net
      ${RE_FROM} ${RE_WHERE} GROUP BY 1 ORDER BY 1`, P)).rows
      .map((r) => ({ d: r.d, net: toNumber(r.net), ...(seesAgencyFigures ? { gross: toNumber(r.gross) } : {}) }));

    // Link funnel: links issued in the window, and what happened to them.
    const linkWhere = `WHERE pl.workspace_id = $3 AND pl.created_at >= $1 AND pl.created_at <= $2 AND pl.archived_at IS NULL AND pl.currency = ${CUR}`;
    const scopedLinkWhere = linkWhere + (scoped ? ` AND ${linkCol} = $4` : '');
    // A reusable link stays 'active' after it is paid, so its status alone
    // cannot say whether it converted.
    const LINK_IS_PAID = `(pl.status IN ('pending','done') OR pl.paid_at IS NOT NULL
      OR EXISTS (SELECT 1 FROM payments p WHERE p.payment_link_id = pl.id AND p.status = 'paid' AND p.archived_at IS NULL))`;
    const fn = (await c.query(`
      SELECT COUNT(*) AS created,
        COUNT(*) FILTER (WHERE ${LINK_IS_PAID}) AS paid,
        COUNT(*) FILTER (WHERE pl.status = 'cancelled') AS cancelled,
        COUNT(*) FILTER (WHERE pl.status = 'expired' OR (pl.status = 'active' AND pl.expires_at < now())) AS expired
      FROM payment_links pl ${scopedLinkWhere}`, P)).rows[0];
    const created = toNumber(fn.created);
    const failed = toNumber((await c.query(`
      SELECT COUNT(*) AS c FROM payments p
       WHERE p.workspace_id = $3 AND p.status = 'failed' AND p.archived_at IS NULL AND p.currency = ${CUR}
         AND p.occurred_at >= $1 AND p.occurred_at <= $2
         ${scoped ? `AND ${payCol} = $4` : ''}`, P)).rows[0].c);

    const agents = (await c.query(`
      SELECT u.full_name AS name, ag.id AS agent_id,
             COALESCE(SUM(re.gross),0) AS revenue, COALESCE(SUM(re.agency_amount),0) AS agency_profit,
             COUNT(*) FILTER (WHERE re.entry_type='sale') AS sales
      ${RE_FROM} JOIN agents ag ON ag.id = re.agent_id JOIN users u ON u.id = ag.user_id
      ${RE_WHERE} GROUP BY u.full_name, ag.id ORDER BY revenue DESC`, P)).rows;
    const agentLinks = (await c.query(`
      SELECT pl.created_by_agent_id AS agent_id, COUNT(*) AS created,
             COUNT(*) FILTER (WHERE ${LINK_IS_PAID}) AS paid
      FROM payment_links pl ${scopedLinkWhere} AND pl.created_by_agent_id IS NOT NULL GROUP BY pl.created_by_agent_id`, P)).rows;
    const byAgent = Object.fromEntries(agentLinks.map((r) => [r.agent_id, r]));

    const accountSales = (await c.query(`
      SELECT a.id, a.name, COALESCE(SUM(${REVENUE}),0) AS revenue,
             COUNT(*) FILTER (WHERE re.entry_type='sale') AS sales,
             COALESCE(SUM(re.account_amount),0) AS account_payout, COALESCE(SUM(re.agency_amount),0) AS agency_profit
      ${RE_FROM} JOIN accounts a ON a.id = re.account_id
      ${RE_WHERE} GROUP BY a.id, a.name`, P)).rows;
    // A creator the agent made links for but sold nothing to still belongs in
    // the split: it is where their conversion is 0%.
    const accountLinks = (await c.query(`
      SELECT a.id, a.name, COUNT(*) AS created, COUNT(*) FILTER (WHERE ${LINK_IS_PAID}) AS paid
      FROM payment_links pl JOIN accounts a ON a.id = pl.account_id
      ${scopedLinkWhere} GROUP BY a.id, a.name`, P)).rows;
    const accountRows = new Map();
    for (const r of accountLinks) accountRows.set(r.id, { accountId: r.id, name: r.name, links: r });
    for (const r of accountSales) accountRows.set(r.id, { ...accountRows.get(r.id), accountId: r.id, name: r.name, sales: r });
    const accountRevenueTotal = accountSales.reduce((sum, r) => sum + toNumber(r.revenue), 0);
    const accounts = [...accountRows.values()].map(({ accountId, name, sales, links }) => {
      const accountRevenue = sales ? toNumber(sales.revenue) : 0;
      const created = links ? toNumber(links.created) : 0;
      return {
        accountId,
        name,
        revenue: accountRevenue,
        sales: sales ? toNumber(sales.sales) : 0,
        sharePct: accountRevenueTotal ? +(accountRevenue / accountRevenueTotal * 100).toFixed(1) : 0,
        linksCreated: created,
        conversionPct: created ? Math.round(toNumber(links.paid) / created * 100) : null,
        ...(seesAgencyFigures ? {
          accountPayout: sales ? toNumber(sales.account_payout) : 0,
          agencyProfit: sales ? toNumber(sales.agency_profit) : 0,
        } : {}),
      };
    }).sort((a, b) => b.revenue - a.revenue || b.linksCreated - a.linksCreated);

    const perCust = (await c.query(`
      SELECT p.customer_id AS id, COALESCE(SUM(${REVENUE}),0) AS rev
      ${RE_FROM} ${RE_WHERE} AND re.entry_type='sale' AND p.customer_id IS NOT NULL
      GROUP BY p.customer_id ORDER BY rev DESC`, P)).rows.map((r) => toNumber(r.rev));
    const totRev = perCust.reduce((a, b) => a + b, 0) || 1;
    const topShare = (share) => { const k = Math.max(1, Math.ceil(perCust.length * share)); return Math.round(perCust.slice(0, k).reduce((a, b) => a + b, 0) / totRev * 100); };

    // Repeat buying is all-time, not period-scoped: a fan is a repeat buyer
    // whenever their second purchase happened.
    const repeat = (await c.query(`
      SELECT COUNT(*) FILTER (WHERE n>=2) AS repeat_c, COUNT(*) AS any_c, COALESCE(AVG(n),0) AS freq
        FROM (SELECT p.customer_id, COUNT(*) n FROM payments p
               WHERE p.workspace_id = $1 AND p.status='paid' AND p.archived_at IS NULL AND p.customer_id IS NOT NULL
                 AND p.currency = $3::char(3)
                 AND ($2::uuid IS NULL OR ${payCol || 'p.id'} = $2::uuid)
               GROUP BY p.customer_id) q`, [wid(req), scoped ? val : null, currency])).rows[0];
    const categories = (await c.query(`
      SELECT COALESCE(ca.name, 'Uncategorised') AS category, COALESCE(SUM(${REVENUE}),0) AS rev
      ${RE_FROM} LEFT JOIN categories ca ON ca.id = p.category_id
      ${RE_WHERE} AND re.entry_type='sale' GROUP BY ca.name ORDER BY rev DESC`, P)).rows
      .map((r) => ({ category: r.category, revenue: toNumber(r.rev) }));
    const nr = (await c.query(`
      WITH firsts AS (SELECT customer_id, MIN(occurred_at) AS first_ts FROM payments WHERE workspace_id = $3 AND status='paid' AND archived_at IS NULL GROUP BY customer_id)
      SELECT COALESCE(SUM(${REVENUE}) FILTER (WHERE f.first_ts >= $1),0) AS new_rev,
             COALESCE(SUM(${REVENUE}) FILTER (WHERE f.first_ts <  $1),0) AS ret_rev
      ${RE_FROM} JOIN firsts f ON f.customer_id = p.customer_id
      ${RE_WHERE} AND re.entry_type='sale'`, P)).rows[0];

    const heatRows = (await c.query(`
      SELECT EXTRACT(DOW FROM t.occurred_at)::int AS dow, EXTRACT(HOUR FROM t.occurred_at)::int AS hr, COALESCE(SUM(${REVENUE}),0) AS rev
      ${RE_FROM} ${RE_WHERE} AND re.entry_type='sale' GROUP BY 1,2`, P)).rows;
    const heatmap = Array.from({ length: 7 }, () => Array(24).fill(0));
    heatRows.forEach((r) => { heatmap[r.dow][r.hr] = toNumber(r.rev); });

    return {
      range: { from, to, days }, currency, scope: seesAgencyFigures ? 'agency' : scope.kind,
      timeseries: ts,
      headline: {
        net: toNumber(h.net),
        ...(seesAgencyFigures ? {
          gross: revenue,
          platformFee: toNumber(h.platform_fee),
          accountPayout: toNumber(h.account_payout), agentPayout: toNumber(h.agent_payout), agencyKeep,
          takeRatePct: revenue ? +(agencyKeep / revenue * 100).toFixed(1) : 0,
        } : {}),
        aov: saleCount ? +(revenue / saleCount).toFixed(2) : 0,
        paidCount: saleCount, uniqueBuyers: toNumber(h.buyers),
      },
      reversals: {
        count: toNumber(h.cb_count), valueReversed: toNumber(h.cb_value),
        ratePct: saleCount ? +(toNumber(h.cb_count) / saleCount * 100).toFixed(2) : 0,
        rateValuePct: revenue ? +(toNumber(h.cb_value) / revenue * 100).toFixed(2) : 0,
        // The chargeback fee is a fee line, so it stays with the agency roles.
        ...(seesAgencyFigures ? {
          feeCost: toNumber(h.cb_fee),
          byBearer: { account: toNumber(h.cb_account_borne), agency: toNumber(h.cb_agency_borne) },
        } : {}),
      },
      funnel: {
        created, paid: toNumber(fn.paid), failed, expired: toNumber(fn.expired), cancelled: toNumber(fn.cancelled),
        conversionPct: created ? Math.round(toNumber(fn.paid) / created * 100) : 0,
        revenuePerLink: created ? +(revenue / created).toFixed(2) : 0,
      },
      // The agent table compares people to each other, so it belongs to the
      // roles that manage the workspace.
      agents: seesAgencyFigures ? agents.map((r) => {
        const l = byAgent[r.agent_id]; const cCreated = l ? toNumber(l.created) : 0; const cPaid = l ? toNumber(l.paid) : 0;
        return { agentId: r.agent_id, name: r.name, revenue: toNumber(r.revenue), agencyProfit: toNumber(r.agency_profit), sales: toNumber(r.sales),
          linksCreated: cCreated,
          conversionPct: cCreated ? Math.round(cPaid / cCreated * 100) : null,
          aov: toNumber(r.sales) ? toNumber(r.revenue) / toNumber(r.sales) : 0 };
      }) : [],
      // An agent sees how their own sales split across the accounts they sell
      // for. An account owner would only see their own account here.
      accounts: scope.kind === 'account' ? [] : accounts,
      customers: {
        repeatRatePct: toNumber(repeat.any_c) ? Math.round(toNumber(repeat.repeat_c) / toNumber(repeat.any_c) * 100) : 0,
        freq: +toNumber(repeat.freq).toFixed(1),
        concentration: { top1: topShare(0.01), top5: topShare(0.05), top10: topShare(0.10) },
        categories, newVsReturning: { newRev: toNumber(nr.new_rev), retRev: toNumber(nr.ret_rev) },
      },
      heatmap,
    };
  });
  res.json(out);
}));

module.exports = router;
