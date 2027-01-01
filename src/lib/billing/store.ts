import { execute, query, queryOne, transaction } from "@/lib/turso";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";
import {
  audioHoursForChars,
  isLiveSubscriptionStatus,
  resolvePlan,
  type Plan,
  type UsageThisMonth,
} from "@/lib/billing/plans";
import type { SubscriptionState } from "@/lib/billing/polar-events";
import type { PaidPlanId } from "@/lib/billing/polar";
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
  await execute(`CREATE TABLE IF NOT EXISTS billing_events (event_id TEXT PRIMARY KEY)`);
  await execute(`CREATE TABLE IF NOT EXISTS billing_retired_subscriptions (subscription_id TEXT PRIMARY KEY)`);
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
  const paidEnd = end != null && row.billing_cancel_at != null ? Math.min(end, row.billing_cancel_at) : end;
  const paid = resolvePlan({ planId: row.plan_id, planRenewsAt: paidEnd }, now);
  const grant = resolvePlan({ planId: row.billing_grant_plan_id, planRenewsAt: row.billing_grant_renews_at }, now);
  return grant.id === "premium" || paid.id === "standard" ? grant : paid;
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
 * real Polar customer (`isStaleCustomerId` in `polar.ts`).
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
}

type AccountRow = Omit<BillingAccount, "paymentFailed"> & { paymentFailed: number };
type OwnerRow = AccountRow & { eventAt: number | null; eventPriority: number };

const ACCOUNT_COLUMNS = `id AS userId, billing_customer_id AS customerId, email, name,
  plan_id AS planId, plan_renews_at AS renewsAt, billing_subscription_id AS subscriptionId,
  billing_status AS status, billing_cancel_at AS cancelAt, billing_payment_failed AS paymentFailed`;

export async function getBillingAccount(userId: string): Promise<BillingAccount | null> {
  if (!userId) return null;
  await ensureBillingSchema();
  const row = await queryOne<AccountRow>(`SELECT ${ACCOUNT_COLUMNS} FROM users WHERE id = ?`, [userId]);
  return row ? { ...row, paymentFailed: Boolean(row.paymentFailed) } : null;
}

// Legacy grants share the plan columns; only billing events write the event clock.
const LEGACY_GRANT = `billing_customer_id IS NULL AND billing_subscription_id IS NULL AND billing_event_at IS NULL
  AND billing_grant_plan_id IS NULL AND plan_id IN ('go', 'premium')`;
const CAPTURE_GRANT = `billing_grant_plan_id = CASE WHEN ${LEGACY_GRANT} THEN plan_id ELSE billing_grant_plan_id END,
  billing_grant_renews_at = CASE WHEN ${LEGACY_GRANT} THEN plan_renews_at ELSE billing_grant_renews_at END`;

export type ApplySubscriptionResult = "applied" | "duplicate" | "ignored" | "no_match";

/**
 * Lifecycle rank, used only to break a tie at the same ordering clock.
 *
 * Events generated together can share one clock value (Polar sends a
 * `subscription.updated` beside each lifecycle event): a past-due and its
 * active recovery, or a period-end cancellation and its uncancel, may
 * carry identical timestamps, and deliveries can arrive out of order. The
 * rank favours the later-lifecycle, recovered form — a clean active
 * snapshot (recovery, uncancel, resume) outranks the degraded forms it
 * replaces (past-due hold, scheduled cancellation, paused) — so whichever
 * of the pair lands second, the recovered state is the one kept and a
 * stale degraded snapshot cannot regress it. A terminal clear outranks
 * even a clean snapshot, so a stale active cannot re-grant a revoked
 * subscription at the same clock. When the payload timestamp differs the
 * clock decides first and this rank never applies, so a genuinely later
 * past-due or cancellation still lands.
 */
function eventPriority(state: SubscriptionState): number {
  // Terminal/revoked clear: every `clear` except the resumable pause.
  if (state.kind === "clear" && state.status !== "paused") return 5;
  // Clean active/trialing snapshot: recovery, uncancel and resume all land
  // here (no payment failure, no scheduled cancellation).
  if (state.kind === "set" && !state.paymentFailed && state.cancelAt == null) return 4;
  if (state.kind === "hold" && state.paymentFailed) return 3;
  // Scheduled cancellation, and the paused clear a resume replaces.
  if (state.kind === "set" || state.kind === "clear") return 2;
  return 1;
}

export async function applySubscriptionState(state: SubscriptionState): Promise<ApplySubscriptionResult> {
  await ensureBillingSchema();
  return transaction(async (tx) => {
    const inserted = await tx.execute(`INSERT OR IGNORE INTO billing_events VALUES (?)`, [state.eventId]);
    if (!inserted.rowsAffected) return "duplicate";

    const owners = await tx.query<OwnerRow>(
      `SELECT ${ACCOUNT_COLUMNS}, billing_event_at AS eventAt, billing_event_priority AS eventPriority
        FROM users WHERE ${state.userId ? "id" : "billing_customer_id"} = ? LIMIT 2`,
      [state.userId ?? state.customerId]
    );
    if (!owners.length) {
      // Do not keep the delivery in the ledger: it matched no account, and
      // keeping it would make a later manual replay a "duplicate" even once
      // the account is linked. The webhook route still acknowledges the
      // delivery with 200, so Polar will not retry it on its own.
      await tx.execute(`DELETE FROM billing_events WHERE event_id = ?`, [state.eventId]);
      return "no_match";
    }
    const owner = owners[0];
    if (owners.length !== 1 || !owner) return "ignored";
    // The event is identified by the app user id (the external customer id),
    // so a customer id stored from a previous provider never blocks it: the
    // apply below simply replaces `billing_customer_id` with the new one.

    if (await tx.queryOne(`SELECT 1 FROM billing_retired_subscriptions WHERE subscription_id = ?`, [state.subscriptionId])) {
      return "ignored";
    }

    const differentSubscription = Boolean(
      owner.subscriptionId && owner.subscriptionId !== state.subscriptionId
    );
    // A `sub_…` id is a leftover from the previous provider. It names no
    // live subscription here, so a new provider's subscription replaces it
    // instead of being refused as a switch away from a live one.
    const legacySubscription = Boolean(
      differentSubscription && owner.subscriptionId?.startsWith("sub_")
    );
    const switching = differentSubscription;
    if (switching && !legacySubscription && (isLiveSubscriptionStatus(owner.status) || state.kind === "clear")) {
      return "ignored";
    }

    // Order only by the payload timestamp, for every delivery. The
    // subscription's `modified_at` is nullable in Polar's model, so a
    // degraded snapshot carrying it and a legitimate recovery/uncancel at
    // the same payload timestamp without it would compare different clocks
    // if `modified_at` were used when present: the recovery's clock would
    // read older and be dropped before the priority tie-break. Ties at the
    // same payload timestamp are instead settled by `eventPriority` below,
    // so mixed `modified_at` presence cannot matter. A genuinely later
    // payload timestamp still wins outright. `billing_event_at` stores this
    // ordering clock only.
    const eventClock = state.eventAt;
    const priority = eventPriority(state);
    if (owner.eventAt !== null && eventClock < owner.eventAt) return "ignored";
    if (owner.eventAt === eventClock && priority <= owner.eventPriority) return "ignored";

    const inherited = !switching && (owner.subscriptionId !== null || owner.eventAt !== null);
    const existingPlan = inherited ? owner.planId : null;
    const existingEnd = inherited ? owner.renewsAt : null;
    const paymentHeld = inherited && Boolean(owner.paymentFailed);
    const renewsAt =
      state.kind === "clear" ? null : state.kind === "set" ? state.renewsAt ?? existingEnd : existingEnd;
    const planId =
      state.kind === "clear" ? null : state.kind === "set" ? state.planId ?? existingPlan : existingPlan;
    const cancelAt =
      state.cancelAt === undefined ? (switching ? null : owner.cancelAt) : state.cancelAt;
    const paymentFailed =
      state.paymentFailed ?? (state.kind === "hold" ? paymentHeld : false);

    await tx.execute(
      `UPDATE users SET ${CAPTURE_GRANT}, plan_id = ?, plan_renews_at = ?, billing_customer_id = ?,
         billing_subscription_id = ?, billing_status = ?, billing_cancel_at = ?, billing_payment_failed = ?,
         billing_event_at = ?, billing_event_priority = ? WHERE id = ?`,
      [planId, renewsAt, state.customerId, state.subscriptionId, state.status ?? (switching ? null : owner.status),
         cancelAt, Number(paymentFailed), eventClock, priority, owner.userId]
    );
    if (state.kind === "clear" && !isLiveSubscriptionStatus(state.status)) {
      await tx.execute(`INSERT OR IGNORE INTO billing_retired_subscriptions VALUES (?)`, [state.subscriptionId]);
    }
    return "applied";
  });
}
