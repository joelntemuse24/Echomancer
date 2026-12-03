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
    }
    const next = await follow;
    if (!next.ran) return latest;
    latest = next.value;
  }
}
