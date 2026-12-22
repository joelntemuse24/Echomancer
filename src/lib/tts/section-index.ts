/**
 * Index-stable take-home helpers.
 *
 * Section `i` is a fixed slice of the once-split book. Playlist order,
 * storage paths, and concat order are always `0..N-1` — never the order
 * parallel Fish calls happen to finish.
 */

import type { InFlightGate } from "@/lib/tts/section-concurrency";
import type { JobSegment } from "@/lib/tts/types";

export function padSectionIndex(index: number): string {
  return String(index).padStart(4, "0");
}

export function sectionObjectName(index: number, extension: string): string {
  return `sections/${padSectionIndex(index)}.${extension}`;
}

export function parseSegmentMap(json: string | null | undefined): JobSegment[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((s): s is JobSegment => {
        return (
          Boolean(s) &&
          typeof s === "object" &&
          typeof (s as JobSegment).index === "number"
        );
      })
      .sort((a, b) => a.index - b.index);
  } catch {
    return [];
  }
}

/** A stored duration a listener can seek by. Zero is an aborted measure. */
export function usableSectionDuration(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

/**
 * Duration written onto a segment. A ready section prefers the file that
 * mastered. An attempt that did not finish never stores 0.
 */
export function sectionDurationForStore(opts: {
  hinted?: number | null;
  measured?: number | null;
  ready: boolean;
}): number | undefined {
  const measured = usableSectionDuration(opts.measured);
  const hinted = usableSectionDuration(opts.hinted);
  if (opts.ready) return measured ?? hinted;
  return hinted;
}

export function upsertSegment(
  segments: JobSegment[],
  segment: JobSegment
): JobSegment[] {
  return [...segments.filter((s) => s.index !== segment.index), segment].sort(
    (a, b) => a.index - b.index
  );
}

export function readyIndexSet(segments: JobSegment[]): Set<number> {
  return new Set(
    segments.filter((s) => s.status === "ready" && s.path).map((s) => s.index)
  );
}

export function readyCount(segments: JobSegment[]): number {
  return readyIndexSet(segments).size;
}

/** Lowest index in `0..total-1` that is not yet ready. `total` if none. */
export function lowestUnreadyIndex(
  segments: JobSegment[],
  total: number
): number {
  const ready = readyIndexSet(segments);
  for (let i = 0; i < total; i++) {
    if (!ready.has(i)) return i;
  }
  return total;
}

function segmentByIndex(segments: JobSegment[]): Map<number, JobSegment> {
  return new Map(segments.map((s) => [s.index, s]));
}

/** Never-attempted indexes (not yet on the segment map). */
export function unattemptedIndexes(
  segments: JobSegment[],
  total: number
): number[] {
  const seen = segmentByIndex(segments);
  const out: number[] = [];
  for (let i = 0; i < total; i++) {
    if (!seen.has(i)) out.push(i);
  }
  return out;
}

/**
 * User Retry. Ready audio stays. A permanently failed section becomes a hole
 * retry with its attempt count cleared, so the button can finish the book.
 */
export function reopenFailedSegments(segments: JobSegment[]): JobSegment[] {
  return segments.map((segment) =>
    segment.status === "failed"
      ? { ...segment, status: "retry", attempts: 0, error: undefined }
      : segment
  );
}

/** First-pass failures eligible for one more hole retry. */
export function retryableHoleIndexes(
  segments: JobSegment[],
  total: number
): number[] {
  const byIndex = segmentByIndex(segments);
  const out: number[] = [];
  for (let i = 0; i < total; i++) {
    if (byIndex.get(i)?.status === "retry") out.push(i);
  }
  return out;
}

/**
 * Lowest index that still needs a take, whether it has never been tried or
 * is waiting on its one retry. A hole is claimed before any later section.
 * Permanently `failed` indexes stay skipped.
 */
export function claimableIndexes(
  segments: JobSegment[],
  total: number
): number[] {
  const byIndex = segmentByIndex(segments);
  const out: number[] = [];
  for (let i = 0; i < total; i++) {
    const segment = byIndex.get(i);
    if (!segment || segment.status === "retry") out.push(i);
  }
  return out;
}

export function allIndexesReady(
  segments: JobSegment[],
  total: number
): boolean {
  if (total <= 0) return false;
  return lowestUnreadyIndex(segments, total) >= total;
}

/**
 * A stored take can still be mastered or assembled. A missing, retry, or
 * failed section with no audio still needs the narrator to speak it.
 */
export function modalPinNeedsSynthesis(
  segments: JobSegment[],
  total: number
): boolean {
  if (total <= 0) return true;
  const byIndex = segmentByIndex(segments);
  for (let i = 0; i < total; i++) {
    const segment = byIndex.get(i);
    if (!segment) return true;
    if (segment.status === "ready" || segment.status === "mastering") continue;
    if (segment.rawPath || segment.path) continue;
    return true;
  }
  return false;
}

/**
 * A removed modal pin cannot speak a retry or a failure again. A stored
 * take goes back to mastering, or to ready when the section file is
 * already the stored audio, so the tick finishes it without a new take.
 */
export function restoreModalStoredTakes(segments: JobSegment[]): {
  segments: JobSegment[];
  changed: boolean;
} {
  let changed = false;
  const next = segments.map((segment) => {
    if (segment.status !== "retry" && segment.status !== "failed") {
      return segment;
    }
    if (segment.rawPath) {
      changed = true;
      return {
        ...segment,
        status: "mastering" as const,
        error: undefined,
      };
    }
    if (segment.path) {
      changed = true;
      return {
        ...segment,
        status: "ready" as const,
        error: undefined,
      };
    }
    return segment;
  });
  return { segments: next, changed };
}

/**
 * Claim the next set of indexes, up to `min(fanout, remaining)`.
 *
 * The first tick of a new job claims `[0, 1, …]` so those sections start
 * together. Concat and playback still walk `0..N-1`. Fish still passes its
 * account fan-out. There is no invented ceiling above the caller's fan-out.
 */
export function claimIndexSet(opts: {
  segments: JobSegment[];
  total: number;
  fanout: number;
}): number[] {
  const pending = claimableIndexes(opts.segments, opts.total);
  if (pending.length === 0) return [];
  const fanout = Number.isFinite(opts.fanout)
    ? Math.max(1, Math.floor(opts.fanout) || 1)
    : pending.length;
  return pending.slice(0, fanout);
}

/** After claiming `claimed`, the lowest index not yet claimed. */
export function lowestUnclaimedAfter(
  segments: JobSegment[],
  total: number,
  claimed: number[]
): number {
  const claimedSet = new Set(claimed);
  const ready = readyIndexSet(segments);
  for (let i = 0; i < total; i++) {
    if (!ready.has(i) && !claimedSet.has(i)) return i;
  }
  return total;
}

/**
 * Bind each unit of work to an index *before* it starts. Results are stored
 * by index, never by completion order.
 */
export async function runIndexBoundFanout<T>(
  indexes: number[],
  work: (index: number) => Promise<T>,
  concurrency: number,
  gate?: InFlightGate
): Promise<Map<number, T>> {
  const results = new Map<number, T>();
  if (indexes.length === 0) return results;

  const requested = Number.isFinite(concurrency)
    ? Math.max(1, Math.floor(concurrency) || 1)
    : indexes.length;
  const cap = Math.max(1, Math.min(requested, indexes.length));
  let cursor = 0;

  async function worker() {
    while (true) {
      if (gate) await gate.acquire();
      const i = cursor;
      cursor += 1;
      const index = indexes[i];
      if (index === undefined) {
        gate?.release();
        return;
      }
      try {
        const value = await work(index);
        results.set(index, value);
      } finally {
        gate?.release();
      }
    }
  }

  await Promise.all(Array.from({ length: cap }, () => worker()));
  return results;
}

/**
 * Next index a rolling pool may claim right now. `skip` holds the indexes this
 * tick has already claimed and is still working on; an index without a stored
 * segment yet still counts as unattempted, so the skip set is what stops a
 * double claim. A retry hole is claimed before any later section, exactly
 * like the batch `claimIndexSet` order.
 */
export function nextClaimableIndex(
  segments: JobSegment[],
  total: number,
  skip: ReadonlySet<number>
): number | null {
  for (const index of claimableIndexes(segments, total)) {
    if (!skip.has(index)) return index;
  }
  return null;
}

/**
 * Rolling pool: each worker claims the next index only when a slot frees, so
 * one slow or stalled index never holds back the ones behind it. `claimNext`
 * runs before the work and records the claim (lease write, resume cursor);
 * it returns `null` when nothing is left. `shouldStop` is checked before every
 * claim so a tick can stop handing out work as its deadline approaches.
 */
export async function runRollingIndexPool<T>(opts: {
  claimNext: () => Promise<number | null>;
  work: (index: number) => Promise<T>;
  concurrency: number;
  gate?: InFlightGate;
  shouldStop?: () => boolean;
}): Promise<Map<number, T>> {
  const results = new Map<number, T>();
  const cap = Number.isFinite(opts.concurrency)
    ? Math.max(1, Math.floor(opts.concurrency) || 1)
    : 1;
  let stopping = false;

  async function worker() {
    while (!stopping) {
      if (opts.gate) await opts.gate.acquire();
      let index: number | null = null;
      try {
        if (opts.shouldStop?.()) {
          stopping = true;
          break;
        }
        index = await opts.claimNext();
        if (index === null) {
          stopping = true;
          break;
        }
      } finally {
        if (index === null) opts.gate?.release();
      }
      try {
        results.set(index, await opts.work(index));
      } finally {
        opts.gate?.release();
      }
    }
  }

  await Promise.all(Array.from({ length: cap }, () => worker()));
  return results;
}

/** Concat / playlist walk: indexes in order. Throws if any gap. */
export function orderedReadyIndexes(
  segments: JobSegment[],
  total: number
): number[] {
  if (!allIndexesReady(segments, total)) {
    throw new Error(
      `Cannot concat: missing section indexes (ready ${readyCount(segments)}/${total})`
    );
  }
  return Array.from({ length: total }, (_, i) => i);
}

/**
 * True when more than half the indexes are ready.
 *
 * **Not a completion test, and nothing should use it as one.** It existed to
 * publish a partial book as `ready`, which is how `job 75944dc9` shipped 5 of 11
 * sections as a finished audiobook while a listener was missing 55% of the text.
 * A book is complete only when {@link allIndexesReady} says so; a partial book is
 * published `failed` with its audio intact.
 *
 * Kept exported because it still describes a real, narrower question ("is there
 * enough to listen to yet?"), and a caller that genuinely wants that should say
 * so explicitly rather than reach for a completion check.
 */
/** Play index `i` only when every earlier index is ready. */
export function canPlayIndex(
  segments: JobSegment[],
  index: number
): boolean {
  if (index < 0) return false;
  const ready = readyIndexSet(segments);
  for (let i = 0; i <= index; i++) {
    if (!ready.has(i)) return false;
  }
  return true;
}

/**
 * The next section to play after `from`, or null when there is none.
 *
 * `skipUnavailable` is for a **finished** book: once a job is `ready`, a section
 * that is not stored will never be stored, so waiting for it strands the
 * listener at the last good section instead of playing the rest. That is what
 * `job 1f0137a1` produced — section 2 was dropped with a warning, and the whole
 * remainder of the book was unreachable behind it.
 *
 * While the book is still generating this must stay false: a section that is
 * merely still rendering would otherwise be skipped and the book played out of
 * order.
 */
export function nextPlayableIndex(
  segments: JobSegment[],
  from: number,
  opts: { skipUnavailable: boolean }
): number | null {
  const ready = readyIndexSet(segments);
  const next = from + 1;
  if (ready.has(next)) return next;
  if (!opts.skipUnavailable) return null;
  let highest = -1;
  for (const index of ready) {
    if (index > highest) highest = index;
  }
  for (let i = next; i <= highest; i++) {
    if (ready.has(i)) return i;
  }
  return null;
}

export function createAsyncMutex() {
  let tail: Promise<void> = Promise.resolve();
  return async function withLock<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = tail;
    tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };
}
