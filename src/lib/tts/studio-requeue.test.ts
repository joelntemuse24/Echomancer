import { beforeEach, describe, expect, it } from "vitest";
import { execute, queryOne } from "@/lib/turso";
import { uploadFile, downloadFile } from "@/lib/storage";
import {
  UPLOAD_ID_A,
  fakeMp3,
  resetDatabase,
  seedJob,
  seedUpload,
} from "@/test/harness";
import { insertSectionTake, listSectionTakes } from "@/lib/tts/studio-sections";
import {
  recordPublishedSectionTake,
  requeueStudioSections,
} from "@/lib/tts/studio-requeue";
import { AppError } from "@/lib/errors";

const JOB = "studio-requeue-0001";
const OWNER = "user_" + "b".repeat(32);

beforeEach(async () => {
  await resetDatabase();
  const pdfPath = await seedUpload({
    id: UPLOAD_ID_A,
    userId: OWNER,
    text: "The lamp stayed lit.",
  });
  await seedJob({
    id: JOB,
    userId: OWNER,
    pdfStoragePath: pdfPath,
    jobKind: "takehome",
    status: "ready",
    catalogVoiceId: "drew",
    segments: [{ index: 0, status: "ready", path: `audiobooks/${JOB}/sections/0000.mp3` }],
    totalSections: 1,
  });
  await uploadFile(`audiobooks/${JOB}/sections`, "0000.mp3", fakeMp3(), "audio/mpeg");
});

describe("requeueStudioSections", () => {
  it("does not clear a live processing lease", async () => {
    await execute(
      `UPDATE jobs SET status = 'processing', processing_lease_token = 'lease-1' WHERE id = ?`,
      [JOB]
    );
    await expect(requeueStudioSections({ jobId: JOB, indexes: [0] })).rejects.toMatchObject({
      statusCode: 409,
      code: "STUDIO_JOB_BUSY",
    } satisfies Partial<AppError>);
    const job = await queryOne<{ status: string; processing_lease_token: string | null }>(
      `SELECT status, processing_lease_token FROM jobs WHERE id = ?`,
      [JOB]
    );
    expect(job?.status).toBe("processing");
    expect(job?.processing_lease_token).toBe("lease-1");
  });
});

describe("recordPublishedSectionTake", () => {
  it("stores the regenerated publish as the selected take", async () => {
    await insertSectionTake({
      jobId: JOB,
      sectionIndex: 0,
      storageKey: `audiobooks/${JOB}/takes/0000/old.mp3`,
      selected: false,
    });
    const next = fakeMp3(2048, 9);
    await uploadFile(`audiobooks/${JOB}/sections`, "0000.mp3", next, "audio/mpeg");
    await recordPublishedSectionTake({
      jobId: JOB,
      sectionIndex: 0,
      path: `audiobooks/${JOB}/sections/0000.mp3`,
      voiceId: "drew",
    });
    const takes = await listSectionTakes(JOB, 0);
    expect(takes).toHaveLength(2);
    const selected = takes.find((take) => take.selected);
    expect(selected).toBeTruthy();
    const stored = await downloadFile(selected!.storageKey);
    expect(stored.equals(next)).toBe(true);
  });
});
