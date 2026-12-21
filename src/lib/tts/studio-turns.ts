/**
 * Line-level Studio casting. A section stays on the fast single-pass path
 * unless its turns resolve to more than one distinct voice.
 */

import type { FrozenSection } from "@/lib/tts/types";
import { isEmptyAssignment, type StudioAssignment } from "@/lib/tts/studio";
import type { JobSectionOverride } from "@/lib/tts/studio-sections";
import {
  splitDialogueTurns,
  type DialogueTurnSlice,
} from "@/lib/tts/studio-dialogue";

function resolveNarratorVoice(input: {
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
  if (assignment.byChapter[input.section.chapterIndex]) {
    return assignment.byChapter[input.section.chapterIndex];
  }
  return input.defaultVoiceId ?? undefined;
}

export const TURN_PAUSE_MS = 200;

export interface CastTurn extends DialogueTurnSlice {
  voiceId: string;
}

export function narratorVoiceForSection(input: {
  section: Pick<FrozenSection, "chapterIndex" | "speaker">;
  override?: JobSectionOverride | null;
  assignment: StudioAssignment | null | undefined;
  defaultVoiceId: string | null;
}): string {
  return resolveNarratorVoice(input) || input.defaultVoiceId || "";
}

export function voiceForTurn(input: {
  turn: DialogueTurnSlice;
  narratorVoiceId: string;
  assignment: StudioAssignment | null | undefined;
}): string {
  const speaker = input.turn.speaker?.trim();
  if (input.turn.kind === "dialogue" && speaker) {
    const cast = input.assignment?.bySpeaker[speaker];
    if (cast) return cast;
  }
  return input.narratorVoiceId;
}

export function castSectionTurns(input: {
  text: string;
  section: Pick<FrozenSection, "chapterIndex" | "speaker">;
  override?: JobSectionOverride | null;
  assignment: StudioAssignment | null | undefined;
  defaultVoiceId: string | null;
}): CastTurn[] {
  const narratorVoiceId = narratorVoiceForSection(input);
  return splitDialogueTurns(input.text).map((turn) => ({
    ...turn,
    voiceId: voiceForTurn({
      turn,
      narratorVoiceId,
      assignment: input.assignment,
    }),
  }));
}

export function distinctTurnVoices(turns: readonly CastTurn[]): string[] {
  const seen = new Set<string>();
  const voices: string[] = [];
  for (const turn of turns) {
    const id = turn.voiceId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    voices.push(id);
  }
  return voices;
}

export function sectionNeedsMultiVoice(turns: readonly CastTurn[]): boolean {
  return distinctTurnVoices(turns).length > 1;
}

export function sectionCastFingerprint(turns: readonly CastTurn[]): string {
  return turns.map((turn) => `${turn.kind}:${turn.speaker ?? ""}:${turn.voiceId}`).join("|");
}

export interface SpeakerAppearance {
  lines: number;
  sections: number;
}

export function speakerAppearanceStats(
  sections: ReadonlyArray<{ index: number; text: string; speaker?: string | null }>
): Record<string, SpeakerAppearance> {
  const lines = new Map<string, number>();
  const sectionSets = new Map<string, Set<number>>();
  for (const section of sections) {
    const turns = splitDialogueTurns(section.text);
    const seenHere = new Set<string>();
    for (const turn of turns) {
      const name = turn.speaker?.trim() || (turn.kind === "dialogue" ? section.speaker?.trim() : "");
      if (!name) continue;
      if (turn.kind === "dialogue") {
        lines.set(name, (lines.get(name) ?? 0) + 1);
      }
      seenHere.add(name);
    }
    if (section.speaker?.trim()) seenHere.add(section.speaker.trim());
    for (const name of seenHere) {
      const set = sectionSets.get(name) ?? new Set<number>();
      set.add(section.index);
      sectionSets.set(name, set);
    }
  }
  const out: Record<string, SpeakerAppearance> = {};
  for (const [name, count] of lines) {
    out[name] = { lines: count, sections: sectionSets.get(name)?.size ?? 0 };
  }
  for (const [name, set] of sectionSets) {
    if (!out[name]) out[name] = { lines: 0, sections: set.size };
  }
  return out;
}

export function sectionMentionsSpeaker(
  section: { text: string; speaker?: string | null },
  speaker: string
): boolean {
  const needle = speaker.trim();
  if (!needle) return false;
  if ((section.speaker ?? "") === needle) return true;
  return splitDialogueTurns(section.text).some((turn) => turn.speaker === needle);
}
