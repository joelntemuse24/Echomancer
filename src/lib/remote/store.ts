/**
 * Best-effort copy of the remote-call log. A missing table or a locked
 * database never refuses synthesis. The worker reads the open rows back
 * on startup so a restarted process still knows a call is live.
 */

import { cpuConcatBudgetSeconds } from "@/lib/cpu/deadlines";
import { execute, query } from "@/lib/turso";
import {
  hydrateRemoteFlight,
  type Flight,
  type RemoteEvent,
  type RemoteOutcome,
} from "@/lib/remote/layer";

/**
 * Latest row of each flight that can still be running.
 *
 * The window is the longest per-call kill already in this process (the
 * concat timeout, floored at its 3600s default, which is also the S2
 * function timeout). A call older than that was already killed by its
 * own platform deadline. It is not a spend cap and it does not refuse a
 * new call. Grouping the whole history made every startup and hourly
 * reconcile read every `remote_calls` row. The outcome filter stays
 * outside the group so a newer terminal row still hides an older open
 * row for the same flight.
 */
export function openCallSinceMs(now = Date.now()): number {
  const seconds = Math.max(cpuConcatBudgetSeconds(), cpuConcatBudgetSeconds({}));
  return now - seconds * 1000;
}

export const OPEN_REMOTE_CALLS_SQL = `SELECT flight_key, idempotency_key, provider, path, job_id, section_key,
              call_id, call_tag, outcome, started_at
       FROM remote_calls
       WHERE rowid IN (
         SELECT MAX(rowid) FROM remote_calls
         WHERE started_at >= ?
         GROUP BY flight_key
       )
         AND outcome IN ('started', 'still_live', 'submit_unconfirmed')
         AND (
           ended_at IS NULL
           OR outcome IN ('still_live', 'submit_unconfirmed')
         )`;

function asMs(value: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 10_000_000_000 ? n : n * 1000;
}

export async function persistRemoteEvent(event: RemoteEvent): Promise<void> {
  try {
    await execute(
      `INSERT INTO remote_calls (
         id, flight_key, idempotency_key, provider, path, job_id, section_key,
         call_id, call_tag, status, started_at, ended_at, outcome, est_cost_usd, error
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         status = CASE
           WHEN remote_calls.outcome IN ('success', 'failure', 'cancelled', 'timeout', 'abandoned')
           THEN remote_calls.status
           ELSE excluded.status
         END,
         ended_at = CASE
           WHEN remote_calls.ended_at IS NOT NULL
            AND remote_calls.outcome IN ('success', 'failure', 'cancelled', 'timeout', 'abandoned')
           THEN remote_calls.ended_at
           ELSE COALESCE(excluded.ended_at, remote_calls.ended_at)
         END,
         outcome = CASE
           WHEN remote_calls.outcome IN ('success', 'failure', 'cancelled', 'timeout', 'abandoned')
           THEN remote_calls.outcome
           ELSE excluded.outcome
         END,
         call_id = COALESCE(excluded.call_id, remote_calls.call_id),
         call_tag = COALESCE(excluded.call_tag, remote_calls.call_tag),
         error = CASE
           WHEN remote_calls.outcome IN ('success', 'failure', 'cancelled', 'timeout', 'abandoned')
           THEN remote_calls.error
           ELSE excluded.error
         END`,
      [
        event.id,
        event.flightKey,
        event.idempotencyKey,
        event.provider,
        event.path,
        event.jobId ?? null,
        event.section ?? null,
        event.callId ?? null,
        event.callTag ?? null,
        event.outcome,
        Math.floor(event.startedAt),
        event.endedAt ? Math.floor(event.endedAt) : null,
        event.outcome,
        null,
        event.error ?? null,
      ]
    );
    if (event.outcome !== "started" && event.provider !== "omnivoice") {
      await closeOpenRemoteCalls({
        flightKey: event.flightKey,
        jobId: event.jobId,
        sectionKey: event.section,
        succeeded: event.outcome === "success",
        endedAt: event.endedAt ?? Date.now(),
        startedAt: event.startedAt,
        exceptId: event.id,
      });
    }
  } catch (err) {
    console.warn(
      "[remote] event was not stored:",
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Close the row that started this call. A second insert would be a 0ms
 * sibling, and closing that sibling marks the start `aborted`.
 */
export async function settleRemoteEvent(input: {
  id: string;
  outcome: RemoteOutcome;
  endedAt: number;
  error?: string;
  callId?: string;
}): Promise<boolean> {
  const result = await execute(
    `UPDATE remote_calls
       SET ended_at = ?,
           outcome = ?,
           status = ?,
           error = ?,
           call_id = COALESCE(?, call_id)
     WHERE id = ?
       AND outcome IN ('started', 'still_live', 'submit_unconfirmed')`,
    [
      Math.floor(input.endedAt),
      input.outcome,
      input.outcome,
      input.error ?? null,
      input.callId ?? null,
      input.id,
    ]
  );
  return result.rowsAffected > 0;
}

const OPEN_CALL_OUTCOMES = "('started', 'still_live', 'submit_unconfirmed')";

/**
 * An open `started` row stays that way when the finish event is a new id.
 * The same flight is aborted. A later success for the same section closes
 * older open rows as superseded. A newer open call is left alone.
 */
export async function closeOpenRemoteCalls(input: {
  flightKey: string;
  jobId?: string;
  sectionKey?: string;
  succeeded: boolean;
  endedAt: number;
  startedAt: number;
  exceptId?: string;
}): Promise<number> {
  const endedAt = Math.floor(input.endedAt);
  const startedAt = Math.floor(input.startedAt);
  const section = input.sectionKey?.trim() || "";
  const sibling =
    input.succeeded && section.length > 0 && input.jobId
      ? `OR (job_id = ? AND section_key = ?)`
      : "";
  const args: Array<string | number | null> = [
    endedAt,
    input.flightKey,
    input.flightKey,
    startedAt,
    input.flightKey,
  ];
  if (sibling) args.push(input.jobId!, section);
  if (input.exceptId) args.push(input.exceptId);
  const result = await execute(
    `UPDATE remote_calls
       SET ended_at = ?,
           status = CASE WHEN flight_key = ? THEN 'aborted' ELSE 'superseded' END,
           error = CASE
             WHEN error IS NOT NULL AND error != '' THEN error
             WHEN flight_key = ? THEN 'aborted'
             ELSE 'superseded'
           END
     WHERE outcome IN ${OPEN_CALL_OUTCOMES}
       AND (ended_at IS NULL OR ended_at <= started_at)
       AND started_at <= ?
       AND (
         flight_key = ?
         ${sibling}
       )
       ${input.exceptId ? "AND id != ?" : ""}`,
    args
  );
  return result.rowsAffected;
}

/**
 * Rows written before the close ran, or a finish that never stored.
 * A later success for the same section, or any later event on the same
 * flight, ends the open row. The later row is the terminal outcome.
 */
export async function closeOrphanedRemoteCalls(now = Date.now()): Promise<number> {
  const endedAt = Math.floor(now);
  const result = await execute(
    `UPDATE remote_calls
       SET ended_at = COALESCE((
             SELECT MIN(later.ended_at) FROM remote_calls later
              WHERE later.id != remote_calls.id
                AND later.started_at >= remote_calls.started_at
                AND later.ended_at IS NOT NULL
                AND (
                  later.flight_key = remote_calls.flight_key
                  OR (
                    later.outcome = 'success'
                    AND later.job_id = remote_calls.job_id
                    AND later.section_key = remote_calls.section_key
                    AND later.section_key IS NOT NULL
                    AND later.section_key != ''
                  )
                )
           ), ?),
           status = CASE
             WHEN EXISTS (
               SELECT 1 FROM remote_calls later
                WHERE later.id != remote_calls.id
                  AND later.flight_key = remote_calls.flight_key
                  AND later.started_at >= remote_calls.started_at
                  AND later.outcome != 'started'
             ) THEN 'aborted'
             ELSE 'superseded'
           END,
           error = CASE
             WHEN error IS NOT NULL AND error != '' THEN error
             WHEN EXISTS (
               SELECT 1 FROM remote_calls later
                WHERE later.id != remote_calls.id
                  AND later.flight_key = remote_calls.flight_key
                  AND later.started_at >= remote_calls.started_at
                  AND later.outcome != 'started'
             ) THEN 'aborted'
             ELSE 'superseded'
           END
     WHERE outcome IN ${OPEN_CALL_OUTCOMES}
       AND (ended_at IS NULL OR ended_at <= started_at)
       AND EXISTS (
         SELECT 1 FROM remote_calls later
          WHERE later.id != remote_calls.id
            AND later.started_at >= remote_calls.started_at
            AND later.outcome != 'started'
            AND (
              later.flight_key = remote_calls.flight_key
              OR (
                later.outcome = 'success'
                AND later.job_id = remote_calls.job_id
                AND later.section_key = remote_calls.section_key
                AND later.section_key IS NOT NULL
                AND later.section_key != ''
              )
            )
       )`,
    [endedAt]
  );
  return result.rowsAffected;
}

export async function hydrateOpenRemoteCalls(now = Date.now()): Promise<number> {
  try {
    // Latest row per flight_key. An older terminal row must not hide a
    // later still_live for the same sections. An HTTP call with no call
    // id died with the process, so it is not rejoined.
    const rows = await query<{
      flight_key: string;
      idempotency_key: string;
      provider: Flight["provider"];
      path: Flight["path"];
      job_id: string | null;
      section_key: string | null;
      call_id: string | null;
      call_tag: string | null;
      outcome: string;
      started_at: number;
    }>(OPEN_REMOTE_CALLS_SQL, [openCallSinceMs(now)]);
    let loaded = 0;
    for (const row of rows) {
      if (row.provider !== "s2-clone" && !row.call_id) continue;
      const startedAt = asMs(Number(row.started_at)) || now;
      hydrateRemoteFlight({
        key: row.flight_key,
        idempotencyKey: row.idempotency_key,
        provider: row.provider,
        path: row.path,
        jobId: row.job_id ?? undefined,
        sections: row.section_key ? row.section_key.split(",").filter(Boolean) : [],
        status:
          row.outcome === "still_live"
            ? "still_live"
            : row.outcome === "submit_unconfirmed"
              ? "submit_unconfirmed"
              : "running",
        callId: row.call_id ?? undefined,
        tag: row.call_tag ?? undefined,
        startedAt,
      });
      loaded += 1;
    }
    return loaded;
  } catch (err) {
    console.warn(
      "[remote] open calls were not loaded:",
      err instanceof Error ? err.message : err
    );
    return 0;
  }
}


/** Write the function-call id onto the latest row. */
export async function stampOpenRemoteCall(flight: {
  key: string;
  callId?: string;
  tag?: string;
}): Promise<void> {
  try {
    await execute(
      `UPDATE remote_calls
       SET call_id = COALESCE(?, call_id),
           call_tag = COALESCE(?, call_tag)
       WHERE rowid = (SELECT MAX(rowid) FROM remote_calls WHERE flight_key = ?)`,
      [flight.callId ?? null, flight.tag ?? null, flight.key]
    );
  } catch (err) {
    console.warn(
      "[remote] call id was not stored:",
      err instanceof Error ? err.message : err
    );
  }
}

export async function saveActiveBrake(app: string, savedMax: number): Promise<void> {
  try {
    await execute(
      `INSERT INTO remote_brake (app, saved_max, active, updated_at)
       VALUES (?, ?, 1, ?)
       ON CONFLICT(app) DO UPDATE SET
         saved_max = excluded.saved_max,
         active = 1,
         updated_at = excluded.updated_at`,
      [app, Math.floor(savedMax), Date.now()]
    );
  } catch (err) {
    console.warn(
      "[remote] brake was not stored:",
      err instanceof Error ? err.message : err
    );
  }
}

export async function clearActiveBrake(app: string): Promise<void> {
  try {
    await execute(`UPDATE remote_brake SET active = 0, updated_at = ? WHERE app = ?`, [
      Date.now(),
      app,
    ]);
  } catch (err) {
    console.warn(
      "[remote] brake clear failed:",
      err instanceof Error ? err.message : err
    );
  }
}

export async function loadActiveBrakes(): Promise<Array<{ app: string; savedMax: number }>> {
  const rows = await query<{ app: string; saved_max: number }>(
    `SELECT app, saved_max FROM remote_brake WHERE active = 1`
  );
  return rows.map((row) => ({ app: row.app, savedMax: Number(row.saved_max) }));
}
