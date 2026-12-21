import { describe, expect, it } from "vitest";
import {
  applyPronunciationDictionary,
  pronunciationCacheSuffix,
} from "@/lib/tts/pronunciation-dict";

describe("pronunciation dictionary", () => {
  it("rewrites a whole word and leaves a longer neighbour alone", () => {
    const out = applyPronunciationDictionary("Siobhan met Siobhans.", [
      { phrase: "Siobhan", spoken: "Shivawn" },
    ]);
    expect(out).toBe("Shivawn met Siobhans.");
  });

  it("applies a longer phrase before a shorter one", () => {
    const out = applyPronunciationDictionary("New York City", [
      { phrase: "York", spoken: "Yorke" },
      { phrase: "New York", spoken: "Noo York" },
    ]);
    expect(out).toBe("Noo York City");
  });

  it("hashes active entries and stays empty when there are none", () => {
    expect(pronunciationCacheSuffix([])).toBe("");
    const a = pronunciationCacheSuffix([
      {
        id: "1",
        userId: "u",
        jobId: null,
        phrase: "Siobhan",
        spoken: "Shivawn",
        createdAt: 1,
        updatedAt: 1,
      },
    ]);
    const b = pronunciationCacheSuffix([
      {
        id: "2",
        userId: "u",
        jobId: "book",
        phrase: "Siobhan",
        spoken: "Shivawn",
        createdAt: 2,
        updatedAt: 2,
      },
    ]);
    expect(a).toMatch(/^-dict[0-9a-f]{12}$/);
    expect(a).toBe(b);
    expect(
      pronunciationCacheSuffix([
        {
          id: "1",
          userId: "u",
          jobId: null,
          phrase: "Siobhan",
          spoken: "Shivaun",
          createdAt: 1,
          updatedAt: 1,
        },
      ])
    ).not.toBe(a);
  });
});
