/**
 * Blocks → speakable text, with the block offsets recorded once.
 *
 * This is the only place a block's character offset is decided. Chapter
 * markers are block indexes. A PDF block is located on its own page, because
 * column splitting changes block order and a forward cursor then misses the
 * heading. An outline marker is then placed on the printed heading line.
 *
 * The narration string itself is produced by the *same* whole-document pass
 * every other source uses (`normalizeSourceText` then `toSpeakableText`).
 * Cleaning moves whitespace, so the locate is whitespace-insensitive. A block
 * whose words the narrator dropped keeps -1.
 */

import type { BookBlock } from "@/lib/blocks";
import { toSpeakableText } from "@/lib/tts/speakable-text";
import { normalizeSourceText } from "@/lib/source-text";

export type SpeakableProjection = {
  /** The narration string. */
  text: string;
  /** Char offset of each source block in `text`, or -1 when it carried no words. */
  blockStart: number[];
};

/** The one paragraph pass, applied to the whole block list at once. */
export function blocksToSourceText(blocks: BookBlock[]): string {
  return normalizeSourceText(
    blocks
      .map((block) => block.text.replace(/[^\S\n]+/g, " ").trim())
      .filter(Boolean)
      .join("\n\n")
  );
}

/**
 * Fold a string to letters, digits, and single spaces, keeping a map back to
 * the original offsets. Case and punctuation are dropped, so "Mr. Darcy's" and
 * "mr darcys" fold to the same thing.
 */
function foldWithMap(text: string): { folded: string; map: number[] } {
  let folded = "";
  const map: number[] = [];
  let pendingSpace = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (/[\p{L}\p{N}]/u.test(ch)) {
      if (pendingSpace && folded.length > 0) {
        folded += " ";
        map.push(i);
      }
      pendingSpace = false;
      folded += ch.toLowerCase();
      map.push(i);
      continue;
    }
    if (/\s/u.test(ch) || /[\p{P}\p{S}]/u.test(ch)) pendingSpace = true;
  }
  return { folded, map };
}

/**
 * Locate each block in the narration string, in order.
 *
 * A block is found by folding it and searching forward from the previous
 * block's hit. Cleaning can merge or split paragraphs, so a miss is not fatal:
 * the cursor stays put and the block keeps -1 unless a shorter prefix of it
 * can still be found.
 */
/**
 * How much longer than a block's own folded text the matching region may be.
 *
 * Cleaning rewrites a paragraph (links, glued words, symbols) and can drop one
 * entirely, so the cursor and the block list can drift apart by a little. It
 * cannot drift by a lot: a block is found near where the previous one ended, and
 * a match outside that window is a coincidence, not the block.
 */
const LOCATE_SLACK_CHARS = 400;
/** Longest folded lead tried for a block the narrator rewrote. */
const MAX_LEAD_WORDS = 12;

export function locateBlockStarts(
  text: string,
  blocks: BookBlock[],
  pageStarts?: number[]
): number[] {
  const { folded, map } = foldWithMap(text);
  const starts = new Array<number>(blocks.length).fill(-1);
  let cursor = 0;
  const paged = Boolean(pageStarts && pageStarts.length > 0);
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    const needles = locateNeedles(block.text);
    if (needles.length === 0) continue;
    const needle = needles[0]!;
    const page = block.source?.page;
    // A PDF block names its page. Column splitting changes block order and
    // block count, so a forward cursor drifts and a short heading then matches
    // a one-word lead somewhere else. Search that page, and the neighbour a
    // collapsed page start can hide, instead of the running cursor.
    if (paged && typeof page === "number" && pageStarts) {
      // The previous page can be the contents, which repeats the same titles.
      // Search this page first, and widen only when the heading is not on it.
      const own = ownPageWindow(pageStarts, page, text.length);
      let found = -1;
      for (const form of needles) {
        found = findInWindow(folded, map, form, own.from, own.to, true, text);
        if (found < 0) {
          const window = pageWindow(pageStarts, page, text.length);
          found = findInWindow(folded, map, form, window.from, window.to, true, text);
        }
        if (found >= 0) break;
      }
      if (found >= 0) starts[i] = found;
      continue;
    }
    // The window a block may be found in. A block the narrator dropped simply
    // does not match here, and the cursor stays put for the next one.
    const limit = Math.min(folded.length, cursor + needle.length * 2 + LOCATE_SLACK_CHARS);
    let at = indexWithin(folded, needle, cursor, limit);
    let end = at >= 0 ? at + needle.length : -1;
    if (at < 0) {
      // A block the narrator rewrote is still worth finding: its first few
      // words usually survive, and a chapter start is only needed once.
      const words = needle.split(" ");
      for (let take = Math.min(words.length - 1, MAX_LEAD_WORDS); take >= 1; take -= 1) {
        const lead = words.slice(0, take).join(" ");
        const hit = indexWithin(folded, lead, cursor, limit);
        if (hit >= 0) {
          at = hit;
          end = hit + lead.length;
          break;
        }
      }
    }
    if (at < 0 && needles[1]) {
      const spoken = needles[1]!;
      const spokenLimit = Math.min(folded.length, cursor + spoken.length * 2 + LOCATE_SLACK_CHARS);
      at = indexWithin(folded, spoken, cursor, spokenLimit);
      end = at >= 0 ? at + spoken.length : -1;
    }
    if (at < 0) continue;
    const offset = map[at];
    if (offset == null) continue;
    starts[i] = offset;
    cursor = end;
  }
  return starts;
}

/**
 * The heading as narration rewrites it. A page search for the printed title
 * misses when that rewrite drops a phrase, so the shortened spoken form is
 * the fallback needle.
 */
function spokenHeadingText(text: string): string {
  return toSpeakableText(text, { normalizeTitles: false }).replace(/\s+/g, " ").trim();
}

/** Printed block text, then the same text after the narration rewrite. */
function locateNeedles(text: string): string[] {
  const printed = foldWithMap(text).folded;
  const spoken = foldWithMap(spokenHeadingText(text)).folded;
  if (!printed) return spoken ? [spoken] : [];
  if (!spoken || spoken === printed) return [printed];
  return [printed, spoken];
}

/**
 * Put each outline marker on the printed heading.
 *
 * Column splitting can leave the outline pointing at the paragraph before a
 * heading, and a title also appears in the prose. The marker moves only when
 * that page prints the title as a heading line, including a leading section
 * number. A block that already starts on that heading keeps its own start.
 */
export function placeOutlineTitles<T extends { title: string; blockIndex: number; charStart?: number }>(
  text: string,
  entries: T[],
  blocks: BookBlock[],
  pageStarts: number[],
  blockStart?: number[]
): T[] {
  if (pageStarts.length === 0) return entries;
  const { folded, map } = foldWithMap(text);
  let previous = -1;
  return entries.map((entry) => {
    // A charStart measured in the extracted string is the wrong offset once
    // the text has been rewritten for narration. Place the title again here.
    const rest = { ...entry };
    delete rest.charStart;
    const page = blocks[entry.blockIndex]?.source?.page;
    const landed = blockStart?.[entry.blockIndex];
    if (typeof landed === "number" && landed >= 0) {
      const already = headingLineStart(text, landed, entry.title);
      if (already >= 0 && already > previous) {
        previous = already;
        return { ...rest, charStart: already };
      }
    }
    let found = -1;
    if (typeof page === "number") {
      const own = ownPageWindow(pageStarts, page, text.length);
      const window = pageWindow(pageStarts, page, text.length);
      found = findHeadingInWindow(text, folded, map, entry.title, Math.max(own.from, previous + 1), own.to);
      if (found < 0) {
        found = findHeadingInWindow(text, folded, map, entry.title, Math.max(window.from, previous + 1), window.to);
      }
    }
    // Page starts can collapse after narration rewriting. The next heading
    // line after the previous chapter is still the destination.
    if (found < 0) {
      found = findHeadingInWindow(text, folded, map, entry.title, previous + 1, text.length);
    }
    if (found < 0) return rest;
    previous = found;
    return { ...rest, charStart: found };
  });
}

/** A contents row is a title plus leaders, not the body heading. */
function isContentsLine(line: string): boolean {
  return /\.{4,}|…{2,}|(?:\.\s){3,}/.test(line);
}

/**
 * A control-summary or checklist row repeats the heading and then lists other
 * controls. It is not the body heading, even when the title starts the line.
 */
function isSummaryRow(line: string): boolean {
  // A checklist mark sits between controls. √dk is a square root, not a mark.
  if (/(?:^|[\sO])[√✓✔](?:\s|$)/.test(line)) return true;
  // Appendix rows open with the control and its title-case name, then the
  // next control. A body heading is all caps. A section heading can share a
  // line with later citations such as GPT-3; that line still opens on the
  // heading, so a control id later in the line does not make it a summary.
  const trimmed = line.trim();
  const ids = trimmed.match(/\b[A-Z]{2}-\d{1,3}(?:\(\d+\))?\b/g) ?? [];
  return ids.length >= 2 && /^[A-Z]{2}-\d{1,3}(?:\(\d+\))?\s+[A-Z][a-z]/.test(trimmed);
}

function isRejectedHeadingLine(line: string): boolean {
  return isContentsLine(line) || isSummaryRow(line);
}

/** `4`, `1.2`, `3.2.2`, `A`, `IV`, or `Appendix A` in front of a heading. */
function isSectionLabel(prefix: string): boolean {
  // `foldWithMap` turns "1.2" into "1 2", so the dotted and spaced forms both count.
  return /^\s*(?:appendix\s+)?(?:\d{1,3}(?:[\s.]+\d{1,3}){0,4}|[a-h]|[ivxlcdm]{1,12})\s*$/i.test(
    prefix
  );
}

function lineBounds(text: string, offset: number): { from: number; to: number } {
  let from = Math.max(0, Math.min(offset, text.length));
  while (from > 0 && text[from - 1] !== "\n") from -= 1;
  let to = Math.max(0, Math.min(offset, text.length));
  while (to < text.length && text[to] !== "\n") to += 1;
  return { from, to };
}

/**
 * Start of the heading line at `offset`, or -1 when that line is not this title.
 * The returned offset includes a section number printed in front of the title.
 */
function headingLineStart(text: string, offset: number, title: string): number {
  const printed = headingLineStartFor(text, offset, title);
  if (printed >= 0) return printed;
  const spoken = spokenHeadingText(title);
  if (!spoken || spoken === title.replace(/\s+/g, " ").trim()) return -1;
  return headingLineStartFor(text, offset, spoken);
}

function headingLineStartFor(text: string, offset: number, title: string): number {
  if (offset < 0 || offset >= text.length) return -1;
  const { from, to } = lineBounds(text, offset);
  const line = text.slice(from, to);
  if (!line.trim() || isRejectedHeadingLine(line)) return -1;
  const needle = foldWithMap(title).folded;
  if (!needle) return -1;
  const foldedLine = foldWithMap(line).folded;
  const at = foldedLine.indexOf(needle);
  const start = from + (line.length - line.trimStart().length);
  if (at >= 0) {
    const before = foldedLine.slice(0, at).trim();
    // The heading occupies the line, optionally behind its section number.
    // Body text may follow on the same line after the title.
    if (titleFollowedByColon(line, title)) return -1;
    if (!before || isSectionLabel(before)) return start;
    // Narration can glue a heading onto the sentence before it. The chapter
    // still starts at the title when that title, or its appendix label,
    // follows a sentence end.
    const titleAt = indexOfTitle(line, title);
    if (titleAt < 0) return -1;
    const anchor = labelStartBefore(line, titleAt);
    if (gluedHeadingAt(line, anchor)) return from + anchor;
    return -1;
  }
  // A long heading can wrap, and speakable rewriting can break "Chapter One"
  // into "Chapter" and "One". The following lines are still the heading when
  // they spell the title together.
  const joined = joinedHeadingLines(text, from, needle);
  return joined ? start : -1;
}

function indexOfTitle(line: string, title: string): number {
  const folded = foldWithMap(line);
  const needle = foldWithMap(title).folded;
  const at = folded.folded.indexOf(needle);
  if (at < 0) return -1;
  return folded.map[at] ?? -1;
}

/** `References: None.` is a field label, not the chapter heading. */
function titleFollowedByColon(line: string, title: string): boolean {
  const at = indexOfTitle(line, title);
  if (at < 0) return false;
  const want = foldWithMap(title).folded.replace(/ /g, "");
  let got = "";
  let i = at;
  for (; i < line.length && got.length < want.length; i++) {
    if (/[\p{L}\p{N}]/u.test(line[i]!)) got += line[i]!.toLowerCase();
  }
  return got === want && line.slice(i).trimStart().startsWith(":");
}

/** Start of an appendix or section label printed immediately before the title. */
function labelStartBefore(line: string, titleAt: number): number {
  const before = line.slice(0, titleAt);
  const match = before.match(
    /(?:^|[\s:;.])((?:Appendix\s+)?(?:\d+(?:\.\d+){0,4}|[A-H]|[IVXLCDM]{1,12}))\s+$/i
  );
  if (!match || match.index == null || !match[1]) return titleAt;
  const trailing = match[0].length - match[0].trimEnd().length;
  return match.index + match[0].length - trailing - match[1].length;
}

/** A heading glued after a sentence, a colon, or a closing bracket. */
function gluedHeadingAt(line: string, titleAt: number): boolean {
  if (isRejectedHeadingLine(line)) return false;
  let i = titleAt - 1;
  while (i >= 0 && /\s/.test(line[i] ?? "")) i -= 1;
  if (i < 0) return true;
  return /[.!?:;\]]/.test(line[i] ?? "");
}

function joinedHeadingLines(text: string, from: number, needle: string): boolean {
  let cursor = from;
  let joined = "";
  for (let n = 0; n < 4 && cursor < text.length; n++) {
    while (cursor < text.length && (text[cursor] === "\n" || text[cursor] === "\r")) cursor += 1;
    if (cursor >= text.length) return false;
    const bounds = lineBounds(text, cursor);
    const line = text.slice(bounds.from, bounds.to).trim();
    if (!line || isRejectedHeadingLine(line)) return false;
    joined = joined ? `${joined} ${line}` : line;
    const folded = foldWithMap(joined).folded;
    if (titleSpelledBy(folded, needle)) return true;
    const prefix = headingPrefix(folded, needle);
    if (prefix == null) return false;
    cursor = bounds.to + 1;
  }
  return false;
}

/** True when `folded` is the title, optionally behind a section or appendix label. */
function titleSpelledBy(folded: string, needle: string): boolean {
  const at = folded === needle || folded.startsWith(`${needle} `) ? 0 : folded.indexOf(` ${needle}`);
  if (at < 0) return false;
  const titleAt = at === 0 ? 0 : at + 1;
  const before = folded.slice(0, titleAt).trim();
  if (before && !isSectionLabel(before)) return false;
  const after = folded.slice(titleAt + needle.length);
  return after.length === 0 || after.startsWith(" ");
}

/**
 * The unread prefix of a wrapped heading, or null when these lines cannot
 * still become the title.
 */
function headingPrefix(folded: string, needle: string): string | null {
  if (needle.startsWith(folded)) return folded;
  const words = folded.split(" ");
  for (let take = 1; take < words.length; take++) {
    const prefix = words.slice(0, take).join(" ");
    const rest = words.slice(take).join(" ");
    if (isSectionLabel(prefix) && needle.startsWith(rest)) return rest;
  }
  return null;
}

function findHeadingInWindow(
  text: string,
  folded: string,
  map: number[],
  title: string,
  fromChar: number,
  toChar: number
): number {
  const printed = findHeadingForm(text, folded, map, title, fromChar, toChar);
  if (printed >= 0) return printed;
  const spoken = spokenHeadingText(title);
  if (!spoken || spoken === title.replace(/\s+/g, " ").trim()) return -1;
  return findHeadingForm(text, folded, map, spoken, fromChar, toChar);
}

function findHeadingForm(
  text: string,
  folded: string,
  map: number[],
  title: string,
  fromChar: number,
  toChar: number
): number {
  const needle = foldWithMap(title).folded;
  if (!needle) return -1;
  const from = foldIndexAt(map, fromChar);
  const to = foldIndexAt(map, toChar);
  let cursor = from;
  while (cursor < folded.length) {
    const at = folded.indexOf(needle, cursor);
    if (at < 0 || at >= to) return -1;
    const beforeOk = at === 0 || folded[at - 1] === " ";
    const afterOk = at + needle.length === folded.length || folded[at + needle.length] === " ";
    if (beforeOk && afterOk) {
      const offset = map[at];
      if (offset != null && offset >= fromChar && offset < toChar) {
        const heading = headingLineStart(text, offset, title);
        if (heading >= 0) return heading;
      }
    }
    cursor = at + 1;
  }
  return -1;
}

function ownPageWindow(
  pageStarts: number[],
  page: number,
  textLength: number
): { from: number; to: number } {
  const index = Math.max(0, Math.min(page, pageStarts.length - 1));
  return {
    from: pageStarts[index] ?? 0,
    to: nextDistinctPageStart(pageStarts, index, textLength),
  };
}

function pageWindow(
  pageStarts: number[],
  page: number,
  textLength: number
): { from: number; to: number } {
  const fromPage = Math.max(0, Math.min(page - 1, pageStarts.length - 1));
  const toPage = Math.max(0, Math.min(page + 2, pageStarts.length - 1));
  return {
    from: pageStarts[fromPage] ?? 0,
    to: nextDistinctPageStart(pageStarts, toPage, textLength),
  };
}

function nextDistinctPageStart(pageStarts: number[], page: number, textLength: number): number {
  const start = pageStarts[page] ?? 0;
  for (let i = page + 1; i < pageStarts.length; i++) {
    if ((pageStarts[i] ?? 0) > start) return pageStarts[i]!;
  }
  return textLength;
}

function findInWindow(
  folded: string,
  map: number[],
  needle: string,
  fromChar: number,
  toChar: number,
  allowLead: boolean,
  text?: string
): number {
  const from = foldIndexAt(map, fromChar);
  const to = foldIndexAt(map, toChar);
  const limit = Math.max(from, to - 1);
  let cursor = from;
  while (cursor <= limit) {
    let at = indexWithin(folded, needle, cursor, limit);
    if (at < 0 && allowLead) {
      const words = needle.split(" ");
      for (let take = Math.min(words.length - 1, MAX_LEAD_WORDS); take >= 2; take -= 1) {
        const lead = words.slice(0, take).join(" ");
        if (lead.length < 8) continue;
        const hit = indexWithin(folded, lead, cursor, limit);
        if (hit >= 0) {
          at = hit;
          break;
        }
      }
    }
    if (at < 0 || at >= to) return -1;
    const offset = map[at];
    if (offset == null) return -1;
    const bounds = lineBounds(text ?? "", offset);
    const line = text ? text.slice(bounds.from, bounds.to) : "";
    if (!text || !isRejectedHeadingLine(line)) return offset;
    cursor = at + 1;
  }
  return -1;
}

function foldIndexAt(map: number[], offset: number): number {
  let lo = 0;
  let hi = map.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((map[mid] ?? 0) < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** `indexOf`, but a hit past `limit` is not a hit. */
function indexWithin(
  haystack: string,
  needle: string,
  from: number,
  limit: number
): number {
  if (!needle) return -1;
  const at = haystack.indexOf(needle, from);
  if (at < 0 || at > limit) return -1;
  return at;
}

/**
 * Narrate a block list and record where each block landed.
 *
 * The text is the shared whole-document pass, so `content.txt` for a given
 * source does not change when this path is used.
 */
export function speakableFromBlocks(blocks: BookBlock[]): SpeakableProjection {
  const text = toSpeakableText(blocksToSourceText(blocks), { normalizeTitles: false });
  return { text, blockStart: locateBlockStarts(text, blocks) };
}

/** Test hook: the folded form of a block's text. */
