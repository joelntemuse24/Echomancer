import { afterEach, describe, expect, it } from "vitest";
import {
  kokoroGpuEnabled,
  releaseKokoroGpuFleetSlot,
  resetKokoroGpuFleetSlotsForTests,
  tryAcquireKokoroGpuFleetSlot,
} from "@/lib/tts/providers/kokoro-gpu";

const BASE = {
  KOKORO_GPU_URL: "https://acme--echomancer-kokoro-gpu-gpuspeaker-speak.modal.run",
  KOKORO_GPU_TOKEN: "gpu-token",
} as NodeJS.ProcessEnv;

describe("kokoroGpuEnabled", () => {
  it("is on for a torch worker with the L4 URL and token", () => {
    expect(kokoroGpuEnabled({ ...BASE })).toBe(true);
  });

  it("is on for an ONNX worker with the L4 URL and token", () => {
    expect(kokoroGpuEnabled({ ...BASE, KOKORO_RUNTIME: "onnx" })).toBe(true);
  });

  it("stays off when the L4 URL is unset, the rollback flag is set, or every section is local", () => {
    expect(kokoroGpuEnabled({ KOKORO_GPU_TOKEN: "gpu-token" })).toBe(false);
    expect(kokoroGpuEnabled({ ...BASE, KOKORO_GPU: "0" })).toBe(false);
    expect(kokoroGpuEnabled({ ...BASE, KOKORO_LOCAL: "1" })).toBe(false);
    expect(
      kokoroGpuEnabled({
        ...BASE,
        KOKORO_RUNTIME: "onnx",
        KOKORO_LOCAL: "1",
      })
    ).toBe(false);
  });
});

describe("L4 fleet slots", () => {
  afterEach(() => {
    resetKokoroGpuFleetSlotsForTests();
  });

  it("caps concurrent POSTs at the fleet size and frees a slot on release", () => {
    const env = { KOKORO_GPU_MAX_CONTAINERS: "2" } as NodeJS.ProcessEnv;
    expect(tryAcquireKokoroGpuFleetSlot(env)).toBe(true);
    expect(tryAcquireKokoroGpuFleetSlot(env)).toBe(true);
    expect(tryAcquireKokoroGpuFleetSlot(env)).toBe(false);
    releaseKokoroGpuFleetSlot();
    expect(tryAcquireKokoroGpuFleetSlot(env)).toBe(true);
  });
});
