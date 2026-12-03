import { beforeEach, describe, expect, it } from "vitest";
import { execute, query, queryOne } from "@/lib/turso";
import { closeOrphanedRemoteCalls, persistRemoteEvent } from "@/lib/remote/store";
import { resetDatabase } from "@/test/harness";

const started = (id: string, flightKey: string, section: string, startedAt: number) =>
  persistRemoteEvent({
    id,
    flightKey,
    idempotencyKey: flightKey,
    provider: "omnivoice",
    path: "book",
    jobId: "114d0999",
    section,
    outcome: "started",
    startedAt,
  });

beforeEach(async () => {
  await resetDatabase();
});

describe("open remote calls", () => {
  it("closes the started row when the same flight is aborted", async () => {
    await started("start-a", "omnivoice|114d0999|32", "32", 1_000);
    await persistRemoteEvent({
      id: "abort-a",
      flightKey: "omnivoice|114d0999|32",
      idempotencyKey: "omnivoice|114d0999|32",
      provider: "omnivoice",
      path: "book",
      jobId: "114d0999",
      section: "32",
      outcome: "still_live",
      startedAt: 1_000,
      endedAt: 2_000,
      error: "The operation was aborted",
    });
    const row = await queryOne<{
      outcome: string;
      status: string;
      ended_at: number | null;
    }>(`SELECT outcome, status, ended_at FROM remote_calls WHERE id = ?`, ["start-a"]);
    expect(row?.outcome).toBe("started");
    expect(row?.status).toBe("aborted");
    expect(Number(row?.ended_at)).toBe(2_000);
  });

  it("supersedes an older attempt when a sibling for the same section succeeds", async () => {
    await started("start-old", "omnivoice|114d0999|32|a", "32", 1_000);
    await started("start-new", "omnivoice|114d0999|32|b", "32", 5_000);
    await persistRemoteEvent({
      id: "ok-b",
      flightKey: "omnivoice|114d0999|32|b",
      idempotencyKey: "omnivoice|114d0999|32|b",
      provider: "omnivoice",
      path: "book",
      jobId: "114d0999",
      section: "32",
      outcome: "success",
      startedAt: 5_000,
      endedAt: 6_000,
    });
    const old = await queryOne<{ status: string; ended_at: number | null; outcome: string }>(
      `SELECT status, ended_at, outcome FROM remote_calls WHERE id = ?`,
      ["start-old"]
    );
    expect(old?.outcome).toBe("started");
    expect(old?.status).toBe("superseded");
    expect(Number(old?.ended_at)).toBe(6_000);
    const live = await query<{ id: string }>(
      `SELECT id FROM remote_calls
        WHERE outcome = 'started' AND (ended_at IS NULL OR ended_at <= started_at)`
    );
    expect(live.map((row) => row.id)).toEqual([]);
  });

  it("reconcile closes an older orphan the finish event missed", async () => {
    await persistRemoteEvent({
      id: "ok-late",
      flightKey: "omnivoice|114d0999|32|b",
      idempotencyKey: "omnivoice|114d0999|32|b",
      provider: "omnivoice",
      path: "book",
      jobId: "114d0999",
      section: "32",
      outcome: "success",
      startedAt: 5_000,
      endedAt: 6_000,
    });
    await persistRemoteEvent({
      id: "orphan",
      flightKey: "omnivoice|114d0999|32|a",
      idempotencyKey: "omnivoice|114d0999|32|a",
      provider: "omnivoice",
      path: "book",
      jobId: "114d0999",
      section: "32",
      outcome: "started",
      startedAt: 9_000,
    });
    // A newer open call is not an orphan of the earlier success.
    expect(await closeOrphanedRemoteCalls(10_000)).toBe(0);
    await execute(
      `UPDATE remote_calls SET started_at = ? WHERE id = ?`,
      [1_000, "orphan"]
    );
    expect(await closeOrphanedRemoteCalls(10_000)).toBe(1);
    const row = await queryOne<{ status: string; ended_at: number | null }>(
      `SELECT status, ended_at FROM remote_calls WHERE id = ?`,
      ["orphan"]
    );
    expect(row?.status).toBe("superseded");
    expect(Number(row?.ended_at)).toBe(6_000);
  });
});
