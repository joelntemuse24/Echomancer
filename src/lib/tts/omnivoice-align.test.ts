import { describe, expect, it } from "vitest";
import { OMNIVOICE_REFERENCE_MAX_SEC } from "@/lib/tts/omnivoice-silence";
import {
  explicitOmniVoiceSpeed,
  omnivoiceSpeechSpeed,
  referenceWindowForWords,
  type TimedWord,
} from "@/lib/tts/omnivoice-align";
import {
  omnivoiceCacheVariant,
  omnivoicePieceRecipeId,
} from "@/lib/tts/providers/omnivoice-config";
import { takehomeSectionCacheKey } from "@/lib/tts/process-job";

const WORD_SEC = 0.35;
const WORD_GAP_SEC = 0.05;
const PAUSE_SEC = 0.8;

/**
 * Speech in sentences of the given word counts. The first word of a sentence
 * is capitalised; a sentence closes on its mark (none when the mark is
 * empty) and is followed by a pause. sampleEnd is the end of the file: the
 * last pause, or the last word when it has no pause.
 */
function speech(
  sentences: { words: number; mark?: string }[],
  opts: { startAt?: number; trailingPause?: boolean } = {}
): { words: TimedWord[]; sampleEnd: number } {
  const words: TimedWord[] = [];
  let at = opts.startAt ?? 0.4;
  let n = 0;
  for (const sentence of sentences) {
    for (let i = 0; i < sentence.words; i++) {
      n += 1;
      const last = i === sentence.words - 1;
      words.push({
        word: (i === 0 ? "W" : "w") + n + (last ? (sentence.mark ?? ".") : ""),
        start: at,
        end: at + WORD_SEC,
      });
      at += WORD_SEC + (last ? PAUSE_SEC : WORD_GAP_SEC);
    }
  }
  const lastEnd = words[words.length - 1]!.end;
  const sampleEnd = opts.trailingPause === false ? lastEnd : at;
  return { words, sampleEnd };
}

const sentence = (words: number, mark?: string) => ({ words, mark });

describe("OmniVoice reference window", () => {
  it("keeps exactly the words inside the cut, not a fraction of a longer transcript", () => {
    const { words } = speech([sentence(8), sentence(8), sentence(40)]);
    const window = referenceWindowForWords(words);
    expect(window).not.toBeNull();
    expect(window!.transcript.split(/\s+/)).toEqual(window!.words.map((word) => word.word));
    expect(window!.words[0]).toEqual(words[0]);
    // Lead-in padding reaches halfway into the silence before the first word.
    expect(window!.start).toBeLessThan(words[0]!.start);
    expect(window!.start).toBeGreaterThanOrEqual(0);
  });

  describe("by sample length", () => {
    it("5 s, one sentence: the whole sample, its pause half-kept", () => {
      const { words, sampleEnd } = speech([sentence(9)]);
      expect(sampleEnd).toBeLessThan(5);
      const window = referenceWindowForWords(words, { sampleEndSec: sampleEnd })!;
      expect(window.wholeSample).toBe(true);
      expect(window.transcript.split(/\s+/)).toHaveLength(9);
      expect(window.start).toBeLessThan(words[0]!.start);
      // Halfway into the trailing pause: past the last word, inside the file.
      expect(window.end).toBeGreaterThan(words[8]!.end);
      expect(window.end).toBeLessThan(sampleEnd);
    });

    it("5 s with no punctuation at all: no complete sentence, no window", () => {
      const { words, sampleEnd } = speech([sentence(9, "")]);
      expect(referenceWindowForWords(words, { sampleEndSec: sampleEnd })).toBeNull();
    });

    it("10 s ending mid-sentence: stops at the last sentence end and leaves the tail out", () => {
      const { words, sampleEnd } = speech([sentence(7), sentence(8), sentence(6, "")], {
        trailingPause: false,
      });
      expect(sampleEnd).toBeLessThan(OMNIVOICE_REFERENCE_MAX_SEC);
      const window = referenceWindowForWords(words, { sampleEndSec: sampleEnd })!;
      expect(window.wholeSample).toBe(false);
      expect(window.words).toHaveLength(15);
      expect(window.words[14]!.word.endsWith(".")).toBe(true);
      // Halfway into the speaker's pause after the sentence, never into the
      // next word.
      expect(window.end).toBeGreaterThan(words[14]!.end);
      expect(window.end).toBeLessThan(words[15]!.start);
    });

    it("10 s of three full sentences, the last one closing the file: all of it", () => {
      const { words, sampleEnd } = speech([sentence(6), sentence(6), sentence(6)]);
      const window = referenceWindowForWords(words, { sampleEndSec: sampleEnd })!;
      expect(window.wholeSample).toBe(true);
      expect(window.words).toHaveLength(18);
      expect(window.end).toBeLessThanOrEqual(sampleEnd);
      expect(window.end).toBeGreaterThan(words[17]!.end);
    });

    it("20 s: the last sentence end inside the ceiling", () => {
      const { words } = speech(Array.from({ length: 5 }, () => sentence(10)));
      const window = referenceWindowForWords(words)!;
      expect(window.words[window.words.length - 1]!.word.endsWith(".")).toBe(true);
      expect(window.words).toHaveLength(40);
      const last = window.words[window.words.length - 1]!;
      expect(last.end - words[0]!.start).toBeLessThanOrEqual(
        OMNIVOICE_REFERENCE_MAX_SEC + 0.05
      );
      // The next sentence would not have ended inside the ceiling.
      const nextEnd = words[window.words.length + 9]!.end;
      expect(nextEnd - words[0]!.start).toBeGreaterThan(OMNIVOICE_REFERENCE_MAX_SEC + 0.05);
      expect(window.wholeSample).toBe(false);
    });

    it("70 s: from the first word to a sentence end inside the ceiling, with its pause", () => {
      const { words, sampleEnd } = speech(Array.from({ length: 14 }, () => sentence(12)));
      expect(sampleEnd).toBeGreaterThan(60);
      const window = referenceWindowForWords(words, { sampleEndSec: sampleEnd })!;
      expect(window.start).toBeLessThan(words[0]!.start);
      expect(window.wholeSample).toBe(false);
      const last = window.words[window.words.length - 1]!;
      expect(last.word.endsWith(".")).toBe(true);
      expect(last.end - words[0]!.start).toBeLessThanOrEqual(OMNIVOICE_REFERENCE_MAX_SEC + 0.05);
      // The next sentence would not have ended inside the ceiling.
      const nextEnd = words[window.words.length + 11]!.end;
      expect(nextEnd - words[0]!.start).toBeGreaterThan(OMNIVOICE_REFERENCE_MAX_SEC + 0.05);
      expect(window.end).toBeGreaterThan(last.end);
      expect(window.end).toBeLessThan(words[window.words.length]!.start);
    });
  });

  describe("sentence starts", () => {
    // A lowercase fragment, then two capitalised sentences.
    const fragmentThenSentences: TimedWord[] = [
      { word: "and", start: 0.4, end: 0.7 },
      { word: "then", start: 0.75, end: 1.05 },
      { word: "it.", start: 1.1, end: 1.45 },
      { word: "Now", start: 2.25, end: 2.6 },
      { word: "we", start: 2.65, end: 2.95 },
      { word: "begin.", start: 3.0, end: 3.4 },
      { word: "More", start: 4.2, end: 4.55 },
      { word: "words", start: 4.6, end: 4.9 },
      { word: "follow.", start: 4.95, end: 5.3 },
    ];

    it("a sample starting mid-sentence starts at the next sentence, padded inside its silence", () => {
      const window = referenceWindowForWords(fragmentThenSentences, { ceilingSec: 2 })!;
      expect(window.startIndex).toBe(3);
      expect(window.transcript).toBe("Now we begin.");
      // Halfway between the fragment's last word and the kept first word:
      // past the fragment, never touching its audio.
      expect(window.start).toBeGreaterThan(fragmentThenSentences[2]!.end);
      expect(window.start).toBeLessThan(fragmentThenSentences[3]!.start);
      // Release padding stays inside the pause before the next sentence.
      expect(window.end).toBeGreaterThan(fragmentThenSentences[5]!.end);
      expect(window.end).toBeLessThan(fragmentThenSentences[6]!.start);
    });

    it("measured silence spans narrow the padding intervals", () => {
      const window = referenceWindowForWords(fragmentThenSentences, {
        ceilingSec: 2,
        silenceSpans: [
          { start: 1.9, end: 2.25 },
          { start: 3.4, end: 3.8 },
        ],
      })!;
      expect(window.start).toBeCloseTo((1.9 + 2.25) / 2, 6);
      // The end keeps at least half the measured pause after the last kept
      // word (3.4 to the next word at 4.2, less the 0.02 slack), even
      // though the silence span's own midpoint is earlier.
      expect(window.end).toBeCloseTo((3.4 + 4.18) / 2, 6);
      expect(window.end).toBeGreaterThan(3.4);
      expect(window.end).toBeLessThan(fragmentThenSentences[6]!.start);
    });

    it("keeps half the pause when the detected silence span ends early", () => {
      const window = referenceWindowForWords(fragmentThenSentences, {
        ceilingSec: 2,
        silenceSpans: [{ start: 3.4, end: 3.55 }],
      })!;
      expect(window.end).toBeCloseTo((3.4 + 4.18) / 2, 6);
    });

    it("ends inside measured silence when the final release runs long", () => {
      // Silence only starts at 3.9, well after the word timestamp ends at
      // 3.4: cutting at the pause midpoint (3.79) would clip the release
      // still sounding above the silence threshold.
      const window = referenceWindowForWords(fragmentThenSentences, {
        ceilingSec: 2,
        silenceSpans: [{ start: 3.9, end: 4.15 }],
      })!;
      expect(window.end).toBeCloseTo((3.9 + 4.15) / 2, 6);
      expect(window.end).toBeGreaterThan(3.9);
    });

    it("keeps half the terminal pause at the end of the file", () => {
      const { words, sampleEnd } = speech([sentence(9)]);
      const lastEnd = words[8]!.end;
      const window = referenceWindowForWords(words, {
        sampleEndSec: sampleEnd,
        silenceSpans: [{ start: lastEnd, end: lastEnd + 0.2 }],
      })!;
      expect(window.end).toBeCloseTo((lastEnd + sampleEnd) / 2, 6);
      expect(window.end).toBeGreaterThan(lastEnd);
      expect(window.end).toBeLessThan(sampleEnd);
    });

    it("a lowercase first word with no later sentence start has no window", () => {
      const words: TimedWord[] = [
        { word: "hello", start: 0.4, end: 0.7 },
        { word: "world.", start: 0.75, end: 1.1 },
      ];
      expect(referenceWindowForWords(words)).toBeNull();
    });

    it("a stored transcript capitalising the first word rescues ASR casing", () => {
      const words: TimedWord[] = [
        { word: "hello", start: 0.4, end: 0.7 },
        { word: "world.", start: 0.75, end: 1.1 },
      ];
      const window = referenceWindowForWords(words, { storedTranscript: "Hello world." })!;
      expect(window.startIndex).toBe(0);
      expect(window.transcript).toBe("hello world.");
    });

    it("a numeral can open the sample when silence precedes it", () => {
      const words: TimedWord[] = [
        { word: "183", start: 0.4, end: 0.7 },
        { word: "sailors", start: 0.75, end: 1.05 },
        { word: "sang.", start: 1.1, end: 1.45 },
      ];
      const window = referenceWindowForWords(words)!;
      expect(window.startIndex).toBe(0);
      expect(window.start).toBeLessThan(words[0]!.start);
    });

    it("when the first sentence overruns the ceiling, the next fitting sentence wins", () => {
      const { words } = speech([sentence(80), sentence(8)]);
      const window = referenceWindowForWords(words)!;
      expect(window.startIndex).toBe(80);
      expect(window.words).toHaveLength(8);
      expect(window.start).toBeGreaterThan(words[79]!.end);
      expect(window.start).toBeLessThan(words[80]!.start);
    });
  });

  describe("sentence shapes", () => {
    it("one sentence longer than the ceiling: no window", () => {
      const { words } = speech([sentence(80)]);
      expect(referenceWindowForWords(words)).toBeNull();
    });

    it("no punctuation in a long sample: no window", () => {
      const { words } = speech([sentence(30, ""), sentence(30, "")]);
      expect(referenceWindowForWords(words)).toBeNull();
    });

    it("a question mark, an exclamation and a closing quote each end a sentence", () => {
      for (const mark of ["?", "!", ".\u201d", "?)", ".\""]) {
        const { words } = speech([sentence(8, mark), sentence(50, "")]);
        const window = referenceWindowForWords(words)!;
        expect(window.words).toHaveLength(8);
        expect(window.words[7]!.word.endsWith(mark)).toBe(true);
      }
    });

    it("an ellipsis is not a sentence end: a sample cut off mid-word stops at the last real one", () => {
      for (const mark of ["...", "\u2026"]) {
        const { words, sampleEnd } = speech([sentence(8), sentence(3, mark)], { trailingPause: false });
        const window = referenceWindowForWords(words, { sampleEndSec: sampleEnd })!;
        expect(window.wholeSample).toBe(false);
        expect(window.words).toHaveLength(8);
        expect(window.end).toBeLessThanOrEqual(words[8]!.start);
      }
      const { words } = speech([sentence(3, "...")]);
      expect(referenceWindowForWords(words)).toBeNull();
    });

    it("a comma is not a sentence end", () => {
      const { words } = speech([sentence(8, ","), sentence(50, "")]);
      expect(referenceWindowForWords(words)).toBeNull();
    });

    it("a copy of the speech shifted in time cuts the same words", () => {
      const early = speech(Array.from({ length: 10 }, () => sentence(9)), { startAt: 0.3 });
      const late = speech(Array.from({ length: 10 }, () => sentence(9)), { startAt: 2.3 });
      const a = referenceWindowForWords(early.words)!;
      const b = referenceWindowForWords(late.words)!;
      expect(b.words.map((word) => word.word)).toEqual(a.words.map((word) => word.word));
    });
  });

  it("has no window when there are no usable words", () => {
    expect(referenceWindowForWords([])).toBeNull();
    expect(referenceWindowForWords([{ word: "  ", start: 0, end: 1 }])).toBeNull();
  });
});

describe("OmniVoice speech speed", () => {
  it("uses the clone's measured pace and ignores the 0.85 clone default", () => {
    expect(omnivoiceSpeechSpeed({ chosenSpeed: 0.85, referencePace: 1 })).toBe(1);
    expect(omnivoiceSpeechSpeed({ chosenSpeed: 0.85, referencePace: 0.92 })).toBe(0.92);
    expect(omnivoiceSpeechSpeed({ referencePace: 0.918 })).toBe(0.92);
    expect(omnivoiceSpeechSpeed({ referencePace: 0.5 })).toBe(0.75);
    // A clip slower than its sample is not sped up. The request range ends at 1.
    expect(omnivoiceSpeechSpeed({ referencePace: 1.08 })).toBe(1);
    expect(omnivoiceSpeechSpeed({ chosenSpeed: 0.9, referencePace: 1 })).toBe(0.9);
    // The measured pace and a chosen speed: the slower one.
    expect(omnivoiceSpeechSpeed({ chosenSpeed: 0.9, referencePace: 0.85 })).toBe(0.85);
    expect(omnivoiceSpeechSpeed({ chosenSpeed: 0.8, referencePace: 0.92 })).toBe(0.8);
    expect(omnivoiceSpeechSpeed({ chosenSpeed: 0.5, referencePace: 0.92 })).toBe(0.75);
    expect(omnivoiceSpeechSpeed({})).toBe(1);
    expect(omnivoiceSpeechSpeed({ referencePace: null })).toBe(1);
    expect(explicitOmniVoiceSpeed(0.85)).toBeNull();
    expect(explicitOmniVoiceSpeed(1)).toBeNull();
  });
});

describe("OmniVoice cache key", () => {
  const base = "omnivoice-fp16-step16-trim-ref7-pe-" + omnivoicePieceRecipeId();
  it("changes when the speed changes", () => {
    expect(omnivoiceCacheVariant(process.env)).toBe(base + "-spd1.00-fastMp3-edge55");
    expect(omnivoiceCacheVariant(process.env, omnivoiceSpeechSpeed({ referencePace: 1 }))).toBe(
      base + "-spd1.00-fastMp3-edge55"
    );
    expect(omnivoiceCacheVariant(process.env, omnivoiceSpeechSpeed({ referencePace: 0.918 }))).toBe(
      base + "-spd0.92-fastMp3-edge55"
    );
    expect(omnivoiceCacheVariant(process.env, 0.77)).toBe(base + "-spd0.77-fastMp3-edge55");
    const key = {
      text: "A sentence.",
      voiceId: "clone-ref",
      model: "s2.1-pro-base",
      index: 1,
      providerId: "fish",
      catalogVoiceId: "clone:abc",
      clonePin: "omnivoice" as const,
    };
    expect(takehomeSectionCacheKey({ ...key, speed: 1 })).not.toBe(
      takehomeSectionCacheKey({ ...key, speed: 0.79 })
    );
  });

  it("never replays a take from the earlier recipes", () => {
    const variant = omnivoiceCacheVariant(process.env);
    // A take from the comma-split / fade-to-zero join, or from the single
    // 172 s pass that lost coherence (Whisper match 0.013), is different
    // audio and must never answer this key. Nor may one paced from a wpm
    // target (-w160) or cut from the older reference windows (-ref6 or
    // earlier: word-ending and whole-sample cuts).
    expect(variant).toMatch(
      /^omnivoice-fp16-step16-trim-ref7-pe-p15-25j0\.1-t-spd1\.00-fastMp3-edge55$/
    );
    expect(variant).not.toContain("c1000");
    expect(variant).not.toContain("w160");
    expect(variant).not.toContain("-raw-");
    expect(variant).toContain(omnivoicePieceRecipeId());
  });
});
