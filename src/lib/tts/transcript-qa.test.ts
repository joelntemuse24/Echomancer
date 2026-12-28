import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  audioDurationSeconds,
  checkTranscriptAlignment,
  LOCAL_WHISPER_WAIT_CEILING_MS,
  LOCAL_WHISPER_WAIT_FLOOR_MS,
  qaExplicitlyDisabled,
  localWhisperWaitMs,
  resolveQaProvider,
  settleSectionTake,
  seedSpeechRateFromReference,
  settleTakeWithoutTranscript,
} from "@/lib/tts/transcript-qa";
import {
  localWhisperAvailable,
  transcribeWithLocalWhisper,
} from "@/lib/tts/stt/local-whisper";
import * as localWhisper from "@/lib/tts/stt/local-whisper";
import { runInsideCpuTask } from "@/lib/cpu/task-slot";

const NEIGHBOURS =
  "the harbor was quiet after the rain she closed the ledger and said they would leave at dawn";

describe("checkTranscriptAlignment", () => {
  it("flags an inserted run of six words that copies the span beside it", () => {
    const repeated = `${NEIGHBOURS} the harbor was quiet after the rain`;
    const report = checkTranscriptAlignment(NEIGHBOURS, repeated);
    expect(report.flags).toContain("repeat");
    expect(report.problemWord).not.toBeNull();
  });

  it("does not treat a five-word echo as a repeat", () => {
    const source = "alpha bravo charlie delta echo foxtrot golf hotel";
    const echoed = `${source} alpha bravo charlie delta echo`;
    const report = checkTranscriptAlignment(source, echoed);
    expect(report.flags).not.toContain("repeat");
  });

  it("does not flag six inserted words that are not a neighbouring copy", () => {
    const source = "alpha bravo charlie delta echo foxtrot golf hotel india juliet";
    const extra = `${source} something else was spoken here now`;
    const report = checkTranscriptAlignment(source, extra);
    expect(report.flags).not.toContain("repeat");
  });

  it("flags a missing run of six words", () => {
    const source =
      "one two three four five six seven eight nine ten eleven twelve thirteen fourteen";
    const heard = "one two three four five six thirteen fourteen";
    const report = checkTranscriptAlignment(source, heard);
    expect(report.flags).toContain("skip");
    expect(report.problemWord).toBe(6);
  });

  it("does not flag a missing run of five words", () => {
    const source = "one two three four five six seven eight nine ten eleven twelve";
    const heard = "one two eight nine ten eleven twelve";
    const report = checkTranscriptAlignment(source, heard);
    expect(report.flags).not.toContain("skip");
  });
});

describe("resolveQaProvider", () => {
  afterEach(() => {
    delete process.env.TTS_SECTION_QA;
  });

  it("defaults to local Whisper, with no API key at all", () => {
    expect(resolveQaProvider({} as NodeJS.ProcessEnv)).toBe("local");
  });

  it("uses Nova-3 only when asked for it explicitly", () => {
    expect(
      resolveQaProvider({
        TTS_QA_PROVIDER: "deepgram",
        OPENROUTER_API_KEY: "sk-or-test",
        TTS_SECTION_QA: "1",
      } as NodeJS.ProcessEnv)
    ).toBe("deepgram");
  });

  it("keeps the network path off in vitest without the opt-in", () => {
    expect(
      resolveQaProvider({
        TTS_QA_PROVIDER: "deepgram",
        OPENROUTER_API_KEY: "sk-or-test",
      } as NodeJS.ProcessEnv)
    ).toBeNull();
  });

  it("is off when deepgram is selected but no key is set", () => {
    expect(
      resolveQaProvider({ TTS_QA_PROVIDER: "deepgram" } as NodeJS.ProcessEnv)
    ).toBeNull();
  });

  it("treats an unrecognised provider as local rather than spending money", () => {
    expect(
      resolveQaProvider({ TTS_QA_PROVIDER: "whisper-typo" } as NodeJS.ProcessEnv)
    ).toBe("local");
  });

  it("turns QA off when TTS_QA_PROVIDER=off", () => {
    expect(resolveQaProvider({ TTS_QA_PROVIDER: "off" } as NodeJS.ProcessEnv)).toBeNull();
  });

  it("stays off when the kill switch is set, even with a key", () => {
    expect(qaExplicitlyDisabled({ TTS_SECTION_QA_ENABLED: "0" } as NodeJS.ProcessEnv)).toBe(
      true
    );
    expect(
      resolveQaProvider({
        TTS_QA_PROVIDER: "deepgram",
        OPENROUTER_API_KEY: "sk-or-test",
        TTS_SECTION_QA: "1",
        TTS_SECTION_QA_ENABLED: "0",
      } as NodeJS.ProcessEnv)
    ).toBeNull();
  });
});

/** MPEG2 Layer III, 48 kbps, 24 kHz, 144 bytes, no padding. Same layout as Edge. */
function edgeLikeMp3(frames: number): Buffer {
  const frame = Buffer.alloc(144);
  frame[0] = 0xff;
  frame[1] = 0xf3;
  frame[2] = 0x64;
  frame[3] = 0xc4;
  return Buffer.concat(Array.from({ length: frames }, () => Buffer.from(frame)));
}

describe("audioDurationSeconds", () => {
  it("reads an Edge-shaped mp3 from the frame headers", () => {
    const frames = 3631;
    const audio = edgeLikeMp3(frames);
    const duration = audioDurationSeconds(audio);
    expect(duration).toBeCloseTo((frames * 576) / 24000, 5);
  });

  it("reads a wav from the header", () => {
    const data = Buffer.alloc(24000 * 2);
    const header = Buffer.alloc(44);
    header.write("RIFF", 0);
    header.writeUInt32LE(36 + data.length, 4);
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
    header.writeUInt32LE(data.length, 40);
    expect(audioDurationSeconds(Buffer.concat([header, data]))).toBeCloseTo(1, 5);
  });

  it("walks a full-length section without blocking", () => {
    const audio = edgeLikeMp3(3631);
    const started = Date.now();
    for (let i = 0; i < 8; i++) audioDurationSeconds(audio);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("returns null for a buffer that is not audio", () => {
    expect(audioDurationSeconds(Buffer.from("section-audio"))).toBeNull();
  });
});

function listen(
  onRequest: (close: { at: () => number }) => void
): Promise<{ server: Server; base: string; closedAt: () => number }> {
  let closedAt = 0;
  const server = createServer((req, res) => {
    req.on("close", () => {
      closedAt = Date.now();
    });
    onRequest({ at: () => closedAt });
    res.writeHead(200, { "content-type": "application/json" });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({
        server,
        base: `http://127.0.0.1:${port}/api/v1`,
        closedAt: () => closedAt,
      });
    });
  });
}

describe("settleSectionTake duration", () => {
  it("checks opening durations and sends only index 2 to local Whisper", async () => {
    const durationSec = audioDurationSeconds(edgeLikeMp3(300));
    const transcribe = vi.spyOn(localWhisper, "transcribeWithLocalWhisper").mockResolvedValue({
      ok: true,
      text: NEIGHBOURS,
      audioSec: durationSec,
      sttSec: 0,
      model: null,
    });
    const replacement = { audio: edgeLikeMp3(300), contentType: "audio/mpeg", durationSec };
    const synthesize = vi.fn(async () => replacement);
    const third = edgeLikeMp3(300);
    try {
      for (const [index, audio] of [edgeLikeMp3(50), Buffer.alloc(4096), third].entries()) {
        const settled = await runInsideCpuTask(() => settleSectionTake({
          jobId: "job-opening-whisper",
          index,
          sourceText: NEIGHBOURS,
          first: { audio, contentType: "audio/mpeg", durationSec: audioDurationSeconds(audio) },
          synthesize,
          rate: { chars: 0, seconds: 0 },
          env: { TTS_QA_PROVIDER: "local" } as NodeJS.ProcessEnv,
        }));
        expect(settled.audio).toBe(index === 2 ? third : replacement.audio);
        expect(settled.durationSec).toBeCloseTo(durationSec!);
      }
      expect(transcribe.mock.calls.map(([audio]) => audio)).toEqual([third]);
      expect(synthesize).toHaveBeenCalledTimes(2);
    } finally {
      transcribe.mockRestore();
    }
  });

  it("keeps a matching transcript and reports duration inside the same wait", async () => {
    const frames = 200;
    const audio = edgeLikeMp3(frames);
    const source = "the harbor was quiet after the rain";
    const { server, base } = await listen(() => {});
    server.removeAllListeners("request");
    server.on("request", (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ text: source }));
    });
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg) => {
      logs.push(String(msg));
    });
    const started = Date.now();
    const result = await settleSectionTake({
      jobId: "job-duration",
      index: 1,
      sourceText: source,
      first: { audio, contentType: "audio/mpeg" },
      synthesize: async () => null,
      rate: { chars: 0, seconds: 0 },
      env: {
        TTS_QA_PROVIDER: "deepgram",
        OPENROUTER_API_KEY: "sk-or-test",
        TTS_SECTION_QA: "1",
        OPENROUTER_BASE_URL: base,
      } as NodeJS.ProcessEnv,
    });
    const elapsed = Date.now() - started;
    vi.restoreAllMocks();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(result.durationSec).toBeCloseTo((frames * 576) / 24000, 5);
    expect(elapsed).toBeLessThan(3_000);
    expect(logs.some((line) => /action=keep/.test(line) && /ms=\d+/.test(line))).toBe(true);
  });

  it("keeps hosted transcript QA off the opening section 0 path", async () => {
    const audio = edgeLikeMp3(300);
    const synthesize = vi.fn(async () => null);
    const fetchSpy = vi.fn(async () => new Response("unexpected"));
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const result = await settleSectionTake({
        jobId: "job-opening-off-critical-path",
        index: 0,
        sourceText: NEIGHBOURS,
        first: { audio, contentType: "audio/mpeg", durationSec: audioDurationSeconds(audio) },
        synthesize,
        rate: { chars: 0, seconds: 0 },
        env: {
          TTS_QA_PROVIDER: "deepgram",
          OPENROUTER_API_KEY: "sk-or-test",
          TTS_SECTION_QA: "1",
        } as NodeJS.ProcessEnv,
      });
      expect(result.audio).toBe(audio);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(synthesize).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("settleSectionTake budget", () => {
  it("bounds a hung regeneration and keeps the judged original", async () => {
    const { server, base } = await listen(() => {});
    server.removeAllListeners("request");
    server.on("request", (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ text: "wrong words" }));
    });
    const synthesize = vi.fn((text: string, remainingMs: number) => {
      expect(text).toBe(NEIGHBOURS);
      expect(remainingMs).toBeGreaterThan(0);
      return new Promise<null>(() => {});
    });
    const audio = Buffer.from("original-audio");
    const started = Date.now();
    try {
      const result = await settleSectionTake({
        jobId: "job-regen-budget", index: 2,
        sourceText: NEIGHBOURS,
        first: { audio, contentType: "audio/mpeg" }, synthesize,
        regenerationBudgetMs: 2_000,
        rate: { chars: 0, seconds: 0 },
        env: { TTS_QA_PROVIDER: "deepgram", OPENROUTER_API_KEY: "sk-or-test", TTS_SECTION_QA: "1", OPENROUTER_BASE_URL: base } as NodeJS.ProcessEnv,
      });
      expect(result.audio).toBe(audio);
      expect(synthesize).toHaveBeenCalledTimes(1);
      expect(synthesize.mock.calls[0]![1]).toBeLessThan(2_000);
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("limits regeneration to three calls and keeps the better take if assembly fails", async () => {
    const { server, base } = await listen(() => {});
    let transcripts = 0;
    const source = "Alpha bravo charlie delta echo foxtrot. Golf hotel india juliet kilo lima.";
    server.removeAllListeners("request");
    server.on("request", (_req, res) => {
      transcripts += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ text: transcripts === 1 ? "wrong" : "Alpha bravo charlie delta echo foxtrot." }));
    });
    const second = Buffer.from("better-take");
    const synthesize = vi.fn(async () => ({ audio: second, contentType: "audio/mpeg" }));
    try {
      const result = await settleSectionTake({
        jobId: "job-regen-limit", index: 2, sourceText: source,
        first: { audio: Buffer.from("original"), contentType: "audio/mpeg" },
        synthesize, rate: { chars: 0, seconds: 0 },
        env: { TTS_QA_PROVIDER: "deepgram", OPENROUTER_API_KEY: "sk-or-test", TTS_SECTION_QA: "1",
          OPENROUTER_BASE_URL: base, FFMPEG_PATH: "missing-ffmpeg-for-qa-test" } as NodeJS.ProcessEnv,
      });
      expect(synthesize).toHaveBeenCalledTimes(3);
      expect(result.audio).toBe(second);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps the audio when the transcript does not return within the budget", async () => {
    let openedAt = 0;
    const { server, base, closedAt } = await listen(() => {
      openedAt = openedAt || Date.now();
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const audio = Buffer.from("section-audio");
    const started = Date.now();
    const result = await settleSectionTake({
      jobId: "job-budget",
      index: 3,
      sourceText: "the harbor was quiet after the rain",
      first: { audio, contentType: "audio/mpeg" },
      synthesize: async () => null,
      rate: { chars: 0, seconds: 0 },
      env: {
        TTS_QA_PROVIDER: "deepgram",
        OPENROUTER_API_KEY: "sk-or-test",
        TTS_SECTION_QA: "1",
        TTS_QA_BUDGET_MS: "200",
        OPENROUTER_BASE_URL: base,
      } as NodeJS.ProcessEnv,
    });
    const elapsed = Date.now() - started;
    const opened = warn.mock.calls.some((call) => String(call[0]).includes("action=open"));
    warn.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(result.audio).toBe(audio);
    expect(opened).toBe(true);
    expect(elapsed).toBeLessThan(3_000);
    expect(closedAt() - openedAt).toBeLessThan(700);
  });

  it("aborts the socket on the wall clock while the main thread is blocked", async () => {
    const { Worker } = await import("node:worker_threads");
    const serverWorker = new Worker(
      `
        const { parentPort } = require("node:worker_threads");
        const { createServer } = require("node:http");
        const server = createServer((req, res) => {
          const opened = Date.now();
          parentPort.postMessage({ openedOnly: opened });
          req.socket.on("close", () => parentPort.postMessage({ opened, closed: Date.now() }));
          req.resume();
          res.writeHead(200, { "content-type": "application/json" });
        });
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          parentPort.postMessage({ port: address.port });
        });
      `,
      { eval: true }
    );
    const port = await new Promise<number>((resolve) => {
      serverWorker.once("message", (msg: { port: number }) => resolve(msg.port));
    });
    const closed = new Promise<{ opened: number; closed: number }>((resolve) => {
      serverWorker.on("message", (msg: { opened?: number; closed?: number }) => {
        if (msg.closed) resolve({ opened: msg.opened!, closed: msg.closed });
      });
    });
    const opened = new Promise<void>((resolve) => {
      const onMsg = (msg: { openedOnly?: number }) => {
        if (msg.openedOnly) {
          serverWorker.off("message", onMsg);
          resolve();
        }
      };
      serverWorker.on("message", onMsg);
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const pending = settleSectionTake({
      jobId: "job-blocked",
      index: 4,
      sourceText: "the harbor was quiet after the rain",
      first: { audio: Buffer.from("section-audio"), contentType: "audio/mpeg" },
      synthesize: async () => null,
      rate: { chars: 0, seconds: 0 },
      env: {
        TTS_QA_PROVIDER: "deepgram",
        OPENROUTER_API_KEY: "sk-or-test",
        TTS_SECTION_QA: "1",
        TTS_QA_BUDGET_MS: "500",
        OPENROUTER_BASE_URL: `http://127.0.0.1:${port}/api/v1`,
      } as NodeJS.ProcessEnv,
    });
    await Promise.race([
      opened,
      new Promise((resolve) => setTimeout(resolve, 1_000)),
    ]);
    spawnSync(process.execPath, ["-e", "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700)"]);
    const timing = await Promise.race([
      closed,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 500)),
    ]);
    await pending;
    vi.restoreAllMocks();
    await serverWorker.terminate();
    expect(timing).not.toBeNull();
    expect(timing!.closed - timing!.opened).toBeLessThan(900);
  });
});

describe("settleSectionTake without a provider", () => {
  it("logs one skip line and keeps the audio", async () => {
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((msg) => {
      logs.push(String(msg));
    });
    const audio = Buffer.from("not-audio");
    const opts = {
      sourceText: "the harbor was quiet",
      first: { audio, contentType: "audio/mpeg" },
      synthesize: async () => null,
      rate: { chars: 0, seconds: 0 },
      env: { TTS_QA_PROVIDER: "deepgram" } as NodeJS.ProcessEnv,
    };
    const first = await settleSectionTake({ ...opts, jobId: "job-no-provider", index: 0 });
    const second = await settleSectionTake({ ...opts, jobId: "job-no-provider", index: 1 });
    spy.mockRestore();
    expect(first.audio).toBe(audio);
    expect(second.audio).toBe(audio);
    const skipped = logs.filter((line) => line.includes("qa skipped:"));
    expect(skipped).toEqual(["[Job job-no-provider] qa skipped: deepgram needs OPENROUTER_API_KEY"]);
  });

  it("logs one disabled line when the kill switch is set", async () => {
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((msg) => {
      logs.push(String(msg));
    });
    const audio = Buffer.from("not-audio");
    const first = await settleSectionTake({
      jobId: "job-disabled",
      index: 0,
      sourceText: "the harbor was quiet",
      first: { audio, contentType: "audio/mpeg" },
      synthesize: async () => null,
      rate: { chars: 0, seconds: 0 },
      env: {
        OPENROUTER_API_KEY: "sk-or-test",
        TTS_SECTION_QA_ENABLED: "0",
      } as NodeJS.ProcessEnv,
    });
    const second = await settleSectionTake({
      jobId: "job-disabled",
      index: 1,
      sourceText: "the harbor was quiet",
      first: { audio, contentType: "audio/mpeg" },
      synthesize: async () => null,
      rate: { chars: 0, seconds: 0 },
      env: {
        OPENROUTER_API_KEY: "sk-or-test",
        TTS_SECTION_QA_ENABLED: "0",
      } as NodeJS.ProcessEnv,
    });
    spy.mockRestore();
    expect(first.audio).toBe(audio);
    expect(second.audio).toBe(audio);
    expect(logs.filter((line) => line.includes("qa skipped: disabled"))).toEqual([
      "[Job job-disabled] qa skipped: disabled",
    ]);
    expect(logs.some((line) => line.includes("no provider"))).toBe(false);
  });
});

describe("local Whisper budget", () => {
  it("scales with the audio length instead of a flat 5s", () => {
    // A 227s section took ~6s of wall clock on 4 vCPU; a flat 5s cap would
    // have failed it. The budget now tracks the audio.
    expect(localWhisperWaitMs(227, {} as NodeJS.ProcessEnv)).toBeGreaterThan(5_000);
    expect(localWhisperWaitMs(132, {} as NodeJS.ProcessEnv)).toBeGreaterThan(5_000);
  });

  it("keeps a floor so a tiny section still has time to start Python", () => {
    expect(localWhisperWaitMs(2, {} as NodeJS.ProcessEnv)).toBeGreaterThanOrEqual(
      LOCAL_WHISPER_WAIT_FLOOR_MS
    );
  });

  it("is capped so one bad section cannot hold the book", () => {
    expect(localWhisperWaitMs(99_999, {} as NodeJS.ProcessEnv)).toBeLessThanOrEqual(
      LOCAL_WHISPER_WAIT_CEILING_MS
    );
  });

  it("honours an explicit override", () => {
    expect(
      localWhisperWaitMs(100, { TTS_QA_WHISPER_BUDGET_MS: "12345" } as NodeJS.ProcessEnv)
    ).toBe(12_345);
  });

  it("assumes a full section when the duration cannot be read", () => {
    expect(localWhisperWaitMs(null, {} as NodeJS.ProcessEnv)).toBeGreaterThan(0);
  });
});

describe("local sidecar", () => {
  it("is available in this checkout", () => {
    expect(localWhisperAvailable({} as NodeJS.ProcessEnv)).toBe(true);
  });

  it("reports a missing script instead of throwing", async () => {
    const result = await transcribeWithLocalWhisper(
      Buffer.from("not audio"),
      { TTS_QA_WHISPER_SCRIPT: "/nonexistent/whisper-qa.py" } as NodeJS.ProcessEnv,
      1_000
    );
    expect(result.ok).toBe(false);
  });

  it("reports undecodable audio instead of throwing", async () => {
    const result = await transcribeWithLocalWhisper(
      Buffer.from("definitely not audio"),
      {} as NodeJS.ProcessEnv,
      20_000
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.length).toBeGreaterThan(0);
  });
});

describe("settleTakeWithoutTranscript", () => {
  const text = `${"The harbor was quiet after the rain. ".repeat(12)}They left at dawn.`;

  it("retries once when the take is far shorter than the text", async () => {
    let calls = 0;
    const result = await settleTakeWithoutTranscript({
      jobId: "duration-short",
      index: 3,
      sourceText: text,
      first: { audio: Buffer.alloc(2000, 1), contentType: "audio/wav", durationSec: 1 },
      rate: { chars: 0, seconds: 0 },
      why: "kokoro",
      synthesize: async () => {
        calls += 1;
        return { audio: Buffer.alloc(2000, 2), contentType: "audio/wav", durationSec: 30 };
      },
    });
    expect(calls).toBe(1);
    expect(result.durationSec).toBe(30);
  });

  it("does not synthesize again when the duration matches", async () => {
    let calls = 0;
    const result = await settleTakeWithoutTranscript({
      jobId: "duration-ok",
      index: 0,
      sourceText: text,
      first: { audio: Buffer.alloc(2000, 3), contentType: "audio/wav", durationSec: 30 },
      rate: { chars: 0, seconds: 0 },
      why: "omnivoice",
      synthesize: async () => {
        calls += 1;
        return null;
      },
    });
    expect(calls).toBe(0);
    expect(result.durationSec).toBe(30);
  });

  it("retries a truncated clone take and keeps the first if the second is also short", async () => {
    let calls = 0;
    const result = await settleTakeWithoutTranscript({
      jobId: "truncated",
      index: 1,
      sourceText: text,
      first: { audio: Buffer.alloc(2000, 4), contentType: "audio/mpeg", durationSec: 30 },
      rate: { chars: 0, seconds: 0 },
      why: "omnivoice",
      truncated: () => true,
      synthesize: async () => {
        calls += 1;
        return { audio: Buffer.alloc(2000, 5), contentType: "audio/mpeg", durationSec: 30 };
      },
    });
    expect(calls).toBe(1);
    expect(result.audio[10]).toBe(4);
  });

  it("keeps a long take and retries a short one", async () => {
    const long = { audio: Buffer.alloc(2000, 6), contentType: "audio/mpeg", durationSec: 84 };
    let longCalls = 0;
    const kept = await settleTakeWithoutTranscript({
      jobId: "duration-long",
      index: 0,
      sourceText: text,
      first: long,
      rate: { chars: 0, seconds: 0 },
      why: "omnivoice",
      synthesize: async () => {
        longCalls += 1;
        return null;
      },
    });
    expect(longCalls).toBe(0);
    expect(kept.durationSec).toBe(84);
  });

  it("still retries an OmniVoice take that is far too short", async () => {
    let calls = 0;
    const result = await settleTakeWithoutTranscript({
      jobId: "duration-short-omnivoice",
      index: 2,
      sourceText: text,
      first: { audio: Buffer.alloc(2000, 8), contentType: "audio/mpeg", durationSec: 1 },
      rate: { chars: 0, seconds: 0 },
      why: "omnivoice",
      synthesize: async () => {
        calls += 1;
        return { audio: Buffer.alloc(2000, 9), contentType: "audio/mpeg", durationSec: 30 };
      },
    });
    expect(calls).toBe(1);
    expect(result.durationSec).toBe(30);
  });

  it("calibrates speech rate on section 0 when two fast takes agree so section 1 does not retake", async () => {
    const rate = { chars: 0, seconds: 0 };
    // ~460 chars at ~20 chars/sec = 23s (faster than default 14 chars/sec by >25%)
    let calls0 = 0;
    const sec0 = await settleTakeWithoutTranscript({
      jobId: "fast-speaker-calibrate",
      index: 0,
      sourceText: text,
      first: { audio: Buffer.alloc(2000, 10), contentType: "audio/mpeg", durationSec: 23 },
      rate,
      why: "omnivoice",
      synthesize: async () => {
        calls0 += 1;
        return { audio: Buffer.alloc(2000, 11), contentType: "audio/mpeg", durationSec: 23.4 };
      },
    });
    expect(calls0).toBe(1);
    expect(sec0.durationSec).toBe(23);
    expect(rate.chars).toBeGreaterThan(0);
    expect(rate.seconds).toBe(23);

    let calls1 = 0;
    const sec1 = await settleTakeWithoutTranscript({
      jobId: "fast-speaker-calibrate",
      index: 1,
      sourceText: text,
      first: { audio: Buffer.alloc(2000, 12), contentType: "audio/mpeg", durationSec: 22.8 },
      rate,
      why: "omnivoice",
      synthesize: async () => {
        calls1 += 1;
        return { audio: Buffer.alloc(2000, 13), contentType: "audio/mpeg", durationSec: 23 };
      },
    });
    expect(calls1).toBe(0);
    expect(sec1.durationSec).toBe(22.8);
  });

  it("skips section 0 retake when speech rate is seeded from a fast clone reference", async () => {
    const rate = { chars: 0, seconds: 0 };
    const refTranscript = "The harbor was quiet after the rain and the boats rested against the wooden pier until morning light broke across the water.";
    const seeded = seedSpeechRateFromReference(rate, refTranscript, 6.0, 1.0);
    expect(seeded).toBe(true);

    let calls = 0;
    const sec0 = await settleTakeWithoutTranscript({
      jobId: "fast-speaker-seeded",
      index: 0,
      sourceText: text,
      first: { audio: Buffer.alloc(2000, 14), contentType: "audio/mpeg", durationSec: 23 },
      rate,
      why: "omnivoice",
      synthesize: async () => {
        calls += 1;
        return { audio: Buffer.alloc(2000, 15), contentType: "audio/mpeg", durationSec: 23 };
      },
    });
    expect(calls).toBe(0);
    expect(sec0.durationSec).toBe(23);

    // Must not overwrite an already-populated rate.
    expect(seedSpeechRateFromReference(rate, refTranscript, 12.0, 1.0)).toBe(false);
  });
});
