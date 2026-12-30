/**
 * The "just created" intent the voice page hands to the player.
 *
 * Clicking Create navigates straight to the player, which then waits for
 * the first section (or the live stream) to become playable. Marking the
 * new job here lets the player start playback on its own when that first
 * audio arrives — and only for a book created in this tab. Opening a book
 * from the library never marks it, so it never autoplays.
 *
 * The mark is keyed by job id in session storage and is consumed (removed)
 * the first time the player for that book reads it, so it can fire at most
 * once: navigating away and coming back, or reloading a later visit, reads
 * nothing. A book id with no mark is an ordinary open.
 */

const MARKED = "1";

export function autoplayIntentKey(jobId: string): string {
  return `echomancer.autoplay:${jobId}`;
}

interface IntentStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function sessionIntentStorage(): IntentStorage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Record that `jobId` was just created in this tab. Returns false when the
 * job id is empty or storage is unavailable; the book is still created and
 * the player simply opens paused, as before.
 */
export function markAutoplayIntent(
  jobId: string,
  storage: IntentStorage | null = sessionIntentStorage()
): boolean {
  if (!jobId || !storage) return false;
  try {
    storage.setItem(autoplayIntentKey(jobId), MARKED);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read and clear the mark for `jobId`. True exactly once per mark, and only
 * for the job it was written for: consuming another job's id neither
 * reports nor removes that job's mark.
 */
export function consumeAutoplayIntent(
  jobId: string,
  storage: IntentStorage | null = sessionIntentStorage()
): boolean {
  if (!jobId || !storage) return false;
  const key = autoplayIntentKey(jobId);
  try {
    const marked = storage.getItem(key) === MARKED;
    storage.removeItem(key);
    return marked;
  } catch {
    return false;
  }
}
