/**
 * The Kokoro L4 handoff, end to end through the real tick.
 *
 * These drive `processTakehomeTick` with the CPU adapter faked (as the pool
 * tests do) and the L4's HTTP endpoint faked, so eligibility, the cutover,
 * the fallback, and the section order all run for real. The GPU adapter is
 * not mocked: it is the production one, posting to `KOKORO_GPU_URL`.
 */

import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  USER_A,
  createFakeProvider,
  fakeMp3,
  jobRow,
  resetDatabase,
  seedJob,
  seedUpload,
} from "@/test/harness";
import { KOKORO_PRONUNCIATION_ID } from "@/lib/tts/kokoro-pronunciation";
import { resetKokoroLocalOpenerForTests } from "@/lib/tts/kokoro-local-opener";
import {
  enterKokoroGpuBook,
  kokoroGpuLaneBudget,
  leaveKokoroGpuBook,
  releaseKokoroGpuFleetSlot,
  resetKokoroGpuFleetSlotsForTests,
  resetKokoroGpuSpeakFlightsForTests,
  tryAcquireKokoroGpuFleetSlot,
} from "@/lib/tts/providers/kokoro-gpu";
import {
  joinKokoroGpuWarm,
  kokoroGpuWarmReady,
  resetKokoroGpuWarmForTests,
} from "@/lib/tts/kokoro-gpu-warm";
import { downloadFile, fileExists } from "@/lib/storage";
import * as storage from "@/lib/storage";
import { resetRemoteLayerForTests } from "@/lib/remote/layer";
import { execute } from "@/lib/turso";

/** Fresh id per case. A late tick from the previous case must not halt this one. */
let JOB_ID = "dddddddd-0000-4000-8000-0000000000aa";
const GPU_URL = "https://acme--echomancer-sowell-gpuspeaker.modal.run";

/** Multi-section book used by the L4 handoff cases. */
const BOOK_TEXT = Array.from({ length: 6 }, (_, i) =>
  `Chapter ${i + 1}. ${"The harbor was quiet after the rain. ".repeat(150)}`
).join("\n\n");

/** Short book: still L4-eligible when the endpoint is configured. */
const SHORT_BOOK_TEXT = "The harbor was quiet after the rain. ".repeat(40);

/** A real 16-bit mono WAV, so the silence guard and the duration read work. */
function toneWav(seconds = 0.6, rate = 16_000): Buffer {
  const samples = Math.floor(rate * seconds);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    const value = Math.sin((2 * Math.PI * 440 * i) / rate) * 0.2;
    data.writeInt16LE(Math.max(-32767, Math.min(32767, value * 32767)), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

async function seedKokoroJob(opts?: {
  id?: string;
  provider?: "drew" | "heart" | "arthur" | "sowell";
  providerVoiceId?: string;
  model?: string;
  text?: string;
}): Promise<void> {
  const id = opts?.id ?? JOB_ID;
  const provider = opts?.provider ?? "drew";
  const providerVoiceId = opts?.providerVoiceId ?? provider;
  const model = opts?.model ?? `kokoro/${providerVoiceId}`;
  const pdfPath = await seedUpload({ id, userId: USER_A, text: opts?.text ?? BOOK_TEXT });
  await seedJob({
    id,
    userId: USER_A,
    pdfStoragePath: pdfPath,
    ttsProvider: provider,
    catalogVoiceId: provider,
    providerVoiceId,
    model,
  });
}

async function installCpuAdapter(
  providerId: "drew" | "heart" | "arthur" | "sowell" = "drew",
  delayMs = 0
) {
  const providers = await import("@/lib/tts/providers");
  const fake = createFakeProvider(async () => {
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    return { audio: fakeMp3(), contentType: "audio/mpeg" };
  });
  fake.id = providerId;
  vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(fake);
  return fake;
}

async function stubConcat() {
  const concat = await import("@/lib/tts/concat-audio");
  return vi
    .spyOn(concat, "materializeFullAudiobook")
    .mockImplementation(async (jobId, _segments, _total, opts) => {
      const path = `audiobooks/${jobId}/full.mp3`;
      await opts?.onDryUploaded?.(path);
      return path;
    });
}

function segmentsOf(row: { segments_json?: string | null } | null | undefined) {
  return (JSON.parse(String(row?.segments_json || "[]")) as Array<{
    index: number;
    status: string;
    durationSeconds?: number;
  }>).sort((a, b) => a.index - b.index);
}

/**
 * Drop only the lease this tick holds. Tests reuse one job id, and a late
 * GPU callback from the previous case must not cancel the next case's row.
 */
async function cancelHeldLease(jobId: string, leaseToken: string): Promise<void> {
  await execute(
    `UPDATE jobs SET status = 'cancelled', processing_lease_token = NULL,
       lease_expires_at = NULL
     WHERE id = ? AND processing_lease_token = ?`,
    [jobId, leaseToken]
  );
}

async function heldLeaseToken(jobId: string): Promise<string> {
  const token = (await jobRow(jobId))?.processing_lease_token;
  if (typeof token !== "string" || token.length === 0) {
    throw new Error(`job ${jobId} has no processing lease`);
  }
  return token;
}

beforeEach(async () => {
  vi.restoreAllMocks();
  // The fake L4 returns WAV takes, so without this stub the worker spawns
  // ffmpeg to fast-encode every section (49 per book, twice in the cache
  // case). These cases assert L4 eligibility, cutover, fallback, and cache
  // identity — never the encoded bytes, which
  // `kokoro-fast-encode.test.ts` covers against real ffmpeg. Returning
  // MP3-shaped bytes keeps the publish and cache paths running for real.
  const kokoroFastEncode = await import("@/lib/tts/kokoro-fast-encode");
  vi.spyOn(kokoroFastEncode, "encodeKokoroWavFast").mockImplementation(async () =>
    fakeMp3()
  );
  JOB_ID = randomUUID();
  await resetDatabase();
  process.env.TTS_SECTION_QA_ENABLED = "0";
  delete process.env.TTS_SECTIONS_PER_TICK;
  delete process.env.SOWELL_BOOK_LANES;
  delete process.env.SOWELL_MAX_CONTAINERS;
  delete process.env.KOKORO_RUNTIME;
  delete process.env.TTS_LIVE_JOIN;
  delete process.env.TTS_SECTION_MASTER;
  delete process.env.WORKER;
  delete process.env.KOKORO_ISOLATE_IO;
  process.env.KOKORO_GPU_URL = GPU_URL;
  process.env.KOKORO_GPU_TOKEN = "gpu-token";
  delete process.env.KOKORO_GPU;
  delete process.env.KOKORO_LOCAL_OPENER_URL;
  delete process.env.DREW_PROSODY_RULES;
  delete process.env.DREW_ONNX_PROSODY_G;
  delete process.env.ARTHUR_PROSODY_RULES;
  resetKokoroLocalOpenerForTests();
  resetRemoteLayerForTests();
  resetKokoroGpuFleetSlotsForTests();
  resetKokoroGpuSpeakFlightsForTests();
  resetKokoroGpuWarmForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.TTS_SECTION_QA_ENABLED;
  delete process.env.TTS_SECTIONS_PER_TICK;
  delete process.env.SOWELL_BOOK_LANES;
  delete process.env.SOWELL_MAX_CONTAINERS;
  delete process.env.KOKORO_RUNTIME;
  delete process.env.TTS_LIVE_JOIN;
  delete process.env.TTS_SECTION_MASTER;
  delete process.env.WORKER;
  delete process.env.KOKORO_ISOLATE_IO;
  delete process.env.KOKORO_GPU_URL;
  delete process.env.KOKORO_GPU_TOKEN;
  delete process.env.KOKORO_GPU;
  delete process.env.KOKORO_GPU_MAX_CONTAINERS;
  delete process.env.KOKORO_LOCAL_OPENER_URL;
  delete process.env.DREW_PROSODY_RULES;
  delete process.env.DREW_ONNX_PROSODY_G;
  delete process.env.ARTHUR_PROSODY_RULES;
  delete process.env.TTS_SECTION_CACHE;
  resetKokoroLocalOpenerForTests();
  resetRemoteLayerForTests();
  resetKokoroGpuFleetSlotsForTests();
  resetKokoroGpuSpeakFlightsForTests();
  resetKokoroGpuWarmForTests();
});

function pinOnnx(): void {
  process.env.KOKORO_RUNTIME = "onnx";
}

function abortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

async function honorAbort<T>(
  signal: AbortSignal | null | undefined,
  work: Promise<T>
): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) throw abortError();
  return await Promise.race([
    work,
    new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(abortError()), { once: true });
    }),
  ]);
}

/** A faked L4 endpoint. Section 0 is the first POST; there is no warm probe. */
function gpuFetch(opts: {
  holdWarm?: Promise<void>;
  render?: (body: {
    text?: string;
    sectionIndex?: number;
    voice?: string;
    speed?: number;
  }) => Response | Promise<Response>;
} = {}) {
  const gpuCalls: Array<{
    warm: boolean;
    sectionIndex?: number;
    text?: string;
    voice?: string;
    speed?: number;
  }> = [];
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    if (String(url) !== GPU_URL) throw new Error(`unexpected ${String(url)}`);
    const signal = init?.signal ?? undefined;
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      warm?: boolean;
      text?: string;
      sectionIndex?: number;
      voice?: string;
      speed?: number;
    };
    if (body.warm === true) {
      gpuCalls.push({ warm: true });
      if (opts.holdWarm) await opts.holdWarm;
      return Response.json({ ok: true, state: "warm", device: "cuda" });
    }
    gpuCalls.push({
      warm: false,
      sectionIndex: body.sectionIndex,
      text: body.text,
      voice: body.voice,
      speed: body.speed,
    });
    const rendered = Promise.resolve().then(() => {
      if (opts.render) return opts.render(body);
      const voice = body.voice ?? "am_sowell";
      const speed = voice === "drew" ? String(Math.round((body.speed ?? 1) * 0.88 * 1000) / 1000) : "1.0";
      return new Response(new Uint8Array(toneWav()), {
        status: 200,
        headers: {
          "content-type": "audio/wav",
          "x-sowell-infer-ms": "1800",
          "x-sowell-audio-ms": "18000",
          "x-sowell-init": "0",
          "x-kokoro-voice": voice,
          "x-kokoro-speed": speed,
          "x-kokoro-runtime": "torch",
          "x-kokoro-engine": "gpu",
          // The container names the lexicon its phonemes came from. A take
          // without it is not stored, on either fleet.
          "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          ...(voice === "drew"
            ? { "x-kokoro-prosody": "G" }
            : voice === "arthur" && process.env.ARTHUR_PROSODY_RULES === "1"
              ? { "x-kokoro-prosody": "G" }
              : {}),
          ...(voice === "arthur"
            ? {
                ...(process.env.ARTHUR_PROSODY_RULES === "1"
                  ? {}
                  : { "x-kokoro-arthur-prosody": "track8p" }),
                "x-kokoro-arthur-weights": "kokoro-v1_0-denoised",
              }
            : {}),
        },
      });
    });
    return honorAbort(signal, rendered);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, gpuCalls };
}


describe("Kokoro L4 handoff through the real tick", () => {
  it("renders sections 0 and later on a warm L4", async () => {
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch();

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const row = await jobRow(JOB_ID);
    const total = Number(row?.total_sections ?? 0);
    expect(total).toBeGreaterThan(4);
    expect(segmentsOf(row)).toHaveLength(total);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);

    const gpuSections = gpuCalls
      .filter((call) => !call.warm)
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    expect(gpuSections).toContain(0);
    expect(gpuSections).toContain(1);
    expect(gpuSections.length).toBe(total);
    expect(new Set(gpuSections).size).toBe(gpuSections.length);
    expect(cpu.calls).toHaveLength(0);
  });

  it("rescues a cold CPU opener on the L4 and ignores the late CPU result", async () => {
    pinOnnx();
    process.env.SOWELL_BOOK_LANES = "1";
    await seedKokoroJob();
    await stubConcat();
    let releaseCpu0!: () => void;
    const cpu0Held = new Promise<void>((resolve) => {
      releaseCpu0 = resolve;
    });
    const providers = await import("@/lib/tts/providers");
    const cpu = createFakeProvider(async (_input, index) => {
      if (index === 0) await cpu0Held;
      return { audio: fakeMp3(), contentType: "audio/mpeg" };
    });
    cpu.id = "drew";
    vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(cpu);
    let releaseWarm!: () => void;
    const warmHeld = new Promise<void>((resolve) => {
      releaseWarm = resolve;
    });
    const { gpuCalls } = gpuFetch({ holdWarm: warmHeld });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    // Section 0 reaches the warm CPU fleet without waiting for the cold
    // GPU allocation, while the {warm:true} POST stays open in the
    // background and no section is posted to the L4 yet.
    await vi.waitFor(() => {
      expect(cpu.calls).toHaveLength(1);
    });
    expect(gpuCalls.filter((call) => call.warm)).toHaveLength(1);
    expect(gpuCalls.filter((call) => !call.warm)).toHaveLength(0);

    releaseWarm();
    await vi.waitFor(() => expect(gpuCalls.some(c => c.sectionIndex === 0)).toBe(true));
    await tick;
    expect(cpu.calls[0]?.signal?.aborted).toBe(true);
    releaseCpu0();

    const row = await jobRow(JOB_ID);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    const gpuSections = gpuCalls
      .filter((call) => !call.warm)
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    expect(gpuSections[0]).toBe(0);
    expect(cpu.calls).toHaveLength(1);
  });

  it("keeps a confirmed book on the L4 through a cold reply", async () => {
    await seedKokoroJob({ text: SHORT_BOOK_TEXT });
    const cpu = await installCpuAdapter();
    await stubConcat();
    gpuFetch();

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, {
      sectionsPerTick: 1,
      deadlineMs: Date.now() + 60_000,
    });
    const confirmed = JSON.parse(
      String((await jobRow(JOB_ID))?.tts_options || "{}")
    ) as { kokoroGpuConfirmed?: boolean };
    expect(confirmed.kokoroGpuConfirmed).toBe(true);
    expect(segmentsOf(await jobRow(JOB_ID)).find((s) => s.index === 0)?.status).toBe(
      "ready"
    );

    const cpuBefore = cpu.calls.length;
    resetKokoroGpuWarmForTests();
    const cold = gpuFetch({
      render: () => new Response("cold", { status: 503 }),
    });
    await processTakehomeTick(JOB_ID, {
      sectionsPerTick: 1,
      deadlineMs: Date.now() + 60_000,
    }).catch(() => undefined);

    expect(cold.gpuCalls.some((call) => call.sectionIndex === 1)).toBe(true);
    expect(cpu.calls.length).toBe(cpuBefore);
    const coldSegments = segmentsOf(await jobRow(JOB_ID));
    expect(
      coldSegments.some(
        (section) =>
          section.index === 1 &&
          (section.status === "retry" || section.status === "failed")
      )
    ).toBe(false);
    const afterCold = JSON.parse(
      String((await jobRow(JOB_ID))?.tts_options || "{}")
    ) as { kokoroGpuConfirmed?: boolean };
    expect(afterCold.kokoroGpuConfirmed).toBe(true);

    resetKokoroGpuWarmForTests();
    const retry = gpuFetch();
    await processTakehomeTick(JOB_ID, {
      sectionsPerTick: 1,
      deadlineMs: Date.now() + 60_000,
    }).catch(() => undefined);
    expect(retry.gpuCalls.some((call) => call.sectionIndex === 1)).toBe(true);
    expect(cpu.calls.length).toBe(cpuBefore);
    expect(segmentsOf(await jobRow(JOB_ID)).find((s) => s.index === 1)?.status).toBe(
      "ready"
    );
  });

  it("posts a confirmed section to the L4 once per tick on persistent 503", async () => {
    await seedKokoroJob({ text: SHORT_BOOK_TEXT });
    const cpu = await installCpuAdapter();
    await stubConcat();
    gpuFetch();

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, {
      sectionsPerTick: 1,
      deadlineMs: Date.now() + 60_000,
    });
    const firstRow = await jobRow(JOB_ID);
    const total = Number(firstRow?.total_sections ?? 0);
    const ready = segmentsOf(firstRow).filter((section) => section.status === "ready").length;
    const unready = total - ready;
    expect(unready).toBeGreaterThan(0);

    const cpuBefore = cpu.calls.length;
    resetKokoroGpuWarmForTests();
    let coldPosts = 0;
    gpuFetch({
      render: () => {
        coldPosts += 1;
        return new Response("cold", { status: 503 });
      },
    });
    await processTakehomeTick(JOB_ID, {
      deadlineMs: Date.now() + 2_000,
    }).catch(() => undefined);

    expect(coldPosts).toBeGreaterThan(0);
    expect(coldPosts).toBe(unready);
    expect(cpu.calls.length).toBe(cpuBefore);
    const coldSegments = segmentsOf(await jobRow(JOB_ID));
    expect(
      coldSegments.some(
        (section) =>
          section.index > 0 &&
          (section.status === "retry" || section.status === "failed")
      )
    ).toBe(false);
  });

  it("keeps the L4 rescue alive when the losing CPU take hits a busy slot", async () => {
    pinOnnx();
    process.env.SOWELL_BOOK_LANES = "1";
    await seedKokoroJob({ text: SHORT_BOOK_TEXT });
    await stubConcat();
    const providers = await import("@/lib/tts/providers");
    const { ProviderSlotBusyError } = await import("@/lib/tts/provider-slots");
    const cpu = createFakeProvider(async () => {
      throw new ProviderSlotBusyError("drew");
    });
    cpu.id = "drew";
    vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(cpu);
    let releaseWarm!: () => void;
    const warmHeld = new Promise<void>((resolve) => {
      releaseWarm = resolve;
    });
    const { gpuCalls } = gpuFetch({ holdWarm: warmHeld });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, {
      sectionsPerTick: 1,
      deadlineMs: Date.now() + 60_000,
    });
    await vi.waitFor(() => expect(cpu.calls).toHaveLength(1));
    releaseWarm();
    await tick;

    expect(gpuCalls.some((call) => call.sectionIndex === 0)).toBe(true);
    const segments = segmentsOf(await jobRow(JOB_ID));
    expect(segments.find((section) => section.index === 0)?.status).toBe("ready");
    expect(
      segments.some(
        (section) => section.status === "retry" || section.status === "failed"
      )
    ).toBe(false);
  });

  it("never stores a losing CPU retake in the cache after the L4 wins", async () => {
    process.env.TTS_SECTION_CACHE = "1";
    process.env.SOWELL_BOOK_LANES = "1";
    try {
      pinOnnx();
      await seedKokoroJob({ text: SHORT_BOOK_TEXT });
      await stubConcat();
      const cpuBytes = fakeMp3(4096, 7);
      const providers = await import("@/lib/tts/providers");
      const cpu = createFakeProvider(async (_input, callIndex) => {
        if (callIndex === 0) {
          return {
            audio: fakeMp3(1024, 3),
            contentType: "audio/mpeg",
            durationHintSeconds: 0.1,
          };
        }
        return {
          audio: cpuBytes,
          contentType: "audio/mpeg",
          durationHintSeconds: 38,
        };
      });
      cpu.id = "drew";
      vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(cpu);
      let releaseWarm!: () => void;
      const warmHeld = new Promise<void>((resolve) => {
        releaseWarm = resolve;
      });
      gpuFetch({ holdWarm: warmHeld });

      let releaseLoserUpload!: () => void;
      let heldLoser = false;
      const loserHeld = new Promise<void>((resolve) => {
        releaseLoserUpload = resolve;
      });
      const cacheUploads: Array<{ name: string; body: Buffer; signal?: AbortSignal }> = [];
      const originalUpload = storage.uploadFile;
      vi.spyOn(storage, "uploadFile").mockImplementation(async (dir, name, body, type, opts) => {
        const buf = Buffer.isBuffer(body)
          ? body
          : body instanceof ArrayBuffer
            ? Buffer.from(body)
            : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
        if (dir === "tts-cache") {
          cacheUploads.push({ name, body: buf, signal: opts?.abortSignal });
        }
        // The old rewrite passed no signal. A winning deferred cache write
        // always carries the tick signal, so this gate only holds the loser.
        if (dir === "tts-cache" && buf.equals(cpuBytes) && !opts?.abortSignal && !heldLoser) {
          heldLoser = true;
          await loserHeld;
        }
        return originalUpload(dir, name, body, type, opts);
      });
      const abort = new AbortController();
      const { processTakehomeTick } = await import("@/lib/tts/process-job");
      const tick = processTakehomeTick(JOB_ID, {
        sectionsPerTick: 1,
        deadlineMs: Date.now() + 60_000,
        signal: abort.signal,
      });
      await vi.waitFor(() => expect(cpu.calls).toHaveLength(2));
      // Let the losing CPU take reach its cache rewrite before warm returns.
      await new Promise((resolve) => setTimeout(resolve, 50));
      releaseWarm();
      await tick;

      await vi.waitFor(() =>
        expect(cacheUploads.some((upload) => upload.signal != null)).toBe(true)
      );
      const winner = cacheUploads.find((upload) => upload.signal != null)!;
      const winnerBody = Buffer.from(winner.body);
      if (heldLoser) releaseLoserUpload();
      await new Promise((resolve) => setTimeout(resolve, 50));
      const cached = await downloadFile(`tts-cache/${winner.name}`);
      expect(cached.equals(winnerBody)).toBe(true);
      expect(
        cacheUploads.filter((upload) => upload.signal == null && upload.body.equals(cpuBytes))
      ).toHaveLength(0);
    } finally {
      delete process.env.TTS_SECTION_CACHE;
      delete process.env.SOWELL_BOOK_LANES;
      vi.restoreAllMocks();
    }
  });

  it("waits for the L4 rescue after the cold CPU take fails", async () => {
    pinOnnx();
    process.env.SOWELL_BOOK_LANES = "1";
    await seedKokoroJob({ text: SHORT_BOOK_TEXT });
    await stubConcat();
    const providers = await import("@/lib/tts/providers");
    const cpu = createFakeProvider(async () => {
      throw new Error("400 bad request");
    });
    cpu.id = "drew";
    vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(cpu);
    let releaseWarm!: () => void;
    const warmHeld = new Promise<void>((resolve) => {
      releaseWarm = resolve;
    });
    let releaseGpu!: () => void;
    const gpuHeld = new Promise<void>((resolve) => {
      releaseGpu = resolve;
    });
    const { gpuCalls } = gpuFetch({
      holdWarm: warmHeld,
      render: async (body) => {
        if ((body.sectionIndex ?? 0) === 0) await gpuHeld;
        return new Response(new Uint8Array(toneWav()), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-sowell-infer-ms": "1800",
            "x-kokoro-voice": "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "torch",
            "x-kokoro-engine": "gpu",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
            "x-kokoro-prosody": "G",
          },
        });
      },
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, {
      sectionsPerTick: 1,
      deadlineMs: Date.now() + 60_000,
    });
    await vi.waitFor(() => expect(cpu.calls).toHaveLength(1));
    releaseWarm();
    await vi.waitFor(() =>
      expect(gpuCalls.some((call) => call.sectionIndex === 0)).toBe(true)
    );
    releaseGpu();
    await tick;

    expect(gpuCalls.some((call) => call.sectionIndex === 0)).toBe(true);
    expect(cpu.calls).toHaveLength(1);
    const segments = segmentsOf(await jobRow(JOB_ID));
    expect(segments.find((s) => s.index === 0)?.status).toBe("ready");
    expect(
      segments.some(
        (section) => section.status === "retry" || section.status === "failed"
      )
    ).toBe(false);
  });

  it("does not write a failure for a cancelled cold race with a valid lease", async () => {
    pinOnnx();
    process.env.SOWELL_BOOK_LANES = "1";
    await seedKokoroJob({ text: SHORT_BOOK_TEXT });
    await stubConcat();
    const providers = await import("@/lib/tts/providers");
    let releaseCpu!: () => void;
    const cpuHeld = new Promise<void>((resolve) => {
      releaseCpu = resolve;
    });
    const cpu = createFakeProvider(async () => {
      await cpuHeld;
      return { audio: fakeMp3(), contentType: "audio/mpeg" };
    });
    cpu.id = "drew";
    vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(cpu);
    let releaseWarm!: () => void;
    const warmHeld = new Promise<void>((resolve) => {
      releaseWarm = resolve;
    });
    gpuFetch({ holdWarm: warmHeld });
    const abort = new AbortController();

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, {
      sectionsPerTick: 1,
      deadlineMs: Date.now() + 60_000,
      signal: abort.signal,
    });
    await vi.waitFor(() => expect(cpu.calls).toHaveLength(1));
    abort.abort();
    releaseCpu();
    releaseWarm();
    await tick.catch(() => undefined);

    const segments = segmentsOf(await jobRow(JOB_ID));
    expect(
      segments.some(
        (section) =>
          section.index === 0 &&
          (section.status === "retry" || section.status === "failed")
      )
    ).toBe(false);
  });

  it("sends section 0 straight to the L4 without a warm probe", async () => {
    await seedKokoroJob();
    const cpu = await installCpuAdapter("drew", 80);
    await stubConcat();
    let releaseSection0!: () => void;
    const section0Held = new Promise<void>((resolve) => {
      releaseSection0 = resolve;
    });
    const { gpuCalls } = gpuFetch({
      render: async (body) => {
        if ((body.sectionIndex ?? 0) === 0) await section0Held;
        return new Response(new Uint8Array(toneWav()), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-sowell-infer-ms": "1800",
            "x-kokoro-voice": "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "torch",
            "x-kokoro-engine": "gpu",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          "x-kokoro-prosody": "G",
          },
        });
      },
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    await vi.waitFor(() => {
      expect(gpuCalls.some((call) => call.sectionIndex === 0)).toBe(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(cpu.calls).toHaveLength(0);
    expect(gpuCalls.filter((call) => call.warm).length).toBeLessThanOrEqual(1);
    expect(gpuCalls.filter((call) => !call.warm).map((call) => call.sectionIndex)).toEqual([0]);
    releaseSection0();
    await tick;

    const row = await jobRow(JOB_ID);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    expect(gpuCalls.filter((call) => !call.warm).map((call) => call.sectionIndex)).toContain(0);
    expect(cpu.calls).toHaveLength(0);
  });

  it("holds later L4 sections until section 0 lands on a cold restore", async () => {
    pinOnnx();
    process.env.SOWELL_MAX_CONTAINERS = "16";
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    let releaseSection0!: () => void;
    const section0Held = new Promise<void>((resolve) => {
      releaseSection0 = resolve;
    });
    const { gpuCalls } = gpuFetch({
      render: async (body) => {
        if ((body.sectionIndex ?? 0) === 0) await section0Held;
        return new Response(new Uint8Array(toneWav()), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-sowell-infer-ms": "1800",
            "x-kokoro-voice": "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "torch",
            "x-kokoro-engine": "gpu",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          "x-kokoro-prosody": "G",
          },
        });
      },
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    await vi.waitFor(() => {
      expect(gpuCalls.some((call) => call.sectionIndex === 0)).toBe(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(cpu.calls).toHaveLength(0);
    expect(gpuCalls.filter((call) => call.warm).length).toBeLessThanOrEqual(1);
    expect(gpuCalls.filter((call) => (call.sectionIndex ?? 0) > 0)).toHaveLength(0);
    releaseSection0();
    await tick;

    const row = await jobRow(JOB_ID);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    expect(cpu.calls).toHaveLength(0);
  });

  it("lets an unconfirmed L4 attempt wait through the wave deadline", async () => {
    const {
      KOKORO_GPU_COLD_RESTORE_BUDGET_MS,
      kokoroGpuSectionAttemptBudgetMs,
      processTakehomeTick,
      sectionAttemptBudgetMs,
    } = await import("@/lib/tts/process-job");
    const short = "a".repeat(350);
    const now = 1_000_000;
    expect(sectionAttemptBudgetMs("drew", short)).toBe(95_000);
    expect(KOKORO_GPU_COLD_RESTORE_BUDGET_MS).toBe(150_000);
    expect(kokoroGpuSectionAttemptBudgetMs(short, false, now + 480_000, now)).toBe(
      480_000
    );
    expect(kokoroGpuSectionAttemptBudgetMs(short, true, now + 480_000, now)).toBe(
      95_000
    );
    const long = "a".repeat(2_000);
    expect(kokoroGpuSectionAttemptBudgetMs(long, false)).toBe(
      Math.max(sectionAttemptBudgetMs("drew", long), KOKORO_GPU_COLD_RESTORE_BUDGET_MS)
    );

    pinOnnx();
    await seedKokoroJob();
    await installCpuAdapter();
    await stubConcat();
    gpuFetch();
    const seen: number[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      seen.push(Number(ms));
      return realTimeout(ms);
    });
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    const row = await jobRow(JOB_ID);
    expect(segmentsOf(row).some((section) => section.index === 0 && section.status === "ready")).toBe(
      true
    );
  });

  it("keeps tick two on GPU and publishes only the contiguous prefix", { timeout: 20_000 }, async () => {
    process.env.TTS_LIVE_JOIN = "1";
    process.env.TTS_SECTION_MASTER = "1";
    process.env.WORKER = "1";
    const master = await import("@/lib/tts/section-master");
    vi.spyOn(master, "masterSectionBuffer").mockResolvedValue(fakeMp3());
    pinOnnx();
    process.env.SOWELL_MAX_CONTAINERS = "16";
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    gpuFetch();
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, {
      sectionsPerTick: 1,
      deadlineMs: Date.now() + 60_000,
    });
    expect(segmentsOf(await jobRow(JOB_ID)).find((s) => s.index === 0)?.status).toBe(
      "ready"
    );

    let releaseLater!: () => void;
    const laterHeld = new Promise<void>((resolve) => {
      releaseLater = resolve;
    });
    const { gpuCalls } = gpuFetch({
      render: async (body) => {
        if (body.sectionIndex === 1) await laterHeld;
        return new Response(new Uint8Array(toneWav()), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-sowell-infer-ms": "1800",
            "x-kokoro-voice": "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "torch",
            "x-kokoro-engine": "gpu",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          "x-kokoro-prosody": "G",
          },
        });
      },
    });
    const tick = processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    const live = async () => (await downloadFile(`audiobooks/${JOB_ID}/live.m3u8`)).toString().match(/live\/\d+\.mp3/g);
    try {
      await vi.waitFor(() => expect(gpuCalls.some(c => (c.sectionIndex ?? 0) > 1)).toBe(true), { timeout: 10_000 });
      expect(await live()).toEqual(["live/0000.mp3"]);
      expect(cpu.calls).toHaveLength(0);
    } finally {
      releaseLater();
    }
    await tick;
    const ready = segmentsOf(await jobRow(JOB_ID));
    expect(ready.every(s => s.status === "ready")).toBe(true);
    expect(await live()).toEqual(ready.map((_, i) => "live/" + String(i).padStart(4, "0") + ".mp3"));
  });

  it("keeps GPU confirmation after a cached opening replay", { timeout: 20_000 }, async () => {
    pinOnnx();
    process.env.TTS_SECTION_CACHE = "1";
    process.env.SOWELL_MAX_CONTAINERS = "16";
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    gpuFetch();
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, {
      sectionsPerTick: 1,
      deadlineMs: Date.now() + 60_000,
    });
    const stored = JSON.parse(
      String((await jobRow(JOB_ID))?.segments_json || "[]")
    ) as Array<Record<string, unknown>>;
    // Drop section 0 from the row so it is claimable again. A `pending`
    // status is not claimable, and `retry` skips the section cache.
    const reopened = stored.filter((segment) => segment.index !== 0);
    await execute(
      `UPDATE jobs SET status = 'queued', segments_json = ?, next_section_index = 0,
         processing_lease_token = NULL, lease_expires_at = NULL
       WHERE id = ?`,
      [JSON.stringify(reopened), JOB_ID]
    );

    let releaseLater!: () => void;
    const laterHeld = new Promise<void>((resolve) => {
      releaseLater = resolve;
    });
    const { gpuCalls } = gpuFetch({
      render: async (body) => {
        if ((body.sectionIndex ?? 0) > 0) await laterHeld;
        return new Response(new Uint8Array(toneWav()), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-sowell-infer-ms": "1800",
            "x-kokoro-voice": "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "torch",
            "x-kokoro-engine": "gpu",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          "x-kokoro-prosody": "G",
          },
        });
      },
    });
    const tick = processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    await vi.waitFor(() => {
      expect(gpuCalls.some((call) => (call.sectionIndex ?? 0) > 0)).toBe(true);
    });
    expect(cpu.calls).toHaveLength(0);
    releaseLater();
    await tick;
    expect(segmentsOf(await jobRow(JOB_ID)).every((s) => s.status === "ready")).toBe(
      true
    );
  });

  it("bounds an unconfirmed L4 attempt with the tight hedge timeout", async () => {
    const { kokoroGpuHedgeTimeoutMs, KOKORO_GPU_HEDGE_TIMEOUT_MS } =
      await import("@/lib/tts/process-job");
    expect(KOKORO_GPU_HEDGE_TIMEOUT_MS).toBe(15_000);
    expect(kokoroGpuHedgeTimeoutMs("a".repeat(350))).toBe(15_000);
    expect(kokoroGpuHedgeTimeoutMs("a".repeat(700))).toBe(15_000);
  });

  it("does not give a gpuRequired confirmed L4 attempt the 15s hedge clock", async () => {
    const {
      KOKORO_GPU_HEDGE_TIMEOUT_MS,
      kokoroGpuAttemptBudgetMs,
      kokoroGpuSectionAttemptBudgetMs,
      sectionAttemptBudgetMs,
    } = await import("@/lib/tts/process-job");
    const text = "a".repeat(350);
    const now = 1_000_000;
    // Confirmed + gpuRequired (CPU cannot serve): the ordinary section
    // clock, not the hedge clock — a 15s abort there has no fallback.
    expect(
      kokoroGpuAttemptBudgetMs({
        text,
        providerId: "heart",
        kokoroGpuOnly: true,
        kokoroGpuRequired: true,
        kokoroGpuColdRestore: false,
        deadlineMs: now + 480_000,
        now,
      })
    ).toBe(sectionAttemptBudgetMs("drew", text));
    expect(sectionAttemptBudgetMs("drew", text)).toBe(95_000);
    expect(
      kokoroGpuAttemptBudgetMs({
        text,
        providerId: "heart",
        kokoroGpuOnly: true,
        kokoroGpuRequired: true,
        kokoroGpuColdRestore: false,
        deadlineMs: now + 480_000,
        now,
      })
    ).not.toBe(KOKORO_GPU_HEDGE_TIMEOUT_MS);
    // Unconfirmed + gpuRequired: the cold-restore budget.
    expect(
      kokoroGpuAttemptBudgetMs({
        text,
        providerId: "heart",
        kokoroGpuOnly: true,
        kokoroGpuRequired: true,
        kokoroGpuColdRestore: true,
        deadlineMs: now + 480_000,
        now,
      })
    ).toBe(kokoroGpuSectionAttemptBudgetMs(text, false, now + 480_000, now));
    // CPU can serve: the tight hedge clock, confirmed or not.
    expect(
      kokoroGpuAttemptBudgetMs({
        text,
        providerId: "drew",
        kokoroGpuOnly: true,
        kokoroGpuRequired: false,
        kokoroGpuColdRestore: false,
      })
    ).toBe(KOKORO_GPU_HEDGE_TIMEOUT_MS);
    // Not an L4 attempt at all: the provider's section clock.
    expect(
      kokoroGpuAttemptBudgetMs({ text, providerId: "drew" })
    ).toBe(sectionAttemptBudgetMs("drew", text));
  });

  it("keeps confirmed sections of a gpuRequired book off the hedge clock through the tick", async () => {
    // Arthur + ONNX + Prosody G is gpuRequired: the CPU fleet refuses G
    // there, so once section 0 confirms the L4 a later section must run on
    // the normal section clock. A 15s abort would fail the section with no
    // CPU fallback to catch it.
    pinOnnx();
    process.env.ARTHUR_PROSODY_RULES = "1";
    await seedKokoroJob({ provider: "arthur" });
    const cpu = await installCpuAdapter("arthur");
    await stubConcat();
    const { gpuCalls } = gpuFetch();

    const seen: number[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms: number) => {
        seen.push(Number(ms));
        return realTimeout(ms);
      });
    const { processTakehomeTick, KOKORO_GPU_HEDGE_TIMEOUT_MS } =
      await import("@/lib/tts/process-job");
    try {
      await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    } finally {
      timeoutSpy.mockRestore();
    }

    const row = await jobRow(JOB_ID);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    expect(cpu.calls).toHaveLength(0);
    const gpuSections = gpuCalls
      .filter((call) => !call.warm)
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    expect(gpuSections).toContain(0);
    expect(gpuSections.some((index) => index > 0)).toBe(true);
    // No attempt was put on the 15s hedge clock, and the confirmed
    // sections ran on a longer (normal section) clock.
    expect(seen).not.toContain(KOKORO_GPU_HEDGE_TIMEOUT_MS);
    expect(seen.some((ms) => ms > KOKORO_GPU_HEDGE_TIMEOUT_MS)).toBe(true);
  });

  it("skips Drew on the local opener by default (no two-stage ONNX), unless opted in", async () => {
    const { kokoroLocalOpenerEnvSkipReason } =
      await import("@/lib/tts/kokoro-local-opener");
    const { kokoroLocalDrewProsodyGAllowed } =
      await import("@/lib/tts/kokoro-local");
    const onnx = { KOKORO_RUNTIME: "onnx" } as NodeJS.ProcessEnv;
    expect(kokoroLocalDrewProsodyGAllowed(onnx)).toBe(false);
    expect(kokoroLocalOpenerEnvSkipReason("drew", onnx)).toBe(
      "local opener lacks Drew Prosody G two-stage ONNX"
    );
    expect(
      kokoroLocalOpenerEnvSkipReason("drew", {
        ...onnx,
        KOKORO_LOCAL_DREW_PROSODY_G: "1",
      })
    ).toBeNull();
    expect(kokoroLocalDrewProsodyGAllowed({ KOKORO_LOCAL_DREW_PROSODY_G: "1" })).toBe(
      true
    );
    // The runtime gate still applies even when the operator opts in.
    expect(
      kokoroLocalOpenerEnvSkipReason("drew", {
        ...onnx,
        KOKORO_RUNTIME: "torch",
        KOKORO_LOCAL_DREW_PROSODY_G: "1",
      })
    ).toBe("runtime");
  });

  it("falls back to CPU, including section 0, when the first L4 call misses", async () => {
    // Heart renders stock, so it falls back to ONNX CPU.
    pinOnnx();
    process.env.SOWELL_MAX_CONTAINERS = "16";
    await seedKokoroJob({ provider: "heart" });
    const cpu = await installCpuAdapter("heart");
    await stubConcat();
    const { gpuCalls } = gpuFetch({
      render: () =>
        new Response(JSON.stringify({ ok: false, error: "boom" }), { status: 500 }),
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const row = await jobRow(JOB_ID);
    const total = Number(row?.total_sections ?? 0);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    expect(cpu.calls.map((call) => call.sectionIndex)).toContain(0);
    expect(cpu.calls).toHaveLength(total);
    expect(gpuCalls.filter((call) => call.warm).length).toBeLessThanOrEqual(1);
    expect(gpuCalls.filter((call) => !call.warm).map((call) => call.sectionIndex)).toEqual([0]);
  });

  it("falls back to ONNX CPU for Arthur at Track 8 after an L4 miss", async () => {
    pinOnnx();
    process.env.SOWELL_MAX_CONTAINERS = "16";
    await seedKokoroJob({ provider: "arthur" });
    const cpu = await installCpuAdapter("arthur");
    await stubConcat();
    const { gpuCalls } = gpuFetch({
      render: () =>
        new Response(JSON.stringify({ ok: false, error: "boom" }), { status: 500 }),
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const row = await jobRow(JOB_ID);
    const total = Number(row?.total_sections ?? 0);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    expect(cpu.calls.map((call) => call.sectionIndex)).toContain(0);
    expect(cpu.calls).toHaveLength(total);
    expect(gpuCalls.filter((call) => call.warm).length).toBeLessThanOrEqual(1);
    expect(gpuCalls.filter((call) => !call.warm).map((call) => call.sectionIndex)).toEqual([0]);
  });

  it("finishes a one-section book on the L4 without a warm probe", async () => {
    await seedKokoroJob({ text: "The harbor was quiet after the rain." });
    const cpu = await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch();

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const row = await jobRow(JOB_ID);
    expect(Number(row?.total_sections ?? 0)).toBe(1);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    expect(gpuCalls.filter((call) => call.warm).length).toBeLessThanOrEqual(1);
    expect(gpuCalls.filter((call) => !call.warm).map((call) => call.sectionIndex)).toEqual([0]);
    expect(cpu.calls).toHaveLength(0);
  });

  it("aborts an in-flight L4 section 0 when the tick is cancelled", async () => {
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    let releaseSection0!: () => void;
    const section0Held = new Promise<void>((resolve) => {
      releaseSection0 = resolve;
    });
    const { gpuCalls } = gpuFetch({
      render: async () => {
        await section0Held;
        return new Response(new Uint8Array(toneWav()), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-sowell-infer-ms": "1800",
            "x-kokoro-voice": "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "torch",
            "x-kokoro-engine": "gpu",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          "x-kokoro-prosody": "G",
          },
        });
      },
    });
    const abort = new AbortController();

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, {
      deadlineMs: Date.now() + 60_000,
      signal: abort.signal,
    });
    await vi.waitFor(() => {
      expect(gpuCalls.some((call) => call.sectionIndex === 0)).toBe(true);
    });
    abort.abort();
    releaseSection0();
    await tick.catch(() => undefined);

    expect(cpu.calls).toHaveLength(0);
    expect(gpuCalls.filter((call) => call.warm).length).toBeLessThanOrEqual(1);
    const row = await jobRow(JOB_ID);
    expect(segmentsOf(row).some((section) => section.index === 0 && section.status === "ready")).toBe(
      false
    );
  });

  it("stores an L4 take that returns 200 after the waiter was cancelled", async () => {
    await seedKokoroJob({ text: "The harbor was quiet after the rain." });
    const cpu = await installCpuAdapter();
    await stubConcat();
    let releaseGpu!: () => void;
    const gpuHeld = new Promise<void>((resolve) => {
      releaseGpu = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let posts = 0;
    const { gpuCalls } = gpuFetch({
      render: async () => {
        posts += 1;
        markStarted();
        await gpuHeld;
        return new Response(new Uint8Array(toneWav()), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-sowell-infer-ms": "1800",
            "x-kokoro-voice": "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "torch",
            "x-kokoro-engine": "gpu",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
            "x-kokoro-prosody": "G",
          },
        });
      },
    });
    const waiters: AbortController[] = [];
    const timeoutSpy = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation(() => {
        const controller = new AbortController();
        waiters.push(controller);
        return controller.signal;
      });
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    try {
      await started;
      // Cancel the attempt clock, not the tick or the job.
      for (const waiter of waiters) waiter.abort();
      // The same-tick retry attaches to the still-open flight.
      await vi.waitFor(() => {
        expect(waiters.length).toBeGreaterThan(1);
      });
      releaseGpu();
      await tick;

      expect(posts).toBe(1);
      expect(cpu.calls).toHaveLength(0);
      const segments = segmentsOf(await jobRow(JOB_ID));
      expect(segments.find((section) => section.index === 0)?.status).toBe("ready");
      expect(
        segments.some(
          (section) => section.status === "retry" || section.status === "failed"
        )
      ).toBe(false);
      expect(gpuCalls.filter((call) => !call.warm).length).toBe(1);
    } finally {
      releaseGpu();
      timeoutSpy.mockRestore();
      await tick.catch(() => undefined);
    }
  });

  it("retains a completed L4 take for a later tick after the waiter was cancelled", async () => {
    await seedKokoroJob({ text: "The harbor was quiet after the rain." });
    const cpu = await installCpuAdapter();
    await stubConcat();
    let releaseGpu!: () => void;
    const gpuHeld = new Promise<void>((resolve) => {
      releaseGpu = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let posts = 0;
    const { gpuCalls } = gpuFetch({
      render: async () => {
        posts += 1;
        markStarted();
        await gpuHeld;
        return new Response(new Uint8Array(toneWav()), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-sowell-infer-ms": "1800",
            "x-kokoro-voice": "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "torch",
            "x-kokoro-engine": "gpu",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
            "x-kokoro-prosody": "G",
          },
        });
      },
    });
    const waiters: AbortController[] = [];
    const timeoutSpy = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation(() => {
        const controller = new AbortController();
        waiters.push(controller);
        return controller.signal;
      });
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const firstTick = processTakehomeTick(JOB_ID, {
      sectionsPerTick: 1,
      deadlineMs: Date.now() + 60_000,
    });
    try {
      await started;
      for (const waiter of waiters) waiter.abort();
      await firstTick;
      expect(posts).toBe(1);
      expect(
        segmentsOf(await jobRow(JOB_ID)).some(
          (section) => section.index === 0 && section.status === "ready"
        )
      ).toBe(false);

      releaseGpu();
      // Let the buffered response settle before the retry starts, so this
      // exercises the retained flight rather than joining one still in flight.
      await new Promise((resolve) => setTimeout(resolve, 0));
      await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

      expect(posts).toBe(1);
      expect(cpu.calls).toHaveLength(0);
      const segments = segmentsOf(await jobRow(JOB_ID));
      expect(segments.find((section) => section.index === 0)?.status).toBe("ready");
      expect(
        segments.some(
          (section) => section.status === "retry" || section.status === "failed"
        )
      ).toBe(false);
      expect(gpuCalls.filter((call) => !call.warm)).toHaveLength(1);
    } finally {
      releaseGpu();
      timeoutSpy.mockRestore();
      await firstTick.catch(() => undefined);
    }
  });

  it("falls back to CPU after a hard L4 miss and finishes the book there", async () => {
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    let rendered = 0;
    const { gpuCalls } = gpuFetch({
      render: () => {
        rendered += 1;
        if (rendered === 1) {
          return new Response(JSON.stringify({ ok: false, error: "boom" }), { status: 500 });
        }
        return new Response(new Uint8Array(toneWav()), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-sowell-infer-ms": "1800",
            "x-kokoro-voice": "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "torch",
            "x-kokoro-engine": "gpu",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          "x-kokoro-prosody": "G",
          },
        });
      },
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const row = await jobRow(JOB_ID);
    const total = Number(row?.total_sections ?? 0);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    const failedSection = gpuCalls.find((call) => !call.warm)?.sectionIndex;
    expect(failedSection).toBeDefined();
    const cpuIndexes = cpu.calls
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    expect(cpuIndexes).toContain(failedSection);
    const gpuSections = gpuCalls
      .filter((call) => !call.warm)
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    const covered = new Set([...cpuIndexes, ...gpuSections]);
    for (let i = 0; i < total; i += 1) expect(covered.has(i)).toBe(true);
    expect(gpuSections.length).toBeLessThan(total);
  });

  it("never asks the L4 for anything when the feature is off", async () => {
    process.env.KOKORO_GPU = "0";
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const row = await jobRow(JOB_ID);
    const total = Number(row?.total_sections ?? 0);
    expect(cpu.calls).toHaveLength(total);
    expect(fetchMock.mock.calls.filter((c) => String(c[0]) === GPU_URL)).toHaveLength(0);
  });

  it("sends a short Kokoro book of any listed voice to the L4", async () => {
    const cases: Array<{
      provider: "drew" | "heart" | "arthur" | "sowell";
      providerVoiceId: string;
    }> = [
      { provider: "drew", providerVoiceId: "drew" },
      { provider: "heart", providerVoiceId: "af_heart" },
      { provider: "arthur", providerVoiceId: "arthur" },
      { provider: "sowell", providerVoiceId: "am_sowell" },
    ];

    for (const c of cases) {
      const id = randomUUID();
      await resetDatabase();
      await seedKokoroJob({
        id,
        provider: c.provider,
        providerVoiceId: c.providerVoiceId,
        text: SHORT_BOOK_TEXT,
      });
      const cpu = await installCpuAdapter(c.provider);
      await stubConcat();
      const { gpuCalls } = gpuFetch();

      const { processTakehomeTick } = await import("@/lib/tts/process-job");
      await processTakehomeTick(id, { deadlineMs: Date.now() + 60_000 });

      const row = await jobRow(id);
      const total = Number(row?.total_sections ?? 0);
      expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
      expect(gpuCalls.filter((call) => call.warm).length).toBeLessThanOrEqual(1);
      const gpuSections = gpuCalls
        .filter((call) => !call.warm)
        .map((call) => call.sectionIndex)
        .filter((index): index is number => index != null);
      expect(gpuSections).toContain(0);
      expect(gpuSections).toHaveLength(total);
      expect(cpu.calls).toHaveLength(0);
    }
  });

  it("hands later sections of an ONNX worker to the L4 after section 0 lands", async () => {
    pinOnnx();
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch();

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const row = await jobRow(JOB_ID);
    const total = Number(row?.total_sections ?? 0);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    const gpuSections = gpuCalls
      .filter((call) => !call.warm)
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    expect(gpuSections.length).toBe(total);
    expect(gpuSections).toContain(0);
    expect(gpuSections).toContain(1);
    expect(cpu.calls).toHaveLength(0);
  });

  it("hands a production-width ONNX pool to the L4 without an invented GPU cap", async () => {
    pinOnnx();
    process.env.SOWELL_MAX_CONTAINERS = "16";
    process.env.KOKORO_GPU_MAX_CONTAINERS = "8";
    await seedKokoroJob();
    await installCpuAdapter();
    await stubConcat();
    let inFlight = 0;
    let peak = 0;
    const { gpuCalls } = gpuFetch({
      render: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 30));
        inFlight -= 1;
        return new Response(new Uint8Array(toneWav()), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-sowell-infer-ms": "1800",
            "x-kokoro-voice": "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "torch",
            "x-kokoro-engine": "gpu",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          "x-kokoro-prosody": "G",
          },
        });
      },
    });
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg) => {
      logs.push(String(msg));
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const laneLine = logs.find((line) => line.includes("kokoro rolling pool"));
    const fairShare = Number(/fair_share=(\d+)/.exec(laneLine ?? "")?.[1] ?? 0);
    expect(fairShare).toBeGreaterThan(16);
    expect(logs.some((line) => line.includes("kokoro rolling pool"))).toBe(true);
    const row = await jobRow(JOB_ID);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    expect(peak).toBeGreaterThan(1);
    expect(gpuCalls.filter((call) => !call.warm).length).toBeGreaterThan(0);
  });

  it("keeps overflow L4 claims on the GPU instead of spilling them to CPU", async () => {
    pinOnnx();
    process.env.SOWELL_BOOK_LANES = "4";
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    let inFlight = 0;
    let peak = 0;
    const { gpuCalls } = gpuFetch({
      render: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 40));
        inFlight -= 1;
        return new Response(new Uint8Array(toneWav()), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-sowell-infer-ms": "1800",
            "x-kokoro-voice": "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "torch",
            "x-kokoro-engine": "gpu",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          "x-kokoro-prosody": "G",
          },
        });
      },
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const row = await jobRow(JOB_ID);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    const gpuSections = gpuCalls
      .filter((call) => !call.warm)
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    expect(gpuSections.length).toBeGreaterThan(0);
    const cpuIndexes = cpu.calls
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    expect(cpuIndexes).toHaveLength(0);
  });

  it("does not let later L4 sections 429-starve section 0", async () => {
    pinOnnx();
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    let inFlight = 0;
    const started: number[] = [];
    const finished: number[] = [];
    gpuFetch({
      render: async (body) => {
        const index = body.sectionIndex ?? 0;
        if (inFlight >= 1) {
          return new Response(JSON.stringify({ ok: false, deferred: true }), {
            status: 429,
          });
        }
        inFlight += 1;
        started.push(index);
        await new Promise((resolve) => setTimeout(resolve, 25));
        inFlight -= 1;
        finished.push(index);
        return new Response(new Uint8Array(toneWav()), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-sowell-infer-ms": "1800",
            "x-kokoro-voice": "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "torch",
            "x-kokoro-engine": "gpu",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          "x-kokoro-prosody": "G",
          },
        });
      },
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const row = await jobRow(JOB_ID);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    expect(started[0]).toBe(0);
    expect(finished[0]).toBe(0);
    expect(cpu.calls).toHaveLength(0);
  }, 30_000);

  it("does not dispatch a later claimed section while the earlier claim is still in flight", async () => {
    pinOnnx();
    process.env.KOKORO_WORKER_INFLIGHT = "2";
    process.env.SOWELL_BOOK_LANES = "2";
    await seedKokoroJob({
      text: "The harbor was quiet after the rain. ".repeat(200),
    });
    await installCpuAdapter();
    await stubConcat();
    gpuFetch();
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, {
      sectionsPerTick: 1,
      deadlineMs: Date.now() + 60_000,
    });

    const { gpuCalls } = gpuFetch({
      render: async () =>
        new Response(new Uint8Array(toneWav()), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-sowell-infer-ms": "1800",
            "x-kokoro-voice": "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "torch",
            "x-kokoro-engine": "gpu",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
            "x-kokoro-prosody": "G",
          },
        }),
    });
    expect(tryAcquireKokoroGpuFleetSlot()).toBe(true);
    expect(tryAcquireKokoroGpuFleetSlot()).toBe(true);

    const turso = await import("@/lib/turso");
    const realExecute = turso.execute.bind(turso);
    let releaseEarlierClaim!: () => void;
    const earlierClaimReleased = new Promise<void>((resolve) => {
      releaseEarlierClaim = resolve;
    });
    let releaseLaterClaim!: () => void;
    const laterClaimed = new Promise<void>((resolve) => {
      releaseLaterClaim = resolve;
    });
    let heldEarlier = false;
    vi.spyOn(turso, "execute").mockImplementation(async (sql, args) => {
      const text = String(sql);
      const claimWrite =
        text.includes("UPDATE jobs SET next_section_index") &&
        text.includes("total_sections") &&
        !text.includes("segments_json");
      if (claimWrite && args?.[0] === 2 && !heldEarlier) {
        heldEarlier = true;
        await earlierClaimReleased;
      }
      const result = await realExecute(sql, args);
      if (claimWrite && args?.[0] === 3) releaseLaterClaim();
      return result;
    });

    const tick = processTakehomeTick(JOB_ID, {
      deadlineMs: Date.now() + 60_000,
    });
    try {
      await vi.waitFor(() => expect(heldEarlier).toBe(true), {
        timeout: 15_000,
        interval: 20,
      });
      await Promise.race([
        laterClaimed,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("later claim never wrote")), 15_000)
        ),
      ]);
      await new Promise((resolve) => setTimeout(resolve, 80));
      releaseKokoroGpuFleetSlot();
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(gpuCalls.filter((call) => !call.warm)).toHaveLength(0);

      releaseEarlierClaim();
      await tick;
      const row = await jobRow(JOB_ID);
      expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
      expect(
        gpuCalls.filter((call) => !call.warm).map((call) => call.sectionIndex)
      ).toContain(1);
      expect(gpuCalls.filter((call) => !call.warm)[0]?.sectionIndex).toBe(1);
    } finally {
      releaseEarlierClaim();
      await tick.catch(() => undefined);
    }
  }, 30_000);

  it("retries a 429 on the L4 and keeps later claims on the GPU", async () => {
    pinOnnx();
    process.env.KOKORO_GPU_MAX_CONTAINERS = "1";
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    let gpuRenders = 0;
    const { gpuCalls } = gpuFetch({
      render: () => {
        gpuRenders += 1;
        if (gpuRenders === 1) {
          return new Response(JSON.stringify({ ok: false, error: "busy" }), {
            status: 429,
          });
        }
        return new Response(new Uint8Array(toneWav()), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-sowell-infer-ms": "1800",
            "x-kokoro-voice": "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "torch",
            "x-kokoro-engine": "gpu",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          "x-kokoro-prosody": "G",
          },
        });
      },
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const row = await jobRow(JOB_ID);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    const gpuSections = gpuCalls
      .filter((call) => !call.warm)
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    const cpuIndexes = cpu.calls
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    expect(gpuSections.length).toBeGreaterThan(1);
    expect(cpuIndexes).toHaveLength(0);
  });

  it.each([
    {
      provider: "drew" as const,
      providerVoiceId: "drew",
      expectedVoice: "drew",
    },
    {
      provider: "heart" as const,
      providerVoiceId: "af_heart",
      expectedVoice: "af_heart",
    },
    {
      provider: "arthur" as const,
      providerVoiceId: "arthur",
      expectedVoice: "arthur",
    },
  ])("passes the book voice to the L4 for $provider", async (c) => {
    const id = randomUUID();
    await resetDatabase();
    await seedKokoroJob({
      id,
      provider: c.provider,
      providerVoiceId: c.providerVoiceId,
    });
    await installCpuAdapter(c.provider);
    await stubConcat();
    const { gpuCalls } = gpuFetch();

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(id, { deadlineMs: Date.now() + 60_000 });

    const renders = gpuCalls.filter((call) => !call.warm);
    expect(renders.length).toBeGreaterThan(0);
    for (const render of renders) {
      expect(render.voice).toBe(c.expectedVoice);
    }
  });

  it("falls back to CPU when the L4 returns a wrong voice or runtime header", async () => {
    await seedKokoroJob();
    const cpu = await installCpuAdapter("drew");
    await stubConcat();
    gpuFetch({
      render: () =>
        new Response(new Uint8Array(toneWav()), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-sowell-infer-ms": "1800",
            "x-kokoro-voice": "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "gpu",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          "x-kokoro-prosody": "G",
          },
        }),
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const row = await jobRow(JOB_ID);
    const total = Number(row?.total_sections ?? 0);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    expect(cpu.calls).toHaveLength(total);
  });

  it("writes and reads the section cache for GPU-rendered sections", async () => {
    process.env.TTS_SECTION_CACHE = "1";
    try {
      await seedKokoroJob();
      await installCpuAdapter("drew");
      await stubConcat();
      const first = gpuFetch();

      const { processTakehomeTick } = await import("@/lib/tts/process-job");
      await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
      expect(first.gpuCalls.filter((call) => !call.warm).length).toBeGreaterThan(0);

      const job2 = randomUUID();
      await seedKokoroJob({ id: job2 });
      const second = gpuFetch();
      await processTakehomeTick(job2, { deadlineMs: Date.now() + 60_000 });
      expect(second.gpuCalls.filter((call) => !call.warm)).toHaveLength(0);
    } finally {
      delete process.env.TTS_SECTION_CACHE;
    }
  });

  it("does not use the local opener while the L4 is eligible", async () => {
    pinOnnx();
    process.env.KOKORO_LOCAL_OPENER_URL = "http://127.0.0.1:8794";
    await seedKokoroJob();
    await stubConcat();
    const cpu = await installCpuAdapter();
    const opener = await import("@/lib/tts/kokoro-local-opener");
    vi.spyOn(opener, "readyKokoroLocalOpener").mockResolvedValue(true);
    vi.spyOn(opener, "synthesizeKokoroLocalOpener").mockResolvedValue({
      audio: fakeMp3(2048, 9),
      contentType: "audio/mpeg",
    });
    const { gpuCalls } = gpuFetch();

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const row = await jobRow(JOB_ID);
    const total = Number(row?.total_sections ?? 0);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    expect(opener.synthesizeKokoroLocalOpener).not.toHaveBeenCalled();
    const gpuSections = gpuCalls
      .filter((call) => !call.warm)
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    expect(gpuSections).toContain(0);
    expect(gpuSections).toHaveLength(total);
    expect(cpu.calls).toHaveLength(0);
  });

  it("falls back to the local opener when the first L4 call misses", async () => {
    pinOnnx();
    process.env.KOKORO_LOCAL_OPENER_URL = "http://127.0.0.1:8794";
    await seedKokoroJob({ provider: "heart" });
    await stubConcat();
    const cpu = await installCpuAdapter("heart");
    const opener = await import("@/lib/tts/kokoro-local-opener");
    vi.spyOn(opener, "readyKokoroLocalOpener").mockResolvedValue(true);
    vi.spyOn(opener, "synthesizeKokoroLocalOpener").mockResolvedValue({
      audio: fakeMp3(2048, 9),
      contentType: "audio/mpeg",
    });
    const { gpuCalls } = gpuFetch({
      render: () =>
        new Response(JSON.stringify({ ok: false, error: "boom" }), { status: 500 }),
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const row = await jobRow(JOB_ID);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    expect(opener.synthesizeKokoroLocalOpener).toHaveBeenCalled();
    expect(
      vi.mocked(opener.synthesizeKokoroLocalOpener).mock.calls[0]?.[0]?.sectionIndex
    ).toBe(0);
    expect(cpu.calls.map((call) => call.sectionIndex)).not.toContain(0);
    expect(gpuCalls.filter((call) => !call.warm).map((call) => call.sectionIndex)).toEqual([0]);
  });

  it("does not POST CPU or L4 after the lease is lost during L4 section 0", async () => {
    await seedKokoroJob();
    let releaseCpu: (() => void) | undefined;
    const cpuGate = new Promise<void>((resolve) => {
      releaseCpu = resolve;
    });
    const providers = await import("@/lib/tts/providers");
    const cpu = createFakeProvider(async () => {
      await cpuGate;
      return { audio: fakeMp3(), contentType: "audio/mpeg" };
    });
    cpu.id = "drew";
    vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(cpu);
    await stubConcat();
    let releaseSection0!: () => void;
    const section0Held = new Promise<void>((resolve) => {
      releaseSection0 = resolve;
    });
    const { gpuCalls } = gpuFetch({
      render: async () => {
        await section0Held;
        return new Response(new Uint8Array(toneWav()), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-sowell-infer-ms": "1800",
            "x-kokoro-voice": "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "torch",
            "x-kokoro-engine": "gpu",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          "x-kokoro-prosody": "G",
          },
        });
      },
    });

    const tick = (await import("@/lib/tts/process-job")).processTakehomeTick(
      JOB_ID,
      { deadlineMs: Date.now() + 60_000 }
    );
    await vi.waitFor(() => {
      expect(gpuCalls.some((call) => call.sectionIndex === 0)).toBe(true);
    });
    await cancelHeldLease(JOB_ID, await heldLeaseToken(JOB_ID));
    releaseSection0();
    releaseCpu?.();
    await tick.catch(() => undefined);

    expect(gpuCalls.filter((call) => !call.warm).map((call) => call.sectionIndex)).toEqual([0]);
    expect(cpu.calls).toHaveLength(0);
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("cancelled");
  });

  it("does not fall back to CPU after the lease is lost during an L4 render", async () => {
    process.env.KOKORO_GPU_MAX_CONTAINERS = "16";
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    let releaseRender: (() => void) | undefined;
    const renderGate = new Promise<void>((resolve) => {
      releaseRender = resolve;
    });
    let renderStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      renderStarted = resolve;
    });
    let claimedLease: string | null = null;
    gpuFetch({
      render: async () => {
        renderStarted?.();
        await vi.waitFor(() => {
          expect(claimedLease).toBeTruthy();
        });
        await cancelHeldLease(JOB_ID, claimedLease!);
        await renderGate;
        return new Response(new Uint8Array(toneWav()), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-sowell-infer-ms": "1800",
            "x-kokoro-voice": "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "torch",
            "x-kokoro-engine": "gpu",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          "x-kokoro-prosody": "G",
          },
        });
      },
    });

    const tick = (await import("@/lib/tts/process-job")).processTakehomeTick(
      JOB_ID,
      { deadlineMs: Date.now() + 60_000 }
    );
    await vi.waitFor(async () => {
      claimedLease = await heldLeaseToken(JOB_ID);
    });
    await started;
    releaseRender?.();
    await tick.catch(() => undefined);

    const cpuIndexes = cpu.calls
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    expect(cpuIndexes).toHaveLength(0);
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("cancelled");
  });

  it("sends a short Drew book to a warm L4 on an ONNX worker", async () => {
    pinOnnx();
    process.env.DREW_PROSODY_RULES = "1";
    await seedKokoroJob({ text: SHORT_BOOK_TEXT });
    const cpu = await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch({
      render: (body) =>
        new Response(new Uint8Array(toneWav()), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-sowell-infer-ms": "1800",
            "x-kokoro-voice": body.voice ?? "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "torch",
            "x-kokoro-engine": "gpu",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
            "x-kokoro-prosody": "G",
          },
        }),
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const row = await jobRow(JOB_ID);
    const segments = segmentsOf(row);
    expect(segments.length).toBeGreaterThan(0);
    expect(segments.every((s) => s.status === "ready")).toBe(true);
    expect(gpuCalls.filter((call) => call.warm).length).toBeLessThanOrEqual(1);
    expect(gpuCalls.filter((call) => !call.warm).length).toBeGreaterThan(0);
    expect(cpu.calls).toHaveLength(0);
  });

  it("does not POST ONNX CPU when Drew ONNX graphs are marked absent and the first L4 call misses", async () => {
    pinOnnx();
    process.env.DREW_ONNX_PROSODY_G = "0";
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch({
      render: () =>
        new Response(JSON.stringify({ ok: false, error: "boom" }), { status: 500 }),
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    expect(gpuCalls.filter((call) => call.warm).length).toBeLessThanOrEqual(1);
    expect(gpuCalls.filter((call) => !call.warm).length).toBeGreaterThan(0);
    expect(cpu.calls).toHaveLength(0);
    const row = await jobRow(JOB_ID);
    expect(segmentsOf(row).some((s) => s.status === "ready")).toBe(false);
  });

  it("does not fall back to ONNX CPU after an L4 miss when Drew prosody G is on (ONNX graphs marked absent)", async () => {
    // Same opt-out as above, through the rolling pool's gave-up path: once
    // the first L4 call misses, later claims must not spill onto ONNX CPU
    // when `DREW_ONNX_PROSODY_G=0` says the two-stage G graphs are absent.
    pinOnnx();
    process.env.DREW_ONNX_PROSODY_G = "0";
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch({
      render: () =>
        new Response(JSON.stringify({ ok: false, error: "boom" }), { status: 500 }),
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    expect(gpuCalls.filter((call) => !call.warm).length).toBeGreaterThan(0);
    expect(cpu.calls).toHaveLength(0);
    const row = await jobRow(JOB_ID);
    expect(segmentsOf(row).some((s) => s.status === "ready")).toBe(false);
  });

  it("falls back to ONNX CPU after an L4 miss for Drew, whose fleet applies prosody G", async () => {
    // Default (no `DREW_ONNX_PROSODY_G=0`): the ONNX CPU fleet applies Drew
    // Prosody G itself, so an L4 miss falls back there and the book
    // finishes. The provider-level `prosody: "G"` POST is asserted in
    // `drew-voice.test.ts` ("posts G to an ONNX CPU fleet").
    pinOnnx();
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch({
      render: () =>
        new Response(JSON.stringify({ ok: false, error: "boom" }), { status: 500 }),
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    expect(gpuCalls.filter((call) => !call.warm).map((call) => call.sectionIndex)).toEqual([0]);
    expect(cpu.calls.map((call) => call.sectionIndex)).toContain(0);
    const row = await jobRow(JOB_ID);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
  });

  it("accepts a torch L4 Drew take with prosody G while the CPU fleet is ONNX", async () => {
    pinOnnx();
    process.env.DREW_PROSODY_RULES = "1";
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch({
      render: (body) =>
        new Response(new Uint8Array(toneWav()), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-sowell-infer-ms": "1800",
            "x-kokoro-voice": body.voice ?? "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "torch",
            "x-kokoro-engine": "gpu",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
            "x-kokoro-prosody": "G",
          },
        }),
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const row = await jobRow(JOB_ID);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    expect(gpuCalls.filter((call) => !call.warm).length).toBeGreaterThan(0);
    expect(cpu.calls).toHaveLength(0);
  });

  it("does not POST Modal after the lease is lost during the local opener", async () => {
    pinOnnx();
    process.env.KOKORO_LOCAL_OPENER_URL = "http://127.0.0.1:8794";
    await seedKokoroJob({ provider: "heart", text: SHORT_BOOK_TEXT });
    await stubConcat();
    const cpu = await installCpuAdapter("heart");
    const opener = await import("@/lib/tts/kokoro-local-opener");
    vi.spyOn(opener, "readyKokoroLocalOpener").mockResolvedValue(true);
    vi.spyOn(opener, "synthesizeKokoroLocalOpener").mockImplementation(async () => {
      await cancelHeldLease(JOB_ID, await heldLeaseToken(JOB_ID));
      throw new Error("local opener busy");
    });
    // A hard L4 miss is what puts section 0 back on the local opener.
    const { gpuCalls } = gpuFetch({
      render: () =>
        new Response(JSON.stringify({ ok: false, error: "boom" }), { status: 500 }),
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 }).catch(
      () => undefined
    );

    expect(cpu.calls.some((call) => call.sectionIndex === 0)).toBe(false);
    expect(gpuCalls.filter((call) => !call.warm).map((call) => call.sectionIndex)).toEqual([0]);
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("cancelled");
  });

  it("coalesces concurrent storeSection segments_json writes", async () => {
    await seedKokoroJob();
    await installCpuAdapter();
    await stubConcat();
    gpuFetch({
      render: async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return new Response(new Uint8Array(toneWav()), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-sowell-infer-ms": "1800",
            "x-kokoro-voice": "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "torch",
            "x-kokoro-engine": "gpu",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          "x-kokoro-prosody": "G",
          },
        });
      },
    });

    const turso = await import("@/lib/turso");
    const realExecute = turso.execute.bind(turso);
    let segmentWrites = 0;
    let inFlight = 0;
    let peakInFlight = 0;
    vi.spyOn(turso, "execute").mockImplementation(async (sql, args) => {
      const text = String(sql);
      const isSegmentWrite =
        text.includes("UPDATE jobs SET") && text.includes("segments_json");
      if (isSegmentWrite) {
        segmentWrites += 1;
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      try {
        return await realExecute(sql, args);
      } finally {
        if (isSegmentWrite) inFlight -= 1;
      }
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const row = await jobRow(JOB_ID);
    const total = Number(row?.total_sections ?? 0);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    expect(total).toBeGreaterThan(8);
    expect(segmentWrites).toBeGreaterThan(0);
    expect(segmentWrites).toBeLessThan(total);
    expect(peakInFlight).toBe(1);
  });

  it("releases the L4 book set after a lease loss during section 0", async () => {
    await seedKokoroJob();
    await installCpuAdapter();
    await stubConcat();
    let releaseSection0!: () => void;
    const section0Held = new Promise<void>((resolve) => {
      releaseSection0 = resolve;
    });
    const { fetchMock, gpuCalls } = gpuFetch({
      render: async () => {
        await section0Held;
        return new Response(new Uint8Array(toneWav()), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-sowell-infer-ms": "1800",
            "x-kokoro-voice": "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "torch",
            "x-kokoro-engine": "gpu",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          "x-kokoro-prosody": "G",
          },
        });
      },
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    await vi.waitFor(() => {
      expect(gpuCalls.some((call) => call.sectionIndex === 0)).toBe(true);
    });
    await cancelHeldLease(JOB_ID, await heldLeaseToken(JOB_ID));
    const sectionCall = fetchMock.mock.calls.find((call) => {
      const body = JSON.parse(String((call[1] as RequestInit | undefined)?.body ?? "{}")) as {
        sectionIndex?: number;
      };
      return body.sectionIndex === 0;
    });
    expect(sectionCall).toBeDefined();
    releaseSection0();
    await tick.catch(() => undefined);
    const row = await jobRow(JOB_ID);
    expect(segmentsOf(row).some((section) => section.index === 0 && section.status === "ready")).toBe(
      false
    );

    enterKokoroGpuBook("probe-after-lease-loss");
    expect(kokoroGpuLaneBudget(64)).toBeLessThanOrEqual(64);
    leaveKokoroGpuBook("probe-after-lease-loss");
  });

  it("releases the L4 book set when a segments_json flush throws", async () => {
    await seedKokoroJob();
    await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch();

    const turso = await import("@/lib/turso");
    const realExecute = turso.execute.bind(turso);
    vi.spyOn(turso, "execute").mockImplementation(async (sql, args) => {
      const text = String(sql);
      if (text.includes("UPDATE jobs SET") && text.includes("segments_json")) {
        throw new Error("turso write failed");
      }
      return realExecute(sql, args);
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 }).catch(
      () => undefined
    );

    expect(gpuCalls.filter((call) => call.warm).length).toBeLessThanOrEqual(1);
    enterKokoroGpuBook("probe-after-flush-throw");
    expect(kokoroGpuLaneBudget(64)).toBeLessThanOrEqual(64);
    leaveKokoroGpuBook("probe-after-flush-throw");
  });

  it("never writes a smaller next_section_index during coalesced segment flushes", async () => {
    await seedKokoroJob();
    await installCpuAdapter();
    await stubConcat();
    gpuFetch();

    const turso = await import("@/lib/turso");
    const realExecute = turso.execute.bind(turso);
    const written: number[] = [];
    vi.spyOn(turso, "execute").mockImplementation(async (sql, args) => {
      const text = String(sql);
      const marker = "next_section_index = ?";
      if (text.includes("UPDATE jobs SET") && text.includes(marker)) {
        const slot = (text.slice(0, text.indexOf(marker)).match(/\?/g) ?? []).length;
        const next = Number((args as unknown[])[slot]);
        if (Number.isFinite(next)) written.push(next);
      }
      return realExecute(sql, args);
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    expect(written.length).toBeGreaterThan(1);
    for (let i = 1; i < written.length; i += 1) {
      expect(written[i]).toBeGreaterThanOrEqual(written[i - 1]!);
    }
  });

  it("writes live.m3u8 before later L4 sections finish", async () => {
    process.env.TTS_LIVE_JOIN = "1";
    process.env.TTS_SECTION_MASTER = "1";
    process.env.WORKER = "1";
    await seedKokoroJob();
    await installCpuAdapter();
    await stubConcat();
    const sectionMaster = await import("@/lib/tts/section-master");
    vi.spyOn(sectionMaster, "masterSectionBuffer").mockResolvedValue(fakeMp3());
    let releaseLater!: () => void;
    const laterHeld = new Promise<void>((resolve) => {
      releaseLater = resolve;
    });
    gpuFetch({
      render: async (body) => {
        if ((body.sectionIndex ?? 0) > 0) await laterHeld;
        return new Response(new Uint8Array(toneWav()), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-sowell-infer-ms": "1800",
            "x-kokoro-voice": "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "torch",
            "x-kokoro-engine": "gpu",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          "x-kokoro-prosody": "G",
          },
        });
      },
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    let tickSettled = false;
    const tick = processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 }).finally(
      () => {
        tickSettled = true;
      }
    );
    try {
      await vi.waitFor(async () => {
        expect(await fileExists(`audiobooks/${JOB_ID}/live.m3u8`)).toBe(true);
      }, { timeout: 15_000, interval: 50 });
      expect(tickSettled).toBe(false);
      const playlist = (await downloadFile(`audiobooks/${JOB_ID}/live.m3u8`)).toString(
        "utf8"
      );
      expect(playlist).toContain("live/0000.mp3");
    } finally {
      releaseLater();
      await tick.catch(() => undefined);
    }
  }, 20_000);

  it("keeps first_section_at null until section 0 is ready and live.m3u8 exists", async () => {
    process.env.TTS_LIVE_JOIN = "1";
    process.env.TTS_SECTION_MASTER = "1";
    process.env.WORKER = "1";
    await seedKokoroJob();
    await installCpuAdapter();
    await stubConcat();
    const sectionMaster = await import("@/lib/tts/section-master");
    vi.spyOn(sectionMaster, "masterSectionBuffer").mockResolvedValue(fakeMp3());
    let releaseSection0!: () => void;
    const section0Held = new Promise<void>((resolve) => {
      releaseSection0 = resolve;
    });
    gpuFetch({
      render: async (body) => {
        if ((body.sectionIndex ?? 0) === 0) await section0Held;
        return new Response(new Uint8Array(toneWav()), {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "x-sowell-infer-ms": "1800",
            "x-kokoro-voice": "drew",
            "x-kokoro-speed": "0.88",
            "x-kokoro-runtime": "torch",
            "x-kokoro-engine": "gpu",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          "x-kokoro-prosody": "G",
          },
        });
      },
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    try {
      await vi.waitFor(async () => {
        expect(segmentsOf(await jobRow(JOB_ID)).some((segment) => segment.index === 0)).toBe(
          false
        );
        const row = await jobRow(JOB_ID);
        expect(row?.status).toBe("processing");
      }, { timeout: 15_000, interval: 50 });
      await new Promise((resolve) => setTimeout(resolve, 80));
      const early = await jobRow(JOB_ID);
      expect(segmentsOf(early).some((segment) => segment.index > 0 && segment.status === "ready")).toBe(
        false
      );
      expect(early?.first_section_at).toBeNull();
      expect(await fileExists(`audiobooks/${JOB_ID}/live.m3u8`)).toBe(false);
      releaseSection0();
      await vi.waitFor(async () => {
        expect((await jobRow(JOB_ID))?.first_section_at).toEqual(expect.any(Number));
        const playlist = (await downloadFile(`audiobooks/${JOB_ID}/live.m3u8`)).toString("utf8");
        expect(playlist).toContain("live/0000.mp3");
      }, { timeout: 15_000, interval: 50 });
    } finally {
      releaseSection0();
      await tick.catch(() => undefined);
    }
  }, 25_000);

  it("keeps a retry row written while a segments_json snapshot is in flight", async () => {
    process.env.KOKORO_GPU = "0";
    await seedKokoroJob({ text: "The harbor was quiet after the rain. ".repeat(80) });
    await stubConcat();
    const providers = await import("@/lib/tts/providers");
    const calls: number[] = [];
    const fake = createFakeProvider(async (input) => {
      const index = input.sectionIndex ?? 0;
      calls.push(index);
      if (index === 1) throw new Error("section failed");
      return { audio: fakeMp3(), contentType: "audio/mpeg" };
    });
    fake.id = "drew";
    vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(fake);

    let releaseWrite!: () => void;
    let held = false;
    const turso = await import("@/lib/turso");
    const realExecute = turso.execute.bind(turso);
    vi.spyOn(turso, "execute").mockImplementation(async (sql, args) => {
      const text = String(sql);
      if (text.includes("UPDATE jobs SET") && text.includes("segments_json") && !held) {
        held = true;
        await new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
      }
      return realExecute(sql, args);
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, {
      sectionsPerTick: 4,
      deadlineMs: Date.now() + 30_000,
    });
    try {
      await vi.waitFor(() => {
        expect(held).toBe(true);
        expect(calls).toContain(1);
      }, { timeout: 15_000, interval: 20 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      releaseWrite();
      await tick;
      const stored = segmentsOf(await jobRow(JOB_ID));
      expect(stored.find((segment) => segment.index === 0)?.status).toBe("ready");
      expect(stored.find((segment) => segment.index === 1)?.status).toMatch(/retry|failed/);
    } finally {
      releaseWrite?.();
      await tick.catch(() => undefined);
    }
  }, 20_000);
});
