/**
 * Take-home generation: split the book, synthesize section by section, store
 * each one on R2, then assemble a single downloadable file.
 *
 * ## Why this is shaped like a queue instead of a loop
 *
 * A novel cannot be synthesized inside one serverless invocation, so a job is
 * advanced in **ticks** (K sections) grouped into **waves** (as many ticks as
 * one invocation's time budget allows). Progress lives in the `jobs` row
 * (`next_section_index`, `segments_json`), so any later invocation can pick the
 * job up exactly where the last one stopped.
 *
 * ## Who runs the work
 *
 * Primary host: always-on VM worker (`src/worker/takehome-server.ts`).
 * The process imports this module in-process — it never HTTP `/process`.
 * Vercel `POST /api/jobs/[id]/process` and `GET /api/cron/process-jobs` remain
 * as operator fallbacks. Production sets `TTS_POLL_NUDGE_BUDGET_MS=0` so
 * Library/Player polls never synthesize.
 *
 * ## Leases, not timeouts
 *
 * Two workers must never synthesize the same section: that bills the account
 * twice and races on `segments_json`. A worker claims a job by writing a random
 * `processing_lease_token` with an expiry, then **heartbeats** while it works.
 * Every progress write is conditioned on still holding that token, so a worker
 * whose lease was reclaimed (because it hung) cannot clobber its successor.
 * A purely time-based "stale after 75s" rule could not tell a hung worker from
 * a slow one, and double-synthesized any section that took longer than that.
 */

import { deleteFile, downloadFile, fileExists, uploadFile } from "@/lib/storage";
import { deferWrite, flushDeferredWrites } from "@/lib/async-write";
import { execute, query, queryOne } from "@/lib/turso";
import { isWorkerLoopFatal, withTransientDbRetry } from "@/lib/transient-error";
import { recordTakehomeUsage } from "@/lib/billing/usage";
import { getPlan, monthlyUsage } from "@/lib/billing/store";
import { refusalForBook } from "@/lib/billing/guard";
import { getCatalogVoice } from "@/lib/tts/catalog";
import { isStockProvider, resolveStockAdapter } from "@/lib/tts/providers";
import {
  cloneTakeIsTruncated,
  ModalCloneReferenceError,
  cloneAudioMs,
  clonePlanningBufferMs,
} from "@/lib/tts/clone-reference";
import {
  CpuProviderUnavailableError,
  MASTERING_UNFINISHED_MESSAGE,
  MODAL_WORKSPACE_DISABLED_MESSAGE,
  ModalWorkspaceDisabledError,
} from "@/lib/modal/workspace-disabled";
import { incompleteAudiobookMessage, userFriendlyError } from "@/lib/errors-ui";
import { omnivoiceSectionCacheText } from "@/lib/tts/omnivoice-silence";
import { omnivoiceSpeechSpeed } from "@/lib/tts/omnivoice-align";
import {
  ensureOmniVoiceReference,
  type OmniVoicePrepared,
} from "@/lib/tts/omnivoice-reference";
import {
  chainOmniVoiceBatches,
  scanOmniVoiceSectionCache,
  type OmniVoiceStageHooks,
} from "@/lib/tts/omnivoice-dispatch";
import {
  OMNIVOICE_OPENING_SECTION_CHARS,
  OMNIVOICE_SECOND_SECTION_CHARS,
  omnivoicePlaysBeforeMaster,
  omnivoiceMissLimit,
  adaptiveOmniVoiceBatchRows,
  omnivoiceBatchRows,
  omnivoiceConfigured,
  omnivoiceSectionChars,
  omnivoiceCacheVariant,
  OMNIVOICE_COLD_HOLD_SEC,
  OMNIVOICE_COLD_RETRY_BUDGET_MS,
  omnivoiceTimeoutHoldSec,
  omnivoiceTimeoutMs,
} from "@/lib/tts/providers/omnivoice-config";
import {
  awaitOmniVoiceWarm,
  finishOmniVoicePrewarm,
  holdOmniVoiceWarmDuringPrep,
  joinOmniVoicePrewarm,
} from "@/lib/tts/omnivoice-prewarm";
import {
  OmniVoiceBusyError,
  OmniVoiceCancelledError,
  OmniVoiceColdError,
  OmniVoiceProviderError,
  abortOmniVoiceFetches,
  omnivoiceSeed,
  synthesizeOmniVoiceBatch,
} from "@/lib/tts/providers/omnivoice";
import { warmCpuForBookJoin } from "@/lib/capacity/warm";
import {
  beginKokoroGpuWarm,
  holdKokoroGpuWarmDuringPrep,
  kokoroGpuWarmReady,
} from "@/lib/tts/kokoro-gpu-warm";
import {
  effectiveClonePin,
  LOCAL_CLONE_OMNIVOICE_REQUIRED,
  parseCloneProviderPin,
  RETIRED_CLONE_ENGINE_MESSAGE,
  type CloneProviderChoice,
} from "@/lib/tts/clone-provider-pin";
import { CLONE_ENGINE_FAILED } from "@/lib/ux-copy";
export {
  effectiveClonePin,
  parseCloneProviderPin,
  resolveCloneProviderPin,
  type CloneProviderChoice,
} from "@/lib/tts/clone-provider-pin";
import {
  loadFrozenScript,
  buildAndPersistFrozenScript,
  ensurePlaybackChapters,
  uploadIdFromContentPath,
} from "@/lib/tts/frozen-script";
import { readUploadChapters } from "@/lib/uploads/chapters-store";
import {
  narrationScriptForSynthesis,
  omnivoiceSpokenSection,
  usesNarrationPauseScript,
} from "@/lib/tts/narration-script";
import { enqueueOmniVoiceSectionQa } from "@/lib/tts/omnivoice-qa";
import {
  fishPerformanceEnabled,
  fishSectionCacheText,
  type PerformanceMark,
} from "@/lib/tts/fish-performance";
import {
  deliveryUserInputFromUnknown,
  resolveDeliverySettings,
  type ResolvedDeliverySettings,
} from "@/lib/tts/delivery-settings";
import {
  DEFAULT_NARRATION_SPEED,
  calibrateNarrationSpeed,
  fishSpeedForRequest,
  initialNarrationSpeed,
  kokoroSpeedForRequest,
  wordCount,
} from "@/lib/tts/narration-pace";
import type { FrozenSection, JobSegment, SectionJoinKind } from "@/lib/tts/types";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";
import {
  isPlayableBookPath,
  isSectionStoragePath,
  materializeFullAudiobook,
} from "@/lib/tts/concat-audio";
import { finalizedChapterPath, persistFinalizedChapters } from "@/lib/player/ready-chapters";
import { refreshChapterOverlayForJob } from "@/lib/tts/chapter-overlay";
import {
  isRetiredGeorgeSynthesis,
  isRetiredGoogleSynthesis,
} from "@/lib/tts/standard-voice";
import { hydrateStudioSections } from "@/lib/tts/studio-hydrate";
import { scheduleDialogueDetection } from "@/lib/tts/studio-detect";
import {
  studioCastCacheSuffix,
  synthesizeMultiVoiceSection,
} from "@/lib/tts/studio-multivoice";
import type { StudioAssignment } from "@/lib/tts/studio";
import type { JobSectionOverride } from "@/lib/tts/studio-sections";
import { kokoroCacheVariantWithDictionary } from "@/lib/tts/kokoro-pronunciation";
import {
  activePronunciationEntries,
  applyPronunciationDictionary,
  pronunciationCacheSuffix,
  type PronunciationEntry,
} from "@/lib/tts/pronunciation-dict";
import { heartCacheVariant } from "@/lib/tts/heart-voice";
import {
  drewCacheVariant,
  DREW_PROSODY_CPU_BLOCKED,
  isKokoroRuntimeMismatch,
  kokoroFaultBudgetSpent,
  kokoroFaultGaveUp,
  KOKORO_RUNTIME_MISMATCH_HOLD_SEC,
} from "@/lib/tts/drew-voice";
import {
  arthurCacheVariant,
  ARTHUR_PROSODY_CPU_BLOCKED,
} from "@/lib/tts/arthur-voice";
import {
  KOKORO_FUJISAKI_CPU_BLOCKED,
  kokoroFujisakiCpuBlocked,
  kokoroFujisakiEnabled,
} from "@/lib/tts/kokoro-fujisaki";
import { releaseJobFlights, RemoteCallRefused } from "@/lib/remote/layer";
import {
  sowellCacheVariant,
  sowellBookLanes,
  sowellCallCap,
} from "@/lib/tts/sowell-voice";
import {
  isKokoroBusyError,
  KOKORO_BUSY_HOLD_SEC,
  waitKokoroBusyRetry,
} from "@/lib/tts/kokoro-busy";
import {
  kokoroLiveInFlightLimit,
  noteKokoroBusy,
  noteKokoroTakeOk,
} from "@/lib/tts/kokoro-inflight";
import {
  kokoroGpuOpeningLaneBudget,
  kokoroOpeningLaneBudget,
  planKokoroBookLanes,
  runRollingRenderPool,
} from "@/lib/tts/kokoro-pool";
import {
  claimKokoroLocalOpenerSlot,
  kokoroLocalOpenerBusy,
  kokoroLocalOpenerConfigured,
  kokoroLocalOpenerEnvSkipReason,
  readyKokoroLocalOpener,
  releaseKokoroLocalOpenerSlot,
  synthesizeKokoroLocalOpener,
} from "@/lib/tts/kokoro-local-opener";
import { CpuBacklogError, CpuSaturatedError } from "@/lib/cpu/errors";
import { cpuYieldSeconds } from "@/lib/cpu/deadlines";
import { holdBookConcat } from "@/lib/cpu/runner";
import {
  awaitLiveJoin,
  extendLiveJoin,
  kokoroSkipsWorkerLiveJoin,
  finalizeLiveJoin,
  isLiveJoinTimedOut,
  liveJoinAwaitMs,
  liveJoinCovers,
  liveJoinIncludesSection,
  livePlaylistWritten,
  playlistUsesSectionParts,
  resumeLiveJoin,
  sealLiveJoinUploads,
  supersedeLiveJoin,
  syncLiveSectionPlaylist,
  withDeadline,
} from "@/lib/tts/live-join";
import { masterSlotCap, runWithMasterSlots } from "@/lib/cpu/master-slots";
import {
  commitSectionAudio,
  adoptLandedMasters,
  adoptPageMastersAsTheyLand,
  promoteFinishedSections,
  recoverHeldPlayNowSections,
  jobMayHaveOrphanRawSections,
  recoverOrphanRawSections,
  repairReadySectionDurations,
  ROLLING_MASTER_ADOPT_BATCH,
} from "@/lib/cpu/section-publish";
import {
  cpuTaskId,
  getCpuTask,
  reopenCpuTaskForRaw,
  requeueExpiredCpuTasks,
} from "@/lib/cpu/tasks";
import { runInsideCpuTask } from "@/lib/cpu/task-slot";
import { isEmptyOrSilentAudio } from "@/lib/tts/audio-guard";
import {
  catalogMaxForStoredProvider,
  FISH_HARD_MAX_CHARS,
  hardMaxCharsForModel,
  isKokoroCpuProvider,
  kokoroCpuSectionPlan,
  maxCharsForModel,
} from "@/lib/tts/section-size";
import {
  allIndexesReady,
  modalPinNeedsSynthesis,
  restoreModalStoredTakes,
  claimIndexSet,
  claimableIndexes,
  retryableHoleIndexes,
  unattemptedIndexes,
  createAsyncMutex,
  lowestUnclaimedAfter,
  lowestUnreadyIndex,
  nextClaimableIndex,
  parseSegmentMap,
  readyCount,
  readyIndexSet,
  sectionDurationForStore,
  sectionObjectName,
  runIndexBoundFanout,
  runRollingIndexPool,
  upsertSegment,
  usableSectionDuration,
} from "@/lib/tts/section-index";
import { narrationProgressPercent } from "@/lib/tts/narration-progress";
import {
  readSectionCache,
  rewriteSectionCacheTake,
  sectionCacheIsPremastered,
  sectionCacheKey,
  writeSectionCache,
} from "@/lib/tts/section-cache";
import {
  FISH_ACCOUNT_CONCURRENCY,
  takehomeFanoutCap,
  withFishSlot,
} from "@/lib/tts/fish-slots";
import {
  enterKokoroGpuBook,
  kokoroGpuEnabled,
  kokoroGpuHedgeTimeoutMs,
  KOKORO_GPU_HEDGE_TIMEOUT_MS,
  kokoroGpuRequiredForDrewProsody,
  kokoroGpuLaneBudget,
  leaveKokoroGpuBook,
  releaseKokoroGpuFleetSlot,
  synthesizeKokoroGpu,
  tryAcquireKokoroGpuFleetSlot,
} from "@/lib/tts/providers/kokoro-gpu";
import {
  bindEdgeGoogleGate,
  createInFlightGate,
  edgeGoogleInFlightLimit,
  edgeGoogleSectionConcurrency,
  isEdgeOrGoogleProvider,
  isUpstreamThrottle,
  noteEdgeGoogleThrottle,
  type InFlightGate,
} from "@/lib/tts/section-concurrency";
import {
  cloneGpuWaitExcludedSql,
  markTakehomeServed,
  takehomeAdmissionSql,
  takehomeClaimSql,
  takehomeGlobalActiveCap,
  takehomeInflightCap,
} from "@/lib/jobs/takehome-fairness";
import { effectiveOrchestratorConcurrency } from "@/worker/concurrency";
import {
  holdEdgeSectionSlot,
  holdNamedProviderSlot,
  KOKORO_SLOT_WAIT_MS,
  paradeeSharedCap,
  ProviderSlotBusyError,
  readProviderThrottle,
  releaseProviderSlotsForOwner,
  renewTakehomeProviderSlots,
} from "@/lib/tts/provider-slots";
import { takehomeLeaseContext } from "@/lib/tts/takehome-lease-context";
import { edgeSectionBudgetMs } from "@/lib/tts/edge-tts";
import { FishRateLimitError } from "@/lib/tts/providers/fish";
import type { FishLatency } from "@/lib/tts/providers/fish";
import {
  audioDurationSeconds,
  charsPerSec,
  durationDrift,
  qaRegenerationBudgetMs,
  seedSpeechRateFromReference,
  settleSectionTake,
  settleTakeWithoutTranscript,
  spokenCharCount,
  type SpeechRate,
} from "@/lib/tts/transcript-qa";
import {
  guardSectionSqueaks,
  resolveSqueakGuard,
  type SqueakGuardContext,
} from "@/lib/tts/section-squeak-guard";
import {
  getUploadByStoragePath,
  uploadStatus,
} from "@/lib/turso/uploads";
import { estimatePriceEur } from "@/lib/tts/pricing";

/** How long a claim survives without a heartbeat. */
export const LEASE_TTL_SECONDS = Number(
  process.env.TTS_LEASE_TTL_SECONDS || "90"
);

/**
 * Production default: Library/Player polls are read-only. The VM worker
 * runs Whole book. Set a positive value only for local-without-a-worker.
 */
export const DEFAULT_POLL_NUDGE_BUDGET_MS = 0;

/** VM wave budget — minutes, not the 45s Hobby poll nudge. */
export const DEFAULT_VM_WAVE_BUDGET_MS = 900_000;

/** Hard ceiling so a mis-set env cannot blow past route maxDuration. */
export const MAX_POLL_NUDGE_BUDGET_MS = 45_000;

/**
 * Reserve time to park progress before the function is killed.
 * Must stay well below short poll-nudge budgets — the previous flat 8s reserve
 * made an 8s nudge park before section 0 ever started.
 */
export function tickWriteHeadroomMs(remainingMs: number): number {
  if (remainingMs <= 0) return 0;
  if (remainingMs <= 12_000) {
    return Math.min(800, Math.floor(remainingMs * 0.1));
  }
  if (remainingMs <= 60_000) return 2_000;
  return 8_000;
}

function pollNudgeBudgetMs(): number {
  const raw = process.env.TTS_POLL_NUDGE_BUDGET_MS;
  if (raw === undefined || raw === "") return DEFAULT_POLL_NUDGE_BUDGET_MS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_POLL_NUDGE_BUDGET_MS;
  if (n <= 0) return 0;
  return Math.min(n, MAX_POLL_NUDGE_BUDGET_MS);
}

/** Heartbeat interval — comfortably inside the TTL so one slow write is fine. */
const LEASE_HEARTBEAT_MS = Math.max(
  5_000,
  Math.floor((LEASE_TTL_SECONDS * 1000) / 3)
);

/**
 * Fish runs near 37 characters a second in production (about 216–250s for an
 * 8,000–9,200 character section). Budget at 10 characters a second plus a
 * minute so a full section is not aborted. The clock starts after the account
 * slot is acquired; queue time is not part of this budget.
 */
const FISH_ATTEMPT_CHARS_PER_SEC = 10;
const FISH_ATTEMPT_SLACK_MS = 60_000;
/**
 * Wall clock for one synthesize attempt. Fish and the other non-Edge adapters
 * use the generous speech rate. Edge covers every chunk wave and
 * retry inside {@link edgeSectionBudgetMs}, so the outer abort cannot fire
 * before the last chunk attempt.
 */
export function sectionAttemptBudgetMs(providerId: string, text: string): number {
  if (providerId === "edge") {
    return edgeSectionBudgetMs(text);
  }
  if (providerId === "paradee") {
    return paradeeAttemptBudgetMs(text.length);
  }
  return fishAttemptBudgetMs(text.length);
}

/**
 * First L4 attempt in a tick may wait for a cold container. Snapshot restore
 * itself is a few seconds. The wait that matters is Modal's queue: on
 * 2026-12-29 job `b944bd52` the first section-0 input sat queued for 482 s
 * before the container started. A 150 s abort did not cancel that input, and
 * the next tick posted the same section again.
 *
 * An unconfirmed attempt therefore keeps the section clock only as a floor
 * and otherwise waits until the wave deadline. There is no separate cold
 * cap. A confirmed L4 keeps the ordinary section clock.
 *
 * This long budget is kept ONLY when `gpuRequired` is true — the CPU fleet
 * cannot speak the voice, so there is no fallback to fail over to. A
 * confirmed `gpuRequired` attempt keeps the ordinary section clock (this
 * helper with `l4Confirmed` set). When CPU can serve the book, an
 * unconfirmed (hedged) or confirmed L4 attempt uses the tight
 * {@link kokoroGpuHedgeTimeoutMs} clock instead: a warm L4 renders in well
 * under a second and a healthy cold restore in a few seconds, so waiting
 * 95–150 s only stalls live playback behind a hung GPU POST. The hedged
 * section races CPU concurrently (see the Kokoro pool), so the CPU take
 * lands in milliseconds-to-seconds while the GPU verdict is still out.
 */
export const KOKORO_GPU_COLD_RESTORE_BUDGET_MS = 150_000;

export { kokoroGpuHedgeTimeoutMs, KOKORO_GPU_HEDGE_TIMEOUT_MS };

export function kokoroGpuSectionAttemptBudgetMs(
  text: string,
  l4Confirmed: boolean,
  deadlineMs?: number,
  now = Date.now()
): number {
  const budgetMs = sectionAttemptBudgetMs("drew", text);
  if (l4Confirmed) return budgetMs;
  const floor = Math.max(budgetMs, KOKORO_GPU_COLD_RESTORE_BUDGET_MS);
  if (deadlineMs == null) return floor;
  return Math.max(floor, deadlineMs - now);
}

/**
 * Wall clock for one synthesis attempt, L4 or not.
 *
 * The tight {@link kokoroGpuHedgeTimeoutMs} clock applies only when the
 * CPU fleet can serve the same voice (`kokoroGpuRequired` is false): a
 * stalled or aborted L4 attempt there fails over to CPU. A `gpuRequired`
 * attempt has no fallback, so it keeps its existing budget — the
 * cold-restore budget while unconfirmed (`kokoroGpuColdRestore`), the
 * ordinary section clock once confirmed. This mirrors the pool-side
 * lifecycle budget in `renderSection`, which gates the hedge clock on
 * `!gpuRequired` the same way.
 */
export function kokoroGpuAttemptBudgetMs(args: {
  text: string;
  providerId: string;
  kokoroGpuOnly?: boolean;
  /** True when CPU cannot serve this voice and the book must stay on the L4. */
  kokoroGpuRequired?: boolean;
  /** True until this tick has stored an L4 take (`gpuRequired` books only). */
  kokoroGpuColdRestore?: boolean;
  deadlineMs?: number;
  now?: number;
}): number {
  if (!args.kokoroGpuOnly) {
    return sectionAttemptBudgetMs(args.providerId, args.text);
  }
  if (args.kokoroGpuRequired) {
    return kokoroGpuSectionAttemptBudgetMs(
      args.text,
      !args.kokoroGpuColdRestore,
      args.deadlineMs,
      args.now
    );
  }
  return kokoroGpuHedgeTimeoutMs(args.text);
}

/**
 * Jobs whose L4 has answered with a real (non-cache) take in this process.
 *
 * Confirmation is per job, not per tick: a tick boundary must not send the
 * next sections back to the CPU fleet while a warm GPU was rendering the
 * ones before them (job `461c590c`: tick 2 sent sections 12–82 to CPU at
 * ~24 s each while the GPU rendered 83+ at ~3 s, freezing the playable
 * prefix at 6:14). A hard L4 miss clears the entry, so a GPU that is
 * actually down falls back to CPU on the next claim instead of being
 * trusted forever. A worker restart forgets the set; the next tick then
 * re-probes the L4 exactly like a first tick.
 */
const kokoroGpuConfirmedJobs = new Set<string>();

/**
 * Jobs whose L4 warm has answered in this process, even when no real
 * (non-cache) section reply has confirmed the GPU yet.
 *
 * `kokoroGpuWarmReady()` is true only for the 5 s scaledown window after
 * a warm answer. Keying the GPU gate on that window alone made the gate
 * flap: cache-hit stretches post nothing to the L4, the window lapses,
 * lanes route back to CPU, the next warm answer reopens the gate and the
 * pool watch aborts those CPU renders — repeatedly, for the same front
 * sections (jobs `9c3bfc77`/`0c643900`: section 3 reassigned four times,
 * stored ~70 s after its neighbours). A warm answer is therefore latched
 * per job, like confirmation: once seen, the gate stays open for the job
 * (the section POST itself restores a scaled-down container, under the
 * hedge timeout with a CPU fallback). A hard miss clears the latch.
 */
const kokoroGpuWarmSeenJobs = new Set<string>();

/** Tests only: a reused job id must not inherit another case's confirmation. */
export function resetKokoroGpuConfirmationForTests(): void {
  kokoroGpuConfirmedJobs.clear();
  kokoroGpuWarmSeenJobs.clear();
}

function fishAttemptBudgetMs(chars: number): number {
  return Math.ceil(chars / FISH_ATTEMPT_CHARS_PER_SEC) * 1000 + FISH_ATTEMPT_SLACK_MS;
}

/**
 * The self-hosted CPU student runs slower than hosted TTS: budget 20 chars per
 * second and allow three times that, with a 60s floor for a short section.
 */
const PARADEE_ATTEMPT_CHARS_PER_SEC = 20;
export function paradeeAttemptBudgetMs(chars: number): number {
  return Math.max(60_000, Math.ceil((chars / PARADEE_ATTEMPT_CHARS_PER_SEC) * 1000) * 3);
}

/** Paradee sections in flight for one book. */
export const PARADEE_FANOUT_DEFAULT = 3;
export function paradeeFanout(): number {
  return paradeeSharedCap() || PARADEE_FANOUT_DEFAULT;
}

type LeaseCover = { jobId: string; untilMs: number };
const leaseCovers = new Set<LeaseCover>();

/**
 * Mark a stretch of work that must keep the lease. `untilMs` is the attempt's
 * own deadline. A wave that has passed its budget still renews while any
 * cover is inside that deadline, and stops once every cover has lapsed.
 */
export function coverLeaseUntil(
  jobId: string,
  untilMs: number
): { until: (ms: number) => void; end: () => void } {
  const cover: LeaseCover = { jobId, untilMs };
  leaseCovers.add(cover);
  return {
    until(ms: number) {
      cover.untilMs = ms;
    },
    end() {
      leaseCovers.delete(cover);
    },
  };
}

/**
 * After synthesis, mastering and the upload still have to finish. A batch of
 * eight sections was observed to need about a minute there. Three minutes
 * covers that and still lets a stuck ffmpeg drop the lease.
 */
export const SECTION_MASTER_LEASE_MS = 180_000;

/**
 * Whole section, from the moment it is claimed: every synth attempt, the
 * retry backoff, then mastering, upload, and the segments write. A step that
 * ignores its own timeout still hits this ceiling.
 */
export function sectionLifecycleCapMs(
  providerId: string,
  text: string,
  minAttemptMs?: number
): number {
  const attempt = Math.max(
    sectionAttemptBudgetMs(providerId, text),
    minAttemptMs ?? 0
  );
  const backoff = Math.max(0, RETRY_BACKOFF_MS) * ((SECTION_ATTEMPTS * (SECTION_ATTEMPTS - 1)) / 2);
  return SECTION_ATTEMPTS * attempt + backoff + qaRegenerationBudgetMs(attempt) + SECTION_MASTER_LEASE_MS;
}

function openSectionLifecycle(
  jobId: string,
  providerId: string,
  text: string,
  minAttemptMs?: number
): { mastering: () => void; end: () => void } {
  const ceiling = Date.now() + sectionLifecycleCapMs(providerId, text, minAttemptMs);
  const life = coverLeaseUntil(jobId, ceiling);
  return {
    mastering() {
      life.until(Math.min(ceiling, Date.now() + SECTION_MASTER_LEASE_MS));
    },
    end() {
      life.end();
    },
  };
}

/**
 * Jobs whose full-book concat is running. A finalize has its own encode
 * budget (tens of minutes for a whole book), so the wave deadline says
 * nothing about when it ends: keep renewing until the concat returns.
 */
const finalizingJobIds = new Set<string>();

/** Mark a job's full-audiobook concat as running. `end` must run in a `finally`. */
export function markJobFinalizing(jobId: string): { end: () => void } {
  finalizingJobIds.add(jobId);
  return {
    end() {
      finalizingJobIds.delete(jobId);
    },
  };
}

/**
 * Renew unless the wave budget is over and no section is still inside its
 * lifecycle cap (synth, retries, master, upload, segments write) and the
 * full-book concat is not running.
 */
export function shouldRenewTakehomeLease(opts: {
  now: number;
  waveDeadlineMs?: number;
  jobId: string;
}): boolean {
  const wave = opts.waveDeadlineMs;
  if (wave == null || !Number.isFinite(wave) || opts.now <= wave) return true;
  if (finalizingJobIds.has(opts.jobId)) return true;
  for (const cover of leaseCovers) {
    if (cover.jobId === opts.jobId && opts.now <= cover.untilMs) return true;
  }
  return false;
}

/**
 * Leases this process claimed and has not released. Shutdown matches these
 * tokens; it does not clear a lease another worker holds.
 */
const inFlightTakehomeLeases = new Map<string, string>();

function holdInFlightTakehomeLease(jobId: string, token: string) {
  inFlightTakehomeLeases.set(jobId, token);
}

function dropInFlightTakehomeLease(jobId: string, token: string) {
  if (inFlightTakehomeLeases.get(jobId) === token) {
    inFlightTakehomeLeases.delete(jobId);
  }
}

/**
 * True while this process still owns the row's lease.
 * A token that has not been claimed yet is not abandoned. A token the
 * reaper already cleared is: the drain must be able to start the job again.
 */
export async function takehomeLeaseStillHeld(jobId: string): Promise<boolean> {
  const token = inFlightTakehomeLeases.get(jobId);
  if (!token) return true;
  const row = await queryOne<{ processing_lease_token: string | null }>(
    `SELECT processing_lease_token FROM jobs WHERE id = ? AND deleted_at IS NULL`,
    [jobId]
  );
  if (!row) return false;
  return row.processing_lease_token === token;
}

/**
 * Hand this process's open leases back to `queued`. Same UPDATE as
 * {@link releaseLease}, matched to the token we still hold.
 */
export async function releaseInFlightTakehomeLeases(): Promise<number> {
  const held = [...inFlightTakehomeLeases.entries()];
  for (const [jobId, token] of held) {
    // Slots first. A crash between the two still leaves the lease, which the
    // next boot can reclaim, rather than a permit with no owner process.
    await releaseProviderSlotsForOwner(token).catch((err) => {
      console.error(`[Job ${jobId}] slot release failed`, err);
    });
    await releaseLease(jobId, token, { status: "queued" });
    dropInFlightTakehomeLease(jobId, token);
  }
  return held.length;
}

const SECTION_ATTEMPTS = 3;

/** Fish `latency=normal` — most stable output for sections 1+. Live keeps `balanced`. */
export const TAKEHOME_FISH_LATENCY = "normal" as const;

/** Section 0 only — lower time-to-first-audio so the player can start sooner. */
export const TAKEHOME_FIRST_SECTION_FISH_LATENCY = "balanced" as const;

/**
 * The latency a take is stored under, from its index and attempt.
 *
 * Section 0's first take is allowed the faster profile. The lane prefetch and
 * the per-section path must agree on this: they both write and read the same
 * content-addressed cache entry, and a mismatch made every prefetched section 0
 * a cache miss — so publishing it paid for a second GPU call and the first
 * audio arrived later than the prefetch suggested.
 */
export function takehomeCacheLatency(
  index: number,
  attempt = 0
): FishLatency {
  return index === 0 && attempt === 0
    ? TAKEHOME_FIRST_SECTION_FISH_LATENCY
    : TAKEHOME_FISH_LATENCY;
}

/**
 * The cache variant a take is stored under.
 *
 * Part of the content-addressed key, so it moves whenever the spoken script
 * recipe changes. Kept here rather than inline in the synth loop because the
 * clone lane prefetch writes entries this loop later reads: two copies of this
 * decision meant a prefetched take could be stored where nothing looks for it.
 */
export function takehomeCacheVariant(
  providerId: string,
  catalogVoiceId?: string | null,
  clonePin?: CloneProviderChoice | null,
  omnivoiceSpeed?: number | null
): string {
  if (providerId === "fish") {
    if (clonePin === "omnivoice") {
      return omnivoiceCacheVariant(process.env, omnivoiceSpeed);
    }
    // No drama-3 variant exists any more: a take from that engine is a
    // different voice, so it must never be found under a clone's key.
    return fishPerformanceEnabled() ? "fish-performance-v1" : "fish-plain-v1";
  }
  // Paragraph-level packing with trimmed joins. Bumped so takes from the
  // per-sentence pipeline are never replayed.
  if (providerId === "paradee") return "paradee-paragraph-v1";
  if (providerId === "sowell") return sowellCacheVariant();
  if (providerId === "arthur") return arthurCacheVariant();
  if (providerId === "heart") return heartCacheVariant();
  if (providerId === "drew") return drewCacheVariant();
  return usesNarrationPauseScript(providerId) ? "fish-cues-oneshot-v1" : "";
}

/**
 * The one content-addressed key for a take-home section.
 *
 * The per-section path and the clone lane prefetch both go through this. They
 * used to build it separately, and the lane copy was wrong in two ways at once
 * (a fixed `normal` latency for section 0, and a fixed engine variant
 * regardless of engine), which turned every prefetched section into a
 * cache miss for the path that publishes it.
 */
export function takehomeSectionCacheKey(opts: {
  text: string;
  voiceId: string;
  model: string;
  index: number;
  attempt?: number;
  speed?: number;
  providerId: string;
  catalogVoiceId?: string | null;
  clonePin?: CloneProviderChoice | null;
  dictSuffix?: string;
}): string {
  return sectionCacheKey({
    text: opts.text,
    voiceId: opts.voiceId,
    model: opts.model,
    latency: takehomeCacheLatency(opts.index, opts.attempt ?? 0),
    speed: opts.speed,
    chunkLength: TAKEHOME_FISH_CHUNK_LENGTH,
    variant: kokoroCacheVariantWithDictionary(
      takehomeCacheVariant(
        opts.providerId,
        opts.catalogVoiceId,
        opts.clonePin,
        opts.clonePin === "omnivoice" ? opts.speed : undefined
      ),
      opts.dictSuffix ?? ""
    ),
  });
}

/**
 * Pace stored on an OmniVoice take. Stored 0.85 and 1.0 are not choices.
 * The wave and the publish read both call this, so those defaults cannot
 * land in one key and not the other.
 */
export function omnivoiceTakehomeSpeed(
  narrationSpeed?: number | null,
  referencePace?: number | null
): number {
  return omnivoiceSpeechSpeed({
    referencePace,
    chosenSpeed: narrationSpeed,
  });
}

/**
 * The one OmniVoice section key. Speed and the `-spd` variant both come
 * from `omnivoiceTakehomeSpeed`, so a wave write is the entry publish reads.
 */
export function omnivoiceTakehomeSectionCacheKey(opts: {
  text: string;
  voiceId: string;
  model: string;
  index: number;
  attempt?: number;
  narrationSpeed?: number | null;
  referencePace?: number | null;
  catalogVoiceId?: string | null;
  pauseStyle?: string | null;
  dictSuffix?: string;
}): string {
  return takehomeSectionCacheKey({
    text: omnivoiceSectionCacheText(opts.text, opts.pauseStyle),
    voiceId: opts.voiceId,
    model: opts.model,
    index: opts.index,
    attempt: opts.attempt,
    speed: omnivoiceTakehomeSpeed(opts.narrationSpeed, opts.referencePace),
    providerId: "fish",
    catalogVoiceId: opts.catalogVoiceId,
    clonePin: "omnivoice",
    dictSuffix: opts.dictSuffix,
  });
}

/** Official Fish default / max. Larger chunks phrase more of the script. */
export const TAKEHOME_FISH_CHUNK_LENGTH = 300;

/** Backoff between section retries; tests set it to 0. */
const RETRY_BACKOFF_MS = Number(process.env.TTS_RETRY_BACKOFF_MS ?? "1000");

export class LeaseLostError extends Error {
  constructor(jobId: string) {
    super(`Lease lost for job ${jobId}`);
    this.name = "LeaseLostError";
  }
}

export interface StockJobRow {
  id: string;
  user_id: string;
  /** Unix seconds. GPU admission orders books by this, then id. */
  created_at?: number | null;
  status: string;
  pdf_storage_path: string;
  book_title: string;
  voice_name: string | null;
  tts_provider: string | null;
  provider_voice_id: string | null;
  catalog_voice_id: string | null;
  tts_options: string | null;
  segments_json: string | null;
  next_section_index: number | null;
  total_sections: number | null;
  char_count: number | null;
  job_kind: string | null;
  generation_mode: string | null;
  audio_storage_path: string | null;
  /** Clone engine this book is committed to; null while undecided. */
  provider_pin?: string | null;
  /** Unix time this book started waiting for a cold clone pool. */
  clone_wait_started_at?: number | null;
  /** Operator-facing note already stored on the row. */
  warning?: string | null;
  /** Unix time the first section became playable. Playback buffer is measured from here. */
  first_section_at?: number | null;
  /** TTFA stage markers. All unix seconds; nullable for older rows. */
  upload_ready_at?: number | null;
  first_claim_at?: number | null;
  first_synth_done_at?: number | null;
  first_section_published_at?: number | null;
  error_message?: string | null;
}

const TAKEHOME_JOB_SELECT = `SELECT id, user_id, created_at, status, pdf_storage_path, book_title, voice_name,
            tts_provider, provider_voice_id, catalog_voice_id, tts_options,
            segments_json, next_section_index, total_sections, char_count,
            job_kind, generation_mode, audio_storage_path, provider_pin,
            clone_wait_started_at, first_section_at, upload_ready_at,
            first_claim_at, first_synth_done_at, first_section_published_at,
            warning, error_message
     FROM jobs WHERE id = ? AND deleted_at IS NULL`;

/**
 * Row loaded by POST /jobs accept. It stays pending until that POST's
 * enqueue actually starts the book. A drain tick, a later wave, or a
 * rejected enqueue must not consume it.
 */
const pendingAcceptedTakehomeRows = new Map<string, StockJobRow>();
const acceptedTakehomeRows = new Map<string, { row: StockJobRow; at: number }>();
const ACCEPTED_TAKEHOME_ROW_TTL_MS = 2_000;

/**
 * Worker POST /jobs existence check. Loads the same row `processTakehomeTick`
 * needs, and holds it until {@link commitAcceptedTakehomeJob} or
 * {@link dropAcceptedTakehomeJob}.
 */
export async function acceptTakehomeJob(
  jobId: string
): Promise<"ok" | "missing" | "wrong-kind"> {
  await ensureTtsJobColumns();
  pendingAcceptedTakehomeRows.delete(jobId);
  acceptedTakehomeRows.delete(jobId);
  const row = await queryOne<StockJobRow>(TAKEHOME_JOB_SELECT, [jobId]);
  if (!row) return "missing";
  if (row.job_kind && row.job_kind !== "takehome") return "wrong-kind";
  pendingAcceptedTakehomeRows.set(jobId, row);
  return "ok";
}

/** The enqueue started this book. The immediate tick may reuse the accept row. */
export function commitAcceptedTakehomeJob(jobId: string): void {
  const row = pendingAcceptedTakehomeRows.get(jobId);
  pendingAcceptedTakehomeRows.delete(jobId);
  if (!row) return;
  acceptedTakehomeRows.set(jobId, { row, at: Date.now() });
}

/** Enqueue refused the book, or accept failed. Drop any held snapshot. */
export function dropAcceptedTakehomeJob(jobId: string): void {
  pendingAcceptedTakehomeRows.delete(jobId);
  acceptedTakehomeRows.delete(jobId);
}

function takeAcceptedTakehomeJob(jobId: string): StockJobRow | null {
  const held = acceptedTakehomeRows.get(jobId);
  acceptedTakehomeRows.delete(jobId);
  if (!held) return null;
  // A later drain must read the current row, not a snapshot that outlived
  // the enqueue that stored it.
  if (Date.now() - held.at > ACCEPTED_TAKEHOME_ROW_TTL_MS) return null;
  return held.row;
}

function newLeaseToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function loadBookRaw(pdfStoragePath: string): Promise<string> {
  const buf = await downloadFile(pdfStoragePath);
  return buf.toString("utf-8");
}

function parseSegments(json: string | null): JobSegment[] {
  return parseSegmentMap(json);
}

/**
 * Take the lease for a job. Succeeds only when the job is waiting or when the
 * previous holder's lease has expired without a heartbeat.
 */
export async function claimTakehomeLease(
  jobId: string,
  ttlSeconds = LEASE_TTL_SECONDS
): Promise<string | null> {
  const token = newLeaseToken();
  const admission = takehomeAdmissionSql();
  const result = await execute(
    `UPDATE jobs SET status = 'processing',
       processing_lease_token = ?,
       lease_expires_at = unixepoch() + ?,
       processing_started_at = unixepoch(),
       generation_started_at = COALESCE(generation_started_at, unixepoch()),
       first_claim_at = COALESCE(first_claim_at, unixepoch()),
       upload_ready_at = CASE
         WHEN upload_ready_at IS NULL AND EXISTS (
           SELECT 1 FROM uploads u
           WHERE u.storage_path = jobs.pdf_storage_path AND u.status = 'ready'
         ) THEN unixepoch()
         ELSE upload_ready_at
       END,
       sched_not_before = NULL,
       updated_at = unixepoch()
     WHERE id = ? AND deleted_at IS NULL
       AND status IN ('queued', 'processing', 'waiting')
       AND (processing_lease_token IS NULL
            OR lease_expires_at IS NULL
            OR lease_expires_at <= unixepoch())${admission.sql}`,
    [token, ttlSeconds, jobId, ...admission.args]
  );
  if (result.rowsAffected <= 0) return null;
  await markTakehomeServed(jobId);
  return token;
}

export type TakehomeClaimMiss = "held" | "capped" | "scheduled" | "unavailable";

/**
 * Why {@link claimTakehomeLease} returned null. The UPDATE cannot say which
 * predicate failed, and the old log called every miss a held lease. A cap
 * miss is not a second owner, and neither one is worth another immediate try.
 */
export async function classifyTakehomeClaimMiss(
  jobId: string
): Promise<TakehomeClaimMiss> {
  const row = await queryOne<{
    status: string;
    token: string | null;
    lease_expires_at: number | null;
    sched_not_before: number | null;
    user_id: string;
    provider_pin: string | null;
    now: number;
  }>(
    `SELECT status, processing_lease_token AS token, lease_expires_at,
            sched_not_before, user_id, provider_pin, unixepoch() AS now
     FROM jobs WHERE id = ? AND deleted_at IS NULL`,
    [jobId]
  );
  if (!row || !["queued", "processing", "waiting"].includes(row.status)) {
    return "unavailable";
  }
  if (row.sched_not_before != null && row.sched_not_before > row.now) {
    return "scheduled";
  }
  if (
    row.token &&
    row.lease_expires_at != null &&
    row.lease_expires_at > row.now
  ) {
    return "held";
  }
  const perUser = takehomeInflightCap();
  if (perUser > 0) {
    const count = await queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM jobs
       WHERE user_id = ? AND deleted_at IS NULL AND job_kind = 'takehome'
         AND status = 'processing'
         AND lease_expires_at IS NOT NULL AND lease_expires_at > unixepoch()
         AND id != ?${cloneGpuWaitExcludedSql("jobs", "COALESCE(?, '')")}`,
      [row.user_id, jobId, row.provider_pin ?? ""]
    );
    if ((count?.n ?? 0) >= perUser) return "capped";
  }
  const globalCap = takehomeGlobalActiveCap();
  if (globalCap > 0) {
    const count = await queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM jobs
       WHERE deleted_at IS NULL AND job_kind = 'takehome'
         AND status = 'processing'
         AND lease_expires_at IS NOT NULL AND lease_expires_at > unixepoch()
         AND id != ?`,
      [jobId]
    );
    if ((count?.n ?? 0) >= globalCap) return "capped";
  }
  return "held";
}

function claimMissLog(jobId: string, miss: TakehomeClaimMiss): string {
  if (miss === "capped") {
    return `[Job ${jobId}] per-user or global inflight cap is full`;
  }
  if (miss === "scheduled") {
    return `[Job ${jobId}] not eligible until its backoff`;
  }
  if (miss === "unavailable") return `[Job ${jobId}] not claimable`;
  return `[Job ${jobId}] another worker holds the lease`;
}

/**
 * A second book can run beside this one only when this process has a free
 * orchestrator slot and neither cap is exactly one. Cap 0 is unlimited.
 * Cap 1 is the single-slot fairness yield.
 */
function takehomeMayOverlap(): boolean {
  if (effectiveOrchestratorConcurrency() <= 1) return false;
  const perUser = takehomeInflightCap();
  const globalCap = takehomeGlobalActiveCap();
  if (perUser === 1 || globalCap === 1) return false;
  return true;
}

/**
 * How many other take-home books are speaking on the Kokoro CPU fleet now.
 *
 * One fleet serves Drew, Heart, Walter, and Arthur. Counting the other books (in
 * this process or another worker) is what lets one book take its fair share of
 * the fleet instead of all of it. A read failure is not a reason
 * to fail a book: it just means this book sees itself alone, and the shared
 * local `kokoro` provider-slot rows still cap a host fleet. Modal has no
 * fleet ceiling.
 *
 * A book parked `waiting` (its upload is still being extracted) holds no
 * container, so it is not counted: otherwise one un-read file would halve a
 * running book's lanes for no gain. A `queued` book with a future
 * `sched_not_before` is deferred and is not counted either.
 */
export async function countOtherKokoroBooks(jobId: string): Promise<number> {
  try {
    const row = await queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM jobs
       WHERE deleted_at IS NULL AND job_kind = 'takehome' AND id != ?
         AND tts_provider IN ('sowell', 'drew', 'arthur', 'heart')
         AND status IN ('queued', 'processing')
         AND (sched_not_before IS NULL OR sched_not_before <= unixepoch())`,
      [jobId]
    );
    return Math.max(0, Math.floor(Number(row?.n ?? 0)) || 0);
  } catch {
    return 0;
  }
}

/**
 * Zero-based fairness rank of this book among the Kokoro books running now.
 *
 * Older rows rank first, so the remainder of an uneven split goes to the book
 * that has been waiting longest and a new book never jumps the queue. The
 * rank only decides *which* book gets the extra lane; the split itself is
 * `planKokoroBookLanes`. A read failure ranks this book last, which costs it
 * at most one lane and never fails the book.
 */
export async function kokoroFairnessRank(
  jobId: string,
  createdAt: number | null | undefined
): Promise<number> {
  try {
    const row = await queryOne<{ n: number | null }>(
      `SELECT COUNT(*) AS n FROM jobs
       WHERE deleted_at IS NULL AND job_kind = 'takehome' AND id != ?
         AND tts_provider IN ('sowell', 'drew', 'arthur', 'heart')
         AND status IN ('queued', 'processing')
         AND (sched_not_before IS NULL OR sched_not_before <= unixepoch())
         AND (COALESCE(created_at, 0) < ?
              OR (COALESCE(created_at, 0) = ? AND id < ?))`,
      [jobId, createdAt ?? 0, createdAt ?? 0, jobId]
    );
    return Math.max(0, Math.floor(Number(row?.n ?? 0)) || 0);
  } catch {
    return 0;
  }
}

async function takehomeLeaseStopped(jobId: string, lease: string): Promise<boolean> {
  const row = await queryOne<{
    status: string;
    deleted_at: number | null;
    processing_lease_token: string | null;
  }>(
    `SELECT status, deleted_at, processing_lease_token FROM jobs WHERE id = ?`,
    [jobId]
  );
  if (!row || row.deleted_at != null || row.status === "cancelled") {
    const { haltBook } = await import("@/lib/remote/layer");
    const reason = row?.deleted_at != null ? "deleted" : "cancelled";
    haltBook(jobId, reason);
    releaseJobFlights(jobId);
    abortOmniVoiceFetches(jobId);
    return true;
  }
  if (row.processing_lease_token !== lease) {
    abortOmniVoiceFetches(jobId);
    return true;
  }
  return false;
}

/** True when this token still owns the row. Does not abort in-flight calls. */
async function takehomeLeaseHeld(jobId: string, lease: string): Promise<boolean> {
  const row = await queryOne<{
    status: string;
    deleted_at: number | null;
    processing_lease_token: string | null;
  }>(
    `SELECT status, deleted_at, processing_lease_token FROM jobs WHERE id = ?`,
    [jobId]
  );
  if (!row || row.deleted_at != null || row.status === "cancelled") return false;
  return row.processing_lease_token === lease;
}

async function omnivoiceRollingIncludes(jobId: string, index: number): Promise<boolean> {
  if (await liveJoinIncludesSection(jobId, index)) return true;
  const row = await queryOne<{
    status: string;
    audio_storage_path: string | null;
  }>(`SELECT status, audio_storage_path FROM jobs WHERE id = ?`, [jobId]);
  return row?.status === "ready" && Boolean(row.audio_storage_path?.endsWith("full.mp3"));
}

async function heartbeatLease(
  jobId: string,
  token: string,
  ttlSeconds = LEASE_TTL_SECONDS
): Promise<boolean> {
  const result = await execute(
    `UPDATE jobs SET lease_expires_at = unixepoch() + ?, updated_at = unixepoch()
     WHERE id = ? AND processing_lease_token = ?
       AND deleted_at IS NULL
       AND status IN ('queued', 'processing', 'waiting')`,
    [ttlSeconds, jobId, token]
  );
  return result.rowsAffected > 0;
}

/**
 * The rolling playlist is a prefix from section 0. A later section that
 * finished first does not create it, and a yield can drop the write.
 * Once section 0 is playable, write the playlist if it is missing, and
 * flush it again when the book is complete. OmniVoice stores the solo
 * opening sections before the CPU master (`openingUnmastered`); every
 * later section still has to be mastered.
 */
async function repairLivePlaylist(opts: {
  jobId: string;
  lease: string;
  segments: JobSegment[];
  joinKinds: Array<SectionJoinKind | undefined>;
  crossfadeMs?: number;
  liveJoinOn: boolean;
  flush?: boolean;
  openingUnmastered?: boolean;
  /**
   * In-memory guard for this tick's section-parts writes. No Turso read:
   * the first-audio copy/publish must not wait on a lease SELECT. Marked
   * finished synchronously when the tick hands its lease back or ends;
   * a queued pass then publishes nothing and the next tick repairs again
   * under its own guard. The folded join below keeps its DB lease check.
   */
  sectionPlaylistHoldsLease: () => Promise<boolean>;
}): Promise<boolean> {
  if (!opts.liveJoinOn) return false;
  const first = opts.segments.find((segment) => segment.index === 0);
  if (!first || first.status !== "ready" || !first.path.endsWith(".mp3")) {
    return false;
  }
  if (first.mastered !== true && opts.openingUnmastered !== true) return false;
  const playlistPath = `audiobooks/${opts.jobId}/live.m3u8`;
  await syncLiveSectionPlaylist(opts.jobId, opts.segments, {
    complete: opts.flush === true,
    openingUnmastered: opts.openingUnmastered === true,
    // Fast in-memory tick guard (see opts): a repair pass that runs after
    // this tick finished must not write `live.m3u8` into the next run,
    // and section 0's copy/publish pays no lease SELECT for the check.
    holdsLease: opts.sectionPlaylistHoldsLease,
  }).catch((err) => {
    console.warn(
      `[Job ${opts.jobId}] live section parts:`,
      err instanceof Error ? err.message : err
    );
  });
  if (!opts.flush && livePlaylistWritten(opts.jobId)) return true;
  if (!opts.flush && (await fileExists(playlistPath))) return true;
  const join = extendLiveJoin({
    jobId: opts.jobId,
    segments: opts.segments,
    joinKinds: opts.joinKinds,
    crossfadeMs: opts.crossfadeMs,
    flush: opts.flush,
    holdsLease: () => liveJoinHoldsLease(opts.jobId, opts.lease),
  }).catch((err) => {
    console.warn(
      `[Job ${opts.jobId}] live playlist:`,
      err instanceof Error ? err.message : err
    );
  });
  // The rolling full-book join is not part of the first-audio promise. A
  // flush still waits for it; the opening playlist write does not.
  if (opts.flush === true) await join;
  if (livePlaylistWritten(opts.jobId)) return true;
  return fileExists(playlistPath);
}

async function liveJoinHoldsLease(jobId: string, lease: string): Promise<boolean> {
  const row = await queryOne<{
    processing_lease_token: string | null;
    deleted_at: number | null;
  }>(`SELECT processing_lease_token, deleted_at FROM jobs WHERE id = ?`, [jobId]);
  return row?.processing_lease_token === lease && row.deleted_at == null;
}

/**
 * Hand the job back so the next worker can claim it immediately.
 * False when this token is not the row: a stolen lease is left alone.
 */
export async function requeueTakehomeAfterLeaseLoss(
  jobId: string,
  token: string
): Promise<boolean> {
  return releaseLease(jobId, token, { status: "queued" });
}

/**
 * A requeue is this process handing its own token back. The wave claims
 * again. A claim miss is someone else holding the row, and that stops.
 */
export function takehomeWaveAfterTick(result: {
  yieldSlot?: boolean;
  deferred?: boolean;
  requeued?: boolean;
  busy?: boolean;
}): "yield" | "defer" | "again" | "stop" | "continue" {
  if (result.yieldSlot) return "yield";
  if (result.deferred) return "defer";
  if (result.requeued) return "again";
  if (result.busy) return "stop";
  return "continue";
}

/** Hand the job back so the next worker can claim it immediately. */
async function releaseLease(
  jobId: string,
  token: string,
  patch: {
    status: "queued" | "waiting" | "failed";
    errorMessage?: string | null;
    /** Seconds before the drain may claim this book again. 0 clears the delay. */
    notBeforeSec?: number;
    /**
     * Leave the row `processing` with a lease token this process does not
     * hold, expiring with the delay. The VM claim waits for that lease.
     * A claim that lists `queued` rows and `processing` rows whose lease
     * has already expired, and does not read `sched_not_before`, would
     * pick up a queued park early.
     */
    sealLease?: boolean;
  }
): Promise<boolean> {
  const joined = await awaitLiveJoin(jobId, liveJoinAwaitMs());
  if (!joined) supersedeLiveJoin(jobId);
  const delay = patch.notBeforeSec && patch.notBeforeSec > 0 ? patch.notBeforeSec : 0;
  if (delay > 0 && patch.sealLease) {
    const sealed = await execute(
      `UPDATE jobs SET status = 'processing',
         error_message = COALESCE(?, error_message),
         processing_lease_token = ?,
         lease_expires_at = unixepoch() + ?,
         processing_started_at = NULL,
         sched_not_before = unixepoch() + ?,
         updated_at = unixepoch()
       WHERE id = ? AND processing_lease_token = ?
         AND deleted_at IS NULL
         AND status IN ('queued', 'processing', 'waiting')`,
      [patch.errorMessage ?? null, newLeaseToken(), delay, delay, jobId, token]
    );
    return sealed.rowsAffected > 0;
  }
  const released = await execute(
    `UPDATE jobs SET status = ?, error_message = COALESCE(?, error_message),
       processing_lease_token = NULL, lease_expires_at = NULL,
       processing_started_at = NULL,
       sched_not_before = CASE WHEN ? > 0 THEN unixepoch() + ? ELSE NULL END,
       updated_at = unixepoch()
     WHERE id = ? AND processing_lease_token = ?
       AND deleted_at IS NULL
       AND status IN ('queued', 'processing', 'waiting')`,
    [patch.status, patch.errorMessage ?? null, delay, delay, jobId, token]
  );
  return released.rowsAffected > 0;
}

/**
 * Keep the lease alive while a section is in flight. Without this, any section
 * slower than the TTL would be handed to a second worker mid-synthesis.
 */
function startLeaseHeartbeat(
  jobId: string,
  token: string,
  opts?: { deadlineMs?: number }
) {
  let lost = false;
  let paused = false;
  const timer = setInterval(() => {
    if (
      !shouldRenewTakehomeLease({
        now: Date.now(),
        waveDeadlineMs: opts?.deadlineMs,
        jobId,
      })
    ) {
      if (!paused) {
        paused = true;
        console.warn(
          `[lease] heartbeat paused past wave budget for ${jobId} (no section still inside its lifecycle cap)`
        );
      }
      return;
    }
    paused = false;
    void heartbeatLease(jobId, token)
      .then(async (held) => {
        if (!held) {
          lost = true;
          return;
        }
        await renewTakehomeProviderSlots(token, LEASE_TTL_SECONDS).catch((err) => {
          console.warn(
            `[lease] provider-slot renew skipped for ${jobId}`,
            err instanceof Error ? err.message : err
          );
        });
      })
      .catch((err) => {
        if (!isWorkerLoopFatal(err)) {
          console.warn(
            `[lease] heartbeat skipped for ${jobId}`,
            err instanceof Error ? err.message : err
          );
          return;
        }
        console.error(`[lease] heartbeat failed for ${jobId}`, err);
        throw err;
      });
  }, LEASE_HEARTBEAT_MS);
  if (typeof timer.unref === "function") timer.unref();

  return {
    stop: () => clearInterval(timer),
    get lost() {
      return lost;
    },
  };
}

/** A write that only lands while we still hold the lease. */
/** Shown on a book whose sections could not be joined into one file. */
export const UNJOINED_BOOK_WARNING =
  "This book could not be joined into one file, so it plays section by section. Retry to rebuild the full download.";

/**
 * Section mastering chain. Arthur uses gentle loudnorm only. OmniVoice,
 * Fish, Drew, Heart, Walter, Edge, and Paradee use the podcast chain.
 */
export function sectionMasterChain(
  _clonePin: CloneProviderChoice | null,
  catalogVoiceId?: string | null
): "podcast" | "arthur" {
  return catalogVoiceId === "arthur" ? "arthur" : "podcast";
}

/**
 * A batched clone call stores every row under one speed. Changing it from
 * a measured take makes the rest of that batch miss the cache and render again.
 */
export function narrationSpeedStaysPut(
  clonePin: CloneProviderChoice | null,
  providerId: string
): boolean {
  return (
    clonePin === "omnivoice" ||
    providerId === "paradee" ||
    isKokoroCpuProvider(providerId)
  );
}

/**
 * Speed sent to the synthesizer for one take-home section.
 * Kokoro voices keep their own pace. Fish WPM recalibration does not
 * apply, and Drew's 0.88 multiply stays in the container.
 */
export function takehomeSynthSpeed(input: {
  clonePin: CloneProviderChoice | null;
  providerId: string;
  narrationSpeed?: number | null;
  studioSpeed?: number | null;
  omnivoiceReferencePace?: number | null;
}): number | undefined {
  const studioSpeed =
    typeof input.studioSpeed === "number" && Number.isFinite(input.studioSpeed)
      ? Math.min(1.5, Math.max(0.75, input.studioSpeed))
      : null;
  if (input.clonePin === "omnivoice") {
    return omnivoiceTakehomeSpeed(
      studioSpeed ?? input.narrationSpeed,
      input.omnivoiceReferencePace
    );
  }
  if (input.providerId === "paradee") return undefined;
  if (isKokoroCpuProvider(input.providerId)) {
    return kokoroSpeedForRequest(
      input.providerId,
      studioSpeed ?? input.narrationSpeed
    );
  }
  return studioSpeed ?? fishSpeedForRequest(input.narrationSpeed ?? undefined);
}

type OmniVoiceWaveResult =
  | "stopped"
  | "park"
  | null
  | { holdSec: number; queued?: boolean }
  | { staged: number[]; openingAudio?: Buffer; openingPremastered?: boolean };

/** A clone GPU call is in flight. The per-user slot ignores this row. */
async function noteCloneGpuWait(
  jobId: string,
  lease: string,
  job: { clone_wait_started_at?: number | string | null }
): Promise<void> {
  if (Number(job.clone_wait_started_at ?? 0) > 0) return;
  const now = Math.floor(Date.now() / 1000);
  job.clone_wait_started_at = now;
  deferWrite(
    "noteCloneGpuWait",
    writeWithLease(
      jobId,
      lease,
      `UPDATE jobs SET clone_wait_started_at = COALESCE(clone_wait_started_at, ?),
         updated_at = unixepoch()
       WHERE id = ? AND processing_lease_token = ?`,
      [now]
    )
  );
}

/**
 * Per-tick adaptive batching state for one OmniVoice dispatch chain.
 *
 * `measuredSecPerSection` starts null for every tick: no width past one
 * row is taken until a render in this chain has actually been timed.
 *
 * `initialReadyIndexes` is the set of sections that were already `ready`
 * before this tick began, recorded once when the state is seeded.
 * `bufferClockStartMs` is that same seeding instant.
 *
 * A resumed tick must not credit those pre-existing sections as buffer
 * ahead of the playhead. Sections 0..N-1 ready before the tick tells us
 * nothing about where the listener is: they may be at 0:00 with all of
 * that audio still ahead of them, or at the very end of section N-1
 * with none of it left to play. The stored playback position is not a
 * safe substitute either — it can be stale by however long the listener
 * kept playing while no tick was running. So a resumed tick guarantees
 * itself 0 s of buffer at the outset and only counts sections that
 * became ready ahead of that initial frontier during this tick; the
 * width then widens as fresh audio actually lands. Starting the clock
 * at seeding (rather than when the first fresh section is observed,
 * which can lag its landing by a whole render) keeps the subtraction
 * conservative: playback cannot have consumed fresh audio for longer
 * than the tick has been running.
 */
export interface OmniVoiceAdaptiveBatchState {
  measuredSecPerSection: number | null;
  bufferClockStartMs: number | null;
  initialReadyIndexes: ReadonlySet<number> | null;
}

export function createOmniVoiceAdaptiveBatchState(
  initialSegments?: readonly JobSegment[],
  nowMs: number = Date.now()
): OmniVoiceAdaptiveBatchState {
  const state: OmniVoiceAdaptiveBatchState = {
    measuredSecPerSection: null,
    bufferClockStartMs: null,
    initialReadyIndexes: null,
  };
  if (initialSegments) seedOmniVoiceAdaptiveBatchState(state, initialSegments, nowMs);
  return state;
}

/**
 * Record the tick-start snapshot once: the indexes already `ready`, and
 * the instant the buffered-ahead clock starts. Later calls (one per
 * dispatch stage) are no-ops, so sections rendered by this tick are
 * never folded into the initial set.
 */
export function seedOmniVoiceAdaptiveBatchState(
  state: OmniVoiceAdaptiveBatchState,
  segments: readonly JobSegment[],
  nowMs: number = Date.now()
): void {
  if (state.initialReadyIndexes != null) return;
  state.initialReadyIndexes = new Set(
    segments.filter((segment) => segment.status === "ready").map((segment) => segment.index)
  );
  state.bufferClockStartMs = nowMs;
}

/**
 * Audio guaranteed buffered ahead of the playhead: the stored durations
 * of sections that became ready during this tick (never the sections
 * that were already ready when the tick began — those may already have
 * been played), minus the wall time elapsed since this tick's chain
 * started. Clamped at zero — a chain that has fallen behind reports no
 * buffer. An unseeded state reports no buffer rather than guessing.
 */
export function omnivoiceBufferedAheadSec(
  segments: readonly JobSegment[],
  state: OmniVoiceAdaptiveBatchState,
  nowMs: number = Date.now()
): number {
  if (state.bufferClockStartMs == null || state.initialReadyIndexes == null) return 0;
  const initialReadyIndexes = state.initialReadyIndexes;
  let total = 0;
  for (const segment of segments) {
    if (
      segment.status === "ready" &&
      !initialReadyIndexes.has(segment.index) &&
      segment.durationSeconds != null &&
      Number.isFinite(segment.durationSeconds) &&
      segment.durationSeconds > 0
    ) {
      total += segment.durationSeconds;
    }
  }
  const elapsedSec = Math.max(0, (nowMs - state.bufferClockStartMs) / 1000);
  return Math.max(0, total - elapsedSec);
}

/**
 * Fold one completed render into the measured seconds-per-section
 * (exponential moving average, newest sample weighted equally with the
 * history). `Date.now` has 1 ms resolution, so a sub-millisecond render
 * is floored at 1 ms rather than recorded as an impossible zero.
 */
export function recordOmniVoiceRenderMeasure(
  state: OmniVoiceAdaptiveBatchState,
  wallSec: number,
  renderedRowCount: number
): void {
  if (!Number.isFinite(wallSec) || renderedRowCount <= 0) return;
  const flooredWallSec = wallSec > 0 ? wallSec : 0.001;
  const sample = flooredWallSec / renderedRowCount;
  if (!Number.isFinite(sample) || sample <= 0) return;
  state.measuredSecPerSection =
    state.measuredSecPerSection == null
      ? sample
      : state.measuredSecPerSection * 0.5 + sample * 0.5;
}

/** One OmniVoice call for the uncached prefix. A failure moves the pin. */
async function stageOmniVoiceWave(opts: {
  jobId: string;
  lease: string;
  pending: number[];
  sections: string[];
  segments: JobSegment[];
  voiceId: string;
  model: string;
  providerId: string;
  catalogVoiceId?: string | null;
  /**
   * Stored `tts_options.narrationSpeed`. The 0.85 clone default is ignored.
   * A different stored value is a choice and can slow the reference pace.
   */
  narrationSpeed?: number | null;
  spoken: (index: number) => string;
  prepared: Promise<OmniVoicePrepared | Error> | null;
  /** Set on the tick that writes the pin, so the first POST can report the gap. */
  pinnedAt?: number | null;
  /** The pace the cache key and the request both use, and the measured pace behind it. */
  onPace?: (speed: number, referencePace: number | null, prepared?: OmniVoicePrepared) => void;
  waitStartedAt?: number | string | null;
  pauseStyle?: string | null;
  userId?: string | null;
  /**
   * GPU restore started with the reference download. Awaited beside it
   * so section 0 does not pay the cold start after the sample is ready.
   */
  warm?: Promise<void> | null;
  /** Master cached sections while the GPU call for the misses is in flight. */
  publishCached?: (indexes: number[]) => Promise<void>;
  /** The miss call's body is in and its rows are audio. */
  onResponse?: (status: number, indexes: number[]) => void;
  /**
   * True while this chain is still delivering the sections the listener is
   * waiting on (see `OmniVoiceStageHooks`). That call renders the lowest
   * missing index alone.
   */
  opening?: boolean;
  /**
   * Adaptive batching state shared across this tick's chain. When present
   * it replaces the fixed opening/page limit with
   * {@link adaptiveOmniVoiceBatchRows} sized by the buffered audio and the
   * measured render speed. Absent, the page size is the old fixed limit.
   */
  adaptive?: OmniVoiceAdaptiveBatchState;
  /** Indexes already proven absent this tick. Not read again. */
  knownMiss?: Set<number>;
  /** Indexes already proven cached this tick. Not read again. */
  knownHit?: Set<number>;
  /** Hash suffix for the active pronunciation dictionary. */
  dictSuffix?: string;
}): Promise<OmniVoiceWaveResult> {
  if (!opts.catalogVoiceId || opts.pending.length === 0) return null;
  if (await takehomeLeaseStopped(opts.jobId, opts.lease)) {
    throw new LeaseLostError(opts.jobId);
  }
  const refAt = Date.now();
  const warmAt = Date.now();
  // The warm starts with the tick. Time it on its own clock: awaiting it
  // beside the reference made both log lines report the slower of the two.
  // An in-flight warm is joined again immediately before the POST.
  const warm = opts.warm ?? awaitOmniVoiceWarm(opts.userId).catch(() => undefined);
  let warmDoneAt: number | null = null;
  void Promise.resolve(warm).then(
    () => {
      warmDoneAt = Date.now();
    },
    () => {
      warmDoneAt = Date.now();
    }
  );
  let prepared: OmniVoicePrepared;
  try {
    const reference = opts.prepared
      ? opts.prepared
      : ensureOmniVoiceReference({
          catalogVoiceId: opts.catalogVoiceId,
          voiceId: opts.voiceId,
        });
    const loaded = await reference;
    if (loaded instanceof Error) throw loaded;
    prepared = loaded;
  } catch (err) {
    return renderOmniVoiceMisses(
      {
        jobId: opts.jobId,
        lease: opts.lease,
        sections: opts.sections,
        segments: opts.segments,
        voiceId: opts.voiceId,
        catalogVoiceId: opts.catalogVoiceId,
        spoken: opts.spoken,
        waitStartedAt: opts.waitStartedAt,
        pauseStyle: opts.pauseStyle,
        userId: opts.userId,
        prepareError: err,
      },
      [],
      false,
      () => ""
    );
  }
  const pace = omnivoiceTakehomeSpeed(opts.narrationSpeed, prepared.pace);
  opts.onPace?.(pace, prepared.pace, prepared);
  const warmMs = warmDoneAt == null ? "pending" : String(warmDoneAt - warmAt);
  console.log(
    `[Job ${opts.jobId}] omnivoice reference ready ref_ms=${Date.now() - refAt} warm_ms=${warmMs} pace=${prepared.pace ?? "na"} speed=${pace.toFixed(2)}`
  );
  const cacheOn =
    process.env.TTS_SECTION_CACHE !== "0" &&
    !(process.env.VITEST && process.env.TTS_SECTION_CACHE !== "1");
  const cacheKeyFor = (index: number) =>
    omnivoiceTakehomeSectionCacheKey({
      text: opts.spoken(index),
      voiceId: opts.voiceId,
      model: opts.model,
      index,
      narrationSpeed: opts.narrationSpeed,
      referencePace: prepared.pace,
      catalogVoiceId: opts.catalogVoiceId,
      pauseStyle: opts.pauseStyle,
      dictSuffix: opts.dictSuffix,
    });
  const knownMiss = opts.knownMiss ?? new Set<number>();
  const knownHit = opts.knownHit ?? new Set<number>();
  // One width for the whole stage, decided once from the segments and the
  // measurements this chain has actually seen so far. The scan may call
  // its limit callback repeatedly; recomputing mid-scan would let the
  // budget drift between the cache probes and the split.
  const adaptive = opts.adaptive;
  if (adaptive) seedOmniVoiceAdaptiveBatchState(adaptive, opts.segments);
  const bufferedAheadSec = adaptive
    ? omnivoiceBufferedAheadSec(opts.segments, adaptive)
    : 0;
  const missLimit = adaptive
    ? adaptiveOmniVoiceBatchRows({
        opening: opts.opening === true,
        bufferedAheadSec,
        measuredSecPerSection: adaptive.measuredSecPerSection,
        maxBatchRows: omnivoiceBatchRows(),
      })
    : omnivoiceMissLimit(opts.opening === true);
  const scanAt = Date.now();
  const retrying = (index: number) =>
    opts.segments.some((segment) => segment.index === index && segment.status === "retry");
  const scanned = cacheOn
    ? await scanOmniVoiceSectionCache({
        pending: opts.pending,
        // The head dispatch budgets one row, so the scan reads just enough
        // to locate the lowest miss and that miss renders alone. Later
        // dispatches budget the adaptive width.
        limitFor: () => missLimit,
        knownMiss,
        knownHit,
        retry: retrying,
        read: async (index) => {
          const audio = await readSectionCache(cacheKeyFor(index), "mp3");
          return Boolean(audio && !isEmptyOrSilentAudio(audio));
        },
      })
    : {
        leading: [] as number[],
        misses: opts.pending.slice(0, missLimit),
        reads: 0,
      };
  const { leading, misses } = scanned;
  console.log(
    `[Job ${opts.jobId}] omnivoice cache scan pending=${opts.pending.length} hits=${leading.length} reads=${scanned.reads} ms=${Date.now() - scanAt}`
  );
  if (misses.length === 0) {
    return leading.length > 0 ? { staged: leading } : null;
  }
  // The cached prefix is playable now. Master it while the misses render,
  // and do not return it in `staged` or the chain masters it twice.
  const gpu = renderOmniVoiceMisses(
    { ...opts, prepared, pace, bufferedAheadSec },
    misses,
    cacheOn,
    cacheKeyFor
  );
  try {
    if (leading.length > 0 && opts.publishCached) await opts.publishCached(leading);
  } catch (err) {
    await gpu.catch(() => undefined);
    throw err;
  }
  return gpu;
}

async function renderOmniVoiceMisses(
  opts: {
    jobId: string;
    lease: string;
    sections: string[];
    segments: JobSegment[];
    voiceId: string;
    catalogVoiceId?: string | null;
    spoken: (index: number) => string;
    prepared?: OmniVoicePrepared;
    pace?: number;
    pinnedAt?: number | null;
    prepareError?: unknown;
    waitStartedAt?: number | string | null;
    pauseStyle?: string | null;
    userId?: string | null;
    onResponse?: (status: number, indexes: number[]) => void;
    /** Opening call of this chain: the listener's next section. */
    opening?: boolean;
    /** Adaptive batching state shared across this tick's chain. */
    adaptive?: OmniVoiceAdaptiveBatchState;
    /** Buffered-ahead seconds at the width decision, for the dispatch log. */
    bufferedAheadSec?: number;
    knownMiss?: Set<number>;
    knownHit?: Set<number>;
  },
  misses: number[],
  cacheOn: boolean,
  cacheKeyFor: (index: number) => string
): Promise<OmniVoiceWaveResult> {
  if (!opts.catalogVoiceId) return null;
  // The chain posts every remaining batch in this tick. Past the wave
  // budget the heartbeat only renews while a cover is open, so each GPU
  // call keeps the lease or a second worker starts the same book.
  const cover = coverLeaseUntil(opts.jobId, Date.now() + omnivoiceTimeoutMs() + 30_000);
  try {
    if (opts.prepareError) throw opts.prepareError;
    const loaded = opts.prepared;
    if (!loaded) {
      throw new ModalCloneReferenceError("Clone reference sample is unavailable");
    }
    await noteCloneGpuWait(opts.jobId, opts.lease, {
      clone_wait_started_at: opts.waitStartedAt,
    });
    // Let the render restore the container when no warm is in flight.
    // Joining an existing warm avoids racing it for another container.
    const warmAt = Date.now();
    await joinOmniVoicePrewarm(opts.userId).catch(() => undefined);
    // Pre-dispatch boundary: cancel or lease loss during prepare must not POST.
    if (await takehomeLeaseStopped(opts.jobId, opts.lease)) {
      throw new LeaseLostError(opts.jobId);
    }
    const sincePin = opts.pinnedAt == null ? "na" : Date.now() - opts.pinnedAt;
    const bufferedAheadSec =
      opts.bufferedAheadSec ??
      (opts.adaptive ? omnivoiceBufferedAheadSec(opts.segments, opts.adaptive) : 0);
    const measuredSecPerSection = opts.adaptive?.measuredSecPerSection ?? null;
    console.log(
      `[Job ${opts.jobId}] omnivoice dispatch since_pin_ms=${sincePin} prewarm_ms=${Date.now() - warmAt} sections=${misses.join(",")} batch=${misses.length} buffered_ahead_sec=${bufferedAheadSec.toFixed(1)} measured_sec_per_section=${measuredSecPerSection == null ? "na" : measuredSecPerSection.toFixed(3)} speed=${(opts.pace ?? 1).toFixed(2)}`
    );
    const dispatchAt = Date.now();
    let measureRecorded = false;
    const batch = await synthesizeOmniVoiceBatch({
      jobId: opts.jobId,
      catalogVoiceId: opts.catalogVoiceId,
      voiceId: opts.voiceId,
      reference: loaded,
      speed: opts.pace,
      items: misses.map((index) => ({
        key: String(index),
        text: opts.spoken(index),
      })),
      seed: omnivoiceSeed(
        opts.jobId,
        misses.map((index) => String(index)),
        cloneSeedEpoch(opts.segments)
      ),
      pauseStyle: opts.pauseStyle,
      onResponse: (status, indexes) => {
        // Time this render before the chain hook starts the follow-up
        // call, so that call's width decision sees this measurement
        // instead of racing the pause-cap and cache write that follow.
        if (opts.adaptive && status >= 200 && status < 300 && indexes.length > 0) {
          recordOmniVoiceRenderMeasure(
            opts.adaptive,
            (Date.now() - dispatchAt) / 1000,
            indexes.length
          );
          measureRecorded = true;
        }
        opts.onResponse?.(status, indexes);
      },
    });
    // A success that never fired the body hook still counts once; a call
    // already timed at body-read is not timed again over the local work.
    if (opts.adaptive && !measureRecorded && batch.items.length > 0) {
      recordOmniVoiceRenderMeasure(
        opts.adaptive,
        (Date.now() - dispatchAt) / 1000,
        batch.items.length
      );
      measureRecorded = true;
    }
    const writeTake = (
      index: number,
      audio: Buffer,
      abortSignal?: AbortSignal,
      premastered = false
    ) =>
      rewriteSectionCacheTake({
        key: cacheKeyFor(index),
        extension: "mp3",
        audio,
        contentType: "audio/mpeg",
        premastered,
        abortSignal,
      })
        .then((wrote) => {
          if (!wrote) {
            console.warn(`[Job ${opts.jobId}] OmniVoice cache write failed`);
            return;
          }
          opts.knownMiss?.delete(index);
          opts.knownHit?.add(index);
        })
        .catch((err) => {
          console.warn(
            `[Job ${opts.jobId}] OmniVoice cache write failed`,
            err instanceof Error ? err.message : err
          );
        });
    // The opening call is one row. Hand its pause-capped take straight to
    // the checked publish path while the reusable cache copy uploads.
    if (cacheOn && misses[0] === 0 && misses.length === 1) {
      const opening = batch.items.find((row) => row.key === "0");
      if (opening) {
        // This content-addressed copy owns no lease and cannot delay later
        // sections or cancellation. Skip silence so a retry can cache good audio.
        if (opening.cacheable && !isEmptyOrSilentAudio(opening.audio)) {
          void writeTake(0, opening.audio, AbortSignal.timeout(30_000), opening.premastered);
        }
        return {
          staged: misses,
          openingAudio: opening.audio,
          openingPremastered: opening.premastered,
        };
      }
    }
    if (cacheOn) {
      await Promise.all(
        batch.items.map(async (row) => {
          const index = Number(row.key);
          if (!misses.includes(index) || !row.cacheable) return;
          await writeTake(index, row.audio, undefined, row.premastered);
        })
      );
    }
    return { staged: misses };
  } catch (err) {
    if (err instanceof OmniVoiceCancelledError) throw new LeaseLostError(opts.jobId);
    if (err instanceof LeaseLostError) throw err;
    if (err instanceof ModalCloneReferenceError) {
      await stopBook(opts.jobId, opts.lease, err.message, null);
      return "stopped";
    }
    const message = err instanceof Error ? err.message : "OmniVoice failed";
    if (err instanceof OmniVoiceBusyError) return { holdSec: 30, queued: true };
    const timedOut = err instanceof OmniVoiceColdError && err.timedOut;
    const retryable =
      timedOut || err instanceof OmniVoiceColdError || err instanceof OmniVoiceProviderError;
    if (timedOut) {
      console.warn(`[Job ${opts.jobId}] OmniVoice timed out — ${message}`);
    }
    const started = Number(opts.waitStartedAt ?? 0);
    const waitedMs = started > 0 ? Date.now() - started * 1000 : 0;
    const budget = OMNIVOICE_COLD_RETRY_BUDGET_MS;
    const spent = !retryable || budget <= 0 || waitedMs >= budget;
    if (spent) {
      console.warn(`[Job ${opts.jobId}] OmniVoice failed — ${message}`);
      return moveOmniVoiceBook(opts.jobId, opts.lease, {
        reason: timedOut ? "timeout" : "cold",
        lastError: message,
      });
    }
    return {
      holdSec: timedOut ? omnivoiceTimeoutHoldSec() : OMNIVOICE_COLD_HOLD_SEC,
      queued: true,
    };
  } finally {
    cover.end();
  }
}

/** Stop an OmniVoice book. The pin stays, and the book is not spoken on Fish. */
async function moveOmniVoiceBook(
  jobId: string,
  lease: string,
  detail?: { reason: string; lastError?: string }
): Promise<"stopped"> {
  const reason = detail?.reason ?? "failed";
  const lastError = detail?.lastError?.slice(0, 300) ?? "";
  console.warn(
    `[Job ${jobId}] OmniVoice failed (${reason}) — stopping the book` +
      (lastError ? `: ${lastError}` : "")
  );
  await stopBook(jobId, lease, CLONE_ENGINE_FAILED, null);
  return "stopped";
}

/**
 * A section that did not render.
 *
 * `cold` means the GPU pool had nothing warm: the book is parked, not failed.
 * `fatal` means retrying cannot help (an unusable clone reference).
 * `providerFault` means Modal itself answered with a hard error (a 5xx that is
 * not a cold gateway, or unusable audio). That is not a cold start, so it must
 * not park the book as if a container were coming: the tick falls through to
 * the existing defer / fallback path instead of failing with a spent retry.
 */
export interface SynthesisFailure {
  ok: false;
  error: string;
  cold?: boolean;
  fatal?: boolean;
  providerFault?: boolean;
  /** Waiting on a call that is already in flight. Not a cold pool. */
  held?: boolean;
  /**
   * The Kokoro container answered on the wrong graph. The section is held
   * and tried again; the attempt counter does not move.
   */
  deployFault?: boolean;
  /** How long to leave the book sealed. A client timeout uses the GPU's remaining cap. */
  holdSec?: number;
  /** Park queued instead of a sealed processing lease, so the per-user slot is free. */
  queued?: boolean;
  /** Local opener missed. The caller speaks this section on Modal. */
  localOpenerMiss?: boolean;
  /** Kokoro L4 missed. The caller speaks this section on Modal CPU. */
  kokoroGpuMiss?: boolean;
}

/**
 * Retry generation for the whole tick.
 *
 * Sections claimed but not yet stored carry their own attempt count; the
 * highest one is the epoch. A retry therefore renders a different take, while
 * a fresh section renders under epoch 0 and stays reproducible.
 */
export function cloneSeedEpoch(segments: JobSegment[]): number {
  let epoch = 0;
  for (const segment of segments) {
    if (segment.status === "retry") {
      epoch = Math.max(epoch, Math.max(1, segment.attempts ?? 1));
    }
  }
  return epoch;
}

/**
 * A dropped clone row spends one attempt. The third spend fails the
 * section (`SECTION_ATTEMPTS`). Until then the status is `retry`, which
 * moves {@link cloneSeedEpoch} so the next take is not the same seed.
 */
export function cloneDropLedger(prev: JobSegment | undefined): {
  status: "retry" | "failed";
  attempts: number;
} {
  const prior = prev?.attempts ?? (prev?.status === "retry" ? 1 : 0);
  const attempts = prior + 1;
  if (attempts >= SECTION_ATTEMPTS) return { status: "failed", attempts };
  return { status: "retry", attempts };
}

/**
 * Indexes a clone tick may still render, in playback order.
 *
 * A dropped early row is in this list as soon as it is written, ahead of
 * any later section, so the next take does not wait out the rest of the
 * book on the same seed.
 */
export function clonePendingIndexes(
  segments: JobSegment[],
  total: number
): number[] {
  const indexes = new Set<number>([
    ...retryableHoleIndexes(segments, total),
    ...unattemptedIndexes(segments, total),
  ]);
  return [...indexes].sort((a, b) => a - b);
}

/**
 * The other book's next sections, up to one batch.
 *
 * Two placeholder rows made every shared turn look like a one-row book,
 * so the chooser could not hand that book a batch and kept both listeners
 * on single rows. A missing outline is not a book on this GPU: inventing
 * a full batch would size a call for a listener who is not here.
 */
export function otherCloneShareView(
  outline: { index: number; text: string }[] | null,
  segments: { index: number; status: string }[],
  batch: number
): { pending: number[]; textAt: (index: number) => string } {
  const published = new Set(
    segments
      .filter((segment) => segment.status === "ready" || segment.status === "mastering")
      .map((segment) => segment.index)
  );
  const open = (outline ?? [])
    .filter((section) => !published.has(section.index))
    .sort((a, b) => a.index - b.index)
    .slice(0, Math.max(1, batch));
  if (open.length === 0) {
    return { pending: [], textAt: () => "" };
  }
  const text = new Map(open.map((section) => [section.index, section.text]));
  return {
    pending: open.map((section) => section.index),
    textAt: (index) => text.get(index) ?? "",
  };
}

/** Character lengths of the next two unpublished sections. A missing outline uses the fallback. */
export function unpublishedSectionLengths(
  sections: { index: number; text: string }[] | null,
  segments: { index: number; status: string }[],
  fallback: [number, number]
): [number, number] {
  if (!sections || sections.length === 0) return fallback;
  const published = new Set(
    segments
      .filter((segment) => segment.status === "ready" || segment.status === "mastering")
      .map((segment) => segment.index)
  );
  const open = [...sections]
    .filter((section) => !published.has(section.index))
    .sort((a, b) => a.index - b.index);
  return [open[0]?.text.length ?? fallback[0], open[1]?.text.length ?? fallback[1]];
}

export async function processTakehomeTick(
  jobId: string,
  opts?: { deadlineMs?: number; sectionsPerTick?: number; signal?: AbortSignal }
): Promise<{
  done: boolean;
  nextIndex: number;
  total: number;
  busy?: boolean;
  deferred?: boolean;
  /**
   * The drain aborted this run because the lease was already gone.
   * The row is not released again: that wait is the queue this tick left.
   */
  abandoned?: boolean;
  /** Why the claim UPDATE matched nothing. Set only when `busy` and not deferred. */
  claimMiss?: TakehomeClaimMiss;
  /**
   * The tick lost its lease and put the row back on the queue when it
   * still held the token. The wave claims again instead of waiting for
   * the drain poll.
   */
  requeued?: boolean;
  /** Release this process slot so another book can run. */
  yieldSlot?: boolean;
}> {
  await ensureTtsJobColumns();

  const job =
    takeAcceptedTakehomeJob(jobId) ??
    (await queryOne<StockJobRow>(TAKEHOME_JOB_SELECT, [jobId]));

  if (!job) throw new Error("Job not found");
  if (
    job.status === "ready" ||
    job.status === "failed" ||
    job.status === "cancelled"
  ) {
    return {
      done: true,
      nextIndex: job.next_section_index ?? 0,
      total: job.total_sections ?? 0,
    };
  }

  const lease = await claimTakehomeLease(jobId);
  if (!lease) {
    return {
      done: false,
      busy: true,
      claimMiss: await classifyTakehomeClaimMiss(jobId),
      nextIndex: job.next_section_index ?? 0,
      total: job.total_sections ?? 0,
    };
  }

  holdInFlightTakehomeLease(jobId, lease);
  const heartbeat = startLeaseHeartbeat(jobId, lease, {
    deadlineMs: opts?.deadlineMs,
  });
  try {
    return await takehomeLeaseContext.run({ token: lease, jobId }, () =>
      runClaimedTick(job, lease, opts)
    );
  } catch (err) {
    if (
      err instanceof ModalWorkspaceDisabledError ||
      err instanceof CpuProviderUnavailableError
    ) {
      await stopBook(jobId, lease, MODAL_WORKSPACE_DISABLED_MESSAGE, null).catch(() => {});
      return {
        done: true,
        nextIndex: job.next_section_index ?? 0,
        total: job.total_sections ?? 0,
      };
    }
    if (
      err instanceof ProviderSlotBusyError ||
      err instanceof CpuBacklogError
    ) {
      const yieldSlot = err instanceof CpuBacklogError;
      console.log(
        `[Job ${jobId}] ${
          err instanceof ProviderSlotBusyError
            ? "shared provider cap is full"
            : "cpu work is queued"
        }`
      );
      await releaseLease(jobId, lease, {
        status: "queued",
        // A full provider cap can free a slot as soon as the section that
        // held it finishes, so the same book must stay claimable. A book
        // that is only waiting on a CPU container must not spin.
        notBeforeSec: yieldSlot ? cpuYieldSeconds() : 0,
      }).catch(() => {});
      return {
        done: false,
        busy: true,
        deferred: true,
        yieldSlot,
        nextIndex: job.next_section_index ?? 0,
        total: job.total_sections ?? 0,
      };
    }
    if (err instanceof LeaseLostError) {
      console.warn(
        `[Job ${jobId}] lease reclaimed by another worker — abandoning tick`
      );
      // Claim again only when this token was still the row. A stolen
      // lease matches nothing here; claiming it immediately can start a
      // second master while the worker that took the token is still
      // rendering.
      const handedBack = await requeueTakehomeAfterLeaseLoss(jobId, lease).catch(
        () => false
      );
      if (!handedBack) {
        return {
          done: false,
          busy: true,
          claimMiss: "held",
          nextIndex: job.next_section_index ?? 0,
          total: job.total_sections ?? 0,
        };
      }
      return {
        done: false,
        busy: true,
        requeued: true,
        nextIndex: job.next_section_index ?? 0,
        total: job.total_sections ?? 0,
      };
    }
    // Hand the job back as `queued` so a later wave retries it.
    console.error(`[Job ${jobId}] tick failed, returning to queue:`, err);
    await releaseLease(jobId, lease, { status: "queued" }).catch(() => {});
    throw err;
  } finally {
    heartbeat.stop();
    dropInFlightTakehomeLease(jobId, lease);
    // An upload that started before the delete can land after the route's
    // purge. This removes that prefix only when the row is already deleted.
    await purgeDeletedAudiobookIfNeeded(jobId);
    await flushDeferredWrites();
  }
}

async function purgeDeletedAudiobookIfNeeded(jobId: string): Promise<void> {
  try {
    const { purgeDeletedAudiobook } = await import("@/lib/jobs/delete-owned-job");
    await purgeDeletedAudiobook(jobId);
  } catch (err) {
    console.warn(
      `[Job ${jobId}] deleted-book purge skipped`,
      err instanceof Error ? err.message : err
    );
  }
}

async function runClaimedTick(
  job: StockJobRow,
  lease: string,
  opts?: { deadlineMs?: number; sectionsPerTick?: number; signal?: AbortSignal }
): Promise<{
  done: boolean;
  nextIndex: number;
  total: number;
  busy?: boolean;
  deferred?: boolean;
  /** Let another take-home use the GPU before this wave continues. */
  yieldSlot?: boolean;
  /** The drain aborted this run. The lease is already gone, so it is not released again. */
  abandoned?: boolean;
  requeued?: boolean;
}> {
  const jobId = job.id;
  const providerId = job.tts_provider || "";

  // A new clone book restores a GPU snapshot before its first section can
  // render, so the restore overlaps packing. A book that already has an
  // outline does not: concat, saved raw, and a later cache check must not
  // start a container. The call is one RPC, never awaited, and the app stays
  // `min_containers=0`.
  // A job may be created while its upload is still extracting, so the first
  // thing a tick does is wait its turn: park the job as `waiting` until the
  // text exists, and fail it once the upload itself has failed. `waiting` is
  // not `queued` or `processing`. Both leave the lease clean. The path was
  // owner-checked when the job was
  // created (`getOwnedUploadByPath`); this lookup does not re-check.
  const uploadPromise = job.pdf_storage_path
    ? getUploadByStoragePath(job.pdf_storage_path).catch(() => null)
    : Promise.resolve(null);
  const frozenPromise = loadFrozenScript(jobId).catch(() => null);
  const catalogPromise = job.catalog_voice_id
    ? getCatalogVoice(job.catalog_voice_id, { userId: job.user_id }).catch(
        () => undefined
      )
    : Promise.resolve(undefined);
  const upload = await uploadPromise;
  if (upload) {
    const uploadState = uploadStatus(upload);
    if (uploadState === "failed") {
      await failJob(
        jobId,
        lease,
        upload.error_message || "Couldn't read this. Try another file."
      );
      return {
        done: true,
        nextIndex: job.next_section_index ?? 0,
        total: job.total_sections ?? 0,
      };
    }
    if (uploadState !== "ready") {
      console.log(
        `[Job ${jobId}] waiting for extract (${uploadState}) — parking waiting`
      );
      await releaseLease(jobId, lease, { status: "waiting" }).catch(() => {});
      // Extract can finish while this park is being written. The finish
      // wake only queues rows that are already `waiting`, so a wake that
      // lands first updates nothing and the book then sits until the drain
      // interval (job bed9a342, 30 Dec 2026). Re-read after the park: if
      // the text is ready, queue this book and let the settle drain it.
      const parkedUpload = job.pdf_storage_path
        ? await getUploadByStoragePath(job.pdf_storage_path).catch(() => null)
        : null;
      if (parkedUpload && uploadStatus(parkedUpload) === "ready") {
        const { releaseWaitingTakehomesForUpload } = await import(
          "@/lib/jobs/release-waiting-takehomes"
        );
        await releaseWaitingTakehomesForUpload(parkedUpload.id).catch(() => undefined);
        return {
          done: false,
          requeued: true,
          nextIndex: job.next_section_index ?? 0,
          total: job.total_sections ?? 0,
        };
      }
      return {
        done: false,
        busy: true,
        deferred: true,
        nextIndex: job.next_section_index ?? 0,
        total: job.total_sections ?? 0,
      };
    }
  }

  if (
    isRetiredGoogleSynthesis({
      provider: providerId,
      providerVoiceId: job.provider_voice_id,
    }) ||
    isRetiredGeorgeSynthesis({
      provider: providerId,
      providerVoiceId: job.provider_voice_id,
      catalogVoiceId: job.catalog_voice_id,
    })
  ) {
    return parkStoredGoogleJob(job, lease);
  }

  if (!isStockProvider(providerId)) {
    await failJob(jobId, lease, `Invalid stock provider: ${providerId}`);
    return {
      done: true,
      nextIndex: job.next_section_index ?? 0,
      total: job.total_sections ?? 0,
    };
  }

  const [catalog, existingFrozen] = await Promise.all([
    catalogPromise,
    frozenPromise,
  ]);

  const voiceId = job.provider_voice_id || catalog?.providerVoiceId;
  if (!voiceId) {
    await failJob(jobId, lease, "Missing provider_voice_id");
    return {
      done: true,
      nextIndex: job.next_section_index ?? 0,
      total: job.total_sections ?? 0,
    };
  }

  // The sample is a few megabytes from object storage. On a warm GPU that
  // download sits in front of section 0; on a cold one it hides inside the
  // restore. Start it now so it overlaps packing either way. A pin that is
  // already another engine does not need the bytes. (A legacy `drama3` row is
  // re-pinned above, so it arrives here as `fish`.)
  const cloneReferenceId = catalog?.id ?? job.catalog_voice_id;
  const storedPin = parseCloneProviderPin(job.provider_pin);
  const cloneVoice = Boolean(cloneReferenceId?.startsWith("clone:"));
  // Decided before packing so the outline matches the engine that will speak.
  const pinForPack: CloneProviderChoice | null = cloneVoice
    ? effectiveClonePin(job.provider_pin, {
        env: process.env,
        providerVoiceId: voiceId,
      })
    : null;
  if (
    cloneVoice &&
    voiceId.startsWith("omni:") &&
    pinForPack === "omnivoice" &&
    !omnivoiceConfigured()
  ) {
    await failJob(jobId, lease, LOCAL_CLONE_OMNIVOICE_REQUIRED);
    return {
      done: true,
      nextIndex: job.next_section_index ?? 0,
      total: job.total_sections ?? 0,
    };
  }
  const omnivoiceBook = pinForPack === "omnivoice";
  const omnivoicePrepared: Promise<OmniVoicePrepared | Error> | null =
    cloneReferenceId && omnivoiceBook
      ? ensureOmniVoiceReference({
          catalogVoiceId: cloneReferenceId,
          voiceId,
        }).catch((err) => (err instanceof Error ? err : new Error(String(err))))
      : null;
  // The reference download is several seconds. Start the GPU beside it
  // so a cold restore is not paid again after the sample is in hand.
  const omnivoiceWarm: Promise<void> | null =
    omnivoiceBook && job.user_id
      ? awaitOmniVoiceWarm(job.user_id).catch(() => undefined)
      : null;

  let ttsOptions = parseTtsOptions(job.tts_options);
  const modelSlug = ttsOptions.model || catalog?.model;
  const catalogMax = catalogMaxForStoredProvider({
    storedProvider: providerId,
    catalogProvider: catalog?.provider,
    catalogMax: catalog?.maxCharsPerRequest,
  });
  const maxChars = maxCharsForModel({
    provider: providerId,
    model: modelSlug,
    catalogMax,
  });
  const hardMaxChars = hardMaxCharsForModel({
    provider: providerId,
    model: modelSlug,
    catalogMax,
    target: maxChars,
  });
  /**
   * Pack width for this book.
   *
   * An OmniVoice section is sized for one GPU call. Every other provider
   * keeps its existing packing.
   */
  const omnivoicePack = omnivoiceSectionChars();
  const packChars = omnivoiceBook
    ? Math.min(maxChars, omnivoicePack)
    : maxChars;
  const kokoroBook = isKokoroCpuProvider(providerId);
  // A wrong runtime or a stuck in-flight refusal would otherwise reseal
  // this book forever. The clock starts on the first hold. Once it is
  // spent, stop before another section is spoken and thrown away.
  if (kokoroBook && kokoroFaultBudgetSpent(job.clone_wait_started_at)) {
    const message = kokoroFaultGaveUp(job.error_message);
    console.error(`[Job ${jobId}] ${message}`);
    await failJob(jobId, lease, message);
    return {
      done: true,
      nextIndex: job.next_section_index ?? 0,
      total: job.total_sections ?? 0,
    };
  }
  if (kokoroBook) {
    // The section masters in the Kokoro container. The join still runs on
    // echomancer-cpu, and a cold container there is 8–12 s at the end.
    void warmCpuForBookJoin().catch((err) => {
      console.warn(
        `[Job ${jobId}] cpu join warm failed`,
        err instanceof Error ? err.message : err
      );
    });
    // Start the L4 while extract and pack are still ahead of section 0.
    // The warm stays open until the container answers. Section 0 joins it.
    beginKokoroGpuWarm();
  }
  /**
   * Kokoro CPU section sizing. Each section is one container call, so the
   * target is deliberately smaller than the 2,000-character request cap: a
   * ~700-character section is ~30 s of audio, which shortens the tail when
   * the last few sections leave lanes idle. `KOKORO_CPU_SECTION_CHARS`
   * overrides it (300..2000). The opening two sections stay shorter still so
   * first audio lands fast.
   */
  const kokoroPlan = kokoroBook ? kokoroCpuSectionPlan() : null;
  const kokoroPackChars = kokoroPlan?.maxChars ?? packChars;
  const kokoroHardMax = kokoroPlan?.hardMaxChars ?? hardMaxChars;
  /** Kokoro CPU voices share one Modal fleet. Two numbers matter and they are
   * different:
   *
   * - `kokoroFleetCap` is the call cap. A local server is its lane count.
   *   Modal has no `max_containers` ceiling; this process still caps
   *   in-flight WAVs from host RAM. `kokoro` provider-slot rows use that
   *   number.
   * - `sowellCap` is what **one** book may ask for (`SOWELL_BOOK_LANES`).
   *
   * A local book still takes a fair share of that host. A Modal book uses
   * the host in-flight cap, and Modal scales the fleet.
   */
  const kokoroFleetCap = kokoroBook ? sowellCallCap() : 0;
  const sowellCap = kokoroBook ? sowellBookLanes() : 0;
  let fanout =
    kokoroBook
      ? sowellCap
      : providerId === "paradee"
        ? paradeeFanout()
      : omnivoiceBook
          ? 1
        : isEdgeOrGoogleProvider(providerId)
          ? edgeGoogleInFlightLimit()
          : await takehomeFanoutCap();
  if (isEdgeOrGoogleProvider(providerId)) {
    // Another process may already have halved the shared cap after a 429.
    // Starting a full local wave would take the slots, then defer the book.
    const shared = await readProviderThrottle("edge");
    if (shared != null) fanout = Math.max(1, Math.min(fanout, shared));
  }

  // Later ticks reuse sections.json — do not re-download the book or re-tag.
  // The frozen outline never changes once a book is in progress.
  let frozen = existingFrozen;
  let frozenPersist: Promise<void> | null = null;
  let frozenPersistError: (() => unknown) | null = null;
  if (!frozen) {
    // Keep the GPU warm through prep (load, normalize, split), independent
    // of any browser page hold. Released in the finally below, right when
    // prep finishes and section rendering begins — or on any prep error.
    let releasePrepWarm: (() => void) | null = null;
    if (kokoroBook && kokoroGpuEnabled()) {
      releasePrepWarm = holdKokoroGpuWarmDuringPrep(jobId);
    } else if (omnivoiceBook && job.user_id) {
      releasePrepWarm = holdOmniVoiceWarmDuringPrep(job.user_id);
    }
    try {
      const uploadId = uploadIdFromContentPath(job.pdf_storage_path);
      const [rawText, chaptersDoc] = await Promise.all([
        loadBookRaw(job.pdf_storage_path),
        uploadId ? readUploadChapters(uploadId) : Promise.resolve(null),
      ]);
      const delivery = resolveDeliverySettings(
        rawText,
        deliveryUserInputFromUnknown(ttsOptions)
      );
      ttsOptions = applyResolvedDelivery(ttsOptions, delivery);
      frozen = await buildAndPersistFrozenScript(jobId, {
        rawText,
        pdfStoragePath: job.pdf_storage_path,
        chaptersDoc,
        deferPersist: true,
        deferPlaybackChapters: true,
        openingFirst: true,
        maxChars: kokoroPlan ? kokoroPackChars : packChars,
        hardMaxChars: omnivoiceBook
          ? packChars
          : kokoroPlan
            ? kokoroHardMax
            : hardMaxChars,
        // Section 0 stays the short opening. Later targets come from the
        // book's length: one call for a short book, a 1–2 minute page then
        // a 5–6 minute page then even steady pages for a long one. The
        // packer still closes on a sentence.
        //
        // A Kokoro CPU book's target, opening ramp, and heading threshold come
        // from `resolvePackChars` (the same place a load-test script gets them),
        // so only the hard max is passed here.
        ...(omnivoiceBook
            ? {
                // A short opening is what makes first audio early. 300
                // characters is about one 15 s OmniVoice piece, so section 0
                // renders as a single pass. Section 1 still renders alone, so
                // it stays inside that playback window (700 characters).
                // Sections 2+ pack at the steady target.
                firstSectionMaxChars: Math.min(
                  OMNIVOICE_OPENING_SECTION_CHARS,
                  packChars
                ),
                secondSectionMaxChars: Math.min(
                  OMNIVOICE_SECOND_SECTION_CHARS,
                  packChars
                ),
              }
            : {}),
        // Even packing is for parallel Fish workers, where sections only need to
        // be similar to each other. A clone section is bounded by what one GPU
        // call can render, and the remainder-absorbing pass that goes with even
        // packing is allowed to grow the last section past its target — which
        // would hand the clone path a row it cannot finish.
        evenFanout:
          providerId === "fish" && !omnivoiceBook ? fanout : undefined,
        normalizeTitles: delivery.normalizeTitles,
        packProvider: providerId,
        // Resolve Kokoro sizing here, once, and carry it into every prep
        // executor. The Modal container and an orchestrator-local fallback
        // run under different env (`KOKORO_RUNTIME`), so re-resolving the
        // plan there partitions the opening and the full pack differently
        // and the by-index swap in `applyFullPack` repeats/skips text.
        ...(kokoroPlan
          ? {
              kokoroSectionPlan: {
                maxChars: kokoroPlan.maxChars,
                firstSectionMaxChars: kokoroPlan.firstSectionMaxChars,
                secondSectionMaxChars: kokoroPlan.secondSectionMaxChars,
                thirdSectionMaxChars: kokoroPlan.thirdSectionMaxChars,
                minSectionChars: kokoroPlan.maxChars,
              },
            }
          : {}),
      });
      frozenPersist = frozen.persist ?? null;
      frozenPersistError = frozen.persistError ?? null;
    } finally {
      releasePrepWarm?.();
    }
  } else {
    const delivery = resolveDeliverySettings(
      frozen.speakable,
      deliveryUserInputFromUnknown(ttsOptions)
    );
    ttsOptions = applyResolvedDelivery(ttsOptions, delivery);
  }
  const text = frozen.speakable;
  /**
   * Kokoro L4 handoff for this tick.
   *
   * A warm L4 takes section 0 straight away: that POST restores the GPU
   * snapshot and returns section 0 audio in one request. Later sections
   * follow once the L4 has answered for this job (an earlier tick's reply
   * counts). While the L4 is
   * still cold, sections render on the warm CPU fleet and the GPU takes
   * over as soon as its warm answers. A hard L4 miss falls back to the
   * local opener and the CPU fleet, except when the CPU fleet cannot speak
   * the same prosody. Arthur's Fujisaki on an ONNX CPU fleet stays on the
   * L4, as do Arthur Prosody G on rollback and Drew G when its ONNX
   * two-stage graphs are marked absent (`DREW_ONNX_PROSODY_G=0`). Heart and
   * Walter render stock, so they may fall back to ONNX CPU.
   */
  const gpuEligible = kokoroBook && kokoroGpuEnabled();
  // ONNX CPU cannot apply Arthur's Fujisaki (or Drew G when disabled
  // above). When the L4 is configured, a miss stays on the L4 instead of
  // POSTing a contour the CPU fleet refuses.

  const gpuRequired = kokoroGpuRequiredForDrewProsody(providerId);
  let gpuGaveUp = false;
  // Confirmed for this job, including takes stored by earlier ticks of the
  // same run (see `kokoroGpuConfirmedJobs`). A hard miss clears both this
  // flag and the remembered confirmation.
  let gpuConfirmed = kokoroGpuConfirmedJobs.has(jobId);
  const noteKokoroGpuHardMiss = (): void => {
    gpuGaveUp = true;
    gpuConfirmed = false;
    kokoroGpuConfirmedJobs.delete(jobId);
    kokoroGpuWarmSeenJobs.delete(jobId);
  };
  // While the L4 is still cold (no warm answer yet, no confirmed take for
  // this job, and not a book that must stay on the L4), sections render on
  // the warm CPU fleet instead of waiting behind a Modal GPU allocation.
  // The background warm keeps running; the first claim after it answers
  // routes to the GPU, and in-flight CPU renders are then reassigned to it
  // (see the pool's CPU-abort watch). A book that must stay on the L4
  // (`gpuRequired`) never takes this CPU path.
  const gpuWarmGateOpen = (): boolean => {
    if (gpuRequired || gpuConfirmed) return true;
    if (kokoroGpuWarmReady()) {
      kokoroGpuWarmSeenJobs.add(jobId);
      return true;
    }
    return kokoroGpuWarmSeenJobs.has(jobId);
  };
  let kokoroGpuBookLeft = false;
  const leaveKokoroGpuWarm = () => {
    if (!gpuEligible || kokoroGpuBookLeft) return;
    kokoroGpuBookLeft = true;
    leaveKokoroGpuBook(jobId);
  };
  // The playlist catch-up is detached during the pool so a section store
  // does not wait on ffmpeg. It is still this tick's work: a write that
  // continues after the tick returns lands in the next test's storage.
  let playlistRepairDirty = false;
  let playlistRepairLoop: Promise<void> | null = null;
  // In-memory guard for this tick's section-parts playlist writes (the
  // repair passes and `storeSection`). No Turso read, so section 0's
  // first-audio copy/publish never waits on a lease SELECT. Marked
  // finished synchronously when this tick hands its lease back (the
  // requeue below, a lost lease, an abandoned run) and again when the
  // tick ends in `finally`; a queued pass then publishes nothing — the
  // copies are immutable and an already-listed playlist is untouched —
  // and the next tick repairs under its own guard. Terminal completion
  // writes pass no guard, so they still publish after this tick ends.
  let tickPlaylistFinished = false;
  const tickPlaylistHoldsLease = async (): Promise<boolean> => !tickPlaylistFinished;
  const finishTickPlaylistWriters = (): void => {
    tickPlaylistFinished = true;
  };
  /**
   * Wait (one 2 s bound, the first-audio playlist ceiling) for the tick's
   * playlist repair loop to publish the prefix rendered so far. Called
   * while this tick still holds the lease, BEFORE the guard finishes:
   * finishing the guard first made an in-flight pass refuse its publish
   * and left `live.m3u8` a whole tick stale even though its copies had
   * landed. A pass still copying past the bound publishes nothing; its
   * copies and remembered sizes keep the next tick's pass cheap.
   */
  const awaitPlaylistRepairBounded = async (): Promise<void> => {
    if (!playlistRepairLoop) return;
    await Promise.race([
      (async () => {
        for (;;) {
          const pending = playlistRepairLoop as Promise<void> | null;
          if (!pending) break;
          await pending.catch(() => undefined);
          if (playlistRepairLoop === pending) playlistRepairLoop = null;
        }
      })(),
      new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
    ]);
  };
  // Set when the wave claims this job again immediately: the normal
  // requeue return below, and a LeaseLostError throw (the tick wrapper
  // hands the token back when it is still ours and the wave loops to
  // `again`). The normal requeue settles its playlist repair BEFORE the
  // handback (see `awaitPlaylistRepairBounded` there), so its finally
  // does not wait again; a lost lease is already gone, so its writers
  // finish synchronously and the next tick repairs under its own guard.
  // Every other return keeps the bounded wait in the finally, which
  // settles the repair while this tick's lease is still the row's (a
  // busy/deferred throw is released only by the wrapper after this
  // finally) or ends the book; the guard is finished right after that
  // wait.
  let tickRequeuedForNextTick = false;
  let flushAfterPlaylist: (() => void) | null = null;
  try {
  if (gpuEligible) {
    enterKokoroGpuBook(jobId);
  }
  const awaitFrozenPersist = async (): Promise<void> => {
    if (!frozenPersist) return;
    await frozenPersist;
    const err = frozenPersistError?.();
    if (err !== undefined) throw err;
  };
  let playbackChaptersScheduled = false;
  const schedulePlaybackAfterSection0 = (): void => {
    if (playbackChaptersScheduled) return;
    playbackChaptersScheduled = true;
    void awaitFrozenPersist()
      .then(() => ensurePlaybackChapters(jobId, job.pdf_storage_path))
      .catch((err) => {
        console.warn(
          `[Job ${jobId}] playback chapters:`,
          err instanceof Error ? err.message : err
        );
      });
  };
  let packed = frozen.sections;
  let sections = packed.map((s) => s.text);
  let packComplete = !frozen.finishPack;
  const openingCount = frozen.openingCount ?? packed.length;
  const applyFullPack = (full: { sections: typeof packed }) => {
    packed = full.sections;
    sections = packed.map((s) => s.text);
    packComplete = true;
  };
  let fullPackFlight: Promise<void> | null = null;
  const awaitFullPack = async (): Promise<void> => {
    if (!frozen.finishPack || packComplete) return;
    if (!fullPackFlight) {
      fullPackFlight = (async () => {
        applyFullPack(await frozen.finishPack!);
        const restudio = await hydrateStudioSections({
          jobId,
          sections: packed,
          defaultVoiceId: job.catalog_voice_id,
        }).catch(() => null);
        if (restudio) {
          packed = restudio.sections;
          sections = packed.map((s) => s.text);
          studioOverrides = restudio.overrides;
          studioMixedVoices = restudio.mixedVoices;
        }
        total = packed.length;
        if (kokoroBook) fanout = await kokoroLaneBudget();
      })();
    }
    await fullPackFlight;
  };
  const othersPromise = kokoroBook
    ? countOtherKokoroBooks(jobId)
    : Promise.resolve(0);
  const [studioHydrated, pronunciationEntries, kokoroRank] = await Promise.all([
    hydrateStudioSections({
      jobId,
      sections: packed,
      defaultVoiceId: job.catalog_voice_id,
    }).catch(() => null),
    job.user_id
      ? activePronunciationEntries(job.user_id, jobId).catch(() => [])
      : Promise.resolve([] as PronunciationEntry[]),
    kokoroBook
      ? kokoroFairnessRank(jobId, job.created_at)
      : Promise.resolve(0),
  ]);
  if (studioHydrated) {
    packed = studioHydrated.sections;
    sections = packed.map((s) => s.text);
  }
  // Opening sections are hydrated and claimed while the rest of the book
  // is still packing. Studio is applied again when that full pack lands.
  let studioMixedVoices = Boolean(studioHydrated?.mixedVoices);
  let studioOverrides = studioHydrated?.overrides ?? new Map();
  const dictSuffix = pronunciationCacheSuffix(pronunciationEntries);
  let total = packed.length;
  /**
   * Kokoro lanes: the split among the books running now, re-derived on every
   * claim so a book that starts mid-wave gets lanes as another book's
   * sections finish.
   */
  let kokoroOthersReady = false;
  const kokoroLaneBudget = async (): Promise<number> => {
    const others = kokoroOthersReady
      ? await countOtherKokoroBooks(jobId)
      : await othersPromise;
    kokoroOthersReady = true;
    // The opening pack is only the first sections. Until the rest is packed,
    // remaining work is unknown, so the lane plan must not treat that prefix
    // as the whole book.
    const remainingSections = packComplete
      ? total
      : Math.max(total, sowellCap, kokoroFleetCap, 1);
    const planned = planKokoroBookLanes({
      configured: sowellCap,
      fleet: kokoroFleetCap,
      activeBooks: others + 1,
      remainingSections,
      rank: kokoroRank,
    });
    return Math.max(1, Math.min(planned, kokoroLiveInFlightLimit()));
  };
  if (kokoroBook) {
    // Lanes for this book: the configured per-book cap, its fair share of the
    // fleet among the Kokoro books running now, and never more than it has
    // sections left to speak.
    fanout = await kokoroLaneBudget();
  }

  if (total === 0) {
    leaveKokoroGpuWarm();
    await awaitFrozenPersist();
    await failJob(jobId, lease, "No text to synthesize");
    return { done: true, nextIndex: 0, total: 0 };
  }

  if (job.job_kind === "takehome" || job.job_kind == null) {
    const [plan, usage] = await Promise.all([
      getPlan(job.user_id),
      monthlyUsage(job.user_id),
    ]);
    if (plan.monthlyHours != null) {
      const refusal = refusalForBook({
        plan,
        usage,
        charCount: text.length,
        sizeKnown: text.length > 0,
      });
      if (refusal) {
        await failJob(jobId, lease, refusal.message);
        return { done: true, nextIndex: 0, total };
      }
    }
  }

  if (
    typeof ttsOptions.narrationSpeed !== "number" ||
    !Number.isFinite(ttsOptions.narrationSpeed)
  ) {
    ttsOptions = {
      ...ttsOptions,
      narrationSpeed: initialNarrationSpeed({
        catalogVoiceId: job.catalog_voice_id,
        text,
      }),
    };
  }

  const pinOnThisWrite =
    cloneVoice && !storedPin && Boolean(pinForPack) ? pinForPack : null;
  if (
    (packComplete && job.total_sections !== total) ||
    job.char_count !== text.length ||
    job.tts_options !== JSON.stringify(ttsOptions) ||
    pinOnThisWrite
  ) {
    // The job was created before the text existed, so its stored size and
    // price came from zero characters. The first tick that sees the real
    // text corrects both. A clone pin known on this same tick rides along.
    const price = catalog
      ? estimatePriceEur({ charCount: text.length, voice: catalog })
      : null;
    await writeWithLease(
      jobId,
      lease,
      `UPDATE jobs SET total_sections = ?, char_count = ?, tts_options = ?,
         price_estimate_eur = COALESCE(?, price_estimate_eur),
         provider_pin = CASE
           WHEN ? IS NOT NULL AND provider_pin IS NULL THEN ?
           ELSE provider_pin
         END,
         updated_at = unixepoch()
       WHERE id = ? AND processing_lease_token = ?`,
      [
        packComplete ? total : job.total_sections,
        text.length,
        JSON.stringify(ttsOptions),
        price?.suggestedPriceEur ?? null,
        pinOnThisWrite,
        pinOnThisWrite,
      ]
    );
    if (pinOnThisWrite) {
      job.provider_pin = pinOnThisWrite;
    }
  }

  let segments = parseSegments(job.segments_json);
  const readyAtTickStart = readyIndexSet(segments);
  const liveJoinOn =
    (!process.env.VITEST || process.env.TTS_LIVE_JOIN === "1") &&
    !(kokoroBook && kokoroSkipsWorkerLiveJoin());
  // Declared here so a master that lands before the pin block still knows
  // whether section 0 was stored ahead of its CPU master. The block below
  // is what writes the pin; it starts from this same value.
  const clonePin: CloneProviderChoice | null = pinForPack;
  /**
   * OmniVoice may publish an unmastered MP3 opening for playback. Kokoro
   * openings are mastered locally; a WAV take that cannot be mastered stays
   * `mastering` and does not enter the live join as `.wav`.
   */
  const openingUnmastered = clonePin === "omnivoice" || kokoroBook;
  const openingPlaysBeforeMaster = (index: number) =>
    (clonePin === "omnivoice" || kokoroBook) && omnivoicePlaysBeforeMaster(index);
  /**
   * One snapshot writer for this tick. A direct `segments_json` UPDATE that
   * races an in-flight snapshot can commit first and then be overwritten.
   * Mutations bump `segmentEpoch`; a snapshot that is no longer current
   * does not commit, and the next flush writes the newer list.
   */
  let segmentEpoch = 0;
  let segmentWriteDirty = false;
  let segmentWriteLoop: Promise<void> | null = null;
  let segmentWriteError: unknown = null;
  let pendingNextSectionIndex: number | null = null;
  let highestNextSectionIndex = Math.max(0, job.next_section_index ?? 0);
  const inFlightClaims = new Set<number>();
  const writeLock = createAsyncMutex();
  const noteNextSectionIndex = (next: number): number => {
    const value = Math.max(highestNextSectionIndex, next);
    highestNextSectionIndex = value;
    pendingNextSectionIndex =
      pendingNextSectionIndex == null
        ? value
        : Math.max(pendingNextSectionIndex, value);
    return value;
  };
  let firstAudioPlaylistWritten = false;
  let firstSynthStamped = job.first_synth_done_at != null;
  let ttfaLogged = job.first_section_published_at != null;
  let playlistRepairFlight: Promise<boolean> | null = null;
  let playlistWaitTimedOut = false;
  const playlistFirstAudioWaitMs = (): number => {
    const raw = Number(process.env.LIVE_PLAYLIST_WAIT_MS);
    if (Number.isFinite(raw) && raw >= 0) return Math.min(20_000, Math.floor(raw));
    return 2000;
  };
  const section0Playable = (list: JobSegment[]): boolean => {
    const first = list.find((segment) => segment.index === 0);
    if (!first || first.status !== "ready" || !first.path.endsWith(".mp3")) return false;
    if (first.mastered !== true && !openingUnmastered) return false;
    return true;
  };
  const startPlaylistRepair = (list: JobSegment[]): Promise<boolean> => {
    if (!playlistRepairFlight) {
      const attempt = repairLivePlaylist({
        jobId,
        lease,
        segments: list,
        joinKinds: packed.map((section) => section.joinKind),
        crossfadeMs:
          typeof ttsOptions.crossfadeMs === "number" ? ttsOptions.crossfadeMs : undefined,
        liveJoinOn,
        openingUnmastered,
        sectionPlaylistHoldsLease: tickPlaylistHoldsLease,
      });
      const flight = attempt.finally(() => {
        if (playlistRepairFlight === flight) playlistRepairFlight = null;
      });
      playlistRepairFlight = flight;
    }
    return playlistRepairFlight;
  };
  const playlistAllowsFirstAudio = async (list: JobSegment[]): Promise<boolean> => {
    if (!section0Playable(list)) return false;
    // A section-parts playlist lists section 0 as soon as its copy lands;
    // the rolling full-book join is not part of the first-audio promise.
    if (!liveJoinOn) return true;
    if (firstAudioPlaylistWritten) return true;
    const playlistPath = `audiobooks/${jobId}/live.m3u8`;
    if (livePlaylistWritten(jobId)) {
      firstAudioPlaylistWritten = true;
      return true;
    }
    if (await fileExists(playlistPath)) {
      firstAudioPlaylistWritten = true;
      return true;
    }
    const flight = startPlaylistRepair(list);
    if (flight && !playlistWaitTimedOut) {
      // Bound the wait so a hung R2 copy cannot stall `flushSegmentWrites`.
      // Section 0 stays off the player-facing row until `live.m3u8` exists.
      const wrote = await withDeadline(flight, playlistFirstAudioWaitMs());
      if (wrote === true || livePlaylistWritten(jobId)) {
        firstAudioPlaylistWritten = true;
        return true;
      }
      if (isLiveJoinTimedOut(wrote)) playlistWaitTimedOut = true;
    }
    if (livePlaylistWritten(jobId) || (await fileExists(playlistPath))) {
      firstAudioPlaylistWritten = true;
      return true;
    }
    return false;
  };
  const persistSegmentSnapshot = async () => {
    const epoch = segmentEpoch;
    const snapshot = segments.slice();
    const anyReady = snapshot.some((segment) => segment.status === "ready");
    const newlyReady = snapshot.some(
      (segment) =>
        segment.status === "ready" &&
        Boolean(segment.path) &&
        !readyAtTickStart.has(segment.index)
    );
    const playlistReady = newlyReady ? await playlistAllowsFirstAudio(snapshot) : true;
    const stampFirst = newlyReady && playlistReady;
    // Keep section 0 off the player-facing row until `live.m3u8` exists.
    const published =
      liveJoinOn && section0Playable(snapshot) && !playlistReady
        ? snapshot.map((segment) =>
            segment.index === 0 && segment.status === "ready"
              ? { ...segment, status: "mastering" as const }
              : segment
          )
        : snapshot;
    const done = readyCount(published);
    if (segmentEpoch !== epoch) {
      segmentWriteDirty = true;
      return;
    }
    const nextIndex = noteNextSectionIndex(
      pendingNextSectionIndex ??
        lowestUnclaimedAfter(snapshot, total, [...inFlightClaims])
    );
    const timing = stampFirst
      ? `first_section_at = COALESCE(first_section_at, unixepoch()),
         first_section_published_at = COALESCE(first_section_published_at, unixepoch()),
         first_synth_done_at = COALESCE(first_synth_done_at, unixepoch()),
         last_section_at = unixepoch(),`
      : newlyReady
        ? `last_section_at = unixepoch(),`
        : "";
    await writeWithLease(
      jobId,
      lease,
      `UPDATE jobs SET next_section_index = ?, segments_json = ?, progress = ?,
         current_section = ?, total_sections = ?, tts_options = ?,
         ${timing}
         ${anyReady ? "clone_wait_started_at = NULL," : ""}
         status = 'processing', updated_at = unixepoch()
       WHERE id = ? AND processing_lease_token = ?`,
      [
        nextIndex,
        JSON.stringify(published),
        narrationProgressPercent(done, total),
        done,
        packComplete ? total : job.total_sections,
        JSON.stringify(ttsOptions),
      ]
    );
    if (stampFirst) {
      job.clone_wait_started_at = null;
      if (!ttfaLogged) {
        ttfaLogged = true;
        const markers = await queryOne<{
          upload_ready_at: number | null;
          first_claim_at: number | null;
          first_synth_done_at: number | null;
          first_section_published_at: number | null;
          first_section_at: number | null;
        }>(
          `SELECT upload_ready_at, first_claim_at, first_synth_done_at,
                  first_section_published_at, first_section_at
             FROM jobs WHERE id = ? LIMIT 1`,
          [jobId]
        ).catch(() => null);
        console.info(
          `[ttfa] ${JSON.stringify({
            jobId,
            stage: "first_section_published",
            uploadReadyAt: markers?.upload_ready_at ?? null,
            firstClaimAt: markers?.first_claim_at ?? null,
            firstSynthDoneAt: markers?.first_synth_done_at ?? null,
            firstSectionAt: markers?.first_section_at ?? null,
            firstSectionPublishedAt: markers?.first_section_published_at ?? null,
          })}`
        );
      }
    }
    if (segmentEpoch !== epoch) segmentWriteDirty = true;
    if (anyReady) schedulePlaylistRepair();
  };
  const schedulePlaylistRepair = () => {
    playlistRepairDirty = true;
    if (playlistRepairLoop) return;
    playlistRepairLoop = (async () => {
      try {
        while (playlistRepairDirty) {
          playlistRepairDirty = false;
          await repairLivePlaylist({
            jobId,
            lease,
            segments: segments.slice(),
            joinKinds: packed.map((section) => section.joinKind),
            crossfadeMs:
              typeof ttsOptions.crossfadeMs === "number"
                ? ttsOptions.crossfadeMs
                : undefined,
            liveJoinOn,
            openingUnmastered,
            sectionPlaylistHoldsLease: tickPlaylistHoldsLease,
          });
        }
      } catch (err) {
        console.warn(
          `[Job ${jobId}] live playlist:`,
          err instanceof Error ? err.message : err
        );
      } finally {
        playlistRepairLoop = null;
        if (playlistRepairDirty) schedulePlaylistRepair();
        else flushAfterPlaylist?.();
      }
    })();
  };
  const flushSegmentWrites = async (): Promise<void> => {
    segmentWriteDirty = true;
    if (!segmentWriteLoop) {
      segmentWriteError = null;
      segmentWriteLoop = (async () => {
        try {
          while (segmentWriteDirty) {
            segmentWriteDirty = false;
            await persistSegmentSnapshot();
          }
        } catch (err) {
          segmentWriteError = err;
          segmentWriteDirty = true;
          throw err;
        } finally {
          segmentWriteLoop = null;
        }
      })();
    }
    await segmentWriteLoop;
    if (segmentWriteError) throw segmentWriteError;
    if (segmentWriteDirty) await flushSegmentWrites();
  };
  flushAfterPlaylist = () => {
    if (!liveJoinOn || firstAudioPlaylistWritten) return;
    if (!section0Playable(segments)) return;
    if (!livePlaylistWritten(jobId)) return;
    void flushSegmentWrites().catch((err) => {
      console.warn(
        `[Job ${jobId}] first audio stamp:`,
        err instanceof Error ? err.message : err
      );
    });
  };
  /**
   * Persist a segment list that has newly playable sections, then extend
   * the rolling playlist. Start-of-pass promotion, a master that lands
   * during the page, and the tick-end adopt all come through here, so the
   * playlist grows with the row instead of waiting for the book to finish.
   * Landed rows are merged under `writeLock` and the playlist wait plus the
   * DB write go through `flushSegmentWrites`. Replacing `segments` with the
   * list from before that wait dropped a retry or failure written meanwhile.
   * The flush above is the real writer: a promotion that then stops the
   * book still stores the merged list.
   */
  const publishMasterResults = async (next: JobSegment[]) => {
    let changed = false;
    await writeLock(async () => {
      for (const incoming of next) {
        const current = segments.find((segment) => segment.index === incoming.index);
        if (!current) {
          segments = upsertSegment(segments, incoming);
          changed = true;
          continue;
        }
        // A retry or failure written while this list was being built stays.
        if (current.status === "retry" || current.status === "failed") continue;
        if (current.status === "mastering") {
          segments = upsertSegment(segments, incoming);
          changed = true;
          continue;
        }
        if (
          current.status === "ready" &&
          incoming.status === "ready" &&
          current.mastered !== true &&
          (incoming.mastered === true || incoming.path !== current.path)
        ) {
          segments = upsertSegment(segments, incoming);
          changed = true;
        }
      }
      if (!changed) return;
      segmentEpoch += 1;
      segmentWriteDirty = true;
    });
    if (changed) await flushSegmentWrites();
  };
  // A crash can leave raw takes on disk with an empty segments_json, so
  // orphan recovery still lists storage. Promotion only has work when a
  // segment row already exists.
  const recovered = jobMayHaveOrphanRawSections({
    segments,
    totalSections: job.total_sections,
    nextSectionIndex: job.next_section_index,
    firstSectionAt: job.first_section_at,
  })
    ? await recoverOrphanRawSections({
        jobId,
        segments,
        total,
        sectionText: (index) => sections[index] ?? "",
      })
    : { segments, recovered: 0 };
  if (recovered.recovered > 0) {
    segments = recovered.segments;
    await writeWithLease(
      jobId,
      lease,
      `UPDATE jobs SET segments_json = ?, updated_at = unixepoch()
       WHERE id = ? AND processing_lease_token = ?`,
      [JSON.stringify(segments)]
    );
  }
  // A playNow opening held as `mastering` while `live.m3u8` was missing has
  // no raw take and no master task. Promote it from the stored MP3 here;
  // the flush still waits for the playlist before advertising section 0.
  const heldPlayNow = await recoverHeldPlayNowSections(jobId, segments);
  if (heldPlayNow.changed) {
    segments = heldPlayNow.segments;
    await flushSegmentWrites();
  }
  // A retry or failure that still has its take is remastered. Claiming it
  // would ask the removed modal engine to speak the section again.
  if (pinForPack === "modal") {
    const restored = restoreModalStoredTakes(segments);
    if (restored.changed) {
      segments = restored.segments;
      await writeWithLease(
        jobId,
        lease,
        `UPDATE jobs SET segments_json = ?, updated_at = unixepoch()
         WHERE id = ? AND processing_lease_token = ?`,
        [JSON.stringify(segments)]
      );
    }
    // A failed master stays failed through enqueue. Reopen it so promote
    // can run the stored take again instead of marking the section failed.
    for (const segment of segments) {
      if (segment.status !== "mastering" || !segment.rawPath) continue;
      const masterId = cpuTaskId("master", jobId, segment.index);
      const master = await getCpuTask(masterId);
      if (master?.status !== "failed") continue;
      const dot = segment.rawPath.lastIndexOf(".");
      await reopenCpuTaskForRaw({
        id: masterId,
        kind: "master",
        jobId,
        sectionIndex: segment.index,
        inputPath: segment.rawPath,
        outputPath:
          master.output_path ||
          `audiobooks/${jobId}/${sectionObjectName(segment.index, "mp3")}`,
        payload: {
          chain: sectionMasterChain(clonePin, catalog?.id ?? job.catalog_voice_id),
          extension: dot >= 0 ? segment.rawPath.slice(dot + 1) || "mp3" : "mp3",
        },
      });
    }
  }
  const promoted =
    segments.length === 0
      ? { segments, changed: false, unavailable: false, waiting: false }
      : await promoteFinishedSections(jobId, segments);
  if (promoted.changed) {
    await publishMasterResults(promoted.segments);
  }
  if (promoted.unavailable) {
    await awaitFrozenPersist();
    await stopBook(jobId, lease, MODAL_WORKSPACE_DISABLED_MESSAGE, null);
    return {
      done: true,
      nextIndex: job.next_section_index ?? 0,
      total: job.total_sections ?? 0,
    };
  }
  let cpuBacklog = promoted.waiting;
  // Stored takes are recovered, promoted, and adopted before a removed
  // modal pin can fail the book. Mastering does not need that engine.
  if (pinForPack === "modal") {
    if (segments.some((segment) => segment.status === "mastering")) {
      const adopted = await adoptLandedMasters(jobId, segments);
      if (adopted.changed) {
        await publishMasterResults(adopted.segments);
      }
    }
    if (modalPinNeedsSynthesis(segments, total)) {
      await failJob(jobId, lease, RETIRED_CLONE_ENGINE_MESSAGE);
      return {
        done: true,
        nextIndex: job.next_section_index ?? 0,
        total,
      };
    }
  }
  if (liveJoinOn) resumeLiveJoin(jobId);

  if (segments.some((segment) => segment.index === 0 && segment.status === "ready")) {
    schedulePlaybackAfterSection0();
  }

  const provider = resolveStockAdapter({
    provider: providerId,
    model: modelSlug,
    catalogVoiceId: job.catalog_voice_id,
  });

  const envPerTick = Number(process.env.TTS_SECTIONS_PER_TICK || String(fanout));
  /**
   * How many sections one tick may claim.
   *
   * An explicit `sectionsPerTick` still wins: a tight-budget wave uses it to
   * synthesize one section at a time so the caller can answer, and a test uses
   * it to pin a tick to one section.
   *
   * Kokoro CPU books plan their lanes dynamically (`kokoroLaneBudget`), so a
   * tick opens the whole per-book ceiling and lets the budget gate each claim.
   * A book that starts mid-wave then takes lanes as another book finishes
   * sections instead of being stuck at the share it saw at tick start.
   *
   * `TTS_SECTIONS_PER_TICK` is the Edge wave size. It must not become the
   * Kokoro lane count: book 95626151 ran 8 lanes on a 64-call ONNX fleet
   * because that env was still applied here. `opts.sectionsPerTick` still
   * limits how many sections this tick claims; it does not size the pool.
   */
  const claimDefault = kokoroBook
      ? sowellCap
      : Number.isFinite(envPerTick)
        ? envPerTick
        : fanout;
  const claimRequest = kokoroBook ? sowellCap : (opts?.sectionsPerTick ?? claimDefault);
  const claimCeiling = kokoroBook
      ? sowellCap
      : providerId === "paradee"
        ? fanout
      : isEdgeOrGoogleProvider(providerId)
        ? edgeGoogleInFlightLimit()
        : FISH_ACCOUNT_CONCURRENCY;
  // An opening pack is shorter than the book. Do not size the pool from that
  // prefix, or a long book stays on a handful of lanes after the rest lands.
  const claimTotal = packComplete ? total : Math.max(total, claimRequest, fanout, 1);
  const maxClaim = kokoroBook
      ? Math.min(claimRequest, sowellCap, kokoroFleetCap, Math.max(1, claimTotal))
      : Math.min(claimRequest, fanout, claimCeiling, Math.max(1, claimTotal));
  const stopAt = opts?.deadlineMs
    ? opts.deadlineMs - tickWriteHeadroomMs(opts.deadlineMs - Date.now())
    : undefined;

  // Pin the clone engine for this book before any section renders.
  //
  // Decided once and stored on the row, so a container that is slow at section
  // 3 cannot hand section 4 to a different engine. `provider_pin` wins over the
  // current env, which means changing `CLONE_TTS_PROVIDER` mid-book does not
  // change a book that is already running.
  let pinnedAt: number | null = null;
  // A book stored before Drama 3 was removed is re-pinned to an engine that
  // actually speaks this clone. Its already-stored sections stay untouched;
  // only what is left to render moves. `pinForPack` already resolved it.
  if (storedPin === "drama3" && cloneVoice && clonePin) {
    console.warn(
      `[Job ${jobId}] legacy drama3 pin resolved to ${clonePin}` +
        " (Drama 3 is no longer a clone engine)"
    );
    await execute(
      `UPDATE jobs SET provider_pin = ?, updated_at = unixepoch()
       WHERE id = ? AND provider_pin = 'drama3'`,
      [clonePin, jobId]
    ).catch(() => undefined);
  }
  if (
    cloneVoice &&
    voiceId.startsWith("omni:") &&
    (storedPin === "fish" || storedPin === "drama3") &&
    clonePin === "omnivoice"
  ) {
    await execute(
      `UPDATE jobs SET provider_pin = ?, updated_at = unixepoch()
       WHERE id = ? AND processing_lease_token = ?
         AND provider_pin IN ('fish', 'drama3')`,
      [clonePin, jobId, lease]
    ).catch(() => undefined);
    job.provider_pin = clonePin;
    console.warn(
      `[Job ${jobId}] local omni clone re-pinned from ${storedPin} to omnivoice`
    );
  }
  if (cloneVoice && !storedPin && clonePin) {
    if (job.provider_pin !== clonePin) {
      await execute(
        `UPDATE jobs SET provider_pin = ?, updated_at = unixepoch()
         WHERE id = ? AND processing_lease_token = ? AND provider_pin IS NULL`,
        [clonePin, jobId, lease]
      ).catch(() => undefined);
      job.provider_pin = clonePin;
    }
    pinnedAt = Date.now();
    console.log(`[Job ${jobId}] clone provider pinned to ${clonePin}`);
  }

  /**
   * A Modal CPU master is accepted before the container writes the file.
   * The paged clone path adopts each page as it lands. A rolling pool
   * (Kokoro, Edge) keeps claiming for the whole tick, so this
   * poller publishes those landed masters while speech is still running.
   * The snapshot is a read of the in-memory `segments` list and does not
   * wait on `storeSection` Turso writes. The Turso/R2 walk then runs with
   * `writeLock` released. The merge upserts only rows that are still
   * `mastering`, so a concurrent `storeSection` is not clobbered. Lease
   * loss stops the pool; any other error is logged and the next poll tries
   * again.
   */
  const rollingMasterAdoptPollMs = (() => {
    const raw = Number(process.env.MASTER_ADOPT_POLL_MS);
    if (Number.isFinite(raw) && raw >= 50) return Math.min(5_000, Math.floor(raw));
    return 1_500;
  })();
  let rollingMasterAdoptStop = false;
  let rollingMasterAdoptLeaseLost: LeaseLostError | null = null;
  let rollingMasterAdoptLoop: Promise<void> | null = null;
  let rollingMasterAdoptTimer: ReturnType<typeof setTimeout> | null = null;
  let rollingMasterAdoptWake: (() => void) | null = null;
  const clearRollingMasterAdoptTimer = () => {
    if (rollingMasterAdoptTimer) {
      clearTimeout(rollingMasterAdoptTimer);
      rollingMasterAdoptTimer = null;
    }
    const wake = rollingMasterAdoptWake;
    rollingMasterAdoptWake = null;
    wake?.();
  };
  const waitForRollingMasterAdoptTick = async () => {
    if (rollingMasterAdoptStop || opts?.signal?.aborted) return;
    await new Promise<void>((resolve) => {
      rollingMasterAdoptWake = resolve;
      rollingMasterAdoptTimer = setTimeout(() => {
        rollingMasterAdoptTimer = null;
        rollingMasterAdoptWake = null;
        resolve();
      }, rollingMasterAdoptPollMs);
    });
  };
  const adoptLandedMastersLocked = async () => {
    let more = true;
    while (more && !rollingMasterAdoptStop && !opts?.signal?.aborted) {
      if (rollingMasterAdoptStop) return;
      if (!segments.some((segment) => segment.status === "mastering")) return;
      const snapshot = segments.slice();
      const adopted = await adoptLandedMasters(jobId, snapshot, {
        doneOnly: true,
        limit: ROLLING_MASTER_ADOPT_BATCH,
      });
      more = adopted.more && adopted.changed;
      if (!adopted.changed) return;
      let changed = false;
      await writeLock(async () => {
        if (rollingMasterAdoptStop) return;
        const adoptedByIndex = new Map(
          adopted.segments.map((segment) => [segment.index, segment])
        );
        for (const current of segments) {
          if (current.status !== "mastering") continue;
          const landed = adoptedByIndex.get(current.index);
          if (landed?.status !== "ready") continue;
          segments = upsertSegment(segments, landed);
          segmentEpoch += 1;
          changed = true;
        }
      });
      if (changed) await flushSegmentWrites();
    }
  };
  const startRollingMasterAdopt = () => {
    if (rollingMasterAdoptLoop) return;
    rollingMasterAdoptStop = false;
    rollingMasterAdoptLeaseLost = null;
    rollingMasterAdoptLoop = (async () => {
      while (!rollingMasterAdoptStop && !opts?.signal?.aborted) {
        try {
          if (segments.some((segment) => segment.status === "mastering")) {
            if (await takehomeLeaseStopped(jobId, lease)) {
              throw new LeaseLostError(jobId);
            }
            await adoptLandedMastersLocked();
          }
        } catch (err) {
          if (err instanceof LeaseLostError) {
            rollingMasterAdoptLeaseLost = err;
            rollingMasterAdoptStop = true;
            return;
          }
          console.warn(
            `[Job ${jobId}] master adopt:`,
            err instanceof Error ? err.message : err
          );
        }
        await waitForRollingMasterAdoptTick();
      }
    })();
    void rollingMasterAdoptLoop.catch((err) => {
      console.warn(
        `[Job ${jobId}] master adopt:`,
        err instanceof Error ? err.message : err
      );
    });
  };
  const stopRollingMasterAdopt = async () => {
    rollingMasterAdoptStop = true;
    clearRollingMasterAdoptTimer();
    const loop = rollingMasterAdoptLoop;
    rollingMasterAdoptLoop = null;
    if (loop) await loop.catch(() => undefined);
  };
  const throwIfAdoptLostLease = (poolFailed: boolean) => {
    if (!poolFailed && rollingMasterAdoptLeaseLost) throw rollingMasterAdoptLeaseLost;
  };
  const speechRate: SpeechRate = { chars: 0, seconds: 0 };
  // Clone voices only: reference pitch profile for the per-section squeak guard.
  const squeakGuard = await resolveSqueakGuard({
    userId: job.user_id,
    catalogVoiceId: catalog?.id ?? job.catalog_voice_id,
    providerId: provider.id,
  }).catch(() => null);
  const edgeGate: InFlightGate | null = isEdgeOrGoogleProvider(providerId)
    ? createInFlightGate(maxClaim)
    : null;
  if (edgeGate) bindEdgeGoogleGate(edgeGate);

  if (stopAt && Date.now() >= stopAt) {
    console.log(
      `[Job ${jobId}] tick budget reached before claim — parking queued`
    );
  } else if (!allIndexesReady(segments, total)) {
    /**
     * One section, correct on both claim orders: a first-pass failure is
     * parked as `retry` (one more hole attempt later in this tick or a later
     * tick), and a retry failure becomes permanently `failed`. Results go
     * into `segments_json` with an index-stable object name, so a restarted
     * worker reuses what is stored and re-claims only unfinished sections.
     */
    let cloneColdSeen = false;
    let cloneHeld = false;
    let cloneHoldQueued = false;
    let cloneHoldSec = 30;
    let kokoroDeployHold = false;
    let kokoroHoldError: string | null = null;
    // Set when this tick already rendered and published the clone batch.
    // The generic claim below would otherwise speak the same sections again,
    // one row per call, including takes that are already in the section cache.
    let modalPrefetchHandled = false;
    // A shared cap that is only partly free. Sections that already hold a
    // slot finish and write before the tick returns the book to the queue.
    let providerCapFull = false;
    /**
     * The last hard provider fault (a non-cold 5xx / unusable audio) seen in
     * this tick, if any. Presence means OmniVoice answered and its
     * answer was an error, so the tick holds the book
     * rather than fail it on a section that has spent its retries.
     */
    let cloneProviderFaultSeen: string | null = null;
    // Listen-prep was the only writer of stored marks, so nothing is left to
    // peek; lexical cues still apply to a fish section.
    const performanceMarks: PerformanceMark[] = [];
    const omnivoiceSendText = (index: number): string =>
      applyPronunciationDictionary(
        omnivoiceSpokenSection(sections[index] ?? ""),
        pronunciationEntries
      );
    let omnivoiceReferencePace: number | null = null;
    let omnivoicePaceKnown = false;
    let omnivoicePace = omnivoiceTakehomeSpeed(ttsOptions.narrationSpeed, null);
    const rememberOmniVoicePace = async (): Promise<void> => {
      if (!omnivoicePaceKnown && omnivoicePrepared) {
        const loaded = await omnivoicePrepared;
        omnivoiceReferencePace = loaded instanceof Error ? null : loaded.pace;
        omnivoicePaceKnown = true;
      }
      omnivoicePace = omnivoiceTakehomeSpeed(
        ttsOptions.narrationSpeed,
        omnivoiceReferencePace
      );
    };
    const omnivoiceSectionCached = async (index: number): Promise<boolean> => {
      if (!voiceId) return false;
      if (process.env.TTS_SECTION_CACHE === "0") return false;
      if (process.env.VITEST && process.env.TTS_SECTION_CACHE !== "1") return false;
      if (segments.some((segment) => segment.index === index && segment.status === "retry")) {
        return false;
      }
      await rememberOmniVoicePace();
      const key = omnivoiceTakehomeSectionCacheKey({
        text: omnivoiceSendText(index),
        voiceId,
        model: modelSlug || catalog?.model || "",
        index,
        narrationSpeed: ttsOptions.narrationSpeed,
        referencePace: omnivoiceReferencePace,
        catalogVoiceId: catalog?.id ?? job.catalog_voice_id,
        pauseStyle: ttsOptions.pauseStyle,
        dictSuffix,
      });
      const audio = await readSectionCache(key, "mp3");
      return Boolean(audio && !isEmptyOrSilentAudio(audio));
    };
    const rerenderOmniVoiceSection = async (
      index: number,
      spoken: string
    ): Promise<
      | { audio: Buffer; contentType: string; premastered?: boolean; cacheable?: boolean }
      | { busy: true }
      | null
    > => {
      if (!omnivoicePrepared || !voiceId || !catalog) return null;
      if (!(await takehomeLeaseHeld(jobId, lease))) return null;
      const loaded = await omnivoicePrepared;
      if (loaded instanceof Error) return null;
      if (!(await takehomeLeaseHeld(jobId, lease))) return null;
      try {
        const batch = await synthesizeOmniVoiceBatch({
          jobId,
          catalogVoiceId: catalog.id,
          voiceId,
          reference: loaded,
          speed: omnivoicePace,
          items: [{ key: String(index), text: spoken }],
          seed: omnivoiceSeed(jobId, [String(index)], cloneSeedEpoch(segments) + 1),
          pauseStyle: ttsOptions.pauseStyle,
        });
        const row = batch.items.find((item) => item.key === String(index));
        return row
          ? {
              audio: row.audio,
              contentType: "audio/mpeg",
              premastered: row.premastered === true,
              cacheable: row.cacheable,
            }
          : null;
      } catch (err) {
        if (err instanceof OmniVoiceBusyError) return { busy: true };
        throw err;
      }
    };
    const replaceOmniVoiceSection = async (
      index: number,
      audioPath: string,
      audio: Buffer,
      contentType: string,
      durationSec: number | null
    ): Promise<boolean> => {
      if (!(await takehomeLeaseHeld(jobId, lease))) return false;
      if (await omnivoiceRollingIncludes(jobId, index)) return false;
      const slash = audioPath.lastIndexOf("/");
      const directory = slash >= 0 ? audioPath.slice(0, slash) : "";
      const filename = slash >= 0 ? audioPath.slice(slash + 1) : audioPath;
      let wrote = false;
      await writeLock(async () => {
        if (!(await takehomeLeaseHeld(jobId, lease))) return;
        if (await omnivoiceRollingIncludes(jobId, index)) return;
        const current = segments.find((segment) => segment.index === index && segment.status === "ready");
        if (!current) return;
        await uploadFile(directory, filename, audio, contentType);
        const duration =
          durationSec != null && durationSec > 0 ? durationSec : current.durationSeconds;
        segments = upsertSegment(segments, {
          ...current,
          ...(duration != null ? { durationSeconds: duration } : {}),
        });
        segmentEpoch += 1;
        wrote = true;
      });
      if (!wrote) return false;
      try {
        await flushSegmentWrites();
      } catch (err) {
        if (!(err instanceof LeaseLostError)) throw err;
        return false;
      }
      return true;
    };
    /**
     * Speech for one section, up to the moment the provider returns audio.
     *
     * The lane is free as soon as this resolves: the container permit is
     * released here, and mastering / transcript QA / the segment write are
     * handed back as `store` so a caller **can** run them detached. That is
     * what lets the Kokoro CPU pool overlap mastering with the next section's
     * speech, which used to serialise a whole wave.
     */
    const renderSection = async (
      index: number,
      nextWriteIndex: () => number,
      openingAudio?: Buffer,
      /**
       * Set when the pool decided this section belongs on the L4. The take is
       * rendered there and, if that fails for any reason, the same section is
       * rendered on the CPU fleet instead — never a different voice, and
       * never a second take of audio that was already returned.
       */
      kokoroGpu?: boolean,
      /**
       * Released as soon as the L4 attempt ends, before any CPU fallback.
       * Holding the slot through that fallback would park an L4 lane this
       * section is no longer using. `renderSection` releases it at most
       * once per attempt, so callers do not need their own guard for the
       * hedge's early CPU-win release plus the GPU promise's `finally`.
       */
      releaseKokoroGpu?: () => void,
      openingPremastered?: boolean,
      /**
       * Race this section on the L4 and the CPU fleet concurrently. Set by
       * the pool only while the L4 is unconfirmed, CPU can serve the voice,
       * and the warm POST has answered. The first `ok: true` wins, the
       * loser is aborted and dropped, and only the winner is stored.
       */
      kokoroGpuHedge?: boolean,
      /**
       * Fired synchronously when the hedged GPU attempt starts. The pool
       * uses it to tell a hedge that never started a GPU promise (so its
       * own finally may clear the in-flight flag) from one whose GPU
       * promise is still settling in the background after a CPU win.
       */
      onKokoroGpuHedgeStarted?: () => void,
      /**
       * Fired from the hedged GPU promise's own `finally`. When CPU wins
       * the hedge this section returns while the aborted GPU attempt is
       * still settling; the pool must keep its single-probe flag set
       * until this fires, or the next section starts an overlapping probe.
       */
      onKokoroGpuHedgeSettled?: () => void,
      /**
       * Per-section abort for a CPU render. The pool fires it when the L4
       * becomes available, so the section's claim is released and a GPU
       * lane reclaims it instead of the playable prefix waiting on a slow
       * CPU take. Only the CPU attempt reads it; a GPU attempt in this
       * call gets its own signal handling. When it fires, this attempt
       * releases the claim without recording retry/failed, and a take
       * that arrives anyway (the provider ignored the abort) is dropped
       * rather than stored beside the GPU reclaim.
       */
      sectionAbortSignal?: AbortSignal
    ): Promise<{
      result: SynthesisSuccess | SynthesisFailure;
      /** Mastering + the segment row. No-op for a failed take. */
      store: () => Promise<void>;
      /** True when the take came from the L4 rather than the CPU fleet. */
      usedGpu?: boolean;
      /**
       * Why the L4 missed, kept after a successful CPU fallback. The pool
       * needs this to tell a 429 (busy, retry later) from a hard miss.
       */
      gpuMiss?: string;
      /** True when that miss was a 429. Later claims may try the L4 again. */
      gpuBusy?: boolean;
      /**
       * True when the CPU side won a hedge while the L4 attempt was still
       * pending (not failed). The pool keeps CPU serving and re-hedges a
       * later section instead of giving up on the L4 for this tick.
       */
      gpuHedgeCpuWon?: boolean;
      /** True when the L4 attempt failed or timed out before the CPU win. */
      gpuHardMiss?: boolean;
    }> => {
      if (await takehomeLeaseStopped(jobId, lease)) {
        throw new LeaseLostError(jobId);
      }
      let localOpenerHeld = false;
      if (
        kokoroBook &&
        index === 0 &&
        !kokoroGpu &&
        kokoroLocalOpenerConfigured() &&
        claimKokoroLocalOpenerSlot()
      ) {
        localOpenerHeld = true;
      }
      const capacitySlot =
        localOpenerHeld || kokoroGpu
          ? null
          : providerId === "edge"
          ? await holdEdgeSectionSlot(edgeGoogleSectionConcurrency())
          : providerId === "paradee"
            ? await holdNamedProviderSlot("paradee", paradeeFanout())
            : kokoroBook
              ? index === 0
                ? null
                : await holdNamedProviderSlot(
                    "kokoro",
                    kokoroFleetCap,
                    KOKORO_SLOT_WAIT_MS
                  )
            : providerId === "fish"
              ? null
              : await holdNamedProviderSlot(
                  providerId,
                  FISH_ACCOUNT_CONCURRENCY
                );
      const life = openSectionLifecycle(
        jobId,
        provider.id,
        sections[index]!,
        kokoroGpu && gpuRequired && !gpuConfirmed
          ? kokoroGpuSectionAttemptBudgetMs(
              sections[index]!,
              false,
              opts?.deadlineMs
            )
          : kokoroGpu && !gpuRequired
            ? kokoroGpuHedgeTimeoutMs(sections[index]!)
            : undefined
      );
      let slotReleased = false;
      const releaseSlot = async () => {
        if (slotReleased) return;
        slotReleased = true;
        await capacitySlot?.release();
      };
      // Release the L4 fleet slot at most once for this attempt. The hedge
      // CPU-win path releases early while the GPU promise is still
      // settling; that promise's `finally` releases again (and the pool's
      // own finally does too). The pool's release is already guarded, but
      // this wrapper makes the `releaseKokoroGpu` contract idempotent for
      // any release function a caller hands in, so a second call can never
      // free another lane's slot.
      let kokoroGpuReleased = false;
      const releaseKokoroGpuOnce = () => {
        if (kokoroGpuReleased) return;
        kokoroGpuReleased = true;
        releaseKokoroGpu?.();
      };
      // True when the mastering half now owns the lease cover and the
      // segment write. The caller must run `store` or the cover leaks.
      let handedOff = false;
      let usedGpu = false;
      let gpuMiss: string | undefined;
      let gpuHedgeCpuWon = false;
      let gpuHardMiss = false;
      const gpuMissFields = () => ({
        ...(gpuMiss
          ? {
              gpuMiss,
              ...(/Kokoro L4 is busy/i.test(gpuMiss) ? { gpuBusy: true } : {}),
            }
          : {}),
        ...(gpuHedgeCpuWon ? { gpuHedgeCpuWon: true } : {}),
        ...(gpuHardMiss ? { gpuHardMiss: true } : {}),
      });
      // A reassigned CPU attempt is not a synthesis failure: the pool
      // fired `sectionAbortSignal` because a GPU lane is taking this
      // section over. Release the claim without writing a retry/failed
      // row (a retry row would burn the section's next attempt, and a
      // section already on retry would be failed outright), and discard
      // the take even when the provider ignored the abort and answered
      // late, so it cannot race the GPU reclaim's store.
      const reassignedToGpu = () => sectionAbortSignal?.aborted === true;
      const reassignedResult = () => ({
        result: {
          ok: false as const,
          error: "CPU render reassigned to the Kokoro L4",
        },
        store: async () => {},
        ...gpuMissFields(),
      });
      const stopIfLeaseLost = async () => {
        if (await takehomeLeaseStopped(jobId, lease)) {
          throw new LeaseLostError(jobId);
        }
      };
      try {
        if (clonePin === "omnivoice") await rememberOmniVoicePace();
        const sectionCatalogId = packed[index]?.voiceId || job.catalog_voice_id;
        let sectionCatalog = catalog;
        let sectionProvider = provider;
        let sectionVoiceId = voiceId;
        let sectionClonePin = clonePin;
        let sectionModelSlug = modelSlug;
        if (sectionCatalogId && sectionCatalogId !== (catalog?.id ?? job.catalog_voice_id)) {
          const resolved = await getCatalogVoice(sectionCatalogId, { userId: job.user_id });
          if (resolved) {
            sectionCatalog = resolved;
            sectionProvider = resolveStockAdapter({
              provider: resolved.provider,
              model: resolved.model,
              catalogVoiceId: resolved.id,
            });
            sectionVoiceId = resolved.providerVoiceId;
            sectionModelSlug = resolved.model;
            sectionClonePin = resolved.id.startsWith("clone:")
              ? resolved.providerVoiceId?.startsWith("omni:")
                ? "omnivoice"
                : clonePin ?? (omnivoiceConfigured() ? "omnivoice" : "fish")
              : null;
          }
        }
        const studioSpeed = studioOverrides.get(index)?.speed ?? undefined;
        const synthArgs = {
            jobId,
            index,
            sectionText: sections[index]!,
            previousSectionText: index > 0 ? sections[index - 1] : "",
            performanceMarks,
            frozen: packed[index],
            provider: sectionProvider,
            voiceId: sectionVoiceId,
            catalog: sectionCatalog,
            modelSlug: sectionModelSlug,
            ttsOptions,
            studioSpeed,
            pronunciationEntries,
            dictSuffix,
            studioAssignment: studioHydrated?.assignment ?? null,
            studioOverride: studioOverrides.get(index) ?? null,
            defaultVoiceId: job.catalog_voice_id,
            userId: job.user_id,
            openingAudio,
            openingPremastered,
            clonePin: sectionClonePin,
            omnivoiceReferencePace:
              sectionClonePin === "omnivoice" ? omnivoiceReferencePace : undefined,
            squeakGuard,
            // A per-section abort (CPU render reassigned to a freed GPU)
            // rides beside the tick signal; either one stops the attempt.
            abortSignal: sectionAbortSignal
              ? opts?.signal
                ? AbortSignal.any([opts.signal, sectionAbortSignal])
                : sectionAbortSignal
              : opts?.signal,
            useCache:
              segments.find((segment) => segment.index === index)?.status === "retry"
                ? false
                : undefined,
            // The long cold-restore wait (no abort clock) is kept only
            // when the CPU fleet cannot speak this voice. Otherwise the
            // L4 attempt uses the tight hedge timeout and fails over.
            // `kokoroGpuRequired` carries the same gate into
            // `synthesizeSection`, so a confirmed `gpuRequired` attempt
            // keeps the normal section clock instead of the hedge clock.
            kokoroGpuRequired: gpuRequired,
            kokoroGpuColdRestore:
              kokoroGpu && !gpuConfirmed && gpuRequired,
          };
        let synthesized: SynthesisSuccess | SynthesisFailure;
        let hedgeTriedCpu = false;
        if (kokoroGpu) {
          if (kokoroGpuHedge && !gpuRequired && !gpuConfirmed) {
            // Hedge the unconfirmed L4 against the warm CPU fleet. Both
            // attempts start together, each with its own AbortController;
            // the first `ok: true` wins, the loser is aborted and dropped,
            // and only the winner's take is stored below (single store).
            // A hung GPU therefore cannot stall playback: the CPU take
            // publishes as soon as it lands. If the GPU wins and the take
            // is not a cache hit, the ok-branch below confirms the L4 for
            // this tick and later sections route straight to it.
            const gpuAbort = new AbortController();
            const cpuAbort = new AbortController();
            const abortHedge = () => {
              gpuAbort.abort();
              cpuAbort.abort();
            };
            if (opts?.signal) {
              if (opts.signal.aborted) abortHedge();
              else opts.signal.addEventListener("abort", abortHedge, { once: true });
            }
            let gpuResult: SynthesisSuccess | SynthesisFailure | null = null;
            let cpuResult: SynthesisSuccess | SynthesisFailure | null = null;
            let gpuFailure: string | undefined;
            const hedgeFailure = (err: unknown): SynthesisFailure => ({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
            const noteGpuResult = (
              r: SynthesisSuccess | SynthesisFailure
            ): SynthesisSuccess | SynthesisFailure => {
              gpuResult = r;
              if (
                !r.ok &&
                !gpuAbort.signal.aborted &&
                !/Kokoro L4 is busy/i.test(r.error)
              ) {
                gpuFailure = r.error;
              }
              return r;
            };
            onKokoroGpuHedgeStarted?.();
            const gpuPromise = synthesizeChecked(
              { ...synthArgs, kokoroGpuOnly: true, abortSignal: gpuAbort.signal },
              speechRate
            )
              .then(noteGpuResult)
              .catch((err) => noteGpuResult(hedgeFailure(err)))
              .finally(() => {
                releaseKokoroGpuOnce();
                onKokoroGpuHedgeSettled?.();
              });
            const cpuPromise = (async (): Promise<
              SynthesisSuccess | SynthesisFailure
            > => {
              let modalSlot: Awaited<
                ReturnType<typeof holdNamedProviderSlot>
              > | null = null;
              try {
                modalSlot =
                  index === 0
                    ? null
                    : await holdNamedProviderSlot(
                        "kokoro",
                        kokoroFleetCap,
                        KOKORO_SLOT_WAIT_MS
                      );
              } catch (err) {
                const failure = hedgeFailure(err);
                cpuResult = failure;
                return failure;
              }
              hedgeTriedCpu = true;
              try {
                const r = await synthesizeChecked(
                  { ...synthArgs, abortSignal: cpuAbort.signal },
                  speechRate
                );
                cpuResult = r;
                return r;
              } catch (err) {
                const failure = hedgeFailure(err);
                cpuResult = failure;
                return failure;
              } finally {
                await modalSlot?.release();
              }
            })();
            const winner = await new Promise<{
              side: "gpu" | "cpu" | "none";
              result: SynthesisSuccess | SynthesisFailure | null;
            }>((resolve) => {
              let settled = 0;
              let decided = false;
              const onSettle = (
                side: "gpu" | "cpu",
                r: SynthesisSuccess | SynthesisFailure
              ) => {
                settled += 1;
                if (!decided && r.ok) {
                  decided = true;
                  resolve({ side, result: r });
                } else if (!decided && settled >= 2) {
                  decided = true;
                  resolve({ side: "none", result: null });
                }
              };
              gpuPromise.then((r) => onSettle("gpu", r));
              cpuPromise.then((r) => onSettle("cpu", r));
            });
            if (opts?.signal) opts.signal.removeEventListener("abort", abortHedge);
            const gpuTake = gpuResult as SynthesisSuccess | SynthesisFailure | null;
            const cpuTake = cpuResult as SynthesisSuccess | SynthesisFailure | null;
            if (winner.side === "gpu" && gpuTake?.ok) {
              cpuAbort.abort();
              synthesized = gpuTake;
            } else if (winner.side === "cpu" && cpuTake?.ok) {
              gpuAbort.abort();
              releaseKokoroGpuOnce();
              synthesized = cpuTake;
              if (gpuFailure) {
                gpuHardMiss = true;
                gpuMiss = gpuFailure;
              } else {
                gpuHedgeCpuWon = true;
                gpuMiss =
                  gpuTake && !gpuTake.ok
                    ? gpuTake.error
                    : "Kokoro L4 hedge lost to CPU";
              }
              console.warn(
                `[Job ${jobId}] section ${index} CPU won the Kokoro L4 hedge${
                  gpuFailure ? ` (L4: ${gpuFailure})` : ""
                }; publishing the CPU take now`
              );
            } else {
              if (gpuTake && !gpuTake.ok && cpuTake && !cpuTake.ok) {
                synthesized = /Kokoro L4 is busy/i.test(gpuTake.error)
                  ? gpuTake
                  : cpuTake;
              } else {
                synthesized =
                  gpuTake ??
                  cpuTake ?? { ok: false as const, error: "Kokoro hedge produced no take" };
              }
              if (gpuTake && !gpuTake.ok) gpuMiss = gpuTake.error;
              if (gpuFailure) gpuHardMiss = true;
            }
          } else {
            // Route L4 takes through `synthesizeChecked` so section cache,
            // duration settle, and Drew header checks match the CPU path.
            try {
              synthesized = await synthesizeChecked(
                { ...synthArgs, kokoroGpuOnly: true },
                speechRate
              );
            } finally {
              // Free the fleet slot as soon as the L4 attempt ends, including
              // a throw, so a CPU fallback does not park an L4 lane.
              releaseKokoroGpuOnce();
            }
          }
          if (synthesized.ok) {
            // A hedge take that came from CPU does not confirm the L4 and
            // is not a GPU take: the GPU attempt never landed. Only a
            // direct L4 reply (or the GPU side of a hedge) confirms it.
            if (!gpuHedgeCpuWon && !gpuHardMiss) {
              usedGpu = true;
              // A cache hit did not restore the GPU. Hold one lane until a
              // real L4 reply lands. Remember it for the whole job, so the
              // next tick keeps its sections on the GPU instead of
              // re-hedging them onto the CPU fleet.
              if (!synthesized.fromCache) {
                gpuConfirmed = true;
                kokoroGpuConfirmedJobs.add(jobId);
              }
            }
            // A take that arrived after cancel must not be stored, and must
            // not be spoken again on CPU.
            if (await takehomeLeaseStopped(jobId, lease)) {
              throw new LeaseLostError(jobId);
            }
          } else {
            gpuMiss = synthesized.error;
            if (opts?.signal?.aborted) {
              await stopIfLeaseLost();
              return {
                result: synthesized,
                store: async () => {},
                ...gpuMissFields(),
              };
            }
            if (
              /This book was stopped/i.test(synthesized.error) ||
              (await takehomeLeaseStopped(jobId, lease))
            ) {
              throw new LeaseLostError(jobId);
            }
            // Busy is temporary. The pool waits for an L4 slot and tries
            // this section again rather than spilling it back to CPU.
            if (/Kokoro L4 is busy/i.test(synthesized.error)) {
              return {
                result: synthesized,
                store: async () => {},
                ...gpuMissFields(),
              };
            }
            if (gpuRequired) {
              console.warn(
                `[Job ${jobId}] section ${index} stayed off the ONNX CPU fleet after the Kokoro L4 miss: ${synthesized.error}`
              );
              return {
                result: synthesized,
                store: async () => {},
                ...gpuMissFields(),
              };
            }
            console.warn(
              `[Job ${jobId}] section ${index} fell back to CPU from the Kokoro L4: ${synthesized.error}`
            );
            let spokeOpener = false;
            if (
              index === 0 &&
              kokoroLocalOpenerConfigured() &&
              kokoroLocalOpenerEnvSkipReason(provider.id) == null &&
              claimKokoroLocalOpenerSlot()
            ) {
              localOpenerHeld = true;
              if (await readyKokoroLocalOpener(provider.id)) {
                synthesized = await synthesizeChecked(
                  { ...synthArgs, localOpenerOnly: true },
                  speechRate
                );
                spokeOpener = synthesized.ok;
              }
              if (!spokeOpener) {
                if (opts?.signal?.aborted) {
                  await stopIfLeaseLost();
                  return {
                    result: synthesized,
                    store: async () => {},
                    ...gpuMissFields(),
                  };
                }
                await stopIfLeaseLost();
                releaseKokoroLocalOpenerSlot();
                localOpenerHeld = false;
              }
            }
            // A hedge already spoke this section on CPU and it failed, so
            // do not spend a second CPU attempt here; the failure path
            // below records the retry row.
            if (!spokeOpener && !hedgeTriedCpu) {
              let modalSlot: Awaited<ReturnType<typeof holdNamedProviderSlot>> | null = null;
              try {
                modalSlot =
                  index === 0
                    ? null
                    : await holdNamedProviderSlot(
                        "kokoro",
                        kokoroFleetCap,
                        KOKORO_SLOT_WAIT_MS
                      );
              } catch (err) {
                if (err instanceof ProviderSlotBusyError && gpuMiss) {
                  err.gpuMiss = gpuMiss;
                  err.gpuBusy = /Kokoro L4 is busy/i.test(gpuMiss);
                }
                throw err;
              }
              try {
                // The slot wait can outlive a cancel. Do not POST Modal for a
                // book whose lease is already gone.
                if (opts?.signal?.aborted) {
                  await stopIfLeaseLost();
                  return {
                    result: synthesized,
                    store: async () => {},
                    ...gpuMissFields(),
                  };
                }
                await stopIfLeaseLost();
                synthesized = await synthesizeChecked(synthArgs, speechRate);
              } finally {
                await modalSlot?.release();
              }
            }
          }
        } else if (localOpenerHeld && (await readyKokoroLocalOpener(provider.id))) {
          synthesized = await synthesizeChecked(
            { ...synthArgs, localOpenerOnly: true },
            speechRate
          );
          if (!synthesized.ok) {
            // The local opener uses a raw fetch, so cancel does not abort it.
            // A miss after the lease is gone must not POST Modal for a book
            // that is already cancelled or claimed by another worker.
            if (opts?.signal?.aborted) {
              if (await takehomeLeaseStopped(jobId, lease)) {
                throw new LeaseLostError(jobId);
              }
              return { result: synthesized, store: async () => {} };
            }
            if (await takehomeLeaseStopped(jobId, lease)) {
              throw new LeaseLostError(jobId);
            }
            if (reassignedToGpu()) return reassignedResult();
            releaseKokoroLocalOpenerSlot();
            localOpenerHeld = false;
            const modalSlot =
              index === 0
                ? null
                : await holdNamedProviderSlot(
                    "kokoro",
                    kokoroFleetCap,
                    KOKORO_SLOT_WAIT_MS
                  );
            try {
              if (opts?.signal?.aborted) {
                await stopIfLeaseLost();
                return { result: synthesized, store: async () => {} };
              }
              await stopIfLeaseLost();
              synthesized = await synthesizeChecked(synthArgs, speechRate);
            } finally {
              await modalSlot?.release();
            }
          }
        } else {
          if (localOpenerHeld) {
            if (opts?.signal?.aborted) {
              if (await takehomeLeaseStopped(jobId, lease)) {
                throw new LeaseLostError(jobId);
              }
              return {
                result: { ok: false, error: "local opener skipped" },
                store: async () => {},
              };
            }
            if (await takehomeLeaseStopped(jobId, lease)) {
              throw new LeaseLostError(jobId);
            }
            if (reassignedToGpu()) return reassignedResult();
            releaseKokoroLocalOpenerSlot();
            localOpenerHeld = false;
            const modalSlot =
              index === 0
                ? null
                : await holdNamedProviderSlot(
                    "kokoro",
                    kokoroFleetCap,
                    KOKORO_SLOT_WAIT_MS
                  );
            try {
              if (opts?.signal?.aborted) {
                await stopIfLeaseLost();
                return {
                  result: { ok: false, error: "local opener skipped" },
                  store: async () => {},
                };
              }
              await stopIfLeaseLost();
              synthesized = await synthesizeChecked(synthArgs, speechRate);
            } finally {
              await modalSlot?.release();
            }
          } else {
            synthesized = await synthesizeChecked(synthArgs, speechRate);
          }
        }
        if (!synthesized.ok) {
          // Reassigned to a GPU lane: release the claim without the
          // retry/failed write below (and without parking the book on a
          // held/cold result this abort produced).
          if (reassignedToGpu()) return reassignedResult();
          if (synthesized.held) {
            if (synthesized.deployFault) kokoroDeployHold = true;
            if (kokoroBook) kokoroHoldError = synthesized.error;
            cloneHeld = true;
            if (synthesized.queued) cloneHoldQueued = true;
            if (synthesized.holdSec && synthesized.holdSec > cloneHoldSec) {
              cloneHoldSec = synthesized.holdSec;
            }
            return {
              result: synthesized,
              store: async () => {},
              ...gpuMissFields(),
            };
          }
          if (synthesized.cold) {
            // A cold pool is not this section's fault, so it must not spend
            // one of the section's two attempts. The caller parks the book.
            cloneColdSeen = true;
            if (synthesized.queued) cloneHoldQueued = true;
            console.warn(
              `[Job ${jobId}] section ${index} parked — ${synthesized.error}`
            );
            return {
              result: synthesized,
              store: async () => {},
              ...gpuMissFields(),
            };
          }
          if (synthesized.providerFault) {
            // OmniVoice answered with a hard error, not a cold placement.
            // Record it as this section's error and set the provider-fault
            // flag so the tick holds the book instead of failing it on a
            // section that has spent its retries.
            cloneProviderFaultSeen = synthesized.error;
            console.warn(
              `[Job ${jobId}] section ${index} OmniVoice provider fault — ${synthesized.error}`
            );
          }
          await writeLock(async () => {
            const prev = segments.find((s) => s.index === index);
            const nextStatus = prev?.status === "retry" ? "failed" : "retry";
            segments = upsertSegment(segments, {
              index,
              path: prev?.path || "",
              status: nextStatus,
              error: synthesized.error,
            });
            segmentEpoch += 1;
            noteNextSectionIndex(nextWriteIndex());
          });
          await flushSegmentWrites();
          console.warn(
            `[Job ${jobId}] section ${index} ${synthesized.error} — continuing`
          );
          return {
            result: synthesized,
            store: async () => {},
            ...gpuMissFields(),
          };
        }
        if (
          // OmniVoice pace is the clone's measured pace. Recalibrating
          // from a measured take would change that speed and miss the cache.
          // Modal still does not receive narrationSpeed.
          !narrationSpeedStaysPut(clonePin, provider.id) &&
          synthesized.durationHintSeconds &&
          synthesized.durationHintSeconds > 0
        ) {
          const nextSpeed = calibrateNarrationSpeed({
            currentSpeed:
              ttsOptions.narrationSpeed ?? DEFAULT_NARRATION_SPEED,
            wordCount: wordCount(sections[index]!),
            durationSec: synthesized.durationHintSeconds,
          });
          if (nextSpeed !== (ttsOptions.narrationSpeed ?? DEFAULT_NARRATION_SPEED)) {
            ttsOptions = { ...ttsOptions, narrationSpeed: nextSpeed };
          }
        }

        // A provider that ignored the reassignment abort and answered
        // late must not hand its take off to be stored: the GPU lane
        // reclaiming this section would race this store.
        if (reassignedToGpu()) return reassignedResult();

        // Speech is finished. The container permit goes back **now**, so the
        // next section can speak while this one is mastered. Mastering and
        // the final join are separate CPU placements.
        if (kokoroBook) noteKokoroTakeOk();
        await releaseSlot();
        life.mastering();
        handedOff = true;
        return {
          result: synthesized,
          // Re-checked at store time: an abort landing between the
          // hand-off above and this call discards the take instead of
          // publishing it beside the GPU reclaim.
          store: () =>
            reassignedToGpu()
              ? Promise.resolve()
              : storeSection(index, synthesized, nextWriteIndex, life.end),
          ...(usedGpu ? { usedGpu: true } : {}),
          ...gpuMissFields(),
        };
      } finally {
        if (localOpenerHeld) releaseKokoroLocalOpenerSlot();
        await releaseSlot();
        if (!handedOff) life.end();
      }
    };

    /**
     * Mastering (or a deferred transcript check) and the segment row.
     *
     * `endLife` closes the lease cover that `renderSection` opened, so a
     * detached mastering keeps the lease alive and a finished one releases it.
     */
    const storeSection = async (
      index: number,
      synthesized: SynthesisSuccess,
      nextWriteIndex: () => number,
      endLife: () => void
    ): Promise<void> => {
      try {
        const stored = await commitSectionAudio({
          jobId,
          index,
          audio: synthesized.audio,
          extension: synthesized.extension,
          contentType: synthesized.contentType,
          chain: sectionMasterChain(clonePin, catalog?.id ?? job.catalog_voice_id),
          qaDeferred: synthesized.qaDeferred === true,
          sourceText: sections[index],
          premastered: synthesized.mastered,
          playNow: openingPlaysBeforeMaster(index),
          kokoroFastEncode: kokoroBook,
          studioOverrides,
        });
        if (!stored.ready) {
          const durationSeconds = sectionDurationForStore({
            hinted: synthesized.durationHintSeconds,
            ready: false,
          });
          const segment: JobSegment = {
            index,
            path: "",
            status: stored.regen ? "retry" : "mastering",
            contentType: stored.contentType,
            ...(durationSeconds != null ? { durationSeconds } : {}),
            rawPath: stored.rawPath,
            error: stored.regen ? "transcript check asked for another take" : undefined,
          };
          await writeLock(async () => {
            segments = upsertSegment(segments, segment);
            segmentEpoch += 1;
            noteNextSectionIndex(nextWriteIndex());
          });
          await flushSegmentWrites();
          if (stored.unavailable) throw new CpuProviderUnavailableError();
          if (!stored.regen) cpuBacklog = true;
          return;
        }

        const durationSeconds = sectionDurationForStore({
          hinted: synthesized.durationHintSeconds,
          measured:
            stored.durationSeconds ??
            audioDurationSeconds(synthesized.mastered ?? synthesized.audio),
          ready: true,
        });
        const segment: JobSegment = {
          index,
          path: stored.path,
          status: "ready",
          contentType: stored.contentType,
          ...(durationSeconds != null ? { durationSeconds } : {}),
          mastered: stored.mastered,
          rawPath: stored.rawPath,
        };

        await writeLock(async () => {
          segments = upsertSegment(segments, segment);
          segmentEpoch += 1;
          noteNextSectionIndex(nextWriteIndex());
        });
        if (!firstSynthStamped) {
          firstSynthStamped = true;
          deferWrite(
            "first_synth_done_at",
            writeWithLease(
              jobId,
              lease,
              `UPDATE jobs SET first_synth_done_at = COALESCE(first_synth_done_at, unixepoch())
               WHERE id = ? AND processing_lease_token = ?`,
              []
            )
          );
        }
        // Start the section-0 playlist copy before the Turso flush so the two
        // overlap on the opening path; the flush still gates the stamp.
        if (
          liveJoinOn &&
          index === 0 &&
          stored.path.endsWith(".mp3") &&
          (stored.mastered || (openingUnmastered && openingPlaysBeforeMaster(index)))
        ) {
          void startPlaylistRepair(segments.slice());
        }
        await flushSegmentWrites();
        // The defer decision later in this tick reads this copy. The
        // column is already null; leaving the tick-start value would
        // switch the book to Fish after audio has already published.
        job.clone_wait_started_at = null;
        if (index === 0) scheduleDialogueDetection(jobId);
        if (clonePin === "omnivoice" && stored.path) {
          const spoken = omnivoiceSendText(index);
          const cacheKey = voiceId
            ? omnivoiceTakehomeSectionCacheKey({
                text: spoken,
                voiceId,
                model: modelSlug || catalog?.model || "",
                index,
                narrationSpeed: ttsOptions.narrationSpeed,
                referencePace: omnivoiceReferencePace,
                catalogVoiceId: catalog?.id ?? job.catalog_voice_id,
                pauseStyle: ttsOptions.pauseStyle,
                dictSuffix,
              })
            : null;
          enqueueOmniVoiceSectionQa({
            jobId,
            index,
            sourceText: spoken,
            audioPath: stored.path,
            cacheKey,
            holdsLease: () => takehomeLeaseHeld(jobId, lease),
            rollingIncludes: () => omnivoiceRollingIncludes(jobId, index),
            judgeReplacement: async (audio) => {
              if (isEmptyOrSilentAudio(audio)) return { ok: false, durationSec: null };
              const measured = audioDurationSeconds(audio);
              const durationSec = measured != null && measured > 0 ? measured : null;
              if (durationSec == null) return { ok: true, durationSec: null };
              const chars = spokenCharCount(spoken);
              const rate = charsPerSec(speechRate);
              if (chars >= 40 && rate > 0 && durationSec > chars / rate) {
                return { ok: true, durationSec };
              }
              if (durationDrift(chars, durationSec, rate)) return { ok: false, durationSec };
              return { ok: true, durationSec };
            },
            rerender: () => rerenderOmniVoiceSection(index, spoken),
            replace: (audio, contentType, durationSec) =>
              replaceOmniVoiceSection(index, stored.path, audio, contentType, durationSec),
          });
        }
        if (
          liveJoinOn &&
          stored.path.endsWith(".mp3") &&
          (stored.mastered || (openingUnmastered && openingPlaysBeforeMaster(index)))
        ) {
          // The section is ready once its file is stored. The rolling
          // playback file catches up on its own queue, in batches, and
          // must not hold the next Kokoro call. A PUT that has started is
          // sealed before this tick drops the lease; one that has not
          // started is refused. The final concat replaces a file that is
          // still behind.
          const snapshot = segments;
          const crossfadeMs =
            typeof ttsOptions.crossfadeMs === "number" ? ttsOptions.crossfadeMs : undefined;
          // Same tick guard as the repair passes: omitting it would
          // overwrite the queued snapshot's guard in the writer queue.
          void syncLiveSectionPlaylist(jobId, snapshot, {
            openingUnmastered,
            holdsLease: tickPlaylistHoldsLease,
          }).catch((err) => {
            console.warn(
              `[Job ${jobId}] live section parts:`,
              err instanceof Error ? err.message : err
            );
          });
          void extendLiveJoin({
            jobId,
            segments: snapshot,
            joinKinds: packed.map((section) => section.joinKind),
            crossfadeMs,
            holdsLease: () => liveJoinHoldsLease(jobId, lease),
          })
            .then(async (joined) => {
              if (!joined) return;
              await writeWithLease(
                jobId,
                lease,
                `UPDATE jobs SET audio_storage_path = ?, duration_seconds = ?
                 WHERE id = ? AND processing_lease_token = ? AND status = 'processing'`,
                [joined.path, joined.durationSeconds]
              );
            })
            .catch((err) => {
              console.warn(
                `[Job ${jobId}] live join:`,
                err instanceof Error ? err.message : err
              );
            });
        }
      } finally {
        endLife();
      }
    };

    /** Render then store, in one call. The non-Kokoro paths use this. */
    const processSection = async (
      index: number,
      nextWriteIndex: () => number,
      openingAudio?: Buffer,
      openingPremastered?: boolean
    ): Promise<SynthesisSuccess | SynthesisFailure> => {
      const rendered = await renderSection(
        index,
        nextWriteIndex,
        openingAudio,
        undefined,
        undefined,
        openingPremastered
      );
      await rendered.store();
      return rendered.result;
    };

    const workSection = async (
      index: number,
      nextWriteIndex: () => number,
      openingAudio?: Buffer,
      openingPremastered?: boolean
    ): Promise<SynthesisSuccess | SynthesisFailure> => {
      try {
        return await processSection(
          index,
          nextWriteIndex,
          openingAudio,
          openingPremastered
        );
      } catch (err) {
        if (!(err instanceof ProviderSlotBusyError)) throw err;
        // Do not mark the section failed. The pool keeps the sections that
        // already acquired a slot running until they write.
        providerCapFull = true;
        return { ok: false, error: err.message };
      }
    };

    // OmniVoice: the opening sections the listener is waiting on go alone.
    // Later sections ride one batched call. A cold pool parks the book
    // instead of switching narrator.
    if (clonePin === "omnivoice" && !studioMixedVoices) {
      // Indexes this publish is mastering. The follow-up call snapshots
      // its pending list before those rows are ready, so without this set
      // it posts the same sections again.
      const publishing = new Set<number>();
      // Confirmed by a HEAD this tick. A follow-up does not read them again.
      // A successful cache write moves an index from miss to hit, so a later
      // call still publishes it instead of rendering it twice.
      const knownMiss = new Set<number>();
      const knownHit = new Set<number>();
      // Adaptive page width for this tick's chain: each finished render
      // times itself (wall seconds per row) into this state before the
      // follow-up call is posted, and each stage reads the buffered audio
      // ahead of the playhead from it. The state is seeded with the
      // segments as they stand now, so sections an earlier tick left
      // ready never count as buffer ahead on a resumed tick — the
      // listener may already have played them. Only audio this tick
      // renders or confirms ahead of that initial frontier widens the
      // page. The opening solos still go alone; the width past them is
      // sized so the batch lands before playback runs out of buffered
      // audio.
      const adaptiveBatch = createOmniVoiceAdaptiveBatchState(segments);
      /**
       * Write one landed master and republish the playlist.
       *
       * Runs per section, as that section's own master finishes, so a
       * listener walking the book is never waiting on the slowest row of a
       * page. The segment list changes only after the lease write matches.
       * A lost lease throws, so this tick stops instead of publishing a
       * playlist for a row another worker now owns.
       */
      const writeLandedMaster = async (segment: JobSegment) => {
        await publishMasterResults(upsertSegment(segments, segment));
      };

      const publishOmniVoiceIndexes = async (
        indexes: number[],
        result?: OmniVoiceWaveResult
      ) => {
        const staged =
          result && typeof result === "object" && "staged" in result ? result : null;
        // Mastering this batch can outlive the wave budget. The cover
        // keeps the lease until the rows are stored, then the next wave
        // claims at once instead of waiting out a paused heartbeat.
        const cover = coverLeaseUntil(jobId, Date.now() + 10 * 60_000);
        try {
          const nextUnclaimed = noteNextSectionIndex(
            lowestUnclaimedAfter(segments, total, indexes)
          );
          await writeWithLease(
            jobId,
            lease,
            `UPDATE jobs SET next_section_index = ?, total_sections = ?,
               status = 'processing', updated_at = unixepoch()
             WHERE id = ? AND processing_lease_token = ?`,
            [nextUnclaimed, packComplete ? total : job.total_sections]
          );
          // Keep the same fair mastering cap for the opening and cached rows.
          await runWithMasterSlots(
            jobId,
            indexes,
            (index) =>
              workSection(
                index,
                () => nextUnclaimed,
                staged?.openingAudio,
                staged?.openingPremastered
              ),
            masterSlotCap()
          );
          // A placement is accepted before the container writes its object.
          // Adopt this page's masters as each one lands instead of leaving
          // them for the tick-end pass, so playback is never held behind the
          // slowest row of a page.
          await adoptPageMastersAsTheyLand(
            jobId,
            segments,
            indexes,
            writeLandedMaster
          );
        } finally {
          cover.end();
        }
      };
      const stageOmniVoice = async (hooks: OmniVoiceStageHooks) => {
        let pending = clonePendingIndexes(segments, total).filter(
          (index) => !publishing.has(index)
        );
        // The opening pack is enough for the solo head sections. Later
        // batches wait until the rest of the book is packed and stored.
        if (pending.length === 0 && !packComplete) {
          await awaitFullPack();
          pending = clonePendingIndexes(segments, total).filter(
            (index) => !publishing.has(index)
          );
        }
        return stageOmniVoiceWave({
          jobId,
          lease,
          pending,
          sections,
          segments,
          voiceId,
          model: modelSlug ?? "",
          providerId: provider.id,
          catalogVoiceId: catalog?.id ?? job.catalog_voice_id,
          narrationSpeed: ttsOptions.narrationSpeed,
          spoken: omnivoiceSendText,
          prepared: omnivoicePrepared,
          pinnedAt,
          onPace: (speed, pace, prepared) => {
            omnivoicePace = speed;
            omnivoiceReferencePace = pace;
            omnivoicePaceKnown = true;
            if (prepared) {
              seedSpeechRateFromReference(
                speechRate,
                prepared.transcript,
                audioDurationSeconds(prepared.audio),
                speed
              );
            }
          },
          waitStartedAt: job.clone_wait_started_at,
          pauseStyle: ttsOptions.pauseStyle,
          userId: job.user_id,
          warm: omnivoiceWarm,
          publishCached: publishOmniVoiceIndexes,
          onResponse: hooks.onResponse,
          opening: hooks.opening,
          adaptive: adaptiveBatch,
          knownMiss,
          knownHit,
          dictSuffix,
        });
      };
      // The next GPU call starts once this body is read, before pause
      // capping and the cache write. Publishing still runs beside that
      // one follow-up. The download itself is not overlapped: the
      // container is still busy until the body arrives.
      let switched: OmniVoiceWaveResult = null;
      try {
        switched = await chainOmniVoiceBatches({
          stage: stageOmniVoice,
          staged: (result) =>
            result !== null && typeof result === "object" && "staged" in result
              ? result.staged
              : null,
          reserve: (indexes) => {
            for (const index of indexes) publishing.add(index);
          },
          release: (indexes) => {
            for (const index of indexes) publishing.delete(index);
          },
          publish: publishOmniVoiceIndexes,
        });
        await repairLivePlaylist({
          jobId,
          lease,
          segments,
          joinKinds: packed.map((section) => section.joinKind),
          crossfadeMs:
            typeof ttsOptions.crossfadeMs === "number" ? ttsOptions.crossfadeMs : undefined,
          liveJoinOn,
          openingUnmastered,
          sectionPlaylistHoldsLease: tickPlaylistHoldsLease,
        });
      } finally {
        // The render joined the warm. Keep the slot so a restart probe
        // still sees this process, and let the next claim post again.
        finishOmniVoicePrewarm(job.user_id);
      }
      if (switched === "stopped") {
        return {
          done: true,
          nextIndex: job.next_section_index ?? 0,
          total: job.total_sections ?? 0,
        };
      }
      if (switched && typeof switched === "object" && "holdSec" in switched) {
        cloneHeld = true;
        if (switched.queued) cloneHoldQueued = true;
        cloneHoldSec = Math.max(cloneHoldSec, switched.holdSec);
        modalPrefetchHandled = true;
      } else if (switched === "park") {
        cloneColdSeen = true;
        modalPrefetchHandled = true;
      } else {
        // The chain ran and did not hand the book to another engine. The
        // sections it staged are this tick's work: the per-section claim
        // below would speak them again, because a section is only a cache
        // hit once its take has been written and mastered. That second
        // render is a second GPU call for audio this tick already paid for.
        modalPrefetchHandled = true;
      }
    }
    if (isEdgeOrGoogleProvider(providerId) && edgeGate) {
      // Rolling pool for Edge: a slot claims the next claimable
      // section as soon as the previous one finishes, so the lanes stay full
      // and one slow or stalled section never parks the ones behind it.
      // Claims are in-memory only — every finished section writes
      // `segments_json`, so a restarted worker claims the remainder again.
      const claimedSet = new Set<number>();
      const claimsPerTick = opts?.deadlineMs
        ? opts.sectionsPerTick ?? Number.POSITIVE_INFINITY
        : maxClaim;
      let claimsLeft = claimsPerTick;
      console.log(
        `[Job ${jobId}] rolling pool concurrency=${maxClaim} claims_per_tick=${
          Number.isFinite(claimsPerTick) ? claimsPerTick : "deadline"
        }`
      );
      startRollingMasterAdopt();
      let edgePoolFailed = false;
      let edgePoolError: unknown;
      try {
        await runRollingIndexPool({
          concurrency: maxClaim,
          gate: edgeGate,
          shouldStop: () =>
            providerCapFull ||
            rollingMasterAdoptLeaseLost !== null ||
            Boolean(stopAt && Date.now() >= stopAt),
          claimNext: async () => {
            if (claimsLeft <= 0) return null;
            if (await takehomeLeaseStopped(jobId, lease)) {
              throw new LeaseLostError(jobId);
            }
            let index = nextClaimableIndex(segments, total, claimedSet);
            if (index === null && !packComplete) {
              await awaitFullPack();
              total = packed.length;
              index = nextClaimableIndex(segments, total, claimedSet);
            }
            if (index === null) return null;
            // Reserve the claim budget and the index before any await. A lane
            // that finishes section 0 must not start a seventh section while
            // later claims are still waiting on sections.json.
            if (Number.isFinite(claimsLeft)) claimsLeft -= 1;
            claimedSet.add(index);
            inFlightClaims.add(index);
            if (index >= openingCount) await awaitFrozenPersist();
            if (index === 0) schedulePlaybackAfterSection0();
            await writeWithLease(
              jobId,
              lease,
              `UPDATE jobs SET next_section_index = ?, total_sections = ?,
                 status = 'processing', updated_at = unixepoch()
               WHERE id = ? AND processing_lease_token = ?`,
              [
                noteNextSectionIndex(
                  lowestUnclaimedAfter(segments, total, [...claimedSet])
                ),
                packComplete ? total : job.total_sections,
              ]
            );
            return index;
          },
          work: async (index) => {
            try {
              return await workSection(
                index,
                () => lowestUnclaimedAfter(segments, total, [...claimedSet])
              );
            } finally {
              const stored = segments.find((segment) => segment.index === index);
              // A retry row is claimable again in this tick. A missing row
              // after a 429 or an in-flight refusal stays claimed, so the
              // same section is not posted again until the next tick.
              if (stored?.status === "retry") claimedSet.delete(index);
              inFlightClaims.delete(index);
            }
          },
        });
      } catch (err) {
        edgePoolFailed = true;
        edgePoolError = err;
      } finally {
        let flushError: unknown;
        try {
          await flushSegmentWrites();
        } catch (err) {
          flushError = err;
        }
        try {
          await stopRollingMasterAdopt();
        } catch (err) {
          if (flushError === undefined) flushError = err;
        }
        leaveKokoroGpuWarm();
        if (edgePoolError !== undefined) throw edgePoolError;
        if (flushError !== undefined) {
          edgePoolFailed = true;
          throw flushError;
        }
        throwIfAdoptLostLease(edgePoolFailed);
      }
    } else if (kokoroBook) {
      // Rolling pool for Drew / Walter / Arthur.
      //
      // The old dispatch claimed sections in fixed pairs and waited for both
      // before claiming the next pair, so a lane sat idle while the slower
      // section of its pair finished — more than three of nine minutes on the
      // measured book. Here a lane claims the next section the moment it
      // frees, exactly like the Edge pool above. Section 0 is claimed first
      // (ascending claimable order). On the CPU fleet, one lane is held until
      // that opener's render has started, then two so section 1 follows, then
      // the full share. On the L4, one lane is held until this tick's first
      // L4 reply lands, because that first POST is also the cold restore. A
      // claim is not enough: the lease write sits between `claimedSet.add`
      // and the POST.
      //
      // Mastering is detached: `renderSection` releases the container permit
      // and returns a `store` step, which the pool runs on its own promise.
      // The next section's speech therefore overlaps the previous section's
      // ffmpeg pass and segment write. Every finished section still writes the
      // same `segments_json` row, so a restarted worker resumes from the DB.
      //
      // Parked L4 lanes do not enter claimNext, so a lease lost while the
      // first section is still restoring would otherwise sit until that POST
      // returned. This watch notices the lost lease and aborts the in-flight
      // L4 call.
      //
      // The same watch reassigns CPU renders to a freed GPU: sections a lane
      // claimed on CPU during the cold start are aborted as soon as the L4
      // gate opens, so their claims release and the earliest missing
      // sections are reclaimed by GPU lanes instead of the playable prefix
      // waiting on a ~24 s CPU take while the GPU works later sections.
      const cpuRenderAborts = new Map<number, AbortController>();
      // A section is reassigned from CPU to the GPU at most once per tick.
      // After that abort the reclaim routes to the GPU; if the GPU attempt
      // then hands the section back (busy slot, miss fallback), the next
      // CPU take is allowed to finish instead of being aborted again when
      // the gate next opens. Without this, a front section whose GPU
      // reclaim never lands (cache-hit stretches keep the gate
      // unconfirmed) bounces CPU → abort → CPU → abort and the playable
      // prefix stalls behind it (jobs `9c3bfc77`/`0c643900`).
      const cpuReassignedIndexes = new Set<number>();
      const abortCpuRendersForGpu = (): void => {
        if (!gpuEligible || gpuGaveUp || !gpuWarmGateOpen()) return;
        for (const [cpuIndex, controller] of cpuRenderAborts) {
          if (controller.signal.aborted) continue;
          if (cpuReassignedIndexes.has(cpuIndex)) continue;
          cpuReassignedIndexes.add(cpuIndex);
          controller.abort();
          console.log(
            `[Job ${jobId}] Kokoro L4 available — reassigning section ${cpuIndex} from CPU to the GPU`
          );
        }
      };
      let gpuLeaseWatchStop = false;
      let gpuLeaseWatch: Promise<void> | null = null;
      const startGpuLeaseWatch = () => {
        if (!gpuEligible || gpuLeaseWatch) return;
        gpuLeaseWatch = (async () => {
          while (!gpuLeaseWatchStop && !opts?.signal?.aborted) {
            if (await takehomeLeaseStopped(jobId, lease)) {
              rollingMasterAdoptLeaseLost = new LeaseLostError(jobId);
              return;
            }
            abortCpuRendersForGpu();
            await sleepMs(100);
          }
        })();
      };
      const stopGpuLeaseWatch = async () => {
        gpuLeaseWatchStop = true;
        if (gpuLeaseWatch) await gpuLeaseWatch.catch(() => undefined);
        gpuLeaseWatch = null;
      };
      const claimedSet = new Set<number>();
      // At most one hedged GPU probe in flight per book. Other lanes keep
      // rendering on CPU ahead of the playhead while that probe runs; a
      // GPU win confirms the L4 and every lane flips to it. The flag is
      // cleared by the GPU attempt's own `finally` (see
      // `onKokoroGpuHedgeSettled` below), not when the CPU winner returns:
      // the aborted loser can still be settling in the background then,
      // and clearing early would let the next section start a second,
      // overlapping probe. `activeKokoroGpuHedgeTrack` identifies which
      // attempt owns the flag so a stale settle cannot clear a newer
      // probe's flag, and `started` tells the pool finally whether a GPU
      // promise was ever created for its hedge.
      let kokoroGpuHedgeInFlight = false;
      let activeKokoroGpuHedgeTrack: { started: boolean } | null = null;
      const sleepMs = (ms: number) =>
        new Promise<void>((resolve) => setTimeout(resolve, ms));
      startGpuLeaseWatch();
      const waitForKokoroGpuSlot = async (): Promise<boolean> => {
        while (!gpuGaveUp && !opts?.signal?.aborted) {
          if (await takehomeLeaseStopped(jobId, lease)) {
            throw new LeaseLostError(jobId);
          }
          if (tryAcquireKokoroGpuFleetSlot()) return true;
          await sleepMs(40);
        }
        return false;
      };
      // Lane width is the per-book ceiling. A caller-supplied
      // `sectionsPerTick` (a short wave, or a test) only limits how many
      // sections this tick starts. `TTS_SECTIONS_PER_TICK` is not consulted.
      const claimsPerTick =
        opts?.sectionsPerTick ??
        (opts?.deadlineMs ? Number.POSITIVE_INFINITY : maxClaim);
      let claimsLeft = claimsPerTick;
      console.log(
        `[Job ${jobId}] kokoro rolling pool lanes=${maxClaim} fleet=${kokoroFleetCap} ` +
          `book_cap=${sowellCap} fair_share=${fanout} rank=${kokoroRank} ` +
          `claims_per_tick=${Number.isFinite(claimsPerTick) ? claimsPerTick : "deadline"}`
      );
      // Section 0 on the local daemon must not occupy a Modal lane, and
      // sections 1+ must start without waiting for that opener.
      let localOpenerWork: Promise<void> | null = null;
      let localOpenerError: unknown = null;
      let kokoroPoolFailed = false;
      let kokoroPoolError: unknown;
      let section0Started = false;
      let section1Started = false;
      // Set when section 0's render produces a take, before its detached
      // store upserts the segment row. The hedge decision below reads
      // this rather than racing that store: a rendered section 0 is
      // settled for hedge purposes even while its mastering/segment
      // write is still in flight on the pool's background promise.
      let section0RenderFinished = false;
      try {
        startRollingMasterAdopt();
        if (
          kokoroLocalOpenerConfigured() &&
          kokoroLocalOpenerEnvSkipReason(provider.id) == null &&
          !kokoroLocalOpenerBusy() &&
          !(stopAt && Date.now() >= stopAt) &&
          claimsLeft > 0 &&
          nextClaimableIndex(segments, total, claimedSet) === 0 &&
          (!gpuEligible ||
            (gpuGaveUp && !gpuRequired) ||
            (!gpuRequired && !gpuConfirmed && !kokoroGpuWarmReady()))
        ) {
          if (gpuEligible && !gpuWarmGateOpen()) beginKokoroGpuWarm();
          claimedSet.add(0);
          inFlightClaims.add(0);
          if (Number.isFinite(claimsLeft)) claimsLeft -= 1;
          schedulePlaybackAfterSection0();
          localOpenerWork = (async () => {
            try {
              section0Started = true;
              const rendered = await renderSection(0, () =>
                lowestUnclaimedAfter(segments, total, [...claimedSet])
              );
              await rendered.store();
            } catch (err) {
              if (err instanceof ProviderSlotBusyError) {
                providerCapFull = true;
              } else {
                localOpenerError = err;
              }
            } finally {
              const stored = segments.find((segment) => segment.index === 0);
              if (stored?.status === "retry") claimedSet.delete(0);
              inFlightClaims.delete(0);
            }
          })();
        }
        await runRollingRenderPool({
          lanes: maxClaim,
          laneBudget: async () => {
            const onGpu = gpuEligible && !gpuGaveUp && gpuWarmGateOpen();
            const first = segments.find((segment) => segment.index === 0);
            const second = segments.find((segment) => segment.index === 1);
            const settled = (segment: JobSegment | undefined) =>
              Boolean(
                segment &&
                  (segment.status === "ready" ||
                    segment.status === "mastering" ||
                    Boolean(segment.path))
              );
            // Hedge mode: the L4 is warm-ready but unconfirmed and CPU can
            // serve the voice. Once section 0 is settled (the opening GPU
            // probe already landed on CPU, or a stored section 0), lanes
            // use the CPU opening budget so multiple sections render ahead
            // of the playhead on CPU while one lane hedges the GPU. While
            // section 0 itself is still in flight on the L4, the one-lane
            // GPU opening budget still applies, so later sections cannot
            // 429-starve the opener.
            // A warm-ready L4 is past the cold window. Do not widen CPU
            // lanes to render ahead of the playhead while it is warm.
            const full =
              onGpu
                ? kokoroGpuLaneBudget(maxClaim)
                : await kokoroLaneBudget();
            if (onGpu) {
              return kokoroGpuOpeningLaneBudget({
                full,
                l4Confirmed: gpuConfirmed,
              });
            }
            return kokoroOpeningLaneBudget({
              full,
              section0Settled: settled(first),
              section0Started: section0Started || settled(first),
              section1Started: section1Started || settled(second),
            });
          },
          shouldStop: () =>
            providerCapFull ||
            kokoroDeployHold ||
            localOpenerError !== null ||
            rollingMasterAdoptLeaseLost !== null ||
            Boolean(stopAt && Date.now() >= stopAt),
          claimNext: async () => {
            while (true) {
              if (claimsLeft <= 0) return null;
              // Reserve before the lease read. The pool has one lane per
              // container, and those lanes call this together; checking after
              // an await let a 2-section tick start a whole fair share.
              if (Number.isFinite(claimsLeft)) claimsLeft -= 1;
              if (
                providerCapFull ||
                kokoroDeployHold ||
                localOpenerError !== null ||
                rollingMasterAdoptLeaseLost !== null ||
                Boolean(stopAt && Date.now() >= stopAt) ||
                Boolean(opts?.signal?.aborted)
              ) {
                return null;
              }
              if (await takehomeLeaseStopped(jobId, lease)) {
                throw new LeaseLostError(jobId);
              }
              let index = nextClaimableIndex(segments, total, claimedSet);
              if (index === null && !packComplete) {
                await awaitFullPack();
                total = packed.length;
                index = nextClaimableIndex(segments, total, claimedSet);
              }
              if (index === null) return null;
              // G on an ONNX CPU fleet cannot finish there. A hard L4 miss
              // leaves the section for the next tick instead of POSTing CPU.
              if (gpuRequired && gpuGaveUp) {
                if (Number.isFinite(claimsLeft)) claimsLeft += 1;
                return null;
              }
              // Reserve before any await, so two lanes claiming together
              // never take the same index. Beyond the opening pack the
              // sections are already in memory (`awaitFullPack` above);
              // the sections.json upload runs beside the renders and is
              // awaited once at tick end, not per claim.
              claimedSet.add(index);
              inFlightClaims.add(index);
              if (index === 0) schedulePlaybackAfterSection0();
              await writeWithLease(
                jobId,
                lease,
                `UPDATE jobs SET next_section_index = ?, total_sections = ?,
                   status = 'processing', updated_at = unixepoch()
                 WHERE id = ? AND processing_lease_token = ?`,
                [
                  noteNextSectionIndex(
                    lowestUnclaimedAfter(segments, total, [...claimedSet])
                  ),
                  packComplete ? total : job.total_sections,
                ]
              );
              return index;
            }
          },
          render: async (index) => {
            // Mark the opener on the wire before any GPU wait or POST, so
            // parked lanes do not treat the earlier claim as a start.
            if (index === 0) section0Started = true;
            if (index === 1) section1Started = true;
            let onGpu = gpuEligible && !gpuGaveUp;
            // Cold L4: keep the warm POST running in the background and
            // speak this section on the CPU fleet now. The gate re-reads
            // on every claim, so the first section after the warm answers
            // (or after a tick confirmed the L4) routes to the GPU again.
            if (onGpu && !gpuWarmGateOpen()) {
              beginKokoroGpuWarm();
              onGpu = false;
            }
            // Hedge decision: gate open but unconfirmed, CPU can serve,
            // section 0 already settled, and no other lane is probing the
            // GPU. This lane races GPU against CPU for its own section.
            // Other lanes stay on the GPU: once the warm has answered, the
            // cold window is over, and a CPU Prosody G section next to the
            // playhead is slower than the warm L4 (job bed9a342 section 2,
            // 32.6 s on CPU while section 1 took 271 ms on the GPU). The
            // gate (latched warm-seen), not the raw 5 s warm window, is
            // the condition: keying the hedge on the window alone sent
            // sections straight to a busy L4 once it lapsed.
            const firstSegment = segments.find((segment) => segment.index === 0);
            const section0Settled =
              section0RenderFinished ||
              Boolean(
                firstSegment &&
                  (firstSegment.status === "ready" ||
                    firstSegment.status === "mastering" ||
                    Boolean(firstSegment.path))
              );
            let hedgeGpu = false;
            let hedgeTrack: { started: boolean } | null = null;
            if (
              onGpu &&
              !gpuRequired &&
              !gpuConfirmed &&
              index > 0 &&
              section0Settled &&
              gpuWarmGateOpen()
            ) {
              if (!kokoroGpuHedgeInFlight) {
                hedgeGpu = true;
                kokoroGpuHedgeInFlight = true;
                hedgeTrack = { started: false };
                activeKokoroGpuHedgeTrack = hedgeTrack;
              }
            }
            // A lane can claim while the L4 is still serving, then start
            // render after another lane's miss set gpuGaveUp. G on ONNX CPU
            // must not take that claimed section.
            if (gpuRequired && gpuEligible && !onGpu) {
              return {
                result: {
                  ok: false as const,
                  error:
                    providerId === "drew"
                      ? DREW_PROSODY_CPU_BLOCKED
                      : kokoroFujisakiCpuBlocked()
                        ? KOKORO_FUJISAKI_CPU_BLOCKED
                        : ARTHUR_PROSODY_CPU_BLOCKED,
                },
                store: async () => {},
              };
            }
            let gpuSlotHeld = false;
            const releaseGpuSlot = () => {
              if (!gpuSlotHeld) return;
              gpuSlotHeld = false;
              releaseKokoroGpuFleetSlot();
            };
            if (onGpu) {
              if (opts?.signal?.aborted || gpuGaveUp) {
                if (await takehomeLeaseStopped(jobId, lease)) {
                  throw new LeaseLostError(jobId);
                }
                if (gpuRequired) {
                  return {
                    result: {
                      ok: false as const,
                      error:
                        providerId === "drew"
                          ? DREW_PROSODY_CPU_BLOCKED
                          : kokoroFujisakiCpuBlocked()
                            ? KOKORO_FUJISAKI_CPU_BLOCKED
                            : ARTHUR_PROSODY_CPU_BLOCKED,
                    },
                    store: async () => {},
                  };
                }
                onGpu = false;
              } else if (await takehomeLeaseStopped(jobId, lease)) {
                throw new LeaseLostError(jobId);
              } else {
                gpuSlotHeld = await waitForKokoroGpuSlot();
                if (!gpuSlotHeld) {
                  if (gpuRequired) {
                    return {
                      result: {
                        ok: false as const,
                        error:
                          providerId === "drew"
                            ? DREW_PROSODY_CPU_BLOCKED
                            : kokoroFujisakiCpuBlocked()
                              ? KOKORO_FUJISAKI_CPU_BLOCKED
                              : ARTHUR_PROSODY_CPU_BLOCKED,
                      },
                      store: async () => {},
                    };
                  }
                  onGpu = false;
                }
              }
            }
            // A CPU attempt gets a per-section abort the pool watch can
            // fire when the L4 frees up, so this claim releases to a GPU
            // lane instead of holding the playable prefix.
            let cpuAbort: AbortController | null = null;
            const renderOnce = (useGpu: boolean) => {
              const track = useGpu && hedgeGpu ? hedgeTrack : null;
              if (
                !useGpu &&
                gpuEligible &&
                !cpuAbort &&
                !cpuReassignedIndexes.has(index)
              ) {
                cpuAbort = new AbortController();
                cpuRenderAborts.set(index, cpuAbort);
              }
              return renderSection(
                index,
                () => lowestUnclaimedAfter(segments, total, [...claimedSet]),
                undefined,
                useGpu,
                useGpu ? releaseGpuSlot : undefined,
                undefined,
                useGpu && hedgeGpu,
                track
                  ? () => {
                      track.started = true;
                    }
                  : undefined,
                track
                  ? () => {
                      // Only the attempt that owns the flag clears it; a
                      // stale settle must not drop a newer probe's flag.
                      if (activeKokoroGpuHedgeTrack === track) {
                        activeKokoroGpuHedgeTrack = null;
                        kokoroGpuHedgeInFlight = false;
                      }
                    }
                  : undefined,
                useGpu ? undefined : cpuAbort?.signal
              );
            };
            try {
              let rendered = await renderOnce(onGpu);
              while (
                onGpu &&
                rendered.gpuBusy === true &&
                !rendered.result.ok &&
                !gpuGaveUp &&
                !opts?.signal?.aborted
              ) {
                await sleepMs(40);
                gpuSlotHeld = await waitForKokoroGpuSlot();
                if (!gpuSlotHeld) {
                  if (gpuRequired) break;
                  onGpu = false;
                  rendered = await renderOnce(false);
                  break;
                }
                if (hedgeGpu) {
                  if (
                    kokoroGpuHedgeInFlight &&
                    activeKokoroGpuHedgeTrack !== hedgeTrack
                  ) {
                    // Another lane took the single hedged probe while this
                    // lane waited for a slot. Retrying on GPU here would
                    // overlap it; keep the CPU take instead.
                    onGpu = false;
                    rendered = await renderOnce(false);
                    break;
                  }
                  if (!kokoroGpuHedgeInFlight) {
                    // This lane's busy attempt settled and cleared the
                    // flag; retake it for the retry probe.
                    kokoroGpuHedgeInFlight = true;
                    hedgeTrack = { started: false };
                    activeKokoroGpuHedgeTrack = hedgeTrack;
                  }
                }
                rendered = await renderOnce(true);
              }
              if (
                onGpu &&
                !rendered.usedGpu &&
                rendered.gpuBusy !== true &&
                (!rendered.gpuHedgeCpuWon || rendered.gpuHardMiss)
              ) {
                noteKokoroGpuHardMiss();
                console.log(
                  gpuRequired
                    ? `[Job ${jobId}] Kokoro L4 missed (${rendered.gpuMiss || "gpu miss"}); ${providerId === "drew" || !kokoroFujisakiEnabled() ? "Drew prosody G" : "Fujisaki"} stays off the ONNX CPU fleet`
                    : `[Job ${jobId}] Kokoro L4 missed (${rendered.gpuMiss || "cpu fallback"}); remaining sections stay on CPU`
                );
              }
              // Settled for hedge purposes once section 0 produced a
              // take (its store may still be in flight on the detached
              // master promise). A discarded/reassigned take is not
              // settled: the reclaim has to land first.
              if (index === 0 && rendered.result.ok) section0RenderFinished = true;
              return rendered;
            } catch (err) {
              if (!(err instanceof ProviderSlotBusyError)) throw err;
              providerCapFull = true;
              if (onGpu) {
                const miss = err.gpuMiss ?? "";
                if (
                  err.gpuBusy !== true &&
                  !/Kokoro L4 is busy/i.test(miss)
                ) {
                  noteKokoroGpuHardMiss();
                  console.log(
                    gpuRequired
                      ? `[Job ${jobId}] Kokoro L4 missed (${miss || "gpu miss"}); ${providerId === "drew" || !kokoroFujisakiEnabled() ? "Drew prosody G" : "Fujisaki"} stays off the ONNX CPU fleet`
                      : `[Job ${jobId}] Kokoro L4 missed (${miss || "cpu fallback"}); remaining sections stay on CPU`
                  );
                }
              }
              return {
                result: { ok: false as const, error: err.message },
                store: async () => {},
              };
            } finally {
              // Clear the flag here only when this hedge never started a
              // GPU promise (the lane flipped to CPU before rendering, or
              // rendering threw before the hedge branch). When a GPU
              // promise did start, its own `finally` clears the flag on
              // settle — after a CPU win that can be after this finally
              // runs, with the aborted attempt still settling behind us.
              if (
                hedgeGpu &&
                hedgeTrack &&
                !hedgeTrack.started &&
                activeKokoroGpuHedgeTrack === hedgeTrack
              ) {
                activeKokoroGpuHedgeTrack = null;
                kokoroGpuHedgeInFlight = false;
              }
              if (cpuAbort && cpuRenderAborts.get(index) === cpuAbort) {
                cpuRenderAborts.delete(index);
              }
              releaseGpuSlot();
            }
          },
          afterRender: async (index, rendered) => {
            try {
              await rendered.store();
            } finally {
              const stored = segments.find((segment) => segment.index === index);
              const parked =
                rendered.result.ok === false &&
                (rendered.result.held === true || rendered.result.cold === true);
              // A finished attempt that left a hole, or a retry row, is
              // claimable again in this tick. A 429 or an in-flight refusal
              // stays claimed so the same section is not posted in a loop.
              if (!parked && (!stored || stored.status === "retry")) {
                claimedSet.delete(index);
              }
              inFlightClaims.delete(index);
            }
          },
        });
      } catch (err) {
        kokoroPoolFailed = true;
        kokoroPoolError = err;
      } finally {
        let flushError: unknown;
        try {
          if (localOpenerWork) await localOpenerWork;
          await flushSegmentWrites();
        } catch (err) {
          flushError = err;
        }
        try {
          await stopRollingMasterAdopt();
        } catch (err) {
          if (flushError === undefined) flushError = err;
        }
        await stopGpuLeaseWatch();
        leaveKokoroGpuWarm();
        if (kokoroPoolError !== undefined) throw kokoroPoolError;
        if (flushError !== undefined) {
          kokoroPoolFailed = true;
          throw flushError;
        }
        throwIfAdoptLostLease(kokoroPoolFailed);
      }
      if (localOpenerError !== null) throw localOpenerError;
    } else if (!modalPrefetchHandled) {
      let claimed = claimIndexSet({
        segments,
        total,
        fanout: maxClaim,
      });
      // OmniVoice speech stays one call at a time. After that call, the
      // cached sections are only waiting on mastering, and those masters
      // used to run one per tick. Take a ready prefix, up to the fleet cap,
      // and master it together. Stop at the first section that still needs
      // speech so a hole is not mastered past, and do not keep the longer
      // claim: those later indexes would be synthesized in parallel.
      let parallelMaster = false;
      if (omnivoiceBook && voiceId) {
        const ready: number[] = [];
        const cap = masterSlotCap();
        if (cap > 1) {
          for (const index of claimableIndexes(segments, total)) {
            if (ready.length >= cap) break;
            if (!(await omnivoiceSectionCached(index))) break;
            ready.push(index);
          }
        }
        if (ready.length > 1) {
          claimed = ready;
          parallelMaster = true;
        } else if (claimed.length > 1) {
          claimed = claimed.slice(0, 1);
        }
      }

      if (claimed.length > 0) {
        if (claimed.some((index) => index >= openingCount)) await awaitFrozenPersist();
        if (!packComplete && claimed.some((index) => index >= openingCount)) {
          await awaitFullPack();
          total = packed.length;
        }
        if (claimed.includes(0)) schedulePlaybackAfterSection0();
        for (const index of claimed) inFlightClaims.add(index);
        const nextUnclaimed = noteNextSectionIndex(
          lowestUnclaimedAfter(segments, total, claimed)
        );
        await writeWithLease(
          jobId,
          lease,
          `UPDATE jobs SET next_section_index = ?, total_sections = ?,
             status = 'processing', updated_at = unixepoch()
           WHERE id = ? AND processing_lease_token = ?`,
          [nextUnclaimed, packComplete ? total : job.total_sections]
        );

        console.log(
          `[Job ${jobId}] claimed indexes [${claimed.join(",")}] next_unclaimed=${nextUnclaimed}`
        );

        // One bad section must not fail the book — holes stay on the map.
        // A cached OmniVoice prefix masters together. Each section is
        // written when its master finishes; playback still walks indexes.
        if (parallelMaster) {
          await runWithMasterSlots(
            jobId,
            claimed,
            (index) => workSection(index, () => nextUnclaimed),
            masterSlotCap()
          );
        } else {
          await runIndexBoundFanout(
            claimed,
            (index) => workSection(index, () => nextUnclaimed),
            claimed.length,
            edgeGate ?? undefined
          );
        }
      }
    }

    // The cap stopped this wave. In-flight sections have already written.
    // Hand the book back without opening another wave of provider calls.
    if (providerCapFull) throw new ProviderSlotBusyError("provider");

    // A retry is claimed with the first pass, lowest index first. This picks up
    // retries the claim cap left once every remaining index is already a retry.
    const holes = claimableIndexes(segments, total);
    if (
      !modalPrefetchHandled &&
      holes.length > 0 &&
      holes.every((i) => segments.some((s) => s.index === i && s.status === "retry"))
    ) {
      const holeSet = holes.slice(0, maxClaim);
      console.log(
        `[Job ${jobId}] hole-retry indexes [${holeSet.join(",")}]`
      );
      await runIndexBoundFanout(
        holeSet,
        (index) =>
          workSection(index, () => lowestUnreadyIndex(segments, total)),
        holeSet.length,
        edgeGate ?? undefined
      );
    }

    if (providerCapFull) throw new ProviderSlotBusyError("provider");

    if (cloneColdSeen && clonePin === "omnivoice") {
      const started = Number(job.clone_wait_started_at ?? 0);
      const waitedMs = started > 0 ? Date.now() - started * 1000 : 0;
      if (waitedMs >= OMNIVOICE_COLD_RETRY_BUDGET_MS) {
        await moveOmniVoiceBook(jobId, lease, {
          reason: "cold",
          lastError: "omnivoice cold",
        });
        return {
          done: true,
          nextIndex: job.next_section_index ?? 0,
          total: job.total_sections ?? total,
        };
      } else {
        cloneHeld = true;
        cloneHoldQueued = true;
        cloneHoldSec = Math.max(cloneHoldSec, OMNIVOICE_COLD_HOLD_SEC);
        cloneColdSeen = false;
        await noteCloneGpuWait(jobId, lease, job);
      }
    }
    if (cloneProviderFaultSeen && clonePin === "omnivoice") {
      const started = Number(job.clone_wait_started_at ?? 0);
      const waitedMs = started > 0 ? Date.now() - started * 1000 : 0;
      if (waitedMs >= OMNIVOICE_COLD_RETRY_BUDGET_MS) {
        await moveOmniVoiceBook(jobId, lease, {
          reason: "provider",
          lastError: cloneProviderFaultSeen,
        });
        return {
          done: true,
          nextIndex: job.next_section_index ?? 0,
          total: job.total_sections ?? total,
        };
      } else {
        console.warn(
          `[Job ${jobId}] OmniVoice provider fault — holding ${OMNIVOICE_COLD_HOLD_SEC}s (${cloneProviderFaultSeen})`
        );
        cloneHeld = true;
        cloneHoldQueued = true;
        cloneHoldSec = Math.max(cloneHoldSec, OMNIVOICE_COLD_HOLD_SEC);
        cloneProviderFaultSeen = null;
        await noteCloneGpuWait(jobId, lease, job);
      }
    }
    if (cloneHeld && !cloneColdSeen) {
      // A Kokoro hold is queued, not sealed. Sealing would keep the
      // per-user slot for a book that is only waiting on a bad endpoint.
      if (kokoroHoldError) {
        const started = await noteKokoroFaultClock(job, lease);
        if (kokoroFaultBudgetSpent(started)) {
          const message = kokoroFaultGaveUp(kokoroHoldError);
          console.error(`[Job ${jobId}] ${message} (${kokoroHoldError})`);
          await failJob(jobId, lease, message);
          return {
            done: true,
            nextIndex: job.next_section_index ?? 0,
            total: job.total_sections ?? total,
          };
        }
        cloneHoldQueued = true;
      }
      await releaseLease(jobId, lease, {
        status: "queued",
        errorMessage: kokoroHoldError,
        notBeforeSec: Math.min(cloneHoldSec, 90),
        sealLease: !cloneHoldQueued,
      }).catch(() => {});
      return {
        done: false,
        busy: true,
        deferred: true,
        nextIndex: job.next_section_index ?? 0,
        total: job.total_sections ?? 0,
      };
    }

  }

  if (edgeGate) bindEdgeGoogleGate(null);
  leaveKokoroGpuWarm();

  await awaitFullPack();
  total = packed.length;
  await awaitFrozenPersist();
  if (job.total_sections !== total) {
    await writeWithLease(
      jobId,
      lease,
      `UPDATE jobs SET total_sections = ?, updated_at = unixepoch()
         WHERE id = ? AND processing_lease_token = ?`,
      [total]
    );
    job.total_sections = total;
  }
  if (!playbackChaptersScheduled) schedulePlaybackAfterSection0();

  /**
   * A book is only finished when every index is ready.
   *
   * This used to also accept `mostIndexesReady` (more than half) or simply
   * `doneCount > 0`, so a book with holes was published `ready` with a warning.
   * `job 75944dc9` took that to its extreme: 5 of 11 sections, a 510 s file
   * against a 1,069 s source, and a `ready` row — 55% of the book simply absent
   * while the UI and every `status === "ready"` consumer treated it as complete.
   *
   * The already-rendered audio is still worth keeping (the warning and
   * section-by-section playback stay, and nothing is deleted), but it must not
   * be presented as the whole book. So assembly still happens — a listener can
   * hear what exists — and the job is marked `failed` with the exact shortfall
   * instead of `ready`. `failed` is the one status every consumer already
   * treats as "not the finished book", and `error_message` is where a person
   * looks for why.
   */
  if (segments.some((segment) => segment.status === "mastering")) {
    const adopted = await adoptLandedMasters(jobId, segments);
    if (adopted.changed) {
      await publishMasterResults(adopted.segments);
    }
  }
  if (cpuBacklog || segments.some((segment) => segment.status === "mastering")) {
    throw new CpuBacklogError();
  }

  const doneCount = readyCount(segments);
  const nextIndex = lowestUnreadyIndex(segments, total);
  const stillClaimable = claimableIndexes(segments, total);
  const complete = allIndexesReady(segments, total);
  const canAssemble = complete || (stillClaimable.length === 0 && doneCount > 0);

  if (canAssemble && doneCount > 0 && stillClaimable.length === 0) {
    const holesLeft = total - doneCount;
    if (holesLeft > 0) {
      // A partial book is not concatenated and is not marked ready.
      // Sections that already have a raw take were spoken; mastering
      // did not finish. Sections with no raw take were not narrated.
      const withRaw = segments.filter(
        (segment) => segment.status === "failed" && Boolean(segment.rawPath)
      );
      const message =
        holesLeft - withRaw.length <= 0 && withRaw.length > 0
          ? MASTERING_UNFINISHED_MESSAGE
          : incompleteAudiobookMessage(doneCount, total);
      await stopBook(
        jobId,
        lease,
        message,
        narrationProgressPercent(doneCount, total)
      );
      console.log(
        `[Job ${jobId}] only ${doneCount}/${total} sections are ready — marking FAILED, not concatenating`
      );
      return { done: true, nextIndex: total, total };
    }
    const warning =
      holesLeft > 0
        ? `${holesLeft} section${holesLeft === 1 ? "" : "s"} could not be narrated; the rest of the book is ready.`
        : null;
    let audioPath: string | null = null;
    let uploadedPath: string | null = null;
    const finalPrefix = `audiobooks/${jobId}/final/${lease}`;
    const rollingPrefix = `${finalPrefix}-rolling`;
    const ownsFinalPath = (path: string | null) =>
      path?.startsWith(`${finalPrefix}/`) || path?.startsWith(`${rollingPrefix}/`);
    let markedReady = false;
    let readyKeepsLease = false;
    // The user deleted or cancelled the job while we were finalizing. The
    // uploaded file must be removed instead of published.
    let publishRefused = false;
    const finalizedPaths = new Set<string>();
    const markReady = async (
      path: string | null,
      opts?: { sectionsOnly?: boolean }
    ) => {
      if (publishRefused) return;
      if (complete && path && isPlayableBookPath(path) && !finalizedPaths.has(path)) {
        const seconds = segments.reduce((sum, segment) => sum + (segment.durationSeconds ?? 0), 0);
        await persistFinalizedChapters(jobId, path, JSON.stringify(segments), seconds || null);
        finalizedPaths.add(path);
      }
      if (markedReady && path && isPlayableBookPath(path)) {
        await writeWithLease(
          jobId,
          lease,
          `UPDATE jobs SET status = 'ready', audio_storage_path = ?, warning = NULL,
             download_ready_at = COALESCE(download_ready_at, unixepoch()),
             updated_at = unixepoch()
           WHERE status = 'ready' AND deleted_at IS NULL AND id = ? AND processing_lease_token = ?`,
          [path]
        );
        return;
      }
      if (markedReady && path && !isPlayableBookPath(path)) {
        await writeWithLease(
          jobId,
          lease,
          `UPDATE jobs SET audio_storage_path = NULL, warning = ?, updated_at = unixepoch()
           WHERE status = 'ready' AND deleted_at IS NULL AND id = ? AND processing_lease_token = ?`,
          [UNJOINED_BOOK_WARNING]
        );
        return;
      }
      if (markedReady || (!path && !opts?.sectionsOnly)) return;
      // The concat fallback ships audiobooks/<id>/sections.zip. Publishing it
      // as the book would hand the player a zip as its <audio src>. Every
      // section is still ready, so publish the book without a full file: the
      // player streams it section by section and the warning says why.
      const playable = isPlayableBookPath(path);
      const keepLease = opts?.sectionsOnly === true;
      if (!playable && !keepLease) {
        console.error(
          `[Job ${jobId}] not publishing ${path} as the book file: not a playable audio file`
        );
      }
      // A book missing sections is **not** the finished book, whatever audio
      // exists. It is published as `failed` with the shortfall spelled out, so
      // the player, the library, the download and every `status === "ready"`
      // consumer stop treating a partial render as complete (`job 75944dc9`:
      // 5 of 11 sections, 510 s of a 1,069 s source). The stored audio and the
      // section rows are untouched, so nothing a listener can already hear is
      // lost, and `failed` is the status the UI already labels as not done.
      const publishedStatus = complete ? "ready" : "failed";
      const failureMessage = complete
        ? null
        : incompleteAudiobookMessage(doneCount, total);
      const readySql = `UPDATE jobs SET status = ?, progress = ?, next_section_index = ?,
           segments_json = ?, audio_storage_path = ?, current_section = ?,
           total_sections = ?, warning = ?, error_message = ?,
           ${complete && playable ? "download_ready_at = COALESCE(download_ready_at, unixepoch())," : ""}
           ${
             // Sections-only: the stored length is the rolling prefix joined
             // while the book was generating, not the book. The final concat
             // writes the measured length.
             keepLease ? "duration_seconds = NULL," : ""
           }
           ${
             keepLease
               ? ""
               : `processing_lease_token = NULL,
           lease_expires_at = NULL, processing_started_at = NULL,`
           }
           updated_at = unixepoch()`;
      const readyArgs = [
        publishedStatus,
        complete ? 100 : narrationProgressPercent(doneCount, total),
        noteNextSectionIndex(total),
        JSON.stringify(segments),
        playable ? path : null,
        doneCount,
        total,
        playable || keepLease ? warning : UNJOINED_BOOK_WARNING,
        failureMessage,
      ];
      await writeWithLease(
        jobId,
        lease,
        `${readySql}
         WHERE status != 'cancelled' AND deleted_at IS NULL AND id = ? AND processing_lease_token = ?`,
        readyArgs
      );
      markedReady = true;
      if (keepLease) readyKeepsLease = true;
      if (complete) {
        await recordTakehomeUsage({
          userId: job.user_id,
          jobId,
          charsProcessed: text.length,
        }).catch((err) => {
          console.warn(
            `[Job ${jobId}] usage record failed:`,
            err instanceof Error ? err.message : err
          );
        });
      }
      console.log(
        keepLease
          ? `[Job ${jobId}] sections ready — joining the full file`
          : complete
            ? `[Job ${jobId}] full file uploaded — marking ready`
            : `[Job ${jobId}] only ${doneCount}/${total} sections exist — marking FAILED, ` +
              `not a complete audiobook (${total - doneCount} missing)`
      );
    };
    let rolling: Awaited<ReturnType<typeof finalizeLiveJoin>> = null;
    let liveJoinFlushTimedOut = false;
    if (liveJoinOn && complete && holesLeft === 0) {
      if (opts?.signal?.aborted) {
        supersedeLiveJoin(jobId);
        return { done: false, nextIndex: total, total, abandoned: true };
      }
      // Every section is already stored. The player leaves "Finishing"
      // before any playlist flush or rolling join. Book e06d56b9 sat here
      // for 15 minutes: `repairLivePlaylist({flush:true})` awaits the shared
      // queue (`syncLiveSectionPlaylist`, then `extendLiveJoin`), and a
      // section-parts book is not `liveJoinCovers`, so the next line was an
      // unbounded `awaitLiveJoin`. Neither path runs ffmpeg or creates a
      // scratch dir. The section-parts writer was the task on that queue.
      await markReady(null, { sectionsOnly: true });
      const crossfadeMs =
        typeof ttsOptions.crossfadeMs === "number" ? ttsOptions.crossfadeMs : undefined;
      const joinKinds = packed.map((section) => section.joinKind);
      const waitMs = liveJoinAwaitMs();
      const partsResult = await withDeadline(
        playlistUsesSectionParts(jobId).catch(() => false),
        waitMs,
        opts?.signal
      );
      const parts = partsResult === true;
      const covered = await liveJoinCovers(jobId, total);
      if (opts?.signal?.aborted) {
        supersedeLiveJoin(jobId);
        return { done: false, nextIndex: total, total, abandoned: true };
      }
      if (parts && !covered) {
        // The playlist is one file per section. There is no rolling
        // `live.mp3` to finish. Do not wait for a join that is not running.
        // No tick guard on purpose: this terminal completion must publish
        // after the tick ends, and a complete snapshot clears any tick
        // guard queued ahead of it in the writer.
        void syncLiveSectionPlaylist(jobId, segments, {
          complete: true,
          openingUnmastered,
        }).catch(() => undefined);
      } else if (!covered) {
        supersedeLiveJoin(jobId);
      } else {
        const caughtUp = await awaitLiveJoin(jobId, waitMs, opts?.signal);
        if (opts?.signal?.aborted) {
          supersedeLiveJoin(jobId);
          return { done: false, nextIndex: total, total, abandoned: true };
        }
        if (!caughtUp) {
          supersedeLiveJoin(jobId);
          liveJoinFlushTimedOut = true;
        } else {
          try {
            const flushed = await withDeadline(
              extendLiveJoin({
                jobId,
                segments,
                joinKinds,
                crossfadeMs,
                flush: true,
                holdsLease: () => liveJoinHoldsLease(jobId, lease),
              }),
              waitMs,
              opts?.signal
            );
            if (isLiveJoinTimedOut(flushed)) {
              supersedeLiveJoin(jobId);
              liveJoinFlushTimedOut = true;
            }
          } catch (err) {
            console.warn(
              `[Job ${jobId}] live-join flush:`,
              err instanceof Error ? err.message : err
            );
          }
        }
      }
      if (opts?.signal?.aborted) {
        supersedeLiveJoin(jobId);
        return { done: false, nextIndex: total, total, abandoned: true };
      }
      try {
        // A flush that throws must not hide a file that already covers
        // every section. That file is the book; the Modal concat below
        // (and its 20s accept wait) does not run. A section-parts book
        // has no rolling state, so this returns immediately.
        let uploadStarted = false;
        const finalize = finalizeLiveJoin({
          jobId,
          total,
          outputPrefix: rollingPrefix,
          holdsLease: () => liveJoinHoldsLease(jobId, lease),
          onUploadStart: () => { uploadStarted = true; },
        });
        const finished = await withDeadline(finalize, waitMs, opts?.signal);
        if (isLiveJoinTimedOut(finished)) {
          supersedeLiveJoin(jobId);
          await sealLiveJoinUploads(jobId);
          if (uploadStarted) rolling = await finalize;
        } else {
          rolling = finished;
        }
      } catch (err) {
        console.warn(
          `[Job ${jobId}] live-join finalize:`,
          err instanceof Error ? err.message : err
        );
      }
    }
    if (liveJoinFlushTimedOut) {
      supersedeLiveJoin(jobId);
      await sealLiveJoinUploads(jobId);
    }
    if (opts?.signal?.aborted) {
      if (rolling && ownsFinalPath(rolling.path)) {
        await deleteFile(rolling.path).catch(() => undefined);
      }
      return { done: false, nextIndex: total, total, abandoned: true };
    }
    if (rolling) {
      audioPath = rolling.path;
      uploadedPath = rolling.path;
      try {
        await writeWithLease(jobId, lease,
          `UPDATE jobs SET duration_seconds = ? WHERE deleted_at IS NULL
           AND id = ? AND processing_lease_token = ?`, [rolling.durationSeconds]);
        await markReady(rolling.path);
      } catch (err) {
        if (err instanceof LeaseLostError && ownsFinalPath(rolling.path)) {
          await deleteFile(rolling.path).catch(() => undefined);
        }
        throw err;
      }
    } else {
    if (await repairReadySectionDurations(segments)) {
      await writeWithLease(
        jobId,
        lease,
        `UPDATE jobs SET segments_json = ?, updated_at = unixepoch()
         WHERE id = ? AND processing_lease_token = ?`,
        [JSON.stringify(segments)]
      );
    }
    // Concat runs only when the rolling file does not already cover the book.
    // CPU_RUNNER=modal still places that fallback. The orchestrator waits
    // CPU_DISPATCH_ACCEPT_MS (20s) for the container to accept; a timeout
    // keeps that placement and does not start a second encode here. A local
    // join is the worker's own ffmpeg. The lease stays until it finishes.
    // Mark the book ready before a long concat so the player leaves "generating".
    const concatHold = await holdBookConcat(jobId);
    if (concatHold.kind === "unavailable") {
      await stopBook(jobId, lease, MODAL_WORKSPACE_DISABLED_MESSAGE, null);
      return { done: true, nextIndex: total, total };
    }
    if (concatHold.kind === "failed") {
      await failJob(
        jobId,
        lease,
        "Could not assemble the full audiobook — remux failed"
      );
      return { done: true, nextIndex, total };
    }
    if (concatHold.kind === "deferred") throw new CpuBacklogError();
    if (opts?.signal?.aborted) {
      supersedeLiveJoin(jobId);
      return { done: false, nextIndex: total, total, abandoned: true };
    }
    if (complete && holesLeft === 0) {
      await markReady(null, { sectionsOnly: true });
    }
    const finalizing = markJobFinalizing(jobId);
    try {
      if (concatHold.kind === "already") {
        audioPath = concatHold.path;
        uploadedPath = concatHold.path;
        await markReady(concatHold.path);
      } else {
        try {
          audioPath = await runInsideCpuTask(() =>
            materializeFullAudiobook(jobId, segments, total, {
              crossfadeMs:
                typeof ttsOptions.crossfadeMs === "number"
                  ? ttsOptions.crossfadeMs
                  : undefined,
              allowHoles: holesLeft > 0,
              joinKinds: packed.map((s) => s.joinKind ?? "paragraph"),
              outputPrefix: finalPrefix,
              leaseToken: lease,
              onDryUploaded: async (path) => {
                uploadedPath = path;
                await markReady(path);
              },
            })
          );
          if (await liveJoinHoldsLease(jobId, lease)) {
            await concatHold.finish(Boolean(audioPath), audioPath ?? undefined);
          }
        } catch (err) {
          if (await liveJoinHoldsLease(jobId, lease)) await concatHold.finish(false);
          throw err;
        } finally {
          await concatHold.release();
        }
      }
    } catch (err) {
      console.error(`[Job ${jobId}] failed to materialize full audiobook:`, err);
      if (markedReady && !uploadedPath) {
        await execute(
          `UPDATE jobs SET warning = ?, updated_at = unixepoch()
           WHERE id = ? AND status = 'ready' AND deleted_at IS NULL
             AND processing_lease_token = ?
             AND audio_storage_path IS NULL`,
          ["The full download is still being prepared.", jobId, lease]
        ).catch(() => undefined);
      }
    } finally {
      finalizing.end();
    }
    }
    // A delete or cancel can land while materialize runs. The lease write
    // above sees a lost token, but a row that was already deleted is worth a
    // direct read so its uploaded file can be removed.
    const afterFinalize = await queryOne<{
      status: string;
      deleted_at: number | null;
      processing_lease_token: string | null;
      audio_storage_path: string | null;
    }>(`SELECT status, deleted_at, processing_lease_token, audio_storage_path
         FROM jobs WHERE id = ?`, [jobId]);
    if (
      afterFinalize &&
      (afterFinalize.deleted_at != null || afterFinalize.status === "cancelled")
    ) {
      publishRefused = true;
      if (afterFinalize.status === "ready" && afterFinalize.deleted_at != null) {
        await execute(
          `UPDATE jobs SET status = 'cancelled', updated_at = unixepoch()
           WHERE id = ? AND deleted_at IS NOT NULL`,
          [jobId]
        ).catch(() => undefined);
      }
    }
    const removeUploadedFullFile = async () => {
      const orphan = uploadedPath ?? audioPath;
      if (!orphan) return;
      if (finalizedPaths.has(orphan)) await deleteFile(finalizedChapterPath(orphan)).catch(() => undefined);
      await deleteFile(orphan).catch((err) => {
        console.warn(
          `[Job ${jobId}] failed to remove full file for a removed job ${orphan}:`,
          err
        );
      });
    };
    if (publishRefused) {
      await removeUploadedFullFile();
      console.log(`[Job ${jobId}] job was deleted or cancelled mid-finalize`);
      return { done: true, nextIndex: total, total };
    }
    if ((!markedReady || readyKeepsLease) && afterFinalize?.processing_lease_token !== lease) {
      const orphan = uploadedPath ?? audioPath;
      if (ownsFinalPath(orphan) && orphan !== afterFinalize?.audio_storage_path) {
        await removeUploadedFullFile();
      }
      throw new LeaseLostError(jobId);
    }
    if (!markedReady && uploadedPath) {
      try {
        await markReady(uploadedPath);
      } catch (err) {
        console.error(`[Job ${jobId}] uploaded but not marked ready:`, err);
      }
    }
    // A zip from the concat fallback is refused by markReady, so the job has
    // no playable file and must fail instead of sitting in processing.
    if (!audioPath && holesLeft === 0 && !markedReady) {
      await failJob(
        jobId,
        lease,
        "Could not assemble the full audiobook — remux failed"
      );
      return { done: true, nextIndex, total };
    }

    if (!markedReady) {
      await markReady(audioPath);
    }

    if (readyKeepsLease) {
      // Lease handback inside the tick: finish the tick's playlist
      // writers synchronously before the token is cleared. The terminal
      // completion write above carries no guard and still publishes.
      finishTickPlaylistWriters();
      await execute(
        `UPDATE jobs SET processing_lease_token = NULL, lease_expires_at = NULL,
           processing_started_at = NULL, updated_at = unixepoch()
         WHERE id = ? AND processing_lease_token = ?`,
        [jobId, lease]
      ).catch(() => undefined);
    }

    await recordTakehomeUsage({
      userId: job.user_id,
      jobId,
      charsProcessed: text.length,
    }).catch((err) => {
      console.warn(
        `[Job ${jobId}] usage record failed:`,
        err instanceof Error ? err.message : err
      );
    });

    // Overlay runs here, on the always-on worker, after concat has returned.
    // A Modal concat container has already exited by then.
    void refreshChapterOverlayForJob(jobId).catch((err) => {
      console.warn(
        `[Job ${jobId}] chapter overlay skipped:`,
        err instanceof Error ? err.message : err
      );
    });

    return { done: true, nextIndex: total, total };
  }

  if (stillClaimable.length === 0 && doneCount === 0) {
    const firstError = segments.find((s) => s.error)?.error;
    await failJob(
      jobId,
      lease,
      firstError ? userFriendlyError(firstError) : "No audio was produced"
    );
    return { done: true, nextIndex, total };
  }

  // The next wave claims as soon as this returns. Wait only for a PUT
  // that has already started; a join still in ffmpeg has not opened the
  // gate and must not upload after the token is gone.
  await sealLiveJoinUploads(jobId);
  // Settle the playlist repair while this tick still holds the lease,
  // then hand the lease back synchronously: a pass still queued or
  // copying publishes nothing after the guard finishes, and the next
  // tick repairs under its own guard.
  await awaitPlaylistRepairBounded();
  finishTickPlaylistWriters();
  await writeWithLease(
    jobId,
    lease,
    `UPDATE jobs SET status = 'queued', next_section_index = ?, progress = ?,
       current_section = ?, processing_lease_token = NULL,
       lease_expires_at = NULL, processing_started_at = NULL,
       sched_not_before = NULL,
       updated_at = unixepoch()
     WHERE id = ? AND processing_lease_token = ?`,
    [
      noteNextSectionIndex(nextIndex),
      narrationProgressPercent(doneCount, total),
      doneCount,
    ]
  );

  tickRequeuedForNextTick = true;
  return { done: false, nextIndex, total, yieldSlot: false };
  } catch (err) {
    // A lost lease is the other immediate-next-tick return: the wrapper
    // hands the token back when it is still ours and the wave claims
    // again at once. The lease is already gone here, so finish the
    // playlist writers synchronously: a bounded wait would only idle,
    // and a still-copying pass publishes nothing further.
    if (err instanceof LeaseLostError) {
      tickRequeuedForNextTick = true;
      finishTickPlaylistWriters();
    }
    throw err;
  } finally {
    // An abandoned run's lease is already gone, so finish the writers
    // synchronously before any wait. Otherwise a playlist repair still
    // copying when the tick returns must not write `live.m3u8` into the
    // next run: the tick guard refuses its publish. Wait it out (one 2s
    // bound, the same ceiling as the first-audio playlist check) on
    // returns where the next run is not the wave's immediate next tick.
    // The normal requeue already waited before its handback (see there);
    // a lost lease finished the writers in the catch above. The guard is
    // finished right after the wait, so a writer stuck past the bound
    // publishes nothing when it eventually returns.
    if (opts?.signal?.aborted) finishTickPlaylistWriters();
    if (!tickRequeuedForNextTick) await awaitPlaylistRepairBounded();
    finishTickPlaylistWriters();
    leaveKokoroGpuWarm();
  }
}

async function writeWithLease(
  jobId: string,
  token: string,
  sql: string,
  args: (string | number | null)[]
): Promise<void> {
  const guarded = /\bdeleted_at\b/.test(sql) ? sql : `${sql} AND deleted_at IS NULL`;
  const result = await execute(guarded, [...args, jobId, token]);
  if (result.rowsAffected === 0) throw new LeaseLostError(jobId);
}

const STORED_GOOGLE_STOPPED =
  "This narrator is no longer available. Audio already saved for this book is unchanged.";

/**
 * A stored Google / Randolph or George book is not spoken again and its
 * files stay put. A finished file is marked ready. An unfinished one stops
 * so the worker does not keep claiming it.
 */
async function parkStoredGoogleJob(
  job: StockJobRow,
  lease: string
): Promise<{ done: boolean; nextIndex: number; total: number }> {
  const segments = parseSegments(job.segments_json);
  const total = job.total_sections ?? segments.length;
  const fullFile = Boolean(
    job.audio_storage_path && !isSectionStoragePath(job.audio_storage_path)
  );
  const complete = fullFile || (total > 0 && allIndexesReady(segments, total));
  if (complete) {
    await writeWithLease(
      job.id,
      lease,
      `UPDATE jobs SET status = 'ready', error_message = NULL,
         processing_lease_token = NULL, lease_expires_at = NULL,
         processing_started_at = NULL, updated_at = unixepoch()
       WHERE id = ? AND processing_lease_token = ?`,
      []
    );
    await recordTakehomeUsage({
      userId: job.user_id,
      jobId: job.id,
      charsProcessed: Number(job.char_count) || 0,
    }).catch((err) => {
      console.warn(
        `[Job ${job.id}] usage record failed:`,
        err instanceof Error ? err.message : err
      );
    });
    return {
      done: true,
      nextIndex: job.next_section_index ?? total,
      total,
    };
  }
  await writeWithLease(
    job.id,
    lease,
    `UPDATE jobs SET status = 'failed', error_message = ?,
       processing_lease_token = NULL, lease_expires_at = NULL,
       processing_started_at = NULL, updated_at = unixepoch()
     WHERE id = ? AND processing_lease_token = ?`,
    [STORED_GOOGLE_STOPPED]
  );
  return {
    done: true,
    nextIndex: job.next_section_index ?? 0,
    total,
  };
}

/**
 * Terminal stop that does not rewrite section audio, `provider_pin`,
 * or `audio_storage_path`. `progress` is left as it was when null.
 */
async function stopBook(
  jobId: string,
  lease: string,
  message: string,
  progress: number | null
): Promise<void> {
  releaseJobFlights(jobId);
  await sealLiveJoinUploads(jobId);
  console.error(`[Job ${jobId}] ${message}`);
  const progressSql = progress == null ? "" : ", progress = ?";
  const args =
    progress == null
      ? [message, jobId, lease]
      : [message, progress, jobId, lease];
  await execute(
    `UPDATE jobs SET status = 'failed', error_message = ?, warning = NULL${progressSql},
       processing_lease_token = NULL, lease_expires_at = NULL,
       processing_started_at = NULL, sched_not_before = NULL,
       updated_at = unixepoch()
     WHERE id = ? AND status NOT IN ('ready', 'cancelled')
       AND (processing_lease_token IS NULL OR processing_lease_token = ?)`,
    args
  );
}

async function failJob(
  jobId: string,
  lease: string,
  message: string
): Promise<void> {
  console.error(`[Job ${jobId}] failed: ${message}`);
  releaseJobFlights(jobId);
  await releaseLease(jobId, lease, {
    status: "failed",
    errorMessage: message,
  });
  // The lease write misses when the token was already cleared. Record the
  // failure only if nobody has published the book or taken the job over.
  // An unconditional update used to mark a finished upload as failed.
  await execute(
    `UPDATE jobs SET status = 'failed', error_message = ?, updated_at = unixepoch()
     WHERE id = ? AND status NOT IN ('ready', 'cancelled')
       AND (processing_lease_token IS NULL OR processing_lease_token = ?)`,
    [message, jobId, lease]
  );
}

interface SynthesisSuccess {
  ok: true;
  audio: Buffer;
  contentType: string;
  extension: string;
  durationHintSeconds?: number;
  cacheKey?: string;
  /** Whisper could not run. The raw take is stored; the section is not ready. */
  qaDeferred?: boolean;
  /** Podcast-chain MP3 mastered by the provider (Kokoro container). */
  mastered?: Buffer;
  /** True when this take was replayed from the section cache. */
  fromCache?: boolean;
}

/**
 * Synthesize one section, retrying transient failures **and silent responses**.
 *
 * A provider that returns 200 with an empty container is the more dangerous
 * failure: stored unchecked it becomes a gap in the finished audiobook. The
 * retry drops accent direction, since over-steered Gemini input is a known
 * cause of empty PCM.
 */
type TtsOptions = {
  model?: string;
  stylePrompt?: string;
  /** Fish `prosody.speed` from first-section heuristic or later calibration. */
  narrationSpeed?: number;
  pauseStyle?: "sparse" | "normal" | "auto";
  crossfadeMs?: number | "auto";
  normalizeTitles?: boolean | "auto";
  deliveryPrefix?: boolean | "auto";
};

function applyResolvedDelivery(
  current: TtsOptions,
  delivery: ResolvedDeliverySettings
): TtsOptions {
  return {
    ...current,
    pauseStyle: delivery.pauseStyle,
    crossfadeMs: delivery.crossfadeMs,
    normalizeTitles: delivery.normalizeTitles,
    deliveryPrefix: delivery.deliveryPrefix,
  };
}

function parseTtsOptions(raw: string | null): TtsOptions {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as TtsOptions;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

async function synthesizeChecked(
  args: {
    jobId: string;
    index: number;
    sectionText: string;
    previousSectionText?: string;
    performanceMarks?: readonly PerformanceMark[];
    frozen?: FrozenSection;
    provider: ReturnType<typeof resolveStockAdapter>;
    voiceId: string;
    catalog: Awaited<ReturnType<typeof getCatalogVoice>>;
    modelSlug?: string;
    ttsOptions: TtsOptions;
    openingAudio?: Buffer;
    openingPremastered?: boolean;
    clonePin?: CloneProviderChoice | null;
    squeakGuard?: SqueakGuardContext | null;
    /** Measured pace the OmniVoice wave used for this book's pace. */
    omnivoiceReferencePace?: number | null;
    localOpenerOnly?: boolean;
    kokoroGpuOnly?: boolean;
    /** True when CPU cannot serve this voice (`gpuRequired` in the tick). */
    kokoroGpuRequired?: boolean;
    kokoroGpuColdRestore?: boolean;
    abortSignal?: AbortSignal;
    studioSpeed?: number | null;
    pronunciationEntries?: readonly PronunciationEntry[];
    dictSuffix?: string;
    studioAssignment?: StudioAssignment | null;
    studioOverride?: JobSectionOverride | null;
    defaultVoiceId?: string | null;
    userId?: string | null;
    useCache?: boolean;
  },
  rate: SpeechRate
): Promise<SynthesisFailure | SynthesisSuccess> {
  const { squeakGuard, ...sectionArgs } = args;
  let checked: SynthesisFailure | SynthesisSuccess;
  try {
    checked = await synthesizeSettled(sectionArgs, rate);
  } catch (err) {
    const { RemoteCallRefused } = await import("@/lib/remote/layer");
    if (err instanceof RemoteCallRefused) {
      return { ok: false, error: err.message, held: true };
    }
    throw err;
  }
  if (!checked.ok || !squeakGuard) return checked;
  const guarded = await guardSectionSqueaks({
    jobId: args.jobId,
    index: args.index,
    take: {
      audio: checked.audio,
      contentType: checked.contentType,
      durationHintSeconds: checked.durationHintSeconds,
    },
    ctx: squeakGuard,
    regenerate: async () => {
      const again = await synthesizeSection({ ...sectionArgs, useCache: false });
      return again.ok
        ? {
            audio: again.audio,
            contentType: again.contentType,
            durationHintSeconds: again.durationHintSeconds,
          }
        : null;
    },
  });
  if (guarded.regenerated && checked.cacheKey) {
    await writeSectionCache(
      checked.cacheKey,
      extensionForContentType(guarded.rawContentType),
      guarded.rawAudio,
      guarded.rawContentType
    );
  }
  return {
    ...checked,
    audio: guarded.audio,
    contentType: guarded.contentType,
    extension: extensionForContentType(guarded.contentType),
    durationHintSeconds: guarded.durationHintSeconds,
  };
}

async function synthesizeSettled(
  args: {
    jobId: string;
    index: number;
    sectionText: string;
    previousSectionText?: string;
    performanceMarks?: readonly PerformanceMark[];
    frozen?: FrozenSection;
    provider: ReturnType<typeof resolveStockAdapter>;
    voiceId: string;
    catalog: Awaited<ReturnType<typeof getCatalogVoice>>;
    modelSlug?: string;
    ttsOptions: TtsOptions;
    openingAudio?: Buffer;
    openingPremastered?: boolean;
    clonePin?: CloneProviderChoice | null;
    localOpenerOnly?: boolean;
    kokoroGpuOnly?: boolean;
    /** True when CPU cannot serve this voice (`gpuRequired` in the tick). */
    kokoroGpuRequired?: boolean;
    kokoroGpuColdRestore?: boolean;
    abortSignal?: AbortSignal;
    studioSpeed?: number | null;
    pronunciationEntries?: readonly PronunciationEntry[];
    dictSuffix?: string;
    studioAssignment?: StudioAssignment | null;
    studioOverride?: JobSectionOverride | null;
    defaultVoiceId?: string | null;
    userId?: string | null;
    useCache?: boolean;
  },
  rate: SpeechRate
): Promise<SynthesisFailure | SynthesisSuccess> {
  const first = await synthesizeSection(args);
  if (!first.ok) return first;
  // Kokoro and an OmniVoice clone do not transcribe here. OmniVoice
  // transcript QA is queued after the section is stored. Silence is
  // already retried inside synthesizeSection. Duration and truncation get
  // one more take.
  const skipTranscript =
    isKokoroCpuProvider(args.provider.id) ||
    args.clonePin === "omnivoice";
  if (skipTranscript) {
    const modalClone = args.clonePin === "omnivoice";
    const settled = await settleTakeWithoutTranscript({
      jobId: args.jobId,
      index: args.index,
      sourceText: args.sectionText,
      first: {
        audio: first.audio,
        contentType: first.contentType,
        premastered: Boolean(first.mastered),
        cacheable: first.cacheKey != null,
        ...(first.durationHintSeconds && first.durationHintSeconds > 0
          ? { durationSec: first.durationHintSeconds }
          : {}),
      },
      rate,
      why: isKokoroCpuProvider(args.provider.id)
        ? "kokoro"
        : "omnivoice",
      truncated: (durationSec) => {
        if (!modalClone || durationSec == null || !(durationSec > 0)) return false;
        return cloneTakeIsTruncated({
          text: args.sectionText,
          durationSeconds: durationSec,
        }).truncated;
      },
      // A long OmniVoice take is the model's own silence. Speaking it
      // again returns the same length and spends another GPU call.
      synthesize: async () => {
        const again = await synthesizeSection({
          ...args,
          useCache: false,
          maxAttempts: 1,
          frozen: undefined,
        });
        return again.ok
          ? {
              audio: again.audio,
              contentType: again.contentType,
              premastered: Boolean(again.mastered),
              cacheable: again.cacheKey != null,
              ...(again.durationHintSeconds && again.durationHintSeconds > 0
                ? { durationSec: again.durationHintSeconds }
                : {}),
            }
          : null;
      },
    });
    if (
      settled.audio !== first.audio &&
      first.cacheKey &&
      (args.clonePin !== "omnivoice" || settled.cacheable === true)
    ) {
      await rewriteSectionCacheTake({
        key: first.cacheKey,
        extension: extensionForContentType(settled.contentType),
        audio: settled.audio,
        contentType: settled.contentType,
        premastered: settled.premastered === true,
      });
    }
    const kept =
      settled.audio === first.audio
        ? first
        : {
            ...first,
            mastered: settled.premastered === true ? settled.audio : undefined,
          };
    return {
      ...kept,
      audio: settled.audio,
      contentType: settled.contentType,
      extension: extensionForContentType(settled.contentType),
      durationHintSeconds: settled.durationSec ?? first.durationHintSeconds,
      cacheKey:
        args.clonePin === "omnivoice" && settled.cacheable !== true
          ? undefined
          : kept.cacheKey,
    };
  }
  let settled: Awaited<ReturnType<typeof settleSectionTake>>;
  try {
    settled = await settleSectionTake({
      jobId: args.jobId,
      index: args.index,
      sourceText: args.sectionText,
      first: {
        audio: first.audio,
        contentType: first.contentType,
        durationSec: usableSectionDuration(first.durationHintSeconds),
        premastered: Boolean(first.mastered),
      },
      rate,
      regenerationBudgetMs: qaRegenerationBudgetMs(sectionAttemptBudgetMs(args.provider.id, args.sectionText)),
      synthesize: async (text, remainingMs) => {
        const again = await synthesizeSection({
          ...args,
          sectionText: text,
          frozen: undefined,
          useCache: false,
          maxAttempts: 1,
          deadlineMs: Date.now() + remainingMs,
        });
        return again.ok
          ? {
              audio: again.audio,
              contentType: again.contentType,
              durationSec: usableSectionDuration(again.durationHintSeconds),
              premastered: Boolean(again.mastered),
            }
          : null;
      },
    });
  } catch (err) {
    if (err instanceof CpuSaturatedError) {
      return { ...first, qaDeferred: true };
    }
    throw err;
  }
  if (settled.audio !== first.audio && first.cacheKey) {
    await rewriteSectionCacheTake({
      key: first.cacheKey,
      extension: extensionForContentType(settled.contentType),
      audio: settled.audio,
      contentType: settled.contentType,
      premastered: settled.premastered === true,
    });
  }
  const kept =
    settled.audio === first.audio
      ? first
      : {
          ...first,
          mastered: settled.premastered === true ? settled.audio : undefined,
        };
  return {
    ...kept,
    audio: settled.audio,
    contentType: settled.contentType,
    extension: extensionForContentType(settled.contentType),
    durationHintSeconds: settled.durationSec ?? first.durationHintSeconds,
  };
}

async function synthesizeSection(args: {
  jobId: string;
  index: number;
  sectionText: string;
  previousSectionText?: string;
  performanceMarks?: readonly PerformanceMark[];
  frozen?: FrozenSection;
  provider: ReturnType<typeof resolveStockAdapter>;
  voiceId: string;
  catalog: Awaited<ReturnType<typeof getCatalogVoice>>;
  modelSlug?: string;
  ttsOptions: TtsOptions;
  openingAudio?: Buffer;
  openingPremastered?: boolean;
  /** Engine this book is pinned to, when it has a clone voice. */
  clonePin?: CloneProviderChoice | null;
  useCache?: boolean;
  maxAttempts?: number;
  deadlineMs?: number;
  /** Measured pace the OmniVoice wave used for this book's pace. */
  omnivoiceReferencePace?: number | null;
  /** Speak this section on the local opener only. A miss is not a retry. */
  localOpenerOnly?: boolean;
  /** Speak this section on the Kokoro L4 only. A miss falls back to CPU. */
  kokoroGpuOnly?: boolean;
  /**
   * True when CPU cannot serve this voice and the book must stay on the
   * L4 (`gpuRequired` in the tick). Such an attempt keeps the
   * cold-restore budget while unconfirmed and the normal section clock
   * once confirmed, instead of the tight hedge clock that only applies
   * when CPU can serve the voice.
   */
  kokoroGpuRequired?: boolean;
  /**
   * True until this tick has stored an L4 take. The first attempt then
   * keeps the cold-restore budget instead of the short section clock.
   */
  kokoroGpuColdRestore?: boolean;
  /** Job cancel/drain signal. */
  abortSignal?: AbortSignal;
  /** Explicit Studio speed. Studio is clamped to 0.75–1.5, then Drew is clamped to 0.75–1.0. Default Drew stays 1.0. */
  studioSpeed?: number | null;
  pronunciationEntries?: readonly PronunciationEntry[];
  dictSuffix?: string;
  studioAssignment?: StudioAssignment | null;
  studioOverride?: JobSectionOverride | null;
  defaultVoiceId?: string | null;
  userId?: string | null;
}): Promise<SynthesisFailure | SynthesisSuccess> {
  const { resolveStylePrompt } = await import("@/lib/tts/resolve-style-prompt");
  const {
    geminiDirectedInput,
    modelSupportsAccentVariants,
    modelSupportsStyleInstructions,
  } = await import("@/lib/tts/accent-prompt");

  const { catalog, modelSlug, ttsOptions, sectionText } = args;
  const modelId = modelSlug || catalog?.model || "";
  const accent =
    catalog?.accentHint ||
    (catalog as { accent?: string } | undefined)?.accent ||
    undefined;
  const supportsDirection = modelSupportsAccentVariants(modelId);
  const supportsStyle = modelSupportsStyleInstructions(modelId);

  let lastError = "TTS failed";

  const spokenBase =
    args.clonePin === "omnivoice"
      ? omnivoiceSpokenSection(args.frozen?.text ?? sectionText)
      : narrationScriptForSynthesis(sectionText, args.provider.id, {
          deliveryPrefix: args.ttsOptions.deliveryPrefix === true,
          pauseStyle:
            args.ttsOptions.pauseStyle === "sparse" ? "sparse" : "normal",
          // A QA split is a sentence from the source, not the next section.
          previousText: args.frozen ? args.previousSectionText : undefined,
          performanceMarks: args.performanceMarks,
        });
  const synthText = applyPronunciationDictionary(
    spokenBase,
    args.pronunciationEntries ?? []
  );

  const mixedCastSuffix =
    args.frozen && args.studioAssignment
      ? studioCastCacheSuffix({
          text: args.frozen.text || sectionText,
          section: args.frozen,
          override: args.studioOverride,
          assignment: args.studioAssignment,
          defaultVoiceId: args.defaultVoiceId ?? args.catalog?.id ?? null,
        })
      : "";
  const dictSuffix = `${args.dictSuffix ?? ""}${mixedCastSuffix}`;

  if (mixedCastSuffix && args.frozen && args.studioAssignment) {
    const cacheEnabled =
      args.useCache !== false &&
      process.env.TTS_SECTION_CACHE !== "0" &&
      !(process.env.VITEST && process.env.TTS_SECTION_CACHE !== "1");
    const mixedSpeed =
      typeof args.studioSpeed === "number" && Number.isFinite(args.studioSpeed)
        ? Math.min(1.5, Math.max(0.75, args.studioSpeed))
        : undefined;
    const mixedKey =
      args.clonePin === "omnivoice"
        ? omnivoiceTakehomeSectionCacheKey({
            text: synthText,
            voiceId: args.voiceId,
            model: modelId,
            index: args.index,
            attempt: 0,
            narrationSpeed: ttsOptions.narrationSpeed,
            referencePace: args.omnivoiceReferencePace,
            catalogVoiceId: args.catalog?.id,
            pauseStyle: ttsOptions.pauseStyle,
            dictSuffix,
          })
        : takehomeSectionCacheKey({
            text: args.frozen.text || sectionText,
            voiceId: args.voiceId,
            model: modelId,
            index: args.index,
            attempt: 0,
            speed: mixedSpeed,
            providerId: args.provider.id,
            catalogVoiceId: args.catalog?.id,
            clonePin: args.clonePin,
            dictSuffix,
          });
    if (cacheEnabled) {
      const cachedMp3 = await readSectionCache(mixedKey, "mp3");
      if (cachedMp3 && !isEmptyOrSilentAudio(cachedMp3)) {
        return {
          ok: true,
          audio: cachedMp3,
          contentType: "audio/mpeg",
          extension: "mp3",
          fromCache: true,
        };
      }
      const cachedWav = await readSectionCache(mixedKey, "wav");
      if (cachedWav && !isEmptyOrSilentAudio(cachedWav)) {
        return {
          ok: true,
          audio: cachedWav,
          contentType: "audio/wav",
          extension: "wav",
          fromCache: true,
        };
      }
    }
    try {
      const mixed = await synthesizeMultiVoiceSection({
        userId: args.userId ?? null,
        text: args.frozen.text || sectionText,
        section: args.frozen,
        override: args.studioOverride,
        assignment: args.studioAssignment,
        defaultVoiceId: args.defaultVoiceId ?? args.catalog?.id ?? null,
        pronunciationEntries: args.pronunciationEntries,
        speed: args.studioSpeed,
        abortSignal: args.abortSignal,
      });
      if (mixed) {
        if (cacheEnabled) {
          await writeSectionCache(
            mixedKey,
            mixed.extension,
            mixed.audio,
            mixed.contentType
          );
        }
        return {
          ok: true,
          audio: mixed.audio,
          contentType: mixed.contentType,
          extension: mixed.extension,
        };
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : "Dialogue casting failed";
      return { ok: false, error: lastError };
    }
  }

  // The tight hedge clock applies only when CPU can serve the voice
  // (`kokoroGpuRequired` false), so a stalled GPU attempt fails over
  // instead of holding its section — and the playhead — for 95 s or
  // more. A `gpuRequired` attempt keeps the cold-restore budget while
  // unconfirmed and the normal section clock once confirmed, matching
  // the pool-side lifecycle budget's `!gpuRequired` gate.
  const attemptBudgetMs = () =>
    kokoroGpuAttemptBudgetMs({
      text: synthText,
      providerId: args.provider.id,
      kokoroGpuOnly: args.kokoroGpuOnly,
      kokoroGpuRequired: args.kokoroGpuRequired,
      kokoroGpuColdRestore: args.kokoroGpuColdRestore,
      deadlineMs: args.deadlineMs,
    });
  const maxAttempts =
    args.localOpenerOnly || args.kokoroGpuOnly
      ? 1
      : (args.maxAttempts ?? SECTION_ATTEMPTS);
  const kokoroBusyStartedAt = Date.now();
  let kokoroBusyAttempt = 0;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (args.deadlineMs != null && Date.now() >= args.deadlineMs) break;
    if (attempt > 0) {
      // A rejected request will be rejected again; only retry transient faults.
      if (/40[0134]|invalid|bad request/i.test(lastError)) break;
      const nextBudget = attemptBudgetMs();
      const gap = coverLeaseUntil(
        args.jobId,
        Date.now() + RETRY_BACKOFF_MS * attempt + nextBudget
      );
      try {
        if (RETRY_BACKOFF_MS > 0) {
          await new Promise((r) => setTimeout(r, RETRY_BACKOFF_MS * attempt));
        }
      } finally {
        gap.end();
      }
    }

    // Retries fall back to undirected text — aggressive steering is a known
    // trigger for empty Gemini audio. Silent takes stay at Fish `normal`.
    const useDirection = supportsDirection && attempt === 0;
    // Paradee takes speed in its own 1.0-native units, not Fish prosody.
    // Kokoro voices keep their own pace. Drew's container multiplies the
    // app speed by 0.88 once, so 1.0 here is Drew's natural pace.
    const speed = takehomeSynthSpeed({
      clonePin: args.clonePin ?? null,
      providerId: args.provider.id,
      narrationSpeed: ttsOptions.narrationSpeed,
      studioSpeed: args.studioSpeed,
      omnivoiceReferencePace: args.omnivoiceReferencePace,
    });
    const cacheSource =
      args.clonePin === "omnivoice"
        ? synthText
        : args.provider.id === "fish"
          ? fishSectionCacheText(args.frozen?.text ?? sectionText, synthText)
          : (args.frozen?.text ?? sectionText);
    const cacheKey =
      args.clonePin === "omnivoice"
        ? omnivoiceTakehomeSectionCacheKey({
            text: synthText,
            voiceId: args.voiceId,
            model: modelId,
            index: args.index,
            attempt,
            narrationSpeed: ttsOptions.narrationSpeed,
            referencePace: args.omnivoiceReferencePace,
            catalogVoiceId: args.catalog?.id,
            pauseStyle: ttsOptions.pauseStyle,
            dictSuffix,
          })
        : takehomeSectionCacheKey({
            text: cacheSource,
            voiceId: args.voiceId,
            model: modelId,
            index: args.index,
            attempt,
            speed,
            providerId: args.provider.id,
            catalogVoiceId: args.catalog?.id,
            clonePin: args.clonePin,
            dictSuffix,
          });
    const cacheEnabled =
      args.useCache !== false &&
      process.env.TTS_SECTION_CACHE !== "0" &&
      !(process.env.VITEST && process.env.TTS_SECTION_CACHE !== "1");

    try {
      // Use the fresh opening take exactly like a cache hit, with the same
      // silence check and downstream duration/truncation checks. Retries
      // using useCache:false must render a different take.
      const opening =
        args.clonePin === "omnivoice" && args.index === 0 && cacheEnabled && attempt === 0
          ? args.openingAudio
          : undefined;

      const cached = opening ?? (cacheEnabled ? await readSectionCache(cacheKey, "mp3") : null);
      if (cached && !isEmptyOrSilentAudio(cached)) {
        const premastered =
          args.clonePin === "omnivoice" &&
          (args.openingPremastered === true ||
            (cacheEnabled && (await sectionCacheIsPremastered(cacheKey))));
        return {
          ok: true,
          audio: cached,
          contentType: "audio/mpeg",
          extension: "mp3",
          ...(premastered ? { mastered: cached } : {}),
          fromCache: opening == null,
        };
      }
      if (cacheEnabled && isKokoroCpuProvider(args.provider.id)) {
        const cachedWav = await readSectionCache(cacheKey, "wav");
        if (cachedWav && !isEmptyOrSilentAudio(cachedWav)) {
          return {
            ok: true,
            audio: cachedWav,
            contentType: "audio/wav",
            extension: "wav",
            fromCache: true,
          };
        }
      }

      // Per provider. Fish at 10 chars/s plus 60s covers a 9,200-character
      // section (real jobs run near 37 chars/s). Edge uses its stream cap.
      // The signal is created inside the closure, after withFishSlot
      // acquires the account slot, so queue time is not on the clock.
      const budgetMs = attemptBudgetMs();
      const queuedMs =
        args.provider.id === "fish"
          ? Math.max(budgetMs, fishAttemptBudgetMs(FISH_HARD_MAX_CHARS))
          : budgetMs;
      const cover = coverLeaseUntil(args.jobId, Math.min(Date.now() + queuedMs, args.deadlineMs ?? Infinity));
      try {
        const synthesize = () => {
          const remainingMs = args.deadlineMs == null ? budgetMs : Math.min(budgetMs, args.deadlineMs - Date.now());
          if (remainingMs <= 0) throw new Error("qa regeneration budget");
          // Only the required cold-restore path (CPU cannot serve the
          // voice, still unconfirmed) is not aborted by this clock:
          // Modal keeps a queued input after the client disconnects, and
          // a later POST renders the same section again, so there the
          // open request stays joinable for the next tick. Every other
          // L4 attempt is aborted at its attempt budget: the tight hedge
          // clock when CPU can serve the voice (fail over instead of
          // stalling playback), the normal section clock for a confirmed
          // `gpuRequired` attempt, which has no fallback to fail over to.
          const timeoutSignal =
            args.kokoroGpuOnly &&
            args.kokoroGpuRequired &&
            args.kokoroGpuColdRestore
              ? undefined
              : AbortSignal.timeout(remainingMs);
          const signal = args.abortSignal
            ? timeoutSignal
              ? AbortSignal.any([timeoutSignal, args.abortSignal])
              : args.abortSignal
            : timeoutSignal;
          cover.until(Date.now() + remainingMs);
          const spoken = useDirection
            ? geminiDirectedInput(synthText, accent)
            : synthText;
          if (args.kokoroGpuOnly) {
            return synthesizeKokoroGpu({
              text: spoken,
              providerId: args.provider.id,
              speed,
              jobId: args.jobId,
              sectionIndex: args.index,
              signal,
            });
          }
          if (args.localOpenerOnly) {
            return synthesizeKokoroLocalOpener(
              {
                text: spoken,
                voiceId: args.voiceId,
                catalogVoiceId: catalog?.id,
                jobId: args.jobId,
                sectionIndex: args.index,
                language: catalog?.locale,
                model: modelSlug,
                latency: takehomeCacheLatency(args.index, attempt),
                chunkLength: TAKEHOME_FISH_CHUNK_LENGTH,
                speed,
                signal,
              },
              args.provider.id
            );
          }
          return args.provider.synthesize({
            text: spoken,
            voiceId: args.voiceId,
            catalogVoiceId: catalog?.id,
            jobId: args.jobId,
            sectionIndex: args.index,
            language: catalog?.locale,
            model: modelSlug,
            latency: takehomeCacheLatency(args.index, attempt),
            chunkLength: TAKEHOME_FISH_CHUNK_LENGTH,
            speed,
            signal,
            pauseStyle: ttsOptions.pauseStyle,
            // Once the engine is pinned, a failure must be visible instead of
            // silently switching narrator. `seedEpoch` makes a retry a
            // different take, so a duplicate attempt is not billed twice for
            // identical audio.
            cloneProviderPin: args.clonePin ?? null,
            allowFallback: !args.clonePin,
            seedEpoch: attempt,
            stylePrompt:
              supportsDirection || !supportsStyle || attempt > 0
                ? undefined
                : resolveStylePrompt({
                    catalogStylePrompt: catalog?.stylePrompt,
                    ttsOptionsStylePrompt: ttsOptions.stylePrompt,
                    locale: catalog?.locale,
                  }),
          });
        };
        // Fish account calls share the account slot. A pinned Modal section
        // does not: that HTTP is a clone lane, and taking a Fish permit for
        // it would block a Fish book without capping the GPU. The lane
        // dispatcher holds the Modal permit. This fallback does not.
        const result =
          args.provider.id === "fish" &&
          args.clonePin !== "modal" &&
          args.clonePin !== "omnivoice"
            ? await withFishSlot(synthesize)
            : await synthesize();

        if (isEmptyOrSilentAudio(result.audio)) {
          lastError = "provider returned silent audio";
          console.warn(
            `[Job ${args.jobId}] section ${args.index} attempt ${attempt + 1}: silent audio`
          );
          continue;
        }

        const extension = extensionForContentType(result.contentType);
        // A hedge loser aborted by the winner must not store its take:
        // the winner already published this section. Skipping the cache
        // write also keeps a late loser from overwriting the winner's
        // cached audio under the same key.
        if (cacheEnabled && !args.abortSignal?.aborted) {
          if (args.clonePin === "omnivoice") {
            if (result.cacheable === true) {
              await rewriteSectionCacheTake({
                key: cacheKey,
                extension,
                audio: result.audio,
                contentType: result.contentType,
                premastered: Boolean(result.mastered),
              });
            }
          } else if (isKokoroCpuProvider(args.provider.id)) {
            // Same as the OmniVoice opening: the reusable copy must not hold
            // section publish. A failed upload is logged and the next miss
            // speaks again.
            deferWrite(
              "kokoro section cache",
              writeSectionCache(
                cacheKey,
                extension,
                result.audio,
                result.contentType
              )
            );
          } else {
            await writeSectionCache(
              cacheKey,
              extension,
              result.audio,
              result.contentType
            );
          }
        }

        return {
          ok: true,
          audio: result.audio,
          contentType: result.contentType,
          extension,
          durationHintSeconds: result.durationHintSeconds,
          cacheKey:
            args.clonePin === "omnivoice" && result.cacheable !== true
              ? undefined
              : cacheKey,
          ...(result.mastered ? { mastered: result.mastered } : {}),
        };
      } catch (err) {
        if (args.localOpenerOnly) {
          lastError = err instanceof Error ? err.message : String(err);
          console.info(
            `[Job ${args.jobId}] section ${args.index} local opener missed — ${lastError}`
          );
          return { ok: false, error: lastError, localOpenerMiss: true };
        }
        if (args.kokoroGpuOnly) {
          lastError = err instanceof Error ? err.message : String(err);
          return { ok: false, error: lastError, kokoroGpuMiss: true };
        }
        if (err instanceof ProviderSlotBusyError) throw err;
        if (isKokoroBusyError(err)) {
          noteKokoroBusy();
          lastError = err instanceof Error ? err.message : String(err);
          const again = await waitKokoroBusyRetry({
            attempt: kokoroBusyAttempt,
            startedAt: kokoroBusyStartedAt,
            signal: args.abortSignal,
          });
          kokoroBusyAttempt += 1;
          if (again) {
            attempt -= 1;
            continue;
          }
          console.warn(
            `[Job ${args.jobId}] section ${args.index} Kokoro 429 — holding without spending an attempt`
          );
          return {
            ok: false,
            error: lastError,
            held: true,
            queued: true,
            holdSec: KOKORO_BUSY_HOLD_SEC,
          };
        }
        const spared = refusalWithoutAttempt(err, args.jobId, args.index);
        if (spared) return spared;
        if (err instanceof FishRateLimitError) {
          lastError = err.message;
          console.warn(
            `[Job ${args.jobId}] section ${args.index} 429 — waiting ${err.retryAfterMs}ms`
          );
          cover.until(Date.now() + err.retryAfterMs + budgetMs);
          await new Promise((r) => setTimeout(r, err.retryAfterMs));
          continue;
        }
        if (err instanceof ModalWorkspaceDisabledError) {
          throw err;
        }
        if (err instanceof ModalCloneReferenceError) {
          // A bad sample or empty transcript will fail the same way forever.
          lastError = err.message;
          console.error(
            `[Job ${args.jobId}] section ${args.index} unusable clone reference: ${lastError}`
          );
          return { ok: false, error: lastError, fatal: true };
        }
        if (err instanceof OmniVoiceBusyError) {
          return { ok: false, error: err.message, held: true, queued: true, holdSec: 30 };
        }
        if (err instanceof OmniVoiceColdError) {
          if (err.timedOut) {
            console.warn(`[Job ${args.jobId}] OmniVoice timed out — ${err.message}`);
            return {
              ok: false,
              error: err.message,
              held: true,
              queued: true,
              holdSec: omnivoiceTimeoutHoldSec(),
            };
          }
          return { ok: false, error: err.message, cold: true, queued: true };
        }
        if (err instanceof OmniVoiceProviderError) {
          lastError = err.message;
          console.error(
            `[Job ${args.jobId}] section ${args.index} OmniVoice fault: ${lastError}`
          );
          return { ok: false, error: lastError, providerFault: true };
        }
        lastError = err instanceof Error ? err.message : String(err);
        if (
          isUpstreamThrottle(lastError) &&
          isEdgeOrGoogleProvider(args.provider.id)
        ) {
          const next = noteEdgeGoogleThrottle();
          console.warn(
            `[Job ${args.jobId}] section ${args.index} throttled — in flight ${next}`
          );
        }
        console.error(
          `[Job ${args.jobId}] section ${args.index} attempt ${attempt + 1} failed:`,
          lastError
        );
      } finally {
        cover.end();
      }
    } catch (err) {
      if (err instanceof ProviderSlotBusyError) throw err;
      if (args.kokoroGpuOnly) {
        lastError = err instanceof Error ? err.message : String(err);
        return { ok: false, error: lastError, kokoroGpuMiss: true };
      }
      if (isKokoroBusyError(err)) {
        noteKokoroBusy();
        lastError = err instanceof Error ? err.message : String(err);
        const again = await waitKokoroBusyRetry({
          attempt: kokoroBusyAttempt,
          startedAt: kokoroBusyStartedAt,
          signal: args.abortSignal,
        });
        kokoroBusyAttempt += 1;
        if (again) {
          attempt -= 1;
          continue;
        }
        console.warn(
          `[Job ${args.jobId}] section ${args.index} Kokoro 429 — holding without spending an attempt`
        );
        return {
          ok: false,
          error: lastError,
          held: true,
          queued: true,
          holdSec: KOKORO_BUSY_HOLD_SEC,
        };
      }
      const spared = refusalWithoutAttempt(err, args.jobId, args.index);
      if (spared) return spared;
      lastError = err instanceof Error ? err.message : String(err);
      if (args.localOpenerOnly) {
        console.info(
          `[Job ${args.jobId}] section ${args.index} local opener missed — ${lastError}`
        );
        return { ok: false, error: lastError, localOpenerMiss: true };
      }
      console.error(
        `[Job ${args.jobId}] section ${args.index} attempt ${attempt + 1} failed:`,
        lastError
      );
    }
  }

  if (args.localOpenerOnly) {
    return { ok: false, error: lastError, localOpenerMiss: true };
  }
  if (args.kokoroGpuOnly) {
    return { ok: false, error: lastError, kokoroGpuMiss: true };
  }
  return { ok: false, error: lastError };
}

/** First Kokoro hold starts the fault clock. A later hold keeps that time. */
async function noteKokoroFaultClock(job: StockJobRow, lease: string): Promise<number> {
  const existing = Number(job.clone_wait_started_at ?? 0);
  if (existing > 0) return existing;
  const nowSec = Math.floor(Date.now() / 1000);
  await execute(
    `UPDATE jobs SET clone_wait_started_at = COALESCE(clone_wait_started_at, ?),
       updated_at = unixepoch()
     WHERE id = ? AND processing_lease_token = ?`,
    [nowSec, job.id, lease]
  );
  job.clone_wait_started_at = nowSec;
  return nowSec;
}

/**
 * A runtime mismatch and an already-in-flight refusal are not section
 * failures. Retrying them in this loop would spend the attempt budget on
 * a deploy fault or on a call that is still running.
 */
function refusalWithoutAttempt(
  err: unknown,
  jobId: string,
  index: number
): SynthesisFailure | null {
  if (err instanceof RemoteCallRefused && err.code === "in_flight") {
    console.warn(
      `[Job ${jobId}] section ${index} remote call already in flight; attempt not spent`
    );
    return { ok: false, error: err.message, held: true };
  }
  const message = err instanceof Error ? err.message : String(err);
  if (!isKokoroRuntimeMismatch(message)) return null;
  console.error(
    `[Job ${jobId}] section ${index} Kokoro runtime mismatch (deploy fault, attempt not spent): ${message}`
  );
  return {
    ok: false,
    error: message,
    held: true,
    deployFault: true,
    holdSec: KOKORO_RUNTIME_MISMATCH_HOLD_SEC,
  };
}

function extensionForContentType(contentType: string): string {
  if (contentType.includes("wav")) return "wav";
  if (contentType.includes("ogg")) return "ogg";
  if (contentType.includes("pcm") || contentType.includes("l16")) return "pcm";
  return "mp3";
}

/**
 * Run ticks until the job is done or the invocation's budget runs out.
 * Never HTTP self-calls `/process` — that produced Vercel 508 loops.
 * The VM worker uses {@link runTakehomeUntilSettled} with a
 * multi-minute budget.
 *
 * `changed` says whether the row may have moved, so a poller knows if its
 * copy is stale. A tick that only found another worker holding the lease
 * leaves the row as it was.
 */
export async function runTakehomeWave(
  jobId: string,
  budgetMs = Number(process.env.TTS_WORKER_WAVE_BUDGET_MS || "240000"),
  signal?: AbortSignal
): Promise<{
  deferred: boolean;
  changed: boolean;
  yieldSlot?: boolean;
  claimMiss?: TakehomeClaimMiss;
  abandoned?: boolean;
}> {
  const deadline = Date.now() + budgetMs;
  const maxTicks = Number(process.env.TTS_MAX_TICKS_PER_WAVE || "40");
  // Tight budgets synthesize one section at a time so the caller can respond.
  const sectionsPerTick = budgetMs <= 60_000 ? 1 : undefined;
  let ticks = 0;

  console.log(`[Job ${jobId}] take-home wave starting (budget=${budgetMs}ms)`);

  while (ticks < maxTicks && Date.now() < deadline) {
    if (signal?.aborted) {
      return { deferred: false, changed: false, abandoned: true };
    }
    ticks += 1;
    try {
      const result = await processTakehomeTick(jobId, {
        deadlineMs: deadline,
        sectionsPerTick,
        signal,
      });
      if (result.abandoned || signal?.aborted) {
        return { deferred: false, changed: false, abandoned: true };
      }
      const step = takehomeWaveAfterTick(result);
      if (step === "yield") {
        console.log(
          `[Job ${jobId}] yielding the slot while cpu or provider capacity is busy`
        );
        return { deferred: false, changed: true, yieldSlot: true };
      }
      if (step === "defer") {
        // Includes a book parked on its own backoff. That wait is
        // `sched_not_before` on the row, so another process does not claim
        // it and post the same sections while the handler is still rendering.
        console.log(`[Job ${jobId}] deferred until a later wave`);
        return { deferred: true, changed: true };
      }
      if (step === "again") {
        console.log(
          `[Job ${jobId}] requeued after the lease moved; claiming again`
        );
        continue;
      }
      if (step === "stop") {
        const claimMiss = result.claimMiss ?? "held";
        console.log(claimMissLog(jobId, claimMiss));
        return { deferred: false, changed: false, claimMiss };
      }
      if (result.done) {
        console.log(`[Job ${jobId}] finished after ${ticks} tick(s)`);
        return { deferred: false, changed: true };
      }
      console.log(
        `[Job ${jobId}] tick ${ticks}: next=${result.nextIndex}/${result.total}`
      );
    } catch (err) {
      console.error(`[Job ${jobId}] tick ${ticks} failed:`, err);
      return { deferred: false, changed: false };
    }
  }

  console.warn(
    `[Job ${jobId}] wave paused after ${ticks} tick(s) with work remaining`
  );
  return { deferred: false, changed: ticks > 0 };
}

/**
 * Another take-home that can actually run. A `waiting` job counts when its
 * upload is already `ready` or `failed` — the default create-while-reading
 * path stays `waiting` until a worker claims it, and this run holds the
 * only slot. A file that is still being read does not take the turn.
 * `listDrainableTakehomeJobs` and `claimTakehomeLease` already include
 * `waiting`, so the next drain picks that book up.
 */
const OTHER_RUNNABLE_TAKEHOME_SQL = `deleted_at IS NULL
       AND job_kind = 'takehome'
       AND id != ?
       AND (
         status = 'queued'
         OR (
           status = 'processing'
           AND lease_expires_at IS NOT NULL
           AND lease_expires_at <= unixepoch()
         )
         OR (
           status = 'waiting'
           AND EXISTS (
             SELECT 1 FROM uploads u
             WHERE u.storage_path = jobs.pdf_storage_path
               AND u.status IN ('ready', 'failed')
           )
         )
       )`;

async function hasOtherRunnableTakehome(jobId: string): Promise<boolean> {
  const row = await queryOne<{ id: string }>(
    `SELECT id FROM jobs WHERE ${OTHER_RUNNABLE_TAKEHOME_SQL} LIMIT 1`,
    [jobId]
  );
  return Boolean(row);
}

/**
 * The one book this GPU is sharing with. Admission already chose the id.
 * Playback uses the contiguous ready prefix, so a call stays inside the
 * audio that listener has not played yet.
 */
/**
 * Wall time left at the player's fastest rate: delivered audio / 2,
 * minus elapsed wall. `first_section_at` is unix seconds. Elapsed time
 * past that wall is zero — a seek ahead of what is ready does not inflate
 * the buffer, and it is not subtracted from the audio before the division.
 */
export function listenerBufferMs(
  sections: string[] | null,
  segments: JobSegment[],
  firstSectionAt: number | null | undefined,
  nowMs: number
): { started: boolean; bufferedMs: number } {
  if (firstSectionAt == null || !Number.isFinite(firstSectionAt) || firstSectionAt <= 0) {
    return { started: false, bufferedMs: 0 };
  }
  const byIndex = new Map(segments.map((segment) => [segment.index, segment]));
  const limit = sections ? sections.length : segments.length;
  let delivered = 0;
  for (let index = 0; index < limit; index += 1) {
    const segment = byIndex.get(index);
    if (!segment || segment.status !== "ready") {
      // A failed section is a hole the listener is already sitting on.
      // Audio before it is not time the next call can spend, or the
      // sections after the hole are never attempted and the book stays
      // queued instead of being marked incomplete.
      if (segment?.status === "failed") {
        return { started: true, bufferedMs: 0 };
      }
      break;
    }
    if (segment.durationSeconds && segment.durationSeconds > 0) {
      delivered += segment.durationSeconds * 1000;
      continue;
    }
    const text = sections?.[index];
    if (text) {
      delivered += cloneAudioMs(text.length);
      continue;
    }
    break;
  }
  const elapsed = Math.max(0, nowMs - firstSectionAt * 1000);
  const wallLeft = clonePlanningBufferMs(delivered) - elapsed;
  return { started: true, bufferedMs: Math.max(0, wallLeft) };
}

/**
 * VM host: keep waving until the job settles. Long budget
 * (minutes), not the poll-nudge cap. Stops on ready / failed / cancelled
 * / lease loss. After each wave, if someone else is queued, the lease is
 * already back on `queued` (the tick releases it) and this run returns so
 * the drain can pick the oldest runnable job, including one still marked
 * `waiting` whose file is already read or failed. A book that is only
 * waiting on CPU returns `yielded` so another book can use the slot.
 * Local ffmpeg stays one slot unless `WORKER_LOCAL_MULTIBOOK=1`.
 */
export async function runTakehomeUntilSettled(
  jobId: string,
  budgetMs = DEFAULT_VM_WAVE_BUDGET_MS,
  signal?: AbortSignal
): Promise<{ status: string }> {
  const maxWaves = Number(process.env.TTS_MAX_WAVES_PER_RUN || "80");
  for (let n = 0; n < maxWaves; n++) {
    if (signal?.aborted) return { status: "abandoned" };
    const job = await queryOne<{ status: string }>(
      `SELECT status FROM jobs WHERE id = ? AND deleted_at IS NULL`,
      [jobId]
    );
    if (!job) return { status: "missing" };
    if (
      job.status === "ready" ||
      job.status === "failed" ||
      job.status === "cancelled"
    ) {
      return { status: job.status };
    }

    try {
      const outcome = await runTakehomeWave(jobId, budgetMs, signal);
      if (outcome.abandoned || signal?.aborted) return { status: "abandoned" };
      // The book's text is not extracted yet. Hot-looping waves here would
      // hammer the row for nothing — hand it back to the drain cadence.
      if (outcome.deferred) return { status: "deferred" };
      // CPU or a provider cap is busy. The lease is already released and
      // the book is not eligible again until sched_not_before, so the
      // drain can run someone else on this slot.
      if (outcome.yieldSlot) return { status: "yielded" };
      // One owner. A held lease, a full inflight cap, or a future
      // sched_not_before is not a reason to claim again in this loop.
      // The drain backs off and retries when the row is eligible.
      if (outcome.claimMiss) return { status: "busy" };
    } catch (err) {
      if (err instanceof LeaseLostError) {
        return { status: "lease_lost" };
      }
      throw err;
    }

    const after = await queryOne<{ status: string }>(
      `SELECT status FROM jobs WHERE id = ? AND deleted_at IS NULL`,
      [jobId]
    );
    if (!after) return { status: "missing" };
    if (
      after.status === "ready" ||
      after.status === "failed" ||
      after.status === "cancelled"
    ) {
      return { status: after.status };
    }

    if (!takehomeMayOverlap() && (await hasOtherRunnableTakehome(jobId))) {
      await releaseHeldTakehomeIfAny(jobId);
      console.log(
        `[Job ${jobId}] yielding after wave ${n + 1} so another take-home can run`
      );
      return { status: "yielded" };
    }
  }

  return { status: "queued" };
}

/** The tick normally clears the token. This covers a wave that still holds it. */
async function releaseHeldTakehomeIfAny(jobId: string): Promise<void> {
  const token = inFlightTakehomeLeases.get(jobId);
  if (!token) return;
  await releaseLease(jobId, token, { status: "queued" });
  dropInFlightTakehomeLease(jobId, token);
}

/**
 * Return jobs whose worker died mid-flight (lease expired without a heartbeat)
 * to the queue. Cheap enough for UI poll paths to call.
 */
export async function releaseExpiredTakehomeLeases(): Promise<number> {
  try {
    await requeueExpiredCpuTasks().catch((err) => {
      console.error("[cpu] expired task sweep failed:", err);
    });
    // Safe to retry: a committed sweep no longer matches `status = 'processing'`.
    const result = await withTransientDbRetry(() =>
      execute(
        `UPDATE jobs SET status = 'queued', processing_lease_token = NULL,
         lease_expires_at = NULL, processing_started_at = NULL,
         updated_at = unixepoch()
       WHERE deleted_at IS NULL
         AND job_kind = 'takehome'
         AND status = 'processing'
         AND lease_expires_at IS NOT NULL
         AND lease_expires_at <= unixepoch()`
      )
    );
    const n = result.rowsAffected;
    if (n > 0) {
      console.log(`[leases] returned ${n} abandoned job(s) to the queue`);
    }
    return n;
  } catch (err) {
    console.error("[leases] release failed:", err);
    return 0;
  }
}

/** Take-home jobs waiting for a worker, oldest first. */
export async function listQueuedTakehomeJobs(limit = 3): Promise<string[]> {
  const claim = takehomeClaimSql(takehomeInflightCap());
  const rows = await query<{ id: string }>(
    `SELECT id FROM jobs
     WHERE deleted_at IS NULL
       AND job_kind = 'takehome'
       AND status IN ('queued', 'waiting')${claim.filter}${claim.order}
     LIMIT ?`,
    [...claim.args, limit]
  );
  return rows.map((r) => r.id);
}

/**
 * VM drain: queued take-homes, jobs parked `waiting` for extract, and
 * processing rows whose lease expired. Deduped by job id.
 */
export async function listDrainableTakehomeJobs(limit = 50): Promise<string[]> {
  const claim = takehomeClaimSql(takehomeInflightCap());
  const rows = await query<{ id: string }>(
    `SELECT id FROM jobs
     WHERE deleted_at IS NULL
       AND job_kind = 'takehome'
       AND (
         status = 'queued'
         OR status = 'waiting'
         OR (
           status = 'processing'
           AND lease_expires_at IS NOT NULL
           AND lease_expires_at <= unixepoch()
         )
       )${claim.filter}${claim.order}
     LIMIT ?`,
    [...claim.args, limit]
  );
  return [...new Set(rows.map((r) => r.id))];
}

/**
 * Advance queued take-home jobs. This is the worker entry point used by both
 * the cron route and the internal `/process` route.
 */
export async function drainTakehomeQueue(opts?: {
  limit?: number;
  budgetMs?: number;
}): Promise<{ picked: number }> {
  await ensureTtsJobColumns();
  await releaseExpiredTakehomeLeases();

  const limit = opts?.limit ?? Number(process.env.TTS_CRON_JOBS_PER_RUN || "3");
  const totalBudget =
    opts?.budgetMs ?? Number(process.env.TTS_WORKER_WAVE_BUDGET_MS || "240000");
  const ids = await listQueuedTakehomeJobs(limit);
  if (ids.length === 0) return { picked: 0 };

  const deadline = Date.now() + totalBudget;
  let picked = 0;
  for (const id of ids) {
    const remaining = deadline - Date.now();
    if (remaining <= 10_000) break;
    picked += 1;
    await runTakehomeWave(id, remaining);
  }
  return { picked };
}

/**
 * UI poll paths call this. It always performs the cheap lease sweep; it only
 * synthesizes when `TTS_POLL_NUDGE_BUDGET_MS` is non-zero, which exists so
 * deployments without a frequent cron schedule still make progress. Set it to
 * `0` once cron is running and polls become pure reads.
 *
 * Default: one queued job and a shared wall-clock budget so Hobby polls return
 * before the 60s function timeout (chaining two full waves caused 504s).
 */
export async function nudgeStaleTakehomeJobs(limit = 1): Promise<number> {
  const budgetMs = pollNudgeBudgetMs();
  const released = await releaseExpiredTakehomeLeases();
  if (budgetMs <= 0) return released;

  try {
    const ids = await listQueuedTakehomeJobs(limit);
    if (ids.length === 0) return 0;
    const deadline = Date.now() + budgetMs;
    let advanced = 0;
    for (const id of ids) {
      const remaining = deadline - Date.now();
      // Need headroom to claim + write; otherwise park for the next poll.
      if (remaining < 5_000) break;
      await runTakehomeWave(id, remaining);
      advanced += 1;
    }
    return advanced;
  } catch (err) {
    console.error("[nudge] failed:", err);
    return released;
  }
}

/**
 * How often one isolate may sweep expired leases from a player poll. The sweep
 * writes to `jobs`, so running it on every viewer poll was a write
 * amplification problem; the worker's own drain covers the gap.
 */
const POLL_SWEEP_INTERVAL_MS = 30_000;
let lastPollSweepAt = 0;

/** Tests need a fresh throttle window between cases. */
export function resetPollSweepThrottle(): void {
  lastPollSweepAt = 0;
}

export function pollSweepDue(now = Date.now()): boolean {
  if (lastPollSweepAt !== 0 && now - lastPollSweepAt < POLL_SWEEP_INTERVAL_MS) {
    return false;
  }
  lastPollSweepAt = now;
  return true;
}

/**
 * Same as {@link nudgeStaleTakehomeJobs}, scoped to one job the user is watching.
 * Returns whether anything could have moved, so a poller knows when its copy
 * of the row is stale. With the default read-only budget this touches no rows.
 */
export async function nudgeStaleTakehomeJobIfNeeded(job: {
  id: string;
  job_kind?: string | null;
  status: string;
  updated_at: number;
}): Promise<boolean> {
  if (job.job_kind !== "takehome") return false;
  if (job.status === "ready" || job.status === "failed") return false;

  const budgetMs = pollNudgeBudgetMs();
  if (budgetMs <= 0) return false;
  try {
    const released = pollSweepDue() ? await releaseExpiredTakehomeLeases() : 0;
    // Only this row being `processing` says the release touched the job the
    // caller holds; another job's abandoned lease is not this poll's news.
    const releasedThisJob = released > 0 && job.status === "processing";
    const wave = await runTakehomeWave(job.id, budgetMs);
    return releasedThisJob || wave.changed;
  } catch (err) {
    console.error(`[Job ${job.id}] nudge failed:`, err);
    return false;
  }
}
