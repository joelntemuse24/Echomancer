import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pcmToWav } from "@/lib/tts/pcm-wav";
import { drewTtsProvider } from "@/lib/tts/providers/drew";
import { heartTtsProvider } from "@/lib/tts/providers/heart";
import { synthesizeMultiVoiceSection } from "@/lib/tts/studio-multivoice";

function toneWav(): Buffer {
  const pcm = Buffer.alloc(800);
  for (let i = 0; i < 400; i++) pcm.writeInt16LE(900, i * 2);
  return pcmToWav(pcm, { sampleRate: 24_000 });
}

describe("synthesizeMultiVoiceSection", () => {
  beforeEach(() => {
    process.env.DREW_ENABLED = "1";
    process.env.DREW_URL = "https://example.modal.run";
    process.env.DREW_TOKEN = "token";
    process.env.HEART_ENABLED = "1";
    process.env.HEART_URL = "https://example.modal.run";
    process.env.HEART_TOKEN = "token";
    vi.spyOn(drewTtsProvider, "synthesize").mockResolvedValue({
      audio: toneWav(),
      contentType: "audio/wav",
    });
    vi.spyOn(heartTtsProvider, "synthesize").mockResolvedValue({
      audio: toneWav(),
      contentType: "audio/wav",
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns null when every turn resolves to one voice", async () => {
    const result = await synthesizeMultiVoiceSection({
      userId: "user_test",
      text: `"Stay here," said Mara.`,
      section: {
        index: 0,
        text: `"Stay here," said Mara.`,
        chapterIndex: 0,
        chapterTitle: "One",
        charStart: 0,
        charEnd: 24,
        speaker: "Mara",
      },
      assignment: { byChapter: {}, bySpeaker: {} },
      defaultVoiceId: "drew",
    });
    expect(result).toBeNull();
    expect(drewTtsProvider.synthesize).not.toHaveBeenCalled();
  });

  it("speaks each turn with its cast voice and stitches the takes", async () => {
    const result = await synthesizeMultiVoiceSection({
      userId: "user_test",
      text: `The lamp stayed lit. "Stay here," said Mara.`,
      section: {
        index: 0,
        text: `The lamp stayed lit. "Stay here," said Mara.`,
        chapterIndex: 0,
        chapterTitle: "One",
        charStart: 0,
        charEnd: 44,
        speaker: "Mara",
      },
      assignment: { byChapter: { 0: "drew" }, bySpeaker: { Mara: "heart" } },
      defaultVoiceId: "drew",
    });
    expect(result).not.toBeNull();
    expect(result?.contentType).toBe("audio/wav");
    expect(drewTtsProvider.synthesize).toHaveBeenCalled();
    expect(heartTtsProvider.synthesize).toHaveBeenCalled();
    expect(result?.cacheSuffix.startsWith("-cast")).toBe(true);
  });
});
