/**
 * The hosted opening must return audio or null, never throw and never return
 * a different voice. The caller treats null as "continue on OmniVoice", so a
 * throw here would fail a book that could still have been narrated.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/storage", async (orig) => {
  const real = await orig<typeof import("@/lib/storage")>();
  return { ...real, downloadFile: vi.fn(async () => Buffer.from("reference-audio")) };
});

vi.mock("@/lib/tts/omnivoice-reference", () => ({
  ensureOmniVoiceReference: vi.fn(async () => ({
    audio: Buffer.from("prepared-reference"),
    transcript: "sample words",
    wpm: 150,
    speed: 1,
  })),
}));

vi.mock("@/lib/turso", async (orig) => {
  const real = await orig<typeof import("@/lib/turso")>();
  return {
    ...real,
    queryOne: vi.fn(async () => ({ sample_storage_path: "clones/x/sample.mp3" })),
  };
});

import { synthesizeHybridOpening } from "@/lib/tts/providers/hybrid-opening";
import { fakeMp3 } from "@/test/harness";

const CLONE = { catalogVoiceId: "clone:abc", voiceId: "fish-abc" };

describe("synthesizeHybridOpening", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("sends the clone's own reference inline, not a voice name", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "or-key");
    const audio = fakeMp3(4096);
    const fetchMock = vi.fn(async () => new Response(audio, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const out = await synthesizeHybridOpening({ text: "The opening line.", ...CLONE });

    expect(out?.audio.length).toBe(audio.length);
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    // A stock voice name here would be a substitute narrator.
    expect(body.voice).toBeUndefined();
    // OpenRouter ignores any other field name and speaks its default voice.
    expect(body.references).toBeUndefined();
    expect(body.input_references).toEqual([
      {
        type: "input_audio",
        input_audio: { data: Buffer.from("prepared-reference").toString("base64") },
      },
    ]);
  });

  it("returns null instead of throwing when the hosted call fails", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "or-key");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 429 })));
    expect(await synthesizeHybridOpening({ text: "Hello.", ...CLONE })).toBeNull();
  });

  it("returns null when the network throws", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "or-key");
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("socket hang up");
    }));
    expect(await synthesizeHybridOpening({ text: "Hello.", ...CLONE })).toBeNull();
  });

  it("returns null when the reply is silent", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "or-key");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(Buffer.alloc(8192), { status: 200 })));
    expect(await synthesizeHybridOpening({ text: "Hello.", ...CLONE })).toBeNull();
  });

  it("returns null without a key, so no request is made", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await synthesizeHybridOpening({ text: "Hello.", ...CLONE })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a non-clone voice, because a stock voice is a substitute narrator", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "or-key");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(
      await synthesizeHybridOpening({
        text: "Hello.",
        catalogVoiceId: "drew",
        voiceId: "drew",
      })
    ).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
