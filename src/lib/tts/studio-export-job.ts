/**
 * Build a Studio export from stored sections. ffmpeg work stays on this
 * host: the Contabo worker, or a local/test process that has the binary.
 */

import { queryOne } from "@/lib/turso";
import { downloadFile, uploadFile } from "@/lib/storage";
import { loadFrozenScript, sectionStartsPath } from "@/lib/tts/frozen-script";
import { parseSegmentMap } from "@/lib/tts/section-index";
import { concatReadySegments } from "@/lib/tts/concat-audio";
import { masterChainForCatalogVoice } from "@/lib/tts/mastering";
import {
  buildSrt,
  maybeWav,
  safeExportStem,
  srtCuesFromSections,
  zipNamedFiles,
} from "@/lib/tts/studio-export";
import { mixMusicBed } from "@/lib/tts/studio-audio";
import { readStudioState } from "@/lib/tts/studio-sections";
import { titleForDownload } from "@/lib/book-title";

export interface StudioExportRequest {
  jobId: string;
  format: "mp3" | "wav" | "srt";
  pack: "file" | "zip";
  srt: boolean;
  chapters: number[] | null;
}

export interface StudioExportFile {
  bytes: Buffer;
  filename: string;
  contentType: string;
}

export async function buildStudioExport(
  input: StudioExportRequest
): Promise<StudioExportFile> {
  const job = await queryOne<{
    book_title: string | null;
    segments_json: string | null;
    audio_storage_path: string | null;
    duration_seconds: number | null;
    status: string;
    total_sections: number | null;
    catalog_voice_id: string | null;
  }>(
    `SELECT book_title, segments_json, audio_storage_path, duration_seconds, status, total_sections, catalog_voice_id
     FROM jobs WHERE id = ? AND deleted_at IS NULL`,
    [input.jobId]
  );
  if (!job) {
    throw Object.assign(new Error("No audio available"), { statusCode: 404 });
  }
  const title = safeExportStem(titleForDownload(String(job.book_title || "")));
  const frozen = await loadFrozenScript(input.jobId);
  const segments = parseSegmentMap(job.segments_json);
  const chain = masterChainForCatalogVoice(job.catalog_voice_id);
  const wantSrt = input.format === "srt" || input.srt;

  if (input.format === "srt") {
    const srt = await renderSrt({
      jobId: input.jobId,
      frozenSections: frozen?.sections ?? [],
      segments,
      durationSeconds: job.duration_seconds,
      chapterFilter: input.chapters,
    });
    return {
      bytes: Buffer.from(srt, "utf8"),
      filename: `${title}.srt`,
      contentType: "application/x-subrip",
    };
  }

  const files: Array<{ name: string; bytes: Buffer }> = [];
  if (input.pack === "zip") {
    const chapters = new Map<number, typeof segments>();
    for (const section of frozen?.sections ?? []) {
      if (input.chapters && !input.chapters.includes(section.chapterIndex)) continue;
      const segment = segments.find((row) => row.index === section.index && row.status === "ready");
      if (!segment) continue;
      const list = chapters.get(section.chapterIndex) ?? [];
      list.push(segment);
      chapters.set(section.chapterIndex, list);
    }
    for (const [chapterIndex, chapterSegments] of [...chapters.entries()].sort((a, b) => a[0] - b[0])) {
      const built = await concatReadySegments(chapterSegments, `[Export ${input.jobId}]`, {
        allowHoles: true,
        chain,
      });
      if (!built) continue;
      const mixed = await mixBedIfNeeded(input.jobId, built.buffer);
      const encoded = await maybeWav(mixed, input.format);
      const chapterTitle =
        frozen?.sections.find((section) => section.chapterIndex === chapterIndex)?.chapterTitle ||
        `Chapter ${chapterIndex + 1}`;
      files.push({
        name: `${String(chapterIndex + 1).padStart(2, "0")}_${safeExportStem(chapterTitle)}.${encoded.extension}`,
        bytes: encoded.bytes,
      });
    }
  } else {
    let bytes: Buffer | null = null;
    let fromStoredMix = false;
    if (typeof job.audio_storage_path === "string" && job.audio_storage_path) {
      bytes = await downloadFile(job.audio_storage_path).catch(() => null);
      fromStoredMix = Boolean(bytes);
    }
    if (!bytes) {
      const built = await concatReadySegments(segments, `[Export ${input.jobId}]`, {
        total: typeof job.total_sections === "number" ? job.total_sections : segments.length,
        requireAllIndexes: job.status === "ready",
        chain,
      });
      bytes = built?.buffer ?? null;
    }
    if (!bytes) {
      throw Object.assign(new Error("No audio available"), { statusCode: 404 });
    }
    if (!fromStoredMix) bytes = await mixBedIfNeeded(input.jobId, bytes);
    const encoded = await maybeWav(bytes, input.format);
    if (!wantSrt) {
      return {
        bytes: encoded.bytes,
        filename: `${title}.${encoded.extension}`,
        contentType: encoded.contentType,
      };
    }
    files.push({ name: `${title}.${encoded.extension}`, bytes: encoded.bytes });
  }

  if (wantSrt) {
    const srt = await renderSrt({
      jobId: input.jobId,
      frozenSections: frozen?.sections ?? [],
      segments,
      durationSeconds: job.duration_seconds,
      chapterFilter: input.chapters,
    });
    files.push({ name: `${title}.srt`, bytes: Buffer.from(srt, "utf8") });
  }

  if (files.length === 0) {
    throw Object.assign(new Error("No audio available"), { statusCode: 404 });
  }
  if (files.length === 1 && input.pack !== "zip") {
    const file = files[0]!;
    return { bytes: file.bytes, filename: file.name, contentType: "application/octet-stream" };
  }
  const zip = await zipNamedFiles(files);
  return { bytes: zip, filename: `${title}.zip`, contentType: "application/zip" };
}

export async function storeStudioExport(
  jobId: string,
  file: StudioExportFile
): Promise<string> {
  const uploaded = await uploadFile(
    `audiobooks/${jobId}/studio-export`,
    file.filename,
    file.bytes,
    file.contentType
  );
  return uploaded.path;
}

async function renderSrt(input: {
  jobId: string;
  frozenSections: Array<{ index: number; text: string; chapterIndex: number }>;
  segments: ReturnType<typeof parseSegmentMap>;
  durationSeconds: number | null;
  chapterFilter: number[] | null;
}): Promise<string> {
  const starts = await readStarts(input.jobId);
  const durations = new Map<number, number>();
  for (const segment of input.segments) {
    if (segment.durationSeconds) durations.set(segment.index, segment.durationSeconds);
  }
  const sections = input.frozenSections.filter(
    (section) => !input.chapterFilter || input.chapterFilter.includes(section.chapterIndex)
  );
  return buildSrt(
    srtCuesFromSections({
      sections,
      starts,
      durations,
      totalSeconds: input.durationSeconds,
    })
  );
}

async function readStarts(jobId: string): Promise<number[]> {
  try {
    const raw = await downloadFile(sectionStartsPath(jobId));
    const parsed = JSON.parse(raw.toString("utf8")) as { sectionStarts?: unknown };
    return Array.isArray(parsed.sectionStarts)
      ? parsed.sectionStarts.filter((n): n is number => typeof n === "number")
      : [];
  } catch {
    return [];
  }
}

async function mixBedIfNeeded(jobId: string, narration: Buffer): Promise<Buffer> {
  const state = await readStudioState(jobId);
  if (!state.musicEnabled || !state.musicStorageKey) return narration;
  const bed = await downloadFile(state.musicStorageKey).catch(() => null);
  if (!bed) return narration;
  return mixMusicBed({
    narration,
    bed,
    volumeDb: state.musicVolumeDb,
    duckRatio: state.musicDuckRatio,
  });
}
