import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { integratedLufs } from "@/lib/tts/clone-sample-prepare";
import {
  arthurLoudnessEncodeAf,
  encodeKokoroWavFast,
  kokoroFastEncodeAf,
  loudnessGainDb,
  peakSafeGainDb,
  wavPeakLinear,
  wavPcmMono,
} from "@/lib/tts/kokoro-fast-encode";

function toneWav(peak = 0.2, seconds = 1.2, rate = 24_000): Buffer {
  const samples = Math.floor(rate * seconds);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const value = Math.sin((2 * Math.PI * 180 * i) / rate) * peak;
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

/** Speech-like tone scaled so gated loudness sits near −24.5 LUFS. */
function quietSpeechWav(): Buffer {
  let wav = toneWav(0.08, 1.6);
  const pcm = wavPcmMono(wav);
  const measured = pcm ? integratedLufs(pcm.samples, pcm.sampleRate) : null;
  if (measured == null) return wav;
  const scale = 10 ** ((-24.5 - measured) / 20);
  wav = toneWav(0.08 * scale, 1.6);
  return wav;
}

function measureMp3(mp3: Buffer): { lufs: number; peakDb: number; lra: number } {
  const dir = mkdtempSync(path.join(tmpdir(), "kokoro-lufs-"));
  const file = path.join(dir, "take.mp3");
  try {
    writeFileSync(file, mp3);
    const run = spawnSync(
      "ffmpeg",
      ["-hide_banner", "-nostats", "-i", file, "-af", "ebur128=peak=true", "-f", "null", "-"],
      { encoding: "utf8" }
    );
    const text = `${run.stderr || ""}${run.stdout || ""}`;
    const summary = text.slice(text.lastIndexOf("Integrated loudness"));
    const lufs = Number(/I:\s+(-?\d+(?:\.\d+)?)\s+LUFS/.exec(summary)?.[1]);
    const peakDb = Number(/Peak:\s+(-?\d+(?:\.\d+)?)\s+dBFS/.exec(summary)?.[1]);
    const lra = Number(/LRA:\s+(-?\d+(?:\.\d+)?)\s+LU/.exec(summary)?.[1]);
    return { lufs, peakDb, lra };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function measureWav(wav: Buffer): { lufs: number; lra: number } {
  const dir = mkdtempSync(path.join(tmpdir(), "kokoro-lufs-"));
  const file = path.join(dir, "take.wav");
  try {
    writeFileSync(file, wav);
    const run = spawnSync(
      "ffmpeg",
      ["-hide_banner", "-nostats", "-i", file, "-af", "ebur128=peak=true", "-f", "null", "-"],
      { encoding: "utf8" }
    );
    const text = `${run.stderr || ""}${run.stdout || ""}`;
    const summary = text.slice(text.lastIndexOf("Integrated loudness"));
    return {
      lufs: Number(/I:\s+(-?\d+(?:\.\d+)?)\s+LUFS/.exec(summary)?.[1]),
      lra: Number(/LRA:\s+(-?\d+(?:\.\d+)?)\s+LU/.exec(summary)?.[1]),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Six seconds of speech-like tone with level changes, scaled near −24 LUFS. */
function dynamicSpeechWav(): Buffer {
  const rate = 24_000;
  const seconds = 6;
  const samples = Math.floor(rate * seconds);
  const render = (scale: number): Buffer => {
    const data = Buffer.alloc(samples * 2);
    for (let i = 0; i < samples; i++) {
      const t = i / rate;
      let env = 0.25 + 0.75 * (0.5 + 0.5 * Math.sin(2 * Math.PI * 1.7 * t));
      if (Math.floor(t * 2) % 4 === 3) env *= 0.08;
      const value = env * 0.18 * scale * Math.sin(2 * Math.PI * 170 * t);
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
  };
  const first = render(1);
  const pcm = wavPcmMono(first);
  const measured = pcm ? integratedLufs(pcm.samples, pcm.sampleRate) : null;
  if (measured == null) return first;
  return render(10 ** ((-24 - measured) / 20));
}

describe("kokoro fast encode", () => {
  it("lifts a quiet take and attenuates a hot one", () => {
    const quiet = quietSpeechWav();
    const pcm = wavPcmMono(quiet);
    expect(pcm).not.toBeNull();
    const measured = integratedLufs(pcm!.samples, pcm!.sampleRate);
    expect(measured).toBeGreaterThan(-26);
    expect(measured).toBeLessThan(-23);
    expect(loudnessGainDb(quiet)).toBeGreaterThan(6);
    const hot = toneWav(0.99);
    expect(wavPeakLinear(hot)).toBeGreaterThan(0.9);
    expect(loudnessGainDb(hot)).toBeLessThan(-0.5);
  });

  it("encodes a quiet speech-like WAV into the catalog loudness without clipping", async () => {
    const wav = quietSpeechWav();
    const mp3 = await encodeKokoroWavFast(wav, "podcast");
    expect(mp3).not.toBeNull();
    expect(mp3!.length).toBeGreaterThan(1000);
    expect(mp3![0] === 0xff || mp3!.toString("ascii", 0, 3) === "ID3").toBe(true);
    const measured = measureMp3(mp3!);
    expect(measured.lufs).toBeGreaterThanOrEqual(-18);
    expect(measured.lufs).toBeLessThanOrEqual(-16);
    expect(measured.peakDb).toBeLessThanOrEqual(-1.5);
  });

  it("keeps the Drew filtergraph and encodes Arthur with loudness gain only", () => {
    expect(kokoroFastEncodeAf(1.234, -1.5)).toBe(
      "volume=1.234dB,alimiter=limit=0.84140:attack=5:release=50:level=false"
    );
    expect(arthurLoudnessEncodeAf(1.234)).toBe("volume=1.234dB");
    expect(arthurLoudnessEncodeAf(1.234)).not.toContain("alimiter");
    expect(arthurLoudnessEncodeAf(1.234)).not.toContain("acompressor");
  });

  it("reduces Arthur gain when the loudness lift would clip", () => {
    const wav = toneWav(0.9);
    const gain = peakSafeGainDb(wav, 6, -1.5);
    expect(gain).toBeLessThan(6);
    expect(wavPeakLinear(wav) * 10 ** (gain / 20)).toBeLessThanOrEqual(10 ** (-1.5 / 20) + 1e-6);
  });

  it("encodes Arthur with loudness gain into the delivery window", async () => {
    const wav = dynamicSpeechWav();
    const mp3 = await encodeKokoroWavFast(wav, "arthur");
    expect(mp3).not.toBeNull();
    const measured = measureMp3(mp3!);
    expect(measured.lufs).toBeGreaterThanOrEqual(-18);
    expect(measured.lufs).toBeLessThanOrEqual(-15.5);
    expect(measured.peakDb).toBeLessThanOrEqual(-1.5);
  });
});
