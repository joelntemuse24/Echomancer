import { afterEach, describe, expect, it, vi } from "vitest";
import {
  requestOmniVoicePrewarm,
  resetOmniVoicePrewarmClientForTests,
} from "@/lib/capacity/client";
import { execute, queryOne } from "@/lib/turso";
import { resetDatabase } from "@/test/harness";
import {
  OMNIVOICE_PREWARM_HOLD_MS,
  abandonedOmniVoicePrewarmUsd,
  beginOmniVoicePrewarm,
  claimOmniVoicePrewarm,
  dispatchOmniVoicePrewarm,
  finishOmniVoicePrewarm,
  joinOmniVoicePrewarm,
  omnivoicePrewarmDelays,
  omnivoicePrewarmTracked,
  postOmniVoiceWarm,
  resetOmniVoicePrewarmForTests,
} from "@/lib/tts/omnivoice-prewarm";

const ENV = {
  OMNIVOICE_TTS_URL: "https://omnivoice.example.modal.run",
  OMNIVOICE_TOKEN: "ov-token",
  MODAL_S2_TTS_URL: "https://s2.example.modal.run",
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

  it("does not retry, and does not call S2 when the endpoint is unset", async () => {
    const fetchImpl = vi.fn();
    const result = await postOmniVoiceWarm(
      { MODAL_S2_TTS_URL: "https://s2.example.modal.run" } as NodeJS.ProcessEnv,
      fetchImpl as typeof fetch,
      5_000
    );
    expect(result.result).toBe("unconfigured");
    expect(fetchImpl).not.toHaveBeenCalled();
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
    expect(JSON.parse(String(init.body))).toEqual({ userId: "user_a" });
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
    expect(browserFetch).toHaveBeenCalledTimes(1);
    await browserFetch.mock.results[0]!.value;
    await Promise.resolve();
    requestOmniVoicePrewarm("clone:abc");
    expect(browserFetch).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(String(browserFetch.mock.calls[0]?.[1]?.body));
    expect(sent).toEqual({ voiceId: "clone:abc" });
    expect(String(browserFetch.mock.calls[0]?.[0])).toBe("/api/capacity/omnivoice-warm");
  });
});
