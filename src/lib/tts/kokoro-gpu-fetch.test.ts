import { describe, expect, it } from "vitest";
import {
  KOKORO_GPU_CONNECT_TIMEOUT_MS,
  KOKORO_GPU_HEADERS_TIMEOUT_MS,
  KOKORO_GPU_WAVE_BUDGET_MS,
  UNDICI_DEFAULT_HEADERS_TIMEOUT_MS,
  kokoroGpuFetch,
} from "@/lib/tts/kokoro-gpu-fetch";

describe("Kokoro GPU fetch clock", () => {
  it("waits past Node's 300 s header timeout and past the VM wave", () => {
    expect(UNDICI_DEFAULT_HEADERS_TIMEOUT_MS).toBe(300_000);
    expect(KOKORO_GPU_HEADERS_TIMEOUT_MS).toBeGreaterThan(
      UNDICI_DEFAULT_HEADERS_TIMEOUT_MS
    );
    expect(KOKORO_GPU_HEADERS_TIMEOUT_MS).toBeGreaterThan(KOKORO_GPU_WAVE_BUDGET_MS);
    expect(KOKORO_GPU_HEADERS_TIMEOUT_MS).toBeGreaterThan(482_000);
  });

  it("still fails an unreachable host quickly", () => {
    expect(KOKORO_GPU_CONNECT_TIMEOUT_MS).toBe(10_000);
  });

  it("sends the GPU POST through the long-timeout dispatcher", async () => {
    const original = globalThis.fetch;
    let dispatcher: unknown;
    globalThis.fetch = (async (_input, init) => {
      dispatcher = (init as RequestInit & { dispatcher?: unknown }).dispatcher;
      return new Response("ok");
    }) as typeof fetch;
    try {
      const response = await kokoroGpuFetch("https://gpu.example.test/");
      expect(response.status).toBe(200);
      expect(dispatcher).toBeTruthy();
    } finally {
      globalThis.fetch = original;
    }
  });
});
