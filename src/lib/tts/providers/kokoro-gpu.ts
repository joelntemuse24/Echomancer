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
 * the narrator of a book: the pool sends section 0 straight to this endpoint,
 * which restores the GPU snapshot and returns that section's audio in the
 * same request. A section it cannot serve (busy, 5xx, cold, timeout) throws
 * `KokoroGpuUnavailableError`, and the caller renders that same section on
 * the CPU fleet instead.
 */

import {
  type KokoroTake,
  kokoroContainerMasterEnabled,
  kokoroMasterPlanForProvider,
  kokoroMasterRecipeForProvider,
  parseKokoroBody,
} from "@/lib/tts/kokoro-master";
import { kokoroPronunciationMismatch } from "@/lib/tts/kokoro-pronunciation";
import { kokoroSpeedForRequest } from "@/lib/tts/narration-pace";
import {
  DREW_MAX_CHARS,
  DREW_PROVIDER_VOICE_ID,
  drewProsodyCpuBlocked,
  drewProsodyField,
  drewTakeMismatch,
} from "@/lib/tts/drew-voice";
import {
  HEART_MAX_CHARS,
  HEART_PROVIDER_VOICE_ID,
} from "@/lib/tts/heart-voice";
import {
  ARTHUR_MAX_CHARS,
  ARTHUR_PROVIDER_VOICE_ID,
  arthurProsodyCpuBlocked,
  arthurProsodyField,
  arthurProsodyRulesEnabled,
  arthurTakeMismatch,
} from "@/lib/tts/arthur-voice";
import { kokoroLocalEnabled } from "@/lib/tts/kokoro-local";
import { kokoroHostInFlightCap } from "@/lib/tts/kokoro-inflight";
import { remoteFetch, remoteSectionKey } from "@/lib/remote/http";
import { kokoroGpuFetch } from "@/lib/tts/kokoro-gpu-fetch";
import { joinKokoroGpuWarm } from "@/lib/tts/kokoro-gpu-warm";
import { concatWav, splitSowellText } from "@/lib/tts/providers/sowell";
import { SOWELL_MAX_CHARS } from "@/lib/tts/sowell-voice";
import type { SynthesizeResult } from "@/lib/tts/types";

/**
 * The L4 could not render this section. The caller falls back to CPU for it.
 *
 * `cold` means the pool is not serving yet, which is the ordinary case for a
 * book that starts before the GPU is up. It is not an error the book sees.
 * `busy` is a temporary 429, and `cancelled` is a wait cut short by its own
 * clock rather than a provider fault. Neither is a hard L4 miss.
 */
export class KokoroGpuUnavailableError extends Error {
  readonly cold: boolean;
  readonly busy: boolean;
  readonly cancelled: boolean;
  constructor(
    message: string,
    options?: { cold?: boolean; busy?: boolean; cancelled?: boolean }
  ) {
    super(message);
    this.name = "KokoroGpuUnavailableError";
    this.cold = options?.cold === true;
    this.busy = options?.busy === true;
    this.cancelled = options?.cancelled === true;
  }
}

function abortLike(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const named = err as { name?: string; code?: string };
  return (
    named.name === "AbortError" ||
    named.name === "TimeoutError" ||
    named.code === "ABORT_ERR"
  );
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
 * serves the torch graph. When this returns true, every Kokoro book sends
 * section 0 straight to the L4 and renders every later section there too,
 * for Drew, Esther, Walter, and Arthur. A hard L4 miss falls back to the
 * CPU fleet and the local opener, except when
 * `kokoroGpuRequiredForDrewProsody` is true. The L4 take is checked against
 * the L4 contract (`x-kokoro-engine: gpu`, torch runtime), not against the
 * worker's CPU runtime, so an ONNX worker can store it.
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
 * Wall clock for one L4 attempt when the CPU fleet can serve the same
 * voice (`gpuRequired` is false). A warm L4 renders a Kokoro section in
 * 0.3–1.5 s (measured); a healthy cold restore plus render is 3–9 s.
 * Waiting 95–150 s for an unconfirmed or stalled L4 call is what froze
 * live playback after the opening CPU section ran out: the pool held one
 * lane on a hung GPU POST while the playhead reached the end of the
 * stored audio. 15 s is far above a healthy render and bounds the stall
 * before the section fails over to CPU. The long cold-restore budget
 * (`KOKORO_GPU_COLD_RESTORE_BUDGET_MS` in process-job) is kept ONLY for
 * books the CPU fleet cannot speak (`gpuRequired`), where there is no
 * fallback to fail over to.
 */
export const KOKORO_GPU_HEDGE_TIMEOUT_MS = 15_000;

export function kokoroGpuHedgeTimeoutMs(text: string): number {
  return Math.max(
    KOKORO_GPU_HEDGE_TIMEOUT_MS,
    Math.ceil(text.length / 700) * 1_000
  );
}

/**
 * Whether a book must stay on the L4 because the ONNX CPU fleet cannot
 * speak its prosody.
 *
 * Drew with prosody G must stay on the L4 only when this deployment marks
 * its ONNX export as lacking the two-stage G graphs
 * (`DREW_ONNX_PROSODY_G=0`, see `drewProsodyCpuBlocked`). Otherwise the
 * ONNX CPU fleet applies G itself and a CPU fallback is the same voice.
 *
 * Arthur's Track 8 export runs on ONNX CPU, so he only requires the L4
 * when his optional Prosody G is on (`arthurProsodyCpuBlocked`). Heart and
 * Walter render the stock forward, so an ONNX CPU fallback speaks the same
 * voice and `gpuRequired` never holds them on the L4.
 */
export function kokoroGpuRequiredForDrewProsody(
  providerId: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (!kokoroGpuEnabled(env)) return false;
  if (providerId === "drew") return drewProsodyCpuBlocked(env);
  if (providerId === "arthur") return arthurProsodyCpuBlocked(env);
  return false;
}

/**
 * L4 lanes this process may open. Modal has no `max_containers` ceiling.
 * This process still caps in-flight WAVs from host RAM.
 */
export function kokoroGpuFleetLanes(
  env: NodeJS.ProcessEnv = process.env
): number {
  return kokoroHostInFlightCap(env);
}

/**
 * Process-wide L4 POSTs in flight. Two books in this worker share the same
 * fleet, so the cap is the deployed container count rather than a per-tick
 * counter. A claim that finds the fleet full waits for a slot rather than
 * spilling that section back to CPU.
 */
let kokoroGpuFleetInFlight = 0;
const kokoroGpuBooks = new Set<string>();

export function enterKokoroGpuBook(jobId: string): void {
  kokoroGpuBooks.add(jobId);
}

export function leaveKokoroGpuBook(jobId: string): void {
  kokoroGpuBooks.delete(jobId);
}

export function resetKokoroGpuBooksForTests(): void {
  kokoroGpuBooks.clear();
}

/**
 * Lanes this book may hold on the L4. The budget is the book's
 * claim width, capped by this process's host in-flight bound.
 */
export function kokoroGpuLaneBudget(
  maxClaim: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  const claim = Math.max(1, Math.floor(maxClaim) || 1);
  return Math.max(1, Math.min(claim, kokoroGpuFleetLanes(env)));
}

export function tryAcquireKokoroGpuFleetSlot(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const cap = kokoroGpuFleetLanes(env);
  if (Number.isFinite(cap) && kokoroGpuFleetInFlight >= cap) return false;
  kokoroGpuFleetInFlight += 1;
  return true;
}

export function releaseKokoroGpuFleetSlot(): void {
  kokoroGpuFleetInFlight = Math.max(0, kokoroGpuFleetInFlight - 1);
}

export function resetKokoroGpuFleetSlotsForTests(): void {
  kokoroGpuFleetInFlight = 0;
  kokoroGpuBooks.clear();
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
  if (providerId === "arthur") {
    return { voice: ARTHUR_PROVIDER_VOICE_ID, maxChars: ARTHUR_MAX_CHARS };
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
  // A page or job-create warm may already be queued on a cold L4. Section 0
  // joins that request instead of posting a second input that Modal would
  // still render after this caller stopped waiting.
  if (input.sectionIndex === 0 || input.sectionIndex == null) {
    try {
      await joinKokoroGpuWarm(input.signal);
    } catch (err) {
      if (abortLike(err)) {
        throw new KokoroGpuUnavailableError("Kokoro L4 warm wait aborted", {
          cancelled: true,
        });
      }
      throw err;
    }
  }
  const speed = kokoroSpeedForRequest(input.providerId, input.speed);
  const prosody =
    input.providerId === "drew"
      ? drewProsodyField()
      : input.providerId === "arthur"
        ? arthurProsodyField(env)
        : undefined;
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
      ...(opts.master ? { master: kokoroMasterRecipeForProvider(opts.providerId, opts.env) } : {}),
      ...(opts.jobId ? { jobId: opts.jobId } : {}),
      ...(opts.sectionIndex != null ? { sectionIndex: opts.sectionIndex } : {}),
    }),
    signal: opts.signal,
  };
  let response: Response;
  try {
    response = await speakGpuOnce(opts, init);
  } catch (err) {
    if (abortLike(err)) {
      throw new KokoroGpuUnavailableError("Kokoro L4 request aborted", {
        cancelled: true,
      });
    }
    throw new KokoroGpuUnavailableError(
      `Kokoro L4 request failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (response.status === 429) {
    // Busy is not a hard failure: the caller waits for a fleet slot and
    // tries the L4 again rather than spilling this section back to CPU.
    throw new KokoroGpuUnavailableError("Kokoro L4 is busy", { busy: true });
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
    const prosody = response.headers.get("x-kokoro-prosody");
    if (prosody !== "G") {
      throw new KokoroGpuUnavailableError("Kokoro L4 did not apply prosody G");
    }
  } else if (opts.providerId === "arthur") {
    const ruled = arthurProsodyRulesEnabled(opts.env);
    const prosody = response.headers.get("x-kokoro-prosody");
    if (ruled && prosody !== "G") {
      throw new KokoroGpuUnavailableError("Kokoro L4 did not apply prosody G");
    }
    if (!ruled && prosody === "G") {
      throw new KokoroGpuUnavailableError(
        "Kokoro L4 applied prosody G while the flag is off"
      );
    }
  }
  if (opts.providerId === "drew" || opts.providerId === "arthur") {
    // The L4 is torch even when this worker's CPU fleet is ONNX. Checking
    // the worker runtime here would reject every L4 Drew or Arthur take and
    // bounce the section back to CPU.
    const mismatch =
      opts.providerId === "drew"
        ? drewTakeMismatch(
            response.headers,
            opts.speed,
            opts.env,
            KOKORO_GPU_RUNTIME
          )
        : arthurTakeMismatch(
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
  const take = parseKokoroBody(
    Buffer.from(await response.arrayBuffer()),
    response.headers,
    kokoroMasterPlanForProvider(opts.providerId)
  );
  if (take.wav.length < 44) {
    throw new KokoroGpuUnavailableError("Kokoro L4 returned empty audio");
  }
  return take;
}

type GpuFlight = {
  promise: Promise<Response>;
  retainTimer?: ReturnType<typeof setTimeout>;
};

const gpuSpeakFlights = new Map<string, GpuFlight>();

/** How long a completed flight waits for a cancelled waiter's retry to join. */
export const KOKORO_GPU_FLIGHT_RETAIN_MS = 5 * 60_000;

function unrefRetainTimer(timer: ReturnType<typeof setTimeout>): void {
  try {
    const candidate = timer as { unref?: unknown };
    if (typeof candidate.unref === "function") {
      (candidate.unref as () => void).call(timer);
    }
  } catch {
    // A fake or exotic timer without unref still expires the entry.
  }
}

function dropGpuFlight(key: string, flight: GpuFlight): void {
  if (gpuSpeakFlights.get(key) !== flight) return;
  gpuSpeakFlights.delete(key);
  if (flight.retainTimer) {
    clearTimeout(flight.retainTimer);
    flight.retainTimer = undefined;
  }
}

export function resetKokoroGpuSpeakFlightsForTests(): void {
  for (const flight of gpuSpeakFlights.values()) {
    if (flight.retainTimer) clearTimeout(flight.retainTimer);
  }
  gpuSpeakFlights.clear();
}

function gpuSpeakKey(opts: {
  jobId?: string;
  sectionIndex?: number;
  piece: string;
}): string | null {
  if (!opts.jobId || opts.sectionIndex == null) return null;
  return `${opts.jobId}:${opts.sectionIndex}:${opts.piece}`;
}

/**
 * One POST per job section piece. A later caller joins the open request
 * instead of sending another input that Modal would still render.
 *
 * The fetch itself is not tied to the caller's abort signal. A wave deadline
 * or a 150 s clock used to drop the wait while Modal kept the queued input,
 * and the next tick posted the same section again. Cancel still stops this
 * waiter; the open request stays joinable until it finishes.
 */
async function speakGpuOnce(
  opts: {
    url: string;
    jobId?: string;
    sectionIndex?: number;
    piece: string;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  },
  init: RequestInit
): Promise<Response> {
  const key = gpuSpeakKey(opts);
  // Only a book can resume a flight. An independent request owns its fetch
  // through body consumption, including cancellation on client disconnect.
  if (!key && !opts.jobId) return (opts.fetchImpl ?? kokoroGpuFetch)(opts.url, init);
  const existing = key ? gpuSpeakFlights.get(key) : undefined;
  const flight =
    existing ??
    startGpuSpeakFlight(opts, init, key);
  return waitForGpuResponse(flight.promise, opts.signal, () => {
    if (key) dropGpuFlight(key, flight);
  });
}

function startGpuSpeakFlight(
  opts: {
    url: string;
    jobId?: string;
    sectionIndex?: number;
    piece: string;
    fetchImpl?: typeof fetch;
  },
  init: RequestInit,
  key: string | null
): GpuFlight {
  const bare: RequestInit = { ...init, signal: undefined };
  const promise = (
    opts.fetchImpl
      ? opts.fetchImpl(opts.url, bare)
      : remoteFetch({
          provider: "kokoro-gpu",
          jobId: opts.jobId,
          section: remoteSectionKey(opts.sectionIndex, opts.piece),
          url: opts.url,
          init: bare,
        })
  ).then(async (response) => {
    // The body can be read only once. Buffer it so a joined waiter gets the
    // same bytes the first waiter reads.
    const bytes = await response.arrayBuffer();
    return new Response(bytes, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  });
  const flight: GpuFlight = { promise };
  if (key) {
    gpuSpeakFlights.set(key, flight);
    // A failed flight is removed so the next call posts again. A successful
    // flight is removed when a waiter delivers it; if every waiter was
    // cancelled first, the completed take stays here for a bounded window so
    // the retry can join it, then expires so the buffered audio is not pinned
    // for the life of the worker.
    void promise.then(
      () => {
        if (gpuSpeakFlights.get(key) !== flight) return;
        const timer = setTimeout(() => {
          dropGpuFlight(key, flight);
        }, KOKORO_GPU_FLIGHT_RETAIN_MS);
        unrefRetainTimer(timer);
        flight.retainTimer = timer;
      },
      () => {
        dropGpuFlight(key, flight);
      }
    );
  }
  return flight;
}

function waitForGpuResponse(
  promise: Promise<Response>,
  signal?: AbortSignal,
  onDelivered?: () => void
): Promise<Response> {
  if (!signal) {
    return promise.then((response) => {
      onDelivered?.();
      return response.clone();
    });
  }
  if (signal.aborted) {
    return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(new DOMException("The operation was aborted.", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (response) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) return;
        onDelivered?.();
        resolve(response.clone());
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}
