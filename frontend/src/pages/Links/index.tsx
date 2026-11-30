import { Fragment, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useDebounced } from '../../hooks/useDebounced';
import { useCan } from '../../hooks/usePermission';
import { useCurrentSession } from '../../hooks/useCurrentSession';
import { useRateCard } from '../../hooks/useRateCard';
import { useReportingCurrency } from '../../hooks/useReportingCurrency';
import { feeBreakdown } from '../../business/feeBreakdown';
import { formatMoney, toInstantRange } from '../../lib/format';
import Modal from '../../components/Modal';
import ReassignFields from '../../components/ReassignFields';
import CompletePaymentModal from '../../components/CompletePaymentModal';
import { toast } from '../../lib/toast';
import {
  PageHeader, StatCard, StatGrid, Money, Pill, DateCell, CopyButton, DetailRow, Select,
  DataTable, FilterBar, DateRangePicker, CurrencyPicker, ViewPicker, RowViewButton,
  type Column, type DateRange, type SortState,
} from '../../components/ui';
import { useViewLayout, orderBy } from '../../hooks/useViewLayout';
import {
  LINK_TYPES, LINK_TYPE_LABELS, LINK_STATUSES, LINK_STATUS_LABELS,
  PROVIDER_ATTEMPT_STATUS_LABELS, isShareable,
  type PaymentLink, type LinkEventType, type LinkStatus, type LinkType, type LinkSort, type ProviderAttemptStatus,
  type Payment,
} from '../../api/endpoints';
import { findPaymentNeedingDetails, useLinkDetail, useLinksData } from './useLinksData';
import { DEFAULT_FILTERS, hasActiveFilters, rangeIsInverted, type LinksFilters } from './filters';

const STATUS_TONE: Record<LinkStatus, 'ok' | 'no' | 'warn' | 'info' | 'muted'> = {
  // An open link is informational, not successful. Green is reserved for a
  // completed payment so the two states cannot be confused at a glance.
  active: 'info',
  pending: 'warn',
  done: 'ok',
  expired: 'muted',
  cancelled: 'muted',
  refunded: 'no',
};

const PROVIDER_STATUS_TONE: Record<ProviderAttemptStatus, 'ok' | 'no' | 'warn'> = {
  approved: 'ok',
  pending: 'warn',
  declined: 'no',
};

const EVENT_LABELS: Record<LinkEventType, string> = {
  created: 'Created',
  opened: 'Checkout opened',
  checkout_initiated: 'Checkout initiated',
  checkout_redirected: 'Redirect produced',
  provider_pending: 'Provider pending',
  provider_approved: 'Provider approved',
  provider_declined: 'Provider declined',
  details_completed: 'Details completed',
  cancelled: 'Cancelled',
  expired: 'Expired',
  refunded: 'Refunded',
  chargeback: 'Chargeback',
};

export default function LinksPage() {
  const can = useCan();
  const { user, role, labels, isImpersonating } = useCurrentSession();
  const isPlatformAdmin = Boolean(user?.isPlatformAdmin) && !isImpersonating;
  const isWorkspaceAdmin = role === 'workspace_owner' || role === 'workspace_admin';
  const { rateCard } = useRateCard();
  const { currency: reportingCurrency, currencies: knownCurrencies } = useReportingCurrency();
  const allowedCurrencies = knownCurrencies.filter((c) => c.enabled);
  // The currency a new link is priced in. Only checkout-supported ones can be chosen.
  const [linkCurrency, setLinkCurrency] = useState(reportingCurrency);
  const formatLinkMoney = (n: number) => formatMoney(n, linkCurrency);
  const canCreate = can('links.create');
  const canArchive = can('archive.manage');
  const canComplete = can('payments.complete');
  const canReassign = can('revenue.manage');
  const [params] = useSearchParams();
  const [filters, setFilters] = useState<LinksFilters>(() => ({
    ...DEFAULT_FILTERS,
    search: params.get('q') ?? '',
  }));

  const [sort, setSort] = useState<SortState>({ key: 'created', dir: 'desc' });
  // A fresh column starts at its most useful end: newest, largest, first status.
  const toggleSort = (key: string) =>
    setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'desc' }));

  // Sent to the server, not applied to the loaded page: the list is paginated.
  // The typed boxes are debounced so a keystroke — or a nudge of the amount
  // spinner — doesn't refetch the whole page.
  const search = useDebounced(filters.search, 300);
  const min = useDebounced(filters.min, 300);
  const max = useDebounced(filters.max, 300);
  const query = useMemo(() => ({
    status: filters.status || undefined,
    type: filters.type || undefined,
    min: min || undefined,
    max: max || undefined,
    ...toInstantRange({ from: filters.from, to: filters.to }),
    q: search.trim() || undefined,
    accountId: filters.accountId || undefined,
    showArchived: filters.showArchived || undefined,
    sort: sort.key as LinkSort,
    dir: sort.dir,
  }), [filters.status, filters.type, min, max, filters.from, filters.to, filters.accountId, filters.showArchived, search, sort]);

  const {
    links, summary, accounts, linkLimits, isLoading, isError, isSummaryLoading, isSummaryError, hasMore, isLoadingMore, loadMore,
    createLink, cancelLink, deleteCancelledLink, updateNote, setArchived, reassignLink,
  } = useLinksData(query);
  const [createOpen, setCreateOpen] = useState(false);
  const [accountId, setAccountId] = useState('');
  const [type, setType] = useState<LinkType>('single_use');
  const [noExpiry, setNoExpiry] = useState(false);
  const [expiryAmount, setExpiryAmount] = useState('48');
  const [expiryUnit, setExpiryUnit] = useState<'hours' | 'days'>('hours');
  const [amountText, setAmountText] = useState('');
  const [description, setDescription] = useState('');
  const [isCreating, setIsCreating] = useState(false);
  const [createdUrl, setCreatedUrl] = useState<string | null>(null);
  const [detail, setDetail] = useState<PaymentLink | null>(null);
  const detailQuery = useLinkDetail(detail?.id ?? null);
  const detailData = detailQuery.data ?? detail;
  const [detailNote, setDetailNote] = useState('');
  const [isSavingNote, setIsSavingNote] = useState(false);
  const [cancelling, setCancelling] = useState<PaymentLink | null>(null);
  const [isCancelling, setIsCancelling] = useState(false);
  const [deleting, setDeleting] = useState<PaymentLink | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [completing, setCompleting] = useState<Payment | null>(null);
  const [findingDetailsFor, setFindingDetailsFor] = useState<string | null>(null);

  // Filling in a payment's details used to mean navigating to Payments with a
  // search term pre-applied, which left the agent on a filtered page they did
  // not ask for. The link knows its reference, so look the payment up here and
  // open the same dialog in place.
  const openFillDetails = async (link: PaymentLink) => {
    setFindingDetailsFor(link.id);
    try {
      const payment = await findPaymentNeedingDetails(link.referenceId);
      if (!payment) { toast('This link has no payment waiting for details.'); return; }
      setCompleting(payment);
    } catch {
      toast("Couldn't open the payment for this link. Try again.");
    } finally {
      setFindingDetailsFor(null);
    }
  };

  const conversion = summary?.totalLinks ? Math.round((summary.paidLinks / summary.totalLinks) * 100) : 0;
  const statsUnknown = isSummaryLoading || isSummaryError || !summary;

  const range: DateRange = { from: filters.from, to: filters.to };
  const setRange = (r: DateRange) => setFilters((f) => ({ ...f, ...r }));

  const statCards = [
    { key: 'links', label: 'Links', card: <StatCard isUnknown={statsUnknown} label="Links" value={summary?.totalLinks ?? 0} sub="Matching links" /> },
    { key: 'paid', label: 'Paid links', card: <StatCard isUnknown={statsUnknown} label="Paid links" value={summary?.paidLinks ?? 0} sub={`${conversion}% conversion`} /> },
    { key: 'payments', label: 'Successful payments', card: <StatCard isUnknown={statsUnknown} label="Successful payments" value={summary?.successfulPayments ?? 0} sub="Reusable payments count separately" /> },
    // Gross is agency-only: beside net it gives away the platform fee.
    ...(can('data.view_all') ? [{ key: 'gross', label: 'Gross sales', card: <StatCard isUnknown={statsUnknown} label="Gross sales" value={<Money amount={summary?.grossSales ?? 0} currency={summary?.currency} direction="in" />} sub="Content sales" /> }] : []),
    { key: 'net', label: 'Net revenue', card: <StatCard isUnknown={statsUnknown} label="Net revenue" value={<Money amount={summary?.netAfterFees ?? 0} currency={summary?.currency} direction="in" emphasis />} sub="Revenue after all fees" /> },
  ];
  const statsView = useViewLayout('links.stats', statCards);

  const activeAccounts = accounts.filter((a) => a.status === 'active');
  // A paused creator can still take over past money; an archived one cannot.
  const reassignableAccounts = accounts.filter((a) => a.status !== 'archived');
  const inverted = rangeIsInverted(filters);

  const minAmount = linkLimits?.minLinkAmount ?? linkLimits?.providerMinimum ?? 0;
  const maxAmount = linkLimits?.maxLinkAmount ?? null;
  const amount = parseFloat(amountText) || 0;
  const belowMin = amount > 0 && amount < minAmount;
  const aboveMax = maxAmount != null && amount > maxAmount;
  const fees = amount > 0 && !belowMin && !aboveMax ? feeBreakdown(amount, rateCard) : null;

  const openCreate = () => {
    setAccountId(activeAccounts[0]?.id ?? '');
    setLinkCurrency(allowedCurrencies.find((c) => c.currency === reportingCurrency && c.checkoutSupported)?.currency
      ?? allowedCurrencies.find((c) => c.checkoutSupported)?.currency ?? reportingCurrency);
    setType('single_use');
    setNoExpiry(false);
    setExpiryAmount(String(Math.max(1, Math.round((linkLimits?.linkTtlMinutes ?? 48 * 60) / 60))));
    setExpiryUnit('hours');
    setAmountText('');
    setDescription('');
    setCreatedUrl(null);
    setCreateOpen(true);
  };

  const closeCreate = () => {
    setCreateOpen(false);
    setCreatedUrl(null);
  };

  const submitCreate = async () => {
    if (!accountId) { toast(`Pick a ${labels.account.toLowerCase()}.`); return; }
    if (!(amount >= minAmount)) { toast(`Minimum link amount is ${formatLinkMoney(minAmount)}.`); return; }
    if (aboveMax) { toast(`Maximum link amount is ${formatLinkMoney(maxAmount ?? 0)}.`); return; }
    let expiresInMinutes: number | undefined;
    if (type === 'single_use' && !noExpiry) {
      const n = Number(expiryAmount);
      const max = expiryUnit === 'days' ? 366 : 366 * 24;
      if (!Number.isInteger(n) || n < 1 || n > max) {
        toast(expiryUnit === 'days'
          ? 'Expiry must be a whole number of days, up to 366.'
          : 'Expiry must be a whole number of hours, up to a year.');
        return;
      }
      expiresInMinutes = expiryUnit === 'days' ? n * 24 * 60 : n * 60;
    }
    setIsCreating(true);
    try {
      const created = await createLink({
        accountId, type, amount, currency: linkCurrency,
        description: description.trim() || undefined,
        noExpiry: type === 'single_use' ? noExpiry : undefined,
        expiresInMinutes,
      });
      setCreatedUrl(created.checkoutUrl);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not create the link.');
    } finally {
      setIsCreating(false);
    }
  };

  const openDetail = (link: PaymentLink) => {
    setDetail(link);
    setDetailNote(link.description ?? '');
  };

  const saveNote = async () => {
    if (!detailData) return;
    setIsSavingNote(true);
    try {
      await updateNote(detailData.id, detailNote);
      toast('Internal note saved.');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not save the note.');
    } finally {
      setIsSavingNote(false);
    }
  };

  const changeArchived = async (link: PaymentLink, archived: boolean) => {
    try {
      await setArchived(link.id, archived);
      setDetail(null);
      toast(archived ? 'Link archived.' : 'Link restored.');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not update the link.');
    }
  };

  const confirmCancel = async (l: PaymentLink) => {
    setIsCancelling(true);
    try {
      await cancelLink(l.id);
      setCancelling(null);
      setDetail(null);
      toast('Link cancelled.');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not cancel the link.');
    } finally {
      setIsCancelling(false);
    }
  };

  const confirmDelete = async (l: PaymentLink) => {
    setIsDeleting(true);
    try {
      await deleteCancelledLink(l.id);
      setDeleting(null);
      setDetail(null);
      toast('Cancelled link deleted.');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not delete the link.');
    } finally {
      setIsDeleting(false);
    }
  };

  const columns: Column<PaymentLink>[] = [
    {
      key: 'ref', header: 'HigherPays Order', render: (l) => (
        <div>
          <span className="ref" title={l.referenceId}>{l.referenceId}</span>
          {l.archivedAt && <div className="sub">Archived</div>}
        </div>
      ),
    },
    { key: 'type', header: 'Type', render: (l) => <Pill>{LINK_TYPE_LABELS[l.type]}</Pill> },
    { key: 'account', header: labels.account, render: (l) => l.account },
    { key: 'agent', header: labels.agent, render: (l) => l.agent ?? '—' },
    {
      key: 'amount', header: 'Amount', sortKey: 'amount',
      render: (l) => l.amount == null ? '—' : <Money amount={l.amount} currency={l.currency} />,
    },
    {
      key: 'status', header: 'Status', sortKey: 'status',
      render: (l) => l.type === 'reusable'
        ? <span>{l.approvedCount ?? 0} {(l.approvedCount ?? 0) === 1 ? 'payment' : 'payments'}</span>
        : <Pill tone={STATUS_TONE[l.status]}>{LINK_STATUS_LABELS[l.status]}</Pill>,
    },
    { key: 'created', header: 'Created', sortKey: 'created', render: (l) => <DateCell ts={l.createdAt} /> },
  ];

  const columnsView = useViewLayout('links.columns', columns.map((c) => ({ key: c.key, label: c.header })));
  const shownColumns: Column<PaymentLink>[] = [
    // The explicit way to open a link's detail dialog, always first and never
    // hidden or reordered.
    {
      key: 'view', header: 'View', hideHeader: true, width: 44,
      render: (l: PaymentLink) => <RowViewButton onClick={() => openDetail(l)} />,
    },
    ...orderBy(columns, columnsView.visibleKeys),
    // The actions cell is a control, not data: it is never hidden or moved.
    {
      key: 'actions', header: 'Actions', hideHeader: true, align: 'right',
      render: (l: PaymentLink) => (
        <div className="cell-actions">
          {isShareable(l.status) && l.checkoutUrl && <CopyButton value={l.checkoutUrl} label="Copy" small />}
          {isShareable(l.status) && canCreate && <button className="btn ghost small" onClick={() => setCancelling(l)}>Cancel</button>}
          {l.status === 'pending' && canComplete && (
            <button className="btn ghost small" disabled={findingDetailsFor === l.id} onClick={() => void openFillDetails(l)}>
              {findingDetailsFor === l.id ? 'Opening…' : 'Fill details'}
            </button>
          )}
        </div>
      ),
    },
  ];

  return (
    <div>
      <PageHeader
        title="Payment links"
        actions={
          <>
            <ViewPicker
              label="Customise view"
              sections={[
                { label: 'Cards', view: statsView },
                { label: 'Columns', view: columnsView },
              ]}
            />
            {canCreate && <button className="btn" onClick={openCreate}>New link</button>}
          </>
        }
      />

      {(isError || isSummaryError) && (
        <div className="warnbar" role="alert">
          Couldn't load all payment-link data. Reload to try again.
        </div>
      )}
      {inverted && (
        <div className="warnbar" role="alert">
          The maximum amount is below the minimum, so nothing can match. Swap them or clear one.
        </div>
      )}

      <StatGrid>
        {orderBy(statCards, statsView.visibleKeys).map((c) => <Fragment key={c.key}>{c.card}</Fragment>)}
      </StatGrid>
      <FilterBar>
        <CurrencyPicker />
        <input type="search" className="search-input" aria-label="Search links" placeholder="Search HigherPays Order, provider ID, agent"
          value={filters.search} onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))} />
        <Select label="Type" hideLabel value={filters.type} onChange={(v) => setFilters((f) => ({ ...f, type: v as LinksFilters['type'] }))}>
          <option value="">All types</option>
          {LINK_TYPES.map((t) => <option key={t} value={t}>{LINK_TYPE_LABELS[t]}</option>)}
        </Select>
        <Select label="Status" hideLabel value={filters.status} onChange={(v) => setFilters((f) => ({ ...f, status: v as LinksFilters['status'] }))}>
          <option value="">All statuses</option>
          {LINK_STATUSES.map((status) => <option key={status} value={status}>{LINK_STATUS_LABELS[status]}</option>)}
        </Select>
        <Select label={labels.account} hideLabel value={filters.accountId} onChange={(v) => setFilters((f) => ({ ...f, accountId: v }))}>
          <option value="">All {labels.accounts.toLowerCase()}</option>
          {accounts.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
        </Select>
        <DateRangePicker value={range} onChange={setRange} />
        <div className="field-row">
          <input type="number" className="amount-input" aria-label="Minimum amount" placeholder="Min amount" value={filters.min}
            aria-invalid={inverted || undefined} onChange={(e) => setFilters((f) => ({ ...f, min: e.target.value }))} />
          <input type="number" className="amount-input" aria-label="Maximum amount" placeholder="Max amount" value={filters.max}
            aria-invalid={inverted || undefined} onChange={(e) => setFilters((f) => ({ ...f, max: e.target.value }))} />
        </div>
        <label className="check-row">
          <input type="checkbox" checked={filters.showArchived}
            onChange={(e) => setFilters((f) => ({ ...f, showArchived: e.target.checked }))} />
          <span>Show archived</span>
        </label>
        <button className="btn ghost" onClick={() => setFilters(DEFAULT_FILTERS)}>Clear filters</button>
      </FilterBar>

      <DataTable
        columns={shownColumns}
        rows={links}
        rowKey={(l) => l.id}
        onRowClick={openDetail}
        mobileSummary={(l) => (
          <div className="mobile-data-card-summary">
            <div className="mobile-data-card-amount">
              {l.amount == null ? '—' : <Money amount={l.amount} currency={l.currency} />}
            </div>
            <div className="mobile-data-card-status">
              <Pill tone={STATUS_TONE[l.status]}>{LINK_STATUS_LABELS[l.status]}</Pill>
            </div>
            <div className="mobile-data-card-creator">{labels.account}: {l.account}</div>
            <div className="mobile-card-actions">
              <RowViewButton onClick={() => openDetail(l)} label={`View ${l.referenceId}`} />
            </div>
          </div>
        )}
        sort={sort}
        onSort={toggleSort}
        isLoading={isLoading}
        emptyTitle={isError ? "Couldn't load payment links." : 'No links match these filters.'}
        emptyHint={isError ? 'Try again in a moment.' : canCreate ? 'Create one from the header.' : `Ask a ${labels.agent.toLowerCase()} to create one.`}
        footer={
          <span className="table-foot-row">
            {hasActiveFilters(filters) ? 'Matching links' : 'All links'}: {links.length} loaded
            {hasMore && (
              <button className="btn ghost small" onClick={loadMore} disabled={isLoadingMore}>
                {isLoadingMore ? 'Loading…' : 'Load more'}
              </button>
            )}
          </span>
        }
      />

      <Modal open={detail !== null && cancelling === null && completing === null} onClose={() => setDetail(null)} title="Payment link">
        {detailQuery.isError && <div className="warnbar" role="alert">Couldn't load the full link history. Try again.</div>}
        {detailData && (
          <>
            <div className="modal-topline">
              <Pill tone={STATUS_TONE[detailData.status]}>{LINK_STATUS_LABELS[detailData.status]}</Pill>
              {detailData.archivedAt && <Pill tone="muted">Archived</Pill>}
            </div>
            <DetailRow label="HigherPays Order"><span className="ref">{detailData.referenceId}</span></DetailRow>
            <DetailRow label="Type">{LINK_TYPE_LABELS[detailData.type]}</DetailRow>
            {canReassign && detailData.status !== 'refunded' ? (
              <ReassignFields
                key={detailData.id}
                kind="link"
                id={detailData.id}
                accountId={detailData.accountId}
                agentId={detailData.agentId}
                accounts={reassignableAccounts}
                onSave={async (input) => {
                  await reassignLink(detailData.id, input);
                  setDetail(null);
                  toast('Link reassigned.');
                }}
              />
            ) : (
              <>
                <DetailRow label={labels.account}>{detailData.account}</DetailRow>
                <DetailRow label={labels.agent}>{detailData.agent ?? '—'}</DetailRow>
              </>
            )}
            <DetailRow label="Amount">{detailData.amount == null ? '—' : <Money amount={detailData.amount} currency={detailData.currency} emphasis />}</DetailRow>
            <DetailRow label="Created"><DateCell ts={detailData.createdAt} /></DetailRow>
            {detailData.type === 'single_use' && (
              <DetailRow label="Expires">{detailData.expiresAt ? <DateCell ts={detailData.expiresAt} /> : 'No expiry'}</DetailRow>
            )}
            {detailData.paidAt && <DetailRow label="Paid"><DateCell ts={detailData.paidAt} /></DetailRow>}
            {detailQuery.data && (
              <>
                <DetailRow label="Checkout opens">{detailQuery.data.openCount}</DetailRow>
                <DetailRow label="First opened"><DateCell ts={detailQuery.data.firstOpenedAt} /></DetailRow>
                <DetailRow label="Last opened"><DateCell ts={detailQuery.data.lastOpenedAt} /></DetailRow>
              </>
            )}
            {detailData.providerOutcome && (
              <>
                <DetailRow label="Provider outcome">
                  <Pill tone={PROVIDER_STATUS_TONE[detailData.providerOutcome.status]}>
                    {PROVIDER_ATTEMPT_STATUS_LABELS[detailData.providerOutcome.status]}
                  </Pill>
                </DetailRow>
                <DetailRow label="Provider transaction ID">{detailData.providerOutcome.transactionId ?? '—'}</DetailRow>
                <DetailRow label="Provider reply">
                  {[detailData.providerOutcome.replyCode, detailData.providerOutcome.replyDescription].filter(Boolean).join(' · ') || '—'}
                </DetailRow>
                <DetailRow label="Provider outcome time"><DateCell ts={detailData.providerOutcome.occurredAt} /></DetailRow>
              </>
            )}
            <div className="field">
              <label htmlFor="detail-note">Internal note</label>
              <textarea id="detail-note" value={detailNote} readOnly={!canCreate} onChange={(e) => setDetailNote(e.target.value)} />
              {canCreate && <button className="btn ghost small" onClick={saveNote} disabled={isSavingNote}>{isSavingNote ? 'Saving…' : 'Save note'}</button>}
            </div>
            {detailQuery.data && (
              <div className="field">
                <div className="field-label">Timeline</div>
                <div className="timeline">
                  {detailQuery.data.events.map((event, index) => (
                    <div className="timeline-row" key={`${event.type}-${event.occurredAt}-${index}`}>
                      <span>{EVENT_LABELS[event.type]}</span>
                      <DateCell ts={event.occurredAt} />
                    </div>
                  ))}
                </div>
                <p className="sub">This shows activity visible to HigherPays. Internal actions inside CentroBill are not available.</p>
              </div>
            )}
            {isShareable(detailData.status) && detailData.checkoutUrl && (
              <div className="field">
                <label htmlFor="detail-url">Checkout URL</label>
                <div className="field-row">
                  <input id="detail-url" type="text" readOnly value={detailData.checkoutUrl} onFocus={(e) => e.target.select()} />
                  <CopyButton value={detailData.checkoutUrl} />
                </div>
              </div>
            )}
            {detailData.status === 'pending' && (
              <div className="callout">
                <p className="sub">The customer has paid. The payment needs its details — who paid and what for — before it counts as revenue.</p>
              </div>
            )}
            <div className="modal-actions">
              {detailData.status === 'pending' && canComplete && (
                <button className="btn" disabled={findingDetailsFor === detailData.id} onClick={() => void openFillDetails(detailData)}>
                  {findingDetailsFor === detailData.id ? 'Opening…' : 'Fill details'}
                </button>
              )}
              {isShareable(detailData.status) && canCreate && (
                <button className="btn danger" onClick={() => setCancelling(detailData)}>Cancel link</button>
              )}
              {detailData.status === 'cancelled' && canCreate && (
                <button className="btn danger" onClick={() => setDeleting(detailData)}>Delete link</button>
              )}
              {canArchive && (detailData.archivedAt
                ? <button className="btn ghost" onClick={() => changeArchived(detailData, false)}>Restore link</button>
                : <button className="btn ghost" onClick={() => changeArchived(detailData, true)}>Archive link</button>)}
              <span className="spacer" />
              <button className="btn ghost" onClick={() => setDetail(null)}>Close</button>
            </div>
          </>
        )}
      </Modal>

      {/* One dialog, two states. Creating a link used to close this and open a
          second dialog just to show the URL; the job finishes where it started. */}
      <Modal open={createOpen} onClose={closeCreate} title={createdUrl ? 'Link ready' : 'New payment link'}>
        {createdUrl ? (
          <>
            <div className="field">
              <label htmlFor="created-url">Checkout URL</label>
              <input id="created-url" type="text" readOnly value={createdUrl} onFocus={(e) => e.target.select()} />
              <p className="sub">Send it to the customer through whichever channel you use.</p>
            </div>
            <div className="modal-actions">
              <button className="btn ghost" onClick={closeCreate}>Done</button>
              <CopyButton value={createdUrl} label="Copy link" primary />
            </div>
          </>
        ) : (
          <>
        <Select id="link-account" label={labels.account} value={accountId} onChange={setAccountId}>
          {activeAccounts.length === 0 && <option value="">No active {labels.accounts.toLowerCase()}</option>}
          {activeAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
        </Select>
        <Select id="link-type" label="Type" value={type} onChange={(v) => setType(v as LinkType)}
          hint={type === 'single_use'
            ? 'Closes on the first payment.'
            : 'Stays open through any number of payments until you cancel it.'}>
          {LINK_TYPES
            .filter((t) => t !== 'reusable' || linkLimits?.reusableLinksEnabled !== false)
            .map((t) => <option key={t} value={t}>{LINK_TYPE_LABELS[t]}</option>)}
        </Select>
        {type === 'single_use' && (
          <div className="field">
            <label htmlFor="link-expiry">Expires after</label>
            <div className="field-row">
              <input id="link-expiry" type="number" min={1} step={1} inputMode="numeric"
                disabled={noExpiry} value={expiryAmount} onChange={(e) => setExpiryAmount(e.target.value)} />
              <select id="link-expiry-unit" className="unit" aria-label="Expiry unit"
                disabled={noExpiry} value={expiryUnit} onChange={(e) => setExpiryUnit(e.target.value as 'hours' | 'days')}>
                <option value="hours">hours</option>
                <option value="days">days</option>
              </select>
            </div>
            <p className="sub">
              {noExpiry
                ? 'This link stays open until it is paid or cancelled.'
                : 'If nobody pays in this time, the checkout URL stops working.'}
            </p>
          </div>
        )}
        {type === 'single_use' && (
          <label className="check-row">
            <input type="checkbox" checked={noExpiry} onChange={(e) => setNoExpiry(e.target.checked)} />
            <span>No expiry — keep this link open until it is paid or cancelled.</span>
          </label>
        )}
        {allowedCurrencies.length > 1 && (
          <Select id="link-currency" label="Currency" value={linkCurrency} onChange={setLinkCurrency}>
            {allowedCurrencies.map((c) => (
              <option key={c.currency} value={c.currency} disabled={!c.checkoutSupported}>
                {c.checkoutSupported ? c.currency : `${c.currency} (not supported by the payment provider yet)`}
              </option>
            ))}
          </Select>
        )}
        <div className="field">
          <label htmlFor="link-amount">Amount</label>
          <input id="link-amount" type="number" min={minAmount} max={maxAmount ?? undefined} step={0.01} placeholder="0.00"
            value={amountText} onChange={(e) => setAmountText(e.target.value)} />
          <p className="sub">
            {belowMin ? <span className="text-neg">Below the {formatLinkMoney(minAmount)} minimum.</span>
              : aboveMax ? <span className="text-neg">Above the {formatLinkMoney(maxAmount ?? 0)} maximum.</span>
                : [`Minimum ${formatLinkMoney(minAmount)}`, maxAmount != null ? `Maximum ${formatLinkMoney(maxAmount)}` : null].filter(Boolean).join(' · ')}
          </p>
        </div>
        <div className="field">
          <label htmlFor="link-note">Internal note</label>
          <textarea id="link-note" value={description} onChange={(e) => setDescription(e.target.value)}
            placeholder="Visible only inside HigherPays" />
        </div>

        <div className={`pl-fees${fees && fees.effectivePct >= 18 ? ' hot' : fees && fees.effectivePct >= 15 ? ' warm' : ''}`}>
          {isPlatformAdmin ? (
            <>
              <div className="fee-line">
                <span>Customer pays</span>
                <b className="fee-val">{fees ? formatLinkMoney(fees.customerTotal) : '—'}</b>
              </div>
              <div className="fee-line">
                <span>MDR ({rateCard.pspRate}% of {fees ? formatLinkMoney(fees.customerTotal) : '—'})</span>
                <b className="fee-val">{fees ? formatLinkMoney(fees.mdrFee) : '—'}</b>
              </div>
              <div className="fee-line">
                <span>Transaction fee</span>
                <b className="fee-val">{fees ? formatLinkMoney(fees.fixed) : '—'}</b>
              </div>
              <div className="fee-line">
                <span>Settlement fee ({rateCard.settlementRate}% of {fees ? formatLinkMoney(fees.settlementBase) : '—'})</span>
                <b className="fee-val">{fees ? formatLinkMoney(fees.settlementFee) : '—'}</b>
              </div>
              {rateCard.marginRate > 0 && (
                <div className="fee-line">
                  <span>HigherPays margin ({rateCard.marginRate}% of {fees ? formatLinkMoney(fees.amount) : '—'})</span>
                  <b className="fee-val">{fees ? formatLinkMoney(fees.marginFee) : '—'}</b>
                </div>
              )}
              <div className="fee-tot">
                <span>Total fees</span>
                <span className="fee-val">{fees ? formatLinkMoney(fees.total) : '—'}</span>
              </div>
              <div className="fee-net">
                <span>Net profit</span>
                <span className="fee-val">{fees ? formatLinkMoney(fees.net) : '—'}</span>
              </div>
            </>
          ) : isWorkspaceAdmin ? (
            <>
              <div className="fee-line">
                <span>Customer pays</span>
                <b className="fee-val">{fees ? formatLinkMoney(fees.amount) : '—'}</b>
              </div>
              <div className="fee-line">
                <span>Fees ({rateCard.blended}%)</span>
                <b className="fee-val">{fees ? formatLinkMoney(fees.amount * fees.blendedPct / 100) : '—'}</b>
              </div>
              <div className="fee-line">
                <span>Transaction fee</span>
                <b className="fee-val">{fees ? formatLinkMoney(fees.fixed) : '—'}</b>
              </div>
              <div className="fee-net">
                <span>Net profit</span>
                <span className="fee-val">{fees ? formatLinkMoney(fees.amount - fees.amount * fees.blendedPct / 100 - fees.fixed) : '—'}</span>
              </div>
            </>
          ) : (
            <>
              <div className="fee-line">
                <span>Customer pays</span>
                <b className="fee-val">{fees ? formatLinkMoney(fees.amount) : '—'}</b>
              </div>
              <div className="fee-line">
                <span>Platform fees</span>
                <b className="fee-val">{fees ? formatLinkMoney(fees.blendedFee) : '—'}</b>
              </div>
              <div className="fee-line">
                <span>Transaction fee</span>
                <b className="fee-val">{fees ? formatLinkMoney(fees.fixed) : '—'}</b>
              </div>
              <div className="fee-net">
                <span>Net profit</span>
                <span className="fee-val">{fees ? formatLinkMoney(fees.net) : '—'}</span>
              </div>
            </>
          )}
        </div>

        <div className="modal-actions">
          <button className="btn ghost" onClick={closeCreate}>Cancel</button>
          <button className="btn" onClick={submitCreate} disabled={isCreating || !accountId}>
            {isCreating ? 'Creating…' : 'Create link'}
          </button>
        </div>
          </>
        )}
      </Modal>

      <Modal open={cancelling !== null} onClose={() => setCancelling(null)}
        title={cancelling ? `Cancel link ${cancelling.referenceId}?` : ''}
        subtitle="The checkout URL stops working immediately. Money already taken on it is untouched.">
        {cancelling && (
          <div className="modal-actions">
            <button className="btn ghost" onClick={() => setCancelling(null)}>Keep it</button>
            <button className="btn danger" disabled={isCancelling} onClick={() => confirmCancel(cancelling)}>
              {isCancelling ? 'Cancelling…' : 'Cancel link'}
            </button>
          </div>
        )}
      </Modal>

      <Modal open={deleting !== null} onClose={() => setDeleting(null)}
        title={deleting ? `Delete ${deleting.referenceId}?` : ''}
        subtitle="This permanently removes this cancelled link and its activity. It cannot be undone. Paid links can never be deleted.">
        {deleting && (
          <div className="modal-actions">
            <button className="btn ghost" onClick={() => setDeleting(null)}>Keep link</button>
            <button className="btn danger" disabled={isDeleting} onClick={() => confirmDelete(deleting)}>
              {isDeleting ? 'Deleting…' : 'Delete permanently'}
            </button>
          </div>
        )}
      </Modal>

      {completing && (
        <CompletePaymentModal
          payment={completing}
          onClose={() => setCompleting(null)}
          onCompleted={() => {
            setCompleting(null);
            setDetail(null);
            toast('Payment details saved.');
          }}
        />
      )}
    </div>
  );
}
