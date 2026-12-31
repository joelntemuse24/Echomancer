/**
 * A blip from Turso or the network. The worker should log it and try again.
 * A programming error is not transient: callers rethrow those.
 */

const TRANSIENT_STATUS = new Set([408, 429, 500, 502, 503, 504]);

/** Pause a worker loop this long after Turso answers `BLOCKED`. */
export const TURSO_QUOTA_BACKOFF_MS = 5 * 60_000;

const TRANSIENT_CODES = new Set([
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "SQLITE_BUSY",
  "SQLITE_LOCKED",
]);

function statusOf(err: object): number | null {
  if ("status" in err && typeof err.status === "number" && Number.isFinite(err.status)) {
    return err.status;
  }
  const message = "message" in err && typeof err.message === "string" ? err.message : "";
  const match = message.match(/HTTP status (\d{3})/);
  return match ? Number(match[1]) : null;
}

/**
 * Turso has stopped serving reads (monthly rows-read quota). Retrying
 * immediately, or exiting so PM2 starts the process again, burns another
 * attempt every few seconds. Callers wait minutes instead.
 */
export function isTursoQuotaError(err: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const code = "code" in current && typeof current.code === "string" ? current.code : "";
    const message =
      "message" in current && typeof current.message === "string" ? current.message : "";
    if (
      code === "BLOCKED" ||
      /\bBLOCKED\b/.test(message) ||
      /SQL read operations are forbidden/i.test(message) ||
      /read(?:s| operations)? (?:are |is )?blocked/i.test(message)
    ) {
      return true;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

/**
 * True when a worker loop should crash. Quota blocks and network blips
 * are paused instead: a quota error is not a 5s retry.
 */
export function isWorkerLoopFatal(err: unknown): boolean {
  return !isTransientWorkerError(err) && !isTursoQuotaError(err);
}

function transientNode(err: object): boolean {
  if ((err as { name?: unknown }).name === "TimeoutError") return true;
  const code = "code" in err && typeof err.code === "string" ? err.code : "";
  if (TRANSIENT_CODES.has(code)) return true;
  const status = statusOf(err);
  if (status != null && TRANSIENT_STATUS.has(status)) return true;
  const message = "message" in err && typeof err.message === "string" ? err.message : "";
  if (/fetch failed|socket hang up|network (?:error|timeout)|timed out|bad gateway/i.test(message)) {
    return true;
  }
  return false;
}

/** Walk `cause` so a LibsqlError wrapping an HTTP 502 still counts. */
export function isTransientWorkerError(err: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    if (transientNode(current)) return true;
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

/**
 * Waits between Turso read retries. The nominal sum is 29.5s, and ±10%
 * jitter still leaves at least 26s, which covers a 16–30s gateway blip.
 */
export const TRANSIENT_DB_DELAYS_MS = [500, 1000, 2000, 4000, 6000, 8000, 8000] as const;

/** Attempts for one Turso read, including the first try. */
export const TRANSIENT_DB_ATTEMPTS = TRANSIENT_DB_DELAYS_MS.length + 1;

export function transientDbBackoffTotalMs(
  delays: readonly number[] = TRANSIENT_DB_DELAYS_MS
): number {
  return delays.reduce((sum, delay) => sum + delay, 0);
}

function transientDelayMs(attempt: number, delays: readonly number[]): number {
  return delays[Math.min(attempt, delays.length - 1)] ?? 0;
}

function jitterDelayMs(ms: number, random: () => number): number {
  if (ms <= 0) return 0;
  const spread = Math.round(ms * 0.1);
  const offset = Math.floor(random() * (spread * 2 + 1)) - spread;
  return Math.max(1, ms + offset);
}

function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    if (!signal) return;
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Retry a Turso call while the failure is a gateway blip, a timeout, or a
 * dropped connection. SQL errors, 401, and 403 fail on the first throw.
 * The wait is bounded, and an abort ends the wait instead of holding shutdown.
 */
export async function withTransientDbRetry<T>(
  work: () => Promise<T>,
  opts?: {
    attempts?: number;
    delaysMs?: readonly number[];
    jitter?: boolean;
    random?: () => number;
    signal?: AbortSignal;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  }
): Promise<T> {
  const delays = opts?.delaysMs ?? TRANSIENT_DB_DELAYS_MS;
  const attempts = Math.max(1, opts?.attempts ?? delays.length + 1);
  const sleep = opts?.sleep ?? sleepMs;
  const random = opts?.random ?? Math.random;
  const jitter = opts?.jitter ?? opts?.sleep == null;
  let last: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (opts?.signal?.aborted) {
      throw opts.signal.reason ?? new Error("aborted");
    }
    try {
      return await work();
    } catch (err) {
      last = err;
      if (!isTransientWorkerError(err) || attempt === attempts - 1) throw err;
      const base = transientDelayMs(attempt, delays);
      await sleep(jitter ? jitterDelayMs(base, random) : base, opts?.signal);
    }
  }
  throw last;
}
