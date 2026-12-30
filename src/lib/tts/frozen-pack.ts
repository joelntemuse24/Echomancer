/**
 * Pack sizing and chapter resolution for the frozen take-home script.
 *
 * Shared by the main thread (yielding fallback, synchronous `buildFrozenScript`)
 * and the prep worker thread (`frozen-prep-worker.ts`), so both compute the
 * same sections. Everything here is pure text work with no storage or network
 * I/O, which is what makes it movable off the main thread.
 */

import {
  chapterMatchList,
  resolveChapters,
  type BookChapter,
  type ChapterTitleHint,
  type ChaptersDocument,
} from "@/lib/book-chapters";
import { hasValidChapterStructure } from "@/lib/tts/chapter-choice";
import { FISH_ACCOUNT_CONCURRENCY } from "@/lib/tts/fish-slots";
import {
  FIRST_SECTION_CHARS,
  FISH_HARD_MAX_CHARS,
  edgeGoogleTakehomeTargetChars,
  evenTakehomeTargetChars,
  isKokoroCpuProvider,
  kokoroCpuSectionPlan,
} from "@/lib/tts/section-size";
import {
  absorbSmallFanoutRemainder,
  packSpeakableSectionsFromUnits,
  type BookUnit,
} from "@/lib/tts/split-text";
import type { FrozenSection } from "@/lib/tts/types";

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
  /** Whole-book packing identity (edge / kokoro / fish / omnivoice). */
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

export function resolvePackChars(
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
  if (input.packProvider === "edge") {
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

export function packOptions(
  spoken: string,
  input: BuildFrozenScriptInput,
  chapters?: { match: string; title: string }[]
): {
  spoken: string;
  maxChars: number;
  hardMaxChars: number | undefined;
  pack: ReturnType<typeof resolvePackChars>;
  chapters?: { match: string; title: string }[];
} {
  const pack = resolvePackChars(spoken, input);
  return {
    spoken,
    maxChars: pack.maxChars,
    hardMaxChars: input.hardMaxChars,
    pack,
    chapters,
  };
}

export function splitOpts(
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
    chapters: packed.chapters,
    ...(maxSections != null ? { maxSections } : {}),
  };
}

export function finishPackedSections(
  sections: FrozenSection[],
  input: BuildFrozenScriptInput,
  hardMaxChars: number | undefined
): FrozenSection[] {
  if (input.evenFanout && input.packProvider !== "edge") {
    return absorbSmallFanoutRemainder(sections, {
      fanout: FISH_ACCOUNT_CONCURRENCY,
      hardMaxChars: hardMaxChars ?? FISH_HARD_MAX_CHARS,
    });
  }
  return sections;
}

/**
 * True when a caller-supplied fit function would actually run. The Edge,
 * Kokoro, and even-fanout branches of {@link resolvePackChars} clear the fits,
 * so only the plain branch can block off-thread prep: functions cannot be
 * cloned to a worker thread.
 */
export function hasWorkerBlockingFit(input: BuildFrozenScriptInput): boolean {
  if (!input.fitSecondSection && !input.fitThirdSection && !input.fitNextSection) return false;
  if (input.packProvider === "edge" || isKokoroCpuProvider(input.packProvider)) return false;
  if (
    typeof input.evenFanout === "number" &&
    Number.isFinite(input.evenFanout) &&
    input.evenFanout >= 1
  ) {
    return false;
  }
  return true;
}

/**
 * Pack from prebuilt units (the worker path). `spoken` is the front-matter
 * stripped speakable the units were built from. A bounded pack is the opening
 * prefix and skips the remainder fold, exactly as the text pack does.
 */
export function packSectionsFromUnits(
  spoken: string,
  units: BookUnit[],
  input: BuildFrozenScriptInput,
  chapters?: { match: string; title: string }[],
  maxSections?: number
): FrozenSection[] {
  const packed = packOptions(spoken, input, chapters);
  let sections = packSpeakableSectionsFromUnits(
    units,
    packed.maxChars,
    splitOpts(packed, input, maxSections)
  );
  if (maxSections == null) {
    sections = finishPackedSections(sections, input, packed.hardMaxChars);
  }
  return sections;
}

/**
 * The outline the freeze packs with. The stored outline was resolved against
 * this same text at extract time, so it is reused as-is; the heuristics only
 * run when the stored one is missing or fails the boundary check, and a
 * stored structured outline is never replaced by heading-line guesses.
 */
export function resolveFrozenChapters(
  rawText: string,
  loaded: ChaptersDocument | null
): ChaptersDocument {
  let chaptersDoc: ChaptersDocument | null = loaded;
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
  // A missing stored outline always takes the rebuilt one above.
  return chaptersDoc as ChaptersDocument;
}

export function chapterPairsFor(
  chaptersDoc: ChaptersDocument | null | undefined
): { match: string; title: string }[] | undefined {
  return chaptersDoc && chaptersDoc.chapters.length > 0
    ? chapterMatchList(chaptersDoc)
    : undefined;
}

/** Serializable subset of {@link BuildFrozenScriptInput} for the prep worker. */
export type FrozenPrepPackInput = Omit<
  BuildFrozenScriptInput,
  | "rawText"
  | "chaptersDoc"
  | "fitSecondSection"
  | "fitThirdSection"
  | "fitNextSection"
  | "deferPersist"
  | "deferPlaybackChapters"
  | "openingFirst"
>;

/**
 * One prep job posted to the long-lived prep worker. The worker runs jobs
 * one at a time in message order and echoes `id` on every reply, so the
 * main thread can route replies to the job that asked for them even while
 * an earlier job's full pack is still being computed.
 */
export type FrozenPrepWorkerJob = {
  type: "job";
  id: number;
  rawText: string;
  loadedChapters: ChaptersDocument | null;
  packInput: FrozenPrepPackInput;
  openingFirst: boolean;
  openingSections: number;
};

/** Back-compatible alias for the job payload without its routing fields. */
export type FrozenPrepWorkerInput = Omit<FrozenPrepWorkerJob, "type" | "id">;

export type FrozenPrepWorkerMessage =
  | { type: "ready" }
  | { type: "cleaned"; id: number }
  | {
      type: "opening";
      id: number;
      speakable: string;
      sections: FrozenSection[];
      openingComplete: boolean;
      chaptersDoc: ChaptersDocument;
    }
  | {
      type: "full";
      id: number;
      speakable: string;
      sections: FrozenSection[];
      chaptersDoc: ChaptersDocument;
    }
  | { type: "error"; id: number; message: string };
