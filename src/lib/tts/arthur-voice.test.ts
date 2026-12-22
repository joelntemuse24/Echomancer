import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getCatalogVoice, listCatalogVoices } from "@/lib/tts/catalog";
import { resolveStockAdapter } from "@/lib/tts/providers";
import { takehomeCacheVariant } from "@/lib/tts/process-job";
import { hardMaxCharsForModel } from "@/lib/tts/section-size";
import { coercePlainCatalogVoiceId } from "@/lib/tts/standard-voice";
import { KOKORO_PRONUNCIATION_ID } from "@/lib/tts/kokoro-pronunciation";
import { DREW_NATIVE_KOKORO_SPEED } from "@/lib/tts/drew-voice";
import { GEORGE_CACHE_VARIANT } from "@/lib/tts/george-voice";
import {
  ARTHUR_CACHE_VARIANT,
  ARTHUR_KOKORO_SPEED,
  ARTHUR_PROVIDER_VOICE_ID,
  ARTHUR_WEIGHTS_ID,
  arthurCacheIdentity,
  arthurKokoroSpeed,
  arthurReady,
  arthurTakeMismatch,
} from "@/lib/tts/arthur-voice";

const readyEnv = {
  ARTHUR_ENABLED: "1",
  ARTHUR_URL: "https://example.modal.run",
  ARTHUR_TOKEN: "token",
} as NodeJS.ProcessEnv;

const georgeEnv = {
  GEORGE_ENABLED: "1",
  GEORGE_URL: "https://example.modal.run",
  GEORGE_TOKEN: "token",
} as NodeJS.ProcessEnv;

const drewEnv = {
  DREW_ENABLED: "1",
  DREW_URL: "https://example.modal.run",
  DREW_TOKEN: "token",
} as NodeJS.ProcessEnv;

const heartEnv = {
  HEART_ENABLED: "1",
  HEART_URL: "https://example.modal.run",
  HEART_TOKEN: "token",
} as NodeJS.ProcessEnv;

afterEach(() => {
  delete process.env.ARTHUR_ENABLED;
  delete process.env.ARTHUR_URL;
  delete process.env.ARTHUR_TOKEN;
  delete process.env.GEORGE_ENABLED;
  delete process.env.GEORGE_URL;
  delete process.env.GEORGE_TOKEN;
  delete process.env.DREW_ENABLED;
  delete process.env.DREW_URL;
  delete process.env.DREW_TOKEN;
  delete process.env.HEART_ENABLED;
  delete process.env.HEART_URL;
  delete process.env.HEART_TOKEN;
  delete process.env.WORKER;
  delete process.env.KOKORO_RUNTIME;
});

describe("arthur voice", () => {
  it("stays off the list until its own endpoint is set", async () => {
    expect(arthurReady()).toBe(false);
    expect(await getCatalogVoice("arthur")).toBeUndefined();
    const listed = (await listCatalogVoices()).map((voice) => voice.id);
    expect(listed).not.toContain("arthur");
  });

  it("lists Arthur between Esther and the end, and unlists George", async () => {
    Object.assign(process.env, readyEnv, drewEnv, heartEnv, georgeEnv);
    const voice = await getCatalogVoice("arthur");
    expect(voice?.provider).toBe("arthur");
    expect(voice?.providerVoiceId).toBe("arthur");
    expect(voice?.locale).toBe("en-GB");
    expect(voice?.displayName).toBe("Arthur");
    expect(voice?.accentHint).toBe("british");
    const listed = (await listCatalogVoices()).map((item) => item.id);
    expect(listed).toEqual(["drew", "heart", "arthur"]);
    expect(listed).not.toContain("george");
    expect(listed).not.toContain("ryan");
    // Stored George still resolves while his endpoint is set.
    expect(await getCatalogVoice("george")).toMatchObject({
      id: "george",
      provider: "george",
      providerVoiceId: "bm_george",
    });
  });

  it("keeps George listed until Arthur is configured", async () => {
    Object.assign(process.env, drewEnv, heartEnv, georgeEnv);
    const listed = (await listCatalogVoices()).map((item) => item.id);
    expect(listed).toEqual(["drew", "heart", "george"]);
    expect(coercePlainCatalogVoiceId("ryan")).toBe("george");
    expect(coercePlainCatalogVoiceId("george")).toBe("george");
  });

  it("routes a new George or Ryan request onto Arthur once he is listed", () => {
    expect(coercePlainCatalogVoiceId("ryan", { arthur: true })).toBe("arthur");
    expect(coercePlainCatalogVoiceId("george", { arthur: true })).toBe("arthur");
    expect(coercePlainCatalogVoiceId("bm_george", { arthur: true })).toBe("arthur");
    expect(coercePlainCatalogVoiceId("arthur", { arthur: true })).toBe("arthur");
  });

  it("keeps a cache key at speed 1.0 with no pinned style row", () => {
    expect(ARTHUR_KOKORO_SPEED).toBe(1);
    expect(arthurKokoroSpeed(1)).toBe(1);
    expect(arthurKokoroSpeed(1)).not.toBe(DREW_NATIVE_KOKORO_SPEED);
    expect(ARTHUR_CACHE_VARIANT).toBe(
      `arthur-kokoro82m-ft-${ARTHUR_WEIGHTS_ID}-torch-speed1.000-g2plex1`
    );
    expect(ARTHUR_CACHE_VARIANT).not.toContain("style");
    expect(ARTHUR_CACHE_VARIANT).not.toContain("0.880");
    expect(arthurCacheIdentity({ KOKORO_RUNTIME: "onnx" })).toContain(
      "-onnx-speed1.000-g2plex1"
    );
    expect(takehomeCacheVariant("arthur", "arthur")).toBe(ARTHUR_CACHE_VARIANT);
    expect(takehomeCacheVariant("george", "george")).toBe(GEORGE_CACHE_VARIANT);
    expect(takehomeCacheVariant("arthur", "arthur")).not.toBe(GEORGE_CACHE_VARIANT);
    expect(hardMaxCharsForModel({ provider: "arthur", model: "kokoro/arthur" })).toBe(
      2000
    );
  });

  it("refuses a take spoken at Drew's 0.88 pace", () => {
    const headers = {
      get(name: string) {
        if (name === "x-kokoro-speed") return "0.88";
        if (name === "x-kokoro-runtime") return "torch";
        if (name === "x-kokoro-pronunciation") return KOKORO_PRONUNCIATION_ID;
        return null;
      },
    };
    expect(arthurTakeMismatch(headers, 1)).toMatch(/0\.88/);
  });

  it("posts arthur at speed 1.0 and refuses audio that did not confirm it", async () => {
    Object.assign(process.env, readyEnv);
    let posted = "";
    const server: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk as Buffer));
      req.on("end", () => {
        posted = Buffer.concat(chunks).toString("utf8");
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
          "x-kokoro-voice": ARTHUR_PROVIDER_VOICE_ID,
          "x-kokoro-speed": "1.0",
          "x-kokoro-runtime": "torch",
          "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
        });
        res.end(Buffer.concat([header, Buffer.alloc(200, 7)]));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    process.env.ARTHUR_URL = `http://127.0.0.1:${port}`;
    delete process.env.WORKER;
    try {
      const adapter = resolveStockAdapter({
        provider: "arthur",
        catalogVoiceId: "arthur",
        model: "kokoro/arthur",
      });
      expect(adapter.id).toBe("arthur");
      const audio = await adapter.synthesize({
        text: "The harbour was quiet.",
        voice: "arthur",
        speed: 1,
      });
      expect(audio.contentType).toBe("audio/wav");
      const body = JSON.parse(posted) as { voice?: string; speed?: number };
      expect(body.voice).toBe("arthur");
      expect(body.speed).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps a stored George book on the George adapter", () => {
    expect(
      resolveStockAdapter({
        provider: "george",
        catalogVoiceId: "george",
        model: "kokoro/bm_george",
      }).id
    ).toBe("george");
    expect(
      resolveStockAdapter({
        provider: "edge",
        catalogVoiceId: "ryan",
        model: "edge/en-GB-RyanNeural",
      }).id
    ).toBe("edge");
  });

  it("pins British phonemes, length-bucketed lookup, and speed 1.0 in the Python sources", () => {
    const arthur = readFileSync(path.join(process.cwd(), "scripts/sowell/arthur.py"), "utf8");
    expect(arthur).toContain('ARTHUR_LANG_CODE = "b"');
    expect(arthur).toContain("ARTHUR_SPEED = 1.0");
    expect(arthur).not.toContain("0.88");
    const style = readFileSync(path.join(process.cwd(), "scripts/sowell/style.py"), "utf8");
    expect(style).toContain("ARTHUR_VOICE_ID");
    expect(style).toContain("return None");
    const engine = readFileSync(path.join(process.cwd(), "scripts/sowell/engine.py"), "utf8");
    expect(engine).toContain("lang_code=ARTHUR_LANG_CODE");
    expect(engine).toContain("Length-bucketed lookup");
    const onnx = readFileSync(path.join(process.cwd(), "scripts/sowell/onnx_engine.py"), "utf8");
    expect(onnx).toContain('arthur_speed(speed), "b"');
    const gpu = readFileSync(path.join(process.cwd(), "modal/kokoro_gpu_worker.py"), "utf8");
    expect(gpu).toContain("load_arthur()");
    expect(gpu).toContain("ARTHUR_UNAVAILABLE");
    const worker = readFileSync(path.join(process.cwd(), "modal/sowell_worker.py"), "utf8");
    expect(worker).toContain("export_arthur_onnx");
    expect(worker).toContain("ARTHUR_UNAVAILABLE");
    const gpuAdapter = readFileSync(
      path.join(process.cwd(), "src/lib/tts/providers/kokoro-gpu.ts"),
      "utf8"
    );
    expect(gpuAdapter).toContain('input.providerId === "drew" || input.providerId === "arthur"');
    const opener = readFileSync(
      path.join(process.cwd(), "src/lib/tts/kokoro-local-opener.ts"),
      "utf8"
    );
    expect(opener).toContain('providerId === "arthur"');
    expect(opener).toContain("arthurTakeMismatch");
  });
});
