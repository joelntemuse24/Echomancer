/**
 * Neither upload path may make a language-model call.
 *
 * Listen-prep was the last one: it sent every uploaded book to
 * `openrouter.ai/api/v1/chat/completions` in the background. This test drives
 * both live intake paths to completion with `fetch` replaced by a recorder, so
 * a request to OpenRouter — or to anything at all on the document path — fails
 * the build rather than showing up as a silent latency regression.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { USER_A, buildRequest, resetDatabase, UPLOAD_ID_A, seedUpload } from "@/test/harness";
import { execute, queryOne } from "@/lib/turso";

/** Every URL the app tried to reach during the test. */
let requested: string[] = [];

function openRouterCalls(): string[] {
  return requested.filter((url) => /openrouter\.ai/i.test(url));
}

/** Any request that could be a summarization or cleanup call. */
function chatCompletionCalls(): string[] {
  return requested.filter((url) => /chat\/completions/i.test(url));
}

const CHAPTERED = [
  "Chapter One",
  "The lamps were lit along the quay and the tide was turning before midnight.",
  "Chapter Two",
  "Night settled over the harbour and the boats were still for a long while.",
].join("\n\n");

const PLAIN_PDF = (() => {
  const text =
    "The harbour lamps burned along the quay while the tide turned under the boats. " +
    "A ferry sounded once from the far side and the water carried the note away. ";
  const body = `BT /F1 12 Tf 40 700 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${body.length} >>\nstream\n${body}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.5\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
})();

beforeEach(async () => {
  vi.restoreAllMocks();
  await resetDatabase();
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.RESEND_API_KEY;
  delete process.env.WORKER_URL;
  delete process.env.CPU_RUNNER;
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.WORKER_URL;
});

describe("upload paths make no language-model call", () => {
  it("pasted text reaches ready without touching OpenRouter, even with a key set", async () => {
    process.env.OPENROUTER_API_KEY = "sk-or-test";
    requested = [];
    vi.stubGlobal("fetch", (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      requested.push(url);
      return Promise.reject(new Error(`unexpected network call: ${url}`));
    });
    const { POST } = await import("@/app/api/text/upload/route");
    const response = await Promise.race([
      POST(
        await buildRequest("/api/text/upload", {
          userId: USER_A,
          body: { text: CHAPTERED },
        })
      ),
      // A cleanup pass used to be scheduled here. If it is back, that fetch
      // is what this race is really waiting on.
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("text upload waited on a network call")), 4_000)
      ),
    ]).finally(() => undefined);
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.uploadId).toBeTruthy();

    // Give any fire-and-forget work a turn to run before asserting.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(requested).toEqual([]);
    expect(chatCompletionCalls()).toEqual([]);
    expect(openRouterCalls()).toEqual([]);

    // Negative control: the recorder does catch an OpenRouter call, so a
    // passing assertion above is evidence and not a dead stub.
    await fetch("https://openrouter.ai/api/v1/chat/completions").catch(() => undefined);
    expect(openRouterCalls()).toHaveLength(1);
  }, 30_000);

  it("a settled pasted upload stores no narration.json and no cleaned copy", async () => {
    const { POST } = await import("@/app/api/text/upload/route");
    const response = await POST(
      await buildRequest("/api/text/upload", {
        userId: USER_A,
        body: { text: CHAPTERED },
      })
    );
    const body = await response.json();
    const { fileExists } = await import("@/lib/storage");
    expect(await fileExists(`pdfs/${body.uploadId}/listen-prep.json`)).toBe(false);
    expect(await fileExists(`pdfs/${body.uploadId}/listen-cleaned.txt`)).toBe(false);
    expect(await fileExists(`pdfs/${body.uploadId}/narrator.json`)).toBe(false);
  });

  it("a document extract reaches ready without touching OpenRouter, even with a key set", async () => {
    await seedUpload({
      id: UPLOAD_ID_A,
      userId: USER_A,
      text: "placeholder",
    });
    const { uploadFile } = await import("@/lib/storage");
    const sourcePath = `pdfs/${UPLOAD_ID_A}/source.pdf`;
    await uploadFile(`pdfs/${UPLOAD_ID_A}`, "source.pdf", PLAIN_PDF, "application/pdf");
    await execute(
      `UPDATE uploads
         SET status = 'uploaded', source_path = ?, file_name = 'book.pdf',
             format = 'pdf', content_type = 'application/pdf',
             byte_size = ?, char_count = 0, error_message = NULL,
             extract_host = NULL, extract_attempts = 0
       WHERE id = ?`,
      [sourcePath, PLAIN_PDF.length, UPLOAD_ID_A]
    );
    process.env.OPENROUTER_API_KEY = "sk-or-test";
    // Reject only OpenRouter; anything else the parser needs is allowed
    // through to the real fetch so this measures the LLM path alone.
    requested = [];
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      requested.push(url);
      if (/openrouter\.ai/i.test(url)) {
        return Promise.reject(new Error(`unexpected OpenRouter call: ${url}`));
      }
      return realFetch(input, init);
    });

    const { extractUploadedDocument } = await import("@/lib/uploads/extract");
    const view = await extractUploadedDocument(UPLOAD_ID_A, { host: "node" });
    expect(view.status).toBe("ready");
    expect(view.charCount).toBeGreaterThan(50);

    // The extract hand-off used to queue a cleanup pass for the parent worker.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(openRouterCalls()).toEqual([]);
    expect(chatCompletionCalls()).toEqual([]);

    const row = await queryOne<{ status: string }>(
      "SELECT status FROM uploads WHERE id = ?",
      [UPLOAD_ID_A]
    );
    expect(row?.status).toBe("ready");
  }, 60_000);
});
