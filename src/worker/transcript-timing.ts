import { createHash } from "node:crypto";
import { queryOne } from "@/lib/turso";
import { downloadFile, readObjectStat, uploadFile } from "@/lib/storage";
import { loadFrozenSectionOutline } from "@/lib/tts/frozen-script";
import { stripFishS2Cues } from "@/lib/tts/fish-s2-cues";
import { localWhisperAvailable, transcribeWithLocalWhisper } from "@/lib/tts/stt/local-whisper";
import { alignTranscriptSentences, type TranscriptTiming } from "@/lib/tts/stt/transcript-timing";
import type { JobSegment } from "@/lib/tts/types";

export type TranscriptTimingResult =
  | { status: "ready"; timing: TranscriptTiming }
  | { status: "pending" | "unavailable" };

const MAX_AUDIO_BYTES = 24 * 1024 * 1024;
const MAX_QUEUE = 4;
const RETRY_COOLDOWN_MS = 30_000;
const queued = new Map<string, () => Promise<void>>();
const retryAfter = new Map<string, number>();
let running: string | undefined;

function drain() {
  if (running !== undefined) return;
  const next = queued.entries().next();
  if (next.done) return;
  const [key, work] = next.value;
  queued.delete(key);
  running = key;
  void work().catch((error: unknown) => {
    if (retryAfter.size >= 64) retryAfter.delete(retryAfter.keys().next().value!);
    retryAfter.set(key, Date.now() + RETRY_COOLDOWN_MS);
    console.warn("[transcript-timing] alignment failed", error instanceof Error ? error.message : String(error));
  }).finally(() => {
    running = undefined;
    drain();
  });
}

async function readySegmentPath(jobId: string, index: number): Promise<string | null> {
  const job = await queryOne<{ segments_json: string | null }>(
    `SELECT segments_json FROM jobs WHERE id = ? AND deleted_at IS NULL
       AND job_kind = 'takehome' AND status IN ('queued', 'processing', 'ready')`,
    [jobId]
  );
  if (!job?.segments_json) return null;
  try {
    const segments: unknown = JSON.parse(job.segments_json);
    if (!Array.isArray(segments)) return null;
    const segment = (segments as (JobSegment | null)[]).find((entry) => entry?.index === index);
    if (segment?.status !== "ready" || typeof segment.path !== "string") return null;
    const prefix = `audiobooks/${jobId}/`;
    // Do not accept request paths, raw takes or full-book files. Keep older
    // section encodings eligible while limiting reads to this job's namespace.
    if (!segment.path.startsWith(prefix) ||
        !/^sections\/\d+\.(?:mp3|wav|pcm|m4a|ogg|opus)$/i.test(segment.path.slice(prefix.length))) {
      return null;
    }
    return segment.path;
  } catch {
    return null;
  }
}

function objectVersion(meta: NonNullable<Awaited<ReturnType<typeof readObjectStat>>>) {
  return meta.etag || `${meta.size}:${meta.modified.getTime()}`;
}

export async function requestTranscriptTiming(jobId: string, index: number): Promise<TranscriptTimingResult> {
  const path = await readySegmentPath(jobId, index);
  if (!path) return { status: "unavailable" };
  const [meta, frozen] = await Promise.all([readObjectStat(path), loadFrozenSectionOutline(jobId)]);
  const section = frozen?.find((candidate) => candidate.index === index);
  const readable = section && stripFishS2Cues(section.text);
  if (!meta || !meta.size || meta.size > MAX_AUDIO_BYTES || !readable?.trim()) {
    return { status: "unavailable" };
  }

  const version = objectVersion(meta);
  const digest = createHash("sha256").update(JSON.stringify([path, version, readable])).digest("hex");
  const directory = `audiobooks/${jobId}/transcript-timing`;
  const filename = `v1-${index}-${digest}.json`;
  const key = `${directory}/${filename}`;
  if (queued.has(key) || running === key) return { status: "pending" };
  const cached = await readStoredTiming(key);
  if (cached) return cached.cues.length ? { status: "ready", timing: cached } : { status: "unavailable" };
  if (!localWhisperAvailable()) return { status: "unavailable" };
  if (queued.has(key) || running === key) return { status: "pending" };
  if ((retryAfter.get(key) ?? 0) > Date.now()) return { status: "unavailable" };
  if (queued.size >= MAX_QUEUE) return { status: "pending" };
  retryAfter.delete(key);
  queued.set(key, async () => {
    // An earlier request could finish publishing while this request looked up the cache.
    if (await readStoredTiming(key)) return;
    // Recheck readiness when the job gets its turn, and the object version
    // after reading bytes so an in-place section replacement never poisons the cache.
    if (await readySegmentPath(jobId, index) !== path) return;
    const latest = await readObjectStat(path);
    if (!latest || objectVersion(latest) !== version) return;
    const audio = await downloadFile(path);
    const downloaded = await readObjectStat(path);
    if (!downloaded || objectVersion(downloaded) !== version || audio.length !== meta.size) return;
    const result = await transcribeWithLocalWhisper(audio, process.env, 120_000, { words: true });
    if (!result.ok) throw new Error(result.error);
    if (!result.audioSec || !Number.isFinite(result.audioSec) || result.audioSec <= 0 || !result.words) {
      throw new Error("Whisper word timestamps unavailable");
    }
    if (await readySegmentPath(jobId, index) !== path) return;
    const timing: TranscriptTiming = {
      durationSeconds: result.audioSec,
      cues: alignTranscriptSentences(readable, result.words, result.audioSec),
    };
    await uploadFile(directory, filename, Buffer.from(JSON.stringify(timing)), "application/json");
  });
  drain();
  return { status: "pending" };
}

async function readStoredTiming(key: string): Promise<TranscriptTiming | null> {
  if (await readObjectStat(key)) {
    try {
      const timing = JSON.parse((await downloadFile(key)).toString("utf8")) as TranscriptTiming;
      if (Number.isFinite(timing.durationSeconds) && timing.durationSeconds > 0 && Array.isArray(timing.cues)) {
        return timing;
      }
    } catch {
      // A corrupt sidecar is disposable; the source objects are authoritative.
    }
  }
  return null;
}
