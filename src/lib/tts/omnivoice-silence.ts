/**
 * OmniVoice only. The model leaves multi-second gaps in a take.
 * One ffmpeg `silenceremove` pass caps those gaps. The reference itself
 * is a stored clip cut on a Whisper word boundary (`omnivoice-reference.ts`).
 * When that alignment cannot be produced, the older silence-fraction
 * trim is the fallback so the book still speaks.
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
 * The reference clip OmniVoice is given: "Use a 3–10 seconds reference audio
 * clip" — OmniVoice README (k2-fsa/OmniVoice), so 3 s is the floor and 10 s
 * the ceiling. A window inside that range is chosen by phrase-ending pitch
 * (`pickOmniVoiceReferenceWindow`); nothing requires the maximum.
 */
export const OMNIVOICE_REFERENCE_MIN_SEC = 3;
export const OMNIVOICE_REFERENCE_MAX_SEC = 10;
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

export type SilenceSpan = { start: number; end: number };

/**
 * Where the reference audio is kept when word timestamps are unavailable.
 * A leading silence is dropped, then the end is the silence nearest the
 * clip maximum. A pause just outside that point is used so the cut is not
 * in the middle of a word. Null means the sample is already short enough
 * to send whole (it is at or under the clip maximum).
 */
export function referenceKeepWindow(
  durationSec: number,
  spans: SilenceSpan[]
): { start: number; end: number } | null {
  if (!(durationSec > OMNIVOICE_REFERENCE_MAX_SEC)) return null;
  const lead = spans.find((span) => span.start <= 0.05 && span.end - span.start >= 0.3);
  const start = lead && lead.end < durationSec - 0.5 ? lead.end : 0;
  const remain = durationSec - start;
  if (remain <= OMNIVOICE_REFERENCE_MAX_SEC) {
    if (start <= 0.02) return null;
    return { start, end: durationSec };
  }
  const target = start + OMNIVOICE_REFERENCE_MAX_SEC;
  const end = silenceCutSec(spans, start, target, durationSec);
  if (end - start < 1 || (start <= 0.02 && end >= durationSec - 0.05)) return null;
  return { start, end };
}

function silenceCutSec(
  spans: SilenceSpan[],
  start: number,
  target: number,
  durationSec: number
): number {
  const pick = (lo: number, hi: number): number | null => {
    let best: number | null = null;
    for (const span of spans) {
      const at = span.start;
      if (at < lo || at > hi || at >= durationSec - 0.05 || at <= start + 0.2) continue;
      if (best == null || Math.abs(at - target) < Math.abs(best - target)) best = at;
    }
    return best;
  };
  return pick(start + 7, start + 13) ?? pick(start + 5, start + 15) ?? Math.min(target, durationSec);
}

/** Speech inside [from, to], so a pause does not count as words. */
export function speechSeconds(from: number, to: number, spans: SilenceSpan[]): number {
  if (!(to > from)) return 0;
  let silent = 0;
  for (const span of spans) {
    const lo = Math.max(span.start, from);
    const hi = Math.min(span.end, to);
    if (hi > lo) silent += hi - lo;
  }
  return Math.max(0, to - from - silent);
}

/**
 * Same fraction of the words as of the speech in the kept window.
 * Without silence spans, the fraction is the wall-clock cut.
 */
export function transcriptForCut(
  transcript: string,
  cutSec: number,
  durationSec: number,
  spans?: SilenceSpan[],
  startSec = 0
): string {
  const words = transcript.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0 || !(durationSec > 0) || cutSec >= durationSec - 0.05) {
    return transcript.trim();
  }
  let fraction = cutSec / durationSec;
  if (spans && spans.length > 0) {
    const total = speechSeconds(0, durationSec, spans);
    const kept = speechSeconds(startSec, cutSec, spans);
    if (total > 0.3) fraction = kept / total;
  }
  const count = Math.max(1, Math.min(words.length, Math.round(words.length * fraction)));
  return words.slice(0, count).join(" ");
}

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
 * 16-bit mono PCM samples from a WAV, so the pitch track can reuse Whisper's
 * 16 kHz decode instead of spawning a second ffmpeg pass. Null when the
 * buffer is not a plain mono PCM WAV.
 */
export function wavPcmSamples(wav: Buffer | null | undefined): Float32Array | null {
  if (!wav || wav.length < 44 || wav.subarray(0, 4).toString("ascii") !== "RIFF") return null;
  // Walk the chunks to `data`; ffmpeg may put a LIST chunk before it.
  let at = 12;
  while (at + 8 <= wav.length) {
    const id = wav.subarray(at, at + 4).toString("ascii");
    const size = wav.readUInt32LE(at + 4);
    if (id === "data") {
      const end = Math.min(wav.length, at + 8 + size);
      // Header is before this point, so channels/rate live in the `fmt ` chunk.
      const fmt = 12;
      if (wav.subarray(fmt, fmt + 4).toString("ascii") !== "fmt ") return null;
      if (wav.readUInt16LE(fmt + 10) !== 1 || wav.readUInt16LE(fmt + 22) !== 16) return null;
      const count = Math.floor((end - at - 8) / 2);
      const samples = new Float32Array(count);
      for (let i = 0; i < count; i++) samples[i] = wav.readInt16LE(at + 8 + i * 2) / 32768;
      return samples;
    }
    at += 8 + size + (size % 2);
  }
  return null;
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
 * The pre-alignment reference: about 10s, cut on a silence, with the
 * same fraction of the stored transcript. Used only when word alignment
 * cannot be produced. A failure returns the original sample.
 */
export async function trimOmniVoiceReference(
  audio: Buffer,
  transcript: string
): Promise<{ audio: Buffer; transcript: string }> {
  let dir: string | null = null;
  try {
    dir = await mkdtemp(path.join(tmpdir(), "ov-ref-"));
    const input = path.join(dir, "in");
    await writeFile(input, audio);
    const duration = await probeDuration(input);
    if (duration == null || duration <= OMNIVOICE_REFERENCE_MAX_SEC) {
      return { audio, transcript };
    }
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
    const spans = silenceSpansFromDetectLog(detect.stderr, duration);
    const window = referenceKeepWindow(duration, spans);
    if (!window) return { audio, transcript };
    const encoded = await encodeOmniVoiceReferenceSlice(audio, window.start, window.end);
    if (!encoded) return { audio, transcript };
    return {
      audio: encoded,
      transcript: transcriptForCut(transcript, window.end, duration, spans, window.start),
    };
  } catch {
    return { audio, transcript };
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
