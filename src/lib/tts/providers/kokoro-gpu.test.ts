import { afterEach, describe, expect, it, vi } from "vitest";
import {
  enterKokoroGpuBook,
  KOKORO_GPU_FLIGHT_RETAIN_MS,
  kokoroGpuEnabled,
  kokoroGpuHedgeTimeoutMs,
  KOKORO_GPU_HEDGE_TIMEOUT_MS,
  kokoroGpuRequiredForDrewProsody,
  kokoroGpuFleetLanes,
  kokoroGpuLaneBudget,
  leaveKokoroGpuBook,
  releaseKokoroGpuFleetSlot,
  resetKokoroGpuFleetSlotsForTests,
  resetKokoroGpuSpeakFlightsForTests,
  synthesizeKokoroGpu,
  tryAcquireKokoroGpuFleetSlot,
} from "@/lib/tts/providers/kokoro-gpu";
import {
  beginKokoroGpuWarm,
  joinKokoroGpuWarm,
  resetKokoroGpuWarmForTests,
  warmQueueEstMs,
} from "@/lib/tts/kokoro-gpu-warm";

const BASE = {
  KOKORO_GPU_URL: "https://acme--echomancer-kokoro-gpu-gpuspeaker-speak.modal.run",
  KOKORO_GPU_TOKEN: "gpu-token",
} as NodeJS.ProcessEnv;

describe("L4 cold-start single flight", () => {
  afterEach(() => {
    resetKokoroGpuSpeakFlightsForTests();
    resetKokoroGpuWarmForTests();
  });

  it("joins a second section-0 call instead of posting again", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let posts = 0;
    const fetchImpl = (async () => {
      posts += 1;
      await held;
      return new Response(new Uint8Array(64), {
        status: 200,
        headers: {
          "content-type": "audio/wav",
          "x-kokoro-voice": "drew",
          "x-kokoro-speed": "0.88",
          "x-kokoro-runtime": "torch",
          "x-kokoro-engine": "gpu",
          "x-kokoro-pronunciation": "lex1",
          "x-kokoro-prosody": "G",
        },
      });
    }) as typeof fetch;
    const first = synthesizeKokoroGpu({
      text: "Hello there.",
      providerId: "drew",
      jobId: "job-cold",
      sectionIndex: 0,
      env: BASE,
      fetchImpl,
    });
    const second = synthesizeKokoroGpu({
      text: "Hello there.",
      providerId: "drew",
      jobId: "job-cold",
      sectionIndex: 0,
      env: BASE,
      fetchImpl,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(posts).toBe(1);
    release();
    await Promise.allSettled([first, second]);
    expect(posts).toBe(1);
  });

  it("keeps one warm POST in flight and lets section 0 join it", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const bodies: unknown[] = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      await held;
      return Response.json({ ok: true, state: "warm" });
    }) as typeof fetch;
    beginKokoroGpuWarm(BASE, fetchImpl);
    beginKokoroGpuWarm(BASE, fetchImpl);
    const joined = joinKokoroGpuWarm();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(bodies).toEqual([{ warm: true }]);
    release();
    await joined;
  });

  it("estimates Modal queue time from total, restore, and exec", () => {
    expect(warmQueueEstMs(10_000, 3_000)).toBe(7_000);
    expect(warmQueueEstMs(10_000, 3_000, 2_000)).toBe(5_000);
    expect(warmQueueEstMs(100, 3_000)).toBe(0);
    expect(warmQueueEstMs(10_000, 0)).toBeUndefined();
    expect(warmQueueEstMs(10_000)).toBeUndefined();
    expect(warmQueueEstMs(10_000, undefined, 2_000)).toBe(8_000);
  });

  it("logs total, restore, queue estimate, and gpu from the warm response", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const fetchImpl = (async () =>
        Response.json(
          { ok: true, state: "warm" },
          {
            headers: {
              "x-modal-restore-ms": "1200",
              "x-modal-gpu": "NVIDIA L4",
            },
          }
        )) as typeof fetch;
      beginKokoroGpuWarm(BASE, fetchImpl);
      await joinKokoroGpuWarm();
      const line = info.mock.calls
        .map((call) => String(call[0]))
        .find((text) => text.startsWith("[kokoro-gpu-warm]"));
      expect(line).toBeTruthy();
      const parsed = JSON.parse(line!.slice("[kokoro-gpu-warm] ".length));
      expect(parsed).toMatchObject({ ok: true, restore_ms: 1200, gpu: "NVIDIA L4" });
      expect(parsed.total_ms).toBeGreaterThanOrEqual(0);
      expect(parsed.ms).toBe(parsed.total_ms);
      expect(parsed.queue_est_ms).toBe(Math.max(0, parsed.total_ms - 1200));

      // With a render wall time present, it comes out of the queue too.
      resetKokoroGpuWarmForTests();
      info.mockClear();
      const execFetch = (async () =>
        Response.json(
          { ok: true, state: "warm" },
          {
            headers: {
              "x-modal-restore-ms": "200",
              "x-modal-gpu": "NVIDIA T4",
              "x-sowell-wall-ms": "100",
            },
          }
        )) as typeof fetch;
      beginKokoroGpuWarm(BASE, execFetch);
      await joinKokoroGpuWarm();
      const execLine = info.mock.calls
        .map((call) => String(call[0]))
        .find((text) => text.startsWith("[kokoro-gpu-warm]"));
      const execParsed = JSON.parse(execLine!.slice("[kokoro-gpu-warm] ".length));
      expect(execParsed).toMatchObject({ restore_ms: 200, gpu: "NVIDIA T4" });
      expect(execParsed.queue_est_ms).toBe(Math.max(0, execParsed.total_ms - 100 - 200));
    } finally {
      info.mockRestore();
    }
  });

  it("lets a later tick join the open section POST after the first waiter cancels", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let posts = 0;
    const fetchImpl = (async () => {
      posts += 1;
      await held;
      return new Response(new Uint8Array(64), {
        status: 200,
        headers: {
          "content-type": "audio/wav",
          "x-kokoro-voice": "drew",
          "x-kokoro-speed": "0.88",
          "x-kokoro-runtime": "torch",
          "x-kokoro-engine": "gpu",
          "x-kokoro-pronunciation": "lex1",
          "x-kokoro-prosody": "G",
        },
      });
    }) as typeof fetch;
    const cancel = new AbortController();
    const first = synthesizeKokoroGpu({
      text: "Hello there.",
      providerId: "drew",
      jobId: "job-later-tick",
      sectionIndex: 0,
      env: BASE,
      fetchImpl,
      signal: cancel.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(posts).toBe(1);
    cancel.abort();
    await expect(first).rejects.toThrow(/aborted/);
    const later = synthesizeKokoroGpu({
      text: "Hello there.",
      providerId: "drew",
      jobId: "job-later-tick",
      sectionIndex: 0,
      env: BASE,
      fetchImpl,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(posts).toBe(1);
    release();
    await later.catch(() => undefined);
    expect(posts).toBe(1);
  });

  it("posts again after a dead fetch clears the in-flight section", async () => {
    let posts = 0;
    const fetchImpl = (async () => {
      posts += 1;
      if (posts === 1) throw new Error("socket hang up");
      return new Response(new Uint8Array(64), {
        status: 200,
        headers: {
          "content-type": "audio/wav",
          "x-kokoro-voice": "drew",
          "x-kokoro-speed": "0.88",
          "x-kokoro-runtime": "torch",
          "x-kokoro-engine": "gpu",
          "x-kokoro-pronunciation": "lex1",
          "x-kokoro-prosody": "G",
        },
      });
    }) as typeof fetch;
    await expect(
      synthesizeKokoroGpu({
        text: "Hello there.",
        providerId: "drew",
        jobId: "job-dead",
        sectionIndex: 0,
        env: BASE,
        fetchImpl,
      })
    ).rejects.toThrow(/socket hang up/);
    await synthesizeKokoroGpu({
      text: "Hello there.",
      providerId: "drew",
      jobId: "job-dead",
      sectionIndex: 0,
      env: BASE,
      fetchImpl,
    }).catch(() => undefined);
    expect(posts).toBe(2);
  });

  it("expires a settled flight that no retry joined", async () => {
    vi.useFakeTimers();
    try {
      let posts = 0;
      const fetchImpl = (async () => {
        posts += 1;
        return new Response(new Uint8Array(64), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-kokoro-voice": "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "torch",
            "x-kokoro-engine": "gpu",
            "x-kokoro-pronunciation": "lex1",
            "x-kokoro-prosody": "G",
          },
        });
      }) as typeof fetch;
      const cancel = new AbortController();
      cancel.abort();
      await expect(
        synthesizeKokoroGpu({
          text: "Hello there.",
          providerId: "drew",
          jobId: "job-expire",
          sectionIndex: 0,
          env: BASE,
          fetchImpl,
          signal: cancel.signal,
        })
      ).rejects.toThrow(/aborted/);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(KOKORO_GPU_FLIGHT_RETAIN_MS);
      await synthesizeKokoroGpu({
        text: "Hello there.",
        providerId: "drew",
        jobId: "job-expire",
        sectionIndex: 0,
        env: BASE,
        fetchImpl,
      }).catch(() => undefined);
      expect(posts).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops waiting for a warm on cancel and leaves the warm POST open", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let warmSignal: AbortSignal | undefined;
    let posts = 0;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      posts += 1;
      warmSignal = init?.signal ?? undefined;
      await held;
      return Response.json({ ok: true, state: "warm" });
    }) as typeof fetch;
    beginKokoroGpuWarm(BASE, fetchImpl);
    const cancel = new AbortController();
    const joined = joinKokoroGpuWarm(cancel.signal);
    await new Promise((resolve) => setTimeout(resolve, 20));
    cancel.abort();
    await expect(joined).rejects.toMatchObject({ name: "AbortError" });
    expect(posts).toBe(1);
    expect(warmSignal).toBeUndefined();
    release();
    await joinKokoroGpuWarm();
    expect(posts).toBe(1);
  });
});

describe("kokoroGpuHedgeTimeoutMs", () => {
  it("bounds a hedged L4 attempt at 15 s, far above a healthy render", () => {
    // A warm L4 renders a section in 0.3-1.5 s and a healthy cold restore
    // plus render is 3-9 s. The long cold-restore budget is kept only for
    // gpuRequired books, where CPU cannot serve as a fallback.
    expect(KOKORO_GPU_HEDGE_TIMEOUT_MS).toBe(15_000);
    expect(kokoroGpuHedgeTimeoutMs("a".repeat(350))).toBe(15_000);
    expect(kokoroGpuHedgeTimeoutMs("a".repeat(700))).toBe(15_000);
    expect(kokoroGpuHedgeTimeoutMs("")).toBe(15_000);
  });
});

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

  it("does not require the L4 for Drew on an ONNX CPU fleet, which applies Prosody G itself", () => {
    expect(
      kokoroGpuRequiredForDrewProsody("drew", {
        ...BASE,
        KOKORO_RUNTIME: "onnx",
      })
    ).toBe(false);
    expect(
      kokoroGpuRequiredForDrewProsody("drew", {
        ...BASE,
        KOKORO_RUNTIME: "torch",
      })
    ).toBe(false);
    // Only an export marked as lacking the two-stage G graphs needs the L4.
    expect(
      kokoroGpuRequiredForDrewProsody("drew", {
        ...BASE,
        KOKORO_RUNTIME: "onnx",
        DREW_ONNX_PROSODY_G: "0",
      })
    ).toBe(true);
    // Heart renders stock: Drew's G flag never requires the L4.
    expect(
      kokoroGpuRequiredForDrewProsody("heart", {
        ...BASE,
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
    // Walter renders stock: Arthur's G flag never requires the L4.
    expect(
      kokoroGpuRequiredForDrewProsody("sowell", {
        ...BASE,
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
    ).toBe(false);
  });

  it("requires the L4 only for Arthur's optional Prosody G on an ONNX CPU fleet", () => {
    // Arthur's Track 8 export runs on ONNX CPU, so by default he falls
    // back freely. His optional G needs the L4.
    expect(
      kokoroGpuRequiredForDrewProsody("arthur", {
        ...BASE,
        KOKORO_RUNTIME: "onnx",
      })
    ).toBe(false);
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
    for (const providerId of ["heart", "sowell"] as const) {
      expect(
        kokoroGpuRequiredForDrewProsody(providerId, {
          ...BASE,
          KOKORO_RUNTIME: "onnx",
        }),
        providerId
      ).toBe(false);
    }
    // Drew is the exception: by default its ONNX fleet applies Prosody G,
    // so the L4 is not required; only the `DREW_ONNX_PROSODY_G=0` opt-out
    // (export marked as lacking the two-stage graphs) requires it.
    expect(
      kokoroGpuRequiredForDrewProsody("drew", { ...BASE, KOKORO_RUNTIME: "onnx" })
    ).toBe(false);
    expect(
      kokoroGpuRequiredForDrewProsody("drew", {
        ...BASE,
        KOKORO_RUNTIME: "onnx",
        DREW_ONNX_PROSODY_G: "0",
      })
    ).toBe(true);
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
