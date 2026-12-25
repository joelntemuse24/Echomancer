/**
 * The tier a person is on, read from storage.
 *
 * `billing_plans` holds the subscription; `usage_logs` already records every
 * action with its character count, so the month's hours are a query rather
 * than a counter that can drift.
 */

import { execute, queryOne } from "@/lib/turso";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";
import {
  audioHoursForChars,
  resolvePlan,
  type Plan,
  type UsageThisMonth,
} from "@/lib/billing/plans";
import type { SubscriptionState } from "@/lib/billing/stripe-events";
import { takehomeCharsThisMonth } from "@/lib/billing/usage";

const CREATE_BILLING_COLUMNS = `
ALTER TABLE users ADD COLUMN plan_id TEXT;
ALTER TABLE users ADD COLUMN plan_renews_at INTEGER;
ALTER TABLE users ADD COLUMN billing_customer_id TEXT;
ALTER TABLE users ADD COLUMN billing_event_at INTEGER;
`;

/**
 * `month_key` makes a month's usage one indexed range read. Without it every
 * quota check scans a person's whole history.
 */
const CREATE_USAGE_MONTH_SQL = `
ALTER TABLE usage_logs ADD COLUMN month_key TEXT
`;

const CREATE_USAGE_JOB_SQL = `
ALTER TABLE usage_logs ADD COLUMN job_id TEXT
`;

/** `YYYY-MM` in UTC. One definition, so a quota and a read agree. */
export function monthKey(now = new Date()): string {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

let ensured = false;

/** A fresh in-memory database per test needs the columns added again. */
export function resetBillingSchemaCache(): void {
  ensured = false;
}

async function usageColumnsReady(): Promise<boolean> {
  const probe = await queryOne<{ present: number }>(
    `SELECT COUNT(*) AS present FROM pragma_table_info('usage_logs')
      WHERE name IN ('month_key', 'job_id')`
  ).catch(() => null);
  return Number(probe?.present ?? 0) >= 2;
}

export async function ensureBillingSchema(): Promise<void> {
  if (ensured) return;
  // Probe first, flag last: setting `ensured` before the ALTERs would cache
  // a transient failure (or a database that was reset under us) for the life
  // of the process, and every later read would fail on missing columns. A
  // probe that errors for any other reason reads as "not ready" too, so the
  // next call retries instead of trusting a stale flag.
  const probe = await queryOne<{ present: number }>(
    `SELECT COUNT(*) AS present FROM pragma_table_info('users')
      WHERE name IN ('plan_id', 'plan_renews_at', 'billing_customer_id', 'billing_event_at')`
  ).catch(() => null);
  const usageReady = await usageColumnsReady();
  if (probe && Number(probe.present) >= 4 && usageReady) {
    await execute(
      `UPDATE usage_logs
          SET month_key = strftime('%Y-%m', created_at, 'unixepoch')
        WHERE (month_key IS NULL OR month_key = '')
          AND created_at IS NOT NULL`
    ).catch(() => undefined);
    ensured = true;
    return;
  }
  await ensureTtsJobColumns().catch(() => undefined);
  // Columns are added one at a time; a database that already has them answers
  // "duplicate column" and that is not an error here.
  for (const statement of CREATE_BILLING_COLUMNS.split(";")) {
    const sql = statement.trim();
    if (!sql) continue;
    await execute(sql).catch(() => undefined);
  }
  await execute(CREATE_USAGE_MONTH_SQL).catch(() => undefined);
  await execute(CREATE_USAGE_JOB_SQL).catch(() => undefined);
  await execute(
    `CREATE INDEX IF NOT EXISTS idx_usage_logs_month ON usage_logs (user_id, month_key)`
  ).catch(() => undefined);
  await execute(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_logs_job_action
       ON usage_logs (job_id, action)`
  ).catch(() => undefined);
  // Rows written before `month_key` existed, or by the old fallback insert,
  // are invisible to a quota that filters on that column.
  await execute(
    `UPDATE usage_logs
        SET month_key = strftime('%Y-%m', created_at, 'unixepoch')
      WHERE (month_key IS NULL OR month_key = '')
        AND created_at IS NOT NULL`
  ).catch(() => undefined);
  ensured = await usageColumnsReady();
}

export async function getPlan(userId: string, now = Date.now()): Promise<Plan> {
  if (!userId) return resolvePlan(null, now);
  await ensureBillingSchema();
  const row = await queryOne<{ plan_id: string | null; plan_renews_at: number | null }>(
    `SELECT plan_id, plan_renews_at FROM users WHERE id = ?`,
    [userId]
  ).catch(() => null);
  return resolvePlan({ planId: row?.plan_id, planRenewsAt: row?.plan_renews_at }, now);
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
  const row = await queryOne<{ plan_id: string | null; plan_renews_at: number | null }>(
    `SELECT plan_id, plan_renews_at FROM users WHERE id = ?`,
    [userId]
  ).catch(() => null);
  if (!row) return null;
  return resolvePlan({ planId: row.plan_id, planRenewsAt: row.plan_renews_at }, now).id;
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
}

/** Who is at the checkout: the row a plan will be written onto. */
export async function getBillingAccount(userId: string): Promise<BillingAccount | null> {
  if (!userId) return null;
  await ensureBillingSchema();
  const row = await queryOne<{
    id: string;
    billing_customer_id: string | null;
    email: string | null;
    name: string | null;
  }>(
    `SELECT id, billing_customer_id, email, name FROM users WHERE id = ?`,
    [userId]
  ).catch(() => null);
  if (!row) return null;
  return {
    userId: row.id,
    customerId: row.billing_customer_id,
    email: row.email,
    name: row.name,
  };
}

/**
 * Which row an event belongs to.
 *
 * The metadata `user_id` is the strongest identity Stripe carries: when an
 * event has one, it names the account outright and the customer id is only
 * the value to bind. Matching on `(id = ? OR billing_customer_id = ?)`
 * instead would update *both* rows when two accounts ever shared a customer
 * id, granting one payment twice. The customer lookup is the fallback for
 * events with no metadata, and only those.
 */
function ownerWhere(state: SubscriptionState): { sql: string; params: string[] } {
  if (state.userId) return { sql: `id = ?`, params: [state.userId] };
  return { sql: `billing_customer_id = ?`, params: [state.customerId ?? ""] };
}

/**
 * Write one event's effect. A replayed event is byte-identical, so it lands
 * on the same values; an event older than the last one applied is dropped,
 * so a late `subscription.updated` cannot re-grant a plan after a
 * cancellation has already cleared it.
 *
 * The comparison is strict (`<`, first event wins on a tie): Stripe's
 * `created` is second-granularity, and checkout, subscription and invoice
 * events for one purchase land within the same second, in any delivery
 * order. Allowing an equal timestamp would let a replayed `updated` undo a
 * `deleted` from that same second. A byte-identical replay arriving with an
 * equal timestamp is the one casualty — it is already a no-op by value, so
 * dropping it changes nothing.
 *
 * Only the events that decide a plan move `billing_event_at`. Binding a
 * customer is monotone and does not touch the clock: checkout and the
 * subscription it creates are created seconds apart in either order, and the
 * earlier timestamp must not be able to hide the plan.
 *
 * A `set` event with no renewal date (a shape this mapper could not read
 * one from) keeps the stored date rather than overwriting it with null,
 * which `resolvePlan` would read as lapsed. A `clear` still nulls it.
 *
 * Returns how many rows changed. Zero means no account owned that customer,
 * which is logged and still answered 2xx so Stripe does not retry forever.
 */
export async function applySubscriptionState(state: SubscriptionState): Promise<number> {
  await ensureBillingSchema();
  const owner = ownerWhere(state);

  if (state.kind === "bind") {
    const result = await execute(
      `UPDATE users
          SET billing_customer_id = COALESCE(billing_customer_id, ?)
        WHERE ${owner.sql}`,
      [state.customerId, ...owner.params]
    );
    return result.rowsAffected;
  }

  const planId = state.kind === "set" ? state.planId : null;
  if (state.kind === "set") {
    const result = await execute(
      `UPDATE users
          SET plan_id = ?,
              plan_renews_at = COALESCE(?, plan_renews_at),
              billing_customer_id = COALESCE(billing_customer_id, ?),
              billing_event_at = ?
        WHERE ${owner.sql}
          AND (billing_event_at IS NULL OR billing_event_at < ?)`,
      [planId, state.renewsAt, state.customerId, state.eventAt, ...owner.params, state.eventAt]
    );
    return result.rowsAffected;
  }
  const result = await execute(
    `UPDATE users
        SET plan_id = NULL,
            plan_renews_at = NULL,
            billing_customer_id = COALESCE(billing_customer_id, ?),
            billing_event_at = ?
      WHERE ${owner.sql}
        AND (billing_event_at IS NULL OR billing_event_at < ?)`,
    [state.customerId, state.eventAt, ...owner.params, state.eventAt]
  );
  return result.rowsAffected;
}
