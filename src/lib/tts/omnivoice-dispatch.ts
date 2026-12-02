/**
 * The next OmniVoice batch starts when the previous one returns.
 * Publishing the batch that just landed runs beside that follow-up, so the
 * GPU is not idle for the rest of the tick. A batch that did not return
 * audio does not start another one.
 */

export async function chainOmniVoiceBatches<T>(opts: {
  stage: () => Promise<T>;
  /** Indexes this result wrote. Null when the call did not stage audio. */
  staged: (result: T) => number[] | null;
  publish: (indexes: number[]) => Promise<void>;
}): Promise<T> {
  const first = await opts.stage();
  const indexes = opts.staged(first);
  if (!indexes || indexes.length === 0) return first;

  const seen = new Set(indexes);
  let stop = false;
  const follow = (async () => {
    let latest: T = first;
    while (!stop) {
      const next = await opts.stage();
      const more = opts.staged(next);
      if (!more || more.length === 0) return next;
      // The same indexes again means the cache write did not land. Stop
      // rather than posting that batch until the tick ends.
      if (more.every((index) => seen.has(index))) return latest;
      for (const index of more) seen.add(index);
      latest = next;
    }
    return latest;
  })();

  try {
    await opts.publish(indexes);
    return await follow;
  } catch (err) {
    // Publish failed, usually because the lease moved. The batch already
    // in flight finishes and is cached. Do not post the one after it.
    stop = true;
    await follow.catch(() => undefined);
    throw err;
  }
}
