import { describe, expect, it } from "vitest";
import { OMNIVOICE_REFERENCE_MAX_SEC } from "@/lib/tts/omnivoice-silence";
import {
  explicitOmniVoiceSpeed,
  measuredWpm,
  omnivoiceSpeechSpeed,
  referenceWindowForWords,
  wholeSampleWpm,
  type TimedWord,
} from "@/lib/tts/omnivoice-align";
import {
  omnivoiceCacheVariant,
  omnivoicePieceRecipeId,
} from "@/lib/tts/providers/omnivoice-config";
import { takehomeSectionCacheKey } from "@/lib/tts/process-job";

function wordsThrough(count: number, from: number, step: number): TimedWord[] {
  return Array.from({ length: count }, (_, i) => ({
    word: `w${i + 1}`,
    start: from + i * step,
    end: from + i * step + step * 0.8,
  }));
}

describe("OmniVoice reference window", () => {
  it("keeps exactly the words inside the cut, not a fraction of a longer transcript", () => {
    const spoken = wordsThrough(26, 0.4, 0.3);
    const later = wordsThrough(8, 30, 0.2).map((word, i) => ({ ...word, word: `late${i + 1}` }));
    const window = referenceWindowForWords([...spoken, ...later]);
    expect(window).not.toBeNull();
    expect(window!.transcript.split(/\s+/)).toEqual(spoken.map((word) => word.word));
    expect(window!.start).toBe(0.4);
  });

  it("runs from the first word to the last word that ends within 20 s", () => {
    const timed = wordsThrough(80, 1.5, 0.5);
    const window = referenceWindowForWords(timed);
    expect(window).not.toBeNull();
    expect(window!.start).toBe(1.5);
    expect(window!.end - window!.start).toBeLessThanOrEqual(OMNIVOICE_REFERENCE_MAX_SEC + 0.05);
    // The next word would end past the ceiling; the cut is on a word boundary.
    const last = window!.words[window!.words.length - 1]!;
    expect(window!.end).toBe(last.end);
    const next = timed[window!.words.length]!;
    expect(next.end - window!.start).toBeGreaterThan(OMNIVOICE_REFERENCE_MAX_SEC + 0.05);
  });

  it("keeps all of a sample under the ceiling, minus the silence at both ends", () => {
    const few = wordsThrough(8, 0.3, 1.2);
    const window = referenceWindowForWords(few);
    expect(window!.transcript.split(/\s+/)).toHaveLength(8);
    expect(window!.start).toBe(0.3);
    expect(window!.end).toBe(few[few.length - 1]!.end);
  });

  it("cuts to the ceiling, with no widening past it", () => {
    const sparse = wordsThrough(4, 0.2, 2);
    const more = wordsThrough(12, 20.2, 0.35).map((word, i) => ({ ...word, word: `more${i + 1}` }));
    const window = referenceWindowForWords([...sparse, ...more]);
    expect(window).not.toBeNull();
    expect(window!.transcript.split(/\s+/)).toHaveLength(4);
  });

  it("has no window when there are no usable words", () => {
    expect(referenceWindowForWords([])).toBeNull();
  });
});

describe("OmniVoice speech speed", () => {
  it("uses the reference pace and ignores the 0.85 clone default", () => {
    expect(omnivoiceSpeechSpeed({ chosenSpeed: 0.85, referenceWpm: 87 })).toBe(1);
    expect(omnivoiceSpeechSpeed({ chosenSpeed: 0.85, referenceWpm: 136 })).toBe(1);
    expect(omnivoiceSpeechSpeed({ chosenSpeed: 0.85, referenceWpm: 189 })).toBe(0.85);
    expect(omnivoiceSpeechSpeed({ referenceWpm: 209 })).toBe(0.77);
    expect(omnivoiceSpeechSpeed({ referenceWpm: 230 })).toBe(0.75);
    expect(omnivoiceSpeechSpeed({ chosenSpeed: 1, referenceWpm: 140 })).toBe(1);
    expect(omnivoiceSpeechSpeed({ referenceWpm: 165 })).toBe(0.97);
    expect(omnivoiceSpeechSpeed({ referenceWpm: 160 })).toBe(1);
    expect(omnivoiceSpeechSpeed({ referenceWpm: 140 })).toBe(1);
    expect(omnivoiceSpeechSpeed({ chosenSpeed: 0.9, referenceWpm: 189 })).toBe(0.85);
    expect(omnivoiceSpeechSpeed({})).toBe(1);
    expect(explicitOmniVoiceSpeed(0.85)).toBeNull();
    expect(explicitOmniVoiceSpeed(1)).toBeNull();
    expect(omnivoiceSpeechSpeed({ chosenSpeed: 0.9, referenceWpm: 87 })).toBe(0.9);
    expect(omnivoiceSpeechSpeed({ chosenSpeed: 0.9, referenceWpm: 209 })).toBe(0.77);
    expect(omnivoiceSpeechSpeed({ chosenSpeed: 0.5, referenceWpm: 189 })).toBe(0.75);
  });

  it("measures words per minute from the clip that is sent", () => {
    expect(measuredWpm("one two three four", 2)).toBe(120);
    expect(measuredWpm("", 10)).toBeNull();
    const words = wordsThrough(20, 1, 0.5);
    expect(wholeSampleWpm(words, 70)).toBe(measuredWpm(words.map((word) => word.word).join(" "), words[19]!.end - words[0]!.start));
  });
});

describe("OmniVoice cache key", () => {
  const base = `omnivoice-fp16-step16-raw-ref4-w160-${omnivoicePieceRecipeId()}`;
  it("changes when the speed changes", () => {
    expect(omnivoiceCacheVariant(process.env)).toBe(`${base}-spd1.00`);
    expect(omnivoiceCacheVariant(process.env, omnivoiceSpeechSpeed({ referenceWpm: 136 }))).toBe(
      `${base}-spd1.00`
    );
    expect(omnivoiceCacheVariant(process.env, omnivoiceSpeechSpeed({ referenceWpm: 189 }))).toBe(
      `${base}-spd0.85`
    );
    expect(omnivoiceCacheVariant(process.env, 0.77)).toBe(`${base}-spd0.77`);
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

  it("never replays a take from the broken recipes", () => {
    const variant = omnivoiceCacheVariant(process.env);
    // A take from the comma-split / fade-to-zero join, or from the single
    // 172 s pass that lost coherence (Whisper match 0.013), is different
    // audio and must never answer this key.
    expect(variant).toMatch(
      /^omnivoice-fp16-step16-raw-ref4-w160-p15-25j0\.1-t-spd1\.00$/
    );
    expect(variant).not.toContain("c1000");
    // The previous shape had the gate where the piece recipe now sits.
    expect(variant).not.toMatch(/w160-c\d+-spd/);
    expect(variant).toContain(omnivoicePieceRecipeId());
  });
});
