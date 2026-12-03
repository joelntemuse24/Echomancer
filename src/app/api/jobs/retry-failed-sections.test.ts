import { beforeEach, describe, expect, it } from "vitest";
import { PATCH } from "@/app/api/jobs/[id]/route";
import {
  USER_A,
  buildRequest,
  jobRow,
  resetDatabase,
  routeParams,
  seedJob,
  seedUpload,
} from "@/test/harness";
import { execute } from "@/lib/turso";
import {
  admitRemoteCall,
  haltBook,
  isBookHalted,
  releaseJobFlights,
  remoteFlights,
  resetRemoteLayerForTests,
} from "@/lib/remote/layer";

const JOB_ID = "61eba1ca-0000-4000-8000-000000000001";

describe("PATCH retry reopens failed sections", () => {
  beforeEach(async () => {
    await resetDatabase();
    resetRemoteLayerForTests();
  });

  it("keeps ready audio, reopens failed sections, and clears stale flights", async () => {
    const pdfPath = await seedUpload({
      id: JOB_ID,
      userId: USER_A,
      text: "A finished section and two that failed.",
    });
    await seedJob({
      id: JOB_ID,
      userId: USER_A,
      pdfStoragePath: pdfPath,
      status: "failed",
      ttsProvider: "drew",
      catalogVoiceId: "drew",
      providerVoiceId: "drew",
      model: "kokoro/drew",
      totalSections: 3,
      segments: [
        {
          index: 0,
          path: `audiobooks/${JOB_ID}/sections/0000.mp3`,
          status: "ready",
        },
        {
          index: 1,
          path: "",
          status: "failed",
          attempts: 3,
          error: "Drew endpoint runtime was torch, not onnx. The audio was not stored.",
        },
        {
          index: 2,
          path: "",
          status: "failed",
          attempts: 2,
          error: "A remote call for this section is already in flight.",
        },
      ],
    });
    const admitted = admitRemoteCall({
      provider: "kokoro",
      path: "book",
      jobId: JOB_ID,
      sections: ["1:stale"],
    });
    expect(admitted.kind).toBe("start");
    if (admitted.kind === "start") admitted.finish("still_live");
    haltBook(JOB_ID, "orphaned");
    await execute(
      `UPDATE jobs SET clone_wait_started_at = unixepoch() - 200 WHERE id = ?`,
      [JOB_ID]
    );

    const response = await PATCH(
      await buildRequest(`/api/jobs/${JOB_ID}`, {
        userId: USER_A,
        method: "PATCH",
        body: { action: "retry" },
      }),
      routeParams({ id: JOB_ID })
    );
    expect(response.status).toBe(200);

    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("queued");
    expect(row?.clone_wait_started_at ?? null).toBeNull();
    const segments = JSON.parse(String(row?.segments_json)) as Array<{
      index: number;
      status: string;
      path: string;
      attempts?: number;
    }>;
    expect(segments.find((segment) => segment.index === 0)).toMatchObject({
      status: "ready",
      path: `audiobooks/${JOB_ID}/sections/0000.mp3`,
    });
    expect(segments.find((segment) => segment.index === 1)).toMatchObject({
      status: "retry",
      attempts: 0,
    });
    expect(segments.find((segment) => segment.index === 2)).toMatchObject({
      status: "retry",
      attempts: 0,
    });
    expect(isBookHalted(JOB_ID)).toBe(false);
    expect(
      remoteFlights().some(
        (flight) =>
          flight.jobId === JOB_ID &&
          (flight.status === "still_live" || flight.status === "running")
      )
    ).toBe(false);
    releaseJobFlights(JOB_ID);
  });
});
