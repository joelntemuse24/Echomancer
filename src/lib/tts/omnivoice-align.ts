/**
 * OmniVoice reference window and speech speed.
 *
 * The model sets its pace from how many words the reference transcript
 * has against how long the reference audio is. A guessed fraction of a
 * longer transcript makes the book faster than the sample. The window
 * here is the words whose timestamps sit inside the cut, and nothing else.
 */

import { DEFAULT_NARRATION_SPEED, INITIAL_SLOW_SPEED } from "@/lib/tts/narration-pace";
import {
  OMNIVOICE_PAUSE_KEEP_SEC,
  OMNIVOICE_REFERENCE_MAX_SEC,
  OMNIVOICE_REFERENCE_MIN_SEC,
} from "@/lib/tts/omnivoice-silence";
import type { PitchFrame } from "@/lib/tts/squeak-guard";

/** Output at speed 1 runs faster than the sample, so the target sits under the sample's own rate. */
export const OMNIVOICE_PACE_TARGET_WPM = 160;
export const OMNIVOICE_SPEED_MIN = 0.75;
export const OMNIVOICE_SPEED_MAX = 1;
/** The stretch of voiced audio a phrase ending is scored on. */
export const OMNIVOICE_TAIL_SEC = 0.15;

export type TimedWord = { word: string; start: number; end: number };

export type ReferenceWordWindow = {
  start: number;
  end: number;
  transcript: string;
  words: TimedWord[];
  /** Semitones the phrase endings fall under the speaker's normal pitch. Lower is cleaner. */
  score: number;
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

/** A word that ends this close to the cut still belongs in it. */
const WORD_END_SLACK_SEC = 0.02;
/**
 * A gap this long between two words is a phrase end. Whisper's token spacing
 * inside a phrase is well under this; a real breath or comma is over it.
 */
export const OMNIVOICE_PHRASE_GAP_SEC = 0.15;

function wordsInside(words: TimedWord[], start: number, seconds: number): TimedWord[] {
  const limit = start + seconds;
  const max = seconds + 0.05;
  let kept = words.filter((word) => word.end <= limit + WORD_END_SLACK_SEC);
  while (kept.length > 0 && kept[kept.length - 1]!.end - start > max) {
    kept = kept.slice(0, -1);
  }
  return kept;
}

/** `p` from 0 to 1, on an unsorted list. */
function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const at = Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))));
  return sorted[at]!;
}

/**
 * Phrase endings inside a window: a word followed by a gap of at least
 * {@link OMNIVOICE_PHRASE_GAP_SEC}, or the window's last word. Each carries
 * the mean pitch of the last {@link OMNIVOICE_TAIL_SEC} of voiced audio
 * before it, or null when no frame was tracked there.
 */
function phraseEndPitches(words: TimedWord[], pitches: PitchFrame[]): (number | null)[] {
  const tails: (number | null)[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    const next = words[i + 1];
    if (next && next.start - word.end < OMNIVOICE_PHRASE_GAP_SEC) continue;
    const from = word.end - OMNIVOICE_TAIL_SEC;
    const tail = pitches.filter((frame) => frame.timeSec >= from && frame.timeSec <= word.end);
    tails.push(tail.length ? tail.reduce((sum, frame) => sum + frame.hz, 0) / tail.length : null);
  }
  return tails;
}

/**
 * How far a window's phrase endings fall under the speaker's normal pitch,
 * in semitones. Zero means the endings hold the pitch the person speaks at;
 * a positive number is how much lower they drop (deep vocal fry at a
 * comma). The reference is the sample's 85th-percentile pitch, not the mean,
 * because a sample that is half creak would otherwise pull its own norm down
 * and hide the creak. Null when no ending or no pitch could be tracked.
 * There is no absolute hertz threshold.
 */
export function referenceWindowScore(
  window: Pick<ReferenceWordWindow, "words">,
  pitches: PitchFrame[]
): number | null {
  const voiced = phraseEndPitches(window.words, pitches).filter(
    (hz): hz is number => hz != null
  );
  if (voiced.length === 0 || pitches.length === 0) return null;
  const normal = percentile(pitches.map((frame) => frame.hz), 0.85);
  return voiced.reduce((sum, hz) => sum + 12 * Math.log2(normal / hz), 0) / voiced.length;
}

export type ReferenceWindowChoice = {
  /** Cleanest window, or null when nothing in the 3–10 s range qualified. */
  window: ReferenceWordWindow | null;
  /** Windows that were scored. 0 means no candidate had a readable ending. */
  candidates: number;
};

/**
 * One reference window from OmniVoice's documented 3–10 s range, picked for
 * clean phrase endings. Windows start and end on Whisper word boundaries,
 * end on a phrase end ({@link OMNIVOICE_PHRASE_GAP_SEC} of silence after the
 * last word, or the sample's last word), and never contain a pause longer
 * than `OMNIVOICE_PAUSE_KEEP_SEC`. Ties go to the longer window, because
 * that is more voice for the engine. Null when the words are empty.
 */
export function pickOmniVoiceReferenceWindow(
  words: TimedWord[],
  durationSec: number,
  pitches: PitchFrame[]
): ReferenceWindowChoice | null {
  const clean = cleanWords(words);
  if (clean.length === 0) return null;
  let candidates = 0;
  let best: ReferenceWordWindow | null = null;
  for (let i = 0; i < clean.length; i++) {
    const start = clean[i]!.start;
    for (let j = i; j < clean.length; j++) {
      const end = clean[j]!.end;
      const length = end - start;
      if (length < OMNIVOICE_REFERENCE_MIN_SEC) continue;
      if (length > OMNIVOICE_REFERENCE_MAX_SEC) break;
      // The sample's last word ends a phrase even with no pause after it.
      const next = clean[j + 1];
      if (next && next.start - end < OMNIVOICE_PHRASE_GAP_SEC) continue;
      const inside = clean.slice(i, j + 1);
      let longPause = false;
      for (let k = 0; k + 1 < inside.length && !longPause; k++) {
        longPause = inside[k + 1]!.start - inside[k]!.end > OMNIVOICE_PAUSE_KEEP_SEC;
      }
      if (longPause) continue;
      const window: ReferenceWordWindow = {
        start,
        end,
        transcript: inside.map((word) => word.word).join(" "),
        words: inside,
        score: 0,
      };
      const score = referenceWindowScore(window, pitches);
      if (score == null) continue;
      window.score = score;
      candidates += 1;
      if (
        !best ||
        score < best.score ||
        (score === best.score && window.end - window.start > best.end - best.start)
      ) {
        best = window;
      }
    }
  }
  return { window: best, candidates };
}

/**
 * Words that fit in about 10s, starting at the first word so a leading
 * silence is not part of the clip. Null when the audio is already short
 * enough to send whole, or when no word ends inside the window.
 */
export function referenceWindowForWords(
  words: TimedWord[],
  durationSec: number,
  targetSec: number = OMNIVOICE_REFERENCE_MAX_SEC
): ReferenceWordWindow | null {
  if (!(durationSec > OMNIVOICE_REFERENCE_MAX_SEC)) return null;
  const clean = cleanWords(words);
  if (clean.length === 0) return null;
  const start = clean[0]!.start;
  const kept = wordsInside(clean, start, targetSec);
  if (kept.length === 0) return null;
  const end = kept[kept.length - 1]!.end;
  if (!(end > start + 0.2)) return null;
  return {
    start,
    end,
    transcript: kept.map((word) => word.word).join(" "),
    words: kept,
    score: 0,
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
