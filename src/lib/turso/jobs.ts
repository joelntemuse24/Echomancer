/**
 * Async job helpers using Turso (Edge SQLite)
 * Job CRUD against Turso (libSQL).
 */
import { execute } from "@/lib/turso";
import { ensureBillingSchema, monthKey } from "@/lib/billing/store";

export async function deleteJob(jobId: string): Promise<void> {
  await execute(`UPDATE jobs SET deleted_at = unixepoch() WHERE id = ?`, [jobId]);
}

/**
 * Append an accounting row. Never throws: usage logging is observability, and
 * losing a row must not fail a job that has already produced audio (older
 * databases predate the `usage_logs` table entirely).
 *
 * `month_key` is written here so a monthly quota is one indexed range read
 * rather than a scan of every row a person has ever produced.
 */
export async function logUsage(data: {
  userId?: string | null;
  action: string;
  charsProcessed?: number;
  durationSeconds?: number;
  jobId?: string | null;
}): Promise<void> {
  try {
    await ensureBillingSchema();
    const key = monthKey();
    await execute(
      `INSERT INTO usage_logs (user_id, action, chars_processed, duration_seconds, month_key, job_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        data.userId || "anonymous",
        data.action,
        data.charsProcessed || 0,
        data.durationSeconds || null,
        key,
        data.jobId || null,
      ]
    );
  } catch (err) {
    // Telemetry must not fail a book that already produced audio. Quota
    // reads still count a row whose month_key is filled from created_at.
    try {
      await execute(
        `INSERT INTO usage_logs (user_id, action, chars_processed, duration_seconds, month_key)
         VALUES (?, ?, ?, ?, ?)`,
        [
          data.userId || "anonymous",
          data.action,
          data.charsProcessed || 0,
          data.durationSeconds || null,
          monthKey(),
        ]
      );
    } catch (inner) {
      console.warn(
        `[usage] failed to log ${data.action}:`,
        inner instanceof Error ? inner.message : inner,
        err instanceof Error ? `(${err.message})` : ""
      );
    }
  }
}
