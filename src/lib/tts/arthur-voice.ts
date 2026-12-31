/**
 * Arthur speaks stock Kokoro-82M (`kokoro-v1_0`) with a denoised British
 * voice pack. He is the British male narrator. He is not Drew's
 * American fine-tune and not Edge Ryan.
 *
 * The voice pack is private and is not in this repository. The Modal CPU
 * app reads it from the `andrew-distill` volume.
 *
 * Speed is plain 1.0. Do not apply Drew's 0.88 native-speed mapping.
 * The voice pack is length-bucketed `(510, 1, 256)` and is indexed with
 * `pack[phoneme_count - 1]`. Do not pin Drew's fixed style row 300.
 * Phonemes are British (`lang_code='b'`).
 */

import {
  KOKORO_PRONUNCIATION_SUFFIX,
  kokoroPronunciationMismatch,
} from "@/lib/tts/kokoro-pronunciation";
import {
  KOKORO_FUJISAKI_SUFFIX,
  kokoroFujisakiCpuBlocked,
  kokoroFujisakiEnabled,
  kokoroFujisakiMismatch,
} from "@/lib/tts/kokoro-fujisaki";
import { kokoroLocalLoopbackAllowed } from "@/lib/tts/kokoro-local";
import {
  drewRuntimeLabel,
  isKokoroRuntimeMismatch,
  KOKORO_FAULT_BUDGET_SEC,
  KOKORO_RUNTIME_MISMATCH_HOLD_SEC,
  kokoroFaultBudgetSpent,
  kokoroFaultGaveUp,
} from "@/lib/tts/drew-voice";

export const ARTHUR_CATALOG_VOICE_ID = "arthur";
/** Provider-native id. The worker allowlists this one name only. */
export const ARTHUR_PROVIDER_VOICE_ID = "arthur";
export const ARTHUR_DISPLAY_NAME = "Arthur";

/** Arthur's natural reading pace. The container does not multiply this. */
export const ARTHUR_KOKORO_SPEED = 1.0;
export const ARTHUR_KOKORO_SPEED_MIN = 0.5;
export const ARTHUR_KOKORO_SPEED_MAX = 2.0;

export const ARTHUR_MAX_CHARS = 2000;
export const ARTHUR_IN_FLIGHT = 2;

/**
 * Which weights and pack the takes came from. Part of the cache identity:
 * stock Kokoro plus the denoised pack is a different voice from the old
 * 70/30 blend, so blend audio must never replay under this id.
 */
export const ARTHUR_WEIGHTS_ID = "kokoro-v1_0-denoised";

type KokoroEnv = NodeJS.ProcessEnv | {
  KOKORO_RUNTIME?: string;
  ARTHUR_PROSODY_RULES?: string;
};

export function arthurRuntimeLabel(env: KokoroEnv = process.env): "onnx" | "torch" {
  return drewRuntimeLabel(env);
}

/**
 * Take-home cache identity with the worker's runtime and speed 1.0.
 * Length-bucketed lookup is the Kokoro default, so the key does not name a
 * pinned style row. Track 8 is part of the identity (`-t8p`) unless prosody
 * G is on: G stays on stock infer, so {@link arthurCacheVariant} omits
 * `-t8p` and appends `-prosodyG`.
 */
/**
 * Arthur light-curve delivery encode. Bumped off `-fastMp3-aloud1`,
 * `-fastMp3-alight1`, and `-fastMp3-alight2` so an older encode is not
 * replayed under the low-end boost.
 */
export const ARTHUR_MASTER_CACHE_SUFFIX = "-fastMp3-alight3";
/** Track 8 with the longer full-stop pause. Earlier `-t8` takes must not replay. */
export const ARTHUR_PROSODY_CACHE_SUFFIX = "-t8p";
/** Header a Track 8 container returns. Same value as the ONNX manifest. */
export const ARTHUR_TRACK8_PROSODY = "track8p";
export const ARTHUR_TRACK8_HEADER = "x-kokoro-arthur-prosody";
/** Header a stock+denoised Arthur container returns. Same value as the cache id. */
export const ARTHUR_WEIGHTS_HEADER = "x-kokoro-arthur-weights";

export function arthurCacheIdentity(env: KokoroEnv = process.env): string {
  return `arthur-kokoro82m-${ARTHUR_WEIGHTS_ID}-${arthurRuntimeLabel(env)}-speed${ARTHUR_KOKORO_SPEED.toFixed(3)}${KOKORO_PRONUNCIATION_SUFFIX}${ARTHUR_MASTER_CACHE_SUFFIX}${ARTHUR_PROSODY_CACHE_SUFFIX}`;
}

export const ARTHUR_CACHE_VARIANT = arthurCacheIdentity({});
export const ARTHUR_PROSODY_G_SUFFIX = "-prosodyG";

/**
 * Explicit on-values only. Unset, empty, and `0` leave Arthur on Track 8.
 * Drew's `DREW_PROSODY_RULES` does not apply: that flag is on in production
 * for Drew, and inheriting it would force every Arthur job onto stock G.
 */
export function arthurProsodyRulesEnabled(env: KokoroEnv = process.env): boolean {
  const raw = (env.ARTHUR_PROSODY_RULES ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

export function arthurProsodyCpuBlocked(env: KokoroEnv = process.env): boolean {
  if (kokoroFujisakiCpuBlocked(env)) return true;
  return arthurProsodyRulesEnabled(env) && arthurRuntimeLabel(env) === "onnx";
}

export const ARTHUR_PROSODY_CPU_BLOCKED =
  "Arthur prosody G needs the L4 or KOKORO_RUNTIME=torch";

export function arthurCacheVariant(env: KokoroEnv = process.env): string {
  if (kokoroFujisakiEnabled(env)) {
    const identity = arthurCacheIdentity(env);
    const base = identity.endsWith(ARTHUR_PROSODY_CACHE_SUFFIX)
      ? identity.slice(0, -ARTHUR_PROSODY_CACHE_SUFFIX.length)
      : identity;
    return `${base}${KOKORO_FUJISAKI_SUFFIX}`;
  }
  if (!arthurProsodyRulesEnabled(env)) return arthurCacheIdentity(env);
  // Prosody G captures durations from `duration_proj` at the request speed
  // and maps F0 frames with those durations. Track 8 reshapes duration
  // after that capture, so G would edit the wrong frames. A G take stays
  // on stock infer, and `-t8p` is omitted so that G-only audio is never
  // stored under the Track 8 key.
  const identity = arthurCacheIdentity(env);
  const base = identity.endsWith(ARTHUR_PROSODY_CACHE_SUFFIX)
    ? identity.slice(0, -ARTHUR_PROSODY_CACHE_SUFFIX.length)
    : identity;
  return `${base}${ARTHUR_PROSODY_G_SUFFIX}`;
}

export function arthurKokoroSpeed(requested?: number | null): number {
  const base =
    typeof requested === "number" && Number.isFinite(requested) && requested > 0
      ? requested
      : ARTHUR_KOKORO_SPEED;
  return (
    Math.round(
      Math.min(ARTHUR_KOKORO_SPEED_MAX, Math.max(ARTHUR_KOKORO_SPEED_MIN, base)) *
        1000
    ) / 1000
  );
}

export function arthurTakeMismatch(
  headers: { get(name: string): string | null },
  requestedSpeed: number,
  env: KokoroEnv = process.env,
  expectedRuntime: "onnx" | "torch" = arthurRuntimeLabel(env)
): string | null {
  const expectedSpeed = arthurKokoroSpeed(requestedSpeed);
  const speedHeader = headers.get("x-kokoro-speed");
  const spoken = speedHeader == null ? Number.NaN : Number(speedHeader);
  if (!Number.isFinite(spoken) || Math.abs(spoken - expectedSpeed) > 0.0005) {
    return `Arthur endpoint spoke at Kokoro speed ${speedHeader ?? "unknown"}, not ${expectedSpeed}. The audio was not stored.`;
  }
  const runtime = headers.get("x-kokoro-runtime");
  if (runtime !== expectedRuntime) {
    return `Arthur endpoint runtime was ${runtime ?? "unknown"}, not ${expectedRuntime}. The audio was not stored.`;
  }
  // `-t8p` is on the cache key only when G is off. A missing or stale
  // Track 8 header, including the previous `track8` proof, must not store
  // that audio under this key.
  if (kokoroFujisakiEnabled(env)) {
    const fujisaki = kokoroFujisakiMismatch(headers, env);
    if (fujisaki) return fujisaki;
  } else if (!arthurProsodyRulesEnabled(env)) {
    const track8 = headers.get(ARTHUR_TRACK8_HEADER);
    if (track8 !== ARTHUR_TRACK8_PROSODY) {
      return `Arthur endpoint prosody was ${track8 ?? "unknown"}, not ${ARTHUR_TRACK8_PROSODY}. The audio was not stored.`;
    }
  }
  // A blend container that has not been redeployed still returns the same speed, runtime,
  // and prosody headers. Without this proof the worker would re-encode that
  // WAV and store it under the new cache key.
  const weights = headers.get(ARTHUR_WEIGHTS_HEADER);
  if (weights !== ARTHUR_WEIGHTS_ID) {
    return `Arthur endpoint weights were ${weights ?? "unknown"}, not ${ARTHUR_WEIGHTS_ID}. The audio was not stored.`;
  }
  return kokoroPronunciationMismatch(headers);
}

export function arthurProsodyField(env: KokoroEnv = process.env): "G" | "fujisaki-v1" | undefined {
  if (kokoroFujisakiEnabled(env)) return "fujisaki-v1";
  return arthurProsodyRulesEnabled(env) ? "G" : undefined;
}

export const ARTHUR_VOLUME_NAME = "andrew-distill";
export const ARTHUR_VOICE_PACK_PATH = "/kokoro/arthur/arthur_voice_denoised.pt";

export function arthurEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ARTHUR_ENABLED === "1";
}

export class ArthurNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArthurNotConfiguredError";
  }
}

export function arthurEndpoint(env: NodeJS.ProcessEnv = process.env): string {
  if (!arthurEnabled(env)) {
    throw new ArthurNotConfiguredError("Arthur is not enabled.");
  }
  const raw = env.ARTHUR_URL?.trim() || "";
  if (!raw) throw new ArthurNotConfiguredError("Arthur is not configured (ARTHUR_URL).");
  if (!env.ARTHUR_TOKEN?.trim()) {
    throw new ArthurNotConfiguredError("Arthur is not configured (ARTHUR_TOKEN).");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ArthurNotConfiguredError("ARTHUR_URL must be an absolute URL.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ArthurNotConfiguredError("ARTHUR_URL must be http or https.");
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    throw new ArthurNotConfiguredError("ARTHUR_URL is the endpoint host, with no path.");
  }
  const host = url.hostname.toLowerCase();
  if (
    env.WORKER === "1" &&
    !kokoroLocalLoopbackAllowed(env) &&
    (host === "localhost" || host === "127.0.0.1" || host === "::1")
  ) {
    throw new ArthurNotConfiguredError("Arthur synthesis on the take-home VM is refused.");
  }
  return url.origin;
}

export function arthurReady(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    arthurEndpoint(env);
    return true;
  } catch {
    return false;
  }
}

export {
  isKokoroRuntimeMismatch,
  KOKORO_FAULT_BUDGET_SEC,
  KOKORO_RUNTIME_MISMATCH_HOLD_SEC,
  kokoroFaultBudgetSpent,
  kokoroFaultGaveUp,
};
