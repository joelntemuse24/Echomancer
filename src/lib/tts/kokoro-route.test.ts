import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { KOKORO_PRONUNCIATION_ID } from "@/lib/tts/kokoro-pronunciation";
import {
  fetchKokoroSection,
  kokoroPlannerStreams,
  kokoroPrimaryLanes,
  kokoroTargets,
  type KokoroPost,
} from "@/lib/tts/kokoro-route";
import { resolveStockAdapter } from "@/lib/tts/providers";
import { sowellBookLanes, sowellCallCap } from "@/lib/tts/sowell-voice";

const CONFIGURED = "https://modal.example";
const PRIMARY = "https://kokoro.example";

afterEach(() => {
  for (const key of [
    "KOKORO_PRIMARY_URL",
    "KOKORO_PRIMARY_TOKEN",
    "KOKORO_PRIMARY_LANES",
    "KOKORO_PRIMARY_TIMEOUT_MS",
    "KOKORO_SPILLOVER",
    "KOKORO_LOCAL",
    "KOKORO_RUNTIME",
    "WORKER",
    "GEORGE_ENABLED",
    "GEORGE_URL",
    "GEORGE_TOKEN",
  ]) {
    delete process.env[key];
  }
});

function wavResponse(voice = "bm_george"): Response {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + 200, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24000, 24);
  header.writeUInt32LE(48000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(200, 40);
  return new Response(Buffer.concat([header, Buffer.alloc(200, 7)]), {
    status: 200,
    headers: {
      "content-type": "audio/wav",
      "x-kokoro-voice": voice,
      "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
    },
  });
}

function scripted(steps: Array<(opts: Parameters<KokoroPost>[0]) => Response | Promise<Response>>) {
  const calls: Array<{ url: string; token: string }> = [];
  const post: KokoroPost = async (opts) => {
    calls.push({ url: opts.url, token: opts.token });
    const next = steps.shift();
    if (!next) throw new Error("no scripted response");
    return next(opts);
  };
  return { calls, post };
}

const base = {
  label: "George" as const,
  configuredUrl: CONFIGURED,
  configuredToken: "modal-token",
  body: JSON.stringify({ text: "Hello.", voice: "bm_george" }),
  section: "0:abc",
  sleep: () => Promise.resolve(),
};

describe("kokoro routing", () => {
  it("uses only the configured endpoint when no primary is set", async () => {
    const { calls, post } = scripted([() => wavResponse()]);
    const result = await fetchKokoroSection({ ...base, post });
    expect(result.response.status).toBe(200);
    expect(calls).toEqual([{ url: CONFIGURED, token: "modal-token" }]);
    expect(kokoroTargets(CONFIGURED, "modal-token", {})).toEqual([
      { url: CONFIGURED, token: "modal-token", role: "configured" },
    ]);
  });

  it("sends the primary token and does not spill on 200", async () => {
    const { calls, post } = scripted([() => wavResponse()]);
    await fetchKokoroSection({
      ...base,
      post,
      env: { KOKORO_PRIMARY_URL: PRIMARY, KOKORO_PRIMARY_TOKEN: "run-token" },
    });
    expect(calls).toEqual([{ url: PRIMARY, token: "run-token" }]);
  });

  it("spills to the configured host after the primary stays at 429", async () => {
    const busy = () => new Response('{"ok":false,"deferred":true}', { status: 429 });
    const { calls, post } = scripted([busy, busy, busy, busy, () => wavResponse()]);
    const result = await fetchKokoroSection({
      ...base,
      post,
      env: { KOKORO_PRIMARY_URL: PRIMARY, KOKORO_PRIMARY_TOKEN: "run-token" },
    });
    expect(result.response.status).toBe(200);
    expect(calls.map((call) => call.url)).toEqual([
      PRIMARY,
      PRIMARY,
      PRIMARY,
      PRIMARY,
      CONFIGURED,
    ]);
    expect(calls[4]?.token).toBe("modal-token");
  });

  it("spills on the first 5xx and on a primary timeout", async () => {
    const { calls, post } = scripted([
      () => new Response("down", { status: 503 }),
      () => wavResponse(),
    ]);
    await fetchKokoroSection({
      ...base,
      post,
      env: { KOKORO_PRIMARY_URL: PRIMARY },
    });
    expect(calls.map((call) => call.url)).toEqual([PRIMARY, CONFIGURED]);

    const timed = scripted([
      (opts) =>
        new Promise((_resolve, reject) => {
          const fail = () => {
            reject(Object.assign(new Error("timed out"), { name: "TimeoutError" }));
          };
          if (opts.signal?.aborted) fail();
          else opts.signal?.addEventListener("abort", fail, { once: true });
        }),
      () => wavResponse(),
    ]);
    await fetchKokoroSection({
      ...base,
      post: timed.post,
      env: { KOKORO_PRIMARY_URL: PRIMARY, KOKORO_PRIMARY_TIMEOUT_MS: "30" },
    });
    expect(timed.calls.map((call) => call.url)).toEqual([PRIMARY, CONFIGURED]);
  });

  it("does not spill a 400, a disabled spillover, or a caller abort", async () => {
    const bad = scripted([() => new Response("text cap", { status: 400 })]);
    await expect(
      fetchKokoroSection({
        ...base,
        post: bad.post,
        env: { KOKORO_PRIMARY_URL: PRIMARY },
      })
    ).rejects.toThrow(/George TTS 400/);
    expect(bad.calls).toHaveLength(1);

    const off = scripted([
      () => new Response("busy", { status: 429 }),
      () => new Response("busy", { status: 429 }),
      () => new Response("busy", { status: 429 }),
      () => new Response("busy", { status: 429 }),
    ]);
    await expect(
      fetchKokoroSection({
        ...base,
        post: off.post,
        env: { KOKORO_PRIMARY_URL: PRIMARY, KOKORO_SPILLOVER: "0" },
      })
    ).rejects.toThrow(/George TTS 429/);
    expect(off.calls.every((call) => call.url === PRIMARY)).toBe(true);

    const stopped = scripted([() => wavResponse()]);
    await expect(
      fetchKokoroSection({
        ...base,
        post: stopped.post,
        signal: AbortSignal.abort(),
        env: { KOKORO_PRIMARY_URL: PRIMARY },
      })
    ).rejects.toThrow(/aborted/i);
    expect(stopped.calls).toHaveLength(0);
  });

  it("keeps today's lane cap until KOKORO_PRIMARY_LANES is set", () => {
    expect(kokoroPrimaryLanes({})).toBeNull();
    expect(sowellCallCap({ KOKORO_LOCAL: "1" })).toBe(5);
    expect(
      sowellCallCap({
        KOKORO_LOCAL: "1",
        KOKORO_PRIMARY_URL: PRIMARY,
        KOKORO_PRIMARY_LANES: "32",
      })
    ).toBe(32);
    expect(kokoroPrimaryLanes({ KOKORO_PRIMARY_URL: PRIMARY, KOKORO_PRIMARY_LANES: "500" })).toBe(
      128
    );
    expect(
      sowellBookLanes({
        KOKORO_PRIMARY_URL: PRIMARY,
        KOKORO_PRIMARY_LANES: "32",
      })
    ).toBe(32);
    expect(
      sowellBookLanes({
        KOKORO_PRIMARY_URL: PRIMARY,
        KOKORO_PRIMARY_LANES: "32",
        SOWELL_BOOK_LANES: "4",
      })
    ).toBe(4);
    expect(sowellBookLanes({})).toBe(16);
    expect(kokoroPlannerStreams({ KOKORO_RUNTIME: "onnx" })).toBe(4);
    expect(
      kokoroPlannerStreams({
        KOKORO_RUNTIME: "onnx",
        KOKORO_PRIMARY_URL: PRIMARY,
        KOKORO_PRIMARY_LANES: "32",
      })
    ).toBe(0);
  });

  it("George spills from a 503 primary to the configured endpoint", async () => {
    const primary: Server = createServer((_req, res) => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end('{"ok":false}');
    });
    const modal: Server = createServer((req, res) => {
      expect(req.headers.authorization).toBe("Bearer modal-token");
      const header = Buffer.alloc(44);
      header.write("RIFF", 0);
      header.writeUInt32LE(36 + 200, 4);
      header.write("WAVE", 8);
      header.write("fmt ", 12);
      header.writeUInt32LE(16, 16);
      header.writeUInt16LE(1, 20);
      header.writeUInt16LE(1, 22);
      header.writeUInt32LE(24000, 24);
      header.writeUInt32LE(48000, 28);
      header.writeUInt16LE(2, 32);
      header.writeUInt16LE(16, 34);
      header.write("data", 36);
      header.writeUInt32LE(200, 40);
      res.writeHead(200, {
        "content-type": "audio/wav",
        "x-kokoro-voice": "bm_george",
        "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
      });
      res.end(Buffer.concat([header, Buffer.alloc(200, 7)]));
    });
    await new Promise<void>((resolve) => primary.listen(0, "127.0.0.1", () => resolve()));
    await new Promise<void>((resolve) => modal.listen(0, "127.0.0.1", () => resolve()));
    const primaryPort = (primary.address() as { port: number }).port;
    const modalPort = (modal.address() as { port: number }).port;
    process.env.GEORGE_ENABLED = "1";
    process.env.GEORGE_TOKEN = "modal-token";
    process.env.GEORGE_URL = `http://127.0.0.1:${modalPort}`;
    process.env.KOKORO_PRIMARY_URL = `http://127.0.0.1:${primaryPort}`;
    process.env.KOKORO_PRIMARY_TOKEN = "run-token";
    delete process.env.WORKER;
    try {
      const adapter = resolveStockAdapter({
        provider: "george",
        catalogVoiceId: "george",
        model: "kokoro/bm_george",
      });
      const audio = await adapter.synthesize({ text: "The harbour was quiet.", voice: "bm_george" });
      expect(audio.contentType).toBe("audio/wav");
      expect(audio.audio.length).toBeGreaterThan(44);
    } finally {
      await new Promise<void>((resolve) => primary.close(() => resolve()));
      await new Promise<void>((resolve) => modal.close(() => resolve()));
    }
  });
});
