import { executeBatch } from "@/lib/turso";
import { CHARS_PER_AUDIO_HOUR } from "@/lib/billing/plans";
import { getPlan, monthKey } from "@/lib/billing/store";
import { LEDGER_CURRENT, monthlyCharacterArgs, MONTHLY_CHARACTERS_SQL, prepareUsageLedger } from "@/lib/billing/usage";

/** Only the current worker may replace a previous wave's hold. Never release it between statements. */
export async function reserveBookUsage(userId: string, jobId: string, lease: string, chars: number) {
  if (!Number.isSafeInteger(chars) || chars <= 0) throw new Error("Invalid book size");
  await prepareUsageLedger(userId);
  const now = new Date();
  const plan = await getPlan(userId, now.getTime());
  const limit = plan.monthlyHours == null ? null : plan.monthlyHours * CHARS_PER_AUDIO_HOUR;
  const owner = `SELECT lease_expires_at FROM jobs
    WHERE id = ? AND user_id = ? AND processing_lease_token = ? AND lease_expires_at > unixepoch()
      AND status = 'processing' AND deleted_at IS NULL AND COALESCE(job_kind, 'takehome') = 'takehome'
      AND ${LEDGER_CURRENT}`;
  const identity = [jobId, userId, lease, userId, monthKey(now)];
  const [, , result] = await executeBatch([
    {
      sql: `DELETE FROM usage_logs WHERE job_id = ? AND action = 'takehome_reserved' AND EXISTS (${owner})`,
      args: [jobId, ...identity],
    },
    {
      sql: `INSERT INTO usage_logs (user_id, job_id, action, chars_processed, month_key, expires_at)
            SELECT ?, ?, 'takehome_reserved', ?, ?, lease_expires_at
              FROM (${owner}) CROSS JOIN (${MONTHLY_CHARACTERS_SQL})
             WHERE (? IS NULL OR generated + held + ? <= ?)
               AND NOT EXISTS (SELECT 1 FROM usage_logs WHERE job_id = ? AND action = 'takehome_complete')`,
      args: [userId, jobId, chars, monthKey(now), ...identity, ...monthlyCharacterArgs(userId, now), limit, chars, limit, jobId],
    },
    {
      sql: `SELECT EXISTS (SELECT 1 FROM usage_logs WHERE job_id = ? AND user_id = ?
              AND action IN ('takehome_reserved', 'takehome_complete')) AS admitted FROM (${owner})`,
      args: [jobId, userId, ...identity],
    },
  ]);
  const row = result?.rows[0];
  if (!row) return "lost";
  if (row.admitted) return "admitted";
  if (limit == null) throw new Error("Missing book reservation");
  return `${plan.name} includes ${plan.monthlyHours} hours a month and this month is used up. Upgrade to keep creating.`;
}
