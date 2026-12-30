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
 * `prep-windows.ts` does not exist yet, so the "windows" are the existing
 * opening/full split: window 0 is the opening pack
 * (`OPENING_PACK_SECTIONS`), and the full-book assembly is the background
 * dispatch. When windowed prep lands it fills `windowIndex`/`windowCount`
 * per window and dispatches each as its own background row.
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
  chapterPairsFor,
  hasWorkerBlockingFit,
  packSectionsFromUnits,
  resolveFrozenChapters,
  type BuildFrozenScriptInput,
  type FrozenPrepPackInput,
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

const EMPTY_CHAPTERS: ChaptersDocument = { version: 1, source: "heading-lines", chapters: [] };

export function prepOpeningSectionsPath(jobId: string): string {
  return `${frozenScriptPrefix(jobId)}/${PREP_OPENING_SECTIONS_NAME}`;
}

export function prepOpeningSpeakablePath(jobId: string): string {
  return `${frozenScriptPrefix(jobId)}/${PREP_OPENING_SPEAKABLE_NAME}`;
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
    pdfStoragePath: input.pdfStoragePath,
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
 * Poll one prep row until it settles. True only on `done`. The deadline is
 * the row's own work clock when claimed, bounded by the caller's timeout.
 */
export async function awaitPrepTask(
  taskId: string,
  timeoutMs: number = cpuWorkBudgetSeconds("prep") * 1000
): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const row = await getCpuTask(taskId);
    if (!row) return false;
    if (row.status === "done") return true;
    if (row.status === "failed" || row.status === "cancelled") return false;
    const now = Date.now();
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
}

/**
 * The opening result on storage. A finished final pair (small book, or the
 * background assembly already landed) wins over the staging pair.
 */
export async function loadPrepOpening(jobId: string): Promise<LoadedPrepOpening | null> {
  const final = await loadFrozenScript(jobId);
  if (final) return { script: { ...final, rebuilt: true }, complete: true };
  const sectionsPath = prepOpeningSectionsPath(jobId);
  const speakablePath = prepOpeningSpeakablePath(jobId);
  try {
    if (!(await fileExists(sectionsPath)) || !(await fileExists(speakablePath))) return null;
    const sections = parseFrozenSectionsJson((await downloadFile(sectionsPath)).toString("utf8"));
    if (!sections) return null;
    const speakable = (await downloadFile(speakablePath)).toString("utf8");
    if (!speakable.trim()) return null;
    return { script: { speakable, sections, rebuilt: true }, complete: false };
  } catch {
    return null;
  }
}

function packFullFromSpeakable(
  speakable: string,
  input: BuildFrozenScriptInput,
  loadedChapters: ChaptersDocument | null
): FrozenScript {
  const spoken = stripNarrationFrontMatter(speakable);
  const pairs = chapterPairsFor(loadedChapters ?? EMPTY_CHAPTERS);
  const units = buildBookUnits(spoken, pairs);
  return {
    speakable: spoken,
    sections: packSectionsFromUnits(spoken, units, input, pairs),
    rebuilt: true,
  };
}

export interface ModalPrepOutcome {
  speakable: string;
  sections: FrozenScript["sections"];
  openingComplete: boolean;
  chaptersDoc: ChaptersDocument;
  /** Present while the opening is a prefix: resolves to the full script. */
  finishPack?: () => Promise<FrozenScript>;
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

  // Background full-book assembly. Posted only now, so it can never delay
  // this book's opening — and never another book's.
  let backgroundTaskId: string | null = null;
  try {
    const dispatched = await dispatchPrepTask({ jobId, input, priority: "background" });
    backgroundTaskId = dispatched.taskId;
  } catch (err) {
    console.warn(
      `[Job ${jobId}] modal prep background dispatch failed, local pack:`,
      err instanceof Error ? err.message : err
    );
  }
  const finishPack = async (): Promise<FrozenScript> => {
    if (backgroundTaskId && (await awaitPrepTask(backgroundTaskId, cpuPrepWaitMs()))) {
      const full = await loadFrozenScript(jobId);
      if (full) return { ...full, rebuilt: true };
    }
    // The background row failed or never posted. The pack is deterministic
    // from the opening speakable the container already wrote.
    return packFullFromSpeakable(loaded.script.speakable, input, loadedChapters);
  };

  if (input.openingFirst !== true) {
    const full = await finishPack();
    return {
      speakable: full.speakable,
      sections: full.sections,
      openingComplete: true,
      chaptersDoc,
    };
  }
  return {
    speakable: loaded.script.speakable,
    sections: loaded.script.sections,
    openingComplete: false,
    chaptersDoc,
    finishPack,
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

/**
 * Container side of one prep row: download the book text, run the same
 * chapter resolution / clean / speakable / pack the local prep worker
 * runs, and write the staging or final pair to object storage. Lease and
 * cancellation fencing mirror the master task.
 */
export async function executePrepTask(row: CpuTaskRow): Promise<void> {
  const payload = parsePrepPayload(row);
  const packInput = payload.packInput as BuildFrozenScriptInput;
  const rawText = (await downloadFile(payload.pdfStoragePath)).toString("utf8");
  const loadedChapters = payload.uploadId ? await readUploadChapters(payload.uploadId) : null;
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
  const opening = payload.priority === "opening";
  const sections = packSectionsFromUnits(
    spoken,
    units,
    packInput,
    chapterPairs,
    opening ? OPENING_PACK_SECTIONS : undefined
  );

  if (!(await heartbeatCpuTask(row.id, row.owner_token || ""))) {
    throw new Error("cpu lease lost before publish");
  }
  if (await prepJobStopped(payload.jobId)) throw new Error("job cancelled before publish");

  // An opening prefix stays in staging so a later tick never mistakes it
  // for the whole book; anything else is the final pair.
  const prefix = frozenScriptPrefix(payload.jobId);
  const openingIncomplete = opening && sections.length >= OPENING_PACK_SECTIONS;
  const sectionsName = openingIncomplete ? PREP_OPENING_SECTIONS_NAME : "sections.json";
  const speakableName = openingIncomplete ? PREP_OPENING_SPEAKABLE_NAME : "speakable.txt";
  await Promise.all([
    uploadFile(
      prefix,
      speakableName,
      Buffer.from(spoken, "utf8"),
      "text/plain; charset=utf-8"
    ),
    uploadFile(
      prefix,
      sectionsName,
      Buffer.from(JSON.stringify(sections), "utf8"),
      "application/json"
    ),
  ]);
  if (await prepJobStopped(payload.jobId)) {
    await deleteFile(`${prefix}/${sectionsName}`).catch(() => undefined);
    await deleteFile(`${prefix}/${speakableName}`).catch(() => undefined);
    throw new Error("job cancelled before publish");
  }
}
