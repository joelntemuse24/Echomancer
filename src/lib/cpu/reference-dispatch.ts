/**
 * The OmniVoice clone reference cut as a CPU task.
 *
 * The worker keeps the reference's storage and database writes and its pace
 * call to the OmniVoice GPU (\`omnivoice-reference.ts\`). Only the CPU half
 * (decode, Cohere transcription, cut) runs in the Modal CPU container. The
 * container writes the cut to scratch objects next to the clone. The worker
 * reads them, publishes the reference as before, and deletes them.
 */

import { cpuWorkBudgetSeconds, cpuPlacementLeaseSeconds } from "@/lib/cpu/deadlines";
import { CPU_ROW_POLL_MS, runCpuTask } from "@/lib/cpu/runner";
import {
  cancelReferenceTask,
  cpuTaskId,
  enqueueCpuTask,
  getCpuTask,
  type CpuTaskRow,
} from "@/lib/cpu/tasks";
import { deleteFile, downloadFile, uploadFile } from "@/lib/storage";
import { ModalCloneReferenceError } from "@/lib/tts/providers/modal-clone";
import type { OmniVoiceReferenceCut } from "@/lib/tts/omnivoice-reference";

type StoredCut =
  | { kind: "whole"; transcript: string }
  | {
      kind: "window";
      audioPath: string;
      clipTranscript: string;
      sampleTranscript: string;
      wholeSample: boolean;
      transcript: string;
    }
  | { kind: "trim"; audioPath: string; clipTranscript: string; transcript: string }
  | { kind: "none" }
  | { kind: "error"; message: string };

type ReferencePayload = { storedTranscript: string; speculative: boolean; label: string };

function token(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function splitKey(storagePath: string): { directory: string; filename: string } {
  const index = storagePath.lastIndexOf("/");
  return { directory: storagePath.slice(0, index), filename: storagePath.slice(index + 1) };
}

/** \`clones/<id>/reference-task-<token>.json\` holds the cut; the clip is the same name in .mp3. */
function audioPathFor(outputPath: string): string {
  return outputPath.replace(/\.json$/, ".mp3");
}

function payloadOf(row: CpuTaskRow): ReferencePayload {
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(row.payload_json || "{}") as Record<string, unknown>;
  } catch {
    // Defaults below.
  }
  return {
    storedTranscript: typeof parsed.storedTranscript === "string" ? parsed.storedTranscript : "",
    speculative: parsed.speculative === true,
    label: typeof parsed.label === "string" ? parsed.label : row.id,
  };
}

/**
 * The worker cancels the row, live lease included, when it stops waiting.
 * A cut after that would rewrite scratch the worker already deleted.
 */
async function assertReferenceClaim(row: CpuTaskRow): Promise<void> {
  const current = await getCpuTask(row.id);
  if (
    !current ||
    current.status !== "claimed" ||
    !row.owner_token ||
    current.owner_token !== row.owner_token
  ) {
    throw new Error("reference task cancelled");
  }
}

/** Container side: cut the sample named by the row and write the scratch objects. */
export async function executeReferenceTask(row: CpuTaskRow): Promise<void> {
  if (!row.input_path || !row.output_path?.endsWith(".json")) {
    throw new Error("reference task is missing a path");
  }
  await assertReferenceClaim(row);
  const payload = payloadOf(row);
  const { cutOmniVoiceReference } = await import("@/lib/tts/omnivoice-reference");
  const sample = await downloadFile(row.input_path);
  let stored: StoredCut;
  try {
    const cut = await cutOmniVoiceReference(
      sample,
      payload.storedTranscript,
      payload.speculative,
      payload.label
    );
    if (cut.kind === "window" || cut.kind === "trim") {
      const audioPath = audioPathFor(row.output_path);
      const key = splitKey(audioPath);
      await assertReferenceClaim(row);
      await uploadFile(key.directory, key.filename, cut.audio, "audio/mpeg");
      stored =
        cut.kind === "window"
          ? {
              kind: "window",
              audioPath,
              clipTranscript: cut.clipTranscript,
              sampleTranscript: cut.sampleTranscript,
              wholeSample: cut.wholeSample,
              transcript: cut.transcript,
            }
          : { kind: "trim", audioPath, clipTranscript: cut.clipTranscript, transcript: cut.transcript };
    } else {
      stored = cut;
    }
  } catch (err) {
    // An untranscribable sample is an answer, not a CPU failure. The worker
    // raises the same error it raised when it cut here.
    if (!(err instanceof ModalCloneReferenceError)) throw err;
    stored = { kind: "error", message: err.message };
  }
  await assertReferenceClaim(row);
  const key = splitKey(row.output_path);
  await uploadFile(key.directory, key.filename, Buffer.from(JSON.stringify(stored)), "application/json");
}

async function readCut(outputPath: string): Promise<OmniVoiceReferenceCut> {
  const stored = JSON.parse((await downloadFile(outputPath)).toString("utf8")) as StoredCut;
  if (stored.kind === "error") throw new ModalCloneReferenceError(stored.message);
  if (stored.kind === "window" || stored.kind === "trim") {
    const { audioPath, ...rest } = stored;
    return { ...rest, audio: await downloadFile(audioPath) };
  }
  return stored;
}

/**
 * Worker side: place the cut on the Modal CPU fleet and wait for it. The wait
 * is the placement lease (cold start) plus the task's own work budget.
 * Throws when the fleet refuses, fails, or does not finish in that time; the
 * row is then cancelled, including while a container still holds the lease,
 * so the queue drain does not run it later.
 */
export async function cutReferenceOnCpuFleet(input: {
  cloneId: string;
  samplePath: string;
  storedTranscript: string;
  speculative: boolean;
  label: string;
}): Promise<OmniVoiceReferenceCut> {
  const attempt = token();
  const id = cpuTaskId("reference", `${input.cloneId}:${attempt}`);
  const outputPath = `clones/${input.cloneId}/reference-task-${attempt}.json`;
  const payload: ReferencePayload = {
    storedTranscript: input.storedTranscript,
    speculative: input.speculative,
    label: input.label,
  };
  await enqueueCpuTask({ id, kind: "reference", inputPath: input.samplePath, outputPath, payload });
  const started = Date.now();
  const waitUntil =
    started + (cpuPlacementLeaseSeconds() + cpuWorkBudgetSeconds("reference")) * 1000;
  try {
    // One placement. A refusal, a busy fleet, or a container that loses the
    // task is not retried here: the book cuts on the worker instead of
    // waiting on another placement.
    const placed = await runCpuTask(id);
    if (placed !== "accepted" && placed !== "done") throw new Error(`CPU fleet ${placed}`);
    for (;;) {
      const row = await getCpuTask(id);
      if (!row) throw new Error("reference task is gone");
      if (row.status === "done") break;
      if (row.status !== "claimed") {
        throw new Error(row.error_message || `reference task ${row.status}`);
      }
      if (Date.now() >= waitUntil) throw new Error("reference task did not finish in its budget");
      await new Promise((resolve) => setTimeout(resolve, CPU_ROW_POLL_MS));
    }
    const cut = await readCut(outputPath);
    console.info(
      `[omnivoice-ref] ${input.label} cut on the CPU fleet in ${((Date.now() - started) / 1000).toFixed(1)}s`
    );
    return cut;
  } catch (err) {
    await cancelReferenceTask(id).catch(() => undefined);
    throw err;
  } finally {
    await Promise.all(
      [outputPath, audioPathFor(outputPath)].map((path) => deleteFile(path).catch(() => undefined))
    );
  }
}
