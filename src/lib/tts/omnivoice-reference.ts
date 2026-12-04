/**
 * One stored OmniVoice reference per clone.
 *
 * Built on the first OmniVoice use and again when the sample or the
 * stored transcript changes. A sample of 10.5s or less is kept as-is.
 * A longer sample is cut on a Whisper word boundary to about 10s, and
 * the transcript is exactly the words inside that cut.
 */

import { downloadFile, uploadFile } from "@/lib/storage";
import { execute, queryOne } from "@/lib/turso";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";
import { ModalCloneReferenceError } from "@/lib/tts/providers/modal-clone";
import {
  omnivoiceReferencePaceWpm,
  omnivoiceSpeechSpeed,
  referenceWindowForWords,
  type TimedWord,
} from "@/lib/tts/omnivoice-align";
import {
  decodeToWav,
  encodeOmniVoiceReferenceSlice,
  OMNIVOICE_REFERENCE_KEEP_MAX_SEC,
  probeOmniVoiceAudioDuration,
  trimOmniVoiceReference,
} from "@/lib/tts/omnivoice-silence";
import { transcribeWithLocalWhisper } from "@/lib/tts/stt/local-whisper";

const MAX_REFERENCE_BYTES = 15 * 1024 * 1024;

export type OmniVoicePrepared = {
  audio: Buffer;
  transcript: string;
  userId: string;
  catalogVoiceId: string;
  wpm: number | null;
  /** `min(1, 160 / whole-sample wpm)`, clamped to 0.75–1.0. A chosen speed is applied by the caller. */
  speed: number;
};

type StoredRef = {
  sample_storage_path: string | null;
  reference_transcript: string | null;
  user_id: string | null;
  omnivoice_ref_path: string | null;
  omnivoice_ref_transcript: string | null;
  omnivoice_ref_wpm: number | null;
  omnivoice_sample_wpm: number | null;
  omnivoice_ref_sample_path: string | null;
  omnivoice_ref_source_transcript: string | null;
};

type WordTranscript = { text: string; words: TimedWord[] };

type WordTranscriber = (audio: Buffer) => Promise<WordTranscript | null>;

let wordTranscriberForTests: WordTranscriber | null = null;

/** Tests supply timestamps. Production uses the worker's faster-whisper. */
export function setOmniVoiceWordTranscriberForTests(fn: WordTranscriber | null): void {
  wordTranscriberForTests = fn;
}

/**
 * One align attempt. A cold Whisper sidecar took about 35s on the retry
 * that succeeded after a 17s failure, so this covers the model load plus
 * the sample. A second attempt runs when the first returns no words.
 */
export const OMNIVOICE_ALIGN_ATTEMPT_MS = 120_000;
export const OMNIVOICE_ALIGN_ATTEMPTS = 2;

/** m4a is decoded to WAV first. A pipe cannot seek to a trailing moov atom. */
async function bytesForWhisper(audio: Buffer): Promise<Buffer> {
  return (await decodeToWav(audio)) ?? audio;
}

async function hearOnce(audio: Buffer): Promise<WordTranscript | null> {
  const bytes = await bytesForWhisper(audio);
  if (wordTranscriberForTests) return wordTranscriberForTests(bytes);
  const result = await transcribeWithLocalWhisper(bytes, process.env, OMNIVOICE_ALIGN_ATTEMPT_MS, {
    words: true,
  });
  if (!result.ok) return null;
  return { text: result.text, words: result.words ?? [] };
}

/** Word timestamps, with one retry after a cold sidecar misses. */
async function alignWords(audio: Buffer): Promise<WordTranscript | null> {
  for (let attempt = 0; attempt < OMNIVOICE_ALIGN_ATTEMPTS; attempt++) {
    const heard = await hearOnce(audio);
    if (heard && heard.words.length > 0) return heard;
  }
  return null;
}

function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function isCurrent(row: StoredRef, samplePath: string, sourceTranscript: string): boolean {
  const sampleWpm = Number(row.omnivoice_sample_wpm);
  return (
    row.omnivoice_ref_sample_path === samplePath &&
    (row.omnivoice_ref_source_transcript ?? "") === sourceTranscript &&
    Boolean(row.omnivoice_ref_path) &&
    Boolean((row.omnivoice_ref_transcript ?? "").trim()) &&
    Number.isFinite(sampleWpm) &&
    sampleWpm > 0
  );
}

function preparedFrom(
  catalogVoiceId: string,
  userId: string,
  audio: Buffer,
  transcript: string,
  wpm: number | null
): OmniVoicePrepared {
  return {
    audio,
    transcript,
    userId,
    catalogVoiceId,
    wpm,
    speed: omnivoiceSpeechSpeed({ referenceWpm: wpm }),
  };
}

async function persistRef(opts: {
  cloneId: string;
  voiceId: string;
  samplePath: string;
  refPath: string;
  refTranscript: string;
  /** Whole-sample words per minute. This is the pace input. */
  wpm: number | null;
  sourceTranscript: string;
  fillTranscript: string | null;
}): Promise<void> {
  await execute(
    `UPDATE cloned_voices
       SET omnivoice_ref_path = ?,
           omnivoice_ref_transcript = ?,
           omnivoice_ref_wpm = ?,
           omnivoice_sample_wpm = ?,
           omnivoice_ref_sample_path = ?,
           omnivoice_ref_source_transcript = ?,
           reference_transcript = CASE
             WHEN reference_transcript IS NULL OR length(trim(reference_transcript)) = 0 THEN ?
             ELSE reference_transcript
           END
     WHERE id = ? AND fish_voice_id = ? AND deleted_at IS NULL
       AND sample_storage_path = ?`,
    [
      opts.refPath,
      opts.refTranscript,
      opts.wpm,
      opts.wpm,
      opts.samplePath,
      opts.sourceTranscript,
      opts.fillTranscript,
      opts.cloneId,
      opts.voiceId,
      opts.samplePath,
    ]
  );
}

/**
 * The reference this clone should send to OmniVoice.
 * A stored row is reused until the sample path or the transcript changes.
 */
export async function ensureOmniVoiceReference(opts: {
  catalogVoiceId: string;
  voiceId: string;
}): Promise<OmniVoicePrepared> {
  if (!opts.catalogVoiceId.startsWith("clone:")) {
    throw new ModalCloneReferenceError("OmniVoice reference is only for a cloned voice");
  }
  const cloneId = opts.catalogVoiceId.slice("clone:".length);
  await ensureTtsJobColumns().catch(() => undefined);
  const row = await queryOne<StoredRef>(
    `SELECT sample_storage_path, reference_transcript, user_id,
            omnivoice_ref_path, omnivoice_ref_transcript, omnivoice_ref_wpm,
            omnivoice_sample_wpm,
            omnivoice_ref_sample_path, omnivoice_ref_source_transcript
       FROM cloned_voices
      WHERE id = ? AND fish_voice_id = ? AND deleted_at IS NULL
      LIMIT 1`,
    [cloneId, opts.voiceId]
  );
  if (!row?.sample_storage_path) {
    throw new ModalCloneReferenceError("Clone reference sample is unavailable");
  }
  const userId = row.user_id || "anonymous";
  const samplePath = row.sample_storage_path;
  const storedTranscript = (row.reference_transcript ?? "").trim();
  if (
    storedTranscript &&
    isCurrent(row, samplePath, storedTranscript) &&
    row.omnivoice_ref_path &&
    row.omnivoice_ref_transcript
  ) {
    try {
      const audio = await downloadFile(row.omnivoice_ref_path);
      if (audio.length > 0 && audio.length <= MAX_REFERENCE_BYTES) {
        const wpm = Number(row.omnivoice_sample_wpm);
        return preparedFrom(
          opts.catalogVoiceId,
          userId,
          audio,
          row.omnivoice_ref_transcript.trim(),
          Number.isFinite(wpm) ? wpm : null
        );
      }
    } catch {
      /* The stored clip is gone. Build it again from the sample. */
    }
  }

  const sample = await downloadFile(samplePath);
  if (!sample.length || sample.length > MAX_REFERENCE_BYTES) {
    throw new ModalCloneReferenceError("Clone reference must be between 1 byte and 15 MiB");
  }
  const duration = await probeOmniVoiceAudioDuration(sample);
  const short = duration == null || duration <= OMNIVOICE_REFERENCE_KEEP_MAX_SEC;
  if (short) {
    let transcript = storedTranscript;
    let words: TimedWord[] | null = null;
    if (!transcript) {
      let heard: WordTranscript | null = null;
      for (let attempt = 0; attempt < OMNIVOICE_ALIGN_ATTEMPTS && !transcript; attempt++) {
        heard = await hearOnce(sample);
        transcript = (heard?.text ?? "").trim();
        if (heard && heard.words.length > 0) words = heard.words;
      }
      if (!transcript) {
        throw new ModalCloneReferenceError("Clone reference could not be transcribed");
      }
    }
    const wpm = omnivoiceReferencePaceWpm({
      words,
      transcript,
      durationSec: duration,
    });
    await persistRef({
      cloneId,
      voiceId: opts.voiceId,
      samplePath,
      refPath: samplePath,
      refTranscript: transcript,
      wpm,
      sourceTranscript: transcript,
      fillTranscript: storedTranscript ? null : transcript,
    });
    return preparedFrom(opts.catalogVoiceId, userId, sample, transcript, wpm);
  }

  const heard = await alignWords(sample);
  const window = heard && heard.words.length > 0 ? referenceWindowForWords(heard.words, duration) : null;
  const audio = window
    ? await encodeOmniVoiceReferenceSlice(sample, window.start, window.end)
    : null;
  if (window && audio) {
    const sampleWpm = omnivoiceReferencePaceWpm({
      words: heard!.words,
      transcript: storedTranscript || heard!.text,
      durationSec: duration,
    });
    const full = storedTranscript || heard!.text.trim();
    const uploaded = await uploadFile(
      "clones",
      `${cloneId}/omnivoice-ref.mp3`,
      audio,
      "audio/mpeg"
    );
    await persistRef({
      cloneId,
      voiceId: opts.voiceId,
      samplePath,
      refPath: uploaded.path,
      refTranscript: window.transcript,
      wpm: sampleWpm,
      sourceTranscript: full,
      fillTranscript: storedTranscript ? null : full,
    });
    return preparedFrom(opts.catalogVoiceId, userId, audio, window.transcript, sampleWpm);
  }

  console.warn(
    `[omnivoice-ref] alignment failed for ${opts.catalogVoiceId}; using the proportional trim`
  );
  const source = storedTranscript || (heard?.text ?? "").trim();
  const sampleWpm = omnivoiceReferencePaceWpm({
    words: heard?.words,
    transcript: source,
    durationSec: duration,
  });
  const trimmed = await trimOmniVoiceReference(sample, source);
  const uploaded = await uploadFile(
    "clones",
    `${cloneId}/omnivoice-ref.mp3`,
    trimmed.audio,
    "audio/mpeg"
  );
  await persistRef({
    cloneId,
    voiceId: opts.voiceId,
    samplePath,
    refPath: uploaded.path,
    refTranscript: trimmed.transcript || source,
    wpm: sampleWpm,
    sourceTranscript: source || trimmed.transcript,
    fillTranscript: storedTranscript ? null : source || trimmed.transcript || null,
  });
  return preparedFrom(
    opts.catalogVoiceId,
    userId,
    trimmed.audio,
    trimmed.transcript || source,
    sampleWpm
  );
}

/** Word count of a prepared transcript. Logs use this, not the words. */
export function omnivoiceReferenceWordCount(transcript: string): number {
  return wordCount(transcript);
}
