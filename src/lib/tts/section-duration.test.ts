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

  it("stops before concat when the repair budget is already spent", async () => {
    const uploaded = await uploadFile(
      "audiobooks/job/sections",
      "0033.wav",
      oneSecondWav(),
      "audio/wav"
    );
    const segments: JobSegment[] = [
      {
        index: 33,
        path: uploaded.path,
        status: "ready",
        contentType: "audio/wav",
        durationSeconds: 0,
      },
    ];
    expect(await repairReadySectionDurations(segments, { budgetMs: 0 })).toBe(false);
    expect(segments[0]?.durationSeconds).toBe(0);
  });

  it("does not walk a long file that has no declared length", async () => {
    const frame = Buffer.alloc(417, 0);
    frame[0] = 0xff;
    frame[1] = 0xfb;
    frame[2] = 0x90;
    frame[3] = 0xc0;
    const frames = Math.ceil((300 * 1024) / frame.length);
    const uploaded = await uploadFile(
      "audiobooks/job/sections",
      "0034.mp3",
      Buffer.concat(Array.from({ length: frames }, () => frame)),
      "audio/mpeg"
    );
    expect(await durationOfStoredAudio(uploaded.path)).toBeUndefined();
  });

  it("reads a declared MP3 length from the header of a long file", async () => {
    const frame = Buffer.alloc(417, 0);
    frame[0] = 0xff;
    frame[1] = 0xfb;
    frame[2] = 0x90;
    frame[3] = 0xc0;
    frame.write("Info", 21, "ascii");
    frame.writeUInt32BE(0x00000001, 25);
    frame.writeUInt32BE(100, 29);
    const next = Buffer.from(frame);
    next.write("    ", 21, "ascii");
    const padding = Buffer.alloc(300 * 1024, 0);
    const uploaded = await uploadFile(
      "audiobooks/job/sections",
      "0035.mp3",
      Buffer.concat([frame, next, padding]),
      "audio/mpeg"
    );
    const measured = await durationOfStoredAudio(uploaded.path);
    expect(measured).toBeCloseTo((100 * 1152) / 44100, 5);
  });
});
