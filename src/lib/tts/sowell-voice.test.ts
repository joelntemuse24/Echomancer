import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listCatalogVoices, getCatalogVoice } from "@/lib/tts/catalog";
import { resolveStockAdapter } from "@/lib/tts/providers";
import { splitSowellText } from "@/lib/tts/providers/sowell";
import { KOKORO_PRONUNCIATION_ID } from "@/lib/tts/kokoro-pronunciation";
import { KOKORO_BUNDLE_CONTENT_TYPE } from "@/lib/tts/kokoro-master";
import { SLIM_STOCK_VOICE_IDS } from "@/lib/tts/standard-voice";
import { voicesForPath } from "@/lib/voice-path";
import { takehomeCacheVariant } from "@/lib/tts/process-job";
import { hardMaxCharsForModel } from "@/lib/tts/section-size";
import {
  SOWELL_CACHE_VARIANT,
  SOWELL_PIECE_IN_FLIGHT,
  SOWELL_MAX_CHARS,
  SowellNotConfiguredError,
  sowellEndpoint,
  sowellReady,
} from "@/lib/tts/sowell-voice";

const readyEnv = {
  SOWELL_ENABLED: "1",
  SOWELL_URL: "https://example.modal.run",
  SOWELL_TOKEN: "token",
} as NodeJS.ProcessEnv;

afterEach(() => {
  delete process.env.SOWELL_ENABLED;
  delete process.env.SOWELL_URL;
  delete process.env.SOWELL_TOKEN;
  delete process.env.WORKER;
  delete process.env.DREW_ENABLED;
  delete process.env.DREW_URL;
  delete process.env.DREW_TOKEN;
});

describe("sowell voice", () => {
  it("keeps a paragraph break through the Kokoro splitter", () => {
    const pieces = splitSowellText("One stop.\n\nTwo starts.");
    expect(pieces).toEqual(["One stop.\n\nTwo starts."]);
    const cut = splitSowellText(`${"word ".repeat(30)}end.\n\n${"next ".repeat(30)}`, 80);
    expect(cut.some((piece) => piece.endsWith("\n\n"))).toBe(true);
    expect(cut.join("")).toContain("end.\n\nnext");
  });

  beforeEach(() => {
    // Drew is the default and is only listed with its endpoint configured.
    process.env.DREW_ENABLED = "1";
    process.env.DREW_URL = "https://example.modal.run";
    process.env.DREW_TOKEN = "token";
  });

  afterEach(() => {
    delete process.env.DREW_ENABLED;
    delete process.env.DREW_URL;
    delete process.env.DREW_TOKEN;
    delete process.env.SOWELL_ENABLED;
    delete process.env.SOWELL_URL;
    delete process.env.SOWELL_TOKEN;
    delete process.env.WORKER;
  });

  it("stays out of the slim list and fails closed until configured", async () => {
    expect(SLIM_STOCK_VOICE_IDS).not.toContain("sowell");
    expect(sowellReady()).toBe(false);
    expect(await getCatalogVoice("sowell")).toBeUndefined();
    const listed = await listCatalogVoices();
    expect(listed.map((voice) => voice.id)).not.toContain("sowell");
    expect(voicesForPath(listed, "standard").map((voice) => voice.id)).toEqual([
      "drew",
      "ava",
      "libby",
    ]);
    expect(listed.map((voice) => voice.id)).not.toContain("echomancer-andrew");
    expect(() => sowellEndpoint()).toThrow(SowellNotConfiguredError);
    await expect(
      resolveStockAdapter({ provider: "sowell", catalogVoiceId: "sowell" }).synthesize({
        text: "Hello.",
        voice: "am_sowell_avg",
      })
    ).rejects.toThrow(/not enabled|not configured/);
  });

  it("lists Walter only when the endpoint is ready and keeps other voices", async () => {
    Object.assign(process.env, readyEnv);
    expect(sowellReady()).toBe(true);
    const voice = await getCatalogVoice("sowell");
    // The internal id is unchanged; the listed name is Walter.
    expect(voice?.provider).toBe("sowell");
    expect(voice?.displayName).toMatch(/^Walter/);
    const catalog = await listCatalogVoices();
    const listed = catalog.map((item) => item.id);
    expect(listed[0]).toBe("drew");
    expect(listed).toContain("ava");
    expect(listed).toContain("libby");
    expect(listed).not.toContain("heart");
    expect(listed).not.toContain("echomancer-andrew");
    expect(listed).toContain("sowell");
    expect(voicesForPath(catalog, "standard").map((voice) => voice.id)).toEqual([
      "drew",
      "ava",
      "libby",
      "sowell",
    ]);
    expect(voicesForPath(catalog, "standard").at(-1)?.displayName).toMatch(/^Walter/);
    expect(takehomeCacheVariant("sowell", "sowell")).toBe(SOWELL_CACHE_VARIANT);
    expect(takehomeCacheVariant("edge", "standard")).not.toBe(SOWELL_CACHE_VARIANT);
    expect(takehomeCacheVariant("paradee", "echomancer-andrew")).toBe("paradee-paragraph-v1");
    expect(hardMaxCharsForModel({ provider: "sowell", catalogMax: 4000 })).toBe(SOWELL_MAX_CHARS);
    expect(SOWELL_MAX_CHARS).toBe(2000);
    const { isTakehomeFriendly } = await import("@/lib/tts/voice-persona");
    expect(isTakehomeFriendly(voice!)).toBe(true);
  });

  it("refuses a path and refuses loopback on the take-home VM", () => {
    expect(() =>
      sowellEndpoint({
        ...readyEnv,
        SOWELL_URL: "https://example.modal.run/speak",
      })
    ).toThrow(/no path/);
    expect(() =>
      sowellEndpoint({
        ...readyEnv,
        WORKER: "1",
        SOWELL_URL: "http://127.0.0.1:8792",
      })
    ).toThrow(/take-home VM/);
  });

  it("does not substitute another narrator and posts only the configured host", async () => {
    Object.assign(process.env, readyEnv);
    const adapter = resolveStockAdapter({
      provider: "edge",
      catalogVoiceId: "sowell",
      model: "edge/en-US-AndrewNeural",
    });
    expect(adapter.id).toBe("sowell");
    let body = "";
    let auth = "";
    const server: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk as Buffer));
      req.on("end", () => {
        body = Buffer.concat(chunks).toString("utf8");
        auth = req.headers.authorization || "";
        res.writeHead(200, {
          "content-type": "audio/wav",
          "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          "x-kokoro-prosody": "fujisaki-v1",
        });
        res.end(Buffer.alloc(1200, 1));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    process.env.SOWELL_URL = `http://127.0.0.1:${port}`;
    delete process.env.WORKER;
    try {
      const audio = await adapter.synthesize({
        text: "The harbor was quiet. ".repeat(40),
        voice: "am_sowell_avg",
      });
      expect(audio.contentType).toBe("audio/wav");
      expect(audio.audio.length).toBeGreaterThan(1000);
      const sent = JSON.parse(body) as { text: string };
      expect(sent.text.length).toBeLessThanOrEqual(SOWELL_MAX_CHARS);
      expect(sent.text).toContain("The harbor was quiet.");
      expect(auth).toBe("Bearer token");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("refuses audio that omitted the pronunciation id", async () => {
    Object.assign(process.env, readyEnv);
    const server: Server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "audio/wav" });
      res.end(Buffer.alloc(1200, 1));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    process.env.SOWELL_URL = `http://127.0.0.1:${port}`;
    delete process.env.WORKER;
    try {
      const adapter = resolveStockAdapter({ provider: "sowell", catalogVoiceId: "sowell" });
      await expect(
        adapter.synthesize({ text: "The harbor was quiet.", voice: "am_sowell_avg" })
      ).rejects.toThrow(/not stored/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps a one-call mastered MP3 and ignores a bundle on a split section", async () => {
    Object.assign(process.env, readyEnv);
    process.env.KOKORO_CONTAINER_MASTER = "1";
    process.env.TTS_SECTION_MASTER = "1";
    process.env.WORKER = "1";
    const mp3 = Buffer.from("mastered-mp3");
    const header = Buffer.alloc(44);
    header.write("RIFF", 0);
    header.writeUInt32LE(36 + 80, 4);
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
    header.writeUInt32LE(80, 40);
    const wav = Buffer.concat([header, Buffer.alloc(80, 3)]);
    let sawMaster = false;
    const server: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk as Buffer));
      req.on("end", () => {
        const sent = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { master?: unknown };
        sawMaster = sent.master != null;
        const body = Buffer.concat([mp3, wav]);
        res.writeHead(200, {
          "content-type": KOKORO_BUNDLE_CONTENT_TYPE,
          "x-kokoro-mp3-bytes": String(mp3.length),
          "x-kokoro-wav-bytes": String(wav.length),
          "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          "x-kokoro-prosody": "fujisaki-v1",
          "x-kokoro-master": "fast-encode",
        });
        res.end(body);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    process.env.SOWELL_URL = `http://127.0.0.1:${port}`;
    delete process.env.WORKER;
    process.env.TTS_SECTION_MASTER = "1";
    try {
      const audio = await resolveStockAdapter({
        provider: "sowell",
        catalogVoiceId: "sowell",
      }).synthesize({ text: "The harbor was quiet.", voice: "am_sowell_avg" });
      expect(sawMaster).toBe(true);
      expect(audio.mastered?.equals(mp3)).toBe(true);
      expect(audio.audio.equals(wav)).toBe(true);
    } finally {
      delete process.env.KOKORO_CONTAINER_MASTER;
      delete process.env.TTS_SECTION_MASTER;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("runs two pieces at once, keeps order, and drops the take on a later error", async () => {
    Object.assign(process.env, readyEnv);
    const piece = "The harbor was quiet after the rain. ";
    const text = piece.repeat(80);
    expect(text.length).toBeGreaterThan(SOWELL_MAX_CHARS);
    let active = 0;
    let peak = 0;
    const seen: string[] = [];
    const server: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk as Buffer));
      req.on("end", () => {
        const sent = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { text: string };
        seen.push(sent.text);
        active += 1;
        peak = Math.max(peak, active);
        setTimeout(() => {
          active -= 1;
          if (sent.text.includes("FAIL")) {
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false }));
            return;
          }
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
          const mark = Buffer.alloc(200, sent.text.length % 251);
          res.writeHead(200, {
            "content-type": "audio/wav",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          "x-kokoro-prosody": "fujisaki-v1",
          });
          res.end(Buffer.concat([header, mark]));
        }, 80);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    process.env.SOWELL_URL = `http://127.0.0.1:${port}`;
    const adapter = resolveStockAdapter({ provider: "sowell", catalogVoiceId: "sowell" });
    try {
      const audio = await adapter.synthesize({ text, voice: "am_sowell_avg" });
      const pieces = splitSowellText(text);
      expect(pieces.length).toBeGreaterThan(1);
      expect(peak).toBe(SOWELL_PIECE_IN_FLIGHT);
      expect(new Set(seen)).toEqual(new Set(pieces));
      expect(pieces.join(" ")).toBe(text.trim());
      const pcm = audio.audio.subarray(44);
      expect(pcm.length).toBe(200 * pieces.length);
      pieces.forEach((pieceText, index) => {
        const mark = pieceText.length % 251;
        const slice = pcm.subarray(index * 200, (index + 1) * 200);
        expect(slice.every((byte) => byte === mark)).toBe(true);
      });
      await expect(
        adapter.synthesize({ text: `${text} FAIL the second half please.`, voice: "am_sowell_avg" })
      ).rejects.toThrow(/Sowell TTS 500/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps one resident runtime in the Modal class and does not spawn per request", () => {
    const source = readFileSync(path.join(process.cwd(), "modal/sowell_worker.py"), "utf8");
    expect(source).toContain("@modal.enter(snap=True)");
    expect(source).toContain("@modal.enter()");
    expect(source).toContain("enable_memory_snapshot=True");
    expect(source).toContain("min_containers=0");
    // Sixteen containers by default: the fleet the worker's book lanes share.
    // Idle scale down is 5s so the idle tail does not dominate a book's cost.
    expect(source).not.toContain("max_containers=");
    expect(source).not.toContain("SOWELL_MAX_CONTAINERS=");
    expect(source).toContain("scaledown_window=scaledown_seconds()");
    expect(source).toContain('"SOWELL_SCALEDOWN_SECONDS"');
    // Threads are a redeploy-time knob, applied before the model load.
    // Default 4: benchmarked ~1.5x faster than 2 on Modal's 2 cores.
    expect(source).toContain('TORCH_THREADS = os.environ.get("SOWELL_TORCH_THREADS", "4")');
    expect(source).toContain("apply_torch_threads()");
    expect(source).toContain("cpu=2");
    // ONNX sizes memory to the measured peak. Torch stays at 8192 and one call.
    expect(source).toContain("memory=memory_mb()");
    expect(source).toContain("TORCH_MEMORY_MB = 8192");
    expect(source).toContain("ONNX_MEMORY_MB_DEFAULT = 8192");
    expect(source).toContain("max_inputs=STREAMS");
    expect(source).toContain("BoundedSemaphore");
    expect(source).toContain("timing_headers");
    const speak = source.slice(source.indexOf("def speak"), source.indexOf("def export_drew_onnx"));
    const masterAt = speak.indexOf("master_wav(");
    expect(speak.slice(0, masterAt)).toContain("The permit is the speech lane");
    expect(speak.lastIndexOf("self.gate.release()", masterAt)).toBeGreaterThan(
      speak.indexOf("The permit is the speech lane")
    );
    expect(speak).not.toContain("subprocess.run");
    expect(source).toContain("subprocess.run");
    expect(source).not.toContain("/tmp/sowell.wav");
    // Drew's private weights come from a Volume, never from the image.
    expect(source).toContain("modal.Volume.from_name");
    expect(source).toContain('DREW_VOLUME_NAME = os.environ.get("DREW_VOLUME_NAME", "andrew-distill")');
    expect(source).toContain("load_drew()");
    // This app must never reach for the S2 clone GPU app.
    expect(source).not.toContain("s2_clone");
    expect(source).not.toContain("S2C_");
    const drew = readFileSync(path.join(process.cwd(), "scripts/sowell/drew.py"), "utf8");
    expect(drew).toContain("DREW_NATIVE_KOKORO_SPEED = 0.88");
    expect(drew).toContain("/kokoro/retrain_v3/stageA/step00900_kmodel.pth");
    expect(drew).toContain("/kokoro/retrain_v3/stageA/step00900_voice.pt");
    expect(drew).toContain("PACK_SHAPE = (510, 1, 256)");
    const engine = readFileSync(path.join(process.cwd(), "scripts/sowell/engine.py"), "utf8");
    expect(engine).toContain("init_count += 1");
    expect(engine).toContain("refusing to drop text");
    // Drew renders at its own native speed, and 1.0 is applied once.
    expect(engine).toContain("kokoro_speed = drew_speed(speed)");
  });

  it("splits a 511-phoneme run when Kokoro is installed", () => {
    const probe = spawnSync("python3", ["-c", "import kokoro"], { encoding: "utf8" });
    if (probe.status !== 0) return;
    const run = spawnSync(
      "python3",
      [path.join(process.cwd(), "scripts/sowell/test_phoneme_runs.py")],
      { encoding: "utf8" }
    );
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
  }, 20_000);

  it("rejects a malformed pack when torch is installed", () => {
    const probe = spawnSync("python3", ["-c", "import torch"], { encoding: "utf8" });
    if (probe.status !== 0) return;
    const run = spawnSync("python3", [path.join(process.cwd(), "scripts/sowell/test_pack.py")], {
      encoding: "utf8",
    });
    expect(run.status, run.stderr).toBe(0);
    const resident = spawnSync(
      "python3",
      [path.join(process.cwd(), "scripts/sowell/test_engine.py")],
      { encoding: "utf8" }
    );
    expect(resident.status, resident.stderr).toBe(0);
  }, 30_000);
});
