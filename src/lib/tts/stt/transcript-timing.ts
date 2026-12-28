import { sentenceSpans } from "@/lib/player/read-along";
import type { WhisperWord } from "@/lib/tts/stt/local-whisper";

export type TranscriptTiming = {
  durationSeconds: number;
  /** Readable section UTF-16 offsets and local audio onsets. */
  cues: { start: number; seconds: number }[];
};

const MAX_TOKENS = 1_600;

function tokens(text: string) {
  return Array.from(text.matchAll(/[\p{L}\p{N}\p{M}]+(?:['’][\p{L}\p{N}\p{M}]+)*/gu), (match) => ({
    start: match.index,
    key: match[0].normalize("NFKD").toLowerCase().replace(/[\p{M}'’]/gu, ""),
  }));
}

/** Align ordered words, keeping only onsets anchored by an unambiguous exact match. */
export function alignTranscriptSentences(
  readable: string,
  words: WhisperWord[],
  durationSeconds: number
): TranscriptTiming["cues"] {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return [];
  const script = tokens(readable);
  const spoken = words.flatMap((word) => tokens(word.word).map((token, i) => ({
    key: token.key,
    // A Whisper entry can contain multiple tokens (e.g. a hyphenated word),
    // but only its first token has an independently measured onset.
    seconds: i === 0 ? word.start : NaN,
  })));
  const n = script.length;
  const m = spoken.length;
  if (!n || !m || n > MAX_TOKENS || m > MAX_TOKENS) return [];

  const width = m + 1;
  const at = (i: number, j: number) => i * width + j;
  const equal = (i: number, j: number) => script[i]!.key === spoken[j]!.key;
  const before = new Uint16Array((n + 1) * width);
  const after = new Uint16Array(before.length);
  for (let i = 0; i <= n; i++) before[at(i, 0)] = i;
  for (let j = 0; j <= m; j++) before[at(0, j)] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      before[at(i, j)] = Math.min(
        before[at(i - 1, j)]! + 1, before[at(i, j - 1)]! + 1,
        before[at(i - 1, j - 1)]! + (equal(i - 1, j - 1) ? 0 : 1)
      );
    }
  }
  const cost = before[at(n, m)]!;
  if (cost > Math.max(n, m) * 0.4) return [];
  for (let i = n; i >= 0; i--) after[at(i, m)] = n - i;
  for (let j = m; j >= 0; j--) after[at(n, j)] = m - j;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      after[at(i, j)] = Math.min(
        after[at(i + 1, j)]! + 1, after[at(i, j + 1)]! + 1,
        after[at(i + 1, j + 1)]! + (equal(i, j) ? 0 : 1)
      );
    }
  }

  const cues: TranscriptTiming["cues"] = [];
  // Require every optimal path to anchor the first token at the same word.
  // A dropped opener or a repeated line then falls back to estimated timing.
  let i = 0;
  for (const span of sentenceSpans(readable)) {
    while (i < n && script[i]!.start < span.start) i++;
    if (i === n || script[i]!.start >= span.end) continue;
    let match = -1;
    for (let j = 0; j <= m; j++) {
      const prefix = before[at(i, j)]!;
      if (prefix + 1 + after[at(i + 1, j)]! === cost ||
          (j < m && !equal(i, j) && prefix + 1 + after[at(i + 1, j + 1)]! === cost)) {
        match = -1;
        break;
      }
      if (j < m && equal(i, j) && prefix + after[at(i + 1, j + 1)]! === cost) {
        if (match !== -1) {
          match = -1;
          break;
        }
        match = j;
      }
    }
    if (match < 0) continue;

    // Check local context as well: one coincidental exact word is not an
    // onset in an otherwise mismatched sentence.
    let local = 1;
    while (local < 5 && i + local < n && script[i + local]!.start < span.end) local++;
    const contextCost = after[at(i + 1, match + 1)];
    let nearbyMatches = 1;
    for (let step = 1; step < local && match + step < m; step++) {
      if (equal(i + step, match + step) &&
          after[at(i + step, match + step)] === contextCost &&
          after[at(i + step + 1, match + step + 1)] === contextCost) nearbyMatches++;
      else break;
    }
    if (nearbyMatches < Math.min(local, 2) || (local === 1 && cost > 0)) continue;
    const seconds = Math.round(spoken[match]!.seconds * 1_000) / 1_000;
    if (!Number.isFinite(seconds) || seconds < 0 || seconds >= durationSeconds ||
        (cues.length && seconds <= cues[cues.length - 1]!.seconds)) continue;
    cues.push({ start: span.start, seconds });
  }
  return cues;
}
