/**
 * HTTP surface for the always-on take-home worker.
 * Kept separate from Node's `http` server so route tests need no socket.
 */

import { authorizeWorkerRequest } from "@/worker/auth";
import type { TranscriptTimingResult } from "@/worker/transcript-timing";
import type { TakehomeWorkerLoop } from "@/worker/takehome-loop";

export interface WorkerHttpResult {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

export interface RouteTakehomeWorkerInput {
  method: string;
  url: string;
  authorization?: string;
  workerSecret?: string;
  internalSecret?: string;
  bodyText?: string;
  loop: TakehomeWorkerLoop;
  startedAt: number;
  /** Reader requests count for deployment idleness, never book admission. */
  readerInflight?: number;
  /** Node extract children are reported separately. */
  extractInflight?: number;
  ready?: () => Promise<boolean>;
  acceptJob?: (
    jobId: string
  ) => Promise<"ok" | "missing" | "wrong-kind">;
  /** Keep the accept snapshot only when this POST starts the book. */
  commitAcceptedJob?: (jobId: string) => void;
  /** Drop the accept snapshot when enqueue refuses the book. */
  dropAcceptedJob?: (jobId: string) => void;
  startExtract?: (
    uploadId: string
  ) =>
    | { started: boolean; queued: boolean }
    | Promise<{ started: boolean; queued: boolean }>;
  wakeClip?: () => void;
  checkReference?: (input: { uploadId: string; samplePath: string; remasterFailing: boolean }) => Promise<unknown>;
  /**
   * Start a scale-to-zero restore for a person who already has a trained
   * clone. The voice list calls this; the handler checks the clone itself.
   */
  prewarmClonePool?: (userId: string) => Promise<boolean> | boolean;
  drainBook?: (jobId: string) => Promise<void> | void;
  /** Retry: drop this book's in-memory flights and allow new calls. */
  resumeJob?: (jobId: string) => void;
  bakeClonePreview?: (
    catalogVoiceId: string,
    opts?: { force?: boolean }
  ) => Promise<void> | void;
  /**
   * One no-task POST per pool. The caller already holds the shared lease.
   * Busy is reported as ready. This does not insert a task.
   */
  warmCapacity?: (
    pools: string[]
  ) => Promise<Record<string, string>> | Record<string, string>;
  transcriptTiming?: (jobId: string, index: number) => Promise<TranscriptTimingResult>;
  /** OmniVoice `{warm:true}` plus the hold. */
  prepareCloneReference?: (userId: string, catalogVoiceId: string) => void;
  warmOmniVoice?: (userId: string, holdMs?: number, tabId?: string | null) => void;
  /** A tab is visible again. Does not start a container. */
  showOmniVoiceTab?: (userId: string, tabId: string) => void;
  /** Drop this tab. The hold stops when no visible tab remains. */
  stopOmniVoice?: (userId: string, tabId?: string | null) => void;
  /** Whether this process has a warm slot for that user. Not a GPU call. */
  omnivoicePrewarmTracked?: (userId: string) => boolean;
  /** Kokoro CPU `{warm:true}` plus the tab-scoped hold. Not a clone GPU. */
  warmKokoro?: (userId: string, holdMs?: number, tabId?: string | null) => void;
  showKokoroTab?: (userId: string, tabId: string) => void;
  stopKokoro?: (userId: string, tabId?: string | null) => void;
  kokoroPrewarmTracked?: () => boolean;
  remasterStudio?: (jobId: string, indexes: number[]) => Promise<number>;
  exportStudio?: (input: {
    jobId: string;
    format: "mp3" | "wav" | "srt";
    pack: "file" | "zip";
    srt: boolean;
    chapters: number[] | null;
  }) => Promise<{ path: string; filename: string; contentType: string }>;
}

function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): WorkerHttpResult {
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
    body,
  };
}

function pathname(url: string): string {
  try {
    return new URL(url, "http://worker.local").pathname;
  } catch {
    return url.split("?")[0] || "/";
  }
}

function bodyRequestsResume(bodyText: string | undefined): boolean {
  if (!bodyText?.trim()) return false;
  try {
    const parsed = JSON.parse(bodyText) as { resume?: unknown };
    return parsed.resume === true;
  } catch {
    return false;
  }
}

function parseJobId(bodyText: string | undefined): string | null {
  if (!bodyText?.trim()) return null;
  try {
    const parsed = JSON.parse(bodyText) as { jobId?: unknown; job_id?: unknown };
    const raw = parsed.jobId ?? parsed.job_id;
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

export async function routeTakehomeWorkerRequest(
  input: RouteTakehomeWorkerInput
): Promise<WorkerHttpResult> {
  const path = pathname(input.url);
  const method = input.method.toUpperCase();

  if (method === "GET" && (path === "/health" || path === "/")) {
    return json(200, {
      ok: true,
      service: "echomancer-takehome",
      inflight: input.loop.inflightCount + (input.readerInflight ?? 0),
      concurrency: input.loop.concurrency,
      uptimeSec: Math.floor((Date.now() - input.startedAt) / 1000),
      clipProvider: process.env.APIFY_TOKEN?.trim() ? "apify" : null,
      extractInflight: input.extractInflight ?? 0,
    });
  }

  if (method === "GET" && path === "/ready") {
    const ready = input.ready ? await input.ready() : true;
    return json(ready ? 200 : 503, {
      ok: ready,
      service: "echomancer-takehome",
      inflight: input.loop.inflightCount + (input.readerInflight ?? 0),
    });
  }

  if (method === "POST" && path === "/jobs") {
    if (
      !authorizeWorkerRequest({
        authorization: input.authorization,
        workerSecret: input.workerSecret,
        internalSecret: input.internalSecret,
      })
    ) {
      return json(401, { ok: false, error: "Unauthorized" });
    }
    const jobId = parseJobId(input.bodyText);
    if (!jobId) {
      return json(400, { ok: false, error: "jobId is required" });
    }
    if (input.acceptJob) {
      const accept = await input.acceptJob(jobId);
      if (accept === "missing" || accept === "wrong-kind") {
        input.dropAcceptedJob?.(jobId);
        return json(404, { ok: false, error: "Job not found" });
      }
    }
    if (bodyRequestsResume(input.bodyText)) input.resumeJob?.(jobId);
    const started = input.loop.enqueue(jobId);
    if (started) input.commitAcceptedJob?.(jobId);
    else {
      // Full slot table or already running. A later drain must read Turso,
      // not the row this POST loaded before enqueue refused it.
      input.dropAcceptedJob?.(jobId);
      void input.loop.drain();
    }
    return json(202, {
      ok: true,
      accepted: true,
      jobId,
      started,
      inflight: input.loop.inflightCount,
    });
  }

  if (method === "POST" && path === "/extract") {
    if (
      !authorizeWorkerRequest({
        authorization: input.authorization,
        workerSecret: input.workerSecret,
        internalSecret: input.internalSecret,
      })
    ) {
      return json(401, { ok: false, error: "Unauthorized" });
    }
    const uploadId = parseUploadId(input.bodyText);
    if (!uploadId) {
      return json(400, { ok: false, error: "uploadId is required" });
    }
    if (input.ready && !(await input.ready())) {
      return json(503, { ok: false, error: "Not ready" });
    }
    if (!input.startExtract) {
      return json(503, { ok: false, error: "Not available" });
    }
    const accepted = await input.startExtract(uploadId);
    return json(202, {
      ok: true,
      accepted: true,
      uploadId,
      started: accepted.started,
      queued: accepted.queued,
    });
  }

  if (method === "POST" && path === "/transcript-timing") {
    if (!authorizeWorkerRequest({
      authorization: input.authorization,
      workerSecret: input.workerSecret,
      internalSecret: input.internalSecret,
    })) return json(401, { ok: false, error: "Unauthorized" });

    const request = parseTranscriptTimingInput(input.bodyText);
    if (!request) return json(400, { ok: false, error: "jobId and section index are required" });
    if (!input.transcriptTiming) return json(503, { ok: false, error: "Not available" });
    const result = await input.transcriptTiming(request.jobId, request.index);
    const headers = { "cache-control": "private, no-store" };
    if (result.status === "ready") return json(200, result.timing, headers);
    if (result.status === "pending") return json(202, { status: "pending" }, { ...headers, "retry-after": "2" });
    return json(404, { status: "unavailable" }, headers);
  }

  if (method === "POST" && path === "/clone-reference-prep") {
    if (!authorizeWorkerRequest({
      authorization: input.authorization,
      workerSecret: input.workerSecret,
      internalSecret: input.internalSecret,
    })) {
      return json(401, { ok: false, error: "Unauthorized" });
    }
    let userId: unknown;
    let catalogVoiceId: unknown;
    try {
      ({ userId, catalogVoiceId } = JSON.parse(input.bodyText || "{}"));
    } catch {
      return json(400, { ok: false, error: "Invalid reference request" });
    }
    if (
      typeof userId !== "string" || !/^(user|anon)_[0-9a-f]{32}$/i.test(userId) ||
      typeof catalogVoiceId !== "string" || !/^clone:[\w-]{1,80}$/.test(catalogVoiceId)
    ) {
      return json(400, { ok: false, error: "Invalid reference request" });
    }
    if (!input.prepareCloneReference) return json(503, { ok: false, error: "Not available" });
    input.prepareCloneReference(userId, catalogVoiceId);
    return json(202, { ok: true });
  }

  if (method === "POST" && path === "/clone-prewarm") {
    if (
      !authorizeWorkerRequest({
        authorization: input.authorization,
        workerSecret: input.workerSecret,
        internalSecret: input.internalSecret,
      })
    ) {
      return json(401, { ok: false, error: "Unauthorized" });
    }
    const userId = parsePrewarmUserId(input.bodyText);
    if (!userId) {
      return json(400, { ok: false, error: "userId is required" });
    }
    if (!input.prewarmClonePool) {
      return json(503, { ok: false, error: "Not available" });
    }
    const started = await input.prewarmClonePool(userId);
    return json(202, { ok: true, started: Boolean(started) });
  }

  if (method === "POST" && path === "/drain") {
    if (
      !authorizeWorkerRequest({
        authorization: input.authorization,
        workerSecret: input.workerSecret,
        internalSecret: input.internalSecret,
      })
    ) {
      return json(401, { ok: false, error: "Unauthorized" });
    }
    const jobId = parseJobId(input.bodyText);
    if (jobId) {
      await input.drainBook?.(jobId);
      return json(202, { ok: true, jobId });
    }
    // No job: a read just finished on another host and the book it unblocked
    // is `queued`. Start the drain now instead of waiting for the poll tick.
    const result = await input.loop.drain();
    return json(202, { ok: true, started: result.started.length, released: result.released });
  }

  if (method === "POST" && path === "/clone-preview") {
    if (
      !authorizeWorkerRequest({
        authorization: input.authorization,
        workerSecret: input.workerSecret,
        internalSecret: input.internalSecret,
      })
    ) {
      return json(401, { ok: false, error: "Unauthorized" });
    }
    let catalogVoiceId = "";
    let force = false;
    try {
      const parsed = JSON.parse(input.bodyText || "{}") as {
        catalogVoiceId?: unknown;
        force?: unknown;
      };
      if (typeof parsed.catalogVoiceId === "string") catalogVoiceId = parsed.catalogVoiceId.trim();
      force = parsed.force === true;
    } catch {
      catalogVoiceId = "";
    }
    if (!catalogVoiceId) return json(400, { ok: false, error: "catalogVoiceId is required" });
    void Promise.resolve(input.bakeClonePreview?.(catalogVoiceId, { force })).catch((err) => {
      console.warn("[takehome-worker] clone preview bake failed", err);
    });
    return json(202, { ok: true, catalogVoiceId });
  }

  if (method === "POST" && path === "/capacity-warm") {
    if (
      !authorizeWorkerRequest({
        authorization: input.authorization,
        workerSecret: input.workerSecret,
        internalSecret: input.internalSecret,
      })
    ) {
      return json(401, { ok: false, error: "Unauthorized" });
    }
    if (!input.warmCapacity) {
      return json(503, { ok: false, error: "Not available" });
    }
    let pools: string[] = [];
    try {
      const parsed = JSON.parse(input.bodyText || "{}") as { pools?: unknown };
      if (Array.isArray(parsed.pools)) {
        pools = parsed.pools.filter(
          (pool) =>
            pool === "cpu" || pool === "kokoro"
        );
      }
    } catch {
      pools = [];
    }
    const results = await input.warmCapacity(pools);
    return json(200, { ok: true, results });
  }

  if (method === "POST" && path === "/omnivoice-warm") {
    if (
      !authorizeWorkerRequest({
        authorization: input.authorization,
        workerSecret: input.workerSecret,
        internalSecret: input.internalSecret,
      })
    ) {
      return json(401, { ok: false, error: "Unauthorized" });
    }
    let userId = "";
    let holdMs: number | undefined;
    let tabId = "";
    let visible = false;
    try {
      const parsed = JSON.parse(input.bodyText || "{}") as {
        userId?: unknown;
        holdMs?: unknown;
        tabId?: unknown;
        visible?: unknown;
      };
      if (typeof parsed.userId === "string") userId = parsed.userId.trim();
      if (typeof parsed.holdMs === "number" && Number.isFinite(parsed.holdMs)) {
        holdMs = parsed.holdMs;
      }
      if (typeof parsed.tabId === "string") tabId = parsed.tabId.trim();
      visible = parsed.visible === true;
    } catch {
      userId = "";
    }
    if (!userId) return json(400, { ok: false, error: "userId is required" });
    if (visible) {
      if (tabId) input.showOmniVoiceTab?.(userId, tabId);
      return json(202, { ok: true });
    }
    console.info(`[omnivoice-warm] ${JSON.stringify({ userId, phase: "accept", holdMs: holdMs ?? null })}`);
    input.warmOmniVoice?.(userId, holdMs, tabId || null);
    return json(202, { ok: true });
  }

  if (method === "POST" && path === "/omnivoice-warm-stop") {
    if (
      !authorizeWorkerRequest({
        authorization: input.authorization,
        workerSecret: input.workerSecret,
        internalSecret: input.internalSecret,
      })
    ) {
      return json(401, { ok: false, error: "Unauthorized" });
    }
    let userId = "";
    let tabId = "";
    try {
      const parsed = JSON.parse(input.bodyText || "{}") as {
        userId?: unknown;
        tabId?: unknown;
      };
      if (typeof parsed.userId === "string") userId = parsed.userId.trim();
      if (typeof parsed.tabId === "string") tabId = parsed.tabId.trim();
    } catch {
      userId = "";
    }
    if (!userId) return json(400, { ok: false, error: "userId is required" });
    console.info(`[omnivoice-warm-stop] user=${userId} tab=${tabId || "-"}`);
    input.stopOmniVoice?.(userId, tabId || null);
    return json(202, { ok: true });
  }

  if (method === "POST" && path === "/omnivoice-warm-status") {
    if (
      !authorizeWorkerRequest({
        authorization: input.authorization,
        workerSecret: input.workerSecret,
        internalSecret: input.internalSecret,
      })
    ) {
      return json(401, { ok: false, error: "Unauthorized" });
    }
    let userId = "";
    try {
      const parsed = JSON.parse(input.bodyText || "{}") as { userId?: unknown };
      if (typeof parsed.userId === "string") userId = parsed.userId.trim();
    } catch {
      userId = "";
    }
    if (!userId) return json(400, { ok: false, error: "userId is required" });
    return json(200, {
      ok: true,
      live: input.omnivoicePrewarmTracked?.(userId) === true,
    });
  }

  if (method === "POST" && path === "/kokoro-warm") {
    if (
      !authorizeWorkerRequest({
        authorization: input.authorization,
        workerSecret: input.workerSecret,
        internalSecret: input.internalSecret,
      })
    ) {
      return json(401, { ok: false, error: "Unauthorized" });
    }
    let userId = "";
    let holdMs: number | undefined;
    let tabId = "";
    let visible = false;
    try {
      const parsed = JSON.parse(input.bodyText || "{}") as {
        userId?: unknown;
        holdMs?: unknown;
        tabId?: unknown;
        visible?: unknown;
      };
      if (typeof parsed.userId === "string") userId = parsed.userId.trim();
      if (typeof parsed.holdMs === "number" && Number.isFinite(parsed.holdMs)) {
        holdMs = parsed.holdMs;
      }
      if (typeof parsed.tabId === "string") tabId = parsed.tabId.trim();
      visible = parsed.visible === true;
    } catch {
      userId = "";
    }
    if (!userId) return json(400, { ok: false, error: "userId is required" });
    if (visible) {
      if (tabId) input.showKokoroTab?.(userId, tabId);
      return json(202, { ok: true });
    }
    console.info(`[kokoro-warm] ${JSON.stringify({ userId, phase: "accept", holdMs: holdMs ?? null })}`);
    input.warmKokoro?.(userId, holdMs, tabId || null);
    return json(202, { ok: true });
  }

  if (method === "POST" && path === "/kokoro-warm-stop") {
    if (
      !authorizeWorkerRequest({
        authorization: input.authorization,
        workerSecret: input.workerSecret,
        internalSecret: input.internalSecret,
      })
    ) {
      return json(401, { ok: false, error: "Unauthorized" });
    }
    let userId = "";
    let tabId = "";
    try {
      const parsed = JSON.parse(input.bodyText || "{}") as {
        userId?: unknown;
        tabId?: unknown;
      };
      if (typeof parsed.userId === "string") userId = parsed.userId.trim();
      if (typeof parsed.tabId === "string") tabId = parsed.tabId.trim();
    } catch {
      userId = "";
    }
    if (!userId) return json(400, { ok: false, error: "userId is required" });
    console.info(`[kokoro-warm-stop] user=${userId} tab=${tabId || "-"}`);
    input.stopKokoro?.(userId, tabId || null);
    return json(202, { ok: true });
  }

  if (method === "POST" && path === "/kokoro-warm-status") {
    if (
      !authorizeWorkerRequest({
        authorization: input.authorization,
        workerSecret: input.workerSecret,
        internalSecret: input.internalSecret,
      })
    ) {
      return json(401, { ok: false, error: "Unauthorized" });
    }
    return json(200, {
      ok: true,
      live: input.kokoroPrewarmTracked?.() === true,
    });
  }

  if (method === "POST" && path === "/clips/wake") {
    if (
      !authorizeWorkerRequest({
        authorization: input.authorization,
        workerSecret: input.workerSecret,
        internalSecret: input.internalSecret,
      })
    ) {
      return json(401, { ok: false, error: "Unauthorized" });
    }
    input.wakeClip?.();
    return json(202, { ok: true });
  }

  if (method === "POST" && path === "/studio-remaster") {
    if (
      !authorizeWorkerRequest({
        authorization: input.authorization,
        workerSecret: input.workerSecret,
        internalSecret: input.internalSecret,
      })
    ) {
      return json(401, { ok: false, error: "Unauthorized" });
    }
    const remaster = parseStudioRemaster(input.bodyText);
    if (!remaster) return json(400, { ok: false, error: "jobId and indexes are required" });
    if (!input.remasterStudio) return json(503, { ok: false, error: "Not available" });
    const wrote = await input.remasterStudio(remaster.jobId, remaster.indexes);
    return json(200, { ok: true, wrote });
  }

  if (method === "POST" && path === "/studio-export") {
    if (
      !authorizeWorkerRequest({
        authorization: input.authorization,
        workerSecret: input.workerSecret,
        internalSecret: input.internalSecret,
      })
    ) {
      return json(401, { ok: false, error: "Unauthorized" });
    }
    const exported = parseStudioExport(input.bodyText);
    if (!exported) return json(400, { ok: false, error: "jobId is required" });
    if (!input.exportStudio) return json(503, { ok: false, error: "Not available" });
    const file = await input.exportStudio(exported);
    return json(200, { ok: true, ...file });
  }

  if (method === "POST" && path === "/reference-quality") {
    if (
      !authorizeWorkerRequest({
        authorization: input.authorization,
        workerSecret: input.workerSecret,
        internalSecret: input.internalSecret,
      })
    ) {
      return json(401, { ok: false, error: "Unauthorized" });
    }
    const ref = parseReferenceInput(input.bodyText);
    if (!ref) {
      return json(400, { ok: false, error: "uploadId and samplePath are required" });
    }
    if (!input.checkReference) return json(503, { ok: false, error: "Not available" });
    const result = await input.checkReference(ref);
    return json(200, { ok: true, result: result ?? null });
  }

  return json(404, { ok: false, error: "Not found" });
}

function parseStudioRemaster(
  bodyText: string | undefined
): { jobId: string; indexes: number[] } | null {
  if (!bodyText?.trim()) return null;
  try {
    const parsed = JSON.parse(bodyText) as { jobId?: unknown; indexes?: unknown };
    const jobId = typeof parsed.jobId === "string" ? parsed.jobId.trim() : "";
    if (!jobId || jobId.length > 80) return null;
    if (!Array.isArray(parsed.indexes)) return null;
    const indexes = parsed.indexes.filter(
      (value): value is number => Number.isInteger(value) && value >= 0
    );
    return { jobId, indexes };
  } catch {
    return null;
  }
}

function parseStudioExport(bodyText: string | undefined): {
  jobId: string;
  format: "mp3" | "wav" | "srt";
  pack: "file" | "zip";
  srt: boolean;
  chapters: number[] | null;
} | null {
  if (!bodyText?.trim()) return null;
  try {
    const parsed = JSON.parse(bodyText) as {
      jobId?: unknown;
      format?: unknown;
      pack?: unknown;
      srt?: unknown;
      chapters?: unknown;
    };
    const jobId = typeof parsed.jobId === "string" ? parsed.jobId.trim() : "";
    if (!jobId || jobId.length > 80) return null;
    const format = parsed.format === "wav" || parsed.format === "srt" ? parsed.format : "mp3";
    const pack = parsed.pack === "zip" ? "zip" : "file";
    const chapters = Array.isArray(parsed.chapters)
      ? parsed.chapters.filter((value): value is number => Number.isInteger(value) && value >= 0)
      : null;
    return {
      jobId,
      format,
      pack,
      srt: parsed.srt === true,
      chapters: chapters && chapters.length ? chapters : null,
    };
  } catch {
    return null;
  }
}

function parseReferenceInput(
  bodyText: string | undefined
): { uploadId: string; samplePath: string; remasterFailing: boolean } | null {
  if (!bodyText?.trim()) return null;
  try {
    const parsed = JSON.parse(bodyText) as {
      uploadId?: unknown;
      samplePath?: unknown;
      remasterFailing?: unknown;
    };
    const uploadId = typeof parsed.uploadId === "string" ? parsed.uploadId.trim() : "";
    const samplePath = typeof parsed.samplePath === "string" ? parsed.samplePath.trim() : "";
    if (!uploadId || uploadId.length > 80 || !/^[\w-]+$/.test(uploadId)) return null;
    if (!samplePath || samplePath.length > 400) return null;
    return { uploadId, samplePath, remasterFailing: parsed.remasterFailing === true };
  } catch {
    return null;
  }
}

function parsePrewarmUserId(bodyText: string | undefined): string | null {
  if (!bodyText?.trim()) return null;
  try {
    const parsed = JSON.parse(bodyText) as { userId?: unknown };
    const raw = typeof parsed.userId === "string" ? parsed.userId.trim() : "";
    // Durable ids are `user_` plus 32 hex. Reject anything else so a bad
    // body cannot wander into the clone lookup.
    return /^user_[0-9a-f]{32}$/i.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

function parseUploadId(bodyText: string | undefined): string | null {
  if (!bodyText?.trim()) return null;
  try {
    const parsed = JSON.parse(bodyText) as { uploadId?: unknown };
    const raw = parsed.uploadId;
    return typeof raw === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)
      ? raw
      : null;
  } catch {
    return null;
  }
}

function parseTranscriptTimingInput(bodyText: string | undefined): { jobId: string; index: number } | null {
  try {
    const { jobId, index } = JSON.parse(bodyText || "{}") as { jobId?: unknown; index?: unknown };
    if (typeof jobId !== "string" || !/^[\w-]{1,80}$/.test(jobId) ||
        typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) return null;
    return { jobId, index };
  } catch {
    return null;
  }
}
