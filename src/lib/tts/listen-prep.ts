/**
 * Whole-book listen cleanup before a take-home script is frozen.
 *
 * The book is split into chunks of about 8k tokens and cleaned in parallel.
 * The model returns per-paragraph edits: drop, or replace with spoken text.
 * A replacement that deletes more than a tenth of the paragraph's letters
 * is discarded, and the original is read. A timeout or a
 * bad reply tries the fallback model, then keeps the pre-pass text. A drop
 * that takes most of the body is cut back to the lines outside that body.
 * The pre-pass removes sequential page numbers and Gutenberg boilerplate.
 * Running heads are removed while the PDF still has positions. A drop that
 * is mostly contents rows is kept even when those rows are body lines.
 */

import { CONTENTS_HEADING_RUN, headingLineMatches } from "@/lib/book-chapters";
import { getOpenRouterApiKey } from "@/lib/tts/providers/openrouter";
import { restoreProtectedHeadingBreaks } from "@/lib/book-chapters";
import { normalizeNumbersAndAbbreviations } from "@/lib/tts/normalize-speakable";
import { isChapterHeading } from "@/lib/tts/speakable-text";
import { mapPool } from "@/lib/async-pool";
import { openRouterChatUrl, unwrapJsonObject } from "@/lib/tts/openrouter-chat";
import {
  canonicalPerformanceCue,
  FISH_PERFORMANCE_MARKS_INSTRUCTION,
  FISH_PERFORMANCE_MARKS_PER_CHUNK,
  fishPerformanceEnabled,
  resolveChunkMarks,
  type PerformanceMark,
} from "@/lib/tts/fish-performance";

export const DEFAULT_LISTEN_PREP_MODEL = "xiaomi/mimo-v2.6-flash";
export const DEFAULT_LISTEN_PREP_FALLBACK_MODEL = "deepseek/deepseek-v4.1-flash";
/** About 4 characters per token. Target ~8k tokens, hard cap ~10k. */
export const LISTEN_PREP_CHARS_PER_TOKEN = 4;
export const LISTEN_PREP_TARGET_TOKENS = 8_000;
export const LISTEN_PREP_MAX_TOKENS = 10_000;
export const LISTEN_PREP_TARGET_CHARS =
  LISTEN_PREP_TARGET_TOKENS * LISTEN_PREP_CHARS_PER_TOKEN;
export const LISTEN_PREP_MAX_CHARS =
  LISTEN_PREP_MAX_TOKENS * LISTEN_PREP_CHARS_PER_TOKEN;
export const DEFAULT_LISTEN_PREP_CONCURRENCY = 8;
export const DEFAULT_LISTEN_PREP_GLOBAL_CONCURRENCY = 20;
export const DEFAULT_LISTEN_PREP_CHUNK_TIMEOUT_MS = 20_000;
export const DEFAULT_LISTEN_PREP_RETRY_MS = 2_500;
export const LISTEN_PREP_OUTPUT_TOKENS = 4_000;
/** A prose-only drop larger than this is refused. Clutter drops are not shed to fit it. */
export const LISTEN_PREP_MAX_DROP_SHARE = 0.4;
/** Failed chunks are retried this many times, then the book proceeds with the best text. */
export const LISTEN_PREP_MAX_ATTEMPTS = 3;

const CLUTTER_LINE =
  /copyright|all rights reserved|\bisbn\b|cataloging|table of contents|^contents$|permission|published by|\bindex\b|footnote|gutenberg|^\d{1,4}$/i;

const OPENROUTER_CHAT_URL = openRouterChatUrl();

const PRIMARY_PROVIDER = {
  require_parameters: true,
  allow_fallbacks: true,
  order: ["google-ai-studio", "google-vertex"],
} as const;

/**
 * MiMo hosts that accept strict json_schema.
 * Fallbacks stay off so the request cannot land on Novita, which only has
 * basic JSON mode.
 */
const XIAOMI_PROVIDER = {
  require_parameters: true,
  allow_fallbacks: false,
  order: ["deepinfra", "xiaomi", "gmicloud"],
} as const;

const FALLBACK_PROVIDER = {
  require_parameters: true,
  order: ["together", "deepinfra"],
} as const;

export type ListenPrepFetch = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

export type ListenEdit = {
  id: number;
  text: string;
};

export type ListenOps = {
  drop: number[];
  headings: number[];
  /** Spoken replacements that already passed the letter-loss guard. */
  replacements?: ListenEdit[];
  note?: ListenNote | null;
  /** Line-id cues. Empty unless FISH_S2_PERFORMANCE is on. Never fails the chunk. */
  marks?: Array<{ id: number; cue: string }>;
};

/** A replacement may not delete more of the paragraph than this, unless it is clutter. */
export const LISTEN_PREP_MAX_REPLACE_LOSS = 0.1;

export type ListenNote = {
  kind: "article" | "biography" | "history" | "nonfiction" | "novel" | null;
  novelKind: string | null;
  tone: string;
  pov: string;
  dialogue: "low" | "medium" | "high" | null;
};

export type ListenPrepResult = {
  text: string;
  droppedLines: number;
  failOpenChunks: number;
  /** Chunks whose drops were refused or cut back by the guard. */
  rejectedChunks: number;
  chunkCount: number;
  wallMs: number;
  p50Ms: number;
  maxMs: number;
  model: string;
  fallbackChunks: number;
  notes: ListenNote[];
  /** First dropped line, trimmed, for the job log. */
  sample: string;
  /** Per chunk, in order. `ok` is a primary-model success, not a fallback or fail-open. */
  chunks: ListenChunkRecord[];
  /** Performance anchors for Fish S2. Empty unless the flag is on. */
  marks: PerformanceMark[];
};

export type ListenChunkRecord = {
  ok: boolean;
  text: string;
  note: ListenNote | null;
  marks?: PerformanceMark[];
};

type LineSpan = {
  /** 1-based id inside its chunk. */
  id: number;
  text: string;
  start: number;
  end: number;
};

export function listenPrepModel(env: NodeJS.ProcessEnv = process.env): string {
  return env.LISTEN_PREP_MODEL?.trim() || DEFAULT_LISTEN_PREP_MODEL;
}

export type ListenPrepReasoning = "off" | "minimal";

/** MiMo ignores reasoning effort and spends the output budget on reasoning. */
export function isXiaomiListenModel(model: string): boolean {
  return model.trim().toLowerCase().startsWith("xiaomi/");
}

/**
 * `LISTEN_PREP_REASONING=off|minimal` wins when set.
 * Unset: off for xiaomi/*, minimal for every other primary model.
 */
export function listenPrepReasoning(
  model: string,
  env: NodeJS.ProcessEnv = process.env
): ListenPrepReasoning {
  const raw = env.LISTEN_PREP_REASONING?.trim().toLowerCase();
  if (raw === "off" || raw === "minimal") return raw;
  return isXiaomiListenModel(model) ? "off" : "minimal";
}

function listenPrepReasoningBody(setting: ListenPrepReasoning) {
  return setting === "off" ? { enabled: false } : { effort: "minimal" };
}

export function listenPrepProvider(model: string, route: "primary" | "fallback") {
  if (route === "fallback") return FALLBACK_PROVIDER;
  return isXiaomiListenModel(model) ? XIAOMI_PROVIDER : PRIMARY_PROVIDER;
}

export function listenPrepFallbackModel(env: NodeJS.ProcessEnv = process.env): string {
  return env.LISTEN_PREP_FALLBACK_MODEL?.trim() || DEFAULT_LISTEN_PREP_FALLBACK_MODEL;
}

export function listenPrepGlobalConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.LISTEN_PREP_GLOBAL_CONCURRENCY);
  if (Number.isFinite(n) && n >= 1 && n <= 64) return Math.floor(n);
  return DEFAULT_LISTEN_PREP_GLOBAL_CONCURRENCY;
}

export function listenPrepRetryMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.LISTEN_PREP_RETRY_MS);
  if (Number.isFinite(n) && n >= 0 && n <= 10_000) return Math.floor(n);
  return DEFAULT_LISTEN_PREP_RETRY_MS;
}

export function listenPrepConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.LISTEN_PREP_CONCURRENCY);
  if (Number.isFinite(n) && n >= 1 && n <= 32) return Math.floor(n);
  return DEFAULT_LISTEN_PREP_CONCURRENCY;
}

export function listenPrepChunkTimeoutMs(
  env: NodeJS.ProcessEnv = process.env
): number {
  const n = Number(env.LISTEN_PREP_CHUNK_TIMEOUT_MS);
  if (Number.isFinite(n) && n >= 1_000 && n <= 120_000) return Math.floor(n);
  return DEFAULT_LISTEN_PREP_CHUNK_TIMEOUT_MS;
}

/** Bake-off prompt, plus a per-chunk note for the narrator suggestion. */
export function listenPrepSystemPrompt(): string {
  const base = `${BAKEOFF_SYSTEM_PROMPT}
Also include "note" for this chunk only: {"kind":"article"|"biography"|"history"|"nonfiction"|"novel"|null,"novelKind":string|null,"tone":string,"pov":string,"dialogue":"low"|"medium"|"high"|null}.`;
  if (!fishPerformanceEnabled()) return base;
  return `${base}\n${FISH_PERFORMANCE_MARKS_INSTRUCTION}`;
}

const BAKEOFF_SYSTEM_PROMPT = `You clean up the text of a book before it is read aloud as an audiobook.
You receive one chunk. Each unit (a paragraph or line) starts with its ID in square brackets, like [12].
Units you do not list are kept, unchanged. You may drop a unit, or replace it with the words that should be spoken.

DROP a unit only when the whole unit is non-reading clutter:
- page numbers, alone or combined with a running header or footer
- running headers/footers: the book title, author, or chapter title repeated at page tops or bottoms, often appearing between the two halves of a sentence that continues across a page break
- copyright notices, ISBN, Library of Congress / cataloging-in-publication data, printer's key lines (e.g. "10 9 8 7 6 5 4 3 2 1"), "Printed in ...", publisher imprint and address, credits, permissions, series pages, editorial boards
- table of contents and list of illustrations entries (including their "Contents" title), and index entries (including the "Index" title and letter dividers)
- scan and digitization artifacts: library stamps, barcodes, call numbers, "digitized by" notices, OCR garbage with no readable words, debris from music notation or images
- e-book boilerplate such as Project Gutenberg headers, metadata and license sections
- publisher advertisements, "Also by" lists, review blurbs
- endnotes and footnote text (e.g. "12. Smith, History, 45." or "* Translated in ...")
- web-page chrome: "Skip to Main Content" and other site navigation, share or subscribe bars, photo credits such as "Jane Doe/Reuters", and an image caption that duplicates a sentence already in the text
- a later copy of a sentence or paragraph that repeats the unit just before it

REPLACE a unit when it is real text that should be spoken differently. Keep almost all of its words.
- Inline and markdown links: keep the link text, drop the URL. "[the report](https://example.com/a)" becomes "the report".
- A URL or email address behind a preposition: drop the preposition with it, so the sentence still reads. "Read it at https://example.com/x" becomes "Read it".
- Glued words: "endof the" becomes "end of the". "wordsjoined" becomes "words joined".
- Lists and tables: a speakable sentence for each row, not one smashed line. "Eggs — 2" becomes "Eggs, two." Keep a list numeral, so a numbered step reads as an ordinal.
- Symbols, numbers, currency, emoji, and abbreviations as they are read aloud. "$4.50" becomes "four dollars and fifty cents". "$4.2 million" becomes "four point two million dollars" — a scaled amount is never read as cents. "Mme." becomes "Madame" and is not the end of a sentence. Delete emoji and editorial insertions such as "[sic]" outright.
- Mangled EPUB entities: "&amp;" becomes "and", "&nbsp;" is deleted, "&#8217;" becomes an apostrophe.
Do not paraphrase. Do not add facts. A replacement that deletes more than a slight amount of the unit is thrown away and the original is read.

NEVER DROP:
- any text of the book itself, however short: a one-line paragraph, a single word or number spoken in dialogue, a fragment that continues a sentence from the previous page, or prose full of OCR errors
- dedications, epigraphs and their attributions, poems and verse, song lyrics, letters (including their date lines, addresses and sign-offs), numbered paragraphs and list items that belong to the text
- prefaces, forewords, introductions, translator's notes, acknowledgements, prologues and epilogues
- chapter, part and section titles (list those as headings instead)
If a unit mixes clutter with real text (for example a running header glued onto the start of a sentence), KEEP it.
When unsure, KEEP. Silently deleting real words from the audiobook is far worse than leaving some clutter in.

HEADINGS: IDs of units that are titles of chapters, parts, sections, letters or numbered poems in the reading text, including bare numbers or words used as chapter titles ("II", "Seven", "Chapter 3"). Never list running headers, table-of-contents lines or index letters as headings.

Reply with JSON only, no prose and no markdown:
{"edits":[{"id":"7","op":"drop","text":""},{"id":"8","op":"replace","text":"spoken wording"}],"headings":[],"note":{"kind":null,"novelKind":null,"tone":"","pov":"","dialogue":null}}
"edits" lists only units that change. "op" is "drop" or "replace". For a drop, "text" is "". "headings" entries are ID strings like "7". Use empty lists when nothing applies.`;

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

export function splitListenChunks(
  text: string,
  targetChars = LISTEN_PREP_TARGET_CHARS,
  maxChars = LISTEN_PREP_MAX_CHARS
): string[] {
  if (!text) return [];
  const lines = lineSpans(text);
  const chunks: string[] = [];
  let chunkStart = 0;
  let chunkLen = 0;
  const flush = (end: number) => {
    if (end > chunkStart) chunks.push(text.slice(chunkStart, end));
  };
  for (const line of lines) {
    const len = line.end - line.start;
    if (chunkLen > 0 && chunkLen + len > targetChars && chunkLen >= targetChars * 0.6) {
      flush(line.start);
      chunkStart = line.start;
      chunkLen = 0;
    }
    if (len > maxChars && chunkLen === 0) {
      flush(line.end);
      chunkStart = line.end;
      chunkLen = 0;
      continue;
    }
    chunkLen += len;
    if (chunkLen >= maxChars) {
      flush(line.end);
      chunkStart = line.end;
      chunkLen = 0;
    }
  }
  flush(text.length);
  return chunks;
}

export function numberedChunk(chunk: string): string {
  return lineSpans(chunk)
    .map((line) => `[${line.id}] ${line.text}`)
    .join("\n");
}

function messageContent(data: unknown): string {
  if (!data || typeof data !== "object") return "";
  const choices = (data as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || !choices[0] || typeof choices[0] !== "object") {
    return "";
  }
  const message = (choices[0] as { message?: { content?: unknown } }).message;
  return typeof message?.content === "string" ? message.content : "";
}

export function coerceListenOps(value: unknown, lineCount: number): ListenOps | null {
  if (!value || typeof value !== "object") return null;
  const row = value as { drop?: unknown; headings?: unknown; edits?: unknown; note?: unknown };
  const ids = (raw: unknown): number[] => {
    if (!Array.isArray(raw)) return [];
    const out: number[] = [];
    for (const item of raw) addListenId(out, item, lineCount);
    return out;
  };
  const drop = ids(row.drop);
  const replacements: ListenEdit[] = [];
  if (Array.isArray(row.edits)) {
    for (const item of row.edits) {
      if (!item || typeof item !== "object") continue;
      const edit = item as { id?: unknown; op?: unknown; text?: unknown };
      const idList: number[] = [];
      addListenId(idList, edit.id, lineCount);
      const id = idList[0];
      if (id == null) continue;
      const op = typeof edit.op === "string" ? edit.op.trim().toLowerCase() : "";
      if (op === "drop") {
        if (!drop.includes(id)) drop.push(id);
        continue;
      }
      if (op !== "replace" || typeof edit.text !== "string") continue;
      replacements.push({ id, text: edit.text });
    }
  }
  if (!Array.isArray(row.edits) && !Array.isArray(row.drop) && !Array.isArray(row.headings)) return null;
  return {
    drop,
    headings: ids(row.headings),
    replacements,
    note: coerceListenNote(row.note),
    marks: coercePerformanceMarks((row as { marks?: unknown }).marks, lineCount),
  };
}

function coercePerformanceMarks(
  raw: unknown,
  lineCount: number
): Array<{ id: number; cue: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ id: number; cue: string }> = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const mark = item as { id?: unknown; cue?: unknown };
    const idList: number[] = [];
    addListenId(idList, mark.id, lineCount);
    const id = idList[0];
    if (id == null || typeof mark.cue !== "string") continue;
    const cue = canonicalPerformanceCue(mark.cue);
    if (!cue) continue;
    out.push({ id, cue });
    if (out.length >= FISH_PERFORMANCE_MARKS_PER_CHUNK) break;
  }
  return out;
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
export function listenPrepLetterLoss(original: string, next: string): number {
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
  if (listenPrepLetterLoss(original, trimmed) > LISTEN_PREP_MAX_REPLACE_LOSS) return original;
  return trimmed;
}

function addListenId(out: number[], item: unknown, lineCount: number): void {
  const push = (n: number) => {
    if (!Number.isInteger(n) || n < 1 || n > lineCount || out.includes(n)) return;
    out.push(n);
  };
  const expand = (start: number, end: number) => {
    if (start > end) [start, end] = [end, start];
    if (end - start > 2_000) return;
    for (let n = start; n <= end; n++) push(n);
  };
  if (typeof item === "number" && !Number.isNaN(item)) {
    push(Math.trunc(item));
    return;
  }
  if (Array.isArray(item) && item.length === 2) {
    expand(Math.trunc(Number(item[0])), Math.trunc(Number(item[1])));
    return;
  }
  if (typeof item !== "string") return;
  const text = item.trim();
  const range = text.match(/^\[?(\d+)\]?\s*(?:-|–|to|\.\.)\s*\[?(\d+)\]?$/);
  if (range) {
    expand(Number(range[1]), Number(range[2]));
    return;
  }
  const single = text.match(/^\[?(\d+)\]?$/);
  if (single) push(Number(single[1]));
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

const NOTE_KINDS = ["article", "biography", "history", "nonfiction", "novel"] as const;

export function coerceListenNote(value: unknown): ListenNote | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const kind = NOTE_KINDS.includes(row.kind as (typeof NOTE_KINDS)[number])
    ? (row.kind as ListenNote["kind"])
    : null;
  const dialogue =
    row.dialogue === "low" || row.dialogue === "medium" || row.dialogue === "high"
      ? row.dialogue
      : null;
  const text = (raw: unknown, max: number) =>
    typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().slice(0, max) : "";
  const novelKind = text(row.novelKind, 40);
  const tone = text(row.tone, 40);
  const pov = text(row.pov, 40);
  if (!kind && !dialogue && !novelKind && !tone && !pov) return null;
  return { kind, novelKind: novelKind || null, tone, pov, dialogue };
}

/** A printed label (page number, copyright, ISBN), not a line of reading. */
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

const ROMAN_PAGE = /^(?:m{0,3})(?:cm|cd|d?c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})$/i;

function pageTail(line: string): boolean {
  const match = line.match(/^(.*\s)(\d{1,4}|[a-z]+)$/i);
  if (!match) return false;
  const tail = match[2] || "";
  if (/^\d{1,4}$/.test(tail)) return true;
  return ROMAN_PAGE.test(tail);
}

/** A short contents row: page-number tail, roman tail, dot leaders, or Chapter/Part N. */
function isContentsEntry(line: string): boolean {
  const t = line.trim();
  if (!t || t.length > 120 || /[.!?]["”’]?$/.test(t)) return false;
  if (/,/.test(t) && !/(?:\.{2,}|…)/.test(t)) return false;
  if (/(?:\.{2,}|…|·{2,})\s*(?:\d{1,4}|[a-z]+)\s*$/i.test(t) && pageTail(t.replace(/(?:\.{2,}|…|·{2,})/g, " "))) {
    return true;
  }
  if (pageTail(t)) return true;
  if (/^(?:chapter|part)\s+(?:\d+|[ivxlcdm]+)\b/i.test(t) && ROMAN_PAGE.test(t.split(/\s+/).pop() || "no")) return true;
  if (/^(?:chapter|part)\s+\d+\b/i.test(t)) return true;
  return false;
}

/**
 * Keep clutter drops. Restore body lines when most of them are dropped,
 * except a drop that is mostly contents rows. Then shed the largest
 * non-contents drops until the chunk stays under the character cap.
 */
export function acceptListenOps(
  chunk: string,
  ops: ListenOps
): { text: string; accepted: boolean; dropIds: number[] } {
  const lines = lineSpans(chunk);
  if (ops.drop.length === 0 || lines.length === 0) {
    return { text: chunk, accepted: true, dropIds: [] as number[] };
  }
  const { bodySentence } = matterLineIds(lines);
  const body = new Set(bodySentence);
  const textOf = new Map(lines.map((line) => [line.id, line.text]));
  const contentsIds = ops.drop.filter((id) => isContentsEntry(textOf.get(id) || ""));
  const contentsMajority = contentsIds.length >= 3 && contentsIds.length * 2 > ops.drop.length;
  const contents = new Set(contentsMajority ? contentsIds : []);
  const proseDrops = ops.drop.filter((id) => body.has(id));
  const mostProse = bodySentence.length > 0 && proseDrops.length * 2 > bodySentence.length;
  let drop = mostProse
    ? ops.drop.filter((id) => !body.has(id) || contents.has(id))
    : [...ops.drop];
  const bySize = [...drop].sort((a, b) => {
    const la = lines.find((line) => line.id === a);
    const lb = lines.find((line) => line.id === b);
    return (lb ? lb.end - lb.start : 0) - (la ? la.end - la.start : 0);
  });
  while (drop.length > 0 && dropShare(chunk, drop) > LISTEN_PREP_MAX_DROP_SHARE) {
    const shed = bySize.find((id) => drop.includes(id) && !contents.has(id));
    if (shed == null) break;
    drop = drop.filter((id) => id !== shed);
  }
  while (drop.length > 0 && drop.length >= lines.length) {
    const shed = bySize.find((id) => drop.includes(id));
    if (shed == null) break;
    drop = drop.filter((id) => id !== shed);
  }
  if (drop.length === 0) return { text: chunk, accepted: false, dropIds: [] as number[] };
  const text = applyListenOps(chunk, { ...ops, drop });
  if (!text.trim()) return { text: chunk, accepted: false, dropIds: [] as number[] };
  return { text, accepted: true, dropIds: drop };
}

function normalizeFallbackText(text: string, protectKeys?: string[]): string {
  return text.split("\n").map((line) =>
    protectKeys?.length && isProtectedLine(line, protectKeys)
      ? line
      : normalizeNumbersAndAbbreviations(line)
  ).join("\n");
}

async function cleanChunk(opts: {
  chunk: string;
  index: number;
  chunkCount: number;
  model: string;
  apiKey: string;
  timeoutMs: number;
  fetchFn: ListenPrepFetch;
  /** Normalized chapter-heading lines the cleanup must never drop or rewrite. */
  protectKeys?: string[];
}): Promise<{
  text: string;
  dropped: number;
  failOpen: boolean;
  rejected: boolean;
  sample: string;
  note: ListenNote | null;
  marks: PerformanceMark[];
  ms: number;
  fallback: boolean;
  ok: boolean;
}> {
  const started = Date.now();
  const chunkLines = lineSpans(opts.chunk);
  const protectedIds = new Set<number>();
  if (opts.protectKeys?.length) {
    for (const line of chunkLines) {
      if (isProtectedLine(line.text, opts.protectKeys)) protectedIds.add(line.id);
    }
    // A contents row is a protected label whose next line is another.
    // The body heading, followed by prose, stays protected.
    const nonempty = chunkLines.filter((line) => line.text.trim());
    let run: number[] = [];
    const releaseRun = () => {
      if (run.length >= CONTENTS_HEADING_RUN) {
        for (const id of run) protectedIds.delete(id);
      }
      run = [];
    };
    for (let index = 0; index < nonempty.length; index++) {
      const line = nonempty[index]!;
      const next = nonempty[index + 1];
      if (
        protectedIds.has(line.id) &&
        next &&
        protectedIds.has(next.id)
      ) {
        run.push(line.id);
        continue;
      }
      releaseRun();
    }
    releaseRun();
  }
  const prepassIds = prepassDropIds(chunkLines).filter((id) => !protectedIds.has(id));
  const prepassText =
    prepassIds.length === 0
      ? opts.chunk
      : applyListenOps(opts.chunk, { drop: prepassIds, headings: [] });
  const unchanged = {
    text: normalizeFallbackText(prepassText.trim() ? prepassText : opts.chunk, opts.protectKeys),
    dropped: prepassText.trim() ? prepassIds.length : 0,
    failOpen: true,
    rejected: false,
    sample: "",
    note: null as ListenNote | null,
    marks: [] as PerformanceMark[],
    ms: 0,
    fallback: false,
    ok: false,
  };
  const finish = (
    row: Omit<typeof unchanged, "ms">
  ): typeof unchanged => ({ ...row, ms: Date.now() - started });
  try {
    const posted = await postListenChunk({
      chunk: opts.chunk,
      model: opts.model,
      fallbackModel: listenPrepFallbackModel(),
      apiKey: opts.apiKey,
      timeoutMs: opts.timeoutMs,
      fetchFn: opts.fetchFn,
    });
    if (!posted) return finish(unchanged);
    const ops = posted.ops;
    const guarded = withoutProseDrops(opts.chunk, ops);
    const applied = acceptListenOps(opts.chunk, guarded);
    const modelIds = applied.accepted ? applied.dropIds : [];
    const dropIds = [...new Set([...modelIds, ...prepassIds])].filter(
      (id) => !protectedIds.has(id)
    );
    const replacements = (ops.replacements ?? []).filter(
      (row) => !dropIds.includes(row.id) && !protectedIds.has(row.id)
    );
    const merged =
      dropIds.length || replacements.length
        ? applyListenOps(opts.chunk, { drop: dropIds, headings: ops.headings, replacements })
        : opts.chunk;
    const text = merged.trim() ? merged : unchanged.text;
    if (!applied.accepted) {
      return finish({
        ...unchanged,
        text,
        dropped: dropIds.length,
        failOpen: false,
        rejected: true,
        note: ops.note ?? null,
        marks: resolveChunkMarks(
          ops.marks,
          lineSpans(opts.chunk),
          dropIds,
          replacements
        ),
        fallback: posted.fallback,
        ok: !posted.fallback,
      });
    }
    const lines = lineSpans(opts.chunk);
    const marks = resolveChunkMarks(ops.marks, lines, dropIds, replacements);
    const sample =
      lines.find((line) => dropIds.includes(line.id))?.text.replace(/\s+/g, " ").trim().slice(0, 80) ||
      replacements[0]?.text.replace(/\s+/g, " ").trim().slice(0, 80) ||
      "";
    return finish({
      text,
      dropped: dropIds.length,
      failOpen: false,
      rejected: dropShare(opts.chunk, ops.drop) > LISTEN_PREP_MAX_DROP_SHARE,
      sample,
      note: ops.note ?? null,
      marks,
      fallback: posted.fallback,
      ok: !posted.fallback,
    });
  } catch {
    return finish(unchanged);
  }
}

async function opsFromResponse(res: Response, lineCount: number): Promise<ListenOps | null> {
  try {
    return coerceListenOps(unwrapJsonObject(messageContent(await res.json())), lineCount);
  } catch {
    return null;
  }
}

async function postListenChunk(opts: {
  chunk: string;
  model: string;
  fallbackModel: string;
  apiKey: string;
  timeoutMs: number;
  fetchFn: ListenPrepFetch;
}): Promise<{ ops: ListenOps; fallback: boolean } | null> {
  const lineCount = lineSpans(opts.chunk).length;
  const primary = await postRoute(opts, opts.model, "primary");
  if (primary?.ok) {
    const ops = await opsFromResponse(primary, lineCount);
    if (ops) return { ops, fallback: false };
  }
  const fallback = await postRoute(opts, opts.fallbackModel, "fallback");
  if (fallback?.ok) {
    const ops = await opsFromResponse(fallback, lineCount);
    if (ops) return { ops, fallback: true };
  }
  return null;
}

async function postRoute(
  opts: {
    chunk: string;
    apiKey: string;
    timeoutMs: number;
    fetchFn: ListenPrepFetch;
  },
  model: string,
  route: "primary" | "fallback"
): Promise<Response | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await withGlobalSlot(() =>
        opts.fetchFn(OPENROUTER_CHAT_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${opts.apiKey}`,
            "Content-Type": "application/json",
            "HTTP-Referer":
              process.env.NEXT_PUBLIC_APP_URL || "https://echomancer.xyz",
            "X-Title": "Echomancer listen prep",
          },
          body: JSON.stringify(listenPrepRequestBody(model, opts.chunk, route)),
          signal: AbortSignal.timeout(opts.timeoutMs),
        })
      );
      if (res.ok) return res;
      if (attempt === 0 && (res.status === 429 || res.status >= 500)) {
        await sleep(listenPrepRetryMs());
        continue;
      }
      return res;
    } catch {
      return null;
    }
  }
  return null;
}

export function listenPrepRequestBody(
  model: string,
  chunk: string,
  route: "primary" | "fallback"
) {
  return {
    model,
    temperature: 0,
    max_tokens: LISTEN_PREP_OUTPUT_TOKENS,
    reasoning:
      route === "fallback"
        ? { enabled: false }
        : listenPrepReasoningBody(listenPrepReasoning(model)),
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "listen_prep",
        strict: true,
        schema: listenPrepSchema(),
      },
    },
    provider: listenPrepProvider(model, route),
    messages: [
      { role: "system", content: listenPrepSystemPrompt() },
      { role: "user", content: numberedChunk(chunk) },
    ],
  };
}

const LISTEN_PREP_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    edits: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string" },
          op: { type: "string", enum: ["drop", "replace"] },
          text: { type: "string" },
        },
        required: ["id", "op", "text"],
      },
    },
    headings: { type: "array", items: { type: "string" } },
    note: {
      type: "object",
      additionalProperties: false,
      properties: {
        kind: { type: ["string", "null"] },
        novelKind: { type: ["string", "null"] },
        tone: { type: "string" },
        pov: { type: "string" },
        dialogue: { type: ["string", "null"] },
      },
      required: ["kind", "novelKind", "tone", "pov", "dialogue"],
    },
  },
  required: ["edits", "headings", "note"],
} as const;

const LISTEN_PREP_MARKS_SCHEMA = {
  type: "array",
  items: {
    type: "object",
    additionalProperties: false,
    properties: {
      id: { type: "string" },
      cue: { type: "string" },
    },
    required: ["id", "cue"],
  },
} as const;

function listenPrepSchema(): object {
  if (!fishPerformanceEnabled()) return LISTEN_PREP_SCHEMA;
  return {
    ...LISTEN_PREP_SCHEMA,
    properties: {
      ...LISTEN_PREP_SCHEMA.properties,
      marks: LISTEN_PREP_MARKS_SCHEMA,
    },
    required: ["edits", "headings", "note", "marks"],
  };
}

let globalActive = 0;
const globalWaiters: Array<() => void> = [];

async function withGlobalSlot<T>(fn: () => Promise<T>): Promise<T> {
  const limit = listenPrepGlobalConcurrency();
  if (globalActive >= limit) {
    await new Promise<void>((resolve) => globalWaiters.push(resolve));
  }
  globalActive += 1;
  try {
    return await fn();
  } finally {
    globalActive -= 1;
    globalWaiters.shift()?.();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Fail-open per chunk. No key leaves the book untouched. */
export async function prepareForListening(
  rawText: string,
  opts?: {
    fetch?: ListenPrepFetch;
    apiKey?: string;
    model?: string;
    concurrency?: number;
    timeoutMs?: number;
    /** Successful chunks from an earlier pass. Those indexes are not sent again. */
    prior?: ListenChunkRecord[];
    /** Chapter-heading source lines the cleanup must never drop or rewrite. */
    protect?: string[];
  }
): Promise<ListenPrepResult> {
  const text = rawText ?? "";
  const model = opts?.model || listenPrepModel();
  const empty: ListenPrepResult = {
    text,
    droppedLines: 0,
    failOpenChunks: 0,
    rejectedChunks: 0,
    chunkCount: 0,
    wallMs: 0,
    p50Ms: 0,
    maxMs: 0,
    model,
    fallbackChunks: 0,
    notes: [],
    sample: "",
    chunks: [],
    marks: [],
  };
  if (!text.trim()) return empty;
  const apiKey = opts?.apiKey ?? getOpenRouterApiKey();
  const protectedText = (value: string) =>
    opts?.protect?.length ? restoreProtectedHeadingBreaks(value, opts.protect) : value;
  if (!apiKey) {
    return {
      ...empty,
      text: protectedText(normalizeFallbackText(deterministicPrepass(text), opts?.protect?.map(protectKey))),
    };
  }
  const chunks = splitListenChunks(text);
  if (chunks.length === 0) return empty;
  const fetchFn = opts?.fetch ?? fetch;
  const started = Date.now();
  const prior = opts?.prior;
  const protectKeys = [
    ...new Set(
      (opts?.protect ?? []).map(protectKey).filter((key) => key.length > 0)
    ),
  ];
  const cleaned = await mapPool(
    chunks,
    opts?.concurrency ?? listenPrepConcurrency(),
    (chunk, index) => {
      const saved = prior?.[index];
      if (saved?.ok && prior?.length === chunks.length) {
        return Promise.resolve({
          text: saved.text,
          dropped: 0,
          failOpen: false,
          rejected: false,
          sample: "",
          note: saved.note,
          marks: saved.marks ?? [],
          ms: 0,
          fallback: false,
          ok: true,
        });
      }
      return cleanChunk({
        chunk,
        index,
        chunkCount: chunks.length,
        model,
        apiKey,
        timeoutMs: opts?.timeoutMs ?? listenPrepChunkTimeoutMs(),
        fetchFn,
        protectKeys: protectKeys.length > 0 ? protectKeys : undefined,
      });
    }
  );
  const latencies = cleaned.map((chunk) => chunk.ms).sort((a, b) => a - b);
  const mid = latencies[Math.floor((latencies.length - 1) / 2)] ?? 0;
  let joined = cleaned.map((chunk) => chunk.text).join("");
  if (!joined.trim()) joined = text;
  joined = protectedText(joined);
  return {
    text: joined,
    droppedLines: cleaned.reduce((sum, chunk) => sum + chunk.dropped, 0),
    failOpenChunks: cleaned.filter((chunk) => chunk.failOpen).length,
    rejectedChunks: cleaned.filter((chunk) => chunk.rejected).length,
    chunkCount: cleaned.length,
    wallMs: Date.now() - started,
    p50Ms: mid,
    maxMs: latencies[latencies.length - 1] ?? 0,
    model,
    fallbackChunks: cleaned.filter((chunk) => chunk.fallback).length,
    notes: cleaned.flatMap((chunk) => (chunk.note ? [chunk.note] : [])),
    sample: cleaned.find((chunk) => chunk.sample)?.sample || "",
    chunks: cleaned.map((chunk) => ({
      ok: chunk.ok,
      text: chunk.text,
      note: chunk.note,
      ...(chunk.marks.length ? { marks: chunk.marks } : {}),
    })),
    marks: cleaned.flatMap((chunk) => chunk.marks),
  };
}
