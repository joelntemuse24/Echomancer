import { beforeEach, describe, expect, it } from "vitest";
import { execute, query, queryOne } from "@/lib/turso";
import { monthlyUsage, resetBillingSchemaCache } from "@/lib/billing/store";
import {
  recordTakehomeUsage,
  reconcileReadyTakehomeUsage,
} from "@/lib/billing/usage";
import { resetDatabase, seedJob, seedUpload, SIGNED_IN_A, UPLOAD_ID_A } from "@/test/harness";

const JOB = "aaaaaaaa-1111-4111-8111-111111111111";

beforeEach(async () => {
  await resetDatabase();
  resetBillingSchemaCache();
});

describe("take-home usage", () => {
  it("records a finished book once across retries", async () => {
    await recordTakehomeUsage({
      userId: SIGNED_IN_A,
      jobId: JOB,
      charsProcessed: 54_000,
    });
    await recordTakehomeUsage({
      userId: SIGNED_IN_A,
      jobId: JOB,
      charsProcessed: 54_000,
    });
    const rows = await query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM usage_logs WHERE job_id = ? AND action = 'takehome_complete'`,
      [JOB]
    );
    expect(Number(rows[0]?.n)).toBe(1);
    expect((await monthlyUsage(SIGNED_IN_A)).hours).toBe(1);
  });

  it("counts a completion row whose month_key was never written", async () => {
    await execute(
      `INSERT INTO usage_logs (user_id, action, chars_processed, created_at, month_key, job_id)
       VALUES (?, 'takehome_complete', 54000, unixepoch(), NULL, ?)`,
      [SIGNED_IN_A, JOB]
    );
    expect((await monthlyUsage(SIGNED_IN_A)).hours).toBe(1);
  });

  it("does not add clone section logs on top of the finished book", async () => {
    await recordTakehomeUsage({
      userId: SIGNED_IN_A,
      jobId: JOB,
      charsProcessed: 54_000,
    });
    await execute(
      `INSERT INTO usage_logs (user_id, action, chars_processed, month_key)
       VALUES (?, 'omnivoice_clone', 54000, strftime('%Y-%m', 'now'))`,
      [SIGNED_IN_A]
    );
    expect((await monthlyUsage(SIGNED_IN_A)).hours).toBe(1);
  });

  it("fills in a ready book that never recorded usage", async () => {
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: SIGNED_IN_A,
      text: "A finished book. ".repeat(20),
    });
    await seedJob({
      id: JOB,
      userId: SIGNED_IN_A,
      pdfStoragePath: pdfPath,
      status: "ready",
      jobKind: "takehome",
      charCount: 108_000,
    });
    await reconcileReadyTakehomeUsage(SIGNED_IN_A);
    const row = await queryOne<{ chars_processed: number; job_id: string }>(
      `SELECT chars_processed, job_id FROM usage_logs WHERE job_id = ?`,
      [JOB]
    );
    expect(row?.chars_processed).toBe(108_000);
    expect((await monthlyUsage(SIGNED_IN_A)).hours).toBe(2);
  });

  it("attaches an older completion row instead of counting the book twice", async () => {
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: SIGNED_IN_A,
      text: "A finished book. ".repeat(20),
    });
    await seedJob({
      id: JOB,
      userId: SIGNED_IN_A,
      pdfStoragePath: pdfPath,
      status: "ready",
      jobKind: "takehome",
      charCount: 54_000,
    });
    await execute(
      `INSERT INTO usage_logs (user_id, action, chars_processed, created_at, month_key)
       VALUES (?, 'takehome_complete', 54000, unixepoch(), strftime('%Y-%m', 'now'))`,
      [SIGNED_IN_A]
    );
    await reconcileReadyTakehomeUsage(SIGNED_IN_A);
    const rows = await query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM usage_logs WHERE user_id = ? AND action = 'takehome_complete'`,
      [SIGNED_IN_A]
    );
    expect(Number(rows[0]?.n)).toBe(1);
    expect((await monthlyUsage(SIGNED_IN_A)).hours).toBe(1);
  });
});
