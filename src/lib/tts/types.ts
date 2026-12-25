/**
 * Stock TTS types — slim catalog (Drew / Heart / Arthur, plus Walter
 * when configured) + Fish clones
 * + optional OpenRouter / direct adapters.
 * Echomancer Andrew (`echomancer-andrew`, Paradee) is an unlisted legacy id.
 * Premium HD models stay gated.
 */

export type StockProvider =
  | "google"
  | "grok"
  | "gemini"
  | "openrouter"
  /** Direct Fish Audio — leftover Fish books, Clara, and fish-narrator */
  | "fish"
  /**
   * Microsoft Edge online TTS — stored Andrew, Ava, Libby, Ryan, and
   * Michelle rows. New requests that name Ava or Libby use Heart.
   */
  | "edge"
  /**
   * Self-hosted Paradee v1.1 int8 ONNX student. Unlisted. A book already
   * stored as Echomancer Andrew still speaks here, behind
   * `scripts/paradee/server.py`. A new request uses Drew.
   */
  | "paradee"
  /**
   * Walter (internal id `sowell`), a Kokoro-82M voice pack. Modal CPU,
   * scale to zero. Not the Contabo worker and not an OpenRouter voice.
   */
  | "sowell"
  /**
   * Drew, a fine-tuned Kokoro-82M with its own kmodel. Modal CPU, scale to zero.
   * Not the Sowell/Walter pack, not stock Kokoro, and not Edge Andrew.
   */
  | "drew"
  /**
   * Arthur, a 70/30 Screwtape-stock Kokoro-82M blend with his own voice pack. British phonemes,
   * length-bucketed voice pack, speed 1.0.
   */
  | "arthur"
  /**
   * Heart, Kokoro-82M af_heart on the same Modal CPU app. American phonemes,
   * stock base model. Not Drew's fine-tune and not the Walter pack.
   */
  | "heart";
export type TtsProvider = StockProvider;

export type GenerationMode = "stock";
export type JobKind = "stream" | "takehome";

export type LatencyClass = "fast" | "balanced" | "quality";
export type Gender = "female" | "male" | "neutral";
export type CatalogAccent =
  | "american"
  | "british"
  | "australian"
  | "irish"
  | "other";

export interface CatalogVoice {
  id: string;
  provider: StockProvider;
  /** Provider-native voice id (e.g. en-US-Neural2-J, Eve, Kore) */
  providerVoiceId: string;
  displayName: string;
  language: string;
  locale: string;
  gender: Gender;
  style: string;
  tags: string[];
  latencyClass: LatencyClass;
  /** Model/tier used for pricing + synthesis */
  model: string;
  recommendedForLongForm: boolean;
  supportsNativeStream: boolean;
  maxCharsPerRequest: number;
  qualityNotes?: string;
  /** Steering prompt (accent / delivery) for Gemini-style engines */
  stylePrompt?: string;
  /**
   * Explicit accent from catalog expansion (trusted over inference).
   * Prevents locale leftovers / tag bleed from mislabeling cards.
   */
  accentHint?: CatalogAccent;
  /** Approx USD per million characters (character-billed engines) */
  usdPerMillionChars?: number;
  /** Approx USD per audio hour (token-billed engines like Gemini TTS) */
  usdPerAudioHour?: number;
  /** Unix seconds or milliseconds. Set for a user's clone so duplicate names can show a date. */
  createdAt?: number | null;
  /**
   * Same-origin path for a stored clone sample. The preview route still
   * checks the session. This is not a signed storage URL.
   */
  previewUrl?: string;
}

export interface SynthesizeInput {
  text: string;
  voiceId: string;
  language?: string;
  model?: string;
  speed?: number;
  /**
   * Fish `chunk_length` (100–300). Whole book sends 300 so each request
   * batches more text; live omits it (API default 300, TTFA via `balanced`).
   */
  chunkLength?: number;
  /** Optional style / system prompt for Gemini-style engines */
  stylePrompt?: string;
  /** Optional abort signal for stream cancellation */
  signal?: AbortSignal;
  /**
   * Fish HTTP TTS latency. Whole-book section 0 uses `balanced` (lower TTFA);
   * later sections use `normal` (stable quality). Live Listen / Live Stream
   * stay `balanced`.
   */
  latency?: "low" | "normal" | "balanced";
  /**
   * Catalog card id when known. Direct Fish only sends `reference_id` for
   * session clones (`clone:…`). Stock Narrator / OpenRouter catalog UUIDs
   * must not be posted as native Fish references.
   */
  catalogVoiceId?: string | null;
  /**
   * Take-home job id, when this call is a section of a book. A job that does
   * not fit the Modal clone budget is blocked so later sections use the
   * fallback voice too.
   */
  jobId?: string;
  /**
   * Clone engine this book is committed to (`jobs.provider_pin`). When set,
   * the adapter uses only that engine; `allowFallback` decides whether a
   * failure surfaces instead of silently switching narrator.
   */
  cloneProviderPin?: string | null;
  /**
   * Default true. A take-home book sets false once its first section has
   * rendered, so a later failure is a visible error rather than a voice change.
   */
  allowFallback?: boolean;
  /** Retry generation for this section; part of the render seed. */
  seedEpoch?: number;
  /** Take-home section index. Sent to the Kokoro CPU app and its request log. Not spoken. */
  sectionIndex?: number;
  /**
   * Short Studio audition. Cache-identity headers (runtime, speed,
   * pronunciation) decide whether a take may be stored. A preview is not
   * stored, so those checks stay off this path.
   */
  audition?: boolean;
  /**
   * OmniVoice pause keep. Sparse keeps 0.5 s; anything else keeps 0.65 s.
   * The wave path already sends this. The per-section path must send it too,
   * or a cache miss recaps a sparse book as normal.
   */
  pauseStyle?: string | null;
}

export interface SynthesizeResult {
  audio: Buffer;
  contentType: string;
  durationHintSeconds?: number;
  /**
   * The podcast-chain MP3 of `audio`, mastered where it was synthesized
   * (Kokoro container, `KOKORO_CONTAINER_MASTER=1`). Absent everywhere else.
   */
  mastered?: Buffer;
  /**
   * OmniVoice only. False when the container pause-capped the take and did
   * not attest the current edge trim. That audio can still play; it must
   * not be stored under the `-edge55` cache key.
   */
  cacheable?: boolean;
}

export interface TtsProviderAdapter {
  id: StockProvider;
  synthesize(input: SynthesizeInput): Promise<SynthesizeResult>;
  synthesizeStream(input: SynthesizeInput): AsyncIterable<Uint8Array>;
  /** Expected content type for stream output (defaults to audio/mpeg) */
  streamContentType?: string | ((model?: string) => string);
}

export type JobSegmentStatus = "ready" | "retry" | "failed" | "mastering";

export type SectionJoinKind = "chapter" | "paragraph" | "mid-paragraph";

/**
 * A chapter heading that stayed inside a section because the section was
 * still under the minimum. `charOffset` is an index into that section's text.
 * Playback times the offset from the section's speakable text (paragraph
 * start, cues stripped); finalize scales that by the measured section duration.
 */
export interface FrozenChapterMark {
  chapterIndex: number;
  title: string;
  charOffset: number;
}

/** Frozen take-home window. Persisted to `audiobooks/<jobId>/sections.json`. */
export interface FrozenSection {
  index: number;
  text: string;
  chapterIndex: number;
  chapterTitle: string | null;
  charStart: number;
  charEnd: number;
  /** How this section joins the previous one. Section 0 is always a chapter start. */
  joinKind?: SectionJoinKind;
  /** Headings absorbed into this section. Absent when every heading opened its own. */
  chapterMarks?: FrozenChapterMark[];
  /**
   * Catalog voice for this section in a Studio book. Absent on a single-voice
   * book, which uses `jobs.catalog_voice_id` and is the default flow.
   */
  voiceId?: string;
  /**
   * Speaker this passage belongs to, when the source named one (`NAME:`).
   * Absent for narration and for books with no speaker convention.
   */
  speaker?: string;
}

export interface JobSegment {
  index: number;
  path: string;
  status: JobSegmentStatus;
  contentType?: string;
  durationSeconds?: number;
  error?: string;
  /**
   * True when this section already went through the podcast chain
   * (EQ, de-esser, loudnorm) and is a mono delivery MP3. Absent on
   * books started before that pass.
   */
  mastered?: boolean;
  /**
   * Object key of the provider take. Set while `status` is `mastering`.
   * This is not the section the player reads, and it is not a mastered
   * cache key.
   */
  rawPath?: string;
  /**
   * How many times this section has been dropped or failed. A clone batch
   * that returns an error or a truncated row writes this before the tick
   * is treated as handled, so the next render uses a new seed.
   */
  attempts?: number;
}

export interface PriceEstimate {
  charCount: number;
  estimatedAudioHours: number;
  estimatedAudioMinutes: number;
  ttsCogsUsd: number;
  suggestedPriceEur: number;
  currency: "EUR";
  provider: string;
  model: string;
  targetPriceEur: number;
  breakdown: {
    charsPerHour: number;
    markup: number;
    fixedEur: number;
    fxUsdToEur: number;
  };
}
