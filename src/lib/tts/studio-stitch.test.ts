import { afterEach, describe, expect, it } from "vitest";
import { pcmToWav, readWavSampleRate, stripWavHeader } from "@/lib/tts/pcm-wav";
import { stitchTurnAudio, stitchWavTurns, TURN_FADE_MS } from "@/lib/tts/studio-stitch";
import { TURN_PAUSE_MS } from "@/lib/tts/studio-turns";
import { fakeMp3 } from "@/test/harness";

function toneWav(samples: number, value = 1200): Buffer {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) pcm.writeInt16LE(value, i * 2);
  return pcmToWav(pcm, { sampleRate: 24_000 });
}

describe("studio turn stitching", () => {
  afterEach(() => {
    delete process.env.VERCEL;
  });

  it("joins WAV turns with a short pause and faded edges", () => {
    const joined = stitchWavTurns([toneWav(2400), toneWav(2400)], TURN_PAUSE_MS);
    expect(readWavSampleRate(joined)).toBe(24_000);
    const pcm = stripWavHeader(joined);
    const pauseSamples = Math.round((24_000 * TURN_PAUSE_MS) / 1000);
    expect(pcm.length).toBe((2400 + pauseSamples + 2400) * 2);
    expect(pcm.readInt16LE(0)).toBe(0);
    const fade = Math.round((24_000 * TURN_FADE_MS) / 1000);
    expect(Math.abs(pcm.readInt16LE(fade * 2))).toBeGreaterThan(1000);
    const pauseStart = 2400 * 2;
    expect(pcm.readInt16LE(pauseStart + 10)).toBe(0);
  });

  it("refuses to spawn ffmpeg for MP3 turns on Vercel", async () => {
    process.env.VERCEL = "1";
    await expect(stitchTurnAudio([fakeMp3(), fakeMp3()])).rejects.toThrow(
      /take-home worker/
    );
  });
});
