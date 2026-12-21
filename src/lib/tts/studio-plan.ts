/**
 * Apply-scope preview: which sections a Studio save will re-render.
 */

import type { FrozenSection } from "@/lib/tts/types";
import type { StudioAssignment } from "@/lib/tts/studio";
import { resolveSectionVoice } from "@/lib/tts/studio-hydrate";
import type { JobSectionOverride } from "@/lib/tts/studio-sections";
import {
  castSectionTurns,
  sectionCastFingerprint,
  sectionMentionsSpeaker,
} from "@/lib/tts/studio-turns";

export type StudioApplyScope = "section" | "chapter" | "all" | "speaker";

export function indexesForScope(input: {
  sections: readonly Pick<FrozenSection, "index" | "chapterIndex" | "speaker" | "text">[];
  scope: StudioApplyScope;
  sectionIndex?: number;
  chapterIndex?: number;
  speaker?: string;
}): number[] {
  switch (input.scope) {
    case "section":
      return input.sectionIndex == null ? [] : [input.sectionIndex];
    case "chapter":
      return input.sections
        .filter((section) => section.chapterIndex === input.chapterIndex)
        .map((section) => section.index);
    case "speaker":
      return input.sections
        .filter((section) =>
          sectionMentionsSpeaker(
            { text: section.text ?? "", speaker: section.speaker },
            input.speaker ?? ""
          )
        )
        .map((section) => section.index);
    case "all":
      return input.sections.map((section) => section.index);
    default: {
      const exhaustive: never = input.scope;
      return exhaustive;
    }
  }
}

export function previewRerenderCount(input: {
  sections: readonly FrozenSection[];
  assignment: StudioAssignment;
  overrides: Map<number, JobSectionOverride>;
  defaultVoiceId: string | null;
  nextAssignment: StudioAssignment;
  nextOverrides: Map<number, JobSectionOverride>;
}): { indexes: number[]; count: number } {
  const indexes: number[] = [];
  for (const section of input.sections) {
    const before = resolveSectionVoice({
      section,
      override: input.overrides.get(section.index),
      assignment: input.assignment,
      defaultVoiceId: input.defaultVoiceId,
    });
    const after = resolveSectionVoice({
      section,
      override: input.nextOverrides.get(section.index),
      assignment: input.nextAssignment,
      defaultVoiceId: input.defaultVoiceId,
    });
    const beforeSpeed = input.overrides.get(section.index)?.speed ?? 1;
    const afterSpeed = input.nextOverrides.get(section.index)?.speed ?? 1;
    const beforeText = input.overrides.get(section.index)?.textOverride ?? section.text;
    const afterText = input.nextOverrides.get(section.index)?.textOverride ?? section.text;
    const beforeCast = sectionCastFingerprint(
      castSectionTurns({
        text: beforeText,
        section,
        override: input.overrides.get(section.index),
        assignment: input.assignment,
        defaultVoiceId: input.defaultVoiceId,
      })
    );
    const afterCast = sectionCastFingerprint(
      castSectionTurns({
        text: afterText,
        section,
        override: input.nextOverrides.get(section.index),
        assignment: input.nextAssignment,
        defaultVoiceId: input.defaultVoiceId,
      })
    );
    if (
      before !== after ||
      beforeSpeed !== afterSpeed ||
      beforeText !== afterText ||
      beforeCast !== afterCast
    ) {
      indexes.push(section.index);
    }
  }
  return { indexes, count: indexes.length };
}
