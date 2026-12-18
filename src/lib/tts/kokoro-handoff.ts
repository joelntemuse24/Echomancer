/**
 * When a Kokoro book's remaining sections move from the CPU fleet to the L4.
 *
 * The CPU fleet (`echomancer-sowell`) is what first audio runs on and what a
 * book finishes on when the GPU does not pay for itself. The L4 renders a
 * warm section in about 1.8 s against 18–21 s on CPU, but a cold start is a
 * median 27 s and was 84–112 s on 4 of 10 measured starts. So the GPU is only
 * worth it when the work still ahead, **as wall time**, is longer than the
 * GPU's own remaining startup plus its render time.
 *
 * Everything here is a measurement, never a guess:
 *
 * - the CPU rate is this worker's median inference seconds per character
 *   (`kokoro-timing.ts`, from the `x-sowell-infer-ms` header);
 * - the GPU rate is the same measurement on the L4, from this process or from
 *   a deploy-time calibration (`KOKORO_GPU_SECONDS_PER_CHAR`);
 * - the startup is the **worst** cold start observed, from this process or
 *   from a deploy-time calibration (`KOKORO_GPU_COLD_START_SECONDS`).
 *
 * With any of those missing the answer is "stay on CPU", which is always
 * correct and never slower than today. There is no margin constant and no
 * timeout constant in the decision: the comparison is the comparison.
 */

import {
  measuredSecondsPerChar,
  measuredWorstColdStartSeconds,
} from "@/lib/tts/kokoro-timing";

/**
 * Sections that always stay on CPU: the opening and the one behind it.
 *
 * Section 0 is what a listener hears first, and first audio must not wait on
 * a GPU restore. Section 1 is included because the opener is deliberately
 * short (`KOKORO_CPU_SECTION_CHARS`), so the second section is what plays
 * while the rest of the book renders — putting it on a pool that may still be
 * starting would stall playback one section later instead of at the start.
 */
export const KOKORO_GPU_OPENER_SECTIONS = 2;

/** True for a section that must be rendered by the CPU fleet, whatever else is ready. */
export function kokoroSectionStaysOnCpu(index: number): boolean {
  return index < KOKORO_GPU_OPENER_SECTIONS;
}

export type KokoroHandoffDecision =
  | { move: true; reason: "worth-it"; cpuSeconds: number; gpuSeconds: number }
  | {
      move: false;
      reason:
        | "opener"
        | "no-cpu-measurement"
        | "no-gpu-measurement"
        | "no-startup-measurement"
        | "not-enough-work"
        | "disabled";
      cpuSeconds?: number;
      gpuSeconds?: number;
    };

export type KokoroHandoffInput = {
  /** Sections still to render, including the one about to be claimed. */
  remainingSections: number;
  /** Characters still to render across those sections. */
  remainingChars: number;
  /** Index of the section about to be claimed. */
  index: number;
  /**
   * Sections the CPU fleet renders at once for this book, and the L4's own
   * count. These are **wall** clocks: sixteen CPU lanes finish sixteen
   * sections in about the time one takes, so dividing by the lane count is
   * what makes the comparison honest. Comparing serial CPU seconds against a
   * parallel GPU would make every handoff look worth it.
   */
  cpuLanes: number;
  gpuLanes: number;
  /**
   * Seconds the L4 would still spend starting before its first section: zero
   * when it is already serving, otherwise the worst cold start measured. The
   * caller supplies it so the same decision can answer "should this book warm
   * the GPU at all" before anything is posted.
   */
  startupSeconds: number;
  /** Set false to keep a book on CPU (rollback / tests). */
  enabled?: boolean;
};

/**
 * Decide whether the sections after the opener should go to the L4.
 *
 * The book moves only when the CPU **wall** time for the remaining characters
 * exceeds the GPU's wall time plus whatever startup is left. That single
 * comparison is the whole rule: a short book does not clear its own restore,
 * a long one does, and an unmeasured fleet is never assumed to be fast.
 */
export function decideKokoroHandoff(
  input: KokoroHandoffInput
): KokoroHandoffDecision {
  if (input.enabled === false) return { move: false, reason: "disabled" };
  if (kokoroSectionStaysOnCpu(input.index)) {
    return { move: false, reason: "opener" };
  }
  const remainingSections = Math.max(0, Math.floor(input.remainingSections));
  const remainingChars = Math.max(0, Math.floor(input.remainingChars));
  if (remainingSections <= 0 || remainingChars <= 0) {
    return { move: false, reason: "not-enough-work" };
  }
  const cpuRate = measuredSecondsPerChar("cpu");
  if (cpuRate == null) return { move: false, reason: "no-cpu-measurement" };
  const gpuRate = measuredSecondsPerChar("gpu");
  if (gpuRate == null) return { move: false, reason: "no-gpu-measurement" };
  if (!Number.isFinite(input.startupSeconds) || input.startupSeconds < 0) {
    return { move: false, reason: "no-startup-measurement" };
  }

  const cpuLanes = Math.max(1, Math.floor(input.cpuLanes) || 1);
  const gpuLanes = Math.max(1, Math.floor(input.gpuLanes) || 1);
  // Wall time, not serial work: the lanes are what a listener waits on.
  const cpuSeconds = (cpuRate * remainingChars) / cpuLanes;
  const gpuSeconds = (gpuRate * remainingChars) / gpuLanes + input.startupSeconds;
  if (cpuSeconds <= gpuSeconds) {
    return { move: false, reason: "not-enough-work", cpuSeconds, gpuSeconds };
  }
  return { move: true, reason: "worth-it", cpuSeconds, gpuSeconds };
}

/**
 * Seconds the L4 would still need before its first section.
 *
 * Zero when it is already serving; otherwise the worst cold start this
 * process has measured. Null when no cold start has been seen and none was
 * configured, so the caller does not invent one — the book then stays on CPU
 * and does not warm anything.
 */
export function estimateGpuStartupSeconds(
  gpuReady: boolean,
  configured?: number | null
): number | null {
  if (gpuReady) return 0;
  const measured = measuredWorstColdStartSeconds("gpu");
  if (measured != null) return measured;
  if (configured != null && Number.isFinite(configured) && configured >= 0) {
    return configured;
  }
  return null;
}
