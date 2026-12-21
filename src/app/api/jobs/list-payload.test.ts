/**
 * The library list is polled. It must not pull per-section blobs that only
 * the player detail route needs.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { execute } from "@/lib/turso";
import {
  UPLOAD_ID_A,
  USER_A,
  buildRequest,
  resetDatabase,
  routeParams,
  seedJob,
  seedUpload,
} from "@/test/harness";

const JOB_A = "dddddddd-0000-4000-8000-0000000000a1";

const SEGMENTS = [
  { index: 0, path: "audiobooks/job/sections/0000.mp3", status: "ready", durationSeconds: 12 },
  { index: 1, path: "audiobooks/job/sections/0001.mp3", status: "pending" },
];

beforeEach(async () => {
  await resetDatabase();
});

async function seedListedJob() {
  const pdfPath = await seedUpload({
    id: UPLOAD_ID_A,
    userId: USER_A,
    text: "Chapter one. ".repeat(20),
  });
  await seedJob({
    id: JOB_A,
    userId: USER_A,
    pdfStoragePath: pdfPath,
    status: "processing",
    jobKind: "takehome",
    segments: SEGMENTS,
    totalSections: 2,
  });
  await execute(
    `UPDATE jobs SET current_section = 1, first_section_at = 100, progress = 50,
            stream_timeline_json = ? WHERE id = ?`,
    [JSON.stringify({ conn: "c", windows: [{ start: 0, end: 1, seconds: 1 }] }), JOB_A]
  );
}

describe("GET /api/jobs list payload", () => {
  it("omits segments and stream timeline while keeping library fields", async () => {
    await seedListedJob();
    const { GET } = await import("./route");
    const response = await GET(await buildRequest("/api/jobs", { userId: USER_A }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.jobs).toHaveLength(1);
    const job = body.jobs[0];
    expect(job.id).toBe(JOB_A);
    expect(job.book_title).toBeTruthy();
    expect(job.status).toBe("processing");
    expect(job.progress).toBe(50);
    expect(job.current_section).toBe(1);
    expect(job.total_sections).toBe(2);
    expect(job.voice_name).toBeTruthy();
    expect(job.job_kind).toBe("takehome");
    expect(job.segments).toBeNull();
    expect(job.stream_timeline).toBeNull();
    expect(job).not.toHaveProperty("segments_json");
    expect(job).not.toHaveProperty("stream_timeline_json");
  });

  it("still returns full segments on the detail route", async () => {
    await seedListedJob();
    const { GET } = await import("@/app/api/jobs/[id]/route");
    const response = await GET(
      await buildRequest(`/api/jobs/${JOB_A}`, { userId: USER_A }),
      routeParams({ id: JOB_A })
    );
    expect(response.status).toBe(200);
    const { job } = await response.json();
    expect(job.segments).toEqual(SEGMENTS);
  });
});
