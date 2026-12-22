import { z } from "zod";
import rawVoices from "./voices.json";
import type { CatalogVoice, StockProvider } from "@/lib/tts/types";
import { fetchOpenRouterCatalogVoices } from "./openrouter-catalog";
import { isHdVoice } from "@/lib/tts/premium";
import { isAllowedCatalogVoice } from "./allowlist";
import {
  enrichCatalogVoices,
  type EnrichedCatalogVoice,
} from "@/lib/tts/voice-persona";
import {
  cloneRowIdFromCatalogId,
  clonedVoiceToCatalog,
  isFishCloneCatalogId,
} from "@/lib/tts/fish-clone";
import { getClonedVoiceForUser } from "@/lib/turso/cloned-voices";
import {
  AVA_CATALOG_VOICE_ID,
  LIBBY_CATALOG_VOICE_ID,
} from "@/lib/tts/standard-voice";
import { GEORGE_CATALOG_VOICE_ID, georgeReady } from "@/lib/tts/george-voice";
import { ARTHUR_CATALOG_VOICE_ID, arthurReady } from "@/lib/tts/arthur-voice";
import {
  HEART_CATALOG_VOICE_ID,
  HEART_DISPLAY_NAME,
  heartReady,
} from "@/lib/tts/heart-voice";
import { SOWELL_CATALOG_VOICE_ID, sowellReady } from "@/lib/tts/sowell-voice";
import { DREW_CATALOG_VOICE_ID, drewReady } from "@/lib/tts/drew-voice";

const catalogVoiceSchema = z.object({
  id: z.string(),
  provider: z.enum([
    "google",
    "grok",
    "gemini",
    "openrouter",
    "fish",
    "edge",
    "paradee",
    "sowell",
    "george",
    "heart",
    "drew",
    "arthur",
  ]),
  providerVoiceId: z.string(),
  displayName: z.string(),
  language: z.string(),
  locale: z.string(),
  gender: z.enum(["female", "male", "neutral"]),
  style: z.string(),
  tags: z.array(z.string()),
  latencyClass: z.enum(["fast", "balanced", "quality"]),
  model: z.string(),
  recommendedForLongForm: z.boolean(),
  supportsNativeStream: z.boolean(),
  maxCharsPerRequest: z.number(),
  qualityNotes: z.string().optional(),
  stylePrompt: z.string().optional(),
  accentHint: z
    .enum(["american", "british", "australian", "irish", "other"])
    .optional(),
  usdPerMillionChars: z.number().optional(),
  usdPerAudioHour: z.number().optional(),
});

const staticVoices: CatalogVoice[] = z
  .array(catalogVoiceSchema)
  .parse(rawVoices);

/** App default stock narrator — Drew (fine-tuned Kokoro-82M). */
export const DEFAULT_VOICE_ID = DREW_CATALOG_VOICE_ID;
/** Legacy slim-catalog id. Still resolved for in-flight jobs. */
export const FISH_NARRATOR_VOICE_ID = "fish-narrator";

type CatalogVoiceFilters = {
  provider?: StockProvider | string;
  language?: string;
  gender?: string;
  q?: string;
};

type CatalogVoiceAccess = {
  /** Required to resolve `clone:…` ids (user-scoped). */
  userId?: string | null;
};

function isVoiceAvailable(voice: CatalogVoice): boolean {
  return !isHdVoice(voice);
}

/**
 * Product catalog is Drew, Heart, and Arthur (or George until Arthur is
 * configured), plus Walter when its endpoint is up, plus user clones:
 *   - Drew (`drew`, the default, fine-tuned Kokoro-82M on the CPU app)
 *   - Heart (`heart` → Kokoro `af_heart`, only when configured)
 *   - Arthur (`arthur`, fine-tuned British male, only when configured)
 *   - George (`george` → Kokoro `bm_george`) until Arthur is configured
 *   - Plus Walter (`sowell`, Kokoro pack) when its endpoint is up
 *   - Plus user clones merged in `/api/tts/voices` when `FISH_API_KEY` is set
 *
 * Until Esther's endpoint is set, the list is Drew, Ava, Libby, and the
 * British male (Arthur when configured, otherwise George). After Esther is
 * set, Ava and Libby leave and Esther (`heart`) sits between Drew and that
 * British male. Echomancer Andrew (`echomancer-andrew`, Paradee), Andrew
 * (`standard`, Edge), Ryan, Michelle, Clara, and Randolph stay unlisted.
 * George is unlisted once Arthur is configured. `getCatalogVoice` still
 * resolves those rows for a stored job. A new request that names
 * Echomancer Andrew uses Drew. One that names Ava, Libby, Clara, or
 * Michelle uses Esther only once that endpoint is set; until then Ava and
 * Libby stay on Edge, Clara uses Libby, and Michelle stays on Edge. One
 * that names George or Ryan uses Arthur only once that endpoint is set.
 *
 * Gemini / MiniMax / Fish stock presets are not listed. getCatalogVoice still
 * resolves legacy `fish-narrator` / `or:` / `gemini-*` ids for a stored job.
 */
function listedBritishMaleId(): string {
  return arthurReady() ? ARTHUR_CATALOG_VOICE_ID : GEORGE_CATALOG_VOICE_ID;
}

function listedStockIds(): readonly string[] {
  const british = listedBritishMaleId();
  if (heartReady()) {
    return [DREW_CATALOG_VOICE_ID, HEART_CATALOG_VOICE_ID, british];
  }
  return [
    DREW_CATALOG_VOICE_ID,
    AVA_CATALOG_VOICE_ID,
    LIBBY_CATALOG_VOICE_ID,
    british,
  ];
}

function listSlimDefaultCatalogVoices(): CatalogVoice[] {
  const slim = listedStockIds().map((id) =>
    staticVoices.find((v) => v.id === id)
  ).map((v) => (v ? withHeartName(v) : v)).filter((v): v is CatalogVoice => {
    if (!v) return false;
    if (v.id === GEORGE_CATALOG_VOICE_ID && !georgeReady()) return false;
    if (v.id === ARTHUR_CATALOG_VOICE_ID && !arthurReady()) return false;
    if (v.id === HEART_CATALOG_VOICE_ID && !heartReady()) return false;
    if (v.id === DREW_CATALOG_VOICE_ID && !drewReady()) return false;
    return true;
  });
  const walter = sowellReady()
    ? staticVoices.find((v) => v.id === SOWELL_CATALOG_VOICE_ID)
    : undefined;
  return walter ? [...slim, walter] : slim;
}

function applyFilters(
  voices: CatalogVoice[],
  filters?: CatalogVoiceFilters
): CatalogVoice[] {
  let result = voices.filter(
    (voice) =>
      isAllowedCatalogVoice(voice) &&
      (voice.provider === "fish" ||
        voice.provider === "edge" ||
        voice.provider === "paradee" ||
        voice.provider === "sowell" ||
        voice.provider === "george" ||
        voice.provider === "heart" ||
        voice.provider === "drew" ||
        voice.provider === "arthur" ||
        isVoiceAvailable(voice))
  );
  if (filters?.provider) {
    const p = filters.provider.toLowerCase();
    if (p === "openrouter") {
      result = result.filter((v) => v.provider === "openrouter");
    } else if (
      p === "google" ||
      p === "grok" ||
      p === "gemini" ||
      p === "fish" ||
      p === "edge" ||
      p === "paradee"
    ) {
      result = result.filter((v) => v.provider === p);
    } else {
      result = result.filter(
        (v) =>
          v.model.toLowerCase().startsWith(`${p}/`) ||
          v.tags.some((t) => t.toLowerCase() === p)
      );
    }
  }
  if (filters?.language) {
    const lang = filters.language.toLowerCase();
    result = result.filter(
      (v) =>
        v.language.toLowerCase().includes(lang) ||
        v.locale.toLowerCase().includes(lang)
    );
  }
  if (filters?.gender) {
    result = result.filter((v) => v.gender === filters.gender);
  }
  if (filters?.q) {
    const q = filters.q.toLowerCase();
    result = result.filter(
      (v) =>
        v.displayName.toLowerCase().includes(q) ||
        v.tags.some((t) => t.includes(q)) ||
        v.style.toLowerCase().includes(q) ||
        v.providerVoiceId.toLowerCase().includes(q) ||
        v.locale.toLowerCase().includes(q) ||
        v.model.toLowerCase().includes(q) ||
        (v.qualityNotes?.toLowerCase().includes(q) ?? false)
    );
  }
  return result;
}

/** Slim catalog. Esther off: Drew, Ava, Libby, and the British male. Esther on: Drew, Esther, and the British male. The British male is Arthur when that endpoint is set, otherwise George. Walter is appended when configured. Clones are merged at the voices API. */
export async function listCatalogVoices(
  filters?: CatalogVoiceFilters
): Promise<EnrichedCatalogVoice[]> {
  return enrichCatalogVoices(
    applyFilters(listSlimDefaultCatalogVoices(), filters)
  );
}

export async function getCatalogVoice(
  id: string,
  access?: CatalogVoiceAccess
): Promise<CatalogVoice | undefined> {
  if (isFishCloneCatalogId(id)) {
    const rowId = cloneRowIdFromCatalogId(id);
    if (!rowId || !access?.userId) return undefined;
    const row = await getClonedVoiceForUser(access.userId, rowId);
    return row ? clonedVoiceToCatalog(row) : undefined;
  }
  if (id === FISH_NARRATOR_VOICE_ID || id.startsWith("or:fish-audio/")) {
    const fish = staticVoices.find((v) => v.id === FISH_NARRATOR_VOICE_ID);
    if (fish && id === FISH_NARRATOR_VOICE_ID) {
      return publishCatalogVoice(fish);
    }
  }
  if (id.startsWith("or:")) {
    try {
      const live = await fetchOpenRouterCatalogVoices();
      const hit = live.find((v) => v.id === id);
      // HD rows stay resolvable so job create, preview, live, and take-home
      // can refuse them with 403. The list filter is what keeps them unlisted.
      if (hit && isAllowedCatalogVoice(hit)) {
        return publishCatalogVoice(hit);
      }
    } catch {
      /* fall through */
    }
  }
  const voice = staticVoices.find((v) => v.id === id);
  if (!voice || !isAllowedCatalogVoice(voice)) {
    return undefined;
  }
  if (
    voice.id === SOWELL_CATALOG_VOICE_ID ||
    voice.id === GEORGE_CATALOG_VOICE_ID ||
    voice.id === ARTHUR_CATALOG_VOICE_ID ||
    voice.id === HEART_CATALOG_VOICE_ID ||
    voice.id === DREW_CATALOG_VOICE_ID
  ) {
    const ready =
      voice.id === SOWELL_CATALOG_VOICE_ID
        ? sowellReady()
        : voice.id === GEORGE_CATALOG_VOICE_ID
          ? georgeReady()
          : voice.id === ARTHUR_CATALOG_VOICE_ID
            ? arthurReady()
            : voice.id === HEART_CATALOG_VOICE_ID
              ? heartReady()
              : drewReady();
    if (!ready) return undefined;
  }
  return publishCatalogVoice(voice);
}

function publishCatalogVoice(voice: CatalogVoice): EnrichedCatalogVoice {
  return enrichCatalogVoices([withHeartName(voice)])[0]!;
}

/** The listed name is the one constant, not the JSON string. */
function withHeartName(voice: CatalogVoice): CatalogVoice {
  if (voice.id !== HEART_CATALOG_VOICE_ID) return voice;
  return { ...voice, displayName: HEART_DISPLAY_NAME };
}

/**
 * Fallback narrator when a request names no voice — Drew.
 *
 * Drew is the product default. A no-voice request names Drew even when the
 * endpoint is unset; the job route then fails closed (`DREW_NOT_CONFIGURED`)
 * instead of storing a row on a retired Edge voice. Esther (catalog id
 * `heart`) is chosen only when a request names her, or names Ava, Libby,
 * Clara, or Michelle after her endpoint is set.
 */
export function getDefaultCatalogVoice(): CatalogVoice {
  const chosen =
    staticVoices.find((v) => v.id === DEFAULT_VOICE_ID) ?? staticVoices[0]!;
  return publishCatalogVoice(chosen);
}
