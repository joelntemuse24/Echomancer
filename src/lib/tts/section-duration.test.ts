import { beforeEach, describe, expect, it } from "vitest";
import { uploadFile } from "@/lib/storage";
import { durationOfStoredAudio, repairReadySectionDurations } from "@/lib/cpu/section-publish";
import { sectionDurationForStore } from "@/lib/tts/section-index";
import { resetDatabase } from "@/test/harness";
import type { JobSegment } from "@/lib/tts/types";

function oneSecondWav(): Buffer {
  const data = Buffer.alloc(24000 * 2);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24000, 24);
  header.writeUInt32LE(48000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

describe("section duration", () => {
  it("does not store 0 from an attempt that did not finish", () => {
    expect(
      sectionDurationForStore({ hinted: 0, ready: false })
    ).toBeUndefined();
    expect(
      sectionDurationForStore({ hinted: 189.78, ready: false })
    ).toBe(189.78);
  });

  it("uses the mastered file when the hint is 0", () => {
    expect(
      sectionDurationForStore({ hinted: 0, measured: 189.78, ready: true })
    ).toBe(189.78);
    expect(
      sectionDurationForStore({ hinted: 0, measured: 0, ready: true })
    ).toBeUndefined();
  });

  beforeEach(async () => {
    await resetDatabase();
  });

  it("fills a ready section whose stored duration is 0 from the file", async () => {
    const uploaded = await uploadFile(
      "audiobooks/job/sections",
      "0032.wav",
      oneSecondWav(),
      "audio/wav"
    );
    const measured = await durationOfStoredAudio(uploaded.path);
    expect(measured).toBeCloseTo(1, 5);
    const segments: JobSegment[] = [
      {
        index: 32,
        path: uploaded.path,
        status: "ready",
        contentType: "audio/wav",
        durationSeconds: 0,
      },
      {
        index: 31,
        path: "",
        status: "mastering",
        contentType: "audio/mpeg",
        durationSeconds: 0,
      },
    ];
    expect(await repairReadySectionDurations(segments)).toBe(true);
    expect(segments[0]?.durationSeconds).toBeCloseTo(1, 5);
    expect(segments[1]?.durationSeconds).toBe(0);
  });
});
