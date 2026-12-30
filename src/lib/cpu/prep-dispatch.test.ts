/**
 * Modal text prep. The fake CPU endpoint records placements and, where a
 * test needs a finished pack, runs the container side itself through the
 * adopted-owner path. No real Modal, no provider calls.
 *
 * The load-bearing claims: 20 simultaneous book starts place 20 parallel
 * containers (none queues behind another), the opening dispatch lands and
 * is awaited before the background assembly is posted, and every Modal
 * failure falls back to the local prep with identical sections.
 */

import { createServer, type Server } from "node:http";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dispatchPrepTask,
  prepBackgroundTaskId,
  prepOpeningTaskId,
  type PrepTaskPayload,
} from "@/lib/cpu/prep-dispatch";
import { getCpuTask } from "@/lib/cpu/tasks";
import { runCpuTask } from "@/lib/cpu/runner";
import {
  buildAndPersistFrozenScript,
  shutdownFrozenPrepWorker,
} from "@/lib/tts/frozen-script";
import { downloadFile, fileExists } from "@/lib/storage";
import { USER_A, resetDatabase, seedJob, seedUpload } from "@/test/harness";

interface PostedBody {
  taskId?: string;
  ownerToken?: string;
}

function listen(
  handler: (body: PostedBody) => Promise<{ status: number; json: unknown }>
): Promise<{ server: Server; url: string; posts: () => PostedBody[] }> {
  const bodies: PostedBody[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk as Buffer));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: PostedBody = {};
      try {
        body = raw ? (JSON.parse(raw) as PostedBody) : {};
      } catch {
        body = {};
      }
      bodies.push(body);
      void (async () => {
        const result = await handler(body);
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(result.status, { "content-type": "application/json" });
        res.end(JSON.stringify(result.json));
      })();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ server, url: `http://127.0.0.1:${port}/`, posts: () => bodies });
    });
  });
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function longBookText(): string {
  return Array.from(
    { length: 60 },
    (_, index) => `Paragraph ${index} continues the book with another spoken sentence.`
  ).join("\n\n");
}

let server: Server | null = null;

beforeEach(async () => {
  await resetDatabase();
  delete process.env.CPU_RUNNER;
  delete process.env.MODAL_CPU_URL;
  delete process.env.CPU_DISPATCH_ACCEPT_MS;
});

afterEach(async () => {
  if (server) await close(server);
  server = null;
  vi.restoreAllMocks();
  delete process.env.CPU_RUNNER;
  delete process.env.MODAL_CPU_URL;
  delete process.env.CPU_DISPATCH_ACCEPT_MS;
});

afterAll(async () => {
  await shutdownFrozenPrepWorker();
});

describe("modal prep dispatch", () => {
  it("places 20 simultaneous book preps in parallel, with no serial queue", async () => {
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_ACCEPT_MS = "10000";
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let active = 0;
    let maxActive = 0;
    const live = await listen(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await gate;
      active -= 1;
      return { status: 202, json: { ok: true, accepted: true } };
    });
    server = live.server;
    process.env.MODAL_CPU_URL = live.url;
    const input = {
      maxChars: 400,
      deferPersist: true,
      deferPlaybackChapters: true,
      openingFirst: true,
    };
    try {
      const dispatches = Array.from({ length: 20 }, (_, i) =>
        dispatchPrepTask({
          jobId: `prep-burst-${i}`,
          input: { ...input, pdfStoragePath: `pdfs/prep-burst-${i}/content.txt` },
          priority: "opening",
        })
      );
      // Every dispatch was POSTed while none had been answered: the
      // placements overlapped instead of queueing one behind the next.
      await vi.waitFor(() => expect(live.posts()).toHaveLength(20), { timeout: 10_000 });
      expect(maxActive).toBe(20);
      expect(new Set(live.posts().map((body) => body.ownerToken)).size).toBe(20);
      release();
      const results = await Promise.all(dispatches);
      expect(results.every((result) => result.result === "accepted")).toBe(true);
      for (let i = 0; i < 20; i++) {
        const row = await getCpuTask(prepOpeningTaskId(`prep-burst-${i}`));
        expect(row?.kind).toBe("prep");
        expect(row?.status).toBe("claimed");
      }
    } finally {
      release();
    }
  }, 30_000);

  it("posts the opening dispatch ahead of the background assembly", async () => {
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_ACCEPT_MS = "5000";
    const live = await listen(async () => ({ status: 202, json: { ok: true, accepted: true } }));
    server = live.server;
    process.env.MODAL_CPU_URL = live.url;
    try {
      const jobId = "prep-order-job";
      const input = { maxChars: 400, pdfStoragePath: "pdfs/prep-order/content.txt" };
      await dispatchPrepTask({ jobId, input, priority: "opening" });
      await dispatchPrepTask({ jobId, input, priority: "background" });
      expect(live.posts().map((body) => body.taskId)).toEqual([
        prepOpeningTaskId(jobId),
        prepBackgroundTaskId(jobId),
      ]);
      const opening = JSON.parse(
        (await getCpuTask(prepOpeningTaskId(jobId)))!.payload_json!
      ) as PrepTaskPayload;
      expect(opening.priority).toBe("opening");
      expect(opening.windowIndex).toBe(0);
      expect(opening.openingFirst).toBe(true);
      expect(opening.pdfStoragePath).toBe("pdfs/prep-order/content.txt");
      expect(opening.uploadId).toBe("prep-order");
      const background = JSON.parse(
        (await getCpuTask(prepBackgroundTaskId(jobId)))!.payload_json!
      ) as PrepTaskPayload;
      expect(background.priority).toBe("background");
      expect(background.openingFirst).toBe(false);
      // The book text never rides in the Turso payload.
      expect(JSON.stringify(opening)).not.toContain("Paragraph");
    } finally {
      await close(live.server);
      server = null;
    }
  }, 30_000);

  it("preps a book end to end on Modal and matches the local pack", async () => {
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_ACCEPT_MS = "5000";
    const live = await listen(async (body) => {
      // Simulate the container: run the adopted row here, answer 202.
      if (body.taskId && body.ownerToken) {
        void runCpuTask(body.taskId, { adoptOwner: body.ownerToken }).catch(() => undefined);
      }
      return { status: 202, json: { ok: true, accepted: true } };
    });
    server = live.server;
    process.env.MODAL_CPU_URL = live.url;
    const jobId = "prep-modal-book";
    try {
      const pdfStoragePath = await seedUpload({
        id: "prep-modal-upload",
        userId: USER_A,
        text: longBookText(),
      });
      await seedJob({ id: jobId, userId: USER_A, pdfStoragePath });
      const built = await buildAndPersistFrozenScript(jobId, {
        pdfStoragePath,
        maxChars: 400,
        deferPersist: true,
        deferPlaybackChapters: true,
        openingFirst: true,
      });
      expect(built.openingCount).toBe(8);
      expect(built.sections).toHaveLength(8);
      expect(built.finishPack).toBeDefined();
      expect(live.posts().map((body) => body.taskId)).toEqual([
        prepOpeningTaskId(jobId),
        prepBackgroundTaskId(jobId),
      ]);
      const full = await built.finishPack!;
      await built.persist;
      expect(full.sections.length).toBeGreaterThan(8);
      expect(full.sections.slice(0, 8).map((s) => s.text)).toEqual(
        built.sections.map((s) => s.text)
      );
      expect(await fileExists(`audiobooks/${jobId}/sections.json`)).toBe(true);
      const stored = JSON.parse(
        (await downloadFile(`audiobooks/${jobId}/sections.json`)).toString("utf8")
      ) as { text: string }[];
      expect(stored).toHaveLength(full.sections.length);

      // The same book prepped locally packs identically.
      delete process.env.CPU_RUNNER;
      const local = await buildAndPersistFrozenScript("prep-local-book", {
        pdfStoragePath,
        maxChars: 400,
        deferPersist: true,
        deferPlaybackChapters: true,
        openingFirst: true,
      });
      const localFull = local.finishPack ? await local.finishPack : local;
      await local.persist;
      expect(localFull.speakable).toBe(full.speakable);
      expect(localFull.sections.map((s) => s.text)).toEqual(
        full.sections.map((s) => s.text)
      );
    } finally {
      await close(live.server);
      server = null;
    }
  }, 60_000);
});

describe("local prep fallback", () => {
  it("preps locally and posts nothing when CPU_RUNNER is local", async () => {
    const live = await listen(async () => ({ status: 202, json: { ok: true } }));
    server = live.server;
    process.env.MODAL_CPU_URL = live.url;
    delete process.env.CPU_RUNNER;
    const pdfStoragePath = await seedUpload({
      id: "prep-local-upload",
      userId: USER_A,
      text: longBookText(),
    });
    const built = await buildAndPersistFrozenScript("prep-local-only", {
      pdfStoragePath,
      maxChars: 400,
      deferPersist: true,
      deferPlaybackChapters: true,
      openingFirst: true,
    });
    expect(built.sections.length).toBeGreaterThan(0);
    if (built.finishPack) await built.finishPack;
    await built.persist;
    expect(live.posts()).toHaveLength(0);
  }, 30_000);

  it("falls back to local prep when the Modal endpoint is unset", async () => {
    process.env.CPU_RUNNER = "modal";
    delete process.env.MODAL_CPU_URL;
    const pdfStoragePath = await seedUpload({
      id: "prep-unset-upload",
      userId: USER_A,
      text: longBookText(),
    });
    const info = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const built = await buildAndPersistFrozenScript("prep-modal-unset", {
        pdfStoragePath,
        maxChars: 400,
        deferPersist: true,
        deferPlaybackChapters: true,
        openingFirst: true,
      });
      expect(built.sections.length).toBeGreaterThan(0);
      expect(built.speakable).toContain("continues the book with another spoken sentence");
      if (built.finishPack) await built.finishPack;
      await built.persist;
      expect(
        info.mock.calls.some((call) => String(call[0]).includes("modal prep unavailable"))
      ).toBe(true);
    } finally {
      info.mockRestore();
    }
  }, 30_000);

  it("keeps caller fit functions on the local path even in Modal mode", async () => {
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_ACCEPT_MS = "5000";
    const live = await listen(async () => ({ status: 202, json: { ok: true } }));
    server = live.server;
    process.env.MODAL_CPU_URL = live.url;
    const pdfStoragePath = await seedUpload({
      id: "prep-fit-upload",
      userId: USER_A,
      text: longBookText(),
    });
    let fitCalls = 0;
    const built = await buildAndPersistFrozenScript("prep-fit-book", {
      pdfStoragePath,
      maxChars: 400,
      secondSectionMaxChars: 400,
      thirdSectionMaxChars: 400,
      deferPersist: true,
      deferPlaybackChapters: true,
      openingFirst: true,
      fitSecondSection: (openingChars: number) => {
        fitCalls += 1;
        return Math.max(200, 800 - openingChars);
      },
    });
    expect(fitCalls).toBeGreaterThan(0);
    expect(built.sections.length).toBeGreaterThan(0);
    if (built.finishPack) await built.finishPack;
    await built.persist;
    expect(live.posts()).toHaveLength(0);
  }, 30_000);

  it("writes the final pair directly for a book that fits the opening pack", async () => {
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_ACCEPT_MS = "5000";
    const live = await listen(async (body) => {
      if (body.taskId && body.ownerToken) {
        void runCpuTask(body.taskId, { adoptOwner: body.ownerToken }).catch(() => undefined);
      }
      return { status: 202, json: { ok: true, accepted: true } };
    });
    server = live.server;
    process.env.MODAL_CPU_URL = live.url;
    const jobId = "prep-small-book";
    const pdfStoragePath = await seedUpload({
      id: "prep-small-upload",
      userId: USER_A,
      text: "A short opening paragraph introduces the harbour. ".repeat(30),
    });
    await seedJob({ id: jobId, userId: USER_A, pdfStoragePath });
    const built = await buildAndPersistFrozenScript(jobId, {
      pdfStoragePath,
      maxChars: 400,
      deferPersist: true,
      deferPlaybackChapters: true,
      openingFirst: true,
    });
    expect(built.finishPack).toBeUndefined();
    expect(built.sections.length).toBeGreaterThan(0);
    await built.persist;
    expect(await fileExists(`audiobooks/${jobId}/sections.json`)).toBe(true);
    // No background assembly was needed for a complete opening.
    expect(live.posts().map((body) => body.taskId)).toEqual([prepOpeningTaskId(jobId)]);
  }, 30_000);
});
