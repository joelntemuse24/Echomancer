import { afterEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";
import { resetRateLimitTableCache } from "@/lib/rate-limit";
import { resetKokoroPrewarmForTests } from "@/lib/tts/kokoro-prewarm";
import { USER_A, buildRequest, resetDatabase } from "@/test/harness";

describe("POST /api/capacity/kokoro-warm", () => {
  afterEach(() => {
    resetKokoroPrewarmForTests();
    resetRateLimitTableCache();
    vi.unstubAllGlobals();
    delete process.env.WORKER_URL;
    delete process.env.WORKER_SECRET;
    delete process.env.DREW_ENABLED;
    delete process.env.DREW_URL;
    delete process.env.DREW_TOKEN;
  });

  it("rejects a request with no session", async () => {
    const response = await POST(
      await buildRequest("http://localhost/api/capacity/kokoro-warm", {
        method: "POST",
        body: { voiceId: "drew" },
      })
    );
    expect(response.status).toBe(401);
  });

  it("does not warm OmniVoice for a stock voice, and fails open when the worker is unset", async () => {
    await resetDatabase();
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 202 }));
    vi.stubGlobal("fetch", fetchImpl);
    const response = await POST(
      await buildRequest("http://localhost/api/capacity/kokoro-warm", {
        method: "POST",
        userId: USER_A,
        body: { voiceId: "drew", hold: "visit", tabId: "tab-a" },
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, posted: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("leaves a clone id off the Kokoro warm", async () => {
    await resetDatabase();
    process.env.WORKER_URL = "https://worker.example";
    process.env.WORKER_SECRET = "sec";
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 202 }));
    vi.stubGlobal("fetch", fetchImpl);
    const response = await POST(
      await buildRequest("http://localhost/api/capacity/kokoro-warm", {
        method: "POST",
        userId: USER_A,
        body: { voiceId: "clone:abc", hold: "visit" },
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, posted: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("hands a stock warm to the worker", async () => {
    await resetDatabase();
    process.env.WORKER_URL = "https://worker.example";
    process.env.WORKER_SECRET = "sec";
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      urls.push(String(url));
      return new Response("{}", { status: 202 });
    });
    vi.stubGlobal("fetch", fetchImpl);
    const response = await POST(
      await buildRequest("http://localhost/api/capacity/kokoro-warm", {
        method: "POST",
        userId: USER_A,
        body: { voiceId: "drew", hold: "visit", tabId: "tab-a" },
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, posted: true });
    expect(urls).toEqual(["https://worker.example/kokoro-warm"]);
    expect(urls.some((url) => url.includes("omnivoice"))).toBe(false);
  });

  it("forwards release to /kokoro-warm-stop with the tab id", async () => {
    await resetDatabase();
    process.env.WORKER_URL = "https://worker.example";
    process.env.WORKER_SECRET = "sec";
    const calls: { url: string; body: unknown }[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response("{}", { status: 202 });
    });
    vi.stubGlobal("fetch", fetchImpl);
    const response = await POST(
      await buildRequest("http://localhost/api/capacity/kokoro-warm", {
        method: "POST",
        userId: USER_A,
        body: { release: true, tabId: "tab-a" },
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, posted: false, released: true });
    expect(calls).toEqual([
      {
        url: "https://worker.example/kokoro-warm-stop",
        body: { userId: USER_A, tabId: "tab-a" },
      },
    ]);
  });
});
