/**
 * Section 0 of a stock Kokoro book, spoken on this host while Modal CPU
 * starts the rest of the book.
 *
 * `KOKORO_LOCAL=1` already sends every section to `scripts/kokoro/server.py`.
 * This path is the other shape: Modal stays the fleet, and only the opener
 * uses the always-warm local daemon. The local server is ONNX Runtime only,
 * so the worker must already be on `KOKORO_RUNTIME=onnx`. Drew stays on
 * Modal, because Prosody G is a torch hook the local server refuses, and
 * Arthur stays while Fujisaki is on, because it cannot edit F0 either.
 * Heart and Walter render stock, so they can use the opener. A missing
 * pack, a down daemon, a 429, or a take whose headers do not match the
 * cache key falls back to Modal with no user error.
 *
 * Loopback is allowed for this URL on the take-home worker without
 * `KOKORO_LOCAL=1`, so the four Modal URLs stay on the fleet.
 */

import {
  type KokoroTake,
  kokoroContainerMasterEnabled,
  kokoroMasterPlanForProvider,
  kokoroMasterRecipeForProvider,
  parseKokoroBody,
} from "@/lib/tts/kokoro-master";
import { kokoroPronunciationMismatch } from "@/lib/tts/kokoro-pronunciation";
import {
  kokoroLocalDrewProsodyGAllowed,
  KOKORO_LOCAL_DREW_PROSODY_G_SKIP_REASON,
  kokoroLocalEnabled,
} from "@/lib/tts/kokoro-local";
import {
  DREW_MAX_CHARS,
  DREW_PROVIDER_VOICE_ID,
  drewRuntimeLabel,
  drewTakeMismatch,
} from "@/lib/tts/drew-voice";
import { kokoroSpeedForRequest } from "@/lib/tts/narration-pace";
import {
  ARTHUR_MAX_CHARS,
  ARTHUR_PROVIDER_VOICE_ID,
  arthurProsodyRulesEnabled,
  arthurTakeMismatch,
} from "@/lib/tts/arthur-voice";
import { HEART_MAX_CHARS, HEART_PROVIDER_VOICE_ID } from "@/lib/tts/heart-voice";
import { SOWELL_MAX_CHARS } from "@/lib/tts/sowell-voice";
import { concatWav, splitSowellText } from "@/lib/tts/providers/sowell";
import { KOKORO_SLOT_WAIT_MS } from "@/lib/tts/provider-slots";
import { kokoroFujisakiEnabled } from "@/lib/tts/kokoro-fujisaki";
import { isKokoroCpuProvider } from "@/lib/tts/section-size";
import type { SynthesizeInput, SynthesizeResult } from "@/lib/tts/types";

/** Pack names `/health` reports. Drew and Arthur are separate flags. */
export const KOKORO_LOCAL_OPENER_PACK: Record<string, string> = {
  drew: "drew",
  arthur: "arthur",
  heart: HEART_PROVIDER_VOICE_ID,
  sowell: "am_sowell",
};

export type KokoroLocalHealth = {
  ok?: unknown;
  runtime?: unknown;
  voices?: unknown;
  drew?: unknown;
  arthur?: unknown;
};

let openerBusy = false;

export function resetKokoroLocalOpenerForTests(): void {
  openerBusy = false;
}

export function kokoroLocalOpenerBusy(): boolean {
  return openerBusy;
}

/**
 * Origin of the local opener, or null when the path is off.
 * A path, a bad URL, or `KOKORO_LOCAL=1` (every section is already local)
 * leaves this unset.
 */
export function kokoroLocalOpenerOrigin(
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (kokoroLocalEnabled(env)) return null;
  const raw = env.KOKORO_LOCAL_OPENER_URL?.trim() || "";
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.pathname !== "/" && url.pathname !== "") return null;
  return url.origin;
}

export function kokoroLocalOpenerConfigured(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return kokoroLocalOpenerOrigin(env) != null;
}

function openerToken(providerId: string, env: NodeJS.ProcessEnv): string {
  // Prefer KOKORO_TOKEN: when Modal stays the fleet, per-voice tokens hold the
  // Modal secret while KOKORO_TOKEN holds the local daemon's own token.
  const local = env.KOKORO_TOKEN?.trim();
  if (local) return local;
  if (providerId === "drew") return env.DREW_TOKEN?.trim() || "";
  if (providerId === "arthur") return env.ARTHUR_TOKEN?.trim() || "";
  if (providerId === "heart") return env.HEART_TOKEN?.trim() || "";
  if (providerId === "sowell") return env.SOWELL_TOKEN?.trim() || "";
  return "";
}

function maxChars(providerId: string): number {
  if (providerId === "drew") return DREW_MAX_CHARS;
  if (providerId === "arthur") return ARTHUR_MAX_CHARS;
  if (providerId === "heart") return HEART_MAX_CHARS;
  return SOWELL_MAX_CHARS;
}

function spokenVoice(providerId: string): string | null {
  if (providerId === "drew") return DREW_PROVIDER_VOICE_ID;
  if (providerId === "arthur") return ARTHUR_PROVIDER_VOICE_ID;
  if (providerId === "heart") return HEART_PROVIDER_VOICE_ID;
  return null;
}

/**
 * Env-only reason this voice cannot use the local opener, or null when a
 * `/health` probe is worthwhile.
 */
export function kokoroLocalOpenerEnvSkipReason(
  providerId: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (!isKokoroCpuProvider(providerId)) return "not-kokoro";
  if (drewRuntimeLabel(env) !== "onnx") return "runtime";
  // Drew Prosody G needs the two-stage ONNX graphs. The Contabo local
  // daemon lacks them and refuses G (HTTP 400), so Drew skips the opener
  // and routes to the Modal CPU ONNX fleet unless an operator who
  // installed those graphs opts in with `KOKORO_LOCAL_DREW_PROSODY_G=1`.
  if (providerId === "drew") {
    return kokoroLocalDrewProsodyGAllowed(env)
      ? null
      : KOKORO_LOCAL_DREW_PROSODY_G_SKIP_REASON;
  }
  if (providerId === "arthur" && kokoroFujisakiEnabled(env)) return "prosody";
  if (providerId === "arthur" && arthurProsodyRulesEnabled(env)) return "prosody";
  return null;
}

/**
 * Why this voice cannot use the local opener, or null when it can.
 * Health is the daemon's own `/health` body.
 */
export function kokoroLocalOpenerSkipReason(
  providerId: string,
  health: KokoroLocalHealth | null,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const envReason = kokoroLocalOpenerEnvSkipReason(providerId, env);
  if (envReason) return envReason;
  if (!health || health.ok !== true) return "unhealthy";
  if (health.runtime !== "onnx") return "runtime";
  if (providerId === "drew") {
    return health.drew === true ? null : "drew-missing";
  }
  if (providerId === "arthur") {
    return health.arthur === true ? null : "arthur-missing";
  }
  const pack = KOKORO_LOCAL_OPENER_PACK[providerId];
  const voices = Array.isArray(health.voices) ? health.voices : [];
  if (!pack || !voices.includes(pack)) return "voice-missing";
  return null;
}

export async function probeKokoroLocalOpener(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<KokoroLocalHealth | null> {
  const origin = kokoroLocalOpenerOrigin(env);
  if (!origin) return null;
  try {
    const response = await fetchImpl(`${origin}/health`, {
      method: "GET",
      signal: AbortSignal.timeout(KOKORO_SLOT_WAIT_MS),
    });
    if (!response.ok) return null;
    return (await response.json()) as KokoroLocalHealth;
  } catch {
    return null;
  }
}

export function claimKokoroLocalOpenerSlot(): boolean {
  if (openerBusy) return false;
  openerBusy = true;
  return true;
}

export function releaseKokoroLocalOpenerSlot(): void {
  openerBusy = false;
}

async function oneLocalPiece(
  input: SynthesizeInput,
  text: string,
  url: string,
  token: string,
  providerId: string,
  master: boolean,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch
): Promise<KokoroTake> {
  const speed = kokoroSpeedForRequest(providerId, input.speed);
  const voice = spokenVoice(providerId);
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "audio/wav",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      text,
      speed,
      ...(voice ? { voice } : {}),
      ...(master ? { master: kokoroMasterRecipeForProvider(providerId, env) } : {}),
      ...(input.jobId ? { jobId: input.jobId } : {}),
      ...(input.sectionIndex != null ? { sectionIndex: input.sectionIndex } : {}),
    }),
    signal: input.signal,
  });
  // Busy is a miss. The Modal path retries 429; this path falls back.
  if (response.status === 429) {
    throw new Error("local opener busy");
  }
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`local opener ${response.status}: ${body.slice(0, 200)}`);
  }
  if (voice) {
    const spoken = response.headers.get("x-kokoro-voice");
    if (spoken !== voice) {
      throw new Error("local opener did not confirm the voice");
    }
  }
  if (providerId === "drew") {
    const mismatch = drewTakeMismatch(response.headers, speed, env);
    if (mismatch) throw new Error(mismatch);
  } else if (providerId === "arthur") {
    const mismatch = arthurTakeMismatch(response.headers, speed, env);
    if (mismatch) throw new Error(mismatch);
  } else {
    const pronunciation = kokoroPronunciationMismatch(response.headers);
    if (pronunciation) throw new Error(pronunciation);
    const runtime = response.headers.get("x-kokoro-runtime");
    if (runtime !== "onnx") {
      throw new Error(`local opener runtime was ${runtime ?? "unknown"}, not onnx`);
    }
  }
  const take = parseKokoroBody(
    Buffer.from(await response.arrayBuffer()),
    response.headers,
    kokoroMasterPlanForProvider(providerId)
  );
  if (take.wav.length < 44) throw new Error("local opener returned empty audio");
  return take;
}

/**
 * Speak one section on the local daemon. Throws on any miss so the caller
 * can fall back to Modal. Does not retry a 429.
 */
export async function synthesizeKokoroLocalOpener(
  input: SynthesizeInput,
  providerId: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<SynthesizeResult> {
  const origin = kokoroLocalOpenerOrigin(env);
  if (!origin) throw new Error("local opener is not configured");
  const token = openerToken(providerId, env);
  if (!token) throw new Error("local opener token is missing");
  const pieces = splitSowellText(input.text, maxChars(providerId));
  if (pieces.length === 0) throw new Error("local opener received empty text");
  const master = pieces.length === 1 && kokoroContainerMasterEnabled(env);
  const takes: KokoroTake[] = [];
  for (const piece of pieces) {
    takes.push(
      await oneLocalPiece(input, piece, origin, token, providerId, master, env, fetchImpl)
    );
  }
  const mastered = master ? takes[0]?.mastered : undefined;
  return {
    audio: concatWav(takes.map((take) => take.wav)),
    contentType: "audio/wav",
    ...(mastered ? { mastered } : {}),
  };
}

/**
 * Health, voice pack, runtime, and the one-book opener slot.
 * Null means the caller should speak section 0 on Modal.
 */
export async function readyKokoroLocalOpener(
  providerId: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<boolean> {
  if (!kokoroLocalOpenerConfigured(env)) return false;
  if (kokoroLocalOpenerEnvSkipReason(providerId, env) != null) return false;
  const health = await probeKokoroLocalOpener(env, fetchImpl);
  return kokoroLocalOpenerSkipReason(providerId, health, env) == null;
}
