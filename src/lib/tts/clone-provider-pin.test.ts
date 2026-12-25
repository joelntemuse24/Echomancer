import { describe, expect, it } from "vitest";
import {
  effectiveClonePin,
  resolveCloneProviderPin,
} from "@/lib/tts/clone-provider-pin";

const OMNI_ID = "omni:96a74157-aaaa-4bbb-8ccc-ddddeeeeffff";
const FISH_ID = "real-fish-account-ref";

function env(partial: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return { ...partial } as NodeJS.ProcessEnv;
}

describe("clone provider pin for a local omni: clone", () => {
  it("never returns fish when OmniVoice is unset", () => {
    expect(
      resolveCloneProviderPin({
        env: env({ CLONE_TTS_PROVIDER: "" }),
        providerVoiceId: OMNI_ID,
      })
    ).toBe("omnivoice");
    expect(
      resolveCloneProviderPin({
        env: env({}),
        providerVoiceId: OMNI_ID,
      })
    ).not.toBe("fish");
  });

  it("never returns fish when CLONE_TTS_PROVIDER is fish or openrouter", () => {
    for (const value of ["fish", "openrouter"]) {
      expect(
        resolveCloneProviderPin({
          env: env({ CLONE_TTS_PROVIDER: value }),
          providerVoiceId: OMNI_ID,
        })
      ).toBe("omnivoice");
    }
  });

  it("keeps a local clone on OmniVoice even if the stored pin says fish", () => {
    expect(
      effectiveClonePin("fish", {
        env: env({ CLONE_TTS_PROVIDER: "fish" }),
        providerVoiceId: OMNI_ID,
      })
    ).toBe("omnivoice");
    expect(
      effectiveClonePin("drama3", {
        env: env({}),
        providerVoiceId: OMNI_ID,
      })
    ).toBe("omnivoice");
  });

  it("still returns fish for a leftover Fish-id clone when OmniVoice is unset", () => {
    expect(
      resolveCloneProviderPin({
        env: env({}),
        providerVoiceId: FISH_ID,
      })
    ).toBe("fish");
    expect(
      resolveCloneProviderPin({
        env: env({ CLONE_TTS_PROVIDER: "fish" }),
        providerVoiceId: FISH_ID,
      })
    ).toBe("fish");
    expect(
      resolveCloneProviderPin({
        env: env({ CLONE_TTS_PROVIDER: "openrouter" }),
        providerVoiceId: FISH_ID,
      })
    ).toBe("fish");
  });
});
