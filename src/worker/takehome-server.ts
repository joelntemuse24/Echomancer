/**
 * Always-on Whole-book host. Vercel POSTs `{ jobId }` here; this process
 * imports `runTakehomeUntilSettled` in-process.
 * Document extract also runs here, in a child process (`POST /extract`),
 * so a large parse does not take a Whole-book concurrency slot.
 */

import "@/worker/load-env";

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { assertTakehomeWorkerSecrets } from "@/lib/jobs/worker-secrets";
import {
  DEFAULT_VM_WAVE_BUDGET_MS,
  listDrainableTakehomeJobs,
  releaseExpiredTakehomeLeases,
  releaseInFlightTakehomeLeases,
  runTakehomeUntilSettled,
  resolveCloneProviderPin,
  takehomeLeaseStillHeld,
  acceptTakehomeJob,
  commitAcceptedTakehomeJob,
  dropAcceptedTakehomeJob,
} from "@/lib/tts/process-job";
import { warmFrozenPrepWorker } from "@/lib/tts/frozen-script";
import { setTursoRetrySignal } from "@/lib/turso";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";
import {
  beginOmniVoicePrewarm,
  omnivoicePrewarmTracked,
  showOmniVoiceTab,
  stopOmniVoicePrewarm,
} from "@/lib/tts/omnivoice-prewarm";
import {
  beginKokoroPrewarm,
  kokoroPrewarmTracked,
  showKokoroTab,
  stopKokoroPrewarm,
} from "@/lib/tts/kokoro-prewarm";
import { prepareOwnedOmniVoiceReference } from "@/lib/tts/omnivoice-reference";
import { handleReaderSynthesis } from "@/worker/reader-synthesis";
import { authorizeWorkerRequest, workerSharedSecret } from "@/worker/auth";
import { refreshMissingChapterOverlays } from "@/lib/tts/chapter-overlay";
import { requestTranscriptTiming } from "@/worker/transcript-timing";
import { routeTakehomeWorkerRequest } from "@/worker/takehome-http";
import { releaseJobFlights } from "@/lib/remote/layer";
import {
  extractInflightCount,
  prewarmNodeExtract,
  setExtractFinishedHandler,
  stopNodeExtracts,
} from "@/worker/node-extract";
import {
  acceptDocumentExtract,
  fallbackLocalExtractToModal,
  finishDocumentExtract,
} from "@/lib/cpu/extract-dispatch";
import { getUploadById } from "@/lib/turso/uploads";
import { redispatchQueuedCpuTasks } from "@/lib/cpu/runner";
import { queueWaitingAfterExtract } from "@/lib/jobs/release-waiting-takehomes";
import { TakehomeWorkerLoop } from "@/worker/takehome-loop";
import { sweepReaderRetries } from "@/lib/reader/session-store";
import { scratchSweepIntervalMs, sweepStaleJobScratch } from "@/lib/tts/job-scratch";
import { isWorkerLoopFatal } from "@/lib/transient-error";
import {
  effectiveOrchestratorConcurrency,
  workerConcurrencyFromEnv,
} from "@/worker/concurrency";

const PORT = Number(process.env.WORKER_PORT || "8788");
const HOST = process.env.WORKER_HOST?.trim() || "0.0.0.0";
const DRAIN_INTERVAL_MS = Number(process.env.WORKER_DRAIN_INTERVAL_MS || "15000");
const CONCURRENCY = effectiveOrchestratorConcurrency(process.env);
const WAVE_BUDGET_MS = Number(
  process.env.TTS_VM_WAVE_BUDGET_MS || DEFAULT_VM_WAVE_BUDGET_MS
);

function header(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()];
  if (Array.isArray(raw)) return raw[0];
  return raw;
}

/** Reject oversized bodies before auth so an open port cannot OOM the box. */
const MAX_BODY_BYTES = 16 * 1024;

async function readBody(
  req: IncomingMessage
): Promise<{ ok: true; text: string } | { ok: false; status: number }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY_BYTES) {
      req.destroy();
      return { ok: false, status: 413 };
    }
    chunks.push(buf);
  }
  return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
}

async function acceptWorkerTakehomeJob(
  jobId: string
): Promise<"ok" | "missing" | "wrong-kind"> {
  return acceptTakehomeJob(jobId);
}

async function tursoReady(): Promise<boolean> {
  try {
    const { queryOne } = await import("@/lib/turso");
    const row = await queryOne<{ ok: number }>("SELECT 1 as ok");
    return row?.ok === 1;
  } catch (err) {
    console.error("[takehome-worker] Turso ready check failed", err);
    return false;
  }
}

async function main(): Promise<void> {
  if (!workerSharedSecret()) {
    throw new Error(
      "Take-home worker missing WORKER_SECRET or INTERNAL_JOB_SECRET"
    );
  }
  assertTakehomeWorkerSecrets();
  await ensureTtsJobColumns();
  const { reconcileRemoteCalls } = await import("@/lib/remote/reconcile");
  await reconcileRemoteCalls().catch((err) => {
    console.warn(
      "[takehome-worker] remote reconcile failed",
      err instanceof Error ? err.message : err
    );
  });
  const remoteTimer = setInterval(() => {
    void reconcileRemoteCalls().catch((err) => {
      console.warn(
        "[takehome-worker] remote reconcile failed",
        err instanceof Error ? err.message : err
      );
    });
  }, 60 * 60 * 1000);
  if (typeof remoteTimer === "object" && remoteTimer && "unref" in remoteTimer) {
    remoteTimer.unref();
  }
  prewarmNodeExtract();
  // Load the shared frozen-script prep worker now, while no book is
  // waiting on it, so the first book does not pay the thread spawn.
  void warmFrozenPrepWorker().catch((err) => {
    console.warn(
      "[takehome-worker] frozen prep worker warm failed",
      err instanceof Error ? err.message : err
    );
  });

  const startedAt = Date.now();
  const requested = workerConcurrencyFromEnv(process.env);
  if (requested > CONCURRENCY) {
    console.warn(
      `[takehome-worker] WORKER_CONCURRENCY=${requested} clamped to ${CONCURRENCY}. Local CPU stays one book unless CPU_RUNNER=modal or WORKER_LOCAL_MULTIBOOK=1.`
    );
  }
  console.info(
    `[takehome-worker] orchestrator slots=${CONCURRENCY} cpu=${process.env.CPU_RUNNER === "modal" ? "modal" : "local"}`
  );
  const loop = new TakehomeWorkerLoop({
    concurrency: CONCURRENCY,
    budgetMs: Number.isFinite(WAVE_BUDGET_MS)
      ? WAVE_BUDGET_MS
      : DEFAULT_VM_WAVE_BUDGET_MS,
    runner: {
      runUntilSettled: runTakehomeUntilSettled,
      listDrainable: listDrainableTakehomeJobs,
      releaseExpired: releaseExpiredTakehomeLeases,
      redispatchCpuTasks: redispatchQueuedCpuTasks,
      leaseHeld: takehomeLeaseStillHeld,
    },
  });
  setExtractFinishedHandler((uploadId) => {
    void (async () => {
      const upload = await getUploadById(uploadId).catch(() => null);
      const ok = upload?.status === "ready";
      await finishDocumentExtract(uploadId, ok).catch(() => {});
      if (!ok) {
        const fellBack = await fallbackLocalExtractToModal(uploadId, () => {
          watchLoop(
            "extract wake",
            queueWaitingAfterExtract(uploadId, () => loop.drain()).then((result) => {
              if (result.started.length > 0 || result.released > 0) {
                console.info(
                  `[takehome-worker] extract wake started=${result.started.length} released=${result.released}`
                );
              }
            })
          );
        }).catch(() => false);
        if (fellBack) return;
      }
      console.info(`[takehome-worker] extract finished ${uploadId}; waking drain`);
      watchLoop(
        "extract wake",
        queueWaitingAfterExtract(uploadId, () => loop.drain()).then((result) => {
          if (result.started.length > 0 || result.released > 0) {
            console.info(
              `[takehome-worker] extract wake started=${result.started.length} released=${result.released}`
            );
          }
        })
      );
    })();
  });

  const server = createServer((req, res) => {
    const pathOnly = (req.url || "/").split("?")[0];
    if ((req.method || "GET").toUpperCase() === "GET" && (pathOnly === "/health" || pathOnly === "/")) {
      const body = JSON.stringify({
        ok: true,
        service: "echomancer-takehome",
        inflight: loop.inflightCount,
        concurrency: loop.concurrency,
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        clipProvider: process.env.APIFY_TOKEN?.trim() ? "apify" : null,
        extractInflight: extractInflightCount(),
      });
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }
    void handle(req, res, loop, startedAt);
  });

  watchLoop("scratch sweep", sweepStaleJobScratch());
  const scratchTimer = setInterval(() => {
    watchLoop("scratch sweep", sweepStaleJobScratch());
  }, scratchSweepIntervalMs());
  scratchTimer.unref?.();

  const clipTimer = setInterval(() => {
    watchLoop(
      "yt-clip drain",
      import("@/lib/youtube/clip-job").then((mod) => mod.drainProxyClip())
    );
  }, 5_000);
  clipTimer.unref?.();

  const drainTimer = setInterval(() => {
    watchLoop("reader retry sweep", sweepReaderRetries());
    watchLoop(
      "drain",
      loop.drain().then((result) => {
        if (result.started.length > 0 || result.released > 0) {
          console.info(
            `[takehome-worker] drain started=${result.started.length} released=${result.released} inflight=${loop.inflightCount}`
          );
        }
        void refreshMissingChapterOverlays().catch((err) => {
          console.warn(
            "[takehome-worker] chapter overlay retry failed",
            err instanceof Error ? err.message : err
          );
        });
      })
    );
  }, Number.isFinite(DRAIN_INTERVAL_MS) ? DRAIN_INTERVAL_MS : 15_000);
  drainTimer.unref?.();

  const retryAbort = new AbortController();
  setTursoRetrySignal(retryAbort.signal);

  const shutdown = async (signal: string) => {
    console.info(`[takehome-worker] ${signal} — draining in-flight jobs`);
    retryAbort.abort();
    loop.stop();
    stopNodeExtracts();
    clearInterval(drainTimer);
    clearInterval(clipTimer);
    clearInterval(scratchTimer);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await loop.waitIdle(30_000);
    // A job still inside a hung synthesize would otherwise exit with a live
    // token. Release only the tokens this process still holds so the row
    // returns to queued instead of sitting in processing.
    const released = await releaseInFlightTakehomeLeases().catch((err) => {
      console.error("[takehome-worker] lease release failed", err);
      return 0;
    });
    if (released > 0) {
      console.info(
        `[takehome-worker] released ${released} in-flight lease(s) to queued`
      );
    }
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  void import("@/lib/tts/reference-quality/models")
    .then((mod) => mod.warmReferenceModels())
    .then((ok) => console.info(`[reference-quality] models ${ok ? "ready" : "not installed (DSP checks only)"}`))
    .catch(() => {});

  server.listen(PORT, HOST, () => {
    console.info(
      `[takehome-worker] listening on http://${HOST}:${PORT} concurrency=${loop.concurrency}`
    );
    watchLoop("drain", loop.drain());
  });
}

/**
 * A timer must not take the process down. Transient Turso and network
 * errors are logged and the next tick retries. Any other error is logged
 * and rethrown so a bug still surfaces.
 */
function watchLoop(label: string, work: Promise<unknown>): void {
  void work.catch((err) => {
    if (!isWorkerLoopFatal(err)) {
      console.error(`[takehome-worker] ${label} paused`, err);
      return;
    }
    console.error(`[takehome-worker] ${label} failed`, err);
    throw err;
  });
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  loop: TakehomeWorkerLoop,
  startedAt: number
): Promise<void> {
  try {
    if (req.method === "POST" && req.url === "/reader/synthesize") {
      await handleReaderSynthesis(req, res);
      return;
    }
    let bodyText = "";
    if (req.method === "POST" || req.method === "PUT") {
      const body = await readBody(req);
      if (!body.ok) {
        res.writeHead(body.status, {
          "content-type": "application/json; charset=utf-8",
        });
        res.end(JSON.stringify({ ok: false, error: "Payload too large" }));
        return;
      }
      bodyText = body.text;
    }
    const pathOnly = (req.url || "/").split("?")[0];
    if (
      (req.method || "GET").toUpperCase() === "POST" &&
      pathOnly === "/paradee/synthesize"
    ) {
      await proxyParadeeSynthesize(req, res, bodyText);
      return;
    }
    const result = await routeTakehomeWorkerRequest({
      method: req.method || "GET",
      url: req.url || "/",
      authorization: header(req, "authorization"),
      workerSecret: header(req, "x-worker-secret"),
      internalSecret: header(req, "x-internal-secret"),
      bodyText,
      loop,
      startedAt,
      ready: tursoReady,
      acceptJob: acceptWorkerTakehomeJob,
      transcriptTiming: requestTranscriptTiming,
      commitAcceptedJob: commitAcceptedTakehomeJob,
      dropAcceptedJob: dropAcceptedTakehomeJob,
      resumeJob: (jobId) => {
        releaseJobFlights(jobId, { resume: true });
      },
      wakeClip: () => {
        void import("@/lib/youtube/clip-job")
          .then((mod) => mod.drainProxyClip())
          .catch(() => {});
      },
      checkReference: async (ref) => {
        const { checkCloneReference } = await import("@/lib/tts/reference-quality/check");
        return checkCloneReference(ref);
      },
      extractInflight: extractInflightCount(),
      startExtract: async (uploadId) => {
        const accepted = await acceptDocumentExtract(uploadId, () => {
          console.info(`[takehome-worker] extract finished ${uploadId}; waking drain`);
          watchLoop(
            "extract wake",
            queueWaitingAfterExtract(uploadId, () => loop.drain()).then((result) => {
              if (result.started.length > 0 || result.released > 0) {
                console.info(
                  `[takehome-worker] extract wake started=${result.started.length} released=${result.released}`
                );
              }
            })
          );
        });
        return accepted;
      },
      prewarmClonePool: async () => false,
      drainBook: async (jobId) => {
        const { drainBookCalls } = await import("@/lib/remote/drain-book");
        await drainBookCalls(jobId, "cancelled");
      },
      bakeClonePreview: async (catalogVoiceId, opts) => {
        const { bakeClonePreview } = await import("@/lib/tts/clone-preview-job");
        await bakeClonePreview(catalogVoiceId, opts);
      },
      prepareCloneReference: (userId, catalogVoiceId) => {
        void (async () => {
          const { getClonedVoiceForUser } = await import("@/lib/turso/cloned-voices");
          const rowId = catalogVoiceId.startsWith("clone:")
            ? catalogVoiceId.slice("clone:".length)
            : catalogVoiceId;
          const clone = await getClonedVoiceForUser(userId, rowId);
          const provider = resolveCloneProviderPin({
            env: process.env,
            providerVoiceId: clone?.fish_voice_id,
          });
          if (provider !== "omnivoice") return;
          await prepareOwnedOmniVoiceReference(userId, catalogVoiceId);
        })().catch(() => {
          console.warn("[takehome-worker] OmniVoice reference preparation failed");
        });
      },
      warmOmniVoice: (userId, holdMs, tabId) => {
        void beginOmniVoicePrewarm(userId, process.env, fetch, holdMs, tabId).catch((err) => {
          console.warn(
            "[takehome-worker] omnivoice warm failed",
            err instanceof Error ? err.message : err
          );
        });
      },
      showOmniVoiceTab: (userId, tabId) => {
        showOmniVoiceTab(userId, tabId);
      },
      stopOmniVoice: (userId, tabId) => {
        stopOmniVoicePrewarm(userId, tabId);
      },
      omnivoicePrewarmTracked,
      warmKokoro: (userId, holdMs, tabId) => {
        void beginKokoroPrewarm(userId, process.env, fetch, holdMs, tabId).catch((err) => {
          console.warn(
            "[takehome-worker] kokoro warm failed",
            err instanceof Error ? err.message : err
          );
        });
      },
      showKokoroTab: (userId, tabId) => {
        showKokoroTab(userId, tabId);
      },
      stopKokoro: (userId, tabId) => {
        stopKokoroPrewarm(userId, tabId);
      },
      kokoroPrewarmTracked,
      remasterStudio: async (jobId, indexes) => {
        const { remasterStudioSections } = await import("@/lib/tts/studio-remaster");
        return remasterStudioSections(jobId, indexes);
      },
      exportStudio: async (request) => {
        const { buildStudioExport, storeStudioExport } = await import(
          "@/lib/tts/studio-export-job"
        );
        const file = await buildStudioExport(request);
        const path = await storeStudioExport(request.jobId, file);
        return { path, filename: file.filename, contentType: file.contentType };
      },
      warmCapacity: async (pools) => {
        const { postWarm } = await import("@/lib/capacity/warm");
        const results: Record<string, string> = {};
        for (const pool of pools) {
          if (pool !== "cpu" && pool !== "kokoro") {
            continue;
          }
          results[pool] =
            pool === "kokoro"
              ? await beginKokoroPrewarm("shared", process.env, fetch)
              : await postWarm(pool, process.env, fetch);
        }
        if (results.cpu === "ready") {
          const { startCpuWarmKeepalive } = await import("@/lib/capacity/cpu-warm-keepalive");
          startCpuWarmKeepalive(() => postWarm("cpu", process.env, fetch));
        }
        return results;
      },
    });
    const payload = JSON.stringify(result.body);
    res.writeHead(result.status, {
      ...result.headers,
      "content-length": Buffer.byteLength(payload),
    });
    res.end(payload);
  } catch (err) {
    console.error("[takehome-worker] request failed", err);
    res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: "Internal error" }));
  }
}

/**
 * Vercel's Paradee preview path: the browser cannot reach the sidecar, so it
 * asks this worker, which forwards the same JSON body and relays the audio.
 */
async function proxyParadeeSynthesize(
  req: IncomingMessage,
  res: ServerResponse,
  bodyText: string
): Promise<void> {
  if (
    !authorizeWorkerRequest({
      authorization: header(req, "authorization"),
      workerSecret: header(req, "x-worker-secret"),
      internalSecret: header(req, "x-internal-secret"),
    })
  ) {
    res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: "Unauthorized" }));
    return;
  }

  const base = process.env.PARADEE_URL?.trim() || "http://127.0.0.1:8791";
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  const secret = process.env.PARADEE_SECRET?.trim();
  if (secret) headers.authorization = `Bearer ${secret}`;

  try {
    const upstream = await fetch(`${base.replace(/\/+$/, "")}/synthesize`, {
      method: "POST",
      headers,
      body: bodyText,
      signal: AbortSignal.timeout(120_000),
    });
    const responseHeaders: Record<string, string> = {
      "content-type":
        upstream.headers.get("content-type") || "audio/mpeg",
    };
    const audioSeconds = upstream.headers.get("x-audio-seconds");
    if (audioSeconds) responseHeaders["x-audio-seconds"] = audioSeconds;
    res.writeHead(upstream.status, responseHeaders);

    if (!upstream.body) {
      res.end();
      return;
    }
    Readable.fromWeb(
      upstream.body as Parameters<typeof Readable.fromWeb>[0]
    ).pipe(res);
  } catch (err) {
    console.error("[takehome-worker] paradee proxy failed", err);
    res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: "Paradee unavailable" }));
  }
}

main().catch((err) => {
  console.error("[takehome-worker] failed to start", err);
  process.exit(1);
});
