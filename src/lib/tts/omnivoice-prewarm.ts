/**
 * Cheap OmniVoice GPU warm. S2 is never called, and a stock voice never
 * reaches this file.
 *
 * One POST of `{ warm: true }` starts a container. `enter` restores the
 * snapshot before the handler, and the handler returns without `generate`.
 * The class still idles after 10s, so this process re-posts until 2.5
 * minutes after the container answers. Those posts stop when that user's
 * book is about to render, so the book waits for the open warm call
 * instead of starting a second GPU.
 *
 * An abandoned warm is the cold restore (about 75s, the same boot Make
 * pays today) plus the 2.5 minute hold. At the L4 rate in
 * `modal/omnivoice_worker.py` ($0.80/h) that is about $0.05. A book that
 * starts inside the hold pays the restore anyway and does not pay a
 * second boot. Scaledown for a real render stays 10s: the hold is only
 * these pings.
 */

import { randomUUID } from "node:crypto";
import { claimWarmPool, releaseWarmPool } from "@/lib/capacity/warm";
import { persistRemoteEvent } from "@/lib/remote/store";
import { execute, queryOne } from "@/lib/turso";
import { omnivoiceBatchUrl } from "@/lib/tts/providers/omnivoice";
import { omnivoiceConfigured } from "@/lib/tts/providers/omnivoice-config";

/** How long the pings keep the prewarmed container up after it answers. */
export const OMNIVOICE_PREWARM_HOLD_MS = 150_000;
/** A second prewarm for the same person inside this window does not POST. */
export const OMNIVOICE_PREWARM_CLAIM_MS = 180_000;
/**
 * The worker accept. A claim younger than this is still that POST, so a
 * second tab does not drop it and start another GPU.
 */
export const OMNIVOICE_PREWARM_DISPATCH_MS = 10_000;
/** Deployed idle window. An override cannot raise it past this. */
export const OMNIVOICE_SCALEDOWN_S = 10;
/** Modal's published L4 rate, the figure in `omnivoice_worker.py`. */
export const OMNIVOICE_L4_USD_PER_HOUR = 0.8;
/** Cold restore measured on book ee478c9b (Make to first audio, ~75s). */
export const OMNIVOICE_COLD_START_S = 75;

const COLD_TIMEOUT_MS = 120_000;
const PING_TIMEOUT_MS = 15_000;

export function omnivoicePrewarmPool(userId: string): string {
  return `omnivoice:${userId}`;
}

/**
 * GPU dollars for a warm nobody turns into a book.
 * Cold start plus the hold. A book started during the hold does not add
 * the cold start a second time.
 */
export function abandonedOmniVoicePrewarmUsd(
  coldS = OMNIVOICE_COLD_START_S,
  holdMs = OMNIVOICE_PREWARM_HOLD_MS,
  usdPerHour = OMNIVOICE_L4_USD_PER_HOUR
): number {
  const seconds = Math.max(0, coldS) + Math.max(0, holdMs) / 1000;
  return Math.round((seconds / 3600) * usdPerHour * 1000) / 1000;
}

/**
 * Follow-up POST times, from the moment the container answered.
 * Each gap is inside the 10s idle window. The last one is
 * `hold − scaledown`, so the container goes idle as the hold ends.
 */
export function omnivoicePrewarmDelays(
  holdMs = OMNIVOICE_PREWARM_HOLD_MS,
  scaledownS = OMNIVOICE_SCALEDOWN_S
): number[] {
  const scaledownMs = Math.max(2_000, Math.floor(scaledownS) * 1000);
  if (!(holdMs > scaledownMs)) return [];
  const interval = Math.max(5_000, Math.min(scaledownMs - 5_000, Math.floor(scaledownMs / 2)));
  const last = holdMs - scaledownMs;
  const delays: number[] = [];
  for (let t = interval; t < last; t += interval) delays.push(t);
  delays.push(last);
  return delays;
}

export type OmniVoiceWarmPost = "ready" | "busy" | "unconfigured" | "unreachable" | "timeout";

export type OmniVoiceWarmOutcome = {
  result: OmniVoiceWarmPost;
  callId?: string;
};

/**
 * Whether Vercel can hand a warm to the take-home worker.
 * The Modal URL and token stay on that worker. A missing or unusable
 * worker address is the only unconfigured case for the page-visit route.
 */
export function omnivoiceWorkerTarget(env: NodeJS.ProcessEnv = process.env): {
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

/**
 * One POST. No retry: a second POST while the first is still restoring
 * opens another GPU (`max_containers` is 2). 422 is an image that has
 * not been redeployed with the warm branch; the container still booted.
 */
export async function postOmniVoiceWarm(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<OmniVoiceWarmOutcome> {
  if (!omnivoiceConfigured(env)) return { result: "unconfigured" };
  let url: string;
  try {
    url = omnivoiceBatchUrl(env);
  } catch {
    return { result: "unconfigured" };
  }
  const token = env.OMNIVOICE_TOKEN?.trim() || "";
  if (!token) return { result: "unconfigured" };
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        "x-echomancer-token": token,
      },
      body: JSON.stringify({ warm: true }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    const callId = modalCallId(response);
    if (response.status === 401) return { result: "unconfigured", callId };
    if (response.status === 429) return { result: "busy", callId };
    if (response.status === 200 || response.status === 422) return { result: "ready", callId };
    return { result: "unreachable", callId };
  } catch (err) {
    if (isTimeout(err)) return { result: "timeout" };
    return { result: "unreachable" };
  }
}

function modalCallId(response: Response): string | undefined {
  const id =
    response.headers.get("x-modal-function-call-id") ||
    response.headers.get("modal-function-call-id") ||
    "";
  return id.trim() || undefined;
}

type Slot = {
  stopped: boolean;
  /** The book finished with this warm. The hold loop must not ping again. */
  released: boolean;
  holdUntil: number;
  /** The POST that is on the wire, if any. Not the rest of the hold. */
  inflight: Promise<void> | null;
  wake: (() => void) | null;
};

const slots = new Map<string, Slot>();

export function resetOmniVoicePrewarmForTests(): void {
  for (const slot of slots.values()) {
    slot.stopped = true;
    slot.wake?.();
  }
  slots.clear();
}

/**
 * Start the warm and the short hold. A live warm for this person is
 * left as it is. The returned promise settles when the first POST does,
 * not when the hold ends.
 */
/** True while this process still holds a warm that has not been joined. */
export function omnivoicePrewarmLive(userId: string): boolean {
  const existing = slots.get(userId);
  if (!existing || existing.stopped || existing.released) return false;
  return existing.inflight != null || Date.now() < existing.holdUntil;
}

/**
 * This process has handled a warm for the user since it booted.
 * A worker restart is the only case with no slot. A joined book and a
 * hold that already ended still have one, so the 3-minute claim stays.
 */
export function omnivoicePrewarmTracked(userId: string): boolean {
  return slots.has(userId);
}

export function beginOmniVoicePrewarm(
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<OmniVoiceWarmPost> {
  const existing = slots.get(userId);
  // A book has joined this container. Another POST starts a second GPU
  // (max_containers is 2) while that render is still on the first.
  if (existing && !existing.released && (existing.stopped || omnivoicePrewarmLive(userId))) {
    return Promise.resolve("busy");
  }
  const slot: Slot = {
    stopped: false,
    released: false,
    holdUntil: Date.now() + OMNIVOICE_PREWARM_HOLD_MS,
    inflight: null,
    wake: null,
  };
  slots.set(userId, slot);
  const postedAt = Date.now();
  const outcome = postOmniVoiceWarm(env, fetchImpl, COLD_TIMEOUT_MS);
  const cold = outcome.then((row) => row.result);
  slot.inflight = cold.then(
    () => undefined,
    () => undefined
  );
  void outcome.then(async (row) => {
    const result = row.result;
    logOmniVoiceWarm({ userId, phase: "post", result, hasCallId: Boolean(row.callId) });
    void recordOmniVoiceWarm(userId, result, postedAt, row.callId);
    if (slots.get(userId) === slot) slot.inflight = null;
    if (slot.stopped || slot.released || result !== "ready") {
      slot.holdUntil = 0;
      return;
    }
    const started = Date.now();
    slot.holdUntil = started + OMNIVOICE_PREWARM_HOLD_MS;
    for (const delay of omnivoicePrewarmDelays()) {
      const wait = started + delay - Date.now();
      if (wait > 0) await sleepUntil(wait, slot);
      if (slot.stopped || slot.released || Date.now() >= slot.holdUntil) break;
      const ping = postOmniVoiceWarm(env, fetchImpl, PING_TIMEOUT_MS).then(
        (pingResult) => {
          logOmniVoiceWarm({ userId, phase: "ping", result: pingResult.result });
        },
        () => {
          logOmniVoiceWarm({ userId, phase: "ping", result: "unreachable" });
        }
      );
      slot.inflight = ping;
      await ping;
      if (slots.get(userId) === slot) slot.inflight = null;
    }
  });
  return cold;
}

/**
 * The book is about to POST. Stop further pings and wait for the one
 * that is already open, so this render uses that container.
 */
export function joinOmniVoicePrewarm(userId: string | null | undefined): Promise<void> {
  if (!userId) return Promise.resolve();
  const slot = slots.get(userId);
  if (!slot || slot.stopped) return Promise.resolve();
  slot.stopped = true;
  slot.holdUntil = 0;
  slot.wake?.();
  slot.wake = null;
  return slot.inflight ?? Promise.resolve();
}

function sleepUntil(ms: number, slot: Slot): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      if (slot.wake === finish) slot.wake = null;
      resolve();
    }
    slot.wake = finish;
  });
}

/** How long the current claim has been held. Null when there is no row. */
export async function omnivoicePrewarmClaimAgeMs(
  userId: string,
  now = Date.now()
): Promise<number | null> {
  const row = await queryOne<{ started_at: number }>(
    `SELECT started_at FROM capacity_warms WHERE pool = ?`,
    [omnivoicePrewarmPool(userId)]
  );
  if (!row || !Number.isFinite(Number(row.started_at))) return null;
  return Math.max(0, now - Number(row.started_at));
}

const dispatching = new Set<string>();

/** True while this process is still posting the warm to the worker. */
export function omnivoicePrewarmDispatching(userId: string): boolean {
  return dispatching.has(userId);
}

export async function claimOmniVoicePrewarm(
  userId: string,
  now = Date.now()
): Promise<{ claimed: boolean; startedAt: number }> {
  return claimWarmPool(omnivoicePrewarmPool(userId), now, OMNIVOICE_PREWARM_CLAIM_MS);
}

export async function releaseOmniVoicePrewarm(userId: string, startedAt: number): Promise<void> {
  await releaseWarmPool(omnivoicePrewarmPool(userId), startedAt);
}

/**
 * Hand the warm to the take-home worker when one is configured, so the
 * hold outlives this request. Otherwise start it in this process.
 * A connection that never left, including the 8s dispatch timeout,
 * returns a result other than `started`. The caller drops the claim.
 * Leaving that claim for 180s blocks the warm Make actually needs.
 */
/**
 * Whether the worker still has this warm in memory. Null when it cannot
 * be asked: a failed probe must not drop a claim that may still be live.
 * With no worker URL the warm runs here, so a slot in this process is the answer.
 */
export async function probeOmniVoicePrewarm(
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<boolean | null> {
  const raw = (env.WORKER_URL || env.TAKEHOME_WORKER_URL || "").trim();
  if (!raw) return omnivoicePrewarmTracked(userId);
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
    // A separate path. An older worker answers 404 and does not warm.
    // Posting the probe to /omnivoice-warm would start a GPU on that build.
    const response = await fetchImpl(`${origin}/omnivoice-warm-status`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({ userId }),
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { live?: unknown };
    return body.live === true;
  } catch {
    return null;
  }
}

/**
 * The render that joined this warm has returned. The slot stays so a
 * restart probe can tell this process from a fresh one. The hold loop
 * does not ping again.
 */
export function finishOmniVoicePrewarm(userId: string | null | undefined): void {
  if (!userId) return;
  const slot = slots.get(userId);
  if (!slot) return;
  // stopped stays set. The hold loop is already awake from the join,
  // and a released slot is what lets the next claim post again.
  slot.released = true;
  slot.holdUntil = 0;
  slot.wake?.();
}

/** Drop a claim whose container died with the worker. */
export async function dropOmniVoicePrewarmClaim(userId: string): Promise<void> {
  const id = userId.trim();
  if (!id) return;
  await execute(`DELETE FROM capacity_warms WHERE pool = ?`, [omnivoicePrewarmPool(id)]);
}

export async function dispatchOmniVoicePrewarm(
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<"started" | "unreachable" | "timeout"> {
  const secret = (
    env.WORKER_SECRET ||
    env.TAKEHOME_WORKER_SECRET ||
    env.INTERNAL_JOB_SECRET ||
    ""
  ).trim();
  const target = omnivoiceWorkerTarget(env);
  if (!target.origin || !target.hasWorkerSecret) {
    // This process is often Vercel. It does not hold the Modal token, and
    // a bad worker URL must not fall through to a direct GPU POST.
    return "unreachable";
  }
  dispatching.add(userId);
  try {
    const response = await fetchImpl(`${target.origin}/omnivoice-warm`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({ userId }),
      signal: AbortSignal.timeout(8_000),
    });
    if (response.status === 202 || response.ok) return "started";
    return "unreachable";
  } catch (err) {
    if (isTimeout(err)) return "timeout";
    return "unreachable";
  } finally {
    dispatching.delete(userId);
  }
}

function logOmniVoiceWarm(event: Record<string, unknown>): void {
  console.info(`[omnivoice-warm] ${JSON.stringify(event)}`);
}

/** One queryable row for the Modal warm POST. Not part of the GPU spend sum. */
async function recordOmniVoiceWarm(
  userId: string,
  result: OmniVoiceWarmPost,
  startedAt: number,
  callId?: string
): Promise<void> {
  const endedAt = Date.now();
  const outcome = result === "ready" ? "success" : result === "timeout" ? "timeout" : "failure";
  await persistRemoteEvent({
    id: randomUUID(),
    flightKey: `omnivoice-warm|${userId}|${endedAt}`,
    idempotencyKey: `omnivoice-warm|${userId}|${endedAt}`,
    provider: "omnivoice",
    path: "warm",
    section: userId,
    outcome,
    startedAt,
    endedAt,
    estCostUsd: 0,
    error: result === "ready" ? undefined : result,
    callId,
  }).catch(() => undefined);
}

function isTimeout(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "TimeoutError" || err.name === "AbortError")
  );
}
