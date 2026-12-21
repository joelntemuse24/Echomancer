import { utimes } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  adoptLandedMasters,
  ROLLING_MASTER_ADOPT_BATCH,
} from "@/lib/cpu/section-publish";
import { cpuTaskId, enqueueCpuTask } from "@/lib/cpu/tasks";
import { getFullPath, uploadFile } from "@/lib/storage";
import { execute } from "@/lib/turso";
import { resetDatabase } from "@/test/harness";
import { padSectionIndex } from "@/lib/tts/section-index";
import type { JobSegment } from "@/lib/tts/types";

const JOB = "job-adopt-master";

afterEach(async () => {
  vi.restoreAllMocks();
  await resetDatabase();
});

async function seedMaster(startedAt: number): Promise<void> {
  const output = `audiobooks/${JOB}/sections/0000.mp3`;
  await enqueueCpuTask({
    id: cpuTaskId("master", JOB, 0),
    kind: "master",
    jobId: JOB,
    sectionIndex: 0,
    inputPath: `audiobooks/${JOB}/raw/0000.wav`,
    outputPath: output,
  });
  await execute(
    `UPDATE cpu_tasks SET status = 'claimed', started_at = ? WHERE id = ?`,
    [startedAt, cpuTaskId("master", JOB, 0)]
  );
}

function mastering(): JobSegment[] {
  return [
    {
      index: 0,
      path: "",
      status: "mastering",
      rawPath: `audiobooks/${JOB}/raw/0000.wav`,
    },
  ];
}

describe("adopt landed masters", () => {
  it("leaves a file that predates this attempt", async () => {
    await resetDatabase();
    const output = `audiobooks/${JOB}/sections/0000.mp3`;
    await uploadFile(`audiobooks/${JOB}`, "sections/0000.mp3", Buffer.from("old-take"), "audio/mpeg");
    const past = new Date(Date.now() - 60_000);
    await utimes(getFullPath(output), past, past);
    await seedMaster(Math.floor(Date.now() / 1000));
    const adopted = await adoptLandedMasters(JOB, mastering());
    expect(adopted.changed).toBe(false);
    expect(adopted.segments[0]?.status).toBe("mastering");
  });

  it("publishes a file written after the attempt started", async () => {
    await resetDatabase();
    await seedMaster(Math.floor(Date.now() / 1000) - 60);
    await uploadFile(`audiobooks/${JOB}`, "sections/0000.mp3", Buffer.from("new-take"), "audio/mpeg");
    const adopted = await adoptLandedMasters(JOB, mastering());
    expect(adopted.changed).toBe(true);
    expect(adopted.segments[0]?.status).toBe("ready");
    expect(adopted.segments[0]?.mastered).toBe(true);
  });

  it("loads master tasks in one query and skips HEAD on claimed rolling rows", async () => {
    await resetDatabase();
    const claimedIndex = 0;
    const doneIndex = 1;
    await seedIndexedMaster(claimedIndex, "claimed");
    await seedIndexedMaster(doneIndex, "done");
    await uploadFile(
      `audiobooks/${JOB}`,
      `sections/${padSectionIndex(claimedIndex)}.mp3`,
      Buffer.from("claimed-take"),
      "audio/mpeg"
    );
    await uploadFile(
      `audiobooks/${JOB}`,
      `sections/${padSectionIndex(doneIndex)}.mp3`,
      Buffer.from("done-take"),
      "audio/mpeg"
    );

    const tasks = await import("@/lib/cpu/tasks");
    const storage = await import("@/lib/storage");
    const listSpy = vi.spyOn(tasks, "listCpuTasksForJob");
    const getSpy = vi.spyOn(tasks, "getCpuTask");
    const headSpy = vi.spyOn(storage, "readObjectStat");

    const adopted = await adoptLandedMasters(
      JOB,
      [masteringAt(claimedIndex), masteringAt(doneIndex)],
      { doneOnly: true }
    );

    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).toHaveBeenCalledWith(JOB, "master");
    expect(getSpy).not.toHaveBeenCalled();
    expect(headSpy).not.toHaveBeenCalled();
    expect(adopted.segments.find((segment) => segment.index === claimedIndex)?.status).toBe(
      "mastering"
    );
    expect(adopted.segments.find((segment) => segment.index === doneIndex)?.status).toBe("ready");
    expect(adopted.more).toBe(false);
  });

  it("adopts the lowest done indexes first and caps a rolling pass", async () => {
    await resetDatabase();
    const total = ROLLING_MASTER_ADOPT_BATCH + 8;
    const segments: JobSegment[] = [];
    for (let index = 0; index < total; index += 1) {
      await seedIndexedMaster(index, "done");
      await uploadFile(
        `audiobooks/${JOB}`,
        `sections/${padSectionIndex(index)}.mp3`,
        Buffer.from(`take-${index}`),
        "audio/mpeg"
      );
      segments.push(masteringAt(index));
    }

    const first = await adoptLandedMasters(JOB, segments, {
      doneOnly: true,
      limit: ROLLING_MASTER_ADOPT_BATCH,
    });
    expect(first.more).toBe(true);
    expect(first.changed).toBe(true);
    const firstReady = first.segments
      .filter((segment) => segment.status === "ready")
      .map((segment) => segment.index);
    expect(firstReady).toEqual(
      Array.from({ length: ROLLING_MASTER_ADOPT_BATCH }, (_, index) => index)
    );
    expect(
      first.segments
        .filter((segment) => segment.status === "mastering")
        .map((segment) => segment.index)
    ).toEqual(
      Array.from({ length: 8 }, (_, offset) => ROLLING_MASTER_ADOPT_BATCH + offset)
    );

    const second = await adoptLandedMasters(JOB, first.segments, {
      doneOnly: true,
      limit: ROLLING_MASTER_ADOPT_BATCH,
    });
    expect(second.more).toBe(false);
    expect(second.segments.every((segment) => segment.status === "ready")).toBe(true);
  });
});

async function seedIndexedMaster(
  index: number,
  status: "claimed" | "done"
): Promise<void> {
  const output = `audiobooks/${JOB}/sections/${padSectionIndex(index)}.mp3`;
  await enqueueCpuTask({
    id: cpuTaskId("master", JOB, index),
    kind: "master",
    jobId: JOB,
    sectionIndex: index,
    inputPath: `audiobooks/${JOB}/raw/${padSectionIndex(index)}.wav`,
    outputPath: output,
  });
  await execute(
    `UPDATE cpu_tasks SET status = ?, started_at = ? WHERE id = ?`,
    [status, Math.floor(Date.now() / 1000) - 60, cpuTaskId("master", JOB, index)]
  );
}

function masteringAt(index: number): JobSegment {
  return {
    index,
    path: "",
    status: "mastering",
    rawPath: `audiobooks/${JOB}/raw/${padSectionIndex(index)}.wav`,
  };
}
