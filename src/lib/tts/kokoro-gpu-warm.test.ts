import { afterEach, describe, expect, it, vi } from "vitest";
import {
  KOKORO_GPU_PREP_WARM_INTERVAL_MS,
  KOKORO_GPU_PREP_WARM_MAX_MS,
  holdKokoroGpuWarmDuringPrep,
  resetKokoroGpuWarmForTests,
} from "@/lib/tts/kokoro-gpu-warm";

const ENV = {
  KOKORO_GPU_URL: "https://kokoro-gpu.example.modal.run",
  KOKORO_GPU_TOKEN: "gpu-token",
} as NodeJS.ProcessEnv;

afterEach(() => {
  resetKokoroGpuWarmForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("holdKokoroGpuWarmDuringPrep", () => {
  it("posts a warm immediately and re-pings inside the scaledown window", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, warm: true }), { status: 200 })
    );
    const release = holdKokoroGpuWarmDuringPrep(
      "job_prep",
      ENV,
      fetchImpl as typeof fetch
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(
      "https://kokoro-gpu.example.modal.run"
    );
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toEqual({
      warm: true,
    });

    await vi.advanceTimersByTimeAsync(KOKORO_GPU_PREP_WARM_INTERVAL_MS);
    expect(fetchImpl.mock.calls.length).toBeGreaterThanOrEqual(2);
    const afterFirstPing = fetchImpl.mock.calls.length;

    await vi.advanceTimersByTimeAsync(KOKORO_GPU_PREP_WARM_INTERVAL_MS);
    expect(fetchImpl.mock.calls.length).toBeGreaterThan(afterFirstPing);

    release();
    const atRelease = fetchImpl.mock.calls.length;
    await vi.advanceTimersByTimeAsync(KOKORO_GPU_PREP_WARM_INTERVAL_MS * 4);
    expect(fetchImpl.mock.calls.length).toBe(atRelease);
    // Idempotent: a second release is a no-op, not an error.
    release();
    await vi.advanceTimersByTimeAsync(KOKORO_GPU_PREP_WARM_INTERVAL_MS);
    expect(fetchImpl.mock.calls.length).toBe(atRelease);
  });

  it("stops at the five-minute safety ceiling without a release", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, warm: true }), { status: 200 })
    );
    holdKokoroGpuWarmDuringPrep(
      "job_ceiling",
      ENV,
      fetchImpl as typeof fetch
    );
    await vi.advanceTimersByTimeAsync(KOKORO_GPU_PREP_WARM_MAX_MS + 60_000);
    const atCeiling = fetchImpl.mock.calls.length;
    expect(atCeiling).toBeGreaterThan(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchImpl.mock.calls.length).toBe(atCeiling);
  });

  it("does not post and releases safely when the GPU is unconfigured", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn();
    const release = holdKokoroGpuWarmDuringPrep(
      "job_unconfigured",
      {} as NodeJS.ProcessEnv,
      fetchImpl as typeof fetch
    );
    await vi.advanceTimersByTimeAsync(KOKORO_GPU_PREP_WARM_INTERVAL_MS * 2);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(() => release()).not.toThrow();
  });
});
