import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  UPLOAD_ID_A,
  USER_A,
  buildRequest,
  fakeMp3,
  resetDatabase,
  routeParams,
  seedJob,
  seedUpload,
} from "@/test/harness";
import { uploadFile } from "@/lib/storage";

const JOB = "aaaaaaaa-0000-4000-8000-0000000000a1";

describe("GET /api/jobs/[id]/download Arthur concat chain", () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    await resetDatabase();
  });

  it("passes the Arthur chain into the on-demand concat fallback", async () => {
    const concat = await import("@/lib/tts/concat-audio");
    const spy = vi.spyOn(concat, "concatReadySegments").mockResolvedValue({
      buffer: fakeMp3(2048),
      format: { extension: "mp3", contentType: "audio/mpeg" },
    });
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
    await uploadFile(`audiobooks/${JOB}/sections`, "0000.mp3", fakeMp3(), "audio/mpeg");
    await uploadFile(`audiobooks/${JOB}/sections`, "0001.mp3", fakeMp3(), "audio/mpeg");

    const { GET } = await import("@/app/api/jobs/[id]/download/route");
    const response = await GET(
      await buildRequest(`/api/jobs/${JOB}/download`, { userId: USER_A }),
      routeParams({ id: JOB })
    );

    expect(response.status).toBe(200);
    expect(spy).toHaveBeenCalledWith(
      expect.any(Array),
      `[Download ${JOB}]`,
      expect.objectContaining({ chain: "arthur" })
    );
  });
});
