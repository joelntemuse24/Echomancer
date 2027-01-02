/**
 * Kokoro section publish must not wait on the reusable cache upload.
 * The tick still flushes that write before it returns.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  USER_A,
  createFakeProvider,
  fakeMp3,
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

    let notePublished: (() => void) | undefined;
    const published = new Promise<void>((resolve) => {
      notePublished = resolve;
    });
    const turso = await import("@/lib/turso");
    const originalExecute = turso.execute;
    vi.spyOn(turso, "execute").mockImplementation(async (sql, args) => {
      const result = await originalExecute(sql, args);
      if (sql.includes("segments_json = ?") && sql.includes("progress = ?")) {
        const segments = JSON.parse(String(args?.[1] ?? "[]")) as Array<{
          path?: string;
        }>;
        if (segments[0]?.path) notePublished?.();
      }
      return result;
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    let tick: Promise<unknown> | undefined;
    let tickFailed = false;
    let tickError: unknown;
    try {
      tick = processTakehomeTick(JOB_ID, {
        sectionsPerTick: 1,
        deadlineMs: Date.now() + 60_000,
      });
      const tickOutcome = tick.then(
        () => ({ kind: "tick" as const, ok: true as const }),
        (error: unknown) => ({ kind: "tick" as const, ok: false as const, error })
      );
      const outcome = await Promise.race([
        published.then(() => ({ kind: "published" as const })),
        tickOutcome,
      ]);
      if (outcome.kind === "tick") {
        if (!outcome.ok) throw outcome.error;
        throw new Error("tick settled before section 0 was published");
      }
      expect(await fileExists(`audiobooks/${JOB_ID}/sections/0000.mp3`)).toBe(true);
    } finally {
      release?.();
      if (tick) {
        try {
          await tick;
        } catch (error) {
          tickFailed = true;
          tickError = error;
        }
      }
    }
    if (tickFailed) throw tickError;
  }, 60_000);
});
