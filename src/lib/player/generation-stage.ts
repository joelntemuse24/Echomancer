/**
 * Which one-word stage a take-home book is in right now.
 *
 * One function so the player, the library card, and the queue cannot disagree.
 * It reads only fields a caller already has; the words live in `ux-copy.ts`.
 */

import type { JobSegmentStatus } from "@/lib/tts/types";
import type { StageId } from "@/lib/ux-copy";

export interface StageInput {
  status: string;
  jobKind?: string | null;
  waitingForText?: boolean | null;
  generationStartedAt?: number | null;
  firstSectionAt?: number | null;
  audioUrl?: string | null;
  downloadPreparing?: boolean | null;
  segments?: Array<{
    index?: number | null;
    status?: JobSegmentStatus | string | null;
    path?: string | null;
  }> | null;
  totalSections?: number | null;
  currentSection?: number | null;
}

/**
 * Stored sections. A hole still blocks playback of everything after it, so
 * this counts finished work, not a playable prefix.
 */
function storedSections(input: StageInput): number | null {
  const segments = input.segments;
  if (!Array.isArray(segments) || segments.length === 0) return null;
  return segments.filter((s) => s?.status === "ready" && s.path).length;
}

/**
 * Nothing is stored yet, but a section is mid-master. That is `Mastering`,
 * not `Rendering`, even when no section has a path to count.
 */
function anyMastering(input: StageInput): boolean {
  return (
    Array.isArray(input.segments) &&
    input.segments.some((segment) => segment?.status === "mastering")
  );
}

export function generationStage(input: StageInput): StageId {
  const status = input.status;
  if (status === "cancelled") return "queued";
  if (status === "ready") {
    // The book is narrated; the file may still be being joined.
    return input.downloadPreparing ? "joining" : "ready";
  }
  if (status !== "queued" && status !== "processing" && status !== "waiting") {
    return "queued";
  }
  if (status === "waiting" || input.waitingForText) return "reading";

  const total = Math.max(0, Math.floor(input.totalSections ?? 0));
  const stored =
    storedSections(input) ??
    Math.max(0, Math.floor(input.currentSection ?? 0));

  // A book whose last section is mastered but not yet joined reads as Joining,
  // because the only work left is materialising the file.
  if (total > 0 && stored >= total) return "joining";
  // Mastering before Rendering: a section in ffmpeg is not being narrated.
  if (anyMastering(input)) return "mastering";
  if (status === "queued" && stored === 0 && !input.generationStartedAt) {
    return "queued";
  }
  return "rendering";
}
