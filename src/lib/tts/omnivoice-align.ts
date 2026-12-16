/**
 * OmniVoice reference window and speech pace.
 *
 * The model sets its pace from how many words the reference transcript has
 * against how long the reference audio is. The window here is the words whose
 * timestamps sit inside the cut, and nothing else. It starts at the first
 * word and ends where a sentence ends, with the speaker's own pause after it,
 * so the model hears that a sentence finishes and what the stop sounds like.
 * Nothing in it depends on how long the sample is.
 */

import { DEFAULT_NARRATION_SPEED, INITIAL_SLOW_SPEED } from "@/lib/tts/narration-pace";
import { OMNIVOICE_REFERENCE_MAX_SEC } from "@/lib/tts/omnivoice-silence";

export const OMNIVOICE_SPEED_MIN = 0.75;
export const OMNIVOICE_SPEED_MAX = 1;
export type TimedWord = { word: string; start: number; end: number };

export type ReferenceWordWindow = {
  start: number;
  end: number;
  transcript: string;
  words: TimedWord[];
  /** How the cut ends: on a sentence end, or on the last word that fit. */
  endsOn: "sentence" | "word";
  /**
   * The window holds every word of the sample, so the clip is the whole
   * sample's own pace and there is nothing to compare it with.
   */
  wholeSample: boolean;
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
 * A word that closes a sentence: . ? or !, with any closing quote or bracket
 * after it. An ellipsis does not. Whisper writes "word..." for speech that is
 * cut off or trails away, so a sample that stops mid-word would otherwise end
 * on a clipped syllable and be taken for a finished sentence.
 */
const SENTENCE_END = /(?<![.\u2026])[.?!]["'\u201d\u2019)\]]*$/;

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
 * The reference window: from the first word, so a leading silence is not part
 * of the clip, to the last sentence end (. ? !) among the words that end within
 * the ceiling ({@link OMNIVOICE_REFERENCE_MAX_SEC}) of that start, plus the
 * speaker's pause up to the next word. When no sentence ends inside the
 * ceiling the cut is the last word that fits, with the pause after it. The
 * pause stops a hair before the next word so its first sound is not in the
 * clip. A sample with no word after the cut keeps its tail up to `sampleEndSec`.
 *
 * A sample shorter than the ceiling is cut the same way, at its last sentence
 * end; it is the whole sample when nothing follows that end. Null when no word
 * ends inside the window.
 */
export function referenceWindowForWords(
  words: TimedWord[],
  opts: { sampleEndSec?: number | null; ceilingSec?: number } = {}
): ReferenceWordWindow | null {
  const clean = cleanWords(words);
  if (clean.length === 0) return null;
  const start = clean[0]!.start;
  const inside = wordsInside(clean, start, opts.ceilingSec ?? OMNIVOICE_REFERENCE_MAX_SEC);
  if (inside.length === 0) return null;
  let last = inside.length - 1;
  let endsOn: ReferenceWordWindow["endsOn"] = "word";
  for (let i = inside.length - 1; i >= 0; i--) {
    if (SENTENCE_END.test(inside[i]!.word)) {
      last = i;
      endsOn = "sentence";
      break;
    }
  }
  const kept = inside.slice(0, last + 1);
  const lastWord = kept[kept.length - 1]!;
  const next = clean[kept.length];
  let end = lastWord.end;
  if (next) {
    end = Math.max(end, next.start - WORD_END_SLACK_SEC);
  } else if (typeof opts.sampleEndSec === "number" && opts.sampleEndSec > end) {
    end = opts.sampleEndSec;
  }
  if (!(end > start + 0.2)) return null;
  return {
    start,
    end,
    transcript: kept.map((word) => word.word).join(" "),
    words: kept,
    endsOn,
    wholeSample: next === undefined,
  };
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
 * Speed sent to OmniVoice. The clone's pace is the model's own ratio of the
 * reference clip to its whole sample (`omnivoice-pace.ts`), measured once
 * when the reference is built. A chosen speed, when there is one, can slow it
 * further. The 0.85 clone default is not a chosen speed. The request range
 * 0.75–1.0 bounds the result, and only ever slows, as it does for any speed.
 */
export function omnivoiceSpeechSpeed(opts: {
  referencePace?: number | null;
  chosenSpeed?: number | null;
}): number {
  let speed = OMNIVOICE_SPEED_MAX;
  const pace = opts.referencePace;
  if (typeof pace === "number" && Number.isFinite(pace) && pace > 0) {
    speed = Math.min(speed, pace);
  }
  const chosen = explicitOmniVoiceSpeed(opts.chosenSpeed);
  if (chosen != null) speed = Math.min(speed, chosen);
  speed = Math.min(OMNIVOICE_SPEED_MAX, Math.max(OMNIVOICE_SPEED_MIN, speed));
  return Math.round(speed * 100) / 100;
}
