/**
 * Document extract as a CPU task. Local mode still uses the warm child
 * and holds the task so a second host does not parse the same upload.
 * Modal mode POSTs the task and does not fork a child here. The POST
 * returns when the container accepts, so this process keeps reading that
 * row until the read finishes and then uses the same wake the local
 * child uses.
 */

import { CPU_ROW_POLL_MS, cpuRunner, runCpuTask } from "@/lib/cpu/runner";
import {
  CPU_TASK_LEASE_SECONDS,
  claimCpuTask,
  completeCpuTask,
  cpuTaskId,
  enqueueCpuTask,
  failCpuTask,
  getCpuTask,
  heartbeatCpuTask,
  type CpuTaskStatus,
} from "@/lib/cpu/tasks";
import { startNodeExtract } from "@/worker/node-extract";

const TERMINAL: ReadonlySet<CpuTaskStatus> = new Set(["done", "failed", "cancelled"]);

/** True once the extract row has finished. A past deadline stops the watch. */
async function modalExtractSettled(taskId: string): Promise<boolean> {
  for (;;) {
    const row = await getCpuTask(taskId);
    if (!row) return false;
    if (TERMINAL.has(row.status)) return true;
    const deadline = row.deadline_at ?? null;
    if (deadline != null && deadline <= Math.floor(Date.now() / 1000)) return false;
    await new Promise((resolve) => setTimeout(resolve, CPU_ROW_POLL_MS));
  }
}

const owners = new Map<string, string>();
const beats = new Map<string, ReturnType<typeof setInterval>>();

function token(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function acceptDocumentExtract(
  uploadId: string,
  wake: () => void
): Promise<{ started: boolean; queued: boolean }> {
  const id = cpuTaskId("extract", uploadId);
  try {
    await enqueueCpuTask({
      id,
      kind: "extract",
      uploadId,
      outputPath: `pdfs/${uploadId}/content.txt`,
    });
  } catch (err) {
    console.warn(
      `[extract] task enqueue failed for ${uploadId}:`,
      err instanceof Error ? err.message : err
    );
  }

  if (cpuRunner() === "modal") {
    void runCpuTask(id)
      .then(async (result) => {
        if (result === "done" || result === "failed" || result === "cancelled") {
          wake();
          return;
        }
        // `accepted` is the 202. The container is still reading. The
        // same row poll the concat wait uses is the completion signal,
        // and the wake is the one the local extract child already calls.
        if (result === "accepted" && (await modalExtractSettled(id))) wake();
      })
      .catch((err) => {
        console.warn(
          `[extract] modal dispatch failed for ${uploadId}:`,
          err instanceof Error ? err.message : err
        );
      });
    return { started: true, queued: true };
  }

  const owner = token();
  const claimed = await claimCpuTask(id, owner).catch(() => false);
  if (!claimed) {
    return { started: false, queued: true };
  }
  owners.set(uploadId, owner);
  const beat = setInterval(() => {
    void heartbeatCpuTask(id, owner, CPU_TASK_LEASE_SECONDS).catch(() => {});
  }, 15_000);
  if (typeof beat.unref === "function") beat.unref();
  beats.set(uploadId, beat);
  return startNodeExtract(uploadId);
}

export async function finishDocumentExtract(uploadId: string, ok: boolean): Promise<void> {
  const owner = owners.get(uploadId);
  const beat = beats.get(uploadId);
  if (beat) clearInterval(beat);
  beats.delete(uploadId);
  owners.delete(uploadId);
  if (!owner) return;
  const id = cpuTaskId("extract", uploadId);
  if (ok) await completeCpuTask(id, owner).catch(() => {});
  else await failCpuTask(id, owner, "extract child failed").catch(() => {});
}
