import { afterEach, describe, expect, it, vi } from "vitest";
import { uploadFile } from "@/lib/storage";
import {
  buildStudioExportOnHost,
  remasterStudioSectionsOnHost,
  studioFfmpegRunsHere,
} from "@/lib/tts/studio-audio-dispatch";

describe("studio ffmpeg dispatch", () => {
  afterEach(() => {
    delete process.env.VERCEL;
    delete process.env.WORKER;
    delete process.env.WORKER_URL;
    delete process.env.WORKER_SECRET;
    vi.unstubAllGlobals();
  });

  it("runs locally unless this process is a Vercel function", () => {
    expect(studioFfmpegRunsHere({ WORKER: "1", VERCEL: "1" })).toBe(true);
    expect(studioFfmpegRunsHere({ VERCEL: "1" })).toBe(false);
    expect(studioFfmpegRunsHere({})).toBe(true);
  });

  it("posts remaster work to the take-home worker from Vercel", async () => {
    process.env.VERCEL = "1";
    process.env.WORKER_URL = "https://worker.example";
    process.env.WORKER_SECRET = "sek";
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, wrote: 2 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    const wrote = await remasterStudioSectionsOnHost("book-1", [0, 2]);
    expect(wrote).toBe(2);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://worker.example/studio-remaster",
      expect.objectContaining({ method: "POST" })
    );
  });

  it("posts WAV export to the take-home worker from Vercel", async () => {
    process.env.VERCEL = "1";
    process.env.WORKER_URL = "https://worker.example";
    process.env.WORKER_SECRET = "sek";
    const stored = Buffer.from("ID3exported-wav");
    await uploadFile("audiobooks/book-1/studio-export", "book.wav", stored, "audio/wav");
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          path: "audiobooks/book-1/studio-export/book.wav",
          filename: "book.wav",
          contentType: "audio/wav",
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", fetchMock);
    const file = await buildStudioExportOnHost({
      jobId: "book-1",
      format: "wav",
      pack: "file",
      srt: false,
      chapters: null,
    });
    expect(file.filename).toBe("book.wav");
    expect(file.bytes.equals(stored)).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://worker.example/studio-export",
      expect.objectContaining({ method: "POST" })
    );
  });
});
