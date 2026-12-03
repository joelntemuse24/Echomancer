import { beforeEach, describe, expect, it } from "vitest";
import { execute, query, queryOne } from "@/lib/turso";
import { closeOrphanedRemoteCalls, persistRemoteEvent, settleRemoteEvent } from "@/lib/remote/store";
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
  it("updates the started row with the real end and call id", async () => {
    await started("start-a", "omnivoice|114d0999|32", "32", 1_000);
    expect(
      await settleRemoteEvent({
        id: "start-a",
        outcome: "success",
        endedAt: 2_000,
        callId: "fc-real",
      })
    ).toBe(true);
    const rows = await query<{
      id: string;
      outcome: string;
      status: string;
      ended_at: number | null;
      call_id: string | null;
    }>(`SELECT id, outcome, status, ended_at, call_id FROM remote_calls`);
    expect(rows).toEqual([
      {
        id: "start-a",
        outcome: "success",
        status: "success",
        ended_at: 2_000,
        call_id: "fc-real",
      },
    ]);
  });

  it("does not mark the start aborted when another OmniVoice row is inserted", async () => {
    await started("start-a", "omnivoice|114d0999|32", "32", 1_000);
    await persistRemoteEvent({
      id: "warm-a",
      flightKey: "omnivoice-warm|user|1",
      idempotencyKey: "omnivoice-warm|user|1",
      provider: "omnivoice",
      path: "warm",
      section: "user",
      outcome: "success",
      startedAt: 1_000,
      endedAt: 2_000,
    });
    const row = await queryOne<{ outcome: string; status: string }>(
      `SELECT outcome, status FROM remote_calls WHERE id = ?`,
      ["start-a"]
    );
    expect(row).toEqual({ outcome: "started", status: "started" });
  });

  it("still closes a non-OmniVoice start when that flight ends", async () => {
    await persistRemoteEvent({
      id: "start-s2",
      flightKey: "s2|book|0",
      idempotencyKey: "s2|book|0",
      provider: "s2-clone",
      path: "book",
      jobId: "book",
      section: "0",
      outcome: "started",
      startedAt: 1_000,
    });
    await persistRemoteEvent({
      id: "end-s2",
      flightKey: "s2|book|0",
      idempotencyKey: "s2|book|0",
      provider: "s2-clone",
      path: "book",
      jobId: "book",
      section: "0",
      outcome: "failure",
      startedAt: 1_000,
      endedAt: 2_000,
    });
    const row = await queryOne<{ status: string; ended_at: number | null }>(
      `SELECT status, ended_at FROM remote_calls WHERE id = ?`,
      ["start-s2"]
    );
    expect(row?.status).toBe("aborted");
    expect(Number(row?.ended_at)).toBe(2_000);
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
