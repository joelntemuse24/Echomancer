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

/** Attempts for one Turso call, including the first try. */
export const TRANSIENT_DB_ATTEMPTS = 6;
const TRANSIENT_DB_BASE_MS = 400;
const TRANSIENT_DB_CAP_MS = 4_000;

function transientDelayMs(attempt: number, baseMs: number, capMs: number): number {
  return Math.min(capMs, baseMs * 2 ** attempt);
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
    baseMs?: number;
    capMs?: number;
    signal?: AbortSignal;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  }
): Promise<T> {
  const attempts = Math.max(1, opts?.attempts ?? TRANSIENT_DB_ATTEMPTS);
  const baseMs = opts?.baseMs ?? TRANSIENT_DB_BASE_MS;
  const capMs = opts?.capMs ?? TRANSIENT_DB_CAP_MS;
  const sleep = opts?.sleep ?? sleepMs;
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
      await sleep(transientDelayMs(attempt, baseMs, capMs), opts?.signal);
    }
  }
  throw last;
}
