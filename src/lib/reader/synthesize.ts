import { AppError } from "@/lib/errors";
import { resolvePinnedReadingVoice } from "@/lib/reader/voice";
import { normalizeSourceText } from "@/lib/source-text";
import { isEmptyOrSilentAudio } from "@/lib/tts/audio-guard";
import { resolveDeliverySettings } from "@/lib/tts/delivery-settings";
import { id3v2TotalBytes } from "@/lib/tts/id3-size";
import { waitKokoroBusyRetry } from "@/lib/tts/kokoro-busy";
import { encodeKokoroWavFast } from "@/lib/tts/kokoro-fast-encode";
import {
  claimKokoroLocalOpenerSlot, readyKokoroLocalOpener,
  releaseKokoroLocalOpenerSlot, synthesizeKokoroLocalOpener,
} from "@/lib/tts/kokoro-local-opener";
import { mp3DurationSeconds, mp3FrameAt, xingFrameCount } from "@/lib/tts/mp3-duration";
import { narrationScriptForSynthesis, omnivoiceSpokenSection } from "@/lib/tts/narration-script";
import { normalizeNumbersAndAbbreviations } from "@/lib/tts/normalize-speakable";
import { ensureOmniVoiceReference } from "@/lib/tts/omnivoice-reference";
import { applyPronunciationDictionary, listPronunciationEntries } from "@/lib/tts/pronunciation-dict";
import { resolveStockAdapter } from "@/lib/tts/providers";
import {
  kokoroGpuEnabled, kokoroGpuHedgeTimeoutMs, kokoroGpuRequiredForDrewProsody,
  KokoroGpuUnavailableError, releaseKokoroGpuFleetSlot, synthesizeKokoroGpu,
  tryAcquireKokoroGpuFleetSlot,
} from "@/lib/tts/providers/kokoro-gpu";
import { synthesizeOmniVoice } from "@/lib/tts/providers/omnivoice";
import { omnivoiceSectionChars } from "@/lib/tts/providers/omnivoice-config";
import { splitSowellText } from "@/lib/tts/providers/sowell";
import { masterSectionBuffer, shouldSectionMaster } from "@/lib/tts/section-master";
import { isKokoroCpuProvider, KOKORO_CPU_REQUEST_MAX_CHARS } from "@/lib/tts/section-size";
import { toSpeakableText } from "@/lib/tts/speakable-text";
import type { SynthesizeInput, SynthesizeResult, TtsProviderAdapter } from "@/lib/tts/types";

async function speakStock(adapter: TtsProviderAdapter, input: SynthesizeInput & { signal: AbortSignal }) {
  const { signal, text } = input;
  const providerId = adapter.id;
  if (!isKokoroCpuProvider(providerId)) return adapter.synthesize(input);
  if (kokoroGpuEnabled()) {
    const required = kokoroGpuRequiredForDrewProsody(providerId);
    const gpuSignal = required ? signal : AbortSignal.any([
      signal, AbortSignal.timeout(kokoroGpuHedgeTimeoutMs(text)),
    ]);
    const startedAt = Date.now();
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      if (gpuSignal.aborted) break;
      if (tryAcquireKokoroGpuFleetSlot()) {
        try {
          return await synthesizeKokoroGpu({ ...input, providerId, signal: gpuSignal });
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof KokoroGpuUnavailableError && error.busy)) {
            if (required) throw error;
            break;
          }
        } finally {
          releaseKokoroGpuFleetSlot();
        }
      }
      if (!await waitKokoroBusyRetry({ attempt, startedAt, signal })) {
        throw new KokoroGpuUnavailableError("Kokoro fleet is busy", { busy: true });
      }
    }
  }
  if (await readyKokoroLocalOpener(providerId) && claimKokoroLocalOpenerSlot()) {
    try {
      signal.throwIfAborted();
      return await synthesizeKokoroLocalOpener(input, providerId);
    } catch {
      signal.throwIfAborted();
    } finally {
      releaseKokoroLocalOpenerSlot();
    }
  }
  signal.throwIfAborted();
  return adapter.synthesize(input);
}

async function deliveryMp3(take: SynthesizeResult, provider: string) {
  if (isEmptyOrSilentAudio(take.audio)) throw new Error("Silent provider response");
  if (take.mastered) return take.mastered;
  if (isKokoroCpuProvider(provider)) return encodeKokoroWavFast(take.audio, provider);
  return shouldSectionMaster() ? masterSectionBuffer(take.audio, "mp3") : take.audio;
}

// A first piece's seek table would describe only that piece, not the sentence.
function audioFrames(audio: Buffer) {
  const offset = id3v2TotalBytes(audio);
  const frame = mp3FrameAt(audio, offset);
  if (!frame) throw new Error("Missing MP3 frame");
  return audio.subarray(xingFrameCount(audio, offset, frame) ? offset + frame.length : offset);
}

export async function synthesizeReaderSentence(input: {
  userId: string;
  catalogVoiceId: string;
  text: string;
  signal: AbortSignal;
}): Promise<{ audio: Buffer; mimeType: string; durationSeconds: number }> {
  const { userId, catalogVoiceId, signal } = input;
  signal.throwIfAborted();
  const [{ voice, providerPin }, entries] = await Promise.all([
    resolvePinnedReadingVoice(userId, catalogVoiceId), listPronunciationEntries(userId),
  ]);
  signal.throwIfAborted();
  const source = normalizeSourceText(input.text) || input.text.trim();
  const delivery = resolveDeliverySettings(source);
  // Book cleanup can classify a deliberate one-word selection as furniture.
  const speakable = toSpeakableText(source, delivery) || source;
  const script = providerPin
    ? omnivoiceSpokenSection(speakable)
    : narrationScriptForSynthesis(normalizeNumbersAndAbbreviations(speakable), voice.provider, delivery);
  const spoken = applyPronunciationDictionary(script, entries);
  if (!spoken.trim()) throw new AppError("NO_TEXT", "No readable text.", 400);

  const voiceId = voice.providerVoiceId;
  const reference = providerPin ? await ensureOmniVoiceReference({
    voiceId, catalogVoiceId, reader: { userId, signal },
  }) : null;
  const adapter = providerPin ? null : resolveStockAdapter({
    provider: voice.provider, model: voice.model, catalogVoiceId,
  });
  const max = providerPin ? omnivoiceSectionChars()
    : isKokoroCpuProvider(voice.provider) ? KOKORO_CPU_REQUEST_MAX_CHARS : voice.maxCharsPerRequest;
  const parts: Buffer[] = [];
  let durationSeconds = 0;
  for (const text of splitSowellText(spoken, max)) {
    signal.throwIfAborted();
    const request = {
      text, voiceId, catalogVoiceId, language: voice.locale, model: voice.model, signal,
      allowFallback: false, pauseStyle: delivery.pauseStyle, sectionIndex: parts.length,
    };
    const take = reference
      ? await synthesizeOmniVoice({ ...request, cloneProviderPin: providerPin, speed: reference.speed }, reference)
      : await speakStock(adapter!, request);
    signal.throwIfAborted();
    const audio = await deliveryMp3(take, voice.provider);
    signal.throwIfAborted();
    const seconds = audio && mp3DurationSeconds(audio);
    if (!audio || !seconds || isEmptyOrSilentAudio(audio)) throw new Error("Invalid reader audio");
    parts.push(audio);
    durationSeconds += seconds;
  }
  const audio = parts.length === 1 ? parts[0]! : Buffer.concat(parts.map(audioFrames));
  return { audio, mimeType: "audio/mpeg", durationSeconds };
}
