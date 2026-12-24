import { describe, expect, it } from "vitest";
import {
  narrationSpeedStaysPut,
  takehomeSectionCacheKey,
  takehomeSynthSpeed,
} from "@/lib/tts/process-job";
import { fishSpeedForRequest } from "@/lib/tts/narration-pace";

describe("Kokoro pace stays off the Fish recalibrator", () => {
  it("keeps Arthur, Walter, Esther, and Drew from being recalibrated", () => {
    for (const providerId of ["arthur", "sowell", "heart", "drew"]) {
      expect(narrationSpeedStaysPut(null, providerId)).toBe(true);
    }
    expect(narrationSpeedStaysPut(null, "fish")).toBe(false);
    expect(narrationSpeedStaysPut("omnivoice", "fish")).toBe(true);
    expect(narrationSpeedStaysPut(null, "paradee")).toBe(true);
  });

  it("sends Kokoro natural pace 1.0 and honors an explicit override", () => {
    for (const providerId of ["arthur", "sowell", "heart", "drew"]) {
      expect(
        takehomeSynthSpeed({
          clonePin: null,
          providerId,
          narrationSpeed: 1,
        })
      ).toBe(1);
      expect(
        takehomeSynthSpeed({
          clonePin: null,
          providerId,
          narrationSpeed: 0.9,
        })
      ).toBe(0.9);
    }
    expect(
      takehomeSynthSpeed({
        clonePin: null,
        providerId: "arthur",
        narrationSpeed: 1,
        studioSpeed: 1.2,
      })
    ).toBe(1.2);
    expect(
      takehomeSynthSpeed({
        clonePin: null,
        providerId: "drew",
        narrationSpeed: 1,
        studioSpeed: 1.2,
      })
    ).toBe(1);
  });

  it("leaves Fish on the existing prosody speed", () => {
    expect(
      takehomeSynthSpeed({
        clonePin: null,
        providerId: "fish",
        narrationSpeed: 1,
      })
    ).toBe(fishSpeedForRequest(1));
    expect(
      takehomeSynthSpeed({
        clonePin: null,
        providerId: "fish",
        narrationSpeed: 0.85,
      })
    ).toBe(0.85);
  });

  it("does not key a 1.0 Kokoro take as a slowed Fish take", () => {
    const base = {
      text: "The harbor was quiet after the rain.",
      voiceId: "arthur",
      model: "kokoro/arthur",
      index: 104,
      providerId: "arthur",
      catalogVoiceId: "arthur",
    };
    const natural = takehomeSectionCacheKey({
      ...base,
      speed: takehomeSynthSpeed({
        clonePin: null,
        providerId: "arthur",
        narrationSpeed: 1,
      }),
    });
    const slowed = takehomeSectionCacheKey({ ...base, speed: 0.75 });
    const unset = takehomeSectionCacheKey(base);
    expect(natural).toBe(unset);
    expect(natural).not.toBe(slowed);
  });
});
