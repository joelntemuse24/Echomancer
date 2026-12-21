/**
 * The Kokoro L4 endpoint.
 *
 * Same contract as the CPU fleet (`providers/sowell.ts`): one POST with
 * `{text, voice, speed, master}` and a WAV — or the mastered bundle — back,
 * with the same headers. Only the URL, the token, and the engine class in the
 * timing record differ, so the narration and the mastering path are identical.
 * The samples are not bitwise identical to the CPU fleet's — this runs
 * torch 2.14.1 on CUDA against 2.15.0 on CPU, or against the ONNX graph —
 * but every input that decides the voice does match, so a take is
 * interchangeable between the fleets. GPU audio is stored under the same
 * section cache key the CPU path uses, so a later lookup does not speak
 * the section again.
 *
 * This module is deliberately *not* a `TtsProviderAdapter`. The L4 is never
 * the narrator of a book: it renders some of the sections between the opener
 * and the end, and the pool decides per section. A section it cannot serve
 * (busy, 5xx, cold, timeout) throws `KokoroGpuUnavailableError`, and the
 * caller renders that same section on the CPU fleet instead.
 */

import {
  type KokoroTake,
  kokoroContainerMasterEnabled,
  kokoroMasterRecipe,
  parseKokoroBody,
} from "@/lib/tts/kokoro-master";
import {
  recordKokoroTimingFromHeaders,
  setConfiguredSecondsPerChar,
} from "@/lib/tts/kokoro-timing";
import { kokoroPronunciationMismatch } from "@/lib/tts/kokoro-pronunciation";
import {
  DREW_MAX_CHARS,
  DREW_PROVIDER_VOICE_ID,
  drewProsodyField,
  drewProsodyRulesEnabled,
  drewTakeMismatch,
} from "@/lib/tts/drew-voice";
import {
  GEORGE_MAX_CHARS,
  GEORGE_PROVIDER_VOICE_ID,
} from "@/lib/tts/george-voice";
import {
  HEART_MAX_CHARS,
  HEART_PROVIDER_VOICE_ID,
} from "@/lib/tts/heart-voice";
import { kokoroLocalEnabled } from "@/lib/tts/kokoro-local";
import { remoteFetch, remoteSectionKey } from "@/lib/remote/http";
import { concatWav, splitSowellText } from "@/lib/tts/providers/sowell";
import { SOWELL_MAX_CHARS } from "@/lib/tts/sowell-voice";
import { readSowellTimingHeaders } from "@/lib/tts/sowell-timing";
import type { SynthesizeResult } from "@/lib/tts/types";

/**
 * The L4 could not render this section. The caller falls back to CPU for it.
 *
 * `cold` means the pool is not serving yet, which is the ordinary case for a
 * book that starts before the GPU is up. It is not an error the book sees.
 */
export class KokoroGpuUnavailableError extends Error {
  readonly cold: boolean;
  constructor(message: string, options?: { cold?: boolean }) {
    super(message);
    this.name = "KokoroGpuUnavailableError";
    this.cold = options?.cold === true;
  }
}

/** L4 endpoint. Unset means the feature is off, which is the default. */
export function kokoroGpuUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.KOKORO_GPU_URL?.trim() || "";
  return raw || null;
}

export function kokoroGpuToken(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw =
    env.KOKORO_GPU_TOKEN?.trim() ||
    env.SOWELL_TOKEN?.trim() ||
    env.DREW_TOKEN?.trim() ||
    "";
  return raw || null;
}

/**
 * True when this deployment can hand sections to the L4 at all.
 *
 * `KOKORO_GPU=0` is the rollback: the pool then behaves exactly as it did
 * before this feature existed. `KOKORO_LOCAL=1` already speaks every section
 * on this host, so the L4 stays off there.
 *
 * The worker's `KOKORO_RUNTIME` does not gate this. The Contabo fleet runs
 * ONNX on Modal CPU (and the local section-0 opener), while the L4 class
 * serves the torch graph. Early sections stay on that CPU path; later
 * sections of a long book may move to the L4 when the measured saving
 * clears the restore. The L4 take is checked against the L4 contract
 * (`x-kokoro-engine: gpu`, torch runtime), not against the worker's CPU
 * runtime, so an ONNX worker can store it.
 */
export function kokoroGpuEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.KOKORO_GPU === "0") return false;
  if (kokoroLocalEnabled(env)) return false;
  return Boolean(kokoroGpuUrl(env) && kokoroGpuToken(env));
}

/** L4 takes always come from the torch graph, whatever the CPU fleet runs. */
export const KOKORO_GPU_RUNTIME = "torch" as const;
export const KOKORO_GPU_ENGINE = "gpu" as const;

/**
 * Measured L4 lanes, which is the deployed class cap.
 *
 * The decision divides GPU work by this, and it is *not* this book's CPU lane
 * cap: an L4 fleet of eight renders eight sections at once whatever the CPU
 * fleet's per-book ceiling is. `KOKORO_GPU_MAX_CONTAINERS` is the same number
 * `modal/kokoro_gpu_worker.py` reads at deploy.
 */
export function kokoroGpuFleetLanes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.KOKORO_GPU_MAX_CONTAINERS?.trim();
  const n = raw ? Number(raw) : NaN;
  if (Number.isFinite(n) && n >= 1) return Math.min(16, Math.floor(n));
  // The class default, from `MAX_CONTAINERS_DEFAULT` in the worker module.
  return 8;
}

/**
 * Process-wide L4 POSTs in flight. Two books in this worker share the same
 * fleet, so the cap is the deployed container count rather than a per-tick
 * counter. A claim that finds the fleet full speaks that section on CPU.
 */
let kokoroGpuFleetInFlight = 0;

export function tryAcquireKokoroGpuFleetSlot(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const cap = Math.max(1, kokoroGpuFleetLanes(env));
  if (kokoroGpuFleetInFlight >= cap) return false;
  kokoroGpuFleetInFlight += 1;
  return true;
}

export function releaseKokoroGpuFleetSlot(): void {
  kokoroGpuFleetInFlight = Math.max(0, kokoroGpuFleetInFlight - 1);
}

export function resetKokoroGpuFleetSlotsForTests(): void {
  kokoroGpuFleetInFlight = 0;
}

/**
 * A cold start measured outside this process, in seconds.
 *
 * The L4's worst start has to exist before the first handoff, and a restarted
 * worker has no sample of its own. `KOKORO_GPU_COLD_START_SECONDS` is that
 * measured number (the tail of the L4 cold-start distribution). This
 * process's own observations always win once they exist.
 */
export function kokoroGpuColdStartSeconds(
  env: NodeJS.ProcessEnv = process.env
): number | null {
  const raw = env.KOKORO_GPU_COLD_START_SECONDS?.trim();
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Seed the GPU rate from the deploy-time calibration, once per process.
 *
 * `KOKORO_GPU_SECONDS_PER_CHAR` is the measured warm L4 section time over its
 * character count. Without it a fresh worker could not make a handoff
 * decision until it had rendered on the GPU — which is the very thing the
 * decision gates. This process's own samples take over as soon as one exists.
 */
export function seedKokoroGpuCalibration(env: NodeJS.ProcessEnv = process.env): void {
  const raw = env.KOKORO_GPU_SECONDS_PER_CHAR?.trim();
  if (!raw) return;
  const n = Number(raw);
  setConfiguredSecondsPerChar("gpu", Number.isFinite(n) && n > 0 ? n : null);
}

export type KokoroGpuProbe = {
  /** The container answered, so it is serving now. */
  ready: boolean;
  /** It answered a warm ping without rendering, i.e. the model is loaded. */
  warm: boolean;
};

/**
 * Ask the L4 whether it is serving. One light POST, no audio.
 *
 * This is the same `{warm:true}` the class answers without touching the
 * model, so it starts a restore rather than waiting for one.
 *
 * **The wait must cover the cold start the handoff decision accepted.** An
 * earlier version reused `TAKEHOME_WORKER_TIMEOUT_MS` (4 s, the budget for
 * enqueuing work on the worker). That aborted while the container was still
 * restoring, and aborting the client does **not** cancel the Modal placement:
 * the L4 finished booting, idled out after its scale-down, and the book
 * rendered that tick on CPU. The caller now passes the accepted cold start as
 * `timeoutMs`, so the POST stays open for as long as the decision agreed to
 * wait. `signal` is the job's own cancel, so a stopped book aborts at once.
 */
export async function probeKokoroGpu(opts: {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  /**
   * How long to hold the POST open, in milliseconds. The caller derives it
   * from the cold start the decision accepted; there is no default, because
   * any default would be a number nobody measured.
   */
  timeoutMs: number;
  /** The job's cancel signal. A stopped book stops waiting immediately. */
  signal?: AbortSignal;
}): Promise<KokoroGpuProbe> {
  const env = opts.env ?? process.env;
  const url = kokoroGpuUrl(env);
  const token = kokoroGpuToken(env);
  if (!url || !token) return { ready: false, warm: false };
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = Math.max(1_000, opts.timeoutMs);
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal
    ? AbortSignal.any([timeout, opts.signal])
    : timeout;
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ warm: true }),
      signal,
    });
    if (!response.ok) return { ready: false, warm: false };
    const payload = (await response.json().catch(() => null)) as
      | { ok?: unknown; state?: unknown }
      | null;
    const warm = payload?.ok === true && payload?.state === "warm";
    return { ready: warm, warm };
  } catch {
    return { ready: false, warm: false };
  }
}

/**
 * Render one section on the L4.
 *
 * The caller has already decided this section belongs there. A failure of any
 * kind becomes `KokoroGpuUnavailableError` so the section is rendered on CPU
 * instead of failing the book; that is the whole fallback contract.
 *
 * **Cancel.** `signal` aborts this worker's wait immediately: the fetch is
 * cancelled and the section is not stored. It does **not** stop the
 * container's own render. `GpuSpeaker.speak` is a synchronous loop under the
 * gate with no cancellation points, so the single in-flight section runs to
 * completion on the L4 and its result is discarded. The container then idles
 * out on its scale-down window. That is deliberate: interrupting a model pass
 * mid-flight is not something the class supports, and a discarded take costs
 * one section of GPU time rather than a corrupted one. See the PR body.
 *
 * A section longer than one container call is split and joined exactly like
 * the CPU adapter, so a split section is joined the same way either fleet
 * rendered its pieces.
 */
function kokoroGpuVoiceForProvider(
  providerId: string
): { voice: string; maxChars: number } | null {
  if (providerId === "drew") {
    return { voice: DREW_PROVIDER_VOICE_ID, maxChars: DREW_MAX_CHARS };
  }
  if (providerId === "heart") {
    return { voice: HEART_PROVIDER_VOICE_ID, maxChars: HEART_MAX_CHARS };
  }
  if (providerId === "george") {
    return { voice: GEORGE_PROVIDER_VOICE_ID, maxChars: GEORGE_MAX_CHARS };
  }
  if (providerId === "sowell") {
    return { voice: "am_sowell", maxChars: SOWELL_MAX_CHARS };
  }
  return null;
}

export async function synthesizeKokoroGpu(input: {
  text: string;
  providerId: string;
  speed?: number;
  jobId?: string;
  sectionIndex?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): Promise<SynthesizeResult> {
  const env = input.env ?? process.env;
  const url = kokoroGpuUrl(env);
  const token = kokoroGpuToken(env);
  if (!url || !token) {
    throw new KokoroGpuUnavailableError("Kokoro L4 is not configured", { cold: true });
  }
  const target = kokoroGpuVoiceForProvider(input.providerId);
  if (!target) {
    throw new KokoroGpuUnavailableError(
      `Kokoro L4 does not serve provider ${input.providerId}`
    );
  }
  const pieces = splitSowellText(input.text, target.maxChars);
  if (pieces.length === 0) {
    throw new KokoroGpuUnavailableError("Kokoro L4 received empty text");
  }
  const speed =
    input.providerId === "drew" &&
    typeof input.speed === "number" &&
    Number.isFinite(input.speed) &&
    input.speed > 0
      ? input.speed
      : 1;
  const prosody = input.providerId === "drew" ? drewProsodyField(env) : undefined;
  // A split section is joined by the caller, so only a one-call section can
  // come back mastered — the same rule the CPU adapter uses.
  const master = pieces.length === 1 && kokoroContainerMasterEnabled(env);
  const takes: KokoroTake[] = [];
  for (const piece of pieces) {
    takes.push(
      await oneGpuPiece({
        piece,
        url,
        token,
        providerId: input.providerId,
        voice: target.voice,
        speed,
        prosody,
        master,
        env,
        jobId: input.jobId,
        sectionIndex: input.sectionIndex,
        signal: input.signal,
        fetchImpl: input.fetchImpl,
      })
    );
  }
  const mastered = master ? takes[0]?.mastered : undefined;
  // The same join the CPU adapter uses, so a split section is assembled
  // identically whichever fleet rendered its pieces.
  return {
    audio: concatWav(takes.map((take) => take.wav)),
    contentType: "audio/wav",
    ...(mastered ? { mastered } : {}),
  };
}

async function oneGpuPiece(opts: {
  piece: string;
  url: string;
  token: string;
  providerId: string;
  voice: string;
  speed: number;
  prosody?: "G";
  master: boolean;
  env: NodeJS.ProcessEnv;
  jobId?: string;
  sectionIndex?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<KokoroTake> {
  const sentAt = Date.now();
  const init: RequestInit = {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "audio/wav",
      authorization: `Bearer ${opts.token}`,
    },
    body: JSON.stringify({
      text: opts.piece,
      speed: opts.speed,
      voice: opts.voice,
      ...(opts.prosody ? { prosody: opts.prosody } : {}),
      ...(opts.master ? { master: kokoroMasterRecipe(opts.env) } : {}),
      ...(opts.jobId ? { jobId: opts.jobId } : {}),
      ...(opts.sectionIndex != null ? { sectionIndex: opts.sectionIndex } : {}),
    }),
    signal: opts.signal,
  };
  let response: Response;
  try {
    if (opts.fetchImpl) {
      response = await opts.fetchImpl(opts.url, init);
    } else {
      response = await remoteFetch({
        provider: "kokoro-gpu",
        jobId: opts.jobId,
        section: remoteSectionKey(opts.sectionIndex, opts.piece),
        url: opts.url,
        init,
      });
    }
  } catch (err) {
    throw new KokoroGpuUnavailableError(
      `Kokoro L4 request failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const headerMs = Date.now() - sentAt;
  if (response.status === 429) {
    // Busy is not cold and not a failure: the caller renders this section on
    // CPU and tries the L4 again on the next claim.
    throw new KokoroGpuUnavailableError("Kokoro L4 is busy");
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new KokoroGpuUnavailableError(
      `Kokoro L4 HTTP ${response.status}: ${detail.slice(0, 200)}`,
      { cold: response.status === 502 || response.status === 503 || response.status === 504 }
    );
  }
  const spoken = response.headers.get("x-kokoro-voice");
  if (spoken !== opts.voice) {
    throw new KokoroGpuUnavailableError(
      `Kokoro L4 spoke ${spoken ?? "unknown"}, not ${opts.voice}`
    );
  }
  const engine = response.headers.get("x-kokoro-engine");
  if (engine !== KOKORO_GPU_ENGINE) {
    throw new KokoroGpuUnavailableError(
      `Kokoro L4 engine was ${engine ?? "unknown"}, not ${KOKORO_GPU_ENGINE}`
    );
  }
  const runtime = response.headers.get("x-kokoro-runtime");
  if (runtime !== KOKORO_GPU_RUNTIME) {
    throw new KokoroGpuUnavailableError(
      `Kokoro L4 runtime was ${runtime ?? "unknown"}, not ${KOKORO_GPU_RUNTIME}`
    );
  }
  if (opts.providerId === "drew") {
    const ruled = drewProsodyRulesEnabled(opts.env);
    const prosody = response.headers.get("x-kokoro-prosody");
    if (ruled && prosody !== "G") {
      throw new KokoroGpuUnavailableError("Kokoro L4 did not apply prosody G");
    }
    if (!ruled && prosody === "G") {
      throw new KokoroGpuUnavailableError(
        "Kokoro L4 applied prosody G while the flag is off"
      );
    }
    // The L4 is torch even when this worker's CPU fleet is ONNX. Checking
    // the worker runtime here would reject every L4 Drew take and bounce
    // the section back to CPU.
    const mismatch = drewTakeMismatch(
      response.headers,
      opts.speed,
      opts.env,
      KOKORO_GPU_RUNTIME
    );
    if (mismatch) throw new KokoroGpuUnavailableError(mismatch);
  } else {
    const pronunciation = kokoroPronunciationMismatch(response.headers);
    if (pronunciation) throw new KokoroGpuUnavailableError(pronunciation);
  }
  const timing = readSowellTimingHeaders(response.headers);
  const take = parseKokoroBody(Buffer.from(await response.arrayBuffer()), response.headers);
  if (take.wav.length < 44) {
    throw new KokoroGpuUnavailableError("Kokoro L4 returned empty audio");
  }
  recordKokoroTimingFromHeaders({
    engine: "gpu",
    chars: opts.piece.length,
    headerMs,
    timing,
  });
  return take;
}
