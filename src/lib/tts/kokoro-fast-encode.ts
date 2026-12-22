/**
 * Fast Kokoro delivery encode.
 *
 * Kokoro takes used to run a two-pass loudnorm (container, playNow, or a
 * Modal CPU master). That pass sat on the opening-audio path. This encode
 * writes the same 44.1 kHz mono 128 kbps MP3 the join already packet-copies,
 * with a peak-safe gain only when the WAV sits above the true-peak ceiling.
 * Every Kokoro section uses this path so section 0 and section 1 match.
 */

import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ARTHUR_MASTER_LOUDNORM_TP,
  MASTER_LOUDNORM_TP,
  MASTER_OUTPUT_MP3_BITRATE,
  MASTER_OUTPUT_SAMPLE_RATE,
  type MasterChain,
} from "@/lib/tts/mastering";

export function kokoroFastEncodeTargetTp(chain: MasterChain | string = "podcast"): number {
  return chain === "arthur" ? ARTHUR_MASTER_LOUDNORM_TP : MASTER_LOUDNORM_TP;
}

/** Peak of 16-bit PCM as a 0..1 linear amplitude. 0 when the WAV is unreadable. */
export function wavPeakLinear(wav: Buffer): number {
  if (wav.length < 44 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") {
    return 0;
  }
  const dataAt = wav.indexOf("data");
  if (dataAt < 0 || dataAt + 8 > wav.length) return 0;
  const size = wav.readUInt32LE(dataAt + 4);
  const start = dataAt + 8;
  const end = Math.min(wav.length, start + size);
  let peak = 0;
  for (let i = start; i + 1 < end; i += 2) {
    const sample = Math.abs(wav.readInt16LE(i));
    if (sample > peak) peak = sample;
  }
  return peak / 32768;
}

/** Attenuate only when the WAV peak sits above the true-peak ceiling. */
export function peakSafeGainDb(wav: Buffer, targetTp: number): number {
  const peak = wavPeakLinear(wav);
  if (!(peak > 0)) return 0;
  const ceiling = 10 ** (targetTp / 20);
  if (peak <= ceiling) return 0;
  return 20 * Math.log10(ceiling / peak);
}

function ffmpegBin(env: NodeJS.ProcessEnv = process.env): string {
  return env.FFMPEG_PATH?.trim() || env.FFMPEG_BIN?.trim() || "ffmpeg";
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
    const gainDb = peakSafeGainDb(wav, kokoroFastEncodeTargetTp(chain));
    const args = ["-i", src, "-ac", "1"];
    if (gainDb < -0.01) args.push("-af", `volume=${gainDb.toFixed(3)}dB`);
    args.push(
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
      out
    );
    await runFfmpeg(args, 30_000, env);
    const mp3 = await readFile(out);
    return mp3.length >= 1000 ? mp3 : null;
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
