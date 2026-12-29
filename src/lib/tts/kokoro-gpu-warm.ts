/**
 * One in-flight `{warm:true}` for the Kokoro GPU app.
 *
 * A cold L4 can sit in Modal's queue for minutes before a container starts.
 * Aborting that POST does not cancel the queued input, and a second POST is
 * another render once the container finally comes up. This module keeps one
 * warm request open until the app answers, and section 0 joins that request
 * instead of posting beside it.
 *
 * `min_containers` stays 0. The warm is the same page, voice, and create
 * path that already warms the CPU Kokoro app.
 *
 * This file does not import `providers/kokoro-gpu.ts`, which joins the warm
 * before section 0. The enable check is the same three conditions.
 */

import { kokoroLocalEnabled } from "@/lib/tts/kokoro-local";

type WarmFlight = {
  promise: Promise<boolean>;
};

let warmFlight: WarmFlight | null = null;
let warmReadyAt = 0;

export function resetKokoroGpuWarmForTests(): void {
  warmFlight = null;
  warmReadyAt = 0;
}

export function kokoroGpuWarmInFlight(): boolean {
  return warmFlight != null;
}

/** True when a warm answered recently enough that the 5 s idle may still hold. */
export function kokoroGpuWarmReady(now = Date.now(), scaledownMs = 5_000): boolean {
  return warmReadyAt > 0 && now - warmReadyAt < scaledownMs;
}

function gpuWarmTarget(env: NodeJS.ProcessEnv): { url: string; token: string } | null {
  if (env.KOKORO_GPU === "0") return null;
  if (kokoroLocalEnabled(env)) return null;
  const url = env.KOKORO_GPU_URL?.trim() || "";
  const token =
    env.KOKORO_GPU_TOKEN?.trim() ||
    env.SOWELL_TOKEN?.trim() ||
    env.DREW_TOKEN?.trim() ||
    "";
  if (!url || !token) return null;
  return { url, token };
}

/**
 * Start the GPU warm if none is in flight. Returns immediately. A caller that
 * must not POST section 0 beside a queued warm awaits {@link joinKokoroGpuWarm}.
 */
export function beginKokoroGpuWarm(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): void {
  const target = gpuWarmTarget(env);
  if (!target) return;
  if (warmFlight) return;
  if (kokoroGpuWarmReady()) return;
  const started = Date.now();
  const promise = postKokoroGpuWarm(target.url, target.token, fetchImpl).then(
    (ok) => {
      if (ok) warmReadyAt = Date.now();
      console.info(
        `[kokoro-gpu-warm] ${JSON.stringify({
          ok,
          ms: Date.now() - started,
        })}`
      );
      return ok;
    },
    (err) => {
      console.warn(
        "[kokoro-gpu-warm] failed",
        err instanceof Error ? err.message : err
      );
      return false;
    }
  );
  const flight: WarmFlight = { promise };
  warmFlight = flight;
  void promise.finally(() => {
    if (warmFlight === flight) warmFlight = null;
  });
}

/** Wait for an in-flight warm. A missing warm returns immediately. */
export async function joinKokoroGpuWarm(): Promise<void> {
  const flight = warmFlight;
  if (!flight) return;
  await flight.promise;
}

async function postKokoroGpuWarm(
  url: string,
  token: string,
  fetchImpl: typeof fetch
): Promise<boolean> {
  // No short timeout. A cold L4 queue can outlast the old 45 s CPU warm
  // clock and the 150 s section clock, and aborting leaves the input queued.
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ warm: true }),
  });
  return response.ok || response.status === 429;
}
