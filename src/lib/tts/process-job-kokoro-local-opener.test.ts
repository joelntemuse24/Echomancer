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
import { execute } from "@/lib/turso";
import { resetKokoroLocalOpenerForTests } from "@/lib/tts/kokoro-local-opener";

const JOB_ID = "eeeeeeee-0000-4000-8000-000000000001";

const BOOK_TEXT = Array.from({ length: 3 }, (_, i) =>
  `Chapter ${i + 1}. ${"The harbor was quiet after the rain. ".repeat(80)}`
).join("\n\n");

async function seedHeartJob() {
  const pdfPath = await seedUpload({
    id: JOB_ID,
    userId: USER_A,
    text: BOOK_TEXT,
  });
  await seedJob({
    id: JOB_ID,
    userId: USER_A,
    pdfStoragePath: pdfPath,
    ttsProvider: "heart",
    catalogVoiceId: "heart",
    providerVoiceId: "heart",
    model: "kokoro/heart",
  });
}

async function installHeartProvider(
  respond?: Parameters<typeof createFakeProvider>[0]
) {
  const providers = await import("@/lib/tts/providers");
  const fake = createFakeProvider(respond);
  fake.id = "heart";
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

beforeEach(async () => {
  vi.restoreAllMocks();
  resetKokoroLocalOpenerForTests();
  await resetDatabase();
  process.env.TTS_SECTION_QA_ENABLED = "0";
  process.env.KOKORO_RUNTIME = "onnx";
  process.env.KOKORO_LOCAL_OPENER_URL = "http://127.0.0.1:8794";
  // These cases cover the opener rollback. Fujisaki stays on the L4.
  // Drew never uses the opener: Prosody G is always on.
  process.env.KOKORO_FUJISAKI = "0";
});

afterEach(() => {
  vi.restoreAllMocks();
  resetKokoroLocalOpenerForTests();
  delete process.env.TTS_SECTION_QA_ENABLED;
  delete process.env.KOKORO_RUNTIME;
  delete process.env.KOKORO_LOCAL_OPENER_URL;
  delete process.env.KOKORO_FUJISAKI;
});

describe("Kokoro local opener on the take-home tick", () => {
  it("speaks section 0 locally and starts Modal for section 1 before that opener finishes", async () => {
    await seedHeartJob();
    await stubConcat();
    const fake = await installHeartProvider(async () => ({
      audio: fakeMp3(),
      contentType: "audio/mpeg",
    }));
    const opener = await import("@/lib/tts/kokoro-local-opener");
    vi.spyOn(opener, "readyKokoroLocalOpener").mockResolvedValue(true);
    let openerFinishedAt = 0;
    let modalStartedAt = 0;
    vi.spyOn(opener, "synthesizeKokoroLocalOpener").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      openerFinishedAt = Date.now();
      return { audio: fakeMp3(2048, 9), contentType: "audio/mpeg" };
    });
    fake.synthesize = async (input) => {
      if ((input.sectionIndex ?? 0) === 1 && modalStartedAt === 0) {
        modalStartedAt = Date.now();
      }
      fake.calls.push(input);
      return { audio: fakeMp3(), contentType: "audio/mpeg" };
    };

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    expect(opener.synthesizeKokoroLocalOpener).toHaveBeenCalled();
    const openerCall = vi.mocked(opener.synthesizeKokoroLocalOpener).mock.calls[0];
    expect(openerCall?.[0]?.sectionIndex).toBe(0);
    expect(fake.calls.some((call) => call.sectionIndex === 0)).toBe(false);
    expect(fake.calls.some((call) => call.sectionIndex === 1)).toBe(true);
    expect(modalStartedAt).toBeGreaterThan(0);
    expect(openerFinishedAt).toBeGreaterThan(0);
    expect(modalStartedAt).toBeLessThanOrEqual(openerFinishedAt);
    const row = await jobRow(JOB_ID);
    const segments = JSON.parse(String(row?.segments_json || "[]")) as Array<{
      index: number;
      status: string;
    }>;
    expect(segments.find((segment) => segment.index === 0)?.status).toBe("ready");
  });

  it("falls back to Modal when the local opener misses", async () => {
    await seedHeartJob();
    await stubConcat();
    const fake = await installHeartProvider(async () => ({
      audio: fakeMp3(),
      contentType: "audio/mpeg",
    }));
    const opener = await import("@/lib/tts/kokoro-local-opener");
    vi.spyOn(opener, "readyKokoroLocalOpener").mockResolvedValue(true);
    vi.spyOn(opener, "synthesizeKokoroLocalOpener").mockRejectedValue(
      new Error("local opener busy")
    );

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    expect(fake.calls.some((call) => call.sectionIndex === 0)).toBe(true);
    const row = await jobRow(JOB_ID);
    const segments = JSON.parse(String(row?.segments_json || "[]")) as Array<{
      index: number;
      status: string;
    }>;
    expect(segments.find((segment) => segment.index === 0)?.status).toBe("ready");
  });

  it("does not fall back to Modal after the lease is gone", async () => {
    await seedHeartJob();
    await stubConcat();
    const fake = await installHeartProvider(async () => ({
      audio: fakeMp3(),
      contentType: "audio/mpeg",
    }));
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

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 }).catch(() => undefined);

    expect(fake.calls.some((call) => call.sectionIndex === 0)).toBe(false);
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("cancelled");
  });

  it("keeps section 0 on Modal when the local voice is not supported", async () => {
    await seedHeartJob();
    await stubConcat();
    const fake = await installHeartProvider(async () => ({
      audio: fakeMp3(),
      contentType: "audio/mpeg",
    }));
    const opener = await import("@/lib/tts/kokoro-local-opener");
    vi.spyOn(opener, "readyKokoroLocalOpener").mockResolvedValue(false);
    const speak = vi.spyOn(opener, "synthesizeKokoroLocalOpener");

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    expect(speak).not.toHaveBeenCalled();
    expect(fake.calls.some((call) => call.sectionIndex === 0)).toBe(true);
  });

  it("keeps section 0 in the Modal pool when another book holds the opener slot", async () => {
    await seedHeartJob();
    await stubConcat();
    const fake = await installHeartProvider(async () => ({
      audio: fakeMp3(),
      contentType: "audio/mpeg",
    }));
    const opener = await import("@/lib/tts/kokoro-local-opener");
    expect(opener.claimKokoroLocalOpenerSlot()).toBe(true);
    const ready = vi.spyOn(opener, "readyKokoroLocalOpener");
    const speak = vi.spyOn(opener, "synthesizeKokoroLocalOpener");

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    expect(ready).not.toHaveBeenCalled();
    expect(speak).not.toHaveBeenCalled();
    expect(fake.calls.some((call) => call.sectionIndex === 0)).toBe(true);
  });
});
