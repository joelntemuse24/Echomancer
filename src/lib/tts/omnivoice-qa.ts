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
 * the section once more. The caller checks the lease before that POST
 * and again before the file is replaced. A lost lease drops the render.
 * A 429 waits and tries the same render again; it does not spend the
 * one retry. Silence or a duration the caller rejects is not stored.
 * A rolling `full.mp3` that already contains the section is left as it
 * is. The new file replaces the stored one when playback has not
 * reached that section.
 */

import os from "node:os";

import { downloadFile, uploadFile } from "@/lib/storage";
import { execute, queryOne } from "@/lib/turso";
import { isEmptyOrSilentAudio } from "@/lib/tts/audio-guard";
import { rewriteSectionCacheTake } from "@/lib/tts/section-cache";
import { transcribeWithLocalWhisper } from "@/lib/tts/stt/local-whisper";
import { checkTranscriptAlignment, skipsOpeningWhisperQa } from "@/lib/tts/transcript-qa";

export type OmniVoiceQaAudio = {
  audio: Buffer;
  contentType: string;
  durationSec?: number | null;
  /** True when the replacement is already pause-capped and fast-encoded. */
  premastered?: boolean;
  /** False when this replacement must not be stored under the `-edge55` key. */
  cacheable?: boolean;
};

export type OmniVoiceQaRender = OmniVoiceQaAudio | { busy: true } | null;

export type OmniVoiceQaJob = {
  jobId: string;
  index: number;
  sourceText: string;
  audioPath?: string;
  audio?: Buffer;
  cacheKey?: string | null;
  transcribe?: (audio: Buffer) => Promise<string | null>;
  rerender?: () => Promise<OmniVoiceQaRender>;
  /** False when this process no longer holds the take-home lease. */
  holdsLease?: () => Promise<boolean>;
  /** True when rolling or finished `full.mp3` already contains this section. */
  rollingIncludes?: () => Promise<boolean>;
  /**
   * Silence is refused here before this runs. A false result refuses the
   * swap and spends the one retry. Duration lives with the caller because
   * the calibrated rate is the book's.
   */
  judgeReplacement?: (audio: Buffer) => Promise<{ ok: boolean; durationSec: number | null }>;
  replaceable?: () => Promise<boolean>;
  replace?: (
    audio: Buffer,
    contentType: string,
    durationSec: number | null
  ) => Promise<boolean | void>;
};

type Scored = {
  wer: number | null;
  flags: string[];
  started: number;
};

type Slot = {
  job: OmniVoiceQaJob;
  env: NodeJS.ProcessEnv;
  resume?: Scored;
  busyWaits?: number;
};

const BUSY_TRIES = 3;

let active = 0;
let waiting = 0;
let delayed = 0;
const pending: Slot[] = [];
const retried = new Set<string>();
const idleWaiters: Array<() => void> = [];
const timers = new Set<ReturnType<typeof setTimeout>>();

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
  delayed = 0;
  pending.length = 0;
  retried.clear();
  idleWaiters.length = 0;
  for (const timer of timers) clearTimeout(timer);
  timers.clear();
}

export function omnivoiceQaIdle(): Promise<void> {
  if (active === 0 && waiting === 0 && pending.length === 0 && delayed === 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    idleWaiters.push(resolve);
  });
}

function noteIdle(): void {
  if (active !== 0 || waiting !== 0 || pending.length !== 0 || delayed !== 0) return;
  const waiters = idleWaiters.splice(0);
  for (const resolve of waiters) resolve();
}

function busyBackoffMs(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.OMNIVOICE_QA_BUSY_BACKOFF_MS);
  if (Number.isFinite(raw) && raw >= 0) return Math.min(30_000, raw);
  return 30_000;
}

function isBusyRender(value: OmniVoiceQaRender): value is { busy: true } {
  return value != null && "busy" in value && value.busy === true;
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

async function swapAudio(job: OmniVoiceQaJob, take: OmniVoiceQaAudio): Promise<boolean> {
  const durationSec = take.durationSec ?? null;
  let replaced = true;
  if (job.replace) {
    const result = await job.replace(take.audio, take.contentType, durationSec);
    replaced = result !== false;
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
  if (!replaced) return false;
  if (job.cacheKey && take.cacheable === true) {
    await rewriteSectionCacheTake({
      key: job.cacheKey,
      extension: "mp3",
      audio: take.audio,
      contentType: take.contentType,
      premastered: take.premastered === true,
    }).catch(() => undefined);
  }
  return true;
}

function admit(slot: Slot): void {
  const cap = omnivoiceQaConcurrency(slot.env);
  if (active < cap && waiting === 0) {
    start(slot);
    return;
  }
  if (waiting >= cap) {
    console.log(`[Job ${slot.job.jobId}] section ${slot.job.index} qa skipped: queue`);
    return;
  }
  waiting += 1;
  pending.push(slot);
}

function scheduleBusyRetry(slot: Slot, scored: Scored): void {
  const waits = (slot.busyWaits ?? 0) + 1;
  if (waits >= BUSY_TRIES) {
    logLine(slot.job.jobId, slot.job.index, scored.wer, scored.flags, "busy", Date.now() - scored.started);
    return;
  }
  delayed += 1;
  const timer = setTimeout(() => {
    timers.delete(timer);
    delayed -= 1;
    admit({ ...slot, resume: scored, busyWaits: waits });
    noteIdle();
  }, busyBackoffMs(slot.env));
  timers.add(timer);
  logLine(
    slot.job.jobId,
    slot.job.index,
    scored.wer,
    scored.flags,
    "backoff",
    Date.now() - scored.started
  );
}

async function renderReplacement(slot: Slot, scored: Scored): Promise<void> {
  const { job } = slot;
  const retryKey = `${job.jobId}:${job.index}`;
  if (retried.has(retryKey) || !job.rerender) {
    logLine(job.jobId, job.index, scored.wer, scored.flags, "open", Date.now() - scored.started);
    return;
  }
  if (!(await sectionNotReached(job))) {
    logLine(job.jobId, job.index, scored.wer, scored.flags, "keep-heard", Date.now() - scored.started);
    return;
  }
  if (job.holdsLease && !(await job.holdsLease())) {
    logLine(job.jobId, job.index, scored.wer, scored.flags, "lease", Date.now() - scored.started);
    return;
  }
  let rendered: OmniVoiceQaRender = null;
  try {
    rendered = await job.rerender();
  } catch (err) {
    console.warn(
      `[Job ${job.jobId}] section ${job.index} qa render:`,
      err instanceof Error ? err.message : err
    );
    logLine(job.jobId, job.index, scored.wer, scored.flags, "open", Date.now() - scored.started);
    return;
  }
  if (isBusyRender(rendered)) {
    scheduleBusyRetry(slot, scored);
    return;
  }
  if (!rendered?.audio) {
    logLine(job.jobId, job.index, scored.wer, scored.flags, "open", Date.now() - scored.started);
    return;
  }
  if (isEmptyOrSilentAudio(rendered.audio)) {
    retried.add(retryKey);
    logLine(job.jobId, job.index, scored.wer, scored.flags, "silent", Date.now() - scored.started);
    return;
  }
  let durationSec = rendered.durationSec ?? null;
  if (job.judgeReplacement) {
    const judged = await job.judgeReplacement(rendered.audio);
    durationSec = judged.durationSec;
    if (!judged.ok) {
      retried.add(retryKey);
      logLine(job.jobId, job.index, scored.wer, scored.flags, "duration", Date.now() - scored.started);
      return;
    }
  }
  retried.add(retryKey);
  if (!(await sectionNotReached(job))) {
    logLine(job.jobId, job.index, scored.wer, scored.flags, "keep-heard", Date.now() - scored.started);
    return;
  }
  if (job.holdsLease && !(await job.holdsLease())) {
    logLine(job.jobId, job.index, scored.wer, scored.flags, "lease", Date.now() - scored.started);
    return;
  }
  if (job.rollingIncludes && (await job.rollingIncludes())) {
    logLine(job.jobId, job.index, scored.wer, scored.flags, "rolling", Date.now() - scored.started);
    return;
  }
  try {
    const swapped = await swapAudio(job, { ...rendered, durationSec });
    if (!swapped) {
      logLine(job.jobId, job.index, scored.wer, scored.flags, "lease", Date.now() - scored.started);
      return;
    }
  } catch (err) {
    console.warn(
      `[Job ${job.jobId}] section ${job.index} qa swap:`,
      err instanceof Error ? err.message : err
    );
    logLine(job.jobId, job.index, scored.wer, scored.flags, "open", Date.now() - scored.started);
    return;
  }
  logLine(job.jobId, job.index, scored.wer, scored.flags, "swap", Date.now() - scored.started);
}

async function runOmniVoiceSectionQa(slot: Slot): Promise<void> {
  if (slot.resume) {
    await renderReplacement(slot, slot.resume);
    return;
  }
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
  const scored: Scored = {
    wer: aligned.wer,
    flags: aligned.flags,
    started,
  };
  if (!fail) {
    logLine(job.jobId, job.index, scored.wer, scored.flags, "keep", Date.now() - started);
    return;
  }
  await renderReplacement(slot, scored);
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
  if (skipsOpeningWhisperQa(job.index)) return "skipped";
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
