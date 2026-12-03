/**
 * A CPU accept timeout returns while the container may still write the
 * object. This watches that one path. It does not POST again.
 */

import { lateCpuObjectWaitMs } from "@/lib/cpu/deadlines";
import { getCpuTask } from "@/lib/cpu/tasks";
import { fileExists, readObjectStat } from "@/lib/storage";

const SKEW_MS = 2_000;

export async function outputLandedAfter(
  outputPath: string,
  startedAt: number | null | undefined
): Promise<boolean> {
  if (startedAt == null) return false;
  const stat = await readObjectStat(outputPath);
  if (!stat) return false;
  return stat.modified.getTime() >= startedAt * 1000 - SKEW_MS;
}

/**
 * True when this attempt's object is stored, or the task row is done and
 * the object exists. A file from an earlier take is left alone.
 */
export async function waitForLateCpuOutput(opts: {
  taskId: string;
  outputPath: string;
  waitMs?: number;
}): Promise<boolean> {
  const waitMs = opts.waitMs ?? lateCpuObjectWaitMs();
  const deadline = Date.now() + Math.max(0, waitMs);
  for (;;) {
    const row = await getCpuTask(opts.taskId);
    if (!row || row.status === "failed" || row.status === "cancelled") return false;
    if (row.status === "done" && (await fileExists(opts.outputPath))) return true;
    if (await outputLandedAfter(opts.outputPath, row.started_at)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}
