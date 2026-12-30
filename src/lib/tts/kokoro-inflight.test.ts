import { availableParallelism } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import {
  KOKORO_INFLIGHT_BYTES,
  KOKORO_INFLIGHT_RAM_SHARE,
  kokoroHostInFlightCap,
  kokoroInFlightStart,
  kokoroLiveInFlightLimit,
  noteKokoroBusy,
  noteKokoroTakeOk,
  resetKokoroInFlightForTests,
} from "./kokoro-inflight";
import { sowellBookLanes, sowellCallCap } from "./sowell-voice";
import { planKokoroBookLanes } from "./kokoro-pool";

describe("Kokoro host in-flight cap", () => {
  afterEach(() => {
    resetKokoroInFlightForTests();
  });

  it("derives the ceiling from host RAM and the WAV budget", () => {
    const hostMem = 16 * 1024 * 1024 * 1024;
    const expected = Math.max(
      1,
      Math.floor((hostMem * KOKORO_INFLIGHT_RAM_SHARE) / KOKORO_INFLIGHT_BYTES)
    );
    expect(kokoroHostInFlightCap({} as NodeJS.ProcessEnv, hostMem)).toBe(expected);
    expect(expected).toBeLessThan(2505);
    expect(kokoroHostInFlightCap({ KOKORO_WORKER_INFLIGHT: "12" } as NodeJS.ProcessEnv, hostMem)).toBe(
      12
    );
  });

  it("does not open one lane per remaining section of a 2505-section book", () => {
    const env = { KOKORO_RUNTIME: "onnx" } as NodeJS.ProcessEnv;
    const fleet = sowellCallCap(env);
    const configured = sowellBookLanes(env);
    expect(Number.isFinite(fleet)).toBe(true);
    expect(fleet).toBeGreaterThanOrEqual(1);
    expect(fleet).toBeLessThan(2505);
    expect(configured).toBe(fleet);
    expect(
      planKokoroBookLanes({
        configured,
        fleet,
        activeBooks: 1,
        remainingSections: 2505,
        rank: 0,
      })
    ).toBeLessThanOrEqual(fleet);
    expect(
      planKokoroBookLanes({
        configured,
        fleet,
        activeBooks: 1,
        remainingSections: 2505,
        rank: 0,
      })
    ).toBeLessThan(2505);
  });

  it("ramps up after a take and halves on 429", () => {
    const env = { KOKORO_WORKER_INFLIGHT: "32" } as NodeJS.ProcessEnv;
    // The live limit seeds from the real core count, so the expected start
    // must use the same count on any host (not a hardcoded 4).
    const start = kokoroInFlightStart(
      env,
      16 * 1024 * 1024 * 1024,
      availableParallelism()
    );
    expect(kokoroLiveInFlightLimit(env)).toBe(start);
    const grown = noteKokoroTakeOk(env);
    expect(grown).toBeGreaterThan(start);
    expect(grown).toBeLessThanOrEqual(32);
    const halved = noteKokoroBusy(env);
    expect(halved).toBe(Math.max(1, Math.floor(grown / 2)));
  });
});
