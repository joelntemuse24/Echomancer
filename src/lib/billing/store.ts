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

const CREATE_BILLING_COLUMNS = `
ALTER TABLE users ADD COLUMN plan_id TEXT;
ALTER TABLE users ADD COLUMN plan_renews_at INTEGER;
ALTER TABLE users ADD COLUMN billing_customer_id TEXT;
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
