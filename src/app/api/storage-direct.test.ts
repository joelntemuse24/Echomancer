/**
 * With R2 configured, `/api/storage` answers an owner with a 302 to a
 * presigned R2 URL so audio bytes never pass through the function. The
 * ownership check must still run first, and raw PCM keeps the proxy.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  UPLOAD_ID_A,
  USER_A,
  USER_B,
  buildRequest,
  fakeMp3,
  resetDatabase,
  routeParams,
  seedJob,
  seedUpload,
} from "@/test/harness";
import { clearPlaybackTagCache } from "@/lib/storage/playback-tag";
import { buildId3ChapterTag } from "@/lib/tts/id3-chapters";

const directObjectUrl = vi.hoisted(() =>
  vi.fn<(key: string, opts?: { downloadName?: string }) => Promise<string | null>>()
);

vi.mock("@/lib/storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/storage")>()),
  directObjectUrl,
}));

const JOB_A = "aaaaaaaa-0000-4000-8000-0000000000d1";
const SIGNED = "https://acct.r2.cloudflarestorage.com/bucket/key?X-Amz-Signature=abc";

async function seedOwnedJob(overrides: Partial<Parameters<typeof seedJob>[0]> = {}) {
  const pdfPath = await seedUpload({
    id: UPLOAD_ID_A,
    userId: USER_A,
    text: "Chapter one. ".repeat(40),
  });
  await seedJob({ id: JOB_A, userId: USER_A, pdfStoragePath: pdfPath, ...overrides });
  return pdfPath;
}

beforeEach(async () => {
  clearPlaybackTagCache();
  directObjectUrl.mockReset();
  directObjectUrl.mockResolvedValue(SIGNED);
  await resetDatabase();
});

describe("GET /api/storage direct R2", () => {
  it("answers an open-ended range with a finished window instead of the whole file", async () => {
    const { uploadFile } = await import("@/lib/storage");
    const { PLAYBACK_OPEN_RANGE_BYTES } = await import("@/lib/storage/byte-range");
    const total = PLAYBACK_OPEN_RANGE_BYTES + 4096;
    await uploadFile(
      `audiobooks/${JOB_A}`,
      "full.mp3",
      fakeMp3(total),
      "audio/mpeg"
    );
    const { GET } = await import("@/app/api/storage/[[...path]]/route");
    await seedOwnedJob();
    const response = await GET(
      await buildRequest(`/api/storage/audiobooks/${JOB_A}/full.mp3`, {
        userId: USER_A,
        headers: { range: "bytes=0-" },
      }),
      routeParams({ path: ["audiobooks", JOB_A, "full.mp3"] })
    );
    expect(response.status).toBe(206);
    expect(response.headers.get("content-type")).toBe("audio/mpeg");
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(response.headers.get("content-length")).toBe(String(PLAYBACK_OPEN_RANGE_BYTES));
    expect(response.headers.get("content-range")).toBe(
      `bytes 0-${PLAYBACK_OPEN_RANGE_BYTES - 1}/${total}`
    );
    expect(directObjectUrl).not.toHaveBeenCalled();

    directObjectUrl.mockClear();
    const late = await GET(
      await buildRequest(`/api/storage/audiobooks/${JOB_A}/full.mp3`, {
        userId: USER_A,
        headers: { range: "bytes=1000-" },
      }),
      routeParams({ path: ["audiobooks", JOB_A, "full.mp3"] })
    );
    expect(late.status).toBe(206);
    expect(late.headers.get("content-range")).toBe(
      `bytes 1000-${1000 + PLAYBACK_OPEN_RANGE_BYTES - 1}/${total}`
    );
    expect(directObjectUrl).not.toHaveBeenCalled();

    const tail = await GET(
      await buildRequest(`/api/storage/audiobooks/${JOB_A}/full.mp3`, {
        userId: USER_A,
        headers: { range: "bytes=-32" },
      }),
      routeParams({ path: ["audiobooks", JOB_A, "full.mp3"] })
    );
    expect(tail.status).toBe(206);
    expect(tail.headers.get("content-range")).toBe(
      `bytes ${total - 32}-${total - 1}/${total}`
    );
    expect(directObjectUrl).not.toHaveBeenCalled();

    const closed = await GET(
      await buildRequest(`/api/storage/audiobooks/${JOB_A}/full.mp3`, {
        userId: USER_A,
        headers: { range: "bytes=0-99" },
      }),
      routeParams({ path: ["audiobooks", JOB_A, "full.mp3"] })
    );
    expect(closed.status).toBe(206);
    expect(closed.headers.get("content-range")).toBe(`bytes 0-99/${total}`);
    expect(directObjectUrl).not.toHaveBeenCalled();

    const followUp = await GET(
      await buildRequest(`/api/storage/audiobooks/${JOB_A}/full.mp3`, {
        userId: USER_A,
        headers: { range: "bytes=262144-" },
      }),
      routeParams({ path: ["audiobooks", JOB_A, "full.mp3"] })
    );
    expect(followUp.status).toBe(206);
    expect(followUp.headers.get("content-range")).toBe(
      `bytes 262144-${total - 1}/${total}`
    );
    expect(directObjectUrl).not.toHaveBeenCalled();
  });

  it("hides a leading chapter tag from playback ranges and leaves the object in place", async () => {
    const { uploadFile, downloadFile } = await import("@/lib/storage");
    const tag = buildId3ChapterTag([{ title: "Chapter", startMs: 0, endMs: 1000 }]);
    const audio = Buffer.concat([
      Buffer.from([0xff, 0xfb, 0x90, 0xc4]),
      Buffer.alloc(80, 0x44),
    ]);
    const file = Buffer.concat([tag, audio]);
    await uploadFile(`audiobooks/${JOB_A}`, "full.mp3", file, "audio/mpeg");
    const { GET } = await import("@/app/api/storage/[[...path]]/route");
    await seedOwnedJob();
    const start = await GET(
      await buildRequest(`/api/storage/audiobooks/${JOB_A}/full.mp3`, {
        userId: USER_A,
        headers: { range: "bytes=0-3" },
      }),
      routeParams({ path: ["audiobooks", JOB_A, "full.mp3"] })
    );
    expect(start.status).toBe(206);
    expect(start.headers.get("content-range")).toBe(`bytes 0-3/${audio.length}`);
    expect(Buffer.from(await start.arrayBuffer())).toEqual(audio.subarray(0, 4));

    const tail = await GET(
      await buildRequest(`/api/storage/audiobooks/${JOB_A}/full.mp3`, {
        userId: USER_A,
        headers: { range: "bytes=-4" },
      }),
      routeParams({ path: ["audiobooks", JOB_A, "full.mp3"] })
    );
    expect(tail.status).toBe(206);
    expect(tail.headers.get("content-range")).toBe(
      `bytes ${audio.length - 4}-${audio.length - 1}/${audio.length}`
    );
    expect(Buffer.from(await tail.arrayBuffer())).toEqual(audio.subarray(audio.length - 4));
    expect(await downloadFile(`audiobooks/${JOB_A}/full.mp3`)).toEqual(file);
    expect(directObjectUrl).not.toHaveBeenCalled();
  });

  it("serves the live playlist and its segments from this origin", async () => {
    const { uploadFile } = await import("@/lib/storage");
    const { hlsEventPlaylist } = await import("@/lib/player/live-playlist");
    const playlist = hlsEventPlaylist([{ uri: "live/0000.mp3", seconds: 1 }], 4, false);
    await uploadFile(
      `audiobooks/${JOB_A}`,
      "live.m3u8",
      Buffer.from(playlist),
      "application/vnd.apple.mpegurl"
    );
    await uploadFile(`audiobooks/${JOB_A}/live`, "0000.mp3", fakeMp3(32), "audio/mpeg");
    const { GET } = await import("@/app/api/storage/[[...path]]/route");
    await seedOwnedJob();
    const response = await GET(
      await buildRequest(`/api/storage/audiobooks/${JOB_A}/live.m3u8`, { userId: USER_A }),
      routeParams({ path: ["audiobooks", JOB_A, "live.m3u8"] })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/vnd.apple.mpegurl");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("cdn-cache-control")).toBe("no-store");
    expect(response.headers.get("vercel-cdn-cache-control")).toBe("no-store");
    const text = await response.text();
    expect(text).toContain("#EXTM3U");
    expect(text).toContain("live/0000.mp3");
    expect(directObjectUrl).not.toHaveBeenCalled();

    const segment = await GET(
      await buildRequest(`/api/storage/audiobooks/${JOB_A}/live/0000.mp3`, { userId: USER_A }),
      routeParams({ path: ["audiobooks", JOB_A, "live", "0000.mp3"] })
    );
    expect(segment.status).toBe(200);
    expect(segment.headers.get("content-type")).toBe("audio/mpeg");
    expect(segment.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(directObjectUrl).not.toHaveBeenCalled();
  });

  it("serves a whole live segment, and an exact range as a 206", async () => {
    const { uploadFile } = await import("@/lib/storage");
    const { PLAYBACK_OPEN_RANGE_BYTES } = await import("@/lib/storage/byte-range");
    const body = fakeMp3(PLAYBACK_OPEN_RANGE_BYTES + 100);
    await uploadFile(`audiobooks/${JOB_A}/live`, "0001.mp3", body, "audio/mpeg");
    const { GET } = await import("@/app/api/storage/[[...path]]/route");
    await seedOwnedJob();
    const open = await GET(
      await buildRequest(`/api/storage/audiobooks/${JOB_A}/live/0001.mp3`, {
        userId: USER_A,
        headers: { range: "bytes=0-" },
      }),
      routeParams({ path: ["audiobooks", JOB_A, "live", "0001.mp3"] })
    );
    expect(open.status).toBe(206);
    expect(Number(open.headers.get("content-length"))).toBe(body.length);
    expect(directObjectUrl).not.toHaveBeenCalled();

    const exact = await GET(
      await buildRequest(`/api/storage/audiobooks/${JOB_A}/live/0001.mp3`, {
        userId: USER_A,
        headers: { range: "bytes=0-99" },
      }),
      routeParams({ path: ["audiobooks", JOB_A, "live", "0001.mp3"] })
    );
    expect(exact.status).toBe(206);
    expect(Number(exact.headers.get("content-length"))).toBe(100);
    expect(exact.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  });

  it("redirects a request with no range to R2", async () => {
    const { GET } = await import("@/app/api/storage/[[...path]]/route");
    await seedOwnedJob();
    const response = await GET(
      await buildRequest(`/api/storage/audiobooks/${JOB_A}/full.mp3`, {
        userId: USER_A,
      }),
      routeParams({ path: ["audiobooks", JOB_A, "full.mp3"] })
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(SIGNED);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("vary")).toBe("Range");
    expect(directObjectUrl).toHaveBeenCalledWith(`audiobooks/${JOB_A}/full.mp3`, {
      downloadName: undefined,
    });
  });

  it("does not presign for someone else's job", async () => {
    const { GET } = await import("@/app/api/storage/[[...path]]/route");
    await seedOwnedJob();
    const response = await GET(
      await buildRequest(`/api/storage/audiobooks/${JOB_A}/full.mp3`, { userId: USER_B }),
      routeParams({ path: ["audiobooks", JOB_A, "full.mp3"] })
    );
    expect(response.status).toBe(404);
    expect(directObjectUrl).not.toHaveBeenCalled();
  });

  it("does not presign without a session", async () => {
    const { GET } = await import("@/app/api/storage/[[...path]]/route");
    await seedOwnedJob();
    const response = await GET(
      await buildRequest(`/api/storage/audiobooks/${JOB_A}/full.mp3`),
      routeParams({ path: ["audiobooks", JOB_A, "full.mp3"] })
    );
    expect(response.status).toBe(404);
    expect(directObjectUrl).not.toHaveBeenCalled();
  });

  it("passes a sanitized download name", async () => {
    const { GET } = await import("@/app/api/storage/[[...path]]/route");
    await seedOwnedJob();
    const response = await GET(
      await buildRequest(
        `/api/storage/audiobooks/${JOB_A}/full.mp3?download=${encodeURIComponent('my "book".mp3')}`,
        { userId: USER_A }
      ),
      routeParams({ path: ["audiobooks", JOB_A, "full.mp3"] })
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("cache-control")).toBe("private, max-age=3600");
    expect(directObjectUrl).toHaveBeenCalledWith(`audiobooks/${JOB_A}/full.mp3`, {
      downloadName: "my _book_.mp3",
    });
  });

  it("keeps raw PCM on the proxy (it needs a WAV header)", async () => {
    const { GET } = await import("@/app/api/storage/[[...path]]/route");
    const { uploadFile } = await import("@/lib/storage");
    await seedOwnedJob();
    await uploadFile(`audiobooks/${JOB_A}/sections`, "0000.pcm", Buffer.alloc(2048, 1), "audio/L16");
    const response = await GET(
      await buildRequest(`/api/storage/audiobooks/${JOB_A}/sections/0000.pcm`, { userId: USER_A }),
      routeParams({ path: ["audiobooks", JOB_A, "sections", "0000.pcm"] })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("audio/wav");
    expect(directObjectUrl).not.toHaveBeenCalled();
  });

  it("falls back to proxying when presigning is off or fails", async () => {
    const { GET } = await import("@/app/api/storage/[[...path]]/route");
    const { uploadFile } = await import("@/lib/storage");
    await seedOwnedJob();
    await uploadFile(`audiobooks/${JOB_A}/sections`, "0000.mp3", fakeMp3(512), "audio/mpeg");
    for (const behaviour of ["null", "throw"] as const) {
      directObjectUrl.mockReset();
      if (behaviour === "null") directObjectUrl.mockResolvedValue(null);
      else directObjectUrl.mockRejectedValue(new Error("no creds"));
      const response = await GET(
        await buildRequest(`/api/storage/audiobooks/${JOB_A}/sections/0000.mp3`, { userId: USER_A }),
        routeParams({ path: ["audiobooks", JOB_A, "sections", "0000.mp3"] })
      );
      expect(response.status).toBe(200);
      expect(Buffer.from(await response.arrayBuffer()).length).toBe(512);
    }
  });
});

describe("GET /api/jobs download_url", () => {
  it("adds a direct attachment link only for a ready full-file book", async () => {
    const { GET } = await import("@/app/api/jobs/[id]/route");
    await seedOwnedJob({
      status: "ready",
      audioStoragePath: `audiobooks/${JOB_A}/full.mp3`,
    });
    const response = await GET(
      await buildRequest(`/api/jobs/${JOB_A}`, { userId: USER_A }),
      routeParams({ id: JOB_A })
    );
    expect(response.status).toBe(200);
    const { job } = await response.json();
    expect(job.download_url).toBe(SIGNED);
    expect(directObjectUrl).toHaveBeenCalledWith(`audiobooks/${JOB_A}/full.mp3`, {
      downloadName: "test_book.mp3",
    });
  });
});

describe("GET /api/jobs download_url (not ready)", () => {
  it("leaves a generating book on the download route", async () => {
    const { GET } = await import("@/app/api/jobs/[id]/route");
    await seedOwnedJob({ status: "processing", audioStoragePath: null });
    const response = await GET(
      await buildRequest(`/api/jobs/${JOB_A}`, { userId: USER_A }),
      routeParams({ id: JOB_A })
    );
    const { job } = await response.json();
    expect(job.download_url).toBeUndefined();
    expect(directObjectUrl).not.toHaveBeenCalled();
  });
});
