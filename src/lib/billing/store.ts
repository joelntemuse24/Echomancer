import { execute, executeBatch, query, queryOne, transaction } from "@/lib/turso";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";
import {
  audioHoursForChars,
  resolvePlan,
  type Plan,
  type UsageThisMonth,
} from "@/lib/billing/plans";
import { isLiveSubscriptionStatus, type SubscriptionState } from "@/lib/billing/stripe-events";
import { isStripeCustomerId, type PaidPlanId } from "@/lib/billing/stripe";
import { monthlyCharacters } from "@/lib/billing/usage";

const BILLING_COLUMNS = {
  plan_id: "TEXT",
  plan_renews_at: "INTEGER",
  billing_customer_id: "TEXT",
  billing_event_at: "INTEGER",
  billing_event_priority: "INTEGER NOT NULL DEFAULT 0",
  billing_subscription_id: "TEXT",
  billing_status: "TEXT",
  billing_cancel_at: "INTEGER",
  billing_payment_failed: "INTEGER NOT NULL DEFAULT 0",
  billing_customer_generation: "INTEGER NOT NULL DEFAULT 0",
  billing_checkout_attempt: "TEXT",
  billing_checkout_plan: "TEXT",
  billing_checkout_origin: "TEXT",
  billing_checkout_session_id: "TEXT",
  billing_grant_plan_id: "TEXT",
  billing_grant_renews_at: "INTEGER",
};

/**
 * `month_key` makes a month's usage one indexed range read. Without it every
 * quota check scans a person's whole history.
 */
const USAGE_COLUMNS = {
  month_key: "TEXT", job_id: "TEXT", reader_key: "TEXT", expires_at: "INTEGER",
};

/** `YYYY-MM` in UTC. One definition, so a quota and a read agree. */
export function monthKey(now = new Date()): string {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

let schemaReady: Promise<void> | null = null;

export function resetBillingSchemaCache(): void {
  schemaReady = null;
}

async function ensureColumns(table: string, columns: Record<string, string>): Promise<void> {
  const rows = await query<{ name: string }>(`PRAGMA table_info(${table})`);
  const existing = new Set(rows.map(({ name }) => name));
  for (const [name, type] of Object.entries(columns)) {
    if (existing.has(name)) continue;
    try {
      await execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    } catch (error) {
      if (!/duplicate column name/i.test(String(error))) throw error;
    }
  }
}

async function migrateBillingSchema(): Promise<void> {
  await ensureTtsJobColumns();
  await ensureColumns("users", BILLING_COLUMNS);
  await ensureColumns("usage_logs", USAGE_COLUMNS);
  await execute(`CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_reader_chunk
    ON usage_logs (user_id, reader_key) WHERE reader_key IS NOT NULL`);
  await executeBatch([
    // A ready transition and its charge must commit (or roll back) together, even
    // when the worker crashes before a second write. A queue yield keeps the
    // last expiry; a reclaimed lease must pass admission again before publishing.
    { sql: `CREATE TRIGGER IF NOT EXISTS usage_book_ready AFTER UPDATE OF status ON jobs
        WHEN NEW.status = 'ready' AND OLD.status != 'ready' AND NEW.deleted_at IS NULL
          AND COALESCE(NEW.job_kind, 'takehome') = 'takehome'
        BEGIN
          SELECT RAISE(ABORT, 'Expired book reservation') WHERE EXISTS (
            SELECT 1 FROM usage_logs WHERE job_id = NEW.id AND action = 'takehome_reserved'
              AND (expires_at <= unixepoch() OR user_id != NEW.user_id)
          );
          UPDATE usage_logs SET action = 'takehome_complete', duration_seconds = NEW.duration_seconds,
            created_at = unixepoch(), expires_at = NULL
            WHERE job_id = NEW.id AND action = 'takehome_reserved';
        END` },
    { sql: `CREATE TRIGGER IF NOT EXISTS usage_book_release AFTER UPDATE OF status, deleted_at ON jobs
        WHEN NEW.status IN ('failed', 'cancelled') OR NEW.deleted_at IS NOT NULL
        BEGIN
          DELETE FROM usage_logs WHERE job_id = NEW.id AND action = 'takehome_reserved';
        END` },
    { sql: `CREATE TRIGGER IF NOT EXISTS usage_book_heartbeat AFTER UPDATE OF lease_expires_at ON jobs
        WHEN NEW.processing_lease_token = OLD.processing_lease_token AND NEW.lease_expires_at IS NOT NULL
          AND OLD.lease_expires_at > unixepoch() AND NEW.status = 'processing'
        BEGIN
          UPDATE usage_logs SET expires_at = NEW.lease_expires_at
            WHERE job_id = NEW.id AND action = 'takehome_reserved' AND expires_at > unixepoch();
        END` },
    { sql: `CREATE TABLE IF NOT EXISTS usage_reconciled (user_id TEXT PRIMARY KEY)` },
    { sql: `CREATE TRIGGER IF NOT EXISTS usage_import_ready AFTER INSERT ON jobs WHEN NEW.status = 'ready'
        BEGIN DELETE FROM usage_reconciled WHERE user_id = NEW.user_id; END` },
    { sql: `CREATE TRIGGER IF NOT EXISTS usage_recheck_ready AFTER UPDATE OF status, user_id ON jobs
        WHEN NEW.status = 'ready' AND (NEW.user_id != OLD.user_id OR NOT EXISTS (
          SELECT 1 FROM usage_logs WHERE job_id = NEW.id AND action IN ('takehome_reserved', 'takehome_complete')))
        BEGIN DELETE FROM usage_reconciled WHERE user_id = NEW.user_id; END` },
  ]);
  await execute(`CREATE TABLE IF NOT EXISTS billing_events (event_id TEXT PRIMARY KEY)`);
  await execute(`CREATE TABLE IF NOT EXISTS billing_retired_subscriptions (subscription_id TEXT PRIMARY KEY)`);
  await execute(`CREATE TABLE IF NOT EXISTS billing_retired_customers (customer_id TEXT PRIMARY KEY)`);
  await execute(`CREATE INDEX IF NOT EXISTS idx_users_billing_customer ON users (billing_customer_id)`);
  await execute(`CREATE INDEX IF NOT EXISTS idx_usage_logs_month ON usage_logs (user_id, month_key)`);
  await execute(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_logs_job_action
       ON usage_logs (job_id, action)`
  ).catch(() => undefined);
  await execute(
    `UPDATE usage_logs
        SET month_key = strftime('%Y-%m', created_at, 'unixepoch')
      WHERE (month_key IS NULL OR month_key = '')
        AND created_at IS NOT NULL`
  );
}

export function ensureBillingSchema(): Promise<void> {
  return schemaReady ??= migrateBillingSchema().catch((error) => {
    schemaReady = null;
    throw error;
  });
}

interface EntitlementRow {
  plan_id: string | null;
  plan_renews_at: number | null;
  billing_grant_plan_id?: string | null;
  billing_grant_renews_at?: number | null;
  billing_cancel_at?: number | null;
}

const ENTITLEMENT_COLUMNS = `plan_id, plan_renews_at, billing_grant_plan_id,
  billing_grant_renews_at, billing_cancel_at`;

function effectivePlan(row: EntitlementRow | null, now: number): Plan {
  if (!row) return resolvePlan(null, now);
  const end = row.plan_renews_at;
  const stripeEnd = end != null && row.billing_cancel_at != null ? Math.min(end, row.billing_cancel_at) : end;
  const stripe = resolvePlan({ planId: row.plan_id, planRenewsAt: stripeEnd }, now);
  const grant = resolvePlan({ planId: row.billing_grant_plan_id, planRenewsAt: row.billing_grant_renews_at }, now);
  return grant.id === "premium" || stripe.id === "standard" ? grant : stripe;
}

export async function getPlan(userId: string, now = Date.now()): Promise<Plan> {
  if (!userId) return resolvePlan(null, now);
  await ensureBillingSchema();
  const row = await queryOne<EntitlementRow>(`SELECT ${ENTITLEMENT_COLUMNS} FROM users WHERE id = ?`, [userId]);
  return effectivePlan(row, now);
}

/**
 * The plan id (or the customer id) without migrating anything.
 *
 * `/api/viewer` must never run the jobs/billing schema migration — the
 * header is read on every screen and a migration there makes navigation
 * wait on Turso. This is a plain read: on a database whose billing columns
 * do not exist yet the SELECT fails and the caller degrades to "unknown",
 * exactly as it would for a missing user row.
 */
export async function getPlanIdNoMigrate(
  userId: string,
  now = Date.now()
): Promise<string | null> {
  if (!userId) return null;
  const row = await queryOne<EntitlementRow>(`SELECT ${ENTITLEMENT_COLUMNS} FROM users WHERE id = ?`, [userId])
    .catch((error: unknown) => {
      if (!/no such column/i.test(String(error))) throw error;
      return queryOne<EntitlementRow>(`SELECT plan_id, plan_renews_at FROM users WHERE id = ?`, [userId]);
    }).catch(() => null);
  return row ? effectivePlan(row, now).id : null;
}

/**
 * The stored billing customer id without migrating, for the same header
 * reads as `getPlanIdNoMigrate`. Callers decide whether the id names a
 * real Stripe customer (`isStaleCustomerId` in `stripe.ts`).
 */
export async function getBillingCustomerIdNoMigrate(userId: string): Promise<string | null> {
  if (!userId) return null;
  const row = await queryOne<{ customerId: string | null }>(
    `SELECT billing_customer_id AS customerId FROM users WHERE id = ?`,
    [userId],
  ).catch(() => null);
  return row?.customerId ?? null;
}

/** Hours this account has generated since the first of the month. */
export async function monthlyUsage(userId: string, now = new Date()): Promise<UsageThisMonth> {
  const { generated, held } = await monthlyCharacters(userId, now);
  return {
    hours: audioHoursForChars(generated),
    ...(held ? { reservedHours: audioHoursForChars(held) } : {}),
  };
}

/** Whether any usage rows exist this month, for a usage display. */
export async function hasUsageThisMonth(userId: string, now = new Date()): Promise<boolean> {
  const usage = await monthlyUsage(userId, now);
  return usage.hours > 0;
}

export interface BillingAccount {
  userId: string;
  customerId: string | null;
  email: string | null;
  name: string | null;
  planId: PaidPlanId | null;
  renewsAt: number | null;
  subscriptionId: string | null;
  status: string | null;
  cancelAt: number | null;
  paymentFailed: boolean;
  customerGeneration: number;
  checkoutAttempt: string | null;
  checkoutPlan: PaidPlanId | null;
  checkoutOrigin: string | null;
  checkoutSessionId: string | null;
}

type AccountRow = Omit<BillingAccount, "paymentFailed"> & { paymentFailed: number };
type OwnerRow = AccountRow & { eventAt: number | null; eventPriority: number };

const ACCOUNT_COLUMNS = `id AS userId, billing_customer_id AS customerId, email, name,
  plan_id AS planId, plan_renews_at AS renewsAt, billing_subscription_id AS subscriptionId,
  billing_status AS status, billing_cancel_at AS cancelAt, billing_payment_failed AS paymentFailed,
  billing_customer_generation AS customerGeneration, billing_checkout_attempt AS checkoutAttempt,
  billing_checkout_plan AS checkoutPlan, billing_checkout_origin AS checkoutOrigin,
  billing_checkout_session_id AS checkoutSessionId`;

export async function getBillingAccount(userId: string): Promise<BillingAccount | null> {
  if (!userId) return null;
  await ensureBillingSchema();
  const row = await queryOne<AccountRow>(`SELECT ${ACCOUNT_COLUMNS} FROM users WHERE id = ?`, [userId]);
  return row ? { ...row, paymentFailed: Boolean(row.paymentFailed) } : null;
}

// Legacy grants share the plan columns; only Stripe writes the event clock.
const LEGACY_GRANT = `billing_customer_id IS NULL AND billing_subscription_id IS NULL AND billing_event_at IS NULL
  AND billing_grant_plan_id IS NULL AND plan_id IN ('go', 'premium')`;
const PREVIOUS_PROVIDER_PLAN = `billing_customer_id IS NOT NULL AND substr(billing_customer_id, 1, 4) <> 'cus_'
  AND billing_grant_plan_id IS NULL AND plan_id IN ('go', 'premium') AND plan_renews_at IS NOT NULL`;
const CAPTURE_GRANT = `billing_grant_plan_id = CASE WHEN ${LEGACY_GRANT} OR (${PREVIOUS_PROVIDER_PLAN})
    THEN plan_id ELSE billing_grant_plan_id END,
  billing_grant_renews_at = CASE WHEN ${LEGACY_GRANT} OR (${PREVIOUS_PROVIDER_PLAN})
    THEN plan_renews_at ELSE billing_grant_renews_at END`;
// Clearing a customer before Checkout must not erase a plan the account
// already carries, even when the stored id was a Stripe `cus_…` that is gone.
// A scheduled cancellation still ends that plan at the earlier of the two dates.
const CAPTURE_CLEAR_GRANT = `billing_grant_plan_id = CASE WHEN billing_grant_plan_id IS NULL
      AND plan_id IN ('go', 'premium')
    THEN plan_id ELSE billing_grant_plan_id END,
  billing_grant_renews_at = CASE WHEN billing_grant_plan_id IS NULL
      AND plan_id IN ('go', 'premium')
    THEN CASE WHEN plan_renews_at IS NOT NULL AND billing_cancel_at IS NOT NULL
        AND billing_cancel_at < plan_renews_at
      THEN billing_cancel_at ELSE plan_renews_at END
    ELSE billing_grant_renews_at END`;
const UNBIND_GRANT_PLAN = `plan_id = CASE WHEN ${LEGACY_GRANT} THEN NULL ELSE plan_id END,
  plan_renews_at = CASE WHEN ${LEGACY_GRANT} THEN NULL ELSE plan_renews_at END`;

export async function bindBillingCustomer(userId: string, expectedGeneration: number, customerId: string): Promise<void> {
  await ensureBillingSchema();
  await execute(
    `UPDATE users SET ${CAPTURE_GRANT}, ${UNBIND_GRANT_PLAN}, billing_customer_id = ?
      WHERE id = ? AND billing_customer_generation = ? AND billing_customer_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM billing_retired_customers WHERE customer_id = ?)`,
    [customerId, userId, expectedGeneration, customerId]
  );
}

const CLEAR_CHECKOUT = `billing_checkout_attempt = NULL, billing_checkout_plan = NULL,
  billing_checkout_origin = NULL, billing_checkout_session_id = NULL`;

export async function clearBillingCustomer(userId: string, customerId: string): Promise<void> {
  await ensureBillingSchema();
  await executeBatch([
    {
      sql: `INSERT OR IGNORE INTO billing_retired_customers
              SELECT billing_customer_id FROM users WHERE id = ? AND billing_customer_id = ?`,
      args: [userId, customerId],
    },
    {
      sql: `UPDATE users SET ${CAPTURE_CLEAR_GRANT}, billing_customer_id = NULL,
              billing_customer_generation = billing_customer_generation + 1,
              plan_id = NULL, plan_renews_at = NULL, billing_subscription_id = NULL, billing_event_at = NULL,
              billing_event_priority = 0, billing_status = NULL, billing_cancel_at = NULL, billing_payment_failed = 0,
              ${CLEAR_CHECKOUT}
            WHERE id = ? AND billing_customer_id = ?`,
      args: [userId, customerId],
    },
  ]);
}

export type ApplySubscriptionResult = "applied" | "duplicate" | "ignored" | "no_match";

// Stripe timestamps have one-second resolution. Terminal and payment events
// take precedence over a same-second subscription snapshot. The invoice and
// resume ranks sit above a clean subscription snapshot because only those
// confirm payment or a resumed subscription; a terminal clear outranks even
// them so a stale active event cannot re-grant a revoked subscription.
const EVENT_PRIORITY_TERMINAL = 6;
const EVENT_PRIORITY_PAYMENT = 5;

function eventPriority(state: Exclude<SubscriptionState, { kind: "bind" }>): number {
  if (state.kind === "clear" && state.status !== "paused") return EVENT_PRIORITY_TERMINAL;
  if (state.kind === "set" && (state.resumed || state.source === "invoice")) return EVENT_PRIORITY_PAYMENT;
  if (state.kind === "set" && !state.paymentFailed && state.cancelAt == null) return 4;
  if (state.kind === "hold" && state.paymentFailed) return 3;
  if (state.kind === "set" || state.kind === "clear") return 2;
  return 1;
}

export async function applySubscriptionState(state: SubscriptionState): Promise<ApplySubscriptionResult> {
  await ensureBillingSchema();
  return transaction(async (tx) => {
    const inserted = await tx.execute(`INSERT OR IGNORE INTO billing_events VALUES (?)`, [state.eventId]);
    if (!inserted.rowsAffected) return "duplicate";
    if (await tx.queryOne(`SELECT 1 FROM billing_retired_customers WHERE customer_id = ?`, [state.customerId])) {
      return "ignored";
    }

    const owners = await tx.query<OwnerRow>(
      `SELECT ${ACCOUNT_COLUMNS}, billing_event_at AS eventAt, billing_event_priority AS eventPriority
        FROM users WHERE ${state.userId ? "id" : "billing_customer_id"} = ? LIMIT 2`,
      [state.userId ?? state.customerId]
    );
    if (!owners.length) {
      if (state.userId && await tx.queryOne(`SELECT 1 FROM users WHERE billing_customer_id = ?`, [state.customerId])) {
        return "ignored";
      }
      await tx.execute(`DELETE FROM billing_events WHERE event_id = ?`, [state.eventId]);
      return "no_match";
    }
    const owner = owners[0];
    if (owners.length !== 1 || !owner) return "ignored";

    // A stored id from another provider is stale: Polar customers were UUIDs
    // and its subscriptions were UUIDs, so neither can name Stripe state.
    // A new Stripe customer or subscription replaces them instead of being
    // rejected as a different live account.
    const staleCustomer = Boolean(owner.customerId && !isStripeCustomerId(owner.customerId));
    if (owner.customerId && !staleCustomer && owner.customerId !== state.customerId) return "ignored";
    if (state.customerGeneration !== null && state.customerGeneration !== owner.customerGeneration) return "ignored";
    if (!owner.customerId && owner.customerGeneration > 0) return "ignored";

    if (state.kind === "bind") {
      if (owner.checkoutSessionId && owner.checkoutSessionId !== state.sessionId) return "ignored";
      if (owner.checkoutAttempt && state.checkoutAttempt && owner.checkoutAttempt !== state.checkoutAttempt) return "ignored";
      await tx.execute(
        `UPDATE users SET ${CAPTURE_GRANT}, ${UNBIND_GRANT_PLAN}, billing_customer_id = ? WHERE id = ?`,
        [state.customerId, owner.userId]
      );
      return "applied";
    }

    const switching = Boolean(owner.subscriptionId && owner.subscriptionId !== state.subscriptionId);
    const legacySubscription = Boolean(
      switching && owner.subscriptionId && !owner.subscriptionId.startsWith("sub_")
    );
    const previousProvider = staleCustomer || legacySubscription;
    if (await tx.queryOne(`SELECT 1 FROM billing_retired_subscriptions WHERE subscription_id = ?`, [state.subscriptionId])) {
      return "ignored";
    }
    if (switching && !previousProvider && (isLiveSubscriptionStatus(owner.status) || state.kind === "clear")) {
      return "ignored";
    }
    if (state.kind === "clear" && !state.planId && !owner.subscriptionId) return "ignored";
    if (state.source === "invoice" && !state.planId && owner.subscriptionId !== state.subscriptionId) return "ignored";
    if (!previousProvider && owner.checkoutAttempt && owner.subscriptionId !== state.subscriptionId &&
        state.checkoutAttempt && owner.checkoutAttempt !== state.checkoutAttempt) return "ignored";
    if (!previousProvider && owner.status === "paused" && state.source === "invoice") return "ignored";

    const priority = eventPriority(state);
    const ownerEventAt = previousProvider ? null : owner.eventAt;
    const ownerEventPriority = previousProvider ? 0 : owner.eventPriority;
    if (ownerEventAt !== null && state.eventAt < ownerEventAt) return "ignored";
    if (ownerEventAt === state.eventAt && priority <= ownerEventPriority) {
      // An invoice can arrive first in the same second; it has no cancellation facts.
      if (!switching && ownerEventPriority === EVENT_PRIORITY_PAYMENT &&
          state.source === "subscription" && state.cancelAt !== undefined) {
        await tx.execute(`UPDATE users SET billing_cancel_at = ? WHERE id = ?`, [
          state.cancelAt ?? (state.cancelAtPeriodEnd ? owner.renewsAt : null), owner.userId,
        ]);
        return "applied";
      }
      return "ignored";
    }

    const inherited = !switching && !previousProvider &&
      (owner.subscriptionId !== null || owner.eventAt !== null);
    const existingPlan = inherited ? owner.planId : null;
    const existingEnd = inherited ? owner.renewsAt : null;
    const paymentHeld = inherited && Boolean(owner.paymentFailed);
    const maySet = state.kind === "set" && (!paymentHeld || state.source === "invoice" || state.resumed);
    // Stripe can roll the subscription's period forward before collecting the
    // invoice. For an existing paid period, the invoice confirms any extension.
    const snapshotEnd = state.source === "subscription" && !state.resumed && existingEnd !== null &&
      state.renewsAt !== null && state.renewsAt > existingEnd ? existingEnd : state.renewsAt;
    const staleInvoice = state.source === "invoice" && state.kind === "set" && existingEnd !== null &&
      state.renewsAt !== null && state.renewsAt < existingEnd;
    if (staleInvoice) return "ignored";
    const renewsAt = state.kind === "clear" ? null : maySet ? snapshotEnd ?? existingEnd : existingEnd;
    const planId = state.kind === "clear" ? null : maySet ? state.planId : existingPlan;
    const cancelAt = state.cancelAt === undefined ? (switching || previousProvider ? null : owner.cancelAt)
      : state.cancelAt ?? (state.cancelAtPeriodEnd ? owner.cancelAt ?? renewsAt : null);
    const paymentFailed = state.paymentFailed ?? (state.kind === "clear" || state.resumed ? false : paymentHeld);

    await tx.execute(
      `UPDATE users SET ${CAPTURE_GRANT}, plan_id = ?, plan_renews_at = ?, billing_customer_id = ?,
         billing_subscription_id = ?, billing_status = ?, billing_cancel_at = ?, billing_payment_failed = ?,
         billing_event_at = ?, billing_event_priority = ? WHERE id = ?`,
      [planId, renewsAt, state.customerId, state.subscriptionId,
        state.status ?? (switching || previousProvider ? null : owner.status),
        cancelAt, Number(paymentFailed), state.eventAt, priority, owner.userId]
    );
    if (state.kind === "clear" && !isLiveSubscriptionStatus(state.status)) {
      await tx.execute(`INSERT OR IGNORE INTO billing_retired_subscriptions VALUES (?)`, [state.subscriptionId]);
    }
    return "applied";
  });
}
