/**
 * Join per-turn Studio takes into one section file.
 * Matching 16-bit mono WAV is concatenated in process. Mixed codecs, rates,
 * or channel layouts go through ffmpeg on the worker, never on Vercel.
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createWavHeader,
  pcmToWav,
  readWavPcmFormat,
  readWavSampleRate,
  sniffAudioContentType,
  stripWavHeader,
} from "@/lib/tts/pcm-wav";
import { spawnFfmpeg } from "@/lib/tts/stream-finalize";
import { TURN_PAUSE_MS } from "@/lib/tts/studio-turns";

export const TURN_FADE_MS = 12;
const STITCH_SAMPLE_RATE = 44_100;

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

/** In-process concat is safe only for identical 16-bit mono PCM WAV parts. */
export function wavPartsShareStudioPcm(parts: readonly Buffer[]): boolean {
  if (parts.length === 0 || !allWav(parts)) return false;
  const first = readWavPcmFormat(parts[0]!);
  if (!first) return false;
  if (first.audioFormat !== 1 || first.channels !== 1 || first.bitDepth !== 16) {
    return false;
  }
  return parts.every((part) => {
    const format = readWavPcmFormat(part);
    return (
      format != null &&
      format.audioFormat === first.audioFormat &&
      format.channels === first.channels &&
      format.sampleRate === first.sampleRate &&
      format.bitDepth === first.bitDepth
    );
  });
}

function partExtension(part: Buffer): string {
  const kind = sniffAudioContentType(part);
  if (kind === "audio/wav") return "wav";
  if (kind === "audio/mpeg") return "mp3";
  if (kind === "audio/ogg") return "ogg";
  return "audio";
}

async function stitchWithFfmpeg(
  parts: readonly Buffer[],
  pauseMs: number
): Promise<Buffer> {
  const dir = await mkdtemp(path.join(tmpdir(), "ec-turns-"));
  try {
    const args: string[] = [];
    const filters: string[] = [];
    const labels: string[] = [];
    let inputIndex = 0;

    const addDecodedInput = () => {
      const label = `a${inputIndex}`;
      filters.push(
        `[${inputIndex}:a]aresample=${STITCH_SAMPLE_RATE},aformat=sample_fmts=s16:channel_layouts=mono[${label}]`
      );
      labels.push(`[${label}]`);
      inputIndex += 1;
    };

    for (let i = 0; i < parts.length; i++) {
      const file = path.join(dir, `t${i}.${partExtension(parts[i]!)}`);
      await writeFile(file, parts[i]!);
      args.push("-i", file);
      addDecodedInput();
      if (i < parts.length - 1 && pauseMs > 0) {
        args.push(
          "-f",
          "lavfi",
          "-t",
          (pauseMs / 1000).toFixed(3),
          "-i",
          `anullsrc=r=${STITCH_SAMPLE_RATE}:cl=mono`
        );
        addDecodedInput();
      }
    }

    filters.push(`${labels.join("")}concat=n=${inputIndex}:v=0:a=1[joined]`);
    filters.push(
      `[joined]afade=t=in:st=0:d=${(TURN_FADE_MS / 1000).toFixed(3)}[out]`
    );
    const out = path.join(dir, "out.mp3");
    await spawnFfmpeg(
      [
        ...args,
        "-filter_complex",
        filters.join(";"),
        "-map",
        "[out]",
        "-ar",
        String(STITCH_SAMPLE_RATE),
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
  if (wavPartsShareStudioPcm(parts)) {
    return { audio: stitchWavTurns(parts, pauseMs), contentType: "audio/wav", extension: "wav" };
  }
  if (process.env.VERCEL === "1") {
    throw new Error("Turn stitching needs the take-home worker.");
  }
  const audio = await stitchWithFfmpeg(parts, pauseMs);
  return { audio, contentType: "audio/mpeg", extension: "mp3" };
}
