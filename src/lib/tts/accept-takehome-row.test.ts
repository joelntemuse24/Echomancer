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
import {
  acceptTakehomeJob,
  commitAcceptedTakehomeJob,
  dropAcceptedTakehomeJob,
  processTakehomeTick,
} from "@/lib/tts/process-job";
import { execute } from "@/lib/turso";
import { uploadFile } from "@/lib/storage";

const JOB_ID = "ffffffff-0000-4000-8000-000000000001";

function toneWav(): Buffer {
  const sampleRate = 16_000;
  const samples = Math.floor(sampleRate * 0.4);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const value = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.2;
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
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

beforeEach(async () => {
  vi.restoreAllMocks();
  await resetDatabase();
  process.env.TTS_SECTION_QA_ENABLED = "0";
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.TTS_SECTION_QA_ENABLED;
  delete process.env.TTS_SECTION_MASTER;
  delete process.env.WORKER;
});

async function seedQueuedBook(text = "A short book.") {
  const pdfPath = await seedUpload({
    id: JOB_ID,
    userId: USER_A,
    text,
  });
  await seedJob({
    id: JOB_ID,
    userId: USER_A,
    pdfStoragePath: pdfPath,
    status: "queued",
    ttsProvider: "openrouter",
    providerVoiceId: "Achernar",
    catalogVoiceId: "standard",
  });
}

describe("acceptTakehomeJob row reuse", () => {
  it("reuses the row loaded at accept on the tick that follows a successful enqueue", async () => {
    await seedQueuedBook();
    expect(await acceptTakehomeJob(JOB_ID)).toBe("ok");
    commitAcceptedTakehomeJob(JOB_ID);
    await execute(`UPDATE jobs SET status = 'cancelled' WHERE id = ?`, [JOB_ID]);
    const result = await processTakehomeTick(JOB_ID, {
      deadlineMs: Date.now() + 5_000,
    });
    // The committed snapshot is still queued, so this tick tries the claim.
    // The claim itself sees the cancelled row and does not finish the book.
    expect(result.done).toBe(false);
    expect((await jobRow(JOB_ID))?.status).toBe("cancelled");
  });

  it("re-reads the row when the committed accept has expired", async () => {
    await seedQueuedBook();
    expect(await acceptTakehomeJob(JOB_ID)).toBe("ok");
    commitAcceptedTakehomeJob(JOB_ID);
    await execute(`UPDATE jobs SET status = 'cancelled' WHERE id = ?`, [JOB_ID]);
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    const result = await processTakehomeTick(JOB_ID);
    expect(result.done).toBe(true);
    expect((await jobRow(JOB_ID))?.status).toBe("cancelled");
  }, 15_000);

  it("returns missing and wrong-kind without remembering a row", async () => {
    expect(await acceptTakehomeJob("missing-job")).toBe("missing");
    const pdfPath = await seedUpload({
      id: JOB_ID,
      userId: USER_A,
      text: "A short book.",
    });
    await seedJob({
      id: JOB_ID,
      userId: USER_A,
      pdfStoragePath: pdfPath,
      jobKind: "stream",
    });
    expect(await acceptTakehomeJob(JOB_ID)).toBe("wrong-kind");
  });

  it("does not let a later tick consume an accept that enqueue refused", async () => {
    await seedQueuedBook();
    expect(await acceptTakehomeJob(JOB_ID)).toBe("ok");
    dropAcceptedTakehomeJob(JOB_ID);
    await execute(`UPDATE jobs SET status = 'cancelled' WHERE id = ?`, [JOB_ID]);
    const result = await processTakehomeTick(JOB_ID);
    expect(result.done).toBe(true);
    expect((await jobRow(JOB_ID))?.status).toBe("cancelled");
  });

  it("does not re-speak a ready section 0 written after a rejected accept", async () => {
    await seedQueuedBook("The harbor was quiet after the rain.");
    expect(await acceptTakehomeJob(JOB_ID)).toBe("ok");
    dropAcceptedTakehomeJob(JOB_ID);
    const readyPath = `audiobooks/${JOB_ID}/sections/0000.mp3`;
    await uploadFile(
      `audiobooks/${JOB_ID}/sections`,
      "0000.mp3",
      fakeMp3(2048, 3),
      "audio/mpeg"
    );
    await execute(
      `UPDATE jobs SET total_sections = 1, segments_json = ? WHERE id = ?`,
      [
        JSON.stringify([
          {
            index: 0,
            status: "ready",
            path: readyPath,
            mastered: true,
            text: "The harbor was quiet after the rain.",
          },
        ]),
        JOB_ID,
      ]
    );
    const providers = await import("@/lib/tts/providers");
    const fake = createFakeProvider(() => {
      throw new Error("ready section 0 must not be spoken again");
    });
    vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(fake);
    await processTakehomeTick(JOB_ID, {
      sectionsPerTick: 1,
      deadlineMs: Date.now() + 60_000,
    });
    expect(fake.calls).toHaveLength(0);
    const segments = JSON.parse(String((await jobRow(JOB_ID))?.segments_json)) as Array<{
      status: string;
      path: string;
    }>;
    expect(segments[0]?.status).toBe("ready");
    expect(segments[0]?.path).toBe(readyPath);
  }, 60_000);

  it("still recovers a planted raw take after a rejected accept", async () => {
    process.env.TTS_SECTION_MASTER = "1";
    process.env.WORKER = "1";
    await seedQueuedBook("The harbor was quiet after the rain.");
    expect(await acceptTakehomeJob(JOB_ID)).toBe("ok");
    dropAcceptedTakehomeJob(JOB_ID);
    await execute(`UPDATE jobs SET total_sections = 1 WHERE id = ?`, [JOB_ID]);
    await uploadFile(
      `audiobooks/${JOB_ID}/raw`,
      "0000.wav",
      toneWav(),
      "audio/wav"
    );
    const providers = await import("@/lib/tts/providers");
    const fake = createFakeProvider(() => {
      throw new Error("raw take must not be synthesized again");
    });
    vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(fake);
    const result = await processTakehomeTick(JOB_ID, {
      sectionsPerTick: 1,
      deadlineMs: Date.now() + 60_000,
    });
    expect(result.done).toBe(true);
    expect(fake.calls).toHaveLength(0);
    const segments = JSON.parse(String((await jobRow(JOB_ID))?.segments_json)) as Array<{
      status: string;
      rawPath?: string;
    }>;
    expect(segments[0]?.status).toBe("ready");
    expect(segments[0]?.rawPath).toBe(`audiobooks/${JOB_ID}/raw/0000.wav`);
  }, 90_000);
});
