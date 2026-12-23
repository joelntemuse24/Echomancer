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
  resetKokoroGpuFleetSlotsForTests,
} from "@/lib/tts/providers/kokoro-gpu";
import { downloadFile, fileExists } from "@/lib/storage";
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
  resetKokoroLocalOpenerForTests();
  resetRemoteLayerForTests();
  resetKokoroGpuFleetSlotsForTests();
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
  resetKokoroLocalOpenerForTests();
  resetRemoteLayerForTests();
  resetKokoroGpuFleetSlotsForTests();
});

function pinOnnx(): void {
  process.env.KOKORO_RUNTIME = "onnx";
}

/** A faked L4 endpoint: `probe` answers the warm ping, `render` the section. */
function gpuFetch(opts: {
  warm?: boolean;
  /** Simulates a restore: the warm POST answers only after this long. */
  warmDelayMs?: number;
  render?: (body: {
    text?: string;
    sectionIndex?: number;
    voice?: string;
    speed?: number;
  }) => Response | Promise<Response>;
}) {
  const gpuCalls: Array<{
    warm: boolean;
    sectionIndex?: number;
    text?: string;
    voice?: string;
    speed?: number;
  }> = [];
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    if (String(url) !== GPU_URL) throw new Error(`unexpected ${String(url)}`);
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      warm?: boolean;
      text?: string;
      sectionIndex?: number;
      voice?: string;
      speed?: number;
    };
    if (body.warm === true) {
      gpuCalls.push({ warm: true });
      if (opts.warmDelayMs) {
        // A cold restore: the container answers only once it is up. An
        // aborted client does not cancel the placement, so a caller that
        // gives up here throws the boot away. The delay honours the caller's
        // abort signal, or a 4s timeout would look like a success.
        const signal = (init as RequestInit | undefined)?.signal;
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            return;
          }
          const timer = setTimeout(resolve, opts.warmDelayMs);
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            },
            { once: true }
          );
        });
      }
      if (opts.warm === false) {
        return new Response(JSON.stringify({ ok: false, error: "restoring" }), {
          status: 503,
        });
      }
      return Response.json({ ok: true, state: "warm", device: "cuda" });
    }
    gpuCalls.push({
      warm: false,
      sectionIndex: body.sectionIndex,
      text: body.text,
      voice: body.voice,
      speed: body.speed,
    });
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
        ...(voice === "arthur" ? { "x-kokoro-arthur-prosody": "track8" } : {}),
      },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, gpuCalls };
}


describe("Kokoro L4 handoff through the real tick", () => {
  it("renders sections 0 and later on a warm L4", async () => {
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch({ warm: true });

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

  it("does not render on CPU while the L4 warm is still in flight", async () => {
    await seedKokoroJob();
    const cpu = await installCpuAdapter("drew", 80);
    await stubConcat();
    const { gpuCalls } = gpuFetch({ warm: true, warmDelayMs: 250 });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    await vi.waitFor(() => {
      expect(gpuCalls.some((call) => call.warm)).toBe(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(cpu.calls).toHaveLength(0);
    expect(gpuCalls.filter((call) => !call.warm)).toHaveLength(0);
    await tick;

    const row = await jobRow(JOB_ID);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    expect(gpuCalls.filter((call) => !call.warm).map((call) => call.sectionIndex)).toContain(0);
    expect(cpu.calls).toHaveLength(0);
  });

  it("waits for the L4 instead of claiming CPU openers while it warms", async () => {
    pinOnnx();
    process.env.SOWELL_MAX_CONTAINERS = "16";
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch({ warm: true, warmDelayMs: 1_200 });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    await vi.waitFor(() => {
      expect(gpuCalls.some((call) => call.warm)).toBe(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(cpu.calls).toHaveLength(0);
    expect(gpuCalls.filter((call) => !call.warm)).toHaveLength(0);

    await vi.waitFor(() => {
      expect(gpuCalls.filter((call) => !call.warm).length).toBeGreaterThan(0);
    }, { timeout: 8_000, interval: 25 });
    const gpuIndexes = gpuCalls
      .filter((call) => !call.warm)
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    expect(gpuIndexes).toContain(0);
    await tick;

    const row = await jobRow(JOB_ID);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    expect(cpu.calls).toHaveLength(0);
  });

  it("falls back to CPU, including section 0, when the L4 warm fails", async () => {
    pinOnnx();
    process.env.SOWELL_MAX_CONTAINERS = "16";
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch({ warm: false, warmDelayMs: 800 });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    await vi.waitFor(() => {
      expect(gpuCalls.some((call) => call.warm)).toBe(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(cpu.calls).toHaveLength(0);
    await tick;

    const row = await jobRow(JOB_ID);
    const total = Number(row?.total_sections ?? 0);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    expect(cpu.calls.map((call) => call.sectionIndex)).toContain(0);
    expect(cpu.calls).toHaveLength(total);
    expect(gpuCalls.filter((call) => !call.warm)).toHaveLength(0);
  });

  it("finishes entirely on CPU when the L4 warm fails", async () => {
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch({ warm: false });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const row = await jobRow(JOB_ID);
    const total = Number(row?.total_sections ?? 0);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    expect(cpu.calls).toHaveLength(total);
    expect(gpuCalls.some((call) => call.warm)).toBe(true);
    expect(gpuCalls.filter((call) => !call.warm)).toHaveLength(0);
  });

  it("aborts an in-flight L4 warm when the tick ends before the GPU is ready", async () => {
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    const { fetchMock, gpuCalls } = gpuFetch({ warm: true, warmDelayMs: 5_000 });
    const abort = new AbortController();

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, {
      deadlineMs: Date.now() + 60_000,
      signal: abort.signal,
    });
    await vi.waitFor(() => {
      expect(gpuCalls.some((call) => call.warm)).toBe(true);
    });
    abort.abort();
    await tick.catch(() => undefined);

    expect(cpu.calls).toHaveLength(0);
    expect(gpuCalls.filter((call) => !call.warm)).toHaveLength(0);
    const warmCall = fetchMock.mock.calls.find((call) => {
      const body = JSON.parse(String((call[1] as RequestInit | undefined)?.body ?? "{}")) as {
        warm?: boolean;
      };
      return body.warm === true;
    });
    expect((warmCall?.[1] as RequestInit | undefined)?.signal?.aborted).toBe(true);
  });

  it("falls back to CPU after a hard L4 miss and finishes the book there", async () => {
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    let rendered = 0;
    const { gpuCalls } = gpuFetch({
      warm: true,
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

  it("warms the L4 for a short Kokoro book of any listed voice", async () => {
    const cases: Array<{
      id: string;
      provider: "drew" | "heart" | "arthur" | "sowell";
      providerVoiceId: string;
    }> = [
      {
        id: "dddddddd-0000-4000-8000-0000000000d1",
        provider: "drew",
        providerVoiceId: "drew",
      },
      {
        id: "dddddddd-0000-4000-8000-0000000000d2",
        provider: "heart",
        providerVoiceId: "af_heart",
      },
      {
        id: "dddddddd-0000-4000-8000-0000000000d3",
        provider: "arthur",
        providerVoiceId: "arthur",
      },
      {
        id: "dddddddd-0000-4000-8000-0000000000d4",
        provider: "sowell",
        providerVoiceId: "am_sowell",
      },
    ];

    for (const c of cases) {
      await resetDatabase();
      await seedKokoroJob({
        id: c.id,
        provider: c.provider,
        providerVoiceId: c.providerVoiceId,
        text: SHORT_BOOK_TEXT,
      });
      const cpu = await installCpuAdapter(c.provider);
      await stubConcat();
      const { gpuCalls } = gpuFetch({ warm: true });

      const { processTakehomeTick } = await import("@/lib/tts/process-job");
      await processTakehomeTick(c.id, { deadlineMs: Date.now() + 60_000 });

      const row = await jobRow(c.id);
      const total = Number(row?.total_sections ?? 0);
      expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
      expect(gpuCalls.some((call) => call.warm)).toBe(true);
      const gpuSections = gpuCalls
        .filter((call) => !call.warm)
        .map((call) => call.sectionIndex)
        .filter((index): index is number => index != null);
      expect(gpuSections).toContain(0);
      expect(gpuSections).toHaveLength(total);
      expect(cpu.calls).toHaveLength(0);
    }
  });

  it("hands later sections of an ONNX worker to the L4 once the warm is ready", async () => {
    pinOnnx();
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch({ warm: true });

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
      warm: true,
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
    expect(logs.some((line) => line.includes("Kokoro L4 ready; switching new claims to GPU"))).toBe(true);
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
      warm: true,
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
      warm: true,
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

  it("retries a 429 on the L4 and keeps later claims on the GPU", async () => {
    pinOnnx();
    process.env.KOKORO_GPU_MAX_CONTAINERS = "1";
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    let gpuRenders = 0;
    const { gpuCalls } = gpuFetch({
      warm: true,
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

  it("passes the book voice to the L4 for Drew, Esther/Heart, and Arthur", async () => {
    const cases: Array<{
      id: string;
      provider: "drew" | "heart" | "arthur";
      providerVoiceId: string;
      expectedVoice: string;
    }> = [
      {
        id: "dddddddd-0000-4000-8000-0000000000b1",
        provider: "drew",
        providerVoiceId: "drew",
        expectedVoice: "drew",
      },
      {
        id: "dddddddd-0000-4000-8000-0000000000b2",
        provider: "heart",
        providerVoiceId: "af_heart",
        expectedVoice: "af_heart",
      },
      {
        id: "dddddddd-0000-4000-8000-0000000000b3",
        provider: "arthur",
        providerVoiceId: "arthur",
        expectedVoice: "arthur",
      },
    ];

    for (const c of cases) {
      await resetDatabase();
      await seedKokoroJob({
        id: c.id,
        provider: c.provider,
        providerVoiceId: c.providerVoiceId,
      });
      await installCpuAdapter(c.provider);
      await stubConcat();
      const { gpuCalls } = gpuFetch({ warm: true });

      const { processTakehomeTick } = await import("@/lib/tts/process-job");
      await processTakehomeTick(c.id, { deadlineMs: Date.now() + 60_000 });

      const renders = gpuCalls.filter((call) => !call.warm);
      expect(renders.length).toBeGreaterThan(0);
      for (const render of renders) {
        expect(render.voice).toBe(c.expectedVoice);
      }
    }
  });

  it("falls back to CPU when the L4 returns a wrong voice or runtime header", async () => {
    await seedKokoroJob();
    const cpu = await installCpuAdapter("drew");
    await stubConcat();
    gpuFetch({
      warm: true,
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
      const first = gpuFetch({ warm: true });

      const { processTakehomeTick } = await import("@/lib/tts/process-job");
      await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
      expect(first.gpuCalls.filter((call) => !call.warm).length).toBeGreaterThan(0);

      const job2 = "dddddddd-0000-4000-8000-0000000000c2";
      await seedKokoroJob({ id: job2 });
      const second = gpuFetch({ warm: true });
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
    const { gpuCalls } = gpuFetch({ warm: true });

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

  it("falls back to the local opener when the L4 warm fails", async () => {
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
    const { gpuCalls } = gpuFetch({ warm: false });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const row = await jobRow(JOB_ID);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    expect(opener.synthesizeKokoroLocalOpener).toHaveBeenCalled();
    expect(
      vi.mocked(opener.synthesizeKokoroLocalOpener).mock.calls[0]?.[0]?.sectionIndex
    ).toBe(0);
    expect(cpu.calls.map((call) => call.sectionIndex)).not.toContain(0);
    expect(gpuCalls.filter((call) => !call.warm)).toHaveLength(0);
  });

  it("does not POST CPU or L4 after the lease is lost during L4 warm-up", async () => {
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
    const { gpuCalls } = gpuFetch({ warm: true, warmDelayMs: 400 });

    const tick = (await import("@/lib/tts/process-job")).processTakehomeTick(
      JOB_ID,
      { deadlineMs: Date.now() + 60_000 }
    );
    await vi.waitFor(() => {
      expect(gpuCalls.some((call) => call.warm)).toBe(true);
    });
    await cancelHeldLease(JOB_ID, await heldLeaseToken(JOB_ID));
    releaseCpu?.();
    await tick.catch(() => undefined);

    expect(gpuCalls.filter((call) => !call.warm)).toHaveLength(0);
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
      warm: true,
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

  it("warms the L4 for a short Drew book, including when prosody G cannot run on ONNX CPU", async () => {
    pinOnnx();
    process.env.DREW_PROSODY_RULES = "1";
    await seedKokoroJob({ text: SHORT_BOOK_TEXT });
    const cpu = await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch({
      warm: true,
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
            "x-kokoro-prosody": "G",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
          },
        }),
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const row = await jobRow(JOB_ID);
    const segments = segmentsOf(row);
    expect(segments.length).toBeGreaterThan(0);
    expect(segments.every((s) => s.status === "ready")).toBe(true);
    expect(gpuCalls.some((call) => call.warm)).toBe(true);
    expect(gpuCalls.filter((call) => !call.warm).length).toBeGreaterThan(0);
    expect(cpu.calls).toHaveLength(0);
  });

  it("does not POST ONNX CPU when Drew prosody G is on and the L4 warm fails", async () => {
    pinOnnx();
    process.env.DREW_PROSODY_RULES = "1";
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch({ warm: false });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    expect(gpuCalls.some((call) => call.warm)).toBe(true);
    expect(cpu.calls).toHaveLength(0);
    const row = await jobRow(JOB_ID);
    expect(segmentsOf(row).some((s) => s.status === "ready")).toBe(false);
  });

  it("does not fall back to ONNX CPU after an L4 miss when Drew prosody G is on", async () => {
    pinOnnx();
    process.env.DREW_PROSODY_RULES = "1";
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    gpuFetch({
      warm: true,
      render: () =>
        new Response(JSON.stringify({ ok: false, error: "boom" }), { status: 500 }),
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    expect(cpu.calls).toHaveLength(0);
  });

  it("accepts a torch L4 Drew take with prosody G while the CPU fleet is ONNX", async () => {
    pinOnnx();
    process.env.DREW_PROSODY_RULES = "1";
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch({
      warm: true,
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
            "x-kokoro-prosody": "G",
            "x-kokoro-pronunciation": KOKORO_PRONUNCIATION_ID,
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
    await seedKokoroJob({ text: SHORT_BOOK_TEXT });
    await stubConcat();
    const cpu = await installCpuAdapter();
    const opener = await import("@/lib/tts/kokoro-local-opener");
    vi.spyOn(opener, "readyKokoroLocalOpener").mockResolvedValue(true);
    vi.spyOn(opener, "synthesizeKokoroLocalOpener").mockImplementation(async () => {
      await cancelHeldLease(JOB_ID, await heldLeaseToken(JOB_ID));
      throw new Error("local opener busy");
    });
    // A failed L4 warm is what puts section 0 back on the local opener.
    const { gpuCalls } = gpuFetch({ warm: false });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 }).catch(
      () => undefined
    );

    expect(cpu.calls.some((call) => call.sectionIndex === 0)).toBe(false);
    expect(gpuCalls.filter((call) => !call.warm)).toHaveLength(0);
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("cancelled");
  });

  it("coalesces concurrent storeSection segments_json writes", async () => {
    await seedKokoroJob();
    await installCpuAdapter();
    await stubConcat();
    gpuFetch({
      warm: true,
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

  it("releases the L4 book set and aborts the warm probe after a lease loss before the pool", async () => {
    await seedKokoroJob();
    await installCpuAdapter();
    await stubConcat();
    const { fetchMock, gpuCalls } = gpuFetch({ warm: true, warmDelayMs: 5_000 });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    await vi.waitFor(() => {
      expect(gpuCalls.some((call) => call.warm)).toBe(true);
    });
    await cancelHeldLease(JOB_ID, await heldLeaseToken(JOB_ID));
    await tick.catch(() => undefined);

    const warmCall = fetchMock.mock.calls.find((call) => {
      const body = JSON.parse(String((call[1] as RequestInit | undefined)?.body ?? "{}")) as {
        warm?: boolean;
      };
      return body.warm === true;
    });
    expect((warmCall?.[1] as RequestInit | undefined)?.signal?.aborted).toBe(true);
    enterKokoroGpuBook("probe-after-lease-loss");
    expect(kokoroGpuLaneBudget(64)).toBeLessThanOrEqual(64);
    leaveKokoroGpuBook("probe-after-lease-loss");
  });

  it("releases the L4 book set when a segments_json flush throws", async () => {
    await seedKokoroJob();
    await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch({ warm: true });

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

    expect(gpuCalls.some((call) => call.warm)).toBe(true);
    enterKokoroGpuBook("probe-after-flush-throw");
    expect(kokoroGpuLaneBudget(64)).toBeLessThanOrEqual(64);
    leaveKokoroGpuBook("probe-after-flush-throw");
  });

  it("never writes a smaller next_section_index during coalesced segment flushes", async () => {
    await seedKokoroJob();
    await installCpuAdapter();
    await stubConcat();
    gpuFetch({ warm: true });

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
      warm: true,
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
      warm: true,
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
          },
        });
      },
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    try {
      await vi.waitFor(async () => {
        const stored = segmentsOf(await jobRow(JOB_ID));
        expect(stored.some((segment) => segment.index > 0 && segment.status === "ready")).toBe(
          true
        );
      }, { timeout: 15_000, interval: 50 });
      const early = await jobRow(JOB_ID);
      expect(early?.first_section_at).toBeNull();
      expect(await fileExists(`audiobooks/${JOB_ID}/live.m3u8`)).toBe(false);
      releaseSection0();
      await vi.waitFor(async () => {
        expect(await fileExists(`audiobooks/${JOB_ID}/live.m3u8`)).toBe(true);
        expect((await jobRow(JOB_ID))?.first_section_at).toEqual(expect.any(Number));
      }, { timeout: 15_000, interval: 50 });
      const playlist = (await downloadFile(`audiobooks/${JOB_ID}/live.m3u8`)).toString("utf8");
      expect(playlist).toContain("live/0000.mp3");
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
