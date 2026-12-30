/**
 * Shared cold-start for the general CPU app and the Kokoro CPU app that
 * serves Drew, Walter, Arthur, and Heart.
 *
 * One row per pool, not per person. A click inside the hold does not extend
 * it and does not send another request, so it cannot keep a container up or
 * start a second one. A busy answer is capacity already: it is not retried.
 *
 * The hold is how long one click suppresses another warm. `echomancer-cpu`
 * idles for `CPU_SCALEDOWN_SECONDS` (default 10). When the worker is told
 * that window, it re-posts the warm until this 300s hold ends.
 * `echomancer-sowell` idles for 5 s (`SOWELL_SCALEDOWN_SECONDS`),
 * so a warmed container lives about a 20 s boot plus that idle. A Kokoro hold
 * that outlived its container would suppress the next legitimate warm for
 * minutes. A clone GPU is not warmed here. It starts on the first synthesis
 * after the book is submitted. min_containers stays 0, and one hold starts
 * **one** container — a warm never pre-starts the whole sixteen-container fleet.
 */

import { responseAnsweredAt } from "@/lib/capacity/warm-answer";
import { execute, queryOne } from "@/lib/turso";
import { arthurEndpoint, arthurReady } from "@/lib/tts/arthur-voice";
import { heartEndpoint, heartReady } from "@/lib/tts/heart-voice";
import { sowellEndpoint, sowellReady } from "@/lib/tts/sowell-voice";
import { drewEndpoint, drewReady } from "@/lib/tts/drew-voice";
import { isKokoroCpuVoiceId } from "@/lib/tts/kokoro-voice-ids";

export const WARM_HOLD_MS = 300_000;
/**
 * The Kokoro app scales down after 5 s, so a warmed container lives about a
 * 20 s boot plus that idle. The hold is 25 s so it does not outlive the
 * container by much: a warm is useful when generation starts within ~25 s.
 */
export const KOKORO_WARM_HOLD_MS = 25_000;
export type WarmPool = "cpu" | "kokoro";
export type WarmReason = "create" | "voice";
export type WarmPostResult = "ready" | "unreachable" | "unconfigured";

/**
 * How many Kokoro containers one warm may start. Always one.
 *
 * A click warms the next section's container, not the book's whole lane plan.
 * A book that later runs at 16 lanes lets Modal place the rest on the first
 * real call (Modal places the rest of the fleet), so `min_containers`
 * stays 0 and a stray page view cannot stand up a whole fleet.
 */
export const KOKORO_WARM_CONTAINERS = 1;

/**
 * How many Kokoro containers this book will actually use. The book's lanes
 * are bounded by the fleet, by `SOWELL_BOOK_LANES`, and by its section count,
 * so a warm loop never asks for more than one of those. `min_containers`
 * stays 0; this is only a ceiling for a caller that iterates warms.
 */
export function kokoroWarmLimit(input: {
  fleetContainers: number;
  bookLanes: number;
  sectionCount: number;
}): number {
  const fleet = Math.max(1, Math.floor(input.fleetContainers) || 1);
  const lanes = Math.max(1, Math.floor(input.bookLanes) || 1);
  const sections = Math.max(0, Math.floor(input.sectionCount) || 0);
  return Math.max(1, Math.min(fleet, lanes, sections || 1));
}

/** How long a claimed warm suppresses another one for this pool. */
export function warmHoldMs(pool: WarmPool): number {
  if (pool === "kokoro") return KOKORO_WARM_HOLD_MS;
  return WARM_HOLD_MS;
}

export function poolsForWarm(input: {
  reason: WarmReason;
  voiceId?: string | null;
}): WarmPool[] {
  const voice = (input.voiceId ?? "").trim();
  const kokoro = isKokoroCpuVoiceId(voice);
  // A clone does not start a GPU. Play is a stored clip, and a new book
  // waits until its first synthesis. Kokoro still warms its CPU app.
  if (input.reason === "voice") return kokoro ? ["kokoro"] : [];
  return kokoro ? ["cpu", "kokoro"] : ["cpu"];
}

type WarmRow = { started_at: number };

/** True when this caller owns the hold. A live row is left unchanged. */
export async function claimWarmPool(
  pool: string,
  now: number,
  holdMs = warmHoldMs(pool === "kokoro" || pool === "cpu" ? pool : "cpu")
): Promise<{ claimed: boolean; startedAt: number }> {
  const expiresAt = now + holdMs;
  const row = await queryOne<WarmRow>(
    `INSERT INTO capacity_warms (pool, started_at, expires_at)
     VALUES (?, ?, ?)
     ON CONFLICT(pool) DO UPDATE SET
       started_at = excluded.started_at,
       expires_at = excluded.expires_at
     WHERE capacity_warms.expires_at <= excluded.started_at
     RETURNING started_at`,
    [pool, now, expiresAt]
  );
  if (!row) return { claimed: false, startedAt: 0 };
  return { claimed: Number(row.started_at) === now, startedAt: Number(row.started_at) };
}

/** Drop only the hold this caller wrote. A newer hold stays. */
export async function releaseWarmPool(pool: string, startedAt: number): Promise<void> {
  await execute(
    `DELETE FROM capacity_warms WHERE pool = ? AND started_at = ?`,
    [pool, startedAt]
  );
}

function hostUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.pathname !== "/" && url.pathname !== "") return null;
    return url.origin;
  } catch {
    return null;
  }
}

function kokoroTarget(env: NodeJS.ProcessEnv): { url: string; token: string } | null {
  // Drew first: it is the default narrator, so its endpoint is the one a
  // create-flow warm must reach when more than one is configured.
  try {
    if (drewReady(env)) {
      return { url: drewEndpoint(env), token: env.DREW_TOKEN?.trim() || "" };
    }
  } catch {
    /* the next configured voice is the same app. */
  }
  try {
    if (sowellReady(env)) {
      return { url: sowellEndpoint(env), token: env.SOWELL_TOKEN?.trim() || "" };
    }
  } catch {
    /* Heart's endpoint is the same app when Sowell is unset. */
  }
  try {
    if (heartReady(env)) {
      return { url: heartEndpoint(env), token: env.HEART_TOKEN?.trim() || "" };
    }
  } catch {
    /* Arthur's endpoint is the same app when Heart is unset. */
  }
  try {
    if (arthurReady(env)) {
      return { url: arthurEndpoint(env), token: env.ARTHUR_TOKEN?.trim() || "" };
    }
  } catch {
    return null;
  }
  return null;
}

export function warmTarget(
  pool: WarmPool,
  env: NodeJS.ProcessEnv = process.env
): { url: string; token: string } | null {
  if (pool === "cpu") {
    const url = hostUrl(env.MODAL_CPU_URL);
    const token = env.MODAL_CPU_TOKEN?.trim() || "";
    if (!url || !token) return null;
    return { url, token };
  }
  return kokoroTarget(env);
}

function unreachable(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: string }).name;
  if (name === "TimeoutError" || name === "AbortError") return false;
  const code = (err as { cause?: { code?: string } }).cause?.code;
  return code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN";
}

/**
 * One POST. 429 and any other answer count as the pool being there.
 * A timeout counts too: the placement may already be starting, and a second
 * POST would be another container. Only a connection that never left is
 * `unreachable`, and that hold is released so a later click can try.
 */
export async function postWarmDetailed(
  pool: WarmPool,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch
): Promise<{ result: WarmPostResult; answeredAt: number }> {
  const target = warmTarget(pool, env);
  if (!target) return { result: "unconfigured", answeredAt: Date.now() };
  const postedAt = Date.now();
  try {
    const response = await fetchImpl(target.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${target.token}`,
      },
      body: JSON.stringify({ warm: true }),
      signal: AbortSignal.timeout(45_000),
    });
    return {
      result: "ready",
      answeredAt: responseAnsweredAt(response, postedAt, Date.now()),
    };
  } catch (err) {
    const settledAt = Date.now();
    if (unreachable(err)) return { result: "unreachable", answeredAt: settledAt };
    return { result: "ready", answeredAt: settledAt };
  }
}

export async function postWarm(
  pool: WarmPool,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch
): Promise<WarmPostResult> {
  return (await postWarmDetailed(pool, env, fetchImpl)).result;
}

function workerTarget(env: NodeJS.ProcessEnv): { url: string; secret: string } | null {
  const raw = (env.WORKER_URL || env.TAKEHOME_WORKER_URL || "").trim();
  const secret = (
    env.WORKER_SECRET ||
    env.TAKEHOME_WORKER_SECRET ||
    env.INTERNAL_JOB_SECRET ||
    ""
  ).trim();
  if (!raw || !secret) return null;
  try {
    const url = new URL(raw);
    return { url: url.origin, secret };
  } catch {
    return null;
  }
}

async function finishClaim(
  pool: WarmPool,
  startedAt: number,
  result: WarmPostResult,
  posted: WarmPool[]
): Promise<void> {
  if (result === "ready") {
    posted.push(pool);
    return;
  }
  await releaseWarmPool(pool, startedAt).catch((err) => {
    console.error(`[capacity] warm release failed for ${pool}`, err);
  });
}

/**
 * Claim first, then one POST per new hold. When the take-home worker is
 * configured, it makes the provider call so the Modal tokens stay there.
 */
export async function warmSharedCapacity(input: {
  reason: WarmReason;
  voiceId?: string | null;
  now?: number;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): Promise<{ pools: WarmPool[]; posted: WarmPool[] }> {
  const pools = poolsForWarm(input);
  const now = input.now ?? Date.now();
  const env = input.env ?? process.env;
  const fetchImpl = input.fetchImpl ?? fetch;
  const posted: WarmPool[] = [];
  const claimed: { pool: WarmPool; startedAt: number }[] = [];
  for (const pool of pools) {
    try {
      const claim = await claimWarmPool(pool, now);
      if (claim.claimed) claimed.push({ pool, startedAt: claim.startedAt });
    } catch (err) {
      // No row was kept. The next click can try. This click does not POST.
      console.error(`[capacity] warm claim failed for ${pool}`, err);
    }
  }
  if (claimed.length === 0) return { pools, posted };

  const worker = workerTarget(env);
  if (worker) {
    let results: Partial<Record<WarmPool, WarmPostResult>> = {};
    try {
      const response = await fetchImpl(`${worker.url}/capacity-warm`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${worker.secret}`,
        },
        body: JSON.stringify({ pools: claimed.map((item) => item.pool) }),
        signal: AbortSignal.timeout(50_000),
      });
      if (response.ok) {
        const body = (await response.json()) as {
          results?: Partial<Record<WarmPool, WarmPostResult>>;
        };
        results = body.results ?? {};
      }
    } catch (err) {
      if (!unreachable(err)) {
        for (const item of claimed) posted.push(item.pool);
        return { pools, posted };
      }
    }
    for (const item of claimed) {
      await finishClaim(item.pool, item.startedAt, results[item.pool] ?? "unreachable", posted);
    }
    return { pools, posted };
  }

  for (const item of claimed) {
    const result = await postWarm(item.pool, env, fetchImpl);
    await finishClaim(item.pool, item.startedAt, result, posted);
  }
  return { pools, posted };
}

/**
 * Wake `echomancer-cpu` when a Kokoro book starts, so the final join does
 * not pay a cold boot. The claim is the same hold as every other CPU warm,
 * and the follow-up posts are the existing keepalive. A second call inside
 * the hold does not POST and does not start another timer.
 */
export async function warmCpuForBookJoin(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  now = Date.now()
): Promise<boolean> {
  if (!warmTarget("cpu", env)) return false;
  let claim: { claimed: boolean; startedAt: number };
  try {
    claim = await claimWarmPool("cpu", now);
  } catch (err) {
    console.error("[capacity] cpu join warm claim failed", err);
    return false;
  }
  if (!claim.claimed) return false;
  const result = await postWarm("cpu", env, fetchImpl);
  if (result !== "ready") {
    await releaseWarmPool("cpu", claim.startedAt).catch(() => undefined);
    return false;
  }
  const { startCpuWarmKeepalive } = await import("@/lib/capacity/cpu-warm-keepalive");
  startCpuWarmKeepalive(() => postWarm("cpu", env, fetchImpl), env, now);
  return true;
}
