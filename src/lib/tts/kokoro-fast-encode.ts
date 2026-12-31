/**
 * Fast Kokoro delivery encode.
 *
 * Kokoro takes used to run a two-pass loudnorm (container, playNow, or a
 * Modal CPU master). That pass sat on the opening-audio path. Live raw WAVs
 * sit around −24 to −26 LUFS, so a peak-only gain left the book about 8 LU
 * quieter than the rest of the catalog. This encode measures gated
 * integrated loudness from the PCM, applies the gain that lands the take
 * near −16.7 LUFS, and limits true peak to −1.5 dBTP in the same single
 * ffmpeg pass. Every Kokoro section uses this path so section 0 and
 * section 1 match. Arthur runs its approved light curve first and measures
 * loudness on that output.
 */

import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { integratedLufs } from "@/lib/tts/clone-sample-prepare";
import {
  MASTER_LOUDNORM_TP,
  MASTER_OUTPUT_MP3_BITRATE,
  MASTER_OUTPUT_SAMPLE_RATE,
  type MasterChain,
} from "@/lib/tts/mastering";

/**
 * Gain target before the limiter. Live Arthur and Drew takes lose about
 * 0.7 LU in the −1.5 dBTP limiter and the MP3 encode, so −16.0 lands the
 * delivery file around −16.7 LUFS.
 */
export const KOKORO_FAST_TARGET_LUFS = -16.0;
/** Near-silence is not lifted past this. Live takes need about +7 to +10 dB. */
export const KOKORO_FAST_GAIN_CLAMP_DB = 12;

export function kokoroFastEncodeTargetTp(): number {
  return MASTER_LOUDNORM_TP;
}

type WavPcm = { samples: Float32Array; sampleRate: number };

/** 16-bit PCM, mixed to mono. Null when the WAV is unreadable. */
export function wavPcmMono(wav: Buffer): WavPcm | null {
  if (wav.length < 44 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") {
    return null;
  }
  const fmtAt = wav.indexOf("fmt ");
  const dataAt = wav.indexOf("data");
  if (fmtAt < 0 || fmtAt + 24 > wav.length || dataAt < 0 || dataAt + 8 > wav.length) return null;
  const format = wav.readUInt16LE(fmtAt + 8);
  const channels = wav.readUInt16LE(fmtAt + 10);
  const sampleRate = wav.readUInt32LE(fmtAt + 12);
  const bits = wav.readUInt16LE(fmtAt + 22);
  if (format !== 1 || bits !== 16 || channels < 1 || sampleRate < 1000) return null;
  const size = wav.readUInt32LE(dataAt + 4);
  const start = dataAt + 8;
  const end = Math.min(wav.length, start + size);
  const frames = Math.floor((end - start) / (2 * channels));
  if (frames < 1) return null;
  const samples = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch++) {
      sum += wav.readInt16LE(start + (i * channels + ch) * 2);
    }
    samples[i] = sum / channels / 32768;
  }
  return { samples, sampleRate };
}

/** Peak of 16-bit PCM as a 0..1 linear amplitude. 0 when the WAV is unreadable. */
export function wavPeakLinear(wav: Buffer): number {
  const pcm = wavPcmMono(wav);
  if (!pcm) return 0;
  let peak = 0;
  for (let i = 0; i < pcm.samples.length; i++) {
    const sample = Math.abs(pcm.samples[i]!);
    if (sample > peak) peak = sample;
  }
  return peak;
}

/**
 * Gain that moves gated loudness toward {@link KOKORO_FAST_TARGET_LUFS}.
 * Positive on a quiet take, negative on a hot one, clamped so near-silence
 * is not blown up. 0 when loudness cannot be measured.
 */
export function loudnessGainDb(wav: Buffer, targetLufs = KOKORO_FAST_TARGET_LUFS): number {
  const pcm = wavPcmMono(wav);
  if (!pcm) return 0;
  const measured = integratedLufs(pcm.samples, pcm.sampleRate);
  if (measured == null || !Number.isFinite(measured)) return 0;
  const gain = targetLufs - measured;
  if (gain > KOKORO_FAST_GAIN_CLAMP_DB) return KOKORO_FAST_GAIN_CLAMP_DB;
  if (gain < -KOKORO_FAST_GAIN_CLAMP_DB) return -KOKORO_FAST_GAIN_CLAMP_DB;
  return gain;
}

/** Single-pass gain plus a true-peak limiter. `alimiter` limit is linear, not dB. */
export function kokoroFastEncodeAf(gainDb: number, targetTp: number): string {
  const limit = 10 ** (targetTp / 20);
  return `volume=${gainDb.toFixed(3)}dB,alimiter=limit=${limit.toFixed(5)}:attack=5:release=50:level=false`;
}

/**
 * Approved Arthur light curve. It runs before the loudness gain. The
 * compressor uses makeup 1, so the gain is measured on this output.
 */
export const ARTHUR_LIGHT_CURVE =
  "equalizer=f=120:t=q:w=0.8:g=2.0,equalizer=f=260:t=q:w=1.2:g=-2.5,equalizer=f=3000:t=q:w=0.8:g=1.5,highshelf=f=7500:g=-2.0,acompressor=threshold=-20dB:ratio=2.2:attack=15:release=140:knee=6:makeup=1";

/**
 * Approved low-end boost appended after the Arthur light-curve mastering.
 * The final limiter ceiling is 0.82 linear, as approved by ear.
 */
export const ARTHUR_LIGHT_LOW_END = "lowshelf=f=180:g=3,alimiter=limit=0.82";

/**
 * Arthur curve, then the same gain and limiter as {@link kokoroFastEncodeAf},
 * then the approved low-end boost.
 */
export function arthurLightEncodeAf(gainDb: number, targetTp: number): string {
  return `${ARTHUR_LIGHT_CURVE},${kokoroFastEncodeAf(gainDb, targetTp)},${ARTHUR_LIGHT_LOW_END}`;
}

function ffmpegBin(env: NodeJS.ProcessEnv = process.env): string {
  return env.FFMPEG_PATH?.trim() || env.FFMPEG_BIN?.trim() || "ffmpeg";
}

/** Filtered 16-bit mono WAV. Null when ffmpeg fails. */
async function renderAfWav(
  src: string,
  af: string,
  dest: string,
  env: NodeJS.ProcessEnv
): Promise<Buffer | null> {
  try {
    await runFfmpeg(["-i", src, "-af", af, "-ac", "1", "-c:a", "pcm_s16le", dest], 30_000, env);
    const curved = await readFile(dest);
    return curved.length >= 44 ? curved : null;
  } catch {
    return null;
  }
}

function runFfmpeg(args: string[], timeoutMs: number, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegBin(env), ["-hide_banner", "-y", ...args], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("kokoro fast encode timed out"));
    }, timeoutMs);
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exit ${code}: ${stderr.slice(-400)}`));
    });
  });
}

/**
 * Encode a Kokoro WAV to the delivery MP3. Returns null when ffmpeg fails
 * so the caller can keep the section on the CPU queue.
 */
export async function encodeKokoroWavFast(
  wav: Buffer,
  chain: MasterChain | string = "podcast",
  env: NodeJS.ProcessEnv = process.env
): Promise<Buffer | null> {
  if (wav.length < 44) return null;
  const dir = await mkdtemp(path.join(tmpdir(), "kokoro-fast-"));
  const src = path.join(dir, "in.wav");
  const out = path.join(dir, "out.mp3");
  try {
    await writeFile(src, wav);
    const arthur = chain === "arthur";
    let gainDb = loudnessGainDb(wav);
    if (arthur) {
      const curved = await renderAfWav(src, ARTHUR_LIGHT_CURVE, path.join(dir, "curve.wav"), env);
      if (!curved) return null;
      // Measure after the curve. A gain from the raw WAV ships Arthur quiet.
      gainDb = loudnessGainDb(curved);
    }
    const args = [
      "-i",
      src,
      "-ac",
      "1",
      "-af",
      arthur
        ? arthurLightEncodeAf(gainDb, kokoroFastEncodeTargetTp())
        : kokoroFastEncodeAf(gainDb, kokoroFastEncodeTargetTp()),
      "-ar",
      String(MASTER_OUTPUT_SAMPLE_RATE),
      "-c:a",
      "libmp3lame",
      "-b:a",
      MASTER_OUTPUT_MP3_BITRATE,
      "-reservoir",
      "0",
      "-write_xing",
      "0",
      out,
    ];
    await runFfmpeg(args, 30_000, env);
    const mp3 = await readFile(out);
    return mp3.length >= 1000 ? mp3 : null;
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
