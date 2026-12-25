/**
 * User-scoped Fish Audio cloned voices → catalog cards.
 */

import type { CatalogVoice } from "@/lib/tts/types";
import {
  enrichCatalogVoice,
  type EnrichedCatalogVoice,
} from "@/lib/tts/voice-persona";
import { FISH_NATIVE_FREE_MODEL } from "@/lib/tts/providers/fish";
import { isCuratedFishStockVoice } from "@/lib/tts/curated-fish-stock";
import { isBaselineStockCatalogId } from "@/lib/tts/standard-voice";
import {
  CLONE_ACCENT_LOCALE,
  parseCloneAccent,
} from "@/lib/tts/clone-accent";

export const CLONE_ID_PREFIX = "clone:";

/** Stored in `cloned_voices.model` for clones created without Fish. */
export const CLONE_MODEL_OMNIVOICE = "omnivoice";

/**
 * Local `fish_voice_id` for a new clone. The column stays NOT NULL, and
 * OmniVoice still looks the row up by this value. It is not a Fish
 * `reference_id`.
 */
export function localCloneVoiceId(cloneRowId: string): string {
  return `omni:${cloneRowId}`;
}

/** True when `fish_voice_id` is a local OmniVoice id, not a Fish reference. */
export function isLocalCloneVoiceId(voiceId: string | null | undefined): boolean {
  return Boolean(voiceId?.startsWith("omni:"));
}

export type ClonedVoiceRow = {
  id: string;
  user_id: string;
  fish_voice_id: string;
  title: string;
  sample_storage_path: string | null;
  state: string;
  model: string;
  /** Catalog label. Missing rows are treated as American. */
  accent: string | null;
  /** `youtube` when the sample came from a clip. Null for a file upload. */
  source_kind: string | null;
  source_url: string | null;
  source_start_sec: number | null;
  source_end_sec: number | null;
  source_consented_at: number | null;
  /** Spoken text of the reference clip; needed by OmniVoice. */
  reference_transcript: string | null;
  /**
   * Storage key of a clip this clone can already play, or `""` after a miss.
   * Null or absent means the list has not looked yet.
   */
  preview_storage_path?: string | null;
  /** Unix seconds of the last miss. A hit clears it. */
  preview_probed_at?: number | null;
  created_at: number;
  deleted_at: number | null;
};

export function isFishCloneCatalogId(id: string | null | undefined): boolean {
  return Boolean(id?.startsWith(CLONE_ID_PREFIX));
}

export function catalogIdForClone(cloneRowId: string): string {
  return `${CLONE_ID_PREFIX}${cloneRowId}`;
}

export function cloneRowIdFromCatalogId(catalogId: string): string | null {
  if (!catalogId.startsWith(CLONE_ID_PREFIX)) return null;
  return catalogId.slice(CLONE_ID_PREFIX.length) || null;
}

export function isFishCloneVoice(voice: {
  id?: string | null;
  provider?: string | null;
  providerVoiceId?: string | null;
  tags?: string[] | null;
}): boolean {
  if (isCuratedFishStockVoice(voice)) return false;
  if (isBaselineStockCatalogId(voice.id)) return false;
  if (voice.provider === "fish") return true;
  if (voice.id && isFishCloneCatalogId(voice.id)) return true;
  return Boolean(voice.tags?.some((t) => t.toLowerCase() === "cloned"));
}

export function clonedVoiceToCatalog(row: ClonedVoiceRow): EnrichedCatalogVoice {
  const accent = parseCloneAccent(row.accent);
  const base: CatalogVoice = {
    id: catalogIdForClone(row.id),
    provider: "fish",
    providerVoiceId: row.fish_voice_id,
    displayName: row.title,
    language: "English",
    locale: CLONE_ACCENT_LOCALE[accent],
    gender: "neutral",
    style: "cloned",
    tags: ["cloned", "custom"],
    latencyClass: "balanced",
    model: row.model || FISH_NATIVE_FREE_MODEL,
    recommendedForLongForm: true,
    supportsNativeStream: true,
    maxCharsPerRequest: 8000,
    usdPerMillionChars: 0,
    accentHint: accent,
    qualityNotes: "Your cloned voice.",
    createdAt: row.created_at,
  };
  return enrichCatalogVoice(base);
}
