import { mapPool } from "@/lib/async-pool";
import { OMNIVOICE_OPENING_SOLO_SECTIONS } from "@/lib/tts/providers/omnivoice-config";

/**
 * Cached sections ahead of the first miss, and the misses to send.
 * A hit that sits after a miss stays out of both lists so it is not
 * mastered before the hole in front of it. Section 0, when it is a miss,
 * is the only row in that call.
 */
export function splitOmniVoicePending(
  pending: readonly number[],
  cached: (index: number) => boolean,
  limit: number
): { leading: number[]; misses: number[] } {
  const leading: number[] = [];
  const misses: number[] = [];
  let seenMiss = false;
  for (const index of pending) {
    if (!seenMiss && cached(index)) {
      leading.push(index);
      continue;
    }
    if (cached(index)) continue;
    seenMiss = true;
    if (misses.length >= limit) break;
    misses.push(index);
    if (index === 0) break;
  }
  return { leading, misses };
}

/** Parallel storage reads follow the pending list. There is no invented cap. */
export function omniVoiceCacheProbeConcurrency(pendingCount: number): number {
  return Math.max(1, Math.floor(pendingCount) || 1);
}

/**
 * The unresolved indexes this round has to read.
 *
 * A known miss counts toward the row budget and is not read again. The
 * first round reads only enough unknowns to fill that budget (one section
 * when the first miss is section 0, otherwise `OMNIVOICE_BATCH_SIZE`).
 * Once a round comes back entirely cached, the next
 * round reads a full window so a long cached prefix is not a serial HEAD
 * of every section. The walk stops as soon as the budget is filled, so a
 * cold book does not read the rest of its pending list.
 */
export function nextOmniVoiceCacheProbe(opts: {
  pending: readonly number[];
  knownMiss: ReadonlySet<number>;
  knownHit: ReadonlySet<number>;
  retry?: (index: number) => boolean;
  limit: number;
  /** True after a round whose reads were all cache hits. */
  widen: boolean;
  concurrency?: number;
}): number[] {
  const concurrency = Math.max(
    1,
    opts.concurrency ?? omniVoiceCacheProbeConcurrency(opts.pending.length)
  );
  const probe: number[] = [];
  let confirmed = 0;
  for (const index of opts.pending) {
    const retry = opts.retry?.(index) ?? false;
    if (opts.knownHit.has(index) && !retry) continue;
    if (retry || opts.knownMiss.has(index)) {
      confirmed += 1;
      if (index === 0 || confirmed >= opts.limit) return probe;
      continue;
    }
    const room = Math.max(1, opts.limit - confirmed);
    const cap = opts.widen ? concurrency : Math.min(concurrency, room);
    probe.push(index);
    if (index === 0 || probe.length >= cap) return probe;
  }
  return probe;
}

/**
 * Classify only the prefix this call needs. `knownMiss` / `knownHit` are
 * updated so the next call in the same tick does not read those indexes
 * again. A cached section stays a hit: it is published and not rendered.
 */
export async function scanOmniVoiceSectionCache(opts: {
  pending: readonly number[];
  limitFor: (firstMiss: number | undefined) => number;
  knownMiss: Set<number>;
  knownHit: Set<number>;
  retry?: (index: number) => boolean;
  read: (index: number) => Promise<boolean>;
  concurrency?: number;
}): Promise<{ leading: number[]; misses: number[]; reads: number }> {
  const retry = opts.retry ?? (() => false);
  const concurrency =
    opts.concurrency ?? omniVoiceCacheProbeConcurrency(opts.pending.length);
  const isHit = (index: number) => opts.knownHit.has(index) && !retry(index);
  let widen = false;
  let reads = 0;

  for (let guard = 0; guard <= opts.pending.length; guard++) {
    const prefix: number[] = [];
    for (const index of opts.pending) {
      if (retry(index) || opts.knownMiss.has(index) || opts.knownHit.has(index)) {
        prefix.push(index);
      } else break;
    }
    const firstMiss = prefix.find((index) => !isHit(index));
    const limit = opts.limitFor(firstMiss);
    const missesInPrefix = prefix.filter((index) => !isHit(index)).length;
    if (
      prefix.length === opts.pending.length ||
      (firstMiss !== undefined && missesInPrefix >= limit)
    ) {
      return { ...splitOmniVoicePending(prefix, isHit, limit), reads };
    }
    const probe = nextOmniVoiceCacheProbe({
      pending: opts.pending,
      knownMiss: opts.knownMiss,
      knownHit: opts.knownHit,
      retry,
      limit,
      widen,
      concurrency,
    });
    if (probe.length === 0) {
      return { ...splitOmniVoicePending(prefix, isHit, limit), reads };
    }
    const hits = await mapPool(probe, concurrency, async (index) => {
      if (retry(index)) return false;
      reads += 1;
      return opts.read(index);
    });
    let roundWasHits = true;
    for (let i = 0; i < probe.length; i++) {
      const index = probe[i]!;
      if (retry(index) || !hits[i]) {
        if (!retry(index)) {
          opts.knownMiss.add(index);
          opts.knownHit.delete(index);
        }
        roundWasHits = false;
      } else {
        opts.knownHit.add(index);
        opts.knownMiss.delete(index);
      }
    }
    widen = roundWasHits;
  }

  const firstMiss = opts.pending.find((index) => !isHit(index));
  return {
    ...splitOmniVoicePending(opts.pending, isHit, opts.limitFor(firstMiss)),
    reads,
  };
}

export type OmniVoiceStageHooks = {
  /**
   * The response body is in and the rows are audio. A 2xx starts the
   * next GPU call now, so the 10s scaledown does not fire during pause
   * capping and the cache write. The body is already read, so this POST
   * is not a second input on a busy container. The indexes are reserved
   * before the follow-up snapshots pending.
   */
  onResponse: (status: number, indexes: number[]) => void;
  /**
   * True while this chain has delivered fewer than
   * {@link OMNIVOICE_OPENING_SOLO_SECTIONS} sections: the call about to go
   * out renders the section the listener is waiting on, so it sends that one
   * row alone.
   *
   * It cannot be inferred from the index. When section 0 is already
   * stored, the first OmniVoice miss is section 1 (`job 252d55ad`).
   * Keying the "render it alone" rule off `firstMiss === 0` batched
   * sections 1–6 into one call, and a batch returns only when every row
   * finishes, so playback stalled right after the ~7.8 s opening instead
   * of walking a buffered section.
   *
   * It is also not "the first GPU batch": the follow-up call is posted as
   * soon as the previous body is read, which is before that body has been
   * paused, cached and mastered. Counting posts therefore let the second
   * call batch six rows behind an opener that was not playable yet.
   */
  opening: boolean;
};

type OmniRun<T> = {
  result: Promise<T>;
  early: () => OmniRun<T> | null;
  reserved: () => number[];
};

/**
 * The next OmniVoice call starts once the previous body is read and the
 * rows are audio, before the slow local work. Publishing the batch that
 * just landed still runs beside that follow-up. A batch that did not
 * return audio does not start another one. When the stage does not
 * report a status, the follow-up starts as the stage returns.
 */
export async function chainOmniVoiceBatches<T>(opts: {
  stage: (hooks: OmniVoiceStageHooks) => Promise<T>;
  /** Indexes this result wrote. Null when the call did not stage audio. */
  staged: (result: T) => number[] | null;
  publish: (indexes: number[], result: T) => Promise<void>;
  /**
   * Runs before the follow-up GPU call starts, so that call can skip the
   * indexes this publish is about to master. Without it the follow-up
   * reads the same pending list and posts those sections again.
   */
  reserve?: (indexes: number[]) => void;
  /** Drops that reservation after the follow-up has already snapshotted it. */
  release?: (indexes: number[]) => void;
}): Promise<T> {
  const seen = new Set<number>();
  let stop = false;
  // Sections this chain has delivered: the rows a GPU call returned, plus the
  // already-cached ones a stage handed back. This is what decides `opening`,
  // and it is counted the moment a body is in, before that body is paused,
  // cached and mastered — the follow-up call is posted from there, so a
  // published-section count would still read zero and call it a head too.
  const delivered = new Set<number>();
  const openingNow = () => delivered.size < OMNIVOICE_OPENING_SOLO_SECTIONS;

  const begin = (): OmniRun<T> => {
    let early: OmniRun<T> | null = null;
    let reserved: number[] = [];
    const opening = openingNow();
    const result = opts.stage({
      opening,
      onResponse: (status, indexes) => {
        if (stop || early) return;
        if (status < 200 || status >= 300 || indexes.length === 0) return;
        if (indexes.every((index) => seen.has(index))) return;
        for (const index of indexes) delivered.add(index);
        opts.reserve?.(indexes);
        reserved = indexes.slice();
        early = begin();
      },
    });
    // The follow-up starts while the previous body is still being capped.
    // Nothing awaits it until that work finishes. A lease loss in that
    // window used to reject with nobody listening, and Node then exited
    // the whole worker. This catch only keeps the rejection observed;
    // the await below still receives it and stops that job.
    void result.catch(() => undefined);
    return {
      result,
      early: () => early,
      reserved: () => reserved,
    };
  };

  const finishEarly = async (run: OmniRun<T>): Promise<void> => {
    const early = run.early();
    if (!early) return;
    await early.result.catch(() => undefined);
    await finishEarly(early);
  };

  let run = begin();
  let latest: T;
  try {
    latest = await run.result;
  } catch (err) {
    stop = true;
    await finishEarly(run);
    throw err;
  }
  for (;;) {
    const indexes = opts.staged(latest);
    if (!indexes || indexes.length === 0) {
      stop = true;
      await finishEarly(run);
      return latest;
    }
    // The same indexes again means the cache write did not land. Stop
    // rather than posting that batch until the tick ends. A follow-up
    // already started has to finish; leaving it running starts the one
    // after it with nobody waiting.
    if (indexes.every((index) => seen.has(index))) {
      stop = true;
      await finishEarly(run);
      return latest;
    }
    for (const index of indexes) {
      seen.add(index);
      delivered.add(index);
    }

    let follow = run.early();
    let reserved = run.reserved();
    if (!follow) {
      opts.reserve?.(indexes);
      reserved = indexes.slice();
      follow = begin();
    }
    try {
      await opts.publish(indexes, latest);
    } catch (err) {
      // Publish failed, usually because the lease moved. The batch already
      // in flight finishes and is cached. Do not post the one after it.
      stop = true;
      await follow.result.catch(() => undefined);
      throw err;
    } finally {
      // The follow-up already snapshotted `reserve`. Later batches can
      // retry a section this publish did not store.
      opts.release?.(reserved);
    }
    try {
      latest = await follow.result;
    } catch (err) {
      stop = true;
      await finishEarly(follow);
      throw err;
    }
    run = follow;
  }
}
