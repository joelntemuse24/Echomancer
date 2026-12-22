import { describe, expect, it } from "vitest";
import { resolveSectionVoice } from "@/lib/tts/studio-hydrate";

describe("resolveSectionVoice", () => {
  it("prefers a section override, then speaker, then chapter", () => {
    expect(
      resolveSectionVoice({
        section: { chapterIndex: 0, speaker: "Mara" },
        override: {
          jobId: "book",
          sectionIndex: 0,
          voiceId: "arthur",
          speaker: "Mara",
          preDelayMs: 0,
          speed: null,
          volumeDb: 0,
          textOverride: null,
          selectedTakeId: null,
        },
        assignment: { byChapter: { 0: "heart" }, bySpeaker: { Mara: "sowell" } },
        defaultVoiceId: "drew",
      })
    ).toBe("arthur");
    expect(
      resolveSectionVoice({
        section: { chapterIndex: 0, speaker: "Mara" },
        assignment: { byChapter: { 0: "heart" }, bySpeaker: { Mara: "sowell" } },
        defaultVoiceId: "drew",
      })
    ).toBe("sowell");
  });
});
