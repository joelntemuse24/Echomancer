/**
 * Document extract as a CPU task. Local mode uses the warm child for
 * everything. Modal mode prefers idle local children for EPUBs and POSTs
 * other structured extracts (PDF, DOCX, RTF,
 * MOBI/Kindle) and large plain-text uploads straight to `echomancer-cpu` —
 * one container per upload, no `EXTRACT_NODE_CONCURRENCY=1` queue on this
 * host — and keeps only tiny plain text on the warm child, where parsing
 * is cheaper than a container cold start. The POST returns when the
 * container accepts, so this process keeps reading that row until the
 * read finishes and then uses the same wake the local child uses.
 */

import { detectFormat, type DocumentFormat } from "@/lib/document-formats";
import { CPU_ROW_POLL_MS, cpuRunner, runCpuTask } from "@/lib/cpu/runner";
import {
  CPU_TASK_LEASE_SECONDS,
  claimCpuTask,
  completeCpuTask,
  cpuTaskId,
  enqueueCpuTask,
  failCpuTask,
  getCpuTask,
  heartbeatCpuTask,
  type CpuTaskStatus,
} from "@/lib/cpu/tasks";
import { execute } from "@/lib/turso";
import { getUploadById, type UploadRow } from "@/lib/turso/uploads";
import { idleExtractChildren, startNodeExtract } from "@/worker/node-extract";

const STRUCTURED: ReadonlySet<DocumentFormat> = new Set([
  "pdf",
  "epub",
  "docx",
  "rtf",
  "mobi",
]);

/**
 * Plain-text uploads at or under {@link LOCAL_PLAIN_TEXT_MAX_BYTES} stay
 * on the warm worker even in Modal mode: the warm child wakes the drain
 * when it finishes and parsing a tiny file costs less than a container
 * start. Larger text goes to Modal with everything structured, so a
 * burst of big uploads never serialises through the one warm child. The
 * bytes are read by the same extractor either way, so the cleaned text
 * does not change. A row with no recorded size (older rows) reads as
 * tiny, preserving the previous local behaviour for it.
 */
export const LOCAL_PLAIN_TEXT_MAX_BYTES = 100 * 1024;
export function plainTextExtract(row: Pick<UploadRow, "file_name" | "content_type" | "format">): boolean {
  const name = row.file_name || "";
  const declared = detectFormat(name, row.content_type || undefined);
  if (STRUCTURED.has(declared)) return false;
  if (row.format && STRUCTURED.has(row.format as DocumentFormat)) return false;
  if (row.format === "txt" || declared === "txt") return true;
  const base = name.split(/[/\\]/).pop() || name;
  const ext = base.includes(".") ? base.split(".").pop()?.toLowerCase() || "" : "";
  if (ext === "md" || ext === "markdown") return true;
  const mime = (row.content_type || "").split(";")[0]?.trim().toLowerCase() || "";
  return mime === "text/markdown" || mime === "text/x-markdown";
}

export function epubExtract(
  row: Pick<UploadRow, "file_name" | "content_type" | "format">
): boolean {
  if (row.format === "epub") return true;
  return detectFormat(row.file_name || "", row.content_type || undefined) === "epub";
}

/**
 * Reserve a local placement in the same synchronous turn as the idle check.
 * The worker slot list and this counter sit behind several awaits; checking
 * capacity in one promise and reserving in its caller lets two placements
 * both see the same idle child.
 */
function reserveLocalPlacement(): void {
  pendingLocalClaims++;
}

/**
 * Where one upload is read. Local runner: the warm child reads everything.
 * Modal runner: other structured formats and large plain text go to Modal, one
 * container per upload; tiny plain text stays on the warm child. The
 * container runs the same extractor, so placement never changes the text.
 *
 * A thrown or missing lookup is tried once more by the caller. Those are
 * the races where Create asks for the extract before the upload row is
 * visible. A second miss is the reason logged when the upload goes to
 * Modal anyway.
 */
async function placementForUpload(uploadId: string): Promise<{
  onWorker: boolean;
  modalReason: string | null;
  retry: boolean;
  reserved?: boolean;
}> {
  let row: UploadRow | null;
  try {
    row = await getUploadById(uploadId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      onWorker: false,
      modalReason: `upload lookup failed: ${message}`,
      retry: true,
    };
  }
  if (!row) {
    return { onWorker: false, modalReason: "upload row missing", retry: true };
  }
  if (cpuRunner() !== "modal") {
    reserveLocalPlacement();
    return { onWorker: true, modalReason: null, retry: false, reserved: true };
  }
  // Contabo 2701/1661 EPUB, Dec 30: 7–13 s end to end locally vs 16–27 s
  // including Modal queue time. Those local measurements exclude a child backlog.
  if (epubExtract(row) && idleExtractChildren() > pendingLocalClaims) {
    reserveLocalPlacement();
    return { onWorker: true, modalReason: null, retry: false, reserved: true };
  }
  if (plainTextExtract(row)) {
    const bytes = Number(row.byte_size || 0);
    if (bytes > LOCAL_PLAIN_TEXT_MAX_BYTES) {
      return {
        onWorker: false,
        modalReason: `large plain text (${bytes} bytes)`,
        retry: false,
      };
    }
    reserveLocalPlacement();
    return { onWorker: true, modalReason: null, retry: false, reserved: true };
  }
  const format =
    row.format || detectFormat(row.file_name || "", row.content_type || undefined);
  return { onWorker: false, modalReason: `structured ${format} extract`, retry: false };
}

let pendingLocalClaims = 0;

const TERMINAL: ReadonlySet<CpuTaskStatus> = new Set(["done", "failed", "cancelled"]);

/**
 * True once this extract can release a waiting book.
 *
 * The cpu task row and the upload row are written by the container as
 * two statements. A poll that sees the task `done` while the upload is
 * still `extracting` used to wake once, `releaseWaitingTakehomesForUpload`
 * skipped, and the book sat until the drain interval. A `ready` or
 * `failed` upload is the signal the book can start, including while the
 * task row is still claimed. A missing upload keeps the old signal: the
 * task row itself. A past deadline with the task still open stops the
 * watch and is logged.
 */
async function modalExtractSettled(
  taskId: string,
  uploadId: string,
  signal: AbortSignal
): Promise<boolean> {
  for (;;) {
    if (signal.aborted) return false;
    const upload = await getUploadById(uploadId).catch(() => null);
    if (signal.aborted) return false;
    if (upload && (upload.status === "ready" || upload.status === "failed")) return true;
    const row = await getCpuTask(taskId);
    if (signal.aborted) return false;
    if (!row) {
      console.info(`[extract] modal watch stopped for ${uploadId}: task missing`);
      return false;
    }
    if (TERMINAL.has(row.status) && !upload) return true;
    const deadline = row.deadline_at ?? null;
    if (deadline != null && deadline <= Math.floor(Date.now() / 1000)) {
      if (TERMINAL.has(row.status)) return true;
      console.info(`[extract] modal watch stopped for ${uploadId}: deadline`);
      return false;
    }
    await waitForModalPoll(CPU_ROW_POLL_MS, signal);
  }
}

function waitForModalPoll(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const modalWatches = new Set<AbortController>();
const modalWatchPromises = new Set<Promise<void>>();

function trackModalWatch(controller: AbortController, work: Promise<void>): void {
  modalWatches.add(controller);
  const tracked = work.finally(() => {
    modalWatches.delete(controller);
    modalWatchPromises.delete(tracked);
  });
  modalWatchPromises.add(tracked);
}

/** Stop background modal watches and wait for their last row read to settle. */
export async function stopModalExtractWatchesForTests(): Promise<void> {
  for (const controller of modalWatches) controller.abort();
  while (modalWatchPromises.size > 0) {
    await Promise.all([...modalWatchPromises]);
  }
}

const owners = new Map<string, { token: string; started: number }>();
const beats = new Map<string, ReturnType<typeof setInterval>>();

function token(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function acceptDocumentExtract(
  uploadId: string,
  wake: () => void
): Promise<{ started: boolean; queued: boolean }> {
  const started = Date.now();
  const id = cpuTaskId("extract", uploadId);
  try {
    await enqueueCpuTask({
      id,
      kind: "extract",
      uploadId,
      outputPath: `pdfs/${uploadId}/content.txt`,
    });
  } catch (err) {
    console.warn(
      `[extract] task enqueue failed for ${uploadId}:`,
      err instanceof Error ? err.message : err
    );
  }

  let place = await placementForUpload(uploadId);
  if (!place.onWorker && place.retry) place = await placementForUpload(uploadId);
  const onWorker = place.onWorker;
  // Every Modal placement logs its reason, so an upload is never sent to
  // a container silently.
  if (cpuRunner() === "modal" && !onWorker) {
    if (place.modalReason) {
      console.info(`[extract] ${uploadId} sent to modal: ${place.modalReason}`);
    }
    const controller = new AbortController();
    const work = runCpuTask(id)
      .then(async (result) => {
        if (controller.signal.aborted) return;
        const finished =
          result === "done" || result === "failed" || result === "cancelled";
        // `accepted` is the 202. The container is still reading. The
        // same row poll the concat wait uses is the completion signal,
        // and the wake is the one the local extract child already calls.
        const settled =
          finished ||
          (result === "accepted" &&
            (await modalExtractSettled(id, uploadId, controller.signal)));
        if (controller.signal.aborted) return;
        if (settled) {
          console.info(`[extract] modal extract finished ${uploadId}; waking drain elapsed_ms=${Date.now() - started}`);
          wake();
          return;
        }
        if (result !== "accepted") {
          console.info(`[extract] modal watch stopped for ${uploadId}: result ${result}`);
        }
      })
      .catch((err) => {
        console.warn(
          `[extract] modal dispatch failed for ${uploadId}:`,
          err instanceof Error ? err.message : err
        );
      });
    trackModalWatch(controller, work);
    return { started: true, queued: true };
  }

  const owner = token();
  let claimed = false;
  try {
    claimed = await claimCpuTask(id, owner).catch(() => false);
  } finally {
    if (place.reserved) pendingLocalClaims = Math.max(0, pendingLocalClaims - 1);
  }
  if (!claimed) {
    return { started: false, queued: true };
  }
  owners.set(uploadId, { token: owner, started });
  const beat = setInterval(() => {
    void heartbeatCpuTask(id, owner, CPU_TASK_LEASE_SECONDS).catch(() => {});
  }, 15_000);
  if (typeof beat.unref === "function") beat.unref();
  beats.set(uploadId, beat);
  return startNodeExtract(uploadId);
}

export async function finishDocumentExtract(uploadId: string, ok: boolean): Promise<void> {
  const owner = owners.get(uploadId);
  const beat = beats.get(uploadId);
  if (beat) clearInterval(beat);
  beats.delete(uploadId);
  owners.delete(uploadId);
  if (!owner) return;
  const id = cpuTaskId("extract", uploadId);
  console.info(`[extract] local extract finished ${uploadId} elapsed_ms=${Date.now() - owner.started}`);
  if (ok) await completeCpuTask(id, owner.token).catch(() => {});
  else await failCpuTask(id, owner.token, "extract child failed").catch(() => {});
}

/**
 * A warm-child read that did not leave the upload `ready` is sent to Modal
 * when that runner is on. The failed row is reopened so the container can
 * claim it; a ready upload is left alone.
 */
export async function fallbackLocalExtractToModal(
  uploadId: string,
  wake: () => void
): Promise<boolean> {
  if (cpuRunner() !== "modal") return false;
  const upload = await getUploadById(uploadId).catch(() => null);
  if (!upload || upload.status === "ready") return false;
  // Reopen before the task is queued. A drain tick that sees the queued
  // row would otherwise POST Modal against a still-failed upload, and
  // `runClaimedExtract` skips a failed row.
  if (upload.status === "failed") {
    await execute(
      `UPDATE uploads
       SET status = 'uploaded', error_message = NULL, extract_host = NULL
       WHERE id = ? AND status = 'failed'`,
      [uploadId]
    );
    const reopened = await getUploadById(uploadId).catch(() => null);
    if (!reopened || reopened.status === "failed") return false;
    if (reopened.status === "ready") return false;
  }
  const id = cpuTaskId("extract", uploadId);
  await enqueueCpuTask({
    id,
    kind: "extract",
    uploadId,
    outputPath: `pdfs/${uploadId}/content.txt`,
  }).catch(() => {});
  console.info(`[extract] ${uploadId} local read failed; sent to modal`);
  const controller = new AbortController();
  const work = runCpuTask(id)
    .then(async (result) => {
      if (controller.signal.aborted) return;
      const finished =
        result === "done" || result === "failed" || result === "cancelled";
      const settled =
        finished ||
        (result === "accepted" &&
          (await modalExtractSettled(id, uploadId, controller.signal)));
      if (controller.signal.aborted) return;
      if (settled) {
        console.info(`[extract] modal extract finished ${uploadId}; waking drain`);
        wake();
      }
    })
    .catch((err) => {
      console.warn(
        `[extract] modal fallback failed for ${uploadId}:`,
        err instanceof Error ? err.message : err
      );
    });
  trackModalWatch(controller, work);
  return true;
}
