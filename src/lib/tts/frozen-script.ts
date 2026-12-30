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

import { monitorEventLoopDelay } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import { downloadFile, fileExists, uploadFile } from "@/lib/storage";
import { queryOne } from "@/lib/turso";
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
  hasWorkerBlockingFit,
  packOptions,
  resolveFrozenChapters,
  resolvePackChars,
  splitOpts,
  type BuildFrozenScriptInput,
  type FrozenPrepWorkerInput,
  type FrozenPrepWorkerMessage,
} from "@/lib/tts/frozen-pack";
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
};

function yieldToLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/**
 * Set once a prep worker fails to start or dies before the built pack is
 * ready. Later books in this process use the yielding main-thread prep
 * instead of paying a doomed spawn per book.
 */
let prepWorkerDisabled = false;

function prepWorkerExecArgv(): string[] {
  const argv = [...process.execArgv];
  // The production worker runs under tsx, whose loader is already in
  // execArgv. A host without it (tests) still needs the loader for the
  // TypeScript worker entry.
  if (!argv.some((arg) => arg.includes("tsx"))) argv.push("--import", "tsx");
  return argv;
}

function serialPackInput(input: BuildFrozenScriptInput): FrozenPrepWorkerInput["packInput"] {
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

type WorkerOpeningMessage = Extract<FrozenPrepWorkerMessage, { type: "opening" }>;
type WorkerFullPayload = { script: FrozenScript; chaptersDoc: ChaptersDocument };

/**
 * Run chapter resolution, clean, speakable, and the pack on a worker thread.
 * Resolves with the opening pack as soon as that message arrives; the full
 * pack follows on the returned `fullPack`. Throws only before the built pack
 * is ready — a worker that dies after the opening has its full pack recomputed
 * here with the yielding packer, so results never change.
 */
async function prepWithWorker(
  jobId: string,
  input: BuildFrozenScriptInput,
  loadedChapters: ChaptersDocument | null
): Promise<PrepOutcome> {
  const openingFirst = input.openingFirst === true;
  const workerData: FrozenPrepWorkerInput = {
    rawText: input.rawText ?? "",
    loadedChapters,
    packInput: serialPackInput(input),
    openingFirst,
    openingSections: OPENING_PACK_SECTIONS,
  };
  const worker = new Worker(new URL("./frozen-prep-worker.ts", import.meta.url), {
    workerData,
    execArgv: prepWorkerExecArgv(),
  });
  let cleanedLogged = false;
  let openingCtx: WorkerOpeningMessage | null = null;
  let settledOpening = false;
  let settledFull = false;
  let fullReceived = false;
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
  const fail = (err: unknown) => {
    if (!settledOpening) {
      settledOpening = true;
      rejectOpening(err);
    }
    if (!settledFull) {
      settledFull = true;
      rejectFull(err instanceof Error ? err : new Error(String(err)));
    }
  };
  worker.on("message", (message: FrozenPrepWorkerMessage) => {
    if (message.type === "cleaned") {
      if (!cleanedLogged) {
        cleanedLogged = true;
        console.log(`[Job ${jobId}] clean deterministic`);
      }
      return;
    }
    if (message.type === "error") {
      fail(new Error(`frozen prep worker: ${message.message}`));
      return;
    }
    if (message.type === "opening") {
      openingCtx = message;
      if (!settledOpening) {
        settledOpening = true;
        resolveOpening(message);
      }
      return;
    }
    fullReceived = true;
    if (!settledFull) {
      settledFull = true;
      resolveFull({
        script: { speakable: message.speakable, sections: message.sections, rebuilt: true },
        chaptersDoc: message.chaptersDoc,
      });
    }
    void worker.terminate();
  });
  worker.on("error", (err) => {
    fail(err);
  });
  worker.on("exit", (code) => {
    if (fullReceived) return;
    if (code !== 0) {
      fail(new Error(`frozen prep worker exited ${code}`));
    } else if (!settledOpening) {
      fail(new Error("frozen prep worker exited before the opening pack"));
    } else if (!settledFull) {
      fail(new Error("frozen prep worker exited before the full pack"));
    }
  });
  void openingPromise.catch(() => undefined);
  const fullPromise: Promise<FrozenScript> = fullPayloadPromise.then(
    (payload) => payload.script,
    async (err) => {
      if (!openingCtx) throw err;
      const pairs = chapterPairsFor(openingCtx.chaptersDoc);
      return packFromSpeakableYielding(openingCtx.speakable, input, pairs);
    }
  );
  void fullPromise.catch(() => undefined);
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
    };
  } catch (err) {
    void worker.terminate();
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
  let outcome: PrepOutcome;
  try {
    if (!prepWorkerDisabled && !hasWorkerBlockingFit(input)) {
      outcome = await prepWithWorker(jobId, input, loadedChapters).catch(
        async (err: unknown) => {
          prepWorkerDisabled = true;
          console.warn(
            `[Job ${jobId}] prep worker unavailable, yielding on main thread:`,
            err instanceof Error ? err.message : err
          );
          return prepYielding(jobId, input, loadedChapters);
        }
      );
    } else {
      outcome = await prepYielding(jobId, input, loadedChapters);
    }
  } catch (err) {
    lagMonitor?.disable();
    throw err;
  }
  const built = outcome.built;
  const openingComplete = outcome.openingComplete;
  const chaptersDoc = outcome.chaptersDoc;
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
  const fullPackFn = outcome.fullPack;
  const finishPack = openingComplete || !fullPackFn
    ? undefined
    : (async () => {
        if (finishPackGateForTests) await finishPackGateForTests;
        const full = await fullPackFn();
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
