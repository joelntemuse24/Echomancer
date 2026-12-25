import { beforeEach, describe, expect, it } from "vitest";
import { PATCH } from "@/app/api/jobs/[id]/route";
import {
  SIGNED_IN_A,
  buildRequest,
  jobRow,
  resetDatabase,
  routeParams,
  seedJob,
  seedUpload,
} from "@/test/harness";
import { execute } from "@/lib/turso";
import { serializeJob } from "@/lib/jobs/serialize";
import {
  admitRemoteCall,
  haltBook,
  isBookHalted,
  releaseJobFlights,
  remoteFlights,
  resetRemoteLayerForTests,
} from "@/lib/remote/layer";
import { hydrateOpenRemoteCalls, persistRemoteEvent } from "@/lib/remote/store";

const JOB_ID = "61eba1ca-0000-4000-8000-000000000001";

describe("PATCH retry reopens failed sections", () => {
  beforeEach(async () => {
    await resetDatabase();
    resetRemoteLayerForTests();
  });

  it("keeps ready audio, reopens failed sections, and clears stale flights", async () => {
    const pdfPath = await seedUpload({
      id: JOB_ID,
      userId: SIGNED_IN_A,
      text: "A finished section and two that failed.",
    });
    await seedJob({
      id: JOB_ID,
      userId: SIGNED_IN_A,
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
        userId: SIGNED_IN_A,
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

  it("measures retry ETA from new publications and counts all saved sections toward progress", async () => {
    const pdfPath = await seedUpload({ id: JOB_ID, userId: SIGNED_IN_A, text: "An unfinished book." });
    await seedJob({
      id: JOB_ID,
      userId: SIGNED_IN_A,
      pdfStoragePath: pdfPath,
      status: "failed",
      totalSections: 8,
      segments: [
        ...[0, 2, 4].map((index) => ({
          index, path: `audiobooks/${JOB_ID}/sections/${index}.mp3`, status: "ready" as const,
        })),
        { index: 1, path: "", status: "failed", attempts: 3 },
      ],
    });
    const response = await PATCH(
      await buildRequest(`/api/jobs/${JOB_ID}`, {
        userId: SIGNED_IN_A,
        method: "PATCH",
        body: { action: "retry" },
      }),
      routeParams({ id: JOB_ID })
    );
    expect(response.status).toBe(200);
    expect(await jobRow(JOB_ID)).toMatchObject({ current_section: 3 });

    await execute(`UPDATE jobs SET status = 'processing', current_section = 5,
      first_section_at = unixepoch() - 40, last_section_at = unixepoch() WHERE id = ?`, [JOB_ID]);
    expect(serializeJob((await jobRow(JOB_ID))!)).toMatchObject({
      current_section: 5, eta_state: "estimating", eta_seconds: null,
    });

    await execute(`UPDATE jobs SET current_section = 6, first_section_at = unixepoch() - 90,
      last_section_at = unixepoch() WHERE id = ?`, [JOB_ID]);
    const resumed = serializeJob((await jobRow(JOB_ID))!);
    expect(resumed).toMatchObject({ current_section: 6, eta_state: "live" });
    // Three fresh finishes over 90s give two 45s intervals, with two sections left.
    expect(resumed.eta_seconds).toBeGreaterThanOrEqual(89);
    expect(resumed.eta_seconds).toBeLessThanOrEqual(90);
    expect(resumed).not.toHaveProperty("generation_baseline_sections");
  });

  it("retries a failed section while an open flight on another section stays", async () => {
    const pdfPath = await seedUpload({
      id: JOB_ID,
      userId: SIGNED_IN_A,
      text: "A finished section and one hole.",
    });
    await seedJob({
      id: JOB_ID,
      userId: SIGNED_IN_A,
      pdfStoragePath: pdfPath,
      status: "failed",
      ttsProvider: "fish",
      catalogVoiceId: "clone:96a74157-aaaa-4bbb-8ccc-ddddeeeeffff",
      totalSections: 2,
      segments: [
        {
          index: 0,
          path: `audiobooks/${JOB_ID}/sections/0000.mp3`,
          status: "ready",
        },
        { index: 1, path: "", status: "failed", attempts: 1 },
      ],
    });
    const now = Date.now();
    await persistRemoteEvent({
      id: "budget-spent",
      flightKey: `s2-clone|${JOB_ID}|0`,
      idempotencyKey: `s2-clone|${JOB_ID}|0`,
      provider: "s2-clone",
      path: "book",
      jobId: JOB_ID,
      section: "0",
      outcome: "started",
      startedAt: now - 1_000,
    });
    resetRemoteLayerForTests();
    await hydrateOpenRemoteCalls(now);
    expect(
      admitRemoteCall({
        provider: "s2-clone",
        path: "book",
        jobId: JOB_ID,
        sections: ["1"],
        now,
      }).kind
    ).toBe("start");

    const response = await PATCH(
      await buildRequest(`/api/jobs/${JOB_ID}`, {
        userId: SIGNED_IN_A,
        method: "PATCH",
        body: { action: "retry" },
      }),
      routeParams({ id: JOB_ID })
    );
    expect(response.status).toBe(200);
    const row = await jobRow(JOB_ID);
    const segments = JSON.parse(String(row?.segments_json)) as Array<{
      index: number;
      status: string;
    }>;
    expect(segments.find((segment) => segment.index === 0)?.status).toBe("ready");
    expect(segments.find((segment) => segment.index === 1)?.status).toBe("retry");
    resetRemoteLayerForTests();
    await hydrateOpenRemoteCalls(now);
    expect(
      admitRemoteCall({
        provider: "s2-clone",
        path: "book",
        jobId: JOB_ID,
        sections: ["1"],
        now,
      }).kind
    ).toBe("start");
    expect(
      admitRemoteCall({
        provider: "s2-clone",
        path: "book",
        jobId: JOB_ID,
        sections: ["0"],
        now,
      }).kind
    ).toBe("blocked");
  });

  it("refuses retry of a removed-engine book that still needs a section", async () => {
    const pdfPath = await seedUpload({
      id: JOB_ID,
      userId: SIGNED_IN_A,
      text: "A stored opening and a section that was never spoken.",
    });
    await seedJob({
      id: JOB_ID,
      userId: SIGNED_IN_A,
      pdfStoragePath: pdfPath,
      status: "failed",
      ttsProvider: "fish",
      catalogVoiceId: "clone:96a74157-aaaa-4bbb-8ccc-ddddeeeeffff",
      providerVoiceId: "clone-ref",
      model: "s2.1-pro-base",
      totalSections: 2,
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
          attempts: 1,
          error: "This book's voice engine is no longer available. Make the audiobook again.",
        },
      ],
    });
    await execute(`UPDATE jobs SET provider_pin = 'modal' WHERE id = ?`, [JOB_ID]);

    const response = await PATCH(
      await buildRequest(`/api/jobs/${JOB_ID}`, {
        userId: SIGNED_IN_A,
        method: "PATCH",
        body: { action: "retry" },
      }),
      routeParams({ id: JOB_ID })
    );
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toBe(
      "This book's voice engine is no longer available. Make the audiobook again."
    );
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("failed");
    expect(row?.provider_pin).toBe("modal");
  });

  it("requeues a removed-engine book whose takes are already mastering", async () => {
    const pdfPath = await seedUpload({
      id: JOB_ID,
      userId: SIGNED_IN_A,
      text: "Both sections were spoken and are waiting on the master.",
    });
    await seedJob({
      id: JOB_ID,
      userId: SIGNED_IN_A,
      pdfStoragePath: pdfPath,
      status: "failed",
      ttsProvider: "fish",
      catalogVoiceId: "clone:96a74157-aaaa-4bbb-8ccc-ddddeeeeffff",
      providerVoiceId: "clone-ref",
      model: "s2.1-pro-base",
      totalSections: 2,
      segments: [
        {
          index: 0,
          path: "",
          status: "mastering",
          rawPath: `audiobooks/${JOB_ID}/raw/0000.mp3`,
        },
        {
          index: 1,
          path: "",
          status: "mastering",
          rawPath: `audiobooks/${JOB_ID}/raw/0001.mp3`,
        },
      ],
    });
    await execute(`UPDATE jobs SET provider_pin = 'modal' WHERE id = ?`, [JOB_ID]);

    const response = await PATCH(
      await buildRequest(`/api/jobs/${JOB_ID}`, {
        userId: SIGNED_IN_A,
        method: "PATCH",
        body: { action: "retry" },
      }),
      routeParams({ id: JOB_ID })
    );
    expect(response.status).toBe(200);
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("queued");
    expect(row?.provider_pin).toBe("modal");
  });
});
