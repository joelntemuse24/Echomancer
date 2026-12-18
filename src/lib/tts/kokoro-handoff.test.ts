import { beforeEach, describe, expect, it } from "vitest";
import {
  decideKokoroHandoff,
  estimateGpuStartupSeconds,
  KOKORO_GPU_OPENER_SECTIONS,
  kokoroSectionStaysOnCpu,
} from "@/lib/tts/kokoro-handoff";
import {
  kokoroTimingSampleCount,
  measuredColdStartSeconds,
  measuredSecondsPerChar,
  recordKokoroTiming,
  resetKokoroTimingForTests,
} from "@/lib/tts/kokoro-timing";

/**
 * Measured rates, roughly the ones the owner reported: a warm L4 section is
 * ~1.8 s against ~18–21 s on CPU, for the same 700-character section.
 */
const CPU_SECONDS_PER_CHAR = 20 / 700;
const GPU_SECONDS_PER_CHAR = 1.8 / 700;

function seedCpu(sections = 3, chars = 700): void {
  for (let i = 0; i < sections; i += 1) {
    recordKokoroTiming({
      engine: "cpu",
      chars,
      inferSeconds: chars * CPU_SECONDS_PER_CHAR,
      loadSeconds: 0,
      headerSeconds: chars * CPU_SECONDS_PER_CHAR + 0.05,
      coldStart: false,
    });
  }
}

function seedGpu(sections = 1, chars = 700): void {
  for (let i = 0; i < sections; i += 1) {
    recordKokoroTiming({
      engine: "gpu",
      chars,
      inferSeconds: chars * GPU_SECONDS_PER_CHAR,
      loadSeconds: 0,
      headerSeconds: chars * GPU_SECONDS_PER_CHAR + 0.05,
      coldStart: false,
    });
  }
}

function seedGpuColdStart(seconds: number): void {
  recordKokoroTiming({
    engine: "gpu",
    chars: 700,
    inferSeconds: 700 * GPU_SECONDS_PER_CHAR,
    loadSeconds: seconds,
    headerSeconds: seconds,
    coldStart: true,
  });
}

beforeEach(() => {
  resetKokoroTimingForTests();
});

describe("Kokoro timing record", () => {
  it("measures the median seconds per character, not the total", () => {
    recordKokoroTiming({
      engine: "cpu",
      chars: 100,
      inferSeconds: 1,
      loadSeconds: 0,
      headerSeconds: 1,
      coldStart: false,
    });
    // One long section at the same rate must not drag the median.
    recordKokoroTiming({
      engine: "cpu",
      chars: 10_000,
      inferSeconds: 100,
      loadSeconds: 0,
      headerSeconds: 100,
      coldStart: false,
    });
    expect(measuredSecondsPerChar("cpu")).toBeCloseTo(0.01, 6);
    expect(kokoroTimingSampleCount("cpu")).toBe(2);
  });

  it("reports nothing until a sample exists", () => {
    expect(measuredSecondsPerChar("cpu")).toBeNull();
    expect(measuredSecondsPerChar("gpu")).toBeNull();
    expect(measuredColdStartSeconds("gpu")).toBeNull();
  });

  it("keeps a cold start separate from warm renders", () => {
    seedGpu();
    expect(measuredColdStartSeconds("gpu")).toBeNull();
    seedGpuColdStart(27);
    expect(measuredColdStartSeconds("gpu")).toBeCloseTo(27, 3);
    // The warm sample still sets the rate; the cold one is longer, and the
    // median of two rates is what a single probe would otherwise skew.
    expect(measuredSecondsPerChar("gpu")).not.toBeNull();
  });

  it("ignores a sample with no usable numbers", () => {
    recordKokoroTiming({
      engine: "cpu",
      chars: 0,
      inferSeconds: 1,
      loadSeconds: 0,
      headerSeconds: 1,
      coldStart: false,
    });
    recordKokoroTiming({
      engine: "cpu",
      chars: 100,
      inferSeconds: 0,
      loadSeconds: 0,
      headerSeconds: 1,
      coldStart: false,
    });
    expect(measuredSecondsPerChar("cpu")).toBeNull();
  });
});

describe("Kokoro opener stays on CPU", () => {
  it("keeps section 0 and section 1 on the CPU fleet", () => {
    expect(KOKORO_GPU_OPENER_SECTIONS).toBe(2);
    expect(kokoroSectionStaysOnCpu(0)).toBe(true);
    expect(kokoroSectionStaysOnCpu(1)).toBe(true);
    expect(kokoroSectionStaysOnCpu(2)).toBe(false);
  });

  it("never moves an opener section, even with a warm GPU and a huge book", () => {
    seedCpu();
    seedGpu();
    for (const index of [0, 1]) {
      expect(
        decideKokoroHandoff({
          remainingSections: 500,
          remainingChars: 350_000,
          index,
          gpuReady: true,
          cpuLanes: 1,
          gpuLanes: 1,
          gpuStartupSeconds: 0,
        })
      ).toMatchObject({ move: false, reason: "opener" });
    }
  });
});

describe("Kokoro L4 handoff decision", () => {
  it("stays on CPU when nothing has been measured", () => {
    expect(
      decideKokoroHandoff({
        remainingSections: 100,
        remainingChars: 70_000,
        index: 2,
        gpuReady: true,
        cpuLanes: 1,
        gpuLanes: 1,
        gpuStartupSeconds: 0,
      })
    ).toMatchObject({ move: false, reason: "no-cpu-measurement" });
  });

  it("stays on CPU while the L4 is not serving", () => {
    seedCpu();
    expect(
      decideKokoroHandoff({
        remainingSections: 100,
        remainingChars: 70_000,
        index: 2,
        gpuReady: false,
        cpuLanes: 1,
        gpuLanes: 1,
      })
    ).toMatchObject({ move: false, reason: "gpu-not-ready" });
  });

  it("probes once for a GPU rate when the L4 is warm and the book is long", () => {
    seedCpu();
    expect(
      decideKokoroHandoff({
        remainingSections: 60,
        remainingChars: 42_000,
        index: 2,
        gpuReady: true,
        cpuLanes: 1,
        gpuLanes: 1,
        gpuStartupSeconds: 0,
      })
    ).toMatchObject({ move: true, reason: "probe" });
  });

  it("does not probe for a book that would finish before a restore pays off", () => {
    seedCpu();
    // 3 sections of CPU work is ~60s; a 27s cold start plus a GPU render is
    // not clearly better, and the estimate must say so.
    const decision = decideKokoroHandoff({
      remainingSections: 3,
      remainingChars: 2_100,
      index: 2,
      gpuReady: true,
      cpuLanes: 1,
      gpuLanes: 1,
      gpuStartupSeconds: 200,
    });
    expect(decision.move).toBe(false);
    expect(decision.reason).toBe("not-enough-work");
  });

  it("moves a long book once both rates are measured", () => {
    seedCpu();
    seedGpu();
    const decision = decideKokoroHandoff({
      remainingSections: 60,
      remainingChars: 42_000,
      index: 2,
      gpuReady: true,
      gpuStartupSeconds: 0,
    });
    expect(decision).toMatchObject({ move: true, reason: "worth-it" });
    // CPU ~1200s, GPU ~108s: the saving is the difference.
    expect(decision.savedSeconds).toBeGreaterThan(1_000);
  });

  it("keeps a short book on CPU even with both rates measured", () => {
    seedCpu();
    seedGpu();
    const decision = decideKokoroHandoff({
      remainingSections: 2,
      remainingChars: 1_400,
      index: 2,
      gpuReady: true,
      // A cold start the book cannot amortise.
      gpuStartupSeconds: 27,
    });
    expect(decision.move).toBe(false);
    expect(decision.reason).toBe("not-enough-work");
  });

  it("does not move when the GPU's remaining startup eats the saving", () => {
    seedCpu();
    seedGpu();
    // CPU ~40s of work, a 112s cold start (the measured worst case).
    const decision = decideKokoroHandoff({
      remainingSections: 2,
      remainingChars: 1_400,
      index: 2,
      gpuReady: true,
      gpuStartupSeconds: 112,
    });
    expect(decision.move).toBe(false);
    expect(decision.savedSeconds).toBeLessThan(0);
  });

  it("moves once the saving clears a 27s cold start", () => {
    seedCpu();
    seedGpu();
    // CPU ~1200s against GPU ~108s + 27s: clearly worth it.
    expect(
      decideKokoroHandoff({
        remainingSections: 60,
        remainingChars: 42_000,
        index: 2,
        gpuReady: true,
        cpuLanes: 1,
        gpuLanes: 1,
        gpuStartupSeconds: 27,
      })
    ).toMatchObject({ move: true, reason: "worth-it" });
  });

  it("respects the rollback flag", () => {
    seedCpu();
    seedGpu();
    expect(
      decideKokoroHandoff({
        remainingSections: 60,
        remainingChars: 42_000,
        index: 2,
        gpuReady: true,
        enabled: false,
      })
    ).toMatchObject({ move: false, reason: "disabled" });
  });

  it("reports no work left rather than moving nothing", () => {
    seedCpu();
    seedGpu();
    expect(
      decideKokoroHandoff({
        remainingSections: 0,
        remainingChars: 0,
        index: 2,
        gpuReady: true,
      })
    ).toMatchObject({ move: false, reason: "not-enough-work" });
  });
});

describe("Kokoro handoff compares wall clocks, not serial work", () => {
  it("does not move a book whose CPU fleet already renders it in parallel", () => {
    seedCpu();
    seedGpu();
    // 16 remaining sections, 700 chars each. Serially the CPU needs ~320s and
    // the GPU ~29s, which looks like a huge win. But this book holds 16 CPU
    // lanes: its CPU wall is one section (~20s), so a 27s restore plus a GPU
    // render is *slower*. The decision must say no.
    const decision = decideKokoroHandoff({
      remainingSections: 16,
      remainingChars: 16 * 700,
      index: 2,
      gpuReady: true,
      cpuLanes: 16,
      gpuLanes: 4,
      gpuStartupSeconds: 27,
    });
    expect(decision.move).toBe(false);
  });

  it("moves a book long enough to beat the CPU fleet's own parallelism", () => {
    seedCpu();
    seedGpu();
    // 143 sections: the CPU fleet needs ~9 waves (~180s) and the L4 needs a
    // restore plus ~36 waves of its own (~92s). That clears the margin.
    const decision = decideKokoroHandoff({
      remainingSections: 143,
      remainingChars: 143 * 700,
      index: 2,
      gpuReady: true,
      cpuLanes: 16,
      gpuLanes: 4,
      gpuStartupSeconds: 27,
    });
    expect(decision).toMatchObject({ move: true, reason: "worth-it" });
  });

  it("counts the lanes when estimating the CPU wall", () => {
    seedCpu();
    seedGpu();
    const serial = decideKokoroHandoff({
      remainingSections: 60,
      remainingChars: 42_000,
      index: 2,
      gpuReady: true,
      cpuLanes: 1,
      gpuLanes: 1,
      gpuStartupSeconds: 0,
    });
    const parallel = decideKokoroHandoff({
      remainingSections: 60,
      remainingChars: 42_000,
      index: 2,
      gpuReady: true,
      cpuLanes: 16,
      gpuLanes: 4,
      gpuStartupSeconds: 0,
    });
    // Same work, fewer CPU wall seconds to save when the fleet is wider.
    expect(serial.savedSeconds!).toBeGreaterThan(parallel.savedSeconds!);
  });
});

describe("Kokoro GPU startup estimate", () => {
  it("is zero for a pool that is already serving", () => {
    expect(estimateGpuStartupSeconds(true)).toBe(0);
  });

  it("uses the measured cold start for a pool that is not", () => {
    expect(estimateGpuStartupSeconds(false)).toBeNull();
    seedGpuColdStart(27);
    expect(estimateGpuStartupSeconds(false)).toBeCloseTo(27, 3);
  });
});
