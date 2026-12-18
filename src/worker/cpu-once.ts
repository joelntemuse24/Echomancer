/**
 * One CPU task, then exit. The Modal CPU container runs this with
 * `CPU_RUNNER=local` so it executes the claim instead of dispatching
 * back to itself. Object keys come from the task row.
 *
 *   node --import tsx src/worker/cpu-once.ts <taskId>
 *
 * Exit 0 done or cancelled, 75 host saturated (queued), 1 failed.
 *
 * `--serve` stays up. The container starts it once and writes
 * `taskId\towner` lines on stdin. Replies are `CPU_SERVE <status>` on
 * `CPU_SERVE_FD`, so logs on stdout do not get read as a result.
 * Extract uses that. Master, concat, whisper, and the reference cut
 * still use the one-shot command above.
 */

import { writeSync } from "node:fs";
import { createInterface } from "node:readline";

const requested = process.argv[2];
process.env.CPU_RUNNER = "local";

function serveMark(status: string): void {
  const fd = Number(process.env.CPU_SERVE_FD);
  if (!Number.isInteger(fd) || fd < 0) {
    throw new Error("CPU_SERVE_FD is required");
  }
  writeSync(fd, `CPU_SERVE ${status}\n`);
}

function serveStatus(result: string): string {
  if (result === "deferred") return "deferred";
  if (result === "done" || result === "cancelled") return "done";
  return "fail";
}

async function serve(): Promise<void> {
  // After CPU_RUNNER=local, so this process executes the row instead of
  // posting it back to the container.
  const { runCpuTask } = await import("@/lib/cpu/runner");
  serveMark("ready");
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const tab = trimmed.indexOf("\t");
    const taskId = (tab < 0 ? trimmed : trimmed.slice(0, tab)).trim();
    const owner = tab < 0 ? "" : trimmed.slice(tab + 1).trim();
    if (!taskId || taskId.startsWith("-")) {
      serveMark("fail");
      continue;
    }
    process.env.CPU_TASK_OWNER = owner;
    try {
      const result = await runCpuTask(taskId, owner ? { adoptOwner: owner } : undefined);
      serveMark(serveStatus(result));
    } catch (err) {
      console.error(err instanceof Error ? err.message : err);
      serveMark("fail");
    }
  }
}

async function main(): Promise<void> {
  if (!requested || requested.startsWith("-")) {
    console.error("usage: cpu-once <taskId>");
    process.exit(2);
  }
  const taskId: string = requested;
  // After CPU_RUNNER=local, so this process executes the row instead of
  // posting it back to the container.
  const { runCpuTask } = await import("@/lib/cpu/runner");
  const owner = process.env.CPU_TASK_OWNER?.trim() || "";
  const result = await runCpuTask(taskId, owner ? { adoptOwner: owner } : undefined);
  if (result === "deferred") process.exit(75);
  if (result === "done" || result === "cancelled") process.exit(0);
  process.exit(1);
}

const pending = requested === "--serve"
  ? serve()
  : main();
pending.catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

export {};
