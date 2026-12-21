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
import { installPdfTextReader, type PdfTextLayer } from "@/lib/pdf-pdftotext";
import * as storage from "@/lib/storage";
import { uploadFile } from "@/lib/storage";
import { execute } from "@/lib/turso";
import * as uploads from "@/lib/turso/uploads";
import { jobRow, resetDatabase, seedJob, USER_A } from "@/test/harness";
import {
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
    installPdfTextReader(null);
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

  it("starts a waiting book when the Modal extract's upload is ready", async () => {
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
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const started = Date.now();
    try {
      await acceptDocumentExtract(uploadId, () => {
        void queueWaitingAfterExtract(uploadId, async () => {
          drains.push(jobId);
          return { started: [jobId], released: 0 };
        });
      });
      await vi.waitFor(async () => {
        const row = await getCpuTask(`extract:${uploadId}`);
        expect(row?.status).toBe("claimed");
      });
      expect((await jobRow(jobId))?.status).toBe("waiting");
      await execute(`UPDATE uploads SET status = 'ready' WHERE id = ?`, [uploadId]);
      await vi.waitFor(async () => {
        expect((await jobRow(jobId))?.status).toBe("queued");
        expect(drains).toEqual([jobId]);
      });
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(
        info.mock.calls.some((call) =>
          String(call[0]).includes(`modal extract finished ${uploadId}; waking drain`)
        )
      ).toBe(true);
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

  it("reads txt and markdown on the warm worker and still posts a PDF to Modal", async () => {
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
      expect(sent.some((message) => message.uploadId === "up-epub")).toBe(true);
      expect(finished).toEqual(expect.arrayContaining(["up-txt", "up-md", "up-epub"]));
      expect(finished).toHaveLength(3);
    });
    expect(sent.some((message) => message.uploadId === "up-pdf")).toBe(false);
    expect(txt.queued || txt.started).toBe(true);
    expect(md.queued || md.started).toBe(true);
    expect(epub.queued || epub.started).toBe(true);
    expect(pdf).toEqual({ started: true, queued: true });
    expect(sent.some((message) => message.uploadId === "up-pdf")).toBe(false);
    await vi.waitFor(() => {
      expect(live.posts()).toBe(1);
    });
    for (const id of ["extract:up-pdf"]) {
      const row = await getCpuTask(id);
      if (row?.status === "claimed" && row.owner_token) {
        await completeCpuTask(row.id, row.owner_token);
      }
    }
    const child = sent.find((message) => message.uploadId === "up-txt");
    expect(child?.type).toBe("extract");
  });

  it("reads a text-layer PDF on the warm worker and leaves a scan on Modal", async () => {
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
    const layers = new Map<string, PdfTextLayer>([
      ["pdfs/up-text/source.pdf", { kind: "text", pages: ["The lamps were lit along the quay."] }],
      ["pdfs/up-scan/source.pdf", { kind: "empty" }],
    ]);
    installPdfTextReader(async (bytes) => {
      const key = new TextDecoder().decode(bytes);
      return layers.get(key) ?? { kind: "unavailable" };
    });
    await uploadFile("pdfs/up-text", "source.pdf", Buffer.from("pdfs/up-text/source.pdf"));
    await uploadFile("pdfs/up-scan", "source.pdf", Buffer.from("pdfs/up-scan/source.pdf"));
    await uploadFile("pdfs/up-miss", "source.pdf", Buffer.from("pdfs/up-miss/source.pdf"));
    for (const [id, name] of [
      ["up-text", "pdfs/up-text/source.pdf"],
      ["up-scan", "pdfs/up-scan/source.pdf"],
      ["up-miss", "pdfs/up-miss/source.pdf"],
      ["up-epub", "pdfs/up-epub/source.epub"],
    ] as const) {
      await execute(
        `INSERT INTO uploads (id, user_id, storage_path, source_path, file_name, format, status, content_type)
         VALUES (?, ?, ?, ?, ?, ?, 'uploaded', ?)`,
        [
          id,
          USER_A,
          name,
          name,
          name.endsWith(".epub") ? "book.epub" : "book.pdf",
          name.endsWith(".epub") ? "epub" : "pdf",
          name.endsWith(".epub") ? "application/epub+zip" : "application/pdf",
        ]
      );
    }

    await acceptDocumentExtract("up-text", () => {});
    await acceptDocumentExtract("up-scan", () => {});
    await acceptDocumentExtract("up-miss", () => {});
    await acceptDocumentExtract("up-epub", () => {});
    await vi.waitFor(() => {
      expect(sent).toEqual(["up-text", "up-epub"]);
      expect(finished).toEqual(["up-text", "up-epub"]);
      expect(live.posts()).toBe(2);
    });
    for (const id of ["extract:up-scan", "extract:up-miss"]) {
      const row = await getCpuTask(id);
      if (row?.status === "claimed" && row.owner_token) {
        await completeCpuTask(row.id, row.owner_token);
      }
    }
  });

  it("keeps a text-layer PDF on the warm child when the download fails once", async () => {
    const live = await listen();
    server = live.server;
    process.env.CPU_RUNNER = "modal";
    process.env.MODAL_CPU_URL = live.url;
    const sent: string[] = [];
    setExtractFinishedHandler(() => {});
    installExtractChildSpawner(() => childThatFinishes(sent));
    const key = "pdfs/up-retry/source.pdf";
    installPdfTextReader(async () => ({
      kind: "text",
      pages: ["Berenice had a text layer."],
    }));
    await uploadFile("pdfs/up-retry", "source.pdf", Buffer.from(key));
    await execute(
      `INSERT INTO uploads (id, user_id, storage_path, source_path, file_name, format, status, content_type)
       VALUES ('up-retry', ?, ?, ?, 'book.pdf', 'pdf', 'uploaded', 'application/pdf')`,
      [USER_A, key, key]
    );
    const original = storage.downloadFile;
    let calls = 0;
    const download = vi.spyOn(storage, "downloadFile").mockImplementation(async (path) => {
      calls += 1;
      if (calls === 1) throw new Error("storage not ready");
      return original(path);
    });
    try {
      await acceptDocumentExtract("up-retry", () => {});
      await vi.waitFor(() => {
        expect(sent).toEqual(["up-retry"]);
      });
      expect(calls).toBe(2);
      expect(live.posts()).toBe(0);
    } finally {
      download.mockRestore();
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
    installPdfTextReader(async () => ({
      kind: "text",
      pages: ["The row landed on the second read."],
    }));
    await uploadFile("pdfs/up-late", "source.pdf", Buffer.from(key));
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
      await vi.waitFor(() => {
        expect(sent).toEqual(["up-late"]);
      });
      expect(calls).toBe(2);
      expect(live.posts()).toBe(0);
    } finally {
      lookup.mockRestore();
    }
  });

  it("logs the reason when a PDF still cannot be read and goes to Modal", async () => {
    const live = await listen();
    server = live.server;
    process.env.CPU_RUNNER = "modal";
    process.env.MODAL_CPU_URL = live.url;
    const key = "pdfs/up-gone/source.pdf";
    await execute(
      `INSERT INTO uploads (id, user_id, storage_path, source_path, file_name, format, status, content_type)
       VALUES ('up-gone', ?, ?, ?, 'book.pdf', 'pdf', 'uploaded', 'application/pdf')`,
      [USER_A, key, key]
    );
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await acceptDocumentExtract("up-gone", () => {});
      await vi.waitFor(() => {
        expect(live.posts()).toBe(1);
      });
      const line = info.mock.calls.map((call) => String(call[0])).find((message) =>
        message.includes("up-gone sent to modal")
      );
      expect(line).toMatch(/download failed:/);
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
