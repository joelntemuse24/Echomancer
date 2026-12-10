/**
 * Hybrid opening: speak section 0 on a hosted low-latency engine, then
 * continue the book on OmniVoice.
 *
 * Off by default. A clone book's first audio otherwise waits on a cold
 * OmniVoice L4 restore, and a listener hears nothing for tens of seconds.
 *
 * The hosted engine is OpenRouter's free Fish tier. It accepts an inline
 * base64 reference, so it can speak a customer's clone without a Fish
 * account and without training. Measured: ~0.8s TTFB, ~5s for an opening
 * passage.
 *
 * Two rules this module must not break:
 * - There is no substitute voice. A failure falls through to OmniVoice with
 *   the same clone, never to a stock voice.
 * - A hybrid take is not interchangeable with an OmniVoice take, so it gets
 *   its own cache variant (`takingVariantSuffix`). A replay of one must never
 *   answer a request for the other.
 */

export const HYBRID_OPENING_DEFAULT_MODEL = "fish-audio/s2.1-pro-free:free";

/** Explicit opt-in, `1|true|on`. Matches `fishPerformanceEnabled`. */
export function hybridOpeningEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.TTS_HYBRID_OPENING ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on";
}

/**
 * Regenerate section 0 with OmniVoice once the book finishes and swap it in.
 * Only converges books nobody has played: the swap is refused once the
 * opening has been heard or is inside `full.mp3`.
 */
export function hybridOpeningSwapEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.TTS_HYBRID_SWAP ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on";
}

export function hybridOpeningModel(env: NodeJS.ProcessEnv = process.env): string {
  return (env.TTS_HYBRID_OPENING_MODEL ?? "").trim() || HYBRID_OPENING_DEFAULT_MODEL;
}

/** Cache variant marker. Absent when the flag is off, so old keys still hit. */
export function hybridOpeningVariantSuffix(
  env: NodeJS.ProcessEnv = process.env
): string {
  if (!hybridOpeningEnabled(env)) return "";
  const model = hybridOpeningModel(env).replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "");
  return `-hybrid-${model.toLowerCase()}`;
}
