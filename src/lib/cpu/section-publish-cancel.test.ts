import { afterEach, describe, expect, it } from "vitest";
import { commitSectionAudio } from "@/lib/cpu/section-publish";
import { fileExists } from "@/lib/storage";
import { resetDatabase, seedJob, seedUpload, USER_A } from "@/test/harness";
import { flushDeferredWrites } from "@/lib/async-write";

function fakeMp3(): Buffer {
  const body = Buffer.alloc(900, 7);
  body[0] = 0xff;
  body[1] = 0xfb;
  return body;
}

describe("commitSectionAudio cancel safety", () => {
  afterEach(async () => {
    await flushDeferredWrites();
    await resetDatabase();
  });

  it("does not store a section after the book is cancelled", async () => {
    await resetDatabase();
    const pdfPath = await seedUpload({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      userId: USER_A,
      text: "Cancelled before the opening landed.",
    });
    await seedJob({
      id: "job-cancelled-commit",
      userId: USER_A,
      pdfStoragePath: pdfPath,
      status: "cancelled",
    });
    const committed = await commitSectionAudio({
      jobId: "job-cancelled-commit",
      index: 0,
      audio: fakeMp3(),
      extension: "mp3",
      contentType: "audio/mpeg",
      chain: "podcast",
      qaDeferred: false,
      playNow: true,
    });
    expect(committed.ready).toBe(false);
    expect(committed.path).toBe("");
    expect(await fileExists("audiobooks/job-cancelled-commit/sections/0000.mp3")).toBe(
      false
    );
  });

  it("reuses loaded studio overrides instead of reading them again", async () => {
    await resetDatabase();
    const studio = await import("@/lib/tts/studio-sections");
    const read = vi.spyOn(studio, "jobSectionMap");
    const committed = await commitSectionAudio({
      jobId: "job-studio-reuse",
      index: 0,
      audio: fakeMp3(),
      extension: "mp3",
      contentType: "audio/mpeg",
      chain: "podcast",
      qaDeferred: false,
      playNow: true,
      studioOverrides: new Map(),
    });
    expect(committed.ready).toBe(true);
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
  });
});
