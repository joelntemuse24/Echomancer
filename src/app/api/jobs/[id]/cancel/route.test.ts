import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/jobs/[id]/cancel/route";
import { PATCH } from "@/app/api/jobs/[id]/route";
import { stopBookRemotely } from "@/lib/remote/stop";
import * as db from "@/lib/turso";
import {
  buildRequest,
  jobRow,
  resetDatabase,
  routeParams,
  seedJob,
  SIGNED_IN_A,
  USER_B,
} from "@/test/harness";

vi.mock("@/lib/remote/stop", () => ({ stopBookRemotely: vi.fn() }));

const jobId = "cancel-job";
const jobUrl = `/api/jobs/${jobId}`;
const params = routeParams({ id: jobId });
const drain = vi.mocked(stopBookRemotely);

async function cancel(userId = SIGNED_IN_A) {
  return POST(await buildRequest(`${jobUrl}/cancel`, { method: "POST", userId }), params);
}

beforeEach(async () => {
  vi.restoreAllMocks();
  drain.mockReset();
  await resetDatabase();
  await seedJob({ id: jobId, userId: SIGNED_IN_A, pdfStoragePath: "pdfs/cancel/book.pdf", status: "processing" });
  await db.execute(
    `UPDATE jobs SET processing_lease_token = 'lease', lease_expires_at = unixepoch() + 60,
     processing_started_at = unixepoch() WHERE id = ?`,
    [jobId]
  );
});

it("revokes the processing lease before starting remote drain", async () => {
  let atDrain: Awaited<ReturnType<typeof jobRow>> = null;
  drain.mockImplementationOnce(async () => {
    atDrain = await jobRow(jobId);
  });

  expect((await cancel()).status).toBe(200);
  expect(atDrain).toMatchObject({
    status: "cancelled",
    error_message: "Cancelled by user",
    processing_lease_token: null,
    lease_expires_at: null,
    processing_started_at: null,
  });
});

it.each(["ready", "failed"])("keeps a job that becomes %s before the cancel write", async (status) => {
  const execute = db.execute;
  vi.spyOn(db, "execute").mockImplementationOnce(async (sql, args) => {
    await execute(`UPDATE jobs SET status = ? WHERE id = ?`, [status, jobId]);
    return execute(sql, args);
  });

  expect((await cancel()).status).toBe(400);
  expect((await jobRow(jobId))?.status).toBe(status);
  expect(drain).not.toHaveBeenCalled();
});

it.each([
  ["changes owner", `UPDATE jobs SET user_id = ? WHERE id = ?`, [USER_B, jobId]],
  ["is soft-deleted", `UPDATE jobs SET deleted_at = unixepoch() WHERE id = ?`, [jobId]],
] as const)("returns 404 if the job %s before the cancel write", async (_case, concurrentSql, concurrentArgs) => {
  const execute = db.execute;
  vi.spyOn(db, "execute").mockImplementationOnce(async (sql, args) => {
    await execute(concurrentSql, [...concurrentArgs]);
    return execute(sql, args);
  });

  expect((await cancel()).status).toBe(404);
  expect((await jobRow(jobId))?.status).toBe("processing");
  expect(drain).not.toHaveBeenCalled();
});

it("keeps a cancelled job closed while its only drain is pending", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  drain.mockImplementationOnce(() => {
    started.resolve();
    return finish.promise;
  });
  const first = cancel();
  await started.promise;
  try {
    const retry = await PATCH(
      await buildRequest(jobUrl, { method: "PATCH", userId: SIGNED_IN_A, body: { action: "retry" } }),
      params
    );
    expect(retry.status).toBe(400);
    expect((await jobRow(jobId))?.status).toBe("cancelled");
    expect((await cancel()).status).toBe(200);
    expect(drain).toHaveBeenCalledTimes(1);
  } finally {
    finish.resolve();
    expect((await first).status).toBe(200);
  }
});

it("hides another account's already-cancelled job", async () => {
  await db.execute(`UPDATE jobs SET status = 'cancelled' WHERE id = ?`, [jobId]);
  expect((await cancel(USER_B)).status).toBe(404);
  expect(drain).not.toHaveBeenCalled();
});
