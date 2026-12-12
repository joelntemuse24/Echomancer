/**
 * The tier a person is on, read from storage.
 *
 * `billing_plans` holds the subscription; `usage_logs` already records every
 * action with its character count, so the month's hours are a query rather
 * than a counter that can drift.
 */

import { execute, query, queryOne } from "@/lib/turso";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";
import {
  audioHoursForChars,
  resolvePlan,
  type Plan,
  type UsageThisMonth,
} from "@/lib/billing/plans";
import type { SubscriptionState } from "@/lib/billing/stripe-events";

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

export async function ensureBillingSchema(): Promise<void> {
  if (ensured) return;
  ensured = true;
  await ensureTtsJobColumns().catch(() => undefined);
  // Columns are added one at a time; a database that already has them answers
  // "duplicate column" and that is not an error here.
  for (const statement of CREATE_BILLING_COLUMNS.split(";")) {
    const sql = statement.trim();
    if (!sql) continue;
    await execute(sql).catch(() => undefined);
  }
  await execute(CREATE_USAGE_MONTH_SQL).catch(() => undefined);
  await execute(
    `CREATE INDEX IF NOT EXISTS idx_usage_logs_month ON usage_logs (user_id, month_key)`
  ).catch(() => undefined);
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

/** Hours this account has generated since the first of the month. */
export async function monthlyUsage(userId: string, now = new Date()): Promise<UsageThisMonth> {
  await ensureBillingSchema();
  const key = monthKey(now);
  const usage = await queryOne<{ chars: number | null }>(
    `SELECT COALESCE(SUM(chars_processed), 0) AS chars
       FROM usage_logs
      WHERE user_id = ? AND month_key = ?`,
    [userId, key]
  ).catch(() => null);
  return { hours: audioHoursForChars(Number(usage?.chars ?? 0)) };
}

/** Whether any usage rows exist this month, for a usage display. */
export async function hasUsageThisMonth(userId: string, now = new Date()): Promise<boolean> {
  await ensureBillingSchema();
  const rows = await query<{ id: string }>(
    `SELECT id FROM usage_logs WHERE user_id = ? AND month_key = ? LIMIT 1`,
    [userId, monthKey(now)]
  ).catch(() => []);
  return rows.length > 0;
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
 * Write one event's effect. A replayed event is byte-identical, so the write
 * lands on the same values; an event older than the last one applied is
 * dropped, so a late `subscription.updated` cannot re-grant a plan after a
 * cancellation has already cleared it.
 *
 * Only the events that decide a plan move `billing_event_at`. Binding a
 * customer is monotone and does not touch the clock: checkout and the
 * subscription it creates are created seconds apart in either order, and the
 * earlier timestamp must not be able to hide the plan.
 *
 * Returns how many rows changed. Zero means no account owned that customer,
 * which is logged and still answered 2xx so Stripe does not retry forever.
 */
export async function applySubscriptionState(state: SubscriptionState): Promise<number> {
  await ensureBillingSchema();
  const owner = `(id = ? OR billing_customer_id = ?)`;

  if (state.kind === "bind") {
    const result = await execute(
      `UPDATE users
          SET billing_customer_id = COALESCE(billing_customer_id, ?)
        WHERE ${owner}`,
      [state.customerId, state.userId, state.customerId]
    );
    return result.rowsAffected;
  }

  const planId = state.kind === "set" ? state.planId : null;
  const result = await execute(
    `UPDATE users
        SET plan_id = ?,
            plan_renews_at = ?,
            billing_customer_id = COALESCE(billing_customer_id, ?),
            billing_event_at = ?
      WHERE ${owner}
        AND (billing_event_at IS NULL OR billing_event_at <= ?)`,
    [
      planId,
      state.renewsAt,
      state.customerId,
      state.eventAt,
      state.userId,
      state.customerId,
      state.eventAt,
    ]
  );
  return result.rowsAffected;
}
