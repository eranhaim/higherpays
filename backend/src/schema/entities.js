'use strict';
// The HigherPays data model. This file is the only source of truth:
// backend/migrations/001_init.sql is generated from it.
//
// Field names are camelCase here and become snake_case columns.
// Raw SQL (checks, index predicates) is written in snake_case.

const {
  entity,
  uuid, text, citext, char, bool, int, date, timestamp, jsonb, textArray, inet,
  money, numeric, percent, bigIdentity, enumOf,
} = require('./fields');

// ---------------------------------------------------------------------------
// Status vocabularies. Exported so routes and the frontend read the same list.
// ---------------------------------------------------------------------------
const USER_STATUS = ['active', 'suspended', 'invited'];
const WORKSPACE_STATUS = ['active', 'suspended', 'archived'];
const WORKSPACE_ROLE = ['workspace_owner', 'workspace_admin', 'member', 'agent', 'account_owner'];
const ACCESS_STATUS = ['active', 'suspended', 'removed'];

const ACCOUNT_STATUS = [ 'active', 'paused', 'archived'];
// How a creator is paid: a share of every sale, or a salary per payout period.
const PAY_MODEL = ['share', 'salary'];
const CUSTOMER_SEGMENT = ['new', 'regular', 'high_value', 'vip', 'inactive', 'at_risk'];
const PRICING_MODE = ['fixed', 'open'];
// single_use dies on the first payment, or after the link TTL (default 48h) if
// nobody pays — unless it was created with no expiry, when it stays open until
// paid or cancelled by hand.
// reusable stays open through any number of payments until someone cancels it.
const LINK_TYPE = ['single_use', 'reusable'];
//   active     payable
//   pending    paid, waiting for the agent to complete the payment details
//   done       paid and completed
//   expired    a single_use link went unpaid past expiresAt
//   cancelled  closed by hand
//   refunded   a paid link was later reversed
const LINK_STATUS = ['active', 'pending', 'done', 'expired', 'cancelled', 'refunded'];
const LINK_EVENT_TYPE = [
  'created', 'opened', 'checkout_initiated', 'checkout_redirected',
  'provider_pending', 'provider_approved', 'provider_declined',
  'details_completed', 'cancelled', 'expired', 'refunded', 'chargeback',
];
//   paid      the provider approved the charge
//   failed    the provider declined it
//   refunded  a paid charge was reversed, by refund or chargeback
// 'superseded': an attempt that a later approval of the same order beat. See
// migrations/038_superseded_attempts.sql.
const PAYMENT_STATUS = ['pending', 'paid', 'failed', 'refunded', 'superseded'];
const TRANSACTION_TYPE = ['payment', 'refund', 'chargeback', 'adjustment'];
const TRANSACTION_STATUS = ['pending', 'approved', 'declined', 'refunded', 'charged_back'];
const REVENUE_ENTRY_TYPE = ['sale', 'refund', 'chargeback'];
const REVENUE_ENTRY_STATUS = ['locked', 'reversed'];
const PAYEE_TYPE = ['account', 'agent', 'agency'];
const PAYOUT_STATUS = ['pending', 'approved', 'paid', 'on_hold'];
const FEE_MODEL = ['flat', 'cascade'];

const CHANNEL_TYPE = ['telegram'];

// ===========================================================================
// Global — not owned by a single workspace
// ===========================================================================

// A person who signs in. One user may belong to many workspaces.
const User = entity('users', {
  fields: {
    id:               uuid().primaryKey(),
    email:            citext().unique().notNull(),
    fullName:         text().notNull(),
    passwordHash:     text(),                  // null until the invite is accepted
    status:           enumOf(USER_STATUS).notNull().default("'active'"),
    isPlatformAdmin:  bool().notNull().default('false'),  // above every workspace, not a workspace role
    twoFactorEnabled: bool().notNull().default('false'),
    twoFactorSecret:  text(),                  // base32 TOTP seed; must stay readable to verify codes
    twoFactorRecoveryCodes: textArray().notNull().default("'{}'"), // SHA-256 hashes; plaintext is shown once
    lastLoginAt:      timestamp(),
  },
  timestamps: 'both',
});

// Session handles. Only the hash is stored; familyId detects token reuse.
const RefreshToken = entity('refresh_tokens', {
  fields: {
    id:        uuid().primaryKey(),
    userId:    uuid().references('users').notNull(),
    familyId:  uuid().notNull().default('gen_random_uuid()'),
    tokenHash: text().unique().notNull(),
    expiresAt: timestamp().notNull(),
    absoluteExpiresAt: timestamp().notNull(),
    twoFactorAuthenticated: bool().notNull().default('false'),
    revokedAt: timestamp(),
    userAgent: text(),
    ip:        inet(),
  },
  indexes: ['userId'],
  timestamps: 'created',
});

const ImpersonationSession = entity('impersonation_sessions', {
  fields: {
    jti:           uuid().primaryKey(),
    actorUserId:   uuid().references('users').notNull(),
    subjectUserId: uuid().references('users').notNull(),
    workspaceId:   uuid().references('workspaces').notNull(),
    expiresAt:     timestamp().notNull(),
    revokedAt:     timestamp(),
  },
  checks: ['actor_user_id <> subject_user_id'],
  indexes: ['actorUserId', 'subjectUserId', 'workspaceId'],
  timestamps: 'created',
});

// One agency, and its settings. workspaceId elsewhere is a plain ownership
// foreign key, not a security boundary — nothing scopes queries by it.
const Workspace = entity('workspaces', {
  fields: {
    id:                uuid().primaryKey(),
    name:              text().notNull(),
    currency:          char(3).notNull().default("'EUR'"),
    status:            enumOf(WORKSPACE_STATUS).notNull().default("'active'"),
    rollingReserveEnabled: bool().notNull().default('false'),
    rollingReservePct: percent().notNull().default('0'),

    merchantId:        text(),                 // the MID at MantaPay
    providerConfigRef: text(),                 // secret-store key name, never the secret

    // Generated by the database so a new workspace can receive webhooks
    // without any application step.
    webhookEndpointId: text().unique().notNull()
      .default("replace(gen_random_uuid()::text, '-', '')"),
    webhookSecret:     text().notNull()
      .default("replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '')"),

    // Which workspace holds the marketplace's carts. Set in the database, not
    // by MARKETPLACE_WORKSPACE_ID alone, so a mistyped env var cannot book
    // marketplace sales as a real agency's revenue.
    isMarketplace:     bool().notNull().default('false'),

    minLinkAmount:     money(),
    maxLinkAmount:     money(),
    linkTtlMinutes:    int(),   // how long a single-use link lives; null = platform default
    reusableLinksEnabled: bool().notNull().default('true'),

    // What this agency calls a creator and an agent. Both forms are stored
    // because pluralising in code breaks on words like "staff" or "talent".
    accountLabel:       text().notNull().default("'Creator'"),
    accountLabelPlural: text().notNull().default("'Creators'"),
    agentLabel:         text().notNull().default("'Agent'"),
    agentLabelPlural:   text().notNull().default("'Agents'"),
  },
  checks: [
    'min_link_amount IS NULL OR max_link_amount IS NULL OR min_link_amount <= max_link_amount',
  ],
  indexes: [
    'webhookEndpointId',
    { columns: ['isMarketplace'], unique: true, where: 'is_marketplace' },
  ],
  timestamps: 'both',
});

// The currencies an agency may price a link in. workspaces.currency is its base
// currency and is always in the set. There are no per-currency fee or limit
// overrides: every currency inherits the workspace's rate card and link limits.
const WorkspaceCurrency = entity('workspace_currencies', {
  fields: {
    workspaceId: uuid().references('workspaces').notNull(),
    currency:    char(3).notNull(),
    enabled:     bool().notNull().default('true'),  // false: kept for history, no new links
  },
  primaryKey: ['workspaceId', 'currency'],
  checks: ["currency ~ '^[A-Z]{3}$'"],
  timestamps: 'created',
});

// Effective-dated platform rate card. marginRatePct is HigherPays' own cut:
// never expose it to a workspace, which sees only the blended rate.
const PlatformFeeRate = entity('platform_fee_rates', {
  fields: {
    id:              uuid().primaryKey(),
    workspaceId:     uuid().references('workspaces').notNull(),
    feeModel:        enumOf(FEE_MODEL).notNull().default("'flat'"),
    pspRatePct:      percent().notNull(),      // MDR rate applied to the full customer charge
    mdrPct:          percent(),                // processing commission, cascade model
    settlementPct:   percent(),                // settlement fee, applied after the fixed fee
    pspFixedFee:     money().notNull().default('0'),
    marginRatePct:   percent().notNull().default('0'),
    checkoutFee:     money().notNull().default('0'),   // charged to the customer, HigherPays' own
    blendedRatePct:  numeric(6, 2).generatedAs('psp_rate_pct + COALESCE(settlement_pct, 0) + margin_rate_pct'),
    effectiveFrom:   timestamp().notNull().default('now()'),
    createdByUserId: uuid().references('users', 'SET NULL'),
  },
  indexes: [{ columns: ['workspaceId', 'effectiveFrom'] }],
  timestamps: 'created',
});

// ===========================================================================
// Access — who may sign into a workspace
// ===========================================================================

// Access only: who may sign into this workspace, and as what. It says nothing
// about the business — an agent's rate lives on `agents`, an account's terms on
// `accounts`. A platform admin holds a row in every workspace, so creating a
// workspace must also create one for each platform admin.
const WorkspaceRole = entity('workspace_roles', {
  fields: {
    workspaceId: uuid().references('workspaces').notNull(),
    key:         text().notNull(),
    name:        text().notNull(),
    permissions: textArray().notNull().default("'{}'"),
    isSystem:    bool().notNull().default('false'),
  },
  primaryKey: ['workspaceId', 'key'],
  unique: [['workspaceId', 'name']],
  checks: [
    "key ~ '^[a-z][a-z0-9_]{2,63}$'",
    'length(trim(name)) BETWEEN 1 AND 80',
  ],
  timestamps: 'both',
});

const WorkspaceUser = entity('workspace_users', {
  fields: {
    workspaceId: uuid().references('workspaces').notNull(),
    userId:      uuid().references('users').notNull(),
    role:        text().notNull(),
    permissions: textArray().notNull().default("'{}'"),
    // The custom role this seat follows; NULL when its permissions are its own.
    customRoleKey: text(),
    status:      enumOf(ACCESS_STATUS).notNull().default("'active'"),
    platformGranted: bool().notNull().default('false'),
  },
  primaryKey: ['workspaceId', 'userId'],
  foreignKeys: [
    { columns: ['workspaceId', 'role'], table: 'workspace_roles',
      references: ['workspaceId', 'key'], onDelete: 'RESTRICT' },
    { columns: ['workspaceId', 'customRoleKey'], table: 'workspace_roles',
      references: ['workspaceId', 'key'], onDelete: 'RESTRICT' },
  ],
  // Accounts and agents point at this membership so their business records
  // remain scoped to the same workspace while their access role can change.
  unique: [['workspaceId', 'userId', 'role']],
  indexes: [
    'userId',
    { columns: ['workspaceId'], unique: true, where: "role = 'workspace_owner'" },
  ],
  timestamps: 'both',
});

// A pending workspace invitation. Only the token hash is stored.
const Invite = entity('invites', {
  fields: {
    id:              uuid().primaryKey(),
    workspaceId:     uuid().references('workspaces').notNull(),
    email:           citext().notNull(),
    role:            text().notNull(),
    permissions:     textArray().notNull().default("'{}'"),
    tokenHash:       text().unique().notNull(),
    invitedByUserId: uuid().references('users', 'SET NULL'),
    expiresAt:       timestamp().notNull(),
    acceptedAt:      timestamp(),
  },
  foreignKeys: [
    { columns: ['workspaceId', 'role'], table: 'workspace_roles',
      references: ['workspaceId', 'key'], onDelete: 'RESTRICT' },
  ],
  indexes: ['workspaceId'],
  timestamps: 'created',
});

// ===========================================================================
// Commercial structure
// ===========================================================================

// The business entity revenue is attributed to. Replaces the old "creator".
const Account = entity('accounts', {
  fields: {
    id:                uuid().primaryKey(),
    workspaceId:       uuid().references('workspaces').notNull(),
    userId:            uuid().notNull(),
    // Identifies the business profile. Access comes from workspace_users.
    role:              enumOf(['account_owner']).notNull().default("'account_owner'"),
    name:              text().notNull(),   // trading name; the person's name is users.fullName
    handle:            text(),
    country:           char(2),
    status:            enumOf(ACCOUNT_STATUS).notNull().default("'active'"),
    payModel:          enumOf(PAY_MODEL).notNull().default("'share'"),
    revenueSplitPct:   percent().notNull(),                 // ignored while payModel is 'salary'
    salaryAmount:      money().notNull().default('0'),      // owed once per payout period
  },
  foreignKeys: [
    { columns: ['workspaceId', 'userId'], table: 'workspace_users',
      references: ['workspaceId', 'userId'], onDelete: 'RESTRICT' },
  ],
  unique: [
    ['workspaceId', 'userId'],   // one account per owner, per workspace
    ['workspaceId', 'id'],       // lets account_agents prove same-workspace
  ],
  indexes: ['workspaceId'],
  timestamps: 'both',
});

// The person who sells on behalf of accounts, and what they earn doing it.
// Their name and sign-in state come from users and workspace_users.
const Agent = entity('agents', {
  fields: {
    id:            uuid().primaryKey(),
    workspaceId:   uuid().references('workspaces').notNull(),
    userId:        uuid().notNull(),
    // Identifies the business profile. Access comes from workspace_users.
    role:          enumOf(['agent']).notNull().default("'agent'"),
    country:       char(2),
    commissionPct: percent().notNull(),                     // set for each agent
  },
  foreignKeys: [
    { columns: ['workspaceId', 'userId'], table: 'workspace_users',
      references: ['workspaceId', 'userId'], onDelete: 'RESTRICT' },
  ],
  unique: [
    ['workspaceId', 'userId'],
    ['workspaceId', 'id'],
  ],
  indexes: ['workspaceId'],
  timestamps: 'both',
});

// Which agents work an account.
const AccountAgent = entity('account_agents', {
  fields: {
    workspaceId: uuid().references('workspaces').notNull(),
    accountId:   uuid().notNull(),
    agentId:     uuid().notNull(),
  },
  // Both keys carry workspaceId, so an account can only ever be joined to an
  // agent from its own workspace.
  foreignKeys: [
    { columns: ['workspaceId', 'accountId'], table: 'accounts', references: ['workspaceId', 'id'] },
    { columns: ['workspaceId', 'agentId'],   table: 'agents',   references: ['workspaceId', 'id'] },
  ],
  primaryKey: ['accountId', 'agentId'],
  indexes: ['agentId'],
});

// The sale categories one workspace defines. An agent picks one when
// completing a paid payment.
const Category = entity('categories', {
  fields: {
    id:          uuid().primaryKey(),
    workspaceId: uuid().references('workspaces').notNull(),
    name:        text().notNull(),
    active:      bool().notNull().default('true'),
  },
  unique: [['workspaceId', 'name']],
  timestamps: 'created',
});

// The payer. deletedAt is a soft delete for erasure requests.
const Customer = entity('customers', {
  fields: {
    id:             uuid().primaryKey(),
    workspaceId:    uuid().references('workspaces').notNull(),

    name:           text().notNull(),
    telegramName:   text(),           // the Telegram initiator, entered by the agent
    email:          citext(),
    phone:          text(),
    country:        char(2),
    segment:        enumOf(CUSTOMER_SEGMENT).notNull().default("'new'"),
    lastPurchaseAt: timestamp(),
    archivedAt:     timestamp(),   // reversible operational archive
    deletedAt:      timestamp(),
  },
  indexes: ['workspaceId', { columns: ['workspaceId', 'segment'] }, { columns: ['workspaceId', 'archivedAt'] }],
  timestamps: 'both',
});

// ===========================================================================
// Payment flow: link -> payment -> transaction
// ===========================================================================

// The payment page. MantaPay hosts the checkout; we store the reference it
// returns. No card data ever reaches this database.
const PaymentLink = entity('payment_links', {
  fields: {
    id:                    uuid().primaryKey(),
    workspaceId:           uuid().references('workspaces').notNull(),
    accountId:             uuid().references('accounts', 'RESTRICT').notNull(),
    customerId:            uuid().references('customers', 'SET NULL'),
    createdByAgentId:      uuid().references('agents', 'SET NULL'),      // the attributed agent
    description:           text(),
    type:                  enumOf(LINK_TYPE).notNull(),
    pricingMode:           enumOf(PRICING_MODE).notNull().default("'fixed'"),
    amount:                money(),             // null when the payer chooses the amount
    checkoutFee:           money().notNull().default('0'),  // added at checkout, copied from the rate card
    currency:              char(3).notNull(),
    status:                enumOf(LINK_STATUS).notNull().default("'active'"),
    referenceId:           text(),              // our reference, sent to the provider
    providerRequestId:     text(),              // provider's id for the create-link call
    providerLinkId:        text(),
    checkoutUrl:           text(),
    expiresAt:             timestamp(),   // single_use only; chosen duration or workspace TTL, or null for no expiry
    paidAt:                timestamp(),   // single_use only; reusable links read payments
    archivedAt:            timestamp(),   // hidden from the default operations list
    lateCheckAt:           timestamp(),   // last late-approval poll; see migration 038
  },
  checks: [
    "pricing_mode = 'open' OR (amount IS NOT NULL AND amount > 0)",
    "type = 'single_use' OR (expires_at IS NULL AND paid_at IS NULL)",
  ],
  // A link can only be priced in a currency this agency is allowed.
  foreignKeys: [
    { columns: ['workspaceId', 'currency'], table: 'workspace_currencies', references: ['workspaceId', 'currency'] },
  ],
  indexes: [
    'workspaceId', 'accountId', 'customerId',
    { columns: ['workspaceId', 'status'] },
    { columns: ['workspaceId', 'referenceId'], unique: true, where: 'reference_id IS NOT NULL' },
  ],
  timestamps: 'both',
});

// HigherPays-visible link activity. Provider events are observations received
// by HigherPays; actions inside CentroBill are not available to this system.
const PaymentLinkEvent = entity('payment_link_events', {
  fields: {
    id:             uuid().primaryKey(),
    workspaceId:    uuid().references('workspaces').notNull(),
    paymentLinkId:  uuid().references('payment_links').notNull(),
    paymentId:      uuid().references('payments', 'SET NULL'),
    eventType:      enumOf(LINK_EVENT_TYPE).notNull(),
    source:         enumOf(['higherpays', 'public_checkout', 'provider']).notNull(),
    idempotencyKey: text(),
    occurredAt:     timestamp().notNull().default('now()'),
  },
  indexes: [
    { columns: ['paymentLinkId', 'occurredAt'] },
    { columns: ['paymentLinkId', 'eventType', 'idempotencyKey'], unique: true, where: 'idempotency_key IS NOT NULL' },
  ],
});

// One checkout attempt by a payer. The business event; a reusable link has
// many. Attribution lives here, so transactions need not repeat it.
const Payment = entity('payments', {
  fields: {
    id:                uuid().primaryKey(),
    workspaceId:       uuid().references('workspaces').notNull(),
    accountId:         uuid().references('accounts', 'RESTRICT').notNull(),
    paymentLinkId:     uuid().references('payment_links', 'SET NULL'),
    customerId:        uuid().references('customers', 'SET NULL'),   // set by the agent, or by the PSP when it identifies one
    categoryId:        uuid().references('categories', 'SET NULL'),  // chosen by the agent after payment
    agentId:           uuid().references('agents', 'SET NULL'),
    amount:            money().notNull(),
    currency:          char(3).notNull(),
    status:            enumOf(PAYMENT_STATUS).notNull(),   // always written with the provider's outcome
    paymentMethod:     text(),                  // when the provider reports it
    providerPaymentId: text(),
    reviewReason:      enumOf(['duplicate_single_use_charge']),
    archivedAt:        timestamp(),   // hidden from default operations and metrics
    occurredAt:        timestamp().notNull().default('now()'),
  },
  unique: [['workspaceId', 'providerPaymentId']],
  indexes: [
    'workspaceId', 'accountId', 'paymentLinkId',
    { columns: ['workspaceId', 'occurredAt'] },
    { columns: ['workspaceId', 'archivedAt'] },
  ],
  timestamps: 'both',
});

// One money movement at the provider. A payment may have several: the sale,
// then a refund or chargeback. This is the ledger's input.
const Transaction = entity('transactions', {
  fields: {
    id:                    uuid().primaryKey(),
    workspaceId:           uuid().references('workspaces').notNull(),
    paymentId:             uuid().references('payments', 'RESTRICT').notNull(),
    type:                  enumOf(TRANSACTION_TYPE).notNull().default("'payment'"),
    status:                enumOf(TRANSACTION_STATUS).notNull(),
    gross:                 money().notNull().default('0'),
    fee:                   money().notNull().default('0'),   // the actual PSP fee, when reported
    feeIsEstimate:         bool().notNull().default('true'),
    surcharge:             money().notNull().default('0'),
    net:                   money().notNull().default('0'),
    currency:              char(3).notNull(),
    providerTransactionId: text(),
    providerDeclineCode:   text(),
    providerDeclineReason: text(),
    providerDeclineCodeSource: text(),
    providerDeclineReasonSource: text(),
    occurredAt:            timestamp().notNull().default('now()'),
    rawPayload:            jsonb(),
  },
  checks: [
    `provider_decline_code_source IS NULL OR provider_decline_code_source IN (
      'mantapay_webhook_signed', 'mantapay_status', 'stored_raw_payload'
    )`,
    `provider_decline_reason_source IS NULL OR provider_decline_reason_source IN (
      'mantapay_webhook', 'mantapay_status', 'stored_raw_payload',
      'derived_no_provider_text'
    )`,
  ],
  unique: [['workspaceId', 'providerTransactionId']],
  indexes: [
    'workspaceId', 'paymentId',
    { columns: ['workspaceId', 'occurredAt'] },
  ],
  timestamps: 'created',
});

// ===========================================================================
// Revenue: how a transaction is split, and what gets paid out
// ===========================================================================

// Effective-dated split rules. accountId null is the workspace default.
const RevenueRule = entity('revenue_rules', {
  fields: {
    id:              uuid().primaryKey(),
    workspaceId:     uuid().references('workspaces').notNull(),
    accountId:       uuid().references('accounts'),
    accountSplitPct: percent().notNull(),
    agencySplitPct:  percent().notNull(),
    agentPct:        percent().notNull().default('0'),
    effectiveFrom:   timestamp().notNull().default('now()'),
    createdByUserId: uuid().references('users', 'SET NULL'),
  },
  indexes: [{ columns: ['workspaceId', 'effectiveFrom'] }],
  timestamps: 'created',
});

// The split of one transaction, written once and never edited. A reversal is
// a new entry, which is why amounts carry four decimals: no rounding drift.
// For marketplace orders with per-creator allocations, one sale entry is
// written per line (marketplace_order_line_id set); the parts-sum CHECK still
// holds per row.
const RevenueEntry = entity('revenue_entries', {
  fields: {
    id:                uuid().primaryKey(),
    workspaceId:       uuid().references('workspaces').notNull(),
    transactionId:     uuid().references('transactions').notNull(),
    accountId:         uuid().references('accounts', 'SET NULL'),
    agentId:           uuid().references('agents', 'SET NULL'),
    entryType:         enumOf(REVENUE_ENTRY_TYPE).notNull(),
    status:            enumOf(REVENUE_ENTRY_STATUS).notNull().default("'locked'"),

    gross:             numeric(14, 4).notNull(),
    platformFee:       numeric(14, 4).notNull(),   // blended, what the agency is charged
    platformMargin:    numeric(14, 4).notNull(),   // HigherPays' cut
    pspFee:            numeric(14, 4).notNull(),   // actual when reported, else expected
    distributable:     numeric(14, 4).notNull(),
    accountAmount:     numeric(14, 4).notNull(),
    agentAmount:       numeric(14, 4).notNull(),
    agencyAmount:      numeric(14, 4).notNull(),

    feeMdr:            numeric(14, 4).notNull().default('0'),
    feeFixed:          numeric(14, 4).notNull().default('0'),
    feeSettlement:     numeric(14, 4).notNull().default('0'),
    feeSurcharge:      numeric(14, 4).notNull().default('0'),
    chargebackFee:     numeric(14, 4).notNull().default('0'),

    accountPayoutId:   uuid().references('payouts', 'SET NULL'),
    agentPayoutId:     uuid().references('payouts', 'SET NULL'),
    accountPaidAt:     timestamp(),
    agentPaidAt:       timestamp(),
  },
  unique: [['transactionId', 'entryType']],
  indexes: ['workspaceId', 'transactionId', 'accountId'],
  timestamps: 'created',
});

// Append-only agency-level reserve movements, distinct from the MantaPay
// settlement reserve. Releases are allocated to the original hold so refunds
// can unwind only the still-held amount.
const RollingReserveEntry = entity('rolling_reserve_entries', {
  fields: {
    id: uuid().primaryKey(),
    workspaceId: uuid().references('workspaces').notNull(),
    transactionId: uuid().references('transactions').notNull(),
    entryType: text().notNull(),
    amount: numeric(16, 2).notNull(),
    ratePct: percent(),
    currency: char(3).notNull(),
    releaseBatchId: uuid(),
    note: text(),
    createdByUserId: uuid().references('users', 'SET NULL'),
  },
  indexes: [
    { columns: ['transactionId'], where: "entry_type = 'hold'", unique: true },
    { columns: ['transactionId'], where: "entry_type = 'reversal'", unique: true },
    ['workspaceId', 'currency', 'createdAt'],
    ['transactionId', 'entryType'],
  ],
  timestamps: 'created',
});

// What one payee is owed for one period.
const Payout = entity('payouts', {
  fields: {
    id:           uuid().primaryKey(),
    workspaceId:  uuid().references('workspaces').notNull(),
    payeeType:    enumOf(PAYEE_TYPE).notNull(),
    accountId:    uuid().references('accounts', 'SET NULL'),
    agentId:      uuid().references('agents', 'SET NULL'),
    periodStart:  date().notNull(),
    periodEnd:    date().notNull(),
    gross:        money().notNull().default('0'),
    fees:         money().notNull().default('0'),
    refunds:      money().notNull().default('0'),
    net:          money().notNull().default('0'),   // what is actually paid
    currency:     char(3).notNull(),
    status:       enumOf(PAYOUT_STATUS).notNull().default("'pending'"),
  },
  indexes: [{ columns: ['workspaceId', 'periodStart'] }],
  timestamps: 'both',
});

// ===========================================================================
// Settlement with the provider
// ===========================================================================

// Effective-dated per-event fees the PSP charges on settlement. Set by the
// platform, not by the workspace.
const SettlementFeeConfig = entity('settlement_fee_config', {
  fields: {
    id:                 uuid().primaryKey(),
    workspaceId:        uuid().references('workspaces').notNull(),
    chargebackFee:      money().notNull().default('0'),
    refundFee:          money().notNull().default('0'),
    declineFee:         money().notNull().default('0'),
    settlementFeePct:   percent().notNull().default('0'),
    settlementFeeFlat:  money().notNull().default('0'),
    reservePct:         percent().notNull().default('0'),
    reserveReleaseDays: int().notNull().default('0'),
    effectiveFrom:      timestamp().notNull().default('now()'),
    createdByUserId:    uuid().references('users', 'SET NULL'),
  },
  indexes: [{ columns: ['workspaceId', 'effectiveFrom'] }],
  timestamps: 'created',
});

// One settlement report from the provider, imported as-is. Four decimals
// because the provider's own figures carry them.
const Settlement = entity('settlements', {
  fields: {
    id:                uuid().primaryKey(),
    workspaceId:       uuid().references('workspaces').notNull(),
    currency:          char(3).notNull(),
    periodStart:       date().notNull(),
    periodEnd:         date().notNull(),
    settlementDate:    date(),
    paid:              bool().notNull().default('false'),

    totalTransactions: int().notNull().default('0'),
    refunds:           int().notNull().default('0'),
    chargebacks:       int().notNull().default('0'),
    declined:          int().notNull().default('0'),

    volume:            numeric(16, 4).notNull().default('0'),
    approvedCost:      numeric(16, 4).notNull().default('0'),
    declineCost:       numeric(16, 4).notNull().default('0'),
    refundCost:        numeric(16, 4).notNull().default('0'),
    chargebackCost:    numeric(16, 4).notNull().default('0'),
    mdr:               numeric(16, 4).notNull().default('0'),
    volumeFee:         numeric(16, 4).notNull().default('0'),
    reserve:           numeric(16, 4).notNull().default('0'),   // held this period
    totalFees:         numeric(16, 4).notNull().default('0'),
    net:               numeric(16, 4).notNull().default('0'),
    debit:             numeric(16, 4).notNull().default('0'),   // carried forward
    credit:            numeric(16, 4).notNull().default('0'),   // due to be paid out

    reportSettings:    jsonb(),                 // fee rates printed in the report header
    sourceFile:        text(),
    importedByUserId:  uuid().references('users', 'SET NULL'),
    importedAt:        timestamp().notNull().default('now()'),
  },
  unique: [['workspaceId', 'currency', 'periodStart', 'periodEnd']],
  indexes: ['workspaceId'],
});

// ===========================================================================
// Operations
// ===========================================================================

// One in-app event. accountId and agentId narrow who should see it.
const Notification = entity('notifications', {
  fields: {
    id:                uuid().primaryKey(),
    workspaceId:       uuid().references('workspaces').notNull(),
    event:             text().notNull(),        // e.g. 'payment.paid'
    title:             text().notNull(),
    body:              text(),
    amount:            money(),
    currency:          char(3),
    entityType:        text(),
    entityId:          uuid(),
    eventKey:          text(),                  // prevents repeat delivery of one business event
    accountId:         uuid().references('accounts', 'SET NULL'),
    agentId:           uuid().references('agents', 'SET NULL'),
  },
  indexes: [
    { columns: ['workspaceId', 'createdAt'] },
    { columns: ['workspaceId', 'event', 'eventKey'], unique: true, where: 'event_key IS NOT NULL' },
  ],
  timestamps: 'created',
});

const NotificationRead = entity('notification_reads', {
  fields: {
    workspaceId:    uuid().references('workspaces').notNull(),
    notificationId: uuid().references('notifications').notNull(),
    userId:         uuid().references('users').notNull(),
    readAt:         timestamp().notNull().default('now()'),
  },
  primaryKey: ['notificationId', 'userId'],
});

// Where a workspace forwards events outside the app.
const NotificationChannel = entity('notification_channels', {
  fields: {
    id:              uuid().primaryKey(),
    workspaceId:     uuid().references('workspaces').notNull(),
    type:            enumOf(CHANNEL_TYPE).notNull(),
    target:          text().notNull(),          // chat id, for telegram
    label:           text(),
    events:          textArray().notNull().default("ARRAY['payment.paid']"),
    active:          bool().notNull().default('true'),
    lastError:       text(),
    lastSentAt:      timestamp(),
    createdByUserId: uuid().references('users', 'SET NULL'),
  },
  unique: [['workspaceId', 'type', 'target']],
  timestamps: 'created',
});

// Which events one user wants, in one workspace.
const NotificationPreference = entity('notification_preferences', {
  fields: {
    workspaceId: uuid().references('workspaces').notNull(),
    userId:      uuid().references('users').notNull(),
    events:      textArray().notNull()
      .default("ARRAY['payment.paid','payment.failed','payment.refunded','payment.chargeback','payout.paid']"),
    updatedAt:   timestamp().notNull().default('now()'),
  },
  primaryKey: ['workspaceId', 'userId'],
});

// Idempotent inbox for provider callbacks. workspaceId is null until the
// payload is resolved to a workspace.
const WebhookEvent = entity('webhook_events', {
  fields: {
    id:              uuid().primaryKey(),
    workspaceId:     uuid().references('workspaces', 'SET NULL'),
    provider:        text().notNull(),
    eventType:       text(),
    providerEventId: text(),
    signatureValid:  bool(),
    processed:       bool().notNull().default('false'),
    processingError: text(),
    payload:         jsonb().notNull(),
    receivedAt:      timestamp().notNull().default('now()'),
    processedAt:     timestamp(),
  },
  unique: [['workspaceId', 'provider', 'providerEventId', 'eventType']],
  indexes: [{ columns: ['processed'], where: 'processed = false' }],
});

// Append-only record of actions and PII access.
const AuditLog = entity('audit_log', {
  fields: {
    id:          bigIdentity(),
    workspaceId: uuid().references('workspaces', 'SET NULL'),
    actorUserId: uuid().references('users', 'SET NULL'),
    effectiveUserId: uuid().references('users', 'SET NULL'),
    action:      text().notNull(),              // e.g. 'customer.export', 'link.create'
    entityType:  text(),
    entityId:    uuid(),
    metadata:    jsonb().notNull().default("'{}'::jsonb"),
    ip:          inet(),
  },
  indexes: [
    { columns: ['workspaceId', 'createdAt'] },
    { columns: ['actorUserId', 'createdAt'] },
    { columns: ['effectiveUserId', 'createdAt'] },
  ],
  timestamps: 'created',
});

module.exports = {
  // global
  User, RefreshToken, ImpersonationSession, Workspace, WorkspaceCurrency, PlatformFeeRate,
  // access
  WorkspaceRole, WorkspaceUser, Invite,
  // commercial
  Account, Agent, AccountAgent, Category, Customer,
  // payment flow
  PaymentLink, PaymentLinkEvent, Payment, Transaction,
  // revenue
  RevenueRule, RevenueEntry, RollingReserveEntry, Payout,
  // settlement
  SettlementFeeConfig, Settlement,
  // operations
  Notification, NotificationRead, NotificationChannel,
  NotificationPreference, WebhookEvent, AuditLog,

  status: {
    USER_STATUS, WORKSPACE_STATUS, WORKSPACE_ROLE, ACCESS_STATUS,
    ACCOUNT_STATUS, PAY_MODEL, CUSTOMER_SEGMENT, PRICING_MODE,
    LINK_TYPE, LINK_STATUS, LINK_EVENT_TYPE,
    PAYMENT_STATUS, TRANSACTION_TYPE, TRANSACTION_STATUS, REVENUE_ENTRY_TYPE,
    REVENUE_ENTRY_STATUS, PAYEE_TYPE, PAYOUT_STATUS, FEE_MODEL, CHANNEL_TYPE,
  },
};
