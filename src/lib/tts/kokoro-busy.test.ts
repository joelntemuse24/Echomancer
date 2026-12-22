import { afterEach, describe, expect, it } from "vitest";
import { FishRateLimitError } from "./providers/fish";
import { resetKokoroInFlightForTests } from "./kokoro-inflight";
import {
  fetchKokoroUntilReady,
  isKokoroBusyError,
  KokoroBusyError,
  waitKokoroBusyRetry,
} from "./kokoro-busy";

describe("Kokoro 429 backpressure", () => {
  afterEach(() => {
    resetKokoroInFlightForTests();
    process.env.KOKORO_BUSY_BACKOFF_MS = "0";
    delete process.env.KOKORO_BUSY_BUDGET_MS;
  });

  it("waits across a cold-start budget instead of giving up after 120ms", async () => {
    let now = 0;
    const sleeps: number[] = [];
    const ok = await waitKokoroBusyRetry({
      attempt: 0,
      startedAt: 0,
      env: { KOKORO_BUSY_BACKOFF_MS: "250", KOKORO_BUSY_BUDGET_MS: "30000" } as NodeJS.ProcessEnv,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    expect(ok).toBe(true);
    expect(sleeps).toEqual([250]);
    expect(now).toBeLessThan(30_000);
  });

  it("yields once the cold-start budget is spent", async () => {
    const ok = await waitKokoroBusyRetry({
      attempt: 4,
      startedAt: 0,
      env: { KOKORO_BUSY_BUDGET_MS: "0" } as NodeJS.ProcessEnv,
      now: () => 0,
      sleep: async () => undefined,
    });
    expect(ok).toBe(false);
  });

  it("retries 429 until a take returns", async () => {
    let calls = 0;
    const res = await fetchKokoroUntilReady({
      label: "Drew",
      post: async () => {
        calls += 1;
        if (calls < 3) return new Response("busy", { status: 429 });
        return new Response("wav", { status: 200 });
      },
    });
    expect(res.status).toBe(200);
    expect(calls).toBe(3);
  });

  it("throws KokoroBusyError after the budget, which is not a section failure", async () => {
    process.env.KOKORO_BUSY_BUDGET_MS = "0";
    try {
      await expect(
        fetchKokoroUntilReady({
          label: "Drew",
          post: async () => new Response("busy", { status: 429 }),
        })
      ).rejects.toBeInstanceOf(KokoroBusyError);
      expect(isKokoroBusyError(new Error("Drew TTS 429: busy"))).toBe(true);
      expect(isKokoroBusyError(new KokoroBusyError("Drew TTS 429: busy"))).toBe(
        true
      );
    } finally {
      delete process.env.KOKORO_BUSY_BUDGET_MS;
    }
  });

  it("does not treat a Fish 429 as Kokoro backpressure", () => {
    const fish = new FishRateLimitError(
      1500,
      "Fish TTS 429 (model=s2.1-pro-free, voice=clone:abc): slow down"
    );
    expect(isKokoroBusyError(fish)).toBe(false);
    expect(
      isKokoroBusyError(
        new Error("Fish TTS 429 (model=s2.1-pro-free, voice=clone:abc): slow down")
      )
    ).toBe(false);
  });
});
