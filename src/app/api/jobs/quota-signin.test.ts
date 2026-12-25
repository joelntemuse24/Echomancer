import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { POST } from "@/app/api/jobs/route";
import { execute, queryOne } from "@/lib/turso";
import {
  SIGNED_IN_A,
  UPLOAD_ID_A,
  USER_A,
  buildRequest,
  jobRow,
  resetDatabase,
  seedUpload,
} from "@/test/harness";

const DREW_ENV = {
  DREW_ENABLED: "1",
  DREW_URL: "https://example.modal.run",
  DREW_TOKEN: "token",
} as const;

beforeEach(async () => {
  await resetDatabase();
  Object.assign(process.env, DREW_ENV);
});

afterEach(() => {
  delete process.env.DREW_ENABLED;
  delete process.env.DREW_URL;
  delete process.env.DREW_TOKEN;
});

describe("generation requires sign-in", () => {
  it("refuses a signed-out create and inserts nothing", async () => {
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: USER_A,
      text: "A book that should wait for sign-in. ".repeat(20),
    });
    const response = await POST(
      await buildRequest("/api/jobs", {
        userId: USER_A,
        body: {
          mode: "stock",
          jobKind: "takehome",
          pdfStoragePath: pdfPath,
          bookTitle: "Signed out",
        },
      })
    );
    expect(response.status).toBe(401);
    expect((await response.json()).code).toBe("SIGN_IN_REQUIRED");
    const row = await queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM jobs WHERE pdf_storage_path = ?`,
      [pdfPath]
    );
    expect(Number(row?.n)).toBe(0);
  });
});

describe("quota uses the stored upload size", () => {
  it("ignores a spoofed client charCount", async () => {
    const text = "A".repeat(60_000);
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: SIGNED_IN_A,
      text,
    });
    await execute(
      `INSERT INTO usage_logs (user_id, action, chars_processed, month_key, job_id)
       VALUES (?, 'takehome_complete', ?, strftime('%Y-%m', 'now'), 'prior-book')`,
      [SIGNED_IN_A, 25 * 54_000 - 1_000]
    );
    const response = await POST(
      await buildRequest("/api/jobs", {
        userId: SIGNED_IN_A,
        body: {
          mode: "stock",
          jobKind: "takehome",
          pdfStoragePath: pdfPath,
          bookTitle: "Spoofed size",
          charCount: 10,
        },
      })
    );
    expect(response.status).toBe(402);
    expect((await response.json()).code).toBe("PLAN_HOURS_EXHAUSTED");
  });

  it("stores the upload size even when the client sends a smaller count", async () => {
    const text = "The lamps were lit along the quay. ".repeat(40);
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: SIGNED_IN_A,
      text,
    });
    const response = await POST(
      await buildRequest("/api/jobs", {
        userId: SIGNED_IN_A,
        body: {
          mode: "stock",
          jobKind: "takehome",
          pdfStoragePath: pdfPath,
          bookTitle: "Stored size",
          charCount: 1,
        },
      })
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect((await jobRow(body.jobId))?.char_count).toBe(text.length);
  });

  it("refuses a take-home while extract is unfinished and the month is full", async () => {
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: SIGNED_IN_A,
      text: "A book still being read. ".repeat(20),
    });
    await execute(
      `UPDATE uploads SET status = 'extracting', char_count = 0 WHERE id = ?`,
      [UPLOAD_ID_A]
    );
    await execute(
      `INSERT INTO usage_logs (user_id, action, chars_processed, month_key, job_id)
       VALUES (?, 'takehome_complete', ?, strftime('%Y-%m', 'now'), 'prior-book')`,
      [SIGNED_IN_A, 25 * 54_000]
    );
    const response = await POST(
      await buildRequest("/api/jobs", {
        userId: SIGNED_IN_A,
        body: {
          mode: "stock",
          jobKind: "takehome",
          pdfStoragePath: pdfPath,
          bookTitle: "Still extracting",
        },
      })
    );
    expect(response.status).toBe(402);
    expect((await response.json()).code).toBe("PLAN_HOURS_EXHAUSTED");
    const row = await queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM jobs WHERE pdf_storage_path = ?`,
      [pdfPath]
    );
    expect(Number(row?.n)).toBe(0);
  });
});
