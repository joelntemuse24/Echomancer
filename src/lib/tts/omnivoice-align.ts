/**
 * OmniVoice reference window and speech speed.
 *
 * The model sets its pace from how many words the reference transcript
 * has against how long the reference audio is. A guessed fraction of a
 * longer transcript makes the book faster than the sample. The window
 * here is the words whose timestamps sit inside the cut, and nothing else.
 */

import { DEFAULT_NARRATION_SPEED, INITIAL_SLOW_SPEED } from "@/lib/tts/narration-pace";
import { OMNIVOICE_REFERENCE_TARGET_SEC } from "@/lib/tts/omnivoice-silence";

/** Output at speed 1 runs faster than the sample, so the target sits under the sample's own rate. */
export const OMNIVOICE_PACE_TARGET_WPM = 160;
export const OMNIVOICE_SPEED_MIN = 0.75;
export const OMNIVOICE_SPEED_MAX = 1;
/** A 10s cut with fewer words than this is widened, still on word ends. */
export const OMNIVOICE_MIN_WINDOW_WORDS = 15;
/** Widened cuts stop here. A 4-word or 12-word window was too short to clone from. */
export const OMNIVOICE_WINDOW_WIDEN_SEC = 15;
/** A word that ends this close to the cut still belongs in it. */
const WORD_END_SLACK_SEC = 0.02;

export type TimedWord = { word: string; start: number; end: number };

export type ReferenceWordWindow = {
  start: number;
  end: number;
  transcript: string;
  words: TimedWord[];
};

function cleanWords(words: TimedWord[]): TimedWord[] {
  const clean: TimedWord[] = [];
  for (const word of words) {
    const text = word.word.trim();
    if (!text) continue;
    if (!Number.isFinite(word.start) || !Number.isFinite(word.end)) continue;
    if (!(word.end > word.start) || word.start < 0) continue;
    clean.push({ word: text, start: word.start, end: word.end });
  }
  return clean;
}

function wordsInside(words: TimedWord[], start: number, seconds: number): TimedWord[] {
  const limit = start + seconds;
  const max = seconds + 0.05;
  let kept = words.filter((word) => word.end <= limit + WORD_END_SLACK_SEC);
  while (kept.length > 0 && kept[kept.length - 1]!.end - start > max) {
    kept = kept.slice(0, -1);
  }
  return kept;
}

/**
 * Words that fit in about 10s, starting at the first word so a leading
 * silence is not part of the clip. A window with fewer than 15 words is
 * widened on those same word boundaries up to 15s. Null when the audio
 * is already short enough to send whole, or when no word ends inside
 * the window.
 */
export function referenceWindowForWords(
  words: TimedWord[],
  durationSec: number,
  targetSec = OMNIVOICE_REFERENCE_TARGET_SEC
): ReferenceWordWindow | null {
  if (!(durationSec > 10.5)) return null;
  const clean = cleanWords(words);
  if (clean.length === 0) return null;
  const start = clean[0]!.start;
  let kept = wordsInside(clean, start, targetSec);
  if (kept.length < OMNIVOICE_MIN_WINDOW_WORDS) {
    const widened = wordsInside(clean, start, OMNIVOICE_WINDOW_WIDEN_SEC);
    if (widened.length > kept.length) kept = widened;
  }
  if (kept.length === 0) return null;
  const end = kept[kept.length - 1]!.end;
  if (!(end > start + 0.2)) return null;
  return {
    start,
    end,
    transcript: kept.map((word) => word.word).join(" "),
    words: kept,
  };
}

/**
 * Words per minute of the whole sample. The clock is the span from the
 * first Whisper word to the last, so a leading or trailing silence is
 * not part of the rate.
 */
export function wholeSampleWpm(words: TimedWord[], durationSec?: number | null): number | null {
  const clean = cleanWords(words);
  if (clean.length === 0) return null;
  const span = clean[clean.length - 1]!.end - clean[0]!.start;
  const duration = span > 0.2 ? span : durationSec;
  if (typeof duration !== "number") return null;
  return measuredWpm(clean.map((word) => word.word).join(" "), duration);
}

/** Words per minute of a clip. Null when there is nothing to measure. */
export function measuredWpm(transcript: string, durationSec: number): number | null {
  const words = transcript.trim().split(/\s+/).filter(Boolean).length;
  if (words === 0 || !(durationSec > 0.2)) return null;
  return Math.round((words / durationSec) * 60 * 10) / 10;
}

function speechSpanSeconds(words: TimedWord[]): number {
  const clean = cleanWords(words);
  if (clean.length === 0) return 0;
  return clean[clean.length - 1]!.end - clean[0]!.start;
}

/**
 * Pace of the whole reference.
 *
 * Word times win when they span real speech. The clock is the span from the
 * first word to the last. `transcript` is the whole sample. A span under
 * 0.2s uses that transcript over the file duration, because a shorter span
 * would divide a handful of words by the whole file.
 */
export function omnivoiceReferencePaceWpm(input: {
  words?: TimedWord[] | null;
  transcript?: string | null;
  durationSec?: number | null;
}): number | null {
  if (input.words && input.words.length > 0 && speechSpanSeconds(input.words) > 0.2) {
    const fromWords = wholeSampleWpm(input.words, input.durationSec);
    if (fromWords != null) return fromWords;
  }
  const text = input.transcript?.trim() ?? "";
  if (text && typeof input.durationSec === "number" && input.durationSec > 0.2) {
    return measuredWpm(text, input.durationSec);
  }
  return null;
}

/**
 * A stored narration speed the person actually chose.
 *
 * Clones are filled with 0.85 by `initialNarrationSpeed` before any take,
 * and 1.0 is the unset pace. Neither is a choice. Anything else is.
 */
export function explicitOmniVoiceSpeed(speed: number | null | undefined): number | null {
  if (typeof speed !== "number" || !Number.isFinite(speed) || !(speed > 0)) return null;
  const rounded = Math.round(speed * 100) / 100;
  if (rounded === INITIAL_SLOW_SPEED || rounded === DEFAULT_NARRATION_SPEED) return null;
  return rounded;
}

/**
 * Speed sent to OmniVoice. Pace is `min(1, 160 / whole-sample wpm)`,
 * clamped to 0.75–1.0. The 10s window under-counts a fast speaker
 * (a 165 wpm cut still spoke at 177–205), and the whole sample is the
 * rate the model is copying. A slow sample stays at 1. A chosen speed,
 * when there is one, can slow that further. The 0.85 clone default is
 * not a chosen speed.
 */
export function omnivoiceSpeechSpeed(opts: {
  referenceWpm?: number | null;
  chosenSpeed?: number | null;
}): number {
  let speed = OMNIVOICE_SPEED_MAX;
  const wpm = opts.referenceWpm;
  if (typeof wpm === "number" && Number.isFinite(wpm) && wpm > 0) {
    speed = Math.min(speed, OMNIVOICE_PACE_TARGET_WPM / wpm);
  }
  const chosen = explicitOmniVoiceSpeed(opts.chosenSpeed);
  if (chosen != null) speed = Math.min(speed, chosen);
  speed = Math.min(OMNIVOICE_SPEED_MAX, Math.max(OMNIVOICE_SPEED_MIN, speed));
  return Math.round(speed * 100) / 100;
}
