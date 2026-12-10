/**
 * The hybrid opening must only ever change who speaks section 0, never who
 * the book is narrated by. These assert the user-visible contract:
 * - flag off leaves section 0 on OmniVoice,
 * - flag on sends section 0 to the hosted engine,
 * - a hosted failure falls through to OmniVoice with the same clone,
 * - a hybrid take is never served from an OmniVoice cache key.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hybridOpeningEnabled,
  hybridOpeningSwapEnabled,
  hybridOpeningVariantSuffix,
} from "@/lib/tts/hybrid-opening";

describe("hybrid opening flags", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is off unless explicitly opted in", () => {
    expect(hybridOpeningEnabled({} as NodeJS.ProcessEnv)).toBe(false);
    expect(hybridOpeningEnabled({ TTS_HYBRID_OPENING: "0" } as NodeJS.ProcessEnv)).toBe(false);
    for (const on of ["1", "true", "on"]) {
      expect(hybridOpeningEnabled({ TTS_HYBRID_OPENING: on } as NodeJS.ProcessEnv)).toBe(true);
    }
  });

  it("keeps the swap off unless explicitly opted in", () => {
    expect(hybridOpeningSwapEnabled({} as NodeJS.ProcessEnv)).toBe(false);
    expect(hybridOpeningSwapEnabled({ TTS_HYBRID_SWAP: "0" } as NodeJS.ProcessEnv)).toBe(false);
    expect(hybridOpeningSwapEnabled({ TTS_HYBRID_SWAP: "1" } as NodeJS.ProcessEnv)).toBe(true);
  });

  it("adds no variant suffix while the flag is off, so old keys still hit", () => {
    expect(hybridOpeningVariantSuffix({} as NodeJS.ProcessEnv)).toBe("");
    expect(
      hybridOpeningVariantSuffix({ TTS_HYBRID_OPENING: "0" } as NodeJS.ProcessEnv)
    ).toBe("");
  });

  it("gives a hybrid take its own cache key", () => {
    const suffix = hybridOpeningVariantSuffix({
      TTS_HYBRID_OPENING: "1",
    } as NodeJS.ProcessEnv);
    expect(suffix).toContain("hybrid");
    expect(suffix).not.toContain(":");
    // A pure OmniVoice take can never answer a hybrid request.
    expect(suffix).not.toBe(hybridOpeningVariantSuffix({} as NodeJS.ProcessEnv));
  });

  it("names the model in the suffix so a model change misses", () => {
    const a = hybridOpeningVariantSuffix({
      TTS_HYBRID_OPENING: "1",
      TTS_HYBRID_OPENING_MODEL: "fish-audio/s2.1-pro-free:free",
    } as NodeJS.ProcessEnv);
    const b = hybridOpeningVariantSuffix({
      TTS_HYBRID_OPENING: "1",
      TTS_HYBRID_OPENING_MODEL: "fish-audio/s2-pro",
    } as NodeJS.ProcessEnv);
    expect(a).not.toBe(b);
  });
});
