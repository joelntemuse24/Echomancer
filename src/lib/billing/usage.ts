/**
 * Take-home usage is one row per finished book.
 *
 * Clone section logs and live-listen windows stay in `usage_logs` as
 * telemetry. The monthly hour quota counts `takehome_complete` and `reader_generated`, so a
 * clone book is not billed twice and a missing completion row is not hidden
 * behind section telemetry.
 */

import { execute, query, queryOne } from "@/lib/turso";
import { ensureBillingSchema, monthKey } from "@/lib/billing/store";

const TAKEHOME_COMPLETE = "takehome_complete";
/** Same-size legacy rows may sit a few days from the stored finish time. */
const EXACT_SIZE_MATCH_SECONDS = 3 * 24 * 60 * 60;

function utcMonthKeyFromUnix(seconds: number): string {
  const date = new Date(seconds * 1000);
  return monthKey(date);
}

function monthBounds(now: Date): { start: number; end: number } {
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000;
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) / 1000;
  return { start, end };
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
}

/**
 * Ready take-homes that never got a completion row still count. Older
 * completion rows have no `job_id`; attach those before inserting, so a
 * book that already logged usage is not counted twice. Matching does not
 * use `updated_at`. A leftover row attaches only in the same month, and
 * only when the character count matches the ready book.
 */
export async function reconcileReadyTakehomeUsage(userId: string): Promise<void> {
  if (!userId) return;
  await ensureBillingSchema();

  const jobs = await query<{
    id: string;
    char_count: number | null;
    created_at: number | null;
    first_section_at: number | null;
    last_section_at: number | null;
    download_ready_at: number | null;
  }>(
    `SELECT id, char_count, created_at, first_section_at, last_section_at, download_ready_at
       FROM jobs
      WHERE user_id = ?
        AND job_kind = 'takehome'
        AND status = 'ready'
        AND deleted_at IS NULL
      ORDER BY created_at ASC, id ASC`,
    [userId]
  );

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
  );

  const claimed = new Set(
    existing.map((row) => row.job_id).filter((id): id is string => Boolean(id))
  );
  const unmatched = existing.filter((row) => !row.job_id);

  for (const job of jobs) {
    if (claimed.has(job.id)) continue;
    const chars = Math.max(0, Math.floor(Number(job.char_count) || 0));
    const completedAt = jobCompletionAt(job);
    const match = takeLegacyMatch(unmatched, chars, completedAt);
    if (match) {
      const rowAt = Number(match.created_at) || completedAt;
      await execute(
        `UPDATE usage_logs
            SET job_id = ?,
                month_key = COALESCE(NULLIF(month_key, ''), ?)
          WHERE id = ? AND job_id IS NULL`,
        [job.id, utcMonthKeyFromUnix(rowAt), match.id]
      );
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

/** Finish time that a later rename cannot move. `updated_at` is not used. */
function jobCompletionAt(job: {
  download_ready_at: number | null;
  last_section_at: number | null;
  first_section_at: number | null;
  created_at: number | null;
}): number {
  for (const value of [
    job.download_ready_at,
    job.last_section_at,
    job.first_section_at,
    job.created_at,
  ]) {
    const at = Number(value);
    if (Number.isFinite(at) && at > 0) return at;
  }
  return Math.floor(Date.now() / 1000);
}

/**
 * Pair a ready book with an older completion row that has no `job_id`.
 * The row must be from the same UTC month and the same character count.
 * A different size stays unmatched even when the finish times are close,
 * so a deleted book's leftover or another book's row is not stolen. The
 * ready book then gets its own completion row.
 */
function takeLegacyMatch(
  unmatched: {
    id: string;
    chars_processed: number | null;
    created_at: number | null;
  }[],
  chars: number,
  completedAt: number
):
  | {
      id: string;
      chars_processed: number | null;
      created_at: number | null;
    }
  | undefined {
  if (!(chars > 0)) return undefined;
  const month = utcMonthKeyFromUnix(completedAt);
  return takeClosest(unmatched, completedAt, (row) => {
    const rowChars = Math.max(0, Math.floor(Number(row.chars_processed) || 0));
    return (
      rowChars === chars &&
      legacyRowFits(row, completedAt, month, EXACT_SIZE_MATCH_SECONDS)
    );
  });
}

function legacyRowFits(
  row: { created_at: number | null },
  completedAt: number,
  month: string,
  windowSeconds: number
): boolean {
  const rowAt = Number(row.created_at) || 0;
  if (!(rowAt > 0)) return false;
  if (utcMonthKeyFromUnix(rowAt) !== month) return false;
  return Math.abs(rowAt - completedAt) <= windowSeconds;
}

function takeClosest(
  unmatched: {
    id: string;
    chars_processed: number | null;
    created_at: number | null;
  }[],
  completedAt: number,
  accept: (row: {
    id: string;
    chars_processed: number | null;
    created_at: number | null;
  }) => boolean
):
  | {
      id: string;
      chars_processed: number | null;
      created_at: number | null;
    }
  | undefined {
  let best = -1;
  let bestDelta = Number.POSITIVE_INFINITY;
  for (let i = 0; i < unmatched.length; i += 1) {
    const row = unmatched[i];
    if (!row || !accept(row)) continue;
    const delta = Math.abs((Number(row.created_at) || 0) - completedAt);
    if (delta < bestDelta) {
      best = i;
      bestDelta = delta;
    }
  }
  if (best < 0) return undefined;
  const match = unmatched[best];
  unmatched.splice(best, 1);
  return match;
}

/** Backfill legacy books once per account. New books settle in the ready write. */
export async function prepareUsageLedger(userId: string) {
  await ensureBillingSchema();
  if (await queryOne(`SELECT 1 FROM usage_reconciled WHERE user_id = ?`, [userId])) return;
  await reconcileReadyTakehomeUsage(userId);
  // Do not mark clean if an import landed during reconciliation.
  const marked = await execute(`INSERT OR IGNORE INTO usage_reconciled (user_id)
    SELECT ? WHERE NOT EXISTS (
      SELECT 1 FROM jobs j WHERE j.user_id = ? AND j.status = 'ready'
        AND j.job_kind = 'takehome' AND j.deleted_at IS NULL AND NOT EXISTS (
          SELECT 1 FROM usage_logs u WHERE u.job_id = j.id AND u.action = 'takehome_complete'
        )
    )`, [userId, userId]);
  if (!marked.rowsAffected && !(await queryOne(`SELECT 1 FROM usage_reconciled WHERE user_id = ?`, [userId]))) {
    throw new Error("Usage changed during reconciliation");
  }
}

/** Shared by the display and the conditional reservation write. */
export const MONTHLY_CHARACTERS_SQL = `
  SELECT COALESCE(SUM(CASE WHEN action IN ('takehome_complete', 'reader_generated') THEN chars_processed END), 0) AS generated,
         COALESCE(SUM(CASE WHEN action IN ('takehome_reserved', 'reader_reserved') AND expires_at > unixepoch() THEN chars_processed END), 0) AS held
    FROM usage_logs
   WHERE user_id = ? AND action IN ('takehome_complete', 'reader_generated', 'reader_reserved', 'takehome_reserved')
     AND (month_key = ? OR ((month_key IS NULL OR month_key = '') AND created_at >= ? AND created_at < ?))`;

// If a legacy import invalidates the snapshot, or midnight changes the month
// while the plan is being read, retry admission instead of spending stale capacity.
export const LEDGER_CURRENT = `EXISTS (SELECT 1 FROM usage_reconciled WHERE user_id = ?)
  AND strftime('%Y-%m', 'now') = ?`;

export function monthlyCharacterArgs(userId: string, now: Date) {
  const { start, end } = monthBounds(now);
  return [userId, monthKey(now), start, end];
}

export async function monthlyCharacters(userId: string, now: Date) {
  await prepareUsageLedger(userId);
  const totals = await queryOne<{ generated: number; held: number }>(
    MONTHLY_CHARACTERS_SQL, monthlyCharacterArgs(userId, now)
  );
  if (!totals) throw new Error("Monthly usage unavailable");
  return totals;
}
