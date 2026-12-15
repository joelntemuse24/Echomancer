/**
 * One stored OmniVoice reference per clone.
 *
 * Built on the first OmniVoice use and again when the sample or the
 * stored transcript changes. The clip is a window from OmniVoice's 3–10 s
 * range chosen for clean phrase endings (`pickOmniVoiceReferenceWindow`),
 * and the transcript is exactly the words inside that cut. Any sample of
 * at least 3 s is picked, including one of 10 s. Under 3 s the sample is
 * kept whole. No readable pitch falls back to the previous cut.
 */

import { downloadFile, uploadFile } from "@/lib/storage";
import { execute, queryOne } from "@/lib/turso";
import { getClonedVoiceForUser } from "@/lib/turso/cloned-voices";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";
import { ModalCloneReferenceError } from "@/lib/tts/providers/modal-clone";
import {
  measuredWpm,
  omnivoiceSpeechSpeed,
  pickOmniVoiceReferenceWindow,
  referenceWindowForWords,
  referenceWindowScore,
  wholeSampleWpm,
  type ReferenceWordWindow,
  type TimedWord,
} from "@/lib/tts/omnivoice-align";
import {
  decodeToWav,
  encodeOmniVoiceReferenceSlice,
  OMNIVOICE_REFERENCE_MIN_SEC,
  probeOmniVoiceAudioDuration,
  trimOmniVoiceReference,
  wavPcmSamples,
} from "@/lib/tts/omnivoice-silence";
import { decodeMonoPcm } from "@/lib/tts/section-squeak-guard";
import { trackPitchTrack } from "@/lib/tts/squeak-guard";
import { transcribeWithLocalWhisper } from "@/lib/tts/stt/local-whisper";

const MAX_REFERENCE_BYTES = 15 * 1024 * 1024;

/**
 * Stored-reference version. Part of the stored object's name, not the
 * section cache: bumping it re-picks the window for a clone that is already
 * stored, without moving any narration section key. `v2` is the
 * phrase-ending picker; `v3` floors the ending drop at zero so a long, flat
 * window wins over a short, emphatic one. A row stored as
 * `omnivoice-ref.mp3` has no version and rebuilds on its next OmniVoice use.
 */
export const OMNIVOICE_REFERENCE_VERSION = 3;

/** `clones/<id>/omnivoice-ref-v3.mp3`. */
function referenceFilename(): string {
  return `omnivoice-ref-v${OMNIVOICE_REFERENCE_VERSION}.mp3`;
}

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

async function hearOnce(bytes: Buffer): Promise<WordTranscript | null> {
  if (wordTranscriberForTests) return wordTranscriberForTests(bytes);
  const result = await transcribeWithLocalWhisper(bytes, process.env, OMNIVOICE_ALIGN_ATTEMPT_MS, {
    words: true,
  });
  if (!result.ok) return null;
  return { text: result.text, words: result.words ?? [] };
}

/**
 * Word timestamps, with one retry after a cold sidecar misses. The last
 * attempt's text is kept even when it returned no word timings, so a caller
 * without a stored transcript still has something to store. `wav` is the
 * 16 kHz decode Whisper consumed, so the pitch track reuses it instead of
 * decoding the sample again.
 */
async function alignWords(
  audio: Buffer
): Promise<{ transcript: WordTranscript | null; wav: Buffer | null }> {
  let last: WordTranscript | null = null;
  let wav: Buffer | null = null;
  for (let attempt = 0; attempt < OMNIVOICE_ALIGN_ATTEMPTS; attempt++) {
    const bytes = await bytesForWhisper(audio);
    wav = bytes === audio ? null : bytes;
    const heard = await hearOnce(bytes);
    if (heard && heard.words.length > 0) return { transcript: heard, wav };
    if (heard?.text.trim()) last = heard;
  }
  return { transcript: last, wav };
}

/**
 * A stored row is current only when it was cut by this picker's version.
 * The file is `omnivoice-ref-vN.mp3` for `OMNIVOICE_REFERENCE_VERSION`.
 * A clone whose reference was cut by an older picker rebuilds from the same
 * sample on its next OmniVoice use. The section-cache variant names that
 * same version, so a take rendered from the old window is not replayed.
 */
function isCurrent(row: StoredRef, samplePath: string, sourceTranscript: string): boolean {
  const sampleWpm = Number(row.omnivoice_sample_wpm);
  return (
    (row.omnivoice_ref_path ?? "").endsWith(`/${referenceFilename()}`) &&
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
      // Both wpm columns are the whole-sample rate; see `schema-migrate.ts`.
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

type ReferenceId = { catalogVoiceId: string; voiceId: string };
const builds = new Map<string, {
  speculative: boolean;
  result: Promise<OmniVoicePrepared | undefined>;
}>();
let preparingSelection = false;

/** At most one speculative CPU reference build per worker. */
export async function prepareOwnedOmniVoiceReference(userId: string, catalogVoiceId: string): Promise<void> {
  if (preparingSelection || !catalogVoiceId.startsWith("clone:")) return;
  preparingSelection = true;
  try {
    const clone = await getClonedVoiceForUser(userId, catalogVoiceId.slice("clone:".length));
    if (!clone?.fish_voice_id || !clone.sample_storage_path) return;
    await loadReference({ catalogVoiceId, voiceId: clone.fish_voice_id }, userId);
  } finally {
    preparingSelection = false;
  }
}

/**
 * The reference this clone should send to OmniVoice.
 * A stored row is reused until the sample path or the transcript changes.
 */
export function ensureOmniVoiceReference(opts: ReferenceId): Promise<OmniVoicePrepared> {
  return loadReference(opts);
}

// A selection only builds missing artifacts. The book reads their bytes.
function loadReference(opts: ReferenceId, selectionOwner: string): Promise<OmniVoicePrepared | undefined>;
function loadReference(opts: ReferenceId): Promise<OmniVoicePrepared>;
async function loadReference(
  opts: ReferenceId,
  selectionOwner?: string
): Promise<OmniVoicePrepared | undefined> {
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
  if (selectionOwner !== undefined && row.user_id !== selectionOwner) return;
  const storedTranscript = (row.reference_transcript ?? "").trim();
  if (
    storedTranscript &&
    isCurrent(row, samplePath, storedTranscript) &&
    row.omnivoice_ref_path &&
    row.omnivoice_ref_transcript
  ) {
    if (selectionOwner !== undefined) return;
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

  const key = JSON.stringify([cloneId, opts.voiceId, userId, samplePath, storedTranscript]);
  const speculative = selectionOwner !== undefined;
  for (let existing = builds.get(key); existing; existing = builds.get(key)) {
    if (speculative || !existing.speculative) return existing.result;
    try {
      const prepared = await existing.result;
      if (prepared) return prepared;
    } catch {
      // A book still gets its own alignment attempt after background prep fails.
    }
  }
  const result = buildReference(opts, cloneId, userId, samplePath, storedTranscript, speculative)
    .finally(() => builds.delete(key));
  builds.set(key, { speculative, result });
  return result;
}

async function buildReference(
  opts: ReferenceId,
  cloneId: string,
  userId: string,
  samplePath: string,
  storedTranscript: string,
  speculative: boolean
): Promise<OmniVoicePrepared | undefined> {
  const sample = await downloadFile(samplePath);
  if (!sample.length || sample.length > MAX_REFERENCE_BYTES) {
    throw new ModalCloneReferenceError("Clone reference must be between 1 byte and 15 MiB");
  }
  const duration = await probeOmniVoiceAudioDuration(sample);
  // Without a duration there is nothing to cut against; send the sample as-is.
  if (duration == null) {
    const heard = await hearOnce(await bytesForWhisper(sample));
    const transcript = storedTranscript || (heard?.text ?? "").trim();
    if (!transcript) {
      throw new ModalCloneReferenceError("Clone reference could not be transcribed");
    }
    await persistRef({
      cloneId,
      voiceId: opts.voiceId,
      samplePath,
      refPath: samplePath,
      refTranscript: transcript,
      wpm: null,
      sourceTranscript: transcript,
      fillTranscript: storedTranscript ? null : transcript,
    });
    return preparedFrom(opts.catalogVoiceId, userId, sample, transcript, null);
  }
  // A sample with no word timings cannot be picked out of; today's cut is
  // kept for it and the reason is logged below.
  const heard = await alignWords(sample);
  const timed = heard.transcript && heard.transcript.words.length > 0 ? heard.transcript.words : [];
  const transcript = storedTranscript || (heard.transcript?.text ?? "").trim();
  const sampleWpm = wholeSampleWpm(timed, duration) ?? measuredWpm(transcript, duration);

  if (timed.length > 0) {
    // Pitch comes from the YIN tracker the reference gate already uses, run
    // on Whisper's own 16 kHz decode. In-process on the worker; no service.
    // Under 3 s there is no legal window, so the sample stays whole.
    const track =
      duration >= OMNIVOICE_REFERENCE_MIN_SEC
        ? trackPitchTrack(wavPcmSamples(heard.wav) ?? (await decodeMonoPcm(sample, 60_000, 16_000)), 16_000)
        : { voiced: [], unvoicedSec: [] };
    const pitches = track.voiced;
    const picked =
      duration >= OMNIVOICE_REFERENCE_MIN_SEC && pitches.length > 0
        ? pickOmniVoiceReferenceWindow(timed, pitches, track.unvoicedSec)
        : null;
    // The old cut: the first ~10 s when the sample is longer than that,
    // otherwise the whole file. Used only when the picker has no window.
    const previous = referenceWindowForWords(timed, duration);
    const chosen = picked?.window ?? previous;
    const span = (window: ReferenceWordWindow | null) =>
      window ? `${window.start.toFixed(2)}-${window.end.toFixed(2)}` : `whole (${duration.toFixed(2)})`;
    const scoreOf = (window: ReferenceWordWindow | null) => {
      const scored = window ? referenceWindowScore(window, pitches, track.unvoicedSec) : null;
      if (!scored) return "n/a";
      return scored.creaks > 0 ? `${scored.drop.toFixed(2)} creak=${scored.creaks}` : scored.drop.toFixed(2);
    };
    const fallback =
      picked?.window
        ? ""
        : duration < OMNIVOICE_REFERENCE_MIN_SEC
          ? " fallback=under 3s"
          : pitches.length === 0
            ? " fallback=no pitch"
            : " fallback=no readable ending";
    // One line per build: how many windows were scored, what was cut, and how
    // it compares with the sample-length cut this replaced.
    console.log(
      `[omnivoice-ref] ${opts.catalogVoiceId} candidates=${picked?.candidates ?? 0} ` +
        `chosen=${span(chosen)} score=${scoreOf(chosen)} ` +
        `previous=${span(previous)} score=${scoreOf(previous)}` +
        fallback
    );

    if (!chosen) {
      // Nothing needed cutting and no window qualified: the sample is kept.
      if (!transcript) {
        throw new ModalCloneReferenceError("Clone reference could not be transcribed");
      }
      const wpm = measuredWpm(transcript, duration);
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
    const audio = await encodeOmniVoiceReferenceSlice(sample, chosen.start, chosen.end);
    if (audio) {
      const uploaded = await uploadFile(
        "clones",
        `${cloneId}/${referenceFilename()}`,
        audio,
        "audio/mpeg"
      );
      await persistRef({
        cloneId,
        voiceId: opts.voiceId,
        samplePath,
        refPath: uploaded.path,
        refTranscript: chosen.transcript,
        wpm: sampleWpm,
        sourceTranscript: transcript || chosen.transcript,
        fillTranscript: storedTranscript ? null : transcript || chosen.transcript,
      });
      return preparedFrom(opts.catalogVoiceId, userId, audio, chosen.transcript, sampleWpm);
    }
  }

  if (speculative) return;
  const reason = timed.length === 0 ? "no word timestamps" : "the window could not be cut";
  console.warn(
    `[omnivoice-ref] ${reason} for ${opts.catalogVoiceId}; using the proportional trim`
  );
  const source = transcript;
  const trimmed = await trimOmniVoiceReference(sample, source);
  const uploaded = await uploadFile(
    "clones",
    `${cloneId}/${referenceFilename()}`,
    trimmed.audio,
    "audio/mpeg"
  );
  const wpm = measuredWpm(source || trimmed.transcript, duration);
  await persistRef({
    cloneId,
    voiceId: opts.voiceId,
    samplePath,
    refPath: uploaded.path,
    refTranscript: trimmed.transcript || source,
    wpm,
    sourceTranscript: source || trimmed.transcript,
    fillTranscript: storedTranscript ? null : source || trimmed.transcript || null,
  });
  return preparedFrom(
    opts.catalogVoiceId,
    userId,
    trimmed.audio,
    trimmed.transcript || source,
    wpm,
  );
}
