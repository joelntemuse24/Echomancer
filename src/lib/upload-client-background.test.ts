/**
 * A document upload must not hold the next step. The person reaches the voice
 * page while the bytes are still moving, and the book is created as `waiting`
 * against the upload row the presign already wrote.
 *
 * These assert the observable contract:
 * - `background` returns before the PUT and the complete call finish,
 * - the returned path is the one `createJobSchema` accepts,
 * - the default path still waits and still reports a failed read.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { uploadBookFile } from "@/lib/upload-client";
import { createJobSchema } from "@/lib/validation";

function pdfBytes(): Uint8Array {
  const head = new TextEncoder().encode("%PDF-1.7\n");
  const body = new Uint8Array(4096).fill(32);
  const out = new Uint8Array(head.length + body.length);
  out.set(head, 0);
  out.set(body, head.length);
  return out;
}

function bookFile(): File {
  return new File([pdfBytes()], "the-hobbit.pdf", { type: "application/pdf" });
}

const UPLOAD_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const CANONICAL = `pdfs/${UPLOAD_ID}/content.txt`;

/** Presign answers first; every later storage call is the caller's business. */
function stubSwap(complete: () => Response | Promise<Response>) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const href = String(url);
    if (href.endsWith("/api/pdf/upload")) {
      return Response.json({
        uploadId: UPLOAD_ID,
        putUrl: "https://storage.test/put",
        putMethod: "PUT",
        putHeaders: {},
      });
    }
    if (href.startsWith("https://storage.test/")) {
      return new Response(null, { status: 200 });
    }
    // `/api/pdf/upload/<id>` is the complete call.
    return complete();
  }));
}

describe("uploadBookFile background mode", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("returns before the complete call, with the path createJobSchema accepts", async () => {
    const complete = vi.fn(() =>
      Promise.resolve(Response.json({ status: "ready", storagePath: CANONICAL }))
    );
    stubSwap(complete);

    const result = await uploadBookFile(bookFile(), { background: true });

    // The navigation can happen now; the read has not been dispatched yet.
    expect(complete).not.toHaveBeenCalled();
    expect(result.status).toBe("uploading");
    expect(result.uploadId).toBe(UPLOAD_ID);
    expect(() =>
      createJobSchema.parse({
        mode: "stock",
        jobKind: "takehome",
        pdfStoragePath: result.storagePath,
      })
    ).not.toThrow();
  });

  it("still awaits the read and reports a failed extract without background", async () => {
    stubSwap(() =>
      Response.json({
        status: "failed",
        error: "This file took too long to read. Try again.",
        storagePath: CANONICAL,
      })
    );

    await expect(uploadBookFile(bookFile())).rejects.toThrow(
      /took too long to read/
    );
  });

  it("waits for the complete call when background is not asked for", async () => {
    const complete = vi.fn(() =>
      Response.json({ status: "ready", storagePath: CANONICAL, charCount: 1234 })
    );
    stubSwap(complete);

    const result = await uploadBookFile(bookFile());

    expect(complete).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("ready");
    expect(result.charCount).toBe(1234);
  });
});
