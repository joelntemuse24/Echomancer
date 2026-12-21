/**
 * Worker startup and the hourly pass share this.
 *
 * Open rows are loaded back into the single-flight map, so a restart
 * cannot start a second call for a section that is still compiling.
 * A flight whose book is gone is halted. The health and watchdog plans
 * are logged. They do not raise min_containers, and they do not place a GPU.
 */

import { query } from "@/lib/turso";
import { drainBookCalls } from "@/lib/remote/drain-book";
import {
  haltBook,
  modalAppRegistry,
  orphanedFlights,
  planHealthCheck,
  planWatchdog,
  remoteFlights,
  setRemoteEventSink,
  setRemoteFlightStamp,
  settleFlightCall,
  takeDrainRequests,
} from "@/lib/remote/layer";
import {
  clearActiveBrake,
  hydrateOpenRemoteCalls,
  loadActiveBrakes,
  persistRemoteEvent,
  closeOrphanedRemoteCalls,
  maintainRemoteCalls,
  stampOpenRemoteCall,
} from "@/lib/remote/store";

let brakeHealer: ((app: string, savedMax: number) => Promise<void>) | null = null;
let liveMaxReader: ((app: string) => Promise<number | null>) | null = null;

export function setBrakeHealerForTests(
  fn: ((app: string, savedMax: number) => Promise<void>) | null
): void {
  brakeHealer = fn;
}

/** Tests report the live autoscaler cap. Null means it could not be read. */
export function setBrakeMaxReaderForTests(
  fn: ((app: string) => Promise<number | null>) | null
): void {
  liveMaxReader = fn;
}

async function restoreBrake(app: string, savedMax: number): Promise<void> {
  if (brakeHealer) {
    await brakeHealer(app, savedMax);
    return;
  }
  throw new Error(`brake restore is not configured for ${app} (${savedMax})`);
}

async function readLiveMax(app: string): Promise<number | null> {
  if (liveMaxReader) return liveMaxReader(app);
  void app;
  return null;
}

/**
 * Put back a max that a crashed drain left at 0.
 *
 * The row is one this process wrote. Restore only while the live cap is
 * still 0. Any other cap was set after the drain — leave it, and drop the
 * row so the next hour does not overwrite it.
 */
export async function healStuckBrakes(): Promise<number> {
  let rows: Array<{ app: string; savedMax: number }> = [];
  try {
    rows = await loadActiveBrakes();
  } catch {
    return 0;
  }
  let healed = 0;
  for (const row of rows) {
    if (!Number.isInteger(row.savedMax) || row.savedMax < 1) continue;
    const live = await readLiveMax(row.app);
    if (live !== 0) {
      if (live !== null) {
        await clearActiveBrake(row.app).catch(() => undefined);
      }
      continue;
    }
    try {
      await restoreBrake(row.app, row.savedMax);
      await clearActiveBrake(row.app);
      healed += 1;
    } catch (err) {
      console.warn(
        "[remote] stuck brake was not restored",
        row.app,
        err instanceof Error ? err.message : err
      );
    }
  }
  return healed;
}

/**
 * Close leftover rows from the removed clone engine. Nothing polls that
 * fleet, so an open row is settled instead of left blocking a restart.
 */
export async function pollStoredS2Calls(limit = 8): Promise<number> {
  const open = remoteFlights().filter(
    (flight) =>
      flight.provider === "s2-clone" &&
      (flight.status === "running" || flight.status === "still_live") &&
      Boolean(flight.callId)
  );
  let settled = 0;
  for (const flight of open.slice(0, Math.max(0, limit))) {
    if (!flight.callId) continue;
    settleFlightCall(flight.callId, "cancelled");
    settled += 1;
  }
  return settled;
}

export async function reconcileRemoteCalls(): Promise<void> {
  setRemoteEventSink((event) => {
    void persistRemoteEvent(event);
  });
  setRemoteFlightStamp((flight) => {
    void stampOpenRemoteCall(flight);
  });
  await closeOrphanedRemoteCalls().catch((err) => {
    console.warn(
      "[remote] open-call close failed",
      err instanceof Error ? err.message : err
    );
  });
  await maintainRemoteCalls().catch((err) => {
    console.warn(
      "[remote] call log maintenance failed",
      err instanceof Error ? err.message : err
    );
  });
  await hydrateOpenRemoteCalls();
  await pollStoredS2Calls().catch((err) => {
    console.warn(
      "[remote] stored call poll failed",
      err instanceof Error ? err.message : err
    );
  });
  await healStuckBrakes();
  for (const jobId of takeDrainRequests()) {
    await drainBookCalls(jobId, "drain").catch((err) => {
      console.warn("[remote] drain failed", jobId, err instanceof Error ? err.message : err);
    });
  }
  let live: { id: string }[] = [];
  try {
    live = await query<{ id: string }>(
      `SELECT id FROM jobs
       WHERE deleted_at IS NULL AND status IN ('queued', 'processing', 'waiting')`
    );
  } catch {
    live = [];
  }
  const liveJobIds = new Set(live.map((row) => row.id));
  const orphanedJobs = new Set<string>();
  for (const flight of orphanedFlights({ liveJobIds })) {
    if (!flight.jobId) continue;
    orphanedJobs.add(flight.jobId);
    console.warn("[remote] orphaned call", flight.provider, flight.jobId, flight.callId ?? "");
  }
  for (const jobId of orphanedJobs) {
    await drainBookCalls(jobId, "orphaned").catch(() => undefined);
    if (
      remoteFlights().some(
        (flight) => flight.jobId === jobId && (flight.status === "running" || flight.status === "still_live")
      )
    ) {
      haltBook(jobId, "orphaned");
    }
  }
  for (const app of modalAppRegistry()) {
    const watchdog = planWatchdog({
      app,
      runningContainers: 0,
      owningJobIds: [],
    });
    const health = planHealthCheck({ app, restoreMs: null });
    console.info(
      `[remote] ${app.id} watchdog=${watchdog.action} health=${health.action} min_containers=${app.minContainers}`
    );
  }
}
