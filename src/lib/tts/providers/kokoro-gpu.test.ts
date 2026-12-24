import { afterEach, describe, expect, it } from "vitest";
import {
  enterKokoroGpuBook,
  kokoroGpuEnabled,
  kokoroGpuRequiredForDrewProsody,
  kokoroGpuFleetLanes,
  kokoroGpuLaneBudget,
  leaveKokoroGpuBook,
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

  it("does not cap concurrent L4 POSTs at an invented fleet size", () => {
    const env = { KOKORO_GPU_MAX_CONTAINERS: "2" } as NodeJS.ProcessEnv;
    expect(tryAcquireKokoroGpuFleetSlot(env)).toBe(true);
    expect(tryAcquireKokoroGpuFleetSlot(env)).toBe(true);
    expect(tryAcquireKokoroGpuFleetSlot(env)).toBe(true);
    releaseKokoroGpuFleetSlot();
    expect(tryAcquireKokoroGpuFleetSlot(env)).toBe(true);
  });
});

describe("L4 eligibility and lane budget", () => {
  afterEach(() => {
    resetKokoroGpuFleetSlotsForTests();
  });

  it("hands every configured Kokoro book to the L4, regardless of length", () => {
    expect(kokoroGpuEnabled({ ...BASE })).toBe(true);
    expect(kokoroGpuEnabled({ ...BASE, KOKORO_GPU: "0" })).toBe(false);
  });

  it("requires the L4 for Drew when prosody G is on and the CPU fleet is ONNX", () => {
    expect(
      kokoroGpuRequiredForDrewProsody("drew", {
        ...BASE,
        DREW_PROSODY_RULES: "1",
        KOKORO_RUNTIME: "onnx",
      })
    ).toBe(true);
    expect(
      kokoroGpuRequiredForDrewProsody("drew", {
        ...BASE,
        DREW_PROSODY_RULES: "1",
        KOKORO_RUNTIME: "torch",
      })
    ).toBe(false);
    expect(
      kokoroGpuRequiredForDrewProsody("heart", {
        ...BASE,
        DREW_PROSODY_RULES: "1",
        KOKORO_RUNTIME: "onnx",
      })
    ).toBe(true);
    expect(
      kokoroGpuRequiredForDrewProsody("heart", {
        ...BASE,
        KOKORO_FUJISAKI: "0",
        DREW_PROSODY_RULES: "1",
        KOKORO_RUNTIME: "onnx",
      })
    ).toBe(false);
  });

  it("requires the L4 for Arthur when prosody G is on and the CPU fleet is ONNX", () => {
    expect(
      kokoroGpuRequiredForDrewProsody("arthur", {
        ...BASE,
        ARTHUR_PROSODY_RULES: "1",
        KOKORO_RUNTIME: "onnx",
      })
    ).toBe(true);
    expect(
      kokoroGpuRequiredForDrewProsody("arthur", {
        ...BASE,
        ARTHUR_PROSODY_RULES: "1",
        KOKORO_RUNTIME: "torch",
      })
    ).toBe(false);
    expect(
      kokoroGpuRequiredForDrewProsody("sowell", {
        ...BASE,
        ARTHUR_PROSODY_RULES: "1",
        KOKORO_RUNTIME: "onnx",
      })
    ).toBe(true);
    expect(
      kokoroGpuRequiredForDrewProsody("sowell", {
        ...BASE,
        KOKORO_FUJISAKI: "0",
        ARTHUR_PROSODY_RULES: "1",
        KOKORO_RUNTIME: "onnx",
      })
    ).toBe(false);
    expect(
      kokoroGpuRequiredForDrewProsody("arthur", {
        ...BASE,
        DREW_PROSODY_RULES: "1",
        KOKORO_RUNTIME: "onnx",
      })
    ).toBe(true);
    expect(
      kokoroGpuRequiredForDrewProsody("arthur", {
        ...BASE,
        KOKORO_FUJISAKI: "0",
        DREW_PROSODY_RULES: "1",
        KOKORO_RUNTIME: "onnx",
      })
    ).toBe(false);
  });

  it("lets each GPU book use its own claim width", () => {
    const env = { KOKORO_GPU_MAX_CONTAINERS: "8" } as NodeJS.ProcessEnv;
    enterKokoroGpuBook("book-a");
    expect(kokoroGpuLaneBudget(64, env)).toBe(Math.min(64, kokoroGpuFleetLanes(env)));
    enterKokoroGpuBook("book-b");
    expect(kokoroGpuLaneBudget(64, env)).toBe(Math.min(64, kokoroGpuFleetLanes(env)));
    leaveKokoroGpuBook("book-a");
    expect(kokoroGpuLaneBudget(64, env)).toBe(Math.min(64, kokoroGpuFleetLanes(env)));
  });
});
