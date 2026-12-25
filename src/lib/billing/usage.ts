/**
 * Take-home usage is one row per finished book.
 *
 * Clone section logs and live-listen windows stay in `usage_logs` as
 * telemetry. The monthly hour quota counts `takehome_complete` only, so a
 * clone book is not billed twice and a missing completion row is not hidden
 * behind section telemetry.
 */

import { execute, query, queryOne } from "@/lib/turso";
import { ensureBillingSchema, monthKey } from "@/lib/billing/store";

const TAKEHOME_COMPLETE = "takehome_complete";

function utcMonthKeyFromUnix(seconds: number): string {
  const date = new Date(seconds * 1000);
  return monthKey(date);
}

function monthBounds(now: Date): { start: number; end: number } {
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000;
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) / 1000;
  return { start, end };
}

async function usageHasJobId(): Promise<boolean> {
  const row = await queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM pragma_table_info('usage_logs') WHERE name = 'job_id'`
  ).catch(() => null);
  return Number(row?.n ?? 0) > 0;
}

/**
 * Record a finished take-home once. A retry, a restart, or a second finalize
 * hits the unique `(job_id, action)` index and leaves the first row.
 */
export async function recordTakehomeUsage(input: {
  userId: string;
  jobId: string;
  charsProcessed: number;
  durationSeconds?: number | null;
  completedAt?: number;
}): Promise<void> {
  if (!input.userId || !input.jobId) return;
  await ensureBillingSchema();
  const completedAt = input.completedAt ?? Math.floor(Date.now() / 1000);
  const key = utcMonthKeyFromUnix(completedAt);
  const chars = Math.max(0, Math.floor(Number(input.charsProcessed) || 0));
  const duration =
    input.durationSeconds == null
      ? null
      : Math.max(0, Math.floor(Number(input.durationSeconds) || 0));

  if (await usageHasJobId()) {
    await execute(
      `INSERT INTO usage_logs (
         user_id, action, chars_processed, duration_seconds, month_key, job_id, created_at
       )
       SELECT ?, ?, ?, ?, ?, ?, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM usage_logs WHERE job_id = ? AND action = ?
       )`,
      [
        input.userId,
        TAKEHOME_COMPLETE,
        chars,
        duration,
        key,
        input.jobId,
        completedAt,
        input.jobId,
        TAKEHOME_COMPLETE,
      ]
    );
    return;
  }

  await execute(
    `INSERT INTO usage_logs (
       user_id, action, chars_processed, duration_seconds, month_key, created_at
     ) VALUES (?, ?, ?, ?, ?, ?)`,
    [input.userId, TAKEHOME_COMPLETE, chars, duration, key, completedAt]
  );
}

/**
 * Ready take-homes that never got a completion row still count. Older
 * completion rows have no `job_id`; attach those before inserting, so a
 * book that already logged usage is not counted twice.
 */
export async function reconcileReadyTakehomeUsage(userId: string): Promise<void> {
  if (!userId) return;
  await ensureBillingSchema();
  if (!(await usageHasJobId())) return;

  const jobs = await query<{
    id: string;
    char_count: number | null;
    created_at: number | null;
    updated_at: number | null;
    download_ready_at: number | null;
  }>(
    `SELECT id, char_count, created_at, updated_at, download_ready_at
       FROM jobs
      WHERE user_id = ?
        AND job_kind = 'takehome'
        AND status = 'ready'
        AND deleted_at IS NULL`,
    [userId]
  ).catch(() => []);

  if (jobs.length === 0) return;

  const existing = await query<{
    id: string;
    job_id: string | null;
    chars_processed: number | null;
    created_at: number | null;
  }>(
    `SELECT id, job_id, chars_processed, created_at
       FROM usage_logs
      WHERE user_id = ? AND action = ?`,
    [userId, TAKEHOME_COMPLETE]
  ).catch(() => []);

  const claimed = new Set(
    existing.map((row) => row.job_id).filter((id): id is string => Boolean(id))
  );
  const unmatched = existing.filter((row) => !row.job_id);

  for (const job of jobs) {
    if (claimed.has(job.id)) continue;
    const chars = Math.max(0, Math.floor(Number(job.char_count) || 0));
    const completedAt =
      Number(job.download_ready_at) ||
      Number(job.updated_at) ||
      Number(job.created_at) ||
      Math.floor(Date.now() / 1000);

    const matchIndex = unmatched.findIndex((row) => {
      const rowChars = Math.max(0, Math.floor(Number(row.chars_processed) || 0));
      if (rowChars !== chars) return false;
      const rowAt = Number(row.created_at) || 0;
      return Math.abs(rowAt - completedAt) <= 2 * 24 * 60 * 60;
    });

    const match = matchIndex >= 0 ? unmatched[matchIndex] : undefined;
    if (match) {
      unmatched.splice(matchIndex, 1);
      await execute(
        `UPDATE usage_logs
            SET job_id = ?,
                month_key = COALESCE(NULLIF(month_key, ''), ?)
          WHERE id = ? AND job_id IS NULL`,
        [job.id, utcMonthKeyFromUnix(completedAt), match.id]
      ).catch(() => undefined);
      claimed.add(job.id);
      continue;
    }

    await recordTakehomeUsage({
      userId,
      jobId: job.id,
      charsProcessed: chars,
      completedAt,
    });
    claimed.add(job.id);
  }
}

export async function takehomeCharsThisMonth(
  userId: string,
  now = new Date()
): Promise<number> {
  await ensureBillingSchema();
  await reconcileReadyTakehomeUsage(userId);
  const key = monthKey(now);
  const { start, end } = monthBounds(now);
  const usage = await queryOne<{ chars: number | null }>(
    `SELECT COALESCE(SUM(chars_processed), 0) AS chars
       FROM usage_logs
      WHERE user_id = ?
        AND action = ?
        AND (
          month_key = ?
          OR (
            (month_key IS NULL OR month_key = '')
            AND created_at >= ? AND created_at < ?
          )
        )`,
    [userId, TAKEHOME_COMPLETE, key, start, end]
  ).catch(() => null);
  return Number(usage?.chars ?? 0);
}
