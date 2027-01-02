/**
 * Background / on-demand dialogue detection. Never called before Section 0.
 */

import { queryOne } from "@/lib/turso";
import { loadFrozenScript } from "@/lib/tts/frozen-script";
import { detectDialogueSpeakers, speakerForSectionText } from "@/lib/tts/studio-dialogue";
import { speakersInText } from "@/lib/tts/studio";
import { readStudioState, upsertJobSection, writeStudioState } from "@/lib/tts/studio-sections";
import { speakableTextForJob } from "@/lib/tts/studio-source";

export async function detectAndStoreSpeakers(jobId: string): Promise<string[]> {
  const job = await queryOne<{ id: string }>(
    `SELECT id FROM jobs WHERE id = ? AND deleted_at IS NULL`,
    [jobId]
  ).catch(() => null);
  if (!job) return [];
  const frozen = await loadFrozenScript(jobId).catch(() => null);
  const outline = frozen
    ? { text: frozen.speakable, sections: frozen.sections }
    : await speakableTextForJob(jobId);
  if (!outline) {
    await writeStudioState(jobId, { dialogueStatus: "failed" });
    return [];
  }
  const detected = detectDialogueSpeakers(outline.text);
  const named = speakersInText(outline.text, detected.speakers);
  if (frozen?.sections.length) {
    for (const section of frozen.sections) {
      const speaker = section.speaker ?? speakerForSectionText(section.text);
      if (!speaker) continue;
      await upsertJobSection(jobId, section.index, { speaker });
    }
  }
  await writeStudioState(jobId, { speakers: named, dialogueStatus: "ready" });
  return named;
}

const dialogueDetections = new Set<Promise<void>>();

/** Fire-and-forget. A failure leaves the book on chapter-level casting. */
export function scheduleDialogueDetection(jobId: string): void {
  const work = (async () => {
    const state = await readStudioState(jobId);
    if (state.dialogueStatus === "ready") return;
    await writeStudioState(jobId, { dialogueStatus: "running" });
    await detectAndStoreSpeakers(jobId);
  })()
    .catch(async (err) => {
      console.warn(
        `[studio] dialogue detection failed for ${jobId}:`,
        err instanceof Error ? err.message : err
      );
      await writeStudioState(jobId, { dialogueStatus: "failed" }).catch(() => undefined);
    })
    .finally(() => {
      dialogueDetections.delete(work);
    });
  dialogueDetections.add(work);
}

/** Wait for detached dialogue detection to settle before a caller tears down. */
export async function flushPendingDialogueDetections(): Promise<boolean> {
  let waited = false;
  while (dialogueDetections.size > 0) {
    waited = true;
    await Promise.all([...dialogueDetections]);
  }
  return waited;
}
