/**
 * A hybrid opening is a different take on the same sentence. It must not be
 * replayed from an OmniVoice cache key, and an OmniVoice take must not be
 * replayed for a hybrid request. The flag is part of the cache identity.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { takehomeCacheVariant } from "@/lib/tts/process-job";

describe("hybrid opening cache identity", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is byte-identical to the old key while the flag is off", () => {
    vi.stubEnv("TTS_HYBRID_OPENING", "");
    const off = takehomeCacheVariant("fish", "clone:abc", "omnivoice", 1);
    vi.stubEnv("TTS_HYBRID_OPENING", "0");
    const stillOff = takehomeCacheVariant("fish", "clone:abc", "omnivoice", 1);
    expect(stillOff).toBe(off);
    expect(off).not.toContain("hybrid");
  });

  it("gives the hybrid take a different key from the pure OmniVoice take", () => {
    vi.stubEnv("TTS_HYBRID_OPENING", "");
    const pure = takehomeCacheVariant("fish", "clone:abc", "omnivoice", 1);
    vi.stubEnv("TTS_HYBRID_OPENING", "1");
    const hybrid = takehomeCacheVariant("fish", "clone:abc", "omnivoice", 1);
    expect(hybrid).not.toBe(pure);
    expect(hybrid).toContain("hybrid");
  });

  it("changes the key when the hosted model changes", () => {
    vi.stubEnv("TTS_HYBRID_OPENING", "1");
    vi.stubEnv("TTS_HYBRID_OPENING_MODEL", "fish-audio/s2.1-pro-free:free");
    const a = takehomeCacheVariant("fish", "clone:abc", "omnivoice", 1);
    vi.stubEnv("TTS_HYBRID_OPENING_MODEL", "fish-audio/s2-pro");
    const b = takehomeCacheVariant("fish", "clone:abc", "omnivoice", 1);
    expect(a).not.toBe(b);
  });

  it("does not touch the S2 or stock paths", () => {
    vi.stubEnv("TTS_HYBRID_OPENING", "");
    const s2Off = takehomeCacheVariant("fish", "clone:abc", "modal", 1);
    const stockOff = takehomeCacheVariant("fish", "drew", null, 1);
    vi.stubEnv("TTS_HYBRID_OPENING", "1");
    expect(takehomeCacheVariant("fish", "clone:abc", "modal", 1)).toBe(s2Off);
    expect(takehomeCacheVariant("fish", "drew", null, 1)).toBe(stockOff);
  });
});
