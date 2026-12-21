import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pcmToWav, readWavSampleRate, sniffAudioContentType, stripWavHeader } from "@/lib/tts/pcm-wav";
import { spawnFfmpeg } from "@/lib/tts/stream-finalize";
import {
  stitchTurnAudio,
  stitchWavTurns,
  TURN_FADE_MS,
  wavPartsShareStudioPcm,
} from "@/lib/tts/studio-stitch";
import { TURN_PAUSE_MS } from "@/lib/tts/studio-turns";
import { fakeMp3 } from "@/test/harness";

function toneWav(samples: number, sampleRate = 24_000, value = 1200): Buffer {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) pcm.writeInt16LE(value, i * 2);
  return pcmToWav(pcm, { sampleRate });
}

async function toneMp3(): Promise<Buffer> {
  const dir = await mkdtemp(path.join(tmpdir(), "ec-stitch-"));
  try {
    const wavPath = path.join(dir, "tone.wav");
    const mp3Path = path.join(dir, "tone.mp3");
    await writeFile(wavPath, toneWav(2400, 44_100));
    await spawnFfmpeg(
      ["-i", wavPath, "-ar", "44100", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "128k", mp3Path],
      15_000
    );
    return readFile(mp3Path);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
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

  it("keeps the in-process WAV path only when every part shares 16-bit mono PCM", async () => {
    expect(wavPartsShareStudioPcm([toneWav(800), toneWav(800)])).toBe(true);
    expect(wavPartsShareStudioPcm([toneWav(800, 24_000), toneWav(800, 16_000)])).toBe(false);
    const matched = await stitchTurnAudio([toneWav(800), toneWav(800)]);
    expect(matched.contentType).toBe("audio/wav");
  });

  it("normalizes mixed MP3 turns and WAV pauses through ffmpeg", async () => {
    const mp3 = await toneMp3();
    const joined = await stitchTurnAudio([mp3, mp3], TURN_PAUSE_MS);
    expect(joined.contentType).toBe("audio/mpeg");
    expect(sniffAudioContentType(joined.audio)).toBe("audio/mpeg");
    expect(joined.audio.length).toBeGreaterThan(mp3.length);
  });

  it("resamples mismatched WAV turns instead of concatenating raw PCM", async () => {
    const joined = await stitchTurnAudio([toneWav(800, 24_000), toneWav(800, 16_000)]);
    expect(joined.contentType).toBe("audio/mpeg");
    expect(sniffAudioContentType(joined.audio)).toBe("audio/mpeg");
  });

  it("refuses to spawn ffmpeg for MP3 turns on Vercel", async () => {
    process.env.VERCEL = "1";
    await expect(stitchTurnAudio([fakeMp3(), fakeMp3()])).rejects.toThrow(
      /take-home worker/
    );
  });

  it("refuses mismatched WAV turns on Vercel", async () => {
    process.env.VERCEL = "1";
    await expect(
      stitchTurnAudio([toneWav(800, 24_000), toneWav(800, 16_000)])
    ).rejects.toThrow(/take-home worker/);
  });
});
