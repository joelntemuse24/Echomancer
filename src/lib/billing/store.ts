import { execute, executeBatch, query, queryOne, transaction } from "@/lib/turso";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";
import {
  audioHoursForChars,
  resolvePlan,
  type Plan,
  type UsageThisMonth,
} from "@/lib/billing/plans";
import { isLiveSubscriptionStatus, type SubscriptionState } from "@/lib/billing/stripe-events";
import type { PaidPlanId } from "@/lib/billing/stripe";
import { takehomeCharsThisMonth } from "@/lib/billing/usage";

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
const USAGE_COLUMNS = { month_key: "TEXT", job_id: "TEXT" };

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
  await execute(`CREATE TABLE IF NOT EXISTS stripe_events (event_id TEXT PRIMARY KEY)`);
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

/** Hours this account has generated since the first of the month. */
export async function monthlyUsage(userId: string, now = new Date()): Promise<UsageThisMonth> {
  const chars = await takehomeCharsThisMonth(userId, now);
  return { hours: audioHoursForChars(chars) };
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
const CAPTURE_GRANT = `billing_grant_plan_id = CASE WHEN ${LEGACY_GRANT} THEN plan_id ELSE billing_grant_plan_id END,
  billing_grant_renews_at = CASE WHEN ${LEGACY_GRANT} THEN plan_renews_at ELSE billing_grant_renews_at END`;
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
      sql: `UPDATE users SET ${CAPTURE_GRANT}, billing_customer_id = NULL,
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
// take precedence over a same-second subscription snapshot.
function eventPriority(state: Exclude<SubscriptionState, { kind: "bind" }>): number {
  if (state.kind === "clear") return 4;
  if (state.resumed || (state.kind === "set" && state.source === "invoice")) return 3;
  if (state.paymentFailed) return 2;
  return 1;
}

export async function applySubscriptionState(state: SubscriptionState): Promise<ApplySubscriptionResult> {
  await ensureBillingSchema();
  return transaction(async (tx) => {
    const inserted = await tx.execute(`INSERT OR IGNORE INTO stripe_events VALUES (?)`, [state.eventId]);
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
      await tx.execute(`DELETE FROM stripe_events WHERE event_id = ?`, [state.eventId]);
      return "no_match";
    }
    const owner = owners[0];
    if (owners.length !== 1 || !owner) return "ignored";
    if (owner.customerId && owner.customerId !== state.customerId) return "ignored";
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
    if (await tx.queryOne(`SELECT 1 FROM billing_retired_subscriptions WHERE subscription_id = ?`, [state.subscriptionId])) {
      return "ignored";
    }
    if (switching && (isLiveSubscriptionStatus(owner.status) || state.kind === "clear")) return "ignored";
    if (state.kind === "clear" && !state.planId && !owner.subscriptionId) return "ignored";
    if (state.source === "invoice" && !state.planId && owner.subscriptionId !== state.subscriptionId) return "ignored";
    if (owner.checkoutAttempt && owner.subscriptionId !== state.subscriptionId && state.checkoutAttempt &&
        owner.checkoutAttempt !== state.checkoutAttempt) return "ignored";
    if (owner.status === "paused" && state.source === "invoice") return "ignored";

    const priority = eventPriority(state);
    if (owner.eventAt !== null && state.eventAt < owner.eventAt) return "ignored";
    if (owner.eventAt === state.eventAt && priority <= owner.eventPriority) {
      // An invoice can arrive first in the same second; it has no cancellation facts.
      if (!switching && owner.eventPriority === 3 && state.source === "subscription" && state.cancelAt !== undefined) {
        await tx.execute(`UPDATE users SET billing_cancel_at = ? WHERE id = ?`, [
          state.cancelAt ?? (state.cancelAtPeriodEnd ? owner.renewsAt : null), owner.userId,
        ]);
        return "applied";
      }
      return "ignored";
    }

    const inherited = !switching && (owner.subscriptionId !== null || owner.eventAt !== null);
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
    const cancelAt = state.cancelAt === undefined ? (switching ? null : owner.cancelAt)
      : state.cancelAt ?? (state.cancelAtPeriodEnd ? owner.cancelAt ?? renewsAt : null);
    const paymentFailed = state.paymentFailed ?? (state.kind === "clear" || state.resumed ? false : paymentHeld);

    await tx.execute(
      `UPDATE users SET ${CAPTURE_GRANT}, plan_id = ?, plan_renews_at = ?, billing_customer_id = ?,
         billing_subscription_id = ?, billing_status = ?, billing_cancel_at = ?, billing_payment_failed = ?,
         billing_event_at = ?, billing_event_priority = ? WHERE id = ?`,
      [planId, renewsAt, state.customerId, state.subscriptionId, state.status ?? (switching ? null : owner.status),
        cancelAt, Number(paymentFailed), state.eventAt, priority, owner.userId]
    );
    if (state.kind === "clear" && !isLiveSubscriptionStatus(state.status)) {
      await tx.execute(`INSERT OR IGNORE INTO billing_retired_subscriptions VALUES (?)`, [state.subscriptionId]);
    }
    return "applied";
  });
}
