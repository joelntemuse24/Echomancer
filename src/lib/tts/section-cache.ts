/**
 * Content-addressed take-home section cache.
 *
 * Key = hash(section text + voice/reference_id + model + latency + speed +
 * chunk length + optional variant). A retry or second generate of the same
 * book skips Fish when the hash hits. Failures here never block synthesis.
 */

import { createHash } from "crypto";
import { deleteFile, downloadFile, fileExists, uploadFile } from "@/lib/storage";

export function sectionCacheKey(opts: {
  text: string;
  voiceId: string;
  model: string;
  latency: string;
  speed?: number;
  chunkLength?: number;
  /** Bust stale cache when the spoken script recipe changes (e.g. Fish cues). */
  variant?: string;
}): string {
  const speed =
    typeof opts.speed === "number" && Number.isFinite(opts.speed)
      ? String(opts.speed)
      : "1";
  const chunk =
    typeof opts.chunkLength === "number" && Number.isFinite(opts.chunkLength)
      ? String(opts.chunkLength)
      : "";
  return createHash("sha256")
    .update(opts.text, "utf8")
    .update("\0")
    .update(opts.voiceId, "utf8")
    .update("\0")
    .update(opts.model, "utf8")
    .update("\0")
    .update(opts.latency, "utf8")
    .update("\0")
    .update(speed, "utf8")
    .update("\0")
    .update(chunk, "utf8")
    .update("\0")
    .update(opts.variant || "", "utf8")
    .digest("hex");
}

function cachePath(key: string, extension: string): string {
  return `tts-cache/${key}.${extension}`;
}

export async function readSectionCache(
  key: string,
  extension: string
): Promise<Buffer | null> {
  const path = cachePath(key, extension);
  try {
    if (!(await fileExists(path))) return null;
    const buf = await downloadFile(path);
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  }
}

function premasteredCachePath(key: string): string {
  return `tts-cache/${key}.premastered`;
}

/** Marks a cached take as already pause-capped and fast-encoded. */
export async function writeSectionCachePremastered(key: string): Promise<void> {
  try {
    await uploadFile("tts-cache", `${key}.premastered`, Buffer.from("1"), "text/plain");
  } catch (err) {
    console.warn(
      "[section-cache] premastered mark failed:",
      err instanceof Error ? err.message : err
    );
  }
}

export async function sectionCacheIsPremastered(key: string): Promise<boolean> {
  try {
    return await fileExists(premasteredCachePath(key));
  } catch {
    return false;
  }
}

/** Drops a leftover premastered mark so a later hit remasters an unmastered take. */
export async function clearSectionCachePremastered(key: string): Promise<void> {
  try {
    if (await fileExists(premasteredCachePath(key))) {
      await deleteFile(premasteredCachePath(key));
    }
  } catch (err) {
    console.warn(
      "[section-cache] premastered clear failed:",
      err instanceof Error ? err.message : err
    );
  }
}

export async function writeSectionCache(
  key: string,
  extension: string,
  audio: Buffer,
  contentType: string,
  abortSignal?: AbortSignal
): Promise<boolean> {
  try {
    await uploadFile(
      "tts-cache",
      `${key}.${extension}`,
      audio,
      contentType,
      abortSignal ? { abortSignal } : undefined
    );
    return true;
  } catch (err) {
    console.warn(
      "[section-cache] write failed:",
      err instanceof Error ? err.message : err
    );
    return false;
  }
}

/**
 * Rewrite a cached take and keep the premastered sidecar in step with it.
 * The sidecar is written only after the audio upload succeeds, and a take
 * that is no longer premastered drops any leftover mark.
 */
export async function rewriteSectionCacheTake(opts: {
  key: string;
  extension: string;
  audio: Buffer;
  contentType: string;
  premastered: boolean;
  abortSignal?: AbortSignal;
}): Promise<boolean> {
  const wrote = await writeSectionCache(
    opts.key,
    opts.extension,
    opts.audio,
    opts.contentType,
    opts.abortSignal
  );
  if (!wrote) return false;
  if (opts.premastered) await writeSectionCachePremastered(opts.key);
  else await clearSectionCachePremastered(opts.key);
  return true;
}
