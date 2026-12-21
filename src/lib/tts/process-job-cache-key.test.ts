/**
 * The one cache key a take-home section is stored and looked up under.
 *
 * Two paths touch the same content-addressed entry: the clone lane prefetch
 * (which renders a batch ahead of the player) and the per-section path (which
 * masters, uploads, and publishes it). They used to build that key separately,
 * and the lane copy was wrong twice over: a fixed `normal` latency for section
 * 0, whose first take is rendered with `balanced`, and a fixed
 * `s2-pro-modal-v1` variant regardless of engine. Every prefetched section 0
 * was therefore a cache miss, so publishing the first audio paid for a second
 * GPU call — which is exactly the wall clock first light exists to remove.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { fishSpeedForRequest } from "@/lib/tts/narration-pace";
import { omnivoiceSectionCacheText } from "@/lib/tts/omnivoice-silence";
import {
  TAKEHOME_FIRST_SECTION_FISH_LATENCY,
  TAKEHOME_FISH_LATENCY,
  omnivoiceTakehomeSectionCacheKey,
  omnivoiceTakehomeSpeed,
  takehomeCacheLatency,
  takehomeCacheVariant,
  takehomeSectionCacheKey,
} from "@/lib/tts/process-job";
import { readSectionCache, sectionCacheKey, writeSectionCache } from "@/lib/tts/section-cache";

/** Modal configured: the default clone engine when the endpoint is set. */
function configureModalClone() {
  vi.stubEnv("MODAL_S2_TTS_URL", "https://acme--echomancer-s2-clone-synthesize-batch.modal.run");
  vi.stubEnv("CLONE_TTS_PROVIDER", "modal");
}

afterEach(() => {
  vi.unstubAllEnvs();
});

const base = {
  text: "A sentence.",
  voiceId: "clone-ref",
  model: "s2.1-pro-base",
  providerId: "fish",
  catalogVoiceId: "clone:96a74157-aaaa-4bbb-8ccc-ddddeeeeffff",
};

describe("takehomeCacheLatency", () => {
  it("gives section 0's first take the faster profile and every later take normal", () => {
    expect(takehomeCacheLatency(0, 0)).toBe(TAKEHOME_FIRST_SECTION_FISH_LATENCY);
    expect(takehomeCacheLatency(0, 1)).toBe(TAKEHOME_FISH_LATENCY);
    expect(takehomeCacheLatency(1, 0)).toBe(TAKEHOME_FISH_LATENCY);
    expect(takehomeCacheLatency(7)).toBe(TAKEHOME_FISH_LATENCY);
  });
});

describe("takehomeCacheVariant", () => {
  it("names the engine and the narration recipe the take came from", () => {
    configureModalClone();
    // The recipe is part of the identity: `s2-pro-modal-v1` was a literal, and
    // `job 75944dc9` was assembled from takes recorded under 300- and
    // 400-character-unit recipes that all hashed to it.
    expect(takehomeCacheVariant("fish", base.catalogVoiceId)).toMatch(
      /^s2-pro-modal-u\d+-m\d+-p[\d-]+-a[01]$/
    );
    // Drama 3 is gone, so no take may ever be stored under its variant: a take
    // from it is a different voice, and it was served as an S2 preview once.
    vi.stubEnv("CLONE_TTS_PROVIDER", "openrouter");
    expect(takehomeCacheVariant("fish", base.catalogVoiceId)).toBe("fish-plain-v1");
    vi.stubEnv("CLONE_TTS_PROVIDER", "modal");
    expect(takehomeCacheVariant("fish", "standard")).toBe("fish-plain-v1");
    expect(takehomeCacheVariant("paradee", "echomancer-andrew")).toBe(
      "paradee-paragraph-v1"
    );
    expect(takehomeCacheVariant("openrouter", "standard")).toBe("");
  });

  it("never produces a drama variant", () => {
    configureModalClone();
    for (const provider of ["fish", "paradee", "openrouter", "edge"]) {
      for (const id of [base.catalogVoiceId, "standard", null]) {
        expect(takehomeCacheVariant(provider, id)).not.toMatch(/drama/i);
      }
    }
  });
});

describe("takehomeSectionCacheKey", () => {
  it("matches the key the per-section path reads for section 0", () => {
    configureModalClone();
    // This is the regression: the lane prefetch and the per-section read must
    // produce byte-identical keys, or the first audio is paid for twice.
    // The variant is read from the helper, not typed: a literal here is what let
    // the engine/recipe identity drift unnoticed.
    const variant = takehomeCacheVariant("fish", base.catalogVoiceId);
    const viaHelper = takehomeSectionCacheKey({ ...base, index: 0 });
    const viaPerSectionPath = sectionCacheKey({
      text: base.text,
      voiceId: base.voiceId,
      model: base.model,
      latency: "balanced",
      speed: undefined,
      chunkLength: 300,
      variant,
    });
    expect(viaHelper).toBe(viaPerSectionPath);
  });

  it("keeps section 0's first take apart from its retake", () => {
    const first = takehomeSectionCacheKey({ ...base, index: 0, attempt: 0 });
    const retake = takehomeSectionCacheKey({ ...base, index: 0, attempt: 1 });
    expect(first).not.toBe(retake);
  });

  it("does not change with the index alone, so a moved section still hits", () => {
    // The key is a function of the text, not of the position: identical prose
    // in two places must not be rendered twice.
    const a = takehomeSectionCacheKey({ ...base, index: 3 });
    const b = takehomeSectionCacheKey({ ...base, index: 4 });
    expect(a).toBe(b);
  });

  it("changes with the speed a take was rendered at", () => {
    const slow = takehomeSectionCacheKey({ ...base, index: 1, speed: 0.85 });
    const normal = takehomeSectionCacheKey({ ...base, index: 1 });
    expect(slow).not.toBe(normal);
  });

  it("keeps a wave take as a publish hit when narrationSpeed is the stored 0.85", async () => {
    const spoken = "The harbor was quiet.";
    const fields = {
      text: spoken,
      voiceId: "clone-ref",
      model: "omnivoice",
      index: 0,
      catalogVoiceId: "clone:b4d8c66c",
      narrationSpeed: 0.85,
      referencePace: 1,
    };
    const wave = omnivoiceTakehomeSectionCacheKey(fields);
    const publish = omnivoiceTakehomeSectionCacheKey(fields);
    const audio = Buffer.from("wave-take-stored-default-speed");
    await writeSectionCache(wave, "mp3", audio, "audio/mpeg");
    expect((await readSectionCache(publish, "mp3"))?.equals(audio)).toBe(true);
    expect(omnivoiceTakehomeSpeed(0.85, 1)).toBe(1);
    const asFishDefault = takehomeSectionCacheKey({
      text: omnivoiceSectionCacheText(spoken),
      voiceId: fields.voiceId,
      model: fields.model,
      index: 0,
      speed: fishSpeedForRequest(0.85),
      providerId: "fish",
      catalogVoiceId: fields.catalogVoiceId,
      clonePin: "omnivoice",
    });
    expect(asFishDefault).not.toBe(wave);
    expect(await readSectionCache(asFishDefault, "mp3")).toBeNull();
  });

  it("keeps a wave take as a publish hit for an explicit user speed", async () => {
    const spoken = "The harbor was quiet.";
    const chosen = {
      text: spoken,
      voiceId: "clone-ref",
      model: "omnivoice",
      index: 1,
      catalogVoiceId: "clone:b4d8c66c",
      narrationSpeed: 0.8,
      referencePace: 1,
    };
    const wave = omnivoiceTakehomeSectionCacheKey(chosen);
    const publish = omnivoiceTakehomeSectionCacheKey(chosen);
    const audio = Buffer.from("wave-take-explicit-speed");
    await writeSectionCache(wave, "mp3", audio, "audio/mpeg");
    expect((await readSectionCache(publish, "mp3"))?.equals(audio)).toBe(true);
    expect(omnivoiceTakehomeSpeed(0.8, 1)).toBe(0.8);
    expect(wave).not.toBe(
      omnivoiceTakehomeSectionCacheKey({ ...chosen, narrationSpeed: 0.85 })
    );
    // A fast sample slows the pace below the chosen speed. Both sides use that min.
    const paced = {
      ...chosen,
      index: 2,
      narrationSpeed: 0.9,
      referencePace: 0.85,
    };
    const pacedWave = omnivoiceTakehomeSectionCacheKey(paced);
    const pacedAudio = Buffer.from("wave-take-paced-under-choice");
    await writeSectionCache(pacedWave, "mp3", pacedAudio, "audio/mpeg");
    expect(
      (await readSectionCache(omnivoiceTakehomeSectionCacheKey(paced), "mp3"))?.equals(pacedAudio)
    ).toBe(true);
    expect(omnivoiceTakehomeSpeed(0.9, 0.85)).toBe(0.85);
    const asChosenFish = takehomeSectionCacheKey({
      text: omnivoiceSectionCacheText(spoken),
      voiceId: paced.voiceId,
      model: paced.model,
      index: paced.index,
      speed: fishSpeedForRequest(0.9),
      providerId: "fish",
      catalogVoiceId: paced.catalogVoiceId,
      clonePin: "omnivoice",
    });
    expect(asChosenFish).not.toBe(pacedWave);
  });

  it("changes when the pronunciation dictionary hash changes", () => {
    const plain = takehomeSectionCacheKey({ ...base, index: 1 });
    const dictated = takehomeSectionCacheKey({ ...base, index: 1, dictSuffix: "-dictabc123def456" });
    expect(dictated).not.toBe(plain);
    expect(
      takehomeSectionCacheKey({ ...base, index: 1, dictSuffix: "-dictfff000111222" })
    ).not.toBe(dictated);
  });

  it("keeps a Drama 3 take out of the S2 entry", () => {
    configureModalClone();
    const modal = takehomeSectionCacheKey({ ...base, index: 1 });
    vi.stubEnv("CLONE_TTS_PROVIDER", "openrouter");
    const drama = takehomeSectionCacheKey({ ...base, index: 1 });
    expect(modal).not.toBe(drama);
  });
});
