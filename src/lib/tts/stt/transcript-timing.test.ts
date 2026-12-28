import { describe, expect, it } from "vitest";
import { stripFishS2Cues } from "@/lib/tts/fish-s2-cues";
import { alignTranscriptSentences } from "@/lib/tts/stt/transcript-timing";

function words(text: string, start = 0.2) {
  return text.split(" ").map((word, i) => ({ word, start: start + i * 0.5, end: start + i * 0.5 + 0.3 }));
}

describe("alignTranscriptSentences", () => {
  it("uses readable UTF-16 offsets and measured starts across cue tags, punctuation, and paragraphs", () => {
    const text = stripFishS2Cues('[break] Dr. Baker didn’t leave.\n\n“Élodie called the next morning.”');
    const spoken = words("Dr. Baker didn't leave.").concat(words("Elodie called the next morning.", 4.3));
    expect(alignTranscriptSentences(text, spoken, 8)).toEqual([
      { start: 0, seconds: 0.2 },
      { start: text.indexOf("“"), seconds: 4.3 },
    ]);
  });

  it("recovers later sentences after an inserted or misheard word", () => {
    const text = "The harbor was quiet after sunset. They closed the gate for good.";
    const spoken = words("The harbor was uh silent after sunset They closed the gate for good");
    expect(alignTranscriptSentences(text, spoken, 8)).toEqual([
      { start: 0, seconds: 0.2 },
      { start: text.indexOf("They"), seconds: 3.7 },
    ]);
  });

  it("omits uncertain openers and repeated lines while keeping a later anchor", () => {
    const text = "At dawn they departed. Come back now. The night settled over town.";
    const spoken = words("dawn they departed Come back now Come back now The night settled over town");
    expect(alignTranscriptSentences(text, spoken, 10)).toEqual([
      { start: text.indexOf("The"), seconds: 4.7 },
    ]);
  });

  it("rejects unrelated speech and invalid times", () => {
    expect(alignTranscriptSentences("The night settled over town.", words("The river runs much wider"), 8)).toEqual([]);
    expect(alignTranscriptSentences("The night settled over town.", words("The night settled over town", 9), 8)).toEqual([]);
  });
});
