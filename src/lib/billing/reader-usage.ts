import { randomUUID } from "node:crypto";
import { isDurableUserId } from "@/lib/auth/session";
import { CHARS_PER_AUDIO_HOUR } from "@/lib/billing/plans";
import { getPlan, monthKey } from "@/lib/billing/store";
import {
  LEDGER_CURRENT,
  MONTHLY_CHARACTERS_SQL,
  monthlyCharacterArgs,
  prepareUsageLedger,
} from "@/lib/billing/usage";
import { LEASE_TTL_SECONDS } from "@/lib/tts/lease-ttl";
import { execute, executeBatch } from "@/lib/turso";

export type ReaderReservation = { userId: string; token: string };

type ReservationResult =
  | { status: "reserved"; reservation: ReaderReservation; expiresAt: number }
  | { status: "pending" | "generated" }
  | { status: "refused"; code: "PLAN_HOURS_EXHAUSTED"; remainingChars: number };

/** Server-derived identity and sentence range only. Never persist text or URLs. */
export async function reserveReaderChunk(input: {
  userId: string;
  sessionId: string;
  chunkId: string;
  chars: number;
}): Promise<ReservationResult> {
  const { userId, sessionId, chunkId, chars } = input;
  if (!isDurableUserId(userId) || !sessionId || !chunkId || !Number.isSafeInteger(chars) || chars <= 0) {
    throw new Error("Invalid reader chunk");
  }
  if (!Number.isSafeInteger(LEASE_TTL_SECONDS) || LEASE_TTL_SECONDS <= 0) {
    throw new Error("Invalid synthesis lease TTL");
  }
  await prepareUsageLedger(userId);
  const now = new Date();
  const { monthlyHours } = await getPlan(userId, now.getTime());
  const limit = monthlyHours == null ? null : monthlyHours * CHARS_PER_AUDIO_HOUR;
  const key = JSON.stringify([sessionId, chunkId]);
  const token = randomUUID();
  const month = monthKey(now);
  const args = monthlyCharacterArgs(userId, now);

  // One write transaction: no competing chunk can spend the same remaining characters.
  const [, , result] = await executeBatch([
    {
      sql: `DELETE FROM usage_logs WHERE user_id = ? AND action = 'reader_reserved' AND expires_at <= unixepoch()`,
      args: [userId],
    },
    {
      sql: `INSERT INTO usage_logs (id, user_id, reader_key, action, chars_processed, month_key, created_at, expires_at)
            SELECT ?, ?, ?, 'reader_reserved', ?, ?, unixepoch(), unixepoch() + ? FROM (${MONTHLY_CHARACTERS_SQL})
             WHERE (${LEDGER_CURRENT}) AND (? IS NULL OR generated + held + ? <= ?)
            ON CONFLICT(user_id, reader_key) WHERE reader_key IS NOT NULL DO NOTHING`,
      args: [token, userId, key, chars, month, LEASE_TTL_SECONDS, ...args, userId, month, limit, chars, limit],
    },
    {
      sql: `SELECT id, action, expires_at, ? - generated - held AS remaining FROM (${MONTHLY_CHARACTERS_SQL})
            LEFT JOIN usage_logs ON user_id = ? AND reader_key = ?
            WHERE ${LEDGER_CURRENT}`,
      args: [limit, ...args, userId, key, userId, month],
    },
  ]);
  const row = result?.rows[0];
  if (!row) throw new Error("Missing reservation result");
  if (row.id === token) return { status: "reserved", reservation: { userId, token }, expiresAt: Number(row.expires_at) };
  if (row.action === "reader_generated") return { status: "generated" };
  if (row.action === "reader_reserved") return { status: "pending" };
  if (row.remaining == null) throw new Error("Reader quota unavailable");
  return { status: "refused", code: "PLAN_HOURS_EXHAUSTED", remainingChars: Math.max(0, Number(row.remaining)) };
}

/** A slow synthesis must not reclaim an expired or replaced hold. */
export async function renewReaderChunk({ userId, token }: ReaderReservation) {
  const result = await execute(
    `UPDATE usage_logs SET expires_at = unixepoch() + ?
      WHERE user_id = ? AND id = ? AND action = 'reader_reserved' AND expires_at > unixepoch()`,
    [LEASE_TTL_SECONDS, userId, token]
  );
  return result.rowsAffected === 1;
}

/** Commit before delivery, only after the audio guard passes. Keep the admission month. */
export async function completeReaderChunk({ userId, token }: ReaderReservation, durationSeconds: number) {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new Error("Invalid audio duration");
  const result = await execute(
    `UPDATE usage_logs SET action = 'reader_generated', duration_seconds = ?, expires_at = NULL
      WHERE user_id = ? AND id = ? AND action = 'reader_reserved' AND expires_at > unixepoch()`,
    [durationSeconds, userId, token]
  );
  return result.rowsAffected === 1;
}

/** Safe in finally: a committed charge or a successor's claim cannot be removed. */
export async function releaseReaderChunk({ userId, token }: ReaderReservation) {
  await execute(`DELETE FROM usage_logs WHERE user_id = ? AND id = ? AND action = 'reader_reserved'`,
    [userId, token]);
}
