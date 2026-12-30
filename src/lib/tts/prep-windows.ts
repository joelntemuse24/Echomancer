/**
 * Structural windowed prep for the frozen take-home script.
 *
 * A whole book used to run the full six-stage pipeline
 * (`resolveFrozenChapters` -> `deterministicCleanText` ->
 * `restoreProtectedHeadingBreaks` -> `toSpeakableText` ->
 * `stripNarrationFrontMatter` -> `buildBookUnits` ->
 * `packSectionsFromUnits`) before section 0 could be dispatched, so time
 * to first audio grew with book size. Measured on Moby-Dick
 * (1,217,349 chars / 212,669 words) through that exact pipeline:
 *
 *   5,000 words (~13 pages):   211 ms
 *   10,000 words (~25 pages):  337 ms
 *   15,000 words (~38 pages):  481 ms
 *   20,000 words (~50 pages):  640 ms (95 sections, ~2 hours of audio,
 *                                     covers even 135-chapter printed TOCs)
 *   30,000 words (~75 pages):  926 ms
 *   Full book (212,669 words): 11,038 ms (17.2x slower on the bench;
 *                                         ~29.5 s on Contabo)
 *
 * 20,000 words is the knee: it already holds the printed contents page
 * (so the front-matter / TOC skip on window 0 keeps its full ~50-page
 * lookahead) and it costs well under a second on the bench machine.
 * Windows split only on paragraph boundaries, never mid-sentence or
 * mid-paragraph, and a book at or under one window is one window, so
 * short books take the identical single pass as before.
 *
 * This module is the pure text side of the design: splitting, slicing
 * the stored chapter outline to a window, and stitching window results
 * back into one speakable text, one section list, and one chapters
 * document. Running a window through the pipeline lives in
 * `frozen-pack.ts` (`prepWindow`), shared by the prep worker and the
 * yielding fallback.
 */

import {
  MAX_CHAPTERS,
  type BookChapter,
  type ChapterSource,
  type ChaptersDocument,
} from "@/lib/book-chapters";
import type { FrozenSection } from "@/lib/tts/types";

/**
 * Words per prep window. Derived from the Moby-Dick measurements in the
 * module header: 20,000 words (~50 pages) at 640 ms, versus 11,038 ms
 * for the full 212,669-word book.
 */
export const PREP_WINDOW_WORDS = 20_000;

export type PrepWindow = {
  text: string;
  /** Offset of `text[0]` in the raw book text. */
  startOffset: number;
  /** Offset just past the last character of `text` in the raw book text. */
  endOffset: number;
  windowIndex: number;
};

export type PrepWindowTimings = {
  chapMs: number;
  cleanMs: number;
  restoreMs: number;
  speakableMs: number;
  frontMatterMs: number;
  unitsMs: number;
  packMs: number;
  totalMs: number;
};

/** One window's pipeline output, before cross-window stitching. */
export type WindowPrepSlice = {
  window: PrepWindow;
  speakable: string;
  sections: FrozenSection[];
  chaptersDoc: ChaptersDocument;
};

export function countWordsInText(text: string): number {
  if (!text) return 0;
  const words = text.match(/\S+/gu);
  return words ? words.length : 0;
}

/** One-or-more blank lines (LF or CRLF, optional spaces on blank lines). */
const PARAGRAPH_SEPARATOR = /\r?\n(?:[ \t]*\r?\n)+/g;

/**
 * Split `rawText` into windows of about `windowWords` words each.
 *
 * Boundaries fall strictly on paragraph boundaries (`/\n{2,}/` and its
 * spaced/CRLF spellings): a window never cuts a sentence or a paragraph.
 * A single paragraph longer than the target stays whole in its own
 * oversized window — splitting it would cut a sentence. Windows
 * partition the input exactly: `rawText.slice(w.startOffset, w.endOffset)`
 * is `w.text`, windows are contiguous and in order, and concatenating
 * every `text` reproduces `rawText` byte for byte.
 *
 * A book with at most `windowWords` words returns one window covering
 * the whole text, so the single-pass pipeline is unchanged for it.
 */
export function splitRawTextIntoWindows(
  rawText: string,
  windowWords = PREP_WINDOW_WORDS
): PrepWindow[] {
  const target =
    Number.isFinite(windowWords) && windowWords >= 1
      ? Math.floor(windowWords)
      : PREP_WINDOW_WORDS;
  if (!rawText) {
    return [{ text: rawText, startOffset: 0, endOffset: 0, windowIndex: 0 }];
  }

  // Paragraph spans in the original string (no line-ending rewriting, so
  // offsets stay exact for the raw text the chapters were resolved on).
  const spans: { start: number; words: number }[] = [];
  let start = 0;
  PARAGRAPH_SEPARATOR.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PARAGRAPH_SEPARATOR.exec(rawText))) {
    spans.push({ start, words: countWordsInText(rawText.slice(start, match.index)) });
    start = match.index + match[0].length;
  }
  spans.push({ start, words: countWordsInText(rawText.slice(start)) });

  const windows: PrepWindow[] = [];
  let windowStart = 0;
  let windowWordsSeen = 0;
  let windowIndex = 0;
  for (const span of spans) {
    // Close before this paragraph only when the open window already
    // holds words: an oversized first paragraph must not strand an
    // empty window in front of it.
    if (windowWordsSeen > 0 && windowWordsSeen + span.words > target) {
      windows.push({
        text: rawText.slice(windowStart, span.start),
        startOffset: windowStart,
        endOffset: span.start,
        windowIndex,
      });
      windowIndex += 1;
      windowStart = span.start;
      windowWordsSeen = 0;
    }
    windowWordsSeen += span.words;
  }
  windows.push({
    text: rawText.slice(windowStart),
    startOffset: windowStart,
    endOffset: rawText.length,
    windowIndex,
  });
  return windows;
}

/**
 * The stored outline restricted to one window, rebased to window-local
 * offsets (`charStart`/`charEnd` relative to `window.startOffset`, so
 * they read against `window.text`).
 *
 * A chapter belongs to the window its `charStart` falls in
 * (`[startOffset, endOffset)`) — the same rule `resolveFrozenChapters`
 * alignment uses against the whole text. A parent that starts before
 * the window is dropped and its in-window children are promoted, so a
 * window that opens mid-part still carries the chapters that start in
 * it. `charEnd` clamps to the window end.
 */
export function sliceChaptersForWindow(
  doc: ChaptersDocument | null | undefined,
  window: PrepWindow
): ChaptersDocument | null {
  if (!doc) return null;
  const { startOffset: start, endOffset: end } = window;
  const length = end - start;
  const walk = (nodes: BookChapter[]): BookChapter[] => {
    const out: BookChapter[] = [];
    for (const node of nodes) {
      const children = walk(node.children ?? []);
      if (node.charStart >= start && node.charStart < end) {
        const charStart = node.charStart - start;
        let charEnd = Math.min(node.charEnd, end) - start;
        if (charEnd <= charStart) charEnd = Math.min(length, charStart + 1);
        const copy: BookChapter = { ...node, charStart, charEnd };
        delete copy.children;
        if (children.length > 0) copy.children = children;
        out.push(copy);
      } else {
        out.push(...children);
      }
    }
    out.forEach((node, index) => {
      node.index = index;
    });
    return out;
  };
  return { version: 1, source: doc.source, chapters: walk(doc.chapters) };
}

function flattenChapters(nodes: BookChapter[], out: BookChapter[]): void {
  for (const node of nodes) {
    out.push(node);
    if (node.children?.length) flattenChapters(node.children, out);
  }
}

function normKey(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Rebuild a chapter tree from a flat, start-ordered list by `level`,
 * then recompute sibling `index`/`charEnd` bounds against `rawLength`:
 * a chapter ends where its next sibling starts (or at its parent's end,
 * or the text end at the top level).
 */
function nestFlatChapters(flat: BookChapter[], rawLength: number): BookChapter[] {
  if (flat.length === 0) return [];
  const roots: BookChapter[] = [];
  const stack: BookChapter[] = [];
  for (const source of flat) {
    const node: BookChapter = { ...source };
    delete node.children;
    while (stack.length > 0 && stack[stack.length - 1]!.level >= node.level) {
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    if (parent) {
      parent.children = parent.children ?? [];
      parent.children.push(node);
    } else {
      roots.push(node);
    }
    stack.push(node);
  }
  const bound = (nodes: BookChapter[], inheritedEnd: number): void => {
    nodes.forEach((node, index) => {
      node.index = index;
      const next = nodes[index + 1];
      let end =
        next && next.charStart > node.charStart ? next.charStart : inheritedEnd;
      if (end <= node.charStart) end = Math.min(rawLength, node.charStart + 1);
      node.charEnd = Math.max(end, node.charStart + 1);
      if (node.children?.length) bound(node.children, node.charEnd);
    });
  };
  bound(roots, rawLength);
  return roots;
}

/**
 * Stitch per-window results into the whole-book script: speakable texts
 * joined on paragraph breaks, sections renumbered `0..N-1` with
 * contiguous `charStart`/`charEnd` (window 0's sections keep their
 * exact text, chapter indexes, and marks — only their position fields
 * are rewritten to the values the single pass would have produced for
 * the front of the book), and chapter documents merged back into raw
 * text coordinates with sequential numbering and no duplicates.
 */
export function assembleWindowedResults(
  results: readonly WindowPrepSlice[],
  opts: { rawLength: number; source?: ChapterSource }
): { speakable: string; sections: FrozenSection[]; chaptersDoc: ChaptersDocument } {
  const speakable = results
    .map((result) => result.speakable.trim())
    .filter(Boolean)
    .join("\n\n");

  const sections: FrozenSection[] = [];
  let cursor = 0;
  for (const result of results) {
    for (const section of result.sections) {
      const text = section.text;
      sections.push({
        ...section,
        index: sections.length,
        charStart: cursor,
        charEnd: cursor + text.length,
      });
      cursor += text.length;
    }
  }

  const flat: BookChapter[] = [];
  const seen = new Set<string>();
  for (const result of results) {
    const nodes: BookChapter[] = [];
    flattenChapters(result.chaptersDoc.chapters, nodes);
    for (const node of nodes) {
      const charStart = node.charStart + result.window.startOffset;
      if (charStart < 0 || charStart >= Math.max(opts.rawLength, 1)) continue;
      if (opts.rawLength === 0) continue;
      const key = `${charStart}|${normKey(node.title)}|${normKey(node.match ?? "")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      let charEnd = Math.min(node.charEnd + result.window.startOffset, result.window.endOffset);
      if (charEnd <= charStart) charEnd = Math.min(opts.rawLength, charStart + 1);
      flat.push({ ...node, charStart, charEnd });
    }
  }
  flat.sort((a, b) => a.charStart - b.charStart);
  const capped = flat.slice(0, MAX_CHAPTERS);
  const source: ChapterSource =
    opts.source ??
    results.find((result) => result.chaptersDoc.chapters.length > 0)?.chaptersDoc.source ??
    results[0]?.chaptersDoc.source ??
    "none";
  return {
    speakable,
    sections,
    chaptersDoc: { version: 1, source, chapters: nestFlatChapters(capped, opts.rawLength) },
  };
}

/** The one-line per-window timing log both prep paths emit. */
export function formatPrepWindowLog(
  jobId: string,
  window: PrepWindow,
  totalWindows: number,
  words: number,
  timings: PrepWindowTimings
): string {
  const ms = (value: number) => Math.round(value);
  return (
    `[Job ${jobId}] prep window=${window.windowIndex}/${totalWindows} words=${words}` +
    ` total_ms=${ms(timings.totalMs)} chap_ms=${ms(timings.chapMs)}` +
    ` clean_ms=${ms(timings.cleanMs)} restore_ms=${ms(timings.restoreMs)}` +
    ` speakable_ms=${ms(timings.speakableMs)} front_matter_ms=${ms(timings.frontMatterMs)}` +
    ` units_ms=${ms(timings.unitsMs)} pack_ms=${ms(timings.packMs)}`
  );
}
