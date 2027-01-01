import { reserveBookUsage } from "@/lib/billing/book-reservation";
import { recordTakehomeUsage } from "@/lib/billing/usage";
import { claimTakehomeLease } from "@/lib/tts/process-job";
import { CHARS_PER_AUDIO_HOUR, PLANS } from "@/lib/billing/plans";
import { completeReaderChunk, reserveReaderChunk } from "@/lib/billing/reader-usage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { POST } from "@/app/api/jobs/route";
import { execute, queryOne } from "@/lib/turso";
import {
  SIGNED_IN_A,
  UPLOAD_ID_A,
  UPLOAD_ID_B,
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

it("refuses book creation while reader quota is held and after it is generated", async () => {
  const userId = SIGNED_IN_A;
  const pdfStoragePath = await seedUpload({ id: UPLOAD_ID_A, userId, text: "Reading. ".repeat(100) });
  const result = await reserveReaderChunk({
    userId, sessionId: "session", chunkId: "chunk", chars: PLANS.standard.monthlyHours! * CHARS_PER_AUDIO_HOUR,
  });
  if (result.status !== "reserved") throw new Error(result.status);
  async function attempt() {
    const response = await POST(await buildRequest("/api/jobs", {
      userId, body: { mode: "stock", jobKind: "takehome", pdfStoragePath, bookTitle: "Over quota" },
    }));
    expect(response.status).toBe(402);
    expect((await response.json()).code).toBe("PLAN_HOURS_EXHAUSTED");
  }
  await attempt();
  await completeReaderChunk(result.reservation, 10);
  await attempt();
  expect(await queryOne(`SELECT COUNT(*) AS n FROM jobs`)).toEqual({ n: 0 });
});

it("reuses the admitted book at full quota but refuses a different upload without reserving a key", async () => {
  const userId = SIGNED_IN_A;
  const text = "One last book. ".repeat(50);
  const first = await seedUpload({ id: UPLOAD_ID_A, userId, text });
  const other = await seedUpload({ id: UPLOAD_ID_B, userId, text: "Another book. ".repeat(50) });
  await recordTakehomeUsage({
    userId, jobId: "prior", charsProcessed: PLANS.standard.monthlyHours! * CHARS_PER_AUDIO_HOUR - text.length,
  });
  async function create(pdfStoragePath: string) {
    return POST(await buildRequest("/api/jobs", {
      userId, body: { mode: "stock", jobKind: "takehome", pdfStoragePath, bookTitle: "Last read" },
    }));
  }
  const created = await create(first);
  expect(created.status).toBe(200);
  const { jobId } = await created.json();
  const lease = await claimTakehomeLease(jobId);
  if (!lease) throw new Error("Expected a worker lease");
  expect(await reserveBookUsage(userId, jobId, lease, text.length)).toBe("admitted");

  const duplicate = await create(first);
  expect(duplicate.status).toBe(200);
  expect(await duplicate.json()).toMatchObject({ jobId, status: "processing", duplicate: true });
  const refused = await create(other);
  expect(refused.status).toBe(402);
  expect((await refused.json()).code).toBe("PLAN_HOURS_EXHAUSTED");
  expect(await queryOne(`SELECT COUNT(*) AS n FROM jobs`)).toEqual({ n: 1 });
  expect(await queryOne(`SELECT COUNT(*) AS n FROM takehome_create_keys`)).toEqual({ n: 1 });
});
