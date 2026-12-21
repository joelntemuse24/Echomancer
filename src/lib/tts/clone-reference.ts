/**
 * Clone reference sample and transcript. Fish trains the voice; OmniVoice
 * and Fish synthesis both read this sample. A missing or unusable sample
 * fails the book. It does not switch narrator.
 */

export class ModalCloneReferenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModalCloneReferenceError";
  }
}

export interface CloneReference {
  audio: Buffer;
  transcript: string;
  userId: string;
  catalogVoiceId: string;
}

const MAX_REFERENCE_BYTES = 15 * 1024 * 1024;

/**
 * Load a clone's reference sample. Called once per book so each section
 * does not re-download it.
 */
export async function loadCloneReference(
  catalogVoiceId: string,
  voiceId: string
): Promise<CloneReference> {
  const { queryOne } = await import("@/lib/turso");
  const { downloadFile } = await import("@/lib/storage");
  const clone = await queryOne<{
    sample_storage_path: string | null;
    reference_transcript: string | null;
    user_id: string | null;
  }>(
    `SELECT sample_storage_path, reference_transcript, user_id FROM cloned_voices
     WHERE id = ? AND fish_voice_id = ? AND deleted_at IS NULL LIMIT 1`,
    [catalogVoiceId.slice("clone:".length), voiceId]
  );
  if (!clone?.sample_storage_path) {
    throw new ModalCloneReferenceError("Clone reference sample is unavailable");
  }
  const audio = await downloadFile(clone.sample_storage_path);
  if (!audio.length || audio.length > MAX_REFERENCE_BYTES) {
    throw new ModalCloneReferenceError(
      "Clone reference must be between 1 byte and 15 MiB"
    );
  }
  let transcript = (clone.reference_transcript ?? "").trim();
  if (!transcript) {
    const { ensureCloneReferenceTranscript } = await import(
      "@/lib/tts/clone-reference-transcript"
    );
    transcript = await ensureCloneReferenceTranscript({
      cloneId: catalogVoiceId.slice("clone:".length),
      audio,
    });
  }
  return {
    audio,
    transcript,
    userId: clone.user_id || "anonymous",
    catalogVoiceId,
  };
}

/** Product narration rate. 900 characters a minute. */
export const CLONE_CHARS_PER_AUDIO_MINUTE = 900;

const CLONE_DURATION_MIN_RATIO = 0.5;
const CLONE_DURATION_MIN_EXPECTED_S = 8;

/**
 * A take shorter than half the 900-character pace is truncated.
 * Short headings skip the ratio.
 */
export function cloneTakeIsTruncated(input: {
  text: string;
  durationSeconds: number;
  truncatedUnits?: number;
}): { truncated: boolean; reason?: string } {
  const units = Number(input.truncatedUnits ?? 0);
  if (Number.isFinite(units) && units > 0) {
    return { truncated: true, reason: `truncated_units=${units}` };
  }
  const chars = Math.max(0, input.text?.length ?? 0);
  const expected = (chars / CLONE_CHARS_PER_AUDIO_MINUTE) * 60;
  if (expected < CLONE_DURATION_MIN_EXPECTED_S) return { truncated: false };
  const duration = input.durationSeconds;
  if (!Number.isFinite(duration) || duration <= 0) {
    return { truncated: true, reason: "missing duration" };
  }
  const floor = expected * CLONE_DURATION_MIN_RATIO;
  if (duration < floor) {
    return {
      truncated: true,
      reason: `duration ${duration.toFixed(1)}s is under half of ${expected.toFixed(1)}s at 900 chars/min`,
    };
  }
  return { truncated: false };
}

/** Rough audio length for a character count at the product narration rate. */
export function cloneAudioMs(chars: number): number {
  return (Math.max(0, chars) / CLONE_CHARS_PER_AUDIO_MINUTE) * 60_000;
}

/** Listen buffer at 1.5× playback. */
export function clonePlanningBufferMs(deliveredMs: number): number {
  return deliveredMs / 1.5;
}
