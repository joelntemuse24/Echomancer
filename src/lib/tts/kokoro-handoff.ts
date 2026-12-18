/**
 * When a Kokoro book's remaining sections move from the CPU fleet to the L4.
 *
 * The CPU fleet (`echomancer-sowell`) is what first audio runs on and what a
 * book finishes on when the GPU does not pay for itself. The L4 renders a
 * warm section in about 1.8 s against 18–21 s on CPU, but a cold start is a
 * median 27 s and was 84–112 s on 4 of 10 measured starts. So the GPU is
 * only worth it when the work still ahead is longer than the GPU's own
 * remaining startup plus its (much shorter) render time.
 *
 * Every number here is measured, not assumed:
 *
 * - the CPU rate is this worker's own median inference seconds per character
 *   (`kokoro-timing.ts`, from the `x-sowell-infer-ms` header);
 * - the GPU rate is the same measurement taken on the L4;
 * - the remaining startup is the measured cold start for this book's pool,
 *   or zero when the probe says the container is already warm.
 *
 * With no measurement on either side the answer is "stay on CPU", which is
 * always correct and never slower than today.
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

/**
 * Fraction of the CPU work a handoff must save, after the GPU's own startup
 * and render time, before the book commits to it.
 *
 * This is a safety margin, not a tuning knob: it is the point below which the
 * remaining startup (which has a slow tail) can turn a saving into a stall.
 */
export const KOKORO_HANDOFF_MIN_SAVING_RATIO = 0.25;

export type KokoroHandoffDecision =
  | { move: true; reason: "worth-it" | "probe"; savedSeconds: number }
  | {
      move: false;
      reason:
        | "opener"
        | "no-cpu-measurement"
        | "gpu-not-ready"
        | "not-enough-work"
        | "disabled";
      savedSeconds?: number;
    };

export type KokoroHandoffInput = {
  /** Sections still to render, including the one about to be claimed. */
  remainingSections: number;
  /** Characters still to render across those sections. */
  remainingChars: number;
  /**
   * Sections the CPU fleet renders at once for this book, and the L4's own
   * count. These are **wall** clocks: sixteen CPU lanes finish sixteen
   * sections in about the time one takes, so dividing by the lane count is
   * what makes the comparison honest. Comparing serial CPU seconds against a
   * parallel GPU would make every handoff look worth it.
   */
  cpuLanes: number;
  gpuLanes: number;
  /** Index of the section about to be claimed. */
  index: number;
  /** The L4 has answered a probe and is serving now. */
  gpuReady: boolean;
  /**
   * Seconds the GPU would still spend starting up before its first section.
   * Zero when it is already warm. Only meaningful when `gpuReady` is true,
   * because an unready pool cannot be used at all.
   */
  gpuStartupSeconds?: number;
  /** Set false to keep a book on CPU (rollback / tests). */
  enabled?: boolean;
};

/**
 * Decide whether the sections after the opener should go to the L4.
 *
 * Two cases can move a section:
 *
 * 1. **`worth-it`** — both engines have a measured rate, and the CPU **wall**
 *    time for the remaining characters (serial work over the lanes this book
 *    holds) exceeds the GPU's wall time plus whatever startup is left. This
 *    is the steady state and the only case allowed to keep sending sections.
 * 2. **`probe`** — the L4 is warm but has never rendered a section in this
 *    process, so there is no GPU rate to compare with. One section is sent
 *    and timed, which produces that rate; the next claim then takes the
 *    `worth-it` path. The probe is only allowed when the CPU still has at
 *    least a section's worth of measured work left, so the measurement is
 *    taken on a book that could actually use it.
 *
 * A short book finishes on CPU, and a GPU that is not ready leaves the book
 * exactly as it is today.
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
  if (!input.gpuReady) return { move: false, reason: "gpu-not-ready" };

  const cpuLanes = Math.max(1, Math.floor(input.cpuLanes) || 1);
  const gpuLanes = Math.max(1, Math.floor(input.gpuLanes) || 1);
  // Wall time, not serial work: the lanes are what a listener waits on.
  const cpuSeconds = (cpuRate * remainingChars) / cpuLanes;
  const startupSeconds = Math.max(
    0,
    Number.isFinite(input.gpuStartupSeconds) ? (input.gpuStartupSeconds as number) : 0
  );
  const gpuRate = measuredSecondsPerChar("gpu");

  if (gpuRate == null) {
    // No GPU section has been timed yet. A probe is a measurement, not a
    // guess: it is only taken when the CPU has more than the startup left,
    // so the book is long enough for the result to matter.
    if (cpuSeconds <= startupSeconds) {
      return { move: false, reason: "not-enough-work", savedSeconds: cpuSeconds - startupSeconds };
    }
    return { move: true, reason: "probe", savedSeconds: cpuSeconds - startupSeconds };
  }

  const gpuSeconds = (gpuRate * remainingChars) / gpuLanes;
  const savedSeconds = cpuSeconds - (gpuSeconds + startupSeconds);
  // A handoff is a commitment: the book's remaining sections go to the GPU,
  // so a saving that only just clears the startup is not worth the risk of a
  // start that runs to its slow tail. The move has to save at least a
  // meaningful fraction of the CPU work it replaces.
  if (savedSeconds <= 0 || savedSeconds < cpuSeconds * KOKORO_HANDOFF_MIN_SAVING_RATIO) {
    return { move: false, reason: "not-enough-work", savedSeconds };
  }
  return { move: true, reason: "worth-it", savedSeconds };
}

/**
 * Seconds the L4 would still need before its first section, from what this
 * process has measured.
 *
 * A pool that is not serving pays the **slowest** cold start observed here,
 * not the median. The measured L4 start is a 27 s median and 84–112 s on 4 of
 * 10 starts; a book cannot switch engines halfway, so the estimate has to be
 * the case that would actually hurt. Null until a cold start has been seen,
 * so the caller does not invent one.
 */
export function estimateGpuStartupSeconds(gpuReady: boolean): number | null {
  if (gpuReady) return 0;
  return measuredWorstColdStartSeconds("gpu");
}
