import { api } from '../http';
import { workspacePath } from '../workspacePath';

/** Response from `GET /workspaces/:wid/analytics`. Money is reversal-adjusted. */
export interface AnalyticsReport {
  range: { from: string; to: string; days: number };
  /** Every money figure in the report is in this currency. */
  currency: string;
  scope: 'agency' | 'agent' | 'account';
  timeseries: Array<{ d: string; gross?: number; net: number }>;
  // The agency-side figures below are omitted for a scoped caller (an agent or
  // an account owner): how the agency's cut is divided is not theirs to see.
  // Gross and every fee figure go with them — a scoped caller reads net only,
  // because gross beside net gives away the platform fee by subtraction. For
  // them every money figure here, `aov` and `revenuePerLink` included, is on a
  // net basis.
  headline: {
    gross?: number;
    net: number;
    platformFee?: number;
    accountPayout?: number;
    agentPayout?: number;
    agencyKeep?: number;
    takeRatePct?: number;
    aov: number;
    paidCount: number;
    uniqueBuyers: number;
  };
  reversals: {
    count: number;
    valueReversed: number;
    feeCost?: number;
    ratePct: number;
    rateValuePct: number;
    byBearer?: { account: number; agency: number };
  };
  funnel: {
    created: number;
    paid: number;
    failed: number;
    expired: number;
    cancelled: number;
    conversionPct: number;
    revenuePerLink: number;
  };
  agents: Array<{
    agentId: string;
    name: string;
    revenue: number;
    agencyProfit: number;
    sales: number;
    linksCreated: number;
    conversionPct: number | null;
    aov: number;
  }>;
  /**
   * Sales split by account. An agent receives their own split, on a net
   * basis and without the payout columns; an account owner receives none.
   */
  accounts: Array<{
    accountId: string;
    name: string;
    revenue: number;
    sales: number;
    /** This account's share of the revenue in the table. */
    sharePct: number;
    linksCreated: number;
    /** Null when no link was created for this account in the window. */
    conversionPct: number | null;
    accountPayout?: number;
    agencyProfit?: number;
  }>;
  customers: {
    repeatRatePct: number;
    freq: number;
    concentration: { top1: number; top5: number; top10: number };
    categories: Array<{ category: string; revenue: number }>;
    newVsReturning: { newRev: number; retRev: number };
  };
  /** 7 rows (Sunday first) × 24 hours of revenue, on the caller's basis. */
  heatmap: number[][];
}

export interface AnalyticsQuery {
  /** ISO timestamps. */
  from: string;
  to: string;
  /** Agency roles may scope the report to one agent or one account. */
  agentId?: string;
  accountId?: string;
  /** The one currency to report in. */
  currency?: string;
}

export const analyticsApi = {
  report(query: AnalyticsQuery): Promise<AnalyticsReport> {
    const qs = new URLSearchParams({ from: query.from, to: query.to });
    if (query.agentId) qs.set('agentId', query.agentId);
    if (query.accountId) qs.set('accountId', query.accountId);
    if (query.currency) qs.set('currency', query.currency);
    return api.get<AnalyticsReport>(workspacePath(`/analytics?${qs.toString()}`));
  },
};
