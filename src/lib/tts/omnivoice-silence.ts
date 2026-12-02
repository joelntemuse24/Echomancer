/**
 * OmniVoice only. The model leaves multi-second gaps in a take, and a
 * reference longer than about 10s is what upstream tells people not to send.
 * One ffmpeg `silenceremove` pass caps those gaps. The reference cut is
 * `silencedetect` plus a trim on the nearest quiet boundary.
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
 * Seconds to keep, or null when the sample is already short enough.
 * A silence that starts between 7s and 13s wins. Otherwise the cut is 10s.
 */
export function referenceCutSec(durationSec: number, silenceStarts: number[]): number | null {
  if (!(durationSec > OMNIVOICE_REFERENCE_KEEP_MAX_SEC)) return null;
  const near = silenceStarts.filter((t) => t >= 7 && t <= 13 && t < durationSec - 0.05);
  if (near.length === 0) return Math.min(OMNIVOICE_REFERENCE_TARGET_SEC, durationSec);
  let best = near[0]!;
  for (const start of near) {
    if (Math.abs(start - OMNIVOICE_REFERENCE_TARGET_SEC) < Math.abs(best - OMNIVOICE_REFERENCE_TARGET_SEC)) {
      best = start;
    }
  }
  return best;
}

/** Same fraction of the words as of the audio, so the prompt matches the cut. */
export function transcriptForCut(
  transcript: string,
  cutSec: number,
  durationSec: number
): string {
  const words = transcript.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0 || !(durationSec > 0) || cutSec >= durationSec - 0.05) {
    return transcript.trim();
  }
  const count = Math.max(
    1,
    Math.min(words.length, Math.round(words.length * (cutSec / durationSec)))
  );
  return words.slice(0, count).join(" ");
}

export function silenceStartsFromDetectLog(log: string): number[] {
  const starts: number[] = [];
  for (const match of log.matchAll(/silence_start:\s*(-?\d+(?:\.\d+)?)/g)) {
    const value = Number(match[1]);
    if (Number.isFinite(value) && value >= 0) starts.push(value);
  }
  return starts;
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

/**
 * Keep about 10s of the clone sample, ending on a silence near that mark.
 * The transcript keeps the same fraction of its words.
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
    if (duration == null || duration <= OMNIVOICE_REFERENCE_KEEP_MAX_SEC) {
      return { audio, transcript };
    }
    const detect = await withFfmpegSlot(() =>
      run(
        ffmpegBin(),
        ["-hide_banner", "-i", input, "-af", `silencedetect=noise=${SILENCE_DB}:d=0.15`, "-f", "null", "-"],
        30_000
      )
    );
    const cut = referenceCutSec(duration, silenceStartsFromDetectLog(detect.stderr));
    if (cut == null || cut >= duration - 0.05) return { audio, transcript };
    const output = path.join(dir, "out.mp3");
    const trimmed = await withFfmpegSlot(() =>
      run(
        ffmpegBin(),
        [
          "-hide_banner",
          "-y",
          "-i",
          input,
          "-t",
          cut.toFixed(3),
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
    if (trimmed.status !== 0) return { audio, transcript };
    const encoded = await readFile(output);
    if (encoded.length < 128) return { audio, transcript };
    return { audio: encoded, transcript: transcriptForCut(transcript, cut, duration) };
  } catch {
    return { audio, transcript };
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
