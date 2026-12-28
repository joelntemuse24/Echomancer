import { beforeEach, expect, it, vi } from "vitest";
import { queryOne } from "@/lib/turso";
import { downloadFile, readObjectStat, uploadFile } from "@/lib/storage";
import { loadFrozenSectionOutline } from "@/lib/tts/frozen-script";
import { transcribeWithLocalWhisper } from "@/lib/tts/stt/local-whisper";
import { requestTranscriptTiming } from "@/worker/transcript-timing";

vi.mock("@/lib/turso", () => ({ queryOne: vi.fn() }));
vi.mock("@/lib/storage", () => ({ downloadFile: vi.fn(), readObjectStat: vi.fn(), uploadFile: vi.fn() }));
vi.mock("@/lib/tts/frozen-script", () => ({ loadFrozenSectionOutline: vi.fn() }));
vi.mock("@/lib/tts/stt/local-whisper", () => ({
  localWhisperAvailable: () => true,
  transcribeWithLocalWhisper: vi.fn(),
}));

const jobId = "timing-book";
const path = `audiobooks/${jobId}/sections/0000.mp3`;
let etag = "initial";
const objects = new Map<string, Buffer>();
const audio = Buffer.from("audio");
const text = "The first sentence. The second sentence.";

function mockSegment(status: string, segmentPath: string) {
  vi.mocked(queryOne).mockResolvedValue({ segments_json: JSON.stringify([{ index: 0, status, path: segmentPath }]) });
}

beforeEach(() => {
  vi.clearAllMocks();
  objects.clear();
  etag = "initial";
  mockSegment("ready", path);
  vi.mocked(loadFrozenSectionOutline).mockResolvedValue([{
    index: 0, text, chapterIndex: 0, chapterTitle: null, charStart: 0, charEnd: text.length,
  }]);
  vi.mocked(readObjectStat).mockImplementation(async (key) => {
    const bytes = key === path ? audio : objects.get(key);
    return bytes ? { size: bytes.length, modified: new Date(0), etag } : null;
  });
  vi.mocked(downloadFile).mockImplementation(async (key) => key === path ? audio : objects.get(key)!);
  vi.mocked(uploadFile).mockImplementation(async (dir, filename, bytes) => {
    const key = `${dir}/${filename}`;
    const data = Buffer.from(bytes as Buffer);
    objects.set(key, data);
    return { path: key, size: data.length };
  });
  vi.mocked(transcribeWithLocalWhisper).mockResolvedValue({
    ok: true, text, audioSec: 4, sttSec: 0.1, model: "base",
    words: text.split(" ").map((word, i) => ({ word, start: i * 0.5 + 0.25, end: i * 0.5 + 0.5 })),
  });
});

it("only reads ready section objects from the requested job", async () => {
  mockSegment("mastering", path);
  expect(await requestTranscriptTiming(jobId, 0)).toEqual({ status: "unavailable" });
  mockSegment("ready", "audiobooks/another-book/sections/0000.mp3");
  expect(await requestTranscriptTiming(jobId, 0)).toEqual({ status: "unavailable" });
  expect(readObjectStat).not.toHaveBeenCalled();
  expect(downloadFile).not.toHaveBeenCalled();
});

it("deduplicates pending work, reuses compact results, and invalidates on an audio replacement", async () => {
  expect(await Promise.all([requestTranscriptTiming(jobId, 0), requestTranscriptTiming(jobId, 0)]))
    .toEqual([{ status: "pending" }, { status: "pending" }]);
  await vi.waitFor(async () => expect(await requestTranscriptTiming(jobId, 0)).toEqual({
    status: "ready", timing: { durationSeconds: 4, cues: [
      { start: 0, seconds: 0.25 }, { start: 20, seconds: 1.75 },
    ] },
  }));
  expect(transcribeWithLocalWhisper).toHaveBeenCalledExactlyOnceWith(audio, process.env, 120_000, { words: true });
  etag = "replacement-same-size";
  expect(await requestTranscriptTiming(jobId, 0)).toEqual({ status: "pending" });
  await vi.waitFor(async () => expect((await requestTranscriptTiming(jobId, 0)).status).toBe("ready"));
  expect(transcribeWithLocalWhisper).toHaveBeenCalledTimes(2);
  expect(objects.size).toBe(2);
});

it("invalidates timing when only the frozen script changes", async () => {
  expect(await requestTranscriptTiming(jobId, 0)).toEqual({ status: "pending" });
  await vi.waitFor(async () => expect((await requestTranscriptTiming(jobId, 0)).status).toBe("ready"));
  const updated = `“${text}`;
  vi.mocked(loadFrozenSectionOutline).mockResolvedValue([{
    index: 0, text: updated, chapterIndex: 0, chapterTitle: null, charStart: 0, charEnd: updated.length,
  }]);
  expect(await requestTranscriptTiming(jobId, 0)).toEqual({ status: "pending" });
  await vi.waitFor(async () => expect((await requestTranscriptTiming(jobId, 0)).status).toBe("ready"));
  expect(transcribeWithLocalWhisper).toHaveBeenCalledTimes(2);
  expect(objects.size).toBe(2);
});
