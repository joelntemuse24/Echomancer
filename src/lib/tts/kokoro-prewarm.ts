/**
 * Tab-scoped warm for the shared Kokoro CPU app (`echomancer-sowell`).
 *
 * `{warm: true}` starts one container and returns after `enter` has loaded
 * the baked runtime (`KOKORO_RUNTIME` torch or onnx). It does not synthesize.
 * The class idles after `SOWELL_SCALEDOWN_SECONDS` (default 5), so this
 * process re-posts until the hold ends. The hold is {@link KOKORO_WARM_HOLD_MS},
 * the same window a Create click already uses. Each tab has its own id.
 * Hiding or closing one tab drops only that tab, and the pings stop when no
 * visible tab remains. A tab that becomes visible again, or an action warm,
 * clears that stop. `min_containers` stays 0.
 *
 * A clone never reaches this file. A missing Kokoro URL fails open.
 */

import { KOKORO_WARM_HOLD_MS, postWarm, postWarmDetailed, warmTarget } from "@/lib/capacity/warm";
import {
  beginKokoroGpuWarm,
  joinKokoroGpuWarm,
  kokoroGpuWarmInFlight,
} from "@/lib/tts/kokoro-gpu-warm";
import { kokoroLocalEnabled } from "@/lib/tts/kokoro-local";
import { kokoroWarmVoiceId } from "@/lib/tts/kokoro-voice-ids";

export { kokoroWarmVoiceId };

/** Deployed idle window. Matches `scaledown_seconds()` in `modal/sowell_worker.py`. */
export const KOKORO_SCALEDOWN_DEFAULT_S = 5;
/** Same worker-accept wait the OmniVoice page warm already uses. */
export const KOKORO_PREWARM_DISPATCH_MS = 8_000;
/** Same status-probe wait the OmniVoice page warm already uses. */
export const KOKORO_PREWARM_PROBE_MS = 3_000;

export type KokoroWarmHold = "visit" | "action";
export type KokoroWarmPost = "ready" | "unconfigured" | "unreachable";

export function kokoroScaledownSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.SOWELL_SCALEDOWN_SECONDS);
  const n = Number.isFinite(raw) ? Math.floor(raw) : KOKORO_SCALEDOWN_DEFAULT_S;
  return Math.max(2, Math.min(1200, n));
}

export function kokoroPrewarmHoldMs(): number {
  return KOKORO_WARM_HOLD_MS;
}

/**
 * Follow-up POST times, from the moment the container answered.
 * Each gap is inside the scaledown window. The last one is
 * `hold − scaledown`, so the container goes idle as the hold ends.
 */
export function kokoroPrewarmDelays(
  holdMs = KOKORO_WARM_HOLD_MS,
  scaledownS = KOKORO_SCALEDOWN_DEFAULT_S
): number[] {
  const scaledownMs = Math.max(2_000, Math.floor(scaledownS) * 1000);
  if (!(holdMs > scaledownMs)) return [];
  // Half the idle window, so a ping lands before the container scales down.
  // OmniVoice uses a 5s floor because its idle is 10s; Kokoro idles at 5s.
  const interval = Math.max(1, Math.floor(scaledownMs / 2));
  const last = holdMs - scaledownMs;
  const delays: number[] = [];
  for (let t = interval; t < last; t += interval) delays.push(t);
  delays.push(last);
  return delays;
}

export function kokoroWorkerTarget(env: NodeJS.ProcessEnv = process.env): {
  hasWorkerUrl: boolean;
  hasWorkerSecret: boolean;
  origin: string | null;
} {
  const raw = (env.WORKER_URL || env.TAKEHOME_WORKER_URL || "").trim();
  const secret = (
    env.WORKER_SECRET ||
    env.TAKEHOME_WORKER_SECRET ||
    env.INTERNAL_JOB_SECRET ||
    ""
  ).trim();
  let origin: string | null = null;
  if (raw) {
    try {
      origin = new URL(raw).origin;
    } catch {
      origin = null;
    }
  }
  return {
    hasWorkerUrl: Boolean(origin),
    hasWorkerSecret: Boolean(secret),
    origin,
  };
}

type Slot = {
  stopped: boolean;
  holdMs: number;
  holdUntil: number;
  readyAt: number;
  sent: number;
  holding: boolean;
  inflight: Promise<void> | null;
  wake: (() => void) | null;
  env: NodeJS.ProcessEnv;
  fetchImpl: typeof fetch;
};

const hiddenUsers = new Set<string>();
const visibleTabs = new Map<string, Set<string>>();
let slot: Slot | null = null;

export function resetKokoroPrewarmForTests(): void {
  if (slot) {
    slot.stopped = true;
    slot.wake?.();
  }
  slot = null;
  hiddenUsers.clear();
  visibleTabs.clear();
}

function tabsFor(userId: string): Set<string> {
  let tabs = visibleTabs.get(userId);
  if (!tabs) {
    tabs = new Set();
    visibleTabs.set(userId, tabs);
  }
  return tabs;
}

function anyVisibleTab(): boolean {
  for (const tabs of visibleTabs.values()) {
    if (tabs.size > 0) return true;
  }
  return false;
}

export function showKokoroTab(
  userId: string | null | undefined,
  tabId: string | null | undefined
): void {
  if (!userId || !tabId) return;
  tabsFor(userId).add(tabId);
  hiddenUsers.delete(userId);
  if (!slot) return;
  slot.stopped = false;
  if (!slot.readyAt || slot.inflight) return;
  if (slot.holdUntil < slot.readyAt + slot.holdMs) {
    slot.holdUntil = slot.readyAt + slot.holdMs;
  }
  ensureHoldLoop(slot);
}

export function kokoroPrewarmLive(): boolean {
  if (!slot || slot.stopped) return false;
  return slot.inflight != null || Date.now() < slot.holdUntil;
}

export function kokoroPrewarmTracked(): boolean {
  return slot != null;
}

function ensureHoldLoop(current: Slot): void {
  if (current.holding || current.stopped || !current.readyAt) return;
  current.holding = true;
  void (async () => {
    try {
      while (!current.stopped) {
        const delays = kokoroPrewarmDelays(current.holdMs, kokoroScaledownSeconds(current.env));
        const next = delays[current.sent];
        if (next == null || current.readyAt + next >= current.holdUntil) break;
        const wait = current.readyAt + next - Date.now();
        if (wait > 0) {
          await sleepUntil(wait, current);
          continue;
        }
        if (Date.now() >= current.holdUntil) break;
        // Due, or overdue because the loop was blocked while prep ran: send
        // this ping now. Points missed in the meantime are skipped after it,
        // so a stall costs one catch-up ping, never a burst. A hidden tab
        // sets `stopped` and never reaches here.
        current.sent += 1;
        // Keep the L4 up for the same hold. A ping while the cold warm is
        // still queued would be a second input, so wait until that warm ends.
        if (!kokoroGpuWarmInFlight()) {
          void joinKokoroGpuWarm().then(() => {
            beginKokoroGpuWarm(current.env, current.fetchImpl);
          });
        }
        const ping = postWarm("kokoro", current.env, current.fetchImpl).then(
          (result) => {
            logKokoroWarm({ phase: "ping", result });
          },
          () => {
            logKokoroWarm({ phase: "ping", result: "unreachable" });
          }
        );
        current.inflight = ping.then(
          () => undefined,
          () => undefined
        );
        await ping;
        if (slot === current) current.inflight = null;
        const fresh = kokoroPrewarmDelays(current.holdMs, kokoroScaledownSeconds(current.env));
        while (current.sent < fresh.length && current.readyAt + fresh[current.sent]! <= Date.now()) {
          current.sent += 1;
        }
      }
    } finally {
      current.holding = false;
    }
  })();
}

export function beginKokoroPrewarm(
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  holdMs = KOKORO_WARM_HOLD_MS,
  tabId?: string | null
): Promise<KokoroWarmPost> {
  if (kokoroLocalEnabled(env)) return Promise.resolve("unconfigured");
  // The L4 is a different app from the CPU fleet. Start it on the same
  // page, voice, and create warm, and do not wait for the cold queue here.
  beginKokoroGpuWarm(env, fetchImpl);
  if (!warmTarget("kokoro", env)) return Promise.resolve("unconfigured");
  if (tabId) showKokoroTab(userId, tabId);
  if (slot && slot.inflight) {
    hiddenUsers.delete(userId);
    slot.stopped = false;
    if (holdMs > slot.holdMs) slot.holdMs = holdMs;
    return Promise.resolve("ready");
  }
  if (slot && !slot.stopped && slot.readyAt && Date.now() < slot.holdUntil) {
    hiddenUsers.delete(userId);
    if (holdMs > slot.holdMs) {
      slot.holdMs = holdMs;
      slot.holdUntil = slot.readyAt + slot.holdMs;
      ensureHoldLoop(slot);
    }
    return Promise.resolve("ready");
  }
  if (hiddenUsers.has(userId) && !anyVisibleTab()) {
    return Promise.resolve("ready");
  }
  hiddenUsers.delete(userId);
  if (slot) {
    slot.stopped = true;
    slot.wake?.();
  }
  const current: Slot = {
    stopped: false,
    holdMs,
    holdUntil: Date.now() + holdMs,
    readyAt: 0,
    sent: 0,
    holding: false,
    inflight: null,
    wake: null,
    env,
    fetchImpl,
  };
  slot = current;
  const postedAt = Date.now();
  const coldDetailed = postWarmDetailed("kokoro", env, fetchImpl);
  const cold = coldDetailed.then((row) => row.result);
  current.inflight = cold.then(
    () => undefined,
    () => undefined
  );
  void coldDetailed.then(({ result, answeredAt }) => {
    logKokoroWarm({ userId, phase: "post", result, ms: Date.now() - postedAt });
    if (slot === current) current.inflight = null;
    if (result !== "ready") {
      current.holdUntil = 0;
      return;
    }
    if (current.stopped) {
      current.holdUntil = 0;
      return;
    }
    // Time the hold from when the container answered (its Date header when
    // sane), not from when a busy loop processed the reply.
    current.readyAt = answeredAt;
    current.holdUntil = current.readyAt + current.holdMs;
    ensureHoldLoop(current);
  });
  return cold;
}

export function stopKokoroPrewarm(
  userId: string | null | undefined,
  tabId?: string | null
): void {
  if (!userId) return;
  if (tabId) {
    const tabs = visibleTabs.get(userId);
    tabs?.delete(tabId);
    if (tabs && tabs.size > 0) return;
    visibleTabs.delete(userId);
  } else {
    visibleTabs.delete(userId);
  }
  hiddenUsers.add(userId);
  if (anyVisibleTab()) return;
  if (!slot) return;
  slot.stopped = true;
  slot.holdUntil = 0;
  slot.wake?.();
}

function sleepUntil(ms: number, current: Slot): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      if (current.wake === finish) current.wake = null;
      resolve();
    }
    current.wake = finish;
  });
}

export async function dispatchKokoroPrewarm(
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  holdMs = KOKORO_WARM_HOLD_MS,
  tabId?: string | null
): Promise<"started" | "unreachable" | "timeout"> {
  const secret = (
    env.WORKER_SECRET ||
    env.TAKEHOME_WORKER_SECRET ||
    env.INTERNAL_JOB_SECRET ||
    ""
  ).trim();
  const target = kokoroWorkerTarget(env);
  if (!target.origin || !target.hasWorkerSecret) return "unreachable";
  try {
    const response = await fetchImpl(`${target.origin}/kokoro-warm`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({
        userId,
        holdMs,
        ...(tabId ? { tabId } : {}),
      }),
      signal: AbortSignal.timeout(KOKORO_PREWARM_DISPATCH_MS),
    });
    if (response.status === 202 || response.ok) return "started";
    return "unreachable";
  } catch (err) {
    if (isTimeout(err)) return "timeout";
    return "unreachable";
  }
}

export async function dispatchKokoroTabVisible(
  userId: string,
  tabId: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  const secret = (
    env.WORKER_SECRET ||
    env.TAKEHOME_WORKER_SECRET ||
    env.INTERNAL_JOB_SECRET ||
    ""
  ).trim();
  const target = kokoroWorkerTarget(env);
  if (!target.origin || !secret || !tabId) {
    showKokoroTab(userId, tabId);
    return;
  }
  try {
    await fetchImpl(`${target.origin}/kokoro-warm`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({ userId, tabId, visible: true }),
      signal: AbortSignal.timeout(KOKORO_PREWARM_PROBE_MS),
      keepalive: true,
    });
  } catch {
    showKokoroTab(userId, tabId);
  }
}

export async function dispatchKokoroPrewarmStop(
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  tabId?: string | null
): Promise<void> {
  const secret = (
    env.WORKER_SECRET ||
    env.TAKEHOME_WORKER_SECRET ||
    env.INTERNAL_JOB_SECRET ||
    ""
  ).trim();
  const target = kokoroWorkerTarget(env);
  if (!target.origin || !secret) {
    stopKokoroPrewarm(userId, tabId);
    return;
  }
  try {
    await fetchImpl(`${target.origin}/kokoro-warm-stop`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({ userId, ...(tabId ? { tabId } : {}) }),
      signal: AbortSignal.timeout(KOKORO_PREWARM_PROBE_MS),
      keepalive: true,
    });
  } catch {
    stopKokoroPrewarm(userId, tabId);
  }
}

export async function probeKokoroPrewarm(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<boolean | null> {
  const raw = (env.WORKER_URL || env.TAKEHOME_WORKER_URL || "").trim();
  if (!raw) return kokoroPrewarmTracked();
  const secret = (
    env.WORKER_SECRET ||
    env.TAKEHOME_WORKER_SECRET ||
    env.INTERNAL_JOB_SECRET ||
    ""
  ).trim();
  if (!secret) return null;
  let origin: string;
  try {
    origin = new URL(raw).origin;
  } catch {
    return null;
  }
  try {
    const response = await fetchImpl(`${origin}/kokoro-warm-status`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(KOKORO_PREWARM_PROBE_MS),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { live?: unknown };
    return body.live === true;
  } catch {
    return null;
  }
}

function logKokoroWarm(event: Record<string, unknown>): void {
  console.info(`[kokoro-warm] ${JSON.stringify(event)}`);
}

function isTimeout(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}
