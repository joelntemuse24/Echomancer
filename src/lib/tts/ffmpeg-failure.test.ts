import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { remasterAudioFile } from "./mastering-worker";
import { spawnFfmpeg, streamFinalizeAudiobook } from "./stream-finalize";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn,
}));

afterEach(() => {
  spawn.mockReset();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    pid: 4312,
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: vi.fn(),
  });
  return child;
}

function killedChild() {
  const child = fakeChild();
  spawn.mockImplementationOnce(() => {
    queueMicrotask(() => {
      child.stderr.write("private-source.wav");
      child.emit("close", null, "SIGKILL");
    });
    return child;
  });
}

it("correlates a killed section decode to its job without logging source data", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  killedChild();

  await expect(streamFinalizeAudiobook("book-1", [
    { storagePath: "private-source.wav", extension: "wav", join: "paragraph" },
  ], 0, {
    download: async () => {},
    upload: async () => { throw new Error("unexpected upload"); },
    run: (...args) => spawnFfmpeg(...args),
  })).rejects.toThrow();

  expect(warn.mock.calls).toEqual([["[ffmpeg] process failure", {
    jobId: "book-1",
    stage: "section-decode",
    pid: 4312,
    elapsedMs: expect.any(Number),
    reason: "exit",
    exitCode: null,
    signal: "SIGKILL",
  }]]);
});

it("correlates a killed file-remaster encode to its job", async () => {
  vi.stubEnv("TTS_MASTER_DFN_WET", "0");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  killedChild();

  await expect(remasterAudioFile("private-source.wav", "private-output.mp3", "book-2")).rejects.toThrow();

  expect(warn.mock.calls).toEqual([["[ffmpeg] process failure", {
    jobId: "book-2",
    stage: "file-remaster-encode",
    pid: 4312,
    elapsedMs: expect.any(Number),
    reason: "exit",
    exitCode: null,
    signal: "SIGKILL",
  }]]);
});

it("keeps the timeout rejection distinct from the later SIGKILL close", async () => {
  vi.useFakeTimers();
  try {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const child = fakeChild();
    spawn.mockReturnValueOnce(child);
    const result = spawnFfmpeg([], 100, { stage: "encode-delivery" });
    const rejected = expect(result).rejects.toThrow("ffmpeg timed out after 100ms");
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    child.emit("close", null, "SIGKILL");

    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(warn.mock.calls).toEqual([["[ffmpeg] process failure", {
      stage: "encode-delivery",
      pid: 4312,
      elapsedMs: expect.any(Number),
      reason: "timeout",
      exitCode: null,
      signal: null,
    }]]);
  } finally {
    vi.useRealTimers();
  }
});
