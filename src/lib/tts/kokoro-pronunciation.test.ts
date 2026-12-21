import { describe, expect, it } from "vitest";
import {
  KOKORO_PRONUNCIATION_SUFFIX,
  kokoroCacheVariantWithDictionary,
} from "@/lib/tts/kokoro-pronunciation";

describe("kokoroCacheVariantWithDictionary", () => {
  it("leaves the lexicon suffix alone when the dictionary is empty", () => {
    expect(kokoroCacheVariantWithDictionary(`drew${KOKORO_PRONUNCIATION_SUFFIX}`)).toBe(
      `drew${KOKORO_PRONUNCIATION_SUFFIX}`
    );
  });

  it("appends the dictionary hash after the lexicon suffix", () => {
    expect(
      kokoroCacheVariantWithDictionary(`drew${KOKORO_PRONUNCIATION_SUFFIX}`, "-dictabc123def456")
    ).toBe(`drew${KOKORO_PRONUNCIATION_SUFFIX}-dictabc123def456`);
  });
});
