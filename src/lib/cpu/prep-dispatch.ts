/**
 * Frozen-script text prep as a CPU task.
 *
 * When `CPU_RUNNER=modal`, the take-home worker does not run chapter
 * resolution, the deterministic clean, or the section pack on its single
 * shared prep thread. It enqueues one `prep` row per dispatch and POSTs it
 * to `echomancer-cpu`; Modal scales one CPU container per dispatch with no
 * concurrency ceiling, so N simultaneous book starts dispatch N parallel
 * containers instead of queueing behind one thread.
 *
 * The Turso payload carries only object keys and pack numbers — never the
 * book text. The container downloads `content.txt` and `chapters.json`
 * itself, runs the same prep the local worker thread runs, and writes the
 * result back to object storage:
 *
 * - the opening dispatch (priority `"opening"`, window 0) writes the
 *   opening sections to a staging pair under the job prefix, or to the
 *   final `speakable.txt` / `sections.json` when the whole book fits the
 *   opening pack;
 * - the background dispatch (priority `"background"`, posted only after
 *   the opening lands) writes the final pair with the full pack.
 *
 * Contabo awaits only the opening dispatch, loads its sections, and starts
 * TTS. The full pack follows through `finishPack`, which polls the
 * background row. Any Modal failure (unavailable, failed row, missing
 * result) throws here and the caller falls back to local off-thread prep,
 * so results never change — the pack is deterministic from the same text.
 *
 * The container runs the same structural windowed prep as local prep
 * (`prep-windows.ts`, #553): the opening dispatch runs window 0 through
 * `prepWindow` (front-matter / printed-contents skip included) and writes
 * its speakable/sections to the staging pair plus the seam state the
 * background needs (`finalChapterIndex`, `priorHadContent`, window count)
 * and window 0's chapters doc; the background dispatch recomputes window 0,
 * runs windows 1..K-1 with the chapter offsets carried exactly as the local
 * yielding path does, stitches them with `assembleWindowedResults`, and
 * writes the final pair plus the merged chapters doc. A book that fits one
 * window keeps the single pass: the opening pack is capped at
 * `OPENING_PACK_SECTIONS` sections and only becomes the final pair when it
 * holds the whole book. Opening and final sections are therefore identical
 * to the local worker/yielding prep, windowed or not.
 */

import { restoreProtectedHeadingBreaks, type ChaptersDocument } from "@/lib/book-chapters";
import { cpuPrepWaitMs, cpuWorkBudgetSeconds } from "@/lib/cpu/deadlines";
import { CPU_ROW_POLL_MS, cpuRunner, runCpuTask, type CpuRunResult } from "@/lib/cpu/runner";
import {
  cpuTaskId,
  enqueueCpuTask,
  getCpuTask,
  heartbeatCpuTask,
  type CpuTaskRow,
} from "@/lib/cpu/tasks";
import {
  assembleWindowedResults,
  chapterPairsFor,
  hasWorkerBlockingFit,
  packSectionsFromUnits,
  prepWindow,
  resolveFrozenChapters,
  splitRawTextIntoWindows,
  type BuildFrozenScriptInput,
  type FrozenPrepPackInput,
  type PrepWindowResult,
} from "@/lib/tts/frozen-pack";
import {
  OPENING_PACK_SECTIONS,
  frozenScriptPrefix,
  frozenSectionsPath,
  loadFrozenScript,
  parseFrozenSectionsJson,
  uploadIdFromContentPath,
  type FrozenScript,
} from "@/lib/tts/frozen-script";
import { deterministicCleanText } from "@/lib/tts/deterministic-clean";
import { stripNarrationFrontMatter } from "@/lib/tts/front-matter";
import { buildBookUnits } from "@/lib/tts/split-text";
import { toSpeakableText } from "@/lib/tts/speakable-text";
import { readUploadChapters } from "@/lib/uploads/chapters-store";
import { deleteFile, downloadFile, fileExists, uploadFile } from "@/lib/storage";
import { queryOne } from "@/lib/turso";

export type PrepPriority = "opening" | "background";

/**
 * The `cpu_tasks.payload_json` contract for a prep dispatch. Storage paths
 * only: the container downloads the text, the orchestrator never sends it.
 */
export interface PrepTaskPayload {
  jobId: string;
  pdfStoragePath: string;
  uploadId: string | null;
  packInput: FrozenPrepPackInput;
  /** 0 for the opening dispatch; later windows count up from there. */
  windowIndex?: number;
  windowCount?: number;
  priority: PrepPriority;
  /** True only for the opening dispatch, which packs the opening prefix. */
  openingFirst: boolean;
}

/** Opening staging pair, written under the job prefix until the full pack lands. */
export const PREP_OPENING_SECTIONS_NAME = "prep-opening.json";
export const PREP_OPENING_SPEAKABLE_NAME = "prep-opening-speakable.txt";
/** Seam state beside the staging pair: what the background dispatch needs to chain chapter numbering on. */
export const PREP_OPENING_STATE_NAME = "prep-opening-state.json";
/** Window 0's chapters doc beside the staging pair (windowed opening only). */
export const PREP_OPENING_CHAPTERS_NAME = "prep-opening-chapters.json";
/** The merged whole-book chapters doc beside the final pair (windowed background only). */
export const PREP_CHAPTERS_NAME = "prep-chapters.json";

/** Seam state the windowed opening hands the background dispatch. */
export interface PrepOpeningState {
  windowCount: number;
  /** Global chapter index in force at window 0's end. */
  finalChapterIndex: number;
  /** Whether window 0 emitted at least one section. */
  priorHadContent: boolean;
}

const EMPTY_CHAPTERS: ChaptersDocument = { version: 1, source: "heading-lines", chapters: [] };

export function prepOpeningSectionsPath(jobId: string): string {
  return `${frozenScriptPrefix(jobId)}/${PREP_OPENING_SECTIONS_NAME}`;
}

export function prepOpeningSpeakablePath(jobId: string): string {
  return `${frozenScriptPrefix(jobId)}/${PREP_OPENING_SPEAKABLE_NAME}`;
}

export function prepOpeningStatePath(jobId: string): string {
  return `${frozenScriptPrefix(jobId)}/${PREP_OPENING_STATE_NAME}`;
}

export function prepOpeningChaptersPath(jobId: string): string {
  return `${frozenScriptPrefix(jobId)}/${PREP_OPENING_CHAPTERS_NAME}`;
}

export function prepChaptersPath(jobId: string): string {
  return `${frozenScriptPrefix(jobId)}/${PREP_CHAPTERS_NAME}`;
}

/** The opening row id: `prep:<jobId>`. */
export function prepOpeningTaskId(jobId: string): string {
  return cpuTaskId("prep", jobId);
}

/** The full-book assembly row id: `prep:<jobId>:full`. */
export function prepBackgroundTaskId(jobId: string): string {
  return `prep:${jobId}:full`;
}

export function prepTaskIdFor(jobId: string, priority: PrepPriority): string {
  return priority === "opening" ? prepOpeningTaskId(jobId) : prepBackgroundTaskId(jobId);
}

/**
 * Serializable subset of the freeze input, exactly what the local prep
 * worker receives. Fit functions cannot cross either boundary, so a caller
 * whose fits would run stays on the local yielding path (see
 * {@link modalPrepEligible}).
 */
export function prepPackInput(input: BuildFrozenScriptInput): FrozenPrepPackInput {
  return {
    maxChars: input.maxChars,
    hardMaxChars: input.hardMaxChars,
    firstSectionMaxChars: input.firstSectionMaxChars,
    fillFirstSection: input.fillFirstSection,
    secondSectionMaxChars: input.secondSectionMaxChars,
    thirdSectionMaxChars: input.thirdSectionMaxChars,
    minSectionChars: input.minSectionChars,
    evenFanout: input.evenFanout,
    normalizeTitles: input.normalizeTitles,
    packProvider: input.packProvider,
    kokoroSectionPlan: input.kokoroSectionPlan,
    pdfStoragePath: input.pdfStoragePath,
    prepWindowWords: input.prepWindowWords,
  };
}

/**
 * Modal prep needs a storage path the container can download and pack
 * input that survives serialization. Production callers pass `rawText`
 * loaded from that same path, so the container re-reads identical bytes;
 * a caller with divergent in-memory text and no path stays local.
 */
export function modalPrepEligible(input: BuildFrozenScriptInput): boolean {
  return cpuRunner() === "modal" && Boolean(input.pdfStoragePath) && !hasWorkerBlockingFit(input);
}

/**
 * Enqueue one prep dispatch and place it on the CPU fleet. Returns as soon
 * as the container accepts (or the row is already live); completion is
 * {@link awaitPrepTask}'s job. No local slot or queue gates this call, so
 * concurrent dispatches post concurrently.
 */
export async function dispatchPrepTask(args: {
  jobId: string;
  input: BuildFrozenScriptInput;
  priority: PrepPriority;
  windowIndex?: number;
  windowCount?: number;
}): Promise<{ taskId: string; result: CpuRunResult }> {
  const pdfStoragePath = args.input.pdfStoragePath;
  if (!pdfStoragePath) throw new Error("modal prep requires a pdfStoragePath");
  const taskId = prepTaskIdFor(args.jobId, args.priority);
  const payload: PrepTaskPayload = {
    jobId: args.jobId,
    pdfStoragePath,
    uploadId: uploadIdFromContentPath(pdfStoragePath),
    packInput: prepPackInput(args.input),
    windowIndex: args.priority === "opening" ? 0 : args.windowIndex,
    ...(args.windowCount != null ? { windowCount: args.windowCount } : {}),
    priority: args.priority,
    openingFirst: args.priority === "opening",
  };
  await enqueueCpuTask({
    id: taskId,
    kind: "prep",
    jobId: args.jobId,
    uploadId: payload.uploadId,
    inputPath: pdfStoragePath,
    outputPath:
      args.priority === "opening" ? prepOpeningSectionsPath(args.jobId) : frozenSectionsPath(args.jobId),
    payload,
  });
  const result = await runCpuTask(taskId);
  return { taskId, result };
}

/**
 * How long a prep row may sit without a container ever claiming it before
 * the waiter gives up and the caller falls back to local prep.
 *
 * Measured Modal CPU cold wait was at most 2.8 s over the last day
 * (`/workspace/ech28-sizing-30dec.md`, the 30 Dec 2026 sizing review), so a
 * row no container has picked up within that ceiling is not coming: the
 * placement that accepted it is wedged or the container side never ran
 * (for example a test endpoint that answers 202 and executes nothing).
 * Waiting out the full work budget in that state only delayed first audio
 * behind a pack the local path produces identically.
 */
export const MODAL_CPU_UNCLAIMED_PREP_WAIT_MS = 2_800;

/**
 * Poll one prep row until it settles. True only on `done`. The deadline is
 * the row's own work clock when claimed, bounded by the caller's timeout.
 *
 * A row a container has claimed keeps that work budget. "Claimed" here
 * means the container side took the row: the orchestrator's placement
 * claim alone leaves the status `claimed` with `started_at` still null,
 * and only the adopting container's heartbeat sets it. While the row is
 * still queued (never claimed by a container — queued, or placement-
 * claimed but never started), the wait stops once the row has been queued
 * longer than {@link MODAL_CPU_UNCLAIMED_PREP_WAIT_MS} and this returns
 * false, so {@link runModalPrep} throws (opening) or falls back to the
 * local pack (background) instead of polling to the work budget.
 */
export async function awaitPrepTask(
  taskId: string,
  timeoutMs: number = cpuWorkBudgetSeconds("prep") * 1000
): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  let firstUnclaimedAt: number | null = null;
  let sawContainerStart = false;
  for (;;) {
    const row = await getCpuTask(taskId);
    if (!row) return false;
    if (row.status === "done") return true;
    if (row.status === "failed" || row.status === "cancelled") return false;
    const now = Date.now();
    const containerStarted = row.status === "claimed" && row.started_at != null;
    if (containerStarted) {
      sawContainerStart = true;
      firstUnclaimedAt = null;
    } else {
      firstUnclaimedAt ??= now;
      // The row's own queue clock, when it has one. `created_at` is whole
      // unix seconds, so the true enqueue moment is up to a second later
      // than the stored value; +1000ms keeps the measured ceiling honest
      // (we only stop once the row really has been queued that long). A
      // row this waiter already saw claimed is measured from the requeue
      // it observed instead, not from its original enqueue.
      const createdMs =
        !sawContainerStart && row.created_at != null
          ? row.created_at * 1000 + 1000
          : firstUnclaimedAt;
      const queuedSince = Math.min(firstUnclaimedAt, createdMs);
      if (now - queuedSince > MODAL_CPU_UNCLAIMED_PREP_WAIT_MS) {
        return false;
      }
    }
    const deadlineMs = row.deadline_at != null ? row.deadline_at * 1000 : null;
    if ((deadlineMs != null && deadlineMs <= now) || now >= until) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, CPU_ROW_POLL_MS));
  }
}

export interface LoadedPrepOpening {
  script: FrozenScript;
  /** True when the script on storage is the whole book, not the opening prefix. */
  complete: boolean;
  /** True for a windowed opening: the staging pair holds window 0 only, not the book. */
  windowed?: boolean;
  /** Seam state beside the staging pair, windowed openings only. */
  openingState?: PrepOpeningState | null;
  /** Window 0's chapters doc, windowed openings only. */
  chaptersDoc?: ChaptersDocument | null;
}

function parsePrepOpeningState(value: unknown): PrepOpeningState | null {
  if (!value || typeof value !== "object") return null;
  const state = value as Record<string, unknown>;
  if (
    typeof state.windowCount !== "number" ||
    typeof state.finalChapterIndex !== "number" ||
    typeof state.priorHadContent !== "boolean"
  ) {
    return null;
  }
  return {
    windowCount: state.windowCount,
    finalChapterIndex: state.finalChapterIndex,
    priorHadContent: state.priorHadContent,
  };
}

function parseChaptersDocumentJson(raw: string): ChaptersDocument | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const doc = parsed as ChaptersDocument;
    if (!Array.isArray(doc.chapters)) return null;
    return doc;
  } catch {
    return null;
  }
}

async function readJsonAt(path: string): Promise<unknown> {
  try {
    if (!(await fileExists(path))) return null;
    return JSON.parse((await downloadFile(path)).toString("utf8")) as unknown;
  } catch {
    return null;
  }
}

/** The merged chapters doc the windowed background wrote beside the final pair. */
export async function loadPrepChapters(jobId: string): Promise<ChaptersDocument | null> {
  try {
    const path = prepChaptersPath(jobId);
    if (!(await fileExists(path))) return null;
    return parseChaptersDocumentJson((await downloadFile(path)).toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * The opening result on storage. A finished final pair (small book, or the
 * background assembly already landed) wins over the staging pair.
 */
async function downloadIfPresent(path: string): Promise<Buffer | null> {
  try {
    return await downloadFile(path);
  } catch {
    return null;
  }
}

export async function loadPrepOpening(jobId: string): Promise<LoadedPrepOpening | null> {
  const sectionsPath = prepOpeningSectionsPath(jobId);
  const speakablePath = prepOpeningSpeakablePath(jobId);
  // Every opening object is read at once. Read one after another, these
  // storage round trips held the opening back after the Modal prep row was
  // already done (job bed9a342, 30 Dec 2026: opening written 20:33:21,
  // returned to the tick 20:33:36).
  const [final, openingSectionsBuf, openingSpeakableBuf, openingStateRaw, openingChaptersRaw] =
    await Promise.all([
      loadFrozenScript(jobId),
      downloadIfPresent(sectionsPath),
      downloadIfPresent(speakablePath),
      readJsonAt(prepOpeningStatePath(jobId)),
      downloadIfPresent(prepOpeningChaptersPath(jobId)),
    ]);
  if (final) return { script: { ...final, rebuilt: true }, complete: true };
  try {
    if (!openingSectionsBuf || !openingSpeakableBuf) return null;
    const sections = parseFrozenSectionsJson(openingSectionsBuf.toString("utf8"));
    if (!sections) return null;
    const speakable = openingSpeakableBuf.toString("utf8");
    if (!speakable.trim()) return null;
    const openingState = parsePrepOpeningState(openingStateRaw);
    const windowed = openingState != null && openingState.windowCount > 1;
    let openingChapters: ChaptersDocument | null = null;
    if (windowed && openingChaptersRaw) {
      try {
        openingChapters = parseChaptersDocumentJson(openingChaptersRaw.toString("utf8"));
      } catch {
        openingChapters = null;
      }
    }
    return {
      script: { speakable, sections, rebuilt: true },
      complete: false,
      ...(windowed ? { windowed: true, openingState, chaptersDoc: openingChapters } : {}),
    };
  } catch {
    return null;
  }
}

export interface ModalPrepOutcome {
  speakable: string;
  sections: FrozenScript["sections"];
  openingComplete: boolean;
  chaptersDoc: ChaptersDocument;
  /** Present while the opening is a prefix: resolves to the full script. */
  finishPack?: () => Promise<FrozenScript>;
  /**
   * Windowed openings only: the merged whole-book chapters doc once the
   * background lands, mirroring the local windowed path's `fullChaptersDoc`
   * so the playback walk anchors the full text against the full outline.
   */
  fullChaptersDoc?: () => Promise<ChaptersDocument>;
  /** True when the opening is window 0 of a multi-window book. */
  windowed?: boolean;
}

/**
 * The local windowed pipeline over the whole raw text: window 0, then
 * windows 1..K-1 with chapter offsets carried exactly as the yielding path
 * in `frozen-script.ts` carries them, stitched by
 * `assembleWindowedResults`. Shared by the container's background
 * dispatch and by the orchestrator fallback when a windowed background
 * row cannot produce the final pair, where repacking the opening
 * speakable (window 0 alone) would silently truncate the book.
 */
function localWindowedFull(
  rawText: string,
  loadedChapters: ChaptersDocument | null,
  packInput: BuildFrozenScriptInput
): { script: FrozenScript; chaptersDoc: ChaptersDocument } {
  const windows = splitRawTextIntoWindows(rawText, packInput.prepWindowWords);
  const results: PrepWindowResult[] = [];
  const first = prepWindow(windows[0]!, {
    loadedChapters,
    packInput,
    isFirstWindow: true,
    chapterNumberOffset: 0,
    priorHadContent: false,
  });
  results.push(first);
  let chapterNumberOffset = first.finalChapterIndex;
  let priorHadContent = first.sections.length > 0;
  for (let i = 1; i < windows.length; i++) {
    const result = prepWindow(windows[i]!, {
      loadedChapters,
      packInput,
      isFirstWindow: false,
      chapterNumberOffset,
      priorHadContent,
    });
    chapterNumberOffset = result.finalChapterIndex;
    priorHadContent = priorHadContent || result.sections.length > 0;
    results.push(result);
  }
  const assembled = assembleWindowedResults(results, { rawLength: rawText.length });
  return {
    script: {
      speakable: assembled.speakable,
      sections: assembled.sections,
      rebuilt: true,
    },
    chaptersDoc: assembled.chaptersDoc,
  };
}

/**
 * Run prep on Modal CPU and return the opening script. The opening
 * dispatch is awaited; the background assembly is dispatched right after
 * it lands and completes through `finishPack`. A caller that did not ask
 * for `openingFirst` gets the full pack awaited here instead.
 *
 * Throws when Modal cannot produce the opening (unavailable, failed row,
 * empty result). The caller falls back to local prep; the pack is
 * deterministic, so the sections are identical either way.
 */
export async function runModalPrep(
  jobId: string,
  input: BuildFrozenScriptInput,
  loadedChapters: ChaptersDocument | null
): Promise<ModalPrepOutcome> {
  const chaptersDoc = loadedChapters ?? EMPTY_CHAPTERS;
  const opening = await dispatchPrepTask({ jobId, input, priority: "opening" });
  if (
    opening.result === "unavailable" ||
    opening.result === "failed" ||
    opening.result === "cancelled"
  ) {
    throw new Error(`modal prep opening dispatch ${opening.result}`);
  }
  if (!(await awaitPrepTask(opening.taskId, cpuPrepWaitMs()))) {
    throw new Error("modal prep opening did not finish");
  }
  const loaded = await loadPrepOpening(jobId);
  if (!loaded) throw new Error("modal prep opening produced no script");
  if (loaded.complete) {
    return {
      speakable: loaded.script.speakable,
      sections: loaded.script.sections,
      openingComplete: true,
      chaptersDoc,
    };
  }
  // A windowed opening carries window 0's chapters doc, exactly as the
  // local windowed opening does; the merged doc follows via fullChaptersDoc.
  const openingChaptersDoc = loaded.chaptersDoc ?? chaptersDoc;
  let localWindowedCache: Promise<{ script: FrozenScript; chaptersDoc: ChaptersDocument }> | null =
    null;
  const getLocalWindowed = () => {
    localWindowedCache ??= (async () => {
      const rawText =
        input.rawText ??
        (input.pdfStoragePath
          ? (await downloadFile(input.pdfStoragePath)).toString("utf8")
          : "");
      return localWindowedFull(rawText, loadedChapters, input);
    })();
    return localWindowedCache;
  };

  // Background full-book assembly. Posted only now, so it can never delay
  // this book's opening — and never another book's.
  // Posting the background dispatch is not awaited: the placement POST can
  // take seconds, and the opening script is already on storage. The opening
  // returns now; finishPack awaits this dispatch before it polls the
  // background row.
  const backgroundDispatch: Promise<string | null> = dispatchPrepTask({
    jobId,
    input,
    priority: "background",
  }).then(
    (dispatched) => dispatched.taskId,
    (err: unknown) => {
      console.warn(
        `[Job ${jobId}] modal prep background dispatch failed, local pack:`,
        err instanceof Error ? err.message : err
      );
      return null;
    }
  );
  const finishPack = async (): Promise<FrozenScript> => {
    const backgroundTaskId = await backgroundDispatch;
    if (backgroundTaskId && (await awaitPrepTask(backgroundTaskId, cpuPrepWaitMs()))) {
      const full = await loadFrozenScript(jobId);
      if (full) return { ...full, rebuilt: true };
    }
    // The background row failed, was never claimed, or never posted. The
    // pack is deterministic, given identical inputs: re-run the local
    // windowed pipeline from the raw text for a windowed opening (whose
    // staging speakable is window 0 alone), or the identical single-pass
    // pipeline the container ran for a single-pass opening.
    //
    // The single-pass fallback must repack from the raw text, not from
    // the staging speakable: `runSinglePassPrep` resolves chapters
    // (`resolveFrozenChapters` may rebuild an invalid stored outline)
    // before building units, while repacking from speakable used the
    // stored outline's pairs directly. When those differ the fallback
    // partitions differently from the opening pack already dispatched,
    // and the by-index swap to the full pack repeats/skips text at the
    // seam. Same raw text + same chapters + same pack input (plan
    // included) ⇒ the container's sections byte for byte.
    if (loaded.windowed) {
      return (await getLocalWindowed()).script;
    }
    const rawText =
      input.rawText ??
      (input.pdfStoragePath
        ? (await downloadFile(input.pdfStoragePath)).toString("utf8")
        : "");
    const single = runSinglePassPrep(rawText, loadedChapters, input, false);
    return { speakable: single.speakable, sections: single.sections, rebuilt: true };
  };
  const fullChaptersDoc = loaded.windowed
    ? async (): Promise<ChaptersDocument> => {
        const backgroundTaskId = await backgroundDispatch;
        if (backgroundTaskId && (await awaitPrepTask(backgroundTaskId, cpuPrepWaitMs()))) {
          const stored = await loadPrepChapters(jobId);
          if (stored) return stored;
        }
        return (await getLocalWindowed()).chaptersDoc;
      }
    : undefined;

  if (input.openingFirst !== true) {
    const full = await finishPack();
    return {
      speakable: full.speakable,
      sections: full.sections,
      openingComplete: true,
      // The full pack is already in hand here, so its chapters doc is the
      // merged one, not window 0's.
      chaptersDoc: fullChaptersDoc ? await fullChaptersDoc() : openingChaptersDoc,
      ...(loaded.windowed ? { windowed: true } : {}),
    };
  }
  return {
    speakable: loaded.script.speakable,
    sections: loaded.script.sections,
    openingComplete: false,
    chaptersDoc: openingChaptersDoc,
    finishPack,
    ...(fullChaptersDoc ? { fullChaptersDoc } : {}),
    ...(loaded.windowed ? { windowed: true } : {}),
  };
}

function parsePrepPayload(row: CpuTaskRow): PrepTaskPayload {
  let parsed: Record<string, unknown> = {};
  try {
    const value = JSON.parse(row.payload_json || "{}") as unknown;
    if (value && typeof value === "object") parsed = value as Record<string, unknown>;
  } catch {
    // Validation below rejects the row.
  }
  const jobId = typeof parsed.jobId === "string" ? parsed.jobId : row.job_id;
  const pdfStoragePath =
    typeof parsed.pdfStoragePath === "string" ? parsed.pdfStoragePath : row.input_path;
  if (!jobId || !pdfStoragePath) throw new Error("prep task payload is missing a path");
  const packInput =
    parsed.packInput && typeof parsed.packInput === "object"
      ? (parsed.packInput as FrozenPrepPackInput)
      : null;
  if (!packInput || typeof packInput.maxChars !== "number") {
    throw new Error("prep task payload is missing pack input");
  }
  const priority: PrepPriority = parsed.priority === "background" ? "background" : "opening";
  return {
    jobId,
    pdfStoragePath,
    uploadId: typeof parsed.uploadId === "string" ? parsed.uploadId : null,
    packInput,
    windowIndex: typeof parsed.windowIndex === "number" ? parsed.windowIndex : undefined,
    windowCount: typeof parsed.windowCount === "number" ? parsed.windowCount : undefined,
    priority,
    openingFirst: parsed.openingFirst === true || priority === "opening",
  };
}

async function prepJobStopped(jobId: string): Promise<boolean> {
  const row = await queryOne<{ status: string; deleted_at: number | null }>(
    `SELECT status, deleted_at FROM jobs WHERE id = ?`,
    [jobId]
  );
  if (!row) return true;
  return row.deleted_at != null || row.status === "cancelled";
}

/** One file this dispatch publishes beside the speakable/sections pair. */
interface PrepOutputFile {
  name: string;
  body: Buffer;
  contentType: string;
}

/**
 * The single-pass pipeline over the whole book: chapter resolution, the
 * deterministic clean, protected-heading restore, the speakable pass,
 * front-matter stripping, unit building, and the pack. An opening pack is
 * capped at `OPENING_PACK_SECTIONS`; a background pack is the full pack.
 * This is the one-window behaviour, unchanged.
 */
function runSinglePassPrep(
  rawText: string,
  loadedChapters: ChaptersDocument | null,
  packInput: BuildFrozenScriptInput,
  opening: boolean
): { speakable: string; sections: FrozenScript["sections"] } {
  const chaptersDoc = resolveFrozenChapters(rawText, loadedChapters);
  const chapterPairs = chapterPairsFor(chaptersDoc);
  const protectLines = chapterPairs?.map((chapter) => chapter.match);
  const cleaned = deterministicCleanText(rawText, protectLines);
  const restored = protectLines?.length
    ? restoreProtectedHeadingBreaks(cleaned, protectLines)
    : cleaned;
  const speakable = toSpeakableText(restored, {
    normalizeTitles: packInput.normalizeTitles,
  });
  const spoken = stripNarrationFrontMatter(speakable);
  const units = buildBookUnits(spoken, chapterPairs);
  const sections = packSectionsFromUnits(
    spoken,
    units,
    packInput,
    chapterPairs,
    opening ? OPENING_PACK_SECTIONS : undefined
  );
  return { speakable: spoken, sections };
}

/**
 * Container side of one prep row: download the book text, run the same
 * windowed pipeline the local prep worker and the yielding fallback run
 * (`prepWindow` per structural window, `assembleWindowedResults` to
 * stitch), and write the staging or final pair to object storage. Lease
 * and cancellation fencing mirror the master task.
 *
 * - Opening dispatch on a multi-window book runs window 0 only (the
 *   front-matter / printed-contents skip lives there, with its full
 *   window of lookahead) and writes window 0's speakable/sections to the
 *   staging pair, plus the seam state (`finalChapterIndex`,
 *   `priorHadContent`, window count) and window 0's chapters doc beside
 *   it. A one-window book keeps the single pass and writes the final pair
 *   when the opening pack holds the whole book.
 * - Background dispatch recomputes window 0, runs windows 1..K-1 in order
 *   carrying `chapterNumberOffset` and `priorHadContent` exactly as the
 *   local yielding path does, assembles them, and writes the final
 *   `speakable.txt` / `sections.json` plus the merged chapters doc beside
 *   them. A one-window book keeps the single-pass full pack.
 */
export async function executePrepTask(row: CpuTaskRow): Promise<void> {
  const payload = parsePrepPayload(row);
  const packInput = payload.packInput as BuildFrozenScriptInput;
  const rawText = (await downloadFile(payload.pdfStoragePath)).toString("utf8");
  const loadedChapters = payload.uploadId ? await readUploadChapters(payload.uploadId) : null;
  const opening = payload.priority === "opening";

  const windows = splitRawTextIntoWindows(rawText, packInput.prepWindowWords);
  let speakable: string;
  let sections: FrozenScript["sections"];
  // An opening prefix stays in staging so a later tick never mistakes it
  // for the whole book; anything else is the final pair.
  let staging = false;
  const extras: PrepOutputFile[] = [];

  if (windows.length > 1 && opening) {
    const first = prepWindow(windows[0]!, {
      loadedChapters,
      packInput,
      isFirstWindow: true,
      chapterNumberOffset: 0,
      priorHadContent: false,
    });
    speakable = first.speakable;
    sections = first.sections;
    staging = true;
    const state: PrepOpeningState = {
      windowCount: windows.length,
      finalChapterIndex: first.finalChapterIndex,
      priorHadContent: first.sections.length > 0,
    };
    extras.push(
      {
        name: PREP_OPENING_STATE_NAME,
        body: Buffer.from(JSON.stringify(state), "utf8"),
        contentType: "application/json",
      },
      {
        name: PREP_OPENING_CHAPTERS_NAME,
        body: Buffer.from(JSON.stringify(first.chaptersDoc), "utf8"),
        contentType: "application/json",
      }
    );
  } else if (windows.length > 1) {
    // Background: recompute window 0 (identical, deterministic), then run
    // the remaining windows in order with the offsets chained exactly as
    // the local yielding path chains them.
    const assembled = localWindowedFull(rawText, loadedChapters, packInput);
    speakable = assembled.script.speakable;
    sections = assembled.script.sections;
    extras.push({
      name: PREP_CHAPTERS_NAME,
      body: Buffer.from(JSON.stringify(assembled.chaptersDoc), "utf8"),
      contentType: "application/json",
    });
  } else {
    const single = runSinglePassPrep(rawText, loadedChapters, packInput, opening);
    speakable = single.speakable;
    sections = single.sections;
    staging = opening && sections.length >= OPENING_PACK_SECTIONS;
  }

  if (!(await heartbeatCpuTask(row.id, row.owner_token || ""))) {
    throw new Error("cpu lease lost before publish");
  }
  if (await prepJobStopped(payload.jobId)) throw new Error("job cancelled before publish");

  const prefix = frozenScriptPrefix(payload.jobId);
  const sectionsName = staging ? PREP_OPENING_SECTIONS_NAME : "sections.json";
  const speakableName = staging ? PREP_OPENING_SPEAKABLE_NAME : "speakable.txt";
  const files: PrepOutputFile[] = [
    {
      name: speakableName,
      body: Buffer.from(speakable, "utf8"),
      contentType: "text/plain; charset=utf-8",
    },
    {
      name: sectionsName,
      body: Buffer.from(JSON.stringify(sections), "utf8"),
      contentType: "application/json",
    },
    ...extras,
  ];
  await Promise.all(
    files.map((file) => uploadFile(prefix, file.name, file.body, file.contentType))
  );
  if (await prepJobStopped(payload.jobId)) {
    await Promise.all(
      files.map((file) => deleteFile(`${prefix}/${file.name}`).catch(() => undefined))
    );
    throw new Error("job cancelled before publish");
  }
}
