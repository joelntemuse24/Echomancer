/**
 * CPU time budgets.
 *
 * The orchestrator only waits for the container to accept. The container's
 * own deadline is longer, and concat is longer than a section. A placement
 * lease covers cold start until the child heartbeats. None of these is a
 * dollar cap. Modal scales `echomancer-cpu` to the workspace account limit.
 */

function clamp(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/**
 * How long to keep posting after a container answers 429.
 *
 * One warm CPU container is busy with the section that finished raw
 * first. The other section's placement used to return immediately, then
 * wait until that master exited before it was posted again. The
 * acceptance book waited 5s and 6s that way, and the two masters never
 * overlapped. This window is those waits, with a little room. Zero
 * restores the single post.
 */
export function cpuDispatchBusyMs(
  env: Record<string, string | undefined> = process.env
): number {
  return clamp(env.CPU_DISPATCH_BUSY_MS, 8_000, 0, 20_000);
}

/**
 * After an accept timeout, how long to watch for the object the container
 * is still writing. Zero skips the watch. The next wave is the fallback.
 */
export function lateCpuObjectWaitMs(
  env: Record<string, string | undefined> = process.env
): number {
  if (env.CPU_LATE_OBJECT_MS !== undefined && env.CPU_LATE_OBJECT_MS.trim() !== "") {
    return clamp(env.CPU_LATE_OBJECT_MS, 12_000, 0, 60_000);
  }
  if (env.VITEST) return 0;
  return 12_000;
}

/** How long the orchestrator waits for an HTTP accept. Not the task budget. */
export function cpuDispatchAcceptMs(
  env: Record<string, string | undefined> = process.env
): number {
  return clamp(env.CPU_DISPATCH_ACCEPT_MS, 20_000, 1_000, 60_000);
}

/**
 * How long to wait for this placement's HTTP call.
 *
 * Extract, whisper, and concat use the accept wait. A master image that
 * still runs ffmpeg inside the web request does not return until ffmpeg
 * exits, so 45s covers that image. A handler that returns 202 after
 * spawn answers inside the accept wait. An explicit
 * `CPU_DISPATCH_ACCEPT_MS` still applies, including in tests.
 * This does not change the container's own 900s budget.
 */
export function cpuDispatchWaitMs(
  kind: string,
  env: Record<string, string | undefined> = process.env
): number {
  const accept = cpuDispatchAcceptMs(env);
  if (kind !== "master") return accept;
  if (env.CPU_DISPATCH_ACCEPT_MS?.trim()) return accept;
  return 45_000;
}

/** Master, whisper, and extract. The container is killed at this budget. */
export function cpuSectionBudgetSeconds(
  env: Record<string, string | undefined> = process.env
): number {
  return clamp(env.CPU_FUNCTION_TIMEOUT_S, 900, 30, 3_600);
}

/**
 * How long a placed master may still be watched.
 *
 * `deadline_at` is the clock claim writes from {@link cpuSectionBudgetSeconds}.
 * A row that has not been given one yet uses that same budget. This is not
 * the 12s late-object window: that window is for a POST that already timed
 * out, and a master that queues then runs (15–22s on the live CPU pool)
 * outlives it.
 */
export function cpuTaskDeadlineRemainingMs(
  deadlineAt: number | null | undefined,
  nowMs = Date.now(),
  env: Record<string, string | undefined> = process.env
): number {
  const deadline = Number(deadlineAt);
  if (Number.isFinite(deadline) && deadline > 0) {
    return Math.max(0, Math.floor(deadline * 1000 - nowMs));
  }
  return cpuSectionBudgetSeconds(env) * 1000;
}

/** Final concat. Independent of the section budget. */
export function cpuConcatBudgetSeconds(
  env: Record<string, string | undefined> = process.env
): number {
  return clamp(env.CPU_CONCAT_TIMEOUT_S, 3_600, 60, 21_600);
}

export function cpuWorkBudgetSeconds(
  kind: string,
  env: Record<string, string | undefined> = process.env
): number {
  return kind === "concat" ? cpuConcatBudgetSeconds(env) : cpuSectionBudgetSeconds(env);
}

/**
 * Lease written before the POST. Long enough for a cold container to
 * start and heartbeat. A timed-out caller keeps this lease and does not
 * POST again. After expiry with no heartbeat the task can be reclaimed.
 */
export function cpuPlacementLeaseSeconds(
  env: Record<string, string | undefined> = process.env
): number {
  return clamp(env.CPU_PLACEMENT_LEASE_S, 180, 30, 600);
}

/**
 * How long the orchestrator waits on one Modal prep dispatch (opening or
 * background) before falling back to local prep. Prep is seconds of CPU
 * plus a cold start, so 180s is generous; past it the local pack — the
 * deterministic same result — is cheaper than a wedged container holding
 * first audio. The container's own work budget is unchanged.
 */
export function cpuPrepWaitMs(
  env: Record<string, string | undefined> = process.env
): number {
  return clamp(env.CPU_PREP_WAIT_MS, 180_000, 5_000, 900_000);
}

/** How long a book that is only waiting on CPU stays off the drain. */
export function cpuYieldSeconds(
  env: Record<string, string | undefined> = process.env
): number {
  return clamp(env.CPU_YIELD_SEC, 3, 1, 60);
}
