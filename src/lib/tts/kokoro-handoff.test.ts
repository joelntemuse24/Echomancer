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
  measuredWorstColdStartSeconds,
  recordKokoroTiming,
  resetKokoroTimingForTests,
  setConfiguredSecondsPerChar,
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

  it("uses the deploy-time calibration until this process measures its own", () => {
    setConfiguredSecondsPerChar("gpu", GPU_SECONDS_PER_CHAR);
    expect(measuredSecondsPerChar("gpu")).toBeCloseTo(GPU_SECONDS_PER_CHAR, 9);
    // A real sample always wins over the calibration.
    recordKokoroTiming({
      engine: "gpu",
      chars: 700,
      inferSeconds: 700 * GPU_SECONDS_PER_CHAR * 2,
      loadSeconds: 0,
      headerSeconds: 1,
      coldStart: false,
    });
    expect(measuredSecondsPerChar("gpu")!).toBeGreaterThan(GPU_SECONDS_PER_CHAR);
  });

  it("keeps a cold start separate from warm renders", () => {
    seedGpu();
    expect(measuredColdStartSeconds("gpu")).toBeNull();
    seedGpuColdStart(27);
    expect(measuredColdStartSeconds("gpu")).toBeCloseTo(27, 3);
  });

  it("remembers the worst cold start, not the median", () => {
    seedGpuColdStart(27);
    seedGpuColdStart(112);
    seedGpuColdStart(30);
    // The median is 30; the estimate must use the tail a book can actually
    // hit, because it cannot change engines halfway.
    expect(measuredColdStartSeconds("gpu")).toBeCloseTo(30, 3);
    expect(measuredWorstColdStartSeconds("gpu")).toBeCloseTo(112, 3);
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
          cpuLanes: 1,
          gpuLanes: 1,
          startupSeconds: 0,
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
        cpuLanes: 1,
        gpuLanes: 1,
        startupSeconds: 0,
      })
    ).toMatchObject({ move: false, reason: "no-cpu-measurement" });
  });

  it("stays on CPU when the GPU rate is unmeasured", () => {
    seedCpu();
    expect(
      decideKokoroHandoff({
        remainingSections: 100,
        remainingChars: 70_000,
        index: 2,
        cpuLanes: 1,
        gpuLanes: 1,
        startupSeconds: 27,
      })
    ).toMatchObject({ move: false, reason: "no-gpu-measurement" });
  });

  it("stays on CPU when the startup is unknown", () => {
    seedCpu();
    seedGpu();
    expect(
      decideKokoroHandoff({
        remainingSections: 100,
        remainingChars: 70_000,
        index: 2,
        cpuLanes: 1,
        gpuLanes: 1,
        startupSeconds: Number.NaN,
      })
    ).toMatchObject({ move: false, reason: "no-startup-measurement" });
  });

  it("moves a long book when the CPU wall beats the GPU wall plus startup", () => {
    seedCpu();
    seedGpu();
    const decision = decideKokoroHandoff({
      remainingSections: 60,
      remainingChars: 42_000,
      index: 2,
      cpuLanes: 1,
      gpuLanes: 1,
      startupSeconds: 0,
    });
    expect(decision).toMatchObject({ move: true, reason: "worth-it" });
    // CPU ~1200s against GPU ~108s.
    expect(decision.cpuSeconds).toBeGreaterThan(1_000);
    expect(decision.gpuSeconds).toBeLessThan(200);
  });

  it("keeps a one-section tail on CPU when its work does not clear the startup", () => {
    seedCpu();
    seedGpu();
    // One 700-char section left: ~20s of CPU wall, against a 27s restore plus
    // ~1.8s of GPU render. The restore costs more than the section it saves.
    const decision = decideKokoroHandoff({
      remainingSections: 1,
      remainingChars: 700,
      index: 2,
      cpuLanes: 1,
      gpuLanes: 1,
      startupSeconds: 27,
    });
    expect(decision.move).toBe(false);
    expect(decision.reason).toBe("not-enough-work");
    // The comparison itself is reported, so a log line can explain it.
    expect(decision.cpuSeconds).toBeCloseTo(20, 0);
    expect(decision.gpuSeconds).toBeCloseTo(28.8, 0);
  });

  it("moves a two-section tail, which does clear a median restore", () => {
    seedCpu();
    seedGpu();
    // ~40s of CPU wall against 27s + ~3.6s. No margin constant decides this;
    // the comparison does.
    expect(
      decideKokoroHandoff({
        remainingSections: 2,
        remainingChars: 1_400,
        index: 2,
        cpuLanes: 1,
        gpuLanes: 1,
        startupSeconds: 27,
      })
    ).toMatchObject({ move: true, reason: "worth-it" });
  });

  it("does not move when the worst measured cold start eats the saving", () => {
    seedCpu();
    seedGpu();
    const decision = decideKokoroHandoff({
      remainingSections: 2,
      remainingChars: 1_400,
      index: 2,
      cpuLanes: 1,
      gpuLanes: 1,
      startupSeconds: 112,
    });
    expect(decision.move).toBe(false);
    expect(decision.cpuSeconds!).toBeLessThan(decision.gpuSeconds!);
  });

  it("respects the rollback flag", () => {
    seedCpu();
    seedGpu();
    expect(
      decideKokoroHandoff({
        remainingSections: 60,
        remainingChars: 42_000,
        index: 2,
        cpuLanes: 1,
        gpuLanes: 1,
        startupSeconds: 0,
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
        cpuLanes: 1,
        gpuLanes: 1,
        startupSeconds: 0,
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
      cpuLanes: 16,
      gpuLanes: 8,
      startupSeconds: 27,
    });
    expect(decision.move).toBe(false);
  });

  it("moves a book long enough to beat the CPU fleet's own parallelism", () => {
    seedCpu();
    seedGpu();
    // 143 sections: the CPU fleet needs ~9 waves (~180s) and the L4 needs a
    // restore plus ~18 waves of its own (~59s).
    const decision = decideKokoroHandoff({
      remainingSections: 143,
      remainingChars: 143 * 700,
      index: 2,
      cpuLanes: 16,
      gpuLanes: 8,
      startupSeconds: 27,
    });
    expect(decision).toMatchObject({ move: true, reason: "worth-it" });
  });

  it("counts the lanes when estimating each fleet's wall", () => {
    seedCpu();
    seedGpu();
    const serial = decideKokoroHandoff({
      remainingSections: 60,
      remainingChars: 42_000,
      index: 2,
      cpuLanes: 1,
      gpuLanes: 1,
      startupSeconds: 0,
    });
    const parallel = decideKokoroHandoff({
      remainingSections: 60,
      remainingChars: 42_000,
      index: 2,
      cpuLanes: 16,
      gpuLanes: 8,
      startupSeconds: 0,
    });
    // Same work, fewer CPU wall seconds to save when the fleet is wider.
    expect(serial.cpuSeconds!).toBeGreaterThan(parallel.cpuSeconds!);
  });
});

describe("Kokoro GPU startup estimate", () => {
  it("is zero for a pool that is already serving", () => {
    expect(estimateGpuStartupSeconds(true)).toBe(0);
  });

  it("is null when neither a measurement nor a calibration exists", () => {
    expect(estimateGpuStartupSeconds(false)).toBeNull();
  });

  it("uses the worst measured cold start for a pool that is not serving", () => {
    seedGpuColdStart(27);
    seedGpuColdStart(112);
    expect(estimateGpuStartupSeconds(false)).toBeCloseTo(112, 3);
  });

  it("falls back to the deploy-time calibration", () => {
    expect(estimateGpuStartupSeconds(false, 90)).toBeCloseTo(90, 3);
    // A real measurement wins over the configured number.
    seedGpuColdStart(112);
    expect(estimateGpuStartupSeconds(false, 90)).toBeCloseTo(112, 3);
  });
});
