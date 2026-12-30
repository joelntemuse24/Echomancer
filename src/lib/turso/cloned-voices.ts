import { randomUUID } from "crypto";
import { execute, query, queryOne } from "@/lib/turso";
import { deleteFiles, listFiles } from "@/lib/storage";
import { CLONE_PREVIEW_DIR } from "@/lib/tts/clone-preview-store";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";
import type { ClonedVoiceRow } from "@/lib/tts/fish-clone";
import {
  DEFAULT_CLONE_ACCENT,
  type CloneAccent,
  parseCloneAccent,
} from "@/lib/tts/clone-accent";

const CLONED_VOICE_COLUMNS = `id, user_id, fish_voice_id, title, sample_storage_path, state, model, accent, source_kind, source_url, source_start_sec, source_end_sec, source_consented_at, reference_transcript, preview_storage_path, preview_probed_at, created_at, deleted_at`;

export async function listClonedVoicesForUser(
  userId: string
): Promise<ClonedVoiceRow[]> {
  await ensureTtsJobColumns();
  return query<ClonedVoiceRow>(
    `SELECT ${CLONED_VOICE_COLUMNS}
     FROM cloned_voices
     WHERE user_id = ? AND deleted_at IS NULL
     ORDER BY created_at DESC
     LIMIT 50`,
    [userId]
  );
}

export async function getClonedVoiceForUser(
  userId: string,
  cloneId: string
): Promise<ClonedVoiceRow | null> {
  await ensureTtsJobColumns();
  return queryOne<ClonedVoiceRow>(
    `SELECT ${CLONED_VOICE_COLUMNS}
     FROM cloned_voices
     WHERE id = ? AND user_id = ? AND deleted_at IS NULL
     LIMIT 1`,
    [cloneId, userId]
  );
}

/** Whether this person owns any live clone. Used to gate upload GPU warms. */
export async function userHasClonedVoice(userId: string): Promise<boolean> {
  await ensureTtsJobColumns();
  const row = await queryOne<{ id: string }>(
    `SELECT id FROM cloned_voices
     WHERE user_id = ? AND deleted_at IS NULL
     LIMIT 1`,
    [userId]
  );
  return Boolean(row);
}

export async function insertClonedVoice(opts: {
  id?: string;
  userId: string;
  fishVoiceId: string;
  title: string;
  sampleStoragePath?: string | null;
  state: string;
  model: string;
  accent?: CloneAccent | null;
  sourceKind?: string | null;
  sourceUrl?: string | null;
  sourceStartSec?: number | null;
  sourceEndSec?: number | null;
  sourceConsentedAt?: number | null;
  /** Spoken text of the reference clip. OmniVoice needs it. */
  referenceTranscript?: string | null;
}): Promise<ClonedVoiceRow> {
  await ensureTtsJobColumns();
  const id = opts.id || randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const accent = parseCloneAccent(opts.accent ?? DEFAULT_CLONE_ACCENT);
  await execute(
    `INSERT INTO cloned_voices
      (id, user_id, fish_voice_id, title, sample_storage_path, state, model, accent,
       source_kind, source_url, source_start_sec, source_end_sec, source_consented_at,
       reference_transcript, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      opts.userId,
      opts.fishVoiceId,
      opts.title,
      opts.sampleStoragePath || null,
      opts.state,
      opts.model,
      accent,
      opts.sourceKind || null,
      opts.sourceUrl || null,
      opts.sourceStartSec ?? null,
      opts.sourceEndSec ?? null,
      opts.sourceConsentedAt ?? null,
      opts.referenceTranscript ?? null,
      now,
    ]
  );
  const row = await getClonedVoiceForUser(opts.userId, id);
  if (!row) throw new Error("Failed to read cloned voice after insert");
  return row;
}

/** Rename or relabel a clone. Does not retrain the Fish model. */
export async function updateClonedVoice(
  userId: string,
  cloneId: string,
  patch: { accent?: CloneAccent; title?: string }
): Promise<ClonedVoiceRow | null> {
  await ensureTtsJobColumns();
  const sets: string[] = [];
  const args: (string | number | null)[] = [];
  if (patch.accent) {
    sets.push("accent = ?");
    args.push(patch.accent);
  }
  if (patch.title != null) {
    sets.push("title = ?");
    args.push(patch.title);
  }
  if (sets.length === 0) return getClonedVoiceForUser(userId, cloneId);
  const result = await execute(
    `UPDATE cloned_voices SET ${sets.join(", ")}
     WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
    [...args, cloneId, userId]
  );
  if (result.rowsAffected < 1) return null;
  return getClonedVoiceForUser(userId, cloneId);
}

/** Clone and upload ids are UUID-shaped; the charset also admits older test ids. */
const SAFE_CLONE_ID = /^[A-Za-z0-9_-]{1,80}$/;

type ClonedVoiceStorageRow = Pick<
  ClonedVoiceRow,
  "id" | "user_id" | "sample_storage_path" | "preview_storage_path"
>;

/**
 * Whether a stored sample path belongs to this clone and may be removed
 * with it. A path qualifies when it sits under `clones/<id>/` (or
 * `previews/clones/<id>/`), or when one of its segments — or its file stem,
 * as in `clips/<user>/<id>.wav` — is the clone id or one of its upload ids.
 * Book audio (`audiobooks/…`) and shared book uploads (`pdfs/…`) never
 * qualify, so a poisoned or shared path cannot widen the delete.
 */
function storagePathBelongsToClone(
  storagePath: string | null | undefined,
  cloneIds: readonly string[]
): boolean {
  if (!storagePath || storagePath.includes("\0")) return false;
  if (storagePath.includes("..") || storagePath.startsWith("/")) return false;
  const parts = storagePath.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return false;
  if (parts[0] === "audiobooks" || parts[0] === "pdfs") return false;
  const ids = new Set(cloneIds);
  if (parts[0] === "clones" && parts[1] && ids.has(parts[1])) return true;
  if (
    parts[0] === "previews" &&
    parts[1] === "clones" &&
    parts[2] &&
    ids.has(parts[2])
  ) {
    return true;
  }
  const base = parts[parts.length - 1] ?? "";
  const stem = base.replace(/\.[^.]*$/, "");
  if (ids.has(stem)) return true;
  return parts.some((part) => ids.has(part));
}

/** Keys strictly inside `prefix` (which ends in `/`); neighbors and escapes are dropped. */
function keysStrictlyUnder(keys: readonly string[], prefix: string): string[] {
  if (!prefix.endsWith("/")) return [];
  const kept: string[] = [];
  for (const key of keys) {
    if (!key.startsWith(prefix)) continue;
    const rest = key.slice(prefix.length);
    if (!rest) continue;
    if (rest.split("/").some((part) => !part || part === "." || part === "..")) {
      continue;
    }
    kept.push(key);
  }
  return kept;
}

/**
 * Every object this clone owns in storage: the uploaded sample, the stored
 * OmniVoice references and reference-task scratch under `clones/<id>/`, the
 * baked previews under `previews/clones/<id>/`, the remastered sample and
 * quality log for each of its uploads, and any sample path recorded on the
 * clone or its `clone_uploads` rows that belongs to this clone (a YouTube
 * clip sample lives at `clips/<user>/<cloneId>.wav`). The clone id is the
 * upload id (`complete-clone.ts` inserts with `id = uploadId`), but upload
 * rows are read either way so an older row shape is covered too. Nothing
 * under `audiobooks/` is collected: a finished book keeps playing from its
 * own objects after its voice is deleted.
 */
async function collectClonedVoiceStorageKeys(
  userId: string,
  row: ClonedVoiceStorageRow
): Promise<Set<string>> {
  const keys = new Set<string>();
  let uploadRows: { id: string; sample_storage_path: string | null }[] = [];
  try {
    uploadRows = await query<{ id: string; sample_storage_path: string | null }>(
      `SELECT id, sample_storage_path FROM clone_uploads
       WHERE user_id = ? AND (id = ? OR cloned_voice_id = ?)`,
      [userId, row.id, row.id]
    );
  } catch (err) {
    console.warn(
      `[cloned-voices] clone ${row.id} upload lookup failed:`,
      err instanceof Error ? err.message : err
    );
  }
  const cloneIds = [
    row.id,
    ...uploadRows.map((upload) => upload.id).filter(Boolean),
  ];

  const explicit = [
    row.sample_storage_path,
    row.preview_storage_path,
    ...uploadRows.map((upload) => upload.sample_storage_path),
  ];
  for (const storagePath of explicit) {
    if (storagePathBelongsToClone(storagePath, cloneIds)) {
      keys.add(storagePath as string);
    }
  }

  for (const id of cloneIds) {
    if (!SAFE_CLONE_ID.test(id)) continue;
    const directories = [`clones/${id}`, `${CLONE_PREVIEW_DIR}/${id}`];
    for (const directory of directories) {
      try {
        for (const key of keysStrictlyUnder(
          await listFiles(directory),
          `${directory}/`
        )) {
          keys.add(key);
        }
      } catch (err) {
        console.warn(
          `[cloned-voices] clone ${row.id} list ${directory} failed:`,
          err instanceof Error ? err.message : err
        );
      }
    }
    keys.add(`clone-remastered/${id}.wav`);
    keys.add(`reference-quality/${id}.json`);
  }
  return keys;
}

/**
 * Delete every collected key, best effort. One batched delete first; when
 * that fails each key is retried on its own so one bad object does not
 * strand the rest. Failures are logged, never thrown.
 */
async function deleteCollectedClonedVoiceKeys(
  cloneId: string,
  keys: ReadonlySet<string>
): Promise<void> {
  const list = [...keys];
  if (list.length === 0) return;
  try {
    await deleteFiles(list);
    return;
  } catch (err) {
    console.warn(
      `[cloned-voices] clone ${cloneId} batched storage delete failed, retrying per key:`,
      err instanceof Error ? err.message : err
    );
  }
  for (const key of list) {
    try {
      await deleteFiles([key]);
    } catch (err) {
      console.warn(
        `[cloned-voices] clone ${cloneId} storage delete failed for ${key}:`,
        err instanceof Error ? err.message : err
      );
    }
  }
}

/**
 * Soft-delete a clone and remove its stored objects. The row is marked
 * first (a second call finds nothing and reports false), then the sample,
 * references, previews, remastered sample and quality log are deleted.
 * Storage failures are logged and do not turn the delete into an error:
 * the row stays deleted either way. The row itself is kept so books made
 * with this voice keep their stored audio under `audiobooks/<jobId>/`.
 */
export async function softDeleteClonedVoice(
  userId: string,
  cloneId: string
): Promise<boolean> {
  await ensureTtsJobColumns();
  const existing = await queryOne<ClonedVoiceStorageRow>(
    `SELECT id, user_id, sample_storage_path, preview_storage_path
     FROM cloned_voices
     WHERE id = ? AND user_id = ? AND deleted_at IS NULL
     LIMIT 1`,
    [cloneId, userId]
  );
  if (!existing) return false;
  const now = Math.floor(Date.now() / 1000);
  const result = await execute(
    `UPDATE cloned_voices SET deleted_at = ?
     WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
    [now, cloneId, userId]
  );
  if (result.rowsAffected === 0) return false;
  try {
    const keys = await collectClonedVoiceStorageKeys(userId, existing);
    await deleteCollectedClonedVoiceKeys(cloneId, keys);
  } catch (err) {
    console.warn(
      `[cloned-voices] clone ${cloneId} storage cleanup failed:`,
      err instanceof Error ? err.message : err
    );
  }
  return true;
}
