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
 * Speech in sentences of the given word counts. A sentence closes on its mark
 * (none when the mark is empty) and is followed by a pause. sampleEnd is the
 * end of the file: the last pause, or the last word when it has no pause.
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
        word: "w" + n + (last ? (sentence.mark ?? ".") : ""),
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
const span = (window: { start: number; end: number }) => window.end - window.start;

describe("OmniVoice reference window", () => {
  it("keeps exactly the words inside the cut, not a fraction of a longer transcript", () => {
    const { words } = speech([sentence(8), sentence(8), sentence(40)]);
    const window = referenceWindowForWords(words);
    expect(window).not.toBeNull();
    expect(window!.transcript.split(/\s+/)).toEqual(window!.words.map((word) => word.word));
    expect(window!.words[0]).toEqual(words[0]);
    expect(window!.start).toBe(words[0]!.start);
  });

  describe("by sample length", () => {
    it("5 s, one sentence: the whole sample, its pause included", () => {
      const { words, sampleEnd } = speech([sentence(9)]);
      expect(sampleEnd).toBeLessThan(5);
      const window = referenceWindowForWords(words, { sampleEndSec: sampleEnd })!;
      expect(window.endsOn).toBe("sentence");
      expect(window.wholeSample).toBe(true);
      expect(window.transcript.split(/\s+/)).toHaveLength(9);
      expect(window.start).toBe(words[0]!.start);
      expect(window.end).toBe(sampleEnd);
    });

    it("5 s with no punctuation at all: the last word, and the tail of the file", () => {
      const { words, sampleEnd } = speech([sentence(9, "")]);
      const window = referenceWindowForWords(words, { sampleEndSec: sampleEnd })!;
      expect(window.endsOn).toBe("word");
      expect(window.wholeSample).toBe(true);
      expect(window.transcript.split(/\s+/)).toHaveLength(9);
      expect(window.end).toBe(sampleEnd);
      // Without a file end it stops on the last word.
      expect(referenceWindowForWords(words)!.end).toBe(words[8]!.end);
    });

    it("10 s ending mid-sentence: stops at the last sentence end and leaves the tail out", () => {
      const { words, sampleEnd } = speech([sentence(7), sentence(8), sentence(6, "")], {
        trailingPause: false,
      });
      expect(sampleEnd).toBeLessThan(OMNIVOICE_REFERENCE_MAX_SEC);
      const window = referenceWindowForWords(words, { sampleEndSec: sampleEnd })!;
      expect(window.endsOn).toBe("sentence");
      expect(window.wholeSample).toBe(false);
      expect(window.words).toHaveLength(15);
      expect(window.words[14]!.word.endsWith(".")).toBe(true);
      // The speaker's pause after the sentence, and not a hair of the next word.
      expect(window.end).toBeGreaterThan(words[14]!.end + PAUSE_SEC - 0.1);
      expect(window.end).toBeLessThanOrEqual(words[15]!.start);
    });

    it("10 s of three full sentences, the last one closing the file: all of it", () => {
      const { words, sampleEnd } = speech([sentence(6), sentence(6), sentence(6)]);
      const window = referenceWindowForWords(words, { sampleEndSec: sampleEnd })!;
      expect(window.wholeSample).toBe(true);
      expect(window.words).toHaveLength(18);
      expect(window.end).toBe(sampleEnd);
    });

    it("20 s: the last sentence end inside the ceiling, not the last word that fits", () => {
      const { words } = speech(Array.from({ length: 5 }, () => sentence(10)));
      const window = referenceWindowForWords(words)!;
      expect(window.endsOn).toBe("sentence");
      expect(window.words[window.words.length - 1]!.word.endsWith(".")).toBe(true);
      const lastFit = words.filter((word) => word.end - words[0]!.start <= OMNIVOICE_REFERENCE_MAX_SEC);
      expect(lastFit.length).toBeGreaterThan(window.words.length - 1);
      expect(window.words[window.words.length - 1]!.end - window.start).toBeLessThanOrEqual(
        OMNIVOICE_REFERENCE_MAX_SEC + 0.05
      );
      expect(window.wholeSample).toBe(false);
    });

    it("70 s: from the first word to a sentence end inside the ceiling, with its pause", () => {
      const { words, sampleEnd } = speech(Array.from({ length: 14 }, () => sentence(12)));
      expect(sampleEnd).toBeGreaterThan(60);
      const window = referenceWindowForWords(words, { sampleEndSec: sampleEnd })!;
      expect(window.start).toBe(words[0]!.start);
      expect(window.endsOn).toBe("sentence");
      expect(window.wholeSample).toBe(false);
      const last = window.words[window.words.length - 1]!;
      expect(last.word.endsWith(".")).toBe(true);
      expect(last.end - window.start).toBeLessThanOrEqual(OMNIVOICE_REFERENCE_MAX_SEC + 0.05);
      // The next sentence would not have ended inside the ceiling.
      const nextEnd = words[window.words.length + 11]!.end;
      expect(nextEnd - window.start).toBeGreaterThan(OMNIVOICE_REFERENCE_MAX_SEC + 0.05);
      expect(window.end).toBeGreaterThan(last.end + PAUSE_SEC - 0.1);
      expect(window.end).toBeLessThanOrEqual(words[window.words.length]!.start);
      expect(span(window)).toBeLessThan(OMNIVOICE_REFERENCE_MAX_SEC + PAUSE_SEC + 0.05);
    });
  });

  describe("sentence shapes", () => {
    it("one sentence longer than the ceiling: the last word that fits, and its pause", () => {
      const { words } = speech([sentence(80)]);
      const window = referenceWindowForWords(words)!;
      expect(window.endsOn).toBe("word");
      expect(window.wholeSample).toBe(false);
      const last = window.words[window.words.length - 1]!;
      expect(last.end - window.start).toBeLessThanOrEqual(OMNIVOICE_REFERENCE_MAX_SEC + 0.05);
      const next = words[window.words.length]!;
      expect(next.end - window.start).toBeGreaterThan(OMNIVOICE_REFERENCE_MAX_SEC + 0.05);
      // In running speech the pause after the word is the gap before the next.
      expect(window.end).toBeGreaterThanOrEqual(last.end);
      expect(window.end).toBeLessThanOrEqual(next.start);
    });

    it("no punctuation in a long sample: the last word that fits", () => {
      const { words } = speech([sentence(30, ""), sentence(30, "")]);
      const window = referenceWindowForWords(words)!;
      expect(window.endsOn).toBe("word");
      expect(window.transcript).not.toMatch(/[.?!]/);
      expect(window.words.length).toBeLessThan(words.length);
    });

    it("a question mark, an exclamation and a closing quote each end a sentence", () => {
      for (const mark of ["?", "!", ".\u201d", "?)", ".\""]) {
        const { words } = speech([sentence(8, mark), sentence(50, "")]);
        const window = referenceWindowForWords(words)!;
        expect(window.endsOn).toBe("sentence");
        expect(window.words).toHaveLength(8);
      }
    });

    it("an ellipsis is not a sentence end: a sample cut off mid-word stops at the last real one", () => {
      for (const mark of ["...", "\u2026"]) {
        const { words, sampleEnd } = speech([sentence(8), sentence(3, mark)], { trailingPause: false });
        const window = referenceWindowForWords(words, { sampleEndSec: sampleEnd })!;
        expect(window.endsOn).toBe("sentence");
        expect(window.wholeSample).toBe(false);
        expect(window.words).toHaveLength(8);
        expect(window.end).toBeLessThanOrEqual(words[8]!.start);
      }
      const { words } = speech([sentence(3, "...")]);
      expect(referenceWindowForWords(words)!.endsOn).toBe("word");
    });

    it("a comma is not a sentence end", () => {
      const { words } = speech([sentence(8, ","), sentence(50, "")]);
      expect(referenceWindowForWords(words)!.endsOn).toBe("word");
    });

    it("a copy of the speech shifted in time cuts the same words", () => {
      const early = speech(Array.from({ length: 10 }, () => sentence(9)), { startAt: 0.3 });
      const late = speech(Array.from({ length: 10 }, () => sentence(9)), { startAt: 12.3 });
      const a = referenceWindowForWords(early.words)!;
      const b = referenceWindowForWords(late.words)!;
      expect(b.words.map((word) => word.word)).toEqual(a.words.map((word) => word.word));
      expect(span(b)).toBeCloseTo(span(a), 6);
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
  const base = "omnivoice-fp16-step16-trim-ref6-pe-" + omnivoicePieceRecipeId();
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
    // target (-w160) or cut from the older reference windows (-ref4).
    expect(variant).toMatch(
      /^omnivoice-fp16-step16-trim-ref6-pe-p15-25j0\.1-t-spd1\.00-fastMp3-edge55$/
    );
    expect(variant).not.toContain("c1000");
    expect(variant).not.toContain("w160");
    expect(variant).not.toContain("-raw-");
    expect(variant).toContain(omnivoicePieceRecipeId());
  });
});
