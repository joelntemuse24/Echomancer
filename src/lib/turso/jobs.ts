/**
 * Async job helpers using Turso (Edge SQLite)
 * Job CRUD against Turso (libSQL).
 */
import { execute } from "@/lib/turso";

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
}): Promise<void> {
  try {
    const now = new Date();
    const monthKey = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
    await execute(
      `INSERT INTO usage_logs (user_id, action, chars_processed, duration_seconds, month_key)
       VALUES (?, ?, ?, ?, ?)`,
      [
        data.userId || "anonymous",
        data.action,
        data.charsProcessed || 0,
        data.durationSeconds || null,
        monthKey,
      ]
    );
  } catch (err) {
    // A database that has not had the column added yet still records usage.
    try {
      await execute(
        `INSERT INTO usage_logs (user_id, action, chars_processed, duration_seconds)
         VALUES (?, ?, ?, ?)`,
        [
          data.userId || "anonymous",
          data.action,
          data.charsProcessed || 0,
          data.durationSeconds || null,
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
