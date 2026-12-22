import type { StockProvider, TtsProviderAdapter } from "@/lib/tts/types";
import { grokTtsProvider } from "./grok";
import { geminiTtsProvider } from "./gemini";
import {
  openrouterTtsProvider,
  getOpenRouterApiKey,
} from "./openrouter";
import {
  fishTtsProvider,
  getFishApiKey,
  isFishConfigured,
  isFishLiveVoice,
} from "./fish";
import { isFishCloneVoice } from "@/lib/tts/fish-clone";
import { edgeTtsProvider } from "./edge";
import { paradeeTtsProvider } from "./paradee";
import { sowellTtsProvider } from "./sowell";
import { arthurTtsProvider } from "./arthur";
import { heartTtsProvider } from "./heart";
import { drewTtsProvider } from "./drew";
import { ARTHUR_CATALOG_VOICE_ID } from "@/lib/tts/arthur-voice";
import { HEART_CATALOG_VOICE_ID } from "@/lib/tts/heart-voice";
import { SOWELL_CATALOG_VOICE_ID } from "@/lib/tts/sowell-voice";
import { DREW_CATALOG_VOICE_ID } from "@/lib/tts/drew-voice";
import {
  isEchomancerAndrewVoice,
  isEdgeStockVoice,
  isRetiredGeorgeSynthesis,
  isRetiredGoogleSynthesis,
} from "@/lib/tts/standard-voice";

const providers: Record<Exclude<StockProvider, "google">, TtsProviderAdapter> = {
  grok: grokTtsProvider,
  gemini: geminiTtsProvider,
  openrouter: openrouterTtsProvider,
  fish: fishTtsProvider,
  edge: edgeTtsProvider,
  paradee: paradeeTtsProvider,
  sowell: sowellTtsProvider,
  arthur: arthurTtsProvider,
  heart: heartTtsProvider,
  drew: drewTtsProvider,
};

/**
 * Resolve adapter. When OpenRouter key is set, prefer it for openrouter
 * and optionally route google/gemini through OpenRouter if model slug is set.
 */
export function getTtsProvider(id: StockProvider): TtsProviderAdapter {
  if (id === "openrouter") {
    return openrouterTtsProvider;
  }
  if (id === "fish") {
    return fishTtsProvider;
  }
  if (id === "edge") {
    return edgeTtsProvider;
  }
  if (id === "paradee") {
    return paradeeTtsProvider;
  }
  if (id === "sowell") {
    return sowellTtsProvider;
  }
  if (id === "arthur") {
    return arthurTtsProvider;
  }
  if (id === "heart") {
    return heartTtsProvider;
  }
  if (id === "drew") {
    return drewTtsProvider;
  }
  if (id === "google") {
    throw new Error(
      "Google Cloud TTS has been removed. Audio already saved for this book is unchanged."
    );
  }
  const p = providers[id];
  if (!p) throw new Error(`Unknown TTS provider: ${id}`);
  return p;
}

export class RetiredGoogleVoiceError extends Error {
  constructor() {
    super(
      "Google Cloud TTS has been removed. Audio already saved for this book is unchanged."
    );
    this.name = "RetiredGoogleVoiceError";
  }
}

export class RetiredGeorgeVoiceError extends Error {
  constructor() {
    super(
      "George has been removed. Audio already saved for this book is unchanged."
    );
    this.name = "RetiredGeorgeVoiceError";
  }
}

/**
 * Prefer Edge for a stored Andrew / Ava / Libby / Ryan / Michelle row. A stored
 * Echomancer Andrew row (provider `paradee`) stays on its own adapter. A new
 * request that names that id is coerced to Drew before insert, so this branch
 * is a stored book. A stored Google / Randolph row is not spoken again. A stored `fish` provider stays
 * on Fish. Fish clones always use the direct Fish adapter (private reference
 * ids). When FISH_API_KEY is set, leftover Fish catalog voices also use the
 * direct adapter. OpenRouter is the fallback for other stock ids.
 */
export function resolveStockAdapter(opts: {
  provider: string;
  model?: string | null;
  catalogVoiceId?: string | null;
}): TtsProviderAdapter {
  const hint = {
    id: opts.catalogVoiceId,
    provider: opts.provider,
    model: opts.model,
  };
  const model = (opts.model || "").toLowerCase();
  if (
    opts.provider !== "fish" &&
    (isRetiredGoogleSynthesis({
      provider: opts.provider,
      providerVoiceId: opts.model,
    }) ||
      model.includes("en-gb-neural2-o") ||
      model.includes("en-gb-neural2-b"))
  ) {
    throw new RetiredGoogleVoiceError();
  }
  if (
    opts.provider !== "fish" &&
    isRetiredGeorgeSynthesis({
      provider: opts.provider,
      providerVoiceId: opts.model,
      catalogVoiceId: opts.catalogVoiceId,
      model: opts.model,
    })
  ) {
    throw new RetiredGeorgeVoiceError();
  }
  // Drew, Walter, Arthur, and Heart match their own id or provider. A stored
  // Paradee row matches none of these, so it is not re-spoken as Drew. A
  // stored Ava or Libby row matches none of these either, so it stays Edge.
  if (
    opts.catalogVoiceId === DREW_CATALOG_VOICE_ID ||
    opts.provider === "drew"
  ) {
    return drewTtsProvider;
  }
  if (
    opts.catalogVoiceId === SOWELL_CATALOG_VOICE_ID ||
    opts.provider === "sowell"
  ) {
    return sowellTtsProvider;
  }
  if (
    opts.catalogVoiceId === ARTHUR_CATALOG_VOICE_ID ||
    opts.provider === "arthur"
  ) {
    return arthurTtsProvider;
  }
  if (
    opts.catalogVoiceId === HEART_CATALOG_VOICE_ID ||
    opts.provider === "heart"
  ) {
    return heartTtsProvider;
  }
  // A stored Echomancer Andrew row: its catalog id, provider `paradee`, or
  // a `paradee/` model. After the Kokoro id checks, so a Drew row whose
  // options still mention Paradee stays Drew. Before Edge, so this row is
  // not pulled onto `standard`.
  if (isEchomancerAndrewVoice(hint)) {
    return paradeeTtsProvider;
  }
  if (isEdgeStockVoice(hint)) {
    return edgeTtsProvider;
  }
  if (
    opts.provider === "fish" ||
    isFishCloneVoice({
      provider: opts.provider,
      id: opts.catalogVoiceId,
    }) ||
    isFishLiveVoice({
      provider: opts.provider,
      model: opts.model,
      catalogVoiceId: opts.catalogVoiceId,
    })
  ) {
    return fishTtsProvider;
  }
  if (getOpenRouterApiKey()) {
    return openrouterTtsProvider;
  }
  if (isStockProvider(opts.provider)) {
    return getTtsProvider(opts.provider);
  }
  throw new Error(
    `Unknown TTS provider: ${opts.provider} and OpenRouter not configured`
  );
}

export function isStockProvider(id: string): id is StockProvider {
  return (
    id === "google" ||
    id === "grok" ||
    id === "gemini" ||
    id === "openrouter" ||
    id === "fish" ||
    id === "edge" ||
    id === "paradee" ||
    id === "sowell" ||
    id === "arthur" ||
    id === "heart" ||
    id === "drew"
  );
}

export function isOpenRouterConfigured(): boolean {
  return Boolean(getOpenRouterApiKey());
}

export {
  grokTtsProvider,
  geminiTtsProvider,
  openrouterTtsProvider,
  fishTtsProvider,
  edgeTtsProvider,
  paradeeTtsProvider,
  drewTtsProvider,
  getOpenRouterApiKey,
  getFishApiKey,
  isFishConfigured,
  isFishLiveVoice,
};
