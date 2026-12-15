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
/** Bloom's creak spans the last 100–200 ms before a pause. */
export const OMNIVOICE_PHRASE_TAIL_SEC = 0.15;

export type TimedWord = { word: string; start: number; end: number };

export type ReferenceWordWindow = {
  start: number;
  end: number;
  transcript: string;
  words: TimedWord[];
  /** Semitone drop of the voiced endings under this window's median. Lower is cleaner. */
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

function wordsInside(words: TimedWord[], start: number, seconds: number): TimedWord[] {
  const limit = start + seconds;
  const max = seconds + 0.05;
  let kept = words.filter((word) => word.end <= limit + WORD_END_SLACK_SEC);
  while (kept.length > 0 && kept[kept.length - 1]!.end - start > max) {
    kept = kept.slice(0, -1);
  }
  return kept;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** A phrase ends at the last word, or where the next word sits past the creak span. */
function isPhraseEnd(word: TimedWord, next: TimedWord | undefined): boolean {
  return !next || next.start - word.end >= OMNIVOICE_PHRASE_TAIL_SEC;
}

type PhraseEnding = { kind: "voiced"; hz: number } | { kind: "creak" };

/**
 * Phrase endings inside a window. A voiced tail is its mean pitch. A tail
 * with speech energy and no pitch is creak. A silent tail is left out.
 */
function phraseEndings(
  words: TimedWord[],
  pitches: PitchFrame[],
  unvoicedSec: readonly number[]
): PhraseEnding[] {
  const endings: PhraseEnding[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (!isPhraseEnd(word, words[i + 1])) continue;
    const from = word.end - OMNIVOICE_PHRASE_TAIL_SEC;
    const tail = pitches.filter((frame) => frame.timeSec >= from && frame.timeSec <= word.end);
    if (tail.length > 0) {
      endings.push({
        kind: "voiced",
        hz: tail.reduce((sum, frame) => sum + frame.hz, 0) / tail.length,
      });
      continue;
    }
    if (unvoicedSec.some((time) => time >= from && time <= word.end)) endings.push({ kind: "creak" });
  }
  return endings;
}

export type ReferenceEndingScore = {
  /** Mean semitone drop of the voiced endings below this window's median. */
  drop: number;
  /** Endings with energy and no pitch. Any of these is worse than a voiced drop. */
  creaks: number;
};

/**
 * How far a window's phrase endings fall under that window's own median
 * pitch, in semitones. Zero means the endings hold the pitch inside the
 * window. A positive number is how much lower the voiced endings drop.
 * An ending YIN rejected despite speech energy counts as creak, which is
 * worse than any voiced drop. A silent ending is skipped. Null when every
 * ending was silent.
 */
export function referenceWindowScore(
  window: Pick<ReferenceWordWindow, "words">,
  pitches: PitchFrame[],
  unvoicedSec: readonly number[] = []
): ReferenceEndingScore | null {
  const endings = phraseEndings(window.words, pitches, unvoicedSec);
  if (endings.length === 0) return null;
  const creaks = endings.filter((ending) => ending.kind === "creak").length;
  const voiced = endings.filter(
    (ending): ending is { kind: "voiced"; hz: number } => ending.kind === "voiced"
  );
  if (voiced.length === 0) return { drop: 0, creaks };
  const start = window.words[0]!.start;
  const end = window.words[window.words.length - 1]!.end;
  const inWindow = pitches.filter((frame) => frame.timeSec >= start && frame.timeSec <= end);
  const pool = inWindow.length > 0 ? inWindow.map((frame) => frame.hz) : voiced.map((ending) => ending.hz);
  const normal = median(pool);
  const drop =
    voiced.reduce((sum, ending) => sum + 12 * Math.log2(normal / ending.hz), 0) / voiced.length;
  return { drop, creaks };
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
 * end on a phrase end (a gap of at least {@link OMNIVOICE_PHRASE_TAIL_SEC},
 * or the sample's last word), and never contain a pause longer than
 * `OMNIVOICE_PAUSE_KEEP_SEC`.
 * A creaky ending loses to every voiced one. Ties go to the longer window.
 * Null when the words are empty.
 */
export function pickOmniVoiceReferenceWindow(
  words: TimedWord[],
  pitches: PitchFrame[],
  unvoicedSec: readonly number[] = []
): ReferenceWindowChoice | null {
  const clean = cleanWords(words);
  if (clean.length === 0) return null;
  let candidates = 0;
  let best: ReferenceWordWindow | null = null;
  let bestCreaks = 0;
  for (let i = 0; i < clean.length; i++) {
    const start = clean[i]!.start;
    for (let j = i; j < clean.length; j++) {
      const end = clean[j]!.end;
      const length = end - start;
      if (length < OMNIVOICE_REFERENCE_MIN_SEC) continue;
      if (length > OMNIVOICE_REFERENCE_MAX_SEC) break;
      const next = clean[j + 1];
      if (next && !isPhraseEnd(clean[j]!, next)) continue;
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
      const score = referenceWindowScore(window, pitches, unvoicedSec);
      if (score == null) continue;
      // A drop is a cost, never a credit. With signed drops a window whose
      // endings *rise* scores negative and beats every longer, flatter one —
      // over 120-200 candidates that picks a 3-5 s emphatic, high-pitched
      // fragment, and the model copies its pace and brightness (a 57.7 s
      // sample produced a 3.06 s window, log score -8.57). Flooring at 0
      // makes a flat ending the best available and leaves the tie to length.
      window.score = Math.max(0, score.drop);
      candidates += 1;
      const longer = window.end - window.start > (best ? best.end - best.start : 0);
      const drop = window.score;
      if (
        !best ||
        score.creaks < bestCreaks ||
        (score.creaks === bestCreaks && drop < best.score) ||
        (score.creaks === bestCreaks && drop === best.score && longer)
      ) {
        best = window;
        bestCreaks = score.creaks;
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
