/**
 * Kokoro 429 is backpressure from a full stream gate, including while
 * Modal is still starting containers. A 40 ms retry burns the section.
 * Wait with exponential backoff across a cold start, then yield without
 * spending the section's attempts.
 */

export const KOKORO_BUSY_BUDGET_MS = 30_000;
export const KOKORO_BUSY_START_MS = 250;
export const KOKORO_BUSY_MAX_MS = 4_000;
export const KOKORO_BUSY_HOLD_SEC = 5;

export class KokoroBusyError extends Error {
  readonly retryAfterMs: number;
  constructor(message: string, retryAfterMs = KOKORO_BUSY_HOLD_SEC * 1000) {
    super(message);
    this.name = "KokoroBusyError";
    this.retryAfterMs = retryAfterMs;
  }
}

const KOKORO_BUSY_MESSAGE =
  /^(?:Drew|George|Heart|Esther|Sowell|Walter|Kokoro) TTS 429\b/;

export function isKokoroBusyError(err: unknown): boolean {
  if (err instanceof KokoroBusyError) return true;
  if (err instanceof Error && err.name === "KokoroBusyError") return true;
  // Fish 429 is a rate limit with its own retry-after path. Matching any
  // "TTS 429" would steal FishRateLimitError ("Fish TTS 429 (...)").
  if (err instanceof Error && err.name === "FishRateLimitError") return false;
  const message = err instanceof Error ? err.message : String(err);
  if (/^Fish TTS 429\b/.test(message)) return false;
  return KOKORO_BUSY_MESSAGE.test(message);
}

export function kokoroBusyBudgetMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.KOKORO_BUSY_BUDGET_MS?.trim();
  if (!raw) return KOKORO_BUSY_BUDGET_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return KOKORO_BUSY_BUDGET_MS;
  return Math.floor(n);
}

export function kokoroBusyBackoffMs(
  attempt: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env.KOKORO_BUSY_BACKOFF_MS?.trim();
  if (raw) {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  const step = Math.max(0, Math.floor(attempt) || 0);
  return Math.min(KOKORO_BUSY_MAX_MS, KOKORO_BUSY_START_MS * 2 ** step);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    if (!signal) return;
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("aborted"));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Wait before the next 429 retry. Returns false when the cold-start
 * budget is spent and the caller should yield.
 */
export async function waitKokoroBusyRetry(opts: {
  attempt: number;
  startedAt: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}): Promise<boolean> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const budget = kokoroBusyBudgetMs(env);
  const elapsed = now() - opts.startedAt;
  if (elapsed >= budget) return false;
  const delay = Math.min(kokoroBusyBackoffMs(opts.attempt, env), budget - elapsed);
  await (opts.sleep ?? sleep)(delay, opts.signal);
  return now() - opts.startedAt < budget || delay === 0;
}

/**
 * POST until the container answers something other than 429, or the
 * cold-start budget is spent.
 */
export async function fetchKokoroUntilReady(opts: {
  label: string;
  post: () => Promise<Response>;
  signal?: AbortSignal;
  onBusy?: () => void;
  onOk?: () => void;
}): Promise<Response> {
  const startedAt = Date.now();
  let attempt = 0;
  let last = "";
  for (;;) {
    const res = await opts.post();
    if (res.status !== 429) {
      if (res.ok) opts.onOk?.();
      return res;
    }
    opts.onBusy?.();
    last = await res.text().catch(() => "");
    const again = await waitKokoroBusyRetry({
      attempt,
      startedAt,
      signal: opts.signal,
    });
    if (!again) {
      throw new KokoroBusyError(`${opts.label} TTS 429: ${last.slice(0, 300)}`);
    }
    attempt += 1;
  }
}
