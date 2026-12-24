/**
 * Walter (internal id `sowell`) is a separate Kokoro-82M voice pack. It is
 * not a stock Edge voice and it is not a Fish clone. The pack is not in the
 * web bundle. Synthesis is an HTTP call to the Modal CPU app. The take-home
 * VM does not run it.
 *
 * The id stays `sowell` so stored books, saved picks, and
 * `public/voice-previews/sowell.mp3` keep working; only the listed name moved
 * to Walter. The customer-facing error strings say Walter for that reason.
 */

import { KOKORO_PRONUNCIATION_SUFFIX } from "@/lib/tts/kokoro-pronunciation";
import {
  kokoroLocalConcurrency,
  kokoroLocalLoopbackAllowed,
} from "@/lib/tts/kokoro-local";
import { kokoroHostInFlightCap } from "@/lib/tts/kokoro-inflight";
import { SOWELL_CATALOG_VOICE_ID } from "@/lib/tts/sowell-id";
import { kokoroFujisakiSuffix } from "@/lib/tts/kokoro-fujisaki";
import { KOKORO_FAST_MP3_CACHE_SUFFIX } from "@/lib/tts/kokoro-master";

export { SOWELL_CATALOG_VOICE_ID };
export const SOWELL_PACK_SHA256 =
  "a9fa4422864e0048d035ead9ad6a304170f73aec409271903b05c9a789c7510d";
/** Cache identity. The pack hash is in it so another file cannot replay. */
export function sowellCacheVariant(env: NodeJS.ProcessEnv = process.env): string {
  return `sowell-kokoro82m-v1_0-${SOWELL_PACK_SHA256.slice(0, 12)}${KOKORO_PRONUNCIATION_SUFFIX}${KOKORO_FAST_MP3_CACHE_SUFFIX}${kokoroFujisakiSuffix(env)}`;
}
export const SOWELL_CACHE_VARIANT = sowellCacheVariant();
/**
 * One HTTP call. Kokoro aims at 510 phonemes and can still emit 511.
 * That run is split so every phoneme is kept; a piece that would have to
 * drop text is still refused. Ordinary prose does not drop words (measured
 * at 2,699 characters). The book packer uses the same ceiling, so a section
 * is not a 280-character shard. A whole book still cannot be one call.
 */
export const SOWELL_MAX_CHARS = 2000;
/**
 * Pieces of one over-cap section run at most this many at a time. A section
 * is packed to {@link SOWELL_MAX_CHARS}, so this is only reached by a
 * hand-entered or legacy row; it stays at two so a split section cannot
 * take lane capacity from the sections behind it.
 */
export const SOWELL_PIECE_IN_FLIGHT = 2;
/** Calls one ONNX container serves when `KOKORO_STREAMS` is unset. */
export const SOWELL_ONNX_STREAMS_DEFAULT = 4;

/** True when this worker is pointed at the ONNX image. Unset is torch. */
export function kokoroRuntimeIsOnnx(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.KOKORO_RUNTIME ?? "").trim().toLowerCase() === "onnx";
}

/**
 * Calls one container serves. Torch is 1. ONNX is 4 unless
 * `KOKORO_STREAMS_PER_CONTAINER` names another count in 1..8.
 * The 8 ceiling is the per-container stream hardware limit, not a fleet cap.
 */
export function sowellStreamsPerContainer(env: NodeJS.ProcessEnv = process.env): number {
  if (!kokoroRuntimeIsOnnx(env)) return 1;
  const raw = env.KOKORO_STREAMS_PER_CONTAINER?.trim();
  const parsed = raw ? Number(raw) : SOWELL_ONNX_STREAMS_DEFAULT;
  const n = Number.isFinite(parsed) ? Math.floor(parsed) : SOWELL_ONNX_STREAMS_DEFAULT;
  if (n < 1) return SOWELL_ONNX_STREAMS_DEFAULT;
  return Math.min(8, n);
}

/**
 * Concurrent Kokoro calls this process may open.
 *
 * A local server is bounded by its lane count. Modal has no
 * `max_containers` ceiling; this process still caps in-flight WAVs from
 * host RAM (`kokoroHostInFlightCap`).
 */
export function sowellCallCap(env: NodeJS.ProcessEnv = process.env): number {
  const local = kokoroLocalConcurrency(env);
  if (local != null) return local;
  return kokoroHostInFlightCap(env);
}

/**
 * Unset per-book ceiling. Local stays at the host lane count. Modal uses
 * the Contabo in-flight cap unless `SOWELL_BOOK_LANES` is set.
 */
export function defaultSowellBookLanes(
  env: NodeJS.ProcessEnv = process.env,
  cap = sowellCallCap(env)
): number {
  return Math.max(1, Math.floor(cap) || 1);
}

/**
 * Configured book lanes. A local server still clamps to its lane count.
 * Modal honours `SOWELL_BOOK_LANES` when set, clamped to the host cap.
 */
export function sowellBookLanes(env: NodeJS.ProcessEnv = process.env): number {
  const cap = sowellCallCap(env);
  const raw = env.SOWELL_BOOK_LANES?.trim();
  const fallback = defaultSowellBookLanes(env, cap);
  if (!raw) return fallback;
  const parsed = Number(raw);
  const n = Number.isFinite(parsed) ? Math.floor(parsed) : fallback;
  return Math.min(cap, Math.max(1, n));
}

export function sowellEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SOWELL_ENABLED === "1";
}

export class SowellNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SowellNotConfiguredError";
  }
}

/** The Modal endpoint, or a throw. Loopback is refused on the take-home VM. */
export function sowellEndpoint(env: NodeJS.ProcessEnv = process.env): string {
  if (!sowellEnabled(env)) {
    throw new SowellNotConfiguredError("Walter is not enabled.");
  }
  const raw = env.SOWELL_URL?.trim() || "";
  if (!raw) throw new SowellNotConfiguredError("Walter is not configured (SOWELL_URL).");
  if (!env.SOWELL_TOKEN?.trim()) {
    throw new SowellNotConfiguredError("Walter is not configured (SOWELL_TOKEN).");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SowellNotConfiguredError("SOWELL_URL must be an absolute URL.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new SowellNotConfiguredError("SOWELL_URL must be http or https.");
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    throw new SowellNotConfiguredError("SOWELL_URL is the endpoint host, with no path.");
  }
  const host = url.hostname.toLowerCase();
  if (
    env.WORKER === "1" &&
    !kokoroLocalLoopbackAllowed(env) &&
    (host === "localhost" || host === "127.0.0.1" || host === "::1")
  ) {
    throw new SowellNotConfiguredError(
      "Walter synthesis on the take-home VM is refused."
    );
  }
  return url.origin;
}

export function sowellReady(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    sowellEndpoint(env);
    return true;
  } catch {
    return false;
  }
}
