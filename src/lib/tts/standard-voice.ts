/**
 * Stock narrators shown in the slim catalog.
 *
 *   Drew      → fine-tuned Kokoro-82M, own kmodel (catalog id `drew`, default)
 *   Esther    → Kokoro `af_heart` (catalog id `heart`) when that endpoint is set
 *   Arthur    → fine-tuned British male Kokoro when that endpoint is set
 *   George    → Kokoro `bm_george` until Arthur is configured
 *
 * **Andrew is retired.** Catalog id `standard` was Edge
 * `en-US-AndrewNeural`. Drew replaced him: it is the default for new books
 * and the only US male on the list. `standard` is kept as an **unlisted
 * legacy id** so a book already stored as Andrew keeps playing on Edge — its
 * row is never rewritten and never re-spoken. A *new* request or saved pick
 * that names Andrew/`standard` lands on Drew (`coercePlainCatalogVoiceId`),
 * because that is the same narrator slot with the successor voice.
 *
 * **Echomancer Andrew is retired the same way.** Catalog id
 * `echomancer-andrew` was the self-hosted Paradee student. It stays an
 * unlisted legacy id: a book already stored with it still resolves, plays,
 * and is never rewritten or re-spoken. A new request or saved pick that
 * names it lands on Drew. The Paradee adapter stays for those stored rows.
 *
 * Ryan is unlisted for the same reason. A new request that names him uses
 * Arthur once that endpoint is set, and George until then.
 *
 * **George stays listed until Arthur is configured.** Catalog id `george`
 * (Kokoro `bm_george`) remains on the picker, and a new request that names
 * him stays on George, until `ARTHUR_ENABLED`, `ARTHUR_URL`, and
 * `ARTHUR_TOKEN` are set. After that he is unlisted and a new request or
 * saved pick lands on Arthur. A book already stored as George still
 * resolves, plays, and is never rewritten or re-spoken.
 *
 * **Ava and Libby stay listed until Esther is configured.** Catalog ids
 * `ava` (Edge `en-US-AvaNeural`) and `libby` (Edge `en-GB-LibbyNeural`)
 * remain on the picker, and a new request that names either stays on Edge,
 * until `HEART_ENABLED`, `HEART_URL`, and `HEART_TOKEN` are set. After that
 * they are unlisted and a new request or saved pick lands on Esther
 * (catalog id `heart`). A book already stored with either still resolves,
 * plays, and is never rewritten or re-spoken. Until Esther is configured,
 * a new request that names Clara uses Libby and one that names Michelle
 * stays on Edge. After that, both land on Esther. A stored Clara book stays
 * on Fish. A stored Michelle book stays on Edge. One that names Randolph or
 * a Google Cloud voice uses Drew. Do not add rejected Edge females
 * (Jenny, Sonia, Aria) or Ava Dragon HD.
 *
 * Customer UI uses these product names only — never raw vendor ids.
 * User clones stay on the Fish `clone:<uuid>` path.
 */

import {
  CLARA_CATALOG_VOICE_ID,
  CLARA_FISH_REFERENCE_ID,
  curatedFishDisplayName,
} from "@/lib/tts/curated-fish-stock";
import { HEART_DISPLAY_NAME } from "@/lib/tts/heart-voice";
import {
  ARTHUR_VOICE_ID,
  DREW_VOICE_ID,
  KOKORO_GEORGE_VOICE_ID,
  KOKORO_HEART_VOICE_ID,
} from "@/lib/tts/kokoro-voice-ids";

/** Retired Edge Andrew. Unlisted; stored Andrew books still resolve to it. */
export const STANDARD_CATALOG_VOICE_ID = "standard";
/** The app default narrator. Alias of `DREW_VOICE_ID`, exported for callers. */
export const DREW_CATALOG_VOICE_ID = DREW_VOICE_ID;
/**
 * Retired Paradee student. Unlisted; a stored Echomancer Andrew book still
 * resolves to it and is never rewritten. A new request uses Drew.
 */
export const ECHOMANCER_ANDREW_CATALOG_VOICE_ID = "echomancer-andrew";
/**
 * Edge Ava. Listed until Esther is configured. A stored Ava book still
 * resolves to it and is never rewritten. A new request uses Esther only
 * once that endpoint is set.
 */
export const AVA_CATALOG_VOICE_ID = "ava";
/**
 * Edge Libby. Listed until Esther is configured. A stored Libby book still
 * resolves to it and is never rewritten. A new request uses Esther only
 * once that endpoint is set.
 */
export const LIBBY_CATALOG_VOICE_ID = "libby";
export const RYAN_CATALOG_VOICE_ID = "ryan";
/**
 * Not listed. A stored Michelle book still resolves on Edge. A new request
 * stays on Edge until Esther is configured, then uses Esther.
 */
export const MICHELLE_CATALOG_VOICE_ID = "michelle";
/** Old catalog id. New requests and saved picks use Andrew. */
export const RANDOLPH_CATALOG_VOICE_ID = "randolph";
export { CLARA_CATALOG_VOICE_ID, CLARA_FISH_REFERENCE_ID };

/**
 * Edge females auditioned and rejected. Esther replaces Ava and Libby
 * once her endpoint is set.
 * Dragon HD Ava is a different voice and is not on the free Edge route.
 */
export const REJECTED_EDGE_FEMALE_LABELS = [
  "Jenny",
  "Emma",
  "Sonia",
  "Aria",
] as const;

/** Auditioned but not approved — do not add to the slim picker. */
export const UNSHIPPED_STOCK_LABELS = ["Helen"] as const;

/**
 * Picker order for every id the voices API might send. The server omits
 * the ones that are not live. Esther off: Drew, Ava, Libby, Arthur or
 * George. Esther on: Drew, Esther (`heart`), Arthur or George. Walter is
 * appended when listed. George stays in this order so a list that still
 * sends him can place the card; once Arthur is listed, George is omitted.
 */
export const SLIM_STOCK_VOICE_IDS = [
  DREW_CATALOG_VOICE_ID,
  AVA_CATALOG_VOICE_ID,
  LIBBY_CATALOG_VOICE_ID,
  KOKORO_HEART_VOICE_ID,
  ARTHUR_VOICE_ID,
  "george",
] as const;

export const ANDREW_NEURAL_VOICE_ID = "en-US-AndrewNeural";
export const AVA_NEURAL_VOICE_ID = "en-US-AvaNeural";
export const LIBBY_NEURAL_VOICE_ID = "en-GB-LibbyNeural";
export const RYAN_NEURAL_VOICE_ID = "en-GB-RyanNeural";
export const MICHELLE_NEURAL_VOICE_ID = "en-US-MichelleNeural";
/**
 * Retired Google Cloud ids. Stored jobs may still name them. New synthesis
 * does not call Google.
 */
export const RANDOLPH_GOOGLE_VOICE_ID = "en-GB-Neural2-O";
export const RANDOLPH_GOOGLE_VOICE_ID_LEGACY = "en-GB-Neural2-B";

export const STANDARD_MODEL = `edge/${ANDREW_NEURAL_VOICE_ID}`;
export const AVA_MODEL = `edge/${AVA_NEURAL_VOICE_ID}`;
export const LIBBY_MODEL = `edge/${LIBBY_NEURAL_VOICE_ID}`;
export const RYAN_MODEL = `edge/${RYAN_NEURAL_VOICE_ID}`;
export const MICHELLE_MODEL = `edge/${MICHELLE_NEURAL_VOICE_ID}`;

/** Legacy slim-catalog id — still resolved for in-flight jobs. */
export const FISH_NARRATOR_VOICE_ID = "fish-narrator";

export const STOCK_DISPLAY_NAMES = {
  [DREW_CATALOG_VOICE_ID]: "Drew",
  /**
   * The retired Edge row. A book stored as Andrew still shows his name; the
   * picker never lists it, so this string is only read for that stored book.
   */
  [STANDARD_CATALOG_VOICE_ID]: "Andrew",
  /**
   * The retired Paradee row. A book stored as Echomancer Andrew still shows
   * this name; the picker never lists it.
   */
  [ECHOMANCER_ANDREW_CATALOG_VOICE_ID]: "Echomancer Andrew",
  [AVA_CATALOG_VOICE_ID]: "Ava",
  [LIBBY_CATALOG_VOICE_ID]: "Libby",
  [KOKORO_HEART_VOICE_ID]: HEART_DISPLAY_NAME,
  [RYAN_CATALOG_VOICE_ID]: "Ryan",
  [MICHELLE_CATALOG_VOICE_ID]: "Michelle",
  [CLARA_CATALOG_VOICE_ID]: "Clara",
  [RANDOLPH_CATALOG_VOICE_ID]: "Randolph",
  /** Internal id kept for stored books; the listed name is Walter. */
  sowell: "Walter",
  [KOKORO_GEORGE_VOICE_ID]: "George",
  [ARTHUR_VOICE_ID]: "Arthur",
} as const;

export type SlimStockVoiceId = (typeof SLIM_STOCK_VOICE_IDS)[number];

type VoiceHint = {
  id?: string | null;
  provider?: string | null;
  providerVoiceId?: string | null;
  model?: string | null;
};

function haystack(voice: VoiceHint): string {
  return `${voice.id || ""} ${voice.providerVoiceId || ""} ${voice.model || ""}`.toLowerCase();
}

export function isStandardCatalogId(id?: string | null): boolean {
  return id === STANDARD_CATALOG_VOICE_ID;
}

/**
 * Drew. Its own catalog id and provider both identify it, so a stored Andrew
 * row (edge, `en-US-AndrewNeural`) is never mistaken for Drew.
 */
export function isDrewVoice(voice: VoiceHint): boolean {
  if (voice.id === DREW_CATALOG_VOICE_ID) return true;
  return (voice.provider || "").toLowerCase() === "drew";
}

/**
 * Walter, the Kokoro voice pack. Internal id `sowell` is kept so stored
 * books and picks keep resolving; only the listed name changed.
 */
export function isWalterVoice(voice: VoiceHint): boolean {
  if (voice.id === "sowell") return true;
  return (voice.provider || "").toLowerCase() === "sowell";
}

export function isGeorgeVoice(voice: VoiceHint): boolean {
  if (voice.id === KOKORO_GEORGE_VOICE_ID) return true;
  return (voice.provider || "").toLowerCase() === "george";
}

export function isArthurVoice(voice: VoiceHint): boolean {
  if (voice.id === ARTHUR_VOICE_ID) return true;
  return (voice.provider || "").toLowerCase() === "arthur";
}

export function isHeartVoice(voice: VoiceHint): boolean {
  if (voice.id === KOKORO_HEART_VOICE_ID) return true;
  return (voice.provider || "").toLowerCase() === "heart";
}

export function stockDisplayName(id?: string | null): string | null {
  if (!id) return null;
  return (
    (STOCK_DISPLAY_NAMES as Record<string, string>)[id] ??
    curatedFishDisplayName(id)
  );
}

/**
 * The retired Paradee row. Its own catalog id, provider and model prefix all
 * identify a stored book, so it is never mistaken for the Edge `standard`
 * row or for Drew. A new request is coerced to Drew before it is inserted.
 */
export function isEchomancerAndrewVoice(voice: VoiceHint): boolean {
  if (voice.id === ECHOMANCER_ANDREW_CATALOG_VOICE_ID) return true;
  if ((voice.provider || "").toLowerCase() === "paradee") return true;
  return (voice.model || "").toLowerCase().startsWith("paradee/");
}

/**
 * The retired Edge `standard` row. A stored Andrew book still resolves this;
 * a new request naming Andrew is coerced to Drew before it gets here.
 */
export function isStandardVoice(voice: VoiceHint): boolean {
  if (isEchomancerAndrewVoice(voice)) return false;
  if (isDrewVoice(voice)) return false;
  if (isStandardCatalogId(voice.id)) return true;
  if (voice.providerVoiceId === ANDREW_NEURAL_VOICE_ID) return true;
  const model = (voice.model || "").toLowerCase();
  return model.includes("en-us-andrewneural");
}

export function isAvaVoice(voice: VoiceHint): boolean {
  if (voice.id === AVA_CATALOG_VOICE_ID) return true;
  if (voice.providerVoiceId === AVA_NEURAL_VOICE_ID) return true;
  return haystack(voice).includes("en-us-avaneural");
}

export function isLibbyVoice(voice: VoiceHint): boolean {
  if (voice.provider === "fish") return false;
  if (voice.id === LIBBY_CATALOG_VOICE_ID) return true;
  if (voice.providerVoiceId === LIBBY_NEURAL_VOICE_ID) return true;
  return haystack(voice).includes("en-gb-libbyneural");
}

export function isRyanVoice(voice: VoiceHint): boolean {
  if (voice.provider === "fish" || voice.provider === "google") return false;
  if (voice.id === RYAN_CATALOG_VOICE_ID) return true;
  if (voice.providerVoiceId === RYAN_NEURAL_VOICE_ID) return true;
  return haystack(voice).includes("en-gb-ryanneural");
}

export function isMichelleVoice(voice: VoiceHint): boolean {
  if (voice.id === MICHELLE_CATALOG_VOICE_ID) return true;
  if (voice.providerVoiceId === MICHELLE_NEURAL_VOICE_ID) return true;
  return haystack(voice).includes("en-us-michelleneural");
}

export function isRandolphVoice(voice: VoiceHint): boolean {
  if (voice.provider === "fish") return false;
  if (voice.id === RANDOLPH_CATALOG_VOICE_ID) return true;
  if (
    voice.providerVoiceId === RANDOLPH_GOOGLE_VOICE_ID ||
    voice.providerVoiceId === RANDOLPH_GOOGLE_VOICE_ID_LEGACY
  ) {
    return true;
  }
  const hay = haystack(voice);
  return hay.includes("en-gb-neural2-o") || hay.includes("en-gb-neural2-b");
}

/**
 * Andrew / Ava / Libby / Ryan — free Edge Read Aloud path. Legacy Michelle too.
 * A row already stored as Fish stays on Fish. Drew and the Kokoro voices have
 * their own providers and are never Edge. A new request that names Ava or
 * Libby is coerced to Heart before it is inserted, so this still matches a
 * stored row.
 */
export function isEdgeStockVoice(voice: VoiceHint): boolean {
  if (voice.provider === "fish") return false;
  if (voice.provider === "sowell" || voice.id === "sowell") return false;
  if (voice.provider === "george" || voice.id === "george") return false;
  if (voice.provider === "arthur" || voice.id === ARTHUR_VOICE_ID) return false;
  if (voice.provider === "heart" || voice.id === KOKORO_HEART_VOICE_ID) return false;
  if (voice.provider === "drew" || voice.id === DREW_CATALOG_VOICE_ID) return false;
  if (isEchomancerAndrewVoice(voice)) return false;
  if (
    isStandardVoice(voice) ||
    isAvaVoice(voice) ||
    isLibbyVoice(voice) ||
    isRyanVoice(voice) ||
    isMichelleVoice(voice)
  ) {
    return true;
  }
  if (voice.provider === "edge") return true;
  return (voice.model || "").toLowerCase().startsWith("edge/");
}

export function isSlimStockVoiceId(id?: string | null): boolean {
  return Boolean(id && (SLIM_STOCK_VOICE_IDS as readonly string[]).includes(id));
}

export type EdgeBrowserTarget = {
  shortName: string;
  locale: string;
  neuralId: string;
};

/** Browser Web Speech match for an Edge stock voice. A stored Randolph row skips this. */
export function edgeBrowserTarget(voice: VoiceHint): EdgeBrowserTarget | null {
  if (voice.provider === "fish" || voice.provider === "google") return null;
  if (isRyanVoice(voice)) {
    return {
      shortName: "Ryan",
      locale: "en-GB",
      neuralId: RYAN_NEURAL_VOICE_ID,
    };
  }
  if (isLibbyVoice(voice)) {
    return {
      shortName: "Libby",
      locale: "en-GB",
      neuralId: LIBBY_NEURAL_VOICE_ID,
    };
  }
  if (isAvaVoice(voice)) {
    return {
      shortName: "Ava",
      locale: "en-US",
      neuralId: AVA_NEURAL_VOICE_ID,
    };
  }
  if (isMichelleVoice(voice)) {
    return {
      shortName: "Michelle",
      locale: "en-US",
      neuralId: MICHELLE_NEURAL_VOICE_ID,
    };
  }
  if (isStandardVoice(voice) || isEdgeStockVoice(voice)) {
    return {
      shortName: "Andrew",
      locale: "en-US",
      neuralId: ANDREW_NEURAL_VOICE_ID,
    };
  }
  return null;
}

const EXPRESSIVE_TAIL =
  /(?:\s*\(\s*expressive\s*\)|[-_:\s]+expressive)\s*$/i;

const PLAIN_ID_ALIASES: Record<string, string> = {
  /**
   * Andrew is retired. A new request or saved pick that names him lands on
   * his successor, Drew. A stored book keeps its `standard` row untouched.
   */
  andrew: DREW_CATALOG_VOICE_ID,
  drew: DREW_CATALOG_VOICE_ID,
  /**
   * Echomancer Andrew is retired. A new request or saved pick that names the
   * Paradee id lands on Drew. A stored book keeps its row untouched.
   */
  "echomancer-andrew": DREW_CATALOG_VOICE_ID,
  "echomancer andrew": DREW_CATALOG_VOICE_ID,
  /**
   * Ava and Libby stay themselves until Esther is listed. Clara stays on
   * Libby in that same gap, which is where a new Clara request already
   * landed. Michelle stays Michelle. `{ heart: true }` moves all four.
   */
  ava: AVA_CATALOG_VOICE_ID,
  libby: LIBBY_CATALOG_VOICE_ID,
  clara: LIBBY_CATALOG_VOICE_ID,
  michelle: MICHELLE_CATALOG_VOICE_ID,
  heart: KOKORO_HEART_VOICE_ID,
  af_heart: KOKORO_HEART_VOICE_ID,
  ryan: "george",
  george: "george",
  bm_george: "george",
  arthur: ARTHUR_VOICE_ID,
  sowell: "sowell",
  walter: "sowell",
  randolph: DREW_CATALOG_VOICE_ID,
  standard: DREW_CATALOG_VOICE_ID,
};

/**
 * Saved picks and new job requests that still name an Expressive variant
 * land on the matching plain stock id. A bare "expressive" is Drew.
 * A request that still says Andrew, Echomancer Andrew, or Randolph uses
 * Drew. One that says Ryan uses George until Arthur is set, and Arthur
 * after that. Ava, Libby, Clara, and Michelle stay on their Edge (Clara
 * on Libby) until `heart` is set, and then use Esther. George stays
 * George until `arthur` is set. A stored book is not coerced: this runs
 * before insert and on a saved pick, never on a row.
 */
export type CoerceCatalogOptions = {
  /** Move Ava, Libby, Clara, and Michelle onto Esther. Off until she is listed. */
  heart?: boolean;
  /** Move George and Ryan onto Arthur. Off until he is listed. */
  arthur?: boolean;
};

const ESTHER_SUCCESSOR_KEYS = new Set([
  "ava",
  "libby",
  "clara",
  "michelle",
  "heart",
  "af_heart",
]);

const ARTHUR_SUCCESSOR_KEYS = new Set(["george", "ryan", "arthur", "bm_george"]);

export function coercePlainCatalogVoiceId(
  raw: string,
  options?: CoerceCatalogOptions
): string {
  const stripped = raw.trim().replace(EXPRESSIVE_TAIL, "").trim();
  if (!stripped || /^expressive$/i.test(stripped)) {
    return DREW_CATALOG_VOICE_ID;
  }
  const key = stripped.toLowerCase();
  if (options?.heart && ESTHER_SUCCESSOR_KEYS.has(key)) {
    return KOKORO_HEART_VOICE_ID;
  }
  if (options?.arthur && ARTHUR_SUCCESSOR_KEYS.has(key)) {
    return ARTHUR_VOICE_ID;
  }
  return PLAIN_ID_ALIASES[key] ?? stripped;
}

/**
 * Listed stock plus legacy Ava / Libby / Michelle / Randolph / Andrew /
 * Echomancer Andrew. Not Clara, not a user clone. `standard`,
 * `echomancer-andrew`, `ava`, and `libby` are here because a stored book
 * with any of those ids is still stock.
 */
export function isBaselineStockCatalogId(id?: string | null): boolean {
  return (
    id === DREW_CATALOG_VOICE_ID ||
    id === STANDARD_CATALOG_VOICE_ID ||
    id === ECHOMANCER_ANDREW_CATALOG_VOICE_ID ||
    id === AVA_CATALOG_VOICE_ID ||
    id === LIBBY_CATALOG_VOICE_ID ||
    id === RYAN_CATALOG_VOICE_ID ||
    id === "george" ||
    id === ARTHUR_VOICE_ID ||
    id === KOKORO_HEART_VOICE_ID ||
    id === "sowell" ||
    id === MICHELLE_CATALOG_VOICE_ID ||
    id === RANDOLPH_CATALOG_VOICE_ID
  );
}

export type PlainStockLock = {
  provider: "edge";
  providerVoiceId: string;
  model: string;
};

/** True for a stored Google Cloud row. New synthesis must not call that API. */
export function isRetiredGoogleSynthesis(input: {
  provider?: string | null;
  providerVoiceId?: string | null;
}): boolean {
  if ((input.provider || "").toLowerCase() === "google") return true;
  const voice = (input.providerVoiceId || "").toLowerCase();
  return (
    voice === RANDOLPH_GOOGLE_VOICE_ID.toLowerCase() ||
    voice === RANDOLPH_GOOGLE_VOICE_ID_LEGACY.toLowerCase()
  );
}

/** Edge card for a baseline stock id. Clara, Randolph, and clones are not locked. */
export function plainStockLock(id?: string | null): PlainStockLock | null {
  if (id === STANDARD_CATALOG_VOICE_ID) {
    return {
      provider: "edge",
      providerVoiceId: ANDREW_NEURAL_VOICE_ID,
      model: STANDARD_MODEL,
    };
  }
  if (id === AVA_CATALOG_VOICE_ID) {
    return {
      provider: "edge",
      providerVoiceId: AVA_NEURAL_VOICE_ID,
      model: AVA_MODEL,
    };
  }
  if (id === LIBBY_CATALOG_VOICE_ID) {
    return {
      provider: "edge",
      providerVoiceId: LIBBY_NEURAL_VOICE_ID,
      model: LIBBY_MODEL,
    };
  }
  if (id === RYAN_CATALOG_VOICE_ID) {
    return {
      provider: "edge",
      providerVoiceId: RYAN_NEURAL_VOICE_ID,
      model: RYAN_MODEL,
    };
  }
  if (id === MICHELLE_CATALOG_VOICE_ID) {
    return {
      provider: "edge",
      providerVoiceId: MICHELLE_NEURAL_VOICE_ID,
      model: MICHELLE_MODEL,
    };
  }
  return null;
}

/** Drop a leftover "(Expressive)" label from a stored or requested voice name. */
export function stripExpressiveLabel(name: string): string {
  return name.replace(/\s*\(\s*expressive\s*\)/gi, "").replace(/\s+/g, " ").trim();
}
