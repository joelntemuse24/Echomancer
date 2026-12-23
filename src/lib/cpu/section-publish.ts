/**
 * Publishes a synthesized section only when the bytes at the section
 * key are the delivery audio. When mastering is on, the provider take
 * is stored under `raw/` and a CPU task writes `sections/NNNN.mp3`.
 * A full host leaves the section `mastering` and does not copy the raw
 * take onto the section key.
 */

import { downloadFile, fileExists, readFilePrefix, readObjectStat, uploadFile } from "@/lib/storage";
import { jobAudiobookClosed } from "@/lib/jobs/job-audiobook-closed";
import {
  audioDurationSeconds,
  mp3DeclaredDurationSeconds,
  wavDeclaredDurationSeconds,
} from "@/lib/tts/mp3-duration";
import {
  padSectionIndex,
  sectionDurationForStore,
  sectionObjectName,
  upsertSegment,
  usableSectionDuration,
} from "@/lib/tts/section-index";
import { masterSectionBuffer, shouldSectionMaster } from "@/lib/tts/section-master";
import { masterChainForJob } from "@/lib/tts/master-chain";
import type { MasterChain } from "@/lib/tts/mastering";
import { kokoroContainerMasterEnabled } from "@/lib/tts/kokoro-master";
import { encodeKokoroWavFast } from "@/lib/tts/kokoro-fast-encode";
import { isEmptyOrSilentAudio } from "@/lib/tts/audio-guard";
import { skipsOpeningWhisperQa } from "@/lib/tts/transcript-qa";
import type { JobSegment } from "@/lib/tts/types";
import { noteCpuMasterWarm, runWithMasterSlots } from "@/lib/cpu/master-slots";
import { mapPool } from "@/lib/async-pool";
import {
  cpuTaskId,
  enqueueCpuTask,
  getCpuTask,
  listCpuTasksForJob,
  type CpuTaskRow,
} from "@/lib/cpu/tasks";
import { cpuTaskDeadlineRemainingMs, lateCpuObjectWaitMs } from "@/lib/cpu/deadlines";
import { waitForLateCpuOutput } from "@/lib/cpu/late-output";
import { readWhisperVerdict, runCpuTask } from "@/lib/cpu/runner";
import {
  applyStudioToSectionAudio,
  applyStudioToStoredSection,
} from "@/lib/tts/studio-publish";
import { recordPublishedSectionTake } from "@/lib/tts/studio-requeue";
import { deferWrite } from "@/lib/async-write";
import type { JobSectionOverride } from "@/lib/tts/studio-sections";

/** A Xing/Info or WAV header fits in this prefix. The rest of the file stays put. */
const DURATION_PREFIX_BYTES = 256 * 1024;

/**
 * How long concat may spend measuring missing durations. A stuck read
 * must not hold the join; sections that are still unknown keep their
 * stored value and the book is assembled anyway.
 */
const DURATION_REPAIR_BUDGET_MS = 8_000;

function durationOfBuffer(audio: Buffer): number | undefined {
  return usableSectionDuration(audioDurationSeconds(audio));
}

export async function durationOfStoredAudio(path: string): Promise<number | undefined> {
  try {
    const prefix = await readFilePrefix(path, DURATION_PREFIX_BYTES);
    const whole = prefix.length < DURATION_PREFIX_BYTES;
    if (whole) return usableSectionDuration(audioDurationSeconds(prefix));
    const declared = isWavBuffer(prefix)
      ? wavDeclaredDurationSeconds(prefix)
      : mp3DeclaredDurationSeconds(prefix);
    return usableSectionDuration(declared);
  } catch {
    return undefined;
  }
}

function looksLikeMp3(audio: Buffer): boolean {
  if (audio.length >= 3 && audio.toString("ascii", 0, 3) === "ID3") return true;
  return audio.length >= 2 && audio[0] === 0xff && (audio[1]! & 0xe0) === 0xe0;
}

function isWavBuffer(audio: Buffer): boolean {
  return (
    audio.length >= 12 &&
    audio.toString("ascii", 0, 4) === "RIFF" &&
    audio.toString("ascii", 8, 12) === "WAVE"
  );
}

/**
 * Ready sections whose stored duration is 0 or missing take the length of
 * the section file. An aborted master must not stay at 0 after the file
 * that replaced it is the real take. The read is a header prefix, and the
 * whole pass stops at the budget so concat is not waiting on the files.
 */
export async function repairReadySectionDurations(
  segments: JobSegment[],
  opts?: { budgetMs?: number }
): Promise<boolean> {
  const deadline = Date.now() + (opts?.budgetMs ?? DURATION_REPAIR_BUDGET_MS);
  let changed = false;
  for (const segment of segments) {
    if (Date.now() >= deadline) break;
    if (segment.status !== "ready" || !segment.path) continue;
    if (usableSectionDuration(segment.durationSeconds) != null) continue;
    const measured = await durationOfStoredAudio(segment.path);
    if (measured == null) continue;
    segment.durationSeconds = measured;
    changed = true;
  }
  return changed;
}

export interface SectionCommit {
  ready: boolean;
  /** Section object key when ready. Empty while the CPU task is still queued. */
  path: string;
  rawPath?: string;
  contentType: string;
  mastered: boolean;
  /** The transcript rejected the take. The caller may speak it once more. */
  regen?: boolean;
  /** The CPU workspace refused the placement. Do not speak the section again. */
  unavailable?: boolean;
  /** Length of the bytes just published. Set when this call still holds them. */
  durationSeconds?: number;
}

export async function commitSectionAudio(
  input: Parameters<typeof commitSectionAudioInner>[0]
): Promise<SectionCommit> {
  const result = await commitSectionAudioInner(input);
  if (result.ready && result.path) {
    deferWrite(
      "recordPublishedSectionTake",
      recordPublishedSectionTake({
        jobId: input.jobId,
        sectionIndex: input.index,
        path: result.path,
        text: input.sourceText,
      })
    );
  }
  return result;
}

async function commitSectionAudioInner(input: {
  jobId: string;
  index: number;
  audio: Buffer;
  extension: string;
  contentType: string;
  chain: MasterChain | "podcast" | "s2";
  qaDeferred: boolean;
  sourceText?: string;
  /**
   * Delivery MP3 of `audio`, already encoded by the provider (the Kokoro
   * container). Published straight to the section key, with no CPU task,
   * when no transcript check is pending. Local `shouldSectionMaster` does
   * not gate this: the container already wrote the delivery MP3.
   */
  premastered?: Buffer;
  /**
   * Master locally and publish ready without waiting on a CPU placement.
   * OmniVoice's solo opening sections, and Kokoro sections 0 and 1, use
   * this. A container-encoded MP3 is published as-is. If local mastering
   * fails, an MP3 take may still be stored for playback; a WAV take falls
   * through to the CPU master queue so `sections/` never mixes WAV and MP3.
   */
  playNow?: boolean;
  /**
   * Kokoro book: encode the WAV with the fast loudness-matched MP3 path instead of
   * the loudnorm chain, so the opening is not held behind two-pass mastering.
   */
  kokoroFastEncode?: boolean;
  /** Studio overrides already loaded for this tick. */
  studioOverrides?: Map<number, JobSectionOverride>;
}): Promise<SectionCommit> {
  // Lease and cancel are checked by the tick before synthesis. This read
  // overlaps mastering and is awaited again before any object is stored.
  const closed = jobAudiobookClosed(input.jobId);
  const studio = { overrides: input.studioOverrides };
  const closedCommit = (): SectionCommit => ({
    ready: false,
    path: "",
    contentType: input.contentType,
    mastered: false,
  });
  const premasteredMp3 =
    input.premastered &&
    (input.chain === "podcast" || input.chain === "arthur") &&
    !input.qaDeferred &&
    !isEmptyOrSilentAudio(input.premastered) &&
    looksLikeMp3(input.premastered)
      ? input.premastered
      : null;
  if (input.playNow && !input.qaDeferred && !isEmptyOrSilentAudio(input.audio)) {
    if (premasteredMp3) {
      const published = await applyStudioToSectionAudio(
        input.jobId,
        input.index,
        premasteredMp3,
        studio
      );
      if (await closed) return closedCommit();
      const uploaded = await uploadFile(
        `audiobooks/${input.jobId}`,
        sectionObjectName(input.index, "mp3"),
        published,
        "audio/mpeg"
      );
      return {
        ready: true,
        path: uploaded.path,
        contentType: "audio/mpeg",
        mastered: true,
        durationSeconds: durationOfBuffer(published),
      };
    }
    if (shouldSectionMaster() || input.kokoroFastEncode) {
      try {
        const mastered = input.kokoroFastEncode
          ? await encodeKokoroWavFast(input.audio, input.chain)
          : await masterSectionBuffer(
              input.audio,
              input.extension,
              process.env,
              input.chain
            );
        if (mastered && !isEmptyOrSilentAudio(mastered)) {
          const published = await applyStudioToSectionAudio(
            input.jobId,
            input.index,
            mastered,
            studio
          );
          if (await closed) return closedCommit();
          const uploaded = await uploadFile(
            `audiobooks/${input.jobId}`,
            sectionObjectName(input.index, "mp3"),
            published,
            "audio/mpeg"
          );
          return {
            ready: true,
            path: uploaded.path,
            contentType: "audio/mpeg",
            mastered: true,
            durationSeconds: durationOfBuffer(published),
          };
        }
      } catch {
        // Local CPU saturated or ffmpeg unavailable. MP3 openings can still
        // play the raw take; WAV openings fall through to the CPU master.
      }
    }
    if (input.extension === "mp3") {
      const published = await applyStudioToSectionAudio(
        input.jobId,
        input.index,
        input.audio,
        studio
      );
      if (await closed) return closedCommit();
      const uploaded = await uploadFile(
        `audiobooks/${input.jobId}`,
        sectionObjectName(input.index, "mp3"),
        published,
        "audio/mpeg"
      );
      return {
        ready: true,
        path: uploaded.path,
        contentType: "audio/mpeg",
        mastered: false,
        durationSeconds: durationOfBuffer(published),
      };
    }
  }

  if (
    input.kokoroFastEncode &&
    input.extension === "wav" &&
    !input.qaDeferred &&
    !premasteredMp3 &&
    !isEmptyOrSilentAudio(input.audio)
  ) {
    const encoded = await encodeKokoroWavFast(input.audio, input.chain);
    if (encoded && !isEmptyOrSilentAudio(encoded) && looksLikeMp3(encoded)) {
      if (await closed) return closedCommit();
      const raw = await uploadFile(
        `audiobooks/${input.jobId}`,
        `raw/${padSectionIndex(input.index)}.${input.extension}`,
        input.audio,
        input.contentType
      );
      const published = await applyStudioToSectionAudio(
        input.jobId,
        input.index,
        encoded,
        studio
      );
      if (await closed) return closedCommit();
      const uploaded = await uploadFile(
        `audiobooks/${input.jobId}`,
        sectionObjectName(input.index, "mp3"),
        published,
        "audio/mpeg"
      );
      return {
        ready: true,
        path: uploaded.path,
        rawPath: raw.path,
        contentType: "audio/mpeg",
        mastered: true,
        durationSeconds: durationOfBuffer(published),
      };
    }
  }

  if (premasteredMp3) {
    if (await closed) return closedCommit();
    const raw = await uploadFile(
      `audiobooks/${input.jobId}`,
      `raw/${padSectionIndex(input.index)}.${input.extension}`,
      input.audio,
      input.contentType
    );
    const published = await applyStudioToSectionAudio(
      input.jobId,
      input.index,
      premasteredMp3,
      studio
    );
    if (await closed) return closedCommit();
    const uploaded = await uploadFile(
      `audiobooks/${input.jobId}`,
      sectionObjectName(input.index, "mp3"),
      published,
      "audio/mpeg"
    );
    return {
      ready: true,
      path: uploaded.path,
      rawPath: raw.path,
      contentType: "audio/mpeg",
      mastered: true,
      durationSeconds: durationOfBuffer(published),
    };
  }

  const masterOn =
    shouldSectionMaster() ||
    (kokoroContainerMasterEnabled() && input.extension === "wav");
  if (!masterOn && !input.qaDeferred) {
    const published = await applyStudioToSectionAudio(
      input.jobId,
      input.index,
      input.audio,
      studio
    );
    if (await closed) return closedCommit();
    const uploaded = await uploadFile(
      `audiobooks/${input.jobId}`,
      sectionObjectName(input.index, input.extension),
      published,
      input.contentType
    );
    return {
      ready: true,
      path: uploaded.path,
      contentType: input.contentType,
      mastered: false,
      durationSeconds: durationOfBuffer(published),
    };
  }

  if (await closed) return closedCommit();
  const raw = await uploadFile(
    `audiobooks/${input.jobId}`,
    `raw/${padSectionIndex(input.index)}.${input.extension}`,
    input.audio,
    input.contentType
  );

  if (input.qaDeferred) {
    const whisperId = cpuTaskId("whisper", input.jobId, input.index);
    const verdictPath = `audiobooks/${input.jobId}/qa/${padSectionIndex(input.index)}.json`;
    await enqueueCpuTask({
      id: whisperId,
      kind: "whisper",
      jobId: input.jobId,
      sectionIndex: input.index,
      inputPath: raw.path,
      outputPath: verdictPath,
      payload: {
        sourceText: input.sourceText ?? "",
        chain: input.chain,
        extension: input.extension,
        contentType: input.contentType,
        master: masterOn,
      },
    });
    const ran = await runCpuTask(whisperId);
    if (ran !== "done") {
      return {
        ready: false,
        path: "",
        rawPath: raw.path,
        contentType: input.contentType,
        mastered: false,
      };
    }
    const verdict = await readWhisperVerdict(verdictPath);
    if (verdict && !verdict.ok && !verdict.skipped) {
      return {
        ready: false,
        path: "",
        rawPath: raw.path,
        contentType: input.contentType,
        mastered: false,
        regen: true,
      };
    }
  }

  if (!masterOn) {
    const published = await applyStudioToSectionAudio(
      input.jobId,
      input.index,
      input.audio,
      studio
    );
    if (await closed) return closedCommit();
    const uploaded = await uploadFile(
      `audiobooks/${input.jobId}`,
      sectionObjectName(input.index, input.extension),
      published,
      input.contentType
    );
    return {
      ready: true,
      path: uploaded.path,
      rawPath: raw.path,
      contentType: input.contentType,
      mastered: false,
      durationSeconds: durationOfBuffer(published),
    };
  }

  const output = `audiobooks/${input.jobId}/${sectionObjectName(input.index, "mp3")}`;
  const masterId = cpuTaskId("master", input.jobId, input.index);
  await enqueueCpuTask({
    id: masterId,
    kind: "master",
    jobId: input.jobId,
    sectionIndex: input.index,
    inputPath: raw.path,
    outputPath: output,
    payload: { chain: input.chain, extension: input.extension },
  });
  const ran = await runCpuTask(masterId);
  if (ran === "unavailable") {
    return {
      ready: false,
      path: "",
      rawPath: raw.path,
      contentType: input.contentType,
      mastered: false,
      unavailable: true,
    };
  }
  if (ran !== "done" || !(await fileExists(output))) {
    return {
      ready: false,
      path: "",
      rawPath: raw.path,
      contentType: input.contentType,
      mastered: false,
    };
  }
  if (await closed) return closedCommit();
  await applyStudioToStoredSection(input.jobId, input.index, output, studio);
  return {
    ready: true,
    path: output,
    rawPath: raw.path,
    contentType: "audio/mpeg",
    mastered: true,
    durationSeconds: await durationOfStoredAudio(output),
  };
}

/**
 * Finish CPU tasks left by a crashed tick. A mastered object is published
 * only when the task is `done` and the section key exists. Raw bytes are
 * never copied onto that key here.
 */
/**
 * Sections left `mastering` by a previous tick. Whisper still goes first,
 * one section at a time, because a failed transcript must not be mastered.
 * Masters with no open whisper run together under the same fair cap as a
 * live tick. The loop below then records whichever of those finished.
 */
async function masterReadyTogether(
  jobId: string,
  segments: JobSegment[]
): Promise<Set<number>> {
  const indexes: number[] = [];
  for (const segment of segments) {
    if (segment.status !== "mastering") continue;
    const whisper = skipsOpeningWhisperQa(segment.index)
      ? null
      : await getCpuTask(cpuTaskId("whisper", jobId, segment.index));
    if (
      whisper &&
      whisper.status !== "done" &&
      whisper.status !== "failed" &&
      whisper.status !== "cancelled"
    ) {
      continue;
    }
    indexes.push(segment.index);
  }
  if (indexes.length < 2) return new Set();
  return runWithMasterSlots(jobId, indexes, async (index) => {
    const masterId = cpuTaskId("master", jobId, index);
    const master = await getCpuTask(masterId);
    if (
      !master ||
      master.status === "done" ||
      master.status === "failed" ||
      master.status === "cancelled"
    ) {
      return;
    }
    await runCpuTask(masterId);
  });
}

function readyFromMasterFile(
  segment: JobSegment,
  outputPath: string,
  durationSeconds: number | undefined
): JobSegment {
  return {
    index: segment.index,
    path: outputPath,
    status: "ready",
    contentType: "audio/mpeg",
    mastered: true,
    rawPath: segment.rawPath,
    ...(durationSeconds != null ? { durationSeconds } : {}),
  };
}

/**
 * A file left by an earlier take is older than this attempt. The upload
 * that belongs to the attempt is written after `started_at`.
 */
async function masterFileFromThisAttempt(
  outputPath: string,
  startedAt: number | null | undefined
): Promise<boolean> {
  if (startedAt == null) return false;
  const stat = await readObjectStat(outputPath);
  if (!stat) return false;
  return stat.modified.getTime() >= startedAt * 1000 - 2_000;
}

/**
 * Rolling mid-pool adopt publishes this many newly `done` masters per pass,
 * lowest index first, so the playlist head is ready without walking every
 * later `mastering` row. A pass that still has `done` rows left returns
 * `more` and the poller runs again immediately.
 */
export const ROLLING_MASTER_ADOPT_BATCH = 32;

export type AdoptLandedMastersOptions = {
  /**
   * Rolling mid-pool: only tasks whose row is already `done`. Claimed and
   * queued tasks are skipped with no R2 HEAD. Recovery and the tick-end
   * pass omit this and still use `masterFileFromThisAttempt`.
   */
  doneOnly?: boolean;
  /** Cap this pass. Omit to adopt every eligible mastering row. */
  limit?: number;
};

/**
 * A master accept timeout returns before the container writes the file.
 * The object can still land. Publish a section whose file was written
 * after this attempt started, so a leftover object is not the take.
 *
 * Master task rows for the job are loaded in one Turso query. Rolling
 * mid-pool adoption (`doneOnly`) never HEADs a claimed or queued object.
 */
export async function adoptLandedMasters(
  jobId: string,
  segments: JobSegment[],
  opts?: AdoptLandedMastersOptions
): Promise<{ segments: JobSegment[]; changed: boolean; more: boolean }> {
  const tasks = await listCpuTasksForJob(jobId, "master");
  const byIndex = new Map<number, CpuTaskRow>();
  for (const task of tasks) {
    if (task.section_index == null) continue;
    byIndex.set(task.section_index, task);
  }

  const mastering = segments
    .filter((segment) => segment.status === "mastering")
    .slice()
    .sort((a, b) => a.index - b.index);

  const eligible: JobSegment[] = [];
  for (const segment of mastering) {
    const master = byIndex.get(segment.index);
    if (opts?.doneOnly) {
      if (master?.status === "done") eligible.push(segment);
      continue;
    }
    eligible.push(segment);
  }

  const limit =
    opts?.limit != null && Number.isFinite(opts.limit) && opts.limit >= 1
      ? Math.floor(opts.limit)
      : eligible.length;
  const batch = eligible.slice(0, limit);
  const more = eligible.length > batch.length;

  const landedRows = await mapPool(batch, Math.max(1, batch.length), (segment) =>
    landedMasterFor(jobId, segment, byIndex.get(segment.index) ?? null, {
      doneOnly: opts?.doneOnly === true,
    })
  );
  const landedByIndex = new Map<number, JobSegment>();
  for (let i = 0; i < batch.length; i += 1) {
    const landed = landedRows[i];
    if (landed) landedByIndex.set(batch[i]!.index, landed);
  }

  let changed = false;
  const next = segments.map((segment) => {
    const landed = landedByIndex.get(segment.index);
    if (!landed) return segment;
    changed = true;
    return landed;
  });
  return { segments: next, changed, more };
}

/**
 * The ready row for one `mastering` segment whose output object is stored,
 * or null while the master is still running.
 *
 * A master placement is accepted before the container writes the object, so
 * the segment row it leaves behind is `mastering`. This reads the task row
 * and its object; it never posts anything.
 */
async function landedMasterFor(
  jobId: string,
  segment: JobSegment,
  master: CpuTaskRow | null,
  opts?: { doneOnly?: boolean }
): Promise<JobSegment | null> {
  const output =
    master?.output_path || `audiobooks/${jobId}/${sectionObjectName(segment.index, "mp3")}`;
  if (opts?.doneOnly && master?.status !== "done") return null;
  const landed =
    master != null &&
    master.status !== "failed" &&
    master.status !== "cancelled" &&
    (master.status === "done"
      ? await fileExists(output)
      : await masterFileFromThisAttempt(output, master.started_at));
  if (!landed) return null;
  noteCpuMasterWarm();
  await applyStudioToStoredSection(jobId, segment.index, output);
  deferWrite(
    "recordPublishedSectionTake",
    recordPublishedSectionTake({
      jobId,
      sectionIndex: segment.index,
      path: output,
    })
  );
  const durationSeconds = sectionDurationForStore({
    hinted: segment.durationSeconds,
    measured: await durationOfStoredAudio(output),
    ready: true,
  });
  return readyFromMasterFile(segment, output, durationSeconds);
}

/**
 * Report each of this page's masters the moment its own file lands.
 *
 * `runWithMasterSlots` returns once every master of the page has been
 * **placed**, and a placement is accepted before the container writes its
 * object. Leaving the page at that point kept every playable path in the
 * batch until the end of the tick, which is the ~35s stall a listener heard
 * right after the opening.
 *
 * `onLanded` runs per section, as that section's own ffmpeg pass finishes —
 * not once for the page — so the first section to land is playable while its
 * neighbour is still mastering. Order is therefore completion order, and the
 * caller writes each row where it lands.
 *
 * The watch runs until that master task's own `deadline_at` (the section
 * budget claim already wrote). The 12s late-object window is only for a
 * POST that already timed out; a master that sits in the CPU queue and
 * then runs outlives it, and the section would stay unplayable until the
 * tick-end pass. A task that fails or is cancelled ends the watch at once.
 * A master that has not landed by its deadline is left `mastering` for
 * that later pass. Resolves with the indexes that landed.
 */
export async function adoptPageMastersAsTheyLand(
  jobId: string,
  segments: JobSegment[],
  indexes: readonly number[],
  onLanded: (segment: JobSegment) => Promise<void> | void
): Promise<number[]> {
  const wanted = new Set(indexes);
  const pending = segments.filter(
    (segment) => segment.status === "mastering" && wanted.has(segment.index)
  );
  if (pending.length === 0) return [];
  const landed: number[] = [];
  await Promise.all(
    pending.map(async (segment) => {
      const taskId = cpuTaskId("master", jobId, segment.index);
      const task = await getCpuTask(taskId);
      const stored = await waitForLateCpuOutput({
        taskId,
        outputPath: `audiobooks/${jobId}/${sectionObjectName(segment.index, "mp3")}`,
        waitMs: cpuTaskDeadlineRemainingMs(task?.deadline_at),
      });
      if (!stored) return;
      const ready = await landedMasterFor(jobId, segment, task);
      if (!ready) return;
      await onLanded(ready);
      landed.push(ready.index);
    })
  );
  return landed.sort((a, b) => a - b);
}

export async function promoteFinishedSections(
  jobId: string,
  segments: JobSegment[]
): Promise<{
  segments: JobSegment[];
  waiting: boolean;
  changed: boolean;
  unavailable?: boolean;
}> {
  const skippedMasters = await masterReadyTogether(jobId, segments);
  let waiting = false;
  // One window for every master that timed out, including a later index
  // the cold cap left queued behind the first. The lead used to be the
  // only one that was watched.
  let lateUntil = 0;
  const lateWaitMs = () => {
    if (lateUntil === 0) lateUntil = Date.now() + lateCpuObjectWaitMs();
    return Math.max(0, lateUntil - Date.now());
  };
  let changed = false;
  const next: JobSegment[] = [];
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    if (segment.status !== "mastering") {
      next.push(segment);
      continue;
    }
    const whisperId = cpuTaskId("whisper", jobId, segment.index);
    const masterId = cpuTaskId("master", jobId, segment.index);
    // A deferred opening take can resume mastering without the old transcript verdict.
    const whisper = skipsOpeningWhisperQa(segment.index) ? null : await getCpuTask(whisperId);
    if (whisper && whisper.status !== "done" && whisper.status !== "failed" && whisper.status !== "cancelled") {
      const ran = await runCpuTask(whisperId);
      if (ran === "unavailable") {
        return finishPromote(next, segments, i, segment, { waiting: true, changed, unavailable: true });
      }
      if (ran !== "done") {
        waiting = true;
        next.push(segment);
        continue;
      }
    }
    const whisperNow = whisper ? await getCpuTask(whisperId) : null;
    if (whisperNow?.status === "done" && whisperNow.output_path) {
      const verdict = await readWhisperVerdict(whisperNow.output_path);
      if (verdict && !verdict.ok && !verdict.skipped) {
        changed = true;
        next.push({
          index: segment.index,
          path: "",
          status: "retry",
          error: "transcript check asked for another take",
          rawPath: segment.rawPath,
        });
        continue;
      }
    }
    if (skippedMasters.has(segment.index)) {
      waiting = true;
      next.push(segment);
      continue;
    }
    let master = await getCpuTask(masterId);
    if (
      !master &&
      segment.rawPath &&
      (shouldSectionMaster() ||
        (kokoroContainerMasterEnabled() && extensionOf(segment.rawPath) === "wav"))
    ) {
      await enqueueCpuTask({
        id: masterId,
        kind: "master",
        jobId,
        sectionIndex: segment.index,
        inputPath: segment.rawPath,
        outputPath: `audiobooks/${jobId}/${sectionObjectName(segment.index, "mp3")}`,
        payload: {
          chain: await masterChainForJob(jobId),
          extension: extensionOf(segment.rawPath),
        },
      });
      master = await getCpuTask(masterId);
    }
    if (master && master.status !== "done" && master.status !== "failed" && master.status !== "cancelled") {
      const ran = await runCpuTask(masterId);
      if (ran === "unavailable") {
        return finishPromote(next, segments, i, segment, { waiting: true, changed, unavailable: true });
      }
      master = await getCpuTask(masterId);
      // The accept timeout returns while the container can still write
      // the section. Watch every accepted or still-queued attempt in this
      // tick, sharing one clock so a later index does not add another wave.
      if (
        master?.output_path &&
        master.status !== "done" &&
        master.status !== "failed" &&
        master.status !== "cancelled" &&
        (ran === "accepted" ||
          ((master.status === "queued" || master.status === "claimed") &&
            master.started_at != null))
      ) {
        if (await waitForLateCpuOutput({
          taskId: masterId,
          outputPath: master.output_path,
          waitMs: lateWaitMs(),
        })) {
          noteCpuMasterWarm();
          master = await getCpuTask(masterId);
        }
      }
    }
    const landedThisAttempt =
      master?.output_path != null &&
      master.status !== "failed" &&
      master.status !== "cancelled" &&
      (master.status === "done"
        ? await fileExists(master.output_path)
        : await masterFileFromThisAttempt(master.output_path, master.started_at));
    if (landedThisAttempt && master?.output_path) {
      noteCpuMasterWarm();
      await applyStudioToStoredSection(jobId, segment.index, master.output_path);
      deferWrite(
        "recordPublishedSectionTake",
        recordPublishedSectionTake({
          jobId,
          sectionIndex: segment.index,
          path: master.output_path,
        })
      );
      changed = true;
      const durationSeconds = sectionDurationForStore({
        hinted: segment.durationSeconds,
        measured: await durationOfStoredAudio(master.output_path),
        ready: true,
      });
      next.push({
        index: segment.index,
        path: master.output_path,
        status: "ready",
        contentType: "audio/mpeg",
        mastered: true,
        rawPath: segment.rawPath,
        ...(durationSeconds != null ? { durationSeconds } : {}),
      });
      continue;
    }
    if (master?.status === "failed" || master?.status === "cancelled") {
      changed = true;
      next.push({
        index: segment.index,
        path: "",
        status: "failed",
        error: master.error_message || "mastering did not finish",
        rawPath: segment.rawPath,
      });
      continue;
    }
    if (
      !master &&
      segment.rawPath &&
      !shouldSectionMaster() &&
      !(kokoroContainerMasterEnabled() && extensionOf(segment.rawPath) === "wav")
    ) {
      const audio = await downloadFile(segment.rawPath);
      const published = await applyStudioToSectionAudio(jobId, segment.index, audio);
      const extension = extensionOf(segment.rawPath);
      const uploaded = await uploadFile(
        `audiobooks/${jobId}`,
        sectionObjectName(segment.index, extension),
        published,
        "application/octet-stream"
      );
      deferWrite(
        "recordPublishedSectionTake",
        recordPublishedSectionTake({
          jobId,
          sectionIndex: segment.index,
          path: uploaded.path,
        })
      );
      changed = true;
      next.push({
        index: segment.index,
        path: uploaded.path,
        status: "ready",
        rawPath: segment.rawPath,
        mastered: false,
      });
      continue;
    }
    waiting = true;
    next.push(segment);
  }
  return foldPromote(next, waiting, changed);
}

function finishPromote(
  next: JobSegment[],
  segments: JobSegment[],
  index: number,
  current: JobSegment,
  flags: { waiting: boolean; changed: boolean; unavailable: boolean }
): { segments: JobSegment[]; waiting: boolean; changed: boolean; unavailable: boolean } {
  next.push(current);
  for (let j = index + 1; j < segments.length; j++) next.push(segments[j]!);
  return { ...foldPromote(next, flags.waiting, flags.changed), unavailable: true };
}

function foldPromote(
  next: JobSegment[],
  waiting: boolean,
  changed: boolean
): { segments: JobSegment[]; waiting: boolean; changed: boolean } {
  return {
    segments: next.reduce((acc, segment) => upsertSegment(acc, segment), [] as JobSegment[]),
    waiting,
    changed,
  };
}

/**
 * A brand-new book has not packed, published, or advanced. Nothing can
 * have been orphaned yet, so the tick skips the cpu_tasks read and the
 * raw HEADs. A crash after packing writes `total_sections` before any
 * section is spoken, so recovery still runs on that resume. A row that
 * already has segments, a later cursor, or a first-section stamp also
 * recovers.
 */
export function jobMayHaveOrphanRawSections(input: {
  segments: readonly { index: number }[];
  totalSections?: number | null;
  nextSectionIndex?: number | null;
  firstSectionAt?: number | null;
}): boolean {
  if (input.segments.length > 0) return true;
  if ((input.nextSectionIndex ?? 0) > 0) return true;
  if (input.firstSectionAt != null && Number(input.firstSectionAt) > 0) return true;
  if ((input.totalSections ?? 0) > 0) return true;
  return false;
}

/**
 * A crash after the raw upload, before the segment row was saved, must
 * not speak the section again. An existing CPU task, or a raw object at
 * the lowest hole, becomes a `mastering` row. Later holes are not
 * probed once a hole has no raw take, so a fresh book does not HEAD
 * every section.
 */
export async function recoverOrphanRawSections(input: {
  jobId: string;
  segments: JobSegment[];
  total: number;
  sectionText?: (index: number) => string;
}): Promise<{ segments: JobSegment[]; recovered: number }> {
  const seen = new Set(input.segments.map((segment) => segment.index));
  const next = [...input.segments];
  let recovered = 0;
  const { query } = await import("@/lib/turso");
  const tasks = await query<{
    section_index: number | null;
    input_path: string | null;
    kind: string;
    status: string;
  }>(
    `SELECT section_index, input_path, kind, status FROM cpu_tasks
     WHERE job_id = ? AND status != 'cancelled'`,
    [input.jobId]
  ).catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    if (/no such table/i.test(msg)) return [];
    throw err;
  });
  const taskByIndex = new Map<number, { input_path: string | null; kind: string; status: string }>();
  for (const task of tasks) {
    if (task.section_index == null) continue;
    taskByIndex.set(task.section_index, task);
  }

  const park = async (index: number, rawPath: string, hasMaster: boolean) => {
    if (
      (shouldSectionMaster() ||
        (kokoroContainerMasterEnabled() && extensionOf(rawPath) === "wav")) &&
      !hasMaster
    ) {
      await enqueueCpuTask({
        id: cpuTaskId("master", input.jobId, index),
        kind: "master",
        jobId: input.jobId,
        sectionIndex: index,
        inputPath: rawPath,
        outputPath: `audiobooks/${input.jobId}/${sectionObjectName(index, "mp3")}`,
        payload: {
          chain: await masterChainForJob(input.jobId),
          extension: extensionOf(rawPath),
          sourceText: input.sectionText?.(index) ?? "",
        },
      });
    }
    next.push({ index, path: "", status: "mastering", rawPath });
    seen.add(index);
    recovered += 1;
  };

  for (const [index, task] of taskByIndex) {
    if (seen.has(index) || index < 0 || index >= input.total) continue;
    if (!task.input_path || !(await fileExists(task.input_path))) continue;
    await park(index, task.input_path, task.kind === "master" && task.status !== "cancelled");
  }

  for (let index = 0; index < input.total; index++) {
    if (seen.has(index)) continue;
    let rawPath = "";
    for (const extension of ["wav", "mp3", "ogg"]) {
      const candidate = `audiobooks/${input.jobId}/raw/${padSectionIndex(index)}.${extension}`;
      if (await fileExists(candidate)) {
        rawPath = candidate;
        break;
      }
    }
    if (!rawPath) break;
    await park(index, rawPath, false);
  }

  return {
    segments: next.sort((a, b) => a.index - b.index),
    recovered,
  };
}

/**
 * A playNow opening can be persisted as `mastering` while `live.m3u8` is
 * still missing. That row has a mastered MP3, no `rawPath`, and no master
 * `cpu_tasks` row. `claimableIndexes` skips `mastering`, and promotion
 * looks for a raw take or a master task, so a later tick would leave the
 * section parked. When the MP3 is already stored, put the row back to
 * `ready` so the playlist can be repaired.
 */
export async function recoverHeldPlayNowSections(
  jobId: string,
  segments: JobSegment[]
): Promise<{ segments: JobSegment[]; changed: boolean }> {
  let changed = false;
  const next: JobSegment[] = [];
  for (const segment of segments) {
    const held =
      segment.status === "mastering" &&
      !segment.rawPath &&
      typeof segment.path === "string" &&
      segment.path.endsWith(".mp3");
    if (!held) {
      next.push(segment);
      continue;
    }
    const storedPath =
      segment.path ||
      `audiobooks/${jobId}/${sectionObjectName(segment.index, "mp3")}`;
    if (await fileExists(storedPath)) {
      changed = true;
      next.push({
        ...segment,
        path: storedPath,
        status: "ready",
        mastered: segment.mastered ?? true,
      });
      continue;
    }
    next.push(segment);
  }
  return { segments: next, changed };
}

function extensionOf(storagePath: string): string {
  const dot = storagePath.lastIndexOf(".");
  if (dot < 0) return "mp3";
  return storagePath.slice(dot + 1) || "mp3";
}
