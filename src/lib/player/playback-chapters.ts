/**
 * Chapter starts in a finished whole-book file.
 *
 * Synthesis windows stay "Section 1, Section 2" while a book is generating.
 * Once it is ready, titled chapters from the frozen pack replace that list.
 * A window after the heading keeps the same `chapterIndex` with a null title,
 * so titles are taken from the first window of each chapter.
 *
 * The position is a fraction of the finished file. The player multiplies by
 * the audio element's duration, which is the file it is actually seeking.
 * Section durations are used only when every window has one. Otherwise the
 * fraction is the heading's character offset. One clock for the whole book:
 * a missing duration never mixes a raw second sum with a character fraction.
 * A heading inside a section is timed from the speakable text up to that
 * heading's paragraph when the section text is available.
 */

import { Worker } from "node:worker_threads";
import { withPartContextTitles } from "@/lib/book-chapters";
import { headingOffsetSeconds } from "@/lib/player/heading-placement";
import { narratedHeadingOffset, placeTopicPhrase } from "@/lib/printed-toc";
import { buildFoldedCache, buildFoldedCacheYielding, locateOpeningWords } from "@/lib/chapter-locate";
import { toSpeakableText } from "@/lib/tts/speakable-text";
import type { FrozenSection, JobSegment } from "@/lib/tts/types";

export interface PlaybackChapter {
  index: number;
  title: string;
  /** 0–1 into the concatenated audiobook. */
  startFraction: number;
  /** Measured position in the finished file, when finalize timed the audio. */
  startSeconds?: number;
  /** Measured chapter end (the next chapter's start, or the file end). */
  endSeconds?: number;
  subtitle?: string;
  level?: number;
  children?: PlaybackChapter[];
  /** Offset in the speakable text. Kept so finalize can retime the same tree. */
  charStart?: number;
}

/** Where a chapter sits in the frozen pack. `charOffset` is inside that section. */
export interface ChapterSpan {
  title: string;
  sectionIndex: number;
  /** Heading offset within the section. Omitted when the chapter opens it. */
  charOffset?: number;
  sectionChars?: number;
  /** Section window. Present when a mid-section heading can be timed from speech. */
  sectionText?: string;
}

type OutlineSection = Pick<
  FrozenSection,
  "index" | "chapterIndex" | "chapterTitle" | "charStart" | "charEnd" | "text" | "chapterMarks"
>;

type ChapterPoint = {
  chapterIndex: number;
  title: string | null;
  sectionIndex: number;
  charStart: number;
  charOffset: number;
  sectionChars: number;
  sectionText?: string;
};

function cleanTitle(title: string | null | undefined): string | null {
  const cleaned = title?.replace(/\s+/g, " ").trim() || "";
  return cleaned || null;
}

function sectionCharsOf(section: OutlineSection): number {
  if (typeof section.text === "string" && section.text.length > 0) return section.text.length;
  return Math.max(1, section.charEnd - section.charStart);
}

/** One point per titled chapter, including headings absorbed into a section. */
function chapterPoints(sections: OutlineSection[]): ChapterPoint[] {
  const ordered = [...sections].sort((a, b) => a.index - b.index);
  const points: ChapterPoint[] = [];
  for (const section of ordered) {
    const title = cleanTitle(section.chapterTitle);
    const sectionChars = sectionCharsOf(section);
    const last = points[points.length - 1];
    if (!last || last.chapterIndex !== section.chapterIndex) {
      points.push({
        chapterIndex: section.chapterIndex,
        title,
        sectionIndex: section.index,
        charStart: section.charStart,
        charOffset: 0,
        sectionChars,
        ...(section.text ? { sectionText: section.text } : {}),
      });
    } else if (!last.title && title) {
      last.title = title;
    }
    for (const mark of section.chapterMarks ?? []) {
      const markTitle = cleanTitle(mark.title);
      if (!markTitle) continue;
      const current = points[points.length - 1];
      if (current && current.chapterIndex === mark.chapterIndex) {
        if (!current.title) {
          current.title = markTitle;
          current.charOffset = mark.charOffset;
          current.charStart = section.charStart + mark.charOffset;
          current.sectionIndex = section.index;
          current.sectionChars = sectionChars;
          if (section.text) current.sectionText = section.text;
        }
        continue;
      }
      points.push({
        chapterIndex: mark.chapterIndex,
        title: markTitle,
        sectionIndex: section.index,
        charStart: section.charStart + mark.charOffset,
        charOffset: mark.charOffset,
        sectionChars,
        ...(section.text ? { sectionText: section.text } : {}),
      });
    }
  }
  return points;
}

export function roundFraction(value: number): number {
  return Math.round(Math.min(1, Math.max(0, value)) * 10000) / 10000;
}

export function roundSeconds(value: number): number {
  return Math.round(Math.max(0, value) * 1000) / 1000;
}

/**
 * One entry per titled chapter run: the display title and the first section
 * index of that chapter. This is the outline finalize timestamps.
 */
export function chapterSpansFromSections(sections: OutlineSection[]): ChapterSpan[] {
  const titled = chapterPoints(sections).filter((point) => point.title);
  const titles = withPartContextTitles(titled.map((point) => point.title!));
  return titled.map((point, i) => ({
    title: titles[i]!,
    sectionIndex: point.sectionIndex,
    ...(point.charOffset > 0
      ? {
          charOffset: point.charOffset,
          sectionChars: point.sectionChars,
          ...(point.sectionText ? { sectionText: point.sectionText } : {}),
        }
      : {}),
  }));
}

/**
 * Chapters with measured positions. `sectionStarts[i]` is section i's start
 * in the finished file; a chapter starts where its first section starts and
 * ends where the next chapter starts (or at the file end).
 */
function measuredChapterStart(span: ChapterSpan, sectionStarts: number[], totalSeconds: number): number | null {
  const start = sectionStarts[span.sectionIndex];
  if (typeof start !== "number" || !Number.isFinite(start)) return null;
  const offset = span.charOffset ?? 0;
  const chars = span.sectionChars ?? 0;
  if (offset <= 0 || chars <= 0) return start;
  const next = sectionStarts[span.sectionIndex + 1];
  const end = typeof next === "number" && Number.isFinite(next) ? next : totalSeconds;
  const duration = Math.max(0, end - start);
  if (span.sectionText) return start + headingOffsetSeconds(span.sectionText, offset, duration);
  return start + (offset / chars) * duration;
}

export function playbackChaptersWithTimes(
  spans: ChapterSpan[],
  sectionStarts: number[],
  totalSeconds: number
): PlaybackChapter[] {
  if (spans.length === 0 || !(totalSeconds > 0)) return [];
  const chapters: PlaybackChapter[] = [];
  for (const span of spans) {
    const start = measuredChapterStart(span, sectionStarts, totalSeconds);
    if (start == null) continue;
    chapters.push({
      index: chapters.length,
      title: span.title,
      startFraction: roundFraction(start / totalSeconds),
      startSeconds: roundSeconds(start),
    });
  }
  for (let i = 0; i < chapters.length; i++) {
    const next = chapters[i + 1];
    chapters[i] = {
      ...chapters[i]!,
      endSeconds: roundSeconds(next ? next.startSeconds! : totalSeconds),
    };
  }
  return chapters;
}

export function playbackChaptersFromSections(
  sections: OutlineSection[],
  segments?: Array<Pick<JobSegment, "index" | "durationSeconds">> | null
): PlaybackChapter[] {
  if (sections.length === 0) return [];

  const durationByIndex = new Map<number, number>();
  for (const segment of segments || []) {
    if (
      typeof segment.index === "number" &&
      typeof segment.durationSeconds === "number" &&
      segment.durationSeconds > 0
    ) {
      durationByIndex.set(segment.index, segment.durationSeconds);
    }
  }

  const ordered = [...sections].sort((a, b) => a.index - b.index);
  const titled = chapterPoints(sections).filter((point) => point.title);
  if (titled.length === 0) return [];
  const titles = withPartContextTitles(titled.map((point) => point.title!));

  const allTimed = ordered.every((section) => durationByIndex.has(section.index));
  const knownSum = allTimed
    ? ordered.reduce((sum, section) => sum + (durationByIndex.get(section.index) ?? 0), 0)
    : 0;
  const totalChars = ordered.reduce((max, section) => Math.max(max, section.charEnd), 0);
  const useDurations = allTimed && knownSum > 0;
  if (!useDurations && totalChars <= 0) return [];

  const chapters: PlaybackChapter[] = [];
  for (let i = 0; i < titled.length; i++) {
    const group = titled[i]!;
    let fraction = 0;
    if (useDurations) {
      const prior = ordered
        .filter((section) => section.index < group.sectionIndex)
        .reduce((sum, section) => sum + (durationByIndex.get(section.index) ?? 0), 0);
      const dur = durationByIndex.get(group.sectionIndex) ?? 0;
      const into =
        group.charOffset > 0 && dur > 0
          ? group.sectionText
            ? headingOffsetSeconds(group.sectionText, group.charOffset, dur)
            : group.sectionChars > 0
              ? (group.charOffset / group.sectionChars) * dur
              : 0
          : 0;
      fraction = (prior + into) / knownSum;
    } else {
      fraction = group.charStart / totalChars;
    }
    if (!Number.isFinite(fraction)) continue;
    chapters.push({
      index: chapters.length,
      title: titles[i]!,
      startFraction: roundFraction(fraction),
    });
  }
  return chapters;
}

export interface PlaybackSourceChapter {
  title: string;
  subtitle?: string;
  level?: number;
  charStart: number;
  match?: string;
  children?: PlaybackSourceChapter[];
}

function findBounded(text: string, needle: string, from: number, end: number): number {
  const sample = needle.replace(/\s+/g, " ").trim().slice(0, 80);
  if (sample.length < 3) return -1;
  const folded = text.toLowerCase();
  const want = sample.toLowerCase();
  let at = folded.indexOf(want, from);
  while (at >= 0 && at < end) {
    const before = at === 0 || !/[a-z0-9]/i.test(folded[at - 1] ?? "");
    const afterAt = at + want.length;
    const after = afterAt >= folded.length || !/[a-z0-9]/i.test(folded[afterAt] ?? "");
    if (before && after) return at;
    at = folded.indexOf(want, at + 1);
  }
  return -1;
}

function headingStillThere(text: string, chapter: PlaybackSourceChapter): boolean {
  const needle = (chapter.match || chapter.title).replace(/\s+/g, " ").trim().slice(0, 80);
  if (needle.length < 3 || chapter.charStart < 0 || chapter.charStart > text.length) return false;
  const slice = text
    .slice(chapter.charStart, chapter.charStart + needle.length)
    .replace(/\s+/g, " ")
    .trim();
  return slice.toLowerCase() === needle.toLowerCase();
}

/** Matches shared by 2+ chapters are running headers, not distinct openings. */
function repeatedMatchKeys(chapters: PlaybackSourceChapter[]): Set<string> {
  const counts = new Map<string, number>();
  for (const chapter of chapters) {
    const key = chapter.match?.trim().toLowerCase();
    if (!key) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return new Set(
    [...counts].filter(([, count]) => count >= 2).map(([key]) => key)
  );
}

function usableChapterMatch(
  chapter: PlaybackSourceChapter,
  runningHeaders: Set<string>
): string {
  const match = chapter.match?.trim() || "";
  if (!match || runningHeaders.has(match.toLowerCase())) return "";
  return match;
}

function locateChapterHeading(
  text: string,
  chapter: PlaybackSourceChapter,
  usableMatch: string,
  from: number,
  foldedCache: ReturnType<typeof buildFoldedCache>
): number {
  let at = narratedHeadingOffset(text, usableMatch || chapter.title, from);
  if (at < 0) at = narratedHeadingOffset(text, chapter.title, from);
  if (at >= 0 || !usableMatch) return at;
  at = locateOpeningWords(text, usableMatch, from, foldedCache);
  if (at < 0) {
    at = locateOpeningWords(text, toSpeakableText(usableMatch), from, foldedCache);
  }
  if (at < 0) at = locateOpeningWords(text, chapter.title, from, foldedCache);
  return at;
}

type AnchorState = {
  text: string;
  ordered: PlaybackSourceChapter[];
  runningHeaders: Set<string>;
  foldedCache: ReturnType<typeof buildFoldedCache>;
  out: PlaybackSourceChapter[];
  kept: boolean[];
  cursor: number;
};

function startAnchor(
  chapters: PlaybackSourceChapter[],
  text: string,
  foldedCache = buildFoldedCache(text)
): AnchorState {
  const ordered = [...chapters].sort((a, b) => a.charStart - b.charStart);
  return {
    text,
    ordered,
    runningHeaders: repeatedMatchKeys(ordered),
    foldedCache,
    out: [],
    kept: [],
    cursor: 0,
  };
}

function pushParent(state: AnchorState, chapter: PlaybackSourceChapter): void {
  const usableMatch = usableChapterMatch(chapter, state.runningHeaders);
  let at = -1;
  let still = false;
  if (chapter.charStart >= state.cursor && headingStillThere(state.text, chapter)) {
    at = chapter.charStart;
    still = true;
  } else {
    // Deep chapters must skip the front-matter TOC rows that share their words.
    const nearFrom =
      chapter.charStart > 4000
        ? Math.max(state.cursor, Math.floor(chapter.charStart * 0.5))
        : state.cursor;
    at = locateChapterHeading(state.text, chapter, usableMatch, nearFrom, state.foldedCache);
    if (at < 0 && nearFrom > state.cursor) {
      at = locateChapterHeading(state.text, chapter, usableMatch, state.cursor, state.foldedCache);
    }
    // A chapters.json offset is still a real position when TTS rewrote its
    // digits or quotes; keep it rather than dropping the chapter.
    if (at < 0 && chapter.charStart >= state.cursor && chapter.charStart < state.text.length) {
      at = Math.min(state.text.length - 1, Math.max(state.cursor, chapter.charStart));
    }
    if (at < 0) return;
  }
  state.out.push({ ...chapter, charStart: at });
  state.kept.push(still);
  state.cursor = at + 1;
}

function attachChildren(state: AnchorState, index: number): void {
  const end = state.out[index + 1]?.charStart ?? state.text.length;
  const source = state.out[index]!.children;
  if (!source?.length) return;
  const children = state.kept[index]
    ? source.filter(
        (child) => child.charStart >= state.out[index]!.charStart && child.charStart < end
      )
    : anchorChildren(source, state.text, state.out[index]!.charStart, end);
  if (children.length > 0) state.out[index]!.children = children;
  else delete state.out[index]!.children;
}

function defaultChapterAnchorPause(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

let chapterAnchorPause: () => Promise<void> = defaultChapterAnchorPause;
let chapterAnchorPauseForTests = false;

/** Tests replace the yield between chapters. Production yields with setImmediate. */
export function setChapterAnchorPauseForTests(pause: (() => Promise<void>) | null): void {
  chapterAnchorPause = pause ?? defaultChapterAnchorPause;
  chapterAnchorPauseForTests = pause != null;
}

/** Move a stored tree onto the speakable text the audio was packed from. */
export function anchorChapterTree(
  chapters: PlaybackSourceChapter[],
  text: string
): PlaybackSourceChapter[] {
  const state = startAnchor(chapters, text);
  for (const chapter of state.ordered) pushParent(state, chapter);
  for (let i = 0; i < state.out.length; i++) attachChildren(state, i);
  return state.out;
}

/**
 * The same tree as {@link anchorChapterTree}, one chapter per event-loop turn.
 * A long outline used to run the whole walk before the first synthesis call.
 */
export async function anchorChapterTreeYielding(
  chapters: PlaybackSourceChapter[],
  text: string
): Promise<PlaybackSourceChapter[]> {
  if (!chapterAnchorPauseForTests && process.env.VITEST !== "true") {
    const offThread = await anchorChapterTreeOffThread(chapters, text);
    if (offThread) return offThread;
  }
  await chapterAnchorPause();
  const state = startAnchor(chapters, text, await buildFoldedCacheYielding(text));
  for (const chapter of state.ordered) {
    await chapterAnchorPause();
    pushParent(state, chapter);
  }
  for (let i = 0; i < state.out.length; i++) {
    await chapterAnchorPause();
    attachChildren(state, i);
  }
  return state.out;
}

/**
 * Run the chapter walk on a worker thread so a long book cannot stall
 * section publish or the next GPU dispatch. Tests keep the yielding path.
 */
async function anchorChapterTreeOffThread(
  chapters: PlaybackSourceChapter[],
  text: string
): Promise<PlaybackSourceChapter[] | null> {
  try {
    const worker = new Worker(new URL("./chapter-anchor-worker.ts", import.meta.url), {
      workerData: { chapters, text },
      execArgv: process.execArgv,
    });
    return await new Promise<PlaybackSourceChapter[]>((resolve, reject) => {
      worker.once("message", (value: PlaybackSourceChapter[]) => {
        resolve(value);
      });
      worker.once("error", reject);
      worker.once("exit", (code) => {
        if (code !== 0) reject(new Error(`chapter anchor worker exited ${code}`));
      });
    }).finally(() => {
      void worker.terminate();
    });
  } catch (err) {
    console.warn(
      "[chapters] anchor worker unavailable:",
      err instanceof Error ? err.message : err
    );
    return null;
  }
}

function anchorChildren(
  children: PlaybackSourceChapter[],
  text: string,
  from: number,
  end: number
): PlaybackSourceChapter[] {
  const out: PlaybackSourceChapter[] = [];
  let cursor = from;
  for (const child of [...children].sort((a, b) => a.charStart - b.charStart)) {
    let at = findBounded(text, child.title, cursor, end);
    if (at < 0) {
      // "Chapter 1: Moonshine" — the body repeats the subtitle, often not the label.
      const colon = child.title.indexOf(":");
      const subtitle = colon >= 0 ? child.title.slice(colon + 1).trim() : "";
      if (subtitle.length >= 3) at = findBounded(text, subtitle, cursor, end);
    }
    if (at < 0) {
      const local = placeTopicPhrase(text.slice(cursor, end), child.title, 0);
      if (local != null) at = cursor + local;
    }
    if (at < 0 && child.charStart >= cursor && child.charStart < end) {
      at = child.charStart;
    }
    if (at < 0 || at >= end) continue;
    out.push({ ...child, charStart: at });
    cursor = at + 1;
  }
  return out;
}

export function playbackTreeFromCharStarts(
  chapters: PlaybackSourceChapter[],
  textLength: number
): PlaybackChapter[] {
  const total = Math.max(1, textLength);
  return chapters.map((chapter, index) => ({
    index,
    title: chapter.title,
    level: chapter.level ?? 1,
    startFraction: roundFraction(chapter.charStart / total),
    charStart: chapter.charStart,
    ...(chapter.subtitle ? { subtitle: chapter.subtitle } : {}),
    ...(chapter.children?.length
      ? { children: playbackTreeFromCharStarts(chapter.children, textLength) }
      : {}),
  }));
}

/**
 * The section that contains a character offset. The first section that ends
 * after the char. A char in the gap between two relocated sections (their
 * paragraph break) belongs to the next one.
 */
export function sectionIndexAtChar(
  charStart: number,
  sections: ReadonlyArray<{ charStart: number; charEnd: number }>
): number | null {
  let sectionIndex = sections.findIndex((section) => charStart < section.charEnd);
  if (sectionIndex < 0) sectionIndex = sections.length - 1;
  return sectionIndex < 0 ? null : sectionIndex;
}

/**
 * Book-clock seconds for a character offset. Finds the section that contains
 * the offset and interpolates the position inside that section. A section
 * without a start in `sectionStarts` returns null.
 */
export function secondsAtChar(
  charStart: number,
  sections: Array<{ charStart: number; charEnd: number; text?: string }>,
  sectionStarts: number[],
  totalSeconds: number
): number | null {
  const sectionIndex = sectionIndexAtChar(charStart, sections);
  if (sectionIndex == null) return null;
  const start = sectionStarts[sectionIndex];
  if (typeof start !== "number" || !Number.isFinite(start)) return null;
  const section = sections[sectionIndex]!;
  const chars = Math.max(1, section.charEnd - section.charStart);
  const offset = Math.max(0, Math.min(chars, charStart - section.charStart));
  const next = sectionStarts[sectionIndex + 1];
  const end = typeof next === "number" && Number.isFinite(next) ? next : totalSeconds;
  const duration = Math.max(0, end - start);
  if (section.text) {
    const local =
      section.text.length > 0 && section.text.length !== chars
        ? Math.round((offset / chars) * section.text.length)
        : offset;
    return start + headingOffsetSeconds(section.text, local, duration);
  }
  return start + (offset / chars) * duration;
}

function withMeasuredEnds(chapters: PlaybackChapter[], endSeconds: number): PlaybackChapter[] {
  return chapters.map((chapter, index) => {
    const next = chapters[index + 1]?.startSeconds ?? endSeconds;
    const children = chapter.children?.length
      ? withMeasuredEnds(chapter.children, next)
      : undefined;
    return {
      ...chapter,
      endSeconds: roundSeconds(next),
      ...(children && children.length > 0 ? { children } : {}),
    };
  });
}

/** Fill startSeconds from section audio. A chapter with no charStart is dropped. */
export function timePlaybackTree(
  chapters: PlaybackChapter[],
  sections: Array<{ charStart: number; charEnd: number; text?: string }>,
  sectionStarts: number[],
  totalSeconds: number
): PlaybackChapter[] {
  if (!(totalSeconds > 0)) return [];
  const timed = chapters.flatMap((chapter) => {
    if (typeof chapter.charStart !== "number") return [];
    const start = secondsAtChar(chapter.charStart, sections, sectionStarts, totalSeconds);
    if (start == null) return [];
    const children = chapter.children?.length
      ? timePlaybackTree(chapter.children, sections, sectionStarts, totalSeconds)
      : undefined;
    return [
      {
        ...chapter,
        startSeconds: roundSeconds(start),
        startFraction: roundFraction(start / totalSeconds),
        ...(children && children.length > 0 ? { children } : {}),
      },
    ];
  });
  return withMeasuredEnds(timed, totalSeconds);
}
