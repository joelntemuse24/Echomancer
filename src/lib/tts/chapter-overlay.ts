/**
 * Non-destructive OpenRouter chapter overlay.
 *
 * `audiobooks/<jobId>/chapter-overlay.json` is a derived artifact. It never
 * overwrites `chapters.json`, `playback-chapters.json`, `section-starts.json`,
 * or the ID3 tag. The player's chapter list prefers the overlay when it is
 * present and usable; otherwise it falls back to the existing stored chapters.
 * When `OPENROUTER_API_KEY` is unset or the request fails, nothing is written
 * and the existing outline stays the only source.
 */

import { deleteFile, downloadFile, uploadFile } from "@/lib/storage";
import {
  anchorsToPlaybackChapters,
  detectChapterAnchors,
  resolveAnchorTimes,
  sectionStartsFromDurations,
  type AnchorAlignmentPoint,
  type AnchorClock,
  type AnchorClockSection,
  type AnchorSection,
  type DetectedChapterAnchors,
  type TimedChapter,
  type TimedChapterAnchor,
} from "@/lib/tts/chapter-anchors";
import type { FrozenSection, JobSegment, SectionJoinKind } from "@/lib/tts/types";

export const CHAPTER_OVERLAY_NAME = "chapter-overlay.json";
export const CHAPTER_OVERLAY_VERSION = 1;
export const CHAPTER_OVERLAY_SOURCE = "openrouter" as const;

export interface ChapterOverlay {
  version: typeof CHAPTER_OVERLAY_VERSION;
  /** Only this source is a derived overlay; existing chapters stay untouched. */
  source: typeof CHAPTER_OVERLAY_SOURCE;
  model: string;
  generatedAt: string;
  chapters: TimedChapter[];
  anchors?: TimedChapterAnchor[];
  totalSeconds: number;
}

export function chapterOverlayPath(jobId: string, audioPath?: unknown): string {
  const root = `audiobooks/${jobId}`;
  const prefix = typeof audioPath === "string" && audioPath.startsWith(`${root}/final/`)
    ? audioPath.slice(0, audioPath.lastIndexOf("/"))
    : root;
  return `${prefix}/${CHAPTER_OVERLAY_NAME}`;
}

function finitePositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** Narrow untrusted JSON into a usable overlay. Returns null on anything unexpected. */
export function parseChapterOverlay(raw: string): ChapterOverlay | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const record = parsed as Record<string, unknown>;
  if (record.version !== CHAPTER_OVERLAY_VERSION) return null;
  if (record.source !== CHAPTER_OVERLAY_SOURCE) return null;
  if (!Array.isArray(record.chapters)) return null;
  if (!finitePositive(record.totalSeconds)) return null;
  const chapters: TimedChapter[] = [];
  for (const row of record.chapters) {
    if (!row || typeof row !== "object") continue;
    const chapter = row as Record<string, unknown>;
    const title = typeof chapter.title === "string" ? chapter.title.trim() : "";
    if (!title) continue;
    const startSeconds = Number(chapter.startSeconds);
    const endSeconds = Number(chapter.endSeconds);
    const startFraction = Number(chapter.startFraction);
    if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds)) continue;
    chapters.push({
      index: chapters.length,
      title,
      startFraction: Number.isFinite(startFraction)
        ? Math.min(1, Math.max(0, startFraction))
        : Math.min(1, Math.max(0, startSeconds / (record.totalSeconds as number))),
      startSeconds: Math.max(0, startSeconds),
      endSeconds: Math.max(startSeconds, endSeconds),
      ...(typeof chapter.level === "number" ? { level: chapter.level } : {}),
    });
  }
  if (chapters.length === 0) return null;
  return {
    version: CHAPTER_OVERLAY_VERSION,
    source: CHAPTER_OVERLAY_SOURCE,
    model: typeof record.model === "string" ? record.model : "",
    generatedAt:
      typeof record.generatedAt === "string" ? record.generatedAt : new Date(0).toISOString(),
    chapters,
    ...(Array.isArray(record.anchors) ? { anchors: record.anchors as TimedChapterAnchor[] } : {}),
    totalSeconds: record.totalSeconds as number,
  };
}

/**
 * Short-lived read cache. Ready books are polled often; a book without an
 * overlay must not pay a storage GET per poll, and a written overlay is
 * visible to the same process immediately.
 */
const OVERLAY_CACHE_MAX_JOBS = 64;
const OVERLAY_MISS_TTL_MS = 30_000;
const OVERLAY_HIT_TTL_MS = 5 * 60_000;

const overlayCache = new Map<string, { overlay: ChapterOverlay | null; at: number }>();

function rememberOverlay(jobId: string, overlay: ChapterOverlay | null): void {
  overlayCache.delete(jobId);
  overlayCache.set(jobId, { overlay, at: Date.now() });
  while (overlayCache.size > OVERLAY_CACHE_MAX_JOBS) {
    const oldest = overlayCache.keys().next();
    if (oldest.done) break;
    overlayCache.delete(oldest.value);
  }
}

/** Drop in-process overlay memory. Tests wipe storage between cases. */
export function resetChapterOverlayCacheForTests(): void {
  overlayCache.clear();
}

export async function readChapterOverlay(jobId: string, audioPath?: unknown): Promise<ChapterOverlay | null> {
  const key = chapterOverlayPath(jobId, audioPath);
  const cached = overlayCache.get(key);
  if (cached) {
    const ttl = cached.overlay ? OVERLAY_HIT_TTL_MS : OVERLAY_MISS_TTL_MS;
    if (Date.now() - cached.at < ttl) return cached.overlay;
  }
  try {
    const buf = await downloadFile(key);
    const overlay = parseChapterOverlay(buf.toString("utf-8"));
    rememberOverlay(key, overlay);
    return overlay;
  } catch {
    // A missing object throws the same way a corrupt one does; both mean
    // "no usable overlay". The negative cache keeps the next poll free.
    rememberOverlay(key, null);
    return null;
  }
}

export interface StoredSectionClock {
  sectionStarts: number[];
  totalSeconds: number;
}

export interface BuildOverlayClockInput {
  sections: readonly Pick<FrozenSection, "index" | "text" | "charStart" | "charEnd">[];
  segments?: readonly Pick<JobSegment, "index" | "durationSeconds">[] | null;
  /** Measured finalize clock. Preferred over durations when present. */
  sectionStarts?: readonly number[] | null;
  totalSeconds?: number | null;
  joinKinds?: Array<SectionJoinKind | undefined>;
  crossfadeMs?: number;
}

/**
 * Deterministic clock for overlay timestamps.
 *
 * The measured finalize clock (`sectionStarts` + `totalSeconds`) wins when
 * present. Otherwise per-section measured durations are composed with the
 * same crossfade/join overlap math the concat uses.
 */
export function buildOverlayClock(input: BuildOverlayClockInput): AnchorClock | null {
  const ordered = [...input.sections].sort((a, b) => a.index - b.index);
  if (ordered.length === 0) return null;
  const clockSections: AnchorClockSection[] = ordered.map((section) => ({
    index: section.index,
    charStart: section.charStart,
    charEnd: section.charEnd,
    text: section.text,
  }));
  const total = finitePositive(input.totalSeconds) ? input.totalSeconds : 0;

  if (Array.isArray(input.sectionStarts) && input.sectionStarts.some((n) => Number.isFinite(n))) {
    const starts: number[] = [];
    for (let i = 0; i < input.sectionStarts.length; i++) {
      const value = input.sectionStarts[i];
      if (typeof value === "number" && Number.isFinite(value)) starts[i] = Math.max(0, value);
    }
    const filesTotal =
      total > 0
        ? total
        : starts.reduce((max, start) => (Number.isFinite(start) ? Math.max(max, start) : max), -Infinity);
    if (!(filesTotal > 0)) return null;
    return { sectionStarts: starts, totalSeconds: filesTotal, sections: clockSections };
  }

  const durationByIndex = new Map<number, number>();
  for (const segment of input.segments ?? []) {
    if (typeof segment.index !== "number") continue;
    if (finitePositive(segment.durationSeconds)) {
      durationByIndex.set(segment.index, segment.durationSeconds);
    }
  }
  if (durationByIndex.size === 0) return null;
  const maxIndex = ordered.reduce((max, section) => Math.max(max, section.index), -1);
  const dense = Array.from({ length: maxIndex + 1 }, (_, index) => durationByIndex.get(index) ?? 0);
  if (!dense.some((duration) => duration > 0)) return null;
  const computed = sectionStartsFromDurations(dense, {
    joinKinds: input.joinKinds,
    crossfadeMs: input.crossfadeMs,
    totalSeconds: total > 0 ? total : undefined,
  });
  return {
    sectionStarts: computed.sectionStarts,
    totalSeconds: computed.totalSeconds,
    sections: clockSections,
  };
}

export interface BuildChapterOverlayInput extends BuildOverlayClockInput {
  sections: readonly Pick<FrozenSection, "index" | "text" | "charStart" | "charEnd">[];
  /** Optional measured spoken-heading timestamps from QA / ASR alignment. */
  alignment?: readonly AnchorAlignmentPoint[];
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  allowInVitest?: boolean;
  model?: string;
  timeoutMs?: number;
  retryDelayMs?: number;
  maxPacketChars?: number;
  now?: () => Date;
}

/**
 * Build the overlay from the frozen sections and the measured audio clock.
 * Returns null on any missing clock, missing key, failed request, or empty
 * result so the caller keeps the existing chapters.
 */
export async function buildChapterOverlay(
  input: BuildChapterOverlayInput
): Promise<ChapterOverlay | null> {
  const clock = buildOverlayClock(input);
  if (!clock) return null;
  const ordered = [...input.sections].sort((a, b) => a.index - b.index);
  const anchorSections: AnchorSection[] = [];
  for (const section of ordered) {
    if (!section.text || !section.text.trim()) continue;
    anchorSections.push({
      index: section.index,
      charStart: section.charStart,
      charEnd: section.charEnd,
      text: section.text,
    });
  }
  if (anchorSections.length === 0) return null;

  let detected: DetectedChapterAnchors | null = null;
  try {
    detected = await detectChapterAnchors(anchorSections, {
      env: input.env,
      fetch: input.fetch,
      model: input.model,
      timeoutMs: input.timeoutMs,
      retryDelayMs: input.retryDelayMs,
      maxPacketChars: input.maxPacketChars,
      allowInVitest: input.allowInVitest,
    });
  } catch {
    return null;
  }
  if (!detected) return null;

  const timed = resolveAnchorTimes(detected.resolved, clock, {
    alignment: input.alignment,
  });
  if (timed.length === 0) return null;
  const chapters = anchorsToPlaybackChapters(timed);
  return {
    version: CHAPTER_OVERLAY_VERSION,
    source: CHAPTER_OVERLAY_SOURCE,
    model: detected.model,
    generatedAt: (input.now?.() ?? new Date()).toISOString(),
    chapters,
    anchors: timed,
    totalSeconds: clock.totalSeconds,
  };
}

export async function writeChapterOverlay(
  jobId: string,
  overlay: ChapterOverlay,
  audioPath?: unknown
): Promise<void> {
  const key = chapterOverlayPath(jobId, audioPath);
  await uploadFile(
    key.slice(0, key.lastIndexOf("/")),
    CHAPTER_OVERLAY_NAME,
    Buffer.from(JSON.stringify(overlay), "utf8"),
    "application/json"
  );
  rememberOverlay(key, overlay);
}

/**
 * Drop a stale derived overlay. A retry or re-finalize can rebuild chapters
 * and timings; an overlay from the previous attempt would otherwise shadow
 * them until the next refresh writes a new one.
 */
export async function clearChapterOverlay(jobId: string, audioPath?: unknown): Promise<void> {
  const key = chapterOverlayPath(jobId, audioPath);
  overlayCache.delete(key);
  try {
    await deleteFile(key);
  } catch {
    /* missing object or storage error: the next refresh is authoritative */
  }
}

/**
 * Best-effort overlay refresh for a finished (or finalized) book.
 *
 * Never throws and never touches the fallback chapter files. `log` is
 * optional so callers can route the one-line outcome into their own logs.
 */
export async function refreshChapterOverlay(
  jobId: string,
  input: BuildChapterOverlayInput,
  opts?: { log?: (message: string) => void; audioPath?: string }
): Promise<ChapterOverlay | null> {
  const log = opts?.log ?? (() => {});
  try {
    const overlay = await buildChapterOverlay(input);
    if (!overlay) return null;
    await writeChapterOverlay(jobId, overlay, opts?.audioPath);
    log(
      `[Job ${jobId}] chapter overlay written source=${overlay.source} chapters=${overlay.chapters.length} model=${overlay.model}`
    );
    return overlay;
  } catch (err) {
    log(
      `[Job ${jobId}] chapter overlay skipped: ${
        err instanceof Error ? err.message : err
      }`
    );
    return null;
  }
}

/**
 * Overlay chapters for the player route. Prefers the derived overlay when
 * present and usable; otherwise returns null so the caller keeps its existing
 * `playback-chapters.json` / outline fallback.
 */
export async function overlayPlaybackChapters(
  jobId: string,
  audioPath?: unknown
): Promise<TimedChapter[] | null> {
  const overlay = await readChapterOverlay(jobId, audioPath);
  if (!overlay || overlay.chapters.length === 0) return null;
  return overlay.chapters;
}
