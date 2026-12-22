import { describe, expect, it } from "vitest";
import {
  encodeKokoroWavFast,
  peakSafeGainDb,
  wavPeakLinear,
} from "@/lib/tts/kokoro-fast-encode";

function toneWav(peak = 0.2, seconds = 0.4, rate = 24_000): Buffer {
  const samples = Math.floor(rate * seconds);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const value = Math.sin((2 * Math.PI * 440 * i) / rate) * peak;
    data.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(value * 32767))), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

describe("kokoro fast encode", () => {
  it("reads the WAV peak and only attenuates a hot take", () => {
    const quiet = toneWav(0.2);
    expect(wavPeakLinear(quiet)).toBeGreaterThan(0.19);
    expect(peakSafeGainDb(quiet, -1.5)).toBe(0);
    const hot = toneWav(0.99);
    expect(peakSafeGainDb(hot, -1.5)).toBeLessThan(-0.5);
  });

  it("encodes a WAV to a delivery MP3 without a loudnorm pass", async () => {
    const mp3 = await encodeKokoroWavFast(toneWav(0.3, 0.5), "arthur");
    expect(mp3).not.toBeNull();
    expect(mp3!.length).toBeGreaterThan(1000);
    expect(mp3![0] === 0xff || mp3!.toString("ascii", 0, 3) === "ID3").toBe(true);
  });
});
