/**
 * Server-process memory for chapter lists served to the player.
 *
 * A generating book is polled every couple of seconds. Its early chapter file
 * and packed outline are written once, so both are cached per job with the
 * overlay reader's bounds: a found value lives for the overlay hit window and
 * the map is bounded to the overlay job count.
 *
 * A ready book's served list is kept as-is once computed. The worker's derived
 * overlay can land after the book is ready and after the player stopped
 * polling; without this snapshot a later request could serve a different list
 * than the ready poll did. Writing or clearing an overlay drops the snapshot
 * so the freshly written overlay stays visible immediately.
 */
import type { PlayerChapter } from "@/lib/player/chapter-nav";
import { JOB_POLL_FIRST_AUDIO_MS } from "@/lib/player/poll-schedule";

/** Same bounds as the overlay read cache in `chapter-overlay.ts`. */
export const CHAPTER_CACHE_MAX_JOBS = 64;
export const CHAPTER_CACHE_MISS_TTL_MS = 30_000;
export const CHAPTER_CACHE_HIT_TTL_MS = 5 * 60_000;

type Entry<T> = { value: T | null; at: number };

const earlyInputs = new Map<string, Entry<unknown>>();
const readySnapshots = new Map<string, PlayerChapter[]>();

function trimmed<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

/**
 * Per-job chapter input (early tree, outline sections, speakable text).
 * A found value is kept for the overlay hit window. A missing or unreadable
 * object is remembered only for the player's fastest generating poll interval,
 * so repeated polls do not re-read storage while the early file is still
 * being written and the next poll after it lands picks it up.
 */
export async function cachedChapterInput<T>(
  jobId: string,
  name: string,
  load: () => Promise<T | null>
): Promise<T | null> {
  const key = `${jobId}:${name}`;
  const cached = earlyInputs.get(key) as Entry<T> | undefined;
  if (cached) {
    const ttl =
      cached.value != null ? CHAPTER_CACHE_HIT_TTL_MS : JOB_POLL_FIRST_AUDIO_MS;
    if (Date.now() - cached.at < ttl) return cached.value;
  }
  let value: T | null = null;
  try {
    value = await load();
  } catch {
    value = null;
  }
  earlyInputs.delete(key);
  earlyInputs.set(key, { value, at: Date.now() });
  trimmed(earlyInputs, CHAPTER_CACHE_MAX_JOBS);
  return value;
}

/** The list already served for a ready book at this audio path. */
export function readyChapterSnapshot(jobId: string, audioKey: string): PlayerChapter[] | null {
  const key = `${jobId}:${audioKey}`;
  const hit = readySnapshots.get(key);
  if (!hit) return null;
  readySnapshots.delete(key);
  readySnapshots.set(key, hit);
  return hit;
}

export function rememberReadyChapterSnapshot(
  jobId: string,
  audioKey: string,
  chapters: PlayerChapter[]
): void {
  const key = `${jobId}:${audioKey}`;
  readySnapshots.delete(key);
  readySnapshots.set(key, chapters);
  trimmed(readySnapshots, CHAPTER_CACHE_MAX_JOBS);
}

/** The served ready list may change now (fresh overlay, cleared overlay, retry). */
export function clearReadyChapterSnapshots(jobId: string, audioKey?: string): void {
  if (audioKey != null) {
    readySnapshots.delete(`${jobId}:${audioKey}`);
    return;
  }
  const prefix = `${jobId}:`;
  for (const key of [...readySnapshots.keys()]) {
    if (key.startsWith(prefix)) readySnapshots.delete(key);
  }
}

/** Drop every cached read and snapshot for a job that is starting over. */
export function forgetChapterServeCache(jobId: string): void {
  const prefix = `${jobId}:`;
  for (const key of [...earlyInputs.keys()]) {
    if (key.startsWith(prefix)) earlyInputs.delete(key);
  }
  clearReadyChapterSnapshots(jobId);
}

export function resetChapterServeCachesForTests(): void {
  earlyInputs.clear();
  readySnapshots.clear();
}
