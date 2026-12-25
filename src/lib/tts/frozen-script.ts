/**
 * Freeze the take-home script once, then reuse it on every later tick.
 *
 * Re-running `toSpeakableText` + `splitTextForTts` on each claim can desync
 * stored `sections/NNNN.mp3` from the in-memory index. The first claim writes
 * `speakable.txt` and `sections.json` under the job prefix; later ticks load
 * those objects and synthesize `sections[i].text`.
 *
 * Fish / clone / Edge / Google Whole-book jobs freeze the cleaned speakable
 * before `packSpeakableSections`. Google Whole-book then packs against UTF-8 bytes
 * of the final SSML (`packProvider: "google"`), not raw speakable char count.
 */

import { downloadFile, fileExists, uploadFile } from "@/lib/storage";
import { queryOne } from "@/lib/turso";
import {
  chapterMatchList,
  resolveChapters,
  type BookChapter,
  type ChapterTitleHint,
  type ChaptersDocument,
  restoreProtectedHeadingBreaks,
} from "@/lib/book-chapters";
import { readUploadChapters } from "@/lib/uploads/chapters-store";
import { FISH_ACCOUNT_CONCURRENCY } from "@/lib/tts/fish-slots";
import {
  FIRST_SECTION_CHARS,
  FISH_HARD_MAX_CHARS,
  edgeGoogleTakehomeTargetChars,
  evenTakehomeTargetChars,
  isKokoroCpuProvider,
  kokoroCpuSectionPlan,
} from "@/lib/tts/section-size";
import { stripNarrationFrontMatter } from "@/lib/tts/front-matter";
import {
  absorbSmallFanoutRemainder,
  packSpeakableSections,
  packSpeakableSectionsYielding,
} from "@/lib/tts/split-text";
import {
  anchorChapterTreeYielding,
  playbackChaptersFromSections,
  playbackTreeFromCharStarts,
} from "@/lib/player/playback-chapters";
import { deterministicCleanText } from "@/lib/tts/deterministic-clean";
import { toSpeakableText } from "@/lib/tts/speakable-text";
import {
  GOOGLE_SSML_HARD_MAX_BYTES,
  googleSynthesisSsmlUtf8Bytes,
} from "@/lib/tts/ssml-pauses";
import type { FrozenSection } from "@/lib/tts/types";

import { hasValidChapterStructure } from "@/lib/tts/chapter-choice";

export const FROZEN_SPEAKABLE_NAME = "speakable.txt";
export const FROZEN_SECTIONS_NAME = "sections.json";
export const PLAYBACK_CHAPTERS_NAME = "playback-chapters.json";
export const SECTION_STARTS_NAME = "section-starts.json";

export type FrozenScript = {
  speakable: string;
  sections: FrozenSection[];
  rebuilt: boolean;
  /** Present when persist was deferred so Section 0 can start first. */
  persist?: Promise<void>;
  /**
   * Set when a deferred persist fails. The persist promise itself resolves
   * so a rejection cannot go unhandled before the tick awaits it.
   */
  persistError?: () => unknown;
  /**
   * Opening pack only. Resolves to the full script once the rest is packed
   * and stored. Absent when this return is already the whole book.
   */
  finishPack?: Promise<FrozenScript>;
  /** How many opening sections were returned before the rest finished packing. */
  openingCount?: number;
};

/** Opening sections packed and dispatched before the rest of a long book. */
export const OPENING_PACK_SECTIONS = 8;

/** Held by tests so section 0 can be observed before the rest of the pack finishes. */
let finishPackGateForTests: Promise<void> | null = null;

export function setFinishPackGateForTests(gate: Promise<void> | null): void {
  finishPackGateForTests = gate;
}

export type BuildFrozenScriptInput = {
  rawText?: string;
  maxChars: number;
  hardMaxChars?: number;
  firstSectionMaxChars?: number;
  fillFirstSection?: boolean;
  /** Clone section 1. Steady sections stay on `maxChars`. */
  secondSectionMaxChars?: number;
  /** Clone section 2. Section 3 onward stays on `maxChars`. */
  thirdSectionMaxChars?: number;
  /** Tighten section 1 once section 0 has closed on a sentence. */
  fitSecondSection?: (openingChars: number) => number;
  /** Tighten section 2 once section 0 and section 1 have closed. */
  fitThirdSection?: (openingChars: number, secondChars: number) => number;
  /**
   * Cap every section after the opening from the sections already closed.
   * The clone ramp stays under 2,000 characters until that row fits the
   * 2× buffer. When set, this wins over the fixed second and third caps.
   */
  fitNextSection?: (priorChars: number[]) => number;
  /**
   * How much an open section must hold before a heading opens a new one.
   * Defaults to `MIN_SECTION_CHARS` (1,500) inside the packer.
   */
  minSectionChars?: number;
  /**
   * Take-home Fish / clone: even-pack so `fanout` workers
   * get similar-sized slices. Section 0 still uses the fast first-section cap.
   */
  evenFanout?: number;
  normalizeTitles?: boolean;
  /**
   * Whole-book Google packs against UTF-8 bytes of the final SSML.
   * Fish / Edge omit this and keep char-count packing.
   */
  packProvider?: string;
  /** `pdfs/<uploadId>/content.txt`, so a cleaned copy can be reused. */
  pdfStoragePath?: string | null;
  /** Already-downloaded `chapters.json`, so freeze does not fetch it again. */
  chaptersDoc?: ChaptersDocument | null;
  /**
   * Return as soon as the script is packed. The caller starts Section 0
   * and awaits `persist` before later claims or the end of the tick.
   */
  deferPersist?: boolean;
  /**
   * Leave the chapter walk unscheduled. The tick starts it after Section 0
   * has been dispatched.
   */
  deferPlaybackChapters?: boolean;
  /**
   * Pack and return the opening sections first. The rest of the book is
   * packed on `finishPack`, with the same section text a full pack writes.
   */
  openingFirst?: boolean;
};

export function frozenScriptPrefix(jobId: string): string {
  return `audiobooks/${jobId}`;
}

export function frozenSpeakablePath(jobId: string): string {
  return `${frozenScriptPrefix(jobId)}/${FROZEN_SPEAKABLE_NAME}`;
}

export function frozenSectionsPath(jobId: string): string {
  return `${frozenScriptPrefix(jobId)}/${FROZEN_SECTIONS_NAME}`;
}

function isFrozenSection(value: unknown): value is FrozenSection {
  if (!value || typeof value !== "object") return false;
  const s = value as FrozenSection;
  return (
    typeof s.index === "number" &&
    typeof s.text === "string" &&
    typeof s.chapterIndex === "number" &&
    typeof s.charStart === "number" &&
    typeof s.charEnd === "number"
  );
}

export function parseFrozenSectionsJson(raw: string): FrozenSection[] | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const sections = parsed.filter(isFrozenSection).sort((a, b) => a.index - b.index);
    if (sections.length !== parsed.length) return null;
    for (let i = 0; i < sections.length; i++) {
      if (sections[i]!.index !== i) return null;
      if (!sections[i]!.text.trim()) return null;
    }
    return sections;
  } catch {
    return null;
  }
}

function resolvePackChars(
  speakable: string,
  input: BuildFrozenScriptInput
): {
  maxChars: number;
  firstSectionMaxChars: number | undefined;
  secondSectionMaxChars: number | undefined;
  thirdSectionMaxChars: number | undefined;
  fitSecondSection: ((openingChars: number) => number) | undefined;
  fitThirdSection: ((openingChars: number, secondChars: number) => number) | undefined;
  fitNextSection: ((priorChars: number[]) => number) | undefined;
  evenFanout: number | undefined;
  minSectionChars: number | undefined;
} {
  if (input.packProvider === "edge" || input.packProvider === "google") {
    return {
      maxChars: edgeGoogleTakehomeTargetChars(speakable.length, input.maxChars),
      firstSectionMaxChars: FIRST_SECTION_CHARS,
      secondSectionMaxChars: undefined,
      thirdSectionMaxChars: undefined,
      fitSecondSection: undefined,
      fitThirdSection: undefined,
      fitNextSection: undefined,
      evenFanout: 8,
      minSectionChars: undefined,
    };
  }
  if (isKokoroCpuProvider(input.packProvider)) {
    // One section is one container call, so the Kokoro CPU voices pack at
    // `KOKORO_CPU_SECTION_CHARS` (700 by default) with a short opening. The
    // request cap stays 2,000; the target is a packing decision.
    const plan = kokoroCpuSectionPlan();
    return {
      maxChars: plan.maxChars,
      firstSectionMaxChars: plan.firstSectionMaxChars,
      secondSectionMaxChars: plan.secondSectionMaxChars,
      thirdSectionMaxChars: plan.thirdSectionMaxChars,
      fitSecondSection: undefined,
      fitThirdSection: undefined,
      fitNextSection: undefined,
      evenFanout: undefined,
      // A heading ends a section once the open one reaches the target, so a
      // short chapter is not swallowed by a 1,500-character floor.
      minSectionChars: plan.maxChars,
    };
  }
  const evenFanout =
    typeof input.evenFanout === "number" &&
    Number.isFinite(input.evenFanout) &&
    input.evenFanout >= 1
      ? Math.floor(input.evenFanout)
      : undefined;
  if (evenFanout) {
    return {
      // Even packing sizes sections from the book length, which is the right
      // shape for parallel Fish workers but must never *raise* a caller's
      // ceiling: a clone book is packed to what one GPU call can render, and
      // ignoring `maxChars` here is what put four 4.2k sections into a book
      // sized for 2k ones (`job 12534aaa`, 2026-11-06).
      maxChars: Math.min(
        input.maxChars,
        evenTakehomeTargetChars(speakable.length, evenFanout)
      ),
      firstSectionMaxChars: FIRST_SECTION_CHARS,
      secondSectionMaxChars: undefined,
      thirdSectionMaxChars: undefined,
      fitSecondSection: undefined,
      fitThirdSection: undefined,
      fitNextSection: undefined,
      evenFanout,
      minSectionChars: undefined,
    };
  }
  return {
    maxChars: input.maxChars,
    firstSectionMaxChars: input.firstSectionMaxChars ?? FIRST_SECTION_CHARS,
    secondSectionMaxChars: input.secondSectionMaxChars,
    thirdSectionMaxChars: input.thirdSectionMaxChars,
    fitSecondSection: input.fitSecondSection,
    fitThirdSection: input.fitThirdSection,
    fitNextSection: input.fitNextSection,
    evenFanout: undefined,
    minSectionChars: input.minSectionChars,
  };
}

function packOptions(
  spoken: string,
  input: BuildFrozenScriptInput,
  chapters?: { match: string; title: string }[]
): {
  spoken: string;
  maxChars: number;
  hardMaxChars: number | undefined;
  google: boolean;
  pack: ReturnType<typeof resolvePackChars>;
  chapters?: { match: string; title: string }[];
} {
  const pack = resolvePackChars(spoken, input);
  const google = input.packProvider === "google";
  const hardMaxChars = google
    ? Math.min(
        input.hardMaxChars ?? GOOGLE_SSML_HARD_MAX_BYTES,
        GOOGLE_SSML_HARD_MAX_BYTES
      )
    : input.hardMaxChars;
  const maxChars = google
    ? Math.min(pack.maxChars, hardMaxChars ?? GOOGLE_SSML_HARD_MAX_BYTES)
    : pack.maxChars;
  return { spoken, maxChars, hardMaxChars, google, pack, chapters };
}

function splitOpts(
  packed: ReturnType<typeof packOptions>,
  input: BuildFrozenScriptInput,
  maxSections?: number
) {
  return {
    hardMaxChars: packed.hardMaxChars,
    firstSectionMaxChars: packed.pack.firstSectionMaxChars,
    fillFirstSection: input.fillFirstSection,
    secondSectionMaxChars: packed.pack.secondSectionMaxChars,
    thirdSectionMaxChars: packed.pack.thirdSectionMaxChars,
    fitSecondSection: packed.pack.fitSecondSection,
    fitThirdSection: packed.pack.fitThirdSection,
    fitNextSection: packed.pack.fitNextSection,
    minSectionChars: packed.pack.minSectionChars,
    measure: packed.google ? googleSynthesisSsmlUtf8Bytes : undefined,
    chapters: packed.chapters,
    ...(maxSections != null ? { maxSections } : {}),
  };
}

function finishPackedSections(
  sections: FrozenSection[],
  input: BuildFrozenScriptInput,
  hardMaxChars: number | undefined
): FrozenSection[] {
  if (input.evenFanout && input.packProvider !== "edge" && input.packProvider !== "google") {
    return absorbSmallFanoutRemainder(sections, {
      fanout: FISH_ACCOUNT_CONCURRENCY,
      hardMaxChars: hardMaxChars ?? FISH_HARD_MAX_CHARS,
    });
  }
  return sections;
}

function packFromSpeakable(
  speakable: string,
  input: BuildFrozenScriptInput,
  chapters?: { match: string; title: string }[],
  maxSections?: number
): FrozenScript {
  const spoken = stripNarrationFrontMatter(speakable);
  const packed = packOptions(spoken, input, chapters);
  let sections = packSpeakableSections(packed.spoken, packed.maxChars, splitOpts(packed, input, maxSections));
  // The remainder fold rewrites the tail. An opening prefix is not the tail.
  if (maxSections == null) {
    sections = finishPackedSections(sections, input, packed.hardMaxChars);
  }
  return {
    speakable: spoken,
    sections,
    rebuilt: true,
  };
}

async function packFromSpeakableYielding(
  speakable: string,
  input: BuildFrozenScriptInput,
  chapters?: { match: string; title: string }[]
): Promise<FrozenScript> {
  const spoken = stripNarrationFrontMatter(speakable);
  const packed = packOptions(spoken, input, chapters);
  const sections = finishPackedSections(
    await packSpeakableSectionsYielding(packed.spoken, packed.maxChars, splitOpts(packed, input)),
    input,
    packed.hardMaxChars
  );
  return {
    speakable: spoken,
    sections,
    rebuilt: true,
  };
}

export function buildFrozenScript(input: BuildFrozenScriptInput): FrozenScript {
  const speakable = toSpeakableText(input.rawText ?? "", {
    normalizeTitles: input.normalizeTitles,
  });
  return packFromSpeakable(speakable, input);
}

export async function persistFrozenScript(
  jobId: string,
  script: Pick<FrozenScript, "speakable" | "sections">
): Promise<void> {
  const prefix = frozenScriptPrefix(jobId);
  // Independent objects. Section 0 synthesis already overlaps this persist;
  // uploading both at once cuts the wait before later sections may start.
  await Promise.all([
    uploadFile(
      prefix,
      FROZEN_SPEAKABLE_NAME,
      Buffer.from(script.speakable, "utf8"),
      "text/plain; charset=utf-8"
    ),
    uploadFile(
      prefix,
      FROZEN_SECTIONS_NAME,
      Buffer.from(JSON.stringify(script.sections), "utf8"),
      "application/json"
    ),
  ]);
}

/** Rewrite `sections.json` without touching `speakable.txt`. */
export async function persistFrozenSections(
  jobId: string,
  sections: FrozenSection[]
): Promise<void> {
  await uploadFile(
    frozenScriptPrefix(jobId),
    FROZEN_SECTIONS_NAME,
    Buffer.from(JSON.stringify(sections), "utf8"),
    "application/json"
  );
}

/**
 * Split one frozen section that is wider than a call can finish.
 * Chapter identity stays with the parent. Indexes are assigned by the caller.
 */
export function splitWideFrozenSection(
  section: FrozenSection,
  maxChars: number
): FrozenSection[] {
  if (section.text.length <= maxChars) return [section];
  const parts = packSpeakableSections(section.text, maxChars, {
    skipFrontMatter: false,
    hardMaxChars: maxChars,
    firstSectionMaxChars: maxChars,
  }).filter((part) => part.text.length > 0);
  const slices =
    parts.length > 1
      ? parts
      : Array.from(
          { length: Math.ceil(section.text.length / maxChars) },
          (_, i) => ({ text: section.text.slice(i * maxChars, (i + 1) * maxChars) })
        );
  return slices.map((part) => ({
    ...section,
    text: part.text,
    chapterMarks: undefined,
  }));
}

/**
 * Replace the unpublished suffix with rows that fit `maxCharsFor`.
 *
 * A ready section keeps its index and its text, including when it sits
 * after a hole. Reindexing it would leave its audio on the old index.
 * Only the contiguous suffix after the last published index is split,
 * and that suffix starts at `fromIndex` when that is later.
 */
export function repackFrozenTail(
  sections: FrozenSection[],
  fromIndex: number,
  maxCharsFor: (section: FrozenSection, priorChars: number[]) => number,
  published: ReadonlySet<number> = new Set()
): FrozenSection[] {
  const ordered = [...sections].sort((a, b) => a.index - b.index);
  const lastPublished = ordered.reduce(
    (max, section) => (published.has(section.index) ? Math.max(max, section.index) : max),
    -1
  );
  const tailStart = Math.max(fromIndex, lastPublished + 1);
  const kept = ordered.filter((section) => section.index < tailStart);
  const tail = ordered.filter((section) => section.index >= tailStart);
  const prior = kept.map((section) => section.text.length);
  const split: FrozenSection[] = [];
  for (const section of tail) {
    const parts = splitWideFrozenSection(section, maxCharsFor(section, prior));
    split.push(...parts);
    for (const part of parts) prior.push(part.text.length);
  }
  const nextIndex = kept.reduce((max, section) => Math.max(max, section.index), -1) + 1;
  return [
    ...kept,
    ...split.map((section, offset) => ({ ...section, index: nextIndex + offset })),
  ];
}

/** Section outline only. Does not download `speakable.txt`. */
export async function loadFrozenSectionOutline(
  jobId: string
): Promise<FrozenSection[] | null> {
  const sectionsPath = frozenSectionsPath(jobId);
  try {
    if (!(await fileExists(sectionsPath))) return null;
    const sectionsBuf = await downloadFile(sectionsPath);
    return parseFrozenSectionsJson(sectionsBuf.toString("utf8"));
  } catch {
    return null;
  }
}

/** `speakable.txt` alone, or null when it is missing or empty. */
export async function loadFrozenSpeakable(jobId: string): Promise<string | null> {
  try {
    if (!(await fileExists(frozenSpeakablePath(jobId)))) return null;
    const spoken = (await downloadFile(frozenSpeakablePath(jobId))).toString("utf8");
    return spoken.trim() ? spoken : null;
  } catch {
    return null;
  }
}

export async function loadFrozenScript(
  jobId: string
): Promise<FrozenScript | null> {
  const sectionsPath = frozenSectionsPath(jobId);
  try {
    if (!(await fileExists(sectionsPath))) return null;
    const sectionsBuf = await downloadFile(sectionsPath);
    const sections = parseFrozenSectionsJson(sectionsBuf.toString("utf8"));
    if (!sections) return null;

    let speakable = sections.map((s) => s.text).join("\n\n");
    try {
      if (await fileExists(frozenSpeakablePath(jobId))) {
        const spoken = (await downloadFile(frozenSpeakablePath(jobId))).toString(
          "utf8"
        );
        if (spoken.trim()) speakable = spoken;
      }
    } catch {
      /* sections.json is enough to synthesize */
    }

    return { speakable, sections, rebuilt: false };
  } catch {
    return null;
  }
}

/**
 * Load the frozen script, or rebuild and persist it once if the objects
 * are missing or unreadable.
 */
export async function loadOrBuildFrozenScript(
  jobId: string,
  input: BuildFrozenScriptInput
): Promise<FrozenScript> {
  const existing = await loadFrozenScript(jobId);
  if (existing) {
    // A restart drops the in-memory walk. A later tick starts it again
    // when the chapter file is still absent, and does not wait for it.
    void ensurePlaybackChapters(jobId, input.pdfStoragePath).catch((err) => {
      console.warn(
        `[Job ${jobId}] playback chapters skipped:`,
        err instanceof Error ? err.message : err
      );
    });
    return existing;
  }
  return buildAndPersistFrozenScript(jobId, input);
}

export function playbackChaptersPath(jobId: string, audioPath?: unknown): string {
  return `${playbackTimingPrefix(jobId, audioPath)}/${PLAYBACK_CHAPTERS_NAME}`;
}

type PlaybackAnchorToken = object;
const playbackAnchorToken = new Map<string, PlaybackAnchorToken>();
const playbackAnchorInflight = new Map<string, Promise<void>>();

/** Drop the in-memory walk, as a worker restart would. The stored file stays. */
export function dropPlaybackChapterWalkForTests(jobId?: string): void {
  if (jobId == null) {
    playbackAnchorToken.clear();
    playbackAnchorInflight.clear();
    return;
  }
  playbackAnchorToken.delete(jobId);
  playbackAnchorInflight.delete(jobId);
}

/**
 * The chapter walk for this book. A missing file with no walk in this
 * process starts one, including after a restart. Finalize awaits the
 * result so it does not write section timings over a tree that never landed.
 */
export function playbackChapterAnchor(jobId: string): Promise<void> {
  return ensurePlaybackChapters(jobId);
}

async function playbackChaptersStored(jobId: string): Promise<boolean> {
  try {
    return await fileExists(playbackChaptersPath(jobId));
  } catch {
    return false;
  }
}

async function sourceChaptersForPath(
  pdfStoragePath: string | null | undefined
): Promise<BookChapter[]> {
  const uploadId = uploadIdFromContentPath(pdfStoragePath);
  if (!uploadId) return [];
  const doc = await readUploadChapters(uploadId);
  return doc?.chapters ?? [];
}

function schedulePlaybackChapters(
  jobId: string,
  upload: (token: PlaybackAnchorToken) => Promise<void>
): Promise<void> {
  const token: PlaybackAnchorToken = {};
  playbackAnchorToken.set(jobId, token);
  const pending = upload(token)
    .catch((err) => {
      console.warn(
        `[Job ${jobId}] playback chapters skipped:`,
        err instanceof Error ? err.message : err
      );
    })
    .finally(() => {
      if (playbackAnchorToken.get(jobId) === token) {
        playbackAnchorInflight.delete(jobId);
        playbackAnchorToken.delete(jobId);
      }
    });
  playbackAnchorInflight.set(jobId, pending);
  return pending;
}

async function writeAnchoredPlaybackChapters(
  jobId: string,
  token: PlaybackAnchorToken,
  anchoredText: string,
  sourceChapters: BookChapter[],
  packedSections: FrozenScript["sections"]
): Promise<void> {
  const anchorAt = Date.now();
  const anchored =
    sourceChapters.length > 0
      ? await anchorChapterTreeYielding(sourceChapters, anchoredText)
      : [];
  console.log(
    `[Job ${jobId}] chapter anchor ms=${Date.now() - anchorAt} chapters=${anchored.length}`
  );
  if (playbackAnchorToken.get(jobId) !== token) return;
  const chapters =
    anchored.length > 0
      ? playbackTreeFromCharStarts(anchored, anchoredText.length)
      : playbackChaptersFromSections(packedSections);
  if (playbackAnchorToken.get(jobId) !== token) return;
  await uploadFile(
    frozenScriptPrefix(jobId),
    PLAYBACK_CHAPTERS_NAME,
    Buffer.from(JSON.stringify({ chapters }), "utf8"),
    "application/json"
  );
}

/**
 * Start the chapter walk when `playback-chapters.json` is missing and this
 * process is not already walking. A tick does not await this. Finalize does.
 */
export function ensurePlaybackChapters(
  jobId: string,
  pdfStoragePath?: string | null
): Promise<void> {
  const inflight = playbackAnchorInflight.get(jobId);
  if (inflight) return inflight;
  const token: PlaybackAnchorToken = {};
  playbackAnchorToken.set(jobId, token);
  const pending = (async () => {
    if (await playbackChaptersStored(jobId)) return;
    const frozen = await loadFrozenScript(jobId);
    if (!frozen || playbackAnchorToken.get(jobId) !== token) return;
    let path = pdfStoragePath;
    if (path == null) {
      const row = await queryOne<{ pdf_storage_path: string | null }>(
        `SELECT pdf_storage_path FROM jobs WHERE id = ? LIMIT 1`,
        [jobId]
      ).catch(() => null);
      path = row?.pdf_storage_path ?? null;
    }
    if (playbackAnchorToken.get(jobId) !== token) return;
    const sourceChapters = await sourceChaptersForPath(path);
    if (playbackAnchorToken.get(jobId) !== token) return;
    await writeAnchoredPlaybackChapters(
      jobId,
      token,
      frozen.speakable,
      sourceChapters,
      frozen.sections
    );
  })()
    .catch((err) => {
      console.warn(
        `[Job ${jobId}] playback chapters skipped:`,
        err instanceof Error ? err.message : err
      );
    })
    .finally(() => {
      if (playbackAnchorToken.get(jobId) === token) {
        playbackAnchorInflight.delete(jobId);
        playbackAnchorToken.delete(jobId);
      }
    });
  playbackAnchorInflight.set(jobId, pending);
  return pending;
}

/** Measured section starts written beside the playback chapters at finalize. */
export function sectionStartsPath(jobId: string, audioPath?: unknown): string {
  return `${playbackTimingPrefix(jobId, audioPath)}/${SECTION_STARTS_NAME}`;
}

function playbackTimingPrefix(jobId: string, audioPath: unknown): string {
  const root = frozenScriptPrefix(jobId);
  if (typeof audioPath === "string" && audioPath.startsWith(`${root}/final/cpu-`)) {
    return audioPath.slice(0, audioPath.lastIndexOf("/"));
  }
  return root;
}

export function uploadIdFromContentPath(path: string | null | undefined): string | null {
  const match = path?.match(/^pdfs\/([^/]+)\/content\.txt$/);
  return match?.[1] ?? null;
}

/**
 * The cleaned text freeze packs.
 *
 * There is no model on this path and nothing to wait for, so it is the same
 * deterministic clean every time: no stored file to read back, no background
 * pass to improve a later book. A book's spoken script is fixed by its source
 * text alone.
 */
function frozenCleanText(
  jobId: string,
  input: BuildFrozenScriptInput,
  protectLines: string[] | undefined
): string {
  const cleaned = deterministicCleanText(input.rawText ?? "", protectLines);
  console.log(`[Job ${jobId}] clean deterministic`);
  return protectLines?.length
    ? restoreProtectedHeadingBreaks(cleaned, protectLines)
    : cleaned;
}

/**
 * First-claim path: clean the whole book, then pack and persist.
 *
 * **No model call is on this path.** The clean is deterministic, so it does
 * no network I/O and no book waits for anything before `sections.json` is
 * written. The removed cleanup pass used to run here and block for 24.8 s on
 * `job 252d55ad` (5 sections, 3 chunks) before any audio could start.
 */
export async function buildAndPersistFrozenScript(
  jobId: string,
  input: BuildFrozenScriptInput
): Promise<FrozenScript> {
  const uploadId = uploadIdFromContentPath(input.pdfStoragePath);
  const chaptersPromise =
    input.chaptersDoc !== undefined
      ? Promise.resolve(input.chaptersDoc)
      : uploadId
        ? readUploadChapters(uploadId)
        : Promise.resolve(null);
  const rawPromise =
    input.rawText !== undefined
      ? Promise.resolve(input.rawText)
      : input.pdfStoragePath
        ? downloadFile(input.pdfStoragePath).then((buf) => buf.toString("utf8"))
        : Promise.resolve("");
  const [rawText, loadedChapters] = await Promise.all([rawPromise, chaptersPromise]);
  input = { ...input, rawText };
  let chaptersDoc = loadedChapters;
  // The stored outline was resolved against this same text at extract time, so
  // it is reused as-is. The heuristics only run when the stored one is missing
  // or fails the boundary check.
  if (!chaptersDoc || !hasValidChapterStructure(rawText, chaptersDoc)) {
    const hints = (nodes: BookChapter[]): ChapterTitleHint[] => nodes.flatMap((chapter) => [
      { title: chapter.title, level: chapter.level, anchors: [chapter.match ?? chapter.title] },
      ...hints(chapter.children ?? []),
    ]);
    const rebuilt = resolveChapters(rawText, {
      source: chaptersDoc?.source ?? "heading-lines",
      titles: hints(chaptersDoc?.chapters ?? []),
    });
    const structured = new Set([
      "epub-spine",
      "pdf-outline",
      "docx-heading",
      "html-heading",
      "mobi-toc",
    ]);
    // A stored structured outline is never replaced by heading-line guesses.
    if (
      chaptersDoc &&
      structured.has(chaptersDoc.source) &&
      chaptersDoc.chapters.length >= 2
    ) {
      // keep the extract-time outline
    } else if (!chaptersDoc || hasValidChapterStructure(rawText, rebuilt)) {
      chaptersDoc = rebuilt;
    }
  }
  const chapterPairs =
    chaptersDoc && chaptersDoc.chapters.length > 0
      ? chapterMatchList(chaptersDoc)
      : undefined;
  const protectLines = chapterPairs?.map((chapter) => chapter.match);
  const cleaned = frozenCleanText(jobId, input, protectLines);
  const speakable = toSpeakableText(cleaned, {
    normalizeTitles: input.normalizeTitles,
  });
  const openingFirst = input.openingFirst === true;
  const opening = openingFirst
    ? packFromSpeakable(speakable, input, chapterPairs, OPENING_PACK_SECTIONS)
    : packFromSpeakable(speakable, input, chapterPairs);
  const openingComplete =
    !openingFirst || opening.sections.length < OPENING_PACK_SECTIONS;
  const built = openingComplete
    ? openingFirst
      ? packFromSpeakable(speakable, input, chapterPairs)
      : opening
    : opening;
  const pack = resolvePackChars(built.speakable, input);
  const first = built.sections[0]?.text.length ?? 0;
  const max = built.sections.reduce(
    (n, s) => Math.max(n, s.text.length),
    0
  );
  console.log(
    `[Job ${jobId}] pack evenFanout=${pack.evenFanout ?? "off"} sections=${built.sections.length} target=${pack.maxChars} first=${first} max=${max}${openingComplete ? "" : " opening"}`
  );
  let persistFailure: unknown;
  const persistBuilt = (script: FrozenScript) =>
    persistFrozenScript(jobId, script).then(() => {
      const sectionsAt = Date.now();
      console.log(`[Job ${jobId}] sections.json written sections=${script.sections.length}`);
      // Synthesis continues on this turn. The lag line is how long the loop
      // waited before it could turn again after the section file was stored.
      setImmediate(() => {
        console.log(
          `[Job ${jobId}] event-loop lag after sections.json ms=${Date.now() - sectionsAt}`
        );
      });
    });
  const finishPack = openingComplete
    ? undefined
    : (async () => {
        if (finishPackGateForTests) await finishPackGateForTests;
        const full = await packFromSpeakableYielding(speakable, input, chapterPairs);
        const fullPack = resolvePackChars(full.speakable, input);
        console.log(
          `[Job ${jobId}] pack evenFanout=${fullPack.evenFanout ?? "off"} sections=${full.sections.length} target=${fullPack.maxChars} first=${full.sections[0]?.text.length ?? 0} max=${full.sections.reduce((n, s) => Math.max(n, s.text.length), 0)}`
        );
        await persistBuilt(full);
        return full;
      })();
  const persistWork = finishPack
    ? finishPack.then(() => undefined)
    : persistBuilt(built);
  // Attach immediately. Section 0 starts before anyone awaits this, and a
  // rejection with no handler crashes the worker on Node 22.
  const persist = input.deferPersist || finishPack
    ? persistWork.catch((err: unknown) => {
        persistFailure = err;
      })
    : persistWork;
  const anchoredText = built.speakable;
  const sourceChapters = chaptersDoc?.chapters ?? [];
  const schedule = (sections: FrozenScript["sections"]) =>
    schedulePlaybackChapters(jobId, (token) =>
      writeAnchoredPlaybackChapters(jobId, token, anchoredText, sourceChapters, sections)
    );
  if (!input.deferPersist && !finishPack) await persist;
  if (!input.deferPlaybackChapters) {
    const ready = finishPack ?? Promise.resolve(built);
    if (input.deferPersist || finishPack) {
      void ready.then((script) => {
        if (persistFailure === undefined) schedule(script.sections);
      });
    } else schedule(built.sections);
  }
  const deferred = input.deferPersist || Boolean(finishPack);
  return deferred
    ? {
        ...built,
        persist,
        persistError: () => persistFailure,
        ...(finishPack
          ? { finishPack, openingCount: built.sections.length }
          : {}),
      }
    : built;
}
