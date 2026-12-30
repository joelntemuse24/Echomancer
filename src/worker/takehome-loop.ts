/**
 * In-process Whole-book runner for the always-on VM.
 *
 * Turso is the queue. This loop claims work via existing leases in
 * `process-job` and never runs the same jobId twice at once.
 * A transient database or network error pauses the next poll briefly.
 * A Turso `BLOCKED` read-quota error pauses it for minutes. The process
 * stays up. Anything else is rethrown so a real bug is not swallowed.
 */

import {
  isTransientWorkerError,
  isTursoQuotaError,
  TURSO_QUOTA_BACKOFF_MS,
} from "@/lib/transient-error";

export interface TakehomeRunResult {
  status: string;
}

export interface TakehomeRunner {
  runUntilSettled: (
    jobId: string,
    budgetMs: number,
    signal?: AbortSignal
  ) => Promise<TakehomeRunResult>;
  listDrainable: (limit?: number) => Promise<string[]>;
  releaseExpired: () => Promise<number>;
  /** Queued cpu_tasks the drain starts again. Omitted outside the VM. */
  redispatchCpuTasks?: () => Promise<number>;
  /**
   * False when this process no longer owns the lease. The drain aborts
   * that run and drops it from `inflight` so the row can be claimed again.
   * Omitted: the loop does not abort in-flight work.
   */
  leaseHeld?: (jobId: string) => Promise<boolean>;
}

export interface TakehomeWorkerLoopOptions {
  concurrency: number;
  budgetMs: number;
  runner: TakehomeRunner;
  drainLimit?: number;
  /** How long to skip the database after a transient error. Default 5s. */
  backoffMs?: number;
  /**
   * How long to skip the database after Turso refuses reads (`BLOCKED`).
   * Default five minutes. A 5s pause would keep querying a blocked database.
   */
  quotaBackoffMs?: number;
  /**
   * How long to wait before starting a job whose claim just lost.
   * Default is 400–1199ms from {@link leaseContentionBackoffMs}.
   */
  contentionBackoffMs?: (now: number) => number;
  now?: () => number;
  log?: Pick<typeof console, "info" | "error">;
}

/**
 * Pause before the drain starts a job that just lost its claim.
 * 400ms plus up to 799ms from the clock, so two losers do not retry together
 * and a free slot is tried again within a couple of seconds.
 */
export function leaseContentionBackoffMs(now = Date.now()): number {
  return 400 + (Math.abs(now) % 800);
}

export class TakehomeWorkerLoop {
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly abortControllers = new Map<string, AbortController>();
  private drainInFlight: Promise<{ started: string[]; released: number }> | null =
    null;
  private stopped = false;
  private nextDrainAt = 0;
  /** A job that just lost a claim. The drain skips it until this time. */
  private nextAttemptAt = new Map<string, number>();
  /** A drain arrived while a job was already in flight. Run once more when it settles. */
  private rerunAfterSettle = false;
  /** A drain was requested while another drain was running. */
  private rerunAfterDrain = false;
  private readonly log: Pick<typeof console, "info" | "error">;

  constructor(private readonly opts: TakehomeWorkerLoopOptions) {
    this.log = opts.log ?? console;
  }

  get inflightCount(): number {
    return this.inflight.size;
  }

  get concurrency(): number {
    return Math.max(1, this.opts.concurrency);
  }

  isInflight(jobId: string): boolean {
    return this.inflight.has(jobId);
  }

  stop(): void {
    this.stopped = true;
  }

  /**
   * Try to start `jobId` now. Returns whether a new run began.
   * Already-running jobs and a full slot table are no-ops — Turso still
   * holds the row for a later drain.
   */
  enqueue(jobId: string): boolean {
    if (this.stopped) return false;
    if (!jobId) return false;
    if (this.inflight.has(jobId)) return false;
    if (this.inflight.size >= this.concurrency) return false;
    const now = this.opts.now?.() ?? Date.now();
    if (now < (this.nextAttemptAt.get(jobId) ?? 0)) return false;
    this.start(jobId);
    return true;
  }

  async drain(): Promise<{ started: string[]; released: number }> {
    if (this.stopped) return { started: [], released: 0 };
    if (this.drainInFlight) {
      // This drain may already have listed the queue before the caller
      // made its job runnable (the extract-finished wake on job bed9a342,
      // 30 Dec 2026, landed while a drain was in flight and the book then
      // waited 9 s for the next interval). Look once more when it ends.
      this.rerunAfterDrain = true;
      return this.drainInFlight;
    }
    this.drainInFlight = this.drainOnce().finally(() => {
      this.drainInFlight = null;
      if (this.rerunAfterDrain && !this.stopped) {
        this.rerunAfterDrain = false;
        void this.drain();
      }
    });
    return this.drainInFlight;
  }

  private async drainOnce(): Promise<{ started: string[]; released: number }> {
    if (this.stopped) return { started: [], released: 0 };
    const now = this.opts.now?.() ?? Date.now();
    if (now < this.nextDrainAt) return { started: [], released: 0 };
    try {
      const released = await this.opts.runner.releaseExpired();
      const redispatch = this.opts.runner.redispatchCpuTasks;
      if (redispatch) {
        void redispatch().catch((err) => {
          this.log.error("[takehome-worker] cpu redispatch failed", err);
        });
      }
      await this.dropAbandoned();
      if (this.inflight.size >= this.concurrency) {
        // The extract-finished wake often lands here: the deferred job still
        // holds the only slot. Remember it so that job gets one more drain
        // when it lets go, instead of waiting for the interval.
        this.rerunAfterSettle = true;
        return { started: [], released };
      }
      const ids = await this.opts.runner.listDrainable(this.opts.drainLimit ?? 50);
      const started: string[] = [];
      for (const id of ids) {
        if (this.stopped) break;
        if (this.inflight.has(id)) {
          this.rerunAfterSettle = true;
          continue;
        }
        if ((this.nextAttemptAt.get(id) ?? 0) > now) continue;
        if (this.inflight.size >= this.concurrency) break;
        this.start(id);
        started.push(id);
      }
      return { started, released };
    } catch (err) {
      const quota = isTursoQuotaError(err);
      if (!quota && !isTransientWorkerError(err)) throw err;
      const backoff = quota
        ? (this.opts.quotaBackoffMs ?? TURSO_QUOTA_BACKOFF_MS)
        : (this.opts.backoffMs ?? 5_000);
      this.nextDrainAt = (this.opts.now?.() ?? Date.now()) + Math.max(0, backoff);
      this.log.error(
        quota
          ? "[takehome-worker] Turso read quota is blocked; drain paused"
          : "[takehome-worker] drain paused after a transient database error",
        err
      );
      return { started: [], released: 0 };
    }
  }

  async waitIdle(timeoutMs = 30_000): Promise<void> {
    const pending = [...this.inflight.values()];
    if (pending.length === 0) return;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  /**
   * A lease the reaper already cleared still occupies `inflight` until the
   * hung run settles. Abort it and forget the id so this drain can start
   * the row again. The replacement run is a different promise: the old
   * `finally` must not delete it.
   */
  private async dropAbandoned(): Promise<void> {
    const held = this.opts.runner.leaseHeld;
    if (!held) return;
    for (const jobId of [...this.inflight.keys()]) {
      let still = true;
      try {
        still = await held(jobId);
      } catch (err) {
        this.log.error(`[takehome-worker] lease check failed for ${jobId}`, err);
        continue;
      }
      if (still) continue;
      this.abortControllers.get(jobId)?.abort();
      this.inflight.delete(jobId);
      this.abortControllers.delete(jobId);
    }
  }

  private start(jobId: string): void {
    if (this.inflight.has(jobId)) return;
    // A `deferred` run means the book's text is not extracted yet. The job
    // is parked `waiting` and the drain cadence (not an immediate re-drain)
    // picks it up again, so one waiting book cannot hold a TTS slot.
    let deferred = false;
    let settled = "failed";
    const controller = new AbortController();
    this.abortControllers.set(jobId, controller);
    const run = this.opts.runner
      .runUntilSettled(jobId, this.opts.budgetMs, controller.signal)
      .then((result) => {
        settled = result.status;
        deferred = result.status === "deferred";
        this.log.info(
          `[takehome-worker] job ${jobId} settled status=${result.status}`
        );
      })
      .catch((err) => {
        this.log.error(`[takehome-worker] job ${jobId} failed`, err);
      })
      .finally(() => {
        if (this.inflight.get(jobId) !== run) return;
        this.inflight.delete(jobId);
        if (this.abortControllers.get(jobId) === controller) {
          this.abortControllers.delete(jobId);
        }
        if (settled === "busy") {
          const now = this.opts.now?.() ?? Date.now();
          const delay =
            this.opts.contentionBackoffMs?.(now) ?? leaseContentionBackoffMs(now);
          this.nextAttemptAt.set(jobId, now + Math.max(0, delay));
        } else {
          this.nextAttemptAt.delete(jobId);
        }
        const rerun = this.rerunAfterSettle;
        this.rerunAfterSettle = false;
        // A deferred book must not spin. A drain that overlapped this run
        // (the extract-finished wake) still gets one more look.
        if (!this.stopped && (!deferred || rerun)) {
          void this.drain();
        }
      });
    this.inflight.set(jobId, run);
  }
}
