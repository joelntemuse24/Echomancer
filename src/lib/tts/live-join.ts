import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  copyFile,
  downloadFile,
  downloadFileToPath,
  downloadFileWithEtag,
  fileExists,
  isStoragePreconditionFailed,
  listFiles,
  readObjectStat,
  uploadFile,
  uploadFileFromPath,
} from "@/lib/storage";
import { mapPool } from "@/lib/async-pool";
import { jobScratchDir } from "@/lib/tts/job-scratch";
import { omnivoicePlaysBeforeMaster } from "@/lib/tts/providers/omnivoice-config";
import { muxChaptersIntoMp3, type Id3Chapter } from "@/lib/tts/id3-chapters";
import {
  loadFrozenSectionOutline,
  playbackChapterAnchor,
  PLAYBACK_CHAPTERS_NAME,
} from "@/lib/tts/frozen-script";
import {
  chapterSpansFromSections,
  playbackChaptersWithTimes,
  type PlaybackChapter,
} from "@/lib/player/playback-chapters";
import {
  HLS_PLAYLIST_CONTENT_TYPE,
  hlsEventPlaylist,
  readHlsPlaylist,
  type LiveSegment,
} from "@/lib/player/live-playlist";
import {
  commitLiveUpload,
  planLiveSegments,
  reconcilePublished,
  remoteIsFinishedBook,
} from "@/lib/tts/live-publish";
import {
  appendMasteredSection,
  appendMasteredSections,
  COPY_JOIN_MIN_SECONDS,
  indexMp3Packets,
  joinMasteredMp3s,
  mp3IndexedDuration,
  publishedPrefix,
  STABLE_HOLD_SECONDS,
  type LiveJoinCursor,
} from "@/lib/tts/section-master";
import { spawnFfmpeg } from "@/lib/tts/stream-finalize";
import { resolveConcatCrossfadeMs } from "@/lib/tts/crossfade-audio";
import type { JobSegment, SectionJoinKind } from "@/lib/tts/types";

/**
 * One Kokoro book was joining `full.mp3` on the shared take-home worker all
 * night and stalling every other book's ffmpeg. Set this to move that join
 * off the worker. Section files still publish here. The end concat still runs.
 * Default off: the worker keeps the rolling join.
 */
export function kokoroSkipsWorkerLiveJoin(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.KOKORO_ISOLATE_IO === "1";
}

const STATE_FILE = "live-join.json";
const PLAYLIST_FILE = "live.m3u8";
const SECTION_PARTS_MARK = "#ECH-PARTS:section";

export type LiveJoinState = LiveJoinCursor & {
  joined: number;
  publishedBytes: number;
  stable: boolean;
};

export type LiveJoinResult = {
  path: string;
  joined: number;
  totalSeconds: number;
  sectionStarts: number[];
  durationSeconds: number;
  chapters: PlaybackChapter[];
};

type Memory = {
  audio: Buffer;
  cursor: LiveJoinCursor;
  joined: number;
  lastPiece: string;
  crossfadeMs: number;
};

const queues = new Map<string, Promise<unknown>>();
const memory = new Map<string, Memory>();
const latest = new Map<string, Parameters<typeof extendLiveJoin>[0]>();
const superseded = new Set<string>();

type UploadSlot = {
  sealed: boolean;
  pending: Promise<void> | null;
};

const uploads = new Map<string, UploadSlot>();
const inflightLiveJoins = new Set<Promise<unknown>>();
const inflightPlaylists = new Set<Promise<unknown>>();

/** Wait for detached live-join and playlist writes before storage is wiped. */
export async function awaitLiveJoinWorkForTests(): Promise<boolean> {
  let waited = false;
  while (true) {
    const pendingUploads = [...uploads.values()]
      .map((slot) => slot.pending)
      .filter((promise): promise is Promise<void> => promise != null);
    if (
      inflightLiveJoins.size === 0 &&
      inflightPlaylists.size === 0 &&
      pendingUploads.length === 0
    ) {
      return waited;
    }
    waited = true;
    await Promise.allSettled([
      ...inflightLiveJoins,
      ...inflightPlaylists,
      ...pendingUploads,
    ]);
  }
}

function uploadSlot(jobId: string): UploadSlot {
  let slot = uploads.get(jobId);
  if (!slot) {
    slot = { sealed: false, pending: null };
    uploads.set(jobId, slot);
  }
  return slot;
}

function openLiveUpload(jobId: string): { finish: () => void } | null {
  const slot = uploadSlot(jobId);
  if (slot.sealed || superseded.has(jobId) || slot.pending) return null;
  let finish!: () => void;
  slot.pending = new Promise<void>((resolve) => {
    finish = () => {
      if (!slot.pending) return;
      slot.pending = null;
      resolve();
    };
  });
  return { finish };
}

/** Wait for a rolling PUT that already started, and refuse one that has not. */
export async function sealLiveJoinUploads(jobId: string): Promise<void> {
  const slot = uploadSlot(jobId);
  slot.sealed = true;
  const pending = slot.pending;
  if (pending) await pending.catch(() => undefined);
}

/**
 * Sections scored in one copy-join. One ffmpeg pass over this many files
 * replaces a serial append per section, which was one `copy-joined` every
 * few seconds and held the next Kokoro wave until the queue drained.
 */
export const LIVE_JOIN_BATCH = 16;

/**
 * How long a finish or a lease handback waits on the shared live-join queue.
 * A section-parts book does not wait at all. A rolling flush that is still
 * going after this falls through to the streamed concat.
 */
export const LIVE_JOIN_AWAIT_MS = 20_000;

export function liveJoinAwaitMs(): number {
  const raw = Number(process.env.LIVE_JOIN_AWAIT_MS ?? String(LIVE_JOIN_AWAIT_MS));
  if (!Number.isFinite(raw) || raw < 0) return LIVE_JOIN_AWAIT_MS;
  return Math.min(120_000, Math.floor(raw));
}

/**
 * The wait ended. Distinct from a finished call that returned null:
 * null means there was nothing to publish.
 */
export const LIVE_JOIN_TIMED_OUT: unique symbol = Symbol("LIVE_JOIN_TIMED_OUT");

export function isLiveJoinTimedOut(
  value: unknown
): value is typeof LIVE_JOIN_TIMED_OUT {
  return value === LIVE_JOIN_TIMED_OUT;
}

/** The work's result, or {@link LIVE_JOIN_TIMED_OUT} when the wait ends first. */
export async function withDeadline<T>(
  work: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<T | typeof LIVE_JOIN_TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<T | typeof LIVE_JOIN_TIMED_OUT>((resolve, reject) => {
      timer = setTimeout(() => resolve(LIVE_JOIN_TIMED_OUT), Math.max(0, timeoutMs));
      if (signal) {
        onAbort = () => resolve(LIVE_JOIN_TIMED_OUT);
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
      work.then(resolve, reject);
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function enqueue<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
  const prev = queues.get(jobId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tracked = run.then(
    () => undefined,
    () => undefined
  );
  queues.set(jobId, tracked);
  inflightLiveJoins.add(tracked);
  void tracked.then(() => inflightLiveJoins.delete(tracked));
  return run;
}

/**
 * Wait for this book's live-join queue.
 * Returns false when `timeoutMs` elapses or `signal` aborts first.
 * With neither, waits until the queue settles.
 */
export async function awaitLiveJoin(
  jobId: string,
  timeoutMs?: number,
  signal?: AbortSignal
): Promise<boolean> {
  const pending = queues.get(jobId);
  if (!pending) return true;
  const settled = pending.then(
    () => true,
    () => true
  );
  if (timeoutMs === undefined && !signal) {
    await settled;
    return true;
  }
  const settledOrTimedOut = await withDeadline(
    settled,
    timeoutMs ?? liveJoinAwaitMs(),
    signal
  );
  return settledOrTimedOut === true;
}

function masteredPrefix(segments: JobSegment[], openingUnmastered = false): JobSegment[] {
  const byIndex = new Map(segments.map((segment) => [segment.index, segment]));
  const prefix: JobSegment[] = [];
  for (let index = 0; ; index++) {
    const segment = byIndex.get(index);
    if (!segment || segment.status !== "ready" || !segment.path.endsWith(".mp3")) break;
    // OmniVoice stores the solo opening sections for playback before the
    // CPU master. A section after that stays out until it is mastered.
    if (segment.mastered !== true && !(openingUnmastered && omnivoicePlaysBeforeMaster(index))) {
      break;
    }
    prefix.push(segment);
  }
  return prefix;
}

function audioPath(jobId: string): string {
  return path.join(jobScratchDir(jobId), "live.mp3");
}

async function readState(jobId: string): Promise<LiveJoinState | null> {
  try {
    const raw = await readFile(path.join(jobScratchDir(jobId), STATE_FILE), "utf8");
    const parsed = JSON.parse(raw) as LiveJoinState;
    if (!parsed || !Number.isInteger(parsed.joined) || !Array.isArray(parsed.sectionStarts)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function sectionFile(jobId: string, segment: JobSegment): Promise<string> {
  const dest = path.join(jobScratchDir(jobId), `sec-${String(segment.index).padStart(4, "0")}.mp3`);
  try {
    await readFile(dest);
    return dest;
  } catch {
    await mkdir(path.dirname(dest), { recursive: true });
    await downloadFileToPath(segment.path, dest);
    return dest;
  }
}

async function remoteFull(jobId: string): Promise<Buffer> {
  const key = `audiobooks/${jobId}/full.mp3`;
  if (!(await fileExists(key))) return Buffer.alloc(0);
  return downloadFile(key);
}

/** One start per section inside a copy-concatenated fold. */
export function foldSectionStarts(pieceStart: number, durations: readonly number[]): number[] {
  const starts: number[] = [];
  let at = pieceStart;
  for (const duration of durations) {
    starts.push(at);
    at += duration;
  }
  return starts;
}

/**
 * Replace the single start recorded for a folded piece with one start per
 * section in that piece. The piece start itself stays the first of them.
 */
export function cursorAfterFold(starts: readonly number[], durations: readonly number[]): number[] {
  if (durations.length <= 1) return [...starts];
  const pieceStart = starts[starts.length - 1] ?? 0;
  return [...starts.slice(0, -1), ...foldSectionStarts(pieceStart, durations)];
}

/** Append a start for each section that begins at `firstStart`. */
export function appendFoldStarts(
  starts: readonly number[],
  firstStart: number,
  durations: readonly number[]
): number[] {
  return [...starts, ...foldSectionStarts(firstStart, durations)];
}

async function fileDurations(files: readonly string[]): Promise<number[]> {
  const durations: number[] = [];
  for (const file of files) {
    durations.push(mp3IndexedDuration(await indexMp3Packets(await readFile(file))));
  }
  return durations;
}

async function forwardFold(files: string[], workDir: string): Promise<string> {
  await mkdir(workDir, { recursive: true });
  const list = path.join(workDir, "list.txt");
  await writeFile(list, files.map((file) => `file '${file.replace(/'/g, "'\\''")}'`).join("\n"));
  const out = path.join(workDir, "folded.mp3");
  await spawnFfmpeg(
    ["-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-write_xing", "0", out],
    60_000
  );
  return out;
}

async function reencodeTail(held: Buffer, files: string[], workDir: string): Promise<Buffer> {
  await mkdir(workDir, { recursive: true });
  const heldPath = path.join(workDir, "held.mp3");
  await writeFile(heldPath, held);
  const folded = await forwardFold([heldPath, ...files], workDir);
  const out = path.join(workDir, "tail.mp3");
  await spawnFfmpeg(
    ["-y", "-i", folded, "-c:a", "libmp3lame", "-b:a", "128k", "-write_xing", "0", out],
    60_000
  );
  return readFile(out);
}

/**
 * Stop queued live joins for this book. The batch already inside ffmpeg
 * finishes, then skips its upload. The final streamed concat can replace
 * the partial file without waiting for every remaining section.
 */
export function supersedeLiveJoin(jobId: string): void {
  superseded.add(jobId);
  latest.delete(jobId);
}

/** A later tick may publish again. The completion path is what supersedes. */
export function resumeLiveJoin(jobId: string): void {
  superseded.delete(jobId);
  const slot = uploads.get(jobId);
  if (slot) slot.sealed = false;
}

/**
 * True when the rolling file already contains this section.
 * `joined` is the count of sections copied in, so index 0 is included
 * once `joined` is at least 1.
 */
export async function liveJoinIncludesSection(jobId: string, index: number): Promise<boolean> {
  if (!Number.isInteger(index) || index < 0) return false;
  const resident = memory.get(jobId);
  if (resident && resident.joined > index) return true;
  const disk = await readState(jobId);
  return Boolean(disk && disk.joined > index);
}

/** True when the rolling file already contains every section. */
export async function liveJoinCovers(jobId: string, total: number): Promise<boolean> {
  if (total <= 0) return false;
  const resident = memory.get(jobId);
  if (resident && resident.joined >= total) return true;
  const disk = await readState(jobId);
  return Boolean(disk && disk.joined >= total);
}

/**
 * Append newly contiguous mastered sections. Short sections are held and
 * folded into the next piece, so bytes already published stay a prefix.
 *
 * Calls coalesce: a later snapshot for the same book replaces one that has
 * not started, and each pass copy-joins up to {@link LIVE_JOIN_BATCH}
 * sections. The returned promise resolves when this book's queue has caught
 * up to the newest snapshot, or when the book has been superseded.
 */
export async function extendLiveJoin(opts: {
  jobId: string;
  segments: JobSegment[];
  joinKinds: Array<SectionJoinKind | undefined>;
  crossfadeMs?: number;
  flush?: boolean;
  holdsLease?: () => Promise<boolean>;
}): Promise<LiveJoinResult | null> {
  if (superseded.has(opts.jobId)) return null;
  latest.set(opts.jobId, opts);
  return enqueue(opts.jobId, () => drainLiveJoin(opts.jobId));
}

async function drainLiveJoin(jobId: string): Promise<LiveJoinResult | null> {
  let last: LiveJoinResult | null = null;
  while (!superseded.has(jobId)) {
    const opts = latest.get(jobId);
    if (!opts) return last;
    const before = memory.get(jobId)?.joined ?? 0;
    const ready = masteredPrefix(opts.segments).length;
    if (before >= ready && opts.flush !== true) return last;
    const result = await extendBody(opts);
    if (result) last = result;
    const after = memory.get(jobId)?.joined ?? before;
    const still = masteredPrefix((latest.get(jobId) ?? opts).segments).length;
    if (after <= before || after >= still) return last;
  }
  return last;
}

async function extendBody(opts: {
  jobId: string;
  segments: JobSegment[];
  joinKinds: Array<SectionJoinKind | undefined>;
  crossfadeMs?: number;
  flush?: boolean;
  holdsLease?: () => Promise<boolean>;
}): Promise<LiveJoinResult | null> {
  if (superseded.has(opts.jobId)) return null;
  // Section parts are already the playlist. A folded join would rewrite
  // live/NNNN.mp3 and the playlist after a late master lands.
  if (await playlistUsesSectionParts(opts.jobId)) return null;
  const prefix = masteredPrefix(opts.segments);
  if (prefix.length === 0) return null;
  const crossfadeMs = opts.crossfadeMs ?? resolveConcatCrossfadeMs();
  const remote = await remoteFull(opts.jobId);
  if (remoteIsFinishedBook(remote)) return null;
  const joins = prefix.map(
    (segment, index) => opts.joinKinds[segment.index] ?? (index === 0 ? "chapter" : "paragraph")
  );
  const built = await joinPrefix(opts.jobId, prefix, joins, crossfadeMs, opts.flush === true);
  if (!built) return null;
  const published = await publishedPrefix(built.audio, opts.flush ? 0 : STABLE_HOLD_SECONDS);
  if (published.length === 0) {
    memory.set(opts.jobId, { ...built, crossfadeMs });
    return null;
  }
  const delta = reconcilePublished(remote, published);
  if (delta == null) {
    console.warn(`[Job ${opts.jobId}] live join refused: stored audio is not a prefix`);
    memory.delete(opts.jobId);
    return null;
  }
  const packets = await indexMp3Packets(published);
  const publishedSeconds = mp3IndexedDuration(packets);
  const state: LiveJoinState = {
    ...built.cursor,
    joined: built.joined,
    publishedBytes: published.length,
    stable: true,
    totalSeconds: built.cursor.totalSeconds,
  };
  if (delta.length > 0 || opts.flush) {
    // The gate opens before the lease read. A tick that seals during that
    // read waits for this PUT; a seal that already finished makes this
    // attempt refuse, so a stale `holdsLease` true cannot start a second PUT.
    const gate = openLiveUpload(opts.jobId);
    if (!gate) return null;
    const abort = new AbortController();
    const timer = setInterval(() => {
      void opts.holdsLease?.().then((ok) => {
        if (!ok) abort.abort();
      }).catch(() => abort.abort());
    }, 400);
    let aborted = false;
    try {
      if (superseded.has(opts.jobId)) return null;
      const heldBefore = opts.holdsLease ? await opts.holdsLease() : true;
      if (!heldBefore) return null;
      try {
        if (delta.length > 0) {
          await uploadFile(
            `audiobooks/${opts.jobId}`,
            "full.mp3",
            published,
            "audio/mpeg",
            { abortSignal: abort.signal }
          );
          await publishSegment(opts.jobId, remote, delta, abort.signal);
        }
        if (opts.flush) await writePlaylistEnd(opts.jobId, published, abort.signal);
      } catch (err) {
        aborted = abort.signal.aborted || (err instanceof Error && err.name === "AbortError");
        if (aborted) throw leaseLost();
        throw err;
      }
      const heldAfter = opts.holdsLease ? await opts.holdsLease() : true;
      if (!commitLiveUpload({ heldBefore, aborted, heldAfter })) throw leaseLost();
      await mkdir(jobScratchDir(opts.jobId), { recursive: true });
      await writeFile(audioPath(opts.jobId), built.audio);
      await writeFile(
        path.join(jobScratchDir(opts.jobId), STATE_FILE),
        JSON.stringify(state)
      );
      memory.set(opts.jobId, { ...built, crossfadeMs });
    } finally {
      clearInterval(timer);
      gate.finish();
    }
  } else {
    await mkdir(jobScratchDir(opts.jobId), { recursive: true });
    await writeFile(audioPath(opts.jobId), built.audio);
    await writeFile(
      path.join(jobScratchDir(opts.jobId), STATE_FILE),
      JSON.stringify(state)
    );
    memory.set(opts.jobId, { ...built, crossfadeMs });
  }
  return {
    path: `audiobooks/${opts.jobId}/full.mp3`,
    joined: state.joined,
    totalSeconds: state.totalSeconds,
    sectionStarts: state.sectionStarts,
    durationSeconds: Math.round(publishedSeconds),
    chapters: [],
  };
}

function leaseLost(): Error {
  const err = new Error("live join lost the lease");
  err.name = "LeaseLostError";
  return err;
}

function liveObjectUri(key: string, jobId: string): string | null {
  const prefix = `audiobooks/${jobId}/live/`;
  if (!key.startsWith(prefix)) return null;
  const name = key.slice(prefix.length);
  return /^\d{4}\.mp3$/.test(name) ? `live/${name}` : null;
}

async function loadLiveFiles(jobId: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  let keys: string[] = [];
  try {
    keys = await listFiles(`audiobooks/${jobId}/live`);
  } catch {
    return files;
  }
  for (const key of keys) {
    const uri = liveObjectUri(key, jobId);
    if (!uri) continue;
    files.set(uri, await downloadFile(key));
  }
  return files;
}

async function segmentSeconds(bytes: Buffer): Promise<number> {
  return mp3IndexedDuration(await indexMp3Packets(bytes));
}

/**
 * Write the new published slice and a playlist that names it. A segment
 * object that is already the right bytes is kept. A mismatch or a missing
 * playlist is rebuilt from the objects that match `full.mp3`.
 */
function sectionPartsPlaylist(
  segments: readonly LiveSegment[],
  bytes: number,
  complete: boolean
): string {
  return hlsEventPlaylist(segments, bytes, complete).replace(
    "#EXTM3U\n",
    `#EXTM3U\n${SECTION_PARTS_MARK}\n`
  );
}

/** Last playlist body this process wrote or read, so a later pass skips R2. */
const playlistBodies = new Map<string, string | null>();
const playlistEtags = new Map<string, string | null>();
const PLAYLIST_BODIES_MAX_JOBS = 32;

function rememberPlaylistBody(
  jobId: string,
  body: string | null,
  etag?: string | null
): void {
  playlistBodies.delete(jobId);
  playlistBodies.set(jobId, body);
  if (etag === undefined) {
    playlistEtags.delete(jobId);
  } else {
    playlistEtags.delete(jobId);
    playlistEtags.set(jobId, etag);
  }
  while (playlistBodies.size > PLAYLIST_BODIES_MAX_JOBS) {
    const oldest = playlistBodies.keys().next();
    if (oldest.done) break;
    playlistBodies.delete(oldest.value);
    playlistEtags.delete(oldest.value);
  }
}

function missingPlaylist(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const named = err as {
    name?: string;
    code?: string;
    Code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  if (named.code === "ENOENT" || named.code === "ENOTDIR") return true;
  const status = named.name || named.Code;
  if (status === "NotFound" || status === "NoSuchKey") return true;
  return named.$metadata?.httpStatusCode === 404;
}

async function playlistSnapshot(
  jobId: string,
  refresh = false
): Promise<{ text: string | null; etag: string | null; exists: boolean }> {
  const key = `audiobooks/${jobId}/${PLAYLIST_FILE}`;
  if (!refresh && playlistBodies.has(jobId) && playlistEtags.has(jobId)) {
    const text = playlistBodies.get(jobId) ?? null;
    const etag = playlistEtags.get(jobId) ?? null;
    return { text, etag, exists: text !== null };
  }
  // A cached body without its ETag (an older writer forgot to pair them) is
  // never paired with a fresh HEAD: the body may already be stale. Read the
  // object again so those exact bytes and their ETag come from one read.
  try {
    const current = await downloadFileWithEtag(key);
    if (!current) {
      rememberPlaylistBody(jobId, null, null);
      return { text: null, etag: null, exists: false };
    }
    const text = current.data.toString("utf8");
    const etag = current.etag ?? null;
    rememberPlaylistBody(jobId, text, etag);
    return { text, etag, exists: true };
  } catch (err) {
    if (!missingPlaylist(err)) throw err;
    rememberPlaylistBody(jobId, null, null);
    return { text: null, etag: null, exists: false };
  }
}

function foldedPlaylistAhead(
  existing: ReturnType<typeof readHlsPlaylist>,
  segments: readonly LiveSegment[],
  bytes: number,
  complete: boolean
): boolean {
  if (existing.complete && !complete) return true;
  if (existing.segments.length > segments.length) return true;
  return existing.bytes != null && existing.bytes > bytes;
}

async function playlistText(jobId: string): Promise<string | null> {
  return (await playlistSnapshot(jobId)).text;
}

/** True when the playlist is one file per section, not a folded slice of full.mp3. */
export async function playlistUsesSectionParts(jobId: string): Promise<boolean> {
  const text = await playlistText(jobId);
  return text != null && text.includes(SECTION_PARTS_MARK);
}

const sectionPlaylistLatest = new Map<
  string,
  { segments: JobSegment[]; complete: boolean; openingUnmastered: boolean }
>();

/**
 * Playlists are written on their own queue, not the live-join queue.
 *
 * A Kokoro book's rolling join holds the join queue through whole ffmpeg
 * passes, and section 0's playlist sat behind one of them: the first audio
 * existed but `live.m3u8` was written ~36 s later. The two writers touch
 * different objects (`live/NNNN.mp3` + the playlist vs. the folded slice),
 * and the folded join refuses to publish once the playlist is section parts,
 * so they do not need to be serialized against each other.
 */
const playlistQueues = new Map<string, Promise<unknown>>();

function enqueuePlaylist<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
  const prev = playlistQueues.get(jobId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tracked = run.then(
    () => undefined,
    () => undefined
  );
  playlistQueues.set(jobId, tracked);
  inflightPlaylists.add(tracked);
  void tracked.then(() => inflightPlaylists.delete(tracked));
  return run;
}

/**
 * Bytes per published `live/NNNN.mp3`, kept across passes for `#ECH-BYTES`.
 * A worker is long-lived and handles many books, so this stays bounded: the
 * oldest book's row is dropped past the cap, and a miss costs one HEAD per
 * entry on the next pass.
 */
const sectionPartSizes = new Map<string, number[]>();
const SECTION_PART_SIZES_MAX_JOBS = 32;

/** True when this process has already written `live.m3u8` for the job. */
export function livePlaylistWritten(jobId: string): boolean {
  const body = playlistBodies.get(jobId);
  return typeof body === "string" && body.length > 0;
}

/** Drop in-process playlist memory. Tests wipe storage between cases that reuse a job id. */
export function resetLiveJoinCachesForTests(): void {
  queues.clear();
  memory.clear();
  latest.clear();
  superseded.clear();
  uploads.clear();
  playlistBodies.clear();
  playlistEtags.clear();
  sectionPlaylistLatest.clear();
  playlistQueues.clear();
  sectionPartSizes.clear();
}

function rememberSectionPartSizes(jobId: string, sizes: number[]): void {
  sectionPartSizes.delete(jobId);
  sectionPartSizes.set(jobId, sizes);
  while (sectionPartSizes.size > SECTION_PART_SIZES_MAX_JOBS) {
    const oldest = sectionPartSizes.keys().next();
    if (oldest.done) break;
    sectionPartSizes.delete(oldest.value);
  }
}

/**
 * Playlist Cache-Control. The file is rewritten as sections land, so a
 * cached 3-entry manifest must not be replayed.
 */
export const LIVE_PLAYLIST_CACHE_CONTROL = "no-store";

/**
 * Live playlist copies and cold size HEADs. The R2 client keeps 50
 * keep-alive sockets; this stays below that so a long prefix cannot open
 * one request per section.
 */
export const LIVE_SECTION_IO_CONCURRENCY = 16;

/**
 * One `live/NNNN.mp3` per mastered section, appended in index order.
 * A later section that finished first stays out until the hole in front
 * of it is filled. Late CPU completions call this again.
 *
 * Writes share the playlist queue, and a newer snapshot replaces one that
 * has not started, so a slow earlier prefix cannot publish last. A pass only
 * touches sections past what is already published: the object is copied
 * server-side (never downloaded and re-uploaded), an object an aborted pass
 * already wrote is kept. Section 0 is listed as soon as its copy lands;
 * the rest of the unpublished prefix is copied together and then listed.
 */
export function syncLiveSectionPlaylist(
  jobId: string,
  segments: JobSegment[],
  opts?: { complete?: boolean; openingUnmastered?: boolean }
): Promise<void> {
  const prev = sectionPlaylistLatest.get(jobId);
  // A delayed shorter snapshot must not displace a queued gap-filling write.
  const keep = prev && masteredPrefix(prev.segments, prev.openingUnmastered).length >
    masteredPrefix(segments, opts?.openingUnmastered || prev.openingUnmastered).length;
  sectionPlaylistLatest.set(jobId, {
    segments: keep ? prev.segments : segments,
    complete: opts?.complete === true || prev?.complete === true,
    openingUnmastered: opts?.openingUnmastered === true || prev?.openingUnmastered === true,
  });
  return enqueuePlaylist(jobId, () => {
    const latest = sectionPlaylistLatest.get(jobId);
    if (!latest) return Promise.resolve();
    return writeSectionPlaylist(
      jobId,
      latest.segments,
      latest.complete,
      latest.openingUnmastered
    );
  });
}

/** Seconds for one published section, without re-reading its audio when possible. */
async function sectionPartSeconds(
  segment: JobSegment,
  jobId: string,
  name: string
): Promise<number> {
  if (segment.durationSeconds && segment.durationSeconds > 0) return segment.durationSeconds;
  // No measured duration on the row. Read the copy already stored; those are
  // the same bytes as the section.
  try {
    return await segmentSeconds(await downloadFile(`audiobooks/${jobId}/${name}`));
  } catch {
    return 0;
  }
}

/**
 * Make `live/<index>.mp3` exist for one mastered section and return its
 * size. An object an earlier pass wrote is kept: it is a copy of an
 * immutable section file, so its bytes cannot be stale.
 */
async function publishSectionPart(
  jobId: string,
  segment: JobSegment
): Promise<{ name: string; size: number }> {
  const name = `live/${String(segment.index).padStart(4, "0")}.mp3`;
  const key = `audiobooks/${jobId}/${name}`;
  const cached = sectionPartSizes.get(jobId)?.[segment.index] ?? 0;
  if (cached > 0) return { name, size: cached };
  // No playlist yet means this is the first publish, and section 0 has no
  // earlier `live/0000.mp3` to keep. Skip that dest HEAD. Once a playlist
  // exists, an aborted pass may have copied a part that was never listed,
  // so the dest HEAD stays and that object is not copied again.
  const destMayExist = livePlaylistWritten(jobId);
  const sourcePromise = readObjectStat(segment.path);
  const existingPromise = destMayExist ? readObjectStat(key) : Promise.resolve(null);
  const [source, existing] = await Promise.all([sourcePromise, existingPromise]);
  if (existing && existing.size > 0 && (!source || existing.size === source.size)) {
    return { name, size: existing.size };
  }
  if (!destMayExist && (!source || !(source.size > 0))) {
    const late = await readObjectStat(key);
    if (late && late.size > 0) return { name, size: late.size };
  }
  try {
    await copyFile(segment.path, key, "audio/mpeg");
  } catch (err) {
    // A storage layer without a server-side copy (or one that refused it)
    // falls back to the download+upload the old writer always did.
    console.warn(
      `[Job ${jobId}] live section copy ${name}:`,
      err instanceof Error ? err.message : err
    );
    const bytes = await downloadFile(segment.path);
    await uploadFile(`audiobooks/${jobId}`, name, bytes, "audio/mpeg");
    return { name, size: bytes.length };
  }
  // CopyObject does not change the byte length. The source size is the
  // published size, so the extra dest HEAD is skipped.
  if (source && source.size > 0) return { name, size: source.size };
  const stat = await readObjectStat(key);
  return { name, size: stat?.size ?? 0 };
}

async function writeSectionPlaylist(
  jobId: string,
  segments: JobSegment[],
  completeRequested: boolean,
  openingUnmastered = false
): Promise<void> {
  const prefix = masteredPrefix(segments, openingUnmastered);
  if (prefix.length === 0) return;
  const snapshot = await playlistSnapshot(jobId);
  let playlistExists = snapshot.exists;
  let playlistEtag = snapshot.etag;
  let existingText = snapshot.text;
  const existing =
    existingText != null && existingText.includes(SECTION_PARTS_MARK)
      ? readHlsPlaylist(existingText)
      : null;
  let existingComplete = existing?.complete === true;
  let existingCount = existing?.segments.length ?? 0;

  // The already-published prefix, and nothing past it. An entry that is not
  // a `live/NNNN.mp3` in index order (a folded slice from an older pass) ends
  // the kept prefix, so the playlist is rebuilt once and never again.
  const listed: LiveSegment[] = [];
  const sizes: number[] = [];
  const cachedSizes = sectionPartSizes.get(jobId) ?? [];
  for (let index = 0; index < (existing?.segments.length ?? 0); index++) {
    const entry = existing!.segments[index]!;
    if (entry.uri !== `live/${String(index).padStart(4, "0")}.mp3`) break;
    listed.push(entry);
    sizes.push(cachedSizes[index] ?? 0);
  }

  // A cold process knows the entries but not their bytes. One HEAD each,
  // once, keeps `#ECH-BYTES` truthful without touching the audio.
  const fillSizes = async () => {
    const unsized = listed
      .map((_, index) => index)
      .filter((index) => !(sizes[index]! > 0));
    if (unsized.length > 0) {
      await mapPool(unsized, LIVE_SECTION_IO_CONCURRENCY, async (index) => {
        const stat = await readObjectStat(`audiobooks/${jobId}/${listed[index]!.uri}`);
        sizes[index] = stat?.size ?? 0;
      });
    }
    rememberSectionPartSizes(jobId, sizes);
  };
  await fillSizes();

  let written = existingText;
  const refreshFromRemote = async () => {
    const fresh = await playlistSnapshot(jobId, true);
    playlistExists = fresh.exists;
    playlistEtag = fresh.etag;
    existingText = fresh.text;
    written = existingText;
    const remote =
      fresh.text != null && fresh.text.includes(SECTION_PARTS_MARK)
        ? readHlsPlaylist(fresh.text)
        : null;
    if (!remote) return;
    if (remote.complete) {
      existingComplete = true;
      existingCount = Math.max(existingCount, remote.segments.length);
    }
    const remoteListed: LiveSegment[] = [];
    const remoteSizes: number[] = [];
    const cached = sectionPartSizes.get(jobId) ?? [];
    for (let index = 0; index < remote.segments.length; index++) {
      const entry = remote.segments[index]!;
      if (entry.uri !== `live/${String(index).padStart(4, "0")}.mp3`) break;
      remoteListed.push(entry);
      remoteSizes.push(sizes[index] ?? cached[index] ?? 0);
    }
    // Another worker advanced the playlist while we were copying. Adopt its
    // longer immutable prefix instead of replacing it with ours.
    if (remoteListed.length > listed.length) {
      listed.splice(0, listed.length, ...remoteListed);
      sizes.splice(0, sizes.length, ...remoteSizes);
      await fillSizes();
    }
  };

  const publish = async (complete: boolean) => {
    for (;;) {
      const shouldComplete =
        complete || (existingComplete && listed.length >= existingCount);
      const bytes = sizes.reduce((sum, size) => sum + (size > 0 ? size : 0), 0);
      const body = sectionPartsPlaylist(listed, bytes, shouldComplete);
      // This process already stored this body. Trust that write instead of
      // reading the object again; a later pass still publishes a changed body.
      if (written === body && livePlaylistWritten(jobId) && playlistExists) return;
      if (playlistExists && !playlistEtag) {
        await refreshFromRemote();
        if (playlistExists && !playlistEtag) {
          if (existingText === body) {
            written = body;
            return;
          }
          throw new Error("Live playlist ETag unavailable");
        }
        continue;
      }
      try {
        const uploaded = await uploadFile(
          `audiobooks/${jobId}`,
          PLAYLIST_FILE,
          Buffer.from(body),
          HLS_PLAYLIST_CONTENT_TYPE,
          {
            cacheControl: LIVE_PLAYLIST_CACHE_CONTROL,
            ...(playlistExists ? { ifMatch: playlistEtag! } : { createOnly: true }),
          }
        );
        if (!uploaded.etag) {
          // No ETag from the write: re-read the object so a body is only
          // remembered beside the ETag of the same object version.
          await refreshFromRemote();
          if (existingText === body) {
            written = body;
            return;
          }
          continue;
        }
        written = body;
        playlistExists = true;
        playlistEtag = uploaded.etag;
        rememberPlaylistBody(jobId, body, uploaded.etag);
        return;
      } catch (err) {
        if (!isStoragePreconditionFailed(err)) throw err;
        // A conditional write lost to another publisher. Re-read its body,
        // keep the longer prefix, and retry against its etag.
        await refreshFromRemote();
      }
    }
  };

  // Section 0 alone first: a listener has nothing to play until it is
  // listed. The rest of the unpublished prefix is copied together, then
  // the playlist is written once. Copies stay on immutable `live/NNNN.mp3`
  // keys so a later retake of `sections/NNNN.mp3` cannot change a listed part.
  let index = listed.length;
  if (index === 0 && prefix.length > 0) {
    const first = prefix[0]!;
    const published = await publishSectionPart(jobId, first);
    listed.push({
      uri: published.name,
      seconds: await sectionPartSeconds(first, jobId, published.name),
    });
    sizes.push(published.size);
    rememberSectionPartSizes(jobId, sizes);
    await publish(completeRequested && listed.length >= prefix.length);
    index = listed.length;
  }
  if (index < prefix.length) {
    const rest = prefix.slice(index);
    const published = await mapPool(rest, LIVE_SECTION_IO_CONCURRENCY, (segment) =>
      publishSectionPart(jobId, segment)
    );
    for (let offset = 0; offset < rest.length; offset++) {
      listed.push({ uri: published[offset]!.name, seconds: 0 });
      sizes.push(published[offset]!.size);
    }
    rememberSectionPartSizes(jobId, sizes);
    for (let offset = 0; offset < rest.length; offset++) {
      const at = index + offset;
      listed[at] = {
        uri: published[offset]!.name,
        seconds: await sectionPartSeconds(rest[offset]!, jobId, published[offset]!.name),
      };
    }
    index = prefix.length;
    await publish(completeRequested && index >= prefix.length);
  }

  const complete =
    completeRequested ||
    (existingComplete && listed.length >= existingCount);
  await publish(complete);
}

async function publishSegment(
  jobId: string,
  remote: Buffer,
  delta: Buffer,
  signal: AbortSignal
): Promise<void> {
  // Section parts are the playback playlist. A folded slice of full.mp3
  // must not replace them with one large object at finalize.
  if (await playlistUsesSectionParts(jobId)) return;
  const existing = await readPlaylist(jobId);
  const nextIndex = existing?.segments.length ?? 0;
  const nextName = `live/${String(nextIndex).padStart(4, "0")}.mp3`;
  const aligned = existing != null && existing.bytes === remote.length;
  if (aligned && !(await fileExists(`audiobooks/${jobId}/${nextName}`))) {
    await uploadFile(`audiobooks/${jobId}`, nextName, delta, "audio/mpeg", { abortSignal: signal });
    const segments = [
      ...existing.segments,
      { uri: nextName, seconds: await segmentSeconds(delta) },
    ];
    await writePlaylist(jobId, segments, remote.length + delta.length, false, signal);
    return;
  }
  const files = await loadLiveFiles(jobId);
  const planned = planLiveSegments(remote, delta, files);
  const segments: LiveSegment[] = [];
  for (const segment of planned) {
    if (segment.write) {
      await uploadFile(`audiobooks/${jobId}`, segment.uri, segment.bytes, "audio/mpeg", {
        abortSignal: signal,
      });
    }
    segments.push({ uri: segment.uri, seconds: await segmentSeconds(segment.bytes) });
  }
  await writePlaylist(jobId, segments, remote.length + delta.length, false, signal);
}

async function writePlaylist(
  jobId: string,
  segments: readonly LiveSegment[],
  bytes: number,
  complete: boolean,
  signal: AbortSignal
): Promise<void> {
  const body = hlsEventPlaylist(segments, bytes, complete);
  for (;;) {
    let snapshot = await playlistSnapshot(jobId);
    if (snapshot.exists && !snapshot.etag) {
      snapshot = await playlistSnapshot(jobId, true);
    }
    if (snapshot.text != null) {
      // The section-parts playlist is the playback contract; a folded slice
      // from full.mp3 must never replace it.
      if (snapshot.text.includes(SECTION_PARTS_MARK)) return;
      const existing = readHlsPlaylist(snapshot.text);
      // Another writer may already have published a longer prefix. Never
      // shorten it with an older folded slice.
      if (foldedPlaylistAhead(existing, segments, bytes, complete)) return;
      if (snapshot.text === body) {
        if (snapshot.etag) rememberPlaylistBody(jobId, body, snapshot.etag);
        return;
      }
    }
    if (snapshot.exists && !snapshot.etag) {
      throw new Error("Live playlist ETag unavailable");
    }
    try {
      const uploaded = await uploadFile(
        `audiobooks/${jobId}`,
        PLAYLIST_FILE,
        Buffer.from(body),
        HLS_PLAYLIST_CONTENT_TYPE,
        {
          abortSignal: signal,
          cacheControl: LIVE_PLAYLIST_CACHE_CONTROL,
          ...(snapshot.exists
            ? { ifMatch: snapshot.etag! }
            : { createOnly: true }),
        }
      );
      if (uploaded.etag) {
        rememberPlaylistBody(jobId, body, uploaded.etag);
        return;
      }
      // No ETag on the write: re-read and reconcile rather than keep an
      // unpaired body that a later HEAD could pair with a newer ETag.
      await playlistSnapshot(jobId, true);
    } catch (err) {
      if (!isStoragePreconditionFailed(err)) throw err;
      // Lost a conditional write. Re-read the winner's body and append
      // only if it is still behind ours; otherwise the loop returns.
      await playlistSnapshot(jobId, true);
    }
  }
}

/**
 * A crash after the `full.mp3` PUT and before the playlist write leaves the
 * object longer than `#ECH-BYTES` (or with no playlist). The next publish,
 * including a final flush whose delta is empty, rebuilds the missing tail
 * before `#EXT-X-ENDLIST`.
 */
export async function repairPublishedPlaylist(
  jobId: string,
  published: Buffer,
  signal: AbortSignal = new AbortController().signal,
  complete = false
): Promise<void> {
  if (await playlistUsesSectionParts(jobId)) return;
  if (published.length === 0 || remoteIsFinishedBook(published)) return;
  const existing = await readPlaylist(jobId);
  const aligned =
    existing != null && existing.bytes === published.length && existing.segments.length > 0;
  if (aligned && (!complete || existing.complete)) return;
  let segments = existing?.segments ?? [];
  if (!aligned) {
    const files = await loadLiveFiles(jobId);
    const planned = planLiveSegments(published, Buffer.alloc(0), files);
    if (planned.length === 0) return;
    segments = [];
    for (const segment of planned) {
      if (segment.write) {
        await uploadFile(`audiobooks/${jobId}`, segment.uri, segment.bytes, "audio/mpeg", {
          abortSignal: signal,
        });
      }
      segments.push({ uri: segment.uri, seconds: await segmentSeconds(segment.bytes) });
    }
  }
  await writePlaylist(jobId, segments, published.length, complete, signal);
}

async function writePlaylistEnd(jobId: string, published: Buffer, signal: AbortSignal): Promise<void> {
  await repairPublishedPlaylist(jobId, published, signal, true);
}

async function readPlaylist(jobId: string) {
  const key = `audiobooks/${jobId}/${PLAYLIST_FILE}`;
  if (!(await fileExists(key))) return null;
  return readHlsPlaylist((await downloadFile(key)).toString("utf8"));
}

async function joinPrefix(
  jobId: string,
  prefix: JobSegment[],
  joins: SectionJoinKind[],
  crossfadeMs: number,
  flush: boolean
): Promise<{ audio: Buffer; cursor: LiveJoinCursor; joined: number; lastPiece: string } | null> {
  const remembered = memory.get(jobId);
  const resume =
    remembered && remembered.crossfadeMs === crossfadeMs && remembered.joined <= prefix.length
      ? remembered
      : null;
  let audio: Buffer | null = resume?.audio ?? null;
  let cursor: LiveJoinCursor | null = resume?.cursor ?? null;
  let lastPiece = resume?.lastPiece ?? "";
  let pending: string[] = [];
  const start = resume?.joined ?? 0;
  let index = start;
  while (index < prefix.length) {
    if (
      pending.length === 0 &&
      prefix.length - index >= 2 &&
      (!lastPiece || path.basename(lastPiece).startsWith("sec-"))
    ) {
      const count = Math.min(LIVE_JOIN_BATCH, prefix.length - index);
      const files: string[] = [];
      for (let offset = 0; offset < count; offset++) {
        files.push(await sectionFile(jobId, prefix[index + offset]!));
      }
      const step = await appendMasteredSections({
        joined: audio,
        cursor,
        previousFile: audio ? lastPiece : null,
        nextFiles: files,
        previousJoin: joins[Math.max(0, index - 1)] ?? joins[0]!,
        nextJoins: files.map((_, offset) => joins[index + offset] ?? "paragraph"),
        crossfadeMs,
        workDir: path.join(jobScratchDir(jobId), `batch-${index}`),
        run: spawnFfmpeg,
        timeoutMs: 120_000,
      });
      if (
        !("rebuild" in step) &&
        (audio || step.cursor.totalSeconds >= COPY_JOIN_MIN_SECONDS)
      ) {
        audio = step.audio;
        cursor = step.cursor;
        lastPiece = files[files.length - 1]!;
        index += count;
        // One batch per call so a final concat can supersede the rest.
        break;
      }
    }
    const file = await sectionFile(jobId, prefix[index]!);
    pending.push(file);
    const work = path.join(jobScratchDir(jobId), `fold-${index}`);
    const combined = pending.length === 1 ? file : await forwardFold(pending, work);
    const firstPending = index - pending.length + 1;
    const step = await appendMasteredSection({
      joined: audio,
      cursor,
      previousFile: audio ? lastPiece : null,
      nextFile: combined,
      previousJoin: joins[Math.max(0, firstPending - 1)] ?? joins[0]!,
      nextJoin: joins[firstPending] ?? joins[index]!,
      crossfadeMs,
      workDir: work,
      run: spawnFfmpeg,
      timeoutMs: 120_000,
    });
    if ("rebuild" in step) {
      index += 1;
      continue;
    }
    if (!audio && step.cursor.totalSeconds < COPY_JOIN_MIN_SECONDS) {
      index += 1;
      continue;
    }
    const folded = [...pending];
    audio = step.audio;
    cursor = step.cursor;
    if (folded.length > 1) {
      cursor = {
        ...cursor,
        sectionStarts: cursorAfterFold(cursor.sectionStarts, await fileDurations(folded)),
      };
    }
    lastPiece = combined;
    pending = [];
    index += 1;
  }
  if (flush && pending.length > 0 && audio && cursor) {
    const stable = await publishedPrefix(audio, STABLE_HOLD_SECONDS);
    const held = audio.subarray(stable.length);
    const tail = await reencodeTail(held, pending, path.join(jobScratchDir(jobId), "flush-tail"));
    audio = Buffer.concat([stable, tail]);
    const tailPackets = await indexMp3Packets(tail);
    const startAt = stable.length === 0 ? 0 : mp3IndexedDuration(await indexMp3Packets(stable));
    const heldSeconds = held.length === 0 ? 0 : mp3IndexedDuration(await indexMp3Packets(held));
    const durations = await fileDurations(pending);
    const tailSeconds = mp3IndexedDuration(tailPackets);
    const raw = heldSeconds + durations.reduce((sum, value) => sum + value, 0);
    const scale = raw > 0 ? tailSeconds / raw : 1;
    cursor = {
      ...cursor,
      sectionStarts: appendFoldStarts(
        cursor.sectionStarts,
        startAt + heldSeconds * scale,
        durations.map((value) => value * scale)
      ),
      totalSeconds: startAt + tailSeconds,
    };
    pending = [];
  }
  if (flush && !audio && pending.length > 0) {
    const work = path.join(jobScratchDir(jobId), "flush-all");
    const durations = await fileDurations(pending);
    const combined = pending.length === 1 ? pending[0]! : await forwardFold(pending, work);
    const joined = await joinMasteredMp3s({
      files: [combined],
      joins: [joins[0] ?? "chapter"],
      crossfadeMs,
      outPath: path.join(work, "full.mp3"),
      workDir: work,
      run: spawnFfmpeg,
      timeoutMs: 120_000,
    });
    audio = await readFile(path.join(work, "full.mp3"));
    const scale =
      durations.reduce((sum, value) => sum + value, 0) > 0
        ? joined.totalSeconds / durations.reduce((sum, value) => sum + value, 0)
        : 1;
    cursor = {
      sectionStarts: foldSectionStarts(
        0,
        durations.map((value) => value * scale)
      ),
      totalSeconds: joined.totalSeconds,
      lastBodyByte: 0,
      lastHeadSeconds: 0,
    };
    lastPiece = combined;
    pending = [];
  }
  if (!audio || !cursor) return null;
  return {
    audio,
    cursor,
    joined: index - pending.length,
    lastPiece,
  };
}

/**
 * ID3 chapters and the finished file. The live playlist already ends with
 * the flushed tail; this upload is what a fresh page load and the download
 * play. An open session does not switch onto it.
 */
export async function finalizeLiveJoin(opts: {
  jobId: string;
  total: number;
  outputPrefix?: string;
  holdsLease?: () => Promise<boolean>;
  onUploadStart?: () => void;
}): Promise<LiveJoinResult | null> {
  const state = await readState(opts.jobId);
  if (!state || state.joined < opts.total || opts.total <= 0) return null;
  if (opts.holdsLease && !(await opts.holdsLease())) return null;
  await playbackChapterAnchor(opts.jobId);
  let chapters: PlaybackChapter[] = [];
  const outputPrefix = opts.outputPrefix ?? `audiobooks/${opts.jobId}`;
  let uploaded = false;
  try {
    const outline = await loadFrozenSectionOutline(opts.jobId);
    const spans = outline ? chapterSpansFromSections(outline) : [];
    chapters = playbackChaptersWithTimes(spans, state.sectionStarts, state.totalSeconds);
    if (chapters.length > 0) {
      const id3: Id3Chapter[] = chapters.map((chapter) => ({
        title: chapter.title,
        startMs: Math.round((chapter.startSeconds ?? 0) * 1000),
        endMs: Math.round((chapter.endSeconds ?? state.totalSeconds) * 1000),
      }));
      const scratch = jobScratchDir(opts.jobId);
      const dest = path.join(scratch, "full-chapters.mp3");
      await muxChaptersIntoMp3({
        run: spawnFfmpeg,
        srcPath: audioPath(opts.jobId),
        destPath: dest,
        workDir: scratch,
        chapters: id3,
        timeoutMs: 60_000,
      });
      // The finish wait is shorter than this mux. The gate opens before
      // the superseded read so a timeout that seals during that read waits
      // for this PUT, and a seal that already finished refuses it.
      const gate = openLiveUpload(opts.jobId);
      if (!gate) return null;
      try {
        if (superseded.has(opts.jobId)) return null;
        if (opts.holdsLease && !(await opts.holdsLease())) return null;
        opts.onUploadStart?.();
        await uploadFileFromPath(
          outputPrefix,
          "full.mp3",
          dest,
          "audio/mpeg"
        );
        uploaded = true;
      } finally {
        gate.finish();
      }
    }
  } catch (err) {
    console.warn(
      `[Job ${opts.jobId}] live-join chapter tag skipped:`,
      err instanceof Error ? err.message : err
    );
  }
  if (opts.outputPrefix && !uploaded) {
    const gate = openLiveUpload(opts.jobId);
    if (!gate) return null;
    try {
      if (opts.holdsLease && !(await opts.holdsLease())) return null;
      opts.onUploadStart?.();
      await uploadFileFromPath(outputPrefix, "full.mp3", audioPath(opts.jobId), "audio/mpeg");
    } finally {
      gate.finish();
    }
  }
  if (opts.holdsLease && !(await opts.holdsLease())) return null;
  const body = Buffer.from(
    JSON.stringify({
      chapters,
      sectionStarts: state.sectionStarts,
      totalSeconds: state.totalSeconds,
    })
  );
  await uploadFile(`audiobooks/${opts.jobId}`, PLAYBACK_CHAPTERS_NAME, body, "application/json");
  await uploadFile(
    `audiobooks/${opts.jobId}`,
    "section-starts.json",
    Buffer.from(
      JSON.stringify({
        sectionStarts: state.sectionStarts,
        totalSeconds: state.totalSeconds,
      })
    ),
    "application/json"
  );
  return {
    path: `${outputPrefix}/full.mp3`,
    joined: state.joined,
    totalSeconds: state.totalSeconds,
    sectionStarts: state.sectionStarts,
    durationSeconds: Math.round(state.totalSeconds),
    chapters,
  };
}
