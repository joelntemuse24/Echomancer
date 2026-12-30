import { afterEach, describe, expect, it, vi } from "vitest";
import {
  requestOmniVoicePageWarm,
  requestOmniVoicePrewarm,
  resetOmniVoicePrewarmClientForTests,
} from "@/lib/capacity/client";
import { omnivoiceWarmShouldStop } from "@/lib/tts/omnivoice-warm-tab";
import { execute, queryOne } from "@/lib/turso";
import { resetDatabase } from "@/test/harness";
import {
  OMNIVOICE_COLD_START_S,
  OMNIVOICE_PREWARM_HOLD_MS,
  OMNIVOICE_SCALEDOWN_S,
  OMNIVOICE_PREWARM_VISIT_HOLD_MS,
  abandonedOmniVoicePrewarmUsd,
  beginOmniVoicePrewarm,
  claimOmniVoicePrewarm,
  dispatchOmniVoicePrewarm,
  finishOmniVoicePrewarm,
  awaitOmniVoiceWarm,
  holdOmniVoiceWarmDuringPrep,
  joinOmniVoicePrewarm,
  OMNIVOICE_PREP_WARM_INTERVAL_MS,
  OMNIVOICE_PREP_WARM_MAX_MS,
  omnivoicePrewarmDelays,
  omnivoicePrewarmLive,
  omnivoicePrewarmTracked,
  postOmniVoiceWarm,
  resetOmniVoicePrewarmForTests,
  showOmniVoiceTab,
  stopOmniVoicePrewarm,
  warmQueueEstMs,
} from "@/lib/tts/omnivoice-prewarm";

const ENV = {
  OMNIVOICE_TTS_URL: "https://omnivoice.example.modal.run",
  OMNIVOICE_TOKEN: "ov-token",
} as NodeJS.ProcessEnv;

afterEach(() => {
  resetOmniVoicePrewarmForTests();
  resetOmniVoicePrewarmClientForTests();
  vi.unstubAllGlobals();
});

describe("omnivoice prewarm", () => {
  it("keeps the container inside the 10s idle window and lets it die with the hold", () => {
    const delays = omnivoicePrewarmDelays();
    expect(delays.length).toBeGreaterThan(1);
    expect(delays[delays.length - 1]).toBe(OMNIVOICE_PREWARM_HOLD_MS - 10_000);
    expect(delays[0]).toBeLessThan(10_000);
    for (let i = 1; i < delays.length; i++) {
      expect(delays[i]! - delays[i - 1]!).toBeLessThan(10_000);
    }
    // ~75s restore + 2.5 min hold at $0.80/h.
    expect(abandonedOmniVoicePrewarmUsd()).toBe(0.05);
    const visit = omnivoicePrewarmDelays(OMNIVOICE_PREWARM_VISIT_HOLD_MS);
    expect(visit[visit.length - 1]).toBe(OMNIVOICE_PREWARM_VISIT_HOLD_MS - 10_000);
    expect(visit[visit.length - 1]).toBeLessThan(delays[delays.length - 1]!);
    // Restore plus the 60s page-open hold. The last ping is 10s before that.
    expect(OMNIVOICE_COLD_START_S + OMNIVOICE_PREWARM_VISIT_HOLD_MS / 1000).toBe(135);
  });

  it("stops a page-open warm when the tab hides and does not ping past 60s", async () => {
    vi.useFakeTimers();
    try {
      const early = vi.fn(async () =>
        new Response(JSON.stringify({ ok: true, warm: true }), { status: 200 })
      );
      stopOmniVoicePrewarm("user_early");
      await expect(
        beginOmniVoicePrewarm(
          "user_early",
          ENV,
          early as typeof fetch,
          OMNIVOICE_PREWARM_VISIT_HOLD_MS
        )
      ).resolves.toBe("busy");
      expect(early).not.toHaveBeenCalled();
      await beginOmniVoicePrewarm(
        "user_early",
        ENV,
        early as typeof fetch,
        OMNIVOICE_PREWARM_HOLD_MS
      );
      expect(early).toHaveBeenCalledTimes(1);
      resetOmniVoicePrewarmForTests();

      const fetchImpl = vi.fn(async () =>
        new Response(JSON.stringify({ ok: true, warm: true }), { status: 200 })
      );
      const posted = beginOmniVoicePrewarm(
        "user_visit",
        ENV,
        fetchImpl as typeof fetch,
        OMNIVOICE_PREWARM_VISIT_HOLD_MS
      );
      await posted;
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      stopOmniVoicePrewarm("user_visit");
      await vi.advanceTimersByTimeAsync(OMNIVOICE_PREWARM_HOLD_MS);
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      resetOmniVoicePrewarmForTests();
      const held = vi.fn(async () =>
        new Response(JSON.stringify({ ok: true, warm: true }), { status: 200 })
      );
      const open = beginOmniVoicePrewarm(
        "user_open",
        ENV,
        held as typeof fetch,
        OMNIVOICE_PREWARM_VISIT_HOLD_MS
      );
      await open;
      await vi.advanceTimersByTimeAsync(OMNIVOICE_PREWARM_VISIT_HOLD_MS);
      const atCap = held.mock.calls.length;
      expect(atCap).toBeGreaterThan(1);
      await vi.advanceTimersByTimeAsync(OMNIVOICE_PREWARM_HOLD_MS);
      expect(held.mock.calls.length).toBe(atCap);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lengthens a page-open warm when the person selects the clone", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(async () =>
        new Response(JSON.stringify({ ok: true, warm: true }), { status: 200 })
      );
      await beginOmniVoicePrewarm(
        "user_up",
        ENV,
        fetchImpl as typeof fetch,
        OMNIVOICE_PREWARM_VISIT_HOLD_MS
      );
      const upgraded = beginOmniVoicePrewarm(
        "user_up",
        ENV,
        fetchImpl as typeof fetch,
        OMNIVOICE_PREWARM_HOLD_MS
      );
      await expect(upgraded).resolves.toBe("busy");
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(OMNIVOICE_PREWARM_VISIT_HOLD_MS + 5_000);
      const duringFullHold = fetchImpl.mock.calls.length;
      expect(duringFullHold).toBeGreaterThan(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fetchImpl.mock.calls.length).toBeGreaterThan(duringFullHold);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not warm a signed-out page open, and hides the tab", async () => {
    expect(omnivoiceWarmShouldStop({ type: "pagehide" })).toBe(true);
    expect(
      omnivoiceWarmShouldStop({ type: "visibilitychange", visibilityState: "hidden" })
    ).toBe(true);
    expect(
      omnivoiceWarmShouldStop({ type: "visibilitychange", visibilityState: "visible" })
    ).toBe(false);
    const browserFetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", browserFetch);
    requestOmniVoicePageWarm("clone:abc", false);
    await Promise.resolve();
    expect(browserFetch).not.toHaveBeenCalled();
    requestOmniVoicePageWarm("clone:abc", true);
    await Promise.resolve();
    expect(browserFetch).toHaveBeenCalledTimes(1);
    const visit = JSON.parse(String(browserFetch.mock.calls[0]?.[1]?.body));
    expect(visit).toMatchObject({ voiceId: "clone:abc", hold: "visit" });
    expect(typeof visit.tabId).toBe("string");
    expect(visit.tabId.length).toBeGreaterThan(0);
  });

  it("posts {warm:true} to OmniVoice and treats a pre-redeploy 422 as up", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ error: "reference_audio_base64 is required" }), {
        status: 422,
      });
    });
    const result = await postOmniVoiceWarm(ENV, fetchImpl as typeof fetch, 5_000);
    expect(result.result).toBe("ready");
    expect(result.callId).toBeUndefined();
    expect(calls).toEqual([
      { url: "https://omnivoice.example.modal.run", body: { warm: true } },
    ]);
    expect(JSON.stringify(calls)).not.toContain("s2.example");
  });

  it("estimates Modal queue time from total, restore, and exec", () => {
    expect(warmQueueEstMs(10_000, 3_000)).toBe(7_000);
    expect(warmQueueEstMs(10_000, 3_000, 2_000)).toBe(5_000);
    expect(warmQueueEstMs(100, 3_000)).toBe(0);
    expect(warmQueueEstMs(10_000, 0)).toBeUndefined();
    expect(warmQueueEstMs(10_000)).toBeUndefined();
  });

  it("reads restore and gpu headers off the warm response", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, warm: true }), {
        status: 200,
        headers: {
          "x-modal-restore-ms": "2500",
          "x-modal-gpu": "NVIDIA A10",
        },
      })
    );
    const result = await postOmniVoiceWarm(ENV, fetchImpl as typeof fetch, 5_000);
    expect(result.result).toBe("ready");
    expect(result.restoreMs).toBe(2500);
    expect(result.gpu).toBe("NVIDIA A10");
    expect(result.totalMs).toBeGreaterThanOrEqual(0);
    expect(result.queueEstMs).toBe(Math.max(0, result.totalMs! - 2500));
  });

  it("logs total, restore, queue estimate, and gpu on the warm post", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const fetchImpl = vi.fn(async () =>
        new Response(JSON.stringify({ ok: true, warm: true }), {
          status: 200,
          headers: {
            "x-modal-restore-ms": "2500",
            "x-modal-gpu": "NVIDIA A10",
          },
        })
      );
      await beginOmniVoicePrewarm("user_queue_log", ENV, fetchImpl as typeof fetch);
      await Promise.resolve();
      await Promise.resolve();
      const lines = info.mock.calls
        .map((call) => String(call[0]))
        .filter((text) => text.startsWith("[omnivoice-warm]"))
        .map((text) => JSON.parse(text.slice("[omnivoice-warm] ".length)));
      const post = lines.find((row) => row.phase === "post");
      expect(post).toMatchObject({ result: "ready", restore_ms: 2500, gpu: "NVIDIA A10" });
      expect(post.total_ms).toBeGreaterThanOrEqual(0);
      expect(post.queue_est_ms).toBe(Math.max(0, post.total_ms - 2500));
    } finally {
      info.mockRestore();
    }
  });

  it("stores the Modal call id on the warm row", async () => {
    await resetDatabase();
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, warm: true }), {
        status: 200,
        headers: { "x-modal-function-call-id": "fc-warm" },
      })
    );
    const posted = beginOmniVoicePrewarm("user_call", ENV, fetchImpl as typeof fetch);
    await posted;
    let row: { call_id: string | null; path: string } | undefined;
    for (let i = 0; row?.call_id !== "fc-warm" && i < 20; i++) {
      row = await queryOne<{ call_id: string | null; path: string }>(
        `SELECT call_id, path FROM remote_calls WHERE provider = 'omnivoice' AND path = 'warm'`
      );
      if (row?.call_id !== "fc-warm") await new Promise((resolve) => setTimeout(resolve, 15));
    }
    finishOmniVoicePrewarm("user_call");
    expect(row).toMatchObject({ call_id: "fc-warm", path: "warm" });
  });

  it("does not retry when the OmniVoice endpoint is unset", async () => {
    const fetchImpl = vi.fn();
    const result = await postOmniVoiceWarm(
      {} as NodeJS.ProcessEnv,
      fetchImpl as typeof fetch,
      5_000
    );
    expect(result.result).toBe("unconfigured");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not post a job-start warm when no browser prewarm is active", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("job start must not warm");
    });
    vi.stubGlobal("fetch", fetchImpl);
    await awaitOmniVoiceWarm("user_cold");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("joins an in-flight browser prewarm instead of posting another", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchImpl = vi.fn(async () => {
      await gate;
      return new Response(JSON.stringify({ ok: true, warm: true }), { status: 200 });
    });
    const started = beginOmniVoicePrewarm("user_join", ENV, fetchImpl as typeof fetch);
    const joined = awaitOmniVoiceWarm("user_join");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([started, joined]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("waits for the open warm POST and does not send another", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchImpl = vi.fn(async () => {
      await gate;
      return new Response(JSON.stringify({ ok: true, warm: true }), { status: 200 });
    });
    const first = beginOmniVoicePrewarm("user_a", ENV, fetchImpl as typeof fetch);
    const second = beginOmniVoicePrewarm("user_a", ENV, fetchImpl as typeof fetch);
    await expect(second).resolves.toBe("busy");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const joined = joinOmniVoicePrewarm("user_a");
    release();
    await joined;
    await first;
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not post a second GPU while a book has joined the warm", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchImpl = vi.fn(async () => {
      await gate;
      return new Response(JSON.stringify({ ok: true, warm: true }), { status: 200 });
    });
    const first = beginOmniVoicePrewarm("user_a", ENV, fetchImpl as typeof fetch);
    release();
    await first;
    const joined = joinOmniVoicePrewarm("user_a");
    await joined;
    const during = beginOmniVoicePrewarm("user_b", ENV, fetchImpl as typeof fetch);
    await during;
    const blocked = beginOmniVoicePrewarm("user_a", ENV, fetchImpl as typeof fetch);
    await expect(blocked).resolves.toBe("busy");
    expect(omnivoicePrewarmTracked("user_a")).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    finishOmniVoicePrewarm("user_a");
    expect(omnivoicePrewarmTracked("user_a")).toBe(true);
    const again = beginOmniVoicePrewarm("user_a", ENV, fetchImpl as typeof fetch);
    await again;
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("hands the hold to the worker and does not call OmniVoice from this process", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 202 }));
    const result = await dispatchOmniVoicePrewarm(
      "user_a",
      {
        ...ENV,
        WORKER_URL: "https://worker.example/jobs",
        WORKER_SECRET: "sec",
      },
      fetchImpl as typeof fetch
    );
    expect(result).toBe("started");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://worker.example/omnivoice-warm");
    expect(JSON.parse(String(init.body))).toEqual({
      userId: "user_a",
      holdMs: 150_000,
    });
    expect(String((init.headers as Record<string, string>).authorization)).toBe("Bearer sec");
    expect(url).not.toContain("omnivoice.example");
  });

  it("reports a dispatch timeout so the caller can drop the claim", async () => {
    const fetchImpl = vi.fn(async () => {
      const err = new Error("timed out");
      err.name = "TimeoutError";
      throw err;
    });
    const result = await dispatchOmniVoicePrewarm(
      "user_a",
      {
        ...ENV,
        WORKER_URL: "https://worker.example/jobs",
        WORKER_SECRET: "sec",
      },
      fetchImpl as typeof fetch
    );
    expect(result).toBe("timeout");
  });

  it("does not post Modal when the worker cannot be addressed", async () => {
    const fetchImpl = vi.fn();
    const result = await dispatchOmniVoicePrewarm("user_a", ENV, fetchImpl as typeof fetch);
    expect(result).toBe("unreachable");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("claims one warm per person and leaves a stock id off the wire", async () => {
    await resetDatabase();
    const now = 1_000;
    const first = await claimOmniVoicePrewarm("user_a", now);
    const again = await claimOmniVoicePrewarm("user_a", now + 1_000);
    const other = await claimOmniVoicePrewarm("user_b", now);
    expect(first.claimed).toBe(true);
    expect(again.claimed).toBe(false);
    expect(other.claimed).toBe(true);
    const row = await queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM capacity_warms WHERE pool LIKE 'omnivoice:%'`
    );
    expect(Number(row?.n)).toBe(2);
    await execute(`DELETE FROM capacity_warms`);

    const browserFetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", browserFetch);
    requestOmniVoicePrewarm("drew");
    requestOmniVoicePrewarm("clone:abc");
    requestOmniVoicePrewarm("clone:def");
    await Promise.resolve();
    expect(browserFetch).toHaveBeenCalledTimes(1);
    await browserFetch.mock.results[0]!.value;
    await Promise.resolve();
    requestOmniVoicePrewarm("clone:abc");
    expect(browserFetch).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(String(browserFetch.mock.calls[0]?.[1]?.body));
    expect(sent).toMatchObject({ voiceId: "clone:abc", hold: "action" });
    expect(typeof sent.tabId).toBe("string");
    expect(String(browserFetch.mock.calls[0]?.[0])).toBe("/api/capacity/omnivoice-warm");
  });

  it("keeps the hold when a background tab releases and another tab is still visible", async () => {
    vi.useFakeTimers();
    const calls: unknown[] = [];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      calls.push(JSON.parse(String(init?.body)));
      return new Response("{}", { status: 200 });
    });
    const first = beginOmniVoicePrewarm(
      "user_tabs",
      ENV,
      fetchImpl as typeof fetch,
      OMNIVOICE_PREWARM_VISIT_HOLD_MS,
      "tab-a"
    );
    const second = beginOmniVoicePrewarm(
      "user_tabs",
      ENV,
      fetchImpl as typeof fetch,
      OMNIVOICE_PREWARM_VISIT_HOLD_MS,
      "tab-b"
    );
    await Promise.all([first, second]);
    const afterReady = calls.length;
    expect(afterReady).toBe(1);
    stopOmniVoicePrewarm("user_tabs", "tab-b");
    await vi.advanceTimersByTimeAsync(OMNIVOICE_SCALEDOWN_S * 1000);
    expect(calls.length).toBeGreaterThan(afterReady);
    const whileVisible = calls.length;
    stopOmniVoicePrewarm("user_tabs", "tab-a");
    await vi.advanceTimersByTimeAsync(OMNIVOICE_SCALEDOWN_S * 1000);
    expect(calls.length).toBe(whileVisible);
    vi.useRealTimers();
  });

  it("holds after a stop during the restore when an action warm clears it", async () => {
    let release: (response: Response) => void = () => {};
    const gate = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const fetchImpl = vi.fn(() => gate);
    const started = beginOmniVoicePrewarm(
      "user_restore",
      ENV,
      fetchImpl as typeof fetch,
      OMNIVOICE_PREWARM_VISIT_HOLD_MS,
      "tab-a"
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    stopOmniVoicePrewarm("user_restore", "tab-a");
    const again = beginOmniVoicePrewarm(
      "user_restore",
      ENV,
      fetchImpl as typeof fetch,
      OMNIVOICE_PREWARM_HOLD_MS,
      "tab-a"
    );
    expect(await again).toBe("busy");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    vi.useFakeTimers();
    release(new Response("{}", { status: 200 }));
    await started;
    await vi.advanceTimersByTimeAsync(OMNIVOICE_SCALEDOWN_S * 1000);
    expect(fetchImpl.mock.calls.length).toBeGreaterThan(1);
    vi.useRealTimers();
  });

  it("times the hold from the container answer and sends one catch-up ping after a stall", async () => {
    vi.useFakeTimers();
    try {
      const t0 = Math.floor(Date.now() / 1000) * 1000;
      vi.setSystemTime(t0);
      let release: (response: Response) => void = () => {};
      const gate = new Promise<Response>((resolve) => {
        release = resolve;
      });
      let first = true;
      const fetchImpl = vi.fn(() => {
        if (first) {
          first = false;
          return gate;
        }
        return Promise.resolve(new Response("{}", { status: 200 }));
      });
      const started = beginOmniVoicePrewarm(
        "user_date",
        ENV,
        fetchImpl as typeof fetch,
        OMNIVOICE_PREWARM_VISIT_HOLD_MS
      );
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      // The container answered at t0+5s; this loop was blocked until t0+40s.
      vi.setSystemTime(t0 + 40_000);
      release(
        new Response("{}", {
          status: 200,
          headers: { date: new Date(t0 + 5_000).toUTCString() },
        })
      );
      await started;
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      // Points at ready+5s..ready+35s were due while blocked: one catch-up ping.
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      // The next point is ready+40s (t0+45s); nothing fires before it.
      await vi.advanceTimersByTimeAsync(4_000);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends an overdue ping instead of skipping it after the loop stalls", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
      await beginOmniVoicePrewarm(
        "user_stall",
        ENV,
        fetchImpl as typeof fetch,
        OMNIVOICE_PREWARM_VISIT_HOLD_MS
      );
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const t0 = Date.now();
      vi.setSystemTime(t0 + 22_000);
      await vi.advanceTimersByTimeAsync(5_000);
      // One catch-up ping for the points at +5s..+25s, not a burst of five.
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(2_999);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops pings while hidden and sends one, not a burst, when visible again", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
      await beginOmniVoicePrewarm(
        "user_hidden",
        ENV,
        fetchImpl as typeof fetch,
        OMNIVOICE_PREWARM_VISIT_HOLD_MS,
        "tab-a"
      );
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      stopOmniVoicePrewarm("user_hidden", "tab-a");
      const t0 = Date.now();
      vi.setSystemTime(t0 + 22_000);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      showOmniVoiceTab("user_hidden", "tab-a");
      await Promise.resolve();
      await Promise.resolve();
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(2_999);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds the warm through prep, independent of a hidden tab, until release", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(async () =>
        new Response(JSON.stringify({ ok: true, warm: true }), { status: 200 })
      );
      const release = holdOmniVoiceWarmDuringPrep(
        "user_prep",
        ENV,
        fetchImpl as typeof fetch
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(fetchImpl.mock.calls.length).toBeGreaterThanOrEqual(1);

      // A hidden tab stops page pings. Prep pings use the action hold,
      // so the warm keeps being posted through prep regardless.
      stopOmniVoicePrewarm("user_prep", "tab-a");
      const whileHidden = fetchImpl.mock.calls.length;
      await vi.advanceTimersByTimeAsync(OMNIVOICE_PREP_WARM_INTERVAL_MS * 2);
      expect(fetchImpl.mock.calls.length).toBeGreaterThan(whileHidden);

      release();
      const atRelease = fetchImpl.mock.calls.length;
      await vi.advanceTimersByTimeAsync(OMNIVOICE_PREP_WARM_INTERVAL_MS * 3);
      expect(fetchImpl.mock.calls.length).toBe(atRelease);
      // Idempotent, like the Kokoro prep hold.
      release();
      await vi.advanceTimersByTimeAsync(OMNIVOICE_PREP_WARM_INTERVAL_MS);
      expect(fetchImpl.mock.calls.length).toBe(atRelease);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops prep pings at the five-minute safety ceiling without a release", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(async () =>
        new Response(JSON.stringify({ ok: true, warm: true }), { status: 200 })
      );
      holdOmniVoiceWarmDuringPrep(
        "user_prep_ceiling",
        ENV,
        fetchImpl as typeof fetch
      );
      await vi.advanceTimersByTimeAsync(OMNIVOICE_PREP_WARM_MAX_MS + 60_000);
      const atCeiling = fetchImpl.mock.calls.length;
      expect(atCeiling).toBeGreaterThan(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fetchImpl.mock.calls.length).toBe(atCeiling);
    } finally {
      vi.useRealTimers();
    }
  });

  it("releasing a prep hold does not stop a visible browser tab's warm", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(async () =>
        new Response(JSON.stringify({ ok: true, warm: true }), { status: 200 })
      );
      const release = holdOmniVoiceWarmDuringPrep(
        "user_prep_release",
        ENV,
        fetchImpl as typeof fetch
      );
      // Let the cold POST settle so the slot's hold loop is scheduled.
      for (let i = 0; i < 10; i++) await Promise.resolve();
      showOmniVoiceTab("user_prep_release", "tab-a");
      // Scoped release drops only the prep tab; the browser tab keeps
      // the warm pinging. A global stop would clear the hold here.
      release();
      const atRelease = fetchImpl.mock.calls.length;
      await vi.advanceTimersByTimeAsync(OMNIVOICE_PREP_WARM_INTERVAL_MS);
      expect(fetchImpl.mock.calls.length).toBeGreaterThan(atRelease);
      stopOmniVoicePrewarm("user_prep_release", "tab-a");
      expect(omnivoicePrewarmLive("user_prep_release")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps one slot past the 150s action hold through prep, with no second cold POST or orphan loop, and stops on release", async () => {
    vi.useFakeTimers();
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const fetchImpl = vi.fn(async () =>
        new Response(JSON.stringify({ ok: true, warm: true }), { status: 200 })
      );
      // A "post" log is a cold POST from beginOmniVoicePrewarm; hold-loop
      // follow-ups log as "ping". A prep refresh on a live slot is "busy"
      // and logs neither, so posts stay at 1 only while one slot lives.
      const rows = () =>
        info.mock.calls
          .map((call) => String(call[0]))
          .filter((text) => text.startsWith("[omnivoice-warm]"))
          .map((text) => JSON.parse(text.slice("[omnivoice-warm] ".length)) as { phase?: string });
      const posts = () => rows().filter((row) => row.phase === "post").length;
      const pings = () => rows().filter((row) => row.phase === "ping").length;

      const release = holdOmniVoiceWarmDuringPrep(
        "user_prep_past_action",
        ENV,
        fetchImpl as typeof fetch
      );
      // Past the 150s action hold. The old pinned expiry would have dropped
      // the slot here and the next prep ping would cold-post a second slot.
      await vi.advanceTimersByTimeAsync(200_000);
      expect(posts()).toBe(1);
      expect(omnivoicePrewarmLive("user_prep_past_action")).toBe(true);
      expect(fetchImpl.mock.calls.length).toBeGreaterThan(30);

      // One hold loop pings about every 5s: ~4 in 20s. An orphaned second
      // loop left by a replaced slot would roughly double that.
      const pingsAt200s = pings();
      await vi.advanceTimersByTimeAsync(20_000);
      const pingIncrease = pings() - pingsAt200s;
      expect(pingIncrease).toBeGreaterThanOrEqual(3);
      expect(pingIncrease).toBeLessThanOrEqual(5);
      expect(posts()).toBe(1);

      release();
      const atRelease = fetchImpl.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fetchImpl.mock.calls.length).toBe(atRelease);
      expect(posts()).toBe(1);
      expect(omnivoicePrewarmLive("user_prep_past_action")).toBe(false);
      // Idempotent, like the Kokoro prep hold.
      expect(() => release()).not.toThrow();
    } finally {
      info.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps one slot to the five-minute prep ceiling and stops there without a release or a second cold POST", async () => {
    vi.useFakeTimers();
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const fetchImpl = vi.fn(async () =>
        new Response(JSON.stringify({ ok: true, warm: true }), { status: 200 })
      );
      holdOmniVoiceWarmDuringPrep("user_prep_ceiling_one_slot", ENV, fetchImpl as typeof fetch);
      await vi.advanceTimersByTimeAsync(OMNIVOICE_PREP_WARM_MAX_MS + 60_000);
      const rows = info.mock.calls
        .map((call) => String(call[0]))
        .filter((text) => text.startsWith("[omnivoice-warm]"))
        .map((text) => JSON.parse(text.slice("[omnivoice-warm] ".length)) as { phase?: string });
      expect(rows.filter((row) => row.phase === "post")).toHaveLength(1);
      expect(rows.filter((row) => row.phase === "ping").length).toBeGreaterThan(40);
      expect(omnivoicePrewarmLive("user_prep_ceiling_one_slot")).toBe(false);
      const atCeiling = fetchImpl.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fetchImpl.mock.calls.length).toBe(atCeiling);
    } finally {
      info.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not start a timer when OmniVoice is unconfigured", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn();
      const timersBefore = vi.getTimerCount();
      const release = holdOmniVoiceWarmDuringPrep(
        "user_prep_unconfigured",
        {} as NodeJS.ProcessEnv,
        fetchImpl as typeof fetch
      );
      expect(vi.getTimerCount()).toBe(timersBefore);
      await vi.advanceTimersByTimeAsync(OMNIVOICE_PREP_WARM_INTERVAL_MS * 2);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(() => release()).not.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });
});
