import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { enqueueCpuTask, claimCpuTask, getCpuTask } from "@/lib/cpu/tasks";
import { frozenSectionsPath, persistFrozenScript } from "@/lib/tts/frozen-script";
import { runCpuTask } from "@/lib/cpu/runner";
import {
  buildAndPersistFrozenScript,
  shutdownFrozenPrepWorker,
} from "@/lib/tts/frozen-script";
import { downloadFile } from "@/lib/storage";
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

/**
 * A multi-window book under a small test window: a copyright notice the
 * window-0 front-matter skip must drop, then three chapters of
 * uniquely-worded paragraphs so a dropped or duplicated word at a window
 * seam changes the result.
 */
function windowedPrepBook(): string {
  const paras: string[] = ["Copyright zebratrust harbour trust. All rights reserved."];
  let token = 0;
  for (let chapter = 1; chapter <= 3; chapter++) {
    paras.push(`Chapter ${chapter}`);
    for (let para = 0; para < 6; para++) {
      const toks = Array.from({ length: 12 }, () => `story${token++}`);
      paras.push(`${toks.join(" ")} drifts past the harbour wall.`);
    }
  }
  return paras.join("\n\n");
}

/** The local windowed pipeline, chained exactly as the yielding path chains it. */
function chapterIndexByTitle(
  sections: readonly {
    chapterTitle?: string | null;
    chapterIndex: number;
    chapterMarks?: readonly { title: string; chapterIndex: number }[];
  }[]
): Map<string, number> {
  const byTitle = new Map<string, number>();
  for (const section of sections) {
    if (section.chapterTitle && !byTitle.has(section.chapterTitle)) {
      byTitle.set(section.chapterTitle, section.chapterIndex);
    }
    for (const mark of section.chapterMarks ?? []) {
      if (!byTitle.has(mark.title)) byTitle.set(mark.title, mark.chapterIndex);
    }
  }
  return byTitle;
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
  it("returns the local windowed opening and full pack without dispatching to Modal", async () => {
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
    const text = windowedPrepBook();
    const pdfStoragePath = await seedUpload({
      id: "prep-windowed-e2e-upload",
      userId: USER_A,
      text,
    });
    const input = {
      pdfStoragePath,
      maxChars: 250,
      prepWindowWords: 40,
      deferPersist: true,
      deferPlaybackChapters: true,
      openingFirst: true,
    };
    try {
      await seedJob({ id: "prep-windowed-modal", userId: USER_A, pdfStoragePath });
      const modalBuilt = await buildAndPersistFrozenScript("prep-windowed-modal", input);
      expect(modalBuilt.finishPack).toBeDefined();
      expect(modalBuilt.speakable).not.toContain("zebratrust");
      const modalFull = await modalBuilt.finishPack!;
      await modalBuilt.persist;
      expect(live.posts()).toHaveLength(0);

      delete process.env.CPU_RUNNER;
      const localBuilt = await buildAndPersistFrozenScript("prep-windowed-local", input);
      expect(localBuilt.finishPack).toBeDefined();
      const localFull = await localBuilt.finishPack!;
      await localBuilt.persist;

      // Opening (window 0) and full pack are identical to local prep.
      expect(modalBuilt.speakable).toBe(localBuilt.speakable);
      expect(modalBuilt.sections).toEqual(localBuilt.sections);
      expect(modalFull.speakable).toBe(localFull.speakable);
      expect(modalFull.sections).toEqual(localFull.sections);
      expect(modalFull.sections.slice(0, modalBuilt.sections.length)).toEqual(modalBuilt.sections);

      const byTitle = chapterIndexByTitle(modalFull.sections);
      const ordered = [...byTitle.entries()].sort((a, b) => a[1] - b[1]);
      expect(ordered.map(([title]) => title)).toEqual(["Chapter 1", "Chapter 2", "Chapter 3"]);
      expect(ordered.map(([, index]) => index)).toEqual([0, 1, 2]);
    } finally {
      await close(live.server);
      server = null;
    }
  }, 60_000);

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

  it("discards a late Modal background pack after the worker saved the book", async () => {
    const jobId = "late-prep";
    const pdfStoragePath = await seedUpload({ id: "late-upload", userId: USER_A, text: longBookText() });
    await seedJob({ id: jobId, userId: USER_A, pdfStoragePath });
    const id = "late-background";
    const path = frozenSectionsPath(jobId);
    await enqueueCpuTask({ id, jobId, kind: "prep", inputPath: pdfStoragePath, outputPath: path,
      payload: { jobId, pdfStoragePath, priority: "background", packInput: { maxChars: 120 } } });
    expect(await claimCpuTask(id, "modal")).toBeTruthy();
    const built = await buildAndPersistFrozenScript(jobId, { pdfStoragePath, maxChars: 400 });
    const before = await downloadFile(path);
    expect((await getCpuTask(id))?.status).toBe("cancelled");
    await runCpuTask(id, { adoptOwner: "modal" });
    await expect(persistFrozenScript(jobId, { ...built, sections: built.sections.slice(1) }))
      .rejects.toThrow("conflicting frozen pack");
    expect(await downloadFile(path)).toEqual(before);
  });
});
