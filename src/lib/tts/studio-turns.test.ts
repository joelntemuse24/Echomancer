import { describe, expect, it } from "vitest";
import {
  castSectionTurns,
  sectionMentionsSpeaker,
  sectionNeedsMultiVoice,
  speakerAppearanceStats,
} from "@/lib/tts/studio-turns";

const TEXT = `"The road is closed," said Mara. Hale asked, "Then we wait?"`;

describe("studio turn casting", () => {
  it("keeps a single-voice section on one resolved narrator", () => {
    const turns = castSectionTurns({
      text: TEXT,
      section: { chapterIndex: 0, speaker: "Mara" },
      assignment: { byChapter: {}, bySpeaker: {} },
      defaultVoiceId: "drew",
    });
    expect(sectionNeedsMultiVoice(turns)).toBe(false);
    expect(new Set(turns.map((turn) => turn.voiceId))).toEqual(new Set(["drew"]));
  });

  it("assigns a cast speaker a different voice from the narrator", () => {
    const turns = castSectionTurns({
      text: TEXT,
      section: { chapterIndex: 0, speaker: "Mara" },
      assignment: { byChapter: { 0: "drew" }, bySpeaker: { Mara: "heart", Hale: "george" } },
      defaultVoiceId: "drew",
    });
    expect(sectionNeedsMultiVoice(turns)).toBe(true);
    expect(turns.filter((turn) => turn.speaker === "Mara").every((turn) => turn.voiceId === "heart")).toBe(
      true
    );
    expect(turns.filter((turn) => turn.speaker === "Hale").every((turn) => turn.voiceId === "george")).toBe(
      true
    );
  });

  it("counts dialogue lines and sections for each speaker", () => {
    const stats = speakerAppearanceStats([
      { index: 0, text: TEXT, speaker: "Mara" },
      { index: 1, text: `"Until morning," Mara replied.`, speaker: "Mara" },
      { index: 2, text: "The lamp stayed lit.", speaker: null },
    ]);
    expect(stats.Mara?.lines).toBe(2);
    expect(stats.Mara?.sections).toBe(2);
    expect(stats.Hale?.lines).toBe(1);
    expect(stats.Hale?.sections).toBe(1);
  });

  it("treats a quoted mention as a speaker appearance", () => {
    expect(sectionMentionsSpeaker({ text: TEXT, speaker: null }, "Hale")).toBe(true);
    expect(sectionMentionsSpeaker({ text: "The lamp stayed lit.", speaker: null }, "Hale")).toBe(
      false
    );
  });
});
