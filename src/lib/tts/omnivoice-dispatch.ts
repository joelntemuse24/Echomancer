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
   * The response body is in and the rows are audio. A 2xx starts the
   * next GPU call now, so the 10s scaledown does not fire during pause
   * capping and the cache write. The body is already read, so this POST
   * is not a second input on a busy container. The indexes are reserved
   * before the follow-up snapshots pending.
   */
  onResponse: (status: number, indexes: number[]) => void;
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
