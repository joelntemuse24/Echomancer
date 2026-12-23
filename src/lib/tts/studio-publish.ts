/**
 * Apply Studio delay, gain, and (when the engine ignores speed) tempo to a
 * mastered section. The clean master is kept beside the published file so a
 * later remaster does not stack the same filters twice.
 */

import { downloadFile, fileExists, uploadFile } from "@/lib/storage";
import { padSectionIndex } from "@/lib/tts/section-index";
import { applySectionStudioAudio, mixMusicBed } from "@/lib/tts/studio-audio";
import {
  jobSectionMap,
  readStudioState,
  type JobSectionOverride,
} from "@/lib/tts/studio-sections";

export function studioCleanObjectName(index: number): string {
  return `studio-src/${padSectionIndex(index)}.mp3`;
}

export function studioCleanPath(jobId: string, index: number): string {
  return `audiobooks/${jobId}/${studioCleanObjectName(index)}`;
}

/** Stock Kokoro containers ignore request speed and always speak at 1.0. */
export function studioTempoForProvider(
  providerId: string | null | undefined,
  speed: number | null | undefined
): number {
  if (speed == null || !Number.isFinite(speed) || Math.abs(speed - 1) < 0.001) return 1;
  if (providerId === "drew" || providerId === "omnivoice" || providerId === "fish") return 1;
  return speed;
}

export function studioAudioNeeded(override: JobSectionOverride | undefined, tempo: number): boolean {
  if (!override && tempo === 1) return false;
  const delay = override?.preDelayMs ?? 0;
  const volume = override?.volumeDb ?? 0;
  return delay > 0 || volume !== 0 || tempo !== 1;
}

export async function applyStudioToSectionAudio(
  jobId: string,
  index: number,
  audio: Buffer,
  opts?: {
    providerId?: string | null;
    /** Already loaded for this tick. Skips the Turso read when present. */
    overrides?: Map<number, JobSectionOverride>;
  }
): Promise<Buffer> {
  const overrides =
    opts?.overrides ?? (await jobSectionMap(jobId).catch(() => new Map()));
  const override = overrides.get(index);
  const tempo = studioTempoForProvider(opts?.providerId, override?.speed ?? null);
  if (!studioAudioNeeded(override, tempo)) return audio;
  await uploadFile(
    `audiobooks/${jobId}`,
    studioCleanObjectName(index),
    audio,
    "audio/mpeg"
  ).catch(() => undefined);
  return applySectionStudioAudio(audio, {
    preDelayMs: override?.preDelayMs ?? 0,
    volumeDb: override?.volumeDb ?? 0,
    tempo,
  });
}

export async function applyStudioToStoredSection(
  jobId: string,
  index: number,
  path: string,
  opts?: {
    providerId?: string | null;
    overrides?: Map<number, JobSectionOverride>;
  }
): Promise<void> {
  const overrides =
    opts?.overrides ?? (await jobSectionMap(jobId).catch(() => new Map()));
  const override = overrides.get(index);
  const tempo = studioTempoForProvider(opts?.providerId, override?.speed ?? null);
  if (!studioAudioNeeded(override, tempo)) return;
  const cleanKey = studioCleanPath(jobId, index);
  const source =
    (await fileExists(cleanKey).catch(() => false))
      ? await downloadFile(cleanKey).catch(() => null)
      : await downloadFile(path).catch(() => null);
  if (!source) return;
  const next = await applyStudioToSectionAudio(jobId, index, source, opts);
  const slash = path.lastIndexOf("/");
  await uploadFile(
    slash >= 0 ? path.slice(0, slash) : `audiobooks/${jobId}`,
    slash >= 0 ? path.slice(slash + 1) : path,
    next,
    "audio/mpeg"
  );
}

export async function mixStudioMusicBed(jobId: string, narration: Buffer): Promise<Buffer> {
  const state = await readStudioState(jobId).catch(() => null);
  if (!state?.musicEnabled || !state.musicStorageKey) return narration;
  const bed = await downloadFile(state.musicStorageKey).catch(() => null);
  if (!bed) return narration;
  return mixMusicBed({
    narration,
    bed,
    volumeDb: state.musicVolumeDb,
    duckRatio: state.musicDuckRatio,
  }).catch(() => narration);
}
