import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
import { GET as studioGet } from "@/app/api/jobs/[id]/studio/route";
import { GET as pronunciationGet } from "@/app/api/jobs/[id]/pronunciation/route";
import { GET as exportGet } from "@/app/api/jobs/[id]/export/route";
import { GET as downloadGet } from "@/app/api/jobs/[id]/download/route";

const JOB = "studio-hidden-0001";
const previous = process.env.NEXT_PUBLIC_STUDIO_ENABLED;

beforeEach(async () => {
  await resetDatabase();
  const pdfPath = await seedUpload({
    id: UPLOAD_ID_A,
    userId: USER_A,
    text: "Chapter one. ".repeat(20),
  });
  await seedJob({
    id: JOB,
    userId: USER_A,
    pdfStoragePath: pdfPath,
    jobKind: "takehome",
    status: "ready",
    audioStoragePath: `audiobooks/${JOB}/full.mp3`,
  });
  await uploadFile(`audiobooks/${JOB}`, "full.mp3", fakeMp3(4096), "audio/mpeg");
});

afterEach(() => {
  if (previous === undefined) delete process.env.NEXT_PUBLIC_STUDIO_ENABLED;
  else process.env.NEXT_PUBLIC_STUDIO_ENABLED = previous;
});

describe("Studio APIs while the flag is off", () => {
  it("returns 404 for Studio routes and still serves the normal download", async () => {
    delete process.env.NEXT_PUBLIC_STUDIO_ENABLED;

    const studio = await studioGet(
      await buildRequest(`/api/jobs/${JOB}/studio`, { userId: USER_A }),
      routeParams({ id: JOB })
    );
    expect(studio.status).toBe(404);

    const pronunciation = await pronunciationGet(
      await buildRequest(`/api/jobs/${JOB}/pronunciation`, { userId: USER_A }),
      routeParams({ id: JOB })
    );
    expect(pronunciation.status).toBe(404);

    const exported = await exportGet(
      await buildRequest(`/api/jobs/${JOB}/export?format=mp3`, { userId: USER_A }),
      routeParams({ id: JOB })
    );
    expect(exported.status).toBe(404);

    const download = await downloadGet(
      await buildRequest(`/api/jobs/${JOB}/download`, { userId: USER_A }),
      routeParams({ id: JOB })
    );
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toContain("attachment");
  });
});
