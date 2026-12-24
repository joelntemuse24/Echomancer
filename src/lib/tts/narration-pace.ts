/**
 * Fish `prosody.speed` for long-form narration (not ffmpeg atempo).
 *
 * Audiobook feel still comes from pause tags (`narration-script.ts`). This
 * module sets generation speed so **speech** WPM lands near 150–155. Pause
 * ratio is not inter-word rate — a 0.13 silence share can still rush.
 */

import { isFishCloneCatalogId } from "@/lib/tts/fish-clone";
import {
  ARTHUR_KOKORO_SPEED_MAX,
  ARTHUR_KOKORO_SPEED_MIN,
} from "@/lib/tts/arthur-voice";
import { isKokoroCpuVoiceId } from "@/lib/tts/kokoro-voice-ids";
import {
  DREW_CATALOG_VOICE_ID,
  ECHOMANCER_ANDREW_CATALOG_VOICE_ID,
} from "@/lib/tts/standard-voice";
import { splitSentences } from "@/lib/tts/speakable-text";

/** Target long-form narration rate (words per minute of speech). */
export const TARGET_LONGFORM_WPM = 152;

/** Out-of-the-box Fish speed for stock Narrator + conversational prose. */
export const DEFAULT_NARRATION_SPEED = 1.0;

/** Fish `prosody.speed` clamp — 0.75 reaches ~152 speech WPM from ~194. */
export const FISH_SPEED_MIN = 0.75;
export const FISH_SPEED_MAX = 1.0;

/**
 * Drew's app-speed range. 1.0 is natural pace. The container multiplies by
 * 0.88 once (`DREW_NATIVE_KOKORO_SPEED`), so this ceiling stays 1.0 and
 * must not be lowered to 0.88 — that would apply the slowdown twice.
 * Widening it past 1.0 makes Drew speak faster than that pace.
 */
export const DREW_APP_SPEED_MIN = 0.75;
export const DREW_APP_SPEED_MAX = 1.0;

/**
 * First-section start for clones and dense academic (0.82–0.88).
 * 152/190 ≈ 0.80; stay slightly above the floor so we can still calibrate down.
 */
export const INITIAL_SLOW_SPEED = 0.85;

/** Same threshold narration-script uses before inserting `[break]`. */
const ACADEMIC_AVG_CHARS_PER_SENTENCE = 100;
const ACADEMIC_LONG_SENTENCE_CHARS = 140;

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function roundSpeed(n: number): number {
  return Math.round(n * 100) / 100;
}

export function clampFishSpeed(speed: number): number {
  return clamp(roundSpeed(speed), FISH_SPEED_MIN, FISH_SPEED_MAX);
}

/** Speech-time WPM: wall − silence when known, else wall duration. */
export function speechWpm(input: {
  wordCount: number;
  durationSec: number;
  silenceSec?: number;
}): number {
  if (input.wordCount <= 0 || input.durationSec <= 0) return 0;
  const speechSec =
    input.silenceSec != null && Number.isFinite(input.silenceSec)
      ? Math.max(0.01, input.durationSec - Math.max(0, input.silenceSec))
      : input.durationSec;
  if (speechSec <= 0) return 0;
  return (input.wordCount / speechSec) * 60;
}

export function calibrateNarrationSpeed(input: {
  currentSpeed: number;
  wordCount: number;
  durationSec: number;
  silenceSec?: number;
}): number {
  const current = Number.isFinite(input.currentSpeed)
    ? input.currentSpeed
    : DEFAULT_NARRATION_SPEED;
  if (input.wordCount <= 0 || input.durationSec <= 0) {
    return clampFishSpeed(current);
  }

  const measuredWpm = speechWpm(input);
  if (measuredWpm <= 0) {
    return clampFishSpeed(current);
  }

  // Leave a take that already sits on the long-form target.
  if (
    measuredWpm >= TARGET_LONGFORM_WPM - 8 &&
    measuredWpm <= TARGET_LONGFORM_WPM + 8
  ) {
    return clampFishSpeed(current);
  }

  const next = current * (TARGET_LONGFORM_WPM / measuredWpm);
  return clampFishSpeed(next);
}

export function isDenseAcademicText(text: string): boolean {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length < 80) return false;
  const sentences = splitSentences(cleaned);
  if (sentences.length === 0) return false;
  const avg = cleaned.length / sentences.length;
  if (avg >= ACADEMIC_AVG_CHARS_PER_SENTENCE) return true;
  const long = sentences.filter(
    (s) => s.trim().length >= ACADEMIC_LONG_SENTENCE_CHARS
  ).length;
  return long >= 1 && long / sentences.length >= 0.25;
}

/**
 * Speed for section 0 / Live Listen before any take is measured.
 * Clones of conversational refs and dense academic start ~0.85;
 * stock Narrator on conversational prose stays 1.0.
 *
 * A stored Echomancer Andrew book stays at 1.0: Paradee was distilled from
 * Edge Andrew at 1.0x (~150 WPM), so the Fish academic heuristic would only
 * slow it down. The id is unlisted; this still applies to a row already
 * stored with it. A new request is coerced to Drew before it gets here.
 *
 * Drew stays at app speed 1.0 too. The container multiplies that by 0.88
 * once. This is the module whose calibration drifted Andrew's later sections
 * down to ~0.85; Drew must not inherit that, and the app must not also send
 * 0.88. 1.0 here means "Drew at his own pace".
 *
 * Arthur, Esther (`heart`), and Walter (`sowell`) stay at 1.0 as well.
 * Their natural pace is 1.0, and the Fish academic start would slow them.
 */
export function initialNarrationSpeed(input: {
  catalogVoiceId?: string | null;
  text?: string | null;
}): number {
  if (keepsOwnPace(input.catalogVoiceId)) {
    return DEFAULT_NARRATION_SPEED;
  }
  const clone = isFishCloneCatalogId(input.catalogVoiceId);
  const academic = input.text ? isDenseAcademicText(input.text) : false;
  if (clone || academic) return INITIAL_SLOW_SPEED;
  return DEFAULT_NARRATION_SPEED;
}

/**
 * True for a voice whose pace is fixed by its own engine and must not be
 * re-calibrated from a measured duration. Paradee and every Kokoro voice
 * take speed in their own native units. A later Fish WPM measurement would
 * move the take away from the pace the voice was built for.
 */
export function keepsOwnPace(catalogVoiceId?: string | null): boolean {
  return (
    isKokoroCpuVoiceId(catalogVoiceId) ||
    catalogVoiceId === ECHOMANCER_ANDREW_CATALOG_VOICE_ID
  );
}

/**
 * App speed for a Kokoro request. Missing or non-finite speed is the
 * voice's natural pace, 1.0. Drew stays inside 0.75–1.0; the container
 * applies 0.88 once. Arthur stays inside 0.5–2.0. Esther and Walter use
 * that same Kokoro range. This does not apply Drew's 0.88 multiplier.
 */
export function kokoroSpeedForRequest(
  providerId: string,
  speed?: number | null
): number {
  if (providerId === DREW_CATALOG_VOICE_ID) {
    return drewSpeedForRequest(
      typeof speed === "number" ? speed : undefined
    );
  }
  const base =
    typeof speed === "number" && Number.isFinite(speed) && speed > 0
      ? speed
      : DEFAULT_NARRATION_SPEED;
  return (
    Math.round(
      clamp(base, ARTHUR_KOKORO_SPEED_MIN, ARTHUR_KOKORO_SPEED_MAX) * 1000
    ) / 1000
  );
}

/** Drew's app speed, clamped. 1.0 is natural; the container multiplies by 0.88 once. */
export function drewSpeedForRequest(speed?: number): number {
  if (typeof speed !== "number" || !Number.isFinite(speed)) {
    return 1;
  }
  return clamp(roundSpeed(speed), DREW_APP_SPEED_MIN, DREW_APP_SPEED_MAX);
}

/** Omit default 1.0 so Fish does not get an empty `prosody` object. */
export function fishSpeedForRequest(speed?: number): number | undefined {
  if (typeof speed !== "number" || !Number.isFinite(speed)) return undefined;
  const clamped = clampFishSpeed(speed);
  return clamped === DEFAULT_NARRATION_SPEED ? undefined : clamped;
}

export function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}
