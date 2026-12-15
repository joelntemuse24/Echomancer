import { describe, expect, it } from "vitest";
import {
  explicitOmniVoiceSpeed,
  measuredWpm,
  omnivoiceSpeechSpeed,
  pickOmniVoiceReferenceWindow,
  referenceWindowForWords,
  wholeSampleWpm,
  type TimedWord,
} from "@/lib/tts/omnivoice-align";
import { trackPitchTrack, type PitchFrame } from "@/lib/tts/squeak-guard";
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

  it("prefers endings that hold the window's own median over a dip", () => {
    const clean = phrase(0.2, 10, 0.4, "clean");
    const dipped = phrase(clean[clean.length - 1]!.end + 0.8, 12, 0.4, "dip");
    const picked = pickOmniVoiceReferenceWindow(
      [...clean, ...dipped],
      [...fill(clean, 110), ...fill(dipped, 110, 80)]
    );
    expect(picked?.window?.words[0]?.word).toBe("clean1");
    expect(picked!.window!.score).toBeLessThan(1);
  });

  it("prefers a flat low window over a higher one whose ending dips", () => {
    const low = phrase(0.2, 10, 0.4, "low");
    const high = phrase(low[low.length - 1]!.end + 0.8, 12, 0.4, "high");
    const picked = pickOmniVoiceReferenceWindow(
      [...low, ...high],
      [...fill(low, 70), ...fill(high, 140, 120)]
    );
    expect(picked?.window?.words[0]?.word).toBe("low1");
  });

  it("prefers a long flat window over a short one whose ending rises", () => {
    // The regression this floors the score for. A rising ending used to score
    // negative and beat a longer, flatter window, so with 120-200 candidates a
    // 57.7 s sample yielded a 3.06 s emphatic fragment (log score -8.57) and
    // the book copied that fragment's pace and brightness.
    const rising = phrase(0.2, 8, 0.4, "rise"); // ~3.04 s
    const flat = phrase(rising[rising.length - 1]!.end + 0.8, 20, 0.45, "flat"); // ~8.55 s
    expect(rising[rising.length - 1]!.end - rising[0]!.start).toBeLessThan(3.6);
    expect(flat[flat.length - 1]!.end - flat[0]!.start).toBeGreaterThan(8.5);

    const picked = pickOmniVoiceReferenceWindow(
      [...rising, ...flat],
      [...fill(rising, 110, 200), ...fill(flat, 110, 110)]
    );
    expect(picked?.window?.words[0]?.word).toBe("flat1");
    // A rise is a cost of zero, never a credit.
    expect(picked!.window!.score).toBe(0);
  });

  it("rejects a window whose phrase ending is energetic and unpitched", () => {
    const clean = phrase(0.2, 10, 0.4, "clean");
    const creak = phrase(clean[clean.length - 1]!.end + 0.8, 12, 0.4, "creak");
    const end = creak[creak.length - 1]!.end;
    const sr = 16_000;
    const pcm = new Float32Array(Math.ceil((end + 0.15) * sr));
    const rand = mulberry32(1);
    const creakStart = creak[0]!.start;
    for (let i = 0; i < pcm.length; i++) {
      const t = i / sr;
      const noisy = t > end - 0.2 && t <= end;
      const voiced = (t >= clean[0]!.start && t <= clean[clean.length - 1]!.end) || (t >= creakStart && t <= end - 0.2);
      pcm[i] = noisy ? (rand() * 2 - 1) * 0.4 : voiced ? Math.sin((2 * Math.PI * 140 * i) / sr) * 0.4 : 0;
    }
    const track = trackPitchTrack(pcm, sr);
    expect(track.unvoicedSec.some((time) => time >= end - 0.15 && time <= end)).toBe(true);
    expect(track.voiced.some((frame) => frame.timeSec >= end - 0.15 && frame.timeSec <= end)).toBe(false);
    const picked = pickOmniVoiceReferenceWindow([...clean, ...creak], track.voiced, track.unvoicedSec);
    expect(picked?.window?.words[0]?.word).toBe("clean1");
  });
});

function phrase(start: number, count: number, step: number, label: string): TimedWord[] {
  return Array.from({ length: count }, (_, i) => ({
    word: `${label}${i + 1}`,
    start: start + i * step,
    end: start + i * step + step * 0.7,
  }));
}

function fill(words: TimedWord[], hz: number, tailHz = hz): PitchFrame[] {
  const frames: PitchFrame[] = [];
  const last = words[words.length - 1]!;
  for (const word of words) {
    const tailFrom = word === last ? word.end - 0.15 : word.end;
    for (let t = word.start; t <= word.end; t += 0.02) {
      frames.push({ timeSec: Number(t.toFixed(3)), hz: t + 1e-9 >= tailFrom ? tailHz : hz });
    }
  }
  return frames;
}

function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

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
  const base = `omnivoice-fp16-step16-raw-ref3-w160-${omnivoicePieceRecipeId()}`;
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
      /^omnivoice-fp16-step16-raw-ref3-w160-p15-25j0\.1-t-spd1\.00$/
    );
    expect(variant).not.toContain("c1000");
    // The previous shape had the gate where the piece recipe now sits.
    expect(variant).not.toMatch(/w160-c\d+-spd/);
    expect(variant).toContain(omnivoicePieceRecipeId());
  });
});
