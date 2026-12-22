/**
 * Contabo-host bound on in-flight Kokoro takes.
 *
 * Modal may scale `echomancer-sowell` and the L4 app to the workspace
 * account limit. This process still holds one WAV (and its copies) per
 * open call, so a 2,500-section book must not open 2,500 sockets on tick 1.
 * The ceiling is host RAM divided by a measured per-lane WAV budget.
 * `KOKORO_WORKER_INFLIGHT` overrides that ceiling. Adaptive ramp starts
 * below the ceiling and grows as takes succeed, and halves on a 429.
 */

import { availableParallelism, totalmem } from "node:os";

/** Kokoro WAV: 24 kHz, 16-bit, mono. */
export const KOKORO_WAV_BYTES_PER_SECOND = 24_000 * 2;
/**
 * A 2,000-character section at a slow pace. The packer never sends more
 * than `SOWELL_MAX_CHARS`.
 */
export const KOKORO_SECTION_MAX_SECONDS = 180;
/**
 * Fetch body, Buffer copy, master PCM, and the upload buffer. One in-flight
 * lane holds this many copies of the WAV.
 */
export const KOKORO_INFLIGHT_WAV_COPIES = 4;
/** Bytes one in-flight Kokoro take is budgeted to hold. */
export const KOKORO_INFLIGHT_BYTES =
  KOKORO_WAV_BYTES_PER_SECOND *
  KOKORO_SECTION_MAX_SECONDS *
  KOKORO_INFLIGHT_WAV_COPIES;
/** Share of host RAM this process may spend on in-flight Kokoro takes. */
export const KOKORO_INFLIGHT_RAM_SHARE = 0.25;

function parsePositiveInt(raw: string | undefined): number | null {
  if (!raw?.trim()) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return null;
  return Math.floor(n);
}

/**
 * Hard ceiling on concurrent Kokoro calls in this process.
 *
 * Local hosts still use their lane count in `sowellCallCap`. This number
 * is the Modal-path worker bound.
 */
export function kokoroHostInFlightCap(
  env: NodeJS.ProcessEnv = process.env,
  hostMem = totalmem()
): number {
  const override = parsePositiveInt(env.KOKORO_WORKER_INFLIGHT);
  if (override != null) return override;
  const mem = Number.isFinite(hostMem) && hostMem > 0 ? hostMem : totalmem();
  const budget = Math.floor(mem * KOKORO_INFLIGHT_RAM_SHARE);
  return Math.max(1, Math.floor(budget / KOKORO_INFLIGHT_BYTES));
}

/** Modest start so a cold Modal fleet is not hit with the full ceiling. */
export function kokoroInFlightStart(
  env: NodeJS.ProcessEnv = process.env,
  hostMem = totalmem(),
  cores = availableParallelism()
): number {
  const cap = kokoroHostInFlightCap(env, hostMem);
  const start = Math.max(8, Math.max(1, Math.floor(cores) || 1) * 2);
  return Math.max(1, Math.min(cap, start));
}

let liveLimit: number | null = null;

function currentLive(
  env: NodeJS.ProcessEnv = process.env,
  hostMem = totalmem()
): number {
  const cap = kokoroHostInFlightCap(env, hostMem);
  if (liveLimit == null) liveLimit = kokoroInFlightStart(env, hostMem);
  return Math.max(1, Math.min(cap, liveLimit));
}

/** In-flight width this process may open right now. */
export function kokoroLiveInFlightLimit(
  env: NodeJS.ProcessEnv = process.env,
  hostMem = totalmem()
): number {
  return currentLive(env, hostMem);
}

/** A take returned. Grow toward the host ceiling. */
export function noteKokoroTakeOk(
  env: NodeJS.ProcessEnv = process.env,
  hostMem = totalmem()
): number {
  const cap = kokoroHostInFlightCap(env, hostMem);
  const current = currentLive(env, hostMem);
  liveLimit = Math.min(cap, Math.max(current + 1, current * 2));
  return liveLimit;
}

/** A container answered 429. Halve the live width. */
export function noteKokoroBusy(
  env: NodeJS.ProcessEnv = process.env,
  hostMem = totalmem()
): number {
  const current = currentLive(env, hostMem);
  liveLimit = Math.max(1, Math.floor(current / 2));
  return liveLimit;
}

export function resetKokoroInFlightForTests(): void {
  liveLimit = null;
}
