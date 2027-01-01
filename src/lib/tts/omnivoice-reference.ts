/**
 * One stored OmniVoice reference per clone.
 *
 * Built on the first OmniVoice use and again when the sample or the
 * stored transcript changes. The clip is whole sentences only: it starts
 * at a sentence start and ends at a sentence end within OmniVoice's 20 s
 * ceiling, padded halfway into the neighbouring silence, and the
 * transcript is exactly the words inside that cut. A sample with no
 * complete sentence span — no sentence end in range, no sentence start,
 * no word timestamps, an unreadable duration, a cut that cannot be
 * encoded, or a re-transcription that does not match the cut — is
 * rejected ({@link ModalCloneReferenceError}); the sample is never sent
 * whole, cut at a word, or trimmed by silence fraction instead.
 *
 * The clip's pace against the whole sample is measured once, here, and stored
 * with the clone, so a book does no extra work (`omnivoice-pace.ts`).
 */

import { requestWorkerCloneReference } from "@/lib/jobs/takehome-worker-client";
import { downloadFile, uploadFile } from "@/lib/storage";
import { execute, queryOne } from "@/lib/turso";
import { getClonedVoiceForUser } from "@/lib/turso/cloned-voices";
import { isLocalCloneVoiceId } from "@/lib/tts/fish-clone";
import { omnivoiceConfigured } from "@/lib/tts/providers/omnivoice-config";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";
import { ModalCloneReferenceError } from "@/lib/tts/clone-reference";
import {
  omnivoiceSpeechSpeed,
  referenceWindowForWords,
  type TimedWord,
} from "@/lib/tts/omnivoice-align";
import type { PaceAudio } from "@/lib/tts/omnivoice-pace";
import {
  decodeToWav,
  detectSilenceSpans,
  encodeOmniVoiceReferenceSlice,
  probeOmniVoiceAudioDuration,
} from "@/lib/tts/omnivoice-silence";
import { transcribeReferenceWithCohereNano } from "@/lib/tts/stt/cohere-nano";
import { checkTranscriptAlignment } from "@/lib/tts/transcript-qa";

const MAX_REFERENCE_BYTES = 15 * 1024 * 1024;

/**
 * Stored-reference version. Part of the stored object's name, so bumping it
 * rebuilds the reference of a clone that is already stored, and part of the
 * section cache variant, so takes made from an older reference are not
 * replayed. v2 was the phrase-ending picker, v3 floored its drop at zero, v4
 * was the first word up to OmniVoice's 20 s ceiling, v5 ends the clip on a
 * sentence end with the speaker's pause and carries a measured pace, v6
 * transcribes the sample with Cohere Transcribe 2 Nano instead of Whisper
 * base, v7 starts and ends only on complete sentence boundaries, pads into
 * the neighbouring measured silence, drops the whole-sample and
 * proportional-trim fallbacks, and verifies the cut by re-transcribing it.
 * A row stored as omnivoice-ref.mp3 has no version and rebuilds on its next
 * OmniVoice use.
 */
export const OMNIVOICE_REFERENCE_VERSION = 7;

/**
 * The user-facing rejection for a clip with no usable complete sentence.
 * Thrown as {@link ModalCloneReferenceError}, which stops the book with
 * this message instead of speaking it in a substituted voice.
 */
export const OMNIVOICE_NO_COMPLETE_SENTENCE_MESSAGE =
  "This clip has no complete sentence we can use as a voice reference. Please upload another clip with at least one full sentence.";

/**
 * Verification could not run at all (the transcriber failed, as opposed to
 * hearing something different). That says nothing about the clip, so the
 * message asks for a retry rather than another upload — but the cut is
 * still rejected: an unverified transcript is never stored or sent.
 */
export const OMNIVOICE_REFERENCE_UNVERIFIED_MESSAGE =
  "This clip could not be verified as a voice reference. Please try again.";

/** `clones/<id>/omnivoice-ref-v7.mp3`. */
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

async function measurePace(clip: PaceAudio, sample: PaceAudio, signal?: AbortSignal): Promise<number | null> {
  if (paceMeasurerForTests) return paceMeasurerForTests(clip, sample);
  const { measureOmniVoicePace } = await import("@/lib/tts/omnivoice-pace");
  return measureOmniVoicePace(clip, sample, process.env, fetch, signal);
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

type ReferenceId = {
  catalogVoiceId: string;
  voiceId: string;
  /** Per-read reference: check ownership again, never persist a missing cut. */
  reader?: { userId: string; signal: AbortSignal };
};
const builds = new Map<string, {
  speculative: boolean;
  result: Promise<OmniVoicePrepared | undefined>;
}>();
let preparingSelection = false;

/**
 * Prepared reference bytes for clones this process already loaded.
 * Keyed by the stored row, so a rebuilt clip misses. Bounded because a
 * worker stays up across many books.
 */
const PREPARED_REFERENCE_CACHE_MAX = 8;
const preparedReferences = new Map<string, OmniVoicePrepared>();
const preparedLoads = new Map<string, Promise<Buffer | null>>();

function preparedReferenceKey(
  cloneId: string,
  voiceId: string,
  row: Pick<StoredRef, "omnivoice_ref_path" | "omnivoice_ref_transcript" | "omnivoice_pace">
): string {
  return JSON.stringify([
    cloneId,
    voiceId,
    row.omnivoice_ref_path,
    (row.omnivoice_ref_transcript ?? "").trim(),
    Number(row.omnivoice_pace),
  ]);
}

function readPreparedReference(key: string): OmniVoicePrepared | null {
  const hit = preparedReferences.get(key);
  if (!hit) return null;
  preparedReferences.delete(key);
  preparedReferences.set(key, hit);
  return hit;
}

function rememberPreparedReference(key: string, prepared: OmniVoicePrepared): void {
  preparedReferences.delete(key);
  preparedReferences.set(key, prepared);
  while (preparedReferences.size > PREPARED_REFERENCE_CACHE_MAX) {
    const oldest = preparedReferences.keys().next();
    if (oldest.done) break;
    preparedReferences.delete(oldest.value);
  }
}

/** Drop cached reference bytes. Tests reuse clone ids across cases. */
export function resetOmniVoiceReferenceCacheForTests(): void {
  preparedReferences.clear();
  preparedLoads.clear();
}

async function loadStoredReferenceAudio(
  key: string,
  path: string
): Promise<Buffer | null> {
  const pending = preparedLoads.get(key);
  if (pending) return pending;
  const load = (async () => {
    try {
      const audio = await downloadFile(path);
      if (audio.length > 0 && audio.length <= MAX_REFERENCE_BYTES) return audio;
      return null;
    } catch {
      return null;
    }
  })();
  preparedLoads.set(key, load);
  try {
    return await load;
  } finally {
    if (preparedLoads.get(key) === load) preparedLoads.delete(key);
  }
}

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
 * request for the cut itself, so it waits only until the worker accepts
 * `POST /clone-reference-prep` (the worker returns 202 and builds in the
 * background). The caller does not need `OMNIVOICE_TTS_URL`: that endpoint
 * lives on the worker, and a floating fetch is dropped when the isolate
 * freezes, which left the cut on the first book's path to section 0.
 * Both paths are best-effort — the first use builds the reference again
 * if this did not land.
 *
 * An explicit Fish choice skips the work. The worker also skips it
 * when OmniVoice is not the engine there.
 */
export async function prepareCloneReferenceForUse(opts: {
  userId: string;
  catalogVoiceId: string;
  inline: boolean;
}): Promise<boolean> {
  if (!opts.catalogVoiceId.startsWith("clone:")) return false;
  const clone = await getClonedVoiceForUser(
    opts.userId,
    opts.catalogVoiceId.slice("clone:".length)
  );
  const local = isLocalCloneVoiceId(clone?.fish_voice_id);
  const explicit = (process.env.CLONE_TTS_PROVIDER || "").trim().toLowerCase();
  if (
    !local &&
    (explicit === "fish" || explicit === "openrouter" || explicit === "modal")
  ) {
    return false;
  }
  if (opts.inline) {
    if (!omnivoiceConfigured()) return false;
    await prepareOwnedOmniVoiceReference(opts.userId, opts.catalogVoiceId);
    return true;
  }
  return requestWorkerCloneReference(opts.userId, opts.catalogVoiceId);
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
  if (!row?.sample_storage_path || (opts.reader && row.user_id !== opts.reader.userId)) {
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
    const cacheKey = preparedReferenceKey(cloneId, opts.voiceId, row);
    const cached = opts.reader ? null : readPreparedReference(cacheKey);
    if (cached) {
      return preparedFrom(
        opts.catalogVoiceId,
        userId,
        cached.audio,
        cached.transcript,
        cached.pace
      );
    }
    const audio = await loadStoredReferenceAudio(cacheKey, row.omnivoice_ref_path);
    if (audio) {
      const pace = Number(row.omnivoice_pace);
      const prepared = preparedFrom(
        opts.catalogVoiceId,
        userId,
        audio,
        row.omnivoice_ref_transcript.trim(),
        Number.isFinite(pace) ? pace : null
      );
      if (!opts.reader) rememberPreparedReference(cacheKey, prepared);
      return prepared;
    }
    /* The stored clip is gone. Build it again from the sample. */
  }

  if (opts.reader) {
    opts.reader.signal.throwIfAborted();
    const reference = await buildReference(opts, cloneId, userId, samplePath, storedTranscript, false);
    if (!reference) throw new ModalCloneReferenceError("Clone reference is unavailable");
    return reference;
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

/** Tokens for the endpoint check: case- and punctuation-insensitive. */
function referenceTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}']+/gu, " ")
    .replace(/'/g, "")
    .split(/\s+/)
    .filter(Boolean);
}

/** Filler tokens ASR appends at a clip edge that carry no sentence word. */
const REFERENCE_FILLER_TOKENS = new Set([
  "um",
  "uh",
  "umm",
  "uhh",
  "hmm",
  "mm",
  "mhm",
  "er",
  "ah",
  "eh",
]);

/**
 * Does a re-transcription of the cut say the same words as the words
 * inside the cut? Case and punctuation are normalised away. The first and
 * last words must survive — hearing a different start or end means the
 * cut is not the sentence span it claims to be — and the word-level
 * comparison must be clean under the section-QA rules
 * ({@link checkTranscriptAlignment}: word error rate over `QA_WER_MAX`,
 * or a skipped/repeated run of `QA_RUN_WORDS`, is a mismatch).
 *
 * Edge tolerance, for normal ASR variation at the boundaries only:
 *
 * - Leading (and trailing) filler tokens the transcriber heard around the
 *   sentence ("Um, …") are dropped first, unless the expected edge word is
 *   that filler itself. A filler before a missing first word does not
 *   rescue the clip: once fillers are gone the first word must still be
 *   the expected one.
 * - A word the transcriber split into two tokens at an edge ("some thing"
 *   for "something"), or merged from two into one, is unified before the
 *   endpoint and alignment checks, so the split does not count as two
 *   word errors against a short clip.
 *
 * Everything stricter stays strict: a missing, substituted, or merely
 * similar first or last word is still a mismatch, because endpoint
 * agreement is the evidence that the cut starts and ends where the word
 * timestamps claimed. Interior substitutions and insertions are judged
 * only by the alignment rules above.
 */
export function referenceTranscriptMatches(expected: string, heard: string): boolean {
  const exp = referenceTokens(expected);
  const got = referenceTokens(heard);
  if (exp.length === 0 || got.length === 0) return false;

  while (
    got.length > 1 &&
    REFERENCE_FILLER_TOKENS.has(got[0]!) &&
    got[0] !== exp[0]
  ) {
    got.shift();
  }
  while (
    got.length > 1 &&
    REFERENCE_FILLER_TOKENS.has(got[got.length - 1]!) &&
    got[got.length - 1] !== exp[exp.length - 1]
  ) {
    got.pop();
  }

  const expAdj = [...exp];
  const gotAdj = [...got];
  if (!unifyEdgeWord(expAdj, gotAdj, "first")) return false;
  if (!unifyEdgeWord(expAdj, gotAdj, "last")) return false;
  return (
    checkTranscriptAlignment(expAdj.join(" "), gotAdj.join(" ")).flags.length === 0
  );
}

/**
 * Unify a split or merged word at one edge. Returns false when the edge
 * words neither match nor join up — a missing or different edge word.
 */
function unifyEdgeWord(
  exp: string[],
  got: string[],
  edge: "first" | "last"
): boolean {
  const expAt = edge === "first" ? 0 : exp.length - 1;
  const gotAt = edge === "first" ? 0 : got.length - 1;
  if (exp[expAt] === got[gotAt]) return true;
  // The two edge tokens in spoken order, joined: "some"+"thing" at the
  // start, "new"+"world" at the end.
  const gotPair =
    edge === "first"
      ? got[1] !== undefined
        ? got[0]! + got[1]
        : null
      : got[gotAt - 1] !== undefined
        ? got[gotAt - 1]! + got[gotAt]!
        : null;
  const expPair =
    edge === "first"
      ? exp[1] !== undefined
        ? exp[0]! + exp[1]
        : null
      : exp[expAt - 1] !== undefined
        ? exp[expAt - 1]! + exp[expAt]!
        : null;
  // Heard split the expected edge word into two tokens.
  if (gotPair !== null && gotPair === exp[expAt]) {
    if (edge === "first") got.splice(0, 2, exp[expAt]!);
    else got.splice(got.length - 2, 2, exp[expAt]!);
    return true;
  }
  // Heard merged the two expected edge words into one token.
  if (expPair !== null && expPair === got[gotAt]) {
    if (edge === "first") exp.splice(0, 2, got[gotAt]!);
    else exp.splice(exp.length - 2, 2, got[gotAt]!);
    return true;
  }
  return false;
}

/**
 * Re-transcribe the encoded cut with the same transcriber used for
 * alignment (Cohere Nano in production, the test hook in tests) and
 * compare it with the words inside the cut.
 *
 * A mismatch rejects with {@link OMNIVOICE_NO_COMPLETE_SENTENCE_MESSAGE}:
 * the clip that was cut is not the sentence span the timestamps claimed,
 * so it is not a usable reference. A transcriber failure is different —
 * nothing was heard either way — so it rejects with
 * {@link OMNIVOICE_REFERENCE_UNVERIFIED_MESSAGE} instead of blaming the
 * clip, and still never accepts the cut on trust.
 */
async function verifyReferenceCut(
  audio: Buffer,
  expectedTranscript: string,
  label: string
): Promise<void> {
  let heard: WordTranscript | null;
  try {
    heard = await hearOnce(await bytesForWhisper(audio));
  } catch {
    throw new ModalCloneReferenceError(OMNIVOICE_REFERENCE_UNVERIFIED_MESSAGE);
  }
  if (!heard) {
    throw new ModalCloneReferenceError(OMNIVOICE_REFERENCE_UNVERIFIED_MESSAGE);
  }
  // Timed words, when the transcriber returned them, are the same kind of
  // evidence the expected transcript was built from; the plain text is the
  // fallback for a transcriber that returned no timings.
  const heardText = heard.words.length > 0
    ? heard.words.map((word) => word.word).join(" ")
    : heard.text;
  if (!referenceTranscriptMatches(expectedTranscript, heardText)) {
    console.warn(`[omnivoice-ref] ${label} re-transcription does not match the cut`);
    throw new ModalCloneReferenceError(OMNIVOICE_NO_COMPLETE_SENTENCE_MESSAGE);
  }
}

/**
 * The CPU half of a reference build: decode, transcribe with Cohere, and cut.
 * It writes nothing and calls no GPU, so it runs the same on this process
 * or in a Modal CPU container (\`reference\` task in \`cpu/runner.ts\`).
 *
 * - \`window\`: cut on complete sentences, re-transcription verified. The
 *   pace is measured by the publisher.
 * - \`none\`: a speculative build found no usable sentence span and stores
 *   nothing. A book (non-speculative) never gets this: it throws
 *   {@link ModalCloneReferenceError} with the user-facing message instead.
 */
export type OmniVoiceReferenceCut =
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
  | { kind: "none" };

export async function cutOmniVoiceReference(
  sample: Buffer,
  storedTranscript: string,
  speculative: boolean,
  label: string
): Promise<OmniVoiceReferenceCut> {
  try {
    const duration = await probeOmniVoiceAudioDuration(sample);
    // Without a readable duration there is nothing to cut against, and no
    // sentence span can be verified inside it.
    if (duration == null) {
      throw new ModalCloneReferenceError(OMNIVOICE_NO_COMPLETE_SENTENCE_MESSAGE);
    }
    const heard = await alignWords(sample);
    const timed = heard && heard.words.length > 0 ? heard.words : [];
    const transcript = storedTranscript || (heard?.text ?? "").trim();
    if (timed.length === 0) {
      throw new ModalCloneReferenceError(OMNIVOICE_NO_COMPLETE_SENTENCE_MESSAGE);
    }

    const silenceSpans = await detectSilenceSpans(sample, duration);
    const chosen = referenceWindowForWords(timed, {
      sampleEndSec: duration,
      silenceSpans,
      storedTranscript,
    });
    if (!chosen) {
      throw new ModalCloneReferenceError(OMNIVOICE_NO_COMPLETE_SENTENCE_MESSAGE);
    }
    console.log(
      `[omnivoice-ref] ${label} chosen=${chosen.start.toFixed(2)}-${chosen.end.toFixed(2)} ` +
        `of ${duration.toFixed(2)}s sentences=${chosen.startIndex}-${chosen.endIndex} ` +
        `whole_sample=${chosen.wholeSample}`
    );
    const audio = await encodeOmniVoiceReferenceSlice(sample, chosen.start, chosen.end);
    if (!audio) {
      throw new ModalCloneReferenceError(OMNIVOICE_NO_COMPLETE_SENTENCE_MESSAGE);
    }
    await verifyReferenceCut(audio, chosen.transcript, label);
    return {
      kind: "window",
      audio,
      clipTranscript: chosen.transcript,
      sampleTranscript: timed.map((word) => word.word.trim()).filter(Boolean).join(" "),
      wholeSample: chosen.wholeSample,
      transcript,
    };
  } catch (err) {
    // A speculative (background) build stores nothing on a rejection and
    // the first book retries the cut itself, where the same rejection
    // stops the book with the message.
    if (speculative && err instanceof ModalCloneReferenceError) {
      console.warn(
        `[omnivoice-ref] speculative cut for ${label} rejected: ${err.message}`
      );
      return { kind: "none" };
    }
    throw err;
  }
}

/**
 * The cut, from a Modal CPU container when this worker dispatches CPU work
 * there, else in this process. A container that cannot be reached or fails
 * (other than a rejection, which is an answer) falls back to this process
 * for a book, so the book still gets the same cut it got before. A
 * speculative build just stops.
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
  opts.reader?.signal.throwIfAborted();
  const cut = opts.reader
    ? await cutOmniVoiceReference(sample, storedTranscript, false, opts.catalogVoiceId)
    : await cutReference(opts, cloneId, samplePath, sample, storedTranscript, speculative);
  opts.reader?.signal.throwIfAborted();
  if (cut.kind === "none") return;
  // A clip that is the whole sample has no other pace to be compared with.
  // Otherwise the container compares the two once, here.
  const pace = cut.wholeSample
    ? 1
    : await measurePace(
        { audio: cut.audio, transcript: cut.clipTranscript },
        { audio: sample, transcript: cut.sampleTranscript },
        opts.reader?.signal
      );
  if (opts.reader) {
    return preparedFrom(opts.catalogVoiceId, userId, cut.audio, cut.clipTranscript, pace);
  }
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
    const prepared = preparedFrom(
      opts.catalogVoiceId,
      userId,
      cut.audio,
      cut.clipTranscript,
      pace
    );
    rememberPreparedReference(
      preparedReferenceKey(cloneId, opts.voiceId, {
        omnivoice_ref_path: uploaded.path,
        omnivoice_ref_transcript: cut.clipTranscript,
        omnivoice_pace: pace,
      }),
      prepared
    );
    return prepared;
  }
  return preparedFrom(opts.catalogVoiceId, userId, cut.audio, cut.clipTranscript, pace);
}
