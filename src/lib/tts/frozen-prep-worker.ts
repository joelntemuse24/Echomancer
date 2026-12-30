/**
 * Whole-book text prep off the take-home worker's main thread.
 *
 * Chapter resolution, the deterministic clean, the speakable pass, and the
 * section pack are CPU work over the full book text. Running them inline
 * stalls every heartbeat, warm ping, and GPU reply behind one synchronous
 * stretch, so section 0 waits on the whole book. This worker posts the
 * opening pack as soon as it is ready, then the full pack from the same
 * units, and the main thread dispatches section 0 from the opening message.
 *
 * Long books that ask for the opening first run structural windowed prep
 * (`prep-windows.ts`): window 0 — the first ~20,000 words on paragraph
 * boundaries — goes through the same full pipeline and posts as the
 * opening, then the remaining windows run the identical pipeline in the
 * background and post as the full pack. Time to first audio stops growing
 * with book size. A book that fits one window, or does not ask for the
 * opening first, keeps the single-pass path below unchanged.
 *
 * Storage reads/writes stay on the main thread; this thread only receives
 * the already-downloaded raw text and stored outline.
 *
 * One long-lived worker serves every book in the process: spawning a fresh
 * thread per book reloads tsx and the module graph (~450 ms) before any
 * text is touched, which made even tiny books slower. Jobs arrive one at a
 * time over the message port and run in order; every reply carries the job
 * `id` so the main thread can route it. The worker posts `ready` once its
 * imports are loaded, which is what the warm call waits for.
 */

import { parentPort } from "node:worker_threads";
import { restoreProtectedHeadingBreaks } from "@/lib/book-chapters";
import { deterministicCleanText } from "@/lib/tts/deterministic-clean";
import { stripNarrationFrontMatter } from "@/lib/tts/front-matter";
import {
  chapterPairsFor,
  formatPrepWindowLog,
  packSectionsFromUnits,
  prepWindow,
  resolveFrozenChapters,
  splitRawTextIntoWindows,
  type BuildFrozenScriptInput,
  type FrozenPrepWorkerJob,
  type FrozenPrepWorkerMessage,
  type PrepWindowResult,
} from "@/lib/tts/frozen-pack";
import { assembleWindowedResults } from "@/lib/tts/prep-windows";
import { buildBookUnits } from "@/lib/tts/split-text";
import { toSpeakableText } from "@/lib/tts/speakable-text";

function post(message: FrozenPrepWorkerMessage): void {
  parentPort?.postMessage(message);
}

function logPrepWindow(
  input: FrozenPrepWorkerJob,
  result: PrepWindowResult,
  totalWindows: number
): void {
  console.log(
    formatPrepWindowLog(
      input.jobId ?? String(input.id),
      result.window,
      totalWindows,
      result.words,
      result.timings
    )
  );
}

/** The original single pass: opening prefix (if asked), then the full pack. */
function runJobSinglePass(input: FrozenPrepWorkerJob): void {
  const { id } = input;
  const chaptersDoc = resolveFrozenChapters(input.rawText, input.loadedChapters);
  const chapterPairs = chapterPairsFor(chaptersDoc);
  const protectLines = chapterPairs?.map((chapter) => chapter.match);
  const cleaned = deterministicCleanText(input.rawText, protectLines);
  post({ type: "cleaned", id });
  const restored = protectLines?.length
    ? restoreProtectedHeadingBreaks(cleaned, protectLines)
    : cleaned;
  const speakable = toSpeakableText(restored, {
    normalizeTitles: input.packInput.normalizeTitles,
  });
  const spoken = stripNarrationFrontMatter(speakable);
  const packInput = input.packInput as BuildFrozenScriptInput;
  const units = buildBookUnits(spoken, chapterPairs);
  if (!input.openingFirst) {
    post({
      type: "full",
      id,
      speakable: spoken,
      sections: packSectionsFromUnits(spoken, units, packInput, chapterPairs),
      chaptersDoc,
    });
  } else {
    const openingSections = packSectionsFromUnits(
      spoken,
      units,
      packInput,
      chapterPairs,
      input.openingSections
    );
    post({
      type: "opening",
      id,
      speakable: spoken,
      sections: openingSections,
      openingComplete: openingSections.length < input.openingSections,
      chaptersDoc,
    });
    post({
      type: "full",
      id,
      speakable: spoken,
      sections: packSectionsFromUnits(spoken, units, packInput, chapterPairs),
      chaptersDoc,
    });
  }
}

/**
 * Windowed prep: window 0 through the full pipeline and out as the
 * opening, then windows 1..K-1 through the same pipeline, stitched into
 * the full pack. Window 0's sections are posted unchanged in both
 * messages, so sections already dispatched never move.
 */
function runJobWindowed(
  input: FrozenPrepWorkerJob,
  windows: ReturnType<typeof splitRawTextIntoWindows>
): void {
  const { id } = input;
  const packInput = input.packInput as BuildFrozenScriptInput;
  const results: PrepWindowResult[] = [];
  let cleanedPosted = false;
  const first = prepWindow(windows[0]!, {
    loadedChapters: input.loadedChapters,
    packInput,
    isFirstWindow: true,
    chapterNumberOffset: 0,
    priorHadContent: false,
    onCleaned: () => {
      if (!cleanedPosted) {
        cleanedPosted = true;
        post({ type: "cleaned", id });
      }
    },
  });
  results.push(first);
  logPrepWindow(input, first, windows.length);
  post({
    type: "opening",
    id,
    speakable: first.speakable,
    sections: first.sections,
    openingComplete: false,
    chaptersDoc: first.chaptersDoc,
    windowed: true,
    windows: windows.length,
  });

  let chapterNumberOffset = first.finalChapterIndex;
  let priorHadContent = first.sections.length > 0;
  for (let i = 1; i < windows.length; i++) {
    const result = prepWindow(windows[i]!, {
      loadedChapters: input.loadedChapters,
      packInput,
      isFirstWindow: false,
      chapterNumberOffset,
      priorHadContent,
    });
    chapterNumberOffset = result.finalChapterIndex;
    priorHadContent = priorHadContent || result.sections.length > 0;
    results.push(result);
    logPrepWindow(input, result, windows.length);
  }
  const full = assembleWindowedResults(results, { rawLength: input.rawText.length });
  post({
    type: "full",
    id,
    speakable: full.speakable,
    sections: full.sections,
    chaptersDoc: full.chaptersDoc,
  });
}

function runJob(input: FrozenPrepWorkerJob): void {
  try {
    if (input.openingFirst) {
      const windows = splitRawTextIntoWindows(
        input.rawText,
        input.packInput.prepWindowWords
      );
      if (windows.length > 1) {
        runJobWindowed(input, windows);
        return;
      }
    }
    runJobSinglePass(input);
  } catch (err) {
    post({
      type: "error",
      id: input.id,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

parentPort?.on("message", (message: FrozenPrepWorkerJob) => {
  if (message?.type !== "job") return;
  runJob(message);
});

// Imports are loaded and the listener is attached: a warm call can return.
post({ type: "ready" });
