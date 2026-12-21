/**
 * Short Studio audition clips. Bounded so a preview cannot speak a whole
 * section or spend a full-book synthesis.
 */

import { getCatalogVoice } from "@/lib/tts/catalog";
import { isStockProvider, resolveStockAdapter } from "@/lib/tts/providers";
import { isEmptyOrSilentAudio } from "@/lib/tts/audio-guard";
import {
  applyPronunciationDictionary,
  type PronunciationEntry,
} from "@/lib/tts/pronunciation-dict";
import { isFishCloneCatalogId } from "@/lib/tts/fish-clone";

export const STUDIO_PREVIEW_MAX_CHARS = 250;
export const STUDIO_PREVIEW_MIN_CHARS = 8;

export function clipPreviewText(text: string, maxChars = STUDIO_PREVIEW_MAX_CHARS): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  const slice = clean.slice(0, maxChars);
  const sentence = slice.match(/^(.+?[.!?])(?:\s|$)/);
  if (sentence?.[1] && sentence[1].length >= STUDIO_PREVIEW_MIN_CHARS) {
    return sentence[1].trim();
  }
  const space = slice.lastIndexOf(" ");
  return (space > 40 ? slice.slice(0, space) : slice).trim();
}

export function previewTextFromSection(sectionText: string): string {
  return clipPreviewText(sectionText);
}

export async function synthesizeStudioPreview(input: {
  userId: string;
  voiceId: string;
  text: string;
  pronunciationEntries?: readonly PronunciationEntry[];
  speed?: number | null;
}): Promise<{ audio: Buffer; contentType: string }> {
  const text = clipPreviewText(input.text);
  if (text.length < 1) {
    throw new Error("Nothing to preview.");
  }
  const catalog = await getCatalogVoice(input.voiceId, { userId: input.userId });
  if (!catalog) {
    throw new Error("That voice isn't available.");
  }
  if (!isStockProvider(catalog.provider) && !isFishCloneCatalogId(catalog.id)) {
    throw new Error("That narrator isn't supported.");
  }
  const provider = resolveStockAdapter({
    provider: catalog.provider,
    model: catalog.model,
    catalogVoiceId: catalog.id,
  });
  const spoken = applyPronunciationDictionary(text, input.pronunciationEntries ?? []);
  const speed =
    typeof input.speed === "number" && Number.isFinite(input.speed)
      ? Math.min(1.5, Math.max(0.75, input.speed))
      : undefined;
  const result = await provider.synthesize({
    text: spoken,
    voiceId: catalog.providerVoiceId,
    catalogVoiceId: catalog.id,
    language: catalog.locale,
    model: catalog.model,
    speed,
  });
  if (isEmptyOrSilentAudio(result.audio)) {
    throw new Error("Preview audio came back empty.");
  }
  return { audio: result.audio, contentType: result.contentType };
}
