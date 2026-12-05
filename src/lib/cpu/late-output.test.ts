import { afterEach, describe, expect, it } from "vitest";
import { lateCpuObjectWaitMs } from "@/lib/cpu/deadlines";
import { waitForLateCpuOutput } from "@/lib/cpu/late-output";
import { enqueueCpuTask, getCpuTask } from "@/lib/cpu/tasks";
import { uploadFile } from "@/lib/storage";
import { resetDatabase } from "@/test/harness";

describe("late CPU output", () => {
  afterEach(() => {
    delete process.env.CPU_LATE_OBJECT_MS;
  });

  it("waits only when the env asks, and tests default to no wait", () => {
    expect(lateCpuObjectWaitMs({ VITEST: "1" })).toBe(0);
    expect(lateCpuObjectWaitMs({})).toBe(12_000);
    expect(lateCpuObjectWaitMs({ CPU_LATE_OBJECT_MS: "500" })).toBe(500);
  });

  it("adopts a file written after the attempt and ignores an older one", async () => {
    await resetDatabase();
    await enqueueCpuTask({
      id: "master:job-late:0",
      kind: "master",
      jobId: "job-late",
      outputPath: "audiobooks/job-late/sections/0000.mp3",
    });
    await uploadFile("audiobooks/job-late/sections", "0000.mp3", Buffer.from("old"), "audio/mpeg");
    const row = await getCpuTask("master:job-late:0");
    expect(row).toBeTruthy();
    await import("@/lib/turso").then(({ execute }) =>
      execute(`UPDATE cpu_tasks SET status = 'claimed', started_at = unixepoch() + 60 WHERE id = ?`, [
        "master:job-late:0",
      ])
    );
    expect(
      await waitForLateCpuOutput({
        taskId: "master:job-late:0",
        outputPath: "audiobooks/job-late/sections/0000.mp3",
        waitMs: 0,
      })
    ).toBe(false);
    await import("@/lib/turso").then(({ execute }) =>
      execute(`UPDATE cpu_tasks SET started_at = unixepoch() - 60 WHERE id = ?`, ["master:job-late:0"])
    );
    await uploadFile("audiobooks/job-late/sections", "0000.mp3", Buffer.from("new-audio"), "audio/mpeg");
    expect(
      await waitForLateCpuOutput({
        taskId: "master:job-late:0",
        outputPath: "audiobooks/job-late/sections/0000.mp3",
        waitMs: 0,
      })
    ).toBe(true);
  });
});
