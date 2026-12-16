import { describe, expect, it, vi } from "vitest";
import { measureOmniVoicePace } from "@/lib/tts/omnivoice-pace";

const env = {
  OMNIVOICE_TTS_URL: "https://omni.example.modal.run",
  OMNIVOICE_TOKEN: "token",
} as unknown as NodeJS.ProcessEnv;
const clip = { audio: Buffer.from("clip-bytes"), transcript: "First sentence." };
const sample = { audio: Buffer.from("sample-bytes"), transcript: "First sentence. And the rest." };

function reply(status: number, body: unknown): typeof fetch {
  return vi.fn(async () =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
  ) as unknown as typeof fetch;
}

describe("measureOmniVoicePace", () => {
  it("posts the clip and the whole sample with their words and returns the pace", async () => {
    const fetchImpl = reply(200, { ok: true, pace: 0.9183 });
    expect(await measureOmniVoicePace(clip, sample, env, fetchImpl)).toBe(0.9183);
    const [url, init] = vi.mocked(fetchImpl).mock.calls[0]!;
    expect(String(url)).toBe("https://omni.example.modal.run");
    const body = JSON.parse(String(init!.body));
    expect(body.pace).toBe(true);
    expect(body.items).toBeUndefined();
    expect(body.reference_transcript).toBe(clip.transcript);
    expect(body.sample_transcript).toBe(sample.transcript);
    expect(Buffer.from(body.reference_audio_base64, "base64").toString()).toBe("clip-bytes");
    expect(Buffer.from(body.sample_audio_base64, "base64").toString()).toBe("sample-bytes");
    expect((init!.headers as Record<string, string>)["x-echomancer-token"]).toBe("token");
  });

  it("says nothing when the container is not configured, busy, down, or sends no number", async () => {
    expect(await measureOmniVoicePace(clip, sample, {} as NodeJS.ProcessEnv, reply(200, { pace: 0.9 }))).toBeNull();
    expect(await measureOmniVoicePace(clip, sample, env, reply(429, { error: "busy" }))).toBeNull();
    expect(await measureOmniVoicePace(clip, sample, env, reply(200, { ok: true }))).toBeNull();
    expect(await measureOmniVoicePace(clip, sample, env, reply(200, { pace: 0 }))).toBeNull();
    const down = vi.fn(async () => {
      throw new Error("connect refused");
    }) as unknown as typeof fetch;
    expect(await measureOmniVoicePace(clip, sample, env, down)).toBeNull();
  });
});
