import type { ChildProcess } from "node:child_process";
import { performance } from "node:perf_hooks";

export type FfmpegStage =
  | "section-decode"
  | "mastered-copy-join"
  | "chapter-mux"
  | "joined-wav"
  | "encode-premastered"
  | "encode-delivery"
  | "encode-loudnorm"
  | "file-remaster-decode"
  | "file-remaster-segment"
  | "file-remaster-concat"
  | "file-remaster-trim"
  | "file-remaster-encode";

export type FfmpegContext = { jobId?: string; stage: FfmpegStage };

export function ffmpegFailureReporter(child: ChildProcess, context: FfmpegContext) {
  const started = performance.now();
  return (
    reason: "spawn-error" | "timeout" | "exit",
    exitCode = child.exitCode,
    signal = child.signalCode
  ) => {
    console.warn("[ffmpeg] process failure", {
      ...(context.jobId === undefined ? {} : { jobId: context.jobId }),
      stage: context.stage,
      pid: child.pid ?? null,
      elapsedMs: Math.round(performance.now() - started),
      reason,
      exitCode,
      signal,
    });
  };
}
