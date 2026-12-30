/**
 * Runs one CPU task on this process, or asks the Modal CPU app to run it.
 *
 * `CPU_RUNNER=local` (the default, including tests) claims the row and
 * executes here, bounded by this host's CPU permits. `CPU_RUNNER=modal`
 * POSTs the task id to `MODAL_CPU_URL`. The container claims the same
 * row, reads and writes object storage, and does not share this
 * process's temp directory. A 429 leaves the task queued. A 202 holds
 * the claim for the task budget so a queued spawn is not posted again.
 */

import {
  cpuDispatchBusyMs,
  cpuDispatchWaitMs,
  cpuPlacementLeaseSeconds,
  cpuWorkBudgetSeconds,
  lateCpuObjectWaitMs,
} from "@/lib/cpu/deadlines";
import { CpuSaturatedError } from "@/lib/cpu/errors";
import {
  CPU_TASK_LEASE_SECONDS,
  CPU_TASK_MAX_ATTEMPTS,
  cancelCpuTask,
  cancelUnclaimedCpuTask,
  claimCpuTask,
  completeCpuTask,
  cpuTaskLeaseLive,
  extendCpuTaskLease,
  failCpuTask,
  getCpuTask,
  heartbeatCpuTask,
  listQueuedCpuTaskIds,
  normalizeExhaustedCpuTask,
  rejectCpuPlacement,
  releaseCpuPlacement,
  requeueCpuTask,
  type CpuTaskKind,
  type CpuTaskRow,
} from "@/lib/cpu/tasks";
import {
  isModalWorkspaceDisabled,
  modalWorkspaceDisabledActive,
  noteModalWorkspaceDisabled,
  redactModalAccount,
} from "@/lib/modal/workspace-disabled";
import { runInsideCpuTask, tryCpuSlot, type LocalCpuKind } from "@/lib/cpu/task-slot";
import { deleteFile, downloadFile, fileExists, uploadFile } from "@/lib/storage";
import { execute, executeBatch, queryOne } from "@/lib/turso";
import { isPlayableBookPath, materializeFullAudiobook } from "@/lib/tts/concat-audio";
import { PLAYBACK_CHAPTERS_NAME, SECTION_STARTS_NAME } from "@/lib/tts/frozen-script";
import { syncLiveSectionPlaylist } from "@/lib/tts/live-join";
import { finalizedChapterPath, persistFinalizedChapters } from "@/lib/player/ready-chapters";
import { chapterOverlayPath } from "@/lib/tts/chapter-overlay";
import { parseSegmentMap } from "@/lib/tts/section-index";
import { masterSectionBuffer } from "@/lib/tts/section-master";
import { masterChainForJob, masterChainFromPayload } from "@/lib/tts/master-chain";
import { encodeKokoroWavFast } from "@/lib/tts/kokoro-fast-encode";
import { isKokoroCpuProvider } from "@/lib/tts/section-size";
import type { JobSegment } from "@/lib/tts/types";
import { checkTranscriptAlignment, skipsOpeningWhisperQa, transcribeLocally } from "@/lib/tts/transcript-qa";

export type CpuRunResult =
  | "done"
  | "accepted"
  | "deferred"
  | "failed"
  | "unavailable"
  | "lost"
  | "cancelled";

/** How often a caller waiting on a Modal CPU task reads its row. */
export const CPU_ROW_POLL_MS = 250;

export function cpuRunner(): "local" | "modal" {
  return process.env.CPU_RUNNER === "modal" ? "modal" : "local";
}

function slotKind(kind: CpuTaskKind): LocalCpuKind {
  // The clone reference cut is Cohere speech-to-text, like section QA.
  if (kind === "whisper" || kind === "reference") return "whisper";
  // Text prep shares the extract slot locally. On Modal each prep dispatch
  // is its own container, so the slot is uncontended there.
  if (kind === "extract" || kind === "prep") return "extract";
  return "ffmpeg";
}

function newToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function splitKey(storagePath: string): { directory: string; filename: string } {
  const index = storagePath.lastIndexOf("/");
  if (index <= 0) return { directory: ".", filename: storagePath };
  return {
    directory: storagePath.slice(0, index),
    filename: storagePath.slice(index + 1),
  };
}

async function jobStopped(jobId: string | null): Promise<boolean> {
  if (!jobId) return false;
  const row = await queryOne<{ status: string; deleted_at: number | null }>(
    `SELECT status, deleted_at FROM jobs WHERE id = ?`,
    [jobId]
  );
  if (!row) return true;
  return row.deleted_at != null || row.status === "cancelled";
}

async function executeTask(row: CpuTaskRow): Promise<void> {
  if (row.kind === "master") await executeMaster(row);
  else if (row.kind === "whisper") await executeWhisper(row);
  else if (row.kind === "extract") await executeExtract(row);
  else if (row.kind === "reference") {
    const { executeReferenceTask } = await import("@/lib/cpu/reference-dispatch");
    await executeReferenceTask(row);
  }
  else if (row.kind === "prep") {
    const { executePrepTask } = await import("@/lib/cpu/prep-dispatch");
    await executePrepTask(row);
  }
  else throw new Error(`unknown cpu task ${row.kind}`);
}

async function executeMaster(row: CpuTaskRow): Promise<void> {
  if (!row.input_path || !row.output_path) throw new Error("master task is missing a path");
  const payload = parsePayload(row.payload_json);
  const extension = typeof payload.extension === "string" ? payload.extension : "mp3";
  const jobChain = await masterChainForJob(row.job_id);
  const chain = jobChain === "arthur" ? "arthur" : masterChainFromPayload(payload.chain, jobChain);
  const audio = await downloadFile(row.input_path);
  const catalogVoiceId = row.job_id ? await catalogVoiceIdForJob(row.job_id) : null;
  const mastered = isKokoroCpuProvider(catalogVoiceId)
    ? await encodeKokoroWavFast(audio, chain)
    : await masterSectionBuffer(audio, extension, process.env, chain);
  if (!mastered) throw new Error("mastering returned no audio");
  if (!(await heartbeatCpuTask(row.id, currentOwner(row)))) {
    throw new Error("cpu lease lost before publish");
  }
  if (await jobStopped(row.job_id)) throw new Error("job cancelled before publish");
  const key = splitKey(row.output_path);
  await uploadFile(key.directory, key.filename, mastered, "audio/mpeg");
  if (await jobStopped(row.job_id)) {
    await deleteFile(row.output_path).catch(() => undefined);
    throw new Error("job cancelled before publish");
  }
}

async function catalogVoiceIdForJob(jobId: string): Promise<string | null> {
  try {
    const row = await queryOne<{ catalog_voice_id: string | null }>(
      `SELECT catalog_voice_id FROM jobs WHERE id = ?`,
      [jobId]
    );
    return row?.catalog_voice_id ?? null;
  } catch {
    return null;
  }
}

function currentOwner(row: CpuTaskRow): string {
  return row.owner_token || "";
}

async function executeWhisper(row: CpuTaskRow): Promise<void> {
  if (!row.input_path || !row.output_path) throw new Error("whisper task is missing a path");
  const payload = parsePayload(row.payload_json);
  const source = typeof payload.sourceText === "string" ? payload.sourceText : "";
  const audio = await downloadFile(row.input_path);
  let verdict: { ok: boolean; skipped?: boolean; flags?: string[] };
  try {
    const transcript = await transcribeLocally(audio, process.env, 180_000);
    const aligned = checkTranscriptAlignment(source, transcript);
    verdict = { ok: aligned.flags.length === 0, flags: aligned.flags };
  } catch (err) {
    if (err instanceof CpuSaturatedError) throw err;
    // A missing sidecar or a transcript error keeps the take. The book
    // is not failed, matching the in-process QA rule.
    console.warn(
      `[cpu] whisper skipped for ${row.id}:`,
      err instanceof Error ? err.message : err
    );
    verdict = { ok: true, skipped: true };
  }
  if (!(await heartbeatCpuTask(row.id, currentOwner(row)))) {
    throw new Error("cpu lease lost before publish");
  }
  if (await jobStopped(row.job_id)) throw new Error("job cancelled before publish");
  const key = splitKey(row.output_path);
  await uploadFile(
    key.directory,
    key.filename,
    Buffer.from(JSON.stringify(verdict)),
    "application/json"
  );
  if (await jobStopped(row.job_id)) {
    await deleteFile(row.output_path).catch(() => undefined);
    throw new Error("job cancelled before publish");
  }
}

async function executeConcat(row: CpuTaskRow, owner: string): Promise<CpuRunResult> {
  const jobId = row.job_id;
  if (!jobId) throw new Error("concat task is missing a job");
  const job = await queryOne<{
    segments_json: string | null;
    total_sections: number | null;
    audio_storage_path: string | null;
    status: string;
    deleted_at: number | null;
  }>(`SELECT segments_json, total_sections, audio_storage_path, status, deleted_at FROM jobs WHERE id = ?`,
    [jobId]);
  if (!job || job.deleted_at != null || job.status === "cancelled") {
    throw new Error("job cancelled before concat");
  }
  const segments = parseSegmentMap(job.segments_json);
  const total = job.total_sections ?? segments.length;
  if (segments.length !== total || segments.some((segment) => segment.status !== "ready")) {
    throw new Error("concat refused: the book is not complete");
  }
  // section-publish imports this module, so the repair stays a call-time import.
  const { repairReadySectionDurations } = await import("@/lib/cpu/section-publish");
  const repaired = job.segments_json != null && (await repairReadySectionDurations(segments));
  const outputPrefix = `audiobooks/${jobId}/final/cpu-${owner}-${newToken()}`;
  let measuredDuration: number | null = null;
  const produced = await materializeFullAudiobook(jobId, segments, total, {
    allowHoles: false,
    outputPrefix,
    attemptTiming: {
      onDuration: (seconds) => { measuredDuration = seconds; },
    },
  });
  if (!produced) throw new Error("concat produced no file");

  const playable = isPlayableBookPath(produced);
  const storedPath = job.audio_storage_path;
  const missingPath =
    playable && job.status === "ready" && storedPath && !(await fileExists(storedPath))
      ? storedPath
      : null;
  const estimatedDuration = segments.reduce((sum, segment) => sum + (segment.durationSeconds ?? 0), 0);
  if (playable) {
    await persistFinalizedChapters(jobId, produced, JSON.stringify(segments), measuredDuration ?? (estimatedDuration || null));
  }
  // Publish the exact output recorded by the live claim in this write batch.
  const thisCompletion = `EXISTS (SELECT 1 FROM cpu_tasks WHERE id = ? AND status = 'done' AND output_path = ?)`;
  const [completion] = await executeBatch([
    {
      sql: `UPDATE cpu_tasks SET status = 'done', output_path = ?, owner_token = NULL,
        lease_expires_at = NULL, error_message = NULL, finished_at = unixepoch(), updated_at = unixepoch()
        WHERE id = ? AND owner_token = ? AND status = 'claimed' AND lease_expires_at > unixepoch()
          AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND deleted_at IS NULL AND status != 'cancelled')`,
      args: [produced, row.id, owner, jobId],
    },
    {
      sql: `UPDATE jobs SET audio_storage_path = ?, warning = NULL,
        download_ready_at = CASE
          WHEN status = 'ready' AND NULLIF(audio_storage_path, '') IS NULL
          THEN COALESCE(download_ready_at, unixepoch()) ELSE download_ready_at END,
        duration_seconds = COALESCE(?, duration_seconds, ?), updated_at = unixepoch()
        WHERE id = ? AND ? AND (audio_storage_path IS NULL OR audio_storage_path = '' OR audio_storage_path = ?)
          AND deleted_at IS NULL AND status != 'cancelled' AND ${thisCompletion}`,
      args: [produced, measuredDuration, estimatedDuration || null, jobId, playable, missingPath, row.id, produced],
    },
    {
      sql: `UPDATE jobs SET segments_json = ?, updated_at = unixepoch()
        WHERE id = ? AND ? AND segments_json = ?
          AND deleted_at IS NULL AND status != 'cancelled' AND ${thisCompletion}`,
      args: [JSON.stringify(segments), jobId, repaired, job.segments_json, row.id, produced],
    },
  ]);
  if (completion?.rowsAffected !== 1) {
    const outputs = [
      produced,
      `${outputPrefix}/${PLAYBACK_CHAPTERS_NAME}`,
      `${outputPrefix}/${SECTION_STARTS_NAME}`,
      chapterOverlayPath(jobId, produced),
      finalizedChapterPath(produced),
    ];
    await Promise.all(outputs.map((path) => deleteFile(path).catch(() => undefined)));
    if (await jobStopped(jobId)) throw new Error("job cancelled before concat");
    return "lost";
  }
  if (playable) {
    const playlistSegments = segments.map((segment) =>
      segment.status === "ready" && segment.path.endsWith(".mp3")
        ? { ...segment, mastered: true }
        : segment
    );
    await syncLiveSectionPlaylist(jobId, playlistSegments, { complete: true }).catch((err) => {
      console.warn(`[cpu] ${row.id} playlist update failed`, err);
    });
  }
  return "done";
}

const cpuRedispatchInflight = new Set<string>();

/**
 * Start queued CPU tasks again. Claim is the lock: a live owner is not
 * posted a second time, and a row already inside this process is skipped.
 * A concat whose output is already the book's audio file is marked done
 * and is not posted.
 */
export async function redispatchQueuedCpuTasks(): Promise<number> {
  const ids = await listQueuedCpuTaskIds();
  const started: Promise<void>[] = [];
  let count = 0;
  for (const id of ids) {
    if (cpuRedispatchInflight.has(id)) continue;
    cpuRedispatchInflight.add(id);
    count += 1;
    started.push(
      runCpuTask(id)
        .then(() => undefined)
        .catch((err) => {
          console.error(`[cpu] redispatch ${id} failed`, err);
        })
        .finally(() => {
          cpuRedispatchInflight.delete(id);
        })
    );
  }
  await Promise.all(started);
  return count;
}

async function executeExtract(row: CpuTaskRow): Promise<void> {
  const uploadId = row.upload_id;
  if (!uploadId) throw new Error("extract task is missing an upload");
  const { runExtractOnce } = await import("@/lib/uploads/extract");
  await runExtractOnce(uploadId);
}

function approvedLocalRunner(row: CpuTaskRow): boolean {
  return parsePayload(row.payload_json).approvedLocal === true;
}

function parsePayload(json: string | null): Record<string, unknown> {
  if (!json) return {};
  try {
    const parsed = JSON.parse(json) as unknown;
    if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
  } catch {
    // A bad payload fails the attempt below.
  }
  return {};
}

function logCpu(event: Record<string, unknown>): void {
  console.info(`[cpu] ${JSON.stringify(event)}`);
}

function isDispatchTimeout(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: string }).name;
  return name === "TimeoutError" || name === "AbortError";
}

/** The TCP connection never reached a container. Safe to release the placement. */
function isUnreachable(err: unknown): boolean {
  const code = (err as { cause?: { code?: string } }).cause?.code;
  return code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN";
}

function assertModalUrl(): string {
  const url = process.env.MODAL_CPU_URL?.trim();
  if (!url) throw new Error("CPU_RUNNER=modal requires MODAL_CPU_URL");
  const parsed = new URL(url);
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    throw new Error("MODAL_CPU_URL is the endpoint host, with no path");
  }
  return url;
}

/**
 * Read the row after an HTTP result. A task that is not `done` yet is
 * still in flight when its lease is live. That is not a failure and it
 * is not a reason to speak the section again.
 */
async function resultFromRow(taskId: string): Promise<CpuRunResult> {
  const row = await getCpuTask(taskId);
  if (!row) return "failed";
  if (row.status === "done") return "done";
  if (row.status === "cancelled") return "cancelled";
  if (row.status === "failed") return "failed";
  if (await cpuTaskLeaseLive(taskId)) return "accepted";
  if (row.attempts >= CPU_TASK_MAX_ATTEMPTS) return "failed";
  return "deferred";
}

async function placementBody(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 500);
  } catch {
    return "";
  }
}

/**
 * A queued concat for a ready book that already names this file. Claim
 * already owns the row. Mark it done and do not post or stitch again.
 * A null path, or a book that is still processing, still stitches: a
 * rolling full.mp3 can exist at this key before it covers the book.
 */
async function finishStoredConcat(task: CpuTaskRow, owner: string): Promise<boolean> {
  if (task.kind !== "concat" || !task.job_id || !task.output_path) return false;
  const job = await queryOne<{ audio_storage_path: string | null; status: string }>(
    `SELECT audio_storage_path, status FROM jobs WHERE id = ? AND deleted_at IS NULL`,
    [task.job_id]
  );
  if (job?.status !== "ready") return false;
  if (job.audio_storage_path !== task.output_path) return false;
  if (!(await fileExists(task.output_path))) return false;
  return completeCpuTask(task.id, owner);
}

/**
 * Place one owner, then POST. The accept timeout is not the container
 * budget. A timeout or a lost connection leaves that owner in place so
 * a late completion can still finish, owner-fenced. A 429 or a refused
 * connection releases the placement. A completed HTTP error was not
 * accepted: the attempt is undone. A disabled workspace backs off
 * instead of burning the attempt budget.
 */
async function postCpuPlacement(
  taskId: string,
  kind: CpuTaskKind,
  url: string
): Promise<CpuRunResult | "busy"> {
  const owner = newToken();
  const claimed = await claimCpuTask(
    taskId,
    owner,
    cpuPlacementLeaseSeconds(),
    cpuWorkBudgetSeconds(kind)
  );
  if (!claimed) return resultFromRow(taskId);
  const task = await getCpuTask(taskId);
  if (task && (await finishStoredConcat(task, owner))) {
    logCpu({ event: "cpu_dispatch", id: taskId, kind, result: "done", posted: false });
    return "done";
  }
  const token = process.env.MODAL_CPU_TOKEN || process.env.WORKER_SECRET || "";
  const acceptMs = cpuDispatchWaitMs(kind);
  let response: Response;
  let remoteCallRefusal: (err: unknown) => "cancelled" | "in_flight" | null = () => null;
  try {
    const imported = await import("@/lib/remote/http");
    const remoteFetch = imported.remoteFetch;
    const remoteCallStillLive = imported.remoteCallStillLive;
    remoteCallRefusal = imported.remoteCallRefusal;
    try {
      response = await remoteFetch({
        provider: "modal-cpu",
        jobId: task?.job_id ?? undefined,
        section: taskId,
        url,
        init: {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ taskId, ownerToken: owner }),
          signal: AbortSignal.timeout(acceptMs),
        },
      });
    } catch (err) {
      if (remoteCallStillLive(err) && !(err instanceof Error && err.name === "TimeoutError") && !(err instanceof Error && err.name === "AbortError")) {
        logCpu({
          event: "cpu_dispatch",
          id: taskId,
          kind,
          result: "accepted",
          error: "in_flight",
          acceptMs,
        });
        return "accepted";
      }
      throw err;
    }
  } catch (err) {
    const refusal = remoteCallRefusal(err);
    // A cancel never left this process. It is not a network error and
    // the container did not accept the POST. Keeping the placement
    // claimed it for the lease with nobody running.
    if (refusal === "cancelled") {
      await releaseCpuPlacement(taskId, owner, "remote call refused: cancelled");
      logCpu({
        event: "cpu_dispatch",
        id: taskId,
        kind,
        result: "deferred",
        error: refusal,
      });
      return "deferred";
    }
    if (isUnreachable(err)) {
      await requeueCpuTask(taskId, owner);
      logCpu({
        event: "cpu_dispatch",
        id: taskId,
        kind,
        result: "deferred",
        error: "unreachable",
      });
      return "deferred";
    }
    // Timeout, in-flight, reset, or an unknown network error: the
    // container may still accept this POST. Keep the placement.
    logCpu({
      event: "cpu_dispatch",
      id: taskId,
      kind,
      result: "accepted",
      error: isDispatchTimeout(err) ? "accept_timeout" : refusal === "in_flight" ? "in_flight" : "network",
      acceptMs,
    });
    return "accepted";
  }
  if (response.status === 429) {
    await requeueCpuTask(taskId, owner);
    return "busy";
  }
  if (response.status === 400 || response.status === 401) {
    await requeueCpuTask(taskId, owner);
    logCpu({
      event: "cpu_dispatch",
      id: taskId,
      kind,
      result: "deferred",
      http: response.status,
    });
    return "deferred";
  }
  const body = response.ok ? "" : await placementBody(response);
  if (isModalWorkspaceDisabled(body)) {
    await releaseCpuPlacement(taskId, owner, "cpu provider unavailable: workspace disabled");
    noteModalWorkspaceDisabled();
    logCpu({
      event: "cpu_dispatch",
      id: taskId,
      kind,
      result: "unavailable",
      http: response.status,
      reason: "workspace_disabled",
      detail: redactModalAccount(body).slice(0, 160),
    });
    return "unavailable";
  }
  // A 5xx (for example a container preempted mid-request) did not refuse
  // the task. Requeue it like a dropped connection; the drain posts it again.
  if (response.status >= 500) {
    await requeueCpuTask(taskId, owner);
    logCpu({
      event: "cpu_dispatch",
      id: taskId,
      kind,
      result: "deferred",
      http: response.status,
    });
    return "deferred";
  }
  if (!response.ok) {
    await rejectCpuPlacement(taskId, owner, `cpu placement rejected: HTTP ${response.status}`);
    logCpu({
      event: "cpu_dispatch",
      id: taskId,
      kind,
      result: "failed",
      http: response.status,
      posted: true,
    });
    return "failed";
  }
  // The handler no longer answers 429. Spawn can sit in Modal's queue
  // past the short placement lease, and that expiry would post again.
  await extendCpuTaskLease(taskId, owner, cpuWorkBudgetSeconds(kind));
  const result = await resultFromRow(taskId);
  logCpu({ event: "cpu_dispatch", id: taskId, kind, result, http: response.status, posted: true });
  return result;
}

async function dispatchModal(taskId: string, kind: CpuTaskKind): Promise<CpuRunResult> {
  const url = assertModalUrl();
  const busyUntil = Date.now() + cpuDispatchBusyMs();
  let attempt = 0;
  while (true) {
    if (await cpuTaskLeaseLive(taskId)) {
      logCpu({ event: "cpu_dispatch", id: taskId, kind, result: "accepted", posted: false });
      return "accepted";
    }
    if (modalWorkspaceDisabledActive()) {
      logCpu({
        event: "cpu_dispatch",
        id: taskId,
        kind,
        result: "unavailable",
        posted: false,
        reason: "workspace_disabled",
      });
      return "unavailable";
    }
    const outcome = await postCpuPlacement(taskId, kind, url);
    if (outcome !== "busy") return outcome;
    attempt += 1;
    if (Date.now() >= busyUntil) {
      logCpu({
        event: "cpu_dispatch",
        id: taskId,
        kind,
        result: "deferred",
        http: 429,
        attempts: attempt,
      });
      return "deferred";
    }
    const gap = Math.min(1_000, 200 * attempt);
    await new Promise((resolve) => setTimeout(resolve, gap));
  }
}

async function runOwned(
  taskId: string,
  owner: string,
  row: CpuTaskRow,
  releaseSlot: () => Promise<void>
): Promise<CpuRunResult> {
  const owned: CpuTaskRow = { ...row, owner_token: owner, status: "claimed" };
  const beat = setInterval(() => {
    void heartbeatCpuTask(taskId, owner).catch(() => {});
  }, 15_000);
  if (typeof beat.unref === "function") beat.unref();
  try {
    if (await jobStopped(row.job_id)) {
      await cancelCpuTask(taskId, owner);
      return "cancelled";
    }
    if (await finishStoredConcat(row, owner)) return "done";
    if (row.deadline_at != null && row.deadline_at <= Math.floor(Date.now() / 1000)) {
      await failCpuTask(taskId, owner, "cpu deadline passed before the task started");
      return "failed";
    }
    const result = await runInsideCpuTask(async () => {
      if (row.kind === "concat") return executeConcat(row, owner);
      await executeTask(owned);
      if (!(await heartbeatCpuTask(taskId, owner))) return "lost";
      return (await completeCpuTask(taskId, owner)) ? "done" : "lost";
    });
    const finished = await getCpuTask(taskId);
    logCpu({
      event: "cpu_task",
      id: taskId,
      kind: row.kind,
      result,
      attempts: finished?.attempts ?? row.attempts,
      queueSec:
        finished?.started_at != null && finished.created_at != null
          ? finished.started_at - finished.created_at
          : null,
      activeSec:
        finished?.finished_at != null && finished.started_at != null
          ? finished.finished_at - finished.started_at
          : null,
    });
    return result;
  } catch (err) {
    if (err instanceof CpuSaturatedError) {
      await requeueCpuTask(taskId, owner);
      return "deferred";
    }
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("cancelled")) {
      await cancelCpuTask(taskId, owner);
      return "cancelled";
    }
    if (message.includes("lease lost")) return "lost";
    await failCpuTask(taskId, owner, message);
    return "failed";
  } finally {
    clearInterval(beat);
    await releaseSlot();
  }
}

/**
 * Run a placement the orchestrator already owns. Does not claim a second
 * token and does not start the work when this process is not the owner.
 */
async function adoptCpuTask(
  taskId: string,
  owner: string,
  row: CpuTaskRow
): Promise<CpuRunResult> {
  const beat = await heartbeatCpuTask(taskId, owner);
  if (!beat) return "lost";
  const slot = await tryCpuSlot(slotKind(row.kind), 0);
  if (slot === null) {
    await requeueCpuTask(taskId, owner);
    return "deferred";
  }
  const release = async () => {
    if (slot !== "unavailable") await slot.release();
  };
  return runOwned(taskId, owner, row, release);
}

async function runLocal(taskId: string, existing: CpuTaskRow): Promise<CpuRunResult> {
  const slot = await tryCpuSlot(slotKind(existing.kind), 0);
  if (slot === null) return "deferred";
  const release = async () => {
    if (slot !== "unavailable") await slot.release();
  };
  const owner = newToken();
  const claimed = await claimCpuTask(
    taskId,
    owner,
    CPU_TASK_LEASE_SECONDS,
    cpuWorkBudgetSeconds(existing.kind)
  );
  if (!claimed) {
    await release();
    return resultFromRow(taskId);
  }
  // Claim writes a new deadline. The pre-claim snapshot would fail a
  // requeued row whose previous clock has already passed.
  const owned = (await getCpuTask(taskId)) ?? existing;
  return runOwned(taskId, owner, owned, release);
}

/**
 * Claim and run `taskId`, or place it on the CPU fleet. A finished row
 * returns `done` without running again. A full host returns `deferred`
 * and leaves the row queued. `accepted` means a container already owns
 * the task: the caller must not treat that as failure and must not POST
 * again. `adoptOwner` is the container path: it heartbeats the token the
 * orchestrator placed and does not take a new one.
 */
export async function runCpuTask(
  taskId: string,
  opts?: { adoptOwner?: string }
): Promise<CpuRunResult> {
  const existing = await getCpuTask(taskId);
  if (!existing) return "failed";
  if (existing.status === "done") return "done";
  if (existing.status === "cancelled") return "cancelled";
  if (existing.status === "failed") return "failed";
  if (existing.kind === "whisper" && skipsOpeningWhisperQa(existing.section_index)) {
    if (opts?.adoptOwner) await cancelCpuTask(taskId, opts.adoptOwner);
    else await cancelUnclaimedCpuTask(taskId, "whisper");
    return "cancelled";
  }
  if (
    existing.attempts >= CPU_TASK_MAX_ATTEMPTS &&
    !(await cpuTaskLeaseLive(taskId))
  ) {
    await normalizeExhaustedCpuTask(taskId);
    return "failed";
  }
  if (opts?.adoptOwner) return adoptCpuTask(taskId, opts.adoptOwner, existing);
  // Set only by the raw-remaster tool after an explicit local approval.
  // The worker does not set this on its own, and it does not switch a
  // book to another speech engine.
  if (approvedLocalRunner(existing)) return runLocal(taskId, existing);
  if (cpuRunner() === "modal") return dispatchModal(taskId, existing.kind);
  return runLocal(taskId, existing);
}

export async function readWhisperVerdict(
  outputPath: string
): Promise<{ ok: boolean; skipped?: boolean } | null> {
  if (!(await fileExists(outputPath))) return null;
  try {
    const body = JSON.parse((await downloadFile(outputPath)).toString("utf8")) as {
      ok?: boolean;
      skipped?: boolean;
    };
    return { ok: body.ok === true, skipped: body.skipped === true };
  } catch {
    return null;
  }
}

/**
 * Holds this host's ffmpeg permit around the local concat, or dispatches
 * the concat task to Modal. `deferred` means do not publish the book.
 */
export async function holdBookConcat(jobId: string): Promise<
  | { kind: "already"; path: string }
  | { kind: "deferred" }
  | { kind: "failed" }
  | { kind: "unavailable" }
  | {
      kind: "local";
      release: () => Promise<void>;
      finish: (ok: boolean, outputPath?: string) => Promise<void>;
    }
> {
  const { enqueueCpuTask } = await import("@/lib/cpu/tasks");
  const id = `concat:${jobId}`;
  const output = `audiobooks/${jobId}/full.mp3`;
  await enqueueCpuTask({
    id,
    kind: "concat",
    jobId,
    outputPath: output,
    inputPath: `audiobooks/${jobId}`,
  });
  const row = await getCpuTask(id);
  if (row?.status === "done" && row.output_path && (await fileExists(row.output_path))) {
    return { kind: "already", path: row.output_path };
  }
  if (row?.status === "failed") return { kind: "failed" };
  if (
    row &&
    row.attempts >= CPU_TASK_MAX_ATTEMPTS &&
    row.status !== "claimed" &&
    !(await cpuTaskLeaseLive(id))
  ) {
    return { kind: "failed" };
  }
  if (cpuRunner() === "modal") {
    const result = await runCpuTask(id);
    if (result === "failed") return { kind: "failed" };
    if (result === "unavailable") return { kind: "unavailable" };
    if (result === "accepted" || result === "done") {
      const deadline = Date.now() + lateCpuObjectWaitMs();
      for (;;) {
        const settled = await getCpuTask(id);
        if (settled?.status === "done" && settled.output_path && (await fileExists(settled.output_path))) {
          return { kind: "already", path: settled.output_path };
        }
        if (settled?.status === "failed") return { kind: "failed" };
        if (settled?.status !== "claimed" || Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, CPU_ROW_POLL_MS));
      }
    }
    return { kind: "deferred" };
  }
  const slot = await tryCpuSlot("ffmpeg", 0);
  if (slot === null) return { kind: "deferred" };
  const owner = newToken();
  const claimed = await claimCpuTask(id, owner);
  if (!claimed) {
    if (slot !== "unavailable") await slot.release();
    const again = await getCpuTask(id);
    if (again?.status === "done" && again.output_path && (await fileExists(again.output_path))) {
      return { kind: "already", path: again.output_path };
    }
    return { kind: "deferred" };
  }
  const claimedRow = await getCpuTask(id);
  if (claimedRow?.output_path && (await finishStoredConcat(claimedRow, owner))) {
    if (slot !== "unavailable") await slot.release();
    return { kind: "already", path: claimedRow.output_path };
  }
  let finished = false;
  return {
    kind: "local",
    release: async () => {
      if (slot !== "unavailable") await slot.release();
      if (!finished) await requeueCpuTask(id, owner);
    },
    finish: async (ok: boolean, outputPath?: string) => {
      finished = true;
      if (ok) await completeCpuTask(id, owner, outputPath);
      else await failCpuTask(id, owner, "concat failed");
    },
  };
}

export { CPU_TASK_LEASE_SECONDS };
