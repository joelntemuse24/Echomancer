/**
 * Whole-book enqueue must wake the VM worker and must not synthesize on
 * Vercel. A failed worker POST leaves the row queued for the drain.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SIGNED_IN_A,
  buildRequest,
  createFakeProvider,
  jobRow,
  resetDatabase,
  routeParams,
  uploadBookViaApi,
} from "@/test/harness";
import { execute } from "@/lib/turso";

const restFetch = vi.fn().mockResolvedValue({
  ok: false,
  status: 401,
  statusText: "Unauthorized",
  text: async () => "unauthorized",
});

const BOOK = "The lamps were lit along the quay. ".repeat(40);
const EXTERNAL_QUEUE_HOST = `${["tri", "gger"].join("")}.dev`;

function calledUrls(): string[] {
  return restFetch.mock.calls.map(([url]) => String(url));
}

function expectNoExternalQueue(): void {
  for (const url of calledUrls()) {
    expect(url.toLowerCase()).not.toContain(EXTERNAL_QUEUE_HOST);
  }
}

async function uploadBook() {
  return uploadBookViaApi(BOOK, { userId: SIGNED_IN_A });
}

async function putPendingBook() {
  const bytes = Buffer.from(BOOK, "utf-8");
  const { POST: presign } = await import("@/app/api/pdf/upload/route");
  const presignRes = await presign(
    await buildRequest("/api/pdf/upload", {
      userId: SIGNED_IN_A,
      body: {
        fileName: "book.txt",
        contentType: "text/plain",
        byteSize: bytes.length,
      },
    })
  );
  const presignBody = await presignRes.json();
  const { PUT } = await import("@/app/api/pdf/upload/[id]/object/route");
  await PUT(
    await buildRequest(presignBody.putUrl, {
      method: "PUT",
      userId: SIGNED_IN_A,
      headers: presignBody.putHeaders,
      rawBody: bytes,
    }),
    routeParams({ id: presignBody.uploadId })
  );
  return { uploadId: presignBody.uploadId as string };
}

async function pollUpload(uploadId: string) {
  const { GET } = await import("@/app/api/pdf/upload/[id]/route");
  return GET(
    await buildRequest(`/api/pdf/upload/${uploadId}`, {
      userId: SIGNED_IN_A,
      method: "GET",
    }),
    routeParams({ id: uploadId })
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  restFetch.mockReset();
  restFetch.mockResolvedValue({
    ok: false,
    status: 401,
    statusText: "Unauthorized",
    text: async () => "unauthorized",
  });
  vi.stubGlobal("fetch", restFetch);
  delete process.env.VERCEL_ENV;
  delete process.env.WORKER_URL;
  delete process.env.TAKEHOME_WORKER_URL;
  delete process.env.WORKER_SECRET;
  delete process.env.TAKEHOME_WORKER_SECRET;
  delete process.env.TAKEHOME_TRIGGER_FALLBACK;
  delete process.env.TRIGGER_SECRET_KEY;
  await resetDatabase();
  // A request that names no voice is Drew, and Drew is stored only when its
  // endpoint is set. These tests fake synthesis.
  process.env.DREW_ENABLED = "1";
  process.env.DREW_URL = "https://example.modal.run";
  process.env.DREW_TOKEN = "token";
  const providers = await import("@/lib/tts/providers");
  vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(
    createFakeProvider()
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.EXTRACT_WORKER_URL;
  delete process.env.EXTRACT_WORKER_SECRET;
  delete process.env.WORKER_URL;
  delete process.env.TAKEHOME_WORKER_URL;
  delete process.env.WORKER_SECRET;
  delete process.env.TAKEHOME_WORKER_SECRET;
  delete process.env.TAKEHOME_TRIGGER_FALLBACK;
  delete process.env.TRIGGER_SECRET_KEY;
  delete process.env.VERCEL_ENV;
  delete process.env.DREW_ENABLED;
  delete process.env.DREW_URL;
  delete process.env.DREW_TOKEN;
});

describe("document extract", () => {
  it("POST /api/pdf/upload/:id complete does not enqueue an external task", async () => {
    const extract = await import("@/lib/text-extraction");
    const spy = vi.spyOn(extract, "extractDocument");
    const { uploadId } = await putPendingBook();

    restFetch.mockClear();
    const { POST: complete } = await import("@/app/api/pdf/upload/[id]/route");
    const completeRes = await complete(
      await buildRequest(`/api/pdf/upload/${uploadId}`, {
        userId: SIGNED_IN_A,
        body: {},
      }),
      routeParams({ id: uploadId })
    );
    const completeBody = await completeRes.json();

    expect(completeRes.status).toBe(200);
    expect(completeBody.status).toBe("ready");
    expect(spy).toHaveBeenCalled();
    expectNoExternalQueue();
  });

  it("POST /api/pdf/upload/:id complete reads locally when the extract Worker rejects", async () => {
    process.env.EXTRACT_WORKER_URL = "https://extract.example.workers.dev";
    process.env.EXTRACT_WORKER_SECRET = "extract-secret";
    restFetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: "error",
      text: async () => "nope",
    });
    const { uploadId } = await putPendingBook();

    const { POST: complete } = await import("@/app/api/pdf/upload/[id]/route");
    const completeRes = await complete(
      await buildRequest(`/api/pdf/upload/${uploadId}`, {
        userId: SIGNED_IN_A,
        body: {},
      }),
      routeParams({ id: uploadId })
    );
    const completeBody = await completeRes.json();

    expect(completeRes.status).toBe(200);
    expect(completeBody.status).toBe("ready");
    expect(restFetch).toHaveBeenCalled();
    expectNoExternalQueue();
    delete process.env.EXTRACT_WORKER_URL;
    delete process.env.EXTRACT_WORKER_SECRET;
  });

  it("GET /api/pdf/upload/:id does not enqueue an external task on rapid polls", async () => {
    const { uploadId } = await putPendingBook();
    const { POST: complete } = await import("@/app/api/pdf/upload/[id]/route");
    await complete(
      await buildRequest(`/api/pdf/upload/${uploadId}`, {
        userId: SIGNED_IN_A,
        body: {},
      }),
      routeParams({ id: uploadId })
    );

    restFetch.mockClear();
    for (let i = 0; i < 3; i++) {
      const poll = await pollUpload(uploadId);
      expect(poll.status).toBe(200);
    }
    expectNoExternalQueue();
  });

  it("GET /api/pdf/upload/:id re-dispatches the Worker once when uploaded stays stuck", async () => {
    process.env.EXTRACT_WORKER_URL = "https://extract.example.workers.dev";
    process.env.EXTRACT_WORKER_SECRET = "extract-secret";
    restFetch.mockResolvedValue({
      ok: true,
      status: 202,
      statusText: "Accepted",
      text: async () => "",
      json: async () => ({ status: "extracting" }),
    });
    const { uploadId } = await putPendingBook();
    const { POST: complete } = await import("@/app/api/pdf/upload/[id]/route");
    await complete(
      await buildRequest(`/api/pdf/upload/${uploadId}`, {
        userId: SIGNED_IN_A,
        body: {},
      }),
      routeParams({ id: uploadId })
    );

    await execute(
      `UPDATE uploads
         SET status = 'uploaded', extract_started_at = unixepoch() - 25
       WHERE id = ?`,
      [uploadId]
    );

    restFetch.mockClear();
    const first = await pollUpload(uploadId);
    expect(first.status).toBe(200);
    expect((await first.json()).status).toBe("extracting");
    expect(restFetch).toHaveBeenCalled();
    const workerCall = restFetch.mock.calls.find(([url]) =>
      String(url).includes("extract.example.workers.dev")
    );
    expect(workerCall).toBeTruthy();
    expectNoExternalQueue();

    restFetch.mockClear();
    const second = await pollUpload(uploadId);
    expect(second.status).toBe(200);
    expect(restFetch).not.toHaveBeenCalled();
    delete process.env.EXTRACT_WORKER_URL;
    delete process.env.EXTRACT_WORKER_SECRET;
  });
});

describe("take-home worker dispatch", () => {
  it("POST /api/jobs takehome enqueues without synthesizing", async () => {
    const upload = await uploadBook();
    const { POST } = await import("@/app/api/jobs/route");
    const response = await POST(
      await buildRequest("/api/jobs", {
        userId: SIGNED_IN_A,
        body: {
          mode: "stock",
          jobKind: "takehome",
          pdfStoragePath: upload.body.storagePath,
          bookTitle: "The Quay",
        },
      })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.status).toBe("queued");
    expectNoExternalQueue();
    const providers = await import("@/lib/tts/providers");
    expect(providers.resolveStockAdapter).not.toHaveBeenCalled();
  });

  it("persists Whole-book narration delivery overrides on the job", async () => {
    const upload = await uploadBook();
    const { POST } = await import("@/app/api/jobs/route");
    const response = await POST(
      await buildRequest("/api/jobs", {
        userId: SIGNED_IN_A,
        body: {
          mode: "stock",
          jobKind: "takehome",
          pdfStoragePath: upload.body.storagePath,
          bookTitle: "The Quay",
          ttsOptions: {
            pauseStyle: "sparse",
            crossfadeMs: 80,
            normalizeTitles: false,
            deliveryPrefix: false,
          },
        },
      })
    );
    const body = await response.json();
    expect(response.status).toBe(200);
    const row = await jobRow(body.jobId);
    const options = JSON.parse(String(row?.tts_options || "{}")) as {
      pauseStyle?: string;
      crossfadeMs?: number;
      normalizeTitles?: boolean;
      deliveryPrefix?: boolean;
    };
    expect(options.pauseStyle).toBe("sparse");
    expect(options.crossfadeMs).toBe(80);
    expect(options.normalizeTitles).toBe(false);
    expect(options.deliveryPrefix).toBe(false);
  });

  it("POST /api/jobs/[id]/takehome enqueues the new book", async () => {
    const upload = await uploadBook();
    const { POST: create } = await import("@/app/api/jobs/route");
    const stream = await create(
      await buildRequest("/api/jobs", {
        userId: SIGNED_IN_A,
        body: {
          mode: "stock",
          jobKind: "stream",
          pdfStoragePath: upload.body.storagePath,
          bookTitle: "The Quay",
        },
      })
    );
    const streamBody = await stream.json();
    restFetch.mockClear();

    const { POST } = await import("@/app/api/jobs/[id]/takehome/route");
    const response = await POST(
      await buildRequest(`/api/jobs/${streamBody.jobId}/takehome`, {
        userId: SIGNED_IN_A,
        method: "POST",
      }),
      routeParams({ id: streamBody.jobId })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.jobId).toBeTruthy();
    expect(body.status).toBe("queued");
    expectNoExternalQueue();
  });

  it("PATCH retry keeps ready sections and stays queued", async () => {
    const upload = await uploadBook();
    const { POST: create } = await import("@/app/api/jobs/route");
    const created = await create(
      await buildRequest("/api/jobs", {
        userId: SIGNED_IN_A,
        body: {
          mode: "stock",
          jobKind: "takehome",
          pdfStoragePath: upload.body.storagePath,
          bookTitle: "The Quay",
        },
      })
    );
    const jobId = (await created.json()).jobId as string;

    const { execute } = await import("@/lib/turso");
    await execute(
      `UPDATE jobs SET status = 'failed', total_sections = 4,
         next_section_index = 2,
         segments_json = ?,
         error_message = 'Section 2: boom'
       WHERE id = ?`,
      [
        JSON.stringify([
          { index: 0, path: "audiobooks/x/sections/0000.mp3", status: "ready" },
          { index: 1, path: "audiobooks/x/sections/0001.mp3", status: "ready" },
        ]),
        jobId,
      ]
    );
    restFetch.mockClear();

    const { PATCH } = await import("@/app/api/jobs/[id]/route");
    const response = await PATCH(
      await buildRequest(`/api/jobs/${jobId}`, {
        userId: SIGNED_IN_A,
        method: "PATCH",
        body: { action: "retry" },
      }),
      routeParams({ id: jobId })
    );

    expect(response.status).toBe(200);
    expectNoExternalQueue();

    const row = await jobRow(jobId);
    expect(row?.status).toBe("queued");
    expect(row?.next_section_index).toBe(2);
    const segments = JSON.parse(String(row?.segments_json)) as Array<{
      index: number;
    }>;
    expect(segments.map((s) => s.index)).toEqual([0, 1]);
  });

  it("POST /api/jobs takehome without WORKER_URL in production is 503", async () => {
    const upload = await uploadBook();
    delete process.env.WORKER_URL;
    process.env.VERCEL_ENV = "production";
    process.env.TRIGGER_SECRET_KEY = "tr_test_secret";
    process.env.TAKEHOME_TRIGGER_FALLBACK = "1";
    restFetch.mockClear();
    const { POST } = await import("@/app/api/jobs/route");
    const response = await POST(
      await buildRequest("/api/jobs", {
        userId: SIGNED_IN_A,
        body: {
          mode: "stock",
          jobKind: "takehome",
          pdfStoragePath: upload.body.storagePath,
          bookTitle: "The Quay",
        },
      })
    );
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.code).toBe("TAKEHOME_NOT_CONFIGURED");
    expect(String(body.error)).toMatch(/WORKER_URL/);
    expect(String(body.error)).not.toMatch(/TRIGGER/);
    expect(body.error).not.toBe("Internal server error");
    expectNoExternalQueue();

    const { query } = await import("@/lib/turso");
    const jobs = await query<{ id: string }>(
      `SELECT id FROM jobs WHERE job_kind = 'takehome'`
    );
    expect(jobs).toHaveLength(0);
  });

  it("POST /api/jobs takehome hits the VM worker when WORKER_URL is set", async () => {
    const upload = await uploadBook();
    process.env.WORKER_URL = "https://worker.example.com";
    process.env.WORKER_SECRET = "worker-secret";
    restFetch.mockResolvedValue({
      ok: true,
      status: 202,
      statusText: "Accepted",
      text: async () => "",
    });
    restFetch.mockClear();
    const { POST } = await import("@/app/api/jobs/route");
    const response = await POST(
      await buildRequest("/api/jobs", {
        userId: SIGNED_IN_A,
        body: {
          mode: "stock",
          jobKind: "takehome",
          pdfStoragePath: upload.body.storagePath,
          bookTitle: "The Quay",
        },
      })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.status).toBe("queued");
    expectNoExternalQueue();
    await vi.waitFor(() => {
      expect(
        restFetch.mock.calls.some(([url]) =>
          String(url).includes("https://worker.example.com/jobs")
        )
      ).toBe(true);
    });
    const workerCall = restFetch.mock.calls.find(([url]) =>
      String(url).includes("https://worker.example.com/jobs")
    );
    expect(workerCall).toBeTruthy();
    const init = workerCall?.[1] as RequestInit;
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer worker-secret"
    );
    expect(JSON.parse(String(init.body))).toEqual({ jobId: body.jobId });
    const providers = await import("@/lib/tts/providers");
    expect(providers.resolveStockAdapter).not.toHaveBeenCalled();
  });

  it("production with WORKER_URL does not need another secret", async () => {
    const upload = await uploadBook();
    process.env.VERCEL_ENV = "production";
    process.env.WORKER_URL = "https://worker.example.com";
    process.env.WORKER_SECRET = "worker-secret";
    restFetch.mockResolvedValue({
      ok: true,
      status: 202,
      statusText: "Accepted",
      text: async () => "",
    });
    const { POST } = await import("@/app/api/jobs/route");
    const response = await POST(
      await buildRequest("/api/jobs", {
        userId: SIGNED_IN_A,
        body: {
          mode: "stock",
          jobKind: "takehome",
          pdfStoragePath: upload.body.storagePath,
          bookTitle: "The Quay",
        },
      })
    );
    expect(response.status).toBe(200);
    expectNoExternalQueue();
  });

  it("leaves a take-home queued when the worker POST fails", async () => {
    const upload = await uploadBook();
    process.env.WORKER_URL = "https://worker.example.com";
    process.env.WORKER_SECRET = "worker-secret";
    process.env.TAKEHOME_TRIGGER_FALLBACK = "1";
    process.env.TRIGGER_SECRET_KEY = "tr_test_secret";
    restFetch.mockResolvedValue({
      ok: false,
      status: 400,
      statusText: "Bad Request",
      text: async () => "worker down",
    });
    const { POST } = await import("@/app/api/jobs/route");
    const response = await POST(
      await buildRequest("/api/jobs", {
        userId: SIGNED_IN_A,
        body: {
          mode: "stock",
          jobKind: "takehome",
          pdfStoragePath: upload.body.storagePath,
          bookTitle: "The Quay",
        },
      })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.status).toBe("queued");
    expect(body.jobId).toBeTruthy();
    expect(body.error).toBeUndefined();
    expectNoExternalQueue();
    await vi.waitFor(() => {
      expect(
        calledUrls().some((url) => url.includes("https://worker.example.com/jobs"))
      ).toBe(true);
    });

    const row = await jobRow(body.jobId as string);
    expect(row?.status).toBe("queued");
  });
});
