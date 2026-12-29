/**
 * Chapters served for a ready whole book.
 *
 * The early `playback-chapters.json` has fractions only. A ready player must
 * not receive that file: the audio element may still be one section long, and
 * a fraction times that length collapses every chapter into the opening.
 * Times come from measured `startSeconds`, else from `section-starts.json`
 * and each chapter's `charStart`, else from the book's own duration.
 */

import { downloadFile } from "@/lib/storage";
import { sanitizePlaybackChapters, type PlayerChapter } from "@/lib/player/chapter-nav";
import { timePlaybackTree, type PlaybackChapter } from "@/lib/player/playback-chapters";
import { overlayPlaybackChapters } from "@/lib/tts/chapter-overlay";
import {
  loadFrozenSectionOutline,
  playbackChaptersPath,
  sectionStartsPath,
} from "@/lib/tts/frozen-script";
import { durationsFromSectionStarts } from "@/lib/tts/section-clock";
import { playbackChaptersFromSections } from "@/lib/player/playback-chapters";
import { parseSegmentMap } from "@/lib/tts/section-index";

function finiteSeconds(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function walkTimed(chapters: readonly PlayerChapter[]): boolean {
  return chapters.every(
    (chapter) =>
      finiteSeconds(chapter.startSeconds) != null &&
      (!chapter.children || walkTimed(chapter.children))
  );
}

function stampFromFraction(chapters: PlayerChapter[], totalSeconds: number): PlayerChapter[] {
  return chapters.map((chapter) => {
    const startSeconds =
      finiteSeconds(chapter.startSeconds) ??
      Math.max(0, Math.min(totalSeconds, chapter.startFraction * totalSeconds));
    return {
      ...chapter,
      startSeconds,
      startFraction: totalSeconds > 0 ? startSeconds / totalSeconds : chapter.startFraction,
      ...(chapter.children ? { children: stampFromFraction(chapter.children, totalSeconds) } : {}),
    };
  });
}

function asPlayback(chapters: unknown): PlaybackChapter[] {
  if (!Array.isArray(chapters)) return [];
  const out: PlaybackChapter[] = [];
  for (const row of chapters) {
    if (!row || typeof row !== "object") continue;
    const chapter = row as Record<string, unknown>;
    const title = typeof chapter.title === "string" ? chapter.title.trim() : "";
    if (!title) continue;
    const children = chapter.children ? asPlayback(chapter.children) : undefined;
    out.push({
      index: typeof chapter.index === "number" ? chapter.index : out.length,
      title,
      startFraction:
        typeof chapter.startFraction === "number" && Number.isFinite(chapter.startFraction)
          ? chapter.startFraction
          : 0,
      ...(typeof chapter.startSeconds === "number" ? { startSeconds: chapter.startSeconds } : {}),
      ...(typeof chapter.endSeconds === "number" ? { endSeconds: chapter.endSeconds } : {}),
      ...(typeof chapter.charStart === "number" ? { charStart: chapter.charStart } : {}),
      ...(typeof chapter.level === "number" ? { level: chapter.level } : {}),
      ...(typeof chapter.subtitle === "string" ? { subtitle: chapter.subtitle } : {}),
      ...(children && children.length > 0 ? { children } : {}),
    });
  }
  return out;
}

async function readRawChapters(path: string): Promise<PlaybackChapter[] | null> {
  try {
    const parsed = JSON.parse((await downloadFile(path)).toString("utf8")) as {
      chapters?: unknown;
    };
    const chapters = asPlayback(parsed.chapters);
    return chapters.length > 0 ? chapters : null;
  } catch {
    return null;
  }
}

async function readSectionClock(
  jobId: string,
  audioPath: unknown
): Promise<{ sectionStarts: number[]; totalSeconds: number } | null> {
  const paths = [sectionStartsPath(jobId, audioPath), sectionStartsPath(jobId)];
  for (const path of paths) {
    try {
      const parsed = JSON.parse((await downloadFile(path)).toString("utf8")) as {
        sectionStarts?: unknown;
        totalSeconds?: unknown;
      };
      if (!Array.isArray(parsed.sectionStarts) || typeof parsed.totalSeconds !== "number") continue;
      if (!(parsed.totalSeconds > 0)) continue;
      const sectionStarts: number[] = [];
      for (let i = 0; i < parsed.sectionStarts.length; i++) {
        const start = parsed.sectionStarts[i];
        if (typeof start === "number" && Number.isFinite(start)) sectionStarts[i] = start;
      }
      if (!sectionStarts.some((start) => Number.isFinite(start))) continue;
      return { sectionStarts, totalSeconds: parsed.totalSeconds };
    } catch {
      /* try the root clock */
    }
  }
  return null;
}

function normalizeTitle(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** A short ordinal must match exactly. A longer title may keep a chapter prefix. */
function overlayKeepsTitle(overlayTitle: string, storedTitle: string): boolean {
  if (overlayTitle === storedTitle) return true;
  if (storedTitle.length < 4) return false;
  return (
    overlayTitle.startsWith(`${storedTitle} `) ||
    overlayTitle.endsWith(` ${storedTitle}`) ||
    overlayTitle.includes(` ${storedTitle} `)
  );
}

/**
 * An overlay may replace the stored list only when it keeps the stored
 * headings. A shorter list, or a title that dropped its chapter prefix,
 * leaves the stored chapters in place.
 */
export function overlayConsistentWithStored(
  overlay: readonly { title: string }[],
  stored: readonly { title: string }[]
): boolean {
  if (overlay.length < 2) return false;
  if (stored.length < 2) return true;
  if (overlay.length < stored.length) return false;
  const overlayTitles = overlay.map((chapter) => normalizeTitle(chapter.title));
  return stored.every((chapter) => {
    const want = normalizeTitle(chapter.title);
    if (!want) return false;
    return overlayTitles.some((got) => overlayKeepsTitle(got, want));
  });
}

async function timeStoredChapters(
  job: Record<string, unknown>,
  stored: PlaybackChapter[]
): Promise<PlayerChapter[]> {
  const sanitized = sanitizePlaybackChapters(stored);
  if (sanitized.length > 0 && walkTimed(sanitized)) return sanitized;
  const id = String(job.id);
  const clock = await readSectionClock(id, job.audio_storage_path);
  const sections = await loadFrozenSectionOutline(id);
  if (clock && sections?.length && stored.some((chapter) => typeof chapter.charStart === "number")) {
    const timed = timePlaybackTree(stored, sections, clock.sectionStarts, clock.totalSeconds);
    const ready = sanitizePlaybackChapters(timed);
    if (ready.length > 0 && walkTimed(ready)) return ready;
  }
  const total =
    clock?.totalSeconds ??
    (typeof job.duration_seconds === "number" && job.duration_seconds > 0
      ? job.duration_seconds
      : 0);
  if (total > 0 && sanitized.length > 0) return stampFromFraction(sanitized, total);
  return [];
}

/** Titled, timed chapters for a finished whole book. Empty while none can be timed. */
export async function chaptersForReadyJob(job: Record<string, unknown>): Promise<PlayerChapter[]> {
  if (job.status !== "ready" || job.job_kind === "stream") return [];
  const id = String(job.id);
  const timingPath = playbackChaptersPath(id, job.audio_storage_path);
  const storedRaw =
    (await readRawChapters(timingPath)) ??
    (timingPath !== playbackChaptersPath(id) ? await readRawChapters(playbackChaptersPath(id)) : null);
  const stored = storedRaw ? await timeStoredChapters(job, storedRaw) : [];

  const overlay = await overlayPlaybackChapters(id, job.audio_storage_path);
  if (overlay && overlayConsistentWithStored(overlay, stored)) {
    return sanitizePlaybackChapters(overlay);
  }

  if (stored.length > 0) return stored;

  const sections = await loadFrozenSectionOutline(id);
  if (!sections?.length) return [];
  const measured = await readSectionClock(id, job.audio_storage_path);
  if (measured) {
    const derived = playbackChaptersFromSections(
      sections,
      durationsFromSectionStarts(measured.sectionStarts, measured.totalSeconds)
    );
    return timeStoredChapters(job, derived);
  }
  const segments = parseSegmentMap(
    typeof job.segments_json === "string" ? job.segments_json : null
  );
  return timeStoredChapters(job, playbackChaptersFromSections(sections, segments));
}
