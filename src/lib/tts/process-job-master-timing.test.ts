import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCpuTask } from "@/lib/cpu/runner";
import { cpuTaskId, enqueueCpuTask } from "@/lib/cpu/tasks";
import { uploadFile } from "@/lib/storage";
import { execute } from "@/lib/turso";
import { persistFrozenScript } from "@/lib/tts/frozen-script";
import { MODAL_WORKSPACE_DISABLED_MESSAGE } from "@/lib/modal/workspace-disabled";
import { narrationProgressPercent } from "@/lib/tts/narration-progress";
import { processTakehomeTick } from "@/lib/tts/process-job";
import { resolveStockAdapter } from "@/lib/tts/providers";
import { createFakeProvider, fakeMp3, jobRow, resetDatabase, seedJob, seedUpload, UPLOAD_ID_A, USER_A } from "@/test/harness";

vi.mock("@/lib/cpu/runner", { spy: true });
vi.mock("@/lib/tts/providers", { spy: true });

const JOB_ID = "7c1bcf22-1883-40c3-b7e9-4699e256c431";
const bookDir = `audiobooks/${JOB_ID}`;
const firstPath = `${bookDir}/sections/0000.mp3`;
const secondPath = `${bookDir}/sections/0001.mp3`;
const sectionText = ["The opening sentence.", "The second passage.", "The last part."];

async function seedBook(segments: unknown) {
  const text = sectionText.join("\n\n");
  const pdfPath = await seedUpload({ id: UPLOAD_ID_A, userId: USER_A, text });
  await persistFrozenScript(JOB_ID, {
    speakable: text,
    sections: sectionText.map((section, index) => ({
      index,
      text: section,
      chapterIndex: 0,
      chapterTitle: null,
      charStart: text.indexOf(section),
      charEnd: text.indexOf(section) + section.length,
    })),
  });
  await seedJob({ id: JOB_ID, userId: USER_A, pdfStoragePath: pdfPath, totalSections: 3, segments });
}

beforeEach(async () => {
  await resetDatabase();
  vi.stubEnv("TTS_SECTION_MASTER", "1");
  vi.stubEnv("TTS_SECTION_QA_ENABLED", "0");
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

it("publishes the first completed master with timing before parking for remaining CPU work", async () => {
  await seedBook([0, 1, 2].map((index) => ({ index, path: "", status: "mastering" })));
  const id = cpuTaskId("master", JOB_ID, 0);
  await enqueueCpuTask({ id, kind: "master", jobId: JOB_ID, sectionIndex: 0, outputPath: firstPath });
  await uploadFile(`${bookDir}/sections`, "0000.mp3", fakeMp3(), "audio/mpeg");
  await execute("UPDATE cpu_tasks SET status = 'done' WHERE id = ?", [id]);

  expect(await processTakehomeTick(JOB_ID)).toMatchObject({ deferred: true });
  const row = await jobRow(JOB_ID);
  expect(JSON.parse(String(row?.segments_json))[0]).toMatchObject({ status: "ready", path: firstPath });
  expect(row).toMatchObject({
    current_section: 1,
    progress: narrationProgressPercent(1, 3),
    first_section_at: expect.any(Number),
    last_section_at: expect.any(Number),
  });
  expect(row?.last_section_at).toBe(row?.first_section_at);

  // Sentinels make a spurious timestamp bump observable even in the same second.
  await execute("UPDATE jobs SET sched_not_before = NULL, first_section_at = 100, last_section_at = 100 WHERE id = ?", [JOB_ID]);
  expect(await processTakehomeTick(JOB_ID)).toMatchObject({ deferred: true });
  expect(await jobRow(JOB_ID)).toMatchObject({ current_section: 1, first_section_at: 100, last_section_at: 100 });
});

it("leaves timing unset when a master fails beside previously ready audio", async () => {
  await seedBook([
    { index: 0, status: "ready", path: firstPath },
    { index: 1, status: "mastering", path: "" },
    { index: 2, status: "mastering", path: "" },
  ]);
  const id = cpuTaskId("master", JOB_ID, 1);
  await enqueueCpuTask({ id, kind: "master", jobId: JOB_ID, sectionIndex: 1, outputPath: secondPath });
  await execute("UPDATE cpu_tasks SET status = 'failed' WHERE id = ?", [id]);

  expect(await processTakehomeTick(JOB_ID)).toMatchObject({ deferred: true });
  const row = await jobRow(JOB_ID);
  expect(JSON.parse(String(row?.segments_json))[1]).toMatchObject({ status: "failed" });
  expect(row).toMatchObject({
    current_section: 1,
    first_section_at: null,
    last_section_at: null,
  });
});

it("counts a master that lands during the current tick and preserves earlier first audio", async () => {
  await seedBook([{ index: 0, status: "ready", path: firstPath }]);
  await execute("UPDATE jobs SET current_section = 1, first_section_at = 100, last_section_at = 100 WHERE id = ?", [JOB_ID]);
  const fake = createFakeProvider();
  vi.mocked(resolveStockAdapter).mockReturnValue(fake);
  vi.mocked(runCpuTask).mockImplementation(async (id) => {
    expect(id).toBe(cpuTaskId("master", JOB_ID, 1));
    await uploadFile(`${bookDir}/sections`, "0001.mp3", fakeMp3(), "audio/mpeg");
    await execute("UPDATE cpu_tasks SET status = 'done' WHERE id = ?", [id]);
    return "accepted";
  });

  expect(await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 })).toMatchObject({ deferred: true });
  const row = await jobRow(JOB_ID);
  expect(JSON.parse(String(row?.segments_json))[1]).toMatchObject({ status: "ready", path: secondPath });
  expect(row).toMatchObject({ current_section: 2, progress: narrationProgressPercent(2, 3), first_section_at: 100 });
  expect(Number(row?.last_section_at)).toBeGreaterThan(100);
  expect(fake.calls).toHaveLength(1);
});

it("persists a promoted section before stopping when the next master is unavailable", async () => {
  await seedBook([
    { index: 0, path: "", status: "mastering", rawPath: `${bookDir}/raw/0000.wav` },
    { index: 1, path: "", status: "mastering", rawPath: `${bookDir}/raw/0001.wav` },
    { index: 2, path: "", status: "mastering", rawPath: `${bookDir}/raw/0002.wav` },
  ]);
  const doneId = cpuTaskId("master", JOB_ID, 0);
  await enqueueCpuTask({
    id: doneId,
    kind: "master",
    jobId: JOB_ID,
    sectionIndex: 0,
    outputPath: firstPath,
  });
  await uploadFile(`${bookDir}/sections`, "0000.mp3", fakeMp3(), "audio/mpeg");
  await execute("UPDATE cpu_tasks SET status = 'done' WHERE id = ?", [doneId]);
  const blockedId = cpuTaskId("master", JOB_ID, 1);
  await enqueueCpuTask({
    id: blockedId,
    kind: "master",
    jobId: JOB_ID,
    sectionIndex: 1,
    outputPath: secondPath,
  });
  vi.mocked(runCpuTask).mockImplementation(async (id) => {
    expect(id).toBe(blockedId);
    return "unavailable";
  });

  expect(await processTakehomeTick(JOB_ID)).toMatchObject({ done: true });
  const row = await jobRow(JOB_ID);
  expect(row?.status).toBe("failed");
  expect(row?.error_message).toBe(MODAL_WORKSPACE_DISABLED_MESSAGE);
  expect(JSON.parse(String(row?.segments_json))[0]).toMatchObject({
    status: "ready",
    path: firstPath,
    mastered: true,
  });
  expect(JSON.parse(String(row?.segments_json))[1]).toMatchObject({
    status: "mastering",
  });
});

it("adds the next section to live.m3u8 when its master is promoted before the book is finished", async () => {
  vi.stubEnv("TTS_LIVE_JOIN", "1");
  await uploadFile(`${bookDir}/sections`, "0000.mp3", fakeMp3(), "audio/mpeg");
  await uploadFile(`${bookDir}/sections`, "0001.mp3", fakeMp3(2048, 2), "audio/mpeg");
  await seedBook([
    { index: 0, status: "ready", path: firstPath, mastered: true, durationSeconds: 2 },
    { index: 1, status: "mastering", path: "" },
    { index: 2, status: "mastering", path: "" },
  ]);
  const id = cpuTaskId("master", JOB_ID, 1);
  await enqueueCpuTask({
    id,
    kind: "master",
    jobId: JOB_ID,
    sectionIndex: 1,
    outputPath: secondPath,
  });
  await execute("UPDATE cpu_tasks SET status = 'done' WHERE id = ?", [id]);

  expect(await processTakehomeTick(JOB_ID)).toMatchObject({ deferred: true });
  const row = await jobRow(JOB_ID);
  expect(row?.status).not.toBe("ready");
  expect(JSON.parse(String(row?.segments_json))[1]).toMatchObject({
    status: "ready",
    path: secondPath,
  });
  expect(JSON.parse(String(row?.segments_json))[2].status).not.toBe("ready");
  const { downloadFile } = await import("@/lib/storage");
  const { readHlsPlaylist } = await import("@/lib/player/live-playlist");
  const playlist = readHlsPlaylist(
    (await downloadFile(`${bookDir}/live.m3u8`)).toString("utf8")
  );
  expect(playlist.complete).toBe(false);
  expect(playlist.segments.map((segment) => segment.uri)).toEqual([
    "live/0000.mp3",
    "live/0001.mp3",
  ]);
});
