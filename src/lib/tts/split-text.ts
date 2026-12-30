/**
 * Map TTS windows onto book structure.
 *
 * `maxChars` is a *target*, not a knife. We pack paragraphs toward that
 * budget and only end a section on a semantic boundary:
 *   chapter heading > paragraph > sentence > word
 *
 * PDF page furniture (`Page 12`, `12 | 340`, `---`, form-feed) is layout,
 * not a speech boundary — it is dropped, never flushed on.
 *
 * A chapter heading starts a new section once the open one already holds
 * about {@link MIN_SECTION_CHARS}. A shorter heading stays in the section
 * as a marker (`chapterMarks`), timed from its text offset. The first
 * section is capped near {@link FIRST_SECTION_CHARS} (1,500 characters)
 * so audio starts before a full section, and it still will not close on
 * a 27-character title.
 */

import {
  CONTENTS_HEADING_RUN,
  headingLineMatches,
  narrationHeadingFlags,
  skipCadenceOrContentsCopy,
} from "@/lib/book-chapters";
import { stripNarrationFrontMatter } from "@/lib/tts/front-matter";
import { FIRST_SECTION_CHARS, MIN_SECTION_CHARS } from "@/lib/tts/section-size";
import {
  isAbbreviationBoundary,
  isContentsEntryLine,
  playbackHeadingFlags,
  toSpeakableText,
} from "@/lib/tts/speakable-text";
import type { FrozenChapterMark, FrozenSection, SectionJoinKind } from "@/lib/tts/types";

/** Refuse a stub shorter than this share of the target when a later break exists. */
const MIN_FILL_RATIO = 0.55;

/** How far past the target we may run to reach the next paragraph. */
const OVERFLOW_RATIO = 0.25;
const OVERFLOW_MIN = 200;

export type SplitTextOptions = {
  /** Absolute ceiling. Defaults to target + overflow slack. */
  hardMaxChars?: number;
  /**
   * Take-home section 0 only. Defaults to {@link FIRST_SECTION_CHARS} when
   * the target is larger. Live Listen passes a window already under that.
   */
  firstSectionMaxChars?: number;
  /** Try to fill a short opening with whole sentences from the next paragraph. */
  fillFirstSection?: boolean;
  /**
   * Take-home section 1. Clone books pass the steady width here. Other
   * providers leave it unset and keep `maxChars`.
   */
  secondSectionMaxChars?: number;
  /**
   * Take-home section 2. Clone books pass the same steady width as
   * section 1. Other providers leave it unset.
   */
  thirdSectionMaxChars?: number;
  /**
   * Recompute section 1 from the opening that was actually closed.
   * A sentence boundary leaves section 0 short of `firstSectionMaxChars`,
   * and the cap computed for a full opening does not fit that audio.
   */
  fitSecondSection?: (openingChars: number) => number;
  /** Recompute section 2 from the opening and section 1 that were closed. */
  fitThirdSection?: (openingChars: number, secondChars: number) => number;
  /**
   * Cap each section after the opening from the sections already closed.
   * When this is set it replaces the fixed second and third caps, so the
   * ramp can stay short for more than two sections.
   */
  fitNextSection?: (priorChars: number[]) => number;
  /**
   * Drop a leading copyright / ISBN page. Defaults to on.
   * `TTS_SKIP_FRONT_MATTER=0` turns it off for every caller.
   */
  skipFrontMatter?: boolean;
  /**
   * Stored chapter outline (extraction's chapters.json). When at least half
   * the entries match a paragraph, those paragraphs — and only those — are
   * treated as chapter headings, and the stored display title replaces the
   * source line. Below that, heading detection runs as before.
   */
  chapters?: { match: string; title: string }[];
  /**
   * How much an open section must hold before a heading opens a new one.
   * Defaults to {@link MIN_SECTION_CHARS}. A voice packed at a smaller target
   * (Kokoro CPU, ~700 chars) passes its own target so a heading is not
   * absorbed into a section that can never reach 1,500.
   */
  minSectionChars?: number;
  /**
   * Stop after this many closed sections. The opening pack uses it so the
   * first sections can be spoken before the rest of a long book is packed.
   * The prefix matches a full pack of the same text.
   */
  maxSections?: number;
};

export function hardMaxForTarget(targetChars: number): number {
  const slack = Math.max(OVERFLOW_MIN, Math.round(targetChars * OVERFLOW_RATIO));
  return Math.max(targetChars, targetChars + slack);
}

const PAGE_BREAK_TOKEN = "\u240c";

function normalizeBookText(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\u000c/g, "\n\n")
    .replace(/\u00a0/g, " ")
    .trim();
}

/**
 * Scene breaks are layout, same as a dash rule. They are not spoken.
 * `***`, `* * *`, and `---` all match. A page marker like `— 42 —` does not.
 */
export function isSceneBreakMarker(block: string): boolean {
  const t = block.trim();
  if (!t) return false;
  if (/^(?:[-–—]\s*){3,}$/.test(t)) return true;
  if (/^(?:\*\s*){3,}$/.test(t)) return true;
  return false;
}

/** Layout leftovers — skip, do not speak, do not flush. */
export function isLayoutNoiseBlock(block: string): boolean {
  const t = block.trim();
  if (!t) return true;
  if (t === PAGE_BREAK_TOKEN || t === "\f" || t.includes("\f")) return true;
  if (/^page\s+\d+(?:\s+of\s+\d+)?$/i.test(t)) return true;
  if (/^\d+\s*\|\s*\d+$/.test(t)) return true;
  if (isSceneBreakMarker(t)) return true;
  if (/^—\s*\d+\s*—$/.test(t)) return true;
  return false;
}

export type BookUnit =
  | { kind: "heading"; text: string; title?: string }
  | { kind: "para"; text: string };

/** Exact, or a bounded prefix when a neighbour line was glued onto the heading. */
function chapterLineMatches(block: string, wanted: string): boolean {
  return headingLineMatches(block, wanted);
}

/**
 * Fold a line the way the narrator will read it, so a chapters.json label
 * ("Chapter 1: “Moonshine”") still matches the packed speakable block
 * ("Chapter one: Moonshine").
 */
function foldHeadingKey(value: string): string {
  const spoken = toSpeakableText(value) || value;
  return spoken
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

function outlineHeadingKeys(chapter: { match: string; title: string }): string[] {
  const keys = [foldHeadingKey(chapter.match), foldHeadingKey(chapter.title)];
  return keys.filter((key, i) => key.length >= 3 && keys.indexOf(key) === i);
}

function foldedHeadingMatches(blockKey: string, keys: string[]): boolean {
  if (!blockKey) return false;
  return keys.some(
    (key) => blockKey === key || blockKey.startsWith(key) || blockKey.includes(` ${key}`)
  );
}

/** How many outline entries may be skipped when one is missing from the text. */
const FORCED_CHAPTER_LOOKAHEAD = 12;

type ForcedHeadingPlan = { flags: boolean[]; titles: (string | undefined)[] };

/**
 * Walk the stored outline in order against the paragraphs. Returns null when
 * under half the outline matched — the outline then describes another text
 * (stale chapters.json) and heading detection is the safer source.
 *
 * Yields periodically so the main-thread fallback can turn the loop between
 * block batches; the walk order and state are unchanged.
 */
function* forcedHeadingPlanSteps(
  blocks: string[],
  chapters: { match: string; title: string }[]
): Generator<void, ForcedHeadingPlan | null, void> {
  const flags: boolean[] = new Array(blocks.length).fill(false);
  const titles: (string | undefined)[] = new Array(blocks.length).fill(undefined);
  const blockKeyCache = new Map<string, string>();
  const foldedKeyOf = (block: string): string => {
    const cached = blockKeyCache.get(block);
    if (cached != null) return cached;
    const key = foldHeadingKey(block);
    blockKeyCache.set(block, key);
    return key;
  };
  const outlineKeys = chapters.map(outlineHeadingKeys);
  // A spoken block ("Chapter one: Moonshine") still matches a raw chapters.json
  // label ("Chapter 1: “Moonshine”").
  const blockMatchesChapter = (block: string, index: number): boolean =>
    chapterLineMatches(block, chapters[index]!.match) ||
    foldedHeadingMatches(foldedKeyOf(block), outlineKeys[index]!);
  const isOutlineLine = (block: string) =>
    chapters.some((_, index) => blockMatchesChapter(block, index));
  let next = 0;
  let matched = 0;
  for (let i = 0; i < blocks.length && next < chapters.length; i++) {
    if (i % 16 === 0) yield;
    if (isContentsEntryLine(blocks[i]!)) continue;
    // A contents row is an outline label whose next block is another
    // outline label. The body heading is the one followed by prose, so a
    // contents table that sits directly above the first chapter is not
    // swallowed together with that chapter.
    let run = 0;
    while (
      i + run + 1 < blocks.length &&
      isOutlineLine(blocks[i + run]!) &&
      isOutlineLine(blocks[i + run + 1]!)
    ) {
      run += 1;
    }
    if (run >= CONTENTS_HEADING_RUN) {
      i += run - 1;
      continue;
    }
    const stop = Math.min(next + FORCED_CHAPTER_LOOKAHEAD, chapters.length);
    let hit = -1;
    for (let j = next; j < stop; j++) {
      if (blockMatchesChapter(blocks[i]!, j)) {
        hit = j;
        break;
      }
    }
    if (hit < 0) continue;
    if (
      skipCadenceOrContentsCopy(blocks, i, (block) =>
        blockMatchesChapter(block, hit)
      )
    ) {
      continue;
    }
    flags[i] = true;
    titles[i] = chapters[hit]!.title;
    matched += 1;
    next = hit + 1;
  }
  const needed = Math.max(1, Math.ceil(chapters.length * 0.5));
  return matched >= needed ? { flags, titles } : null;
}

/**
 * The same units as the synchronous packer, yielding between block batches so
 * a main-thread fallback does not hold the loop for the whole book. Heading
 * detection itself is unchanged and still runs over every block.
 */
function* bookUnitsSteps(
  text: string,
  chapters?: { match: string; title: string }[]
): Generator<void, BookUnit[], void> {
  const normalized = normalizeBookText(text);
  if (!normalized) return [];

  const rawBlocks = normalized.split(/\n\s*\n/);
  const cleaned: string[] = [];
  for (let i = 0; i < rawBlocks.length; i++) {
    if (i % 64 === 0) yield;
    const block = rawBlocks[i]!.replace(/[^\S\n]+/g, " ").replace(/\n/g, " ").trim();
    if (!block || isLayoutNoiseBlock(block)) continue;
    cleaned.push(block);
  }
  const forced = chapters?.length ? yield* forcedHeadingPlanSteps(cleaned, chapters) : null;
  const detected = forced?.flags ?? playbackHeadingFlags(cleaned);
  const flags = narrationHeadingFlags(cleaned, detected, forced?.titles);
  const units: BookUnit[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    units.push(
      flags[i]
        ? { kind: "heading", text: cleaned[i]!, title: forced?.titles[i] }
        : { kind: "para", text: cleaned[i]! }
    );
  }

  return units;
}

function bookUnits(
  text: string,
  chapters?: { match: string; title: string }[]
): BookUnit[] {
  const steps = bookUnitsSteps(text, chapters);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/** Units for packing `text` (already front-matter stripped by the caller). */
export function buildBookUnits(
  text: string,
  chapters?: { match: string; title: string }[]
): BookUnit[] {
  return bookUnits(text, chapters);
}

/** {@link buildBookUnits} with event-loop turns between block batches. */
export async function buildBookUnitsYielding(
  text: string,
  chapters?: { match: string; title: string }[]
): Promise<BookUnit[]> {
  const steps = bookUnitsSteps(text, chapters);
  let step = steps.next();
  while (!step.done) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    step = steps.next();
  }
  return step.value;
}

function splitSentences(para: string): string[] {
  const parts: string[] = [];
  const boundary = /[.!?]+["”’')\]]*(?=\s|$)/g;
  let start = 0;
  for (const match of para.matchAll(boundary)) {
    const end = match.index! + match[0].length;
    if (isAbbreviationBoundary(para.slice(start, end), para.slice(end).trimStart())) {
      continue;
    }
    parts.push(para.slice(start, end).trim());
    start = end;
  }
  if (para.slice(start).trim()) parts.push(para.slice(start).trim());
  return parts.filter(Boolean);
}

function endsWithSentence(text: string): boolean {
  return /[.!?]["\u201d\u2019')\]]*$/.test(text.trim());
}

/**
 * Offset just past the last complete sentence of `piece` that keeps
 * `prefix + piece` within `limit`. Zero when the first sentence does not
 * fit. Never a word boundary.
 */
function sentencePrefixThatFits(
  prefix: string,
  piece: string,
  limit: number
): number {
  let searchFrom = 0;
  let best = 0;
  for (const sentence of splitSentences(piece)) {
    if (!endsWithSentence(sentence)) break;
    const at = piece.indexOf(sentence, searchFrom);
    if (at < 0) break;
    const end = at + sentence.length;
    const head = piece.slice(0, end).trim();
    if (!head || `${prefix}${head}`.length > limit) break;
    best = end;
    searchFrom = end;
  }
  return best;
}

/** Offset just past the first complete sentence, or the whole piece when it has none. */
function throughNextSentence(piece: string): number {
  const sentence = splitSentences(piece).find((part) => part.length > 0);
  if (!sentence || !endsWithSentence(sentence)) return piece.length;
  const at = piece.indexOf(sentence);
  if (at < 0) return piece.length;
  return at + sentence.length;
}

function prefixWithinBudget(text: string, limit: number): number {
  if (!text) return 0;
  if (text.length <= limit) return text.length;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (text.slice(0, mid).length <= limit) lo = mid;
    else hi = mid - 1;
  }
  if (lo <= 0) throw new RangeError("TTS budget cannot fit one character");
  if (lo < text.length && /[\uD800-\uDBFF]/.test(text[lo - 1]!)) lo -= 1;
  if (lo <= 0) throw new RangeError("TTS budget cannot fit one code point");
  const sliced = text.slice(0, lo);
  let hard = 0;
  for (const match of sliced.matchAll(/[.!?;]+["”’')\]]*/g)) {
    const end = match.index! + match[0].length;
    if (end < text.length && !/\s/.test(text[end]!)) continue;
    if (isAbbreviationBoundary(text.slice(0, end), text.slice(end).trimStart())) continue;
    hard = end;
  }
  if (hard) return hard;
  let soft = 0;
  for (const match of sliced.matchAll(/[,:—–)]/g)) {
    const at = match.index!;
    if (/[,:]/.test(match[0]) && /\d/.test(text[at - 1] ?? "") && /\d/.test(text[at + 1] ?? "")) continue;
    soft = at + 1;
  }
  if (soft) return soft;
  // A word ending exactly at the budget is already a safe boundary.
  if (/\s/.test(text[lo]!)) return lo;
  const space = sliced.lastIndexOf(" ");
  return space > 0 ? space : lo;
}

function mergeTinyPieces(
  pieces: string[], target: number, hardMax: number, joiner: string
): string[] {
  const out = [...pieces];
  const tiny = Math.max(40, target * 0.15);
  for (let i = 0; i < out.length && out.length > 1; i++) {
    if (out[i]!.length >= tiny) continue;
    const previous = i > 0 ? out[i - 1]! + joiner + out[i]! : "";
    const next = i + 1 < out.length ? out[i]! + joiner + out[i + 1]! : "";
    if (previous && previous.length <= hardMax) {
      out.splice(i - 1, 2, previous);
      i = Math.max(-1, i - 2);
    } else if (next && next.length <= hardMax) {
      out.splice(i, 2, next);
      i -= 1;
    }
  }
  return out;
}

function splitRunToBudget(
  text: string,
  target: number,
  hardMax: number
): string[] {
  const out: string[] = [];
  let rest = text;
  const limit = Math.max(1, Math.min(target, hardMax));
  while (rest) {
    if (rest.length <= hardMax) {
      out.push(rest);
      break;
    }
    const end = Math.max(1, prefixWithinBudget(rest, limit));
    const head = rest.slice(0, end);
    rest = rest.slice(end);
    if (head) out.push(head);
  }
  return mergeTinyPieces(out.filter(Boolean), target, hardMax, "")
    .map((piece) => piece.trim()).filter(Boolean);
}

function packBySize(
  pieces: string[],
  target: number,
  hardMax: number,
  joiner: string
): string[] {
  const out: string[] = [];
  let current = "";

  const flush = () => {
    if (current.trim()) out.push(current.trim());
    current = "";
  };

  for (const piece of pieces) {
    if (!piece) continue;
    if (piece.length > hardMax) {
      flush();
      out.push(...splitRunToBudget(piece, target, hardMax));
      continue;
    }

    const next = current ? current + joiner + piece : piece;
    if (!current) {
      current = piece;
      continue;
    }
    if (next.length <= target) {
      current = next;
      continue;
    }
    if (next.length <= hardMax && current.length < target * MIN_FILL_RATIO) {
      current = next;
      continue;
    }
    flush();
    current = piece;
  }
  flush();
  return mergeTinyPieces(out, target, hardMax, joiner);
}

/**
 * Pack a paragraph that is longer than the section ceiling into sentence
 * groups. A sentence longer than the provider hard max is the only case
 * that may split within a sentence; word boundaries remain preferred.
 */
function packSentencesWithin(
  para: string,
  target: number,
  hardMax: number
): string[] {
  const sentences = splitSentences(para);
  if (sentences.length <= 1) {
    if (para.length <= hardMax) return [para];
    return splitOversizedParagraph(para, target, hardMax);
  }
  if (sentences.some((sentence) => sentence.length > hardMax)) {
    return splitOversizedParagraph(para, target, hardMax);
  }
  return packBySize(sentences, target, hardMax, " ");
}

function splitOversizedParagraph(
  para: string,
  target: number,
  hardMax: number
): string[] {
  if (para.length <= hardMax) return [para];

  const sentences = splitSentences(para);
  if (sentences.length > 1) {
    const packed = packBySize(sentences, target, hardMax, " ");
    if (packed.every((p) => p.length <= hardMax)) return packed;
  }

  return splitRunToBudget(para, target, hardMax);
}

type OpenSection = {
  text: string;
  chapterIndex: number;
  chapterTitle: string | null;
  charStart: number;
  joinKind: SectionJoinKind;
  marks: FrozenChapterMark[];
};

/**
 * Chapter-aware packer. Prefer this when callers need offsets / join kind.
 * {@link splitTextForTts} is the string-only wrapper (Live Listen, tests).
 */
export function packSpeakableSections(
  text: string,
  maxChars: number,
  opts?: SplitTextOptions
): FrozenSection[] {
  const steps = packSpeakableSectionSteps(text, maxChars, opts);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/**
 * The same pack as {@link packSpeakableSections}, yielding to the event loop
 * so a long book does not hold GPU replies while the rest is packed.
 */
export async function packSpeakableSectionsYielding(
  text: string,
  maxChars: number,
  opts?: SplitTextOptions
): Promise<FrozenSection[]> {
  const source =
    opts?.skipFrontMatter === false ? text : stripNarrationFrontMatter(text);
  const units = await buildBookUnitsYielding(source, opts?.chapters);
  return packSpeakableSectionsFromUnitsYielding(units, maxChars, opts);
}

/**
 * Pack prebuilt units. The caller built them from the front-matter-stripped
 * text with {@link buildBookUnits}, so no second strip runs here. Opening and
 * full packs from the same units share one heading pass.
 */
export function packSpeakableSectionsFromUnits(
  units: BookUnit[],
  maxChars: number,
  opts?: SplitTextOptions
): FrozenSection[] {
  const steps = packUnitsSteps(units, packParams(maxChars, opts), opts);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/** {@link packSpeakableSectionsFromUnits} with event-loop turns in the pack loop. */
export async function packSpeakableSectionsFromUnitsYielding(
  units: BookUnit[],
  maxChars: number,
  opts?: SplitTextOptions
): Promise<FrozenSection[]> {
  const steps = packUnitsSteps(units, packParams(maxChars, opts), opts);
  let n = 0;
  let step = steps.next();
  while (!step.done) {
    n += 1;
    if (n % 8 === 0) {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }
    step = steps.next();
  }
  return step.value;
}

type PackParams = {
  maxChars: number;
  hardMax: number;
  minSectionChars: number;
  firstTarget: number;
  secondTarget: number | null;
  thirdTarget: number | null;
};

function packParams(maxChars: number, opts?: SplitTextOptions): PackParams {
  if (maxChars < 10) maxChars = 10;
  const hardMax = opts?.hardMaxChars ?? hardMaxForTarget(maxChars);
  maxChars = Math.min(maxChars, hardMax);
  // A voice packed below the default heading threshold still ends sections on
  // headings once the open one is near its own target; otherwise every short
  // chapter would be swallowed into a run far past `maxChars`. Callers that
  // pack above the threshold leave this unset and keep 1,500.
  const requestedMin = opts?.minSectionChars;
  const minSectionChars =
    typeof requestedMin === "number" && requestedMin >= 10
      ? Math.min(requestedMin, maxChars)
      : MIN_SECTION_CHARS;
  const requestedFirst = opts?.firstSectionMaxChars;
  const firstTarget =
    typeof requestedFirst === "number" && requestedFirst >= 10
      ? Math.min(requestedFirst, maxChars)
      : Math.min(FIRST_SECTION_CHARS, maxChars);
  const requestedSecond = opts?.secondSectionMaxChars;
  const secondTarget =
    typeof requestedSecond === "number" && requestedSecond >= 10
      ? Math.min(requestedSecond, maxChars)
      : null;
  const requestedThird = opts?.thirdSectionMaxChars;
  const thirdTarget =
    typeof requestedThird === "number" && requestedThird >= 10
      ? Math.min(requestedThird, maxChars)
      : null;
  return { maxChars, hardMax, minSectionChars, firstTarget, secondTarget, thirdTarget };
}

function* packSpeakableSectionSteps(
  text: string,
  maxChars: number,
  opts?: SplitTextOptions
): Generator<void, FrozenSection[], void> {
  const params = packParams(maxChars, opts);
  const source =
    opts?.skipFrontMatter === false ? text : stripNarrationFrontMatter(text);
  const units = bookUnits(source, opts?.chapters);
  return yield* packUnitsSteps(units, params, opts);
}

function* packUnitsSteps(
  units: BookUnit[],
  params: PackParams,
  opts?: SplitTextOptions
): Generator<void, FrozenSection[], void> {
  const { maxChars, hardMax, minSectionChars, firstTarget } = params;
  let secondTarget = params.secondTarget;
  let thirdTarget = params.thirdTarget;
  if (units.length === 0) return [];

  const finished: FrozenSection[] = [];
  let chapterIndex = 0;
  let chapterTitle: string | null = null;
  let cursor = 0;
  let open: OpenSection | null = null;
  let seenContent = false;
  let rampCache: { count: number; target: number } | null = null;
  const sectionLimit =
    typeof opts?.maxSections === "number" && opts.maxSections > 0
      ? Math.floor(opts.maxSections)
      : null;
  let stopEarly = false;

  const nextRampTarget = (): number | null => {
    if (!opts?.fitNextSection || finished.length === 0) return null;
    if (rampCache && rampCache.count === finished.length) return rampCache.target;
    const prior = finished.map((section) => section.text.length);
    const fitted = opts.fitNextSection(prior);
    const target = fitted >= 10 ? Math.min(Math.floor(fitted), maxChars) : maxChars;
    rampCache = { count: finished.length, target };
    return target;
  };

  const onTightRamp = () => {
    const ramp = nextRampTarget();
    if (ramp != null) return ramp < maxChars;
    return (
      (finished.length === 1 && secondTarget != null) ||
      (finished.length === 2 && thirdTarget != null)
    );
  };

  const emit = (section: OpenSection) => {
    const body = section.text;
    if (!body) return;
    const charStart = section.charStart;
    const charEnd = charStart + body.length;
    finished.push({
      index: finished.length,
      text: body,
      chapterIndex: section.chapterIndex,
      chapterTitle: section.chapterTitle,
      charStart,
      charEnd,
      joinKind: section.joinKind,
      ...(section.marks.length > 0 ? { chapterMarks: section.marks } : {}),
    });
    cursor = charEnd;
    if (finished.length === 1 && opts?.fitSecondSection && secondTarget != null) {
      const fitted = opts.fitSecondSection(body.length);
      if (fitted >= 10) secondTarget = Math.min(secondTarget, fitted, maxChars);
    }
    if (finished.length === 2 && opts?.fitThirdSection && thirdTarget != null) {
      const opening = finished[0]?.text ?? "";
      const fitted = opts.fitThirdSection(opening.length, body.length);
      if (fitted >= 10) thirdTarget = Math.min(thirdTarget, fitted, maxChars);
    }
    if (sectionLimit != null && finished.length >= sectionLimit) stopEarly = true;
  };

  const startOpen = (
    first: string,
    joinKind: SectionJoinKind,
    nextChapterIndex: number,
    nextTitle: string | null
  ) => {
    open = {
      text: first.trim(),
      chapterIndex: nextChapterIndex,
      chapterTitle: nextTitle,
      charStart: cursor,
      joinKind,
      marks: [],
    };
  };

  /**
   * Open `piece` as the next section. A piece cut for an earlier, wider
   * window can be longer than this section's ceiling. Take only the
   * sentences that fit and leave the rest for the following section.
   */
  const openWithinCeiling = (
    piece: string,
    joinKind: SectionJoinKind,
    title: string | null
  ) => {
    let remaining = piece;
    let kindNow = joinKind;
    let titleNow = title;
    while (remaining) {
      const ceiling = overflowCeiling();
      if (remaining.length > ceiling) {
        const end = sentencePrefixThatFits("", remaining, ceiling);
        if (end > 0 && end < remaining.length) {
          const head = remaining.slice(0, end).trim();
          const rest = remaining.slice(end).trim();
          if (head && rest) {
            startOpen(head, kindNow, chapterIndex, titleNow);
            seenContent = true;
            emit(open!);
            remaining = rest;
            kindNow = "mid-paragraph";
            titleNow = null;
            continue;
          }
        }
      }
      startOpen(remaining, kindNow, chapterIndex, titleNow);
      seenContent = true;
      return;
    }
  };

  const targetForNext = () => {
    const ramp = nextRampTarget();
    if (ramp != null) return ramp;
    if (finished.length === 0) return firstTarget;
    if (finished.length === 1 && secondTarget != null) return secondTarget;
    if (finished.length === 2 && thirdTarget != null) return thirdTarget;
    return maxChars;
  };

  /** First-section TTFA uses a tight ceiling; later windows only mid-split at hardMax. */
  const overflowCeiling = () => {
    const target = targetForNext();
    if (finished.length === 0) {
      return Math.min(hardMax, target + 80);
    }
    // A section with its own ceiling does not absorb a sentence past it.
    const ramp = nextRampTarget();
    if (ramp != null && ramp < maxChars) return ramp;
    if (finished.length === 1 && secondTarget != null) return secondTarget;
    if (finished.length === 2 && thirdTarget != null) return thirdTarget;
    return hardMax;
  };

  for (const unit of units) {
    yield;
    if (stopEarly) return finished;
    if (unit.kind === "heading" && unit.text.length <= hardMax) {
      const title = unit.title ?? unit.text;
      const absorbing = open;
      const breakAt =
        finished.length === 0
          ? Math.min(firstTarget, minSectionChars)
          : minSectionChars;
      if (absorbing !== null) {
        const held: OpenSection = absorbing;
        const body = held.text;
        if (body.length < breakAt && `${body}\n\n${unit.text}`.length <= hardMax) {
          if (seenContent) chapterIndex += 1;
          chapterTitle = title;
          const charOffset = body.length === 0 ? 0 : body.length + 2;
          held.marks.push({ chapterIndex, title, charOffset });
          held.text = `${body}\n\n${unit.text}`;
          seenContent = true;
          continue;
        }
      }
      if (open) emit(open);
      if (seenContent) chapterIndex += 1;
      chapterTitle = title;
      startOpen(unit.text, "chapter", chapterIndex, chapterTitle);
      seenContent = true;
      continue;
    }

    const target = targetForNext();
    const ceiling = overflowCeiling();
    const rampNow = nextRampTarget();
    const splitHard =
      rampNow != null && rampNow < maxChars
        ? rampNow
        : finished.length === 1 && secondTarget != null
          ? secondTarget
          : finished.length === 2 && thirdTarget != null
            ? thirdTarget
            : hardMax;
    const pieces =
      unit.text.length > ceiling
        ? packSentencesWithin(unit.text, target, splitHard)
        : [unit.text];

    const hasOversizedRun = pieces.length > 1 &&
      splitSentences(unit.text).some((sentence) => sentence.length > hardMax);

    for (let p = 0; p < pieces.length; p++) {
      const piece = pieces[p]!;
      const joinKind: SectionJoinKind =
        p === 0 ? "paragraph" : "mid-paragraph";

      if (!open) {
        openWithinCeiling(piece, joinKind, chapterTitle);
        continue;
      }

      // Generated pieces already chose a semantic boundary and merged tiny tails.
      if (p > 0 && hasOversizedRun) {
        emit(open);
        openWithinCeiling(piece, joinKind, null);
        continue;
      }

      const currentOpen: OpenSection = open;
      const current = currentOpen.text;
      const joiner = joinKind === "mid-paragraph" ? " " : "\n\n";
      const prefix = current ? current + joiner : "";
      const nextJoined = prefix + piece;
      const nextLen = nextJoined.length;
      const currentLen = current.length;
      const effectiveTarget = targetForNext();

      if (nextLen <= effectiveTarget) {
        currentOpen.text = nextJoined;
        continue;
      }

      // The first take-home window should land near its target. A 55% fill
      // would close a ~450-character paragraph and leave the opening short.
      const fillRatio =
        (finished.length === 0 && (opts?.fillFirstSection || firstTarget >= FIRST_SECTION_CHARS)) ||
        onTightRamp()
          ? 0.9
          : MIN_FILL_RATIO;
      const filledEnough = currentLen >= effectiveTarget * fillRatio;
      // A long next paragraph used to flush a short title on its own.
      // Take whole sentences that fit. If none fit, keep a stub open through
      // the next sentence end, or close a section that already has a body.
      // Never cut a word in the middle of a sentence.
      if (!filledEnough && nextLen > overflowCeiling()) {
        const fitted = sentencePrefixThatFits(prefix, piece, overflowCeiling());
        const stub = currentLen < Math.min(400, effectiveTarget * 0.5);
        const end = fitted > 0 ? fitted : stub ? throughNextSentence(piece) : 0;
        if (end > 0) {
          const head = piece.slice(0, end).trim();
          const rest = piece.slice(end).trim();
          const joined = prefix + head;
          if (head && joined.length <= hardMax) {
            currentOpen.text = joined;
            emit(currentOpen);
            if (rest) openWithinCeiling(rest, "mid-paragraph", null);
            else open = null;
            continue;
          }
        }
        emit(currentOpen);
        openWithinCeiling(piece, joinKind, null);
        continue;
      }
      if (filledEnough || nextLen > overflowCeiling()) {
        emit(currentOpen);
        openWithinCeiling(piece, joinKind, null);
        continue;
      }

      currentOpen.text = nextJoined;
    }
  }

  if (stopEarly) return finished;
  if (open) emit(open);
  return finished;
}

export function splitTextForTts(
  text: string,
  maxChars: number,
  opts?: SplitTextOptions
): string[] {
  return packSpeakableSections(text, maxChars, opts).map((s) => s.text);
}

function reindexPacked(sections: FrozenSection[]): FrozenSection[] {
  let cursor = 0;
  return sections.map((section, index) => {
    const text = section.text.trim();
    const charStart = cursor;
    const charEnd = charStart + text.length;
    cursor = charEnd;
    return { ...section, index, text, charStart, charEnd };
  });
}

/**
 * Fish concurrency is 5. A short tail after a full wave waits for its own
 * round. Fold that tail back into the previous section when it is the same
 * chapter and the result stays under the hard max. A full extra section, or
 * one that would join two chapters, stays where the packer put it.
 */
export function absorbSmallFanoutRemainder(
  sections: FrozenSection[],
  opts: { fanout: number; hardMaxChars: number }
): FrozenSection[] {
  const fanout = Math.max(1, Math.floor(opts.fanout));
  if (fanout < 2 || sections.length <= fanout || sections.length % fanout === 0) {
    return sections;
  }
  const lengths = sections.map((section) => section.text.length);
  const sorted = [...lengths].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] || 1;
  let packed = sections.map((section) => ({ ...section }));
  let guard = 0;
  while (packed.length > fanout && packed.length % fanout !== 0 && guard++ < fanout) {
    const last = packed[packed.length - 1]!;
    const prev = packed[packed.length - 2]!;
    if (last.chapterIndex !== prev.chapterIndex) break;
    if (last.text.length > median * 0.7) break;
    const prevText = prev.text.trim();
    const lastText = last.text.trim();
    const joined = `${prevText}\n\n${lastText}`;
    if (joined.length > opts.hardMaxChars) break;
    const shift = prevText.length + 2;
    const marks = [
      ...(prev.chapterMarks ?? []),
      ...(last.chapterMarks ?? []).map((mark) => ({
        ...mark,
        charOffset: mark.charOffset + shift,
      })),
    ];
    packed = [
      ...packed.slice(0, -2),
      {
        ...prev,
        text: joined,
        charEnd: prev.charStart + joined.length,
        ...(marks.length > 0 ? { chapterMarks: marks } : {}),
      },
    ];
  }
  if (packed.length === sections.length) return sections;
  return reindexPacked(packed);
}
