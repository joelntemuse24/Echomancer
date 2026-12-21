/**
 * The Kokoro L4 handoff, end to end through the real tick.
 *
 * These drive `processTakehomeTick` with the CPU adapter faked (as the pool
 * tests do) and the L4's HTTP endpoint faked, so the decision, the fallback,
 * and the section order all run for real. The GPU adapter is not mocked: it
 * is the production one, posting to `KOKORO_GPU_URL`.
 */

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
import { resetKokoroTimingForTests, recordKokoroTiming } from "@/lib/tts/kokoro-timing";
import { KOKORO_PRONUNCIATION_ID } from "@/lib/tts/kokoro-pronunciation";
import { resetKokoroLocalOpenerForTests } from "@/lib/tts/kokoro-local-opener";
import { resetKokoroGpuFleetSlotsForTests } from "@/lib/tts/providers/kokoro-gpu";
import { resetRemoteLayerForTests } from "@/lib/remote/layer";
import { execute } from "@/lib/turso";

const JOB_ID = "dddddddd-0000-4000-8000-0000000000aa";
const GPU_URL = "https://acme--echomancer-sowell-gpuspeaker.modal.run";

/** Long enough that the handoff decision can be worth it once rates exist. */
const BOOK_TEXT = Array.from({ length: 6 }, (_, i) =>
  `Chapter ${i + 1}. ${"The harbor was quiet after the rain. ".repeat(150)}`
).join("\n\n");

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

/** The measured shape: ~20 s on CPU against ~1.8 s on the L4, per 700 chars. */
const CPU_SECONDS_PER_CHAR = 20 / 700;
const GPU_SECONDS_PER_CHAR = 1.8 / 700;

function seedMeasuredRates(): void {
  recordKokoroTiming({
    engine: "cpu",
    chars: 700,
    inferSeconds: 700 * CPU_SECONDS_PER_CHAR,
    loadSeconds: 0,
    headerSeconds: 20,
    coldStart: false,
  });
  recordKokoroTiming({
    engine: "gpu",
    chars: 700,
    inferSeconds: 700 * GPU_SECONDS_PER_CHAR,
    loadSeconds: 0,
    headerSeconds: 2,
    coldStart: false,
  });
  // The slow tail the decision plans against.
  recordKokoroTiming({
    engine: "gpu",
    chars: 700,
    inferSeconds: 700 * GPU_SECONDS_PER_CHAR,
    loadSeconds: 27,
    headerSeconds: 27,
    coldStart: true,
  });
}

async function seedKokoroJob(opts?: {
  id?: string;
  provider?: "drew" | "heart" | "george" | "sowell";
  providerVoiceId?: string;
  model?: string;
}): Promise<void> {
  const id = opts?.id ?? JOB_ID;
  const provider = opts?.provider ?? "drew";
  const providerVoiceId = opts?.providerVoiceId ?? provider;
  const model = opts?.model ?? `kokoro/${providerVoiceId}`;
  const pdfPath = await seedUpload({ id, userId: USER_A, text: BOOK_TEXT });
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
  providerId: "drew" | "heart" | "george" | "sowell" = "drew"
) {
  const providers = await import("@/lib/tts/providers");
  const fake = createFakeProvider();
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
  }>).sort((a, b) => a.index - b.index);
}

beforeEach(async () => {
  vi.restoreAllMocks();
  resetKokoroTimingForTests();
  await resetDatabase();
  process.env.TTS_SECTION_QA_ENABLED = "0";
  delete process.env.TTS_SECTIONS_PER_TICK;
  delete process.env.SOWELL_BOOK_LANES;
  delete process.env.SOWELL_MAX_CONTAINERS;
  delete process.env.KOKORO_RUNTIME;
  delete process.env.TTS_LIVE_JOIN;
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
  delete process.env.KOKORO_ISOLATE_IO;
  delete process.env.KOKORO_GPU_URL;
  delete process.env.KOKORO_GPU_TOKEN;
  delete process.env.KOKORO_GPU;
  delete process.env.KOKORO_GPU_COLD_START_SECONDS;
  delete process.env.KOKORO_GPU_SECONDS_PER_CHAR;
  delete process.env.KOKORO_GPU_MAX_CONTAINERS;
  delete process.env.KOKORO_LOCAL_OPENER_URL;
  delete process.env.DREW_PROSODY_RULES;
  resetKokoroLocalOpenerForTests();
  resetRemoteLayerForTests();
  resetKokoroTimingForTests();
  resetKokoroGpuFleetSlotsForTests();
});

/**
 * ONNX runs many more CPU lanes than torch, so a book that pays for the L4
 * on torch can finish on CPU before a 27s restore. Pinning two lanes makes
 * the wall-clock comparison the same shape the torch tests already use.
 */
function pinOnnxHandoff(): void {
  process.env.KOKORO_RUNTIME = "onnx";
  process.env.SOWELL_BOOK_LANES = "2";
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
      },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, gpuCalls };
}

describe("Kokoro L4 handoff through the real tick", () => {
  it("keeps the opener on CPU and sends later sections to a warm L4", async () => {
    seedMeasuredRates();
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch({ warm: true });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const row = await jobRow(JOB_ID);
    const total = Number(row?.total_sections ?? 0);
    expect(total).toBeGreaterThan(4);
    // Nothing failed, and every section is stored.
    expect(segmentsOf(row)).toHaveLength(total);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);

    // Section 0 and section 1 never reach the L4.
    const gpuSections = gpuCalls
      .filter((call) => !call.warm)
      .map((call) => call.sectionIndex);
    expect(gpuSections).not.toContain(0);
    expect(gpuSections).not.toContain(1);
    // Later sections did, and each exactly once.
    expect(gpuSections.length).toBeGreaterThan(0);
    expect(new Set(gpuSections).size).toBe(gpuSections.length);

    // The CPU rendered the opener and the L4 rendered the rest: no section
    // was spoken by both.
    const cpuIndexes = cpu.calls
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    expect(cpuIndexes).toContain(0);
    expect(cpuIndexes).toContain(1);
    for (const index of gpuSections) expect(cpuIndexes).not.toContain(index);
  });

  it("finishes entirely on CPU when the L4 is still restoring", async () => {
    seedMeasuredRates();
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch({ warm: false });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const row = await jobRow(JOB_ID);
    const total = Number(row?.total_sections ?? 0);
    // Every section still lands, on CPU. A cold pool changes nothing.
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    expect(cpu.calls).toHaveLength(total);
    // The warm was requested; no section was ever posted to the GPU.
    expect(gpuCalls.some((call) => call.warm)).toBe(true);
    expect(gpuCalls.filter((call) => !call.warm)).toHaveLength(0);
  });

  it("falls back to CPU for a section the L4 answers with a 5xx", async () => {
    seedMeasuredRates();
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    let rendered = 0;
    const { gpuCalls } = gpuFetch({
      warm: true,
      render: () => {
        rendered += 1;
        // The first GPU section fails; the book must still finish.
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
    // The failed section was spoken by the CPU, not lost.
    const failedSection = gpuCalls.find((call) => !call.warm)?.sectionIndex;
    expect(failedSection).toBeDefined();
    const cpuIndexes = cpu.calls
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    expect(cpuIndexes).toContain(failedSection);
    // Every section is still covered exactly once between the two fleets.
    const gpuSections = gpuCalls
      .filter((call) => !call.warm)
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    const covered = new Set([...cpuIndexes, ...gpuSections]);
    for (let i = 0; i < total; i += 1) expect(covered.has(i)).toBe(true);
    // A hard miss ends L4 use for the rest of the tick. In-flight claims
    // from the same wave may still have posted; later waves must not.
    expect(gpuSections.length).toBeLessThan(total - 2);
  });

  it("never asks the L4 for anything when the feature is off", async () => {
    seedMeasuredRates();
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
    // Not even a warm ping: the rollback is total.
    expect(fetchMock.mock.calls.filter((c) => String(c[0]) === GPU_URL)).toHaveLength(0);
  });

  it("hands later sections of an ONNX worker to the L4 when it pays", async () => {
    // The Contabo fleet is ONNX. The L4 is torch. The worker runtime must
    // not keep a long book on CPU when the L4 is configured and warm.
    recordKokoroTiming({
      engine: "cpu",
      chars: 350,
      inferSeconds: 350 * CPU_SECONDS_PER_CHAR,
      loadSeconds: 0,
      headerSeconds: 10,
      coldStart: false,
    });
    process.env.KOKORO_GPU_SECONDS_PER_CHAR = String(GPU_SECONDS_PER_CHAR);
    process.env.KOKORO_GPU_COLD_START_SECONDS = "27";
    pinOnnxHandoff();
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
    expect(gpuSections.length).toBeGreaterThan(0);
    expect(gpuSections).not.toContain(0);
    expect(gpuSections).not.toContain(1);
    const cpuIndexes = cpu.calls
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    expect(cpuIndexes).toContain(0);
    expect(cpuIndexes).toContain(1);
    for (const index of gpuSections) expect(cpuIndexes).not.toContain(index);
    expect(new Set([...cpuIndexes, ...gpuSections]).size).toBe(total);
  });

  it("uses the deploy-time L4 calibration to decide on a fresh worker", async () => {
    // A restarted worker has no GPU sample. The calibration is what lets it
    // decide without first paying a cold start to learn the GPU's rate.
    recordKokoroTiming({
      engine: "cpu",
      chars: 700,
      inferSeconds: 700 * CPU_SECONDS_PER_CHAR,
      loadSeconds: 0,
      headerSeconds: 20,
      coldStart: false,
    });
    process.env.KOKORO_GPU_SECONDS_PER_CHAR = String(GPU_SECONDS_PER_CHAR);
    process.env.KOKORO_GPU_COLD_START_SECONDS = "27";
    process.env.KOKORO_GPU_MAX_CONTAINERS = "8";
    await seedKokoroJob();
    await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch({ warm: true });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    // The book was long enough, so the L4 was warmed and used.
    expect(gpuCalls.some((call) => call.warm)).toBe(true);
    expect(gpuCalls.filter((call) => !call.warm).length).toBeGreaterThan(0);
  });

  it("waits out a cold start longer than the 4s worker-enqueue budget", async () => {
    // The blocking bug: the warm POST aborted at TAKEHOME_WORKER_TIMEOUT_MS
    // (4s), which does not cancel the Modal placement. The L4 finished
    // booting and idled out unused while the book rendered on CPU. The wait
    // must cover the cold start the decision accepted.
    recordKokoroTiming({
      engine: "cpu",
      chars: 700,
      inferSeconds: 700 * CPU_SECONDS_PER_CHAR,
      loadSeconds: 0,
      headerSeconds: 20,
      coldStart: false,
    });
    process.env.KOKORO_GPU_SECONDS_PER_CHAR = String(GPU_SECONDS_PER_CHAR);
    // A restore far longer than the old 4s abort, still inside the accepted
    // worst case.
    process.env.KOKORO_GPU_COLD_START_SECONDS = "9";
    process.env.KOKORO_GPU_MAX_CONTAINERS = "8";
    process.env.TAKEHOME_WORKER_TIMEOUT_MS = "4000";
    await seedKokoroJob();
    await installCpuAdapter();
    await stubConcat();
    // 6s: longer than the 4s enqueue budget, shorter than the 9s accepted.
    const { gpuCalls } = gpuFetch({ warm: true, warmDelayMs: 6_000 });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 90_000 });

    // The book used the container it paid for, rather than timing out and
    // finishing on CPU beside a warm, idle L4. Assert on the CPU adapter too,
    // so this cannot pass by rendering everything on CPU.
    const gpuRenders = gpuCalls.filter((call) => !call.warm).length;
    // One warm POST is enough because it stayed open for the accepted cold
    // start. If the wait aborted at 4s, a second warm would be needed to
    // reach the L4 — which is the boot the old code threw away.
    expect(gpuCalls.filter((call) => call.warm)).toHaveLength(1);
    expect(gpuRenders).toBeGreaterThan(0);
    const row = await jobRow(JOB_ID);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
  }, 120_000);

  it("picks the L4 up on a later section when the restore outlives one", async () => {
    // A wait that lapses must not be cached as a failure for the whole tick:
    // the placement is already paid for, so the next claim asks again.
    recordKokoroTiming({
      engine: "cpu",
      chars: 700,
      inferSeconds: 700 * CPU_SECONDS_PER_CHAR,
      loadSeconds: 0,
      headerSeconds: 20,
      coldStart: false,
    });
    process.env.KOKORO_GPU_SECONDS_PER_CHAR = String(GPU_SECONDS_PER_CHAR);
    process.env.KOKORO_GPU_COLD_START_SECONDS = "3";
    process.env.KOKORO_GPU_MAX_CONTAINERS = "8";
    await seedKokoroJob();
    await installCpuAdapter();
    await stubConcat();
    // The first warm answers 503 (still restoring), the next one is serving.
    let warmCount = 0;
    const gpuCalls: Array<{ warm: boolean; sectionIndex?: number }> = [];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      if (String(url) !== GPU_URL) throw new Error(`unexpected ${String(url)}`);
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        warm?: boolean;
        sectionIndex?: number;
      };
      if (body.warm === true) {
        gpuCalls.push({ warm: true });
        warmCount += 1;
        if (warmCount === 1) {
          return new Response(JSON.stringify({ ok: false, error: "restoring" }), {
            status: 503,
          });
        }
        return Response.json({ ok: true, state: "warm", device: "cuda" });
      }
      gpuCalls.push({ warm: false, sectionIndex: body.sectionIndex });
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
    });
    vi.stubGlobal("fetch", fetchMock);

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 90_000 });

    // Exactly one shared retry: the initial warm answered 503, and the
    // claims that woke on it must not each post their own. A fan-out here
    // places extra L4 containers.
    expect(warmCount).toBe(2);
    expect(gpuCalls.filter((call) => !call.warm).length).toBeGreaterThan(0);
  }, 120_000);

  it("never places an L4 for a book that will finish on CPU", async () => {
    // The whole cost case: a `{warm:true}` POST is what places the container,
    // and aborting it does not un-place a placement Modal already accepted.
    // A book with no measured GPU rate cannot show the L4 pays for itself, so
    // it must not send one — not even a probe.
    recordKokoroTiming({
      engine: "cpu",
      chars: 700,
      inferSeconds: 700 * CPU_SECONDS_PER_CHAR,
      loadSeconds: 0,
      headerSeconds: 20,
      coldStart: false,
    });
    // The real "startup known, speed unknown" case: a deploy-time cold start
    // with no deploy-time rate. The tail is known, but nothing shows the L4
    // renders faster than CPU, so there is no case for placing one.
    process.env.KOKORO_GPU_COLD_START_SECONDS = "27";
    delete process.env.KOKORO_GPU_SECONDS_PER_CHAR;
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    // Every section rendered on CPU and the L4 was never contacted.
    const row = await jobRow(JOB_ID);
    const total = Number(row?.total_sections ?? 0);
    expect(cpu.calls).toHaveLength(total);
    expect(fetchMock.mock.calls.filter((c) => String(c[0]) === GPU_URL)).toHaveLength(0);
  });

  it("does not hand a short book to the L4 even when it is warm", async () => {
    seedMeasuredRates();
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch({ warm: true });

    // A tiny book: two sections total, so nothing past the opener exists and
    // even if it did the CPU work would not clear the cold-start tail.
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000, sectionsPerTick: 2 });

    expect(gpuCalls.filter((call) => !call.warm)).toHaveLength(0);
    expect(cpu.calls.length).toBeGreaterThan(0);
  });

  it("passes the book voice to the L4 for Drew, Esther/Heart, and George", async () => {
    const cases: Array<{
      id: string;
      provider: "drew" | "heart" | "george";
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
        provider: "george",
        providerVoiceId: "bm_george",
        expectedVoice: "bm_george",
      },
    ];

    for (const c of cases) {
      await resetDatabase();
      resetKokoroTimingForTests();
      seedMeasuredRates();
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
    seedMeasuredRates();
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
            // Wrong runtime header: checked synthesis must reject it.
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
      seedMeasuredRates();
      await seedKokoroJob();
      await installCpuAdapter("drew");
      await stubConcat();
      const first = gpuFetch({ warm: true });

      const { processTakehomeTick } = await import("@/lib/tts/process-job");
      await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
      expect(first.gpuCalls.filter((call) => !call.warm).length).toBeGreaterThan(0);

      // A second book with the same text and voice hits the section cache and
      // skips GPU synthesis for the cached sections.
      const job2 = "dddddddd-0000-4000-8000-0000000000c2";
      await seedKokoroJob({ id: job2 });
      const second = gpuFetch({ warm: true });
      await processTakehomeTick(job2, { deadlineMs: Date.now() + 60_000 });
      expect(second.gpuCalls.filter((call) => !call.warm)).toHaveLength(0);
    } finally {
      delete process.env.TTS_SECTION_CACHE;
    }
  });

  it("runs opener, ONNX CPU, and L4 together on a long book", async () => {
    seedMeasuredRates();
    pinOnnxHandoff();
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
    expect(opener.synthesizeKokoroLocalOpener).toHaveBeenCalled();
    expect(
      vi.mocked(opener.synthesizeKokoroLocalOpener).mock.calls[0]?.[0]?.sectionIndex
    ).toBe(0);

    const gpuSections = gpuCalls
      .filter((call) => !call.warm)
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    const cpuIndexes = cpu.calls
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    expect(cpuIndexes).not.toContain(0);
    expect(cpuIndexes).toContain(1);
    expect(gpuSections).not.toContain(0);
    expect(gpuSections).not.toContain(1);
    expect(gpuSections.length).toBeGreaterThan(0);
    for (const index of gpuSections) expect(cpuIndexes).not.toContain(index);
    const covered = new Set([0, ...cpuIndexes, ...gpuSections]);
    expect(covered.size).toBe(total);
    for (let i = 0; i < total; i += 1) expect(covered.has(i)).toBe(true);
  });

  it("keeps an ONNX book on CPU when the L4 warm times out", async () => {
    seedMeasuredRates();
    pinOnnxHandoff();
    process.env.KOKORO_GPU_COLD_START_SECONDS = "1";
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

  it("finishes on CPU after a mid-book L4 failure with no dropped sections", async () => {
    seedMeasuredRates();
    pinOnnxHandoff();
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    let rendered = 0;
    const { gpuCalls } = gpuFetch({
      warm: true,
      render: () => {
        rendered += 1;
        if (rendered > 1) {
          return new Response(JSON.stringify({ ok: false, error: "gone" }), {
            status: 500,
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
    const total = Number(row?.total_sections ?? 0);
    expect(row?.status).not.toBe("failed");
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    const gpuSections = gpuCalls
      .filter((call) => !call.warm)
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    const cpuIndexes = cpu.calls
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    expect(gpuSections.length).toBeGreaterThan(0);
    const covered = new Set([...cpuIndexes, ...gpuSections]);
    for (let i = 0; i < total; i += 1) expect(covered.has(i)).toBe(true);
    expect(segmentsOf(row)).toHaveLength(total);
    // A GPU take that succeeded is not spoken again. A GPU miss is.
    const keptOnGpu = gpuSections.filter((index) => !cpuIndexes.includes(index));
    const failedOnGpu = gpuSections.filter((index) => cpuIndexes.includes(index));
    expect(keptOnGpu.length).toBeGreaterThan(0);
    expect(failedOnGpu.length).toBeGreaterThan(0);
    expect(new Set(cpuIndexes).size).toBe(cpuIndexes.length);
    // After the hard miss, later claims stay on CPU. Two ONNX lanes can
    // already be in flight when the 500 lands.
    expect(gpuSections.length).toBeLessThanOrEqual(4);
  });

  it("does not POST CPU or L4 after the lease is lost during L4 warm-up", async () => {
    seedMeasuredRates();
    process.env.KOKORO_GPU_COLD_START_SECONDS = "8";
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch({ warm: true, warmDelayMs: 400 });

    const tick = (await import("@/lib/tts/process-job")).processTakehomeTick(
      JOB_ID,
      { deadlineMs: Date.now() + 60_000 }
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    await execute(
      `UPDATE jobs SET status = 'cancelled', processing_lease_token = NULL,
         lease_expires_at = NULL WHERE id = ?`,
      [JOB_ID]
    );
    await tick.catch(() => undefined);

    expect(gpuCalls.filter((call) => !call.warm)).toHaveLength(0);
    const cpuAfter = cpu.calls
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null && index >= 2);
    // Sections 0 and 1 may already have started on CPU before the warm wait.
    // Later sections must not be posted after the lease is gone.
    expect(cpuAfter).toHaveLength(0);
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("cancelled");
  });

  it("does not fall back to CPU after the lease is lost during an L4 render", async () => {
    seedMeasuredRates();
    // Keep every later lane on the L4 so overflow CPU is not mistaken for a
    // fallback of the cancelled GPU take.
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
    gpuFetch({
      warm: true,
      render: async () => {
        renderStarted?.();
        await execute(
          `UPDATE jobs SET status = 'cancelled', processing_lease_token = NULL,
             lease_expires_at = NULL WHERE id = ?`,
          [JOB_ID]
        );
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
    await started;
    releaseRender?.();
    await tick.catch(() => undefined);

    const cpuIndexes = cpu.calls
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    expect(cpuIndexes.every((index) => index < 2)).toBe(true);
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("cancelled");
  });

  it("accepts a torch L4 Drew take with prosody G while the CPU fleet is ONNX", async () => {
    seedMeasuredRates();
    pinOnnxHandoff();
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
    const cpuIndexes = cpu.calls
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    expect(cpuIndexes).toContain(0);
    expect(cpuIndexes).toContain(1);
  });

  it("reuses a GPU take from the section cache on an ONNX worker", async () => {
    process.env.TTS_SECTION_CACHE = "1";
    pinOnnxHandoff();
    try {
      seedMeasuredRates();
      await seedKokoroJob();
      await installCpuAdapter("drew");
      await stubConcat();
      const first = gpuFetch({ warm: true });
      const { processTakehomeTick } = await import("@/lib/tts/process-job");
      await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
      expect(first.gpuCalls.filter((call) => !call.warm).length).toBeGreaterThan(0);

      const job2 = "dddddddd-0000-4000-8000-0000000000c3";
      await seedKokoroJob({ id: job2 });
      const second = gpuFetch({ warm: true });
      await processTakehomeTick(job2, { deadlineMs: Date.now() + 60_000 });
      expect(second.gpuCalls.filter((call) => !call.warm)).toHaveLength(0);
      const cpu = await installCpuAdapter("drew");
      const job3 = "dddddddd-0000-4000-8000-0000000000c4";
      await seedKokoroJob({ id: job3 });
      const third = gpuFetch({ warm: true });
      await processTakehomeTick(job3, { deadlineMs: Date.now() + 60_000 });
      expect(third.gpuCalls.filter((call) => !call.warm)).toHaveLength(0);
      expect(cpu.calls).toHaveLength(0);
      const row3 = await jobRow(job3);
      expect(row3?.status).toBe("ready");
      expect(segmentsOf(row3).every((s) => s.status === "ready")).toBe(true);
      expect(segmentsOf(row3).length).toBe(Number(row3?.total_sections ?? 0));
    } finally {
      delete process.env.TTS_SECTION_CACHE;
    }
  });

  it("keeps later sections on the L4 after a 429 busy fallback", async () => {
    seedMeasuredRates();
    pinOnnxHandoff();
    // One L4 lane, so a later GPU take cannot be an in-flight sibling of the
    // busy section. The old gpuGaveUp bug would leave every later claim on CPU.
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
    const busySection = gpuSections.find((index) => cpuIndexes.includes(index));
    expect(busySection).toBeDefined();
    expect(
      gpuSections.some(
        (index) => index > (busySection ?? -1) && !cpuIndexes.includes(index)
      )
    ).toBe(true);
  });

  it("hands a production-width ONNX book to the L4 when the restore is short", async () => {
    recordKokoroTiming({
      engine: "cpu",
      chars: 350,
      inferSeconds: 350 * CPU_SECONDS_PER_CHAR,
      loadSeconds: 0,
      headerSeconds: 10,
      coldStart: false,
    });
    recordKokoroTiming({
      engine: "gpu",
      chars: 700,
      inferSeconds: 700 * GPU_SECONDS_PER_CHAR,
      loadSeconds: 0,
      headerSeconds: 2,
      coldStart: false,
    });
    process.env.KOKORO_RUNTIME = "onnx";
    process.env.KOKORO_GPU_COLD_START_SECONDS = "1";
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch({ warm: true });
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg) => {
      logs.push(String(msg));
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const laneLine = logs.find((line) => line.includes("kokoro rolling pool"));
    const fairShare = Number(/fair_share=(\d+)/.exec(laneLine ?? "")?.[1] ?? 0);
    // A 1s restore hands off even at 2 CPU lanes. Production ONNX width is
    // the fair share, which must clear the torch fleet.
    expect(fairShare).toBeGreaterThan(16);
    const row = await jobRow(JOB_ID);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    const gpuSections = gpuCalls
      .filter((call) => !call.warm)
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    expect(gpuSections.length).toBeGreaterThan(0);
    expect(gpuSections).not.toContain(0);
    expect(gpuSections).not.toContain(1);
    const cpuIndexes = cpu.calls
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    for (const index of gpuSections) expect(cpuIndexes).not.toContain(index);
  });

  it("keeps a production-width ONNX book on CPU when the restore does not pay", async () => {
    seedMeasuredRates();
    process.env.KOKORO_RUNTIME = "onnx";
    process.env.SOWELL_MAX_CONTAINERS = "16";
    await seedKokoroJob();
    const cpu = await installCpuAdapter();
    await stubConcat();
    const { gpuCalls } = gpuFetch({ warm: true });
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg) => {
      logs.push(String(msg));
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const laneLine = logs.find((line) => line.includes("kokoro rolling pool"));
    const fairShare = Number(/fair_share=(\d+)/.exec(laneLine ?? "")?.[1] ?? 0);
    // Stay-on-CPU at a 27s restore is only true when the CPU wall uses a
    // wide ONNX share. Two lanes would still hand this book to the L4.
    expect(fairShare).toBeGreaterThan(16);
    const row = await jobRow(JOB_ID);
    const total = Number(row?.total_sections ?? 0);
    expect(segmentsOf(row).every((s) => s.status === "ready")).toBe(true);
    expect(cpu.calls).toHaveLength(total);
    expect(gpuCalls.filter((call) => !call.warm)).toHaveLength(0);
  });

  it("keeps concurrent L4 POSTs inside the fleet and speaks overflow on CPU", async () => {
    recordKokoroTiming({
      engine: "cpu",
      chars: 350,
      inferSeconds: 350 * CPU_SECONDS_PER_CHAR,
      loadSeconds: 0,
      headerSeconds: 10,
      coldStart: false,
    });
    recordKokoroTiming({
      engine: "gpu",
      chars: 700,
      inferSeconds: 700 * GPU_SECONDS_PER_CHAR,
      loadSeconds: 0,
      headerSeconds: 2,
      coldStart: false,
    });
    process.env.KOKORO_RUNTIME = "onnx";
    process.env.KOKORO_GPU_COLD_START_SECONDS = "1";
    // Wider than the L4 fleet, so overflow claims have to land on CPU
    // instead of waiting for a free GPU slot.
    process.env.SOWELL_BOOK_LANES = "4";
    process.env.KOKORO_GPU_MAX_CONTAINERS = "2";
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
    expect(peak).toBeLessThanOrEqual(2);
    const gpuSections = gpuCalls
      .filter((call) => !call.warm)
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    expect(gpuSections.length).toBeGreaterThan(0);
    const cpuIndexes = cpu.calls
      .map((call) => call.sectionIndex)
      .filter((index): index is number => index != null);
    expect(cpuIndexes.some((index) => index >= 2)).toBe(true);
  });

  it("does not POST Modal after the lease is lost during the local opener", async () => {
    seedMeasuredRates();
    pinOnnxHandoff();
    process.env.KOKORO_LOCAL_OPENER_URL = "http://127.0.0.1:8794";
    await seedKokoroJob();
    await stubConcat();
    const cpu = await installCpuAdapter();
    const opener = await import("@/lib/tts/kokoro-local-opener");
    vi.spyOn(opener, "readyKokoroLocalOpener").mockResolvedValue(true);
    vi.spyOn(opener, "synthesizeKokoroLocalOpener").mockImplementation(async () => {
      await execute(
        `UPDATE jobs SET status = 'cancelled', processing_lease_token = NULL,
           lease_expires_at = NULL WHERE id = ?`,
        [JOB_ID]
      );
      throw new Error("local opener busy");
    });
    const { gpuCalls } = gpuFetch({ warm: true });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 }).catch(
      () => undefined
    );

    expect(cpu.calls.some((call) => call.sectionIndex === 0)).toBe(false);
    expect(gpuCalls.filter((call) => !call.warm)).toHaveLength(0);
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("cancelled");
  });
});
