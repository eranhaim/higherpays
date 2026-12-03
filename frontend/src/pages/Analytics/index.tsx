/**
 * Analytics page. Thin view over `useAnalyticsData` plus the shared UI kit.
 */

import { useState } from 'react';
import { useCurrentSession } from '../../hooks/useCurrentSession';
import { useCan } from '../../hooks/usePermission';
import { useReportingCurrency } from '../../hooks/useReportingCurrency';
import type { AnalyticsReport } from '../../api/endpoints';
import { toIsoDate, toLocalDateInput, MONTHS_SHORT } from '../../lib/format';
import { toast } from '../../lib/toast';
import {
  PageHeader, StatCard, StatGrid, Money, DataTable, DetailRow, LoadingCard, ErrorCard,
  FilterBar, DateRangePicker, CurrencyPicker, type Column, type DateRange,
} from '../../components/ui';
import { BarChart, Heatmap, MetricRow, type BarPoint } from './charts';
import {
  useAnalyticsData, defaultFilters,
  type AnalyticsFilters, type DateWindow,
} from './useAnalyticsData';

const pct = (v: number) => `${v.toFixed(1)}%`;

type TabId = 'revenue' | 'customers';

const TABS: { id: TabId; label: string }[] = [
  { id: 'revenue', label: 'Revenue' },
  { id: 'customers', label: 'Customers & risk' },
];

function share(part: number, total: number): number {
  return total > 0 ? (part / total) * 100 : 0;
}

interface Delta {
  text: string;
  trend?: 'up' | 'down';
}

function deltaText(current: number, previous: number | undefined): Delta | null {
  if (previous === undefined) return null;
  if (previous === 0) return null;
  const change = ((current - previous) / previous) * 100;
  const arrow = change >= 0 ? '▲' : '▼';
  return {
    text: `${arrow} ${Math.abs(Math.round(change))}% vs previous`,
    trend: change > 0 ? 'up' : change < 0 ? 'down' : undefined,
  };
}

/** One bar per calendar day in the window; days without sales stay at zero. */
function dailyBars(timeseries: AnalyticsReport['timeseries'], dateWindow: DateWindow, metric: 'gross' | 'net'): BarPoint[] {
  const byDay = new Map(timeseries.map((t) => [t.d, t[metric]]));
  const start = new Date(dateWindow.fromMs);
  const bars: BarPoint[] = [];
  // Step by calendar day rather than by 24h so a DST change cannot skip or repeat a day.
  for (let i = 0; ; i++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    if (d.getTime() > dateWindow.toMs) break;
    const iso = toLocalDateInput(d.getTime());
    bars.push({ id: iso, label: `${d.getDate()} ${MONTHS_SHORT[d.getMonth()]}`, value: byDay.get(iso) ?? 0 });
  }
  return bars;
}

function csvCell(v: unknown): string {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function downloadCSV(text: string, name: string) {
  const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function buildCSV(report: AnalyticsReport, workspaceName: string, filters: AnalyticsFilters, labels: { account: string; agent: string }): string {
  const rows: string[] = [];
  const push = (...cells: unknown[]) => rows.push(cells.map(csvCell).join(','));
  const h = report.headline;
  // The export mirrors the page: a scoped caller's report has no agency-side
  // figures and no per-party tables.
  const seesAgencyFigures = report.scope === 'agency';

  push('HigherPays analytics export');
  push('Workspace', workspaceName);
  push('Range', filters.from, 'to', filters.to);
  push('Generated', new Date().toISOString());
  push('');
  push('SUMMARY');
  push('Metric', 'Value');
  if (seesAgencyFigures) push('Gross', h.gross);
  push('Net', h.net);
  push('Avg order', h.aov);
  push('Paid sales', h.paidCount);
  push('Unique buyers', h.uniqueBuyers);
  if (seesAgencyFigures) {
    push('Take rate %', h.takeRatePct);
    push('Platform fee', h.platformFee);
    push(`${labels.account} payout`, h.accountPayout);
    push(`${labels.agent} payout`, h.agentPayout);
    push('Agency keep', h.agencyKeep);
  }
  push('Reversal rate %', report.reversals.ratePct);
  push('');
  push('REVENUE OVER TIME');
  if (seesAgencyFigures) {
    push('Date', 'Gross', 'Net');
    report.timeseries.forEach((t) => push(t.d, t.gross, t.net));
  } else {
    push('Date', 'Net');
    report.timeseries.forEach((t) => push(t.d, t.net));
  }

  if (seesAgencyFigures) {
    push('');
    push(`${labels.agent.toUpperCase()} LEADERBOARD`);
    push(labels.agent, 'Revenue', 'Sales', 'Links', 'Conversion %', 'Avg order');
    report.agents.forEach((r) => push(r.name, r.revenue, r.sales, r.linksCreated, r.conversionPct ?? '', r.aov));
  }
  if (report.accounts.length > 0) {
    push('');
    push(`SALES BY ${labels.account.toUpperCase()}`);
    if (seesAgencyFigures) {
      push(labels.account, 'Revenue', 'Sales', 'Share %', 'Links', 'Conversion %', `${labels.account} payout`, 'Agency profit');
      report.accounts.forEach((r) => push(r.name, r.revenue, r.sales, r.sharePct, r.linksCreated, r.conversionPct ?? '', r.accountPayout, r.agencyProfit));
    } else {
      push(labels.account, 'Net', 'Sales', 'Share %', 'Links', 'Conversion %');
      report.accounts.forEach((r) => push(r.name, r.revenue, r.sales, r.sharePct, r.linksCreated, r.conversionPct ?? ''));
    }
  }
  return rows.join('\n');
}

type AgentRow = AnalyticsReport['agents'][number] & { rank: number };
type AccountRow = AnalyticsReport['accounts'][number];

export default function AnalyticsPage() {
  const { activeWorkspace, labels } = useCurrentSession();
  const { currency } = useReportingCurrency();
  const can = useCan();
  // Whoever sees the whole workspace may also pivot to one account or agent and
  // read the agency-side figures. A scoped caller gets neither, and the server
  // omits those fields regardless — this only keeps the UI honest about it.
  const canScope = can('data.view_all');

  const [filters, setFilters] = useState<AnalyticsFilters>(defaultFilters);
  const [metric, setMetric] = useState<'gross' | 'net'>('gross');
  const [tab, setTab] = useState<TabId>('revenue');

  const { dateWindow, report, previous, isLoading, isError, accounts, agents } = useAnalyticsData(filters, canScope);

  const exportCSV = () => {
    if (!report) { toast('Nothing to export yet.'); return; }
    downloadCSV(buildCSV(report, activeWorkspace?.name ?? '', filters, labels), `higherpays-analytics-${toIsoDate(Date.now())}.csv`);
    toast('Analytics exported to CSV.');
  };

  const agentColumns: Column<AgentRow>[] = [
    { key: 'rank', header: '#', width: 48, render: (r) => <span className="mono">{r.rank}</span> },
    { key: 'name', header: labels.agent, render: (r) => <span className="cname">{r.name}</span> },
    { key: 'revenue', header: 'Revenue', align: 'right', render: (r) => <Money currency={currency} amount={r.revenue} direction="in" /> },
    { key: 'sales', header: 'Sales', align: 'right', render: (r) => <span className="mono">{r.sales}</span> },
    { key: 'links', header: 'Links', align: 'right', render: (r) => <span className="mono">{r.linksCreated}</span> },
    { key: 'conversion', header: 'Conversion', align: 'right', render: (r) => <span className="mono">{r.conversionPct === null ? '—' : pct(r.conversionPct)}</span> },
    { key: 'aov', header: 'Avg order', align: 'right', render: (r) => <Money currency={currency} amount={r.aov} /> },
  ];

  const accountColumns: Column<AccountRow>[] = [
    { key: 'name', header: labels.account, render: (r) => <span className="cname">{r.name}</span> },
    { key: 'revenue', header: canScope ? 'Revenue' : 'Net', align: 'right', render: (r) => <Money currency={currency} amount={r.revenue} direction="in" /> },
    { key: 'sales', header: 'Sales', align: 'right', render: (r) => <span className="mono">{r.sales}</span> },
    { key: 'share', header: 'Share', align: 'right', render: (r) => <span className="mono">{pct(r.sharePct)}</span> },
    { key: 'links', header: 'Links', align: 'right', render: (r) => <span className="mono">{r.linksCreated}</span> },
    { key: 'conversion', header: 'Conversion', align: 'right', render: (r) => <span className="mono">{r.conversionPct === null ? '—' : pct(r.conversionPct)}</span> },
    ...(canScope ? [
      { key: 'payout', header: `${labels.account} payout`, align: 'right', render: (r) => <Money currency={currency} amount={r.accountPayout ?? 0} direction="out" /> },
      { key: 'profit', header: 'Agency profit', align: 'right', render: (r) => <Money currency={currency} amount={r.agencyProfit ?? 0} direction="in" /> },
    ] satisfies Column<AccountRow>[] : []),
  ];

  const selectedAgentName = agents.find((a) => a.id === filters.agentId)?.name;
  const accountTableTitle = selectedAgentName
    ? `${selectedAgentName} — sales by ${labels.account.toLowerCase()}`
    : canScope ? `${labels.account} performance` : `Your sales by ${labels.account.toLowerCase()}`;
  const showAgent = (agentId: string) => {
    setFilters((f) => ({ ...f, agentId, accountId: '' }));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const range: DateRange = { from: filters.from, to: filters.to };
  const setRange = (r: DateRange) => setFilters((f) => ({ ...f, ...r }));

  const header = (
    <>
      <PageHeader
        title="Analytics"
        actions={<button className="btn ghost" onClick={exportCSV} disabled={!report}>Export CSV</button>}
      />
      <FilterBar>
        <DateRangePicker value={range} onChange={setRange} />
        <CurrencyPicker />
        {canScope && (
          <>
            <select aria-label={`Filter by ${labels.account}`} value={filters.accountId} onChange={(e) => setFilters((f) => ({ ...f, accountId: e.target.value, agentId: '' }))}>
              <option value="">All {labels.accounts.toLowerCase()}</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
            <select aria-label={`Filter by ${labels.agent}`} value={filters.agentId} onChange={(e) => setFilters((f) => ({ ...f, agentId: e.target.value, accountId: '' }))}>
              <option value="">All {labels.agents.toLowerCase()}</option>
              {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </>
        )}
        <button className="btn ghost" onClick={() => setFilters(defaultFilters())}>Clear filters</button>
      </FilterBar>
    </>
  );

  if (!dateWindow) return <div>{header}<ErrorCard message="Choose a valid date range." /></div>;
  if (isLoading) return <div>{header}<LoadingCard /></div>;
  if (isError || !report) return <div>{header}<ErrorCard message="Couldn't load analytics." /></div>;

  const h = report.headline;
  const f = report.funnel;
  const cu = report.customers;
  const rv = report.reversals;
  const p = previous?.headline;

  const grossDelta = deltaText(h.gross ?? 0, p?.gross);
  const netDelta = deltaText(h.net, p?.net);
  const takeDelta = deltaText(h.takeRatePct ?? 0, p?.takeRatePct);
  const aovDelta = deltaText(h.aov, p?.aov);
  const paidDelta = deltaText(h.paidCount, p?.paidCount);
  const buyersDelta = deltaText(h.uniqueBuyers, p?.uniqueBuyers);

  // The server omits these entirely for a scoped caller, so `canScope` and the
  // presence of the data agree; the sections below simply don't render.
  const parts = h.agencyKeep === undefined ? [] : [
    { label: 'Platform fee', amount: h.platformFee ?? 0, direction: 'out' as const, tone: 'tone-muted' as const },
    { label: `${labels.account} payout`, amount: h.accountPayout ?? 0, direction: 'out' as const, tone: 'tone-pos' as const },
    { label: `${labels.agent} payout`, amount: h.agentPayout ?? 0, direction: 'out' as const, tone: 'tone-info' as const },
    { label: 'Agency keep', amount: h.agencyKeep, direction: 'in' as const, tone: 'tone-accent' as const },
  ];
  const distributed = parts.reduce((sum, part) => sum + part.amount, 0);

  const categoryMax = Math.max(...cu.categories.map((s) => s.revenue), 1);
  const newVsReturningTotal = cu.newVsReturning.newRev + cu.newVsReturning.retRev;
  const byBearer = rv.byBearer;
  const lossTotal = byBearer ? byBearer.account + byBearer.agency : 0;

  return (
    <div>
      {header}

      <StatGrid>
        {/* An agent or creator reads net only. Gross beside it would give away
            the platform fee by subtraction. */}
        {h.gross !== undefined && (
          <StatCard label="Gross" value={<Money currency={currency} amount={h.gross} direction="in" />} sub={grossDelta?.text} trend={grossDelta?.trend} />
        )}
        <StatCard label="Net revenue" value={<Money currency={currency} amount={h.net} direction="in" emphasis />}
          sub={netDelta?.text ?? 'Revenue after all fees'} trend={netDelta?.trend} />
        {h.takeRatePct !== undefined && <StatCard label="Take rate" value={pct(h.takeRatePct)} sub={takeDelta?.text} trend={takeDelta?.trend} />}
        <StatCard label="Avg order" value={<Money currency={currency} amount={h.aov} />} sub={aovDelta?.text} trend={aovDelta?.trend} />
        <StatCard label="Paid sales" value={h.paidCount} sub={paidDelta?.text} trend={paidDelta?.trend} />
        <StatCard label="Unique buyers" value={h.uniqueBuyers} sub={buyersDelta?.text} trend={buyersDelta?.trend} />
      </StatGrid>

      {/* Thirteen sections on one scroll was the page nobody read to the end
          of. Two tabs on the same route: the money, and who it came from. */}
      <div className="tabbar" role="tablist" aria-label="Analytics sections">
        {TABS.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id}
            className={`btn ghost tgl${tab === t.id ? ' active' : ''}`} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'revenue' && <div className="stack">
        <div className="card">
          <h2 className="sechead row">
            <span>Revenue over time</span>
            {canScope && (
              <>
                <button className={`btn ghost tgl${metric === 'gross' ? ' active' : ''}`} onClick={() => setMetric('gross')}>Gross</button>
                <button className={`btn ghost tgl${metric === 'net' ? ' active' : ''}`} onClick={() => setMetric('net')}>Net</button>
              </>
            )}
          </h2>
          <BarChart points={dailyBars(report.timeseries, dateWindow, canScope ? metric : 'net')} currency={currency} />
        </div>

        <div className={parts.length ? 'grid2' : undefined}>
          {parts.length > 0 && (
            <div className="card">
              <h2 className="sechead">Where the money goes</h2>
              <div className="wf-bar">
                {parts.map((part) => <span key={part.label} className={part.tone} style={{ width: `${share(part.amount, distributed)}%` }} />)}
              </div>
              {parts.map((part) => (
                <MetricRow key={part.label} label={part.label} sharePct={share(part.amount, distributed)} tone={part.tone}
                  value={<><Money currency={currency} amount={part.amount} direction={part.direction} /> · {pct(share(part.amount, distributed))}</>} />
              ))}
            </div>
          )}

          <div className="card">
            <h2 className="sechead">Link funnel</h2>
            <div className="funnel-step">
              <span className="flbl">Created</span>
              <div className="fbar" style={{ width: '100%' }}>{f.created}</div>
            </div>
            <div className="funnel-step">
              <span className="flbl">Paid</span>
              <div className="fbar" style={{ width: `${share(f.paid, f.created)}%` }}>{f.paid}</div>
            </div>
            <DetailRow label="Conversion">{pct(f.conversionPct)}</DetailRow>
            <DetailRow label="Failed attempts">{f.failed}</DetailRow>
            <DetailRow label="Expired">{f.expired}</DetailRow>
            <DetailRow label="Cancelled">{f.cancelled}</DetailRow>
            <DetailRow label="Revenue per link"><Money currency={currency} amount={f.revenuePerLink} direction="in" /></DetailRow>
          </div>
        </div>

        {/* The leaderboard ranks people against each other, so it belongs to
            the roles that run the workspace. An agent still gets their own
            split by account; the server sends an account owner neither. */}
        {canScope && !filters.agentId && (
          <section>
            <h2 className="sechead">{labels.agent} leaderboard</h2>
            <p className="sub">Click a row to see that {labels.agent.toLowerCase()}'s sales by {labels.account.toLowerCase()}.</p>
            <DataTable columns={agentColumns} rows={report.agents.map((r, i) => ({ ...r, rank: i + 1 }))} rowKey={(r) => r.agentId}
              onRowClick={(r) => showAgent(r.agentId)} emptyTitle="No sales in this period." />
          </section>
        )}
        {(canScope || report.scope === 'agent') && (
          <section>
            <h2 className="sechead">{accountTableTitle}</h2>
            <DataTable columns={accountColumns} rows={report.accounts} rowKey={(r) => r.accountId} emptyTitle="No links or sales in this period." />
          </section>
        )}
      </div>}

      {tab === 'customers' && <div className="stack">
        <div className="grid2">
          <div className="card">
            <h2 className="sechead">Customer value</h2>
            <DetailRow label="Repeat rate">{pct(cu.repeatRatePct)}</DetailRow>
            <DetailRow label="Buys per customer">{cu.freq.toFixed(1)}</DetailRow>
            <h2 className="sechead">Revenue concentration</h2>
            <MetricRow label="Top 1% of customers" sharePct={cu.concentration.top1} value={`${pct(cu.concentration.top1)} of revenue`} />
            <MetricRow label="Top 5% of customers" sharePct={cu.concentration.top5} value={`${pct(cu.concentration.top5)} of revenue`} />
            <MetricRow label="Top 10% of customers" sharePct={cu.concentration.top10} value={`${pct(cu.concentration.top10)} of revenue`} />
          </div>

          <div className="card">
            <h2 className="sechead">Revenue by category</h2>
            {cu.categories.length === 0 && <p className="sub">No completed sales in this period.</p>}
            {cu.categories.map((s) => (
              <MetricRow key={s.category} label={s.category} sharePct={share(s.revenue, categoryMax)} value={<Money currency={currency} amount={s.revenue} direction="in" />} />
            ))}
            <h2 className="sechead">New vs returning</h2>
            <MetricRow label="New customers" sharePct={share(cu.newVsReturning.newRev, newVsReturningTotal)}
              value={<><Money currency={currency} amount={cu.newVsReturning.newRev} direction="in" /> · {pct(share(cu.newVsReturning.newRev, newVsReturningTotal))}</>} />
            <MetricRow label="Returning customers" sharePct={share(cu.newVsReturning.retRev, newVsReturningTotal)}
              value={<><Money currency={currency} amount={cu.newVsReturning.retRev} direction="in" /> · {pct(share(cu.newVsReturning.retRev, newVsReturningTotal))}</>} />
          </div>
        </div>

        <div className="card">
          <h2 className="sechead">Reversal risk</h2>
          {rv.ratePct > 1 && (
            <div className="warnbar">Reversal rate is {pct(rv.ratePct)} — above the 1% threshold card networks monitor.</div>
          )}
          <DetailRow label="Rate by count">{pct(rv.ratePct)}</DetailRow>
          <DetailRow label="Rate by value">{pct(rv.rateValuePct)}</DetailRow>
          {rv.feeCost !== undefined && (
            <DetailRow label="Fee cost"><Money currency={currency} amount={rv.feeCost} direction="out" /></DetailRow>
          )}
          <DetailRow label="Reversed value"><Money currency={currency} amount={rv.valueReversed} direction="out" /></DetailRow>
          {byBearer && (
            <>
              <h2 className="sechead">Who absorbs the loss</h2>
              <MetricRow label={labels.accounts} sharePct={share(byBearer.account, lossTotal)} value={<Money currency={currency} amount={byBearer.account} direction="out" />} />
              <MetricRow label="Agency" sharePct={share(byBearer.agency, lossTotal)} value={<Money currency={currency} amount={byBearer.agency} direction="out" />} />
            </>
          )}
        </div>

        <div className="card">
          <h2 className="sechead">When customers buy — day × hour</h2>
          <div className="tablewrap">
            <Heatmap grid={report.heatmap} currency={currency} />
          </div>
        </div>
      </div>}
    </div>
  );
}
