import { afterEach, describe, expect, it, vi } from "vitest";
import * as sectionMaster from "@/lib/tts/section-master";
import { fileExists } from "@/lib/storage";
import { getCpuTask } from "@/lib/cpu/tasks";
import { commitSectionAudio } from "@/lib/cpu/section-publish";
import { resetDatabase } from "@/test/harness";

function toneWav(): Buffer {
  const sampleRate = 16_000;
  const samples = Math.floor(sampleRate * 0.4);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const value = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.2;
    data.writeInt16LE(Math.max(-32767, Math.min(32767, value * 32767)), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/** A buffer the silence check accepts as an MP3 (frame sync, long enough). */
function fakeMp3(): Buffer {
  const body = Buffer.alloc(900, 7);
  body[0] = 0xff;
  body[1] = 0xfb;
  return body;
}

describe("premastered Kokoro sections", () => {
  afterEach(async () => {
    delete process.env.TTS_SECTION_MASTER;
    delete process.env.WORKER;
    delete process.env.KOKORO_CONTAINER_MASTER;
    await resetDatabase();
  });

  it("publishes the container MP3 and does not enqueue a CPU master", async () => {
    process.env.TTS_SECTION_MASTER = "1";
    process.env.WORKER = "1";
    const mp3 = fakeMp3();
    const committed = await commitSectionAudio({
      jobId: "job-premastered",
      index: 3,
      audio: toneWav(),
      extension: "wav",
      contentType: "audio/wav",
      chain: "podcast",
      qaDeferred: false,
      premastered: mp3,
    });
    expect(committed.ready).toBe(true);
    expect(committed.mastered).toBe(true);
    expect(committed.contentType).toBe("audio/mpeg");
    expect(committed.path).toBe("audiobooks/job-premastered/sections/0003.mp3");
    expect(committed.rawPath).toBe("audiobooks/job-premastered/raw/0003.wav");
    expect(await fileExists(committed.path)).toBe(true);
    expect(await fileExists(committed.rawPath!)).toBe(true);
    expect(await getCpuTask("master:job-premastered:3")).toBeNull();
    expect(committed.durationSeconds == null || committed.durationSeconds > 0).toBe(true);
  });

  it("publishes a container MP3 as ready when local section mastering is off", async () => {
    delete process.env.TTS_SECTION_MASTER;
    delete process.env.WORKER;
    process.env.KOKORO_CONTAINER_MASTER = "1";
    const mp3 = fakeMp3();
    const committed = await commitSectionAudio({
      jobId: "job-premastered-contabo",
      index: 4,
      audio: toneWav(),
      extension: "wav",
      contentType: "audio/wav",
      chain: "podcast",
      qaDeferred: false,
      premastered: mp3,
    });
    expect(committed.ready).toBe(true);
    expect(committed.mastered).toBe(true);
    expect(committed.contentType).toBe("audio/mpeg");
    expect(committed.path).toBe("audiobooks/job-premastered-contabo/sections/0004.mp3");
    expect(await fileExists(committed.path)).toBe(true);
    expect(await getCpuTask("master:job-premastered-contabo:4")).toBeNull();
    expect(committed.durationSeconds == null || committed.durationSeconds > 0).toBe(true);
  });

  it("enqueues a CPU master for a WAV take when container mastering is on and local mastering is off", async () => {
    delete process.env.TTS_SECTION_MASTER;
    delete process.env.WORKER;
    process.env.KOKORO_CONTAINER_MASTER = "1";
    const committed = await commitSectionAudio({
      jobId: "job-container-wav-fallback",
      index: 5,
      audio: toneWav(),
      extension: "wav",
      contentType: "audio/wav",
      chain: "podcast",
      qaDeferred: false,
    });
    expect(committed.ready).toBe(false);
    expect(committed.path).toBe("");
    expect(await fileExists("audiobooks/job-container-wav-fallback/sections/0005.wav")).toBe(
      false
    );
    expect(await getCpuTask("master:job-container-wav-fallback:5")).not.toBeNull();
  });

  it("keeps the CPU master when the premastered bytes are silent", async () => {
    process.env.TTS_SECTION_MASTER = "1";
    process.env.WORKER = "1";
    const committed = await commitSectionAudio({
      jobId: "job-silent-master",
      index: 0,
      audio: toneWav(),
      extension: "wav",
      contentType: "audio/wav",
      chain: "podcast",
      qaDeferred: false,
      premastered: Buffer.alloc(32),
    });
    expect(committed.ready).toBe(false);
    expect(await getCpuTask("master:job-silent-master:0")).not.toBeNull();
    expect(await fileExists("audiobooks/job-silent-master/sections/0000.mp3")).toBe(false);
  });
});

describe("playNow opening sections", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    delete process.env.TTS_SECTION_MASTER;
    delete process.env.WORKER;
    await resetDatabase();
  });

  it("masters locally and publishes mastered:true without enqueueing a CPU master task", async () => {
    process.env.TTS_SECTION_MASTER = "1";
    process.env.WORKER = "1";
    const masteredMp3 = fakeMp3();
    const spy = vi.spyOn(sectionMaster, "masterSectionBuffer").mockResolvedValue(masteredMp3);
    const committed = await commitSectionAudio({
      jobId: "job-playnow-mastered",
      index: 0,
      audio: toneWav(),
      extension: "wav",
      contentType: "audio/wav",
      chain: "podcast",
      qaDeferred: false,
      playNow: true,
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(committed.ready).toBe(true);
    expect(committed.mastered).toBe(true);
    expect(committed.contentType).toBe("audio/mpeg");
    expect(committed.path).toBe("audiobooks/job-playnow-mastered/sections/0000.mp3");
    expect(await fileExists(committed.path)).toBe(true);
    expect(await getCpuTask("master:job-playnow-mastered:0")).toBeNull();
  });

  it("publishes a premastered MP3 for a WAV opening even when local mastering returns null", async () => {
    process.env.TTS_SECTION_MASTER = "1";
    process.env.WORKER = "1";
    const spy = vi.spyOn(sectionMaster, "masterSectionBuffer").mockResolvedValue(null);
    const committed = await commitSectionAudio({
      jobId: "job-playnow-premastered",
      index: 0,
      audio: toneWav(),
      extension: "wav",
      contentType: "audio/wav",
      chain: "podcast",
      qaDeferred: false,
      premastered: fakeMp3(),
      playNow: true,
    });
    expect(spy).not.toHaveBeenCalled();
    expect(committed.ready).toBe(true);
    expect(committed.mastered).toBe(true);
    expect(committed.contentType).toBe("audio/mpeg");
    expect(committed.path).toBe("audiobooks/job-playnow-premastered/sections/0000.mp3");
    expect(await fileExists(committed.path)).toBe(true);
    expect(await fileExists("audiobooks/job-playnow-premastered/sections/0000.wav")).toBe(false);
    expect(await getCpuTask("master:job-playnow-premastered:0")).toBeNull();
  });

  it("falls a WAV opening through to the CPU master when local mastering fails", async () => {
    process.env.TTS_SECTION_MASTER = "1";
    process.env.WORKER = "1";
    vi.spyOn(sectionMaster, "masterSectionBuffer").mockResolvedValue(null);
    const committed = await commitSectionAudio({
      jobId: "job-playnow-wav-queue",
      index: 1,
      audio: toneWav(),
      extension: "wav",
      contentType: "audio/wav",
      chain: "podcast",
      qaDeferred: false,
      playNow: true,
    });
    expect(committed.ready).toBe(false);
    expect(committed.path).toBe("");
    expect(await fileExists("audiobooks/job-playnow-wav-queue/sections/0001.wav")).toBe(false);
    expect(await fileExists("audiobooks/job-playnow-wav-queue/sections/0001.mp3")).toBe(false);
    expect(await getCpuTask("master:job-playnow-wav-queue:1")).not.toBeNull();
  });

  it("masters Kokoro section 1 locally with playNow", async () => {
    process.env.TTS_SECTION_MASTER = "1";
    process.env.WORKER = "1";
    const masteredMp3 = fakeMp3();
    const spy = vi.spyOn(sectionMaster, "masterSectionBuffer").mockResolvedValue(masteredMp3);
    const committed = await commitSectionAudio({
      jobId: "job-playnow-section-1",
      index: 1,
      audio: toneWav(),
      extension: "wav",
      contentType: "audio/wav",
      chain: "podcast",
      qaDeferred: false,
      playNow: true,
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(committed.ready).toBe(true);
    expect(committed.mastered).toBe(true);
    expect(committed.path).toBe("audiobooks/job-playnow-section-1/sections/0001.mp3");
    expect(await getCpuTask("master:job-playnow-section-1:1")).toBeNull();
  });

  it("publishes a raw MP3 opening when local mastering returns null", async () => {
    process.env.TTS_SECTION_MASTER = "1";
    process.env.WORKER = "1";
    vi.spyOn(sectionMaster, "masterSectionBuffer").mockResolvedValue(null);
    const committed = await commitSectionAudio({
      jobId: "job-playnow-mp3-fallback",
      index: 0,
      audio: fakeMp3(),
      extension: "mp3",
      contentType: "audio/mpeg",
      chain: "podcast",
      qaDeferred: false,
      playNow: true,
    });
    expect(committed.ready).toBe(true);
    expect(committed.mastered).toBe(false);
    expect(committed.path).toBe("audiobooks/job-playnow-mp3-fallback/sections/0000.mp3");
    expect(await fileExists(committed.path)).toBe(true);
    expect(await getCpuTask("master:job-playnow-mp3-fallback:0")).toBeNull();
  });
});
