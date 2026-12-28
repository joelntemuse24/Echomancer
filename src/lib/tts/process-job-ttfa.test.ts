import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  UPLOAD_ID_A,
  USER_A,
  createFakeProvider,
  jobRow,
  resetDatabase,
  seedJob,
  seedUpload,
} from "@/test/harness";
import { execute } from "@/lib/turso";

const JOB_ID = "cccccccc-0000-4000-8000-0000000000b1";

async function seedJacketJob() {
  const pdfPath = await seedUpload({
    id: UPLOAD_ID_A,
    userId: USER_A,
    text: "The harbor was quiet after the rain. ".repeat(30),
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

function segmentsOf(row: Record<string, unknown> | null) {
  return (JSON.parse(String(row?.segments_json || "[]")) as Array<{
    index: number;
    status: string;
    path?: string;
  }>).sort((a, b) => a.index - b.index);
}

beforeEach(async () => {
  vi.restoreAllMocks();
  await resetDatabase();
  process.env.TTS_SECTION_QA_ENABLED = "0";
  delete process.env.TTS_LIVE_JOIN;
  delete process.env.CPU_RUNNER;
  delete process.env.MODAL_CPU_URL;
  delete process.env.SOWELL_BOOK_LANES;
  delete process.env.KOKORO_RUNTIME;
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.TTS_SECTION_QA_ENABLED;
  delete process.env.TTS_LIVE_JOIN;
  delete process.env.LIVE_PLAYLIST_WAIT_MS;
  delete process.env.CPU_RUNNER;
  delete process.env.MODAL_CPU_URL;
  delete process.env.SOWELL_BOOK_LANES;
  delete process.env.KOKORO_RUNTIME;
});

describe("TTFA stage markers", () => {
  it("stamps first_claim_at and upload_ready_at on the first lease claim", async () => {
    await seedJacketJob();
    const { claimTakehomeLease } = await import("@/lib/tts/process-job");
    const lease = await claimTakehomeLease(JOB_ID);
    expect(lease).toBeTruthy();
    const claimed = await jobRow(JOB_ID);
    expect(claimed?.first_claim_at).toEqual(expect.any(Number));
    expect(claimed?.upload_ready_at).toEqual(expect.any(Number));

    // A later claim must not move the stage markers.
    await execute(
      `UPDATE jobs SET processing_lease_token = NULL, lease_expires_at = NULL WHERE id = ?`,
      [JOB_ID]
    );
    await execute(
      `UPDATE jobs SET first_claim_at = 111, upload_ready_at = 222 WHERE id = ?`,
      [JOB_ID]
    );
    await claimTakehomeLease(JOB_ID);
    const again = await jobRow(JOB_ID);
    expect(again?.first_claim_at).toBe(111);
    expect(again?.upload_ready_at).toBe(222);
  });

  it("leaves upload_ready_at unset when no upload row is ready yet", async () => {
    await seedJacketJob();
    await execute(`UPDATE uploads SET status = 'extracting' WHERE id = ?`, [UPLOAD_ID_A]);
    const { claimTakehomeLease } = await import("@/lib/tts/process-job");
    await claimTakehomeLease(JOB_ID);
    const row = await jobRow(JOB_ID);
    expect(row?.first_claim_at).toEqual(expect.any(Number));
    expect(row?.upload_ready_at).toBeNull();
  });

  it("logs one [ttfa] line per job even when the tick persists segments twice", async () => {
    process.env.TTS_LIVE_JOIN = "1";
    await seedJacketJob();
    const providers = await import("@/lib/tts/providers");
    const fake = createFakeProvider();
    fake.id = "drew";
    vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(fake);
    const concat = await import("@/lib/tts/concat-audio");
    vi.spyOn(concat, "materializeFullAudiobook").mockImplementation(
      async (jobId, _segments, _total, opts) => {
        const path = `audiobooks/${jobId}/full.mp3`;
        await opts?.onDryUploaded?.(path);
        return path;
      }
    );
    const info = vi.spyOn(console, "info");
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1, deadlineMs: Date.now() + 30_000 });
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1, deadlineMs: Date.now() + 30_000 });
    const ttfa = info.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.startsWith("[ttfa]"));
    expect(ttfa).toHaveLength(1);
  });

  it("stamps the publish markers once section 0 is playable", async () => {
    process.env.TTS_LIVE_JOIN = "1";
    await seedJacketJob();
    const providers = await import("@/lib/tts/providers");
    const fake = createFakeProvider();
    fake.id = "drew";
    vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(fake);
    const concat = await import("@/lib/tts/concat-audio");
    vi.spyOn(concat, "materializeFullAudiobook").mockImplementation(
      async (jobId, _segments, _total, opts) => {
        const path = `audiobooks/${jobId}/full.mp3`;
        await opts?.onDryUploaded?.(path);
        return path;
      }
    );
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1, deadlineMs: Date.now() + 30_000 });
    const row = await jobRow(JOB_ID);
    expect(row?.first_section_at).toEqual(expect.any(Number));
    expect(row?.first_section_published_at).toEqual(expect.any(Number));
    expect(row?.first_synth_done_at).toEqual(expect.any(Number));
    expect(row?.first_claim_at).toEqual(expect.any(Number));
  });
});

describe("opening publish path", () => {
  it("publishes mastered section 0 ready while the rolling full-book join is still running", async () => {
    process.env.TTS_LIVE_JOIN = "1";
    await seedJacketJob();
    const providers = await import("@/lib/tts/providers");
    const fake = createFakeProvider();
    fake.id = "drew";
    vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(fake);
    const live = await import("@/lib/tts/live-join");
    // The rolling join never settles: the opening publish must not wait for it.
    let joinStarted = 0;
    let joinSettled = false;
    vi.spyOn(live, "extendLiveJoin").mockImplementation(() => {
      joinStarted += 1;
      return new Promise(() => undefined).finally(() => {
        joinSettled = true;
      });
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const started = Date.now();
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1, deadlineMs: Date.now() + 30_000 });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(joinStarted).toBeGreaterThan(0);
    expect(joinSettled).toBe(false);

    const row = await jobRow(JOB_ID);
    const segments = segmentsOf(row);
    expect(segments[0]).toMatchObject({ index: 0, status: "ready" });
    expect(row?.first_section_at).toEqual(expect.any(Number));
  });

  it("keeps the opening publish bounded when the playlist copy hangs", async () => {
    process.env.TTS_LIVE_JOIN = "1";
    process.env.LIVE_PLAYLIST_WAIT_MS = "40";
    await seedJacketJob();
    const providers = await import("@/lib/tts/providers");
    const fake = createFakeProvider();
    fake.id = "drew";
    vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(fake);
    const live = await import("@/lib/tts/live-join");
    vi.spyOn(live, "extendLiveJoin").mockResolvedValue(null);
    const storage = await import("@/lib/storage");
    const originalCopy = storage.copyFile;
    let releaseHang: () => void = () => {};
    const hang = new Promise<void>((resolve) => {
      releaseHang = () => resolve();
    });
    vi.spyOn(storage, "copyFile").mockImplementation(async (from: string, to: string) => {
      if (from.includes("/sections/")) await hang;
      return originalCopy(from, to);
    });
    const concat = await import("@/lib/tts/concat-audio");
    vi.spyOn(concat, "materializeFullAudiobook").mockImplementation(
      async (jobId, _segments, _total, opts) => {
        const path = `audiobooks/${jobId}/full.mp3`;
        await opts?.onDryUploaded?.(path);
        return path;
      }
    );
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const started = Date.now();
    try {
      await processTakehomeTick(JOB_ID, {
        sectionsPerTick: 1,
        deadlineMs: Date.now() + 30_000,
      });
    } finally {
      releaseHang();
    }
    expect(Date.now() - started).toBeLessThan(5_000);
    // A hung copy holds section 0 as `mastering` rather than advertising
    // playable audio before its playlist object exists.
    const row = await jobRow(JOB_ID);
    expect(segmentsOf(row)[0]?.status).not.toBe("ready");
  });
});
