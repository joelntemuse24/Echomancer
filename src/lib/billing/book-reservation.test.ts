import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reserveBookUsage } from "@/lib/billing/book-reservation";
import { CHARS_PER_AUDIO_HOUR, PLANS } from "@/lib/billing/plans";
import { reserveReaderChunk } from "@/lib/billing/reader-usage";
import { ensureBillingSchema, monthKey, monthlyUsage } from "@/lib/billing/store";
import { recordTakehomeUsage } from "@/lib/billing/usage";
import * as db from "@/lib/turso";
import { claimTakehomeLease } from "@/lib/tts/process-job";
import { resetDatabase, seedJob, SIGNED_IN_A as userId } from "@/test/harness";

const limit = PLANS.standard.monthlyHours! * CHARS_PER_AUDIO_HOUR;
const reader = (chunkId = "first") => reserveReaderChunk({ userId, sessionId: "read", chunkId, chars: 100 });
async function book(id = "book") {
  await seedJob({ id, userId, pdfStoragePath: "test.txt" });
  const token = await claimTakehomeLease(id);
  if (!token) throw new Error("No lease");
  return () => reserveBookUsage(userId, id, token, 100);
}

beforeEach(async () => {
  await resetDatabase();
  await recordTakehomeUsage({ userId, jobId: "prior", charsProcessed: limit - 100 });
});
afterEach(() => { vi.restoreAllMocks(); });

it("admits exactly one contender for the last characters, even across two workers and a reader", async () => {
  const a = await book("a");
  const b = await book("b");
  const [first, second, chunk] = await Promise.all([a(), b(), reader()]);
  expect([first === "admitted", second === "admitted", chunk.status === "reserved"].filter(Boolean)).toHaveLength(1);
  expect((await monthlyUsage(userId)).reservedHours).toBe(100 / CHARS_PER_AUDIO_HOUR);
});

it("does not bypass a reader that reserved after the web check", async () => {
  const admit = await book();
  expect((await reader()).status).toBe("reserved");
  expect(await admit()).toContain("used up");
});

it("replaces its own hold across waves and converts once in the ready update", async () => {
  const admit = await book();
  expect(await admit()).toBe("admitted");
  expect(await admit()).toBe("admitted");
  await db.execute(`UPDATE jobs SET status = 'queued', processing_lease_token = NULL, lease_expires_at = NULL`);
  expect((await reader()).status).toBe("refused");
  const next = await claimTakehomeLease("book");
  expect(await reserveBookUsage(userId, "book", next!, 100)).toBe("admitted");
  expect(await admit()).toBe("lost");
  await db.execute(`UPDATE jobs SET lease_expires_at = unixepoch() + 300`);
  expect(await db.queryOne(`SELECT expires_at = lease_expires_at AS synced FROM usage_logs JOIN jobs ON jobs.id = job_id`))
    .toEqual({ synced: 1 });
  await db.execute(`UPDATE jobs SET status = 'ready', duration_seconds = 12`);
  await db.execute(`UPDATE jobs SET status = 'ready'`);
  expect(await db.query(`SELECT action, chars_processed, duration_seconds FROM usage_logs WHERE job_id = 'book'`))
    .toEqual([{ action: "takehome_complete", chars_processed: 100, duration_seconds: 12 }]);
  expect(await monthlyUsage(userId)).toEqual({ hours: PLANS.standard.monthlyHours });
  expect((await reader()).status).toBe("refused");
});

it.each(["status = 'failed'", "status = 'cancelled'", "deleted_at = unixepoch()"])("releases immediately on %s", async patch => {
  expect(await (await book())()).toBe("admitted");
  await db.execute(`UPDATE jobs SET ${patch}`);
  expect((await reader()).status).toBe("reserved");
});

it("does not revive expired capacity when the lease is reclaimed", async () => {
  const admit = await book();
  expect(await admit()).toBe("admitted");
  await db.execute(`UPDATE jobs SET lease_expires_at = unixepoch() - 1`);
  expect((await reader()).status).toBe("reserved");
  const next = await claimTakehomeLease("book");
  await expect(db.execute(`UPDATE jobs SET status = 'ready'`)).rejects.toThrow(/Expired book reservation/);
  expect(await admit()).toBe("lost");
  expect(await reserveBookUsage(userId, "book", next!, 100)).toContain("used up");
});

it("settles against the admitted UTC month even across midnight", async () => {
  const admit = await book();
  expect(await admit()).toBe("admitted");
  const previous = new Date();
  previous.setUTCMonth(previous.getUTCMonth() - 1, 1);
  await db.execute(`UPDATE usage_logs SET month_key = ? WHERE job_id = 'book'`, [monthKey(previous)]);
  expect((await reader()).status).toBe("reserved");
  await db.execute(`UPDATE jobs SET status = 'ready'`);
  expect((await monthlyUsage(userId, previous)).hours).toBe(100 / CHARS_PER_AUDIO_HOUR);
  expect((await monthlyUsage(userId)).hours).toBe((limit - 100) / CHARS_PER_AUDIO_HOUR);
});

it("rechecks this month's quota when reclaiming a prior-month wave", async () => {
  const admit = await book();
  expect(await admit()).toBe("admitted");
  await db.execute(`UPDATE usage_logs SET month_key = strftime('%Y-%m', 'now', 'start of month', '-1 month')
    WHERE job_id = 'book'`);
  expect((await reader()).status).toBe("reserved");
  expect(await admit()).toContain("used up");
});

it("rolls back publication if settlement fails", async () => {
  expect(await (await book())()).toBe("admitted");
  await db.execute(`CREATE TRIGGER reject_charge BEFORE UPDATE OF action ON usage_logs
    BEGIN SELECT RAISE(ABORT, 'charge failed'); END`);
  await expect(db.execute(`UPDATE jobs SET status = 'ready'`)).rejects.toThrow();
  expect(await db.queryOne(`SELECT status FROM jobs`)).toEqual({ status: "processing" });
  expect((await reader()).status).toBe("refused");
});

it("skips historical reads between chunks and rechecks newly imported ready jobs", async () => {
  await ensureBillingSchema();
  const log = vi.spyOn(db, "query");
  await monthlyUsage(userId);
  log.mockClear();
  await reader();
  await reader("second");
  expect(log.mock.calls.filter(([sql]) => sql.includes("FROM jobs"))).toHaveLength(0);
  await seedJob({ id: "import", status: "ready", userId, pdfStoragePath: "old.txt", charCount: 100 });
  expect((await monthlyUsage(userId)).hours).toBe(PLANS.standard.monthlyHours);
});
