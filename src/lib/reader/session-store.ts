import { createHmac, randomUUID } from "node:crypto";
import { PLAYBACK_GRANT_TTL_MS } from "@/lib/auth/playback-grant";
import { getSessionSecret } from "@/lib/auth/session";
import { executeBatch, getTursoClient, queryOne } from "@/lib/turso";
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
CREATE INDEX IF NOT EXISTS reader_retries_expiry ON reader_retries(expires_at);`;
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
  const [, stopped, , result] = await executeBatch([
    { sql: `INSERT INTO reader_sessions (id, family_id, request_key, voice_id)
            SELECT ?, family_id, ?, ? FROM companion_families WHERE family_id = ? AND user_id = ?
            AND expires_at > ${nowMs} ON CONFLICT(family_id, request_key) DO NOTHING`,
      args: [id, key, voice, client.familyId, client.userId] },
    { sql: `UPDATE reader_sessions SET stopped = 1 WHERE family_id = ? AND stopped = 0
            AND id <> ? AND EXISTS (SELECT 1 FROM reader_sessions WHERE id = ?) RETURNING id`,
      args: [client.familyId, id, id] },
    { sql: `DELETE FROM reader_retries WHERE session_id IN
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
  ]);
  if (!stopped?.rowsAffected) return false;
  cancelLocalSession(id);
  return true;
}

export const reconnectWindow = PLAYBACK_GRANT_TTL_MS;

export async function sweepReaderRetries() {
  await ensureTables();
  await getTursoClient().execute(`DELETE FROM reader_retries WHERE expires_at <= ${nowMs}`);
}

export type SentenceKey = ReaderClient & { sessionId: string; index: number; digest: string };

export async function retryAudio(key: SentenceKey) {
  const row = await queryOne<{ audio: ArrayBuffer; duration_seconds: number; chars: number }>(
    `SELECT audio, duration_seconds, chars FROM reader_retries
     WHERE session_id = ? AND sentence_index = ? AND fingerprint = ? AND expires_at > ${nowMs}
       AND EXISTS (SELECT 1 ${liveSession} AND s.stopped = 0)`,
    [key.sessionId, key.index, key.digest, key.sessionId, key.familyId, key.userId]);
  return row && { audio: new Uint8Array(row.audio), durationSeconds: row.duration_seconds,
    mimeType: "audio/mpeg", chars: row.chars };
}

// One write transaction serializes with stop, replacement and family deletion.
// changes() ties the private copy to this exact successful charge. A failed BLOB
// write rolls back the charge; a lost response leaves both records recoverable.
export async function commitAudio(key: SentenceKey, reservation: ReaderReservation, take: ReaderAudio, chars: number) {
  if (reservation.userId !== key.userId || !Number.isFinite(take.durationSeconds) || take.durationSeconds <= 0) return false;
  const [charged] = await getTursoClient().batch([
    { sql: `UPDATE usage_logs SET action = 'reader_generated', duration_seconds = ?, expires_at = NULL
            WHERE user_id = ? AND id = ? AND action = 'reader_reserved' AND expires_at > unixepoch()
              AND reader_key = ? AND chars_processed = ? AND EXISTS (SELECT 1 ${liveSession} AND s.stopped = 0)`,
      args: [take.durationSeconds, key.userId, reservation.token, JSON.stringify([key.sessionId, String(key.index)]),
        chars, key.sessionId, key.familyId, key.userId] },
    { sql: `INSERT INTO reader_retries (session_id, sentence_index, fingerprint, audio, duration_seconds, chars, expires_at)
            SELECT ?, ?, ?, ?, ?, ?, ${nowMs} + ? WHERE changes() = 1`,
      args: [key.sessionId, key.index, key.digest, take.audio, take.durationSeconds, chars, reconnectWindow] },
  ], "write");
  return charged?.rowsAffected === 1;
}
