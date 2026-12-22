/**
 * A playNow opening held as `mastering` has a stored MP3, no raw take, and
 * no master task. Resume must put that row back to `ready`.
 */

import { afterEach, describe, expect, it } from "vitest";
import { recoverHeldPlayNowSections } from "@/lib/cpu/section-publish";
import { getCpuTask } from "@/lib/cpu/tasks";
import { uploadFile } from "@/lib/storage";
import { fakeMp3, resetDatabase } from "@/test/harness";

const JOB_ID = "aaaaaaaa-0000-4000-8000-0000000000b1";

describe("held playNow section recovery", () => {
  afterEach(async () => {
    await resetDatabase();
  });

  it("promotes a held section 0 when the MP3 is stored and there is no raw take or master task", async () => {
    const path = `audiobooks/${JOB_ID}/sections/0000.mp3`;
    await uploadFile(
      `audiobooks/${JOB_ID}/sections`,
      "0000.mp3",
      fakeMp3(),
      "audio/mpeg"
    );
    expect(await getCpuTask(`master:${JOB_ID}:0`)).toBeNull();

    const recovered = await recoverHeldPlayNowSections(JOB_ID, [
      {
        index: 0,
        path,
        status: "mastering",
        contentType: "audio/mpeg",
        mastered: true,
      },
    ]);

    expect(recovered.changed).toBe(true);
    expect(recovered.segments[0]).toMatchObject({
      index: 0,
      path,
      status: "ready",
      mastered: true,
    });
    expect(recovered.segments[0]?.rawPath).toBeUndefined();
  });

  it("leaves a mastering row alone when it still has a raw take", async () => {
    const recovered = await recoverHeldPlayNowSections(JOB_ID, [
      {
        index: 0,
        path: "",
        status: "mastering",
        rawPath: `audiobooks/${JOB_ID}/raw/0000.wav`,
      },
    ]);
    expect(recovered.changed).toBe(false);
    expect(recovered.segments[0]?.status).toBe("mastering");
  });
});
