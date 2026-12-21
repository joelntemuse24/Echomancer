/**
 * Re-apply delay or volume to already spoken sections. No GPU synthesis.
 */

import { downloadFile, fileExists, uploadFile } from "@/lib/storage";
import { execute, queryOne } from "@/lib/turso";
import { parseSegmentMap } from "@/lib/tts/section-index";
import { applySectionStudioAudio } from "@/lib/tts/studio-audio";
import { jobSectionMap } from "@/lib/tts/studio-sections";
import {
  studioCleanPath,
  studioTempoForProvider,
} from "@/lib/tts/studio-publish";

export async function remasterStudioSections(
  jobId: string,
  indexes: readonly number[]
): Promise<number> {
  if (indexes.length === 0) return 0;
  const job = await queryOne<{ segments_json: string | null; tts_provider: string | null }>(
    `SELECT segments_json, tts_provider FROM jobs WHERE id = ? AND deleted_at IS NULL`,
    [jobId]
  );
  if (!job) return 0;
  const overrides = await jobSectionMap(jobId);
  const segments = parseSegmentMap(job.segments_json);
  let wrote = 0;
  for (const index of indexes) {
    const segment = segments.find((row) => row.index === index && row.status === "ready");
    if (!segment?.path) continue;
    const override = overrides.get(index);
    const cleanKey = studioCleanPath(jobId, index);
    const cleanExists = await fileExists(cleanKey).catch(() => false);
    const bytes = cleanExists
      ? await downloadFile(cleanKey).catch(() => null)
      : await downloadFile(segment.path).catch(() => null);
    if (!bytes) continue;
    if (!cleanExists) {
      await uploadFile(
        `audiobooks/${jobId}`,
        `studio-src/${String(index).padStart(4, "0")}.mp3`,
        bytes,
        "audio/mpeg"
      ).catch(() => undefined);
    }
    const next = await applySectionStudioAudio(bytes, {
      preDelayMs: override?.preDelayMs ?? 0,
      volumeDb: override?.volumeDb ?? 0,
      tempo: studioTempoForProvider(job.tts_provider, override?.speed ?? null),
    });
    const slash = segment.path.lastIndexOf("/");
    await uploadFile(
      slash >= 0 ? segment.path.slice(0, slash) : `audiobooks/${jobId}`,
      slash >= 0 ? segment.path.slice(slash + 1) : segment.path,
      next,
      "audio/mpeg"
    );
    wrote += 1;
  }
  if (wrote > 0) {
    await execute(
      `UPDATE jobs SET audio_storage_path = NULL, download_ready_at = NULL, updated_at = unixepoch()
       WHERE id = ? AND deleted_at IS NULL`,
      [jobId]
    );
  }
  return wrote;
}
