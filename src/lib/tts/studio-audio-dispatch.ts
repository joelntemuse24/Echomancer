/**
 * Studio ffmpeg work runs on the Contabo take-home worker. Vercel Node
 * functions do not ship ffmpeg, so remaster, WAV encode, and music mix
 * are posted there. Tests and the worker itself run the same functions
 * locally.
 */

import { AppError } from "@/lib/errors";
import {
  takehomeWorkerSecret,
  takehomeWorkerUrl,
} from "@/lib/jobs/takehome-worker-client";
import { remasterStudioSections } from "@/lib/tts/studio-remaster";
import { buildStudioExport } from "@/lib/tts/studio-export-job";
import { downloadFile } from "@/lib/storage";

const STUDIO_WORKER_TIMEOUT_MS = 280_000;

export function studioFfmpegRunsHere(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.WORKER === "1") return true;
  if (env.VERCEL === "1") return false;
  return true;
}

async function postStudioWorker(
  path: string,
  body: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const url = takehomeWorkerUrl();
  const secret = takehomeWorkerSecret();
  if (!url || !secret) {
    throw new AppError(
      "TAKEHOME_WORKER_NOT_CONFIGURED",
      "Studio audio processing is not configured (WORKER_URL is missing).",
      503
    );
  }
  const response = await fetch(`${url}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secret}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(STUDIO_WORKER_TIMEOUT_MS),
  });
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    throw new AppError(
      "STUDIO_WORKER_FAILED",
      typeof payload.error === "string" ? payload.error : "Studio audio processing failed.",
      response.status >= 400 && response.status < 600 ? response.status : 503
    );
  }
  return payload;
}

export async function remasterStudioSectionsOnHost(
  jobId: string,
  indexes: readonly number[]
): Promise<number> {
  if (indexes.length === 0) return 0;
  if (studioFfmpegRunsHere()) return remasterStudioSections(jobId, indexes);
  const payload = await postStudioWorker("/studio-remaster", {
    jobId,
    indexes: [...indexes],
  });
  return typeof payload.wrote === "number" ? payload.wrote : 0;
}

export async function buildStudioExportOnHost(input: {
  jobId: string;
  format: "mp3" | "wav" | "srt";
  pack: "file" | "zip";
  srt: boolean;
  chapters: number[] | null;
}): Promise<{ bytes: Buffer; filename: string; contentType: string }> {
  if (studioFfmpegRunsHere() || input.format === "srt") {
    return buildStudioExport(input);
  }
  const payload = await postStudioWorker("/studio-export", {
    jobId: input.jobId,
    format: input.format,
    pack: input.pack,
    srt: input.srt,
    chapters: input.chapters,
  });
  const storagePath = typeof payload.path === "string" ? payload.path : "";
  const filename = typeof payload.filename === "string" ? payload.filename : "audiobook";
  const contentType =
    typeof payload.contentType === "string" ? payload.contentType : "application/octet-stream";
  if (!storagePath) {
    throw new AppError("STUDIO_EXPORT_FAILED", "No audio available", 404);
  }
  const bytes = await downloadFile(storagePath);
  return { bytes, filename, contentType };
}
