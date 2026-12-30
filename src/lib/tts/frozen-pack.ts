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
  restoreProtectedHeadingBreaks,
  type BookChapter,
  type ChapterTitleHint,
  type ChaptersDocument,
} from "@/lib/book-chapters";
import { hasValidChapterStructure } from "@/lib/tts/chapter-choice";
import { deterministicCleanText } from "@/lib/tts/deterministic-clean";
import { stripNarrationFrontMatter } from "@/lib/tts/front-matter";
import {
  countWordsInText,
  sliceChaptersForWindow,
  type PrepWindow,
  type PrepWindowTimings,
  type WindowPrepSlice,
} from "@/lib/tts/prep-windows";
import { toSpeakableText } from "@/lib/tts/speakable-text";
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
  buildBookUnits,
  packSpeakableSectionsFromUnits,
  type BookUnit,
} from "@/lib/tts/split-text";
import type { FrozenSection } from "@/lib/tts/types";

/**
 * Kokoro section sizing resolved once by the orchestrator that owns the
 * book (`kokoroCpuSectionPlan` in `process-job.ts`). Every prep executor —
 * prep worker thread, yielding fallback, Modal CPU container — must pack
 * with these numbers verbatim. Re-resolving the plan from the executing
 * process's env breaks the opening-prefix invariant the take-home loop
 * relies on when it swaps the full pack in by index: a container without
 * `KOKORO_RUNTIME=onnx` packs 700-character sections while an ONNX
 * orchestrator's local fallback packs 350, and the seam between the two
 * partitions repeats/skips text and desyncs the transcript clock.
 */
export type KokoroSectionPlanInput = {
  maxChars: number;
  firstSectionMaxChars: number;
  secondSectionMaxChars: number;
  thirdSectionMaxChars: number;
  minSectionChars: number;
};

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
  /**
   * Kokoro sizing resolved by the caller. When set, every executor packs
   * with it instead of re-reading its own env (see
   * {@link KokoroSectionPlanInput}). Absent: the env plan, as before.
   */
  kokoroSectionPlan?: KokoroSectionPlanInput;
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
  /**
   * Words per structural prep window when `openingFirst` splits a long
   * book window-by-window. Defaults to `PREP_WINDOW_WORDS`; tests pass a
   * small value instead of generating a 20,000-word book.
   */
  prepWindowWords?: number;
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
    // request cap stays 2,000; the target is a packing decision. A caller
    // resolved plan wins over this process's env so the opening pack (Modal
    // container) and the full pack (orchestrator fallback) partition
    // identically (see `KokoroSectionPlanInput`).
    const envPlan = kokoroCpuSectionPlan();
    const plan: KokoroSectionPlanInput =
      input.kokoroSectionPlan ?? { ...envPlan, minSectionChars: envPlan.maxChars };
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
      minSectionChars: plan.minSectionChars,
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

/** Windowed-prep helpers, re-exported so callers need one import site. */
export {
  PREP_WINDOW_WORDS,
  assembleWindowedResults,
  countWordsInText,
  formatPrepWindowLog,
  sliceChaptersForWindow,
  splitRawTextIntoWindows,
} from "@/lib/tts/prep-windows";
export type {
  PrepWindow,
  PrepWindowTimings,
  WindowPrepSlice,
} from "@/lib/tts/prep-windows";

export type PrepWindowResult = WindowPrepSlice & {
  timings: PrepWindowTimings;
  words: number;
  chapterPairs?: { match: string; title: string }[];
  /** Offset actually added to local chapter indexes (see `prepWindow`). */
  appliedChapterOffset: number;
  /** Global chapter index in force at this window's end; chain it onward. */
  finalChapterIndex: number;
};

export type PrepWindowOptions = {
  loadedChapters?: ChaptersDocument | null;
  packInput: BuildFrozenScriptInput;
  isFirstWindow: boolean;
  /**
   * Global chapter index in force before this window (the previous
   * window's `finalChapterIndex`). Window 0 passes 0. When a later
   * window opens on a chapter heading that heading is the next chapter,
   * so `prepWindow` advances the offset by one for it, exactly as the
   * single-pass packer increments when it meets that heading mid-book.
   * The advance only applies when `priorHadContent` is true: if every
   * prior window emitted no sections (window 0 fully stripped by
   * front-matter/TOC), this window's first chapter is still chapter 0.
   */
  chapterNumberOffset?: number;
  /**
   * Whether any prior window emitted content (produced at least one
   * section). Window 0 passes false. Later windows pass whether any
   * earlier window produced a section, so a chapter-opening window
   * after an all-stripped window 0 starts at chapterIndex 0, not 1.
   */
  priorHadContent: boolean;
  /** Fired once the deterministic clean lands (the worker's `cleaned` post). */
  onCleaned?: () => void;
};

/**
 * The pack input for a later window: steady sections at the normal
 * target for this window's length, with no opening ramp. The first /
 * second / third caps and the fit functions describe the book's opening
 * only, and the branch targets in `resolvePackChars` (Edge, Kokoro CPU,
 * even fanout) hardcode their own first-section cap, so the steady
 * target is restated as a plain input whose first cap equals it.
 * `minSectionChars` carries over from the resolved branch plan (Kokoro
 * headings still break at its own target).
 */
function steadyWindowPackInput(
  spoken: string,
  packInput: BuildFrozenScriptInput
): BuildFrozenScriptInput {
  const resolved = resolvePackChars(spoken, packInput);
  return {
    ...packInput,
    packProvider: undefined,
    evenFanout: undefined,
    maxChars: resolved.maxChars,
    firstSectionMaxChars: resolved.maxChars,
    secondSectionMaxChars: undefined,
    thirdSectionMaxChars: undefined,
    fitSecondSection: undefined,
    fitThirdSection: undefined,
    fitNextSection: undefined,
    fillFirstSection: undefined,
    minSectionChars: resolved.minSectionChars,
  };
}

/**
 * Run the full six-stage freeze pipeline over one structural window:
 * chapter resolution (the stored outline sliced and rebased to the
 * window), the deterministic clean, protected-heading restore, the
 * speakable pass, front-matter stripping on window 0 only, unit
 * building, and the section pack. Later windows pack at the steady
 * target (see `steadyWindowPackInput`).
 *
 * Front-matter / printed-contents skipping runs only on window 0, where
 * it keeps its full window of lookahead; a later window that opens on a
 * boilerplate-shaped block mid-book keeps its text, as a single pass
 * would. Returned sections carry window-local `index`/`charStart`, but
 * global `chapterIndex` values (local indexes plus the applied offset)
 * so windows chain without renumbering chapters twice.
 */
export function prepWindow(
  window: PrepWindow,
  opts: PrepWindowOptions
): PrepWindowResult {
  const startedAt = performance.now();
  const lap = (from: number) => {
    const now = performance.now();
    return { ms: now - from, at: now };
  };

  let mark = performance.now();
  const slicedLoaded = opts.loadedChapters
    ? sliceChaptersForWindow(opts.loadedChapters, window)
    : null;
  const chaptersDoc = resolveFrozenChapters(window.text, slicedLoaded);
  const chapterPairs = chapterPairsFor(chaptersDoc);
  const protectLines = chapterPairs?.map((chapter) => chapter.match);
  let stage = lap(mark);
  const chapMs = stage.ms;
  mark = stage.at;

  const cleaned = deterministicCleanText(window.text, protectLines);
  opts.onCleaned?.();
  stage = lap(mark);
  const cleanMs = stage.ms;
  mark = stage.at;

  const restored = protectLines?.length
    ? restoreProtectedHeadingBreaks(cleaned, protectLines)
    : cleaned;
  stage = lap(mark);
  const restoreMs = stage.ms;
  mark = stage.at;

  const speakableText = toSpeakableText(restored, {
    normalizeTitles: opts.packInput.normalizeTitles,
  });
  stage = lap(mark);
  const speakableMs = stage.ms;
  mark = stage.at;

  const spoken = opts.isFirstWindow
    ? stripNarrationFrontMatter(speakableText)
    : speakableText;
  stage = lap(mark);
  const frontMatterMs = opts.isFirstWindow ? stage.ms : 0;
  mark = stage.at;

  const units = buildBookUnits(spoken, chapterPairs);
  stage = lap(mark);
  const unitsMs = stage.ms;
  mark = stage.at;

  const windowPackInput = opts.isFirstWindow
    ? opts.packInput
    : steadyWindowPackInput(spoken, opts.packInput);
  const packed = packSectionsFromUnits(spoken, units, windowPackInput, chapterPairs);
  stage = lap(mark);
  const packMs = stage.ms;

  const baseOffset = opts.chapterNumberOffset ?? 0;
  const opensOnChapter =
    !opts.isFirstWindow && packed.length > 0 && packed[0]!.joinKind === "chapter";
  const appliedChapterOffset =
    baseOffset + (opensOnChapter && opts.priorHadContent ? 1 : 0);
  const sections =
    appliedChapterOffset === 0
      ? packed
      : packed.map((section) => ({
          ...section,
          chapterIndex: section.chapterIndex + appliedChapterOffset,
          ...(section.chapterMarks?.length
            ? {
                chapterMarks: section.chapterMarks.map((chapterMark) => ({
                  ...chapterMark,
                  chapterIndex: chapterMark.chapterIndex + appliedChapterOffset,
                })),
              }
            : {}),
        }));
  let finalChapterIndex = appliedChapterOffset;
  for (const section of sections) {
    finalChapterIndex = Math.max(finalChapterIndex, section.chapterIndex);
    for (const chapterMark of section.chapterMarks ?? []) {
      finalChapterIndex = Math.max(finalChapterIndex, chapterMark.chapterIndex);
    }
  }

  return {
    window,
    speakable: spoken,
    sections,
    chaptersDoc,
    chapterPairs,
    words: countWordsInText(window.text),
    appliedChapterOffset,
    finalChapterIndex,
    timings: {
      chapMs,
      cleanMs,
      restoreMs,
      speakableMs,
      frontMatterMs,
      unitsMs,
      packMs,
      totalMs: performance.now() - startedAt,
    },
  };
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
  /** Book job id, for timing logs only. Absent on older callers. */
  jobId?: string;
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
      /**
       * Structural windowed prep: the opening is window 0 only (its
       * speakable/chapters cover the first window, not the book), so a
       * dead worker's full pack must be recomputed from the raw text,
       * never from this speakable. Absent on the single-pass opening.
       */
      windowed?: boolean;
      windows?: number;
    }
  | {
      type: "full";
      id: number;
      speakable: string;
      sections: FrozenSection[];
      chaptersDoc: ChaptersDocument;
    }
  | { type: "error"; id: number; message: string };
