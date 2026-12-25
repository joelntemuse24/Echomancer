import { afterEach, describe, expect, it, vi } from "vitest";
import { LOCAL_CLONE_OMNIVOICE_REQUIRED } from "@/lib/tts/clone-provider-pin";

const synthesizeOmniVoice = vi.fn();

vi.mock("./omnivoice", () => ({
  synthesizeOmniVoice: (...args: unknown[]) => synthesizeOmniVoice(...args),
}));

const OMNI_ID = "omni:96a74157-aaaa-4bbb-8ccc-ddddeeeeffff";
const mp3 = new Uint8Array([0x49, 0x44, 0x33, 0, 1]);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function fishBodies(fetchMock: ReturnType<typeof vi.fn>): unknown[] {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).includes("api.fish.audio"))
    .map(([, init]) => JSON.parse(String((init as RequestInit | undefined)?.body ?? "{}")));
}

describe("local omni: clones never reach Fish", () => {
  it("throws clearly when OmniVoice is unset, even under a fish pin", async () => {
    vi.stubEnv("FISH_API_KEY", "test-fish");
    vi.stubEnv("CLONE_TTS_PROVIDER", "fish");
    delete process.env.OMNIVOICE_TTS_URL;
    delete process.env.OMNIVOICE_TOKEN;
    const fetchMock = vi.fn(async () => new Response(mp3, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const { fishTtsProvider, openFishTtsStream, startFishHttpStream } = await import("./fish");
    const input = {
      text: "Hello from a local clone.",
      voiceId: OMNI_ID,
      catalogVoiceId: "clone:96a74157-aaaa-4bbb-8ccc-ddddeeeeffff",
      model: "s2.1-pro-free",
      cloneProviderPin: "fish",
      allowFallback: false,
    };

    await expect(fishTtsProvider.synthesize(input)).rejects.toThrow(
      LOCAL_CLONE_OMNIVOICE_REQUIRED
    );
    await expect(openFishTtsStream(input, "balanced")).rejects.toThrow(
      LOCAL_CLONE_OMNIVOICE_REQUIRED
    );
    await expect(startFishHttpStream(input)).rejects.toThrow(
      LOCAL_CLONE_OMNIVOICE_REQUIRED
    );
    expect(fishBodies(fetchMock)).toEqual([]);
    expect(
      fetchMock.mock.calls.some(([, init]) =>
        String((init as RequestInit | undefined)?.body ?? "").includes(OMNI_ID)
      )
    ).toBe(false);
  });

  it("routes a fish-pinned omni: clone to OmniVoice and never posts that id to Fish", async () => {
    vi.stubEnv("FISH_API_KEY", "test-fish");
    vi.stubEnv("CLONE_TTS_PROVIDER", "fish");
    vi.stubEnv("OMNIVOICE_TTS_URL", "https://omnivoice.test");
    vi.stubEnv("OMNIVOICE_TOKEN", "token");
    synthesizeOmniVoice.mockResolvedValue({
      audio: Buffer.from(mp3),
      contentType: "audio/mpeg",
    });
    const fetchMock = vi.fn(async () => new Response(mp3, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const { fishTtsProvider, openFishTtsStream } = await import("./fish");
    const input = {
      text: "Hello from a local clone.",
      voiceId: OMNI_ID,
      catalogVoiceId: "clone:96a74157-aaaa-4bbb-8ccc-ddddeeeeffff",
      model: "s2.1-pro-free",
      cloneProviderPin: "fish",
      allowFallback: false,
    };

    const result = await fishTtsProvider.synthesize(input);
    expect(Buffer.from(result.audio)).toEqual(Buffer.from(mp3));
    expect(synthesizeOmniVoice).toHaveBeenCalled();
    expect(synthesizeOmniVoice.mock.calls[0]?.[0]).toMatchObject({ voiceId: OMNI_ID });

    const streamed = await openFishTtsStream(input, "balanced");
    expect(await streamed.arrayBuffer()).toEqual(mp3.buffer);
    expect(fishBodies(fetchMock)).toEqual([]);
  });

  it("still sends a leftover Fish-id clone's reference_id", async () => {
    vi.stubEnv("FISH_API_KEY", "test-fish");
    delete process.env.OMNIVOICE_TTS_URL;
    delete process.env.OMNIVOICE_TOKEN;
    const fetchMock = vi.fn(async () => new Response(mp3, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const { fishTtsProvider } = await import("./fish");
    await fishTtsProvider.synthesize({
      text: "Hello",
      voiceId: "real-fish-account-ref",
      catalogVoiceId: "clone:abc",
      model: "s2.1-pro-free",
      cloneProviderPin: "fish",
    });

    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body))).toMatchObject({
      reference_id: "real-fish-account-ref",
    });
  });
});
