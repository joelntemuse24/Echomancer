/**
 * Measured Kokoro section timings, kept so a handoff decision can be made
 * from what this worker actually observed rather than a constant.
 *
 * Every Sowell call already reports its own numbers as response headers
 * (`scripts/sowell/timing.py` → `x-sowell-infer-ms` and friends). The worker
 * used to log them and throw them away. This keeps a small rolling record per
 * engine class — CPU today, and the L4 when it is in use — so the decision to
 * move a book's remaining sections to the GPU can compare like with like:
 * measured CPU seconds per character against measured GPU seconds per
 * character, plus the startup the GPU would still have to pay.
 *
 * The record is per process and deliberately tiny. A restarted worker starts
 * with no samples and therefore hands nothing off until it has measured both
 * sides, which is the safe direction: an unmeasured guess is what this module
 * exists to avoid.
 */

/** Which fleet served a section. `cpu` is `echomancer-sowell`; `gpu` is its L4 class. */
export type KokoroEngineClass = "cpu" | "gpu";

import type { SowellRequestTiming } from "@/lib/tts/sowell-timing";

export type KokoroTimingSample = {
  /** Engine that rendered this section. */
  engine: KokoroEngineClass;
  /** Characters sent in the call. */
  chars: number;
  /**
   * Seconds the container spent rendering, excluding model load. This is the
   * `x-sowell-infer-ms` value: it is what scales with section size, so it is
   * the number a per-character rate must come from.
   */
  inferSeconds: number;
  /** Seconds the model load took. Zero on a warm container. */
  loadSeconds: number;
  /** Wall seconds from send to headers. Includes placement and cold start. */
  headerSeconds: number;
  /** True when this call loaded the model, so `headerSeconds` is a cold start. */
  coldStart: boolean;
};

/** Newest samples win. Old ones describe a fleet that may have changed. */
const MAX_SAMPLES_PER_ENGINE = 64;

const samples: Record<KokoroEngineClass, KokoroTimingSample[]> = {
  cpu: [],
  gpu: [],
};

/** Cold starts observed on each engine, so the estimate knows what it may still pay. */
const coldStarts: Record<KokoroEngineClass, number[]> = {
  cpu: [],
  gpu: [],
};

export function resetKokoroTimingForTests(): void {
  samples.cpu.length = 0;
  samples.gpu.length = 0;
  coldStarts.cpu.length = 0;
  coldStarts.gpu.length = 0;
  configuredSecondsPerChar = {};
}

export function recordKokoroTiming(sample: KokoroTimingSample): void {
  if (!Number.isFinite(sample.chars) || sample.chars <= 0) return;
  if (!Number.isFinite(sample.inferSeconds) || sample.inferSeconds <= 0) return;
  const bucket = samples[sample.engine];
  bucket.push(sample);
  if (bucket.length > MAX_SAMPLES_PER_ENGINE) {
    bucket.splice(0, bucket.length - MAX_SAMPLES_PER_ENGINE);
  }
  if (sample.coldStart) {
    const starts = coldStarts[sample.engine];
    starts.push(sample.headerSeconds);
    if (starts.length > MAX_SAMPLES_PER_ENGINE) {
      starts.splice(0, starts.length - MAX_SAMPLES_PER_ENGINE);
    }
  }
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1]! + sorted[mid]!) / 2
    : sorted[mid]!;
}

/**
 * A rate measured outside this process, from the deploy-time calibration.
 *
 * The L4's rate has to exist before the first handoff, and a restarted worker
 * has no GPU sample of its own. `KOKORO_GPU_SECONDS_PER_CHAR` is that measured
 * number (one warm L4 section over its character count), so the decision can
 * be made on a measurement instead of waiting for a probe that would itself
 * cost a cold start. This process's own samples always win once they exist.
 */
let configuredSecondsPerChar: Partial<Record<KokoroEngineClass, number>> = {};

export function setConfiguredSecondsPerChar(
  engine: KokoroEngineClass,
  secondsPerChar: number | null
): void {
  if (secondsPerChar != null && Number.isFinite(secondsPerChar) && secondsPerChar > 0) {
    configuredSecondsPerChar[engine] = secondsPerChar;
  } else {
    delete configuredSecondsPerChar[engine];
  }
}

/**
 * Seconds of inference per character.
 *
 * This process's own median wins; the deploy-time calibration is the fallback
 * for a fleet that has not rendered here yet. Null when neither exists, so a
 * caller cannot mistake "no data" for "fast".
 *
 * The median is of the per-sample rates, not the rate of the summed totals:
 * one very long section must not outweigh several ordinary ones.
 */
export function measuredSecondsPerChar(engine: KokoroEngineClass): number | null {
  const rates = samples[engine]
    .filter((sample) => sample.chars > 0 && sample.inferSeconds > 0)
    .map((sample) => sample.inferSeconds / sample.chars);
  const own = median(rates);
  if (own != null) return own;
  return configuredSecondsPerChar[engine] ?? null;
}

/**
 * Seconds a cold start took, from this process's own samples. Null until a
 * cold start has been observed, so an estimate says "unknown" instead of
 * assuming the good case.
 */
export function measuredColdStartSeconds(engine: KokoroEngineClass): number | null {
  return median(coldStarts[engine]);
}

/**
 * The slowest cold start this process has measured.
 *
 * A handoff is planned against this, not the median. The measured L4 cold
 * start is a 27 s median but 84–112 s on 4 of 10 starts, and a book that
 * commits to the GPU cannot change its mind halfway: charging the worst
 * observed start is what keeps a thin saving from becoming a stall. Null
 * until a cold start has been seen.
 */
export function measuredWorstColdStartSeconds(
  engine: KokoroEngineClass
): number | null {
  const starts = coldStarts[engine];
  if (starts.length === 0) return null;
  return Math.max(...starts);
}

/** How many samples back a measurement. Exposed for the handoff log line. */
export function kokoroTimingSampleCount(engine: KokoroEngineClass): number {
  return samples[engine].length;
}

/**
 * Record one Kokoro HTTP call from its response timing headers.
 *
 * Shared by all four stock Kokoro CPU providers (Drew, Esther/Heart, George,
 * Walter/Sowell) and the L4 endpoint so every Kokoro call feeds the same
 * measured per-character rate and cold-start record.
 */
export function recordKokoroTimingFromHeaders(input: {
  engine: KokoroEngineClass;
  chars: number;
  headerMs: number;
  timing: Pick<SowellRequestTiming, "inferMs" | "loadMs" | "init">;
}): void {
  const loadSeconds = (input.timing.loadMs ?? 0) / 1000;
  const inferSeconds =
    input.timing.inferMs != null && input.timing.inferMs > 0
      ? input.timing.inferMs / 1000
      : Math.max(0, input.headerMs - (input.timing.loadMs ?? 0)) / 1000;
  recordKokoroTiming({
    engine: input.engine,
    chars: input.chars,
    inferSeconds,
    loadSeconds,
    headerSeconds: input.headerMs / 1000,
    coldStart: input.timing.init === 1,
  });
}
