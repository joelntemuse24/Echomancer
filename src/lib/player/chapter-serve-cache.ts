import { JOB_POLL_FIRST_AUDIO_MS } from "@/lib/player/poll-schedule";

export const CHAPTER_CACHE_MAX_JOBS = 64;
export const CHAPTER_CACHE_MISS_TTL_MS = 30_000;
export const CHAPTER_CACHE_HIT_TTL_MS = 5 * 60_000;

type Entry<T> =
  | { pending: Promise<T | null> }
  | { value: T | null; at: number };

const inputs = new Map<string, Entry<unknown>>();

export async function cachedChapterInput<T>(
  jobId: string,
  name: string,
  load: () => Promise<T | null>
): Promise<T | null> {
  const key = `${jobId}:${name}`;
  const cached = inputs.get(key) as Entry<T> | undefined;
  if (cached) {
    if ("pending" in cached) return cached.pending;
    const ttl = cached.value == null ? JOB_POLL_FIRST_AUDIO_MS : CHAPTER_CACHE_HIT_TTL_MS;
    if (Date.now() - cached.at < ttl) return cached.value;
  }

  const pending = Promise.resolve().then(load).catch(() => null);
  const entry = { pending };
  inputs.delete(key);
  inputs.set(key, entry);
  const value = await pending;
  // A retry can evict this entry while storage is still answering.
  if (inputs.get(key) === entry) inputs.set(key, { value, at: Date.now() });
  if (inputs.size > CHAPTER_CACHE_MAX_JOBS) {
    for (const [id, candidate] of inputs) {
      if (!("pending" in candidate)) inputs.delete(id);
      if (inputs.size <= CHAPTER_CACHE_MAX_JOBS) break;
    }
  }
  return value;
}

export function forgetChapterServeCache(jobId: string): void {
  const prefix = `${jobId}:`;
  for (const key of inputs.keys()) {
    if (key.startsWith(prefix)) inputs.delete(key);
  }
}

export function resetChapterServeCachesForTests(): void {
  inputs.clear();
}
