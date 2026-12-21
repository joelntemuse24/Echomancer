/**
 * Re-queue only the sections a Studio edit actually changed.
 */

import { execute, query, queryOne } from "@/lib/turso";
import { loadFrozenScript } from "@/lib/tts/frozen-script";
import { enqueueTakehomeAdvance } from "@/lib/jobs/takehome-dispatch";
import { parseSegmentMap } from "@/lib/tts/section-index";
import type { JobSegment } from "@/lib/tts/types";
import { downloadFile, uploadFile } from "@/lib/storage";
import {
  insertSectionTake,
  takeStorageKey,
} from "@/lib/tts/studio-sections";
import { createHash } from "crypto";

export function reopenStudioSections(
  segments: JobSegment[],
  indexes: readonly number[]
): JobSegment[] {
  const wanted = new Set(indexes);
  return segments.map((segment) =>
    wanted.has(segment.index)
      ? { ...segment, status: "retry", attempts: 0, error: undefined }
      : segment
  );
}

export async function archiveCurrentTake(input: {
  jobId: string;
  sectionIndex: number;
  path: string | null | undefined;
  voiceId?: string | null;
  text?: string | null;
}): Promise<void> {
  if (!input.path) return;
  const bytes = await downloadFile(input.path).catch(() => null);
  if (!bytes || bytes.length === 0) return;
  const takeId = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  const key = takeStorageKey(input.jobId, input.sectionIndex, takeId);
  const slash = key.lastIndexOf("/");
  await uploadFile(key.slice(0, slash), key.slice(slash + 1), bytes, "audio/mpeg");
  await insertSectionTake({
    jobId: input.jobId,
    sectionIndex: input.sectionIndex,
    storageKey: key,
    voiceId: input.voiceId,
    textHash: input.text
      ? createHash("sha256").update(input.text, "utf8").digest("hex")
      : null,
    textSnapshot: input.text ?? null,
    selected: false,
  }).catch(() => undefined);
}

export async function requeueStudioSections(input: {
  jobId: string;
  indexes: readonly number[];
}): Promise<{ requeued: number }> {
  if (input.indexes.length === 0) return { requeued: 0 };
  const job = await queryOne<{
    status: string;
    segments_json: string | null;
    total_sections: number | null;
    job_kind: string | null;
  }>(
    `SELECT status, segments_json, total_sections, job_kind FROM jobs
     WHERE id = ? AND deleted_at IS NULL`,
    [input.jobId]
  );
  if (!job) return { requeued: 0 };
  const segments = parseSegmentMap(job.segments_json);
  for (const index of input.indexes) {
    const segment = segments.find((row) => row.index === index);
    if (segment?.path) {
      await archiveCurrentTake({
        jobId: input.jobId,
        sectionIndex: index,
        path: segment.path,
      });
    }
  }
  const next = reopenStudioSections(segments, input.indexes);
  const ready = next.filter((segment) => segment.status === "ready").length;
  const total = job.total_sections && job.total_sections > 0 ? job.total_sections : next.length;
  const lowest = input.indexes.reduce((min, index) => Math.min(min, index), input.indexes[0]!);
  await execute(
    `UPDATE jobs SET status = 'queued', segments_json = ?, next_section_index = ?,
       current_section = ?, progress = ?, audio_storage_path = NULL,
       error_message = NULL, processing_lease_token = NULL, lease_expires_at = NULL,
       download_ready_at = NULL, updated_at = unixepoch()
     WHERE id = ? AND deleted_at IS NULL`,
    [
      JSON.stringify(next),
      lowest,
      ready,
      total > 0 ? Math.round((ready / total) * 100) : 0,
      input.jobId,
    ]
  );
  if (job.job_kind === "takehome" || job.job_kind == null) {
    await enqueueTakehomeAdvance(input.jobId, { resume: true });
  }
  return { requeued: input.indexes.length };
}

export const USER_TAKEHOME_JOBS_SQL = `SELECT id FROM jobs
     WHERE user_id = ? AND deleted_at IS NULL AND (job_kind = 'takehome' OR job_kind IS NULL)`;

/** Re-speak sections whose frozen text contains this phrase, across the user's books. */
export async function requeueUserPhrase(userId: string, phrase: string): Promise<number> {
  const needle = phrase.trim().toLowerCase();
  if (!needle) return 0;
  const jobs = await query<{ id: string }>(USER_TAKEHOME_JOBS_SQL, [userId]);
  let requeued = 0;
  for (const job of jobs) {
    const frozen = await loadFrozenScript(job.id).catch(() => null);
    const indexes =
      frozen?.sections
        .filter((section) => section.text.toLowerCase().includes(needle))
        .map((section) => section.index) ?? [];
    if (indexes.length === 0) continue;
    const result = await requeueStudioSections({ jobId: job.id, indexes });
    requeued += result.requeued;
  }
  return requeued;
}
