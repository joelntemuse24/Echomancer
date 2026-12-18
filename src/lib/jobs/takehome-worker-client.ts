/**
 * HTTP client from Vercel → always-on Whole-book VM worker.
 * Take-home jobs POST `/jobs`. Document extract POSTs `/extract`
 * with the same bearer secret. A failed extract POST means the
 * worker is unreachable or unhealthy; the caller falls back to
 * Cloudflare.
 */

import { AppError } from "@/lib/errors";

const DEFAULT_ATTEMPTS = 3;
const BACKOFF_MS = 250;
const DEFAULT_TIMEOUT_MS = 4_000;

export function takehomeWorkerUrl(): string | undefined {
  const raw = (
    process.env.WORKER_URL ||
    process.env.TAKEHOME_WORKER_URL ||
    ""
  ).trim();
  return raw ? raw.replace(/\/$/, "") : undefined;
}

export function takehomeWorkerSecret(): string | undefined {
  return (
    process.env.WORKER_SECRET?.trim() ||
    process.env.TAKEHOME_WORKER_SECRET?.trim() ||
    process.env.INTERNAL_JOB_SECRET?.trim() ||
    undefined
  );
}

export function isTakehomeWorkerConfigured(): boolean {
  return Boolean(takehomeWorkerUrl() && takehomeWorkerSecret());
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface EnqueueTakehomeOnWorkerOptions {
  attempts?: number;
  /** Drop this book's in-memory flights and clear a halt before the run. */
  resume?: boolean;
}

/**
 * POST `{ jobId }` to the VM worker. 2xx / 202 is success; the job row
 * already exists in Turso so a later drain can pick it up if this fails.
 */
export async function enqueueTakehomeOnWorker(
  jobId: string,
  options: EnqueueTakehomeOnWorkerOptions = {}
): Promise<{ id: string }> {
  const url = takehomeWorkerUrl();
  const secret = takehomeWorkerSecret();
  if (!url || !secret) {
    throw new AppError(
      "TAKEHOME_WORKER_NOT_CONFIGURED",
      "Whole book generation is not configured (WORKER_URL is missing).",
      503
    );
  }

  const attempts = Math.max(1, options.attempts ?? DEFAULT_ATTEMPTS);
  const timeoutMs = Number(
    process.env.TAKEHOME_WORKER_TIMEOUT_MS || DEFAULT_TIMEOUT_MS
  );
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await postJob(url, secret, jobId, timeoutMs, options.resume === true);
    } catch (err) {
      lastError = err;
      const retryable =
        err instanceof WorkerHttpError ? err.retryable : true;
      if (!retryable || attempt >= attempts - 1) break;
      await sleep(BACKOFF_MS * (attempt + 1));
    }
  }

  const detail =
    lastError instanceof Error
      ? lastError.message
      : String(lastError ?? "unknown");
  console.error(
    `[takehome] VM worker dispatch failed after ${attempts} attempt(s)`,
    detail
  );
  throw new AppError(
    "TAKEHOME_WORKER_FAILED",
    `Could not enqueue take-home job on the VM worker.`,
    503
  );
}

/**
 * POST `{ uploadId }` to `/extract`. One attempt: a 503 or a network
 * error is the signal to fall back to Cloudflare, not to keep retrying
 * a worker that is already unhealthy.
 */
export async function enqueueExtractOnWorker(uploadId: string): Promise<void> {
  const url = takehomeWorkerUrl();
  const secret = takehomeWorkerSecret();
  if (!url || !secret) {
    throw new AppError(
      "TAKEHOME_WORKER_NOT_CONFIGURED",
      "Document reading is not configured (WORKER_URL is missing).",
      503
    );
  }
  const timeoutMs = Number(
    process.env.TAKEHOME_WORKER_TIMEOUT_MS || DEFAULT_TIMEOUT_MS
  );
  const res = await fetch(`${url}/extract`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secret}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ uploadId }),
    signal: AbortSignal.timeout(
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS
    ),
  }).catch((err) => {
    throw new WorkerHttpError(
      err instanceof Error ? err.message : String(err),
      true
    );
  });

  if (res.status < 200 || res.status > 202) {
    const text = await res.text().catch(() => "");
    throw new WorkerHttpError(
      `VM worker HTTP ${res.status}: ${text.slice(0, 240) || res.statusText}`,
      false
    );
  }
}

/** Best-effort handoff. The worker acknowledges without waiting for alignment. */
export async function requestWorkerCloneReference(userId: string, catalogVoiceId: string): Promise<boolean> {
  const url = takehomeWorkerUrl();
  const secret = takehomeWorkerSecret();
  if (!url || !secret) return false;
  try {
    const response = await fetch(`${url}/clone-reference-prep`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ userId, catalogVoiceId }),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    return response.status === 202;
  } catch {
    return false;
  }
}

/**
 * Wake the worker's drain after a file finishes reading.
 *
 * A take-home parked `waiting` becomes `queued` as soon as its extract
 * finishes. The worker's own child already wakes its drain, but an extract
 * that ran on Vercel or on the Cloudflare Worker leaves the book for the
 * 15s poll. This POST is that wake, and it is best-effort: a missing worker
 * or a failed call only leaves the book to the poll it would have waited for.
 */
export async function requestWorkerDrain(): Promise<boolean> {
  const url = takehomeWorkerUrl();
  const secret = takehomeWorkerSecret();
  if (!url || !secret) return false;
  try {
    const response = await fetch(`${url}/drain`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    return response.status >= 200 && response.status < 300;
  } catch {
    return false;
  }
}

/** Ask the worker to drain one book's remote calls. A missing worker is not a failure. */
export async function requestBookDrain(jobId: string): Promise<boolean> {
  const url = takehomeWorkerUrl();
  const secret = takehomeWorkerSecret();
  if (!url || !secret || !jobId.trim()) return false;
  try {
    const res = await fetch(`${url}/drain`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jobId }),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    return res.status >= 200 && res.status < 300;
  } catch (err) {
    console.warn(
      "[drain] worker request failed:",
      err instanceof Error ? err.message : err
    );
    return false;
  }
}

/** Ask the worker to bake one clone preview. The request path does not render it. */
export async function requestClonePreviewBake(
  catalogVoiceId: string,
  opts?: { force?: boolean }
): Promise<boolean> {
  const url = takehomeWorkerUrl();
  const secret = takehomeWorkerSecret();
  if (!url || !secret || !catalogVoiceId.trim()) return false;
  try {
    const res = await fetch(`${url}/clone-preview`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ catalogVoiceId, force: opts?.force === true }),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    return res.status >= 200 && res.status < 300;
  } catch (err) {
    console.warn(
      "[clone-preview] worker request failed:",
      err instanceof Error ? err.message : err
    );
    return false;
  }
}

class WorkerHttpError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean
  ) {
    super(message);
    this.name = "WorkerHttpError";
  }
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

async function postJob(
  url: string,
  secret: string,
  jobId: string,
  timeoutMs: number,
  resume = false
): Promise<{ id: string }> {
  const res = await fetch(`${url}/jobs`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secret}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(resume ? { jobId, resume: true } : { jobId }),
    signal: AbortSignal.timeout(
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : DEFAULT_TIMEOUT_MS
    ),
  });

  const text = await res.text().catch(() => "");
  if (res.status < 200 || res.status > 202) {
    throw new WorkerHttpError(
      `VM worker HTTP ${res.status}: ${text.slice(0, 240) || res.statusText}`,
      isRetryableStatus(res.status)
    );
  }
  return { id: jobId };
}
