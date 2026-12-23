/**
 * Kokoro section publish must not wait on the reusable cache upload.
 * The tick still flushes that write before it returns.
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
import { fileExists } from "@/lib/storage";

const JOB_ID = "eeeeeeee-0000-4000-8000-000000000001";

beforeEach(async () => {
  vi.restoreAllMocks();
  await resetDatabase();
  process.env.TTS_SECTION_QA_ENABLED = "0";
  process.env.TTS_SECTION_CACHE = "1";
  delete process.env.CPU_RUNNER;
  delete process.env.TTS_LIVE_JOIN;
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.TTS_SECTION_QA_ENABLED;
  delete process.env.TTS_SECTION_CACHE;
});

describe("Kokoro section cache write", () => {
  it("publishes section 0 while the cache upload is still in flight", async () => {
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
    const providers = await import("@/lib/tts/providers");
    const fake = createFakeProvider(() => ({
      audio: fakeMp3(2048, 4),
      contentType: "audio/mpeg",
    }));
    fake.id = "drew";
    vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(fake);

    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const cache = await import("@/lib/tts/section-cache");
    const original = cache.writeSectionCache;
    vi.spyOn(cache, "writeSectionCache").mockImplementation(async (...args) => {
      await held;
      return original(...args);
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, {
      sectionsPerTick: 1,
      deadlineMs: Date.now() + 60_000,
    });
    await vi.waitFor(async () => {
      const row = await jobRow(JOB_ID);
      const segments = JSON.parse(String(row?.segments_json || "[]")) as Array<{
        path?: string;
      }>;
      expect(segments[0]?.path).toBeTruthy();
    });
    expect(await fileExists(`audiobooks/${JOB_ID}/sections/0000.mp3`)).toBe(true);
    release?.();
    await tick;
  }, 60_000);
});
