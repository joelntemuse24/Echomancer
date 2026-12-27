/**
 * The single JSON shape the browser sees for a job.
 *
 * Kept in one place because list and detail responses feed the same client
 * types — and because it is the boundary that decides what stays private:
 * internal storage keys are converted to `/api/storage/…` proxy URLs, and
 * columns like `pdf_storage_path`, `tts_options` or lease bookkeeping are never
 * serialized at all.
 */

import { parseStreamTimeline, type StreamTimeline } from "@/lib/player/stream-clock";
import { normalizeStoredBookTitle } from "@/lib/book-title";
import {
  computeJobEta,
  estimateElapsedSeconds,
  formatElapsedSeconds,
} from "@/lib/tts/eta";

export interface SerializedJob {
  id: string;
  book_title: unknown;
  voice_name: unknown;
  status: unknown;
  progress: unknown;
  current_section: unknown;
  total_sections: unknown;
  duration_seconds: unknown;
  error_message: unknown;
  warning: unknown;
  generation_mode: unknown;
  job_kind: unknown;
  tts_provider: unknown;
  provider_voice_id: unknown;
  catalog_voice_id: unknown;
  char_count: unknown;
  stream_cursor: unknown;
  stream_chars_used: unknown;
  stream_max_chars: unknown;
  /** Measured per-window audio time for the live read-along, streams only. */
  stream_timeline: StreamTimeline | null;
  segments: unknown;
  price_estimate_eur: unknown;
  parent_job_id: unknown;
  audio_url?: string;
  /** Audio is playable while a worker is still preparing the complete file. */
  download_preparing: boolean;
  /** Added by `withDirectDownloadUrl`, not by `serializeJob`. */
  download_url?: string;
  stream_url?: string;
  eta_seconds: number | null;
  eta_label: string | null;
  /** Whether a measured estimate is available, or narration has finished. */
  eta_state: string | null;
  elapsed_seconds: number | null;
  elapsed_label: string | null;
  /** Unix seconds. Present so a browser check can time first audio. */
  generation_started_at: number | null;
  first_section_at: number | null;
  last_section_at: number | null;
  /** TTFA stage markers (unix seconds), null on older rows. */
  upload_ready_at: number | null;
  first_claim_at: number | null;
  first_synth_done_at: number | null;
  first_section_published_at: number | null;
  created_at: string;
  updated_at: string;
}

function num(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

/**
 * Columns the library list needs. `segments_json` and `stream_timeline_json`
 * stay on the detail route: a finished book can store hundreds of kilobytes
 * of per-section rows that the list never renders.
 */
export const JOB_LIST_COLUMNS = [
  "id",
  "book_title",
  "voice_name",
  "status",
  "progress",
  "current_section",
  "total_sections",
  "duration_seconds",
  "error_message",
  "warning",
  "generation_mode",
  "job_kind",
  "tts_provider",
  "provider_voice_id",
  "catalog_voice_id",
  "char_count",
  "stream_cursor",
  "stream_chars_used",
  "stream_max_chars",
  "price_estimate_eur",
  "parent_job_id",
  "audio_storage_path",
  "processing_lease_token",
  "lease_expires_at",
  "generation_started_at",
  "generation_baseline_sections",
  "first_section_at",
  "last_section_at",
  "upload_ready_at",
  "first_claim_at",
  "first_synth_done_at",
  "first_section_published_at",
  "created_at",
  "updated_at",
] as const;

/** Sentinel `folderId` for the Library root: titles that are not in a folder. */
export const JOB_LIST_UNFILED = "unfiled";

export type JobListScope =
  | { kind: "all" }
  | { kind: "unfiled" }
  | { kind: "folder"; folderId: string };

export function jobListWhere(scope: JobListScope): { sql: string; extraArgs: string[] } {
  switch (scope.kind) {
    case "all":
      return { sql: "user_id = ? AND deleted_at IS NULL", extraArgs: [] };
    case "unfiled":
      return {
        sql: "user_id = ? AND deleted_at IS NULL AND library_folder_id IS NULL",
        extraArgs: [],
      };
    case "folder":
      return {
        sql: "user_id = ? AND deleted_at IS NULL AND library_folder_id = ?",
        extraArgs: [scope.folderId],
      };
  }
}

export function jobListCountSql(scope: JobListScope): string {
  return `SELECT COUNT(*) as count FROM jobs WHERE ${jobListWhere(scope).sql}`;
}

export function jobListSelectSql(scope: JobListScope): string {
  return `SELECT ${JOB_LIST_COLUMNS.join(", ")} FROM jobs
 WHERE ${jobListWhere(scope).sql}
 ORDER BY created_at DESC LIMIT ? OFFSET ?`;
}

export const JOB_LIST_SELECT_SQL = jobListSelectSql({ kind: "all" });

export function serializeJob(job: Record<string, unknown>): SerializedJob {
  let segments: unknown = null;
  if (typeof job.segments_json === "string" && job.segments_json) {
    try {
      const parsed = JSON.parse(job.segments_json);
      segments = Array.isArray(parsed)
        ? [...parsed].sort(
            (a: { index?: number }, b: { index?: number }) =>
              (Number(a?.index) || 0) - (Number(b?.index) || 0)
          )
        : parsed;
    } catch {
      segments = null;
    }
  }

  const createdAt = num(job.created_at) ?? 0;
  const updatedAt = num(job.updated_at) ?? 0;
  const generationStartedAt = num(job.generation_started_at);
  const currentSection = num(job.current_section);
  const now = Date.now() / 1000;

  // A live listen has no finite section queue: the char budget is the progress
  // signal, so a section ETA would be fiction.
  const eta: { seconds: number | null; label: string | null; state: string | null } =
    job.job_kind === "stream"
      ? { seconds: null, label: null, state: null }
      : computeJobEta({
          status: String(job.status),
          current_section: currentSection,
          generation_baseline_sections: num(job.generation_baseline_sections),
          total_sections: num(job.total_sections),
          first_section_at: num(job.first_section_at),
          last_section_at: num(job.last_section_at),
          now,
        });
  const etaSeconds = eta.state === "done" ? null : eta.seconds;
  const etaLabel = eta.state === "done" ? null : eta.label;
  const elapsedSeconds = estimateElapsedSeconds({
    status: String(job.status),
    generation_started_at: generationStartedAt,
    created_at: createdAt,
  });

  return {
    id: String(job.id),
    book_title:
      typeof job.book_title === "string"
        ? normalizeStoredBookTitle(job.book_title)
        : job.book_title,
    voice_name: job.voice_name,
    status: job.status,
    progress: job.progress,
    current_section: job.current_section,
    total_sections: job.total_sections,
    duration_seconds: job.duration_seconds,
    error_message: job.error_message,
    warning: job.warning ?? null,
    generation_mode: job.generation_mode ?? "stock",
    job_kind: job.job_kind ?? "takehome",
    tts_provider: job.tts_provider ?? null,
    provider_voice_id: job.provider_voice_id ?? null,
    catalog_voice_id: job.catalog_voice_id ?? null,
    char_count: job.char_count ?? 0,
    stream_cursor: job.stream_cursor ?? 0,
    stream_chars_used: job.stream_chars_used ?? 0,
    stream_max_chars: job.stream_max_chars ?? null,
    stream_timeline:
      job.job_kind === "stream" ? parseStreamTimeline(job.stream_timeline_json) : null,
    segments,
    price_estimate_eur: job.price_estimate_eur ?? null,
    parent_job_id: job.parent_job_id ?? null,
    audio_url: job.audio_storage_path
      ? `/api/storage/${job.audio_storage_path}`
      : undefined,
    download_preparing:
      job.job_kind !== "stream" && job.status === "ready" && !job.audio_storage_path &&
      Boolean(job.processing_lease_token) && (num(job.lease_expires_at) ?? 0) > now,
    stream_url:
      job.job_kind === "stream" ? `/api/jobs/${job.id}/stream` : undefined,
    eta_seconds: etaSeconds,
    eta_label: etaLabel,
    eta_state: eta.state,
    elapsed_seconds: elapsedSeconds,
    elapsed_label: formatElapsedSeconds(elapsedSeconds),
    generation_started_at: generationStartedAt,
    first_section_at: num(job.first_section_at),
    last_section_at: num(job.last_section_at),
    upload_ready_at: num(job.upload_ready_at),
    first_claim_at: num(job.first_claim_at),
    first_synth_done_at: num(job.first_synth_done_at),
    first_section_published_at: num(job.first_section_published_at),
    created_at: new Date(createdAt * 1000).toISOString(),
    updated_at: new Date(updatedAt * 1000).toISOString(),
  };
}
