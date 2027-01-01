import { createHmac, randomUUID } from "node:crypto";
import { PLAYBACK_GRANT_TTL_MS } from "@/lib/auth/playback-grant";
import { getSessionSecret } from "@/lib/auth/session";
import { execute, executeBatch, getTursoClient, queryOne } from "@/lib/turso";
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
)`;
let initialized: ReturnType<typeof getTursoClient> | undefined;

export async function openSession(client: ReaderClient, key: string) {
  const db = getTursoClient();
  if (initialized !== db) {
    await execute(schema);
    initialized = db;
  }
  const voice = (await getReadingVoice(client.userId)) ?? DEFAULT_VOICE_ID;
  // The first insert pins the voice. A replay must not stop a newer read.
  const id = randomUUID();
  const [, , result] = await executeBatch([
    { sql: `INSERT INTO reader_sessions (id, family_id, request_key, voice_id)
            VALUES (?, ?, ?, ?) ON CONFLICT(family_id, request_key) DO NOTHING`,
      args: [id, client.familyId, key, voice] },
    { sql: `UPDATE reader_sessions SET stopped = 1 WHERE family_id = ? AND stopped = 0
            AND id <> ? AND EXISTS (SELECT 1 FROM reader_sessions WHERE id = ?)`,
      args: [client.familyId, id, id] },
    { sql: `SELECT id, voice_id, stopped FROM reader_sessions WHERE family_id = ? AND request_key = ?`,
      args: [client.familyId, key] },
  ]);
  const row = result?.rows[0];
  if (!row) throw new Error("Missing reader session");
  return { id: String(row.id), voice_id: String(row.voice_id), stopped: Number(row.stopped) };
}

export async function findSession(client: ReaderClient, id: string) {
  if (initialized !== getTursoClient()) {
    await execute(schema);
    initialized = getTursoClient();
  }
  return queryOne<ReaderSession>(`SELECT s.id, s.voice_id, s.stopped FROM reader_sessions s
    JOIN companion_families f ON f.family_id = s.family_id
    WHERE s.id = ? AND f.family_id = ? AND f.user_id = ? AND f.expires_at > ?`,
    [id, client.familyId, client.userId, Date.now()]);
}

// A keyed fingerprint prevents a retry with different text from replaying a private take.
export function fingerprint(sessionId: string, index: number, text: string) {
  return createHmac("sha256", getSessionSecret()).update(JSON.stringify(["reader", sessionId, index, text])).digest("hex");
}

export async function markStopped(client: ReaderClient, id: string) {
  if (!(await findSession(client, id))) return false;
  await execute("UPDATE reader_sessions SET stopped = 1 WHERE family_id = ? AND id = ?", [client.familyId, id]);
  return true;
}

export const reconnectWindow = PLAYBACK_GRANT_TTL_MS;
