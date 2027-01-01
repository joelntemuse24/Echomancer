import { beforeEach, expect, it } from "vitest";
import { CHARS_PER_AUDIO_HOUR, PLANS } from "@/lib/billing/plans";
import { completeReaderChunk, releaseReaderChunk, renewReaderChunk, reserveReaderChunk } from "@/lib/billing/reader-usage";
import { ensureBillingSchema, monthlyUsage } from "@/lib/billing/store";
import { recordTakehomeUsage } from "@/lib/billing/usage";
import { execute, query } from "@/lib/turso";
import { resetDatabase, SIGNED_IN_A, SIGNED_IN_B, USER_A } from "@/test/harness";

const userId = SIGNED_IN_A;
const chunk = { userId, sessionId: "read", chunkId: "sentence-0", chars: 100 };
const limit = PLANS.standard.monthlyHours! * CHARS_PER_AUDIO_HOUR;

beforeEach(resetDatabase);

async function claim() {
  const result = await reserveReaderChunk(chunk);
  if (result.status !== "reserved") throw new Error(result.status);
  return result.reservation;
}

it("admits only one concurrent claim and keeps the first measured duration across retries", async () => {
  const results = await Promise.all([reserveReaderChunk(chunk), reserveReaderChunk(chunk)]);
  expect(results.map(r => r.status).sort()).toEqual(["pending", "reserved"]);
  const winner = results.find(r => r.status === "reserved")!;
  expect((await monthlyUsage(userId)).hours).toBe(0);
  expect(await completeReaderChunk({ ...winner.reservation, userId: SIGNED_IN_B }, 3)).toBe(false);
  expect(await completeReaderChunk(winner.reservation, 1.125)).toBe(true);
  expect(await completeReaderChunk(winner.reservation, 7)).toBe(false);
  await releaseReaderChunk(winner.reservation);
  expect((await reserveReaderChunk(chunk)).status).toBe("generated");
  expect(await query(`SELECT chars_processed, duration_seconds FROM usage_logs`))
    .toEqual([{ chars_processed: 100, duration_seconds: 1.125 }]);
  expect((await reserveReaderChunk({ ...chunk, userId: SIGNED_IN_B })).status).toBe("reserved");
  expect((await reserveReaderChunk({ ...chunk, sessionId: "another" })).status).toBe("reserved");
});

it("serializes separate reads against finished books and returns the portion still available", async () => {
  await recordTakehomeUsage({ userId, jobId: "book", charsProcessed: limit - 150 });
  const results = await Promise.all(["a", "b"].map(sessionId => reserveReaderChunk({ ...chunk, sessionId })));
  expect(results).toContainEqual({ status: "refused", code: "PLAN_HOURS_EXHAUSTED", remainingChars: 50 });
  const winner = results.find(r => r.status === "reserved")!;
  await completeReaderChunk(winner.reservation, 3);
  const partial = await reserveReaderChunk({ ...chunk, chars: 50 });
  if (partial.status !== "reserved") throw new Error(partial.status);
  await completeReaderChunk(partial.reservation, 2);
  expect((await monthlyUsage(userId)).hours).toBe(PLANS.standard.monthlyHours);
  expect((await reserveReaderChunk({ ...chunk, chunkId: "next" })).status).toBe("refused");
  expect((await reserveReaderChunk({ ...chunk, chars: 50 })).status).toBe("generated");
  const next = new Date();
  next.setUTCMonth(next.getUTCMonth() + 1, 1);
  expect((await monthlyUsage(userId, next)).hours).toBe(0);
});

it("releases failures and fences stale completions and cleanup after expiry", async () => {
  const failed = await claim();
  await expect(completeReaderChunk(failed, 0)).rejects.toThrow();
  await releaseReaderChunk(failed);
  const expired = await claim();
  expect(await renewReaderChunk(expired)).toBe(true);
  await execute(`UPDATE usage_logs SET expires_at = unixepoch() - 1`);
  expect(await renewReaderChunk(expired)).toBe(false);
  expect(await completeReaderChunk(expired, 1)).toBe(false);
  expect(await monthlyUsage(userId)).toEqual({ hours: 0 });
  const retry = await claim();
  await releaseReaderChunk(expired);
  expect(await completeReaderChunk(retry, 1)).toBe(true);
});

it("tracks Premium even above the Go limit", async () => {
  await ensureBillingSchema();
  await execute(`INSERT INTO users(id, google_sub, plan_id, plan_renews_at)
    VALUES (?, 'test', 'premium', unixepoch() + 3600)`, [userId]);
  await recordTakehomeUsage({ userId, jobId: "book", charsProcessed: PLANS.go.monthlyHours! * CHARS_PER_AUDIO_HOUR });
  expect(await completeReaderChunk(await claim(), 1)).toBe(true);
  expect((await monthlyUsage(userId)).hours).toBeGreaterThan(PLANS.go.monthlyHours!);
});

it("rejects invalid claims and fails closed on a broken ledger", async () => {
  await expect(reserveReaderChunk({ ...chunk, userId: USER_A })).rejects.toThrow();
  await expect(reserveReaderChunk({ ...chunk, chars: -1 })).rejects.toThrow();
  await ensureBillingSchema();
  await execute(`DROP TABLE usage_logs`);
  await expect(monthlyUsage(userId)).rejects.toThrow();
  await expect(reserveReaderChunk(chunk)).rejects.toThrow();
});
