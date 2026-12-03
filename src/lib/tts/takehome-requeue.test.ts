import { beforeEach, describe, expect, it } from "vitest";
import { execute, queryOne } from "@/lib/turso";
import {
  requeueTakehomeAfterLeaseLoss,
  takehomeWaveAfterTick,
} from "@/lib/tts/process-job";
import { resetDatabase, seedJob, seedUpload, UPLOAD_ID_A, USER_A } from "@/test/harness";

const JOB_ID = "114d0999-0000-4000-8000-000000000032";

beforeEach(async () => {
  await resetDatabase();
});

describe("take-home lease handback", () => {
  it("claims again after this process requeues, and stops when the lease is held", () => {
    expect(takehomeWaveAfterTick({ busy: true, requeued: true })).toBe("again");
    expect(takehomeWaveAfterTick({ busy: true })).toBe("stop");
    expect(takehomeWaveAfterTick({ deferred: true })).toBe("defer");
  });

  it("returns the row to the queue only when the token still matches", async () => {
    const pdfPath = await seedUpload({ id: UPLOAD_ID_A, userId: USER_A, text: "Hello." });
    await seedJob({
      id: JOB_ID,
      userId: USER_A,
      pdfStoragePath: pdfPath,
      status: "processing",
    });
    await execute(
      `UPDATE jobs SET processing_lease_token = ?, lease_expires_at = unixepoch() + 90,
         sched_not_before = unixepoch() + 120
       WHERE id = ?`,
      ["ours", JOB_ID]
    );
    expect(await requeueTakehomeAfterLeaseLoss(JOB_ID, "someone-else")).toBe(false);
    const held = await queryOne<{
      status: string;
      processing_lease_token: string | null;
      sched_not_before: number | null;
    }>(
      `SELECT status, processing_lease_token, sched_not_before FROM jobs WHERE id = ?`,
      [JOB_ID]
    );
    expect(held?.status).toBe("processing");
    expect(held?.processing_lease_token).toBe("ours");
    expect(held?.sched_not_before).not.toBeNull();

    expect(await requeueTakehomeAfterLeaseLoss(JOB_ID, "ours")).toBe(true);
    const queued = await queryOne<{
      status: string;
      processing_lease_token: string | null;
      sched_not_before: number | null;
      lease_expires_at: number | null;
    }>(
      `SELECT status, processing_lease_token, sched_not_before, lease_expires_at
         FROM jobs WHERE id = ?`,
      [JOB_ID]
    );
    expect(queued?.status).toBe("queued");
    expect(queued?.processing_lease_token).toBeNull();
    expect(queued?.lease_expires_at).toBeNull();
    expect(queued?.sched_not_before).toBeNull();
  });
});
