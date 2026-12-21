/**
 * Speak a Studio section turn by turn when casting assigns more than one
 * voice. A single resolved voice returns null so the caller keeps the
 * existing one-pass section synthesis.
 */

import { getCatalogVoice } from "@/lib/tts/catalog";
import { resolveStockAdapter } from "@/lib/tts/providers";
import type { FrozenSection } from "@/lib/tts/types";
import type { StudioAssignment } from "@/lib/tts/studio";
import type { JobSectionOverride } from "@/lib/tts/studio-sections";
import {
  applyPronunciationDictionary,
  type PronunciationEntry,
} from "@/lib/tts/pronunciation-dict";
import {
  castSectionTurns,
  sectionCastFingerprint,
  sectionNeedsMultiVoice,
} from "@/lib/tts/studio-turns";
import { stitchTurnAudio } from "@/lib/tts/studio-stitch";
import { isEmptyOrSilentAudio } from "@/lib/tts/audio-guard";

export function studioCastCacheSuffix(input: {
  text: string;
  section: Pick<FrozenSection, "chapterIndex" | "speaker">;
  override?: JobSectionOverride | null;
  assignment: StudioAssignment | null | undefined;
  defaultVoiceId: string | null;
}): string {
  const turns = castSectionTurns(input);
  if (!sectionNeedsMultiVoice(turns)) return "";
  return `-cast${sectionCastFingerprint(turns).length.toString(16)}-${simpleHash(
    sectionCastFingerprint(turns)
  )}`;
}

function simpleHash(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export async function synthesizeMultiVoiceSection(input: {
  userId: string | null;
  text: string;
  section: FrozenSection;
  override?: JobSectionOverride | null;
  assignment: StudioAssignment | null | undefined;
  defaultVoiceId: string | null;
  pronunciationEntries?: readonly PronunciationEntry[];
  speed?: number | null;
  abortSignal?: AbortSignal;
}): Promise<{
  audio: Buffer;
  contentType: string;
  extension: string;
  cacheSuffix: string;
} | null> {
  const turns = castSectionTurns({
    text: input.text,
    section: input.section,
    override: input.override,
    assignment: input.assignment,
    defaultVoiceId: input.defaultVoiceId,
  });
  if (!sectionNeedsMultiVoice(turns)) return null;

  const parts: Buffer[] = [];
  for (const turn of turns) {
    if (input.abortSignal?.aborted) {
      throw new Error("This book was stopped");
    }
    const catalogId = turn.voiceId || input.defaultVoiceId;
    if (!catalogId) throw new Error("No voice for this turn.");
    const catalog = await getCatalogVoice(catalogId, {
      userId: input.userId ?? undefined,
    });
    if (!catalog) throw new Error(`Voice ${catalogId} isn't available.`);
    const provider = resolveStockAdapter({
      provider: catalog.provider,
      model: catalog.model,
      catalogVoiceId: catalog.id,
    });
    const spoken = applyPronunciationDictionary(
      turn.text,
      input.pronunciationEntries ?? []
    );
    const result = await provider.synthesize({
      text: spoken,
      voiceId: catalog.providerVoiceId,
      catalogVoiceId: catalog.id,
      language: catalog.locale,
      model: catalog.model,
      speed:
        typeof input.speed === "number" && Number.isFinite(input.speed)
          ? input.speed
          : undefined,
      signal: input.abortSignal,
    });
    if (isEmptyOrSilentAudio(result.audio)) {
      throw new Error("A dialogue turn came back silent.");
    }
    parts.push(result.audio);
  }

  const stitched = await stitchTurnAudio(parts);
  return {
    audio: stitched.audio,
    contentType: stitched.contentType,
    extension: stitched.extension,
    cacheSuffix: studioCastCacheSuffix({
      text: input.text,
      section: input.section,
      override: input.override,
      assignment: input.assignment,
      defaultVoiceId: input.defaultVoiceId,
    }),
  };
}
