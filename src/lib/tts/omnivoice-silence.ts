/**
 * OmniVoice only. The model leaves multi-second gaps in a take.
 * One ffmpeg `silenceremove` pass caps those gaps. The reference itself
 * is a stored clip cut on complete sentence boundaries
 * (`omnivoice-reference.ts`, `omnivoice-align.ts`); there is no
 * silence-based fallback cut. The silence spans measured here only
 * evidence where padding may go around those boundaries.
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
/**
 * The longest reference OmniVoice takes untouched. Upstream k2-fsa/OmniVoice
 * 0.2.1 (omnivoice/models/omnivoice.py, reference-audio preparation) trims a
 * reference only above trim_threshold=20.0 s via trim_long_audio, and warns
 * when it does. The README's "3–10 seconds" is a recommendation, not a limit.
 */
export const OMNIVOICE_REFERENCE_MAX_SEC = 20;
const SILENCE_DB = "-40dB";
/** Edges keep a soft onset and a sentence-end decay. Internal gaps stay at {@link SILENCE_DB}. */
export const OMNIVOICE_EDGE_DB = "-55dB";
export const OMNIVOICE_EDGE_LEAD_SEC = 0.05;
export const OMNIVOICE_EDGE_TAIL_SEC = 0.2;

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
      `start_threshold=${OMNIVOICE_EDGE_DB}`,
      `start_silence=${OMNIVOICE_EDGE_LEAD_SEC}`,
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
    `silenceremove=start_periods=1:start_duration=0:start_threshold=${OMNIVOICE_EDGE_DB}:start_silence=${OMNIVOICE_EDGE_TAIL_SEC}:start_mode=any:detection=rms:window=0.02`,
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
 * The caller picks the window from word timestamps — complete sentences
 * with padding already extended into the neighbouring silence — so this
 * does not guess a transcript and adds no processing of its own.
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

export type SilenceSpan = { start: number; end: number };

/** Pair each silence_start with the following silence_end. An open start runs to `durationSec`. */
export function silenceSpansFromDetectLog(log: string, durationSec?: number): SilenceSpan[] {
  const spans: SilenceSpan[] = [];
  let open: number | null = null;
  for (const match of log.matchAll(/silence_(start|end):\s*(-?\d+(?:\.\d+)?)/g)) {
    const value = Number(match[2]);
    if (!Number.isFinite(value) || value < 0) continue;
    if (match[1] === "start") {
      open = value;
      continue;
    }
    if (open != null && value > open) spans.push({ start: open, end: value });
    open = null;
  }
  if (open != null && durationSec != null && durationSec > open) {
    spans.push({ start: open, end: durationSec });
  }
  return spans;
}

/**
 * WAV bytes so Whisper does not have to sniff a container. An m4a sample
 * fails on a pipe because the moov atom is at the end and stdin is not
 * seekable. Null leaves the caller with the original bytes.
 */
export async function decodeToWav(audio: Buffer): Promise<Buffer | null> {
  if (audio.length < 32) return null;
  let dir: string | null = null;
  try {
    dir = await mkdtemp(path.join(tmpdir(), "ov-wav-"));
    const input = path.join(dir, "in");
    const output = path.join(dir, "out.wav");
    await writeFile(input, audio);
    const decoded = await withFfmpegSlot(() =>
      run(
        ffmpegBin(),
        ["-hide_banner", "-y", "-i", input, "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", output],
        60_000
      )
    );
    if (decoded.status !== 0) return null;
    const wav = await readFile(output);
    if (wav.length < 44 || wav.subarray(0, 4).toString("ascii") !== "RIFF") return null;
    return wav;
  } catch {
    return null;
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Silence spans in `audio` at {@link SILENCE_DB}, the same detection the
 * pause cap uses for internal gaps. The reference cut uses them only to
 * evidence a leading silence and to keep its padding inside measured
 * silence; they never choose a cut on their own. An empty list means
 * detection found no silence (or could not run) and the caller falls back
 * to the gaps between word timestamps.
 */
export async function detectSilenceSpans(
  audio: Buffer,
  durationSec: number
): Promise<SilenceSpan[]> {
  let dir: string | null = null;
  try {
    dir = await mkdtemp(path.join(tmpdir(), "ov-ref-"));
    const input = path.join(dir, "in");
    await writeFile(input, audio);
    const detect = await withFfmpegSlot(() =>
      run(
        ffmpegBin(),
        [
          "-hide_banner",
          "-i",
          input,
          "-af",
          `silencedetect=noise=${SILENCE_DB}:d=0.15`,
          "-f",
          "null",
          "-",
        ],
        30_000
      )
    );
    if (detect.status !== 0) return [];
    return silenceSpansFromDetectLog(detect.stderr, durationSec);
  } catch {
    return [];
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
