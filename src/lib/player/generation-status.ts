import { etaLabelSuffix } from "@/lib/tts/eta";
import { narrationProgressPercent } from "@/lib/tts/narration-progress";
import { generationStage } from "@/lib/player/generation-stage";
import { STAGE, voiceEngineStarting, WAIT } from "@/lib/ux-copy";

const DOWNLOAD_PREPARING = "Preparing download…";
const LISTEN_WITHOUT_DOWNLOAD = `Ready to listen · ${DOWNLOAD_PREPARING}`;

const OPEN = new Set(["queued", "processing", "waiting"]);

export type GenerationPhase =
  | "running"
  | "finishing"
  | "stopped"
  | "failed"
  | "ready"
  | "idle";

export interface GenerationInput {
  status: string;
  jobKind?: string | null;
  catalogVoiceId?: string | null;
  generationStartedAt?: number | null;
  firstSectionAt?: number | null;
  audioUrl?: string | null;
  currentSection?: number | null;
  totalSections?: number | null;
  segments?: Array<{
    index?: number | null;
    status?: string | null;
    path?: string | null;
  }> | null;
  etaLabel?: string | null;
  etaState?: string | null;
  waitingForText?: boolean | null;
  downloadPreparing?: boolean | null;
}

export interface GenerationView {
  phase: GenerationPhase;
  /** Status to show alongside the player or Library progress. */
  line: string | null;
  /** Stable phase copy for the subtitle and polite announcements. */
  activity: string | null;
  showStop: boolean;
  /** Ready sections over the outline. Null while the outline is unknown. */
  percent: number | null;
  /** Bar width. Finishing uses the real ratio, which is 100 once every section is stored. */
  meter: number;
  meterLabel: string;
}

/**
 * Sections that are stored. A hole still blocks playback of everything
 * after it; the count is the work that has finished, not that prefix.
 */
function readySections(
  segments: GenerationInput["segments"]
): number | null {
  if (!Array.isArray(segments) || segments.length === 0) return null;
  const ready = new Set<number>();
  segments.forEach((segment, position) => {
    if (!segment || segment.status !== "ready" || !segment.path) return;
    const index =
      typeof segment.index === "number" && Number.isInteger(segment.index) && segment.index >= 0
        ? segment.index
        : position;
    ready.add(index);
  });
  return ready.size;
}

/**
 * One view of a generating book for the player (main and focus) and the library.
 *
 * Percent is stored sections over the outline. A later section behind a
 * hole moves the count; the player still only streams the contiguous
 * prefix. When every section is stored and the job is still open, the
 * line says the book is finishing — it does not print 99% because audio
 * exists. Stop is shown only while the job is still open.
 */
export function generationStatus(input: GenerationInput): GenerationView {
  const status = input.status;
  const takehome = input.jobKind !== "stream";
  if (status === "cancelled") {
    return {
      phase: "stopped",
      line: "Stopped",
      activity: null,
      showStop: false,
      percent: null,
      meter: 0,
      meterLabel: "Stopped",
    };
  }
  if (status === "failed") {
    return {
      phase: "failed",
      line: null,
      activity: null,
      showStop: false,
      percent: null,
      meter: 0,
      meterLabel: "",
    };
  }
  if (status === "ready") {
    return {
      phase: "ready",
      line: input.downloadPreparing ? LISTEN_WITHOUT_DOWNLOAD : null,
      activity: takehome && input.downloadPreparing ? LISTEN_WITHOUT_DOWNLOAD : null,
      showStop: false,
      percent: 100,
      meter: 100,
      meterLabel: "100%",
    };
  }
  if (!OPEN.has(status)) {
    return {
      phase: "idle",
      line: null,
      activity: null,
      showStop: false,
      percent: null,
      meter: 0,
      meterLabel: "",
    };
  }

  const total = Math.max(0, Math.floor(input.totalSections ?? 0));
  const fromSegments = readySections(input.segments);
  const done =
    fromSegments != null
      ? fromSegments
      : Math.max(0, Math.floor(input.currentSection ?? 0));

  const reading = status === "waiting" || input.waitingForText;
  const stage = generationStage({
    status,
    jobKind: input.jobKind,
    waitingForText: input.waitingForText,
    generationStartedAt: input.generationStartedAt,
    firstSectionAt: input.firstSectionAt,
    audioUrl: input.audioUrl,
    downloadPreparing: input.downloadPreparing,
    segments: input.segments,
    totalSections: input.totalSections,
    currentSection: input.currentSection,
  });
  let activity: string | null = null;
  if (takehome) {
    if (reading) activity = WAIT.ingest[0];
    else if (stage === "mastering") activity = STAGE.mastering;
    else if (stage === "joining") activity = STAGE.joining;
    else if (done === 0 && voiceEngineStarting({
      status,
      catalog_voice_id: input.catalogVoiceId,
      generation_started_at: input.generationStartedAt,
      first_section_at: input.firstSectionAt,
      audio_url: input.audioUrl,
    })) {
      activity = "Preparing cloned narration";
    } else if (stage === "queued") activity = STAGE.queued;
    else if (stage === "ready") activity = STAGE.ready;
    else activity = total > 0 ? STAGE.rendering : WAIT.generating[0];
  }
  if (reading || !(total > 0) || done === 0) {
    const line = reading ? WAIT.ingest[0]
      : status === "queued" ? WAIT.queued[0]
      : WAIT.generating[0];
    return {
      phase: "running",
      line,
      activity,
      showStop: true,
      percent: !reading && total > 0 ? 0 : null,
      meter: 0,
      meterLabel: line,
    };
  }

  if (done >= total) {
    return {
      phase: "finishing",
      line: LISTEN_WITHOUT_DOWNLOAD,
      activity,
      showStop: true,
      percent: 100,
      meter: 100,
      meterLabel: DOWNLOAD_PREPARING,
    };
  }

  const percent = narrationProgressPercent(done, total);
  const eta = input.etaState === "live" ? etaLabelSuffix(input.etaLabel) : "";
  const tail = eta ? ` · ${eta}` : "";
  return {
    phase: "running",
    line: `${done} of ${total} · ${percent}%${tail}`,
    activity,
    showStop: true,
    percent,
    meter: percent,
    meterLabel: `${percent}%`,
  };
}

/**
 * A poll that left before Stop landed must not paint a generating book over
 * a job this page already knows is finished.
 */
export function acceptJobPoll(
  prevStatus: string | null | undefined,
  nextStatus: string
): boolean {
  if (!prevStatus) return true;
  const terminal =
    prevStatus === "ready" || prevStatus === "failed" || prevStatus === "cancelled";
  return !(terminal && OPEN.has(nextStatus));
}

/** The row Stop writes. The stored status stays `cancelled`; the player says Stopped. */
export function jobAfterUserStop<T extends { status: string; error_message?: string | null }>(
  job: T
): T {
  return { ...job, status: "cancelled", error_message: "Cancelled by user" } as T;
}

/**
 * Stop must update the poll ref in the same turn as the state write.
 * The ref is what an in-flight poll reads; the render effect is too late.
 */
export function commitUserStop<T extends { status: string; error_message?: string | null }>(
  holder: { current: T | null },
  job: T
): T {
  const next = jobAfterUserStop(job);
  holder.current = next;
  return next;
}
