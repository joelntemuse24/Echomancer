/**
 * The deterministic whole-book clean: no model, no network.
 *
 * This is what the freeze path uses. `deterministicCleanText` drops the
 * furniture a print scan carries — sequential page numbers, Gutenberg
 * boilerplate, an exact running header that sits beside a page number on at
 * least five pages — then normalizes numbers and abbreviations, leaving
 * chapter headings as written. It is the only cleanup that runs, so a book's
 * spoken script never waits on a network call.
 *
 * Line ids are per chunk and 1-based. Every kept slice is copied from the
 * original text, so a dropped page number does not rewrite its neighbours.
 */

import { headingLineMatches } from "@/lib/book-chapters";
import { normalizeNumbersAndAbbreviations } from "@/lib/tts/normalize-speakable";
import { isChapterHeading } from "@/lib/tts/speakable-text";

/** A line in a chunk, with the byte range it occupies in the original text. */
type LineSpan = {
  /** 1-based id inside its chunk. */
  id: number;
  text: string;
  start: number;
  end: number;
};

/** A drop or replacement the clean applies to one chunk. */
export type ListenEdit = {
  id: number;
  text: string;
};

export type ListenOps = {
  drop: number[];
  headings: number[];
  /** Spoken replacements that already passed the letter-loss guard. */
  replacements?: ListenEdit[];
};

/** A replacement may not delete more of the paragraph than this, unless it is clutter. */
export const CLEAN_MAX_REPLACE_LOSS = 0.1;

/** A printed label (page number, copyright, ISBN), not a line of reading. */
const CLUTTER_LINE =
  /copyright|all rights reserved|\bisbn\b|cataloging|table of contents|^contents$|permission|published by|\bindex\b|footnote|gutenberg|^\d{1,4}$/i;

/** Line spans over the original string. `end` includes that line's newline. */
/** Compare key for a chapter-heading line: case- and trailing-punctuation-insensitive. */
function protectKey(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/[.!?…\s]+$/u, "");
}

/**
 * A line is protected when it is a known chapter heading. A bounded prefix
 * covers a heading glued to a neighbour line. "chapter ii" does not protect
 * "chapter iii", and "chapter i" does not protect "chapter in the spring".
 */
function isProtectedLine(line: string, keys: string[]): boolean {
  if (!protectKey(line)) return false;
  return keys.some((wanted) => headingLineMatches(line, wanted));
}

export function lineSpans(text: string): LineSpan[] {
  const spans: LineSpan[] = [];
  let start = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length || text[i] === "\n") {
      if (i === text.length && start === text.length && spans.length > 0) break;
      const end = i === text.length ? text.length : i + 1;
      const raw = text.slice(start, i);
      spans.push({
        id: spans.length + 1,
        text: raw.endsWith("\r") ? raw.slice(0, -1) : raw,
        start,
        end,
      });
      start = end;
    }
  }
  return spans;
}

function countableLetters(value: string): number {
  const stripped = value
    .replace(/\[[^\]]+\]\((?:https?:\/\/|www\.)[^)]+\)/gi, (match) =>
      match.replace(/\((?:https?:\/\/|www\.)[^)]+\)/i, "")
    )
    .replace(/https?:\/\/\S+|www\.\S+/gi, "")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "");
  return (stripped.match(/\p{L}/gu) || []).length;
}

/** Share of letters a replacement deletes. URLs and email addresses are not counted. */
export function cleanLetterLoss(original: string, next: string): number {
  const before = countableLetters(original);
  if (before === 0) return 0;
  return Math.max(0, before - countableLetters(next)) / before;
}

function isClearlyClutter(line: string): boolean {
  const t = line.trim();
  if (!t) return true;
  if (CLUTTER_LINE.test(t) || CLUTTER_KW.test(t) || BARE_NUM.test(t)) return true;
  if (/^skip to (?:main |the )?content\b/i.test(t)) return true;
  if (t.length < 180 && /\b(?:share|subscribe|sign up|newsletter|follow us)\b/i.test(t)) return true;
  if (/\/\s*(?:Reuters|AP|Getty|AFP)\b/.test(t) && t.length < 80) return true;
  return false;
}

/**
 * Keep a replacement that still carries the paragraph. A heavier cut is
 * refused unless the paragraph is clutter, and the original is read.
 */
export function acceptListenReplacement(original: string, next: string): string {
  const trimmed = next.replace(/[^\S\n]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  if (!trimmed) return original;
  if (isClearlyClutter(original)) return trimmed;
  if (cleanLetterLoss(original, trimmed) > CLEAN_MAX_REPLACE_LOSS) return original;
  return trimmed;
}

const CLUTTER_KW =
  /copyright|©|\bisbn\b|all rights reserved|library of congress|cataloging|printed in|gutenberg|licen[cs]e|trademark|permission|www\.|https?:\/\/|\bpp?\.\s*\d|\bibid\b|\bop\. cit/i;
const BARE_NUM = /^[^\w“”"‘’']{0,2}(\d{1,3})[^\w“”"‘’']{0,2}$/;
/** Exact running headers beside a page number. Digits are not stripped. */
const RUNNING_HEADER_MIN_PAGES = 5;

/** Bake-off prose veto: long, mostly lowercase, and not a clutter or index line. */
export function isProseLikeLine(line: string): boolean {
  const words = line.match(/[A-Za-z']+/g) || [];
  if (line.length < 150 || words.length < 20) return false;
  const lower = words.filter((word) => word[0] && word[0] === word[0].toLowerCase()).length / words.length;
  if ((line.match(/\b\d+\b/g) || []).length >= 4 || /\bSee also\b|\bSee \w/.test(line)) return false;
  return lower > 0.55 && !CLUTTER_KW.test(line) && !/^\s*[\d.•*]+[A-Z]?[\d.]*\s/.test(line);
}

export function withoutProseDrops(chunk: string, ops: ListenOps): ListenOps {
  const prose = new Set(
    lineSpans(chunk).filter((line) => isProseLikeLine(line.text)).map((line) => line.id)
  );
  return { ...ops, drop: ops.drop.filter((id) => !prose.has(id)) };
}

const GUTENBERG_START = /\*\*\* ?START OF (THE|THIS) PROJECT GUTENBERG/i;
const GUTENBERG_END = /\*\*\* ?END OF (THE|THIS) PROJECT GUTENBERG/i;

/**
 * Ids the pre-pass may remove on its own: sequential page numbers,
 * Gutenberg boilerplate, and a running header that sits beside a page
 * number at least five times.
 */
export function prepassDropIds(lines: Array<{ id: number; text: string }>): number[] {
  const drop = new Set<number>();
  const numbers = lines.flatMap((line) => {
    const match = BARE_NUM.exec(line.text.trim());
    return match ? [{ id: line.id, value: Number(match[1]) }] : [];
  });
  numbers.forEach((page, index) => {
    const neighbors = numbers.slice(Math.max(0, index - 2), index).concat(numbers.slice(index + 1, index + 3));
    const sequential = neighbors.some((other) => {
      const gap = Math.abs(page.value - other.value);
      const distance = Math.abs(page.id - other.id);
      const forward = (other.value - page.value) * (other.id - page.id) > 0;
      return gap > 0 && gap <= 3 && distance <= 40 && forward;
    });
    if (sequential) drop.add(page.id);
  });
  const start = lines.find((line) => GUTENBERG_START.test(line.text));
  const end = lines.find((line) => GUTENBERG_END.test(line.text));
  if (start) for (let id = 1; id <= start.id; id++) drop.add(id);
  if (end) for (let id = end.id; id <= lines.length; id++) drop.add(id);
  for (const id of headerDropIds(lines, RUNNING_HEADER_MIN_PAGES, 60)) drop.add(id);
  return [...drop];
}

function nextFilled(
  lines: Array<{ id: number; text: string }>,
  index: number
): { id: number; text: string } | null {
  for (let i = index + 1; i < lines.length; i++) {
    if (lines[i]?.text.trim()) return lines[i]!;
  }
  return null;
}

function isSpeakerLabel(text: string): boolean {
  const t = text.trim();
  if (/:$/.test(t)) return true;
  if (/[a-z]/.test(t) || /\s/.test(t)) return false;
  return /^[A-Z][A-Z'’.-]{1,}$/.test(t);
}

function followedBySpeech(
  lines: Array<{ id: number; text: string }>,
  index: number,
  text: string
): boolean {
  if (!isSpeakerLabel(text)) return false;
  const next = nextFilled(lines, index);
  if (!next) return false;
  const speech = next.text.trim();
  if (!speech || BARE_NUM.test(speech)) return false;
  if (/^[“"‘']/.test(speech)) return true;
  if (/:$/.test(text.trim())) return /[A-Za-z]/.test(speech);
  return /^[A-Z]/.test(speech) && speech.length <= 160 && /[A-Za-z]/.test(speech);
}

function prevFilledText(
  lines: Array<{ id: number; text: string }>,
  index: number
): string {
  for (let i = index - 1; i >= 0; i--) {
    const text = lines[i]?.text.trim() ?? "";
    if (text) return text;
  }
  return "";
}

function adjacentPageNumber(
  lines: Array<{ id: number; text: string }>,
  index: number
): boolean {
  if (BARE_NUM.test(prevFilledText(lines, index))) return true;
  const next = nextFilled(lines, index)?.text.trim() ?? "";
  return BARE_NUM.test(next);
}

function isHeaderCandidate(
  lines: Array<{ id: number; text: string }>,
  index: number,
  text: string
): boolean {
  const key = text.trim();
  if (!key || key.length > 80 || !/[A-Za-z]/.test(key)) return false;
  if (/[“"‘'.!?,"“”‘’;:]/.test(key)) return false;
  if (followedBySpeech(lines, index, key)) return false;
  return adjacentPageNumber(lines, index);
}

function headerDropIds(
  lines: Array<{ id: number; text: string }>,
  minPages: number,
  maxChars: number
): number[] {
  const counts = new Map<string, number>();
  lines.forEach((line, index) => {
    const key = line.text.trim();
    if (!isHeaderCandidate(lines, index, key)) return;
    counts.set(key, (counts.get(key) || 0) + 1);
  });
  const first = lines.find((line) => line.text.trim())?.id ?? null;
  const seenChapter = new Set<string>();
  const ids: number[] = [];
  lines.forEach((line, index) => {
    const key = line.text.trim();
    if (line.id === first || key.length > maxChars) return;
    if (isNumberedChapterLine(key)) {
      const copies = lines.filter((row) => row.text.trim() === key).length;
      if (!seenChapter.has(key)) {
        seenChapter.add(key);
        return;
      }
      if (copies < 3 || !isHeaderCandidate(lines, index, key)) return;
      ids.push(line.id);
      return;
    }
    if ((counts.get(key) || 0) < minPages) return;
    if (!isHeaderCandidate(lines, index, key)) return;
    ids.push(line.id);
  });
  return ids;
}

/** "Chapter 1" is a chapter. Its trailing digit is not a page number. */
function isNumberedChapterLine(text: string): boolean {
  return /^(?:chapter|part|section)\s+(?:\d+|[ivxlcdm]+)\b/i.test(text.trim());
}

function isOrdinarySentence(line: string): boolean {
  const t = line.trim();
  const words = t.match(/[A-Za-z']+/g) || [];
  if (words.length < 6 || !/[.!?]["”’]?$/.test(t)) return false;
  const lower = words.filter((word) => word[0] === word[0]!.toLowerCase()).length;
  return lower / words.length > 0.5;
}

export function deterministicPrepass(text: string): string {
  const drop = prepassDropIds(lineSpans(text));
  if (drop.length === 0) return text;
  const next = applyListenOps(text, { drop, headings: [] });
  return next.trim() ? next : text;
}

/**
 * The whole-book clean with no model call: the deterministic pre-pass, then
 * the numbers/abbreviations backstop, with chapter headings left as written.
 *
 * This is the text `prepareForListening` falls back to with no key and after
 * both models fail, so a book frozen from here and one frozen from a failed
 * model pass speak the same script. It does no network I/O, which is why the
 * freeze path uses it instead of waiting on a model that took 24.8 s on
 * `job 252d55ad` before any audio could start.
 */
export function deterministicCleanText(rawText: string, protect?: string[]): string {
  const keys = (protect ?? []).map(protectKey).filter((key) => key.length > 0);
  return normalizeFallbackText(deterministicPrepass(rawText), keys.length ? keys : undefined);
}

export function isClutterLine(line: string): boolean {
  const t = line.trim();
  return t.length > 0 && CLUTTER_LINE.test(t);
}

/** Reading, including short dialogue, verse, and stage lines. */
export function isSentenceLikeLine(line: string): boolean {
  const t = line.trim();
  if (!t || isClutterLine(t)) return false;
  return /[A-Za-z]/.test(t);
}

const TRAILING_PAGE_CITE =
  /((?:,\s*\d{1,4}(?:\s*[-–—]\s*\d{1,4})?)+)\s*\.?\s*$/;

function trailingNumbersAreYears(cite: string): boolean {
  const nums = [...cite.matchAll(/\d{1,4}/g)].map((match) => match[0]);
  return nums.length > 0 && nums.every((n) => n.length === 4 && /^(?:1[5-9]|20)/.test(n));
}

/** A printed page citation: comma pages, ranges, leaders, or pp. A bare year is not one. */
export function hasPageNumberRef(line: string): boolean {
  const t = line.trim();
  if (!t || isProseLikeLine(t) || isOrdinarySentence(t) || t.length > 200) return false;
  if (t.length <= 160 && /\b(?:pp?|pages?)\.?\s*\d{1,4}\b/i.test(t)) return true;
  const cite = t.match(TRAILING_PAGE_CITE);
  if (cite?.[1] && !trailingNumbersAreYears(cite[1])) return true;
  if (/(\.{3,}|…{2,}|·{3,}|_{3,})\s*\d{1,4}\s*$/.test(t)) return true;
  if (t.length <= 80 && /\d{1,4}\s*[-–—]\s*\d{1,4}\s*$/.test(t) && !/\band\b/i.test(t)) {
    return true;
  }
  return false;
}

function isChicagoBibliography(line: string): boolean {
  const t = line.trim();
  if (t.length < 20 || t.length > 240 || isProseLikeLine(t)) return false;
  if (/[“"‘']/.test(t)) return false;
  if (/\b(?:was|were|said|walked|kept|looked)\b/i.test(t)) return false;
  return /\b[\p{L}][\p{L}.'’ -]{0,40}:\s+[\p{L}0-9][\p{L}0-9&.'’ -]{0,60},\s+(?:1[5-9]\d{2}|20\d{2})\b/u.test(
    t
  );
}

/**
 * Index, contents, notes, and bibliography lines. These are droppable even
 * when they contain letters. A real sentence is not one of these.
 * A cross-reference is "see" at the start or after a comma. A trailing
 * number is not enough unless it is a page citation.
 */
export function isReferenceLine(line: string): boolean {
  const t = line.trim();
  if (!t || isProseLikeLine(t) || isOrdinarySentence(t)) return false;
  if (/\bsee also\b/i.test(t) || /^(?:see)\b/i.test(t)) return true;
  if (/,\s*see\s+[A-Z]/i.test(t) && t.length <= 80) return true;
  if (/\.{3,}|…{2,}|·{3,}|_{3,}/.test(t)) return true;
  if (/^\d{1,3}\.\s+Ibid\b/i.test(t) || (/\bIbid\b/i.test(t) && t.length <= 80)) return true;
  if (
    /^\d{1,3}\.\s+\S/.test(t) &&
    t.length <= 240 &&
    /\([^)]*:\s*[^)]+,\s*(?:1[5-9]\d{2}|20\d{2})\)/.test(t)
  ) {
    return true;
  }
  if (isChicagoBibliography(t)) return true;
  if (hasPageNumberRef(t) && t.length <= 160 && !/[.?!]["”’]\s*$/.test(t)) return true;
  return false;
}

/**
 * Contiguous labels before the first line of reading, and after the last.
 * The body is everything between those two lines.
 */
export function matterLineIds(lines: Array<{ id: number; text: string }>): {
  leading: Set<number>;
  trailing: Set<number>;
  bodySentence: number[];
} {
  const sentence = lines.filter((line) => isSentenceLikeLine(line.text));
  if (sentence.length === 0) {
    return {
      leading: new Set(lines.map((line) => line.id)),
      trailing: new Set(),
      bodySentence: [],
    };
  }
  const first = sentence[0]!.id;
  const last = sentence[sentence.length - 1]!.id;
  const leading = new Set<number>();
  const trailing = new Set<number>();
  const bodySentence: number[] = [];
  for (const line of lines) {
    if (line.id < first) leading.add(line.id);
    else if (line.id > last) trailing.add(line.id);
    else if (isSentenceLikeLine(line.text)) bodySentence.push(line.id);
  }
  return { leading, trailing, bodySentence };
}

export function dropShare(chunk: string, drop: number[]): number {
  const lines = lineSpans(chunk);
  if (chunk.length === 0 || drop.length === 0) return 0;
  const ids = new Set(drop);
  let dropped = 0;
  for (const line of lines) {
    if (ids.has(line.id)) dropped += line.end - line.start;
  }
  return dropped / chunk.length;
}

/**
 * Remove dropped lines. Every kept slice is copied from the original chunk.
 * Headings stay in place; they do not change bytes.
 */
export function applyListenOps(chunk: string, ops: ListenOps): string {
  const replacements = new Map((ops.replacements ?? []).map((row) => [row.id, row.text]));
  if (ops.drop.length === 0 && replacements.size === 0) return chunk;
  const lines = lineSpans(chunk);
  const drop = new Set(ops.drop);
  let out = "";
  let cursor = 0;
  let droppedPage = false;
  for (const line of lines) {
    if (!drop.has(line.id)) {
      const replacement = replacements.get(line.id);
      const spoken = replacement == null ? null : acceptListenReplacement(line.text, replacement);
      if (spoken != null && spoken !== line.text) {
        out += chunk.slice(cursor, line.start);
        const ending = chunk.slice(line.start, line.end).endsWith("\n") ? "\n" : "";
        out += spoken + ending;
        cursor = line.end;
        droppedPage = false;
        continue;
      }
      if (
        droppedPage &&
        line.text.trim() &&
        isChapterHeading(line.text) &&
        !`${out}${chunk.slice(cursor, line.start)}`.endsWith("\n\n")
      ) {
        const base = `${out}${chunk.slice(cursor, line.start)}`.replace(/\n*$/, "");
        out = `${base}\n\n`;
        cursor = line.start;
      }
      droppedPage = false;
      continue;
    }
    out += chunk.slice(cursor, line.start);
    cursor = line.end;
    if (BARE_NUM.test(line.text.trim())) droppedPage = true;
    else if (line.text.trim()) droppedPage = false;
  }
  out += chunk.slice(cursor);
  return out;
}

function normalizeFallbackText(text: string, protectKeys?: string[]): string {
  return text.split("\n").map((line) =>
    protectKeys?.length && isProtectedLine(line, protectKeys)
      ? line
      : normalizeNumbersAndAbbreviations(line)
  ).join("\n");
}
