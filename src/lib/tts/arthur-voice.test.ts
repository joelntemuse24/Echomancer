import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getCatalogVoice, listCatalogVoices } from "@/lib/tts/catalog";
import { resolveStockAdapter } from "@/lib/tts/providers";
import { sectionMasterChain, takehomeCacheVariant } from "@/lib/tts/process-job";
import { hardMaxCharsForModel } from "@/lib/tts/section-size";
import { coercePlainCatalogVoiceId } from "@/lib/tts/standard-voice";
import { KOKORO_PRONUNCIATION_ID } from "@/lib/tts/kokoro-pronunciation";
import { DREW_NATIVE_KOKORO_SPEED } from "@/lib/tts/drew-voice";
import {
  ARTHUR_CACHE_VARIANT,
  ARTHUR_KOKORO_SPEED,
  ARTHUR_PROSODY_CACHE_SUFFIX,
  ARTHUR_PROVIDER_VOICE_ID,
  ARTHUR_TRACK8_HEADER,
  ARTHUR_TRACK8_PROSODY,
  ARTHUR_WEIGHTS_HEADER,
  ARTHUR_WEIGHTS_ID,
  arthurCacheIdentity,
  arthurCacheVariant,
  arthurKokoroSpeed,
  arthurProsodyRulesEnabled,
  arthurReady,
  arthurTakeMismatch,
} from "@/lib/tts/arthur-voice";
import { synthesizeKokoroGpu } from "@/lib/tts/providers/kokoro-gpu";

const readyEnv = {
  ARTHUR_ENABLED: "1",
  ARTHUR_URL: "https://example.modal.run",
  ARTHUR_TOKEN: "token",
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

function arthurWav(): Buffer {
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
  return Buffer.concat([header, Buffer.alloc(200, 7)]);
}

afterEach(() => {
  delete process.env.ARTHUR_ENABLED;
  delete process.env.ARTHUR_URL;
  delete process.env.ARTHUR_TOKEN;
  delete process.env.DREW_ENABLED;
  delete process.env.DREW_URL;
  delete process.env.DREW_TOKEN;
  delete process.env.HEART_ENABLED;
  delete process.env.HEART_URL;
  delete process.env.HEART_TOKEN;
  delete process.env.WORKER;
  delete process.env.KOKORO_RUNTIME;
  delete process.env.ARTHUR_PROSODY_RULES;
  delete process.env.DREW_PROSODY_RULES;
  delete process.env.KOKORO_GPU_URL;
  delete process.env.KOKORO_GPU_TOKEN;
});

describe("arthur voice", () => {
  it("stays off the list until its own endpoint is set", async () => {
    expect(arthurReady()).toBe(false);
    expect(await getCatalogVoice("arthur")).toBeUndefined();
    const listed = (await listCatalogVoices()).map((voice) => voice.id);
    expect(listed).not.toContain("arthur");
  });

  it("lists Arthur between Esther and the end", async () => {
    Object.assign(process.env, readyEnv, drewEnv, heartEnv);
    const voice = await getCatalogVoice("arthur");
    expect(voice?.provider).toBe("arthur");
    expect(voice?.providerVoiceId).toBe("arthur");
    expect(voice?.locale).toBe("en-GB");
    expect(voice?.displayName).toBe("Arthur");
    expect(voice?.accentHint).toBe("british");
    const listed = (await listCatalogVoices()).map((item) => item.id);
    expect(listed).toEqual(["drew", "heart", "arthur"]);
    expect(listed).not.toContain("ryan");
  });

  it("does not list a British male until Arthur is configured", async () => {
    Object.assign(process.env, drewEnv, heartEnv);
    const listed = (await listCatalogVoices()).map((item) => item.id);
    expect(listed).toEqual(["drew", "heart"]);
    expect(coercePlainCatalogVoiceId("ryan")).toBe("arthur");
  });

  it("routes a new Ryan request onto Arthur", () => {
    expect(coercePlainCatalogVoiceId("ryan")).toBe("arthur");
    expect(coercePlainCatalogVoiceId("arthur")).toBe("arthur");
  });

  it("keeps a cache key at speed 1.0 with no pinned style row", () => {
    expect(ARTHUR_KOKORO_SPEED).toBe(1);
    expect(arthurKokoroSpeed(1)).toBe(1);
    expect(arthurKokoroSpeed(1)).not.toBe(DREW_NATIVE_KOKORO_SPEED);
    expect(ARTHUR_PROSODY_CACHE_SUFFIX).toBe("-t8p");
    expect(ARTHUR_TRACK8_PROSODY).toBe("track8p");
    expect(ARTHUR_CACHE_VARIANT).toBe(
      `arthur-kokoro82m-${ARTHUR_WEIGHTS_ID}-torch-speed1.000-g2plex1-fastMp3-alight3-t8p`
    );
    expect(ARTHUR_CACHE_VARIANT).not.toContain("style");
    expect(ARTHUR_CACHE_VARIANT).not.toContain("0.880");
    expect(arthurCacheIdentity({ KOKORO_RUNTIME: "onnx" })).toContain(
      "-onnx-speed1.000-g2plex1-fastMp3-alight3-t8p"
    );
    expect(arthurCacheIdentity({ KOKORO_RUNTIME: "onnx" })).toMatch(/-t8p$/);
    expect(takehomeCacheVariant("arthur", "arthur")).toBe(arthurCacheVariant());
    expect(takehomeCacheVariant("arthur", "arthur")).toMatch(/-fujisaki1$/);
    expect(takehomeCacheVariant("arthur", "arthur")).not.toContain("-t8p");
    expect(sectionMasterChain(null, "arthur")).toBe("arthur");
    expect(sectionMasterChain(null, "drew")).toBe("podcast");
    expect(sectionMasterChain(null, "heart")).toBe("podcast");
    expect(sectionMasterChain(null, "sowell")).toBe("podcast");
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
        if (name === ARTHUR_TRACK8_HEADER) return ARTHUR_TRACK8_PROSODY;
        if (name === ARTHUR_WEIGHTS_HEADER) return ARTHUR_WEIGHTS_ID;
        return null;
      },
    };
    expect(arthurTakeMismatch(headers, 1)).toMatch(/0\.88/);
  });

  it("refuses a take that did not prove Track 8", () => {
    const headers = {
      get(name: string) {
        if (name === "x-kokoro-speed") return "1.0";
        if (name === "x-kokoro-runtime") return "torch";
        if (name === "x-kokoro-pronunciation") return KOKORO_PRONUNCIATION_ID;
        return null;
      },
    };
    expect(arthurTakeMismatch(headers, 1)).toMatch(/fujisaki-v1/);
    const previous = {
      get(name: string) {
        if (name === "x-kokoro-speed") return "1.0";
        if (name === "x-kokoro-runtime") return "torch";
        if (name === "x-kokoro-pronunciation") return KOKORO_PRONUNCIATION_ID;
        if (name === ARTHUR_TRACK8_HEADER) return "track8";
        return null;
      },
    };
    expect(arthurTakeMismatch(previous, 1)).toMatch(/fujisaki-v1/);
    const stale = {
      get(name: string) {
        if (name === "x-kokoro-speed") return "1.0";
        if (name === "x-kokoro-runtime") return "torch";
        if (name === "x-kokoro-pronunciation") return KOKORO_PRONUNCIATION_ID;
        if (name === ARTHUR_TRACK8_HEADER) return "stock";
        return null;
      },
    };
    expect(arthurTakeMismatch(stale, 1)).toMatch(/fujisaki-v1/);
  });

  it("omits -t8p from the cache key while prosody G is on", () => {
    expect(arthurCacheVariant({ KOKORO_FUJISAKI: "0" })).toMatch(/-t8p$/);
    const g = arthurCacheVariant({ KOKORO_FUJISAKI: "0", ARTHUR_PROSODY_RULES: "1" });
    expect(g).toMatch(/-prosodyG$/);
    expect(g).not.toContain("-t8");
    expect(arthurCacheVariant({})).toMatch(/-fujisaki1$/);
    const gHeaders = {
      get(name: string) {
        if (name === "x-kokoro-speed") return "1.0";
        if (name === "x-kokoro-runtime") return "torch";
        if (name === "x-kokoro-pronunciation") return KOKORO_PRONUNCIATION_ID;
        if (name === ARTHUR_WEIGHTS_HEADER) return ARTHUR_WEIGHTS_ID;
        return null;
      },
    };
    expect(
      arthurTakeMismatch(gHeaders, 1, {
        KOKORO_FUJISAKI: "0",
        ARTHUR_PROSODY_RULES: "1",
      })
    ).toBeNull();
  });

  it("refuses a take that did not prove the stock denoised weights", () => {
    const missing = {
      get(name: string) {
        if (name === "x-kokoro-speed") return "1.0";
        if (name === "x-kokoro-runtime") return "torch";
        if (name === "x-kokoro-pronunciation") return KOKORO_PRONUNCIATION_ID;
        if (name === "x-kokoro-prosody") return "fujisaki-v1";
        return null;
      },
    };
    expect(arthurTakeMismatch(missing, 1)).toMatch(/kokoro-v1_0-denoised/);
    const blend = {
      get(name: string) {
        if (name === "x-kokoro-speed") return "1.0";
        if (name === "x-kokoro-runtime") return "torch";
        if (name === "x-kokoro-pronunciation") return KOKORO_PRONUNCIATION_ID;
        if (name === "x-kokoro-prosody") return "fujisaki-v1";
        if (name === ARTHUR_WEIGHTS_HEADER) return "blend-70-30";
        return null;
      },
    };
    expect(arthurTakeMismatch(blend, 1)).toMatch(/blend-70-30/);
  });

  it("does not inherit Drew's prosody flag", () => {
    expect(arthurProsodyRulesEnabled({ DREW_PROSODY_RULES: "1" })).toBe(false);
    expect(
      arthurProsodyRulesEnabled({
        DREW_PROSODY_RULES: "1",
        ARTHUR_PROSODY_RULES: undefined,
      })
    ).toBe(false);
    const variant = arthurCacheVariant({
      KOKORO_FUJISAKI: "0",
      DREW_PROSODY_RULES: "1",
    });
    expect(variant).toMatch(/-t8p$/);
    expect(variant).not.toContain("-prosodyG");
    expect(arthurProsodyRulesEnabled({ ARTHUR_PROSODY_RULES: "1" })).toBe(true);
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
          "x-kokoro-prosody": "fujisaki-v1",
          [ARTHUR_TRACK8_HEADER]: ARTHUR_TRACK8_PROSODY,
          [ARTHUR_WEIGHTS_HEADER]: ARTHUR_WEIGHTS_ID,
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

  it("refuses to store an ONNX Arthur take without Track 8 proof", async () => {
    Object.assign(process.env, readyEnv);
    const server: Server = createServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "audio/wav",
        "x-kokoro-voice": ARTHUR_PROVIDER_VOICE_ID,
        "x-kokoro-speed": "1.0",
        "x-kokoro-runtime": "torch",
        "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
      });
      res.end(arthurWav());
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
      await expect(
        adapter.synthesize({
          text: "The harbour was quiet.",
          voice: "arthur",
          speed: 1,
        })
      ).rejects.toThrow(/Fujisaki/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("refuses to store an L4 Arthur take without Track 8 proof", async () => {
    const env = {
      KOKORO_GPU_URL: "https://gpu.example.modal.run",
      KOKORO_GPU_TOKEN: "gpu-token",
    } as NodeJS.ProcessEnv;
    const missing = async () =>
      new Response(new Uint8Array(arthurWav()), {
        status: 200,
        headers: {
          "content-type": "audio/wav",
          "x-kokoro-voice": "arthur",
          "x-kokoro-speed": "1.0",
          "x-kokoro-runtime": "torch",
          "x-kokoro-engine": "gpu",
          "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
        },
      });
    await expect(
      synthesizeKokoroGpu({
        text: "The harbour was quiet.",
        providerId: "arthur",
        speed: 1,
        env,
        fetchImpl: missing as typeof fetch,
      })
    ).rejects.toThrow(/fujisaki-v1/);

    const stale = async () =>
      new Response(new Uint8Array(arthurWav()), {
        status: 200,
        headers: {
          "content-type": "audio/wav",
          "x-kokoro-voice": "arthur",
          "x-kokoro-speed": "1.0",
          "x-kokoro-runtime": "torch",
          "x-kokoro-engine": "gpu",
          "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          "x-kokoro-prosody": "fujisaki-v1",
          [ARTHUR_TRACK8_HEADER]: "stock",
          [ARTHUR_WEIGHTS_HEADER]: ARTHUR_WEIGHTS_ID,
        },
      });
    await expect(
      synthesizeKokoroGpu({
        text: "The harbour was quiet.",
        providerId: "arthur",
        speed: 1,
        env,
        fetchImpl: stale as typeof fetch,
      })
    ).resolves.toMatchObject({ contentType: "audio/wav" });

    const blend = async () =>
      new Response(new Uint8Array(arthurWav()), {
        status: 200,
        headers: {
          "content-type": "audio/wav",
          "x-kokoro-voice": "arthur",
          "x-kokoro-speed": "1.0",
          "x-kokoro-runtime": "torch",
          "x-kokoro-engine": "gpu",
          "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          "x-kokoro-prosody": "fujisaki-v1",
        },
      });
    await expect(
      synthesizeKokoroGpu({
        text: "The harbour was quiet.",
        providerId: "arthur",
        speed: 1,
        env,
        fetchImpl: blend as typeof fetch,
      })
    ).rejects.toThrow(/kokoro-v1_0-denoised/);

    const proved = async () =>
      new Response(new Uint8Array(arthurWav()), {
        status: 200,
        headers: {
          "content-type": "audio/wav",
          "x-kokoro-voice": "arthur",
          "x-kokoro-speed": "1.0",
          "x-kokoro-runtime": "torch",
          "x-kokoro-engine": "gpu",
          "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          "x-kokoro-prosody": "fujisaki-v1",
          [ARTHUR_TRACK8_HEADER]: ARTHUR_TRACK8_PROSODY,
          [ARTHUR_WEIGHTS_HEADER]: ARTHUR_WEIGHTS_ID,
        },
      });
    const take = await synthesizeKokoroGpu({
      text: "The harbour was quiet.",
      providerId: "arthur",
      speed: 1,
      env,
      fetchImpl: proved as typeof fetch,
    });
    expect(take.contentType).toBe("audio/wav");
  });

  it("keeps a stored Ryan book on the Edge adapter", () => {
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
    expect(arthur).toContain("def arthur_track8_forward");
    expect(arthur).toContain("ARTHUR_TRACK8_SPEED_SCALE = 1.06");
    expect(arthur).toContain("ARTHUR_TRACK8_FULL_STOP_BOOST = 2.00");
    expect(arthur).toContain("ARTHUR_TRACK8_PUNCT_BOOST = 1.40");
    expect(arthur).toContain('ARTHUR_TRACK8_PROSODY = "track8p"');
    expect(arthur).not.toContain("0.88");
    expect(arthur).toContain("arthur_voice_denoised.pt");
    expect(arthur).not.toContain("def load_kmodel");
    expect(ARTHUR_WEIGHTS_ID).toBe("kokoro-v1_0-denoised");
    expect(ARTHUR_CACHE_VARIANT).toContain("kokoro-v1_0-denoised");
    expect(ARTHUR_CACHE_VARIANT).not.toContain("blend-70-30");
    expect(ARTHUR_CACHE_VARIANT).not.toContain("screwtape");
    expect(ARTHUR_CACHE_VARIANT).not.toContain("-ft-");
    const onnxExport = readFileSync(
      path.join(process.cwd(), "scripts/sowell/onnx_export.py"),
      "utf8"
    );
    expect(onnxExport).toContain("class ArthurTrack8ForONNX");
    expect(onnxExport).toContain("arthur_track8_forward");
    expect(onnxExport).toContain('"prosody": ARTHUR_TRACK8_PROSODY');
    const style = readFileSync(path.join(process.cwd(), "scripts/sowell/style.py"), "utf8");
    expect(style).toContain("ARTHUR_VOICE_ID");
    expect(style).toContain("return None");
    const engine = readFileSync(path.join(process.cwd(), "scripts/sowell/engine.py"), "utf8");
    expect(engine).toContain("lang_code=ARTHUR_LANG_CODE");
    expect(onnxExport).toContain("export_kmodel(\n        None,");
    expect(onnxExport).toContain('"kmodel": PINNED_WEIGHTS');
    expect(engine).toContain("Length-bucketed lookup");
    expect(engine).toContain("arthur_track8_forward");
    expect(engine).toContain("voice == ARTHUR_VOICE_ID");
    expect(engine).toContain("Prosody G does not compose with Track 8");
    expect(engine).toContain('model = self._pipelines["a"].model');
    expect(engine).not.toContain("load_arthur_kmodel");
    const onnx = readFileSync(path.join(process.cwd(), "scripts/sowell/onnx_engine.py"), "utf8");
    expect(onnx).toContain('arthur_speed(speed), "b"');
    expect(onnx).toContain("def voice_prosody");
    expect(onnx).toContain('"arthurProsody": self.voice_prosody(voice)');
    const contract = readFileSync(path.join(process.cwd(), "scripts/kokoro/contract.py"), "utf8");
    expect(contract).toContain('headers["x-kokoro-arthur-prosody"]');
    expect(contract).toContain('headers["x-kokoro-arthur-weights"]');
    const server = readFileSync(path.join(process.cwd(), "scripts/kokoro/server.py"), "utf8");
    expect(server).toContain("x-kokoro-arthur-prosody: track8p");
    expect(server).toContain("x-kokoro-arthur-weights: kokoro-v1_0-denoised");
    const worker = readFileSync(path.join(process.cwd(), "modal/sowell_worker.py"), "utf8");
    expect(worker).toContain('headers["x-kokoro-arthur-prosody"]');
    expect(worker).toContain('headers["x-kokoro-arthur-weights"]');
    expect(worker).toContain("export_arthur_onnx");
    expect(worker).toContain("ARTHUR_UNAVAILABLE");
    const gpu = readFileSync(path.join(process.cwd(), "modal/kokoro_gpu_worker.py"), "utf8");
    expect(gpu).toContain('headers["x-kokoro-arthur-prosody"]');
    expect(gpu).toContain('headers["x-kokoro-arthur-weights"]');
    expect(gpu).toContain("load_arthur()");
    expect(gpu).toContain("ARTHUR_UNAVAILABLE");
    const gpuAdapter = readFileSync(
      path.join(process.cwd(), "src/lib/tts/providers/kokoro-gpu.ts"),
      "utf8"
    );
    expect(gpuAdapter).toContain("kokoroSpeedForRequest(input.providerId, input.speed)");
    const opener = readFileSync(
      path.join(process.cwd(), "src/lib/tts/kokoro-local-opener.ts"),
      "utf8"
    );
    expect(opener).toContain('providerId === "arthur"');
    expect(opener).toContain("arthurTakeMismatch");
  });
});
