import { afterEach, describe, expect, it, vi } from "vitest";
import { execute, executeBatch, query, queryOne } from "@/lib/turso";
import { resetDatabase } from "@/test/harness";
import { storagePrefixBounds } from "@/lib/storage-prefix";
import { OPEN_REMOTE_CALLS_SQL } from "@/lib/remote/store";
import {
  ensureTtsJobColumns,
  resetSchemaMigrationCache,
  schemaEnsureDbPasses,
} from "@/lib/tts/schema-migrate";
import { createRateLimiter, resetRateLimitTableCache } from "@/lib/rate-limit";
import { isTursoQuotaError, isWorkerLoopFatal } from "@/lib/transient-error";

async function plan(
  sql: string,
  args: (string | number | boolean | null)[] = []
): Promise<string> {
  const rows = await query<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, args);
  return rows.map((row) => String(row.detail ?? "")).join("\n");
}

function expectNoScan(planText: string, table: string): void {
  expect(planText, planText).not.toMatch(new RegExp(`\\bSCAN ${table}\\b`));
  expect(planText, planText).toMatch(/SEARCH|USING INDEX/);
}

describe("storage prefix bounds", () => {
  it("keeps a sibling id outside the folder", () => {
    const bounds = storagePrefixBounds("pdfs/abc/");
    expect(bounds).toEqual({ start: "pdfs/abc/", end: "pdfs/abc0" });
    const inside = (path: string) => path >= bounds.start && path < bounds.end;
    expect(inside("pdfs/abc/content.txt")).toBe(true);
    expect(inside("pdfs/abc-extra/content.txt")).toBe(false);
    expect(inside("pdfs/abcd/content.txt")).toBe(false);
  });
});

describe("Turso quota errors", () => {
  it("recognises BLOCKED on the error or its cause and does not treat it as fatal", () => {
    const blocked = Object.assign(
      new Error("BLOCKED: SQL read operations are forbidden"),
      { code: "BLOCKED" }
    );
    expect(isTursoQuotaError(blocked)).toBe(true);
    expect(isTursoQuotaError(new Error("SQL read operations are forbidden"))).toBe(true);
    const wrapped = new Error("libsql");
    (wrapped as Error & { cause?: unknown }).cause = blocked;
    expect(isTursoQuotaError(wrapped)).toBe(true);
    expect(isWorkerLoopFatal(blocked)).toBe(false);
    expect(isWorkerLoopFatal(new TypeError("releaseExpired is not a function"))).toBe(true);
  });
});

describe("schema ensure", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("talks to the database once per process", async () => {
    await resetDatabase();
    resetSchemaMigrationCache();
    expect(await ensureTtsJobColumns()).toBe("hot");
    const passes = schemaEnsureDbPasses();
    expect(await ensureTtsJobColumns()).toBe("hot");
    expect(schemaEnsureDbPasses()).toBe(passes);
  });

  it("does not retry schema SQL while Turso reads are blocked", async () => {
    await resetDatabase();
    resetSchemaMigrationCache();
    const blocked = Object.assign(
      new Error("BLOCKED: SQL read operations are forbidden"),
      { code: "BLOCKED" }
    );
    const batch = vi.spyOn(await import("@/lib/turso"), "executeBatch").mockRejectedValue(blocked);
    await ensureTtsJobColumns();
    const calls = batch.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    await ensureTtsJobColumns();
    expect(batch.mock.calls.length).toBe(calls);
    batch.mockRestore();
    resetSchemaMigrationCache();
    expect(await ensureTtsJobColumns()).toBe("hot");
  });

  it("retries a CREATE INDEX that failed for a reason other than quota", async () => {
    await resetDatabase();
    resetSchemaMigrationCache();
    const turso = await import("@/lib/turso");
    const batch = vi.spyOn(turso, "executeBatch").mockRejectedValue(new Error("index failed"));
    const exec = vi.spyOn(turso, "execute").mockRejectedValue(new Error("index failed"));
    expect(await ensureTtsJobColumns()).toBe("migrated");
    const passes = schemaEnsureDbPasses();
    expect(await ensureTtsJobColumns()).toBe("migrated");
    expect(schemaEnsureDbPasses()).toBe(passes + 1);
    batch.mockRestore();
    exec.mockRestore();
    resetSchemaMigrationCache();
    expect(await ensureTtsJobColumns()).toBe("hot");
  });

  it("creates a missing remote_calls index on the hot path without rebuilding tables", async () => {
    await resetDatabase();
    await execute(`DROP INDEX idx_remote_calls_flight_end`);
    const before = await queryOne<{ name: string | null }>(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_remote_calls_flight_end'`
    );
    expect(before?.name ?? null).toBeNull();
    resetSchemaMigrationCache();
    expect(await ensureTtsJobColumns()).toBe("hot");
    const after = await queryOne<{ name: string | null }>(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_remote_calls_flight_end'`
    );
    expect(after?.name).toBe("idx_remote_calls_flight_end");
    const jobs = await queryOne<{ sql: string | null }>(
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'jobs'`
    );
    expect(jobs?.sql ?? "").toMatch(/CREATE TABLE/);
  });
});

describe("remote_calls rows read", () => {
  it("loads open flights through the started_at index", async () => {
    await resetDatabase();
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
    const detail = await plan(OPEN_REMOTE_CALLS_SQL, [now - 3_600_000, now - 3_600_000]);
    expect(detail).toMatch(/idx_remote_calls_open/);
    expect(detail).not.toMatch(/SCAN remote_calls(?!\s+USING INDEX)/);
    expect(detail).not.toMatch(/SCAN remote_calls USING INDEX idx_remote_calls_flight_end/);
  });

});

describe("harmless index plans", () => {
  it("searches prefix, email, rate-limit, and clip-day indexes", async () => {
    await resetDatabase();
    await execute(
      `INSERT INTO jobs (
         id, user_id, book_title, pdf_storage_path, status, job_kind
       ) VALUES ('job-1', 'user-a', 'Book', 'pdfs/upload-1/content.txt', 'ready', 'takehome')`
    );
    await execute(
      `INSERT INTO users (id, google_sub, email, email_verified, created_at)
       VALUES ('user_1', 'sub-1', 'Person@Example.com', 1, 1)`
    );
    await execute(`ANALYZE`);

    const bounds = storagePrefixBounds("pdfs/upload-1/");
    expectNoScan(
      await plan(
        `SELECT COUNT(*) AS total FROM jobs
         WHERE pdf_storage_path >= ? AND pdf_storage_path < ?`,
        [bounds.start, bounds.end]
      ),
      "jobs"
    );

    const emailPlan = await plan(
      `SELECT * FROM users
       WHERE lower(email) = ? AND email_verified = 1
       ORDER BY created_at ASC
       LIMIT 1`,
      ["person@example.com"]
    );
    expectNoScan(emailPlan, "users");
    expect(emailPlan).toMatch(/idx_users_email_lower/);

    resetRateLimitTableCache();
    const limit = createRateLimiter("plan", 5, 60_000);
    expect(await limit("reader")).toBe(true);
    expectNoScan(
      await plan(`DELETE FROM rate_limits WHERE window_start < ?`, [0]),
      "rate_limits"
    );

    expectNoScan(
      await plan(`SELECT COUNT(*) AS n FROM youtube_clips WHERE created_at >= ?`, [1]),
      "youtube_clips"
    );

    const folderPlan = await plan(
      `SELECT id FROM jobs
       WHERE user_id = ? AND deleted_at IS NULL AND library_folder_id = ?
       ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      ["user-a", "folder-a", 20, 0]
    );
    expectNoScan(folderPlan, "jobs");
    expect(folderPlan).toMatch(/idx_jobs_user_folder_created|idx_jobs_user_created|idx_jobs_user_id/);
  });
});
