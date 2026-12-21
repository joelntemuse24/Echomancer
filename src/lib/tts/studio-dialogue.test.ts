import { describe, expect, it } from "vitest";
import {
  detectDialogueSpeakers,
  findDialogueQuoteSpans,
  speakerForSectionText,
  splitDialogueTurns,
} from "@/lib/tts/studio-dialogue";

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

describe("splitDialogueTurns", () => {
  it("keeps contractions as narration and splits attributed quotes", () => {
    const text = `Mara didn't wait. "The road is closed," said Mara. Hale asked, "Then we wait?"`;
    const turns = splitDialogueTurns(text);
    expect(turns.map((turn) => turn.kind)).toEqual([
      "narration",
      "dialogue",
      "narration",
      "dialogue",
    ]);
    expect(turns[0]?.text).toContain("didn't");
    expect(turns[1]).toMatchObject({ kind: "dialogue", speaker: "Mara", text: "The road is closed," });
    expect(turns[3]).toMatchObject({ kind: "dialogue", speaker: "Hale" });
  });

  it("reads curly quotes without treating apostrophes as dialogue", () => {
    const spans = findDialogueQuoteSpans(`She said, “Don’t stop.” Then ‘Wait.’`);
    expect(spans.map((span) => span.inner)).toEqual(["Don’t stop.", "Wait."]);
  });

  it("keeps a curly contraction inside a single-quoted turn", () => {
    const spans = findDialogueQuoteSpans(`Mara said, ‘don’t go’.`);
    expect(spans.map((span) => span.inner)).toEqual(["don’t go"]);
  });

  it("attributes quotes by span offset when contractions and unattributed lines appear", () => {
    const text = `Mara didn't wait. Hale couldn't stay. "Stay here," said Mara. "I will."`;
    const detected = detectDialogueSpeakers(text);
    expect(detected.turns.map((turn) => turn.speaker)).toEqual(["Mara", "Mara"]);
    expect(detected.turns[0]?.start).toBe(text.indexOf(`"Stay here,"`));
    const turns = splitDialogueTurns(text);
    const dialogue = turns.filter((turn) => turn.kind === "dialogue");
    expect(dialogue.map((turn) => turn.speaker)).toEqual(["Mara", "Mara"]);
    expect(dialogue[0]?.text).toBe("Stay here,");
  });

  it("splits a script of NAME: lines into dialogue turns", () => {
    const turns = splitDialogueTurns("MARA: Stay here.\nHALE: I will.");
    expect(turns).toEqual([
      { index: 0, kind: "dialogue", speaker: "MARA", text: "Stay here." },
      { index: 1, kind: "dialogue", speaker: "HALE", text: "I will." },
    ]);
  });
});
