/**
 * Studio export: SRT from measured section starts, per-chapter ZIP, WAV.
 */

import JSZip from "jszip";
import type { FrozenSection } from "@/lib/tts/types";
import { encodeWav } from "@/lib/tts/studio-audio";

export interface SrtCue {
  index: number;
  startSeconds: number;
  endSeconds: number;
  text: string;
}

function srtTimestamp(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const secs = Math.floor(clamped % 60);
  const millis = Math.round((clamped - Math.floor(clamped)) * 1000);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(hours)}:${pad(minutes)}:${pad(secs)},${pad(millis, 3)}`;
}

export function buildSrt(cues: readonly SrtCue[]): string {
  return cues
    .map((cue, i) => {
      const body = cue.text.replace(/\s+/g, " ").trim();
      return `${i + 1}\n${srtTimestamp(cue.startSeconds)} --> ${srtTimestamp(cue.endSeconds)}\n${body}\n`;
    })
    .join("\n");
}

export function srtCuesFromSections(input: {
  sections: readonly Pick<FrozenSection, "index" | "text">[];
  starts: readonly number[];
  durations: ReadonlyMap<number, number>;
  totalSeconds?: number | null;
}): SrtCue[] {
  const cues: SrtCue[] = [];
  for (const section of input.sections) {
    const start = input.starts[section.index] ?? 0;
    const duration = input.durations.get(section.index);
    const nextStart = input.starts[section.index + 1];
    const end =
      duration != null && duration > 0
        ? start + duration
        : nextStart != null
          ? nextStart
          : input.totalSeconds && input.totalSeconds > start
            ? input.totalSeconds
            : start + 1;
    cues.push({
      index: section.index,
      startSeconds: start,
      endSeconds: Math.max(start + 0.2, end),
      text: section.text,
    });
  }
  return cues;
}

export async function zipNamedFiles(
  files: Array<{ name: string; bytes: Buffer }>
): Promise<Buffer> {
  const zip = new JSZip();
  for (const file of files) zip.file(file.name, file.bytes);
  return Buffer.from(await zip.generateAsync({ type: "nodebuffer" }));
}

export async function maybeWav(bytes: Buffer, format: "mp3" | "wav"): Promise<{
  bytes: Buffer;
  extension: "mp3" | "wav";
  contentType: string;
}> {
  if (format === "mp3") {
    return { bytes, extension: "mp3", contentType: "audio/mpeg" };
  }
  return {
    bytes: await encodeWav(bytes, "mp3"),
    extension: "wav",
    contentType: "audio/wav",
  };
}

export function safeExportStem(title: string): string {
  return (
    title
      .replace(/[^a-z0-9]+/gi, "_")
      .replace(/^_+|_+$/g, "")
      .toLowerCase() || "audiobook"
  );
}
