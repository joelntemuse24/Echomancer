/**
 * Normalized per-section Studio overrides and take history.
 * Reads are keyed by job_id so they use idx_job_sections_job.
 */

import { randomUUID } from "crypto";
import { execute, query, queryOne } from "@/lib/turso";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";

export const PRE_DELAY_MS_MAX = 5_000;
export const STUDIO_SPEED_MIN = 0.75;
export const STUDIO_SPEED_MAX = 1.5;
export const STUDIO_VOLUME_DB_MIN = -12;
export const STUDIO_VOLUME_DB_MAX = 6;

export interface JobSectionOverride {
  jobId: string;
  sectionIndex: number;
  voiceId: string | null;
  speaker: string | null;
  preDelayMs: number;
  speed: number | null;
  volumeDb: number;
  textOverride: string | null;
  selectedTakeId: string | null;
}

export interface JobSectionTake {
  id: string;
  jobId: string;
  sectionIndex: number;
  storageKey: string;
  voiceId: string | null;
  speed: number | null;
  volumeDb: number | null;
  textHash: string | null;
  textSnapshot: string | null;
  createdAt: number;
  selected: boolean;
}

interface SectionRow {
  job_id: string;
  section_index: number;
  voice_id: string | null;
  speaker: string | null;
  pre_delay_ms: number;
  speed: number | null;
  volume_db: number;
  text_override: string | null;
  selected_take_id: string | null;
}

interface TakeRow {
  id: string;
  job_id: string;
  section_index: number;
  storage_key: string;
  voice_id: string | null;
  speed: number | null;
  volume_db: number | null;
  text_hash: string | null;
  text_snapshot: string | null;
  created_at: number;
  selected: number;
}

export const JOB_SECTIONS_BY_JOB_SQL = `SELECT job_id, section_index, voice_id, speaker, pre_delay_ms, speed,
            volume_db, text_override, selected_take_id
     FROM job_sections WHERE job_id = ? ORDER BY section_index ASC`;

export const JOB_TAKES_BY_SECTION_SQL = `SELECT id, job_id, section_index, storage_key, voice_id, speed, volume_db,
            text_hash, text_snapshot, created_at, selected
     FROM job_section_takes
     WHERE job_id = ? AND section_index = ?
     ORDER BY created_at DESC`;

function sectionFromRow(row: SectionRow): JobSectionOverride {
  return {
    jobId: row.job_id,
    sectionIndex: row.section_index,
    voiceId: row.voice_id,
    speaker: row.speaker,
    preDelayMs: Number(row.pre_delay_ms) || 0,
    speed: row.speed == null ? null : Number(row.speed),
    volumeDb: Number(row.volume_db) || 0,
    textOverride: row.text_override,
    selectedTakeId: row.selected_take_id,
  };
}

function takeFromRow(row: TakeRow): JobSectionTake {
  return {
    id: row.id,
    jobId: row.job_id,
    sectionIndex: row.section_index,
    storageKey: row.storage_key,
    voiceId: row.voice_id,
    speed: row.speed == null ? null : Number(row.speed),
    volumeDb: row.volume_db == null ? null : Number(row.volume_db),
    textHash: row.text_hash,
    textSnapshot: row.text_snapshot,
    createdAt: row.created_at,
    selected: Number(row.selected) === 1,
  };
}

export function clampPreDelayMs(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(PRE_DELAY_MS_MAX, Math.round(n)));
}

export function clampStudioSpeed(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(Math.min(STUDIO_SPEED_MAX, Math.max(STUDIO_SPEED_MIN, n)) * 100) / 100;
}

export function clampVolumeDb(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(Math.min(STUDIO_VOLUME_DB_MAX, Math.max(STUDIO_VOLUME_DB_MIN, n)) * 10) / 10;
}

export async function listJobSections(jobId: string): Promise<JobSectionOverride[]> {
  await ensureTtsJobColumns();
  const rows = await query<SectionRow>(JOB_SECTIONS_BY_JOB_SQL, [jobId]);
  return rows.map(sectionFromRow);
}

export async function jobSectionMap(
  jobId: string
): Promise<Map<number, JobSectionOverride>> {
  const rows = await listJobSections(jobId);
  return new Map(rows.map((row) => [row.sectionIndex, row]));
}

export async function upsertJobSection(
  jobId: string,
  sectionIndex: number,
  patch: Partial<{
    voiceId: string | null;
    speaker: string | null;
    preDelayMs: number;
    speed: number | null;
    volumeDb: number;
    textOverride: string | null;
    selectedTakeId: string | null;
  }>
): Promise<JobSectionOverride> {
  await ensureTtsJobColumns();
  const current = await queryOne<SectionRow>(
    `SELECT job_id, section_index, voice_id, speaker, pre_delay_ms, speed,
            volume_db, text_override, selected_take_id
     FROM job_sections WHERE job_id = ? AND section_index = ?`,
    [jobId, sectionIndex]
  );
  const next = {
    voiceId: patch.voiceId !== undefined ? patch.voiceId : current?.voice_id ?? null,
    speaker: patch.speaker !== undefined ? patch.speaker : current?.speaker ?? null,
    preDelayMs:
      patch.preDelayMs !== undefined
        ? clampPreDelayMs(patch.preDelayMs)
        : Number(current?.pre_delay_ms) || 0,
    speed:
      patch.speed !== undefined
        ? clampStudioSpeed(patch.speed)
        : current?.speed == null
          ? null
          : Number(current.speed),
    volumeDb:
      patch.volumeDb !== undefined
        ? clampVolumeDb(patch.volumeDb)
        : Number(current?.volume_db) || 0,
    textOverride:
      patch.textOverride !== undefined ? patch.textOverride : current?.text_override ?? null,
    selectedTakeId:
      patch.selectedTakeId !== undefined
        ? patch.selectedTakeId
        : current?.selected_take_id ?? null,
  };
  await execute(
    `INSERT INTO job_sections (
       job_id, section_index, voice_id, speaker, pre_delay_ms, speed,
       volume_db, text_override, selected_take_id, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch())
     ON CONFLICT(job_id, section_index) DO UPDATE SET
       voice_id = excluded.voice_id,
       speaker = excluded.speaker,
       pre_delay_ms = excluded.pre_delay_ms,
       speed = excluded.speed,
       volume_db = excluded.volume_db,
       text_override = excluded.text_override,
       selected_take_id = excluded.selected_take_id,
       updated_at = unixepoch()`,
    [
      jobId,
      sectionIndex,
      next.voiceId,
      next.speaker,
      next.preDelayMs,
      next.speed,
      next.volumeDb,
      next.textOverride,
      next.selectedTakeId,
    ]
  );
  return {
    jobId,
    sectionIndex,
    ...next,
  };
}

export async function listSectionTakes(
  jobId: string,
  sectionIndex: number
): Promise<JobSectionTake[]> {
  await ensureTtsJobColumns();
  const rows = await query<TakeRow>(JOB_TAKES_BY_SECTION_SQL, [jobId, sectionIndex]);
  return rows.map(takeFromRow);
}

export async function getSectionTake(
  jobId: string,
  takeId: string
): Promise<JobSectionTake | null> {
  await ensureTtsJobColumns();
  const row = await queryOne<TakeRow>(
    `SELECT id, job_id, section_index, storage_key, voice_id, speed, volume_db,
            text_hash, text_snapshot, created_at, selected
     FROM job_section_takes WHERE id = ? AND job_id = ?`,
    [takeId, jobId]
  );
  return row ? takeFromRow(row) : null;
}

export function takeStorageKey(jobId: string, sectionIndex: number, takeId: string): string {
  return `audiobooks/${jobId}/takes/${String(sectionIndex).padStart(4, "0")}/${takeId}.mp3`;
}

export async function insertSectionTake(input: {
  jobId: string;
  sectionIndex: number;
  storageKey: string;
  voiceId?: string | null;
  speed?: number | null;
  volumeDb?: number | null;
  textHash?: string | null;
  textSnapshot?: string | null;
  selected?: boolean;
}): Promise<JobSectionTake> {
  await ensureTtsJobColumns();
  const id = randomUUID();
  if (input.selected) {
    await execute(
      `UPDATE job_section_takes SET selected = 0 WHERE job_id = ? AND section_index = ?`,
      [input.jobId, input.sectionIndex]
    );
  }
  await execute(
    `INSERT INTO job_section_takes (
       id, job_id, section_index, storage_key, voice_id, speed, volume_db,
       text_hash, text_snapshot, selected
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.jobId,
      input.sectionIndex,
      input.storageKey,
      input.voiceId ?? null,
      input.speed ?? null,
      input.volumeDb ?? null,
      input.textHash ?? null,
      input.textSnapshot ?? null,
      input.selected ? 1 : 0,
    ]
  );
  if (input.selected) {
    await upsertJobSection(input.jobId, input.sectionIndex, { selectedTakeId: id });
  }
  const take = await getSectionTake(input.jobId, id);
  if (!take) throw new Error("take insert failed");
  return take;
}

export async function selectSectionTake(
  jobId: string,
  takeId: string
): Promise<JobSectionTake | null> {
  const take = await getSectionTake(jobId, takeId);
  if (!take) return null;
  await execute(
    `UPDATE job_section_takes SET selected = 0 WHERE job_id = ? AND section_index = ?`,
    [jobId, take.sectionIndex]
  );
  await execute(`UPDATE job_section_takes SET selected = 1 WHERE id = ? AND job_id = ?`, [
    takeId,
    jobId,
  ]);
  await upsertJobSection(jobId, take.sectionIndex, { selectedTakeId: takeId });
  return { ...take, selected: true };
}

export interface JobStudioState {
  jobId: string;
  speakers: string[];
  dialogueStatus: string;
  musicStorageKey: string | null;
  musicEnabled: boolean;
  musicVolumeDb: number;
  musicDuckRatio: number;
}

export async function readStudioState(jobId: string): Promise<JobStudioState> {
  await ensureTtsJobColumns();
  const row = await queryOne<{
    job_id: string;
    speakers_json: string | null;
    dialogue_status: string | null;
    music_storage_key: string | null;
    music_enabled: number | null;
    music_volume_db: number | null;
    music_duck_ratio: number | null;
  }>(
    `SELECT job_id, speakers_json, dialogue_status, music_storage_key,
            music_enabled, music_volume_db, music_duck_ratio
     FROM job_studio_state WHERE job_id = ?`,
    [jobId]
  );
  let speakers: string[] = [];
  if (row?.speakers_json) {
    try {
      const parsed = JSON.parse(row.speakers_json) as unknown;
      if (Array.isArray(parsed)) {
        speakers = parsed.filter((item): item is string => typeof item === "string");
      }
    } catch {
      speakers = [];
    }
  }
  return {
    jobId,
    speakers,
    dialogueStatus: row?.dialogue_status ?? "pending",
    musicStorageKey: row?.music_storage_key ?? null,
    musicEnabled: Number(row?.music_enabled) === 1,
    musicVolumeDb: row?.music_volume_db == null ? -18 : Number(row.music_volume_db),
    musicDuckRatio: row?.music_duck_ratio == null ? 8 : Number(row.music_duck_ratio),
  };
}

export async function writeStudioState(
  jobId: string,
  patch: Partial<{
    speakers: string[];
    dialogueStatus: string;
    musicStorageKey: string | null;
    musicEnabled: boolean;
    musicVolumeDb: number;
    musicDuckRatio: number;
  }>
): Promise<JobStudioState> {
  const current = await readStudioState(jobId);
  const next: JobStudioState = {
    jobId,
    speakers: patch.speakers ?? current.speakers,
    dialogueStatus: patch.dialogueStatus ?? current.dialogueStatus,
    musicStorageKey:
      patch.musicStorageKey !== undefined ? patch.musicStorageKey : current.musicStorageKey,
    musicEnabled: patch.musicEnabled ?? current.musicEnabled,
    musicVolumeDb: patch.musicVolumeDb ?? current.musicVolumeDb,
    musicDuckRatio: patch.musicDuckRatio ?? current.musicDuckRatio,
  };
  await execute(
    `INSERT INTO job_studio_state (
       job_id, speakers_json, dialogue_status, music_storage_key,
       music_enabled, music_volume_db, music_duck_ratio, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, unixepoch())
     ON CONFLICT(job_id) DO UPDATE SET
       speakers_json = excluded.speakers_json,
       dialogue_status = excluded.dialogue_status,
       music_storage_key = excluded.music_storage_key,
       music_enabled = excluded.music_enabled,
       music_volume_db = excluded.music_volume_db,
       music_duck_ratio = excluded.music_duck_ratio,
       updated_at = unixepoch()`,
    [
      jobId,
      JSON.stringify(next.speakers),
      next.dialogueStatus,
      next.musicStorageKey,
      next.musicEnabled ? 1 : 0,
      next.musicVolumeDb,
      next.musicDuckRatio,
    ]
  );
  return next;
}
