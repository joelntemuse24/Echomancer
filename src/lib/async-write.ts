/**
 * Non-blocking Turso/R2 writes. The caller does not wait, a rejection is
 * logged, and tests can flush the set before they read the row back.
 */

const pending = new Set<Promise<void>>();

export function deferWrite(label: string, work: Promise<unknown>): void {
  const tracked = Promise.resolve(work)
    .then(() => undefined)
    .catch((err: unknown) => {
      console.warn(
        `[defer-write] ${label}`,
        err instanceof Error ? err.message : err
      );
    })
    .finally(() => {
      pending.delete(tracked);
    });
  pending.add(tracked);
}

/** Wait until every deferred write started so far has settled. */
export async function flushDeferredWrites(): Promise<void> {
  while (pending.size > 0) {
    await Promise.all([...pending]);
  }
}
