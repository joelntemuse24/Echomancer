/**
 * OmniVoice clone synthesis. GPU serverless only (Modal L4, or A10G).
 *
 * The default clone engine once `OMNIVOICE_TTS_URL` and `OMNIVOICE_TOKEN`
 * are set. A failure falls back to S2 when that endpoint exists, then to
 * direct Fish. A book already pinned to `modal` never enters this file:
 * `jobs.provider_pin` wins, and this module is only called for `omnivoice`.
 */
import { createHash } from "crypto";
import {
  loadCloneReference,
  ModalCloneReferenceError,
  type CloneReference,
} from "@/lib/tts/providers/modal-clone";
import type { SynthesizeInput, SynthesizeResult } from "@/lib/tts/types";
import { capOmniVoicePauses, trimOmniVoiceReference } from "@/lib/tts/omnivoice-silence";
import { logUsage } from "@/lib/turso/jobs";
import {
  OMNIVOICE_USAGE_ACTION,
  omnivoiceCacheVariant,
  omnivoiceNumStep,
  omnivoicePreprocess,
  omnivoiceTimeoutMs,
} from "@/lib/tts/providers/omnivoice-config";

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
  input: SynthesizeInput
): Promise<SynthesizeResult> {
  if (!input.catalogVoiceId?.startsWith("clone:")) {
    throw new OmniVoiceProviderError("OmniVoice is only for a cloned voice");
  }
  const key = String(input.sectionIndex ?? 0);
  const batch = await synthesizeOmniVoiceBatch({
    catalogVoiceId: input.catalogVoiceId,
    voiceId: input.voiceId,
    items: [{ key, text: input.text }],
    seed: omnivoiceSeed(input.jobId ?? "preview", [key], input.seedEpoch ?? 0),
    signal: input.signal,
  });
  const row = batch.items[0];
  if (!row) throw new OmniVoiceProviderError("OmniVoice returned no audio");
  return {
    audio: row.audio,
    contentType: "audio/mpeg",
    durationHintSeconds: row.durationSeconds,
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
  /** Sparse keeps a shorter pause. Anything else keeps the normal one. */
  pauseStyle?: string | null;
}): Promise<{
  items: { key: string; audio: Buffer; durationSeconds: number }[];
  recipe: string;
}> {
  if (opts.items.length === 0) {
    return { items: [], recipe: omnivoiceCacheVariant() };
  }
  const loaded =
    opts.reference ??
    (await loadCloneReference(opts.catalogVoiceId, opts.voiceId));
  const trimmed = await trimOmniVoiceReference(loaded.audio, loaded.transcript);
  const reference: CloneReference = {
    ...loaded,
    audio: trimmed.audio,
    transcript: trimmed.transcript,
  };
  const url = omnivoiceBatchUrl();
  const token = (process.env.OMNIVOICE_TOKEN || "").trim();
  const body = JSON.stringify({
    reference_audio_base64: reference.audio.toString("base64"),
    reference_transcript: reference.transcript,
    items: opts.items.map((item) => ({ key: item.key, text: item.text })),
    seed: opts.seed,
    num_step: omnivoiceNumStep(),
    preprocess_prompt: omnivoicePreprocess(),
  });
  const response = await postOmniVoice(url, token, body, opts.signal);
  const payload = (await response.json().catch(() => null)) as {
    recipe?: unknown;
    items?: unknown;
    error?: unknown;
  } | null;
  if (!response.ok) {
    const message =
      typeof payload?.error === "string" && payload.error
        ? payload.error
        : `OmniVoice HTTP ${response.status}`;
    if (response.status === 422) throw new ModalCloneReferenceError(message);
    throw new OmniVoiceProviderError(message);
  }
  const rows = Array.isArray(payload?.items) ? payload.items : [];
  const items: { key: string; audio: Buffer; durationSeconds: number }[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const record = row as {
      key?: unknown;
      audio_b64?: unknown;
      audio_base64?: unknown;
      duration_s?: unknown;
      error?: unknown;
    };
    const key = typeof record.key === "string" ? record.key : "";
    if (typeof record.error === "string" && record.error) {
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
    const capped = await capOmniVoicePauses(raw, opts.pauseStyle);
    const reported = Number(record.duration_s);
    const duration =
      capped.durationSec != null && capped.durationSec > 0
        ? capped.durationSec
        : Number.isFinite(reported) && reported > 0
          ? reported
          : 0;
    items.push({
      key,
      audio: capped.audio,
      durationSeconds: duration,
    });
  }
  if (items.length === 0) {
    throw new OmniVoiceProviderError("OmniVoice returned no rows");
  }
  // Bill the rows that came back. The request length would charge again
  // when a missing row is rendered on the next tick.
  const returned = new Set(items.map((item) => item.key));
  const chars = opts.items.reduce(
    (sum, item) => (returned.has(item.key) ? sum + item.text.length : sum),
    0
  );
  const seconds = items.reduce((sum, item) => sum + item.durationSeconds, 0);
  await logUsage({
    userId: reference.userId,
    action: OMNIVOICE_USAGE_ACTION,
    charsProcessed: chars,
    durationSeconds: seconds > 0 ? seconds : undefined,
  });
  return {
    items,
    recipe:
      typeof payload?.recipe === "string" && payload.recipe
        ? payload.recipe
        : omnivoiceCacheVariant(),
  };
}

async function postOmniVoice(
  url: string,
  token: string,
  body: string,
  signal: AbortSignal | undefined
): Promise<Response> {
  let last: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal?.aborted) throw signal.reason ?? new Error("aborted");
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          "x-echomancer-token": token,
        },
        body,
        signal: combineSignal(signal, omnivoiceTimeoutMs()),
      });
      if (response.status === 429) {
        throw new OmniVoiceBusyError("OmniVoice is busy");
      }
      if (response.status === 502 || response.status === 503 || response.status === 504) {
        last = new OmniVoiceColdError(`OmniVoice HTTP ${response.status}`);
        if (attempt === 0) {
          await delay(2000, signal);
          continue;
        }
        throw last;
      }
      return response;
    } catch (err) {
      if (err instanceof OmniVoiceBusyError || err instanceof OmniVoiceColdError) {
        if (err instanceof OmniVoiceColdError && attempt === 0) {
          last = err;
          continue;
        }
        throw err;
      }
      if (signal?.aborted) throw err;
      if (isTimeout(err)) {
        // One shot. The container keeps the request until its own timeout,
        // and a second POST opens another GPU.
        throw new OmniVoiceColdError(
          err instanceof Error ? err.message : "OmniVoice timed out",
          { timedOut: true }
        );
      }
      last = err;
      if (attempt === 0) {
        await delay(2000, signal);
        continue;
      }
      throw err;
    }
  }
  throw last instanceof Error ? last : new OmniVoiceColdError("OmniVoice did not answer");
}

function combineSignal(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  if (!signal) return timeout;
  return AbortSignal.any([signal, timeout]);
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
