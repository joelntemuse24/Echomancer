import { describe, expect, it } from "vitest";
import { suggestPronunciationTerms } from "@/lib/tts/studio-suggest";

describe("suggestPronunciationTerms", () => {
  it("ranks mid-sentence names, acronyms, and unusual spellings", () => {
    const text = [
      "The lamp stayed lit.",
      "Then Siobhan opened the NASA file for CS183 and re-read the well-Known note.",
      "Siobhan waited. NASA called again.",
    ].join(" ");
    const terms = suggestPronunciationTerms(text, ["NASA"]);
    expect(terms).toContain("Siobhan");
    expect(terms).not.toContain("NASA");
    expect(terms.some((term) => term === "CS183" || term.includes("CS183"))).toBe(true);
    expect(terms).not.toContain("The");
    expect(terms.length).toBeLessThanOrEqual(12);
  });

  it("skips a term already saved in the dictionary", () => {
    expect(suggestPronunciationTerms("Siobhan walked. Siobhan waited.", ["siobhan"])).toEqual([]);
  });
});
