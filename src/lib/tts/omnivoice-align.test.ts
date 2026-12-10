import { describe, expect, it } from "vitest";
import {
  explicitOmniVoiceSpeed,
  measuredWpm,
  omnivoiceSpeechSpeed,
  referenceWindowForWords,
  wholeSampleWpm,
  type TimedWord,
} from "@/lib/tts/omnivoice-align";
import { omnivoiceCacheVariant } from "@/lib/tts/providers/omnivoice-config";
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
    const later = wordsThrough(8, 11, 0.2).map((word, i) => ({ ...word, word: `late${i + 1}` }));
    const window = referenceWindowForWords([...spoken, ...later], 16);
    expect(window).not.toBeNull();
    expect(window!.transcript.split(/\s+/)).toEqual(spoken.map((word) => word.word));
    expect(window!.end - window!.start).toBeLessThanOrEqual(10.05);
    expect(window!.start).toBe(0.4);
  });

  it("does not cut a sample that is already at or under the clip maximum", () => {
    const timed = wordsThrough(12, 0.1, 0.4);
    expect(referenceWindowForWords(timed, 10)).toBeNull();
    expect(referenceWindowForWords(timed, 4)).toBeNull();
    expect(referenceWindowForWords(timed, 10.1)).not.toBeNull();
  });

  it("cuts to the clip maximum, with no widening past it", () => {
    const sparse = wordsThrough(4, 0.2, 2);
    const more = wordsThrough(12, 10.2, 0.35).map((word, i) => ({ ...word, word: `more${i + 1}` }));
    const window = referenceWindowForWords([...sparse, ...more], 20);
    expect(window).not.toBeNull();
    expect(window!.end - window!.start).toBeLessThanOrEqual(10.05);
    // The cut stops at the last word that fits, not at a 15 s widening.
    expect(window!.transcript.split(/\s+/)).toHaveLength(4);
  });

  it("keeps a whole short sample's words", () => {
    const few = wordsThrough(8, 0.3, 1.2);
    expect(referenceWindowForWords(few, 10)).toBeNull();
    const window = referenceWindowForWords(few, 20);
    expect(window!.end - window!.start).toBeLessThanOrEqual(10.05);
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
  it("changes when the speed changes", () => {
    expect(omnivoiceCacheVariant(process.env)).toBe("omnivoice-fp16-step16-raw-ref10-w160-spd1.00");
    expect(omnivoiceCacheVariant(process.env, omnivoiceSpeechSpeed({ referenceWpm: 136 }))).toBe(
      "omnivoice-fp16-step16-raw-ref10-w160-spd1.00"
    );
    expect(omnivoiceCacheVariant(process.env, omnivoiceSpeechSpeed({ referenceWpm: 189 }))).toBe(
      "omnivoice-fp16-step16-raw-ref10-w160-spd0.85"
    );
    expect(omnivoiceCacheVariant(process.env, 0.77)).toBe(
      "omnivoice-fp16-step16-raw-ref10-w160-spd0.77"
    );
    const base = {
      text: "A sentence.",
      voiceId: "clone-ref",
      model: "s2.1-pro-base",
      index: 1,
      providerId: "fish",
      catalogVoiceId: "clone:abc",
      clonePin: "omnivoice" as const,
    };
    expect(takehomeSectionCacheKey({ ...base, speed: 1 })).not.toBe(
      takehomeSectionCacheKey({ ...base, speed: 0.79 })
    );
  });
});
