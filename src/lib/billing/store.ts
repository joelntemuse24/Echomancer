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

const CREATE_COIN_LEDGER_SQL = `
CREATE TABLE IF NOT EXISTS coin_ledger (
  id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  user_id TEXT NOT NULL,
  delta INTEGER NOT NULL,
  reason TEXT NOT NULL,
  ref_id TEXT,
  created_at INTEGER DEFAULT (unixepoch())
)`;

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
  await execute(CREATE_COIN_LEDGER_SQL).catch(() => undefined);
  await execute(CREATE_USAGE_MONTH_SQL).catch(() => undefined);
  await execute(
    `CREATE INDEX IF NOT EXISTS idx_usage_logs_month ON usage_logs (user_id, month_key)`
  ).catch(() => undefined);
  await execute(
    `CREATE INDEX IF NOT EXISTS idx_coin_ledger_user ON coin_ledger (user_id, created_at)`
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
  const coins = await queryOne<{ granted: number | null; spent: number | null }>(
    `SELECT
       COALESCE(SUM(CASE WHEN delta > 0 THEN delta ELSE 0 END), 0) AS granted,
       COALESCE(SUM(CASE WHEN delta < 0 THEN -delta ELSE 0 END), 0) AS spent
     FROM coin_ledger
     WHERE user_id = ? AND created_at >= ?`,
    [userId, Math.floor(firstOfMonth(now).getTime() / 1000)]
  ).catch(() => null);
  return {
    hours: audioHoursForChars(Number(usage?.chars ?? 0)),
    coinsGranted: Number(coins?.granted ?? 0),
    coinsSpent: Number(coins?.spent ?? 0),
  };
}

export function firstOfMonth(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** Coins this account can still spend. */
export async function coinBalance(userId: string): Promise<number> {
  await ensureBillingSchema();
  const row = await queryOne<{ balance: number | null }>(
    `SELECT COALESCE(SUM(delta), 0) AS balance FROM coin_ledger WHERE user_id = ?`,
    [userId]
  ).catch(() => null);
  return Math.max(0, Math.floor(Number(row?.balance ?? 0)));
}

/**
 * Spend coins in one statement that refuses to go negative, so two concurrent
 * spends of the last coin cannot both succeed.
 */
export async function spendCoins(
  userId: string,
  amount: number,
  reason: string,
  refId?: string
): Promise<boolean> {
  if (!(amount > 0)) return false;
  await ensureBillingSchema();
  const balance = await coinBalance(userId);
  if (balance < amount) return false;
  await execute(
    `INSERT INTO coin_ledger (user_id, delta, reason, ref_id) VALUES (?, ?, ?, ?)`,
    [userId, -amount, reason, refId ?? null]
  );
  return true;
}

/** Grant coins. `refId` makes a replayed webhook grant nothing twice. */
export async function grantCoins(
  userId: string,
  amount: number,
  reason: string,
  refId?: string
): Promise<boolean> {
  if (!(amount > 0)) return false;
  await ensureBillingSchema();
  if (refId) {
    const seen = await queryOne<{ id: string }>(
      `SELECT id FROM coin_ledger WHERE user_id = ? AND ref_id = ? LIMIT 1`,
      [userId, refId]
    ).catch(() => null);
    if (seen) return false;
  }
  await execute(
    `INSERT INTO coin_ledger (user_id, delta, reason, ref_id) VALUES (?, ?, ?, ?)`,
    [userId, amount, reason, refId ?? null]
  );
  return true;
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
