import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  UPLOAD_ID_A,
  USER_A,
  fakeMp3,
  resetDatabase,
  seedJob,
  seedUpload,
} from "@/test/harness";
import { uploadFile } from "@/lib/storage";
import { persistFrozenScript } from "@/lib/tts/frozen-script";

const JOB = "studio-export-arthur-1";

async function seedArthurBook(): Promise<void> {
  const pdfPath = await seedUpload({
    id: UPLOAD_ID_A,
    userId: USER_A,
    text: "Chapter one. ".repeat(20),
  });
  const segments = [
    {
      index: 0,
      status: "ready",
      path: `audiobooks/${JOB}/sections/0000.mp3`,
      contentType: "audio/mpeg",
    },
    {
      index: 1,
      status: "ready",
      path: `audiobooks/${JOB}/sections/0001.mp3`,
      contentType: "audio/mpeg",
    },
  ];
  await seedJob({
    id: JOB,
    userId: USER_A,
    pdfStoragePath: pdfPath,
    status: "ready",
    catalogVoiceId: "arthur",
    segments,
    totalSections: 2,
  });
  await persistFrozenScript(JOB, {
    speakable: "One.\n\nTwo.",
    sections: [
      {
        index: 0,
        text: "One.",
        chapterIndex: 0,
        chapterTitle: "One",
        charStart: 0,
        charEnd: 4,
      },
      {
        index: 1,
        text: "Two.",
        chapterIndex: 1,
        chapterTitle: "Two",
        charStart: 6,
        charEnd: 10,
      },
    ],
  });
  await uploadFile(`audiobooks/${JOB}/sections`, "0000.mp3", fakeMp3(2048), "audio/mpeg");
  await uploadFile(`audiobooks/${JOB}/sections`, "0001.mp3", fakeMp3(2048), "audio/mpeg");
}

describe("buildStudioExport Arthur concat chain", () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    await resetDatabase();
  });

  it("passes the Arthur chain into a full studio export concat", async () => {
    await seedArthurBook();
    const concat = await import("@/lib/tts/concat-audio");
    const spy = vi.spyOn(concat, "concatReadySegments").mockResolvedValue({
      buffer: fakeMp3(2048),
      format: { extension: "mp3", contentType: "audio/mpeg" },
    });
    const { buildStudioExport } = await import("@/lib/tts/studio-export-job");
    const file = await buildStudioExport({
      jobId: JOB,
      format: "mp3",
      pack: "file",
      srt: false,
      chapters: null,
    });
    expect(file.bytes.length).toBeGreaterThan(0);
    expect(spy).toHaveBeenCalledWith(
      expect.any(Array),
      `[Export ${JOB}]`,
      expect.objectContaining({ chain: "arthur" })
    );
  });

  it("passes the Arthur chain into a chapter zip concat", async () => {
    await seedArthurBook();
    const concat = await import("@/lib/tts/concat-audio");
    const spy = vi.spyOn(concat, "concatReadySegments").mockResolvedValue({
      buffer: fakeMp3(2048),
      format: { extension: "mp3", contentType: "audio/mpeg" },
    });
    const { buildStudioExport } = await import("@/lib/tts/studio-export-job");
    const file = await buildStudioExport({
      jobId: JOB,
      format: "mp3",
      pack: "zip",
      srt: false,
      chapters: null,
    });
    expect(file.filename).toMatch(/\.zip$/);
    expect(spy).toHaveBeenCalled();
    for (const call of spy.mock.calls) {
      expect(call[2]).toEqual(expect.objectContaining({ chain: "arthur" }));
    }
  });
});
