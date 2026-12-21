/**
 * User-wide and per-book pronunciation. Applied as spoken respelling on the
 * text sent to Kokoro, so a dictionary edit does not need a container
 * redeploy. The cache key carries a hash of the active entries.
 */

import { createHash, randomUUID } from "crypto";
import { execute, query, queryOne } from "@/lib/turso";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";

export interface PronunciationEntry {
  id: string;
  userId: string;
  jobId: string | null;
  phrase: string;
  spoken: string;
  createdAt: number;
  updatedAt: number;
}

interface EntryRow {
  id: string;
  user_id: string;
  job_id: string;
  phrase: string;
  spoken: string;
  created_at: number;
  updated_at: number;
}

export const PRONUNCIATION_PHRASE_MAX = 80;
export const PRONUNCIATION_SPOKEN_MAX = 120;
export const PRONUNCIATION_LIST_SQL = `SELECT id, user_id, job_id, phrase, spoken, created_at, updated_at
     FROM pronunciation_entries
     WHERE user_id = ? AND (job_id = '' OR job_id = ?)
     ORDER BY length(phrase) DESC, phrase ASC`;

function fromRow(row: EntryRow): PronunciationEntry {
  return {
    id: row.id,
    userId: row.user_id,
    jobId: row.job_id ? row.job_id : null,
    phrase: row.phrase,
    spoken: row.spoken,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizePhrase(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function validatePronunciationInput(phrase: unknown, spoken: unknown): {
  phrase: string;
  spoken: string;
} {
  if (typeof phrase !== "string" || typeof spoken !== "string") {
    throw new Error("phrase and spoken are required");
  }
  const cleanPhrase = normalizePhrase(phrase);
  const cleanSpoken = normalizePhrase(spoken);
  if (!cleanPhrase || !cleanSpoken) throw new Error("phrase and spoken are required");
  if (cleanPhrase.length > PRONUNCIATION_PHRASE_MAX) {
    throw new Error("phrase is too long");
  }
  if (cleanSpoken.length > PRONUNCIATION_SPOKEN_MAX) {
    throw new Error("spoken form is too long");
  }
  return { phrase: cleanPhrase, spoken: cleanSpoken };
}

export async function listPronunciationEntries(
  userId: string,
  jobId?: string | null
): Promise<PronunciationEntry[]> {
  await ensureTtsJobColumns();
  const rows = await query<EntryRow>(PRONUNCIATION_LIST_SQL, [userId, jobId ?? ""]);
  return rows.map(fromRow);
}

/** Book entries win over user-wide entries for the same phrase. */
export async function activePronunciationEntries(
  userId: string,
  jobId: string
): Promise<PronunciationEntry[]> {
  const rows = await listPronunciationEntries(userId, jobId);
  const byPhrase = new Map<string, PronunciationEntry>();
  for (const row of rows) {
    const key = row.phrase.toLowerCase();
    const existing = byPhrase.get(key);
    if (!existing || (row.jobId && !existing.jobId)) byPhrase.set(key, row);
  }
  return [...byPhrase.values()].sort((a, b) => b.phrase.length - a.phrase.length);
}

export function pronunciationCacheSuffix(entries: readonly PronunciationEntry[]): string {
  if (entries.length === 0) return "";
  const payload = entries
    .map((entry) => `${entry.phrase.toLowerCase()}=${entry.spoken}`)
    .sort()
    .join("\n");
  const hash = createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 12);
  return `-dict${hash}`;
}

export function applyPronunciationDictionary(
  text: string,
  entries: readonly Pick<PronunciationEntry, "phrase" | "spoken">[]
): string {
  if (!text || entries.length === 0) return text;
  const ordered = [...entries].sort((a, b) => b.phrase.length - a.phrase.length);
  const compiled = ordered.map((entry) => ({
    spoken: entry.spoken,
    pattern: new RegExp(
      `(?<![\\p{L}\\p{N}_])${entry.phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_])`,
      "iyu"
    ),
  }));
  let out = "";
  let index = 0;
  while (index < text.length) {
    let matched = false;
    for (const entry of compiled) {
      entry.pattern.lastIndex = index;
      const hit = entry.pattern.exec(text);
      if (hit && hit.index === index) {
        out += entry.spoken;
        index += hit[0].length;
        matched = true;
        break;
      }
    }
    if (!matched) {
      out += text[index];
      index += 1;
    }
  }
  return out;
}

export async function upsertPronunciationEntry(input: {
  userId: string;
  jobId?: string | null;
  phrase: string;
  spoken: string;
}): Promise<PronunciationEntry> {
  await ensureTtsJobColumns();
  const { phrase, spoken } = validatePronunciationInput(input.phrase, input.spoken);
  const jobId = input.jobId?.trim() || "";
  const existing = await queryOne<EntryRow>(
    `SELECT id, user_id, job_id, phrase, spoken, created_at, updated_at
     FROM pronunciation_entries
     WHERE user_id = ? AND job_id = ? AND phrase = ?`,
    [input.userId, jobId, phrase]
  );
  if (existing) {
    await execute(
      `UPDATE pronunciation_entries SET spoken = ?, updated_at = unixepoch() WHERE id = ?`,
      [spoken, existing.id]
    );
    return fromRow({ ...existing, spoken, updated_at: Math.floor(Date.now() / 1000) });
  }
  const id = randomUUID();
  await execute(
    `INSERT INTO pronunciation_entries (id, user_id, job_id, phrase, spoken)
     VALUES (?, ?, ?, ?, ?)`,
    [id, input.userId, jobId, phrase, spoken]
  );
  const row = await queryOne<EntryRow>(
    `SELECT id, user_id, job_id, phrase, spoken, created_at, updated_at
     FROM pronunciation_entries WHERE id = ?`,
    [id]
  );
  if (!row) throw new Error("pronunciation insert failed");
  return fromRow(row);
}

export async function deletePronunciationEntry(
  userId: string,
  id: string
): Promise<boolean> {
  await ensureTtsJobColumns();
  const result = await execute(
    `DELETE FROM pronunciation_entries WHERE id = ? AND user_id = ?`,
    [id, userId]
  );
  return result.rowsAffected > 0;
}
