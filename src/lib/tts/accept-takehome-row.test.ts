import { beforeEach, describe, expect, it } from "vitest";
import {
  USER_A,
  jobRow,
  resetDatabase,
  seedJob,
  seedUpload,
} from "@/test/harness";
import {
  acceptAndRememberTakehomeJob,
  processTakehomeTick,
} from "@/lib/tts/process-job";
import { execute } from "@/lib/turso";

const JOB_ID = "ffffffff-0000-4000-8000-000000000001";

beforeEach(async () => {
  await resetDatabase();
});

describe("acceptTakehomeJob row reuse", () => {
  it("reuses the row loaded at accept on the tick that follows", async () => {
    const pdfPath = await seedUpload({
      id: JOB_ID,
      userId: USER_A,
      text: "A short book.",
    });
    await seedJob({
      id: JOB_ID,
      userId: USER_A,
      pdfStoragePath: pdfPath,
      status: "queued",
    });
    expect(await acceptAndRememberTakehomeJob(JOB_ID)).toBe("ok");
    await execute(`UPDATE jobs SET status = 'cancelled' WHERE id = ?`, [JOB_ID]);
    const result = await processTakehomeTick(JOB_ID, {
      deadlineMs: Date.now() + 5_000,
    });
    // The remembered snapshot is still queued, so this tick tries the claim.
    // The claim itself sees the cancelled row and does not finish the book.
    expect(result.done).toBe(false);
    expect((await jobRow(JOB_ID))?.status).toBe("cancelled");
  });

  it("re-reads the row when the remembered accept has expired", async () => {
    const pdfPath = await seedUpload({
      id: JOB_ID,
      userId: USER_A,
      text: "A short book.",
    });
    await seedJob({
      id: JOB_ID,
      userId: USER_A,
      pdfStoragePath: pdfPath,
      status: "queued",
    });
    expect(await acceptAndRememberTakehomeJob(JOB_ID)).toBe("ok");
    await execute(`UPDATE jobs SET status = 'cancelled' WHERE id = ?`, [JOB_ID]);
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    const result = await processTakehomeTick(JOB_ID);
    expect(result.done).toBe(true);
    expect((await jobRow(JOB_ID))?.status).toBe("cancelled");
  }, 15_000);

  it("returns missing and wrong-kind without remembering a row", async () => {
    expect(await acceptAndRememberTakehomeJob("missing-job")).toBe("missing");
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
    expect(await acceptAndRememberTakehomeJob(JOB_ID)).toBe("wrong-kind");
  });
});
