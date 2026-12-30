/**
 * Modal extract returns as soon as the container accepts. The drain still
 * has to move when that read finishes, on the same wake the local child uses.
 */

import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acceptDocumentExtract,
  fallbackLocalExtractToModal,
} from "@/lib/cpu/extract-dispatch";
import { completeCpuTask, getCpuTask } from "@/lib/cpu/tasks";
import { queueWaitingAfterExtract } from "@/lib/jobs/release-waiting-takehomes";
import { execute } from "@/lib/turso";
import * as uploads from "@/lib/turso/uploads";
import { jobRow, resetDatabase, seedJob, USER_A } from "@/test/harness";
import {
  extractInflightCount,
  installExtractChildSpawner,
  resetNodeExtractForTests,
  setExtractFinishedHandler,
} from "@/worker/node-extract";

function listen(): Promise<{ server: Server; url: string; posts: () => number }> {
  let posts = 0;
  const server = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      posts += 1;
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, accepted: true }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ server, url: `http://127.0.0.1:${port}/`, posts: () => posts });
    });
  });
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

describe("modal extract wake", () => {
  let server: Server | null = null;

  beforeEach(async () => {
    await resetDatabase();
    delete process.env.CPU_RUNNER;
    delete process.env.MODAL_CPU_URL;
  });

  afterEach(async () => {
    resetNodeExtractForTests();
    if (server) await close(server);
    server = null;
    delete process.env.CPU_RUNNER;
    delete process.env.MODAL_CPU_URL;
  });

  it("wakes once the accepted Modal extract row finishes", async () => {
    const live = await listen();
    server = live.server;
    process.env.CPU_RUNNER = "modal";
    process.env.MODAL_CPU_URL = live.url;
    const wakes: string[] = [];
    const accepted = await acceptDocumentExtract("upload-modal", () => {
      wakes.push("upload-modal");
    });
    expect(accepted).toEqual({ started: true, queued: true });
    expect(wakes).toEqual([]);
    await vi.waitFor(async () => {
      const row = await getCpuTask("extract:upload-modal");
      expect(row?.status).toBe("claimed");
      expect(row?.owner_token).toBeTruthy();
    });
    const row = await getCpuTask("extract:upload-modal");
    expect(await completeCpuTask(row!.id, row!.owner_token!)).toBe(true);
    await vi.waitFor(() => {
      expect(wakes).toEqual(["upload-modal"]);
    });
    expect(live.posts()).toBe(1);
  });

  it("starts a waiting book when the local extract's upload is ready", async () => {
    const live = await listen();
    server = live.server;
    process.env.CPU_RUNNER = "modal";
    process.env.MODAL_CPU_URL = live.url;
    const uploadId = "up-wait";
    const jobId = "dddddddd-0000-4000-8000-000000000507";
    const path = `pdfs/${uploadId}/source.pdf`;
    await execute(
      `INSERT INTO uploads (id, user_id, storage_path, source_path, file_name, format, status, content_type)
       VALUES (?, ?, ?, ?, 'book.pdf', 'pdf', 'extracting', 'application/pdf')`,
      [uploadId, USER_A, path, path]
    );
    await seedJob({
      id: jobId,
      userId: USER_A,
      pdfStoragePath: path,
      status: "waiting",
      jobKind: "takehome",
    });
    const drains: string[] = [];
    const finished: string[] = [];
    const sent: string[] = [];
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const started = Date.now();
    const wake = (id: string) => {
      void queueWaitingAfterExtract(id, async () => {
        drains.push(jobId);
        return { started: [jobId], released: 0 };
      });
    };
    setExtractFinishedHandler((id) => {
      finished.push(id);
      wake(id);
    });
    // A child that stays on the read until the test sends its `done`
    // message, so the release below can only come through the local
    // extract-finish handler above — never a manual wake after the fact.
    let finishExtract = () => {};
    installExtractChildSpawner(() => {
      const listeners: ((message: unknown) => void)[] = [];
      finishExtract = () => {
        for (const listener of listeners) {
          listener({ type: "done", requestId: 1, status: "ready", heapMb: 1 });
        }
      };
      return {
        send(message: unknown) {
          const body = message as { uploadId?: string };
          if (body.uploadId) sent.push(body.uploadId);
          return true;
        },
        on(event: string, listener: (message: unknown) => void) {
          if (event === "message") {
            listeners.push(listener);
            queueMicrotask(() => listener({ type: "ready" }));
          }
          return this;
        },
        once() {
          return this;
        },
        removeAllListeners() {
          return this;
        },
        kill() {
          return true;
        },
      };
    });
    try {
      await acceptDocumentExtract(uploadId, () => wake(uploadId));
      await vi.waitFor(async () => {
        const row = await getCpuTask(`extract:${uploadId}`);
        expect(row?.status).toBe("claimed");
        expect(sent).toContain(uploadId);
      });
      expect((await jobRow(jobId))?.status).toBe("waiting");
      expect(drains).toEqual([]);
      await execute(`UPDATE uploads SET status = 'ready' WHERE id = ?`, [uploadId]);
      // The child's `done` message is the only wake: it runs the
      // extract-finish handler registered above, which queues the book.
      finishExtract();
      await vi.waitFor(async () => {
        expect((await jobRow(jobId))?.status).toBe("queued");
        expect(drains).toContain(jobId);
      });
      expect(finished).toEqual([uploadId]);
      expect(Date.now() - started).toBeLessThan(15_000);
      expect((await jobRow(jobId))?.status).toBe("queued");
      const task = await getCpuTask(`extract:${uploadId}`);
      expect(task?.status).toBe("claimed");
    } finally {
      info.mockRestore();
      await execute(`UPDATE uploads SET status = 'failed' WHERE id = ?`, [uploadId]);
      const row = await getCpuTask(`extract:${uploadId}`);
      if (row?.status === "claimed" && row.owner_token) {
        await completeCpuTask(row.id, row.owner_token);
      }
    }
  });

  it("reads txt, markdown, and structured uploads on the idle warm worker", async () => {
    const live = await listen();
    server = live.server;
    process.env.CPU_RUNNER = "modal";
    process.env.MODAL_CPU_URL = live.url;
    const sent: { type?: string; uploadId?: string }[] = [];
    const finished: string[] = [];
    setExtractFinishedHandler((uploadId) => finished.push(uploadId));
    installExtractChildSpawner(() => {
      const listeners: ((message: unknown) => void)[] = [];
      return {
        send(message: unknown) {
          const body = message as { type?: string; uploadId?: string };
          sent.push(body);
          queueMicrotask(() => {
            for (const listener of listeners) {
              listener({ type: "done", requestId: 1, status: "ready", heapMb: 1 });
            }
          });
          return true;
        },
        on(event: string, listener: (message: unknown) => void) {
          if (event === "message") {
            listeners.push(listener);
            queueMicrotask(() => listener({ type: "ready" }));
          }
          return this;
        },
        once() {
          return this;
        },
        removeAllListeners() {
          return this;
        },
        kill() {
          return true;
        },
      };
    });
    await execute(
      `INSERT INTO uploads (id, user_id, storage_path, source_path, file_name, format, status, content_type)
       VALUES (?, ?, ?, ?, ?, ?, 'uploaded', ?)`,
      ["up-txt", USER_A, "pdfs/up-txt/source.txt", "pdfs/up-txt/source.txt", "notes.txt", "txt", "text/plain"]
    );
    await execute(
      `INSERT INTO uploads (id, user_id, storage_path, source_path, file_name, format, status, content_type)
       VALUES (?, ?, ?, ?, ?, NULL, 'uploaded', ?)`,
      ["up-md", USER_A, "pdfs/up-md/source.md", "pdfs/up-md/source.md", "notes.md", "text/markdown"]
    );
    await execute(
      `INSERT INTO uploads (id, user_id, storage_path, source_path, file_name, format, status, content_type)
       VALUES (?, ?, ?, ?, ?, ?, 'uploaded', ?)`,
      ["up-pdf", USER_A, "pdfs/up-pdf/source.pdf", "pdfs/up-pdf/source.pdf", "book.pdf", "pdf", "application/pdf"]
    );
    await execute(
      `INSERT INTO uploads (id, user_id, storage_path, source_path, file_name, format, status, content_type)
       VALUES (?, ?, ?, ?, ?, ?, 'uploaded', ?)`,
      ["up-epub", USER_A, "pdfs/up-epub/source.epub", "pdfs/up-epub/source.epub", "book.epub", "epub", "application/epub+zip"]
    );

    const txt = await acceptDocumentExtract("up-txt", () => {});
    const md = await acceptDocumentExtract("up-md", () => {});
    const pdf = await acceptDocumentExtract("up-pdf", () => {});
    const epub = await acceptDocumentExtract("up-epub", () => {});
    await vi.waitFor(() => {
      expect(sent.some((message) => message.uploadId === "up-txt")).toBe(true);
      expect(sent.some((message) => message.uploadId === "up-md")).toBe(true);
      expect(sent.some((message) => message.uploadId === "up-pdf")).toBe(true);
      expect(sent.some((message) => message.uploadId === "up-epub")).toBe(true);
    });
    expect(txt.queued || txt.started).toBe(true);
    expect(md.queued || md.started).toBe(true);
    expect(epub.started || epub.queued).toBe(true);
    expect(pdf.started || pdf.queued).toBe(true);
    expect(live.posts()).toBe(0);
    for (const id of ["extract:up-pdf", "extract:up-epub"]) {
      const row = await getCpuTask(id);
      if (row?.status === "claimed" && row.owner_token) {
        await completeCpuTask(row.id, row.owner_token);
      }
    }
    const child = sent.find((message) => message.uploadId === "up-txt");
    expect(child?.type).toBe("extract");
  });

  it("reads every structured format, a large txt, and a tiny txt on the idle warm worker", async () => {
    const live = await listen();
    server = live.server;
    process.env.CPU_RUNNER = "modal";
    process.env.MODAL_CPU_URL = live.url;
    const sent: string[] = [];
    const finished: string[] = [];
    setExtractFinishedHandler((uploadId) => finished.push(uploadId));
    installExtractChildSpawner(() => {
      const listeners: ((message: unknown) => void)[] = [];
      return {
        send(message: unknown) {
          const body = message as { uploadId?: string };
          if (body.uploadId) sent.push(body.uploadId);
          queueMicrotask(() => {
            for (const listener of listeners) {
              listener({ type: "done", requestId: 1, status: "ready", heapMb: 1 });
            }
          });
          return true;
        },
        on(event: string, listener: (message: unknown) => void) {
          if (event === "message") {
            listeners.push(listener);
            queueMicrotask(() => listener({ type: "ready" }));
          }
          return this;
        },
        once() {
          return this;
        },
        removeAllListeners() {
          return this;
        },
        kill() {
          return true;
        },
      };
    });
    // Placement is by format and recorded size only; no bytes are probed.
    for (const [id, name, format, byteSize] of [
      ["up-text", "pdfs/up-text/source.pdf", "pdf", 5000],
      ["up-scan", "pdfs/up-scan/source.pdf", "pdf", 5000],
      ["up-miss", "pdfs/up-miss/source.pdf", "pdf", 5000],
      ["up-epub", "pdfs/up-epub/source.epub", "epub", 5000],
      ["up-docx", "pdfs/up-docx/source.docx", "docx", 5000],
      ["up-big", "pdfs/up-big/source.txt", "txt", 200_000],
      ["up-tiny", "pdfs/up-tiny/source.txt", "txt", 1000],
    ] as const) {
      await execute(
        `INSERT INTO uploads (id, user_id, storage_path, source_path, file_name, format, byte_size, status, content_type)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'uploaded', ?)`,
        [
          id,
          USER_A,
          name,
          name,
          format === "txt" ? "notes.txt" : `book.${format}`,
          format,
          byteSize,
          format === "epub"
            ? "application/epub+zip"
            : format === "pdf"
              ? "application/pdf"
              : format === "docx"
                ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                : "text/plain",
        ]
      );
    }

    for (const id of ["up-text", "up-scan", "up-miss", "up-epub", "up-docx", "up-big", "up-tiny"]) {
      await acceptDocumentExtract(id, () => {});
    }
    await vi.waitFor(() => {
      expect(sent).toEqual(expect.arrayContaining(["up-text", "up-scan", "up-miss", "up-epub", "up-docx", "up-big", "up-tiny"]));
    });
    expect(live.posts()).toBe(0);
    for (const id of ["extract:up-text", "extract:up-scan", "extract:up-miss", "extract:up-epub", "extract:up-docx", "extract:up-big"]) {
      const row = await getCpuTask(id);
      if (row?.status === "claimed" && row.owner_token) {
        await completeCpuTask(row.id, row.owner_token);
      }
    }
  });

  it("posts structured and large plain-text uploads to Modal while the warm child is busy, and keeps tiny txt local", async () => {
    const live = await listen();
    server = live.server;
    process.env.CPU_RUNNER = "modal";
    process.env.MODAL_CPU_URL = live.url;
    const sent: string[] = [];
    setExtractFinishedHandler(() => {});
    // A child that stays on its first read until the test finishes it,
    // so the busy-child placement branch is the one under test.
    let finishFirst = () => {};
    installExtractChildSpawner(() => {
      const listeners: ((message: unknown) => void)[] = [];
      finishFirst = () => {
        for (const listener of listeners) {
          listener({ type: "done", requestId: 1, status: "ready", heapMb: 1 });
        }
      };
      return {
        send(message: unknown) {
          const body = message as { uploadId?: string };
          if (body.uploadId) sent.push(body.uploadId);
          return true;
        },
        on(event: string, listener: (message: unknown) => void) {
          if (event === "message") {
            listeners.push(listener);
            queueMicrotask(() => listener({ type: "ready" }));
          }
          return this;
        },
        once() {
          return this;
        },
        removeAllListeners() {
          return this;
        },
        kill() {
          return true;
        },
      };
    });
    for (const [id, name, format, byteSize, contentType] of [
      ["up-busy-first", "pdfs/up-busy-first/source.pdf", "pdf", 5000, "application/pdf"],
      ["up-busy-pdf", "pdfs/up-busy-pdf/source.pdf", "pdf", 5000, "application/pdf"],
      ["up-busy-big", "pdfs/up-busy-big/source.txt", "txt", 200_000, "text/plain"],
      ["up-busy-tiny", "pdfs/up-busy-tiny/source.txt", "txt", 1000, "text/plain"],
    ] as const) {
      await execute(
        `INSERT INTO uploads (id, user_id, storage_path, source_path, file_name, format, byte_size, status, content_type)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'uploaded', ?)`,
        [
          id,
          USER_A,
          name,
          name,
          format === "txt" ? "notes.txt" : "book.pdf",
          format,
          byteSize,
          contentType,
        ]
      );
    }

    // The first read occupies the idle child and does not finish.
    await acceptDocumentExtract("up-busy-first", () => {});
    await vi.waitFor(() => {
      expect(sent).toEqual(["up-busy-first"]);
      expect(extractInflightCount()).toBe(1);
    });

    // While the child is busy, a structured upload and a large plain
    // text upload go to Modal instead of queueing behind the child.
    const pdf = await acceptDocumentExtract("up-busy-pdf", () => {});
    expect(pdf).toEqual({ started: true, queued: true });
    await vi.waitFor(() => {
      expect(live.posts()).toBe(1);
    });
    const big = await acceptDocumentExtract("up-busy-big", () => {});
    expect(big).toEqual({ started: true, queued: true });
    await vi.waitFor(() => {
      expect(live.posts()).toBe(2);
    });
    expect(sent).toEqual(["up-busy-first"]);

    // Tiny plain text stays local even then: it queues for the child
    // and is pumped to it when the first read finishes, with no Modal
    // post.
    const tiny = await acceptDocumentExtract("up-busy-tiny", () => {});
    expect(tiny).toEqual({ started: false, queued: true });
    expect(sent).toEqual(["up-busy-first"]);
    expect(live.posts()).toBe(2);
    finishFirst();
    await vi.waitFor(() => {
      expect(sent).toEqual(["up-busy-first", "up-busy-tiny"]);
    });
    expect(live.posts()).toBe(2);

    for (const id of [
      "extract:up-busy-first",
      "extract:up-busy-pdf",
      "extract:up-busy-big",
      "extract:up-busy-tiny",
    ]) {
      const row = await getCpuTask(id);
      if (row?.status === "claimed" && row.owner_token) {
        await completeCpuTask(row.id, row.owner_token);
      }
    }
  });

  it("retries a missing upload row once before sending a PDF to Modal", async () => {
    const live = await listen();
    server = live.server;
    process.env.CPU_RUNNER = "modal";
    process.env.MODAL_CPU_URL = live.url;
    const sent: string[] = [];
    setExtractFinishedHandler(() => {});
    installExtractChildSpawner(() => childThatFinishes(sent));
    const key = "pdfs/up-late/source.pdf";
    await execute(
      `INSERT INTO uploads (id, user_id, storage_path, source_path, file_name, format, status, content_type)
       VALUES ('up-late', ?, ?, ?, 'book.pdf', 'pdf', 'uploaded', 'application/pdf')`,
      [USER_A, key, key]
    );
    const original = uploads.getUploadById;
    let calls = 0;
    const lookup = vi.spyOn(uploads, "getUploadById").mockImplementation(async (id) => {
      calls += 1;
      if (calls === 1) return null;
      return original(id);
    });
    try {
      await acceptDocumentExtract("up-late", () => {});
      // The row lands on the retry, and an idle child reads the PDF locally.
      await vi.waitFor(() => {
        expect(sent).toEqual(["up-late"]);
      });
      expect(live.posts()).toBe(0);
      // At least the miss plus the retry; the Modal watcher's own polls
      // read the same row afterwards.
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(sent).toEqual(["up-late"]);
      const row = await getCpuTask("extract:up-late");
      if (row?.status === "claimed" && row.owner_token) {
        await completeCpuTask(row.id, row.owner_token);
      }
    } finally {
      lookup.mockRestore();
    }
  });

  it("logs the reason when the upload row never lands and the extract goes to Modal", async () => {
    const live = await listen();
    server = live.server;
    process.env.CPU_RUNNER = "modal";
    process.env.MODAL_CPU_URL = live.url;
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await acceptDocumentExtract("up-gone", () => {});
      await vi.waitFor(() => {
        expect(live.posts()).toBe(1);
      });
      const line = info.mock.calls.map((call) => String(call[0])).find((message) =>
        message.includes("up-gone sent to modal")
      );
      expect(line).toMatch(/upload row missing/);
    } finally {
      info.mockRestore();
      const row = await getCpuTask("extract:up-gone");
      if (row?.status === "claimed" && row.owner_token) {
        await completeCpuTask(row.id, row.owner_token);
      }
    }
  });

  it("reopens a failed upload before sending the local miss to Modal", async () => {
    const live = await listen();
    server = live.server;
    process.env.CPU_RUNNER = "modal";
    process.env.MODAL_CPU_URL = live.url;
    await execute(
      `INSERT INTO uploads (id, user_id, storage_path, source_path, file_name, format, status, error_message, content_type)
       VALUES ('up-fail', ?, 'pdfs/up-fail/source.epub', 'pdfs/up-fail/source.epub', 'book.epub', 'epub', 'failed', 'local read failed', 'application/epub+zip')`,
      [USER_A]
    );
    const fellBack = await fallbackLocalExtractToModal("up-fail", () => {});
    expect(fellBack).toBe(true);
    const upload = await uploads.getUploadById("up-fail");
    expect(upload?.status).toBe("uploaded");
    expect(upload?.error_message).toBeNull();
    await vi.waitFor(() => {
      expect(live.posts()).toBe(1);
    });
    const row = await getCpuTask("extract:up-fail");
    expect(row?.status === "queued" || row?.status === "claimed").toBe(true);
    if (row?.status === "claimed" && row.owner_token) {
      await completeCpuTask(row.id, row.owner_token);
    }
  });

  it("leaves a ready upload alone and does not post Modal", async () => {
    const live = await listen();
    server = live.server;
    process.env.CPU_RUNNER = "modal";
    process.env.MODAL_CPU_URL = live.url;
    await execute(
      `INSERT INTO uploads (id, user_id, storage_path, source_path, file_name, format, status, content_type)
       VALUES ('up-ready', ?, 'pdfs/up-ready/source.epub', 'pdfs/up-ready/source.epub', 'book.epub', 'epub', 'ready', 'application/epub+zip')`,
      [USER_A]
    );
    const fellBack = await fallbackLocalExtractToModal("up-ready", () => {});
    expect(fellBack).toBe(false);
    expect((await uploads.getUploadById("up-ready"))?.status).toBe("ready");
    expect(live.posts()).toBe(0);
    expect(await getCpuTask("extract:up-ready")).toBeNull();
  });
});

function childThatFinishes(sent: string[]) {
  const listeners: ((message: unknown) => void)[] = [];
  return {
    send(message: unknown) {
      const body = message as { uploadId?: string };
      if (body.uploadId) sent.push(body.uploadId);
      queueMicrotask(() => {
        for (const listener of listeners) {
          listener({ type: "done", requestId: 1, status: "ready", heapMb: 1 });
        }
      });
      return true;
    },
    on(event: string, listener: (message: unknown) => void) {
      if (event === "message") {
        listeners.push(listener);
        queueMicrotask(() => listener({ type: "ready" }));
      }
      return this;
    },
    once() {
      return this;
    },
    removeAllListeners() {
      return this;
    },
    kill() {
      return true;
    },
  };
}
