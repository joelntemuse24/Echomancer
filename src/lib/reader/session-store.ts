import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { PLAYBACK_GRANT_TTL_MS } from "@/lib/auth/playback-grant";
import { getSessionSecret } from "@/lib/auth/session";
import { LEASE_TTL_SECONDS } from "@/lib/tts/lease-ttl";
import { execute, executeBatch, getTursoClient, queryOne } from "@/lib/turso";
import type { ReaderReservation } from "@/lib/billing/reader-usage";
import type { ReaderAudio } from "./multipart";
import { cancelLocalSession } from "./active";
import { getReadingVoice } from "./voice";
import { DEFAULT_VOICE_ID } from "@/lib/tts/catalog";

export type ReaderClient = { userId: string; familyId: string };
export type ReaderSession = { id: string; voice_id: string; stopped: number };

const schema = `CREATE TABLE IF NOT EXISTS reader_sessions (
  id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL REFERENCES companion_families(family_id) ON DELETE CASCADE,
  request_key TEXT NOT NULL,
  voice_id TEXT NOT NULL,
  stopped INTEGER NOT NULL DEFAULT 0,
  UNIQUE(family_id, request_key)
);
CREATE TABLE IF NOT EXISTS reader_retries (
  session_id TEXT NOT NULL REFERENCES reader_sessions(id) ON DELETE CASCADE,
  sentence_index INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  audio BLOB NOT NULL,
  duration_seconds REAL NOT NULL,
  chars INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(session_id, sentence_index)
);
CREATE INDEX IF NOT EXISTS reader_retries_expiry ON reader_retries(expires_at);
CREATE TABLE IF NOT EXISTS reader_prefix_retries (
  session_id TEXT NOT NULL REFERENCES reader_sessions(id) ON DELETE CASCADE,
  sentence_index INTEGER NOT NULL,
  source_offset INTEGER NOT NULL,
  admitted INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  audio BLOB NOT NULL,
  duration_seconds REAL NOT NULL,
  chars INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(session_id, sentence_index, source_offset)
);
CREATE INDEX IF NOT EXISTS reader_prefix_expiry ON reader_prefix_retries(expires_at);
CREATE TABLE IF NOT EXISTS reader_range_receipts (
  session_id TEXT NOT NULL REFERENCES reader_sessions(id) ON DELETE CASCADE,
  sentence_index INTEGER NOT NULL,
  source_offset INTEGER NOT NULL,
  chars INTEGER NOT NULL,
  admitted INTEGER NOT NULL,
  proof TEXT NOT NULL,
  repair_token TEXT,
  repair_until INTEGER,
  PRIMARY KEY(session_id, sentence_index, source_offset)
);`;
let initialized: ReturnType<typeof getTursoClient> | undefined;

async function ensureTables() {
  const db = getTursoClient();
  if (initialized === db) return;
  await executeBatch(schema.split(";").filter(Boolean).map((sql) => ({ sql })));
  initialized = db;
}

const nowMs = `CAST(unixepoch('subsec') * 1000 AS INTEGER)`;
const liveSession = `FROM reader_sessions s
  JOIN companion_families f ON f.family_id = s.family_id JOIN users u ON u.id = f.user_id
  WHERE s.id = ? AND f.family_id = ? AND f.user_id = ? AND f.expires_at > ${nowMs}`;

export async function openSession(client: ReaderClient, key: string) {
  await ensureTables();
  const voice = (await getReadingVoice(client.userId)) ?? DEFAULT_VOICE_ID;
  // The first insert pins the voice. A replay must not stop a newer read.
  const id = randomUUID();
  const [, stopped, , , , result] = await executeBatch([
    { sql: `INSERT INTO reader_sessions (id, family_id, request_key, voice_id)
            SELECT ?, family_id, ?, ? FROM companion_families WHERE family_id = ? AND user_id = ?
            AND expires_at > ${nowMs} ON CONFLICT(family_id, request_key) DO NOTHING`,
      args: [id, key, voice, client.familyId, client.userId] },
    { sql: `UPDATE reader_sessions SET stopped = 1 WHERE family_id = ? AND stopped = 0
            AND id <> ? AND EXISTS (SELECT 1 FROM reader_sessions WHERE id = ?) RETURNING id`,
      args: [client.familyId, id, id] },
    { sql: `DELETE FROM reader_retries WHERE session_id IN
            (SELECT id FROM reader_sessions WHERE family_id = ? AND stopped = 1)`, args: [client.familyId] },
    { sql: `DELETE FROM reader_prefix_retries WHERE session_id IN
            (SELECT id FROM reader_sessions WHERE family_id = ? AND stopped = 1)`, args: [client.familyId] },
    { sql: `DELETE FROM reader_range_receipts WHERE session_id IN
            (SELECT id FROM reader_sessions WHERE family_id = ? AND stopped = 1)`, args: [client.familyId] },
    { sql: `SELECT id, voice_id, stopped FROM reader_sessions WHERE family_id = ? AND request_key = ?`,
      args: [client.familyId, key] },
  ]);
  for (const old of stopped!.rows) cancelLocalSession(String(old.id));
  const row = result?.rows[0];
  if (!row) throw new Error("Missing reader session");
  return { id: String(row.id), voice_id: String(row.voice_id), stopped: Number(row.stopped) };
}

export async function findSession(client: ReaderClient, id: string) {
  await ensureTables();
  return queryOne<ReaderSession>(`SELECT s.id, s.voice_id, s.stopped ${liveSession}`, [id, client.familyId, client.userId]);
}

// A keyed fingerprint prevents a retry with different text from replaying a private take.
export function fingerprint(sessionId: string, index: number, start: number, text: string) {
  return createHmac("sha256", getSessionSecret()).update(JSON.stringify(["reader", sessionId, index, start, text])).digest("hex");
}

export async function markStopped(client: ReaderClient, id: string) {
  await ensureTables();
  const [stopped] = await executeBatch([
    { sql: `UPDATE reader_sessions SET stopped = 1 WHERE id IN (SELECT s.id ${liveSession})`,
      args: [id, client.familyId, client.userId] },
    { sql: `DELETE FROM reader_retries WHERE session_id = ? AND changes() = 1`, args: [id] },
    { sql: `DELETE FROM reader_prefix_retries WHERE session_id = ? AND EXISTS
            (SELECT 1 ${liveSession} AND s.stopped = 1)`, args: [id, id, client.familyId, client.userId] },
    { sql: `DELETE FROM reader_range_receipts WHERE session_id = ? AND EXISTS
            (SELECT 1 ${liveSession} AND s.stopped = 1)`, args: [id, id, client.familyId, client.userId] },
  ]);
  if (!stopped?.rowsAffected) return false;
  cancelLocalSession(id);
  return true;
}

export const reconnectWindow = PLAYBACK_GRANT_TTL_MS;

// Keep the entire chain together while its last committed range has a live suffix.
const liveSuffix = `EXISTS (
  SELECT 1 FROM reader_prefix_retries tail
  JOIN reader_sessions s ON s.id = tail.session_id
  JOIN companion_families f ON f.family_id = s.family_id
  JOIN usage_logs u ON u.user_id = f.user_id AND u.reader_key = json_array(
    tail.session_id, tail.sentence_index || ':' || (tail.source_offset + tail.chars))
  WHERE tail.session_id = reader_prefix_retries.session_id
    AND tail.sentence_index = reader_prefix_retries.sentence_index
    AND u.action = 'reader_reserved' AND u.expires_at > unixepoch()
)`;

export async function retainPrefixes(key: SentenceKey) {
  await executeBatch([{
    sql: `UPDATE reader_prefix_retries SET expires_at = ${nowMs} + ?
          WHERE session_id = ? AND sentence_index = ? AND fingerprint = ?`,
    args: [reconnectWindow, key.sessionId, key.index, key.digest],
  }]);
}

export async function sweepReaderRetries() {
  await ensureTables();
  await executeBatch([
    { sql: `DELETE FROM reader_retries WHERE expires_at <= ${nowMs}` },
    { sql: `DELETE FROM reader_prefix_retries WHERE expires_at <= ${nowMs} AND NOT ${liveSuffix}` },
  ]);
}

export type SentenceKey = ReaderClient & { sessionId: string; index: number; digest: string };

// Offset zero retains the original key, including for pre-prefix deliveries.
export function readerChunkId(index: number, offset: number) {
  return offset === 0 ? String(index) : `${index}:${offset}`;
}

// Only the admitted length needs to travel with the MAC. All other fields
// come from the authenticated seek and its original (unsliced) sentence.
export function signReaderResume(key: SentenceKey, offset: number, admitted: number) {
  const signature = createHmac("sha256", getSessionSecret()).update(JSON.stringify([
    "reader-resume-v1", key.userId, key.familyId, key.sessionId, key.index, key.digest, offset, admitted,
  ])).digest("base64url");
  return `${admitted.toString(36)}~${signature}`;
}

export async function verifyReaderResume(key: SentenceKey, offset: number, token: string, text: string) {
  const admitted = Number.parseInt(token.split("~", 1)[0]!, 36);
  if (!Number.isSafeInteger(admitted) || admitted > text.length || offset <= 0 || offset >= admitted ||
      /[\uD800-\uDBFF]/.test(text[offset - 1]!) && /[\uDC00-\uDFFF]/.test(text[offset]!)) return null;
  const expected = Buffer.from(signReaderResume(key, offset, admitted));
  const supplied = Buffer.from(token);
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return null;

  // Follow indexed ledger keys from zero, not a sum: a gap, a live hold, or
  // a charge ending past the requested boundary cannot authorize a skip.
  const row = await queryOne<{ parts: number }>(`WITH RECURSIVE paid(pos, parts) AS (
      VALUES (0, 0)
      UNION ALL
      SELECT paid.pos + u.chars_processed, paid.parts + 1 FROM paid
      JOIN usage_logs u ON u.user_id = ? AND u.reader_key = json_array(?,
        CASE WHEN paid.pos = 0 THEN ? ELSE ? || ':' || paid.pos END)
      WHERE u.action = 'reader_generated' AND u.chars_processed > 0 AND paid.pos < ?
    ) SELECT parts FROM paid WHERE pos = ? AND EXISTS (SELECT 1 ${liveSession} AND s.stopped = 0)`,
    [key.userId, key.sessionId, String(key.index), String(key.index), offset, offset,
      key.sessionId, key.familyId, key.userId]);
  return row && { admitted, parts: row.parts };
}

export async function retryAudio(key: SentenceKey, offset: number) {
  const row = await queryOne<{ audio: ArrayBuffer; duration_seconds: number; chars: number; admitted: number }>(
    `SELECT audio, duration_seconds, chars, admitted FROM (
       SELECT audio, duration_seconds, chars, admitted FROM reader_prefix_retries
       WHERE session_id = ? AND sentence_index = ? AND source_offset = ? AND fingerprint = ?
         AND (expires_at > ${nowMs} OR ${liveSuffix})
       UNION ALL
       SELECT audio, duration_seconds, chars, chars AS admitted FROM reader_retries
       WHERE session_id = ? AND sentence_index = ? AND ? = 0 AND fingerprint = ? AND expires_at > ${nowMs}
     ) WHERE EXISTS (SELECT 1 ${liveSession} AND s.stopped = 0)`,
    [key.sessionId, key.index, offset, key.digest, key.sessionId, key.index, offset, key.digest,
      key.sessionId, key.familyId, key.userId]);
  return row && { audio: new Uint8Array(row.audio), durationSeconds: row.duration_seconds,
    mimeType: "audio/mpeg", chars: row.chars, admitted: row.admitted };
}

// A receipt outlives the MP3 only while the session is live. Its MAC covers
// the original unsliced fingerprint (including start) and exact paid bounds.
function rangeProof(key: SentenceKey, offset: number, chars: number, admitted: number) {
  return createHmac("sha256", getSessionSecret()).update(JSON.stringify([
    "reader-range-v1", key.userId, key.familyId, key.sessionId, key.index, key.digest, offset, chars, admitted,
  ])).digest("base64url");
}

type Receipt = { chars: number; admitted: number; proof: string };
export type Repair = Receipt & { token: string; key: SentenceKey; offset: number };

function paidRange(key: SentenceKey, offset: number) {
  return {
    sql: `session_id = ? AND sentence_index = ? AND source_offset = ?
      AND EXISTS (SELECT 1 ${liveSession} AND s.stopped = 0)
      AND EXISTS (SELECT 1 FROM usage_logs WHERE user_id = ? AND reader_key = ?
        AND action = 'reader_generated' AND chars_processed = reader_range_receipts.chars)`,
    args: [key.sessionId, key.index, offset, key.sessionId, key.familyId, key.userId,
      key.userId, JSON.stringify([key.sessionId, readerChunkId(key.index, offset)])],
  };
}

export async function claimRepair(key: SentenceKey, offset: number, limit: number, prefix: boolean) {
  const range = paidRange(key, offset);
  const receipt = await queryOne<Receipt>(`SELECT chars, admitted, proof FROM reader_range_receipts
    WHERE ${range.sql}`, range.args);
  if (!receipt) return null;
  const { chars, admitted, proof } = receipt;
  if (chars <= 0 || offset + chars > admitted || admitted > limit || (!prefix && chars !== admitted) ||
      proof !== rangeProof(key, offset, chars, admitted)) return null;
  const token = randomUUID();
  const result = await execute(`UPDATE reader_range_receipts SET repair_token = ?, repair_until = unixepoch() + ?
    WHERE ${range.sql} AND proof = ? AND (repair_until IS NULL OR repair_until <= unixepoch())`,
    [token, LEASE_TTL_SECONDS, ...range.args, proof]);
  return result.rowsAffected ? { ...receipt, token, key, offset } : "pending";
}

// Fence publication against a newer repair, a stopped session or a revoked
// family. Repaired bytes go straight to this response, never back to storage.
export async function checkRepair(repair: Repair, finish: boolean) {
  const range = paidRange(repair.key, repair.offset);
  const update = finish ? "repair_token = NULL, repair_until = NULL" : "repair_until = unixepoch() + ?";
  const result = await execute(`UPDATE reader_range_receipts SET ${update}
    WHERE ${range.sql} AND proof = ? AND repair_token = ? AND repair_until > unixepoch()`,
    [...(finish ? [] : [LEASE_TTL_SECONDS]), ...range.args, repair.proof, repair.token]);
  return result.rowsAffected === 1;
}

// Split the hold in place: move its key to the next offset, then insert the
// charge at the old key. The token, expiry and admission month stay with the
// suffix. The last part converts the hold itself, as for a single response.
export async function commitAudio(key: SentenceKey, reservation: ReaderReservation, take: ReaderAudio,
  offset: number, chars: number, admitted: number) {
  const remaining = admitted - offset;
  if (reservation.userId !== key.userId || !Number.isFinite(take.durationSeconds) || take.durationSeconds <= 0 ||
      !Number.isSafeInteger(chars) || chars <= 0 || chars > remaining) return false;
  const more = chars < remaining;
  const chunkKey = (at: number) => JSON.stringify([key.sessionId, readerChunkId(key.index, at)]);
  const fence = `WHERE user_id = ? AND id = ? AND action = 'reader_reserved' AND expires_at > unixepoch()
    AND reader_key = ? AND chars_processed = ? AND EXISTS (SELECT 1 ${liveSession} AND s.stopped = 0)`;
  const args = [key.userId, reservation.token, chunkKey(offset), remaining, key.sessionId, key.familyId, key.userId];
  const charge = more ? [
    { sql: `UPDATE usage_logs SET reader_key = ?, chars_processed = chars_processed - ? ${fence}`,
      args: [chunkKey(offset + chars), chars, ...args] },
    { sql: `INSERT INTO usage_logs (id, user_id, reader_key, action, chars_processed, duration_seconds, month_key, created_at)
            SELECT ?, user_id, ?, 'reader_generated', ?, ?, month_key, created_at FROM usage_logs
            WHERE id = ? AND changes() = 1`,
      args: [randomUUID(), chunkKey(offset), chars, take.durationSeconds, reservation.token] },
  ] : [
    { sql: `UPDATE usage_logs SET action = 'reader_generated', duration_seconds = ?, expires_at = NULL ${fence}`,
      args: [take.durationSeconds, ...args] },
  ];
  // Keep the single-MP3 table readable by older instances during rollout.
  const copy = [key.sessionId, key.index, key.digest, take.audio, take.durationSeconds, chars, reconnectWindow];
  const [charged] = await getTursoClient().batch([
    ...charge,
    offset === 0 && !more ? {
      sql: `INSERT INTO reader_retries (session_id, sentence_index, fingerprint, audio, duration_seconds, chars, expires_at)
            SELECT ?, ?, ?, ?, ?, ?, ${nowMs} + ? WHERE changes() = 1`, args: copy,
    } : {
      sql: `INSERT INTO reader_prefix_retries (source_offset, admitted, session_id, sentence_index, fingerprint,
              audio, duration_seconds, chars, expires_at)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ${nowMs} + ? WHERE changes() = 1`, args: [offset, admitted, ...copy],
    },
    { sql: `INSERT INTO reader_range_receipts (session_id, sentence_index, source_offset, chars, admitted, proof)
            SELECT ?, ?, ?, ?, ?, ? WHERE changes() = 1`,
      args: [key.sessionId, key.index, offset, chars, admitted, rangeProof(key, offset, chars, admitted)] },
    ...(offset ? [{
      sql: `UPDATE reader_prefix_retries SET expires_at = ${nowMs} + ?
            WHERE session_id = ? AND sentence_index = ? AND fingerprint = ? AND changes() = 1`,
      args: [reconnectWindow, key.sessionId, key.index, key.digest],
    }] : []),
  ], "write");
  return charged?.rowsAffected === 1;
}
