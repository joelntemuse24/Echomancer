/**
 * Read a source document from storage, extract text, write content.txt.
 * The parse itself is `runUploadExtract` — the same function the Cloudflare
 * Worker runs. This wrapper is the Node side (VM child, Vercel `after()`,
 * or in-process in tests). Must never run over a Vercel request body.
 */

import type { ChaptersDocument } from "@/lib/book-chapters";
import { bookTitleFromFileName } from "@/lib/book-title";
import { AppError } from "@/lib/errors";
import { downloadFile, uploadFile } from "@/lib/storage";
import type { ExtractHost } from "@/lib/uploads/extract-route";
import {
  runUploadExtract,
  type ExtractIo,
  type ExtractSnapshot,
} from "@/lib/uploads/run-extract";
import { releaseWaitingTakehomesForUpload } from "@/lib/jobs/release-waiting-takehomes";
import {
  failUploadExtract,
  finishUploadExtract,
  getUploadById,
  markUploadExtracting,
  uploadStatus,
  type UploadRow,
} from "@/lib/turso/uploads";

export interface UploadPublicView {
  uploadId: string;
  status: string;
  storagePath: string;
  fileName: string;
  fileSize: number;
  format: string;
  charCount: number;
  paragraphCount?: number;
  error?: string | null;
  code?: string;
  chapterSource?: ChaptersDocument["source"];
  chapters?: ChaptersDocument["chapters"];
}

export function toUploadPublicView(
  row: UploadRow,
  extras?: { paragraphCount?: number; chapters?: ChaptersDocument }
): UploadPublicView {
  const status = uploadStatus(row);
  return {
    uploadId: row.id,
    status,
    storagePath: row.storage_path,
    fileName: bookTitleFromFileName(row.file_name),
    fileSize: Number(row.byte_size || 0),
    format: row.format || "unknown",
    charCount: Number(row.char_count || 0),
    ...(extras?.paragraphCount != null
      ? { paragraphCount: extras.paragraphCount }
      : {}),
    ...(status === "failed"
      ? { error: row.error_message, code: "EXTRACTION_FAILED" }
      : {}),
    ...(extras?.chapters
      ? {
          chapterSource: extras.chapters.source,
          chapters: extras.chapters.chapters,
        }
      : {}),
  };
}

function snapshotOf(row: UploadRow): ExtractSnapshot {
  return {
    status: row.status,
    sourcePath: row.source_path,
    fileName: row.file_name,
    contentType: row.content_type,
    errorMessage: row.error_message,
    extractHost: row.extract_host ?? null,
  };
}

function nodeExtractIo(host: ExtractHost): ExtractIo {
  return {
    async load(uploadId) {
      const row = await getUploadById(uploadId);
      return row ? snapshotOf(row) : null;
    },
    claim(uploadId) {
      return markUploadExtracting(uploadId, host);
    },
    fail(uploadId, claimHost, message) {
      return failUploadExtract(uploadId, message, claimHost);
    },
    finish(uploadId, claimHost, charCount) {
      return finishUploadExtract(uploadId, { charCount, host: claimHost });
    },
    async readSource(path) {
      try {
        const buffer = await downloadFile(path);
        return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      } catch (err) {
        throw new Error(
          `Failed to download ${path}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    },
    async writeObject(key, bytes, contentType) {
      const slash = key.lastIndexOf("/");
      const directory = slash >= 0 ? key.slice(0, slash) : "";
      const filename = slash >= 0 ? key.slice(slash + 1) : key;
      await uploadFile(directory, filename, Buffer.from(bytes), contentType);
    },
  };
}

/** One extract on this process. The Modal CPU worker and the local task runner call this. */
export async function runExtractOnce(uploadId: string): Promise<void> {
  try {
    await runUploadExtract(uploadId, "node", nodeExtractIo("node"));
  } finally {
    // A read that lands on the CPU runner (Modal or local) must wake the
    // take-home drain right away instead of leaving a long book to the poll.
    await releaseWaitingTakehomesForUpload(uploadId)
      .then(async (released) => {
        if (released.queued > 0) await wakeTakehomeDrain();
      })
      .catch((err) => {
        console.error(
          `[extract] waiting take-homes stayed parked for ${uploadId}`,
          err instanceof Error ? err.message : err
        );
      });
  }
}

export async function extractUploadedDocument(
  uploadId: string,
  options?: {
    host?: ExtractHost;
  }
): Promise<UploadPublicView> {
  try {
    return await readUploadedDocument(uploadId, options);
  } finally {
    await releaseWaitingTakehomesForUpload(uploadId)
      .then(async (released) => {
        // A read that finished here unblocked a parked book. The worker's own
        // extract child wakes its drain; this host has to do the same or the
        // book waits out the 15s poll with its text already stored.
        if (released.queued > 0) await wakeTakehomeDrain();
      })
      .catch((err) => {
        console.error(
          `[extract] waiting take-homes stayed parked for ${uploadId}`,
          err instanceof Error ? err.message : err
        );
      });
  }
}

/** Best-effort drain wake for a book this host just unblocked. */
async function wakeTakehomeDrain(): Promise<void> {
  try {
    const { requestWorkerDrain, takehomeWorkerUrl } = await import(
      "@/lib/jobs/takehome-worker-client"
    );
    // On the worker itself the child already wakes the local drain; POSTing
    // back to this process would be a loopback request for nothing.
    if (!takehomeWorkerUrl()) return;
    await requestWorkerDrain();
  } catch {
    /* the poll cadence is the fallback */
  }
}

async function readUploadedDocument(
  uploadId: string,
  options?: {
    host?: ExtractHost;
  }
): Promise<UploadPublicView> {
  const host = options?.host ?? "inline";
  const row = await getUploadById(uploadId);
  if (!row) {
    throw new AppError("UPLOAD_NOT_FOUND", "That upload is gone. Start again.", 404);
  }

  const status = uploadStatus(row);
  if (status === "ready") {
    return toUploadPublicView(row);
  }
  if (status === "pending") {
    throw new AppError(
      "FILE_MISSING",
      "Still uploading. Try again in a moment.",
      400
    );
  }
  if (status === "failed" && row.error_message) {
    return toUploadPublicView(row);
  }

  const result = await runUploadExtract(uploadId, host, nodeExtractIo(host));
  if (result.outcome === "missing") {
    throw new AppError("UPLOAD_NOT_FOUND", "That upload is gone. Start again.", 404);
  }
  if (result.outcome === "pending") {
    throw new AppError(
      "FILE_MISSING",
      "Still uploading. Try again in a moment.",
      400
    );
  }

  const ready = await getUploadById(uploadId);
  if (!ready) {
    throw new AppError("UPLOAD_NOT_FOUND", "That upload is gone. Start again.", 404);
  }
  if (result.outcome === "ready") {
    return toUploadPublicView(ready, {
      paragraphCount: result.text.split(/\n\s*\n/).filter(Boolean).length,
      chapters: result.chapters,
    });
  }
  return toUploadPublicView(ready);
}

export { readUploadChapters } from "@/lib/uploads/chapters-store";
