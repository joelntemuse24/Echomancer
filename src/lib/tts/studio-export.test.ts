import { describe, expect, it } from "vitest";
import { buildSrt, srtCuesFromSections } from "@/lib/tts/studio-export";
import { looksLikeAudio, musicBedFilterGraph } from "@/lib/tts/studio-audio";

describe("SRT export", () => {
  it("writes timed cues from section starts", () => {
    const cues = srtCuesFromSections({
      sections: [
        { index: 0, text: "The road curved." },
        { index: 1, text: "Mara stopped." },
      ],
      starts: [0, 2.5],
      durations: new Map([
        [0, 2.5],
        [1, 1.5],
      ]),
      totalSeconds: 4,
    });
    const srt = buildSrt(cues);
    expect(srt).toContain("1\n00:00:00,000 --> 00:00:02,500\nThe road curved.");
    expect(srt).toContain("2\n00:00:02,500 --> 00:00:04,000\nMara stopped.");
  });
});

describe("music bed validation", () => {
  it("accepts ID3 and WAV headers and rejects a text file", () => {
    expect(looksLikeAudio(Buffer.from("ID3........."))).toBe(true);
    expect(looksLikeAudio(Buffer.from("RIFF....WAVE"))).toBe(true);
    expect(looksLikeAudio(Buffer.from("RIFF....WEBP"))).toBe(false);
    expect(looksLikeAudio(Buffer.from("RIFF....AVI "))).toBe(false);
    expect(looksLikeAudio(Buffer.from("not audio at all"))).toBe(false);
  });

  it("builds a sidechain ducking graph", () => {
    expect(musicBedFilterGraph(-18, 8)).toContain("sidechaincompress");
    expect(musicBedFilterGraph(-18, 8)).toContain("volume=-18dB");
  });
});
