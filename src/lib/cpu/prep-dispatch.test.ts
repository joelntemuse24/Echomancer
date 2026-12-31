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
  MODAL_CPU_UNCLAIMED_PREP_WAIT_MS,
  awaitPrepTask,
  dispatchPrepTask,
  executePrepTask,
  persistPrepOpening,
  prepBackgroundTaskId,
  prepChaptersPath,
  prepOpeningChaptersPath,
  prepOpeningSectionsPath,
  prepOpeningSpeakablePath,
  prepOpeningStatePath,
  prepOpeningTaskId,
  type PrepOpeningState,
  type PrepTaskPayload,
} from "@/lib/cpu/prep-dispatch";
import { enqueueCpuTask, getCpuTask } from "@/lib/cpu/tasks";
import { execute } from "@/lib/turso";
import {
  assembleWindowedResults,
  prepWindow,
  splitRawTextIntoWindows,
  type PrepWindowResult,
} from "@/lib/tts/frozen-pack";
import { runCpuTask } from "@/lib/cpu/runner";
import {
  buildAndPersistFrozenScript,
  buildFrozenScript,
  frozenClaimPath,
  persistFrozenScript,
  shutdownFrozenPrepWorker,
} from "@/lib/tts/frozen-script";
import { deleteFile, downloadFile, fileExists, uploadFile } from "@/lib/storage";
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
function expectedWindowedPrep(text: string, packInput: { maxChars: number }) {
  const windows = splitRawTextIntoWindows(text, 40);
  const results: PrepWindowResult[] = [];
  const first = prepWindow(windows[0]!, {
    loadedChapters: null,
    packInput,
    isFirstWindow: true,
    chapterNumberOffset: 0,
    priorHadContent: false,
  });
  results.push(first);
  let chapterNumberOffset = first.finalChapterIndex;
  let priorHadContent = first.sections.length > 0;
  for (let i = 1; i < windows.length; i++) {
    const result = prepWindow(windows[i]!, {
      loadedChapters: null,
      packInput,
      isFirstWindow: false,
      chapterNumberOffset,
      priorHadContent,
    });
    chapterNumberOffset = result.finalChapterIndex;
    priorHadContent = priorHadContent || result.sections.length > 0;
    results.push(result);
  }
  return {
    windows,
    first,
    assembled: assembleWindowedResults(results, { rawLength: text.length }),
  };
}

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
      // The opening returns without waiting for the background dispatch to
      // be posted; the background row is posted and awaited by finishPack.
      const full = await built.finishPack!;
      expect(live.posts().map((body) => body.taskId)).toEqual([
        prepBackgroundTaskId(jobId),
      ]);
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

describe("unclaimed prep rows", () => {
  it("stops waiting once a row no container claimed passes the measured cold-start ceiling", async () => {
    await enqueueCpuTask({
      id: "prep:unclaimed-unit",
      kind: "prep",
      jobId: "unclaimed-job",
      inputPath: "pdfs/unclaimed/content.txt",
      payload: {},
    });
    // Queued an hour ago and never claimed by a container: the 180s work
    // budget must not be spent waiting on it.
    await execute(`UPDATE cpu_tasks SET created_at = unixepoch() - 3600 WHERE id = ?`, [
      "prep:unclaimed-unit",
    ]);
    const started = Date.now();
    const settled = await awaitPrepTask("prep:unclaimed-unit", 180_000);
    expect(settled).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(MODAL_CPU_UNCLAIMED_PREP_WAIT_MS).toBe(2_800);
  }, 10_000);

  it("keeps the caller's work budget once a container has claimed the row", async () => {
    await enqueueCpuTask({
      id: "prep:claimed-unit",
      kind: "prep",
      jobId: "claimed-job",
      inputPath: "pdfs/claimed/content.txt",
      payload: {},
    });
    // Old enqueue time, but a container heartbeat already started the row,
    // so only the caller's timeout bounds the wait.
    await execute(
      `UPDATE cpu_tasks
       SET status = 'claimed', started_at = unixepoch(), created_at = unixepoch() - 3600,
           deadline_at = unixepoch() + 900
       WHERE id = ?`,
      ["prep:claimed-unit"]
    );
    const started = Date.now();
    const settled = await awaitPrepTask("prep:claimed-unit", 700);
    const elapsed = Date.now() - started;
    expect(settled).toBe(false);
    // Not the unclaimed ceiling: the wait ran to the caller's 700ms budget.
    expect(elapsed).toBeGreaterThanOrEqual(600);
    expect(elapsed).toBeLessThan(5_000);
  }, 10_000);
});

describe("windowed prep on Modal", () => {
  it("runs the windowed pipeline in the container: window 0 opening, chained background, merged chapters", async () => {
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_ACCEPT_MS = "5000";
    // Accept-only endpoint: placements land, and this test executes the
    // container side itself through `executePrepTask`.
    const live = await listen(async () => ({ status: 202, json: { ok: true, accepted: true } }));
    server = live.server;
    process.env.MODAL_CPU_URL = live.url;
    const jobId = "prep-windowed-job";
    const text = windowedPrepBook();
    const expected = expectedWindowedPrep(text, { maxChars: 250 });
    expect(expected.windows.length).toBeGreaterThan(1);
    expect(expected.first.speakable).not.toContain("zebratrust");
    try {
      const pdfStoragePath = await seedUpload({
        id: "prep-windowed-upload",
        userId: USER_A,
        text,
      });
      await seedJob({ id: jobId, userId: USER_A, pdfStoragePath });
      const input = {
        maxChars: 250,
        prepWindowWords: 40,
        pdfStoragePath,
        openingFirst: true,
      };

      // Opening dispatch: window 0 only, to the staging pair.
      await dispatchPrepTask({ jobId, input, priority: "opening" });
      const openingPayload = JSON.parse(
        (await getCpuTask(prepOpeningTaskId(jobId)))!.payload_json!
      ) as PrepTaskPayload;
      expect(openingPayload.packInput.prepWindowWords).toBe(40);
      await executePrepTask((await getCpuTask(prepOpeningTaskId(jobId)))!);

      const openingSections = JSON.parse(
        (await downloadFile(prepOpeningSectionsPath(jobId))).toString("utf8")
      ) as unknown;
      expect(openingSections).toEqual(expected.first.sections);
      const openingSpeakable = (await downloadFile(prepOpeningSpeakablePath(jobId))).toString(
        "utf8"
      );
      expect(openingSpeakable).toBe(expected.first.speakable);
      // TOC / copyright skip on window 0.
      expect(openingSpeakable).not.toContain("zebratrust");
      // The final pair is not written yet: the staging pair is a prefix.
      expect(await fileExists(`audiobooks/${jobId}/sections.json`)).toBe(false);
      const state = JSON.parse(
        (await downloadFile(prepOpeningStatePath(jobId))).toString("utf8")
      ) as PrepOpeningState;
      expect(state).toEqual({
        windowCount: expected.windows.length,
        finalChapterIndex: expected.first.finalChapterIndex,
        priorHadContent: expected.first.sections.length > 0,
      });
      const openingChapters = JSON.parse(
        (await downloadFile(prepOpeningChaptersPath(jobId))).toString("utf8")
      ) as unknown;
      expect(openingChapters).toEqual(expected.first.chaptersDoc);

      // Background dispatch: windows 1..K-1 chained, then assembled.
      await dispatchPrepTask({ jobId, input, priority: "background" });
      await executePrepTask((await getCpuTask(prepBackgroundTaskId(jobId)))!);

      const finalSections = JSON.parse(
        (await downloadFile(`audiobooks/${jobId}/sections.json`)).toString("utf8")
      ) as unknown;
      expect(finalSections).toEqual(expected.assembled.sections);
      const finalSpeakable = (await downloadFile(`audiobooks/${jobId}/speakable.txt`)).toString(
        "utf8"
      );
      expect(finalSpeakable).toBe(expected.assembled.speakable);
      expect(finalSpeakable).not.toContain("zebratrust");
      const mergedChapters = JSON.parse(
        (await downloadFile(prepChaptersPath(jobId))).toString("utf8")
      ) as unknown;
      expect(mergedChapters).toEqual(expected.assembled.chaptersDoc);

      // Chapter numbering continuity across the seams.
      const byTitle = chapterIndexByTitle(
        expected.assembled.sections as Parameters<typeof chapterIndexByTitle>[0]
      );
      const ordered = [...byTitle.entries()].sort((a, b) => a[1] - b[1]);
      expect(ordered.map(([title]) => title)).toEqual(["Chapter 1", "Chapter 2", "Chapter 3"]);
      expect(ordered.map(([, index]) => index)).toEqual([0, 1, 2]);
      const containerByTitle = chapterIndexByTitle(
        finalSections as Parameters<typeof chapterIndexByTitle>[0]
      );
      expect(containerByTitle).toEqual(byTitle);
    } finally {
      await close(live.server);
      server = null;
    }
  }, 30_000);

  it("returns the local windowed opening and full pack end to end on Modal", async () => {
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
      expect(live.posts().map((body) => body.taskId)).toEqual([
        prepBackgroundTaskId("prep-windowed-modal"),
      ]);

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

  it("keeps the opening as the full pack prefix when the background row never claims", async () => {
    // Single-pass book: the container's opening dispatch packs the capped
    // prefix into staging; the background row is accepted but never
    // adopted, so `finishPack` falls back to the orchestrator. The
    // fallback must repack from the raw text through the identical
    // pipeline: repacking from the staging speakable rebuilds units
    // with the stored outline's pairs, which differ here because the
    // stored outline is invalid and the container resolved (rebuilt)
    // chapters instead — a different partition, which the by-index
    // swap would seam-repeat/skip.
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_ACCEPT_MS = "5000";
    const jobId = "prep-opening-full-seam";
    const live = await listen(async (body) => {
      if (body.taskId === prepOpeningTaskId(jobId) && body.ownerToken) {
        void runCpuTask(body.taskId, { adoptOwner: body.ownerToken }).catch(() => undefined);
      }
      return { status: 202, json: { ok: true, accepted: true } };
    });
    server = live.server;
    process.env.MODAL_CPU_URL = live.url;
    const paras: string[] = [];
    for (let chapter = 1; chapter <= 3; chapter++) {
      paras.push(`Chapter ${chapter}`);
      for (let para = 0; para < 14; para++) {
        paras.push(
          `Chapter ${chapter} paragraph ${para} continues the story past the harbour wall and the old lighthouse road.`
        );
      }
    }
    const pdfStoragePath = await seedUpload({
      id: "prep-opening-full-seam-upload",
      userId: USER_A,
      text: paras.join("\n\n"),
    });
    // Invalid stored outline (no chapters): the container rebuilds it
    // from the headings; a speakable-only repack would not.
    await uploadFile(
      "pdfs/prep-opening-full-seam-upload",
      "chapters.json",
      Buffer.from(JSON.stringify({ version: 1, source: "heading-lines", chapters: [] }), "utf8"),
      "application/json"
    );
    const input = {
      pdfStoragePath,
      maxChars: 300,
      deferPersist: true,
      deferPlaybackChapters: true,
      openingFirst: true,
    };
    try {
      await seedJob({ id: jobId, userId: USER_A, pdfStoragePath });
      const built = await buildAndPersistFrozenScript(jobId, input);
      expect(built.finishPack).toBeDefined();
      expect(built.sections.length).toBeGreaterThanOrEqual(8);
      const full = await built.finishPack!;
      await built.persist;
      expect(live.posts().map((body) => body.taskId)).toEqual([
        prepBackgroundTaskId(jobId),
      ]);
      // The full pack begins with the exact opening texts, and the two
      // together cover the speakable exactly once: contiguous ranges,
      // no gap or overlap at the seam.
      expect(full.sections.slice(0, built.sections.length).map((s) => s.text)).toEqual(
        built.sections.map((s) => s.text)
      );
      expect(full.sections[0]!.charStart).toBe(0);
      for (let i = 1; i < full.sections.length; i++) {
        expect(full.sections[i]!.charStart).toBe(full.sections[i - 1]!.charEnd);
      }
      // Every speakable word appears exactly once across the full
      // pack, in order (section texts are packer-normalized joins, so
      // word sequence — not raw slices — is the partition property).
      const wordsOf = (text: string) => text.split(/\s+/).filter(Boolean);
      expect(full.sections.flatMap((s) => wordsOf(s.text))).toEqual(wordsOf(full.speakable));
      expect(full.sections[built.sections.length]!.charStart).toBe(
        built.sections.at(-1)!.charEnd
      );

      // And the fallback pack is the local single-pass pack, byte for byte.
      delete process.env.CPU_RUNNER;
      const localBuilt = await buildAndPersistFrozenScript(`${jobId}-local`, input);
      const localFull = localBuilt.finishPack ? await localBuilt.finishPack : localBuilt;
      await localBuilt.persist;
      expect(full.sections).toEqual(localFull.sections);
    } finally {
      await close(live.server);
      server = null;
    }
  }, 60_000);
});

describe("local prep fallback", () => {
  it("falls back to local prep quickly when Modal accepts but never claims the prep row", async () => {
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_ACCEPT_MS = "1000";
    // Accept-only endpoint: the placement is taken, but no container ever
    // adopts the row, so `started_at` never lands. The wait must stop at
    // the measured cold-start ceiling, not the 180s prep budget.
    const live = await listen(async () => ({ status: 202, json: { ok: true, accepted: true } }));
    server = live.server;
    process.env.MODAL_CPU_URL = live.url;
    const jobId = "prep-never-claimed";
    const pdfStoragePath = await seedUpload({
      id: "prep-never-claimed-upload",
      userId: USER_A,
      text: longBookText(),
    });
    await seedJob({ id: jobId, userId: USER_A, pdfStoragePath });
    const info = vi.spyOn(console, "warn").mockImplementation(() => {});
    const started = Date.now();
    try {
      const built = await buildAndPersistFrozenScript(jobId, {
        pdfStoragePath,
        maxChars: 400,
        deferPersist: true,
        deferPlaybackChapters: true,
        openingFirst: true,
      });
      // The ceiling (2.8s, plus whole-second row times and the local pack)
      // is far inside a normal test budget; the old behaviour polled 180s.
      expect(Date.now() - started).toBeLessThan(20_000);
      expect(built.sections.length).toBeGreaterThan(0);
      expect(built.speakable).toContain("continues the book with another spoken sentence");
      if (built.finishPack) await built.finishPack;
      await built.persist;
      expect(live.posts().map((body) => body.taskId)).toEqual([prepBackgroundTaskId(jobId)]);
      expect(built.sections.length).toBeGreaterThan(0);
    } finally {
      info.mockRestore();
      await close(live.server);
      server = null;
    }
  }, 30_000);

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
      expect(built.finishPack).toBeDefined();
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
    expect(live.posts()).toHaveLength(0);
  }, 30_000);
});

describe("frozen pack first-writer-wins", () => {
  async function storedPair(jobId: string) {
    return {
      sections: JSON.parse(
        (await downloadFile(`audiobooks/${jobId}/sections.json`)).toString("utf8")
      ) as Array<{ text: string }>,
      speakable: (await downloadFile(`audiobooks/${jobId}/speakable.txt`)).toString("utf8"),
    };
  }

  async function claimOwner(jobId: string): Promise<string> {
    const raw = (await downloadFile(frozenClaimPath(jobId))).toString("utf8");
    return (JSON.parse(raw) as { owner: string }).owner;
  }

  /** Rewrite the background row's pack width, as a diverged container plan would. */
  async function divergeBackgroundPack(jobId: string, maxChars: number) {
    const row = (await getCpuTask(prepBackgroundTaskId(jobId)))!;
    const payload = JSON.parse(row.payload_json!) as PrepTaskPayload;
    await execute(`UPDATE cpu_tasks SET payload_json = ? WHERE id = ?`, [
      JSON.stringify({ ...payload, packInput: { ...payload.packInput, maxChars } }),
      row.id,
    ]);
    return (await getCpuTask(prepBackgroundTaskId(jobId)))!;
  }

  /** The exact local opening the production path packs and stages. */
  async function localPack(jobId: string, pdfStoragePath: string, maxChars: number) {
    const saved = process.env.CPU_RUNNER;
    delete process.env.CPU_RUNNER;
    try {
      const built = await buildAndPersistFrozenScript(jobId, {
        pdfStoragePath,
        maxChars,
        deferPersist: true,
        deferPlaybackChapters: true,
        openingFirst: true,
      });
      const full = built.finishPack ? await built.finishPack : built;
      await built.persist;
      return { opening: built.sections, full };
    } finally {
      if (saved === undefined) delete process.env.CPU_RUNNER;
      else process.env.CPU_RUNNER = saved;
    }
  }

  it("keeps the local fallback pack when Modal finishes afterwards", async () => {
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_ACCEPT_MS = "1000";
    // Accept-only: the placement lands but no container adopts the row, so
    // `finishPack` falls back locally — then this test plays the late
    // container by executing the row itself, as production did on jobs
    // `9c3bfc77` (3490 local sections overwritten by 2854) and `0c643900`.
    const live = await listen(async () => ({ status: 202, json: { ok: true, accepted: true } }));
    server = live.server;
    process.env.MODAL_CPU_URL = live.url;
    const jobId = "prep-late-modal";
    const pdfStoragePath = await seedUpload({
      id: "prep-late-modal-upload",
      userId: USER_A,
      text: longBookText(),
    });
    await seedJob({ id: jobId, userId: USER_A, pdfStoragePath });
    try {
      const built = await buildAndPersistFrozenScript(jobId, {
        pdfStoragePath,
        maxChars: 400,
        deferPersist: true,
        deferPlaybackChapters: true,
        openingFirst: true,
      });
      const full = await built.finishPack!;
      await built.persist;
      const localPair = await storedPair(jobId);
      expect(localPair.sections).toHaveLength(full.sections.length);
      // The local full pack is an extension of the local opening.
      expect(full.sections.slice(0, built.sections.length).map((s) => s.text)).toEqual(
        built.sections.map((s) => s.text)
      );
      expect(await claimOwner(jobId)).toBe("local");

      // The late Modal pack diverges (a different split, maxChars 250):
      // it must not overwrite the pair audio is being rendered from.
      const divergent = buildFrozenScript({ rawText: longBookText(), maxChars: 250 });
      expect(divergent.sections.map((s) => s.text)).not.toEqual(
        localPair.sections.map((s) => s.text)
      );
      // Drop the staging proof so this case isolates the claim, not the
      // prefix guard (covered separately below).
      await deleteFile(prepOpeningSectionsPath(jobId));
      await executePrepTask(await divergeBackgroundPack(jobId, 250));
      expect(await storedPair(jobId)).toEqual(localPair);
      expect(await claimOwner(jobId)).toBe("local");
    } finally {
      await close(live.server);
      server = null;
    }
  }, 30_000);

  it("keeps the Modal pack when the local fallback persist runs afterwards", async () => {
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_ACCEPT_MS = "5000";
    const live = await listen(async () => ({ status: 202, json: { ok: true, accepted: true } }));
    server = live.server;
    process.env.MODAL_CPU_URL = live.url;
    const jobId = "prep-modal-wins";
    const pdfStoragePath = await seedUpload({
      id: "prep-modal-wins-upload",
      userId: USER_A,
      text: longBookText(),
    });
    await seedJob({ id: jobId, userId: USER_A, pdfStoragePath });
    try {
      const local = await localPack("prep-modal-wins-local", pdfStoragePath, 400);
      await dispatchPrepTask({
        jobId,
        input: { maxChars: 400, pdfStoragePath },
        priority: "background",
      });
      await persistPrepOpening(jobId, { sections: local.opening });
      await executePrepTask((await getCpuTask(prepBackgroundTaskId(jobId)))!);
      const modalPair = await storedPair(jobId);
      expect(modalPair.sections).toHaveLength(local.full.sections.length);
      expect(modalPair.sections.map((s) => s.text)).toEqual(
        local.full.sections.map((s) => s.text)
      );
      expect(await claimOwner(jobId)).toContain("modal:");

      // A later local fallback persist of a different pack is refused.
      const divergent = buildFrozenScript({ rawText: longBookText(), maxChars: 250 });
      expect(await persistFrozenScript(jobId, divergent)).toBe(false);
      expect(await storedPair(jobId)).toEqual(modalPair);
    } finally {
      await close(live.server);
      server = null;
    }
  }, 30_000);

  it("refuses a Modal pack whose prefix differs from the local opening", async () => {
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_ACCEPT_MS = "5000";
    const live = await listen(async () => ({ status: 202, json: { ok: true, accepted: true } }));
    server = live.server;
    process.env.MODAL_CPU_URL = live.url;
    const jobId = "prep-prefix-refused";
    const pdfStoragePath = await seedUpload({
      id: "prep-prefix-refused-upload",
      userId: USER_A,
      text: longBookText(),
    });
    await seedJob({ id: jobId, userId: USER_A, pdfStoragePath });
    try {
      const local = await localPack("prep-prefix-local", pdfStoragePath, 400);
      await dispatchPrepTask({
        jobId,
        input: { maxChars: 400, pdfStoragePath },
        priority: "background",
      });
      await persistPrepOpening(jobId, { sections: local.opening });
      await executePrepTask(await divergeBackgroundPack(jobId, 250));
      // Nothing published, nothing claimed: the local pack still wins.
      expect(await fileExists(`audiobooks/${jobId}/sections.json`)).toBe(false);
      expect(await fileExists(`audiobooks/${jobId}/speakable.txt`)).toBe(false);
      expect(await fileExists(frozenClaimPath(jobId))).toBe(false);
    } finally {
      await close(live.server);
      server = null;
    }
  }, 30_000);

  it("never deletes the winner's pair for a cancelled job's late Modal result", async () => {
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_ACCEPT_MS = "1000";
    const live = await listen(async () => ({ status: 202, json: { ok: true, accepted: true } }));
    server = live.server;
    process.env.MODAL_CPU_URL = live.url;
    const jobId = "prep-cancelled-late";
    const pdfStoragePath = await seedUpload({
      id: "prep-cancelled-late-upload",
      userId: USER_A,
      text: longBookText(),
    });
    await seedJob({ id: jobId, userId: USER_A, pdfStoragePath });
    try {
      const built = await buildAndPersistFrozenScript(jobId, {
        pdfStoragePath,
        maxChars: 400,
        deferPersist: true,
        deferPlaybackChapters: true,
        openingFirst: true,
      });
      await built.finishPack!;
      await built.persist;
      const localPair = await storedPair(jobId);
      await execute(`UPDATE jobs SET status = 'cancelled' WHERE id = ?`, [jobId]);
      await expect(
        executePrepTask(await divergeBackgroundPack(jobId, 250))
      ).rejects.toThrow(/cancelled/);
      expect(await storedPair(jobId)).toEqual(localPair);
    } finally {
      await close(live.server);
      server = null;
    }
  }, 30_000);
});
