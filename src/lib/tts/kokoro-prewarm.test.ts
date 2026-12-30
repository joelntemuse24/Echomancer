import { afterEach, describe, expect, it, vi } from "vitest";
import {
  requestKokoroPageWarm,
  requestKokoroPrewarm,
  requestOmniVoicePrewarm,
  resetKokoroPrewarmClientForTests,
  resetOmniVoicePrewarmClientForTests,
} from "@/lib/capacity/client";
import { KOKORO_WARM_HOLD_MS } from "@/lib/capacity/warm";
import {
  beginKokoroPrewarm,
  dispatchKokoroPrewarm,
  kokoroPrewarmDelays,
  kokoroWarmVoiceId,
  resetKokoroPrewarmForTests,
  showKokoroTab,
  stopKokoroPrewarm,
  KOKORO_SCALEDOWN_DEFAULT_S,
} from "@/lib/tts/kokoro-prewarm";
import { omnivoiceWarmShouldStop } from "@/lib/tts/omnivoice-warm-tab";

const ENV = {
  DREW_ENABLED: "1",
  DREW_URL: "https://drew.example.modal.run",
  DREW_TOKEN: "drew-token",
} as NodeJS.ProcessEnv;

describe("Kokoro CPU page warm", () => {
  afterEach(() => {
    resetKokoroPrewarmForTests();
    resetKokoroPrewarmClientForTests();
    resetOmniVoicePrewarmClientForTests();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("treats a missing pick as Drew and leaves clones and Edge ids off this path", () => {
    expect(kokoroWarmVoiceId(null)).toBe("drew");
    expect(kokoroWarmVoiceId("drew")).toBe("drew");
    expect(kokoroWarmVoiceId("heart")).toBe("heart");
    expect(kokoroWarmVoiceId("clone:abc")).toBeNull();
    expect(kokoroWarmVoiceId("ava")).toBeNull();
  });

  it("posts {warm:true} to Kokoro and fails open when the URL is missing", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ ok: true, state: "warm" }), { status: 200 });
    });
    await expect(beginKokoroPrewarm("user_a", ENV, fetchImpl as typeof fetch)).resolves.toBe(
      "ready"
    );
    expect(calls).toEqual([
      { url: "https://drew.example.modal.run", body: { warm: true } },
    ]);
    expect(JSON.stringify(calls)).not.toContain("omnivoice");

    const silent = vi.fn();
    await expect(
      beginKokoroPrewarm("user_b", {} as NodeJS.ProcessEnv, silent as typeof fetch)
    ).resolves.toBe("unconfigured");
    expect(silent).not.toHaveBeenCalled();
  });

  it("does not warm Modal when Kokoro is already local", async () => {
    const fetchImpl = vi.fn();
    await expect(
      beginKokoroPrewarm(
        "user_a",
        { ...ENV, KOKORO_LOCAL: "1" },
        fetchImpl as typeof fetch
      )
    ).resolves.toBe("unconfigured");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps the hold when a background tab releases and another tab is still visible", async () => {
    vi.useFakeTimers();
    const calls: unknown[] = [];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      calls.push(JSON.parse(String(init?.body)));
      return new Response("{}", { status: 200 });
    });
    const first = beginKokoroPrewarm(
      "user_tabs",
      ENV,
      fetchImpl as typeof fetch,
      KOKORO_WARM_HOLD_MS,
      "tab-a"
    );
    const second = beginKokoroPrewarm(
      "user_tabs",
      ENV,
      fetchImpl as typeof fetch,
      KOKORO_WARM_HOLD_MS,
      "tab-b"
    );
    await Promise.all([first, second]);
    const afterReady = calls.length;
    expect(afterReady).toBe(1);
    stopKokoroPrewarm("user_tabs", "tab-b");
    await vi.advanceTimersByTimeAsync(KOKORO_SCALEDOWN_DEFAULT_S * 1000);
    expect(calls.length).toBeGreaterThan(afterReady);
    const whileVisible = calls.length;
    stopKokoroPrewarm("user_tabs", "tab-a");
    await vi.advanceTimersByTimeAsync(KOKORO_WARM_HOLD_MS);
    expect(calls.length).toBe(whileVisible);
  });

  it("does not post Modal from Vercel when the worker cannot be addressed", async () => {
    const fetchImpl = vi.fn();
    const result = await dispatchKokoroPrewarm(
      "user_a",
      ENV,
      fetchImpl as typeof fetch
    );
    expect(result).toBe("unreachable");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("warms Kokoro for a stock page open and does not warm OmniVoice", async () => {
    const browserFetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", browserFetch);
    requestKokoroPageWarm("drew");
    await Promise.resolve();
    expect(browserFetch).toHaveBeenCalledTimes(1);
    expect(String(browserFetch.mock.calls[0]?.[0])).toBe("/api/capacity/kokoro-warm");
    const sent = JSON.parse(String(browserFetch.mock.calls[0]?.[1]?.body));
    expect(sent).toMatchObject({ voiceId: "drew", hold: "visit" });
    requestOmniVoicePrewarm("drew");
    expect(browserFetch).toHaveBeenCalledTimes(1);
  });

  it("warms OmniVoice for a clone and does not warm Kokoro", async () => {
    const browserFetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", browserFetch);
    requestKokoroPrewarm("clone:abc");
    requestKokoroPageWarm("clone:abc");
    requestOmniVoicePrewarm("clone:abc");
    await Promise.resolve();
    expect(browserFetch).toHaveBeenCalledTimes(1);
    expect(String(browserFetch.mock.calls[0]?.[0])).toBe("/api/capacity/omnivoice-warm");
    const sent = JSON.parse(String(browserFetch.mock.calls[0]?.[1]?.body));
    expect(sent).toMatchObject({ voiceId: "clone:abc", hold: "action" });
  });

  it("releases Kokoro and does not re-warm it on tab return after switching to a clone", async () => {
    const listeners = new Map<string, Set<(event: Event) => void>>();
    const doc = {
      visibilityState: "visible",
      addEventListener: (type: string, fn: (event: Event) => void) => {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: (event: Event) => void) => {
        listeners.get(type)?.delete(fn);
      },
    };
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const browserFetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", browserFetch);

    requestKokoroPageWarm("drew");
    await Promise.resolve();
    requestOmniVoicePrewarm("clone:abc", "action");
    await Promise.resolve();
    expect(calls.some((c) => c.url === "/api/capacity/kokoro-warm" && c.body.release === true)).toBe(
      true
    );

    const countBeforeVisibility = calls.filter(
      (c) => c.url === "/api/capacity/kokoro-warm" && !c.body.release
    ).length;
    doc.visibilityState = "hidden";
    for (const fn of listeners.get("visibilitychange") ?? []) {
      fn({ type: "visibilitychange" } as Event);
    }
    doc.visibilityState = "visible";
    for (const fn of listeners.get("visibilitychange") ?? []) {
      fn({ type: "visibilitychange" } as Event);
    }
    await Promise.resolve();
    const countAfterVisibility = calls.filter(
      (c) => c.url === "/api/capacity/kokoro-warm" && !c.body.release
    ).length;
    expect(countAfterVisibility).toBe(countBeforeVisibility);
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
      const started = beginKokoroPrewarm(
        "user_date",
        ENV,
        fetchImpl as typeof fetch,
        KOKORO_WARM_HOLD_MS
      );
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      // The container answered at t0+2s; this loop was blocked until t0+12s.
      vi.setSystemTime(t0 + 12_000);
      release(
        new Response("{}", {
          status: 200,
          headers: { date: new Date(t0 + 2_000).toUTCString() },
        })
      );
      await started;
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      // Points at ready+2.5s..ready+10s were due while blocked: one catch-up ping.
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      // The next point is ready+12.5s (t0+14.5s); nothing fires before it.
      await vi.advanceTimersByTimeAsync(2_499);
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
      await beginKokoroPrewarm(
        "user_hidden",
        ENV,
        fetchImpl as typeof fetch,
        KOKORO_WARM_HOLD_MS,
        "tab-a"
      );
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      stopKokoroPrewarm("user_hidden", "tab-a");
      const t0 = Date.now();
      vi.setSystemTime(t0 + 9_000);
      await vi.advanceTimersByTimeAsync(2_500);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      showKokoroTab("user_hidden", "tab-a");
      await Promise.resolve();
      await Promise.resolve();
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      // The next point is ready+10s (t0+10s); nothing fires before it.
      await vi.advanceTimersByTimeAsync(999);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the same hide and close rule as the OmniVoice tab stop", () => {
    expect(omnivoiceWarmShouldStop({ type: "pagehide" })).toBe(true);
    expect(
      omnivoiceWarmShouldStop({ type: "visibilitychange", visibilityState: "hidden" })
    ).toBe(true);
    const delays = kokoroPrewarmDelays();
    expect(delays.length).toBeGreaterThan(0);
    for (let i = 1; i < delays.length; i += 1) {
      expect(delays[i]! - delays[i - 1]!).toBeLessThan(KOKORO_SCALEDOWN_DEFAULT_S * 1000);
    }
  });
});
