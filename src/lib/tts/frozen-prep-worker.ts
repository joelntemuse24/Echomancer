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
  packSectionsFromUnits,
  resolveFrozenChapters,
  type BuildFrozenScriptInput,
  type FrozenPrepWorkerJob,
  type FrozenPrepWorkerMessage,
} from "@/lib/tts/frozen-pack";
import { buildBookUnits } from "@/lib/tts/split-text";
import { toSpeakableText } from "@/lib/tts/speakable-text";

function post(message: FrozenPrepWorkerMessage): void {
  parentPort?.postMessage(message);
}

function runJob(input: FrozenPrepWorkerJob): void {
  const { id } = input;
  try {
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
  } catch (err) {
    post({
      type: "error",
      id,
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
