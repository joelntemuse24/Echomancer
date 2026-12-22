/**
 * How many section masters may run at once.
 *
 * A clone book used to master each ready section only after the previous
 * master returned, so a 10-section book paid 15–20s ten times. With
 * `CPU_RUNNER=modal` the fleet has no container ceiling, so this process
 * does not invent one. Local CPU stays at the host core count. Fairness is
 * the same rule as provider slots: a new book's first sections jump a
 * backlog, and one book alone uses the whole cap.
 */

import { randomUUID } from "node:crypto";
import { availableParallelism } from "node:os";

import { runIndexBoundFanout } from "@/lib/tts/section-index";
import { holdProviderSlot } from "@/lib/tts/provider-slots";

export const CPU_MASTER_SLOT = "cpu-master";

let cpuMasterWarmUntil = 0;

/** A master finished, so the next wave may use the whole cap. */
export function noteCpuMasterWarm(holdMs = 60_000, now = Date.now()): void {
  cpuMasterWarmUntil = now + holdMs;
}

/** No master has finished in this process recently. One at a time. */
export function cpuMasterCold(now = Date.now()): boolean {
  return now >= cpuMasterWarmUntil;
}

export function resetCpuMasterWarmForTests(): void {
  cpuMasterWarmUntil = 0;
}

export function masterSlotCap(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CPU_MASTER_CONCURRENCY?.trim();
  if (raw) {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 1) return Math.floor(n);
  }
  if ((env.CPU_RUNNER ?? "").trim() === "modal") return Number.POSITIVE_INFINITY;
  return Math.max(1, availableParallelism());
}

/**
 * Run `work` for each index, at most `cap` at a time, and at most this
 * job's fair share when another job is also mastering. Completion order
 * is not playback order: the caller writes each section when it finishes.
 *
 * An index that cannot take a slot is returned and not started. Running
 * it anyway would open a master past the CPU fleet, and that call is what
 * the accept timeout aborts. The caller leaves it for the next tick.
 */
export async function runWithMasterSlots<T>(
  jobId: string,
  indexes: number[],
  work: (index: number) => Promise<T>,
  cap = masterSlotCap(),
  maxWaitMs = 45_000
): Promise<Set<number>> {
  const skipped = new Set<number>();
  if (indexes.length === 0) return skipped;
  // A cold CPU pool times out every master that starts together. One
  // section brings a container up; the rest wait for that.
  const finiteCap = Number.isFinite(cap) ? cap : indexes.length;
  const limit = Math.min(cpuMasterCold() ? 1 : finiteCap, indexes.length);
  await runIndexBoundFanout(
    indexes,
    async (index) => {
      const held = await holdProviderSlot({
        provider: CPU_MASTER_SLOT,
        cap,
        ownerToken: randomUUID().replace(/-/g, ""),
        jobId,
        ttlSeconds: 120,
        maxWaitMs,
      });
      if (!held) {
        skipped.add(index);
        return;
      }
      try {
        await work(index);
      } finally {
        await held.release();
      }
    },
    limit
  );
  return skipped;
}
