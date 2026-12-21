import { beforeEach, describe, expect, it } from "vitest";
import { execute, executeBatch, query, queryOne } from "@/lib/turso";
import {
  CLOSE_OPEN_REMOTE_CALLS_FLIGHT_SQL,
  CLOSE_OPEN_REMOTE_CALLS_SECTION_SQL,
  OPEN_REMOTE_CALLS_SQL,
  closeOpenRemoteCalls,
  persistRemoteEvent,
  pruneTerminalRemoteCalls,
  repairClosedRemoteCalls,
} from "@/lib/remote/store";
import { resetDatabase } from "@/test/harness";

async function plan(
  sql: string,
  args: (string | number | boolean | null)[] = []
): Promise<string> {
  const rows = await query<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, args);
  return rows.map((row) => String(row.detail ?? "")).join("\n");
}

function expectIndexed(planText: string): void {
  expect(planText, planText).not.toMatch(/\bSCAN remote_calls\b(?!\s+USING)/);
  expect(planText, planText).toMatch(/SEARCH|USING INDEX|USING COVERING INDEX/);
}

beforeEach(async () => {
  await resetDatabase();
});

describe("closeOpenRemoteCalls", () => {
  it("writes a terminal outcome when it closes an open start", async () => {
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
    expect(
      await closeOpenRemoteCalls({
        flightKey: "s2|book|0",
        jobId: "book",
        sectionKey: "0",
        succeeded: false,
        endedAt: 2_000,
        startedAt: 1_000,
      })
    ).toBe(1);
    const row = await queryOne<{
      outcome: string;
      status: string;
      ended_at: number | null;
    }>(`SELECT outcome, status, ended_at FROM remote_calls WHERE id = ?`, ["start-s2"]);
    expect(row?.status).toBe("aborted");
    expect(row?.outcome).not.toBe("started");
    expect(["abandoned", "aborted"]).toContain(row?.outcome);
    expect(Number(row?.ended_at)).toBe(2_000);
  });

  it("does not leave a closed sibling in outcome started", async () => {
    await persistRemoteEvent({
      id: "older",
      flightKey: "s2|book|0|a",
      idempotencyKey: "s2|book|0|a",
      provider: "s2-clone",
      path: "book",
      jobId: "book",
      section: "0",
      outcome: "started",
      startedAt: 1_000,
    });
    await closeOpenRemoteCalls({
      flightKey: "s2|book|0|b",
      jobId: "book",
      sectionKey: "0",
      succeeded: true,
      endedAt: 3_000,
      startedAt: 2_000,
    });
    const row = await queryOne<{ outcome: string; status: string }>(
      `SELECT outcome, status FROM remote_calls WHERE id = ?`,
      ["older"]
    );
    expect(row?.status).toBe("superseded");
    expect(row?.outcome).not.toBe("started");
  });
});

describe("joined remote calls", () => {
  it("stores ended_at on a join so the row is not left open", async () => {
    await persistRemoteEvent({
      id: "join-1",
      flightKey: "kokoro|join-book|0",
      idempotencyKey: "kokoro|join-book|0",
      provider: "kokoro",
      path: "book",
      jobId: "join-book",
      section: "0",
      outcome: "joined",
      startedAt: 1_000,
    });
    const joined = await queryOne<{ outcome: string; ended_at: number | null }>(
      `SELECT outcome, ended_at FROM remote_calls WHERE id = ?`,
      ["join-1"]
    );
    expect(joined?.outcome).toBe("joined");
    expect(joined?.ended_at).not.toBeNull();
  });
});

describe("remote_calls repair and prune", () => {
  it("repairs closed started rows and stale joined rows in batches", async () => {
    await execute(
      `INSERT INTO remote_calls (
         id, flight_key, idempotency_key, provider, path, job_id, section_key,
         status, started_at, ended_at, outcome
       ) VALUES
         ('closed-start', 'f1', 'f1', 's2-clone', 'book', 'j', '0', 'aborted', 1000, 2000, 'started'),
         ('open-start', 'f2', 'f2', 's2-clone', 'book', 'j', '1', 'started', 1500, NULL, 'started'),
         ('joined-open', 'f3', 'f3', 'kokoro', 'book', 'j', '0', 'joined', 1600, NULL, 'joined')`
    );
    const repaired = await repairClosedRemoteCalls({ limit: 10 });
    expect(repaired).toBeGreaterThanOrEqual(2);
    const closed = await queryOne<{ outcome: string }>(
      `SELECT outcome FROM remote_calls WHERE id = 'closed-start'`
    );
    expect(closed?.outcome).not.toBe("started");
    const open = await queryOne<{ outcome: string; ended_at: number | null }>(
      `SELECT outcome, ended_at FROM remote_calls WHERE id = 'open-start'`
    );
    expect(open).toEqual({ outcome: "started", ended_at: null });
    const joined = await queryOne<{ ended_at: number | null }>(
      `SELECT ended_at FROM remote_calls WHERE id = 'joined-open'`
    );
    expect(joined?.ended_at).not.toBeNull();
  });

  it("prunes old terminal rows and keeps open and recent rows", async () => {
    const now = 20 * 24 * 60 * 60 * 1000;
    const old = now - 15 * 24 * 60 * 60 * 1000;
    const recent = now - 2 * 24 * 60 * 60 * 1000;
    await executeBatch([
      {
        sql: `INSERT INTO remote_calls (
           id, flight_key, idempotency_key, provider, path, status, started_at, ended_at, outcome
         ) VALUES (?, ?, ?, 'kokoro', 'book', ?, ?, ?, ?)`,
        args: ["old-done", "old-done", "old-done", "success", old, old + 10, "success"],
      },
      {
        sql: `INSERT INTO remote_calls (
           id, flight_key, idempotency_key, provider, path, status, started_at, ended_at, outcome
         ) VALUES (?, ?, ?, 'kokoro', 'book', ?, ?, ?, ?)`,
        args: ["recent-done", "recent-done", "recent-done", "success", recent, recent + 10, "success"],
      },
      {
        sql: `INSERT INTO remote_calls (
           id, flight_key, idempotency_key, provider, path, status, started_at, ended_at, outcome
         ) VALUES (?, ?, ?, 's2-clone', 'book', ?, ?, ?, ?)`,
        args: ["old-open", "old-open", "old-open", "started", old, null, "started"],
      },
    ]);
    const deleted = await pruneTerminalRemoteCalls({ now, retentionMs: 14 * 24 * 60 * 60 * 1000, limit: 10 });
    expect(deleted).toBe(1);
    const ids = (await query<{ id: string }>(`SELECT id FROM remote_calls ORDER BY id`)).map(
      (row) => row.id
    );
    expect(ids).toEqual(["old-open", "recent-done"]);
  });
});

describe("remote_calls query plans", () => {
  it("closes open rows through an open-call index", async () => {
    const now = Date.now();
    const statements: { sql: string; args: (string | number | null)[] }[] = [];
    for (let i = 0; i < 200; i += 1) {
      statements.push({
        sql: `INSERT INTO remote_calls (
           id, flight_key, idempotency_key, provider, path, job_id, section_key,
           status, outcome, started_at, ended_at
         ) VALUES (?, ?, ?, 'kokoro', 'book', ?, ?, ?, ?, ?, ?)`,
        args: [
          `rc-${i}`,
          `flight-${i}`,
          `flight-${i}`,
          `job-${i}`,
          "0",
          i % 5 === 0 ? "started" : "success",
          i % 5 === 0 ? "started" : "success",
          now - i * 60_000,
          i % 5 === 0 ? null : now - i * 60_000 + 1_000,
        ],
      });
    }
    await executeBatch(statements);
    await execute(`ANALYZE`);
    const flightPlan = await plan(CLOSE_OPEN_REMOTE_CALLS_FLIGHT_SQL, [
      now,
      now,
      "flight-0",
      "missing",
    ]);
    expectIndexed(flightPlan);
    expect(flightPlan).toMatch(/idx_remote_calls_open_flight/);

    const sectionPlan = await plan(CLOSE_OPEN_REMOTE_CALLS_SECTION_SQL, [
      now,
      now,
      "job-0",
      "0",
      "other-flight",
      "missing",
    ]);
    expectIndexed(sectionPlan);
    expect(sectionPlan).toMatch(/idx_remote_calls_open_job_section/);
  });

  it("loads open flights without scanning historical remote_calls rows", async () => {
    const now = Date.now();
    const statements: { sql: string; args: (string | number | null)[] }[] = [];
    for (let i = 0; i < 200; i += 1) {
      statements.push({
        sql: `INSERT INTO remote_calls (
           id, flight_key, idempotency_key, provider, path, job_id, status, outcome, started_at, ended_at
         ) VALUES (?, ?, ?, 'kokoro', 'book', ?, ?, ?, ?, ?)`,
        args: [
          `rc-${i}`,
          `flight-${i}`,
          `flight-${i}`,
          `job-${i}`,
          i % 4 === 0 ? "started" : "success",
          i % 4 === 0 ? "started" : "success",
          now - i * 60_000,
          i % 4 === 0 ? null : now - i * 60_000 + 1_000,
        ],
      });
    }
    await executeBatch(statements);
    await execute(`ANALYZE`);
    const detail = await plan(OPEN_REMOTE_CALLS_SQL, [now - 3_600_000, now - 3_600_000]);
    expectIndexed(detail);
    expect(detail).toMatch(/idx_remote_calls_open/);
    expect(detail).not.toMatch(/SCAN remote_calls USING INDEX idx_remote_calls_flight_end/);
  });
});
