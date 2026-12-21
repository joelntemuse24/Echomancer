import { describe, expect, it } from "vitest";
import { detectDialogueSpeakers, speakerForSectionText } from "@/lib/tts/studio-dialogue";

describe("detectDialogueSpeakers", () => {
  it("reads said-after and asked-before attribution", () => {
    const text = [
      `"The road is closed," said Mara.`,
      `Hale asked, "Then we wait?"`,
      `"Until morning," Mara replied.`,
    ].join(" ");
    const detected = detectDialogueSpeakers(text);
    expect(detected.speakers).toEqual(["Mara", "Hale"]);
    expect(detected.turns.map((turn) => turn.speaker)).toEqual(["Mara", "Hale", "Mara"]);
  });

  it("alternates unattributed quotes between the last two named speakers", () => {
    const text = `"Stay here," said Mara. "I will," Hale replied. "And the lamp?" "Leave it."`;
    const detected = detectDialogueSpeakers(text);
    expect(detected.turns.map((turn) => turn.speaker)).toEqual([
      "Mara",
      "Hale",
      "Mara",
      "Hale",
    ]);
  });

  it("finds no speakers in unquoted narration", () => {
    expect(detectDialogueSpeakers("The road curved. Mara stopped.").speakers).toEqual([]);
  });

  it("prefers a NAME: line on a packed section", () => {
    expect(speakerForSectionText("MARA: The road curved.")).toBe("MARA");
    expect(speakerForSectionText(`"Wait," said Hale.`)).toBe("Hale");
  });
});
