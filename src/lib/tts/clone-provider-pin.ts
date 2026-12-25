/**
 * Which narrator a clone book is committed to.
 *
 * The choice is stored once on `jobs.provider_pin`. A local `omni:` clone
 * is always OmniVoice. A leftover Fish-id clone uses OmniVoice when that
 * endpoint is set, otherwise the direct Fish API. `modal` and `drama3` are
 * still parsed so an older row stays readable. Nothing new is pinned to either.
 */

import { omnivoiceConfigured } from "@/lib/tts/providers/omnivoice-config";

export type CloneProviderChoice = "modal" | "drama3" | "fish" | "omnivoice";

export const CLONE_PROVIDER_PIN_VALUES: readonly CloneProviderChoice[] = [
  "modal",
  "drama3",
  "fish",
  "omnivoice",
];

/** Pins a new book may be given. `modal` and `drama3` are legacy-read-only. */
export const WRITABLE_CLONE_PROVIDER_PINS: readonly CloneProviderChoice[] = [
  "fish",
  "omnivoice",
];

export function parseCloneProviderPin(raw: unknown): CloneProviderChoice | null {
  const text = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return (CLONE_PROVIDER_PIN_VALUES as readonly string[]).includes(text)
    ? (text as CloneProviderChoice)
    : null;
}

/**
 * A legacy `drama3` pin continues on Fish. The clone was trained there, and
 * Drama 3 is never called again.
 */
export function resolveLegacyDramaPin(): CloneProviderChoice {
  return "fish";
}

/** Shown when a local `omni:` clone cannot be spoken because OmniVoice is unset. */
export const LOCAL_CLONE_OMNIVOICE_REQUIRED =
  "This cloned voice needs OmniVoice. It cannot be spoken on Fish.";

/** True when the stored clone id is local, not a Fish `reference_id`. */
export function isLocalCloneProviderVoiceId(
  voiceId: string | null | undefined
): boolean {
  return Boolean(voiceId?.startsWith("omni:"));
}

/**
 * Which clone engine a brand-new book is committed to.
 *
 * A local `omni:` id is always OmniVoice, including when `CLONE_TTS_PROVIDER`
 * is `fish` or `openrouter`. A leftover Fish-id clone still uses OmniVoice
 * when that endpoint is configured, otherwise direct Fish.
 * `CLONE_TTS_PROVIDER=fish` or the leftover `openrouter` value stays on Fish
 * for those leftover ids. An explicit `modal` value does not select a removed
 * engine.
 */
export function resolveCloneProviderPin(opts: {
  env: NodeJS.ProcessEnv;
  providerVoiceId?: string | null;
}): CloneProviderChoice {
  if (isLocalCloneProviderVoiceId(opts.providerVoiceId)) return "omnivoice";
  const explicit = (opts.env.CLONE_TTS_PROVIDER || "").trim().toLowerCase();
  if (explicit === "fish" || explicit === "openrouter") return "fish";
  if (omnivoiceConfigured(opts.env)) return "omnivoice";
  return "fish";
}

/**
 * The engine this book will actually use.
 *
 * A local `omni:` id stays on OmniVoice even if a stored pin says Fish.
 * Otherwise a stored pin wins. `drama3` is rewritten to Fish. A stored
 * `modal` pin is returned as `modal` so the tick can fail the unfinished
 * book instead of changing narrator. A row with no pin uses
 * {@link resolveCloneProviderPin}.
 */
export function effectiveClonePin(
  stored: unknown,
  opts: { env: NodeJS.ProcessEnv; providerVoiceId?: string | null }
): CloneProviderChoice {
  if (isLocalCloneProviderVoiceId(opts.providerVoiceId)) {
    const parsed = parseCloneProviderPin(stored);
    if (parsed === "modal") return "modal";
    return "omnivoice";
  }
  const parsed = parseCloneProviderPin(stored);
  if (parsed === "drama3") return resolveLegacyDramaPin();
  if (parsed) return parsed;
  return resolveCloneProviderPin(opts);
}

/** Shown when an unfinished book is still pinned to the removed clone engine. */
export const RETIRED_CLONE_ENGINE_MESSAGE =
  "This book's voice engine is no longer available. Make the audiobook again.";
