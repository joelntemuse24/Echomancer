/**
 * Wall-clock estimates for take-home generation.
 * In-flight estimates use only this job’s recorded section completions.
 */

import type { CatalogVoice } from "@/lib/tts/types";

/** Seconds of wall clock we expect per TTS section under current poll/tick architecture. */
export function secondsPerSectionHeuristic(
  latencyClass: CatalogVoice["latencyClass"] | string | null | undefined
): number {
  switch (latencyClass) {
    case "fast":
      return 8;
    case "quality":
      return 28;
    case "balanced":
    default:
      return 16;
  }
}

export function estimateSectionCount(
  charCount: number,
  maxCharsPerRequest: number
): number {
  const chunk = Math.max(50, maxCharsPerRequest || 800);
  return Math.max(1, Math.ceil(Math.max(0, charCount) / chunk));
}

/** Pre-job ballpark before generation starts. */
export function estimateTakehomeWallClockSeconds(input: {
  charCount: number;
  maxCharsPerRequest: number;
  latencyClass?: CatalogVoice["latencyClass"] | string | null;
}): { sections: number; seconds: number } {
  const sections = estimateSectionCount(
    input.charCount,
    input.maxCharsPerRequest
  );
  const seconds = Math.round(
    sections * secondsPerSectionHeuristic(input.latencyClass)
  );
  return { sections, seconds };
}

export function formatEtaSeconds(seconds: number | null | undefined): string | null {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return null;
  if (seconds < 45) return "under a minute";
  if (seconds < 90) return "~1 min";
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `~${mins} min`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem === 0 ? `~${hours}h` : `~${hours}h ${rem}m`;
}

/**
 * Soften early estimates before we have live section timing.
 * Short books often finish faster than the section heuristic suggests.
 */
export function formatFriendlyGenerationEta(
  seconds: number | null | undefined,
  opts?: {
    sectionsDone?: number | null;
    live?: boolean;
    totalSections?: number | null;
    provider?: string | null;
  }
): string | null {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return null;
  const done = Number(opts?.sectionsDone) || 0;
  const total = Number(opts?.totalSections) || 0;
  const multiFish =
    (opts?.provider === "fish" || total > 1) && (total > 1 || seconds >= 45);
  if (!opts?.live && done < 2 && !multiFish) {
    if (seconds < 120) return "usually under a minute";
    if (seconds < 240) return "usually a couple of minutes";
    if (seconds < 600) return "usually under 10 min";
  }
  return formatEtaSeconds(seconds);
}

/** Elapsed wall clock since generation started (for UX transparency). */
export function estimateElapsedSeconds(job: {
  generation_started_at?: number | null;
  created_at?: number | null;
  status?: string;
}): number | null {
  if (
    job.status === "ready" ||
    job.status === "failed" ||
    job.status === "cancelled"
  ) {
    return null;
  }
  const started =
    Number(job.generation_started_at) || Number(job.created_at) || 0;
  if (!started) return null;
  return Math.max(0, Math.round(Date.now() / 1000 - started));
}

export function formatElapsedSeconds(
  seconds: number | null | undefined
): string | null {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return null;
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  if (mins < 60) return rem === 0 ? `${mins}m` : `${mins}m ${rem}s`;
  const hours = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${hours}h` : `${hours}h ${m}m`;
}

/**
 * Read a job's server ETA label the same way everywhere: "Estimating…" stands
 * alone, a duration gets a "left" suffix.
 */
export function etaLabelSuffix(
  label: string | null | undefined,
  state?: string | null
): string {
  if (!label) return "";
  if (state === "done") return label;
  if (label === "Estimating…" || label.startsWith("usually ")) return label;
  return `${label} left`;
}

/** Job fields that feed the estimate. All timestamps are epoch seconds. */
export interface JobEtaInput {
  status: string;
  current_section?: number | null;
  /** Ready sections already saved when the current generation attempt started. */
  generation_baseline_sections?: number | null;
  total_sections?: number | null;
  /** Epoch seconds of the first finished section, when a worker records it. */
  first_section_at?: number | null;
  /** Epoch seconds of the most recent finished section, when known. */
  last_section_at?: number | null;
  /** Per-section character counts in index order, when the caller has them. */
  section_chars?: readonly number[] | null;
  /** Epoch seconds. Defaults to now; fixed in tests. */
  now?: number | null;
}

export type JobEtaState = "estimating" | "live" | "finalizing" | "done";

export interface JobEta {
  seconds: number | null;
  label: string | null;
  state: JobEtaState;
}

/** A previous estimate, counted down by the time since it was made. */
export interface JobEtaPrevious {
  seconds: number;
  /** Epoch seconds when `seconds` was produced. */
  at: number;
}

/** Measured throughput needs a window this long before it is trusted. */
const MIN_LIVE_WINDOW_SECONDS = 30;
/** Finished sections needed before the live rate displaces the heuristic. */
const MIN_LIVE_SECTIONS = 3;
const SMOOTHING_ALPHA = 0.3;
/** Largest change per update, as a fraction of the counted-down previous value. */
const MAX_STEP_FRACTION = 0.25;
const ETA_CAP_SECONDS = 6 * 60 * 60;
const NO_ETA: JobEta = { seconds: null, label: null, state: "estimating" };

function finiteOr(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function consumedSectionWeight(
  sectionChars: readonly number[] | null | undefined,
  done: number,
  total: number
): { finishedChars: number; remainingChars: number; avgSectionChars: number } {
  const empty = { finishedChars: 0, remainingChars: 0, avgSectionChars: 0 };
  if (!sectionChars || sectionChars.length === 0 || done <= 0) return empty;
  const limit = Math.min(total || sectionChars.length, sectionChars.length);
  const finishedSections = Math.min(done, limit);
  let finishedChars = 0;
  for (let i = 0; i < finishedSections; i++) {
    finishedChars += Math.max(0, finiteOr(sectionChars[i], 0));
  }
  if (finishedChars <= 0) return empty;
  let remainingChars = 0;
  for (let i = finishedSections; i < limit; i++) {
    remainingChars += Math.max(0, finiteOr(sectionChars[i], 0));
  }
  return {
    finishedChars,
    remainingChars,
    avgSectionChars: finishedChars / finishedSections,
  };
}

/**
 * Blend a server estimate with the previous one: the previous value is counted
 * down by the elapsed time, blended at {@link SMOOTHING_ALPHA}, then held
 * inside ±25% of the counted-down value. An upward move may instead compare
 * against the previous value, so a spent estimate can still grow.
 */
export function smoothEta(
  prev: JobEtaPrevious | null | undefined,
  serverSeconds: number,
  now: number
): number {
  const server = Math.min(
    ETA_CAP_SECONDS,
    Math.max(1, Number.isFinite(serverSeconds) ? serverSeconds : 1)
  );
  let seconds = server;
  if (prev && Number.isFinite(prev.seconds) && Number.isFinite(prev.at)) {
    const countedDown = Math.max(0, prev.seconds - (now - prev.at));
    // A stale estimate (already counted down to zero) is no anchor at all;
    // keeping it would under-report while work remains.
    if (countedDown > 0) {
      const blended = countedDown * (1 - SMOOTHING_ALPHA) + server * SMOOTHING_ALPHA;
      // Downward moves are measured against the counted-down value; upward
      // moves against the previous estimate, so an exhausted estimate can
      // still grow when the job really is slower than predicted.
      const low = countedDown * (1 - MAX_STEP_FRACTION);
      const high = Math.max(countedDown, prev.seconds) * (1 + MAX_STEP_FRACTION);
      seconds = clamp(blended, low, high);
    }
  }
  return Math.max(1, Math.round(clamp(seconds, 1, ETA_CAP_SECONDS)));
}

/** Estimate the remaining narration time from recent, recorded section finishes. */
export function computeJobEta(
  input: JobEtaInput,
  prev?: JobEtaPrevious | null
): JobEta {
  const now = input.now ?? Date.now() / 1000;
  const { status } = input;
  if (status === "ready" || status === "failed" || status === "cancelled") {
    return { seconds: 0, label: "Done", state: "done" };
  }
  if (status !== "processing" && status !== "queued") return NO_ETA;

  const done = Math.max(0, Math.floor(finiteOr(input.current_section, 0)));
  const total = Math.max(0, Math.floor(finiteOr(input.total_sections, 0)));
  if (total > 0 && done >= total) {
    return { seconds: null, label: null, state: "finalizing" };
  }
  const baseline = Math.max(0, Math.floor(finiteOr(input.generation_baseline_sections, 0)));
  const attemptDone = done - baseline;
  if (!total || attemptDone < MIN_LIVE_SECTIONS) return NO_ETA;

  const first = finiteOr(input.first_section_at, 0);
  const last = finiteOr(input.last_section_at, 0);
  const span = last - first;
  // Queuing, warm-up, and silence after a batch are not throughput samples.
  if (first <= 0 || last > now || span < MIN_LIVE_WINDOW_SECONDS) return NO_ETA;

  const meanInterval = span / (attemptDone - 1);
  const silence = now - last;
  if (silence > Math.max(MIN_LIVE_WINDOW_SECONDS, 2 * meanInterval)) return NO_ETA;

  // A retry can preserve sections anywhere in the book. The count alone
  // cannot identify which character weights belong to the current attempt.
  const chars = consumedSectionWeight(baseline === 0 ? input.section_chars : null, done, total);
  const remainingWeight = chars.avgSectionChars > 0 && chars.remainingChars > 0
    ? chars.remainingChars / chars.avgSectionChars
    : total - done;
  const remainingSeconds = remainingWeight * meanInterval - silence;
  if (remainingSeconds <= 0) return NO_ETA;

  const seconds = smoothEta(prev, remainingSeconds, now);
  return { seconds, label: formatEtaSeconds(seconds), state: "live" };
}

/** Live ETA from observed section progress. Null when it cannot be measured. */
export function estimateLiveEtaSeconds(job: JobEtaInput): number | null {
  const eta = computeJobEta(job);
  return eta.state === "live" ? eta.seconds : null;
}

export function estimateJobEtaSeconds(job: JobEtaInput): number | null {
  return estimateLiveEtaSeconds(job);
}
