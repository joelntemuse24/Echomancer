/**
 * How many section masters may run at once.
 *
 * A clone book used to master each ready section only after the previous
 * master returned, so a 10-section book paid 15–20s ten times. The cap is
 * the CPU fleet (`CPU_MAX_CONTAINERS`, default 4). Starting more than that
 * queues on a busy container and the HTTP call aborts. Fairness is the
 * same rule as provider slots: a new book's first sections jump a backlog,
 * and one book alone uses the whole cap.
 */

import { randomUUID } from "node:crypto";

import { runIndexBoundFanout } from "@/lib/tts/section-index";
import { holdProviderSlot } from "@/lib/tts/provider-slots";

export const CPU_MASTER_SLOT = "cpu-master";

export function masterSlotCap(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CPU_MASTER_CONCURRENCY?.trim() || env.CPU_MAX_CONTAINERS?.trim() || "4";
  const n = Number(raw);
  if (!Number.isFinite(n)) return 4;
  return Math.min(8, Math.max(1, Math.floor(n)));
}

/**
 * Run `work` for each index, at most `cap` at a time, and at most this
 * job's fair share when another job is also mastering. Completion order
 * is not playback order: the caller writes each section when it finishes.
 */
export async function runWithMasterSlots<T>(
  jobId: string,
  indexes: number[],
  work: (index: number) => Promise<T>,
  cap = masterSlotCap()
): Promise<void> {
  if (indexes.length === 0) return;
  const limit = Math.min(cap, indexes.length);
  await runIndexBoundFanout(
    indexes,
    async (index) => {
      const held = await holdProviderSlot({
        provider: CPU_MASTER_SLOT,
        cap,
        ownerToken: randomUUID().replace(/-/g, ""),
        jobId,
        ttlSeconds: 120,
        maxWaitMs: 45_000,
      });
      if (!held) {
        await work(index);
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
}
