/**
 * Arthur is a fine-tuned Kokoro-82M (StyleTTS2) model with its own full
 * kmodel weights and its own voice pack. He is the British male narrator.
 * He is not Drew's American fine-tune, not stock Kokoro, and not Edge Ryan.
 *
 * The weights are private and are not in this repository. The Modal CPU app
 * reads them from the `andrew-distill` volume.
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
 * Which checkpoint the takes came from. Part of the cache identity: a new
 * Screwtape epoch is a different model, so its audio must never be replayed
 * from a take recorded under this one. Bump with the volume paths.
 */
export const ARTHUR_WEIGHTS_ID = "screwtape-ep6";

type KokoroEnv = NodeJS.ProcessEnv | {
  KOKORO_RUNTIME?: string;
  ARTHUR_PROSODY_RULES?: string;
  DREW_PROSODY_RULES?: string;
};

export function arthurRuntimeLabel(env: KokoroEnv = process.env): "onnx" | "torch" {
  return drewRuntimeLabel(env);
}

/**
 * Take-home cache identity with the worker's runtime and speed 1.0.
 * Length-bucketed lookup is the Kokoro default, so the key does not name a
 * pinned style row. Track 8 is part of the identity (`-t8`). Prosody G, when
 * on, is appended by {@link arthurCacheVariant}.
 */
/** Gentle loudnorm-only mastering. Bumped so over-mastered takes are not replayed. */
export const ARTHUR_MASTER_CACHE_SUFFIX = "-masterLoud";
/** Track 8 duration and F0/N shaping. Pre-Track-8 takes must not replay. */
export const ARTHUR_PROSODY_CACHE_SUFFIX = "-t8";

export function arthurCacheIdentity(env: KokoroEnv = process.env): string {
  return `arthur-kokoro82m-ft-${ARTHUR_WEIGHTS_ID}-${arthurRuntimeLabel(env)}-speed${ARTHUR_KOKORO_SPEED.toFixed(3)}${KOKORO_PRONUNCIATION_SUFFIX}${ARTHUR_MASTER_CACHE_SUFFIX}${ARTHUR_PROSODY_CACHE_SUFFIX}`;
}

export const ARTHUR_CACHE_VARIANT = arthurCacheIdentity({});
export const ARTHUR_PROSODY_G_SUFFIX = "-prosodyG";

/** Explicit on-values only. Unset, empty, and `0` leave Arthur's forward stock. */
export function arthurProsodyRulesEnabled(env: KokoroEnv = process.env): boolean {
  const raw = (env.ARTHUR_PROSODY_RULES ?? env.DREW_PROSODY_RULES ?? "")
    .trim()
    .toLowerCase();
  return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

export function arthurProsodyCpuBlocked(env: KokoroEnv = process.env): boolean {
  return arthurProsodyRulesEnabled(env) && arthurRuntimeLabel(env) === "onnx";
}

export const ARTHUR_PROSODY_CPU_BLOCKED =
  "Arthur prosody G needs the L4 or KOKORO_RUNTIME=torch";

export function arthurCacheVariant(env: KokoroEnv = process.env): string {
  const base = arthurCacheIdentity(env);
  if (!arthurProsodyRulesEnabled(env)) return base;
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
  return kokoroPronunciationMismatch(headers);
}

export function arthurProsodyField(env: KokoroEnv = process.env): "G" | undefined {
  return arthurProsodyRulesEnabled(env) ? "G" : undefined;
}

export const ARTHUR_VOLUME_NAME = "andrew-distill";
export const ARTHUR_KMODEL_PATH = "/kokoro/arthur/arthur_kmodel.pth";
export const ARTHUR_VOICE_PACK_PATH = "/kokoro/arthur/arthur_voice.pt";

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
