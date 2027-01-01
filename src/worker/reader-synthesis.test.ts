import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppError } from "@/lib/errors";
import { synthesizeReaderPrefix, synthesizeReaderSentence } from "@/lib/reader/synthesize";
import { handleReaderSynthesis } from "./reader-synthesis";

vi.mock("@/lib/reader/synthesize", () => ({ synthesizeReaderSentence: vi.fn(), synthesizeReaderPrefix: vi.fn() }));
const synthesize = vi.mocked(synthesizeReaderSentence);
const body = { userId: "user_a", catalogVoiceId: "drew", text: "private words" };
function send(text = JSON.stringify(body), authorization = "Bearer test", delivery?: string) {
  const req = Object.assign(Readable.from([Buffer.from(text)]), { headers: { authorization, "x-reader-delivery": delivery } });
  const res = Object.assign(new EventEmitter(), { setHeader: vi.fn(), writeHead: vi.fn(), end: vi.fn() });
  const done = handleReaderSynthesis(req as IncomingMessage, res as unknown as ServerResponse);
  return { res, done };
}

beforeEach(() => { vi.stubEnv("WORKER_SECRET", "test"); });
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  synthesize.mockReset();
  vi.mocked(synthesizeReaderPrefix).mockReset();
});

it("authenticates before parsing and accepts only account requests", async () => {
  for (const [payload, token, status] of [
    ["{", "", 401], ["{", "Bearer test", 400],
    [JSON.stringify({ ...body, userId: "anon_a" }), "Bearer test", 400],
  ] as const) {
    const { res, done } = send(payload, token);
    await done;
    expect(res.writeHead.mock.calls[0]![0]).toBe(status);
  }
  expect(synthesize).not.toHaveBeenCalled();
});

it("returns uncached bytes with duration, including for a large sentence", async () => {
  const audio = Buffer.from("audio");
  synthesize.mockResolvedValue({ audio, mimeType: "audio/mpeg", durationSeconds: 2.1 });
  const input = { ...body, text: body.text.repeat(2000) };
  const { res, done } = send(JSON.stringify(input));
  await done;
  expect(synthesize).toHaveBeenCalledWith(expect.objectContaining(input));
  expect(res.setHeader).toHaveBeenCalledWith("cache-control", "private, no-store");
  expect(res.writeHead).toHaveBeenCalledWith(200, {
    "content-type": "audio/mpeg", "content-length": audio.length, "x-audio-duration-seconds": "2.1",
  });
  expect(res.end).toHaveBeenCalledWith(audio);
});

it("only exposes an original-source cursor to an opt-in prefix caller", async () => {
  const audio = Buffer.from("prefix");
  vi.mocked(synthesizeReaderPrefix).mockResolvedValue({
    audio, mimeType: "audio/mpeg", durationSeconds: 1.5, sourceEnd: 8,
  });
  const { res, done } = send(JSON.stringify(body), "Bearer test", "prefix");
  await done;
  expect(synthesize).not.toHaveBeenCalled();
  expect(synthesizeReaderPrefix).toHaveBeenCalledWith(expect.objectContaining(body));
  expect(res.writeHead).toHaveBeenCalledWith(200, {
    "content-type": "audio/mpeg", "content-length": audio.length,
    "x-audio-duration-seconds": "1.5", "x-reader-source-end": "8",
  });
  expect(res.end).toHaveBeenCalledWith(audio);
});

it("stops on response close, not on completion of the POST body", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  synthesize.mockImplementation(({ signal }) => new Promise((_, reject) => {
    started.resolve(signal);
    signal.addEventListener("abort", () => reject(signal.reason));
  }));
  const { res, done } = send();
  const signal = await started.promise;
  expect(signal.aborted).toBe(false);
  res.emit("close");
  await done;
  expect(signal.aborted).toBe(true);
  expect(res.end).not.toHaveBeenCalled();
});

it("returns only safe codes, never provider messages or text", async () => {
  const log = vi.spyOn(console, "error");
  synthesize.mockRejectedValueOnce(new Error(body.text))
    .mockRejectedValueOnce(new AppError("VOICE_NOT_FOUND", body.text, 404));
  for (const [status, code] of [[502, "SYNTHESIS_FAILED"], [404, "VOICE_NOT_FOUND"]]) {
    const { res, done } = send();
    await done;
    expect(res.writeHead.mock.calls[0]![0]).toBe(status);
    expect(res.end).toHaveBeenCalledWith(JSON.stringify({ code }));
  }
  expect(log).not.toHaveBeenCalled();
});
