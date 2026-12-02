import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const uploadCtl = vi.hoisted(() => ({
  hangFull: false,
  fullUploads: 0,
  release: null as (() => void) | null,
  started: null as (() => void) | null,
}));

vi.mock("@/lib/storage", async () => {
  const actual = await vi.importActual<typeof import("@/lib/storage")>("@/lib/storage");
  return {
    ...actual,
    uploadFile: async (
      directory: string,
      filename: string,
      data: Buffer,
      contentType?: string,
      options?: { abortSignal?: AbortSignal }
    ) => {
      if (filename === "full.mp3") {
        uploadCtl.fullUploads += 1;
        if (uploadCtl.hangFull) {
          await new Promise<void>((resolve, reject) => {
            uploadCtl.release = () => {
              uploadCtl.release = null;
              resolve();
            };
            uploadCtl.started?.();
            options?.abortSignal?.addEventListener(
              "abort",
              () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
              { once: true }
            );
          });
        }
      }
      return actual.uploadFile(directory, filename, data, contentType, options);
    },
  };
});

import { uploadFile } from "@/lib/storage";
import { removeJobScratch } from "@/lib/tts/job-scratch";
import {
  extendLiveJoin,
  resumeLiveJoin,
  sealLiveJoinUploads,
} from "@/lib/tts/live-join";
import { spawnFfmpeg } from "@/lib/tts/stream-finalize";
import type { JobSegment } from "@/lib/tts/types";

async function sine(file: string): Promise<void> {
  await spawnFfmpeg(
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=220:duration=5",
      "-ac",
      "1",
      "-ar",
      "44100",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "128k",
      "-write_xing",
      "0",
      "-id3v2_version",
      "0",
      "-write_id3v1",
      "0",
      file,
    ],
    20_000
  );
}

async function section(jobId: string): Promise<JobSegment[]> {
  const root = await mkdtemp(path.join(tmpdir(), "live-seal-"));
  const file = path.join(root, "s0.mp3");
  await sine(file);
  await uploadFile(
    `audiobooks/${jobId}/sections`,
    "0000.mp3",
    await readFile(file),
    "audio/mpeg"
  );
  await rm(root, { recursive: true, force: true });
  return [{ index: 0, path: `audiobooks/${jobId}/sections/0000.mp3`, status: "ready", mastered: true }];
}

describe("live join lease seal", () => {
  afterEach(() => {
    uploadCtl.hangFull = false;
    uploadCtl.fullUploads = 0;
    uploadCtl.release = null;
    uploadCtl.started = null;
  });

  it("finishes a PUT that already started before the lease can drop", async () => {
    const jobId = "seal-inflight";
    try {
      const segments = await section(jobId);
      uploadCtl.hangFull = true;
      let releaseHold!: (held: boolean) => void;
      const held = new Promise<boolean>((resolve) => {
        releaseHold = resolve;
      });
      let sawHold!: () => void;
      const holdSeen = new Promise<void>((resolve) => {
        sawHold = resolve;
      });
      let sawUpload!: () => void;
      const uploadSeen = new Promise<void>((resolve) => {
        sawUpload = resolve;
      });
      uploadCtl.started = sawUpload;
      const join = extendLiveJoin({
        jobId,
        segments,
        joinKinds: ["chapter"],
        crossfadeMs: 120,
        holdsLease: () => {
          sawHold();
          return held;
        },
      });
      await holdSeen;
      let sealed = false;
      const sealing = sealLiveJoinUploads(jobId).then(() => {
        sealed = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(sealed).toBe(false);
      releaseHold(true);
      await uploadSeen;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(sealed).toBe(false);
      expect(uploadCtl.fullUploads).toBe(1);
      uploadCtl.release?.();
      await sealing;
      await join;
      expect(sealed).toBe(true);
      expect(uploadCtl.fullUploads).toBe(1);

      uploadCtl.hangFull = false;
      await extendLiveJoin({
        jobId,
        segments,
        joinKinds: ["chapter"],
        crossfadeMs: 120,
        flush: true,
        holdsLease: async () => true,
      });
      expect(uploadCtl.fullUploads).toBe(1);

      resumeLiveJoin(jobId);
      await extendLiveJoin({
        jobId,
        segments,
        joinKinds: ["chapter"],
        crossfadeMs: 120,
        flush: true,
        holdsLease: async () => true,
      });
      expect(uploadCtl.fullUploads).toBe(2);
    } finally {
      await removeJobScratch(jobId).catch(() => undefined);
    }
  }, 120_000);

  it("does not start a PUT once the tick has sealed the book", async () => {
    const jobId = "seal-before";
    try {
      const segments = await section(jobId);
      await sealLiveJoinUploads(jobId);
      const missed = await extendLiveJoin({
        jobId,
        segments,
        joinKinds: ["chapter"],
        crossfadeMs: 120,
        holdsLease: async () => true,
      });
      expect(missed).toBeNull();
      expect(uploadCtl.fullUploads).toBe(0);

      resumeLiveJoin(jobId);
      const published = await extendLiveJoin({
        jobId,
        segments,
        joinKinds: ["chapter"],
        crossfadeMs: 120,
        holdsLease: async () => true,
      });
      expect(published).not.toBeNull();
      expect(uploadCtl.fullUploads).toBe(1);
    } finally {
      await removeJobScratch(jobId).catch(() => undefined);
    }
  }, 120_000);
});
