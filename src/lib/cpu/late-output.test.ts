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
      id: "concat:job-late",
      kind: "concat",
      jobId: "job-late",
      outputPath: "audiobooks/job-late/full.mp3",
    });
    await uploadFile("audiobooks/job-late", "full.mp3", Buffer.from("old"), "audio/mpeg");
    const row = await getCpuTask("concat:job-late");
    expect(row).toBeTruthy();
    await import("@/lib/turso").then(({ execute }) =>
      execute(`UPDATE cpu_tasks SET status = 'claimed', started_at = unixepoch() + 60 WHERE id = ?`, [
        "concat:job-late",
      ])
    );
    expect(
      await waitForLateCpuOutput({
        taskId: "concat:job-late",
        outputPath: "audiobooks/job-late/full.mp3",
        waitMs: 0,
      })
    ).toBe(false);
    await import("@/lib/turso").then(({ execute }) =>
      execute(`UPDATE cpu_tasks SET started_at = unixepoch() - 60 WHERE id = ?`, ["concat:job-late"])
    );
    await uploadFile("audiobooks/job-late", "full.mp3", Buffer.from("new-audio"), "audio/mpeg");
    expect(
      await waitForLateCpuOutput({
        taskId: "concat:job-late",
        outputPath: "audiobooks/job-late/full.mp3",
        waitMs: 0,
      })
    ).toBe(true);
  });
});
