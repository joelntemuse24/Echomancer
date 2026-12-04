/**
 * OmniVoice transcript QA. It starts after the section file is already
 * stored, on a process-wide queue, and the tick does not await it.
 *
 * `TTS_SECTION_QA_ENABLED` does not apply here. `OMNIVOICE_SECTION_QA=0`
 * turns this queue off. Concurrency is `OMNIVOICE_QA_CONCURRENCY` when
 * set, otherwise one or two jobs sized to this machine's CPUs, and never
 * more than two. A section that arrives while that many are already
 * waiting is skipped.
 *
 * A skip or repeat of six or more words, or word error over 15%, renders
 * the section once more. The new file replaces the stored one when
 * playback has not reached that section.
 */

import os from "node:os";

import { downloadFile, uploadFile } from "@/lib/storage";
import { execute, queryOne } from "@/lib/turso";
import { writeSectionCache } from "@/lib/tts/section-cache";
import { transcribeWithLocalWhisper } from "@/lib/tts/stt/local-whisper";
import { checkTranscriptAlignment } from "@/lib/tts/transcript-qa";

export type OmniVoiceQaAudio = { audio: Buffer; contentType: string };

export type OmniVoiceQaJob = {
  jobId: string;
  index: number;
  sourceText: string;
  audioPath?: string;
  audio?: Buffer;
  cacheKey?: string | null;
  transcribe?: (audio: Buffer) => Promise<string | null>;
  rerender?: () => Promise<OmniVoiceQaAudio | null>;
  replaceable?: () => Promise<boolean>;
  replace?: (audio: Buffer, contentType: string) => Promise<void>;
};

type Slot = {
  job: OmniVoiceQaJob;
  env: NodeJS.ProcessEnv;
};

let active = 0;
let waiting = 0;
const pending: Slot[] = [];
const retried = new Set<string>();
const idleWaiters: Array<() => void> = [];

export function omnivoiceQaEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMNIVOICE_SECTION_QA !== "0";
}

/** One or two Whisper jobs. An explicit value is clamped to that range. */
export function omnivoiceQaConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.OMNIVOICE_QA_CONCURRENCY);
  if (Number.isFinite(raw) && raw >= 1) return Math.max(1, Math.min(2, Math.floor(raw)));
  const cpus =
    typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  return Math.max(1, Math.min(2, Math.max(1, cpus - 1)));
}

export function omnivoiceQaDepth(): { active: number; waiting: number } {
  return { active, waiting };
}

export function resetOmniVoiceQaForTests(): void {
  active = 0;
  waiting = 0;
  pending.length = 0;
  retried.clear();
  idleWaiters.length = 0;
}

export function omnivoiceQaIdle(): Promise<void> {
  if (active === 0 && waiting === 0 && pending.length === 0) return Promise.resolve();
  return new Promise((resolve) => {
    idleWaiters.push(resolve);
  });
}

function noteIdle(): void {
  if (active !== 0 || waiting !== 0 || pending.length !== 0) return;
  const waiters = idleWaiters.splice(0);
  for (const resolve of waiters) resolve();
}

function logLine(
  jobId: string,
  index: number,
  wer: number | null,
  flags: string[],
  action: string,
  ms: number
): void {
  console.log(
    `[Job ${jobId}] section ${index} qa wer=${wer == null ? "-" : wer.toFixed(3)} flags=${
      flags.length ? flags.join(",") : "-"
    } action=${action} via=local ms=${Math.max(0, Math.round(ms))}`
  );
}

export function omnivoiceSectionReplaceable(input: {
  index: number;
  sectionIndex: number | null;
  positionSeconds: number | null;
  durations: Array<number | null>;
}): boolean {
  if (input.sectionIndex != null && Number.isFinite(input.sectionIndex)) {
    return input.sectionIndex < input.index;
  }
  if (input.positionSeconds == null || !(input.positionSeconds > 0)) return true;
  let start = 0;
  for (let i = 0; i < input.index; i++) {
    const duration = input.durations[i];
    if (duration == null || !(duration > 0)) return false;
    start += duration;
  }
  return input.positionSeconds + 1 < start;
}

function durationsFromSegments(raw: string | null): Array<number | null> {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as Array<{ index?: number; durationSeconds?: number }>;
    if (!Array.isArray(parsed)) return [];
    const durations: Array<number | null> = [];
    for (const segment of parsed) {
      if (typeof segment?.index !== "number") continue;
      const duration = segment.durationSeconds;
      durations[segment.index] = typeof duration === "number" && duration > 0 ? duration : null;
    }
    return durations;
  } catch {
    return [];
  }
}

async function sectionNotReached(job: OmniVoiceQaJob): Promise<boolean> {
  if (job.replaceable) return job.replaceable();
  try {
    const row = await queryOne<{
      section_index: number | null;
      position_seconds: number | null;
      segments_json: string | null;
    }>(
      `SELECT p.section_index AS section_index, p.position_seconds AS position_seconds,
              j.segments_json AS segments_json
       FROM playback_positions p
       JOIN jobs j ON j.id = p.job_id
       WHERE p.job_id = ?
       ORDER BY p.updated_at DESC LIMIT 1`,
      [job.jobId]
    );
    if (!row) return true;
    return omnivoiceSectionReplaceable({
      index: job.index,
      sectionIndex: row.section_index == null ? null : Number(row.section_index),
      positionSeconds: row.position_seconds == null ? null : Number(row.position_seconds),
      durations: durationsFromSegments(row.segments_json),
    });
  } catch {
    return true;
  }
}

async function swapAudio(job: OmniVoiceQaJob, take: OmniVoiceQaAudio): Promise<void> {
  if (job.replace) {
    await job.replace(take.audio, take.contentType);
  } else if (job.audioPath) {
    const slash = job.audioPath.lastIndexOf("/");
    const directory = slash >= 0 ? job.audioPath.slice(0, slash) : "";
    const filename = slash >= 0 ? job.audioPath.slice(slash + 1) : job.audioPath;
    await uploadFile(directory, filename, take.audio, take.contentType);
    await execute(
      `UPDATE jobs SET updated_at = unixepoch() WHERE id = ? AND deleted_at IS NULL`,
      [job.jobId]
    ).catch(() => undefined);
  }
  if (job.cacheKey) {
    await writeSectionCache(job.cacheKey, "mp3", take.audio, take.contentType).catch(
      () => undefined
    );
  }
}

async function runOmniVoiceSectionQa(slot: Slot): Promise<void> {
  const { job, env } = slot;
  const started = Date.now();
  const bytes = job.audio ?? (job.audioPath ? await downloadFile(job.audioPath) : null);
  if (!bytes) {
    console.log(`[Job ${job.jobId}] section ${job.index} qa skipped: whisper`);
    return;
  }
  const heard = job.transcribe
    ? await job.transcribe(bytes)
    : await transcribeWithLocalWhisper(bytes, env, 180_000).then((result) =>
        result.ok ? result.text : null
      );
  if (!heard) {
    console.log(`[Job ${job.jobId}] section ${job.index} qa skipped: whisper`);
    return;
  }
  const aligned = checkTranscriptAlignment(job.sourceText, heard);
  const fail =
    aligned.flags.includes("wer") ||
    aligned.flags.includes("skip") ||
    aligned.flags.includes("repeat");
  if (!fail) {
    logLine(job.jobId, job.index, aligned.wer, aligned.flags, "keep", Date.now() - started);
    return;
  }
  const retryKey = `${job.jobId}:${job.index}`;
  if (retried.has(retryKey) || !job.rerender) {
    logLine(job.jobId, job.index, aligned.wer, aligned.flags, "open", Date.now() - started);
    return;
  }
  if (!(await sectionNotReached(job))) {
    logLine(job.jobId, job.index, aligned.wer, aligned.flags, "keep-heard", Date.now() - started);
    return;
  }
  retried.add(retryKey);
  const again = await job.rerender().catch(() => null);
  if (!again) {
    logLine(job.jobId, job.index, aligned.wer, aligned.flags, "open", Date.now() - started);
    return;
  }
  if (!(await sectionNotReached(job))) {
    logLine(job.jobId, job.index, aligned.wer, aligned.flags, "keep-heard", Date.now() - started);
    return;
  }
  try {
    await swapAudio(job, again);
  } catch (err) {
    console.warn(
      `[Job ${job.jobId}] section ${job.index} qa swap:`,
      err instanceof Error ? err.message : err
    );
    logLine(job.jobId, job.index, aligned.wer, aligned.flags, "open", Date.now() - started);
    return;
  }
  logLine(job.jobId, job.index, aligned.wer, aligned.flags, "swap", Date.now() - started);
}

function start(slot: Slot): void {
  active += 1;
  void runOmniVoiceSectionQa(slot)
    .catch((err) => {
      console.warn(
        `[Job ${slot.job.jobId}] section ${slot.job.index} qa skipped:`,
        err instanceof Error ? err.message : err
      );
    })
    .finally(() => {
      active -= 1;
      pump(slot.env);
      noteIdle();
    });
}

function pump(env: NodeJS.ProcessEnv): void {
  const cap = omnivoiceQaConcurrency(env);
  while (active < cap && pending.length > 0) {
    const slot = pending.shift();
    if (!slot) break;
    waiting -= 1;
    start(slot);
  }
}

/**
 * Returns immediately. The caller has already published the section.
 * `"skipped"` means this section will not be transcribed.
 */
export function enqueueOmniVoiceSectionQa(
  job: OmniVoiceQaJob,
  env: NodeJS.ProcessEnv = process.env
): "queued" | "skipped" {
  if (!omnivoiceQaEnabled(env)) {
    console.log(`[Job ${job.jobId}] section ${job.index} qa skipped: omnivoice off`);
    return "skipped";
  }
  const cap = omnivoiceQaConcurrency(env);
  if (active < cap && waiting === 0) {
    start({ job, env });
    return "queued";
  }
  if (waiting >= cap) {
    console.log(`[Job ${job.jobId}] section ${job.index} qa skipped: queue`);
    return "skipped";
  }
  waiting += 1;
  pending.push({ job, env });
  return "queued";
}
