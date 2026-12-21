/**
 * Join per-turn Studio takes into one section file.
 * WAV is concatenated in process. MP3 uses ffmpeg on the worker, never on Vercel.
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createWavHeader,
  pcmToWav,
  readWavSampleRate,
  sniffAudioContentType,
  stripWavHeader,
} from "@/lib/tts/pcm-wav";
import { spawnFfmpeg } from "@/lib/tts/stream-finalize";
import { TURN_PAUSE_MS } from "@/lib/tts/studio-turns";

export const TURN_FADE_MS = 12;

function silencePcm(sampleRate: number, ms: number): Buffer {
  const samples = Math.max(0, Math.round((sampleRate * ms) / 1000));
  return Buffer.alloc(samples * 2);
}

function fadeEdges(pcm: Buffer, sampleRate: number, fadeMs: number): Buffer {
  const samples = Math.floor(pcm.length / 2);
  const fade = Math.min(samples >> 1, Math.max(1, Math.round((sampleRate * fadeMs) / 1000)));
  if (fade <= 1 || samples < fade * 2) return pcm;
  const out = Buffer.from(pcm);
  for (let i = 0; i < fade; i++) {
    const g = i / fade;
    const lead = out.readInt16LE(i * 2);
    const tailIndex = (samples - 1 - i) * 2;
    const tail = out.readInt16LE(tailIndex);
    out.writeInt16LE(Math.round(lead * g), i * 2);
    out.writeInt16LE(Math.round(tail * g), tailIndex);
  }
  return out;
}

export function stitchWavTurns(
  parts: readonly Buffer[],
  pauseMs = TURN_PAUSE_MS
): Buffer {
  if (parts.length === 0) return pcmToWav(Buffer.alloc(0));
  const sampleRate = readWavSampleRate(parts[0]!);
  const chunks: Buffer[] = [];
  for (let i = 0; i < parts.length; i++) {
    const pcm = fadeEdges(stripWavHeader(parts[i]!), sampleRate, TURN_FADE_MS);
    chunks.push(pcm);
    if (i < parts.length - 1 && pauseMs > 0) {
      chunks.push(silencePcm(sampleRate, pauseMs));
    }
  }
  const pcm = Buffer.concat(chunks);
  return Buffer.concat([createWavHeader(pcm.length, { sampleRate }), pcm]);
}

function allWav(parts: readonly Buffer[]): boolean {
  return parts.every((part) => sniffAudioContentType(part) === "audio/wav");
}

async function stitchWithFfmpeg(
  parts: readonly Buffer[],
  pauseMs: number
): Promise<Buffer> {
  const dir = await mkdtemp(path.join(tmpdir(), "ec-turns-"));
  try {
    const listPath = path.join(dir, "list.txt");
    const lines: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      const file = path.join(dir, `t${i}.audio`);
      await writeFile(file, parts[i]!);
      lines.push(`file '${file.replace(/'/g, "'\\''")}'`);
      if (i < parts.length - 1 && pauseMs > 0) {
        const silence = path.join(dir, `s${i}.wav`);
        await spawnFfmpeg(
          [
            "-f",
            "lavfi",
            "-i",
            `anullsrc=r=44100:cl=mono`,
            "-t",
            (pauseMs / 1000).toFixed(3),
            "-c:a",
            "pcm_s16le",
            silence,
          ],
          15_000
        );
        lines.push(`file '${silence.replace(/'/g, "'\\''")}'`);
      }
    }
    await writeFile(listPath, lines.join("\n"));
    const out = path.join(dir, "out.mp3");
    await spawnFfmpeg(
      [
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        listPath,
        "-af",
        `afade=t=in:st=0:d=${(TURN_FADE_MS / 1000).toFixed(3)}`,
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
      120_000
    );
    return readFile(out);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function stitchTurnAudio(
  parts: readonly Buffer[],
  pauseMs = TURN_PAUSE_MS
): Promise<{ audio: Buffer; contentType: string; extension: "wav" | "mp3" }> {
  if (parts.length === 0) {
    return { audio: pcmToWav(Buffer.alloc(0)), contentType: "audio/wav", extension: "wav" };
  }
  if (parts.length === 1) {
    const kind = sniffAudioContentType(parts[0]!);
    if (kind === "audio/wav") {
      return { audio: parts[0]!, contentType: "audio/wav", extension: "wav" };
    }
    return { audio: parts[0]!, contentType: "audio/mpeg", extension: "mp3" };
  }
  if (allWav(parts)) {
    return { audio: stitchWavTurns(parts, pauseMs), contentType: "audio/wav", extension: "wav" };
  }
  if (process.env.VERCEL === "1") {
    throw new Error("Turn stitching needs the take-home worker.");
  }
  const audio = await stitchWithFfmpeg(parts, pauseMs);
  return { audio, contentType: "audio/mpeg", extension: "mp3" };
}
