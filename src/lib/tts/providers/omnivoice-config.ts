/**
 * OmniVoice clone engine — configuration only.
 *
 * GPU serverless (Modal L4, or A10G). There is no CPU backend. The default
 * clone engine is OmniVoice once `OMNIVOICE_TTS_URL` and `OMNIVOICE_TOKEN`
 * are set. A local `omni:` clone never falls back to Fish. A leftover
 * Fish-id clone uses Fish only while OmniVoice is unset.
 * `jobs.provider_pin` still wins. A book already pinned to `modal` is
 * failed rather than spoken on another engine.
 */

import { OMNIVOICE_SECTION_CHARS_MIN } from "@/lib/tts/section-size";
import { OMNIVOICE_REFERENCE_VERSION } from "@/lib/tts/omnivoice-reference";

export const OMNIVOICE_USAGE_ACTION = "omnivoice_clone";

export const OMNIVOICE_NUM_STEP_DEFAULT = 16;
/**
 * The container's narration recipe, mirrored from
 * `modal/omnivoice_contract.py`. A long section is split at **sentence**
 * boundaries into pieces inside OmniVoice's coherent window and joined with
 * an equal-power crossfade; upstream's own splitter breaks on commas and
 * joins through a fade to digital zero, which is the seam this replaces.
 *
 * Both numbers, and the join window, are in the cache variant because the
 * same text renders differently under each.
 * `omnivoice-contract-mirror.test.ts` fails if the mirror drifts.
 */
export const OMNIVOICE_PIECE_TARGET_S = 15;
export const OMNIVOICE_PIECE_MAX_S = 25;
export const OMNIVOICE_JOIN_CROSSFADE_S = 0.1;
/**
 * The trailing-tail trim is part of the recipe: a take rendered before it
 * carries a 0.3–0.45 s breath at every non-final join, which is not the audio
 * this container produces. `omnivoicePieceRecipeId` appends `-t` for it.
 */
export const OMNIVOICE_TRIMS_PIECE_TAIL = true;
export const OMNIVOICE_SECTION_CHARS_DEFAULT = 2500;
export { OMNIVOICE_SECTION_CHARS_MIN };
export const OMNIVOICE_SECTION_CHARS_MAX = 4000;
/**
 * Sentence-aligned target for the first render of a newly packed book.
 *
 * A short opening is what makes first audio early. 300 characters is about
 * one OmniVoice piece (`OMNIVOICE_PIECE_TARGET_S`, 15 s), so section 0
 * renders as a single pass instead of 2–3 pieces.
 */
export const OMNIVOICE_OPENING_SECTION_CHARS = 300;

/**
 * Sentence-aligned target for section 1 of a newly packed book.
 *
 * Section 0 is about 15 s of speech. Section 1 still renders alone, so it
 * stays inside that playback window: 700 characters is about two OmniVoice
 * pieces and finishes well before section 0 ends. Sections 2+ pack at
 * `omnivoiceSectionChars`.
 */
export const OMNIVOICE_SECOND_SECTION_CHARS = 700;

/** Bumped so a loudnormed OmniVoice take is not replayed as a fast encode. */
export const OMNIVOICE_FAST_MP3_CACHE_SUFFIX = "-fastMp3";
/** Bumped so a take whose edges were cut flush at −40 dB is not replayed. */
export const OMNIVOICE_EDGE_TRIM_ID = "edge55";
export const OMNIVOICE_EDGE_TRIM_CACHE_SUFFIX = `-${OMNIVOICE_EDGE_TRIM_ID}`;

/**
 * Sections the opening calls of a tick render alone.
 *
 * A `generate` returns every row of a page together, so batching the section
 * the listener is waiting on with the ones behind it withholds that audio
 * until the whole page finishes. The head section covers the listener only
 * for its own length, so the section behind it has to arrive before the head
 * runs out. After those two, a page is buffered behind the playhead and the
 * wider call is the throughput win.
 *
 * Counted in **published** sections, not posted GPU calls: the follow-up
 * call is posted as soon as the previous body is read, which is before that
 * body is paused, cached and mastered. A counter of GPU calls therefore
 * declared the second call "not the head" while nothing was playable yet,
 * which is how a 2-second opener came to be followed by a six-row page.
 */
export const OMNIVOICE_OPENING_SOLO_SECTIONS = 2;

/**
 * The opening sections stored for playback before the CPU master.
 * The count is {@link OMNIVOICE_OPENING_SOLO_SECTIONS}: those calls go
 * alone, and the listener runs out of the previous one while the next
 * is still being mastered.
 */
export function omnivoicePlaysBeforeMaster(index: number): boolean {
  return index >= 0 && index < OMNIVOICE_OPENING_SOLO_SECTIONS;
}

export function omnivoiceConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.OMNIVOICE_TTS_URL?.trim() && env.OMNIVOICE_TOKEN?.trim());
}

/**
 * Cache identity. The prefix matches `recipe_id` in
 * `modal/omnivoice_contract.py` (fp16, step count, and the reference trim,
 * which is always on). `-ref7` is the stored reference version. `-pe` says the
 * pace comes from the model's own estimator, so a take paced from a wpm target
 * is not replayed.
 *
 * `-p…` names the container's piece recipe, because that is what decides the
 * audio: a sentence at 15 s and an equal-power join is not the take that
 * upstream's comma split and fade-to-zero produced, nor the single 172 s
 * pass that lost coherence. `p15-25j0.1-t` reads as "target 15 s, max 25 s,
 * 0.1 s equal-power join, trailing tail trimmed". Every number is mirrored from
 * the contract by `omnivoice-contract-mirror.test.ts`.
 *
 * The upstream `audio_chunk_threshold` is not in here: it is derived per call
 * and every value at or above the longest piece renders identical audio.
 *
 * `-spd` is the pace sent on the request: the clone's measured pace, or a
 * slower speed the person chose.
 * Sparse and normal keeps differ in the hashed section text, not here.
 */
export function omnivoiceCacheVariant(
  env: NodeJS.ProcessEnv = process.env,
  speed?: number | null
): string {
  const step = omnivoiceNumStep(env);
  // `-ref7` is the stored reference version. Moving it retires takes made
  // from a reference picked by the older rule, because the window decides
  // the pace and brightness the model copies.
  return `omnivoice-fp16-step${step}-trim-ref${OMNIVOICE_REFERENCE_VERSION}-pe-${omnivoicePieceRecipeId()}-spd${omnivoiceSpeedLabel(speed)}${OMNIVOICE_FAST_MP3_CACHE_SUFFIX}${OMNIVOICE_EDGE_TRIM_CACHE_SUFFIX}`;
}

/** The piece/join recipe, readable on purpose (see {@link omnivoiceCacheVariant}). */
export function omnivoicePieceRecipeId(opts?: {
  targetS?: number;
  maxS?: number;
  joinS?: number;
  tail?: boolean;
}): string {
  const target = opts?.targetS ?? OMNIVOICE_PIECE_TARGET_S;
  const max = opts?.maxS ?? OMNIVOICE_PIECE_MAX_S;
  const join = opts?.joinS ?? OMNIVOICE_JOIN_CROSSFADE_S;
  const tail = opts?.tail ?? OMNIVOICE_TRIMS_PIECE_TAIL;
  return `p${target}-${max}j${join}${tail ? "-t" : ""}`;
}

/** Two decimals inside 0.75–1.0. Omitted speed is 1.00. */
export function omnivoiceSpeedLabel(speed?: number | null): string {
  const n = typeof speed === "number" && Number.isFinite(speed) ? speed : 1;
  const clamped = Math.min(1, Math.max(0.75, n));
  return clamped.toFixed(2);
}

export function omnivoiceNumStep(env: NodeJS.ProcessEnv = process.env): number {
  return clampInt(env.OMNIVOICE_NUM_STEP, OMNIVOICE_NUM_STEP_DEFAULT, 8, 64);
}

/**
 * The container's own recipe, mirrored from `recipe_id` in
 * `modal/omnivoice_contract.py`. The take-home cache variant adds the
 * reference, pace, and encode suffixes on top of this string.
 */
export function omnivoiceContainerRecipe(
  env: NodeJS.ProcessEnv = process.env
): string {
  return `omnivoice-fp16-step${omnivoiceNumStep(env)}-trim-${omnivoicePieceRecipeId()}-${OMNIVOICE_EDGE_TRIM_ID}`;
}

/**
 * Null when a pause-capped take names the current edge trim. A string is the
 * reason it must not be stored: an older container still cuts the edges at
 * −40 dB, and that audio must not land under the `-edge55` key.
 */
export function omnivoiceTakeMismatch(
  recipe: unknown,
  edgeTrim: unknown,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const expected = omnivoiceContainerRecipe(env);
  if (recipe === expected || edgeTrim === OMNIVOICE_EDGE_TRIM_ID) return null;
  const spoken = typeof recipe === "string" && recipe ? recipe : "unknown";
  return `OmniVoice endpoint recipe was ${spoken}, not ${expected}. The audio was not stored.`;
}

/**
 * Rows in one GPU call.
 *
 * `modal/omnivoice_contract.py` accepts up to `BATCH_MAX` rows in one
 * `generate`, and `BATCH_DEFAULT` is the page its L4 budget was measured
 * with. Those numbers are mirrored here by `omnivoice-contract-mirror.test.ts`
 * rather than chosen in TypeScript.
 */
export const OMNIVOICE_BATCH_DEFAULT = 6;
export const OMNIVOICE_BATCH_MAX = 8;

/**
 * Pause-cap passes one call may run at once.
 *
 * Each row is an independent `silenceremove` ffmpeg run, and the host's own
 * ffmpeg permit table (`withFfmpegSlot` → `CPU_HOST_CONCURRENCY`) is the real
 * ceiling on how many run. Capping here only stops one page from queueing
 * every row at once; it is the page width, because a page never carries more
 * rows than that.
 */
export const OMNIVOICE_PAUSE_CAP_CONCURRENCY = OMNIVOICE_BATCH_MAX;

export function omnivoiceBatchRows(env: NodeJS.ProcessEnv = process.env): number {
  return clampInt(
    env.OMNIVOICE_BATCH_SIZE,
    OMNIVOICE_BATCH_DEFAULT,
    1,
    OMNIVOICE_BATCH_MAX
  );
}

/**
 * How many sections one dispatch sends.
 *
 * The **opening** dispatches — the calls that render the sections the
 * listener is waiting on right now — send one row each. Every later
 * dispatch sends {@link omnivoiceBatchRows} sections in one `generate`,
 * which upstream decodes as one batch across rows — the parallel path a
 * per-section POST loop was paying for one at a time (`job 252d55ad` spent
 * 85 s on five sections, one cold restore included). By the time those batch
 * calls post, the opening sections are already rendering or stored, so a
 * ~150 s section is buffered behind the playhead.
 *
 * The opening is not "index 0". When section 0 is already stored, the next
 * tick's first OmniVoice miss is section 1 (`job 252d55ad`). Keying the
 * rule off the index batched sections 1–6 together, and because a batch
 * returns only when every row finishes, playback stalled right after the
 * 7.8 s opening instead of walking a buffered section.
 *
 * The container still serves one input at a time
 * (`@modal.concurrent(max_inputs=1)`), so batching widens a call instead of
 * opening a second container; the next call is posted only once the previous
 * body has been read.
 */
export function omnivoiceMissLimit(opening: boolean): number {
  return opening ? 1 : omnivoiceBatchRows();
}

/**
 * Rows in one dispatch, sized by how much audio is already buffered.
 *
 * A `generate` returns every row together, so a six-row page is withheld
 * until its slowest row finishes. Once the opening solos have landed, the
 * page width must therefore fit inside the buffered audio ahead of the
 * playhead: with only 48 s buffered and 10 s measured per rendered
 * section, six rows (~60 s) would stall playback, while two rows land
 * with headroom to spare. The 0.5 factor leaves 2x headroom for
 * network/mastering variance so the batch lands before playback runs out.
 *
 * Until at least one section has been measured in this dispatch chain the
 * width stays at one row: an unmeasured render speed widens nothing.
 */
export function adaptiveOmniVoiceBatchRows(opts: {
  opening: boolean;
  bufferedAheadSec: number;
  measuredSecPerSection: number | null;
  maxBatchRows?: number;
}): number {
  if (opts.opening) return 1;
  const maxRows = Math.max(
    1,
    Math.floor(
      opts.maxBatchRows != null && Number.isFinite(opts.maxBatchRows)
        ? opts.maxBatchRows
        : omnivoiceBatchRows()
    )
  );
  if (
    opts.measuredSecPerSection == null ||
    !Number.isFinite(opts.measuredSecPerSection) ||
    opts.measuredSecPerSection <= 0
  ) {
    return 1;
  }
  if (!Number.isFinite(opts.bufferedAheadSec) || opts.bufferedAheadSec <= 0) {
    return 1;
  }
  const safeRows = Math.floor(
    (opts.bufferedAheadSec * 0.5) / opts.measuredSecPerSection
  );
  return Math.max(1, Math.min(maxRows, safeRows));
}

export function omnivoiceSectionChars(env: NodeJS.ProcessEnv = process.env): number {
  return clampInt(
    env.OMNIVOICE_SECTION_CHARS,
    OMNIVOICE_SECTION_CHARS_DEFAULT,
    OMNIVOICE_SECTION_CHARS_MIN,
    OMNIVOICE_SECTION_CHARS_MAX
  );
}

/**
 * Modal class timeout. The same number as `CONTAINER_TIMEOUT_S` in
 * `modal/omnivoice_contract.py`.
 */
export const OMNIVOICE_CONTAINER_TIMEOUT_MS = 600_000;

/**
 * One call waits at least as long as the Modal function timeout.
 * A shorter client abort (the old 420s default) dropped the fetch while
 * Modal was still restoring, and Modal then ran that input again.
 */
export function omnivoiceTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return Math.max(
    OMNIVOICE_CONTAINER_TIMEOUT_MS,
    clampInt(env.OMNIVOICE_TIMEOUT_MS, OMNIVOICE_CONTAINER_TIMEOUT_MS, 30_000, 900_000)
  );
}

/**
 * Seconds to wait after a client timeout before posting that book again.
 * The client no longer ends before the container, so this is only the
 * gap after a matched timeout, inside the 30–60s cold hold.
 */
export function omnivoiceTimeoutHoldSec(env: NodeJS.ProcessEnv = process.env): number {
  const gapMs = OMNIVOICE_CONTAINER_TIMEOUT_MS - omnivoiceTimeoutMs(env);
  if (gapMs <= 0) return 45;
  return Math.max(45, Math.ceil(gapMs / 1000) + 20);
}

/** Non-timeout cold / 5xx holds. Two of these, then the book may leave OmniVoice. */
export const OMNIVOICE_COLD_HOLD_SEC = 45;
export const OMNIVOICE_COLD_RETRY_BUDGET_MS = OMNIVOICE_COLD_HOLD_SEC * 2 * 1000;

function clampInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  const n = Number(raw);
  const chosen = Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  return Math.min(max, Math.max(min, chosen));
}
