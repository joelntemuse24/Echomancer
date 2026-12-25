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

  it("does not double-count a legacy row after updated_at moves", async () => {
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
    const finishedAt = Math.floor(Date.now() / 1000) - 3 * 24 * 60 * 60;
    await execute(
      `UPDATE jobs
          SET download_ready_at = NULL,
              created_at = ?,
              updated_at = unixepoch()
        WHERE id = ?`,
      [finishedAt, JOB]
    );
    await execute(
      `INSERT INTO usage_logs (user_id, action, chars_processed, created_at, month_key)
       VALUES (?, 'takehome_complete', 54000, ?, strftime('%Y-%m', 'now'))`,
      [SIGNED_IN_A, finishedAt]
    );
    await reconcileReadyTakehomeUsage(SIGNED_IN_A);
    const rows = await query<{ n: number; chars: number }>(
      `SELECT COUNT(*) AS n, COALESCE(SUM(chars_processed), 0) AS chars
         FROM usage_logs WHERE user_id = ? AND action = 'takehome_complete'`,
      [SIGNED_IN_A]
    );
    expect(Number(rows[0]?.n)).toBe(1);
    expect(Number(rows[0]?.chars)).toBe(54_000);
    expect((await monthlyUsage(SIGNED_IN_A)).hours).toBe(1);
  });

  it("does not attach a legacy row whose character count differs", async () => {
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
       VALUES (?, 'takehome_complete', 48000, unixepoch(), strftime('%Y-%m', 'now'))`,
      [SIGNED_IN_A]
    );
    await reconcileReadyTakehomeUsage(SIGNED_IN_A);
    const leftover = await queryOne<{
      job_id: string | null;
      chars_processed: number;
    }>(
      `SELECT job_id, chars_processed FROM usage_logs
        WHERE user_id = ? AND chars_processed = 48000`,
      [SIGNED_IN_A]
    );
    expect(leftover?.job_id).toBeNull();
    const filled = await queryOne<{ chars_processed: number; job_id: string }>(
      `SELECT chars_processed, job_id FROM usage_logs WHERE job_id = ?`,
      [JOB]
    );
    expect(filled?.chars_processed).toBe(54_000);
  });

  it("does not attach a deleted book's leftover row from last month", async () => {
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: SIGNED_IN_A,
      text: "A finished book. ".repeat(20),
    });
    const deletedJob = "bbbbbbbb-2222-4222-8222-222222222222";
    await seedJob({
      id: deletedJob,
      userId: SIGNED_IN_A,
      pdfStoragePath: pdfPath,
      status: "ready",
      jobKind: "takehome",
      charCount: 54_000,
    });
    await seedJob({
      id: JOB,
      userId: SIGNED_IN_A,
      pdfStoragePath: pdfPath,
      status: "ready",
      jobKind: "takehome",
      charCount: 540_000,
    });
    const lastMonth = new Date();
    lastMonth.setUTCMonth(lastMonth.getUTCMonth() - 1, 15);
    const finishedAt = Math.floor(lastMonth.getTime() / 1000);
    await execute(`UPDATE jobs SET deleted_at = unixepoch() WHERE id = ?`, [
      deletedJob,
    ]);
    await execute(
      `INSERT INTO usage_logs (user_id, action, chars_processed, created_at, month_key)
       VALUES (?, 'takehome_complete', 54000, ?, strftime('%Y-%m', ?, 'unixepoch'))`,
      [SIGNED_IN_A, finishedAt, finishedAt]
    );
    await reconcileReadyTakehomeUsage(SIGNED_IN_A);
    const leftover = await queryOne<{
      job_id: string | null;
      chars_processed: number;
      month_key: string;
    }>(
      `SELECT job_id, chars_processed, month_key FROM usage_logs
        WHERE user_id = ? AND chars_processed = 54000`,
      [SIGNED_IN_A]
    );
    expect(leftover?.job_id).toBeNull();
    expect(leftover?.chars_processed).toBe(54_000);
    const filled = await queryOne<{ chars_processed: number; job_id: string }>(
      `SELECT chars_processed, job_id FROM usage_logs WHERE job_id = ?`,
      [JOB]
    );
    expect(filled?.chars_processed).toBe(540_000);
    expect((await monthlyUsage(SIGNED_IN_A)).hours).toBe(10);
  });

  it("does not attach a deleted book's leftover row from the same day", async () => {
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: SIGNED_IN_A,
      text: "A finished book. ".repeat(20),
    });
    const deletedJob = "bbbbbbbb-2222-4222-8222-222222222222";
    await seedJob({
      id: deletedJob,
      userId: SIGNED_IN_A,
      pdfStoragePath: pdfPath,
      status: "ready",
      jobKind: "takehome",
      charCount: 54_000,
    });
    await seedJob({
      id: JOB,
      userId: SIGNED_IN_A,
      pdfStoragePath: pdfPath,
      status: "ready",
      jobKind: "takehome",
      charCount: 540_000,
    });
    await execute(`UPDATE jobs SET deleted_at = unixepoch() WHERE id = ?`, [
      deletedJob,
    ]);
    await execute(
      `INSERT INTO usage_logs (user_id, action, chars_processed, created_at, month_key)
       VALUES (?, 'takehome_complete', 54000, unixepoch(), strftime('%Y-%m', 'now'))`,
      [SIGNED_IN_A]
    );
    await reconcileReadyTakehomeUsage(SIGNED_IN_A);
    const leftover = await queryOne<{
      job_id: string | null;
      chars_processed: number;
    }>(
      `SELECT job_id, chars_processed FROM usage_logs
        WHERE user_id = ? AND chars_processed = 54000`,
      [SIGNED_IN_A]
    );
    expect(leftover?.job_id).toBeNull();
    expect(leftover?.chars_processed).toBe(54_000);
    const filled = await queryOne<{ chars_processed: number; job_id: string }>(
      `SELECT chars_processed, job_id FROM usage_logs WHERE job_id = ?`,
      [JOB]
    );
    expect(filled?.chars_processed).toBe(540_000);
    expect((await monthlyUsage(SIGNED_IN_A)).hours).toBe(11);
  });

  it("does not let an earlier ready book take a later book's leftover row", async () => {
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: SIGNED_IN_A,
      text: "A finished book. ".repeat(20),
    });
    const laterJob = "cccccccc-3333-4333-8333-333333333333";
    const earlierAt = Math.floor(Date.now() / 1000) - 60;
    const laterAt = earlierAt + 30;
    await seedJob({
      id: JOB,
      userId: SIGNED_IN_A,
      pdfStoragePath: pdfPath,
      status: "ready",
      jobKind: "takehome",
      charCount: 540_000,
    });
    await seedJob({
      id: laterJob,
      userId: SIGNED_IN_A,
      pdfStoragePath: pdfPath,
      status: "ready",
      jobKind: "takehome",
      charCount: 54_000,
    });
    await execute(`UPDATE jobs SET created_at = ? WHERE id = ?`, [
      earlierAt,
      JOB,
    ]);
    await execute(`UPDATE jobs SET created_at = ? WHERE id = ?`, [
      laterAt,
      laterJob,
    ]);
    await execute(
      `INSERT INTO usage_logs (user_id, action, chars_processed, created_at, month_key)
       VALUES (?, 'takehome_complete', 54000, ?, strftime('%Y-%m', 'now'))`,
      [SIGNED_IN_A, laterAt]
    );
    await reconcileReadyTakehomeUsage(SIGNED_IN_A);
    const later = await queryOne<{ chars_processed: number; job_id: string }>(
      `SELECT chars_processed, job_id FROM usage_logs WHERE job_id = ?`,
      [laterJob]
    );
    expect(later?.chars_processed).toBe(54_000);
    const earlier = await queryOne<{ chars_processed: number; job_id: string }>(
      `SELECT chars_processed, job_id FROM usage_logs WHERE job_id = ?`,
      [JOB]
    );
    expect(earlier?.chars_processed).toBe(540_000);
    expect((await monthlyUsage(SIGNED_IN_A)).hours).toBe(11);
  });

  it("does not recharge a previous-month book into the current month", async () => {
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
    const lastMonth = new Date();
    lastMonth.setUTCMonth(lastMonth.getUTCMonth() - 1, 15);
    const finishedAt = Math.floor(lastMonth.getTime() / 1000);
    await execute(
      `UPDATE jobs
          SET download_ready_at = NULL,
              created_at = ?,
              updated_at = unixepoch()
        WHERE id = ?`,
      [finishedAt, JOB]
    );
    await execute(
      `INSERT INTO usage_logs (user_id, action, chars_processed, created_at, month_key)
       VALUES (?, 'takehome_complete', 54000, ?, strftime('%Y-%m', ?, 'unixepoch'))`,
      [SIGNED_IN_A, finishedAt, finishedAt]
    );
    await reconcileReadyTakehomeUsage(SIGNED_IN_A);
    const rows = await query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM usage_logs WHERE user_id = ? AND action = 'takehome_complete'`,
      [SIGNED_IN_A]
    );
    expect(Number(rows[0]?.n)).toBe(1);
    expect((await monthlyUsage(SIGNED_IN_A)).hours).toBe(0);
  });
});
