/**
 * Anchored OpenRouter chapter detection.
 *
 * The model never returns a timestamp. It receives a compact packet per
 * section (section index, measured character range, opening snippet, and a
 * few heading-shaped lines) and returns `{ title, sectionIndex, matchQuote,
 * kind }`. Every anchor is then located deterministically inside its section
 * text and timed from measured section audio (`sectionStartsFromDurations`
 * with crossfade/join overlap accounting, or a stored section clock).
 *
 * The result is a derived overlay: existing EPUB/outline/ID3 chapters are
 * untouched and remain the fallback when the key is unset or a request fails.
 */

import { buildFoldedCache, locateOpeningWords, type FoldedText } from "@/lib/chapter-locate";
import { isCatalogingLine } from "@/lib/front-matter";
import { headingOffsetSeconds } from "@/lib/player/heading-placement";
import { mapPool } from "@/lib/async-pool";
import {
  isBareRomanHeading,
  isContentsEntryLine,
  isLayoutHeadingLine,
  isSpeakableHeading,
} from "@/lib/tts/speakable-text";
import {
  CROSSFADE_MS_DEFAULT,
  resolveJoinFadeMs,
} from "@/lib/tts/crossfade-audio";
import type { SectionJoinKind } from "@/lib/tts/types";

export const CHAPTER_ANCHOR_KINDS = [
  "chapter",
  "part",
  "subchapter",
  "prologue",
  "interlude",
  "epilogue",
  "contents",
  "copyright",
  "running_header",
  "page_number",
  "index",
  "footnote",
  "noise",
  "other",
] as const;

export type ChapterAnchorKind = (typeof CHAPTER_ANCHOR_KINDS)[number];

const ACCEPTED_KINDS = new Set<ChapterAnchorKind>([
  "chapter",
  "part",
  "subchapter",
  "prologue",
  "interlude",
  "epilogue",
]);

const NOISE_KINDS = new Set<ChapterAnchorKind>([
  "contents",
  "copyright",
  "running_header",
  "page_number",
  "index",
  "footnote",
  "noise",
  "other",
]);

const DEFAULT_MODEL = "qwen/qwen4-35b-a3b";
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RETRY_DELAY_MS = 1_500;
const DEFAULT_MAX_PACKET_CHARS = 18_000;
export const CHAPTER_ANCHOR_MAX_TITLE_CHARS = 120;
export const CHAPTER_ANCHOR_MAX_QUOTE_CHARS = 500;
export const CHAPTER_ANCHOR_MAX_ANCHORS = 400;
const SNIPPET_CHARS = 320;
const MAX_HEADING_LINES = 6;
const DEDUPE_SAME_SPOT_CHARS = 120;
const DEDUPE_SAME_TITLE_CHARS = 5_000;

export interface ChapterAnchor {
  title: string;
  sectionIndex: number;
  matchQuote: string;
  kind: ChapterAnchorKind;
}

export interface AnchorSection {
  index: number;
  charStart: number;
  charEnd: number;
  text: string;
}

export interface SectionPacket {
  sectionIndex: number;
  charStart: number;
  charEnd: number;
  snippet: string;
  headings?: string[];
}

export interface ResolvedChapterAnchor extends ChapterAnchor {
  kind: ChapterAnchorKind;
  charOffset: number;
  charStart: number;
  sectionChars: number;
  sectionText?: string;
}

export interface AnchorClockSection {
  index: number;
  charStart: number;
  charEnd: number;
  text?: string;
}

export interface AnchorClock {
  sectionStarts: number[];
  totalSeconds: number;
  sections?: AnchorClockSection[];
}

/** A measured spoken-heading timestamp (QA / ASR alignment), used as an optional snap. */
export interface AnchorAlignmentPoint {
  sectionIndex: number;
  charOffset: number;
  atSeconds: number;
}

export interface TimedChapterAnchor {
  title: string;
  kind: ChapterAnchorKind;
  sectionIndex: number;
  charOffset: number;
  charStart: number;
  startSeconds: number;
  endSeconds: number;
  startFraction: number;
  level: number;
}

export interface TimedChapter {
  index: number;
  title: string;
  startFraction: number;
  startSeconds: number;
  endSeconds: number;
  level?: number;
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function normalizeAnchorTitle(value: string): string {
  return collapseWhitespace(value).toLowerCase().replace(/[.!?…\s]+$/u, "");
}

/** Collapse a section body to a compact opening snippet for the packet. */
export function openingSnippet(text: string, maxChars = SNIPPET_CHARS): string {
  return collapseWhitespace(text).slice(0, maxChars).trim();
}

/**
 * Short heading-shaped lines inside a section. The opening snippet alone can
 * miss a chapter heading that sits deep in a long section; these lines give
 * the model a compact hint without sending the whole body.
 */
export function headingCandidates(text: string, max = MAX_HEADING_LINES): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = collapseWhitespace(raw);
    if (!line || line.length > 90) continue;
    const bareOrdinal = isBareRomanHeading(line) || /^\d{1,3}\.?$/.test(line);
    if (
      !bareOrdinal &&
      /[.!?,;:]$/.test(line) &&
      !/^(?:chapter|part|book|volume|prologue|epilogue|interlude)\b/i.test(line)
    ) {
      continue;
    }
    if (isCatalogingLine(line)) continue;
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(line);
    if (out.length >= max) break;
  }
  return out;
}

export function buildSectionPackets(sections: AnchorSection[]): SectionPacket[] {
  const packets: SectionPacket[] = [];
  for (const section of [...sections].sort((a, b) => a.index - b.index)) {
    if (!section.text || !section.text.trim()) continue;
    const headings = headingCandidates(section.text);
    packets.push({
      sectionIndex: section.index,
      charStart: section.charStart,
      charEnd: section.charEnd,
      snippet: openingSnippet(section.text),
      ...(headings.length > 0 ? { headings } : {}),
    });
  }
  return packets;
}

function packetChars(packet: SectionPacket): number {
  return (
    packet.snippet.length +
    (packet.headings?.reduce((sum, line) => sum + line.length + 2, 0) ?? 0) +
    80
  );
}

/** Split the packet list so one model request stays compact. */
export function batchSectionPackets(
  packets: SectionPacket[],
  maxChars = DEFAULT_MAX_PACKET_CHARS
): SectionPacket[][] {
  const limit = Number.isFinite(maxChars) && maxChars > 500 ? Math.floor(maxChars) : DEFAULT_MAX_PACKET_CHARS;
  const batches: SectionPacket[][] = [];
  let current: SectionPacket[] = [];
  let size = 0;
  for (const packet of packets) {
    const cost = packetChars(packet);
    if (current.length > 0 && size + cost > limit) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(packet);
    size += cost;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export function chapterAnchorSchema(): Record<string, unknown> {
  return {
    type: "json_schema",
    json_schema: {
      name: "chapter_anchors",
      strict: true,
      schema: {
        type: "object",
        properties: {
          chapters: {
            type: "array",
            items: {
              type: "object",
              properties: {
                title: { type: "string" },
                sectionIndex: { type: "integer" },
                matchQuote: { type: "string" },
                kind: { type: "string", enum: [...CHAPTER_ANCHOR_KINDS] },
              },
              required: ["title", "sectionIndex", "matchQuote", "kind"],
              additionalProperties: false,
            },
          },
        },
        required: ["chapters"],
        additionalProperties: false,
      },
    },
  };
}

export function buildChapterAnchorPrompt(
  packets: SectionPacket[],
  totalSections: number
): string {
  return [
    "You identify chapter starts in an audiobook from compact section packets.",
    "Each packet has sectionIndex, its character range, the opening snippet, and optional heading-shaped lines.",
    "Reply with JSON only: {\"chapters\":[{\"title\":\"...\",\"sectionIndex\":0,\"matchQuote\":\"...\",\"kind\":\"chapter\"}]} in reading order.",
    "sectionIndex is the packet's sectionIndex where the chapter starts.",
    "matchQuote is a verbatim 3-12 word quote from that section's opening snippet or one of its heading lines. Copy it exactly; it is anchored by string match, not by any timestamp. Never guess timestamps or return them.",
    "kind is one of: chapter, part, subchapter, prologue, interlude, epilogue, contents, copyright, running_header, page_number, index, footnote, noise, other.",
    "List real chapter and part starts only. A contents page, copyright page, running header, page number, index, or footnote is noise: either omit it or label it with its noise kind.",
    "Do not invent titles that are not printed in the book. If a book has no chapter markers, return {\"chapters\":[]}.",
    `There are ${totalSections} sections in total.`,
    "Packets:",
    JSON.stringify({ sections: packets }),
  ].join("\n");
}

export interface ChapterAnchorConfig {
  apiKey: string;
  model: string;
  baseUrl: string;
  timeoutMs: number;
  retryDelayMs: number;
  maxPacketChars: number;
}

function readOpenRouterKey(env: NodeJS.ProcessEnv): string {
  return (env.OPENROUTER_API_KEY || env.OPEN_ROUTER_API_KEY || "").trim();
}

/**
 * Configuration for the overlay detector, or null when it must not run:
 * no key, explicit opt-out, or `OPENROUTER_API_KEY` unset.
 */
export function chapterAnchorConfig(
  env: NodeJS.ProcessEnv = process.env
): ChapterAnchorConfig | null {
  const raw = env.CHAPTER_ANCHOR_ENABLED?.trim().toLowerCase();
  if (raw === "0" || raw === "false" || raw === "no") return null;
  const apiKey = readOpenRouterKey(env);
  if (!apiKey) return null;
  const timeoutRaw = Number(env.CHAPTER_ANCHOR_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(timeoutRaw) && timeoutRaw >= 500 && timeoutRaw <= 120_000
      ? Math.floor(timeoutRaw)
      : DEFAULT_TIMEOUT_MS;
  const retryRaw = Number(env.CHAPTER_ANCHOR_RETRY_MS);
  const retryDelayMs =
    Number.isFinite(retryRaw) && retryRaw >= 0 && retryRaw <= 30_000
      ? Math.floor(retryRaw)
      : DEFAULT_RETRY_DELAY_MS;
  const packetRaw = Number(env.CHAPTER_ANCHOR_PACKET_CHARS);
  const maxPacketChars =
    Number.isFinite(packetRaw) && packetRaw >= 1_000 && packetRaw <= 80_000
      ? Math.floor(packetRaw)
      : DEFAULT_MAX_PACKET_CHARS;
  const baseUrl = (env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1")
    .replace(/\/+$/, "");
  return {
    apiKey,
    model: env.CHAPTER_ANCHOR_MODEL?.trim() || DEFAULT_MODEL,
    baseUrl,
    timeoutMs,
    retryDelayMs,
    maxPacketChars,
  };
}

/**
 * Validate one model row. Noise kinds, page numbers, cataloging lines and
 * contents entries are dropped before any text is searched.
 */
export function sanitizeAnchorRow(row: unknown): ChapterAnchor | null {
  if (!row || typeof row !== "object") return null;
  const record = row as Record<string, unknown>;
  const rawTitle = typeof record.title === "string" ? collapseWhitespace(record.title) : "";
  const title = rawTitle.slice(0, CHAPTER_ANCHOR_MAX_TITLE_CHARS).trim();
  const bareOrdinal = isBareRomanHeading(title) || /^\d{1,3}\.?$/.test(title) || title === "I" || title === "I.";
  if (title.length < 2 && !bareOrdinal) return null;
  if (!bareOrdinal && /^[\d\s.,:;()\-–—]+$/.test(title)) return null;
  if (/^(?:table of )?contents\.?$/i.test(title)) return null;
  if (isCatalogingLine(title) || isContentsEntryLine(title)) return null;

  const rawKind =
    typeof record.kind === "string" ? record.kind.trim().toLowerCase() : "";
  const kind = (CHAPTER_ANCHOR_KINDS as readonly string[]).includes(rawKind)
    ? (rawKind as ChapterAnchorKind)
    : "other";
  if (NOISE_KINDS.has(kind) || !ACCEPTED_KINDS.has(kind)) return null;

  const sectionIndex = Number(record.sectionIndex);
  if (!Number.isInteger(sectionIndex) || sectionIndex < 0) return null;

  const matchQuote = collapseWhitespace(
    typeof record.matchQuote === "string" ? record.matchQuote : ""
  ).slice(0, CHAPTER_ANCHOR_MAX_QUOTE_CHARS);
  if (matchQuote.length < 3) return null;

  return { title, sectionIndex, matchQuote, kind };
}

export function isNoiseAnchorKind(kind: string): boolean {
  return NOISE_KINDS.has(kind as ChapterAnchorKind) || !ACCEPTED_KINDS.has(kind as ChapterAnchorKind);
}

/** Short ordinals match the whole heading. A longer title may sit inside it. */
function headingTitleMatches(heading: string, want: string): boolean {
  if (!want) return false;
  if (heading === want) return true;
  if (want.length < 4) return false;
  return (
    heading.startsWith(`${want} `) ||
    heading.endsWith(` ${want}`) ||
    heading.includes(` ${want} `) ||
    heading.endsWith(`. ${want}`) ||
    heading.includes(`. ${want}`)
  );
}

function headingLine(line: string): boolean {
  const t = line.replace(/\s+/g, " ").trim();
  if (!t || t.length > 120) return false;
  if (isBareRomanHeading(t) || /^\d{1,3}\.?$/.test(t)) return true;
  return isSpeakableHeading(t) || isLayoutHeadingLine(t);
}

function lineBounds(text: string, offset: number): { start: number; line: string } {
  const at = Math.max(0, Math.min(text.length, offset));
  const start = text.lastIndexOf("\n", Math.max(0, at - 1)) + 1;
  const end = text.indexOf("\n", at);
  return { start, line: text.slice(start, end < 0 ? text.length : end).trim() };
}

/**
 * An anchor belongs on a heading line. A quote that lands in a body sentence
 * is moved to the heading that carries the same title, or dropped.
 * The heading line itself is the title, so a chapter prefix stays.
 */
function snapAnchorToHeading(
  text: string,
  title: string,
  quote: string,
  offset: number
): { offset: number; title: string } | null {
  const want = normalizeAnchorTitle(title);
  const quoted = normalizeAnchorTitle(quote);
  if (offset >= 0) {
    const at = lineBounds(text, offset);
    const key = normalizeAnchorTitle(at.line);
    // The quote may be the heading itself even when the model shortened the title.
    // A body quote does not get to rename the anchor onto a different heading.
    if (
      headingLine(at.line) &&
      (headingTitleMatches(key, want) || (quoted.length > 0 && headingTitleMatches(key, quoted)))
    ) {
      return { offset: at.start, title: at.line.slice(0, CHAPTER_ANCHOR_MAX_TITLE_CHARS) };
    }
  }
  let cursor = 0;
  for (const raw of text.split(/\n/)) {
    const start = text.indexOf(raw, cursor);
    cursor = start + raw.length + 1;
    const line = raw.replace(/\s+/g, " ").trim();
    if (!headingLine(line)) continue;
    const key = normalizeAnchorTitle(line);
    if (headingTitleMatches(key, want)) {
      const lead = raw.search(/\S/);
      return {
        offset: start + (lead < 0 ? 0 : lead),
        title: line.slice(0, CHAPTER_ANCHOR_MAX_TITLE_CHARS),
      };
    }
  }
  return null;
}

/**
 * Locate every anchor inside its own section, filter noise, deduplicate the
 * same chapter reported twice and keep a strictly increasing order.
 */
export function resolveChapterAnchors(
  rows: readonly unknown[],
  sections: readonly AnchorSection[]
): ResolvedChapterAnchor[] {
  const byIndex = new Map<number, AnchorSection>();
  for (const section of sections) byIndex.set(section.index, section);
  const caches = new Map<number, FoldedText>();
  const cacheFor = (section: AnchorSection): FoldedText => {
    let cache = caches.get(section.index);
    if (!cache) {
      cache = buildFoldedCache(section.text);
      caches.set(section.index, cache);
    }
    return cache;
  };

  const located: ResolvedChapterAnchor[] = [];
  for (const row of rows) {
    const anchor = sanitizeAnchorRow(row);
    if (!anchor) continue;
    const section = byIndex.get(anchor.sectionIndex);
    if (!section || !section.text) continue;
    let offset = locateOpeningWords(
      section.text,
      anchor.matchQuote,
      0,
      cacheFor(section)
    );
    if (offset < 0) {
      // Some providers trim or re-punctuate a quote. Retry with the title
      // only when the title itself is distinctive enough to anchor.
      if (anchor.title.length >= 4 || isBareRomanHeading(anchor.title) || /^\d{1,3}\.?$/.test(anchor.title)) {
        offset = locateOpeningWords(section.text, anchor.title, 0, cacheFor(section));
      }
    }
    const snapped = snapAnchorToHeading(section.text, anchor.title, anchor.matchQuote, offset);
    if (!snapped) continue;
    const clamped = Math.max(0, Math.min(section.text.length, snapped.offset));
    located.push({
      ...anchor,
      title: snapped.title,
      charOffset: clamped,
      charStart: section.charStart + clamped,
      sectionChars: Math.max(1, section.text.length),
      sectionText: section.text,
    });
  }

  located.sort(
    (a, b) =>
      a.charStart - b.charStart ||
      a.sectionIndex - b.sectionIndex ||
      a.title.localeCompare(b.title)
  );

  const kept: ResolvedChapterAnchor[] = [];
  const lastTitleAt = new Map<string, number>();
  for (const entry of located) {
    if (kept.length >= CHAPTER_ANCHOR_MAX_ANCHORS) break;
    const last = kept[kept.length - 1];
    if (last && entry.charStart <= last.charStart) continue;
    // Two marks for the same heading in one section (or the same title
    // repeated close by from overlapping packets) are one chapter. Distinct
    // titles that sit close together are real chapters and both stay.
    if (
      last &&
      last.sectionIndex === entry.sectionIndex &&
      entry.charStart - last.charStart < DEDUPE_SAME_SPOT_CHARS &&
      normalizeAnchorTitle(entry.title) === normalizeAnchorTitle(last.title)
    ) {
      continue;
    }
    const titleKey = normalizeAnchorTitle(entry.title);
    const priorTitleAt = lastTitleAt.get(titleKey);
    if (priorTitleAt != null && entry.charStart - priorTitleAt < DEDUPE_SAME_TITLE_CHARS) {
      continue;
    }
    kept.push(entry);
    lastTitleAt.set(titleKey, entry.charStart);
  }
  return kept;
}

// ── Deterministic timestamp math ──────────────────────────────────────────

export interface SectionDurationJoinOptions {
  /** Join kind per section index; the join into section `i` is `joinKinds[i]`. */
  joinKinds?: Array<SectionJoinKind | undefined>;
  crossfadeMs?: number;
  /** Measured total of the joined file. When set, starts are scaled to end there. */
  totalSeconds?: number;
}

export interface SectionStartsFromDurations {
  sectionStarts: number[];
  totalSeconds: number;
  /** Crossfade overlap trimmed at each join, in seconds. */
  overlaps: number[];
}

/**
 * Section starts from measured per-section audio durations, subtracting the
 * equal-power crossfade overlap at every join. Mirrors the concat join math:
 * a mid-paragraph join uses the micro fade, every other join the clamped
 * crossfade. When `totalSeconds` is known, the timeline is linearly scaled so
 * the last section ends on the measured file.
 */
export function sectionStartsFromDurations(
  durations: readonly number[],
  opts: SectionDurationJoinOptions = {}
): SectionStartsFromDurations {
  const safe = durations.map((value) =>
    Number.isFinite(value) && value > 0 ? value : 0
  );
  const crossfadeMs =
    typeof opts.crossfadeMs === "number" && Number.isFinite(opts.crossfadeMs)
      ? opts.crossfadeMs
      : CROSSFADE_MS_DEFAULT;
  const overlaps: number[] = [];
  const starts: number[] = [];
  let cursor = 0;
  for (let i = 0; i < safe.length; i++) {
    if (i === 0) {
      starts.push(0);
      overlaps.push(0);
      cursor = safe[0]!;
      continue;
    }
    const fade = resolveJoinFadeMs(opts.joinKinds?.[i], crossfadeMs);
    const fadeSec = fade.ms > 0 ? fade.ms / 1000 : 0;
    const overlap = Math.min(fadeSec, safe[i - 1]!, safe[i]!);
    overlaps.push(overlap);
    const start = Math.max(starts[i - 1]!, starts[i - 1]! + safe[i - 1]! - overlap);
    starts.push(start);
    cursor = start + safe[i]!;
  }
  const naturalTotal = safe.length > 0 ? cursor : 0;
  const measured =
    typeof opts.totalSeconds === "number" &&
    Number.isFinite(opts.totalSeconds) &&
    opts.totalSeconds > 0
      ? opts.totalSeconds
      : 0;
  if (measured > 0 && naturalTotal > 0) {
    const scale = measured / naturalTotal;
    return {
      sectionStarts: starts.map((start) => start * scale),
      totalSeconds: measured,
      overlaps: overlaps.map((overlap) => overlap * scale),
    };
  }
  return { sectionStarts: starts, totalSeconds: naturalTotal, overlaps };
}

function sectionTextFor(clock: AnchorClock, sectionIndex: number): string | undefined {
  const match = clock.sections?.find((section) => section.index === sectionIndex);
  return match?.text;
}

function sectionCharsFor(clock: AnchorClock, sectionIndex: number): number {
  const match = clock.sections?.find((section) => section.index === sectionIndex);
  if (!match) return 0;
  if (typeof match.text === "string" && match.text.length > 0) return match.text.length;
  return Math.max(0, match.charEnd - match.charStart);
}

/**
 * Deterministic seconds within one section for a character offset. Uses the
 * shared speakable-heading placement (pause cues, paragraph snap) when the
 * section text is on the clock; otherwise a proportional estimate.
 */
export function withinSectionSeconds(anchor: ResolvedChapterAnchor, clock: AnchorClock): number {
  const start = clock.sectionStarts[anchor.sectionIndex];
  if (typeof start !== "number" || !Number.isFinite(start)) return 0;
  const next = clock.sectionStarts[anchor.sectionIndex + 1];
  const end =
    typeof next === "number" && Number.isFinite(next) ? next : clock.totalSeconds;
  const duration = Math.max(0, end - start);
  if (!(duration > 0)) return 0;
  const text = sectionTextFor(clock, anchor.sectionIndex) ?? anchor.sectionText;
  if (text && text.length > 0) {
    return headingOffsetSeconds(text, anchor.charOffset, duration);
  }
  const chars = sectionCharsFor(clock, anchor.sectionIndex) || anchor.sectionChars;
  if (!(chars > 0)) return 0;
  return (Math.max(0, Math.min(chars, anchor.charOffset)) / chars) * duration;
}

export interface ResolveAnchorTimesOptions {
  /**
   * Measured heading timestamps (from QA / ASR alignment). An anchor whose
   * quote offset lands within `alignmentToleranceChars` of a measured point,
   * and whose estimated time is within `alignmentWindowSeconds`, snaps to it.
   */
  alignment?: readonly AnchorAlignmentPoint[];
  alignmentToleranceChars?: number;
  alignmentWindowSeconds?: number;
}

function roundSeconds(value: number): number {
  return Math.round(Math.max(0, value) * 1000) / 1000;
}

function roundFraction(value: number): number {
  return Math.round(Math.min(1, Math.max(0, value)) * 10000) / 10000;
}

export function resolveAnchorTimes(
  anchors: readonly ResolvedChapterAnchor[],
  clock: AnchorClock,
  opts: ResolveAnchorTimesOptions = {}
): TimedChapterAnchor[] {
  if (!(clock.totalSeconds > 0) || anchors.length === 0) return [];
  const tolerance =
    typeof opts.alignmentToleranceChars === "number" &&
    Number.isFinite(opts.alignmentToleranceChars)
      ? Math.max(0, opts.alignmentToleranceChars)
      : 80;
  const windowSec =
    typeof opts.alignmentWindowSeconds === "number" &&
    Number.isFinite(opts.alignmentWindowSeconds)
      ? Math.max(0, opts.alignmentWindowSeconds)
      : 20;
  const hasPart = anchors.some((anchor) => anchor.kind === "part");
  const levelFor = (kind: ChapterAnchorKind): number => {
    if (kind === "part") return 1;
    if (kind === "subchapter") return hasPart ? 3 : 2;
    return hasPart ? 2 : 1;
  };
  const timed: TimedChapterAnchor[] = [];
  let lastStart = -Infinity;
  for (const anchor of [...anchors].sort((a, b) => a.charStart - b.charStart)) {
    const sectionStart = clock.sectionStarts[anchor.sectionIndex];
    if (typeof sectionStart !== "number" || !Number.isFinite(sectionStart)) continue;
    let seconds = sectionStart + withinSectionSeconds(anchor, clock);
    if (opts.alignment?.length) {
      let best: AnchorAlignmentPoint | null = null;
      let bestDelta = Infinity;
      for (const point of opts.alignment) {
        if (point.sectionIndex !== anchor.sectionIndex) continue;
        if (!Number.isFinite(point.atSeconds)) continue;
        const charDelta = Math.abs(point.charOffset - anchor.charOffset);
        if (charDelta > tolerance) continue;
        const timeDelta = Math.abs(point.atSeconds - seconds);
        if (timeDelta > windowSec) continue;
        if (charDelta < bestDelta) {
          best = point;
          bestDelta = charDelta;
        }
      }
      if (best) seconds = best.atSeconds;
    }
    seconds = Math.max(0, Math.min(clock.totalSeconds, seconds));
    if (!(seconds > lastStart)) continue;
    lastStart = seconds;
    timed.push({
      title: anchor.title,
      kind: anchor.kind,
      sectionIndex: anchor.sectionIndex,
      charOffset: anchor.charOffset,
      charStart: anchor.charStart,
      startSeconds: roundSeconds(seconds),
      endSeconds: roundSeconds(clock.totalSeconds),
      startFraction: roundFraction(seconds / clock.totalSeconds),
      level: levelFor(anchor.kind),
    });
  }
  for (let i = 0; i < timed.length; i++) {
    const next = timed[i + 1];
    timed[i] = {
      ...timed[i]!,
      endSeconds: roundSeconds(next ? next.startSeconds : clock.totalSeconds),
    };
  }
  return timed;
}

/** Shape timed anchors as the player's stored chapter rows. */
export function anchorsToPlaybackChapters(
  timed: readonly TimedChapterAnchor[]
): TimedChapter[] {
  return timed.map((anchor, index) => ({
    index,
    title: anchor.title,
    startFraction: anchor.startFraction,
    startSeconds: anchor.startSeconds,
    endSeconds: anchor.endSeconds,
    level: anchor.level,
  }));
}

// ── Model call ────────────────────────────────────────────────────────────

function unwrapJson(raw: string): unknown {
  let text = raw.trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) text = fenced[1].trim();
  if (text.startsWith("[")) {
    const end = text.lastIndexOf("]");
    if (end > 0) return JSON.parse(text.slice(0, end + 1));
  }
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1));
  return JSON.parse(text);
}

export function parseAnchorResponse(content: string): ChapterAnchor[] | null {
  let parsed: unknown;
  try {
    parsed = unwrapJson(content);
  } catch {
    return null;
  }
  const rows = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object"
      ? (parsed as { chapters?: unknown }).chapters
      : null;
  if (!Array.isArray(rows)) return null;
  const out: ChapterAnchor[] = [];
  for (const row of rows) {
    const clean = sanitizeAnchorRow(row);
    if (clean) out.push(clean);
  }
  return out;
}

function messageContent(body: unknown): string | null {
  const choices = (body as { choices?: Array<{ message?: { content?: unknown } }> })
    ?.choices;
  const content = choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const joined = content
      .map((part) =>
        part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : ""
      )
      .join("");
    return joined || null;
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type FetchLike = typeof fetch;

async function fetchWithTimeout(
  fetchFn: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("chapter anchor request timed out")), timeoutMs);
  });
  try {
    return await Promise.race([
      fetchFn(url, {
        ...init,
        signal:
          typeof AbortSignal?.timeout === "function"
            ? AbortSignal.timeout(timeoutMs)
            : undefined,
      }),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function requestAnchorBatch(opts: {
  config: ChapterAnchorConfig;
  prompt: string;
  fetchFn: FetchLike;
  referer: string;
}): Promise<ChapterAnchor[] | null> {
  const { config, prompt, fetchFn, referer } = opts;
  const url = `${config.baseUrl}/chat/completions`;
  const attempt = async (responseFormat: Record<string, unknown>): Promise<Response> =>
    fetchWithTimeout(
      fetchFn,
      url,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          "Content-Type": "application/json",
          "HTTP-Referer": referer,
          "X-Title": "Echomancer chapter anchors",
        },
        body: JSON.stringify({
          model: config.model,
          temperature: 0,
          messages: [
            {
              role: "system",
              content:
                "You list chapter anchors for an audiobook. Reply with structured JSON only; never guess timestamps.",
            },
            { role: "user", content: prompt },
          ],
          provider: { require_parameters: true },
          response_format: responseFormat,
        }),
      },
      config.timeoutMs
    );

  let response: Response | null = null;
  let format: Record<string, unknown> = chapterAnchorSchema();
  try {
    response = await attempt(format);
    if (response.status === 400) {
      // A model without strict json_schema support may still accept basic JSON mode.
      format = { type: "json_object" };
      response = await attempt(format);
    }
    if (!response.ok && (response.status === 429 || response.status >= 500)) {
      await sleep(config.retryDelayMs);
      response = await attempt(format);
    }
  } catch {
    try {
      await sleep(config.retryDelayMs);
      response = await attempt(format);
    } catch {
      return null;
    }
  }
  if (!response || !response.ok) return null;
  try {
    const body = (await response.json()) as unknown;
    const content = messageContent(body);
    if (!content) return null;
    return parseAnchorResponse(content);
  } catch {
    return null;
  }
}

export interface DetectChapterAnchorsOptions {
  env?: NodeJS.ProcessEnv;
  fetch?: FetchLike;
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  retryDelayMs?: number;
  maxPacketChars?: number;
  /** Tests may opt in; production runs whenever a key is configured. */
  allowInVitest?: boolean;
  log?: (message: string) => void;
}

export interface DetectedChapterAnchors {
  model: string;
  anchors: ChapterAnchor[];
  resolved: ResolvedChapterAnchor[];
}

/**
 * Detect anchored chapter starts through OpenRouter. Returns null when the
 * feature is off, the key is unset, the request fails, or nothing usable is
 * returned so the caller keeps its existing chapter list.
 */
export async function detectChapterAnchors(
  sections: readonly AnchorSection[],
  opts: DetectChapterAnchorsOptions = {}
): Promise<DetectedChapterAnchors | null> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? (() => {});
  const config = chapterAnchorConfig(env);
  if (!config) {
    log("chapter anchors skipped: no OpenRouter key or anchors disabled");
    return null;
  }
  const fetchFn = opts.fetch;
  const vitest = Boolean(env.VITEST || process.env.VITEST);
  if (vitest && !opts.allowInVitest && !fetchFn) {
    log("chapter anchors skipped: vitest without an injected fetch");
    return null;
  }
  const effective: ChapterAnchorConfig = {
    ...config,
    ...(opts.apiKey?.trim() ? { apiKey: opts.apiKey.trim() } : {}),
    ...(opts.model?.trim() ? { model: opts.model.trim() } : {}),
    ...(typeof opts.timeoutMs === "number" && opts.timeoutMs > 0
      ? { timeoutMs: Math.floor(opts.timeoutMs) }
      : {}),
    ...(typeof opts.retryDelayMs === "number" && opts.retryDelayMs >= 0
      ? { retryDelayMs: Math.floor(opts.retryDelayMs) }
      : {}),
    ...(typeof opts.maxPacketChars === "number" && opts.maxPacketChars > 500
      ? { maxPacketChars: Math.floor(opts.maxPacketChars) }
      : {}),
  };
  const callerFetch = fetchFn ?? (typeof fetch === "function" ? fetch : null);
  if (!callerFetch) {
    log("chapter anchors skipped: fetch is unavailable");
    return null;
  }

  const ordered = [...sections]
    .filter((section) => typeof section.text === "string" && section.text.trim().length > 0)
    .sort((a, b) => a.index - b.index);
  if (ordered.length === 0) {
    log("chapter anchors skipped: no section text");
    return null;
  }
  const packets = buildSectionPackets(ordered);
  if (packets.length === 0) {
    log("chapter anchors skipped: no packets");
    return null;
  }
  const batches = batchSectionPackets(packets, effective.maxPacketChars);
  const referer = env.NEXT_PUBLIC_APP_URL || "https://echomancer.xyz";

  // Batches are independent. Running them together keeps a long book inside
  // one overlay pass instead of summing every request's latency.
  const results = await mapPool(batches, 4, async (batch) => {
    const prompt = buildChapterAnchorPrompt(batch, ordered.length);
    return requestAnchorBatch({
      config: effective,
      prompt,
      fetchFn: callerFetch,
      referer,
    });
  });
  // A failed batch means that part of the book went unseen. Writing an
  // overlay from the remaining batches would silently drop chapters, so
  // the whole overlay falls back to the existing stored chapters instead.
  if (results.some((result) => result === null)) {
    log("chapter anchors skipped: a packet batch failed");
    return null;
  }
  const rows: ChapterAnchor[] = results.flatMap((result) => result ?? []);
  const resolved = resolveChapterAnchors(rows, ordered);
  if (resolved.length === 0) {
    log("chapter anchors skipped: no heading-line anchors");
    return null;
  }
  return {
    model: effective.model,
    anchors: resolved.map((anchor) => ({
      title: anchor.title,
      sectionIndex: anchor.sectionIndex,
      matchQuote: anchor.matchQuote,
      kind: anchor.kind,
    })),
    resolved,
  };
}
