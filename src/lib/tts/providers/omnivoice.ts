/**
 * OmniVoice clone synthesis. GPU serverless only (Modal L4, or A10G).
 *
 * The default clone engine once `OMNIVOICE_TTS_URL` and `OMNIVOICE_TOKEN`
 * are set. A failure fails the book. It does not continue on Fish.
 * A book already pinned to the removed engine never enters this file:
 * `jobs.provider_pin` wins, and this module is only called for `omnivoice`.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "crypto";
import { mapPool } from "@/lib/async-pool";
import { isBookHalted } from "@/lib/remote/layer";
import { persistRemoteEvent, settleRemoteEvent } from "@/lib/remote/store";
import type { RemoteOutcome } from "@/lib/remote/types";
import {
  ModalCloneReferenceError,
  type CloneReference,
} from "@/lib/tts/clone-reference";
import type { SynthesizeInput, SynthesizeResult } from "@/lib/tts/types";
import { ensureOmniVoiceReference } from "@/lib/tts/omnivoice-reference";
import { capOmniVoicePauses } from "@/lib/tts/omnivoice-silence";
import { logUsage } from "@/lib/turso/jobs";
import { deferWrite } from "@/lib/async-write";
import {
  OMNIVOICE_PAUSE_CAP_CONCURRENCY,
  OMNIVOICE_USAGE_ACTION,
  omnivoiceCacheVariant,
  omnivoiceNumStep,
  omnivoiceTakeMismatch,
  omnivoiceTimeoutMs,
} from "@/lib/tts/providers/omnivoice-config";

type OmniVoiceCallCanceller = (callId: string | undefined, reason: string) => void;

function defaultCancelOmniVoiceCall(callId: string | undefined, reason: string): void {
  if (!callId) {
    console.warn(`[omnivoice] ${reason}: no function-call id; cancel skipped`);
    return;
  }
  if (process.env.VITEST) return;
  if (!process.env.MODAL_TOKEN_ID?.trim() || !process.env.MODAL_TOKEN_SECRET?.trim()) {
    console.warn(
      `[omnivoice] ${reason}: call ${callId.slice(0, 12)} not cancelled (no Modal token)`
    );
    return;
  }
  console.warn(`[omnivoice] ${reason}: cancelling ${callId.slice(0, 12)}`);
  const child = spawn(
    "python3",
    [
      "-c",
      "import sys\nfrom modal.functions import FunctionCall\nFunctionCall.from_id(sys.argv[1]).cancel(terminate_containers=False)\n",
      callId,
    ],
    { stdio: "ignore", env: process.env, detached: true }
  );
  child.unref();
}

let cancelOmniVoiceCall: OmniVoiceCallCanceller = defaultCancelOmniVoiceCall;

/** Tests replace the Modal cancel. Production cancels only a known call id. */
export function setOmniVoiceCallCancellerForTests(fn: OmniVoiceCallCanceller | null): void {
  cancelOmniVoiceCall = fn ?? defaultCancelOmniVoiceCall;
}

export class OmniVoiceColdError extends Error {
  /** The client gave up. The container can still be rendering that request. */
  readonly timedOut: boolean;
  constructor(message: string, options?: { timedOut?: boolean }) {
    super(message);
    this.name = "OmniVoiceColdError";
    this.timedOut = options?.timedOut === true;
  }
}

/** 429: the GPU is busy. The book waits. It does not change engine. */
export class OmniVoiceBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OmniVoiceBusyError";
  }
}

export class OmniVoiceProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OmniVoiceProviderError";
  }
}

/** Cancel or drain aborted this call. The book does not post another section. */
export class OmniVoiceCancelledError extends Error {
  constructor() {
    super("OmniVoice call was stopped");
    this.name = "OmniVoiceCancelledError";
  }
}

/** In-flight fetches for one book. Drain and a lost lease abort the set. */
const omnivoiceFetches = new Map<string, Set<AbortController>>();

export function abortOmniVoiceFetches(jobId: string): void {
  const set = omnivoiceFetches.get(jobId);
  if (!set) return;
  for (const controller of set) controller.abort();
}

function trackOmniVoiceFetch(jobId: string, controller: AbortController): () => void {
  let set = omnivoiceFetches.get(jobId);
  if (!set) {
    set = new Set();
    omnivoiceFetches.set(jobId, set);
  }
  set.add(controller);
  return () => {
    set.delete(controller);
    if (set.size === 0) omnivoiceFetches.delete(jobId);
  };
}

export function omnivoiceSeed(jobId: string, keys: string[], epoch: number): number {
  const hash = createHash("sha256")
    .update(`${jobId}:${epoch}:${keys.join(",")}`)
    .digest();
  return hash.readUInt32BE(0) & 0x7fffffff;
}

export function omnivoiceBatchUrl(env: NodeJS.ProcessEnv = process.env): string {
  const text = (env.OMNIVOICE_TTS_URL || "").trim();
  if (!text) throw new OmniVoiceProviderError("OMNIVOICE_TTS_URL is not configured");
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new OmniVoiceProviderError("OMNIVOICE_TTS_URL must be an absolute http(s) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new OmniVoiceProviderError("OMNIVOICE_TTS_URL must be http(s)");
  }
  if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    throw new OmniVoiceProviderError(
      "OMNIVOICE_TTS_URL is the bare Modal host. Do not append a path."
    );
  }
  return url.origin;
}

export async function synthesizeOmniVoice(
  input: SynthesizeInput,
  readerReference?: CloneReference
): Promise<SynthesizeResult> {
  if (!input.catalogVoiceId?.startsWith("clone:")) {
    throw new OmniVoiceProviderError("OmniVoice is only for a cloned voice");
  }
  const key = String(input.sectionIndex ?? 0);
  const batch = await synthesizeOmniVoiceBatch({
    jobId: input.jobId,
    catalogVoiceId: input.catalogVoiceId,
    voiceId: input.voiceId,
    items: [{ key, text: input.text }],
    reference: readerReference,
    reader: Boolean(readerReference),
    seed: omnivoiceSeed(input.jobId ?? "preview", [key], input.seedEpoch ?? 0),
    speed: input.speed,
    signal: input.signal,
    pauseStyle: input.pauseStyle,
  });
  const row = batch.items[0];
  if (!row) throw new OmniVoiceProviderError("OmniVoice returned no audio");
  return {
    audio: row.audio,
    contentType: "audio/mpeg",
    durationHintSeconds: row.durationSeconds,
    cacheable: row.cacheable,
    ...(row.premastered ? { mastered: row.audio } : {}),
  };
}

/**
 * One GPU call, several sections, one reference. The container encodes the
 * reference once and repeats that prompt across the batch.
 */
export async function synthesizeOmniVoiceBatch(opts: {
  catalogVoiceId: string;
  voiceId: string;
  items: { key: string; text: string }[];
  seed: number;
  signal?: AbortSignal;
  reference?: CloneReference;
  /** Reader accounting happens after audio validation, in the web API. */
  reader?: boolean;
  /**
   * Pace for this call: the clone's measured pace, or a slower chosen speed,
   * inside 0.75–1.0.
   * Omitted when this call builds the reference and uses that pace.
   */
  speed?: number;
  /** Sparse keeps a shorter pause. Anything else keeps the normal one. */
  pauseStyle?: string | null;
  /** Set on a take-home call so the attempt is visible in remote_calls. */
  jobId?: string;
  /**
   * Fires once the response body has been read and the rows are audio.
   * The next GPU call starts here, before pause capping and the cache
   * write. It does not start while this body is still downloading:
   * that input is still the container's one request.
   */
  onResponse?: (status: number, indexes: number[]) => void;
}): Promise<{
  items: {
    key: string;
    audio: Buffer;
    durationSeconds: number;
    pausesCapped: boolean;
    premastered: boolean;
    /** False when an older container already capped the edges and did not name this trim. */
    cacheable: boolean;
  }[];
  recipe: string;
}> {
  if (opts.items.length === 0) {
    return { items: [], recipe: omnivoiceCacheVariant() };
  }
  const prepared = opts.reference
    ? null
    : await ensureOmniVoiceReference({
        catalogVoiceId: opts.catalogVoiceId,
        voiceId: opts.voiceId,
      });
  const reference: CloneReference = opts.reference ?? {
    audio: prepared!.audio,
    transcript: prepared!.transcript,
    userId: prepared!.userId,
    catalogVoiceId: prepared!.catalogVoiceId,
  };
  const speed = opts.speed ?? prepared?.speed;
  const url = omnivoiceBatchUrl();
  const token = (process.env.OMNIVOICE_TOKEN || "").trim();
  const requestBody: Record<string, unknown> = {
    reference_audio_base64: reference.audio.toString("base64"),
    reference_transcript: reference.transcript,
    items: opts.items.map((item) => ({ key: item.key, text: item.text })),
    seed: opts.seed,
    num_step: omnivoiceNumStep(),
  };
  if (typeof speed === "number" && Number.isFinite(speed)) requestBody.speed = speed;
  if (opts.pauseStyle === "sparse") requestBody.pause_style = "sparse";
  const body = JSON.stringify(requestBody);
  const posted = await postOmniVoice(url, token, body, opts.signal, {
    jobId: opts.jobId,
    sections: opts.items.map((item) => item.key),
  });
  const response = posted.response;
  // Read the whole body before the next POST. The container is still the
  // one input until this download finishes (`max_inputs` is 1), so a POST
  // started on the status line opens a second GPU. Pause capping and the
  // cache write are the gap that can outlast the 10s scaledown, and they
  // run after this.
  const payload = (await response.json().catch(() => null)) as {
    recipe?: unknown;
    items?: unknown;
    error?: unknown;
    premastered?: unknown;
    pauses_capped?: unknown;
    edge_trim?: unknown;
  } | null;
  const bodyReadAt = Date.now();
  if (opts.jobId) lastOmniVoiceBodyAt.set(opts.jobId, bodyReadAt);
  console.log(
    `[omnivoice] body read job=${opts.jobId ?? ""} ms=${bodyReadAt - posted.postedAt}`
  );
  if (!response.ok) {
    const message =
      typeof payload?.error === "string" && payload.error
        ? payload.error
        : `OmniVoice HTTP ${response.status}`;
    settleOmniVoiceCall(posted.flight, "failure", message, modalCallId(response));
    if (response.status === 422) throw new ModalCloneReferenceError(message);
    throw new OmniVoiceProviderError(message);
  }
  const rows = Array.isArray(payload?.items) ? payload.items : [];
  const decoded: {
    key: string;
    raw: Buffer;
    duration_s: unknown;
    duration_ms: unknown;
    pausesCapped: boolean;
    premastered: boolean;
  }[] = [];
  const batchPaused = payload?.pauses_capped === true;
  const batchPremastered = payload?.premastered === true;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const record = row as {
      key?: unknown;
      audio_b64?: unknown;
      audio_base64?: unknown;
      duration_s?: unknown;
      duration_ms?: unknown;
      error?: unknown;
      pauses_capped?: unknown;
      premastered?: unknown;
    };
    const key = typeof record.key === "string" ? record.key : "";
    if (typeof record.error === "string" && record.error) {
      settleOmniVoiceCall(posted.flight, "failure", record.error, posted.callId);
      throw new OmniVoiceProviderError(record.error);
    }
    const b64 =
      typeof record.audio_b64 === "string"
        ? record.audio_b64
        : typeof record.audio_base64 === "string"
          ? record.audio_base64
          : "";
    if (!key || !b64) {
      throw new OmniVoiceProviderError("OmniVoice row had no audio");
    }
    const raw = Buffer.from(b64, "base64");
    if (raw.length < 16) {
      throw new OmniVoiceProviderError("OmniVoice row was empty");
    }
    decoded.push({
      key,
      raw,
      duration_s: record.duration_s,
      duration_ms: record.duration_ms,
      pausesCapped: record.pauses_capped === true || batchPaused,
      premastered: record.premastered === true || batchPremastered,
    });
  }
  if (decoded.length === 0) {
    throw new OmniVoiceProviderError("OmniVoice returned no rows");
  }
  // A pause-capped take is the container's own edge cut. An older recipe
  // still cuts at −40 dB, and that audio must not be stored under `-edge55`.
  if (decoded.some((row) => row.pausesCapped)) {
    const mismatch = omnivoiceTakeMismatch(payload?.recipe, payload?.edge_trim);
    if (mismatch) {
      settleOmniVoiceCall(posted.flight, "failure", mismatch, posted.callId);
      throw new OmniVoiceProviderError(mismatch);
    }
  }
  const indexes = decoded
    .map((row) => Number(row.key))
    .filter((index) => Number.isInteger(index));
  opts.onResponse?.(response.status, indexes);
  // One pause-cap pass per row. They are independent ffmpeg runs gated by
  // the host's own permit table, so running them together lets a page of
  // sections land at the speed of its slowest row instead of the sum. The
  // serial loop this replaces added ~24s to a six-row page before anything
  // in it could be mastered, which is exactly the stall a listener hears
  // right after the opening.
  const items = await mapPool(decoded, OMNIVOICE_PAUSE_CAP_CONCURRENCY, async (row) => {
    const reportedMs = Number(row.duration_ms);
    const reported = Number.isFinite(reportedMs) && reportedMs > 0
      ? reportedMs / 1000
      : Number(row.duration_s);
    if (row.pausesCapped) {
      return {
        key: row.key,
        audio: row.raw,
        durationSeconds: Number.isFinite(reported) && reported > 0 ? reported : 0,
        pausesCapped: true,
        premastered: row.premastered,
        cacheable: true,
      };
    }
    const capped = await capOmniVoicePauses(row.raw, opts.pauseStyle);
    const duration =
      capped.durationSec != null && capped.durationSec > 0
        ? capped.durationSec
        : Number.isFinite(reported) && reported > 0
          ? reported
          : 0;
    return {
      key: row.key,
      audio: capped.audio,
      durationSeconds: duration,
      pausesCapped: false,
      premastered: false,
      cacheable: true,
    };
  });
  // Bill the rows that came back. The request length would charge again
  // when a missing row is rendered on the next tick.
  const returned = new Set(items.map((item) => item.key));
  const chars = opts.items.reduce(
    (sum, item) => (returned.has(item.key) ? sum + item.text.length : sum),
    0
  );
  const seconds = items.reduce((sum, item) => sum + item.durationSeconds, 0);
  settleOmniVoiceCall(posted.flight, "success", undefined, posted.callId);
  if (!opts.reader) deferWrite(
    "logUsage",
    logUsage({
      userId: reference.userId,
      action: OMNIVOICE_USAGE_ACTION,
      charsProcessed: chars,
      durationSeconds: seconds > 0 ? seconds : undefined,
    })
  );
  return {
    items,
    recipe:
      typeof payload?.recipe === "string" && payload.recipe
        ? payload.recipe
        : omnivoiceCacheVariant(),
  };
}

type OmniVoiceFlight = { id: string; startedAt: number; opened: Promise<void> };

function openOmniVoiceCall(
  note: { jobId?: string; sections: string[] } | undefined
): OmniVoiceFlight | null {
  const jobId = note?.jobId?.trim();
  if (!jobId) return null;
  const sections = [...(note?.sections ?? [])].sort();
  const flightKey = `omnivoice|${jobId}|${sections.join(",")}`;
  const id = randomUUID();
  const startedAt = Date.now();
  const opened = persistRemoteEvent({
    id,
    flightKey,
    idempotencyKey: flightKey,
    provider: "omnivoice",
    path: "book",
    jobId,
    section: sections.join(","),
    outcome: "started",
    startedAt,
  }).then(
    () => undefined,
    () => undefined
  );
  deferWrite("openOmniVoiceCall", opened);
  return { id, startedAt, opened };
}

function settleOmniVoiceCall(
  flight: OmniVoiceFlight | null,
  outcome: RemoteOutcome,
  error?: string,
  callId?: string
): void {
  if (!flight) return;
  // The start row has to land before the settle update, and the UUID is
  // minted before either write so the pair stays matched without waiting.
  deferWrite(
    "settleOmniVoiceCall",
    flight.opened.then(() =>
      settleRemoteEvent({
        id: flight.id,
        outcome,
        endedAt: Date.now(),
        error,
        callId,
      })
    )
  );
}

function modalCallId(response: Response): string | undefined {
  const id =
    response.headers.get("x-modal-function-call-id") ||
    response.headers.get("modal-function-call-id") ||
    "";
  return id.trim() || undefined;
}

/** When the previous call's body finished, keyed by job. The gap before the next POST. */
const lastOmniVoiceBodyAt = new Map<string, number>();

async function postOmniVoice(
  url: string,
  token: string,
  body: string,
  signal: AbortSignal | undefined,
  note?: { jobId?: string; sections: string[] }
): Promise<{ response: Response; flight: OmniVoiceFlight | null; callId?: string; postedAt: number }> {
  const postedAt = Date.now();
  const jobId = note?.jobId ?? "";
  const previousBody = jobId ? lastOmniVoiceBodyAt.get(jobId) : undefined;
  console.log(
    `[omnivoice] POST job=${jobId} sections=${(note?.sections ?? []).join(",")} since_body_ms=${previousBody == null ? "na" : postedAt - previousBody}`
  );
  const cancel = new AbortController();
  const stopTracking = jobId ? trackOmniVoiceFetch(jobId, cancel) : () => {};
  const stopped = () => cancel.signal.aborted || (jobId !== "" && isBookHalted(jobId));
  try {
    let last: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (stopped()) throw new OmniVoiceCancelledError();
      if (signal?.aborted) throw signal.reason ?? new Error("aborted");
      const flight = openOmniVoiceCall(note);
      try {
        const response = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
            "x-echomancer-token": token,
          },
          body,
          signal: combineSignal(signal, omnivoiceTimeoutMs(), cancel.signal),
        });
        const callId = modalCallId(response);
        if (response.status === 429) {
          settleOmniVoiceCall(flight, "failure", "busy", callId);
          throw new OmniVoiceBusyError("OmniVoice is busy");
        }
        if (response.status === 502 || response.status === 503 || response.status === 504) {
          last = new OmniVoiceColdError(`OmniVoice HTTP ${response.status}`);
          settleOmniVoiceCall(flight, "failure", `HTTP ${response.status}`, callId);
          if (attempt === 0) {
            await delay(2000, linkedSignal(signal, cancel.signal));
            continue;
          }
          throw last;
        }
        return { response, flight, callId, postedAt };
      } catch (err) {
        if (stopped()) throw new OmniVoiceCancelledError();
        if (err instanceof OmniVoiceBusyError || err instanceof OmniVoiceColdError) {
          if (err instanceof OmniVoiceColdError && attempt === 0) {
            last = err;
            continue;
          }
          throw err;
        }
        if (signal?.aborted) throw err;
        if (isTimeout(err)) {
          settleOmniVoiceCall(
            flight,
            "timeout",
            err instanceof Error ? err.message : "OmniVoice timed out",
            functionCallIdFrom(err)
          );
          // One shot. Cancel the FunctionCall when its id is known so Modal
          // does not boot a second GPU for the abandoned input.
          const callId = functionCallIdFrom(err);
          cancelOmniVoiceCall(callId, "client timeout");
          console.warn(
            `[omnivoice] client timeout${callId ? ` call ${callId.slice(0, 12)}` : ""}`
          );
          throw new OmniVoiceColdError(
            err instanceof Error ? err.message : "OmniVoice timed out",
            { timedOut: true }
          );
        }
        last = err;
        settleOmniVoiceCall(
          flight,
          "failure",
          err instanceof Error ? err.message : "OmniVoice failed"
        );
        if (attempt === 0) {
          await delay(2000, linkedSignal(signal, cancel.signal));
          continue;
        }
        throw err;
      }
    }
    throw last instanceof Error ? last : new OmniVoiceColdError("OmniVoice did not answer");
  } finally {
    stopTracking();
  }
}

function linkedSignal(signal: AbortSignal | undefined, cancel: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([signal, cancel]) : cancel;
}

function combineSignal(
  signal: AbortSignal | undefined,
  ms: number,
  cancel?: AbortSignal
): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  const parts = [timeout, cancel, signal].filter((part): part is AbortSignal => Boolean(part));
  if (parts.length === 1) return parts[0]!;
  return AbortSignal.any(parts);
}

function functionCallIdFrom(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const headers = (err as { headers?: { get?: (name: string) => string | null } }).headers;
  const fromHeader =
    headers?.get?.("x-modal-function-call-id") || headers?.get?.("modal-function-call-id");
  if (fromHeader?.trim()) return fromHeader.trim();
  const raw = (err as { callId?: unknown; functionCallId?: unknown }).callId;
  const alt = (err as { functionCallId?: unknown }).functionCallId;
  const id = typeof raw === "string" ? raw : typeof alt === "string" ? alt : "";
  return id.trim() || undefined;
}

function isTimeout(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "TimeoutError" || err.name === "AbortError")
  );
}

function delay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason ?? new Error("aborted"));
      },
      { once: true }
    );
  });
}
