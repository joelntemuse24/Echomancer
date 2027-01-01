import { AppError } from "@/lib/errors";
import { resolvePinnedReadingVoice } from "@/lib/reader/voice";
import { expandTypographicLigatures } from "@/lib/ligatures";
import { splitReaderSpeech } from "@/lib/reader/pieces";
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
import { narrationScriptForSynthesis } from "@/lib/tts/narration-script";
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
import { masterSectionBuffer, shouldSectionMaster } from "@/lib/tts/section-master";
import { isKokoroCpuProvider, KOKORO_CPU_REQUEST_MAX_CHARS } from "@/lib/tts/section-size";
import { decodeMonoPcm } from "@/lib/tts/section-squeak-guard";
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

type ReaderInput = {
  userId: string;
  catalogVoiceId: string;
  text: string;
  signal: AbortSignal;
};

type ReaderTake = { audio: Buffer; mimeType: string; durationSeconds: number };

export async function synthesizeReaderSentence(input: ReaderInput): Promise<ReaderTake> {
  const { audio, mimeType, durationSeconds } = await render(input, false);
  return { audio, mimeType, durationSeconds };
}

/** Pull one playable source prefix. No suffix work starts until the next POST. */
export function synthesizeReaderPrefix(input: ReaderInput) {
  return render(input, true);
}

async function render(input: ReaderInput, prefix: boolean) {
  const { userId, catalogVoiceId, signal } = input;
  signal.throwIfAborted();
  const [{ voice, providerPin }, entries] = await Promise.all([
    resolvePinnedReadingVoice(userId, catalogVoiceId), listPronunciationEntries(userId),
  ]);
  signal.throwIfAborted();
  // A selection is already the intended content. Book cleanup can delete an
  // address, a link or an affiliation even when the rest survives.
  function prepare(raw: string) {
    const source = expandTypographicLigatures(raw.replace(/\r\n?/g, "\n")).trim();
    const delivery = resolveDeliverySettings(source);
    const normalized = source.split(/((?:https?:\/\/|www\.)\S+|(?<!\S)\S+@\S+)/gi)
      .map((part, index) => index % 2 ? part : normalizeNumbersAndAbbreviations(part))
      .join("");
    const script = providerPin ? normalized : narrationScriptForSynthesis(normalized, voice.provider, delivery);
    return { spoken: applyPronunciationDictionary(script, entries), pauseStyle: delivery.pauseStyle };
  }
  const max = providerPin ? omnivoiceSectionChars()
    : isKokoroCpuProvider(voice.provider) ? KOKORO_CPU_REQUEST_MAX_CHARS : voice.maxCharsPerRequest;
  const full = prepare(input.text);
  const sourceEnd = prefix && full.spoken.length > max
    ? prefixBoundary(input.text, full.spoken, max, (raw) => prepare(raw).spoken)
    : input.text.length;
  const spoken = sourceEnd === input.text.length ? full.spoken : prepare(input.text.slice(0, sourceEnd)).spoken;
  if (!spoken.trim()) throw new AppError("NO_TEXT", "No readable text.", 400);

  const voiceId = voice.providerVoiceId;
  const reference = providerPin ? await ensureOmniVoiceReference({
    voiceId, catalogVoiceId, reader: { userId, signal },
  }) : null;
  const adapter = providerPin ? null : resolveStockAdapter({
    provider: voice.provider, model: voice.model, catalogVoiceId,
  });
  const parts: Buffer[] = [];
  let durationSeconds = 0;
  for (const text of splitReaderSpeech(spoken, max)) {
    signal.throwIfAborted();
    const request = {
      text, voiceId, catalogVoiceId, language: voice.locale, model: voice.model, signal,
      allowFallback: false, pauseStyle: full.pauseStyle, sectionIndex: parts.length,
    };
    const take = reference
      ? await synthesizeOmniVoice({ ...request, cloneProviderPin: providerPin, speed: reference.speed }, reference)
      : await speakStock(adapter!, request);
    signal.throwIfAborted();
    const audio = await deliveryMp3(take, voice.provider);
    signal.throwIfAborted();
    const seconds = audio && mp3DurationSeconds(audio);
    if (!audio || !seconds || isEmptyOrSilentAudio(audio)) throw new Error("Invalid reader audio");
    // Encoded silence still has valid headers, duration and nonzero bytes.
    // Decode only for validation; deliver the original MP3 unchanged.
    const pcm = await decodeMonoPcm(audio);
    signal.throwIfAborted();
    // One signed 16-bit PCM step, expressed in the decoder’s float scale.
    if (!pcm.some((sample) => Number.isFinite(sample) && Math.abs(sample) >= 1 / 32768)) {
      throw new Error("Silent reader audio");
    }
    parts.push(audio);
    durationSeconds += seconds;
  }
  const audio = parts.length === 1 ? parts[0]! : Buffer.concat(parts.map(audioFrames));
  return { audio, mimeType: "audio/mpeg", durationSeconds, sourceEnd };
}

// A provider split may be inside one respelling, so its spoken length is not
// a source offset. Only accept cuts that reproduce the entire prepared script.
function prefixBoundary(raw: string, spoken: string, max: number, prepare: (s: string) => string) {
  const ends: number[] = [];
  for (const match of raw.matchAll(/(?:\S\s+|[,;:!?.…\/—-])(?=\S)/gu)) ends.push(match.index + match[0].length);
  let lo = 0;
  let hi = ends.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (prepare(raw.slice(0, ends[mid])).length <= max) lo = mid + 1;
    else hi = mid;
  }
  // A multiword pronunciation or context-dependent abbreviation can cross
  // the proposed boundary. Move back to the previous whole phrase instead.
  for (let i = lo - 1; i >= 0; i--) {
    const end = ends[i]!;
    const left = prepare(raw.slice(0, end));
    if (!left || left.length > max || !spoken.startsWith(left)) continue;
    const right = prepare(raw.slice(end));
    const remainder = spoken.slice(left.length);
    if (right && (/\s/u.test(raw[end - 1]!) ? remainder.trimStart() : remainder) === right) return end;
  }
  // An indivisible source token cannot be apportioned by guessing its length.
  // Keep the full-response path, which still splits at provider limits.
  return raw.length;
}
