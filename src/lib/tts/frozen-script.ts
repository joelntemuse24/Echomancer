/**
 * Freeze the take-home script once, then reuse it on every later tick.
 *
 * Re-running `toSpeakableText` + `splitTextForTts` on each claim can desync
 * stored `sections/NNNN.mp3` from the in-memory index. The first claim writes
 * `speakable.txt` and `sections.json` under the job prefix; later ticks load
 * those objects and synthesize `sections[i].text`.
 *
 * Fish / clone / Edge Whole-book jobs freeze the cleaned speakable before
 * `packSpeakableSections`.
 */

import { createHash } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { SHARE_ENV, Worker } from "node:worker_threads";
import { downloadFile, fileExists, uploadFile } from "@/lib/storage";
import { queryOne } from "@/lib/turso";
import { fenceLegacyPrepTasksForJob } from "@/lib/cpu/tasks";
import {
  type BookChapter,
  type ChaptersDocument,
  restoreProtectedHeadingBreaks,
} from "@/lib/book-chapters";
import { readUploadChapters } from "@/lib/uploads/chapters-store";
import { stripNarrationFrontMatter } from "@/lib/tts/front-matter";
import {
  chapterPairsFor,
  finishPackedSections,
  formatPrepWindowLog,
  hasWorkerBlockingFit,
  packOptions,
  prepWindow,
  resolveFrozenChapters,
  resolvePackChars,
  splitOpts,
  type BuildFrozenScriptInput,
  type FrozenPrepWorkerJob,
  type FrozenPrepWorkerMessage,
  type FrozenPrepPackInput,
  type PrepWindowResult,
} from "@/lib/tts/frozen-pack";
import {
  assembleWindowedResults,
  splitRawTextIntoWindows,
} from "@/lib/tts/prep-windows";
import {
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
import type { FrozenSection } from "@/lib/tts/types";

export type { BuildFrozenScriptInput } from "@/lib/tts/frozen-pack";
export { PREP_WINDOW_WORDS, splitRawTextIntoWindows } from "@/lib/tts/prep-windows";

export const FROZEN_SPEAKABLE_NAME = "speakable.txt";
export const FROZEN_SECTIONS_NAME = "sections.json";
export const FROZEN_PLAN_NAME = "pack-plan.json";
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

const inflightFrozenPersists = new Set<Promise<void>>();

/**
 * Wait for detached frozen-script persists to land. A tick can return
 * before its pack persist finishes (the opening sections dispatch while
 * `sections.json` uploads in the background), and tests reuse job ids
 * across cases while wiping storage between them: a persist that lands
 * after the wipe would resurrect the previous test's pack for the next
 * test's first tick. Draining before the wipe keeps each test's frozen
 * script its own. Production job ids are unique, so this is test-only.
 */
export async function awaitFrozenPersistsForTests(): Promise<boolean> {
  let waited = false;
  while (inflightFrozenPersists.size > 0) {
    waited = true;
    await Promise.allSettled([...inflightFrozenPersists]);
  }
  return waited;
}

export function frozenScriptPrefix(jobId: string): string {
  return `audiobooks/${jobId}`;
}

export function frozenSpeakablePath(jobId: string): string {
  return `${frozenScriptPrefix(jobId)}/${FROZEN_SPEAKABLE_NAME}`;
}

export function frozenSectionsPath(jobId: string): string {
  return `${frozenScriptPrefix(jobId)}/${FROZEN_SECTIONS_NAME}`;
}

export function frozenPlanPath(jobId: string): string {
  return `${frozenScriptPrefix(jobId)}/${FROZEN_PLAN_NAME}`;
}

type FrozenPlanIdentity = {
  version: 1;
  planId: string;
  packInput: FrozenPrepPackInput;
  openingSections: FrozenSection[];
  openingCount: number;
  openingComplete: boolean;
  blockingFit: boolean;
  rawHash: string;
  chaptersHash: string;
};

function hashText(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function parsePlanIdentity(raw: Buffer): FrozenPlanIdentity | null {
  try {
    const parsed = JSON.parse(raw.toString("utf8")) as Partial<FrozenPlanIdentity> | null;
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.version !== 1 || typeof parsed.planId !== "string") return null;
    if (!parsed.packInput || typeof parsed.packInput.maxChars !== "number") return null;
    if (typeof parsed.openingCount !== "number" || typeof parsed.openingComplete !== "boolean") return null;
    if (typeof parsed.blockingFit !== "boolean") return null;
    if (typeof parsed.rawHash !== "string" || typeof parsed.chaptersHash !== "string") return null;
    if (!Array.isArray(parsed.openingSections)) return null;
    const openingSections = parsed.openingSections.filter(isFrozenSection);
    if (openingSections.length !== parsed.openingSections.length) return null;
    if (openingSections.some((section, index) => section.index !== index)) return null;
    if (openingSections.length !== parsed.openingCount) return null;
    return {
      version: 1,
      planId: parsed.planId,
      packInput: parsed.packInput as FrozenPrepPackInput,
      openingSections,
      openingCount: parsed.openingCount,
      openingComplete: parsed.openingComplete,
      blockingFit: parsed.blockingFit,
      rawHash: parsed.rawHash,
      chaptersHash: parsed.chaptersHash,
    };
  } catch {
    return null;
  }
}

async function readPlanIdentity(jobId: string): Promise<FrozenPlanIdentity | null> {
  try {
    if (!(await fileExists(frozenPlanPath(jobId)))) return null;
    return parsePlanIdentity(await downloadFile(frozenPlanPath(jobId)));
  } catch {
    return null;
  }
}

function isCreateConflict(err: unknown): boolean {
  const conflict = err as { code?: string; $metadata?: { httpStatusCode?: number } };
  return conflict.code === "EEXIST" || conflict.$metadata?.httpStatusCode === 412;
}

function planIdentityFor(
  input: BuildFrozenScriptInput,
  built: FrozenScript,
  openingComplete: boolean,
  loadedChapters: ChaptersDocument | null
): FrozenPlanIdentity {
  const packInput = serialPackInput(input);
  const rawHash = hashText(input.rawText ?? "");
  const chaptersHash = hashText(JSON.stringify(loadedChapters ?? null));
  const planId = hashText(
    JSON.stringify({
      version: 1,
      packInput,
      rawHash,
      chaptersHash,
      openingSections: built.sections,
      openingComplete,
    })
  );
  return {
    version: 1,
    planId,
    packInput,
    openingSections: built.sections,
    openingCount: built.sections.length,
    openingComplete,
    blockingFit: hasWorkerBlockingFit(input),
    rawHash,
    chaptersHash,
  };
}

async function claimPlanIdentity(
  jobId: string,
  identity: FrozenPlanIdentity
): Promise<{ won: boolean; identity: FrozenPlanIdentity }> {
  const prefix = frozenScriptPrefix(jobId);
  try {
    await uploadFile(
      prefix,
      FROZEN_PLAN_NAME,
      Buffer.from(JSON.stringify(identity), "utf8"),
      "application/json",
      { createOnly: true }
    );
    return { won: true, identity };
  } catch (err) {
    if (!isCreateConflict(err)) throw err;
    const winner = parsePlanIdentity(await downloadFile(frozenPlanPath(jobId)));
    if (!winner) {
      throw new Error(`[Job ${jobId}] stored frozen plan is unreadable`);
    }
    return { won: winner.planId === identity.planId, identity: winner };
  }
}

function inputFromPlanIdentity(
  plan: FrozenPlanIdentity,
  baseInput: BuildFrozenScriptInput,
  rawText: string,
  loadedChapters: ChaptersDocument | null
): BuildFrozenScriptInput {
  return {
    ...plan.packInput,
    rawText,
    chaptersDoc: loadedChapters,
    deferPersist: baseInput.deferPersist,
    deferPlaybackChapters: baseInput.deferPlaybackChapters,
    openingFirst: !plan.openingComplete,
    ...(plan.blockingFit
      ? {
          fitSecondSection: baseInput.fitSecondSection,
          fitThirdSection: baseInput.fitThirdSection,
          fitNextSection: baseInput.fitNextSection,
        }
      : {}),
  };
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
  chapters?: { match: string; title: string }[],
  maxSections?: number
): Promise<FrozenScript> {
  const spoken = stripNarrationFrontMatter(speakable);
  const packed = packOptions(spoken, input, chapters);
  let sections = await packSpeakableSectionsYielding(
    packed.spoken,
    packed.maxChars,
    splitOpts(packed, input, maxSections)
  );
  if (maxSections == null) {
    sections = finishPackedSections(sections, input, packed.hardMaxChars);
  }
  return {
    speakable: spoken,
    sections,
    rebuilt: true,
  };
}

type PrepOutcome = {
  built: FrozenScript;
  openingComplete: boolean;
  chaptersDoc: ChaptersDocument;
  /** Full pack, present only while the opening pack is a prefix. */
  fullPack?: () => Promise<FrozenScript>;
  /**
   * Whole-book chapters document once the full pack lands. Present only
   * on the windowed path, whose opening carries window 0's outline alone;
   * the playback-chapter walk must anchor against the full text/doc.
   */
  fullChaptersDoc?: () => Promise<ChaptersDocument>;
  windowed?: boolean;
};

function yieldToLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/**
 * Test-only switch for the yielding fallback. Production failures are
 * per-job (see `prepWithWorker`): the shared worker is terminated and the
 * slot cleared, so the next book respawns it instead of losing off-thread
 * prep for the rest of the process.
 */
let prepWorkerDisabledForTests = false;

export function setFrozenPrepWorkerDisabledForTests(disabled: boolean): void {
  prepWorkerDisabledForTests = disabled;
}

function prepWorkerExecArgv(): string[] {
  const argv = [...process.execArgv];
  // The production worker runs under tsx, whose loader is already in
  // execArgv. A host without it (tests) still needs the loader for the
  // TypeScript worker entry.
  if (!argv.some((arg) => arg.includes("tsx"))) argv.push("--import", "tsx");
  return argv;
}

function serialPackInput(input: BuildFrozenScriptInput): FrozenPrepPackInput {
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

type WorkerOpeningMessage = Extract<FrozenPrepWorkerMessage, { type: "opening" }>;
type WorkerFullPayload = { script: FrozenScript; chaptersDoc: ChaptersDocument };

type PendingPrepJob = {
  id: number;
  jobId: string;
  worker: Worker;
  cleanedLogged: boolean;
  openingCtx: WorkerOpeningMessage | null;
  settledOpening: boolean;
  settledFull: boolean;
  resolveOpening: (message: WorkerOpeningMessage) => void;
  rejectOpening: (err: unknown) => void;
  resolveFull: (payload: WorkerFullPayload) => void;
  rejectFull: (err: unknown) => void;
};

type SharedPrepWorker = {
  worker: Worker;
  ready: Promise<void>;
  resolveReady: () => void;
  rejectReady: (err: unknown) => void;
  readySettled: boolean;
  terminated: boolean;
};

/**
 * One long-lived prep worker for the whole process, spawned on first use
 * (or by `warmFrozenPrepWorker` at take-home worker startup) and reused by
 * every later book. Spawning per book reloads tsx and the module graph
 * before any text is touched, which made small books slower to first
 * audio. Jobs run one at a time in the worker (message order) and replies
 * carry the job id, so concurrent books route correctly; a book whose
 * opening has landed keeps its full-pack promise while the next job waits
 * behind it in the worker's port queue, exactly as one CPU thread must.
 *
 * The worker is `ref`ed while a job is in flight and `unref`ed when idle,
 * so it never holds a test runner or a shutting-down process open.
 */
let sharedPrepWorker: SharedPrepWorker | null = null;
const pendingPrepJobs = new Map<number, PendingPrepJob>();
let nextPrepJobId = 1;

function failPendingPrepJob(pending: PendingPrepJob, err: unknown): void {
  pendingPrepJobs.delete(pending.id);
  if (!pending.settledOpening) {
    pending.settledOpening = true;
    pending.rejectOpening(err);
  }
  if (!pending.settledFull) {
    pending.settledFull = true;
    pending.rejectFull(err instanceof Error ? err : new Error(String(err)));
  }
}

function failPendingPrepJobsForWorker(shared: SharedPrepWorker, err: unknown): void {
  for (const pending of [...pendingPrepJobs.values()]) {
    if (pending.worker === shared.worker) failPendingPrepJob(pending, err);
  }
}

function maybeUnrefPrepWorker(shared: SharedPrepWorker): void {
  if (sharedPrepWorker !== shared || shared.terminated) return;
  const busy = [...pendingPrepJobs.values()].some((pending) => pending.worker === shared.worker);
  if (!busy) {
    try {
      shared.worker.unref();
    } catch {
      // Already unrefed or terminating; nothing to release.
    }
  }
}

/**
 * Terminate a shared worker and clear the slot, so the next book respawns
 * a fresh one. Every job still pending on it fails: jobs whose opening
 * already landed recompute the full pack on the yielding path, and jobs
 * with no opening yet fall back to yielding prep for that book.
 */
function terminateSharedPrepWorker(shared: SharedPrepWorker, err: unknown): void {
  if (shared.terminated) return;
  shared.terminated = true;
  if (sharedPrepWorker === shared) sharedPrepWorker = null;
  if (!shared.readySettled) {
    shared.readySettled = true;
    shared.rejectReady(err instanceof Error ? err : new Error(String(err)));
  }
  failPendingPrepJobsForWorker(shared, err);
  try {
    shared.worker.unref();
  } catch {
    // Terminating below releases the handle either way.
  }
  void shared.worker.terminate().catch(() => undefined);
}

function handlePrepWorkerMessage(
  shared: SharedPrepWorker,
  message: FrozenPrepWorkerMessage
): void {
  if (message.type === "ready") {
    if (!shared.readySettled) {
      shared.readySettled = true;
      shared.resolveReady();
      maybeUnrefPrepWorker(shared);
    }
    return;
  }
  const pending = pendingPrepJobs.get(message.id);
  if (!pending || pending.worker !== shared.worker) return;
  if (message.type === "cleaned") {
    if (!pending.cleanedLogged) {
      pending.cleanedLogged = true;
      console.log(`[Job ${pending.jobId}] clean deterministic`);
    }
    return;
  }
  if (message.type === "error") {
    // The job's own prep threw. Terminate the worker rather than trusting
    // its state for the next book; pending jobs fail to their fallbacks
    // and the next book respawns.
    terminateSharedPrepWorker(
      shared,
      new Error(`frozen prep worker: ${message.message}`)
    );
    return;
  }
  if (message.type === "opening") {
    pending.openingCtx = message;
    if (!pending.settledOpening) {
      pending.settledOpening = true;
      pending.resolveOpening(message);
    }
    return;
  }
  // full
  pendingPrepJobs.delete(pending.id);
  if (!pending.settledFull) {
    pending.settledFull = true;
    pending.resolveFull({
      script: { speakable: message.speakable, sections: message.sections, rebuilt: true },
      chaptersDoc: message.chaptersDoc,
    });
  }
  maybeUnrefPrepWorker(shared);
}

function ensureSharedPrepWorker(): SharedPrepWorker {
  if (sharedPrepWorker && !sharedPrepWorker.terminated) return sharedPrepWorker;
  const worker = new Worker(new URL("./frozen-prep-worker.ts", import.meta.url), {
    execArgv: prepWorkerExecArgv(),
    // The worker is long-lived, but prep code reads env at call time
    // (`kokoroCpuSectionPlan`, `stripNarrationFrontMatter`). The default
    // env copy would freeze the spawn-time values for the process's life;
    // share the parent's env so prep reads exactly what the main thread
    // sees, as the old per-book spawn and the yielding fallback do.
    env: SHARE_ENV,
  });
  let resolveReady!: () => void;
  let rejectReady!: (err: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  // A warm call may be the only awaiter; keep a rejection before any job
  // posts from surfacing as unhandled. Awaiters of `ready` still see it.
  void ready.catch(() => undefined);
  const shared: SharedPrepWorker = {
    worker,
    ready,
    resolveReady,
    rejectReady,
    readySettled: false,
    terminated: false,
  };
  sharedPrepWorker = shared;
  worker.on("message", (message: FrozenPrepWorkerMessage) =>
    handlePrepWorkerMessage(shared, message)
  );
  worker.on("error", (err) => {
    terminateSharedPrepWorker(shared, err);
  });
  worker.on("exit", (code) => {
    if (sharedPrepWorker === shared) sharedPrepWorker = null;
    shared.terminated = true;
    const err = new Error(`frozen prep worker exited ${code}`);
    if (!shared.readySettled) {
      shared.readySettled = true;
      shared.rejectReady(err);
    }
    failPendingPrepJobsForWorker(shared, err);
  });
  return shared;
}

/**
 * Start (or join) the shared prep worker and wait until its module graph
 * has loaded. The take-home worker calls this at startup so no book pays
 * the spawn. Resolves even if the worker fails: the next job then tries a
 * fresh worker and falls back to yielding prep if that also fails.
 */
export async function warmFrozenPrepWorker(): Promise<void> {
  if (prepWorkerDisabledForTests) return;
  let shared: SharedPrepWorker;
  try {
    shared = ensureSharedPrepWorker();
  } catch {
    return;
  }
  try {
    shared.worker.ref();
  } catch {
    // A terminating worker needs no ref.
  }
  try {
    await shared.ready;
  } catch {
    return;
  } finally {
    maybeUnrefPrepWorker(shared);
  }
}

/** Terminate the shared prep worker, if any. Later books respawn it. */
export async function shutdownFrozenPrepWorker(): Promise<void> {
  const shared = sharedPrepWorker;
  if (!shared) return;
  sharedPrepWorker = null;
  shared.terminated = true;
  const err = new Error("frozen prep worker shutdown");
  if (!shared.readySettled) {
    shared.readySettled = true;
    shared.rejectReady(err);
  }
  failPendingPrepJobsForWorker(shared, err);
  await shared.worker.terminate().catch(() => undefined);
}

/**
 * Run chapter resolution, clean, speakable, and the pack on the shared
 * prep worker thread. Resolves with the opening pack as soon as that
 * message arrives; the full pack follows on the returned `fullPack`.
 * Throws only before the built pack is ready — a worker that dies after
 * the opening has its full pack recomputed here with the yielding packer,
 * so results never change. A failure terminates the shared worker and
 * clears its slot; the caller falls back to yielding prep for this book
 * and the next book respawns the worker.
 */
async function prepWithWorker(
  jobId: string,
  input: BuildFrozenScriptInput,
  loadedChapters: ChaptersDocument | null
): Promise<PrepOutcome> {
  const openingFirst = input.openingFirst === true;
  const shared = ensureSharedPrepWorker();
  await shared.ready;
  if (shared.terminated || sharedPrepWorker !== shared) {
    throw new Error("frozen prep worker unavailable");
  }
  const id = nextPrepJobId++;
  let resolveOpening!: (message: WorkerOpeningMessage) => void;
  let rejectOpening!: (err: unknown) => void;
  let resolveFull!: (payload: WorkerFullPayload) => void;
  let rejectFull!: (err: unknown) => void;
  const openingPromise = new Promise<WorkerOpeningMessage>((resolve, reject) => {
    resolveOpening = resolve;
    rejectOpening = reject;
  });
  const fullPayloadPromise = new Promise<WorkerFullPayload>((resolve, reject) => {
    resolveFull = resolve;
    rejectFull = reject;
  });
  const pending: PendingPrepJob = {
    id,
    jobId,
    worker: shared.worker,
    cleanedLogged: false,
    openingCtx: null,
    settledOpening: false,
    settledFull: false,
    resolveOpening,
    rejectOpening,
    resolveFull,
    rejectFull,
  };
  pendingPrepJobs.set(id, pending);
  try {
    shared.worker.ref();
  } catch {
    // Terminating; the ready check above already passed.
  }
  const job: FrozenPrepWorkerJob = {
    type: "job",
    id,
    jobId,
    rawText: input.rawText ?? "",
    loadedChapters,
    packInput: serialPackInput(input),
    openingFirst,
    openingSections: OPENING_PACK_SECTIONS,
  };
  try {
    shared.worker.postMessage(job);
  } catch (err) {
    failPendingPrepJob(pending, err);
    terminateSharedPrepWorker(shared, err);
    throw err;
  }
  void openingPromise.catch(() => undefined);
  // A worker that dies after its opening leaves the full pack to the
  // yielding path. The single-pass opening speakable is the whole book,
  // so it can be repacked directly; a windowed opening speakable is
  // window 0 only, so that fallback re-runs windowed prep from raw text.
  const fullOutcomePromise: Promise<WorkerFullPayload> = fullPayloadPromise.catch(
    async (err) => {
      if (!pending.openingCtx) throw err;
      if (pending.openingCtx.windowed) {
        const yielded = await prepYielding(jobId, input, loadedChapters);
        const script = yielded.openingComplete
          ? yielded.built
          : await yielded.fullPack!();
        const chaptersDoc = yielded.fullChaptersDoc
          ? await yielded.fullChaptersDoc()
          : yielded.chaptersDoc;
        return { script, chaptersDoc };
      }
      const pairs = chapterPairsFor(pending.openingCtx.chaptersDoc);
      const script = await packFromSpeakableYielding(
        pending.openingCtx.speakable,
        input,
        pairs
      );
      return { script, chaptersDoc: pending.openingCtx.chaptersDoc };
    }
  );
  const fullPromise: Promise<FrozenScript> = fullOutcomePromise.then(
    (payload) => payload.script
  );
  void fullPromise.catch(() => undefined);
  void fullOutcomePromise.catch(() => undefined);
  try {
    if (!openingFirst) {
      const payload = await fullPayloadPromise;
      return { built: payload.script, openingComplete: true, chaptersDoc: payload.chaptersDoc };
    }
    const opening = await openingPromise;
    if (opening.openingComplete) {
      const script = await fullPromise;
      return { built: script, openingComplete: true, chaptersDoc: opening.chaptersDoc };
    }
    return {
      built: { speakable: opening.speakable, sections: opening.sections, rebuilt: true },
      openingComplete: false,
      chaptersDoc: opening.chaptersDoc,
      fullPack: () => fullPromise,
      ...(opening.windowed
        ? {
            windowed: true,
            fullChaptersDoc: async () =>
              (await fullOutcomePromise).chaptersDoc,
          }
        : {}),
    };
  } catch (err) {
    // Worker-originated failures already terminated the shared worker in
    // the handlers above. Belt and braces: drop this job's entry and
    // terminate its worker if it is somehow still the shared one.
    pendingPrepJobs.delete(id);
    if (sharedPrepWorker === shared && !shared.terminated) {
      terminateSharedPrepWorker(shared, err);
    } else {
      maybeUnrefPrepWorker(shared);
    }
    throw err;
  }
}

/**
 * The same prep on the main thread, yielding between stages and inside unit
 * building and the pack loop. Used when fit functions keep the work here and
 * when a prep worker cannot start. No single stretch runs the whole book.
 */
async function prepYielding(
  jobId: string,
  input: BuildFrozenScriptInput,
  loadedChapters: ChaptersDocument | null
): Promise<PrepOutcome> {
  await yieldToLoop();
  // Structural windowed prep, the yielding twin of the worker path:
  // window 0 returns as the opening while the rest pack behind yields
  // between windows. One window (or no opening-first ask) keeps the
  // single pass below byte-identical.
  if (input.openingFirst === true) {
    const windows = splitRawTextIntoWindows(input.rawText ?? "", input.prepWindowWords);
    if (windows.length > 1) {
      const results: PrepWindowResult[] = [];
      let cleanedLogged = false;
      const logWindow = (result: PrepWindowResult) =>
        console.log(
          formatPrepWindowLog(jobId, result.window, windows.length, result.words, result.timings)
        );
      const first = prepWindow(windows[0]!, {
        loadedChapters,
        packInput: input,
        isFirstWindow: true,
        chapterNumberOffset: 0,
        priorHadContent: false,
        onCleaned: () => {
          if (!cleanedLogged) {
            cleanedLogged = true;
            console.log(`[Job ${jobId}] clean deterministic`);
          }
        },
      });
      results.push(first);
      logWindow(first);
      let fullCache: Promise<{
        script: FrozenScript;
        chaptersDoc: ChaptersDocument;
      }> | null = null;
      const getFull = () => {
        fullCache ??= (async () => {
          let chapterNumberOffset = first.finalChapterIndex;
          let priorHadContent = first.sections.length > 0;
          for (let i = 1; i < windows.length; i++) {
            await yieldToLoop();
            const result = prepWindow(windows[i]!, {
              loadedChapters,
              packInput: input,
              isFirstWindow: false,
              chapterNumberOffset,
              priorHadContent,
            });
            chapterNumberOffset = result.finalChapterIndex;
            priorHadContent = priorHadContent || result.sections.length > 0;
            results.push(result);
            logWindow(result);
          }
          const assembled = assembleWindowedResults(results, {
            rawLength: (input.rawText ?? "").length,
          });
          return {
            script: {
              speakable: assembled.speakable,
              sections: assembled.sections,
              rebuilt: true,
            } satisfies FrozenScript,
            chaptersDoc: assembled.chaptersDoc,
          };
        })();
        return fullCache;
      };
      return {
        built: { speakable: first.speakable, sections: first.sections, rebuilt: true },
        openingComplete: false,
        chaptersDoc: first.chaptersDoc,
        windowed: true,
        fullPack: async () => (await getFull()).script,
        fullChaptersDoc: async () => (await getFull()).chaptersDoc,
      };
    }
  }
  const chaptersDoc = resolveFrozenChapters(input.rawText ?? "", loadedChapters);
  await yieldToLoop();
  const chapterPairs = chapterPairsFor(chaptersDoc);
  const protectLines = chapterPairs?.map((chapter) => chapter.match);
  const cleaned = frozenCleanText(jobId, input, protectLines);
  await yieldToLoop();
  const speakable = toSpeakableText(cleaned, {
    normalizeTitles: input.normalizeTitles,
  });
  await yieldToLoop();
  if (input.openingFirst !== true) {
    const built = await packFromSpeakableYielding(speakable, input, chapterPairs);
    return { built, openingComplete: true, chaptersDoc };
  }
  const opening = await packFromSpeakableYielding(
    speakable,
    input,
    chapterPairs,
    OPENING_PACK_SECTIONS
  );
  if (opening.sections.length < OPENING_PACK_SECTIONS) {
    const built = await packFromSpeakableYielding(speakable, input, chapterPairs);
    return { built, openingComplete: true, chaptersDoc };
  }
  return {
    built: opening,
    openingComplete: false,
    chaptersDoc,
    fullPack: () => packFromSpeakableYielding(speakable, input, chapterPairs),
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
  script: Pick<FrozenScript, "speakable" | "sections">,
  options?: { planId?: string }
): Promise<void> {
  if (options?.planId) {
    const identity = await readPlanIdentity(jobId);
    if (!identity || identity.planId !== options.planId) {
      throw new Error(`[Job ${jobId}] frozen plan identity changed`);
    }
  }
  const prefix = frozenScriptPrefix(jobId);
  const sections = Buffer.from(JSON.stringify(script.sections));
  const speakable = Buffer.from(script.speakable, "utf8");
  const writeSpeakable = async (): Promise<void> => {
    try {
      await uploadFile(prefix, FROZEN_SPEAKABLE_NAME, speakable,
        "text/plain; charset=utf-8", { createOnly: true });
    } catch (err) {
      if (!isCreateConflict(err)) throw err;
      const existing = await downloadFile(frozenSpeakablePath(jobId));
      if (!existing.equals(speakable)) {
        throw new Error(`[Job ${jobId}] conflicting frozen speakable discarded`);
      }
    }
  };
  try {
    await uploadFile(prefix, FROZEN_SECTIONS_NAME, sections, "application/json", { createOnly: true });
  } catch (err) {
    if (!isCreateConflict(err)) throw err;
    const winner = await downloadFile(frozenSectionsPath(jobId));
    if (!winner.equals(sections)) {
      throw new Error(`[Job ${jobId}] conflicting frozen pack discarded`);
    }
    // A crash between the create-only sections PUT and speakable upload
    // left an incomplete pair. An identical retry repairs the missing file.
    await writeSpeakable();
    return;
  }
  await writeSpeakable();
}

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
const inflightPlaybackAnchors = new Set<Promise<void>>();
const inflightPlaybackSchedules = new Set<Promise<void>>();

/** Wait for detached playback-chapter walks before storage is wiped. */
export async function awaitPlaybackChapterWalksForTests(): Promise<boolean> {
  let waited = false;
  while (inflightPlaybackAnchors.size > 0 || inflightPlaybackSchedules.size > 0) {
    waited = true;
    await Promise.allSettled([
      ...inflightPlaybackAnchors,
      ...inflightPlaybackSchedules,
    ]);
  }
  return waited;
}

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
  inflightPlaybackAnchors.add(pending);
  void pending.then(() => inflightPlaybackAnchors.delete(pending));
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
  inflightPlaybackAnchors.add(pending);
  void pending.then(() => inflightPlaybackAnchors.delete(pending));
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
  initialInput: BuildFrozenScriptInput
): Promise<FrozenScript> {
  const uploadId = uploadIdFromContentPath(initialInput.pdfStoragePath);
  const chaptersPromise =
    initialInput.chaptersDoc !== undefined
      ? Promise.resolve(initialInput.chaptersDoc)
      : uploadId
        ? readUploadChapters(uploadId)
        : Promise.resolve(null);
  const rawPromise =
    initialInput.rawText !== undefined
      ? Promise.resolve(initialInput.rawText)
      : initialInput.pdfStoragePath
        ? downloadFile(initialInput.pdfStoragePath).then((buf) => buf.toString("utf8"))
        : Promise.resolve("");
  const [rawText, loadedChapters] = await Promise.all([rawPromise, chaptersPromise]);
  const baseInput: BuildFrozenScriptInput = { ...initialInput, rawText };

  // Rows from the removed Modal prep path may still be running in an old
  // container. Its final PUT is unconditional and checks only its lease,
  // so clear those claims before any local plan or final is published.
  await fenceLegacyPrepTasksForJob(jobId);
  const existingFinal = await loadFrozenScript(jobId).catch(() => null);
  if (existingFinal) return existingFinal;

  let input = baseInput;
  const existingPlan = await readPlanIdentity(jobId);
  if (existingPlan) {
    input = inputFromPlanIdentity(existingPlan, baseInput, rawText, loadedChapters);
  }

  let outcome: PrepOutcome;
  let built: FrozenScript;
  let openingComplete = false;
  let chaptersDoc: ChaptersDocument;
  let identity: FrozenPlanIdentity;
  for (let attempt = 0; ; attempt += 1) {
    // Chapter resolution, clean, speakable, and packing run off this thread so
    // warm pings and GPU replies keep flowing while a big book is prepared.
    // Storage stays here; only text crosses to the worker.
    const prepStartedAt = Date.now();
    const lagMonitor = (() => {
      try {
        const monitor = monitorEventLoopDelay({ resolution: 10 });
        monitor.enable();
        return monitor;
      } catch {
        return null;
      }
    })();
    const localPrep = (): Promise<PrepOutcome> =>
      !prepWorkerDisabledForTests && !hasWorkerBlockingFit(input)
        ? prepWithWorker(jobId, input, loadedChapters).catch(async (err: unknown) => {
            // Per-job fallback only: the failed worker was terminated and
            // its slot cleared, so a later book respawns it rather than
            // losing off-thread prep for the rest of the process.
            console.warn(
              `[Job ${jobId}] prep worker unavailable, yielding on main thread:`,
              err instanceof Error ? err.message : err
            );
            return prepYielding(jobId, input, loadedChapters);
          })
        : prepYielding(jobId, input, loadedChapters);
    try {
      outcome = await localPrep();
    } catch (err) {
      lagMonitor?.disable();
      throw err;
    }
    built = outcome.built;
    openingComplete = outcome.openingComplete;
    chaptersDoc = outcome.chaptersDoc;
    const pack = resolvePackChars(built.speakable, input);
    const first = built.sections[0]?.text.length ?? 0;
    const max = built.sections.reduce(
      (n, s) => Math.max(n, s.text.length),
      0
    );
    console.log(
      `[Job ${jobId}] pack evenFanout=${pack.evenFanout ?? "off"} sections=${built.sections.length} target=${pack.maxChars} first=${first} max=${max}${openingComplete ? "" : " opening"}`
    );
    if (lagMonitor) {
      lagMonitor.disable();
      console.log(
        `[Job ${jobId}] prep event-loop lag max_ms=${Math.round(lagMonitor.max / 1_000_000)} opening_ms=${Date.now() - prepStartedAt}`
      );
    }

    const ownIdentity = planIdentityFor(input, built, openingComplete, loadedChapters);
    const claimed = await claimPlanIdentity(jobId, ownIdentity);
    if (!claimed.won) {
      const winnerFinal = await loadFrozenScript(jobId).catch(() => null);
      if (winnerFinal) return winnerFinal;
      if (attempt >= 2) {
        throw new Error(`[Job ${jobId}] frozen plan did not converge`);
      }
      input = inputFromPlanIdentity(claimed.identity, baseInput, rawText, loadedChapters);
      continue;
    }
    identity = claimed.identity;
    break;
  }

  let persistFailure: unknown;
  const persistBuilt = (script: FrozenScript) =>
    persistFrozenScript(jobId, script, { planId: identity.planId }).then(() => {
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
  const fullPackFn = outcome.fullPack;
  const finishPack = openingComplete || !fullPackFn
    ? undefined
    : (async () => {
        if (finishPackGateForTests) await finishPackGateForTests;
        const full = await fullPackFn();
        if (JSON.stringify(full.sections.slice(0, built.sections.length)) !== JSON.stringify(built.sections)) {
          throw new Error("Full pack differs from the rendered opening");
        }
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
  inflightFrozenPersists.add(persist);
  const forgetPersist = () => {
    inflightFrozenPersists.delete(persist);
  };
  void persist.then(forgetPersist, forgetPersist);
  const anchoredText = built.speakable;
  const sourceChapters = chaptersDoc?.chapters ?? [];
  const schedule = (
    sections: FrozenScript["sections"],
    anchoredTextOverride?: string,
    sourceChaptersOverride?: BookChapter[]
  ) =>
    schedulePlaybackChapters(jobId, (token) =>
      writeAnchoredPlaybackChapters(
        jobId,
        token,
        anchoredTextOverride ?? anchoredText,
        sourceChaptersOverride ?? sourceChapters,
        sections
      )
    );
  if (!input.deferPersist && !finishPack) await persist;
  if (!input.deferPlaybackChapters) {
    const ready = finishPack ?? Promise.resolve(built);
    if (input.deferPersist || finishPack) {
      const scheduleWork = ready
        .then(async (script) => {
          if (persistFailure !== undefined) return;
          // A windowed opening anchors only window 0; once the full pack
          // lands, anchor the whole book against the full text and the
          // merged outline instead.
          if (outcome.fullChaptersDoc) {
            const fullDoc = await outcome.fullChaptersDoc().catch(() => null);
            if (persistFailure === undefined) {
              schedule(
                script.sections,
                script.speakable,
                fullDoc?.chapters ?? sourceChapters
              );
            }
            return;
          }
          schedule(script.sections);
        })
        .catch(() => undefined);
      inflightPlaybackSchedules.add(scheduleWork);
      void scheduleWork.then(() => inflightPlaybackSchedules.delete(scheduleWork));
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
