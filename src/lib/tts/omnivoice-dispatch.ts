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

export type OmniVoiceStageHooks = {
  /**
   * The HTTP status is in and the body is not read yet. A 2xx starts the
   * next GPU call now, so the 10s scaledown does not fire during the
   * body read and the cache write. The indexes are the ones this call
   * asked for. They are reserved before the follow-up snapshots pending.
   */
  onResponse: (status: number, indexes: number[]) => void;
};

type OmniRun<T> = {
  result: Promise<T>;
  early: () => OmniRun<T> | null;
  reserved: () => number[];
};

/**
 * The next OmniVoice call starts when the previous response status is in,
 * while that body is still being read. Publishing the batch that just
 * landed still runs beside that follow-up. A batch that did not return
 * audio does not start another one. When the stage does not report a
 * status, the follow-up starts as the stage returns, beside publish.
 */
export async function chainOmniVoiceBatches<T>(opts: {
  stage: (hooks: OmniVoiceStageHooks) => Promise<T>;
  /** Indexes this result wrote. Null when the call did not stage audio. */
  staged: (result: T) => number[] | null;
  publish: (indexes: number[]) => Promise<void>;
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

  const begin = (): OmniRun<T> => {
    let early: OmniRun<T> | null = null;
    let reserved: number[] = [];
    const result = opts.stage({
      onResponse: (status, indexes) => {
        if (stop || early) return;
        if (status < 200 || status >= 300 || indexes.length === 0) return;
        if (indexes.every((index) => seen.has(index))) return;
        opts.reserve?.(indexes);
        reserved = indexes.slice();
        early = begin();
      },
    });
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
    // rather than posting that batch until the tick ends.
    if (indexes.every((index) => seen.has(index))) return latest;
    for (const index of indexes) seen.add(index);

    let follow = run.early();
    let reserved = run.reserved();
    if (!follow) {
      opts.reserve?.(indexes);
      reserved = indexes.slice();
      follow = begin();
    }
    try {
      await opts.publish(indexes);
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
