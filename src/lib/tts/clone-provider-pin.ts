/**
 * Which narrator a clone book is committed to.
 *
 * The choice is stored once on `jobs.provider_pin`. OmniVoice is the default
 * when its endpoint is set. Otherwise the direct Fish API speaks the clone.
 * `modal` and `drama3` are still parsed so an older row stays readable.
 * Nothing new is pinned to either.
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

/**
 * Which clone engine a brand-new book is committed to.
 *
 * OmniVoice when that endpoint is configured, otherwise direct Fish.
 * `CLONE_TTS_PROVIDER=fish` or the leftover `openrouter` value stays on Fish.
 * An explicit `modal` value does not select a removed engine.
 */
export function resolveCloneProviderPin(opts: {
  env: NodeJS.ProcessEnv;
}): CloneProviderChoice {
  const explicit = (opts.env.CLONE_TTS_PROVIDER || "").trim().toLowerCase();
  if (explicit === "fish" || explicit === "openrouter") return "fish";
  if (omnivoiceConfigured(opts.env)) return "omnivoice";
  return "fish";
}

/**
 * The engine this book will actually use.
 *
 * A stored pin wins. `drama3` is rewritten to Fish. A stored `modal` pin is
 * returned as `modal` so the tick can fail the unfinished book instead of
 * changing narrator. A row with no pin uses {@link resolveCloneProviderPin}.
 */
export function effectiveClonePin(
  stored: unknown,
  opts: { env: NodeJS.ProcessEnv }
): CloneProviderChoice {
  const parsed = parseCloneProviderPin(stored);
  if (parsed === "drama3") return resolveLegacyDramaPin();
  if (parsed) return parsed;
  return resolveCloneProviderPin(opts);
}

/** Shown when an unfinished book is still pinned to the removed clone engine. */
export const RETIRED_CLONE_ENGINE_MESSAGE =
  "This book's voice engine is no longer available. Make the audiobook again.";
