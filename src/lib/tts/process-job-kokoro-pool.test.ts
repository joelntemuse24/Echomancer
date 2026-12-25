/**
 * The Kokoro CPU voices (Drew, Walter, Arthur) on the take-home worker.
 *
 * The measured book (16,940 characters, 11 sections, Drew) took 9 minutes for
 * 17 minutes of audio. Only two lanes ran, each pair waited for its slower
 * section, and mastering did not overlap speech. These tests pin the
 * replacement: a rolling pool that keeps every lane busy, keeps section order,
 * and runs mastering beside the next section's render.
 *
 * A fake adapter stands in for HTTP, exactly as the Edge tests do. The
 * scheduling is real: `processTakehomeTick` is the production entry point.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  USER_A,
  USER_B,
  createFakeProvider,
  fakeMp3,
  jobRow,
  resetDatabase,
  seedJob,
  seedUpload,
} from "@/test/harness";
import { execute } from "@/lib/turso";
import { getCpuTask } from "@/lib/cpu/tasks";
import { downloadFile, fileExists, uploadFile } from "@/lib/storage";
import { resetKokoroInFlightForTests } from "@/lib/tts/kokoro-inflight";
import { setFinishPackGateForTests } from "@/lib/tts/frozen-script";

const JOB_ID = "dddddddd-0000-4000-8000-000000000001";
const OTHER_JOB_ID = "dddddddd-0000-4000-8000-000000000002";

/** Five chapter blocks pack to ~14 sections at the 2,000-character ceiling. */
const BOOK_TEXT = Array.from({ length: 5 }, (_, i) =>
  `Chapter ${i + 1}. ${"The harbor was quiet after the rain. ".repeat(150)}`
).join("\n\n");

async function seedKokoroJob(
  id = JOB_ID,
  userId = USER_A,
  provider: "drew" | "sowell" | "arthur" = "drew",
  text = BOOK_TEXT
) {
  const pdfPath = await seedUpload({
    id,
    userId,
    text,
  });
  await seedJob({
    id,
    userId,
    pdfStoragePath: pdfPath,
    ttsProvider: provider,
    catalogVoiceId: provider,
    providerVoiceId: provider,
    model: `kokoro/${provider}`,
  });
}

async function installKokoroProvider(
  respond?: Parameters<typeof createFakeProvider>[0],
  id: "drew" | "sowell" | "arthur" = "drew"
) {
  const providers = await import("@/lib/tts/providers");
  const fake = createFakeProvider(respond);
  fake.id = id;
  vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(fake);
  return fake;
}

/** The final join is not what these tests measure. */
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
    path: string;
  }>).sort((a, b) => a.index - b.index);
}

beforeEach(async () => {
  vi.restoreAllMocks();
  resetKokoroInFlightForTests();
  await resetDatabase();
  process.env.TTS_SECTION_QA_ENABLED = "0";
  delete process.env.TTS_SECTIONS_PER_TICK;
  delete process.env.SOWELL_BOOK_LANES;
  delete process.env.SOWELL_MAX_CONTAINERS;
  delete process.env.KOKORO_RUNTIME;
  delete process.env.TTS_LIVE_JOIN;
  delete process.env.KOKORO_ISOLATE_IO;
  delete process.env.LIVE_JOIN_AWAIT_MS;
  delete process.env.TTS_EDGE_GOOGLE_SECTION_CONCURRENCY;
  delete process.env.CPU_RUNNER;
  delete process.env.MODAL_CPU_URL;
  delete process.env.CPU_DISPATCH_ACCEPT_MS;
  delete process.env.MASTER_ADOPT_POLL_MS;
  delete process.env.TTS_SECTION_MASTER;
  delete process.env.WORKER;
  delete process.env.KOKORO_BUSY_BUDGET_MS;
  delete process.env.KOKORO_WORKER_INFLIGHT;
});

afterEach(() => {
  vi.restoreAllMocks();
  setFinishPackGateForTests(null);
  delete process.env.TTS_SECTION_QA_ENABLED;
  delete process.env.TTS_SECTIONS_PER_TICK;
  delete process.env.SOWELL_BOOK_LANES;
  delete process.env.SOWELL_MAX_CONTAINERS;
  delete process.env.KOKORO_RUNTIME;
  delete process.env.TTS_LIVE_JOIN;
  delete process.env.KOKORO_ISOLATE_IO;
  delete process.env.LIVE_JOIN_AWAIT_MS;
  delete process.env.CPU_RUNNER;
  delete process.env.MODAL_CPU_URL;
  delete process.env.CPU_DISPATCH_ACCEPT_MS;
  delete process.env.MASTER_ADOPT_POLL_MS;
  delete process.env.TTS_SECTION_MASTER;
  delete process.env.WORKER;
  delete process.env.KOKORO_BUSY_BUDGET_MS;
  delete process.env.KOKORO_WORKER_INFLIGHT;
});

describe("Kokoro rolling pool", () => {
  it("keeps every remaining section's lane busy over uneven sections and never waits for a pair", async () => {
    await seedKokoroJob();
    // Section 0 is the slow one. A fixed-pair dispatch holds lane 1 idle for
    // its whole duration; a rolling pool claims section 2 as soon as section
    // 1 returns.
    const delays = [120, 10, 30, 10, 30, 10, 30, 10, 30, 10, 30, 10];
    let active = 0;
    let peak = 0;
    const startedAt: Record<number, number> = {};
    const endedAt: Record<number, number> = {};
    const fake = await installKokoroProvider(async (input) => {
      const index = input.sectionIndex ?? 0;
      active += 1;
      peak = Math.max(peak, active);
      startedAt[index] = Date.now();
      await new Promise((resolve) => setTimeout(resolve, delays[index] ?? 10));
      active -= 1;
      endedAt[index] = Date.now();
      return { audio: fakeMp3(), contentType: "audio/mpeg" };
    });
    await stubConcat();

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const result = await processTakehomeTick(JOB_ID, {
      deadlineMs: Date.now() + 60_000,
    });

    const row = await jobRow(JOB_ID);
    const total = Number(row?.total_sections ?? 0);
    expect(total).toBeGreaterThanOrEqual(17);
    expect(fake.calls).toHaveLength(total);
    // The pool filled the lanes this book starts, bounded by the host cap
    // and the live ramp. A short book keeps the wave count and does not
    // boot a lane that would speak once and idle.
    const { sowellCallCap } = await import("@/lib/tts/sowell-voice");
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(Math.min(total, sowellCallCap()));
    // Section 3 started before the slow section 0 returned. With pair
    // batching it could not have.
    expect(startedAt[3]!).toBeLessThan(endedAt[0]!);
    expect(result.done).toBe(true);
    expect(row?.status).toBe("ready");
  }, 30_000);

  it("does not let TTS_SECTIONS_PER_TICK cap an ONNX book's lanes", async () => {
    process.env.TTS_SECTIONS_PER_TICK = "8";
    process.env.KOKORO_RUNTIME = "onnx";
    process.env.KOKORO_WORKER_INFLIGHT = "32";
    delete process.env.SOWELL_BOOK_LANES;
    await seedKokoroJob();
    let active = 0;
    let peak = 0;
    await installKokoroProvider(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 800));
      active -= 1;
      return { audio: fakeMp3(), contentType: "audio/mpeg" };
    });
    await stubConcat();
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    const row = await jobRow(JOB_ID);
    const total = Number(row?.total_sections ?? 0);
    const { planKokoroBookLanes } = await import("@/lib/tts/kokoro-pool");
    const { sowellBookLanes, sowellCallCap } = await import("@/lib/tts/sowell-voice");
    const planned = planKokoroBookLanes({
      configured: sowellBookLanes(),
      fleet: sowellCallCap(),
      activeBooks: 1,
      remainingSections: total,
      rank: 0,
    });
    expect(Number.isFinite(sowellCallCap())).toBe(true);
    // TTS_SECTIONS_PER_TICK does not lower the host in-flight cap.
    expect(sowellBookLanes()).toBe(sowellCallCap());
    expect(planned).toBeGreaterThan(8);
    // Peak can sit under the wave-rounded plan when sections finish as the
    // last lanes are still claiming. It stays above the old Edge tick (8)
    // once the live ramp has grown, and never exceeds the host cap.
    expect(peak).toBeLessThanOrEqual(sowellCallCap());
    expect(peak).toBeGreaterThan(1);
    expect(row?.status).toBe("ready");
  }, 30_000);

  it("skips the concat placement when the rolling file already covers the book", async () => {
    process.env.TTS_LIVE_JOIN = "1";
    await seedKokoroJob(JOB_ID, USER_A, "drew", "The harbor was quiet after the rain. ".repeat(15));
    await installKokoroProvider(async () => ({
      audio: fakeMp3(),
      contentType: "audio/mpeg",
    }));
    const live = await import("@/lib/tts/live-join");
    vi.spyOn(live, "extendLiveJoin").mockResolvedValue(null);
    vi.spyOn(live, "liveJoinCovers").mockResolvedValue(true);
    vi.spyOn(live, "awaitLiveJoin").mockResolvedValue(true);
    const finalize = vi.spyOn(live, "finalizeLiveJoin").mockImplementation(
      async ({ outputPrefix, total }) => ({
        path: `${outputPrefix}/full.mp3`,
        joined: total,
        totalSeconds: 120,
        sectionStarts: [0],
        durationSeconds: 120,
        chapters: [],
      })
    );
    const runner = await import("@/lib/cpu/runner");
    const hold = vi.spyOn(runner, "holdBookConcat");
    const concat = await import("@/lib/tts/concat-audio");
    const materialize = vi.spyOn(concat, "materializeFullAudiobook");
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    expect(finalize).toHaveBeenCalledOnce();
    expect(hold).not.toHaveBeenCalled();
    expect(materialize).not.toHaveBeenCalled();
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("ready");
    expect(row?.duration_seconds).toBe(120);
    expect(row?.audio_storage_path).toBe(`${finalize.mock.calls[0]?.[0].outputPrefix}/full.mp3`);
    expect(finalize.mock.calls[0]?.[0].outputPrefix).toContain(`/final/`);
  });

  it("publishes a rolling upload that completes after the finalize deadline", async () => {
    process.env.TTS_LIVE_JOIN = "1";
    process.env.LIVE_JOIN_AWAIT_MS = "250";
    const jobId = "eeeeeeee-0000-4000-8000-0000000000a3";
    await seedKokoroJob(jobId, USER_A, "drew", "The harbor was quiet after the rain. ".repeat(8));
    await installKokoroProvider(async () => ({ audio: fakeMp3(), contentType: "audio/mpeg" }));
    const { jobScratchDir, removeJobScratch } = await import("@/lib/tts/job-scratch");
    const scratch = jobScratchDir(jobId);
    const audio = fakeMp3();
    await mkdir(scratch, { recursive: true });
    await writeFile(path.join(scratch, "live.mp3"), audio);
    await writeFile(path.join(scratch, "live-join.json"), JSON.stringify({
      joined: 1, sectionStarts: [0], totalSeconds: 120,
    }));

    const live = await import("@/lib/tts/live-join");
    vi.spyOn(live, "extendLiveJoin").mockResolvedValue(null);
    const seal = vi.spyOn(live, "sealLiveJoinUploads");
    const storage = await import("@/lib/storage");
    const uploadFromPath = storage.uploadFileFromPath;
    let rollingPath: string | undefined;
    let releaseUpload!: () => void;
    const pending = new Promise<void>((resolve) => { releaseUpload = resolve; });
    vi.spyOn(storage, "uploadFileFromPath").mockImplementation(async (...args) => {
      rollingPath = `${args[0]}/${args[1]}`;
      await pending;
      return uploadFromPath(...args);
    });
    const materialize = await stubConcat();
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(jobId, { deadlineMs: Date.now() + 30_000 });
    try {
      await vi.waitFor(() => expect(rollingPath).toMatch(/\/final\/[^/]+-rolling\/full\.mp3$/));
      await vi.waitFor(() => expect(seal).toHaveBeenCalledWith(jobId));
      expect((await jobRow(jobId))?.audio_storage_path).toBeNull();
      releaseUpload();
      await tick;
      const row = await jobRow(jobId);
      expect(row?.audio_storage_path).toBe(rollingPath);
      expect(row?.duration_seconds).toBe(120);
      expect(await storage.downloadFile(rollingPath!)).toEqual(audio);
      expect(materialize).not.toHaveBeenCalled();
    } finally {
      releaseUpload();
      await tick.catch(() => undefined);
      await removeJobScratch(jobId);
    }
  }, 30_000);

  it("admits 64 kokoro calls so one book can fill 16 containers", async () => {
    const slots = await import("@/lib/tts/provider-slots");
    const db = {
      execute: (sql: string, args?: (string | number | null)[]) => execute(sql, args),
      queryOne: async () => null,
    };
    for (let lane = 0; lane < 64; lane++) {
      const slot = await slots.tryAcquireProviderSlot(db, {
        provider: "kokoro",
        cap: 64,
        ownerToken: `lane-${lane}`,
        ttlSeconds: 90,
      });
      expect(slot).toBe(lane);
    }
    const overflow = await slots.tryAcquireProviderSlot(db, {
      provider: "kokoro",
      cap: 64,
      ownerToken: "overflow",
      ttlSeconds: 90,
    });
    expect(overflow).toBeNull();
  });

  it("renders later sections while a live join is still pending", async () => {
    process.env.TTS_LIVE_JOIN = "1";
    await seedKokoroJob();
    let releaseJoin: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseJoin = resolve;
    });
    let joins = 0;
    const live = await import("@/lib/tts/live-join");
    vi.spyOn(live, "extendLiveJoin").mockImplementation(() => {
      joins += 1;
      return gate.then(() => null);
    });
    const publish = await import("@/lib/cpu/section-publish");
    vi.spyOn(publish, "commitSectionAudio").mockImplementation(async (input) => {
      const { uploadFile } = await import("@/lib/storage");
      const uploaded = await uploadFile(
        `audiobooks/${input.jobId}`,
        `sections/${String(input.index).padStart(4, "0")}.mp3`,
        input.audio,
        "audio/mpeg"
      );
      return {
        ready: true,
        path: uploaded.path,
        contentType: "audio/mpeg",
        mastered: true,
      };
    });
    let calls = 0;
    await installKokoroProvider(async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { audio: fakeMp3(), contentType: "audio/mpeg" };
    });
    await stubConcat();
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const first = processTakehomeTick(JOB_ID, {
      sectionsPerTick: 4,
      deadlineMs: Date.now() + 30_000,
    });
    const raced = await Promise.race([
      first.then(() => "done" as const),
      new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 3_000)),
    ]);
    expect(raced).toBe("done");
    expect(joins).toBeGreaterThan(0);
    expect(calls).toBeGreaterThanOrEqual(4);
    const before = calls;
    const second = processTakehomeTick(JOB_ID, {
      sectionsPerTick: 4,
      deadlineMs: Date.now() + 30_000,
    });
    const started = Date.now();
    while (calls < before + 4 && Date.now() - started < 5_000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(calls).toBeGreaterThanOrEqual(before + 4);
    releaseJoin?.();
    await first;
    await second;
  });

  it("assembles the book while a live join is still pending", async () => {
    process.env.TTS_LIVE_JOIN = "1";
    process.env.KOKORO_RUNTIME = "onnx";
    await seedKokoroJob();
    const live = await import("@/lib/tts/live-join");
    vi.spyOn(live, "extendLiveJoin").mockImplementation(() => new Promise(() => undefined));
    vi.spyOn(live, "liveJoinCovers").mockResolvedValue(false);
    vi.spyOn(live, "finalizeLiveJoin").mockResolvedValue(null);
    const materialize = await stubConcat();
    await installKokoroProvider(async () => ({
      audio: fakeMp3(),
      contentType: "audio/mpeg",
    }));
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    expect(materialize).toHaveBeenCalled();
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("ready");
    expect(row?.audio_storage_path).toBe(`audiobooks/${JOB_ID}/full.mp3`);
  }, 30_000);

  it("does not start a worker live join for a Kokoro book when isolation is on", async () => {
    process.env.TTS_LIVE_JOIN = "1";
    process.env.KOKORO_ISOLATE_IO = "1";
    process.env.KOKORO_RUNTIME = "onnx";
    await seedKokoroJob();
    const live = await import("@/lib/tts/live-join");
    const join = vi.spyOn(live, "extendLiveJoin");
    const materialize = await stubConcat();
    await installKokoroProvider(async () => ({
      audio: fakeMp3(),
      contentType: "audio/mpeg",
    }));
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    expect(join).not.toHaveBeenCalled();
    expect(materialize).toHaveBeenCalled();
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("ready");
  });

  it("finishes a section-parts book while the playlist writer is stuck", async () => {
    process.env.TTS_LIVE_JOIN = "1";
    const jobId = "eeeeeeee-0000-4000-8000-0000000000a1";
    await seedKokoroJob(jobId);
    const storage = await import("@/lib/storage");
    await storage.uploadFile(
      `audiobooks/${jobId}`,
      "live.m3u8",
      Buffer.from("#EXTM3U\n#ECH-PARTS:section\n#EXT-X-PLAYLIST-TYPE:EVENT\n"),
      "application/vnd.apple.mpegurl"
    );
    const originalCopy = storage.copyFile;
    let releaseHang: () => void = () => {};
    const hang = new Promise<void>((resolve) => {
      releaseHang = () => resolve();
    });
    let hung = false;
    vi.spyOn(storage, "copyFile").mockImplementation(async (from: string, to: string) => {
      if (from.includes("/sections/")) {
        hung = true;
        await hang;
      }
      return originalCopy(from, to);
    });
    const live = await import("@/lib/tts/live-join");
    let playlistSettled = false;
    void live
      .syncLiveSectionPlaylist(jobId, [
        {
          index: 0,
          path: `audiobooks/${jobId}/sections/0000.mp3`,
          status: "ready",
          mastered: true,
        },
      ])
      .catch(() => undefined)
      .finally(() => {
        playlistSettled = true;
      });
    await vi.waitFor(() => expect(hung).toBe(true));
    // The playlist writer is stuck on the section read, on its own queue.
    expect(playlistSettled).toBe(false);
    expect(await live.awaitLiveJoin(jobId, 40)).toBe(true);
    let statusAtJoin: string | null = null;
    const concat = await import("@/lib/tts/concat-audio");
    const materialize = vi
      .spyOn(concat, "materializeFullAudiobook")
      .mockImplementation(async (jobId, _segments, _total, opts) => {
        statusAtJoin = (await jobRow(jobId))?.status ?? null;
        const path = `audiobooks/${jobId}/full.mp3`;
        await opts?.onDryUploaded?.(path);
        return path;
      });
    await installKokoroProvider(async () => ({
      audio: fakeMp3(),
      contentType: "audio/mpeg",
    }));
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const started = Date.now();
    try {
      await processTakehomeTick(jobId, { deadlineMs: Date.now() + 30_000 });
    } finally {
      releaseHang();
    }
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(materialize).toHaveBeenCalled();
    expect(statusAtJoin).toBe("ready");
    expect((await jobRow(jobId))?.status).toBe("ready");
  }, 30_000);

  it("stops waiting on a rolling flush and assembles the book", async () => {
    process.env.TTS_LIVE_JOIN = "1";
    process.env.LIVE_JOIN_AWAIT_MS = "200";
    const jobId = "eeeeeeee-0000-4000-8000-0000000000a2";
    await seedKokoroJob(jobId);
    const live = await import("@/lib/tts/live-join");
    vi.spyOn(live, "playlistUsesSectionParts").mockResolvedValue(false);
    vi.spyOn(live, "liveJoinCovers").mockResolvedValue(true);
    vi.spyOn(live, "extendLiveJoin").mockImplementation(
      () => new Promise(() => undefined)
    );
    vi.spyOn(live, "finalizeLiveJoin").mockResolvedValue(null);
    const order: string[] = [];
    const realSupersede = live.supersedeLiveJoin;
    vi.spyOn(live, "supersedeLiveJoin").mockImplementation((id: string) => {
      order.push("supersede");
      realSupersede(id);
    });
    const realSeal = live.sealLiveJoinUploads;
    vi.spyOn(live, "sealLiveJoinUploads").mockImplementation(async (id: string) => {
      order.push("seal");
      await realSeal(id);
    });
    const materialize = await stubConcat();
    materialize.mockImplementation(async (id, _segments, _total, opts) => {
      order.push("materialize");
      const path = `audiobooks/${id}/full.mp3`;
      await opts?.onDryUploaded?.(path);
      return path;
    });
    await installKokoroProvider(async () => ({
      audio: fakeMp3(),
      contentType: "audio/mpeg",
    }));
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const started = Date.now();
    await processTakehomeTick(jobId, { deadlineMs: Date.now() + 30_000 });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(materialize).toHaveBeenCalled();
    const sealed = order.indexOf("seal");
    expect(order[sealed - 1]).toBe("supersede");
    expect(order.indexOf("materialize")).toBeGreaterThan(sealed);
    expect((await jobRow(jobId))?.status).toBe("ready");
  }, 30_000);

  it("keeps a lone ONNX book inside the per-book cap when it has more than 32 sections", async () => {
    process.env.KOKORO_RUNTIME = "onnx";
    delete process.env.SOWELL_BOOK_LANES;
    const text = Array.from(
      { length: 40 },
      (_, index) => `Chapter ${index + 1}. ${"The harbor was quiet after the rain. ".repeat(12)}`
    ).join("\n\n");
    const pdfPath = await seedUpload({ id: JOB_ID, userId: USER_A, text });
    await seedJob({
      id: JOB_ID,
      userId: USER_A,
      pdfStoragePath: pdfPath,
      ttsProvider: "drew",
      catalogVoiceId: "drew",
      providerVoiceId: "drew",
      model: "kokoro/drew",
    });
    let active = 0;
    let peak = 0;
    await installKokoroProvider(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 400));
      active -= 1;
      return { audio: fakeMp3(), contentType: "audio/mpeg" };
    });
    await stubConcat();
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    const row = await jobRow(JOB_ID);
    const total = Number(row?.total_sections ?? 0);
    expect(total).toBeGreaterThan(32);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(64);
    expect(row?.status).toBe("ready");
  });

  it("claims section 0 first so first audio is still early", async () => {
    await seedKokoroJob();
    const fake = await installKokoroProvider(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { audio: fakeMp3(), contentType: "audio/mpeg" };
    });
    await stubConcat();
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    // Lowest-first claim order: the first section spoken is index 0.
    expect(fake.calls[0]!.sectionIndex).toBe(0);
  });

  it("does not POST later sections while section 0's claim write is still in flight", async () => {
    await seedKokoroJob();
    const posted: number[] = [];
    let releaseOpeners!: () => void;
    const openersHeld = new Promise<void>((resolve) => {
      releaseOpeners = resolve;
    });
    const fake = await installKokoroProvider(async (input) => {
      const index = input.sectionIndex ?? 0;
      posted.push(index);
      if (index <= 1) await openersHeld;
      return { audio: fakeMp3(), contentType: "audio/mpeg" };
    });
    await stubConcat();

    const turso = await import("@/lib/turso");
    const realExecute = turso.execute.bind(turso);
    let delayedClaim = false;
    vi.spyOn(turso, "execute").mockImplementation(async (sql, args) => {
      const text = String(sql);
      const claimWrite =
        text.includes("UPDATE jobs SET next_section_index") &&
        text.includes("total_sections") &&
        !text.includes("segments_json");
      if (claimWrite && !delayedClaim && posted.length === 0) {
        delayedClaim = true;
        await new Promise((resolve) => setTimeout(resolve, 250));
        // Parked lanes used to wake during this write and POST 1, 2+.
        expect(posted).toEqual([]);
      }
      return realExecute(sql, args);
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    try {
      await vi.waitFor(() => {
        expect(delayedClaim).toBe(true);
      }, { timeout: 15_000, interval: 20 });
      await vi.waitFor(() => {
        expect(posted).toContain(0);
        expect(posted).toContain(1);
      }, { timeout: 15_000, interval: 20 });
      expect(posted[0]).toBe(0);
      await vi.waitFor(() => {
        expect(posted.some((index) => index > 1)).toBe(true);
      }, { timeout: 15_000, interval: 20 });
      releaseOpeners();
      await tick;
      expect(fake.calls[0]!.sectionIndex).toBe(0);
    } finally {
      releaseOpeners();
      await tick.catch(() => undefined);
    }
  }, 30_000);

  it("does not start later sections until section 0 and then section 1 are in flight", async () => {
    await seedKokoroJob();
    const started: number[] = [];
    let laterBeforeOpeners = false;
    let releaseOpeners!: () => void;
    const openersHeld = new Promise<void>((resolve) => {
      releaseOpeners = resolve;
    });
    const fake = await installKokoroProvider(async (input) => {
      const index = input.sectionIndex ?? 0;
      if (index > 0 && !started.includes(0)) laterBeforeOpeners = true;
      if (index > 1 && !started.includes(1)) laterBeforeOpeners = true;
      started.push(index);
      if (index <= 1) await openersHeld;
      return { audio: fakeMp3(), contentType: "audio/mpeg" };
    });
    await stubConcat();
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    try {
      await vi.waitFor(() => {
        expect(started).toContain(0);
        expect(started).toContain(1);
      }, { timeout: 15_000, interval: 20 });
      expect(started[0]).toBe(0);
      expect(laterBeforeOpeners).toBe(false);
      releaseOpeners();
      await tick;
      expect(fake.calls[0]!.sectionIndex).toBe(0);
      expect(laterBeforeOpeners).toBe(false);
    } finally {
      releaseOpeners();
      await tick.catch(() => undefined);
    }
  }, 30_000);

  it("preserves section order in the stored map and object names", async () => {
    await seedKokoroJob();
    await installKokoroProvider(async (input) => {
      // Later sections finish faster than earlier ones: completion order must
      // not leak into storage or the map.
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, 30 - (input.sectionIndex ?? 0) * 2))
      );
      return { audio: fakeMp3(), contentType: "audio/mpeg" };
    });
    await stubConcat();
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    const row = await jobRow(JOB_ID);
    const segments = segmentsOf(row);
    const total = Number(row?.total_sections ?? 0);
    expect(segments.map((s) => s.index)).toEqual(
      Array.from({ length: total }, (_, i) => i)
    );
    for (const segment of segments) {
      expect(segment.status).toBe("ready");
      expect(segment.path).toMatch(new RegExp(`sections/${String(segment.index).padStart(4, "0")}\\.`));
    }
  });

  it("masters a finished section while the next one is still rendering", async () => {
    await seedKokoroJob();
    const publish = await import("@/lib/cpu/section-publish");
    let stores = 0;
    let peakStores = 0;
    let rendersInFlight = 0;
    let storeStartedDuringRender = false;
    const storeSpy = vi
      .spyOn(publish, "commitSectionAudio")
      .mockImplementation(async (input) => {
        stores += 1;
        peakStores = Math.max(peakStores, stores);
        if (rendersInFlight > 0) storeStartedDuringRender = true;
        await new Promise((resolve) => setTimeout(resolve, 15));
        const { uploadFile } = await import("@/lib/storage");
        const uploaded = await uploadFile(
          `audiobooks/${input.jobId}`,
          `sections/${String(input.index).padStart(4, "0")}.mp3`,
          input.audio,
          "audio/mpeg"
        );
        stores -= 1;
        return {
          ready: true,
          path: uploaded.path,
          contentType: "audio/mpeg",
          mastered: false,
        };
      });
    await installKokoroProvider(async () => {
      rendersInFlight += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      rendersInFlight -= 1;
      return { audio: fakeMp3(), contentType: "audio/mpeg" };
    });
    await stubConcat();

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const result = await processTakehomeTick(JOB_ID, {
      deadlineMs: Date.now() + 60_000,
    });

    const row = await jobRow(JOB_ID);
    expect(result.done).toBe(true);
    expect(row?.status).toBe("ready");
    expect(storeSpy).toHaveBeenCalled();
    // A mastering step ran while a section was still being spoken: the lane
    // was not held through ffmpeg.
    expect(storeStartedDuringRender).toBe(true);
    // Masters overlapped each other too, not just speech.
    expect(peakStores).toBeGreaterThan(1);
  });

  it("does not burn section attempts when Kokoro answers 429", async () => {
    process.env.KOKORO_BUSY_BUDGET_MS = "0";
    await seedKokoroJob();
    await installKokoroProvider(async () => {
      throw new Error("Drew TTS 429: busy");
    });
    await stubConcat();

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 30_000 });

    const row = await jobRow(JOB_ID);
    expect(row?.status).not.toBe("failed");
    const segments = JSON.parse(String(row?.segments_json || "[]")) as Array<{
      status: string;
      attempts?: number;
    }>;
    expect(segments.every((segment) => segment.status !== "failed")).toBe(true);
    expect(segments.every((segment) => (segment.attempts ?? 0) === 0)).toBe(true);
    delete process.env.KOKORO_BUSY_BUDGET_MS;
  });

  it("retries a 429 take and still finishes the book", async () => {
    await seedKokoroJob();
    const seen = new Map<number, number>();
    const fake = await installKokoroProvider(async (input) => {
      const index = input.sectionIndex ?? 0;
      const attempt = (seen.get(index) ?? 0) + 1;
      seen.set(index, attempt);
      if (attempt === 1) throw new Error("Drew TTS 429: busy");
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { audio: fakeMp3(), contentType: "audio/mpeg" };
    });
    await stubConcat();

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 120_000 });

    const row = await jobRow(JOB_ID);
    const total = Number(row?.total_sections ?? 0);
    expect(row?.status).toBe("ready");
    expect(segmentsOf(row)).toHaveLength(total);
    // Every first take was refused once and retried in place: no section was
    // left behind and no lane failed the book.
    expect(fake.calls.length).toBeGreaterThanOrEqual(total * 2);
  });

  it("does not wait on leftover kokoro slot rows from a retired fleet cap", async () => {
    await seedKokoroJob();
    const slots = await import("@/lib/tts/provider-slots");
    for (let i = 0; i < 16; i++) {
      const slot = await slots.tryAcquireProviderSlot(
        {
          execute: (sql, args) => execute(sql, args),
          queryOne: async () => null,
        },
        {
          provider: "kokoro",
          cap: 16,
          ownerToken: "another-worker",
          ttlSeconds: 90,
        }
      );
      expect(slot).not.toBeNull();
    }
    const fake = await installKokoroProvider(async () => ({
      audio: fakeMp3(),
      contentType: "audio/mpeg",
    }));
    await stubConcat();
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, {
      deadlineMs: Date.now() + 60_000,
    });
    expect(fake.calls.length).toBeGreaterThan(1);
    const row = await jobRow(JOB_ID);
    expect(row?.status).not.toBe("failed");
  });

  it("holds the shared kokoro permit up to the host in-flight cap", async () => {
    const slots = await import("@/lib/tts/provider-slots");
    const held = await slots.holdListenerSlot("drew", 8);
    expect(held).not.toBeNull();
    await held?.release();
    const perVoice = await slots.tryAcquireProviderSlot(
      {
        execute: (sql, args) => execute(sql, args),
        queryOne: async () => null,
      },
      { provider: "drew", cap: 5, ownerToken: "x", ttlSeconds: 90 }
    );
    expect(perVoice).toBe(0);
  });

  it("shares the fleet between two books instead of starving one", async () => {
    await seedKokoroJob();
    await seedKokoroJob(OTHER_JOB_ID, USER_B, "arthur");
    const fake = await installKokoroProvider(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { audio: fakeMp3(), contentType: "audio/mpeg" };
    });
    await stubConcat();
    const { countOtherKokoroBooks } = await import("@/lib/tts/process-job");
    expect(await countOtherKokoroBooks(JOB_ID)).toBe(1);
    expect(await countOtherKokoroBooks(OTHER_JOB_ID)).toBe(1);
    expect(fake.calls).toHaveLength(0);
  });

  it("ranks the older book first so an uneven split never favours a newcomer", async () => {
    await seedKokoroJob();
    await seedKokoroJob(OTHER_JOB_ID, USER_B, "arthur");
    // Make the ordering explicit and stable, then confirm the rank query
    // reads it: the older row ranks 0, the newer one 1.
    await execute(`UPDATE jobs SET created_at = ? WHERE id = ?`, [1_000, JOB_ID]);
    await execute(`UPDATE jobs SET created_at = ? WHERE id = ?`, [2_000, OTHER_JOB_ID]);
    const { kokoroFairnessRank } = await import("@/lib/tts/process-job");
    expect(await kokoroFairnessRank(JOB_ID, 1_000)).toBe(0);
    expect(await kokoroFairnessRank(OTHER_JOB_ID, 2_000)).toBe(1);
  });

  it("retries a silent take instead of storing it", async () => {
    await seedKokoroJob();
    const seen = new Map<number, number>();
    const fake = await installKokoroProvider(async (input) => {
      const index = input.sectionIndex ?? 0;
      const attempt = (seen.get(index) ?? 0) + 1;
      seen.set(index, attempt);
      if (attempt === 1) {
        // A bare 44-byte WAV header: the classic silent success. The audio
        // guard must refuse it and speak the section again.
        const { emptyWav } = await import("@/test/harness");
        return { audio: emptyWav(), contentType: "audio/wav" };
      }
      return { audio: fakeMp3(), contentType: "audio/mpeg" };
    });
    await stubConcat();
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 120_000 });

    const row = await jobRow(JOB_ID);
    const total = Number(row?.total_sections ?? 0);
    expect(row?.status).toBe("ready");
    expect(segmentsOf(row)).toHaveLength(total);
    // Every section was re-spoken once: no silent take reached storage.
    expect(fake.calls.length).toBeGreaterThanOrEqual(total * 2);
  });

  it("resumes from the durable rows when a tick stops with work remaining", async () => {
    await seedKokoroJob();
    await installKokoroProvider(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { audio: fakeMp3(), contentType: "audio/mpeg" };
    });
    const { processTakehomeTick } = await import("@/lib/tts/process-job");

    // A tight first tick claims two sections and hands the book back. This is
    // the same shape as a worker that died mid-pool: what finished is in the
    // DB, the rest is unclaimed.
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 2 });
    const afterFirst = await jobRow(JOB_ID);
    const stored = segmentsOf(afterFirst).filter((s) => s.status === "ready");
    expect(stored).toHaveLength(2);
    expect(afterFirst?.status).not.toBe("ready");
    expect(afterFirst?.processing_lease_token).toBeNull();

    // A fresh worker (new fake adapter, new module state) claims the
    // remainder. Sections already stored are never spoken again.
    const second = await installKokoroProvider(async () => ({
      audio: fakeMp3(),
      contentType: "audio/mpeg",
    }));
    await stubConcat();
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 120_000 });

    const readyEarlier = new Set(stored.map((segment) => segment.index));
    expect(second.calls.length).toBeGreaterThan(0);
    for (const call of second.calls) {
      expect(readyEarlier.has(call.sectionIndex ?? 0)).toBe(false);
    }
    const finalRow = await jobRow(JOB_ID);
    const total = Number(finalRow?.total_sections ?? 0);
    expect(finalRow?.status).toBe("ready");
    expect(segmentsOf(finalRow)).toHaveLength(total);
  });
});

describe("Kokoro CPU section sizing", () => {
  const SIZING_JOB = "dddddddd-0000-4000-8000-0000000000aa";
  const SIZING_OTHER = "dddddddd-0000-4000-8000-0000000000bb";

  function charsPerSection(texts: string[]) {
    return texts.map((text) => text.length);
  }

  async function sectionsFor(provider: "drew" | "sowell" | "arthur") {
    await seedKokoroJob(SIZING_JOB, USER_A, provider);
    const fake = await installKokoroProvider(async () => ({
      audio: fakeMp3(),
      contentType: "audio/mpeg",
    }));
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const { readFile } = await import("node:fs/promises");
    const { downloadFile } = await import("@/lib/storage");
    void readFile;
    await processTakehomeTick(SIZING_JOB, { sectionsPerTick: 1 });
    const frozenJson = (
      await downloadFile(`audiobooks/${SIZING_JOB}/sections.json`)
    ).toString("utf8");
    const sections = JSON.parse(frozenJson) as { index: number; text: string }[];
    return { sections, calls: fake.calls.length };
  }

  it("packs a Kokoro book at ~700 chars with a short first section", async () => {
    const { sections } = await sectionsFor("drew");
    const lengths = charsPerSection(sections.map((section) => section.text));
    // The measured book is ~15.7k chars. At 2,000 it was 11 sections; at 700
    // it is roughly three times that, which is the point of the change.
    expect(sections.length).toBeGreaterThanOrEqual(18);
    // The opening is short so first audio lands fast, and shorter than the
    // steady sections that follow it.
    const steady = lengths.slice(2);
    const avg = steady.reduce((a, b) => a + b, 0) / steady.length;
    expect(lengths[0]).toBeLessThanOrEqual(450);
    expect(lengths[0]).toBeLessThan(avg);
    // Steady sections sit around the target, and none exceeds the hard max
    // (target + 200 slack, capped at the container's 2,000). The final
    // section may be a short remainder.
    for (const length of steady.slice(0, -1)) {
      expect(length).toBeLessThanOrEqual(2000);
      expect(length).toBeGreaterThan(300);
    }
    expect(avg).toBeLessThan(800);
  });

  it("honours KOKORO_CPU_SECTION_CHARS for a Kokoro book", async () => {
    process.env.KOKORO_CPU_SECTION_CHARS = "1200";
    try {
      const { sections } = await sectionsFor("arthur");
      const lengths = charsPerSection(sections.map((section) => section.text));
      const steady = lengths.slice(2);
      const avg = steady.reduce((a, b) => a + b, 0) / steady.length;
      expect(avg).toBeGreaterThan(900);
      expect(avg).toBeLessThan(1300);
    } finally {
      delete process.env.KOKORO_CPU_SECTION_CHARS;
    }
  });

  it("leaves an Edge book on its own packing", async () => {
    const pdfPath = await seedUpload({
      id: SIZING_OTHER,
      userId: USER_B,
      text: BOOK_TEXT,
    });
    await seedJob({
      id: SIZING_OTHER,
      userId: USER_B,
      pdfStoragePath: pdfPath,
      ttsProvider: "edge",
      catalogVoiceId: "ava",
      providerVoiceId: "en-US-AvaNeural",
      model: "edge/en-US-AvaNeural",
    });
    const providers = await import("@/lib/tts/providers");
    const fake = createFakeProvider(async () => ({
      audio: fakeMp3(),
      contentType: "audio/mpeg",
    }));
    fake.id = "edge";
    vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(fake);
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(SIZING_OTHER, { sectionsPerTick: 1 });
    const { downloadFile } = await import("@/lib/storage");
    const sections = JSON.parse(
      (await downloadFile(`audiobooks/${SIZING_OTHER}/sections.json`)).toString("utf8")
    ) as { text: string }[];
    // Edge keeps its ~2,000-char/8-wave packing: far fewer sections than the
    // Kokoro book made from the same text.
    expect(sections.length).toBeLessThan(18);
  });
});

const RUNTIME_MISMATCH =
  "Drew endpoint runtime was torch, not onnx. The audio was not stored.";

describe("Drew section faults that must not become permanent skips", () => {
  async function seedShortDrew() {
    const pdfPath = await seedUpload({
      id: JOB_ID,
      userId: USER_A,
      text: "One short sentence about the harbor.",
    });
    await seedJob({
      id: JOB_ID,
      userId: USER_A,
      pdfStoragePath: pdfPath,
      ttsProvider: "drew",
      catalogVoiceId: "drew",
      providerVoiceId: "drew",
      model: "kokoro/drew",
    });
  }

  it("holds a runtime mismatch without spending the section attempt", async () => {
    await seedShortDrew();
    const fake = await installKokoroProvider(() => {
      throw new Error(RUNTIME_MISMATCH);
    });
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const result = await processTakehomeTick(JOB_ID, { sectionsPerTick: 8 });
    const row = await jobRow(JOB_ID);
    expect(fake.calls.length).toBe(1);
    expect(result.deferred).toBe(true);
    expect(row?.status).toBe("queued");
    expect(row?.processing_lease_token ?? null).toBeNull();
    expect(Number(row?.clone_wait_started_at ?? 0)).toBeGreaterThan(0);
    expect(segmentsOf(row).some((segment) => segment.status === "failed")).toBe(false);
    expect(segmentsOf(row).some((segment) => segment.status === "retry")).toBe(false);
  });

  it("stops a book whose runtime has been wrong for the whole hold budget", async () => {
    await seedShortDrew();
    await execute(
      `UPDATE jobs SET clone_wait_started_at = unixepoch() - 200,
         error_message = ? WHERE id = ?`,
      [RUNTIME_MISMATCH, JOB_ID]
    );
    const fake = await installKokoroProvider(() => {
      throw new Error(RUNTIME_MISMATCH);
    });
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const result = await processTakehomeTick(JOB_ID, { sectionsPerTick: 8 });
    const row = await jobRow(JOB_ID);
    expect(fake.calls.length).toBe(0);
    expect(result.done).toBe(true);
    expect(row?.status).toBe("failed");
    expect(String(row?.error_message)).toContain("wrong runtime");
  });

  it("does not count an already-in-flight refusal as a failed attempt", async () => {
    await seedShortDrew();
    const { RemoteCallRefused } = await import("@/lib/remote/types");
    const fake = await installKokoroProvider(() => {
      throw new RemoteCallRefused(
        "A remote call for this section is already in flight.",
        "in_flight"
      );
    });
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const result = await processTakehomeTick(JOB_ID, { sectionsPerTick: 8 });
    const row = await jobRow(JOB_ID);
    expect(fake.calls.length).toBe(1);
    expect(result.deferred).toBe(true);
    expect(row?.status).toBe("queued");
    expect(row?.processing_lease_token ?? null).toBeNull();
    expect(segmentsOf(row).some((segment) => segment.status === "failed")).toBe(false);
    expect(segmentsOf(row).some((segment) => segment.status === "retry")).toBe(false);
  });

  it("stops a book whose voice call stayed in flight for the whole hold budget", async () => {
    await seedShortDrew();
    await execute(
      `UPDATE jobs SET clone_wait_started_at = unixepoch() - 200,
         error_message = ? WHERE id = ?`,
      ["A remote call for this section is already in flight.", JOB_ID]
    );
    const fake = await installKokoroProvider(() => {
      throw new Error("should not be called");
    });
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const result = await processTakehomeTick(JOB_ID, { sectionsPerTick: 8 });
    const row = await jobRow(JOB_ID);
    expect(fake.calls.length).toBe(0);
    expect(result.done).toBe(true);
    expect(row?.status).toBe("failed");
    expect(String(row?.error_message)).toContain("never finished");
  });

  it("clears a stale kokoro flight when the book fails", async () => {
    await seedShortDrew();
    const remote = await import("@/lib/remote/layer");
    remote.resetRemoteLayerForTests();
    const admitted = remote.admitRemoteCall({
      provider: "kokoro",
      path: "book",
      jobId: JOB_ID,
      sections: ["8:stale"],
    });
    expect(admitted.kind).toBe("start");
    if (admitted.kind === "start") admitted.finish("still_live");
    await installKokoroProvider(() => {
      throw new Error("400 bad request");
    });
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("failed");
    expect(
      remote.remoteFlights().some(
        (flight) =>
          flight.jobId === JOB_ID &&
          (flight.status === "still_live" || flight.status === "running")
      )
    ).toBe(false);
  });
});

/** A real 16-bit mono WAV, so playNow's local master has audible samples. */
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

function listenAcceptOnly(): Promise<{ server: Server; url: string }> {
  const server = createServer((_req, res) => {
    res.writeHead(202, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, accepted: true }));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ server, url: `http://127.0.0.1:${port}/` });
    });
  });
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function landMaster(jobId: string, index: number): Promise<void> {
  const name = `${String(index).padStart(4, "0")}.mp3`;
  await uploadFile(`audiobooks/${jobId}/sections`, name, fakeMp3(2048, index + 1), "audio/mpeg");
  await execute(`UPDATE cpu_tasks SET status = 'done' WHERE id = ?`, [
    `master:${jobId}:${index}`,
  ]);
}

describe("Kokoro Modal CPU masters during the rolling pool", () => {
  it("recovers a held playNow section 0 from the stored MP3 and writes live.m3u8", async () => {
    process.env.TTS_LIVE_JOIN = "1";
    process.env.TTS_SECTION_MASTER = "1";
    const short = "The harbor was quiet after the rain. ".repeat(20);
    await seedKokoroJob(JOB_ID, USER_A, "drew", short);
    const sectionPath = `audiobooks/${JOB_ID}/sections/0000.mp3`;
    await uploadFile(
      `audiobooks/${JOB_ID}/sections`,
      "0000.mp3",
      fakeMp3(2048, 1),
      "audio/mpeg"
    );
    await execute(`UPDATE jobs SET segments_json = ?, next_section_index = 1 WHERE id = ?`, [
      JSON.stringify([
        {
          index: 0,
          path: sectionPath,
          status: "mastering",
          contentType: "audio/mpeg",
          mastered: true,
        },
      ]),
      JOB_ID,
    ]);
    expect(await fileExists(`audiobooks/${JOB_ID}/live.m3u8`)).toBe(false);
    expect(await getCpuTask(`master:${JOB_ID}:0`)).toBeNull();

    const fake = await installKokoroProvider(async () => ({
      audio: fakeMp3(),
      contentType: "audio/mpeg",
    }));
    await stubConcat();
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 30_000 });

    expect(fake.calls.every((call) => (call.sectionIndex ?? 0) !== 0)).toBe(true);
    const row = await jobRow(JOB_ID);
    const stored = segmentsOf(row);
    expect(stored[0]).toMatchObject({ index: 0, status: "ready", path: sectionPath });
    expect(await fileExists(`audiobooks/${JOB_ID}/live.m3u8`)).toBe(true);
    const playlist = (await downloadFile(`audiobooks/${JOB_ID}/live.m3u8`)).toString("utf8");
    expect(playlist).toContain("live/0000.mp3");
    expect(row?.first_section_at).toEqual(expect.any(Number));
    expect(await getCpuTask(`master:${JOB_ID}:0`)).toBeNull();
  }, 30_000);

  it("publishes Kokoro section 0 with playNow and does not enqueue a Modal CPU master", async () => {
    process.env.TTS_SECTION_MASTER = "1";
    process.env.WORKER = "1";
    process.env.CPU_DISPATCH_ACCEPT_MS = "1000";
    await seedKokoroJob(JOB_ID, USER_A, "drew", "The harbor was quiet after the rain. ".repeat(20));
    const sectionMaster = await import("@/lib/tts/section-master");
    vi.spyOn(sectionMaster, "masterSectionBuffer").mockResolvedValue(fakeMp3());
    await installKokoroProvider(async () => ({
      audio: toneWav(),
      contentType: "audio/wav",
    }));
    await stubConcat();
    const live = await listenAcceptOnly();
    process.env.CPU_RUNNER = "modal";
    process.env.MODAL_CPU_URL = live.url;
    try {
      const { processTakehomeTick } = await import("@/lib/tts/process-job");
      await processTakehomeTick(JOB_ID, { sectionsPerTick: 1, deadlineMs: Date.now() + 30_000 });
      const row = await jobRow(JOB_ID);
      const stored = segmentsOf(row);
      expect(stored[0]).toMatchObject({ index: 0, status: "ready" });
      expect(stored[0]?.path).toBe(`audiobooks/${JOB_ID}/sections/0000.mp3`);
      expect(await fileExists(`audiobooks/${JOB_ID}/sections/0000.mp3`)).toBe(true);
      expect(await getCpuTask(`master:${JOB_ID}:0`)).toBeNull();
      expect(row?.first_section_at).toEqual(expect.any(Number));
    } finally {
      await closeServer(live.server);
    }
  });

  it("publishes Kokoro section 1 with playNow and does not enqueue a Modal CPU master", async () => {
    process.env.TTS_SECTION_MASTER = "1";
    process.env.WORKER = "1";
    process.env.CPU_DISPATCH_ACCEPT_MS = "1000";
    await seedKokoroJob(
      JOB_ID,
      USER_A,
      "drew",
      "The harbor was quiet after the rain. ".repeat(80)
    );
    const sectionMaster = await import("@/lib/tts/section-master");
    vi.spyOn(sectionMaster, "masterSectionBuffer").mockResolvedValue(fakeMp3());
    await installKokoroProvider(async () => ({
      audio: toneWav(),
      contentType: "audio/wav",
    }));
    await stubConcat();
    const live = await listenAcceptOnly();
    process.env.CPU_RUNNER = "modal";
    process.env.MODAL_CPU_URL = live.url;
    try {
      const { processTakehomeTick } = await import("@/lib/tts/process-job");
      await processTakehomeTick(JOB_ID, { sectionsPerTick: 2, deadlineMs: Date.now() + 30_000 });
      const stored = segmentsOf(await jobRow(JOB_ID));
      expect(stored.find((segment) => segment.index === 1)).toMatchObject({
        index: 1,
        status: "ready",
        path: `audiobooks/${JOB_ID}/sections/0001.mp3`,
      });
      expect(await fileExists(`audiobooks/${JOB_ID}/sections/0001.mp3`)).toBe(true);
      expect(await fileExists(`audiobooks/${JOB_ID}/sections/0001.wav`)).toBe(false);
      expect(await getCpuTask(`master:${JOB_ID}:1`)).toBeNull();
    } finally {
      await closeServer(live.server);
    }
  });

  it("publishes a later Kokoro section and writes live.m3u8 while the pool is still speaking", async () => {
    process.env.TTS_SECTION_MASTER = "1";
    process.env.WORKER = "1";
    process.env.TTS_LIVE_JOIN = "1";
    process.env.CPU_DISPATCH_ACCEPT_MS = "1000";
    process.env.MASTER_ADOPT_POLL_MS = "100";
    process.env.SOWELL_BOOK_LANES = "2";
    await seedKokoroJob(
      JOB_ID,
      USER_A,
      "drew",
      "The harbor was quiet after the rain. ".repeat(80)
    );
    const sectionMaster = await import("@/lib/tts/section-master");
    vi.spyOn(sectionMaster, "masterSectionBuffer").mockResolvedValue(fakeMp3());
    let releaseLater!: () => void;
    const laterHeld = new Promise<void>((resolve) => {
      releaseLater = resolve;
    });
    let laterStarted = 0;
    await installKokoroProvider(async (input) => {
      const index = input.sectionIndex ?? 0;
      if (index >= 3) {
        laterStarted += 1;
        await laterHeld;
      }
      return { audio: toneWav(), contentType: "audio/wav" };
    });
    await stubConcat();
    const live = await listenAcceptOnly();
    process.env.CPU_RUNNER = "modal";
    process.env.MODAL_CPU_URL = live.url;
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    let tickSettled = false;
    const tick = processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 }).finally(
      () => {
        tickSettled = true;
      }
    );
    try {
      await vi.waitFor(async () => {
        const stored = segmentsOf(await jobRow(JOB_ID));
        expect(stored.find((segment) => segment.index === 2)?.status).toBe("ready");
      }, { timeout: 15_000, interval: 50 });
      await vi.waitFor(() => {
        expect(laterStarted).toBeGreaterThan(0);
      }, { timeout: 15_000, interval: 50 });
      expect(tickSettled).toBe(false);
      expect(await getCpuTask(`master:${JOB_ID}:2`)).toBeNull();
      // The later lanes are still blocked, so this publish happened before
      // the rolling pool returned.
      expect(tickSettled).toBe(false);
      expect(laterStarted).toBeGreaterThan(0);
      // Section 2 can be ready while section 0 is still held as mastering
      // and `live.m3u8` is missing. The stamp is written in the same UPDATE
      // that publishes section 0 ready, so wait for that row, then check
      // the stamp once.
      await vi.waitFor(async () => {
        const stored = segmentsOf(await jobRow(JOB_ID));
        expect(stored.find((segment) => segment.index === 0)?.status).toBe("ready");
      }, { timeout: 8_000, interval: 50 });
      const row = await jobRow(JOB_ID);
      expect(segmentsOf(row).find((segment) => segment.index === 0)?.status).toBe("ready");
      expect(row?.first_section_at).toEqual(expect.any(Number));
      const { readHlsPlaylist } = await import("@/lib/player/live-playlist");
      await vi.waitFor(async () => {
        const playlist = readHlsPlaylist(
          (await downloadFile(`audiobooks/${JOB_ID}/live.m3u8`)).toString("utf8")
        );
        expect(playlist.segments.map((segment) => segment.uri)).toEqual(
          expect.arrayContaining(["live/0000.mp3", "live/0001.mp3", "live/0002.mp3"])
        );
      }, { timeout: 8_000, interval: 50 });
      expect(tickSettled).toBe(false);
    } finally {
      releaseLater();
      const row = await jobRow(JOB_ID);
      const total = Number(row?.total_sections ?? 0);
      for (let index = 2; index < Math.max(total, 3); index++) {
        if (await getCpuTask(`master:${JOB_ID}:${index}`)) {
          await landMaster(JOB_ID, index);
        }
      }
      await tick.catch(() => undefined);
      await closeServer(live.server);
    }
  }, 30_000);

  it("publishes a later Kokoro section without waiting on a CPU master", async () => {
    process.env.TTS_SECTION_MASTER = "1";
    process.env.WORKER = "1";
    process.env.CPU_DISPATCH_ACCEPT_MS = "1000";
    process.env.SOWELL_BOOK_LANES = "2";
    await seedKokoroJob(
      JOB_ID,
      USER_A,
      "drew",
      "The harbor was quiet after the rain. ".repeat(80)
    );
    let releaseLater!: () => void;
    const laterHeld = new Promise<void>((resolve) => {
      releaseLater = resolve;
    });
    await installKokoroProvider(async (input) => {
      const index = input.sectionIndex ?? 0;
      if (index >= 3) await laterHeld;
      return { audio: toneWav(), contentType: "audio/wav" };
    });
    await stubConcat();
    const live = await listenAcceptOnly();
    process.env.CPU_RUNNER = "modal";
    process.env.MODAL_CPU_URL = live.url;
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    try {
      await vi.waitFor(async () => {
        const stored = segmentsOf(await jobRow(JOB_ID));
        expect(stored.find((segment) => segment.index === 2)?.status).toBe("ready");
      }, { timeout: 15_000, interval: 50 });
      expect(await getCpuTask(`master:${JOB_ID}:2`)).toBeNull();
      releaseLater();
      await vi.waitFor(async () => {
        const stored = segmentsOf(await jobRow(JOB_ID));
        expect(stored.find((segment) => segment.index === 3)?.status).toBe("ready");
      }, { timeout: 8_000, interval: 25 });
      expect(await getCpuTask(`master:${JOB_ID}:3`)).toBeNull();
    } finally {
      releaseLater();
      await tick.catch(() => undefined);
      await closeServer(live.server);
    }
  }, 30_000);

  it("stops the adopter cleanly when the pool exits or the lease is lost", async () => {
    process.env.TTS_SECTION_MASTER = "1";
    process.env.WORKER = "1";
    process.env.CPU_DISPATCH_ACCEPT_MS = "1000";
    process.env.MASTER_ADOPT_POLL_MS = "100";
    const rejections: unknown[] = [];
    const onReject = (reason: unknown) => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onReject);
    await seedKokoroJob(JOB_ID, USER_A, "drew", "The harbor was quiet after the rain. ".repeat(20));
    const sectionMaster = await import("@/lib/tts/section-master");
    vi.spyOn(sectionMaster, "masterSectionBuffer").mockResolvedValue(fakeMp3());
    let started = 0;
    await installKokoroProvider(async () => {
      started += 1;
      await new Promise((resolve) => setTimeout(resolve, 400));
      return { audio: toneWav(), contentType: "audio/wav" };
    });
    await stubConcat();
    const live = await listenAcceptOnly();
    process.env.CPU_RUNNER = "modal";
    process.env.MODAL_CPU_URL = live.url;
    try {
      const { processTakehomeTick } = await import("@/lib/tts/process-job");
      const tick = processTakehomeTick(JOB_ID, {
        sectionsPerTick: 2,
        deadlineMs: Date.now() + 30_000,
      });
      await vi.waitFor(() => {
        expect(started).toBeGreaterThan(0);
      }, { timeout: 10_000, interval: 25 });
      await execute(
        `UPDATE jobs SET processing_lease_token = ?, lease_expires_at = unixepoch() + 90 WHERE id = ?`,
        ["stolen-lease-token", JOB_ID]
      );
      const result = await tick;
      expect(result.done).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(rejections).toEqual([]);

      await resetDatabase();
      started = 0;
      await seedKokoroJob(JOB_ID, USER_A, "drew", "The harbor was quiet after the rain. ".repeat(8));
      await installKokoroProvider(async () => ({
        audio: toneWav(),
        contentType: "audio/wav",
      }));
      const finished = await processTakehomeTick(JOB_ID, {
        sectionsPerTick: 1,
        deadlineMs: Date.now() + 30_000,
      });
      expect(finished.done).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onReject);
      await closeServer(live.server);
    }
  }, 30_000);

  it("dispatches section 0 through the real studio hydrate before the full pack finishes", async () => {
    let releasePack!: () => void;
    const packHeld = new Promise<void>((resolve) => {
      releasePack = resolve;
    });
    setFinishPackGateForTests(packHeld);
    await seedKokoroJob(JOB_ID, USER_A, "drew", BOOK_TEXT);
    let section0Started = false;
    let releaseSection0!: () => void;
    const section0Held = new Promise<void>((resolve) => {
      releaseSection0 = resolve;
    });
    await installKokoroProvider(async (input) => {
      if ((input.sectionIndex ?? 0) === 0) {
        section0Started = true;
        await section0Held;
      }
      return { audio: toneWav(), contentType: "audio/wav" };
    });
    await stubConcat();
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    try {
      await vi.waitFor(() => {
        expect(section0Started).toBe(true);
      }, { timeout: 15_000, interval: 25 });
      expect(await fileExists(`audiobooks/${JOB_ID}/sections.json`)).toBe(false);
    } finally {
      releaseSection0();
      releasePack();
      setFinishPackGateForTests(null);
      await tick.catch(() => undefined);
    }
  }, 30_000);
});
