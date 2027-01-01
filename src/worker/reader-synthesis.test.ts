import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppError } from "@/lib/errors";
import { synthesizeReaderPrefix, synthesizeReaderSentence } from "@/lib/reader/synthesize";
import { routeTakehomeWorkerRequest } from "./takehome-http";
import { TakehomeWorkerLoop } from "./takehome-loop";
import { handleReaderSynthesis, ReaderActivity } from "./reader-synthesis";

vi.mock("@/lib/reader/synthesize", () => ({ synthesizeReaderSentence: vi.fn(), synthesizeReaderPrefix: vi.fn() }));
const synthesize = vi.mocked(synthesizeReaderSentence);
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

let readers: ReaderActivity;
const body = { userId: "user_a", catalogVoiceId: "drew", text: "private words" };
function send(text = JSON.stringify(body), authorization = "Bearer test", delivery?: string) {
  const req = Object.assign(Readable.from([Buffer.from(text)]), { headers: { authorization, "x-reader-delivery": delivery } });
  const res = Object.assign(new EventEmitter(), { setHeader: vi.fn(), writeHead: vi.fn(), end: vi.fn() });
  const done = handleReaderSynthesis(req as IncomingMessage, res as unknown as ServerResponse, readers);
  return { res, done };
}

beforeEach(() => {
  readers = new ReaderActivity();
  vi.stubEnv("WORKER_SECRET", "test");
});
afterEach(() => {
  expect(readers.inflight).toBe(0);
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
  const started = deferred<AbortSignal>();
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

it("counts readers for deploy health without consuming the only book slot", async () => {
  const book = deferred<{ status: string }>();
  const loop = new TakehomeWorkerLoop({
    concurrency: 1, budgetMs: 1000,
    runner: {
      runUntilSettled: () => book.promise,
      listDrainable: async () => ["book", "next"],
      releaseExpired: async () => 0,
    },
    log: { info: vi.fn(), error: vi.fn() },
  });
  const health = async (url = "/health") => (await routeTakehomeWorkerRequest({
    method: "GET", url, startedAt: Date.now(), loop, readerInflight: readers.inflight, extractInflight: 2,
  })).body;
  const take = { audio: Buffer.from("audio"), mimeType: "audio/mpeg", durationSeconds: 1 };
  const whole = deferred<typeof take>();
  const prefix = deferred<typeof take & { sourceEnd: number }>();
  synthesize.mockReturnValue(whole.promise);
  vi.mocked(synthesizeReaderPrefix).mockReturnValue(prefix.promise);
  const a = send();
  const b = send(JSON.stringify(body), "Bearer test", "prefix");
  await vi.waitFor(() => expect(synthesizeReaderPrefix).toHaveBeenCalledOnce());
  expect(await health()).toMatchObject({ inflight: 2, concurrency: 1, extractInflight: 2 });
  expect(loop.inflightCount).toBe(0);
  expect((await loop.drain()).started).toEqual(["book"]);
  expect(loop.inflightCount).toBe(1);
  expect(await health("/")).toMatchObject({ inflight: 3, concurrency: 1 });
  loop.stop();
  book.resolve({ status: "ready" });
  await loop.waitIdle();
  const drained = vi.fn();
  const idle = readers.drain().then(drained);
  const late = send();
  await late.done;
  expect(late.res.writeHead.mock.calls[0]![0]).toBe(503);
  expect(synthesize).toHaveBeenCalledOnce();
  whole.resolve(take);
  await a.done;
  expect(await health()).toMatchObject({ inflight: 1 });
  expect(drained).not.toHaveBeenCalled();
  prefix.resolve({ ...take, sourceEnd: body.text.length });
  await Promise.all([idle, b.done]);
  expect(b.res.end).toHaveBeenCalledWith(take.audio);
  expect(await health()).toMatchObject({ inflight: 0 });
});

it("holds deploy busy until the MP3 finishes flushing", async () => {
  synthesize.mockResolvedValue({ audio: Buffer.from("audio"), mimeType: "audio/mpeg", durationSeconds: 1 });
  const { res, done } = send();
  res.end.mockImplementation(() => Object.assign(res, { writableEnded: true, writableFinished: false }));
  await vi.waitFor(() => expect(res.end).toHaveBeenCalledOnce());
  expect(readers.inflight).toBe(1);
  res.emit("finish");
  await done;
});

it("waits for cancelled provider cleanup even after its HTTP connection closes", async () => {
  const cleanup = deferred<void>();
  const started = deferred<AbortSignal>();
  synthesize.mockImplementation(async ({ signal }) => {
    started.resolve(signal);
    await cleanup.promise;
    throw signal.reason;
  });
  const { res, done } = send();
  const signal = await started.promise;
  res.emit("close");
  expect(signal.aborted).toBe(true);
  const drained = vi.fn();
  const idle = readers.drain().then(drained);
  await Promise.resolve();
  expect(drained).not.toHaveBeenCalled();
  expect(readers.inflight).toBe(1);
  cleanup.resolve();
  await Promise.all([done, idle]);
  expect(drained).toHaveBeenCalledOnce();
});
