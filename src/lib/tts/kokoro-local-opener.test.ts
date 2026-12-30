import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { takehomeCacheVariant } from "@/lib/tts/process-job";
import { drewCacheVariant } from "@/lib/tts/drew-voice";
import { HEART_CACHE_VARIANT } from "@/lib/tts/heart-voice";
import { arthurCacheVariant } from "@/lib/tts/arthur-voice";
import { SOWELL_CACHE_VARIANT } from "@/lib/tts/sowell-voice";
import { kokoroMasterRecipe } from "@/lib/tts/kokoro-master";
import {
  claimKokoroLocalOpenerSlot,
  kokoroLocalOpenerConfigured,
  kokoroLocalOpenerOrigin,
  kokoroLocalOpenerSkipReason,
  probeKokoroLocalOpener,
  readyKokoroLocalOpener,
  releaseKokoroLocalOpenerSlot,
  resetKokoroLocalOpenerForTests,
  synthesizeKokoroLocalOpener,
} from "@/lib/tts/kokoro-local-opener";

const ENV = {
  WORKER: "1",
  KOKORO_FUJISAKI: "0",
  KOKORO_RUNTIME: "onnx",
  KOKORO_LOCAL_OPENER_URL: "http://127.0.0.1:8794",
  DREW_TOKEN: "local-token",
  HEART_TOKEN: "local-token",
  ARTHUR_TOKEN: "local-token",
  SOWELL_TOKEN: "local-token",
} as NodeJS.ProcessEnv;

function wavBody(): Buffer {
  const data = 400;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data, 4);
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
  header.writeUInt32LE(data, 40);
  return Buffer.concat([header, Buffer.alloc(data, 7)]);
}

let server: Server | null = null;

afterEach(async () => {
  delete process.env.KOKORO_FUJISAKI;
  resetKokoroLocalOpenerForTests();
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
});

async function listen(
  handler: (
    req: import("node:http").IncomingMessage,
    body: string,
    res: import("node:http").ServerResponse
  ) => void
): Promise<string> {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk as Buffer));
    req.on("end", () => handler(req, Buffer.concat(chunks).toString("utf8"), res));
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return `http://127.0.0.1:${port}`;
}

describe("Kokoro local opener", () => {
  it("allows loopback without KOKORO_LOCAL and stays off when that flag is set", () => {
    expect(kokoroLocalOpenerOrigin(ENV)).toBe("http://127.0.0.1:8794");
    expect(kokoroLocalOpenerConfigured({ ...ENV, KOKORO_LOCAL: "1" })).toBe(false);
    expect(kokoroLocalOpenerOrigin({ ...ENV, KOKORO_LOCAL_OPENER_URL: "" })).toBeNull();
    expect(
      kokoroLocalOpenerOrigin({ ...ENV, KOKORO_LOCAL_OPENER_URL: "http://127.0.0.1:8794/speak" })
    ).toBeNull();
  });

  it("routes only voices the daemon reports, and skips torch or Drew G", () => {
    const health = {
      ok: true,
      runtime: "onnx",
      voices: ["af_heart"],
      drew: true,
      arthur: true,
    };
    const drewSkip = "local opener lacks Drew Prosody G two-stage ONNX";
    expect(kokoroLocalOpenerSkipReason("drew", health, ENV)).toBe(drewSkip);
    expect(
      kokoroLocalOpenerSkipReason("drew", health, { ...ENV, KOKORO_FUJISAKI: undefined })
    ).toBe(drewSkip);
    expect(kokoroLocalOpenerSkipReason("heart", health, ENV)).toBeNull();
    // Fujisaki is Arthur-only: Heart and Walter may use the opener while
    // it is on; Arthur may not, because ONNX cannot edit F0.
    expect(
      kokoroLocalOpenerSkipReason("heart", health, { ...ENV, KOKORO_FUJISAKI: undefined })
    ).toBeNull();
    expect(
      kokoroLocalOpenerSkipReason("sowell", { ...health, voices: ["af_heart", "am_sowell"] }, {
        ...ENV,
        KOKORO_FUJISAKI: undefined,
      })
    ).toBeNull();
    expect(
      kokoroLocalOpenerSkipReason("arthur", health, { ...ENV, KOKORO_FUJISAKI: undefined })
    ).toBe("prosody");
    expect(kokoroLocalOpenerSkipReason("arthur", health, ENV)).toBeNull();
    expect(kokoroLocalOpenerSkipReason("sowell", health, ENV)).toBe("voice-missing");
    expect(
      kokoroLocalOpenerSkipReason("drew", { ...health, drew: false }, ENV)
    ).toBe(drewSkip);
    // An operator who installed the two-stage Drew graphs locally may opt
    // the opener in; the daemon's own health flag then gates it.
    const drewOptIn = { ...ENV, KOKORO_LOCAL_DREW_PROSODY_G: "1" };
    expect(kokoroLocalOpenerSkipReason("drew", health, drewOptIn)).toBeNull();
    expect(
      kokoroLocalOpenerSkipReason("drew", { ...health, drew: false }, drewOptIn)
    ).toBe("drew-missing");
    expect(kokoroLocalOpenerSkipReason("drew", health, { ...ENV, KOKORO_RUNTIME: "torch" })).toBe(
      "runtime"
    );
    expect(
      kokoroLocalOpenerSkipReason("drew", health, { ...ENV, DREW_PROSODY_RULES: "0" })
    ).toBe(drewSkip);
    expect(
      kokoroLocalOpenerSkipReason("arthur", health, { ...ENV, DREW_PROSODY_RULES: "1" })
    ).toBeNull();
    expect(
      kokoroLocalOpenerSkipReason("arthur", health, {
        ...ENV,
        ARTHUR_PROSODY_RULES: "1",
      })
    ).toBe("prosody");
  });

  it("keeps the Modal cache keys when the opener URL is set", () => {
    process.env.KOKORO_RUNTIME = "onnx";
    process.env.KOKORO_LOCAL_OPENER_URL = "http://127.0.0.1:8794";
    expect(takehomeCacheVariant("drew", "drew")).toBe(drewCacheVariant());
    expect(takehomeCacheVariant("heart", "heart")).toBe(HEART_CACHE_VARIANT);
    expect(takehomeCacheVariant("arthur", "arthur")).toBe(arthurCacheVariant());
    expect(takehomeCacheVariant("sowell", "sowell")).toBe(SOWELL_CACHE_VARIANT);
    delete process.env.KOKORO_RUNTIME;
    delete process.env.KOKORO_FUJISAKI;
    delete process.env.KOKORO_LOCAL_OPENER_URL;
  });

  it("speaks Drew on the local daemon with the same speed and runtime headers", async () => {
    process.env.KOKORO_RUNTIME = "onnx";
    process.env.KOKORO_FUJISAKI = "0";
    const seen: Record<string, unknown>[] = [];
    const url = await listen((req, body, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, runtime: "onnx", voices: [], drew: true }));
        return;
      }
      seen.push(JSON.parse(body) as Record<string, unknown>);
      res.writeHead(200, {
        "content-type": "audio/wav",
        "x-kokoro-voice": "drew",
        "x-kokoro-speed": "0.88",
        "x-kokoro-runtime": "onnx",
        "x-kokoro-pronunciation": "lex1",
        "x-kokoro-prosody": "G",
      });
      res.end(wavBody());
    });
    const health = await probeKokoroLocalOpener({ ...ENV, KOKORO_LOCAL_OPENER_URL: url });
    expect(health?.drew).toBe(true);
    const take = await synthesizeKokoroLocalOpener(
      { text: "The harbor was quiet after the rain.", voiceId: "drew", speed: 1 },
      "drew",
      { ...ENV, KOKORO_LOCAL_OPENER_URL: url }
    );
    expect(take.contentType).toBe("audio/wav");
    expect(seen[0]).toMatchObject({ voice: "drew", speed: 1 });
    delete process.env.KOKORO_RUNTIME;
  });

  it("sends the same master recipe the Modal path uses", async () => {
    const seen: Record<string, unknown>[] = [];
    const url = await listen((_req, body, res) => {
      seen.push(JSON.parse(body) as Record<string, unknown>);
      res.writeHead(200, {
        "content-type": "audio/wav",
        "x-kokoro-voice": "af_heart",
        "x-kokoro-runtime": "onnx",
        "x-kokoro-pronunciation": "lex1",
      });
      res.end(wavBody());
    });
    await synthesizeKokoroLocalOpener(
      { text: "The harbor was quiet after the rain.", voiceId: "heart", speed: 1 },
      "heart",
      {
        ...ENV,
        KOKORO_LOCAL_OPENER_URL: url,
        KOKORO_CONTAINER_MASTER: "1",
        TTS_SECTION_MASTER: "1",
      }
    );
    expect(seen[0]?.master).toEqual(
      kokoroMasterRecipe({ KOKORO_CONTAINER_MASTER: "1", TTS_SECTION_MASTER: "1" })
    );
  });

  it("fails open on 429, 500, and a down daemon", async () => {
    const busy = await listen((_req, _body, res) => {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, deferred: true }));
    });
    await expect(
      synthesizeKokoroLocalOpener(
        { text: "Hello there.", voiceId: "drew", speed: 1 },
        "drew",
        { ...ENV, KOKORO_LOCAL_OPENER_URL: busy }
      )
    ).rejects.toThrow(/busy/);
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;

    const broken = await listen((_req, _body, res) => {
      res.writeHead(500);
      res.end("no");
    });
    await expect(
      synthesizeKokoroLocalOpener(
        { text: "Hello there.", voiceId: "drew", speed: 1 },
        "drew",
        { ...ENV, KOKORO_LOCAL_OPENER_URL: broken }
      )
    ).rejects.toThrow(/500/);

    expect(await probeKokoroLocalOpener({ ...ENV, KOKORO_LOCAL_OPENER_URL: "http://127.0.0.1:1" })).toBeNull();
  });

  it("lets only one book hold the opener slot", () => {
    expect(claimKokoroLocalOpenerSlot()).toBe(true);
    expect(claimKokoroLocalOpenerSlot()).toBe(false);
    releaseKokoroLocalOpenerSlot();
    expect(claimKokoroLocalOpenerSlot()).toBe(true);
  });

  it("prefers KOKORO_TOKEN over Modal voice tokens when both are set", async () => {
    const authHeaders: string[] = [];
    const url = await listen((req, _body, res) => {
      authHeaders.push(String(req.headers.authorization ?? ""));
      res.writeHead(200, {
        "content-type": "audio/wav",
        "x-kokoro-voice": "drew",
        "x-kokoro-speed": "0.88",
        "x-kokoro-runtime": "onnx",
        "x-kokoro-pronunciation": "lex1",
        "x-kokoro-prosody": "G",
      });
      res.end(wavBody());
    });
    await synthesizeKokoroLocalOpener(
      { text: "The harbor was quiet after the rain.", voiceId: "drew", speed: 1 },
      "drew",
      {
        ...ENV,
        KOKORO_LOCAL_OPENER_URL: url,
        DREW_TOKEN: "modal-secret",
        KOKORO_TOKEN: "local-daemon-secret",
      }
    );
    expect(authHeaders).toEqual(["Bearer local-daemon-secret"]);
  });

  it("falls back to the voice token when KOKORO_TOKEN is unset", async () => {
    const authHeaders: string[] = [];
    const url = await listen((req, _body, res) => {
      authHeaders.push(String(req.headers.authorization ?? ""));
      res.writeHead(200, {
        "content-type": "audio/wav",
        "x-kokoro-voice": "drew",
        "x-kokoro-speed": "0.88",
        "x-kokoro-runtime": "onnx",
        "x-kokoro-pronunciation": "lex1",
        "x-kokoro-prosody": "G",
      });
      res.end(wavBody());
    });
    await synthesizeKokoroLocalOpener(
      { text: "The harbor was quiet after the rain.", voiceId: "drew", speed: 1 },
      "drew",
      {
        ...ENV,
        KOKORO_LOCAL_OPENER_URL: url,
        DREW_TOKEN: "voice-token",
      }
    );
    expect(authHeaders).toEqual(["Bearer voice-token"]);
  });

  it("skips the /health probe when runtime or prosody rules disqualify the opener", async () => {
    let probed = 0;
    const fakeFetch = (async () => {
      probed += 1;
      return new Response(JSON.stringify({ ok: true, runtime: "onnx", drew: true }));
    }) as unknown as typeof fetch;
    expect(
      await readyKokoroLocalOpener("drew", { ...ENV, KOKORO_RUNTIME: "torch" }, fakeFetch)
    ).toBe(false);
    expect(
      await readyKokoroLocalOpener("drew", ENV, fakeFetch)
    ).toBe(false);
    expect(probed).toBe(0);
  });
});
