import { utimes } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { adoptLandedMasters } from "@/lib/cpu/section-publish";
import { cpuTaskId, enqueueCpuTask } from "@/lib/cpu/tasks";
import { getFullPath, uploadFile } from "@/lib/storage";
import { execute } from "@/lib/turso";
import { resetDatabase } from "@/test/harness";
import type { JobSegment } from "@/lib/tts/types";

const JOB = "job-adopt-master";

afterEach(async () => {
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
});
