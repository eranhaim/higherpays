import { api } from '../http';
import { workspacePath } from '../workspacePath';
import type { Page } from '../types';
import type { WorkspaceLabels } from '../types';
import type { LinkType, ReassignImpact, ReassignInput } from './links';
import { detectedTZ } from '../../business/timezone';

/** Mirrors PAYMENT_STATUS in the schema. */
export type PaymentStatus = 'pending' | 'paid' | 'failed' | 'refunded' | 'superseded';
export const PAYMENT_STATUSES: PaymentStatus[] = ['pending', 'paid', 'failed', 'refunded', 'superseded'];

export const PAYMENT_STATUS_LABELS: Record<PaymentStatus, string> = {
  pending: 'Waiting for payment',
  paid: 'Completed',
  failed: 'Failed',
  refunded: 'Refunded',
  superseded: 'Retried and paid',
};

export function paymentStatusLabel(payment: { status: PaymentStatus; needsDetails?: boolean }): string {
  return payment.needsDetails ? 'Waiting to fill details' : PAYMENT_STATUS_LABELS[payment.status];
}

export type MantaPayDeclineSource =
  | 'mantapay_webhook_signed'
  | 'mantapay_webhook'
  | 'mantapay_status'
  | 'stored_raw_payload'
  | 'derived_no_provider_text';

export function declineReasonLabel(reason: string | null | undefined): string {
  return reason || 'Unknown';
}

/** Money that was returned after a successful sale. */
export function isReversed(status: PaymentStatus): boolean {
  return status === 'refunded';
}

/**
 * The one money figure the server sent for a payment: gross for a caller who
 * sees the whole workspace, net for a scoped seat. The server never sends
 * both — together they are the platform fee by subtraction — so there is
 * nothing to choose between here. Null before a sale settles, when a scoped
 * seat has no net yet.
 */
export function visibleAmount(payment: Payment): number | null {
  return payment.amount ?? payment.amountAfterFees ?? null;
}

/** One checkout attempt. A reusable link has many. */
export interface Payment {
  id: string;
  /**
   * The gross sale price. Only sent to callers who see the whole workspace:
   * beside `amountAfterFees` it is the platform fee by subtraction.
   */
  amount?: number;
  currency: string;
  status: PaymentStatus;
  paymentMethod: string | null;
  providerPaymentId: string | null;
  providerTransactionId: string | null;
  occurredAt: string;
  accountId: string;
  account: string;
  agentId?: string | null;
  agent?: string | null;
  customerId: string | null;
  customer: string | null;
  customerTelegram: string | null;
  categoryId: string | null;
  category: string | null;
  linkId: string | null;
  linkReference: string | null;
  linkType: LinkType | null;
  reviewRequired: boolean;
  reviewReason: 'duplicate_single_use_charge' | null;
  /** The checkout fee charged to the customer, only sent to workspace-wide viewers. */
  checkoutFee?: number;
  /** Present only on failed MantaPay attempts. */
  declineCode?: string | null;
  declineReason?: string | null;
  declineCodeSource?: MantaPayDeclineSource | null;
  declineReasonSource?: MantaPayDeclineSource | null;
  archivedAt: string | null;
  /** Paid, but the agent has not yet said who paid and what for. */
  needsDetails: boolean;
  /**
   * The final ledger amount after all provider and platform fees. This is sent
   * to limited-scope users instead of the gross and the fee breakdown, and is
   * null until the sale settles.
   */
  amountAfterFees?: number | null;
  /** Only sent to callers who see the whole workspace. */
  platformFee?: number | null;
  /**
   * True while MantaPay has not reported the actual processing fee, so
   * `platformFee` and any net derived from it are the rate card's expectation.
   */
  feeIsEstimate?: boolean;
}

export interface PaymentFlowParty {
  name?: string | null;
  amount: number;
  percentage: number;
  base: number;
}

export interface PaymentFlowRate {
  percentage: number;
  base: number;
}

export interface PaymentFlow {
  paymentId: string;
  status: PaymentStatus;
  currency: string;
  linkReference: string | null;
  providerTransactionId: string | null;
  customerTotal: number;
  saleAmount: number;
  checkoutFee: number;
  settled: boolean;
  fees: {
    mdr: number;
    fixed: number;
    settlement: number;
    provider: number;
    providerSource: 'estimated' | 'actual';
    platform: number;
    higherPaysMargin: number;
  };
  rates: {
    mdr: PaymentFlowRate;
    settlement: PaymentFlowRate | null;
    higherPaysMargin: PaymentFlowRate;
  };
  distributable: number;
  distribution: {
    account: PaymentFlowParty;
    agent: PaymentFlowParty;
    agency: PaymentFlowParty;
  };
}

export interface PaymentsSummary {
  /** Only sent to callers with workspace-wide data access. */
  grossContent?: number;
  /** After payment fees and the reserve accruals in the selected range. */
  netRevenue?: number;
  /** Sent to limited-scope users instead of gross: the net revenue after all fees. */
  afterFees?: number;
  /** Only sent to callers with workspace-wide data access. */
  platformFees?: number;
  /** Only sent to HigherPays platform administrators. */
  netProfit?: number;
  /**
   * Workspace-wide access only. True when any matching sale still carries an
   * estimated provider fee, which makes `platformFees` and `netProfit`
   * estimates too.
   */
  feesEstimated?: boolean;
  /** Workspace-wide access only. Declined attempts; each one costs the decline fee. */
  declinedCount?: number;
  approvedPayments: number;
  attempts: number;
  approvalRate: number;
  detailsNeeded: number;
  refundedCount: number;
  refundedAmount: number;
  /** Only sent to HigherPays platform administrators. */
  checkoutFeeRevenue?: number;
  currency: string;
}

/**
 * What MantaPay holds back under the settlement terms, workspace-wide.
 * `releaseDays` 0 means no fixed schedule: held until a release is recorded.
 */
export interface ProviderReserve {
  pct: number;
  releaseDays: number;
  /** Net of the releases a platform admin recorded. */
  held: number;
  released: number;
  /** What the schedule releases in the next 30 days. */
  releasingSoon: number;
  source: 'settlements' | 'estimated';
  currency: string;
}

/** The agency-managed reserve, filtered to the selected payment date range. */
export interface RollingReserveSummary {
  enabled: boolean;
  reservePct: number;
  /** Balance as of the end of the selected date range. */
  held: number;
  /** Balance available to release now. */
  currentHeld: number;
  reserved: number;
  released: number;
  reversed: number;
  currency: string;
}

export const PROVIDER_FEE_SOURCE_LABELS: Record<PaymentFlow['fees']['providerSource'], string> = {
  estimated: 'Estimated',
  actual: 'Actual',
};

/** Mirrors PAYMENT_SORTS in backend/src/routes/payments.routes.js. */
export type PaymentSort = 'date' | 'amount' | 'status';

export interface ListPaymentsQuery {
  status?: string;
  accountId?: string;
  agentId?: string;
  customerId?: string;
  categoryId?: string;
  /** ISO instant, inclusive. A picker's day becomes one through `toInstantRange`. */
  from?: string;
  to?: string;
  /** Matches HigherPays Order, MantaPay transaction ID, customer, account, or agent. */
  q?: string;
  needsDetails?: boolean;
  minAmount?: string;
  maxAmount?: string;
  /** Available only to workspace-wide viewers. */
  minFee?: string;
  /** Available only to workspace-wide viewers. */
  maxFee?: string;
  sort?: PaymentSort;
  dir?: 'asc' | 'desc';
}

export interface PaymentFilterOptions {
  statuses: PaymentStatus[];
  accounts: { id: string; name: string }[];
  agents: { id: string; name: string }[];
  customers: { id: string; name: string }[];
  categories: { id: string; name: string }[];
}

/** The agent's completion: pick an existing customer or type a new one. */
/** Mirrors EXPORT_COLUMNS in backend/src/routes/payments.routes.js. */
export interface ExportColumn {
  key: string;
  label: string;
  /** Only offered to someone who sees the whole workspace. */
  feesOnly?: boolean;
}

export function getPaymentExportColumns(labels: WorkspaceLabels): ExportColumn[] {
  return [
  { key: 'date', label: 'Date' },
  { key: 'reference', label: 'HigherPays Order' },
  { key: 'providerTransaction', label: 'Provider Transaction ID' },
  { key: 'status', label: 'Status' },
  { key: 'gross', label: 'Gross Revenue', feesOnly: true },
  { key: 'fee', label: 'Platform Fee', feesOnly: true },
  { key: 'net', label: 'Net Revenue' },
  { key: 'currency', label: 'Currency' },
  { key: 'customer', label: 'Customer' },
  { key: 'telegram', label: 'Telegram' },
  { key: 'creator', label: labels.account },
  { key: 'agent', label: labels.agent },
  { key: 'category', label: 'Category' },
  ];
}

export interface ExportOptions {
  columns?: string[];
  /** Caps the rows written; omitted means everything that matches. */
  limit?: number;
}

export interface CompletePaymentInput {
  categoryId: string;
  customerId?: string;
  customer?: { name: string; telegramName?: string; email?: string };
}

export interface ReversalResult {
  ok: true;
  reversed: number;
  currency: string;
  fee: number;
  accountAdjustment: number;
  agentAdjustment: number;
  agencyAdjustment: number;
}

function filterParams(filters: ListPaymentsQuery): URLSearchParams {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(filters)) {
    if (v === undefined || v === '' || v === false) continue;
    qs.set(k, String(v));
  }
  return qs;
}

export const paymentsApi = {
  list(cursor: string | null = null, filters: ListPaymentsQuery = {}): Promise<Page<Payment>> {
    const qs = filterParams(filters);
    qs.set('limit', '50');
    if (cursor) qs.set('cursor', cursor);
    return api.get<Page<Payment>>(workspacePath(`/payments?${qs.toString()}`));
  },

  /** Totals are in one currency; pass the one to report in. */
  summary(filters: ListPaymentsQuery = {}, currency?: string) {
    const qs = filterParams(filters);
    if (currency) qs.set('currency', currency);
    return api.get<PaymentsSummary>(workspacePath(`/payments/summary?${qs.toString()}`));
  },

  filters: () => api.get<PaymentFilterOptions>(workspacePath('/payments/filters')),

  providerReserve(currency?: string) {
    const qs = new URLSearchParams();
    if (currency) qs.set('currency', currency);
    return api.get<ProviderReserve>(workspacePath(`/payments/provider-reserve?${qs.toString()}`));
  },

  rollingReserveSummary(filters: ListPaymentsQuery = {}, currency?: string) {
    const qs = filterParams(filters);
    if (currency) qs.set('currency', currency);
    return api.get<RollingReserveSummary>(workspacePath(`/payments/rolling-reserve?${qs.toString()}`));
  },

  releaseRollingReserve(input: { amount?: number; currency: string; note?: string }) {
    return api.post<{ amount: number; currency: string }>(workspacePath('/payments/rolling-reserve/release'), input);
  },

  /** The same filtered list, as a CSV download. */
  exportCsv(filters: ListPaymentsQuery = {}, options: ExportOptions = {}) {
    const qs = filterParams(filters);
    if (options.columns?.length) qs.set('columns', options.columns.join(','));
    if (options.limit) qs.set('limit', String(options.limit));
    // The date filter picks whole days in the browser's zone; the file's dates must too.
    qs.set('tz', detectedTZ());
    return api.download(workspacePath(`/payments/export?${qs.toString()}`), 'payments.csv');
  },

  get: (id: string) => api.get<Payment>(workspacePath(`/payments/${id}`)),

  complete: (id: string, input: CompletePaymentInput) =>
    api.patch<Payment>(workspacePath(`/payments/${id}/details`), input),

  /** Records a refund already issued in the provider dashboard. */
  refund: (id: string) => api.post<ReversalResult>(workspacePath(`/payments/${id}/refund`), {}),

  chargeback: (id: string) => api.post<ReversalResult>(workspacePath(`/payments/${id}/chargeback`), {}),

  /** Keeps a duplicate single-use charge as its own sale instead of refunding it. */
  countDuplicate: (id: string) => api.post<Payment>(workspacePath(`/payments/${id}/count-duplicate`), {}),

  archive: (id: string) => api.post<Payment>(workspacePath(`/payments/${id}/archive`), {}),

  reactivate: (id: string) => api.post<Payment>(workspacePath(`/payments/${id}/reactivate`), {}),

  /** What reassigning this payment would move, read before confirming it. */
  impact: (id: string) => api.get<ReassignImpact>(workspacePath(`/payments/${id}/impact`)),

  /** The platform-only waterfall explaining how a payment was distributed. */
  flow: (id: string) => api.get<PaymentFlow>(workspacePath(`/payments/${id}/flow`)),

  reassign: (id: string, input: ReassignInput) =>
    api.patch<Payment>(workspacePath(`/payments/${id}/attribution`), input),
};
