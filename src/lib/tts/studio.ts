/**
 * Studio: more than one narrator in one book.
 *
 * Two ways to assign a voice, and they do not need the same input:
 *
 * - **Chapter.** A map from chapter index to catalog voice. Needs nothing from
 *   the source text, so it works on every book.
 * - **Character.** A map from speaker name to catalog voice. Needs the source
 *   to name its speakers (`MARA: …`). There is no model pass here on purpose:
 *   a model call before the first section would undo the reason the opening
 *   work exists.
 *
 * A book with no assignment is the single-voice flow and is untouched.
 */

import type { FrozenSection, SectionJoinKind } from "@/lib/tts/types";
import { speakerForSectionText } from "@/lib/tts/studio-dialogue";

export interface StudioAssignment {
  /** Catalog voice per chapter index. */
  byChapter: Record<number, string>;
  /** Catalog voice per speaker name, as written in the source. */
  bySpeaker: Record<string, string>;
}

export const EMPTY_ASSIGNMENT: StudioAssignment = { byChapter: {}, bySpeaker: {} };

export function isEmptyAssignment(assignment: StudioAssignment | null | undefined): boolean {
  if (!assignment) return true;
  return (
    Object.keys(assignment.byChapter).length === 0 &&
    Object.keys(assignment.bySpeaker).length === 0
  );
}

/**
 * A voice named at the start of a line, followed by that speaker's words.
 * Uppercase name, a colon, and no sentence punctuation in the name, so
 * `Note:` in prose does not match and `MRS. HALE:` still does.
 */
const SPEAKER_LINE = /^\s*([A-Z][A-Z0-9 .'-]{0,40}):\s+(.+)$/;

/** The speaker a passage opens with, when the source names one. */
export function speakerAtLineStart(text: string): string | null {
  const firstLine = text.split("\n", 1)[0] ?? "";
  const match = SPEAKER_LINE.exec(firstLine.trim());
  if (!match) return null;
  const name = match[1]!.trim();
  // Drop a trailing period from `MRS.` style names left in the capture.
  return name.replace(/\.$/, "").trim() || null;
}

/** Every speaker the whole book names, in first-seen order. */
export function speakersInText(text: string, dialogueSpeakers: readonly string[] = []): string[] {
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const name = speakerAtLineStart(line);
    if (name) seen.add(name);
  }
  for (const name of dialogueSpeakers) {
    if (name.trim()) seen.add(name.trim());
  }
  return [...seen];
}

/**
 * The voice for one section, in priority order: the speaker when the section
 * names one and that speaker is assigned, then the chapter, then the book's
 * default. Returns `undefined` when the book is single-voice.
 */
export function voiceForSection(input: {
  section: Pick<FrozenSection, "chapterIndex" | "speaker">;
  assignment: StudioAssignment | null | undefined;
  defaultVoiceId: string | null;
}): string | undefined {
  if (isEmptyAssignment(input.assignment)) return input.defaultVoiceId ?? undefined;
  const assignment = input.assignment!;
  const speaker = input.section.speaker?.trim();
  if (speaker) {
    const forSpeaker = assignment.bySpeaker[speaker];
    if (forSpeaker) return forSpeaker;
  }
  const forChapter = assignment.byChapter[input.section.chapterIndex];
  if (forChapter) return forChapter;
  return input.defaultVoiceId ?? undefined;
}

export interface StudioPlanInput {
  sections: Array<{
    chapterIndex: number;
    chapterTitle: string | null;
    speaker?: string | null;
  }>;
}

export interface StudioChapter {
  index: number;
  title: string | null;
  speakers: string[];
  sectionCount: number;
}

/**
 * What the assignment UI shows: the chapters in order, the speakers each one
 * names, and how many sections a voice change will re-render.
 */
export function studioChapters(input: StudioPlanInput): StudioChapter[] {
  const byChapter = new Map<number, StudioChapter>();
  for (const section of input.sections) {
    const existing = byChapter.get(section.chapterIndex);
    if (!existing) {
      byChapter.set(section.chapterIndex, {
        index: section.chapterIndex,
        title: section.chapterTitle,
        speakers: section.speaker ? [section.speaker] : [],
        sectionCount: 1,
      });
      continue;
    }
    existing.sectionCount += 1;
    if (section.speaker && !existing.speakers.includes(section.speaker)) {
      existing.speakers.push(section.speaker);
    }
  }
  return [...byChapter.values()].sort((a, b) => a.index - b.index);
}

/**
 * Write the resolved voice and speaker onto each section. Pure, so the caller
 * decides when to persist and a test can read the result directly.
 */
export function applyStudioAssignment(input: {
  sections: FrozenSection[];
  assignment: StudioAssignment | null | undefined;
  defaultVoiceId: string | null;
}): FrozenSection[] {
  if (isEmptyAssignment(input.assignment)) return input.sections;
  return input.sections.map((section) => {
    const speaker =
      section.speaker ??
      speakerAtLineStart(section.text) ??
      speakerForSectionText(section.text) ??
      undefined;
    const voiceId = voiceForSection({
      section: { chapterIndex: section.chapterIndex, speaker },
      assignment: input.assignment,
      defaultVoiceId: input.defaultVoiceId,
    });
    return {
      ...section,
      ...(speaker ? { speaker } : {}),
      ...(voiceId ? { voiceId } : {}),
    };
  });
}

/** Kept so a caller can name the join kind without importing types twice. */
export type StudioJoinKind = SectionJoinKind;
