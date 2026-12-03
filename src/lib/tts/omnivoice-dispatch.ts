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

/**
 * The next OmniVoice batch starts when the previous one returns.
 * Publishing the batch that just landed runs beside that one follow-up,
 * so the GPU is not idle for the master and playback does not wait for
 * the rest of the book. Each batch is published as soon as it lands.
 * A batch that did not return audio does not start another one.
 */

export async function chainOmniVoiceBatches<T>(opts: {
  stage: () => Promise<T>;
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
  let latest = await opts.stage();
  for (;;) {
    const indexes = opts.staged(latest);
    if (!indexes || indexes.length === 0) return latest;
    // The same indexes again means the cache write did not land. Stop
    // rather than posting that batch until the tick ends.
    if (indexes.every((index) => seen.has(index))) return latest;
    for (const index of indexes) seen.add(index);

    let stop = false;
    // Reserve before stage() snapshots its pending list. The follow-up
    // then asks for the next sections, not a second render of these.
    opts.reserve?.(indexes);
    const follow = (async () => {
      if (stop) return { ran: false as const };
      return { ran: true as const, value: await opts.stage() };
    })();
    try {
      await opts.publish(indexes);
    } catch (err) {
      // Publish failed, usually because the lease moved. The batch already
      // in flight finishes and is cached. Do not post the one after it.
      stop = true;
      await follow.catch(() => undefined);
      throw err;
    } finally {
      // The follow-up already snapshotted `reserve`. Later batches can
      // retry a section this publish did not store.
      opts.release?.(indexes);
    }
    const next = await follow;
    if (!next.ran) return latest;
    latest = next.value;
  }
}
