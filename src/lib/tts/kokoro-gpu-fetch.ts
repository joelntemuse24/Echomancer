/**
 * Fetch for the Kokoro GPU app.
 *
 * Node 22's fetch uses undici with a 300 s headers timeout. A Modal web
 * endpoint sends no response headers while the input is only queued, so the
 * default clock drops a cold L4 wait at 300 s even though the input stays
 * queued. The next tick then posts the same section again.
 *
 * This agent waits 20 minutes for headers, past the 15 minute VM wave, so
 * one POST can cover a queue like the 482 s stall on 2026-12-29 and a later
 * tick can still join it. A refused connection still fails in 10 s, and a
 * reset socket still rejects, so a dead request is not held open.
 *
 * The call goes through global fetch so a test stub still sees the POST.
 * Node's fetch honors `dispatcher`; a stub ignores it.
 */

import { Agent } from "undici";

/** Node's default undici headers timeout. The GPU agent must outlast it. */
export const UNDICI_DEFAULT_HEADERS_TIMEOUT_MS = 300_000;

/** VM take-home wave. The GPU header wait is longer than this. */
export const KOKORO_GPU_WAVE_BUDGET_MS = 900_000;

/**
 * Header and body wait for one GPU POST. Longer than the wave so the
 * in-flight request survives the tick that started it.
 */
export const KOKORO_GPU_HEADERS_TIMEOUT_MS = 20 * 60 * 1000;

/** Unreachable host. A queued Modal input is not this case. */
export const KOKORO_GPU_CONNECT_TIMEOUT_MS = 10_000;

const gpuAgent = new Agent({
  headersTimeout: KOKORO_GPU_HEADERS_TIMEOUT_MS,
  bodyTimeout: KOKORO_GPU_HEADERS_TIMEOUT_MS,
  connectTimeout: KOKORO_GPU_CONNECT_TIMEOUT_MS,
});

export const kokoroGpuFetch: typeof fetch = (input, init) =>
  fetch(input, { ...init, dispatcher: gpuAgent } as RequestInit);
