/**
 * OmniVoice only. The model leaves multi-second gaps in a take.
 * One ffmpeg `silenceremove` pass caps those gaps. The reference itself
 * is a stored clip cut on a Whisper word boundary (`omnivoice-reference.ts`).
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { withFfmpegSlot } from "@/lib/tts/section-master";
import { audioDurationSeconds } from "@/lib/tts/mp3-duration";

/**
 * Kept length of a long gap. `silenceremove` uses this one number as both
 * the trigger and the pause it leaves, so a shorter breath is untouched
 * and anything longer becomes this long. Sparse is the short end.
 */
export const OMNIVOICE_PAUSE_KEEP_SEC = 0.65;
export const OMNIVOICE_PAUSE_KEEP_SPARSE_SEC = 0.5;
export const OMNIVOICE_REFERENCE_TARGET_SEC = 10;
/** At or under this, the sample is already the length upstream asks for. */
export const OMNIVOICE_REFERENCE_KEEP_MAX_SEC = 10.5;
const SILENCE_DB = "-40dB";

export function omnivoicePauseKeepSec(pauseStyle?: string | null): number {
  return pauseStyle === "sparse" ? OMNIVOICE_PAUSE_KEEP_SPARSE_SEC : OMNIVOICE_PAUSE_KEEP_SEC;
}

/** One filter graph: drop the edges, and shorten only the long gaps. */
export function omnivoiceSilenceFilter(pauseStyle?: string | null): string {
  const keep = omnivoicePauseKeepSec(pauseStyle);
  const cap =
    "silenceremove=" +
    [
      "start_periods=1",
      "start_duration=0",
      `start_threshold=${SILENCE_DB}`,
      "start_silence=0",
      "start_mode=any",
      "detection=rms",
      "window=0.02",
      "stop_periods=-1",
      `stop_duration=${keep}`,
      `stop_threshold=${SILENCE_DB}`,
      "stop_silence=0",
      "stop_mode=all",
    ].join(":");
  const tail = [
    "areverse",
    `silenceremove=start_periods=1:start_duration=0:start_threshold=${SILENCE_DB}:start_silence=0:start_mode=any:detection=rms`,
    "areverse",
  ].join(",");
  return `${cap},${tail}`;
}

/**
 * The pause length is part of the take. A sparse book and a normal book
 * of the same text must not share a cached section.
 */
export function omnivoiceSectionCacheText(text: string, pauseStyle?: string | null): string {
  return `${text}\n${omnivoicePauseKeepSec(pauseStyle).toFixed(2)}`;
}

function ffmpegBin(): string {
  return process.env.FFMPEG_PATH || process.env.TTS_FFMPEG_PATH || "ffmpeg";
}

function ffprobeBin(): string {
  return process.env.FFPROBE_PATH || "ffprobe";
}

function run(bin: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string; status: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (err?: Error, status: number | null = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve({ stdout, stderr, status });
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 64_000) stderr = stderr.slice(-64_000);
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`${path.basename(bin)} timed out`));
    }, timeoutMs);
    child.on("error", (err) => finish(err));
    child.on("close", (status) => finish(undefined, status));
  });
}

async function probeDuration(file: string): Promise<number | null> {
  const result = await run(
    ffprobeBin(),
    ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file],
    20_000
  );
  if (result.status !== 0) return null;
  const value = Number(result.stdout.trim());
  return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Cap long gaps and drop leading and trailing silence.
 * The original bytes come back when ffmpeg cannot read them.
 */
export async function capOmniVoicePauses(
  audio: Buffer,
  pauseStyle?: string | null
): Promise<{ audio: Buffer; durationSec: number | null }> {
  const originalDuration = audioDurationSeconds(audio);
  let dir: string | null = null;
  try {
    dir = await mkdtemp(path.join(tmpdir(), "ov-gap-"));
    const input = path.join(dir, "in");
    const output = path.join(dir, "out.mp3");
    await writeFile(input, audio);
    const result = await withFfmpegSlot(() =>
      run(
        ffmpegBin(),
        [
          "-hide_banner",
          "-y",
          "-i",
          input,
          "-af",
          omnivoiceSilenceFilter(pauseStyle),
          "-ac",
          "1",
          "-ar",
          "44100",
          "-c:a",
          "libmp3lame",
          "-b:a",
          "128k",
          output,
        ],
        60_000
      )
    );
    if (result.status !== 0) return { audio, durationSec: originalDuration };
    const encoded = await readFile(output);
    if (encoded.length < 128) return { audio, durationSec: originalDuration };
    const durationSec = (await probeDuration(output)) ?? audioDurationSeconds(encoded);
    if (durationSec == null || durationSec < 0.2) return { audio, durationSec: originalDuration };
    return { audio: encoded, durationSec };
  } catch {
    return { audio, durationSec: originalDuration };
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Duration of a buffer, or null when ffprobe cannot read it. */
export async function probeOmniVoiceAudioDuration(audio: Buffer): Promise<number | null> {
  let dir: string | null = null;
  try {
    dir = await mkdtemp(path.join(tmpdir(), "ov-probe-"));
    const input = path.join(dir, "in");
    await writeFile(input, audio);
    return await probeDuration(input);
  } catch {
    return null;
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Mono 44.1 kHz MP3 of [startSec, endSec]. Null when ffmpeg cannot cut it.
 * The caller picks the window from word timestamps, so this does not
 * guess a transcript.
 */
export async function encodeOmniVoiceReferenceSlice(
  audio: Buffer,
  startSec: number,
  endSec: number
): Promise<Buffer | null> {
  if (!(endSec > startSec + 0.2)) return null;
  let dir: string | null = null;
  try {
    dir = await mkdtemp(path.join(tmpdir(), "ov-ref-"));
    const input = path.join(dir, "in");
    const output = path.join(dir, "out.mp3");
    await writeFile(input, audio);
    const trimmed = await withFfmpegSlot(() =>
      run(
        ffmpegBin(),
        [
          "-hide_banner",
          "-y",
          "-i",
          input,
          ...(startSec > 0.02 ? ["-ss", startSec.toFixed(3)] : []),
          "-t",
          (endSec - startSec).toFixed(3),
          "-ac",
          "1",
          "-ar",
          "44100",
          "-c:a",
          "libmp3lame",
          "-b:a",
          "128k",
          output,
        ],
        30_000
      )
    );
    if (trimmed.status !== 0) return null;
    const encoded = await readFile(output);
    if (encoded.length < 128) return null;
    return encoded;
  } catch {
    return null;
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
