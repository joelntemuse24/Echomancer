/**
 * Document upload contract: JSON presign, PUT bytes to storage, extract off
 * the Vercel request body.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_COOKIE } from "@/lib/auth/session";
import {
  USER_A,
  buildRequest,
  resetDatabase,
  routeParams,
  uploadBookViaApi,
} from "@/test/harness";

const BOOK = "The lamps were lit along the quay. ".repeat(40);

beforeEach(async () => {
  vi.restoreAllMocks();
  delete process.env.VERCEL_ENV;
  await resetDatabase();
});

describe("POST /api/pdf/upload (presign)", () => {
  it("mints a session and returns a PUT target without touching the file bytes", async () => {
    const extract = await import("@/lib/text-extraction");
    const spy = vi.spyOn(extract, "extractDocument");

    const { POST } = await import("@/app/api/pdf/upload/route");
    const response = await POST(
      await buildRequest("/api/pdf/upload", {
        userId: null,
        body: {
          fileName: "book.txt",
          contentType: "text/plain",
          byteSize: BOOK.length,
        },
      })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.uploadId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
    expect(body.putUrl).toBe(`/api/pdf/upload/${body.uploadId}/object`);
    expect(body.putHeaders["Content-Type"]).toBe("text/plain");
    expect(body.storagePath).toBe(`pdfs/${body.uploadId}/content.txt`);
    expect(spy).not.toHaveBeenCalled();

    const cookie = response.cookies.get(SESSION_COOKIE);
    expect(cookie?.value).toBeTruthy();
    expect(cookie?.httpOnly).toBe(true);
  });

  it("starts the Kokoro warm on upload without blocking the presign response", async () => {
    process.env.WORKER_URL = "https://worker.example.com";
    process.env.WORKER_SECRET = "worker-secret";
    let releaseFetch: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const restFetch = vi.fn(async () => {
      await gate;
      return new Response("{}", { status: 202 });
    });
    vi.stubGlobal("fetch", restFetch);
    try {
      const { POST } = await import("@/app/api/pdf/upload/route");
      const response = await POST(
        await buildRequest("/api/pdf/upload", {
          userId: USER_A,
          body: { fileName: "book.txt", contentType: "text/plain", byteSize: BOOK.length },
        })
      );
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.uploadId).toBeTruthy();
      // The warm POST started even though this response did not wait for it.
      await vi.waitFor(() => {
        const warmCall = restFetch.mock.calls.find(([url]) =>
          String(url).includes("/kokoro-warm")
        );
        expect(warmCall).toBeTruthy();
        expect(JSON.parse(String(warmCall?.[1]?.body))).toMatchObject({
          userId: USER_A,
        });
      });
      // A stock-only user never starts the OmniVoice GPU from an upload.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(
        restFetch.mock.calls.some(([url]) => String(url).includes("/omnivoice-warm"))
      ).toBe(false);
    } finally {
      releaseFetch?.();
      vi.unstubAllGlobals();
      delete process.env.WORKER_URL;
      delete process.env.WORKER_SECRET;
    }
  });

  it("starts the OmniVoice warm on upload when the user has a clone", async () => {
    const { insertClonedVoice } = await import("@/lib/turso/cloned-voices");
    await insertClonedVoice({
      userId: USER_A,
      fishVoiceId: "omni:clone-1",
      title: "Me",
      state: "ready",
      model: "omnivoice",
    });
    process.env.WORKER_URL = "https://worker.example.com";
    process.env.WORKER_SECRET = "worker-secret";
    const restFetch = vi.fn(async () => new Response("{}", { status: 202 }));
    vi.stubGlobal("fetch", restFetch);
    try {
      const { POST } = await import("@/app/api/pdf/upload/route");
      const response = await POST(
        await buildRequest("/api/pdf/upload", {
          userId: USER_A,
          body: { fileName: "book.txt", contentType: "text/plain", byteSize: BOOK.length },
        })
      );
      expect(response.status).toBe(200);
      await vi.waitFor(() => {
        expect(
          restFetch.mock.calls.some(([url]) => String(url).includes("/kokoro-warm"))
        ).toBe(true);
        expect(
          restFetch.mock.calls.some(([url]) => String(url).includes("/omnivoice-warm"))
        ).toBe(true);
      });
    } finally {
      vi.unstubAllGlobals();
      delete process.env.WORKER_URL;
      delete process.env.WORKER_SECRET;
    }
  });

  it("rejects multipart bodies so the file cannot enter the function payload", async () => {
    const { POST } = await import("@/app/api/pdf/upload/route");
    const formData = new FormData();
    formData.append(
      "file",
      new File([BOOK], "book.txt", { type: "text/plain" }),
      "book.txt"
    );
    const response = await POST(
      await buildRequest("/api/pdf/upload", {
        method: "POST",
        formData,
        userId: USER_A,
      })
    );
    const body = await response.json();
    expect(response.status).toBe(400);
    expect(body.code).toBe("USE_PRESIGN");
  });

  it("rejects a declared size over the product ceiling", async () => {
    const previous = process.env.MAX_UPLOAD_MB;
    process.env.MAX_UPLOAD_MB = "0.001";
    try {
      const { POST } = await import("@/app/api/pdf/upload/route");
      const response = await POST(
        await buildRequest("/api/pdf/upload", {
          userId: USER_A,
          body: {
            fileName: "book.txt",
            contentType: "text/plain",
            byteSize: 2000,
          },
        })
      );
      expect(response.status).toBe(413);
      expect((await response.json()).code).toBe("FILE_TOO_LARGE");
    } finally {
      if (previous === undefined) delete process.env.MAX_UPLOAD_MB;
      else process.env.MAX_UPLOAD_MB = previous;
    }
  });

  it("presigns a small PDF with charset MIME and does not require a unique extension", async () => {
    const { POST } = await import("@/app/api/pdf/upload/route");
    const response = await POST(
      await buildRequest("/api/pdf/upload", {
        userId: USER_A,
        body: {
          fileName: "Sample 2 chapters.pdf",
          contentType: "application/pdf; charset=binary",
          byteSize: 4096,
        },
      })
    );
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.putHeaders["Content-Type"]).toBe("application/pdf");
    expect(body.sourcePath).toMatch(/source\.pdf$/);
  });

  it("presigns an octet-stream file so extract can sniff PDF magic", async () => {
    const { POST } = await import("@/app/api/pdf/upload/route");
    const response = await POST(
      await buildRequest("/api/pdf/upload", {
        userId: USER_A,
        body: {
          fileName: "My book",
          contentType: "application/octet-stream",
          byteSize: 4096,
        },
      })
    );
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.sourcePath).toMatch(/source\.bin$/);
  });

  it("rejects a Google Doc with the export-first message, not the extension list", async () => {
    const { POST } = await import("@/app/api/pdf/upload/route");
    const response = await POST(
      await buildRequest("/api/pdf/upload", {
        userId: USER_A,
        body: {
          fileName: "My novel",
          contentType: "application/vnd.google-apps.document",
          byteSize: 4096,
        },
      })
    );
    const body = await response.json();
    expect(response.status).toBe(400);
    expect(body.code).toBe("GOOGLE_DOCS");
    expect(body.error).toMatch(/download it as DOCX or PDF/i);
  });

  it("rejects a .gdoc shortcut name even with an octet-stream MIME", async () => {
    const { POST } = await import("@/app/api/pdf/upload/route");
    const response = await POST(
      await buildRequest("/api/pdf/upload", {
        userId: USER_A,
        body: {
          fileName: "My novel.gdoc",
          contentType: "application/octet-stream",
          byteSize: 240,
        },
      })
    );
    const body = await response.json();
    expect(response.status).toBe(400);
    expect(body.code).toBe("GOOGLE_DOCS");
  });
});

describe("PUT + complete + extract", () => {
  it("extracts from stored bytes and records ownership", async () => {
    const { response, body } = await uploadBookViaApi(BOOK, { userId: USER_A });
    expect(response.status).toBe(200);
    expect(body.status).toBe("ready");
    expect(body.storagePath).toMatch(/^pdfs\/[0-9a-f-]{36}\/content\.txt$/);
    expect(body.charCount).toBeGreaterThan(50);

    const { downloadFile } = await import("@/lib/storage");
    const stored = await downloadFile(body.storagePath as string);
    expect(stored.toString("utf-8")).toContain("lamps were lit");
  });

  it("writes speakable content.txt so emails never reach Fish", async () => {
    const page = [
      "Attention Is All You Need",
      "Ashish Vaswani∗",
      "Google Brain",
      "avaswani@google.com",
      "31st Conference on Neural Information Processing Systems (NIPS 2017), Long Beach, CA, USA.",
      "Abstract",
      "The dominant sequence transduction models are based on complex recurrent or convolutional neural networks that include an encoder and a decoder. We propose a new simple network architecture, the Transformer, based solely on attention mechanisms, dispensing with recurrence and convolutions entirely.",
    ].join("\n\n");
    const { response, body } = await uploadBookViaApi(page, { userId: USER_A });
    expect(response.status).toBe(200);
    const { downloadFile } = await import("@/lib/storage");
    const stored = (await downloadFile(body.storagePath as string)).toString(
      "utf-8"
    );
    expect(stored).toContain("dominant sequence transduction");
    expect(stored).not.toMatch(/@/);
    expect(stored).not.toMatch(/google\.com/i);
    expect(stored).not.toMatch(/31st Conference/i);
    expect(body.charCount).toBe(stored.length);
  });

  it("rejects a document with too little extractable text after the PUT", async () => {
    const { response, body } = await uploadBookViaApi("hi", { userId: USER_A });
    expect(response.status).toBe(400);
    expect(body.status === "failed" || body.code === "EXTRACTION_FAILED").toBe(
      true
    );
  });

  it("complete extracts in-process when no extract worker is set", async () => {
    delete process.env.EXTRACT_WORKER_URL;
    const extract = await import("@/lib/text-extraction");
    const spy = vi.spyOn(extract, "extractDocument");

    const { POST: presign } = await import("@/app/api/pdf/upload/route");
    const bytes = Buffer.from(BOOK, "utf-8");
    const presignRes = await presign(
      await buildRequest("/api/pdf/upload", {
        userId: USER_A,
        body: {
          fileName: "book.txt",
          contentType: "text/plain",
          byteSize: bytes.length,
        },
      })
    );
    const presignBody = await presignRes.json();
    expect(presignRes.status).toBe(200);

    const { PUT } = await import("@/app/api/pdf/upload/[id]/object/route");
    const putRes = await PUT(
      await buildRequest(presignBody.putUrl, {
        method: "PUT",
        userId: USER_A,
        headers: presignBody.putHeaders,
        rawBody: bytes,
      }),
      routeParams({ id: presignBody.uploadId })
    );
    expect(putRes.status).toBe(200);
    expect(spy).not.toHaveBeenCalled();

    const { POST: complete } = await import(
      "@/app/api/pdf/upload/[id]/route"
    );
    const completeRes = await complete(
      await buildRequest(`/api/pdf/upload/${presignBody.uploadId}`, {
        userId: USER_A,
        body: {},
      }),
      routeParams({ id: presignBody.uploadId })
    );
    const completeBody = await completeRes.json();
    expect(completeRes.status).toBe(200);
    expect(completeBody.status).toBe("ready");
    expect(spy).toHaveBeenCalled();
  });

  it("returns heading chapters on the upload GET and stores chapters.json", async () => {
    const text = [
      "Foreword",
      "The lamps were lit along the quay and the tide was turning before midnight.",
      "Chapter One",
      "Night settled over the harbour and the boats were still for a long while.",
      "Coda",
      "The notes were brief and the harbour was quiet again by morning.",
    ].join("\n\n");
    const { response, uploadId } = await uploadBookViaApi(text, {
      userId: USER_A,
      fileName: "harbour.txt",
    });
    expect(response.status).toBe(200);
    expect(uploadId).toBeTruthy();

    const { GET } = await import("@/app/api/pdf/upload/[id]/route");
    const statusRes = await GET(
      await buildRequest(`/api/pdf/upload/${uploadId}`, { userId: USER_A }),
      routeParams({ id: uploadId! })
    );
    const status = await statusRes.json();
    expect(statusRes.status).toBe(200);
    expect(status.chapterSource).toBe("heading-lines");
    expect(status.chapters.map((chapter: { title: string }) => chapter.title)).toEqual([
      "Foreword",
      "Chapter One",
      "Coda",
    ]);

    const { downloadFile } = await import("@/lib/storage");
    const stored = JSON.parse(
      (await downloadFile(`pdfs/${uploadId}/chapters.json`)).toString("utf-8")
    ) as { source: string; chapters: { title: string; charStart: number }[] };
    expect(stored.source).toBe("heading-lines");
    expect(stored.chapters.map((chapter) => chapter.title)).toEqual([
      "Foreword",
      "Chapter One",
      "Coda",
    ]);
    const content = (
      await downloadFile(`pdfs/${uploadId}/content.txt`)
    ).toString("utf-8");
    expect(content.slice(stored.chapters[1]!.charStart)).toMatch(/^Chapter One/);
  });

  it("persists the extractor's own outline next to chapters.json", async () => {
    const text = [
      "Foreword",
      "The lamps were lit along the quay and the tide was turning before midnight.",
      "Chapter One",
      "Night settled over the harbour and the boats were still for a long while.",
    ].join("\n\n");
    const { response, uploadId } = await uploadBookViaApi(text, {
      userId: USER_A,
      fileName: "harbour.txt",
    });
    expect(response.status).toBe(200);

    const { downloadFile } = await import("@/lib/storage");
    const { parseOutline, OUTLINE_JSON_NAME } = await import(
      "@/lib/uploads/outline-store"
    );
    const raw = (
      await downloadFile(`pdfs/${uploadId}/${OUTLINE_JSON_NAME}`)
    ).toString("utf-8");
    const hint = parseOutline(raw);
    // The extractor's own outline survives extraction; before this it was
    // discarded, so a later re-align had to re-parse the source.
    expect(hint).not.toBeNull();
    expect(hint!.source).toBe("heading-lines");
  });

  it("stays ready when outline.json cannot be stored", async () => {
    const storage = await import("@/lib/storage");
    const original = storage.uploadFile;
    const spy = vi
      .spyOn(storage, "uploadFile")
      .mockImplementation(async (dir, filename, ...rest) => {
        if (filename === "outline.json") throw new Error("no outline today");
        return original(dir, filename, ...rest);
      });
    try {
      const { response } = await uploadBookViaApi(BOOK, { userId: USER_A });
      expect(response.status).toBe(200);
    } finally {
      spy.mockRestore();
    }
  });

  it("stays ready when chapters.json cannot be stored", async () => {
    const storage = await import("@/lib/storage");
    const realUpload = storage.uploadFile.bind(storage);
    vi.spyOn(storage, "uploadFile").mockImplementation(
      async (directory, filename, data, contentType) => {
        if (filename === "chapters.json") {
          throw new Error("chapters put failed");
        }
        return realUpload(directory, filename, data, contentType);
      }
    );

    const { response, body, uploadId } = await uploadBookViaApi(BOOK, {
      userId: USER_A,
    });
    expect(response.status).toBe(200);
    expect(body.status).toBe("ready");
    const stored = await storage.downloadFile(body.storagePath);
    expect(stored.toString("utf-8")).toContain("lamps were lit");
    await expect(
      storage.downloadFile(`pdfs/${uploadId}/chapters.json`)
    ).rejects.toThrow();

    const { GET } = await import("@/app/api/pdf/upload/[id]/route");
    const statusRes = await GET(
      await buildRequest(`/api/pdf/upload/${uploadId}`, { userId: USER_A }),
      routeParams({ id: uploadId! })
    );
    const status = await statusRes.json();
    expect(status.status).toBe("ready");
    expect(status.chapters).toBeUndefined();
  });
});
