import { describe, expect, it } from "vitest";
import { studioSectionAudioUrl } from "@/lib/tts/studio-section-audio";

describe("studioSectionAudioUrl", () => {
  it("uses the stored segment path, including WAV, and falls back to mp3", () => {
    const jobId = "book-wav";
    expect(
      studioSectionAudioUrl(jobId, 1, [
        { index: 0, path: `audiobooks/${jobId}/sections/0000.mp3` },
        { index: 1, path: `audiobooks/${jobId}/sections/0001.wav` },
      ])
    ).toBe(`/api/storage/audiobooks/${jobId}/sections/0001.wav`);
    expect(studioSectionAudioUrl(jobId, 0, null)).toBe(
      `/api/storage/audiobooks/${jobId}/sections/0000.mp3`
    );
    expect(
      studioSectionAudioUrl(
        jobId,
        0,
        JSON.stringify([{ index: 0, path: `audiobooks/${jobId}/sections/0000.wav` }])
      )
    ).toBe(`/api/storage/audiobooks/${jobId}/sections/0000.wav`);
  });
});
