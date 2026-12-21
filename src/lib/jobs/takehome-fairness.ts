/**
 * Who may be claimed next.
 *
 * Ordering by `jobs.updated_at` round-robins a single user's books, because
 * a yielded book is touched and goes to the back, but that user's other
 * untouched books stay at the front. `takehome_fairness.last_served_at` is
 * the user clock. Same-user ties still use `updated_at`, so the existing
 * yield order inside one library is unchanged.
 *
 * Per-user and cluster lease caps are off unless an operator sets a
 * positive integer. `0`, a blank value, and a non-numeric value do not
 * enforce a ceiling. Local ffmpeg still runs one book on this host unless
 * `WORKER_LOCAL_MULTIBOOK=1`.
 */

import { execute } from "@/lib/turso";

const CREATE_SQL = `
CREATE TABLE IF NOT EXISTS takehome_fairness (
  user_id TEXT PRIMARY KEY,
  last_served_at INTEGER NOT NULL
)`;

let tableReady = false;

/** Positive integer, or `0` when the cap is off. */
function optionalPositiveCap(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

/**
 * Live take-home leases one user may hold. Unset means no per-user cap.
 * A positive `TAKEHOME_MAX_INFLIGHT_PER_USER` is the only ceiling.
 */
export function takehomeInflightCap(
  env: Record<string, string | undefined> = process.env
): number {
  return optionalPositiveCap(env.TAKEHOME_MAX_INFLIGHT_PER_USER);
}

/**
 * Cluster-wide synthesis leases. This is not the CPU fleet and not a
 * provider account cap. Unset means no cluster cap. A positive
 * `TAKEHOME_GLOBAL_ACTIVE` is the only ceiling.
 */
export function takehomeGlobalActiveCap(
  env: Record<string, string | undefined> = process.env
): number {
  return optionalPositiveCap(env.TAKEHOME_GLOBAL_ACTIVE);
}

/**
 * Predicates shared by the drain list and the claim UPDATE.
 * A book with `sched_not_before` in the future is waiting on CPU or a
 * full provider cap and must not be claimed again immediately.
 */
export function takehomeAdmissionSql(
  perUser = takehomeInflightCap(),
  globalCap = takehomeGlobalActiveCap()
): { sql: string; args: number[] } {
  const parts = [
    ` AND (jobs.sched_not_before IS NULL OR jobs.sched_not_before <= unixepoch())`,
  ];
  const args: number[] = [];
  if (perUser > 0) {
    parts.push(` AND (
           SELECT COUNT(*) FROM jobs AS busy
           WHERE busy.user_id = jobs.user_id
             AND busy.deleted_at IS NULL
             AND busy.job_kind = 'takehome'
             AND busy.status = 'processing'
             AND busy.lease_expires_at IS NOT NULL
             AND busy.lease_expires_at > unixepoch()
             AND busy.id != jobs.id${cloneGpuWaitExcludedSql("busy", "COALESCE(jobs.provider_pin, '')")}
         ) < ?`);
    args.push(perUser);
  }
  if (globalCap > 0) {
    parts.push(` AND (
           SELECT COUNT(*) FROM jobs AS fleet
           WHERE fleet.deleted_at IS NULL
             AND fleet.job_kind = 'takehome'
             AND fleet.status = 'processing'
             AND fleet.lease_expires_at IS NOT NULL
             AND fleet.lease_expires_at > unixepoch()
             AND fleet.id != jobs.id
         ) < ?`);
    args.push(globalCap);
  }
  return { sql: parts.join(""), args };
}

/**
 * One clone book that is only waiting on a GPU call does not take the
 * per-user slot, and only when the book being claimed is not itself a
 * clone. A second waiting clone still counts, so one user cannot fill
 * the worker with GPU calls. The global fleet count still includes it.
 *
 * `claimantPinSql` is the pin of the book being claimed (`jobs.provider_pin`
 * in the admission UPDATE, or a bound `?` in the miss classifier).
 */
export function cloneGpuWaitExcludedSql(alias: string, claimantPinSql: string): string {
  return ` AND NOT (
    ${alias}.clone_wait_started_at IS NOT NULL
    AND ${alias}.provider_pin IN ('omnivoice', 'modal', 'fish')
    AND ${claimantPinSql} NOT IN ('omnivoice', 'modal', 'fish')
    AND NOT EXISTS (
      SELECT 1 FROM jobs AS older_wait
      WHERE older_wait.user_id = ${alias}.user_id
        AND older_wait.deleted_at IS NULL
        AND older_wait.job_kind = 'takehome'
        AND older_wait.status = 'processing'
        AND older_wait.lease_expires_at IS NOT NULL
        AND older_wait.lease_expires_at > unixepoch()
        AND older_wait.clone_wait_started_at IS NOT NULL
        AND older_wait.provider_pin IN ('omnivoice', 'modal', 'fish')
        AND older_wait.id != ${alias}.id
        AND (
          older_wait.clone_wait_started_at < ${alias}.clone_wait_started_at
          OR (
            older_wait.clone_wait_started_at = ${alias}.clone_wait_started_at
            AND older_wait.id < ${alias}.id
          )
        )
    )
  )`;
}

async function ensureTable(): Promise<void> {
  if (tableReady) return;
  await execute(CREATE_SQL);
  tableReady = true;
}

export function resetTakehomeFairnessCache(): void {
  tableReady = false;
}

/** Record that this job's user just received the worker. Failures are ignored. */
export async function markTakehomeServed(jobId: string): Promise<void> {
  try {
    await ensureTable();
    await execute(
      `INSERT INTO takehome_fairness (user_id, last_served_at)
       SELECT user_id, unixepoch() FROM jobs WHERE id = ?
       ON CONFLICT(user_id) DO UPDATE SET last_served_at = excluded.last_served_at`,
      [jobId]
    );
  } catch (err) {
    console.warn(
      "[takehome-fairness] mark served failed",
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Extra predicates and the order by clause for the drain.
 * `cap` 0 disables the per-user processing limit.
 */
export function takehomeClaimSql(cap: number): {
  filter: string;
  order: string;
  args: number[];
} {
  const admission = takehomeAdmissionSql(cap, takehomeGlobalActiveCap());
  return {
    filter: admission.sql,
    order: ` ORDER BY COALESCE(
           (SELECT last_served_at FROM takehome_fairness AS fair
            WHERE fair.user_id = jobs.user_id),
           0
         ) ASC, jobs.updated_at ASC`,
    args: admission.args,
  };
}
