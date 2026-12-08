import { api } from '../http';
import type { AuthUser, AuthWorkspace } from '../types';

/**
 * The HigherPays operator tier, above every workspace. These calls cross
 * agencies, so each one skips the workspace header. Access comes from
 * `users.is_platform_admin`, not from a workspace role.
 */

export interface PlatformWorkspace {
  id: string;
  name: string;
  currency: string;
  status: string;
  merchantId: string | null;
  createdAt: string;
  accounts: number;
  agents: number;
  members: number;
  paidPayments: number;
  grossVolume: number;
  lastActivity: string | null;
  blendedRatePct: number;
  pspRatePct: number;
  settlementPct: number;
  marginRatePct: number;
  pspFixedFee: number;
  checkoutFee: number;
}

export interface PlatformOverview {
  counts: { workspaces: number; workspaces_active: number; accounts: number; agents: number; users: number };
  /** One row per currency: agencies trade in different currencies, so no total spans them. */
  moneyByCurrency: Array<{ currency: string; gross: number; psp_fees: number; platform_fees: number; higherpays_margin: number; sales: number }>;
  supportedCurrencies: string[];
}

/** The whole onboarding of an agency in one request. */
export interface OnboardAgencyInput {
  name: string;
  currency: string;
  merchantId?: string;
  adminEmail: string;
  /** When set, the first admin can sign in at once with this password and no invite is sent. */
  adminPassword?: string;
  pspRatePct: number;
  settlementPct: number;
  marginRatePct: number;
  pspFixedFee: number;
  /** Paid by the customer at checkout, on top of the price. Ours, not theirs. */
  checkoutFee: number;
}

/** One versioned rate row: what the agency pays on every sale. */
export interface PlatformFeeRate {
  pspRatePct: number;
  settlementPct: number;
  marginRatePct: number;
  pspFixedFee: number;
  /** Paid by the customer at checkout, on top of the price. Ours, not theirs. */
  checkoutFee: number;
  effectiveFrom?: string;
}

/** The reversal fees and the rolling reserve, also versioned. */
export interface SettlementFee {
  chargebackFee: number;
  refundFee: number;
  declineFee: number;
  settlementFeePct: number;
  settlementFeeFlat: number;
  reservePct: number;
  reserveReleaseDays: number;
}

export interface PlatformWorkspaceDetail {
  id: string;
  name: string;
  currency: string;
  currencyChangeAllowed: boolean;
  /** Newest first; the first row is what the agency pays today. */
  feeHistory: PlatformFeeRate[];
  settlementFee: SettlementFee | null;
}

export interface ImpersonationTarget {
  workspaceId: string;
  workspaceName: string;
  userId: string;
  fullName: string;
  email: string;
  role: string;
  roleName: string;
}

export interface ImpersonationSession {
  accessToken: string;
  expiresAt: string;
  user: AuthUser;
  workspace: AuthWorkspace;
}

export interface PlatformUser {
  id: string;
  fullName: string;
  email: string;
  isPlatformAdmin: boolean;
  twoFactorEnabled: boolean;
  lastLoginAt: string | null;
  memberships: Array<{ workspaceId: string; workspaceName: string; role: string; status: string }>;
}

/** A full database dump in the backup bucket. */
export interface PlatformBackup {
  name: string;
  size: number;
  createdAt: string;
}

const opts = { skipWorkspace: true };

export const platformApi = {
  /** 403 if the caller is not a platform admin. */
  me: () => api.get<{ isPlatformAdmin: true }>('/platform/me', opts),

  // Postgres aggregates arrive as strings; the page does arithmetic on them.
  async overview(): Promise<PlatformOverview> {
    const raw = await api.get<{
      counts: Record<string, string | number>;
      moneyByCurrency?: Array<Record<string, string | number>>;
      supportedCurrencies?: string[];
    }>('/platform/overview', opts);
    const num = (o: Record<string, string | number>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Number(v)]));
    return {
      counts: num(raw.counts) as PlatformOverview['counts'],
      moneyByCurrency: (raw.moneyByCurrency ?? []).map((row) => ({ ...num(row), currency: String(row.currency) })) as PlatformOverview['moneyByCurrency'],
      supportedCurrencies: raw.supportedCurrencies ?? ['EUR', 'USD', 'GBP'],
    };
  },

  async listWorkspaces(): Promise<PlatformWorkspace[]> {
    const raw = await api.get<{ workspaces: PlatformWorkspace[] }>('/platform/workspaces', opts);
    return raw.workspaces;
  },

  async listUsers(): Promise<PlatformUser[]> {
    const raw = await api.get<{ users: PlatformUser[] }>('/platform/users', opts);
    return raw.users;
  },

  setPlatformAdmin: (id: string, isPlatformAdmin: boolean) =>
    api.patch<{ id: string; email: string; isPlatformAdmin: boolean }>(`/platform/users/${id}/platform-admin`, { isPlatformAdmin }, opts),

  onboardAgency: (input: OnboardAgencyInput) =>
    api.post<{ workspaceId: string; name: string; webhookEndpointId: string; blendedRatePct: number }>('/platform/agencies', input, opts),

  setStatus: (id: string, status: 'active' | 'suspended') =>
    api.patch<{ id: string; name: string; status: string }>(`/platform/workspaces/${id}/status`, { status }, opts),

  getWorkspace: (id: string) => api.get<PlatformWorkspaceDetail>(`/platform/workspaces/${id}`, opts),

  setCurrency: (id: string, currency: string) =>
    api.patch<{ id: string; currency: string; changed: boolean }>(`/platform/workspaces/${id}/currency`, { currency }, opts),

  /** A new versioned rate row; the history is kept server-side. */
  setPlatformFee: (id: string, input: PlatformFeeRate) =>
    api.put<{ blendedRatePct: number }>(`/platform/workspaces/${id}/platform-fee`, { ...input, feeModel: 'flat' }, opts),

  setSettlementFee: (id: string, input: SettlementFee) =>
    api.put<SettlementFee>(`/platform/workspaces/${id}/settlement-fee`, input, opts),

  async listImpersonationTargets(workspaceId?: string): Promise<ImpersonationTarget[]> {
    const query = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : '';
    const raw = await api.get<{ targets: ImpersonationTarget[] }>(`/platform/impersonation/targets${query}`, opts);
    return raw.targets;
  },

  startImpersonation: (workspaceId: string, userId: string) =>
    api.post<ImpersonationSession>('/platform/impersonation/start', { workspaceId, userId }, opts),

  stopImpersonation: () =>
    api.post<void>('/platform/impersonation/stop', undefined, opts),

  releaseReserve: (workspaceId: string, amount: number, currency: string, note?: string) =>
    api.post<{ id: string; amount: number; currency: string; note: string | null; releasedAt: string }>(
      `/platform/workspaces/${workspaceId}/reserve-release`, { amount, currency, note }, opts),

  listReserveReleases: (workspaceId: string) =>
    api.get<Array<{ id: string; amount: number; currency: string; note: string | null; releasedBy: string; releasedAt: string }>>(
      `/platform/workspaces/${workspaceId}/reserve-releases`, opts),

  listBackups: () =>
    api.get<{ backups: PlatformBackup[] }>('/platform/backups', opts),

  /** A link that downloads the dump straight from storage for 10 minutes. */
  backupDownloadUrl: (name: string) =>
    api.get<{ url: string }>(`/platform/backups/${encodeURIComponent(name)}/download`, opts),
};
