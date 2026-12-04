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

export const OMNIVOICE_PACE_TARGET_WPM = 165;
export const OMNIVOICE_SPEED_MIN = 0.75;
export const OMNIVOICE_SPEED_MAX = 1;
/** A word that ends this close to the 10s mark still belongs in the cut. */
const WORD_END_SLACK_SEC = 0.02;
/** The encoded clip stays at or under this. The slack above is 0.02s. */
const WINDOW_MAX_SEC = OMNIVOICE_REFERENCE_TARGET_SEC + 0.05;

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

/**
 * Words that fit in about 10s, starting at the first word so a leading
 * silence is not part of the clip. Null when the audio is already short
 * enough to send whole, or when no word ends inside the window.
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
  const limit = start + targetSec;
  let kept = clean.filter((word) => word.end <= limit + WORD_END_SLACK_SEC);
  while (kept.length > 0 && kept[kept.length - 1]!.end - start > WINDOW_MAX_SEC) {
    kept = kept.slice(0, -1);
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

/** Words per minute of a clip. Null when there is nothing to measure. */
export function measuredWpm(transcript: string, durationSec: number): number | null {
  const words = transcript.trim().split(/\s+/).filter(Boolean).length;
  if (words === 0 || !(durationSec > 0.2)) return null;
  return Math.round((words / durationSec) * 60 * 10) / 10;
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
 * Speed sent to OmniVoice. Pace is `min(1, 165 / reference wpm)`,
 * clamped to 0.75–1.0, so a slow sample is left alone and a fast one
 * is only slowed. A chosen speed, when there is one, can slow that
 * further. The 0.85 clone default is not a chosen speed.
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
