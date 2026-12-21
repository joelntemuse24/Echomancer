/**
 * Document extract as a CPU task. Local mode still uses the warm child
 * and holds the task so a second host does not parse the same upload.
 * Modal mode POSTs the task and does not fork a child here. The POST
 * returns when the container accepts, so this process keeps reading that
 * row until the read finishes and then uses the same wake the local
 * child uses.
 */

import { detectFormat, type DocumentFormat } from "@/lib/document-formats";
import { CPU_ROW_POLL_MS, cpuRunner, runCpuTask } from "@/lib/cpu/runner";
import { readPdfTextLayer } from "@/lib/pdf-pdftotext";
import { downloadFile } from "@/lib/storage";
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
import { startNodeExtract } from "@/worker/node-extract";

const STRUCTURED: ReadonlySet<DocumentFormat> = new Set([
  "pdf",
  "epub",
  "docx",
  "rtf",
  "mobi",
]);

/**
 * Plain text stays on the warm worker. Extract moved to Modal so a full
 * host would not spend its CPU on ffmpeg and on parsing a large PDF
 * (`b03dcc4d`). A txt or markdown file does neither, and the warm
 * child already wakes the drain when it finishes. The bytes are read by
 * the same extractor, so the cleaned text does not change.
 */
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

function isPdfUpload(row: Pick<UploadRow, "file_name" | "content_type" | "format">): boolean {
  if (row.format === "pdf") return true;
  return detectFormat(row.file_name || "", row.content_type || undefined) === "pdf";
}

/**
 * EPUB is zipped XHTML. The warm child already runs `extractEPUB` through
 * `extractUploadedDocument`, so it stays on this host the same way a txt
 * file does. A failed local read still falls back to Modal.
 */
export function epubExtract(
  row: Pick<UploadRow, "file_name" | "content_type" | "format">
): boolean {
  if (row.format === "epub") return true;
  return detectFormat(row.file_name || "", row.content_type || undefined) === "epub";
}

/**
 * A PDF with a real text layer is read on the warm child by the existing
 * PDF parser. `pdftotext` only answers whether that layer exists: poppler's
 * own words keep running heads and do not read the outline, so they are
 * not the narration. A missing or failed `pdftotext`, or a layer with no
 * more words than pages (a scan), stays on Modal. EPUB is read on the
 * warm child; Modal is the fallback when that local read fails.
 *
 * A thrown lookup or download, a missing row, or a row that has no path
 * yet is tried once more. Those are the races where Create asks for the
 * extract before the upload row or the object is visible. A second miss
 * is the reason logged when the PDF goes to Modal.
 */
async function readOnWorker(uploadId: string): Promise<{
  onWorker: boolean;
  modalReason: string | null;
  retry: boolean;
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
  if (plainTextExtract(row) || epubExtract(row)) {
    return { onWorker: true, modalReason: null, retry: false };
  }
  if (!isPdfUpload(row)) {
    return { onWorker: false, modalReason: null, retry: false };
  }
  const key = row.source_path || row.storage_path;
  if (!key) {
    return { onWorker: false, modalReason: "no storage path", retry: true };
  }
  try {
    const bytes = await downloadFile(key);
    const layer = await readPdfTextLayer(bytes);
    if (layer.kind === "text") {
      return { onWorker: true, modalReason: null, retry: false };
    }
    if (layer.kind === "empty") {
      return { onWorker: false, modalReason: "no text layer", retry: false };
    }
    return { onWorker: false, modalReason: "pdftotext unavailable", retry: false };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      onWorker: false,
      modalReason: `download failed: ${message}`,
      retry: true,
    };
  }
}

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
async function modalExtractSettled(taskId: string, uploadId: string): Promise<boolean> {
  for (;;) {
    const upload = await getUploadById(uploadId).catch(() => null);
    if (upload && (upload.status === "ready" || upload.status === "failed")) return true;
    const row = await getCpuTask(taskId);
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
    await new Promise((resolve) => setTimeout(resolve, CPU_ROW_POLL_MS));
  }
}

const owners = new Map<string, string>();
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

  let place = await readOnWorker(uploadId);
  if (!place.onWorker && place.retry) place = await readOnWorker(uploadId);
  const onWorker = place.onWorker;
  // A PDF whose text layer could not be read stays on Modal, and the
  // reason is logged so a text-layer PDF is not sent there silently.
  // EPUB is read on the warm child; Modal is only the fallback.
  if (cpuRunner() === "modal" && !onWorker) {
    if (place.modalReason) {
      console.info(`[extract] ${uploadId} sent to modal: ${place.modalReason}`);
    }
    void runCpuTask(id)
      .then(async (result) => {
        const finished =
          result === "done" || result === "failed" || result === "cancelled";
        // `accepted` is the 202. The container is still reading. The
        // same row poll the concat wait uses is the completion signal,
        // and the wake is the one the local extract child already calls.
        const settled = finished || (result === "accepted" && (await modalExtractSettled(id, uploadId)));
        if (settled) {
          console.info(`[extract] modal extract finished ${uploadId}; waking drain`);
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
    return { started: true, queued: true };
  }

  const owner = token();
  const claimed = await claimCpuTask(id, owner).catch(() => false);
  if (!claimed) {
    return { started: false, queued: true };
  }
  owners.set(uploadId, owner);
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
  if (ok) await completeCpuTask(id, owner).catch(() => {});
  else await failCpuTask(id, owner, "extract child failed").catch(() => {});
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
  void runCpuTask(id)
    .then(async (result) => {
      const finished =
        result === "done" || result === "failed" || result === "cancelled";
      const settled = finished || (result === "accepted" && (await modalExtractSettled(id, uploadId)));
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
  return true;
}
