/**
 * POST /api/jobs returns after the insert. The VM wake is started in after()
 * and must still happen, even when that POST is slow.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  SIGNED_IN_A,
  buildRequest,
  jobRow,
  resetDatabase,
  uploadBookViaApi,
} from "@/test/harness";

const restFetch = vi.fn();

beforeEach(async () => {
  vi.clearAllMocks();
  restFetch.mockReset();
  vi.stubGlobal("fetch", restFetch);
  delete process.env.VERCEL_ENV;
  process.env.WORKER_URL = "https://worker.example.com";
  process.env.WORKER_SECRET = "worker-secret";
  process.env.DREW_ENABLED = "1";
  process.env.DREW_URL = "https://drew.example.modal.run";
  process.env.DREW_TOKEN = "drew-token";
  await resetDatabase();
});

describe("POST /api/jobs take-home wake", () => {
  it("returns before a slow worker POST finishes, then still wakes the worker", async () => {
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const upload = await uploadBookViaApi("The lamps were lit along the quay. ".repeat(8), {
      userId: SIGNED_IN_A,
    });
    restFetch.mockImplementation(async (url: unknown) => {
      if (String(url).includes("https://worker.example.com/jobs")) await held;
      return {
        ok: true,
        status: 202,
        statusText: "Accepted",
        text: async () => "",
      };
    });
    const { POST } = await import("@/app/api/jobs/route");
    const started = Date.now();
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
    const elapsed = Date.now() - started;
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.status).toBe("queued");
    expect(elapsed).toBeLessThan(1_500);
    expect((await jobRow(body.jobId))?.status).toBe("queued");
    release?.();
    await vi.waitFor(() => {
      expect(
        restFetch.mock.calls.some(([url]) =>
          String(url).includes("https://worker.example.com/jobs")
        )
      ).toBe(true);
    });
  });
});
