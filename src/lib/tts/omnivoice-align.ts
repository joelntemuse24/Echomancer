/**
 * OmniVoice reference window and speech pace.
 *
 * The model sets its pace from how many words the reference transcript has
 * against how long the reference audio is. The window here is one or more
 * complete sentences: it starts at a sentence start and ends at a sentence
 * end (. ? ! with closing quotes/brackets; an ellipsis is not a sentence
 * end), and the transcript is exactly the words inside the cut. Nothing in
 * it depends on how long the sample is. When no complete sentence span fits
 * the ceiling there is no window at all — the caller rejects the clip
 * rather than cutting mid-sentence.
 *
 * Padding: the clip does not start or stop flush at a word timestamp. Each
 * boundary extends halfway into the measured silence next to it — the gap
 * to the neighbouring word (bounded a hair before that word by
 * `WORD_END_SLACK_SEC`), narrowed to the silence span measured at
 * `SILENCE_DB` when spans are supplied. Halfway is a share of the
 * measured gap, never a fixed number of seconds: the previous or next
 * sentence keeps the other half of its pause, so no audio from a
 * neighbouring word can enter the clip, and the speaker's own terminal
 * pause after the final sentence is retained (its first half).
 *
 * The end boundary is the later of two midpoints: half the measured pause
 * after the last kept word (word end to the next word, or to the end of
 * the file), and half the measured silence overlapping that pause. The
 * pause half alone guarantees the clip keeps at least half the speaker's
 * natural pause even when the detected silence span is short or ends
 * early (a breath above `SILENCE_DB` splits it); the silence half alone
 * guarantees the cut lands after the final word's release has decayed
 * into measured silence even when that release runs long past the word
 * timestamp. Either way the end stays at or after the last word's end and
 * at or before the next word (less the slack) or the end of the file.
 */

import { DEFAULT_NARRATION_SPEED, INITIAL_SLOW_SPEED } from "@/lib/tts/narration-pace";
import {
  OMNIVOICE_EDGE_LEAD_SEC,
  OMNIVOICE_REFERENCE_MAX_SEC,
  type SilenceSpan,
} from "@/lib/tts/omnivoice-silence";

export const OMNIVOICE_SPEED_MIN = 0.75;
export const OMNIVOICE_SPEED_MAX = 1;
export type TimedWord = { word: string; start: number; end: number };

export type ReferenceWordWindow = {
  /** Clip start: padded into the silence before the first kept word. */
  start: number;
  /** Clip end: padded into the silence after the last kept word. */
  end: number;
  transcript: string;
  words: TimedWord[];
  /**
   * The window holds every word of the sample, so the clip is the whole
   * sample's own pace and there is nothing to compare it with.
   */
  wholeSample: boolean;
  /** Index of the first kept word in the cleaned word list. */
  startIndex: number;
  /** Index of the last kept word in the cleaned word list. */
  endIndex: number;
};

export type ReferenceWindowOpts = {
  sampleEndSec?: number | null;
  ceilingSec?: number;
  /**
   * Whole-sample silence spans measured at SILENCE_DB (see
   * `silenceSpansFromDetectLog`). They narrow the padding intervals and
   * evidence a leading silence before the first word.
   */
  silenceSpans?: SilenceSpan[];
  /**
   * The transcript stored with the clone, if any. Used only as evidence
   * that the sample's first word begins a sentence (see below).
   */
  storedTranscript?: string;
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

function firstAlpha(word: string): string | null {
  return word.match(/\p{L}/u)?.[0] ?? null;
}

function isUpperAlpha(ch: string): boolean {
  return ch.toUpperCase() === ch && ch.toLowerCase() !== ch;
}

function isLowerAlpha(ch: string): boolean {
  return ch.toLowerCase() === ch && ch.toUpperCase() !== ch;
}

function normalizedToken(word: string): string {
  return word
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/[^\p{L}\p{N}]+$/u, "")
    .toLowerCase();
}

/**
 * Evidence that the first timed word is a sentence start, from the stored
 * transcript: it begins with a capitalised form of that word. The timed
 * words come from ASR casing, which occasionally lowercases a true start;
 * the stored transcript is the other record of how the sample begins.
 */
function storedTranscriptCapitalisesFirst(firstWord: string, stored?: string): boolean {
  const text = stored?.trim();
  if (!text) return false;
  const token = text.split(/\s+/)[0]!;
  const alpha = firstAlpha(token);
  if (!alpha || !isUpperAlpha(alpha)) return false;
  const normalized = normalizedToken(token);
  return normalized.length > 0 && normalized === normalizedToken(firstWord);
}

/**
 * Evidence of a leading silence before the first word. With measured
 * spans, a span at SILENCE_DB running up to the word (at least the edge
 * lead kept for section takes) counts. Without spans, the gap from the
 * file origin (0) to the first word is the available evidence.
 */
function hasLeadingSilence(first: TimedWord, spans?: SilenceSpan[]): boolean {
  if (spans) {
    return spans.some(
      (span) =>
        span.start <= first.start &&
        span.end >= first.start - WORD_END_SLACK_SEC &&
        span.end - span.start >= OMNIVOICE_EDGE_LEAD_SEC
    );
  }
  return first.start >= OMNIVOICE_EDGE_LEAD_SEC;
}

/**
 * Whether the sample's first word begins a sentence. Sentence starts after
 * the first word are proven by the preceding sentence-ending word; the
 * first word has no predecessor, so it needs evidence of its own:
 *
 * - a capitalised first letter is how a sentence start is written, so that
 *   alone accepts it;
 * - a lowercase first letter is a continuation (the sample was cropped
 *   mid-sentence) unless the stored transcript capitalises that same word
 *   at its start, which rescues ASR that lowercased a true start;
 * - a word with no letter at all (a numeral can open a sentence) carries
 *   no lowercase evidence, so it needs a leading silence before it, a
 *   stored transcript that capitalises its form, or both.
 *
 * A capitalised proper noun cropped mid-sentence is the known false
 * positive of the first rule; there is no stronger signal in timestamps.
 */
function firstWordBeginsSentence(first: TimedWord, opts: ReferenceWindowOpts): boolean {
  const alpha = firstAlpha(first.word);
  if (alpha && isUpperAlpha(alpha)) return true;
  if (alpha && isLowerAlpha(alpha)) {
    return storedTranscriptCapitalisesFirst(first.word, opts.storedTranscript);
  }
  return (
    hasLeadingSilence(first, opts.silenceSpans) ||
    storedTranscriptCapitalisesFirst(first.word, opts.storedTranscript)
  );
}

/**
 * The reference window: whole sentences only.
 *
 * Candidate starts are the first word (when {@link firstWordBeginsSentence}
 * accepts it) and every word after a sentence-ending word. Candidates are
 * tried in order — the first sentence start in the sample is preferred —
 * and for a candidate the chosen end is the last sentence end whose word
 * ends within the ceiling ({@link OMNIVOICE_REFERENCE_MAX_SEC}) of the
 * candidate's first word, so the span is as long a reference as the ceiling
 * allows. A candidate whose first sentence alone overruns the ceiling
 * yields to the next candidate. Null when no candidate has a sentence end
 * inside the ceiling, which is the caller's cue to reject the clip.
 *
 * `start`/`end` are padded halfway into the neighbouring measured silence
 * (see the file header). The ceiling measures the spoken span, as before;
 * the speaker's pause after the final sentence is kept beyond it at half
 * its measured length.
 */
export function referenceWindowForWords(
  words: TimedWord[],
  opts: ReferenceWindowOpts = {}
): ReferenceWordWindow | null {
  const clean = cleanWords(words);
  if (clean.length === 0) return null;
  const ceilingSec = opts.ceilingSec ?? OMNIVOICE_REFERENCE_MAX_SEC;
  // Existing tolerance: a sentence whose last word ends a hair past the
  // ceiling still counts as inside it.
  const ceilingLimit = ceilingSec + 0.05;

  const sentenceEnds: number[] = [];
  for (let i = 0; i < clean.length; i++) {
    if (SENTENCE_END.test(clean[i]!.word)) sentenceEnds.push(i);
  }
  if (sentenceEnds.length === 0) return null;

  const starts: number[] = [];
  if (firstWordBeginsSentence(clean[0]!, opts)) starts.push(0);
  for (const end of sentenceEnds) {
    if (end + 1 < clean.length) starts.push(end + 1);
  }

  let startIndex = -1;
  let endIndex = -1;
  for (const start of starts) {
    const first = clean[start]!;
    let chosenEnd = -1;
    for (const end of sentenceEnds) {
      if (end < start) continue;
      if (clean[end]!.end - first.start <= ceilingLimit) chosenEnd = end;
    }
    if (chosenEnd >= start) {
      startIndex = start;
      endIndex = chosenEnd;
      break;
    }
  }
  if (startIndex < 0) return null;

  const spans = opts.silenceSpans;
  const measuredInterval = (lo: number, hi: number): [number, number] => {
    if (!spans || spans.length === 0) return [lo, hi];
    let bestLo = lo;
    let bestHi = hi;
    let bestOverlap = 0;
    for (const span of spans) {
      const overlapLo = Math.max(lo, span.start);
      const overlapHi = Math.min(hi, span.end);
      if (overlapHi - overlapLo > bestOverlap) {
        bestOverlap = overlapHi - overlapLo;
        bestLo = overlapLo;
        bestHi = overlapHi;
      }
    }
    return bestOverlap > 0 ? [bestLo, bestHi] : [lo, hi];
  };

  const firstWord = clean[startIndex]!;
  const leadLo = Math.max(0, startIndex > 0 ? clean[startIndex - 1]!.end + WORD_END_SLACK_SEC : 0);
  const leadHi = firstWord.start;
  let start = firstWord.start;
  if (leadHi > leadLo) {
    const [lo, hi] = measuredInterval(leadLo, leadHi);
    start = (lo + hi) / 2;
  }

  const kept = clean.slice(startIndex, endIndex + 1);
  const lastWord = kept[kept.length - 1]!;
  const next = clean[endIndex + 1];
  let tailHi = next
    ? next.start - WORD_END_SLACK_SEC
    : typeof opts.sampleEndSec === "number"
      ? opts.sampleEndSec
      : lastWord.end;
  if (typeof opts.sampleEndSec === "number" && opts.sampleEndSec > 0) {
    tailHi = Math.min(tailHi, opts.sampleEndSec);
  }
  let end = lastWord.end;
  if (tailHi > lastWord.end) {
    // Later of the pause midpoint and the measured-silence midpoint (see
    // the file header). Without spans the two are the same interval.
    const pauseMid = (lastWord.end + tailHi) / 2;
    const [lo, hi] = measuredInterval(lastWord.end, tailHi);
    end = Math.max(pauseMid, (lo + hi) / 2);
  }

  if (!(end > start + 0.2)) return null;
  return {
    start,
    end,
    transcript: kept.map((word) => word.word).join(" "),
    words: kept,
    wholeSample: startIndex === 0 && endIndex === clean.length - 1,
    startIndex,
    endIndex,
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
