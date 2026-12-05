import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { holdBookConcat, runCpuTask } from "@/lib/cpu/runner";
import { claimCpuTask, enqueueCpuTask, getCpuTask } from "@/lib/cpu/tasks";
import { downloadFile, uploadFile } from "@/lib/storage";
import * as concatAudio from "@/lib/tts/concat-audio";
import { execute } from "@/lib/turso";
import { jobRow, resetDatabase, seedJob, seedUpload, USER_A } from "@/test/harness";

beforeEach(resetDatabase);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("keeps the successor's published bytes when a reclaimed concat finishes late", async () => {
  const jobId = "job-reclaimed-concat";
  const upload = await seedUpload({
    id: "11111111-1111-4111-8111-111111111111",
    userId: USER_A,
    text: "The harbor was quiet.",
  });
  await seedJob({
    id: jobId,
    userId: USER_A,
    pdfStoragePath: upload,
    status: "ready",
    audioStoragePath: null,
    totalSections: 1,
    segments: [{
      index: 0,
      status: "ready",
      path: `audiobooks/${jobId}/sections/0000.mp3`,
      durationSeconds: 4,
    }],
  });
  await uploadFile(`audiobooks/${jobId}/sections`, "0000.mp3", Buffer.from("section"));
  const id = `concat:${jobId}`;
  await enqueueConcat(jobId);
  const oldOwner = "a".repeat(32);
  const newOwner = "b".repeat(32);
  let beginUpload!: () => void;
  let resumeStaleUpload!: () => void;
  const staleReachedUpload = new Promise<void>((resolve) => { beginUpload = resolve; });
  const pausedUpload = new Promise<void>((resolve) => { resumeStaleUpload = resolve; });
  vi.spyOn(concatAudio, "materializeFullAudiobook")
    .mockImplementationOnce(async (job, _segments, _total, options) => {
      beginUpload();
      await pausedUpload;
      return (await uploadFile(options?.outputPrefix ?? `audiobooks/${job}`, "full.mp3", Buffer.from("stale"))).path;
    })
    .mockImplementationOnce(async (job, _segments, _total, options) =>
      (await uploadFile(options?.outputPrefix ?? `audiobooks/${job}`, "full.mp3", Buffer.from("winner"))).path
    );
  expect(await claimCpuTask(id, oldOwner)).toBe(true);
  const staleRun = runCpuTask(id, { adoptOwner: oldOwner });
  try {
    await Promise.race([staleReachedUpload, staleRun.then((result) => {
      throw new Error(`Concat ended before upload: ${result}`);
    })]);
    await execute(`UPDATE cpu_tasks SET lease_expires_at = unixepoch() WHERE id = ?`, [id]);
    expect(await claimCpuTask(id, newOwner)).toBe(true);
    expect(await runCpuTask(id, { adoptOwner: newOwner })).toBe("done");
  } finally {
    resumeStaleUpload();
  }
  expect(await staleRun).toBe("lost");
  const published = await jobRow(jobId);
  const path = published?.audio_storage_path;
  expect(path).toBeTruthy();
  expect(published?.download_ready_at).toEqual(expect.any(Number));
  expect((await downloadFile(String(path))).toString()).toBe("winner");
  expect((await getCpuTask(id))?.output_path).toBe(path);
  expect(await holdBookConcat(jobId)).toEqual({ kind: "already", path });
});

it("waits for recorded completion even when the legacy object looks fresh", async () => {
  vi.stubEnv("CPU_RUNNER", "modal");
  vi.stubEnv("MODAL_CPU_URL", "http://127.0.0.1:1");
  vi.stubEnv("CPU_LATE_OBJECT_MS", "0");
  const jobId = "job-concat-late-put";
  const id = `concat:${jobId}`;
  const owner = "a".repeat(32);
  await enqueueConcat(jobId);
  expect(await claimCpuTask(id, owner)).toBe(true);
  await execute(`UPDATE cpu_tasks SET started_at = unixepoch() WHERE id = ?`, [id]);
  await uploadFile(`audiobooks/${jobId}`, "full.mp3", Buffer.from("legacy"));

  expect(await holdBookConcat(jobId)).toEqual({ kind: "deferred" });
});

async function enqueueConcat(jobId: string) {
  await enqueueCpuTask({
    id: `concat:${jobId}`,
    kind: "concat",
    jobId,
    inputPath: `audiobooks/${jobId}`,
    outputPath: `audiobooks/${jobId}/full.mp3`,
  });
}
