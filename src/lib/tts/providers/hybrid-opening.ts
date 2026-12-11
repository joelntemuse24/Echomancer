/**
 * Section 0 through OpenRouter's hosted Fish tier.
 *
 * The clone's own sample goes in as an inline `input_references` part, so the
 * voice is the customer's clone and not a stock voice. OpenRouter forwards
 * `reference_id` to Fish's account, which this app does not own, so an inline
 * reference is the only way a clone can speak through this tier. Any other
 * field name is ignored without an error and the model's default voice
 * speaks instead.
 *
 * A failure here is not fatal. The caller falls through to OmniVoice with the
 * same voice; there is no substitute narrator.
 */

import { downloadFile } from "@/lib/storage";
import { queryOne } from "@/lib/turso";
import { isEmptyOrSilentAudio } from "@/lib/tts/audio-guard";
import { hybridOpeningModel } from "@/lib/tts/hybrid-opening";
import { ensureOmniVoiceReference } from "@/lib/tts/omnivoice-reference";
import { getOpenRouterApiKey } from "@/lib/tts/providers/openrouter";

const BASE = "https://openrouter.ai/api/v1";

/** A generous wall clock for one short passage. Not a book-sized budget. */
const HYBRID_OPENING_TIMEOUT_MS = 45_000;

export class HybridOpeningUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HybridOpeningUnavailableError";
  }
}

/**
 * The reference bytes to send inline. The prepared OmniVoice clip is already
 * at most 10s, mono, and cut on a word boundary, which is exactly what a
 * hosted Fish reference wants. Fall back to the raw sample if it is missing.
 */
async function openingReference(opts: {
  catalogVoiceId: string;
  voiceId: string;
}): Promise<Buffer> {
  try {
    const prepared = await ensureOmniVoiceReference({
      catalogVoiceId: opts.catalogVoiceId,
      voiceId: opts.voiceId,
    });
    if (prepared.audio.length > 0) return prepared.audio;
  } catch {
    // Fall through to the stored sample.
  }
  const sample = await storedSample(opts.catalogVoiceId);
  if (sample.length === 0) {
    throw new HybridOpeningUnavailableError("No reference audio for the clone");
  }
  return sample;
}

async function storedSample(catalogVoiceId: string): Promise<Buffer> {
  const row = await queryOne<{ sample_storage_path: string | null }>(
    `SELECT sample_storage_path FROM cloned_voices
      WHERE id = ? AND deleted_at IS NULL LIMIT 1`,
    [catalogVoiceId.slice("clone:".length)]
  );
  if (!row?.sample_storage_path) return Buffer.alloc(0);
  return downloadFile(row.sample_storage_path);
}

export interface HybridOpeningResult {
  audio: Buffer;
  contentType: string;
  model: string;
}

/**
 * Speak one passage as this clone. Returns null when the hosted tier cannot
 * answer, so the caller can continue on OmniVoice without changing voice.
 */
export async function synthesizeHybridOpening(input: {
  text: string;
  catalogVoiceId: string;
  voiceId: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}): Promise<HybridOpeningResult | null> {
  const env = input.env ?? process.env;
  const apiKey = getOpenRouterApiKey();
  if (!apiKey) return null;
  if (!input.catalogVoiceId.startsWith("clone:")) return null;

  let reference: Buffer;
  try {
    reference = await openingReference({
      catalogVoiceId: input.catalogVoiceId,
      voiceId: input.voiceId,
    });
  } catch {
    return null;
  }
  if (reference.length === 0) return null;

  const model = hybridOpeningModel(env);
  const timeout = AbortSignal.timeout(HYBRID_OPENING_TIMEOUT_MS);
  const signal = input.signal
    ? AbortSignal.any([input.signal, timeout])
    : timeout;

  let res: Response;
  try {
    res = await fetch(`${BASE}/audio/speech`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        input: input.text,
        response_format: "mp3",
        input_references: [
          {
            type: "input_audio",
            input_audio: { data: reference.toString("base64") },
          },
        ],
      }),
      signal,
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;

  const audio = Buffer.from(await res.arrayBuffer().catch(() => new ArrayBuffer(0)));
  if (isEmptyOrSilentAudio(audio)) return null;
  return { audio, contentType: "audio/mpeg", model };
}
