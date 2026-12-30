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

import { responseAnsweredAt } from "@/lib/capacity/warm-answer";
import { kokoroGpuFetch } from "@/lib/tts/kokoro-gpu-fetch";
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

/**
 * Modal queue estimate: the client's wall clock minus the container's own
 * restore (and, when the response carries it, its render wall time). Queue
 * time is logged separately from restore so a congested fleet is visible.
 */
export function warmQueueEstMs(
  totalMs: number,
  restoreMs?: number,
  execMs?: number
): number | undefined {
  if (execMs !== undefined && Number.isFinite(execMs)) {
    return Math.max(0, Math.round(totalMs - execMs - (restoreMs ?? 0)));
  }
  if (restoreMs !== undefined && restoreMs > 0) {
    return Math.max(0, Math.round(totalMs - restoreMs));
  }
  return undefined;
}

function modalRestoreMs(response: Response): number | undefined {
  const raw = response.headers.get("x-modal-restore-ms")?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

function modalExecMs(response: Response): number | undefined {
  const raw = response.headers.get("x-sowell-wall-ms")?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

function modalGpu(response: Response): string | undefined {
  const raw = response.headers.get("x-modal-gpu")?.trim();
  return raw || undefined;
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
  fetchImpl: typeof fetch = kokoroGpuFetch
): void {
  const target = gpuWarmTarget(env);
  if (!target) return;
  if (warmFlight) return;
  if (kokoroGpuWarmReady()) return;
  // The page warm passes the process fetch. That clock is 300 s, which is
  // shorter than a cold L4 queue. Tests pass their own fetch and keep it.
  const gpuFetch = fetchImpl === fetch ? kokoroGpuFetch : fetchImpl;
  const started = Date.now();
  const promise = postKokoroGpuWarm(target.url, target.token, gpuFetch).then(
    ({ ok, answeredAt, totalMs, restoreMs, gpu, queueEstMs }) => {
      // The container's own answer time, so a busy loop processing the reply
      // late does not stretch the 5 s readiness window past scaledown.
      if (ok) warmReadyAt = answeredAt;
      const total_ms = totalMs ?? Date.now() - started;
      console.info(
        `[kokoro-gpu-warm] ${JSON.stringify({
          ok,
          ms: total_ms,
          total_ms,
          restore_ms: restoreMs,
          queue_est_ms: queueEstMs,
          gpu,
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

/**
 * Wait for an in-flight warm. A missing warm returns immediately.
 * Cancel stops this waiter only. The warm POST stays open so Modal does
 * not keep a second queued input after the caller gives up.
 */
export async function joinKokoroGpuWarm(signal?: AbortSignal): Promise<void> {
  const flight = warmFlight;
  if (!flight) return;
  if (!signal) {
    await flight.promise;
    return;
  }
  if (signal.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      reject(new DOMException("The operation was aborted.", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    flight.promise.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

async function postKokoroGpuWarm(
  url: string,
  token: string,
  fetchImpl: typeof fetch
): Promise<{
  ok: boolean;
  answeredAt: number;
  totalMs: number;
  restoreMs?: number;
  gpu?: string;
  execMs?: number;
  queueEstMs?: number;
}> {
  // No short timeout. A cold L4 queue can outlast the old 45 s CPU warm
  // clock and the 150 s section clock, and aborting leaves the input queued.
  const postedAt = Date.now();
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ warm: true }),
  });
  const totalMs = Math.max(0, Date.now() - postedAt);
  const restoreMs = modalRestoreMs(response);
  const execMs = modalExecMs(response);
  return {
    ok: response.ok || response.status === 429,
    answeredAt: responseAnsweredAt(response, postedAt, Date.now()),
    totalMs,
    restoreMs,
    gpu: modalGpu(response),
    execMs,
    queueEstMs: warmQueueEstMs(totalMs, restoreMs, execMs),
  };
}
