/**
 * One stored OmniVoice reference per clone.
 *
 * Built on the first OmniVoice use and again when the sample or the
 * stored transcript changes. The clip runs from the sample's first word to
 * the last sentence end within OmniVoice's 20 s ceiling, plus the speaker's
 * pause after it, and the transcript is exactly the words inside that cut. A
 * sample with no sentence end in range ends on its last word that fits. A
 * sample that fits whole is used whole, minus the silence at the start.
 *
 * The clip's pace against the whole sample is measured once, here, and stored
 * with the clone, so a book does no extra work (`omnivoice-pace.ts`).
 */

import { downloadFile, uploadFile } from "@/lib/storage";
import { execute, queryOne } from "@/lib/turso";
import { getClonedVoiceForUser } from "@/lib/turso/cloned-voices";
import { omnivoiceConfigured } from "@/lib/tts/providers/omnivoice-config";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";
import { ModalCloneReferenceError } from "@/lib/tts/providers/modal-clone";
import {
  omnivoiceSpeechSpeed,
  referenceWindowForWords,
  type TimedWord,
} from "@/lib/tts/omnivoice-align";
import type { PaceAudio } from "@/lib/tts/omnivoice-pace";
import {
  decodeToWav,
  encodeOmniVoiceReferenceSlice,
  probeOmniVoiceAudioDuration,
  trimOmniVoiceReference,
} from "@/lib/tts/omnivoice-silence";
import { transcribeReferenceWithCohereNano } from "@/lib/tts/stt/cohere-nano";

const MAX_REFERENCE_BYTES = 15 * 1024 * 1024;

/**
 * Stored-reference version. Part of the stored object's name, so bumping it
 * rebuilds the reference of a clone that is already stored, and part of the
 * section cache variant, so takes made from an older reference are not
 * replayed. v2 was the phrase-ending picker, v3 floored its drop at zero, v4
 * was the first word up to OmniVoice's 20 s ceiling, v5 ends the clip on a
 * sentence end with the speaker's pause and carries a measured pace, v6
 * transcribes the sample with Cohere Transcribe 2 Nano instead of Whisper
 * base. A row
 * stored as omnivoice-ref.mp3 has no version and rebuilds on its next
 * OmniVoice use.
 */
export const OMNIVOICE_REFERENCE_VERSION = 6;

/** `clones/<id>/omnivoice-ref-v6.mp3`. */
function referenceFilename(): string {
  return `omnivoice-ref-v${OMNIVOICE_REFERENCE_VERSION}.mp3`;
}

export type OmniVoicePrepared = {
  audio: Buffer;
  transcript: string;
  userId: string;
  catalogVoiceId: string;
  /**
   * The clip's pace against its whole sample, from the model's own estimator.
   * Null when it could not be measured; the clip's own pace is used then.
   */
  pace: number | null;
  /** The pace as sent, inside 0.75–1.0. A chosen speed is applied by the caller. */
  speed: number;
};

type StoredRef = {
  sample_storage_path: string | null;
  reference_transcript: string | null;
  user_id: string | null;
  omnivoice_ref_path: string | null;
  omnivoice_ref_transcript: string | null;
  omnivoice_pace: number | null;
  omnivoice_ref_sample_path: string | null;
  omnivoice_ref_source_transcript: string | null;
};

type WordTranscript = { text: string; words: TimedWord[] };

type WordTranscriber = (audio: Buffer) => Promise<WordTranscript | null>;

let wordTranscriberForTests: WordTranscriber | null = null;

type PaceMeasurer = (clip: PaceAudio, sample: PaceAudio) => Promise<number | null>;

let paceMeasurerForTests: PaceMeasurer | null = null;

/** Tests supply a pace. Production asks the OmniVoice container. */
export function setOmniVoicePaceMeasurerForTests(fn: PaceMeasurer | null): void {
  paceMeasurerForTests = fn;
}

async function measurePace(clip: PaceAudio, sample: PaceAudio): Promise<number | null> {
  if (paceMeasurerForTests) return paceMeasurerForTests(clip, sample);
  const { measureOmniVoicePace } = await import("@/lib/tts/omnivoice-pace");
  return measureOmniVoicePace(clip, sample);
}

/** Tests supply timestamps. Production uses the worker's Cohere Transcribe 2 Nano. */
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
  const result = await transcribeReferenceWithCohereNano(bytes, process.env, OMNIVOICE_ALIGN_ATTEMPT_MS);
  if (!result.ok) return null;
  return { text: result.text, words: result.words ?? [] };
}

/**
 * Word timestamps, with one retry after a cold sidecar misses. The last
 * attempt's text is kept even when it returned no word timings, so a caller
 * without a stored transcript still has something to store.
 */
async function alignWords(audio: Buffer): Promise<WordTranscript | null> {
  let last: WordTranscript | null = null;
  for (let attempt = 0; attempt < OMNIVOICE_ALIGN_ATTEMPTS; attempt++) {
    const heard = await hearOnce(await bytesForWhisper(audio));
    if (heard && heard.words.length > 0) return heard;
    if (heard?.text.trim()) last = heard;
  }
  return last;
}

/**
 * A stored row is current only when it was cut under this reference version.
 * The file is `omnivoice-ref-vN.mp3` for `OMNIVOICE_REFERENCE_VERSION`.
 * A clone whose reference was cut by an older picker rebuilds from the same
 * sample on its next OmniVoice use. The section-cache variant names that
 * same version, so a take rendered from the old window is not replayed.
 */
function isCurrent(row: StoredRef, samplePath: string, sourceTranscript: string): boolean {
  const pace = Number(row.omnivoice_pace);
  return (
    (row.omnivoice_ref_path ?? "").endsWith(`/${referenceFilename()}`) &&
    row.omnivoice_ref_sample_path === samplePath &&
    (row.omnivoice_ref_source_transcript ?? "") === sourceTranscript &&
    Boolean(row.omnivoice_ref_path) &&
    Boolean((row.omnivoice_ref_transcript ?? "").trim()) &&
    Number.isFinite(pace) &&
    pace > 0
  );
}

function preparedFrom(
  catalogVoiceId: string,
  userId: string,
  audio: Buffer,
  transcript: string,
  pace: number | null
): OmniVoicePrepared {
  return {
    audio,
    transcript,
    userId,
    catalogVoiceId,
    pace,
    speed: omnivoiceSpeechSpeed({ referencePace: pace }),
  };
}

async function persistRef(opts: {
  cloneId: string;
  voiceId: string;
  samplePath: string;
  refPath: string;
  refTranscript: string;
  /** The clip's pace against its whole sample. 1 when the clip is the whole sample. */
  pace: number;
  sourceTranscript: string;
  fillTranscript: string | null;
}): Promise<void> {
  await execute(
    `UPDATE cloned_voices
       SET omnivoice_ref_path = ?,
           omnivoice_ref_transcript = ?,
           omnivoice_pace = ?,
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
      opts.pace,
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
 * Build this clone's OmniVoice reference ahead of the first book.
 *
 * `inline` runs the build in this process, which is what the worker does
 * (it owns the sample and the sidecar). A serverless caller cannot hold the
 * request for a minute, so it hands the work to the worker instead, without
 * waiting on that handoff: the clone is already saved and the response must
 * not sit behind a background build. Both paths are best-effort — the first
 * use builds the reference again if this did not land.
 *
 * Only an OmniVoice book needs it. A deployment that still defaults to S2
 * or Fish skips the work entirely.
 */
export async function prepareCloneReferenceForUse(opts: {
  userId: string;
  catalogVoiceId: string;
  inline: boolean;
}): Promise<boolean> {
  if (!opts.catalogVoiceId.startsWith("clone:")) return false;
  // A stored pin wins over the env, but a clone created now has no book yet.
  // The env is therefore the whole decision: an explicit Fish or S2 choice,
  // or no OmniVoice endpoint, means this reference is never used.
  const explicit = (process.env.CLONE_TTS_PROVIDER || "").trim().toLowerCase();
  if (explicit === "fish" || explicit === "openrouter" || explicit === "modal") return false;
  if (!omnivoiceConfigured()) return false;
  if (opts.inline) {
    await prepareOwnedOmniVoiceReference(opts.userId, opts.catalogVoiceId);
    return true;
  }
  const { requestWorkerCloneReference } = await import("@/lib/jobs/takehome-worker-client");
  void requestWorkerCloneReference(opts.userId, opts.catalogVoiceId).catch(() => false);
  return true;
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
            omnivoice_ref_path, omnivoice_ref_transcript, omnivoice_pace,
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
        const pace = Number(row.omnivoice_pace);
        return preparedFrom(
          opts.catalogVoiceId,
          userId,
          audio,
          row.omnivoice_ref_transcript.trim(),
          Number.isFinite(pace) ? pace : null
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

/**
 * The CPU half of a reference build: decode, transcribe with Cohere, and cut.
 * It writes nothing and calls no GPU, so it runs the same on this process
 * or in a Modal CPU container (\`reference\` task in \`cpu/runner.ts\`).
 *
 * - \`whole\`: the sample has no duration; it is sent as-is at pace 1.
 * - \`window\`: cut on a word window. The pace is measured by the publisher.
 * - \`trim\`: no word window; the proportional trim.
 * - \`none\`: a speculative build found no window and stores nothing.
 */
export type OmniVoiceReferenceCut =
  | { kind: "whole"; transcript: string }
  | {
      kind: "window";
      audio: Buffer;
      /** The words inside the cut. */
      clipTranscript: string;
      /** Every timed word of the sample, for the pace comparison. */
      sampleTranscript: string;
      wholeSample: boolean;
      /** Stored transcript, else what Cohere heard. May be empty. */
      transcript: string;
    }
  | { kind: "trim"; audio: Buffer; clipTranscript: string; transcript: string }
  | { kind: "none" };

export async function cutOmniVoiceReference(
  sample: Buffer,
  storedTranscript: string,
  speculative: boolean,
  label: string
): Promise<OmniVoiceReferenceCut> {
  const duration = await probeOmniVoiceAudioDuration(sample);
  // Without a duration there is nothing to cut against; send the sample as-is.
  if (duration == null) {
    const heard = await hearOnce(await bytesForWhisper(sample));
    const transcript = storedTranscript || (heard?.text ?? "").trim();
    if (!transcript) {
      throw new ModalCloneReferenceError("Clone reference could not be transcribed");
    }
    return { kind: "whole", transcript };
  }
  // A sample with no word timings cannot be cut on a word; the proportional
  // trim below handles it and the reason is logged.
  const heard = await alignWords(sample);
  const timed = heard && heard.words.length > 0 ? heard.words : [];
  const transcript = storedTranscript || (heard?.text ?? "").trim();

  const chosen =
    timed.length > 0 ? referenceWindowForWords(timed, { sampleEndSec: duration }) : null;
  if (chosen) {
    console.log(
      `[omnivoice-ref] ${label} chosen=${chosen.start.toFixed(2)}-${chosen.end.toFixed(2)} ` +
        `of ${duration.toFixed(2)}s ends_on=${chosen.endsOn} whole_sample=${chosen.wholeSample}`
    );
    const audio = await encodeOmniVoiceReferenceSlice(sample, chosen.start, chosen.end);
    if (audio) {
      return {
        kind: "window",
        audio,
        clipTranscript: chosen.transcript,
        sampleTranscript: timed.map((word) => word.word.trim()).filter(Boolean).join(" "),
        wholeSample: chosen.wholeSample,
        transcript,
      };
    }
  }

  if (speculative) return { kind: "none" };
  const reason = timed.length === 0 ? "no word timestamps" : "the window could not be cut";
  console.warn(`[omnivoice-ref] ${reason} for ${label}; using the proportional trim`);
  const trimmed = await trimOmniVoiceReference(sample, transcript);
  return { kind: "trim", audio: trimmed.audio, clipTranscript: trimmed.transcript, transcript };
}

/**
 * The cut, from a Modal CPU container when this worker dispatches CPU work
 * there, else in this process. A container that cannot be reached or fails
 * falls back to this process for a book, so the book still gets the same
 * cut (or the trim) it got before. A speculative build just stops.
 */
async function cutReference(
  opts: ReferenceId,
  cloneId: string,
  samplePath: string,
  sample: Buffer,
  storedTranscript: string,
  speculative: boolean
): Promise<OmniVoiceReferenceCut> {
  const { cpuRunner } = await import("@/lib/cpu/runner");
  if (cpuRunner() === "modal") {
    const { cutReferenceOnCpuFleet } = await import("@/lib/cpu/reference-dispatch");
    try {
      return await cutReferenceOnCpuFleet({
        cloneId,
        samplePath,
        storedTranscript,
        speculative,
        label: opts.catalogVoiceId,
      });
    } catch (err) {
      if (err instanceof ModalCloneReferenceError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      if (speculative) {
        console.warn(`[omnivoice-ref] CPU fleet cut failed for ${opts.catalogVoiceId}: ${message}`);
        return { kind: "none" };
      }
      console.warn(
        `[omnivoice-ref] CPU fleet cut failed for ${opts.catalogVoiceId}: ${message}; cutting here`
      );
    }
  }
  return cutOmniVoiceReference(sample, storedTranscript, speculative, opts.catalogVoiceId);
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
  const cut = await cutReference(opts, cloneId, samplePath, sample, storedTranscript, speculative);
  if (cut.kind === "none") return;
  if (cut.kind === "whole") {
    await persistRef({
      cloneId,
      voiceId: opts.voiceId,
      samplePath,
      refPath: samplePath,
      refTranscript: cut.transcript,
      pace: 1,
      sourceTranscript: cut.transcript,
      fillTranscript: storedTranscript ? null : cut.transcript,
    });
    return preparedFrom(opts.catalogVoiceId, userId, sample, cut.transcript, 1);
  }
  if (cut.kind === "window") {
    // A clip that is the whole sample has no other pace to be compared with.
    // Otherwise the container compares the two once, here.
    const pace = cut.wholeSample
      ? 1
      : await measurePace(
          { audio: cut.audio, transcript: cut.clipTranscript },
          { audio: sample, transcript: cut.sampleTranscript }
        );
    const uploaded = await uploadFile(
      "clones",
      `${cloneId}/${referenceFilename()}`,
      cut.audio,
      "audio/mpeg"
    );
    // No pace means the container could not be reached. The book renders at
    // the clip's own pace, and the reference is built again on the next use.
    if (pace != null) {
      await persistRef({
        cloneId,
        voiceId: opts.voiceId,
        samplePath,
        refPath: uploaded.path,
        refTranscript: cut.clipTranscript,
        pace,
        sourceTranscript: cut.transcript || cut.clipTranscript,
        fillTranscript: storedTranscript ? null : cut.transcript || cut.clipTranscript,
      });
    }
    return preparedFrom(opts.catalogVoiceId, userId, cut.audio, cut.clipTranscript, pace);
  }

  const source = cut.transcript;
  const uploaded = await uploadFile(
    "clones",
    `${cloneId}/${referenceFilename()}`,
    cut.audio,
    "audio/mpeg"
  );
  await persistRef({
    cloneId,
    voiceId: opts.voiceId,
    samplePath,
    refPath: uploaded.path,
    refTranscript: cut.clipTranscript || source,
    pace: 1,
    sourceTranscript: source || cut.clipTranscript,
    fillTranscript: storedTranscript ? null : source || cut.clipTranscript || null,
  });
  return preparedFrom(
    opts.catalogVoiceId,
    userId,
    cut.audio,
    cut.clipTranscript || source,
    1
  );
}
