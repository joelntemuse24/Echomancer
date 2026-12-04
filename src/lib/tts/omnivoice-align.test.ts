import { describe, expect, it } from "vitest";
import {
  measuredWpm,
  omnivoiceSpeechSpeed,
  referenceWindowForWords,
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

  it("does not cut a reference of 10.5s or less", () => {
    const timed = wordsThrough(12, 0.1, 0.4);
    expect(referenceWindowForWords(timed, 10.5)).toBeNull();
    expect(referenceWindowForWords(timed, 4)).toBeNull();
    expect(referenceWindowForWords(timed, 10.6)).not.toBeNull();
  });
});

describe("OmniVoice speech speed", () => {
  it("sends the saved speed and only slows a fast reference", () => {
    expect(omnivoiceSpeechSpeed({ narrationSpeed: 0.85, referenceWpm: 189 })).toBe(0.85);
    expect(omnivoiceSpeechSpeed({ narrationSpeed: 1, referenceWpm: 209 })).toBe(0.79);
    expect(omnivoiceSpeechSpeed({ narrationSpeed: 0.5, referenceWpm: 189 })).toBe(0.75);
    expect(omnivoiceSpeechSpeed({ narrationSpeed: 1.2, referenceWpm: 140 })).toBe(1);
    expect(omnivoiceSpeechSpeed({ narrationSpeed: 1, referenceWpm: 165 })).toBe(1);
    expect(omnivoiceSpeechSpeed({ referenceWpm: 140 })).toBe(1);
  });

  it("measures words per minute from the clip that is sent", () => {
    expect(measuredWpm("one two three four", 2)).toBe(120);
    expect(measuredWpm("", 10)).toBeNull();
  });
});

describe("OmniVoice cache key", () => {
  it("changes when the speed changes", () => {
    expect(omnivoiceCacheVariant(process.env)).toBe("omnivoice-fp16-step16-raw-ref10-spd1.00");
    expect(omnivoiceCacheVariant(process.env, 0.79)).toBe(
      "omnivoice-fp16-step16-raw-ref10-spd0.79"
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
