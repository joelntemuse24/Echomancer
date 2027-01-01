import { sentenceSpans } from "../player/sentence-spans";
import { KOKORO_CPU_REQUEST_MAX_CHARS, OMNIVOICE_SECTION_CHARS_MIN } from "../tts/section-size";

// Both ends of the protocol need identical boundaries before voice resolution.
const sharedLimit = Math.min(KOKORO_CPU_REQUEST_MAX_CHARS, OMNIVOICE_SECTION_CHARS_MIN);

type Span = { start: number; end: number };

/** Slice the original string with these half-open UTF-16 offsets. Never normalize first. */
export function readerPieceSpans(text: string): Span[] {
  const pieces: Span[] = [];
  for (const sentence of sentenceSpans(text)) {
    splitSpan(text, sentence, sharedLimit, pieces);
  }
  return pieces;
}

/** A pronunciation or number expansion may outgrow even a short source span. */
export function splitReaderSpeech(text: string, limit: number): string[] {
  const pieces: Span[] = [];
  splitSpan(text, { start: 0, end: text.length }, limit, pieces);
  return pieces.map(({ start, end }) => text.slice(start, end));
}

function splitSpan(text: string, span: Span, limit: number, pieces: Span[]) {
  if (!Number.isInteger(limit) || limit < 2) throw new RangeError("Invalid speech limit");
  let start = span.start;
  while (start < span.end) {
    while (start < span.end && /\s/.test(text[start]!)) start++;
    if (start === span.end) break;
    let end = Math.min(start + limit, span.end);
    if (end < span.end) {
      let word = end;
      while (word > start && !/\s/.test(text[word]!)) word--;
      if (word > start) end = word;
      else if (/[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
    }
    while (end > start && /\s/.test(text[end - 1]!)) end--;
    pieces.push({ start, end });
    start = end;
  }
}
