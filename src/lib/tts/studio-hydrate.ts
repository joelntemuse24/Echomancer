/**
 * Apply Studio assignment, dialogue speakers, and per-section overrides onto
 * a frozen outline. Cheap Turso reads only — no model pass.
 */

import type { FrozenSection } from "@/lib/tts/types";
import {
  applyStudioAssignment,
  isEmptyAssignment,
  speakerAtLineStart,
  type StudioAssignment,
} from "@/lib/tts/studio";
import { speakerForSectionText } from "@/lib/tts/studio-dialogue";
import { jobSectionMap, type JobSectionOverride } from "@/lib/tts/studio-sections";
import { readStudioAssignment } from "@/lib/tts/studio-store";
import { castSectionTurns, sectionNeedsMultiVoice } from "@/lib/tts/studio-turns";

export interface HydratedStudio {
  sections: FrozenSection[];
  overrides: Map<number, JobSectionOverride>;
  assignment: StudioAssignment;
  mixedVoices: boolean;
}

export function resolveSectionVoice(input: {
  section: Pick<FrozenSection, "chapterIndex" | "speaker">;
  override?: JobSectionOverride | null;
  assignment: StudioAssignment | null | undefined;
  defaultVoiceId: string | null;
}): string | undefined {
  if (input.override?.voiceId) return input.override.voiceId;
  if (isEmptyAssignment(input.assignment) && !input.override?.voiceId) {
    return input.defaultVoiceId ?? undefined;
  }
  const assignment = input.assignment ?? { byChapter: {}, bySpeaker: {} };
  const speaker = input.section.speaker?.trim();
  if (speaker && assignment.bySpeaker[speaker]) return assignment.bySpeaker[speaker];
  if (assignment.byChapter[input.section.chapterIndex]) {
    return assignment.byChapter[input.section.chapterIndex];
  }
  return input.defaultVoiceId ?? undefined;
}

export async function hydrateStudioSections(input: {
  jobId: string;
  sections: FrozenSection[];
  defaultVoiceId: string | null;
}): Promise<HydratedStudio> {
  const [assignment, overrides] = await Promise.all([
    readStudioAssignment(input.jobId),
    jobSectionMap(input.jobId),
  ]);
  const withSpeakers = input.sections.map((section) => {
    const override = overrides.get(section.index);
    const speaker =
      override?.speaker ||
      section.speaker ||
      speakerAtLineStart(section.text) ||
      speakerForSectionText(section.text) ||
      undefined;
    const text = override?.textOverride?.trim() ? override.textOverride : section.text;
    return { ...section, text, ...(speaker ? { speaker } : {}) };
  });
  const assigned = applyStudioAssignment({
    sections: withSpeakers,
    assignment,
    defaultVoiceId: input.defaultVoiceId,
  });
  const sections = assigned.map((section) => {
    const voiceId = resolveSectionVoice({
      section,
      override: overrides.get(section.index),
      assignment,
      defaultVoiceId: input.defaultVoiceId,
    });
    return voiceId ? { ...section, voiceId } : section;
  });
  const voices = new Set(
    sections.map((section) => section.voiceId || input.defaultVoiceId || "")
  );
  const mixedTurns = sections.some((section) =>
    sectionNeedsMultiVoice(
      castSectionTurns({
        text: section.text,
        section,
        override: overrides.get(section.index),
        assignment,
        defaultVoiceId: input.defaultVoiceId,
      })
    )
  );
  return {
    sections,
    overrides,
    assignment,
    mixedVoices: voices.size > 1 || mixedTurns,
  };
}

export function studioSpeedForSection(
  override: JobSectionOverride | undefined,
  fallback: number | undefined
): number | undefined {
  if (override?.speed != null) return override.speed;
  return fallback;
}
