/**
 * Cross-session access must be impossible on every route that touches a job.
 *
 * These tests exist because the previous API had no notion of an owner at all:
 * any visitor holding a job id could list, stream, download or delete any other
 * visitor's audiobook. Each case below fails loudly if that regresses.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  UPLOAD_ID_A,
  SIGNED_IN_A,
  SIGNED_IN_B,
  USER_A,
  USER_B,
  buildRequest,
  fakeMp3,
  jobRow,
  resetDatabase,
  routeParams,
  seedJob,
  seedUpload,
} from "@/test/harness";
import { execute } from "@/lib/turso";

const JOB_A = "aaaaaaaa-0000-4000-8000-000000000001";

async function seedOwnedJob(
  overrides: Partial<Parameters<typeof seedJob>[0]> = {}
) {
  const pdfPath = await seedUpload({
    id: UPLOAD_ID_A,
    userId: USER_A,
    text: "Chapter one. ".repeat(40),
  });
  await seedJob({
    id: JOB_A,
    userId: USER_A,
    pdfStoragePath: pdfPath,
    ...overrides,
  });
  return pdfPath;
}

beforeEach(async () => {
  vi.restoreAllMocks();
  await resetDatabase();
});

describe("GET /api/jobs (library list)", () => {
  it("only returns jobs belonging to the caller", async () => {
    const { GET } = await import("@/app/api/jobs/route");
    await seedOwnedJob();

    const mine = await GET(await buildRequest("/api/jobs", { userId: USER_A }));
    expect(mine.status).toBe(200);
    expect((await mine.json()).jobs).toHaveLength(1);

    const theirs = await GET(
      await buildRequest("/api/jobs", { userId: USER_B })
    );
    expect(theirs.status).toBe(200);
    expect((await theirs.json()).jobs).toHaveLength(0);
  });

  it("returns an empty library rather than an error without a session", async () => {
    const { GET } = await import("@/app/api/jobs/route");
    await seedOwnedJob();

    const response = await GET(await buildRequest("/api/jobs"));
    expect(response.status).toBe(200);
    expect((await response.json()).jobs).toEqual([]);
  });
});

describe("GET /api/jobs/[id] (detail)", () => {
  it("serves the owner", async () => {
    const { GET } = await import("@/app/api/jobs/[id]/route");
    await seedOwnedJob();

    const response = await GET(
      await buildRequest(`/api/jobs/${JOB_A}`, { userId: USER_A }),
      routeParams({ id: JOB_A })
    );
    expect(response.status).toBe(200);
    expect((await response.json()).job.id).toBe(JOB_A);
  });

  it("hides the job from another session behind a 404", async () => {
    const { GET } = await import("@/app/api/jobs/[id]/route");
    await seedOwnedJob();

    const response = await GET(
      await buildRequest(`/api/jobs/${JOB_A}`, { userId: USER_B }),
      routeParams({ id: JOB_A })
    );
    expect(response.status).toBe(404);
  });

  it("requires a session at all", async () => {
    const { GET } = await import("@/app/api/jobs/[id]/route");
    await seedOwnedJob();

    const response = await GET(
      await buildRequest(`/api/jobs/${JOB_A}`),
      routeParams({ id: JOB_A })
    );
    expect(response.status).toBe(401);
  });

  it("rejects a forged session cookie", async () => {
    const { GET } = await import("@/app/api/jobs/[id]/route");
    await seedOwnedJob();

    const response = await GET(
      await buildRequest(`/api/jobs/${JOB_A}`, {
        headers: { cookie: `ec_session=v1.${USER_A}.1700000000.notasignature` },
      }),
      routeParams({ id: JOB_A })
    );
    expect(response.status).toBe(401);
  });

  it("rejects a spoofed session header", async () => {
    const { GET } = await import("@/app/api/jobs/[id]/route");
    await seedOwnedJob();

    const response = await GET(
      await buildRequest(`/api/jobs/${JOB_A}`, {
        headers: { "x-ec-session": `v1.${USER_A}.1700000000.forged` },
      }),
      routeParams({ id: JOB_A })
    );
    expect(response.status).toBe(401);
  });
});

describe("DELETE /api/jobs/[id]", () => {
  it("refuses to delete another session's job", async () => {
    const { DELETE } = await import("@/app/api/jobs/[id]/route");
    await seedOwnedJob();

    const response = await DELETE(
      await buildRequest(`/api/jobs/${JOB_A}`, {
        userId: USER_B,
        method: "DELETE",
      }),
      routeParams({ id: JOB_A })
    );

    expect(response.status).toBe(404);
    expect((await jobRow(JOB_A))?.deleted_at).toBeFalsy();
  });

  it("cancels the in-flight job and clears its lease before deleting", async () => {
    const { DELETE } = await import("@/app/api/jobs/[id]/route");
    await seedOwnedJob({ status: "processing" });
    await execute(
      `UPDATE jobs SET processing_lease_token = 'worker-token',
         lease_expires_at = unixepoch() + 300,
         processing_started_at = unixepoch() WHERE id = ?`,
      [JOB_A]
    );

    const response = await DELETE(
      await buildRequest(`/api/jobs/${JOB_A}`, {
        userId: USER_A,
        method: "DELETE",
      }),
      routeParams({ id: JOB_A })
    );

    expect(response.status).toBe(200);
    const row = await jobRow(JOB_A);
    expect(row?.deleted_at).toBeTruthy();
    expect(row?.status).toBe("cancelled");
    expect(row?.error_message).toBe("Deleted by user");
    expect(row?.processing_lease_token).toBeNull();
    expect(row?.lease_expires_at).toBeNull();
  });
});

describe("PATCH /api/jobs/[id] (retry)", () => {
  it("refuses to requeue another session's job", async () => {
    const { PATCH } = await import("@/app/api/jobs/[id]/route");
    await seedOwnedJob({ status: "failed" });

    const response = await PATCH(
      await buildRequest(`/api/jobs/${JOB_A}`, {
        userId: SIGNED_IN_B,
        method: "PATCH",
        body: { action: "retry" },
      }),
      routeParams({ id: JOB_A })
    );

    expect(response.status).toBe(404);
    expect((await jobRow(JOB_A))?.status).toBe("failed");
  });
});

describe("PATCH /api/jobs/[id] (rename)", () => {
  const rename = async (userId: string, bookTitle: unknown) => {
    const { PATCH } = await import("@/app/api/jobs/[id]/route");
    return PATCH(
      await buildRequest(`/api/jobs/${JOB_A}`, {
        userId,
        method: "PATCH",
        body: { action: "rename", bookTitle },
      }),
      routeParams({ id: JOB_A })
    );
  };

  it("saves a trimmed title for the owner", async () => {
    await seedOwnedJob({ status: "ready" });

    const response = await rename(USER_A, "  My   new title ");

    expect(response.status).toBe(200);
    expect((await response.json()).bookTitle).toBe("My new title");
    const row = await jobRow(JOB_A);
    expect(row?.book_title).toBe("My new title");
    expect(row?.status).toBe("ready");
  });

  it("rejects an empty or overlong title", async () => {
    await seedOwnedJob({ status: "ready" });
    const before = (await jobRow(JOB_A))?.book_title;

    expect((await rename(USER_A, "   ")).status).toBe(400);
    expect((await rename(USER_A, "x".repeat(201))).status).toBe(400);
    expect((await rename(USER_A, 42)).status).toBe(400);
    expect((await jobRow(JOB_A))?.book_title).toBe(before);
  });

  it("refuses to rename another session's job", async () => {
    await seedOwnedJob({ status: "ready" });
    const before = (await jobRow(JOB_A))?.book_title;

    const response = await rename(USER_B, "Hijacked");

    expect(response.status).toBe(404);
    expect((await jobRow(JOB_A))?.book_title).toBe(before);
  });
});

describe("POST /api/jobs/[id]/cancel", () => {
  it("refuses to cancel another session's job", async () => {
    const { POST } = await import("@/app/api/jobs/[id]/cancel/route");
    await seedOwnedJob({ status: "processing" });

    const response = await POST(
      await buildRequest(`/api/jobs/${JOB_A}/cancel`, {
        userId: USER_B,
        method: "POST",
      }),
      routeParams({ id: JOB_A })
    );

    expect(response.status).toBe(404);
    expect((await jobRow(JOB_A))?.status).toBe("processing");
  });

  it("reports a deleted job as missing", async () => {
    const { POST } = await import("@/app/api/jobs/[id]/cancel/route");
    await seedOwnedJob({ status: "processing" });
    await execute(`UPDATE jobs SET deleted_at = unixepoch() WHERE id = ?`, [
      JOB_A,
    ]);

    const response = await POST(
      await buildRequest(`/api/jobs/${JOB_A}/cancel`, {
        userId: USER_A,
        method: "POST",
      }),
      routeParams({ id: JOB_A })
    );

    expect(response.status).toBe(404);
    expect((await jobRow(JOB_A))?.status).toBe("processing");
  });

  it("lets the owner cancel and clears the worker lease", async () => {
    const { POST } = await import("@/app/api/jobs/[id]/cancel/route");
    await seedOwnedJob({ status: "processing" });

    const response = await POST(
      await buildRequest(`/api/jobs/${JOB_A}/cancel`, {
        userId: USER_A,
        method: "POST",
      }),
      routeParams({ id: JOB_A })
    );

    expect(response.status).toBe(200);
    const row = await jobRow(JOB_A);
    expect(row?.status).toBe("cancelled");
    expect(row?.processing_lease_token).toBeNull();
  });
});

describe("GET /api/jobs/[id]/download", () => {
  it("refuses another session", async () => {
    const { GET } = await import("@/app/api/jobs/[id]/download/route");
    const { uploadFile } = await import("@/lib/storage");
    await uploadFile(
      `audiobooks/${JOB_A}`,
      "full.mp3",
      fakeMp3(),
      "audio/mpeg"
    );
    await seedOwnedJob({
      status: "ready",
      audioStoragePath: `audiobooks/${JOB_A}/full.mp3`,
    });

    const response = await GET(
      await buildRequest(`/api/jobs/${JOB_A}/download`, { userId: USER_B }),
      routeParams({ id: JOB_A })
    );
    expect(response.status).toBe(404);
  });

  it("streams a ready full.mp3 as an attachment without redirecting or buffering", async () => {
    const { GET } = await import("@/app/api/jobs/[id]/download/route");
    const storage = await import("@/lib/storage");
    const downloadSpy = vi.spyOn(storage, "downloadFile");
    await storage.uploadFile(
      `audiobooks/${JOB_A}`,
      "full.mp3",
      fakeMp3(4096),
      "audio/mpeg"
    );
    await seedOwnedJob({
      status: "ready",
      audioStoragePath: `audiobooks/${JOB_A}/full.mp3`,
    });

    const response = await GET(
      await buildRequest(`/api/jobs/${JOB_A}/download`, { userId: USER_A }),
      routeParams({ id: JOB_A })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("content-disposition")).toContain("attachment");
    expect(response.headers.get("content-disposition")).toContain("test_book.mp3");
    expect(Number(response.headers.get("content-length"))).toBe(4096);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(fakeMp3(4096));
    // Buffering the object here is what stalled mobile downloads.
    expect(downloadSpy).not.toHaveBeenCalled();
    downloadSpy.mockRestore();
  });
});

describe("GET /api/jobs/[id]/stream", () => {
  it("refuses another session before any synthesis happens", async () => {
    const { GET } = await import("@/app/api/jobs/[id]/stream/route");
    const providers = await import("@/lib/tts/providers");
    const resolve = vi.spyOn(providers, "resolveStockAdapter");

    await seedOwnedJob({ jobKind: "stream" });

    const response = await GET(
      await buildRequest(`/api/jobs/${JOB_A}/stream`, { userId: USER_B }),
      routeParams({ id: JOB_A })
    );

    expect(response.status).toBe(404);
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe("POST /api/jobs/[id]/takehome", () => {
  it("refuses to spawn a full book from another session's stream", async () => {
    const { POST } = await import("@/app/api/jobs/[id]/takehome/route");
    await seedOwnedJob({ jobKind: "stream" });

    const response = await POST(
      await buildRequest(`/api/jobs/${JOB_A}/takehome`, {
        userId: SIGNED_IN_B,
        method: "POST",
      }),
      routeParams({ id: JOB_A })
    );
    expect(response.status).toBe(404);
  });
});

describe("GET /api/storage/[[...path]]", () => {
  it("serves an object to the session that owns the job", async () => {
    const { GET } = await import("@/app/api/storage/[[...path]]/route");
    const { uploadFile } = await import("@/lib/storage");
    await seedOwnedJob();
    await uploadFile(
      `audiobooks/${JOB_A}/sections`,
      "0000.mp3",
      fakeMp3(1024),
      "audio/mpeg"
    );

    const response = await GET(
      await buildRequest(
        `/api/storage/audiobooks/${JOB_A}/sections/0000.mp3`,
        { userId: USER_A }
      ),
      routeParams({ path: ["audiobooks", JOB_A, "sections", "0000.mp3"] })
    );
    expect(response.status).toBe(200);
  });

  it("serves only the requested bytes of a local audiobook", async () => {
    const { GET } = await import("@/app/api/storage/[[...path]]/route");
    const { uploadFile } = await import("@/lib/storage");
    await seedOwnedJob();
    const audio = fakeMp3(4096);
    await uploadFile(
      `audiobooks/${JOB_A}/sections`,
      "0000.mp3",
      audio,
      "audio/mpeg"
    );

    const response = await GET(
      await buildRequest(
        `/api/storage/audiobooks/${JOB_A}/sections/0000.mp3`,
        { userId: USER_A, headers: { range: "bytes=100-149" } }
      ),
      routeParams({ path: ["audiobooks", JOB_A, "sections", "0000.mp3"] })
    );
    expect(response.status).toBe(206);
    expect(response.headers.get("content-length")).toBe("50");
    expect(response.headers.get("content-range")).toBe("bytes 100-149/4096");
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    const body = Buffer.from(await response.arrayBuffer());
    expect(body.equals(audio.subarray(100, 150))).toBe(true);
  });

  it("treats a suffix range as the end of the file", async () => {
    const { GET } = await import("@/app/api/storage/[[...path]]/route");
    const { uploadFile } = await import("@/lib/storage");
    await seedOwnedJob();
    const audio = fakeMp3(4096);
    await uploadFile(
      `audiobooks/${JOB_A}/sections`,
      "0000.mp3",
      audio,
      "audio/mpeg"
    );

    const response = await GET(
      await buildRequest(
        `/api/storage/audiobooks/${JOB_A}/sections/0000.mp3`,
        { userId: USER_A, headers: { range: "bytes=-20" } }
      ),
      routeParams({ path: ["audiobooks", JOB_A, "sections", "0000.mp3"] })
    );
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 4076-4095/4096");
    const body = Buffer.from(await response.arrayBuffer());
    expect(body.equals(audio.subarray(audio.length - 20))).toBe(true);
  });

  it("denies an object owned by another session even with the exact key", async () => {
    const { GET } = await import("@/app/api/storage/[[...path]]/route");
    const { uploadFile } = await import("@/lib/storage");
    await seedOwnedJob();
    await uploadFile(
      `audiobooks/${JOB_A}/sections`,
      "0000.mp3",
      fakeMp3(1024),
      "audio/mpeg"
    );

    const response = await GET(
      await buildRequest(
        `/api/storage/audiobooks/${JOB_A}/sections/0000.mp3`,
        { userId: USER_B }
      ),
      routeParams({ path: ["audiobooks", JOB_A, "sections", "0000.mp3"] })
    );
    expect(response.status).toBe(404);
  });

  it("denies another session's uploaded document text", async () => {
    const { GET } = await import("@/app/api/storage/[[...path]]/route");
    await seedOwnedJob();

    const response = await GET(
      await buildRequest(`/api/storage/pdfs/${UPLOAD_ID_A}/content.txt`, {
        userId: USER_B,
      }),
      routeParams({ path: ["pdfs", UPLOAD_ID_A, "content.txt"] })
    );
    expect(response.status).toBe(404);
  });

  it("requires a session", async () => {
    const { GET } = await import("@/app/api/storage/[[...path]]/route");
    await seedOwnedJob();

    const response = await GET(
      await buildRequest(`/api/storage/pdfs/${UPLOAD_ID_A}/content.txt`),
      routeParams({ path: ["pdfs", UPLOAD_ID_A, "content.txt"] })
    );
    expect(response.status).toBe(404);
  });

  it("still blocks path traversal", async () => {
    const { GET } = await import("@/app/api/storage/[[...path]]/route");
    const response = await GET(
      await buildRequest("/api/storage/audiobooks/..%2Fsecret", {
        userId: USER_A,
      }),
      routeParams({ path: ["audiobooks", "..", "secret"] })
    );
    expect(response.status).toBe(403);
  });
});

describe("POST /api/jobs (create)", () => {
  it("rejects a pdfStoragePath uploaded by someone else", async () => {
    const { POST } = await import("@/app/api/jobs/route");
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: SIGNED_IN_A,
      text: "Someone else's book. ".repeat(20),
    });

    const response = await POST(
      await buildRequest("/api/jobs", {
        userId: SIGNED_IN_B,
        body: {
          mode: "stock",
          jobKind: "takehome",
          pdfStoragePath: pdfPath,
          bookTitle: "Stolen",
        },
      })
    );

    expect(response.status).toBe(404);
    expect((await response.json()).code).toBe("UPLOAD_NOT_FOUND");
  });

  it("rejects a storage path that is not an upload at all", async () => {
    const { POST } = await import("@/app/api/jobs/route");

    const response = await POST(
      await buildRequest("/api/jobs", {
        userId: SIGNED_IN_A,
        body: {
          mode: "stock",
          jobKind: "takehome",
          pdfStoragePath: "audiobooks/someone/full.mp3",
        },
      })
    );

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("Validation failed");
  });

  it("requires a session", async () => {
    const { POST } = await import("@/app/api/jobs/route");
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: SIGNED_IN_A,
      text: "A book. ".repeat(20),
    });

    const response = await POST(
      await buildRequest("/api/jobs", {
        body: { mode: "stock", jobKind: "takehome", pdfStoragePath: pdfPath },
      })
    );
    expect(response.status).toBe(401);
  });

  it("queues a take-home while extract is still running and dedupes a repeat tap", async () => {
    const { POST } = await import("@/app/api/jobs/route");
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: SIGNED_IN_A,
      text: "A book still being read. ".repeat(20),
    });
    await execute(
      `UPDATE uploads SET status = 'extracting', char_count = 0 WHERE id = ?`,
      [UPLOAD_ID_A]
    );

    process.env.DREW_ENABLED = "1";
    process.env.DREW_URL = "https://example.modal.run";
    process.env.DREW_TOKEN = "token";
    const body = {
      mode: "stock",
      jobKind: "takehome",
      pdfStoragePath: pdfPath,
      bookTitle: "Still reading",
    };
    const first = await POST(await buildRequest("/api/jobs", {
      userId: SIGNED_IN_A,
      body,
    }));
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.status).toBe("waiting");
    expect((await jobRow(firstBody.jobId))?.status).toBe("waiting");

    const second = await POST(await buildRequest("/api/jobs", {
      userId: SIGNED_IN_A,
      body,
    }));
    expect(second.status).toBe(200);
    const secondBody = await second.json();
    expect(secondBody.duplicate).toBe(true);
    expect(secondBody.jobId).toBe(firstBody.jobId);

    const { query } = await import("@/lib/turso");
    const rows = await query<{ id: string }>(
      `SELECT id FROM jobs WHERE user_id = ? AND pdf_storage_path = ?`,
      [SIGNED_IN_A, pdfPath]
    );
    expect(rows).toHaveLength(1);
    delete process.env.DREW_ENABLED;
    delete process.env.DREW_URL;
    delete process.env.DREW_TOKEN;
  });

  it("still refuses a stream while extract is running", async () => {
    const { POST } = await import("@/app/api/jobs/route");
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: SIGNED_IN_A,
      text: "A book still being read. ".repeat(20),
    });
    await execute(
      `UPDATE uploads SET status = 'extracting', char_count = 0 WHERE id = ?`,
      [UPLOAD_ID_A]
    );

    const response = await POST(
      await buildRequest("/api/jobs", {
        userId: SIGNED_IN_A,
        body: {
          mode: "stock",
          jobKind: "stream",
          pdfStoragePath: pdfPath,
          bookTitle: "Still reading",
        },
      })
    );
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.code).toBe("TEXT_NOT_READY");
    expect(String(body.error)).toMatch(/still being prepared/i);
  });

  it("rejects an unknown or someone else's clone instead of substituting a stock voice", async () => {
    const { POST } = await import("@/app/api/jobs/route");
    const { query } = await import("@/lib/turso");
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: SIGNED_IN_A,
      text: "A book for a clone. ".repeat(20),
    });
    const cloneRowId = "11111111-1111-4111-8111-111111111111";
    await execute(
      `INSERT INTO cloned_voices (id, user_id, fish_voice_id, title, state, model)
       VALUES (?, ?, ?, ?, 'trained', 's2.1-pro-free')`,
      [cloneRowId, SIGNED_IN_A, "fish-ref", "My clone"]
    );
    const catalogVoiceId = `clone:${cloneRowId}`;

    const owned = await POST(
      await buildRequest("/api/jobs", {
        userId: SIGNED_IN_A,
        body: {
          mode: "stock",
          jobKind: "takehome",
          pdfStoragePath: pdfPath,
          catalogVoiceId,
          voiceName: "My clone",
          bookTitle: "Clone book",
        },
      })
    );
    expect(owned.status).toBe(200);
    const ownedBody = await owned.json();
    const ownedRow = await jobRow(ownedBody.jobId);
    expect(ownedRow?.catalog_voice_id).toBe(catalogVoiceId);
    expect(ownedRow?.tts_provider).toBe("fish");

    const other = await POST(
      await buildRequest("/api/jobs", {
        userId: SIGNED_IN_B,
        body: {
          mode: "stock",
          jobKind: "takehome",
          pdfStoragePath: await seedUpload({
            id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            userId: SIGNED_IN_B,
            text: "Another person's book. ".repeat(20),
          }),
          catalogVoiceId,
          bookTitle: "Not their clone",
        },
      })
    );
    expect(other.status).toBe(404);
    expect((await other.json()).code).toBe("CLONE_NOT_FOUND");

    const missing = await POST(
      await buildRequest("/api/jobs", {
        userId: SIGNED_IN_A,
        body: {
          mode: "stock",
          jobKind: "takehome",
          pdfStoragePath: pdfPath,
          catalogVoiceId: "clone:22222222-2222-4222-8222-222222222222",
          bookTitle: "Deleted clone",
        },
      })
    );
    expect(missing.status).toBe(404);
    expect((await missing.json()).code).toBe("CLONE_NOT_FOUND");

    await execute(
      `UPDATE cloned_voices SET deleted_at = unixepoch() WHERE id = ?`,
      [cloneRowId]
    );
    const deleted = await POST(
      await buildRequest("/api/jobs", {
        userId: SIGNED_IN_A,
        body: {
          mode: "stock",
          jobKind: "takehome",
          pdfStoragePath: pdfPath,
          catalogVoiceId,
          bookTitle: "Deleted clone",
        },
      })
    );
    expect(deleted.status).toBe(404);
    const jobs = await query<{ catalog_voice_id: string; tts_provider: string }>(
      `SELECT catalog_voice_id, tts_provider FROM jobs WHERE user_id = ?`,
      [SIGNED_IN_A]
    );
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.tts_provider).toBe("fish");
    expect(jobs.every((row) => row.tts_provider !== "drew" || row.catalog_voice_id !== catalogVoiceId)).toBe(true);
  });
});

describe("Google sign-in merge (durable user_*)", () => {
  it("lets the signed-in owner through and still 404s another user", async () => {
    const { completeGoogleSignIn } = await import("@/lib/auth/google");
    await seedOwnedJob();

    const { session } = await completeGoogleSignIn({
      googleSub: "118234567890123456789",
      email: "joel@example.com",
      name: "Joel",
      anonUserId: USER_A,
    });

    const { GET } = await import("@/app/api/jobs/[id]/route");
    const mine = await GET(
      await buildRequest(`/api/jobs/${JOB_A}`, { userId: session.userId }),
      routeParams({ id: JOB_A })
    );
    expect(mine.status).toBe(200);

    const theirs = await GET(
      await buildRequest(`/api/jobs/${JOB_A}`, { userId: USER_B }),
      routeParams({ id: JOB_A })
    );
    expect(theirs.status).toBe(404);
  });
});

describe("worker routes", () => {
  it("rejects /process without the internal secret", async () => {
    const { POST } = await import("@/app/api/jobs/[id]/process/route");
    await seedOwnedJob();

    const response = await POST(
      await buildRequest(`/api/jobs/${JOB_A}/process`, {
        userId: USER_A,
        method: "POST",
      }),
      routeParams({ id: JOB_A })
    );
    expect(response.status).toBe(401);
  });

  it("rejects the cron drain without the cron secret", async () => {
    const { GET } = await import("@/app/api/cron/process-jobs/route");
    const response = await GET(
      await buildRequest("/api/cron/process-jobs", { userId: SIGNED_IN_A })
    );
    expect(response.status).toBe(401);
  });

  it("accepts the cron drain with the cron secret", async () => {
    const { GET } = await import("@/app/api/cron/process-jobs/route");
    const response = await GET(
      await buildRequest("/api/cron/process-jobs", {
        headers: { authorization: "Bearer test-cron-secret" },
      })
    );
    expect(response.status).toBe(200);
    expect((await response.json()).ok).toBe(true);
  });
});
