/**
 * Studio ffmpeg helpers: lead-in silence, section gain, WAV encode, and an
 * optional ducked music bed. Each pass is skipped when its control is unset.
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnFfmpeg } from "@/lib/tts/stream-finalize";

export const MUSIC_BED_MAX_BYTES = 16 * 1024 * 1024;

export function looksLikeAudio(bytes: Buffer): boolean {
  if (bytes.length < 12) return false;
  if (bytes.subarray(0, 3).toString("ascii") === "ID3") return true;
  if (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) return true;
  if (
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WAVE"
  ) {
    return true;
  }
  if (bytes.subarray(0, 4).toString("ascii") === "fLaC") return true;
  if (bytes.subarray(0, 4).toString("ascii") === "OggS") return true;
  if (bytes.subarray(4, 8).toString("ascii") === "ftyp") return true;
  return false;
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), "ec-studio-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function applySectionStudioAudio(
  audio: Buffer,
  opts: { preDelayMs?: number; volumeDb?: number; tempo?: number }
): Promise<Buffer> {
  const delayMs = Math.max(0, Math.round(opts.preDelayMs ?? 0));
  const volumeDb = opts.volumeDb ?? 0;
  const tempo =
    typeof opts.tempo === "number" && Number.isFinite(opts.tempo) && opts.tempo > 0
      ? Math.min(1.5, Math.max(0.75, opts.tempo))
      : 1;
  if (delayMs <= 0 && volumeDb === 0 && tempo === 1) return audio;
  return withTempDir(async (dir) => {
    const src = path.join(dir, "in.mp3");
    const out = path.join(dir, "out.mp3");
    await writeFile(src, audio);
    const filters: string[] = [];
    if (delayMs > 0) filters.push(`adelay=${delayMs}:all=1`);
    if (volumeDb !== 0) filters.push(`volume=${volumeDb}dB`);
    if (tempo !== 1) filters.push(`atempo=${tempo}`);
    await spawnFfmpeg(
      [
        "-i",
        src,
        "-af",
        filters.join(","),
        "-ar",
        "44100",
        "-ac",
        "1",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "128k",
        out,
      ],
      60_000
    );
    return readFile(out);
  });
}

export async function encodeWav(audio: Buffer, extension = "mp3"): Promise<Buffer> {
  return withTempDir(async (dir) => {
    const src = path.join(dir, `in.${extension}`);
    const out = path.join(dir, "out.wav");
    await writeFile(src, audio);
    await spawnFfmpeg(
      ["-i", src, "-ar", "44100", "-ac", "1", "-c:a", "pcm_s16le", out],
      120_000
    );
    return readFile(out);
  });
}

export async function mixMusicBed(input: {
  narration: Buffer;
  bed: Buffer;
  volumeDb: number;
  duckRatio: number;
}): Promise<Buffer> {
  return withTempDir(async (dir) => {
    const voice = path.join(dir, "voice.mp3");
    const bed = path.join(dir, "bed.audio");
    const out = path.join(dir, "out.mp3");
    await writeFile(voice, input.narration);
    await writeFile(bed, input.bed);
    const ratio = Math.max(2, Math.min(20, input.duckRatio || 8));
    await spawnFfmpeg(
      [
        "-i",
        voice,
        "-stream_loop",
        "-1",
        "-i",
        bed,
        "-filter_complex",
        `[1:a]volume=${input.volumeDb}dB,aformat=sample_fmts=fltp:channel_layouts=mono[bed];` +
          `[bed][0:a]sidechaincompress=threshold=0.05:ratio=${ratio}:attack=20:release=250[ducked];` +
          `[0:a][ducked]amix=inputs=2:duration=first:dropout_transition=0[mix]`,
        "-map",
        "[mix]",
        "-ar",
        "44100",
        "-ac",
        "1",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "128k",
        "-shortest",
        out,
      ],
      300_000
    );
    return readFile(out);
  });
}

export function musicBedFilterGraph(volumeDb: number, duckRatio: number): string {
  const ratio = Math.max(2, Math.min(20, duckRatio || 8));
  return (
    `[1:a]volume=${volumeDb}dB,aformat=sample_fmts=fltp:channel_layouts=mono[bed];` +
    `[bed][0:a]sidechaincompress=threshold=0.05:ratio=${ratio}:attack=20:release=250[ducked];` +
    `[0:a][ducked]amix=inputs=2:duration=first:dropout_transition=0[mix]`
  );
}
