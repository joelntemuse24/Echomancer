/**
 * OmniVoice clone engine — configuration only.
 *
 * GPU serverless (Modal L4, or A10G). There is no CPU backend. The default
 * clone engine is OmniVoice once `OMNIVOICE_TTS_URL` and `OMNIVOICE_TOKEN`
 * are set. Until then a new book stays on S2 when that endpoint exists.
 * `jobs.provider_pin` still wins: a book already pinned to `modal` stays
 * on S2 for the rest of its sections.
 */

/** Shown when a book leaves OmniVoice for S2 (or Fish, if S2 is unset). */
export const OMNIVOICE_FALLBACK_WARNING =
  "OmniVoice did not finish this book, so the rest was made on the backup clone engine.";

export const OMNIVOICE_USAGE_ACTION = "omnivoice_clone";

export const OMNIVOICE_NUM_STEP_DEFAULT = 16;
/**
 * Upstream's long-form split threshold, mirrored from `CHUNK_THRESHOLD_S` in
 * `modal/omnivoice_contract.py`. A row is already packed to what one
 * `generate` can speak, so the container asks upstream not to sub-split it
 * into 15 s pieces stitched with fades and digital silence. The value is in
 * the cache variant because the same text renders differently with and
 * without it. `omnivoice-contract-mirror.test.ts` fails if the two drift.
 */
export const OMNIVOICE_CHUNK_THRESHOLD_S = 1000;
export const OMNIVOICE_SECTION_CHARS_DEFAULT = 2500;
export const OMNIVOICE_SECTION_CHARS_MIN = 800;
export const OMNIVOICE_SECTION_CHARS_MAX = 4000;
/** Sentence-aligned target for the first render of a newly packed book. */
export const OMNIVOICE_OPENING_SECTION_CHARS = 600;

export function omnivoiceConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.OMNIVOICE_TTS_URL?.trim() && env.OMNIVOICE_TOKEN?.trim());
}

/**
 * Where a failed OmniVoice book continues. S2 when that URL is set, otherwise
 * direct Fish when a key is set. Null means there is nothing else to call.
 */
export function omnivoiceFallbackPin(
  env: NodeJS.ProcessEnv = process.env
): "modal" | "fish" | null {
  if (env.MODAL_S2_TTS_URL?.trim()) return "modal";
  if ((env.FISH_API_KEY || env.FISH_AUDIO_API_KEY || "").trim()) return "fish";
  return null;
}

/**
 * Cache identity. The prefix matches `recipe_id` in
 * `modal/omnivoice_contract.py` (fp16, step count, container reference
 * trim). `-ref10` is the stored reference. `-w160` is the whole-sample
 * pace target, so a take paced from the 10s window is not replayed.
 * `-c` is the container's long-form chunk threshold: the same text rendered
 * with upstream's 30s default is stitched from 15s pieces and sounds
 * different, so it must not replay a whole-section take. The value is
 * mirrored from `CHUNK_THRESHOLD_S` by `omnivoice-contract-mirror.test.ts`.
 * `-spd` is the pace sent on the request.
 * Sparse and normal keeps differ in the hashed section text, not here.
 */
export function omnivoiceCacheVariant(
  env: NodeJS.ProcessEnv = process.env,
  speed?: number | null
): string {
  const step = omnivoiceNumStep(env);
  const trim = omnivoicePreprocess(env) ? "trim" : "raw";
  return `omnivoice-fp16-step${step}-${trim}-ref10-w160-c${OMNIVOICE_CHUNK_THRESHOLD_S}-spd${omnivoiceSpeedLabel(speed)}`;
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

/** One upstream silence trim. Off unless `OMNIVOICE_PREPROCESS=1`. */
export function omnivoicePreprocess(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.OMNIVOICE_PREPROCESS ?? "").trim() === "1";
}

/**
 * One section per GPU call. A multi-section `generate` holds every row
 * until the page finishes, so the listener waits on the slowest section.
 * A second HTTP call while that body is still in flight would open
 * another container; the next section starts only after the body is read.
 */
export function omnivoiceMissLimit(_firstMiss?: number): number {
  return 1;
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
