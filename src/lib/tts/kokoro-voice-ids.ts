/**
 * Voice ids that the shared Modal CPU Kokoro app serves.
 *
 * Client-safe: no Node imports, no environment reads. The picker, the
 * capacity warm, and the worker all agree on this list instead of repeating
 * string literals in each place.
 */

/** Drew — the app default. Fine-tuned Kokoro-82M with its own kmodel. */
export const DREW_VOICE_ID = "drew";
/**
 * Walter — the Kokoro-82M voice pack. The id is `sowell` because stored
 * books and picks already name it; only the listed name changed.
 */
export const WALTER_VOICE_ID = "sowell";
/** George — stock Kokoro `bm_george`. Unlisted once Arthur is configured. */
export const KOKORO_GEORGE_VOICE_ID = "george";
/** Arthur — fine-tuned British male Kokoro. Successor to George. */
export const ARTHUR_VOICE_ID = "arthur";
/** Heart — stock Kokoro `af_heart`. */
export const KOKORO_HEART_VOICE_ID = "heart";

export const KOKORO_CPU_VOICE_IDS = [
  DREW_VOICE_ID,
  KOKORO_HEART_VOICE_ID,
  WALTER_VOICE_ID,
  KOKORO_GEORGE_VOICE_ID,
  ARTHUR_VOICE_ID,
] as const;

export type KokoroCpuVoiceId = (typeof KOKORO_CPU_VOICE_IDS)[number];

/** True when this catalog id is served by the shared Kokoro CPU app. */
export function isKokoroCpuVoiceId(id?: string | null): boolean {
  return Boolean(
    id && (KOKORO_CPU_VOICE_IDS as readonly string[]).includes(id)
  );
}

/**
 * Catalog id a New Book page may warm. Empty is Drew, the app default.
 * A clone or an Edge id is not this path.
 */
export function kokoroWarmVoiceId(voiceId: string | null | undefined): string | null {
  const id = (voiceId ?? "").trim();
  if (!id) return DREW_VOICE_ID;
  if (id.startsWith("clone:")) return null;
  if (!isKokoroCpuVoiceId(id)) return null;
  return id;
}
