import { afterEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";
import { SESSION_HEADER, signSessionToken } from "@/lib/auth/session";
import { resetRateLimitTableCache } from "@/lib/rate-limit";
import {
  OMNIVOICE_PREWARM_DISPATCH_MS,
  resetOmniVoicePrewarmForTests,
} from "@/lib/tts/omnivoice-prewarm";
import { execute } from "@/lib/turso";
import { USER_A, USER_B, buildRequest, resetDatabase } from "@/test/harness";

const CLONE = "96a74157-aaaa-4bbb-8ccc-ddddeeeeffff";

describe("POST /api/capacity/omnivoice-warm", () => {
  afterEach(() => {
    resetOmniVoicePrewarmForTests();
    resetRateLimitTableCache();
    vi.unstubAllGlobals();
    delete process.env.OMNIVOICE_TTS_URL;
    delete process.env.OMNIVOICE_TOKEN;
    delete process.env.MODAL_S2_TTS_URL;
    delete process.env.WORKER_URL;
    delete process.env.WORKER_SECRET;
  });

  it("rejects a proxy header that is not the session cookie", async () => {
    await resetDatabase();
    process.env.OMNIVOICE_TTS_URL = "https://omnivoice.example.modal.run";
    process.env.OMNIVOICE_TOKEN = "ov-token";
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchImpl);
    const token = await signSessionToken(USER_A);
    const response = await POST(
      await buildRequest("http://localhost/api/capacity/omnivoice-warm", {
        method: "POST",
        headers: { [SESSION_HEADER]: token },
        body: { voiceId: `clone:${CLONE}` },
      })
    );
    expect(response.status).toBe(401);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects a request with no session", async () => {
    const response = await POST(
      await buildRequest("http://localhost/api/capacity/omnivoice-warm", {
        method: "POST",
        body: { voiceId: `clone:${CLONE}` },
      })
    );
    expect(response.status).toBe(401);
  });

  it("does not start a GPU for Drew or for someone else's clone", async () => {
    await resetDatabase();
    process.env.OMNIVOICE_TTS_URL = "https://omnivoice.example.modal.run";
    process.env.OMNIVOICE_TOKEN = "ov-token";
    process.env.MODAL_S2_TTS_URL = "https://s2.example.modal.run";
    await execute(
      `INSERT INTO cloned_voices
         (id, user_id, fish_voice_id, title, sample_storage_path, state, model)
       VALUES (?, ?, 'fish-ref', 'Ada', 'clones/ada/sample.wav', 'trained', 's2.1-pro-base')`,
      [CLONE, USER_B]
    );
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchImpl);

    const drew = await POST(
      await buildRequest("http://localhost/api/capacity/omnivoice-warm", {
        method: "POST",
        userId: USER_A,
        body: { voiceId: "drew" },
      })
    );
    expect(drew.status).toBe(200);
    expect(await drew.json()).toEqual({ ok: true, posted: false });

    const foreign = await POST(
      await buildRequest("http://localhost/api/capacity/omnivoice-warm", {
        method: "POST",
        userId: USER_A,
        body: { voiceId: `clone:${CLONE}` },
      })
    );
    expect(foreign.status).toBe(200);
    expect(await foreign.json()).toEqual({ ok: true, posted: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("hands an explicit owned clone selection to the book worker without starting a warm", async () => {
    await resetDatabase();
    process.env.WORKER_URL = "https://worker.example";
    process.env.WORKER_SECRET = "worker-secret";
    await execute(
      `INSERT INTO cloned_voices
         (id, user_id, fish_voice_id, title, sample_storage_path, state, model)
       VALUES (?, ?, 'fish-ref', 'Ada', 'clones/ada/sample.wav', 'trained', 's2.1-pro-base')`,
      [CLONE, USER_A]
    );
    const post = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 202 }));
    vi.stubGlobal("fetch", post);
    const request = (userId: string) => buildRequest("http://localhost/api/capacity/omnivoice-warm", {
      method: "POST",
      userId,
      body: { voiceId: `clone:${CLONE}`, prepareReference: true },
    });

    const foreign = await POST(await request(USER_B));
    expect(await foreign.json()).toEqual({ ok: true, posted: false });
    expect(post).not.toHaveBeenCalled();

    const owned = await POST(await request(USER_A));
    expect(await owned.json()).toEqual({ ok: true, posted: false, accepted: true });
    expect(post).toHaveBeenCalledExactlyOnceWith("https://worker.example/clone-reference-prep", expect.objectContaining({
      method: "POST",
      headers: expect.objectContaining({ Authorization: "Bearer worker-secret" }),
      body: JSON.stringify({ userId: USER_A, catalogVoiceId: `clone:${CLONE}` }),
    }));

    post.mockRejectedValueOnce(new Error("worker offline"));
    const offline = await POST(await request(USER_A));
    expect(await offline.json()).toEqual({ ok: true, posted: false, accepted: false });
  });

  it("stays unconfigured when the worker cannot be addressed, even with a Modal token", async () => {
    await resetDatabase();
    process.env.OMNIVOICE_TTS_URL = "https://omnivoice.example.modal.run";
    process.env.OMNIVOICE_TOKEN = "ov-token";
    await execute(
      `INSERT INTO cloned_voices
         (id, user_id, fish_voice_id, title, sample_storage_path, state, model)
       VALUES (?, ?, 'fish-ref', 'Ada', 'clones/ada/sample.wav', 'trained', 's2.1-pro-base')`,
      [CLONE, USER_A]
    );
    const savedSecret = process.env.INTERNAL_JOB_SECRET;
    delete process.env.INTERNAL_JOB_SECRET;
    delete process.env.WORKER_SECRET;
    delete process.env.TAKEHOME_WORKER_SECRET;
    const fetchImpl = vi.fn();
    vi.stubGlobal("fetch", fetchImpl);
    const lines: string[] = [];
    const spy = vi.spyOn(console, "info").mockImplementation((message?: unknown) => {
      lines.push(String(message));
    });
    const response = await POST(
      await buildRequest("http://localhost/api/capacity/omnivoice-warm", {
        method: "POST",
        userId: USER_A,
        body: { voiceId: `clone:${CLONE}` },
      })
    );
    spy.mockRestore();
    if (savedSecret === undefined) delete process.env.INTERNAL_JOB_SECRET;
    else process.env.INTERNAL_JOB_SECRET = savedSecret;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, posted: false, reason: "unconfigured" });
    expect(fetchImpl).not.toHaveBeenCalled();
    const logged = lines.find((line) => line.includes("unconfigured")) ?? "";
    expect(logged).toContain('"hasWorkerUrl":false');
    expect(logged).toContain('"hasWorkerSecret":false');
    expect(logged).not.toContain("ov-token");
    expect(logged).not.toContain("omnivoice.example");
  });

  it("posts one warm for the owner's clone and skips the next one", async () => {
    await resetDatabase();
    process.env.WORKER_URL = "https://worker.example";
    process.env.WORKER_SECRET = "worker-secret";
    process.env.MODAL_S2_TTS_URL = "https://s2.example.modal.run";
    await execute(
      `INSERT INTO cloned_voices
         (id, user_id, fish_voice_id, title, sample_storage_path, state, model)
       VALUES (?, ?, 'fish-ref', 'Ada', 'clones/ada/sample.wav', 'trained', 's2.1-pro-base')`,
      [CLONE, USER_A]
    );
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        urls.push(String(url));
        if (String(url).endsWith("/omnivoice-warm-status")) {
          return new Response(JSON.stringify({ ok: true, live: true }), { status: 200 });
        }
        expect(JSON.parse(String(init?.body))).toEqual({
          userId: USER_A,
          holdMs: 60_000,
        });
        expect(String(init?.headers && (init.headers as Record<string, string>).authorization)).toBe(
          "Bearer worker-secret"
        );
        return new Response("{}", { status: 202 });
      })
    );

    const first = await POST(
      await buildRequest("http://localhost/api/capacity/omnivoice-warm", {
        method: "POST",
        userId: USER_A,
        body: { voiceId: `clone:${CLONE}` },
      })
    );
    const second = await POST(
      await buildRequest("http://localhost/api/capacity/omnivoice-warm", {
        method: "POST",
        userId: USER_A,
        body: { voiceId: `clone:${CLONE}` },
      })
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true, posted: true });
    expect(await second.json()).toEqual({ ok: true, posted: false });
    expect(urls.filter((url) => url.endsWith("/omnivoice-warm"))).toEqual([
      "https://worker.example/omnivoice-warm",
    ]);
    expect(urls.join(" ")).not.toContain("s2.example");
  });

  it("posts again when the worker no longer has the warm", async () => {
    await resetDatabase();
    process.env.OMNIVOICE_TTS_URL = "https://omnivoice.example.modal.run";
    process.env.OMNIVOICE_TOKEN = "ov-token";
    process.env.WORKER_URL = "https://worker.example";
    process.env.WORKER_SECRET = "worker-secret";
    await execute(
      `INSERT INTO cloned_voices
         (id, user_id, fish_voice_id, title, sample_storage_path, state, model)
       VALUES (?, ?, 'fish-ref', 'Ada', 'clones/ada/sample.wav', 'trained', 's2.1-pro-base')`,
      [CLONE, USER_A]
    );
    const bodies: unknown[] = [];
    const urls: string[] = [];
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        bodies.push(body);
        urls.push(String(url));
        if (String(url).endsWith("/omnivoice-warm-status")) {
          return new Response(JSON.stringify({ ok: true, live: false }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 202 });
      })
    );
    const request = async () =>
      POST(
        await buildRequest("http://localhost/api/capacity/omnivoice-warm", {
          method: "POST",
          userId: USER_A,
          body: { voiceId: `clone:${CLONE}` },
        })
      );
    expect(await (await request()).json()).toEqual({ ok: true, posted: true });
    now += OMNIVOICE_PREWARM_DISPATCH_MS + 1;
    expect(await (await request()).json()).toEqual({ ok: true, posted: true });
    expect(bodies).toEqual([
      { userId: USER_A, holdMs: 60_000 },
      { userId: USER_A },
      { userId: USER_A, holdMs: 60_000 },
    ]);
    expect(urls.map((url) => new URL(url).pathname)).toEqual([
      "/omnivoice-warm",
      "/omnivoice-warm-status",
      "/omnivoice-warm",
    ]);
    vi.restoreAllMocks();
  });

  it("does not start a second GPU while the first warm is still in flight", async () => {
    await resetDatabase();
    process.env.WORKER_URL = "https://worker.example";
    process.env.WORKER_SECRET = "worker-secret";
    await execute(
      `INSERT INTO cloned_voices
         (id, user_id, fish_voice_id, title, sample_storage_path, state, model)
       VALUES (?, ?, 'fish-ref', 'Ada', 'clones/ada/sample.wav', 'trained', 's2.1-pro-base')`,
      [CLONE, USER_A]
    );
    let release: (response: Response) => void = () => undefined;
    const gate = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(String(url));
        if (String(url).endsWith("/omnivoice-warm-status")) {
          return new Response(JSON.stringify({ ok: true, live: false }), { status: 200 });
        }
        return gate;
      })
    );
    const first = POST(
      await buildRequest("http://localhost/api/capacity/omnivoice-warm", {
        method: "POST",
        userId: USER_A,
        body: { voiceId: `clone:${CLONE}` },
      })
    );
    await vi.waitFor(() => {
      expect(urls.some((url) => url.endsWith("/omnivoice-warm"))).toBe(true);
    });
    const second = await POST(
      await buildRequest("http://localhost/api/capacity/omnivoice-warm", {
        method: "POST",
        userId: USER_A,
        body: { voiceId: `clone:${CLONE}` },
      })
    );
    expect(await second.json()).toEqual({ ok: true, posted: false });
    expect(urls.filter((url) => url.endsWith("/omnivoice-warm"))).toHaveLength(1);
    release(new Response(JSON.stringify({ ok: true }), { status: 202 }));
    expect(await (await first).json()).toEqual({ ok: true, posted: true });
    expect(urls.filter((url) => url.endsWith("/omnivoice-warm"))).toHaveLength(1);
  });

  it("keeps the claim when the worker still has the slot", async () => {
    await resetDatabase();
    process.env.OMNIVOICE_TTS_URL = "https://omnivoice.example.modal.run";
    process.env.OMNIVOICE_TOKEN = "ov-token";
    process.env.WORKER_URL = "https://worker.example";
    process.env.WORKER_SECRET = "worker-secret";
    await execute(
      `INSERT INTO cloned_voices
         (id, user_id, fish_voice_id, title, sample_storage_path, state, model)
       VALUES (?, ?, 'fish-ref', 'Ada', 'clones/ada/sample.wav', 'trained', 's2.1-pro-base')`,
      [CLONE, USER_A]
    );
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(String(url));
        if (String(url).endsWith("/omnivoice-warm-status")) {
          return new Response(JSON.stringify({ ok: true, live: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 202 });
      })
    );
    const request = async () =>
      POST(
        await buildRequest("http://localhost/api/capacity/omnivoice-warm", {
          method: "POST",
          userId: USER_A,
          body: { voiceId: `clone:${CLONE}` },
        })
      );
    expect(await (await request()).json()).toEqual({ ok: true, posted: true });
    expect(await (await request()).json()).toEqual({ ok: true, posted: false });
    expect(urls.map((url) => new URL(url).pathname)).toEqual([
      "/omnivoice-warm",
      "/omnivoice-warm-status",
    ]);
  });

  it("does not post again when the status route is missing", async () => {
    await resetDatabase();
    process.env.OMNIVOICE_TTS_URL = "https://omnivoice.example.modal.run";
    process.env.OMNIVOICE_TOKEN = "ov-token";
    process.env.WORKER_URL = "https://worker.example";
    process.env.WORKER_SECRET = "worker-secret";
    await execute(
      `INSERT INTO cloned_voices
         (id, user_id, fish_voice_id, title, sample_storage_path, state, model)
       VALUES (?, ?, 'fish-ref', 'Ada', 'clones/ada/sample.wav', 'trained', 's2.1-pro-base')`,
      [CLONE, USER_A]
    );
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(String(url));
        if (String(url).endsWith("/omnivoice-warm-status")) {
          return new Response("missing", { status: 404 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 202 });
      })
    );
    const request = async () =>
      POST(
        await buildRequest("http://localhost/api/capacity/omnivoice-warm", {
          method: "POST",
          userId: USER_A,
          body: { voiceId: `clone:${CLONE}` },
        })
      );
    expect(await (await request()).json()).toEqual({ ok: true, posted: true });
    expect(await (await request()).json()).toEqual({ ok: true, posted: false });
    expect(urls.filter((url) => url.endsWith("/omnivoice-warm"))).toHaveLength(1);
  });

  it("does not spend the warm budget on a stock voice", async () => {
    await resetDatabase();
    process.env.WORKER_URL = "https://worker.example";
    process.env.WORKER_SECRET = "worker-secret";
    await execute(
      `INSERT INTO cloned_voices
         (id, user_id, fish_voice_id, title, sample_storage_path, state, model)
       VALUES (?, ?, 'fish-ref', 'Ada', 'clones/ada/sample.wav', 'trained', 's2.1-pro-base')`,
      [CLONE, USER_A]
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ ok: true, warm: true }), { status: 200 }))
    );
    for (let i = 0; i < 6; i++) {
      const drew = await POST(
        await buildRequest("http://localhost/api/capacity/omnivoice-warm", {
          method: "POST",
          userId: USER_A,
          body: { voiceId: "drew" },
        })
      );
      expect(drew.status).toBe(200);
    }
    const clone = await POST(
      await buildRequest("http://localhost/api/capacity/omnivoice-warm", {
        method: "POST",
        userId: USER_A,
        body: { voiceId: `clone:${CLONE}` },
      })
    );
    expect(clone.status).toBe(200);
    expect(await clone.json()).toEqual({ ok: true, posted: true });
  });

  it("releases the claim when the worker post times out", async () => {
    await resetDatabase();
    process.env.WORKER_URL = "https://worker.example";
    process.env.WORKER_SECRET = "worker-secret";
    await execute(
      `INSERT INTO cloned_voices
         (id, user_id, fish_voice_id, title, sample_storage_path, state, model)
       VALUES (?, ?, 'fish-ref', 'Ada', 'clones/ada/sample.wav', 'trained', 's2.1-pro-base')`,
      [CLONE, USER_A]
    );
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          const err = new Error("timed out");
          err.name = "TimeoutError";
          throw err;
        }
        return new Response(JSON.stringify({ ok: true, warm: true }), { status: 200 });
      })
    );
    const request = async () =>
      POST(
        await buildRequest("http://localhost/api/capacity/omnivoice-warm", {
          method: "POST",
          userId: USER_A,
          body: { voiceId: `clone:${CLONE}` },
        })
      );
    expect(await (await request()).json()).toEqual({ ok: true, posted: false });
    expect(await (await request()).json()).toEqual({ ok: true, posted: true });
    expect(calls).toBe(2);
  });
});
